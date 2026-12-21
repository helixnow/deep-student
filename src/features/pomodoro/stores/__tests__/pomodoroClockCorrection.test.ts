import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPomodoroRecord } from '../../api';
import { DEFAULT_POMODORO_SETTINGS } from '../../types';
import { usePomodoroStore } from '../usePomodoroStore';

vi.mock('../../api', () => ({ createPomodoroRecord: vi.fn(async () => ({ id: 'record' })) }));
vi.mock('@/utils/systemNotification', () => ({ sendSystemNotification: vi.fn() }));

const state = usePomodoroStore.getState;
const moveClockBack = () => vi.setSystemTime(Date.now() - 3_600_000);

describe.each([true, false])('device clock moves back during focus (countUp=%s)', (countUp) => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2027, 0, 1, 0, 10));
    vi.clearAllMocks();
    state().stop(false);
    usePomodoroStore.setState({
      settings: { ...DEFAULT_POMODORO_SETTINGS, workDuration: 120, countUp },
      completedPomodorosToday: 0,
    });
    state().start();
    vi.advanceTimersByTime(75_000);
    state().tick();
  });
  afterEach(async () => {
    state().stop(false);
    await state().flushPendingRecords();
    vi.useRealTimers();
  });

  it.each(['tick', 'reopen', 'pause'])('continues from confirmed progress on %s', async (entry) => {
    moveClockBack();
    if (entry === 'tick') state().tick();
    if (entry === 'reopen') {
      await usePomodoroStore.persist.rehydrate();
      state().syncWallClock();
    }
    if (entry === 'pause') {
      state().pause();
      vi.advanceTimersByTime(20_000);
      state().resume();
    }
    expect(state().timeLeft).toBe(countUp ? 75 : 45);
    vi.advanceTimersByTime(10_000);
    state().tick();
    expect(state().timeLeft).toBe(countUp ? 85 : 35);
    state().finishWorkEarly();
    expect(createPomodoroRecord).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      actualDuration: 85, status: 'completed', endTime: new Date().toISOString(),
    }));
    expect(Date.parse(vi.mocked(createPomodoroRecord).mock.calls[0][0].startTime))
      .toBeLessThanOrEqual(Date.now() - 85_000);
    expect(state().lastActiveDate).toBe('2026-12-31');
    expect(state().completedPomodorosToday).toBe(1);
  });

  it('keeps the last confirmed duration if interrupted before the next tick', () => {
    moveClockBack();
    state().stop();
    expect(createPomodoroRecord).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      actualDuration: 75, status: 'interrupted',
    }));
  });

  it.each([false, true])('keeps the full recorded interval after a partial rollback while paused (resume=%s)', (resume) => {
    state().pause();
    vi.setSystemTime(Date.now() - 30_000);
    if (resume) {
      state().resume();
      vi.advanceTimersByTime(10_000);
    }
    state().stop();
    const input = vi.mocked(createPomodoroRecord).mock.calls[0][0];
    expect(input.actualDuration).toBe(resume ? 85 : 75);
    expect(Date.parse(input.endTime!) - Date.parse(input.startTime)).toBe(input.actualDuration * 1000);
  });

  it('preserves earlier start times when the clock did not move backward while paused', () => {
    const started = state().sessionStartTime;
    state().pause();
    vi.advanceTimersByTime(30_000);
    state().stop();
    expect(createPomodoroRecord).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      startTime: started, actualDuration: 75, endTime: new Date().toISOString(),
    }));
  });

  it('honors the locked mode when extending after the rollback', () => {
    moveClockBack();
    state().extendPhase(60);
    state().tick();
    expect(state().timeLeft).toBe(countUp ? 75 : 105);
    expect(state().phaseEndsAt).toBe(countUp ? null : Date.now() + 105_000);
  });
});
