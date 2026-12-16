import { afterEach, expect, it } from 'vitest';
import { CommandError } from '../../../kernel/api.ts';
import { createTestHost } from '../../../kernel/testing.ts';
import type { FsrsImportedReviewLog } from '../src/fsrs-types.ts';
import review from '../index.ts';
import { mistakesFixture } from './storage.ts';

const fixtures: ReturnType<typeof mistakesFixture>[] = [];
const hosts: Awaited<ReturnType<typeof createTestHost>>[] = [];

async function setup() {
  const fixture = mistakesFixture();
  fixtures.push(fixture);
  const host = await createTestHost({ plugins: [review], provide: { storage: fixture.storage } });
  hosts.push(host);
  return { ...fixture, host };
}

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.dispose();
  for (const fixture of fixtures.splice(0)) fixture.dispose();
});

function insertTaskAndCard(
  db: ReturnType<typeof mistakesFixture>['db'],
  documentId: string,
  taskId: string,
  cardId: string,
): void {
  db.run(`INSERT INTO document_tasks (
    id, document_id, original_document_name, segment_index,
    content_segment, status, anki_generation_options_json
  ) VALUES (?1, ?2, 'test.md', 0, 'segment', 'Completed', '{}')`, [taskId, documentId]);
  db.run(`INSERT INTO anki_cards (
    id, task_id, front, back, source_type, source_id
  ) VALUES (?1, ?2, ?3, ?4, 'document', ?5)`, [cardId, taskId, `front-${cardId}`, `back-${cardId}`, documentId]);
}

function insertCardForTask(
  db: ReturnType<typeof mistakesFixture>['db'],
  documentId: string,
  taskId: string,
  cardId: string,
): void {
  db.run(`INSERT INTO anki_cards (
    id, task_id, front, back, source_type, source_id
  ) VALUES (?1, ?2, ?3, ?4, 'document', ?5)`, [cardId, taskId, `front-${cardId}`, `back-${cardId}`, documentId]);
}

function fsrsRowCount(db: ReturnType<typeof mistakesFixture>['db'], cardId: string): number {
  const states = Number(db.pluck('SELECT COUNT(*) FROM fsrs_card_states WHERE anki_card_id = ?1', [cardId]));
  const logs = Number(db.pluck('SELECT COUNT(*) FROM fsrs_review_logs WHERE anki_card_id = ?1', [cardId]));
  return states + logs;
}

function makeImportLog(reviewMs: number): FsrsImportedReviewLog {
  return {
    rating: 3,
    stateBefore: 1,
    stateAfter: 2,
    scheduledDays: 3,
    elapsedDays: 1,
    reviewMs,
    dueAfterMs: reviewMs + 60_000,
    durationMs: 1_000,
  };
}

function importSeed() {
  const now = Date.now();
  return {
    state: 2, stability: 5, difficulty: 4, elapsedDays: 1, scheduledDays: 3,
    reps: 2, lapses: 0, dueMs: now, lastReviewMs: now - 86_400_000, suspended: false,
  };
}

it('review_service_cleanup_shares_the_callers_transaction', async () => {
  const { db, host } = await setup();
  insertTaskAndCard(db, 'doc-tx-delete', 'task-tx-delete', 'card-tx-delete');
  host.ctx.review.enqueueCards(['card-tx-delete']);
  expect(fsrsRowCount(db, 'card-tx-delete')).toBe(1);

  expect(() => db.transaction((tx) => {
    host.ctx.review.cleanupCardDeletionInTx(tx, ['card-tx-delete']);
    tx.run('DELETE FROM anki_cards WHERE id = ?1', ['card-tx-delete']);
    throw new Error('rollback');
  })).toThrow('rollback');
  expect(fsrsRowCount(db, 'card-tx-delete')).toBe(1);
  expect(Number(db.pluck('SELECT COUNT(*) FROM anki_cards WHERE id = ?1', ['card-tx-delete']))).toBe(1);

  db.transaction((tx) => {
    host.ctx.review.cleanupCardDeletionInTx(tx, ['card-tx-delete']);
    tx.run('DELETE FROM anki_cards WHERE id = ?1', ['card-tx-delete']);
  });
  expect(fsrsRowCount(db, 'card-tx-delete')).toBe(0);
  expect(Number(db.pluck('SELECT COUNT(*) FROM anki_cards WHERE id = ?1', ['card-tx-delete']))).toBe(0);
});

it('review_service_enqueue_imported_cards_shares_the_callers_transaction', async () => {
  const { db, host } = await setup();
  insertTaskAndCard(db, 'doc-tx-import', 'task-tx-import', 'card-tx-existing');

  expect(() => db.transaction((tx) => {
    insertCardForTask(db, 'doc-tx-import', 'task-tx-import', 'card-tx-import-rollback');
    host.ctx.review.enqueueImportedCardsInTx(tx, [
      { cardId: 'card-tx-import-rollback', seed: null },
    ]);
    throw new Error('rollback');
  })).toThrow('rollback');
  expect(fsrsRowCount(db, 'card-tx-import-rollback')).toBe(0);
  expect(Number(db.pluck('SELECT COUNT(*) FROM anki_cards WHERE id = ?1', ['card-tx-import-rollback']))).toBe(0);

  const summary = db.transaction((tx) => {
    insertCardForTask(db, 'doc-tx-import', 'task-tx-import', 'card-tx-import-commit');
    return host.ctx.review.enqueueImportedCardsInTx(tx, [
      { cardId: 'card-tx-import-commit', seed: null },
      {
        cardId: 'card-tx-import-commit',
        seed: {
          state: 2, stability: 5, difficulty: 4, elapsedDays: 1, scheduledDays: 3,
          reps: 2, lapses: 0, dueMs: Date.now(), lastReviewMs: Date.now() - 86_400_000,
          suspended: false,
        },
      },
    ]);
  });
  expect(summary).toEqual({ enqueued: 1, skipped: 1, withHistory: 0, suspended: 0 });
  expect(fsrsRowCount(db, 'card-tx-import-commit')).toBe(1);
});

it('review_service_import_summary_counts_history_and_suspended_seeds', async () => {
  const { db, host } = await setup();
  insertTaskAndCard(db, 'doc-tx-seed', 'task-tx-seed', 'card-tx-seed-a');
  insertCardForTask(db, 'doc-tx-seed', 'task-tx-seed', 'card-tx-seed-b');
  const now = Date.now();
  const summary = db.transaction((tx) => host.ctx.review.enqueueImportedCardsInTx(tx, [
    {
      cardId: 'card-tx-seed-a',
      seed: {
        state: 2, stability: 10, difficulty: 5, elapsedDays: 2, scheduledDays: 7,
        reps: 4, lapses: 1, dueMs: now, lastReviewMs: now - 2 * 86_400_000, suspended: true,
      },
    },
    {
      cardId: 'card-tx-seed-b',
      seed: {
        state: 1, stability: null, difficulty: null, elapsedDays: 0, scheduledDays: 0,
        reps: 1, lapses: 0, dueMs: now, lastReviewMs: null, suspended: false,
      },
    },
  ]));
  expect(summary).toEqual({ enqueued: 2, skipped: 0, withHistory: 2, suspended: 1 });
  const suspended = Number(db.pluck(
    'SELECT suspended FROM fsrs_card_states WHERE anki_card_id = ?1', ['card-tx-seed-a'],
  ));
  expect(suspended).toBe(1);
});

it('review_service_imported_log_batches_do_not_duplicate_logs_for_duplicate_or_live_cards', async () => {
  const { db, host } = await setup();
  insertTaskAndCard(db, 'doc-log-dups', 'task-log-dups', 'card-log-first');
  insertCardForTask(db, 'doc-log-dups', 'task-log-dups', 'card-log-second');
  db.run('DELETE FROM __change_log');

  const firstLogs = Array.from({ length: 55 }, (_, index) => makeImportLog(1_700_000_000_000 + index * 1_000));
  const first = db.transaction((tx) => host.ctx.review.enqueueImportedCardsInTx(tx, [
    { cardId: 'card-log-first', seed: importSeed(), reviewLogs: firstLogs },
    { cardId: 'card-log-first', seed: importSeed(), reviewLogs: [makeImportLog(1_800_000_000_000)] },
  ]));
  expect(first).toEqual({ enqueued: 1, skipped: 1, withHistory: 1, suspended: 0 });
  expect(Number(db.pluck("SELECT COUNT(*) FROM fsrs_review_logs WHERE anki_card_id = 'card-log-first'"))).toBe(55);
  expect(Number(db.pluck("SELECT COUNT(*) FROM fsrs_card_states WHERE anki_card_id = 'card-log-first'"))).toBe(1);
  expect(Number(db.pluck("SELECT COUNT(*) FROM __change_log WHERE table_name = 'fsrs_review_logs'"))).toBe(55);

  const second = db.transaction((tx) => host.ctx.review.enqueueImportedCardsInTx(tx, [
    { cardId: 'card-log-first', seed: null, reviewLogs: [makeImportLog(1_900_000_000_000)] },
    { cardId: 'card-log-second', seed: importSeed(), reviewLogs: [makeImportLog(1_950_000_000_000), makeImportLog(1_950_000_001_000)] },
  ]));
  expect(second).toEqual({ enqueued: 1, skipped: 1, withHistory: 1, suspended: 0 });
  expect(Number(db.pluck("SELECT COUNT(*) FROM fsrs_review_logs WHERE anki_card_id = 'card-log-first'"))).toBe(55);
  expect(Number(db.pluck("SELECT COUNT(*) FROM fsrs_review_logs WHERE anki_card_id = 'card-log-second'"))).toBe(2);
  expect(Number(db.pluck("SELECT COUNT(*) FROM __change_log WHERE table_name = 'fsrs_review_logs'"))).toBe(57);
});

it('review_service_imported_log_batch_failure_rolls_back_the_entire_import', async () => {
  const { db, host } = await setup();
  insertTaskAndCard(db, 'doc-log-rollback', 'task-log-rollback', 'card-log-existing');
  db.run('DELETE FROM __change_log');
  db.exec(`CREATE TRIGGER fail_import_log_batch BEFORE INSERT ON fsrs_review_logs
    WHEN NEW.review_ms = 15500 BEGIN SELECT RAISE(ABORT, 'log batch rejected'); END`);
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
  const logs = Array.from({ length: 60 }, (_, index) => makeImportLog(10_000 + index * 100));
  let caught: unknown;
  let firstBatchEvidence: { log_count: number; log_change_count: number; state_count: number } | undefined;
  let countsBeforeOuterRollback: { cards: number; states: number; logs: number; logChanges: number } | undefined;
  try {
    db.transaction((tx) => {
      insertCardForTask(db, 'doc-log-rollback', 'task-log-rollback', 'card-log-rollback');
      try {
        host.ctx.review.enqueueImportedCardsInTx(tx, [
          { cardId: 'card-log-rollback', seed: importSeed(), reviewLogs: logs },
        ]);
      } catch (error) {
        caught = error;
        firstBatchEvidence = tx.get<{
          log_count: number; log_change_count: number; state_count: number;
        }>(
          'SELECT log_count, log_change_count, state_count FROM fsrs_batch_rollback_evidence ORDER BY id LIMIT 1',
        );
        countsBeforeOuterRollback = {
          cards: Number(tx.pluck("SELECT COUNT(*) FROM anki_cards WHERE id = 'card-log-rollback'")),
          states: Number(tx.pluck("SELECT COUNT(*) FROM fsrs_card_states WHERE anki_card_id = 'card-log-rollback'")),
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
    message: '写入导入复习日志失败: log batch rejected',
  });
  expect(firstBatchEvidence).toEqual({ log_count: 50, log_change_count: 50, state_count: 1 });
  expect(countsBeforeOuterRollback).toEqual({ cards: 1, states: 1, logs: 50, logChanges: 50 });
  expect(Number(db.pluck("SELECT COUNT(*) FROM anki_cards WHERE id = 'card-log-rollback'"))).toBe(0);
  expect(Number(db.pluck("SELECT COUNT(*) FROM fsrs_card_states WHERE anki_card_id = 'card-log-rollback'"))).toBe(0);
  expect(Number(db.pluck('SELECT COUNT(*) FROM fsrs_review_logs'))).toBe(0);
  expect(Number(db.pluck(
    "SELECT COUNT(*) FROM __change_log WHERE table_name IN ('fsrs_card_states', 'fsrs_review_logs')",
  ))).toBe(0);
  expect(Number(db.pluck('SELECT COUNT(*) FROM __change_log'))).toBe(0);
  expect(Number(db.pluck('SELECT COUNT(*) FROM fsrs_batch_rollback_evidence'))).toBe(0);
});
