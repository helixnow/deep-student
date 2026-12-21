import { afterEach, expect, it, vi } from 'vitest';
import { setupMemoryHost, type MemoryHost } from './support.ts';
import type { MemoryServiceImpl } from '../src/service.ts';

const writer = { sessionId: 'first', messageId: 'answer', spaceId: null, memoryScope: 'global_only' } as const;
const reader = { ...writer, sessionId: 'follow-up', messageId: 'question' };
const user = '这学期请长期记住，我习惯周二预习代数，做完练习再总结错题。';
const fact = { title: '代数预习', content: '我习惯周二预习代数。', folder: null, decision: 'retain', evidence: ['周二预习代数'] };
let current: MemoryHost | undefined;
afterEach(async () => { vi.useRealTimers(); await current?.dispose(); current = undefined; });

async function setup() {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  current = await setupMemoryHost({ memoryDecision: async prompt => {
    if (!prompt.includes('## facts 分类指引')) return '{"event":"NONE","confidence":1}';
    await gate;
    return JSON.stringify({ facts: [fact] });
  } });
  const service = current.host.ctx.memory as unknown as MemoryServiceImpl;
  const writing = service.extractAndStoreMemory(user, '已知晓。', null, writer);
  return { service, writing, release, retrieval: current.retrieval, db: current.db };
}

it('both search entry points take their snapshot after a prior chat write', async () => {
  const { service, writing, release, db, retrieval } = await setup();
  const reads = [service.search('代数', 5, null, reader), service.scoped(reader).searchWithRerank('代数', 5, false)];
  let settled = false;
  const finished = Promise.all(reads).then(() => { settled = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(settled).toBe(false);
  expect(retrieval.requests).toHaveLength(0);
  release();
  expect(await writing).toBe(1);
  await finished;
  const id = db.get<{id: string}>("SELECT resource_id AS id FROM notes WHERE title='代数预习'")!.id;
  expect(retrieval.requests.filter(r => r.queryText === '代数' && r.resourceIds?.includes(id))).toHaveLength(2);
});

it('internal dedup and invisible scopes do not join the write; cancellation only ends the reader', async () => {
  const { service, writing, release } = await setup();
  expect(service.pendingRecall({ ...reader, workspaceId: 'elsewhere' })).toBeNull();
  expect(service.pendingRecall({ ...reader, unavailable: true })).toBeNull();
  expect(await service.searchForDedup('代数')).toEqual([]);
  const controller = new AbortController();
  const read = service.scoped(reader).searchWithRerank('代数', 5, false, undefined, controller.signal);
  controller.abort();
  await expect(read).rejects.toMatchObject({ name: 'AbortError' });
  release();
  expect(await writing).toBe(1);
  expect(service.pendingRecall(reader)).toBeNull();
});

it('does not wait on a withdrawn source', async () => {
  const { service, writing, release } = await setup();
  expect(await service.extractAndStoreMemory('请不要保存这次对话。', '好的。', null, writer)).toBe(0);
  expect(service.pendingRecall(reader)).toBeNull();
  release();
  expect(await writing).toBe(0);
});

it('fails closed when privacy policy changes during a pending read', async () => {
  const { service, writing, release, retrieval } = await setup();
  const read = service.search('代数', 5, null, reader);
  service.setPrivacyMode(true);
  service.setPrivacyMode(false);
  release();
  expect(await writing).toBe(0);
  expect(await read).toEqual([]);
  expect(retrieval.requests).toHaveLength(0);
});

it('keeps the local day of the original turn when a failed provider is redelivered after midnight', async () => {
  const prompts: string[] = [];
  current = await setupMemoryHost({ memoryDecision: prompt => {
    prompts.push(prompt);
    if (prompts.length === 1) throw new Error('offline');
    return '{"facts":[],"activities":[]}';
  } });
  const service = current.host.ctx.memory as unknown as MemoryServiceImpl;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 31, 23, 59));
  const replay = () => service.extractAndStoreMemory(user, '已知晓。', null, writer);
  await expect(replay()).rejects.toThrow('offline');
  vi.setSystemTime(new Date(2027, 0, 1, 0, 2));
  expect(await replay()).toBe(0);
  expect(prompts[0]).toContain('2026-12-31');
  expect(prompts[1]).toContain('2026-12-31');
});

it('orders fresh-session corrections in one write root and does not join later requests to an existing read', async () => {
  let release!: () => void;
  let finishLast!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const last = new Promise<void>(resolve => { finishLast = resolve; });
  const schedule = ['周二晚七点在松柏馆训练', '周三晚八点在河西馆训练', '周四晚九点在南桥馆训练'];
  const prompts: string[] = [];
  const noteId = () => current!.db.pluck<string>("SELECT id FROM notes WHERE title='固定训练安排'")!;
  current = await setupMemoryHost({ memoryDecision: async prompt => {
    if (prompt.includes('## 新记忆')) {
      const id = noteId();
      return JSON.stringify(id ? { event: 'UPDATE', target_note_id: id, replace_line_number: 1,
        merged_line: schedule[prompts.length - 1], confidence: 1 } : { event: 'ADD', confidence: 1 });
    }
    const i = prompts.push(prompt) - 1;
    if (i === 0) await gate;
    if (i === 3) { await last; return '{"facts":[]}'; }
    const content = schedule[i]!;
    return JSON.stringify({ facts: [{ title: '固定训练安排', content, folder: null, decision: 'retain', evidence: [content] }] });
  } });
  const service = current.host.ctx.memory as unknown as MemoryServiceImpl;
  const turns = schedule.map((text, i) => service.scoped(reader).extractAndStoreMemory(text, '好。', null,
    { ...writer, sessionId: 'correction-' + i }));
  const read = service.search('训练', 3, null, reader);
  const later = service.extractAndStoreMemory('我之前说过的训练安排是什么？', '我帮你找找。', null, reader);
  expect(prompts).toHaveLength(1);
  release();
  expect(await Promise.all(turns)).toEqual([1, 1, 1]);
  await read;
  expect(service.read(noteId())?.content).toBe(schedule[2]);
  finishLast();
  expect(await later).toBe(0);
});

it('lets an isolated space start while a global turn is pending', async () => {
  const { service, writing, release, db } = await setup();
  const now = Date.now();
  const space = { spaceId: 'A', rootFolderId: 'fld_A', memoryScope: 'space_isolated' } as const;
  current!.repos.folders.createFolder(db, { id: space.rootFolderId, title: '课堂', isExpanded: true,
    isFavorite: false, sortOrder: 0, createdAt: now, updatedAt: now });
  current!.repos.studySpaces.upsertProfile(db, space);
  expect(service.pendingRecall(space)).toBeNull();
  const other = service.extractAndStoreMemory(user, '好。', null, { ...writer, ...space });
  expect(current!.memoryDecision!.calls).toHaveLength(2);
  release();
  await Promise.all([writing, other]);
});

it('does not redeliver a queued write after its space was rebound and restored', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  current = await setupMemoryHost({ memoryDecision: async () => {
    await gate;
    return JSON.stringify({ facts: [fact] });
  } });
  const { db, repos, host } = current;
  const service = host.ctx.memory as unknown as MemoryServiceImpl;
  const now = Date.now();
  const space = { spaceId: 'A', rootFolderId: 'fld_A', memoryScope: 'space_isolated' } as const;
  repos.folders.createFolder(db, { id: space.rootFolderId, title: '课堂', isExpanded: true,
    isFavorite: false, sortOrder: 0, createdAt: now, updatedAt: now });
  repos.studySpaces.upsertProfile(db, space);
  const send = (sessionId: string) => service.extractAndStoreMemory(user, '好。', null, { ...writer, ...space, sessionId });
  const first = send('first');
  const second = send('second');
  const old = repos.studySpaces.getProfile(db, 'A')!.memoryFolderId!;
  expect(old).toBeTruthy();
  expect(current.memoryDecision!.calls).toHaveLength(1);
  db.run("UPDATE vfs_study_space_profiles SET memory_folder_id=NULL WHERE space_id='A'");
  db.run("UPDATE vfs_study_space_profiles SET memory_folder_id=?1 WHERE space_id='A'", [old]);
  release();
  expect(await Promise.all([first, second])).toEqual([0, 0]);
  expect(await send('second')).toBe(0);
  expect(current.memoryDecision!.calls).toHaveLength(1);
});

it('does not infer a legacy receipt’s missing authorization from the current binding', async () => {
  current = await setupMemoryHost({ memoryDecision: () => { throw new Error('offline'); } });
  const { db, host } = current;
  const replay = () => host.ctx.memory.extractAndStoreMemory(user, '好。', null, writer);
  await expect(replay()).rejects.toThrow('offline');
  db.run("UPDATE memory_write_idempotency SET reason=json_remove(reason,'$.authority') WHERE event='EXTRACTION_BOUND'");
  expect(await replay()).toBe(0);
  expect(current.memoryDecision!.calls).toHaveLength(1);
  expect(db.pluck("SELECT event FROM memory_write_idempotency WHERE event LIKE 'EXTRACTION_%'")).toBe('EXTRACTION_CANCELLED');
});
