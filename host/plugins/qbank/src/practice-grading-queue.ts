/**
 * 练习主观题批改队列（qbank_practice.rs:735-958 `run_grading_queue`）。
 *
 * 只回收租期已过的 running 任务，然后按 Rust 的 (updated_at, id) 顺序取任务：
 * 读冻结的题目/答案快照 → 取图 → 调 L02 llmStreaming 批改 → 在事务里应用判定、刷新状态、落 job 状态。
 * 事件与掌握度同步都在事务提交之后。
 */
import { AppError } from '../../../platform/errors/api.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { rfc3339FromMillis, rfc3339Now } from '../../../platform/storage/time.ts';
import type {
  AnswerSubmission, GradingDiagnostics, PracticeAttempt, PracticeResult, Question, Verdict,
} from '../api.ts';
import { GradingContext } from './grading-context.ts';
import { parseImageAnswerEnvelope, type ImageAnswerPayload } from './image-answer.ts';
import {
  applyPracticeVerdict, recordGradingFailure, refreshStatus,
  type PracticeServiceHost,
} from './practice-service.ts';
import { advanceDueReviewPlan, ensureReviewPlan } from './review-plan-effects.ts';
import { QbankServiceError } from './question-service.ts';
import { lostSnapshotColumn, matchesSubmissionSource, practiceSource } from './question-source.ts';
import type { SubmissionSnapshot } from '../../vfs-repos/api.ts';
import * as repo from '../repository/practice.ts';

export interface PracticeGradingRequest {
  readonly jobId: string;
  readonly signal?: AbortSignal;
  readonly attemptId: string;
  readonly question: Question;
  readonly answer: string;
  readonly context: GradingContext;
  readonly imageAnswer: ImageAnswerPayload | null;
}

export interface PracticeGradingResponse {
  readonly verdict: Verdict;
  readonly score: number | null;
  readonly feedback: string;
  readonly diagnostics: GradingDiagnostics | null;
}

/** 批改队列的端口；生产实现由 `llm-grader.ts` 驱动 L02 `llmStreaming`。 */
export interface PracticeGrader {
  grade(request: PracticeGradingRequest): Promise<PracticeGradingResponse>;
}

export class PracticeGradingFailure extends Error {
  readonly appError: AppError;
  readonly feedback: string;
  readonly diagnostics: GradingDiagnostics | null;

  constructor(appError: AppError, feedback: string,
    diagnostics: GradingDiagnostics | null) {
    super(appError.message);
    this.appError = appError;
    this.feedback = feedback;
    this.diagnostics = diagnostics;
    this.name = 'PracticeGradingFailure';
  }
}

export interface ReviewPlanPort {
  getOrCreatePlan(questionId: string, examId: string): unknown;
  getPlanByQuestion(questionId: string): {
    id: string;
    next_review_date: string;
    last_review_date?: string | null;
    status?: string;
  } | null;
  advanceFromPractice(planId: string): unknown;
  lapseFromPractice?(planId: string): unknown;
}

export interface PracticeGradingHost extends PracticeServiceHost {
  readonly reviewPlan?: ReviewPlanPort;
  emitPracticeUpdated(attemptId: string): void;
}

interface AppliedOutcome {
  masteryState: unknown | null;
  needsReviewPlan: boolean;
  shouldAdvanceReviewPlan: boolean;
}

function now(): string {
  return rfc3339Now();
}

function errorText(error: unknown): string {
  if (error !== null && typeof error === 'object' && 'message' in error
    && typeof (error as { message: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }
  return String(error);
}

function validation(message: string): never {
  throw new QbankServiceError(AppError.validation(message));
}

function diagnosticsOf(failure: PracticeGradingFailure): GradingDiagnostics | null {
  return failure.diagnostics;
}

function withPersistenceError(diagnostics: GradingDiagnostics | null): GradingDiagnostics | null {
  if (diagnostics === null) return null;
  return { ...diagnostics, status: 'persistence_error', error_message: diagnostics.error_message };
}

const LEASE_MS = 120_000;

// Keep each claim distinct even when an explicit retry happens in the same millisecond.
function nextStamp(job: repo.GradingJob): string {
  const previous = Date.parse(job.updated_at);
  return rfc3339FromMillis(Math.max(Date.now(), Number.isFinite(previous) ? previous + 1 : 0));
}

interface PendingGrade {
  current: PracticeAttempt;
  target: PracticeResult;
  question: Question;
  answer: string;
  submission: AnswerSubmission | null;
  snapshot: SubmissionSnapshot | null;
}

// The paper and its submission can sync independently of the local job.
// Validate both at claim and again under the write lock before consuming a response.
function pendingGrade(host: PracticeGradingHost, tx: SqlExecutor, job: repo.GradingJob,
  sent?: PendingGrade): PendingGrade | null {
  const current = repo.loadAttempt(tx, job.attempt_id, host.deviceId);
  const target = current?.results.find(item => item.question_id === job.question_id);
  if (!current || current.origin_device_id !== host.deviceId || current.id !== job.attempt_id ||
      target?.status !== 'pending') {
    repo.markJobDone(tx, job.id, now());
    return null;
  }
  const question = current.questions.find(item => item.id === job.question_id);
  const answer = current.answers[job.question_id];
  const submission = target.submission_id ? host.questions.getSubmissionById(tx, target.submission_id) : null;
  const snapshot = target.submission_id ? host.questions.getSubmissionSnapshot(tx, target.submission_id) : null;
  if (!question || answer === undefined || !matchesSubmissionSource(question, snapshot) ||
      (sent && (answer !== sent.answer || target.submission_id !== sent.target.submission_id ||
        lostSnapshotColumn(sent.snapshot, snapshot) || !practiceSource(question, sent.question))) ||
      (submission && (submission.question_id !== job.question_id || submission.user_answer !== answer ||
        (sent && submission.submitted_at !== sent.submission?.submitted_at)))) {
    target.status = 'needs_review';
    target.error = '题目或作答已更改，请核对后重新批改。';
    repo.markJobFailed(tx, job.id, target.error, now());
  } else if (submission && submission.is_correct !== null && (submission.grading_method === 'manual' ||
      (sent && sent.submission?.is_correct !== submission.is_correct))) {
    // A separately synced verdict already owns its learning effects.
    target.is_correct = submission.is_correct;
    target.score = submission.is_correct ? 100 : 0;
    target.status = submission.is_correct ? 'correct' : 'incorrect';
    target.error = null;
    repo.markJobDone(tx, job.id, now());
  } else {
    return { current, target, question, answer, submission, snapshot };
  }
  refreshStatus(current);
  if (repo.persistAttempt(tx, current, now()) === 0) validation('Practice attempt not found');
  return null;
}

function claimNext(host: PracticeGradingHost) {
  return host.db.transaction(tx => {
    const busy = repo.recoverExpiredJobs(tx, host.deviceId, Date.now() - LEASE_MS);
    if (busy !== null) return { busy, job: null };
    const job = repo.nextQueuedJob(tx, host.deviceId);
    if (!job) return { busy: null, job: null };
    const stamp = nextStamp(job);
    if (!repo.claimJob(tx, job, stamp)) return { busy: null, job: null };
    job.updated_at = stamp;
    return { busy: null, job, pending: pendingGrade(host, tx, job) };
  }, { behavior: 'immediate' });
}

function watchClaim(host: PracticeGradingHost, job: repo.GradingJob, signal: AbortSignal) {
  const lost = new AbortController();
  const heartbeat = setInterval(() => {
    try {
      const stamp = nextStamp(job);
      if (repo.renewClaim(host.db, job, stamp)) job.updated_at = stamp;
      else {
        clearInterval(heartbeat);
        lost.abort();
      }
    } catch (error) {
      host.log?.warn(`Practice grading lease renewal failed: ${errorText(error)}`);
    }
  }, LEASE_MS / 4);
  heartbeat.unref?.();
  const release = () => {
    clearInterval(heartbeat);
    try { repo.releaseClaim(host.db, job); }
    catch (error) { host.log?.warn(`Practice grading lease release failed: ${errorText(error)}`); }
  };
  signal.addEventListener('abort', release, { once: true });
  return {
    signal: AbortSignal.any([signal, lost.signal]),
    stop() {
      signal.removeEventListener('abort', release);
      clearInterval(heartbeat);
    },
  };
}

export async function runGradingQueue(host: PracticeGradingHost, grader: PracticeGrader,
  signal: AbortSignal = new AbortController().signal, wake?: (delay: number) => void): Promise<void> {
  while (!signal.aborted) {
    const { busy, job, pending } = claimNext(host);
    if (busy !== null) {
      wake?.(Math.max(1, Math.min(LEASE_MS, busy + LEASE_MS - Date.now())));
      return;
    }
    if (!job) return;
    if (!pending) continue;
    const { question, answer, snapshot } = pending;

    const contextResult = (() => {
      try {
        const context = GradingContext.fromQuestion(question);
        context.materials = question.materials ?? [];
        // Use exactly the snapshot checked under the claim lock, including on explicit retries.
        if (snapshot) context.applySnapshots(snapshot.question_snapshot_json, snapshot.material_snapshot_json);
        return { context, failure: null };
      } catch (error) {
        return {
          context: null,
          failure: new PracticeGradingFailure(AppError.llm(errorText(error)), '', null),
        };
      }
    })();
    const imageAnswer = parseImageAnswerEnvelope(answer);

    let response: GradeResult;
    if (contextResult.failure !== null) {
      response = { ok: false, failure: contextResult.failure };
    } else {
      const lease = watchClaim(host, job, signal);
      try {
        response = await grade(grader, {
          jobId: job.id, attemptId: job.attempt_id, question, answer, signal: lease.signal,
          context: contextResult.context!, imageAnswer,
        });
      } finally {
        lease.stop();
      }
      if (lease.signal.aborted) continue;
    }
    const step = host.db.transaction(tx => {
      // Consume ownership before any score or review write. No intermediate state is visible.
      if (!repo.releaseClaim(tx, job)) return undefined;
      const checked = pendingGrade(host, tx, job, pending);
      if (!checked) return null;
      const { current, target } = checked;
      let outcome: AppliedOutcome | null = null;
      if (response.ok) {
        let applied: { outcome: AppliedOutcome | null; sourceAvailable: boolean };
        try {
          applied = applyPracticeVerdict(host, tx, question, target.submission_id,
            response.value.verdict === 'correct');
        } catch (error) {
          const failure = new PracticeGradingFailure(
            AppError.llm(errorText(error)), response.value.feedback,
            withPersistenceError(response.value.diagnostics));
          recordGradingFailure(target, {
            error: { message: failure.appError.message },
            feedback: failure.feedback,
            diagnostics: diagnosticsOf(failure),
          });
          logFailure(host, job.id, target);
          repo.markJobFailed(tx, job.id, failure.appError.message, now());
          refreshStatus(current);
          if (repo.persistAttempt(tx, current, now()) === 0) validation('Practice attempt not found');
          return { attemptId: current.id, outcome: null };
        }
        outcome = applied.outcome;
        target.source_available = applied.sourceAvailable;
        const correct = response.value.verdict === 'correct';
        target.status = response.value.verdict === 'correct' ? 'correct'
          : response.value.verdict === 'partial' ? 'partial' : 'incorrect';
        target.is_correct = correct;
        target.score = response.value.score;
        target.feedback = response.value.feedback;
        target.grading_diagnostics = response.value.diagnostics;
        target.error = null;
        repo.markJobDone(tx, job.id, now());
      } else {
        recordGradingFailure(target, {
          error: { message: response.failure.appError.message },
          feedback: response.failure.feedback,
          diagnostics: response.failure.diagnostics,
        });
        logFailure(host, job.id, target);
        repo.markJobFailed(tx, job.id, target.error ?? response.failure.appError.message, now());
      }
      refreshStatus(current);
      if (repo.persistAttempt(tx, current, now()) === 0) validation('Practice attempt not found');
      return { attemptId: current.id, outcome };
    }, { behavior: 'immediate' });

    // A manual verdict may have finished just this job. Keep draining the other questions.
    if (step == null) continue;
    applyPostCommit(host, step.outcome, job.question_id, question.exam_id);
    host.emitPracticeUpdated(step.attemptId);
  }
}

type GradeResult =
  | { ok: true; value: PracticeGradingResponse }
  | { ok: false; failure: PracticeGradingFailure };

async function grade(grader: PracticeGrader, request: PracticeGradingRequest): Promise<GradeResult> {
  try {
    return { ok: true, value: await grader.grade(request) };
  } catch (error) {
    if (error instanceof PracticeGradingFailure) return { ok: false, failure: error };
    return {
      ok: false,
      failure: new PracticeGradingFailure(AppError.llm(errorText(error)), '', null),
    };
  }
}

function logFailure(host: PracticeGradingHost, jobId: string, result: PracticeResult): void {
  host.log?.warn(`[PracticeGrading] job=${jobId} error=${result.error ?? ''} diagnostics=`
    + `${JSON.stringify(result.grading_diagnostics)}`);
}

function applyPostCommit(host: PracticeGradingHost, outcome: AppliedOutcome | null,
  questionId: string, examId: string): void {
  if (outcome === null) return;
  if (outcome.needsReviewPlan) {
    ensureReviewPlan(host, questionId, examId, {
      logSuccess: false, failureLabel: 'Failed to auto-create review plan for',
    });
  } else if (outcome.shouldAdvanceReviewPlan) {
    advanceDueReviewPlan(host, questionId);
  }
  if (outcome.masteryState !== null) {
    const mastery = host.mastery();
    if (mastery !== undefined) {
      try {
        mastery.syncLearnerProfile(outcome.masteryState);
      } catch (error) {
        host.log?.warn(`[qbank] practice mastery sync failed: ${errorText(error)}`);
      }
    }
  }
}

/** 串行执行器：Rust 用静态 GRADING_LOCK 保证同一时刻只有一个队列。 */
export class PracticeGradingQueue {
  private readonly lifetime = new AbortController();
  private tail: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | null = null;

  private readonly host: PracticeGradingHost;
  private readonly grader: PracticeGrader;

  constructor(host: PracticeGradingHost,
    grader: PracticeGrader) {
    this.host = host;
    this.grader = grader;
  }

  start(delay = 0): void {
    if (this.lifetime.signal.aborted) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.run().catch(error => {
        this.host.log?.error(`Practice grading queue: ${errorText(error)}`);
      });
    }, delay);
    this.timer.unref?.();
  }

  run(): Promise<void> {
    const task = this.tail.then(() =>
      runGradingQueue(this.host, this.grader, this.lifetime.signal, delay => this.start(delay)));
    this.tail = task.catch(() => undefined);
    return task;
  }

  dispose(): void {
    this.lifetime.abort();
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}

