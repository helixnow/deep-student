/** builtin_retrieval_executor.rs:1127-1161: entity-aware memory-note exclusion and session mount scope expansion. */
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { VfsReposService } from '../../vfs-repos/api.ts';

export interface NoteEntityPlacement {
  noteId: string;
  resourceId: string;
  title: string;
  folderId: string | null;
  resourceHash: string | null;
}

export function memoryNoteResourceIdsWithConn(conn: SqlExecutor, folders: readonly string[]): Set<string> {
  if (folders.length === 0) return new Set();
  const rows = conn.all<{ resource_id: unknown }>(`SELECT DISTINCT n.resource_id FROM notes n
    JOIN folder_items fi ON fi.item_type = 'note' AND fi.item_id = n.id
    WHERE fi.folder_id IN (${folders.map(() => '?').join(', ')}) AND n.deleted_at IS NULL AND fi.deleted_at IS NULL`, folders);
  return new Set(rows.flatMap(row => typeof row.resource_id === 'string' ? [row.resource_id] : []));
}

export function allMemoryFolderIdsWithConn(
  conn: SqlExecutor,
  repos: VfsReposService,
  globalMemoryRootId: string | null,
): Set<string> {
  const roots = new Set<string>();
  if (globalMemoryRootId !== null && globalMemoryRootId.trim() !== '') {
    roots.add(globalMemoryRootId.trim());
  }
  const cols = conn.all<{ name: string }>(`PRAGMA table_info(vfs_study_space_profiles)`);
  if (cols.some(col => col.name === 'memory_folder_id')) {
    const spaceBindings = conn.all<{ memory_folder_id: unknown }>(
      `SELECT DISTINCT memory_folder_id FROM vfs_study_space_profiles
       WHERE deleted_at IS NULL AND memory_folder_id IS NOT NULL`,
    );
    for (const row of spaceBindings) {
      if (typeof row.memory_folder_id === 'string' && row.memory_folder_id.trim() !== '') {
        roots.add(row.memory_folder_id.trim());
      }
    }
  }

  const expanded = new Set<string>();
  for (const root of roots) {
    expanded.add(root);
    try {
      for (const id of repos.folders.getFolderIdsRecursive(conn, root)) {
        expanded.add(id);
      }
    } catch {
      continue;
    }
  }
  return expanded;
}

export function resolveNoteEntitiesForResourcesWithConn(
  conn: SqlExecutor,
  resourceIds: readonly string[],
): Map<string, NoteEntityPlacement[]> {
  const out = new Map<string, NoteEntityPlacement[]>();
  if (resourceIds.length === 0) return out;
  const uniqueIds = [...new Set(resourceIds.filter(id => id !== ''))];
  if (uniqueIds.length === 0) return out;
  try {
    const placeholders = uniqueIds.map(() => '?').join(', ');
    const rows = conn.all<{
      noteId: unknown;
      resourceId: unknown;
      title: unknown;
      folderId: unknown;
      resourceHash: unknown;
    }>(
      `SELECT n.id AS noteId, n.resource_id AS resourceId, n.title AS title, fi.folder_id AS folderId, r.hash AS resourceHash
       FROM notes n
       LEFT JOIN resources r ON r.id = n.resource_id AND r.deleted_at IS NULL
         AND COALESCE(r.index_state, 'pending') <> 'disabled'
         AND NOT EXISTS (SELECT 1 FROM vfs_index_units u WHERE u.resource_id = r.id AND u.text_state = 'disabled')
       LEFT JOIN folder_items fi ON fi.item_type = 'note' AND fi.item_id = n.id AND fi.deleted_at IS NULL
       WHERE n.resource_id IN (${placeholders}) AND n.deleted_at IS NULL
       ORDER BY n.created_at ASC, n.id ASC`,
      uniqueIds,
    );
    for (const row of rows) {
      if (typeof row.noteId !== 'string' || typeof row.resourceId !== 'string') continue;
      const list = out.get(row.resourceId) ?? [];
      list.push({
        noteId: row.noteId,
        resourceId: row.resourceId,
        title: typeof row.title === 'string' ? row.title : '',
        folderId: typeof row.folderId === 'string' ? row.folderId : null,
        resourceHash: typeof row.resourceHash === 'string' ? row.resourceHash : null,
      });
      out.set(row.resourceId, list);
    }
  } catch {
    return out;
  }
  return out;
}

/**
 * Finds live KB note `resource_id`s placed inside `allowedFolders` whose canonical
 * `resources.source_id` points to a note outside `allowedFolders` (e.g. a memory note
 * or sibling-space note created first that shares identical Markdown content).
 */
export function sharedCrossFolderNoteResourceIdsWithConn(
  conn: SqlExecutor,
  allowedFolders: readonly string[],
): string[] {
  if (allowedFolders.length === 0) return [];
  try {
    const p1 = allowedFolders.map((_, i) => `?${i + 1}`).join(', ');
    const rows = conn.all<{ resource_id: unknown }>(
      `SELECT DISTINCT n.resource_id AS resource_id
       FROM notes n
       JOIN folder_items fi ON fi.item_type = 'note' AND fi.item_id = n.id AND fi.deleted_at IS NULL
       JOIN resources r ON r.id = n.resource_id AND r.deleted_at IS NULL
       WHERE fi.folder_id IN (${p1}) AND n.deleted_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM folder_items fi_src
           WHERE fi_src.deleted_at IS NULL
             AND (fi_src.item_id = r.id OR fi_src.item_id = COALESCE(r.source_id, r.id))
             AND fi_src.folder_id IN (${p1})
         )`,
      allowedFolders,
    );
    return rows.flatMap(row => typeof row.resource_id === 'string' ? [row.resource_id] : []);
  } catch {
    return [];
  }
}

export function expandSessionRagFolderScopeWithConn(
  conn: SqlExecutor,
  repos: VfsReposService,
  scope: readonly string[],
): string[] {
  if (repos.studySpaces !== undefined) {
    return repos.studySpaces.resolveMountScopeForFolders(conn, scope).effectiveFolderIds.sort();
  }
  const expanded = new Set<string>();
  for (const folder of scope) {
    expanded.add(folder);
    try {
      for (const id of repos.folders.getFolderIdsRecursive(conn, folder)) expanded.add(id);
    } catch {
      continue;
    }
  }
  return [...expanded].sort();
}

interface ExcerptCheck {
  ordinal: number;
  live: number;
  containsText: number;
  currentText: string | null;
  owner: string | null;
  hash: string | null;
}

/** Test the actual payload, not only the revision. Only materialize a short, complete fallback. */
export function inspectNoteExcerpts(
  conn: SqlExecutor, snippets: readonly { ordinal: number; resourceId: string; text: string }[],
): Map<number, ExcerptCheck> {
  if (!snippets.length) return new Map();
  const result = conn.all<ExcerptCheck>(`
    WITH proposed(ordinal, resource_id, excerpt) AS (VALUES ${snippets.map(() => '(?, ?, ?)').join(', ')})
    SELECT p.ordinal, r.source_id AS owner, r.hash,
           (r.deleted_at IS NULL AND r.type = 'note' AND r.storage_mode = 'inline') AS live,
           instr(r.data, p.excerpt) > 0 AS containsText,
           CASE WHEN instr(r.data, p.excerpt) = 0
             AND length(r.data) BETWEEN 1 AND min(1500, length(p.excerpt)) THEN r.data END AS currentText
      FROM proposed p JOIN resources r ON r.id = p.resource_id`,
    snippets.flatMap(s => [s.ordinal, s.resourceId, s.text]));
  return new Map(result.map(row => [row.ordinal, row]));
}
