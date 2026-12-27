import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { legacyImagePaths, referencedBlobHashes, referencedNoteAssetPaths } from './vfs-attachments.ts';
import { sanitizeSnapshotSettings } from './backup-settings.ts';
import {
  chatReferences, portableReferences, purgeChatSessions, purgeMigratedMessages,
} from './portable-chat-trash.ts';
import { rebuildSessionSearchCopy } from '../../chat/api.ts';
import { documentAssetRefs } from '../../notes/api.ts';

type PortableDatabase = Pick<SqlExecutor, 'all' | 'run' | 'pluck' | 'exec'>;
type Columns = ReadonlyMap<string, Set<string>>;

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function listSqliteColumns(conn: PortableDatabase, table: string): Set<string> {
  const cols = new Set<string>();
  const rows = conn.all<{ name?: unknown }>(`PRAGMA table_info(${quoteIdent(table)})`);
  for (const row of rows) {
    if (typeof row.name === 'string') cols.add(row.name);
  }
  return cols;
}

/** Never edit the local recovery point. Compact its portable copy so deleted values cannot linger in free pages. */
export function purgePortablePrivateSettings(conn: PortableDatabase): void {
  if (!listSqliteColumns(conn, 'settings').size && !listSqliteColumns(conn, '__change_log').size) return;
  conn.exec('PRAGMA secure_delete = ON; BEGIN IMMEDIATE;');
  try {
    sanitizeSnapshotSettings(conn, { portable: true });
    const logs = conn.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND (name = '__change_log' OR name GLOB '__sync_*')");
    for (const { name } of logs) {
      if (listSqliteColumns(conn, name).has('table_name')) {
        conn.run(`DELETE FROM ${quoteIdent(name)} WHERE table_name = ?`, ['settings']);
      }
    }
    conn.exec('COMMIT;');
  } catch (error) {
    conn.exec('ROLLBACK;');
    throw error;
  }
  conn.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
}

export function purgeAndCompactFts5(conn: Pick<SqlExecutor, 'all' | 'exec'>, strict = false): void {
  if (typeof conn.all !== 'function') return;
  const hasNotesFts = conn.all<{ ok: number }>(
    "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'notes_fts'",
  )[0];
  if (hasNotesFts) {
    let rebuilt = false;
    try {
      conn.exec("INSERT INTO notes_fts(notes_fts) VALUES('rebuild');");
      rebuilt = true;
    } catch {
      rebuilt = false;
    }
    if (!rebuilt) {
      const hasNotes = Boolean(conn.all<{ ok: number }>(
        "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'notes'",
      )[0]);
      conn.exec('BEGIN IMMEDIATE;');
      try {
        conn.exec("INSERT INTO notes_fts(notes_fts) VALUES('delete-all');");
        if (hasNotes) {
          const noteCols = new Set(conn.all<{ name?: unknown }>('PRAGMA table_info("notes")').map(r => String(r.name ?? '')));
          const hasResources = Boolean(conn.all<{ ok: number }>(
            "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'resources'",
          )[0]);
          const deletedFilter = noteCols.has('deleted_at') ? ' WHERE n.deleted_at IS NULL' : '';
          if (hasResources && noteCols.has('resource_id')) {
            conn.exec(
              `INSERT INTO notes_fts(rowid, title, body)
               SELECT n.rowid, COALESCE(n.title, ''), COALESCE(r.data, '')
               FROM notes n
               LEFT JOIN resources r ON r.id = n.resource_id${deletedFilter};`,
            );
          } else {
            conn.exec(
              `INSERT INTO notes_fts(rowid, title, body)
               SELECT n.rowid, COALESCE(n.title, ''), ''
               FROM notes n${deletedFilter};`,
            );
          }
        }
        conn.exec('COMMIT;');
      } catch (ftsError) {
        try { conn.exec('ROLLBACK;'); }
        catch (rollbackError) {
          throw new AggregateError([ftsError, rollbackError], '重建笔记全文索引及回滚均失败');
        }
        throw ftsError;
      }
    }
    conn.exec("INSERT INTO notes_fts(notes_fts) VALUES('optimize');");
  }
  const hasQuestionsFts = conn.all<{ ok: number }>(
    "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'questions_fts'",
  )[0];
  if (hasQuestionsFts) {
    try { conn.exec("INSERT INTO questions_fts(questions_fts) VALUES('rebuild');"); } catch (error) { if (strict) throw error; }
    try { conn.exec("INSERT INTO questions_fts(questions_fts) VALUES('optimize');"); } catch (error) { if (strict) throw error; }
  }
}

function collectBlobHashes(db: PortableDatabase, columns: Columns): Set<string> {
  const hashes = referencedBlobHashes((sql, count, visit) => {
    for (const row of db.all<Record<string, unknown>>(sql)) visit(Object.values(row).slice(0, count));
  });
  for (const [table, name] of [['vfs_index_units', 'image_blob_hash'], ['resources', 'external_hash']] as const) {
    if (!columns.get(table)?.has(name)) continue;
    const rows = db.all<{ hash: string }>(
      `SELECT DISTINCT ${name} AS hash FROM ${table} WHERE ${name} IS NOT NULL`,
    );
    for (const row of rows) if (row.hash) hashes.add(row.hash.toLowerCase());
  }
  return hashes;
}

function noteAssets(db: PortableDatabase): Set<string> {
  return referencedNoteAssetPaths((sql, count, visit) => {
    for (const row of db.all<Record<string, unknown>>(sql)) visit(Object.values(row).slice(0, count));
  });
}

/**
 * Staged SQLite only. The same code runs on desktop and OPFS. Compare live references
 * before and after the purge so a blob shared with any surviving row is never excluded.
 */
export function purgePortableTrash(db: PortableDatabase, live = portableReferences()): Set<string> {
  const excluded = new Set<string>();
  const columns = new Map<string, Set<string>>();
  const tables = db.all<{ name: string; sql: string | null }>(
    "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  );
  for (const row of tables) {
    if (!row.sql || /^CREATE\s+VIRTUAL\s+TABLE/i.test(row.sql)) continue;
    columns.set(row.name, listSqliteColumns(db, row.name));
  }
  const chat = columns.has('chat_v2_sessions');
  const contentlessChat = chat && columns.has('chat_v2_search_docs');
  if (!chat && !columns.has('chat_messages')
    && ![...columns.values()].some(fields => fields.has('deleted_at') || fields.has('persist_status'))) return excluded;

  // Let SQLite enforce declared cascades (including compound keys). Legacy tables
  // with no cascade still need explicit child cleanup before the deferred check.
  db.exec('PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON; BEGIN IMMEDIATE; PRAGMA defer_foreign_keys = ON;');
  try {
    const hasLog = columns.get('__change_log')?.has('id');
    const lastChange = hasLog ? db.pluck<number | bigint>('SELECT COALESCE(MAX(id), 0) FROM "__change_log"') ?? 0 : 0;
    const hasBlobs = columns.get('blobs')?.has('relative_path') && columns.get('blobs')?.has('hash');
    const before = hasBlobs ? collectBlobHashes(db, columns) : new Set<string>();
    const ownedBefore = noteAssets(db);
    const chatBefore = chat ? chatReferences(db, columns, true) : null;
    const legacyAssets = () => legacyImagePaths((sql, count, visit) => {
      for (const row of db.all<Record<string, unknown>>(sql)) visit(Object.values(row).slice(0, count));
    });
    const legacyBefore = legacyAssets();
    const deletedNotes = new Set<string>();
    const derived = new Set(['vfs_index_units', 'media_transcript_segments', 'media_progress', '__lance_orphan_queue']);
    const orphanCandidates = new Set<string>();
    const resources = columns.get('resources');
    // Capture indirect owners too: a cascaded revision can be the last owner of a resource.
    function collectOwners(beforePurge: boolean): void {
      if (!resources?.has('id')) return;
      for (const [table, fields] of columns) {
        if (table === 'resources' || derived.has(table) || !fields.has('resource_id')) continue;
        for (const { resource_id } of db.all<{ resource_id: string }>(
          `SELECT DISTINCT resource_id FROM ${quoteIdent(table)} WHERE resource_id IS NOT NULL`,
        )) {
          if (beforePurge) orphanCandidates.add(resource_id);
          else orphanCandidates.delete(resource_id);
        }
      }
      // A matching attachment upload can reuse a file ID and add a second
      // resource with its own inline bytes and OCR text. It points back to the
      // file through source_id rather than through files.resource_id.
      const files = columns.get('files');
      if (resources.has('source_table') && resources.has('source_id') && files?.has('id') && files.has('deleted_at')) {
        for (const { id, source_id } of db.all<{ id: string; source_id: string }>(
          `SELECT r.id, r.source_id FROM resources r JOIN files f ON f.id = r.source_id
           WHERE r.source_table = 'files' AND f.deleted_at IS NOT NULL`,
        )) {
          if (beforePurge) {
            orphanCandidates.add(id);
            if (live.resources.has(id)) live.resources.add(source_id);
          } else orphanCandidates.delete(id);
        }
      }
    }
    collectOwners(true);
    // Keep ordinary metadata-only change receipts. Legacy logs with row bodies
    // must lose references to deleted data, along with sync rollback snapshots.
    const metadata = new Set(['id', 'table_name', 'record_id', 'operation', 'changed_at', 'sync_version', 'synced_at', 'device_id']);
    const payloadLogs = [...columns].filter(([name, fields]) => fields.has('table_name') && fields.has('record_id')
      && (name !== '__change_log' || [...fields].some(field => !metadata.has(field))));

    function remove(table: string, where: string, params: string[] = []): void {
      const fields = columns.get(table);
      if (!fields) return;
      const from = `FROM ${quoteIdent(table)} WHERE ${where}`;
      const id = ['id', 'version_id', 'candidate_id', 'usage_id', 'operation_id', 'delivery_id', 'segment_id', 'task_id', 'legacy_id', 'session_id']
        .find(name => fields.has(name));
      if (id) for (const [log] of payloadLogs) {
        if (log === table) continue;
        db.run(`DELETE FROM ${quoteIdent(log)} WHERE table_name = ? AND record_id IN (SELECT ${id} ${from})`,
          [table, ...params]);
      }
      db.run(`DELETE ${from}`, params);
    }

    if (columns.get('notes')?.has('deleted_at') && columns.get('notes')?.has('id')) {
      const deleted = 'SELECT id FROM notes WHERE deleted_at IS NOT NULL';
      for (const row of db.all<{ id: string }>(deleted)) deletedNotes.add(row.id);
      if (deletedNotes.size) for (const [table, fields] of columns) {
        const relations = table === 'note_links'
          ? ['source_id', 'target_id', 'note_id'] : ['note_id', 'source_note_id', 'target_note_id'];
        const predicates = relations.filter(column => fields.has(column)).map(column => `${column} IN (${deleted})`);
        if (predicates.length) remove(table, predicates.join(' OR '));
      }
    }
    if (columns.get('insights')?.has('deleted_at') && columns.get('insights')?.has('id')) {
      const deleted = 'SELECT id FROM insights WHERE deleted_at IS NOT NULL';
      for (const table of ['insight_evidence', 'insight_revisions']) if (columns.get(table)?.has('insight_id')) {
        remove(table, `insight_id IN (${deleted})`);
      }
    }
    if (columns.get('questions')?.has('deleted_at') && columns.get('questions')?.has('id')) {
      const predicate = columns.get('exam_sheets')?.has('deleted_at') && columns.get('questions')?.has('exam_id')
        ? 'deleted_at IS NOT NULL OR exam_id IN (SELECT id FROM exam_sheets WHERE deleted_at IS NOT NULL)'
        : 'deleted_at IS NOT NULL';
      for (const [table, fields] of columns) if (fields.has('question_id')) {
        remove(table, `question_id IN (SELECT id FROM questions WHERE ${predicate})`);
      }
      if (columns.get('questions')?.has('parent_id')) {
        db.run(`UPDATE questions SET parent_id = NULL WHERE parent_id IN (SELECT id FROM questions WHERE ${predicate})`);
      }
      remove('questions', predicate);
    }
    if (columns.get('exam_sheets')?.has('deleted_at') && columns.get('exam_sheets')?.has('id')) {
      for (const [table, fields] of columns) if (fields.has('exam_id') && table !== 'exam_sheets') {
        remove(table, 'exam_id IN (SELECT id FROM exam_sheets WHERE deleted_at IS NOT NULL)');
      }
    }
    if (columns.get('chat_v2_session_groups')?.has('persist_status')) {
      remove('chat_v2_session_groups', "persist_status = 'deleted'");
    }
    if (chat) purgeChatSessions(db, columns, remove, live.deletedSessions);
    purgeMigratedMessages(columns, live.deletedSessions, remove);
    if (columns.get('__blob_deletion_queue')?.has('relative_path')) {
      for (const { hash, relative_path } of db.all<{ hash: string; relative_path: string }>(
        'SELECT hash, relative_path FROM __blob_deletion_queue',
      )) if (!before.has(hash)) excluded.add(`vfs_blobs/${relative_path}`);
    }
    if (columns.get('__asset_deletion_queue')?.has('key')) {
      for (const { key } of db.all<{ key: string }>('SELECT key FROM __asset_deletion_queue')) {
        if (key.startsWith('active/') || key.startsWith('app_data/')) excluded.add(key.slice(key.indexOf('/') + 1));
      }
    }
    for (const [table, fields] of columns) {
      if (!fields.has('deleted_at') || table === 'resources') continue;
      if (table === 'files' && live.resources.size && fields.has('id') && fields.has('resource_id')) {
        // A file in the trash can still supply the only bytes for an active
        // chat's context. Retain the association without undeleting the file.
        const ids = JSON.stringify([...live.resources]);
        remove(table, `deleted_at IS NOT NULL AND id NOT IN (SELECT value FROM json_each(?))
          AND COALESCE(resource_id, '') NOT IN (SELECT value FROM json_each(?))`, [ids, ids]);
        continue;
      }
      remove(table, 'deleted_at IS NOT NULL');
    }
    if (legacyBefore.size) {
      const retained = legacyAssets();
      for (const path of legacyBefore) if (!retained.has(path)) excluded.add(path);
      for (const path of retained) live.assets.add(path);
    }
    if (chatBefore) {
      const retained = chatReferences(db, columns, false);
      for (const path of chatBefore.assets) if (!retained.assets.has(path)) excluded.add(path);
      for (const path of retained.assets) live.assets.add(path);
      for (const id of chatBefore.resources) if (!retained.resources.has(id)) orphanCandidates.add(id);
      for (const id of retained.resources) live.resources.add(id);
    }

    if (resources?.has('id')) {
      if (resources.has('deleted_at')) {
        for (const { id } of db.all<{ id: string }>('SELECT id FROM resources WHERE deleted_at IS NOT NULL')) orphanCandidates.add(id);
      }
      if (orphanCandidates.size) {
        collectOwners(false);
        for (const id of live.resources) orphanCandidates.delete(id);
        for (const id of orphanCandidates) {
          if (columns.get('vfs_index_segments')?.has('unit_id') && columns.get('vfs_index_units')?.has('resource_id')) {
            remove('vfs_index_segments', 'unit_id IN (SELECT id FROM vfs_index_units WHERE resource_id = ?)', [id]);
          }
          for (const table of derived) if (columns.get(table)?.has('resource_id')) remove(table, 'resource_id = ?', [id]);
          remove('resources', 'id = ?', [id]);
        }
      }
    }

    if (hasBlobs) {
      const surviving = collectBlobHashes(db, columns);
      const blobs = db.all<{ hash: string; relative_path: string }>('SELECT hash, relative_path FROM blobs');
      for (const { hash, relative_path } of blobs) {
        if (!before.has(hash.toLowerCase()) || surviving.has(hash.toLowerCase())) continue;
        db.run('DELETE FROM blobs WHERE hash = ?', [hash]);
        excluded.add(`vfs_blobs/${relative_path.replace(/\\/g, '/')}`);
      }
    }
    const retained = noteAssets(db);
    if (live.resources.size && resources?.has('data') && resources.has('id')) {
      // A surviving message may refer to an earlier note resource even when
      // the original note and its revisions have moved into the trash.
      for (const { data } of db.all<{ data: string }>(
        "SELECT data FROM resources WHERE id IN (SELECT value FROM json_each(?)) AND instr(data, 'notes_assets')",
        [JSON.stringify([...live.resources])],
      )) {
        for (const ref of documentAssetRefs(data, null)) if (ref.kind === 'notes_asset') retained.add(ref.value);
      }
    }
    for (const path of ownedBefore) if (!retained.has(path)) excluded.add(path);
    for (const path of retained) {
      excluded.delete(path);
      live.assets.add(path);
    }
    for (const id of deletedNotes) if (id && id !== '_global' && !id.includes('/')) {
      excluded.add(`notes_assets/${id}/`);
      excluded.add(`notes_assets/_global/${id}/`);
    }
    if (contentlessChat) rebuildSessionSearchCopy(db);
    if (hasLog) db.run('DELETE FROM "__change_log" WHERE id > ?', [lastChange]);
    db.exec('COMMIT;');
  } catch (error) {
    db.exec('ROLLBACK;');
    throw error;
  }
  purgeAndCompactFts5(db, true);
  if (chat && !contentlessChat && tables.some(table => table.name === 'chat_v2_content_fts')) {
    // FTS5 keeps historical terms in shadow segments even after deleting a row.
    db.exec(`INSERT INTO chat_v2_content_fts(chat_v2_content_fts) VALUES('rebuild');
      INSERT INTO chat_v2_content_fts(chat_v2_content_fts) VALUES('optimize');`);
  }
  if (tables.some(table => table.name === 'insight_fts')) {
    db.exec(`INSERT INTO insight_fts(insight_fts) VALUES('delete-all');
      INSERT INTO insight_fts(rowid, title, body)
      SELECT i.rowid, i.title, COALESCE(r.situation || ' ' || r.stuck_point || ' ' || r.turning_point
        || ' ' || r.rule || ' ' || r.validity_conditions, '')
      FROM insights i LEFT JOIN insight_revisions r ON r.id = i.current_revision_id WHERE i.deleted_at IS NULL;
      INSERT INTO insight_fts(insight_fts) VALUES('optimize');`);
  }
  db.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
  return excluded;
}
