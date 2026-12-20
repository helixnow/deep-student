/** Active records exported to a new peer. A soft-deleted parent retains its
 * local child rows (history, junctions, etc.) until permanent deletion. */
import type { CoordinatedDatabaseName, SqlExecutor } from '../../../platform/storage/api.ts';
import { isJsonObject, parseJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { rowSyncTables } from '../src/classification.ts';
import { matchLogicalRelations } from './apply-id-aliases.ts';
import { trashOnlyBlobHashes } from './blob-file-refs.ts';
import { recordsSemanticallyEqualForSync, VFS_RESOURCE_OWNERS } from './record-data.ts';
import { encodeCompositeRecordId, logicalSyncRecordKey, quoteIdentifier, tableColumnNames, tableExists, tableHasColumn } from './sqlite-values.ts';

export function snapshotTables(db: SqlExecutor, name: CoordinatedDatabaseName) {
  return rowSyncTables()
    .filter(entry => entry.database === name && entry.primary_key !== '(virtual)' && tableExists(db, entry.table_name))
    .map(entry => ({
      ...entry,
      pkColumns: entry.primary_key.split(',').map(part => part.trim()).filter(Boolean),
      columns: new Set(tableColumnNames(db, entry.table_name)),
    }));
}

type SnapshotTables = ReturnType<typeof snapshotTables>;
interface ForeignKey { id: number; table: string; from: string; to: string | null }
export function snapshotRecordId(table: string, pkColumns: string[], value: unknown): string {
  return pkColumns.length === 1 ? String(value)
    : encodeCompositeRecordId(table, pkColumns, parseJsonLossless(String(value)) as DbJson[]);
}

/** Chat creates a local shell before the first message and suppresses its
 * INSERT. Unsent input and attachments stay in chat_v2_session_state (local
 * runtime, included in backups). Never drop a session carrying user content,
 * even if an older build failed to clear the draft flag on first send. */
function hiddenDraft(db: SqlExecutor): string {
  const columns = tableColumnNames(db, 'chat_v2_sessions');
  if (!columns.includes('metadata_json')) return '0';
  const tests = [
    `CASE WHEN json_valid(c.metadata_json) THEN
       COALESCE(json_type(c.metadata_json, '$.chatV2Draft.hidden') = 'true', 0)
       AND json_remove(c.metadata_json, '$.chatV2Draft') = '{}' ELSE 0 END`,
  ];
  for (const field of ['title', 'description', 'summary_hash', 'workspace_id', 'tags_hash', 'last_compaction_id', 'deleted_at']) {
    if (columns.includes(field)) tests.push(`c.${field} IS NULL`);
  }
  for (const entry of rowSyncTables()) {
    if (entry.database !== 'chat_v2' || !tableColumnNames(db, entry.table_name).includes('session_id')) continue;
    tests.push(`NOT EXISTS (SELECT 1 FROM ${quoteIdentifier(entry.table_name)} child WHERE child.session_id = c.id)`);
  }
  return tests.join(' AND ');
}

function hasMindmapVersions(db: SqlExecutor): boolean {
  return tableHasColumn(db, 'mindmap_versions', 'resource_id')
    && !!db.get('SELECT 1 FROM mindmap_versions WHERE resource_id IS NOT NULL LIMIT 1');
}

/** Version snapshots may reuse the original mindmap body by hash. Its
 * source_table therefore does not tell us if this is still a live document. */
function unreferencedBodies(tables: SnapshotTables, candidates: string[], onlyActive: boolean): string {
  const references = tables.filter(t => t.columns.has('resource_id')).map(t => `
    SELECT c.resource_id FROM ${quoteIdentifier(t.table_name)} c
    ${onlyActive ? `LEFT JOIN excluded x ON x.table_name='${t.table_name}' AND x.local_id=c.rowid` : ''}
    WHERE c.resource_id IS NOT NULL${onlyActive ? ' AND x.local_id IS NULL' : ''}`);
  return `SELECT resource_id FROM (${candidates.join(' UNION ALL ')})`
    + (references.length ? ` EXCEPT SELECT resource_id FROM (${references.join(' UNION ALL ')})` : '');
}

const versionBodies = 'SELECT resource_id FROM mindmap_versions WHERE resource_id IS NOT NULL';

/** One bound SQLite value for the other database. json_each exposes an
 * actual insight id as key, and its deletion flag as value. An absent key
 * provides no authority to hide a task or card. */
export function snapshotInsightSources(db: SqlExecutor): string | null {
  if (!tableHasColumn(db, 'insights', 'deleted_at') || !tableHasColumn(db, 'insights', 'id')) return null;
  return db.pluck<string>(`SELECT CASE WHEN COUNT(*)>0 THEN json_group_object(id,deleted_at IS NOT NULL) END
    FROM insights`) ?? null;
}

/** A legacy worker treats every queued correction as permission to insert.
 * Keep the initial confirmation, but don't ship a command which would
 * recreate a removed projection on the newly initialized peer. */
export function retiredProjectionJobs(
  db: SqlExecutor, tables: SnapshotTables, batches: readonly EngineChange[][],
): Set<string> {
  const hidden = new Set<string>();
  const cards = tables.find(t => t.table_name === 'anki_cards')?.columns;
  if (!['id', 'task_id', 'source_type', 'source_id', 'deleted_at'].every(field => cards?.has(field))
    || !tables.some(t => t.table_name === 'document_tasks' && t.columns.has('document_id'))) return hidden;
  const completed = new Set<string>(), active = new Set<string>();
  const waiting = new Map<string, string>();
  for (const batch of batches) for (const row of batch) {
    if (row.database_name !== 'vfs' || row.operation === 'Delete' || !isJsonObject(row.data) || row.data.deleted_at != null) continue;
    if (row.table_name === 'insights') active.add(row.record_id);
    const job = row.data;
    if (row.table_name !== 'insight_jobs' || job.job_type !== 'srs_projection' || typeof job.payload_json !== 'string') continue;
    let payload;
    try { payload = parseJsonLossless(job.payload_json); } catch { continue; }
    if (!isJsonObject(payload) || typeof payload.insight_id !== 'string' || job.dedupe_key !== 'srs:' + payload.insight_id) continue;
    if (job.status === 'done' && payload.refresh_only !== true) completed.add(payload.insight_id);
    if (job.status === 'queued' || job.status === 'running') waiting.set(row.record_id, payload.insight_id);
  }
  for (const [job, source] of waiting) {
    if (!active.has(source)) continue;
    if (db.pluck(`SELECT EXISTS(SELECT 1 FROM document_tasks t
      LEFT JOIN anki_cards c ON c.id='ac_insight_' || ?1
      WHERE t.id='task_insight_' || ?1 AND t.document_id='insight:' || ?1
        AND ((c.id IS NULL AND ?2=1) OR (c.task_id=t.id AND c.source_type='inspiration'
          AND c.source_id=?1 AND c.deleted_at IS NOT NULL)))`, [source, completed.has(source) ? 1 : 0])) hidden.add(job);
  }
  return hidden;
}

/** Include the transitive closure, not just direct children. UNION removes
 * duplicates and terminates for self-references (folders, tasks, questions).
 * Names come solely from the registered tables, never remote payloads. */
export function snapshotExclusions(db: SqlExecutor, tables: SnapshotTables, insightSources: string | null = null): Set<string> {
  const byName = new Map(tables.map(t => [t.table_name, t]));
  const seeds: string[] = [], descendants: string[] = [];
  const params: string[] = [];
  if (insightSources && byName.get('document_tasks')?.columns.has('document_id')
      && ['source_id', 'source_type', 'task_id'].every(field => byName.get('anki_cards')?.columns.has(field))) {
    params.push(insightSources);
    const tasks = `FROM json_each(?1) s JOIN document_tasks t ON t.id='task_insight_' || s.key
      AND t.document_id='insight:' || s.key`;
    // An older client, or a background worker which has not run, can leave
    // a live projection of a trashed insight in the other DB.
    seeds.push(`SELECT 'anki_cards', c.rowid, c.id ${tasks} JOIN anki_cards c ON c.task_id=t.id
      WHERE s.value=1 AND c.id='ac_insight_' || s.key AND c.source_type='inspiration' AND c.source_id=s.key`);
    // A user deleting only the generated card can leave a task containing
    // an outdated copy of the rule. Any independent card retains its task.
    seeds.push(`SELECT 'document_tasks', t.rowid, t.id ${tasks}
      WHERE NOT EXISTS (SELECT 1 FROM anki_cards c WHERE c.task_id=t.id AND
        (s.value=0 OR c.id<>'ac_insight_' || s.key OR c.source_type IS NOT 'inspiration' OR c.source_id IS NOT s.key))`);
  }
  for (const { table_name: table, columns, pkColumns } of tables) {
    const identifiers = pkColumns.map(col => 'c.' + quoteIdentifier(col));
    const key = identifiers.length === 1 ? identifiers[0] : `json_array(${identifiers.join(',')})`;
    const relation = quoteIdentifier(table);
    const select = `SELECT '${table}', c.rowid, ${key} FROM ${relation} c`;
    if (columns.has('deleted_at')) seeds.push(`${select} WHERE c.deleted_at IS NOT NULL`);
    if (table === 'chat_v2_sessions') {
      // chat_v2_soft_delete_session changes persist_status only. Exclude
      // the session and its message tree from seeding or supplementing a
      // library, without suppressing ordinary incremental trash/restore.
      if (columns.has('persist_status')) seeds.push(`${select} WHERE c.persist_status='deleted'`);
      seeds.push(`${select} WHERE ${hiddenDraft(db)}`);
    }
    if (table === 'insight_jobs' && byName.has('insights')
      && ['payload_json', 'job_type', 'dedupe_key'].every(field => columns.has(field))) {
      descendants.push(`${select} JOIN excluded x ON x.table_name='insights'
        AND x.record_id=CASE WHEN json_valid(c.payload_json) THEN json_extract(c.payload_json,'$.insight_id') END
        WHERE (c.job_type='srs_projection' AND c.dedupe_key='srs:' || x.record_id)
           OR (c.job_type='merge_proposal' AND c.dedupe_key='merge:' || x.record_id)`);
    }
    const links = new Map<number, ForeignKey[]>();
    for (const link of db.all<ForeignKey>(`PRAGMA foreign_key_list(${relation})`)) {
      const fields = links.get(link.id) ?? [];
      fields.push(link); links.set(link.id, fields);
    }
    // Historical FSRS databases store the card → state → review links
    // without SQLite FK declarations. Follow the same links as alias remapping.
    for (const [from, parent, to] of matchLogicalRelations(table)) {
      if (!columns.has(from) || !byName.get(parent)?.columns.has(to)) continue;
      const id = -1 - links.size;
      links.set(id, [{ id, table: parent, from, to }]);
    }
    for (const fields of links.values()) {
      const parent = byName.get(fields[0]!.table);
      if (!parent) continue;
      const match = fields.map((fk, index) =>
        `p.${quoteIdentifier(fk.to ?? parent.pkColumns[index]!)} = c.${quoteIdentifier(fk.from)}`).join(' AND ');
      descendants.push(`${select} JOIN ${quoteIdentifier(parent.table_name)} p ON ${match}
        JOIN excluded x ON x.local_id = p.rowid AND x.table_name = '${parent.table_name}'`);
    }
  }
  const blocked = new Set<string>();
  if (byName.has('blobs')) {
    for (const hash of trashOnlyBlobHashes(db)) blocked.add(logicalSyncRecordKey('blobs', hash));
  }
  // Reverse the usual parent → child check for VFS bodies. A trashed
  // note's own learning relation is excluded too, and cannot keep the body
  // alive. Any *other* live reference still retains it.
  const candidates: string[] = [];
  if (byName.get('resources')?.database === 'vfs') {
    for (const table of tables) {
      if (VFS_RESOURCE_OWNERS.has(table.table_name) && table.columns.has('resource_id') && table.columns.has('deleted_at')) {
        // Older soft deletes may only mark the parent insight, not its
        // revision. Use the same transitive scope as the records themselves.
        candidates.push(`SELECT c.resource_id FROM ${quoteIdentifier(table.table_name)} c
          JOIN excluded x ON x.table_name='${table.table_name}' AND x.local_id=c.rowid
          WHERE c.resource_id IS NOT NULL`);
      }
    }
    if (hasMindmapVersions(db)) candidates.push(versionBodies);
  }
  if (!seeds.length && !candidates.length) return blocked;
  if (!seeds.length) seeds.push("SELECT '',0,'' WHERE 0");
  const sql = `WITH RECURSIVE excluded(table_name, local_id, record_id) AS (
    ${[...seeds, ...descendants].join('\n UNION ')}
  ) SELECT table_name, record_id FROM excluded` + (candidates.length
    ? ` UNION ALL SELECT 'resources', resource_id FROM (${unreferencedBodies(tables, candidates, true)})` : '');
  for (const row of db.iterate<{ table_name: string; record_id: unknown }>(sql, params)) {
    const pk = byName.get(row.table_name)!.pkColumns;
    blocked.add(logicalSyncRecordKey(row.table_name, snapshotRecordId(row.table_name, pk, row.record_id)));
  }
  return blocked;
}

/** Older databases may predate FK enforcement. In particular a question
 * group and material can both exist but belong to different exams. Do not
 * seed a new root with records which a migrated peer cannot apply. */
export function brokenSnapshotReference(
  db: SqlExecutor, tables: SnapshotTables, inactive: ReadonlySet<string>,
): string | null {
  if (tables.some(t => t.table_name === 'insight_revisions')) {
    for (const [table, head, owner] of [
      ['insights', 'current_revision_id', 'id'], ['insight_evidence', 'revision_id', 'insight_id'],
    ] as const) {
      if (!tables.some(t => t.table_name === table && t.columns.has(head))) continue;
      const sql = `SELECT c.id, c.${head} AS head, c.${owner} AS owner, r.insight_id AS parent
        FROM ${table} c LEFT JOIN insight_revisions r ON r.id = c.${head} WHERE c.${head} IS NOT NULL`;
      for (const row of db.iterate<{ id: string; head: string; owner: string; parent: string | null }>(sql)) {
        if (!inactive.has(logicalSyncRecordKey(table, row.id))
            && (row.owner !== row.parent || inactive.has(logicalSyncRecordKey('insight_revisions', row.head)))) return table;
      }
    }
  }
  for (const { table_name: table, pkColumns } of tables) {
    const relation = quoteIdentifier(table);
    for (const { rowid } of db.iterate<{ rowid: number | bigint | null }>(`PRAGMA foreign_key_check(${relation})`)) {
      if (rowid === null) return table;
      const pk = pkColumns.map(quoteIdentifier);
      const key = pk.length === 1 ? pk[0] : `json_array(${pk.join(',')})`;
      const id = db.pluck(`SELECT ${key} FROM ${relation} WHERE rowid = ?1`, [rowid]);
      if (id == null || !inactive.has(logicalSyncRecordKey(table, snapshotRecordId(table, pkColumns, id)))) return table;
    }
  }
  return null;
}

/** Only the unchanged V20260709 installation record is shared by all peers.
 * Its identifier alone cannot distinguish a user-renamed or configured deck. */
export function hasInstallationDeck(db: SqlExecutor): boolean {
  if (!tableExists(db, 'anki_decks')) return false;
  const row = db.get<Record<string, unknown>>("SELECT * FROM anki_decks WHERE id = 'deck_default'");
  // Old sync clients rewrote updated_at and the scheduler can stamp a
  // memory_state_version without changing the user's deck settings.
  return row?.name === 'Default' && row.description === 'Default flashcard deck for FSRS reviews'
    && typeof row.config_json === 'string'
    && recordsSemanticallyEqualForSync({ config_json: row.config_json }, { config_json: '{"desired_retention":0.9}' })
    && row.deleted_at === null && row.created_at === '2026-07-09T00:00:00Z'
    && row.device_id === null && Number(row.local_version) === 0;
}

export function localOnlyPendingRows(db: SqlExecutor, name: CoordinatedDatabaseName) {
  if (name === 'vfs' && hasMindmapVersions(db)) {
    // Ordinary sync includes Trash, but not resources referenced exclusively
    // by BackupOnly version rows. Never filter an existing deletion event.
    const historyOnly = unreferencedBodies(snapshotTables(db, name), [versionBodies], false);
    const rows = db.all<{ id: string }>(`SELECT CAST(id AS TEXT) AS id FROM __change_log
      WHERE table_name='resources' AND sync_version=0 AND operation IN ('INSERT','UPDATE')
        AND record_id IN (${historyOnly})`);
    return { table: 'resources', ids: new Set(rows.map(row => row.id)) };
  }
  if (name === 'mistakes' && hasInstallationDeck(db)) {
    // A pending UPDATE may be an intentional reset of a customized deck.
    const seed = db.pluck<string>(`SELECT CAST(id AS TEXT) FROM __change_log
      WHERE table_name = 'anki_decks' AND record_id = 'deck_default'
        AND operation = 'INSERT' AND sync_version = 0 ORDER BY id LIMIT 1`);
    if (seed != null) return { table: 'anki_decks', ids: new Set([seed]) };
  }
  if (name === 'chat_v2' && tableExists(db, 'chat_v2_sessions')) {
    const rows = db.all<{ id: string }>(`SELECT CAST(l.id AS TEXT) AS id FROM __change_log l
      JOIN chat_v2_sessions c ON c.id = l.record_id
      WHERE l.table_name = 'chat_v2_sessions' AND l.sync_version = 0
        AND l.operation IN ('INSERT','UPDATE') AND ${hiddenDraft(db)}`);
    return { table: 'chat_v2_sessions', ids: new Set(rows.map(row => row.id)) };
  }
  return null;
}

/** The installation migration creates deck_default, including an INSERT log.
 * It is not evidence of user data or authorization to seed a cloud library. */
export function hasActiveSnapshotData(db: SqlExecutor, name: CoordinatedDatabaseName, insightSources: string | null = null): boolean {
  const tables = snapshotTables(db, name);
  const candidates = new Map<string, string>();
  for (const table of tables) {
    const conditions: string[] = [];
    if (table.columns.has('deleted_at')) conditions.push('deleted_at IS NULL');
    if (table.table_name === 'anki_decks' && hasInstallationDeck(db)) conditions.push("id != 'deck_default'");
    const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
    const relation = quoteIdentifier(table.table_name);
    if (db.get(`SELECT 1 FROM ${relation}${where} LIMIT 1`)) candidates.set(table.table_name, where);
  }
  if (!candidates.size) return false;
  // Status is polled even when no upload is planned. Tombstones can only hide
  // a candidate through its ancestors. Skip unrelated Trash trees entirely.
  // Iterating a Set visits newly added parents and terminates on cycles.
  const needed = new Set(candidates.keys());
  for (const table of needed) {
    const parents = db.all<ForeignKey>(`PRAGMA foreign_key_list(${quoteIdentifier(table)})`).map(row => row.table);
    for (const [, parent] of matchLogicalRelations(table)) parents.push(parent);
    if (name === 'vfs' && table === 'resources') parents.push(...VFS_RESOURCE_OWNERS);
    if (name === 'vfs' && table === 'blobs') parents.push('files');
    if (name === 'vfs' && table === 'insight_jobs') parents.push('insights');
    if (name === 'mistakes' && table === 'document_tasks' && insightSources) parents.push('anki_cards');
    if (!parents.length && table !== 'chat_v2_sessions' && candidates.has(table)) return true;
    for (const parent of parents) needed.add(parent);
  }
  const inactive = snapshotExclusions(db, tables.filter(table => needed.has(table.table_name)), insightSources);
  if (!inactive.size) return true;
  for (const table of tables) {
    const where = candidates.get(table.table_name);
    if (where === undefined) continue;
    const relation = quoteIdentifier(table.table_name);
    const pk = table.pkColumns.map(quoteIdentifier);
    const key = pk.length === 1 ? pk[0] : `json_array(${pk.join(',')})`;
    for (const row of db.iterate<{ id: unknown }>(`SELECT ${key} AS id FROM ${relation}${where}`)) {
      const id = snapshotRecordId(table.table_name, table.pkColumns, row.id);
      if (!inactive.has(logicalSyncRecordKey(table.table_name, id))) return true;
    }
  }
  return false;
}
