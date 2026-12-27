/** Practice drafts, submitted attempts and generated papers, mirroring qbank_practice.rs. */
import type { DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';
import { rfc3339FromMillis, rfc3339Now } from '../../../platform/storage/time.ts';
import { parseRfc3339 } from '../../../platform/time/index.ts';
import { dbJsonEquals } from '../../../platform/util/lossless-json.ts';
import { utf8ByteLength } from '../../../platform/util/portable.ts';
import type {
  CreatePracticeRequest, GeneratedPaper, ImmediatePractice, PaperConfig, PaperConfig__De, PracticeAttempt, PracticeDraft,
  PracticeGradingDraft, PracticeResult, PracticeSummary, Question, SavePracticeRequest,
} from '../api.ts';
import { AppError } from '../../../platform/errors/api.ts';
import { checkAnswerCorrectness } from './answer-correctness.ts';
import { chronoRfc3339Error } from './chrono-rfc3339.ts';
import { matchesSubmissionSource, practiceSource } from './question-source.ts';
import { difficultyFrom } from './question-enums.ts';
import {
  QbankServiceError, checkQuestionMaterials, requireMastery, submissionMasteryTags, submitAnswer, type MasteryRecorder,
} from './question-service.ts';
import type { QbankPorts } from './ports.ts';
import type { QuestionRepository } from '../../vfs-repos/api.ts';
import { vfsFilters } from './question-repository-adapter.ts';
import { advanceDueReviewPlan, ensureReviewPlan, type ReviewPlanHost } from './review-plan-effects.ts';
import * as repo from '../repository/practice.ts';

const PRACTICE_MODES = ['sequential', 'random', 'review_first', 'review_only', 'by_tag', 'timed',
  'mock_exam', 'daily', 'paper', 'mistake_redo', 'group'];
const MAX_ANSWER_BYTES = 512 * 1024;
const MAX_DURATION_SECONDS = 480 * 60;

export interface PracticeServiceHost extends QbankPorts, ReviewPlanHost {
  readonly db: DatabaseHandle;
  readonly questions: QuestionRepository;
  /** device_id from F4 paths, mirroring data_space::device_id::get_device_id. */
  readonly deviceId: string;
  mastery(): MasteryRecorder | undefined;
}

export interface PracticeSyncOutcome {
  wrongQuestions: Array<{ questionId: string; examId: string }>;
  unansweredQuestions: Array<{ questionId: string; examId: string }>;
  correctQuestionIds: string[];
  masteryStates: unknown[];
}

export interface SubmittedPractice {
  attempt: PracticeAttempt;
  outcome: PracticeSyncOutcome | null;
}

function notFound(message: string): never {
  throw new QbankServiceError(AppError.not_found(message));
}
function validation(message: string): never {
  throw new QbankServiceError(AppError.validation(message));
}
function database(error: unknown): never {
  throw new QbankServiceError(AppError.database(errorText(error)));
}
function errorText(error: unknown): string {
  if (error instanceof QbankServiceError) {
    const appError = error.appError as { message?: unknown };
    return typeof appError.message === 'string' ? appError.message : error.message;
  }
  return error instanceof Error ? error.message : String(error);
}
function withDatabase<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof QbankServiceError) throw error;
    return database(error);
  }
}
function now(): string {
  return rfc3339Now();
}
function trim(value: string): string {
  return value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
}
export const refreshStatus = repo.refreshStatus;
function materialSnapshotJson(materials: Question['materials']): string {
  return JSON.stringify(materials);
}
function practiceQuestionSnapshot(question: Question): string {
  return JSON.stringify({
    id: question.id,
    exam_id: question.exam_id,
    question_label: question.question_label,
    content: question.content,
    question_type: question.question_type,
    tags: question.tags,
    options: question.options,
    answer: question.answer,
    explanation: question.explanation,
    structured_data: question.structured_data,
    images: question.images,
    source_ref: question.source_ref,
    updated_at: question.updated_at,
  });
}

function loadDraftOrThrow(db: SqlExecutor, id: string): PracticeDraft {
  const draft = repo.loadDraft(db, id);
  if (draft === null) notFound('Practice draft not found');
  return draft;
}
function loadAttemptOrThrow(db: SqlExecutor, id: string): PracticeAttempt {
  const attempt = repo.loadAttempt(db, id);
  if (attempt === null) notFound('Practice attempt not found');
  return attempt;
}

function selectQuestions(host: PracticeServiceHost, tx: SqlExecutor, scopeId: string, ids: string[]): Question[] {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 10000) validation('Practice requires 1–10000 questions');
  const ordered = [...new Set(ids)];
  const byId = new Map(host.questions.getQuestionsByIds(tx, ordered).map(question => [question.id, question]));
  return ordered.map(id => {
    const question = byId.get(id);
    if (!question) notFound(`Question not found: ${id}`);
    if (scopeId !== '__mistake_redo__' && question.exam_id !== scopeId) validation('Question scope mismatch');
    return question;
  });
}

// The same bytes can have a repaired attachment ID or MIME type. Reuse a
// blank draft only if it can load the same images as a fresh selection.
function sameImageLinks(question: Question, original: Question): boolean {
  const same = (images: Question['images'], saved: Question['images']) =>
    images.length === saved.length && images.every((image, i) =>
      image.id === saved[i]!.id && image.name === saved[i]!.name && image.mime === saved[i]!.mime);
  return same(question.images, original.images) &&
    question.materials.every((material, i) => same(material.images, original.materials[i]!.images));
}

/** A drill needs live sources for new answers. Keep the frozen question and
 * verdict for every submitted answer, even when its source has disappeared.
 * Reading a draft only projects this selection. Recheck it in the write transaction. */
function resumeDrill(tx: SqlExecutor, draft: PracticeDraft): PracticeDraft {
  if (draft.mode !== 'immediate' || !draft.immediate_results) return draft;
  const removed = repo.removedDrillQuestions(tx, draft);
  if (!removed.size) return draft;
  const answers = new Set(draft.immediate_results.map(result => result.question_id));
  const questions = draft.questions.filter(q => !removed.has(q.id) || answers.has(q.id));
  for (const result of draft.immediate_results) {
    if (removed.has(result.question_id)) result.source_available = false;
  }
  return { ...draft, questions, current_index: Math.max(0, questions.findIndex(q => !answers.has(q.id))) };
}

function archiveDrill(host: PracticeServiceHost, tx: SqlExecutor, draft: PracticeDraft, at: string): PracticeAttempt {
  const results = new Map(draft.immediate_results?.map(result => [result.question_id, result]));
  if (results.size === 0 || draft.questions.some(question => !results.has(question.id))) {
    validation('Resume this practice in immediate grading mode');
  }
  const attempt: PracticeAttempt = {
    id: draft.id, scope_id: draft.scope_id, paper_id: null, title: draft.title, mode: draft.mode,
    questions: draft.questions, answers: draft.answers, marked_ids: [], created_at: draft.created_at,
    elapsed_seconds: draft.elapsed_seconds, duration_seconds: null, results: draft.questions.map(q => results.get(q.id)!),
    status: '', origin_device_id: host.deviceId, submitted_at: at,
  };
  // The inline editor owns AI grading. Do not regrade or count an answer twice.
  refreshStatus(attempt);
  repo.insertAttempt(tx, attempt, host.deviceId);
  repo.deleteDraft(tx, draft.id);
  return attempt;
}

/** Commit the round with the answer. Never run submitDraft over answers that
 * already updated question counters, mastery, and review plans individually. */
export function submitImmediateAnswer(host: PracticeServiceHost, questionId: string,
  answer: string, round: ImmediatePractice) {
  const { id, revision, elapsed_seconds: elapsed } = round;
  if (!id || typeof id !== 'string' || id.includes(':') || utf8ByteLength(id) > 120 ||
      !Number.isSafeInteger(revision) || revision < 0 || !Number.isInteger(elapsed) ||
      elapsed < 0 || elapsed > 0xffffffff || !trim(answer) || utf8ByteLength(answer) > MAX_ANSWER_BYTES) {
    validation('Invalid practice submission');
  }
  let completed = false;
  // Only replay a submission with the same clock reading. Another window may
  // have submitted the same answer from a much earlier point in the round.
  const result = submitAnswer(host, questionId, answer, null, `drill:${id}:${revision}:${elapsed}`, undefined,
    (tx, question, submissionId, correct) => {
      checkQuestionMaterials(question, round.expected_materials);
      const stored = repo.loadDraft(tx, id);
      if ((round.expected_updated_at != null && round.expected_updated_at !== question.updated_at) ||
          question.exam_id !== round.scope_id || (stored ? stored.mode !== 'immediate' ||
          stored.scope_id !== round.scope_id || stored.revision !== revision || !stored.immediate_results ||
          elapsed < stored.elapsed_seconds
        : revision !== 0 || repo.loadAttempt(tx, id) !== null)) {
        validation('QBANK_CONFLICT: question or practice changed; reopen the saved practice');
      }
      const at = now();
      const questions = stored ? resumeDrill(tx, stored).questions : selectQuestions(host, tx, question.exam_id, round.question_ids);
      const index = questions.findIndex(q => q.id === question.id);
      if (index < 0) validation('Answer does not belong to this practice');
      // Freeze what the learner actually answered, including any edits since the last visit.
      questions[index] = question;
      const answers = { ...stored?.answers, [question.id]: answer };
      const byQuestion = new Map(stored?.immediate_results?.map(result => [result.question_id, result]));
      byQuestion.set(question.id, {
        question_id: question.id, submission_id: submissionId, is_correct: correct,
        status: correct === null ? 'needs_review' : correct ? 'correct' : 'incorrect',
        score: correct === null ? null : correct ? 100 : 0, feedback: null, error: null,
        source_available: true, grading_diagnostics: null, grading_drafts: [],
      });
      const draft: PracticeDraft = {
        id, mode: 'immediate', scope_id: question.exam_id, paper_id: null,
        title: stored?.title ?? [...round.title].slice(0, 200).join(''),
        created_at: stored?.created_at ?? at, elapsed_seconds: elapsed, duration_seconds: null,
        questions, answers, marked_ids: [],
        immediate_results: [...byQuestion.values()],
        current_index: questions.findIndex(q => !byQuestion.has(q.id)), revision: revision + 1,
        updated_at: at, deadline: null,
      };
      if (draft.current_index < 0) {
        archiveDrill(host, tx, draft, at);
        completed = true;
        return;
      }
      if (!stored) repo.insertDraft(tx, draft);
      else if (!repo.updateDraft(tx, draft, revision)) validation('Practice changed in another window');
    });
  return { result, completed };
}

export function createDraft(host: PracticeServiceHost, request: CreatePracticeRequest): PracticeDraft {
  return withDatabase(() => host.db.transaction(tx => {
    if (request.id.length === 0 || utf8ByteLength(request.id) > 120 || request.scope_id.length === 0) {
      validation('Invalid practice identity');
    }
    if (!PRACTICE_MODES.includes(request.mode)) validation('Invalid practice mode');
    const existing = repo.loadDraft(tx, request.id);
    if (existing !== null) {
      if (existing.scope_id !== request.scope_id) validation('Practice scope mismatch');
      return existing;
    }
    if (repo.loadAttempt(tx, request.id) !== null) validation('Practice already submitted');

    let selected: Question[];
    if (request.attempt_id != null) {
      const source = loadAttemptOrThrow(tx, request.attempt_id);
      if (source.scope_id !== request.scope_id) validation('Practice scope mismatch');
      selected = source.questions;
      // Re-practice a subset in its original order, including frozen content
      // from a paper whose live questions may have changed or been removed.
      if (request.question_ids?.length) {
        const ids = new Set(request.question_ids);
        selected = selected.filter(question => ids.has(question.id));
        if (selected.length !== ids.size) validation('Question not found in practice attempt');
      }
    } else if (request.paper_id != null) {
      const paper = repo.loadPaper(tx, request.paper_id);
      if (paper === null) notFound('Paper not found');
      if (paper.exam_id !== request.scope_id) validation('Paper scope mismatch');
      selected = paper.questions;
    } else {
      selected = selectQuestions(host, tx, request.scope_id, request.question_ids ?? []);
    }
    if (selected.length === 0) validation('No questions available');

    const paperId = request.paper_id ?? null;
    const duration = request.duration_seconds != null && request.duration_seconds > 0 ? request.duration_seconds : null;
    const currentIndex = request.start_question_id == null ? 0
      : Math.max(0, selected.findIndex(question => question.id === request.start_question_id));
    if (duration === null) {
      // Keep existing drafts immutable. Same ids can refer to a revised answer or a
      // frozen paper, and an explicit start must open the question the learner chose.
      const reusable = repo.findBlankDraft(tx, request.scope_id, paperId, request.mode,
        selected.map(question => question.id), draft =>
          (request.start_question_id == null || draft.current_index === currentIndex) &&
          draft.questions.every((original, index) => {
            const question = selected[index]!;
            return practiceSource(question, original) !== null && sameImageLinks(question, original) &&
              question.explanation === original.explanation && question.question_label === original.question_label &&
              question.difficulty === original.difficulty && dbJsonEquals(question.tags, original.tags);
          }));
      if (reusable !== null) return reusable;
    }

    const createdAt = now();
    let deadline: string | null = null;
    if (duration !== null) {
      if (duration > MAX_DURATION_SECONDS) validation('Duration exceeds 480 minutes');
      const parsedStart = request.started_at == null ? null : parseRfc3339(request.started_at);
      const startedAt = request.started_at == null ? Math.floor(Date.now() / 1000)
        : parsedStart === null ? null : Math.floor(parsedStart.millis / 1000);
      if (startedAt === null) validation('Invalid practice start time');
      deadline = rfc3339FromMillis((startedAt + duration) * 1000);
    }
    const draft: PracticeDraft = {
      id: request.id,
      scope_id: request.scope_id,
      paper_id: paperId,
      title: [...request.title].slice(0, 200).join(''),
      mode: request.mode,
      questions: selected,
      answers: {},
      marked_ids: [],
      current_index: currentIndex,
      elapsed_seconds: 0,
      duration_seconds: duration,
      deadline,
      revision: 1,
      created_at: createdAt,
      updated_at: createdAt,
    };
    repo.insertDraft(tx, draft);
    return draft;
  }, { behavior: 'immediate' }));
}

export function saveDraft(host: PracticeServiceHost, request: SavePracticeRequest): PracticeDraft {
  return withDatabase(() => host.db.transaction(tx => {
    const draft = loadDraftOrThrow(tx, request.id);
    if (draft.mode === 'immediate') validation('Resume this practice in immediate grading mode');
    if (draft.revision !== request.revision) {
      validation('Practice changed in another window; reload before saving');
    }
    const ids = new Set(draft.questions.map(question => question.id));
    const answers = Object.entries(request.answers ?? {});
    if (answers.some(([id]) => !ids.has(id)) || (request.marked_ids ?? []).some(id => !ids.has(id))) {
      validation('Answer does not belong to this practice');
    }
    if (answers.some(([, answer]) => utf8ByteLength(answer) > MAX_ANSWER_BYTES)) {
      validation('Answer exceeds size limit');
    }
    if (request.current_index >= draft.questions.length) validation('Invalid question index');
    draft.answers = Object.fromEntries(answers.filter(([, answer]) => trim(answer) !== ''));
    draft.marked_ids = [...request.marked_ids];
    draft.current_index = request.current_index;
    draft.elapsed_seconds = request.elapsed_seconds;
    draft.revision += 1;
    draft.updated_at = now();
    if (repo.updateDraft(tx, draft, request.revision) === 0) {
      validation('Practice changed in another window; reload before saving');
    }
    return draft;
  }));
}

export function getPractice(host: PracticeServiceHost, id: string, submitted: boolean): PracticeDraft | PracticeAttempt {
  return withDatabase(() => submitted ? loadAttemptOrThrow(host.db, id) : resumeDrill(host.db, loadDraftOrThrow(host.db, id)));
}

export function listPractices(host: PracticeServiceHost, scopeId: string, submitted: boolean,
  offset: number | null): PracticeSummary[] {
  return withDatabase(() => repo.listPracticeSummaries(host.db, scopeId, submitted, offset ?? 0));
}

/** qbank_practice.rs:401-566. Objective answers are graded here; subjective answers queue jobs. */
export function submitDraft(host: PracticeServiceHost, id: string, revision: number | null): SubmittedPractice {
  return withDatabase(() => {
    const outcome = host.db.transaction(tx => {
      const existing = repo.loadAttempt(tx, id);
      if (existing !== null) return { attempt: existing, outcome: null };
      const draft = loadDraftOrThrow(tx, id);
      if (revision !== null && draft.revision !== revision) {
        validation('Practice changed before submission; reload before submitting');
      }
      // Keep the paper and its answers on one day, even if the writes span midnight.
      const submittedAt = draft.mode === 'immediate' ? now() : repo.attemptTimestamp();
      if (draft.mode === 'immediate') {
        // Explicit finish when the last remaining questions have been removed.
        if (revision === null) validation('Practice revision required');
        const attempt = archiveDrill(host, tx, resumeDrill(tx, draft), submittedAt);
        return { attempt, outcome: { wrongQuestions: [], unansweredQuestions: [], correctQuestionIds: [], masteryStates: [] } };
      }
      const results: PracticeResult[] = [];
      const masteryStates: unknown[] = [];
      const wrongQuestions: Array<{ questionId: string; examId: string }> = [];
      const unansweredQuestions: Array<{ questionId: string; examId: string }> = [];
      const correctQuestionIds: string[] = [];
      const affectedExamIds = new Set<string>();
      for (const question of draft.questions) {
        const live = practiceSource(host.questions.getQuestion(tx, question.id), question);
        const rawAnswer = draft.answers[question.id];
        const answer = rawAnswer !== undefined && trim(rawAnswer) !== '' ? rawAnswer : null;
        const [correct, manual] = answer === null
          ? [false, false] as const
          : checkAnswerCorrectness(answer, question.answer, question.question_type, question.structured_data);
        const isCorrect = answer === null || manual ? null : correct;
        const status = answer === null ? 'unanswered' : manual ? 'pending' : correct ? 'correct' : 'incorrect';
        let submissionId: string | null = null;
        if (answer !== null && live !== null) {
          submissionId = host.questions.insertSubmission(tx, question.id, answer, isCorrect,
            manual ? 'ai' : 'auto', `practice:${draft.id}:${question.id}`,
            practiceQuestionSnapshot(question), materialSnapshotJson(question.materials), submittedAt);
          host.questions.submitAnswer(tx, question.id, answer, isCorrect, manual, submittedAt);
          affectedExamIds.add(live.exam_id);
          if (isCorrect !== null) {
            const state = requireMastery(host).recordQbankAnswerWithConn(
              tx, submissionId, question.id, question.tags, isCorrect);
            masteryStates.push(state);
            if (!isCorrect) wrongQuestions.push({ questionId: question.id, examId: live.exam_id });
            else correctQuestionIds.push(question.id);
          }
        } else if (answer === null && live !== null) {
          unansweredQuestions.push({ questionId: question.id, examId: live.exam_id });
        }
        results.push({
          question_id: question.id, status, is_correct: isCorrect,
          score: isCorrect === null ? null : isCorrect ? 100 : 0,
          feedback: null, error: null, submission_id: submissionId,
          source_available: live !== null, grading_diagnostics: null, grading_drafts: [],
        });
      }
      for (const examId of affectedExamIds) host.questions.refreshStats(tx, examId);
      const elapsedSeconds = draft.duration_seconds !== null && draft.deadline !== null
        ? (() => {
          const parsedDeadline = parseRfc3339(draft.deadline);
          if (parsedDeadline === null) database(chronoRfc3339Error(draft.deadline));
          const deadlineSeconds = Math.floor(parsedDeadline.millis / 1000);
          const remaining = Math.max(0, deadlineSeconds - Math.floor(Date.now() / 1000));
          return Math.max(0, draft.duration_seconds! - remaining);
        })()
        : draft.elapsed_seconds;
      const attempt: PracticeAttempt = {
        id: draft.id, scope_id: draft.scope_id, paper_id: draft.paper_id, title: draft.title,
        mode: draft.mode, questions: draft.questions, answers: draft.answers, marked_ids: draft.marked_ids,
        results, elapsed_seconds: elapsedSeconds, duration_seconds: draft.duration_seconds,
        status: '', origin_device_id: host.deviceId, created_at: draft.created_at, submitted_at: submittedAt,
      };
      refreshStatus(attempt);
      repo.insertAttempt(tx, attempt, host.deviceId);
      for (const result of attempt.results) {
        if (result.status === 'pending') repo.insertJob(tx, attempt.id, result.question_id, submittedAt);
      }
      repo.deleteDraft(tx, id);
      return {
        attempt,
        outcome: { wrongQuestions, unansweredQuestions, correctQuestionIds, masteryStates } satisfies PracticeSyncOutcome,
      };
    });
    if (outcome.outcome !== null) {
      syncAfterSubmit(host, outcome.outcome);
    } else {
      // A completed paper can be retried after the profile write failed.
      // Replay only committed evidence, never scheduling or grading effects.
      const mastery = host.mastery();
      if (mastery?.getQbankSubmissionStateWithConn) {
        for (const result of outcome.attempt.results) {
          if (!result.submission_id || result.is_correct === null) continue;
          try {
            const state = mastery.getQbankSubmissionStateWithConn(host.db, result.submission_id);
            if (state) mastery.syncLearnerProfile(state);
          } catch (error) {
            host.log?.warn(`[qbank] practice mastery sync failed: ${errorText(error)}`);
          }
        }
      }
    }
    return outcome;
  });
}

function syncAfterSubmit(host: PracticeServiceHost, outcome: PracticeSyncOutcome): void {
  for (const wrong of outcome.wrongQuestions) {
    ensureReviewPlan(host, wrong.questionId, wrong.examId, {
      logSuccess: false, failureLabel: 'Failed to auto-create review plan for',
    });
  }
  for (const { questionId, examId } of outcome.unansweredQuestions) {
    // getOrCreatePlan also records a lapse for suspended, graduated or future
    // plans. Skipping a question must never change an existing schedule.
    try {
      const review = host.reviewPlan;
      if (review && review.getPlanByQuestion(questionId) === null) review.getOrCreatePlan(questionId, examId);
    } catch (error) {
      host.log?.warn(`[qbank] Failed to schedule unanswered question ${questionId}: ${errorText(error)}`);
    }
  }
  for (const questionId of outcome.correctQuestionIds) advanceDueReviewPlan(host, questionId);
  const mastery = host.mastery();
  if (mastery === undefined) return;
  for (const state of outcome.masteryStates) {
    try {
      mastery.syncLearnerProfile(state);
    } catch (error) {
      host.log?.warn(`[qbank] practice mastery sync failed: ${errorText(error)}`);
    }
  }
}

export function deletePractice(host: PracticeServiceHost, id: string, submitted: boolean): void {
  withDatabase(() => {
    if (submitted) repo.deleteAttempt(host.db, id, repo.attemptTimestamp());
    else repo.deleteDraft(host.db, id);
  });
}

export function listPapers(host: PracticeServiceHost, examId: string): GeneratedPaper[] {
  return withDatabase(() => repo.listPapers(host.db, examId));
}

export function getPaper(host: PracticeServiceHost, id: string): GeneratedPaper {
  return withDatabase(() => {
    const paper = repo.loadPaper(host.db, id);
    if (paper === null) notFound('Paper not found');
    return paper;
  });
}

export function updatePaper(host: PracticeServiceHost, id: string, title: string | null, deleted: boolean): void {
  withDatabase(() => host.db.transaction(tx => {
    const paper = repo.loadPaper(tx, id);
    if (paper === null) notFound('Paper not found');
    if (title !== null) {
      const trimmed = trim(title);
      if (trimmed === '' || [...trimmed].length > 200) validation('Invalid paper title');
      paper.title = trimmed;
      paper.config.title = trimmed;
    }
    repo.updatePaper(tx, id, paper, deleted, now());
  }));
}

function normalizePaperConfig(config: PaperConfig__De): PaperConfig {
  return {
    title: config.title,
    type_selection: config.type_selection ?? {},
    difficulty_filter: config.difficulty_filter ?? null,
    tags_filter: config.tags_filter ?? null,
    shuffle: config.shuffle,
    include_answers: config.include_answers,
    include_explanations: config.include_explanations,
    export_format: normalizeExportFormat(config.export_format),
  };
}
function normalizeExportFormat(value: PaperConfig__De['export_format']): PaperConfig['export_format'] {
  if (typeof value === 'string') return value;
  if (value !== null && typeof value === 'object') {
    for (const key of ['preview', 'pdf', 'word', 'markdown'] as const) {
      if (key in value) return key;
    }
  }
  return 'preview';
}

export function generatePaper(host: PracticeServiceHost, examId: string, rawConfig: PaperConfig__De): GeneratedPaper {
  return withDatabase(() => {
    const config = normalizePaperConfig(rawConfig);
    if (trim(config.title) === '' || [...config.title].length > 200) validation('试卷标题须为 1–200 字符');
    const totalRequested = Object.values(config.type_selection).reduce((sum, count) => sum + count, 0);
    if (totalRequested > 500) validation('每份试卷最多 500 题');

    const filters: import('../api.ts').QuestionFilters = {};
    if (config.difficulty_filter !== null) filters.difficulty = config.difficulty_filter.map(difficultyFrom);
    if (config.tags_filter !== null) filters.tags = config.tags_filter;
    let selected: Question[] = [];
    const typeEntries = Object.entries(config.type_selection);
    if (typeEntries.length > 0) {
      for (const [type, count] of typeEntries) {
        const typeFilters = { ...filters, question_type: [type] };
        const exclude = selected.map(question => question.id);
        const found = host.questions.randomQuestions(host.db, examId, vfsFilters(typeFilters as never), exclude, count);
        if (found.length !== count) {
          validation(`题型 ${type} 在当前难度和标签筛选下仅有 ${found.length} 题，需要 ${count} 题`);
        }
        selected.push(...found);
      }
    } else {
      selected = host.questions.randomQuestions(host.db, examId, vfsFilters(filters), [], 500);
    }
    if (selected.length === 0) validation('无法根据配置选出题目');
    if (config.shuffle) shuffle(selected);
    const paper: GeneratedPaper = {
      id: crypto.randomUUID(), title: config.title, exam_id: examId, questions: selected,
      total_score: selected.length, config, created_at: now(), export_path: null,
    };
    repo.savePaper(host.db, paper, host.deviceId);
    return paper;
  });
}

function shuffle<T>(values: T[]): void {
  for (let index = values.length - 1; index > 0; index -= 1) {
    const other = Math.floor(Math.random() * (index + 1));
    [values[index], values[other]] = [values[other]!, values[index]!];
  }
}

export interface ManualGradeOutcome {
  attempt: PracticeAttempt;
  masteryState: unknown | null;
  wrongExamId: string | null;
  advanceReviewPlan: boolean;
}

const MANUAL_OVERRIDE_TAG_RE = /<manual_override\b([^>]*)\/>/gi;

function parseManualOverrideAttr(attrs: string, name: string): string | null {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*"([^"]*)"`, 'i').exec(attrs);
  return match?.[1] ?? null;
}

function applyManualOverrideFeedbackTag(
  existingFeedback: string | null,
  nextScore: number,
  nextStatus: PracticeResult['status'],
  prevScore: number | null,
  prevStatus: PracticeResult['status'],
): string {
  const raw = existingFeedback ?? '';
  let preservedOriginalScore: number | null = null;
  let preservedOriginalStatus: string | null = null;
  let hadOverrideTag = false;

  MANUAL_OVERRIDE_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MANUAL_OVERRIDE_TAG_RE.exec(raw)) !== null) {
    hadOverrideTag = true;
    const attrs = match[1] ?? '';
    const parsedOrigScore = parseManualOverrideAttr(attrs, 'original_score');
    if (parsedOrigScore !== null && /^-?\d+$/.test(parsedOrigScore)) {
      preservedOriginalScore = Number.parseInt(parsedOrigScore, 10);
    }
    const parsedOrigStatus = parseManualOverrideAttr(attrs, 'original_status');
    if (parsedOrigStatus) {
      preservedOriginalStatus = parsedOrigStatus;
    }
  }

  if (!hadOverrideTag && prevStatus !== 'pending' && prevStatus !== 'failed' && prevStatus !== 'needs_review') {
    preservedOriginalScore = prevScore;
    preservedOriginalStatus = prevStatus;
  }

  const baseBody = raw.replace(MANUAL_OVERRIDE_TAG_RE, '').trimEnd();
  const attrParts = [
    `score="${nextScore}"`,
    `status="${nextStatus}"`,
    ...(preservedOriginalScore !== null ? [`original_score="${preservedOriginalScore}"`] : []),
    ...(preservedOriginalStatus ? [`original_status="${preservedOriginalStatus}"`] : []),
  ];
  const tag = `<manual_override ${attrParts.join(' ')}/>`;
  return baseBody ? `${baseBody}\n${tag}` : tag;
}

/** qbank_practice.rs:1060-1122 */
export function gradePracticeManually(host: PracticeServiceHost, id: string, questionId: string,
  correct: boolean, score?: number | null): ManualGradeOutcome {
  return withDatabase(() => {
    let resolvedCorrect = correct;
    let resolvedScore = correct ? 100 : 0;
    let resolvedStatus: PracticeResult['status'] = correct ? 'correct' : 'incorrect';
    if (score !== undefined && score !== null) {
      if (!Number.isFinite(score) || score < 0 || score > 100) {
        validation('Score must be between 0 and 100');
      }
      const roundedScore = Math.round(score);
      resolvedScore = roundedScore;
      if (roundedScore === 0) {
        resolvedStatus = 'incorrect';
        resolvedCorrect = false;
      } else if (roundedScore >= 80) {
        resolvedStatus = 'correct';
        resolvedCorrect = true;
      } else {
        resolvedStatus = 'partial';
        resolvedCorrect = false;
      }
    }
    const result = host.db.transaction(tx => {
      const attempt = loadAttemptOrThrow(tx, id);
      const target = attempt.results.find(item => item.question_id === questionId);
      if (target === undefined) notFound('Result not found');
      if (target.status === 'unanswered') validation('Cannot grade an unanswered question');
      let masteryState: unknown | null = null;
      let wrongExamId: string | null = null;
      let advanceReviewPlan = false;
      if (target.submission_id !== null) {
        const original = attempt.questions.find(item => item.id === questionId);
        const live = practiceSource(host.questions.getQuestion(tx, questionId), original);
        const submission = host.questions.getSubmissionById(tx, target.submission_id);
        const snapshot = host.questions.getSubmissionSnapshot(tx, target.submission_id);
        if (!original || !matchesSubmissionSource(original, snapshot) || (submission &&
            (submission.question_id !== questionId || submission.user_answer !== attempt.answers[questionId]))) {
          validation('题目或作答已更改，请核对后重新批改。');
        }
        if (live === null || submission === null) {
          target.source_available = false;
        } else {
          const verdict = applyVerdictForPractice(host, tx, original, submission, resolvedCorrect, 'manual');
          masteryState = verdict.masteryState;
          if (verdict.needsReviewPlan) wrongExamId = live.exam_id;
          else if (verdict.shouldAdvanceReviewPlan) advanceReviewPlan = true;
        }
      }
      const prevScore = target.score;
      const prevStatus = target.status;
      target.is_correct = resolvedCorrect;
      target.score = resolvedScore;
      target.status = resolvedStatus;
      target.feedback = applyManualOverrideFeedbackTag(
        target.feedback,
        resolvedScore,
        resolvedStatus,
        prevScore,
        prevStatus,
      );
      target.error = null;
      repo.finishJob(tx, id, questionId, repo.attemptTimestamp());
      refreshStatus(attempt);
      if (repo.persistAttempt(tx, attempt, repo.attemptTimestamp()) === 0) notFound('Practice attempt not found');
      return { attempt, masteryState, wrongExamId, advanceReviewPlan };
    });
    syncManual(host, result.masteryState);
    if (result.wrongExamId !== null) {
      ensureReviewPlan(host, questionId, result.wrongExamId, {
        logSuccess: false, failureLabel: 'Failed to auto-create review plan for',
      });
    } else if (result.advanceReviewPlan) {
      advanceDueReviewPlan(host, questionId);
    }
    return result;
  });
}

export interface GradingFailureInput {
  error: { message: string };
  feedback: string;
  diagnostics: import('../api.ts').GradingDiagnostics | null;
}

/** qbank_practice.rs:1013-1025 */
export function recordGradingFailure(result: import('../api.ts').PracticeResult,
  failure: GradingFailureInput): void {
  result.status = 'failed';
  result.is_correct = null;
  result.score = null;
  result.error = failure.error.message;
  result.grading_diagnostics = failure.diagnostics;
  result.grading_drafts.push({
    feedback: failure.feedback, error: failure.error.message,
    diagnostics: failure.diagnostics, created_at: repo.attemptTimestamp(),
  });
}

/** qbank_practice.rs:960-1011: verdict writes roll back to a savepoint on failure. */
export function applyPracticeVerdict(host: PracticeServiceHost, tx: import('../../../platform/storage/api.ts').TransactionScope,
  original: Question, submissionId: string | null, correct: boolean): {
    outcome: { masteryState: unknown | null; needsReviewPlan: boolean; shouldAdvanceReviewPlan: boolean } | null;
    sourceAvailable: boolean;
  } {
  return tx.savepoint(sp => {
    const live = practiceSource(host.questions.getQuestion(sp, original.id), original);
    if (live === null || submissionId === null) return { outcome: null, sourceAvailable: false };
    const submission = host.questions.getSubmissionById(sp, submissionId);
    if (submission === null || submission.question_id !== original.id) return { outcome: null, sourceAvailable: false };
    return {
      outcome: applyVerdictForPractice(host, sp, original, submission, correct, 'ai'),
      sourceAvailable: true,
    };
  });
}

function applyVerdictForPractice(host: PracticeServiceHost, tx: SqlExecutor, question: Question,
  submission: import('../api.ts').AnswerSubmission, correct: boolean, method: string): {
    masteryState: unknown | null; needsReviewPlan: boolean; shouldAdvanceReviewPlan: boolean;
  } {
  const outcome = host.questions.applySubmissionVerdict(tx, question.id, submission.id,
    correct, method, repo.attemptTimestamp());
  if (!outcome.changed) return {
    masteryState: host.mastery()?.getQbankSubmissionStateWithConn?.(tx, submission.id) ?? null,
    needsReviewPlan: false, shouldAdvanceReviewPlan: false,
  };
  const mastery = requireMastery(host);
  // Older submission JSON omitted tags. In practice the attempt also owns a frozen question.
  const tags = submissionMasteryTags(host.questions, tx, submission.id, question);
  const masteryState = submission.is_correct === null
    ? mastery.recordQbankAnswerWithConn(tx, submission.id, question.id, tags, correct)
    : mastery.recordQbankVerdictCorrectionWithConn(tx, submission.id, question.id, tags, correct);
  // Corrections still count toward mastery. Only the latest live answer can
  // advance or lapse the plan, even when submission times tie.
  const updatePlan = host.reviewPlan !== undefined
    && host.questions.getSubmissions(tx, question.id, 1)[0]?.id === submission.id;
  return { masteryState, needsReviewPlan: updatePlan && !correct, shouldAdvanceReviewPlan: updatePlan && correct };
}

function syncManual(host: PracticeServiceHost, state: unknown | null): void {
  if (state === null) return;
  const mastery = host.mastery();
  if (mastery === undefined) return;
  try {
    mastery.syncLearnerProfile(state);
  } catch (error) {
    host.log?.warn(`[qbank] practice mastery sync failed: ${errorText(error)}`);
  }
}

export function retryPracticeGrading(host: PracticeServiceHost, id: string, questionId: string): PracticeAttempt {
  return withDatabase(() => host.db.transaction(tx => {
    const attempt = loadAttemptOrThrow(tx, id);
    if (attempt.origin_device_id !== host.deviceId) validation('请在发起练习的设备上重试 AI 批改');
    const target = attempt.results.find(item => item.question_id === questionId);
    if (target === undefined) notFound('Result not found');
    if (target.status !== 'failed' && target.status !== 'needs_review') validation('Only failed grading can be retried');
    target.status = 'pending';
    target.error = null;
    repo.queueJob(tx, id, questionId, repo.attemptTimestamp());
    refreshStatus(attempt);
    if (repo.persistAttempt(tx, attempt, repo.attemptTimestamp()) === 0) notFound('Practice attempt not found');
    return attempt;
  }));
}

export function resumeDeadlineDrafts(host: PracticeServiceHost): PracticeDraft[] {
  return withDatabase(() => repo.draftDeadlineDocuments(host.db));
}
