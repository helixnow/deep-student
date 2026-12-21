/**
 * 到点提醒点通知直达那条待办：通知带 `todo:<id>`，路由处理器据此打开并选中它。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  send: vi.fn(async (..._args: unknown[]) => true),
  listReminderItems: vi.fn(),
  openTodoItem: vi.fn(async (_itemId: string) => undefined),
  routeHandler: null as null | ((target: string) => void),
}));

vi.mock('@/utils/systemNotification', () => ({ sendSystemNotification: mocks.send }));
vi.mock('@/utils/notificationRouting', () => ({
  initNotificationRouting: (handler: (target: string) => void) => {
    mocks.routeHandler = handler;
    return () => {
      mocks.routeHandler = null;
    };
  },
}));
vi.mock('@/features/learning-today/todayLearning', () => ({
  loadTodayLearning: vi.fn(async () => ({ cards: 0, mistakes: 0, notes: 0, dueNotes: [] })),
}));
vi.mock('@/i18n', () => ({
  default: { t: (key: string, options?: Record<string, unknown>) => (options?.title ? `${key}:${options.title}` : key) },
}));
vi.mock('../api', () => ({
  listReminderItems: (...args: unknown[]) => mocks.listReminderItems(...args),
  listTodayItems: vi.fn(async () => []),
}));
vi.mock('../openTodoItem', () => ({ openTodoItem: mocks.openTodoItem }));

import { initReminderScheduler, notifyReminderDataChanged, stopReminderScheduler } from '../reminderScheduler';
import { parseQuickAddInput } from '../quickAddParser';

/** 本地时间 YYYY-MM-DDTHH:MM，与后端 reminder 字段同格式 */
function reminderAgo(ms: number): string {
  const d = new Date(Date.now() - ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const HOUR = 3_600_000;

describe('todo reminder notifications', () => {
  beforeEach(() => {
    localStorage.clear();
    mocks.send.mockClear();
    mocks.openTodoItem.mockClear();
  });

  afterEach(() => {
    stopReminderScheduler();
    vi.useRealTimers();
    vi.restoreAllMocks();
    mocks.send.mockResolvedValue(true);
  });

  it('subtracts the requested minutes from the deadline even when local time skips an hour', () => {
    const parsed = parseQuickAddInput('明天03:10提交论文，提前15分钟提醒我', new Date(2026, 2, 7, 12));
    const due = new Date(2026, 2, 8, 3, 10);
    expect(parsed.dueDate).toBe('2026-03-08');
    expect(parsed.dueTime).toBe('03:10');
    expect(new Date(parsed.reminder!).getTime()).toBe(due.getTime() - 15 * 60_000);
  });

  it.each([
    ['2026-03-08', '03:10', '02:55'],
    ['2026-11-01', '02:10', '01:55'],
  ])('sends a rescheduled 15-minute shortcut exactly once across the clock change on %s', async (date, time, reminder) => {
    vi.useFakeTimers();
    const deadline = new Date(date + 'T' + time).getTime();
    vi.setSystemTime(deadline - 16 * 60_000);
    const item = { id: 'dst-' + date, title: '提交论文', dueDate: date, dueTime: time,
      reminder: date + 'T' + reminder, status: 'pending' };
    mocks.listReminderItems.mockResolvedValue([item]);
    initReminderScheduler();
    await vi.advanceTimersByTimeAsync(50_000);
    expect(mocks.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(45_000);
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith(
      'todo:reminder.notificationTitle:提交论文',
      'todo:reminder.notificationBodyWithDue',
      { force: true, target: 'todo:' + item.id },
    );
  });

  it('does not mark denied attempts as sent, even after 100 seconds', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 20, 12, 0));
    const item = { id: 'ti_permission', title: '核对考场', reminder: reminderAgo(0), status: 'pending' };
    mocks.listReminderItems.mockResolvedValue([item]);
    mocks.send.mockResolvedValue(false);
    initReminderScheduler();
    await vi.advanceTimersByTimeAsync(100_000);
    expect(mocks.send).toHaveBeenCalled();
    expect(localStorage.getItem('todo-reminders-fired-v1') ?? '').not.toContain(item.id);
    mocks.send.mockClear().mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(65_000);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('todo-reminders-fired-v1')).toContain(item.id);
  });

  it('drops a delayed reminder list as soon as an item is changed, even inside the debounce window', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 1, 5, 30));
    const row = { id: 'moved', title: '改期', status: 'pending', reminder: reminderAgo(0) };
    let release!: (items: typeof row[]) => void;
    mocks.listReminderItems.mockReturnValueOnce(new Promise(resolve => { release = resolve; }))
      .mockResolvedValue([{ ...row, reminder: reminderAgo(-60_000) }]);
    initReminderScheduler();
    await vi.advanceTimersByTimeAsync(0);
    notifyReminderDataChanged();
    release([row]);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(mocks.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('todo-reminders-fired-v1')).not.toContain(row.reminder);
  });

  it('delivers a recurring local time in a spring gap without accepting an invalid calendar date', async () => {
    vi.useFakeTimers();
    const reminder = new Date(2026, 2, 8, 2, 30);
    vi.setSystemTime(reminder.getTime() - 1000);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.listReminderItems.mockResolvedValue([
      { id: 'clock', title: '听力', reminder: '2026-03-08T02:30', status: 'pending' },
      { id: 'invalid', title: '不存在的日期', reminder: '2026-02-29T02:30', status: 'pending' },
    ]);
    initReminderScheduler();
    await vi.advanceTimersByTimeAsync(900);
    expect(mocks.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith(
      'todo:reminder.notificationTitle:听力', 'todo:reminder.notificationBody', { force: true, target: 'todo:clock' },
    );
    expect(localStorage.getItem('todo-reminders-fired-v1')).not.toContain('invalid');
  });

  it('ignores a late reminder list from the stopped window and checks the new window on focus', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 20, 6, 0));
    const oldItem = { id: 'old', title: '旧窗口', reminder: reminderAgo(0), status: 'pending' };
    let resolveOld!: (items: typeof oldItem[]) => void;
    mocks.listReminderItems.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }))
      .mockResolvedValue([]);
    const stop = initReminderScheduler();
    await vi.advanceTimersByTimeAsync(0);
    stop();
    initReminderScheduler();
    resolveOld([oldItem]);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.send).not.toHaveBeenCalled();
    mocks.listReminderItems.mockResolvedValue([{ ...oldItem, id: 'active', title: '当前窗口' }]);
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith(
      'todo:reminder.notificationTitle:当前窗口', 'todo:reminder.notificationBody',
      { force: true, target: 'todo:active' },
    );
    stopReminderScheduler();
    const count = mocks.listReminderItems.mock.calls.length;
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.listReminderItems).toHaveBeenCalledTimes(count);
  });

  it('retains confirmed delivery in memory when storage is full', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 20, 12, 0));
    mocks.listReminderItems.mockResolvedValue([
      { id: 'ti_full', title: '复习错题', reminder: reminderAgo(0), status: 'pending' },
    ]);
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === 'todo-reminders-fired-v1') throw new Error('quota');
      setItem.call(this, key, value);
    });
    initReminderScheduler();
    await vi.advanceTimersByTimeAsync(125_000);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it('tags a due reminder with its todo and opens that todo when the notification is tapped', async () => {
    mocks.listReminderItems.mockResolvedValue([
      { id: 'ti_1', title: '交线代作业', reminder: reminderAgo(60_000), status: 'pending' },
    ]);
    initReminderScheduler();

    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledWith(
      'todo:reminder.notificationTitle:交线代作业',
      'todo:reminder.notificationBody',
      { force: true, target: 'todo:ti_1' },
    ));

    mocks.routeHandler?.('todo:ti_1');
    await vi.waitFor(() => expect(mocks.openTodoItem).toHaveBeenCalledWith('ti_1'));
  });

  it('points a single missed reminder at its todo but leaves a multi-item digest untargeted', async () => {
    mocks.listReminderItems.mockResolvedValue([
      { id: 'ti_old', title: '旧任务', reminder: reminderAgo(2 * HOUR), status: 'pending' },
    ]);
    initReminderScheduler();
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledWith(
      'todo:reminder.missedTitle',
      expect.any(String),
      { force: true, target: 'todo:ti_old' },
    ));
    stopReminderScheduler();
    vi.useRealTimers();
    vi.restoreAllMocks();
    mocks.send.mockResolvedValue(true);

    localStorage.clear();
    mocks.send.mockClear();
    mocks.listReminderItems.mockResolvedValue([
      { id: 'ti_a', title: 'A', reminder: reminderAgo(2 * HOUR), status: 'pending' },
      { id: 'ti_b', title: 'B', reminder: reminderAgo(3 * HOUR), status: 'pending' },
    ]);
    initReminderScheduler();
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledWith(
      'todo:reminder.missedTitle',
      expect.any(String),
      { force: true },
    ));
  });

  it('ignores targets it does not understand', async () => {
    mocks.listReminderItems.mockResolvedValue([]);
    initReminderScheduler();
    mocks.routeHandler?.('todo:');
    mocks.routeHandler?.('something:else');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mocks.openTodoItem).not.toHaveBeenCalled();
  });
});
