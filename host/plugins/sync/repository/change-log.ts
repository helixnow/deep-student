import { defineQuery, type DatabaseHandle, type SqlExecutor, type SyncTransaction } from '../../../platform/storage/api.ts';
import { isJsonObject, parseJsonLossless, type DbJson as JsonValue } from '../../../platform/util/lossless-json.ts';
import {
  changeOperationFromStr,
  pendingChangesFromEntries,
  type ChangeLogEntry,
  type ChangeLogStats,
  type PendingChanges,
} from '../src/change-log.ts';
import { SyncError } from '../src/errors.ts';
import { RESTORED_PENDING, retainRestoreEvidence } from './restored-source.ts';

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

function databaseError(detail: string): never {
  throw new SyncError(`Database error: ${detail}`);
}

export function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

/** sync/mod.rs:8147-8160. */
export function tableHasColumn(db: SqlExecutor, tableName: string, columnName: string): boolean {
  try {
    const rows = db.all<{ name: string }>(`PRAGMA table_info(${quoteIdentifier(tableName)})`);
    return rows.some(row => row.name === columnName);
  } catch {
    return false;
  }
}

interface RawChangeLogRow {
  id: bigint;
  table_name: string;
  record_id: string;
  operation: string;
  changed_at: string;
  sync_version: bigint;
  field_deltas_json?: string | null;
}

// This transition requests a local dependency check, not a field merge on
// another device. Older peers continue to receive ordinary session rows.
export function isChatRestoreDelta(delta: JsonValue | undefined) {
  return isJsonObject(delta) && Object.keys(delta).length === 1 && isJsonObject(delta.persist_status)
    && delta.persist_status.from === 'deleted' && delta.persist_status.to === 'active';
}

function parseEntry(row: RawChangeLogRow, hasFieldDeltas: boolean): ChangeLogEntry {
  let fieldDeltas: JsonValue | undefined;
  if (hasFieldDeltas && row.field_deltas_json !== null && row.field_deltas_json !== undefined) {
    try {
      fieldDeltas = parseJsonLossless(row.field_deltas_json);
    } catch (error) {
      databaseError(`解析结果失败: ${message(error)}`);
    }
  }
  const entry: ChangeLogEntry = {
    id: exactInteger(row.id),
    table_name: row.table_name,
    record_id: row.record_id,
    operation: changeOperationFromStr(row.operation) ?? 'Update',
    changed_at: row.changed_at,
    sync_version: exactInteger(row.sync_version),
  };
  if (fieldDeltas !== undefined && !(row.table_name === 'chat_v2_sessions' && isChatRestoreDelta(fieldDeltas))) {
    entry.field_deltas_json = fieldDeltas;
  }
  return entry;
}

/** Keep established small-integer API values without rounding full-width SQLite IDs. */
function exactInteger(value: bigint): number | bigint {
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
}

/** commands_sync.rs:1050-1054: unlike the tolerant helper, query errors must surface. */
export function changeLogTableExists(db: SqlExecutor): boolean {
  return Boolean(db.pluck(
    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='__change_log')",
  ));
}

/** sync/mod.rs:4205-4255. */
export function pendingChangeLogMaxId(db: SqlExecutor): bigint | null {
  return db.get(defineQuery<[], { id: bigint | null }>(
    'SELECT MAX(id) AS id FROM __change_log WHERE sync_version = 0', { options: { safeIntegers: true } },
  ), [])?.id ?? null;
}

/** Discard entries emitted by a local derivation inside its existing write transaction. */
export function withoutDerivedChangeLog<T>(tx: SyncTransaction, tableName: string, derive: () => T): T {
  if (!changeLogTableExists(tx)) return derive();
  const before = pendingChangeLogMaxId(tx) ?? 0n;
  const result = derive();
  tx.run('DELETE FROM __change_log WHERE table_name = ?1 AND id > ?2 AND sync_version = 0', [tableName, before]);
  return result;
}

export function getPendingChanges(
  db: SqlExecutor, tableFilter?: string | null, limit?: number | null, maxId?: bigint,
): PendingChanges {
  const hasFieldDeltas = tableHasColumn(db, '__change_log', 'field_deltas_json');
  const params: (string | bigint)[] = [];
  let sql = 'SELECT id, table_name, record_id, operation, changed_at, sync_version';
  if (hasFieldDeltas) sql += ', field_deltas_json';
  sql += ' FROM __change_log WHERE sync_version = 0';
  if (tableFilter != null) { sql += ' AND table_name = ?'; params.push(tableFilter); }
  if (maxId !== undefined) { sql += ' AND id <= ?'; params.push(maxId); }
  sql += ' ORDER BY changed_at ASC';
  if (limit !== null && limit !== undefined) sql += ` LIMIT ${Math.trunc(limit)}`;

  let rows: RawChangeLogRow[];
  try {
    const query = defineQuery<(string | bigint)[], RawChangeLogRow>(sql, { options: { safeIntegers: true } });
    rows = db.all(query, params);
  } catch (error) {
    databaseError(`执行查询失败: ${message(error)}`);
  }
  return pendingChangesFromEntries(rows.map(row => parseEntry(row, hasFieldDeltas)));
}

/** sync/mod.rs:9637-9663. Optionally scoped to an allow-list of RowSync tables. */
export function getChangeLogStats(
  db: SqlExecutor,
  allowedTables?: readonly string[] | null,
): ChangeLogStats {
  const scoped = allowedTables !== undefined && allowedTables !== null;
  if (scoped && allowedTables.length === 0) {
    return { total_count: 0, pending_count: 0, synced_count: 0 };
  }
  const tableFilterSql = scoped
    ? `table_name IN (${allowedTables.map((_, index) => `?${index + 1}`).join(', ')})`
    : '';
  const params = scoped ? [...allowedTables] : [];

  let total: number;
  try {
    total = db.pluck<number>(
      scoped ? `SELECT COUNT(*) FROM __change_log WHERE ${tableFilterSql}` : 'SELECT COUNT(*) FROM __change_log',
      params,
    ) ?? 0;
  } catch (error) {
    databaseError(`查询变更日志总数失败: ${message(error)}`);
  }
  let pending: number;
  try {
    pending = db.pluck<number>(
      scoped
        ? `SELECT COUNT(*) FROM __change_log WHERE sync_version = 0 AND ${tableFilterSql}`
        : 'SELECT COUNT(*) FROM __change_log WHERE sync_version = 0',
      params,
    ) ?? 0;
  } catch (error) {
    databaseError(`查询待同步数量失败: ${message(error)}`);
  }
  let synced: number;
  try {
    synced = db.pluck<number>(
      scoped
        ? `SELECT COUNT(*) FROM __change_log WHERE sync_version > 0 AND ${tableFilterSql}`
        : 'SELECT COUNT(*) FROM __change_log WHERE sync_version > 0',
      params,
    ) ?? 0;
  } catch (error) {
    databaseError(`查询已同步数量失败: ${message(error)}`);
  }
  return { total_count: total, pending_count: pending, synced_count: synced };
}

/** Delete stale pending rows (e.g. non-RowSync tables) in batches of 500 below SQLite bind limits. */
export function deletePendingChangeLogEntries(db: DatabaseHandle, changeIds: readonly (number | bigint)[]): number {
  if (changeIds.length === 0) return 0;
  const batchSize = 500;
  try {
    return db.transaction(tx => {
      let deleted = 0;
      for (let offset = 0; offset < changeIds.length; offset += batchSize) {
        const chunk = changeIds.slice(offset, offset + batchSize);
        const placeholders = chunk.map((_, index) => `?${index + 1}`).join(', ');
        deleted += tx.run(
          `DELETE FROM __change_log WHERE sync_version = 0 AND id IN (${placeholders})`,
          chunk,
        ).changes;
      }
      return deleted;
    });
  } catch (error) {
    databaseError(`清理非 RowSync 待同步变更日志失败: ${message(error)}`);
  }
}

export function latestSyncedCoveringDeleteId(
  db: SqlExecutor, tableName: string, recordId: string, afterId: number | bigint,
): bigint | null {
  const id = db.pluck<string | null>(
    `SELECT CASE WHEN upper(operation)='DELETE' THEN CAST(id AS TEXT) END
     FROM __change_log WHERE table_name=?1 AND record_id=?2 AND id>?3 AND sync_version>0
     ORDER BY id DESC LIMIT 1`,
    [tableName, recordId, afterId],
  );
  return id != null ? BigInt(id) : null;
}

export function hasLaterSyncedDelete(
  db: SqlExecutor, tableName: string, recordId: string, afterId: number | bigint,
): boolean {
  return Boolean(db.pluck(
    `SELECT 1 FROM __change_log WHERE table_name=?1 AND record_id=?2 AND id>?3
     AND sync_version>0 AND upper(operation)='DELETE' LIMIT 1`,
    [tableName, recordId, afterId],
  ));
}

export function retireObsoleteWriteEntry(
  tx: SqlExecutor,
  entry: Pick<ChangeLogEntry, 'id' | 'table_name' | 'record_id'>,
  deletionId: number | bigint | null,
): void {
  tx.run(`DELETE FROM __change_log WHERE id=?1 AND table_name=?2 AND record_id=?3
    AND sync_version=0 AND upper(operation) IN ('INSERT','UPDATE')
    AND ((?4 IS NOT NULL AND EXISTS (SELECT 1 FROM __change_log
      WHERE id=?4 AND table_name=?2 AND record_id=?3 AND sync_version>0))
    OR (?4 IS NULL AND (table_name='note_document_revisions' OR NOT EXISTS (
      SELECT 1 FROM __change_log WHERE table_name=?2 AND record_id=?3 AND sync_version>0))))`,
  [entry.id, entry.table_name, entry.record_id, deletionId]);
}

class UpdateSyncVersionFailure extends Error {
  readonly detail: string;

  constructor(detail: string) { super(detail);
    this.detail = detail; this.name = 'UpdateSyncVersionFailure'; }
}

/** sync/mod.rs:4293-4339. Batches of 500 keep bind parameters below SQLite limits. */
export function markSynced(db: DatabaseHandle, changeIds: readonly (number | bigint)[], syncVersion: number): number {
  if (changeIds.length === 0) return 0;
  const batchSize = 500;
  let entered = false;
  try {
    return db.transaction(tx => {
      entered = true;
      let updated = 0;
      const canRelease = syncVersion > 0 && tableHasColumn(tx, '__sync_conflicts', 'resolution')
        && tx.get('SELECT 1 FROM __sync_conflicts WHERE resolution=?1 LIMIT 1', [RESTORED_PENDING]);
      for (let offset = 0; offset < changeIds.length; offset += batchSize) {
        const chunk = changeIds.slice(offset, offset + batchSize);
        const placeholders = chunk.map((_, index) => `?${index + 2}`).join(', ');
        try {
          if (canRelease) tx.run(
            `DELETE FROM __sync_conflicts WHERE resolution=?1 AND (table_name,record_id) IN (
              SELECT table_name,record_id FROM __change_log WHERE id IN (${placeholders}))`,
            [RESTORED_PENDING, ...chunk],
          );
          updated += tx.run(
            `UPDATE __change_log SET sync_version = ?1 WHERE id IN (${placeholders})`,
            [syncVersion, ...chunk],
          ).changes;
        } catch (error) {
          throw new UpdateSyncVersionFailure(message(error));
        }
      }
      return updated;
    });
  } catch (error) {
    if (error instanceof UpdateSyncVersionFailure) databaseError(`更新同步版本失败: ${error.detail}`);
    databaseError(`${entered ? '提交标记事务失败' : '开启标记事务失败'}: ${message(error)}`);
  }
}

/** sync/mod.rs:4366-4380. Non-fatal in Rust; returns whether normalization ran. */
function normalizeExistingMillisSyncVersions(db: SqlExecutor): boolean {
  try {
    db.run('UPDATE __change_log SET sync_version = sync_version / 1000 WHERE sync_version > ?1', [100_000_000_000]);
    return true;
  } catch {
    return false;
  }
}

/** sync/mod.rs:4349-4360. */
export function markSyncedWithTimestamp(db: DatabaseHandle, changeIds: readonly (number | bigint)[]): number {
  const syncVersion = Math.floor(Date.now() / 1000);
  normalizeExistingMillisSyncVersions(db);
  return markSynced(db, changeIds, syncVersion);
}

/** commands_sync.rs:1080-1085. */
function normalizeUtcIsoForCompare(raw: string): string | null {
  const sqliteUtc = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/.exec(raw.trim());
  const normalized = sqliteUtc ? `${sqliteUtc[1]}T${sqliteUtc[2]}Z` : raw.trim();
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

export function getLastSyncedChangeAt(db: SqlExecutor): string | null {
  const changedAt = db.pluck<string | null>('SELECT MAX(changed_at) FROM __change_log WHERE sync_version > 0') ?? null;
  let syncIso: string | null = null;
  // The edit can predate its acknowledgement. Let the status command mark
  // an unreadable acknowledgement as unknown and retry it on the next refresh.
  const rawSyncVersion = db.pluck<number | bigint | null>('SELECT MAX(sync_version) FROM __change_log WHERE sync_version > 0') ?? null;
  if (rawSyncVersion !== null) {
    const numeric = Number(rawSyncVersion);
    if (Number.isFinite(numeric) && numeric >= 1_000_000_000) {
      const seconds = numeric > 100_000_000_000 ? Math.floor(numeric / 1000) : numeric;
      const d = new Date(seconds * 1000);
      if (!Number.isNaN(d.getTime())) syncIso = d.toISOString();
    }
  }
  if (!syncIso) return changedAt;
  if (!changedAt) return syncIso;
  const changedIso = normalizeUtcIsoForCompare(changedAt);
  if (!changedIso) return syncIso;
  return Date.parse(syncIso) >= Date.parse(changedIso) ? syncIso : changedAt;
}

/** sync/mod.rs:4393-4408. */
export function cleanupSyncedChanges(db: SqlExecutor, olderThan: string): number {
  try {
    return db.run(
      'DELETE FROM __change_log WHERE sync_version > 0 AND datetime(changed_at) < datetime(?1)',
      [olderThan],
    ).changes;
  } catch (error) {
    databaseError(`清理变更日志失败: ${message(error)}`);
  }
}

const BUSINESS_TABLES_SQL = String.raw`SELECT name FROM sqlite_master
 WHERE type='table'
   AND name NOT LIKE 'sqlite_%'
   AND name NOT LIKE '\_\_%' ESCAPE '\'`;

function ignoreOptionalTable(db: SqlExecutor, sql: string): boolean {
  try {
    db.run(sql);
    return true;
  } catch {
    return false;
  }
}

/** sync/mod.rs:4432-4520. */
export function resetSyncBaselineAfterRestore(db: SqlExecutor): [number, number] {
  retainRestoreEvidence(db);
  let tableNames: string[];
  try {
    tableNames = db.all<{ name: string }>(BUSINESS_TABLES_SQL).map(row => row.name);
  } catch (error) {
    databaseError(`扫描业务表失败: ${message(error)}`);
  }

  let resetCount = 0;
  for (const table of tableNames) {
    if (![...table].every(char => /[A-Za-z0-9_]/u.test(char))) continue;
    try {
      resetCount += db.run(
        `UPDATE ${quoteIdentifier(table)} SET sync_version = local_version ` +
        'WHERE local_version IS NOT NULL AND (sync_version IS NULL OR sync_version != local_version)',
      ).changes;
    } catch {
      // sync/mod.rs:4494-4499: a table without sync columns is non-fatal.
      continue;
    }
  }

  let truncated: number;
  try {
    truncated = db.run('DELETE FROM __change_log').changes;
  } catch (error) {
    databaseError(`清理变更日志失败: ${message(error)}`);
  }

  ignoreOptionalTable(db, 'DELETE FROM __sync_id_aliases');

  // Restore runs on a copy under the caller's transaction. An old device's
  // deletion intents must neither unlink the restored files at next startup
  // nor publish to the recipient's account. Cancel before clearing outboxes:
  // their DELETE triggers otherwise mark ready intents as published.
  const tables = new Set(db.all<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type='table' AND name IN
      ('__file_deletion_journal','__asset_deletion_queue','__blob_deletion_queue','__workspace_deletion_queue')`,
  ).map(row => row.name));
  if (tables.has('__file_deletion_journal')) {
    db.run(`UPDATE __file_deletion_journal
               SET state='cancelled', cancelled_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), last_error=NULL
             WHERE state IN ('prepared','ready')`);
  }
  for (const name of ['__asset_deletion_queue', '__blob_deletion_queue', '__workspace_deletion_queue']) {
    if (tables.has(name)) db.run(`DELETE FROM ${name}`);
  }

  return [truncated, resetCount];
}
