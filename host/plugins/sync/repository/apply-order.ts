import type { DatabaseHandle, SqlExecutor, SqlParam } from '../../../platform/storage/api.ts';
import { aliasMasteryEvent, resolveAlias, type IdAliasMap } from './apply-id-aliases.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { serializeSyncChange } from '../src/change-payload.ts';
import { mergeField, fieldMergeColumnsForTable } from '../src/field-merge.ts';
import { ClockDriftSuspectedError, SyncError } from '../src/errors.ts';
import { syncClassificationRegistry } from '../src/classification.ts';
import { MAX_DRIFT_MS } from '../src/hlc.ts';
import { isJsonObject, parseJsonLossless, stringifyJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import { compareLwwTimestamps, compareTimestamps, lwwDevicePair, lwwTimestampMillis, timestampValueToLwwString } from '../src/lww.ts';
import { recomputeTodoCompletedPomodorosIfRelevant } from './pomodoro-counts.ts';
import { snapshotRecordWithData } from './history.ts';
import { newBatchId, REASON_POLICY_OVERRIDE } from '../src/history.ts';
import { canonicalizeSyncValueForCompare, getRecordData, normalizeSqliteSecondDeleteTimestamp,
  recordsSemanticallyEqualForSync, SYNC_FIELD_DELTAS_KEY } from './record-data.ts';
import { saveConflictRecord, ensureConflictTable, resolveOne } from './conflict-resolver.ts';
import {
  buildPrimaryKeyPredicate,
  columnDeclaredType,
  ensureTableAllowedAndExists,
  getTableColumns,
  isLocalDerivedSyncColumn,
  jsonValueToAliasKey,
  jsonValueToSqlParam,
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

export function isIncompleteUpsert(change: EngineChange): boolean {
  return (change.operation === 'Insert' || change.operation === 'Update') && change.data === null;
}

/** Parent rows must also be published first: a peer can pull a prefix of
 * a multi-shard snapshot while its writer is offline. */
export function orderedByDependencies(changes: readonly EngineChange[]): EngineChange[] {
  const hasParent = (row: EngineChange) =>
    (row.table_name === 'todo_items' || row.table_name === 'folders' || row.table_name === 'questions'
      || row.table_name === 'note_document_revisions')
    && row.operation !== 'Delete' && isJsonObject(row.data);
  const indexById = new Map<string, number>();
  changes.forEach((change, index) => {
    if (!hasParent(change)) return;
    const key = keyOf(change.table_name, change.record_id);
    const first = indexById.get(key);
    if (first === undefined) {
      indexById.set(key, index);
    } else if (change.table_name === 'note_document_revisions' && change.operation === 'Insert') {
      // A pin update may be received before the initial publication from a different writer.
      const previous = changes[first]!;
      if (previous.operation === 'Update' && isJsonObject(previous.data) && isJsonObject(change.data)
        && previous.data.note_id === change.data.note_id) indexById.set(key, index);
    }
  });

  const emitted = new Set<number>();
  const ordered: EngineChange[] = [];
  // Visit indexes once. A row on the stack is ready after its dependencies.
  const stack: (number | EngineChange)[] = [];
  for (let start = 0; start < changes.length; start++) {
    if (emitted.has(start)) continue;
    stack.push(start);
    while (stack.length) {
      const item = stack.pop()!;
      if (typeof item !== 'number') {
        ordered.push(item);
        continue;
      }
      if (emitted.has(item)) continue;
      emitted.add(item);
      const row = changes[item]!;
      stack.push(row);
      if (!hasParent(row) || !isJsonObject(row.data)) continue;
      // Restoring another branch has two predecessors. A copy from a different
      // note carries provenance only and must not reorder that note's history.
      const revision = row.table_name === 'note_document_revisions';
      const ids = revision ? [row.data.restored_from_version_id, row.data.parent_version_id] : [row.data.parent_id];
      for (const id of ids) {
        if (typeof id !== 'string' || !id) continue;
        const index = indexById.get(keyOf(row.table_name, id));
        if (index === undefined || emitted.has(index)) continue;
        if (revision) {
          const parent = changes[index]!.data;
          if (!isJsonObject(parent) || typeof row.data.note_id !== 'string' || parent.note_id !== row.data.note_id) continue;
        }
        stack.push(index);
      }
    }
  }
  return ordered.sort((left, right) => applyDependencyRank(left) - applyDependencyRank(right));
}

export function chatCreationTime(table: string, data: DbJson): string | null {
  if (!isJsonObject(data)) return null;
  const original = table === 'chat_v2_messages' ? data.timestamp
    : table === 'chat_v2_attachments' || table === 'chat_v2_sessions' ? data.created_at : null;
  const time = timestampValueToLwwString(original);
  return time !== null && lwwTimestampMillis(time) !== null ? time : null;
}

/** Older chat writers leave updated_at null, including on actual content
 * edits. Use the original creation time for an INSERT when the row carries
 * one. A re-export can have a much later journal date. Blocks do not have
 * created_at, so their only published clock is the change itself. */
export function replayUpsertTime(change: EngineChange): string | null {
  if (!isJsonObject(change.data)) return null;
  const { table_name: table, data } = change;
  const timestamp = timestampValueToLwwString(data.updated_at);
  if (timestamp !== null || (table !== 'chat_v2_sessions' && table !== 'chat_v2_messages'
      && table !== 'chat_v2_blocks' && table !== 'chat_v2_attachments')) return timestamp;
  const created = chatCreationTime(table, data);
  if (created !== null) {
    if (change.operation === 'Insert') return created;
    // SQLite logs from older clients can only locate the update within
    // the creation second. Keep that as a tie, so only a proven later
    // sequence by the same writer can win without a conflict.
    const ceiling = normalizeSqliteSecondDeleteTimestamp(change.changed_at);
    if (ceiling !== change.changed_at && compareTimestamps(created, change.changed_at) > 0
        && compareTimestamps(created, ceiling) <= 0) return created;
  }
  return change.changed_at;
}

/** Preserve the published edit clock across separate downloads when the
 * existing nullable column is the only place it can be recovered later.
 * Never move a message's timestamp, an attachment's creation time or a
 * session's UI date. A new ordinary message needs no extra metadata. */
export function withPublishedChatTime(db: SqlExecutor, change: EngineChange): EngineChange {
  const { table_name: table, data } = change;
  if ((table !== 'chat_v2_blocks' && table !== 'chat_v2_messages' && table !== 'chat_v2_attachments')
      || change.operation === 'Delete' || !change.source_device_id || !change.source_seq
      || !isJsonObject(data) || data.updated_at != null) return change;
  const time = replayUpsertTime(change);
  if (time === null || lwwTimestampMillis(time) === null) return change;
  const created = chatCreationTime(table, data);
  if (created !== null && compareTimestamps(created, time) === 0) return change;
  if (!tableHasColumn(db, table, 'updated_at')) return change;
  return { ...change, data: { ...data, updated_at: time } };
}

/** An explicit reset can be undone by its writer in a later publication.
 * Another device's independent edit still requires conflict resolution. */
function restoredAfterDelete(row: EngineChange, prior: EngineChange): boolean {
  const updated = replayUpsertTime(row);
  return !!updated && !!row.source_device_id && !!row.source_seq
    && prior.source_device_id === row.source_device_id && !!prior.source_seq && prior.source_seq > 0
    && BigInt(row.source_seq) > BigInt(prior.source_seq)
    && compareTimestamps(updated, normalizeSqliteSecondDeleteTimestamp(prior.changed_at)) > 0;
}

/** A reset frees the card's unique state ID. Replay each retired state
 * with its own logs and their memory before scheduling the card again. */
function orderReviewResets(rows: EngineChange[], removed: ReadonlySet<string>): void {
  const logs = new Map<string, string>();
  for (const row of rows) {
    if (row.table_name === 'fsrs_review_logs' && isJsonObject(row.data)
        && typeof row.data.card_state_id === 'string') logs.set(row.record_id, row.data.card_state_id);
  }
  const slots: number[] = [];
  const purges: EngineChange[] = [], live: EngineChange[] = [];
  const retired = new Map<string, EngineChange[]>();
  rows.forEach((row, slot) => {
    if (row.table_name !== 'fsrs_card_states' && row.table_name !== 'fsrs_review_logs'
        && row.table_name !== 'fsrs7_log_memory') return;
    slots.push(slot);
    const state = row.table_name === 'fsrs_card_states' ? row.record_id : logs.get(row.record_id);
    if (state && removed.has(state)) {
      // An incremental peer may already hold the first state. Its original
      // INSERT is outside this download, so release it before replaying any
      // intermediate reset received from a later publication.
      if (!retired.has(state) && (row.table_name !== 'fsrs_card_states' || row.operation === 'Delete')) {
        purges.push(row);
        return;
      }
      const group = retired.get(state) ?? [];
      // Only a newly restored copy of this state is in the download.
      // The pre-reset copy is already on this device, so its earlier
      // deletion must release the owner before any intervening state.
      if (row.operation === 'Delete' && row.hard_delete && group[0] && restoredAfterDelete(group[0], row)) {
        purges.push(row);
        return;
      }
      group.push(row);
      // State upserts are ordered by owner and update time. A decision may
      // have restored an earlier ID after an intervening reset.
      if (row.table_name === 'fsrs_card_states' && row.operation !== 'Delete') retired.delete(state);
      retired.set(state, group);
    } else if (!state && row.operation === 'Delete' && row.hard_delete) purges.push(row);
    else live.push(row);
  });
  let i = 0;
  for (const group of [purges, ...retired.values(), live]) {
    for (const row of group) rows[slots[i++]!] = row;
  }
}

export function orderedChangesForApply(
  changes: readonly EngineChange[], purgeParents?: ReadonlyMap<EngineChange, EngineChange | null>,
  aliases?: IdAliasMap,
): EngineChange[] {
  const result = orderedByDependencies(changes);
  // The download stream is grouped by device. A fresh peer must replay the
  // record's history before its resolution, even when the resolving writer sorts
  // first. Keep dependency slots and delete ordering intact.
  const versions = new Map<string, { slot: number; change: EngineChange; time: string }[]>();
  const resetAnswers = new Map<string, EngineChange[]>();
  const attemptId = (id: string) => aliases?.size ? resolveAlias(aliases, 'answer_submissions', id) : id;
  const resetStates = new Set<string>();
  result.forEach((change, slot) => {
    if (change.table_name === 'fsrs_card_states' && change.operation === 'Delete' && change.hard_delete === true) {
      resetStates.add(change.record_id);
    }
    if (change.table_name === 'answer_submissions' && change.operation === 'Delete' && change.hard_delete === true) {
      const id = attemptId(change.record_id);
      const rows = resetAnswers.get(id) ?? [];
      rows.push(change);
      resetAnswers.set(id, rows);
    }
    if (change.operation === 'Delete' || !isJsonObject(change.data)) return;
    const time = replayUpsertTime(change);
    if (time === null || lwwTimestampMillis(time) === null) return;
    let key = keyOf(change.table_name, change.record_id);
    // Aliased attempts and their grades must replay under the same clock
    // as the row they will update, even when the deciding writer sorts first.
    if (aliases?.size && change.table_name === 'mastery_events') {
      key = keyOf(change.table_name, aliasMasteryEvent(change, aliases) ?? change.record_id);
    }
    if (aliases?.size && change.table_name === 'answer_submissions') {
      key = keyOf(change.table_name, attemptId(change.record_id));
    }
    // The queue only enforces uniqueness while a job is active.
    if (change.table_name === 'insight_jobs' && typeof change.data.dedupe_key === 'string') {
      key = keyOf('insight_jobs.dedupe_key', change.data.dedupe_key);
    }
    // A recreated card may have a new state id. Both ids map to the same
    // unique owner, so replay their history in one order before any purge.
    if (change.table_name === 'fsrs_card_states' && typeof change.data.anki_card_id === 'string') {
      key = keyOf('fsrs_card_states.anki_card_id', change.data.anki_card_id);
    }
    const group = versions.get(key) ?? [];
    group.push({ slot, change, time });
    versions.set(key, group);
  });
  for (const group of versions.values()) {
    if (group.length <= 1) continue;
    const sorted = [...group].sort((a, b) => compareTimestamps(a.time, b.time));
    group.forEach(({ slot }, i) => { result[slot] = sorted[i]!.change; });
  }
  if (resetStates.size) orderReviewResets(result, resetStates);
  if (resetAnswers.size) {
    // Old submissions must release their request number before a retake.
    // Preserve all other dependency slots and the order within each group.
    const slots: number[] = [];
    const old: EngineChange[] = [], reset: EngineChange[] = [], live: EngineChange[] = [];
    result.forEach((row, slot) => {
      if (row.table_name !== 'answer_submissions' || (row.operation === 'Delete' && !row.hard_delete)) return;
      slots.push(slot);
      if (row.operation === 'Delete') { reset.push(row); return; }
      const removed = resetAnswers.get(attemptId(row.record_id));
      // Undo can bring the same ID back. Only a later publication by
      // the deleting device proves that it saw and reversed the reset.
      // Another writer's regrade must still reach conflict resolution.
      const restored = removed?.every(prior => restoredAfterDelete(row, prior));
      if (removed && !restored) old.push(row);
      else live.push(row);
    });
    if (live.length) [...old, ...reset, ...live].forEach((row, index) => { result[slots[index]!] = row; });
  }
  if (!purgeParents?.size) return result;
  // Only a persisted file ID alias needs its placement to survive until
  // the corresponding purge has been checked. Other rows retain their order.
  const after = new Map<EngineChange, EngineChange[]>();
  for (const row of result) {
    const parent = purgeParents.get(row);
    if (!parent || row.table_name !== 'folder_items') continue;
    const links = after.get(parent) ?? [];
    links.push(row);
    after.set(parent, links);
  }
  if (!after.size) return result;
  return result.flatMap(row => row.table_name === 'folder_items' && purgeParents.get(row)
    ? [] : [row, ...(after.get(row) ?? [])]);
}

export function applyDependencyRank(change: EngineChange): number {
  const insertRank = (() => {
    switch (change.table_name) {
      case 'resources': return 10;
      case 'blobs': return 20;
      case 'chat_v2_session_groups': return 30;
      case 'chat_v2_sessions': return 35;
      case 'folders':
      case 'todo_lists': return 30;
      case 'mistakes': return 30;
      case 'chat_v2_messages': return 38;
      case 'document_tasks':
      case 'review_sessions':
      case 'review_analyses': return 38;
      case 'anki_decks': return 40;
      case 'fsrs_card_states': return 60;
      case 'fsrs_review_logs': return 65;
      case 'fsrs7_log_memory': return 70;
      case 'notes':
      case 'files':
      case 'exam_sheets':
      case 'translations':
      case 'essays':
      case 'insights':
      case 'mindmaps':
      case 'todo_items': return 40;
      case 'chat_v2_blocks': return 42;
      case 'note_document_formats': return 43;
      case 'note_document_revisions': return 45;
      case 'qbank_sources': return 44;
      case 'insight_revisions':
      case 'qbank_materials': return 45;
      case 'qbank_groups': return 46;
      case 'qbank_group_materials': return 47;
      case 'qbank_papers': return 48;
      case 'qbank_practice_attempts': return 65;
      case 'note_learning_relations': return 70;
      case 'chat_v2_compactions': return 45;
      case 'insight_evidence':
      case 'insight_relations':
      case 'insight_events':
      case 'questions':
      case 'essay_sessions':
      case 'pomodoro_records': return 50;
      case 'chat_messages':
      case 'review_chat_messages':
      case 'anki_cards':
      case 'review_session_mistakes': return 55;
      case 'chat_v2_attachments': return 55;
      case 'chat_v2_session_mistakes': return 60;
      case 'answer_submissions':
      case 'review_plans':
      case 'folder_items': return 60;
      default: return 100;
    }
  })();
  return change.operation === 'Delete' ? 1000 - insertRank : insertRank;
}

export function shouldSkipShadowedIncompleteUpsert(
  change: EngineChange,
  shadowed: ReadonlySet<string>,
): boolean {
  return isIncompleteUpsert(change) && shadowed.has(keyOf(change.table_name, change.record_id));
}
