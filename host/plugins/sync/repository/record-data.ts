/**
 * 记录快照、变更补全与数据库同步状态（`sync/mod.rs` 相关函数移植）。
 */
import { rustTrim } from '../../../platform/util/index.ts';
import { collectBlobField } from '../../backup/api.ts';
import { readStoredUnknownFields, readUnknownFields, rehydrateUnknownFieldsIfColumnsExist } from './unknown-fields.ts';
import type { SqlExecutor, SqlParam } from '../../../platform/storage/api.ts';
import type { ChangeLogEntry } from '../src/change-log.ts';
import type { EngineChange as SyncChangeWithData } from '../api.ts';
import { checksumTables, type TableClassification } from '../src/classification.ts';
import { SyncError } from '../src/errors.ts';
import {
  cloneDbJson,
  dbJsonEquals,
  isJsonFloat,
  isJsonObject,
  parseJsonLossless,
  stringifyJsonLossless,
  type DbJson,
} from '../../../platform/util/lossless-json.ts';
import {
  allSafe,
  buildPrimaryKeyPredicate,
  encodeCompositeRecordId,
  syncCompositeKeyColumns,
  getSafe,
  getTableColumns,
  isAmbiguousLegacyCompositeRecordId,
  isLocalDerivedSyncColumn,
  normalizeVersionToSeconds,
  parseRecordKeyValues,
  pluckSafe,
  primaryKeyColumns,
  quoteIdentifier,
  rowToJson,
  selectWithTypes,
  tableColumnNames,
  tableExists,
  tableHasColumn,
} from './sqlite-values.ts';
import { createHasherSync } from '../../../platform/crypto/sync.ts';
import { toHex } from '../../../platform/crypto/encoding.ts';
import { compareUtf8 } from '../../../platform/util/portable.ts';

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function databaseError(detail: string): never {
  throw new SyncError(`Database error: ${detail}`);
}

/** `SYNC_FIELD_DELTAS_KEY`（mod.rs:9978）。 */
export const SYNC_FIELD_DELTAS_KEY = '__sync_field_deltas';

/** 同步比较时忽略的元字段（mod.rs:9039）。 */
const STRIP_KEYS = new Set([
  'sync_version',
  'local_version',
  'updated_at',
  'last_synced_at',
  'indexed_at',
  'mm_indexed_at',
  'index_state',
  'index_hash',
  'index_error',
  'index_retry_count',
  'index_next_retry_at',
  'index_generation',
  'mm_index_state',
  'mm_index_error',
  'mm_indexed_pages_json',
  'mm_embedding_dim',
  'remote_version',
  'remote_id',
  'sync_status',
  'ref_count',
]);

/** SQLite `datetime('now')` lacks sub-second precision; expand DELETE timestamps to end-of-second so same-second millisecond `updated_at` rows do not falsely outrank a hard purge. */
export function normalizeSqliteSecondDeleteTimestamp(changedAt: string): string {
  const trimmed = changedAt.trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)) {
    return `${trimmed.replace(' ', 'T')}.999Z`;
  }
  return changedAt;
}

/** A published SQLite DELETE ceiling is indistinguishable from an exact .999Z deletion. */
export function mayBeSqliteDeleteCeiling(changedAt: string): boolean {
  return changedAt.trim().endsWith('.999Z');
}

/** A decision or rollback republishes a version without changing its
 * schedule. Only carry forward a previously valid FSRS revision. */
export function stampPublishedRecord(table: string, data: Record<string, DbJson>, next: string | number | bigint): void {
  if (table === 'review_plans' && typeof data.updated_at === 'string' && data.updated_at
      && data.fsrs_plan_revision === data.updated_at) data.fsrs_plan_revision = next;
  data.updated_at = next;
}

/** Only the record itself has sync metadata. Nested keys belong to the user,
 * including timestamps in review snapshots, document attributes and messages. */
export function canonicalizeSyncValueForCompare(
  value: DbJson,
  scope: 'row' | 'column' | 'deckConfig' = 'row',
): DbJson {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'string') {
      const trimmed = value.trimStart();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          return canonicalizeSyncValueForCompare(parseJsonValue(trimmed), scope === 'deckConfig' ? scope : 'column');
        } catch {
          return value;
        }
      }
    }
    return value;
  }
  if (isJsonFloat(value)) return value;
  if (Array.isArray(value)) return value.map(item => canonicalizeSyncValueForCompare(item, 'column'));
  const sorted = Object.entries(value)
    .filter(([key]) => !(scope === 'row' && STRIP_KEYS.has(key))
      && !(scope === 'deckConfig' && key === 'memory_state_version'))
    .map(([key, item]) => [key, canonicalizeSyncValueForCompare(
      item, scope === 'row' && key === 'config_json' ? 'deckConfig' : 'column',
    )] as const)
    .sort((left, right) => compareUtf8(left[0], right[0]));
  return Object.fromEntries(sorted);
}

function parseJsonValue(text: string): DbJson {
  // 延迟引入避免 record-data 与 json 模块循环依赖（当前无循环，保持显式）。
  return parseJsonLossless(text);
}

/**
 * `records_semantically_equal_for_sync`（mod.rs:9012）：以云端字段集为基准，
 * 忽略同步元字段与 JSON 字符串/数组的结构差异。
 */
export function recordsSemanticallyEqualForSync(local: DbJson, cloud: DbJson, tableName?: string): boolean {
  let localSubset: DbJson = local;
  if (cloud !== null && typeof cloud === 'object' && !Array.isArray(cloud) && !isJsonFloat(cloud)) {
    const cloudKeys = new Set(Object.keys(cloud));
    if (local !== null && typeof local === 'object' && !Array.isArray(local) && !isJsonFloat(local)) {
      const filtered: { [key: string]: DbJson } = {};
      for (const [key, item] of Object.entries(local)) {
        if (cloudKeys.has(key)) filtered[key] = item;
      }
      // A PDF rendered independently on two devices can produce identical
      // image bytes at different times. Only the content-addressed blob's
      // creation time is local. Keep comparing size, path, MIME and all
      // other payload fields, as well as the owners' own creation times.
      if (tableName === 'blobs' && typeof cloud.hash === 'string' && cloud.hash === local.hash
          && /^[0-9a-f]{64}$/.test(cloud.hash) && typeof cloud.relative_path === 'string'
          && cloud.relative_path === local.relative_path && cloud.size != null
          && cloud.created_at != null && local.created_at != null) {
        filtered.created_at = cloud.created_at;
      }
      localSubset = filtered;
    }
  }
  return dbJsonEquals(canonicalizeSyncValueForCompare(localSubset), canonicalizeSyncValueForCompare(cloud));
}

/** `differs_semantically`（conflict_resolver.rs:267）。 */
export function differsSemantically(local: DbJson, cloud: DbJson, tableName?: string): boolean {
  return !recordsSemanticallyEqualForSync(local, cloud, tableName);
}

/** `get_record_data_with_columns`（mod.rs:9109）。 */
export function getRecordDataWithColumns(
  db: SqlExecutor,
  tableName: string,
  recordId: string,
  columns: readonly string[],
): DbJson | null {
  const tableIdent = quoteIdentifier(tableName);
  const pkColumns = primaryKeyColumns(db, tableName);
  const values = parseRecordKeyValues(tableName, recordId, pkColumns);
  const predicate = buildPrimaryKeyPredicate(pkColumns);
  const sql = `SELECT ${selectWithTypes(columns)} FROM ${tableIdent} WHERE ${predicate}`;
  let row;
  try {
    row = getSafe(db, sql, values as SqlParam[]);
  } catch (error) {
    databaseError(`查询记录失败: ${message(error)}`);
  }
  let result: DbJson | null = row === undefined ? null : rowToJson(row, columns);

  if (result === null && tableName === 'questions') {
    const fallbackSql = `SELECT ${selectWithTypes(columns)} FROM ${tableIdent} WHERE exam_id = ?1`;
    let rows;
    try {
      rows = allSafe(db, fallbackSql, [recordId]);
    } catch (error) {
      databaseError(`查询 questions 兼容记录失败: ${message(error)}`);
    }
    if (rows.length === 1) result = rowToJson(rows[0]!, columns);
  }
  if (result !== null && typeof result === 'object' && !Array.isArray(result) && !isJsonFloat(result)) {
    result = { ...readUnknownFields(db, tableName, recordId), ...result };
  }
  return result;
}

/** `get_record_data`（mod.rs:9095）。 */
export function getRecordData(
  db: SqlExecutor,
  tableName: string,
  recordId: string,
  _idColumn: string,
): DbJson | null {
  const columns = getTableColumns(db, tableName);
  if (columns.length === 0) return null;
  return getRecordDataWithColumns(db, tableName, recordId, columns);
}

/** Documents and files with a separate VFS resource row. */
export const VFS_RESOURCE_OWNERS: ReadonlySet<string> = new Set([
  'notes', 'translations', 'exam_sheets', 'essays', 'mindmaps', 'files', 'insight_revisions',
]);

/** `note_history::include_note_dependencies`（note_history.rs:16）。 */
export function includeNoteDependencies(db: SqlExecutor, changes: SyncChangeWithData[]): void {
  const hasNoteHistory = tableHasColumn(db, 'note_document_revisions', 'version_id');
  const seen = new Set<string>();
  const keyOf = (table: string, id: string): string => `${table}\u001f${id}`;
  for (const change of changes) seen.add(keyOf(change.table_name, change.record_id));

  const documents = changes.filter(
    change => VFS_RESOURCE_OWNERS.has(change.table_name) && change.operation !== 'Delete' && isJsonObject(change.data),
  );
  for (const document of documents) {
    // A peer initialized while this document was in Trash has never received
    // its body. Restore only changes the owner, so send the unchanged parent
    // with the active update. Keep the existing note history/trash semantics.
    const data = document.data as Record<string, DbJson>;
    const include = (table: 'resources' | 'blobs', id: DbJson | undefined) => {
      if (typeof id !== 'string' || !id || seen.has(keyOf(table, id))) return;
      if (!tableHasColumn(db, table, table === 'resources' ? 'data' : 'hash')) return;
      const parent = getRecordData(db, table, id, table === 'resources' ? 'id' : 'hash');
      if (parent !== null) {
        seen.add(keyOf(table, id));
        changes.push({ ...document, table_name: table, record_id: id, operation: 'Insert',
          change_log_id: null, data: parent as SyncChangeWithData['data'] });
      }
    };
    if (document.operation === 'Update' && (document.table_name === 'notes' || data.deleted_at == null)) {
      include('resources', data.resource_id);
      if (document.table_name === 'files') {
        include('blobs', data.blob_hash);
        include('blobs', data.compressed_blob_hash);
      }
    }
    if ((document.table_name === 'files' || document.table_name === 'exam_sheets')
        && data.deleted_at == null && data.preview_json) {
      const previews = new Set<string>();
      collectBlobField(data.preview_json, 'preview_json', previews);
      for (const hash of previews) include('blobs', hash);
    }
    if (document.table_name !== 'notes' || !hasNoteHistory) continue;
    const note = document;
    for (const [table, key] of [
      ['note_document_formats', 'note_id'],
      ['note_document_revisions', 'version_id'],
      ['note_learning_relations', 'id'],
    ] as const) {
      if (!tableHasColumn(db, table, key)) continue;
      const order = table === 'note_document_revisions' ? 'seq' : 'note_id';
      const sql = `SELECT ${quoteIdentifier(key)} FROM ${quoteIdentifier(table)} WHERE note_id=?1 ORDER BY ${order}`;
      let rows;
      try {
        rows = allSafe(db, sql, [note.record_id]);
      } catch (error) {
        databaseError(message(error));
      }
      for (const row of rows) {
        const id = String(row[key]);
        const recordKey = keyOf(table, id);
        if (seen.has(recordKey)) continue;
        seen.add(recordKey);
        const data = getRecordData(db, table, id, key);
        changes.push({
          ...note,
          table_name: table,
          record_id: id,
          operation: 'Insert',
          change_log_id: null,
          data: data === null ? null : (data as SyncChangeWithData['data']),
        });
      }
    }
  }
}

export function recordIdsForPendingChange(
  db: SqlExecutor, table: string, id: string, operation: ChangeLogEntry['operation'],
): string[] {
  // A retry may have been reconciled before this device ever published
  // its own submission ID. Other devices then know only the remote ID.
  // Reset every known spelling of the same submission, but never a live row.
  if (table === 'answer_submissions' && operation === 'Delete' && tableExists(db, '__sync_id_aliases')
      && tableExists(db, table) && !db.pluck('SELECT 1 FROM answer_submissions WHERE id=?1', [id])) {
    const aliases = db.all<{ id: string }>(`WITH RECURSIVE ids(id) AS (
      SELECT ?1 UNION SELECT a.remote_id FROM __sync_id_aliases a JOIN ids ON a.canonical_id=ids.id
        WHERE a.table_name='answer_submissions'
          AND NOT EXISTS (SELECT 1 FROM answer_submissions s WHERE s.id=a.remote_id)
      ) SELECT id FROM ids WHERE id<>?1 ORDER BY id`, [id]);
    return [id, ...aliases.map(row => row.id)];
  }
  if (!isAmbiguousLegacyCompositeRecordId(table, id)) return [id];
  // A legacy deletion cannot identify a single row among the colliding keys.
  if (operation === 'Delete') return [];
  const columns = syncCompositeKeyColumns(table)!;
  const [left, right] = columns.map(quoteIdentifier);
  const rows = allSafe(db, `SELECT ${left}, ${right} FROM ${quoteIdentifier(table)}
    WHERE ${left} || ':' || ${right} = ?1 LIMIT 2`, [id]);
  // Legacy writes can leave updated_at unchanged or null. Keep collisions pending.
  return rows.length === 1
    ? [encodeCompositeRecordId(table, columns, columns.map(column => String(rows[0]![column])))] : [];
}

/** An empty synthetic task can be absent from the receiving snapshot. A
 * newly created card may reuse it without updating the task. Publish the
 * unchanged parent first, with its original timestamp and no pending log. */
function includeProjectionTasks(db: SqlExecutor, changes: SyncChangeWithData[]): SyncChangeWithData[] {
  const parents: SyncChangeWithData[] = [];
  const seen = new Set(changes.filter(row => row.table_name === 'document_tasks').map(row => row.record_id));
  const prefix = 'task_insight_';
  for (const card of changes) {
    if (card.table_name !== 'anki_cards' || card.operation !== 'Insert'
      || !isJsonObject(card.data) || card.data.deleted_at != null) continue;
    const id = card.data.task_id;
    if (typeof id !== 'string' || !id.startsWith(prefix) || seen.has(id)) continue;
    seen.add(id);
    if (!tableHasColumn(db, 'document_tasks', 'document_id')) continue;
    const task = getRecordData(db, 'document_tasks', id, 'id');
    if (!isJsonObject(task) || task.deleted_at != null || task.document_id !== 'insight:' + id.slice(prefix.length)) continue;
    parents.push({ ...card, table_name: 'document_tasks', record_id: id, operation: 'Insert',
      changed_at: typeof task.updated_at === 'string' ? task.updated_at : card.changed_at,
      change_log_id: null, data: task });
  }
  return parents.length ? parents.concat(changes) : changes;
}

/** `enrich_changes_with_data`（mod.rs:9412）。 */
export function enrichChangesWithData(
  db: SqlExecutor,
  entries: readonly ChangeLogEntry[],
  idColumnMap?: ReadonlyMap<string, string> | null,
  options: { readOnly?: boolean } = {},
): SyncChangeWithData[] {
  const result: SyncChangeWithData[] = [];
  const columnsCache = new Map<string, string[]>();
  for (const entry of entries.flatMap(entry => recordIdsForPendingChange(db, entry.table_name, entry.record_id, entry.operation)
    .map(recordId => recordId === entry.record_id ? entry : { ...entry, record_id: recordId }))) {
    let data: DbJson | null;
    if (entry.operation === 'Delete') {
      if (!options.readOnly) readStoredUnknownFields(db, entry.table_name, entry.record_id, true);
      data = null;
    } else {
      let columns = columnsCache.get(entry.table_name);
      if (columns === undefined) {
        if (!options.readOnly) rehydrateUnknownFieldsIfColumnsExist(db, entry.table_name);
        columns = getTableColumns(db, entry.table_name);
        columnsCache.set(entry.table_name, columns);
      }
      data = columns.length === 0 ? null : getRecordDataWithColumns(db, entry.table_name, entry.record_id, columns);
    }

    if (data !== null && data !== undefined && typeof data === 'object' && !Array.isArray(data) && !isJsonFloat(data)) {
      if (entry.field_deltas_json !== undefined && entry.field_deltas_json !== null) {
        const previous = (data as { [key: string]: DbJson })[SYNC_FIELD_DELTAS_KEY];
        const incoming = cloneDbJson(entry.field_deltas_json as DbJson);
        (data as { [key: string]: DbJson })[SYNC_FIELD_DELTAS_KEY] = previous && typeof previous === 'object' && !Array.isArray(previous) && !isJsonFloat(previous)
          && incoming && typeof incoming === 'object' && !Array.isArray(incoming) && !isJsonFloat(incoming) ? { ...previous, ...incoming } : incoming;
      }
    }

    result.push({
      table_name: entry.table_name,
      record_id: entry.record_id,
      operation: entry.operation,
      data: data as SyncChangeWithData['data'],
      changed_at: entry.operation === 'Delete'
        ? normalizeSqliteSecondDeleteTimestamp(entry.changed_at)
        : entry.changed_at,
      change_log_id: entry.id,
      database_name: null,
      suppress_change_log: null,
      source_device_id: null,
      source_seq: null,
    });
  }
  // An offline edit can collect a resource which is re-created by a later
  // conflict decision. Its earlier DELETE is rounded to the end of the second
  // and would otherwise trash the live row after the INSERT on another device.
  // Keep both log IDs for acknowledgement and send the current row for each.
  const reinserted = new Map<string, SyncChangeWithData>();
  for (const change of result) {
    if (change.operation !== 'Insert' || change.change_log_id == null
      || !isJsonObject(change.data) || change.data.deleted_at != null) continue;
    const key = `${change.table_name}\u001f${change.record_id}`;
    const previous = reinserted.get(key);
    if (!previous || change.change_log_id > previous.change_log_id!) reinserted.set(key, change);
  }
  result.forEach((change, index) => {
    if (change.operation !== 'Delete' || change.change_log_id == null) return;
    const insert = reinserted.get(`${change.table_name}\u001f${change.record_id}`);
    if (insert && insert.change_log_id! > change.change_log_id) {
      result[index] = { ...insert, change_log_id: change.change_log_id };
    }
  });
  includeNoteDependencies(db, result);
  return includeProjectionTasks(db, result);
}

/** `get_database_sync_state`（mod.rs:9469）。 */
export interface DatabaseSyncStateSnapshot {
  schema_version: number;
  data_version: bigint;
  checksum: string;
  last_updated_at: string | null;
}

export function getDatabaseSyncState(db: SqlExecutor, databaseName: string): DatabaseSyncStateSnapshot {
  const schemaVersion = Number(
    pluckSafe<number | bigint>(db, 'SELECT COALESCE(MAX(version), 0) FROM refinery_schema_history') ?? 0,
  );

  let rawDataVersion = 0n;
  try {
    const value = pluckSafe<number | bigint>(db, 'SELECT COALESCE(MAX(sync_version), 0) FROM __change_log');
    rawDataVersion = BigInt(value ?? 0);
    if (rawDataVersion < 0n) rawDataVersion = 0n;
  } catch {
    rawDataVersion = 0n;
  }
  const dataVersion = normalizeVersionToSeconds(rawDataVersion);

  let lastUpdatedAt: string | null = null;
  try {
    lastUpdatedAt = db.pluck<string | null>('SELECT MAX(changed_at) FROM __change_log') ?? null;
  } catch {
    lastUpdatedAt = null;
  }

  return {
    schema_version: schemaVersion,
    data_version: dataVersion,
    checksum: calculateDriftChecksumV2(db, databaseName),
    last_updated_at: lastUpdatedAt,
  };
}

/** `checksum_order_columns`（mod.rs:9603）。 */
function checksumOrderColumns(primaryKey: string, columns: readonly string[]): string[] {
  return primaryKey
    .split(',')
    .map(rustTrim)
    .filter(part => part.length > 0 && !part.startsWith('('))
    .filter(column => columns.includes(column));
}

/** `calculate_drift_checksum_v2`（mod.rs:9518）。 */
export function calculateDriftChecksumV2(db: SqlExecutor, databaseName: string): string {
  const hasher = createHasherSync('SHA-256');
  hasher.update(databaseName);
  hasher.update('\n');

  const tables: TableClassification[] = [...checksumTables(databaseName)].sort((left, right) =>
    compareUtf8(left.table_name, right.table_name),
  );

  for (const table of tables) {
    if (table.table_name === 'note_document_revisions') continue;
    let columns: string[];
    try {
      columns = tableColumnNames(db, table.table_name).filter(
        column => !(table.table_name === 'note_learning_relations' && column === 'revision'),
      );
    } catch (error) {
      databaseError(message(error));
    }
    if (columns.length === 0) continue;

    const tableIdent = quoteIdentifier(table.table_name);
    const orderColumns = checksumOrderColumns(table.primary_key, columns);
    // rusqlite reads expressions by position; F3 returns named row objects.
    // Alias each expression so the loop below reads its quoted value, not undefined.
    const selectExprs = columns.map(column => `quote(${quoteIdentifier(column)}) AS ${quoteIdentifier(column)}`);
    const orderExpr = orderColumns.length === 0 ? 'rowid' : orderColumns.map(quoteIdentifier).join(', ');
    const sql = `SELECT ${selectExprs.join(', ')} FROM ${tableIdent} ORDER BY ${orderExpr}`;

    hasher.update(`table:${table.table_name}\ncolumns:${columns.join(',')}\n`);

    let rows;
    try {
      rows = db.all(sql);
    } catch (error) {
      databaseError(`执行 checksum 查询失败 ${table.table_name}: ${message(error)}`);
    }
    for (const row of rows) {
      hasher.update('row');
      for (let index = 0; index < columns.length; index += 1) {
        const value = row[columns[index] as string];
        hasher.update('\x1f');
        hasher.update(value === null || value === undefined ? 'NULL' : String(value));
      }
      hasher.update('\n');
    }
  }
  return toHex(hasher.digest().subarray(0, 16));
}

/** 表是否拥有指定列（供 apply/checksum 复用）。 */
export function hasColumn(db: SqlExecutor, tableName: string, columnName: string): boolean {
  return tableHasColumn(db, tableName, columnName);
}

/** `timestamp_value_to_lww_string` 的云端字段版本（数字 → 十进制字符串）。 */
export function timestampValueString(value: DbJson | undefined): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  if (typeof value === 'bigint') return value.toString();
  if (isJsonFloat(value)) return String(value.value);
  return null;
}

/** 排序辅助：与 Rust `String` 一致的 UTF-8 顺序。 */
export function compareStringsUtf8(left: string, right: string): number {
  return compareUtf8(left, right);
}

export interface DownloadChangeLike {
  table_name: string;
  record_id: string;
  operation: string;
  data: unknown;
  database_name?: string | null;
  hard_delete?: boolean | null;
  changed_at?: string;
  source_device_id?: string | null;
  source_seq?: number | bigint | null;
}

/** Different versions of the same value are not retries. Download order is
 * by writer, so keeping the last copy alone can discard the newest edit or delete. */
export function downloadChangeDedupeKey(change: DownloadChangeLike): string {
  const data = change.data === null || change.data === undefined
    ? null
    : canonicalizeSyncValueForCompare(change.data as DbJson);
  const raw: DbJson = {
    database: change.database_name ?? null,
    table: change.table_name,
    record: change.record_id,
    operation: change.operation.toUpperCase(),
    version: (isJsonObject(change.data) ? change.data.updated_at : null) ?? change.changed_at ?? null,
    source: change.source_device_id ?? null,
    data,
    ...(change.hard_delete === true ? { hard_delete: true } : {}),
  };
  return createHasherSync('SHA-256')
    .update(stringifyJsonLossless(raw))
    .digestHex()
    .slice(0, 32);
}

function importKey(row: DownloadChangeLike, table = row.table_name, id = row.record_id) {
  return JSON.stringify([row.source_device_id, String(row.source_seq), table, id]);
}

/** A reading update resends the unchanged resource. Keeping only the last
 * one can break the original file/placement/resource evidence on a fresh
 * download. Deduplicate complete imports separately from ordinary resends. */
function completeFileImports(changes: readonly DownloadChangeLike[]) {
  const links = new Map<string, string>();
  const complete = new Set<string>();
  const published = (row: DownloadChangeLike) => row.database_name === 'vfs' && row.source_device_id && row.source_seq
    && row.operation.toUpperCase() !== 'DELETE';
  for (const row of changes) {
    const data = row.data;
    if (row.table_name === 'folder_items' && published(row) && isJsonObject(data)
      && data.id === row.record_id && data.deleted_at === null && typeof data.item_id === 'string'
      && (data.item_type === 'file' || data.item_type === 'image' || data.item_type === 'textbook')) {
      links.set(importKey(row, 'files', data.item_id), importKey(row));
    }
  }
  if (!links.size) return complete;
  const owners = new Map<string, { id: string; hash: string; link: string }>();
  for (const row of changes) {
    const data = row.data;
    if (row.table_name !== 'files' || !published(row) || !isJsonObject(data) || data.id !== row.record_id
      || data.deleted_at !== null || data.status !== 'active' || typeof data.resource_id !== 'string'
      || typeof data.blob_hash !== 'string' || data.sha256 !== data.blob_hash || !/^[0-9a-f]{64}$/u.test(data.blob_hash)) continue;
    const link = links.get(importKey(row));
    if (link) owners.set(importKey(row, 'resources', data.resource_id), { id: row.record_id, hash: data.blob_hash, link });
  }
  for (const row of changes) {
    const data = row.data;
    if (row.table_name !== 'resources' || !published(row) || !isJsonObject(data) || data.id !== row.record_id
      || data.deleted_at !== null || data.type !== 'file' || data.source_table !== 'files') continue;
    const key = importKey(row);
    const owner = owners.get(key);
    if (!owner || owner.hash !== data.hash || (data.source_id !== null && data.source_id !== owner.id)) continue;
    complete.add(key);
    complete.add(importKey(row, 'files', owner.id));
    complete.add(owner.link);
  }
  return complete;
}

/** `dedupe_downloaded_changes`（mod.rs:3155）：keep-last，保持输入顺序。 */
export function dedupeDownloadedChanges<T extends DownloadChangeLike>(changes: readonly T[]): T[] {
  const imports = completeFileImports(changes);
  const seen = new Set<string>();
  const kept: T[] = [];
  for (let index = changes.length - 1; index >= 0; index -= 1) {
    const change = changes[index] as T;
    const key = downloadChangeDedupeKey(change) + (imports.size && change.database_name === 'vfs'
      && imports.has(importKey(change)) ? ':import' : '');
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(change);
  }
  return kept.reverse();
}
