import type React from 'react';
import { dstu, folderApi, trashApi, type DstuNode } from '@/dstu';
import { VfsErrorCode, reportError } from '@/shared/result';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { pLimit } from '@/utils/concurrency';
import { finderUndoStack, runFinderUndo, type FinderSoftDeleteUndoOp } from '../utils/finderUndoStack';
import { useDesktopStore } from '../stores/desktopStore';
import type { QueryItemsForPathResult } from '../stores/finderStore';
import type { ResourceListItem } from '../types';
import type { DeleteConfirmTarget, SidebarT, SoftDeleteTarget } from './sidebarConstants';

type IsMountedRef = React.MutableRefObject<boolean>;

// dstu_delete_many and dstu_restore_many both enforce this transaction limit.
const TRASH_BATCH_SIZE = 100;

export interface SoftDeleteUndoContext {
  softDeleteUndoGenRef: React.MutableRefObject<number>;
  t: SidebarT;
  softDeleteUndoInFlightRef: React.MutableRefObject<boolean>;
  isMountedRef: IsMountedRef;
  handleRefresh: () => Promise<void>;
}

// ★ LH-UNDO：软删成功 toast + Undo → trashApi.restoreItem
export function showSoftDeleteUndo(
  { softDeleteUndoGenRef, t, softDeleteUndoInFlightRef, isMountedRef, handleRefresh }: SoftDeleteUndoContext,
  targets: SoftDeleteTarget[],
  opts?: { refCount?: number },
): void {
  if (targets.length === 0) return;
  softDeleteUndoGenRef.current += 1;
  const op: FinderSoftDeleteUndoOp = {
    kind: 'soft-delete',
    targets: targets.map(({ id, type, name }) => ({ id, type, name })),
    shortcuts: useDesktopStore.getState().pruneShortcutsForTargets(targets.map((target) => target.id)),
  };
  finderUndoStack.push(op);

  const message = opts?.refCount && opts.refCount > 0
    ? t('finder.movedToTrashWithRefs', { count: opts.refCount })
    : targets.length === 1
      ? t('finder.movedToTrash')
      : t('finder.batchMovedToTrash', { count: targets.length });

  showGlobalNotification('success', message, undefined, {
    action: {
      label: t('finder.undo'),
      onClick: () => finderUndoStack.undo(async () => {
        if (softDeleteUndoInFlightRef.current) return;
        softDeleteUndoInFlightRef.current = true;
        try {
          await restoreFinderDeletion(op, t);
          if (isMountedRef.current) await handleRefresh();
        } finally {
          softDeleteUndoInFlightRef.current = false;
        }
      }, op),
    },
  });
}

// 仅移除成功目标，失败项留在原位置，保留通知与快捷键共用的记录。
export async function restoreFinderDeletion(op: FinderSoftDeleteUndoOp, t: SidebarT) {
  const limit = pLimit(3);
  const { targets } = op;
  const results = await Promise.allSettled(targets.map((target) =>
    limit(() => trashApi.restoreItem(target.id, target.type))
  ));
  const restored = targets.filter((_, i) => {
    const result = results[i];
    return result.status === 'fulfilled' && result.value.ok;
  }).map(({ id }) => id);
  finishRestore(restored);
  if (restored.length === targets.length) {
    showGlobalNotification('success', t('finder.restored'));
  } else if (restored.length > 0) {
    showGlobalNotification('warning', t('finder.undoRestorePartial', { count: targets.length - restored.length }));
  } else {
    const first = results[0];
    showGlobalNotification('error', first?.status === 'fulfilled' && !first.value.ok
      ? first.value.error.toUserMessage() : t('finder.undoFailed'));
  }
}

export interface DeleteToTrashContext {
  canDeleteInCurrentView: boolean;
  items: DstuNode[];
  isMountedRef: IsMountedRef;
  showSoftDeleteUndoToast: (targets: SoftDeleteTarget[], opts?: { refCount?: number }) => void;
  handleRefresh: () => Promise<void>;
}

// 右键菜单 - 删除文件夹（软删除到回收站，无需确认 + Undo）
export async function deleteFolderToTrash(
  { canDeleteInCurrentView, items, isMountedRef, showSoftDeleteUndoToast, handleRefresh }: DeleteToTrashContext,
  folderId: string,
): Promise<void> {
  if (!canDeleteInCurrentView) return;
  const folder = items.find((i) => i.id === folderId);
  const result = await folderApi.deleteFolder(folderId);

  if (result.ok) {
    showSoftDeleteUndoToast([{
      id: folderId,
      type: 'folder',
      name: folder?.name || folderId,
    }]);
    if (isMountedRef.current) handleRefresh();
  } else {
    reportError(result.error, 'delete folder');
    showGlobalNotification('error', result.error.toUserMessage());
  }
}

// 右键菜单 - 删除资源（软删除，无确认；有引用时仅警告文案 + Undo）
export async function deleteResourceToTrash(
  { canDeleteInCurrentView, items, t, isMountedRef, showSoftDeleteUndoToast, handleRefresh }: DeleteToTrashContext & { t: SidebarT },
  resource: ResourceListItem,
): Promise<void> {
  if (!canDeleteInCurrentView) return;

  const { getResourceRefCountV2 } = await import('@/features/chat/context/vfsRefApi');
  const refCountResult = await getResourceRefCountV2(resource.id);
  const refCount = refCountResult.ok ? refCountResult.value : 0;

  let deletePath = resource.path;
  if (!deletePath) {
    const item = items.find(i => i.id === resource.id);
    deletePath = item?.path;
  }
  if (!deletePath) {
    deletePath = `/${resource.id}`;
  }
  if (!deletePath) {
    showGlobalNotification('error', t('contextMenu.deleteError'));
    return;
  }

  const deleteResult = await dstu.delete(deletePath);

  if (deleteResult.ok) {
    showSoftDeleteUndoToast(
      [{ id: resource.id, type: resource.type, name: resource.title }],
      { refCount }
    );
    if (isMountedRef.current) handleRefresh();
  } else {
    reportError(deleteResult.error, 'delete resource');
    showGlobalNotification('error', deleteResult.error.toUserMessage());
  }
}

export interface BatchSoftDeleteContext {
  setIsBatchProcessing: React.Dispatch<React.SetStateAction<boolean>>;
  items: DstuNode[];
  t: SidebarT;
  isMountedRef: IsMountedRef;
  showSoftDeleteUndoToast: (targets: SoftDeleteTarget[], opts?: { refCount?: number }) => void;
  clearSelection: () => void;
  setSelectedIds: (ids: Set<string>) => void;
  handleRefresh: () => Promise<void>;
}

// ★ 执行批量软删除（非 trash；带 Undo toast）
export async function executeBatchSoftDelete(
  {
    setIsBatchProcessing,
    items,
    t,
    isMountedRef,
    showSoftDeleteUndoToast,
    clearSelection,
    setSelectedIds,
    handleRefresh,
  }: BatchSoftDeleteContext,
  idsToDelete: Set<string>,
): Promise<void> {
  setIsBatchProcessing(true);

  try {
    const idsArray = Array.from(idsToDelete);
    // ★ 并发控制：限制同时执行的删除操作为 3 个，避免数据库锁竞争
    const limit = pLimit(3);

    const missingResults: Array<{ id: string; ok: boolean; error: string | null }> = [];
    const folderIds: string[] = [];
    const resourceEntries: Array<{ id: string; path: string }> = [];

    for (const id of idsArray) {
      const item = items.find(i => i.id === id);
      if (!item) {
        missingResults.push({
          id,
          ok: false,
          error: t('error.itemNotFound'),
        });
        continue;
      }

      if (item.type === 'folder') {
        folderIds.push(id);
        continue;
      }

      const dstuPath = item.path || `/${item.id}`;
      resourceEntries.push({ id, path: dstuPath });
    }

    const folderResults = await Promise.all(folderIds.map((id) =>
      limit(async () => {
        const result = await folderApi.deleteFolder(id);
        return {
          id,
          ok: result.ok,
          error: result.ok ? null : result.error.toUserMessage(),
        };
      })
    ));

    const resourceResults: Array<{ id: string; ok: boolean; error: string | null }> = [];
    for (let start = 0; start < resourceEntries.length; start += TRASH_BATCH_SIZE) {
      const batch = resourceEntries.slice(start, start + TRASH_BATCH_SIZE);
      const result = await dstu.deleteMany(batch.map(entry => entry.path));
      if (!result.ok) {
        const error = result.error.toUserMessage();
        resourceResults.push(...batch.map(({ id }) => ({ id, ok: false, error })));
      } else if (result.value === batch.length) {
        resourceResults.push(...batch.map(({ id }) => ({ id, ok: true, error: null })));
      } else {
        // Older hosts may return a partial count without the IDs.
        const verified = await Promise.all(batch.map(entry =>
          limit(async () => {
            const check = await dstu.get(entry.path);
            if (!check.ok) {
              if (check.error.code === VfsErrorCode.NOT_FOUND) {
                return { id: entry.id, ok: true, error: null };
              }
              return { id: entry.id, ok: false, error: check.error.toUserMessage() };
            }
            return { id: entry.id, ok: false, error: t('finder.batch.deleteFailed') };
          })
        ));
        resourceResults.push(...verified);
      }
    }

    const deleteResults = [
      ...missingResults,
      ...folderResults,
      ...resourceResults,
    ];

    // ★ 单次遍历统计成功、失败和失败ID
    const failedResults = deleteResults.filter(r => !r.ok);
    const succeeded = deleteResults.length - failedResults.length;
    const failed = failedResults.length;
    const failedIds = failedResults.map(r => r.id);
    const succeededTargets: SoftDeleteTarget[] = deleteResults
      .filter((r) => r.ok)
      .map((r) => {
        const item = items.find((i) => i.id === r.id);
        return {
          id: r.id,
          type: item?.type === 'folder' ? 'folder' : (item?.type || 'note'),
          name: item?.name || r.id,
        };
      });

    // The undo stack and desktop shortcuts outlive the view that initiated the operation.
    if (succeeded > 0) showSoftDeleteUndoToast(succeededTargets);
    if (failed === 0) {
      if (isMountedRef.current) clearSelection();
    } else if (succeeded > 0) {
      if (isMountedRef.current) setSelectedIds(new Set(failedIds));
      showGlobalNotification('warning',
        t('finder.batch.deletePartial', { succeeded, failed }) +
        (isMountedRef.current ? ' ' + t('finder.batch.failedItemsSelected') : '')
      );

      debugLog.error('[LearningHub] 批量删除部分失败:', {
        failedIds,
        errors: failedResults.map(r => ({ id: r.id, error: r.error })),
      });
    } else {
      // 全部失败
      const firstError = failedResults[0];
      showGlobalNotification('error', firstError?.error || t('finder.batch.deleteFailed'));
    }

    if (isMountedRef.current) handleRefresh();
  } finally {
    // ★ 使用 finally 确保状态恢复，即使操作失败
    if (isMountedRef.current) {
      setIsBatchProcessing(false);
    }
  }
}

export interface TrashItemContext {
  isMountedRef: IsMountedRef;
  t: SidebarT;
  handleRefresh: () => Promise<void>;
}

function finishRestore(ids: string[]) {
  const shortcuts = finderUndoStack.consumeDeletions('restored', ids);
  if (shortcuts.length) useDesktopStore.getState().restoreShortcuts(shortcuts);
}

export async function restoreTrashBatch(
  { isMountedRef, t, handleRefresh }: TrashItemContext,
  targets: readonly DstuNode[],
  readTrash: () => Promise<QueryItemsForPathResult>,
): Promise<void> {
  if (!targets.length) return;
  const tracked = finderUndoStack.pendingDeletions();
  let restoredCount = 0;
  const failure = await runFinderUndo(async () => {
    // A queued undo may have restored part of this selection already.
    const remaining = finderUndoStack.pendingDeletions();
    let items = targets.filter(({ id }) => !tracked.has(id) || remaining.has(id));

    // The host restores ancestors first within one transaction. Keep that order
    // across transactions too, or a child restored first moves to the root.
    if (items.length > TRASH_BATCH_SIZE) {
      const folders = items.filter(item => item.type === 'folder');
      if (folders.length > TRASH_BATCH_SIZE) {
        const limit = pLimit(3);
        const paths = await Promise.all(folders.map(({ id }) => limit(() => folderApi.getBreadcrumbs(id))));
        const depths = new Map<string, number>();
        for (const [index, path] of paths.entries()) {
          if (!path.ok) return path.error;
          depths.set(folders[index].id, path.value.length);
        }
        folders.sort((a, b) => depths.get(a.id)! - depths.get(b.id)!);
      }
      items = [...folders, ...items.filter(item => item.type !== 'folder')];
    }

    while (items.length) {
      const batch = items.splice(0, TRASH_BATCH_SIZE);
      const result = await dstu.restoreMany(batch.map(({ id }) => `/_trash/${id}`));
      if (!result.ok) return result.error;
      finishRestore(batch.map(item => item.id));
      restoredCount += result.value;
      if (items.length && batch.some(item => item.type === 'folder')) {
        // A parent can also restore entries in a later batch. Sending them a
        // second time would roll back the whole next transaction.
        const latest = await readTrash();
        if (latest.ok === false) return latest.error;
        const stillTrashed = new Set(latest.value.map(item => item.id));
        const restored = items.filter(item => !stillTrashed.has(item.id));
        finishRestore(restored.map(item => item.id));
        restoredCount += restored.length;
        items = items.filter(item => stillTrashed.has(item.id));
      }
    }
  });
  if (!isMountedRef.current) return;
  if (failure) {
    reportError(failure, 'restore selection', { showNotification: false });
    if (restoredCount) {
      showGlobalNotification('warning', t('finder.trash.restorePartial', { count: restoredCount }), failure.toUserMessage());
    } else {
      showGlobalNotification('error', failure.toUserMessage());
    }
  } else if (restoredCount) {
    showGlobalNotification('success', t('finder.trash.restoreSuccessWithReindex'));
  }
  // Refresh prunes only the restored rows. Keep failures and any newer selection.
  await handleRefresh();
}

// ★ 2025-12-11: 回收站相关操作
// 恢复项目
export async function restoreTrashItem(
  { isMountedRef, t, handleRefresh }: TrashItemContext,
  id: string,
  itemType: string,
): Promise<void> {
  const tracked = finderUndoStack.pendingDeletions().has(id);
  const result = await runFinderUndo(async () => {
    if (tracked && !finderUndoStack.pendingDeletions().has(id)) return;
    const restored = await trashApi.restoreItem(id, itemType);
    if (restored.ok) {
      finishRestore([id]);
    }
    return restored;
  });

  // ★ MEDIUM-005: 检查组件是否已卸载
  if (!isMountedRef.current) return;

  if (!result || result.ok) {
    if (result) showGlobalNotification('success', t('finder.trash.restoreSuccessWithReindex'));
    handleRefresh();
  } else {
    reportError(result.error, 'restore item');
    showGlobalNotification('error', result.error.toUserMessage());
  }
}

// 只有宿主确认删除后才移除记录，且必须先于下一个排队的撤销。
async function removeTrashTarget(id: string, itemType: string) {
  const result = await trashApi.permanentlyDelete(id, itemType);
  if (result.ok) finderUndoStack.consumeDeletions('removed', [id]);
  return result;
}

// ★ 执行永久删除操作（AlertDialog 确认后调用）
export async function permanentlyDeleteTrashItem(
  { isMountedRef, t, handleRefresh }: TrashItemContext,
  id: string,
  itemType: string,
): Promise<void> {
  const result = await runFinderUndo(() => removeTrashTarget(id, itemType));

  if (result.ok) {
    useDesktopStore.getState().pruneShortcutsForTargets([id]);
    showGlobalNotification('success', t('finder.trash.deleteSuccess', { defaultValue: '已永久删除' }));
  } else {
    reportError(result.error, 'permanent delete');
    showGlobalNotification('error', result.error.toUserMessage());
  }

  // ★ MEDIUM-005: 检查组件是否已卸载（全局回执已发出，仅刷新受挂载态保护）
  if (!isMountedRef.current) return;

  if (result.ok) {
    await handleRefresh();
  }
}

export interface EmptyTrashContext extends TrashItemContext {
  softDeleteUndoGenRef: React.MutableRefObject<number>;
  isTrashView: boolean;
  items: DstuNode[];
}

// ★ 执行清空回收站操作（AlertDialog 确认后调用）
export async function emptyTrashBin({
  isMountedRef,
  softDeleteUndoGenRef,
  isTrashView,
  items,
  t,
  handleRefresh,
}: EmptyTrashContext): Promise<void> {
  const tracked = finderUndoStack.pendingDeletions();
  const untracked = isTrashView ? items.map(item => item.id).filter(id => !tracked.has(id)) : [];
  const result = await runFinderUndo(async () => {
    // 列表可能分页或已过期。排队期间恢复的项目不再属于本次清空。
    const ids = [...untracked, ...finderUndoStack.pendingDeletions()];
    const emptied = await trashApi.emptyTrash();
    if (emptied.ok && emptied.value > 0 && ids.length) {
      finderUndoStack.consumeDeletions('removed', ids);
      useDesktopStore.getState().pruneShortcutsForTargets(ids);
    }
    return emptied;
  });

  if (result.ok) {
    softDeleteUndoGenRef.current += 1;
    showGlobalNotification(
      'success',
      t('finder.trash.emptySuccess', { defaultValue: '回收站已清空' }) + ` (${result.value})`,
    );
  } else {
    reportError(result.error, 'empty trash');
    showGlobalNotification('error', result.error.toUserMessage());
  }

  // ★ MEDIUM-005: 检查组件是否已卸载
  if (!isMountedRef.current) return;

  if (result.ok) {
    await handleRefresh();
  }
}

export interface BatchPermanentDeleteTrashContext {
  items: DstuNode[];
  isMountedRef: IsMountedRef;
  t: SidebarT;
  clearSelection: () => void;
  handleRefresh: () => Promise<void>;
}

/** 批量永久删除回收站内选中的项目（卡片/批量工具栏行内二次确认后或确认框确认后调用） */
export async function permanentlyDeleteTrashBatch(
  { items, isMountedRef, t, clearSelection, handleRefresh }: BatchPermanentDeleteTrashContext,
  batchIds: ReadonlySet<string>,
): Promise<void> {
  const idsArray = Array.from(batchIds);
  if (idsArray.length === 0) return;
  let succeeded = 0;
  let failed = 0;
  const succeededIds: string[] = [];
  // 整批占用一次写入队列，避免撤销在两次永久删除之间恢复后续目标。
  await runFinderUndo(async () => {
    for (const id of idsArray) {
      const item = items.find(i => i.id === id);
      if (!item) { failed++; continue; }
      const result = await removeTrashTarget(id, item.type);
      if (result.ok) { succeeded++; succeededIds.push(id); } else { failed++; }
    }
  });
  // ★ 悬挂引用清理：批量永久删除后移除对应桌面快捷方式
  if (succeededIds.length > 0) {
    useDesktopStore.getState().pruneShortcutsForTargets(succeededIds);
  }
  if (failed === 0) {
    showGlobalNotification(
      'success',
      t('finder.trash.batchDeleteSuccess', {
        count: succeeded,
        defaultValue: `已永久删除 ${succeeded} 个项目`,
      }),
    );
  } else if (succeeded > 0) {
    showGlobalNotification(
      'warning',
      t('finder.trash.batchDeletePartial', {
        succeeded,
        failed,
        defaultValue: `已删除 ${succeeded} 个，失败 ${failed} 个`,
      }),
    );
  } else {
    showGlobalNotification(
      'error',
      t('finder.trash.batchDeleteFailed', { defaultValue: '永久删除失败' }),
    );
  }
  if (!isMountedRef.current) return;
  clearSelection();
  await handleRefresh();
}

export interface ConfirmPendingDeleteContext {
  deleteTarget: DeleteConfirmTarget | null;
  setIsDeleting: React.Dispatch<React.SetStateAction<boolean>>;
  items: DstuNode[];
  isMountedRef: IsMountedRef;
  t: SidebarT;
  clearSelection: () => void;
  handleRefresh: () => Promise<void>;
  executePermanentDelete: (id: string, itemType: string) => Promise<void>;
  executeEmptyTrash: () => Promise<void>;
  setDeleteConfirmOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setDeleteTarget: React.Dispatch<React.SetStateAction<DeleteConfirmTarget | null>>;
}

// ★ AlertDialog 确认删除处理
export async function confirmPendingDelete({
  deleteTarget,
  setIsDeleting,
  items,
  isMountedRef,
  t,
  clearSelection,
  handleRefresh,
  executePermanentDelete,
  executeEmptyTrash,
  setDeleteConfirmOpen,
  setDeleteTarget,
}: ConfirmPendingDeleteContext): Promise<void> {
  if (!deleteTarget) return;

  setIsDeleting(true);
  try {
    switch (deleteTarget.type) {
      case 'batch':
        // 仅回收站批永久删走确认框
        if (deleteTarget.batchIds) {
          await permanentlyDeleteTrashBatch(
            { items, isMountedRef, t, clearSelection, handleRefresh },
            deleteTarget.batchIds,
          );
        }
        break;
      case 'permanent':
        if (deleteTarget.permanentDeleteInfo) {
          await executePermanentDelete(
            deleteTarget.permanentDeleteInfo.id,
            deleteTarget.permanentDeleteInfo.itemType
          );
        }
        break;
      case 'emptyTrash':
        await executeEmptyTrash();
        break;
    }
  } finally {
    setIsDeleting(false);
    setDeleteConfirmOpen(false);
    setDeleteTarget(null);
  }
}
