import { localReviewChanges } from './restored-source.ts';
import type { DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';
import { isJsonObject, type DbJson } from '../../../platform/util/lossless-json.ts';
import { parseSyncChange, removed, reviewOwner, serializeSyncChange, type EngineChange } from '../src/change-payload.ts';
import { keyOf, qualifySyncKey } from './apply-shared.ts';
import { applySingleChange, comparePublishedVersions } from './apply-record.ts';
import { clearMatchingQuarantine, PENDING_CARD_REVIEW, quarantineChange, syncPayloadHash } from './apply-quarantine.ts';
import { computeConflictDataHash, ensureConflictTable, saveConflictRecord } from './conflict-resolver.ts';
import { bumpUpdatedAtAndLog, ensurePendingChangeLog, timestampForColumn } from './conflict-copy.ts';
import { getRecordData, normalizeSqliteSecondDeleteTimestamp, recordsSemanticallyEqualForSync } from './record-data.ts';
import { reviewChildKeys, reviewConflictKeys } from './conflicts.ts';
import { buildDownloadIdAliases, persistIdAliases, remapChangeWithAliases, resolvePersistedIdAlias } from './apply-id-aliases.ts';
import { snapshotRecord } from './history.ts';
import { REASON_CONFLICT_RESOLVE } from '../src/history.ts';
import { tableExists, tableHasColumn } from './sqlite-values.ts';

const cardTable = 'anki_cards';
const stateTable = 'fsrs_card_states';
const logTable = 'fsrs_review_logs';
const memoryTable = 'fsrs7_log_memory';
const waiting = (id: string) => PENDING_CARD_REVIEW + id;
const identity = (row: EngineChange) => keyOf(row.table_name, row.record_id);
export const isReviewRow = (row: EngineChange) => (row.database_name ?? 'mistakes') === 'mistakes'
  && [cardTable, stateTable, logTable, memoryTable].includes(row.table_name);

function newest(rows: Map<string, EngineChange>, row: EngineChange): void {
  const key = identity(row);
  const previous = rows.get(key);
  if (!previous || comparePublishedVersions(row, previous) >= 0) rows.set(key, row);
}

/** Collisions with a purge or progress reset require reading older shards.
 * An ordinary rating does not re-upload the parent or its full history. */
export function concurrentReviews(db: SqlExecutor, changes: readonly EngineChange[]) {
  const purged = new Set<string>();
  const active = new Map<string, EngineChange>();
  if (!tableExists(db, '__change_log') || !tableHasColumn(db, cardTable, 'deleted_at')
      || !tableHasColumn(db, stateTable, 'anki_card_id') || !tableHasColumn(db, logTable, 'anki_card_id')) return { purged, active };
  const current = new Map<string, EngineChange>();
  for (const row of changes) if (isReviewRow(row)) newest(current, row);
  const reviewed = new Set<string>();
  for (const row of current.values()) {
    const id = reviewOwner(row);
    if (id && !removed(row)) reviewed.add(id);
  }
  const pendingRows = localReviewChanges(db);
  const deleted = new Set(db.all<{ record_id: string }>(
    `SELECT DISTINCT l.record_id FROM ${pendingRows} l LEFT JOIN anki_cards a ON a.id=l.record_id
      WHERE l.sync_version=0 AND l.table_name='anki_cards' AND (a.id IS NULL OR a.deleted_at IS NOT NULL)`,
  ).map(row => row.record_id));
  const deletedHistory = deleted.size && db.pluck(`SELECT EXISTS(SELECT 1 FROM ${pendingRows}
    WHERE sync_version=0 AND table_name IN ('fsrs_card_states','fsrs_review_logs') AND operation='DELETE')`);
  for (const id of deleted) {
    const card = current.get(keyOf(cardTable, id));
    if (card && removed(card)) continue;
    if (reviewed.has(id) || (card && deletedHistory)) purged.add(id);
  }
  // A reset keeps the card but removes its state and every previous rating.
  // Hold the entire history when one device reset the state the other just
  // reviewed. Applying a log DELETE first would truncate the local choice.
  if (changes.some(row => row.table_name === stateTable)) {
    const pending = new Map(db.all<{ record_id: string; anki_card_id: string | null }>(
      `SELECT DISTINCT l.record_id,s.anki_card_id FROM ${pendingRows} l LEFT JOIN fsrs_card_states s ON s.id=l.record_id
        WHERE l.sync_version=0 AND l.table_name='fsrs_card_states' AND (s.id IS NOT NULL OR l.operation='DELETE')`,
    ).map(row => [row.record_id, row.anki_card_id]));
    // A previously hidden schedule from a backup can be a different
    // incarnation. Only an actual pending publication can collide with a
    // newly created state. A restored deletion still protects its own ID.
    const activeOwners = new Set(db.all<{ anki_card_id: string }>(
      `SELECT DISTINCT s.anki_card_id FROM __change_log l JOIN fsrs_card_states s ON s.id=l.record_id
        WHERE l.sync_version=0 AND l.table_name='fsrs_card_states'`,
    ).map(row => row.anki_card_id));
    if (pending.size) for (const row of current.values()) {
      if (row.table_name !== stateTable) continue;
      const local = pending.get(resolvePersistedIdAlias(db, stateTable, row.record_id));
      const owner = reviewOwner(row);
      // Both sides can reset then rate independently. A log referencing
      // one unsent state cannot be uploaded ahead of the choice of state.
      const id = !removed(row) && owner && (local === null || (local === undefined && activeOwners.has(owner)))
        ? owner : row.operation === 'Delete' && row.hard_delete ? local : undefined;
      if (!id) continue;
      const card = current.get(keyOf(cardTable, id));
      if (!card || !removed(card)) purged.add(id);
    }
  }
  for (const card of current.values()) {
    if (card.table_name !== cardTable || !removed(card)) continue;
    const id = card.record_id;
    if (db.pluck(`SELECT EXISTS(SELECT 1 FROM anki_cards a WHERE a.id=?1 AND a.deleted_at IS NULL AND (
        EXISTS(SELECT 1 FROM fsrs_card_states s JOIN ${pendingRows} l ON l.record_id=s.id
          WHERE s.anki_card_id=a.id AND l.table_name='fsrs_card_states' AND l.sync_version=0)
        OR EXISTS(SELECT 1 FROM fsrs_review_logs r JOIN ${pendingRows} l ON l.record_id=r.id
          WHERE r.anki_card_id=a.id AND l.table_name IN ('fsrs_review_logs','fsrs7_log_memory') AND l.sync_version=0)
        OR (EXISTS(SELECT 1 FROM ${pendingRows} l WHERE l.table_name='anki_cards' AND l.record_id=a.id AND l.sync_version=0)
          AND EXISTS(SELECT 1 FROM fsrs_card_states s WHERE s.anki_card_id=a.id))))`, [id])) active.set(id, card);
  }
  // The remote owner can change again while the dialog is open, including
  // a purge after a rating, or a recreation under the old card id.
  if (tableHasColumn(db, '__sync_quarantine', 'error')) {
    for (const { record_id: id } of db.all<{ record_id: string }>(
      "SELECT DISTINCT record_id FROM __sync_quarantine WHERE table_name='anki_cards' AND error=?1 || record_id",
      [PENDING_CARD_REVIEW])) {
      const card = current.get(keyOf(cardTable, id));
      if (card && removed(card)) active.set(id, card);
      else if (card || reviewed.has(id)) purged.add(id);
    }
  }
  return { purged, active };
}

/** The original DELETE journal only stores row ids. Reconstruct the card
 * and its surviving reviews from the verified complete stream, including
 * earlier operations from this same device. Never infer a state from counts. */
export function reviewHistoryIndex(purged: ReadonlySet<string>) {
  const latest = new Map<string, EngineChange>();
  const stateOwners = new Map<string, string>();
  function observe(row: EngineChange) {
    if (!isReviewRow(row)) return;
    if (row.table_name === cardTable && !purged.has(row.record_id)) return;
    const owner = reviewOwner(row);
    if (owner && !purged.has(owner)) return;
    if (owner && row.table_name === stateTable) stateOwners.set(row.record_id, owner);
    const previous = latest.get(identity(row));
    if (previous && comparePublishedVersions(row, previous) === 0
        && (!recordsSemanticallyEqualForSync(row.data, previous.data)
          || !recordsSemanticallyEqualForSync(previous.data, row.data))) throw new Error('同一复习版本的内容不一致');
    newest(latest, row);
  }
  function chain(id: string) {
    const card = latest.get(keyOf(cardTable, id));
    if (!card || removed(card) || !isJsonObject(card.data) || card.data.id !== id) throw new Error('缺少可核实的卡片正文');
    // An undone rating is a soft-deleted log, still present for causality and
    // idempotence. Dropping its tombstone would resurrect the prior rating.
    const rows = [...latest.values()].filter(row => reviewOwner(row) === id && row.operation !== 'Delete');
    const states = rows.filter(row => row.table_name === stateTable && !removed(row));
    const logs = rows.filter(row => row.table_name === logTable);
    if (states.length > 1 || rows.some(row => !isJsonObject(row.data) || row.data.id !== row.record_id)
        || logs.some(row => !isJsonObject(row.data) || row.data.card_state_id !== states[0]?.record_id)) {
      throw new Error('复习记录与进度不匹配');
    }
    const memory = logs.flatMap(log => {
      const row = latest.get(keyOf(memoryTable, log.record_id));
      if (row && !removed(row) && (!isJsonObject(row.data) || row.data.log_id !== log.record_id)) {
        throw new Error('复习记忆与评分记录不匹配');
      }
      return row && !removed(row) ? [row] : [];
    });
    // A reset can be newer than the card and even its replacement state
    // (SQLite records the DELETE at second precision). Retain the last
    // confirmed purge until a decision has superseded that exact version.
    let reset: EngineChange | undefined;
    for (const [key, owner] of stateOwners) {
      if (owner !== id) continue;
      const row = latest.get(keyOf(stateTable, key));
      if (row?.operation === 'Delete' && row.hard_delete && (!reset || comparePublishedVersions(row, reset) > 0)) reset = row;
    }
    return [card, ...states, ...logs, ...memory, ...(reset ? [reset] : [])];
  }
  return { observe, chain };
}

function withReview(card: DbJson, state?: DbJson): DbJson {
  if (!isJsonObject(card) || card.deleted_at != null) return card;
  if (Object.hasOwn(card, '__sync_card_review')) throw new Error('卡片包含无法核实的复习字段');
  const data = isJsonObject(state) ? state : {};
  return { ...card, __sync_card_review: {
    state_id: data.id ?? null, last_review_ms: data.last_review_ms ?? null,
    reps: data.reps ?? 0, updated_at: data.updated_at ?? null,
  } };
}

/** Only the conflict dialog sees this projection. It is never a card column. */
export function localReviewSnapshot(db: SqlExecutor, id: string, card: DbJson): DbJson {
  if (!isJsonObject(card) || card.deleted_at != null) return card;
  const state = db.get<{ id: string; last_review_ms: number | null; reps: number; updated_at: string }>(
    'SELECT id,last_review_ms,reps,updated_at FROM fsrs_card_states WHERE anki_card_id=?1 AND deleted_at IS NULL', [id]);
  return withReview(card, state);
}

function cloudReviewSnapshot(card: EngineChange, group: readonly EngineChange[]) {
  return withReview(card.data, group.find(row => row.table_name === stateTable)?.data);
}

export function splitReviewSnapshot(snapshot: DbJson) {
  if (!isJsonObject(snapshot)) return { data: snapshot, review: undefined };
  const { __sync_card_review: review, ...data } = snapshot;
  return { data, review };
}

/** Both sides independently purged the card. Only retire an obsolete
 * restoration choice when the same author superseded every held version. */
function bothPurged(
  tx: SqlExecutor, deviceId: string, card: EngineChange, old: EngineChange, previous: readonly EngineChange[],
) {
  if (card.operation !== 'Delete' || !card.hard_delete || !card.source_device_id || !card.source_seq || removed(old)
      || previous.some(row => row.source_device_id !== card.source_device_id || !row.source_seq
        || BigInt(row.source_seq) >= BigInt(card.source_seq!))) return false;
  const matches = tx.run(`UPDATE __sync_conflicts SET resolved_at=datetime('now'),resolution='both_deleted'
    WHERE table_name='anki_cards' AND record_id=?1 AND resolved_at IS NULL
      AND winning_device_id=?2 AND losing_device_id=?3
      AND ((side='local' AND data_hash=?4) OR (side='cloud' AND data_hash=?5))
      AND (SELECT COUNT(*) FROM __sync_conflicts WHERE table_name='anki_cards' AND record_id=?1 AND resolved_at IS NULL)=2
      AND EXISTS (SELECT 1 FROM __change_log WHERE table_name='anki_cards' AND record_id=?1 AND operation='DELETE' AND sync_version=0)`,
  [card.record_id, deviceId, card.source_device_id, computeConflictDataHash(null), computeConflictDataHash(cloudReviewSnapshot(old, previous))]);
  if (matches.changes === 1) throw new Error('本机与云端的删除记录不匹配');
  return matches.changes === 2;
}

export function stageReviewConflicts(
  db: DatabaseHandle, deviceId: string, changes: readonly EngineChange[],
  history: ReturnType<typeof reviewHistoryIndex>, deferred: Set<string>,
) {
  return db.transaction(tx => {
    // The user can edit while the cloud history is being read. Recheck under
    // the write transaction before saving a decision or suppressing a row.
    const { purged, active } = concurrentReviews(tx, changes);
    const held = new Set<string>();
    const hold = (table: string, id: string) => held.add(keyOf(table, id));
    let conflicts = 0;
    ensureConflictTable(tx);
    for (const id of [...purged, ...active.keys()]) {
      const group = purged.has(id) ? history.chain(id) : [active.get(id)!];
      const card = group[0]!;
      const local = getRecordData(tx, cardTable, id, 'id');
      if (!local && isJsonObject(card.data) && typeof card.data.task_id === 'string'
          && !tx.pluck('SELECT EXISTS(SELECT 1 FROM document_tasks WHERE id=?1 AND deleted_at IS NULL)', [card.data.task_id])) {
        throw new Error('原制卡任务已被删除');
      }
      const base = { table_name: cardTable, record_id: id, winning_device_id: deviceId, losing_device_id: card.source_device_id };
      const previous = heldRows(tx, id);
      if (previous.length) {
        const versions = new Map(previous.map(row => [identity(row), serializeSyncChange(row)]));
        if (previous.length !== group.length || group.some(row => versions.get(identity(row)) !== serializeSyncChange(row))) {
          // An extra rating or undo changes the decision, even when the
          // card text did not change. Replace only this held cloud side,
          // invalidating stale expectedConflictIds in any open dialog.
          const old = previous.find(row => row.table_name === cardTable && row.record_id === id);
          if (!old) throw new Error('无法核实原卡片冲突');
          if (!local && removed(card)) {
            if (bothPurged(tx, deviceId, card, old, previous)) {
              for (const row of previous) clearMatchingQuarantine(tx, row);
              continue;
            }
            // A different writer may hold an independent version. Keep
            // its evidence and record the new tombstone as another side.
          } else {
            tx.run(`UPDATE __sync_conflicts SET resolved_at=datetime('now'),resolution='superseded_by_review'
              WHERE table_name='anki_cards' AND record_id=?1 AND side='cloud' AND resolved_at IS NULL
                AND data_hash=?2 AND losing_device_id IS ?3`,
            [id, computeConflictDataHash(cloudReviewSnapshot(old, previous)), old.source_device_id ?? null]);
            for (const row of previous) clearMatchingQuarantine(tx, row);
          }
        }
      }
      if (saveConflictRecord(tx, { ...base, side: 'Local', data: localReviewSnapshot(tx, id, local) })) conflicts++;
      if (saveConflictRecord(tx, { ...base, side: 'Cloud', data: cloudReviewSnapshot(card, group) })) conflicts++;
      for (const row of group) quarantineChange(tx, row, waiting(id));
      reviewConflictKeys(tx, id, hold);
    }
    for (const row of changes) {
      const id = reviewOwner(row);
      if (id && (purged.has(id) || active.has(id))) {
        hold(row.table_name, row.record_id);
        if (row.table_name === logTable) hold(memoryTable, row.record_id);
      }
    }
    for (const key of held) deferred.add(qualifySyncKey('mistakes', key));
    return { conflicts, changes: changes.filter(row => !isReviewRow(row) || !held.has(identity(row))) };
  }, { behavior: 'immediate' });
}

function heldRows(db: SqlExecutor, id: string): EngineChange[] {
  if (!tableHasColumn(db, '__sync_quarantine', 'payload_hash')) return [];
  const rows = db.all<{ payload_json: string; payload_hash: string }>(
    'SELECT payload_json,payload_hash FROM __sync_quarantine WHERE error=?1 ORDER BY id', [waiting(id)],
  );
  return rows.map(row => {
    if (syncPayloadHash(row.payload_json) !== row.payload_hash) throw new Error('暂存的复习历史校验失败');
    const record = parseSyncChange(row.payload_json);
    if (!isReviewRow(record)) throw new Error('暂存的复习数据来源不符');
    return record;
  });
}

export function pendingReviewCard(db: SqlExecutor, id: string, resolution: string) {
  const rows = heldRows(db, id);
  if (!rows.length) return;
  if (resolution !== 'keep_cloud' && resolution !== 'keep_local') throw new Error('请明确选择保留本机或云端的卡片及其复习历史');
  const versions = new Map<string, EngineChange>();
  for (const row of rows) newest(versions, row);
  const card = versions.get(keyOf(cardTable, id));
  if (!card) throw new Error('卡片与暂存的复习数据不匹配');
  const state = rows.find(row => row.table_name === stateTable && !removed(row));
  const reset = rows.find(row => row.table_name === stateTable && row.operation === 'Delete' && row.hard_delete);
  return { ...card,
    stateId: state && resolvePersistedIdAlias(db, stateTable, state.record_id),
    resetAt: reset && normalizeSqliteSecondDeleteTimestamp(reset.changed_at),
  };
}

/** Dependency ordering applies deletes last. An old purge must not erase a
 * later, confirmed restoration, particularly fsrs7_log_memory, which has no
 * updated_at of its own. Require the writer's shared decision clock on both
 * the card and its review data, and verify the values actually took effect. */
export function restoredReviewDeletes(changes: readonly EngineChange[]) {
  const purged = new Set(changes.filter(row => row.table_name === cardTable
    && row.operation === 'Delete' && row.hard_delete).map(row => row.record_id));
  // Keeping the pre-reset history also republishes a decision for a card
  // whose text was never deleted. Verify its shared clock exactly as below.
  const reset = new Set(changes.filter(row => row.table_name === stateTable
    && row.operation === 'Delete' && row.hard_delete).map(row => row.record_id));
  if (reset.size) for (const row of changes) {
    if (row.table_name !== stateTable || !reset.has(row.record_id)) continue;
    const owner = reviewOwner(row);
    if (owner) purged.add(owner);
  }
  if (!purged.size) return;
  const latest = new Map<string, EngineChange>();
  const decisions = new Map<string, EngineChange>();
  const recreated = new Map<string, EngineChange>();
  const decisionKey = (row: EngineChange, id: string, stamp: unknown) =>
    JSON.stringify([row.source_device_id, id, String(stamp)]);
  for (const row of changes) {
    if (!isReviewRow(row) || !row.source_device_id || !row.source_seq || removed(row) || !isJsonObject(row.data)) continue;
    const owner = reviewOwner(row);
    if (row.table_name === cardTable) {
      if (!purged.has(row.record_id) || row.data.id !== row.record_id || !row.data.updated_at) continue;
      decisions.set(decisionKey(row, row.record_id, row.data.updated_at), row);
      if (row.operation === 'Insert') recreated.set(keyOf(row.source_device_id, row.record_id), row);
    } else if (owner && !purged.has(owner)) continue;
    newest(latest, row);
  }
  const groups = new Map<string, EngineChange>();
  for (const row of changes) {
    const id = reviewOwner(row);
    if (!id || !purged.has(id) || !isJsonObject(row.data) || !row.data.updated_at || removed(row)) continue;
    const decision = decisions.get(decisionKey(row, id, row.data.updated_at));
    if (!decision || !row.source_seq) continue;
    groups.set(identity(decision), decision);
    groups.set(identity(row), decision);
    if (row.table_name === logTable) {
      groups.set(keyOf(memoryTable, row.record_id), decision);
      // Rating again before the next upload advances the state beyond
      // the decision clock. A retained log still identifies that state.
      if (typeof row.data.card_state_id === 'string') {
        const key = keyOf(stateTable, row.data.card_state_id);
        const state = latest.get(key);
        if (state && reviewOwner(state) === id && comparePublishedVersions(state, decision) >= 0) groups.set(key, decision);
      }
    }
  }
  return (db: SqlExecutor, deletion: EngineChange): boolean => {
    if (deletion.operation !== 'Delete') return false;
    if (deletion.table_name === cardTable && deletion.source_device_id && deletion.source_seq) {
      const inserted = recreated.get(keyOf(deletion.source_device_id, deletion.record_id));
      if (inserted?.source_seq && BigInt(inserted.source_seq) > BigInt(deletion.source_seq)
          && comparePublishedVersions(inserted, deletion) > 0
          && recordsSemanticallyEqualForSync(getRecordData(db, cardTable, deletion.record_id, 'id'), inserted.data)) return true;
    }
    const key = identity(deletion);
    const decision = groups.get(key), restored = latest.get(key);
    if (!decision || !restored || decision.source_device_id !== restored.source_device_id
        || !isJsonObject(decision.data) || !isJsonObject(restored.data)
        || comparePublishedVersions(decision, deletion) <= 0 || comparePublishedVersions(restored, deletion) <= 0) return false;
    if (restored.table_name === memoryTable && (restored.data.log_id !== restored.record_id
        || restored.changed_at !== decision.data.updated_at)) return false;
    const card = getRecordData(db, cardTable, decision.record_id, 'id');
    const live = getRecordData(db, restored.table_name, restored.record_id, 'id');
    if (!isJsonObject(card) || !decision.data.updated_at
        || !isJsonObject(live) || !recordsSemanticallyEqualForSync(live, restored.data)) return false;
    // Semantic equality intentionally strips updated_at. An older copy
    // with identical scores still needs to release its UNIQUE owner until
    // the later restoration has actually landed.
    if (restored.data.updated_at != null && live.updated_at !== restored.data.updated_at) return false;
    if (card.updated_at === decision.data.updated_at) return recordsSemanticallyEqualForSync(card, decision.data);
    // A fresh device can replay an undo and its redo together. All owner
    // writes precede the logs. Only accept the later clock from the same
    // writer when that exact card landed and its content is unchanged.
    const later = latest.get(identity(decision));
    return !!later?.source_seq && !!decision.source_seq && later.source_device_id === decision.source_device_id
      && BigInt(later.source_seq) > BigInt(decision.source_seq) && comparePublishedVersions(later, decision) > 0
      && isJsonObject(later.data) && card.updated_at === later.data.updated_at
      && recordsSemanticallyEqualForSync(card, later.data)
      && recordsSemanticallyEqualForSync({ ...card, updated_at: decision.data.updated_at }, decision.data);
  };
}

/** Only after an explicit choice, restore the previous owner together with
 * its review chain or supersede the held rows with the confirmed purge.
 * The decision clock orders the restoration after the purge. Never change
 * review_ms, scheduling fields, ratings, or independent mastery events. */
export function settleReviewDecision(
  tx: SqlExecutor, id: string, resolution: string, now: string, epochMs: number, historyBatchId: string,
) {
  const rows = heldRows(tx, id);
  if (!rows.length) return;
  const card = getRecordData(tx, cardTable, id, 'id');
  if (isJsonObject(card) && card.deleted_at == null) {
    let cloud: EngineChange[] = [];
    if (rows.some(row => row.table_name === cardTable && !removed(row))) {
      const history = reviewHistoryIndex(new Set([id]));
      for (const row of rows) history.observe(row);
      const source = history.chain(id).slice(1).filter(row => row.operation !== 'Delete');
      // Use existing aliases for a shared state and the embedded undo
      // snapshot. The chosen history replaces the other state, so do not
      // manufacture an alias back to the state being discarded.
      const aliases = buildDownloadIdAliases(tx, source.filter(row => row.table_name !== stateTable));
      cloud = source.map(row => remapChangeWithAliases(tx, row, row.table_name === memoryTable ? 'log_id' : 'id', aliases));
      for (const row of cloud) {
        const live = getRecordData(tx, row.table_name, row.record_id, 'id');
        if (row.table_name !== memoryTable && (reviewOwner(row) !== id
            || (isJsonObject(live) && live.anki_card_id !== id))) throw new Error('复习状态指向另一张卡片');
      }
      persistIdAliases(tx, aliases);
    }
    const local = new Map<string, { table: string; key: string }>();
    reviewChildKeys(tx, id, (table, key) => {
      if (table === memoryTable && (!tableExists(tx, table)
          || !tx.pluck('SELECT EXISTS(SELECT 1 FROM fsrs7_log_memory WHERE log_id=?1)', [key]))) return;
      local.set(keyOf(table, key), { table, key });
    });
    if (resolution === 'keep_cloud') {
      const selected = new Set(cloud.map(identity));
      for (const [identity, { table, key }] of [...local].reverse()) {
        const pk = table === memoryTable ? 'log_id' : 'id';
        snapshotRecord(tx, historyBatchId, REASON_CONFLICT_RESOLVE, table, key, pk);
        if (selected.has(identity)) continue;
        applySingleChange(tx, { table_name: table, record_id: key, operation: 'Delete', hard_delete: true, data: null,
          changed_at: now, database_name: 'mistakes', suppress_change_log: false }, pk, true, false, { deviceId: '' });
      }
      for (const row of cloud) {
        if (!isJsonObject(row.data)) throw new Error('缺少复习内容');
        if (!local.has(identity(row))) {
          snapshotRecord(tx, historyBatchId, REASON_CONFLICT_RESOLVE, row.table_name, row.record_id,
            row.table_name === memoryTable ? 'log_id' : 'id');
        }
        const data = { ...row.data };
        if (tableHasColumn(tx, row.table_name, 'updated_at')) {
          data.updated_at = timestampForColumn(tx, row.table_name, 'updated_at', now, epochMs, data.updated_at);
        }
        // The selection is a new local publication. Reusing its old cloud
        // author would lift the receiving clock against the decision itself.
        const inserted = applySingleChange(tx, { ...row, data, changed_at: now, suppress_change_log: false,
          source_device_id: null, source_seq: null, change_log_id: null },
          row.table_name === memoryTable ? 'log_id' : 'id', true, false, { deviceId: '' }, true);
        if (!inserted) {
          if (row.table_name !== memoryTable
              || !recordsSemanticallyEqualForSync(getRecordData(tx, memoryTable, row.record_id, 'log_id'), data)) {
            throw new Error('复习历史已有新的变更，请先同步并重新确认');
          }
          ensurePendingChangeLog(tx, memoryTable, row.record_id, 'UPDATE', now);
        }
      }
    } else {
      for (const row of cloud) {
        if (!local.has(identity(row))) ensurePendingChangeLog(tx, row.table_name, row.record_id, 'DELETE', now);
      }
      // A peer already purged this card. Only an explicit keep-local must
      // re-publish its full surviving chain, including previously sent logs.
      for (const { table, key } of local.values()) bumpUpdatedAtAndLog(tx, table, key, now, epochMs);
    }
    if (tableExists(tx, memoryTable)) {
      tx.run(`UPDATE __change_log SET changed_at=?1 WHERE sync_version=0 AND table_name='fsrs7_log_memory'
        AND record_id IN (SELECT id FROM fsrs_review_logs WHERE anki_card_id=?2)`, [now, id]);
    }
  } else if (card === null) {
    ensurePendingChangeLog(tx, cardTable, id, 'DELETE', now);
    tx.run(`UPDATE __change_log SET changed_at=?1 WHERE sync_version=0 AND table_name='anki_cards'
      AND record_id=?2 AND operation='DELETE'`, [now, id]);
  }
  for (const row of rows) clearMatchingQuarantine(tx, row);
}
