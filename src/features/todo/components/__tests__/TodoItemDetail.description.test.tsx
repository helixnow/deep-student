import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { listPomodorosByTodo, usePomodoroStore } from '@/features/pomodoro';
import * as pomodoroApi from '@/features/pomodoro/api';
import type { TodoItem } from '../../types';

const { updateItemMock, toggleItemMock, deleteItemMock } = vi.hoisted(() => ({
  updateItemMock: vi.fn(async () => undefined),
  toggleItemMock: vi.fn(async () => undefined),
  deleteItemMock: vi.fn(async () => undefined),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: string | Record<string, unknown>) =>
      typeof opts === 'string' ? opts : (opts && typeof opts.defaultValue === 'string' ? opts.defaultValue : key),
    i18n: { language: 'zh-CN' },
  }),
}));

vi.mock('@/hooks/mobile', () => ({ haptics: { impact: vi.fn() } }));
vi.mock('@/app/navigation/androidBackCoordinator', () => ({
  registerBackHandler: () => () => {},
  BACK_PRIORITY: { overlay: 10 },
}));
vi.mock('@/features/pomodoro', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/features/pomodoro')>(),
  listPomodorosByTodo: vi.fn(async () => []),
}));
vi.mock('../../api', () => ({
  listAllTags: vi.fn(async () => []),
}));
vi.mock('../../stores/useTodoStore', () => ({
  useTodoStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      items: [],
      inputDrafts: {},
      updateItem: updateItemMock,
      toggleItem: toggleItemMock,
      deleteItem: deleteItemMock,
      createSubtask: vi.fn(),
    }),
}));

import { TodoItemDetail } from '../main/TodoItemDetail';

function makeItem(overrides: Partial<TodoItem> = {}): TodoItem {
  return {
    id: 'ti_desc_1',
    todoListId: 'tdl_inbox',
    title: '整理笔记',
    description: '',
    status: 'pending',
    priority: 'none',
    tagsJson: '[]',
    sortOrder: 0,
    attachmentsJson: '[]',
    createdAt: '2026-11-24T00:00:00Z',
    updatedAt: '2026-11-24T00:00:00Z',
    ...overrides,
  };
}

describe('TodoItemDetail focus controls', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    usePomodoroStore.getState().stop(false);
    usePomodoroStore.getState().updateSettings({ workDuration: 1500, countUp: false, strictMode: false });
  });

  afterEach(() => {
    act(() => {
      usePomodoroStore.getState().stop(false);
      usePomodoroStore.getState().updateSettings({ strictMode: false });
    });
    vi.useRealTimers();
  });

  it('refreshes interrupted work without a completion increment and rolls the task total over at local midnight', async () => {
    vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 30));
    const task = makeItem({ completedPomodoros: 0 });
    const records: pomodoroApi.PomodoroRecord[] = [];
    const create = vi.spyOn(pomodoroApi, 'createPomodoroRecord').mockImplementation(async (input) => {
      const record: pomodoroApi.PomodoroRecord = {
        id: 'interrupt', type: 'work', status: 'interrupted', ...input, createdAt: new Date().toISOString(),
      };
      records.push(record);
      return record;
    });
    vi.mocked(listPomodorosByTodo).mockImplementation(async () => [...records]);
    try {
      render(<TodoItemDetail item={task} onClose={vi.fn()} />);
      await act(async () => { await Promise.resolve(); });
      fireEvent.click(screen.getByRole('button', { name: 'todo:actions.startFocusSession' }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(75_000);
        usePomodoroStore.getState().stop();
        await usePomodoroStore.getState().flushPendingRecords();
      });
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ todoItemId: task.id, actualDuration: 75, status: 'interrupted' });
      expect(screen.getByText('todo:focusHistory.todayTotal')).toBeInTheDocument();
      vi.setSystemTime(new Date(2027, 0, 2, 0, 5));
      act(() => { window.dispatchEvent(new Event('focus')); });
      expect(screen.queryByText('todo:focusHistory.todayTotal')).toBeNull();
      expect(screen.getByText('todo:focusHistory.minutes')).toBeInTheDocument();
    } finally {
      create.mockRestore();
      vi.mocked(listPomodorosByTodo).mockResolvedValue([]);
    }
  });

  it('keeps the last history visible during an outage and recovers in place on retry', async () => {
    const task = makeItem();
    const started = new Date(Date.now() - 15_000).toISOString();
    const record: pomodoroApi.PomodoroRecord = {
      id: 'short', startTime: started, createdAt: new Date().toISOString(), type: 'work',
      duration: 1500, actualDuration: 15, status: 'interrupted', todoItemId: task.id,
    };
    vi.mocked(listPomodorosByTodo)
      .mockResolvedValueOnce([record])
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce([record, { ...record, id: 'later', actualDuration: 88 }]);
    const { rerender } = render(<TodoItemDetail item={task} onClose={vi.fn()} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText('todo:pomodoro.stats.seconds')).toBeInTheDocument();
    await act(async () => { rerender(<TodoItemDetail item={{ ...task, completedPomodoros: 1 }} onClose={vi.fn()} />); });
    expect(screen.getByText('todo:focusHistory.loadFailed')).toBeInTheDocument();
    expect(screen.getByText('todo:pomodoro.stats.seconds')).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'common:retry' })); });
    expect(screen.queryByText('todo:focusHistory.loadFailed')).toBeNull();
    expect(screen.getByText('todo:focusHistory.minutes')).toBeInTheDocument();
  });

  it('lets the IME consume Escape and modified Enter before the detail panel', () => {
    const onClose = vi.fn();
    render(<TodoItemDetail item={makeItem()} onClose={onClose} />);
    const title = screen.getByPlaceholderText('todo:placeholders.title');
    act(() => title.focus());
    fireEvent.keyDown(title, { key: 'Escape', isComposing: true });
    fireEvent.keyDown(title, { key: 'Enter', ctrlKey: true, keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();
    expect(title).toHaveFocus();
  });

  it('shows the configured focus duration independently of task estimates', () => {
    render(<TodoItemDetail item={makeItem({ description: '预计 15 分钟', estimatedPomodoros: 2 })} onClose={vi.fn()} />);
    expect(screen.getByText('todo:detail.focusDurationHint')).toBeInTheDocument();
    const start = screen.getByRole('button', { name: 'todo:actions.startFocusSession' });
    expect(start).toHaveAccessibleDescription(/25:00/);
    act(() => usePomodoroStore.getState().updateSettings({ workDuration: 1200 }));
    expect(start).toHaveAccessibleDescription(/20:00/);
    fireEvent.click(start);
    expect(usePomodoroStore.getState().sessionDuration).toBe(1200);
  });

  it('shows the active timer, pauses and resumes without starting the task over', () => {
    render(<TodoItemDetail item={makeItem()} onClose={vi.fn()} hideCloseButton />);
    fireEvent.click(screen.getByRole('button', { name: 'todo:actions.startFocusSession' }));
    const start = usePomodoroStore.getState().sessionStartTime;
    act(() => {
      vi.advanceTimersByTime(8000);
      usePomodoroStore.getState().tick();
    });
    expect(screen.getByText('pomodoro.modes.focusing')).toBeInTheDocument();
    expect(screen.getByRole('timer')).toHaveTextContent('24:52');
    fireEvent.click(screen.getByRole('button', { name: 'todo:pomodoro.controls.pause' }));
    expect(screen.getByText('pomodoro.modes.focusPaused')).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(60_000); });
    fireEvent.click(screen.getByRole('button', { name: 'todo:pomodoro.controls.resume' }));
    expect(usePomodoroStore.getState()).toMatchObject({ sessionStartTime: start, status: 'running', timeLeft: 1492 });
  });

  it('reflects an already-running strict session only on its own task', () => {
    const task = makeItem();
    usePomodoroStore.getState().updateSettings({ strictMode: true });
    usePomodoroStore.getState().start(task.id, task.title);
    const { rerender } = render(<TodoItemDetail item={task} onClose={vi.fn()} />);
    expect(screen.getByRole('timer')).toHaveTextContent('25:00');
    expect(screen.getByRole('button', { name: 'todo:pomodoro.strictHint' })).toBeDisabled();
    rerender(<TodoItemDetail key="other" item={makeItem({ id: 'other' })} onClose={vi.fn()} />);
    expect(screen.queryByRole('timer')).toBeNull();
    expect(screen.getByRole('button', { name: 'todo:actions.startFocusSession' })).toBeEnabled();
  });
});

describe('TodoItemDetail description immediate blur persistence (S4-09)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('commits description edit immediately on blur without waiting for a 300ms debounce timer', () => {
    vi.useFakeTimers();
    try {
      render(<TodoItemDetail item={makeItem()} onClose={vi.fn()} />);

      const textarea = screen.getByPlaceholderText('todo:placeholders.description');
      fireEvent.change(textarea, { target: { value: '补充微积分第三章例题' } });
      fireEvent.blur(textarea);

      // Must call updateItem synchronously on blur so reload < 300ms cannot drop edits
      expect(updateItemMock).toHaveBeenCalledTimes(1);
      expect(updateItemMock).toHaveBeenCalledWith({
        id: 'ti_desc_1',
        description: '补充微积分第三章例题',
        expectedUpdatedAt: '2026-11-24T00:00:00Z',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('flushes unblurred description synchronously on task switch (key remount) and visibly renders saved text after reload', () => {
    const note = '佩亚诺余项推导卡住，先看第 3 章例题再重做。';
    const taskA = makeItem({ id: 'ti_a', title: '泰勒展开推导' });
    const taskB = makeItem({ id: 'ti_b', title: '定积分换元' });

    const { rerender } = render(
      <TodoItemDetail key={taskA.id} item={taskA} onClose={vi.fn()} />,
    );

    const textarea = screen.getByPlaceholderText('todo:placeholders.description');
    fireEvent.change(textarea, { target: { value: note } });

    // Switch directly to taskB WITHOUT firing blur (matches programmatic .click() on another row)
    rerender(<TodoItemDetail key={taskB.id} item={taskB} onClose={vi.fn()} />);

    expect(updateItemMock).toHaveBeenCalledTimes(1);
    expect(updateItemMock).toHaveBeenCalledWith({
      id: 'ti_a',
      description: note,
      expectedUpdatedAt: '2026-11-24T00:00:00Z',
    });

    // Simulate reload + re-selecting taskA with persisted description from SQLite
    const reloadedTaskA = makeItem({
      id: 'ti_a',
      title: '泰勒展开推导',
      description: note,
      updatedAt: '2026-11-25T02:30:00Z',
    });
    const { container } = render(
      <TodoItemDetail key={reloadedTaskA.id} item={reloadedTaskA} onClose={vi.fn()} />,
    );

    const reloadedTextareas = screen.getAllByPlaceholderText('todo:placeholders.description');
    expect(reloadedTextareas[reloadedTextareas.length - 1]).toHaveValue(note);
    // Visible DOM text inside detail panel must also expose the saved description
    expect(container.querySelector('[data-todo-detail-panel]')?.textContent).toContain(note);
  });

  it('auto-saves description within 200ms while typing even if page reloads without blur', () => {
    vi.useFakeTimers();
    try {
      const note = '未失焦直接刷新也要保留的备注';
      const { unmount } = render(<TodoItemDetail item={makeItem()} onClose={vi.fn()} />);

      const textarea = screen.getByPlaceholderText('todo:placeholders.description');
      fireEvent.change(textarea, { target: { value: note } });
      expect(updateItemMock).not.toHaveBeenCalled();

      vi.advanceTimersByTime(200);
      expect(updateItemMock).toHaveBeenCalledTimes(1);
      expect(updateItemMock).toHaveBeenCalledWith({
        id: 'ti_desc_1',
        description: note,
        expectedUpdatedAt: '2026-11-24T00:00:00Z',
      });

      // Subsequent unmount must NOT send a duplicate write when already committed
      unmount();
      expect(updateItemMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
