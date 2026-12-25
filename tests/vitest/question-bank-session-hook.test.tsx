import { renderHook, waitFor, act } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockInvoke } = vi.hoisted(() => ({
  mockInvoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mockInvoke,
}));

vi.mock('@/debug-panel/debugMasterSwitch', () => ({
  debugLog: {
    log: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@/debug-panel/plugins/ExamSheetProcessingDebugPlugin', () => ({
  emitExamSheetDebug: vi.fn(),
}));

import { notifyLearningSync } from '@/events/learningSync';
import { useQuestionBankSession } from '@/hooks/useQuestionBankSession';
import {
  getPracticeSessionKey,
  useQuestionBankStore,
} from '@/stores/questionBankStore';

function makeStoreQuestion(id: string, content: string) {
  return {
    id,
    card_id: `card_${id}`,
    question_label: id.toUpperCase(),
    content,
    question_type: 'single_choice',
    options: [],
    answer: 'A',
    explanation: `${content} explanation`,
    difficulty: 'easy',
    tags: ['tag-1'],
    status: 'new',
    user_answer: '',
    is_correct: null,
    user_note: '',
    attempt_count: 0,
    correct_count: 0,
    last_attempt_at: null,
    is_favorite: false,
    images: [],
    ai_feedback: null,
    ai_score: null,
    ai_graded_at: null,
  };
}

function makeStats(correctRate = 0) {
  return {
    total_count: 2,
    mastered_count: 0,
    review_count: 0,
    in_progress_count: 0,
    new_count: 2,
    correct_rate: correctRate,
  };
}

describe('useQuestionBankSession', () => {
  beforeEach(() => {
    mockInvoke.mockReset();
    useQuestionBankStore.setState({ practiceSessions: {} });
  });

  it('tracks the selected drill instead of the whole bank and restores a partial round independently', async () => {
    const questions = ['q1', 'q2', 'q3'].map(id => ({ ...makeStoreQuestion(id, id), updated_at: 'v1' }));
    mockInvoke.mockImplementation(async (cmd: string, args) => {
      if (cmd === 'qbank_get_stats') return makeStats();
      if (cmd === 'qbank_list_questions') return { questions, total: 3, page: 1, page_size: 50, has_more: false };
      if (cmd === 'qbank_submit_answer') return {
        updated_question: questions.find(q => q.id === args.request.question_id),
        updated_stats: { ...makeStats(1), total_attempts: 1, total_correct: 1 },
        is_correct: true, submission_id: 'answer',
      };
      throw new Error(cmd);
    });
    const first = { id: 'one', scope_id: 'exam', question_ids: ['q2'], revision: 0, title: 'Tag' };
    const resumed = { ...first, id: 'next', question_ids: ['q1', 'q3'], revision: 4, initialResults: [{
      question_id: 'q1', status: 'correct' as const, is_correct: true, score: 100, feedback: null,
      submission_id: 'saved', source_available: true, error: null,
    }] };
    const { result, rerender } = renderHook(({ round }) => useQuestionBankSession({ examId: 'exam', immediatePractice: round }),
      { initialProps: { round: first } });
    await waitFor(() => expect(result.current.questions).toHaveLength(3));
    const store = useQuestionBankStore.getState();
    const progress = () => useQuestionBankStore.getState().practiceSessions[getPracticeSessionKey(result.current.practiceSessionOwner!)!];
    expect(progress()?.questionIds).toEqual(['q2']);
    await act(async () => {
      const displayed = { ...result.current.questions[1]!, materials: [{ id: 'material', version: 3, content: 'Shown', images: [] }] };
      const answer = await result.current.submitAnswer('q2', 'A', undefined, 64, displayed);
      store.recordPracticeSessionAnswer(result.current.practiceSessionOwner!, 'q2', answer.isCorrect);
    });
    expect(progress()?.answeredIds).toEqual(progress()?.questionIds);
    expect(mockInvoke).toHaveBeenCalledWith('qbank_submit_answer', { request: expect.objectContaining({
      immediate_practice: { ...first, elapsed_seconds: 64, expected_updated_at: 'v1', expected_materials: [{ id: 'material', version: 3 }] },
    }) });
    expect(result.current.stats).toMatchObject({ totalAttempts: 1, totalCorrect: 1 });
    rerender({ round: resumed });
    expect(progress()).toMatchObject({ questionIds: ['q1', 'q3'], answeredIds: ['q1'], correctQuestionCount: 1 });
    await act(async () => { await result.current.submitAnswer('q3', 'A', undefined, 45); });
    expect(mockInvoke).toHaveBeenLastCalledWith('qbank_submit_answer', { request: expect.objectContaining({
      immediate_practice: expect.objectContaining({ id: 'next', revision: 4, elapsed_seconds: 45 }),
    }) });
  });

  it.each([true, false])('counts only live or answered drill questions when deletion arrives before submit = %s', async refreshed => {
    const rows = ['q1', 'q2', 'q3', 'outside'].map(id => makeStoreQuestion(id, id));
    let questions = rows;
    const stats = () => ({ ...makeStats(), total_count: questions.length });
    mockInvoke.mockImplementation(async (command, args) => {
      if (command === 'qbank_get_stats') return stats();
      if (command === 'qbank_list_questions') return { questions, total: questions.length, page: 1, page_size: 50, has_more: false };
      if (command === 'qbank_submit_answer') return {
        updated_question: rows.find(q => q.id === args.request.question_id), updated_stats: stats(),
        is_correct: true, submission_id: args.request.question_id,
      };
      throw new Error(command);
    });
    const round = { id: 'deleted', scope_id: 'exam', question_ids: ['q1', 'q2', 'q3'], revision: 0, title: 'Drill' };
    const { result } = renderHook(() => useQuestionBankSession({ examId: 'exam', immediatePractice: round }));
    await waitFor(() => expect(result.current.questions).toHaveLength(4));
    const owner = result.current.practiceSessionOwner!;
    const answer = async (id: string) => {
      const response = await result.current.submitAnswer(id, 'A', undefined, 12);
      return useQuestionBankStore.getState().recordPracticeSessionAnswer(owner, id, response.isCorrect);
    };
    await act(async () => { await answer('q1'); });
    act(() => result.current.navigate(1));
    questions = rows.slice(2);
    if (refreshed) {
      await act(async () => { await result.current.loadQuestions(); });
      expect(result.current.currentQuestion?.id).toBe('q3');
    }
    await act(async () => {
      expect(await answer('q3')).toMatchObject({
        questionIds: ['q1', 'q3'], answeredIds: ['q1', 'q3'], correctQuestionCount: 2,
      });
    });
    expect(mockInvoke).toHaveBeenCalledWith('qbank_submit_answer', { request: expect.objectContaining({
      question_id: 'q3', immediate_practice: expect.objectContaining({ revision: 1 }),
    }) });
  });

  it('defers a synced deletion of the current drill question until its unsaved answer is clean', async () => {
    let questions = [makeStoreQuestion('q1', 'First'), makeStoreQuestion('q2', 'Second')];
    mockInvoke.mockImplementation(async command => {
      if (command === 'qbank_get_stats') return { ...makeStats(), total_count: questions.length };
      if (command === 'qbank_list_questions') return { questions, total: questions.length, page: 1, page_size: 50, has_more: false };
      throw new Error(command);
    });
    const round = { id: 'dirty', scope_id: 'exam', question_ids: ['q1', 'q2'], revision: 0, title: 'Drill' };
    const { result } = renderHook(() => useQuestionBankSession({ examId: 'exam', immediatePractice: round }));
    await waitFor(() => expect(result.current.questions).toHaveLength(2));
    act(() => {
      result.current.navigate(0);
      result.current.setDrillDraftDirty(true);
    });
    questions = questions.slice(1);
    await act(async () => { notifyLearningSync('vfs'); });
    expect(result.current.currentQuestion?.id).toBe('q1');
    act(() => result.current.setDrillDraftDirty(false));
    await waitFor(() => expect(result.current.currentQuestion?.id).toBe('q2'));
  });

  it('does not self-grade another window’s answer after refreshing an immediate round', async () => {
    const question = { ...makeStoreQuestion('q1', 'Essay'), question_type: 'essay' };
    const submitted = { ...question, user_answer: 'B', attempt_count: 1, last_attempt_at: '2026-01-02T10:00:00Z' };
    const other = { ...submitted, user_answer: 'A', attempt_count: 2, last_attempt_at: '2026-01-02T10:00:05Z' };
    let latest: typeof question | typeof submitted = question;
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'qbank_get_stats') return makeStats();
      if (cmd === 'qbank_list_questions') return { questions: [latest], total: 1, page: 1, page_size: 50, has_more: false };
      if (cmd === 'qbank_submit_answer') return {
        updated_question: submitted, updated_stats: makeStats(), submission_id: 'first', needs_manual_grading: true,
      };
      throw new Error(cmd);
    });
    const round = { id: 'one', scope_id: 'exam', question_ids: ['q1'], revision: 0, title: 'Essay' };
    const { result } = renderHook(() => useQuestionBankSession({ examId: 'exam', immediatePractice: round }));
    await waitFor(() => expect(result.current.questions).toHaveLength(1));
    await act(async () => { await result.current.submitAnswer('q1', 'B', undefined, 10); });
    latest = other;
    await act(async () => { await result.current.loadQuestions(); });
    expect(result.current.questionMap.get('q1')?.user_answer).toBe('A');
    mockInvoke.mockClear();
    await act(async () => {
      await expect(result.current.markCorrect('q1', true)).rejects.toThrow('QBANK_CONFLICT');
    });
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('gives two kept-alive hook instances independent practice-session shards', async () => {
    mockInvoke.mockImplementation(async (command: string) => {
      if (command === 'qbank_get_stats') return makeStats();
      if (command === 'qbank_list_questions') {
        return {
          questions: [makeStoreQuestion('q1', 'shared question')],
          total: 1,
          page: 1,
          page_size: 50,
          has_more: false,
        };
      }
      throw new Error(`Unexpected invoke: ${command}`);
    });

    const { result } = renderHook(() => ({
      left: useQuestionBankSession({ examId: 'exam_shared' }),
      right: useQuestionBankSession({ examId: 'exam_shared' }),
    }));

    await waitFor(() => {
      expect(result.current.left.questions).toHaveLength(1);
      expect(result.current.right.questions).toHaveLength(1);
    });

    const leftOwner = result.current.left.practiceSessionOwner!;
    const rightOwner = result.current.right.practiceSessionOwner!;
    expect(leftOwner.examId).toBe('exam_shared');
    expect(rightOwner.examId).toBe('exam_shared');
    expect(leftOwner.viewInstanceId).not.toBe(rightOwner.viewInstanceId);

    act(() => {
      useQuestionBankStore.getState().recordPracticeSessionAnswer(leftOwner, 'q1', true);
    });

    const left = useQuestionBankStore.getState().practiceSessions[getPracticeSessionKey(leftOwner)!];
    const right = useQuestionBankStore.getState().practiceSessions[getPracticeSessionKey(rightOwner)!];
    expect(left.answeredIds).toEqual(['q1']);
    expect(left.streakCount).toBe(1);
    expect(right.answeredIds).toEqual([]);
    expect(right.streakCount).toBe(0);
  });

  it('initial load fetches all pages instead of only the first page', async () => {
    mockInvoke.mockImplementation(async (command: string, payload?: any) => {
      if (command === 'qbank_get_stats') return makeStats();
      if (command === 'qbank_list_questions' && payload?.request?.page === 1) {
        return {
          questions: [makeStoreQuestion('q1', 'first question')],
          total: 2,
          page: 1,
          page_size: 50,
          has_more: true,
        };
      }
      if (command === 'qbank_list_questions' && payload?.request?.page === 2) {
        return {
          questions: [makeStoreQuestion('q2', 'second question')],
          total: 2,
          page: 2,
          page_size: 50,
          has_more: false,
        };
      }
      throw new Error(`Unexpected invoke: ${command}`);
    });

    const { result } = renderHook(() => useQuestionBankSession({ examId: 'exam_1' }));

    await waitFor(() => {
      expect(result.current.questions).toHaveLength(2);
    });

    expect(result.current.questions.map((question) => question.id)).toEqual(['q1', 'q2']);
    expect(
      mockInvoke.mock.calls.filter(([command]) => command === 'qbank_list_questions')
    ).toHaveLength(2);
  });

  it('keeps the current question selection after reload when that question still exists', async () => {
    let phase: 'initial' | 'reload' = 'initial';

    mockInvoke.mockImplementation(async (command: string, payload?: any) => {
      if (command === 'qbank_get_stats') return makeStats();

      if (command === 'qbank_list_questions' && payload?.request?.page === 1) {
        return {
          questions: [makeStoreQuestion('q1', phase === 'initial' ? 'first question' : 'first question updated')],
          total: 2,
          page: 1,
          page_size: 50,
          has_more: true,
        };
      }

      if (command === 'qbank_list_questions' && payload?.request?.page === 2) {
        return {
          questions: [makeStoreQuestion('q2', phase === 'initial' ? 'second question' : 'second question updated')],
          total: 2,
          page: 2,
          page_size: 50,
          has_more: false,
        };
      }

      throw new Error(`Unexpected invoke: ${command}`);
    });

    const { result } = renderHook(() => useQuestionBankSession({ examId: 'exam_1' }));

    await waitFor(() => {
      expect(result.current.questions).toHaveLength(2);
    });

    act(() => {
      result.current.navigate(1);
    });

    expect(result.current.currentQuestion?.id).toBe('q2');
    expect(result.current.currentIndex).toBe(1);

    phase = 'reload';

    await act(async () => {
      await result.current.loadQuestions();
    });

    await waitFor(() => {
      expect(result.current.currentQuestion?.id).toBe('q2');
      expect(result.current.currentQuestion?.content).toBe('second question updated');
      expect(result.current.currentIndex).toBe(1);
    });
  });

  it('refreshQuestion updates the local question cache and synced stats', async () => {
    const refreshedQuestion = makeStoreQuestion('q2', 'second question refreshed');
    const refreshedStats = makeStats(0.75);

    mockInvoke.mockImplementation(async (command: string, payload?: any) => {
      if (command === 'qbank_get_stats') return refreshedStats;
      if (command === 'qbank_refresh_stats') return refreshedStats;

      if (command === 'qbank_list_questions' && payload?.request?.page === 1) {
        return {
          questions: [makeStoreQuestion('q1', 'first question')],
          total: 2,
          page: 1,
          page_size: 50,
          has_more: true,
        };
      }

      if (command === 'qbank_list_questions' && payload?.request?.page === 2) {
        return {
          questions: [makeStoreQuestion('q2', 'second question')],
          total: 2,
          page: 2,
          page_size: 50,
          has_more: false,
        };
      }

      if (command === 'qbank_get_question' && payload?.questionId === 'q2') {
        return refreshedQuestion;
      }

      throw new Error(`Unexpected invoke: ${command}`);
    });

    const { result } = renderHook(() => useQuestionBankSession({ examId: 'exam_1' }));

    await waitFor(() => {
      expect(result.current.questions).toHaveLength(2);
    });

    await act(async () => {
      await result.current.refreshQuestion('q2');
    });

    await waitFor(() => {
      const refreshed = result.current.questions.find((question) => question.id === 'q2');
      expect(refreshed?.content).toBe('second question refreshed');
      expect(result.current.stats?.correctRate).toBe(0.75);
    });
  });

  // 2026-08 修复回归：自评（我答对了/我答错了）必须对最近一次提交改判，
  // 而不是新插作答记录把 attempt_count 双计。
  it('refreshes an open bank without jumping back to a question left during the download', async () => {
    const snapshot = (label: string) => ({
      questions: [makeStoreQuestion('q1', label), makeStoreQuestion('q2', label)],
      total: 2, page: 1, page_size: 50, has_more: false,
    });
    let finish!: (value: ReturnType<typeof snapshot>) => void;
    let lists = 0;
    mockInvoke.mockImplementation(async (command: string) => {
      if (command === 'qbank_get_stats') return makeStats();
      if (command === 'qbank_list_questions') {
        if (++lists === 1) return snapshot('before');
        return new Promise(resolve => { finish = resolve; });
      }
      throw new Error(command);
    });
    const { result, unmount } = renderHook(() => useQuestionBankSession({ examId: 'exam_1' }));
    await waitFor(() => expect(result.current.questions).toHaveLength(2));
    window.dispatchEvent(new CustomEvent('learning-today:refresh'));
    expect(lists).toBe(1);
    act(() => notifyLearningSync('vfs'));
    expect(result.current.isLoading).toBe(false);
    act(() => result.current.navigate(1));
    await act(async () => finish(snapshot('after')));
    expect(result.current.currentIndex).toBe(1);
    expect(result.current.questions[1]!.content).toBe('after');
    unmount();
    notifyLearningSync('vfs');
    expect(lists).toBe(2);
  });

  it.each(['before', 'during'])('does not replay a stale sync read started %s a submission', async when => {
    const question = makeStoreQuestion('q1', 'first');
    const submitted = { ...question, user_answer: 'A', attempt_count: 1, correct_count: 1, is_correct: true };
    const snapshot = (row: typeof question | typeof submitted) => ({
      questions: [row], total: 1, page: 1, page_size: 50, has_more: false,
    });
    let finishOldRead: (() => void) | undefined;
    let finishSubmission!: () => void;
    let lists = 0;
    mockInvoke.mockImplementation(async (command: string) => {
      if (command === 'qbank_get_stats') return makeStats();
      if (command === 'qbank_list_questions') {
        if (++lists === 1) return snapshot(question);
        if (when === 'before' && lists === 2) return new Promise(resolve => { finishOldRead = () => resolve(snapshot(question)); });
        return snapshot({ ...submitted, content: 'synced question' });
      }
      if (command === 'qbank_submit_answer') return new Promise(resolve => {
        finishSubmission = () => resolve({
          is_correct: true, submission_id: 'sub-1', updated_question: submitted, updated_stats: makeStats(1),
        });
      });
      throw new Error(command);
    });
    const { result } = renderHook(() => useQuestionBankSession({ examId: 'exam_1' }));
    await waitFor(() => expect(result.current.questions).toHaveLength(1));
    if (when === 'before') act(() => notifyLearningSync('vfs'));
    let submit!: Promise<unknown>;
    act(() => { submit = result.current.submitAnswer('q1', 'A'); });
    if (when === 'during') act(() => notifyLearningSync('vfs'));
    expect(lists).toBe(when === 'before' ? 2 : 1);
    await act(async () => { finishSubmission(); await submit; });
    await waitFor(() => expect(result.current.questions[0]!.content).toBe('synced question'));
    await act(async () => { finishOldRead?.(); });
    expect(result.current.questionMap.get('q1')).toMatchObject({ content: 'synced question', attempt_count: 1 });
  });

  it('markCorrect regrades the latest submission instead of resubmitting', async () => {
    const submitPayloads: any[] = [];

    mockInvoke.mockImplementation(async (command: string, payload?: any) => {
      if (command === 'qbank_get_stats') return makeStats();
      if (command === 'qbank_list_questions') {
        return {
          questions: [{ ...makeStoreQuestion('q1', 'subjective question'), question_type: 'short_answer' }],
          total: 1,
          page: 1,
          page_size: 50,
          has_more: false,
        };
      }
      if (command === 'qbank_submit_answer') {
        submitPayloads.push(payload?.request);
        const graded = submitPayloads.length > 1;
        return {
          is_correct: graded ? true : null,
          correct_answer: 'reference',
          needs_manual_grading: !graded,
          message: graded ? '回答正确！' : '需要手动批改',
          updated_question: {
            ...makeStoreQuestion('q1', 'subjective question'),
            user_answer: 'my essay',
            attempt_count: 1,
          },
          updated_stats: makeStats(),
          submission_id: 'sub-1',
        };
      }
      throw new Error(`Unexpected invoke: ${command}`);
    });

    const { result } = renderHook(() => useQuestionBankSession({ examId: 'exam_1' }));
    await waitFor(() => {
      expect(result.current.questions).toHaveLength(1);
    });

    // 首次提交：非改判路径，不带 regrade_submission_id
    await act(async () => {
      await result.current.submitAnswer('q1', 'my essay');
    });
    expect(submitPayloads[0].is_correct_override).toBeUndefined();
    expect(submitPayloads[0].regrade_submission_id).toBeNull();

    // 自评：携带最近一次提交 id，后端据此改判该提交
    await act(async () => {
      await result.current.markCorrect('q1', true);
    });
    expect(submitPayloads[1]).toMatchObject({
      question_id: 'q1',
      is_correct_override: true,
      regrade_submission_id: 'sub-1',
    });

    // 反悔换判：改判返回同一 submission_id，再次自评仍指向同一条提交
    await act(async () => {
      await result.current.markCorrect('q1', false);
    });
    expect(submitPayloads[2]).toMatchObject({
      is_correct_override: false,
      regrade_submission_id: 'sub-1',
    });
  });

  it('releases submission state on exam changes without unlocking a newer submission', async () => {
    const oldResponse = {
      is_correct: true, correct_answer: 'A', needs_manual_grading: false,
      message: 'correct', submission_id: 'sub-old',
      updated_question: makeStoreQuestion('q-old', 'old question'), updated_stats: makeStats(),
    };
    const newResponse = {
      ...oldResponse, submission_id: 'sub-new',
      updated_question: makeStoreQuestion('q-new', 'new question'),
    };
    let finishOld!: (value: typeof oldResponse) => void;
    let finishNew!: (value: typeof newResponse) => void;
    const oldRequest = new Promise<typeof oldResponse>((resolve) => { finishOld = resolve; });
    const newRequest = new Promise<typeof newResponse>((resolve) => { finishNew = resolve; });

    mockInvoke.mockImplementation((command: string, payload?: {
      request?: { exam_id?: string; question_id?: string };
    }) => {
      if (command === 'dstu_watch') return Promise.resolve('watch-1');
      if (command === 'dstu_unwatch') return Promise.resolve(undefined);
      if (command === 'qbank_get_stats') return Promise.resolve(makeStats());
      if (command === 'qbank_list_questions') {
        const id = payload?.request?.exam_id === 'exam-old' ? 'q-old' : 'q-new';
        return Promise.resolve({
          questions: [makeStoreQuestion(id, id)], total: 1,
          page: 1, page_size: 50, has_more: false,
        });
      }
      if (command === 'qbank_submit_answer') {
        return payload?.request?.question_id === 'q-old' ? oldRequest : newRequest;
      }
      throw new Error(`Unexpected invoke: ${command}`);
    });

    const { result, rerender } = renderHook(
      ({ examId }) => useQuestionBankSession({ examId }),
      { initialProps: { examId: 'exam-old' } },
    );
    await waitFor(() => expect(result.current.questions[0]?.id).toBe('q-old'));
    let oldCompletion = Promise.resolve('');
    act(() => {
      oldCompletion = result.current.submitAnswer('q-old', 'A').then(
        () => 'unexpected success', (error: unknown) => String(error),
      );
    });
    expect(result.current.isSubmitting).toBe(true);

    rerender({ examId: 'exam-new' });
    await waitFor(() => expect(result.current.questions[0]?.id).toBe('q-new'));
    expect(result.current.isSubmitting).toBe(false);
    let newCompletion: Promise<unknown> = Promise.resolve();
    act(() => { newCompletion = result.current.submitAnswer('q-new', 'A'); });
    expect(result.current.isSubmitting).toBe(true);

    await act(async () => {
      finishOld(oldResponse);
      expect(await oldCompletion).toContain('Session changed');
    });
    expect(result.current.isSubmitting).toBe(true);
    expect(result.current.questions[0]?.id).toBe('q-new');
    await expect(result.current.submitAnswer('q-new', 'A')).rejects.toThrow('Submission already in flight');

    await act(async () => { finishNew(newResponse); await newCompletion; });
    expect(result.current.isSubmitting).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('keeps a favorite already saved by another window and does not replace a newer verdict with a late receipt', async () => {
    const first = { ...makeStoreQuestion('q1', 'first'), exam_id: 'exam', updated_at: 'v1' };
    let live = { ...first, is_favorite: true, updated_at: 'v2' };
    let finish!: (value: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    mockInvoke.mockImplementation(async (command: string) => {
      if (command === 'qbank_get_stats' || command === 'qbank_refresh_stats') return makeStats();
      if (command === 'qbank_list_questions') return { questions: [first], total: 1, page: 1, page_size: 50, has_more: false };
      if (command === 'qbank_get_question') return live;
      if (command === 'qbank_update_question') return pending;
      throw new Error(`Unexpected invoke: ${command}`);
    });
    const { result } = renderHook(() => useQuestionBankSession({ examId: 'exam' }));
    await waitFor(() => expect(result.current.currentQuestion?.id).toBe('q1'));
    await act(() => result.current.toggleFavorite('q1'));
    expect(result.current.currentQuestion?.isFavorite).toBe(true);
    expect(mockInvoke.mock.calls.filter(([command]) => command === 'qbank_update_question')).toHaveLength(0);
    let completion!: Promise<void>;
    act(() => { completion = result.current.toggleFavorite('q1'); });
    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith('qbank_update_question', { request: {
      question_id: 'q1', params: { expected_updated_at: 'v2', is_favorite: false }, record_history: false,
    } }));
    const unstarred = { ...live, updated_at: 'v3', is_favorite: false };
    live = { ...unstarred, status: 'review', attempt_count: 1, updated_at: 'v4', tags: ['错因:公式记错'] };
    await act(() => result.current.refreshQuestion('q1'));
    await act(async () => { finish(unstarred); await completion; });
    expect(result.current.currentQuestion).toMatchObject({
      isFavorite: false, status: 'review', attemptCount: 1, tags: ['错因:公式记错'],
    });
  });

  it('drops a stale favorite toggle that resolves after the exam changed', async () => {
    let finishToggle!: (value: unknown) => void;
    const toggleRequest = new Promise((resolve) => { finishToggle = resolve; });

    mockInvoke.mockImplementation((command: string, payload?: {
      request?: { exam_id?: string };
    }) => {
      if (command === 'dstu_watch') return Promise.resolve('watch-2');
      if (command === 'dstu_unwatch') return Promise.resolve(undefined);
      if (command === 'qbank_get_stats') return Promise.resolve(makeStats());
      if (command === 'qbank_list_questions') {
        const id = payload?.request?.exam_id === 'exam-old' ? 'q-old' : 'q-new';
        return Promise.resolve({
          questions: [makeStoreQuestion(id, id)], total: 1,
          page: 1, page_size: 50, has_more: false,
        });
      }
      if (command === 'qbank_get_question') return Promise.resolve({
        ...makeStoreQuestion('q-old', 'q-old'), exam_id: 'exam-old', updated_at: 'v1',
      });
      if (command === 'qbank_update_question') return toggleRequest;
      throw new Error(`Unexpected invoke: ${command}`);
    });

    const { result, rerender } = renderHook(
      ({ examId }) => useQuestionBankSession({ examId }),
      { initialProps: { examId: 'exam-old' } },
    );
    await waitFor(() => expect(result.current.questions[0]?.id).toBe('q-old'));
    let toggleCompletion: Promise<void> = Promise.resolve();
    act(() => { toggleCompletion = result.current.toggleFavorite('q-old'); });
    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith('qbank_update_question', expect.anything()));

    rerender({ examId: 'exam-new' });
    await waitFor(() => expect(result.current.questions[0]?.id).toBe('q-new'));

    await act(async () => {
      finishToggle({ ...makeStoreQuestion('q-old', 'q-old'), exam_id: 'exam-old', updated_at: 'v2', is_favorite: true });
      await toggleCompletion;
    });

    expect(result.current.questions.map((question) => question.id)).toEqual(['q-new']);
    expect(result.current.currentQuestion?.id).toBe('q-new');
  });
});
