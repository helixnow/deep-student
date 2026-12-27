import type { DatabaseHandle, SqlExecutor, SyncTransaction } from '../../../platform/storage/api.ts';
import type { StudyTimeDay } from '../api.ts';
import { appError } from '../src/errors.ts';
import { isPlainRecord } from '../src/sprint-input.ts';

const SECONDS_PER_DAY = 86400;

type DailyTable = 'study_time_daily' | 'sprint_vfs.study_time_daily';

function readDay(db: SqlExecutor, table: DailyTable, date: string): number {
  return db.pluck<number>(`SELECT seconds FROM ${table} WHERE date = ?1`, [date]) ?? 0;
}

function incrementDay(db: SqlExecutor, table: DailyTable, date: string, seconds: number, nowMs: number): number {
  db.run(`INSERT INTO ${table} (date, seconds, updated_at)
    VALUES (?1, MIN(?2, ?4), ?3)
    ON CONFLICT(date) DO UPDATE SET
      seconds = MIN(?4, study_time_daily.seconds + excluded.seconds),
      updated_at = excluded.updated_at`, [date, Math.max(0, seconds), nowMs, SECONDS_PER_DAY]);
  return readDay(db, table, date);
}

export function addSeconds(db: SqlExecutor, date: string, seconds: number, nowMs: number): StudyTimeDay {
  return { date, seconds: incrementDay(db, 'study_time_daily', date, seconds, nowMs) };
}
export function range(db: SqlExecutor, from: string, to: string): StudyTimeDay[] {
  return db.all<StudyTimeDay>(`SELECT date, seconds FROM study_time_daily
    WHERE date >= ?1 AND date <= ?2 AND seconds > 0 ORDER BY date ASC`, [from, to]);
}
export function totalSeconds(db: SqlExecutor, from: string, to: string): number {
  return db.pluck<number>('SELECT COALESCE(SUM(seconds), 0) FROM study_time_daily WHERE date >= ?1 AND date <= ?2', [from, to])!;
}

function creditSprintSeconds(tx: SyncTransaction, date: string, seconds: number, nowMs: number, attached = false): number {
  if (seconds < 5) return 0;
  // One upsert even for long sessions. Only count the increase below the daily cap.
  const table = attached ? 'sprint_vfs.study_time_daily' : 'study_time_daily';
  const before = readDay(tx, table, date);
  const credit = Math.min(seconds, Math.max(0, SECONDS_PER_DAY - before));
  if (credit > 0 && incrementDay(tx, table, date, credit, nowMs) !== before + credit) {
    throw appError('Database', 'Failed to credit sprint time');
  }
  return credit;
}

// Async writers use a separate connection and are invisible to inTransaction.
// Check each handle's writer slot before ATTACH, ending both deferred scopes
// before we lock the two files. The rest of settlement is synchronous.
function canAttachForSettlement(db: DatabaseHandle): boolean {
  return db.transaction(tx => tx.pluck('PRAGMA locking_mode') === 'normal' && !tx.pluck('PRAGMA query_only'),
    { behavior: 'deferred' });
}

/** Without a local operation marker, use one SQLite COMMIT for the receipt and
 * counter. WAL still provides crash guarantees per file, not across files. */
export function settleWithLegacyTime<T>(
  decks: DatabaseHandle, vfs: DatabaseHandle, date: string, seconds: number, nowMs: number,
  settle: (tx: SyncTransaction, credit: () => number) => T,
): T {
  // Exclusive storage (including OPFS) cannot safely open a second connection.
  // An attachment would also bypass a connection-local trigger or read-only guard.
  if (decks.name !== 'mistakes' || vfs.name !== 'vfs' || decks.inTransaction || vfs.inTransaction ||
      !canAttachForSettlement(vfs) || !canAttachForSettlement(decks) ||
      vfs.pluck("SELECT 1 FROM sqlite_temp_master WHERE type = 'trigger' AND tbl_name = 'study_time_daily'")) {
    throw appError('Database', 'Cannot settle legacy sprint time on this connection');
  }
  const file = vfs.all<{ name: string; file: string }>('PRAGMA database_list').find(row => row.name === 'main')?.file;
  if (!file) throw appError('Database', 'Legacy sprint time requires file-backed storage');
  decks.run('ATTACH DATABASE ?1 AS sprint_vfs', [file]);
  try {
    return decks.transaction(tx => settle(tx, () => creditSprintSeconds(tx, date, seconds, nowMs, true)),
      { behavior: 'immediate' });
  } finally {
    decks.exec('DETACH DATABASE sprint_vfs');
  }
}

export function isSprintTime(value: unknown): value is { totalElapsedSeconds: number; studyTimeRecordedSeconds: number } {
  if (!isPlainRecord(value)) return false;
  const { totalElapsedSeconds: elapsed, studyTimeRecordedSeconds: credited } = value;
  return typeof elapsed === 'number' && Number.isSafeInteger(elapsed) && elapsed >= 0 &&
    typeof credited === 'number' && Number.isSafeInteger(credited) && credited >= 0 &&
    credited <= Math.min(elapsed, SECONDS_PER_DAY) && (credited === 0 || elapsed >= 5);
}

function hasSprintOperations(db: SqlExecutor): boolean {
  return !!db.pluck("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sprint_operations'");
}

function sprintTimeMarker(db: SqlExecutor, sessionId: string) {
  return db.pluck<string>("SELECT result_json FROM sprint_operations WHERE kind = 'time' AND operation_id = ?1", [sessionId]);
}

// The caller has already locked the deck and checked for a winning receipt.
// A caller-owned WAL snapshot can predate a peer's committed time marker.
export function hasRecordedSprintTime(db: DatabaseHandle, sessionId: string): boolean {
  if (db.inTransaction) throw appError('Conflict', 'Cannot verify sprint time in an open transaction');
  return db.transaction(tx => hasSprintOperations(tx) && sprintTimeMarker(tx, sessionId) !== undefined,
    { behavior: 'deferred' });
}

/** The deck receipt lives in another database. Remember this session's first
 * reading in the same write transaction as its local daily counter. */
export function recordSprintTime(
  db: DatabaseHandle, sessionId: string, totalElapsedSeconds: number, tracked: boolean, date: string, nowMs: number,
) {
  // Defer legacy credits until the deck write. Never commit an unmarked increment here.
  return db.transaction(tx => {
    if (!hasSprintOperations(tx)) return null;
    const raw = sprintTimeMarker(tx, sessionId);
    if (raw !== undefined) {
      const saved: unknown = JSON.parse(raw);
      if (!isSprintTime(saved)) throw appError('Conflict', 'Invalid sprint time receipt');
      return saved;
    }

    const studyTimeRecordedSeconds = tracked ? 0 : creditSprintSeconds(tx, date, totalElapsedSeconds, nowMs);
    const result = { totalElapsedSeconds, studyTimeRecordedSeconds };
    const encoded = JSON.stringify(result);
    tx.run(`INSERT INTO sprint_operations (operation_id, kind, result_json)
      VALUES (?1, 'time', ?2)`, [sessionId, encoded]);
    // The affected row count does not account for changes made by triggers.
    if (sprintTimeMarker(tx, sessionId) !== encoded) throw appError('Database', 'Failed to record sprint time');
    return result;
  }, { behavior: 'immediate' });
}
