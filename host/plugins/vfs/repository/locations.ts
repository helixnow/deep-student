import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { VfsError } from '../src/error.ts';
import { canonicalFolderItemType } from '../src/folder-types.ts';
import { buildFolderPathWithConn } from './folders.ts';

function database<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    throw error instanceof VfsError
      ? error
      : new VfsError('Database', error instanceof Error ? error.message : String(error));
  }
}

export interface FolderItemLocationRow {
  id: string;
  folderId: string | null;
  itemType: string;
  itemId: string;
  cachedPath: string | null;
}

// Uploaded and imported images share the files table, but either membership type can be persisted.
function fileMembershipAlias(itemType: string, itemId: string): string | null {
  if (!itemId.startsWith('att_') && !itemId.startsWith('file_')) return null;
  if (itemType === 'image') return 'file';
  if (itemType === 'file') return 'image';
  return null;
}

export function getActiveFolderItemLocationWithConn(
  conn: SqlExecutor,
  itemType: string,
  itemId: string,
): FolderItemLocationRow | undefined {
  // Only accept a different type for a live image. Trash can retain the original membership.
  return database(() => conn.get<FolderItemLocationRow>(
    `SELECT id, folder_id AS folderId, item_type AS itemType, item_id AS itemId, cached_path AS cachedPath
     FROM folder_items fi WHERE fi.item_id = ?1 AND fi.deleted_at IS NULL
       AND (fi.item_type = ?2 OR (fi.item_type = ?3 AND EXISTS (
         SELECT 1 FROM files f WHERE f.id = fi.item_id AND f.deleted_at IS NULL AND f.status <> 'deleted'
           AND (fi.item_type = 'image' OR f.type = 'image')
       )))`,
    [itemId, itemType, fileMembershipAlias(itemType, itemId)],
  ));
}

export function resolveMoveItemTypeWithConn(conn: SqlExecutor, itemType: string, itemId: string): string {
  if (fileMembershipAlias(itemType, itemId) === null) return itemType;
  return getActiveFolderItemLocationWithConn(conn, itemType, itemId)?.itemType ?? itemType;
}

export function listFolderItemsForRefreshWithConn(
  conn: SqlExecutor,
  itemType?: string,
  itemId?: string,
): FolderItemLocationRow[] {
  if (itemType !== undefined && itemId !== undefined) {
    const row = getActiveFolderItemLocationWithConn(conn, itemType, itemId);
    return row ? [row] : [];
  }
  return database(() => conn.all<FolderItemLocationRow>(
    `SELECT id, folder_id AS folderId, item_type AS itemType, item_id AS itemId, cached_path AS cachedPath
     FROM folder_items WHERE deleted_at IS NULL`,
  ));
}

export function setFolderItemCachedPathWithConn(
  conn: SqlExecutor,
  itemRowId: string,
  cachedPath: string,
): void {
  database(() => conn.run(
    'UPDATE folder_items SET cached_path = ?1 WHERE id = ?2',
    [cachedPath, itemRowId],
  ));
}

/** `get_source_id_type` (ref_handlers.rs:1502-1538); `fld_`, `img_`, UUID and `res_` are unknown. */
function sourceIdItemType(sourceId: string): string | undefined {
  if (sourceId.startsWith('note_')) return 'note';
  if (sourceId.startsWith('mm_')) return 'mindmap';
  if (sourceId.startsWith('tb_')) return 'textbook';
  if (sourceId.startsWith('file_') || sourceId.startsWith('att_')) return 'file';
  if (sourceId.startsWith('exam_')) return 'exam';
  if (sourceId.startsWith('tr_')) return 'translation';
  if (sourceId.startsWith('essay_session_') || sourceId.startsWith('essay_')) return 'essay';
  return undefined;
}

/** `get_resource_path_with_conn` (ref_handlers.rs:981-1016) + `get_resource_path_internal`. */
export function getResourcePathWithConn(conn: SqlExecutor, sourceId: string): string {
  const itemType = sourceIdItemType(sourceId);
  if (itemType === undefined) return sourceId;
  const canonical = canonicalFolderItemType(itemType);
  // Lists resolve this path per item. A NULL folder is an exact root match, so only retry a missing row.
  let folderId = database(() => conn.pluck<string | null>(
    'SELECT folder_id FROM folder_items WHERE item_id = ?1 AND item_type = ?2 AND deleted_at IS NULL',
    [sourceId, canonical],
  ));
  if (folderId === undefined && fileMembershipAlias(canonical, sourceId) !== null) {
    folderId = getActiveFolderItemLocationWithConn(conn, canonical, sourceId)?.folderId;
  }
  if (folderId === undefined || folderId === null) return sourceId;
  return `${buildFolderPathWithConn(conn, folderId)}/${sourceId}`;
}

export { buildFolderPathWithConn };
