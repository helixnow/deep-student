import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { DstuNode, DstuWatchEvent } from '@/dstu';
import type { ImmediatePractice } from '@/api/practiceApi';
import { VfsErrorCode, ok, err, VfsError } from '@/shared/result';
import { useQuestionBankStore, getPracticeSessionKey } from '@/stores/questionBankStore';

type WatchCallback = (event: DstuWatchEvent) => void;
type QbankChangedCallback = (event: { payload: { exam_id?: string; reason?: string } }) => void;

const mocks = vi.hoisted(() => {
  const watchCallbacks = new Set<WatchCallback>();
  const watchUnwatches: Array<ReturnType<typeof vi.fn>> = [];
  const qbankChangedCallbacks = new Set<QbankChangedCallback>();
  const qbankChangedUnlistens: Array<ReturnType<typeof vi.fn>> = [];

  return {
    invoke: vi.fn(),
    dstuGet: vi.fn(),
    watchCallbacks,
    watchUnwatches,
    qbankChangedCallbacks,
    qbankChangedUnlistens,
    watch: vi.fn((_pattern: string, cb: WatchCallback) => {
      watchCallbacks.add(cb);
      const unwatch = vi.fn(() => {
        watchCallbacks.delete(cb);
      });
      watchUnwatches.push(unwatch);
      return unwatch;
    }),
    listen: vi.fn((eventName: string, cb: QbankChangedCallback) => {
      if (eventName !== 'qbank://changed') {
        return Promise.resolve(vi.fn());
      }
      qbankChangedCallbacks.add(cb);
      const unlisten = vi.fn(() => {
        qbankChangedCallbacks.delete(cb);
      });
      qbankChangedUnlistens.push(unlisten);
      return Promise.resolve(unlisten);
    }),
  };
});

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: mocks.listen,
}));

vi.mock('@/dstu', () => ({
  dstu: {
    watch: mocks.watch,
    get: (...args: unknown[]) => mocks.dstuGet(...args),
  },
}));

vi.mock('@/events/learningSync', () => ({
  onLearningSync: () => () => {},
}));

vi.mock('@/services/practice/questionMetadata', () => ({
  saveQuestionMetadata: vi.fn(),
}));

vi.mock('@/debug-panel/debugMasterSwitch', () => ({
  debugLog: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('@/shared/debug/channels/examSheetProcessing', () => ({
  emitExamSheetDebug: vi.fn(),
}));

import { useQuestionBankSession } from '../useQuestionBankSession';

function makeStoreQuestion(id: string) {
  return {
    id,
    content: `Question ${id}`,
    question_type: 'single_choice',
    options: ['A', 'B'],
    answer: 'A',
    explanation: '',
    difficulty: 'medium',
    tags: [],
    status: 'new',
    user_answer: '',
    is_correct: null,
    user_note: '',
    attempt_count: 0,
    correct_count: 0,
    last_attempt_at: null,
    is_favorite: false,
    images: [],
  };
}

function makeStats(total: number) {
  return {
    total_count: total,
    mastered_count: 0,
    review_count: 0,
    in_progress_count: 0,
    new_count: total,
    correct_rate: 0,
  };
}

function makeDstuExamNode(id: string): DstuNode {
  return {
    id,
    name: `Exam ${id}`,
    path: `/exams/${id}`,
    type: 'exam',
    createdAt: 1,
    updatedAt: 1,
  } as DstuNode;
}

function makeImmediateRound(
  scopeId: string,
  questionIds: string[],
  initialResults: Array<{ question_id: string; is_correct: boolean | null }> = [],
  revision = 2,
): ImmediatePractice {
  return {
    id: `round_${scopeId}`,
    scope_id: scopeId,
    question_ids: questionIds,
    revision,
    initialResults,
  } as ImmediatePractice;
}

function emitDstuWatch(event: DstuWatchEvent) {
  for (const cb of [...mocks.watchCallbacks]) {
    cb(event);
  }
}

function emitQbankChanged(payload: { exam_id?: string; reason?: string }) {
  for (const cb of [...mocks.qbankChangedCallbacks]) {
    cb({ payload });
  }
}

function sessionsForExam(examId: string) {
  return Object.values(useQuestionBankStore.getState().practiceSessions).filter(
    (s) => s.examId === examId,
  );
}

describe('useQuestionBankSession purge/delete watch (v3: immediatePractice A3/A4 + conservative /_trash + B12/27)', () => {
  let backendExams: Record<
    string,
    {
      state: 'live' | 'deleted' | 'purged';
      questions: ReturnType<typeof makeStoreQuestion>[];
      stats: ReturnType<typeof makeStats> | null;
      pages?: Array<ReturnType<typeof makeStoreQuestion>[]>;
    }
  >;
  let refreshStatsCalls: string[];
  let listQuestionsCalls: string[];
  let refreshStatsErrors: Array<{ examId: string; error: string }>;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.watchCallbacks.clear();
    mocks.watchUnwatches.length = 0;
    mocks.qbankChangedCallbacks.clear();
    mocks.qbankChangedUnlistens.length = 0;
    useQuestionBankStore.setState({ practiceSessions: {} });
    refreshStatsCalls = [];
    listQuestionsCalls = [];
    refreshStatsErrors = [];

    backendExams = {
      exam_A: {
        state: 'live',
        questions: [makeStoreQuestion('q_a1')],
        stats: makeStats(1),
      },
      exam_B: {
        state: 'live',
        questions: [makeStoreQuestion('q_b1'), makeStoreQuestion('q_b2')],
        pages: [[makeStoreQuestion('q_b1')], [makeStoreQuestion('q_b2')]],
        stats: makeStats(2),
      },
      exam_C: {
        state: 'live',
        questions: [],
        stats: null,
      },
      exam_D: {
        state: 'live',
        questions: [makeStoreQuestion('q_d1'), makeStoreQuestion('q_d2')],
        stats: makeStats(2),
      },
      exam_Live: {
        state: 'live',
        questions: [makeStoreQuestion('q_live1')],
        stats: makeStats(1),
      },
      exam_Empty: {
        state: 'live',
        questions: [],
        stats: null,
      },
    };

    mocks.dstuGet.mockImplementation(async (path: string) => {
      const id = path.replace(/^\/+/, '');
      const entry = backendExams[id];
      if (!entry || entry.state !== 'live') {
        return err(new VfsError(VfsErrorCode.NOT_FOUND, `Not found: ${path}`, true, { path }));
      }
      return ok(makeDstuExamNode(id));
    });

    mocks.invoke.mockImplementation(async (cmd: string, args?: Record<string, any>) => {
      if (cmd === 'qbank_list_questions') {
        const examId = args?.request?.exam_id as string;
        const page = (args?.request?.page as number) || 1;
        listQuestionsCalls.push(examId);
        const entry = backendExams[examId];
        if (!entry || entry.state !== 'live') {
          return { questions: [], total: 0, page: 1, page_size: 50, has_more: false };
        }
        if (entry.pages) {
          const slice = entry.pages[page - 1] ?? [];
          return {
            questions: slice,
            total: entry.questions.length,
            page,
            page_size: 1,
            has_more: page < entry.pages.length,
          };
        }
        return {
          questions: entry.questions,
          total: entry.questions.length,
          page: 1,
          page_size: 50,
          has_more: false,
        };
      }
      if (cmd === 'qbank_get_stats') {
        const examId = args?.examId as string;
        const entry = backendExams[examId];
        return entry?.state === 'live' ? entry.stats : null;
      }
      if (cmd === 'qbank_get_question') {
        const questionId = args?.questionId as string;
        for (const entry of Object.values(backendExams)) {
          if (entry.state !== 'live') continue;
          const found = entry.questions.find((q) => q.id === questionId);
          if (found) return found;
        }
        return null;
      }
      if (cmd === 'qbank_refresh_stats') {
        const examId = args?.examId as string;
        refreshStatsCalls.push(examId);
        const entry = backendExams[examId];
        if (!entry || entry.state === 'purged') {
          const msg = 'FOREIGN KEY constraint failed';
          refreshStatsErrors.push({ examId, error: msg });
          throw new Error(msg);
        }
        if (entry.state === 'deleted') {
          const msg = 'ExamSheet not found';
          refreshStatsErrors.push({ examId, error: msg });
          throw new Error(msg);
        }
        return entry.stats ?? makeStats(0);
      }
      return null;
    });
  });

  it('tracks the newest update for this exam without reloading questions or leaking it across banks', async () => {
    const { result, rerender } = renderHook(({ examId }) => useQuestionBankSession({ examId }), {
      initialProps: { examId: 'exam_A' },
    });
    await waitFor(() => expect(result.current.questions).toHaveLength(1));
    const questions = result.current.questions;
    const renamed = { ...makeDstuExamNode('exam_A'), name: 'Geometry', updatedAt: 3 };
    act(() => {
      emitDstuWatch({ type: 'updated', path: renamed.path, node: renamed });
      emitDstuWatch({ type: 'updated', path: renamed.path, node: makeDstuExamNode('exam_A') });
      emitDstuWatch({ type: 'updated', path: '/exam_B', node: { ...makeDstuExamNode('exam_B'), updatedAt: 4 } });
    });
    expect(result.current.examUpdate).toMatchObject({ name: 'Geometry', updatedAt: 3 });
    expect(result.current.questions).toBe(questions);
    expect(listQuestionsCalls).toEqual(['exam_A']);
    rerender({ examId: 'exam_B' });
    await waitFor(() => expect(result.current.questions).toHaveLength(2));
    expect(result.current.examUpdate).toBeNull();
  });

  it('produces 0 qbank_refresh_stats errors when workbench driver triggers 7 refresh waves after delete/purge (B12/27 HOLD #1)', async () => {
    const hookA = renderHook(() => useQuestionBankSession({ examId: 'exam_A' }));
    const hookLive = renderHook(() => useQuestionBankSession({ examId: 'exam_Live' }));

    await waitFor(() => {
      expect(hookA.result.current.questions).toHaveLength(1);
      expect(hookLive.result.current.questions).toHaveLength(1);
    });

    const ownerAKey = getPracticeSessionKey(hookA.result.current.practiceSessionOwner)!;
    const ownerLiveKey = getPracticeSessionKey(hookLive.result.current.practiceSessionOwner)!;

    backendExams.exam_A = { state: 'deleted', questions: [], stats: null };
    act(() => {
      emitDstuWatch({ type: 'deleted', path: '/exams/exam_A' });
      emitQbankChanged({ exam_id: 'exam_A', reason: 'exam_deleted' });
    });

    await waitFor(() => {
      expect(hookA.result.current.questions).toHaveLength(0);
      expect(hookA.result.current.stats).toBeNull();
    });
    expect(useQuestionBankStore.getState().practiceSessions[ownerAKey]).toBeUndefined();

    await act(async () => {
      await Promise.all([
        hookA.result.current.loadQuestions(),
        hookA.result.current.refreshStats(),
        hookLive.result.current.loadQuestions(),
        hookLive.result.current.refreshStats(),
      ]);
    });

    backendExams.exam_A = { state: 'purged', questions: [], stats: null };
    act(() => {
      emitDstuWatch({ type: 'purged', path: '/_trash/exam_A' });
      emitQbankChanged({ exam_id: 'exam_A', reason: 'exam_purged' });
    });

    for (let wave = 0; wave < 6; wave += 1) {
      await act(async () => {
        await Promise.all([
          hookA.result.current.loadQuestions(),
          hookA.result.current.refreshStats(),
          hookLive.result.current.loadQuestions(),
          hookLive.result.current.refreshStats(),
        ]);
      });
    }

    expect(refreshStatsCalls.filter((id) => id === 'exam_A')).toHaveLength(0);
    expect(refreshStatsErrors).toHaveLength(0);
    expect(hookA.result.current.questions).toHaveLength(0);
    expect(hookA.result.current.stats).toBeNull();
    expect(hookA.result.current.error).toBeNull();
    expect(useQuestionBankStore.getState().practiceSessions[ownerAKey]).toBeUndefined();

    expect(hookLive.result.current.questions).toHaveLength(1);
    expect(hookLive.result.current.stats?.total).toBe(1);
    expect(useQuestionBankStore.getState().practiceSessions[ownerLiveKey]).toBeDefined();

    hookA.unmount();
    hookLive.unmount();
  });

  it('preserves practiceSession and reloadability for a live 0-question empty exam on mount, /_trash, and subsequent import (B12/27 HOLD #2 & Case C)', async () => {
    const hookEmpty = renderHook(() => useQuestionBankSession({ examId: 'exam_Empty' }));

    await waitFor(() => {
      expect(hookEmpty.result.current.isLoading).toBe(false);
    });

    const ownerEmptyKey = getPracticeSessionKey(hookEmpty.result.current.practiceSessionOwner)!;
    expect(hookEmpty.result.current.questions).toHaveLength(0);
    expect(hookEmpty.result.current.stats).toBeNull();
    expect(useQuestionBankStore.getState().practiceSessions[ownerEmptyKey]).toBeDefined();

    act(() => {
      emitDstuWatch({ type: 'purged', path: '/_trash' });
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useQuestionBankStore.getState().practiceSessions[ownerEmptyKey]).toBeDefined();

    backendExams.exam_Empty = {
      state: 'live',
      questions: [makeStoreQuestion('q_new_1')],
      stats: makeStats(1),
    };
    await act(async () => {
      await Promise.all([
        hookEmpty.result.current.loadQuestions(),
        hookEmpty.result.current.refreshStats(),
      ]);
    });
    expect(hookEmpty.result.current.questions).toHaveLength(1);
    expect(hookEmpty.result.current.stats?.total).toBe(1);
    expect(useQuestionBankStore.getState().practiceSessions[ownerEmptyKey]?.questionIds).toEqual(['q_new_1']);

    // Now purge exam_Empty and verify 7 waves trigger 0 refreshStats/listQuestions and 0 errors
    listQuestionsCalls.length = 0;
    refreshStatsCalls.length = 0;
    backendExams.exam_Empty = { state: 'purged', questions: [], stats: null };
    act(() => {
      emitQbankChanged({ exam_id: 'exam_Empty', reason: 'exam_purged' });
    });
    for (let i = 0; i < 7; i += 1) {
      await act(async () => {
        await Promise.all([
          hookEmpty.result.current.loadQuestions(),
          hookEmpty.result.current.refreshStats(),
        ]);
      });
    }
    expect(listQuestionsCalls).toHaveLength(0);
    expect(refreshStatsCalls).toHaveLength(0);
    expect(refreshStatsErrors).toHaveLength(0);
    expect(sessionsForExam('exam_Empty')).toHaveLength(0);

    hookEmpty.unmount();
  });

  it('Case A1/A2/A3: after purging exam_A, switching to multi-page exam_B, empty exam_C, or immediatePractice exam_D immediately creates practiceSession', async () => {
    const roundD = makeImmediateRound(
      'exam_D',
      ['q_d1', 'q_d2'],
      [{ question_id: 'q_d1', is_correct: true }],
      5,
    );

    const hook = renderHook(
      ({ examId, immediatePractice }: { examId: string | null; immediatePractice?: ImmediatePractice | null }) =>
        useQuestionBankSession({ examId, immediatePractice }),
      { initialProps: { examId: 'exam_A', immediatePractice: null as ImmediatePractice | null } },
    );

    await waitFor(() => expect(hook.result.current.questions).toHaveLength(1));

    // Purge exam_A
    backendExams.exam_A = { state: 'purged', questions: [], stats: null };
    act(() => {
      emitDstuWatch({ type: 'purged', path: '/_trash/exam_A' });
    });
    await waitFor(() => expect(hook.result.current.questions).toHaveLength(0));
    expect(sessionsForExam('exam_A')).toHaveLength(0);

    // Case A3: switch directly to exam_D with immediatePractice roundD (stable question_ids reference)
    hook.rerender({ examId: 'exam_D', immediatePractice: roundD });
    await waitFor(() => {
      expect(hook.result.current.questions.map((q) => q.id)).toEqual(['q_d1', 'q_d2']);
    });
    const dSessions = sessionsForExam('exam_D');
    expect(dSessions).toHaveLength(1);
    expect(dSessions[0].questionIds).toEqual(['q_d1', 'q_d2']);
    expect(dSessions[0].answeredIds).toEqual(['q_d1']);
    expect(dSessions[0].answeredResults).toEqual({ q_d1: true });

    // Purge exam_D, then Case A1: switch to multi-page exam_B
    backendExams.exam_D = { state: 'purged', questions: [], stats: null };
    act(() => {
      emitQbankChanged({ exam_id: 'exam_D', reason: 'exam_purged' });
    });
    expect(sessionsForExam('exam_D')).toHaveLength(0);

    hook.rerender({ examId: 'exam_B', immediatePractice: null });
    await waitFor(() => {
      expect(hook.result.current.questions.map((q) => q.id)).toEqual(['q_b1', 'q_b2']);
      expect(hook.result.current.stats?.total).toBe(2);
    });
    expect(sessionsForExam('exam_B')).toHaveLength(1);
    await act(async () => {
      await hook.result.current.refreshStats();
      await hook.result.current.refreshQuestion('q_b1');
    });
    expect(refreshStatsCalls).toContain('exam_B');

    // Purge exam_B, then Case A2: switch to 0-question live exam_C
    backendExams.exam_B = { state: 'purged', questions: [], stats: null };
    act(() => {
      emitQbankChanged({ exam_id: 'exam_B', reason: 'exam_purged' });
    });
    hook.rerender({ examId: 'exam_C', immediatePractice: null });
    await waitFor(() => expect(hook.result.current.isLoading).toBe(false));
    expect(sessionsForExam('exam_C')).toHaveLength(1);

    hook.unmount();
  });

  it('Case A4 & A5: rebuilds practiceSession on restored event for both immediatePractice exam and 0-question empty exam', async () => {
    const roundA = makeImmediateRound(
      'exam_A',
      ['q_a1'],
      [{ question_id: 'q_a1', is_correct: false }],
      3,
    );

    const hookA = renderHook(() => useQuestionBankSession({ examId: 'exam_A', immediatePractice: roundA }));
    const hookEmpty = renderHook(() => useQuestionBankSession({ examId: 'exam_Empty' }));

    await waitFor(() => {
      expect(hookA.result.current.questions).toHaveLength(1);
      expect(hookEmpty.result.current.isLoading).toBe(false);
    });
    expect(sessionsForExam('exam_A')).toHaveLength(1);
    expect(sessionsForExam('exam_Empty')).toHaveLength(1);

    // Delete both exams
    backendExams.exam_A = { state: 'deleted', questions: [], stats: null };
    backendExams.exam_Empty = { state: 'deleted', questions: [], stats: null };
    act(() => {
      emitDstuWatch({ type: 'deleted', path: '/exam_A' });
      emitDstuWatch({ type: 'deleted', path: '/exam_Empty' });
    });
    await waitFor(() => expect(hookA.result.current.questions).toHaveLength(0));
    expect(sessionsForExam('exam_A')).toHaveLength(0);
    expect(sessionsForExam('exam_Empty')).toHaveLength(0);

    // Restore both exams (roundA reference stays identical!)
    backendExams.exam_A = { state: 'live', questions: [makeStoreQuestion('q_a1')], stats: makeStats(1) };
    backendExams.exam_Empty = { state: 'live', questions: [], stats: null };
    act(() => {
      emitDstuWatch({ type: 'restored', path: '/exam_A' });
      emitDstuWatch({ type: 'restored', path: '/exam_Empty' });
    });

    await waitFor(() => {
      expect(hookA.result.current.questions).toHaveLength(1);
      expect(sessionsForExam('exam_A')).toHaveLength(1);
      expect(sessionsForExam('exam_Empty')).toHaveLength(1);
    });
    expect(sessionsForExam('exam_A')[0].answeredIds).toEqual(['q_a1']);
    expect(sessionsForExam('exam_A')[0].answeredResults).toEqual({ q_a1: false });

    hookA.unmount();
    hookEmpty.unmount();
  });

  it('Case B1 & B2: /_trash conservatively preserves live exam with 0 extra qbank_list_questions when dstu.get returns IO_ERROR or rejects', async () => {
    const hookLive = renderHook(() => useQuestionBankSession({ examId: 'exam_Live' }));
    await waitFor(() => expect(hookLive.result.current.questions).toHaveLength(1));

    listQuestionsCalls.length = 0;
    // B1: non-NOT_FOUND VfsError (IO_ERROR)
    mocks.dstuGet.mockResolvedValueOnce(
      err(new VfsError(VfsErrorCode.IO_ERROR, 'disk busy', true, { path: '/exam_Live' })),
    );
    act(() => {
      emitDstuWatch({ type: 'purged', path: '/_trash' });
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(listQuestionsCalls).toHaveLength(0);
    expect(hookLive.result.current.questions).toHaveLength(1);
    expect(hookLive.result.current.error).toBeNull();
    expect(sessionsForExam('exam_Live')).toHaveLength(1);

    // B2: dstu.get promise rejects (IPC timeout)
    mocks.dstuGet.mockRejectedValueOnce(new Error('IPC timeout'));
    act(() => {
      emitDstuWatch({ type: 'purged', path: '/_trash' });
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(listQuestionsCalls).toHaveLength(0);
    expect(hookLive.result.current.questions).toHaveLength(1);
    expect(hookLive.result.current.error).toBeNull();
    expect(sessionsForExam('exam_Live')).toHaveLength(1);

    // Live exam remains fully usable afterward
    await act(async () => {
      await hookLive.result.current.refreshStats();
    });
    expect(refreshStatsCalls).toContain('exam_Live');
    expect(refreshStatsErrors).toHaveLength(0);

    hookLive.unmount();
  });

  it('Case D1 & D2 + /_trash dirty purge + unmount zero listener leaks', async () => {
    const hookA = renderHook(() => useQuestionBankSession({ examId: 'exam_A' }));
    await waitFor(() => expect(hookA.result.current.questions).toHaveLength(1));

    // D1: in-flight loadQuestions & refreshStats truncated by exam_purged then late resolve
    let resolveLateList!: (v: unknown) => void;
    let resolveLateStats!: (v: unknown) => void;
    mocks.invoke.mockImplementationOnce(
      () => new Promise((resolve) => { resolveLateList = resolve; }),
    );
    mocks.invoke.mockImplementationOnce(
      () => Promise.resolve(makeStats(99)),
    );
    mocks.invoke.mockImplementationOnce(
      () => new Promise((resolve) => { resolveLateStats = resolve; }),
    );

    const pLoad = hookA.result.current.loadQuestions();
    const pStats = hookA.result.current.refreshStats();

    backendExams.exam_A = { state: 'purged', questions: [], stats: null };
    act(() => {
      emitQbankChanged({ exam_id: 'exam_A', reason: 'exam_purged' });
    });

    await act(async () => {
      resolveLateList({
        questions: [makeStoreQuestion('stale_q')],
        total: 99,
        page: 1,
        page_size: 50,
        has_more: false,
      });
      resolveLateStats(makeStats(99));
      await Promise.all([pLoad, pStats]);
    });

    expect(hookA.result.current.questions).toHaveLength(0);
    expect(hookA.result.current.stats).toBeNull();
    expect(hookA.result.current.error).toBeNull();
    expect(hookA.result.current.isLoading).toBe(false);
    expect(sessionsForExam('exam_A')).toHaveLength(0);

    // D2: restore then trigger in-flight reject truncated by exam_purged
    backendExams.exam_A = { state: 'live', questions: [makeStoreQuestion('q_a1')], stats: makeStats(1) };
    act(() => {
      emitDstuWatch({ type: 'restored', path: '/exam_A' });
    });
    await waitFor(() => expect(hookA.result.current.questions).toHaveLength(1));

    let rejectLateStats!: (e: Error) => void;
    mocks.invoke.mockImplementationOnce(
      () => new Promise((_res, rej) => { rejectLateStats = rej; }),
    );
    const pRejectStats = hookA.result.current.refreshStats();
    backendExams.exam_A = { state: 'purged', questions: [], stats: null };
    act(() => {
      emitQbankChanged({ exam_id: 'exam_A', reason: 'exam_purged' });
    });
    await act(async () => {
      rejectLateStats(new Error('FOREIGN KEY constraint failed'));
      await pRejectStats;
    });
    expect(hookA.result.current.error).toBeNull();
    expect(sessionsForExam('exam_A')).toHaveLength(0);

    // Unmount cleans up all listeners cleanly (including late-resolving listen)
    hookA.unmount();
    expect(mocks.watchUnwatches[0]).toHaveBeenCalledTimes(1);
    expect(mocks.qbankChangedUnlistens[0]).toHaveBeenCalledTimes(1);
    expect(mocks.watchCallbacks.size).toBe(0);
    expect(mocks.qbankChangedCallbacks.size).toBe(0);

    const lateUnlisten = vi.fn();
    let resolveListen: ((fn: () => void) => void) | null = null;
    mocks.listen.mockImplementationOnce(
      () => new Promise<() => void>((resolve) => { resolveListen = resolve; }),
    );
    const quickHook = renderHook(() => useQuestionBankSession({ examId: 'exam_Live' }));
    quickHook.unmount();
    await act(async () => {
      resolveListen?.(lateUnlisten);
      await Promise.resolve();
    });
    expect(lateUnlisten).toHaveBeenCalledTimes(1);
  });

  it('Case E4: late async dstu.get(NOT_FOUND) after hook1 unmount never destroys hook2 live practiceSession on the same exam', async () => {
    let resolveStaleGet!: (v: unknown) => void;
    mocks.dstuGet.mockImplementationOnce(
      () => new Promise((resolve) => { resolveStaleGet = resolve; }),
    );

    const hook1 = renderHook(() => useQuestionBankSession({ examId: 'exam_A' }));
    await waitFor(() => expect(hook1.result.current.questions).toHaveLength(1));

    // Trigger /_trash on hook1 while dstu.get is still pending, then unmount hook1.
    act(() => {
      emitDstuWatch({ type: 'purged', path: '/_trash' });
    });
    hook1.unmount();

    // Mount a fresh hook2 on the live exam_A and establish its live practiceSession.
    const hook2 = renderHook(() => useQuestionBankSession({ examId: 'exam_A' }));
    await waitFor(() => {
      expect(hook2.result.current.questions).toHaveLength(1);
      expect(sessionsForExam('exam_A')).toHaveLength(1);
    });

    // Now hook1's stale dstu.get resolves late with NOT_FOUND — MUST be ignored!
    await act(async () => {
      resolveStaleGet(err(new VfsError(VfsErrorCode.NOT_FOUND, 'stale not found', true, { path: '/exam_A' })));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sessionsForExam('exam_A')).toHaveLength(1);
    expect(hook2.result.current.questions).toHaveLength(1);
    hook2.unmount();
  });

  it('Case E2b: duplicate/late restored event on a live immediatePractice exam never wipes in-progress answers', async () => {
    const roundD = makeImmediateRound(
      'exam_D',
      ['q_d1', 'q_d2'],
      [{ question_id: 'q_d1', is_correct: true }],
      1,
    );

    const hook = renderHook(() => useQuestionBankSession({ examId: 'exam_D', immediatePractice: roundD }));
    await waitFor(() => expect(hook.result.current.questions).toHaveLength(2));

    const owner = hook.result.current.practiceSessionOwner!;
    act(() => {
      useQuestionBankStore.getState().recordPracticeSessionAnswer(owner, 'q_d2', true);
    });
    expect(sessionsForExam('exam_D')[0].answeredResults).toEqual({ q_d1: true, q_d2: true });

    // Receive duplicate/late restored event while exam_D is live and session exists.
    act(() => {
      emitDstuWatch({ type: 'restored', path: '/exam_D' });
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sessionsForExam('exam_D')).toHaveLength(1);
    expect(sessionsForExam('exam_D')[0].answeredResults).toEqual({ q_d1: true, q_d2: true });
    hook.unmount();
  });

  it('B12/32: fixed immediatePractice round preserves revision & D1 progress across soft-delete + restore so D2 submits with revision=1 without QBANK_CONFLICT', async () => {
    const roundD = makeImmediateRound('exam_D', ['q_d1', 'q_d2'], [], 0);
    let serverRevision = 0;
    const submittedRevisions: number[] = [];

    const baseInvokeImpl = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd: string, args?: Record<string, any>) => {
      if (cmd === 'qbank_submit_answer') {
        const req = args?.request as {
          question_id: string;
          user_answer: string;
          immediate_practice?: { revision: number };
        };
        const sentRev = req.immediate_practice?.revision;
        if (typeof sentRev === 'number') {
          submittedRevisions.push(sentRev);
          if (sentRev !== serverRevision) {
            throw new Error(`QBANK_CONFLICT: expected revision ${serverRevision}, got ${sentRev}`);
          }
          serverRevision += 1;
        }
        const q = backendExams.exam_D.questions.find((item) => item.id === req.question_id)!;
        const updatedQ = { ...q, user_answer: req.user_answer, is_correct: true, attempt_count: 1, correct_count: 1 };
        return {
          is_correct: true,
          correct_answer: 'A',
          needs_manual_grading: false,
          message: 'ok',
          submission_id: `sub_${req.question_id}`,
          updated_question: updatedQ,
          updated_stats: backendExams.exam_D.stats!,
        };
      }
      return baseInvokeImpl(cmd, args);
    });

    const hook = renderHook(() => useQuestionBankSession({ examId: 'exam_D', immediatePractice: roundD }));
    await waitFor(() => expect(hook.result.current.questions).toHaveLength(2));

    // 1. Answer D1 at revision=0 -> serverRevision advances to 1, store records D1.
    const owner = hook.result.current.practiceSessionOwner!;
    await act(async () => {
      await hook.result.current.submitAnswer('q_d1', 'A', undefined, 12);
      useQuestionBankStore.getState().recordPracticeSessionAnswer(owner, 'q_d1', true);
    });
    expect(submittedRevisions).toEqual([0]);
    expect(sessionsForExam('exam_D')[0].answeredIds).toEqual(['q_d1']);

    // 2. Soft-delete exam_D (both dstu.watch and qbank://changed fire) -> session released.
    backendExams.exam_D = { ...backendExams.exam_D, state: 'deleted' };
    act(() => {
      emitDstuWatch({ type: 'deleted', path: '/exams/exam_D' });
      emitQbankChanged({ exam_id: 'exam_D', reason: 'exam_deleted' });
    });
    expect(sessionsForExam('exam_D')).toHaveLength(0);

    // 3. Restore exam_D while parent still holds the original revision=0 roundD prop.
    backendExams.exam_D = { ...backendExams.exam_D, state: 'live' };
    act(() => {
      emitDstuWatch({ type: 'restored', path: '/exams/exam_D' });
    });
    await waitFor(() => {
      expect(hook.result.current.questions).toHaveLength(2);
      expect(sessionsForExam('exam_D')).toHaveLength(1);
    });

    // D1 answered progress MUST be restored without regressing to empty.
    expect(sessionsForExam('exam_D')[0].answeredIds).toEqual(['q_d1']);
    expect(sessionsForExam('exam_D')[0].answeredResults).toEqual({ q_d1: true });

    // 4. Submit D2 -> MUST send revision=1 (zero QBANK_CONFLICT), completing 2/2.
    await act(async () => {
      await hook.result.current.submitAnswer('q_d2', 'A', undefined, 15);
      useQuestionBankStore.getState().recordPracticeSessionAnswer(owner, 'q_d2', true);
    });
    expect(submittedRevisions).toEqual([0, 1]);
    expect(sessionsForExam('exam_D')[0].answeredIds).toEqual(['q_d1', 'q_d2']);
    expect(hook.result.current.error).toBeNull();

    hook.unmount();
  });
});
