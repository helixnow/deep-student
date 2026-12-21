import { describe, expect, it, vi } from 'vitest';
import type { StudyContextResolution } from '../../chat/api.ts';
import { tokenizer } from '../../../platform/native/tokenizer/index.ts';
import { chooseTitleLink } from '../src/tools/retrieval-title-link.ts';
import { hit, response, retrievalHost } from './retrieval-host.ts';

describe('title selection without labels or gold answers', () => {
  const rank = [0, 1, 2];
  const choose = (text: string, titles: string[], query = '方向', cap?: number) =>
    chooseTitleLink(query, ['Doc', 'Next', 'Other', ...titles].map((title, i) => ({ title, text: i ? '' : text })), rank, cap);

  it('uses only the visible Unicode prefix, whole normalized titles and no query terms', () => {
    expect(choose('😀《向量空间》', ['向量空间'], '方向', 10)).toBe(3);
    expect(choose('😀《向量空间》', ['向量空间'], '方向', 9)).toBeNull();
    expect(choose('《向量空间》', ['向量空间'], '请解释《向量空间》')).toBeNull();
    expect(choose('Lagrangian', ['Lagrange'])).toBeNull();
    expect(choose('Newton', ['NEWTON', 'newton.'])).toBeNull();
    expect(choose('only xyz', ['xyz'])).toBeNull();
  });
  it('keeps the first two destinations and abstains on equally strong matches', () => {
    expect(choose('matrix theory; matrix', ['matrix', 'matrix theory'])).toBe(4);
    expect(choose('《向量空间》《曲线积分》', ['向量空间', '曲线积分'])).toBeNull();
    expect(chooseTitleLink('foo', [], rank)).toBeNull();
  });
});

type Row = { fullNote?: true; title: string; sourceId: string; snippet: string; citationTag: string;
  titleLink?: { sourceId: string; resourceHash: string } };
async function fixture() {
  const h = await retrievalHost();
  const { ctx } = h.host;
  Object.assign(ctx.nativeTokenizer, tokenizer);
  const db = ctx.vfsDatabase.getConnSafe();
  const folder = 'fld_linear';
  function createFolder(id: string) {
    ctx.vfsRepo.folders.createFolder(db, { id, title: id, isExpanded: true, isFavorite: false,
      sortOrder: 0, createdAt: Date.now(), updatedAt: Date.now() });
  }
  createFolder(folder);
  createFolder('fld_other');
  const add = (title: string, content: string, folderId = folder) => {
    const note = ctx.notes.repository.createNote({ title, content, tags: [] }, db);
    ctx.vfsRepo.folders.addItemToFolder(db, {
      id: 'fi_' + note.id, folderId, itemType: 'note', itemId: note.id, sortOrder: 0, createdAt: Date.now(),
    });
    return { ...note, content };
  };
  const link = add('向量空间定理', '维数等于一组基中向量的个数。');
  const seed = add('复习讲义', '下周考什么？详见 [[向量空间定理]]。');
  const second = add('考试时间', '每周三下午。');
  const third = add('往年复习讲义', '数学复习题库。'.repeat(50));
  const original = [seed, second, third];
  const hits = original.map(n => {
    const item = hit(n.resourceId);
    Object.assign(item.hit, { text: n.content, title: n.title, sourceId: n.id, folderId: folder });
    return item;
  });
  h.search.mockImplementation(async () => response(hits));
  const study = { sessionId: h.context().session_id, spaceId: 'course', workspaceId: null, runtimeRootId: null,
    rootFolderId: folder, folderIds: [folder], spaceRootFolderPath: null, contextLabel: null,
    memoryScope: 'space_isolated' as const, kbRestricted: true };
  const resolver = vi.fn((): StudyContextResolution => ({ kind: 'resolved', value: study }));
  h.executor.deps!.scope.resolveTurnStudyContext = resolver;
  let round = 0;
  async function run(args = {}, message = h.context().message_id + '_' + ++round, name = 'builtin-rag_search'): Promise<Row[]> {
    const result = await h.executor.execute({ id: 'search', name, arguments: {
      top_k: 3, query: '考试要点', enable_reranking: false, ...args,
    } }, { ...h.context(), message_id: message, study_context: study });
    expect(result.success, result.error ?? '').toBe(true);
    return (result.output as { sources: Row[] }).sources;
  }
  const setMode = (mode: string) => ctx.settings.save('retrieval.title_link_mode', mode);
  return { h, db, link, original, seed, third, hits, add, run, setMode, resolver };
}

describe('bounded title-link route in the host executor', () => {
  it('defaults to shadow, ignores tool overrides and applies one verified link under the same token budget', async () => {
    const f = await fixture();
    try {
      const shadow = await f.run({ title_link_mode: 'apply' });
      expect(shadow.map(s => s.sourceId)).toEqual(f.original.map(s => s.id));
      f.setMode('apply');
      const rows = await f.run();
      expect(rows.slice(0, 2)).toEqual(shadow.slice(0, 2));
      expect(rows[2]).toMatchObject({ sourceId: f.link.id, snippet: f.link.content, citationTag: '[知识库-3]',
        titleLink: { sourceId: f.seed.id, resourceHash: expect.any(String) } });
      expect(f.h.search).toHaveBeenCalledTimes(2);
      f.setMode('off');
      expect(await f.run()).toEqual(shadow);
    } finally { await f.h.dispose(); }
  });

  it('does not promote a different entity, aliases, deleted notes or a body with the wrong digest', async () => {
    const f = await fixture();
    try {
      f.setMode('apply');
      const baseline = async () => expect((await f.run())[2]?.sourceId).toBe(f.third.id);
      f.db.run('UPDATE note_links SET target_id = ? WHERE source_id = ?', [f.third.id, f.seed.id]);
      await baseline();
      f.db.run('UPDATE note_links SET target_id = ? WHERE source_id = ?', [f.link.id, f.seed.id]);
      f.db.run('UPDATE resources SET data = ? WHERE id = ?', ['wrong content', f.link.resourceId]);
      await baseline();
      f.db.run('UPDATE resources SET data = ? WHERE id = ?', [f.link.content, f.link.resourceId]);
      const duplicate = f.add('向量空间定理', '同名不同资料');
      await baseline();
      f.db.run("UPDATE notes SET deleted_at = 'deleted' WHERE id = ?", [duplicate.id]);
      expect((await f.run())[2]?.sourceId).toBe(f.link.id);
      f.db.run("UPDATE notes SET deleted_at = 'deleted' WHERE id = ?", [f.link.id]);
      await baseline();
    } finally { await f.h.dispose(); }
  });

  it('requires current scope, explicit resource inclusion, trusted origin and a fresh citation ledger', async () => {
    const f = await fixture();
    try {
      f.setMode('apply');
      expect((await f.run({ resource_ids: f.original.map(n => n.resourceId) }))[2]?.sourceId).toBe(f.third.id);
      expect((await f.run({}, 'repeated'))[2]?.sourceId).toBe(f.link.id);
      expect((await f.run({}, 'repeated'))[2]?.sourceId).toBe(f.third.id);
      f.db.run('UPDATE resources SET metadata_json = ? WHERE id = ?', [
        JSON.stringify({ extra: { trust_origin: 'web_untrusted' } }), f.link.resourceId]);
      expect((await f.run())[2]?.sourceId).toBe(f.third.id);
      f.db.run('UPDATE resources SET metadata_json = NULL WHERE id = ?', [f.link.resourceId]);
      f.db.run("UPDATE folder_items SET folder_id = 'fld_other' WHERE item_id = ?", [f.link.id]);
      expect((await f.run())[2]?.sourceId).toBe(f.third.id);
      f.db.run("UPDATE folder_items SET folder_id = 'fld_linear' WHERE item_id = ?", [f.link.id]);
      f.resolver.mockReturnValue({ kind: 'unavailable', reason: 'space_deleted' });
      expect(await f.run()).toEqual([]);
    } finally { await f.h.dispose(); }
  });

  it('uses the full verified note for a misbound excerpt only when it fits', async () => {
    const f = await fixture();
    try {
      f.hits[0]!.hit.text = 'incorrect '.repeat(20);
      expect((await f.run())[0]?.snippet).toBe(f.seed.content);
      f.hits[0]!.hit.text = 'wrong';
      expect((await f.run()).some(s => s.sourceId === f.seed.id)).toBe(false);
    } finally { await f.h.dispose(); }
  });

  it('rejects more expensive replacement JSON and an edit while tokenizing', async () => {
    const f = await fixture();
    try {
      f.setMode('apply');
      f.hits[2]!.hit.text = f.third.content.slice(0, 12);
      expect((await f.run())[2]?.sourceId).toBe(f.third.id);
      f.hits[2]!.hit.text = f.third.content;
      const encode = vi.spyOn(f.h.host.ctx.nativeTokenizer, 'encode').mockImplementationOnce((text, model) => {
        f.db.run("UPDATE notes SET deleted_at = 'deleted' WHERE id = ?", [f.link.id]);
        return tokenizer.encode(text, model);
      });
      expect((await f.run())[2]?.sourceId).toBe(f.third.id);
      expect(encode).toHaveBeenCalledTimes(2);
    } finally { await f.h.dispose(); }
  });

  it('drops an otherwise valid selected note whose binding changes during reranking', async () => {
    const f = await fixture();
    try {
      const reranker = f.h.executor.deps!.reranker;
      reranker.getRerankerModelConfig = async () => ({ id: 'r', enabled: true, isReranker: true, isMultimodal: false });
      reranker.callRerankerApi = async (_q, chunks) => {
        f.db.run("UPDATE folder_items SET folder_id = 'fld_other' WHERE item_id = ?", [f.seed.id]);
        return chunks;
      };
      const rows = await f.run({ enable_reranking: true });
      expect(rows.map(s => s.sourceId)).toEqual(f.original.slice(1).map(s => s.id));
    } finally { await f.h.dispose(); }
  });
});

describe('explicit small-folder read', () => {
  const request = { read_all_notes: true, folder_ids: ['fld_linear'], top_k: 4, resource_types: ['note'] };
  const policy = { sessionId: 'sess_retrieval', folderId: 'fld_linear', maxTokens: 5000, maxChars: 8000 };

  it('reads all four complete notes only on explicit and authorized request within both measured limits', async () => {
    const f = await fixture();
    try {
      const { ctx } = f.h.host;
      const run = (args = request) => f.run(args, undefined, 'builtin-unified_search');
      const save = (options = policy) => ctx.settings.save('retrieval.small_folder_policy', JSON.stringify(options));
      expect((await run()).some(row => row.fullNote)).toBe(false);
      save();
      expect((await run({ ...request, read_all_notes: false })).some(row => row.fullNote)).toBe(false);
      expect((await f.run({ ...request, folder_ids: [17] })).some(row => row.fullNote)).toBe(false);
      expect((await f.run({ ...request, resource_ids: 'id' })).some(row => row.fullNote)).toBe(false);
      expect((await run({ ...request, top_k: 3 })).some(row => row.fullNote)).toBe(false);
      const rows = await run();
      expect(rows.map(row => row.snippet)).toEqual([...f.original, f.link].map(n => n.content));
      expect(rows.every(row => row.fullNote)).toBe(true);
      const visible = ctx.chatPipeline.sanitizeRetrievalOutputForLlm('unified_search', { sources: rows });
      const payload = JSON.stringify(visible);
      const measured = { ...policy, maxTokens: tokenizer.encode(payload).length, maxChars: Array.from(payload).length };
      save(measured);
      expect(await run()).toEqual(rows);
      save({ ...measured, maxTokens: measured.maxTokens - 1 });
      expect((await run()).some(row => row.fullNote)).toBe(false);
      save({ ...measured, maxChars: measured.maxChars - 1 });
      expect((await run()).some(row => row.fullNote)).toBe(false);
    } finally { await f.h.dispose(); }
  });

  it('keeps an index-disabled note out of both full-folder and wiki-link reads', async () => {
    const f = await fixture();
    try {
      const { ctx } = f.h.host;
      ctx.settings.save('retrieval.small_folder_policy', JSON.stringify(policy));
      f.setMode('apply');
      expect((await f.run(request)).map(row => row.fullNote)).toEqual([true, true, true, true]);
      expect((await f.run())[2]?.sourceId).toBe(f.link.id);
      ctx.vfsRepo.indexStates.markDisabledWithReason(f.db, f.link.resourceId, 'user disabled');
      const ordinary = await f.run();
      expect(ordinary.map(row => row.sourceId)).toEqual(f.original.map(n => n.id));
      expect(await f.run(request)).toEqual(ordinary);
    } finally { await f.h.dispose(); }
  });

  it('never partially reads a mixed folder, a mismatched session, or a note exceeding the output window', async () => {
    const f = await fixture();
    try {
      const save = (options = policy) => f.h.host.ctx.settings.save('retrieval.small_folder_policy', JSON.stringify(options));
      const checkFallback = async () => {
        const rows = await f.run(request);
        expect(rows).toHaveLength(3);
        expect(rows.some(row => row.fullNote)).toBe(false);
      };
      save({ ...policy, sessionId: 'other' });
      await checkFallback();
      save();
      f.db.run("UPDATE folder_items SET item_type = 'file' WHERE item_id = ?", [f.link.id]);
      await checkFallback();
      f.db.run("UPDATE folder_items SET item_type = 'note' WHERE item_id = ?", [f.link.id]);
      expect((await f.run(request)).every(row => row.fullNote)).toBe(true);
      f.add('太长的笔记', 'a'.repeat(1501));
      const rows = await f.run({ ...request, top_k: 5 });
      expect(rows).toHaveLength(3);
      expect(rows.some(row => row.fullNote)).toBe(false);
    } finally { await f.h.dispose(); }
  });
});
