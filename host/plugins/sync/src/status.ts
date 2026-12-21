import type { CoordinatedDatabaseName, SqlExecutor, StorageService } from '../../../platform/storage/api.ts';
import type { PathsService } from '../../../platform/paths/api.ts';
import type { DatabaseSyncStatusResponse, SyncStatusResponse } from '../api.ts';
import { getChangeLogStats, getLastSyncedChangeAt } from '../repository/change-log.ts';
import { forEachSyncDatabase, hasSyncTable, queryDatabases, readSyncDatabase } from '../repository/query-databases.ts';
import { rowSyncTables } from './classification.ts';
import { hasActiveSnapshotData, localOnlyPendingRows, snapshotInsightSources } from '../repository/snapshot-scope.ts';
import type { SyncLogger } from './log.ts';
import { compareUtf8 } from '../../../platform/util/portable.ts';

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

function rowSyncTableNamesForDatabase(database: CoordinatedDatabaseName): string[] {
  return rowSyncTables()
    .filter(entry => entry.database === database)
    .map(entry => entry.table_name);
}

function rowSyncStats(db: SqlExecutor, name: CoordinatedDatabaseName) {
  const stats = getChangeLogStats(db, rowSyncTableNamesForDatabase(name));
  if (stats.pending_count > 0) stats.pending_count -= localOnlyPendingRows(db, name)?.ids.size ?? 0;
  return stats;
}

/** Use the same RowSync scope as the status page. Propagate read errors:
 * a missing or unreadable log is not proof that it is safe to publish deletes. */
export function pendingRowCount(db: SqlExecutor, name: CoordinatedDatabaseName): number {
  return rowSyncStats(db, name).pending_count;
}

function parseTimestampMs(value: string): number | null {
  const sqliteUtc = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/.exec(value.trim());
  const normalized = sqliteUtc ? `${sqliteUtc[1]}T${sqliteUtc[2]}Z` : value.trim();
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : ms;
}

function maxString(values: readonly (string | null)[]): string | null {
  let result: string | null = null;
  for (const value of values) {
    if (value === null) continue;
    if (result === null) {
      result = value;
      continue;
    }
    const leftMs = parseTimestampMs(value);
    const rightMs = parseTimestampMs(result);
    if (leftMs !== null && rightMs !== null) {
      if (leftMs > rightMs) result = value;
    } else if (compareUtf8(value, result) > 0) {
      result = value;
    }
  }
  return result;
}

export interface PendingTableBreakdown {
  table_name: string;
  count: number;
}

export interface PendingDatabaseBreakdown {
  id: CoordinatedDatabaseName;
  pending_changes: number;
  tables: PendingTableBreakdown[];
}

export interface PendingBreakdownResponse {
  total_pending_changes: number;
  databases: PendingDatabaseBreakdown[];
}

export function getPendingBreakdown(storage: StorageService): PendingBreakdownResponse {
  const resultDatabases: PendingDatabaseBreakdown[] = [];
  let totalPending = 0;
  forEachSyncDatabase(storage, (db, name) => {
    if (!hasSyncTable(db, '__change_log')) return;
    const allowedTables = rowSyncTableNamesForDatabase(name);
    const rows = allowedTables.length === 0
      ? []
      : db.all<{ table_name: string; count: number | bigint }>(
          `SELECT table_name, COUNT(*) AS count FROM __change_log WHERE sync_version = 0 AND table_name IN (${allowedTables.map((_, i) => `?${i + 1}`).join(', ')}) GROUP BY table_name ORDER BY count DESC, table_name ASC`,
          allowedTables,
        );
    const localOnly = rows.length ? localOnlyPendingRows(db, name) : null;
    const tables = rows.map(row => ({
      table_name: row.table_name,
      count: Number(row.count) - (row.table_name === localOnly?.table ? localOnly.ids.size : 0),
    })).filter(row => row.count > 0);
    const pending = tables.reduce((sum, item) => sum + item.count, 0);
    totalPending += pending;
    resultDatabases.push({
      id: name,
      pending_changes: pending,
      tables,
    });
  });
  return {
    total_pending_changes: totalPending,
    databases: resultDatabases,
  };
}

/** commands_sync.rs:1025-1186. */
export async function getSyncStatus(
  storage: StorageService,
  paths: PathsService,
  logger?: SyncLogger,
  lastSyncAtOverride: string | null = null,
): Promise<SyncStatusResponse & { has_local_sync_data: boolean }> {
  const entries: DatabaseSyncStatusResponse[] = [];
  const statusErrors: string[] = [];
  let totalPending = 0;
  let totalSynced = 0;
  let hasLocalData = false;
  let insightSources: string | null = null;

  for (const name of queryDatabases) {
    const entry: DatabaseSyncStatusResponse = {
      id: name, knowledge: 'known', error: null, has_change_log: false,
      pending_changes: 0, synced_changes: 0, last_sync_at: null,
    };
    const report = (action: string, error: unknown) => {
      const detail = `${action}失败: ${message(error)}`;
      statusErrors.push(`${name}: ${detail}`);
      entry.knowledge = 'unknown';
      entry.error = detail;
    };
    let action = '打开数据库';
    try {
      const result = readSyncDatabase(storage, name, db => {
        if (!hasLocalData) {
          try {
            hasLocalData = hasActiveSnapshotData(db, name, name === 'mistakes' ? insightSources : null);
            if (name === 'vfs' && !hasLocalData) insightSources = snapshotInsightSources(db);
          } catch (error) {
            report('检查本机学习数据', error);
          }
        }
        action = '检查变更日志表';
        entry.has_change_log = hasSyncTable(db, '__change_log');
        if (entry.has_change_log) {
          action = '读取变更日志统计';
          const stats = rowSyncStats(db, name);
          entry.pending_changes = stats.pending_count;
          entry.synced_changes = stats.synced_count;
          action = '读取最后同步时间';
          entry.last_sync_at = getLastSyncedChangeAt(db);
        }
        return entry;
      });
      if (!result) continue;
    } catch (error) {
      report(action, error);
    }
    entries.push(entry);
    totalPending += entry.pending_changes;
    totalSynced += entry.synced_changes;
  }

  logger?.info(`[data_governance] 同步状态: pending=${totalPending}, synced=${totalSynced}, databases=${entries.length}`);
  return {
    partial: statusErrors.length > 0,
    errors: statusErrors,
    has_pending_changes: totalPending > 0,
    has_local_sync_data: hasLocalData,
    total_pending_changes: totalPending,
    total_synced_changes: totalSynced,
    databases: entries,
    last_sync_at: maxString([...entries.map(entry => entry.last_sync_at), lastSyncAtOverride]),
    device_id: await paths.deviceId(),
  };
}
