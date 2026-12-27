import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import { createPaths } from '../../../platform/paths/index.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import qbank from '../index.ts';
import vfsRepos from '../../vfs-repos/index.ts';
import review from '../../review/index.ts';
import { fakeMasteryService } from './support/mastery.ts';
import { rfc3339Now } from '../../../platform/storage/time.ts';
import { parseRfc3339 } from '../../../platform/time/index.ts';
import { createMigratedStorage } from './support/storage.ts';
import { AppError } from '../../../platform/errors/api.ts';
import * as questions from '../repository/questions.ts';
// boundary-allow cross-plugin-impl: L11 真实题目仓储（D1 唯一写入方）
import { QuestionRepo } from '../../vfs-repos/repository/questions.ts';
import { vfsCreateParams } from '../src/question-repository-adapter.ts';
import * as repo from '../repository/practice.ts';
import * as practice from '../src/practice-service.ts';
import { persistGradingResult } from '../src/grading-service.ts';
import type { ApiConfig, LLMManager, LlmStreamingService } from '../../llm/api.ts';
import { llmPracticeGrader } from '../src/llm-grader.ts';
import {
  PracticeGradingFailure, PracticeGradingQueue, runGradingQueue, type PracticeGrader, type PracticeGradingHost,
  type PracticeGradingRequest, type PracticeGradingResponse,
} from '../src/practice-grading-queue.ts';
import type {
  CreateQuestionParams, GradingDiagnostics, PracticeAttempt, Question,
} from '../api.ts';

const NOW = '2026-01-01T00:00:00+00:00';

async function fixture() {
  const { storage, base } = await createMigratedStorage('qbank-grading-queue-');
  const db = storage.database('vfs');
  db.run(`INSERT INTO exam_sheets (id, exam_name, status, temp_id, metadata_json, preview_json,
      created_at, updated_at)
    VALUES ('exam_1', '题目集一', 'completed', 't1', '{}', '{}', ?1, ?1)`, [NOW]);
  const masteryStates: unknown[] = [];
  const questionRepo = new QuestionRepo();
  const host: PracticeGradingHost = {
    db,
    questions: questionRepo,
    deviceId: 'qbank-test-device',
    mastery: () => ({
      recordQbankAnswerWithConn: () => ({ conceptKey: 'k1' }),
      recordQbankVerdictCorrectionWithConn: () => ({ conceptKey: 'k1' }),
      syncLearnerProfile: state => { masteryStates.push(state); },
    }),
    log: { warn: () => undefined, error: () => undefined, debug: () => undefined },
    emitPracticeUpdated: () => undefined,
  };
  return {
    base,
    db,
    host,
    questions: questionRepo,
    masteryStates,
    async dispose() {
      storage.dispose();
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
}

function params(content: string): CreateQuestionParams {
  return {
    exam_id: 'exam_1', content, answer: null, options: null,
    question_type: 'essay', difficulty: null, tags: ['essay'], source_type: 'manual',
  };
}

async function pendingAttempt(f: Awaited<ReturnType<typeof fixture>>, id: string,
  content: string, groupId?: string): Promise<{ attempt: PracticeAttempt; question: Question }> {
  const question = f.questions.createQuestion(f.db, vfsCreateParams(params(content)));
  if (groupId) f.db.run('UPDATE questions SET group_id=?1 WHERE id=?2', [groupId, question.id]);
  const draft = practice.createDraft(f.host, {
    id, scope_id: 'exam_1', title: id, mode: 'sequential', question_ids: [question.id],
  });
  const saved = practice.saveDraft(f.host, {
    id, revision: draft.revision, answers: { [question.id]: '我的论述' },
    marked_ids: [], current_index: 0, elapsed_seconds: 3,
  });
  return { attempt: practice.submitDraft(f.host, id, saved.revision).attempt, question };
}

function diagnostics(): GradingDiagnostics {
  return {
    status: 'truncated', model: 'test', model_config_id: 'cfg', max_output_tokens: 128,
    finish_reason: 'length', usage: { completion_tokens: 128 }, response_chars: 7,
    reasoning_chars: 0, http_status: 200, error_message: null,
  };
}

function success(request: PracticeGradingRequest): PracticeGradingResponse {
  expect(request.context.content).toContain('论述');
  expect(request.answer).toBe('我的论述');
  return { verdict: 'correct', score: 100, feedback: '回答正确', diagnostics: null };
}

describe('qbank_practice.rs::run_grading_queue', () => {
  it('keeps delayed grading on the frozen paper when a sync replaced the question', async () => {
    const f = await fixture();
    try {
      const originalPrompt = '原来的论述题';
      const { attempt, question } = await pendingAttempt(f, 'practice_edited', originalPrompt);
      await runGradingQueue(f.host, {
        grade: async request => {
          f.db.run('UPDATE questions SET content = ?1 WHERE id = ?2', ['其他设备上的新题干', question.id]);
          return success(request);
        },
      });
      const saved = repo.loadAttempt(f.db, attempt.id)!;
      expect(saved.results[0]).toMatchObject({ status: 'correct', score: 100, source_available: false });
      expect(saved.questions[0]?.content).toBe(originalPrompt);
      const manual = practice.gradePracticeManually(f.host, attempt.id, question.id, false, 55);
      expect(manual.attempt.results[0]).toMatchObject({ status: 'partial', score: 55, source_available: false });
      expect(f.db.pluck('SELECT is_correct FROM answer_submissions WHERE id = ?1',
        [saved.results[0]!.submission_id!])).toBeNull();
      expect(f.db.pluck('SELECT correct_count FROM questions WHERE id = ?1', [question.id])).toBe(0);
      expect(f.masteryStates).toHaveLength(0);
    } finally { await f.dispose(); }
  });

  it('run_grading_queue_applies_verdict_and_marks_job_done_after_commit', async () => {
    const f = await fixture();
    try {
      const { attempt, question } = await pendingAttempt(f, 'practice_1', '第一道论述题');
      const events: string[] = [];
      f.host.emitPracticeUpdated = id => { events.push(id); };
      const seen: PracticeGradingRequest[] = [];
      const grader: PracticeGrader = {
        grade: async request => {
          seen.push(request);
          return success(request);
        },
      };

      await runGradingQueue(f.host, grader);

      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ jobId: `${attempt.id}:${question.id}`, attemptId: attempt.id });
      expect(repo.nextQueuedJob(f.db, 'qbank-test-device')).toBeNull();
      expect(f.db.pluck<string>('SELECT status FROM qbank_practice_jobs WHERE attempt_id = ?1',
        [attempt.id])).toBe('done');
      const loaded = repo.loadAttempt(f.db, attempt.id)!;
      expect(loaded.status).toBe('completed');
      expect(loaded.results[0]).toMatchObject({
        status: 'correct', is_correct: true, score: 100, feedback: '回答正确',
        error: null, source_available: true,
      });
      expect(f.db.pluck<number>('SELECT is_correct FROM answer_submissions WHERE id = ?1',
        [loaded.results[0]!.submission_id!])).toBe(1);
      expect(f.masteryStates).toHaveLength(1);
      expect(events).toEqual([attempt.id]);
    } finally { await f.dispose(); }
  });

  it('run_grading_queue_records_failure_draft_and_keeps_submission_ungraded', async () => {
    const f = await fixture();
    try {
      const { attempt } = await pendingAttempt(f, 'practice_1', '第二道论述题');
      const grader: PracticeGrader = {
        grade: async () => {
          throw new PracticeGradingFailure(AppError.llm('truncated'), '半截反馈', diagnostics());
        },
      };

      await runGradingQueue(f.host, grader);

      const loaded = repo.loadAttempt(f.db, attempt.id)!;
      expect(loaded.status).toBe('needs_review');
      expect(loaded.results[0]).toMatchObject({
        status: 'failed', is_correct: null, score: null, feedback: null, error: 'truncated',
        grading_diagnostics: expect.objectContaining({ status: 'truncated', finish_reason: 'length' }),
      });
      expect(loaded.results[0]!.grading_drafts).toEqual([expect.objectContaining({
        feedback: '半截反馈', error: 'truncated',
        diagnostics: expect.objectContaining({ finish_reason: 'length' }),
      })]);
      expect(f.db.pluck<string>('SELECT status FROM qbank_practice_jobs WHERE attempt_id = ?1',
        [attempt.id])).toBe('failed');
      expect(f.db.pluck<number | null>('SELECT is_correct FROM answer_submissions WHERE id = ?1',
        [loaded.results[0]!.submission_id!])).toBeNull();
      expect(f.masteryStates).toEqual([]);
    } finally { await f.dispose(); }
  });

  it('orders failed claims, retries and the committed verdict within one millisecond', async () => {
    const f = await fixture();
    try {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 0, 2, 16) });
      vi.spyOn(performance, 'now').mockReturnValue(Date.now() - performance.timeOrigin + 0.25);
      const { attempt, question } = await pendingAttempt(f, 'practice_retry', '论述题');
      const job = () => f.db.pluck<string>(
        'SELECT updated_at FROM qbank_practice_jobs WHERE attempt_id = ?1', [attempt.id])!;
      const paper = () => f.db.pluck<string>(
        'SELECT updated_at FROM qbank_practice_attempts WHERE id = ?1', [attempt.id])!;
      const stamps = [job()];
      expect(stamps[0]).toBe(attempt.submitted_at);
      await runGradingQueue(f.host, { grade: async () => {
        stamps.push(job());
        throw new Error('Interrupted grading');
      } });
      const failed = repo.loadAttempt(f.db, attempt.id)!.results[0]!;
      stamps.push(failed.grading_drafts[0]!.created_at, job(), paper());
      practice.retryPracticeGrading(f.host, attempt.id, question.id);
      stamps.push(job(), paper());
      await runGradingQueue(f.host, { grade: async request => {
        stamps.push(job());
        return success(request);
      } });
      const submission = f.db.get<{ submitted_at: string; updated_at: string }>(
        'SELECT submitted_at, updated_at FROM answer_submissions WHERE id = ?1', [attempt.results[0]!.submission_id!])!;
      expect(submission.submitted_at).toBe(attempt.submitted_at);
      stamps.push(submission.updated_at, job(), paper());
      expect(repo.loadAttempt(f.db, attempt.id)?.results[0]?.score).toBe(100);
      expect(stamps).toHaveLength(11);
      for (let i = 1; i < stamps.length; i++) {
        expect(parseRfc3339(stamps[i]!)!.epochNanos).toBeGreaterThan(parseRfc3339(stamps[i - 1]!)!.epochNanos);
      }
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
      await f.dispose();
    }
  });

  it('keeps a stored claim ahead of the local clock through failure, retry and completion', async () => {
    const f = await fixture();
    try {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 0, 2, 16, 15) });
      const { attempt, question } = await pendingAttempt(f, 'practice_recovered', '论述题');
      const previous = rfc3339Now(new Date(Date.now() + 2));
      f.db.run('UPDATE qbank_practice_jobs SET updated_at = ?1', [previous]);
      const stamp = () => f.db.pluck<string>('SELECT updated_at FROM qbank_practice_jobs')!;
      const claims: string[] = [];
      const grader: PracticeGrader = { grade: async request => {
        claims.push(stamp());
        if (claims.length === 1) throw new Error('Interrupted grading');
        return success(request);
      } };
      await runGradingQueue(f.host, grader);
      practice.retryPracticeGrading(f.host, attempt.id, question.id);
      await runGradingQueue(f.host, grader);
      expect(claims).toHaveLength(2);
      const nanos = (value: string) => parseRfc3339(value)!.epochNanos;
      expect(nanos(claims[0]!)).toBeGreaterThan(nanos(previous));
      expect(nanos(claims[1]!)).toBeGreaterThan(nanos(claims[0]!));
      expect(nanos(stamp())).toBeGreaterThanOrEqual(nanos(claims[1]!));
      practice.gradePracticeManually(f.host, attempt.id, question.id, false);
      expect(nanos(stamp())).toBeGreaterThanOrEqual(nanos(claims[1]!));
    } finally { vi.useRealTimers(); await f.dispose(); }
  });

  it('run_grading_queue_resets_running_jobs_and_processes_in_rust_order', async () => {
    const f = await fixture();
    try {
      const first = await pendingAttempt(f, 'practice_1', '第一道论述题');
      const second = await pendingAttempt(f, 'practice_2', '第二道论述题');
      const other = await pendingAttempt(f, 'practice_other', '另一设备的论述题');
      f.db.run("UPDATE qbank_practice_attempts SET device_id = 'other' WHERE id = ?1", [other.attempt.id]);
      f.db.run("UPDATE qbank_practice_jobs SET status = 'running' WHERE attempt_id = ?1", [other.attempt.id]);
      f.db.run("UPDATE qbank_practice_jobs SET status = 'running', updated_at = '2026-01-01T00:00:01+00:00' WHERE attempt_id = ?1",
        [second.attempt.id]);
      f.db.run("UPDATE qbank_practice_jobs SET updated_at = '2026-01-01T00:00:00+00:00' WHERE attempt_id = ?1",
        [first.attempt.id]);
      const order: string[] = [];
      const grader: PracticeGrader = {
        grade: async request => {
          order.push(request.attemptId);
          return success(request);
        },
      };

      await runGradingQueue(f.host, grader);

      expect(order).toEqual([first.attempt.id, second.attempt.id]);
      expect(f.db.pluck('SELECT status FROM qbank_practice_jobs WHERE attempt_id = ?1', [other.attempt.id])).toBe('running');
      expect(f.db.pluck<number>("SELECT COUNT(*) FROM qbank_practice_jobs WHERE status = 'done'")).toBe(2);
    } finally { await f.dispose(); }
  });

  it.each(['throw', 'signal', 'pending'] as const)('discards a verdict delivered before cancel (%s)', async kind => {
    const f = await fixture();
    try {
      const { attempt, question } = await pendingAttempt(f, 'practice_1', '取消前的完整论述判定');
      const controller = new AbortController();
      let pending = false;
      let sent = 0;
      const config = {
        id: 'cfg-test', model: 'test-reasoner', apiKey: 'key', isMultimodal: false,
        baseUrl: 'https://grading.invalid', apiProtocol: null, providerType: null, modelAdapter: '',
        maxOutputTokens: 1024, maxTokensLimit: null, isReasoning: false,
      } as unknown as ApiConfig;
      const llm = {
        consumePendingCancel: async () => pending,
        subscribeCancelStream: async () => controller.signal,
        clearCancelStream: async () => undefined,
        getModelAssignments: async () => ({ qbank_ai_grading_model_config_id: null }),
        getModel2Config: async () => config,
        decryptApiKey: async (key: string) => key,
      } as unknown as LLMManager;
      const streaming = {
        async singleShotCompletion(_config: ApiConfig, _body: unknown, _key: string | null,
          _session: string | null, _context: string, _opts: unknown,
          onDelta?: (delta: string) => boolean) {
          // 模型先给出完整 verdict，随后连接被取消；Rust stream.rs:151-155 要求传播取消失败。
          sent++;
          const content = '反馈 <verdict>correct</verdict> <score value="100" />';
          onDelta?.(content);
          if (kind === 'throw') throw AppError.llm('AI评判(test-reasoner) 请求已取消');
          if (kind === 'signal') controller.abort();
          else pending = true;
          return { content, mode: 'stream', aborted: false, interrupted: null, finishReason: 'stop', usage: null };
        },
      } as unknown as LlmStreamingService;
      const grader = llmPracticeGrader({
        llm: () => llm, streaming: () => streaming, images: () => undefined,
      });

      await runGradingQueue(f.host, grader);

      const loaded = repo.loadAttempt(f.db, attempt.id)!;
      expect(loaded.results[0]).toMatchObject({
        status: 'failed', is_correct: null, score: null, feedback: null,
      });
      expect(f.db.pluck<string>('SELECT status FROM qbank_practice_jobs WHERE attempt_id = ?1',
        [attempt.id])).toBe('failed');
      expect(f.db.pluck<number | null>('SELECT is_correct FROM answer_submissions WHERE id = ?1',
        [loaded.results[0]!.submission_id!])).toBeNull();
      expect(f.masteryStates).toEqual([]);
      expect(sent).toBe(1);
      if (kind !== 'throw') {
        expect(loaded.results[0]!.grading_drafts).toMatchObject([{
          feedback: expect.stringContaining('<verdict>correct</verdict>'), diagnostics: { status: 'cancelled' },
        }]);
      }
      practice.retryPracticeGrading(f.host, attempt.id, question.id);
      await runGradingQueue(f.host, { grade: async request => success(request) });
      expect(repo.loadAttempt(f.db, attempt.id)?.results[0]).toMatchObject({ status: 'correct', score: 100 });
      expect(f.masteryStates).toHaveLength(1);
    } finally { await f.dispose(); }
  });

  it('does not recover a live request as abandoned when another queue starts', async () => {
    const f = await fixture();
    const second = createStorageService({ baseDir: f.base, dataLocalDir: f.base });
    try {
      const peer = { ...f.host, db: second.database('vfs') };
      expect(peer.db).not.toBe(f.db);
      expect(peer.db.path).toBe(f.db.path);
      const { attempt } = await pendingAttempt(f, 'practice_running', '第一道论述题');
      let starts = 0;
      const grader: PracticeGrader = { grade: async request => {
        starts++;
        return success(request);
      } };
      await Promise.all([runGradingQueue(f.host, grader), runGradingQueue(peer, grader)]);
      expect(starts).toBe(1);
      expect(repo.loadAttempt(f.db, attempt.id)?.results[0]).toMatchObject({ status: 'correct', score: 100 });
      expect(f.masteryStates).toHaveLength(1);
    } finally { second.dispose(); await f.dispose(); }
  });

  it('renews a long-running claim while a second connection checks for abandoned work', async () => {
    const f = await fixture();
    const second = createStorageService({ baseDir: f.base, dataLocalDir: f.base });
    vi.useFakeTimers();
    try {
      const { attempt } = await pendingAttempt(f, 'practice_long', '需要长时间批改的论述题');
      let finish!: () => void;
      let starts = 0;
      const current = runGradingQueue(f.host, { grade: async request => {
        starts++;
        await new Promise<void>(resolve => { finish = resolve; });
        return success(request);
      } });
      await vi.advanceTimersByTimeAsync(121_000);
      await runGradingQueue({ ...f.host, db: second.database('vfs') }, { grade: async request => {
        starts++;
        return success(request);
      } });
      expect(starts).toBe(1);
      expect(f.masteryStates).toHaveLength(0);
      finish();
      await current;
      expect(repo.loadAttempt(f.db, attempt.id)?.results[0]).toMatchObject({ status: 'correct', score: 100 });
      expect(f.masteryStates).toHaveLength(1);
    } finally { vi.useRealTimers(); second.dispose(); await f.dispose(); }
  });

  it('revisits an interrupted job after its lease expires without another submit', async () => {
    const f = await fixture();
    const queue = new PracticeGradingQueue(f.host, { grade: async request => success(request) });
    vi.useFakeTimers();
    try {
      const { attempt } = await pendingAttempt(f, 'practice_crash', '无人续租的论述题');
      f.db.run("UPDATE qbank_practice_jobs SET status = 'running', updated_at = ?1", [rfc3339Now()]);
      await queue.run();
      expect(f.masteryStates).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(120_001);
      expect(repo.loadAttempt(f.db, attempt.id)?.results[0]).toMatchObject({ status: 'correct', score: 100 });
      expect(f.masteryStates).toHaveLength(1);
    } finally { queue.dispose(); vi.useRealTimers(); await f.dispose(); }
  });

  it.each(['dispose', 'expire', 'retry'] as const)('rejects a stale result after %s and retry', async kind => {
    const f = await fixture();
    const second = createStorageService({ baseDir: f.base, dataLocalDir: f.base });
    vi.useFakeTimers();
    try {
      const { attempt, question } = await pendingAttempt(f, 'practice_reloaded', '第二道论述题');
      const events: string[] = [];
      const plans: string[] = [];
      const host: PracticeGradingHost = { ...f.host, emitPracticeUpdated: id => events.push(id), reviewPlan: {
        getPlanByQuestion: () => ({ id: 'due', next_review_date: '2000-01-01' }),
        getOrCreatePlan: () => plans.push('created'),
        advanceFromPractice: id => plans.push(id),
      } };
      let release!: () => void;
      let entered!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      let stopped = false;
      const old = new PracticeGradingQueue(host, { grade: async request => {
        request.signal?.addEventListener('abort', () => { stopped = true; }, { once: true });
        entered();
        await new Promise<void>(resolve => { release = resolve; });
        return { verdict: 'incorrect', score: 0, feedback: '旧判定', diagnostics: null };
      } });
      const late = old.run();
      await started;
      const peer = { ...host, db: second.database('vfs') };
      if (kind === 'dispose') {
        old.dispose();
        expect(f.db.pluck('SELECT status FROM qbank_practice_jobs')).toBe('queued');
      } else if (kind === 'expire') {
        // Suspend the first worker without firing its heartbeat.
        vi.setSystemTime(Date.now() + 121_000);
      } else {
        // Another owner has marked the attempt failed and the user retries in the same millisecond.
        const failed = repo.loadAttempt(peer.db, attempt.id)!;
        practice.recordGradingFailure(failed.results[0]!, {
          error: { message: 'interrupted' }, feedback: '', diagnostics: null,
        });
        practice.refreshStatus(failed);
        repo.persistAttempt(peer.db, failed, rfc3339Now());
        repo.markJobFailed(peer.db, attempt.id + ':' + question.id, 'interrupted', rfc3339Now());
      }
      let runs = 0;
      let retryStarted!: () => void;
      let finishRetry!: () => void;
      const retrying = new Promise<void>(resolve => { retryStarted = resolve; });
      const active = new PracticeGradingQueue(peer, { grade: async request => {
        runs++;
        if (kind !== 'retry' && runs === 1) throw new Error('transient failure');
        retryStarted();
        await new Promise<void>(resolve => { finishRetry = resolve; });
        return success(request);
      } });
      if (kind !== 'retry') await active.run();
      practice.retryPracticeGrading(peer, attempt.id, question.id);
      const current = active.run();
      await retrying;
      if (kind === 'expire') {
        // An old heartbeat and disposal must not renew or release the replacement's claim.
        await vi.advanceTimersByTimeAsync(30_000);
        expect(stopped).toBe(true);
        old.dispose();
      }
      release();
      await late;
      const before = repo.loadAttempt(f.db, attempt.id)!;
      const state = f.db.pluck('SELECT status FROM qbank_practice_jobs WHERE attempt_id = ?1', [attempt.id]);
      finishRetry();
      await current;
      active.dispose();

      expect(stopped).toBe(kind !== 'retry');
      old.dispose();
      expect(before.results[0]).toMatchObject({ status: 'pending', is_correct: null, score: null });
      expect(state).toBe('running');
      expect(repo.loadAttempt(f.db, attempt.id)?.results[0]).toMatchObject({ status: 'correct', score: 100 });
      expect(f.db.pluck('SELECT correct_count FROM questions WHERE id = ?1', [question.id])).toBe(1);
      expect(f.masteryStates).toHaveLength(1);
      expect(plans).toEqual(['due']);
      expect(events).toEqual(kind === 'retry' ? [attempt.id] : [attempt.id, attempt.id]);
      expect(runs).toBe(kind === 'retry' ? 1 : 2);
    } finally { vi.useRealTimers(); second.dispose(); await f.dispose(); }
  });

  it('recovers an invalid lease timestamp without scheduling a hot retry', async () => {
    const f = await fixture();
    try {
      const { attempt } = await pendingAttempt(f, 'practice_invalid', '时间戳损坏的论述题');
      f.db.run("UPDATE qbank_practice_jobs SET status = 'running', updated_at = 'invalid'");
      const delays: number[] = [];
      await runGradingQueue(f.host, { grade: async request => success(request) },
        new AbortController().signal, delay => delays.push(delay));
      expect(delays).toEqual([]);
      expect(repo.loadAttempt(f.db, attempt.id)?.results[0]).toMatchObject({ status: 'correct', score: 100 });
      expect(f.masteryStates).toHaveLength(1);
    } finally { await f.dispose(); }
  });

  it.each([false, true])('continues the same paper after a manual verdict (heartbeat %s)', async heartbeat => {
    const f = await fixture();
    vi.useFakeTimers();
    try {
      const ids = ['第一道论述题', '第二道论述题'].map(text =>
        f.questions.createQuestion(f.db, vfsCreateParams(params(text))).id);
      const draft = practice.createDraft(f.host, {
        id: 'practice_manual', scope_id: 'exam_1', title: '自评', mode: 'sequential', question_ids: ids,
      });
      const saved = practice.saveDraft(f.host, {
        id: draft.id, revision: draft.revision, answers: Object.fromEntries(ids.map(id => [id, '我的论述'])),
        marked_ids: [], current_index: 0, elapsed_seconds: 3,
      });
      const { attempt } = practice.submitDraft(f.host, draft.id, saved.revision);
      const calls: string[] = [];
      await runGradingQueue(f.host, { grade: async request => {
        calls.push(request.question.id);
        if (calls.length > 1) return success(request);
        practice.gradePracticeManually(f.host, attempt.id, request.question.id, true);
        if (heartbeat) await vi.advanceTimersByTimeAsync(30_000);
        return { verdict: 'incorrect', score: 0, feedback: '已被自评取代', diagnostics: null };
      } });
      expect(calls.sort()).toEqual(ids.sort());
      expect(repo.loadAttempt(f.db, attempt.id)).toMatchObject({
        status: 'completed', results: [{ score: 100, status: 'correct' }, { score: 100, status: 'correct' }],
      });
      expect(f.db.pluck("SELECT COUNT(*) FROM qbank_practice_jobs WHERE status = 'done'")).toBe(2);
      expect(f.masteryStates).toHaveLength(2);
    } finally { vi.useRealTimers(); await f.dispose(); }
  });

  async function gradingPeer(f: Awaited<ReturnType<typeof fixture>>) {
    const second = createStorageService({ baseDir: f.base, dataLocalDir: f.base });
    const peer = await createTestHost({ plugins: [qbank, vfsRepos], provide: {
      storage: second, paths: createPaths({ dataDir: f.base, platform: process.platform === 'win32' ? 'win32'
        : process.platform === 'linux' ? 'linux' : 'darwin',
        env: { ...process.env, DEVICE_ID: f.host.deviceId } }), ...fakeMasteryService(),
    } });
    return { second, peer };
  }

  it('projects inline corrections onto the same answer and source in both drafts and archived rounds', async () => {
    const f = await fixture();
    const { second, peer } = await gradingPeer(f);
    try {
      const image = { id: 'img_first', name: 'first.png', mime: 'image/png', hash: 'a'.repeat(64), role: 'question' };
      const other = { ...image, id: 'img_next', hash: 'b'.repeat(64) };
      const material = { ...image, role: 'material' };
      f.db.run(`INSERT INTO qbank_groups(id, exam_id, created_at, updated_at)
        VALUES ('g', 'exam_1', ?1, ?1)`, [NOW]);
      f.db.run(`INSERT INTO qbank_materials(id, exam_id, content, images_json, created_at, updated_at)
        VALUES ('m', 'exam_1', '材料图', ?1, ?2, ?2)`, [JSON.stringify([material]), NOW]);
      f.db.run(`INSERT INTO qbank_group_materials(id, exam_id, group_id, material_id, created_at, updated_at)
        VALUES ('link', 'exam_1', 'g', 'm', ?1, ?1)`, [NOW]);
      const next = f.questions.createQuestion(f.db, vfsCreateParams(params('下一题')));
      for (const archived of [false, true]) {
        for (const kind of ['same', 'rename', 'image', 'material', 'role', 'answer', 'live']) {
          const id = 'inline_' + archived + '_' + kind;
          const q = f.questions.createQuestion(f.db, vfsCreateParams(params(id)));
          f.db.run("UPDATE questions SET group_id='g', images_json=?1 WHERE id=?2", [JSON.stringify([image]), q.id]);
          const { submission_id } = await peer.invoke<{ submission_id: string }>('qbank_submit_answer', { request: {
            question_id: q.id, user_answer: '甲', immediate_practice: { id, scope_id: q.exam_id, title: id,
              revision: 0, elapsed_seconds: 1, question_ids: archived ? [q.id] : [q.id, next.id] },
          } });
          const draft = repo.loadDraft(f.db, id);
          const attempt = repo.loadAttempt(f.db, id);
          const paper = (draft ?? attempt)!;
          const frozen = paper.questions[0]!;
          expect(frozen.images).toEqual([image]);
          expect(frozen.materials[0]!.images).toEqual([material]);
          if (kind === 'image') frozen.images = [other];
          if (kind === 'material') frozen.materials[0]!.images = [{ ...other, role: 'material' }];
          if (kind === 'role') frozen.images[0]!.role = 'answer';
          if (kind === 'answer') paper.answers[q.id] = '乙';
          if (kind === 'rename') frozen.images[0]!.name = 'renamed.png';
          if (kind === 'live') f.db.run('UPDATE questions SET images_json=?1 WHERE id=?2', [JSON.stringify([other]), q.id]);
          if (draft) expect(repo.updateDraft(f.db, draft, draft.revision)).toBe(1);
          else expect(repo.persistAttempt(f.db, attempt!, rfc3339Now())).toBe(1);

          const correction = peer.invoke('qbank_submit_answer', { request: {
            question_id: q.id, user_answer: '甲', regrade_submission_id: submission_id, is_correct_override: true,
          } });
          if (kind === 'live') await expect(correction).rejects.toThrow();
          else await expect(correction).resolves.toMatchObject({ submission_id, is_correct: true });
          const result = archived ? repo.loadAttempt(f.db, id)!.results[0] : repo.loadDraft(f.db, id)!.immediate_results![0];
          expect(result, id).toMatchObject(kind === 'same' || kind === 'rename'
            ? { status: 'correct', is_correct: true, score: 100 }
            : { status: 'needs_review', is_correct: null, score: null, feedback: null });
          expect(f.questions.getSubmissionById(f.db, submission_id)?.is_correct).toBe(kind === 'live' ? null : true);
        }
      }
    } finally { await peer.dispose(); second.dispose(); await f.dispose(); }
  });

  it.each(['manual', 'ai'])('orders an independent %s verdict after a pending claim and ignores the late response', async method => {
    const f = await fixture();
    const { second, peer } = await gradingPeer(f);
    try {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 0, 2, 17) });
      vi.spyOn(performance, 'now').mockReturnValue(Date.now() - performance.timeOrigin + 0.25);
      const { attempt, question } = await pendingAttempt(f, 'practice_peer', '论述题');
      const submissionId = attempt.results[0]!.submission_id!;
      const job = () => f.db.pluck<string>('SELECT updated_at FROM qbank_practice_jobs')!;
      let claim = '';
      await runGradingQueue(f.host, { grade: async () => {
        claim = job();
        if (method === 'manual') {
          await peer.invoke('qbank_submit_answer', { request: {
            question_id: question.id, user_answer: '我的论述', regrade_submission_id: submissionId,
            is_correct_override: true, client_request_id: 'review',
          } });
        } else {
          second.database('vfs').transaction(tx => persistGradingResult(tx, f.host, question,
            'grade', submissionId, '已批改', 'correct', 91, false));
        }
        return { verdict: 'incorrect', score: 0, feedback: '旧判定', diagnostics: null };
      } });
      const answer = f.db.pluck<string>('SELECT updated_at FROM answer_submissions')!;
      const paper = f.db.pluck<string>('SELECT updated_at FROM qbank_practice_attempts')!;
      expect(repo.loadAttempt(f.db, attempt.id)?.results[0]).toMatchObject({
        status: 'correct', score: method === 'manual' ? 100 : 91,
      });
      const nanos = (stamp: string) => parseRfc3339(stamp)!.epochNanos;
      expect(nanos(answer)).toBeGreaterThan(nanos(claim));
      expect(nanos(job())).toBeGreaterThan(nanos(answer));
      expect(nanos(paper)).toBeGreaterThan(nanos(job()));
      expect(f.masteryStates).toHaveLength(0);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
      await peer.dispose();
      second.dispose();
      await f.dispose();
    }
  });

  it('honours manual submission verdicts with or without receipts across connections', async () => {
    const f = await fixture();
    const { second, peer } = await gradingPeer(f);
    try {
      expect(second.database('vfs')).not.toBe(f.db);
      const effects: string[] = [];
      const host: PracticeGradingHost = { ...f.host, emitPracticeUpdated: id => effects.push(id),
        reviewPlan: { getPlanByQuestion: () => null, getOrCreatePlan: () => effects.push('lapse'),
          advanceFromPractice: () => effects.push('advance') } };
      for (const kind of ['manual', 'receipt', 'before', 'replaced', 'separate']) {
        const { attempt, question } = await pendingAttempt(f, 'practice:' + kind, '已自评的论述题');
        const submissionId = attempt.results[0]!.submission_id;
        const request = {
          question_id: question.id, user_answer: kind === 'separate' ? '另一份答案' : '我的论述',
          regrade_submission_id: kind === 'separate' ? null : submissionId,
          is_correct_override: true, client_request_id: kind === 'receipt' ? 'manual-1' : null,
        };
        let release!: () => void;
        const resume = new Promise<void>(resolve => { release = resolve; });
        let calls = 0;
        const grader: PracticeGrader = { grade: async () => {
          calls++;
          await resume;
          if (kind === 'receipt') throw new Error('迟到的失败');
          return { verdict: 'incorrect', score: 0, feedback: '迟到的判定', diagnostics: null };
        } };
        const work = kind === 'before' ? null : runGradingQueue(host, grader);
        if (kind === 'replaced') {
          const changed = repo.loadAttempt(f.db, attempt.id)!;
          changed.questions[0]!.content = '同步过来的另一论述题';
          repo.persistAttempt(f.db, changed, rfc3339Now());
        }
        const command = await peer.invoke('qbank_submit_answer', { request });
        const saved = repo.loadAttempt(f.db, attempt.id)!;
        release();
        await work;
        await runGradingQueue(host, grader);
        expect(calls).toBe(kind === 'before' ? 0 : 1);
        const after = repo.loadAttempt(f.db, attempt.id)!;
        expect(f.db.get('SELECT is_correct, correct_count, user_answer FROM questions WHERE id=?1',
          [question.id])).toMatchObject({ is_correct: 1, correct_count: 1, user_answer: request.user_answer });
        if (kind === 'replaced') {
          expect(saved.results[0]?.status).toBe('pending');
          expect(after.results[0]).toMatchObject({ status: 'needs_review', score: null });
          expect(f.db.pluck('SELECT status FROM qbank_practice_jobs WHERE attempt_id=?1', [attempt.id])).toBe('failed');
          expect(f.masteryStates).toEqual([]);
          expect(effects).toEqual([]);
          continue;
        }
        if (kind === 'separate') {
          expect(after.results[0]).toMatchObject({ status: 'incorrect', score: 0 });
          expect(f.masteryStates).toHaveLength(1);
          expect(effects).toEqual([attempt.id]);
        } else {
          expect(command).toMatchObject({ submission_id: submissionId, is_correct: true });
          expect(saved).toMatchObject({ status: 'completed', results: [{ status: 'correct', score: 100 }] });
          expect(after).toEqual(saved);
          expect(f.questions.getSubmissionById(f.db, submissionId!)).toMatchObject({
            is_correct: true, grading_method: 'manual',
          });
          expect(f.masteryStates).toEqual([]);
          expect(effects).toEqual([]);
        }
        expect(f.db.pluck('SELECT status FROM qbank_practice_jobs WHERE attempt_id=?1', [attempt.id])).toBe('done');
      }
    } finally { await peer.dispose(); second.dispose(); await f.dispose(); }
  });

  it('keeps an independent historical grade on its paper without scheduling the later answer', async () => {
    const f = await fixture();
    const { second, peer } = await gradingPeer(f);
    try {
      const { attempt, question } = await pendingAttempt(f, 'history', '论述题');
      await peer.invoke('qbank_submit_answer', { request: {
        question_id: question.id, user_answer: '另一份答案', is_correct_override: true,
      } });
      const submissionId = attempt.results[0]!.submission_id!;
      const { outcome } = f.db.transaction(tx => persistGradingResult(tx, f.host, question,
        'grade', submissionId, '已批改', 'incorrect', 0, false));
      expect(repo.loadAttempt(f.db, attempt.id)?.results[0]).toMatchObject({ status: 'incorrect', score: 0 });
      expect(outcome?.updated_question).toMatchObject({ is_correct: true, correct_count: 1, attempt_count: 2 });
      expect(outcome).toMatchObject({ changed: true, needs_review_plan: false, should_advance_review_plan: false });
    } finally { await peer.dispose(); second.dispose(); await f.dispose(); }
  });

  it('checks synced paper, owner and submission identity before dispatch and before commit', async () => {
    const f = await fixture();
    const second = createStorageService({ baseDir: f.base, dataLocalDir: f.base });
    try {
      const peer = second.database('vfs');
      const events: string[] = [];
      f.host.emitPracticeUpdated = id => events.push(id);
      for (const kind of ['before', 'answer', 'question', 'submission', 'source', 'origin', 'owner', 'manual']) {
        const { attempt, question } = await pendingAttempt(f, 'practice_' + kind, '同步前的论述题');
        const submissionId = attempt.results[0]!.submission_id!;
        const change = () => {
          const synced = repo.loadAttempt(peer, attempt.id)!;
          if (kind === 'origin') synced.origin_device_id = 'remote';
          else if (kind === 'owner') peer.run("UPDATE qbank_practice_attempts SET device_id='remote' WHERE id=?1", [attempt.id]);
          else if (kind === 'submission') synced.results[0]!.submission_id = null;
          else if (kind === 'question') synced.questions[0]!.content = '同步后的题目';
          else if (kind === 'source') peer.run("UPDATE answer_submissions SET user_answer='替换的回答' WHERE id=?1", [submissionId]);
          else if (kind === 'manual') peer.run("UPDATE answer_submissions SET grading_method='manual', is_correct=1 WHERE id=?1", [submissionId]);
          else synced.answers[question.id] = '同步后的回答';
          repo.persistAttempt(peer, synced, rfc3339Now());
        };
        if (kind === 'before') change();
        let calls = 0;
        const grader: PracticeGrader = { grade: async request => {
          calls++;
          if (kind !== 'before') change();
          return success(request);
        } };
        await runGradingQueue(f.host, grader);
        await runGradingQueue(f.host, grader);
        expect(calls).toBe(kind === 'before' ? 0 : 1);
        const saved = repo.loadAttempt(f.db, attempt.id)!;
        const transferred = kind === 'origin' || kind === 'owner';
        expect(saved.results[0]).toMatchObject({
          status: kind === 'manual' ? 'correct' : transferred ? 'pending' : 'needs_review',
          score: kind === 'manual' ? 100 : null, feedback: null, grading_drafts: [],
        });
        expect(f.db.pluck('SELECT is_correct FROM answer_submissions WHERE id=?1', [submissionId]))
          .toBe(kind === 'manual' ? 1 : null);
        expect(f.db.pluck('SELECT correct_count FROM questions WHERE id=?1', [question.id])).toBe(0);
        expect(events).toEqual([]);
        expect(f.masteryStates).toEqual([]);
      }
    } finally { second.dispose(); await f.dispose(); }
  });

  it('refuses mismatched submission snapshots before dispatch, on return and on explicit retry', async () => {
    const f = await fixture();
    const second = createStorageService({ baseDir: f.base, dataLocalDir: f.base });
    try {
      const peer = second.database('vfs');
      const effects: string[] = [];
      const host: PracticeGradingHost = { ...f.host, emitPracticeUpdated: id => effects.push(id), reviewPlan: {
        getPlanByQuestion: () => ({ id: 'due', next_review_date: '2000-01-01' }),
        getOrCreatePlan: () => effects.push('created'),
        advanceFromPractice: id => effects.push(id),
      } };
      for (const kind of ['paper', 'paper-and-live', 'before-claim', 'snapshot-before', 'snapshot-after',
        'materials', 'array-before', 'wrapped-before', 'array-after']) {
        const { attempt, question } = await pendingAttempt(f, 'practice_' + kind, '原论述题');
        const submissionId = attempt.results[0]!.submission_id!;
        const change = () => {
          if (kind === 'materials' || kind.startsWith('array') || kind.startsWith('wrapped')) {
            const materials = [{ id: 'm', content: '另一材料', images: [], version: 1 }];
            const raw = JSON.stringify(kind.startsWith('wrapped') ? { materials } : materials);
            if (kind !== 'materials') peer.run('UPDATE answer_submissions SET question_snapshot_json=NULL WHERE id=?1',
              [submissionId]);
            peer.run('UPDATE answer_submissions SET material_snapshot_json=?1 WHERE id=?2', [raw, submissionId]);
          } else if (kind.startsWith('snapshot')) {
            peer.run("UPDATE answer_submissions SET question_snapshot_json=json_set(question_snapshot_json,'$.content',?1) "
              + 'WHERE id=?2',
              ['另一论述题', submissionId]);
          } else {
            const paper = repo.loadAttempt(peer, attempt.id)!;
            paper.questions[0]!.content = '另一论述题';
            repo.persistAttempt(peer, paper, rfc3339Now());
            if (kind !== 'paper') peer.run('UPDATE questions SET content=?1 WHERE id=?2', ['另一论述题', question.id]);
          }
        };
        const before = kind === 'before-claim' || kind.endsWith('-before');
        if (before) change();
        const seen: string[] = [];
        const grader: PracticeGrader = { grade: async request => {
          seen.push(request.context.content);
          if (!before && seen.length === 1) change();
          return success(request);
        } };
        await runGradingQueue(host, grader);
        expect(repo.loadAttempt(peer, attempt.id)!.results[0]?.status, kind).toBe('needs_review');
        practice.retryPracticeGrading({ ...host, db: peer }, attempt.id, question.id);
        await runGradingQueue(host, grader);
        expect(seen, kind).toEqual(before ? [] : [question.content]);
        expect(repo.loadAttempt(peer, attempt.id)!.results[0], kind).toMatchObject({
          status: 'needs_review', is_correct: null, score: null, feedback: null, grading_drafts: [],
        });
        expect(peer.pluck('SELECT status FROM qbank_practice_jobs WHERE attempt_id=?1', [attempt.id])).toBe('failed');
        expect(peer.pluck('SELECT is_correct FROM answer_submissions WHERE id=?1', [submissionId])).toBeNull();
        expect(peer.pluck('SELECT correct_count FROM questions WHERE id=?1', [question.id])).toBe(0);
        expect(f.masteryStates).toEqual([]);
        expect(effects).toEqual([]);
        const beforeManual = repo.loadAttempt(peer, attempt.id)!;
        expect(() => practice.gradePracticeManually(host, attempt.id, question.id, true))
          .toThrow('题目或作答已更改');
        expect(repo.loadAttempt(peer, attempt.id)).toEqual(beforeManual);
        expect(peer.pluck('SELECT is_correct FROM answer_submissions WHERE id=?1', [submissionId])).toBeNull();
        expect(peer.pluck('SELECT correct_count FROM questions WHERE id=?1', [question.id])).toBe(0);
        expect(f.masteryStates).toEqual([]);
        expect(effects).toEqual([]);
      }
    } finally { second.dispose(); await f.dispose(); }
  });

  it.each([false, true])('distinguishes legacy snapshots from lost columns during grading (materials %s)', async withMaterial => {
    const f = await fixture();
    const second = createStorageService({ baseDir: f.base, dataLocalDir: f.base });
    const learning = await createTestHost({ plugins: [review, vfsRepos], provide: {
      storage: second, paths: createPaths({ dataDir: f.base, platform: process.platform === 'win32' ? 'win32'
        : process.platform === 'linux' ? 'linux' : 'darwin',
        env: { ...process.env, DEVICE_ID: f.host.deviceId } }),
    } });
    try {
      const peer = second.database('vfs');
      const host: PracticeGradingHost = {
        ...f.host, mastery: () => learning.ctx.mastery, reviewPlan: learning.ctx.reviewPlan,
      };
      if (withMaterial) {
        peer.run("INSERT INTO qbank_groups(id,exam_id,created_at,updated_at) VALUES ('g','exam_1',?1,?1)", [NOW]);
        peer.run(`INSERT INTO qbank_materials(id,exam_id,content,created_at,updated_at)
          VALUES ('m','exam_1','原始材料',?1,?1)`, [NOW]);
        peer.run(`INSERT INTO qbank_group_materials(id,exam_id,group_id,material_id,created_at,updated_at)
          VALUES ('link','exam_1','g','m',?1,?1)`, [NOW]);
      }
      for (const [initial, lost] of [
        ['none', 'none'], ['question', 'none'], ['material', 'none'], ['both', 'none'],
        ['none', 'question'], ['none', 'material'], ['none', 'both'],
        ['question', 'material'], ['material', 'question'],
      ] as const) {
        const label = `missing_${initial}_lost_${lost}`;
        const { attempt, question } = await pendingAttempt(f, label, '原始论述题', withMaterial ? 'g' : undefined);
        const submissionId = attempt.results[0]!.submission_id!;
        const plan = learning.ctx.reviewPlan.getOrCreatePlan(question.id, 'exam_1');
        peer.run("UPDATE review_plans SET next_review_date='2000-01-01' WHERE id=?1", [plan.id]);
        const source = f.questions.getSubmissionSnapshot(peer, submissionId)!;
        expect(source.question_snapshot_json).not.toBeNull();
        expect(source.material_snapshot_json).not.toBeNull();
        const drop = (field: typeof initial) => {
          if (field === 'none') return;
          peer.run(`UPDATE answer_submissions SET
            question_snapshot_json=CASE WHEN ?1 THEN NULL ELSE question_snapshot_json END,
            material_snapshot_json=CASE WHEN ?2 THEN NULL ELSE material_snapshot_json END WHERE id=?3`,
          [field !== 'material', field !== 'question', submissionId]);
        };
        drop(initial);
        const prompts: string[][] = [];
        const grader: PracticeGrader = { grade: async request => {
          prompts.push(request.context.materials.map(item => item.content));
          drop(lost);
          return success(request);
        } };
        await runGradingQueue(host, grader);
        await runGradingQueue(host, grader);

        // A question-only snapshot cannot verify the paper's shared material.
        const blockedBeforeClaim = withMaterial && initial === 'material';
        const graded = !blockedBeforeClaim && lost === 'none';
        expect(prompts, label).toEqual(blockedBeforeClaim ? [] : [withMaterial ? ['原始材料'] : []]);
        expect(repo.loadAttempt(peer, attempt.id)!.results[0], label).toMatchObject({
          status: graded ? 'correct' : 'needs_review', score: graded ? 100 : null,
          is_correct: graded ? true : null, feedback: graded ? '回答正确' : null, grading_drafts: [],
        });
        expect(peer.pluck('SELECT status FROM qbank_practice_jobs WHERE attempt_id=?1', [attempt.id]), label)
          .toBe(graded ? 'done' : 'failed');
        expect(peer.pluck('SELECT is_correct FROM answer_submissions WHERE id=?1', [submissionId]), label)
          .toBe(graded ? 1 : null);
        const count = graded ? 1 : 0;
        expect(peer.pluck('SELECT correct_count FROM questions WHERE id=?1', [question.id]), label).toBe(count);
        expect(peer.pluck('SELECT COUNT(*) FROM mastery_events WHERE id=?1', [`me_qbank_${submissionId}`]), label)
          .toBe(count);
        expect(peer.get('SELECT total_reviews,total_correct FROM review_plans WHERE id=?1', [plan.id]), label)
          .toEqual({ total_reviews: count, total_correct: count });
      }
    } finally { await learning.dispose(); second.dispose(); await f.dispose(); }
  });

  it('accepts legacy submissions without a question snapshot when the remaining materials match', async () => {
    const f = await fixture();
    try {
      for (const kind of ['legacy', 'empty', 'wrapped', 'array']) {
        const { attempt, question } = await pendingAttempt(f, 'practice_' + kind, '历史论述题');
        const hasMaterial = kind === 'array' || kind === 'wrapped';
        const materials = hasMaterial
          ? [{ id: 'm', content: '原始材料', images: [], source_refs: [], version: 1 }] : [];
        if (hasMaterial) {
          // The paper retains material no longer present in the live bank.
          attempt.questions[0]!.materials = materials;
          repo.persistAttempt(f.db, attempt, rfc3339Now());
        }
        const raw = kind === 'legacy' ? null : JSON.stringify(kind === 'wrapped' ? { materials } : materials);
        f.db.run('UPDATE answer_submissions SET question_snapshot_json=NULL, material_snapshot_json=?1 WHERE id=?2',
          [raw, attempt.results[0]!.submission_id!]);
        const seen: string[][] = [];
        await runGradingQueue(f.host, { grade: async request => {
          seen.push(request.context.materials.map(material => material.content));
          return success(request);
        } });
        expect(seen, kind).toEqual([hasMaterial ? ['原始材料'] : []]);
        expect(repo.loadAttempt(f.db, attempt.id)!.results[0]).toMatchObject({
          score: 100, status: 'correct', source_available: !hasMaterial,
        });
        expect(f.db.pluck('SELECT correct_count FROM questions WHERE id=?1', [question.id])).toBe(hasMaterial ? 0 : 1);
      }
      expect(f.masteryStates).toHaveLength(2);
    } finally { await f.dispose(); }
  });

  it('allows a retry after retagging without changing the original mastery tags or counting twice', async () => {
    const f = await fixture();
    try {
      const { attempt, question } = await pendingAttempt(f, 'practice_retagged', '重试的论述题');
      const tags: string[][] = [];
      const host: PracticeGradingHost = { ...f.host, mastery: () => ({
        ...f.host.mastery()!,
        recordQbankAnswerWithConn: (_tx, _sid, _qid, original) => tags.push(original),
      }) };
      await runGradingQueue(host, { grade: async () => { throw new Error('interrupted'); } });
      const paper = repo.loadAttempt(f.db, attempt.id)!;
      paper.questions[0]!.tags = ['新分类'];
      repo.persistAttempt(f.db, paper, rfc3339Now());
      f.db.run('UPDATE questions SET tags=?1 WHERE id=?2', [JSON.stringify(['新分类']), question.id]);
      practice.retryPracticeGrading(host, attempt.id, question.id);
      const grader: PracticeGrader = { grade: async request => success(request) };
      await runGradingQueue(host, grader);
      await runGradingQueue(host, grader);
      expect(repo.loadAttempt(f.db, attempt.id)!.results[0]).toMatchObject({
        status: 'correct', score: 100, source_available: true,
      });
      expect(tags).toEqual([question.tags]);
      expect(f.masteryStates).toHaveLength(1);
      expect(f.db.pluck('SELECT correct_count FROM questions WHERE id=?1', [question.id])).toBe(1);
    } finally { await f.dispose(); }
  });

  it('run_grading_queue_does_not_overwrite_a_verdict_that_won_during_grading', async () => {
    const f = await fixture();
    try {
      const { attempt, question } = await pendingAttempt(f, 'practice_1', '用户抢先自评');
      const manual = repo.loadAttempt(f.db, attempt.id)!;
      manual.results[0]!.status = 'correct';
      manual.results[0]!.is_correct = true;
      manual.results[0]!.score = 100;
      manual.status = 'completed';
      expect(repo.persistAttempt(f.db, manual, NOW)).toBe(1);
      const grader: PracticeGrader = {
        grade: async request => {
          expect(request.question.id).toBe(question.id);
          return { verdict: 'incorrect', score: 0, feedback: '模型判定错误', diagnostics: null };
        },
      };

      await runGradingQueue(f.host, grader);

      const loaded = repo.loadAttempt(f.db, attempt.id)!;
      expect(loaded.status).toBe('completed');
      expect(loaded.results[0]).toMatchObject({
        status: 'correct', is_correct: true, score: 100, feedback: null, error: null,
      });
      expect(f.db.pluck<string>('SELECT status FROM qbank_practice_jobs WHERE attempt_id = ?1',
        [attempt.id])).toBe('done');
    } finally { await f.dispose(); }
  });
});
