import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listTodoLists: vi.fn(),
  listAllPendingItems: vi.fn(),
  toggleTodoItem: vi.fn(),
  updateTodoItem: vi.fn(),
  reloadCurrentView: vi.fn(async () => undefined),
  refreshCounts: vi.fn(async () => undefined),
}));

vi.mock('@/features/todo/api', () => ({
  listTodoLists: mocks.listTodoLists,
  listAllPendingItems: mocks.listAllPendingItems,
  toggleTodoItem: mocks.toggleTodoItem,
  updateTodoItem: mocks.updateTodoItem,
}));

vi.mock('@/features/todo/stores/useTodoStore', () => ({
  useTodoStore: {
    subscribe: () => () => undefined,
    getState: () => ({
      reloadCurrentView: mocks.reloadCurrentView,
      refreshCounts: mocks.refreshCounts,
    }),
  },
}));

vi.mock('../../../agent/domainEvents', () => ({
  registerDomainListener: () => () => undefined,
}));

import {
  completeTodoAgendaItem,
  getTodoAgendaSnapshot,
  refreshTodoAgenda,
  resetTodoAgendaSourceForTests,
} from '../todoAgendaSource';

describe('todoAgendaSource', () => {
  beforeEach(() => {
    resetTodoAgendaSourceForTests();
    mocks.listTodoLists.mockReset();
    mocks.listAllPendingItems.mockReset();
    mocks.toggleTodoItem.mockReset();
    mocks.updateTodoItem.mockReset();
    mocks.reloadCurrentView.mockClear();
    mocks.refreshCounts.mockClear();
  });

  it('读取清单和全部未完成任务，并按日期时间排序', async () => {
    mocks.listTodoLists.mockResolvedValue([{ id: 'list-a', title: '课程' }]);
    mocks.listAllPendingItems.mockResolvedValue([
      { id: 'later', status: 'pending', dueDate: '2026-07-13', dueTime: '09:00', sortOrder: 0 },
      { id: 'done', status: 'completed', dueDate: '2026-07-12', sortOrder: 0 },
      { id: 'first', status: 'pending', dueDate: '2026-07-12', dueTime: '20:00', sortOrder: 0 },
    ]);
    await refreshTodoAgenda();
    expect(getTodoAgendaSnapshot().items.map((item) => item.id)).toEqual(['first', 'later']);
    expect(getTodoAgendaSnapshot().lists).toHaveLength(1);
  });

  it('完成任务时幂等写入 completed、乐观移除，并刷新 Todo 当前视图与计数', async () => {
    mocks.listTodoLists.mockResolvedValue([]);
    mocks.listAllPendingItems
      .mockResolvedValueOnce([{ id: 'item-a', status: 'pending', dueDate: '2026-07-12', sortOrder: 0 }])
      .mockResolvedValueOnce([]);
    mocks.updateTodoItem.mockResolvedValue({ id: 'item-a', status: 'completed' });
    await refreshTodoAgenda();
    await completeTodoAgendaItem('item-a');
    expect(mocks.updateTodoItem).toHaveBeenCalledWith({ id: 'item-a', status: 'completed' });
    expect(mocks.toggleTodoItem).not.toHaveBeenCalled();
    expect(mocks.reloadCurrentView).toHaveBeenCalled();
    expect(mocks.refreshCounts).toHaveBeenCalled();
    expect(getTodoAgendaSnapshot().items).toHaveLength(0);
  });

  it('支持带 todo: 前缀的 id 并在完成期间防止在途旧刷新回滚', async () => {
    let resolveStaleRefresh!: (items: unknown[]) => void;
    mocks.listTodoLists.mockResolvedValue([]);
    mocks.listAllPendingItems
      .mockResolvedValueOnce([{ id: 'ti_123', status: 'pending', dueDate: '2026-07-12', sortOrder: 0 }])
      .mockImplementationOnce(() => new Promise((resolve) => { resolveStaleRefresh = resolve; }))
      .mockResolvedValueOnce([]);
    mocks.updateTodoItem.mockResolvedValue({ id: 'ti_123', status: 'completed' });

    await refreshTodoAgenda();
    const inFlightRefresh = refreshTodoAgenda();
    const completePromise = completeTodoAgendaItem('todo:ti_123');
    // Stale pre-mutation fetch resolves while completion is running: must NOT resurrect ti_123
    resolveStaleRefresh([{ id: 'ti_123', status: 'pending', dueDate: '2026-07-12', sortOrder: 0 }]);

    await Promise.all([inFlightRefresh, completePromise]);
    expect(mocks.updateTodoItem).toHaveBeenCalledWith({ id: 'ti_123', status: 'completed' });
    expect(getTodoAgendaSnapshot().items).toHaveLength(0);
  });

  it('同日两项同时完成，迟到的失败不撤销已成功的另一项或刷新中的新增项', async () => {
    const a = { id: 'a', status: 'pending', dueDate: '2026-12-31', dueTime: '08:00' };
    const b = { ...a, id: 'b', dueTime: '20:00' };
    const next = { ...b, id: 'next', dueDate: '2027-01-01' };
    let rejectA!: (error: Error) => void;
    mocks.listTodoLists.mockResolvedValue([{ id: 'course', title: '旧课程' }]);
    mocks.listAllPendingItems.mockResolvedValueOnce([a, b]).mockResolvedValue([a, next]);
    mocks.updateTodoItem
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectA = reject; }))
      .mockResolvedValueOnce({ ...b, status: 'completed' });
    await refreshTodoAgenda();
    const savingA = completeTodoAgendaItem('a');
    await completeTodoAgendaItem('todo:a');
    mocks.listTodoLists.mockResolvedValue([{ id: 'course', title: '新课程' }]);
    await completeTodoAgendaItem('b');
    expect(getTodoAgendaSnapshot().items).toEqual([next]);
    mocks.listAllPendingItems.mockRejectedValue(new Error('offline'));
    rejectA(new Error('write failed'));
    await expect(savingA).rejects.toThrow('write failed');
    expect(mocks.updateTodoItem).toHaveBeenCalledTimes(2);
    expect(getTodoAgendaSnapshot().items).toEqual([a, next]);
    expect(getTodoAgendaSnapshot().lists[0].title).toBe('新课程');
  });

  it('完成基于所看到的版本，另一窗口已经改期时冲突后重读再试', async () => {
    const first = { id: 'a', status: 'pending', dueDate: '2026-12-31', updatedAt: 'rev-1' };
    const moved = { ...first, dueDate: '2027-01-01', updatedAt: 'rev-2' };
    mocks.listTodoLists.mockResolvedValue([]);
    mocks.listAllPendingItems.mockResolvedValueOnce([first]).mockResolvedValueOnce([moved]).mockResolvedValue([]);
    mocks.updateTodoItem.mockRejectedValueOnce(new Error('conflict')).mockResolvedValueOnce({ status: 'completed' });
    await refreshTodoAgenda();
    await expect(completeTodoAgendaItem('a')).rejects.toThrow('conflict');
    expect(mocks.updateTodoItem).toHaveBeenCalledWith({ id: 'a', status: 'completed', expectedUpdatedAt: 'rev-1' });
    expect(getTodoAgendaSnapshot().items).toEqual([moved]);
    await completeTodoAgendaItem('a');
    expect(mocks.updateTodoItem).toHaveBeenLastCalledWith({ id: 'a', status: 'completed', expectedUpdatedAt: 'rev-2' });
    expect(getTodoAgendaSnapshot().items).toEqual([]);
  });

  it('失败时保留已读日程，重试前不把异常回包当成空清单', async () => {
    const a = { id: 'a', status: 'pending', dueDate: '2026-12-31' };
    mocks.listTodoLists.mockResolvedValue([]);
    mocks.listAllPendingItems.mockResolvedValueOnce([a]).mockResolvedValueOnce(null).mockResolvedValue([]);
    await refreshTodoAgenda();
    await refreshTodoAgenda();
    expect(getTodoAgendaSnapshot().error).toBeTruthy();
    expect(getTodoAgendaSnapshot().items).toEqual([a]);
    await refreshTodoAgenda();
    expect(getTodoAgendaSnapshot()).toMatchObject({ items: [], error: null });
  });
});
