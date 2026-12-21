import { beforeEach, describe, expect, it, vi } from 'vitest';
import { finderUndoStack } from '../../utils/finderUndoStack';
import type { SidebarT, SoftDeleteTarget } from '../sidebarConstants';
import { deleteFolderToTrash, executeBatchSoftDelete, showSoftDeleteUndo } from '../trashActions';

const api = vi.hoisted(() => ({
  notify: vi.fn(), deleteFolder: vi.fn(), deleteMany: vi.fn(), restoreItem: vi.fn(),
  pruneShortcutsForTargets: vi.fn(() => []),
}));
vi.mock('@/dstu', () => ({
  dstu: { deleteMany: api.deleteMany },
  trashApi: { restoreItem: api.restoreItem },
  folderApi: { deleteFolder: api.deleteFolder },
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: api.notify }));
vi.mock('../../stores/desktopStore', () => ({ useDesktopStore: { getState: () => api } }));

function context() {
  const ctx = {
    isMountedRef: { current: true }, softDeleteUndoGenRef: { current: 0 },
    softDeleteUndoInFlightRef: { current: false }, t: ((key: string) => key) as SidebarT,
    handleRefresh: vi.fn(async () => {}), canDeleteInCurrentView: true,
    clearSelection: vi.fn(), setSelectedIds: vi.fn(), setIsBatchProcessing: vi.fn(),
    items: [
      { id: 'fld_a', type: 'folder' as const, name: '资料', path: '/fld_a', createdAt: 0, updatedAt: 0 },
      { id: 'file_b', type: 'file' as const, name: '资料', path: '/file_b', createdAt: 0, updatedAt: 0 },
    ],
  };
  return { ...ctx, showSoftDeleteUndoToast: (targets: SoftDeleteTarget[]) => showSoftDeleteUndo(ctx, targets) };
}

describe('trash actions across library views', () => {
  beforeEach(() => {
    finderUndoStack.clear();
    vi.clearAllMocks();
    api.deleteFolder.mockResolvedValue({ ok: true });
    api.deleteMany.mockResolvedValue({ ok: false, error: { toUserMessage: () => 'busy' } });
    api.restoreItem.mockResolvedValue({ ok: true });
  });

  it.each(['folder', 'batch'])('keeps confirmed %s deletions undoable after the initiating view closes', async mode => {
    const ctx = context();
    const pending = mode === 'folder'
      ? deleteFolderToTrash(ctx, 'fld_a')
      : executeBatchSoftDelete(ctx, new Set(['fld_a', 'file_b']));
    ctx.isMountedRef.current = false;
    await pending;
    expect(finderUndoStack.pendingDeletions()).toEqual(new Set(['fld_a']));
    expect(api.pruneShortcutsForTargets).toHaveBeenCalledWith(['fld_a']);
    expect(ctx.clearSelection).not.toHaveBeenCalled();
    expect(ctx.setSelectedIds).not.toHaveBeenCalled();
    const receipt = api.notify.mock.calls.find(([, , , options]) => options?.action);
    await receipt![3].action.onClick();
    expect(api.restoreItem).toHaveBeenCalledWith('fld_a', 'folder');
    expect(ctx.handleRefresh).not.toHaveBeenCalled();
    expect(finderUndoStack.size()).toBe(0);
  });

  it('keeps a selection larger than the host limit recoverable when only the last batch fails', async () => {
    const ctx = context();
    ctx.items = Array.from({ length: 101 }, (_, i) => ({ ...ctx.items[1], id: 'file_' + i, path: '/file_' + i }));
    api.deleteMany.mockResolvedValueOnce({ ok: true, value: 100 });
    await executeBatchSoftDelete(ctx, new Set(ctx.items.map(item => item.id)));
    expect(api.deleteMany.mock.calls[0]?.[0]).toHaveLength(100);
    expect(api.deleteMany).toHaveBeenLastCalledWith(['/file_100']);
    expect(finderUndoStack.pendingDeletions().size).toBe(100);
    expect(ctx.setSelectedIds).toHaveBeenCalledWith(new Set(['file_100']));
  });

  it('reports partial success and keeps just the failed id selected for retry', async () => {
    const ctx = context();
    await executeBatchSoftDelete(ctx, new Set(['fld_a', 'file_b']));
    expect(finderUndoStack.pendingDeletions()).toEqual(new Set(['fld_a']));
    expect(ctx.setSelectedIds).toHaveBeenCalledWith(new Set(['file_b']));
    expect(api.notify).toHaveBeenCalledWith('warning', 'finder.batch.deletePartial finder.batch.failedItemsSelected');
    expect(ctx.setIsBatchProcessing).toHaveBeenLastCalledWith(false);
  });
});
