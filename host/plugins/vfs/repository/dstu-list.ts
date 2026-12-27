/** Read only the keys needed to decide which resources occupy a DSTU page. */
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { DstuListOptions, DstuNodeType } from '../src/dstu-types.ts';
import { buildFtsMatchQuery, escapeLikePattern, type NoteListLog } from './resources.ts';

const SOURCES = {
  note: { table: 'notes', name: 'r.title' },
  textbook: { table: 'files', name: 'r.file_name' },
  file: { table: 'files', name: 'r.file_name' },
  image: { table: 'files', name: 'r.file_name' },
  exam: { table: 'exam_sheets', name: 'COALESCE(r.exam_name, r.id)' },
  translation: { table: 'translations', name: 'COALESCE(r.title, r.id)' },
  essay: { table: 'essay_sessions', name: 'r.title' },
  mindmap: { table: 'mindmaps', name: 'r.title' },
} as const;

export interface ListKey {
  id: string;
  name: string;
  folderId: string | null;
  membershipType?: string | null;
  tags?: string;
}

// Explicit time sorting must compare instants, including offset timestamps and
// legacy Unix seconds/milliseconds accepted by the DSTU node converter.
function timeOrder(column: string): string {
  return `CASE WHEN instr(${column}, ':') > 0
    THEN round((julianday(${column}) - 2440587.5) * 86400000)
    WHEN abs(CAST(${column} AS REAL)) < 100000000000 THEN CAST(${column} AS REAL) * 1000
    ELSE CAST(${column} AS REAL) END`;
}

function sortColumn(type: DstuNodeType, sortBy?: string): string {
  switch (sortBy) {
    case 'name': return 'name';
    case 'createdAt': return timeOrder('r.created_at');
    case 'updatedAt':
      return timeOrder(type === 'translation' ? 'COALESCE(r.updated_at, r.created_at)' : 'r.updated_at');
    default:
      // Preserve the indexed repository order when the caller did not request a sort.
      return type === 'translation' ? 'r.created_at' : 'r.updated_at';
  }
}

/**
 * Iterate in final order. The caller applies the shared Unicode name/tag and
 * folder visibility rules before counting offset. Do not issue more statements
 * on this connection until the iterator closes.
 */
export function* listKeysWithConn(
  conn: SqlExecutor,
  type: DstuNodeType,
  options: DstuListOptions,
  unassigned: boolean,
  log?: NoteListLog,
): Generator<ListKey> {
  if (type === 'folder' || type === 'retrieval') return;
  const { table, name } = SOURCES[type];
  const where = ['r.deleted_at IS NULL'];
  if (unassigned) where.push('fi.item_id IS NULL');
  if (table === 'files') {
    where.push("r.status = 'active'");
    // Legacy textbook lists include all active files. The file picker merges
    // both upload origins, while images have their own list.
    if (type === 'file') where.push("r.type IN ('document', 'file')");
    if (type === 'image') where.push("r.type = 'image'");
  }
  const tags = type === 'note' && options.tags?.length ? ', r.tags' : '';
  const membership = !unassigned && (type === 'file' || type === 'textbook') ? ', fi.item_type AS membershipType' : '';
  const select = `SELECT r.id, ${name} AS name, fi.folder_id AS folderId${tags}${membership}
    FROM ${table} r LEFT JOIN folder_items fi ON fi.item_id = r.id AND fi.deleted_at IS NULL`;
  const field = sortColumn(type, options.sortBy);
  const order = `${field} ${options.sortOrder === 'asc' ? 'ASC' : 'DESC'}, r.id ASC`;
  const search = options.search;
  const params: string[] = [];
  if (search) {
    if (type === 'note') {
      const match = buildFtsMatchQuery(search);
      if (match) {
        let found = false;
        try {
          const rank = options.sortBy ? '' : 'bm25(notes_fts, 5.0, 1.0), ';
          for (const row of conn.iterate<ListKey>(
            `${select} JOIN notes_fts ON notes_fts.rowid = r.rowid
             WHERE notes_fts MATCH ?1 AND ${where.join(' AND ')} ORDER BY ${rank}${order}`, [match],
          )) {
            found = true;
            yield row;
          }
          // Exhausting an FTS page must not switch the next page to LIKE order.
          if (found) return;
        } catch (error) {
          if (found) throw error;
          log?.warn('[VFS] FTS search failed, falling back to LIKE: %s', String(error));
        }
      }
    }
    params.push(`%${escapeLikePattern(search)}%`);
    const byName = `${name} LIKE ?1 ESCAPE '\\'`;
    where.push(type === 'note' || type === 'translation'
      ? `(${byName} OR EXISTS (SELECT 1 FROM resources b WHERE b.id = r.resource_id AND b.data LIKE ?1 ESCAPE '\\'))`
      : byName);
  }
  yield* conn.iterate<ListKey>(`${select} WHERE ${where.join(' AND ')} ORDER BY ${order}`, params);
}
