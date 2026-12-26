import { readFileSync } from 'node:fs';
import { expect, it, onTestFinished } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import type { SettleSprintSessionRequest } from '../api.ts';
import review from '../index.ts';
import { readSprintSettlement } from '../repository/exam-sprint.ts';
import { DailySprintService } from '../src/dailySprintService.ts';
import { FsrsReviewService } from '../src/review.ts';
import { insertTaskAndCard } from './anki-data-layer.ts';
import { mistakesFixture } from './storage.ts';

async function setup() {
  const fixture = mistakesFixture();
  const vfs = fixture.storage.database('vfs');
  for (const name of [
    'V20260130__init.sql',
    'V20260131__add_change_log.sql',
    'V20260718__add_mastery_tables.sql',
    'V20260719__mastery_events_signal.sql',
    'V20260720__mastery_events_sync.sql',
    'V20260909__mastery_events_insight_source.sql',
    'V20261006__study_time.sql',
  ]) {
    vfs.exec(readFileSync(`resources/app/migrations/vfs/${name}`, 'utf8'));
  }
  const host = await createTestHost({ plugins: [review], provide: { storage: fixture.storage } });
  onTestFinished(async () => {
    await host.dispose();
    fixture.dispose();
  });
  const { db } = fixture;
  insertTaskAndCard(db, 'doc-a', 'task-a', 'card-a');
  insertTaskAndCard(db, 'doc-b', 'task-b', 'card-b');
  const fsrs = new FsrsReviewService(db);
  const cards = fsrs.enqueueCards(['card-a', 'card-b']).states;
  const a = cards[0]!;
  const b = cards[1]!;
  const answer = (
    card: typeof a, rating: 1 | 3, elapsedMs: number,
  ): SettleSprintSessionRequest['completedItems'][number] => ({
    kind: 'fsrs_card', sprintItemId: `fsrs:${card.id}`, cardStateId: card.id, ankiCardId: card.ankiCardId,
    rating, passed: rating > 1, elapsedMs, conceptTags: [], alreadyCommittedInline: false,
    planId: null, questionId: null, originalQuestionId: null, isVariant: false, mindmapId: null, nodeId: null,
  });
  const request: SettleSprintSessionRequest = {
    planSessionId: 'retry', spaceId: null, readinessBefore: new DailySprintService(host.ctx).getExamReadiness(),
    totalElapsedSeconds: 12, studyTimeSource: 'presence',
    completedItems: [answer(a, 1, 8000), answer(b, 3, 3000), answer(a, 3, 1000)],
  };
  const logA = `sprint:retry:fsrs:${a.id}`;
  const logB = `sprint:retry:fsrs:${b.id}`;
  const settle = () => new DailySprintService(host.ctx).settleSprintSession(request);
  const receipt = () => readSprintSettlement(db, request.planSessionId);
  const events = () => host.eventsNamed('fsrs://changed');
  const studySeconds = () => vfs.pluck<number>('SELECT COALESCE(SUM(seconds), 0) FROM study_time_daily');
  const mastery = () => vfs.all("SELECT id FROM mastery_events WHERE source = 'fsrs' ORDER BY rowid");
  const interrupt = () => {
    fsrs.suspendCard(b.id);
    expect(settle).toThrow('card is suspended');
    expect(receipt()).toBeNull();
    expect(events()).toEqual([]);
    expect(studySeconds()).toBe(0);
    expect(mastery()).toEqual([{ id: `me_fsrs_${logA}` }]);
    fsrs.unsuspendCard(b.id);
  };
  return { db, host, fsrs, a, b, logA, logB, request, settle, receipt, events, studySeconds, mastery, interrupt };
}

it.each(['fresh', 'lapse', 'final', 'next card'])('keeps sprint retry durations and final card log IDs aligned from %s', async stage => {
  const { db, fsrs, a, b, logA, logB, settle, receipt, events, mastery, interrupt } = await setup();
  if (stage === 'lapse' || stage === 'final') {
    const options = { desiredRetention: 0.88, compressInterval: (days: number) => days };
    fsrs.rateWithMasteryBias(a.id, 1, 8000, null, null, { ...options, operationId: `${logA}:lapse` });
    if (stage === 'final') fsrs.rateWithMasteryBias(a.id, 3, 1000, null, null, { ...options, operationId: logA });
    expect(mastery()).toEqual([]);
  }
  if (stage === 'next card') interrupt();

  const settled = settle();
  expect(settled).toMatchObject({
    totalCompleted: 2, passedCount: 2, againCount: 1, firstRatingPassedCount: 1,
    masteryEventsWritten: 2, studyTimeRecordedSeconds: 0, byKind: { fsrsCards: 2 },
  });
  expect(receipt()).toEqual(settled);
  expect(settle()).toEqual(settled);
  expect(mastery()).toEqual([{ id: `me_fsrs_${logA}` }, { id: `me_fsrs_${logB}` }]);
  expect(fsrs.getStats().reviewsToday).toBe(3);
  expect({
    logs: db.all('SELECT id, duration_ms FROM fsrs_review_logs ORDER BY rowid'),
    studyMs: fsrs.getReviewStatistics(7).dailyReviews.reduce((sum, day) => sum + day.studyMs, 0),
    events: events(),
  }).toEqual({
    logs: [
      { id: `${logA}:lapse`, duration_ms: 8000 },
      { id: logA, duration_ms: 1000 },
      { id: logB, duration_ms: 3000 },
    ],
    studyMs: 12000,
    events: [expect.objectContaining({ cards: [
      { id: a.id, ankiCardId: a.ankiCardId, logId: logA },
      { id: b.id, ankiCardId: b.ankiCardId, logId: logB },
    ] })],
  });
});

it.each([false, true])('resumes only unfinished writes and records elapsed fallback once (Again %s)', async again => {
  const { db, a, request, settle, interrupt, studySeconds, events } = await setup();
  delete request.studyTimeSource;
  if (!again) request.completedItems = [request.completedItems[2]!, request.completedItems[1]!];
  interrupt();
  const firstCard = () => db.all('SELECT * FROM fsrs_review_logs WHERE card_state_id = ?1 ORDER BY rowid', [a.id]);
  const before = firstCard();
  expect(before).toHaveLength(again ? 2 : 1);
  const result = settle();
  expect(result).toMatchObject({ totalCompleted: 2, passedCount: 2, studyTimeRecordedSeconds: 12 });
  expect(settle()).toEqual(result);
  expect(studySeconds()).toBe(12);
  expect(firstCard()).toEqual(before);
  expect(events()).toHaveLength(1);
});

it('publishes the settlement receipt before a change listener can redeliver the checkpoint', async () => {
  const { host, request, settle, receipt, events, studySeconds } = await setup();
  request.completedItems = request.completedItems.slice(2);
  delete request.studyTimeSource;
  const observed: ReturnType<typeof receipt>[] = [];
  host.ctx.backendEvents.listen('fsrs://changed', () => {
    observed.push(receipt());
    if (observed.length === 1) settle();
  });
  const result = settle();
  expect(observed).toEqual([result]);
  expect(events()).toHaveLength(1);
  expect(studySeconds()).toBe(12);
});

it.each(['undo', 'later rating'])('rejects a lapse that is no longer current after %s', async change => {
  const { db, fsrs, logA, a, settle, receipt, events } = await setup();
  const operationId = `${logA}:lapse`;
  fsrs.rateWithMasteryBias(a.id, 1, 8000, null, null, {
    operationId, desiredRetention: 0.88, compressInterval: days => days,
  });
  if (change === 'undo') fsrs.undoLastReview(operationId, a.id);
  else fsrs.rate(a.id, 4, 900, null);
  const before = db.all('SELECT * FROM fsrs_review_logs ORDER BY rowid');
  expect(settle).toThrow(expect.objectContaining({ value: expect.objectContaining({ error_type: 'Conflict' }) }));
  expect(db.all('SELECT * FROM fsrs_review_logs ORDER BY rowid')).toEqual(before);
  expect(receipt()).toBeNull();
  expect(events()).toEqual([]);
});

it.each(['undo', 'later rating', 'new score', 'different state', 'different card', 'remove lapse', 'add lapse'])(
  'rejects a conflicting partial settlement without further writes after %s', async change => {
    const { db, a, b, fsrs, request, logA, settle, interrupt, receipt, events, mastery } = await setup();
    const [again, second, final] = request.completedItems;
    if (change === 'add lapse') request.completedItems = [final!, second!];
    interrupt();
    if (change === 'undo') fsrs.undoLastReview(logA, a.id);
    if (change === 'later rating') fsrs.rate(a.id, 4, 900, null);
    if (change === 'new score') final!.rating = 4;
    if (change === 'different state') final!.cardStateId = b.id;
    if (change === 'different card') final!.ankiCardId = b.ankiCardId;
    if (change === 'remove lapse') request.completedItems = [final!, second!];
    if (change === 'add lapse') request.completedItems.unshift(again!);
    const logs = () => db.all('SELECT * FROM fsrs_review_logs ORDER BY rowid');
    const before = logs();
    expect(settle).toThrow(expect.objectContaining({ value: expect.objectContaining({ error_type: 'Conflict' }) }));
    expect(logs()).toEqual(before);
    expect(mastery()).toEqual([{ id: `me_fsrs_${logA}` }]);
    expect(receipt()).toBeNull();
    expect(events()).toEqual([]);
  },
);
