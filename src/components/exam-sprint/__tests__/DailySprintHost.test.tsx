import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ensureTodayLearning, subscribeTodayLearning, TODAY_LEARNING_REFRESH_EVENT } from '@/features/learning-today/todayLearningStore';
import { DailySprintHost } from '../DailySprintHost';

const { invoke, list } = vi.hoisted(() => ({ invoke: vi.fn(), list: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/dstu', () => ({ dstu: { list } }));
vi.mock('@/features/learning-hub/navigation/quickAccessRequest', () => ({ requestLearningHubQuickAccess: vi.fn() }));
vi.mock('../sprintLauncherStore', () => ({
  useSprintLauncherSnapshot: () => ({ isOpen: true, launchSeq: 1 }),
}));
vi.mock('../UnifiedDailySprintPlayer', () => ({
  default: ({ onSettled }: { onSettled: () => void }) => <button onClick={onSettled}>Settle</button>,
}));

it('refreshes cards and mistakes once without listing notes on sprint settlement', async () => {
  invoke.mockImplementation(async (cmd: string) => cmd === 'fsrs_get_stats' ? { due: 1 } : { due_today: 2 });
  list.mockResolvedValue({ ok: true, value: [] });
  const unsubscribe = subscribeTodayLearning(() => {});
  const onRefresh = vi.fn();
  window.addEventListener(TODAY_LEARNING_REFRESH_EVENT, onRefresh);
  try {
    await ensureTodayLearning();
    expect(list).toHaveBeenCalledTimes(1);
    invoke.mockClear();
    list.mockClear();
    render(<DailySprintHost />);
    fireEvent.click(await screen.findByRole('button', { name: 'Settle' }));
    await ensureTodayLearning();
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(onRefresh.mock.calls[0][0].detail).toEqual({ sources: ['cards', 'mistakes'] });
    expect(invoke.mock.calls).toEqual([['fsrs_get_stats'], ['review_plan_get_stats', { examId: null }]]);
    expect(list).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener(TODAY_LEARNING_REFRESH_EVENT, onRefresh);
    unsubscribe();
  }
});
