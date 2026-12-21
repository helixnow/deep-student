import { expect, it } from 'vitest';
import { hit, response, retrievalHost } from './retrieval-host.ts';

const call = { id: 'recall', name: 'unified_search', arguments: { query: 'topic', top_k: 16, enable_reranking: false } };
const row = (id: string, text: string) => ({
  noteId: id, noteTitle: '作业', folderPath: '物理', chunkText: text, score: .9,
  updatedAt: '2026-11-10T00:00:00Z',
});

it('fits complete serialized memory records alongside a KB result and skips oversized rows', async () => {
  const memories = [row('too-long', '长'.repeat(1501)), row('escaping', '\n"'.repeat(675)),
    row('next', '同学说的周一，不是我的考试。'), row('large', '"'.repeat(1499)), row('small', '2026-12-21')];
  const h = await retrievalHost({
    search: async () => response([hit('res_math'), hit('res_bio')]),
    memorySearch: async () => memories,
  });
  try {
    const result = await h.executor.execute(call, h.context());
    expect(result.success).toBe(true);
    const output = result.output as { sources: { noteId: string | null; snippet: string; sourceUpdates?: unknown }[] };
    const mem = output.sources.filter(r => r.noteId !== null);
    expect(mem.map(r => r.noteId)).toEqual(['escaping', 'next', 'small']);
    expect(JSON.stringify(mem).length).toBeLessThanOrEqual(6000);
    for (const r of mem) {
      const original = memories.find(m => m.noteId === r.noteId)!;
      expect(r.snippet).toBe(original.chunkText);
      expect(r.sourceUpdates).toEqual([{ noteId: original.noteId, updatedAt: original.updatedAt }]);
    }
    expect(output.sources.some(r => r.noteId === null)).toBe(true);
  } finally { await h.dispose(); }
});

it('drops revoked summaries without discarding live KB results', async () => {
  let visible = true;
  const h = await retrievalHost({
    search: async () => response([hit('res_math')]),
    memorySearch: async () => [row('n', 'private source')],
    memory: {
      getRootFolderId: () => null, isCurrent: () => visible,
      async compress() {
        visible = false;
        return [{ ...row('n', 'private summary'), noteId: null, sourceNoteIds: ['n'] }];
      },
    },
  });
  try {
    const result = await h.executor.execute(call, h.context());
    expect(result.success).toBe(true);
    expect(JSON.stringify(result.output)).not.toContain('private');
    expect(result.output).toMatchObject({ count: 1, sources: [expect.objectContaining({ resourceId: 'res_math' })] });
  } finally { await h.dispose(); }
});
