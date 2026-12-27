import { beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyTrashBin, permanentlyDeleteTrashBatch, permanentlyDeleteTrashItem, restoreTrashBatch, restoreTrashItem, showSoftDeleteUndo } from '../trashActions';
import { confirmBatchMove, moveMultipleItems, moveSingleItem, undoLastFinderOperation } from '../moveActions';
import { createFinderStore } from '../../stores/finderStore';
import { finderUndoStack } from '../../utils/finderUndoStack';
import { toVfsError } from '@/shared/result';
import type { SidebarT } from '../sidebarConstants';

const host = vi.hoisted(() => ({
  notify: vi.fn(), restoreMany: vi.fn(), restoreItem: vi.fn(), restoreShortcuts: vi.fn(), getFolder: vi.fn(), renameFolder: vi.fn(), moveItem: vi.fn(),
  permanentlyDelete: vi.fn(), emptyTrash: vi.fn(), getResourceLocation: vi.fn(),
  pruneShortcutsForTargets: vi.fn((ids: string[]) => ids.map(resourceId => ({ target: { resourceId } }))),
}));
vi.mock('@/dstu/api', () => ({ dstu: {} }));
vi.mock('@/dstu', () => ({
  dstu: { restoreMany: host.restoreMany }, trashApi: {
    restoreItem: host.restoreItem,
    permanentlyDelete: host.permanentlyDelete,
    emptyTrash: host.emptyTrash,
  },
  folderApi: { getFolder: host.getFolder, renameFolder: host.renameFolder, moveItem: host.moveItem },
  pathApi: { getResourceLocation: host.getResourceLocation },
}));
vi.mock('@/features/chat/context/vfsRefApi', () => ({ updatePathCacheV2: async () => ({ ok: true }) }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: host.notify }));
vi.mock('../../stores/desktopStore', () => ({
  useDesktopStore: { getState: () => ({
    pruneShortcutsForTargets: host.pruneShortcutsForTargets,
    restoreShortcuts: host.restoreShortcuts,
  }) },
}));

describe('finder undo entry points', () => {
  const ctx = {
    isMountedRef: { current: true }, softDeleteUndoGenRef: { current: 0 }, softDeleteUndoInFlightRef: { current: false },
    handleRefresh: vi.fn(async () => {}), t: ((key: string) => key) as SidebarT,
  };
  const trashItems = (...ids: string[]) => ids.map(id => ({
    id, name: id, path: `/${id}`, type: 'note' as const, createdAt: 0, updatedAt: 0,
  }));
  const moveStore = (...ids: string[]) => {
    const store = createFinderStore('move');
    store.setState({ selectedIds: new Set(ids) });
    return store;
  };
  const rename = (id: string, oldName: string, newName: string) =>
    finderUndoStack.push({ kind: 'rename', targetType: 'folder', id, path: null, oldName, newName });
  const undoTwice = () => Promise.all([undoLastFinderOperation(ctx), undoLastFinderOperation(ctx)]);
  beforeEach(() => {
    finderUndoStack.clear();
    vi.clearAllMocks();
    host.restoreItem.mockResolvedValue({ ok: true });
    host.restoreMany.mockReset().mockImplementation(async (paths: string[]) => ({ ok: true, value: paths.length }));
    host.permanentlyDelete.mockResolvedValue({ ok: true });
    host.emptyTrash.mockResolvedValue({ ok: true, value: 1 });
    host.getResourceLocation.mockReset().mockResolvedValue({ folderId: 'C' });
    host.getFolder.mockResolvedValue({ ok: true, value: { title: 'C' } });
    host.renameFolder.mockResolvedValue({ ok: true });
    host.moveItem.mockResolvedValue({ ok: true });
  });

  it('returns mixed smart folder results to their own directories, skipping unchanged and failed items', async () => {
    const dirs: Record<string, string | null> = { a: 'A', b: 'B', c: 'C', d: null, e: 'E' };
    host.getResourceLocation.mockImplementation(async (id: string) => {
      if (id === 'e') throw new Error('location unavailable');
      return { folderId: dirs[id] };
    });
    host.moveItem.mockImplementation(async (_, id: string, folder?: string) => {
      dirs[id] = folder ?? null;
      return { ok: true };
    });
    const finderStore = moveStore(...Object.keys(dirs));
    const setSelectedIds = vi.fn(finderStore.getState().setSelectedIds);
    finderStore.setState({ setSelectedIds });
    await confirmBatchMove({
      ...ctx, items: trashItems(...Object.keys(dirs)), selectedIds: finderStore.getState().selectedIds,
      moveTargetIds: null, setIsBatchProcessing: vi.fn(), finderStore,
      canRecordMoveUndo: true, moveUndoSourceFolderId: undefined,
    }, 'C');
    expect(dirs).toEqual({ a: 'C', b: 'C', c: 'C', d: 'C', e: 'E' });
    expect(setSelectedIds).toHaveBeenCalledWith(new Set(['e']));
    expect(host.moveItem).toHaveBeenCalledWith('note', 'a', 'C', { skipCacheRefresh: true, expectedFolderId: 'A' });
    await undoLastFinderOperation(ctx);
    expect(dirs).toEqual({ a: 'A', b: 'B', c: 'C', d: null, e: 'E' });
    expect(host.moveItem).toHaveBeenCalledTimes(6);
  });

  it('moves uploaded images by their file records and undoes a drag from the canonical folder', async () => {
    const items = [{ ...trashItems('file_photo')[0], type: 'image' as const, metadata: { isMounted: true } }];
    host.getResourceLocation.mockResolvedValueOnce({ folderId: 'A' });
    await moveSingleItem({ ...ctx, items, canRecordMoveUndo: true, moveUndoSourceFolderId: 'mount' }, 'file_photo', 'C');
    expect(host.moveItem).toHaveBeenCalledWith('file', 'file_photo', 'C', expect.objectContaining({ expectedFolderId: 'A' }));
    await undoLastFinderOperation(ctx);
    expect(host.moveItem).toHaveBeenLastCalledWith('file', 'file_photo', 'A', expect.objectContaining({ expectedFolderId: 'C' }));
  });

  it.each(['drag', 'dialog'])('leaves a later selection alone after a partial %s move', async via => {
    const finderStore = moveStore('a', 'b');
    const { selectedIds, select } = finderStore.getState();
    const move = {
      ...ctx, items: trashItems('a', 'b', 'c'), canRecordMoveUndo: true, moveUndoSourceFolderId: 'A',
      finderStore, selectedIds, moveTargetIds: null, setIsBatchProcessing: vi.fn(),
    };
    host.moveItem.mockRejectedValueOnce(new Error('busy'));
    const pending = via === 'drag' ? moveMultipleItems(move, [...selectedIds], 'C') : confirmBatchMove(move, 'C');
    select('c', 'single');
    if (via === 'dialog') {
      select('a', 'single');
      select('b', 'toggle');
    }
    await pending;
    expect(finderStore.getState().selectedIds).toEqual(via === 'drag' ? new Set(['c']) : selectedIds);
    expect(host.notify).toHaveBeenCalledWith('warning', 'finder.batch.movePartial');
    expect(finderUndoStack.pop()).toMatchObject({ entries: [{ id: 'b' }] });
    expect(ctx.handleRefresh).toHaveBeenCalledOnce();
  });

  it('keeps the selection and previous undo entry when every dragged item fails', async () => {
    rename('f', 'A', 'B');
    const finderStore = moveStore('a', 'b');
    host.moveItem.mockRejectedValueOnce(new Error('busy')).mockRejectedValueOnce(new Error('busy'));
    await moveMultipleItems({
      ...ctx, items: trashItems('a', 'b'), canRecordMoveUndo: true, moveUndoSourceFolderId: 'A', finderStore,
    }, ['a', 'b'], 'C');
    expect(finderStore.getState().selectedIds).toEqual(new Set(['a', 'b']));
    expect(host.notify).toHaveBeenCalledExactlyOnceWith('error', expect.any(String));
    expect(finderUndoStack.pop()).toMatchObject({ kind: 'rename', id: 'f' });
  });

  it('records the actual parent of each resource dragged to the root', async () => {
    host.getResourceLocation.mockImplementation(async (id: string) => ({ folderId: id === 'a' ? 'A' : 'B' }));
    const finderStore = moveStore('a', 'b');
    const items = trashItems('a', 'b');
    const pending = moveMultipleItems({
      ...ctx, items, canRecordMoveUndo: true, moveUndoSourceFolderId: undefined, finderStore,
    }, ['a', 'b'], null);
    finderStore.getState().setItems(items);
    await pending;
    expect(finderStore.getState().selectedIds.size).toBe(0);
    expect(finderUndoStack.pop()).toMatchObject({
      kind: 'move', toFolderId: null,
      entries: [{ id: 'a', fromFolderId: 'A' }, { id: 'b', fromFolderId: 'B' }],
    });
  });

  it.each(['keyboard', 'notification'])('consumes each deletion only once when %s goes first', async (first) => {
    showSoftDeleteUndo(ctx, [{ id: 'a', type: 'note', name: 'A' }]);
    const viaToast = host.notify.mock.calls[0]![3].action.onClick;
    const viaKey = () => undoLastFinderOperation(ctx);
    await Promise.all(first === 'keyboard' ? [viaKey(), viaToast()] : [viaToast(), viaKey()]);
    expect(host.restoreItem).toHaveBeenCalledTimes(1);
    expect(host.restoreShortcuts).toHaveBeenCalledTimes(1);
    expect(finderUndoStack.size()).toBe(0);
  });

  it('retries only the failed part of a batch and restores the corresponding shortcuts', async () => {
    host.restoreItem.mockRejectedValueOnce(new Error('busy'));
    showSoftDeleteUndo(ctx, ['a', 'b'].map(id => ({ id, type: 'note', name: id })));
    await undoLastFinderOperation(ctx);
    expect(host.restoreShortcuts).toHaveBeenCalledWith([{ target: { resourceId: 'b' } }]);
    await undoLastFinderOperation(ctx);
    expect(host.restoreItem.mock.calls.map(([id]) => id)).toEqual(['a', 'b', 'a']);
    expect(host.restoreShortcuts).toHaveBeenLastCalledWith([{ target: { resourceId: 'a' } }]);
  });

  it('does not restore a tracked item twice when another window uses direct restore after the keyboard', async () => {
    showSoftDeleteUndo(ctx, trashItems('a'));
    await Promise.all([undoLastFinderOperation(ctx), restoreTrashItem(ctx, 'a', 'note')]);
    expect(host.restoreItem).toHaveBeenCalledTimes(1);
    expect(host.restoreShortcuts).toHaveBeenCalledTimes(1);
  });

  it('leaves a partially failed deletion below a newer operation and lets its original notification retry', async () => {
    host.restoreItem.mockRejectedValueOnce(new Error('busy'));
    showSoftDeleteUndo(ctx, trashItems('a', 'b'));
    const viaToast = host.notify.mock.calls[0]![3].action.onClick;
    const restoring = undoLastFinderOperation(ctx);
    rename('f', 'B', 'C');
    await restoring;
    await undoLastFinderOperation(ctx);
    expect(host.renameFolder).toHaveBeenCalledWith('f', 'B', 'C');
    await viaToast();
    expect(host.restoreItem.mock.calls.map(([id]) => id)).toEqual(['a', 'b', 'a']);
    expect(finderUndoStack.size()).toBe(0);
  });

  it.each([true, false])('finishes the whole permanent deletion batch before undo, last removal succeeds = %s', async (ok) => {
    const items = trashItems('a', 'b');
    showSoftDeleteUndo(ctx, items);
    host.permanentlyDelete.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok });
    const removing = permanentlyDeleteTrashBatch({ ...ctx, items, clearSelection: vi.fn() }, new Set(['a', 'b']));
    await Promise.all([removing, undoLastFinderOperation(ctx)]);
    expect(host.permanentlyDelete).toHaveBeenCalledTimes(2);
    expect(host.restoreItem.mock.calls).toEqual(ok ? [] : [['b', 'note']]);
    if (!ok) {
      expect(host.permanentlyDelete.mock.invocationCallOrder[1]).toBeLessThan(host.restoreItem.mock.invocationCallOrder[0]!);
    }
  });

  it('excludes restored items and later deletions from a queued clear, even with a stale trash list', async () => {
    const items = trashItems('a', 'b');
    rename('a', 'B', 'C');
    showSoftDeleteUndo(ctx, items);
    let finishClear!: () => void;
    let beganClear!: () => void;
    const started = new Promise<void>(resolve => { beganClear = resolve; });
    host.emptyTrash.mockImplementationOnce(() => new Promise(resolve => {
      beganClear();
      finishClear = () => resolve({ ok: true, value: 1 });
    }));
    const restoring = restoreTrashItem(ctx, 'a', 'note');
    const clearing = emptyTrashBin({ ...ctx, isTrashView: true, items });
    await started;
    showSoftDeleteUndo(ctx, trashItems('c'));
    finishClear();
    await Promise.all([restoring, clearing]);
    expect(host.pruneShortcutsForTargets).toHaveBeenLastCalledWith(['b']);
    await undoTwice();
    expect(host.restoreItem.mock.calls.map(([id]) => id)).toEqual(['a', 'c']);
    expect(host.renameFolder).toHaveBeenCalledWith('a', 'B', 'C');
    expect(finderUndoStack.size()).toBe(0);
  });

  it('restores a subtree as a single transaction and consumes its shortcuts only on success', async () => {
    const [leaf, parent] = trashItems('note_child', 'fld_parent');
    const items = [leaf, { ...parent, type: 'folder' as const }];
    showSoftDeleteUndo(ctx, items);
    const readTrash = vi.fn();
    host.restoreMany.mockResolvedValueOnce({ ok: false, error: toVfsError('conflict') });
    await restoreTrashBatch(ctx, items, readTrash);
    expect(host.restoreMany).toHaveBeenCalledWith(['/_trash/note_child', '/_trash/fld_parent']);
    expect(host.restoreItem).not.toHaveBeenCalled();
    expect(host.restoreShortcuts).not.toHaveBeenCalled();
    expect(finderUndoStack.pendingDeletions()).toEqual(new Set(['note_child', 'fld_parent']));
    expect(host.notify.mock.calls.at(-1)?.[0]).toBe('error');
    await restoreTrashBatch(ctx, items, readTrash);
    expect(host.restoreShortcuts).toHaveBeenCalledOnce();
    expect(finderUndoStack.size()).toBe(0);
    expect(readTrash).not.toHaveBeenCalled();
    expect(ctx.handleRefresh).toHaveBeenCalledTimes(2);
  });

  it('keeps only the failed chunk pending when a folder also restores later rows', async () => {
    const items = [
      ...trashItems(...Array.from({ length: 101 }, (_, index) => 'note_' + index)),
      { ...trashItems('fld_root')[0], type: 'folder' as const },
    ];
    showSoftDeleteUndo(ctx, items);
    host.restoreMany.mockResolvedValueOnce({ ok: true, value: 100 })
      .mockResolvedValueOnce({ ok: false, error: toVfsError('permission denied') });
    const readTrash = vi.fn().mockResolvedValue({ ok: true, value: trashItems('note_100') });
    await restoreTrashBatch(ctx, items, readTrash);
    expect(readTrash).toHaveBeenCalledOnce();
    expect(host.restoreMany.mock.calls[0]?.[0]).toHaveLength(100);
    expect(host.restoreMany.mock.calls[0]?.[0]).toContain('/_trash/fld_root');
    expect(host.restoreMany).toHaveBeenLastCalledWith(['/_trash/note_100']);
    expect(finderUndoStack.pendingDeletions()).toEqual(new Set(['note_100']));
    expect(host.notify.mock.calls.at(-1)?.slice(0, 2)).toEqual(['warning', 'finder.trash.restorePartial']);
    expect(ctx.handleRefresh).toHaveBeenCalledOnce();
  });

  it('skips a row already restored by the preceding queued action', async () => {
    const items = trashItems('note_a', 'note_b');
    showSoftDeleteUndo(ctx, items);
    await Promise.all([restoreTrashItem(ctx, 'note_a', 'note'), restoreTrashBatch(ctx, items, vi.fn())]);
    expect(host.restoreMany).toHaveBeenCalledWith(['/_trash/note_b']);
    expect(finderUndoStack.pendingDeletions().size).toBe(0);
  });

  it('consumes only the directly restored part of a batch and leaves older operations reachable', async () => {
    finderUndoStack.push({ kind: 'rename', targetType: 'folder', id: 'f', path: null, oldName: 'B', newName: 'C' });
    showSoftDeleteUndo(ctx, ['a', 'b'].map(id => ({ id, type: 'note', name: id })));
    const viaToast = host.notify.mock.calls[0]![3].action.onClick;
    await restoreTrashItem(ctx, 'a', 'note');
    expect(host.restoreShortcuts).toHaveBeenCalledWith([{ target: { resourceId: 'a' } }]);
    await viaToast();
    expect(host.restoreShortcuts).toHaveBeenLastCalledWith([{ target: { resourceId: 'b' } }]);
    await undoLastFinderOperation(ctx);
    expect(host.restoreItem.mock.calls.map(([id]) => id)).toEqual(['a', 'b']);
    expect(host.renameFolder).toHaveBeenCalledWith('f', 'B', 'C');
    expect(finderUndoStack.size()).toBe(0);
  });

  it('discards permanently deleted targets without restoring their shortcuts', async () => {
    finderUndoStack.push({ kind: 'rename', targetType: 'resource', id: 'a', path: null, oldName: 'A', newName: 'B' });
    finderUndoStack.push({ kind: 'move', entries: [{ id: 'b', isFolder: false, itemType: 'note', fromFolderId: null }], toFolderId: 'folder' });
    showSoftDeleteUndo(ctx, ['a', 'b'].map(id => ({ id, type: 'note', name: id })));
    const viaToast = host.notify.mock.calls[0]![3].action.onClick;
    await permanentlyDeleteTrashItem(ctx, 'a', 'note');
    expect(finderUndoStack.size()).toBe(2);
    await emptyTrashBin({ ...ctx, isTrashView: true, items: [] });
    await viaToast();
    expect(finderUndoStack.size()).toBe(0);
    expect(host.restoreItem).not.toHaveBeenCalled();
    expect(host.restoreShortcuts).not.toHaveBeenCalled();
  });

  it('keeps a later operation in a different window out of a queued undo', async () => {
    const titles: Record<string, string> = { a: 'C', b: 'Y' };
    let release!: () => void;
    const writing = new Promise<void>(resolve => { release = resolve; });
    host.getFolder.mockImplementation(async (id: string) => ({ ok: true, value: { title: titles[id] } }));
    host.renameFolder.mockImplementation(async (id: string, name: string) => {
      await writing;
      titles[id] = name;
      return { ok: true };
    });
    rename('a', 'A', 'B');
    rename('a', 'B', 'C');
    const pending = Promise.all([undoLastFinderOperation(ctx), undoLastFinderOperation(ctx)]);
    rename('b', 'X', 'Y');
    release();
    await pending;
    expect(titles).toEqual({ a: 'A', b: 'Y' });
    await undoLastFinderOperation(ctx);
    expect(titles.b).toBe('X');
  });

  it('does not put a permanently removed target back after a failed restore', async () => {
    finderUndoStack.push({ kind: 'rename', targetType: 'folder', id: 'f', path: null, oldName: 'B', newName: 'C' });
    showSoftDeleteUndo(ctx, [{ id: 'x', type: 'note', name: 'X' }]);
    let fail!: (error: Error) => void;
    host.restoreItem.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    const restoring = undoLastFinderOperation(ctx);
    const removing = permanentlyDeleteTrashItem(ctx, 'x', 'note');
    fail(new Error('restore failed'));
    await Promise.all([restoring, removing]);
    await undoLastFinderOperation(ctx);
    expect(host.restoreItem).toHaveBeenCalledTimes(1);
    expect(host.renameFolder).toHaveBeenCalledWith('f', 'B', 'C');
  });

  it('skips an undo reserved while a permanent removal was pending', async () => {
    showSoftDeleteUndo(ctx, [{ id: 'x', type: 'note', name: 'X' }]);
    await Promise.all([permanentlyDeleteTrashItem(ctx, 'x', 'note'), undoLastFinderOperation(ctx)]);
    expect(host.restoreItem).not.toHaveBeenCalled();
  });

  it('serializes two undos of consecutive renames, checking each name after the previous write', async () => {
    let title = 'C';
    host.getFolder.mockImplementation(async () => ({ ok: true, value: { title } }));
    host.renameFolder.mockImplementation(async (_, name) => {
      await Promise.resolve();
      title = name;
      return { ok: true };
    });
    for (const [oldName, newName] of [['A', 'B'], ['B', 'C']]) {
      finderUndoStack.push({ kind: 'rename', targetType: 'folder', id: 'f', path: null, oldName, newName });
    }
    await Promise.all([undoLastFinderOperation(ctx), undoLastFinderOperation(ctx)]);
    expect(host.renameFolder.mock.calls).toEqual([['f', 'B', 'C'], ['f', 'A', 'B']]);
    expect(title).toBe('A');
    expect(finderUndoStack.size()).toBe(0);
  });

  it('keeps both renames retryable when the first of two queued undos fails', async () => {
    rename('f', 'A', 'B');
    rename('f', 'B', 'C');
    host.getFolder.mockResolvedValueOnce({ ok: false, error: { toUserMessage: () => 'busy' } });
    await undoTwice();
    expect(finderUndoStack.size()).toBe(2);
    host.getFolder.mockResolvedValueOnce({ ok: true, value: { title: 'C' } })
      .mockResolvedValueOnce({ ok: true, value: { title: 'B' } });
    await undoTwice();
    expect(host.renameFolder.mock.calls).toEqual([['f', 'B', 'C'], ['f', 'A', 'B']]);
    expect(finderUndoStack.size()).toBe(0);
  });

  it('retains the original order of two failed undos', async () => {
    rename('a', 'A', 'C');
    rename('b', 'B', 'C');
    const busy = { ok: false, error: { toUserMessage: () => 'busy' } };
    host.getFolder.mockResolvedValueOnce(busy).mockResolvedValueOnce(busy);
    await undoTwice();
    await undoTwice();
    expect(host.renameFolder.mock.calls).toEqual([['b', 'B', 'C'], ['a', 'A', 'C']]);
  });

  it('defers only the affected part of an older move during a partial failure', async () => {
    const dirs: Record<string, string> = { x: 'C', y: 'C' };
    host.getResourceLocation.mockImplementation(async (id: string) => ({ folderId: dirs[id] }));
    host.moveItem.mockResolvedValueOnce({ ok: false }).mockImplementation(async (_, id: string, folder: string) => {
      dirs[id] = folder;
      return { ok: true };
    });
    for (const [fromFolderId, toFolderId] of [['A', 'B'], ['B', 'C']]) {
      finderUndoStack.push({
        kind: 'move', toFolderId,
        entries: ['x', 'y'].map(id => ({ id, isFolder: false, itemType: 'note', fromFolderId })),
      });
    }
    await undoTwice();
    expect(dirs).toEqual({ x: 'C', y: 'A' });
    await undoTwice();
    expect(dirs).toEqual({ x: 'A', y: 'A' });
    expect(finderUndoStack.size()).toBe(0);
  });

  it('leaves a newer folder name and resource location untouched', async () => {
    finderUndoStack.push({ kind: 'rename', targetType: 'folder', id: 'f', path: null, oldName: 'A', newName: 'B' });
    await undoLastFinderOperation(ctx);
    finderUndoStack.push({ kind: 'move', entries: [{ id: 'n', isFolder: false, itemType: 'note', fromFolderId: 'A' }], toFolderId: 'B' });
    await undoLastFinderOperation(ctx);
    expect(host.renameFolder).not.toHaveBeenCalled();
    expect(host.moveItem).not.toHaveBeenCalled();
    expect(host.notify).toHaveBeenCalledWith('warning', 'finder.undoConflict');
  });
});
