import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { IndexStatusView } from '../IndexStatusView';

const { status, reindex } = vi.hoisted(() => ({ status: vi.fn(), reindex: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({
  convertFileSrc: (path: string) => path,
  invoke: (command: string, params: unknown) => {
    if (command === 'vfs_get_all_index_status') return status(params);
    if (command === 'vfs_reindex_resource') return reindex(params);
    if (command === 'vfs_list_dimensions') return Promise.resolve([]);
    throw new Error(command);
  },
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('../../components/EmbeddingReadinessBanner', () => ({ EmbeddingReadinessBanner: () => null }));
vi.mock('../../embeddingReadiness', () => ({ useEmbeddingReadiness: () => null }));
vi.mock('../IndexDiagnosticPanel', () => ({ default: () => null }));

function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function page(name: string, resourceType = 'file', count = 1) {
  return {
    totalResources: 500, indexedCount: 490, pendingCount: 10, failedCount: 0, staleCount: 0,
    indexingCount: 0, disabledCount: 0, mmTotalResources: 0, mmFailedCount: 0,
    resources: Array.from({ length: count }, (_, i) => ({
      resourceId: name + i, name: i ? name + i : name, resourceType,
      textIndexState: i ? 'indexed' : 'pending', textChunkCount: 0,
    })),
  };
}

beforeEach(() => {
  status.mockReset();
  reindex.mockReset();
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

async function startPage() {
  const old = pending<ReturnType<typeof page>>();
  status.mockResolvedValueOnce(page('文件首页', 'file', 200)).mockReturnValueOnce(old.promise);
  render(<IndexStatusView />);
  fireEvent.click(await screen.findByText('加载更多'));
  expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 200, resourceType: null }));
  return old;
}

it('does not append previous file results to a filtered list of notes', async () => {
  const old = await startPage();
  status.mockResolvedValueOnce(page('当前笔记', 'note'));
  fireEvent.click(screen.getByRole('button', { name: '笔记' }));
  await screen.findByText('当前笔记');
  await act(async () => old.resolve(page('过期文件')));
  expect(screen.queryByText('过期文件')).toBeNull();
  expect(screen.getByText('当前笔记')).toBeInTheDocument();
});

it('lets a new filter paginate independently of the previous page', async () => {
  const old = await startPage();
  const current = pending<ReturnType<typeof page>>();
  status.mockResolvedValueOnce(page('笔记首页', 'note', 200)).mockReturnValueOnce(current.promise);
  fireEvent.click(screen.getByRole('button', { name: '笔记' }));
  await screen.findByText('笔记首页');
  fireEvent.click(screen.getByText('加载更多'));
  expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 200, resourceType: 'note' }));
  await act(async () => old.resolve(page('过期文件')));
  expect(screen.queryByText('过期文件')).toBeNull();
  expect(screen.getByText('加载中…')).toBeDisabled();
  await act(async () => current.resolve(page('笔记续页', 'note')));
  expect(screen.getByText('笔记续页')).toBeInTheDocument();
  expect(screen.queryByText('加载更多')).toBeNull();
});

it('removes old rows and their offset while a new filter is pending and ignores stale failures', async () => {
  const old = await startPage();
  const current = pending<ReturnType<typeof page>>();
  status.mockReturnValueOnce(current.promise);
  fireEvent.click(screen.getByRole('button', { name: '笔记' }));
  await act(async () => old.reject(new Error('旧页出错')));
  expect(showGlobalNotification).not.toHaveBeenCalled();
  expect(screen.queryByText('文件首页')).toBeNull();
  expect(screen.queryByText('加载更多')).toBeNull();
  await act(async () => current.resolve(page('新笔记', 'note')));
  expect(screen.getByText('新笔记')).toBeInTheDocument();
});

it('invalidates pages on a same-filter refresh and allows retry of a current page failure', async () => {
  const old = await startPage();
  status.mockResolvedValueOnce(page('刷新首页', 'file', 200))
    .mockRejectedValueOnce(new Error('续页失败')).mockResolvedValueOnce(page('刷新续页'));
  fireEvent(window, new Event('online'));
  await screen.findByText('刷新首页');
  await act(async () => old.resolve(page('过期文件')));
  expect(screen.queryByText('过期文件')).toBeNull();
  await act(async () => { fireEvent.click(screen.getByText('加载更多')); });
  expect(showGlobalNotification).toHaveBeenCalledWith('error', expect.any(String), '续页失败');
  fireEvent.click(screen.getByText('加载更多'));
  expect(await screen.findByText('刷新续页')).toBeInTheDocument();
});

it('refreshes the visible filter when an earlier resource finishes reindexing', async () => {
  const job = pending<number>();
  reindex.mockReturnValueOnce(job.promise);
  status.mockImplementation(({ resourceType }) => Promise.resolve(
    resourceType === 'note' ? page('当前笔记', 'note') : page('旧文件'),
  ));
  render(<IndexStatusView />);
  fireEvent.click(await screen.findByRole('button', { name: '重新索引' }));
  fireEvent.click(screen.getByRole('button', { name: '笔记' }));
  await screen.findByText('当前笔记');
  await act(async () => job.resolve(3));
  expect(status).toHaveBeenCalledTimes(3);
  expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ resourceType: 'note', offset: 0 }));
  expect(screen.queryByText('旧文件')).toBeNull();
});

it('cannot reuse the previous offset if a refresh starts before the button is disabled', async () => {
  const first = pending<ReturnType<typeof page>>();
  const late = pending<ReturnType<typeof page>>();
  status.mockResolvedValueOnce(page('原首页', 'file', 200))
    .mockReturnValueOnce(first.promise).mockReturnValueOnce(late.promise);
  render(<IndexStatusView />);
  const more = await screen.findByText('加载更多');
  act(() => {
    window.dispatchEvent(new Event('online'));
    more.click();
  });
  await act(async () => first.resolve(page('刷新后')));
  await act(async () => late.resolve(page('失效偏移')));
  expect(screen.queryByText('失效偏移')).toBeNull();
  expect(screen.getByText('刷新后')).toBeInTheDocument();
  expect(status).toHaveBeenCalledTimes(2);
});

it('advances by the number of records read when refreshed resources overlap adjacent pages', async () => {
  const first = page('文件甲', 'file', 200);
  const second = page('文件乙', 'file', 200);
  second.resources[1] = first.resources[0];
  status.mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockResolvedValueOnce(page('文件丙'));
  render(<IndexStatusView />);
  fireEvent.click(await screen.findByText('加载更多'));
  await screen.findByText('文件乙');
  expect(screen.getAllByText('文件甲')).toHaveLength(1);
  fireEvent.click(screen.getByText('加载更多'));
  await screen.findByText('文件丙');
  expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 400 }));
});
