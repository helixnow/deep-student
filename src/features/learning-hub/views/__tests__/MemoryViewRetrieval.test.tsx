import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '@/api/memoryApi';
import { addTypedEventListener } from '@/events/registry';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { setPendingMemoryLocate } from '@/utils/pendingMemoryLocate';
import { MemoryView } from '../MemoryView';
import * as domain from '../memoryDomainRefresh';
import * as events from '@/features/workbench/agent/domainEvents';

vi.mock('../MemoryKernelPanel', () => ({ MemoryKernelPanel: () => null }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

const config: api.MemoryConfig = {
  memoryRootFolderId: 'A', memoryRootFolderTitle: '甲',
  autoExtractFrequency: 'balanced', autoCreateSubfolders: false, defaultCategory: '', privacyMode: false,
};
const row = (id: string): api.MemoryListItem => ({
  id, title: '记忆' + id, updatedAt: '2026-12-20', folderPath: '课程',
  hits: 0, isImportant: false, isStale: false, memoryType: 'study', memoryPurpose: 'memorized',
});
const hit = (id: string): api.MemorySearchResult => ({
  noteId: id, noteTitle: row(id).title, chunkText: '匹配' + id, folderPath: '课程', score: 1,
});
const detail = (noteId: string): api.MemoryReadOutput => ({
  noteId, title: row(noteId).title, updatedAt: '2026-12-20', folderPath: '记忆/课程', content: '正文' + noteId,
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(finish => { resolve = finish; });
  return { resolve, promise };
}
function search(query: string) {
  const input = screen.getByRole('searchbox');
  fireEvent.change(input, { target: { value: query } });
  fireEvent.keyDown(input, { key: 'Enter' });
  return input;
}
const configChanged = () => act(async () => { window.dispatchEvent(new Event('memory-config-changed')); });
const card = (id: string) => within(document.querySelector<HTMLElement>(`[data-memory-row="${id}"]`)!);

describe('MemoryView visible records', () => {
  beforeEach(() => {
    vi.spyOn(api, 'getMemoryConfig').mockResolvedValue(config);
    vi.spyOn(api, 'listMemory').mockResolvedValue([row('甲'), row('乙')]);
    vi.spyOn(api, 'readMemory').mockImplementation(async id => detail(id));
    vi.spyOn(api, 'searchMemory').mockResolvedValue([hit('甲'), hit('乙')]);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

  it('refreshes configuration exactly once for a frequency change and stops listening on unmount', async () => {
    const user = userEvent.setup();
    const save = vi.spyOn(api, 'setMemoryAutoExtractFrequency').mockResolvedValue(undefined);
    const { unmount } = render(<MemoryView />);
    await screen.findByText('记忆甲');
    vi.mocked(api.getMemoryConfig).mockClear().mockResolvedValue({ ...config, autoExtractFrequency: 'aggressive' });
    await user.click(screen.getByTestId('memory-toolbar-more'));
    await user.click(await screen.findByText('积极'));
    expect(save).toHaveBeenCalledWith('aggressive');
    expect(api.getMemoryConfig).toHaveBeenCalledTimes(1);
    await configChanged();
    expect(api.getMemoryConfig).toHaveBeenCalledTimes(2);
    unmount();
    await configChanged();
    expect(api.getMemoryConfig).toHaveBeenCalledTimes(2);
  });

  it('opens the selected note by event only when the app callback is unavailable', async () => {
    const open = vi.fn();
    const { rerender } = render(<MemoryView />);
    fireEvent.click(await screen.findByText('记忆甲'));
    const editor = await screen.findByRole('button', { name: '编辑器' });
    const event = vi.fn();
    const dispose = addTypedEventListener('learningHubOpenNote', event);
    try {
      fireEvent.click(editor);
      expect(event).toHaveBeenCalledTimes(1);
      expect(event.mock.calls[0][1]).toMatchObject({ detail: { noteId: '甲' }, bubbles: false, cancelable: false });
      rerender(<MemoryView onOpenApp={open} />);
      fireEvent.click(editor);
      expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: '甲', type: 'note' }));
      expect(event).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
  });

  it('does not offer setup while configuration is pending or lose a failed list on a same-root refresh', async () => {
    const pending = deferred<api.MemoryConfig>();
    vi.mocked(api.getMemoryConfig).mockReturnValueOnce(pending.promise);
    vi.mocked(api.listMemory).mockRejectedValueOnce(new Error('offline'));
    render(<MemoryView />);
    expect.soft(screen.queryByText('设置记忆存储位置')).toBeNull();
    await act(async () => pending.resolve(config));
    expect(await screen.findByText('加载记忆失败')).toBeInTheDocument();
    await configChanged();
    expect(screen.queryByText('暂无记忆')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('记忆甲')).toBeInTheDocument();
  });

  it('can cancel a pending search from a touch control, keeps keyboard focus, and drops late results', async () => {
    const pending = deferred<api.MemorySearchResult[]>();
    vi.mocked(api.searchMemory).mockReturnValueOnce(pending.promise);
    render(<MemoryView />);
    await screen.findByText('记忆甲');
    const input = search('Δέλτα');
    expect.soft(input).toHaveAccessibleName('搜索记忆...');
    fireEvent.click(screen.getByRole('button', { name: '清除搜索' }));
    expect(input).toHaveFocus();
    await act(async () => pending.resolve([hit('旧')]));
    expect(screen.queryByText('记忆旧')).toBeNull();
    expect(input).toHaveValue('');
  });

  it('never puts a saved note into a different expanded row', async () => {
    const reread = deferred<api.MemoryReadOutput>();
    vi.spyOn(api, 'updateMemoryById').mockResolvedValue({ noteId: '甲', resourceId: 'r', isNew: false });
    render(<MemoryView />);
    fireEvent.click(await screen.findByText('记忆甲'));
    fireEvent.click(await screen.findByRole('button', { name: '编辑' }));
    vi.mocked(api.readMemory).mockReturnValueOnce(reread.promise);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '甲改后' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(api.readMemory).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByText('记忆乙'));
    await screen.findByText('正文乙');
    await act(async () => reread.resolve({ ...detail('甲'), content: '甲改后' }));
    expect(card('乙').getByText('正文乙')).toBeInTheDocument();
    expect(card('乙').queryByText('甲改后')).toBeNull();
  });

  it('updates the open memory summary when the same note is renamed', async () => {
    const user = userEvent.setup();
    const listener = vi.spyOn(events, 'registerDomainListener').mockReturnValue(() => {});
    vi.spyOn(api, 'getMemoryProfile')
      .mockResolvedValueOnce([{ category: '画像', content: '- [学习记忆] 物理薄弱环节' }])
      .mockResolvedValue([{ category: '画像', content: '- [学习记忆] 物理已掌握' }]);
    render(<MemoryView />);
    await user.click(await screen.findByTestId('memory-toolbar-more'));
    await user.click(await screen.findByText('系统对我的了解'));
    expect(await screen.findByText('[学习记忆] 物理薄弱环节')).toBeInTheDocument();
    const onNote = listener.mock.calls.find(([name]) => name === 'dstu:change')![1];
    await act(async () => { onNote({ source: 'user', action: 'updated', entityIds: ['无关笔记'] }); });
    expect(api.getMemoryProfile).toHaveBeenCalledTimes(1);
    vi.mocked(api.listMemory).mockResolvedValue([{ ...row('甲'), title: '物理已掌握' }, row('乙')]);
    await act(async () => { onNote({ source: 'user', action: 'updated', entityIds: ['甲'] }); });
    expect(await screen.findByText('[学习记忆] 物理已掌握')).toBeInTheDocument();
    expect(screen.queryByText('[学习记忆] 物理薄弱环节')).toBeNull();
    expect(screen.getByText('物理已掌握')).toBeInTheDocument();
  });

  it('does not disclose a note that became internal between listing and reading', async () => {
    vi.mocked(api.readMemory).mockResolvedValueOnce({ ...detail('甲'), folderPath: '记忆/__system__/历史' });
    render(<MemoryView />);
    fireEvent.click(await screen.findByText('记忆甲'));
    await act(async () => {});
    expect(screen.queryByText('正文甲')).toBeNull();
    expect(screen.queryByText('记忆甲')).toBeNull();
    expect(showGlobalNotification).toHaveBeenCalledWith('warning', expect.stringContaining('未找到该记忆'));
  });

  it('revalidates an open note on domain changes without overwriting an edit or accepting a late read', async () => {
    const listener = vi.spyOn(domain, 'registerMemoryDomainRefresh').mockReturnValue(() => {});
    const changed = () => act(async () => { await listener.mock.calls.at(-1)![0](); });
    const old = deferred<api.MemoryReadOutput>();
    vi.mocked(api.readMemory).mockReturnValueOnce(old.promise).mockResolvedValue({ ...detail('甲'), content: '新正文' });
    render(<MemoryView />);
    fireEvent.click(await screen.findByText('记忆甲'));
    expect.soft(card('甲').queryByRole('status', { name: /加载/ })).not.toBeNull();
    await changed();
    await act(async () => old.resolve(detail('甲')));
    expect(screen.queryByText('正文甲')).toBeNull();
    expect(screen.getByText('新正文')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '未保存的草稿' } });
    await changed();
    expect(screen.getByRole('textbox')).toHaveValue('未保存的草稿');
    expect(api.readMemory).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    vi.mocked(api.listMemory).mockResolvedValue([row('乙')]);
    vi.mocked(api.readMemory).mockResolvedValue(null);
    await changed();
    vi.mocked(api.listMemory).mockResolvedValue([row('甲'), row('乙')]);
    await changed();
    expect(screen.getByRole('button', { name: /记忆甲/ })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('新正文')).toBeNull();
  });

  it('retries the failed offset and discards that page after an A-B-A root switch', async () => {
    const pending = deferred<api.MemoryListItem[]>();
    const first = Array.from({ length: 100 }, (_, i) => row(String(i)));
    vi.mocked(api.listMemory).mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('offline'))
      .mockReturnValueOnce(pending.promise);
    render(<MemoryView />);
    fireEvent.click(await screen.findByText('加载更多'));
    expect(await screen.findByRole('alert')).toHaveTextContent('加载记忆失败');
    expect(screen.getByText('记忆99')).toBeInTheDocument();
    fireEvent.click(screen.getByText('重试'));
    expect(api.listMemory).toHaveBeenLastCalledWith(undefined, 100, 100);
    vi.mocked(api.getMemoryConfig).mockResolvedValueOnce({ ...config, memoryRootFolderId: 'B' });
    vi.mocked(api.listMemory).mockResolvedValueOnce([row('丙')]);
    await configChanged();
    expect(screen.getByText('记忆丙')).toBeInTheDocument();
    await configChanged();
    await act(async () => pending.resolve([row('已过期')]));
    expect(screen.getByText('记忆甲')).toBeInTheDocument();
    expect(screen.queryByText('记忆已过期')).toBeNull();
    expect(screen.queryByText('记忆丙')).toBeNull();
  });

  it('gets the next metadata page for tree rows without exposing an unresolved ID', async () => {
    const rows = Array.from({ length: 101 }, (_, i) => row(String(i)));
    vi.mocked(api.listMemory).mockImplementation(async (_, limit = 100, offset = 0) => rows.slice(offset, offset + limit));
    vi.spyOn(api, 'getMemoryTree').mockResolvedValue({
      folder: { id: 'A', parentId: null, title: '甲', sortOrder: 0, isExpanded: true, createdAt: '', updatedAt: '' },
      children: [], items: ['100', 'internal-note-id'].map(itemId => ({
        id: 'fi-' + itemId, itemId, itemType: 'note', folderId: 'A', sortOrder: 0, createdAt: '',
      })),
    });
    render(<MemoryView />);
    await screen.findByText('记忆0');
    fireEvent.click(screen.getByTestId('memory-toolbar-more'));
    fireEvent.click(await screen.findByText('树状视图'));
    fireEvent.click(await screen.findByText('记忆100'));
    expect(await screen.findByText('正文100')).toBeInTheDocument();
    expect(screen.queryByText('internal-note-id')).toBeNull();
  });

  it('guards pending deletion and refreshes the current search instead of resurrecting a removed hit', async () => {
    const removing = deferred<void>();
    const oldSearch = deferred<api.MemorySearchResult[]>();
    vi.spyOn(api, 'deleteMemory').mockReturnValue(removing.promise);
    vi.mocked(api.searchMemory).mockReturnValueOnce(oldSearch.promise).mockResolvedValue([hit('乙')]);
    render(<MemoryView />);
    fireEvent.click(await screen.findByText('记忆甲'));
    await screen.findByText('正文甲');
    fireEvent.click(card('甲').getByRole('button', { name: '删除' }));
    fireEvent.click(card('甲').getByRole('button', { name: '确认删除？' }));
    expect.soft(card('甲').getByRole('button', { name: '删除' })).toBeDisabled();
    search('并发');
    vi.mocked(api.listMemory).mockResolvedValue([row('乙')]);
    await act(async () => removing.resolve());
    await act(async () => oldSearch.resolve([hit('甲'), hit('乙')]));
    expect(await screen.findByText('匹配乙')).toBeInTheDocument();
    expect(screen.queryByText('记忆甲')).toBeNull();
    expect(api.deleteMemory).toHaveBeenCalledTimes(1);
  });

  it('keeps a failed deletion retryable and returns keyboard focus after the row disappears', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'deleteMemory').mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    render(<MemoryView />);
    fireEvent.click(await screen.findByText('记忆甲'));
    const remove = await card('甲').findByRole('button', { name: '删除' });
    remove.focus();
    await user.keyboard('{Enter}{Enter}');
    expect(screen.getByText('正文甲')).toBeInTheDocument();
    expect(api.deleteMemory).toHaveBeenCalledTimes(1);
    vi.mocked(api.listMemory).mockResolvedValue([row('乙')]);
    const retry = card('甲').getByRole('button', { name: '删除' });
    retry.focus();
    await user.keyboard('{Enter}{Enter}');
    await waitFor(() => expect(screen.queryByText('记忆甲')).toBeNull());
    expect(screen.getByRole('button', { name: /记忆乙/ })).toHaveFocus();
    expect(api.deleteMemory).toHaveBeenCalledTimes(2);
  });

  it.each(['create', 'import'])('refreshes the active query after a successful %s', async mode => {
    vi.spyOn(api, 'writeMemorySmart').mockResolvedValue({
      event: 'ADD', noteId: '新', reason: '', isNew: true, confidence: 1, downgraded: false,
    });
    vi.spyOn(api, 'writeMemoryBatch').mockResolvedValue({
      added: 1, total: 1, succeeded: 1, failed: 0, updated: 0, skipped: 0, filtered: 0, results: [],
    });
    vi.mocked(api.searchMemory).mockResolvedValueOnce([]).mockResolvedValue([hit('新')]);
    render(<MemoryView />);
    await screen.findByText('记忆甲');
    search('新');
    await screen.findByText(/没有找到相关记忆/);
    if (mode === 'create') {
      fireEvent.click(screen.getByTestId('memory-toolbar-new'));
      fireEvent.change(await screen.findByPlaceholderText('记忆标题'), { target: { value: '新' } });
      fireEvent.change(screen.getByPlaceholderText('学习内容...'), { target: { value: '正文' } });
      fireEvent.click(screen.getByRole('button', { name: '保存' }));
    } else {
      fireEvent.click(screen.getByTestId('memory-toolbar-more'));
      fireEvent.click(await screen.findByText('批量导入'));
      const input = await screen.findByPlaceholderText(/每行一条/);
      fireEvent.change(input, { target: { value: '新：正文' } });
      fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
    }
    await waitFor(() => expect(api.listMemory).toHaveBeenCalledTimes(2));
    expect(api.searchMemory).toHaveBeenCalledTimes(2);
    expect(screen.getByText('匹配新')).toBeInTheDocument();
  });

  it('keeps the new root and its expanded note when an old deletion settles', async () => {
    const pending = deferred<void>();
    vi.spyOn(api, 'deleteMemory').mockReturnValue(pending.promise);
    render(<MemoryView />);
    fireEvent.click(await screen.findByText('记忆甲'));
    await screen.findByText('正文甲');
    fireEvent.click(card('甲').getByRole('button', { name: '删除' }));
    fireEvent.click(card('甲').getByRole('button', { name: '确认删除？' }));
    vi.mocked(api.getMemoryConfig).mockResolvedValue({ ...config, memoryRootFolderId: 'B' });
    vi.mocked(api.listMemory).mockResolvedValue([row('丙')]);
    await configChanged();
    fireEvent.click(await screen.findByText('记忆丙'));
    await screen.findByText('正文丙');
    await act(async () => pending.resolve());
    expect(screen.getByText('正文丙')).toBeInTheDocument();
    expect(api.listMemory).toHaveBeenCalledTimes(2);
  });

  it('uses the selected batch and leaves failed deletions in search results', async () => {
    vi.spyOn(api, 'batchDeleteMemories').mockResolvedValue({
      total: 2, failed: 1, succeeded: 1, errors: ['乙: failed'],
    });
    render(<MemoryView />);
    await screen.findByText('记忆甲');
    search('匹配');
    await screen.findByText('匹配甲');
    fireEvent.click(screen.getByTestId('memory-toolbar-more'));
    fireEvent.click(await screen.findByText('批量选择'));
    fireEvent.click(screen.getByRole('button', { name: '全选' }));
    fireEvent.click(screen.getByRole('button', { name: '批量删除 (2)' }));
    fireEvent.click(screen.getByText('记忆甲'));
    expect.soft(screen.queryByRole('button', { name: '确认删除？' })).toBeNull();
    fireEvent.click(screen.getByText('记忆甲'));
    vi.mocked(api.searchMemory).mockResolvedValue([hit('乙')]);
    vi.mocked(api.listMemory).mockResolvedValue([row('乙')]);
    fireEvent.click(screen.getByRole('button', { name: '批量删除 (2)' }));
    fireEvent.click(screen.getByRole('button', { name: '确认删除？' }));
    await waitFor(() => expect(screen.queryByText('记忆甲')).toBeNull());
    expect(await screen.findByText('匹配乙')).toBeInTheDocument();
  });

  it('keeps row actions keyboard-operable and separate from the disclosure', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'restoreArchivedMemory').mockResolvedValue(true);
    vi.mocked(api.listMemory).mockResolvedValue([{ ...row('甲'), isArchived: true }]);
    render(<MemoryView />);
    await screen.findByText('记忆甲');
    const restore = screen.getByRole('button', { name: '恢复归档' });
    restore.focus();
    await user.keyboard('{Enter}');
    expect(api.restoreArchivedMemory).toHaveBeenCalledWith('甲');
    expect(api.readMemory).not.toHaveBeenCalled();
    const button = screen.getByRole('button', { name: /记忆甲/ });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    button.focus();
    await user.keyboard(' ');
    expect(await screen.findByText('正文甲')).toBeInTheDocument();
    expect(button).toHaveAttribute('aria-expanded', 'true');
  });

  it('locates a memory beyond page one even with a search already open', async () => {
    const rows = Array.from({ length: 105 }, (_, i) => row(String(i)));
    vi.mocked(api.listMemory).mockImplementation(async (_, limit = 100, offset = 0) => rows.slice(offset, offset + limit));
    render(<MemoryView />);
    await screen.findByText('记忆0');
    search('甲');
    await screen.findByText('匹配甲');
    await act(async () => setPendingMemoryLocate('104'));
    expect(await screen.findByText('正文104')).toBeInTheDocument();
    expect(screen.getByRole('searchbox')).toHaveValue('');
    expect(screen.getByRole('button', { name: /记忆104/ })).toHaveFocus();
  });
});
