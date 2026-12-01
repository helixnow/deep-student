import { CommandError } from '../../../../kernel/api.ts';
import type { CoordinatedDatabaseName, DatabaseHandle, SqlExecutor, StorageService } from '../../../../platform/storage/api.ts';
import { rustTrim } from '../../../../platform/util/index.ts';
import { dbJsonEquals, isJsonObject, parseJsonLossless, stringifyJsonLossless, type DbJson } from '../../../../platform/util/lossless-json.ts';
import { dirname } from '../../../../platform/util/path.ts';
import { applyDownloadedChangesForceExactWithHooks } from '../../repository/apply.ts';
import {
  DEFAULT_CONFLICT_COPY_LABEL_EN,
  DEFAULT_CONFLICT_COPY_LABEL_ZH,
  NOTE_RESOURCE_BASELINE_FIELD,
  acquireTemporaryNoteWriteGrants,
  bumpUpdatedAtAndLog,
  captureLocalLinkedNoteConflictBeforeOverwrite,
  captureLocalNoteBodyBeforeOverwrite,
  computeResolvedClock,
  createLocalConflictCopy,
  ensurePendingChangeLog,
  noteResourceBodyFields,
  readLanguageSettingFromDb,
  releaseTemporaryNoteWriteGrants,
  stripVirtualNoteContent,
  timestampForColumn,
} from '../../repository/conflict-copy.ts';
import {
  materializeMissingNoteResourceBeforeUpsert,
  selectKeepLocalSnapshot,
  synchronizePairedNoteAndResource,
} from '../../repository/conflict-note-sync.ts';
import { latestConflictSideData, listUnresolvedConflictIds, markConflictResolved } from '../../repository/conflicts.ts';
import { rollbackBatch, snapshotRecordWithData } from '../../repository/history.ts';
import { getRecordData, recordsSemanticallyEqualForSync } from '../../repository/record-data.ts';
import { tableColumnNames, tableHasColumn } from '../../repository/sqlite-values.ts';
import type { EngineChange } from '../change-payload.ts';
import { syncClassificationRegistry } from '../classification.ts';
import { SyncError } from '../errors.ts';
import { REASON_CONFLICT_RESOLVE, newBatchId } from '../history.ts';
import { fs } from '../local-runtime.ts';

const databases: readonly CoordinatedDatabaseName[] = ['vfs', 'llm_usage', 'chat_v2', 'mistakes'];
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export interface ResolveRecordConflictOptions {
  conflictCopyLabel?: string | null;
  locale?: string | null;
  expectedLocalDataJson?: string | null;
}

export function buildIdColumnMap(): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of syncClassificationRegistry()) {
    if (entry.category !== 'RowSync') continue;
    const primaryKey = rustTrim(entry.primary_key);
    if (primaryKey === '' || primaryKey === '(virtual)' || primaryKey.includes(',')) continue;
    if (primaryKey !== 'id') map.set(entry.table_name, primaryKey);
  }
  return map;
}

function open(storage: StorageService, name: CoordinatedDatabaseName): DatabaseHandle {
  const path = storage.pathOf(name);
  if (!fs.existsSync(dirname(path))) throw new Error(`unable to open database file: ${path}`);
  return storage.openFile(path, { profile: 'plain' });
}

function unresolvedConflictIds(db: SqlExecutor, tableName: string, recordId: string): bigint[] {
  try {
    return listUnresolvedConflictIds(db, tableName, recordId);
  } catch (error) {
    throw new CommandError(`查询冲突版本失败: ${message(error)}`);
  }
}

function parseSnapshot(raw: string, label: string): DbJson | null {
  let value: DbJson;
  try {
    value = parseJsonLossless(raw);
  } catch (error) {
    throw new CommandError(`解析冲突中的${label}快照失败: ${message(error)}`);
  }
  return value === null ? null : value;
}

function isEnglishLocale(locale: string | null | undefined): boolean {
  return typeof locale === 'string' && /^en(?:[-_]|$)/i.test(locale.trim());
}

function resolveConflictCopyLabel(
  storage: StorageService,
  db: DatabaseHandle,
  databaseName: CoordinatedDatabaseName,
  options?: ResolveRecordConflictOptions,
): string {
  const explicit = typeof options?.conflictCopyLabel === 'string'
    ? options.conflictCopyLabel.trim()
    : '';
  if (explicit.length > 0) return explicit;

  let locale = typeof options?.locale === 'string' && options.locale.trim().length > 0
    ? options.locale.trim()
    : null;
  if (!locale) {
    locale = readLanguageSettingFromDb(db);
  }
  if (!locale && databaseName !== 'mistakes') {
    try {
      const mistakesPath = storage.pathOf('mistakes');
      if (fs.existsSync(mistakesPath)) {
        const mistakesDb = storage.openFile(mistakesPath, { profile: 'plain' });
        try {
          locale = readLanguageSettingFromDb(mistakesDb);
        } finally {
          storage.close(mistakesDb);
        }
      }
    } catch (_err) {
      void _err;
    }
  }
  return isEnglishLocale(locale) ? DEFAULT_CONFLICT_COPY_LABEL_EN : DEFAULT_CONFLICT_COPY_LABEL_ZH;
}

function isCompositePrimaryKeyTable(tableName: string): boolean {
  for (const entry of syncClassificationRegistry()) {
    if (entry.table_name === tableName) {
      const pk = rustTrim(entry.primary_key);
      return pk === '' || pk === '(virtual)' || pk.includes(',');
    }
  }
  return false;
}

function jsonEquals(left: DbJson | null | undefined, right: DbJson | null | undefined): boolean {
  return dbJsonEquals(left, right);
}

function snapshotMatchesForConflictCheck(current: DbJson | null, recorded: DbJson | null): boolean {
  if (jsonEquals(current, recorded)) return true;
  if (current === null || recorded === null) return false;
  return recordsSemanticallyEqualForSync(current, recorded)
    && recordsSemanticallyEqualForSync(recorded, current);
}

const mergeBaselineChanged = '[E_SYNC_MERGE_LOCAL_UPDATED] 本地记录在合并期间已更新，请刷新对比后再合并';

function readLinkedNoteResource(db: SqlExecutor, tableName: string, snapshot: DbJson | null): DbJson | null {
  if (tableName !== 'notes' || !isJsonObject(snapshot) || typeof snapshot.resource_id !== 'string'
    || !tableColumnNames(db, 'resources').includes('data')) return null;
  return getRecordData(db, 'resources', snapshot.resource_id, 'id');
}

function withNoteBody(db: SqlExecutor, tableName: string, snapshot: DbJson | null, resource: DbJson | null): DbJson | null {
  if (tableName !== 'notes' || !isJsonObject(snapshot) || typeof snapshot.resource_id !== 'string'
    || tableHasColumn(db, 'notes', 'content_md')) return snapshot;
  const raw = isJsonObject(resource) ? resource.data : null;
  return { ...snapshot, ...(typeof raw === 'string' ? noteResourceBodyFields(db, raw) : { content_md: null }) };
}

function matchesMergeBody(tableName: string, current: DbJson | null, expected: DbJson | null): boolean {
  if (!isJsonObject(expected)) return true;
  if (tableName === 'notes' && isJsonObject(current)
    && (Object.hasOwn(current, NOTE_RESOURCE_BASELINE_FIELD) || Object.hasOwn(expected, NOTE_RESOURCE_BASELINE_FIELD))) {
    return jsonEquals(current[NOTE_RESOURCE_BASELINE_FIELD] ?? current.content_md,
      expected[NOTE_RESOURCE_BASELINE_FIELD] ?? expected.content_md);
  }
  const field = tableName === 'notes' ? 'content_md' : tableName === 'resources' ? 'data' : null;
  return field === null || !Object.hasOwn(expected, field)
    || (isJsonObject(current) && jsonEquals(current[field], expected[field]));
}

export function getRecordConflictLocalData(
  storage: StorageService, databaseName: string, tableName: string, recordId: string,
): { data_json: string | null } {
  const name = databases.find(value => value === databaseName);
  if (!name) throw new CommandError(`未知数据库: ${databaseName}`);
  const db = open(storage, name);
  try {
    return db.transaction(tx => {
      if (unresolvedConflictIds(tx, tableName, recordId).length === 0) {
        throw new CommandError('冲突已在后台变化，旧决策未执行；请刷新后重新确认');
      }
      const current = getRecordData(tx, tableName, recordId, buildIdColumnMap().get(tableName) ?? 'id');
      const snapshot = withNoteBody(tx, tableName, current, readLinkedNoteResource(tx, tableName, current));
      return { data_json: snapshot === null ? null : stringifyJsonLossless(snapshot, true) };
    });
  } finally {
    storage.close(db);
  }
}

export function resolveRecordConflict(
  storage: StorageService,
  databaseName: string,
  tableName: string,
  recordId: string,
  resolution: string,
  mergedDataJson: string | null,
  expectedConflictIds: readonly number[],
  options?: ResolveRecordConflictOptions,
): void {
  if (expectedConflictIds.length === 0) {
    throw new CommandError('缺少冲突版本标识，请刷新冲突列表后重试');
  }
  const expectedIds = [...new Set(expectedConflictIds.map(id => BigInt(Math.trunc(id))))].sort((l, r) => l < r ? -1 : l > r ? 1 : 0);
  const name = databases.find(value => value === databaseName);
  if (!name) throw new CommandError(`未知数据库: ${databaseName}`);
  let db: DatabaseHandle;
  try {
    db = open(storage, name);
  } catch (error) {
    throw new CommandError(`打开数据库 ${databaseName} 失败: ${message(error)}`);
  }
  try {
    const conflictCopyLabel = resolution === 'keep_both'
      ? resolveConflictCopyLabel(storage, db, name, options)
      : DEFAULT_CONFLICT_COPY_LABEL_ZH;
    resolveOnDatabase(db, name, tableName, recordId, resolution, mergedDataJson, expectedIds, conflictCopyLabel, options?.expectedLocalDataJson);
  } finally {
    storage.close(db);
  }
}

function resolveOnDatabase(
  db: DatabaseHandle,
  databaseName: CoordinatedDatabaseName,
  tableName: string,
  recordId: string,
  resolution: string,
  mergedDataJson: string | null,
  expectedIds: readonly bigint[],
  conflictCopyLabel = DEFAULT_CONFLICT_COPY_LABEL_ZH,
  expectedLocalDataJson?: string | null,
): void {
  const currentIds = unresolvedConflictIds(db, tableName, recordId);
  if (currentIds.length !== expectedIds.length || currentIds.some((id, index) => id !== expectedIds[index])) {
    throw new CommandError('冲突已在后台变化，旧决策未执行；请刷新后重新确认');
  }

  const idColumnMap = buildIdColumnMap();
  const idColumn = idColumnMap.get(tableName) ?? 'id';
  let currentLocalSnapshot: DbJson | null;
  try {
    currentLocalSnapshot = getRecordData(db, tableName, recordId, idColumn) as DbJson | null;
  } catch (error) {
    throw new CommandError(`读取当前本地记录失败: ${message(error)}`);
  }
  const recordedLocalRaw = latestConflictSideData(db, tableName, recordId, 'local');
  const recordedCloudRaw = latestConflictSideData(db, tableName, recordId, 'cloud');
  if (recordedCloudRaw === null) {
    throw new CommandError('找不到该冲突的 cloud side 数据');
  }
  const parsedLocalRaw = recordedLocalRaw === null
    ? currentLocalSnapshot
    : parseSnapshot(recordedLocalRaw, '本地');
  const parsedCloudRaw = parseSnapshot(recordedCloudRaw, '云端');
  const localStripped = stripVirtualNoteContent(db, tableName, parsedLocalRaw);
  const cloudStripped = stripVirtualNoteContent(db, tableName, parsedCloudRaw);
  const recordedLocalSnapshot = localStripped.data;
  const recordedCloudSnapshot = cloudStripped.data;
  if (resolution === 'keep_cloud') {
    const matches = snapshotMatchesForConflictCheck(currentLocalSnapshot, recordedLocalSnapshot)
      || snapshotMatchesForConflictCheck(currentLocalSnapshot, recordedCloudSnapshot);
    if (!matches) {
      throw new CommandError('本地记录在冲突生成后已再次变化，拒绝用旧冲突覆盖；请重新同步或手动合并');
    }
  }

  let operation: EngineChange['operation'];
  let data: DbJson | null;
  let virtualContentMd: string | null = null;
  let verifyMergeBaseline: ((tx: SqlExecutor, latest: DbJson | null) => void) | undefined;
  switch (resolution) {
    case 'keep_local': {
      const selected = recordedLocalRaw === null ? currentLocalSnapshot
        : selectKeepLocalSnapshot(tableName, currentLocalSnapshot, recordedLocalSnapshot, recordedCloudSnapshot, db, recordId);
      operation = selected === null ? 'Delete' : 'Update';
      data = selected;
      virtualContentMd = localStripped.virtualContentMd;
      break;
    }
    case 'keep_cloud':
      operation = recordedCloudSnapshot === null ? 'Delete' : 'Update';
      data = recordedCloudSnapshot;
      virtualContentMd = cloudStripped.virtualContentMd;
      break;
    case 'keep_both': {
      const effectiveLocalForCheck = isJsonObject(currentLocalSnapshot)
        ? currentLocalSnapshot
        : recordedLocalSnapshot;
      if (!isJsonObject(effectiveLocalForCheck) || !isJsonObject(recordedCloudSnapshot)) {
        throw new CommandError('仅当本地与云端均存在记录内容时才支持保留两者');
      }
      if (isCompositePrimaryKeyTable(tableName)) {
        throw new CommandError('当前记录类型不支持保留两者，请选择保留本地、采用云端或手动合并');
      }
      operation = 'Update';
      data = recordedCloudSnapshot;
      virtualContentMd = cloudStripped.virtualContentMd;
      break;
    }
    case 'merged': {
      if (mergedDataJson === null) {
        throw new CommandError("resolution='merged' 时必须提供 merged_data_json");
      }
      const originalResource = readLinkedNoteResource(db, tableName, currentLocalSnapshot);
      const expected = typeof expectedLocalDataJson === 'string' ? parseSnapshot(expectedLocalDataJson, '合并基线') : null;
      verifyMergeBaseline = (tx, latest) => {
        const resource = readLinkedNoteResource(tx, tableName, latest);
        const live = withNoteBody(tx, tableName, latest, resource);
        let matches: boolean;
        if (expectedLocalDataJson !== undefined) {
          matches = jsonEquals(live, expected);
        } else if (tableName === 'notes' && isJsonObject(live) && typeof live.resource_id === 'string') {
          // Legacy callers can only prove the linked body with the recorded local side.
          matches = recordedLocalRaw !== null && isJsonObject(parsedLocalRaw)
            && typeof parsedLocalRaw.content_md === 'string' && matchesMergeBody(tableName, live, parsedLocalRaw)
            && snapshotMatchesForConflictCheck(latest, recordedLocalSnapshot);
        } else {
          matches = (snapshotMatchesForConflictCheck(latest, recordedLocalSnapshot)
            && matchesMergeBody(tableName, live, parsedLocalRaw))
            || (snapshotMatchesForConflictCheck(latest, recordedCloudSnapshot)
              && matchesMergeBody(tableName, live, parsedCloudRaw));
        }
        if (!matches || !jsonEquals(latest, currentLocalSnapshot) || !jsonEquals(resource, originalResource)) {
          throw new CommandError(mergeBaselineChanged);
        }
        if (tableName === 'notes' && virtualContentMd !== null && isJsonObject(data)
          && data.resource_id !== (isJsonObject(latest) ? latest.resource_id : undefined)) {
          // A merge can use the other side's resource if its recorded body still matches.
          const target = readLinkedNoteResource(tx, tableName, data);
          if (target !== null) {
            const targetId = data.resource_id;
            const targetWithBody = withNoteBody(tx, tableName, data, target);
            const matchesTarget = [parsedLocalRaw, parsedCloudRaw].some(side => isJsonObject(side)
              && side.resource_id === targetId && typeof side.content_md === 'string'
              && matchesMergeBody(tableName, targetWithBody, side));
            if (!matchesTarget) throw new CommandError(mergeBaselineChanged);
          }
        }
      };
      let value: DbJson;
      try {
        value = parseJsonLossless(mergedDataJson);
      } catch (error) {
        throw new CommandError(`解析合并后数据失败: ${message(error)}`);
      }
      const mergedStripped = stripVirtualNoteContent(db, tableName, value);
      operation = mergedStripped.data === null ? 'Delete' : 'Update';
      data = mergedStripped.data;
      virtualContentMd = mergedStripped.virtualContentMd;
      break;
    }
    default:
      throw new CommandError(`未知 resolution: ${resolution}`);
  }

  const { now, epochMs } = computeResolvedClock(db, tableName, recordId, [
    currentLocalSnapshot,
    recordedLocalSnapshot,
    recordedCloudSnapshot,
    data,
  ]);
  const desiredState = (current: DbJson | null): boolean => {
    if (operation === 'Delete') return current === null;
    if (data === null) return false;
    return current !== null && recordsSemanticallyEqualForSync(current, data)
      && (resolution !== 'merged' || matchesMergeBody(tableName, current, data));
  };

  if (desiredState(currentLocalSnapshot)) {
    markResolvedWithoutWrite(
      db,
      tableName,
      recordId,
      idColumn,
      resolution,
      expectedIds,
      operation,
      data,
      now,
      epochMs,
      virtualContentMd,
      localStripped.virtualContentMd,
      recordedLocalSnapshot,
      recordedCloudSnapshot,
      conflictCopyLabel,
      verifyMergeBaseline,
      cloudStripped.virtualContentMd,
    );
    return;
  }

  if (data !== null && isJsonObject(data) && tableHasColumn(db, tableName, 'updated_at')) {
    const current = data.updated_at;
    data.updated_at = timestampForColumn(db, tableName, 'updated_at', now, epochMs, current);
  }

  const change: EngineChange = {
    table_name: tableName,
    record_id: recordId,
    operation,
    data,
    changed_at: now,
    change_log_id: null,
    database_name: databaseName,
    suppress_change_log: false,
    source_device_id: null,
    source_seq: null,
  };

  const historyBatchId = newBatchId();
  const preflightSnapshot = currentLocalSnapshot;
  let tempWriteGrantTokens: string[] = [];
  let capturedLocalNoteBody: { body: string | null; isRawResourceData: boolean } = { body: null, isRawResourceData: false };
  let capturedLocalLinkedNote: Record<string, DbJson> | null = null;
  let applyResult;
  try {
    applyResult = applyDownloadedChangesForceExactWithHooks(
      db,
      [change],
      { deviceId: '', idColumnMap },
      {
        preflight(tx) {
          const latest = getRecordData(tx, tableName, recordId, idColumn) as DbJson | null;
          verifyMergeBaseline?.(tx, latest);
          if (!jsonEquals(latest, preflightSnapshot)) {
            throw new SyncError('Database error: 本地记录在提交冲突决策前发生变化');
          }
          if (resolution === 'keep_both') {
            const localDrifted = !snapshotMatchesForConflictCheck(latest, recordedLocalSnapshot);
            const liveLocalSnapshot = isJsonObject(latest) ? latest : recordedLocalSnapshot;
            capturedLocalNoteBody = captureLocalNoteBodyBeforeOverwrite(
              tx,
              tableName,
              recordId,
              localDrifted ? null : localStripped.virtualContentMd,
              liveLocalSnapshot,
              recordedCloudSnapshot,
              localDrifted,
            );
            capturedLocalLinkedNote = captureLocalLinkedNoteConflictBeforeOverwrite(tx, tableName, recordId);
          }
          snapshotRecordWithData(tx, historyBatchId, REASON_CONFLICT_RESOLVE, tableName, recordId, latest as never);
          tempWriteGrantTokens = acquireTemporaryNoteWriteGrants(tx, tableName, recordId);
          if (
            tableName === 'notes'
            && operation !== 'Delete'
            && isJsonObject(data)
            && typeof data.resource_id === 'string'
          ) {
            materializeMissingNoteResourceBeforeUpsert(
              tx,
              recordId,
              data.resource_id,
              resolution,
              virtualContentMd,
              now,
              epochMs,
              resolution === 'keep_local' && isJsonObject(recordedLocalSnapshot)
                && typeof recordedLocalSnapshot.resource_id === 'string' ? recordedLocalSnapshot.resource_id : null,
            );
          }
        },
        finalize(tx, result) {
          if (result.success_count === 0) {
            releaseTemporaryNoteWriteGrants(tx, tempWriteGrantTokens);
            throw new SyncError('Database error: 冲突决策未写入任何业务记录');
          }
          if (operation !== 'Delete') {
            ensurePendingChangeLog(tx, tableName, recordId, 'UPDATE', now);
          }
          const liveLocalForCopy = isJsonObject(preflightSnapshot)
            ? preflightSnapshot
            : recordedLocalSnapshot;
          if (resolution === 'keep_both' && tableName === 'resources' && isJsonObject(liveLocalForCopy)) {
            createLocalConflictCopy(
              tx,
              tableName,
              recordId,
              idColumn,
              now,
              epochMs,
              liveLocalForCopy,
              capturedLocalNoteBody,
              capturedLocalLinkedNote,
              conflictCopyLabel,
            );
          }
          synchronizePairedNoteAndResource(
            tx,
            tableName,
            recordId,
            resolution,
            now,
            epochMs,
            virtualContentMd,
            resolution === 'keep_local' ? recordedLocalSnapshot : liveLocalForCopy,
            recordedCloudSnapshot,
            cloudStripped.virtualContentMd,
            preflightSnapshot,
          );
          if (resolution === 'keep_both' && tableName !== 'resources' && isJsonObject(liveLocalForCopy)) {
            createLocalConflictCopy(
              tx,
              tableName,
              recordId,
              idColumn,
              now,
              epochMs,
              liveLocalForCopy,
              capturedLocalNoteBody,
              capturedLocalLinkedNote,
              conflictCopyLabel,
            );
          }
          releaseTemporaryNoteWriteGrants(tx, tempWriteGrantTokens);
          const latestIds = unresolvedConflictIds(tx, tableName, recordId);
          if (latestIds.length !== expectedIds.length || latestIds.some((id, index) => id !== expectedIds[index])) {
            throw new SyncError('Database error: 冲突 generation 在提交前发生变化');
          }
          for (const conflictId of expectedIds) {
            let updated;
            try {
              updated = markConflictResolved(tx, conflictId, tableName, recordId, now, resolution);
            } catch (error) {
              throw new SyncError(`Database error: 更新冲突状态失败: ${message(error)}`);
            }
            if (updated !== 1) throw new SyncError('Database error: 冲突状态在提交前发生变化');
          }
        },
      },
    );
  } catch (error) {
    throw new CommandError(`写回冲突解决失败: ${message(error)}`);
  }
  if (applyResult.success_count === 0) {
    throw new CommandError('冲突解决未写入任何记录，已拒绝标记为 resolved');
  }
}

function markResolvedWithoutWrite(
  db: DatabaseHandle,
  tableName: string,
  recordId: string,
  idColumn: string,
  resolution: string,
  expectedIds: readonly bigint[],
  operation: EngineChange['operation'],
  data: DbJson | null,
  now: string,
  epochMs: number,
  virtualContentMd: string | null,
  localVirtualContentMd: string | null,
  localSnapshot: DbJson | null,
  cloudSnapshot: DbJson | null,
  conflictCopyLabel = DEFAULT_CONFLICT_COPY_LABEL_ZH,
  verifyMergeBaseline: ((tx: SqlExecutor, latest: DbJson | null) => void) | undefined,
  cloudVirtualContentMd: string | null,
): void {
  try {
    db.transaction(tx => {
      const latestIds = unresolvedConflictIds(tx, tableName, recordId);
      if (latestIds.length !== expectedIds.length || latestIds.some((id, index) => id !== expectedIds[index])) {
        throw new CommandError('冲突已在后台变化，旧决策未执行；请刷新后重新确认');
      }
      const latest = getRecordData(tx, tableName, recordId, idColumn) as DbJson | null;
      verifyMergeBaseline?.(tx, latest);
      const stillDesired = operation === 'Delete'
        ? latest === null
        : data !== null && latest !== null && recordsSemanticallyEqualForSync(latest, data);
      if (!stillDesired) {
        throw new CommandError('本地记录在冲突确认期间已变化，请刷新后重新确认');
      }
      const capturedLocalNoteBody = resolution === 'keep_both'
        ? captureLocalNoteBodyBeforeOverwrite(
            tx,
            tableName,
            recordId,
            localVirtualContentMd,
            localSnapshot,
            cloudSnapshot,
          )
        : { body: null, isRawResourceData: false };
      const capturedLocalLinkedNote = resolution === 'keep_both'
        ? captureLocalLinkedNoteConflictBeforeOverwrite(tx, tableName, recordId)
        : null;
      if (resolution === 'keep_both') {
        snapshotRecordWithData(tx, newBatchId(), REASON_CONFLICT_RESOLVE, tableName, recordId, latest as never);
      }
      const tempTokens = acquireTemporaryNoteWriteGrants(tx, tableName, recordId);
      try {
        if (operation !== 'Delete') {
          bumpUpdatedAtAndLog(tx, tableName, recordId, now, epochMs);
        } else {
          ensurePendingChangeLog(tx, tableName, recordId, 'DELETE', now);
        }
        if (resolution === 'keep_both' && tableName === 'resources' && isJsonObject(localSnapshot)) {
          createLocalConflictCopy(
            tx,
            tableName,
            recordId,
            idColumn,
            now,
            epochMs,
            localSnapshot,
            capturedLocalNoteBody,
            capturedLocalLinkedNote,
            conflictCopyLabel,
          );
        }
        synchronizePairedNoteAndResource(
          tx,
          tableName,
          recordId,
          resolution,
          now,
          epochMs,
          virtualContentMd,
          localSnapshot,
          cloudSnapshot,
          cloudVirtualContentMd,
          latest,
        );
        if (resolution === 'keep_both' && tableName !== 'resources' && isJsonObject(localSnapshot)) {
          createLocalConflictCopy(
            tx,
            tableName,
            recordId,
            idColumn,
            now,
            epochMs,
            localSnapshot,
            capturedLocalNoteBody,
            capturedLocalLinkedNote,
            conflictCopyLabel,
          );
        }
      } finally {
        releaseTemporaryNoteWriteGrants(tx, tempTokens);
      }
      for (const conflictId of expectedIds) {
        let updated;
        try {
          updated = markConflictResolved(tx, conflictId, tableName, recordId, now, resolution);
        } catch (error) {
          throw new CommandError(`更新冲突状态失败: ${message(error)}`);
        }
        if (updated !== 1) throw new CommandError('冲突状态在提交前发生变化');
      }
    }, { behavior: 'immediate' });
  } catch (error) {
    if (error instanceof CommandError) throw error;
    throw new CommandError(`提交冲突标记事务失败: ${message(error)}`);
  }
}

export function rollbackSyncSnapshotBatch(
  storage: StorageService,
  databaseName: string,
  batchId: string,
) {
  const name = databases.find(value => value === databaseName);
  if (!name) throw new CommandError(`未知数据库: ${databaseName}`);
  let db: DatabaseHandle;
  try {
    db = open(storage, name);
  } catch (error) {
    throw new CommandError(`打开数据库 ${databaseName} 失败: ${message(error)}`);
  }
  try {
    let outcome;
    try {
      outcome = rollbackBatch(db, batchId, buildIdColumnMap(), databaseName);
    } catch (error) {
      throw new CommandError(`回退快照批次失败: ${message(error)}`);
    }
    return {
      batch_id: outcome.batch_id,
      restored: outcome.restored,
      deleted: outcome.deleted,
      skipped: outcome.skipped,
      undo_batch_id: outcome.undo_batch_id,
    };
  } finally {
    storage.close(db);
  }
}
