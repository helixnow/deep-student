import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPomodoroRecord } from '../../api';
import { DEFAULT_POMODORO_SETTINGS } from '../../types';
import { usePomodoroStore } from '../usePomodoroStore';

vi.mock('../../api', () => ({
  createPomodoroRecord: vi.fn(async () => ({ id: 'interruption' })),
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
});
