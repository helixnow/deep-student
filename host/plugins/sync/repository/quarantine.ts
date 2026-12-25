import { defineQuery, type DatabaseHandle, type SqlExecutor } from '../../../platform/storage/api.ts';
import { differsSemantically, getRecordData } from './record-data.ts';
import { isRecordHeldByV5HeadCommit } from './v5-head-commit.ts';
import { parseSyncChange, type EngineChange } from '../src/change-payload.ts';
import { isProtectedSyncTable } from '../src/classification.ts';
import { SyncError } from '../src/errors.ts';
import { isJsonObject, type DbJson } from '../../../platform/util/lossless-json.ts';
import { applyDownloadedChangesWithConflictGuard } from './apply.ts';
import { ensureConflictTable, saveConflictRecord, type ConflictPolicy } from './conflict-resolver.ts';
import { keyOf } from './apply-shared.ts';
import { lwwTimestampMillis } from '../src/lww.ts';
import { readUpsertVersion, rowClock } from './upsert-versions.ts';
import { logicalRecordId, tableExists } from './sqlite-values.ts';
import { checkPendingFilePurges } from './file-purge-conflict.ts';
import { touchesPendingRecordDecision } from './conflicts.ts';
import { ensureQuarantineTable, pendingOwnerDecisions, quarantineBaseline, stableSyncValueHash, syncPayloadHash } from './apply-quarantine.ts';

export { ensureQuarantineTable, quarantineChange, stableSyncValueHash, syncPayloadHash } from './apply-quarantine.ts';

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function databaseError(detail: string): never {
  throw new SyncError(`Database error: ${detail}`);
}

interface QuarantineCandidate {
  id: number | bigint;
  payload_json: string;
  payload_hash: string;
  baseline_hash: string;
  error: string | null;
  replay_policy: ConflictPolicy | null;
  deferred_with_local_edit: number | bigint;
}

interface QuarantineReplayHooks {
  onApplied?(change: EngineChange): void;
  onConflicts?(saved: number): void;
}

function resolveChangedBaseline(
  db: DatabaseHandle,
  quarantineId: number | bigint,
  change: EngineChange,
  idColumnMap: ReadonlyMap<string, string> | null,
  hooks?: QuarantineReplayHooks,
): boolean {
  const saved = db.transaction(tx => {
    if (isRecordHeldByV5HeadCommit(tx, change, db)) return null;
    const idColumn = idColumnMap?.get(change.table_name) ?? 'id';
    const local = (getRecordData(tx, change.table_name, change.record_id, idColumn) ?? null) as DbJson;
    const cloud: DbJson = change.operation === 'Delete' ? null : change.data ?? null;
    // An earlier replay can already have materialized this same row. Compare
    // both directions so a partial legacy payload cannot hide new local fields.
    const alreadyApplied = change.operation === 'Delete' ? local === null
      : local !== null && cloud !== null && !differsSemantically(local, cloud, change.table_name)
        && !differsSemantically(cloud, local, change.table_name);
    let count = 0;
    if (!alreadyApplied) {
      ensureConflictTable(tx);
      const record = {
        table_name: change.table_name, record_id: change.record_id,
        winning_device_id: null, losing_device_id: change.source_device_id ?? null,
      };
      if (saveConflictRecord(tx, { ...record, side: 'Local', data: local })) count++;
      if (saveConflictRecord(tx, { ...record, side: 'Cloud', data: cloud })) count++;
    }
    try {
      tx.run('DELETE FROM __sync_quarantine WHERE id=?1', [quarantineId]);
    } catch (error) {
      databaseError(`清除已处理的隔离项失败: ${message(error)}`);
    }
    return count;
  }, { behavior: 'immediate' });
  if (saved === null) return false;
  if (saved > 0) hooks?.onConflicts?.(saved);
  return true;
}

function markQuarantineAttempt(db: SqlExecutor, quarantineId: number | bigint, error: string): void {
  try {
    db.run(
      `UPDATE __sync_quarantine
       SET attempts = attempts + 1, error = ?1, last_attempt = datetime('now')
       WHERE id = ?2`,
      [error, quarantineId],
    );
  } catch (updateError) {
    databaseError(`记录隔离 payload 校验失败: ${message(updateError)}`);
  }
}

// Both shards can be quarantined against an absent note. After retrying the
// first, the database has changed. Accept only the exact previous publication
// and its replacement body. The normal apply guard still checks drift and FKs.
function continuesNotePublication(db: SqlExecutor, change: EngineChange, candidate: QuarantineCandidate): boolean {
  const { table_name: table, record_id: id, source_device_id: source, source_seq: seq, data } = change;
  if (change.database_name !== 'vfs' || !source || !seq || BigInt(seq) <= 1n || !change.suppress_change_log
      || candidate.deferred_with_local_edit || candidate.replay_policy !== null
      || candidate.baseline_hash !== stableSyncValueHash(null) || !tableExists(db, '__change_log')) return false;
  const update = table === 'notes' && change.operation === 'Update';
  const remove = table === 'resources' && change.operation === 'Delete' && change.hard_delete && data === null;
  if (!update && !remove) return false;

  if (!db.get(`SELECT 1 FROM __sync_quarantine WHERE id=? AND source_device_id=? AND source_seq=?
      AND table_name=? AND record_id=? AND operation=? AND payload_hash=? AND baseline_json='null'`,
      [candidate.id, source, seq, table, id, change.operation.toUpperCase(), candidate.payload_hash])) return false;

  const current = BigInt(seq);
  const previous = current - 1n;
  function published(name: string, key: string, index: bigint) {
    if (db.get('SELECT 1 FROM __change_log WHERE table_name=? AND record_id=? AND sync_version=0', [name, key])) return;
    const target = { ...change, table_name: name, record_id: key };
    if (isRecordHeldByV5HeadCommit(db, target)) return;
    const live = getRecordData(db, name, key, 'id');
    if (!isJsonObject(live) || live.deleted_at != null) return;
    const clock = rowClock(name, live);
    const version = clock && readUpsertVersion(db, target, live, clock);
    if (version && version.sourceDeviceId === source && version.sourceSeq === index) return live;
  }

  function noteBody(key: string, noteId: string, index: bigint) {
    const body = published('resources', key, index);
    return body?.source_table === 'notes' && body.source_id === noteId && body.type === 'note';
  }

  const old = published(table, id, previous);
  if (!old) return false;
  const clock = rowClock(table, old);
  if (clock === null) return false;
  const before = lwwTimestampMillis(clock);
  const after = lwwTimestampMillis(change.changed_at);
  if (before === null || after === null || after <= before) return false;
  if (update) {
    if (!isJsonObject(data) || data.id !== id || data.deleted_at != null || data.created_at !== old.created_at
        || rowClock(table, data) !== change.changed_at || typeof old.resource_id !== 'string'
        || typeof data.resource_id !== 'string' || data.resource_id === old.resource_id) return false;
    return noteBody(old.resource_id, id, previous) && noteBody(data.resource_id, id, current);
  }
  // An explicit removal can follow only the same shard's verified switch to
  // a different body. A referenced or locally edited resource stays protected.
  if (old.type !== 'note' || old.source_table !== 'notes' || typeof old.source_id !== 'string'
      || (old.ref_count !== 0 && old.ref_count !== 0n) || db.get('SELECT 1 FROM notes WHERE resource_id=?', [id])) return false;
  const note = published('notes', old.source_id, current);
  return typeof note?.resource_id === 'string' && note.resource_id !== id
    && noteBody(note.resource_id, old.source_id, current);
}

function replayQuarantineCandidate(
  db: DatabaseHandle,
  idColumnMap: ReadonlyMap<string, string> | null,
  deviceId: string,
  candidate: QuarantineCandidate,
  allowSyncTestFixtureTables = false,
  hooks?: QuarantineReplayHooks,
): boolean {
  const { id: quarantineId, payload_json: payloadJson, payload_hash: payloadHash, baseline_hash: baselineHash } = candidate;
  if (payloadHash === '' || syncPayloadHash(payloadJson) !== payloadHash) {
    markQuarantineAttempt(db, quarantineId, 'payload hash 缺失或校验失败');
    return false;
  }
  let change: EngineChange;
  try {
    change = parseSyncChange(payloadJson);
  } catch (error) {
    markQuarantineAttempt(db, quarantineId, `payload 解析失败: ${message(error)}`);
    return false;
  }
  if (isProtectedSyncTable(change.database_name, change.table_name) || isRecordHeldByV5HeadCommit(db, change)) return false;
  // Baseline mismatches are promoted to conflicts before the regular apply
  // guard. Keep the original choice and avoid consuming a retry while waiting.
  checkPendingFilePurges(db, [change]);
  if (touchesPendingRecordDecision(db, [change])) return false;
  const [, currentBaselineHash] = quarantineBaseline(db, change);
  if (baselineHash === '' || (currentBaselineHash !== baselineHash
      && !continuesNotePublication(db, change, candidate))) {
    return resolveChangedBaseline(db, quarantineId, change, idColumnMap, hooks);
  }
  const legacyHeadDeferral = candidate.replay_policy === null && candidate.error?.includes('V5 head');
  if (legacyHeadDeferral) {
    const local = getRecordData(db, change.table_name, change.record_id, idColumnMap?.get(change.table_name) ?? 'id');
    if (differsSemantically(local ?? null, change.operation === 'Delete' ? null : change.data ?? null, change.table_name)) {
      return resolveChangedBaseline(db, quarantineId, change, idColumnMap, hooks);
    }
  }

  try {
    const result = applyDownloadedChangesWithConflictGuard(
      db,
      [change],
      { deviceId, idColumnMap, allowSyncTestFixtureTables },
      {
        policy: candidate.replay_policy ?? 'KeepLatest',
        extraPendingLocalKeys: candidate.deferred_with_local_edit || legacyHeadDeferral
          ? new Set([keyOf(change.table_name, logicalRecordId(change.table_name, change.record_id))])
          : undefined,
      },
    );
    const handled = result.apply.failure_count === 0 && !result.conflict.deferred_by_head;
    // A retry can be handled by saving a conflict without applying its payload.
    if (result.conflict.conflicts_saved > 0) hooks?.onConflicts?.(result.conflict.conflicts_saved);
    if (handled && result.apply.success_count > 0) hooks?.onApplied?.(change);
    return handled;
  } catch (error) {
    markQuarantineAttempt(db, quarantineId, message(error));
    throw error;
  }
}

/** `retry_quarantined_change`（mod.rs:6840）。 */
export function retryQuarantinedChange(
  db: DatabaseHandle,
  quarantineId: number | bigint,
  idColumnMap: ReadonlyMap<string, string> | null,
  deviceId: string,
  allowSyncTestFixtureTables = false,
  hooks?: QuarantineReplayHooks,
): boolean {
  ensureQuarantineTable(db);
  let candidate;
  try {
    const { sql, params } = pendingOwnerDecisions(db);
    candidate = db.get(defineQuery<(string | number | bigint)[], QuarantineCandidate>(
      `SELECT id, payload_json, payload_hash, baseline_hash, error, replay_policy, deferred_with_local_edit
       FROM __sync_quarantine WHERE id NOT IN (${sql}) AND id=?${params.length + 1}`,
      { options: { safeIntegers: true } }),
      [...params, quarantineId],
    );
  } catch (error) {
    databaseError(`读取隔离记录失败: ${message(error)}`);
  }
  if (candidate === undefined) return false;
  return replayQuarantineCandidate(
    db,
    idColumnMap,
    deviceId,
    candidate,
    allowSyncTestFixtureTables,
    hooks,
  );
}

/** `replay_quarantined_changes`（mod.rs:6884）：自动重放上限内的条目。 */
export function replayQuarantinedChanges(
  db: DatabaseHandle,
  idColumnMap: ReadonlyMap<string, string> | null,
  maxAttempts: number,
  deviceId: string,
  allowSyncTestFixtureTables = false,
  hooks?: QuarantineReplayHooks,
): number {
  let tableExists = false;
  try {
    tableExists = Boolean(db.pluck(
      "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='__sync_quarantine')",
    ));
  } catch {
    tableExists = false;
  }
  if (!tableExists) return 0;

  ensureQuarantineTable(db);
  let candidates;
  try {
    const { sql, params } = pendingOwnerDecisions(db);
    candidates = db.all(defineQuery<(string | number)[], QuarantineCandidate>(
      `SELECT id, payload_json, payload_hash, baseline_hash, error, replay_policy, deferred_with_local_edit FROM __sync_quarantine
       WHERE payload_json IS NOT NULL AND id NOT IN (${sql}) AND attempts <= ?${params.length + 1}
        ORDER BY id`, { options: { safeIntegers: true } }),
      [...params, Math.trunc(maxAttempts)],
    );
  } catch (error) {
    databaseError(`准备隔离区重放查询失败: ${message(error)}`);
  }

  let replayed = 0;
  for (const candidate of candidates) {
    try {
      if (replayQuarantineCandidate(
        db,
        idColumnMap,
        deviceId,
        candidate,
        allowSyncTestFixtureTables,
        hooks,
      )) {
        replayed += 1;
      }
    } catch {
      break;
    }
  }
  return replayed;
}
