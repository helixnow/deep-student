import { describe, expect, it } from 'vitest';
import { createGroupWithConn, createSessionWithConn, updateSessionGroupWithConn } from '../../chat/api.ts';
import { hit, response, retrievalHost } from './retrieval-host.ts';

type Host = Awaited<ReturnType<typeof retrievalHost>>;
const folderA = 'fld_course_a', folderB = 'fld_course_b';

function bindSession(h: Host, scoped: boolean) {
  const { ctx } = h.host;
  const sid = h.context().session_id;
  const db = ctx.vfsDatabase.getConnSafe(), chat = ctx.chatSession.database.getConnSafe();
  const common = { persistStatus: 'active' as const, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' };
  for (const [id, folderId] of [['course_a', folderA], ['course_b', folderB]] as const) {
    ctx.vfsRepo.folders.createFolder(db, { id: folderId, title: id, isExpanded: true, isFavorite: false,
      sortOrder: 0, createdAt: Date.now(), updatedAt: Date.now() });
    createGroupWithConn(chat, { id, name: id, rootFolderId: folderId, defaultSkillIds: [],
      pinnedResourceIds: [folderId], sortOrder: 0, ...common });
    ctx.vfsRepo.studySpaces.upsertProfile(db, { spaceId: id, rootFolderId: folderId, memoryScope: 'space_isolated' });
  }
  createSessionWithConn(chat, { id: sid, mode: 'chat', groupId: scoped ? 'course_a' : null, titleLocked: false, ...common });
  const add = (title: string, content: string, indexed = content, folderId = folderA) => {
    const n = ctx.notes.repository.createNoteInFolder({ title, content }, folderId, db);
    const result = hit(n.resourceId);
    Object.assign(result.hit, { sourceId: n.id, title, text: indexed, folderId });
    return result;
  };
  const move = () => updateSessionGroupWithConn(chat, sid, 'course_b');
  const run = async (name = 'builtin-rag_search', rerank = true) => {
    const current = ctx.chatRetrievalScope.resolveTurnStudyContext!(ctx.chatSession.database, sid);
    expect(current.kind).toBe('resolved');
    const result = await h.executor.execute({ id: 'search', name, arguments: {
      query: 'course', top_k: 6, enable_reranking: rerank,
    } }, { ...h.context(), study_context_resolution: current });
    expect(result.success, result.error ?? '').toBe(true);
    return (result.output as { sources: Array<{ snippet: string }> }).sources.map(s => s.snippet);
  };
  return { db, add, move, run };
}

describe('live authority at provider and citation boundaries', () => {
  it.each([false, true])('corrects misbound text before ranking and delivery, scoped=%s', async scoped => {
    const h = await retrievalHost();
    try {
      const f = bindSession(h, scoped);
      const hits = [f.add('valid', 'correct'), f.add('recoverable', 'live', 'retired and unrelated'),
        f.add('too large', 'lengthy current source', 'bad'), f.add('other course', 'biology', 'biology', folderB)];
      h.search.mockResolvedValue(response(hits));
      const reranker = h.executor.deps!.reranker;
      const sent: string[][] = [];
      reranker.getRerankerModelConfig = async () => ({ id: 'r', enabled: true, isReranker: true, isMultimodal: false });
      reranker.callRerankerApi = async (_query, chunks) => {
        sent.push(chunks.map(c => c.chunk.text));
        return chunks;
      };
      const expected = scoped ? ['correct', 'live'] : ['correct', 'live', 'biology'];
      expect(await f.run()).toEqual(expected);
      expect(sent).toEqual([expected]);
      expect(await f.run('builtin-rag_search', false)).toEqual(expected);
    } finally { await h.dispose(); }
  });

  it('rechecks the note after resolving the model and again after the reranking call', async () => {
    const h = await retrievalHost();
    try {
      const f = bindSession(h, false);
      const a = f.add('current', 'A'), b = f.add('disabled during configuration', 'B'), c = f.add('deleted during ranking', 'C');
      h.search.mockResolvedValue(response([a, b, c]));
      const sent: string[] = [];
      const reranker = h.executor.deps!.reranker;
      reranker.getRerankerModelConfig = async () => {
        h.host.ctx.vfsRepo.indexStates.markDisabledWithReason(f.db, b.hit.identity.resourceId, 'withdrawn');
        return { id: 'r', enabled: true, isReranker: true, isMultimodal: false };
      };
      reranker.callRerankerApi = async (_query, chunks) => {
        sent.push(...chunks.map(row => row.chunk.text));
        f.db.run("UPDATE notes SET deleted_at = 'deleted' WHERE id = ?", [c.hit.sourceId]);
        return chunks;
      };
      expect(await f.run()).toEqual(['A']);
      expect(sent).toEqual(['A', 'C']);
    } finally { await h.dispose(); }
  });

  it('checks the text delivered by a multimodal reranker as well', async () => {
    const h = await retrievalHost();
    try {
      const f = bindSession(h, false);
      h.search.mockResolvedValue(response([f.add('first', 'current', 'indexed retired text'), f.add('second', 'visible')]));
      const sent: string[] = [];
      const reranker = h.executor.deps!.reranker;
      reranker.getVlRerankerModelConfig = async () => ({ id: 'vl', enabled: true, isReranker: true, isMultimodal: true });
      reranker.callMultimodalRerankerApi = async (_query, documents) => {
        sent.push(...documents.map(d => d.text ?? ''));
        return documents.map((_, index) => ({ index, relevance_score: .95 }));
      };
      const result = await h.executor.execute({ id: 'mixed', name: 'builtin-rag_search', arguments: {
        query: 'lecture', query_mode: 'mixed', query_image_base64: 'YWJj', enable_reranking: true,
      } }, h.context());
      expect(result.success, result.error ?? '').toBe(true);
      expect(sent).toEqual(['current', 'visible']);
      expect(JSON.stringify(result.output)).not.toContain('retired');
    } finally { await h.dispose(); }
  });

  it('does not give the compressor old results if the session already moved during search', async () => {
    let compressions = 0;
    const h = await retrievalHost({ memory: {
      getRootFolderId: () => null, isCurrent: () => true,
      async compress() { compressions++; return []; },
    } });
    try {
      const f = bindSession(h, true);
      h.memorySearch.mockImplementation(async () => {
        f.move();
        return [{ noteId: 'memA', noteTitle: 'private', folderPath: 'A', chunkText: 'old A', score: .9 }];
      });
      expect(await f.run('builtin-unified_search', false)).toEqual([]);
      expect(h.memorySearch).toHaveBeenCalledOnce();
      expect(compressions).toBe(0);
    } finally { await h.dispose(); }
  });

  it.each([false, true])('keeps valid summaries and rejects a changed session during compression, mixed=%s', async mixed => {
    let move: (() => void) | undefined;
    let compressions = 0;
    const row = { noteId: 'memA', noteTitle: 'preference', folderPath: 'A', chunkText: 'private A', score: .9 };
    const h = await retrievalHost({ memorySearch: async () => [row], memory: {
      getRootFolderId: () => null, isCurrent: () => true,
      async compress() {
        compressions++;
        move?.();
        return [{ ...row, noteId: null, sourceNoteIds: ['memA'] }];
      },
    } });
    try {
      const f = bindSession(h, true);
      if (mixed) h.search.mockResolvedValue(response([f.add('Class A', 'notes A')]));
      expect(await f.run('builtin-unified_search', false)).toEqual(mixed ? ['notes A', 'private A'] : ['private A']);
      move = f.move;
      expect(await f.run('builtin-unified_search', false)).toEqual([]);
      expect(compressions).toBe(2);
    } finally { await h.dispose(); }
  });
});
