import { rustTrim } from '../../../platform/util/index.ts';
import type { DatabaseHandle, SqlExecutor, SqlParam } from '../../../platform/storage/api.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { serializeSyncChange } from '../src/change-payload.ts';
import { mergeField, fieldMergeColumnsForTable } from '../src/field-merge.ts';
import { ClockDriftSuspectedError, SyncError } from '../src/errors.ts';
import { syncClassificationRegistry } from '../src/classification.ts';
import { MAX_DRIFT_MS } from '../src/hlc.ts';
import { isJsonFloat, isJsonObject, parseJsonLossless, stringifyJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import { compareLwwTimestamps, lwwDevicePair, lwwTimestampMillis, timestampValueToLwwString } from '../src/lww.ts';
import { recomputeTodoCompletedPomodorosIfRelevant } from './pomodoro-counts.ts';
import { snapshotRecordWithData } from './history.ts';
import { newBatchId, REASON_POLICY_OVERRIDE } from '../src/history.ts';
import { canonicalizeSyncValueForCompare, getRecordData, normalizeSqliteSecondDeleteTimestamp, recordsSemanticallyEqualForSync, SYNC_FIELD_DELTAS_KEY } from './record-data.ts';
import { saveConflictRecord, ensureConflictTable, resolveOne } from './conflict-resolver.ts';
import {
  buildPrimaryKeyPredicate,
  columnDeclaredType,
  ensureTableAllowedAndExists,
  getTableColumns,
  isLocalDerivedSyncColumn,
  InvalidCompositeRecordIdError,
  jsonValueToAliasKey,
  jsonValueToSqlParam,
  parseRecordKeyValues,
  pluckSafe,
  primaryKeyColumns,
  quoteIdentifier,
  resolveLegacyCompositeUpsertId,
  rowToJson,
  selectWithTypes,
  tableColumnNames,
  tableExists,
  tableHasColumn,
} from './sqlite-values.ts';
import {
  type ApplyChangeFailure,
  type ApplyChangesResult,
  type ApplyContext,
  type NoteHistoryHooks,
  beginApplySavepoint,
  databaseError,
  emptyApplyChangesResult,
  getDefaultNoteHistory,
  keyOf,
  message,
  releaseApplySavepoint,
  rollbackAndReleaseApplySavepoint,
  setDefaultNoteHistory,
  suppressEchoChangeLog,
} from './apply-shared.ts';
import { applySingleChange, compareStrings, registryBusinessUniqueColumns, uniqueIndexColumnGroups, upsertBlockedByDeleteVersion } from './apply-record.ts';
import { changeLogMaxId, userTablesWithColumn } from './apply-refcounts.ts';
import { sourceDeviceForQuarantine, sourceSeqForQuarantine } from './apply-quarantine.ts';
import { latestConflictSideData, markConflictResolved } from './conflicts.ts';
import { scopedResourceHash } from './resource-hash.ts';

export type IdAliasMap = Map<string, string>;

function aliasKey(tableName: string, recordId: string): string {
  return `${tableName}\u001f${recordId}`;
}

function hasLocalResourceIdentity(db: SqlExecutor, tableName: string, recordId: string): boolean {
  if (tableName !== 'resources' || !tableExists(db, 'resources')) return false;
  if (db.pluck('SELECT EXISTS(SELECT 1 FROM resources WHERE id = ?1)', [recordId])) return true;
  return userTablesWithColumn(db, 'resource_id').some(table => table !== 'resources' && db.pluck(
    `SELECT EXISTS(SELECT 1 FROM ${quoteIdentifier(table)} WHERE resource_id = ?1)`, [recordId],
  ));
}

/** `resolve_persisted_id_alias`（id_alias.rs:45）：只读解析，循环降级为原始 id。 */
export function resolvePersistedIdAlias(
  db: SqlExecutor,
  tableName: string,
  recordId: string,
): string {
  if (!tableExists(db, '__sync_id_aliases')) return recordId;
  const seen = new Set<string>();
  let current = recordId;
  for (;;) {
    if (seen.has(current)) return recordId;
    seen.add(current);
    let next;
    try {
      next = db.pluck<string | null>(
        'SELECT canonical_id FROM __sync_id_aliases WHERE table_name = ?1 AND remote_id = ?2',
        [tableName, current],
      );
    } catch (error) {
      databaseError(`读取 ID 别名失败: ${message(error)}`);
    }
    if (next === null || next === undefined || hasLocalResourceIdentity(db, tableName, current)) return current;
    current = String(next);
  }
}

export function ensureIdAliasTable(db: SqlExecutor): void {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS __sync_id_aliases (
          table_name TEXT NOT NULL,
          remote_id TEXT NOT NULL,
          canonical_id TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          PRIMARY KEY (table_name, remote_id)
      );
      CREATE INDEX IF NOT EXISTS idx__sync_id_aliases_canonical
          ON __sync_id_aliases(table_name, canonical_id);
    `);
  } catch (error) {
    databaseError(`创建 __sync_id_aliases 失败: ${message(error)}`);
  }
}

/** `resolve_alias_with_lookup`：沿别名链解析并拒绝循环。 */
export function resolveAlias(aliases: IdAliasMap, tableName: string, recordId: string): string {
  const visited = new Set<string>();
  let current = recordId;
  for (;;) {
    if (visited.has(current)) {
      databaseError(`ID 别名形成循环: ${tableName}.${recordId}`);
    }
    visited.add(current);
    const next = aliases.get(aliasKey(tableName, current));
    if (next === undefined || next === current) return current;
    current = next;
  }
}

function insertAlias(
  aliases: IdAliasMap,
  tableName: string,
  remoteId: string,
  canonicalId: string,
): boolean {
  if (remoteId === canonicalId) return false;
  const canonicalResolved = resolveAlias(aliases, tableName, canonicalId);
  if (canonicalResolved === remoteId) {
    // 拒绝写入会形成循环的别名。
    return false;
  }
  const key = aliasKey(tableName, remoteId);
  const existing = aliases.get(key);
  if (existing !== undefined) {
    if (existing === canonicalResolved) return false;
    databaseError(`ID 别名冲突: ${tableName}.${remoteId} -> ${existing} / ${canonicalResolved}`);
  }
  aliases.set(key, canonicalResolved);
  return true;
}

function loadIdAliases(db: SqlExecutor, retireResourceAlias: (remoteId: string, canonicalId: string) => boolean): IdAliasMap {
  ensureIdAliasTable(db);
  let rows;
  try {
    rows = db.all<{ table_name: string; remote_id: string; canonical_id: string }>(
      'SELECT table_name, remote_id, canonical_id FROM __sync_id_aliases',
    );
  } catch (error) {
    databaseError(`读取 __sync_id_aliases 失败: ${message(error)}`);
  }
  const aliases: IdAliasMap = new Map();
  for (const row of rows) {
    if (hasLocalResourceIdentity(db, row.table_name, row.remote_id)
      || (row.table_name === 'resources' && retireResourceAlias(row.remote_id, row.canonical_id))) {
      db.run('DELETE FROM __sync_id_aliases WHERE table_name = ?1 AND remote_id = ?2', [row.table_name, row.remote_id]);
    } else {
      insertAlias(aliases, row.table_name, row.remote_id, row.canonical_id);
    }
  }
  return aliases;
}

export function persistIdAliases(db: SqlExecutor, aliases: IdAliasMap): void {
  ensureIdAliasTable(db);
  for (const [key, canonicalId] of aliases) {
    const separator = key.indexOf('\u001f');
    const tableName = key.slice(0, separator);
    const remoteId = key.slice(separator + 1);
    writeIdAlias(db, tableName, remoteId, canonicalId);
  }
}

export function persistIdAlias(db: SqlExecutor, tableName: string, remoteId: string, canonicalId: string): void {
  ensureIdAliasTable(db);
  writeIdAlias(db, tableName, remoteId, canonicalId);
}

function writeIdAlias(db: SqlExecutor, tableName: string, remoteId: string, canonicalId: string): void {
  if (hasLocalResourceIdentity(db, tableName, remoteId)) return;
  try {
    db.run(
      `INSERT INTO __sync_id_aliases (table_name, remote_id, canonical_id)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(table_name, remote_id) DO UPDATE SET canonical_id = excluded.canonical_id`,
      [tableName, remoteId, canonicalId],
    );
  } catch (error) {
    databaseError(`写入 ID 别名失败: ${message(error)}`);
  }
}

interface ForeignKeyColumn {
  parentTable: string;
  childColumn: string;
  parentColumn: string;
}

export function foreignKeyColumns(db: SqlExecutor, tableName: string): ForeignKeyColumn[] {
  ensureTableAllowedAndExists(db, tableName);
  const tableIdent = quoteIdentifier(tableName);
  let rows;
  try {
    rows = db.all<{ table: string; from: string; to: string }>(
      `PRAGMA foreign_key_list(${tableIdent})`,
    );
  } catch (error) {
    databaseError(`查询外键失败: ${message(error)}`);
  }
  const columns: ForeignKeyColumn[] = rows.map(row => ({
    parentTable: String(row.table),
    childColumn: String(row.from),
    parentColumn: String(row.to),
  }));

  const logicalRelations: ReadonlyArray<readonly [string, string, string, string]> = matchLogicalRelations(tableName);
  const childColumns = tableColumnNames(db, tableName);
  for (const [childColumn, parentTable, parentColumn] of logicalRelations) {
    if (!childColumns.includes(childColumn)
      || columns.some(fk => fk.childColumn === childColumn && fk.parentTable === parentTable && fk.parentColumn === parentColumn)) {
      continue;
    }
    try {
      ensureTableAllowedAndExists(db, parentTable);
    } catch {
      continue;
    }
    columns.push({ childColumn, parentTable, parentColumn });
  }
  return columns;
}

export function matchLogicalRelations(tableName: string): ReadonlyArray<readonly [string, string, string, string]> {
  if (tableName === 'fsrs_card_states') {
    return [
      ['anki_card_id', 'anki_cards', 'id', ''],
      ['deck_id', 'anki_decks', 'id', ''],
    ];
  }
  if (tableName === 'fsrs_review_logs') {
    return [
      ['card_state_id', 'fsrs_card_states', 'id', ''],
      ['anki_card_id', 'anki_cards', 'id', ''],
    ];
  }
  return [];
}

function businessUniqueKeyGroups(
  db: SqlExecutor,
  tableName: string,
): string[][] {
  const registered = registryBusinessUniqueColumns({ databaseName: null }, tableName);
  if (registered.length === 0) return [];
  const registeredSet = new Set(registered);
  const groups = uniqueIndexColumnGroups(db, tableName)
    .filter(group => group.every(column => registeredSet.has(column)))
    .map(group => [...group]);
  groups.sort((left, right) => compareStrings(left.join(','), right.join(',')));
  return groups.filter((group, index) => index === 0 || group.join(',') !== groups[index - 1]!.join(','));
}

function findCanonicalIdByBusinessKey(
  db: SqlExecutor,
  tableName: string,
  idColumn: string,
  obj: { [key: string]: DbJson },
): string | null {
  const keyGroups = businessUniqueKeyGroups(db, tableName);
  if (keyGroups.length === 0) return null;
  const tableIdent = quoteIdentifier(tableName);
  const idIdent = quoteIdentifier(idColumn);
  for (const group of keyGroups) {
    const whereParts: string[] = [];
    const values: SqlParam[] = [];
    let complete = true;
    for (const column of group) {
      const value = obj[column];
      if (value === undefined || value === null) {
        complete = false;
        break;
      }
      const sqlValue = jsonValueToSqlParam(value);
      if (sqlValue === undefined) {
        complete = false;
        break;
      }
      whereParts.push(`${quoteIdentifier(column)} = ?`);
      values.push(sqlValue);
    }
    if (!complete || values.length !== group.length) continue;
    const sql = `SELECT ${idIdent} FROM ${tableIdent} WHERE ${whereParts.join(' AND ')} LIMIT 1`;
    let row;
    try {
      row = db.get(sql, values);
    } catch (error) {
      databaseError(`查询业务键 canonical id 失败: ${message(error)}`);
    }
    if (row !== undefined) {
      const alias = jsonValueToAliasKey(row[idColumn] as DbJson);
      if (alias !== null) return alias;
    }
  }
  return null;
}

function businessKeyFingerprints(
  db: SqlExecutor,
  tableName: string,
  obj: { [key: string]: DbJson },
): string[] {
  const keyGroups = businessUniqueKeyGroups(db, tableName);
  const fingerprints: string[] = [];
  for (const group of keyGroups) {
    const parts: string[] = [];
    let complete = true;
    for (const column of group) {
      const value = obj[column];
      if (value === undefined || value === null) {
        complete = false;
        break;
      }
      const keyValue = jsonValueToAliasKey(value);
      if (keyValue === null) {
        complete = false;
        break;
      }
      parts.push(`${column}=${keyValue}`);
    }
    if (complete && parts.length > 0) fingerprints.push(parts.join('\u001f'));
  }
  return fingerprints;
}

function remapIdsInJsonValue(value: DbJson, keys: readonly string[], aliases: IdAliasMap): boolean {
  if (Array.isArray(value)) {
    let changed = false;
    for (const item of value) changed = remapIdsInJsonValue(item, keys, aliases) || changed;
    return changed;
  }
  if (!isJsonObject(value)) return false;
  let changed = false;
  for (const [key, child] of Object.entries(value)) {
    if (keys.includes(key) && typeof child === 'string' && rustTrim(child) !== '') {
      const canonical = resolveAlias(aliases, 'files', child);
      if (canonical !== child) {
        value[key] = canonical;
        changed = true;
      }
    }
    changed = remapIdsInJsonValue(child, keys, aliases) || changed;
  }
  return changed;
}

export function remapJsonEmbeddedIds(
  aliases: IdAliasMap,
  obj: { [key: string]: DbJson },
  column: string,
  keys: readonly string[],
): void {
  const raw = obj[column];
  if (typeof raw !== 'string') return;
  let parsed: DbJson;
  try {
    parsed = parseJsonLossless(raw);
  } catch {
    return;
  }
  if (!remapIdsInJsonValue(parsed, keys, aliases)) return;
  obj[column] = stringifyJsonLossless(parsed);
}

/** A review snapshot repeats the state/card identifiers used to validate undo.
 * The released serde decoder accepts both named fields and positional arrays. */
function remapReviewSnapshot(obj: { [key: string]: DbJson }, aliases: IdAliasMap): void {
  if (!aliases.size || typeof obj.state_before_json !== 'string') return;
  let snapshot: DbJson;
  try { snapshot = parseJsonLossless(obj.state_before_json); }
  catch { return; } // Leave unreadable snapshots for the review service to diagnose.
  if (!Array.isArray(snapshot) && !isJsonObject(snapshot)) return;
  const fields = [
    ['cardStateId', 1, 'fsrs_card_states'],
    ['ankiCardId', 2, 'anki_cards'],
    ['deckId', 3, 'anki_decks'],
  ] as const;
  let changed = false;
  for (const [key, index, parent] of fields) {
    const original = Array.isArray(snapshot) ? snapshot[index] : snapshot[key];
    if (typeof original !== 'string') continue;
    const canonical = resolveAlias(aliases, parent, original);
    if (canonical === original) continue;
    if (Array.isArray(snapshot)) snapshot[index] = canonical;
    else snapshot[key] = canonical;
    changed = true;
  }
  if (changed) obj.state_before_json = stringifyJsonLossless(snapshot);
}

export function remapForeignKeysInObject(
  db: SqlExecutor,
  tableName: string,
  obj: { [key: string]: DbJson },
  aliases: IdAliasMap,
): void {
  for (const fk of foreignKeyColumns(db, tableName)) {
    let parentPk: string[];
    try {
      parentPk = primaryKeyColumns(db, fk.parentTable);
    } catch {
      continue;
    }
    if (parentPk.length !== 1 || parentPk[0] !== fk.parentColumn) continue;
    const current = obj[fk.childColumn];
    if (current === undefined) continue;
    const key = jsonValueToAliasKey(current);
    if (key === null) continue;
    const canonical = resolveAlias(aliases, fk.parentTable, key);
    if (canonical !== key) obj[fk.childColumn] = canonical;
  }

  if (tableName === 'vfs_space_mounts' && isFilePlacement(obj)) {
    obj.item_id = resolveAlias(aliases, 'files', obj.item_id);
  }
  if (tableName === 'fsrs_review_logs') remapReviewSnapshot(obj, aliases);
  if (tableName === 'note_learning_relations') {
    const raw = obj.locator_json;
    if (typeof raw !== 'string') databaseError('Missing relation locator');
    let locator: { type?: string; id?: string } & { [key: string]: DbJson };
    try {
      locator = parseJsonLossless(raw) as typeof locator;
    } catch (error) {
      databaseError(message(error));
    }
    if (!isJsonObject(locator)) databaseError('Missing relation locator');
    if (locator.type !== 'card' && typeof obj.resource_id === 'string') {
      obj.resource_id = resolveAlias(aliases, 'resources', obj.resource_id);
    }
    if (locator.type === 'question' && typeof locator.id === 'string') {
      locator.id = resolveAlias(aliases, 'questions', locator.id);
      obj.locator_json = stringifyJsonLossless(locator);
    }
  }

  if (tableName === 'qbank_materials') {
    remapJsonEmbeddedIds(aliases, obj, 'images_json', ['id']);
  }
  if (tableName === 'qbank_sources') {
    remapJsonEmbeddedIds(aliases, obj, 'descriptor_json', ['file_id', 'vfs_file_id']);
  }
}

type FilePlacement = Record<string, DbJson> & { item_id: string; item_type: 'file' | 'image' | 'textbook' };

function isFilePlacement(data: DbJson | null): data is FilePlacement {
  return isJsonObject(data) && typeof data.item_id === 'string'
    && (data.item_type === 'file' || data.item_type === 'image' || data.item_type === 'textbook');
}

// The VFS allows one canonical folder_items per file. When two devices
// independently imported the same bytes, keep the second course reachable
// through the existing cross-folder mount. Retain the source link identity
// across moves and removals, without changing the file or its title.
function fileMount(db: SqlExecutor, change: EngineChange, data: FilePlacement, fileId: string): EngineChange {
  const folder = data.folder_id;
  if (typeof folder !== 'string' || !folder || !tableExists(db, 'vfs_space_mounts')) {
    databaseError('无法保留重复文件的目录位置，请在支持学习空间挂载的版本重试');
  }
  let root = folder;
  const seen = new Set<string>();
  const profiles = tableExists(db, 'vfs_study_space_profiles');
  let space: string | undefined;
  while (!seen.has(root)) {
    seen.add(root);
    const row = db.get<{ parent_id: string | null }>('SELECT parent_id FROM folders WHERE id=? AND deleted_at IS NULL', [root]);
    if (!row) databaseError('无法保留重复文件的目录位置，目标目录不存在');
    if (profiles) space = db.pluck<string>(
      'SELECT space_id FROM vfs_study_space_profiles WHERE root_folder_id=? AND deleted_at IS NULL ORDER BY space_id LIMIT 1', [root]);
    if (space || !row.parent_id) break;
    root = row.parent_id;
  }
  const mountId = 'mnt_sync_' + change.record_id;
  const stamp = (value: DbJson | undefined) => {
    const raw = timestampValueToLwwString(value);
    const ms = raw === null ? null : lwwTimestampMillis(raw);
    return ms === null ? change.changed_at : new Date(Number(ms)).toISOString();
  };
  return { ...change, table_name: 'vfs_space_mounts', record_id: mountId, data: {
    id: mountId, target_folder_id: folder, space_id: space ?? 'folder:' + root,
    item_type: data.item_type === 'textbook' ? 'file' : data.item_type, item_id: fileId,
    created_at: stamp(data.created_at), updated_at: stamp(data.updated_at ?? data.created_at),
    deleted_at: data.deleted_at ?? null,
  } };
}

// Alias keys alone are not scoped to a cloud directory. The matching cloud
// record's own resource identifies which of the aliases actually created it.
function fileConflictSource(db: SqlExecutor, localId: string, remote: DbJson): string | undefined {
  if (!isJsonObject(remote) || remote.deleted_at != null || remote.status !== 'active'
    || typeof remote.resource_id !== 'string' || typeof remote.sha256 !== 'string'
    || !/^[0-9a-f]{64}$/u.test(remote.sha256) || !tableExists(db, '__sync_id_aliases')
    || !tableHasColumn(db, 'resources', 'source_table')) return;
  return db.pluck<string>(
    `SELECT r.source_id FROM resources r
      JOIN __sync_id_aliases a ON a.table_name='files' AND a.remote_id=r.source_id
      JOIN files f ON f.id=a.canonical_id
     WHERE r.id=? AND r.source_table='files' AND f.id=? AND f.sha256=? AND f.deleted_at IS NULL
       AND f.status='active' AND NOT EXISTS (SELECT 1 FROM files WHERE id=r.source_id)`,
    [remote.resource_id, localId, remote.sha256]);
}

/** Older clients saved the remote folder row against a file id they had
 * already merged away. Only a confirmed conflict decision can identify its
 * source. Retire that broken local link without sending a delete to its owner. */
export function repairResolvedFilePlacement(
  db: SqlExecutor, localId: string, remote: DbJson, now: string,
): void {
  const source = fileConflictSource(db, localId, remote);
  if (!source || !tableExists(db, 'vfs_space_mounts')) return;
  const link = db.get<{ id: string; folder_id: string; item_id: string; item_type: string; created_at: number; updated_at: number | null }>(
    `SELECT i.id,i.folder_id,i.item_type,i.item_id,i.created_at,i.updated_at FROM folder_items i
      JOIN folders t ON t.id=i.folder_id AND t.deleted_at IS NULL
     WHERE i.item_id=? AND i.deleted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM vfs_space_mounts WHERE id='mnt_sync_'||i.id
                       OR (target_folder_id=i.folder_id AND item_id=? AND item_type=i.item_type))
       AND EXISTS (SELECT 1 FROM folder_items WHERE item_id=? AND deleted_at IS NULL AND folder_id<>i.folder_id)`,
    [source, localId, localId]);
  if (!link || !isFilePlacement(link)) return;
  const previous = changeLogMaxId(db);
  if (previous === null) return;
  const mount = fileMount(db, { database_name: 'vfs', table_name: 'folder_items', record_id: link.id,
    operation: 'Insert', changed_at: now, data: link }, link, localId);
  if (tableExists(db, '__sync_delete_versions') && db.pluck('SELECT 1 FROM __sync_delete_versions WHERE table_name=? AND record_id=?',
    [mount.table_name, mount.record_id])) return;
  if (!applySingleChange(db, mount, 'id', false, false, { deviceId: '' })) return;
  db.run('UPDATE folder_items SET deleted_at=? WHERE id=? AND deleted_at IS NULL', [now, link.id]);
  // Fail the transaction if the local migration would become an outgoing edit.
  db.run(`UPDATE __change_log SET sync_version=? WHERE id>? AND sync_version=0
           AND ((table_name='folder_items' AND record_id=?) OR (table_name='vfs_space_mounts' AND record_id=?))`,
    [Math.floor(Date.now() / 1000), previous, link.id, mount.record_id]);
}

/** A pending files conflict can suppress a new local file id without
 * suppressing its folder. A fresh device knows only the cloud file id.
 * Project only confirmed same-content references into the outgoing payload. */
export function projectFilePlacementsForUpload(db: SqlExecutor, changes: readonly EngineChange[]): readonly EngineChange[] {
  if (!tableExists(db, '__sync_id_aliases') || !tableExists(db, '__sync_conflicts')) return changes;
  const parents = new Set(changes.filter(c => c.table_name === 'files').map(c => c.record_id));
  return changes.map(change => {
    const data = change.data;
    if ((change.database_name ?? 'vfs') !== 'vfs' || change.operation === 'Delete'
      || (change.table_name !== 'folder_items' && change.table_name !== 'vfs_space_mounts')
      || !isFilePlacement(data) || data.deleted_at != null || parents.has(data.item_id)) return change;
    if (!db.pluck("SELECT 1 FROM __sync_id_aliases WHERE table_name='files' AND canonical_id=? LIMIT 1", [data.item_id])) return change;
    const cloud = latestConflictSideData(db, 'files', data.item_id, 'cloud');
    if (cloud === null) return change;
    const source = fileConflictSource(db, data.item_id, parseJsonLossless(cloud));
    if (!source) databaseError('文件版本存在未解决的冲突，请处理冲突后再同步目录位置');
    const sharedLink = change.table_name === 'folder_items'
      && db.pluck("SELECT 1 FROM __sync_id_aliases WHERE table_name='folder_items' AND canonical_id=? LIMIT 1", [change.record_id]);
    return change.table_name === 'folder_items' && !sharedLink ? fileMount(db, change, data, source)
      : { ...change, data: { ...data, item_id: source } };
  });
}

type ActiveFile = { [key: string]: DbJson; id: string; resource_id: string; sha256: string; blob_hash: string };

function fileVersion(change: EngineChange): change is EngineChange & { data: ActiveFile } {
  const data = change.data;
  return change.table_name === 'files' && change.operation !== 'Delete' && isJsonObject(data)
    && data.id === change.record_id && typeof data.resource_id === 'string' && typeof data.blob_hash === 'string'
    && /^[0-9a-f]{64}$/u.test(data.blob_hash)
    && (data.sha256 === data.blob_hash || data.sha256 === `${data.blob_hash}_copy_${data.id}`);
}

function fileState(data: { [key: string]: DbJson }) {
  if (data.deleted_at === null && data.status === 'active') return 'active';
  if (data.deleted_at != null && data.status === 'deleted') return 'trashed';
  return null;
}

function activeFile(change: EngineChange): change is EngineChange & { data: ActiveFile } {
  return fileVersion(change) && fileState(change.data) === 'active';
}

function studyData(file: { [key: string]: DbJson }, resourceMetadata: DbJson | undefined) {
  // PDF highlights belong to the resource, while bookmarks belong to files.
  const metadata = canonicalizeSyncValueForCompare(resourceMetadata ?? null, 'column');
  const extra = isJsonObject(metadata) ? metadata.extra : null;
  return {
    last_page: file.last_page ?? null,
    bookmarks_json: file.bookmarks_json ?? [],
    highlights: extra && isJsonObject(extra) && Array.isArray(extra.highlights) ? extra.highlights : [],
    tags_json: file.tags_json ?? [],
    is_favorite: file.is_favorite === true || Number(file.is_favorite) === 1,
  };
}

/** An existing two-owner alias can be separated using its two resources
 * and one additional placement. A third owner's placement would make that
 * ambiguous, including when it arrives during a pending deletion. */
function thirdFileOwner(db: SqlExecutor, primary: string, id: string): boolean {
  return primary !== id && tableExists(db, '__sync_id_aliases') && resolvePersistedIdAlias(db, 'files', id) === id
    && !!db.pluck(`SELECT 1 FROM __sync_id_aliases a
       JOIN resources x ON x.source_id=a.canonical_id AND x.source_table='files' AND x.deleted_at IS NULL
       JOIN resources y ON y.source_id=a.remote_id AND y.source_table='files' AND y.deleted_at IS NULL
       WHERE a.table_name='files' AND a.canonical_id=? AND a.remote_id<>a.canonical_id`, [primary]);
}

function fileShard(row: EngineChange, resource: string) {
  return JSON.stringify([resource, row.source_device_id, String(row.source_seq)]);
}

function hasStoredAlias(db: SqlExecutor, table: string, id: string) {
  // An unresolved alias to a missing row is not proof of an independent
  // original. A join against the canonical row would hide such entries.
  return tableExists(db, '__sync_id_aliases') && !!db.pluck(
    'SELECT 1 FROM __sync_id_aliases WHERE table_name=?1 AND (remote_id=?2 OR canonical_id=?2)', [table, id]);
}

function requireFileHistory(): never {
  throw new SyncError('[E_SYNC_FILE_HISTORY_REQUIRED] 无法核实同内容旧资料的文件和目录归属，尚未同步。请先在各设备分别创建完整备份。');
}

/** If a stale alias still has its original file but no destination, a
 * replacement could create an invisible second file. A purge could remove
 * the placement before its file fails in a later savepoint. Check affected
 * keys before the first write, allowing progress for the same live bytes. */
function checkMissingFileTargets(db: SqlExecutor, changes: readonly EngineChange[]) {
  if (!changes.some(row => ['files', 'resources', 'folder_items', 'vfs_space_mounts'].includes(row.table_name))
    || !tableExists(db, '__sync_id_aliases') || !tableHasColumn(db, 'files', 'resource_id')
    || !tableHasColumn(db, 'files', 'blob_hash')) return;
  const stale = db.all<{ id: string; resource_id: string; blob_hash: string }>(
    `SELECT f.id,f.resource_id,f.blob_hash FROM __sync_id_aliases a
       JOIN files f ON f.id=a.remote_id LEFT JOIN files dest ON dest.id=a.canonical_id
       WHERE a.table_name='files' AND dest.id IS NULL`);
  if (!stale.length) return;
  const files = new Map(stale.map(file => [file.id, file]));
  const resources = new Map(stale.map(file => [file.resource_id, file]));
  for (const row of changes) {
    if (row.table_name === 'files') {
      const file = files.get(row.record_id);
      if (file && (!activeFile(row) || row.data.resource_id !== file.resource_id
        || row.data.blob_hash !== file.blob_hash)) requireFileHistory();
    } else if (row.table_name === 'resources') {
      const file = resources.get(row.record_id);
      if (file && (row.operation === 'Delete' || !isJsonObject(row.data) || row.data.deleted_at != null
        || row.data.source_table !== 'files' || (row.data.source_id !== null && row.data.source_id !== file.id)
        || (row.data.hash !== file.blob_hash && row.data.hash !== scopedResourceHash(file.resource_id, file.blob_hash)))) {
        requireFileHistory();
      }
    } else if (row.table_name === 'folder_items' || row.table_name === 'vfs_space_mounts') {
      if (isFilePlacement(row.data) && files.has(row.data.item_id)) requireFileHistory();
      if (!tableExists(db, row.table_name)) continue;
      const item = db.pluck<string>(`SELECT item_id FROM ${quoteIdentifier(row.table_name)}
        WHERE id=? AND item_type IN ('file','image','textbook')`, [row.record_id]);
      if (item && files.has(item)) requireFileHistory();
    }
  }
}

/** A first download can contain both an old import with no source_id and
 * its publisher's later permanent purge. Keep this history on its own
 * file key. Apply every row, including the original deletes, normally.
 * Existing local keys, revised identities or a later restore disqualify it. */
function completePurgedImport(
  db: SqlExecutor, history: Map<string, EngineChange[]>, file: ActiveFile, link: EngineChange,
): boolean {
  const terminal = history.get(keyOf('files', file.id))?.find(row => row.operation === 'Delete');
  if (!terminal?.source_seq || !link.source_seq || !link.source_device_id || terminal.source_seq <= link.source_seq) return false;
  const tables = [['files', file.id], ['resources', file.resource_id], ['folder_items', link.record_id]] as const;
  for (const [table, id] of tables) {
    const rows = history.get(keyOf(table, id));
    if (!rows || !rows.some(r => r.operation === 'Delete') || !rows.some(r => r.source_seq === link.source_seq)) return false;
    if (!tableExists(db, table) || db.pluck(`SELECT 1 FROM ${quoteIdentifier(table)} WHERE id=?`, [id])
      || hasStoredAlias(db, table, id)) return false;
    for (const row of rows) {
      if (row.source_device_id !== link.source_device_id || !row.source_seq) return false;
      if (row.operation === 'Delete') {
        if (row.hard_delete !== true || row.source_seq !== terminal.source_seq) return false;
        continue;
      }
      const data = row.data;
      if (row.source_seq < link.source_seq || row.source_seq >= terminal.source_seq || !isJsonObject(data)
        || data.id !== row.record_id || data.deleted_at !== null) return false;
      if (table === 'files' && (!activeFile(row) || data.resource_id !== file.resource_id
        || data.blob_hash !== file.blob_hash || data.sha256 !== file.blob_hash)) return false;
      if (table === 'resources' && (data.source_id !== null || data.source_table !== 'files'
        || data.type !== 'file' || data.hash !== file.blob_hash)) return false;
      if (table === 'folder_items' && (!isFilePlacement(data) || data.item_id !== file.id)) return false;
    }
  }
  return true;
}

/** A complete import identifies a file and its primary placement, even
 * when two independent courses have identical reading state. Older
 * resources without source_id require the original publishing shard.
 * Never use inferred ownership for deletion or write back a missing id. */
function publishedFileOwners(db: SqlExecutor, changes: readonly EngineChange[], retired: Set<string>) {
  const resources = new Set(changes.filter(row => row.table_name === 'resources' && isJsonObject(row.data)
    && row.data.source_table === 'files' && row.data.type === 'file').map(row => row.record_id));
  if (!resources.size) return;
  const files = new Map<string, (EngineChange & { data: ActiveFile }) | null>();
  const fileShards = new Set<string>();
  const resourceShards = new Map<string, DbJson>();
  const placements = new Map<string, EngineChange | null>();
  const folders = new Map<string, boolean>();
  const checkedFolders = new Set<string>();
  const removed = new Set<string>();
  const removedLinks = new Set<string>();
  let history: Map<string, EngineChange[]> | undefined;
  for (const row of changes) {
    if (row.table_name === 'files' && !activeFile(row)) removed.add(row.record_id);
    if (row.table_name === 'folder_items' && row.operation === 'Delete') removedLinks.add(row.record_id);
    if (row.table_name === 'resources' && resources.has(row.record_id) && isJsonObject(row.data)
      && row.data.id === row.record_id && row.data.source_table === 'files' && row.data.type === 'file'
      && row.data.deleted_at === null && typeof row.data.hash === 'string') {
      resourceShards.set(fileShard(row, row.record_id), row.data.hash);
    }
    if (fileVersion(row) && resources.has(row.data.resource_id)) {
      fileShards.add(fileShard(row, row.data.resource_id));
      const prior = files.get(row.data.resource_id);
      files.set(row.data.resource_id, prior !== undefined && (prior?.record_id !== row.record_id
        || prior.data.blob_hash !== row.data.blob_hash) ? null : prior ?? row);
    }
    if (row.table_name === 'folder_items' && isFilePlacement(row.data)) {
      const prior = placements.get(row.data.item_id);
      placements.set(row.data.item_id, row.data.deleted_at != null || (prior !== undefined && prior?.record_id !== row.record_id)
        ? null : prior ?? row);
    }
    if (row.table_name === 'folders') {
      folders.set(row.record_id, folders.get(row.record_id) !== false && row.operation !== 'Delete'
        && isJsonObject(row.data) && row.data.id === row.record_id && row.data.deleted_at === null);
    }
  }
  return (row: EngineChange, hash: string) => {
    const file = files.get(row.record_id);
    if (!file || !isJsonObject(row.data)
      || (row.data.source_id !== null && row.data.source_id !== file.record_id)) return null;
    // Offline exports carry neither shard field. Only explicit source_id
    // references can prove ownership within that single imported package.
    const offline = row.data.source_id === file.record_id && row.source_device_id == null && row.source_seq == null;
    if (!offline && (!row.source_device_id || !row.source_seq)) return null;
    const raw = file.data.blob_hash;
    if (!fileShards.has(fileShard(row, row.record_id)) || (hash !== raw && hash !== scopedResourceHash(row.record_id, raw))) return null;
    const link = placements.get(file.record_id);
    // The original importing device does not download its own initial
    // placement. Use that device's verified local record for a later edit.
    if (link === undefined) {
      if (row.data.source_id !== null || removed.has(file.record_id)) return null;
      const local = storedPrimaryOwner(db, row.record_id, raw);
      return local && local.id === file.record_id && !removedLinks.has(local.placement)
        && (local.folder === null || folders.get(local.folder) !== false) ? local : null;
    }
    if (!link || !isFilePlacement(link.data)
      || (offline ? link.source_device_id != null || link.source_seq != null : !link.source_device_id || !link.source_seq)
      || link.data.id !== link.record_id || link.data.deleted_at !== null
      || (link.data.folder_id !== null && typeof link.data.folder_id !== 'string')) return null;
    // A subsequent reader's progress update carries file and resource only.
    // Require the complete original import in its own shard, plus the same
    // file and blob on each later dependency resend, regardless of ordering.
    const origin = fileShard(link, row.record_id);
    if (!fileShards.has(origin) || resourceShards.get(origin) !== raw) return null;
    const folder = link.data.folder_id;
    if (folder !== null && !checkedFolders.has(folder)) {
      const local = tableExists(db, 'folders') && db.get<{ deleted_at: string | null }>('SELECT deleted_at FROM folders WHERE id=?', [folder]);
      if (folders.get(folder) === false || (local ? local.deleted_at !== null : !folders.has(folder))) return null;
      // No writes occur during this projection. A whole course often
      // contains hundreds of files with the same immediate parent.
      checkedFolders.add(folder);
    }
    if (removed.has(file.record_id) || removedLinks.has(link.record_id)) {
      if (row.data.source_id === null && removed.has(file.record_id) && removedLinks.has(link.record_id)) {
        if (!history) {
          history = new Map<string, EngineChange[]>();
          for (const change of changes) {
            if (!['files', 'resources', 'folder_items'].includes(change.table_name)) continue;
            const key = keyOf(change.table_name, change.record_id);
            const entries = history.get(key) ?? [];
            entries.push(change);
            history.set(key, entries);
          }
        }
        if (completePurgedImport(db, history, file.data, link)) retired.add(file.record_id);
      }
      return null;
    }
    return { id: file.record_id, placement: link.record_id };
  };
}

function storedPrimaryOwner(db: SqlExecutor, resource: string, hash: string, kind: 'legacy' | 'legacy-copy' | 'declared' = 'legacy') {
  if (!tableExists(db, 'folder_items') || !tableExists(db, 'folders')
    || !tableHasColumn(db, 'resources', 'type') || !tableHasColumn(db, 'resources', 'hash')) return null;
  const rows = db.all<{ id: string; placement: string; folder: string | null; hash: string; source_id: string | null }>(
    `SELECT f.id,i.id AS placement,i.folder_id AS folder,r.hash,r.source_id FROM files f
    JOIN resources r ON r.id=f.resource_id AND r.source_table='files'
      AND r.type='file' AND r.deleted_at IS NULL
    JOIN folder_items i ON i.item_id=f.id AND i.item_type IN ('file','image','textbook') AND i.deleted_at IS NULL
    LEFT JOIN folders p ON p.id=i.folder_id
    WHERE f.resource_id=? AND f.blob_hash=? AND f.status='active' AND f.deleted_at IS NULL
      AND (f.sha256=f.blob_hash OR (?=1 AND f.sha256=f.blob_hash||'_copy_'||f.id))
      AND (i.folder_id IS NULL OR (p.id IS NOT NULL AND p.deleted_at IS NULL))
      AND NOT EXISTS (SELECT 1 FROM files other WHERE other.resource_id=f.resource_id AND other.id<>f.id)
    LIMIT 2`, [resource, hash, kind === 'legacy-copy' ? 1 : 0]);
  if (rows.length !== 1) return null;
  const file = rows[0]!;
  if (kind === 'declared' ? file.source_id !== file.id : file.source_id !== null) return null;
  if (file.hash !== hash && (kind === 'legacy' || file.hash !== scopedResourceHash(resource, hash))) return null;
  return hasStoredAlias(db, 'files', file.id) ? null : file;
}

/** VFS copies use a unique logical sha256 while sharing the original blob.
 * Two independently imported files may already have different annotations
 * before meeting for the first time. Keep both owners in that case. A
 * rename alone still follows the normal shared-file rules. */
function separateStudyFiles(
  db: SqlExecutor, changes: readonly EngineChange[], fileOwners?: Map<string, ActiveFile | null>,
): readonly EngineChange[] {
  const files = changes.filter(fileVersion);
  if (!files.length || !tableHasColumn(db, 'files', 'resource_id') || !tableHasColumn(db, 'files', 'deleted_at')
    || !tableHasColumn(db, 'resources', 'source_table') || !tableHasColumn(db, 'resources', 'source_id')
    || !tableHasColumn(db, 'resources', 'deleted_at')) return changes;
  type Owner = { source_id: string | null; metadata_json?: DbJson; legacy?: boolean; placement?: string };
  const owners = new Map<string, Owner | null>();
  const retired = new Set<string>();
  const published = publishedFileOwners(db, changes, retired);
  // Resource dependencies precede files on a fresh device. Keep the
  // publisher's file evidence only for this apply, never as a stored alias.
  if (fileOwners) for (const row of files) {
    if (!activeFile(row) || !row.source_device_id || !row.source_seq) continue;
    const key = fileShard(row, row.data.resource_id);
    const prior = fileOwners.get(key);
    fileOwners.set(key, prior === undefined || (prior?.id === row.data.id && prior.blob_hash === row.data.blob_hash)
      ? row.data : null);
  }
  const purged = new Set(changes.filter(row => row.table_name === 'files' && row.operation === 'Delete'
    && row.hard_delete === true).map(row => row.record_id));
  const purgedResources = new Set(files.filter(row => purged.has(row.record_id)).map(row => row.data.resource_id));
  for (const row of changes) {
    if (row.table_name !== 'resources') continue;
    // An original import can be in this batch or already stored under an
    // alias. Its purge must not erase the owner needed to distinguish a
    // third import before we apply the deletion.
    if (row.operation === 'Delete' && row.hard_delete === true && purged.size) {
      if (purgedResources.has(row.record_id)) continue;
      const source = db.pluck<string>("SELECT source_id FROM resources WHERE id=? AND source_table='files' AND deleted_at IS NULL",
        [row.record_id]);
      if (source && purged.has(source)) continue;
    }
    const data = row.data;
    let source: Owner | null = null;
    if (row.operation !== 'Delete' && isJsonObject(data) && data.id === row.record_id && data.source_table === 'files') {
      const owner = data.deleted_at === null && typeof data.hash === 'string' && data.type === 'file'
        ? published?.(row, data.hash) : null;
      if (typeof data.source_id === 'string' && data.deleted_at == null) {
        source = { source_id: data.source_id, metadata_json: data.metadata_json, placement: owner?.placement };
      }
      else if (data.source_id === null && data.type === 'file') {
        source = { source_id: owner?.id ?? null, metadata_json: data.metadata_json, legacy: true, placement: owner?.placement };
        if (fileOwners) {
          const key = fileShard(row, row.record_id);
          if (!owner || fileOwners.get(key)?.id !== owner.id) fileOwners.delete(key);
        }
      }
    }
    const prior = owners.get(row.record_id);
    if (prior !== undefined && prior?.source_id !== source?.source_id) {
      source = prior?.legacy || source?.legacy ? { source_id: null, legacy: true } : null;
    }
    owners.set(row.record_id, source);
  }
  const metadata = tableHasColumn(db, 'resources', 'metadata_json') ? 'metadata_json' : 'NULL';
  const owner = (resourceId: string, hash: string) => {
    if (!owners.has(resourceId)) {
      const record = db.get<Owner>(`SELECT source_id,${metadata} AS metadata_json FROM resources
         WHERE id=? AND source_table='files' AND deleted_at IS NULL`, [resourceId]) ?? null;
      if (record && tableHasColumn(db, 'resources', 'type') && tableHasColumn(db, 'resources', 'hash')) {
        const local = storedPrimaryOwner(db, resourceId, hash, record.source_id === null ? 'legacy' : 'declared');
        record.placement = local?.placement;
        if (record.source_id === null && db.pluck("SELECT 1 FROM resources WHERE id=? AND type='file'", [resourceId])) {
          record.legacy = true;
          record.source_id = local?.id ?? null;
        }
      }
      owners.set(resourceId, record);
    }
    return owners.get(resourceId);
  };
  const first = new Map<string, ActiveFile>();
  const projected = new Map<string, string>();
  const merged = tableExists(db, '__sync_id_aliases') && db.pluck("SELECT 1 FROM __sync_id_aliases WHERE table_name='files'");
  for (const row of files) {
    const { id, resource_id: resource, blob_hash: hash } = row.data;
    const copy = `${hash}_copy_${id}`;
    const state = fileState(row.data);
    if (retired.has(id)) {
      projected.set(copy, copy);
      continue;
    }
    const pair = merged ? storedFilePair(db, id) : null;
    // Pre-upgrade devices may retain either reader's resource under
    // the same visible file id. Compare the actual stored progress before
    // treating this as a routine replay of the visible id or resource.
    if (pair && state === 'active' && row.data.sha256 === hash) {
      if (pair.sha256 === hash && tableExists(db, '__change_log') && !purged.has(pair.remote_id) && !purged.has(pair.canonical_id)
        && !db.pluck("SELECT 1 FROM __change_log WHERE table_name='files' AND record_id IN (?,?) AND sync_version=0",
          [pair.remote_id, pair.canonical_id])) {
        const live = getRecordData(db, 'files', pair.canonical_id, 'id');
        if (isJsonObject(live) && fileState(live) === 'active' && live.blob_hash === hash && typeof live.resource_id === 'string') {
          const prior = db.get<Owner>(`SELECT source_id,${metadata} AS metadata_json FROM resources WHERE id=?`, [live.resource_id]);
          const current = owner(resource, hash);
          if (!recordsSemanticallyEqualForSync(studyData(live, prior?.metadata_json), studyData(row.data, current?.metadata_json))) {
            const sources = mergedFileOwners(db, pair);
            if (sources.length !== 2 || !sources.some(s => s.source_id === id && s.id === resource)
              || !sources.some(s => s.source_id !== id) || !sources.some(s => s.id === live.resource_id)) {
              requireFileHistory();
            }
            projected.set(copy, copy);
            continue;
          }
        }
      }
    }
    // A shared title may already have a real placement alias. Convert the
    // target into its own file before moving it to Trash.
    if (state === 'trashed' && tableExists(db, '__sync_id_aliases') && db.pluck(
      `SELECT 1 FROM __sync_id_aliases a JOIN files f ON f.id=a.canonical_id
       WHERE a.table_name='files' AND (a.remote_id=?1 OR a.canonical_id=?1) AND f.sha256=?2 AND f.deleted_at IS NULL`,
      [id, hash])) {
      projected.set(copy, copy);
      continue;
    }
    // Devices can encounter the two files in opposite orders. Keep this
    // device's existing storage key on every replay, including trash updates.
    const stored = db.pluck<string>('SELECT sha256 FROM files WHERE id=? AND resource_id=?', [id, resource]);
    if (stored === copy || stored === hash) {
      if (stored !== row.data.sha256) projected.set(copy, stored);
      continue;
    }
    if (!state || row.data.sha256 !== hash || projected.has(copy)) continue;
    // The SHA constraint includes files in Trash. They must not be
    // resurrected by a new import or take an active import down with them.
    const primary = db.pluck<string>('SELECT id FROM files WHERE sha256=?', [hash]);
    const other = primary ? getRecordData(db, 'files', primary, 'id') : first.get(hash);
    if (!other) {
      // A later reader may have used a copy key for this same original.
      // Replaying its update must not vacate our raw key on the first pull.
      first.set(hash, row.data);
      projected.set(copy, hash);
      continue;
    }
    if (!isJsonObject(other) || !fileState(other) || other.blob_hash !== hash
      || typeof other.resource_id !== 'string' || other.resource_id === resource) continue;
    const current = owner(resource, hash);
    const prior = owner(other.resource_id, hash);
    if ((current?.legacy && !current.source_id) || (prior?.legacy && !prior.source_id)) {
      // A pending deletion must remain visible and actionable. Its guard
      // also checks the proposed aliases before the first write.
      const pair = primary && tableExists(db, '__sync_id_aliases') && storedFilePair(db, primary);
      if (pair && (purged.has(pair.remote_id) || purged.has(pair.canonical_id)
        || (tableExists(db, '__sync_conflicts') && db.pluck(`SELECT 1 FROM __sync_conflicts WHERE table_name='files'
          AND side='local' AND resolved_at IS NULL AND record_id IN (?,?)
          AND json_type(CASE WHEN json_valid(data_json) THEN data_json END, '$.__sync_file_purge')='object'`,
        [pair.remote_id, pair.canonical_id])))) continue;
      requireFileHistory();
    }
    if (current?.source_id === id && prior?.source_id && prior.source_id !== id
      && (prior.source_id === other.id || resolvePersistedIdAlias(db, 'files', prior.source_id) === other.id)
      && (state === 'trashed' || fileState(other) === 'trashed' || purged.has(id) || purged.has(prior.source_id)
        || (!pair && current.placement && prior.placement && current.placement !== prior.placement)
        || (primary && thirdFileOwner(db, primary, id))
        || !recordsSemanticallyEqualForSync(studyData(other, prior.metadata_json), studyData(row.data, current.metadata_json)))) {
      projected.set(copy, copy);
    }
  }
  if (!projected.size) return changes;
  return changes.map(row => {
    if (!fileVersion(row)) return row;
    const data: ActiveFile = row.data;
    const sha256 = projected.get(`${data.blob_hash}_copy_${row.record_id}`);
    return sha256 && sha256 !== data.sha256 ? { ...row, data: { ...data, sha256 } } : row;
  });
}

/** A peer can first see A(X), B(X) and A(Y) together. Using A's superseded
 * X to create a permanent A/B alias makes the update to Y overwrite B too.
 * Only elide a colliding historical body with a full successor from the same
 * writer and file. Deletes, concurrent writers and unordered versions retain
 * normal conflict handling. */
export function independentFileRevisions(db: SqlExecutor, changes: readonly EngineChange[]): readonly EngineChange[] {
  const latest = new Map<string, (EngineChange & { data: ActiveFile }) | null>();
  let repeated = false;
  for (const row of changes) {
    if (row.table_name !== 'files') continue;
    const last = latest.get(row.record_id);
    if (last) repeated = true;
    if (last === null || !activeFile(row) || !row.source_device_id || !row.source_seq
      || (last && (last.source_device_id !== row.source_device_id || last.data.resource_id !== row.data.resource_id
        || last.source_seq! >= row.source_seq))) {
      latest.set(row.record_id, null);
    } else latest.set(row.record_id, row);
  }
  if (!repeated || !tableExists(db, 'files')) return changes;
  const activeHashes = new Set<string>();
  for (const row of latest.values()) if (row) activeHashes.add(row.data.sha256);
  return changes.filter(row => {
    if (!activeFile(row)) return true;
    const current = latest.get(row.record_id);
    if (!current || current.data.sha256 === row.data.sha256) return true;
    return !activeHashes.has(row.data.sha256)
      && !db.pluck('SELECT 1 FROM files WHERE sha256=? AND id<>? AND deleted_at IS NULL', [row.data.sha256, row.record_id]);
  });
}

function storedFilePair(db: SqlExecutor, id: string) {
  return db.get<{ remote_id: string; canonical_id: string; sha256: string }>(
    `SELECT a.remote_id,a.canonical_id,f.sha256 FROM __sync_id_aliases a JOIN files f ON f.id=a.canonical_id
       WHERE a.table_name='files' AND (a.remote_id=?1 OR a.canonical_id=?1)`, [id]);
}

function mergedFileOwners(db: SqlExecutor, pair: { remote_id: string; canonical_id: string }) {
  return db.all<{ id: string; source_id: string }>(
    "SELECT id,source_id FROM resources WHERE source_table='files' AND source_id IN (?,?) AND deleted_at IS NULL",
    [pair.canonical_id, pair.remote_id]);
}

function fileAliasLinks(db: SqlExecutor, canonical: string) {
  return db.all<{ id: string; folder_id: string | null; item_type: string; created_at: string | number; updated_at: string | number | null; mount: string | null }>(
    `SELECT substr(m.id,10) AS id,m.target_folder_id AS folder_id,m.item_type,m.created_at,m.updated_at,m.id AS mount
       FROM vfs_space_mounts m WHERE m.item_id=?1 AND substr(m.id,1,9)='mnt_sync_' AND m.deleted_at IS NULL
     UNION ALL
     SELECT a.remote_id,i.folder_id,i.item_type,i.created_at,i.updated_at,NULL FROM folder_items i
       JOIN __sync_id_aliases a ON a.table_name='folder_items' AND a.canonical_id=i.id
       WHERE i.item_id=?1 AND i.deleted_at IS NULL`, [canonical]);
}

// Automatic and manual quarantine retries apply one row at a time. Recover
// the pending dependency from the original device and shard, without
// treating an unrelated move or an explicit user mount as a file purge.
function heldFilePurgeChild(db: SqlExecutor, change: EngineChange): boolean {
  if (change.operation !== 'Delete' || (change.table_name !== 'folder_items' && change.table_name !== 'resources')
    || !tableExists(db, '__sync_quarantine')) return false;
  const held = db.all<{ record_id: string; remote_id: string; canonical_id: string }>(
    `SELECT q.record_id,a.remote_id,a.canonical_id FROM __sync_quarantine q
       JOIN __sync_id_aliases a ON a.table_name='files' AND q.record_id IN (a.remote_id,a.canonical_id)
       WHERE q.source_device_id=? AND q.source_seq=? AND q.table_name='files' AND q.operation='DELETE'`,
    [sourceDeviceForQuarantine(change), sourceSeqForQuarantine(change)]);
  if (!held.length) return false;
  if (change.table_name === 'resources') {
    const owner = db.get<{ source_id: string | null }>("SELECT source_id FROM resources WHERE id=? AND source_table='files'", [change.record_id]);
    return !!owner && (owner.source_id === null || held.some(row => row.record_id === owner.source_id));
  }
  return held.some(row => row.record_id === row.remote_id
    ? fileAliasLinks(db, row.canonical_id).some(link => link.id === change.record_id)
    : !!db.pluck('SELECT 1 FROM folder_items WHERE id=? AND item_id=? AND deleted_at IS NULL', [change.record_id, row.canonical_id]));
}

/** A file purge and its placement and resource deletes arrive as distinct
 * records. A previously merged pair needs both links intact until the file
 * decision succeeds. Never move deletes for ordinary files or real mounts. */
function filePurgeParents(db: SqlExecutor, changes: readonly EngineChange[], aliases: IdAliasMap) {
  // A null parent is a same-batch alias without a proven, persisted owner.
  // Keep that delete for review in its original dependency slot.
  const parents = new Map<EngineChange, EngineChange | null>();
  if (!aliases.size || !changes.some(row => row.table_name === 'files' && row.operation === 'Delete')
    || !tableHasColumn(db, 'files', 'sha256')) return parents;
  const merged = new Set<string>();
  const prefix = aliasKey('files', '');
  for (const [alias, target] of aliases) {
    if (alias.startsWith(prefix)) merged.add(alias.slice(prefix.length)).add(target);
  }
  if (!merged.size) return parents;
  const unknown = new Map<string, EngineChange[]>();
  const children = new Map<string, EngineChange[]>();
  const key = (row: EngineChange, table: string, id: string) => JSON.stringify([row.source_device_id, table, id]);
  for (const row of changes) {
    if (row.operation !== 'Delete' || (row.table_name !== 'folder_items' && row.table_name !== 'resources')) continue;
    const id = key(row, row.table_name, row.record_id);
    const entries = children.get(id) ?? [];
    entries.push(row);
    children.set(id, entries);
  }
  for (const file of changes) {
    if (file.table_name !== 'files' || file.operation !== 'Delete' || !merged.has(file.record_id)) continue;
    const pair = storedFilePair(db, file.record_id);
    if (!pair) {
      parents.set(file, null);
      const pending = unknown.get(file.record_id) ?? [];
      pending.push(file);
      unknown.set(file.record_id, pending);
      continue;
    }
    const items = pair.remote_id === file.record_id ? fileAliasLinks(db, pair.canonical_id)
      : db.all<{ id: string }>('SELECT id FROM folder_items WHERE item_id=? AND deleted_at IS NULL', [pair.canonical_id]);
    for (const item of items) {
      for (const child of children.get(key(file, 'folder_items', item.id)) ?? []) parents.set(child, file);
    }
    for (const resource of db.all<{ id: string }>("SELECT id FROM resources WHERE source_table='files' AND source_id=?", [file.record_id])) {
      for (const child of children.get(key(file, 'resources', resource.id)) ?? []) parents.set(child, file);
    }
  }
  if (unknown.size) for (const row of changes) {
    const data = row.data;
    if (row.operation === 'Delete' || !isJsonObject(data)) continue;
    const link = row.table_name === 'folder_items' && isFilePlacement(data);
    if (!link && (row.table_name !== 'files' || typeof data.resource_id !== 'string')) continue;
    const owner = link ? data.item_id : row.record_id;
    const id = link ? row.record_id : data.resource_id;
    if (typeof owner !== 'string' || typeof id !== 'string') continue;
    for (const file of unknown.get(owner) ?? []) {
      for (const child of children.get(key(file, link ? 'folder_items' : 'resources', id)) ?? []) parents.set(child, null);
    }
  }
  return parents;
}

/** Two independent files previously shared one SHA and one local file row.
 * A replacement, a different reading state or a deletion may require
 * separating them. Only split in the accepted row's savepoint. */
export function prepareIndependentFileSplit(
  db: SqlExecutor, change: EngineChange, aliases: IdAliasMap, parent?: EngineChange | null,
  pendingPurgeAction?: 'defer' | 'resolve',
) {
  if (!aliases.size) return;
  const cannotSplit = () => databaseError('同一附件的两个版本已分开，但无法确认原文件和目录的归属。已保留原件，请检查同步隔离区。');
  if (parent === null || (parent && storedFilePair(db, parent.record_id)) || heldFilePurgeChild(db, change)) return cannotSplit();
  if (change.table_name !== 'files' || !tableExists(db, '__sync_id_aliases')) return;
  const incoming = fileVersion(change) && fileState(change.data) ? change.data : null;
  const purge = change.operation === 'Delete';
  if (!purge && !incoming) return;
  const pair = storedFilePair(db, change.record_id);
  if (!pair || pair.sha256 === incoming?.sha256) return;
  if (purge && change.hard_delete !== true) return cannotSplit();
  const { remote_id: alias, canonical_id: canonical } = pair;
  const pending = !!db.pluck("SELECT 1 FROM __change_log WHERE table_name='files' AND record_id IN (?,?) AND sync_version=0", [canonical, alias]);
  const local = getRecordData(db, 'files', canonical, 'id');
  if (!isJsonObject(local) || local.status !== 'active' || local.deleted_at != null
    || typeof local.sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(local.sha256) || local.sha256 !== local.blob_hash
    || db.pluck('SELECT 1 FROM files WHERE id=?', [alias])
    || db.pluck("SELECT 1 FROM __sync_id_aliases WHERE table_name='files' AND canonical_id=? AND remote_id<>?", [canonical, alias])
    || (pending && (!purge || !pendingPurgeAction))
    || (tableExists(db, '__sync_delete_versions') && db.pluck(
      "SELECT 1 FROM __sync_delete_versions WHERE table_name='files' AND record_id=?", [alias]))) return cannotSplit();
  const retained = change.record_id === alias ? canonical : alias;
  const owners = mergedFileOwners(db, pair);
  const resource = owners.find(row => row.source_id === retained)?.id;
  const target = owners.find(row => row.source_id === change.record_id)?.id;
  if (owners.length !== 2 || !resource || !target || (incoming && target !== incoming.resource_id)
    || !owners.some(row => row.id === local.resource_id)) return cannotSplit();
  // Preserve the original title and other metadata if the previous collision
  // retained a snapshot. Otherwise keep the visible metadata of the shared row.
  let data = local;
  let collision: number | bigint | undefined;
  if (pendingPurgeAction !== 'resolve' && tableExists(db, '__sync_conflicts')) {
    for (const row of db.all<{ id: number | bigint; side: string; data_json: string }>(
      "SELECT id,side,data_json FROM __sync_conflicts WHERE table_name='files' AND record_id=? AND resolved_at IS NULL LIMIT 2", [canonical],
    )) {
      const prior = parseJsonLossless(row.data_json);
      // A rename conflict on this same resource can have identical bytes.
      // Only one cloud snapshot of the other owner identifies the collision.
      if (collision !== undefined || row.side !== 'cloud' || !isJsonObject(prior) || prior.id !== canonical
        || prior.status !== 'active' || prior.deleted_at != null || prior.sha256 !== local.sha256
        || prior.blob_hash !== local.sha256 || prior.resource_id === local.resource_id
        || !owners.some(owner => owner.id === prior.resource_id)) return cannotSplit();
      if (prior.resource_id === resource) data = prior;
      collision = row.id;
    }
  }
  const links = fileAliasLinks(db, canonical);
  const link = links[0];
  if (links.length !== 1 || !link || !link.id || !['file','image','textbook'].includes(link.item_type)
    || (link.folder_id !== null && !db.pluck('SELECT 1 FROM folders WHERE id=? AND deleted_at IS NULL', [link.folder_id]))
    || db.pluck('SELECT 1 FROM folder_items WHERE id=? OR (item_id=? AND deleted_at IS NULL)', [link.id, alias])
    || db.pluck("SELECT 1 FROM __change_log WHERE record_id IN (?,?) AND table_name IN ('folder_items','vfs_space_mounts') AND sync_version=0", [link.id, link.mount])
    || (tableExists(db, '__sync_delete_versions') && db.pluck(
      "SELECT 1 FROM __sync_delete_versions WHERE table_name='folder_items' AND record_id=?", [link.id]))) return cannotSplit();
  const split = new Map(aliases);
  split.delete(aliasKey('files', alias));
  split.delete(aliasKey('folder_items', link.id));
  let separated = false;
  return {
    aliases: split,
    pendingPurge: pending ? { alias, canonical, local, target, resource, link } : undefined,
    finish(retainedFile?: Record<string, DbJson>) {
      if (pending && (pendingPurgeAction !== 'resolve' || !retainedFile)) return cannotSplit();
      const version = changeLogMaxId(db);
      if (version === null) return cannotSplit();
      if (retainedFile || retained === alias || local.resource_id !== resource) {
        const file: EngineChange = { ...change, hard_delete: false, record_id: retained, operation: retained === alias ? 'Insert' : 'Update',
          data: { ...(retainedFile ?? data), id: retained, resource_id: resource } };
        if (!applySingleChange(db, file, 'id', true, false, { deviceId: '' })) return cannotSplit();
      }
      if (!purge || retained === alias) {
        const millis = (value: string | number) => typeof value === 'number' ? value : lwwTimestampMillis(value);
        const placement: EngineChange = { ...change, hard_delete: false, table_name: 'folder_items', record_id: link.id, operation: 'Insert',
          data: { id: link.id, folder_id: link.folder_id, item_type: link.item_type, item_id: alias,
            created_at: millis(link.created_at), updated_at: link.updated_at == null ? null : millis(link.updated_at), deleted_at: null } };
        if (!applySingleChange(db, placement, 'id', false, false, { deviceId: '' })) return cannotSplit();
      }
      if (link.mount) db.run('UPDATE vfs_space_mounts SET deleted_at=? WHERE id=? AND deleted_at IS NULL', [change.changed_at, link.mount]);
      db.run("DELETE FROM __sync_id_aliases WHERE (table_name='files' AND remote_id=?) OR (table_name='folder_items' AND remote_id=?)", [alias, link.id]);
      if (collision !== undefined) markConflictResolved(db, collision, 'files', canonical, change.changed_at, 'keep_both');
      db.run(`UPDATE __change_log SET sync_version=? WHERE id>? AND sync_version=0 AND
        ((table_name='files' AND record_id=?) OR (table_name='folder_items' AND record_id=?)
          OR (table_name='vfs_space_mounts' AND record_id=?))`,
        [Math.floor(Date.now() / 1000), version, retained, link.id, link.mount]);
      separated = true;
    },
    // The next change must still see the old mapping if FK validation fails.
    afterRelease() {
      if (!separated) return;
      aliases.delete(aliasKey('files', alias));
      aliases.delete(aliasKey('folder_items', link.id));
    },
  };
}

export function projectDownloadFiles(db: SqlExecutor, changes: readonly EngineChange[]) {
  return separateStudyFiles(db, independentFileRevisions(db, changes));
}

export function prepareDownloadAliases(db: SqlExecutor, changes: readonly EngineChange[]) {
  checkMissingFileTargets(db, changes);
  const fileOwners = new Map<string, ActiveFile | null>();
  const revisions = separateStudyFiles(db, independentFileRevisions(db, changes), fileOwners);
  const releasing = new Set<string>();
  const shadowed = new Set<EngineChange>();
  const aliases = buildDownloadIdAliases(db, revisions, { releasing, shadowed });
  // The DB may already have A(X) while the same download contains B(X)
  // and A(Y). Update A before inserting B to free the unique SHA slot.
  const priority = (row: EngineChange) => Number(row.table_name === 'files' && releasing.has(row.record_id));
  const visible = shadowed.size ? revisions.filter(row => !shadowed.has(row)) : revisions;
  const candidates = releasing.size ? [...visible].sort((a, b) => priority(b) - priority(a)) : visible;
  return { aliases, candidates, fileOwners, purgeParents: filePurgeParents(db, candidates, aliases), resetPredecessors: shadowed };
}

export function buildDownloadIdAliases(
  db: SqlExecutor, changes: readonly EngineChange[],
  batch?: { releasing: Set<string>; shadowed: Set<EngineChange> },
): IdAliasMap {
  const incomingResourceDefinitions = new Set<string>();
  const incomingTouchedResources = new Set<string>();
  const incomingOwners = new Map<string, EngineChange[]>();
  const incomingPlacements = new Map<string, string>();
  const replacingFiles = new Map<string, string | null>();
  const placementKey = (item: FilePlacement, fileId: string) => JSON.stringify([item.folder_id, item.item_type, fileId]);
  for (const change of changes) {
    if (change.table_name === 'files') {
      replacingFiles.set(change.record_id, !replacingFiles.has(change.record_id) && activeFile(change)
        && change.source_device_id && change.source_seq ? change.data.sha256 : null);
    }
    if (change.table_name === 'resources') incomingTouchedResources.add(change.record_id);
    if (change.operation === 'Delete') continue;
    if (change.table_name === 'folder_items' && isFilePlacement(change.data) && change.data.deleted_at == null) {
      incomingPlacements.set(placementKey(change.data, change.data.item_id), change.record_id);
    }
    if (change.table_name === 'resources') incomingResourceDefinitions.add(change.record_id);
    if (isJsonObject(change.data) && typeof change.data.resource_id === 'string') {
      const owners = incomingOwners.get(change.data.resource_id) ?? [];
      owners.push(change);
      incomingOwners.set(change.data.resource_id, owners);
    }
  }
  const resourceOwnerTables = incomingResourceDefinitions.size > 0
    ? userTablesWithColumn(db, 'resource_id').filter(table => table !== 'resources') : [];
  const hasIndependentOwner = (localId: string, incomingId: string): boolean => {
    const switching = incomingOwners.get(incomingId) ?? [];
    return resourceOwnerTables.some(table => {
      const ident = quoteIdentifier(table);
      if (!db.pluck(`SELECT EXISTS(SELECT 1 FROM ${ident} WHERE resource_id=?1)`, [localId])) return false;
      const ownerChanges = switching.filter(change => change.table_name === table);
      if (!ownerChanges.length) return true;
      const pk = primaryKeyColumns(db, table);
      if (!pk.length) return true;
      const ownerKeys = new Set<string>();
      for (const change of ownerChanges) {
        const id = resolveLegacyCompositeUpsertId(table, change.record_id, change.data);
        try { ownerKeys.add(JSON.stringify(parseRecordKeyValues(table, id, pk))); }
        catch (error) {
          if (!(error instanceof InvalidCompositeRecordIdError)) throw error;
        }
      }
      return db.all(`SELECT ${pk.map(quoteIdentifier).join(',')} FROM ${ident} WHERE resource_id=?1`, [localId])
        .some(owner => !ownerKeys.has(JSON.stringify(pk.map(column => String(owner[column])))));
    });
  };
  const aliases = loadIdAliases(db, (remoteId, canonicalId) => incomingResourceDefinitions.has(remoteId) && (
    incomingTouchedResources.has(canonicalId) || incomingOwners.has(canonicalId)
    // Without an incoming owner switching to the remote ID, a local reference
    // to the canonical ID may be the result of this very alias.
    || (incomingOwners.has(remoteId) && hasIndependentOwner(canonicalId, remoteId))
  ));
  // Resetting progress physically frees (question_id, client_request_id).
  // A later submission can reuse the request number without being a retry
  // of the removed attempt. Retain aliases within each side of the reset,
  // including those used by the original mastery events.
  const resetAnswers = new Map<string, { scope: string; removed: bigint | null }>();
  const resetGroups = new Map<string, string[]>();
  const resetStates = new Set<string>();
  for (const row of changes) {
    if (row.table_name === 'fsrs_card_states' && row.operation === 'Delete' && row.hard_delete === true) {
      resetStates.add(resolveAlias(aliases, row.table_name, row.record_id));
    }
    if (row.table_name === 'answer_submissions' && row.operation === 'Delete' && row.hard_delete === true) {
      const id = resolveAlias(aliases, row.table_name, row.record_id);
      // One reset of a known retry publishes a DELETE for every alias
      // from the same change-log row. Separate resets have distinct log
      // rows, even if uploaded together. Legacy unnumbered purges stand alone.
      const scope = row.source_device_id && row.source_seq && row.source_seq > 0 && row.change_log_id && row.change_log_id > 0
        ? JSON.stringify([row.source_device_id, String(row.source_seq), String(row.change_log_id)])
        : JSON.stringify([id]);
      const group = resetGroups.get(scope);
      if (group) group.push(id);
      else resetGroups.set(scope, [id]);
      resetAnswers.set(id, { scope, removed: lwwTimestampMillis(normalizeSqliteSecondDeleteTimestamp(row.changed_at)) });
    }
  }
  // The publisher can reset a local retry before it ever uploads that
  // submission. In that case the shared DELETE is the only link between
  // its mastery event and the answer known to the other devices.
  for (const group of resetGroups.values()) {
    if (group.length < 2) continue;
    const ids = [...new Set(group.map(id => resolveAlias(aliases, 'answer_submissions', id)))];
    if (ids.length < 2) continue;
    const live = tableExists(db, 'answer_submissions')
      ? ids.filter(id => db.pluck('SELECT 1 FROM answer_submissions WHERE id=?1', [id])) : [];
    if (live.length > 1) continue;
    const previous = !live.length && tableExists(db, 'mastery_events')
      ? ids.find(id => db.pluck('SELECT 1 FROM mastery_events WHERE id=?1', ['me_qbank_' + id])) : undefined;
    const canonical = live[0] ?? previous ?? ids[0]!;
    for (const id of ids) insertAlias(aliases, 'answer_submissions', id, canonical);
  }
  for (;;) {
    const before = aliases.size;
    const batchBusinessKeys = new Map<string, string>();
    for (const change of changes) {
      if (change.operation === 'Delete' || change.data === null || !isJsonObject(change.data)) continue;
      // The same queue key can recur after completion, even in one download.
      // Resolve it against the active index as each version is applied below.
      if (change.table_name === 'insight_jobs') continue;
      try {
        ensureTableAllowedAndExists(db, change.table_name);
      } catch {
        continue;
      }
      if (hasLocalResourceIdentity(db, change.table_name, change.record_id)) continue;
      const idColumn = change.table_name === 'note_document_revisions' ? 'version_id' : 'id';
      const obj: { [key: string]: DbJson } = { ...change.data };
      remapForeignKeysInObject(db, change.table_name, obj, aliases);
      if (change.table_name === 'folder_items' && isFilePlacement(obj)) {
        const fileId = resolveAlias(aliases, 'files', obj.item_id);
        if (fileId !== obj.item_id) {
          // A duplicate imported in the very same folder has a single
          // logical location. A hidden extra mount would survive a later move.
          const same = db.pluck<string>(
            'SELECT id FROM folder_items WHERE item_id=? AND item_type=? AND folder_id IS ? AND deleted_at IS NULL',
            [fileId, obj.item_type, typeof obj.folder_id === 'string' ? obj.folder_id : null],
          ) ?? incomingPlacements.get(placementKey(obj, fileId));
          if (same && obj.deleted_at == null) insertAlias(aliases, 'folder_items', change.record_id, same);
          continue;
        }
      }

      let scope = change.database_name ?? '';
      const remoteId = resolveAlias(aliases, change.table_name, change.record_id);
      let canonical = findCanonicalIdByBusinessKey(db, change.table_name, idColumn, obj);
      if (change.table_name === 'fsrs_card_states' && resetStates.size) {
        // A reset reuses the card, never the state. Keep each retired state
        // and its ratings distinct from the next scheduling history.
        if (resetStates.has(remoteId)) scope += '\u001f' + remoteId;
        if (canonical !== null && canonical !== remoteId
            && (resetStates.has(remoteId) || resetStates.has(canonical))) canonical = null;
      }
      if (change.table_name === 'answer_submissions' && resetAnswers.size) {
        const reset = resetAnswers.get(remoteId);
        if (reset) {
          scope += '\u001f' + reset.scope;
          // A purged predecessor does not need to occupy the UNIQUE slot
          // again. Preserve later corrections for the regular conflict path.
          if (canonical !== remoteId && change.data.id === change.record_id) {
            const at = timestampValueToLwwString(change.data.updated_at ?? change.data.submitted_at);
            const modified = at && lwwTimestampMillis(at);
            if (typeof modified === 'bigint' && reset.removed !== null && modified <= reset.removed) batch?.shadowed.add(change);
          }
        }
        if (canonical && resetAnswers.get(canonical)?.scope !== reset?.scope) canonical = null;
      }
      if (batch && canonical && canonical !== change.record_id && activeFile(change)) {
        const replacement = replacingFiles.get(canonical);
        if (replacement && replacement !== change.data.sha256) {
          batch.releasing.add(canonical);
          canonical = null;
        }
      }
      if (change.table_name === 'resources') {
        // A hash is a storage constraint. Explicit resource identities and
        // owners in this batch take precedence over deduplication.
        if (canonical !== null && canonical !== remoteId && !incomingTouchedResources.has(canonical)
          && !incomingOwners.has(canonical)
          && !hasIndependentOwner(canonical, change.record_id)) {
          insertAlias(aliases, change.table_name, remoteId, canonical);
          insertAlias(aliases, change.table_name, change.record_id, canonical);
        }
        continue;
      }
      const fingerprints = businessKeyFingerprints(db, change.table_name, obj);
      if (canonical !== null) {
        insertAlias(aliases, change.table_name, remoteId, canonical);
        insertAlias(aliases, change.table_name, change.record_id, canonical);
        for (const fingerprint of fingerprints) {
          batchBusinessKeys.set(`${scope}\u001f${change.table_name}\u001f${fingerprint}`, canonical);
        }
        continue;
      }

      let matched: string | null = null;
      for (const fingerprint of fingerprints) {
        const existing = batchBusinessKeys.get(`${scope}\u001f${change.table_name}\u001f${fingerprint}`);
        if (existing !== undefined) {
          matched = resolveAlias(aliases, change.table_name, existing);
          break;
        }
      }
      if (matched !== null) {
        insertAlias(aliases, change.table_name, remoteId, matched);
        insertAlias(aliases, change.table_name, change.record_id, matched);
        for (const fingerprint of fingerprints) {
          batchBusinessKeys.set(`${scope}\u001f${change.table_name}\u001f${fingerprint}`, matched);
        }
      } else {
        for (const fingerprint of fingerprints) {
          batchBusinessKeys.set(`${scope}\u001f${change.table_name}\u001f${fingerprint}`, remoteId);
        }
      }
    }
    if (aliases.size === before) break;
  }
  return aliases;
}

/** When an unclaimed local enqueue meets an identical published job, the
 * worker must later report completion under the public id. Otherwise peers
 * would see a new completed job and leave the original job queued. */
export function reconcileQueuedInsightJob(
  db: SqlExecutor, aliases: IdAliasMap, original: EngineChange, remapped: EngineChange, pending: boolean,
): boolean {
  const job = remapped.data;
  const localId = remapped.record_id;
  const publicId = original.record_id;
  if (original.table_name !== 'insight_jobs' || original.operation !== 'Insert' || localId === publicId
      || !isJsonObject(original.data) || original.data.id !== publicId || !isJsonObject(job)
      || job.status !== 'queued' || job.deleted_at != null || job.lease_owner != null || job.leased_at != null
      || job.attempt !== 0 || job.next_attempt_at != null || job.last_error != null
      || typeof job.created_at !== 'string' || typeof job.updated_at !== 'string'
      || typeof job.dedupe_key !== 'string' || !job.dedupe_key) return false;
  const local = getRecordData(db, 'insight_jobs', localId, 'id');
  if (!isJsonObject(local)) return false;
  // Compare both field sets, including any newer payload or retry fields.
  for (const key of new Set([...Object.keys(local), ...Object.keys(job)])) {
    if (key !== 'created_at' && key !== 'updated_at' && local[key] !== job[key]) return false;
  }
  // Two independently published ids already have a public history. The
  // normal persisted alias suffices for later claims/completions in that case.
  if (!pending) return true;
  const pair = [localId, publicId];
  const log = db.all(`SELECT record_id, operation, sync_version FROM __change_log
    WHERE table_name='insight_jobs' AND record_id IN (?1,?2) LIMIT 2`, pair);
  if (log.length !== 1 || log[0]!.record_id !== localId || log[0]!.operation !== 'INSERT' || log[0]!.sync_version !== 0) return false;
  const key = aliasKey('insight_jobs', publicId);
  if (aliases.get(key) !== localId || [...aliases].some(([other, id]) => id === localId && key !== other)) return false;
  if ((tableExists(db, '__sync_id_aliases') && db.get(`SELECT 1 FROM __sync_id_aliases
       WHERE table_name='insight_jobs' AND (remote_id IN (?1,?2) OR canonical_id IN (?1,?2))`, pair))
      || (tableExists(db, '__sync_unknown_fields')
        && db.get("SELECT 1 FROM __sync_unknown_fields WHERE table_name='insight_jobs' AND record_id IN (?1,?2)", pair))
      || (tableExists(db, '__sync_delete_versions')
        && db.get("SELECT 1 FROM __sync_delete_versions WHERE table_name='insight_jobs' AND record_id IN (?1,?2)", pair))
      || db.get("SELECT 1 FROM __sync_conflicts WHERE table_name='insight_jobs' AND record_id IN (?1,?2)", pair)
      || db.get("SELECT 1 FROM __sync_quarantine WHERE table_name='insight_jobs' AND record_id IN (?1,?2)", pair)) return false;
  // claimDue marks running and increments attempt before returning a job id
  // to the worker. The check and re-key share the download write transaction.
  const updated = db.run(`UPDATE insight_jobs SET id=?2,created_at=?3,updated_at=?4
    WHERE id=?1 AND status='queued' AND attempt=0 AND lease_owner IS NULL AND leased_at IS NULL`,
    [localId, publicId, job.created_at, job.updated_at]);
  if (!updated.changes) return false;
  // A crash between applying the download and partitioning the upload must
  // not leave a pending INSERT for an id which no longer exists.
  db.run(`UPDATE __change_log SET sync_version=?3
    WHERE table_name='insight_jobs' AND record_id IN (?1,?2) AND sync_version=0`, [localId, publicId, Math.floor(Date.now() / 1000)]);
  aliases.delete(key);
  return true;
}

/** A peer may have seen the two independent files in reverse order. A
 * dependency resend then carries the alternate resources.hash chosen by
 * apply-record. The other original may already have been purged. Only the
 * exact raw/scoped hash pair for this file, blob and unchanged payload is
 * interchangeable. */
function matchLocalFileResourceHash(db: SqlExecutor, change: EngineChange, data: { [key: string]: DbJson }, incoming?: ActiveFile): void {
  const id = change.record_id;
  const legacy = data.source_id === null && data.type === 'file';
  if (data.id !== id || data.source_table !== 'files' || (!legacy && typeof data.source_id !== 'string')
    || data.deleted_at !== null || data.updated_at == null || typeof data.hash !== 'string'
    || !Object.hasOwn(data, 'data') || !Object.hasOwn(data, 'metadata_json')) return;
  const live = getRecordData(db, 'resources', id, 'id');
  if (!isJsonObject(live) || typeof live.hash !== 'string' || data.hash === live.hash
    || live.id !== id || live.source_table !== 'files' || live.source_id !== data.source_id || live.deleted_at !== null
    || data.metadata_json !== live.metadata_json || data.data !== live.data
    || !recordsSemanticallyEqualForSync(live, { ...data, hash: live.hash })
    || !recordsSemanticallyEqualForSync(data, { ...live, hash: data.hash })
    || !['resource_id','blob_hash','sha256','status','deleted_at'].every(name => tableHasColumn(db, 'files', name))) return;
  if (data.updated_at !== live.updated_at) {
    // An upload can lift the import clock. A subsequent page turn sends
    // the unchanged dependency with its original (older) timestamp. Only
    // trust a snapshot beside this exact file in the same writer's shard.
    if (change.operation !== 'Insert' || change.change_log_id != null
      || !incoming || incoming.id !== data.source_id || incoming.resource_id !== id
      || (incoming.blob_hash !== data.hash && incoming.blob_hash !== live.hash)
      || typeof data.created_at !== 'number' || data.created_at !== live.created_at
      || typeof data.updated_at !== 'number' || typeof live.updated_at !== 'number'
      || data.updated_at < data.created_at || data.updated_at >= live.updated_at) return;
  }
  if (incoming && incoming.resource_id === id && (legacy || data.source_id === incoming.id)) {
    const raw = incoming.blob_hash;
    const pair = tableExists(db, '__sync_id_aliases') && storedFilePair(db, incoming.id);
    const owners = pair && !legacy && pair.sha256 === raw ? mergedFileOwners(db, pair) : [];
    if (pair ? (owners.length === 2 && owners.some(row => row.id === id && row.source_id === incoming.id)
      && owners.some(row => row.source_id !== incoming.id)) :
      !db.pluck('SELECT 1 FROM files WHERE id=? OR resource_id=?', [incoming.id, id])) {
      const mapped = scopedResourceHash(id, raw);
      if ((data.hash === mapped && live.hash === raw) || (data.hash === raw && live.hash === mapped)) data.hash = live.hash;
      return;
    }
  }
  if (typeof data.source_id !== 'string') {
    // Insert and Update can carry the exact same row in a single shard
    // before its file is inserted. With the raw key still occupied,
    // apply-record would choose this exact key again for this resource.
    if (/^[0-9a-f]{64}$/u.test(data.hash) && live.hash === scopedResourceHash(id, data.hash)) {
      const original = db.pluck(`SELECT 1 FROM resources WHERE hash=? AND id<>? AND type='file'
        AND source_table='files' AND deleted_at IS NULL`, [data.hash, id]);
      // Once the original has been purged, the remaining copy is still
      // verifiable by its unique resource, live primary placement and blob.
      if (original || storedPrimaryOwner(db, id, data.hash, 'legacy-copy')) data.hash = live.hash;
      return;
    }
    if (/^[0-9a-f]{64}$/u.test(live.hash) && data.hash === scopedResourceHash(id, live.hash)
      && storedPrimaryOwner(db, id, live.hash, 'legacy-copy')) data.hash = live.hash;
    return;
  }
  const local = db.get<{ blob_hash: string; peer: string | null; resource: string; owner: string | null }>(
    `SELECT f.blob_hash,peer.id AS peer,peer.resource_id AS resource,r.source_id AS owner FROM files f
    LEFT JOIN files peer ON peer.blob_hash=f.blob_hash AND peer.id<>f.id
      AND (peer.sha256=f.blob_hash OR peer.sha256=f.blob_hash||'_copy_'||peer.id)
    LEFT JOIN resources r ON r.id=peer.resource_id AND r.source_table='files'
      AND (r.source_id=peer.id OR r.source_id IS NULL) AND r.deleted_at IS NULL
    WHERE f.id=? AND f.resource_id=?
      AND ((f.status='active' AND f.deleted_at IS NULL) OR (f.status='deleted' AND f.deleted_at IS NOT NULL))
      AND (f.sha256=f.blob_hash OR f.sha256=f.blob_hash||'_copy_'||f.id)
      AND (peer.id IS NULL OR (r.id IS NOT NULL AND peer.resource_id<>f.resource_id
        AND ((peer.status='active' AND peer.deleted_at IS NULL) OR (peer.status='deleted' AND peer.deleted_at IS NOT NULL))))
    ORDER BY r.source_id IS NULL LIMIT 1`, [data.source_id, id]);
  const hash = local?.blob_hash;
  if (!hash || !/^[0-9a-f]{64}$/u.test(hash)) return;
  if (local?.peer && local.owner === null && storedPrimaryOwner(db, local.resource, hash, 'legacy-copy')?.id !== local.peer) return;
  const scoped = scopedResourceHash(id, hash);
  if ((data.hash === scoped && live.hash === hash) || (data.hash === hash && live.hash === scoped)) data.hash = live.hash;
}

// A repeated request can have a different submission ID on each device.
// The mastery service derives its event IDs from that ID, including the
// revision suffix added when a user corrects a verdict.
export function aliasMasteryEvent(change: EngineChange, aliases: IdAliasMap): string | undefined {
  const prefix = 'me_qbank_';
  if (!change.record_id.startsWith(prefix) || !aliases.size
      || (isJsonObject(change.data) && change.data.source !== 'qbank')) return;
  const submitted = change.record_id.slice(prefix.length);
  const base = resolveAlias(aliases, 'answer_submissions', submitted);
  if (base !== submitted) return prefix + base;
  const correction = /^(as_[A-Za-z0-9_-]{10})(_r[1-9][0-9]*)$/u.exec(submitted);
  if (!correction) return;
  const canonical = resolveAlias(aliases, 'answer_submissions', correction[1]!);
  if (canonical !== correction[1]) return prefix + canonical + correction[2];
}

export function remapChangeWithAliases(
  db: SqlExecutor,
  change: EngineChange,
  idColumn: string,
  aliases: IdAliasMap,
  fileOwners?: ReadonlyMap<string, ActiveFile | null>,
): EngineChange {
  if (change.table_name === 'insight_jobs' && change.operation !== 'Delete' && isJsonObject(change.data)
      && (change.data.status === 'queued' || change.data.status === 'running') && change.data.deleted_at == null
      && typeof change.data.dedupe_key === 'string') {
    const active = db.pluck<string>(`SELECT id FROM insight_jobs
      WHERE dedupe_key=?1 AND status IN ('queued','running') AND deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM insight_jobs WHERE id=?2)`, [change.data.dedupe_key, change.record_id]);
    if (active) insertAlias(aliases, change.table_name, change.record_id, active);
  }
  const canonicalRecordId = (change.table_name === 'mastery_events' && aliasMasteryEvent(change, aliases))
    || resolveAlias(aliases, change.table_name, change.record_id);
  if (change.table_name === 'folder_items') {
    const mountId = 'mnt_sync_' + change.record_id;
    const hasMount = () => tableExists(db, 'vfs_space_mounts')
      && db.pluck('SELECT 1 FROM vfs_space_mounts WHERE id=? AND deleted_at IS NULL', [mountId]);
    if (change.operation === 'Delete' && hasMount()) {
      return { ...change, table_name: 'vfs_space_mounts', record_id: mountId };
    }
    if (change.operation !== 'Delete' && isFilePlacement(change.data)) {
      const fileId = resolveAlias(aliases, 'files', change.data.item_id);
      if (fileId !== change.data.item_id && canonicalRecordId === change.record_id) {
        // A retired legacy link is not a user deletion. Its replacement
        // mount has the original source timestamp and its own delete history.
        if (!hasMount() && upsertBlockedByDeleteVersion(db, change, idColumn, '')) return change;
        const mount = fileMount(db, change, change.data, fileId);
        return remapChangeWithAliases(db, mount, idColumn, aliases);
      }
    }
  }
  const remapped: EngineChange = { ...change };
  remapped.record_id = change.operation === 'Delete' ? canonicalRecordId
    : resolveLegacyCompositeUpsertId(change.table_name, canonicalRecordId, change.data);
  if (change.data !== null && isJsonObject(change.data)) {
    const obj: { [key: string]: DbJson } = { ...change.data };
    if (canonicalRecordId !== change.record_id && Object.hasOwn(obj, idColumn)) {
      obj[idColumn] = canonicalRecordId;
    }
    if (change.table_name === 'folder_items' && isFilePlacement(obj)) obj.item_id = resolveAlias(aliases, 'files', obj.item_id);
    remapForeignKeysInObject(db, change.table_name, obj, aliases);
    if (change.table_name === 'resources' && change.operation !== 'Delete' && remapped.record_id === change.record_id) {
      const owner = fileOwners?.size ? fileOwners.get(fileShard(change, change.record_id)) : null;
      matchLocalFileResourceHash(db, change, obj, owner ?? undefined);
    }
    remapped.data = obj;
  }
  return remapped;
}
