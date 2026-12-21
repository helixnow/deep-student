import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupMemoryHost, type MemoryHost } from './support.ts';
import type { MemoryServiceImpl } from '../src/service.ts';
import { MemoryExtractionStore } from '../src/extraction-store.ts';

const user = '这学期请记住，我习惯周二预习代数，周六整理力学笔记。';
const origin = { sessionId: 'session', messageId: 'reply', variantId: 'variant' };
const facts = [
  { title: '代数预习', content: '我习惯周二预习代数。', folder: null, decision:'retain', evidence:['周二预习代数'] },
  { title: '力学整理', content: '我习惯周六整理力学笔记。', folder: null, decision:'retain', evidence:['周六整理力学笔记'] },
];
let current: MemoryHost | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await current?.dispose();
  current = undefined;
});

async function setup(response: () => string | Promise<string> = () => JSON.stringify({ facts })) {
  let extractions = 0;
  current = await setupMemoryHost({ memoryDecision: prompt => {
    if (prompt.includes('## facts 分类指引')) { extractions++; return response(); }
    return '{"event":"NONE","confidence":1}';
  } });
  const { db, host, notes } = current;
  const service = host.ctx.memory as unknown as MemoryServiceImpl;
  const replay = (source = user) => new MemoryExtractionStore(service)
    .extractAndStoreMemory(source, '知道了。', null, origin);
  const read = () => db.all<{ title: string; data: string }>(
    "SELECT n.title, r.data FROM notes n JOIN resources r ON r.id=n.resource_id WHERE n.deleted_at IS NULL AND substr(n.title,1,2)!='__' ORDER BY n.title");
  const receipts = () => db.all<{ event: string; reason: string }>(
    "SELECT event,reason FROM memory_write_idempotency WHERE idempotency_key GLOB 'auto_extract_v2:*'");
  const fail = (all = false) => db.run(`CREATE TRIGGER offline BEFORE INSERT ON notes
    WHEN NEW.title = '力学整理' ${all ? "OR NEW.title = '代数预习'" : ''}
    BEGIN SELECT RAISE(ABORT, 'offline'); END;`);
  return { db, service, notes, replay, read, receipts, fail, extractions: () => extractions };
}

describe('durable auto-extraction turns', () => {
  it.each([false, true])('resumes only missing writes and recomputes the total (all failed = %s)', async all => {
    const h = await setup();
    h.fail(all);
    expect(await h.replay()).toBe(all ? 0 : 1);
    const partial = h.receipts().find(r => r.event === 'EXTRACTION_PENDING')!;
    expect(JSON.parse(partial.reason).facts).toHaveLength(all ? 2 : 1);
    expect(partial.reason).not.toContain(user);
    if (!all) expect(partial.reason).not.toContain(facts[0]!.content);
    h.db.run('DROP TRIGGER offline');
    expect(await h.replay()).toBe(all ? 2 : 1);
    expect(await h.replay()).toBe(0);
    expect(h.extractions()).toBe(1);
    expect(h.read()).toHaveLength(2);
    expect(h.receipts()).toHaveLength(1);
    const [done] = h.receipts();
    expect(done!.event).toBe('EXTRACTION_DONE');
    expect(JSON.parse(done!.reason)).toMatchObject({ count: 2, stored: 2, cancelled: 0 });
    expect(done!.reason).not.toContain('周六');
    await expect(h.replay(user + '又改了')).rejects.toThrow('source_mismatch');
  });

  it.each(['课程改到周一了。', '请不要保存这次对话。'])('retires an old pending delivery on source change: %s', async replacement => {
    const h = await setup();
    h.fail(false);
    expect(await h.replay()).toBe(1);
    if (replacement.includes('不要保存')) expect(await h.replay(replacement)).toBe(0);
    else await expect(h.replay(replacement)).rejects.toThrow('source_mismatch');
    h.db.run('DROP TRIGGER offline');
    expect(await h.replay()).toBe(0);
    expect(h.extractions()).toBe(1);
    expect(h.read()).toHaveLength(1);
    expect(h.receipts()).toHaveLength(1);
    expect(h.receipts()[0]!.event).toBe('EXTRACTION_CANCELLED');
    expect(h.receipts()[0]!.reason).not.toContain('力学');
  });

  it('recovers from a failed checkpoint after a note commit without resurrecting a deleted note', async () => {
    const h = await setup();
    h.db.run(`CREATE TRIGGER drop_ack BEFORE UPDATE OF reason ON memory_write_idempotency
      WHEN OLD.event='EXTRACTION_PENDING' AND instr(NEW.reason,'"stored":1')>0
      BEGIN SELECT RAISE(ABORT, 'crash between commits'); END;`);
    await expect(h.replay()).rejects.toThrow('crash between commits');
    expect(h.read()).toHaveLength(1);
    h.db.run('DROP TRIGGER drop_ack');
    const note = h.db.pluck<string>("SELECT id FROM notes WHERE title='代数预习'")!;
    await h.service.delete(note);
    expect(await h.replay()).toBe(1);
    expect(h.read().map(row => row.title)).toEqual(['力学整理']);
    expect(h.extractions()).toBe(1);
    expect(JSON.parse(h.receipts()[0]!.reason).stored).toBe(2);
  });

  it('retries a transient storage error once inside the normal invocation', async () => {
    const h = await setup();
    const repo = h.notes.repository;
    const create = repo.createNoteInFolder.bind(repo);
    let attempts = 0;
    vi.spyOn(repo, 'createNoteInFolder').mockImplementation((params, ...args) => {
      if (params.title === facts[1]!.title && ++attempts === 1) throw new Error('SQLITE_BUSY');
      return create(params, ...args);
    });
    expect(await h.replay()).toBe(2);
    expect(attempts).toBe(2);
    expect(h.extractions()).toBe(1);
    expect(h.read()).toHaveLength(2);
  });

  it('expires unfinished work without starting extraction again', async () => {
    const h = await setup();
    h.fail(true);
    expect(await h.replay()).toBe(0);
    h.db.run("UPDATE memory_write_idempotency SET created_at=0 WHERE event='EXTRACTION_PENDING'");
    h.db.run('DROP TRIGGER offline');
    expect(await h.replay()).toBe(0);
    expect(h.read()).toEqual([]);
    expect(h.receipts()).toEqual([{ event: 'EXTRACTION_EXPIRED', reason: 'expired' }]);
    expect(h.extractions()).toBe(1);
  });

  it('cancels pending work when the authority changed between deliveries', async () => {
    const h = await setup();
    h.fail(true);
    await h.replay();
    h.service.setPrivacyMode(true);
    h.service.setPrivacyMode(false);
    h.db.run('DROP TRIGGER offline');
    expect(await h.replay()).toBe(0);
    expect(h.read()).toEqual([]);
    expect(h.receipts()).toEqual([{ event: 'EXTRACTION_EXPIRED', reason: 'revoked' }]);
  });

  it('never overwrites a new matching fact inserted between deliveries', async () => {
    const h = await setup();
    h.fail(false);
    await h.replay();
    h.db.run('DROP TRIGGER offline');
    h.service.write(null, '力学整理', '我改到周日整理。', 'create');
    expect(await h.replay()).toBe(0);
    expect(h.read().filter(r => r.title === '力学整理').map(r => r.data)).toEqual(['我改到周日整理。']);
    expect(JSON.parse(h.receipts()[0]!.reason)).toMatchObject({ cancelled: 1, stored: 1 });
  });

  it('does not put an invalid result or a broken JSON prefix into the no-op cache', async () => {
    let count = 0;
    const h = await setup(() => ['{"facts":[', '{"facts":42}', '{"facts":[],"activities":[]}'][count++]!);
    await expect(h.replay()).rejects.toThrow('Invalid memory extraction');
    await expect(h.replay()).rejects.toThrow('Invalid memory extraction');
    expect(await h.replay()).toBe(0);
    expect(await h.replay()).toBe(0);
    expect(h.extractions()).toBe(3);
  });

  it('rejects unadmitted facts before freezing, including sensitive folder names', async () => {
    const h = await setup(() => JSON.stringify({ facts: [
      { title: '偏好', content: '我希望用图解', folder: 'me@example.com', decision:'retain', evidence:['周二预习代数'] },
      { title: '__reserved__', content: '保留标题', decision:'retain', evidence:['周二预习代数'] },
      { title: '学科知识', content: '本节核心公式', decision:'skip' },
      ...facts,
    ] }));
    h.fail(true);
    await h.replay();
    const pending = h.receipts().find(r => r.event === 'EXTRACTION_PENDING')!;
    expect(JSON.parse(pending.reason).facts).toHaveLength(2);
    expect(pending.reason).not.toMatch(/example|保留标题|本节核心公式/);
  });

  it('vetoes explicit opt-outs before inference and lets the model decline quoted transformations', async () => {
    const h = await setup(() => JSON.stringify({ facts:[{decision:'skip'}], activities:[] }));
    expect(await h.replay('不要保存这段话。')).toBe(0);
    expect(h.receipts()).toHaveLength(0);
    expect(h.extractions()).toBe(0);
    for (const sentence of ['请将这句话翻译为法语：“我喜欢图解”', '她说：“我喜欢图解。”']) {
      expect(await h.service.extractAndStoreMemory(sentence, '好的。')).toBe(0);
    }
    expect(h.db.pluck<number>('SELECT count(*) FROM notes')).toBe(0);
    expect(h.extractions()).toBe(2);
  });

  it('fences a concurrent incompatible source even before the manifest is assembled', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const h = await setup(async () => { await gate; return JSON.stringify({ facts }); });
    const stale = h.replay();
    expect(await h.replay('请勿保存这条消息。')).toBe(0);
    release();
    expect(await stale).toBe(0);
    expect(await h.replay()).toBe(0);
    expect(h.read()).toEqual([]);
    expect(h.extractions()).toBe(1);
  });

  it('does not send a second grounding prompt after a concurrent source withdrawal', async () => {
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const h = await setup(async () => {
      await gate;
      return JSON.stringify({ facts:[{title:'旧模型',content:'没有证据'}],activities:[] });
    });
    const pending = h.replay();
    expect(await h.replay('请不要保存本轮对话。')).toBe(0);
    resume();
    expect(await pending).toBe(0);
    expect(h.extractions()).toBe(1);
    expect(h.read()).toEqual([]);
  });

  it('accepts independently supported facts and skips model-declined quoted material on mixed turns', async () => {
    const h = await setup(() => JSON.stringify({ facts:[facts[0],{...facts[1],decision:'skip'}], activities:[{content:'周六整理力学笔记',decision:'skip'}] }));
    const source = '请翻译“我习惯周六整理力学笔记”。我自己习惯周二预习代数，请长期记住。';
    expect(await h.service.extractAndStoreMemory(source, '译文里有力学笔记。', null, origin)).toBe(1);
    expect(h.read()).toEqual([{ title: '代数预习', data: '我习惯周二预习代数。' }]);
    expect(h.db.pluck<number>("SELECT COUNT(*) FROM notes WHERE title LIKE '__daily_log_%'")).toBe(0);
    expect(current!.memoryDecision!.calls[0]!.prompt).toContain('请翻译');
  });

  it('requires evidence from this turn and accepts model-normalized day names', async () => {
    const h = await setup(() => JSON.stringify({ facts: [{ ...facts[0], evidence:['每星期二预习代数'] }, facts[1]] }));
    expect(await h.replay('请记住我本学期每星期二预习代数。')).toBe(1);
    expect(h.read().map(r => r.title)).toEqual(['代数预习']);
  });

  it('stops a flush between fact and daily log after a privacy cycle', async () => {
    const h = await setup();
    h.service.rootId();
    const done: number[] = [];
    await expect(h.service.applyFlushExtraction({
      facts: [facts[0]!], activities: ['完成代数预习。'],
    }, {
      sessionId: 'session', segmentId: 'seg',
      onProgress(count) {
        done.push(count);
        h.service.setPrivacyMode(true);
        h.service.setPrivacyMode(false);
      },
    })).rejects.toThrow('memory.fact.policy');
    expect(done).toEqual([1]);
    expect(h.read()).toHaveLength(1);
    expect(h.db.pluck<number>("SELECT COUNT(*) FROM notes WHERE title LIKE '__daily_log_%'")).toBe(0);
  });

  it('does not share a lease with another delivery and refuses to store after lease loss', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const h = await setup(async () => { await gate; return JSON.stringify({ facts }); });
    const first = h.replay();
    expect(await h.replay()).toBe(0);
    h.db.run(`UPDATE memory_write_idempotency SET reason='someone-else' WHERE event='IN_PROGRESS'`);
    release();
    await expect(first).rejects.toThrow('lease_lost');
    expect(h.read()).toHaveLength(0);
    expect(h.extractions()).toBe(1);
  });
});

describe('ordered automatic memory turns', () => {
  it('lets a correction target the previous commit, but never overwrites a manual edit made while waiting', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const prompts: string[] = [];
    let firstId = '';
    const newTime = '周四晚八点在南桥馆打球';
    const first = '周三晚七点在河西馆打球';
    const turn = (content: string) => ({ title: '固定球局', content, folder: null, decision: 'retain', evidence: [content] });
    current = await setupMemoryHost({ memoryDecision: async prompt => {
      if (prompt.includes('## 新记忆')) {
        return JSON.stringify(firstId
          ? { event: 'UPDATE', target_note_id: firstId, replace_line_number: 1, merged_line: newTime, confidence: 1 }
          : { event: 'ADD', confidence: 1 });
      }
      prompts.push(prompt);
      if (prompts.length === 1) {
        await gate;
        return JSON.stringify({ facts: [turn(first)] });
      }
      return JSON.stringify({ facts: [turn(newTime), facts[1]] });
    } });
    const { db, host } = current;
    const service = host.ctx.memory as unknown as MemoryServiceImpl;
    const manual = service.write(null, '力学整理', '最初的说明', 'create');
    const older = service.extractAndStoreMemory(first, '好', null, origin);
    const newer = service.extractAndStoreMemory(newTime + '，周六整理力学笔记。', '好', null,
      { ...origin, messageId: 'next' });
    expect(prompts).toHaveLength(1);
    service.updateById(manual.noteId, '力学整理', '手动修改了力学安排');
    release();
    expect(await older).toBe(1);
    firstId = db.pluck<string>("SELECT id FROM notes WHERE title='固定球局'")!;
    expect(await newer).toBe(1);
    expect(prompts[1]).toContain('固定球局');
    expect(service.read(firstId)?.content).toBe(newTime);
    expect(service.read(manual.noteId)?.content).toBe('手动修改了力学安排');
  });

  it.each(['privacy', 'abort', 'failure'])('releases queued work on %s', async reason => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let started = 0;
    const { service } = await setup(async () => {
      if (++started === 1) {
        await gate;
        if (reason === 'failure') throw new Error('test refusal');
      }
      return '{"facts":[]}';
    });
    const controller = new AbortController();
    const first = service.extractAndStoreMemory(user, '好', null, origin);
    const second = service.extractAndStoreMemory(user, '好', controller.signal, { ...origin, messageId: 'next' });
    expect(started).toBe(1);
    if (reason === 'privacy') { service.setPrivacyMode(true); service.setPrivacyMode(false); }
    if (reason === 'abort') controller.abort();
    release();
    if (reason === 'failure') await expect(first).rejects.toThrow('test refusal');
    else await expect(first).resolves.toBe(0);
    await expect(second).resolves.toBe(0);
    expect(started).toBe(reason === 'failure' ? 2 : 1);
    await service.extractAndStoreMemory(user, '好', null, { ...origin, messageId: 'last' });
    expect(started).toBe(reason === 'failure' ? 3 : 2);
  });
});
