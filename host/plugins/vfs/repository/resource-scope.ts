/**
 * Read-only SQLite scope queries for `BuiltinResourceExecutor` (`resource_*`, `folder_list`)
 * and `setNoteReviewDateCommand` (`note_set_review_date`).
 *
 * Lives in `repository/` so all SQL stays inside the plugin repository layer.
 */
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { rustTrim } from '../../../platform/util/portable.ts';
import { escapeLikePattern } from './resources.ts';

export interface ReadEntityInspection {
  readonly exists: boolean;
  readonly title: string | null;
  readonly resourceId: string | null;
  readonly extraIds: readonly string[];
  readonly folderIds: readonly string[];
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
 * Loads all folder IDs rooted under `/__system__`, hidden `__*__` folders, `is_system = 1`,
 * global `memory_config.memory_root_folder_id`, or active `vfs_study_space_profiles.memory_folder_id`.
 * Never queries `notes` table so partial-failure degradation tests on `notes` remain intact.
 */
export function loadExcludedSystemAndMemoryFolderIdsWithConn(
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

  const memCfgCols = tableColumns(conn, 'memory_config');
  if (memCfgCols.has('key') && memCfgCols.has('value')) {
    const row = conn.get<{ value: unknown }>(
      "SELECT value FROM memory_config WHERE key = 'memory_root_folder_id'",
    );
    addSeed(row?.value);
  }

  const profileCols = tableColumns(conn, 'vfs_study_space_profiles');
  if (profileCols.has('memory_folder_id')) {
    const whereDeleted = profileCols.has('deleted_at') ? 'deleted_at IS NULL AND ' : '';
    const rows = conn.all<{ memory_folder_id: unknown }>(
      `SELECT DISTINCT memory_folder_id FROM vfs_study_space_profiles
       WHERE ${whereDeleted}memory_folder_id IS NOT NULL`,
    );
    for (const row of rows) addSeed(row.memory_folder_id);
  }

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
    // Include both active and soft-deleted system/hidden folders so trashed system subtrees remain excluded.
    const sysRows = conn.all<{ id: unknown }>(
      `SELECT id FROM folders WHERE (${predicates.join(' OR ')})`,
    );
    for (const row of sysRows) addSeed(row.id);
    void activeClause;
  }

  if (seedRoots.size === 0) return new Set();

  const expanded = new Set<string>(seedRoots);
  if (folderCols.has('parent_id')) {
    const seeds = [...seedRoots];
    const placeholders = seeds.map(() => '?').join(', ');
    const rows = conn.all<{ id: unknown }>(
      `WITH RECURSIVE excluded_tree(id, depth) AS (
         SELECT id, 0 FROM folders WHERE id IN (${placeholders})
         UNION ALL
         SELECT f.id, et.depth + 1
         FROM folders f
         JOIN excluded_tree et ON f.parent_id = et.id
         WHERE et.depth < 64
       )
       SELECT DISTINCT id FROM excluded_tree`,
      seeds,
    );
    for (const row of rows) {
      if (typeof row.id === 'string' && rustTrim(row.id) !== '') {
        expanded.add(rustTrim(row.id));
      }
    }
  }

  return expanded;
}

export function loadUnassignedFolderRootsWithConn(
  conn: SqlExecutor,
  blockedFolderIds: ReadonlySet<string>,
): Map<string, string> {
  if (!hasTable(conn, 'folders')) return new Map();
  const profileCols = tableColumns(conn, 'vfs_study_space_profiles');
  const assigned = ['root_folder_id', 'memory_folder_id'].filter(column => profileCols.has(column));
  const rows = conn.all<{ id: string; root_title: string }>(
    `WITH RECURSIVE blocked(id) AS (
       SELECT value FROM json_each(?1)
       ${assigned.map(column => `UNION SELECT ${column} FROM vfs_study_space_profiles WHERE ${column} IS NOT NULL`).join('\n')}
     ), unassigned(id, root_title) AS (
       SELECT id, title FROM folders WHERE parent_id IS NULL AND deleted_at IS NULL AND id NOT IN (SELECT id FROM blocked)
       UNION ALL
       SELECT f.id, u.root_title FROM folders f JOIN unassigned u ON f.parent_id = u.id
       WHERE f.deleted_at IS NULL AND f.id NOT IN (SELECT id FROM blocked)
     ) SELECT id, root_title FROM unassigned`,
    [JSON.stringify([...blockedFolderIds])],
  );
  return new Map(rows.map(row => [row.id, row.root_title]));
}

export interface FileKeywordFilter {
  query: string;
  types: readonly string[];
  favoritesOnly?: boolean;
}

/** Scope before ranking so another folder's matches cannot exhaust the search window. */
export function matchingFolderFilesWithConn(conn: SqlExecutor, folders: readonly string[],
  excluded: ReadonlySet<string>, filter: FileKeywordFilter, limit = -1): Array<{ id: string; folderId: string }> {
  if (!folders.length || (filter.types.length && !filter.types.some(t => ['file', 'textbook', 'image'].includes(t)))) return [];
  return conn.all<{ id: string; folderId: string }>(
    `SELECT f.id, fi.folder_id AS folderId
     FROM folder_items fi JOIN files f ON f.id = fi.item_id
     WHERE fi.folder_id IN (SELECT value FROM json_each(?1)) AND fi.deleted_at IS NULL
       AND f.status = 'active' AND f.deleted_at IS NULL AND (?2 = 0 OR f.is_favorite = 1)
       AND NOT (length(trim(f.file_name)) > 4 AND substr(trim(f.file_name), 1, 2) = '__' AND substr(trim(f.file_name), -2) = '__')
       AND (?3 = '[]' OR CASE WHEN f.mime_type LIKE '%pdf%' OR f.file_name LIKE '%.pdf' THEN 'textbook'
                              WHEN f."type" = 'image' THEN 'image' ELSE 'file' END IN (SELECT value FROM json_each(?3)))
       AND NOT EXISTS (SELECT 1 FROM folder_items other WHERE other.item_id = f.id AND other.deleted_at IS NULL
                       AND other.folder_id IN (SELECT value FROM json_each(?4)))
       AND (f.file_name LIKE ?5 ESCAPE '\\' OR EXISTS (
         SELECT 1 FROM vfs_index_units u JOIN vfs_index_segments s ON s.unit_id = u.id
         WHERE u.resource_id = f.resource_id AND s.content_text LIKE ?5 ESCAPE '\\'))
     ORDER BY f.updated_at DESC, f.id LIMIT ?6`,
    [JSON.stringify(folders), filter.favoritesOnly ? 1 : 0, JSON.stringify(filter.types),
      JSON.stringify([...excluded]), `%${escapeLikePattern(filter.query)}%`, limit],
  );
}

export function loadItemFolderIdsMapWithConn(conn: SqlExecutor, itemIds: readonly string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const uniqueIds = [...new Set(itemIds.filter((id) => id !== ''))];
  const fiCols = tableColumns(conn, 'folder_items');
  if (uniqueIds.length === 0 || !fiCols.has('item_id') || !fiCols.has('folder_id')) return out;
  const activeFilter = fiCols.has('deleted_at') ? ' AND deleted_at IS NULL' : '';

  const CHUNK_SIZE = 200;
  for (let start = 0; start < uniqueIds.length; start += CHUNK_SIZE) {
    const chunk = uniqueIds.slice(start, start + CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = conn.all<{ item_id: unknown; folder_id: unknown }>(
      `SELECT item_id, folder_id FROM folder_items
       WHERE item_id IN (${placeholders})${activeFilter}`,
      chunk,
    );
    for (const row of rows) {
      if (typeof row.item_id !== 'string' || typeof row.folder_id !== 'string' || row.folder_id === '') continue;
      const list = out.get(row.item_id) ?? [];
      if (!list.includes(row.folder_id)) list.push(row.folder_id);
      out.set(row.item_id, list);
    }
  }
  return out;
}

export function loadEssaySessionFolderIdsMapWithConn(
  conn: SqlExecutor,
  sessionIds: readonly string[],
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const uniqueIds = [...new Set(sessionIds.filter((id) => id !== ''))];
  const essayCols = tableColumns(conn, 'essays');
  const fiCols = tableColumns(conn, 'folder_items');
  if (
    uniqueIds.length === 0
    || !essayCols.has('session_id')
    || !fiCols.has('item_id')
    || !fiCols.has('folder_id')
  ) {
    return out;
  }
  const placeholders = uniqueIds.map(() => '?').join(', ');
  const rows = conn.all<{ session_id: unknown; folder_id: unknown }>(
    `SELECT DISTINCT e.session_id AS session_id, fi.folder_id AS folder_id
     FROM essays e
     JOIN folder_items fi ON fi.item_type = 'essay' AND fi.item_id = e.id AND fi.deleted_at IS NULL
     WHERE e.session_id IN (${placeholders}) AND e.deleted_at IS NULL AND fi.folder_id IS NOT NULL`,
    uniqueIds,
  );
  for (const row of rows) {
    if (typeof row.session_id !== 'string' || typeof row.folder_id !== 'string' || row.folder_id === '') continue;
    const list = out.get(row.session_id) ?? [];
    if (!list.includes(row.folder_id)) list.push(row.folder_id);
    out.set(row.session_id, list);
  }
  return out;
}

export function getActiveNoteFolderIdWithConn(conn: SqlExecutor, noteId: string): string | null {
  const fiCols = tableColumns(conn, 'folder_items');
  if (!fiCols.has('item_id') || !fiCols.has('folder_id')) return null;
  const activeFilter = fiCols.has('deleted_at') ? ' AND deleted_at IS NULL' : '';
  const row = conn.get<{ folder_id: unknown }>(
    `SELECT folder_id FROM folder_items WHERE item_type = 'note' AND item_id = ?1${activeFilter} LIMIT 1`,
    [noteId],
  );
  return typeof row?.folder_id === 'string' && row.folder_id !== '' ? row.folder_id : null;
}

export function loadItemFolderIdsMapIncludingDeletedWithConn(
  conn: SqlExecutor,
  itemIds: readonly string[],
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const uniqueIds = [...new Set(itemIds.filter((id) => id !== ''))];
  const fiCols = tableColumns(conn, 'folder_items');
  if (uniqueIds.length === 0 || !fiCols.has('item_id') || !fiCols.has('folder_id')) return out;

  const CHUNK_SIZE = 200;
  for (let start = 0; start < uniqueIds.length; start += CHUNK_SIZE) {
    const chunk = uniqueIds.slice(start, start + CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = conn.all<{ item_id: unknown; folder_id: unknown }>(
      `SELECT item_id, folder_id FROM folder_items
       WHERE item_id IN (${placeholders})`,
      chunk,
    );
    for (const row of rows) {
      if (typeof row.item_id !== 'string' || typeof row.folder_id !== 'string' || row.folder_id === '') continue;
      const list = out.get(row.item_id) ?? [];
      if (!list.includes(row.folder_id)) list.push(row.folder_id);
      out.set(row.item_id, list);
    }
  }
  return out;
}

export function inspectDstuEntityAnyStateWithConn(
  conn: SqlExecutor,
  resourceType: string,
  entityId: string,
): ReadEntityInspection {
  if (resourceType === 'folders' || resourceType === 'folder') {
    const folderCols = tableColumns(conn, 'folders');
    if (folderCols.size === 0) return { exists: false, title: null, resourceId: null, extraIds: [], folderIds: [] };
    const selectParent = folderCols.has('parent_id') ? 'parent_id' : 'NULL AS parent_id';
    const row = conn.get<{ title: unknown; parent_id: unknown }>(
      `SELECT title, ${selectParent} FROM folders WHERE id = ?1`,
      [entityId],
    );
    if (!row) return { exists: false, title: null, resourceId: null, extraIds: [], folderIds: [] };
    const folderIds = [entityId];
    if (typeof row.parent_id === 'string' && row.parent_id !== '' && !folderIds.includes(row.parent_id)) {
      folderIds.push(row.parent_id);
    }
    return {
      exists: true,
      title: typeof row.title === 'string' ? row.title : null,
      resourceId: null,
      extraIds: [],
      folderIds,
    };
  }

  const folderIds = [...(loadItemFolderIdsMapIncludingDeletedWithConn(conn, [entityId]).get(entityId) ?? [])];
  const lookup = (table: string, titleCol: string): ReadEntityInspection => {
    const cols = tableColumns(conn, table);
    if (cols.size === 0) return { exists: false, title: null, resourceId: null, extraIds: [], folderIds };
    const selectRes = cols.has('resource_id') ? 'resource_id' : 'NULL AS resource_id';
    const row = conn.get<Record<string, unknown>>(
      `SELECT ${titleCol} AS title, ${selectRes} FROM ${table} WHERE id = ?1`,
      [entityId],
    );
    if (!row) return { exists: false, title: null, resourceId: null, extraIds: [], folderIds };
    return {
      exists: true,
      title: typeof row.title === 'string' ? row.title : null,
      resourceId: typeof row.resource_id === 'string' ? row.resource_id : null,
      extraIds: [],
      folderIds,
    };
  };

  if (resourceType === 'notes' || resourceType === 'note') return lookup('notes', 'title');
  if (resourceType === 'mindmaps' || resourceType === 'mindmap') return lookup('mindmaps', 'title');
  if (resourceType === 'translations' || resourceType === 'translation') return lookup('translations', 'title');
  if (resourceType === 'exams' || resourceType === 'exam') return lookup('exam_sheets', 'exam_name');
  if (resourceType === 'textbooks' || resourceType === 'textbook' || entityId.startsWith('tb_')) {
    return lookup('textbooks', 'file_name');
  }
  if (
    resourceType === 'files'
    || resourceType === 'file'
    || resourceType === 'images'
    || resourceType === 'image'
    || resourceType === 'attachments'
    || resourceType === 'attachment'
  ) {
    return lookup('files', 'file_name');
  }
  if (resourceType === 'essays' || resourceType === 'essay') {
    if (hasTable(conn, 'essay_sessions') && entityId.startsWith('essay_session_')) {
      const row = conn.get<{ title: unknown }>('SELECT title FROM essay_sessions WHERE id = ?1', [entityId]);
      if (row) {
        const cols = tableColumns(conn, 'essays');
        if (cols.has('session_id')) {
          const roundRows = conn.all<{ id: unknown }>('SELECT id FROM essays WHERE session_id = ?1', [entityId]);
          const roundIds = roundRows.flatMap((r) => (typeof r.id === 'string' ? [r.id] : []));
          for (const [, fids] of loadItemFolderIdsMapIncludingDeletedWithConn(conn, roundIds)) {
            for (const fid of fids) if (!folderIds.includes(fid)) folderIds.push(fid);
          }
        }
        return {
          exists: true,
          title: typeof row.title === 'string' ? row.title : null,
          resourceId: null,
          extraIds: [],
          folderIds,
        };
      }
    }
    const cols = tableColumns(conn, 'essays');
    if (cols.size === 0) return { exists: false, title: null, resourceId: null, extraIds: [], folderIds };
    const selectRes = cols.has('resource_id') ? 'resource_id' : 'NULL AS resource_id';
    const selectSess = cols.has('session_id') ? 'session_id' : 'NULL AS session_id';
    const row = conn.get<{ title: unknown; resource_id: unknown; session_id: unknown }>(
      `SELECT title, ${selectRes}, ${selectSess} FROM essays WHERE id = ?1`,
      [entityId],
    );
    if (!row) return { exists: false, title: null, resourceId: null, extraIds: [], folderIds };
    const extraIds: string[] = [];
    if (typeof row.session_id === 'string' && row.session_id !== '') {
      extraIds.push(row.session_id);
      for (const fid of loadItemFolderIdsMapIncludingDeletedWithConn(conn, [row.session_id]).get(row.session_id) ?? []) {
        if (!folderIds.includes(fid)) folderIds.push(fid);
      }
    }
    return {
      exists: true,
      title: typeof row.title === 'string' ? row.title : null,
      resourceId: typeof row.resource_id === 'string' ? row.resource_id : null,
      extraIds,
      folderIds,
    };
  }

  return { exists: false, title: null, resourceId: null, extraIds: [], folderIds };
}

export function inspectReadEntityWithConn(
  conn: SqlExecutor,
  resourceType: string,
  readId: string,
): ReadEntityInspection {
  const folderMap = loadItemFolderIdsMapWithConn(conn, [readId]);
  const folderIds = [...(folderMap.get(readId) ?? [])];

  if (resourceType === 'notes') {
    if (!hasTable(conn, 'notes')) {
      return { exists: false, title: null, resourceId: null, extraIds: [], folderIds };
    }
    const row = conn.get<{ title: unknown; resource_id: unknown }>(
      'SELECT title, resource_id FROM notes WHERE id = ?1 AND deleted_at IS NULL',
      [readId],
    );
    if (!row) return { exists: false, title: null, resourceId: null, extraIds: [], folderIds };
    return {
      exists: true,
      title: typeof row.title === 'string' ? row.title : null,
      resourceId: typeof row.resource_id === 'string' ? row.resource_id : null,
      extraIds: [],
      folderIds,
    };
  }

  if (resourceType === 'textbooks' || (resourceType === 'files' && readId.startsWith('tb_'))) {
    const cols = tableColumns(conn, 'textbooks');
    if (cols.size === 0) return { exists: false, title: null, resourceId: null, extraIds: [], folderIds };
    const selectRes = cols.has('resource_id') ? 'resource_id' : 'NULL AS resource_id';
    const row = conn.get<{ file_name: unknown; resource_id: unknown }>(
      `SELECT file_name, ${selectRes} FROM textbooks WHERE id = ?1 AND deleted_at IS NULL`,
      [readId],
    );
    if (!row) return { exists: false, title: null, resourceId: null, extraIds: [], folderIds };
    return {
      exists: true,
      title: typeof row.file_name === 'string' ? row.file_name : null,
      resourceId: typeof row.resource_id === 'string' ? row.resource_id : null,
      extraIds: [],
      folderIds,
    };
  }

  if (resourceType === 'files') {
    if (!hasTable(conn, 'files')) {
      return { exists: false, title: null, resourceId: null, extraIds: [], folderIds };
    }
    const row = conn.get<{ file_name: unknown; resource_id: unknown }>(
      'SELECT file_name, resource_id FROM files WHERE id = ?1 AND deleted_at IS NULL',
      [readId],
    );
    if (!row) return { exists: false, title: null, resourceId: null, extraIds: [], folderIds };
    return {
      exists: true,
      title: typeof row.file_name === 'string' ? row.file_name : null,
      resourceId: typeof row.resource_id === 'string' ? row.resource_id : null,
      extraIds: [],
      folderIds,
    };
  }

  if (resourceType === 'exams') {
    if (!hasTable(conn, 'exam_sheets')) {
      return { exists: false, title: null, resourceId: null, extraIds: [], folderIds };
    }
    const row = conn.get<{ exam_name: unknown; resource_id: unknown }>(
      'SELECT exam_name, resource_id FROM exam_sheets WHERE id = ?1 AND deleted_at IS NULL',
      [readId],
    );
    if (!row) return { exists: false, title: null, resourceId: null, extraIds: [], folderIds };
    return {
      exists: true,
      title: typeof row.exam_name === 'string' ? row.exam_name : null,
      resourceId: typeof row.resource_id === 'string' ? row.resource_id : null,
      extraIds: [],
      folderIds,
    };
  }

  if (resourceType === 'translations') {
    if (!hasTable(conn, 'translations')) {
      return { exists: false, title: null, resourceId: null, extraIds: [], folderIds };
    }
    const row = conn.get<{ title: unknown; resource_id: unknown }>(
      'SELECT title, resource_id FROM translations WHERE id = ?1 AND deleted_at IS NULL',
      [readId],
    );
    if (!row) return { exists: false, title: null, resourceId: null, extraIds: [], folderIds };
    return {
      exists: true,
      title: typeof row.title === 'string' ? row.title : null,
      resourceId: typeof row.resource_id === 'string' ? row.resource_id : null,
      extraIds: [],
      folderIds,
    };
  }

  if (resourceType === 'mindmaps') {
    const cols = tableColumns(conn, 'mindmaps');
    if (cols.size === 0) return { exists: false, title: null, resourceId: null, extraIds: [], folderIds };
    const selectRes = cols.has('resource_id') ? 'resource_id' : 'NULL AS resource_id';
    const row = conn.get<{ title: unknown; resource_id: unknown }>(
      `SELECT title, ${selectRes} FROM mindmaps WHERE id = ?1 AND deleted_at IS NULL`,
      [readId],
    );
    if (!row) return { exists: false, title: null, resourceId: null, extraIds: [], folderIds };
    return {
      exists: true,
      title: typeof row.title === 'string' ? row.title : null,
      resourceId: typeof row.resource_id === 'string' ? row.resource_id : null,
      extraIds: [],
      folderIds,
    };
  }

  if (resourceType === 'essays') {
    if (hasTable(conn, 'essay_sessions')) {
      const sessionRow = conn.get<{ id: string; title: unknown }>(
        'SELECT id, title FROM essay_sessions WHERE id = ?1 AND deleted_at IS NULL',
        [readId],
      );
      if (sessionRow !== undefined) {
        const extraIds: string[] = [];
        for (const fid of loadEssaySessionFolderIdsMapWithConn(conn, [readId]).get(readId) ?? []) {
          if (!folderIds.includes(fid)) folderIds.push(fid);
        }
        if (tableColumns(conn, 'essays').has('session_id')) {
          const roundRows = conn.all<{ id: unknown; resource_id: unknown }>(
            'SELECT id, resource_id FROM essays WHERE session_id = ?1 AND deleted_at IS NULL',
            [readId],
          );
          for (const r of roundRows) {
            if (typeof r.id === 'string') extraIds.push(r.id);
            if (typeof r.resource_id === 'string') extraIds.push(r.resource_id);
          }
        }
        return {
          exists: true,
          title: typeof sessionRow.title === 'string' ? sessionRow.title : null,
          resourceId: null,
          extraIds,
          folderIds,
        };
      }
    }

    if (!hasTable(conn, 'essays')) {
      return { exists: false, title: null, resourceId: null, extraIds: [], folderIds };
    }
    const essayRow = conn.get<{ title: unknown; resource_id: unknown; session_id: unknown }>(
      'SELECT title, resource_id, session_id FROM essays WHERE id = ?1 AND deleted_at IS NULL',
      [readId],
    );
    if (!essayRow) return { exists: false, title: null, resourceId: null, extraIds: [], folderIds };
    const extraIds: string[] = [];
    if (typeof essayRow.session_id === 'string' && essayRow.session_id !== '') {
      extraIds.push(essayRow.session_id);
      for (const fid of loadItemFolderIdsMapWithConn(conn, [essayRow.session_id]).get(essayRow.session_id) ?? []) {
        if (!folderIds.includes(fid)) folderIds.push(fid);
      }
    }
    return {
      exists: true,
      title: typeof essayRow.title === 'string' ? essayRow.title : null,
      resourceId: typeof essayRow.resource_id === 'string' ? essayRow.resource_id : null,
      extraIds,
      folderIds,
    };
  }

  return { exists: false, title: null, resourceId: null, extraIds: [], folderIds };
}
