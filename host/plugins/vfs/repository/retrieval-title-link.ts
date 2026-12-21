import type { SqlExecutor } from '../../../platform/storage/api.ts';

export interface NoteTitle {
  noteId: string;
  resourceId: string;
  title: string;
}

/** Include ambiguous/untrusted entries in the name check. Never use a partial catalog. */
export function noteTitlesInFolder(conn: SqlExecutor, folderId: string): NoteTitle[] {
  const rows = conn.all<NoteTitle>(`
    SELECT n.id AS noteId, n.resource_id AS resourceId, substr(n.title, 1, 257) AS title
      FROM folder_items fi
      JOIN folders f ON f.id = fi.folder_id AND f.deleted_at IS NULL
      JOIN notes n ON n.id = fi.item_id AND n.deleted_at IS NULL
     WHERE fi.item_type = 'note' AND fi.deleted_at IS NULL AND fi.folder_id = ?
     LIMIT 129`, [folderId]);
  return rows.length > 128 || rows.some(r => r.title.length > 256) ? [] : rows;
}

export interface BoundNote extends NoteTitle {
  hash: string;
  data: string;
  metadataJson: string | null;
}

/** Live owner only. Shared/legacy aliases, external data and oversized bodies stay on ordinary retrieval. */
export function currentLinkedNotes(
  conn: SqlExecutor, folderId: string, noteIds: readonly string[],
): BoundNote[] {
  if (noteIds.length === 0 || noteIds.length > 8) return [];
  return conn.all<BoundNote>(`
    SELECT n.id AS noteId, n.title AS title, r.id AS resourceId, r.data AS data,
           r.hash AS hash, r.metadata_json AS metadataJson
      FROM notes n
      JOIN resources r ON r.id = n.resource_id AND r.source_id = n.id AND r.source_table = 'notes'
      JOIN folder_items fi ON fi.item_id = n.id AND fi.item_type = 'note' AND fi.deleted_at IS NULL
     WHERE fi.folder_id = ? AND n.id IN (${noteIds.map(() => '?').join(', ')})
       AND n.deleted_at IS NULL AND r.deleted_at IS NULL AND r.type = 'note'
       AND COALESCE(r.index_state, 'pending') <> 'disabled'
       AND NOT EXISTS (SELECT 1 FROM vfs_index_units u WHERE u.resource_id = r.id AND u.text_state = 'disabled')
       AND r.storage_mode = 'inline' AND typeof(r.data) = 'text'
       AND length(CAST(r.data AS BLOB)) BETWEEN 1 AND 65536
       AND (r.metadata_json IS NULL OR length(CAST(r.metadata_json AS BLOB)) <= 8192)
       AND NOT EXISTS (
         SELECT 1 FROM folder_items other WHERE other.item_type = 'note' AND other.item_id = n.id
           AND other.id <> fi.id AND other.deleted_at IS NULL
       )`, [folderId, ...noteIds]);
}

/** A wiki-link entry is a hint until its ID, title and byte offset match the live body. */
export function matchesWikiLink(
  conn: SqlExecutor, sourceId: string, position: number, target: NoteTitle,
): boolean {
  return conn.get(`SELECT 1 FROM note_links
    WHERE source_id = ? AND position = ? AND link_type = 'wikilink'
      AND target_id = ? AND target_title = ?`, [sourceId, position, target.noteId, target.title]) !== undefined;
}

/** The small-folder experiment is limited to complete leaf folders of native notes. */
export function leafNoteCount(conn: SqlExecutor, folderId: string): number {
  if (conn.get('SELECT 1 FROM folders WHERE parent_id = ? AND deleted_at IS NULL LIMIT 1', [folderId])) return 0;
  const items = conn.all<{ kind: string }>(
    'SELECT item_type AS kind FROM folder_items WHERE folder_id = ? AND deleted_at IS NULL LIMIT 9', [folderId]);
  if (items.length > 8 || items.some(i => i.kind !== 'note')) return 0;
  return items.length;
}
