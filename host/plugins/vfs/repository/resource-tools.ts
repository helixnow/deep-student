/** Read-only queries owned by builtin_resource_executor/content_helpers. */
import type { SqlExecutor } from '../../../platform/storage/api.ts';
export function sourceIdForResource(conn: SqlExecutor, type: string, resourceId: string): string | null {
  const sql: Record<string, string> = {
    notes: 'SELECT id FROM notes WHERE resource_id = ?1 LIMIT 1',
    files: 'SELECT id FROM files WHERE resource_id = ?1 LIMIT 1',
    exams: 'SELECT id FROM exam_sheets WHERE resource_id = ?1 LIMIT 1',
    essays: 'SELECT id FROM essays WHERE resource_id = ?1 ORDER BY updated_at DESC LIMIT 1',
    translations: 'SELECT id FROM translations WHERE resource_id = ?1 LIMIT 1',
    mindmaps: 'SELECT id FROM mindmaps WHERE resource_id = ?1 LIMIT 1',
  };
  const query = sql[type];
  if (query === undefined) return null;
  try { return conn.pluck<string>(query, [resourceId]) ?? null; }
  catch { return null; }
}
