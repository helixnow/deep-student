import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  invoke: vi.fn(),
  list: vi.fn(),
  android: true,
}));
vi.mock('@/utils/platform', () => ({ isAndroidMobileShell: () => mocks.android }));
vi.mock('@/utils/systemNotification', () => ({ sendSystemNotification: mocks.send }));
vi.mock('@/utils/notificationRouting', () => ({ initNotificationRouting: () => () => {} }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('../api', () => ({ listReminderItems: mocks.list, listTodayItems: async () => [] }));

const task = (id: string, time = '06:24') => ({
  id, title: id, reminder: '2026-12-21T' + time, dueDate: '2026-12-21', dueTime: '09:00',
});
const dismiss = 'plugin:notification|dismiss_todo';
let stop: (() => void) | undefined;

async function boot(items: ReturnType<typeof task>[]) {
  stop?.();
  vi.resetModules();
  mocks.list.mockResolvedValue(items);
  const scheduler = await import('../reminderScheduler');
  stop = scheduler.initReminderScheduler();
  await vi.advanceTimersByTimeAsync(1);
  await vi.dynamicImportSettled();
}

describe('Android reminder dismissal', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 21, 6, 25));
    localStorage.clear();
    mocks.android = true;
    mocks.send.mockReset().mockResolvedValue(true);
    mocks.invoke.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('dismisses only obsolete delivered reminders on a cold start', async () => {
    await boot([task('done'), task('moved'), task('same'), task('future', '08:00')]);
    await boot([task('moved', '07:30'), task('same')]);
    expect(mocks.invoke.mock.calls).toEqual([
      [dismiss, { target: 'todo:done' }],
      [dismiss, { target: 'todo:moved' }],
    ]);
    await boot([task('moved', '07:30'), task('same')]);
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
    expect(mocks.send).toHaveBeenCalledTimes(3);
  });

  it('cancels only the stale digest after one member changes', async () => {
    await boot([task('A', '05:00'), task('B', '05:05'), task('C')]);
    expect(mocks.send).toHaveBeenCalledWith('todo:reminder.missedTitle', expect.any(String),
      { force: true, target: 'todo:' });
    await boot([task('A', '05:00'), task('C')]);
    expect(mocks.invoke.mock.calls).toEqual([[dismiss, { target: 'todo:' }]]);
    expect(mocks.send).toHaveBeenCalledTimes(2);
  });

  it('keeps a failed cancellation until the next successful poll', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await boot([task('A')]);
    mocks.invoke.mockRejectedValueOnce(new Error('native bridge unavailable'));
    await boot([]);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.dynamicImportSettled();
    expect(mocks.invoke.mock.calls).toEqual([
      [dismiss, { target: 'todo:A' }],
      [dismiss, { target: 'todo:A' }],
    ]);
  });

  it('never cancels a rejected delivery or an unsent future task', async () => {
    mocks.send.mockResolvedValue(false);
    await boot([task('A'), task('B', '08:00')]);
    mocks.list.mockResolvedValue([]);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.dynamicImportSettled();
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('keeps desktop missed digests untargeted', async () => {
    mocks.android = false;
    await boot([task('A', '05:00'), task('B', '05:05')]);
    expect(mocks.send).toHaveBeenCalledWith('todo:reminder.missedTitle', expect.any(String), { force: true });
    await boot([]);
    expect(mocks.invoke).not.toHaveBeenCalled();
  });
});
