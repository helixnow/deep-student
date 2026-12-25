import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TodoItem, UpdateTodoItemInput } from '../../types';

const {
  updateTodoItemApiMock,
  getTodoItemApiMock,
  listTodoItemsApiMock,
  listTodayItemsApiMock,
  listOverdueItemsApiMock,
  getTodoCountsSnapshotApiMock,
  getTodoTrashCountsApiMock,
  getActiveTodoSummaryApiMock,
} = vi.hoisted(() => ({
  updateTodoItemApiMock: vi.fn(),
  getTodoItemApiMock: vi.fn(),
  listTodoItemsApiMock: vi.fn(async (): Promise<TodoItem[]> => []),
  listTodayItemsApiMock: vi.fn(async (): Promise<TodoItem[]> => []),
  listOverdueItemsApiMock: vi.fn(async (): Promise<TodoItem[]> => []),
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
    updateTodoItem: updateTodoItemApiMock,
    getTodoItem: getTodoItemApiMock,
    listTodoItems: listTodoItemsApiMock,
    listTodayItems: listTodayItemsApiMock,
    listOverdueItems: listOverdueItemsApiMock,
    getTodoCountsSnapshot: getTodoCountsSnapshotApiMock,
    getTodoTrashCounts: getTodoTrashCountsApiMock,
    getActiveTodoSummary: getActiveTodoSummaryApiMock,
  };
});

import { TodoApiError } from '../../api';
import { useTodoStore } from '../../stores/useTodoStore';
import { TodoItemDetail } from '../main/TodoItemDetail';

function makeItem(overrides: Partial<TodoItem> = {}): TodoItem {
  return {
    id: 'ti_conflict_1',
    todoListId: 'tdl_inbox',
    title: 'OLD-TITLE',
    description: 'old-body',
    status: 'pending',
    priority: 'none',
    tagsJson: '[]',
    sortOrder: 0,
    attachmentsJson: '[]',
    createdAt: '2026-12-25T13:45:57.000Z',
    updatedAt: '2026-12-25T13:45:57.253Z',
    ...overrides,
  };
}

function ConnectedDetail({ id, onClose = vi.fn() }: { id: string; onClose?: () => void }) {
  const item = useTodoStore((s) => s.items.find((i) => i.id === id));
  return item ? <TodoItemDetail key={item.id} item={item} onClose={onClose} /> : null;
}

/** 模拟后端基于 updated_at 的真实 OCC 判冲逻辑（等价于 host todos.ts:485-493） */
function createMockOccBackend(initial: TodoItem) {
  let dbRow: TodoItem = { ...initial };
  let versionSeq = 1;

  const advanceRemote = (patch: Partial<TodoItem>, nextUpdatedAt: string) => {
    dbRow = { ...dbRow, ...patch, updatedAt: nextUpdatedAt };
    return { ...dbRow };
  };

  const updateImpl = async (input: UpdateTodoItemInput): Promise<TodoItem> => {
    if (input.expectedUpdatedAt && input.expectedUpdatedAt !== dbRow.updatedAt) {
      throw new TodoApiError(
        `CONFLICT(todo_items.conflict): TODO_CONFLICT: expected ${input.expectedUpdatedAt}, actual ${dbRow.updatedAt}`,
        'conflict',
        'todo_update_item',
        'VFS_CONFLICT',
      );
    }
    versionSeq += 1;
    dbRow = {
      ...dbRow,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      ...(input.dueDate !== undefined ? { dueDate: input.dueDate || undefined } : {}),
      ...(input.dueTime !== undefined ? { dueTime: input.dueTime || undefined } : {}),
      ...(input.reminder !== undefined ? { reminder: input.reminder || undefined } : {}),
      updatedAt: `2026-12-25T13:46:0${versionSeq}.000Z`,
    };
    return { ...dbRow };
  };

  const getImpl = async (itemId: string): Promise<TodoItem | null> =>
    itemId === dbRow.id ? { ...dbRow } : null;

  return {
    getRow: () => ({ ...dbRow }),
    advanceRemote,
    updateImpl,
    getImpl,
  };
}

describe('TodoItemDetail dirty-draft OCC conflict guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useTodoStore.setState({
      items: [],
      selectedItemId: null,
      failedTextEdits: {},
      error: null,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it('Condition A (stale props): blur sends frozen expectedUpdatedAt, hits TODO_CONFLICT without overwriting remote, preserves draft, and Refresh adopts latest', async () => {
    vi.useFakeTimers();
    const initial = makeItem();
    const backend = createMockOccBackend(initial);
    updateTodoItemApiMock.mockImplementation(backend.updateImpl);
    getTodoItemApiMock.mockImplementation(backend.getImpl);
    listTodoItemsApiMock.mockImplementation(async () => [backend.getRow()]);
    useTodoStore.setState({ items: [initial], selectedItemId: initial.id });

    render(<ConnectedDetail id={initial.id} />);
    const desc = screen.getByTestId('todo-detail-description') as HTMLTextAreaElement;

    // 聚焦编辑脏草稿（200ms 防抖尚未触发）
    fireEvent.focus(desc);
    fireEvent.change(desc, { target: { value: 'LOCAL-DIRTY' } });

    // 后端直接同步落地远端新版（页面仍持旧 props）
    backend.advanceRemote(
      { title: 'REMOTE-TITLE', description: 'REMOTE-BODY' },
      '2026-12-25T13:45:58.032Z',
    );

    // 失焦触发保存：必须携带打开时的旧 expectedUpdatedAt 并命中 TODO_CONFLICT
    await act(async () => {
      fireEvent.blur(desc);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(updateTodoItemApiMock).toHaveBeenCalledTimes(1);
    expect(updateTodoItemApiMock).toHaveBeenCalledWith({
      id: initial.id,
      description: 'LOCAL-DIRTY',
      expectedUpdatedAt: initial.updatedAt,
    });
    // 后端新版正文绝对未被静默覆盖
    expect(backend.getRow().title).toBe('REMOTE-TITLE');
    expect(backend.getRow().description).toBe('REMOTE-BODY');
    // 编辑框保留用户未保存草稿，且展示内联冲突提示与远端预览
    expect(desc.value).toBe('LOCAL-DIRTY');
    expect(screen.getByTestId('todo-conflict-banner')).toBeInTheDocument();
    expect(screen.getByTestId('todo-conflict-remote-preview')).toHaveTextContent('REMOTE-BODY');

    // 再次失焦或防抖不得偷偷覆盖远端
    await act(async () => {
      fireEvent.blur(desc);
      vi.advanceTimersByTime(500);
      await Promise.resolve();
    });
    expect(updateTodoItemApiMock).toHaveBeenCalledTimes(1);
    expect(backend.getRow().description).toBe('REMOTE-BODY');

    // 点击「刷新」显式采用最新版本：草稿同步为远端新版、冲突条消散，后续正常编辑顺利保存
    await act(async () => {
      fireEvent.click(screen.getByTestId('todo-conflict-refresh'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByTestId('todo-conflict-banner')).toBeNull();
    expect(desc.value).toBe('REMOTE-BODY');
    expect((screen.getByPlaceholderText('todo:placeholders.title') as HTMLTextAreaElement).value).toBe('REMOTE-TITLE');

    fireEvent.change(desc, { target: { value: 'MERGED-AFTER-REFRESH' } });
    await act(async () => {
      fireEvent.blur(desc);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(updateTodoItemApiMock).toHaveBeenLastCalledWith({
      id: initial.id,
      description: 'MERGED-AFTER-REFRESH',
      expectedUpdatedAt: '2026-12-25T13:45:58.032Z',
    });
    expect(backend.getRow().description).toBe('MERGED-AFTER-REFRESH');
  });

  it('Condition B (store & props refreshed to newer remote version while dirty): keeps baseline frozen, blocks silent overwrite on blur, and allows explicit Overwrite with draft', async () => {
    vi.useFakeTimers();
    const initial = makeItem({ updatedAt: '2026-12-25T13:45:58.554Z' });
    const backend = createMockOccBackend(initial);
    updateTodoItemApiMock.mockImplementation(backend.updateImpl);
    getTodoItemApiMock.mockImplementation(backend.getImpl);
    listTodoItemsApiMock.mockImplementation(async () => [backend.getRow()]);
    useTodoStore.setState({ items: [initial], selectedItemId: initial.id });

    render(<ConnectedDetail id={initial.id} />);
    const desc = screen.getByTestId('todo-detail-description') as HTMLTextAreaElement;

    fireEvent.focus(desc);
    fireEvent.change(desc, { target: { value: 'LOCAL-DIRTY' } });

    // 同步落地后，store 与 props 均更新为新版（REMOTE-TITLE / REMOTE-BODY / T2）
    const remoteRow = backend.advanceRemote(
      { title: 'REMOTE-TITLE', description: 'REMOTE-BODY' },
      '2026-12-25T13:45:58.751Z',
    );
    act(() => {
      useTodoStore.setState({ items: [remoteRow] });
    });

    // 未聚焦的 title 跟随新版，脏 description 保留草稿且基准 updatedAt 仍冻结在 13:45:58.554Z
    expect((screen.getByPlaceholderText('todo:placeholders.title') as HTMLTextAreaElement).value).toBe('REMOTE-TITLE');
    expect(desc.value).toBe('LOCAL-DIRTY');

    // 失焦保存必须传旧基线 13:45:58.554Z（绝不能被新 props 推进到 13:45:58.751Z）
    await act(async () => {
      fireEvent.blur(desc);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(updateTodoItemApiMock).toHaveBeenCalledTimes(1);
    expect(updateTodoItemApiMock).toHaveBeenCalledWith({
      id: initial.id,
      description: 'LOCAL-DIRTY',
      expectedUpdatedAt: '2026-12-25T13:45:58.554Z',
    });
    expect(backend.getRow().description).toBe('REMOTE-BODY');
    expect(backend.getRow().title).toBe('REMOTE-TITLE');
    expect(desc.value).toBe('LOCAL-DIRTY');
    expect(screen.getByTestId('todo-conflict-banner')).toBeInTheDocument();

    // 用户显式点击「用草稿覆盖」：携带最新 expectedUpdatedAt (13:45:58.751Z) 二次条件写成功，且保留 REMOTE-TITLE
    await act(async () => {
      fireEvent.click(screen.getByTestId('todo-conflict-overwrite'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(updateTodoItemApiMock).toHaveBeenCalledTimes(2);
    expect(updateTodoItemApiMock).toHaveBeenLastCalledWith({
      id: initial.id,
      description: 'LOCAL-DIRTY',
      expectedUpdatedAt: '2026-12-25T13:45:58.751Z',
    });
    expect(backend.getRow().title).toBe('REMOTE-TITLE');
    expect(backend.getRow().description).toBe('LOCAL-DIRTY');
    expect(screen.queryByTestId('todo-conflict-banner')).toBeNull();
  });

  it('persists conflict draft & frozen baseline across unmount flush and reopening the detail', async () => {
    const initial = makeItem({ id: 'ti_unmount_conflict' });
    const other = makeItem({ id: 'ti_other', title: 'Other task' });
    const backend = createMockOccBackend(initial);
    updateTodoItemApiMock.mockImplementation(backend.updateImpl);
    getTodoItemApiMock.mockImplementation(backend.getImpl);
    useTodoStore.setState({ items: [initial, other] });

    const { rerender } = render(<ConnectedDetail id={initial.id} />);
    const desc = screen.getByTestId('todo-detail-description') as HTMLTextAreaElement;
    fireEvent.focus(desc);
    fireEvent.change(desc, { target: { value: 'UNMOUNT-DIRTY' } });

    backend.advanceRemote({ description: 'SYNCED-REMOTE' }, '2026-12-25T13:49:00.000Z');

    // 切任务触发卸载冲刷 -> 携带旧版本命中 TODO_CONFLICT，不覆盖远端
    await act(async () => {
      rerender(<ConnectedDetail id={other.id} />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(backend.getRow().description).toBe('SYNCED-REMOTE');

    // 重开原任务：保留草稿并直接展示冲突条
    rerender(<ConnectedDetail id={initial.id} />);
    expect((screen.getByTestId('todo-detail-description') as HTMLTextAreaElement).value).toBe('UNMOUNT-DIRTY');
    expect(screen.getByTestId('todo-conflict-banner')).toBeInTheDocument();
  });

  it('normal non-conflict edits and rapid sequential own writes succeed with zero false conflicts', async () => {
    const initial = makeItem({ id: 'ti_normal_seq' });
    const backend = createMockOccBackend(initial);
    updateTodoItemApiMock.mockImplementation(backend.updateImpl);
    getTodoItemApiMock.mockImplementation(backend.getImpl);
    listTodoItemsApiMock.mockImplementation(async () => [backend.getRow()]);
    useTodoStore.setState({ items: [initial] });

    render(<ConnectedDetail id={initial.id} />);
    const titleInput = screen.getByPlaceholderText('todo:placeholders.title') as HTMLTextAreaElement;
    const descInput = screen.getByTestId('todo-detail-description') as HTMLTextAreaElement;

    // 连续两笔本端快速编辑（标题失焦 + 描述失焦交错提交）：不得误报冲突
    fireEvent.change(titleInput, { target: { value: 'NEW-TITLE' } });
    fireEvent.blur(titleInput);
    fireEvent.change(descInput, { target: { value: 'NEW-DESC' } });
    fireEvent.blur(descInput);

    await waitFor(() => {
      expect(backend.getRow().title).toBe('NEW-TITLE');
      expect(backend.getRow().description).toBe('NEW-DESC');
    });
    expect(screen.queryByTestId('todo-conflict-banner')).toBeNull();

    // 后续再次正常编辑，自动携带上一笔成功写入后的新 updatedAt
    const latestAfterFirstRound = backend.getRow().updatedAt;
    fireEvent.change(descInput, { target: { value: 'SECOND-ROUND-DESC' } });
    fireEvent.blur(descInput);

    await waitFor(() => {
      expect(backend.getRow().description).toBe('SECOND-ROUND-DESC');
    });
    expect(updateTodoItemApiMock).toHaveBeenLastCalledWith({
      id: initial.id,
      description: 'SECOND-ROUND-DESC',
      expectedUpdatedAt: latestAfterFirstRound,
    });
    expect(screen.queryByTestId('todo-conflict-banner')).toBeNull();
  });

  it('HOLD-D1 (T1 -> T2 -> T3): explicit Overwrite uses observed T2 and triggers a second TODO_CONFLICT instead of blindly overwriting unseen T3', async () => {
    const initial = makeItem({
      id: 'ti_d1_t3',
      title: 'T1-TITLE',
      updatedAt: '2026-12-25T10:00:00.000Z',
    });
    const backend = createMockOccBackend(initial);
    let conflictCount = 0;
    updateTodoItemApiMock.mockImplementation(async (input: UpdateTodoItemInput) => {
      try {
        return await backend.updateImpl(input);
      } catch (e) {
        if (e instanceof TodoApiError && e.code === 'conflict') conflictCount += 1;
        throw e;
      }
    });
    getTodoItemApiMock.mockImplementation(backend.getImpl);
    listTodoItemsApiMock.mockImplementation(async () => [backend.getRow()]);
    useTodoStore.setState({ items: [initial], selectedItemId: initial.id });

    render(<ConnectedDetail id={initial.id} />);
    const titleInput = screen.getByPlaceholderText('todo:placeholders.title') as HTMLTextAreaElement;

    // 1. User edits title from T1
    fireEvent.focus(titleInput);
    fireEvent.change(titleInput, { target: { value: 'LOCAL-DRAFT-FROM-T1' } });

    // 2. Remote #1 advances to T2; blur triggers TODO_CONFLICT #1 and refreshes banner preview to T2
    backend.advanceRemote({ title: 'REMOTE-T2-SEEN-BY-USER' }, '2026-12-25T10:05:00.000Z');
    await act(async () => {
      fireEvent.blur(titleInput);
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByTestId('todo-conflict-remote-preview')).toHaveTextContent('REMOTE-T2-SEEN-BY-USER');
    });
    expect(conflictCount).toBe(1);

    // 3. Before user clicks Overwrite, Remote #2 advances unseen to T3
    backend.advanceRemote({ title: 'REMOTE-T3-UNSEEN-CRITICAL' }, '2026-12-25T10:09:00.000Z');

    // 4. Clicking Overwrite MUST send observed T2 (NOT silently fetch T3), hit TODO_CONFLICT #2, and keep T3 intact!
    await act(async () => {
      fireEvent.click(screen.getByTestId('todo-conflict-overwrite'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(updateTodoItemApiMock).toHaveBeenLastCalledWith({
      id: initial.id,
      title: 'LOCAL-DRAFT-FROM-T1',
      expectedUpdatedAt: '2026-12-25T10:05:00.000Z',
    });
    expect(conflictCount).toBe(2);
    expect(backend.getRow().title).toBe('REMOTE-T3-UNSEEN-CRITICAL');
    expect(screen.getByTestId('todo-conflict-banner')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId('todo-conflict-remote-preview')).toHaveTextContent('REMOTE-T3-UNSEEN-CRITICAL');
    });

    // 5. After seeing T3 in preview, clicking Overwrite a second time explicitly uses T3 and succeeds
    await act(async () => {
      fireEvent.click(screen.getByTestId('todo-conflict-overwrite'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(updateTodoItemApiMock).toHaveBeenLastCalledWith({
      id: initial.id,
      title: 'LOCAL-DRAFT-FROM-T1',
      expectedUpdatedAt: '2026-12-25T10:09:00.000Z',
    });
    expect(backend.getRow().title).toBe('LOCAL-DRAFT-FROM-T1');
    expect(screen.queryByTestId('todo-conflict-banner')).toBeNull();
  });

  it('HOLD-D2 (Condition A single-field dirty overwrite): editing only description never sends untouched old title to clobber remote new title', async () => {
    const initial = makeItem({
      id: 'ti_d2_single_field',
      title: 'T1-OLD-TITLE',
      description: 'T1-OLD-DESC',
      updatedAt: '2026-12-25T10:00:00.000Z',
    });
    const backend = createMockOccBackend(initial);
    updateTodoItemApiMock.mockImplementation(backend.updateImpl);
    getTodoItemApiMock.mockImplementation(backend.getImpl);
    listTodoItemsApiMock.mockImplementation(async () => [backend.getRow()]);
    useTodoStore.setState({ items: [initial], selectedItemId: initial.id });

    render(<ConnectedDetail id={initial.id} />);
    const titleInput = screen.getByPlaceholderText('todo:placeholders.title') as HTMLTextAreaElement;
    const descInput = screen.getByTestId('todo-detail-description') as HTMLTextAreaElement;

    // User ONLY edits description (never touches title)
    fireEvent.focus(descInput);
    fireEvent.change(descInput, { target: { value: 'LOCAL-NEW-DESC' } });

    // Condition A: remote updates BOTH title and description while props still hold T1
    backend.advanceRemote(
      { title: 'REMOTE-NEW-TITLE-T2', description: 'REMOTE-NEW-DESC-T2' },
      '2026-12-25T10:05:00.000Z',
    );

    await act(async () => {
      fireEvent.blur(descInput);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Unmodified title syncs to REMOTE-NEW-TITLE-T2; dirty description stays LOCAL-NEW-DESC
    await waitFor(() => {
      expect(titleInput.value).toBe('REMOTE-NEW-TITLE-T2');
    });
    expect(descInput.value).toBe('LOCAL-NEW-DESC');
    expect(screen.getByTestId('todo-conflict-banner')).toBeInTheDocument();

    // Explicit Overwrite sends ONLY description (title must be undefined) and preserves REMOTE-NEW-TITLE-T2
    await act(async () => {
      fireEvent.click(screen.getByTestId('todo-conflict-overwrite'));
      await Promise.resolve();
      await Promise.resolve();
    });

    const lastPayload = updateTodoItemApiMock.mock.calls.at(-1)?.[0] as UpdateTodoItemInput;
    expect(lastPayload).toEqual({
      id: initial.id,
      description: 'LOCAL-NEW-DESC',
      expectedUpdatedAt: '2026-12-25T10:05:00.000Z',
    });
    expect(lastPayload.title).toBeUndefined();
    expect(backend.getRow().title).toBe('REMOTE-NEW-TITLE-T2');
    expect(backend.getRow().description).toBe('LOCAL-NEW-DESC');
  });

  it('B12/37 Counterexample 1: 4 concurrent in-flight local edits (title -> description -> priority -> dueTime) serialize cleanly with 0 false conflicts and persist all 4 fields', async () => {
    const initial = makeItem({
      id: 'ti_fast_4writes',
      title: 'old-title',
      description: 'old-body',
      priority: 'none',
      dueDate: '2026-12-26',
      dueTime: undefined,
      updatedAt: '2026-12-25T14:18:20.651Z',
    });
    const backend = createMockOccBackend(initial);
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let callCount = 0;
    let conflictErrors = 0;
    updateTodoItemApiMock.mockImplementation(async (input: UpdateTodoItemInput) => {
      callCount += 1;
      if (callCount === 1) {
        await firstGate;
      }
      try {
        return await backend.updateImpl(input);
      } catch (e) {
        if (e instanceof TodoApiError && e.code === 'conflict') conflictErrors += 1;
        throw e;
      }
    });
    getTodoItemApiMock.mockImplementation(backend.getImpl);
    listTodoItemsApiMock.mockImplementation(async () => [backend.getRow()]);
    useTodoStore.setState({ items: [initial], selectedItemId: initial.id });

    render(<ConnectedDetail id={initial.id} />);
    const titleInput = screen.getByPlaceholderText('todo:placeholders.title') as HTMLTextAreaElement;
    const descInput = screen.getByTestId('todo-detail-description') as HTMLTextAreaElement;
    const highPriorityBtn = screen.getByTitle('todo:priority.high');
    const dueTimeInput = screen.getByTestId('todo-detail-due-time') as HTMLInputElement;

    // Fire 4 edits back-to-back BEFORE write #1 resolves
    fireEvent.change(titleInput, { target: { value: 'FAST-TITLE' } });
    fireEvent.blur(titleInput);
    fireEvent.change(descInput, { target: { value: 'FAST-BODY' } });
    fireEvent.blur(descInput);
    fireEvent.click(highPriorityBtn);
    fireEvent.change(dueTimeInput, { target: { value: '18:27' } });

    // Release write #1 and let all 4 queued writes drain serially
    await act(async () => {
      releaseFirst();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(backend.getRow().title).toBe('FAST-TITLE');
      expect(backend.getRow().description).toBe('FAST-BODY');
      expect(backend.getRow().priority).toBe('high');
      expect(backend.getRow().dueTime).toBe('18:27');
    });
    expect(conflictErrors).toBe(0);
    expect(screen.queryByTestId('todo-conflict-banner')).toBeNull();
    expect(useTodoStore.getState().failedTextEdits[initial.id]).toBeUndefined();

    // Genuine external update after the 4-write burst MUST still trigger TODO_CONFLICT
    backend.advanceRemote({ description: 'EXT-AFTER-BURST' }, '2026-12-25T15:00:00.000Z');
    fireEvent.focus(descInput);
    fireEvent.change(descInput, { target: { value: 'LOCAL-AFTER-BURST' } });
    await act(async () => {
      fireEvent.blur(descInput);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(conflictErrors).toBe(1);
    expect(backend.getRow().description).toBe('EXT-AFTER-BURST');
    expect(screen.getByTestId('todo-conflict-banner')).toBeInTheDocument();
  });

  it('B12/37 Counterexample 2: continued typing during conflict is preserved in local store across unmount/reopen without writing to host', async () => {
    vi.useFakeTimers();
    const initial = makeItem({
      id: 'ti_continue_typing',
      title: 'old-title',
      description: 'old-body',
      updatedAt: '2026-12-25T10:00:00.000Z',
    });
    const other = makeItem({ id: 'ti_other_2', title: 'Other' });
    const backend = createMockOccBackend(initial);
    updateTodoItemApiMock.mockImplementation(backend.updateImpl);
    getTodoItemApiMock.mockImplementation(backend.getImpl);
    listTodoItemsApiMock.mockImplementation(async () => [backend.getRow(), other]);
    useTodoStore.setState({ items: [initial, other], selectedItemId: initial.id });

    const { rerender } = render(<ConnectedDetail id={initial.id} />);
    const descInput = screen.getByTestId('todo-detail-description') as HTMLTextAreaElement;

    fireEvent.focus(descInput);
    fireEvent.change(descInput, { target: { value: 'LOCAL-DIRTY' } });
    backend.advanceRemote(
      { title: 'REMOTE-TITLE', description: 'REMOTE-BODY' },
      '2026-12-25T10:05:00.000Z',
    );
    await act(async () => {
      fireEvent.blur(descInput);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('todo-conflict-banner')).toBeInTheDocument();
    expect(updateTodoItemApiMock).toHaveBeenCalledTimes(1);

    // Continue typing while in conflict, wait past debounce, blur, and unmount/switch away
    fireEvent.focus(descInput);
    fireEvent.change(descInput, { target: { value: 'CONTINUE-TYPING' } });
    await act(async () => {
      vi.advanceTimersByTime(500);
      fireEvent.blur(descInput);
      vi.advanceTimersByTime(400);
      await Promise.resolve();
    });
    // Zero additional host writes; remote stays untouched
    expect(updateTodoItemApiMock).toHaveBeenCalledTimes(1);
    expect(backend.getRow().description).toBe('REMOTE-BODY');

    // Switch away (unmount) and reopen the same task
    rerender(<ConnectedDetail id={other.id} />);
    rerender(<ConnectedDetail id={initial.id} />);

    expect((screen.getByTestId('todo-detail-description') as HTMLTextAreaElement).value).toBe('CONTINUE-TYPING');
    expect(screen.getByTestId('todo-conflict-banner')).toBeInTheDocument();
    expect(useTodoStore.getState().failedTextEdits[initial.id]?.baseUpdatedAt).toBe('2026-12-25T10:00:00.000Z');

    // Clicking Overwrite now persists CONTINUE-TYPING while preserving REMOTE-TITLE
    await act(async () => {
      fireEvent.click(screen.getByTestId('todo-conflict-overwrite'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(backend.getRow().title).toBe('REMOTE-TITLE');
    expect(backend.getRow().description).toBe('CONTINUE-TYPING');
    expect(screen.queryByTestId('todo-conflict-banner')).toBeNull();
  });
});
