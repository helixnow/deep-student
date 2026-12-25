/** Collect pending row changes before either upload entry point can publish them. */
import { hasUploadReceiptsInDatabase } from '../../../platform/storage/upload-receipts.ts';
import { fs } from '../src/local-runtime.ts';
import type { CoordinatedDatabaseName, StorageService } from '../../../platform/storage/api.ts';
import { logicalSyncRecordKey as uploadKey, tableExists, tableHasColumn, quoteIdentifier } from '../repository/sqlite-values.ts';
import { brokenSnapshotReference, hasInstallationDeck, localOnlyPendingRows, retiredProjectionJobs, snapshotExclusions, snapshotInsightSources, snapshotRecordId, snapshotTables } from '../repository/snapshot-scope.ts';
import { deletePendingChangeLogEntries, getPendingChanges, markSyncedWithTimestamp } from '../repository/change-log.ts';
import { unresolvedUploadKeyMatches, unresolvedUploadKeys } from '../repository/conflicts.ts';
import { enrichChangesWithData, getRecordData } from '../repository/record-data.ts';
import { hasStoredUnknownFields } from '../repository/unknown-fields.ts';
import { buildIdColumnMap } from './conflict-commands.ts';
import { filterPendingChangesForDatabase, pendingHasChanges } from './change-log.ts';
import type { ChangeLogEntry } from './change-log.ts';
import { rowSyncTables } from './classification.ts';
import { toRfc3339 } from '../../../platform/time/index.ts';
import type { EngineChange } from './change-payload.ts';
import type { SyncProgressEmitter } from './emitter.ts';

const names: readonly CoordinatedDatabaseName[] = ['vfs', 'llm_usage', 'chat_v2', 'mistakes'];
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
export async function collectSyncChanges(
  local: StorageService, emitter: SyncProgressEmitter | null,
  options: { retirements?: PendingRetirement[]; heldKeys?: Set<string> } = {},
): Promise<EngineChange[]> {
  // A second collection after media separation supersedes the first plan.
  if (options.retirements) options.retirements.length = 0;
  options.heldKeys?.clear();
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
      const localOnly = rawPending.entries.length ? localOnlyPendingRows(db, name) : null;
      const staleIds = rawPending.entries
        .filter(entry => localOnly?.ids.has(String(entry.id)) || (!allowedTables.has(entry.table_name) && entry.table_name !== '__plugin_sync_records'))
        .map(entry => entry.id);
      if (staleIds.length > 0) {
        try { deletePendingChangeLogEntries(db, staleIds); }
        catch { /* non-fatal cleanup of installation and non-RowSync log rows */ }
      }
      const pending = filterPendingChangesForDatabase(rawPending, name);
      if (!pendingHasChanges(pending)) continue;
      const unresolvedKeys = unresolvedUploadKeys(db);
      // Count only journal-backed records excluded from this pass. Multiple
      // edits and conflict sides can all refer to the same logical record.
      const held = (table: string, id: string, logged: boolean) => {
        if (!unresolvedUploadKeyMatches(unresolvedKeys, table, id)) return false;
        if (logged) options.heldKeys?.add(`${name}/${uploadKey(table, id)}`);
        return true;
      };
      const activeEntries = pending.entries.filter(entry => !localOnly?.ids.has(String(entry.id))
        && !held(entry.table_name, entry.record_id, true));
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
      const coveredWrites = new Map<number | bigint, bigint>();
      for (const change of enriched) {
        const key = uploadKey(change.table_name, change.record_id);
        // Note dependencies can be added by enrichment after the first filter.
        if (held(change.table_name, change.record_id, change.change_log_id != null)) continue;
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
            // A receipt may keep earlier writes pending after the explicit DELETE
            // has settled. Do not replay them as fresh deletes of the same key.
            if (options.retirements && change.change_log_id != null) {
              const laterDelete = db.pluck<string>(
                `SELECT CASE WHEN upper(operation)='DELETE' THEN CAST(id AS TEXT) END
                 FROM __change_log WHERE table_name=?1 AND record_id=?2 AND id>?3 AND sync_version>0
                 ORDER BY id DESC LIMIT 1`,
                [change.table_name, change.record_id, change.change_log_id],
              );
              if (laterDelete != null) {
                coveredWrites.set(change.change_log_id, BigInt(laterDelete));
                obsoleteIds.push(change.change_log_id);
                continue;
              }
              // A subsequent repair can still be logged as UPDATE. An older write
              // predating an explicit delete cannot justify another purge. Keep
              // the receipt and its source pending, outside the retirement plan.
              if (name === 'vfs' && change.table_name === 'resources' && db.pluck(
                `SELECT 1 FROM __change_log WHERE table_name=?1 AND record_id=?2 AND id>?3
                 AND sync_version>0 AND upper(operation)='DELETE' LIMIT 1`,
                [change.table_name, change.record_id, change.change_log_id],
              ) && hasUploadReceiptsInDatabase(local.database('sync_state'))) continue;
            }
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
      if (obsoleteIds.length && options.retirements) {
        // Collection precedes file transfer. Missing data does not acknowledge an upload.
        const obsolete = new Set(obsoleteIds);
        const deletes = new Map<string, EngineChange>();
        for (const row of changes) {
          if (row.database_name !== name) continue;
          if (row.change_log_id != null) obsolete.delete(row.change_log_id);
          if (row.operation === 'Delete') deletes.set(uploadKey(row.table_name, row.record_id), row);
        }
        for (const entry of activeEntries) {
          if (!obsolete.has(entry.id) || entry.operation === 'Delete') continue;
          const key = uploadKey(entry.table_name, entry.record_id);
          const deletion = deletes.get(key);
          if (pendingDeletes.has(key) && deletion?.change_log_id == null) continue;
          const deletionId = coveredWrites.get(entry.id) ?? deletion?.change_log_id ?? null;
          options.retirements.push({ name, entry, deletionId });
        }
      } else if (obsoleteIds.length > 0) {
        try { markSyncedWithTimestamp(db, [...new Set(obsoleteIds)]); }
        catch { /* non-fatal cleanup of superseded local log rows */ }
      }
    } finally { local.close(db); }
  }
  if (!found) throw new Error('未找到可用的数据库。请先初始化数据库。');
  return changes;
}

export interface PendingRetirement {
  name: CoordinatedDatabaseName;
  entry: ChangeLogEntry;
  deletionId: number | bigint | null;
}

/** Retire only missing local writes, never a DELETE or a receipt's source row. */
export function retireObsoleteWrites(local: StorageService, plan: readonly PendingRetirement[]) {
  if (!plan.length || hasUploadReceiptsInDatabase(local.database('sync_state'))) return;
  for (const name of names) {
    const rows = plan.filter(row => row.name === name);
    if (!rows.length) continue;
    local.database(name).transaction(tx => {
      const unresolved = unresolvedUploadKeys(tx);
      for (const { entry, deletionId } of rows) {
        if (unresolvedUploadKeyMatches(unresolved, entry.table_name, entry.record_id)) continue;
        // A covering delete (including a synthesized one) must itself be acknowledged.
        // With no delete, only a local orphan or a pruned revision is disposable.
        tx.run(`DELETE FROM __change_log WHERE id=?1 AND table_name=?2 AND record_id=?3
          AND sync_version=0 AND upper(operation) IN ('INSERT','UPDATE')
          AND ((?4 IS NOT NULL AND EXISTS (SELECT 1 FROM __change_log
            WHERE id=?4 AND table_name=?2 AND record_id=?3 AND sync_version>0))
          OR (?4 IS NULL AND (table_name='note_document_revisions' OR NOT EXISTS (
            SELECT 1 FROM __change_log WHERE table_name=?2 AND record_id=?3 AND sync_version>0))))`,
        [entry.id, entry.table_name, entry.record_id, deletionId]);
      }
    });
  }
}

/** Enumerate active rows for explicit initialization, completeness checks or a read-only repair preview. */
export async function collectFullSnapshotChanges(
  local: StorageService, emitter: SyncProgressEmitter | null,
  options: { pending?: EngineChange[]; initializeEmpty?: boolean; readOnly?: boolean; excludedPending?: EngineChange[] } = {},
): Promise<EngineChange[]> {
  const pending = options.readOnly ? [] : options.pending ?? await collectSyncChanges(local, emitter);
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
  let insightSources: string | null = null;
  let retiredJobs: ReadonlySet<string> | undefined;
  const unresolvedByDb = new Map<string, Set<string>>();
  const inactiveByDb = new Map<string, Set<string>>();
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
      if (options.readOnly && hasStoredUnknownFields(db)) {
        throw new Error('[E_SYNC_SUPPLEMENT_UNSAFE_HISTORY] 本机暂存了其他版本的字段，无法确认补传内容。');
      }
      const unresolvedKeys = unresolvedUploadKeys(db);
      unresolvedByDb.set(name, unresolvedKeys);
      const syntheticEntries: ChangeLogEntry[] = [];
      if (options.initializeEmpty && unresolvedKeys.size) {
        throw new Error('[E_SYNC_INITIALIZE_EMPTY_REFUSED] 请先解决本地记录冲突，再初始化空云端。');
      }
      const tables = snapshotTables(db, name)
        .sort((a, b) => tableWeight(a.table_name) - tableWeight(b.table_name));
      for (const entry of tables) {
        const { pkColumns, columns } = entry;
        if (pkColumns.length === 0 || !pkColumns.every(col => columns.has(col))) {
          throw new Error(`枚举全量同步表 ${name}.${entry.table_name} 失败: 缺少主键列`);
        }
      }
      if (name === 'vfs') insightSources = snapshotInsightSources(db);
      if (name === 'mistakes' && options.initializeEmpty && insightSources) {
        retiredJobs = retiredProjectionJobs(db, tables, [pending, snapshot]);
      }
      const inactive = snapshotExclusions(db, tables, name === 'mistakes' ? insightSources : null);
      if (name === 'mistakes' && hasInstallationDeck(db)) inactive.add(uploadKey('anki_decks', 'deck_default'));
      if (options.initializeEmpty && !options.readOnly) {
        const invalid = brokenSnapshotReference(db, tables, inactive);
        if (invalid) throw new Error(`[E_SYNC_INITIALIZE_EMPTY_REFUSED] ${name}.${invalid} 中存在无效的数据关联，请先修复本机数据。`);
      }
      inactiveByDb.set(name, inactive);
      for (const entry of tables) {
        const { pkColumns, columns } = entry;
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
          const recordId = snapshotRecordId(entry.table_name, pkColumns, value);
          const key = uploadKey(entry.table_name, recordId);
          if (inactive.has(key) || seen.has(key) || unresolvedUploadKeyMatches(unresolvedKeys, entry.table_name, recordId)) continue;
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
        const enrichedSnapshot = enrichChangesWithData(db, syntheticEntries, idColumnMap, { readOnly: options.readOnly });
        for (const change of enrichedSnapshot) {
          if ((change.operation === 'Insert' || change.operation === 'Update') && change.data === null) {
            continue;
          }
          const key = uploadKey(change.table_name, change.record_id);
          if (inactive.has(key) || seen.has(key) || unresolvedUploadKeyMatches(unresolvedKeys, change.table_name, change.record_id)) continue;
          seen.add(key);
          snapshot.push({ ...change, change_log_id: null, database_name: name });
        }
      }
    } finally {
      local.close(db);
    }
  }
  const visible = (change: EngineChange) => change.table_name !== 'insight_jobs' || !retiredJobs?.has(change.record_id);
  return [...pending.filter(change => {
    if (!visible(change)) return false;
    const keys = change.database_name == null ? undefined : unresolvedByDb.get(change.database_name);
    if (keys && unresolvedUploadKeyMatches(keys, change.table_name, change.record_id)) return false;
    if (change.operation === 'Delete') return !options.initializeEmpty;
    if ((options.initializeEmpty || options.excludedPending)
        && inactiveByDb.get(change.database_name ?? '')?.has(uploadKey(change.table_name, change.record_id))) {
      options.excludedPending?.push(change);
      return false;
    }
    return true;
  }), ...(retiredJobs?.size ? snapshot.filter(visible) : snapshot)];
}

/** Only called after verifying that the locked destination has no record
 * history. Do not leave private INSERT/UPDATE journal entries for the next
 * ordinary sync, even if this seed fails after publishing its first shard.
 * Neither the records themselves nor a real DELETE are retired here. */
export function retireExcludedPending(local: StorageService, excluded: readonly EngineChange[], active: readonly EngineChange[]) {
  for (const name of names) {
    const ids = new Set(excluded.flatMap(row => row.database_name === name && row.change_log_id != null
      && row.operation !== 'Delete' ? [row.change_log_id] : []));
    if (!ids.size) continue;
    // A legacy composite id can expand to more than one upload candidate.
    for (const row of active) if (row.database_name === name && row.change_log_id != null) ids.delete(row.change_log_id);
    if (ids.size) deletePendingChangeLogEntries(local.database(name), [...ids]);
  }
}
