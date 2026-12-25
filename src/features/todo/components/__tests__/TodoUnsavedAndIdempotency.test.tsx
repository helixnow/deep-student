import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TodoItem, TodoList } from '../../types';

const {
  createTodoItemApiMock,
  deleteTodoItemApiMock,
  toggleTodoItemApiMock,
  createTodoListApiMock,
  updateTodoItemApiMock,
  listTodoItemsApiMock,
  reorderTodoItemsApiMock,
  listTodayItemsApiMock,
  listOverdueItemsApiMock,
  getTodoCountsSnapshotApiMock,
  getTodoTrashCountsApiMock,
  getActiveTodoSummaryApiMock,
} = vi.hoisted(() => ({
  createTodoItemApiMock: vi.fn(),
  deleteTodoItemApiMock: vi.fn(),
  toggleTodoItemApiMock: vi.fn(),
  createTodoListApiMock: vi.fn(),
  updateTodoItemApiMock: vi.fn(),
  listTodoItemsApiMock: vi.fn(async (): Promise<TodoItem[]> => []),
  reorderTodoItemsApiMock: vi.fn(),
  listTodayItemsApiMock: vi.fn(async () => []),
  listOverdueItemsApiMock: vi.fn(async () => []),
  getTodoCountsSnapshotApiMock: vi.fn(async () => null),
  getTodoTrashCountsApiMock: vi.fn(async () => null),
  getActiveTodoSummaryApiMock: vi.fn(async () => null),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: string | Record<string, unknown>) =>
      typeof opts === 'string'
        ? opts
        : opts && typeof opts.defaultValue === 'string'
          ? opts.defaultValue
          : key,
    i18n: { language: 'zh-CN' },
  }),
}));

vi.mock('@/hooks/mobile', () => ({ haptics: { impact: vi.fn() } }));
vi.mock('@/hooks/useMediaQuery', () => ({ useMediaQuery: () => false }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => ({ isSmallScreen: false }) }));
vi.mock('@/app/navigation/androidBackCoordinator', () => ({
  registerBackHandler: () => () => {},
  BACK_PRIORITY: { overlay: 10, view: 5 },
}));
vi.mock('@/features/pomodoro', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/features/pomodoro')>(),
  listPomodorosByTodo: vi.fn(async () => []),
}));
vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

vi.mock('../../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api')>();
  return {
    ...actual,
    listAllTags: vi.fn(async () => []),
    createTodoItem: createTodoItemApiMock,
    deleteTodoItem: deleteTodoItemApiMock,
    toggleTodoItem: toggleTodoItemApiMock,
    createTodoList: createTodoListApiMock,
    updateTodoItem: updateTodoItemApiMock,
    listTodoItems: listTodoItemsApiMock,
    reorderTodoItems: reorderTodoItemsApiMock,
    listTodayItems: listTodayItemsApiMock,
    listOverdueItems: listOverdueItemsApiMock,
    getTodoCountsSnapshot: getTodoCountsSnapshotApiMock,
    getTodoTrashCounts: getTodoTrashCountsApiMock,
    getActiveTodoSummary: getActiveTodoSummaryApiMock,
  };
});

import { useTodoStore } from '../../stores/useTodoStore';
import { detailBackTarget } from '../../types';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { TodoItemDetail } from '../main/TodoItemDetail';
import { TodoQuickAdd } from '../main/TodoQuickAdd';
import { SubtaskSection } from '../main/detail/SubtaskSection';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeItem(overrides: Partial<TodoItem> = {}): TodoItem {
  return {
    id: 'ti_u03_1',
    todoListId: 'tdl_inbox',
    title: '高数习题整理',
    description: '原始备注',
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

const INBOX: TodoList = {
  id: 'tdl_inbox',
  title: '收件箱',
  sortOrder: 0,
  isDefault: true,
  isFavorite: false,
  createdAt: '2026-11-20T00:00:00Z',
  updatedAt: '2026-11-20T00:00:00Z',
};

describe('U03 Todo dirty-form protection & rapid double-click idempotency', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('prefers-reduced-motion'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    useTodoStore.setState({
      lists: [INBOX],
      activeListId: INBOX.id,
      items: [],
      selectedItemId: null,
      quickAddPreset: null,
      inputDrafts: {},
      failedTextEdits: {},
      isLoadingItems: false,
      isLoadingLists: false,
      itemsRequestVersion: 0,
      error: null,
      filter: {
        view: 'all',
        search: '',
        priorityFilter: null,
        showCompleted: false,
        sortBy: 'manual',
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  describe('TodoItemDetail unsaved changes guard', () => {
    function ConnectedDetail({ id }: { id: string }) {
      const item = useTodoStore((state) => state.items.find((row) => row.id === id));
      return item ? <TodoItemDetail key={id} item={item} onClose={vi.fn()} /> : null;
    }

    it('keeps a failed edit visible after blur and retries the same text without a false Saved indicator', async () => {
      const item = makeItem({ id: 'edit-offline' });
      const draft = '函数连续的证明 · proof of continuity';
      const write = deferred<TodoItem>();
      useTodoStore.setState({ items: [item] });
      updateTodoItemApiMock.mockReturnValueOnce(write.promise);
      render(<ConnectedDetail id={item.id} />);
      const input = screen.getByTestId('todo-detail-description');
      fireEvent.change(input, { target: { value: draft } });
      fireEvent.blur(input);
      await act(async () => { write.reject(new Error('offline')); });
      expect(screen.queryByLabelText('todo:detail.saved')).toBeNull();
      expect(input).toHaveValue(draft);
      expect(useTodoStore.getState().items[0].description).toBe(item.description);
      const saved = { ...item, description: draft };
      updateTodoItemApiMock.mockResolvedValueOnce(saved);
      listTodoItemsApiMock.mockResolvedValue([saved]);
      const retry = screen.getByRole('button', { name: 'common:retry' });
      retry.focus();
      await act(async () => { fireEvent.click(retry); });
      expect(input).toHaveFocus();
      expect(updateTodoItemApiMock).toHaveBeenCalledTimes(2);
      expect(updateTodoItemApiMock).toHaveBeenLastCalledWith({
        id: item.id,
        description: draft,
        expectedUpdatedAt: item.updatedAt,
      });
      expect(screen.getByLabelText('todo:detail.saved')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'common:retry' })).toBeNull();
      expect(useTodoStore.getState().items[0].description).toBe(draft);
    });

    it('forgets failed text when the user restores the original without another write', async () => {
      const item = makeItem({ id: 'edit-revert' });
      useTodoStore.setState({ items: [item] });
      updateTodoItemApiMock.mockRejectedValueOnce(new Error('offline'));
      const { rerender } = render(<ConnectedDetail id={item.id} />);
      const input = screen.getByTestId('todo-detail-description');
      fireEvent.change(input, { target: { value: 'Discard this text' } });
      await act(async () => { fireEvent.blur(input); });
      expect(screen.getByText('todo:detail.textSaveFailed')).toBeInTheDocument();
      fireEvent.change(input, { target: { value: item.description } });
      await act(async () => { fireEvent.blur(input); });
      expect(screen.queryByText('todo:detail.textSaveFailed')).toBeNull();
      rerender(<ConnectedDetail id="other" />);
      rerender(<ConnectedDetail id={item.id} />);
      expect(screen.getByTestId('todo-detail-description')).toHaveValue(item.description);
      expect(updateTodoItemApiMock).toHaveBeenCalledTimes(1);
    });

    it('retries both fields after two overlapping writes fail, even if the second snapshot contained the optimistic title', async () => {
      const item = makeItem({ id: 'overlapping-offline' });
      const saved = { ...item, title: 'Revised title', description: '新的证明' };
      const titleWrite = deferred<TodoItem>();
      const bothWrite = deferred<TodoItem>();
      useTodoStore.setState({ items: [item] });
      updateTodoItemApiMock.mockReturnValueOnce(titleWrite.promise).mockReturnValueOnce(bothWrite.promise)
        .mockResolvedValueOnce(saved);
      listTodoItemsApiMock.mockResolvedValue([saved]);
      render(<ConnectedDetail id={item.id} />);
      const title = screen.getByLabelText('todo:placeholders.title');
      const description = screen.getByTestId('todo-detail-description');
      fireEvent.change(title, { target: { value: saved.title } });
      fireEvent.blur(title);
      fireEvent.change(description, { target: { value: saved.description } });
      fireEvent.blur(description);
      await act(async () => {
        titleWrite.reject(new Error('offline'));
        bothWrite.reject(new Error('offline'));
      });
      expect(title).toHaveValue(saved.title);
      expect(description).toHaveValue(saved.description);
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'common:retry' })); });
      expect(updateTodoItemApiMock).toHaveBeenCalledTimes(3);
      expect(updateTodoItemApiMock).toHaveBeenLastCalledWith({
        id: item.id,
        title: saved.title,
        description: saved.description,
        expectedUpdatedAt: item.updatedAt,
      });
      expect(screen.queryByText('todo:detail.textSaveFailed')).toBeNull();
    });

    it('restores an unmounted failed title only for its own task and honors discard', async () => {
      const a = makeItem({ id: 'offline-a' });
      const b = makeItem({ id: 'offline-b', title: 'Another list' });
      const write = deferred<TodoItem>();
      useTodoStore.setState({ items: [a, b] });
      updateTodoItemApiMock.mockReturnValueOnce(write.promise);
      const { rerender } = render(<ConnectedDetail id={a.id} />);
      const title = () => screen.getByPlaceholderText('todo:placeholders.title');
      fireEvent.change(title(), { target: { value: '未保存的标题' } });
      rerender(<ConnectedDetail id={b.id} />);
      await act(async () => { write.reject(new Error('offline')); });
      expect(title()).toHaveValue(b.title);
      rerender(<ConnectedDetail id={a.id} />);
      expect(title()).toHaveValue('未保存的标题');
      fireEvent.keyDown(title(), { key: 'Escape' });
      fireEvent.click(screen.getByTestId('unsaved-changes-discard'));
      rerender(<ConnectedDetail id={b.id} />);
      rerender(<ConnectedDetail id={a.id} />);
      expect(title()).toHaveValue(a.title);
      expect(updateTodoItemApiMock).toHaveBeenCalledTimes(1);
    });

    it('retains an intentionally cleared description if the list changes before unmount flush', async () => {
      const item = makeItem({ id: 'clear-before-switch' });
      useTodoStore.setState({ items: [item] });
      updateTodoItemApiMock.mockRejectedValueOnce(new Error('offline'));
      render(<ConnectedDetail id={item.id} />);
      fireEvent.change(screen.getByLabelText('todo:fields.description'), { target: { value: '' } });
      await act(async () => { useTodoStore.setState({ activeListId: 'another-list', items: [] }); });
      expect(updateTodoItemApiMock).toHaveBeenCalledWith({
        id: item.id,
        description: '',
        expectedUpdatedAt: item.updatedAt,
      });
      act(() => { useTodoStore.setState({ activeListId: item.todoListId, items: [item] }); });
      expect(screen.getByLabelText('todo:fields.description')).toHaveValue('');
      expect(screen.getByText('todo:detail.textSaveFailed')).toBeInTheDocument();
      fireEvent.keyDown(screen.getByLabelText('todo:fields.description'), { key: 'Escape' });
      fireEvent.click(screen.getByTestId('unsaved-changes-discard'));
      expect(screen.getByLabelText('todo:fields.description')).toHaveValue(item.description);
    });

    it('closes immediately on Escape or close button when form is clean', () => {
      const onClose = vi.fn();
      const { container } = render(<TodoItemDetail item={makeItem()} onClose={onClose} />);

      fireEvent.click(screen.getByRole('button', { name: 'common:actions.close' }));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('unsaved-changes-guard-bar')).toBeNull();

      onClose.mockClear();
      fireEvent.keyDown(container.querySelector('[data-todo-detail-panel]')!, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('unsaved-changes-guard-bar')).toBeNull();
    });

    it('prompts inline instead of silently discarding description edits on Escape, supports continue editing and discard without persisting', () => {
      vi.useFakeTimers();
      const onClose = vi.fn();
      const item = makeItem();
      useTodoStore.setState({ items: [item] });

      const { unmount } = render(<TodoItemDetail item={item} onClose={onClose} />);

      const desc = screen.getByTestId('todo-detail-description') as HTMLTextAreaElement;
      fireEvent.change(desc, { target: { value: '还没保存的重要推导笔记' } });

      // Accidental Escape before 200ms auto-save must NOT wipe text or close immediately
      fireEvent.keyDown(desc, { key: 'Escape' });

      expect(onClose).not.toHaveBeenCalled();
      expect(desc.value).toBe('还没保存的重要推导笔记');
      const guardBar = screen.getByTestId('unsaved-changes-guard-bar');
      expect(guardBar).toHaveTextContent('有未保存修改，确定放弃？');
      expect(screen.getByTestId('unsaved-changes-continue')).toHaveTextContent('继续编辑');
      expect(screen.getByTestId('unsaved-changes-discard')).toHaveTextContent('放弃修改');

      // Advancing past 200ms while confirmation prompt is open must NOT auto-save behind the user's back
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(updateTodoItemApiMock).not.toHaveBeenCalled();
      expect(screen.getByTestId('unsaved-changes-guard-bar')).toBeInTheDocument();

      // Clicking "继续编辑" dismisses prompt and preserves typed text
      fireEvent.click(screen.getByTestId('unsaved-changes-continue'));
      expect(screen.queryByTestId('unsaved-changes-guard-bar')).toBeNull();
      expect(desc.value).toBe('还没保存的重要推导笔记');
      expect(onClose).not.toHaveBeenCalled();

      // Clicking Close button while still dirty shows inline prompt again
      fireEvent.click(screen.getByRole('button', { name: 'common:actions.close' }));
      expect(screen.getByTestId('unsaved-changes-guard-bar')).toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();

      // Clicking "放弃修改" reverts draft, closes panel, and unmount does NOT save discarded text
      fireEvent.click(screen.getByTestId('unsaved-changes-discard'));
      expect(onClose).toHaveBeenCalledTimes(1);
      unmount();
      expect(updateTodoItemApiMock).not.toHaveBeenCalled();
    });

    it('closes cleanly without prompting after Cmd+Enter flushes edits', async () => {
      const item = makeItem();
      updateTodoItemApiMock.mockResolvedValue({ ...item, title: '已保存新标题' });
      useTodoStore.setState({ items: [item] });
      const onClose = vi.fn();

      const { container } = render(<TodoItemDetail item={item} onClose={onClose} />);
      const titleInput = screen.getByPlaceholderText('todo:placeholders.title');
      fireEvent.change(titleInput, { target: { value: '已保存新标题' } });

      fireEvent.keyDown(container.querySelector('[data-todo-detail-panel]')!, {
        key: 'Enter',
        metaKey: true,
      });

      await waitFor(() => {
        expect(updateTodoItemApiMock).toHaveBeenCalledWith({
          id: item.id,
          title: '已保存新标题',
          expectedUpdatedAt: item.updatedAt,
        });
      });

      fireEvent.click(screen.getByRole('button', { name: 'common:actions.close' }));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('unsaved-changes-guard-bar')).toBeNull();
    });
  });

  describe('useTodoStore rapid double-click / weak-network idempotency', () => {
    it('keeps the exact reorder and a later creation in the same list in order', async () => {
      const parent = makeItem({ id: 'P' });
      const children = ['A', 'B'].map((id, i) => makeItem({ id, parentId: 'P', sortOrder: i + 1 }));
      const current = [parent, ...children];
      useTodoStore.setState({ items: current });
      listTodoItemsApiMock.mockResolvedValueOnce(current);
      const sorting = deferred<void>();
      reorderTodoItemsApiMock.mockReturnValueOnce(sorting.promise);
      createTodoItemApiMock.mockResolvedValueOnce(makeItem({ id: 'C', parentId: 'P' }));
      const order = useTodoStore.getState().reorderSubtasks('P', ['B', 'A']);
      await waitFor(() => expect(reorderTodoItemsApiMock).toHaveBeenCalledWith(INBOX.id, ['P', 'B', 'A']));
      const add = useTodoStore.getState().createItem({ todoListId: INBOX.id, title: 'C', parentId: 'P' });
      expect(createTodoItemApiMock).not.toHaveBeenCalled();
      sorting.resolve();
      await Promise.all([order, add]);
      expect(createTodoItemApiMock).toHaveBeenCalledTimes(1);
    });

    it('deduplicates concurrent identical createItem calls under weak network latency and releases lock in finally', async () => {
      const slowCreate = deferred<TodoItem>();
      createTodoItemApiMock.mockReturnValueOnce(slowCreate.promise);

      const input = { todoListId: INBOX.id, title: '弱网双击测试待办', priority: 'high' as const };
      const p1 = useTodoStore.getState().createItem(input);
      const p2 = useTodoStore.getState().createItem(input);

      expect(createTodoItemApiMock).toHaveBeenCalledTimes(1);

      const created = makeItem({ id: 'ti_dedup_1', title: '弱网双击测试待办', priority: 'high' });
      listTodoItemsApiMock.mockResolvedValue([created]);
      slowCreate.resolve(created);

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toBe(created);
      expect(r2).toBe(created);
      expect(useTodoStore.getState().items.filter((i) => i.id === 'ti_dedup_1')).toHaveLength(1);

      // Lock must be released after rejection so retry works cleanly
      const failingCreate = deferred<TodoItem>();
      createTodoItemApiMock.mockReturnValueOnce(failingCreate.promise);
      const retryInput = { todoListId: INBOX.id, title: '弱网重试待办' };
      const pFail = useTodoStore.getState().createItem(retryInput);
      failingCreate.reject(new Error('network timeout'));
      await expect(pFail).rejects.toThrow('network timeout');

      const retryCreated = makeItem({ id: 'ti_retry_1', title: '弱网重试待办' });
      createTodoItemApiMock.mockResolvedValueOnce(retryCreated);
      await expect(useTodoStore.getState().createItem(retryInput)).resolves.toEqual(retryCreated);
      expect(createTodoItemApiMock).toHaveBeenCalledTimes(3);
    });

    it('deduplicates concurrent identical createList and updateItem calls while in flight', async () => {
      const slowList = deferred<TodoList>();
      createTodoListApiMock.mockReturnValueOnce(slowList.promise);

      const lp1 = useTodoStore.getState().createList('期末复习');
      const lp2 = useTodoStore.getState().createList('期末复习');
      expect(createTodoListApiMock).toHaveBeenCalledTimes(1);
      const createdList: TodoList = { ...INBOX, id: 'tdl_exam', title: '期末复习', isDefault: false };
      slowList.resolve(createdList);
      await Promise.all([lp1, lp2]);

      const baseItem = makeItem({ id: 'ti_upd_1' });
      useTodoStore.setState({ items: [baseItem] });
      const slowUpdate = deferred<TodoItem>();
      updateTodoItemApiMock.mockReturnValueOnce(slowUpdate.promise);

      const up1 = useTodoStore.getState().updateItem({ id: 'ti_upd_1', description: '同一份保存' });
      const up2 = useTodoStore.getState().updateItem({ id: 'ti_upd_1', description: '同一份保存' });
      expect(updateTodoItemApiMock).toHaveBeenCalledTimes(1);

      slowUpdate.resolve({ ...baseItem, description: '同一份保存' });
      await Promise.all([up1, up2]);
    });
  });

  it('opens a long child title without completing it and returns to the existing parent', () => {
    const item = makeItem();
    const sub = makeItem({ id: 'child', parentId: item.id, title: '分别写出先验概率和条件概率' });
    useTodoStore.setState({ items: [item, sub], selectedItemId: item.id });
    render(<SubtaskSection item={item} subtasks={[sub]} />);
    fireEvent.click(screen.getByText(sub.title));
    expect(useTodoStore.getState().selectedItemId).toBe(sub.id);
    expect(toggleTodoItemApiMock).not.toHaveBeenCalled();
    expect(detailBackTarget([item, sub], sub)).toBe(item.id);
    expect(detailBackTarget([sub], sub)).toBeNull();
  });

  it('only offers completion undo after saving and conditions the reopen on that exact revision', async () => {
    const item = makeItem();
    const sub = makeItem({ id: 'child', parentId: item.id });
    const saved = deferred<TodoItem>();
    toggleTodoItemApiMock.mockReturnValueOnce(saved.promise);
    useTodoStore.setState({ items: [item, sub] });
    const write = useTodoStore.getState().toggleItem(item.id);
    expect(showGlobalNotification).not.toHaveBeenCalled();
    saved.resolve({ ...item, status: 'completed', updatedAt: '2026-11-24T00:01:00Z' });
    await write;
    const action = vi.mocked(showGlobalNotification).mock.calls[0]?.[3]?.action;
    expect(action).toBeDefined();
    updateTodoItemApiMock.mockResolvedValueOnce(item);
    await action!.onClick();
    expect(updateTodoItemApiMock).toHaveBeenCalledExactlyOnceWith({
      id: item.id, status: 'pending', expectedUpdatedAt: '2026-11-24T00:01:00Z',
    });
    expect(toggleTodoItemApiMock).toHaveBeenCalledTimes(1);
  });

  describe('TodoQuickAdd & SubtaskSection double-click guards', () => {
    it('acknowledges the actual saved title and cross-midnight reminder, then undoes only that id without losing the next draft', async () => {
      const slow = deferred<TodoItem>();
      createTodoItemApiMock.mockResolvedValueOnce(makeItem({ id: 'first', title: '第一项' }))
        .mockReturnValueOnce(slow.promise);
      deleteTodoItemApiMock.mockResolvedValueOnce(undefined);
      render(<TodoQuickAdd />);
      const input = screen.getByPlaceholderText('todo:actions.quickAddPlaceholder');
      fireEvent.change(input, { target: { value: '第一项' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await screen.findByText('第一项');
      fireEvent.change(input, { target: { value: '第二项' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.change(input, { target: { value: '下一份报告 !高' } });
      expect(screen.queryByText('英语作业')).toBeNull();
      slow.resolve(makeItem({
        id: 'saved-english', title: '英语作业', dueDate: '2030-05-11', dueTime: '00:10',
        reminder: '2030-05-10T23:55',
      }));
      await screen.findByText('英语作业');
      const receipt = screen.getByRole('status');
      expect(receipt).toHaveTextContent('00:10');
      expect(receipt).toHaveTextContent('23:55');
      expect(receipt).toHaveTextContent('5月10日');
      expect(receipt).toHaveTextContent('5月11日');
      expect(receipt).not.toHaveTextContent('第一项');
      fireEvent.click(screen.getByRole('button', { name: 'todo:notifications.undo' }));
      await screen.findByText('todo:quickAdd.undone');
      expect(deleteTodoItemApiMock).toHaveBeenCalledExactlyOnceWith('saved-english');
      expect(showGlobalNotification).not.toHaveBeenCalled();
      expect(input).toHaveValue('下一份报告 !高');
      expect(input).toHaveFocus();
    });

    it('retains the saved receipt on a failed undo and never replaces a newer receipt when retry completes', async () => {
      const slow = deferred<void>();
      createTodoItemApiMock.mockResolvedValueOnce(makeItem({ id: 'first', title: '物理' }))
        .mockResolvedValueOnce(makeItem({ id: 'second', title: '化学' }));
      deleteTodoItemApiMock.mockRejectedValueOnce(new Error('offline')).mockReturnValueOnce(slow.promise);
      render(<TodoQuickAdd />);
      const input = screen.getByPlaceholderText('todo:actions.quickAddPlaceholder');
      fireEvent.change(input, { target: { value: '物理' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      const undo = await screen.findByRole('button', { name: 'todo:notifications.undo' });
      fireEvent.click(undo);
      await waitFor(() => expect(undo).toBeEnabled());
      expect(screen.getByRole('status')).toHaveTextContent('物理');
      expect(showGlobalNotification).toHaveBeenCalledWith('error', 'offline', expect.anything(), undefined);
      fireEvent.click(undo);
      fireEvent.click(undo);
      expect(undo).toBeDisabled();
      expect(deleteTodoItemApiMock).toHaveBeenCalledTimes(2);
      fireEvent.change(input, { target: { value: '化学' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await screen.findByText('化学');
      await act(async () => slow.resolve());
      expect(screen.getByRole('status')).toHaveTextContent('化学');
      expect(screen.getByRole('button', { name: 'todo:notifications.undo' })).toBeEnabled();
      expect(input).toHaveFocus();
      act(() => useTodoStore.setState({ activeListId: 'other' }));
      expect(screen.queryByRole('status')).toBeNull();
    });

    it('retains the next draft and a failed addition across view changes, isolated by list', async () => {
      const slow = deferred<TodoItem>();
      createTodoItemApiMock.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(makeItem({ title: 'A' }));
      const { rerender } = render(<TodoQuickAdd />);
      const input = () => document.querySelector('[data-todo-quick-add]') as HTMLInputElement;
      fireEvent.change(input(), { target: { value: 'A' } });
      fireEvent.keyDown(input(), { key: 'Enter' });
      fireEvent.change(input(), { target: { value: 'B !p1' } });
      rerender(<div />);
      slow.reject(new Error('offline'));
      await waitFor(() => expect(useTodoStore.getState().inputDrafts[`list:${INBOX.id}`]?.failed).toHaveLength(1));
      useTodoStore.setState({ activeListId: 'other' });
      rerender(<TodoQuickAdd />);
      expect(input()).toHaveValue('');
      expect(screen.queryByRole('button', { name: 'common:retry' })).toBeNull();
      act(() => useTodoStore.setState({ activeListId: INBOX.id }));
      expect(input()).toHaveValue('B !p1');
      const retry = screen.getByRole('button', { name: 'common:retry' });
      retry.focus();
      fireEvent.click(retry);
      await waitFor(() => expect(screen.queryByRole('button', { name: 'common:retry' })).toBeNull());
      expect(createTodoItemApiMock.mock.calls[1][0]).toMatchObject({ todoListId: INBOX.id, title: 'A' });
      expect(input()).toHaveValue('B !p1');
      expect(input()).toHaveFocus();
      expect(screen.getByRole('status')).toHaveTextContent('A');
    });

    it('prevents rapid double-clicking Add button or pressing Enter twice in TodoQuickAdd from creating 2 todos', async () => {
      const slowCreate = deferred<TodoItem>();
      createTodoItemApiMock.mockReturnValueOnce(slowCreate.promise);

      render(<TodoQuickAdd />);
      const input = document.querySelector('[data-todo-quick-add]') as HTMLInputElement;
      fireEvent.change(input, { target: { value: '买牛奶' } });

      const addButton = screen.getByRole('button', { name: 'todo:actions.add' });
      fireEvent.click(addButton);
      fireEvent.click(addButton);
      fireEvent.keyDown(input, { key: 'Enter' });

      expect(createTodoItemApiMock).toHaveBeenCalledTimes(1);
      expect(addButton).toBeDisabled();

      slowCreate.resolve(makeItem({ id: 'ti_milk', title: '买牛奶' }));
      await waitFor(() => {
        expect(input.value).toBe('');
      });

      // After error, submit lock releases cleanly in finally
      const failingCreate = deferred<TodoItem>();
      createTodoItemApiMock.mockReturnValueOnce(failingCreate.promise);
      fireEvent.change(input, { target: { value: '重试任务' } });
      const retryBtn = screen.getByRole('button', { name: 'todo:actions.add' });
      fireEvent.click(retryBtn);
      expect(retryBtn).toBeDisabled();

      failingCreate.reject(new Error('offline'));
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'todo:actions.add' })).toBeEnabled();
      });
    });

    it('keeps new text and leaves focus alone while a slow add completes', async () => {
      const slow = deferred<TodoItem>();
      createTodoItemApiMock.mockReturnValueOnce(slow.promise);
      render(<><TodoQuickAdd /><button>Elsewhere</button></>);
      const input = document.querySelector('[data-todo-quick-add]') as HTMLInputElement;
      fireEvent.change(input, { target: { value: 'A' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.change(input, { target: { value: 'B !p1' } });
      const other = screen.getByText('Elsewhere');
      other.focus();
      slow.resolve(makeItem({ title: 'A' }));
      await waitFor(() => expect(screen.getByRole('button', { name: 'todo:actions.add' })).toBeEnabled());
      expect(input.value).toBe('B !p1');
      expect(other).toHaveFocus();
      expect(screen.queryByRole('status')).toBeNull();
    });

    it('retries a failed subtask separately from its successor', async () => {
      const slow = deferred<TodoItem>();
      createTodoItemApiMock.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(makeItem({ title: 'A' }));
      const parent = makeItem({ id: 'parent' });
      render(<SubtaskSection item={parent} subtasks={[]} />);
      const input = screen.getByPlaceholderText('todo:subtasks.addPlaceholder');
      fireEvent.change(input, { target: { value: 'A' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.change(input, { target: { value: 'B' } });
      slow.reject(new Error('offline'));
      fireEvent.click(await screen.findByRole('button', { name: 'common:retry' }));
      await waitFor(() => expect(createTodoItemApiMock).toHaveBeenCalledTimes(2));
      expect(createTodoItemApiMock.mock.calls[1][0]).toMatchObject({ title: 'A', parentId: 'parent' });
      expect(input).toHaveValue('B');
    });

    it('prevents same-tick double click in SubtaskSection from firing duplicate createItem calls', async () => {
      const slowSubtask = deferred<TodoItem>();
      createTodoItemApiMock.mockReturnValueOnce(slowSubtask.promise);

      const parent = makeItem({ id: 'ti_parent_1' });
      useTodoStore.setState({ items: [parent] });

      render(<SubtaskSection item={parent} subtasks={[]} />);
      const input = screen.getByPlaceholderText('todo:subtasks.addPlaceholder');
      fireEvent.change(input, { target: { value: '刷完第一套卷子' } });

      const addBtn = screen.getByRole('button', { name: '添加子任务' });
      fireEvent.click(addBtn);
      fireEvent.click(addBtn);

      expect(createTodoItemApiMock).toHaveBeenCalledTimes(1);

      const createdSub = makeItem({ id: 'ti_sub_1', parentId: parent.id, title: '刷完第一套卷子' });
      listTodoItemsApiMock.mockResolvedValue([parent, createdSub]);
      slowSubtask.resolve(createdSub);
      await waitFor(() => {
        expect(useTodoStore.getState().items.some((i) => i.id === 'ti_sub_1')).toBe(true);
      });
    });
  });
});
