// Read-only SQLite scope & system/memory subtree helpers for CanvasToolExecutor (`note_*`).
// Queries `vfs.db` directly inside L10 repository with explicit `sqlite_master` / `PRAGMA table_info`
// schema probes when optional tables (`memory_config`, `vfs_study_space_profiles`, `folders`, `folder_items`)
// are absent in isolated unit-test DBs.
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { rustTrim, utf8ByteLength } from '../../../platform/util/index.ts';
import { notesLog } from './log.ts';

export interface ScopedEntityPlacement {
  readonly exists: boolean;
  readonly resourceId: string | null;
  readonly folderId: string | null;
  readonly title: string | null;
}

export function isHiddenSystemTitle(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = rustTrim(raw);
  return utf8ByteLength(trimmed) > 4 && trimmed.startsWith('__') && trimmed.endsWith('__');
}

function hasTable(conn: SqlExecutor, tableName: string): boolean {
  const row = conn.get<{ found: number }>(
    "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?1 LIMIT 1",
    [tableName],
  );
  return row !== undefined;
}

function tableColumns(conn: SqlExecutor, tableName: string): Set<string> {
  if (!hasTable(conn, tableName)) return new Set();
  const rows = conn.all<{ name: unknown }>(`PRAGMA table_info(${tableName})`);
  return new Set(rows.flatMap((row) => (typeof row.name === 'string' ? [row.name] : [])));
}

/**
 * Computes all folder IDs belonging to system (`/__system__`, `is_system = 1`, hidden `__*__`)
 * or memory subtrees (global `memory_config.memory_root_folder_id` + active
 * `vfs_study_space_profiles.memory_folder_id` + optional extra root IDs).
 */
export function loadExcludedSystemAndMemoryFolderIds(
  conn: SqlExecutor,
  extraRootIds: readonly (string | null | undefined)[] = [],
): Set<string> {
  const folderCols = tableColumns(conn, 'folders');
  if (folderCols.size === 0) return new Set();

  const seedRoots = new Set<string>();
  const addSeed = (value: unknown): void => {
    if (typeof value !== 'string') return;
    let trimmed = rustTrim(value);
    if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
      trimmed = rustTrim(trimmed.slice(1, -1));
    }
    if (trimmed !== '') seedRoots.add(trimmed);
  };

  for (const extra of extraRootIds) addSeed(extra);

  // 1. Global memory root configured in `memory_config`
  const memCfgCols = tableColumns(conn, 'memory_config');
  if (memCfgCols.has('key') && memCfgCols.has('value')) {
    const row = conn.get<{ value: unknown }>(
      "SELECT value FROM memory_config WHERE key = 'memory_root_folder_id'",
    );
    addSeed(row?.value);
  }

  // 2. Active Study Space private memory folder bindings
  const profileCols = tableColumns(conn, 'vfs_study_space_profiles');
  if (profileCols.has('memory_folder_id')) {
    const whereDeleted = profileCols.has('deleted_at') ? 'deleted_at IS NULL AND ' : '';
    const rows = conn.all<{ memory_folder_id: unknown }>(
      `SELECT DISTINCT memory_folder_id FROM vfs_study_space_profiles
       WHERE ${whereDeleted}memory_folder_id IS NOT NULL`,
    );
    for (const row of rows) addSeed(row.memory_folder_id);
  }

  // 3. `/__system__`, hidden `__*__` folders, and optional `is_system = 1` / `name = '__system__'`
  const activeClause = folderCols.has('deleted_at') ? 'deleted_at IS NULL' : '1 = 1';
  const predicates: string[] = [];
  if (folderCols.has('title')) {
    predicates.push("(title = '__system__' OR (LENGTH(TRIM(title)) > 4 AND TRIM(title) LIKE '\\_\\_%\\_\\_' ESCAPE '\\'))");
  }
  if (folderCols.has('name')) {
    predicates.push("name = '__system__'");
  }
  if (folderCols.has('is_system')) {
    predicates.push('is_system = 1');
  }
  if (predicates.length > 0) {
    const sysRows = conn.all<{ id: unknown }>(
      `SELECT id FROM folders WHERE ${activeClause} AND (${predicates.join(' OR ')})`,
    );
    for (const row of sysRows) addSeed(row.id);
  }

  if (seedRoots.size === 0) return new Set();

  const expanded = new Set<string>(seedRoots);
  if (folderCols.has('parent_id')) {
    try {
      const seeds = [...seedRoots];
      const placeholders = seeds.map(() => '?').join(', ');
      const activeFilter = folderCols.has('deleted_at') ? ' AND deleted_at IS NULL' : '';
      const activeJoinFilter = folderCols.has('deleted_at') ? ' AND f.deleted_at IS NULL' : '';
      const rows = conn.all<{ id: unknown }>(
        `WITH RECURSIVE excluded_tree(id, depth) AS (
           SELECT id, 0 FROM folders WHERE id IN (${placeholders})${activeFilter}
           UNION ALL
           SELECT f.id, et.depth + 1
           FROM folders f
           JOIN excluded_tree et ON f.parent_id = et.id
           WHERE et.depth < 64${activeJoinFilter}
         )
         SELECT DISTINCT id FROM excluded_tree`,
        seeds,
      );
      for (const row of rows) {
        if (typeof row.id === 'string' && rustTrim(row.id) !== '') {
          expanded.add(rustTrim(row.id));
        }
      }
    } catch (error) {
      notesLog.debug(
        `[scope-guard] recursive folder expansion skipped: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return expanded;
}

export function getNoteScopePlacement(conn: SqlExecutor, noteId: string): ScopedEntityPlacement {
  if (!hasTable(conn, 'notes')) {
    return { exists: false, resourceId: null, folderId: null, title: null };
  }
  const noteRow = conn.get<{ id: string; resource_id: string | null; title: string }>(
    'SELECT id, resource_id, title FROM notes WHERE id = ?1 AND deleted_at IS NULL',
    [noteId],
  );
  if (noteRow === undefined) {
    return { exists: false, resourceId: null, folderId: null, title: null };
  }
  let folderId: string | null = null;
  const fiCols = tableColumns(conn, 'folder_items');
  if (fiCols.has('item_id') && fiCols.has('folder_id')) {
    const activeClause = fiCols.has('deleted_at') ? ' AND deleted_at IS NULL' : '';
    const fiRow = conn.get<{ folder_id: string | null }>(
      `SELECT folder_id FROM folder_items WHERE item_type = 'note' AND item_id = ?1${activeClause} LIMIT 1`,
      [noteId],
    );
    folderId = typeof fiRow?.folder_id === 'string' && fiRow.folder_id !== '' ? fiRow.folder_id : null;
  }
  return {
    exists: true,
    resourceId: typeof noteRow.resource_id === 'string' && noteRow.resource_id !== '' ? noteRow.resource_id : null,
    folderId,
    title: noteRow.title,
  };
}

export function getNotesPlacementMap(
  conn: SqlExecutor,
  noteIds: readonly string[],
): Map<string, { resourceId: string | null; folderId: string | null }> {
  const out = new Map<string, { resourceId: string | null; folderId: string | null }>();
  if (noteIds.length === 0 || !hasTable(conn, 'notes')) return out;
  const uniqueIds = [...new Set(noteIds.filter((id) => id !== ''))];
  if (uniqueIds.length === 0) return out;

  const CHUNK_SIZE = 200;
  const fiCols = tableColumns(conn, 'folder_items');
  const hasFolderItems = fiCols.has('item_id') && fiCols.has('folder_id');
  const fiDeletedFilter = fiCols.has('deleted_at') ? ' AND fi.deleted_at IS NULL' : '';
  for (let start = 0; start < uniqueIds.length; start += CHUNK_SIZE) {
    const chunk = uniqueIds.slice(start, start + CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    if (hasFolderItems) {
      const rows = conn.all<{ id: string; resource_id: string | null; folder_id: string | null }>(
        `SELECT n.id AS id, n.resource_id AS resource_id, fi.folder_id AS folder_id
         FROM notes n
         LEFT JOIN folder_items fi
           ON fi.item_type = 'note' AND fi.item_id = n.id${fiDeletedFilter}
         WHERE n.id IN (${placeholders}) AND n.deleted_at IS NULL`,
        chunk,
      );
      for (const row of rows) {
        if (!out.has(row.id)) {
          out.set(row.id, {
            resourceId: typeof row.resource_id === 'string' && row.resource_id !== '' ? row.resource_id : null,
            folderId: typeof row.folder_id === 'string' && row.folder_id !== '' ? row.folder_id : null,
          });
        }
      }
    } else {
      const rows = conn.all<{ id: string; resource_id: string | null }>(
        `SELECT id, resource_id FROM notes WHERE id IN (${placeholders}) AND deleted_at IS NULL`,
        chunk,
      );
      for (const row of rows) {
        out.set(row.id, {
          resourceId: typeof row.resource_id === 'string' && row.resource_id !== '' ? row.resource_id : null,
          folderId: null,
        });
      }
    }
  }
  return out;
}

export function getMindmapScopePlacement(conn: SqlExecutor, mindmapId: string): ScopedEntityPlacement {
  const cols = tableColumns(conn, 'mindmaps');
  if (cols.size === 0) return { exists: false, resourceId: null, folderId: null, title: null };
  const selectResource = cols.has('resource_id') ? 'resource_id' : 'NULL AS resource_id';
  const deletedFilter = cols.has('deleted_at') ? ' AND deleted_at IS NULL' : '';
  const row = conn.get<{ id: string; resource_id: string | null; title: string }>(
    `SELECT id, ${selectResource}, title FROM mindmaps WHERE id = ?1${deletedFilter}`,
    [mindmapId],
  );
  if (row === undefined) {
    return { exists: false, resourceId: null, folderId: null, title: null };
  }
  let folderId: string | null = null;
  const fiCols = tableColumns(conn, 'folder_items');
  if (fiCols.has('item_id') && fiCols.has('folder_id')) {
    const activeClause = fiCols.has('deleted_at') ? ' AND deleted_at IS NULL' : '';
    const fiRow = conn.get<{ folder_id: string | null }>(
      `SELECT folder_id FROM folder_items WHERE item_type = 'mindmap' AND item_id = ?1${activeClause} LIMIT 1`,
      [mindmapId],
    );
    folderId = typeof fiRow?.folder_id === 'string' && fiRow.folder_id !== '' ? fiRow.folder_id : null;
  }
  return {
    exists: true,
    resourceId: typeof row.resource_id === 'string' && row.resource_id !== '' ? row.resource_id : null,
    folderId,
    title: row.title,
  };
}
