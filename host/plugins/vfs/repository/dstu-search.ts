/** Read-only queries scoped to Finder search. */
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { escapeLikePattern, noteBodyLikePattern, type IndexSegmentHit } from './resources.ts';

/** Match placements by note ID. A normal note can share a resource with a memory. */
export function memorySearchNoteIds(conn: SqlExecutor, noteIds: readonly string[]): Set<string> {
  if (!noteIds.length) return new Set();
  const rows = conn.all<{ item_id: string }>(
    `WITH RECURSIVE roots(id) AS (
       SELECT trim(trim(value), '"') FROM memory_config WHERE key = 'memory_root_folder_id'
       UNION
       SELECT memory_folder_id FROM vfs_study_space_profiles
       WHERE deleted_at IS NULL AND memory_folder_id IS NOT NULL
     ), memory_folders(id) AS (
       SELECT id FROM folders WHERE id IN (SELECT id FROM roots) AND deleted_at IS NULL
       UNION
       SELECT f.id FROM folders f JOIN memory_folders m ON f.parent_id = m.id
       WHERE f.deleted_at IS NULL
     )
     SELECT fi.item_id FROM folder_items fi
     WHERE fi.item_type = 'note' AND fi.deleted_at IS NULL
       AND fi.folder_id IN (SELECT id FROM memory_folders)
       AND fi.item_id IN (SELECT value FROM json_each(?1))`,
    [JSON.stringify(noteIds)],
  );
  return new Set(rows.map(row => row.item_id));
}

/** Search current bodies in the folder, including notes without an index yet. */
export function folderNoteBodyHits(conn: SqlExecutor, folderId: string, query: string): Set<string> {
  if (!query) return new Set();
  const rows = conn.all<{ id: string }>(
    `SELECT n.id FROM folder_items fi
     JOIN notes n ON fi.item_id = n.id AND fi.item_type = 'note'
     JOIN resources r ON n.resource_id = r.id
     WHERE fi.folder_id = ?1 AND fi.deleted_at IS NULL AND n.deleted_at IS NULL
       AND r.data LIKE ?2 ESCAPE '\\'`,
    [folderId, noteBodyLikePattern(query)],
  );
  return new Set(rows.map(row => row.id));
}

/** Apply the folder constraint before grouping or limiting index matches. */
export function folderIndexHits(conn: SqlExecutor, folderId: string, query: string, limit: number): IndexSegmentHit[] {
  return conn.all<IndexSegmentHit>(
    `SELECT u.resource_id AS resourceId, s.content_text AS contentText
     FROM folder_items fi
     JOIN resources r ON r.source_id = fi.item_id
     JOIN vfs_index_units u ON u.resource_id = r.id
     JOIN vfs_index_segments s ON s.unit_id = u.id
     WHERE fi.folder_id = ?1 AND fi.deleted_at IS NULL
       AND s.content_text LIKE ?2 ESCAPE '\\'
     GROUP BY u.resource_id LIMIT ?3`,
    [folderId, `%${escapeLikePattern(query)}%`, limit],
  );
}
