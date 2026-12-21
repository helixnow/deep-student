import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVfsHost, type VfsHost } from './harness.ts';

let vfs: VfsHost;
const invoke = <T = unknown>(command: string, args: Record<string, unknown> = {}) =>
  vfs.host.invoke(command, args) as Promise<T>;

beforeEach(async () => {
  vfs = await createVfsHost();
  vi.stubEnv('TZ', 'America/New_York');
  vi.useFakeTimers({ toFake: ['Date'] });
}, 120_000);

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await vfs?.dispose();
});

describe('todo upcoming calendar days', () => {
  it.each([
    ['2026-03-07T23:30', '2026-03-10', '2026-03-11', '2026-03-14', '2026-03-15'],
    ['2026-10-31T00:30', '2026-11-03', '2026-11-04', '2026-11-07', '2026-11-08'],
  ])('uses the same inclusive day boundaries for the list, badge and summary at %s', async (
    now, third, fourth, seventh, eighth,
  ) => {
    vi.setSystemTime(new Date(now));
    const list = await invoke<{ id: string }>('todo_create_list', { input: { title: 'Calendar' } });
    for (const dueDate of [third, fourth, seventh, eighth]) {
      await invoke('todo_create_item', {
        input: { todoListId: list.id, title: dueDate, dueDate, priority: 'high' },
      });
    }
    const upcoming = await invoke<{ dueDate: string }[]>('todo_list_upcoming', { days: 7, includeCompleted: false });
    const counts = await invoke<{ upcomingCount: number }>('todo_counts_snapshot');
    const summary = await invoke<{ upcomingHighPriority: { dueDate: string }[] }>('todo_get_active_summary');
    expect({
      dates: upcoming.map((item) => item.dueDate),
      count: counts.upcomingCount,
      imminent: summary.upcomingHighPriority.map((item) => item.dueDate),
    }).toEqual({ dates: [third, fourth, seventh], count: 3, imminent: [third] });
  });
});

describe('recurring reminder times', () => {
  interface Task {
    id: string;
    dueDate: string;
    dueTime: string;
    reminder: string;
    updatedAt: string;
  }

  it.each([
    ['2026-03-07', '03:10', '02:55', '2026-03-08', '01:55', '2026-03-09', '02:55'],
    ['2026-03-07', '03:10', '02:10', '2026-03-08', '01:10', '2026-03-09', '02:10'],
    ['2026-10-31', '02:10', '01:55', '2026-11-01', '01:55', '2026-11-02', '01:55'],
    ['2026-03-07', '09:00', '07:20', '2026-03-08', '07:20', '2026-03-09', '07:20'],
  ])('keeps the reminder for %s %s at %s across two completions', async (
    start, time, reminder, dstDay, onDstDay, after, onNextDay,
  ) => {
    vi.setSystemTime(new Date(start + 'T00:01'));
    const list = await invoke<{ id: string }>('todo_create_list', { input: { title: 'DST' } });
    let task = await invoke<Task>('todo_create_item', {
      input: { todoListId: list.id, title: 'Study', dueDate: start, dueTime: time, reminder: start + 'T' + reminder,
        repeatJson: JSON.stringify({ freq: 'daily', interval: 1, until: after }) },
    });
    for (const [dueDate, expected] of [[dstDay, onDstDay], [after, onNextDay]]) {
      await invoke('todo_toggle_item', { itemId: task.id, expectedUpdatedAt: task.updatedAt });
      const pending = await invoke<Task[]>('todo_list_reminders');
      expect(pending).toHaveLength(1);
      task = pending[0]!;
      expect(task).toMatchObject({ dueDate, dueTime: time, reminder: dueDate + 'T' + expected });
    }
    await invoke('todo_toggle_item', { itemId: task.id, expectedUpdatedAt: task.updatedAt });
    expect(await invoke('todo_list_reminders')).toEqual([]);
  });

  it('recognizes a shortcut made on the spring transition when changing dates in bulk', async () => {
    vi.setSystemTime(new Date('2026-03-08T00:01'));
    const list = await invoke<{ id: string }>('todo_create_list', { input: { title: 'Study' } });
    const task = await invoke<Task>('todo_create_item', {
      input: { todoListId: list.id, title: 'Exam', dueDate: '2026-03-08', dueTime: '03:10', reminder: '2026-03-08T01:55' },
    });
    await invoke('todo_batch_reschedule', { itemIds: [task.id], dueDate: '2026-03-09' });
    expect(await invoke('todo_list_reminders')).toMatchObject([{ id: task.id, reminder: '2026-03-09T02:55' }]);
  });
});
