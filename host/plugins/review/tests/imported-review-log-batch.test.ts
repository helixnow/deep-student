import { setImmediate } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommandError } from '../../../kernel/api.ts';
import { FSRS_PARAMS_VERSION, type FsrsImportedReviewLog } from '../src/fsrs-types.ts';
import { insertImportedReviewLogsInTx } from '../repository/fsrs.ts';
import { mistakesFixture } from './storage.ts';

const fixtures: ReturnType<typeof mistakesFixture>[] = [];

function setup(): ReturnType<typeof mistakesFixture> {
  const fixture = mistakesFixture();
  fixture.db.run('DELETE FROM __change_log');
  fixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const fixture of fixtures.splice(0)) fixture.dispose();
  await setImmediate();
});

function makeLog(overrides: Partial<FsrsImportedReviewLog> = {}): FsrsImportedReviewLog {
  return {
    rating: 3,
    stateBefore: 1,
    stateAfter: 2,
    scheduledDays: 3,
    elapsedDays: 1,
    reviewMs: 1_700_000_000_000,
    dueAfterMs: 1_700_000_600_000,
    durationMs: 1_200,
    ...overrides,
  };
}

function sequentialLogs(count: number, startMs = 1_700_000_000_000, stepMs = 1_000): FsrsImportedReviewLog[] {
  return Array.from({ length: count }, (_, index) => makeLog({
    rating: (index % 4) + 1,
    reviewMs: startMs + index * stepMs,
    dueAfterMs: startMs + index * stepMs + 60_000,
  }));
}

function stubUuids(): string[] {
  const ids: string[] = [];
  vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(() => {
    const id = `00000000-0000-4000-8000-${String(ids.length + 1).padStart(12, '0')}` as ReturnType<Crypto['randomUUID']>;
    ids.push(id);
    return id;
  });
  return ids;
}

describe('insertImportedReviewLogsInTx batch writes', () => {
  it('writes multiple valid logs in one call and returns the inserted count', () => {
    const { db } = setup();
    const logs = sequentialLogs(60);
    const inserted = insertImportedReviewLogsInTx(db, 'state-batch', 'card-batch', logs, '2026-12-15T00:00:00+00:00');

    expect(inserted).toBe(60);
    expect(Number(db.pluck('SELECT COUNT(*) FROM fsrs_review_logs'))).toBe(60);
    expect(db.all<{ review_ms: number }>('SELECT review_ms FROM fsrs_review_logs ORDER BY rowid').map(row => row.review_ms))
      .toEqual(logs.map(log => log.reviewMs));
  });

  it('filters invalid ratings and timestamps, generates no UUIDs for invalid logs, and preserves valid order', () => {
    const { db } = setup();
    const uuids = stubUuids();
    const logs: FsrsImportedReviewLog[] = [
      makeLog({ rating: 0, reviewMs: 1_000_000 }),
      makeLog({ rating: 5, reviewMs: 1_100_000 }),
      makeLog({ rating: 3.5, reviewMs: 1_200_000 }),
      makeLog({ rating: 2, reviewMs: 0 }),
      makeLog({ rating: 2, reviewMs: -1 }),
      makeLog({ rating: 2, reviewMs: Number.NaN }),
      makeLog({ rating: 2, reviewMs: Number.POSITIVE_INFINITY }),
      makeLog({ rating: 1, reviewMs: 2_000_000, stateBefore: 0, stateAfter: 1 }),
      makeLog({ rating: 4, reviewMs: 2_000_100, stateBefore: 2, stateAfter: 3 }),
    ];

    expect(insertImportedReviewLogsInTx(db, 'state-filter', 'card-filter', logs, '2026-12-15T00:00:00+00:00')).toBe(2);
    expect(uuids).toHaveLength(2);
    const rows = db.all<{ id: string; rating: number; review_ms: number; state_before: number; state_after: number }>(
      'SELECT id, rating, review_ms, state_before, state_after FROM fsrs_review_logs ORDER BY rowid',
    );
    expect(rows).toEqual([
      { id: uuids[0], rating: 1, review_ms: 2_000_000, state_before: 0, state_after: 1 },
      { id: uuids[1], rating: 4, review_ms: 2_000_100, state_before: 2, state_after: 3 },
    ]);
  });

  it('does not execute INSERT for an empty or all-invalid log list', () => {
    const { db } = setup();
    const runSpy = vi.spyOn(db, 'run');
    const nowRfc = '2026-12-15T00:00:00+00:00';

    expect(insertImportedReviewLogsInTx(db, 'state-empty', 'card-empty', [], nowRfc)).toBe(0);
    expect(insertImportedReviewLogsInTx(db, 'state-empty', 'card-empty', [
      makeLog({ rating: 0 }),
      makeLog({ rating: 3, reviewMs: 0 }),
      makeLog({ rating: 3, reviewMs: -10 }),
    ], nowRfc)).toBe(0);

    expect(runSpy).not.toHaveBeenCalled();
    expect(Number(db.pluck('SELECT COUNT(*) FROM fsrs_review_logs'))).toBe(0);
    expect(Number(db.pluck("SELECT COUNT(*) FROM __change_log WHERE table_name = 'fsrs_review_logs'"))).toBe(0);
  });

  it.each([49, 50, 51])('splits %i valid logs at the 50-row batch boundary with at most 750 bound parameters per INSERT', (count) => {
    const { db } = setup();
    const uuids = stubUuids();
    const runSpy = vi.spyOn(db, 'run');
    const logs = sequentialLogs(count);
    const nowRfc = '2026-12-15T00:00:00+00:00';

    expect(insertImportedReviewLogsInTx(db, 'state-boundary', 'card-boundary', logs, nowRfc)).toBe(count);
    const calls = runSpy.mock.calls.map(([query, params]) => ({
      sql: typeof query === 'string' ? query : String((query as { sql?: unknown }).sql ?? ''),
      params: (Array.isArray(params) ? params : []) as unknown[],
    }));
    const expectedBatchSizes = count <= 50 ? [count] : [50, count - 50];

    expect(calls.map(call => call.params.length)).toEqual(expectedBatchSizes.map(size => size * 15));
    expect(calls.every(call => call.params.length <= 750)).toBe(true);
    expect(calls.every(call => !/INSERT\s+OR\s+IGNORE|ON\s+CONFLICT/i.test(call.sql))).toBe(true);
    for (const [index, call] of calls.entries()) {
      const rows = expectedBatchSizes[index]!;
      expect((call.sql.match(/\?/g) ?? []).length).toBe(rows * 15);
    }
    const rows = db.all<{ id: string; review_ms: number }>('SELECT id, review_ms FROM fsrs_review_logs ORDER BY rowid');
    expect(rows.map(row => row.id)).toEqual(uuids);
    expect(rows.map(row => row.review_ms)).toEqual(logs.map(log => log.reviewMs));
  });

  it('generates UUIDs in valid log order and preserves every column, timestamp and NULL value', () => {
    const { db } = setup();
    const uuids = stubUuids();
    const nowRfc = '2026-12-15T00:00:00.123456789+00:00';
    const logs: FsrsImportedReviewLog[] = [
      makeLog({
        rating: 4,
        stateBefore: 2,
        stateAfter: 3,
        scheduledDays: 12.5,
        elapsedDays: 3.25,
        reviewMs: 1_700_000_001_456.9,
        dueAfterMs: 1_700_000_004_567,
        durationMs: 4_567,
      }),
      makeLog({
        rating: 1,
        stateBefore: 0,
        stateAfter: 1,
        scheduledDays: 0,
        elapsedDays: 0,
        reviewMs: 1_700_000_002_000,
        dueAfterMs: 1_700_000_002_999,
        durationMs: null,
      }),
    ];

    expect(insertImportedReviewLogsInTx(db, 'state-fields', 'card-fields', logs, nowRfc)).toBe(2);
    expect(uuids).toHaveLength(2);
    const rows = db.all<Record<string, unknown>>('SELECT * FROM fsrs_review_logs ORDER BY rowid');
    expect(rows).toEqual([
      expect.objectContaining({
        id: uuids[0],
        card_state_id: 'state-fields',
        anki_card_id: 'card-fields',
        rating: 4,
        state_before: 2,
        state_after: 3,
        stability_before: null,
        stability_after: null,
        difficulty_before: null,
        difficulty_after: null,
        scheduled_days: 12.5,
        elapsed_days: 3.25,
        due_before_ms: null,
        due_after_ms: 1_700_000_004_567,
        review_ms: 1_700_000_001_456,
        duration_ms: 4_567,
        fsrs_params_version: FSRS_PARAMS_VERSION,
        created_at: nowRfc,
        updated_at: nowRfc,
        state_before_json: null,
        mastery_synced_at: nowRfc,
        mastery_revert_pending: 0,
        deleted_at: null,
        device_id: null,
        local_version: 0,
      }),
      expect.objectContaining({
        id: uuids[1],
        card_state_id: 'state-fields',
        anki_card_id: 'card-fields',
        rating: 1,
        state_before: 0,
        state_after: 1,
        scheduled_days: 0,
        elapsed_days: 0,
        due_after_ms: 1_700_000_002_999,
        review_ms: 1_700_000_002_000,
        duration_ms: null,
        fsrs_params_version: FSRS_PARAMS_VERSION,
        created_at: nowRfc,
        updated_at: nowRfc,
        state_before_json: null,
        mastery_synced_at: nowRfc,
      }),
    ]);
  });

  it('fires one __change_log INSERT trigger per inserted log', () => {
    const { db } = setup();
    const uuids = stubUuids();
    const logs = sequentialLogs(50);

    expect(insertImportedReviewLogsInTx(db, 'state-trigger', 'card-trigger', logs, '2026-12-15T00:00:00+00:00')).toBe(50);
    const changeRows = db.all<{ record_id: string; operation: string }>(
      "SELECT record_id, operation FROM __change_log WHERE table_name = 'fsrs_review_logs' ORDER BY id",
    );
    expect(changeRows).toHaveLength(50);
    expect(changeRows.map(row => row.record_id)).toEqual(uuids);
    expect(changeRows.every(row => row.operation === 'INSERT')).toBe(true);
  });

  it('rolls back earlier batches and the outer transaction when a mid-batch trigger fails', () => {
    const { db } = setup();
    // 60 logs split into 50 + 10; fail on the 56th log (6th row of the second batch).
    db.exec(`CREATE TRIGGER fail_batch_review_log BEFORE INSERT ON fsrs_review_logs
      WHEN NEW.review_ms = 15500 BEGIN SELECT RAISE(ABORT, 'log batch denied'); END`);
    db.exec(`
      CREATE TABLE fsrs_batch_rollback_evidence (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        log_count INTEGER NOT NULL,
        log_change_count INTEGER NOT NULL,
        state_count INTEGER NOT NULL
      );
      CREATE TRIGGER capture_first_import_log_batch_complete
      AFTER INSERT ON __change_log
      WHEN NEW.table_name = 'fsrs_review_logs'
        AND upper(NEW.operation) = 'INSERT'
        AND (SELECT COUNT(*) FROM fsrs_review_logs) = 50
      BEGIN
        INSERT INTO fsrs_batch_rollback_evidence (log_count, log_change_count, state_count)
        VALUES (
          (SELECT COUNT(*) FROM fsrs_review_logs),
          (SELECT COUNT(*) FROM __change_log
           WHERE table_name = 'fsrs_review_logs' AND upper(operation) = 'INSERT'),
          (SELECT COUNT(*) FROM fsrs_card_states)
        );
      END;
    `);
    const logs = sequentialLogs(60, 10000, 100);
    let caught: unknown;
    let firstBatchEvidence: { log_count: number; log_change_count: number; state_count: number } | undefined;
    let countsBeforeOuterRollback: { logs: number; logChanges: number } | undefined;
    try {
      db.transaction((tx) => {
        tx.run(
          `INSERT INTO anki_decks (id, name, created_at, updated_at)
           VALUES ('tx-rollback-deck', 'tx-rollback-deck', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
        );
        try {
          insertImportedReviewLogsInTx(tx, 'state-rollback', 'card-rollback', logs, '2026-12-15T00:00:00+00:00');
        } catch (error) {
          caught = error;
          firstBatchEvidence = tx.get<{
            log_count: number; log_change_count: number; state_count: number;
          }>(
            'SELECT log_count, log_change_count, state_count FROM fsrs_batch_rollback_evidence ORDER BY id LIMIT 1',
          );
          countsBeforeOuterRollback = {
            logs: Number(tx.pluck('SELECT COUNT(*) FROM fsrs_review_logs')),
            logChanges: Number(tx.pluck(
              "SELECT COUNT(*) FROM __change_log WHERE table_name = 'fsrs_review_logs' AND upper(operation) = 'INSERT'",
            )),
          };
          throw error;
        }
      });
    } catch (error) {
      if (caught === undefined) caught = error;
    }

    expect(caught).toBeInstanceOf(CommandError);
    expect((caught as CommandError).value).toMatchObject({
      error_type: 'Database',
      message: '写入导入复习日志失败: log batch denied',
    });
    expect(firstBatchEvidence).toEqual({ log_count: 50, log_change_count: 50, state_count: 0 });
    expect(countsBeforeOuterRollback).toEqual({ logs: 50, logChanges: 50 });
    expect(Number(db.pluck('SELECT COUNT(*) FROM fsrs_review_logs'))).toBe(0);
    expect(Number(db.pluck("SELECT COUNT(*) FROM __change_log WHERE table_name = 'fsrs_review_logs'"))).toBe(0);
    expect(Number(db.pluck('SELECT COUNT(*) FROM __change_log'))).toBe(0);
    expect(Number(db.pluck('SELECT COUNT(*) FROM fsrs_batch_rollback_evidence'))).toBe(0);
    expect(Number(db.pluck("SELECT COUNT(*) FROM anki_decks WHERE id = 'tx-rollback-deck'"))).toBe(0);
  });
});
