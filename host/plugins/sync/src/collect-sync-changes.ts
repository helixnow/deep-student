/** Collect pending row changes before either upload entry point can publish them. */
import { fs } from '../src/local-runtime.ts';
import type { CoordinatedDatabaseName, StorageService } from '../../../platform/storage/api.ts';
import { encodeCompositeRecordId, logicalSyncRecordKey as uploadKey, tableColumnNames, tableExists, tableHasColumn, quoteIdentifier } from '../repository/sqlite-values.ts';
import { parseJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import { deletePendingChangeLogEntries, getPendingChanges, markSyncedWithTimestamp } from '../repository/change-log.ts';
import { unresolvedUploadKeyMatches, unresolvedUploadKeys } from '../repository/conflicts.ts';
import { enrichChangesWithData, getRecordData } from '../repository/record-data.ts';
import { buildIdColumnMap } from './conflict-commands.ts';
import { filterPendingChangesForDatabase, pendingHasChanges } from './change-log.ts';
import type { ChangeLogEntry } from './change-log.ts';
import { rowSyncTables } from './classification.ts';
import { toRfc3339 } from '../../../platform/time/index.ts';
import type { EngineChange } from './change-payload.ts';
import type { SyncProgressEmitter } from './emitter.ts';

const names: readonly CoordinatedDatabaseName[] = ['vfs', 'llm_usage', 'chat_v2', 'mistakes'];
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
export async function collectSyncChanges(local: StorageService, emitter: SyncProgressEmitter | null): Promise<EngineChange[]> {
  const changes: EngineChange[] = []; let found = false;
  for (const [index, name] of names.entries()) {
    const path = local.pathOf(name); if (!fs.existsSync(path)) continue;
    found = true;
    await emitter?.emit({ operation_id: null, outcome: null, phase: 'detecting_changes', percent: 5, current: index + 1, total: 4,
      current_item: name, speed_bytes_per_sec: null, eta_seconds: null, error: null });
    let db;
    try { db = local.openFile(path, { profile: 'plain' }); }
    catch (error) { throw new Error(`打开数据库 ${name} 失败: ${message(error)}`); }
    try {
      if (!tableExists(db, '__change_log')) continue;
      let rawPending;
      try { rawPending = getPendingChanges(db, null, null); }
      catch (error) {
        throw new Error(`获取数据库 ${name} 待同步变更失败: ${message(error)}`);
      }
      const allowedTables = new Set(
        rowSyncTables()
          .filter(entry => entry.database === name)
          .map(entry => entry.table_name),
      );
      const staleNonRowSyncIds = rawPending.entries
        .filter(entry => !allowedTables.has(entry.table_name) && entry.table_name !== '__plugin_sync_records')
        .map(entry => entry.id);
      if (staleNonRowSyncIds.length > 0) {
        try { deletePendingChangeLogEntries(db, staleNonRowSyncIds); }
        catch { /* non-fatal cleanup of stale non-RowSync pending log rows */ }
      }
      const pending = filterPendingChangesForDatabase(rawPending, name);
      if (!pendingHasChanges(pending)) continue;
      const unresolvedKeys = unresolvedUploadKeys(db);
      const activeEntries = pending.entries.filter(entry => !unresolvedUploadKeyMatches(unresolvedKeys, entry.table_name, entry.record_id));
      if (activeEntries.length === 0) continue;
      const idColumnMap = buildIdColumnMap();
      let enriched: EngineChange[];
      try {
        enriched = enrichChangesWithData(db, activeEntries, idColumnMap);
      } catch (error) { throw new Error(`补全数据库 ${name} 变更数据失败: ${message(error)}`); }
      const pendingDeletes = new Set<string>();
      for (const change of enriched) {
        if (change.operation === 'Delete') {
          pendingDeletes.add(uploadKey(change.table_name, change.record_id));
        }
      }
      const obsoleteIds: (number | bigint)[] = [];
      for (const change of enriched) {
        const key = uploadKey(change.table_name, change.record_id);
        // Note dependencies can be added by enrichment after the first filter.
        if (unresolvedUploadKeyMatches(unresolvedKeys, change.table_name, change.record_id)) continue;
        if ((change.operation === 'Insert' || change.operation === 'Update') && change.data === null) {
          if (pendingDeletes.has(key) || change.table_name === 'note_document_revisions') {
            if (change.change_log_id != null) obsoleteIds.push(change.change_log_id);
            continue;
          }
          const everSynced = Boolean(
            db.pluck(
              'SELECT EXISTS(SELECT 1 FROM __change_log WHERE table_name = ?1 AND record_id = ?2 AND sync_version > 0)',
              [change.table_name, change.record_id],
            ),
          );
          if (everSynced) {
            pendingDeletes.add(key);
            const hardDelete = tableHasColumn(db, change.table_name, 'deleted_at');
            changes.push({
              ...change,
              operation: 'Delete',
              data: null,
              database_name: name,
              ...(hardDelete ? { hard_delete: true } : {}),
            });
          } else if (change.change_log_id != null) {
            obsoleteIds.push(change.change_log_id);
          }
          continue;
        }
        if (change.operation === 'Delete' && tableHasColumn(db, change.table_name, 'deleted_at')) {
          const idCol = idColumnMap.get(change.table_name) ?? 'id';
          const rowStillPresent = getRecordData(db, change.table_name, change.record_id, idCol) !== null;
          changes.push({
            ...change,
            database_name: name,
            ...(!rowStillPresent ? { hard_delete: true } : {}),
          });
          continue;
        }
        changes.push({ ...change, database_name: name });
      }
      if (obsoleteIds.length > 0) {
        try { markSyncedWithTimestamp(db, [...new Set(obsoleteIds)]); }
        catch { /* non-fatal cleanup of superseded local log rows */ }
      }
    } finally { local.close(db); }
  }
  if (!found) throw new Error('未找到可用的数据库。请先初始化数据库。');
  return changes;
}

/** Collect pending changes plus a full active-row UPSERT snapshot across RowSync tables for DSPAIR pairing bootstrap. */
export async function collectFullSnapshotChanges(local: StorageService, emitter: SyncProgressEmitter | null): Promise<EngineChange[]> {
  const pending = await collectSyncChanges(local, emitter);
  const idColumnMap = buildIdColumnMap();
  const seenByDb = new Map<CoordinatedDatabaseName, Set<string>>();
  for (const name of names) seenByDb.set(name, new Set<string>());
  for (const change of pending) {
    const dbName = change.database_name as CoordinatedDatabaseName | null | undefined;
    if (dbName && seenByDb.has(dbName)) {
      seenByDb.get(dbName)!.add(uploadKey(change.table_name, change.record_id));
    }
  }
  const snapshot: EngineChange[] = [];
  const unresolvedByDb = new Map<string, Set<string>>();
  const now = toRfc3339();
  const tableWeight = (table: string): number => table === 'resources' ? 0 : table === 'folders' ? 1 : table === 'notes' ? 2 : 3;

  for (const name of names) {
    const path = local.pathOf(name);
    if (!fs.existsSync(path)) continue;
    let db;
    try { db = local.openFile(path, { profile: 'plain' }); }
    catch (error) { throw new Error(`打开全量同步数据库 ${name} 失败: ${message(error)}`, { cause: error }); }
    try {
      const seen = seenByDb.get(name)!;
      const unresolvedKeys = unresolvedUploadKeys(db);
      unresolvedByDb.set(name, unresolvedKeys);
      const syntheticEntries: ChangeLogEntry[] = [];
      const tables = rowSyncTables()
        .filter(entry => entry.database === name && entry.primary_key !== '(virtual)')
        .sort((a, b) => tableWeight(a.table_name) - tableWeight(b.table_name));
      for (const entry of tables) {
        if (!tableExists(db, entry.table_name)) continue;
        const pkColumns = entry.primary_key.split(',').map(part => part.trim()).filter(Boolean);
        const columns = new Set(tableColumnNames(db, entry.table_name));
        if (pkColumns.length === 0 || !pkColumns.every(col => columns.has(col))) {
          throw new Error(`枚举全量同步表 ${name}.${entry.table_name} 失败: 缺少主键列`);
        }
        const pkIdentifiers = pkColumns.map(quoteIdentifier);
        const composite = pkColumns.length > 1;
        const selectCols = composite
          ? `json_array(${pkIdentifiers.join(', ')}) AS _snapshot_key`
          : pkIdentifiers[0];
        const hasUpdatedAt = columns.has('updated_at');
        const createdColumn = columns.has('created_at') ? 'created_at'
          : entry.table_name === 'review_session_mistakes' && columns.has('added_at') ? 'added_at' : null;
        const hasDeletedAt = columns.has('deleted_at');
        const timestampColumn = hasUpdatedAt ? 'updated_at' : createdColumn;
        const tsExpr = timestampColumn ? `, ${timestampColumn} AS _snapshot_ts` : '';
        // Older composite rows can lack updated_at. Keep their original age for tombstone comparison.
        const createdFallback = composite && hasUpdatedAt && createdColumn ? `, ${createdColumn} AS _snapshot_created_at` : '';
        const filters = pkIdentifiers.map(column => `${column} IS NOT NULL`);
        if (hasDeletedAt) filters.push('deleted_at IS NULL');
        const whereClause = ` WHERE ${filters.join(' AND ')}`;
        let rows: Array<Record<string, unknown>>;
        try {
          rows = db.all<Record<string, unknown>>(
            `SELECT ${selectCols}${tsExpr}${createdFallback} FROM ${quoteIdentifier(entry.table_name)}${whereClause}`,
          );
        } catch (error) {
          throw new Error(`枚举全量同步表 ${name}.${entry.table_name} 失败: ${message(error)}`, { cause: error });
        }
        for (const row of rows) {
          const value = row[composite ? '_snapshot_key' : pkColumns[0]!];
          if (value == null) continue;
          const recordId = composite
            ? encodeCompositeRecordId(entry.table_name, pkColumns, parseJsonLossless(String(value)) as DbJson[])
            : String(value);
          const key = uploadKey(entry.table_name, recordId);
          if (seen.has(key) || unresolvedUploadKeyMatches(unresolvedKeys, entry.table_name, recordId)) continue;
          const updated = row._snapshot_ts;
          const rawTs = typeof updated === 'string' && updated.trim() !== '' ? updated : row._snapshot_created_at;
          const changedAt = typeof rawTs === 'string' && rawTs.trim() !== '' ? rawTs : now;
          syntheticEntries.push({
            id: 0,
            table_name: entry.table_name,
            record_id: recordId,
            operation: 'Insert',
            changed_at: changedAt,
            sync_version: 0,
          });
        }
      }
      if (syntheticEntries.length > 0) {
        const enrichedSnapshot = enrichChangesWithData(db, syntheticEntries, idColumnMap);
        for (const change of enrichedSnapshot) {
          if ((change.operation === 'Insert' || change.operation === 'Update') && change.data === null) {
            continue;
          }
          const key = uploadKey(change.table_name, change.record_id);
          if (seen.has(key) || unresolvedUploadKeyMatches(unresolvedKeys, change.table_name, change.record_id)) continue;
          seen.add(key);
          snapshot.push({ ...change, change_log_id: null, database_name: name });
        }
      }
    } finally {
      local.close(db);
    }
  }
  return [...pending.filter(change => {
    const keys = change.database_name == null ? undefined : unresolvedByDb.get(change.database_name);
    return !keys || !unresolvedUploadKeyMatches(keys, change.table_name, change.record_id);
  }), ...snapshot];
}
