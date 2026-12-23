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
      const question = qbank.createQuestion({ exam_id: 'exam_sprint', content: 'Select the theorem.',
        answer: 'A', question_type: 'single_choice', tags: ['sprint.concept'],
        options: [{ key: 'A', content: 'A theorem' }, { key: 'B', content: 'A conjecture' }] });
      const mastery = host.ctx.get('mastery') as MasteryService;
      const repos = host.ctx.get('vfsRepo') as VfsReposService;
      const reviewPlan = new ReviewPlanService(db, repos, mastery).createReviewPlan(question.id, question.exam_id);
      const sprint = new DailySprintService(host.ctx);
      const plan = await sprint.buildDailySprintPlan({ spaceId: null, enableAiVariants: false });
      const item = plan.items.find((entry) => entry.kind === 'mistake_question');
      if (item?.kind !== 'mistake_question') throw new Error('Expected due mistake');
      expect(item.originalUpdatedAt).toBe(question.updated_at);
      expect(item.planUpdatedAt).toBe(reviewPlan.updated_at);
      const record = { sprintItemId: item.sprintItemId, kind: item.kind, rating: 3 as const, passed: true,
        choiceAnswer: 'A', originalUpdatedAt: item.originalUpdatedAt, planUpdatedAt: item.planUpdatedAt,
        elapsedMs: 32000, conceptTags: item.triage.conceptTags, cardStateId: null, ankiCardId: null,
        planId: item.planId, questionId: item.questionId, originalQuestionId: item.originalQuestionId,
        isVariant: false, mindmapId: null, nodeId: null, alreadyCommittedInline: false };
      const request: SettleSprintSessionRequest = { planSessionId: plan.planSessionId, spaceId: null,
        readinessBefore: plan.readinessBefore, totalElapsedSeconds: 32, completedItems: [record, record] };
      const reviews: unknown[] = [];
      const banks: unknown[] = [];
      host.ctx.backendEvents.listen('review://changed', payload => reviews.push(payload));
      host.ctx.backendEvents.listen('qbank://changed', payload => banks.push(payload));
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
      expect(reviews).toEqual([{ action: 'submit', reason: 'sprint_settled' }]);
      expect(banks).toEqual([{ exam_id: question.exam_id, reason: 'sprint_settled' }]);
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

      const choice = qbank.createQuestion({ exam_id: question.exam_id, content: 'Pick a vowel',
        question_type: 'single_choice', answer: 'A', options: [{ key: 'A', content: 'a' }, { key: 'B', content: 'b' }] });
      qbank.submitAnswer(choice.id, 'B', null, 'first-attempt');
      const choicePlan = repos.reviewPlans.getPlanByQuestion(db, choice.id)!;
      const choiceItem = { ...record, sprintItemId: `mistake:${choicePlan.id}`, planId: choicePlan.id,
        questionId: choice.id, originalQuestionId: choice.id };
      const versions = () => ({ originalUpdatedAt: qbank.getQuestion(choice.id)!.updated_at,
        planUpdatedAt: repos.reviewPlans.getPlan(db, choicePlan.id)!.updated_at });
      const choiceRequest = { ...request, planSessionId: 'choice-submission',
        completedItems: [{ ...choiceItem, ...versions(), choiceAnswer: 'A' }] };
      // Simulate the gap between the two durable writes, before any session receipt.
      const interrupted = vi.spyOn(qbank, 'submitAnswer').mockImplementationOnce(() => {
        throw new Error('interrupted after plan write');
      });
      try {
        expect(() => sprint.settleSprintSession(choiceRequest)).toThrow('interrupted after plan write');
        expect(repos.reviewPlans.getPlan(db, choicePlan.id)?.total_reviews).toBe(1);
        expect(qbank.getSubmissions(choice.id, 10)).toHaveLength(1);
      } finally {
        interrupted.mockRestore();
      }
      const corrected = sprint.settleSprintSession(choiceRequest);
      expect(corrected).toMatchObject({ totalCompleted: 1, passedCount: 1 });
      expect(sprint.settleSprintSession(choiceRequest)).toEqual(corrected);
      expect(qbank.getSubmissions(choice.id, 10)).toMatchObject([
        { user_answer: 'A', is_correct: true, grading_method: 'auto' },
        { user_answer: 'B', is_correct: false, grading_method: 'auto' },
      ]);
      expect(repos.reviewPlans.getHistory(db, choicePlan.id, 10)).toMatchObject([{ user_answer: 'A', passed: true }]);

      // Neither a rating without a choice nor a legacy checkpoint erases actual answers.
      for (const [session, entry] of [
        ['self-only', { ...choiceItem, ...versions(), choiceAnswer: null }],
        ['old-checkpoint', { ...choiceItem, choiceAnswer: undefined, originalUpdatedAt: undefined, planUpdatedAt: undefined }],
      ] as const) {
        expect(sprint.settleSprintSession({ ...request, planSessionId: session,
          completedItems: [entry] }).totalCompleted).toBe(1);
      }
      expect(qbank.getQuestion(choice.id)).toMatchObject({ user_answer: 'A', is_correct: true, attempt_count: 2 });
      expect(repos.reviewPlans.getPlan(db, choicePlan.id)?.total_reviews).toBe(3);
      const uncertainRequest = { ...request, planSessionId: 'again-after-correct',
        completedItems: [{ ...choiceItem, ...versions(), choiceAnswer: 'A', rating: 1 as const, passed: false }] };
      // If syncing the plan's status fails, even the objective counters must roll back.
      const failedStatus = vi.spyOn(repos.questions, 'updateQuestion').mockImplementationOnce(() => {
        throw new Error('interrupted during status sync');
      });
      try {
        expect(() => sprint.settleSprintSession(uncertainRequest)).toThrow('interrupted during status sync');
        expect(qbank.getQuestion(choice.id)).toMatchObject({ attempt_count: 2, correct_count: 1 });
        expect(qbank.getSubmissions(choice.id, 10)).toHaveLength(2);
        expect(repos.reviewPlans.getPlan(db, choicePlan.id)?.total_reviews).toBe(4);
      } finally {
        failedStatus.mockRestore();
      }
      const uncertain = new DailySprintService(host.ctx).settleSprintSession(uncertainRequest);
      expect(uncertain).toMatchObject({ totalCompleted: 1, passedCount: 0 });
      expect(sprint.settleSprintSession(uncertainRequest)).toEqual(uncertain);
      expect(qbank.getSubmissions(choice.id, 1)).toMatchObject([{ user_answer: 'A', is_correct: true }]);
      expect(qbank.getQuestion(choice.id)).toMatchObject({ status: 'review', user_answer: 'A',
        is_correct: true, attempt_count: 3, correct_count: 2 });
      const mistakeIds = () => repos.questions.listMistakes(db, { exam_id: question.exam_id }, 1, 20).items.map(q => q.id);
      expect(mistakeIds()).toContain(choice.id);
      expect(repos.reviewPlans.getPlan(db, choicePlan.id)?.total_reviews).toBe(4);

      const repeat = { ...choiceItem, ...versions() };
      const attempt = sprint.settleSprintSession({ ...request, planSessionId: 'retry-no-choice',
        completedItems: [{ ...repeat, choiceAnswer: 'B', rating: 1, passed: false },
          { ...repeat, choiceAnswer: null, rating: 1, passed: false }] });
      expect(attempt).toMatchObject({ totalCompleted: 1, passedCount: 0 });
      expect(qbank.getQuestion(choice.id)).toMatchObject({ user_answer: 'B', is_correct: false, attempt_count: 4 });
      expect(repos.reviewPlans.getPlan(db, choicePlan.id)?.total_reviews).toBe(5);
      expect(repos.reviewPlans.getHistory(db, choicePlan.id, 1)[0]?.user_answer).toBeNull();

      const fresh = qbank.createQuestion({ exam_id: question.exam_id, content: 'Choose the integer',
        question_type: 'single_choice', answer: 'A', options: [{ key: 'A', content: '1' }, { key: 'B', content: '1/2' }] });
      const freshPlan = new ReviewPlanService(db, repos, mastery).createReviewPlan(fresh.id, fresh.exam_id);
      const wrong = { ...record, sprintItemId: `mistake:${freshPlan.id}`, planId: freshPlan.id,
        originalQuestionId: fresh.id, questionId: fresh.id, choiceAnswer: 'B', rating: 1 as const, passed: false,
        originalUpdatedAt: fresh.updated_at, planUpdatedAt: freshPlan.updated_at };
      const wrongRequest = { ...request, planSessionId: 'interrupted-first-error', completedItems: [wrong] };
      expect(fresh.status).toBe('new');
      const failedFirstAnswer = vi.spyOn(qbank, 'submitAnswer').mockImplementationOnce(() => {
        throw new Error('interrupted before the first submission');
      });
      try {
        expect(() => sprint.settleSprintSession(wrongRequest)).toThrow('interrupted before the first submission');
        expect(repos.reviewPlans.getHistory(db, freshPlan.id, 10)).toMatchObject([{ user_answer: 'B', passed: false }]);
        expect(qbank.getSubmissions(fresh.id, 10)).toEqual([]);
      } finally {
        failedFirstAnswer.mockRestore();
      }
      const recovered = new DailySprintService(host.ctx).settleSprintSession(wrongRequest);
      expect(recovered).toMatchObject({ totalCompleted: 1, passedCount: 0 });
      expect(sprint.settleSprintSession(wrongRequest)).toEqual(recovered);
      expect(qbank.getSubmissions(fresh.id, 10)).toMatchObject([{ user_answer: 'B', is_correct: false }]);
      expect(repos.reviewPlans.getPlan(db, freshPlan.id)?.total_reviews).toBe(1);

      // A prior choice must not trigger a second lapse after the final self-rating.
      const retried = { ...wrong, originalUpdatedAt: qbank.getQuestion(fresh.id)!.updated_at,
        planUpdatedAt: repos.reviewPlans.getPlan(db, freshPlan.id)!.updated_at };
      sprint.settleSprintSession({ ...request, planSessionId: 'retry-then-self-rated-easy',
        completedItems: [retried, { ...retried, choiceAnswer: null, rating: 4, passed: true }] });
      expect(repos.reviewPlans.getPlan(db, freshPlan.id)?.total_reviews).toBe(2);
      expect(repos.reviewPlans.getHistory(db, freshPlan.id, 1)[0]).toMatchObject({ user_answer: null, passed: true });
      expect(qbank.getSubmissions(fresh.id, 10)).toHaveLength(2);

      // A mature plan can graduate on the first concrete submission. A later
      // variant rated Again returns only the original to the mistakes list.
      const mature = qbank.createQuestion({ exam_id: question.exam_id, content: 'Choose the even number', tags: ['parity'],
        question_type: 'single_choice', answer: 'A', options: [{ key: 'A', content: '2' }, { key: 'B', content: '3' }] });
      const maturePlan = new ReviewPlanService(db, repos, mastery).createReviewPlan(mature.id, mature.exam_id);
      db.run(`UPDATE review_plans SET status = 'reviewing', total_reviews = 4, total_correct = 4,
        interval_days = 30, repetitions = 4 WHERE id = ?1`, [maturePlan.id]);
      const matureRecord = { ...record, sprintItemId: `mistake:${maturePlan.id}`, planId: maturePlan.id,
        originalQuestionId: mature.id, questionId: mature.id, originalUpdatedAt: mature.updated_at,
        planUpdatedAt: repos.reviewPlans.getPlan(db, maturePlan.id)!.updated_at, rating: 4 as const };
      sprint.settleSprintSession({ ...request, planSessionId: 'graduate', completedItems: [matureRecord] });
      expect(repos.reviewPlans.getPlan(db, maturePlan.id)).toMatchObject({ status: 'graduated', total_reviews: 5 });
      expect(qbank.getQuestion(mature.id)).toMatchObject({ status: 'mastered', attempt_count: 1, correct_count: 1 });
      const child = qbank.createQuestion({ exam_id: mature.exam_id, parent_id: mature.id, content: 'Choose the odd number', tags: mature.tags,
        question_type: 'single_choice', answer: 'B', options: [{ key: 'A', content: '2' }, { key: 'B', content: '3' }] });
      const variantAgain = { ...matureRecord, questionId: child.id, isVariant: true, variantUpdatedAt: child.updated_at,
        originalUpdatedAt: qbank.getQuestion(mature.id)!.updated_at, planUpdatedAt: repos.reviewPlans.getPlan(db, maturePlan.id)!.updated_at,
        choiceAnswer: 'B', rating: 1 as const, passed: false };
      sprint.settleSprintSession({ ...request, planSessionId: 'variant-again', completedItems: [variantAgain] });
      expect(qbank.getQuestion(mature.id)).toMatchObject({ status: 'review', user_answer: 'A', attempt_count: 1, correct_count: 1 });
      expect(qbank.getQuestion(child.id)).toMatchObject({ status: 'in_progress', user_answer: 'B', attempt_count: 1, correct_count: 1 });
      expect(repos.reviewPlans.getPlan(db, maturePlan.id)?.total_reviews).toBe(6);
      expect(repos.reviewPlans.getHistory(db, maturePlan.id, 1)[0]).toMatchObject({ user_answer: null, passed: false });
      expect(mistakeIds()).toContain(mature.id);
      expect(mistakeIds()).not.toContain(child.id);
      expect(mastery.getState('parity')?.total).toBe(2);

      // The variant inherits the original's tags. A wrong choice belongs to
      // its answer history, while only the original owns the sprint review.
      const variantWrong = { ...variantAgain, choiceAnswer: 'A',
        variantUpdatedAt: qbank.getQuestion(child.id)!.updated_at, originalUpdatedAt: qbank.getQuestion(mature.id)!.updated_at,
        planUpdatedAt: repos.reviewPlans.getPlan(db, maturePlan.id)!.updated_at };
      const variantRequest = { ...request, planSessionId: 'variant-wrong', completedItems: [variantWrong] };
      const variantResult = sprint.settleSprintSession(variantRequest);
      expect(variantResult).toMatchObject({ totalCompleted: 1, passedCount: 0, masteryEventsWritten: 1 });
      expect(new DailySprintService(host.ctx).settleSprintSession(variantRequest)).toEqual(variantResult);
      expect(qbank.getSubmissions(child.id, 10)).toMatchObject([
        { user_answer: 'A', is_correct: false }, { user_answer: 'B', is_correct: true },
      ]);
      expect(qbank.getQuestion(child.id)).toMatchObject({ status: 'in_progress', user_answer: 'A', is_correct: false,
        attempt_count: 2, correct_count: 1 });
      expect(qbank.getQuestion(mature.id)).toMatchObject({ status: 'review', user_answer: 'A', attempt_count: 1 });
      expect(repos.reviewPlans.getPlan(db, maturePlan.id)?.total_reviews).toBe(7);
      expect(mastery.getState('parity')?.total).toBe(3);
      expect(mistakeIds()).not.toContain(child.id);
      expect(repos.reviewPlans.getPlanByQuestion(db, child.id)).toBeNull();

      // A standalone exercise on the same question still owns its own mistake.
      qbank.submitAnswer(child.id, 'A', null, 'standalone-variant');
      expect(mistakeIds()).toContain(child.id);
      expect(repos.reviewPlans.getPlanByQuestion(db, child.id)?.total_reviews).toBe(0);
      expect(mastery.getState('parity')?.total).toBe(4);

      const variantPass = { ...variantAgain, rating: 3 as const, passed: true,
        variantUpdatedAt: qbank.getQuestion(child.id)!.updated_at, originalUpdatedAt: qbank.getQuestion(mature.id)!.updated_at,
        planUpdatedAt: repos.reviewPlans.getPlan(db, maturePlan.id)!.updated_at };
      sprint.settleSprintSession({ ...request, planSessionId: 'variant-pass', completedItems: [variantPass] });
      expect(qbank.getQuestion(child.id)).toMatchObject({ status: 'review', user_answer: 'B', is_correct: true,
        attempt_count: 4, correct_count: 2 });
      expect(repos.reviewPlans.getPlanByQuestion(db, child.id)?.total_reviews).toBe(0);
      expect(repos.reviewPlans.getPlan(db, maturePlan.id)?.total_reviews).toBe(8);
      expect(mastery.getState('parity')?.total).toBe(5);

      const staleChoice = { ...choiceItem, ...versions() };
      qbank.updateQuestion(choice.id, { answer: 'B' }, true);
      const stale = sprint.settleSprintSession({ ...request, planSessionId: 'answer-changed',
        completedItems: [staleChoice] });
      expect(stale).toMatchObject({ totalCompleted: 0, unconfirmedCount: 1 });
      expect(qbank.getQuestion(choice.id)?.attempt_count).toBe(4);
      expect(repos.reviewPlans.getPlan(db, choicePlan.id)?.total_reviews).toBe(5);

      const variant = qbank.createQuestion({ exam_id: question.exam_id, parent_id: choice.id, content: 'Which is a consonant?',
        question_type: 'single_choice', answer: 'B', options: [{ key: 'A', content: 'a' }, { key: 'B', content: 'b' }] });
      const variantEntry = { ...choiceItem, ...versions(), isVariant: true, questionId: variant.id,
        choiceAnswer: 'B', variantUpdatedAt: variant.updated_at };
      qbank.updateQuestion(variant.id, { answer: 'A' }, true);
      expect(sprint.settleSprintSession({ ...request, planSessionId: 'edited-variant',
        completedItems: [variantEntry] })).toMatchObject({ totalCompleted: 0, unconfirmedCount: 1 });
      expect(repos.reviewPlans.getPlan(db, choicePlan.id)?.total_reviews).toBe(5);
      expect(qbank.getSubmissions(variant.id, 1)).toEqual([]);

      const unplanned = { ...choiceItem, originalUpdatedAt: qbank.getQuestion(variant.id)!.updated_at,
        planId: null, planUpdatedAt: null, originalQuestionId: variant.id, questionId: variant.id };
      const laterPlan = new ReviewPlanService(db, repos, mastery).createReviewPlan(variant.id, variant.exam_id);
      expect(sprint.settleSprintSession({ ...request, planSessionId: 'new-plan',
        completedItems: [unplanned] })).toMatchObject({ totalCompleted: 0, unconfirmedCount: 1 });
      expect(repos.reviewPlans.getPlan(db, laterPlan.id)?.total_reviews).toBe(0);
      const onlyRating = { ...unplanned, planId: laterPlan.id, choiceAnswer: undefined,
        planUpdatedAt: undefined, originalUpdatedAt: undefined };
      expect(sprint.settleSprintSession({ ...request, planSessionId: 'old-blank',
        completedItems: [onlyRating] })).toMatchObject({ totalCompleted: 1, passedCount: 1 });
      expect(qbank.getQuestion(variant.id)?.attempt_count).toBe(0);
      expect(qbank.getSubmissions(variant.id, 1)).toEqual([]);

      const beforeDelete = { ...choiceItem, ...versions() };
      const valid = { ...record, originalUpdatedAt: qbank.getQuestion(question.id)!.updated_at,
        planUpdatedAt: repos.reviewPlans.getPlan(db, reviewPlan.id)!.updated_at };
      qbank.deleteQuestion(choice.id);
      expect(sprint.settleSprintSession({ ...request, planSessionId: 'deleted-and-valid',
        completedItems: [beforeDelete, valid] })).toMatchObject({ totalCompleted: 1, unconfirmedCount: 1 });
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
