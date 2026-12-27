import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sendSystemNotification } from '@/utils/systemNotification';
import { createPomodoroRecord } from '../../api';
import { DEFAULT_POMODORO_SETTINGS } from '../../types';
import { usePomodoroStore } from '../usePomodoroStore';

vi.mock('../../api', () => ({
  createPomodoroRecord: vi.fn(async () => ({ id: 'record' })),
}));
vi.mock('@/utils/systemNotification', () => ({ sendSystemNotification: vi.fn() }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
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
      streakDays: 0,
      lastGoalMetDate: null,
    });
  });

  afterEach(async () => {
    timer().stop(false);
    await timer().flushPendingRecords();
    vi.useRealTimers();
  });

  it.each([
    { goal: 1, count: 0, lastGoal: null, streak: 0, expected: 1 },
    { goal: 1, count: 1, lastGoal: '2026-12-31', streak: 1, expected: 1 },
    { goal: 2, count: 1, lastGoal: '2026-12-30', streak: 3, expected: 4 },
  ])('settles a prior-day deadline before resetting progress ($count/$goal)', async ({ goal, count, lastGoal, streak, expected }) => {
    vi.setSystemTime(new Date(2026, 11, 31, 23, 58));
    usePomodoroStore.setState({
      settings: { ...timer().settings, dailyGoal: goal },
      lastActiveDate: '2026-12-31', completedPomodorosToday: count,
      lastGoalMetDate: lastGoal, streakDays: streak,
    });
    timer().start();
    const deadline = timer().phaseEndsAt!;
    vi.setSystemTime(new Date(2027, 0, 1, 0, 10));
    await usePomodoroStore.persist.rehydrate();
    timer().syncCalendarDay();
    timer().syncWallClock();
    await timer().flushPendingRecords();
    await usePomodoroStore.persist.rehydrate();
    timer().tick();
    timer().syncWallClock();
    expect(createPomodoroRecord).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      status: 'completed', actualDuration: 60, endTime: new Date(deadline).toISOString(),
    }));
    expect(timer()).toMatchObject({
      lastActiveDate: '2027-01-01', completedPomodorosToday: 0,
      lastGoalMetDate: '2026-12-31', streakDays: expected,
    });
    await vi.dynamicImportSettled();
    expect(sendSystemNotification).toHaveBeenCalledExactlyOnceWith(
      expect.any(String), 'todo:pomodoro.notifications.androidBackgroundWorkBody', undefined,
    );
  });

  it('only celebrates the new day after a timer actually finishes on that day', async () => {
    vi.setSystemTime(new Date(2026, 11, 31, 23, 58, 59));
    timer().updateSettings({ dailyGoal: 1 });
    timer().start();
    vi.advanceTimersByTime(62_000);
    timer().tick();
    await vi.dynamicImportSettled();
    expect(sendSystemNotification).toHaveBeenCalledExactlyOnceWith(
      'todo:pomodoro.notifications.workCompleteTitle', 'todo:pomodoro.notifications.androidBackgroundWorkBody', undefined,
    );
    expect(timer()).toMatchObject({ completedPomodorosToday: 0, lastGoalMetDate: '2026-12-31', streakDays: 1 });
    timer().skipBreak();
    timer().start();
    vi.advanceTimersByTime(60_000);
    timer().tick();
    await vi.dynamicImportSettled();
    expect(sendSystemNotification).toHaveBeenLastCalledWith(
      'todo:pomodoro.notifications.dailyGoalTitle', 'todo:pomodoro.notifications.dailyGoalBody', undefined,
    );
    expect(timer()).toMatchObject({ completedPomodorosToday: 1, lastGoalMetDate: '2027-01-01', streakDays: 2 });
  });

  it('restarts the streak on the corrected day after a clock rollback and extends it on following days', async () => {
    timer().updateSettings({ dailyGoal: 1 });
    for (const [day, streak] of [
      ['2027-01-01', 1], ['2026-12-31', 1], ['2027-01-01', 2], ['2027-01-02', 3],
    ] as const) {
      vi.setSystemTime(new Date(`${day}T12:00:00`));
      timer().syncWallClock();
      timer().start();
      vi.advanceTimersByTime(60_000);
      timer().tick();
      await timer().flushPendingRecords();
      await usePomodoroStore.persist.rehydrate();
      timer().syncWallClock();
      expect.soft(timer()).toMatchObject({
        lastActiveDate: day, completedPomodorosToday: 1, lastGoalMetDate: day, streakDays: streak,
      });
      timer().skipBreak();
    }
    expect(createPomodoroRecord).toHaveBeenCalledTimes(4);
  });

  it('preserves an already credited goal when settling an older deadline', async () => {
    vi.setSystemTime(new Date(2026, 11, 31, 23, 58));
    timer().updateSettings({ dailyGoal: 1 });
    timer().start();
    vi.setSystemTime(new Date(2027, 0, 1, 0, 10));
    usePomodoroStore.setState({
      lastActiveDate: '2027-01-01', completedPomodorosToday: 2,
      lastGoalMetDate: '2027-01-01', streakDays: 4,
    });
    timer().syncWallClock();
    await timer().flushPendingRecords();
    expect(createPomodoroRecord).toHaveBeenCalledTimes(1);
    expect(timer()).toMatchObject({
      lastActiveDate: '2027-01-01', completedPomodorosToday: 2,
      lastGoalMetDate: '2027-01-01', streakDays: 4,
    });
  });

  it('keeps the actual deadline and task when rebinding before the first tick after waking', async () => {
    timer().updateSettings({ autoStartBreaks: true, dailyGoal: 1 });
    usePomodoroStore.setState({
      lastActiveDate: '2026-12-31', completedPomodorosToday: 1,
      lastGoalMetDate: '2026-12-31', streakDays: 1,
    });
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
      lastGoalMetDate: '2027-01-01', streakDays: 2,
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
