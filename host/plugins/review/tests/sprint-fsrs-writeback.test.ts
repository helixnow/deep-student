import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import type { SettleSprintSessionRequest } from '../api.ts';
import review from '../index.ts';
import { DailySprintService } from '../src/dailySprintService.ts';
import { FsrsReviewService } from '../src/review.ts';
import { insertTaskAndCard } from './anki-data-layer.ts';
import { mistakesFixture } from './storage.ts';

it('keeps sprint retry durations and final card log IDs aligned across settlement replay', async () => {
  const fixture = mistakesFixture();
  const vfs = fixture.storage.database('vfs');
  for (const name of [
    'V20260130__init.sql',
    'V20260131__add_change_log.sql',
    'V20260718__add_mastery_tables.sql',
    'V20260719__mastery_events_signal.sql',
    'V20260720__mastery_events_sync.sql',
    'V20260909__mastery_events_insight_source.sql',
  ]) {
    vfs.exec(readFileSync(`resources/app/migrations/vfs/${name}`, 'utf8'));
  }
  const host = await createTestHost({ plugins: [review], provide: { storage: fixture.storage } });
  try {
    const sprint = new DailySprintService(host.ctx);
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
      planSessionId: 'retry', spaceId: null, readinessBefore: sprint.getExamReadiness(),
      totalElapsedSeconds: 12, studyTimeSource: 'presence',
      completedItems: [answer(a, 1, 8000), answer(b, 3, 3000), answer(a, 3, 1000)],
    };
    const settled = sprint.settleSprintSession(request);
    expect(settled).toMatchObject({ totalCompleted: 2, passedCount: 2, againCount: 1, firstRatingPassedCount: 1 });
    expect(new DailySprintService(host.ctx).settleSprintSession(request)).toEqual(settled);

    const logA = `sprint:retry:fsrs:${a.id}`;
    const logB = `sprint:retry:fsrs:${b.id}`;
    expect({
      logs: db.all('SELECT id, duration_ms FROM fsrs_review_logs ORDER BY rowid'),
      studyMs: fsrs.getReviewStatistics(7).dailyReviews.reduce((sum, day) => sum + day.studyMs, 0),
      events: host.eventsNamed('fsrs://changed'),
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
  } finally {
    await host.dispose();
    fixture.dispose();
  }
});
