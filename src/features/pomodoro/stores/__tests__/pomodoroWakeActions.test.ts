import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPomodoroRecord } from '../../api';
import { DEFAULT_POMODORO_SETTINGS } from '../../types';
import { usePomodoroStore } from '../usePomodoroStore';

vi.mock('../../api', () => ({
  createPomodoroRecord: vi.fn(async () => ({ id: 'record' })),
}));
vi.mock('@/utils/systemNotification', () => ({ sendSystemNotification: vi.fn() }));
vi.mock('@/features/todo/stores/useTodoStore', () => ({
  useTodoStore: { setState: vi.fn(), getState: () => ({ reloadCurrentView: vi.fn() }) },
}));

const timer = usePomodoroStore.getState;

describe('timer actions racing the next foreground tick', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 12));
    vi.clearAllMocks();
    timer().stop(false);
    usePomodoroStore.setState({
      settings: { ...DEFAULT_POMODORO_SETTINGS, workDuration: 60 },
      completedPomodorosToday: 0,
      lastActiveDate: null,
    });
  });

  afterEach(async () => {
    timer().stop(false);
    await timer().flushPendingRecords();
    vi.useRealTimers();
  });

  it('keeps the actual deadline and task when rebinding before the first tick after waking', async () => {
    timer().updateSettings({ autoStartBreaks: true });
    timer().start('old', 'Before midnight');
    const deadline = timer().phaseEndsAt!;
    vi.setSystemTime(deadline + 600_000);
    await usePomodoroStore.persist.rehydrate();
    timer().bindTask('new', 'After midnight');
    timer().tick();
    timer().syncWallClock();
    expect(createPomodoroRecord).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      todoItemId: 'old', duration: 60, actualDuration: 60, type: 'work', status: 'completed',
      endTime: new Date(deadline).toISOString(),
    }));
    expect(timer()).toMatchObject({
      lastActiveDate: '2027-01-01', completedPomodorosToday: 1, currentTaskId: 'new',
      mode: 'short_break', status: 'paused', timeLeft: 300,
    });
  });

  it.each([false, true])('does not complete the next break on repeated finish (auto start %s)', (autoStartBreaks) => {
    timer().updateSettings({ countUp: true, autoStartBreaks, autoStartWork: true });
    timer().start();
    vi.advanceTimersByTime(64_000);
    timer().completeCurrentSession();
    timer().completeCurrentSession();
    expect(createPomodoroRecord).toHaveBeenCalledTimes(1);
    expect(timer()).toMatchObject({ mode: 'short_break', timeLeft: 300 });
    if (!autoStartBreaks) timer().resume();
    vi.advanceTimersByTime(300_000);
    timer().tick();
    timer().syncWallClock();
    expect(createPomodoroRecord).toHaveBeenCalledTimes(2);
    expect(timer()).toMatchObject({ mode: 'work', status: 'running', timeLeft: 0 });
  });

  it('still settles an elapsed legacy break without a wall-clock deadline on its next tick', async () => {
    usePomodoroStore.setState({
      mode: 'short_break', status: 'running', sessionDuration: 300, timeLeft: 0, phaseEndsAt: null,
      sessionStartTime: new Date(Date.now() - 300_000).toISOString(),
      settings: { ...timer().settings, autoStartWork: false },
    });
    await usePomodoroStore.persist.rehydrate();
    timer().tick();
    timer().tick();
    expect(timer().mode).toBe('idle');
    expect(createPomodoroRecord).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      actualDuration: 300, type: 'short_break', status: 'completed',
    }));
  });
});
