/** Port of index_unit_repo.rs `purge_index_artifacts_by_resource`. */
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { databaseResult } from './errors.ts';

// Check coverage on the same unit (aliased as u). Another page's text or
// this page's image cannot satisfy a required text index.
const HAS_TEXT_SEGMENT_SQL = `EXISTS (
  SELECT 1 FROM vfs_index_segments s WHERE s.unit_id = u.id AND s.modality = 'text'
)`;
export const MISSING_TEXT_INDEX_SQL = `(u.text_required = 1 AND u.text_state = 'indexed'
  AND NOT ${HAS_TEXT_SEGMENT_SQL})`;

export function listIncompleteTextIndexes(conn: SqlExecutor): string[] {
  // Keep the reset for empty indexes. Collect partial indexes once so
  // SQLite won't scan every indexed unit per resource without statistics.
  return conn.all<{ id: string }>(
    `SELECT id FROM resources
     WHERE index_state = 'indexed'
       AND (NOT EXISTS (
         SELECT 1 FROM vfs_index_units u
         WHERE u.resource_id = resources.id AND ${HAS_TEXT_SEGMENT_SQL}
       ) OR id IN (
         SELECT u.resource_id FROM vfs_index_units u WHERE ${MISSING_TEXT_INDEX_SQL}
       ))`,
  ).map((row) => row.id);
}

/**
 * Enqueues every segment's Lance row id for the resource, then deletes the
 * resource's index units (segments follow via FK CASCADE). Returns deleted units.
 */
export function purgeIndexArtifactsByResource(conn: SqlExecutor, resourceId: string): number {
  return databaseResult(() => {
    conn.run(`INSERT INTO __lance_orphan_queue (lance_row_id, resource_id)
       SELECT s.lance_row_id, u.resource_id
       FROM vfs_index_segments s
       JOIN vfs_index_units u ON s.unit_id = u.id
       WHERE u.resource_id = ?1
       ON CONFLICT(lance_row_id) DO UPDATE SET
           resource_id = excluded.resource_id,
           enqueued_at = excluded.enqueued_at,
           next_retry_at = 0,
           last_error = NULL`, [resourceId]);
    return conn.run('DELETE FROM vfs_index_units WHERE resource_id = ?1', [resourceId]).changes;
  });
}
