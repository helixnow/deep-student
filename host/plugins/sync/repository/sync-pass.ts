/** Local marking/rollback/archive from commands_sync.rs:82-121,333-381,3936-3956. */
import { fs } from '../src/local-runtime.ts';
import type { CoordinatedDatabaseName, SqlExecutor, StorageService } from '../../../platform/storage/api.ts';
import { nowEpochNanos, toRfc3339 } from '../../../platform/time/index.ts';
import { isJsonObject } from '../../../platform/util/lossless-json.ts';
import { recordDeletionState, type EngineChange } from '../src/change-payload.ts';
import { rowSyncTables } from '../src/classification.ts';
import { lwwTimestampMillis, lwwWriterId } from '../src/lww.ts';
import type { SyncLogger } from '../src/log.ts';
import { markSyncedWithTimestamp, cleanupSyncedChanges } from './change-log.ts';
import { prepareDeleteVersionsForCleanup } from './apply-record.ts';
import { replayUpsertTime } from './apply-order.ts';
import { computeConflictDataHash } from './conflict-resolver.ts';
import { getRecordData, normalizeSqliteSecondDeleteTimestamp } from './record-data.ts';
import { rowClock, storeUpsertVersion } from './upsert-versions.ts';
import { pluckSafe, tableExists, tableHasColumn } from './sqlite-values.ts';

const names: readonly CoordinatedDatabaseName[] = ['vfs', 'llm_usage', 'chat_v2', 'mistakes'];
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
export type MarkedChanges = Map<CoordinatedDatabaseName, (number | bigint)[]>;

// Enrichment projects a pending folder DELETE as the later INSERT. The two
// IDs can cross a shard boundary. Keep both retryable with the INSERT's clock
// and deltas, so archival cannot backfill a delete that was never published.
function recordFolderReinsert(tx: SqlExecutor, row: { logId: number | bigint; id: string; changedAt: string }, source: string) {
  const next = pluckSafe<bigint>(tx, `SELECT id FROM (
    SELECT id, operation, changed_at, sync_version FROM __change_log
    WHERE id>?1 AND table_name='folders' AND record_id=?2 AND UPPER(operation) IN ('INSERT','DELETE')
    ORDER BY id DESC LIMIT 1) WHERE UPPER(operation)='INSERT' AND sync_version=0 AND changed_at=?3`,
  [row.logId, row.id, row.changedAt]);
  if (next == null) return;
  const previous = tx.pluck<string>('SELECT changed_at FROM __change_log WHERE id=?', [row.logId]);
  const columns = 'operation,changed_at' + (tableHasColumn(tx, '__change_log', 'field_deltas_json') ? ',field_deltas_json' : '');
  const updated = tx.run(`UPDATE __change_log SET (${columns})=(SELECT ${columns} FROM __change_log WHERE id=?1)
    WHERE id=?2 AND sync_version=0 AND UPPER(operation)='DELETE'`, [next, row.logId]);
  if (updated.changes !== 1) throw new Error('Reinserted folder journal entry could not be saved');
  // A previous cleanup may have saved this still-pending local DELETE.
  if (previous && tableExists(tx, '__sync_delete_versions')) {
    const where = "table_name='folders' AND record_id=? AND source_device_id=? AND source_seq=0 AND changed_at=?";
    const args = [row.id, source, normalizeSqliteSecondDeleteTimestamp(previous)];
    if (tx.pluck('SELECT 1 FROM __sync_delete_versions WHERE ' + where, args)
        && tx.run('DELETE FROM __sync_delete_versions WHERE ' + where, args).changes !== 1) {
      throw new Error('Reinserted folder deletion version could not be retired');
    }
  }
}

/** Capture the writerless versions actually serialized, including clock lifts.
 * Only a verified shard proves a publisher. Journal acknowledgements can also
 * retire edits superseded by a download and never identify the row author. */
export function prepareUpsertPublication(local: StorageService, changes: readonly EngineChange[], source: string, seq: bigint) {
  if (!lwwWriterId(null, source) || seq <= 0n) return;
  const tables = rowSyncTables().filter(entry => entry.conflict_policy === 'Lww');
  const versions = changes.flatMap(change => {
    const { table_name: table, record_id: id, database_name: database, change_log_id: logId, data } = change;
    if (logId == null || change.source_device_id != null || change.source_seq != null || change.suppress_change_log
        || !isJsonObject(data) || recordDeletionState(change) !== 'active' || lwwWriterId(data, null) !== null
        || !tables.some(entry => entry.database === database && entry.table_name === table)) return [];
    const clock = rowClock(table, data);
    if (!clock || lwwTimestampMillis(clock) === null || replayUpsertTime(change) !== clock) return [];
    return [{ table, id, database, logId, clock, changedAt: change.changed_at, hash: computeConflictDataHash(data), operation: change.operation.toUpperCase() }];
  });
  if (!versions.length) return;
  return async () => {
    for (const name of names) {
      const rows = versions.filter(row => row.database === name);
      if (!rows.length || !fs.existsSync(local.pathOf(name))) continue;
      await local.database(name).write(tx => {
        if (!tableExists(tx, '__change_log')) return;
        for (const row of rows) {
          const operation = tx.pluck<string>(`SELECT UPPER(operation) FROM __change_log
            WHERE id=?1 AND table_name=?2 AND record_id=?3 AND sync_version=0`, [row.logId, row.table, row.id]);
          const reinsert = name === 'vfs' && row.table === 'folders' && row.operation === 'INSERT' && operation === 'DELETE';
          if (!reinsert && operation !== row.operation) continue;
          if (!tableExists(tx, row.table)) continue;
          const live = getRecordData(tx, row.table, row.id, 'id');
          if (rowClock(row.table, live) !== row.clock || computeConflictDataHash(live) !== row.hash) continue;
          if (reinsert) recordFolderReinsert(tx, row, source);
          else storeUpsertVersion(tx, row, source, seq);
        }
      });
    }
  };
}

/** Each SQLite file commits separately. A later failure must leave earlier changes retryable. */
export function markChangesAcrossDatabases(
  local: StorageService,
  logger: SyncLogger | undefined,
  apply: (marked: MarkedChanges) => void,
): MarkedChanges {
  const marked: MarkedChanges = new Map();
  try {
    apply(marked);
    return marked;
  } catch (error) {
    rollbackMarkedChanges(local, marked, logger);
    throw error;
  }
}
export function markUploadedChanges(
  local: StorageService, changes: readonly EngineChange[], openEmpty = false, logger?: SyncLogger,
): MarkedChanges {
  return markChangesAcrossDatabases(local, logger, marked => {
    for (const name of names) {
      const ids = changes.filter(change => change.database_name === name).flatMap(change => change.change_log_id == null ? [] : [change.change_log_id]);
      if (ids.length === 0 && !openEmpty) continue;
      if (!fs.existsSync(local.pathOf(name))) {
        if (ids.length > 0) throw new Error(`标记变更失败: 数据库 ${name} 不存在`);
        continue;
      }
      let db;
      try { db = local.openFile(local.pathOf(name), { profile: 'plain' }); }
      catch (error) { throw new Error(`打开数据库失败: ${message(error)}`); }
      try {
        if (ids.length === 0) continue;
        try { markSyncedWithTimestamp(db, ids); }
        catch (error) { throw new Error(`标记变更失败: ${message(error)}`); }
        marked.set(name, ids);
      } finally { local.close(db); }
    }
  });
}
export function rollbackMarkedChanges(local: StorageService, marked: MarkedChanges, logger?: SyncLogger): void {
  for (const [name, ids] of marked) {
    if (ids.length === 0) continue;
    let db;
    try { db = local.openFile(local.pathOf(name), { profile: 'plain' }); }
    catch { logger?.warn(`[data_governance] 回滚 sync_version 失败：无法打开数据库 ${name}`); continue; }
    try {
      for (let offset = 0; offset < ids.length; offset += 500) {
        const chunk = ids.slice(offset, offset + 500);
        try { db.run(`UPDATE __change_log SET sync_version=0 WHERE id IN (${chunk.map(() => '?').join(',')})`, chunk); }
        catch (error) { logger?.warn(`[data_governance] 回滚 sync_version 失败（${name}，${chunk.length} 条）: ${message(error)}`); }
      }
    } finally { local.close(db); }
  }
}
export function archiveSyncedChangeLogs(local: StorageService, keepDays: number, deviceId: string, logger: SyncLogger): void {
  const cutoff = toRfc3339(nowEpochNanos() - BigInt(keepDays) * 86_400_000_000_000n);
  for (const name of names) {
    if (!fs.existsSync(local.pathOf(name))) continue;
    let db;
    try { db = local.openFile(local.pathOf(name), { profile: 'plain' }); }
    catch (error) { logger.warn(`[data_governance] 归档时无法打开数据库 ${name}: ${message(error)}（跳过）`); continue; }
    try {
      try { prepareDeleteVersionsForCleanup(db, deviceId); }
      catch (error) { logger.warn(`[data_governance] DELETE 版本固化失败，跳过变更日志归档（${name}）: ${message(error)}`); continue; }
      try {
        const count = cleanupSyncedChanges(db, cutoff);
        if (count > 0) logger.info(`[data_governance] 已归档 ${count} 条 ${keepDays} 日前的已同步变更日志（${name}）`);
      } catch (error) { logger.warn(`[data_governance] 归档 __change_log 失败（${name}，非致命）: ${message(error)}`); }
    } finally { local.close(db); }
  }
}
