import type { DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';
import { toRfc3339, toRfc3339Opts } from '../../../platform/time/index.ts';
import { removed, reviewOwner, type EngineChange } from '../src/change-payload.ts';
import type { DbJson } from '../../../platform/util/lossless-json.ts';
import { isJsonFloat, isJsonObject, parseJsonLossless, stringifyJsonLossless } from '../../../platform/util/lossless-json.ts';
import type { SnapshotBatchSummary } from '../src/history.ts';
import { DEFAULT_MAX_BATCHES, newBatchId, REASON_CONFLICT_RESOLVE, REASON_RESTORED_SOURCE, REASON_ROLLBACK_UNDO, type RollbackOutcome } from '../src/history.ts';
import { SyncError } from '../src/errors.ts';
import { lwwTimestampMillis, timestampValueToLwwString } from '../src/lww.ts';
import { getRecordData, normalizeSqliteSecondDeleteTimestamp, recordsSemanticallyEqualForSync, stampPublishedRecord } from './record-data.ts';
import { columnDeclaredType, logicalRecordId, syncCompositeKeyColumns, tableExists } from './sqlite-values.ts';
import { applyDownloadedChangesForceExactWithHooks } from './apply.ts';
import { checkPendingRecordDecisions, reviewChildKeys } from './conflicts.ts';
import { keyOf } from './apply-shared.ts';
import { bumpUpdatedAtAndLog } from './conflict-copy.ts';
import { validateNoteFormatDecision } from './note-format-decisions.ts';

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

function databaseError(detail: string): never {
  throw new SyncError(`Database error: ${detail}`);
}

const HISTORY_SCHEMA = `
  CREATE TABLE IF NOT EXISTS __sync_record_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    table_name TEXT NOT NULL,
    record_id TEXT NOT NULL,
    existed INTEGER NOT NULL CHECK(existed IN (0,1)),
    data_json TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    rolled_back_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx__sync_record_history_batch
    ON __sync_record_history(batch_id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx__sync_record_history_dedup
    ON __sync_record_history(batch_id, table_name, record_id);
`;

/** history.rs:72-94. */
export function ensureHistoryTable(db: SqlExecutor): void {
  try {
    db.exec(HISTORY_SCHEMA);
  } catch (error) {
    databaseError(`创建 __sync_record_history 失败: ${message(error)}`);
  }
}

function pruneBatches(db: SqlExecutor, maxBatches: number): number {
  ensureHistoryTable(db);
  try {
    return db.run(
      `DELETE FROM __sync_record_history WHERE reason<>?2 AND batch_id NOT IN (
         SELECT batch_id FROM __sync_record_history WHERE reason<>?2
         GROUP BY batch_id
         ORDER BY MAX(id) DESC
         LIMIT ?1
       )`,
      [Math.trunc(maxBatches), REASON_RESTORED_SOURCE],
    ).changes;
  } catch (error) {
    databaseError(`清理历史快照失败: ${message(error)}`);
  }
}

/** history.rs:102-149. */
export function snapshotRecordWithData(
  db: SqlExecutor,
  batchId: string,
  reason: string,
  tableName: string,
  recordId: string,
  current: DbJson,
): boolean {
  ensureHistoryTable(db);
  let dataJson: string | null = null;
  if (current !== null) {
    try {
      dataJson = stringifyJsonLossless(current);
    } catch (error) {
      databaseError(`序列化快照数据失败: ${message(error)}`);
    }
  }
  let inserted: number;
  try {
    inserted = db.run(
      `INSERT INTO __sync_record_history
       (batch_id, reason, table_name, record_id, existed, data_json)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(batch_id, table_name, record_id) DO NOTHING`,
      [batchId, reason, tableName, recordId, current === null ? 0 : 1, dataJson],
    ).changes;
  } catch (error) {
    databaseError(`写入记录快照失败: ${message(error)}`);
  }
  if (inserted > 0) {
    let batchRows = 0;
    try {
      batchRows = db.pluck<number>(
        'SELECT COUNT(*) FROM __sync_record_history WHERE batch_id = ?1',
        [batchId],
      ) ?? 0;
    } catch {
      batchRows = 0;
    }
    if (batchRows === 1) {
      try {
        pruneBatches(db, DEFAULT_MAX_BATCHES);
      } catch {
        // history.rs:145: retention cleanup must not block the snapshot itself.
        return inserted > 0;
      }
    }
  }
  return inserted > 0;
}

/** history.rs:175-189. */
export function pruneBatchesToCap(db: SqlExecutor, maxBatches: number): number {
  return pruneBatches(db, maxBatches);
}

interface RawBatchRow {
  batch_id: string;
  reason: string;
  created_at: string;
  record_count: number;
  rolled_back_at: string | null;
}

/** history.rs:202-241. */
export function listBatches(db: SqlExecutor, limit: number): SnapshotBatchSummary[] {
  let tableExists: boolean;
  try {
    tableExists = Boolean(db.pluck(
      "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='__sync_record_history')",
    ));
  } catch {
    tableExists = false;
  }
  if (!tableExists) return [];

  let rows: RawBatchRow[];
  try {
    rows = db.all<RawBatchRow>(
      `SELECT batch_id, reason, MIN(created_at) AS created_at, COUNT(*) AS record_count,
              MAX(rolled_back_at) AS rolled_back_at
       FROM __sync_record_history
       GROUP BY batch_id
       ORDER BY MAX(id) DESC
       LIMIT ?1`,
      [Math.trunc(limit)],
    );
  } catch (error) {
    databaseError(`查询快照批次失败: ${message(error)}`);
  }
  try {
    return rows.map(row => ({
      batch_id: row.batch_id,
      reason: row.reason,
      created_at: row.created_at,
      record_count: Math.max(0, row.record_count),
      rolled_back_at: row.rolled_back_at,
    }));
  } catch (error) {
    databaseError(`解析快照批次失败: ${message(error)}`);
  }
}

interface HistorySnapshotRow {
  reason: string;
  table_name: string;
  record_id: string;
  existed: boolean;
  data_json: string | null;
}

/** `snapshot_record`（history.rs:150）：读取当前行后写快照。 */
export function snapshotRecord(
  db: SqlExecutor,
  batchId: string,
  reason: string,
  tableName: string,
  recordId: string,
  idColumn: string,
): boolean {
  const current = getRecordData(db, tableName, recordId, idColumn);
  return snapshotRecordWithData(db, batchId, reason, tableName, recordId, current);
}

/** Earlier snapshots used JSON.stringify on JsonFloat instances, embedding
 * their two JS fields. Decode that exact representation at the SQL boundary
 * only. Text, user JSON, nested objects and the original snapshot stay intact. */
function readSnapshotData(db: SqlExecutor, table: string, raw: string): DbJson {
  const row = parseJsonLossless(raw);
  if (!isJsonObject(row)) return row;
  for (const [column, cell] of Object.entries(row)) {
    if (!isJsonObject(cell) || Object.keys(cell).length !== 2 || typeof cell.source !== 'string'
      || !('value' in cell) || !/^(?:REAL|FLOAT|DOUBLE|NUMERIC|DECIMAL)\b/i.test(columnDeclaredType(db, table, column) ?? '')) continue;
    const number = parseJsonLossless(cell.source);
    const value = isJsonFloat(cell.value) ? cell.value.value : cell.value;
    if (!isJsonFloat(number) || !Number.isFinite(number.value) || number.value !== value) {
      databaseError(`快照数值不一致: ${table}.${column}`);
    }
    row[column] = number;
  }
  return row;
}

function recordLwwMillis(data: DbJson | null | undefined): bigint | null {
  if (data === null || data === undefined || !isJsonObject(data)) return null;
  let best: bigint | null = null;
  for (const key of ['updated_at', 'deleted_at']) {
    const timestamp = timestampValueToLwwString(data[key]);
    if (timestamp === null) continue;
    const millis = lwwTimestampMillis(timestamp);
    if (millis !== null && (best === null || millis > best)) best = millis;
  }
  return best;
}

/** `next_rollback_timestamp`（history.rs:275）。 */
function nextRollbackTimestamp(
  db: SqlExecutor,
  tableName: string,
  recordId: string,
  current: DbJson | null,
  snapshot: DbJson | null,
): { millis: bigint; rfc3339: string } {
  const nowMillis = BigInt(Date.now());
  let observed: bigint | null = null;
  for (const value of [recordLwwMillis(current), recordLwwMillis(snapshot)]) {
    if (value !== null && (observed === null || value > observed)) observed = value;
  }

  let hasDeleteVersions = false;
  try {
    hasDeleteVersions = Boolean(db.pluck(
      "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='__sync_delete_versions')",
    ));
  } catch {
    hasDeleteVersions = false;
  }
  if (hasDeleteVersions) {
    let timestamp: string | null = null;
    try {
      timestamp = db.pluck<string | null>(
        'SELECT changed_at FROM __sync_delete_versions WHERE table_name = ?1 AND record_id = ?2',
        [tableName, recordId],
      ) ?? null;
    } catch (error) {
      databaseError(`读取回退 DELETE 版本失败: ${message(error)}`);
    }
    if (timestamp !== null) {
      const deleteMillis = lwwTimestampMillis(timestamp);
      if (deleteMillis !== null && (observed === null || deleteMillis > observed)) observed = deleteMillis;
    }
  }
  if (tableExists(db, '__change_log')) {
    try {
      const base = "FROM __change_log WHERE table_name = ?1 AND UPPER(operation) = 'DELETE'";
      const key = logicalRecordId(tableName, recordId);
      const rows = syncCompositeKeyColumns(tableName)
        ? db.all<{ record_id: string; changed_at: string }>(`SELECT record_id, changed_at ${base}`, [tableName])
          .filter(candidate => logicalRecordId(tableName, candidate.record_id) === key)
        : db.all<{ changed_at: string }>(`SELECT changed_at ${base} AND record_id = ?2`, [tableName, recordId]);
      for (const row of rows) {
        const deleteMillis = lwwTimestampMillis(normalizeSqliteSecondDeleteTimestamp(String(row.changed_at)));
        if (deleteMillis !== null && (observed === null || deleteMillis > observed)) observed = deleteMillis;
      }
    } catch (error) {
      databaseError(`读取回退本地 DELETE 日志失败: ${message(error)}`);
    }
  }

  const rollbackMillis = observed !== null && observed >= nowMillis ? observed + 1n : nowMillis;
  const date = new Date(Number(rollbackMillis));
  if (Number.isNaN(date.getTime())) databaseError('生成回退 LWW 时间戳失败');
  return {
    millis: rollbackMillis,
    rfc3339: toRfc3339Opts(rollbackMillis * 1_000_000n, 'Millis', true),
  };
}

/** `refresh_updated_at`（history.rs:315）：保留原值的数值/字符串形态。 */
function refreshUpdatedAt(table: string, data: DbJson, millis: bigint, rfc3339: string): void {
  if (!isJsonObject(data)) return;
  const current = data.updated_at;
  if (current === undefined) return;
  stampPublishedRecord(table, data, typeof current === 'number' || typeof current === 'bigint' ? millis : rfc3339);
}

function loadBatchSnapshots(db: SqlExecutor, batchId: string): HistorySnapshotRow[] {
  let rows;
  try {
    rows = db.all<{ reason: string; table_name: string; record_id: string; existed: number | bigint; data_json: string | null }>(
      `SELECT reason, table_name, record_id, existed, data_json
       FROM __sync_record_history WHERE batch_id = ?1 ORDER BY id ASC`,
      [batchId],
    );
  } catch (error) {
    databaseError(`读取快照失败: ${message(error)}`);
  }
  return rows.map(row => ({
    reason: row.reason,
    table_name: row.table_name,
    record_id: row.record_id,
    existed: Number(row.existed) !== 0,
    data_json: row.data_json,
  }));
}

/** A reset replaces the card's UNIQUE state. A soft delete leaves that key
 * occupied, redirecting the previous state's logs to the retired ID. Only
 * retire a complete replacement branch recorded by this exact batch. */
function prepareReviewRollback(db: SqlExecutor, changes: EngineChange[], snapshots: HistorySnapshotRow[], clocks: Map<string, string>): void {
  const restores = changes.filter(change => change.table_name === 'fsrs_card_states' && reviewOwner(change));
  if (!restores.length) return;
  const deletions = new Map(changes.filter(row => row.operation === 'Delete')
    .map(row => [keyOf(row.table_name, row.record_id), row]));
  for (const restore of restores) {
    const card = reviewOwner(restore)!;
    const state = db.get<{ id: string; updated_at: string }>(
      'SELECT id,updated_at FROM fsrs_card_states WHERE anki_card_id=?1', [card]);
    if (!state || state.id === restore.record_id) continue;
    const reason = snapshots.find(row => row.table_name === restore.table_name && row.record_id === restore.record_id)?.reason;
    if (reason === REASON_CONFLICT_RESOLVE && tableExists(db, '__sync_conflicts')) {
      const decision = db.get<{ resolved_at: string }>(`SELECT resolved_at FROM __sync_conflicts
        WHERE table_name='anki_cards' AND record_id=?1 AND side='cloud' AND resolution='keep_cloud'
        ORDER BY id DESC LIMIT 1`, [card]);
      if (decision && decision.resolved_at !== state.updated_at) {
        databaseError('卡片的复习状态已在冲突处理后修改，无法覆盖后续进度');
      }
    }
    reviewChildKeys(db, card, (table, id) => {
      if (table === 'fsrs7_log_memory' && (!tableExists(db, table)
          || !db.pluck('SELECT 1 FROM fsrs7_log_memory WHERE log_id=?1', [id]))) return;
      const deletion = deletions.get(keyOf(table, id));
      if (!deletion) databaseError('卡片存在快照之外的复习状态或记录，无法回退重置');
      deletion.hard_delete = true;
    });
    // Republish the current card text, never an older copy. Fresh peers
    // recognize a superseded reset only when card and history agree on
    // one decision clock, including any previously uploaded deletion.
    if (!tableExists(db, 'anki_cards')) continue;
    const owner = getRecordData(db, 'anki_cards', card, 'id');
    if (!isJsonObject(owner) || owner.deleted_at != null) continue;
    if (reason === REASON_ROLLBACK_UNDO && owner.updated_at !== state.updated_at) {
      databaseError('卡片或复习状态已在回退后修改，无法覆盖后续进度');
    }
    const branch = changes.filter(row => reviewOwner(row) === card
      || (row.table_name === 'anki_cards' && row.record_id === card && !removed(row)));
    let clock = nextRollbackTimestamp(db, 'anki_cards', card, owner, null);
    for (const row of branch) {
      const millis = lwwTimestampMillis(row.changed_at);
      if (millis !== null && millis > clock.millis) clock = { millis, rfc3339: row.changed_at };
    }
    for (const row of branch) {
      row.changed_at = clock.rfc3339;
      refreshUpdatedAt(row.table_name, row.data, clock.millis, clock.rfc3339);
    }
    clocks.set(card, clock.rfc3339);
  }
}

/** `history.rs:348-540` `rollback_batch`。 */
export function rollbackBatch(
  db: DatabaseHandle,
  batchId: string,
  idColumnMap: ReadonlyMap<string, string> | null,
  databaseName: string | null,
  recomputeMastery?: (tx: SqlExecutor) => void,
): RollbackOutcome {
  ensureHistoryTable(db);

  let alreadyRolledBack: string | null = null;
  try {
    alreadyRolledBack = db.pluck<string | null>(
      'SELECT MAX(rolled_back_at) FROM __sync_record_history WHERE batch_id = ?1',
      [batchId],
    ) ?? null;
  } catch (error) {
    databaseError(`读取快照批次状态失败: ${message(error)}`);
  }
  if (db.get('SELECT 1 FROM __sync_record_history WHERE batch_id=?1 AND reason=?2', [batchId, REASON_RESTORED_SOURCE])) {
    databaseError('备份中的原设备同步记录仅供查看，不能在此设备回滚');
  }
  if (alreadyRolledBack !== null) {
    databaseError(`快照批次 ${batchId} 已回退过，不能重复回退（回退本身已生成新的撤销点批次）`);
  }

  const snapshots = loadBatchSnapshots(db, batchId);
  if (snapshots.length === 0) {
    databaseError(`快照批次 ${batchId} 不存在或已被保留策略清理`);
  }

  const now = toRfc3339();
  const undoBatchId = newBatchId();
  const changes: EngineChange[] = [];
  let skipped = 0;
  let restored = 0;
  let deleted = 0;

  for (const snapshot of snapshots) {
    const idColumn = idColumnMap?.get(snapshot.table_name) ?? 'id';
    const current = getRecordData(db, snapshot.table_name, snapshot.record_id, idColumn) as DbJson | null;
    if (snapshot.existed) {
      if (snapshot.data_json === null) {
        databaseError(`快照数据缺失: ${snapshot.table_name}.${snapshot.record_id}（existed=1 但 data_json 为空）`);
      }
      let value: DbJson;
      try {
        value = readSnapshotData(db, snapshot.table_name, snapshot.data_json);
      } catch (error) {
        databaseError(`解析快照数据失败: ${message(error)}`);
      }
      if (current !== null && recordsSemanticallyEqualForSync(current, value)) {
        skipped += 1;
        continue;
      }
      const rollback = nextRollbackTimestamp(db, snapshot.table_name, snapshot.record_id, current, value);
      refreshUpdatedAt(snapshot.table_name, value, rollback.millis, rollback.rfc3339);
      restored += 1;
      changes.push({
        table_name: snapshot.table_name,
        record_id: snapshot.record_id,
        operation: 'Update',
        data: value,
        changed_at: rollback.rfc3339,
        change_log_id: null,
        database_name: databaseName,
        suppress_change_log: false,
        source_device_id: null,
        source_seq: null,
      });
    } else {
      if (current === null) {
        skipped += 1;
        continue;
      }
      const rollback = nextRollbackTimestamp(db, snapshot.table_name, snapshot.record_id, current, null);
      deleted += 1;
      changes.push({
        table_name: snapshot.table_name,
        record_id: snapshot.record_id,
        operation: 'Delete',
        // Reset physically removes submissions. A soft tombstone would
        // keep the request ID occupied and leak the old verdict on retry.
        ...(snapshot.table_name === 'answer_submissions' && { hard_delete: true }),
        data: null,
        changed_at: rollback.rfc3339,
        change_log_id: null,
        database_name: databaseName,
        suppress_change_log: false,
        source_device_id: null,
        source_seq: null,
      });
    }
  }

  const markNow = now;
  const markBatchId = batchId;
  if (changes.length === 0) {
    try {
      db.run(
        'UPDATE __sync_record_history SET rolled_back_at = ?1 WHERE batch_id = ?2',
        [now, batchId],
      );
    } catch (error) {
      databaseError(`标记快照批次已回退失败: ${message(error)}`);
    }
    return { batch_id: batchId, restored, deleted, skipped, undo_batch_id: undoBatchId };
  }

  const undoTargets = changes.map(change => ({
    table_name: change.table_name,
    record_id: change.record_id,
    id_column: idColumnMap?.get(change.table_name) ?? 'id',
  }));
  const undoBatch = undoBatchId;
  const reviewClocks = new Map<string, string>();

  applyDownloadedChangesForceExactWithHooks(
    db,
    changes,
    { deviceId: '', idColumnMap },
    {
      preflight(tx) {
        checkPendingRecordDecisions(tx, changes);
        prepareReviewRollback(tx, changes, snapshots, reviewClocks);
        for (const target of undoTargets) {
          snapshotRecord(tx, undoBatch, REASON_ROLLBACK_UNDO, target.table_name, target.record_id, target.id_column);
        }
      },
      finalize(tx) {
        for (const change of changes) {
          if (change.table_name === 'note_document_formats') validateNoteFormatDecision(tx, change.record_id);
        }
        for (const [card, clock] of reviewClocks) {
          bumpUpdatedAtAndLog(tx, 'anki_cards', card, clock, Date.parse(clock));
          if (tableExists(tx, 'fsrs7_log_memory') && tableExists(tx, '__change_log')) {
            tx.run(`UPDATE __change_log SET changed_at=?1 WHERE sync_version=0 AND table_name='fsrs7_log_memory'
              AND record_id IN (SELECT id FROM fsrs_review_logs WHERE anki_card_id=?2)`, [clock, card]);
          }
        }
        if (databaseName === 'vfs' && changes.some(change => change.table_name === 'mastery_events')) {
          recomputeMastery?.(tx);
        }
        try {
          tx.run(
            'UPDATE __sync_record_history SET rolled_back_at = ?1 WHERE batch_id = ?2',
            [markNow, markBatchId],
          );
        } catch (error) {
          databaseError(`标记快照批次已回退失败: ${message(error)}`);
        }
      },
    },
  );

  return { batch_id: batchId, restored, deleted, skipped, undo_batch_id: undoBatchId };
}
