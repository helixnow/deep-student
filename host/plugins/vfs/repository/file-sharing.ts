import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { sha256HexSync } from '../../../platform/crypto/sync.ts';
import type { VfsFile } from '../../vfs-repos/api.ts';

/**
 * A file can be shared via the file itself, any ancestor, or overlapping space roots.
 * Walk upwards (including mounts of mounts) and collapse cycles. Return only an opaque
 * fingerprint to the renderer, never the names/IDs of other spaces or their folders.
 * A confirmation records user intent, it is not an access token.
 */
export function sharedUpdateFingerprint(
  conn: SqlExecutor,
  file: VfsFile,
  incomingHash: string,
  syncOriginal: boolean,
): string | null {
  const routes = conn.all(`
    WITH RECURSIVE parents(id) AS (
      SELECT folder_id FROM folder_items
        WHERE item_type IN ('file', 'image') AND item_id = ?1 AND deleted_at IS NULL
      UNION
      SELECT target_folder_id FROM vfs_space_mounts
        WHERE item_type IN ('file', 'image') AND item_id = ?1 AND deleted_at IS NULL
      UNION
      SELECT f.parent_id FROM folders f JOIN parents p ON p.id = f.id
        WHERE f.deleted_at IS NULL AND f.parent_id IS NOT NULL
      UNION
      SELECT m.target_folder_id FROM vfs_space_mounts m JOIN parents p ON p.id = m.item_id
        WHERE m.item_type = 'folder' AND m.deleted_at IS NULL
    )
    SELECT 'placement' AS kind, id, folder_id AS target, item_id AS source, '' AS space
      FROM folder_items WHERE item_type IN ('file','image') AND item_id = ?1 AND deleted_at IS NULL
    UNION ALL
    SELECT 'mount', id, target_folder_id, item_id, space_id FROM vfs_space_mounts
      WHERE deleted_at IS NULL AND (
        (item_type IN ('file','image') AND item_id = ?1)
        OR (item_type = 'folder' AND item_id IN (SELECT id FROM parents)))
    UNION ALL
    SELECT 'space', space_id, root_folder_id, '', space_id FROM vfs_study_space_profiles
      WHERE deleted_at IS NULL AND root_folder_id IN (SELECT id FROM parents)
    ORDER BY kind, id`, [file.id]);
  if (!routes.some(row => row.kind === 'mount')
      && routes.filter(row => row.kind === 'placement').length <= 1
      && routes.filter(row => row.kind === 'space').length <= 1) return null;
  return sha256HexSync(JSON.stringify([
    file.id, file.resourceId, file.sha256, file.blobHash, file.updatedAt, file.originalPath,
    routes, incomingHash, syncOriginal,
  ]));
}
