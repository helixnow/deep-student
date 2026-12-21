import type { NumberingLedger } from './citation-ledger.ts';
import { MEMORY_SCHEDULE_GUIDE, type MemorySearchResult } from '../api.ts';

/**
 * In-process capability. Never serialize authorization, never reconstruct it
 * from model-visible fields. Slices and reranks keep the issued row objects.
 */
interface RecallBatch {
  check(rows: readonly MemorySearchResult[]): boolean;
}
const issued = new WeakMap<MemorySearchResult, RecallBatch>();

export function bindRecallRows(rows: readonly MemorySearchResult[], check: RecallBatch['check']): void {
  const batch = { check };
  for (const row of rows) issued.set(row, batch);
}

export function currentRecallRows(rows: readonly MemorySearchResult[]): boolean {
  if (rows.length === 0) return true;
  const batch = issued.get(rows[0]!);
  if (!batch || !rows.every(row => issued.get(row) === batch)) return false;
  try { return batch.check(rows); }
  catch { return false; } // Missing permission or unreadable source disqualifies the whole summary.
}

/** Compatibility for plain, non-search documents submitted to the standalone compressor. */
export function requiresRecallCheck(rows: readonly MemorySearchResult[]): boolean {
  return rows.some(row => issued.has(row) || row.updatedAt !== undefined);
}

/** Count exactly what the direct tool sends, including both legacy views and JSON escaping. */
export const MEMORY_TOOL_MAX_UNITS = 6000;
export function packMemoryToolRows(rows: readonly MemorySearchResult[], budget = MEMORY_TOOL_MAX_UNITS, ledger?: Pick<NumberingLedger, 'assign'>) {
  const sourceOf = (item: MemorySearchResult) => ({
    ...(ledger && { noteId: item.noteId, source_type: 'memory',
      citationTag: `[记忆-${ledger.assign('memory', 'note:' + item.noteId).type_index}]` }),
    title: item.noteTitle, snippet: item.chunkText, score: item.score,
    metadata: { document_id: item.noteId, memory_id: item.noteId, note_id: item.noteId,
      folder_path: item.folderPath, source_type: 'memory', updated_at: item.updatedAt ?? null },
  });
  const sources: ReturnType<typeof sourceOf>[] = [];
  const results: MemorySearchResult[] = [];
  const deferred: string[] = [];
  const payload = () => ({ sources, results, count: results.length,
    omitted: rows.length - results.length, readNoteIds: deferred,
    ...(ledger && sources.length ? { coverageHint: MEMORY_SCHEDULE_GUIDE } : {}) });
  // The caller always provides room for the envelope. Prefer complete evidence
  // over pointers. An oversized row cannot evict later, shorter rows.
  for (const row of rows) {
    sources.push(sourceOf(row));
    results.push(row);
    if (JSON.stringify(payload()).length > budget) {
      sources.pop();
      results.pop();
    }
  }
  for (const row of rows) {
    if (results.includes(row)) continue;
    deferred.push(row.noteId);
    if (JSON.stringify(payload()).length > budget) deferred.pop();
  }
  return payload();
}
