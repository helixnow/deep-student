import { forgetRestoredKey, restoredLocalKeys } from './restored-source.ts';
import { restoredReplays } from './restored-replays.ts';
import type { DatabaseHandle, SqlExecutor, SqlParam } from '../../../platform/storage/api.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { recordDeletionState, serializeSyncChange } from '../src/change-payload.ts';
import { getDefaultProfileMerger, mergeField, fieldMergeColumnsForTable } from '../src/field-merge.ts';
import { ClockDriftSuspectedError, SyncError } from '../src/errors.ts';
import { syncClassificationRegistry } from '../src/classification.ts';
import { MAX_DRIFT_MS } from '../src/hlc.ts';
import { isJsonFloat, isJsonObject, JsonFloat, parseJsonLossless, stringifyJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import { compareLwwTimestamps, compareTimestamps, lwwDevicePair, lwwTimestampMillis, timestampValueToLwwString } from '../src/lww.ts';
import { recomputeTodoCompletedPomodorosIfRelevant } from './pomodoro-counts.ts';
import { snapshotRecordWithData } from './history.ts';
import { newBatchId, REASON_POLICY_OVERRIDE } from '../src/history.ts';
import { canonicalizeSyncValueForCompare, getRecordData, normalizeSqliteSecondDeleteTimestamp, recordsSemanticallyEqualForSync, SYNC_FIELD_DELTAS_KEY } from './record-data.ts';
import { isProtectedSyncTable } from '../src/classification.ts';
import { computeConflictDataHash, saveConflictRecord, ensureConflictTable, localHasUnsyncedChange, resolveOne } from './conflict-resolver.ts';
import { isNoteSelfReference, noteResourceBodyFields } from './conflict-copy.ts';
import { markConflictResolved } from './conflicts.ts';
import { hasInstallationDeck } from './snapshot-scope.ts';
import {
  allSafe,
  buildPrimaryKeyPredicate,
  columnDeclaredType,
  ensureTableAllowedAndExists,
  getTableColumns,
  isLocalDerivedSyncColumn,
  jsonValueToAliasKey,
  jsonValueToSqlParam,
  logicalRecordId,
  parseRecordKeyValues,
  pluckSafe,
  primaryKeyColumns,
  quoteIdentifier,
  rowToJson,
  selectWithTypes,
  syncCompositeKeyColumns,
  tableColumnNames,
  tableExists,
  tableHasColumn,
  tableInfo,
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
} from './apply-shared.ts';
import { applySingleChange, publicationInstantKey, saveOpaqueDeleteUpsertConflict, suppressDownloadedEcho, upsertBlockedByDeleteVersion, upsertPublicationOrder } from './apply-record.ts';
import { restoredReviewDeletes } from './review-conflicts.ts';
import { chatCreationTime, isIncompleteUpsert, orderedChangesForApply, replayUpsertTime,
  shouldSkipShadowedIncompleteUpsert, withPublishedChatTime } from './apply-order.ts';
import {
  ensureQuarantineTable,
  clearMatchingQuarantine,
  isTransientApplyError,
  PENDING_NOTE_HISTORY,
  quarantineChange,
} from './apply-quarantine.ts';
import { collectPendingLocalChangeKeys, pendingLocalKeyMatches, incompleteUpsertsShadowedByDelete, recordApplyFailure } from './apply-batch.ts';
import { buildForeignKeyChildMap, collectForeignKeyViolationSet, fkBatchCheckTables, validateNoNewFkViolations } from './apply-fk.ts';
import { changeLogMaxId, recomputeDerivedRefCountsIfRelevant, withBlobDeleteGuard } from './apply-refcounts.ts';
import { persistIdAliases, prepareDownloadAliases, prepareIndependentFileSplit, reconcileQueuedInsightJob, remapChangeWithAliases } from './apply-id-aliases.ts';
import { v5HeadCommitHoldCheck } from './v5-head-commit.ts';
import { checkPendingFilePurges, deferFilePurge } from './file-purge-conflict.ts';
import { checkOfflineImport } from './transfer-guard.ts';
import { assertNoPendingCascadeEdit } from './cascade-guard.ts';
import { restoredCascadeDeletes } from './cascade-decisions.ts';
import { prepareMasteryReplay } from './mastery-replays.ts';
import { gradeBeforeReplayedReset, questionsBeforeReplayedReset, repeatedAttemptClock, repeatedQuestionAttempts } from './question-replays.ts';

export interface ConflictAwareApplyResult {
  applied: number;
  rejected: number;
  conflicts_saved: number;
  conflicts_by_table: Record<string, number>;
  deferred_by_head?: true;
}

export interface ConflictGuardOptions {
  policy: 'KeepCloud' | 'KeepLocal' | 'KeepLatest';
  extraPendingLocalKeys?: ReadonlySet<string>;
  cloudDeviceId?: string | null;
  localDeviceId?: string | null;
  historyBatchId?: string | null;
  /** Live sync mode: keep active local conflicting record intact in DB until user resolves in UI. */
  deferConflictingOverwrite?: boolean;
  offlineImport?: boolean;
  retainedFiles?: ReadonlyMap<string, EngineChange>;
  onDeferredConflict?: (key: string) => void;
}

/** `fold_safe_field_merge_into_local`（mod.rs:8477）。 */
export function foldSafeFieldMergeIntoLocal(
  db: SqlExecutor,
  change: EngineChange,
  policy: ConflictGuardOptions['policy'],
): boolean {
  if (policy !== 'KeepLatest') return false;
  if (change.operation === 'Delete' || change.data === null || !isJsonObject(change.data)) return false;
  const picklist = fieldMergeColumnsForTable(change.table_name);
  if (picklist.length === 0) return false;

  const pkColumns = primaryKeyColumns(db, change.table_name);
  const pkValues = parseRecordKeyValues(change.table_name, change.record_id, pkColumns);
  const predicate = buildPrimaryKeyPredicate(pkColumns, 2);
  const local = getRecordData(db, change.table_name, change.record_id, pkColumns[0] ?? 'id');
  if (local === null || !isJsonObject(local)) return false;

  let folded = false;
  for (const column of picklist) {
    if (!tableHasColumn(db, change.table_name, column)) continue;
    const remote = change.data[column];
    const original = local[column];
    if (remote === undefined || remote === null) continue;
    const [merged, wasMerged, mergeConflict] = mergeField(
      change.table_name,
      column,
      original as never,
      remote as never,
    );
    // [R04] 比较前先 canonicalize：SQLite TEXT 里的 '["a","b"]' 与合并产物
    // Array(["a","b"]) 语义等价，不得产生空转 UPDATE（触发器会记 pending）。
    if (!wasMerged
      || mergeConflict
      || stringifyJsonLossless(canonicalizeSyncValueForCompare(merged as DbJson, 'column'))
        === stringifyJsonLossless(canonicalizeSyncValueForCompare(original as DbJson, 'column'))) {
      continue;
    }
    const value = jsonValueToSqlParam(merged as DbJson);
    if (value === undefined) continue;
    let affected;
    try {
      affected = db.run(
        `UPDATE ${quoteIdentifier(change.table_name)} SET ${quoteIdentifier(column)} = ?1 WHERE ${predicate}`,
        [value, ...pkValues],
      ).changes;
    } catch (error) {
      databaseError(`冲突败方安全字段折叠写入失败: ${change.table_name}.${column} ${message(error)}`);
    }
    if (affected !== 1) {
      databaseError(`字段级合并未命中目标记录: ${change.table_name}.${column} record_id=${change.record_id}`);
    }
    folded = true;
  }
  return folded;
}

function extractNoteBodyFields(db: SqlExecutor, raw: DbJson | undefined): Record<string, DbJson> | null {
  if (typeof raw === 'string') return noteResourceBodyFields(db, raw);
  if (isJsonObject(raw)) {
    for (const key of ['content_md', 'data', 'content', 'body', 'markdown', 'text']) {
      if (typeof raw[key] === 'string') return { content_md: raw[key] };
    }
  }
  return null;
}

function readResourceBodyFromDb(db: SqlExecutor, resourceId: string): Record<string, DbJson> | null {
  if (!resourceId || !tableExists(db, 'resources')) return null;
  try {
    const row = db.get<{ data: string | null }>('SELECT data FROM resources WHERE id = ?1', [resourceId]);
    return extractNoteBodyFields(db, row?.data);
  } catch {
    return null;
  }
}

function enrichNoteSnapshotWithBody(
  db: SqlExecutor,
  snapshot: DbJson,
  batchResourcesById: ReadonlyMap<string, EngineChange>,
  isCloudSide: boolean,
): DbJson {
  if (!isJsonObject(snapshot) || tableHasColumn(db, 'notes', 'content_md')) return snapshot;
  if (typeof snapshot.content_md === 'string') return snapshot;
  const resourceId = typeof snapshot.resource_id === 'string' ? snapshot.resource_id : null;
  if (!resourceId) return snapshot;
  const incoming = isCloudSide ? batchResourcesById.get(resourceId)?.data : null;
  const incomingBody = isJsonObject(incoming) ? extractNoteBodyFields(db, incoming.data ?? incoming) : null;
  const body = incomingBody ?? readResourceBodyFromDb(db, resourceId);
  return body !== null ? { ...snapshot, ...body } : snapshot;
}

/** A writer can receive both an older edit and a subsequent resolution in
 * one pull. Only retire new, cloud-only conflicts whose actual content the
 * resolving writer included in immutable, successfully persisted history.
 * A timestamp alone cannot distinguish a replay from an independent edit. */
function resolveArchivedNoteReplays(
  tx: SqlExecutor, ordered: readonly EngineChange[], resourcesByWriter: ReadonlyMap<string, ReadonlyMap<string, EngineChange>>,
  afterId: bigint,
): void {
  const stale = allSafe(tx, `SELECT id,table_name,record_id,data_json,losing_device_id FROM __sync_conflicts c
    WHERE id>?1 AND resolved_at IS NULL AND side='cloud' AND winning_device_id IS NULL
      AND table_name IN ('notes','note_learning_relations')
      AND NOT EXISTS (SELECT 1 FROM __sync_conflicts p WHERE p.table_name=c.table_name AND p.record_id=c.record_id
        AND p.resolved_at IS NULL AND (p.side='local' OR p.id<=?1))
    ORDER BY id`, [afterId]);
  if (!stale.length) return;
  const latest = new Map<string, EngineChange>();
  const revisions = new Map<string, EngineChange[]>();
  for (const change of ordered) {
    if (change.table_name === 'notes') latest.set(change.record_id, change);
    if (change.table_name !== 'note_document_revisions' || !isJsonObject(change.data)
      || typeof change.data.note_id !== 'string') continue;
    const rows = revisions.get(change.data.note_id) ?? [];
    rows.push(change);
    revisions.set(change.data.note_id, rows);
  }
  const restored = new Map<string, string>();
  const now = new Date().toISOString();
  const same = (a: DbJson, b: DbJson) => recordsSemanticallyEqualForSync(a, b) && recordsSemanticallyEqualForSync(b, a);
  for (const row of stale) {
    if (typeof row.id !== 'bigint' || typeof row.record_id !== 'string' || typeof row.data_json !== 'string'
      || typeof row.losing_device_id !== 'string' || !row.losing_device_id) continue;
    const previous = parseJsonLossless(row.data_json);
    if (!isJsonObject(previous) || typeof previous.resource_id !== 'string') continue;
    if (row.table_name === 'notes') {
      const newest = latest.get(row.record_id);
      const live = getRecordData(tx, 'notes', row.record_id, 'id');
      if (!newest?.source_device_id || !isJsonObject(newest.data) || !isJsonObject(live)
        || typeof live.resource_id !== 'string' || live.deleted_at != null || !same(live, newest.data)
        || !same(live, { ...previous, title: live.title ?? null, tags: live.tags ?? null, resource_id: live.resource_id })) continue;
      const older = toTimestampMillis(previous.updated_at);
      const newer = toTimestampMillis(newest.data.updated_at);
      if (older === null || newer === null || older >= newer) continue;
      const snapshot = enrichNoteSnapshotWithBody(tx, previous, resourcesByWriter.get(row.losing_device_id) ?? new Map(), true);
      if (!isJsonObject(snapshot) || typeof snapshot.content_md !== 'string') continue;
      const archived = revisions.get(row.record_id)?.some(revision => {
        if (revision.source_device_id !== newest.source_device_id || !isJsonObject(revision.data)
          || revision.data.content_md !== snapshot.content_md || revision.data.title !== previous.title
          || revision.data.tags_json !== previous.tags) return false;
        const saved = getRecordData(tx, 'note_document_revisions', revision.record_id, 'version_id');
        return isJsonObject(saved) && saved.note_id === previous.id && saved.content_md === snapshot.content_md
          && saved.title === previous.title && saved.tags_json === previous.tags;
      });
      if (!archived) continue;
      restored.set(keyOf(row.record_id, previous.resource_id), live.resource_id);
    } else {
      if (typeof previous.note_id !== 'string' || !isNoteSelfReference(previous, previous.resource_id)) continue;
      const resourceId = restored.get(keyOf(previous.note_id, previous.resource_id));
      const live = getRecordData(tx, 'note_learning_relations', row.record_id, 'id');
      if (!resourceId || !isJsonObject(live) || !same(live, { ...previous, resource_id: resourceId })) continue;
    }
    markConflictResolved(tx, row.id, String(row.table_name), row.record_id, now, 'archived_remote_revision');
  }
}

function localHasPendingForRecord(db: SqlExecutor, tableName: string, recordId: string): boolean {
  if (!tableExists(db, '__change_log')) return false;
  try {
    return Number(
      db.pluck<number | bigint>(
        'SELECT COUNT(*) FROM __change_log WHERE table_name = ?1 AND record_id = ?2 AND sync_version = 0',
        [tableName, recordId],
      ) ?? 0,
    ) > 0;
  } catch {
    return false;
  }
}

function hasUnresolvedConflictForRecord(db: SqlExecutor, tableName: string, recordId: string): boolean {
  if (!tableExists(db, '__sync_conflicts')) return false;
  try {
    return Number(
      db.pluck<number | bigint>(
        'SELECT COUNT(*) FROM __sync_conflicts WHERE table_name = ?1 AND record_id = ?2 AND resolved_at IS NULL',
        [tableName, recordId],
      ) ?? 0,
    ) > 0;
  } catch {
    return false;
  }
}

/** A prior active INSERT can collide with a different local card under the
 * partial unique index. If the same writer's next full row is that identical
 * card in Trash, insert the final row directly. Do not replay an intermediate
 * live version into the index or turn it into a restoration conflict. */
function cardInsertsFollowedByTrash(db: SqlExecutor, ordered: readonly EngineChange[]): Set<EngineChange> {
  const active = new Map<string, EngineChange>();
  const skipped = new Set<EngineChange>();
  for (const change of ordered) {
    if (change.table_name !== 'anki_cards') continue;
    const previous = active.get(change.record_id);
    active.delete(change.record_id);
    if (!change.source_device_id || !change.source_seq || !isJsonObject(change.data) || change.data.id !== change.record_id) continue;
    if (change.operation === 'Insert' && change.data.deleted_at == null) {
      active.set(change.record_id, change);
      continue;
    }
    if (change.operation !== 'Update' || change.data.deleted_at == null || !previous
        || previous.source_device_id !== change.source_device_id || !previous.source_seq
        || BigInt(previous.source_seq) >= BigInt(change.source_seq) || !isJsonObject(previous.data)) continue;
    const before = toTimestampMillis(previous.data.updated_at), after = toTimestampMillis(change.data.updated_at);
    const trashed = { ...previous.data, deleted_at: change.data.deleted_at };
    if (before !== null && after !== null && before < after
        && recordsSemanticallyEqualForSync(trashed, change.data) && recordsSemanticallyEqualForSync(change.data, trashed)
        && tableExists(db, 'anki_cards') && !db.get('SELECT 1 FROM anki_cards WHERE id=?1', [change.record_id])
        && !hasUnresolvedConflictForRecord(db, 'anki_cards', change.record_id)) skipped.add(previous);
  }
  return skipped;
}

/** Older writers could send consecutive edits at the exact same timestamp.
 * A higher shard sequence orders two active values only for the same writer
 * and the same row still on disk. Without that evidence keep both versions
 * for the user, independent of lexical payload order. */
function activePublicationTie(db: SqlExecutor, current: EngineChange, idColumn: string) {
  if (!current.source_device_id || !current.source_seq) return;
  const deleting = current.operation === 'Delete';
  if (deleting ? !hasUnresolvedConflictForRecord(db, current.table_name, current.record_id)
      : !isJsonObject(current.data) || current.data.deleted_at != null) return;
  const incoming = deleting ? normalizeSqliteSecondDeleteTimestamp(current.changed_at) : replayUpsertTime(current);
  if (!incoming || lwwTimestampMillis(incoming) === null) return;
  const live = getRecordData(db, current.table_name, current.record_id, idColumn);
  if (!isJsonObject(live) || live.deleted_at != null) return;
  const active = timestampValueToLwwString(live.updated_at) ?? chatCreationTime(current.table_name, live);
  if (!active || compareTimestamps(active, incoming) !== 0) return;
  const order = upsertPublicationOrder(db, current, live);
  // A replay of our active version's predecessor is not another candidate
  // for an unrelated, unresolved conflict.
  if (order !== undefined && order < 0) return;
  if (deleting) {
    // Dependency ordering puts purges after live edits. A purge must not
    // remove the active side of an exact-clock tie still awaiting a decision.
    return db.get(`SELECT 1 FROM __sync_conflicts WHERE table_name=?1 AND record_id=?2
      AND resolved_at IS NULL AND side='local' AND data_hash=?3`,
      [current.table_name, current.record_id, computeConflictDataHash(live)]) ? 'conflict' : undefined;
  }
  if (recordsSemanticallyEqualForSync(live, current.data)) return;
  // A fresh migration seed is not an independent edit competing against a
  // user-configured deck imported with the original installation timestamp.
  if (current.table_name === 'anki_decks' && current.record_id === 'deck_default'
      && live.updated_at === live.created_at && hasInstallationDeck(db)) return 'ordered';
  if (order && !hasUnresolvedConflictForRecord(db, current.table_name, current.record_id)) return;
  return 'conflict';
}

/** A JSON round trip on another client can turn e.g. elapsed_days=0.0
 * into 0. SQLite will return 0.0 on the next read. Compare these counters
 * as SQLite stores them without coercing unknown fields or large integers. */
function asStoredReviewNumbers(db: SqlExecutor, change: EngineChange): EngineChange {
  if ((change.table_name !== 'fsrs_card_states' && change.table_name !== 'fsrs_review_logs'
      && change.table_name !== 'fsrs7_log_memory' && change.table_name !== 'mastery_events')
      || !isJsonObject(change.data)) return change;
  let data: Record<string, DbJson> | undefined;
  for (const { name, declaredType } of tableInfo(db, change.table_name)) {
    if (declaredType.toUpperCase() !== 'REAL') continue;
    const value = change.data[name];
    if (typeof value === 'number' && Number.isSafeInteger(value)) {
      (data ??= { ...change.data })[name] = new JsonFloat(value);
    }
  }
  return data ? { ...change, data } : change;
}

function toTimestampMillis(value: DbJson | undefined): bigint | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const intVal = BigInt(Math.trunc(value));
    return intVal >= 100_000_000_000n ? intVal : intVal >= 1_000_000_000n ? intVal * 1000n : null;
  }
  if (typeof value === 'bigint') {
    return value >= 100_000_000_000n ? value : value >= 1_000_000_000n ? value * 1000n : null;
  }
  const lww = timestampValueToLwwString(value);
  return lww === null ? null : lwwTimestampMillis(lww);
}

/** A later rating advances the same live schedule. Its predecessor's grade
 * remains in the local review log. Never infer this for a manual change,
 * a reset or a replacement schedule. */
function laterRestoredRating(db: SqlExecutor, row: EngineChange): boolean {
  const cloud = row.data;
  if (row.table_name !== 'fsrs_card_states' || row.operation === 'Delete' || !isJsonObject(cloud)
      || cloud.deleted_at != null || !tableExists(db, 'fsrs_review_logs')) return false;
  const local = getRecordData(db, row.table_name, row.record_id, 'id');
  if (!isJsonObject(local) || local.deleted_at != null || ['id','anki_card_id','deck_id','suspended','buried_until_ms']
    .some(field => local[field] !== cloud[field])) return false;
  const before = toTimestampMillis(local.last_review_ms), after = toTimestampMillis(cloud.last_review_ms);
  return before !== null && after !== null && after > before && before === toTimestampMillis(local.updated_at)
    && after === toTimestampMillis(cloud.updated_at) && Boolean(db.get(`SELECT 1 FROM fsrs_review_logs l
      JOIN fsrs_card_states s ON l.card_state_id=s.id AND l.anki_card_id=s.anki_card_id
      WHERE s.id=?1 AND l.deleted_at IS NULL AND l.review_ms=s.last_review_ms AND l.due_after_ms=s.due_ms`, [row.record_id]));
}

function resourceHasDivergentLocalEditForNote(
  tx: SqlExecutor,
  noteId: string,
  localNote: DbJson,
  localResId: string,
  incomingResourcesById: ReadonlyMap<string, EngineChange>,
): boolean {
  if (hasUnresolvedConflictForRecord(tx, 'resources', localResId)) return true;
  if (!localHasPendingForRecord(tx, 'resources', localResId)) return false;

  const localRes = getRecordData(tx, 'resources', localResId, 'id');
  if (localRes === null || !isJsonObject(localRes)) return false;

  const incomingRes = incomingResourcesById.get(localResId);
  if (incomingRes && incomingRes.data !== null) {
    return !recordsSemanticallyEqualForSync(localRes, incomingRes.data);
  }

  if (tableHasColumn(tx, 'note_document_revisions', 'version_id')) {
    try {
      const latestRevBody = tx.pluck<string | null>(
        'SELECT content_md FROM note_document_revisions WHERE note_id = ?1 ORDER BY seq DESC LIMIT 1',
        [noteId],
      );
      if (typeof latestRevBody === 'string') {
        if (typeof localRes.data === 'string') return localRes.data !== latestRevBody;
      }
    } catch {
      // fallback to timestamp comparison below
    }
  }

  const resUpdatedMs = toTimestampMillis(localRes.updated_at);
  const noteUpdatedRaw = isJsonObject(localNote) ? localNote.updated_at : undefined;
  const noteUpdatedMs = toTimestampMillis(noteUpdatedRaw);
  if (resUpdatedMs !== null && noteUpdatedMs !== null) {
    // SQLite `datetime('now')` on `notes.updated_at` has 1-second resolution whereas
    // `resources.updated_at` uses integer milliseconds; avoid false divergence within the same second.
    const noteLacksSubSecond = typeof noteUpdatedRaw === 'string' && !/\.\d+/.test(noteUpdatedRaw);
    const threshold = noteLacksSubSecond ? noteUpdatedMs + 999n : noteUpdatedMs;
    return resUpdatedMs > threshold;
  }
  return localHasPendingForRecord(tx, 'notes', noteId);
}

/** `apply_downloaded_changes_with_conflict_guard`（mod.rs:7760）。 */
export function applyDownloadedChangesWithConflictGuard(
  db: DatabaseHandle,
  changes: readonly EngineChange[],
  context: ApplyContext,
  options: ConflictGuardOptions,
): { apply: ApplyChangesResult; conflict: ConflictAwareApplyResult } {
  const applyResult = emptyApplyChangesResult();
  const conflictResult: ConflictAwareApplyResult = {
    applied: 0,
    rejected: 0,
    conflicts_saved: 0,
    conflicts_by_table: {},
  };
  if (changes.length === 0) return { apply: applyResult, conflict: conflictResult };
  const historyBatchId = options.historyBatchId ?? newBatchId();
  let transactionStarted = false;
  let callbackCompleted = false;

  try {
    db.transaction(tx => {
    transactionStarted = true;
    ensureQuarantineTable(tx);
    ensureConflictTable(tx);
    if (options.offlineImport) checkOfflineImport(tx, changes, context.deviceId);
    else assertNoPendingCascadeEdit(tx, changes);
    const heldByHead = v5HeadCommitHoldCheck(tx, db);
    const pendingLocalKeys = collectPendingLocalChangeKeys(tx);
    const restoredKeys = restoredLocalKeys(tx);
    const replayedLocalEdit = (change: EngineChange) =>
      pendingLocalKeyMatches(restoredKeys, change.table_name, change.record_id)
      || (options.extraPendingLocalKeys !== undefined
        && pendingLocalKeyMatches(options.extraPendingLocalKeys, change.table_name, change.record_id));
    const deferForHead = (change: EngineChange, target = change) => {
      quarantineChange(tx, change, new SyncError('V5 head publication is unconfirmed for this record'), {
        policy: options.policy,
        withLocalEdit: replayedLocalEdit(change) || (syncCompositeKeyColumns(target.table_name)
          ? pendingLocalKeyMatches(pendingLocalKeys, target.table_name, target.record_id)
          : localHasUnsyncedChange(tx, target.table_name, target.record_id)),
      });
      applyResult.skipped_count += 1;
      conflictResult.deferred_by_head = true;
    };
    const { candidates, purgeParents, fileOwners, aliases, resetPredecessors } = prepareDownloadAliases(tx, changes.filter(change => {
      if (!heldByHead(change)) return true;
      deferForHead(change);
      return false;
    }));
    checkPendingFilePurges(tx, changes, aliases);
    const questionReplays = repeatedQuestionAttempts(tx, candidates, aliases);
    const resetQuestions = questionsBeforeReplayedReset(tx, candidates, resetPredecessors);
    const shadowed = incompleteUpsertsShadowedByDelete(candidates);
    const childMap = buildForeignKeyChildMap(tx);
    const fkTables = fkBatchCheckTables(candidates, childMap);
    const fkBaseline = collectForeignKeyViolationSet(tx, fkTables);
    const deferredResourceIds = new Set<string>();
    const deferredFileDeletes = new Set<EngineChange>();

    const ordered = orderedChangesForApply(candidates, purgeParents, aliases);
    const batchContext = withBlobDeleteGuard(tx, ordered, context);
    const nowTrashed = cardInsertsFollowedByTrash(tx, ordered);
    const restoredReview = restoredReviewDeletes(ordered);
    const restoredCascade = restoredCascadeDeletes(ordered);
    const conflictFloor = pluckSafe<bigint>(tx, 'SELECT COALESCE(MAX(id),0) FROM __sync_conflicts') ?? 0n;
    const merger = context.profileMerger === undefined ? getDefaultProfileMerger() : context.profileMerger;
    const profileReplay = options.deferConflictingOverwrite && !options.offlineImport
      ? prepareMasteryReplay(tx, ordered, merger?.isAutomaticProfileHistory) : undefined;
    const pendingProfileNotes = new Set<string>();
    const defer = (row: EngineChange) => {
      const key = keyOf(row.table_name, row.record_id);
      if (row.table_name === 'notes' && profileReplay?.ids.includes(row.record_id)) pendingProfileNotes.add(key);
      else options.onDeferredConflict?.(key);
    };
    const appliedVersions = new Map<string, EngineChange>();
    const deferredRestores = new Map<string, bigint>();
    const incomingResourcesById = new Map<string, EngineChange>();
    const resourcesByWriter = new Map<string, Map<string, EngineChange>>();
    for (const ch of ordered) {
      if (ch.table_name !== 'resources' || ch.operation === 'Delete' || ch.data === null) continue;
      incomingResourcesById.set(ch.record_id, ch);
      const writer = ch.source_device_id ?? '';
      const resources = resourcesByWriter.get(writer) ?? new Map<string, EngineChange>();
      resources.set(ch.record_id, ch);
      resourcesByWriter.set(writer, resources);
    }
    const replayed = restoredReplays(tx, ordered, restoredKeys, pendingLocalKeys, resourcesByWriter);
    ordered.forEach((change, index) => {
      if (deferredFileDeletes.has(change) || replayed.has(change)) {
        applyResult.skipped_count++;
        return;
      }
      if (nowTrashed.has(change) && !pendingLocalKeyMatches(pendingLocalKeys, change.table_name, change.record_id)
          && !replayedLocalEdit(change)) {
        applyResult.skipped_count++;
        return;
      }
      if (shouldSkipShadowedIncompleteUpsert(change, shadowed)) {
        context.logger?.warn(`[sync] 跳过同批 DELETE 覆盖的缺数据 UPSERT: ${change.table_name}.${change.record_id}`);
        applyResult.skipped_count += 1;
        applyResult.skipped_incomplete_count += 1;
        return;
      }
      const savepoint = beginApplySavepoint(tx, index);
      const applyBefore = {
        success: applyResult.success_count,
        failure: applyResult.failure_count,
        skipped: applyResult.skipped_count,
        incomplete: applyResult.skipped_incomplete_count,
        failures: [...applyResult.failures],
        applied: new Set(applyResult.applied_keys),
      };
      const conflictBefore = {
        applied: conflictResult.applied,
        rejected: conflictResult.rejected,
      };
      try {
        if (isProtectedSyncTable(change.database_name, change.table_name)) {
          throw new SyncError(`禁止同步未注册为 RowSync 的表: ${change.database_name ?? '*'}.${change.table_name}`);
        }
        const idColumn = context.idColumnMap?.get(change.table_name) ?? 'id';
        const split = prepareIndependentFileSplit(tx, change, aliases, purgeParents.get(change), 'defer');
        if (split?.pendingPurge) {
          const children = deferFilePurge(tx, change, purgeParents, split.pendingPurge, context.deviceId,
            options.retainedFiles, options.onDeferredConflict);
          releaseApplySavepoint(tx, savepoint);
          for (const child of children) deferredFileDeletes.add(child);
          conflictResult.rejected++;
          applyResult.skipped_count++;
          return;
        }
        const remapped = asStoredReviewNumbers(tx, withPublishedChatTime(tx,
          remapChangeWithAliases(tx, change, idColumn, split?.aliases ?? aliases, fileOwners)));
        if (remapped.table_name === 'blobs' && remapped.operation === 'Delete'
            && batchContext.blobInUse?.(remapped.record_id)) {
          applyResult.skipped_count += 1;
          clearMatchingQuarantine(tx, change);
          releaseApplySavepoint(tx, savepoint);
          return;
        }
        const identity = keyOf(remapped.table_name, remapped.record_id);
        const previous = appliedVersions.get(identity);
        appliedVersions.delete(identity);
        let rememberVersion = false;
        if (heldByHead(remapped)) {
          deferForHead(change, remapped);
          releaseApplySavepoint(tx, savepoint);
          return;
        }
        // A restore already offered as the cloud side of a conflict did
        // not become the live row. Its older purge is sorted last and must
        // not replace that choice with a deletion.
        if (deferredRestores.size && remapped.operation === 'Delete' && remapped.source_seq) {
          const key = publicationInstantKey(remapped);
          if (key && (deferredRestores.get(key) ?? 0n) > BigInt(remapped.source_seq)) {
            applyResult.skipped_count++;
            clearMatchingQuarantine(tx, change);
            releaseApplySavepoint(tx, savepoint);
            return;
          }
        }

        const restored = pendingLocalKeyMatches(restoredKeys, remapped.table_name, remapped.record_id);
        const hadDeferredLocalEdit = restored
          ? !laterRestoredRating(tx, remapped) || Boolean(options.extraPendingLocalKeys?.size)
          : replayedLocalEdit(change);
        const hasPendingLocalChange = hadDeferredLocalEdit
          || pendingLocalKeyMatches(pendingLocalKeys, remapped.table_name, remapped.record_id);
        if (!hasPendingLocalChange && (resetQuestions.has(change) || gradeBeforeReplayedReset(tx, remapped)
            || restoredReview?.(tx, remapped) || restoredCascade?.(tx, remapped))
            && !hasUnresolvedConflictForRecord(tx, remapped.table_name, remapped.record_id)) {
          applyResult.skipped_count += 1;
          clearMatchingQuarantine(tx, change);
          releaseApplySavepoint(tx, savepoint);
          return;
        }
        // An unsent local removal is not a deletion the other writer could
        // have observed. Keep the unseen edit for an explicit decision even
        // when its timestamp predates the removal. Do not reopen old, already
        // sent tombstones or matched content with only sync metadata drift.
        let pendingRemoval: DbJson | undefined;
        if (options.deferConflictingOverwrite && hasPendingLocalChange && remapped.operation !== 'Delete'
            && remapped.table_name !== 'note_document_revisions' && remapped.table_name !== 'blobs'
            && isJsonObject(remapped.data) && remapped.data.deleted_at == null) {
          const local = getRecordData(tx, remapped.table_name, remapped.record_id, idColumn);
          if (local === null || (isJsonObject(local) && local.deleted_at != null
            && !recordsSemanticallyEqualForSync({ ...local, deleted_at: null }, { ...remapped.data, deleted_at: null }))) {
            pendingRemoval = local;
          }
        }
        if (pendingRemoval === undefined && (remapped.operation === 'Insert' || remapped.operation === 'Update')
          && upsertBlockedByDeleteVersion(tx, remapped, idColumn, context.deviceId)) {
          applyResult.skipped_count += 1;
          releaseApplySavepoint(tx, savepoint);
          return;
        }
        const opaqueConflicts = saveOpaqueDeleteUpsertConflict(tx, remapped, idColumn, context.deviceId);
        if (opaqueConflicts !== null) {
          applyResult.skipped_count += 1;
          conflictResult.rejected += 1;
          options.onDeferredConflict?.(keyOf(remapped.table_name, remapped.record_id));
          releaseApplySavepoint(tx, savepoint);
          return;
        }

        if (remapped.table_name === 'insight_jobs' && !childMap.has('insight_jobs')
            && reconcileQueuedInsightJob(tx, aliases, change, remapped, hasPendingLocalChange)) {
          // Acknowledge the local enqueue without publishing a second id.
          applyResult.applied_keys.add(identity);
          applyResult.success_count += 1;
          clearMatchingQuarantine(tx, change);
          releaseApplySavepoint(tx, savepoint);
          return;
        }
        const replay = !hadDeferredLocalEdit && pendingRemoval === undefined
          ? repeatedAttemptClock(tx, change, remapped, questionReplays, previous) : undefined;
        if (replay === 'local') {
          applyResult.skipped_count += 1;
          clearMatchingQuarantine(tx, change);
          releaseApplySavepoint(tx, savepoint);
          return;
        }
        const tie = options.deferConflictingOverwrite && !hasPendingLocalChange && change.record_id === remapped.record_id
          ? activePublicationTie(tx, remapped, idColumn) : undefined;
        let outcome = replay === 'cloud' ? null : pendingRemoval !== undefined ? {
          winner: 'Local' as const, loser: 'Cloud' as const, winner_data: pendingRemoval, loser_data: remapped.data,
        } : resolveOne(tx, remapped, idColumn, {
          policy: options.policy,
          hasPendingLocalChange: tie === 'conflict' ? true : hadDeferredLocalEdit || syncCompositeKeyColumns(remapped.table_name)
            ? hasPendingLocalChange : undefined,
          snapshotLocalBeforeOverwrite: (tableName, recordId, localData) => {
            snapshotRecordWithData(
              tx,
              historyBatchId,
              REASON_POLICY_OVERRIDE,
              tableName,
              recordId,
              localData,
            );
          },
        });

        // Cross-table pairing guard for notes <-> resources: never allow an overwrite of
        // one side while the paired side has unsynced local edits or unresolved conflicts.
        if (outcome === null && options.deferConflictingOverwrite && tableExists(tx, 'notes')) {
          if (remapped.table_name === 'resources' && tableExists(tx, 'resources')) {
            const linkedNotes = tx.all<{ id: string }>('SELECT id FROM notes WHERE resource_id = ?1', [remapped.record_id]);
            if (deferredResourceIds.has(remapped.record_id) || linkedNotes.some(note =>
              pendingLocalKeyMatches(restoredKeys, 'notes', note.id) || localHasPendingForRecord(tx, 'notes', note.id) || hasUnresolvedConflictForRecord(tx, 'notes', note.id))) {
              const localRes = getRecordData(tx, 'resources', remapped.record_id, idColumn);
              const isSemanticEcho = remapped.operation !== 'Delete'
                && remapped.data !== null
                && localRes !== null
                && recordsSemanticallyEqualForSync(localRes, remapped.data);
              if (localRes !== null && !isSemanticEcho) {
                outcome = {
                  winner: 'Cloud',
                  loser: 'Local',
                  winner_data: remapped.operation === 'Delete' ? null : remapped.data,
                  loser_data: localRes,
                };
              }
            }
          } else if (remapped.table_name === 'notes') {
            const localNote = getRecordData(tx, 'notes', remapped.record_id, idColumn);
            const localAlreadyTrashed = isJsonObject(localNote)
              && localNote.deleted_at !== undefined
              && localNote.deleted_at !== null;
            const cloudDeletedAt = isJsonObject(remapped.data) ? remapped.data.deleted_at : undefined;
            const cloudSoftDeleted = cloudDeletedAt !== undefined && cloudDeletedAt !== null;
            const localResId = isJsonObject(localNote) && typeof localNote.resource_id === 'string' ? localNote.resource_id : null;
            const cloudResId = isJsonObject(remapped.data) && typeof remapped.data.resource_id === 'string' ? remapped.data.resource_id : null;
            const noteHasDivergentLocalEdit =
              cloudSoftDeleted
              && !localAlreadyTrashed
              && isJsonObject(localNote)
              && isJsonObject(remapped.data)
              && (
                hasUnresolvedConflictForRecord(tx, 'notes', remapped.record_id)
                || (
                  (restored || localHasPendingForRecord(tx, 'notes', remapped.record_id))
                  && !recordsSemanticallyEqualForSync(
                    { ...localNote, deleted_at: cloudDeletedAt },
                    remapped.data,
                  )
                )
              );
            const resourceHasDivergentLocalEdit =
              tableExists(tx, 'resources')
              && localResId !== null
              && resourceHasDivergentLocalEditForNote(tx, remapped.record_id, localNote, localResId, incomingResourcesById);
            if (
              localNote !== null
              && !(localAlreadyTrashed && cloudSoftDeleted)
              && (noteHasDivergentLocalEdit || resourceHasDivergentLocalEdit)
            ) {
              if (cloudResId) deferredResourceIds.add(cloudResId);
              if (localResId) deferredResourceIds.add(localResId);
              outcome = {
                winner: 'Cloud',
                loser: 'Local',
                winner_data: remapped.operation === 'Delete' ? null : remapped.data,
                loser_data: localNote,
              };
            }
          }
        }

        if (outcome === null) {
          const suppress = remapped.suppress_change_log === true;
          const preLogMax = suppress ? changeLogMaxId(tx) : null;
          const allowFieldMerge = hasPendingLocalChange;
          const pairedResourceApplied = remapped.table_name === 'notes'
            && isJsonObject(remapped.data)
            && typeof remapped.data.resource_id === 'string'
            && applyResult.applied_keys.has(keyOf('resources', remapped.data.resource_id));
          let noteMetadataAdvanced = false;
          if (
            remapped.table_name === 'notes'
            && remapped.operation !== 'Delete'
            && isJsonObject(remapped.data)
            && Object.hasOwn(remapped.data, 'updated_at')
            && !pairedResourceApplied
          ) {
            const localNoteForMeta = getRecordData(tx, 'notes', remapped.record_id, idColumn);
            if (isJsonObject(localNoteForMeta)) {
              const localMs = toTimestampMillis(localNoteForMeta.updated_at);
              const cloudMs = toTimestampMillis(remapped.data.updated_at);
              noteMetadataAdvanced = localMs !== null && cloudMs !== null && cloudMs > localMs;
            }
          }
          const applied = applySingleChange(
            tx,
            remapped,
            idColumn,
            replay === 'cloud' || tie === 'ordered',
            allowFieldMerge,
            batchContext,
            pairedResourceApplied || noteMetadataAdvanced,
          );
          if (applied) split?.finish();
          if (applied) {
            applyResult.success_count += 1;
            applyResult.applied_keys.add(keyOf(remapped.table_name, remapped.record_id));
            rememberVersion = !hasPendingLocalChange && change.record_id === remapped.record_id && !!remapped.source_seq;
          } else {
            applyResult.skipped_count += 1;
            if (isIncompleteUpsert(remapped)) applyResult.skipped_incomplete_count += 1;
            // A hard-purged note has no parent row for incoming immutable
            // history until the user decides whether to restore it.
            if (remapped.table_name === 'note_document_revisions' && remapped.operation !== 'Delete'
                && isJsonObject(remapped.data) && typeof remapped.data.note_id === 'string'
                && hasUnresolvedConflictForRecord(tx, 'notes', remapped.data.note_id)) {
              quarantineChange(tx, remapped, PENDING_NOTE_HISTORY);
              releaseApplySavepoint(tx, savepoint);
              return;
            }
          }
          if (preLogMax !== null) {
            suppressDownloadedEcho(tx, preLogMax, remapped, context.deviceId);
          }
        } else {
          const remoteDevice = remapped.source_device_id || options.cloudDeviceId || null;
          const localDevice = tie === 'conflict' ? previous?.source_device_id ?? null : options.localDeviceId ?? null;
          const winningDevice = outcome.winner === 'Cloud' ? remoteDevice : localDevice;
          const losingDevice = outcome.loser === 'Cloud' ? remoteDevice : localDevice;
          if (remapped.table_name === 'notes') {
            const localSnap = outcome.winner === 'Local' ? outcome.winner_data : outcome.loser_data;
            const cloudSnap = outcome.winner === 'Cloud' ? outcome.winner_data : outcome.loser_data;
            if (isJsonObject(localSnap) && typeof localSnap.resource_id === 'string') deferredResourceIds.add(localSnap.resource_id);
            if (isJsonObject(cloudSnap) && typeof cloudSnap.resource_id === 'string') deferredResourceIds.add(cloudSnap.resource_id);
          }
          const writerResources = resourcesByWriter.get(remapped.source_device_id ?? '') ?? incomingResourcesById;
          const rawLoserData = remapped.table_name === 'notes'
            ? enrichNoteSnapshotWithBody(tx, outcome.loser_data, writerResources, outcome.loser === 'Cloud')
            : outcome.loser_data;
          const rawWinnerData = remapped.table_name === 'notes'
            ? enrichNoteSnapshotWithBody(tx, outcome.winner_data, writerResources, outcome.winner === 'Cloud')
            : outcome.winner_data;

          const autoResolveCloudOverwrite = outcome.winner === 'Cloud'
            && options.policy === 'KeepCloud'
            && options.deferConflictingOverwrite === false
            && !options.offlineImport;

          let appliedCloudConflict = false;
          if (outcome.winner === 'Cloud' && options.deferConflictingOverwrite) {
            conflictResult.rejected += 1;
            applyResult.skipped_count += 1;
            defer(remapped);
          } else if (outcome.winner === 'Cloud') {
            const cloudChange: EngineChange = { ...remapped, suppress_change_log: true };
            const preLogMax = changeLogMaxId(tx);
            const applied = applySingleChange(tx, cloudChange, idColumn, true, true, batchContext);
            if (applied) split?.finish();
            if (applied) {
              appliedCloudConflict = true;
              applyResult.success_count += 1;
              applyResult.applied_keys.add(keyOf(cloudChange.table_name, cloudChange.record_id));
              conflictResult.applied += 1;
            } else {
              applyResult.skipped_count += 1;
              if (isIncompleteUpsert(cloudChange)) applyResult.skipped_incomplete_count += 1;
            }
            if (preLogMax !== null) {
              suppressDownloadedEcho(tx, preLogMax, cloudChange, context.deviceId);
            }
          } else {
            if (pendingRemoval === undefined) foldSafeFieldMergeIntoLocal(tx, remapped, options.policy);
            conflictResult.rejected += 1;
            applyResult.skipped_count += 1;
            if (options.deferConflictingOverwrite) {
              defer(remapped);
            }
          }

          // When live sync explicitly adopts cloud via UseCloud and applies the
          // overwrite, record both snapshots as resolved so subsequent local edits
          // to the adopted record are not held behind a stale conflict row.
          const resolvedFields = autoResolveCloudOverwrite && appliedCloudConflict
            ? { resolved_at: new Date().toISOString(), resolution: 'use_cloud' }
            : {};
          saveConflictRecord(tx, {
            table_name: remapped.table_name,
            record_id: remapped.record_id,
            side: outcome.loser,
            data: rawLoserData,
            winning_device_id: winningDevice,
            losing_device_id: losingDevice,
            ...resolvedFields,
          });
          saveConflictRecord(tx, {
            table_name: remapped.table_name,
            record_id: remapped.record_id,
            side: outcome.winner,
            data: rawWinnerData,
            winning_device_id: winningDevice,
            losing_device_id: losingDevice,
            ...resolvedFields,
          });

          if (restored && autoResolveCloudOverwrite && appliedCloudConflict && !isIncompleteUpsert(remapped)
              && !hasUnresolvedConflictForRecord(tx, remapped.table_name, remapped.record_id)) {
            forgetRestoredKey(tx, remapped.table_name, remapped.record_id);
          }
        }

        if (restored && outcome === null && !isIncompleteUpsert(remapped)
            && !hasUnresolvedConflictForRecord(tx, remapped.table_name, remapped.record_id)) {
          forgetRestoredKey(tx, remapped.table_name, remapped.record_id);
        }
        validateNoNewFkViolations(tx, fkBaseline, fkTables);
        clearMatchingQuarantine(tx, change);
        releaseApplySavepoint(tx, savepoint);
        split?.afterRelease();
        if (rememberVersion) appliedVersions.set(identity, remapped);
        if (outcome && options.deferConflictingOverwrite && remapped.source_seq
            && isJsonObject(remapped.data) && recordDeletionState(remapped) === 'active') {
          const key = publicationInstantKey(remapped);
          const seq = BigInt(remapped.source_seq);
          if (key && seq > (deferredRestores.get(key) ?? 0n)) deferredRestores.set(key, seq);
        }
      } catch (error) {
        rollbackAndReleaseApplySavepoint(tx, savepoint);
        applyResult.success_count = applyBefore.success;
        applyResult.failure_count = applyBefore.failure;
        applyResult.skipped_count = applyBefore.skipped;
        applyResult.skipped_incomplete_count = applyBefore.incomplete;
        applyResult.failures = applyBefore.failures;
        applyResult.applied_keys = applyBefore.applied;
        conflictResult.applied = conflictBefore.applied;
        conflictResult.rejected = conflictBefore.rejected;
        if (isTransientApplyError(error)) throw error;
        quarantineChange(tx, change, error);
        recordApplyFailure(applyResult, change, error);
        context.logger?.warn(
          `[sync] 单条变更已进入检疫，继续应用后续变更: ${change.table_name}.${change.record_id} ${change.operation.toUpperCase()}: ${message(error)}`,
        );
      }
    });

    if (!applyResult.failure_count && ordered.some(c => c.table_name === 'note_document_revisions')) {
      resolveArchivedNoteReplays(tx, ordered, resourcesByWriter, conflictFloor);
    }
    if (pendingProfileNotes.size && (applyResult.failure_count || !profileReplay?.resolve(conflictFloor, applyResult.applied_keys))) {
      for (const key of pendingProfileNotes) options.onDeferredConflict?.(key);
    }
    // Include stale edits saved inside applySingleChange. Count only newly
    // durable, unresolved sides after savepoint rollbacks and replay cleanup.
    for (const row of allSafe(tx, `SELECT table_name, COUNT(*) AS count FROM __sync_conflicts
        WHERE id > ?1 AND resolved_at IS NULL GROUP BY table_name`, [conflictFloor])) {
      conflictResult.conflicts_by_table[String(row.table_name)] = Number(row.count);
      conflictResult.conflicts_saved += Number(row.count);
    }
    recomputeDerivedRefCountsIfRelevant(tx, candidates);
    recomputeTodoCompletedPomodorosIfRelevant(tx, candidates);
    persistIdAliases(tx, aliases);
    validateNoNewFkViolations(tx, fkBaseline, fkTables);
    callbackCompleted = true;
    }, { behavior: 'immediate' });
  } catch (error) {
    if (error instanceof SyncError) throw error;
    if (!transactionStarted) databaseError(`开始事务失败: ${message(error)}`);
    if (!callbackCompleted) throw error;
    databaseError(`提交事务失败: ${message(error)}`);
  }

  return { apply: applyResult, conflict: conflictResult };
}
