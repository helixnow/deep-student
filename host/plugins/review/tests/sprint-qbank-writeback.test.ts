import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import { createPaths } from '../../../platform/paths/index.ts';
import qbankPlugin from '../../qbank/index.ts';
import type { QbankService } from '../../qbank/api.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import vfsReposPlugin from '../../vfs-repos/index.ts';
import type { VfsReposService } from '../../vfs-repos/api.ts';
import type { MasteryService, SettleSprintSessionRequest } from '../api.ts';
import review from '../index.ts';
import { DailySprintService } from '../src/dailySprintService.ts';
import { ReviewPlanService } from '../src/review-plan.ts';

describe('Sprint writeback with real QBank and VFS repositories', () => {
  it('updates question counters, submissions and root SM-2 exactly once without double mastery', async () => {
    const base = mkdtempSync(join(tmpdir(), 'review-sprint-qbank-'));
    const storage = createStorageService({ baseDir: base, dataLocalDir: base });
    const migration = await storage.migrations.runAll();
    expect(migration.success, String(migration.error)).toBe(true);
    const host = await createTestHost({ plugins: [vfsReposPlugin, review, qbankPlugin], provide: {
      storage, paths: createPaths({ dataDir: base, platform: 'linux', env: { DEVICE_ID: 'sprint-test' } }),
    } });
    try {
      const db = storage.database('vfs');
      db.run(`INSERT INTO exam_sheets (id, exam_name, status, temp_id, metadata_json, preview_json, created_at, updated_at)
        VALUES ('exam_sprint', 'Sprint', 'completed', 'temp_sprint', '{}', '{}', '2026-01-01', '2026-01-01')`);
      const qbank = host.ctx.get('qbank') as QbankService;
      const question = qbank.createQuestion({ exam_id: 'exam_sprint', content: 'Recall the theorem.',
        answer: 'The theorem', question_type: 'short_answer', tags: ['sprint.concept'] });
      const mastery = host.ctx.get('mastery') as MasteryService;
      const repos = host.ctx.get('vfsRepo') as VfsReposService;
      const reviewPlan = new ReviewPlanService(db, repos, mastery).createReviewPlan(question.id, question.exam_id);
      const sprint = new DailySprintService(host.ctx);
      const plan = await sprint.buildDailySprintPlan({ spaceId: null, enableAiVariants: false });
      const item = plan.items.find((entry) => entry.kind === 'mistake_question');
      if (item?.kind !== 'mistake_question') throw new Error('Expected due mistake');
      const record = { sprintItemId: item.sprintItemId, kind: item.kind, rating: 3 as const, passed: true,
        elapsedMs: 32000, conceptTags: item.triage.conceptTags, cardStateId: null, ankiCardId: null,
        planId: item.planId, questionId: item.questionId, originalQuestionId: item.originalQuestionId,
        isVariant: false, mindmapId: null, nodeId: null, alreadyCommittedInline: false };
      const request: SettleSprintSessionRequest = { planSessionId: plan.planSessionId, spaceId: null,
        readinessBefore: plan.readinessBefore, totalElapsedSeconds: 32, completedItems: [record, record] };
      const settled = sprint.settleSprintSession(request);
      expect(settled.totalCompleted).toBe(1);
      expect(settled.firstRatingPassedCount).toBe(1);
      expect(settled.aiHelpOpenedCount).toBeUndefined();
      expect(settled.firstRatingWithoutAiCount).toBeUndefined();
      expect(qbank.getQuestion(question.id)?.attempt_count).toBe(1);
      expect(qbank.getQuestion(question.id)?.correct_count).toBe(1);
      expect(repos.reviewPlans.getPlan(db, reviewPlan.id)?.total_reviews).toBe(1);
      expect(db.pluck<number>('SELECT COUNT(*) FROM answer_submissions WHERE question_id = ?1', [question.id])).toBe(1);
      expect(mastery.getState('sprint.concept')?.total).toBe(1);
      expect(new DailySprintService(host.ctx).settleSprintSession(request)).toEqual(settled);
      expect(qbank.getQuestion(question.id)?.attempt_count).toBe(1);
      expect(repos.reviewPlans.getPlan(db, reviewPlan.id)?.total_reviews).toBe(1);
      expect(db.pluck<number>('SELECT SUM(seconds) FROM study_time_daily')).toBe(32);

      const inlineSession = 'inline-receipts';
      const inline = { ...record, alreadyCommittedInline: true };
      const receipt = qbank.submitAnswer(question.id, '', false, `sprint:${inlineSession}:${inline.sprintItemId}`);
      expect(receipt.submission_id).toBeTruthy();
      const missing = { ...inline, sprintItemId: 'missing-receipt' };
      const noCard = { ...record, sprintItemId: 'no-card', kind: 'fsrs_card' as const, cardStateId: null };
      const mixed = sprint.settleSprintSession({ ...request, planSessionId: inlineSession,
        aiHelpItemIds: [missing.sprintItemId, inline.sprintItemId, noCard.sprintItemId],
        completedItems: [inline, inline, missing, noCard] });
      expect(mixed).toMatchObject({ totalCompleted: 1, passedCount: 0, unconfirmedCount: 2,
        aiHelpOpenedCount: 1, firstRatingPassedCount: 0, firstRatingWithoutAiCount: 0,
        byKind: { mistakes: 1, fsrsCards: 0 } });
      expect(qbank.getQuestion(question.id)?.attempt_count).toBe(2);

      // A visible sprint already has per-day time in the study tracker. Its
      // wall-clock elapsed also includes time spent in the background.
      const trackedId = 'presence-tracked';
      qbank.submitAnswer(question.id, '', true, `sprint:${trackedId}:${inline.sprintItemId}`);
      const before = db.all('SELECT * FROM study_time_daily');
      const tracked: SettleSprintSessionRequest = {
        ...request, planSessionId: trackedId, totalElapsedSeconds: 3720, studyTimeSource: 'presence', completedItems: [inline],
      };
      const result = sprint.settleSprintSession(tracked);
      expect(result).toMatchObject({ totalCompleted: 1, totalElapsedSeconds: 3720, studyTimeRecordedSeconds: 0 });
      expect(new DailySprintService(host.ctx).settleSprintSession(tracked)).toEqual(result);
      expect(db.all('SELECT * FROM study_time_daily')).toEqual(before);

      const retryId = 'again-then-pass';
      qbank.submitAnswer(question.id, '', true, `sprint:${retryId}:${inline.sprintItemId}`);
      const retry = sprint.settleSprintSession({
        ...tracked, planSessionId: retryId, aiHelpItemIds: [],
        completedItems: [{ ...inline, rating: 1, passed: false }, inline],
      });
      expect(retry).toMatchObject({ totalCompleted: 1, passedCount: 1, againCount: 1,
        firstRatingPassedCount: 0, firstRatingWithoutAiCount: 0, aiHelpOpenedCount: 0 });

      const unconfirmed = sprint.settleSprintSession({ ...request, planSessionId: 'different-session',
        completedItems: [inline, noCard] });
      expect(unconfirmed).toMatchObject({ totalCompleted: 0, passedCount: 0, unconfirmedCount: 2,
        studyTimeRecordedSeconds: 0, masteryEventsWritten: 0 });
    } finally {
      await host.dispose();
      storage.dispose();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('keeps newly created mistake plans due during 00:00–04:00 before dayRolloverHour', async () => {
    vi.useFakeTimers();
    // 00:30 local time (< default dayRolloverHour = 4): logicalTodayKey is previous calendar day,
    // while review_plans.next_review_date is written using todayLocal().
    vi.setSystemTime(new Date(2026, 11, 6, 0, 30, 0, 0));
    const base = mkdtempSync(join(tmpdir(), 'review-sprint-midnight-'));
    const storage = createStorageService({ baseDir: base, dataLocalDir: base });
    const migration = await storage.migrations.runAll();
    expect(migration.success, String(migration.error)).toBe(true);
    const host = await createTestHost({ plugins: [vfsReposPlugin, review, qbankPlugin], provide: {
      storage, paths: createPaths({ dataDir: base, platform: 'linux', env: { DEVICE_ID: 'sprint-midnight' } }),
    } });
    try {
      const db = storage.database('vfs');
      db.run(`INSERT INTO exam_sheets (id, exam_name, status, temp_id, metadata_json, preview_json, created_at, updated_at)
        VALUES ('exam_mid', 'Midnight', 'completed', 'temp_mid', '{}', '{}', '2026-01-01', '2026-01-01')`);
      const qbank = host.ctx.get('qbank') as QbankService;
      const question = qbank.createQuestion({ exam_id: 'exam_mid', content: 'Midnight check',
        answer: 'OK', question_type: 'short_answer', tags: ['midnight.concept'] });
      const mastery = host.ctx.get('mastery') as MasteryService;
      const repos = host.ctx.get('vfsRepo') as VfsReposService;
      new ReviewPlanService(db, repos, mastery).createReviewPlan(question.id, question.exam_id);
      const sprint = new DailySprintService(host.ctx);
      const plan = await sprint.buildDailySprintPlan({ spaceId: null, enableAiVariants: false });
      const item = plan.items.find((entry) => entry.kind === 'mistake_question');
      expect(item?.kind).toBe('mistake_question');
    } finally {
      vi.useRealTimers();
      await host.dispose();
      storage.dispose();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
