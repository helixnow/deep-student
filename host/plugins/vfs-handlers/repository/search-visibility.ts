import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { isMemorySystemHiddenName, loadExcludedSystemAndMemoryFolderIdsWithConn } from '../../vfs/portable.ts';
import { resolveRetrievalMountScope, type SearchVisibility } from '../../vfs-index/api.ts';

interface Placement {
  resourceId: string;
  type: string;
  canonical: string | null;
  noteId: string | null;
  title: string | null;
  folderId: string | null;
  resourceFolder: string | null;
  deleted: string | null;
}

/** Limit lookups to actual hits. A deduplicated resource can have both private and public notes. */
export function knowledgeVisibility(db: SqlExecutor, folderIds: string[] | null): SearchVisibility {
  return ids => {
    const allowed = new Map<string, { title: string; sourceId: string; folderId: string | null } | null>();
    if (!ids.length) return allowed;
    const excluded = loadExcludedSystemAndMemoryFolderIdsWithConn(db);
    const scope = resolveRetrievalMountScope(db, folderIds?.filter(id => !excluded.has(id)) ?? null);
    const rows = db.all<Placement>(`SELECT r.id AS resourceId, r.type, r.source_id AS canonical,
      n.id AS noteId, n.title, n.deleted_at AS deleted, f.folder_id AS folderId, rf.folder_id AS resourceFolder
      FROM resources r
      LEFT JOIN notes n ON n.resource_id = r.id AND r.type = 'note'
      LEFT JOIN folder_items f ON f.item_id = COALESCE(n.id, r.source_id) AND f.deleted_at IS NULL
      LEFT JOIN folder_items rf ON rf.item_id = r.id AND rf.deleted_at IS NULL
      WHERE r.id IN (SELECT value FROM json_each(?1)) AND r.deleted_at IS NULL
      ORDER BY n.id`, [JSON.stringify([...new Set(ids)])]);
    for (const row of rows) {
      if (row.deleted != null || (row.folderId && excluded.has(row.folderId))
        || (row.resourceFolder && excluded.has(row.resourceFolder))) continue;
      if (scope && !scope.mountedResourceIds.includes(row.resourceId)
        && ![row.folderId, row.resourceFolder].some(id => id && scope.effectiveFolderIds.includes(id))) continue;
      if (row.noteId && row.title != null) {
        if (isMemorySystemHiddenName(row.title)) continue;
        if (!allowed.has(row.resourceId) || row.noteId === row.canonical) {
          allowed.set(row.resourceId, { title: row.title, sourceId: row.noteId, folderId: row.folderId });
        }
      } else if (row.type !== 'note' || row.canonical === null) {
        allowed.set(row.resourceId, null);
      }
    }
    return allowed;
  };
}
