import { afterEach, expect, it, vi } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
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

function importedLog(reviewMs: number, rating = 3) {
  return { reviewMs, rating, stateBefore: 2, stateAfter: 2, scheduledDays: 5, elapsedDays: 3,
    dueAfterMs: reviewMs + 5 * 86_400_000, durationMs: 2000 };
}

it('batches imported states and logs without duplicating active cards or restoring soft-deleted history', async () => {
  const { db, host } = await setup();
  insertTaskAndCard(db, 'doc', 'task', 'card-0');
  for (let i = 1; i < 101; i++) insertCardForTask(db, 'doc', 'task', 'card-' + i);
  const now = 1_790_000_000_000;
  db.transaction(tx => host.ctx.review.enqueueImportedCardsInTx(tx, [
    { cardId: 'card-0', seed: null, reviewLogs: [importedLog(now - 1)] },
    { cardId: 'card-50', seed: null },
  ]));
  db.run("UPDATE fsrs_card_states SET deleted_at = '2026-12-17' WHERE anki_card_id = 'card-0'");
  const cards = Array.from({ length: 101 }, (_, i) => ({
    cardId: 'card-' + i, seed: null,
    reviewLogs: [importedLog(now + 2 * i), importedLog(0), importedLog(now, 5),
      importedLog(now + 2 * i + 1, 4)],
  }));
  const summary = db.transaction(tx => host.ctx.review.enqueueImportedCardsInTx(tx, [...cards, cards[0]!]));
  expect(summary).toEqual({ enqueued: 100, skipped: 2, withHistory: 0, suspended: 0 });
  expect(Number(db.pluck('SELECT COUNT(*) FROM fsrs_card_states'))).toBe(101);
  expect(Number(db.pluck('SELECT COUNT(*) FROM fsrs_review_logs'))).toBe(200);
  expect(Number(db.pluck(`SELECT COUNT(*) FROM fsrs_review_logs l
    JOIN fsrs_card_states s ON s.id = l.card_state_id AND s.anki_card_id = l.anki_card_id
    WHERE l.mastery_synced_at IS NOT NULL AND l.state_before_json IS NULL AND s.deleted_at IS NULL`))).toBe(200);
  expect(fsrsRowCount(db, 'card-50')).toBe(1);
  expect(db.all<{ review_ms: number }>('SELECT review_ms FROM fsrs_review_logs ORDER BY rowid')
    .map(row => Number(row.review_ms))).toEqual(cards.filter(c => c.cardId !== 'card-50')
    .flatMap(c => [c.reviewLogs[0]!.reviewMs, c.reviewLogs[3]!.reviewMs]));
});

it('binds at most 750 parameters across cards and flushes the filtered tail in order', async () => {
  const { db, host } = await setup();
  insertTaskAndCard(db, 'doc', 'task', 'left');
  insertCardForTask(db, 'doc', 'task', 'right');
  db.transaction(tx => {
    const run = vi.spyOn(tx, 'run');
    host.ctx.review.enqueueImportedCardsInTx(tx, [
      { cardId: 'left', seed: null, reviewLogs: Array.from({ length: 49 }, (_, i) => importedLog(i + 1)) },
      { cardId: 'right', seed: null, reviewLogs: [importedLog(50, 0), importedLog(51, 1),
        importedLog(Number.NaN), importedLog(52, 4)] },
    ]);
    const logs = run.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO fsrs_review_logs'));
    expect(logs.map(([, params]) => params?.length)).toEqual([750, 15]);
  });
  const rows = db.all('SELECT anki_card_id, review_ms, rating, duration_ms FROM fsrs_review_logs ORDER BY rowid');
  expect(rows).toHaveLength(51);
  expect(rows.slice(-3)).toEqual([
    { anki_card_id: 'left', review_ms: 49, rating: 3, duration_ms: 2000 },
    { anki_card_id: 'right', review_ms: 51, rating: 1, duration_ms: 2000 },
    { anki_card_id: 'right', review_ms: 52, rating: 4, duration_ms: 2000 },
  ]);
});

it('rolls back the caller transaction when a later batch of imported history fails', async () => {
  const { db, host } = await setup();
  db.exec(`CREATE TRIGGER fail_late_review BEFORE INSERT ON fsrs_review_logs
    WHEN NEW.review_ms = 51 BEGIN SELECT RAISE(ABORT, 'later batch failed'); END;`);
  expect(() => db.transaction(tx => {
    insertTaskAndCard(db, 'doc', 'task', 'card');
    host.ctx.review.enqueueImportedCardsInTx(tx, [{
      cardId: 'card', seed: null, reviewLogs: Array.from({ length: 55 }, (_, i) => importedLog(i + 1)),
    }]);
  })).toThrow(/later batch failed/);
  expect(fsrsRowCount(db, 'card')).toBe(0);
  expect(Number(db.pluck('SELECT COUNT(*) FROM anki_cards'))).toBe(0);
  expect(Number(db.pluck('SELECT COUNT(*) FROM document_tasks'))).toBe(0);
});
