import { beforeEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/react';

import type { TodoItem, TodoList } from '@/features/todo/types';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { useTodoStore } from '@/features/todo/stores/useTodoStore';
import * as api from '@/features/todo/api';

vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/features/todo/reminderScheduler', () => ({ notifyReminderDataChanged: vi.fn() }));
vi.mock('@/features/todo/api', () => ({
  TodoApiError: class extends Error {},
  batchDeleteTodoItems: vi.fn(),
  batchCompleteTodoItems: vi.fn(),
  listTodoLists: vi.fn(),
  ensureInbox: vi.fn(),
  createTodoList: vi.fn(),
  updateTodoList: vi.fn(),
  deleteTodoList: vi.fn(),
  restoreTodoList: vi.fn(),
  restoreTodoItem: vi.fn(),
  toggleTodoListFavorite: vi.fn(),
  reorderTodoLists: vi.fn(),
  createTodoItem: vi.fn(),
  getTodoItem: vi.fn(),
  listTodoItems: vi.fn(),
  updateTodoItem: vi.fn(),
  toggleTodoItem: vi.fn(),
  deleteTodoItem: vi.fn(),
  reorderTodoItems: vi.fn(),
  moveTodoItem: vi.fn(),
  listTodayItems: vi.fn(),
  listOverdueItems: vi.fn(),
  listUpcomingItems: vi.fn(),
  listCompletedItems: vi.fn(),
  searchTodoItems: vi.fn(),
  getActiveTodoSummary: vi.fn(),
}));

function makeItem(overrides: Partial<TodoItem> = {}): TodoItem {
  return {
    id: overrides.id ?? 'ti_1',
    todoListId: overrides.todoListId ?? 'list-a',
    title: overrides.title ?? 'Task',
    description: overrides.description,
    status: overrides.status ?? 'pending',
    priority: overrides.priority ?? 'none',
    dueDate: overrides.dueDate,
    dueTime: overrides.dueTime,
    reminder: overrides.reminder,
    tagsJson: overrides.tagsJson ?? '[]',
    sortOrder: overrides.sortOrder ?? 0,
    parentId: overrides.parentId,
    completedAt: overrides.completedAt,
    repeatJson: overrides.repeatJson,
    attachmentsJson: overrides.attachmentsJson ?? '[]',
    estimatedPomodoros: overrides.estimatedPomodoros,
    completedPomodoros: overrides.completedPomodoros,
    createdAt: overrides.createdAt ?? '2026-03-10T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-03-10T00:00:00.000Z',
    deletedAt: overrides.deletedAt,
  };
}

function makeList(overrides: Partial<TodoList> = {}): TodoList {
  return {
    id: overrides.id ?? 'list-a',
    title: overrides.title ?? 'List',
    description: overrides.description,
    icon: overrides.icon,
    color: overrides.color,
    sortOrder: overrides.sortOrder ?? 0,
    isDefault: overrides.isDefault ?? false,
    isFavorite: overrides.isFavorite ?? false,
    createdAt: overrides.createdAt ?? '2026-03-10T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-03-10T00:00:00.000Z',
    deletedAt: overrides.deletedAt,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function resetTodoStore() {
  useTodoStore.setState({
    lists: [],
    activeListId: null,
    hasUserSelectedView: false,
    items: [],
    selectedItemId: null,
    trashItems: [],
    trashLists: [],
    filter: {
      view: 'all',
      search: '',
      priorityFilter: null,
      showCompleted: false,
      sortBy: 'manual',
    },
    isLoadingLists: false,
    isLoadingItems: false,
    itemsRequestVersion: 0,
    error: null,
  });
}

describe('useTodoStore', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    resetTodoStore();
  });

  it('ignores stale list responses when switching lists quickly', async () => {
    const listA = deferred<TodoItem[]>();
    const listB = deferred<TodoItem[]>();

    vi.mocked(api.listTodoItems).mockImplementation((listId) => {
      if (listId === 'list-a') return listA.promise;
      if (listId === 'list-b') return listB.promise;
      return Promise.resolve([]);
    });

    useTodoStore.getState().setActiveList('list-a');
    useTodoStore.getState().setActiveList('list-b');

    listB.resolve([makeItem({ id: 'ti_b', todoListId: 'list-b', title: 'B item' })]);

    await waitFor(() => {
      expect(useTodoStore.getState().items.map((item) => item.id)).toEqual(['ti_b']);
    });

    listA.resolve([makeItem({ id: 'ti_a', todoListId: 'list-a', title: 'A item' })]);

    await Promise.resolve();
    await Promise.resolve();

    expect(useTodoStore.getState().items.map((item) => item.id)).toEqual(['ti_b']);
    expect(useTodoStore.getState().activeListId).toBe('list-b');
  });

  it('keeps a list selected while the inbox is still being initialized', async () => {
    const inbox = makeList({ id: 'inbox', isDefault: true });
    const list = makeList();
    const item = makeItem();
    const bootstrap = deferred<TodoList>();
    vi.mocked(api.ensureInbox).mockReturnValueOnce(bootstrap.promise);
    vi.mocked(api.listTodoLists).mockResolvedValueOnce([inbox, list]);
    vi.mocked(api.listTodoItems).mockImplementation(async (listId) => listId === list.id ? [item] : []);
    const initializing = useTodoStore.getState().initialize({ skipAutoToday: true });
    useTodoStore.getState().setActiveList(list.id);
    bootstrap.resolve(inbox);
    await initializing;
    expect(useTodoStore.getState().activeListId).toBe(list.id);
    expect(useTodoStore.getState().items).toEqual([item]);
  });

  it('reloads smart views with completed items when showCompleted is enabled', async () => {
    vi.mocked(api.listTodayItems)
      .mockResolvedValueOnce([makeItem({ id: 'pending_today', dueDate: '2026-03-10' })])
      .mockResolvedValueOnce([
        makeItem({ id: 'pending_today', dueDate: '2026-03-10' }),
        makeItem({
          id: 'completed_today',
          status: 'completed',
          dueDate: '2026-03-10',
          completedAt: '2026-03-10T09:00:00.000Z',
        }),
      ]);

    useTodoStore.getState().setViewFilter('today');

    await waitFor(() => {
      expect(api.listTodayItems).toHaveBeenNthCalledWith(1, false);
      expect(useTodoStore.getState().items).toHaveLength(1);
    });

    useTodoStore.getState().setShowCompleted(true);

    await waitFor(() => {
      expect(api.listTodayItems).toHaveBeenNthCalledWith(2, true);
      expect(useTodoStore.getState().items).toHaveLength(2);
    });
  });

  it('loads completed view from the dedicated completed query', async () => {
    vi.mocked(api.listCompletedItems).mockResolvedValue([
      makeItem({
        id: 'done_1',
        status: 'completed',
        completedAt: '2026-03-10T10:00:00.000Z',
      }),
    ]);

    useTodoStore.getState().setViewFilter('completed');

    await waitFor(() => {
      expect(api.listCompletedItems).toHaveBeenCalledWith(undefined);
      expect(useTodoStore.getState().items.map((item) => item.id)).toEqual(['done_1']);
    });
  });

  it('optimistically removes the item when moving it out of the active list', async () => {
    const item = makeItem({ id: 'ti_move', todoListId: 'list-a' });
    useTodoStore.setState({ activeListId: 'list-a', items: [item], selectedItemId: 'ti_move' });
    vi.mocked(api.moveTodoItem).mockResolvedValue({ ...item, todoListId: 'list-b' });
    // move 后的静默校准会重拉当前清单。
    vi.mocked(api.listTodoItems).mockResolvedValue([]);

    await useTodoStore.getState().moveItemToList('ti_move', 'list-b');

    expect(api.moveTodoItem).toHaveBeenCalledWith('ti_move', 'list-b');
    expect(useTodoStore.getState().items).toEqual([]);
    expect(useTodoStore.getState().selectedItemId).toBeNull();
  });

  it('does not restore a failed move or reopen its detail in a different list', async () => {
    const parent = makeItem();
    const child = makeItem({ id: 'child', parentId: parent.id });
    const other = makeItem({ id: 'other', todoListId: 'list-b' });
    useTodoStore.setState({ activeListId: 'list-a', items: [parent, child], selectedItemId: child.id });
    const move = deferred<TodoItem>();
    vi.mocked(api.moveTodoItem).mockReturnValueOnce(move.promise);
    vi.mocked(api.listTodoItems).mockResolvedValue([other]);

    const pending = useTodoStore.getState().moveItemToList(parent.id, 'list-b');
    expect(useTodoStore.getState().items).toEqual([]);
    useTodoStore.getState().setActiveList('list-b');
    await waitFor(() => expect(useTodoStore.getState().items).toEqual([other]));
    move.reject(new Error('move failed'));
    await pending;

    expect(useTodoStore.getState().items).toEqual([other]);
    expect(useTodoStore.getState().selectedItemId).toBeNull();
  });

  it.each(['delete', 'bulkDelete', 'bulkComplete'])(
    'does not insert old items into new search results after a failed %s', async (operation) => {
      const item = makeItem();
      const match = makeItem({ id: 'match', title: 'match' });
      useTodoStore.setState({ activeListId: 'list-a', items: [item, match] });
      const write = deferred<never>();
      vi.mocked(api.deleteTodoItem).mockReturnValue(write.promise);
      vi.mocked(api.batchDeleteTodoItems).mockReturnValue(write.promise);
      vi.mocked(api.batchCompleteTodoItems).mockReturnValue(write.promise);
      vi.mocked(api.searchTodoItems).mockResolvedValue([match]);
      const state = useTodoStore.getState();
      const pending = operation === 'delete' ? state.deleteItem(item.id)
        : operation === 'bulkDelete' ? state.bulkDeleteItems([item.id]) : state.bulkCompleteItems([item.id]);
      expect(useTodoStore.getState().items).toEqual([match]);
      await state.searchItems('match');
      write.reject(new Error('write failed'));
      await pending;
      expect(useTodoStore.getState().items).toEqual([match]);
    },
  );

  it('restores a failed move with its selected child when still in the same list', async () => {
    const parent = makeItem();
    const child = makeItem({ id: 'child', parentId: parent.id });
    useTodoStore.setState({ activeListId: 'list-a', items: [parent, child], selectedItemId: child.id });
    vi.mocked(api.moveTodoItem).mockRejectedValueOnce(new Error('move failed'));
    await useTodoStore.getState().moveItemToList(parent.id, 'list-b');
    expect(useTodoStore.getState().items).toEqual([parent, child]);
    expect(useTodoStore.getState().selectedItemId).toBe(child.id);
  });

  it('keeps filtered-out rows in their slots during and after a manual reorder', async () => {
    const a = makeItem({ id: 'a', priority: 'high', sortOrder: 0 });
    const hidden = makeItem({ id: 'hidden', sortOrder: 1 });
    const b = makeItem({ id: 'b', priority: 'high', sortOrder: 2 });
    const items = [a, hidden, b];
    useTodoStore.setState({ activeListId: 'list-a', items });
    useTodoStore.getState().setPriorityFilter('high');
    vi.mocked(api.listTodoItems).mockResolvedValue([...items]);
    const pending = useTodoStore.getState().reorderItems([b.id, a.id]);
    useTodoStore.getState().setPriorityFilter(null);
    const optimistic = useTodoStore.getState().items;
    await pending;
    expect(api.reorderTodoItems).toHaveBeenCalledWith('list-a', ['b', 'hidden', 'a']);
    expect(optimistic).toEqual([b, hidden, a]);
    expect(useTodoStore.getState().items).toEqual([b, hidden, a]);
  });

  it('does not revert a newer drag when the first queued reorder fails', async () => {
    const a = makeItem({ id: 'a', sortOrder: 0 });
    const b = makeItem({ id: 'b', sortOrder: 1 });
    const c = makeItem({ id: 'c', sortOrder: 2 });
    useTodoStore.setState({ activeListId: 'list-a', items: [a, b, c] });
    const first = deferred<void>();
    const second = deferred<void>();
    vi.mocked(api.listTodoItems).mockImplementation(async () => [a, b, c]);
    vi.mocked(api.reorderTodoItems).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const pending = useTodoStore.getState().reorderItems(['b', 'a', 'c']);
    const last = useTodoStore.getState().reorderItems(['c', 'b', 'a']);
    first.reject(new Error('first reorder failed'));
    await pending;
    const whileSaving = useTodoStore.getState().items;
    vi.mocked(api.listTodoItems).mockResolvedValue([c, b, a]);
    second.resolve(undefined);
    await last;
    expect(whileSaving).toEqual([c, b, a]);
    expect(useTodoStore.getState().items).toEqual([c, b, a]);
  });

  it('restores a failed deletion into its slot without reversing a successful reorder', async () => {
    const a = makeItem({ id: 'a', sortOrder: 0 });
    const b = makeItem({ id: 'b', sortOrder: 1 });
    const c = makeItem({ id: 'c', sortOrder: 2 });
    useTodoStore.setState({ activeListId: 'list-a', items: [a, b, c] });
    const deletion = deferred<void>();
    vi.mocked(api.deleteTodoItem).mockReturnValueOnce(deletion.promise);
    vi.mocked(api.listTodoItems).mockResolvedValue([a, b, c]);
    const pending = useTodoStore.getState().deleteItem('b');
    await useTodoStore.getState().reorderItems(['c', 'a']);
    deletion.reject(new Error('delete failed'));
    await pending;
    expect(useTodoStore.getState().items).toEqual([c, b, a]);
  });

  it.each(['success', 'failure'])(
    'releases the edit patch after a later completion toggle and edit %s', async (outcome) => {
      const item = makeItem({ id: 'edit-' + outcome });
      const saved = makeItem({ ...item, description: 'latest external edit', status: 'completed' });
      useTodoStore.setState({
        activeListId: 'list-a', items: [item],
        filter: { ...useTodoStore.getState().filter, showCompleted: true },
      });
      const edit = deferred<TodoItem>();
      vi.mocked(api.listTodoItems).mockResolvedValue([saved]);
      vi.mocked(api.updateTodoItem).mockReturnValueOnce(edit.promise)
        .mockResolvedValueOnce({ ...saved, priority: 'high' });
      vi.mocked(api.toggleTodoItem).mockResolvedValueOnce(saved);
      const pending = useTodoStore.getState().updateItem({ id: item.id, description: 'previous draft' });
      await useTodoStore.getState().toggleItem(item.id);
      if (outcome === 'success') edit.resolve({ ...item, description: 'previous draft' });
      else edit.reject(new Error('save failed'));
      await pending;
      await useTodoStore.getState().loadItems('list-a', true);
      const loaded = useTodoStore.getState().items;
      await useTodoStore.getState().updateItem({ id: item.id, priority: 'high' });
      expect(api.updateTodoItem).toHaveBeenLastCalledWith({ id: item.id, priority: 'high' });
      expect(loaded).toEqual([saved]);
    },
  );

  it('removes deleted list items from smart views and preserves newer navigation on undo', async () => {
    const a = makeList();
    const b = makeList({ id: 'list-b', isDefault: true });
    const removed = makeItem();
    const kept = makeItem({ id: 'kept', todoListId: b.id });
    useTodoStore.setState({
      lists: [a, b], items: [removed, kept], selectedItemId: kept.id,
      filter: { ...useTodoStore.getState().filter, view: 'today' },
    });
    vi.mocked(api.listTodayItems).mockResolvedValue([kept]);
    vi.mocked(api.listTodoLists).mockResolvedValue([a, b]);
    vi.mocked(api.listTodoItems).mockImplementation(async (id) => id === b.id ? [kept] : [removed]);
    vi.mocked(api.restoreTodoList).mockResolvedValueOnce(a);
    await useTodoStore.getState().deleteList(a.id);
    const afterDelete = useTodoStore.getState();
    const undo = vi.mocked(showGlobalNotification).mock.calls[0]?.[3]?.action;
    expect(undo).toBeDefined();

    useTodoStore.setState({ activeListId: b.id, trashLists: [a] });
    afterDelete.setViewFilter('all');
    await waitFor(() => expect(useTodoStore.getState().isLoadingItems).toBe(false));
    useTodoStore.getState().selectItem(kept.id);
    undo!.onClick();
    await waitFor(() => expect(api.listTodoLists).toHaveBeenCalled());
    expect(useTodoStore.getState()).toMatchObject({
      activeListId: b.id, selectedItemId: kept.id, items: [kept], trashLists: [],
    });
    expect(afterDelete.items).toEqual([kept]);
  });

  it('returns to the deleted active list on undo if the fallback list is still open', async () => {
    const active = makeList();
    const inbox = makeList({ id: 'inbox', isDefault: true });
    useTodoStore.setState({ lists: [inbox, active], activeListId: active.id, items: [makeItem()] });
    vi.mocked(api.listTodoItems).mockResolvedValue([]);
    vi.mocked(api.restoreTodoList).mockResolvedValueOnce(active);
    vi.mocked(api.listTodoLists).mockResolvedValue([inbox, active]);
    await useTodoStore.getState().deleteList(active.id);
    expect(useTodoStore.getState().activeListId).toBe(inbox.id);
    vi.mocked(showGlobalNotification).mock.calls[0][3]!.action!.onClick();
    await waitFor(() => expect(useTodoStore.getState().activeListId).toBe(active.id));
  });

  it('removes an item from the open trash after undoing its deletion', async () => {
    const item = makeItem();
    useTodoStore.setState({ items: [item] });
    vi.mocked(api.deleteTodoItem).mockResolvedValueOnce(undefined);
    vi.mocked(api.restoreTodoItem).mockResolvedValueOnce(item);
    await useTodoStore.getState().deleteItem(item.id);
    useTodoStore.setState({ trashItems: [item] });
    vi.mocked(showGlobalNotification).mock.calls[0][3]!.action!.onClick();
    await waitFor(() => expect(api.restoreTodoItem).toHaveBeenCalledWith(item.id));
    expect(useTodoStore.getState().trashItems).toEqual([]);
  });

  it('optimistically reorders lists', async () => {
    useTodoStore.setState({
      lists: [makeList({ id: 'l1' }), makeList({ id: 'l2' }), makeList({ id: 'l3' })],
    });
    vi.mocked(api.reorderTodoLists).mockResolvedValue(undefined);

    const promise = useTodoStore.getState().reorderLists(['l3', 'l1', 'l2']);

    // 乐观重排：await 之前本地顺序已更新
    expect(useTodoStore.getState().lists.map((l) => l.id)).toEqual(['l3', 'l1', 'l2']);

    await promise;

    expect(api.reorderTodoLists).toHaveBeenCalledWith(['l3', 'l1', 'l2']);
    expect(useTodoStore.getState().lists.map((l) => l.id)).toEqual(['l3', 'l1', 'l2']);
  });

  describe('focusItem', () => {
    const inbox = makeList({ id: 'list-inbox', isDefault: true });
    const listB = makeList({ id: 'list-b' });
    const target = makeItem({ id: 'ti_target', todoListId: 'list-b', title: '交线代作业' });

    beforeEach(() => {
      vi.mocked(api.listTodayItems).mockResolvedValue([]);
      vi.mocked(api.searchTodoItems).mockResolvedValue([]);
      vi.mocked(api.ensureInbox).mockResolvedValue(inbox);
      vi.mocked(api.listTodoLists).mockResolvedValue([inbox, listB]);
      vi.mocked(api.getTodoItem).mockImplementation(async (id) => (id === target.id ? target : null));
      vi.mocked(api.listTodoItems).mockImplementation(async (listId) => (
        listId === 'list-b' ? [target] : [makeItem({ id: 'ti_inbox', todoListId: 'list-inbox' })]
      ));
    });

    it('switches to the list of a todo outside the current view and selects it', async () => {
      useTodoStore.setState({
        filter: { view: 'today', search: '作业', priorityFilter: null, showCompleted: false, sortBy: 'manual' },
        items: [makeItem({ id: 'ti_today', todoListId: 'list-inbox' })],
      });

      await expect(useTodoStore.getState().focusItem('ti_target')).resolves.toBe('focused');

      const state = useTodoStore.getState();
      expect(state.filter.view).toBe('all');
      expect(state.filter.search).toBe('');
      expect(state.activeListId).toBe('list-b');
      expect(state.selectedItemId).toBe('ti_target');
    });

    it('reports a deleted todo as missing', async () => {
      await expect(useTodoStore.getState().focusItem('ti_gone')).resolves.toBe('missing');
      expect(useTodoStore.getState().selectedItemId).toBeNull();
    });

    it('survives the todo page mounting right after the focus request', async () => {
      const focusing = useTodoStore.getState().focusItem('ti_target');
      // 待办页 / 窗口这时才挂载：initialize 不能把清单重置回收件箱
      await Promise.all([focusing, useTodoStore.getState().initialize()]);

      const state = useTodoStore.getState();
      expect(state.activeListId).toBe('list-b');
      expect(state.selectedItemId).toBe('ti_target');
    });

    it('lets a later initialize open the inbox again once the focus request is stale', async () => {
      await useTodoStore.getState().focusItem('ti_target');
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 60_000);
      try {
        await useTodoStore.getState().initialize();
      } finally {
        clock.mockRestore();
      }

      expect(useTodoStore.getState().activeListId).toBe('list-inbox');
      expect(useTodoStore.getState().selectedItemId).toBeNull();
    });
  });
});
