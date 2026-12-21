import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_POMODORO_SETTINGS } from '../../types';

const mocks = vi.hoisted(() => ({ save: vi.fn(), notify: vi.fn(), alarm: vi.fn() }));
vi.mock('../../api', () => ({ createPomodoroRecord: mocks.save }));
vi.mock('@/utils/platform', () => ({ isAndroidMobileShell: () => true }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (command: string, args: {
    deadline: number; title: string; body: string; pomodoroDeadline?: number;
  }) => {
    if (command === 'mobile_set_pomodoro_alarm') return mocks.alarm(args.deadline);
    if (command === 'plugin:notification|notify') {
      return mocks.notify(args.title, args.body, { pomodoroDeadline: args.pomodoroDeadline });
    }
    return null;
  },
}));

const sound = vi.fn();
const resume = vi.fn();
let audioState: 'suspended' | 'running';
class SilentContext {
  get state() { return audioState; }
  currentTime = 0;
  resume = resume;
  createOscillator() {
    return { frequency: { value: 0 }, connect() {}, start: sound, stop() {} };
  }
  createGain() {
    return { connect() {}, gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} } };
  }
}
async function timer() {
  const { usePomodoroStore } = await import('../usePomodoroStore');
  usePomodoroStore.setState({
    settings: { ...DEFAULT_POMODORO_SETTINGS, workDuration: 60, shortBreak: 60,
      endReminderSeconds: 5, androidBackgroundCompletion: true },
  });
  return usePomodoroStore.getState;
}

describe('countdown completion with delayed system receipts', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    localStorage.clear();
    localStorage.setItem('system-notification-policy', 'always');
    vi.clearAllMocks();
    audioState = 'running';
    vi.stubGlobal('AudioContext', SilentContext);
    mocks.save.mockResolvedValue({ id: 'saved' });
    mocks.notify.mockResolvedValue(true);
    mocks.alarm.mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('does not queue expired reminder notes while WebAudio is suspended or notify after zero', async () => {
    const state = await timer();
    let release!: () => void;
    audioState = 'suspended';
    const gate = new Promise<void>(resolve => { release = resolve; });
    resume.mockReturnValue(gate);
    state().start();
    const deadline = state().phaseEndsAt;
    vi.advanceTimersByTime(56_000);
    state().tick();
    vi.advanceTimersByTime(4_000);
    state().tick();
    state().tick();
    expect(state()).toMatchObject({ mode: 'short_break', status: 'paused', completedPomodorosToday: 1 });
    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect.soft(sound).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalledWith(
      'todo:pomodoro.notifications.workCompleteTitle', expect.any(String), { pomodoroDeadline: deadline },
    ));
    expect(mocks.notify).toHaveBeenCalledExactlyOnceWith(
      'todo:pomodoro.notifications.workCompleteTitle', expect.any(String), { pomodoroDeadline: deadline },
    );
    expect(sound).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    audioState = 'running';
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(sound).not.toHaveBeenCalled();
  });

  it('plays the normal reminder once, and ignores late notification and Android failures in the next stage', async () => {
    const state = await timer();
    const { initAndroidPomodoroAlarm } = await import('../../androidBackgroundAlarm');
    const unsubscribe = initAndroidPomodoroAlarm();
    let rejectNotification!: (reason: Error) => void;
    let rejectAlarm!: (reason: Error) => void;
    try {
      mocks.alarm.mockImplementationOnce(() => new Promise((_, reject) => { rejectAlarm = reject; }));
      state().start();
      const deadline = state().phaseEndsAt;
      vi.advanceTimersByTime(56_000);
      state().tick();
      state().tick();
      await vi.dynamicImportSettled();
      expect(sound).toHaveBeenCalledTimes(1);
      expect(mocks.notify).toHaveBeenCalledTimes(1);
      mocks.notify.mockImplementationOnce(() => new Promise((_, reject) => { rejectNotification = reject; }));
      vi.advanceTimersByTime(4_000);
      state().tick();
      await vi.dynamicImportSettled();
      expect(sound).toHaveBeenCalledTimes(4);
      expect(mocks.alarm).toHaveBeenCalledWith(deadline);
      expect(mocks.alarm).toHaveBeenLastCalledWith(0);
      state().resume();
      const nextDeadline = state().phaseEndsAt;
      rejectNotification(new Error('late permission denial'));
      rejectAlarm(new Error('late alarm rejection'));
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.alarm).toHaveBeenLastCalledWith(nextDeadline);
      expect(state()).toMatchObject({ mode: 'short_break', status: 'running', timeLeft: 60 });
      state().syncWallClock();
      expect(mocks.save).toHaveBeenCalledTimes(1);
      expect(mocks.notify).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe?.();
    }
  });

  it('still plays a promptly resumed completion once without blocking persistence', async () => {
    const state = await timer();
    audioState = 'suspended';
    resume.mockImplementationOnce(async () => { audioState = 'running'; });
    state().start();
    vi.advanceTimersByTime(60_000);
    state().syncWallClock();
    state().syncWallClock();
    await state().flushPendingRecords();
    expect(sound).toHaveBeenCalledTimes(3);
    expect(mocks.save).toHaveBeenCalledTimes(1);
  });
});
