import type { DatabaseHandle, SqlExecutor, SqlParam } from '../../../platform/storage/api.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { serializeSyncChange } from '../src/change-payload.ts';
import { mergeField, fieldMergeColumnsForTable } from '../src/field-merge.ts';
import { ClockDriftSuspectedError, SyncError } from '../src/errors.ts';
import { isProtectedSyncTable, syncClassificationRegistry } from '../src/classification.ts';
import { MAX_DRIFT_MS } from '../src/hlc.ts';
import { isJsonFloat, isJsonObject, parseJsonLossless, stringifyJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import { compareLwwTimestamps, lwwDevicePair, lwwTimestampMillis, timestampValueToLwwString } from '../src/lww.ts';
import { recomputeTodoCompletedPomodorosIfRelevant } from './pomodoro-counts.ts';
import { snapshotRecordWithData } from './history.ts';
import { newBatchId, REASON_POLICY_OVERRIDE } from '../src/history.ts';
import { canonicalizeSyncValueForCompare, getRecordData, recordsSemanticallyEqualForSync, SYNC_FIELD_DELTAS_KEY } from './record-data.ts';
import type { ConflictPolicy } from './conflict-resolver.ts';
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
import { createHasherSync } from '../../../platform/crypto/sync.ts';

export const PENDING_NOTE_HISTORY = '正在等待笔记冲突的处理结果，暂存版本历史';
export const PENDING_CARD_REVIEW = '正在等待记忆卡的删除冲突处理结果，卡片 ID ';
export const PENDING_CASCADE = '正在等待上级记录的删除冲突处理结果，记录 ';

/** A staged child belongs to a visible conflict. Until that generation is
 * resolved it cannot be retried or discarded as a failed, independent row. */
export function pendingOwnerDecisions(db: SqlExecutor) {
  if (!tableHasColumn(db, '__sync_quarantine', 'error') || !tableExists(db, '__sync_conflicts')) {
    return { sql: 'SELECT NULL WHERE 0', params: [] as string[] };
  }
  return { sql: `SELECT q.id FROM __sync_quarantine q
    WHERE q.table_name='note_document_revisions' AND q.error=?1
      AND EXISTS (SELECT 1 FROM __sync_conflicts c WHERE c.table_name='notes' AND c.resolved_at IS NULL
        AND c.record_id=CASE WHEN json_valid(q.payload_json) THEN json_extract(q.payload_json,'$.data.note_id') END)
    OR EXISTS (SELECT 1 FROM __sync_conflicts c WHERE c.table_name='anki_cards' AND c.resolved_at IS NULL
        AND q.error=?2 || c.record_id)
    OR EXISTS (SELECT 1 FROM __sync_conflicts c WHERE c.resolved_at IS NULL
        AND q.error=?3 || c.table_name || ':' || c.record_id)`, params: [PENDING_NOTE_HISTORY, PENDING_CARD_REVIEW, PENDING_CASCADE] };
}

export function pendingOwnerDecisionCount(db: SqlExecutor): number {
  const { sql, params } = pendingOwnerDecisions(db);
  return Number(db.pluck(`SELECT COUNT(*) FROM (${sql})`, params) ?? 0);
}

export function clearMatchingQuarantine(db: SqlExecutor, change: EngineChange): number {
  try {
    return db.run(
      `DELETE FROM __sync_quarantine
       WHERE source_device_id=?1 AND source_seq=?2
         AND table_name=?3 AND record_id=?4 AND operation=?5`,
      [
        sourceDeviceForQuarantine(change),
        sourceSeqForQuarantine(change),
        change.table_name,
        change.record_id,
        change.operation.toUpperCase(),
      ],
    ).changes;
  } catch (error) {
    databaseError(`完成隔离区重放状态迁移失败: ${message(error)}`);
  }
}

export function ensureQuarantineTable(db: SqlExecutor): void {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS __sync_quarantine (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source_device_id TEXT NOT NULL,
          source_seq INTEGER NOT NULL,
          table_name TEXT NOT NULL,
          record_id TEXT NOT NULL,
          operation TEXT NOT NULL,
          payload_json TEXT,
          payload_hash TEXT NOT NULL DEFAULT '',
          baseline_json TEXT,
          baseline_hash TEXT NOT NULL DEFAULT '',
          replay_policy TEXT,
          deferred_with_local_edit INTEGER NOT NULL DEFAULT 0,
          error TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 1,
          first_seen TEXT NOT NULL DEFAULT (datetime('now')),
          last_attempt TEXT NOT NULL DEFAULT (datetime('now')),
          UNIQUE(source_device_id, source_seq, table_name, record_id, operation)
      );
      CREATE INDEX IF NOT EXISTS idx__sync_quarantine_last_attempt
          ON __sync_quarantine(last_attempt);
    `);
  } catch (error) {
    databaseError(`创建 __sync_quarantine 失败: ${message(error)}`);
  }
  for (const [column, definition] of [
    ['payload_hash', "TEXT NOT NULL DEFAULT ''"],
    ['baseline_json', 'TEXT'],
    ['baseline_hash', "TEXT NOT NULL DEFAULT ''"],
    ['replay_policy', 'TEXT'],
    ['deferred_with_local_edit', 'INTEGER NOT NULL DEFAULT 0'],
  ] as const) {
    const exists = Number(pluckSafe<number | bigint>(
      db,
      "SELECT EXISTS(SELECT 1 FROM pragma_table_info('__sync_quarantine') WHERE name=?1)",
      [column],
    ) ?? 0) !== 0;
    if (!exists) {
      try {
        db.run(`ALTER TABLE __sync_quarantine ADD COLUMN ${column} ${definition}`);
      } catch (error) {
        databaseError(`迁移 __sync_quarantine.${column} 失败: ${message(error)}`);
      }
    }
  }
}

export function sourceDeviceForQuarantine(change: EngineChange): string {
  if (change.source_device_id !== undefined && change.source_device_id !== null) return change.source_device_id;
  if (change.database_name !== undefined && change.database_name !== null) return `download:${change.database_name}`;
  return 'download:unknown';
}

export function sourceSeqForQuarantine(change: EngineChange): number | bigint {
  const seq = change.source_seq;
  if (seq != null && BigInt(seq) <= 9223372036854775807n) return seq;
  return change.change_log_id ?? 0;
}

export function stableSyncValueHash(value: DbJson): string {
  const canonical = canonicalizeSyncValueForCompare(value);
  return createHasherSync('SHA-256').update(stringifyJsonLossless(canonical)).digestHex();
}

export function syncPayloadHash(payload: string): string {
  return createHasherSync('SHA-256').update(payload).digestHex();
}

export function quarantineBaseline(
  db: SqlExecutor,
  change: EngineChange,
): [string | null, string] {
  let baseline: DbJson = null;
  if (isProtectedSyncTable(change.database_name, change.table_name)) return [null, stableSyncValueHash(null)];
  try {
    const pk = primaryKeyColumns(db, change.table_name);
    const first = pk[0];
    if (first !== undefined) baseline = getRecordData(db, change.table_name, change.record_id, first) ?? null;
  } catch {
    baseline = null;
  }
  const hash = stableSyncValueHash(baseline);
  return [stringifyJsonLossless(baseline), hash];
}

export function quarantineChange(
  db: SqlExecutor,
  change: EngineChange,
  error: unknown,
  deferred?: { policy: ConflictPolicy; withLocalEdit: boolean },
): void {
  ensureQuarantineTable(db);
  const payloadJson = serializeSyncChange(change);
  const payloadHash = syncPayloadHash(payloadJson);
  const [baselineJson, baselineHash] = quarantineBaseline(db, change);
  try {
    db.run(
      `INSERT INTO __sync_quarantine
       (source_device_id, source_seq, table_name, record_id, operation,
        payload_json, payload_hash, baseline_json, baseline_hash, error, replay_policy, deferred_with_local_edit)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
       ON CONFLICT(source_device_id, source_seq, table_name, record_id, operation)
       DO UPDATE SET
          payload_json = excluded.payload_json,
          payload_hash = excluded.payload_hash,
          baseline_json = COALESCE(__sync_quarantine.baseline_json, excluded.baseline_json),
          baseline_hash = CASE
              WHEN __sync_quarantine.baseline_hash = '' THEN excluded.baseline_hash
              ELSE __sync_quarantine.baseline_hash
          END,
          replay_policy = COALESCE(excluded.replay_policy, __sync_quarantine.replay_policy),
          deferred_with_local_edit = MAX(excluded.deferred_with_local_edit, __sync_quarantine.deferred_with_local_edit),
          error = excluded.error,
          attempts = attempts + 1,
          last_attempt = datetime('now')`,
      [
        sourceDeviceForQuarantine(change),
        sourceSeqForQuarantine(change),
        change.table_name,
        change.record_id,
        change.operation.toUpperCase(),
        payloadJson,
        payloadHash,
        baselineJson,
        baselineHash,
        message(error),
        deferred?.policy ?? null,
        deferred?.withLocalEdit ? 1 : 0,
      ],
    );
  } catch (insertError) {
    databaseError(`写入 __sync_quarantine 失败: ${message(insertError)}`);
  }
}

export function isTransientApplyError(error: unknown): boolean {
  if (error instanceof ClockDriftSuspectedError) return false;
  const text = message(error).toLowerCase();
  return text.includes('database is locked')
    || text.includes('database table is locked')
    || text.includes('sqlite_busy')
    || text.includes('disk i/o')
    || text.includes('database or disk is full')
    || text.includes('out of memory');
}
