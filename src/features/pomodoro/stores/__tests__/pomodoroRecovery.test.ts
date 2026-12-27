import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import type { CreatePomodoroInput } from '../../api';

const bridge = vi.hoisted(() => ({ write: vi.fn(), activeSlot: 'slotA' }));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (command: string, args?: { input: CreatePomodoroInput }) => {
    if (command === 'get_data_space_info') {
      if (!bridge.activeSlot) throw new Error('no active slot');
      return { active_slot: bridge.activeSlot };
    }
    if (command === 'pomodoro_create_record') return bridge.write(args?.input);
    return null;
  },
}));
vi.mock('@/utils/systemNotification', () => ({ sendSystemNotification: vi.fn() }));
vi.mock('@/features/todo/stores/useTodoStore', () => ({
  useTodoStore: { getState: () => ({ reloadCurrentView: vi.fn() }) },
}));

async function openTimer() {
  vi.resetModules();
  const { usePomodoroStore } = await import('../usePomodoroStore');
  const state = usePomodoroStore.getState;
  state().syncWallClock();
  await state().flushPendingRecords();
  return state;
}

describe('timer recovery across independent store instances', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 15));
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    bridge.activeSlot = 'slotA';
    bridge.write.mockReset().mockResolvedValue({ id: 'saved' });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    ['work', false, 45, 35],
    ['short_break', false, 45, 35],
    ['work', true, 15, 25],
  ] as const)('resumes a legacy %s timer without a clock baseline (countUp %s)', async (mode, countUp, remaining, expected) => {
    localStorage.setItem('pomodoro-storage', JSON.stringify({ version: 0, state: {
      mode, status: 'running', timeLeft: remaining, sessionDuration: 60, settings: { countUp },
      sessionStartTime: new Date(Date.now() - 15_000).toISOString(),
    } }));
    const a = await openTimer();
    vi.advanceTimersByTime(10_000);
    a().tick();
    expect(a()).toMatchObject({ mode, timeLeft: expected, status: 'running' });
    const b = await openTimer();
    expect(b().phaseId).toBe(a().phaseId);
    expect(b().timeLeft).toBe(expected);
    if (mode === 'work') {
      b().stop();
      expect(bridge.write).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        status: 'interrupted', actualDuration: 25,
      }));
    }
  });

  it.each([false, true])('locks a recovered paused phase before settings change overnight (countUp %s)', async countUp => {
    localStorage.setItem('pomodoro-storage', JSON.stringify({ version: 0, state: {
      mode: 'work', status: 'paused', timeLeft: countUp ? 15 : 45, settings: { countUp, workDuration: 60 },
      sessionStartTime: new Date(Date.now() - 15_000).toISOString(),
    } }));
    const a = await openTimer();
    a().updateSettings({ countUp: !countUp, workDuration: 180 });
    vi.advanceTimersByTime(90_000);
    const b = await openTimer();
    b().resume();
    vi.advanceTimersByTime(10_000);
    b().tick();
    expect(b()).toMatchObject({
      status: 'running', timeLeft: countUp ? 25 : 35, lastActiveDate: '2027-01-01',
      sessionCountUp: countUp, sessionDuration: countUp ? null : 60,
    });
    b().stop();
    expect(bridge.write).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      requestId: a().phaseId, status: 'interrupted', duration: countUp ? 25 : 60, actualDuration: 25,
    }));
    b().start();
    expect(b()).toMatchObject({ sessionCountUp: !countUp, timeLeft: countUp ? 180 : 0 });
  });

  it.each([false, true])('prefers the running clock to changed legacy preferences after pause (countUp %s)', async countUp => {
    localStorage.setItem('pomodoro-storage', JSON.stringify({ version: 0, state: {
      mode: 'work', status: 'running', timeLeft: countUp ? 15 : 45, settings: { countUp: !countUp, workDuration: 60 },
      sessionStartTime: new Date(Date.now() - 15_000).toISOString(),
      ...(countUp ? { phaseStartedAt: Date.now() - 15_000 } : { phaseEndsAt: Date.now() + 45_000 }),
    } }));
    const state = await openTimer();
    state().pause();
    state().resume();
    vi.advanceTimersByTime(10_000);
    state().tick();
    expect(state().timeLeft).toBe(countUp ? 25 : 35);
  });

  it.each(['short_break', 'long_break'])('records the recovered %s duration after preferences change', async mode => {
    localStorage.setItem('pomodoro-storage', JSON.stringify({ version: 0, state: {
      mode, status: 'running', timeLeft: 45, settings: { shortBreak: 60, longBreak: 120 },
      phaseEndsAt: Date.now() + 45_000, sessionStartTime: new Date(Date.now() - 75_000).toISOString(),
    } }));
    const state = await openTimer();
    state().updateSettings({ shortBreak: 180, longBreak: 300 });
    vi.advanceTimersByTime(45_000);
    state().syncWallClock();
    const duration = mode === 'short_break' ? 60 : 120;
    expect(bridge.write).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: mode, status: 'completed', duration, actualDuration: duration,
    }));
  });

  it('does not borrow the previous window’s clock or extensions when rehydrating an older snapshot', async () => {
    const state = await openTimer();
    state().start('old', 'History');
    const previousId = state().phaseId;
    state().extendPhase(120);
    localStorage.setItem('pomodoro-storage', JSON.stringify({ version: 0, state: {
      mode: 'work', status: 'running', timeLeft: 15, settings: { countUp: true },
      sessionStartTime: new Date(Date.now() - 15_000).toISOString(),
    } }));
    state().syncWallClock();
    const other = await openTimer();
    expect(state().phaseId).not.toBe(previousId);
    expect(state().phaseId).toBe(other().phaseId);
    expect(state().phaseId).toEqual(expect.any(String));
    vi.advanceTimersByTime(10_000);
    state().tick();
    expect(state()).toMatchObject({
      timeLeft: 25, phaseEndsAt: null, phaseExtraSeconds: 0, sessionCountUp: true, sessionDuration: null,
      currentTaskId: null, currentTaskTitle: null,
    });
  });

  it('keeps a paused legacy phase frozen until the user resumes', async () => {
    localStorage.setItem('pomodoro-storage', JSON.stringify({ version: 0, state: {
      mode: 'work', status: 'paused', timeLeft: 45, sessionDuration: 60,
      sessionStartTime: new Date(Date.now() - 15_000).toISOString(),
    } }));
    const state = await openTimer();
    vi.advanceTimersByTime(90_000);
    state().tick();
    expect(state()).toMatchObject({ status: 'paused', timeLeft: 45, phaseEndsAt: null });
    expect(bridge.write).not.toHaveBeenCalled();
    state().resume();
    vi.advanceTimersByTime(10_000);
    state().tick();
    expect(state().timeLeft).toBe(35);
  });

  it('retries in memory while the data slot is unavailable, then recovers an unconfirmed retry after restart', async () => {
    bridge.activeSlot = '';
    const state = await openTimer();
    state().start();
    await vi.advanceTimersByTimeAsync(15_000);
    bridge.write.mockRejectedValue(new Error('not persisted'));
    state().stop();
    await vi.advanceTimersByTimeAsync(0);
    const record = bridge.write.mock.calls[0][0];
    expect(localStorage.getItem('pomodoro-pending:slotA:' + record.requestId)).toBeNull();
    bridge.activeSlot = 'slotA';
    await expect(state().flushPendingRecords()).rejects.toThrow('not persisted');
    expect(bridge.write).toHaveBeenCalledTimes(2);
    bridge.write.mockResolvedValue({ id: 'saved' });
    await openTimer();
    expect(bridge.write).toHaveBeenCalledTimes(3);
    expect(bridge.write.mock.calls[2][0]).toEqual(record);
  });

  it('replays a failed record only in its original data slot and removes it after confirmation', async () => {
    const a = await openTimer();
    a().start('task', 'Review');
    vi.advanceTimersByTime(15_000);
    bridge.write.mockRejectedValueOnce(new Error('offline'));
    a().stop();
    await vi.advanceTimersByTimeAsync(0);
    const original = bridge.write.mock.calls[0][0];
    expect(original).toMatchObject({ status: 'interrupted', actualDuration: 15, requestId: expect.any(String) });

    bridge.activeSlot = 'slotB';
    await openTimer();
    expect(bridge.write).toHaveBeenCalledTimes(1);
    bridge.activeSlot = 'slotA';
    localStorage.setItem('pomodoro-pending:slotA:corrupt', '{');
    await openTimer();
    expect(bridge.write.mock.calls[1][0]).toEqual(original);
    await openTimer();
    expect(bridge.write).toHaveBeenCalledTimes(2);
  });

  it('recovers even an unacknowledged request without losing a later phase to a late reply', async () => {
    const a = await openTimer();
    let release!: () => void;
    bridge.write.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    a().start();
    vi.advanceTimersByTime(5_000);
    a().stop();
    const b = await openTimer();
    expect(bridge.write.mock.calls[1][0]).toEqual(bridge.write.mock.calls[0][0]);
    b().start();
    vi.advanceTimersByTime(10_000);
    bridge.write.mockRejectedValueOnce(new Error('locked'));
    b().stop();
    await vi.advanceTimersByTimeAsync(0);
    release();
    await a().flushPendingRecords();
    await openTimer();
    expect(bridge.write).toHaveBeenCalledTimes(4);
    expect(bridge.write.mock.calls[3][0]).toMatchObject({ actualDuration: 10 });
    expect(bridge.write.mock.calls[3][0].requestId).not.toBe(bridge.write.mock.calls[0][0].requestId);
  });

  it('does not report a falsy rejection as a saved record', async () => {
    const state = await openTimer();
    const saved = vi.fn();
    const unregister = registerEventEntries([{ target: 'window', type: 'pomodoro:record-saved', listener: saved }]);
    try {
      state().start();
      vi.advanceTimersByTime(5_000);
      bridge.write.mockRejectedValueOnce(undefined);
      state().stop();
      await vi.advanceTimersByTimeAsync(0);
      expect(saved).not.toHaveBeenCalled();
      await state().flushPendingRecords();
      expect(saved).toHaveBeenCalledTimes(1);
    } finally {
      unregister();
    }
  });

  it('can stop and retry after both local storage and the database temporarily reject writes', async () => {
    const state = await openTimer();
    state().start();
    await vi.advanceTimersByTimeAsync(15_000);
    bridge.write.mockRejectedValueOnce(new Error('database locked'));
    const quota = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('Full', 'QuotaExceededError');
    });
    try {
      expect(() => state().stop()).not.toThrow();
      expect(state().mode).toBe('idle');
    } finally {
      quota.mockRestore();
    }
    await vi.advanceTimersByTimeAsync(0);
    await state().flushPendingRecords();
    const fresh = await openTimer();
    expect(fresh().mode).toBe('idle');
    expect(bridge.write).toHaveBeenCalledTimes(2);
    expect(bridge.write.mock.calls[1][0]).toEqual(bridge.write.mock.calls[0][0]);
  });

  it('never overwrites a newer window when retrying a local snapshot after quota recovery', async () => {
    const a = await openTimer();
    a().start();
    const b = await openTimer();
    const quota = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('Full', 'QuotaExceededError');
    });
    try {
      a().stop(false);
    } finally {
      quota.mockRestore();
    }
    b().stop(false);
    b().start('other', 'New session');
    const id = b().phaseId;
    await a().flushPendingRecords();
    const fresh = await openTimer();
    expect(fresh()).toMatchObject({ phaseId: id, currentTaskId: 'other', mode: 'work', status: 'running' });
    expect(bridge.write).not.toHaveBeenCalled();
  });

  it('keeps a running phase paused in a second window which wakes after its old deadline', async () => {
    const a = await openTimer();
    a().updateSettings({ workDuration: 60 });
    a().start();
    const b = await openTimer();
    vi.advanceTimersByTime(15_000);
    a().pause();
    vi.advanceTimersByTime(90_000);
    b().syncWallClock();
    b().tick();
    expect(b()).toMatchObject({ mode: 'work', status: 'paused', timeLeft: 45 });
    expect(bridge.write).not.toHaveBeenCalled();

    b().resume();
    vi.advanceTimersByTime(45_000);
    b().tick();
    a().syncWallClock();
    expect(a()).toMatchObject({ mode: 'short_break', status: 'paused', completedPomodorosToday: 1 });
    expect(bridge.write).toHaveBeenCalledTimes(1);
  });

  it.each([250, 5000])('leaves a newer pause in place if the old window missed %i ms of work', async (time) => {
    const a = await openTimer();
    a().start();
    vi.advanceTimersByTime(15_000);
    a().pause();
    const b = await openTimer();
    a().resume();
    vi.advanceTimersByTime(time);
    a().pause();
    b().resume();
    expect(b()).toMatchObject({
      status: 'paused', timeLeft: a().timeLeft, pausedFractionMs: a().pausedFractionMs,
    });
    b().resume();
    expect(b().status).toBe('running');
    expect(bridge.write).not.toHaveBeenCalled();
  });

  it('allows an intentional pause when the other window only advanced the running clock', async () => {
    const a = await openTimer();
    a().start();
    const b = await openTimer();
    vi.advanceTimersByTime(15_000);
    a().tick();
    b().pause();
    expect(b()).toMatchObject({ status: 'paused', timeLeft: 1485 });
  });

  it('ignores an old window finishing after the other window already started a new task', async () => {
    const a = await openTimer();
    a().start('old', 'Math');
    const b = await openTimer();
    vi.advanceTimersByTime(75_000);
    a().start('new', 'History');
    b().finishWorkEarly();
    expect(b()).toMatchObject({ mode: 'work', currentTaskId: 'new', timeLeft: 1500 });
    expect(bridge.write).toHaveBeenCalledTimes(1);
    expect(bridge.write).toHaveBeenCalledWith(expect.objectContaining({
      todoItemId: 'old', actualDuration: 75, status: 'interrupted',
    }));
  });
});
