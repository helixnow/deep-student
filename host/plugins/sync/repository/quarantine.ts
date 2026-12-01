import { defineQuery, type DatabaseHandle, type SqlExecutor } from '../../../platform/storage/api.ts';
import { differsSemantically, getRecordData } from './record-data.ts';
import { isRecordHeldByV5HeadCommit } from './v5-head-commit.ts';
import { parseSyncChange, type EngineChange } from '../src/change-payload.ts';
import { SyncError } from '../src/errors.ts';
import type { DbJson } from '../../../platform/util/lossless-json.ts';
import { applyDownloadedChangesWithConflictGuard } from './apply.ts';
import { ensureConflictTable, saveConflictRecord, type ConflictPolicy } from './conflict-resolver.ts';
import { keyOf } from './apply-shared.ts';
import { logicalRecordId } from './sqlite-values.ts';
import { ensureQuarantineTable, quarantineBaseline, syncPayloadHash } from './apply-quarantine.ts';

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

function preserveQuarantineBaselineConflict(
  db: DatabaseHandle,
  quarantineId: number | bigint,
  change: EngineChange,
  idColumnMap: ReadonlyMap<string, string> | null,
): boolean {
  return db.transaction(tx => {
    if (isRecordHeldByV5HeadCommit(tx, change, db)) return false;
    ensureConflictTable(tx);
    const idColumn = idColumnMap?.get(change.table_name) ?? 'id';
    const local = (getRecordData(tx, change.table_name, change.record_id, idColumn) ?? null) as DbJson;
    const cloud = (change.data ?? null) as DbJson;
    const cloudDevice = change.source_device_id ?? null;
    saveConflictRecord(tx, {
      table_name: change.table_name,
      record_id: change.record_id,
      side: 'Local',
      data: local,
      winning_device_id: null,
      losing_device_id: cloudDevice,
    });
    saveConflictRecord(tx, {
      table_name: change.table_name,
      record_id: change.record_id,
      side: 'Cloud',
      data: cloud,
      winning_device_id: null,
      losing_device_id: cloudDevice,
    });
    try {
      tx.run('DELETE FROM __sync_quarantine WHERE id=?1', [quarantineId]);
    } catch (error) {
      databaseError(`清除已转冲突的隔离项失败: ${message(error)}`);
    }
    return true;
  }, { behavior: 'immediate' });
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

function replayQuarantineCandidate(
  db: DatabaseHandle,
  idColumnMap: ReadonlyMap<string, string> | null,
  deviceId: string,
  candidate: QuarantineCandidate,
  allowSyncTestFixtureTables = false,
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
  if (isRecordHeldByV5HeadCommit(db, change)) return false;
  const [, currentBaselineHash] = quarantineBaseline(db, change);
  if (baselineHash === '' || currentBaselineHash !== baselineHash) {
    return preserveQuarantineBaselineConflict(db, quarantineId, change, idColumnMap);
  }
  const legacyHeadDeferral = candidate.replay_policy === null && candidate.error?.includes('V5 head');
  if (legacyHeadDeferral) {
    const local = getRecordData(db, change.table_name, change.record_id, idColumnMap?.get(change.table_name) ?? 'id');
    if (differsSemantically(local ?? null, change.data ?? null)) {
      return preserveQuarantineBaselineConflict(db, quarantineId, change, idColumnMap);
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
    return result.apply.failure_count === 0 && !result.conflict.deferred_by_head;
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
): boolean {
  ensureQuarantineTable(db);
  let candidate;
  try {
    candidate = db.get(defineQuery<[number | bigint], QuarantineCandidate>(
      `SELECT id, payload_json, payload_hash, baseline_hash, error, replay_policy, deferred_with_local_edit
       FROM __sync_quarantine WHERE id=?1`,
      { options: { safeIntegers: true } }),
      [quarantineId],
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
  );
}

/** `replay_quarantined_changes`（mod.rs:6884）：自动重放上限内的条目。 */
export function replayQuarantinedChanges(
  db: DatabaseHandle,
  idColumnMap: ReadonlyMap<string, string> | null,
  maxAttempts: number,
  deviceId: string,
  allowSyncTestFixtureTables = false,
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
    candidates = db.all(defineQuery<[number], QuarantineCandidate>(
      `SELECT id, payload_json, payload_hash, baseline_hash, error, replay_policy, deferred_with_local_edit FROM __sync_quarantine
       WHERE payload_json IS NOT NULL AND attempts <= ?1
        ORDER BY id`, { options: { safeIntegers: true } }),
      [Math.trunc(maxAttempts)],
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
      )) {
        replayed += 1;
      }
    } catch {
      break;
    }
  }
  return replayed;
}
