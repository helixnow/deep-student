/**
 * Finder 最近操作撤销栈（移动 / 重命名）
 *
 * 刻意保持轻量：只是一个有上限的 LIFO 栈，记录「怎么反做」所需的最小信息，
 * 不做完整事务系统（无 redo、无跨会话持久化、失败不回滚重放）。
 * 软删除通知和键盘共用一条操作记录。
 */

import type { FolderItemType } from '@/dstu/types/folder';
import { pLimit } from '@/utils/concurrency';
import type { DesktopShortcut } from '../stores/desktopStore';

/** 重命名操作记录 */
export interface FinderRenameUndoOp {
  kind: 'rename';
  targetType: 'folder' | 'resource';
  /** 资源 / 文件夹 ID */
  id: string;
  /** 资源的 DSTU 路径（重命名不改路径叶子，可直接用于反向 rename） */
  path: string | null;
  oldName: string;
  newName: string;
}

/** 移动操作单项 */
export interface FinderMoveUndoEntry {
  id: string;
  isFolder: boolean;
  /** 非文件夹时的 folderApi.moveItem 类型 */
  itemType: FolderItemType | null;
  /** 移动前所在文件夹（null = 根目录） */
  fromFolderId: string | null;
}

/** 移动操作记录（单个或批量共用） */
export interface FinderMoveUndoOp {
  kind: 'move';
  entries: FinderMoveUndoEntry[];
  toFolderId: string | null;
}

/** 软删除操作记录（支持 Cmd/Ctrl+Z 与通知栏 Undo 共存） */
export interface FinderSoftDeleteUndoOp {
  kind: 'soft-delete';
  shortcuts?: DesktopShortcut[];
  targets: Array<{ id: string; type: string; name: string }>;
}

export type FinderUndoOp = FinderRenameUndoOp | FinderMoveUndoOp | FinderSoftDeleteUndoOp;

export const FINDER_UNDO_STACK_LIMIT = 20;

export interface FinderUndoStack {
  push: (op: FinderUndoOp) => void;
  pop: () => FinderUndoOp | null;
  /** 按键或点击时预留记录，未完成的操作保留在原位置。 */
  undo: (execute: (op: FinderUndoOp) => Promise<void>, target?: FinderUndoOp) => Promise<void>;
  finish: (op: FinderUndoOp) => void;
  hasNewerChange: (op: FinderUndoOp, id: string) => boolean;
  pendingDeletions: () => Set<string>;
  /** 直接恢复消费软删除记录，永久删除还会使同一目标的改名与移动记录失效。 */
  consumeDeletions: (outcome: 'restored' | 'removed', ids: Iterable<string>) => DesktopShortcut[];
  clear: () => void;
  size: () => number;
}

export function createFinderUndoStack(limit: number = FINDER_UNDO_STACK_LIMIT): FinderUndoStack {
  const ops: FinderUndoOp[] = [];
  const reserved = new WeakSet<FinderUndoOp>();
  return {
    push: (op) => {
      ops.push(op);
      if (ops.length > limit) {
        ops.splice(0, ops.length - limit);
      }
    },
    pop: () => ops.pop() ?? null,
    undo: async (execute, target) => {
      for (let i = ops.length - 1; i >= 0; i--) {
        const op = ops[i];
        if ((target && op !== target) || reserved.has(op)) continue;
        reserved.add(op);
        try {
          await runFinderUndo(async () => {
            // 排队期间直接恢复、永久删除或清空可能已消费这条记录。
            if (ops.includes(op)) await execute(op);
          });
        } finally {
          reserved.delete(op);
        }
        return;
      }
    },
    finish: (op) => {
      const index = ops.indexOf(op);
      if (index !== -1) ops.splice(index, 1);
    },
    hasNewerChange: (op, id) => {
      // 同一对象的后续操作尚未撤销时，不能把前一次的名称或目录误判为外部冲突。
      for (let i = ops.length - 1; i >= 0 && ops[i] !== op; i--) {
        const newer = ops[i];
        if (newer.kind === 'soft-delete' && newer.targets.some(target => target.id === id)) return true;
        if (newer.kind === 'rename' && op.kind === 'rename' && newer.id === id) return true;
        if (newer.kind === 'move' && op.kind === 'move' && newer.entries.some(entry => entry.id === id)) return true;
      }
      return false;
    },
    pendingDeletions: () => {
      const ids = new Set<string>();
      for (const op of ops) {
        if (op.kind === 'soft-delete') op.targets.forEach(({ id }) => ids.add(id));
      }
      return ids;
    },
    consumeDeletions: (outcome, affected) => {
      const ids = new Set(affected);
      const shortcuts: DesktopShortcut[] = [];
      for (let i = ops.length - 1; i >= 0; i--) {
        const op = ops[i];
        if (op.kind !== 'soft-delete') {
          if (outcome === 'restored') continue;
          if (op.kind === 'move') {
            op.entries = op.entries.filter(({ id }) => !ids.has(id));
            if (!op.entries.length) ops.splice(i, 1);
          } else if (ids.has(op.id)) {
            ops.splice(i, 1);
          }
          continue;
        }
        // 保留记录对象本身，让仍可点击的通知只处理批次中未恢复的目标。
        op.targets = op.targets.filter(({ id }) => !ids.has(id));
        op.shortcuts = op.shortcuts?.filter((shortcut) => {
          const id = shortcut.target.resourceId ?? shortcut.target.folderId;
          if (!id || !ids.has(id)) return true;
          shortcuts.push(shortcut);
          return false;
        });
        if (!op.targets.length) ops.splice(i, 1);
      }
      return shortcuts;
    },
    clear: () => {
      ops.length = 0;
    },
    size: () => ops.length,
  };
}

/**
 * 全局单例：finderStore 本身是全局单例（多个 files 宿主共享同一列表状态），
 * 撤销栈保持同样的作用域语义。
 */
export const finderUndoStack = createFinderUndoStack();

/** 撤销和回收站操作在所有文件窗口共享写回顺序。 */
export const runFinderUndo = pLimit(1);
