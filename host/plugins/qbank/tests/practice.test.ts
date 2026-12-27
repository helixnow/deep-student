import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import { createMigratedStorage } from './support/storage.ts';
import { parseRfc3339 } from '../../../platform/time/index.ts';
import { createPaths } from '../../../platform/paths/index.ts';
import qbank from '../index.ts';
import vfsRepos from '../../vfs-repos/index.ts';
// boundary-allow cross-plugin-impl: exercise scheduling through the published reviewPlan service
import review from '../../review/index.ts';
import * as practiceService from '../src/practice-service.ts';
import { runGradingQueue } from '../src/practice-grading-queue.ts';
import { loadAttempt, loadDraft, persistAttempt } from '../repository/practice.ts';
// boundary-allow cross-plugin-impl: 测试用 L11 真实 QuestionRepo 注入 qbank 的写入端口
import { QuestionRepo } from '../../vfs-repos/repository/questions.ts';
import type { VfsReposService } from '../../vfs-repos/api.ts';
import type {
  CreatePracticeRequest, CreateQuestionParams, GeneratedPaper, PracticeAttempt, PracticeDraft,
  PracticeSummary, Question, SavePracticeRequest, SubmitAnswerResult,
} from '../api.ts';

const NOW = '2026-01-01T00:00:00+00:00';
const questionRepo = new QuestionRepo();

/** 让自动批改队列停在等待补全的状态，避免状态机用例与批改时序竞争。 */
function pendingGradingLlm() {
  return {
    gradePracticeSnapshot: () => new Promise<never>(() => undefined),
    getModelAssignments: async () => ({ qbank_ai_grading_model_config_id: null }),
    getModel2Config: async () => ({
      id: 'cfg-test', model: 'test-model', apiKey: 'test-key',
      isMultimodal: false, maxOutputTokens: 1024, maxTokensLimit: null,
      baseUrl: 'https://api.openai.com/v1', name: 'test', vendorId: null, providerType: null,
      providerScope: null, authMode: null, apiProtocol: null, supportsOpenaiResponses: null,
      isReasoning: false, isEmbedding: false, isReranker: false, isImageGeneration: false,
      enabled: true, modelAdapter: '', supportsTools: false, geminiApiVersion: '',
      isBuiltin: false, isReadOnly: false, reasoningEffort: null, reasoningMode: null,
      thinkingEnabled: false, thinkingBudget: null, includeThoughts: false, minP: null,
      topK: null, enableThinking: null, supportsReasoning: false, headers: null,
      topPOverride: null, frequencyPenaltyOverride: null, presencePenaltyOverride: null,
      repetitionPenalty: null, reasoningSplit: false, temperature: 0.7,
    }),
    decryptApiKey: async (key: string) => key,
    consumePendingCancel: async () => false,
    subscribeCancelStream: async () => new AbortController().signal,
    clearCancelStream: async () => undefined,
  };
}

async function fixture(withReview = false) {
  const { storage, base } = await createMigratedStorage('qbank-practice-');
  const host = await createTestHost({
    plugins: withReview ? [review, vfsRepos, qbank] : [qbank, vfsRepos],
    provide: {
      storage,
      paths: createPaths({ dataDir: base, platform: process.platform === 'win32' ? 'win32' : process.platform === 'linux' ? 'linux' : 'darwin',
        env: { ...process.env, DEVICE_ID: 'qbank-test-device' } }),
      // 本文件只测提交/重试状态机；批改队列由 practice-grading-queue.test.ts 覆盖。
      llm: pendingGradingLlm(),
      llmStreaming: { singleShotCompletion: () => new Promise<never>(() => undefined) },
      ...(!withReview && { mastery: {
        recordQbankAnswerWithConn: () => ({}),
        recordQbankVerdictCorrectionWithConn: () => ({}),
        syncLearnerProfile: () => undefined,
      } }),
    },
  });
  const db = storage.database('vfs');
  db.run(`INSERT INTO exam_sheets (id, exam_name, status, temp_id, metadata_json, preview_json, created_at, updated_at)
    VALUES ('exam_1', '题目集一', 'completed', 't1', '{}', '{}', ?1, ?1)`, [NOW]);
  return {
    host, db, storage,
    async dispose() {
      await host.dispose();
      storage.dispose();
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
}

function params(content = '1+1=?', overrides: Partial<CreateQuestionParams> = {}): CreateQuestionParams {
  return {
    exam_id: 'exam_1', content, answer: 'A',
    options: [{ key: 'A', content: '2' }, { key: 'B', content: '3' }],
    question_type: 'single_choice', difficulty: 'easy', tags: ['算术'], source_type: 'manual',
    ...overrides,
  };
}

async function createPractice(host: Awaited<ReturnType<typeof fixture>>['host'], questionIds: string[],
  overrides: Partial<CreatePracticeRequest> = {}): Promise<PracticeDraft> {
  return host.invoke('qbank_create_practice', {
    request: {
      id: 'practice_1', scope_id: 'exam_1', title: '练习一', mode: 'sequential',
      question_ids: questionIds, ...overrides,
    },
  }) as Promise<PracticeDraft>;
}

describe('qbank_practice.rs', () => {
  it('rejects stale inline answers after a source edit or another window advancing the clock', async () => {
    const f = await fixture();
    try {
      const create = (label: string) => f.host.invoke<Question>('qbank_create_question', { params: params(label) });
      const [first, second, third] = [await create('first'), await create('second'), await create('third')];
      const round = { id: 'clock', scope_id: first.exam_id, title: 'Practice', question_ids: [first.id, second.id, third.id] };
      const submit = (q: Question, revision: number, elapsed_seconds: number) =>
        f.host.invoke<SubmitAnswerResult>('qbank_submit_answer', { request: {
          question_id: q.id, user_answer: 'A',
          immediate_practice: { ...round, revision, elapsed_seconds, expected_updated_at: q.updated_at },
        } });
      await submit(first, 0, 10);
      await submit(second, 1, 95);
      await expect(submit(second, 1, 13)).rejects.toThrow();
      await expect(submit(third, 2, 15)).rejects.toThrow();
      const changed = await f.host.invoke<Question>('qbank_update_question', {
        request: { question_id: third.id, params: { content: 'changed', answer: 'B' } },
      });
      await expect(submit(third, 2, 99)).rejects.toThrow();
      expect(await f.host.invoke('qbank_get_practice', { id: round.id, submitted: false }))
        .toMatchObject({ revision: 2, elapsed_seconds: 95, current_index: 2 });
      expect(f.db.pluck('SELECT COUNT(*) FROM answer_submissions')).toBe(2);
      expect(await f.host.invoke('qbank_get_question', { questionId: third.id })).toMatchObject({ attempt_count: 0 });
      expect((await submit(changed, 2, 101)).is_correct).toBe(false);
      expect(loadAttempt(f.db, round.id)?.elapsed_seconds).toBe(101);
    } finally { await f.dispose(); }
  });

  it('shows partial credit for the exact drill submission until a newer answer supersedes it', async () => {
    const f = await fixture();
    try {
      const q = await f.host.invoke<Question>('qbank_create_question', { params: params() });
      const round = { id: 'partial', scope_id: q.exam_id, title: 'Practice', question_ids: [q.id], revision: 0, elapsed_seconds: 11 };
      await f.host.invoke('qbank_submit_answer', { request: { question_id: q.id, user_answer: 'B', immediate_practice: round } });
      await f.host.invoke('qbank_grade_practice_manually', { id: round.id, questionId: q.id, correct: false, score: 55 });
      expect(await f.host.invoke('qbank_get_question', { questionId: q.id })).toMatchObject({ last_practice_status: 'partial' });
      expect(await f.host.invoke('qbank_list_questions', { request: { exam_id: q.exam_id } }))
        .toMatchObject({ questions: [{ last_practice_status: 'partial' }] });
      await f.host.invoke('qbank_submit_answer', { request: { question_id: q.id, user_answer: 'B' } });
      expect(await f.host.invoke('qbank_get_question', { questionId: q.id })).not.toHaveProperty('last_practice_status');
    } finally { await f.dispose(); }
  });

  it('archives the one-question selection once, including elapsed time and subsequent corrections', async () => {
    const f = await fixture(true);
    try {
      const q = await f.host.invoke<Question>('qbank_create_question', { params: params() });
      await f.host.invoke('qbank_create_question', { params: params('other tag', { tags: ['other'] }) });
      const round = { id: 'single', scope_id: q.exam_id, title: 'Arithmetic',
        question_ids: [q.id], revision: 0, elapsed_seconds: 64 };
      const submit = () => f.host.invoke<SubmitAnswerResult>('qbank_submit_answer', {
        request: { question_id: q.id, user_answer: 'B', immediate_practice: round },
      });
      const [one, replay] = await Promise.all([submit(), submit()]);
      expect(replay.submission_id).toBe(one.submission_id);
      const reopen = () => f.host.invoke<PracticeAttempt>('qbank_get_practice', { id: round.id, submitted: true });
      expect(await reopen()).toMatchObject({
        elapsed_seconds: 64, answers: { [q.id]: 'B' },
        results: [{ status: 'incorrect', submission_id: one.submission_id }],
      });
      await f.host.invoke('qbank_submit_answer', { request: {
        question_id: q.id, user_answer: 'B', regrade_submission_id: one.submission_id, is_correct_override: true,
      } });
      expect((await reopen()).results[0]?.status).toBe('correct');
      expect(await f.host.invoke('qbank_list_practices', { scopeId: q.exam_id, submitted: true }))
        .toMatchObject([{ mode: 'immediate', question_count: 1, correct_count: 1, elapsed_seconds: 64 }]);
      expect(f.db.pluck('SELECT COUNT(*) FROM qbank_practice_drafts')).toBe(0);
      expect(f.db.pluck('SELECT COUNT(*) FROM qbank_practice_attempts')).toBe(1);
      expect(f.db.pluck('SELECT COUNT(*) FROM answer_submissions')).toBe(1);
      expect(await f.host.invoke('qbank_get_question', { questionId: q.id }))
        .toMatchObject({ attempt_count: 1, correct_count: 1 });
    } finally { await f.dispose(); }
  });

  it('allows grading a saved subjective answer without submitting it or queuing an inline grade twice', async () => {
    const f = await fixture();
    try {
      const q = await f.host.invoke<Question>('qbank_create_question', {
        params: params('Show your work', { question_type: 'essay', options: [] }),
      });
      const round = { id: 'written', scope_id: q.exam_id, title: 'Essay',
        question_ids: [q.id], revision: 0, elapsed_seconds: 8 };
      const saved = await f.host.invoke<SubmitAnswerResult>('qbank_submit_answer', {
        request: { question_id: q.id, user_answer: 'My answer', immediate_practice: round },
      });
      expect(saved.needs_manual_grading).toBe(true);
      expect(loadAttempt(f.db, round.id)).toMatchObject({
        status: 'needs_review', results: [{ status: 'needs_review', score: null, submission_id: saved.submission_id }],
      });
      expect(f.db.pluck('SELECT COUNT(*) FROM qbank_practice_jobs')).toBe(0);
      await f.host.invoke('qbank_grade_practice_manually', { id: round.id, questionId: q.id, correct: true });
      expect(loadAttempt(f.db, round.id)).toMatchObject({ status: 'completed', results: [{ status: 'correct' }] });
      expect(f.db.pluck('SELECT COUNT(*) FROM answer_submissions')).toBe(1);
    } finally { await f.dispose(); }
  });

  it('resumes a partial drill, keeps only the latest answer per question and rejects stale or batch writes', async () => {
    const f = await fixture();
    try {
      const create = (label: string) => f.host.invoke<Question>('qbank_create_question', { params: params(label) });
      const [q1, q2, other] = [await create('first'), await create('second'), await create('other')];
      const round = { id: 'drill1', scope_id: q1.exam_id, title: 'Arithmetic', question_ids: [q1.id, q2.id] };
      const submit = (question: Question, answer: string, revision: number) =>
        f.host.invoke<SubmitAnswerResult>('qbank_submit_answer', { request: {
          question_id: question.id, user_answer: answer, immediate_practice: { ...round, revision, elapsed_seconds: 10 + revision },
        } });
      await expect(submit(other, 'B', 0)).rejects.toThrow();
      expect(f.db.pluck('SELECT COUNT(*) FROM qbank_practice_drafts')).toBe(0);
      await submit(q2, 'B', 0);
      const partial = await f.host.invoke<PracticeDraft>('qbank_get_practice', { id: round.id, submitted: false });
      expect(partial).toMatchObject({ revision: 1, current_index: 0, elapsed_seconds: 10, answers: { [q2.id]: 'B' },
        immediate_results: [{ question_id: q2.id, is_correct: false }] });
      await expect(f.host.invoke('qbank_submit_practice', { id: round.id, revision: 1 })).rejects.toThrow();
      await expect(submit(q2, 'A', 0)).rejects.toThrow();
      const retried = await submit(q2, 'A', partial.revision);
      await expect(submit(q1, 'A', 1)).rejects.toThrow();
      await submit(q1, 'A', 2);
      const attempt = await f.host.invoke<PracticeAttempt>('qbank_get_practice', { id: round.id, submitted: true });
      expect(attempt).toMatchObject({ status: 'completed', elapsed_seconds: 12, answers: { [q1.id]: 'A', [q2.id]: 'A' },
        results: [{ question_id: q1.id, is_correct: true }, { submission_id: retried.submission_id, is_correct: true }] });
      expect(f.db.pluck('SELECT COUNT(*) FROM qbank_practice_drafts')).toBe(0);
      expect(f.db.pluck('SELECT COUNT(*) FROM answer_submissions')).toBe(3);
      expect(f.db.pluck('SELECT COUNT(*) FROM qbank_practice_jobs')).toBe(0);
    } finally { await f.dispose(); }
  });

  it('finishes a drill after another window deletes the next question, keeping the original order and submissions', async () => {
    const f = await fixture();
    try {
      const create = (label: string) => f.host.invoke<Question>('qbank_create_question', { params: params(label) });
      const [first, second, third] = [await create('first'), await create('second'), await create('third')];
      const round = { id: 'removed', scope_id: first.exam_id, title: 'Practice', question_ids: [first.id, second.id, third.id] };
      const submit = (question: Question, revision: number) =>
        f.host.invoke<SubmitAnswerResult>('qbank_submit_answer', { request: {
          question_id: question.id, user_answer: 'A', immediate_practice: { ...round, revision, elapsed_seconds: 10 + revision },
        } });
      const one = await submit(first, 0);
      await f.host.invoke('qbank_delete_question', { questionId: second.id });
      expect(await f.host.invoke('qbank_get_practice', { id: round.id, submitted: false })).toMatchObject({
        revision: 1, current_index: 1, questions: [{ id: first.id }, { id: third.id }],
      });
      const three = await submit(third, 1);
      expect(three.updated_stats.total_count).toBe(2);
      expect(loadAttempt(f.db, round.id)).toMatchObject({
        status: 'completed', elapsed_seconds: 11, questions: [{ id: first.id }, { id: third.id }],
        answers: { [first.id]: 'A', [third.id]: 'A' },
        results: [{ submission_id: one.submission_id }, { submission_id: three.submission_id }],
      });
      expect(f.db.pluck('SELECT COUNT(*) FROM qbank_practice_drafts')).toBe(0);
      expect(f.db.pluck('SELECT COUNT(*) FROM answer_submissions')).toBe(2);
    } finally { await f.dispose(); }
  });

  it('keeps deleted answered snapshots and only archives a drill explicitly when no live unanswered question remains', async () => {
    const f = await fixture();
    try {
      const create = (label: string) => f.host.invoke<Question>('qbank_create_question', { params: params(label) });
      const [first, second, third] = [await create('first'), await create('second'), await create('third')];
      const ids = [first.id, second.id, third.id];
      const paper = await createPractice(f.host, ids);
      const round = { id: 'deleted-last', scope_id: first.exam_id, title: 'Practice' };
      const submit = (question: Question, revision: number, question_ids: string[]) =>
        f.host.invoke<SubmitAnswerResult>('qbank_submit_answer', { request: {
          question_id: question.id, user_answer: 'B',
          immediate_practice: { ...round, revision, question_ids, elapsed_seconds: 10 + revision },
        } });
      const finish = (revision: number) => f.host.invoke<PracticeAttempt>('qbank_submit_practice', { id: round.id, revision });
      const one = await submit(first, 0, ids);
      await f.host.invoke('qbank_delete_question', { questionId: first.id });
      const three = await submit(third, 1, [third.id]);
      expect(loadDraft(f.db, round.id)?.questions.map(q => q.id)).toEqual(ids);
      await expect(finish(2)).rejects.toThrow();
      const get = () => f.host.invoke<PracticeDraft>('qbank_get_practice', { id: round.id, submitted: false });
      expect(await get()).toMatchObject({
        revision: 2, current_index: 1, questions: [{ id: first.id }, { id: second.id }, { id: third.id }],
        immediate_results: [{ submission_id: one.submission_id, source_available: false }, { submission_id: three.submission_id }],
      });
      await f.host.invoke('qbank_delete_question', { questionId: second.id });
      expect((await get()).questions.map(q => q.id)).toEqual([first.id, third.id]);
      await expect(finish(1)).rejects.toThrow();
      expect(loadAttempt(f.db, round.id)).toBeNull();
      expect(loadDraft(f.db, round.id)?.questions.map(q => q.id)).toEqual(ids);
      const attempt = await finish(2);
      expect(attempt).toMatchObject({
        status: 'completed', elapsed_seconds: 11, questions: [{ id: first.id, content: 'first' }, { id: third.id }],
        answers: { [first.id]: 'B', [third.id]: 'B' },
        results: [{ submission_id: one.submission_id, source_available: false }, { submission_id: three.submission_id }],
      });
      expect(await finish(2)).toEqual(attempt);
      expect(f.db.pluck('SELECT COUNT(*) FROM answer_submissions')).toBe(2);
      expect(f.db.pluck('SELECT COUNT(*) FROM qbank_practice_jobs')).toBe(0);
      expect(await f.host.invoke('qbank_get_practice', { id: paper.id, submitted: false })).toEqual(paper);
    } finally { await f.dispose(); }
  });

  it('leaves skipped plans untouched, adds missing ones and lapses only the actual wrong answer once', async () => {
    const f = await fixture(true);
    try {
      const create = (label: string) => f.host.invoke<Question>('qbank_create_question', { params: params(label) });
      const skipped = [await create('paused'), await create('graduated'), await create('future')];
      const missing = await create('no plan');
      const wrong = await create('incorrect');
      for (const [index, question] of [...skipped, wrong].entries()) {
        await f.host.invoke('review_plan_create', { questionId: question.id, examId: question.exam_id });
        f.db.run('UPDATE review_plans SET status = ?1, next_review_date = ?2 WHERE question_id = ?3',
          [['suspended', 'graduated', 'reviewing', 'reviewing'][index]!, '2099-01-01', question.id]);
      }
      const plan = (question: Question) => f.db.get('SELECT * FROM review_plans WHERE question_id = ?1', [question.id]);
      const original = skipped.map(plan);
      const draft = await createPractice(f.host, [...skipped, missing, wrong].map(q => q.id));
      const saved = await f.host.invoke<PracticeDraft>('qbank_save_practice', {
        request: { id: draft.id, revision: draft.revision, answers: { [wrong.id]: 'B' },
          marked_ids: [], current_index: 0, elapsed_seconds: 10 },
      });
      const submit = () => f.host.invoke<PracticeAttempt>('qbank_submit_practice',
        { id: saved.id, revision: saved.revision });
      const attempt = await submit();
      expect(attempt.results.map(r => r.status)).toEqual([
        'unanswered', 'unanswered', 'unanswered', 'unanswered', 'incorrect',
      ]);
      expect(skipped.map(plan)).toEqual(original);
      expect(plan(missing)).toMatchObject({ status: 'new', total_reviews: 0, consecutive_failures: 0 });
      expect(plan(wrong)).toMatchObject({ status: 'learning', total_reviews: 1, consecutive_failures: 1 });
      expect(await submit()).toEqual(attempt);
      expect(skipped.map(plan)).toEqual(original);
      expect(f.db.pluck<number>('SELECT COUNT(*) FROM review_plans')).toBe(5);
      expect(f.db.pluck<number>('SELECT COUNT(*) FROM review_history')).toBe(1);
      expect(f.db.pluck<number>('SELECT COUNT(*) FROM answer_submissions')).toBe(1);
    } finally { await f.dispose(); }
  });

  it('replays only selected questions from a submitted snapshot without changing the original attempt', async () => {
    const f = await fixture();
    try {
      const answered = await f.host.invoke<Question>('qbank_create_question', { params: params('answered') });
      const skipped = await f.host.invoke<Question>('qbank_create_question', { params: params('skipped') });
      const ids = [answered.id, skipped.id];
      const draft = await createPractice(f.host, ids);
      const saved = await f.host.invoke<PracticeDraft>('qbank_save_practice', {
        request: { id: draft.id, revision: draft.revision, answers: { [answered.id]: 'A' },
          marked_ids: [], current_index: 0, elapsed_seconds: 4 },
      });
      const submitted = await f.host.invoke<PracticeAttempt>('qbank_submit_practice',
        { id: draft.id, revision: saved.revision });
      await f.host.invoke('qbank_update_question', {
        request: { question_id: skipped.id, params: { answer: 'B' }, record_history: false },
      });
      const again = await createPractice(f.host, [skipped.id], {
        id: 'retry_skipped', attempt_id: submitted.id, mode: 'group',
      });
      expect(again.questions).toEqual([submitted.questions[1]]);
      expect(again.questions[0]!.answer).toBe('A');
      expect(again.answers).toEqual({});
      expect((await createPractice(f.host, [], { id: 'retry_all', attempt_id: submitted.id })).questions)
        .toEqual(submitted.questions);
      await expect(createPractice(f.host, [skipped.id, 'other'], { id: 'bad_subset', attempt_id: submitted.id }))
        .rejects.toMatchObject({ message: 'Question not found in practice attempt' });
      expect(await f.host.invoke('qbank_get_practice', { id: draft.id, submitted: true })).toEqual(submitted);
      expect(f.db.pluck<number>('SELECT COUNT(*) FROM answer_submissions')).toBe(1);
    } finally { await f.dispose(); }
  });

  it('keeps the old snapshot on resume but starts new practice with the edited answer and image', async () => {
    const f = await fixture();
    try {
      const question = await f.host.invoke<Question>('qbank_create_question', { params: params() });
      const old = await createPractice(f.host, [question.id]);
      const image = { id: 'img_b', name: 'B.png', mime: 'image/png', hash: 'hash-b', role: 'answer' };
      await f.host.invoke('qbank_update_question', {
        request: { question_id: question.id, params: { answer: 'B', images: [image] }, record_history: false },
      });
      const fresh = await createPractice(f.host, [question.id], { id: 'after_edit' });
      expect(fresh.questions[0]).toMatchObject({ answer: 'B', images: [image] });
      expect(await createPractice(f.host, [question.id], { id: 'same_edit' })).toEqual(fresh);
      expect(await f.host.invoke('qbank_get_practice', { id: old.id, submitted: false })).toEqual(old);
      await f.host.invoke('qbank_save_practice', {
        request: { id: fresh.id, revision: 1, answers: { [question.id]: 'B' },
          marked_ids: [], current_index: 0, elapsed_seconds: 2 },
      });
      const attempt = await f.host.invoke<PracticeAttempt>('qbank_submit_practice', { id: fresh.id, revision: 2 });
      expect(attempt.results[0]).toMatchObject({ status: 'correct', source_available: true });
    } finally { await f.dispose(); }
  });

  it('uses the original practice tags to correct a verdict after the bank was retagged', async () => {
    const f = await fixture();
    try {
      const question = await f.host.invoke<Question>('qbank_create_question', { params: params() });
      const draft = await createPractice(f.host, [question.id]);
      await f.host.invoke('qbank_save_practice', {
        request: { id: draft.id, revision: 1, answers: { [question.id]: 'B' },
          marked_ids: [], current_index: 0, elapsed_seconds: 2 },
      });
      const attempt = await f.host.invoke<PracticeAttempt>('qbank_submit_practice', { id: draft.id, revision: 2 });
      const sid = attempt.results[0]!.submission_id!;
      const snapshot = JSON.parse(questionRepo.getSubmissionSnapshot(f.db, sid)!.question_snapshot_json!);
      await f.host.invoke('qbank_update_question', {
        request: { question_id: question.id, params: { tags: ['新分类'] }, record_history: false },
      });
      const corrections: string[][] = [];
      const host: practiceService.PracticeServiceHost = {
        db: f.db, deviceId: 'qbank-test-device', questions: questionRepo,
        mastery: () => ({
          recordQbankAnswerWithConn: () => ({}),
          recordQbankVerdictCorrectionWithConn: (_tx, _sid, _qid, tags) => corrections.push(tags),
          syncLearnerProfile: () => undefined,
        }),
      };
      practiceService.gradePracticeManually(host, draft.id, question.id, true);
      practiceService.gradePracticeManually(host, draft.id, question.id, true);
      // Pre-fix submissions did not include tags. Their attempt still has the original snapshot.
      const { tags, ...legacy } = snapshot;
      f.db.run('UPDATE answer_submissions SET question_snapshot_json=?1 WHERE id=?2', [JSON.stringify(legacy), sid]);
      practiceService.gradePracticeManually(host, draft.id, question.id, false);
      expect(corrections).toEqual([['算术'], ['算术']]);
      expect(tags).toEqual(['算术']);
    } finally { await f.dispose(); }
  });

  it('reuses one unanswered blank draft and preserves it once answered', async () => {
    const f = await fixture();
    try {
      const question = await f.host.invoke('qbank_create_question', { params: params() }) as Question;
      const draft = await createPractice(f.host, [question.id]);
      const reopened = await createPractice(f.host, [question.id], { id: 'practice_reopened' });
      expect(reopened).toEqual(draft);
      expect(f.db.pluck<number>('SELECT COUNT(*) FROM qbank_practice_drafts')).toBe(1);

      const answered = await f.host.invoke<PracticeDraft>('qbank_save_practice', {
        request: { id: draft.id, revision: draft.revision, answers: { [question.id]: 'A' },
          marked_ids: [], current_index: 0, elapsed_seconds: 0 },
      });
      const fresh = await createPractice(f.host, [question.id], { id: 'practice_fresh' });
      expect(fresh).toMatchObject({ id: 'practice_fresh', answers: {} });
      expect(f.db.pluck<number>('SELECT COUNT(*) FROM qbank_practice_drafts')).toBe(2);
      expect(await f.host.invoke('qbank_get_practice', { id: draft.id, submitted: false })).toEqual(answered);
    } finally { await f.dispose(); }
  });

  it('reuses an unanswered and unmarked untimed draft after saving elapsed time', async () => {
    const f = await fixture();
    try {
      const question = await f.host.invoke('qbank_create_question', { params: params() }) as Question;
      const draft = await createPractice(f.host, [question.id]);
      const saved = await f.host.invoke<PracticeDraft>('qbank_save_practice', {
        request: { id: draft.id, revision: draft.revision, answers: {},
          marked_ids: [], current_index: 0, elapsed_seconds: 5 },
      });

      const reopened = await createPractice(f.host, [question.id], { id: 'practice_reopened' });
      expect(reopened).toEqual(saved);
      expect(reopened).toMatchObject({ id: draft.id, elapsed_seconds: 5 });
      expect(f.db.pluck<number>('SELECT COUNT(*) FROM qbank_practice_drafts')).toBe(1);
    } finally { await f.dispose(); }
  });

  it('opens the requested question even if a blank draft exists at a different position', async () => {
    const f = await fixture();
    try {
      const first = await f.host.invoke<Question>('qbank_create_question', { params: params() });
      const second = await f.host.invoke<Question>('qbank_create_question', { params: params('2+2=?') });
      const ids = [first.id, second.id];
      const initial = await createPractice(f.host, ids);
      const next = await createPractice(f.host, ids, { id: 'from_list', start_question_id: second.id });
      expect(next).toMatchObject({ id: 'from_list', current_index: 1 });
      expect(next.questions[next.current_index]?.id).toBe(second.id);
      expect(await f.host.invoke('qbank_get_practice', { id: next.id, submitted: false })).toEqual(next);
      expect(await createPractice(f.host, ids, { id: 'from_first', start_question_id: first.id }))
        .toEqual(initial);
      expect(await f.host.invoke('qbank_get_practice', { id: initial.id, submitted: false })).toEqual(initial);
      const reversed = await createPractice(f.host, [second.id, first.id], { id: 'reversed' });
      expect(reversed.questions.map(question => question.id)).toEqual([second.id, first.id]);
    } finally { await f.dispose(); }
  });

  it('uses edited answers in a new mistake round while preserving the original blank snapshot', async () => {
    const f = await fixture();
    try {
      const question = await f.host.invoke<Question>('qbank_create_question', { params: params() });
      const mode = { mode: 'mistake_redo', scope_id: '__mistake_redo__' };
      const old = await createPractice(f.host, [question.id], mode);
      await f.host.invoke('qbank_update_question', {
        request: { question_id: question.id, params: { answer: 'B' }, record_history: false },
      });
      const fresh = await createPractice(f.host, [question.id], { ...mode, id: 'new_round' });
      expect(fresh.questions[0]?.answer).toBe('B');
      expect(await f.host.invoke('qbank_get_practice', { id: old.id, submitted: false })).toEqual(old);
      const saved = await f.host.invoke<PracticeDraft>('qbank_save_practice', {
        request: { id: fresh.id, revision: fresh.revision, answers: { [question.id]: 'B' },
          marked_ids: [], current_index: 0, elapsed_seconds: 1 },
      });
      const submitted = await f.host.invoke<PracticeAttempt>('qbank_submit_practice', {
        id: saved.id, revision: saved.revision,
      });
      expect(submitted.results[0]).toMatchObject({ status: 'correct', source_available: true });
      expect(f.db.get('SELECT user_answer, attempt_count, correct_count FROM questions WHERE id=?1',
        [question.id])).toMatchObject({ user_answer: 'B', attempt_count: 1, correct_count: 1 });
    } finally { await f.dispose(); }
  });

  it('creates separate drafts for a changed question order, marked questions or a timer', async () => {
    const f = await fixture();
    try {
      const first = await f.host.invoke('qbank_create_question', { params: params() }) as Question;
      const second = await f.host.invoke('qbank_create_question', { params: params('2+2=?') }) as Question;
      const ids = [first.id, second.id];
      const draft = await createPractice(f.host, ids);
      const reordered = await createPractice(f.host, [second.id, first.id], { id: 'practice_reordered' });
      expect(reordered.id).toBe('practice_reordered');
      await f.host.invoke('qbank_save_practice', {
        request: { id: draft.id, revision: draft.revision, answers: {},
          marked_ids: [first.id], current_index: 0, elapsed_seconds: 0 },
      });
      const timed = await createPractice(f.host, ids, { id: 'practice_timed', duration_seconds: 60 });
      expect(timed).toMatchObject({ id: 'practice_timed', duration_seconds: 60, deadline: expect.any(String) });
      const blank = await createPractice(f.host, ids, { id: 'practice_blank' });
      expect(blank.id).toBe('practice_blank');
      expect(f.db.pluck<number>('SELECT COUNT(*) FROM qbank_practice_drafts')).toBe(4);
    } finally { await f.dispose(); }
  });

  it('drafts_do_not_grade_or_create_learning_signals_and_submit_is_idempotent', async () => {
    const f = await fixture();
    try {
      const question = await f.host.invoke('qbank_create_question', { params: params() }) as Question;
      const draft = await createPractice(f.host, [question.id]);
      expect(draft).toMatchObject({
        id: 'practice_1', scope_id: 'exam_1', title: '练习一', mode: 'sequential',
        revision: 1, answers: {}, marked_ids: [], current_index: 0, elapsed_seconds: 0,
        duration_seconds: null, deadline: null,
      });
      expect(draft.questions.map(item => item.id)).toEqual([question.id]);
      const resumed = await f.host.invoke<PracticeDraft>('qbank_get_practice', { id: draft.id, submitted: false });
      expect(resumed.id).toBe(draft.id);
      expect(await createPractice(f.host, [question.id], { id: resumed.id })).toEqual(resumed);

      const saved = await f.host.invoke('qbank_save_practice', {
        request: { id: resumed.id, revision: resumed.revision, answers: { [question.id]: 'A' },
          marked_ids: [question.id], current_index: 0, elapsed_seconds: 5 },
      }) as PracticeDraft;
      expect(saved).toMatchObject({ revision: 2, elapsed_seconds: 5, marked_ids: [question.id] });
      expect(saved.answers).toEqual({ [question.id]: 'A' });
      expect(await f.host.invoke('qbank_list_practices', { scopeId: 'exam_1', submitted: false }))
        .toEqual([expect.objectContaining({ id: resumed.id, answered_count: 1 })]);
      expect(f.db.pluck<number>('SELECT COUNT(*) FROM answer_submissions')).toBe(0);
      expect((await f.host.invoke('qbank_get_question', { questionId: question.id }) as Question).attempt_count).toBe(0);

      const submitted = await f.host.invoke('qbank_submit_practice', { id: 'practice_1', revision: 2 }) as PracticeAttempt;
      expect(submitted.status).toBe('completed');
      expect(f.host.eventsNamed('qbank://changed')).toContainEqual({ exam_id: 'exam_1', reason: 'practice_submitted' });
      expect(await f.host.invoke('qbank_list_practices', { scopeId: 'exam_1', submitted: false })).toEqual([]);
      expect(await f.host.invoke('qbank_get_stats', { examId: 'exam_1' })).toMatchObject({ total_attempts: 1, total_correct: 1, in_progress_count: 1 });
      expect(submitted.results).toEqual([expect.objectContaining({
        question_id: question.id, status: 'correct', is_correct: true, score: 100, source_available: true,
      })]);
      expect(submitted.origin_device_id).toBe('qbank-test-device');
      expect(f.db.pluck<number>('SELECT COUNT(*) FROM answer_submissions')).toBe(1);
      expect(f.db.pluck<number>('SELECT COUNT(*) FROM qbank_practice_drafts WHERE id = ?1', ['practice_1'])).toBe(0);

      const replay = await f.host.invoke('qbank_submit_practice', { id: 'practice_1', revision: 2 }) as PracticeAttempt;
      expect(replay).toEqual(submitted);
      expect(f.db.pluck<number>('SELECT COUNT(*) FROM answer_submissions')).toBe(1);

      const summaries = await f.host.invoke('qbank_list_practices', {
        scopeId: 'exam_1', submitted: true, offset: null,
      }) as PracticeSummary[];
      expect(summaries).toEqual([expect.objectContaining({
        id: 'practice_1', question_count: 1, answered_count: 1, correct_count: 1,
        pending_count: 0, status: 'completed',
      })]);
      expect(await f.host.invoke('qbank_get_practice', { id: 'practice_1', submitted: true })).toEqual(submitted);
      await expect(f.host.invoke('qbank_get_practice', { id: 'practice_1', submitted: false }))
        .rejects.toMatchObject({ error_type: 'NotFound', message: 'Practice draft not found' });
      const second = await createPractice(f.host, [question.id], { id: 'practice_2' });
      const answered = await f.host.invoke<PracticeDraft>('qbank_save_practice', {
        request: { id: second.id, revision: second.revision, answers: { [question.id]: 'A' },
          marked_ids: [], current_index: 0, elapsed_seconds: 2 },
      });
      await f.host.invoke('qbank_submit_practice', { id: second.id, revision: answered.revision });
      expect(await f.host.invoke('qbank_get_stats', { examId: 'exam_1' })).toMatchObject({
        total_attempts: 2, total_correct: 2, mastered_count: 1,
      });
      await f.host.invoke('qbank_delete_practice', { id: 'practice_1', submitted: true });
      await expect(f.host.invoke('qbank_get_practice', { id: 'practice_1', submitted: true }))
        .rejects.toMatchObject({ error_type: 'NotFound', message: 'Practice attempt not found' });
    } finally { await f.dispose(); }
  });

  it('stale_save_and_submit_cannot_overwrite_newer_answers', async () => {
    const f = await fixture();
    try {
      const question = await f.host.invoke('qbank_create_question', { params: params() }) as Question;
      await createPractice(f.host, [question.id]);
      const saved = await f.host.invoke('qbank_save_practice', {
        request: { id: 'practice_1', revision: 1, answers: { [question.id]: 'A' },
          marked_ids: [], current_index: 0, elapsed_seconds: 1 },
      }) as PracticeDraft;
      expect(saved.revision).toBe(2);

      await expect(f.host.invoke('qbank_save_practice', {
        request: { id: 'practice_1', revision: 1, answers: { [question.id]: 'B' },
          marked_ids: [], current_index: 0, elapsed_seconds: 2 },
      })).rejects.toMatchObject({
        error_type: 'Validation', message: 'Practice changed in another window; reload before saving',
      });
      await expect(f.host.invoke('qbank_submit_practice', { id: 'practice_1', revision: 1 }))
        .rejects.toMatchObject({
          error_type: 'Validation', message: 'Practice changed before submission; reload before submitting',
        });

      const latest = await f.host.invoke('qbank_save_practice', {
        request: { id: 'practice_1', revision: 2, answers: { [question.id]: 'B' },
          marked_ids: [], current_index: 0, elapsed_seconds: 3 },
      }) as PracticeDraft;
      expect(latest.revision).toBe(3);
      const submitted = await f.host.invoke('qbank_submit_practice', { id: 'practice_1', revision: 3 }) as PracticeAttempt;
      expect(submitted.results[0]).toMatchObject({ status: 'incorrect', is_correct: false });
      expect(submitted.answers).toEqual({ [question.id]: 'B' });
    } finally { await f.dispose(); }
  });

  it('keeps one paper on the submission day even when writing its answers crosses local midnight', async () => {
    const f = await fixture(true);
    const questions = f.host.ctx.vfsRepo.questions;
    const insert = questions.insertSubmission.bind(questions);
    const writes = vi.spyOn(questions, 'insertSubmission');
    const midnight = new Date(2026, 0, 2).getTime();
    try {
      vi.useFakeTimers({ toFake: ['Date'], now: midnight - 30_100 });
      const first = await f.host.invoke<Question>('qbank_create_question', { params: params('first') });
      const second = await f.host.invoke<Question>('qbank_create_question', { params: params('second') });
      const draft = await createPractice(f.host, [first.id, second.id], { mode: 'mock_exam' });
      const saved = await f.host.invoke<PracticeDraft>('qbank_save_practice', {
        request: { id: draft.id, revision: draft.revision, answers: { [first.id]: 'A', [second.id]: 'B' },
          marked_ids: [], current_index: 1, elapsed_seconds: 30 },
      });
      vi.setSystemTime(midnight - 100);
      writes.mockImplementationOnce((...args) => {
        const id = insert(...args);
        vi.setSystemTime(midnight + 100);
        return id;
      });
      const submit = () => f.host.invoke<PracticeAttempt>('qbank_submit_practice', { id: draft.id, revision: saved.revision });
      const attempt = await submit();
      expect(Date.now()).toBeGreaterThan(midnight);
      expect(Date.parse(attempt.submitted_at)).toBeLessThan(midnight);
      expect(await submit()).toEqual(attempt);
      expect(f.db.all('SELECT submitted_at, is_correct FROM answer_submissions ORDER BY rowid')).toEqual([
        { submitted_at: attempt.submitted_at, is_correct: 1 },
        { submitted_at: attempt.submitted_at, is_correct: 0 },
      ]);
      for (const questionId of [first.id, second.id]) {
        const live = await f.host.invoke<Question>('qbank_get_question', { questionId });
        expect(live.last_attempt_at).toBe(attempt.submitted_at);
        expect(Date.parse(live.updated_at)).toBeGreaterThanOrEqual(midnight);
      }
      expect(await f.host.invoke('qbank_list_mistakes', { request: {} })).toMatchObject({
        items: [{ id: second.id, last_attempt_at: attempt.submitted_at }],
      });
      expect(await f.host.invoke('qbank_get_learning_trend', {
        request: { exam_id: 'exam_1', start_date: '2026-01-01', end_date: '2026-01-02' },
      })).toMatchObject([{ attempt_count: 2, correct_count: 1 }, { attempt_count: 0 }]);
    } finally {
      writes.mockRestore();
      vi.useRealTimers();
      await f.dispose();
    }
  });

  it('orders a paper after a single answer in the same millisecond without retiming later answers', async () => {
    const f = await fixture();
    try {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 0, 2, 12, 0, 0, 500) });
      const question = await f.host.invoke<Question>('qbank_create_question', { params: params() });
      const single = () => f.host.invoke<SubmitAnswerResult>('qbank_submit_answer', {
        request: { question_id: question.id, user_answer: 'B' },
      });
      const earlier = await single();
      const draft = await createPractice(f.host, [question.id]);
      const saved = await f.host.invoke<PracticeDraft>('qbank_save_practice', {
        request: { id: draft.id, revision: draft.revision, answers: { [question.id]: 'A' },
          marked_ids: [], current_index: 0, elapsed_seconds: 1 },
      });
      const attempt = await f.host.invoke<PracticeAttempt>('qbank_submit_practice', { id: draft.id, revision: saved.revision });
      vi.setSystemTime(new Date(2026, 0, 3, 12));
      const later = await single();
      expect(Date.parse(later.updated_question.last_attempt_at!)).toBeGreaterThan(Date.parse(attempt.submitted_at));
      expect(await f.host.invoke('qbank_submit_practice', { id: draft.id, revision: saved.revision })).toEqual(attempt);
      expect(await f.host.invoke('qbank_get_question', { questionId: question.id }))
        .toMatchObject({ last_attempt_at: later.updated_question.last_attempt_at, user_answer: 'B' });
      const rows = questionRepo.getSubmissions(f.db, question.id, 3);
      expect(rows.map(row => row.id)).toEqual([later.submission_id, attempt.results[0]!.submission_id, earlier.submission_id]);
      expect(Date.parse(rows[0]!.submitted_at)).toBeGreaterThan(Date.parse(attempt.submitted_at));
    } finally {
      vi.useRealTimers();
      await f.dispose();
    }
  });

  it('orders a frozen paper, manual correction and deletion within one millisecond', async () => {
    const f = await fixture();
    try {
      const question = await f.host.invoke<Question>('qbank_create_question', { params: params() });
      const draft = await createPractice(f.host, [question.id]);
      const saved = await f.host.invoke<PracticeDraft>('qbank_save_practice', {
        request: { id: draft.id, revision: draft.revision, answers: { [question.id]: 'A' },
          marked_ids: [], current_index: 0, elapsed_seconds: 1 },
      });
      await f.host.invoke('qbank_update_question', {
        request: { question_id: question.id, params: { answer: 'B' }, record_history: false },
      });
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 0, 2, 15) });
      vi.spyOn(performance, 'now').mockReturnValue(Date.now() - performance.timeOrigin + 0.25);
      const submit = () => f.host.invoke<PracticeAttempt>('qbank_submit_practice', {
        id: draft.id, revision: saved.revision,
      });
      const version = () => f.db.get<{ updated_at: string; deleted_at: string | null }>(
        'SELECT updated_at, deleted_at FROM qbank_practice_attempts WHERE id = ?1', [draft.id])!;
      const paper = await submit();
      expect(paper.results[0]).toMatchObject({ score: 100, submission_id: null, source_available: false });
      expect(version().updated_at).toBe(paper.submitted_at);
      const corrected = await f.host.invoke<PracticeAttempt>('qbank_grade_practice_manually', {
        id: draft.id, questionId: question.id, correct: true, score: 89,
      });
      const revised = version().updated_at;
      expect(corrected.results[0]?.score).toBe(89);
      expect(corrected.submitted_at).toBe(paper.submitted_at);
      expect(await submit()).toEqual(corrected);
      expect(version().updated_at).toBe(revised);
      await f.host.invoke('qbank_delete_practice', { id: draft.id, submitted: true });
      const removed = version();
      expect(removed.deleted_at).toBe(removed.updated_at);
      const nanos = (stamp: string) => parseRfc3339(stamp)!.epochNanos;
      expect(nanos(revised)).toBeGreaterThan(nanos(paper.submitted_at));
      expect(nanos(removed.updated_at)).toBeGreaterThan(nanos(revised));
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
      await f.dispose();
    }
  });

  it('deadline_submission_uses_latest_saved_revision_and_replays_manual_submit', async () => {
    const f = await fixture();
    try {
      const question = await f.host.invoke('qbank_create_question', { params: params() }) as Question;
      const first = await createPractice(f.host, [question.id]);
      const second = await f.host.invoke('qbank_save_practice', {
        request: { id: first.id, revision: 1, answers: { [question.id]: 'B' },
          marked_ids: [], current_index: 0, elapsed_seconds: 1 },
      }) as PracticeDraft;
      const latest = await f.host.invoke('qbank_save_practice', {
        request: { id: first.id, revision: second.revision, answers: { [question.id]: 'A' },
          marked_ids: [], current_index: 0, elapsed_seconds: 2 },
      }) as PracticeDraft;
      const mastery = () => ({
        recordQbankAnswerWithConn: () => ({}),
        recordQbankVerdictCorrectionWithConn: () => ({}),
        syncLearnerProfile: () => undefined,
      });
      const automatic = practiceService.submitDraft({
        db: f.db, deviceId: 'qbank-test-device', questions: questionRepo, mastery,
      }, first.id, null).attempt;
      expect(automatic.answers[question.id]).toBe('A');
      expect(automatic.results[0]!.status).toBe('correct');
      const replay = await f.host.invoke('qbank_submit_practice', {
        id: first.id, revision: latest.revision,
      }) as PracticeAttempt;
      expect(replay.results[0]!.submission_id).toBe(automatic.results[0]!.submission_id);
    } finally { await f.dispose(); }
  });

  // qbank_practice.rs:509 `parse_from_rfc3339(deadline).map_err(db_error)`：坏 deadline 透传 chrono ParseError 原文（V05-04）。
  it('submit_with_corrupt_deadline_reports_chrono_parse_error_text', async () => {
    const f = await fixture();
    try {
      const question = await f.host.invoke('qbank_create_question', { params: params() }) as Question;
      await createPractice(f.host, [question.id], { mode: 'timed', duration_seconds: 600 });
      for (const [deadline, message] of [
        ['2026-01-01T00:00:00', 'premature end of input'],
        ['2026/01/01T00:00:00Z', 'input contains invalid characters'],
        ['2026-02-30T00:00:00Z', 'input is out of range'],
        ['2026-01-01T00:00:00Z ', 'trailing input'],
      ] as const) {
        f.db.run(`UPDATE qbank_practice_drafts SET document_json = json_set(document_json, '$.deadline', ?1)
          WHERE id = 'practice_1'`, [deadline]);
        await expect(f.host.invoke('qbank_submit_practice', { id: 'practice_1', revision: 1 }))
          .rejects.toEqual({ error_type: 'Database', message, details: null });
      }
      expect(f.db.pluck<number>("SELECT COUNT(*) FROM qbank_practice_drafts WHERE id = 'practice_1'")).toBe(1);
    } finally { await f.dispose(); }
  });

  it('retry_practice_grading_requires_failed_result_and_requeues_job', async () => {
    const f = await fixture();
    try {
      const essay = await f.host.invoke('qbank_create_question', {
        params: params('论述题', { question_type: 'essay', answer: null, options: null }),
      }) as Question;
      const draft = await createPractice(f.host, [essay.id]);
      await f.host.invoke('qbank_save_practice', {
        request: { id: draft.id, revision: draft.revision, answers: { [essay.id]: '回答' },
          marked_ids: [], current_index: 0, elapsed_seconds: 1 },
      });
      const attempt = await f.host.invoke('qbank_submit_practice', {
        id: draft.id, revision: 2,
      }) as PracticeAttempt;
      await expect(f.host.invoke('qbank_retry_practice_grading', {
        id: attempt.id, questionId: essay.id,
      })).rejects.toMatchObject({
        error_type: 'Validation', message: 'Only failed grading can be retried',
      });
      const failed = structuredClone(attempt);
      failed.results[0]!.status = 'failed';
      failed.results[0]!.error = 'truncated';
      failed.status = 'needs_review';
      f.db.run('UPDATE qbank_practice_attempts SET document_json = ?1 WHERE id = ?2',
        [JSON.stringify(failed), attempt.id]);
      f.db.run("UPDATE qbank_practice_jobs SET status = 'failed' WHERE attempt_id = ?1 AND question_id = ?2",
        [attempt.id, essay.id]);
      const retried = await f.host.invoke('qbank_retry_practice_grading', {
        id: attempt.id, questionId: essay.id,
      }) as PracticeAttempt;
      expect(retried.results[0]).toMatchObject({ status: 'pending', error: null });
      expect(retried.status).toBe('grading');
      expect(f.db.pluck<string>(
        'SELECT status FROM qbank_practice_jobs WHERE attempt_id = ?1 AND question_id = ?2',
        [attempt.id, essay.id])).toBe('queued');
    } finally { await f.dispose(); }
  });

  it('failed_practice_grading_retains_drafts_on_reload_without_grades_or_learning_writes', async () => {
    const f = await fixture();
    try {
      const essay = await f.host.invoke('qbank_create_question', {
        params: params('论述题', { question_type: 'essay', answer: null, options: null }),
      }) as Question;
      const draft = await createPractice(f.host, [essay.id]);
      await f.host.invoke('qbank_save_practice', {
        request: { id: draft.id, revision: draft.revision, answers: { [essay.id]: 'My answer' },
          marked_ids: [], current_index: 0, elapsed_seconds: 1 },
      });
      const attempt = await f.host.invoke('qbank_submit_practice', {
        id: draft.id, revision: 2,
      }) as PracticeAttempt;
      const submissionId = attempt.results[0]!.submission_id!;
      const diagnostics = {
        status: 'truncated' as const, model: 'test', model_config_id: 'test-id',
        max_output_tokens: 128000, finish_reason: 'length', usage: { completion_tokens: 128000 },
        response_chars: 7, reasoning_chars: 90000, http_status: 200, error_message: 'truncated',
      };
      for (const text of ['draft one', 'draft two']) {
        attempt.results[0]!.status = 'pending';
        practiceService.recordGradingFailure(attempt.results[0]!, {
          error: { message: 'truncated' }, feedback: text, diagnostics,
        });
      }
      practiceService.refreshStatus(attempt);
      expect(attempt.status).toBe('needs_review');
      expect(attempt.results[0]).toMatchObject({
        status: 'failed', is_correct: null, score: null, feedback: null,
      });
      expect(attempt.results[0]!.grading_drafts).toHaveLength(2);
      expect(attempt.results[0]!.grading_drafts[0]!.feedback).toBe('draft one');
      expect(attempt.results[0]!.grading_drafts[1]!.diagnostics?.finish_reason).toBe('length');
      expect(persistAttempt(f.db, attempt, NOW)).toBe(1);
      const loaded = loadAttempt(f.db, attempt.id)!;
      expect(loaded.status).toBe('needs_review');
      expect(loaded.results[0]).toMatchObject({
        status: 'failed', is_correct: null, score: null, feedback: null,
      });
      expect(loaded.results[0]!.grading_drafts).toHaveLength(2);
      expect(f.db.get<{ is_correct: number | null }>(
        'SELECT is_correct FROM answer_submissions WHERE id = ?1', [submissionId])!.is_correct)
        .toBeNull();
      expect(f.db.pluck<number>('SELECT COUNT(*) FROM mastery_events')).toBe(0);
      expect(f.db.pluck<number>('SELECT correct_count FROM questions WHERE id = ?1', [essay.id]))
        .toBe(0);
    } finally { await f.dispose(); }
  });

  it('practice_verdict_persistence_error_rolls_back_partial_learning_writes', async () => {
    const f = await fixture();
    try {
      const essay = await f.host.invoke('qbank_create_question', {
        params: params('论述题', { question_type: 'essay', answer: null, options: null }),
      }) as Question;
      const draft = await createPractice(f.host, [essay.id]);
      await f.host.invoke('qbank_save_practice', {
        request: { id: draft.id, revision: draft.revision, answers: { [essay.id]: 'My answer' },
          marked_ids: [], current_index: 0, elapsed_seconds: 1 },
      });
      const attempt = await f.host.invoke('qbank_submit_practice', {
        id: draft.id, revision: 2,
      }) as PracticeAttempt;
      const sid = attempt.results[0]!.submission_id!;
      f.db.transaction(tx => {
        tx.exec("CREATE TEMP TRIGGER fail_practice_grade BEFORE UPDATE ON questions "
          + "BEGIN SELECT RAISE(ABORT, 'disk write failed'); END;");
        let failure: unknown = null;
        try {
          practiceService.applyPracticeVerdict(
            { db: f.db, deviceId: 'qbank-test-device', questions: questionRepo, mastery: () => ({
              recordQbankAnswerWithConn: () => ({}),
              recordQbankVerdictCorrectionWithConn: () => ({}),
              syncLearnerProfile: () => undefined,
            }) },
            tx, essay, sid, true);
        } catch (error) { failure = error; }
        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).toContain('disk write failed');
        practiceService.recordGradingFailure(attempt.results[0]!, {
          error: { message: (failure as Error).message },
          feedback: 'Finished feedback <verdict>correct</verdict>', diagnostics: null,
        });
        practiceService.refreshStatus(attempt);
        expect(persistAttempt(tx, attempt, NOW)).toBe(1);
      });
      expect(f.db.get<{ is_correct: number | null }>(
        'SELECT is_correct FROM answer_submissions WHERE id = ?1', [sid])!.is_correct).toBeNull();
      expect(loadAttempt(f.db, attempt.id)!.results[0]!.grading_drafts).toHaveLength(1);
      expect(f.db.pluck<number>('SELECT COUNT(*) FROM mastery_events')).toBe(0);
      expect(f.db.pluck<number>('SELECT correct_count FROM questions WHERE id = ?1', [essay.id]))
        .toBe(0);
    } finally { await f.dispose(); }
  });

  it('subjective_answers_are_pending_and_unanswered_are_not_wrong', async () => {
    const f = await fixture();
    try {
      const essay = await f.host.invoke('qbank_create_question', {
        params: params('论述题', { question_type: 'essay', answer: null, options: null }),
      }) as Question;
      const choice = await f.host.invoke('qbank_create_question', { params: params('选择题') }) as Question;
      const draft = await createPractice(f.host, [essay.id, choice.id]);
      await f.host.invoke('qbank_save_practice', {
        request: { id: draft.id, revision: draft.revision, answers: { [essay.id]: '我的论述' },
          marked_ids: [], current_index: 0, elapsed_seconds: 4 },
      });
      const attempt = await f.host.invoke('qbank_submit_practice', { id: draft.id, revision: 2 }) as PracticeAttempt;
      expect(attempt.status).toBe('grading');
      expect(attempt.results).toEqual([
        expect.objectContaining({ question_id: essay.id, status: 'pending', is_correct: null, score: null,
          submission_id: expect.stringMatching(/^as_/) as unknown as string, source_available: true }),
        expect.objectContaining({ question_id: choice.id, status: 'unanswered', is_correct: null, score: null,
          submission_id: null, source_available: true }),
      ]);
      expect(f.db.pluck<number>('SELECT COUNT(*) FROM qbank_practice_jobs WHERE status = ?1', ['queued'])).toBe(1);

      await expect(f.host.invoke('qbank_grade_practice_manually', {
        id: attempt.id, questionId: choice.id, correct: true,
      })).rejects.toMatchObject({ error_type: 'Validation', message: 'Cannot grade an unanswered question' });

      const graded = await f.host.invoke('qbank_grade_practice_manually', {
        id: attempt.id, questionId: essay.id, correct: true,
      }) as PracticeAttempt;
      expect(graded.status).toBe('completed');
      expect(graded.results[0]).toMatchObject({ status: 'correct', is_correct: true, score: 100, error: null });
      expect(f.db.pluck<number>('SELECT COUNT(*) FROM qbank_practice_jobs WHERE status = ?1', ['done'])).toBe(1);
      const question = await f.host.invoke('qbank_get_question', { questionId: essay.id }) as Question;
      expect(question).toMatchObject({ attempt_count: 1, correct_count: 1, is_correct: true, status: 'in_progress' });

      // Manual numeric score override (partial / full / out-of-range)
      const serviceHost: practiceService.PracticeServiceHost = {
        db: f.db,
        deviceId: 'qbank-test-device',
        questions: questionRepo,
        mastery: () => ({
          recordQbankAnswerWithConn: () => ({}),
          recordQbankVerdictCorrectionWithConn: () => ({}),
          syncLearnerProfile: () => undefined,
        }),
      };
      const partialGraded = practiceService.gradePracticeManually(serviceHost, attempt.id, essay.id, false, 55);
      expect(partialGraded.attempt.results[0]).toMatchObject({ status: 'partial', is_correct: false, score: 55 });

      const highGraded = practiceService.gradePracticeManually(serviceHost, attempt.id, essay.id, true, 88);
      expect(highGraded.attempt.results[0]).toMatchObject({ status: 'correct', is_correct: true, score: 88 });

      expect(() => practiceService.gradePracticeManually(serviceHost, attempt.id, essay.id, true, 120))
        .toThrowError('Score must be between 0 and 100');

      // Contract-validated IPC manual regrade on pending-started subjective question
      const regraded50 = await f.host.invoke('qbank_grade_practice_manually', {
        id: attempt.id,
        questionId: essay.id,
        correct: false,
        score: 50,
      }) as PracticeAttempt;
      expect(regraded50.results[0]).toMatchObject({
        status: 'partial',
        is_correct: false,
        score: 50,
        error: null,
      });
      expect(regraded50.results[0]!.feedback).toContain(
        '<manual_override score="50" status="partial"/>',
      );

      const page = await f.host.invoke<{ questions: Question[] }>('qbank_list_questions', {
        request: { exam_id: essay.exam_id },
      });
      expect(page.questions.find(q => q.id === essay.id)).toMatchObject({
        last_practice_status: 'partial', is_correct: false,
      });

      // Simulate AI-graded 100/100 subjective question overridden 100 -> 50 -> 0 and reloaded (S2-05)
      const draftAi = await createPractice(f.host, [essay.id, choice.id], { id: 'practice_ai_regrade' });
      await f.host.invoke('qbank_save_practice', {
        request: {
          id: draftAi.id,
          revision: draftAi.revision,
          answers: { [essay.id]: '完整作答', [choice.id]: 'A' },
          marked_ids: [],
          current_index: 0,
          elapsed_seconds: 5,
        },
      });
      const attemptAi = await f.host.invoke('qbank_submit_practice', { id: draftAi.id, revision: 2 }) as PracticeAttempt;
      await runGradingQueue(
        {
          ...serviceHost,
          emitPracticeUpdated: () => undefined,
        },
        {
          grade: async () => ({
            verdict: 'correct',
            score: 100,
            feedback: '本题满分作答。<verdict>correct</verdict><score value="100"/>',
            diagnostics: null,
          }),
        },
      );
      const afterAi = await f.host.invoke('qbank_get_practice', { id: attemptAi.id, submitted: true }) as PracticeAttempt;
      expect(afterAi.results[0]).toMatchObject({ status: 'correct', is_correct: true, score: 100 });

      // A later answer supersedes a partial verdict from the previous practice.
      expect(await f.host.invoke('qbank_get_question', { questionId: essay.id }))
        .not.toHaveProperty('last_practice_status');

      const aiTo50 = await f.host.invoke('qbank_grade_practice_manually', {
        id: attemptAi.id,
        questionId: essay.id,
        correct: false,
        score: 50,
      }) as PracticeAttempt;
      expect(aiTo50.results[0]).toMatchObject({ status: 'partial', is_correct: false, score: 50 });
      expect(aiTo50.results[0]!.feedback).toContain(
        '<manual_override score="50" status="partial" original_score="100" original_status="correct"/>',
      );

      const aiToZero = await f.host.invoke('qbank_grade_practice_manually', {
        id: attemptAi.id,
        questionId: essay.id,
        correct: false,
        score: 0,
      }) as PracticeAttempt;
      expect(aiToZero.results[0]).toMatchObject({ status: 'incorrect', is_correct: false, score: 0 });
      expect(aiToZero.results[0]!.feedback).toContain(
        '<manual_override score="0" status="incorrect" original_score="100" original_status="correct"/>',
      );

      const reloaded = await f.host.invoke('qbank_get_practice', {
        id: attemptAi.id,
        submitted: true,
      }) as PracticeAttempt;
      expect(reloaded.results[0]).toMatchObject({
        status: 'incorrect',
        is_correct: false,
        score: 0,
      });
      expect(reloaded.results[0]!.feedback).toContain(
        '<manual_override score="0" status="incorrect" original_score="100" original_status="correct"/>',
      );
    } finally { await f.dispose(); }
  });

  it('grading_uses_frozen_answer_even_after_source_changes_or_is_deleted', async () => {
    const f = await fixture();
    try {
      const question = await f.host.invoke('qbank_create_question', { params: params() }) as Question;
      const draft = await createPractice(f.host, [question.id]);
      await f.host.invoke('qbank_save_practice', {
        request: { id: draft.id, revision: 1, answers: { [question.id]: 'A' },
          marked_ids: [], current_index: 0, elapsed_seconds: 1 },
      });
      const second = await createPractice(f.host, [question.id], {
        id: 'practice_2', mode: 'paper',
      });
      await f.host.invoke('qbank_save_practice', {
        request: { id: second.id, revision: 1, answers: { [question.id]: 'A' },
          marked_ids: [], current_index: 0, elapsed_seconds: 1 },
      });
      await f.host.invoke('qbank_update_question', {
        request: { question_id: question.id, params: { answer: 'B' }, record_history: false },
      });
      const attempt = await f.host.invoke('qbank_submit_practice', { id: draft.id, revision: 2 }) as PracticeAttempt;
      expect(attempt.results[0]).toMatchObject({
        status: 'correct', is_correct: true, submission_id: null, source_available: false,
      });
      expect(f.db.get('SELECT answer, user_answer, attempt_count, correct_count FROM questions WHERE id=?1',
        [question.id])).toMatchObject({ answer: 'B', user_answer: null, attempt_count: 0, correct_count: 0 });
      expect(f.db.pluck('SELECT COUNT(*) FROM answer_submissions WHERE question_id=?1', [question.id])).toBe(0);

      await f.host.invoke('qbank_delete_question', { questionId: question.id });
      const deleted = await f.host.invoke('qbank_submit_practice', { id: second.id, revision: 2 }) as PracticeAttempt;
      expect(deleted.results[0]).toMatchObject({
        status: 'correct', is_correct: true, submission_id: null, source_available: false,
      });
    } finally { await f.dispose(); }
  });

  it('only writes the original mark to an unchanged question, even when a later manual verdict differs', async () => {
    const f = await fixture();
    try {
      const question = await f.host.invoke('qbank_create_question', { params: params() }) as Question;
      const draft = await createPractice(f.host, [question.id]);
      await f.host.invoke('qbank_save_practice', {
        request: { id: draft.id, revision: 1, answers: { [question.id]: 'A' },
          marked_ids: [], current_index: 0, elapsed_seconds: 1 },
      });
      await f.host.invoke('qbank_toggle_favorite', { questionId: question.id });
      const submitted = await f.host.invoke('qbank_submit_practice', { id: draft.id, revision: 2 }) as PracticeAttempt;
      expect(submitted.results[0]).toMatchObject({ status: 'correct', source_available: true });
      await f.host.invoke('qbank_update_question', {
        request: { question_id: question.id, params: { content: 'Changed on a second device' }, record_history: false },
      });
      const before = await f.host.invoke('qbank_get_question', { questionId: question.id });
      const result = await f.host.invoke('qbank_grade_practice_manually', {
        id: draft.id, questionId: question.id, correct: false,
      }) as PracticeAttempt;
      expect(result.results[0]).toMatchObject({ is_correct: false, source_available: false });
      expect(await f.host.invoke('qbank_get_question', { questionId: question.id })).toEqual(before);
      expect(f.db.pluck('SELECT is_correct FROM answer_submissions WHERE id=?1',
        [submitted.results[0]!.submission_id!])).toBe(1);
    } finally { await f.dispose(); }
  });

  it('snapshots_retain_question_and_answer_image_references', async () => {
    const f = await fixture();
    try {
      const question = await f.host.invoke('qbank_create_question', {
        params: params('带图题', {
          images: [
            { id: 'img_q', name: '题干.png', mime: 'image/png', hash: 'hash-q', role: 'question' },
            { id: 'img_a', name: '答案.png', mime: 'image/png', hash: 'hash-a', role: 'answer' },
          ],
        }),
      }) as Question;
      const draft = await createPractice(f.host, [question.id]);
      await f.host.invoke('qbank_save_practice', {
        request: { id: draft.id, revision: 1, answers: { [question.id]: 'A' },
          marked_ids: [], current_index: 0, elapsed_seconds: 1 },
      });
      const attempt = await f.host.invoke('qbank_submit_practice', { id: draft.id, revision: 2 }) as PracticeAttempt;
      const snapshot = f.db.get<{ question_snapshot_json: string; material_snapshot_json: string }>(
        'SELECT question_snapshot_json, material_snapshot_json FROM answer_submissions WHERE id = ?1',
        [attempt.results[0]!.submission_id!]);
      expect(snapshot).not.toBeNull();
      expect(JSON.parse(snapshot!.question_snapshot_json)).toMatchObject({
        id: question.id, answer: 'A',
        images: [
          { id: 'img_q', hash: 'hash-q', role: 'question' },
          { id: 'img_a', hash: 'hash-a', role: 'answer' },
        ],
      });
      expect(JSON.parse(snapshot!.material_snapshot_json)).toEqual([]);

      // Rust qbank_practice.rs:1491-1506: rewrite a draft snapshot, then ask the
      // published retains_asset owner method (used by L11 purge/attachment cleanup).
      const retained = await createPractice(f.host, [question.id], { id: 'practice_retain' });
      const raw = JSON.parse(f.db.pluck<string>(
        'SELECT document_json FROM qbank_practice_drafts WHERE id = ?1', [retained.id])!) as {
        questions: { images: unknown }[]; answers: Record<string, string>;
      };
      raw.questions[0]!.images = [{ id: 'snapshot-image', hash: 'snapshot-hash', name: 'image', mime: 'image/png' }];
      raw.answers[question.id] = JSON.stringify({ type: 'image_answer', images: [{ id: 'answer-image', hash: 'answer-hash' }] });
      f.db.run('UPDATE qbank_practice_drafts SET document_json=?2 WHERE id=?1', [retained.id, JSON.stringify(raw)]);
      const cascade = f.host.ctx.qbank.examCascade;
      expect(cascade.retainsAssetWithConn(f.db, 'snapshot-image')).toBe(true);
      expect(cascade.retainsAssetWithConn(f.db, 'answer-hash')).toBe(true);
      expect(cascade.retainsAssetWithConn(f.db, 'unrelated')).toBe(false);
    } finally { await f.dispose(); }
  });

  it('historical_correction_does_not_replace_a_newer_answer_verdict', async () => {
    const f = await fixture();
    try {
      const question = await f.host.invoke('qbank_create_question', { params: params() }) as Question;
      const draft = await createPractice(f.host, [question.id]);
      await f.host.invoke('qbank_save_practice', {
        request: { id: draft.id, revision: 1, answers: { [question.id]: 'B' },
          marked_ids: [], current_index: 0, elapsed_seconds: 1 },
      });
      const attempt = await f.host.invoke('qbank_submit_practice', { id: draft.id, revision: 2 }) as PracticeAttempt;
      expect(attempt.results[0]).toMatchObject({ status: 'incorrect', is_correct: false });
      const practiceSubmission = attempt.results[0]!.submission_id!;
      const newer = await f.host.invoke('qbank_submit_answer', {
        request: { question_id: question.id, user_answer: 'B', client_request_id: 'newer-answer' },
      }) as SubmitAnswerResult;
      expect(newer.updated_question).toMatchObject({ is_correct: false, status: 'review' });

      const corrected = await f.host.invoke('qbank_grade_practice_manually', {
        id: attempt.id, questionId: question.id, correct: true,
      }) as PracticeAttempt;
      expect(corrected.results[0]).toMatchObject({ status: 'correct', is_correct: true });
      const live = await f.host.invoke('qbank_get_question', { questionId: question.id }) as Question;
      expect(live).toMatchObject({ is_correct: false, status: 'review', user_answer: 'B', correct_count: 1 });
      expect(f.db.get<{ is_correct: number; grading_method: string }>(
        'SELECT is_correct, grading_method FROM answer_submissions WHERE id = ?1', [practiceSubmission]))
        .toEqual({ is_correct: 1, grading_method: 'manual' });
      expect(live.attempt_count).toBe(2);
    } finally { await f.dispose(); }
  });

  it('papers_keep_answers_when_export_hides_them_and_restore_with_the_exam', async () => {
    const f = await fixture();
    try {
      await f.host.invoke('qbank_create_question', { params: params() });
      const paper = await f.host.invoke('qbank_generate_paper', {
        request: {
          exam_id: 'exam_1',
          config: {
            title: '试卷一', type_selection: {}, shuffle: false,
            include_answers: false, include_explanations: false, export_format: 'preview',
          },
        },
      }) as GeneratedPaper;
      // include_answers 只影响导出视图，试卷文档本身保留答案。
      expect(paper.questions[0]!.answer).toBe('A');
      const loaded = await f.host.invoke('qbank_get_paper', { id: paper.id }) as GeneratedPaper;
      expect(loaded.questions).toHaveLength(1);

      // 真实插件服务：ExamRepo 的 qbank 级联解析器由 vfs-repos 插件构造时注入。
      const exams = (f.host.ctx.vfsRepo as VfsReposService).exams;
      exams.deleteExamSheet(f.db, 'exam_1');
      await expect(f.host.invoke('qbank_get_paper', { id: paper.id })).rejects.toThrow();
      exams.restoreExam(f.db, 'exam_1');
      const restored = await f.host.invoke('qbank_get_paper', { id: paper.id }) as GeneratedPaper;
      expect(restored.questions).toHaveLength(1);
    } finally { await f.dispose(); }
  });

  // X6-unchecked-decode-qbank-practice-8: document_json follows qbank_practice.rs `decode`
  // (serde_json::from_str::<PracticeDraft>), not an unchecked cast.
  it('persisted_practice_draft_decodes_with_serde_field_rules', async () => {
    const f = await fixture();
    try {
      const question = await f.host.invoke('qbank_create_question', { params: params() }) as Question;
      const draft = await createPractice(f.host, [question.id]);
      const stored = () => JSON.parse(f.db.pluck<string>(
        'SELECT document_json FROM qbank_practice_drafts WHERE id = ?1', [draft.id])!) as Record<string, unknown>;
      const write = (doc: unknown) => f.db.run(
        'UPDATE qbank_practice_drafts SET document_json=?2 WHERE id=?1', [draft.id, JSON.stringify(doc)]);
      const get = () => f.host.invoke('qbank_get_practice', { id: draft.id, submitted: false });
      const original = stored();

      // Unknown keys are ignored; a missing Option (`deadline`) and `#[serde(default)]` Vec
      // (`materials` on Question) decode to None / [].
      const loose = structuredClone(original);
      loose.extra_key = 1;
      delete loose.deadline;
      delete (loose.questions as Record<string, unknown>[])[0]!.materials;
      write(loose);
      const decoded = await get() as PracticeDraft;
      expect(decoded).not.toHaveProperty('extra_key');
      expect(decoded.deadline).toBeNull();
      expect(decoded.questions[0]!.materials).toEqual([]);
      // Unit enum variants also accept serde's map form.
      const mapped = structuredClone(original);
      (mapped.questions as Record<string, unknown>[])[0]!.question_type = { single_choice: null };
      write(mapped);
      expect((await get() as PracticeDraft).questions[0]!.question_type).toBe('single_choice');

      // Required field missing, wrong integer width and unknown enum variant are database errors.
      const missing = structuredClone(original);
      delete missing.revision;
      write(missing);
      await expect(get()).rejects.toMatchObject({ error_type: 'Database', message: expect.stringContaining('missing field `revision`') });
      write({ ...original, elapsed_seconds: -1 });
      await expect(get()).rejects.toMatchObject({ error_type: 'Database', message: expect.stringContaining('expected u32') });
      write({ ...original, current_index: 1.5 });
      await expect(get()).rejects.toMatchObject({ error_type: 'Database', message: expect.stringContaining('floating point') });
      const badEnum = structuredClone(original);
      (badEnum.questions as Record<string, unknown>[])[0]!.status = 'archived';
      write(badEnum);
      await expect(get()).rejects.toMatchObject({ error_type: 'Database', message: expect.stringContaining('unknown variant `archived`') });

      write(original);
      expect(await get()).toEqual(draft);
    } finally { await f.dispose(); }
  });

  // qbank_practice.rs:131 `serde_json::from_str::<T>`（arbitrary_precision）：typed 整数字段拒绝 `2.0` 这类
  // 小数 token（serde_json JsonUnexpected 文案）；Question.structured_data 的 Value 数字原文不变。
  it('persisted_practice_documents_decode_number_tokens_like_serde_json', async () => {
    const f = await fixture();
    try {
      const question = await f.host.invoke('qbank_create_question', { params: params() }) as Question;
      const draft = await createPractice(f.host, [question.id]);
      const raw = f.db.pluck<string>('SELECT document_json FROM qbank_practice_drafts WHERE id = ?1', [draft.id])!;
      const write = (text: string) => f.db.run(
        'UPDATE qbank_practice_drafts SET document_json=?2 WHERE id=?1', [draft.id, text]);
      write(raw.replace('"current_index":0', '"current_index":2.0'));
      await expect(f.host.invoke('qbank_get_practice', { id: draft.id, submitted: false })).rejects.toMatchObject({
        error_type: 'Database', message: expect.stringContaining('invalid type: floating point `2.0`, expected usize') });
      write(raw.replace('"elapsed_seconds":0', '"elapsed_seconds":1e0'));
      await expect(f.host.invoke('qbank_get_practice', { id: draft.id, submitted: false })).rejects.toMatchObject({
        error_type: 'Database', message: expect.stringContaining('invalid type: floating point `1.0`, expected u32') });

      const paper = await f.host.invoke('qbank_generate_paper', {
        request: { exam_id: 'exam_1', config: {
          title: '试卷', type_selection: {}, shuffle: false, include_answers: true, include_explanations: true,
          export_format: 'preview',
        } },
      }) as GeneratedPaper;
      const structured = '{"answer_value":2.50,"tolerance":1e-2,"big":12345678901234567890}';
      const document = f.db.pluck<string>('SELECT document_json FROM qbank_papers WHERE id = ?1', [paper.id])!;
      expect(document).toContain('"structured_data":null');
      f.db.run('UPDATE qbank_papers SET document_json = ?2 WHERE id = ?1',
        [paper.id, document.replace('"structured_data":null', `"structured_data":${structured}`)]);
      const outcome = await f.host.runtime.dispatchInvoke({
        id: 'paper-lossless', cmd: 'qbank_get_paper', args: { id: paper.id },
        source: { window: 'main', webview: 'main' },
      });
      if (outcome.kind !== 'ok') throw new Error(JSON.stringify(outcome));
      expect(outcome.json).toContain(`"structured_data":${structured}`);
    } finally { await f.dispose(); }
  });
});
