import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/features/workbench/agent/domainEvents', () => ({ registerDomainListener: () => () => {} }));
vi.mock('@/stores/reviewPlanStore', () => ({ useReviewPlanStore: () => 'idle' }));

import { useExamDueReviewCount } from '../useExamDueReviewCount';

beforeEach(() => {
  vi.useFakeTimers();
  invoke.mockReset();
});
afterEach(() => vi.useRealTimers());

it('clears an old alarm on sync and refreshes once on the new learning deadline', async () => {
  invoke.mockResolvedValueOnce({ due_today: 0, next_refresh_in_ms: 10_000 })
    .mockResolvedValueOnce({ due_today: 0, next_refresh_in_ms: 60_000 })
    .mockResolvedValueOnce({ due_today: 1, next_refresh_in_ms: 15_000 });
  const view = renderHook(() => useExamDueReviewCount('physics'));
  await act(async () => {});
  await act(async () => { window.dispatchEvent(new Event('learning-today:refresh')); });
  await act(async () => { await vi.advanceTimersByTimeAsync(59_999); });
  expect(view.result.current).toBe(0);
  expect(invoke).toHaveBeenCalledTimes(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(view.result.current).toBe(1);
  view.unmount();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(invoke).toHaveBeenCalledTimes(3);
});

it('keeps the new exam count when late reads finish after a switch or a foreground refresh', async () => {
  let resolveOld!: (value: unknown) => void;
  let resolveSlow!: (value: unknown) => void;
  invoke.mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; }))
    .mockReturnValueOnce(new Promise(resolve => { resolveSlow = resolve; }))
    .mockResolvedValueOnce({ due_today: 3 });
  const view = renderHook((id: string) => useExamDueReviewCount(id), { initialProps: 'physics' });
  view.rerender('calculus');
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(invoke).toHaveBeenLastCalledWith('review_plan_get_stats', { examId: 'calculus' });
  expect(view.result.current).toBe(3);
  await act(async () => {
    resolveOld({ due_today: 19 });
    resolveSlow({ due_today: 7, next_refresh_in_ms: 5 });
  });
  expect(view.result.current).toBe(3);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(invoke).toHaveBeenCalledTimes(3);
  view.rerender('');
  expect(view.result.current).toBe(0);
  view.unmount();
});
