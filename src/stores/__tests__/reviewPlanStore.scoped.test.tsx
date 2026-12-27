import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useReviewPlanStore, useReviewViewStore } from '../reviewPlanStore';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

beforeEach(() => { invoke.mockReset(); });

it('keeps queues, statistics, plans and history in their owning view during interleaved loads', async () => {
  const pending = new Map<string, (value: unknown) => void>();
  invoke.mockImplementation((command, { examId }) => new Promise(resolve => {
    pending.set(`${examId}:${command}`, resolve);
  }));
  const session = useReviewPlanStore.getState().session;
  const view = renderHook(() => ({ a: useReviewViewStore('A'), b: useReviewViewStore('B') }));
  const load = (id: string, store: typeof view.result.current.a) => Promise.all([
    store.loadDueReviews(id), store.loadStats(id), store.loadAllPlans(id),
    store.loadCalendarData('2026-12-01', '2026-12-31', id),
  ]);
  let done: Promise<unknown>;
  act(() => {
    done = Promise.all([load('A', view.result.current.a), load('B', view.result.current.b)]);
  });
  const plans = [1, 2, 3].map(i => ({ id: `p${i}`, exam_id: 'A', question_id: `q${i}` }));
  const dayA = { date: '2026-12-12', count: 121 };
  const dayB = { date: '2026-12-15', count: 177 };
  await act(async () => {
    pending.get('B:review_plan_get_due')!({ plans: [] });
    pending.get('A:review_plan_get_stats')!({ exam_id: 'A', total_plans: 3 });
    pending.get('B:review_plan_list_by_exam')!({ plans: [] });
    pending.get('A:review_plan_get_calendar_data')!([dayA]);
  });
  expect(view.result.current.a.isLoading).toBe(true);
  expect(view.result.current.b.calendarLoading).toBe(true);
  await act(async () => {
    pending.get('A:review_plan_get_due')!({ plans });
    pending.get('B:review_plan_get_stats')!({ exam_id: 'B', total_plans: 0 });
    pending.get('A:review_plan_list_by_exam')!({ plans });
    pending.get('B:review_plan_get_calendar_data')!([dayB]);
    await done;
  });
  expect(view.result.current.a).toMatchObject({
    dueReviews: plans, allPlans: plans, stats: { exam_id: 'A', total_plans: 3 },
    calendarData: [dayA], isLoading: false, calendarLoading: false,
  });
  expect(view.result.current.b).toMatchObject({
    dueReviews: [], allPlans: [], stats: { exam_id: 'B', total_plans: 0 },
    calendarData: [dayB], isLoading: false, calendarLoading: false,
  });
  expect(useReviewPlanStore.getState().session).toBe(session);
});

it.each([
  ['loadDueReviews', 'loadAllPlans'],
  ['loadAllPlans', 'loadDueReviews'],
] as const)('stays busy when %s finishes before %s', async (first, second) => {
  const slow = Promise.withResolvers<unknown>();
  const page = { plans: [{ id: 'reviewing', exam_id: 'A' }], total: 1, has_more: false };
  invoke.mockResolvedValueOnce(page).mockReturnValueOnce(slow.promise);
  const { result } = renderHook(() => useReviewViewStore('A'));
  let remaining!: Promise<void>;
  await act(async () => {
    const done = result.current[first]('A');
    remaining = result.current[second]('A');
    await done;
  });
  expect(result.current.isLoading).toBe(true);
  await act(async () => {
    slow.resolve(page);
    await remaining;
  });
  expect(result.current).toMatchObject({ isLoading: false, dueReviews: page.plans, allPlans: page.plans });
});

it('keeps the other list busy when a filtered read fails and clears pending work on exam change', async () => {
  const all = Promise.withResolvers<unknown>();
  const failure = new Error('filter failed');
  invoke.mockReturnValueOnce(all.promise).mockRejectedValueOnce(failure);
  const { result } = renderHook(() => useReviewViewStore('A'));
  let allRead!: Promise<void>;
  await act(async () => {
    allRead = result.current.loadAllPlans('A');
    await expect(result.current.loadDueReviewsWithFilter({ exam_id: 'A' })).rejects.toBe(failure);
  });
  expect(result.current).toMatchObject({ isLoading: true, error: expect.stringContaining('filter failed') });
  act(() => result.current.setCurrentExam('B'));
  expect(result.current).toMatchObject({ isLoading: false, calendarLoading: false, error: null });
  await act(async () => {
    all.resolve({ plans: [{ id: 'old' }], total: 1, has_more: false });
    await allRead;
  });
  expect(result.current).toMatchObject({ currentExamId: 'B', isLoading: false, allPlans: [] });
});

it('only shares a due read while its date filter is still current', async () => {
  const old = Promise.withResolvers<unknown>();
  const other = Promise.withResolvers<unknown>();
  const fresh = { plans: [{ id: 'fresh' }], total: 1, has_more: false };
  invoke.mockReturnValueOnce(old.promise).mockReturnValueOnce(other.promise).mockResolvedValueOnce(fresh);
  const { result } = renderHook(() => useReviewViewStore('A'));
  await act(async () => {
    const { loadDueReviews } = result.current;
    const first = loadDueReviews('A', '2026-12-01');
    const second = loadDueReviews('A', '2026-12-02');
    const current = loadDueReviews('A', '2026-12-01');
    const duplicate = loadDueReviews('A', '2026-12-01');
    old.resolve({ plans: [{ id: 'old' }], total: 1, has_more: false });
    other.resolve({ plans: [], total: 0, has_more: false });
    await Promise.all([first, second, current, duplicate]);
  });
  expect(invoke).toHaveBeenCalledTimes(3);
  expect(result.current).toMatchObject({ dueReviews: fresh.plans, isLoading: false });
});

it('starts a changed exam in a loading state and does not reuse an earlier failure', async () => {
  invoke.mockRejectedValueOnce(new Error('offline'));
  const { result, rerender } = renderHook(id => useReviewViewStore(id), { initialProps: 'A' });
  await act(() => result.current.loadDueReviews('A'));
  expect(result.current.error).toContain('offline');
  rerender('B');
  expect(result.current).toMatchObject({ currentExamId: 'B', isLoading: true, error: null, stats: null });
});

it('keeps date filters and rejects stale follow-up pages after the exam changes', async () => {
  let release!: (page: unknown) => void;
  const page = { plans: [{ id: 'onlyA', exam_id: 'A' }], has_more: true, total: 3 };
  invoke.mockResolvedValueOnce(page)
    .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
    .mockResolvedValueOnce({ plans: [], total: 0, has_more: false });
  const { result } = renderHook(() => useReviewViewStore('A'));
  let first!: Promise<void>;
  await act(async () => { first = result.current.loadDueReviews('A', '2026-12-31'); });
  expect(invoke).toHaveBeenLastCalledWith('review_plan_get_due_with_filter', {
    filter: { exam_id: 'A', until_date: '2026-12-31', offset: 1, limit: 500 },
  });
  expect(result.current).toMatchObject({ isLoading: true, dueReviews: [] });
  await act(async () => {
    result.current.setCurrentExam('B');
    await result.current.loadDueReviews('B');
    release(page);
    await first;
  });
  expect(invoke).toHaveBeenCalledTimes(3);
  expect(result.current).toMatchObject({ isLoading: false, currentExamId: 'B', dueReviews: [] });
});

it('reports a failed second page and retries from the start without a partial queue', async () => {
  const first = { plans: [{ id: '1' }], has_more: true, total: 2 };
  invoke.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(first).mockResolvedValueOnce({ plans: [{ id: '2' }], has_more: false, total: 2 });
  const { result } = renderHook(() => useReviewViewStore('A'));
  await act(() => result.current.loadDueReviews('A'));
  expect(result.current).toMatchObject({ dueReviews: [], isLoading: false, error: expect.stringContaining('offline') });
  await act(() => result.current.loadDueReviews('A'));
  expect(result.current).toMatchObject({ dueReviews: [{ id: '1' }, { id: '2' }], isLoading: false, error: null });
});

it.each(['suspendPlan', 'resumePlan'] as const)(
  'refreshes the full queue and stats after %s while an earlier page is pending',
  async action => {
    const plans = Array.from({ length: 501 }, (_, n) => ({
      id: 'p' + (n + 1), question_id: 'q' + (n + 1), exam_id: 'A',
    }));
    const suspended = action === 'suspendPlan';
    const fresh = suspended ? plans.slice(1) : plans;
    let changed = false;
    let finish!: (value: unknown) => void;
    invoke.mockImplementation(async (command: string) => {
      if (command === 'review_plan_get_due') {
        const due = changed ? fresh : plans;
        return { plans: due.slice(0, 500), total: due.length, has_more: due.length > 500 };
      }
      if (command === 'review_plan_get_due_with_filter') {
        if (!changed) return new Promise(resolve => { finish = resolve; });
        return { plans: fresh.slice(500), total: fresh.length, has_more: false };
      }
      if (command === 'review_plan_refresh_stats') return { exam_id: 'A', suspended_count: Number(suspended) };
      if (command === (suspended ? 'review_plan_suspend' : 'review_plan_resume')) {
        changed = true;
        return { ...plans[0], status: suspended ? 'suspended' : 'reviewing' };
      }
      throw new Error(command);
    });
    const { result } = renderHook(() => useReviewViewStore('A'));
    let pending!: Promise<void>;
    await act(async () => { pending = result.current.loadDueReviews('A'); });
    await act(async () => { await result.current[action]('p1'); });
    expect(result.current.dueReviews).toEqual(fresh);
    await act(async () => {
      finish({ plans: [], total: 500, has_more: false });
      await pending;
    });
    expect(result.current.dueReviews).toEqual(fresh);
    expect(result.current.stats?.suspended_count).toBe(Number(suspended));
    expect(result.current).toMatchObject({ isProcessing: false, isLoading: false, error: null });
  }
);

it('submits the displayed revisions and requeues Again with the refreshed question and previews', async () => {
  const plan = { id: 'p', question_id: 'q', exam_id: 'e', updated_at: 'p1' };
  const question = { id: 'q', content: '2 + 3', updated_at: 'q1', question_type: 'short_answer', tags: [] };
  const updated = { ...plan, updated_at: 'p2' };
  const fresh = { ...updated, rating_previews: { again: { interval_minutes: 10 } } };
  const store = useReviewPlanStore.getState();
  store.startSession([{ plan: plan as import('../reviewPlanStore').ReviewPlan, question }], 'e');
  try {
    invoke.mockResolvedValueOnce({ plan: fresh, passed: false, question_updated_at: 'q2' });
    await store.submitReview(0, '4');
    expect(invoke).toHaveBeenCalledWith('review_plan_process', expect.objectContaining({
      planId: 'p', quality: 0, expectedUpdatedAt: 'p1', expectedQuestionUpdatedAt: 'q1',
    }));
    expect(store.getCurrentItem()).toMatchObject({ plan: fresh, question: { updated_at: 'q2' } });
    invoke.mockRejectedValueOnce(new Error('REVIEW_CONFLICT'));
    await expect(store.submitReview(5, '5')).rejects.toThrow('REVIEW_CONFLICT');
    expect(invoke).toHaveBeenLastCalledWith('review_plan_process', expect.objectContaining({
      expectedUpdatedAt: 'p2', expectedQuestionUpdatedAt: 'q2',
    }));
    expect(useReviewPlanStore.getState().session).toMatchObject({ completedCount: 1, currentIndex: 1 });
    invoke.mockResolvedValueOnce({ ...updated, status: 'suspended' }).mockResolvedValueOnce(question);
    expect(await store.reloadCurrentReview()).toBe(false);
    invoke.mockResolvedValueOnce(updated).mockResolvedValueOnce({ ...question, content: '2 + 4', updated_at: 'q3' });
    expect(await store.reloadCurrentReview()).toBe(true);
    expect(store.getCurrentItem()).toMatchObject({ question: { content: '2 + 4', updated_at: 'q3' } });
    expect(useReviewPlanStore.getState().session).toMatchObject({ completedCount: 1, currentIndex: 1 });
    invoke.mockResolvedValueOnce({ ...updated, updated_at: 'late' })
      .mockResolvedValueOnce({ ...question, content: 'stale' });
    const late = store.reloadCurrentReview();
    store.startSession([{ plan: plan as import('../reviewPlanStore').ReviewPlan, question }], 'e');
    expect(await late).toBe(false);
    expect(store.getCurrentItem()).toMatchObject({ question: { updated_at: 'q1' } });
    invoke.mockResolvedValueOnce({ plan: fresh, passed: true });
    await store.submitReview(5, '5');
    const { session } = useReviewPlanStore.getState();
    expect(session.queue).toHaveLength(1);
    expect(session.queue[0].plan).toEqual(fresh);
    store.startSession(session.queue, 'e');
    invoke.mockResolvedValueOnce({ plan: { ...updated, updated_at: 'p3' }, passed: true });
    await store.submitReview(4, '5');
    expect(invoke).toHaveBeenLastCalledWith('review_plan_process', expect.objectContaining({
      expectedUpdatedAt: 'p2', expectedQuestionUpdatedAt: 'q1',
    }));
  } finally {
    store.endSession();
  }
});
