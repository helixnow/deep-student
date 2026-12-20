import { CommandError } from '../../../../kernel/api.ts';
import type { CoordinatedDatabaseName, DatabaseHandle, SqlExecutor, StorageService } from '../../../../platform/storage/api.ts';
import { rustTrim } from '../../../../platform/util/index.ts';
import { dbJsonEquals, isJsonObject, parseJsonLossless, stringifyJsonLossless, type DbJson } from '../../../../platform/util/lossless-json.ts';
import { dirname } from '../../../../platform/util/path.ts';
import { applyDownloadedChangesForceExactWithHooks, repairResolvedFilePlacement } from '../../repository/apply.ts';
import { hasPendingAnswerDeletion, laterActivity, type AnswerDecision } from '../../repository/answer-decisions.ts';
import { questionAnswerMerge } from '../../repository/question-answer-merge.ts';
import { resolveFilePurge } from '../../repository/file-purge-conflict.ts';
import { resolveCascadeDecision } from '../../repository/cascade-decisions.ts';
import { cascadeDatabase, cascadeMarker, cascadeSnapshot, softCascade } from '../../repository/cascade-members.ts';
import { localReviewSnapshot, pendingReviewCard, settleReviewDecision, splitReviewSnapshot } from '../../repository/review-conflicts.ts';
import { saveConflictRecord } from '../../repository/conflict-resolver.ts';
import { readPersistedHlcFloorMs } from '../../repository/apply-record.ts';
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
  readInsightConflictSource,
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
import { latestConflictSideData, listUnresolvedConflictIds, markConflictResolved, pendingAnswerDecisions, unresolvedSnapshots } from '../../repository/conflicts.ts';
import { rollbackBatch, snapshotRecordWithData } from '../../repository/history.ts';
import { pairedNoteFormat, validateNoteFormatDecision } from '../../repository/note-format-decisions.ts';
import { getRecordData, recordsSemanticallyEqualForSync, stampPublishedRecord } from '../../repository/record-data.ts';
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
  recomputeMastery?: (tx: SqlExecutor) => void;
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

const conflictChanged = '[E_SYNC_CONFLICT_CHANGED] 冲突已在后台变化，旧决策未执行；请刷新后重新确认';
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
): { data_json: string | null; answer_merge_json?: string } {
  const name = databases.find(value => value === databaseName);
  if (!name) throw new CommandError(`未知数据库: ${databaseName}`);
  const db = open(storage, name);
  try {
    return db.transaction(tx => {
      if (unresolvedConflictIds(tx, tableName, recordId).length === 0) {
        throw new CommandError(conflictChanged);
      }
      const current = getRecordData(tx, tableName, recordId, buildIdColumnMap().get(tableName) ?? 'id');
      if (cascadeDatabase(tableName) === name && current !== null) {
        const raw = latestConflictSideData(tx, tableName, recordId, 'local');
        const local = raw && parseSnapshot(raw, '本地');
        if (isJsonObject(local) && isJsonObject(local[cascadeMarker])) {
          const cloud = latestConflictSideData(tx, tableName, recordId, 'cloud');
          const reversible = !!cloud && softCascade(tableName, parseSnapshot(cloud, '云端'));
          return { data_json: stringifyJsonLossless(cascadeSnapshot(tx, tableName, recordId, current, undefined, reversible, local).data, true) };
        }
      }
      if (name === 'mistakes' && tableName === 'anki_cards' && current !== null) {
        const raw = latestConflictSideData(tx, tableName, recordId, 'local');
        if (raw && splitReviewSnapshot(parseSnapshot(raw, '本地')).review !== undefined) {
          return { data_json: stringifyJsonLossless(localReviewSnapshot(tx, recordId, current), true) };
        }
      }
      if (name === 'vfs' && tableName === 'questions' && current !== null) {
        const proposal = questionAnswerMerge(tx, recordId, current);
        if (proposal) return { data_json: stringifyJsonLossless(current, true), answer_merge_json: proposal };
      }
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
    const conflictCopyLabel = resolution === 'keep_both' || (name === 'vfs' && tableName === 'files' && resolution === 'keep_local')
      ? resolveConflictCopyLabel(storage, db, name, options)
      : DEFAULT_CONFLICT_COPY_LABEL_ZH;
    resolveOnDatabase(db, name, tableName, recordId, resolution, mergedDataJson, expectedIds, conflictCopyLabel,
      options?.expectedLocalDataJson, name === 'vfs' ? options?.recomputeMastery : undefined);
  } finally {
    storage.close(db);
  }
}

function resolveGrade(
  db: DatabaseHandle, choice: AnswerDecision, resolution: string, expected: readonly bigint[],
  expectedLocalDataJson?: string | null, recomputeMastery?: (tx: SqlExecutor) => void,
) {
  if (resolution !== 'keep_local' && resolution !== 'keep_cloud') throw new CommandError(conflictChanged);
  const matchesIds = (group: AnswerDecision) => {
    const ids = group.flatMap(item => item.ids);
    return ids.length === expected.length && ids.every(id => expected.includes(id));
  };
  if (!matchesIds(choice)) throw new CommandError(conflictChanged);
  const later = laterActivity(db, choice);
  if (later?.baseline !== (expectedLocalDataJson ?? undefined) ||
    (later && resolution === 'keep_cloud' && !later.cloudQuestion)) throw new CommandError(conflictChanged);
  // A reset logs the physical DELETE on the submission, not the question.
  // One decision must outrank every member's tombstones, even within the
  // same second as a legacy SQLite DELETE.
  const snapshots = [{ updated_at: readPersistedHlcFloorMs(db) }, later?.question, ...choice.flatMap(item => [item.local, item.cloud])];
  const { now, epochMs } = choice.map(item => computeResolvedClock(db, item.table, item.id, snapshots))
    .reduce((a, b) => a.epochMs >= b.epochMs ? a : b);
  const validate = (tx: SqlExecutor) => {
    if (!pendingAnswerDecisions(tx).some(matchesIds) || laterActivity(tx, choice)?.baseline !== later?.baseline) {
      throw new CommandError(conflictChanged);
    }
  };
  const finish = (tx: SqlExecutor) => {
    for (const item of choice) {
      for (const id of item.ids) {
        if (markConflictResolved(tx, id, item.table, item.id, now, resolution) !== 1) throw new CommandError(conflictChanged);
      }
    }
    recomputeMastery?.(tx);
  };
  if (later && resolution === 'keep_local') {
    db.transaction(tx => {
      validate(tx);
      for (const item of choice) {
        if (getRecordData(tx, item.table, item.id, 'id') !== null) {
          bumpUpdatedAtAndLog(tx, item.table, item.id, now, epochMs);
        } else if (!hasPendingAnswerDeletion(tx, item)) {
          // Missing data is not permission to propagate a new deletion.
          throw new CommandError(conflictChanged);
        }
      }
      finish(tx);
    }, { behavior: 'immediate' });
    return;
  }
  const changes = choice.map<EngineChange>(item => {
    const data = { ...(item === choice[0] && later?.cloudQuestion ? later.cloudQuestion
      : resolution === 'keep_local' ? item.local : item.cloud) };
    if (tableHasColumn(db, item.table, 'updated_at')) {
      data.updated_at = timestampForColumn(db, item.table, 'updated_at', now, epochMs, data.updated_at);
    }
    return { table_name: item.table, record_id: item.id, operation: 'Update', data,
      database_name: 'vfs', changed_at: now, suppress_change_log: false };
  });
  const batch = newBatchId();
  try {
    applyDownloadedChangesForceExactWithHooks(db, changes, { deviceId: '', idColumnMap: buildIdColumnMap() }, {
      preflight(tx) {
        validate(tx);
        for (const item of choice) {
          const current = getRecordData(tx, item.table, item.id, 'id');
          if (!later && !snapshotMatchesForConflictCheck(current, item.local) && !snapshotMatchesForConflictCheck(current, item.cloud)) {
            throw new CommandError(conflictChanged);
          }
          snapshotRecordWithData(tx, batch, REASON_CONFLICT_RESOLVE, item.table, item.id, current);
        }
      },
      finalize(tx) {
        for (const [index, item] of choice.entries()) {
          const live = getRecordData(tx, item.table, item.id, 'id');
          const selected = changes[index]!.data;
          if (!isJsonObject(live) || !isJsonObject(selected) || !recordsSemanticallyEqualForSync(live, selected, item.table)) {
            throw new CommandError(conflictChanged);
          }
          // Equal local rows are deliberately skipped by the apply engine.
          // Their winning clock must still advance for the next round.
          if (!dbJsonEquals(live.updated_at, selected.updated_at)) bumpUpdatedAtAndLog(tx, item.table, item.id, now, epochMs);
          else ensurePendingChangeLog(tx, item.table, item.id, 'UPDATE', now);
        }
        finish(tx);
      },
    });
  } catch (error) {
    if (error instanceof CommandError) throw error;
    throw new CommandError(`写回作答冲突失败: ${message(error)}`);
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
  recomputeMastery?: (tx: SqlExecutor) => void,
): void {
  if (databaseName === 'vfs' && ['questions', 'answer_submissions', 'mastery_events'].includes(tableName)) {
    const grade = pendingAnswerDecisions(db).find(group => group.some(item => item.table === tableName && item.id === recordId));
    if (grade) {
      // Reject stale clients choosing a single row or omitting linked snapshots.
      if (tableName !== 'questions') throw new CommandError(conflictChanged);
      return resolveGrade(db, grade, resolution, expectedIds, expectedLocalDataJson, recomputeMastery);
    }
  }
  const mergeAnswers = resolution === 'merge_answers';
  if (mergeAnswers) {
    if (databaseName !== 'vfs' || tableName !== 'questions' || !expectedLocalDataJson || !mergedDataJson) {
      throw new CommandError(mergeBaselineChanged);
    }
    resolution = 'merged';
  }
  const currentIds = unresolvedConflictIds(db, tableName, recordId);
  if (currentIds.length !== expectedIds.length || currentIds.some((id, index) => id !== expectedIds[index])) {
    throw new CommandError(conflictChanged);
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
  if (cascadeDatabase(tableName) === databaseName
      && [parsedLocalRaw, parsedCloudRaw].some(side => isJsonObject(side) && isJsonObject(side[cascadeMarker]))) {
    try { resolveCascadeDecision(db, tableName, recordId, resolution, expectedIds); }
    catch (error) { throw new CommandError(message(error)); }
    return;
  }
  if (databaseName === 'vfs' && tableName === 'files' && unresolvedSnapshots(db, tableName, recordId).some(row => {
    if (row.side !== 'local') return false;
    const local = parseSnapshot(row.data_json, '本地');
    return isJsonObject(local) && Object.hasOwn(local, '__sync_file_purge');
  })) {
    try { resolveFilePurge(db, recordId, resolution, expectedIds, conflictCopyLabel); }
    catch (error) { throw new CommandError(`处理文件删除冲突失败: ${message(error)}`); }
    return;
  }
  const review = databaseName === 'mistakes' && tableName === 'anki_cards'
    ? pendingReviewCard(db, recordId, resolution) : undefined;
  const localReview = review && splitReviewSnapshot(parsedLocalRaw);
  const cloudReview = review && splitReviewSnapshot(parsedCloudRaw);
  const localStripped = stripVirtualNoteContent(db, tableName, localReview ? localReview.data : parsedLocalRaw);
  const cloudStripped = stripVirtualNoteContent(db, tableName, cloudReview ? cloudReview.data : parsedCloudRaw);
  const recordedLocalSnapshot = localStripped.data;
  const recordedCloudSnapshot = cloudStripped.data;
  const matchesSide = (latest: DbJson | null, live: DbJson | null, side: 'local' | 'cloud') =>
    snapshotMatchesForConflictCheck(latest, side === 'local' ? recordedLocalSnapshot : recordedCloudSnapshot)
      && matchesMergeBody(tableName, live, side === 'local' ? parsedLocalRaw : parsedCloudRaw);

  let operation: EngineChange['operation'];
  let data: DbJson | null;
  let virtualContentMd: string | null = null;
  let prepareResolution: ((tx: SqlExecutor, latest: DbJson | null) => void) | undefined;
  const reviewStillCurrent = (tx: SqlExecutor, latest: DbJson | null) =>
    !review || jsonEquals(localReview?.review, splitReviewSnapshot(localReviewSnapshot(tx, recordId, latest)).review);
  if (!reviewStillCurrent(db, currentLocalSnapshot)) {
    // The card text does not change when the learner rates or undoes a
    // review. Renew the local side before refusing the stale decision.
    db.transaction(tx => {
      const sides = unresolvedSnapshots(tx, tableName, recordId);
      const old = sides.find(row => row.side === 'local');
      if (!old || sides.length !== expectedIds.length || sides.some(row => !expectedIds.includes(row.id))) return;
      const latest = getRecordData(tx, tableName, recordId, idColumn);
      if (reviewStillCurrent(tx, latest)) return;
      markConflictResolved(tx, old.id, tableName, recordId, new Date().toISOString(), 'superseded_by_review');
      saveConflictRecord(tx, { table_name: tableName, record_id: recordId, side: 'Local',
        data: localReviewSnapshot(tx, recordId, latest), winning_device_id: old.winning_device_id, losing_device_id: old.losing_device_id });
    }, { behavior: 'immediate' });
    throw new CommandError(conflictChanged);
  }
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
      prepareResolution = (tx, latest) => {
        const live = withNoteBody(tx, tableName, latest, readLinkedNoteResource(tx, tableName, latest));
        if (!matchesSide(latest, live, 'local') && !matchesSide(latest, live, 'cloud')) {
          throw new CommandError('本地记录在冲突生成后已再次变化，拒绝用旧冲突覆盖；请重新同步或手动合并');
        }
      };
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
      // Clone before the parent changes so self references and formats still
      // describe the local body. Both resolution paths run inside a transaction.
      prepareResolution = (tx, latest) => {
        const live = withNoteBody(tx, tableName, latest, readLinkedNoteResource(tx, tableName, latest));
        const drifted = !matchesSide(latest, live, 'local') && !matchesSide(latest, live, 'cloud');
        const local = drifted && isJsonObject(latest) ? latest : recordedLocalSnapshot;
        if (!isJsonObject(local)) throw new CommandError('本地记录已不存在，无法保留两者');
        const body = captureLocalNoteBodyBeforeOverwrite(
          tx, tableName, recordId, drifted ? null : localStripped.virtualContentMd,
          local, recordedCloudSnapshot, drifted,
        );
        const linkedNote = captureLocalLinkedNoteConflictBeforeOverwrite(tx, tableName, recordId);
        createLocalConflictCopy(tx, tableName, recordId, idColumn, now, epochMs, local, body, linkedNote, conflictCopyLabel);

        // More than two writers can contribute to one generation. Never mark a
        // distinct additional version resolved without preserving it first.
        const retained = [parsedCloudRaw, parsedLocalRaw, live];
        for (const row of unresolvedSnapshots(tx, tableName, recordId)) {
          const snapshot = parseSnapshot(row.data_json, row.side === 'local' ? '本地' : '云端');
          if (retained.some(value => snapshotMatchesForConflictCheck(value, snapshot)
            && matchesMergeBody(tableName, value, snapshot))) continue;
          const extra = stripVirtualNoteContent(tx, tableName, snapshot);
          if (!isJsonObject(extra.data)) throw new CommandError('冲突中含有删除版本，无法保留两者');
          const raw = isJsonObject(snapshot) ? snapshot[NOTE_RESOURCE_BASELINE_FIELD] : null;
          const content = typeof raw === 'string' ? { body: raw, isRawResourceData: true }
            : { body: extra.virtualContentMd, isRawResourceData: false };
          const label = row.side === 'cloud' && conflictCopyLabel === DEFAULT_CONFLICT_COPY_LABEL_ZH
            ? '云端冲突副本' : conflictCopyLabel;
          createLocalConflictCopy(tx, tableName, recordId, idColumn, now, epochMs, extra.data, content, null, label);
          retained.push(snapshot);
        }
      };
      break;
    }
    case 'merged': {
      if (mergedDataJson === null) {
        throw new CommandError("resolution='merged' 时必须提供 merged_data_json");
      }
      const originalResource = readLinkedNoteResource(db, tableName, currentLocalSnapshot);
      const expected = typeof expectedLocalDataJson === 'string' ? parseSnapshot(expectedLocalDataJson, '合并基线') : null;
      prepareResolution = (tx, latest) => {
        // An answer can arrive without another write to the question row.
        if (mergeAnswers && questionAnswerMerge(tx, recordId, latest) !== mergedDataJson) {
          throw new CommandError(mergeBaselineChanged);
        }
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

  if (review) {
    const prepare = prepareResolution;
    prepareResolution = (tx, latest) => {
      if (!reviewStillCurrent(tx, latest)) throw new CommandError('[E_SYNC_CONFLICT_CHANGED] 复习记录已变化，旧决策未执行；请刷新后重新确认');
      prepare?.(tx, latest);
    };
  }
  const recordClock = computeResolvedClock(db, tableName, recordId, [
    review ? { updated_at: review.changed_at, deleted_at: review.resetAt ?? null } : null,
    review ? { updated_at: readPersistedHlcFloorMs(db) } : null,
    localReview?.review, cloudReview?.review,
    currentLocalSnapshot,
    recordedLocalSnapshot,
    recordedCloudSnapshot,
    data,
  ]);
  // A local reset leaves the DELETE on the previous state, not on the
  // card. The user's decision must also supersede that tombstone.
  const stateClock = review?.stateId && computeResolvedClock(db, 'fsrs_card_states', review.stateId, []);
  const { now, epochMs } = stateClock && stateClock.epochMs > recordClock.epochMs ? stateClock : recordClock;
  if (databaseName === 'vfs' && tableName === 'files' && (resolution === 'keep_local' || resolution === 'keep_cloud')
    && isJsonObject(data) && data.deleted_at == null && isJsonObject(recordedCloudSnapshot)
    && data.sha256 === recordedCloudSnapshot.sha256) {
    const validate = prepareResolution;
    prepareResolution = (tx, latest) => {
      validate?.(tx, latest);
      repairResolvedFilePlacement(tx, recordId, recordedCloudSnapshot, now);
    };
  }
  if (databaseName === 'vfs' && tableName === 'insights' && isJsonObject(data)
      && data.deleted_at == null && data.current_revision_id != null) {
    const prepare = prepareResolution;
    const selected = data;
    prepareResolution = (tx, latest) => {
      readInsightConflictSource(tx, recordId, selected);
      prepare?.(tx, latest);
    };
  }
  if (databaseName === 'vfs' && tableName === 'note_document_formats') {
    const prepare = prepareResolution;
    prepareResolution = (tx, latest) => {
      validateNoteFormatDecision(tx, recordId, data);
      prepare?.(tx, latest);
    };
  }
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
      recordedLocalSnapshot,
      recordedCloudSnapshot,
      prepareResolution,
      cloudStripped.virtualContentMd,
    );
    return;
  }

  if (data !== null && isJsonObject(data) && tableHasColumn(db, tableName, 'updated_at')) {
    stampPublishedRecord(tableName, data, timestampForColumn(db, tableName, 'updated_at', now, epochMs, data.updated_at));
  }

  const change: EngineChange = {
    table_name: tableName,
    record_id: recordId,
    operation,
    ...(operation === 'Delete' && resolution === 'keep_cloud' && review?.hard_delete ? { hard_delete: true } : {}),
    data,
    changed_at: now,
    change_log_id: null,
    database_name: databaseName,
    suppress_change_log: false,
    source_device_id: null,
    source_seq: null,
  };

  const historyBatchId = newBatchId();
  let formatDecision: ReturnType<typeof pairedNoteFormat>;
  const preflightSnapshot = currentLocalSnapshot;
  let tempWriteGrantTokens: string[] = [];
  let applyResult;
  try {
    applyResult = applyDownloadedChangesForceExactWithHooks(
      db,
      [change],
      { deviceId: '', idColumnMap },
      {
        preflight(tx) {
          const latest = getRecordData(tx, tableName, recordId, idColumn) as DbJson | null;
          prepareResolution?.(tx, latest);
          if (!jsonEquals(latest, preflightSnapshot)) {
            throw new SyncError('Database error: 本地记录在提交冲突决策前发生变化');
          }
          snapshotRecordWithData(tx, historyBatchId, REASON_CONFLICT_RESOLVE, tableName, recordId, latest);
          if (tableName === 'notes') {
            formatDecision = pairedNoteFormat(tx, recordId, resolution);
            if (formatDecision) snapshotRecordWithData(tx, historyBatchId, REASON_CONFLICT_RESOLVE,
              'note_document_formats', recordId, formatDecision.before);
          }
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
          const liveBeforeResolution = isJsonObject(preflightSnapshot)
            ? preflightSnapshot
            : recordedLocalSnapshot;
          synchronizePairedNoteAndResource(
            tx,
            tableName,
            recordId,
            resolution,
            now,
            epochMs,
            virtualContentMd,
            resolution === 'keep_local' ? recordedLocalSnapshot : liveBeforeResolution,
            recordedCloudSnapshot,
            cloudStripped.virtualContentMd,
            preflightSnapshot,
          );
          formatDecision?.apply(now);
          if (tableName === 'anki_cards') settleReviewDecision(tx, recordId, resolution, now, epochMs, historyBatchId);
          if (tableName === 'mastery_events') recomputeMastery?.(tx);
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
  localSnapshot: DbJson | null,
  cloudSnapshot: DbJson | null,
  prepareResolution: ((tx: SqlExecutor, latest: DbJson | null) => void) | undefined,
  cloudVirtualContentMd: string | null,
): void {
  try {
    db.transaction(tx => {
      const latestIds = unresolvedConflictIds(tx, tableName, recordId);
      if (latestIds.length !== expectedIds.length || latestIds.some((id, index) => id !== expectedIds[index])) {
        throw new CommandError(conflictChanged);
      }
      const latest = getRecordData(tx, tableName, recordId, idColumn) as DbJson | null;
      prepareResolution?.(tx, latest);
      const stillDesired = operation === 'Delete'
        ? latest === null
        : data !== null && latest !== null && recordsSemanticallyEqualForSync(latest, data);
      if (!stillDesired) {
        throw new CommandError('本地记录在冲突确认期间已变化，请刷新后重新确认');
      }
      const formatDecision = tableName === 'notes' ? pairedNoteFormat(tx, recordId, resolution) : undefined;
      if (resolution === 'keep_both') {
        const batchId = newBatchId();
        snapshotRecordWithData(tx, batchId, REASON_CONFLICT_RESOLVE, tableName, recordId, latest);
        if (formatDecision) snapshotRecordWithData(tx, batchId, REASON_CONFLICT_RESOLVE,
          'note_document_formats', recordId, formatDecision.before);
      }
      const tempTokens = acquireTemporaryNoteWriteGrants(tx, tableName, recordId);
      try {
        if (operation !== 'Delete') {
          bumpUpdatedAtAndLog(tx, tableName, recordId, now, epochMs);
        } else {
          ensurePendingChangeLog(tx, tableName, recordId, 'DELETE', now);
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
        formatDecision?.apply(now);
        if (tableName === 'anki_cards') settleReviewDecision(tx, recordId, resolution, now, epochMs, newBatchId());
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
  recomputeMastery?: (tx: SqlExecutor) => void,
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
      outcome = rollbackBatch(db, batchId, buildIdColumnMap(), databaseName, recomputeMastery);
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
