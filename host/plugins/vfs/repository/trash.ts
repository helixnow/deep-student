/**
 * Trash lookups and post-purge search index maintenance.
 * Rust: dstu/trash_handlers.rs helpers (`lookup_resource_id`,
 * `collect_column_strings`, asset/folder-tree preflights).
 *
 * Resource and revision writes stay with their owning repositories.
 */
import type { DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';
import { vfsRepositoryLog } from './services.ts';

/** `lookup_resource_id` (trash_handlers.rs:30-50). */
export function lookupResourceIdWithConn(
  conn: SqlExecutor,
  itemType: string,
  itemId: string,
): string | undefined {
  let sql: string | undefined;
  switch (itemType) {
    case 'note': sql = 'SELECT resource_id FROM notes WHERE id = ?1'; break;
    case 'textbook':
    case 'image':
    case 'file': sql = 'SELECT resource_id FROM files WHERE id = ?1'; break;
    case 'exam': sql = 'SELECT resource_id FROM exam_sheets WHERE id = ?1'; break;
    case 'translation': sql = 'SELECT resource_id FROM translations WHERE id = ?1'; break;
    case 'essay':
      if (itemId.startsWith('essay_session_')) return undefined;
      sql = 'SELECT resource_id FROM essays WHERE id = ?1';
      break;
    case 'mindmap': sql = 'SELECT resource_id FROM mindmaps WHERE id = ?1'; break;
    default: return undefined;
  }
  const value = conn.pluck<string | null>(sql, [itemId]);
  return typeof value === 'string' ? value : undefined;
}

/**
 * `dstu_delete` pre-delete resource_id lookup (handlers.rs:1707-1727). Any
 * connection/query failure or missing row yields undefined (`.ok().flatten()`).
 * Essays and folders are intentionally absent, matching the Rust match.
 */
export function lookupDeleteResourceIdWithConn(
  conn: SqlExecutor,
  resourceType: string,
  id: string,
): string | undefined {
  let sql: string | undefined;
  switch (resourceType) {
    case 'notes': case 'note': sql = 'SELECT resource_id FROM notes WHERE id = ?1'; break;
    case 'textbooks': case 'textbook': case 'images': case 'image':
    case 'files': case 'file': case 'attachments': case 'attachment':
      sql = 'SELECT resource_id FROM files WHERE id = ?1'; break;
    case 'exams': case 'exam': sql = 'SELECT resource_id FROM exam_sheets WHERE id = ?1'; break;
    case 'translations': case 'translation': sql = 'SELECT resource_id FROM translations WHERE id = ?1'; break;
    case 'mindmaps': case 'mindmap': sql = 'SELECT resource_id FROM mindmaps WHERE id = ?1'; break;
    default: return undefined;
  }
  try {
    const value = conn.pluck<string | null>(sql, [id]);
    return typeof value === 'string' ? value : undefined;
  } catch { // boundary-allow empty-catch: Rust `.query_row(..).ok().flatten()` discards lookup errors
    return undefined;
  }
}

/** `purge_resource_by_type_if_trashed` trash predicate (delete_helpers.rs:252-281). */
export function isTrashedWithConn(
  conn: SqlExecutor,
  resourceType: string,
  id: string,
): boolean | undefined {
  switch (resourceType) {
    case 'notes':
    case 'note':
      return conn.pluck<number>(
        'SELECT 1 FROM notes WHERE id = ?1 AND deleted_at IS NOT NULL', [id]) !== undefined;
    case 'textbooks':
    case 'textbook':
    case 'images':
    case 'image':
    case 'files':
    case 'file':
    case 'attachments':
    case 'attachment':
      return conn.pluck<number>(
        'SELECT 1 FROM files WHERE id = ?1 AND deleted_at IS NOT NULL', [id]) !== undefined;
    case 'exams':
    case 'exam':
      return conn.pluck<number>(
        'SELECT 1 FROM exam_sheets WHERE id = ?1 AND deleted_at IS NOT NULL', [id]) !== undefined;
    case 'translations':
    case 'translation':
      return conn.pluck<number>(
        'SELECT 1 FROM translations WHERE id = ?1 AND deleted_at IS NOT NULL', [id]) !== undefined;
    case 'essays':
    case 'essay':
      return id.startsWith('essay_session_')
        ? conn.pluck<number>(
          'SELECT 1 FROM essay_sessions WHERE id = ?1 AND deleted_at IS NOT NULL', [id]) !== undefined
        : conn.pluck<number>(
          'SELECT 1 FROM essays WHERE id = ?1 AND deleted_at IS NOT NULL', [id]) !== undefined;
    case 'folders':
    case 'folder':
      return conn.pluck<number>(
        'SELECT 1 FROM folders WHERE id = ?1 AND deleted_at IS NOT NULL', [id]) !== undefined;
    case 'mindmaps':
    case 'mindmap':
      return conn.pluck<number>(
        'SELECT 1 FROM mindmaps WHERE id = ?1 AND deleted_at IS NOT NULL', [id]) !== undefined;
    default:
      return undefined;
  }
}

/** Resource ids of every round in an essay session (trash_handlers.rs:814-830). */
export function listSessionEssayResourceIdsWithConn(
  conn: SqlExecutor,
  sessionId: string,
): string[] {
  return conn.all<{ resource_id: string | null }>(
    'SELECT resource_id FROM essays WHERE session_id = ?1 AND resource_id IS NOT NULL',
    [sessionId],
  ).flatMap(row => (typeof row.resource_id === 'string' ? [row.resource_id] : []));
}

/** Note ids inside a folder subtree, including the folder itself (trash_handlers.rs:834-859). */
export function listNoteIdsInFolderTreeWithConn(
  conn: SqlExecutor,
  folderId: string,
): string[] {
  return conn.all<{ item_id: string }>(
    `WITH RECURSIVE folder_tree AS (
       SELECT id FROM folders WHERE id = ?1
       UNION ALL
       SELECT f.id FROM folders f JOIN folder_tree ft ON f.parent_id = ft.id
     )
     SELECT fi.item_id FROM folder_items fi
     WHERE fi.item_type = 'note' AND fi.folder_id IN (SELECT id FROM folder_tree)`,
    [folderId],
  ).map(row => row.item_id);
}

/** Resource ids collected before `dstu_delete_many` (handlers.rs:5298-5332). */
export function collectDeleteManyResourceIdsWithConn(
  conn: SqlExecutor,
  items: readonly { resourceType: string; id: string }[],
): string[] {
  const ids: string[] = [];
  for (const { resourceType, id } of items) {
    let value: string | null | undefined;
    switch (resourceType) {
      case 'notes':
      case 'note':
        value = conn.pluck<string | null>('SELECT resource_id FROM notes WHERE id = ?1', [id]);
        break;
      case 'textbooks':
      case 'textbook':
      case 'images':
      case 'image':
      case 'files':
      case 'file':
      case 'attachments':
      case 'attachment':
        value = conn.pluck<string | null>('SELECT resource_id FROM files WHERE id = ?1', [id]);
        break;
      case 'exams':
      case 'exam':
        value = conn.pluck<string | null>('SELECT resource_id FROM exam_sheets WHERE id = ?1', [id]);
        break;
      case 'translations':
      case 'translation':
        value = conn.pluck<string | null>('SELECT resource_id FROM translations WHERE id = ?1', [id]);
        break;
      case 'mindmaps':
      case 'mindmap':
        value = conn.pluck<string | null>('SELECT resource_id FROM mindmaps WHERE id = ?1', [id]);
        break;
      default:
        value = undefined;
    }
    if (typeof value === 'string') ids.push(value);
  }
  return ids;
}

/** Only existing resources can be released by this purge. Multiple items may share one. */
export function collectTrashResourceIdsWithConn(conn: SqlExecutor, include: (type: string) => boolean): string[] {
  const ids = new Set<string>();
  for (const [type, sql] of [
    ['note', 'SELECT resource_id FROM notes WHERE deleted_at IS NOT NULL'],
    ['note', `SELECT id FROM resources WHERE source_table = 'notes'
      AND source_id IN (SELECT id FROM notes WHERE deleted_at IS NOT NULL)`],
    ['file', "SELECT resource_id FROM files WHERE status = 'deleted' OR deleted_at IS NOT NULL"],
    ['exam', 'SELECT resource_id FROM exam_sheets WHERE deleted_at IS NOT NULL'],
    ['translation', 'SELECT resource_id FROM translations WHERE deleted_at IS NOT NULL'],
    ['mindmap', 'SELECT resource_id FROM mindmaps WHERE deleted_at IS NOT NULL'],
    ['mindmap', `SELECT resource_id FROM mindmap_versions
      WHERE mindmap_id IN (SELECT id FROM mindmaps WHERE deleted_at IS NOT NULL)`],
    ['essay', 'SELECT resource_id FROM essays WHERE deleted_at IS NOT NULL'],
    ['essay', 'SELECT e.resource_id FROM essays e JOIN essay_sessions s ON e.session_id = s.id WHERE s.deleted_at IS NOT NULL'],
  ] as const) {
    if (!include(type) && !(type === 'file' && include('textbook'))) continue;
    try {
      for (const row of conn.all<{ id: string }>(`SELECT id FROM resources WHERE id IN (${sql})`)) ids.add(row.id);
    } catch { // boundary-allow empty-catch: Rust `collect_column_strings(..).unwrap_or_default()` 忽略读取失败
      continue;
    }
  }
  return [...ids];
}

/** Check the actual result of cascades and shared ownership before committing the purge. */
export function removedIdsWithConn(conn: SqlExecutor, table: 'notes' | 'resources', candidates: readonly string[]): string[] {
  const batchSize = 500;
  const removed: string[] = [];
  for (let start = 0; start < candidates.length; start += batchSize) {
    const rows = conn.all<{ id: string }>(
      `SELECT c.value AS id FROM json_each(?1) c WHERE NOT EXISTS (SELECT 1 FROM ${table} WHERE id = c.value)`,
      [JSON.stringify(candidates.slice(start, start + batchSize))]);
    for (const row of rows) removed.push(row.id);
  }
  return removed;
}

/** `SELECT id FROM notes WHERE deleted_at IS NOT NULL` (trash_handlers.rs:676-678). */
export function collectDeletedNoteIdsWithConn(conn: SqlExecutor): string[] {
  try {
    return conn.all<{ id: string }>('SELECT id FROM notes WHERE deleted_at IS NOT NULL').map(row => row.id);
  } catch { // boundary-allow empty-catch: Rust `unwrap_or_default()` 忽略读取失败
    return [];
  }
}

/** Ids purged by `dstu_empty_trash` for one repository-driven batch. */
export function listDeletedIdsWithConn(conn: SqlExecutor, table: 'exam_sheets' | 'translations' | 'essay_sessions'): string[] {
  return conn.all<{ id: string }>(`SELECT id FROM ${table} WHERE deleted_at IS NOT NULL`).map(row => row.id);
}

/** Resource ids collected before `dstu_purge_all` (handlers.rs:5149-5179). */
export function collectPurgeAllResourceIdsWithConn(
  conn: SqlExecutor,
  resourceType: string,
): string[] {
  const sql = resourceType === 'notes'
    ? 'SELECT resource_id FROM notes WHERE deleted_at IS NOT NULL AND resource_id IS NOT NULL'
    : resourceType === 'textbooks'
      ? "SELECT resource_id FROM files WHERE status = 'deleted' AND id LIKE 'tb_%' AND resource_id IS NOT NULL"
      : undefined;
  if (sql === undefined) return [];
  try {
    return conn.all<{ resource_id: string | null }>(sql)
      .flatMap(row => (typeof row.resource_id === 'string' ? [row.resource_id] : []));
  } catch { // boundary-allow empty-catch: Rust 忽略预收集查询失败
    return [];
  }
}

function hasTable(conn: SqlExecutor, name: string): boolean {
  return conn.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1", [name]) !== undefined;
}

/** Contentless indexes cannot rebuild themselves. Replace the rows atomically. */
function refillNotesIndex(tx: SqlExecutor): void {
  tx.exec("INSERT INTO notes_fts(notes_fts) VALUES('delete-all')");
  if (!hasTable(tx, 'notes')) return;
  const columns = new Set(tx.all<{ name: string }>('PRAGMA table_info(notes)').map(row => row.name));
  const bodies = columns.has('resource_id') && hasTable(tx, 'resources');
  tx.exec(`INSERT INTO notes_fts(rowid, title, body)
    SELECT n.rowid, COALESCE(n.title, ''), ${bodies ? "COALESCE(r.data, '')" : "''"}
    FROM notes n ${bodies ? 'LEFT JOIN resources r ON r.id = n.resource_id' : ''}
    ${columns.has('deleted_at') ? 'WHERE n.deleted_at IS NULL' : ''}`);
}

/** A failed auxiliary index or checkpoint must not prevent compaction. */
function optionalMaintenance(step: string, run: () => void): void {
  try { run(); }
  catch (error) {
    vfsRepositoryLog()?.warn('Post-purge %s failed: %s', step, error instanceof Error ? error.message : String(error));
  }
}

/** Called after the resource purge commits, outside the write transaction. */
export function compactTrashWithConn(conn: DatabaseHandle): void {
  if (hasTable(conn, 'notes_fts')) {
    try { conn.exec("INSERT INTO notes_fts(notes_fts) VALUES('rebuild')"); }
    catch { conn.transaction(refillNotesIndex, { behavior: 'immediate' }); }
    conn.exec("INSERT INTO notes_fts(notes_fts) VALUES('optimize')");
  }
  if (hasTable(conn, 'questions_fts')) {
    optionalMaintenance('question index rebuild', () => conn.exec("INSERT INTO questions_fts(questions_fts) VALUES('rebuild')"));
    optionalMaintenance('question index optimization', () => conn.exec("INSERT INTO questions_fts(questions_fts) VALUES('optimize')"));
  }
  const checkpoint = () => conn.checkpoint('TRUNCATE');
  optionalMaintenance('checkpoint before vacuum', checkpoint);
  conn.exec('VACUUM');
  optionalMaintenance('checkpoint after vacuum', checkpoint);
}
