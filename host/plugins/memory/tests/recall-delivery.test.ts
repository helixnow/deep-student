import { CitationLedger } from '../src/citation-ledger.ts';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentToolExecutorRegistry } from '../../agent-skills/api.ts';
import type { ExecutionContext, ToolExecutor } from '../../chat/api.ts';
import type { MemoryOperationScope, MemorySearchResult } from '../api.ts';
import type { MemoryServiceImpl } from '../src/service.ts';
import type { FusedRetrievalHit } from '../../vfs-index/api.ts';
import { currentRecallRows, packMemoryToolRows } from '../src/recall-delivery.ts';
import { globalToolContext, setupMemoryHost, type MemoryHost } from './support.ts';

let host: MemoryHost | undefined;
afterEach(async () => { await host?.dispose(); host = undefined; });

async function setup(decide?: (prompt: string) => string) {
  host = await setupMemoryHost({ memoryDecision: decide });
  return { h: host, svc: host.host.ctx.memory as unknown as MemoryServiceImpl };
}

function fakeIndex(h: MemoryHost, ids: string[], before?: () => void, wrongText?: string) {
  // Snapshot the index first. Only the payload-mismatch test corrupts its text.
  const indexed = ids.map(id => h.db.pluck<string>('SELECT data FROM resources WHERE id = ?1', [id])!);
  h.retrieval.responder = request => {
    before?.();
    const hits: FusedRetrievalHit[] = ids.map((resourceId, i) => ({
      hit: {
        identity: { resourceId, chunkIndex: 0, pageIndex: null, timeRange: null },
        embeddingId: '', text: wrongText ?? indexed[i]!, title: null, resourceType: 'note', sourceId: null,
        folderId: null, blobHash: null, imageUrl: null, rawScore: null, metadata: null,
      },
      rrfScore: 1 - i * 0.05, normalizedScore: null, rerankScore: null, provenance: [],
    }));
    return { capabilitySnapshot: {} as never,
      plan: { queryModality: 'text', topK: request.topK, routes: [], imageFallbackChain: [] },
      result: { hits, failures: [] }, queryDerivations: [] };
  };
}

describe('memory source integrity and live authorization', () => {
  it('keeps an ordinary authorized result with a correct payload', async () => {
    const { h, svc } = await setup();
    const note = svc.write(null, '物理', '物理周三', 'create');
    fakeIndex(h, [note.resourceId]);
    const rows = await svc.search('物理', 3);
    expect((await svc.compress('物理', rows)).map(r => r.chunkText)).toEqual(['物理周三']);
  });

  it('respects privacy mode already active before search without requesting retrieval', async () => {
    const { h, svc } = await setup();
    const note = svc.write(null, '数学', '数学周五', 'create');
    fakeIndex(h, [note.resourceId]);
    svc.config.setPrivacyMode(true);
    expect(await svc.search('数学', 3)).toEqual([]);
    expect(h.retrieval.requests).toHaveLength(0);
  });

  it('uses authoritative content even for a correct id and wrong payload, including internal decisions', async () => {
    const { h, svc } = await setup();
    const note = svc.write(null, '物理', '我说物理课改到周三', 'create');
    fakeIndex(h, [note.resourceId], undefined, '化学课周四（错误索引）');
    const found = await svc.search('物理', 3);
    expect(found[0]?.chunkText).toBe('我说物理课改到周三');
    expect((await svc.searchForPurpose('物理', 3, 'internal_dedup'))[0]?.chunkText).toBe('我说物理课改到周三');
    expect(currentRecallRows(found)).toBe(true);
    expect(await svc.compress('物理', found.map(row => ({ ...row })))).toEqual([]);
    found[0]!.chunkText = '同一版本但正文已被掉包';
    expect(await svc.compress('物理', found)).toEqual([]);
  });

  it('invalidates the in-flight request when privacy is enabled then disabled', async () => {
    const { h, svc } = await setup();
    const note = svc.write(null, '物理', '周三', 'create');
    fakeIndex(h, [note.resourceId], () => { svc.config.setPrivacyMode(true); svc.config.setPrivacyMode(false); });
    expect(await svc.search('物理', 3)).toEqual([]);
    expect(svc.getTags(note.noteId).some(t => t.startsWith('_hits:'))).toBe(false);
    fakeIndex(h, [note.resourceId]);
    expect(await svc.search('物理', 3)).toHaveLength(1);
  });

  it('drops the entire mixed summary after a source is archived while the model runs', async () => {
    let mutate!: () => void;
    const { h, svc } = await setup(() => { mutate(); return '包含已归档的旧结论'; });
    const a = svc.write(null, '物理', '物'.repeat(160), 'create');
    const b = svc.write(null, '数学', '数'.repeat(160), 'create');
    fakeIndex(h, [a.resourceId, b.resourceId]);
    mutate = () => { h.db.run("UPDATE notes SET tags = '[\"_archived\"]' WHERE id = ?1", [a.noteId]); };
    const rows = await svc.search('作业', 3);
    expect(rows).toHaveLength(2);
    const compressed = await svc.compress('作业', rows);
    expect(h.memoryDecision!.calls).toHaveLength(1);
    expect(compressed).toEqual([]);
    expect(h.memoryDecision!.calls[0]!.prompt).toContain(a.noteId);
    expect((await svc.search('作业', 3)).map(row => row.noteId)).toEqual([b.noteId]);
  });

  it('keeps the originating isolated namespace and refuses the same source moved elsewhere', async () => {
    const { h, svc } = await setup();
    const make = (id: string): MemoryOperationScope => {
      const now = Date.now();
      const rootFolderId = 'fld_' + id;
      h.repos.folders.createFolder(h.db, { id: rootFolderId, title: '同名课程', isExpanded: true,
        isFavorite: false, sortOrder: 0, createdAt: now, updatedAt: now });
      h.repos.studySpaces.upsertProfile(h.db, { spaceId: id, rootFolderId, memoryScope: 'space_isolated' });
      return { spaceId: id, rootFolderId, memoryScope: 'space_isolated' };
    };
    const a = make('A'), b = make('B');
    const one = svc.scoped(a).write(null, '物理', 'A 班周三', 'create');
    const two = svc.scoped(b).write(null, '物理', 'B 班周五', 'create');
    fakeIndex(h, [two.resourceId, one.resourceId]);
    const rows = await svc.search('物理', 3, null, a);
    expect((await svc.compress('物理', rows)).map(r => r.noteId)).toEqual([one.noteId]);
    h.db.run('UPDATE folder_items SET folder_id = ?1 WHERE item_id = ?2',
      [h.repos.studySpaces.getProfile(h.db, 'B')!.memoryFolderId!, one.noteId]);
    expect(await svc.compress('物理', rows)).toEqual([]);
  });

  it('does not resurrect an issued result after a delete and restore with the exact same timestamps', async () => {
    const { h, svc } = await setup();
    const note = svc.write(null, '数学', '周一', 'create');
    fakeIndex(h, [note.resourceId]);
    const rows = await svc.search('数学', 2);
    expect(rows).toHaveLength(1);
    h.db.run('UPDATE notes SET deleted_at = updated_at WHERE id = ?1', [note.noteId]);
    h.db.run('UPDATE notes SET deleted_at = NULL WHERE id = ?1', [note.noteId]);
    expect(await svc.compress('数学', rows)).toEqual([]);
    expect(await svc.search('数学', 2)).toHaveLength(1);
  });
});

function result(noteId: string, chunkText: string, score = 1): MemorySearchResult {
  return { noteId, noteTitle: '实验', folderPath: '记录', chunkText, score, updatedAt: '2026-11-02T00:00:00Z' };
}

it('skips an oversized full row, keeps attribution, counts escaping, and uses deferred references', () => {
  const items = [result('large', '😀'.repeat(2000)), result('small', '林说“仅这周”\n张说"周三"')];
  const output = packMemoryToolRows(items, 600);
  expect(output.results).toEqual(items.slice(1));
  expect(output.sources[0]!.metadata.updated_at).toBe(items[1]!.updatedAt);
  expect(output.readNoteIds).toEqual(['large']);
  const exact = JSON.stringify(output).length;
  expect(packMemoryToolRows(items, exact)).toEqual(output);
  expect(JSON.stringify(packMemoryToolRows(items, exact - 1)).length).toBeLessThan(exact);
});

it('preserves candidate order regardless of dates for the model to assess', () => {
  const rows = [result('a','2024年11月'),result('b','2026-11-01')];
  expect(packMemoryToolRows(rows).results.map(row=>row.noteId)).toEqual(['a','b']);
});

it('applies the exact budget at the real memory_search tool event, including both legacy views', async () => {
  const registry = new AgentToolExecutorRegistry();
  host = await setupMemoryHost({ agentTools: { registerToolExecutors: items => registry.register(items) },
    memoryDecision: () => '{"event":"NONE"}' });
  const svc = host.host.ctx.memory as unknown as MemoryServiceImpl;
  const executor = registry.all().find(t => t.name() === 'MemoryToolExecutor') as ToolExecutor;
  const ids = Array.from({ length: 8 }, (_, i) => svc.write(null, '错题' + i, '😀'.repeat(195) + i, 'create').resourceId);
  fakeIndex(host, ids);
  let emitted: unknown;
  const context = {
    ...globalToolContext('sess_m'),
    block_id: 'blk_m', tool_call_id: 'call_m', cancellation_token: null, isCancelled: () => false,
    emitToolCallStart() {}, emitToolCallEnd(value: { result: unknown }) { emitted = value.result; },
    emitToolCallError(error: string) { throw new Error(error); },
  } as unknown as ExecutionContext;
  const result = await executor.execute({ id: 'call_m', name: 'builtin-memory_search',
    arguments: { query: '错题', top_k: 8 } }, context);
  expect(result.success).toBe(true);
  expect(result.output).toEqual(emitted);
  expect(JSON.stringify(emitted).length).toBeLessThanOrEqual(6000);
  const output = emitted as ReturnType<typeof packMemoryToolRows>;
  expect(output.omitted).toBeGreaterThan(0);
  expect(output.count + output.omitted).toBe(8);
  expect(output.count).toBeGreaterThan(0);
  expect(output.sources.every(x => x.snippet.startsWith('😀'.repeat(195)))).toBe(true);
});

it('fetches the current value by id without an index and rejects revoke / regrant before emission', async () => {
  const registry = new AgentToolExecutorRegistry();
  host = await setupMemoryHost({ agentTools: { registerToolExecutors: items => registry.register(items) },
    memoryDecision: () => '{"event":"NONE"}' });
  const svc = host.host.ctx.memory as unknown as MemoryServiceImpl;
  const executor = registry.all().find(t => t.name() === 'MemoryToolExecutor') as ToolExecutor;
  const note = svc.write(null, '物理课', '周三', 'create');
  const context = {
    ...globalToolContext('sess_m'),
    block_id: 'blk_m', tool_call_id: 'call_m', cancellation_token: null, isCancelled: () => false,
    emitToolCallStart() {}, emitToolCallEnd() {}, emitToolCallError(error: string) { throw new Error(error); },
  } as unknown as ExecutionContext;
  const read = () => executor.execute({ id: 'call_m', name: 'builtin-memory_read',
    arguments: { note_id: note.noteId } }, context);
  const pending = read();
  svc.config.setPrivacyMode(true);
  svc.config.setPrivacyMode(false);
  expect((await pending).output).toEqual({ found: false, note_id: note.noteId });
  const corrected = read();
  svc.updateById(note.noteId, null, '已改周五', 'tool_call');
  expect((await corrected).output).toMatchObject({ found: true, content: '已改周五' });
  expect(host.retrieval.requests).toHaveLength(0);
});

it('shares memory citations across direct and unified searches in a reply', () => {
  const ledger = new CitationLedger();
  ledger.assign('memory', 'note:b');
  const packed = packMemoryToolRows([result('a', '英语'), result('b', '课程')], 6000, ledger);
  expect(packed.sources).toMatchObject([
    { noteId: 'a', citationTag: '[记忆-2]' },
    { noteId: 'b', citationTag: '[记忆-1]' },
  ]);
});
