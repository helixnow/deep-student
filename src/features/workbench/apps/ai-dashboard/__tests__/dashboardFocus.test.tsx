import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { reconcileStudyWindow } from '@/components/LearningHeatmap/studyTimeReconciliation';
import { formatLocalDateYmd } from '@/hooks/useLearningHeatmap';
import { useDashboardInsights } from '../useDashboardInsights';

const invoke = vi.hoisted(() => vi.fn());
const events = vi.hoisted(() => new Map<string, (event: { payload: { action: string } }) => void>());
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, handler: (event: { payload: { action: string } }) => void) => {
    events.set(name, handler);
    return () => events.delete(name);
  },
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/api/llmUsageApi', () => ({ LlmUsageApi: { getSummary: async () => null } }));
vi.mock('@/features/todo/api', () => ({ getTodoStatsOverview: async () => null }));
vi.mock('../../system/todoAgendaSource', () => ({ readTodoCompletion: async () => null }));

const now = new Date();
const today = formatLocalDateYmd(now);
const yesterday = formatLocalDateYmd(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
const reads = (cmd: string) => invoke.mock.calls.filter(([name]) => name === cmd).length;
const saved = () => window.dispatchEvent(new Event('pomodoro:record-saved'));
const todo = (action: string) => events.get('todo://changed')?.({ payload: { action } });
let focus: number;

beforeEach(() => {
  focus = 240;
  invoke.mockReset().mockImplementation(async (cmd: string) => {
    if (cmd === 'pomodoro_stats_overview') {
      return { daily: [{ date: yesterday, focusSeconds: focus, completedCount: Number(focus > 0) }] };
    }
    if (cmd === 'get_learning_heatmap') return [
      { date: yesterday, studySeconds: Math.max(13, focus), count: Number(focus > 0) },
      { date: today, studySeconds: 11, count: 0 },
    ];
    if (cmd === 'fsrs_get_review_statistics') return { dailyReviews: [] };
    throw new Error(cmd);
  });
});

async function mount() {
  const agenda = { items: [], lists: [], updatedAt: 1, isLoading: false, error: null };
  const view = renderHook((visible) => useDashboardInsights(7, visible, agenda), { initialProps: true });
  const totals = () => {
    const { range, heatmap, pomodoro } = view.result.current;
    return reconcileStudyWindow({ ...range, maxDays: 7, heatmapData: heatmap.data, pomodoroDaily: pomodoro.value });
  };
  await act(async () => {});
  expect(totals()).toMatchObject({ studySeconds: 251, totalActivities: 1 });
  return { ...view, totals };
}

it('refreshes a finished task outside the pending agenda and coalesces duplicate updates', async () => {
  const view = await mount();
  focus = 0;
  await act(async () => { todo('create'); });
  expect(reads('get_learning_heatmap')).toBe(1);
  await act(async () => { todo('update'); todo('update'); });
  expect(view.totals()).toMatchObject({ studySeconds: 24, totalActivities: 0 });
  expect(reads('get_learning_heatmap')).toBe(2);
  expect(reads('pomodoro_stats_overview')).toBe(2);
});

it('replaces focus duration even when the task and completion count are unchanged', async () => {
  const view = await mount();
  focus = 60;
  await act(async () => { todo('update'); });
  expect(view.totals()).toMatchObject({ studySeconds: 71, totalActivities: 1 });
});

it('keeps the fresh heatmap visible while the deleted focus record is being rechecked', async () => {
  const view = await mount();
  const delay = Promise.withResolvers<void>();
  const read = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (cmd: string) => {
    if (cmd === 'pomodoro_stats_overview') await delay.promise;
    return read(cmd);
  });
  focus = 0;
  await act(async () => { todo('update'); });
  expect(view.result.current.pomodoro.value).toBeUndefined();
  expect(view.totals()).toMatchObject({ studySeconds: 24, totalActivities: 0 });
  await act(async () => delay.resolve());
  expect(view.result.current.pomodoro.value?.[0].completedCount).toBe(0);
});

it('keeps the new focus data and excludes a failed heatmap until retry succeeds', async () => {
  const view = await mount();
  const read = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (cmd: string) => {
    if (cmd === 'get_learning_heatmap') throw new Error('heatmap unavailable');
    return read(cmd);
  });
  focus = 60;
  await act(async () => { todo('update'); });
  expect(view.result.current.heatmap.error).toBeTruthy();
  expect(view.totals()).toMatchObject({ studySeconds: 60, totalActivities: 1 });
  invoke.mockImplementation(read);
  focus = 0;
  await act(async () => view.result.current.heatmap.refresh());
  expect(view.result.current.heatmap.error).toBeNull();
  expect(view.totals()).toMatchObject({ studySeconds: 24, totalActivities: 0 });
});

it('pairs manual and silent heatmap refreshes with focus reads, even without a linked task', async () => {
  const view = await mount();
  focus = 0;
  await act(async () => view.result.current.heatmap.refresh());
  expect(view.totals()).toMatchObject({ studySeconds: 24, totalActivities: 0 });
  focus = 240;
  await act(async () => { saved(); saved(); });
  expect(view.totals().studySeconds).toBe(251);
  focus = 0;
  await act(async () => { window.dispatchEvent(new Event('study-time:flushed')); });
  expect(view.totals()).toMatchObject({ studySeconds: 24, totalActivities: 0 });
  expect(reads('get_learning_heatmap')).toBe(4);
  expect(reads('pomodoro_stats_overview')).toBe(4);
  expect(reads('fsrs_get_review_statistics')).toBe(1);
});

it('ignores both stale responses when an older refresh finishes last', async () => {
  const view = await mount();
  const late = Promise.withResolvers<void>();
  const read = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (cmd: string) => {
    const reply = read(cmd);
    await late.promise;
    return reply;
  });
  await act(async () => { saved(); });
  expect(reads('pomodoro_stats_overview')).toBe(2);
  expect(reads('get_learning_heatmap')).toBe(2);
  invoke.mockImplementation(read);
  focus = 0;
  await act(async () => { saved(); });
  expect(view.totals()).toMatchObject({ studySeconds: 24, totalActivities: 0 });
  await act(async () => late.resolve());
  expect(view.totals()).toMatchObject({ studySeconds: 24, totalActivities: 0 });
});

it('skips saves while hidden, refreshes both sources on restore and unsubscribes on unmount', async () => {
  const view = await mount();
  view.rerender(false);
  expect(events.has('todo://changed')).toBe(false);
  const count = invoke.mock.calls.length;
  focus = 180;
  await act(async () => { saved(); });
  expect(invoke).toHaveBeenCalledTimes(count);
  await act(async () => view.rerender(true));
  expect(view.totals().studySeconds).toBe(191);
  expect(view.result.current.heatmap.data[0].studySeconds).toBe(180);
  view.unmount();
  expect(events.has('todo://changed')).toBe(false);
  const final = invoke.mock.calls.length;
  await act(async () => { saved(); window.dispatchEvent(new Event('study-time:flushed')); });
  expect(invoke).toHaveBeenCalledTimes(final);
});
