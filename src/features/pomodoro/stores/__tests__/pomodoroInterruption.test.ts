import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPomodoroRecord } from '../../api';
import { DEFAULT_POMODORO_SETTINGS } from '../../types';
import { usePomodoroStore } from '../usePomodoroStore';

vi.mock('../../api', () => ({
  createPomodoroRecord: vi.fn(async () => ({ id: 'interruption' })),
}));
vi.mock('@/utils/systemNotification', () => ({ sendSystemNotification: vi.fn() }));
vi.mock('@/features/todo/stores/useTodoStore', () => ({
  useTodoStore: { setState: vi.fn(), getState: () => ({ reloadCurrentView: vi.fn() }) },
}));

const state = usePomodoroStore.getState;

describe('preserving focus when leaving an unfinished session', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    state().stop(false);
    usePomodoroStore.setState({ settings: { ...DEFAULT_POMODORO_SETTINGS }, completedPomodorosToday: 0 });
  });

  afterEach(async () => {
    state().stop(false);
    await state().flushPendingRecords();
    vi.useRealTimers();
  });

  it.each(['skip', 'switch', 'stop'])('keeps the original task and elapsed time on %s', async (action) => {
    state().start('task-a', 'Geometry');
    vi.advanceTimersByTime(73_000);
    state().extendPhase(60);
    state().pause();
    state().updateSettings({ workDuration: 1800, countUp: true });
    vi.advanceTimersByTime(120_000);
    await usePomodoroStore.persist.rehydrate();
    state().syncWallClock();

    if (action === 'skip') state().skipPhase();
    if (action === 'switch') state().start('task-b', 'History');
    if (action === 'stop') state().stop();
    await state().flushPendingRecords();
    expect(createPomodoroRecord).toHaveBeenCalledTimes(1);
    expect(createPomodoroRecord).toHaveBeenCalledWith(expect.objectContaining({
      todoItemId: 'task-a', duration: 1560, actualDuration: 73, type: 'work', status: 'interrupted',
    }));
    expect(state().completedPomodorosToday).toBe(0);
    if (action === 'skip') {
      expect(state()).toMatchObject({ mode: 'short_break', status: 'paused', currentTaskId: 'task-a' });
      await usePomodoroStore.persist.rehydrate();
      state().syncWallClock();
      state().skipBreak();
      expect(createPomodoroRecord).toHaveBeenCalledTimes(1);
    }
  });

  it('uses the wall clock for a running stopwatch even before the next tick', () => {
    state().updateSettings({ countUp: true, autoStartBreaks: true });
    state().start();
    vi.advanceTimersByTime(45_500);
    state().skipPhase();
    expect(createPomodoroRecord).toHaveBeenCalledWith(expect.objectContaining({
      duration: 45, actualDuration: 45, type: 'work', status: 'interrupted',
    }));
    expect(state()).toMatchObject({ mode: 'short_break', status: 'running', completedPomodorosToday: 0 });
  });

  it('does not create empty records for an immediate skip or a skipped break', () => {
    state().start();
    state().skipPhase();
    state().skipPhase();
    expect(createPomodoroRecord).not.toHaveBeenCalled();
    expect(state().mode).toBe('idle');
  });

  it.each(['pause', 'extend', 'stop', 'switch', 'skip'])(
    'settles an expired countdown once when %s arrives before the next tick',
    async (action) => {
      state().updateSettings({ workDuration: 60, longBreakInterval: 1 });
      state().start('task-a', 'Geometry');
      vi.advanceTimersByTime(60_250);
      if (action === 'pause') state().pause();
      if (action === 'extend') state().extendPhase(30);
      if (action === 'stop') state().stop();
      if (action === 'switch') state().start('task-b', 'History');
      if (action === 'skip') state().skipPhase();
      state().tick();
      await usePomodoroStore.persist.rehydrate();
      state().syncWallClock();
      await state().flushPendingRecords();

      expect(createPomodoroRecord).toHaveBeenCalledTimes(1);
      expect(createPomodoroRecord).toHaveBeenCalledWith(expect.objectContaining({
        todoItemId: 'task-a', status: 'completed', type: 'work', actualDuration: 60,
      }));
      expect(state().completedPomodorosToday).toBe(1);
      if (action === 'stop') {
        expect(state().mode).toBe('idle');
      } else if (action === 'switch') {
        expect(state()).toMatchObject({ mode: 'work', status: 'running', currentTaskId: 'task-b' });
      } else {
        expect(state()).toMatchObject({
          mode: 'long_break', status: 'paused', timeLeft: DEFAULT_POMODORO_SETTINGS.longBreak,
        });
      }
    },
  );

  it('settles an expired break without applying its pause to the auto-started work', () => {
    state().updateSettings({ shortBreak: 60, autoStartBreaks: true, autoStartWork: true });
    state().start();
    state().skipPhase();
    vi.advanceTimersByTime(60_010);
    state().pause();
    expect(state()).toMatchObject({ mode: 'work', status: 'running' });
    expect(createPomodoroRecord).toHaveBeenCalledWith(expect.objectContaining({
      type: 'short_break', status: 'completed', actualDuration: 60,
    }));
  });

  it.each([false, true])('preserves fractional seconds through several pauses and reloads (countUp=%s)', async (countUp) => {
    state().updateSettings({ workDuration: 60, countUp });
    state().start();
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(750);
      state().pause();
      vi.advanceTimersByTime(40_000);
      await usePomodoroStore.persist.rehydrate();
      state().resume();
    }
    state().tick();
    expect(state().timeLeft).toBe(countUp ? 2 : 58);
    vi.advanceTimersByTime(57_750);
    state().tick();
    if (countUp) state().completeCurrentSession();
    expect(createPomodoroRecord).toHaveBeenCalledWith(expect.objectContaining({
      actualDuration: 60, status: 'completed',
    }));
  });

  it('does not repeat the end reminder after a pause within the reminder window', () => {
    state().updateSettings({ workDuration: 120, endReminderSeconds: 30 });
    state().start();
    vi.advanceTimersByTime(95_000);
    state().tick();
    expect(state().endReminderFiredPhase).toBe(state().phaseEndsAt);
    state().pause();
    vi.advanceTimersByTime(10_000);
    state().resume();
    expect(state().endReminderFiredPhase).toBe(state().phaseEndsAt);
    state().extendPhase(60);
    expect(state().endReminderFiredPhase).toBeNull();
  });

  it.each(['pause', 'stop', 'switch', 'finish'])(
    'excludes sleep from a stopwatch when %s arrives before the wake-up tick',
    (action) => {
      state().updateSettings({ countUp: true });
      state().start();
      vi.advanceTimersByTime(75_000);
      state().tick();
      vi.advanceTimersByTime(3_600_000);
      if (action === 'pause') {
        state().pause();
        expect(state()).toMatchObject({ status: 'paused', timeLeft: 75 });
        state().stop();
      }
      if (action === 'stop') state().stop();
      if (action === 'switch') state().start('task-b', 'History');
      if (action === 'finish') state().completeCurrentSession();
      expect(createPomodoroRecord).toHaveBeenCalledWith(expect.objectContaining({
        actualDuration: 75, duration: 75, status: action === 'finish' ? 'completed' : 'interrupted',
      }));
    },
  );

  it('does not count the time waiting to start a manual break in its recorded time range', () => {
    state().updateSettings({ shortBreak: 60 });
    state().start();
    state().skipPhase();
    vi.advanceTimersByTime(600_000);
    const startTime = new Date().toISOString();
    state().resume();
    vi.advanceTimersByTime(60_000);
    state().tick();
    expect(createPomodoroRecord).toHaveBeenCalledWith(expect.objectContaining({
      startTime, type: 'short_break', status: 'completed', actualDuration: 60,
    }));
  });
});
