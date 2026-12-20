/**
 * RecordConflictsPanel 冲突计数与批量危险操作测试（R09-ux）
 *
 * 覆盖：
 * 1. 冲突总数以 count API 的 total_groups 为准（与已加载组数解耦）；
 * 2. 「加载更多」按 total_groups 缺口出现，并以已加载组数作为 offset 续拉；
 * 3. 批量解决是危险操作：unifiedConfirm 拒绝时绝不执行，确认后逐组
 *    携带 expectedConflictIds 执行；
 * 4. 「清理已解决」按钮仍接线（purgeResolvedConflicts(30)）。
 */
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

// ============================================================================
// Mocks
// ============================================================================

const mockConflictInvoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke: mockConflictInvoke }));

const mockListRecordConflicts = vi.hoisted(() => vi.fn());
const mockCountRecordConflicts = vi.hoisted(() => vi.fn());
const mockResolveRecordConflict = vi.hoisted(() => vi.fn());
const mockPurgeResolvedConflicts = vi.hoisted(() => vi.fn());
const mockUnifiedConfirm = vi.hoisted(() => vi.fn(() => true));
const mockTranslate = vi.hoisted(() => vi.fn((key: string) => key));

vi.mock('@/api/dataGovernance', () => ({
  listRecordConflicts: mockListRecordConflicts,
  countRecordConflicts: mockCountRecordConflicts,
  resolveRecordConflict: mockResolveRecordConflict,
  purgeResolvedConflicts: mockPurgeResolvedConflicts,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: mockTranslate,
    i18n: { language: 'zh-CN', changeLanguage: () => Promise.resolve() },
  }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

vi.mock('@/utils/unifiedDialogs', () => ({
  unifiedConfirm: mockUnifiedConfirm,
}));

import RecordConflictsPanel from '@/features/settings/components/data-governance/RecordConflictsPanel';
import type { RecordConflictRow } from '@/api/dataGovernance';

// ============================================================================
// 测试数据
// ============================================================================

function makeRow(overrides: Partial<RecordConflictRow>): RecordConflictRow {
  return {
    id: 1,
    database_name: 'mistakes',
    table_name: 'anki_cards',
    record_id: 'card-1',
    side: 'local',
    data_json: '{"front":"local"}',
    winning_device_id: null,
    losing_device_id: null,
    detected_at: '2026-08-23 10:00:00',
    resolved_at: null,
    resolution: null,
    ...overrides,
  };
}

/** 一个组（local+cloud 各一行），后端共 3 组未解决 */
const singleGroupRows: RecordConflictRow[] = [
  makeRow({ id: 1, side: 'local' }),
  makeRow({ id: 2, side: 'cloud', data_json: '{"front":"cloud"}' }),
];

beforeEach(() => {
  vi.clearAllMocks();
  mockUnifiedConfirm.mockReturnValue(true);
  mockListRecordConflicts.mockResolvedValue(singleGroupRows);
  mockCountRecordConflicts.mockResolvedValue({
    per_database: { mistakes: { groups: 3, rows: 6 } },
    total_groups: 3,
    total_rows: 6,
  });
  mockResolveRecordConflict.mockResolvedValue(undefined);
  mockPurgeResolvedConflicts.mockResolvedValue(0);
});

// ============================================================================
// total_groups 口径
// ============================================================================

describe('RecordConflictsPanel total_groups 计数', () => {
  it('标题计数取 count API 的 total_groups，而非已加载行数/组数', async () => {
    render(<RecordConflictsPanel />);

    await waitFor(() => {
      expect(mockTranslate).toHaveBeenCalledWith(
        'sync:record_conflict_panel.title',
        { count: 3 },
      );
    });
  });

  it('已加载组数 < total_groups 时出现「加载更多」，offset 用已加载组数', async () => {
    render(<RecordConflictsPanel />);

    await waitFor(() => {
      expect(mockTranslate).toHaveBeenCalledWith(
        'data:governance.conflict_load_more',
        { shown: 1, total: 3 },
      );
    });

    mockListRecordConflicts.mockClear();
    mockListRecordConflicts.mockResolvedValue([
      makeRow({ id: 3, record_id: 'card-2', side: 'local' }),
    ]);
    fireEvent.click(
      screen.getByRole('button', { name: 'data:governance.conflict_load_more' }),
    );

    await waitFor(() => {
      expect(mockListRecordConflicts).toHaveBeenCalledWith(500, 1);
    });
    // 追加加载后按新数据重新分组渲染（2 组 < 3 组，按钮仍在）
    await waitFor(() => {
      expect(mockTranslate).toHaveBeenCalledWith(
        'data:governance.conflict_load_more',
        { shown: 2, total: 3 },
      );
    });
  });
});

// ============================================================================
// 批量解决危险确认
// ============================================================================

describe('RecordConflictsPanel 批量解决确认', () => {
  it('显式确认弹窗取消时不执行任何解决', async () => {
    render(<RecordConflictsPanel />);

    const bulkButton = await screen.findByRole('button', {
      name: 'data:governance.conflict_bulk_use_cloud',
    });
    await waitFor(() => expect(bulkButton).toBeEnabled());
    fireEvent.click(bulkButton);

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toBeInTheDocument();
    expect(mockResolveRecordConflict).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'common:actions.cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    });
    expect(mockResolveRecordConflict).not.toHaveBeenCalled();
  });

  it('显式确认弹窗确认后逐组执行并携带该组全部冲突行 id（乐观并发保护）', async () => {
    render(<RecordConflictsPanel />);

    const bulkButton = await screen.findByRole('button', {
      name: 'data:governance.conflict_bulk_use_cloud',
    });
    await waitFor(() => expect(bulkButton).toBeEnabled());
    fireEvent.click(bulkButton);

    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'data:governance.conflict_bulk_confirm_action' }));

    await waitFor(() => {
      expect(mockResolveRecordConflict).toHaveBeenCalledTimes(1);
    });
    expect(mockResolveRecordConflict).toHaveBeenCalledWith(
      'mistakes',
      'anki_cards',
      'card-1',
      'keep_cloud',
      [1, 2],
      undefined,
    );
  });
});

// ============================================================================
// 清理已解决
// ============================================================================

describe('RecordConflictsPanel 清理已解决', () => {
  it('清理按钮调用 purgeResolvedConflicts(30) 并刷新', async () => {
    render(<RecordConflictsPanel />);

    const purgeButton = await screen.findByRole('button', {
      name: /data:governance\.conflict_purge_button/,
    });
    mockListRecordConflicts.mockClear();
    fireEvent.click(purgeButton);

    await waitFor(() => {
      expect(mockPurgeResolvedConflicts).toHaveBeenCalledWith(30);
    });
    await waitFor(() => {
      expect(mockListRecordConflicts).toHaveBeenCalled();
    });
  });
});

describe('个人复习进度和资料删除的专用决策', () => {
  function destructiveAction(scope: HTMLElement, label: string, subject: string) {
    // Confirm both the visible action and the specific record announced to screen readers.
    const button = within(scope).getByRole('button', { name: `${label} · ${subject}` });
    expect(button.textContent).toBe(label);
    return button;
  }

  const localReview = JSON.stringify({
    id: 'card-1', front: '光合作用的主要产物是什么？',
    __sync_card_review: { state_id: 'state-local', last_review_ms: 1763110896000, reps: 2, updated_at: '2026-01-03' },
  });
  const active = makeRow({ id: 3, data_json: localReview });
  const deleted = makeRow({ id: 4, data_json: 'null', side: 'cloud' });

  it('保留评分和删除各有确切动作，舍弃进度须单独确认', async () => {
    mockListRecordConflicts.mockResolvedValue([deleted, active]);
    render(<RecordConflictsPanel />);
    const actions = await screen.findByTestId('conflict-card-actions');
    expect(within(actions).getAllByRole('button')).toHaveLength(2);
    expect(screen.getByTestId('conflict-decision')).toHaveTextContent('data:governance.review_delete_choice');
    expect(mockTranslate).toHaveBeenCalledWith('data:governance.review_progress', { reps: 2, time: expect.any(String) });
    expect(screen.getByTestId('conflict-card-card-1')).not.toHaveTextContent('__sync_card_review');
    expect(screen.getByRole('button', { name: 'data:governance.conflict_bulk_use_cloud' })).toBeDisabled();
    const remove = destructiveAction(actions, 'data:governance.accept_cloud_delete', '光合作用的主要产物是什么？');
    fireEvent.click(remove);
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('data:governance.confirm_card_deletion');
    expect(mockResolveRecordConflict).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'common:actions.cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    fireEvent.click(within(actions).getByRole('button', { name: 'data:governance.keep_local_reviews' }));
    await waitFor(() => expect(mockResolveRecordConflict).toHaveBeenCalledWith(
      'mistakes', 'anki_cards', 'card-1', 'keep_local', [3, 4], undefined,
    ));
  });

  it('本机删除和云端活动卡片方向相反时，保留云端不会误选删除', async () => {
    mockListRecordConflicts.mockResolvedValue([
      { ...deleted, side: 'local' }, { ...active, side: 'cloud' },
    ]);
    render(<RecordConflictsPanel />);
    const actions = await screen.findByTestId('conflict-card-actions');
    expect(actions).toHaveTextContent('data:governance.keep_local_delete');
    fireEvent.click(within(actions).getByRole('button', { name: 'data:governance.use_cloud_reviews' }));
    await waitFor(() => expect(mockResolveRecordConflict).toHaveBeenCalledWith(
      'mistakes', 'anki_cards', 'card-1', 'keep_cloud', [4, 3], undefined,
    ));
  });

  it.each([
    ['mistakes', 'document_tasks', 'anki_cards'],
    ['vfs', 'todo_lists', 'todo_items'],
    ['chat_v2', 'chat_v2_sessions', 'chat_v2_messages'],
  ])('整组删除冲突只允许按完整关联记录处理 %s/%s', async (database, table, children) => {
    const common = { database_name: database, table_name: table, record_id: 'parent' };
    const owner = JSON.stringify({
      id: 'parent', original_document_name: '有机化学',
      __sync_cascade_delete: { version: 1, pending: 1, tables: [{ table_name: children, count: 5 }] },
    });
    mockListRecordConflicts.mockResolvedValue([
      makeRow({ ...common, id: 30, data_json: owner }),
      makeRow({ ...common, id: 31, side: 'cloud', data_json: 'null' }),
    ]);
    render(<RecordConflictsPanel />);
    const card = await screen.findByTestId('conflict-card-parent');
    expect(card).toHaveTextContent('有机化学');
    expect(card).not.toHaveTextContent('__sync_cascade_delete');
    expect(mockTranslate).toHaveBeenCalledWith('data:governance.related_table_count', { name: children, count: 5 });
    expect(mockTranslate).toHaveBeenCalledWith('data:governance.related_pending', { count: 1 });
    const actions = within(card).getByTestId('conflict-card-actions');
    expect(within(actions).getAllByRole('button')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'data:governance.conflict_bulk_use_cloud' })).toBeDisabled();
    fireEvent.click(destructiveAction(actions, 'data:governance.accept_cloud_delete', '有机化学'));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('data:governance.confirm_related_deletion');
    expect(mockResolveRecordConflict).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'common:actions.cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    fireEvent.click(within(actions).getByRole('button', { name: 'data:governance.keep_local_related' }));
    await waitFor(() => expect(mockResolveRecordConflict).toHaveBeenCalledWith(
      database, table, 'parent', 'keep_local', [30, 31], undefined,
    ));
  });

  it('聊天在本机回收站且云端仍有消息时，明确提示本机删除并允许保留云端整组', async () => {
    const common = { database_name: 'chat_v2', table_name: 'chat_v2_sessions', record_id: 'thread' };
    mockListRecordConflicts.mockResolvedValue([
      makeRow({ ...common, id: 11, data_json: '{"id":"thread","persist_status":"deleted","deleted_at":null}' }),
      makeRow({ ...common, id: 12, side: 'cloud', data_json: JSON.stringify({
        id: 'thread', title: '语文课', __sync_cascade_delete: { version: 1, pending: 0, tables: [{ table_name: 'chat_v2_messages', count: 3 }] },
      }) }),
    ]);
    render(<RecordConflictsPanel />);
    const actions = await screen.findByTestId('conflict-card-actions');
    expect(screen.getByTestId('conflict-decision')).toHaveTextContent('data:governance.related_local_trash');
    expect(actions).toHaveTextContent('data:governance.keep_local_trash');
    expect(actions).not.toHaveTextContent('data:governance.keep_local_delete');
    fireEvent.click(destructiveAction(actions, 'data:governance.keep_local_trash', '语文课'));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('data:governance.confirm_related_trash');
    expect(dialog).not.toHaveTextContent('data:governance.confirm_related_deletion');
    fireEvent.click(within(dialog).getByRole('button', { name: 'common:actions.cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(mockResolveRecordConflict).not.toHaveBeenCalled();
    fireEvent.click(within(actions).getByRole('button', { name: 'data:governance.use_cloud_related' }));
    await waitFor(() => expect(mockResolveRecordConflict).toHaveBeenCalledWith(
      'chat_v2', 'chat_v2_sessions', 'thread', 'keep_cloud', [11, 12], undefined,
    ));
  });

  it('清单移入回收站与永久删除的文案和确认分开，保留关联待办', async () => {
    const base = { database_name: 'vfs', table_name: 'todo_lists', record_id: 'list' };
    mockListRecordConflicts.mockResolvedValue([
      makeRow({ ...base, id: 31, data_json: JSON.stringify({
        id: 'list', name: '物理练习', __sync_cascade_delete: { version: 1, pending: 2, tables: [{ table_name: 'todo_items', count: 2 }] },
      }) }),
      makeRow({ ...base, id: 32, side: 'cloud', data_json: '{"id":"list","deleted_at":"2026-12-20"}' }),
    ]);
    render(<RecordConflictsPanel />);
    const actions = await screen.findByTestId('conflict-card-actions');
    expect(screen.getByTestId('conflict-decision')).toHaveTextContent('data:governance.related_cloud_trash');
    expect(screen.getByTestId('conflict-decision')).toHaveTextContent('data:governance.related_trash_choice');
    fireEvent.click(destructiveAction(actions, 'data:governance.accept_cloud_trash', '物理练习'));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('data:governance.confirm_related_trash');
    expect(mockResolveRecordConflict).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'data:governance.accept_cloud_trash' }));
    await waitFor(() => expect(mockResolveRecordConflict).toHaveBeenCalledWith(
      'vfs', 'todo_lists', 'list', 'keep_cloud', [31, 32], undefined,
    ));
  });

  it.each([true, false])('永久删除和回收站并存时，无法直接跳过确认，回收站在本机 %s', async local => {
    const row = { database_name: 'chat_v2', table_name: 'chat_v2_sessions', record_id: 'thread' };
    const trash = JSON.stringify({ id: 'thread', title: '地理课', persist_status: 'deleted', deleted_at: null,
      __sync_cascade_delete: { version: 1, pending: 0, tables: [{ table_name: 'chat_v2_messages', count: 1 }],
        members: [['chat_v2_messages', 'secret-message-id']] },
    });
    mockListRecordConflicts.mockResolvedValue([
      makeRow({ ...row, id: 51, data_json: local ? trash : 'null' }),
      makeRow({ ...row, id: 52, side: 'cloud', data_json: local ? 'null' : trash }),
    ]);
    render(<RecordConflictsPanel />);
    const card = await screen.findByTestId('conflict-card-thread');
    expect(card).not.toHaveTextContent('secret-message-id');
    expect(card).toHaveTextContent(local ? 'data:governance.only_local_trash' : 'data:governance.only_cloud_trash');
    fireEvent.click(destructiveAction(card, 'data:governance.purge_both', '地理课'));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('data:governance.confirm_purge_both');
    fireEvent.click(within(dialog).getByRole('button', { name: 'common:actions.cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(mockResolveRecordConflict).not.toHaveBeenCalled();
    fireEvent.click(within(card).getByRole('button', { name: 'data:governance.retain_trash' }));
    await waitFor(() => expect(mockResolveRecordConflict).toHaveBeenCalledWith(
      'chat_v2', 'chat_v2_sessions', 'thread', local ? 'keep_local' : 'keep_cloud', [51, 52], undefined,
    ));
  });

  it.each([true, false])('笔记处于回收站和永久删除两种状态，单独确认操作，本机可恢复 %s', async local => {
    const row = { database_name: 'vfs', table_name: 'notes', record_id: 'chapter' };
    const trash = JSON.stringify({ id: 'chapter', title: '光反应', deleted_at: '2026-12-10T07:00:00Z',
      __sync_cascade_delete: { version: 1, pending: 1, tables: [
        { table_name: 'resources', count: 1 }, { table_name: 'note_document_revisions', count: 2 },
      ], members: [['note_document_revisions', 'hidden-revision-id']] },
    });
    mockListRecordConflicts.mockResolvedValue([
      makeRow({ ...row, id: 71, data_json: local ? trash : 'null' }),
      makeRow({ ...row, id: 72, side: 'cloud', data_json: local ? 'null' : trash }),
    ]);
    render(<RecordConflictsPanel />);
    const card = await screen.findByTestId('conflict-card-chapter');
    expect(card).not.toHaveTextContent('hidden-revision-id');
    expect(card).toHaveTextContent(local ? 'data:governance.only_local_trash' : 'data:governance.only_cloud_trash');
    expect(within(card).queryByTestId('conflict-keep-both-button')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'data:governance.conflict_bulk_keep_local' })).toBeDisabled();
    fireEvent.click(destructiveAction(card, 'data:governance.purge_both', '光反应'));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('data:governance.confirm_purge_both');
    fireEvent.click(within(dialog).getByRole('button', { name: 'common:actions.cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(mockResolveRecordConflict).not.toHaveBeenCalled();
    fireEvent.click(within(card).getByRole('button', { name: 'data:governance.retain_trash' }));
    await waitFor(() => expect(mockResolveRecordConflict).toHaveBeenCalledWith(
      'vfs', 'notes', 'chapter', local ? 'keep_local' : 'keep_cloud', [71, 72], undefined,
    ));
  });

  it.each([
    { local: true, trash: true, count: 1, explanation: 'retain_task_choice' },
    { local: false, trash: true, count: 4, explanation: 'retain_task_tree_choice' },
    { local: false, trash: false, count: 1, explanation: 'keep_task_choice' },
    { local: true, trash: false, count: 2, explanation: 'keep_task_tree_choice' },
  ])('永久删除待办前说明清单、子任务和回收站范围 $explanation', async ({ local, trash, count, explanation }) => {
    const row = { database_name: 'vfs', table_name: 'todo_items', record_id: 'task' };
    const task = JSON.stringify({ id: 'task', title: '核对实验记录', todo_list_id: 'list',
      deleted_at: trash ? '2026-12-10T07:00:00Z' : null,
      __sync_cascade_delete: { version: 1, pending: count, tables: [{ table_name: 'todo_items', count }],
        members: count > 1 ? [['todo_items', 'hidden-child']] : [] },
    });
    mockListRecordConflicts.mockResolvedValue([
      makeRow({ ...row, id: 75, data_json: local ? task : 'null' }),
      makeRow({ ...row, id: 76, side: 'cloud', data_json: local ? 'null' : task }),
    ]);
    render(<RecordConflictsPanel />);
    const card = await screen.findByTestId('conflict-card-task');
    expect(card).not.toHaveTextContent('hidden-child');
    expect(card).toHaveTextContent('data:governance.' + explanation);
    expect(screen.getByRole('button', { name: 'data:governance.conflict_bulk_use_cloud' })).toBeDisabled();
    const purge = { name: 'data:governance.purge_both' };
    fireEvent.click(destructiveAction(card, purge.name, '核对实验记录'));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('data:governance.confirm_purge_task_title');
    expect(within(dialog).getByText(count > 1 ? 'data:governance.confirm_purge_task_tree'
      : 'data:governance.confirm_purge_task')).toBeInTheDocument();
    expect(mockResolveRecordConflict).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', purge));
    await waitFor(() => expect(mockResolveRecordConflict).toHaveBeenCalledWith(
      'vfs', 'todo_items', 'task', local ? 'keep_cloud' : 'keep_local', [75, 76], undefined,
    ));
  });

  it.each([true, false])('待办子树与另一端新加的子任务可一起保留在回收站，活动侧在本机 %s', async local => {
    const row = { database_name: 'vfs', table_name: 'todo_items', record_id: 'parent' };
    const active = JSON.stringify({ id: 'parent', title: '整理实验', deleted_at: null,
      __sync_cascade_delete: { version: 1, pending: 1, tables: [{ table_name: 'todo_items', count: 4 }] },
    });
    const deleted = JSON.stringify({ id: 'parent', title: '整理实验', deleted_at: '2026-12-10T07:00:00Z' });
    mockListRecordConflicts.mockResolvedValue([
      makeRow({ ...row, id: 81, data_json: local ? active : deleted }),
      makeRow({ ...row, id: 82, side: 'cloud', data_json: local ? deleted : active }),
    ]);
    render(<RecordConflictsPanel />);
    const card = await screen.findByTestId('conflict-card-parent');
    expect(card).toHaveTextContent('data:governance.task_tree_trash_choice');
    expect(card).not.toHaveTextContent('data:governance.purge_both');
    const trash = { name: local ? 'data:governance.accept_cloud_trash' : 'data:governance.keep_local_trash' };
    fireEvent.click(destructiveAction(card, trash.name, '整理实验'));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('data:governance.confirm_task_tree_trash');
    expect(dialog).not.toHaveTextContent('data:governance.confirm_purge_task');
    fireEvent.click(within(dialog).getByRole('button', trash));
    await waitFor(() => expect(mockResolveRecordConflict).toHaveBeenCalledWith(
      'vfs', 'todo_items', 'parent', local ? 'keep_cloud' : 'keep_local', [81, 82], undefined,
    ));
  });

  it('普通笔记仍可手动合并且不会被当作回收站冲突', async () => {
    const row = { database_name: 'vfs', table_name: 'notes', record_id: 'chapter' };
    mockListRecordConflicts.mockResolvedValue([
      makeRow({ ...row, id: 73, data_json: JSON.stringify({ id: 'chapter', title: '甲', content_md: '本机' }) }),
      makeRow({ ...row, id: 74, side: 'cloud', data_json: JSON.stringify({ id: 'chapter', title: '乙', content_md: '云端' }) }),
    ]);
    render(<RecordConflictsPanel />);
    const card = await screen.findByTestId('conflict-card-chapter');
    expect(within(card).getByTestId('conflict-keep-both-button')).toBeEnabled();
    expect(within(card).queryByRole('button', { name: 'data:governance.purge_both' })).not.toBeInTheDocument();
  });

  it.each([true, false])('一次选择带上三个冲突的全部版本号，正确标出对端设备，本机胜出 %s', async localWins => {
    const row = { database_name: 'vfs', table_name: 'questions', record_id: 'q',
      winning_device_id: localWins ? 'device-12345678' : 'device-98765432',
      losing_device_id: localWins ? 'device-98765432' : 'device-12345678' };
    const question = { id: 'q', content: '1+1=?', attempt_count: 1 };
    mockListRecordConflicts.mockResolvedValue([
      makeRow({ ...row, id: 1, data_json: JSON.stringify({ ...question, correct_count: 0, is_correct: 0,
        user_answer: 'B', __sync_answer_decision: [4, 3, 6, 5] }) }),
      makeRow({ ...row, id: 2, side: 'cloud', data_json: JSON.stringify({ ...question, correct_count: 1, is_correct: 1, user_answer: 'A' }) }),
    ]);
    render(<RecordConflictsPanel localDeviceId="device-12345678" />);
    const card = await screen.findByTestId('conflict-card-q');
    expect(card).toHaveTextContent('data:governance.grade_disagreement');
    expect(card).not.toHaveTextContent('__sync_answer_decision');
    expect(card).not.toHaveTextContent('data:governance.compare_answers');
    expect(card).not.toHaveTextContent('data:governance.keep_both_questions');
    expect(mockTranslate).toHaveBeenCalledWith('data:governance.conflict_device_remote', { id: '98765432' });
    expect(screen.getByRole('button', { name: 'data:governance.conflict_bulk_use_cloud' })).toBeDisabled();
    fireEvent.click(within(card).getByRole('button', { name: 'data:governance.use_cloud_grade' }));
    await waitFor(() => expect(mockResolveRecordConflict).toHaveBeenCalledWith(
      'vfs', 'questions', 'q', 'keep_cloud', [1, 2, 4, 3, 6, 5], undefined,
    ));
  });

  it('刷新后选择较早一次的判分时带上后续练习基线，界面不展示原始内部快照', async () => {
    const q = { database_name: 'vfs', table_name: 'questions', record_id: 'q' };
    const base = { id: 'q', content: '1+1=?', attempt_count: 1, tags: '["代数","基础"]', last_attempt_at: '2026-12-19T22:23:37.134170112Z' };
    mockListRecordConflicts.mockResolvedValue([
      makeRow({ ...q, id: 7, data_json: JSON.stringify({ ...base, user_answer: 'B', is_correct: 0, correct_count: 0,
        __sync_answer_decision: [3, 4, 5, 6], __sync_answer_activity: {
          mode: 'continued', attempts: 2, canUseCloud: true, baseline: 'exact-current-snapshot',
        } }) }),
      makeRow({ ...q, id: 8, side: 'cloud', data_json: JSON.stringify({ ...base, user_answer: 'A', is_correct: 1, correct_count: 1 }) }),
    ]);
    render(<RecordConflictsPanel />);
    const card = await screen.findByTestId('conflict-card-q');
    expect(card).toHaveTextContent('data:governance.grade_continued');
    expect(card).toHaveTextContent('代数 · 基础');
    expect(card).not.toHaveTextContent('exact-current-snapshot');
    expect(card).not.toHaveTextContent(base.last_attempt_at);
    fireEvent.click(within(card).getByRole('button', { name: 'data:governance.use_cloud_grade' }));
    await waitFor(() => expect(mockConflictInvoke).toHaveBeenCalledWith('data_governance_resolve_record_conflict', {
      databaseName: 'vfs', tableName: 'questions', recordId: 'q', resolution: 'keep_cloud',
      expectedConflictIds: [7, 8, 3, 4, 5, 6], expectedLocalDataJson: 'exact-current-snapshot', mergedDataJson: null,
    }));
  });

  it('在确认作答合并前展示去重次数，并原样传回服务端预览和所选版本', async () => {
    const q = { database_name: 'vfs', table_name: 'questions', record_id: 'q' };
    const left = JSON.stringify({ id: 'q', content: '1+1=?', user_answer: 'A', attempt_count: 2, correct_count: 2 });
    const right = JSON.stringify({ id: 'q', content: '1+1=?', user_answer: 'B', is_correct: 0, attempt_count: 2, correct_count: 1 });
    const merged = JSON.stringify({ ...JSON.parse(right), attempt_count: 3, correct_count: 2 }, null, 2);
    mockListRecordConflicts.mockResolvedValue([
      makeRow({ ...q, id: 7, data_json: left }),
      makeRow({ ...q, id: 8, side: 'cloud', data_json: right }),
    ]);
    mockConflictInvoke.mockImplementation(async cmd => cmd === 'data_governance_get_record_conflict_local_data'
      ? { data_json: left, answer_merge_json: merged } : undefined);
    render(<RecordConflictsPanel />);
    const card = await screen.findByTestId('conflict-card-q');
    expect(card).toHaveTextContent('data:governance.keep_both_questions');
    expect(screen.getByRole('button', { name: 'data:governance.conflict_bulk_use_cloud' })).toBeDisabled();
    fireEvent.click(within(card).getByRole('button', { name: 'data:governance.compare_answers' }));
    const preview = await screen.findByTestId('answer-merge-preview');
    expect(within(preview).getByText('B')).toBeVisible();
    expect(preview).toHaveTextContent('data:governance.answer_verdict_incorrect');
    expect(mockTranslate).toHaveBeenCalledWith('data:governance.answer_merge_preview', { attempts: 3, correct: 2, rate: 67 });
    expect(mockConflictInvoke).not.toHaveBeenCalledWith('data_governance_resolve_record_conflict', expect.anything());
    fireEvent.click(within(preview).getByRole('button', { name: 'data:governance.answer_merge_apply' }));
    await waitFor(() => expect(mockConflictInvoke).toHaveBeenCalledWith('data_governance_resolve_record_conflict', {
      databaseName: 'vfs', tableName: 'questions', recordId: 'q', resolution: 'merge_answers',
      expectedConflictIds: [7, 8], mergedDataJson: merged, expectedLocalDataJson: left,
    }));
    mockConflictInvoke.mockReset();
  });

  it('资料原件和本机别名不同，使用已核实的删除标记而非文件名判断，过期时重读', async () => {
    const file = { database_name: 'vfs', table_name: 'files', record_id: 'independent' };
    const snapshot = (page: number) => JSON.stringify({
      id: 'alias', file_name: '同一讲义.txt', last_page: page, original_path: null,
      bookmarks_json: JSON.stringify([{ id: 'bookmark', page, title: '离线进度' }]),
      __sync_file_purge: { removed_id: 'independent', retained_file: { last_page: 2 } },
    });
    const remote = makeRow({ ...file, id: 8, side: 'cloud', data_json: 'null' });
    mockListRecordConflicts.mockResolvedValueOnce([makeRow({ ...file, id: 7, data_json: snapshot(3) }), remote])
      .mockResolvedValue([makeRow({ ...file, id: 11, data_json: snapshot(4) }), remote]);
    mockResolveRecordConflict.mockRejectedValueOnce(new Error('[E_SYNC_CONFLICT_CHANGED]'));
    render(<RecordConflictsPanel />);
    const actions = await screen.findByTestId('conflict-card-actions');
    expect(actions).not.toHaveTextContent('data:governance.manual_merge');
    expect(screen.getByTestId('conflict-card-independent')).not.toHaveTextContent('__sync_file_purge');
    expect(mockTranslate).toHaveBeenCalledWith('data:governance.file_local_page', { page: 3 });
    expect(mockTranslate).toHaveBeenCalledWith('data:governance.file_local_bookmarks', { count: 1 });
    expect(mockTranslate).toHaveBeenCalledWith('data:governance.file_local_bookmark', { page: 3, title: '离线进度' });
    const metadata = screen.getByTitle('original_path').closest('details');
    expect(metadata).not.toBeNull();
    expect(metadata).not.toHaveAttribute('open');
    fireEvent.click(within(actions).getByRole('button', { name: 'data:governance.keep_local_file_copy' }));
    await waitFor(() => expect(mockTranslate).toHaveBeenCalledWith('data:governance.file_local_page', { page: 4 }));
    expect(mockResolveRecordConflict).toHaveBeenCalledTimes(1);
    expect(mockResolveRecordConflict).toHaveBeenCalledWith('vfs', 'files', 'independent', 'keep_local', [7, 8], undefined);
  });

  it('另一条资料的删除标记不能替当前记录决定处理方式', async () => {
    const file = { database_name: 'vfs', table_name: 'files', record_id: 'B' };
    mockListRecordConflicts.mockResolvedValue([
      makeRow({ ...file, data_json: '{"__sync_file_purge":{"removed_id":"A"}}' }),
      makeRow({ ...file, id: 2, side: 'cloud', data_json: 'null' }),
    ]);
    render(<RecordConflictsPanel />);
    expect(await screen.findByTestId('conflict-card-actions')).toHaveTextContent('data:governance.manual_merge');
    expect(screen.queryByTestId('conflict-decision')).toBeNull();
  });

  it('批量确认只提交打开时已显示的普通冲突与对应 ID，忽略新增冲突和独立复习决策', async () => {
    const ordinary = singleGroupRows.map(row => ({ ...row, record_id: 'ordinary' }));
    mockListRecordConflicts.mockResolvedValue([...ordinary, active, deleted]);
    const { rerender } = render(<RecordConflictsPanel refreshSignal={1} />);
    const action = await screen.findByRole('button', { name: 'data:governance.conflict_bulk_use_cloud' });
    await waitFor(() => expect(action).toBeEnabled());
    fireEvent.click(action);
    const dialog = await screen.findByRole('alertdialog');
    const added = singleGroupRows.map(row => ({ ...row, id: row.id + 10, record_id: 'new' }));
    mockListRecordConflicts.mockResolvedValue([...ordinary, active, deleted, ...added]);
    rerender(<RecordConflictsPanel refreshSignal={2} />);
    await waitFor(() => expect(screen.getByTestId('conflict-card-new')).toBeInTheDocument());
    fireEvent.click(within(dialog).getByRole('button', { name: 'data:governance.conflict_bulk_confirm_action' }));
    await waitFor(() => expect(mockResolveRecordConflict).toHaveBeenCalledTimes(1));
    expect(mockResolveRecordConflict).toHaveBeenCalledWith('mistakes', 'anki_cards', 'ordinary', 'keep_cloud', [1, 2], undefined);
  });
});
