import React from 'react';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useLearningHeatmap } from '@/hooks/useLearningHeatmap';
import { LearningHeatmap } from '../index';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/hooks/useMediaQuery', () => ({ useMediaQuery: () => false }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }),
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 55));
  invoke.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('refreshes both the query and the grid at the next local day without remounting', async () => {
  invoke.mockImplementation(async (_command, { endDate }) => [
    { date: endDate, studySeconds: 30, count: 1, details: {} },
  ]);
  await act(async () => { render(<LearningHeatmap months={1} />); });
  expect(document.querySelector('[data-date="2026-12-31"].is-today')).toBeTruthy();
  vi.setSystemTime(new Date(2027, 0, 1, 0, 0, 6));
  await act(async () => { window.dispatchEvent(new CustomEvent('study-time:flushed')); });
  expect(invoke).toHaveBeenLastCalledWith('get_learning_heatmap', { startDate: '2026-12-01', endDate: '2027-01-01' });
  expect(document.querySelector('[data-date="2027-01-01"].is-today')).toBeTruthy();
});

it('finishes loading when a study flush overtakes the initial request and ignores the stale reply', async () => {
  let complete!: (entries: unknown[]) => void;
  const old = new Promise<unknown[]>(resolve => { complete = resolve; });
  invoke.mockReturnValueOnce(old).mockResolvedValueOnce([{ date: '2026-12-31', count: 0, studySeconds: 30 }]);
  const { result } = renderHook(() => useLearningHeatmap(1));
  expect(result.current.loading).toBe(true);
  await act(async () => { window.dispatchEvent(new CustomEvent('study-time:flushed')); });
  expect(result.current.loading).toBe(false);
  await act(async () => complete([]));
  expect(result.current.totalStudySeconds).toBe(30);
});
