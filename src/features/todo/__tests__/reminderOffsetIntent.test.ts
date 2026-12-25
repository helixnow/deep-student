import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TodoItem } from '../types';

const mocks = vi.hoisted(() => ({
  listReminderItems: vi.fn<() => Promise<TodoItem[]>>(async () => []),
  listTodayItems: vi.fn<() => Promise<TodoItem[]>>(async () => []),
  sendSystemNotification: vi.fn(async () => true),
  invoke: vi.fn(async () => null),
  isAndroid: false,
}));

vi.mock('../api', () => ({
  listReminderItems: mocks.listReminderItems,
  listTodayItems: mocks.listTodayItems,
}));

vi.mock('@/utils/systemNotification', () => ({
  sendSystemNotification: mocks.sendSystemNotification,
}));

vi.mock('@/utils/platform', () => ({
  isAndroidMobileShell: () => mocks.isAndroid,
  isMobilePlatform: () => mocks.isAndroid,
  isWebUiShell: () => false,
}));

vi.mock('@/utils/notificationRouting', () => ({
  initNotificationRouting: () => () => {},
}));

vi.mock('@/hooks/useEventRegistry', () => ({
  registerEventEntries: () => () => {},
}));

vi.mock('@/features/learning-today/todayLearning', () => ({
  loadTodayLearning: async () => ({ cards: 0, mistakes: 0, notes: 0 }),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
}));

import {
  initReminderScheduler,
  resolveReminderInstant,
  stopReminderScheduler,
} from '../reminderScheduler';

function makeTodo(overrides: Partial<TodoItem>): TodoItem {
  return {
    id: 'todo-1',
    todoListId: 'inbox',
    title: 'Reminder intent item',
    status: 'pending',
    priority: 'none',
    tagsJson: '[]',
    sortOrder: 0,
    attachmentsJson: '[]',
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

async function probeAt(dateOrIso: Date | string, items: TodoItem[], todayKey: string): Promise<string[]> {
  mocks.listReminderItems.mockResolvedValue(items);
  localStorage.setItem('todo-daily-digest-date-v1', todayKey);
  localStorage.setItem('learning-daily-digest-date-v1', todayKey);
  mocks.sendSystemNotification.mockClear();
  vi.setSystemTime(typeof dateOrIso === 'string' ? new Date(dateOrIso) : dateOrIso);
  initReminderScheduler();
  await vi.advanceTimersByTimeAsync(10);
  const targets = mocks.sendSystemNotification.mock.calls.map(
    (call: unknown[]) => (call[2] as { target?: string } | undefined)?.target ?? '',
  );
  stopReminderScheduler();
  return targets;
}

describe('reminderScheduler three-state reminderOffsetMinutes handling (B9-07 §2.2 & v6 alignment)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    localStorage.clear();
    mocks.isAndroid = false;
  });

  afterEach(() => {
    stopReminderScheduler();
    vi.useRealTimers();
  });

  it('fires explicit fixed (null) at exact local wall time without back-solving offset, and relative (number) at dueAt - offset', async () => {
    const fixedItem = makeTodo({
      id: 'todo-fixed',
      title: 'Fixed clock',
      dueDate: '2030-11-03',
      dueTime: '02:10',
      reminder: '2030-11-03T01:55',
      reminderOffsetMinutes: null,
    });
    const relativeItem = makeTodo({
      id: 'todo-rel-60',
      title: 'Relative 60m',
      dueDate: '2030-11-03',
      dueTime: '02:10',
      reminder: '2030-11-03T01:55', // Intentionally differs from 01:10 to prove relative offset computes dueAt - 60m
      reminderOffsetMinutes: 60,
    });

    const relAt = resolveReminderInstant(relativeItem);
    const fixedAt = resolveReminderInstant(fixedItem);
    expect(relAt).toBe(new Date(2030, 10, 3, 2, 10, 0, 0).getTime() - 60 * 60_000);
    expect(fixedAt).toBe(new Date(2030, 10, 3, 1, 55, 0, 0).getTime());

    // Relative 60m fires at dueAt - 60m; fixed 01:55 fires at local 01:55.
    const earlier = Math.min(relAt, fixedAt);
    const later = Math.max(relAt, fixedAt);
    const firstTargets = await probeAt(new Date(earlier), [fixedItem, relativeItem], '2030-11-03');
    const secondTargets = await probeAt(new Date(later), [fixedItem, relativeItem], '2030-11-03');
    expect(new Set([...firstTargets, ...secondTargets])).toEqual(new Set(['todo:todo-rel-60', 'todo:todo-fixed']));
    expect(firstTargets.length).toBe(1);
    expect(secondTargets.length).toBe(1);
  });

  it('handles NY fall-back 6 timestamps (when in America/New_York), spring-forward, all-day 09:00 anchor, and offset=0', async () => {
    const fixedOld = makeTodo({
      id: 'fixed-old', dueDate: '2030-11-03', dueTime: '02:10',
      reminder: '2030-11-03T01:55', reminderOffsetMinutes: null,
    });
    const fixedNew = makeTodo({
      id: 'fixed-new', dueDate: '2030-11-03', dueTime: '02:10',
      reminder: '2030-11-03T01:55', reminderOffsetMinutes: null,
    });
    const rel15 = makeTodo({
      id: 'rel-15', dueDate: '2030-11-03', dueTime: '02:10',
      reminder: '2030-11-03T01:55', reminderOffsetMinutes: 15,
    });
    const legacyUndef = makeTodo({
      id: 'legacy-undef', dueDate: '2030-11-03', dueTime: '02:10',
      reminder: '2030-11-03T01:55',
    });

    expect(resolveReminderInstant(fixedOld)).toBe(new Date(2030, 10, 3, 1, 55, 0, 0).getTime());
    expect(resolveReminderInstant(rel15)).toBe(new Date(2030, 10, 3, 2, 10, 0, 0).getTime() - 15 * 60_000);
    expect(resolveReminderInstant(legacyUndef)).toBe(new Date(2030, 10, 3, 2, 10, 0, 0).getTime() - 15 * 60_000);

    // Exact 6-timestamp UTC verification under America/New_York fall-back.
    if (new Date(2030, 10, 3, 1, 55, 0, 0).toISOString() === '2030-11-03T05:55:00.000Z') {
      const items = [fixedOld, fixedNew, rel15, legacyUndef];
      expect(await probeAt('2030-11-03T05:54:59.999Z', items, '2030-11-03')).toEqual([]);
      expect(await probeAt('2030-11-03T05:55:00.000Z', items, '2030-11-03')).toEqual(['todo:fixed-old', 'todo:fixed-new']);
      expect(await probeAt('2030-11-03T05:55:00.001Z', items, '2030-11-03')).toEqual([]);
      expect(await probeAt('2030-11-03T06:54:59.999Z', items, '2030-11-03')).toEqual([]);
      expect(await probeAt('2030-11-03T06:55:00.000Z', items, '2030-11-03')).toEqual(['todo:rel-15', 'todo:legacy-undef']);
      expect(await probeAt('2030-11-03T06:55:00.001Z', items, '2030-11-03')).toEqual([]);
    }

    // Spring-forward relative 15m + all-day 09:00 anchor + offset=0 on-time.
    const springRel15 = makeTodo({
      id: 'spring-15', dueDate: '2030-03-10', dueTime: '03:10',
      reminder: '2030-03-10T01:55', reminderOffsetMinutes: 15,
    });
    expect(resolveReminderInstant(springRel15)).toBe(new Date(2030, 2, 10, 3, 10, 0, 0).getTime() - 15 * 60_000);

    const allDayRel60 = makeTodo({
      id: 'allday-60', dueDate: '2030-05-01',
      reminder: '2030-05-01T08:00', reminderOffsetMinutes: 60,
    });
    const allDayRel0 = makeTodo({
      id: 'allday-0', dueDate: '2030-05-01',
      reminder: '2030-05-01T09:00', reminderOffsetMinutes: 0,
    });
    expect(resolveReminderInstant(allDayRel60)).toBe(new Date(2030, 4, 1, 8, 0, 0, 0).getTime());
    expect(resolveReminderInstant(allDayRel0)).toBe(new Date(2030, 4, 1, 9, 0, 0, 0).getTime());
  });

  it('dismisses obsolete Android notification when reminderOffsetMinutes switches on the same wall clock (null -> 15)', async () => {
    mocks.isAndroid = true;
    const base = {
      id: 'android-1',
      dueDate: '2030-11-03',
      dueTime: '02:10',
      reminder: '2030-11-03T01:55',
    };
    const fixed = makeTodo({ ...base, reminderOffsetMinutes: null });
    const relative = makeTodo({ ...base, reminderOffsetMinutes: 15 });

    const fixedAt = resolveReminderInstant(fixed);
    await probeAt(new Date(fixedAt), [fixed], '2030-11-03');
    mocks.invoke.mockClear();

    await probeAt(new Date(fixedAt + 5 * 60_000), [relative], '2030-11-03');
    const dismissCalls = mocks.invoke.mock.calls.filter(
      (call: unknown[]) => call[0] === 'plugin:notification|dismiss_todo',
    );
    expect(dismissCalls).toHaveLength(1);
    expect(dismissCalls[0][1]).toEqual({ target: 'todo:android-1' });
  });

  it('falls back to local wall-clock reminder when reminderOffsetMinutes is negative, non-integer, or NaN', async () => {
    const negItem = makeTodo({
      id: 'neg-1',
      dueDate: '2030-05-01',
      dueTime: '14:00',
      reminder: '2030-05-01T13:00',
      reminderOffsetMinutes: -10,
    });
    const floatItem = makeTodo({
      id: 'float-1',
      dueDate: '2030-05-01',
      dueTime: '14:00',
      reminder: '2030-05-01T13:00',
      reminderOffsetMinutes: 1.5,
    });
    const nanItem = makeTodo({
      id: 'nan-1',
      dueDate: '2030-05-01',
      dueTime: '14:00',
      reminder: '2030-05-01T13:00',
      reminderOffsetMinutes: Number.NaN,
    });

    const expected1300 = new Date(2030, 4, 1, 13, 0, 0, 0).getTime();
    expect(resolveReminderInstant(negItem)).toBe(expected1300);
    expect(resolveReminderInstant(floatItem)).toBe(expected1300);
    expect(resolveReminderInstant(nanItem)).toBe(expected1300);

    // Must fire at 13:00 local (17:00Z in EDT), NEVER delayed to 14:10 local (18:10Z).
    expect(await probeAt(new Date(expected1300), [negItem], '2030-05-01')).toEqual(['todo:neg-1']);
    expect(await probeAt(new Date(new Date(2030, 4, 1, 14, 10, 0, 0).getTime()), [negItem], '2030-05-01')).toEqual([]);
  });
});
