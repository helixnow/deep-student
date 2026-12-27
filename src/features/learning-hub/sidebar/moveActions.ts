import type React from 'react';
import { dstu, folderApi, pathApi, type DstuNode } from '@/dstu';
import { updatePathCacheV2 } from '@/features/chat/context/vfsRefApi';
import { VfsError, VfsErrorCode, err, ok, reportError, toVfsError, type Result } from '@/shared/result';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { pLimit } from '@/utils/concurrency';
import { mapDstuTypeToFolderItemType } from '../types';
import type { FinderStoreApi } from '../stores/finderStore';
import { finderUndoStack, type FinderMoveUndoEntry, type FinderUndoOp } from '../utils/finderUndoStack';
import { restoreFinderDeletion } from './trashActions';
import type { SidebarT } from './sidebarConstants';

type IsMountedRef = React.MutableRefObject<boolean>;

export interface MoveItemContext {
  items: DstuNode[];
  canRecordMoveUndo: boolean;
  moveUndoSourceFolderId: string | null | undefined;
  isMountedRef: IsMountedRef;
  t: SidebarT;
  handleRefresh: () => Promise<void>;
}

// 单项拖拽、多项拖拽和移动对话框共用同一份来源校验和撤销记录。
async function moveFinderItems(
  { items, canRecordMoveUndo, moveUndoSourceFolderId, t }: MoveItemContext,
  itemIds: string[],
  targetFolderId: string | null,
  batch: boolean,
): Promise<Result<FinderMoveUndoEntry | null>[]> {
  const nodes = new Map(items.map(item => [item.id, item]));
  const limit = pLimit(3);
  const results = await Promise.all(itemIds.map(id => limit(async (): Promise<Result<FinderMoveUndoEntry | null>> => {
    const item = nodes.get(id);
    if (!item) return err(new VfsError(VfsErrorCode.NOT_FOUND, t('error.itemNotFound'), true, { itemId: id }));

    try {
      const isFolder = item.type === 'folder';
      // 上传的图片在 folder_items 中使用 file，image 只是其展示类型。
      const itemType = item.type === 'image' && item.id.startsWith('file_')
        ? 'file'
        : mapDstuTypeToFolderItemType(item.type);
      let fromFolderId = moveUndoSourceFolderId;
      if (fromFolderId === undefined || item.metadata?.isMounted) {
        if (isFolder) {
          const folder = await folderApi.getFolder(id);
          if (folder.ok === false) return folder;
          fromFolderId = folder.value.parentId ?? null;
        } else {
          fromFolderId = (await pathApi.getResourceLocation(id)).folderId;
        }
      }
      if (fromFolderId === targetFolderId) return ok(null);

      // 根目录还包含尚无 folder_items 记录的资源，首次整理时允许后端创建关联。
      const options = {
        skipCacheRefresh: batch,
        expectedFolderId: !isFolder && fromFolderId === null ? undefined : fromFolderId,
      };
      const result = isFolder
        ? await folderApi.moveFolder(id, targetFolderId ?? undefined, options)
        : await folderApi.moveItem(itemType, id, targetFolderId ?? undefined, options);
      if (result.ok === false) return result;
      return ok({ id, isFolder, itemType: isFolder ? null : itemType, fromFolderId });
    } catch (error) {
      return err(toVfsError(error, t('finder.batch.moveFailed'), { itemId: id }));
    }
  })));

  const entries = results.flatMap(result => result.ok && result.value ? [result.value] : []);
  if (entries.length && canRecordMoveUndo) {
    finderUndoStack.push({ kind: 'move', entries, toFolderId: targetFolderId });
  }
  if (entries.length && batch && targetFolderId) {
    const cacheResult = await updatePathCacheV2(targetFolderId);
    if (!cacheResult.ok) {
      debugLog.warn('[LearningHub] 批量移动后缓存刷新失败:', cacheResult.error.message);
    }
  }
  return results;
}

// 拖拽移动单个项目
export async function moveSingleItem(
  ctx: MoveItemContext,
  itemId: string,
  targetFolderId: string | null,
): Promise<void> {
  const { isMountedRef, t, handleRefresh } = ctx;
  const [result] = await moveFinderItems(ctx, [itemId], targetFolderId, false);

  // ★ MEDIUM-005: 检查组件是否已卸载
  if (!isMountedRef.current) return;

  if (result.ok) {
    showGlobalNotification('success', t('finder.batch.moveSuccess'));
    handleRefresh();
  } else {
    reportError(result.error, 'move item');
    showGlobalNotification('error', result.error.toUserMessage());
  }
}

interface BatchMoveContext extends MoveItemContext {
  finderStore: FinderStoreApi;
}

export async function moveMultipleItems(
  ctx: BatchMoveContext,
  itemIds: string[],
  targetFolderId: string | null,
  source: 'selection' | 'context-item' = 'selection',
): Promise<void> {
  if (itemIds.length === 0) return;
  const { isMountedRef, t, handleRefresh, finderStore } = ctx;
  // 放下时可能已排除目标文件夹。用户另选后，即使又选回同一批，也不再接管选择。
  const matches = (ids: ReadonlySet<string>) => ids.size === itemIds.length && itemIds.every(id => ids.has(id));
  let ownsSelection = source === 'selection' && matches(finderStore.getState().selectedIds);
  const unsubscribe = ownsSelection ? finderStore.subscribe(({ selectedIds }) => {
    ownsSelection &&= matches(selectedIds);
  }) : undefined;
  let results;
  try {
    results = await moveFinderItems(ctx, itemIds, targetFolderId, true);
  } finally {
    unsubscribe?.();
  }
  if (!isMountedRef.current) return;

  const failures = results.flatMap((result, index) =>
    result.ok ? [] : [{ id: itemIds[index], error: result.error }]);
  const failed = failures.length;
  const succeeded = results.length - failed;
  if (!failed) {
    if (ownsSelection) finderStore.getState().clearSelection();
    showGlobalNotification('success', t('finder.batch.moveSuccess'));
  } else if (succeeded) {
    const failedIds = failures.map(entry => entry.id);
    if (ownsSelection) finderStore.getState().setSelectedIds(new Set(failedIds));
    showGlobalNotification('warning',
      t('finder.batch.movePartial', { succeeded, failed }) +
      (ownsSelection ? ' ' + t('finder.batch.failedItemsSelected') : '')
    );
    debugLog.error('[LearningHub] 批量移动部分失败:', {
      failedIds,
      errors: failures.map(({ id, error }) => ({ id, error: error.toUserMessage() })),
    });
  } else {
    const { error } = failures[0];
    reportError(error, 'batch move items', { showNotification: false });
    showGlobalNotification('error', error.toUserMessage() || t('finder.batch.moveFailed'));
  }
  handleRefresh();
}

export interface ConfirmBatchMoveContext extends BatchMoveContext {
  moveTargetIds: Set<string> | null;
  selectedIds: Set<string>;
  setIsBatchProcessing: React.Dispatch<React.SetStateAction<boolean>>;
}

export async function confirmBatchMove(
  ctx: ConfirmBatchMoveContext,
  targetFolderId: string | null,
): Promise<void> {
  const { moveTargetIds, selectedIds, setIsBatchProcessing, isMountedRef } = ctx;
  const effectiveIds = moveTargetIds ?? selectedIds;
  if (effectiveIds.size === 0) return;

  setIsBatchProcessing(true);
  try {
    await moveMultipleItems(ctx, Array.from(effectiveIds), targetFolderId, moveTargetIds ? 'context-item' : 'selection');
  } finally {
    // 对话框关闭时已清除目标，下一次打开可能已有新的右键目标。
    if (isMountedRef.current) setIsBatchProcessing(false);
  }
}

// ★ Cmd+Z：撤销最近一次移动/重命名（LIFO 操作栈；非完整事务系统）
interface UndoContext {
  isMountedRef: IsMountedRef;
  t: SidebarT;
  handleRefresh: () => Promise<void>;
}

export function undoLastFinderOperation(ctx: UndoContext): Promise<void> {
  return finderUndoStack.undo(op => undoNext(ctx, op));
}

async function undoNext({ isMountedRef, t, handleRefresh }: UndoContext, op: FinderUndoOp): Promise<void> {
  if (op.kind === 'soft-delete') {
    await restoreFinderDeletion(op, t);
    if (isMountedRef.current) await handleRefresh();
    return;
  }

  if (op.kind === 'rename') {
    if (finderUndoStack.hasNewerChange(op, op.id)) return;
    let result;
    const current = op.targetType === 'folder'
      ? await folderApi.getFolder(op.id)
      : await dstu.get(`/${op.id}`);
    if (!current.ok) {
      showGlobalNotification('error', current.error.toUserMessage());
      return;
    }
    const name = 'name' in current.value ? current.value.name : current.value.title;
    if (name !== op.newName) {
      finderUndoStack.finish(op);
      showGlobalNotification('warning', t('finder.undoConflict'));
      if (isMountedRef.current) await handleRefresh();
      return;
    }
    if (op.targetType === 'folder') {
      result = await folderApi.renameFolder(op.id, op.oldName, op.newName);
    } else {
      const livePath = 'path' in current.value ? current.value.path : null;
      result = await dstu.rename(livePath || op.path || `/${op.id}`, op.oldName, op.newName);
    }
    if (!result.ok && result.error.code === VfsErrorCode.CONFLICT) {
      finderUndoStack.finish(op);
      showGlobalNotification('warning', t('finder.undoConflict'));
      if (isMountedRef.current) await handleRefresh();
    } else if (result.ok) {
      finderUndoStack.finish(op);
      showGlobalNotification('success', t('finder.undoRenameSuccess', { name: op.oldName }));
      if (isMountedRef.current) await handleRefresh();
    } else {
      reportError(result.error, 'undo rename');
      showGlobalNotification('error', t('finder.undoFailed'));
    }
    return;
  }

  // 移动撤销：批量把各项移回原文件夹
  const entries = op.entries.filter(entry => !finderUndoStack.hasNewerChange(op, entry.id));
  if (!entries.length) return;
  const limit = pLimit(3);
  const results = await Promise.allSettled(entries.map((entry) =>
    limit(async () => {
      const options = { skipCacheRefresh: true, expectedFolderId: op.toFolderId };
      if (entry.isFolder) {
        const current = await folderApi.getFolder(entry.id);
        if (!current.ok) return current;
        if ((current.value.parentId ?? null) !== op.toFolderId) return null;
        const moved = await folderApi.moveFolder(entry.id, entry.fromFolderId ?? undefined, options);
        return !moved.ok && moved.error.code === VfsErrorCode.CONFLICT ? null : moved;
      }
      const location = await pathApi.getResourceLocation(entry.id);
      if ((location.folderId ?? null) !== op.toFolderId) return null;
      const moved = await folderApi.moveItem(entry.itemType ?? 'note', entry.id, entry.fromFolderId ?? undefined, options);
      return !moved.ok && moved.error.code === VfsErrorCode.CONFLICT ? null : moved;
    })
  ));
  const finished = new Set(entries.filter((_, i) => {
    const result = results[i];
    return result.status === 'fulfilled' && (result.value === null || result.value.ok);
  }));
  op.entries = op.entries.filter(entry => !finished.has(entry));
  if (!op.entries.length) finderUndoStack.finish(op);
  const failed = entries.length - finished.size;
  const conflicts = results.filter((result) => result.status === 'fulfilled' && !result.value).length;

  // 统一刷新涉及到的原文件夹缓存
  const sourceFolderIds = new Set(
    entries.map((entry) => entry.fromFolderId).filter((id): id is string => id != null)
  );
  for (const folderId of sourceFolderIds) {
    const cacheResult = await updatePathCacheV2(folderId);
    if (!cacheResult.ok) {
      debugLog.warn('[LearningHub] 撤销移动后缓存刷新失败:', cacheResult.error.message);
    }
  }

  if (!isMountedRef.current) return;
  if (conflicts) {
    showGlobalNotification('warning', t('finder.undoConflict'));
  } else if (!failed) {
    showGlobalNotification('success', t('finder.undoMoveSuccess', { count: entries.length }));
  } else if (failed < results.length) {
    showGlobalNotification('warning', t('finder.undoMovePartial', { failed }));
  } else {
    showGlobalNotification('error', t('finder.undoFailed'));
  }
  handleRefresh();
}
