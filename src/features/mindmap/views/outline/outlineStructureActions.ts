/**
 * 大纲行结构操作（缩进 / 反缩进 / 上移 / 下移）与多选切换的共享实现。
 *
 * 键盘快捷键（Tab / Shift+Tab / Mod+↑ / Mod+↓）与触屏「⋯」菜单走同一套
 * store 调用，保证 undo/history 粒度与约束（文档根与专注根不可移动、首个同级不可缩进、
 * 顶层及专注根直接子节点不可反缩进逃逸出当前专注视图等）完全一致。
 */

import type { MindMapNode } from '../../types';
import type { MindMapStoreState } from '../../store/mindmapStore';
import { findNodeById, findParentNode, isDescendantOf } from '../../utils/node/find';
import { getCachedNodeIndex } from '../../utils/node/traverse';
import { LEVEL_INDENT, type DropPosition, type FlatNode } from './outlineShared';

export type OutlineStructureAction = 'indent' | 'outdent' | 'moveUp' | 'moveDown';

export interface OutlineStructureTarget {
  nodeId: string;
  parentId: string | null;
  indexInParent: number;
  /** 可选专注根 ID；缺省时回退读取 store.viewRootId */
  viewRootId?: string | null;
}

type StructureStore = Pick<MindMapStoreState, 'indentNode' | 'outdentNode' | 'moveNode'> &
  Partial<Pick<MindMapStoreState, 'viewRootId' | 'document'>>;

function resolveEffectiveScopeRootId(
  root: MindMapNode | undefined,
  viewRootId: string | null | undefined,
): string | null {
  if (!root) return viewRootId ?? null;
  if (!viewRootId || viewRootId === root.id) return root.id;
  return findNodeById(root, viewRootId) ? viewRootId : root.id;
}

/**
 * 判断某节点在当前范围（整棵树或 viewRootId 分支专注范围）内是否允许反缩进：
 * 文档根、专注根自身，以及专注根的直接子节点均禁止反缩进，防止节点逃逸出当前专注视图。
 */
export function canOutdentOutlineNode(
  root: MindMapNode,
  nodeId: string,
  viewRootId?: string | null,
): boolean {
  const scopeRootId = resolveEffectiveScopeRootId(root, viewRootId) ?? root.id;
  if (nodeId === root.id || nodeId === scopeRootId) return false;
  const parent = findParentNode(root, nodeId);
  if (!parent) return false;
  return parent.id !== root.id && parent.id !== scopeRootId;
}

/**
 * 过滤出当前专注范围内允许执行反缩进的节点 ID 列表（供批量反缩进共用）。
 */
export function filterOutdentableNodeIds(
  root: MindMapNode,
  nodeIds: readonly string[],
  viewRootId?: string | null,
): string[] {
  if (nodeIds.length === 0) return [];
  const { parentById } = getCachedNodeIndex(root);
  return nodeIds.filter(id => {
    const parent = parentById.get(id);
    return parent && id !== viewRootId && parent.id !== root.id && parent.id !== viewRootId;
  });
}

/**
 * 执行结构操作。与 SortableOutlineNode 的键盘处理保持同一调用：
 * moveNodes 会按「已移除的原位置」回调 index，同父下移需传 +2（E08 B1）。
 */
export function runOutlineStructureAction(
  store: StructureStore,
  action: OutlineStructureAction,
  { nodeId, parentId, indexInParent, viewRootId }: OutlineStructureTarget,
): void {
  const root = store.document?.root;
  const effectiveViewRootId = viewRootId !== undefined ? viewRootId : store.viewRootId;
  const scopeRootId = resolveEffectiveScopeRootId(root, effectiveViewRootId);

  if (!parentId || (scopeRootId && nodeId === scopeRootId) || (root && nodeId === root.id)) {
    return;
  }

  switch (action) {
    case 'indent':
      store.indentNode(nodeId);
      return;
    case 'outdent':
      if (scopeRootId && parentId === scopeRootId) return;
      if (root && !canOutdentOutlineNode(root, nodeId, effectiveViewRootId)) return;
      store.outdentNode(nodeId);
      return;
    case 'moveUp':
      store.moveNode(nodeId, parentId, Math.max(0, indexInParent - 1));
      return;
    case 'moveDown':
      store.moveNode(nodeId, parentId, indexInParent + 2);
      return;
  }
}

export const OUTLINE_STRUCTURE_FLAG = {
  indent: 1,
  outdent: 2,
  moveUp: 4,
  moveDown: 8,
} as const satisfies Record<OutlineStructureAction, number>;

/**
 * 按实时文档树与可选专注根计算可用的结构操作（位掩码，便于作为 zustand selector 的
 * 原始值返回、避免每次生成新对象）：
 * - 文档根或当前专注根（viewRootId）：全部不可用；
 * - 缩进：需要上一个同级作为新父；
 * - 反缩进：父节点既不是文档根，也不是当前专注根（防止逃逸出专注视图）；
 * - 上移/下移：不在同级首/尾。
 */
export function getOutlineStructureFlags(
  root: MindMapNode,
  nodeId: string,
  viewRootId?: string | null,
): number {
  const scopeRootId = resolveEffectiveScopeRootId(root, viewRootId) ?? root.id;
  if (nodeId === root.id || nodeId === scopeRootId) return 0;
  const parent = findParentNode(root, nodeId);
  if (!parent) return 0;
  const index = parent.children.findIndex((child) => child.id === nodeId);
  if (index < 0) return 0;
  let flags = 0;
  if (index > 0) flags |= OUTLINE_STRUCTURE_FLAG.indent | OUTLINE_STRUCTURE_FLAG.moveUp;
  if (parent.id !== root.id && parent.id !== scopeRootId) flags |= OUTLINE_STRUCTURE_FLAG.outdent;
  if (index < parent.children.length - 1) flags |= OUTLINE_STRUCTURE_FLAG.moveDown;
  return flags;
}

/** Mod+单击 / 触屏多选模式单击：切换某行的选中态（根行不参与多选） */
export function toggleOutlineSelection(
  selection: readonly string[],
  nodeId: string,
  rootId: string,
): string[] {
  return selection.includes(nodeId)
    ? selection.filter((id) => id !== nodeId)
    : [...selection.filter((id) => id !== rootId), nodeId];
}

/** 上下沿决定插入线，中间区域明确插入为第一个子节点。 */
export function getOutlineDropPosition(pointerY: number, top: number, height: number): DropPosition {
  const ratio = height > 0 ? (pointerY - top) / height : 0.5;
  return ratio < 0.3 ? 'before' : ratio > 0.7 ? 'after' : 'inside';
}

export interface OutlineDropContext {
  flatNodes: readonly FlatNode[];
  flatNodeById: ReadonlyMap<string, FlatNode>;
  flatNodeIndexById: ReadonlyMap<string, number>;
  indentStep?: number;
}

/**
 * 计算大纲拖拽释放的投影深度：
 * 下界锁定为 `minLevel = 1`（任何非根节点都不得投影到根行所在的 `level = 0`，
 * 根治拖到末行后向左反缩进误算 `level = 0` 导致回跳至第 1 行 `index: 0` 的问题）。
 */
export function computeOutlineProjectedLevel(
  sourceId: string | number | null,
  targetId: string | number | null,
  pos: DropPosition,
  offsetX: number,
  ctx: OutlineDropContext,
): number | null {
  if (sourceId == null || targetId == null) return null;
  const activeEntry = ctx.flatNodeById.get(String(sourceId));
  const overEntry = ctx.flatNodeById.get(String(targetId));
  if (!activeEntry || !overEntry || activeEntry === overEntry) return null;
  if (pos === 'inside') return overEntry.level + 1;

  const step = ctx.indentStep && ctx.indentStep > 0 ? ctx.indentStep : LEVEL_INDENT;
  const dragDepth = Math.round(offsetX / step);
  const projectedDepth = activeEntry.level + dragDepth;

  let anchorNode: FlatNode | null = null;
  if (pos === 'after') {
    anchorNode = overEntry;
  } else {
    let overIndex = ctx.flatNodeIndexById.get(overEntry.id) ?? -1;
    if (ctx.flatNodes[overIndex - 1]?.id === activeEntry.id) overIndex--;
    if (overIndex > 0) {
      anchorNode = ctx.flatNodes[overIndex - 1] ?? null;
    }
  }

  if (!anchorNode) return 1;

  const maxLevel = anchorNode.level + 1;
  const minLevel = 1;
  return Math.max(minLevel, Math.min(maxLevel, projectedDepth));
}

export function resolveOutlineDropTarget(params: {
  docRoot: MindMapNode;
  scopeRootId: string;
  sourceId: string;
  targetId: string;
  pos: DropPosition;
  offsetX: number;
  ctx: OutlineDropContext;
}): { parentId: string; index: number } | null {
  const { docRoot, scopeRootId, sourceId, targetId, pos, offsetX, ctx } = params;
  if (isDescendantOf(docRoot, sourceId, targetId)) return null;

  const targetFlatNode = ctx.flatNodeById.get(targetId);
  const sourceFlatNode = ctx.flatNodeById.get(sourceId);
  if (!targetFlatNode || !sourceFlatNode || sourceId === targetId || sourceId === scopeRootId) return null;
  if (pos === 'inside') return { parentId: targetId, index: 0 };

  const targetProjectedLevel = computeOutlineProjectedLevel(
    sourceId,
    targetId,
    pos,
    offsetX,
    ctx,
  );
  if (targetProjectedLevel === null) return null;

  let anchorNode: FlatNode | null = null;
  if (pos === 'after') {
    anchorNode = targetFlatNode;
  } else {
    let targetIndex = ctx.flatNodeIndexById.get(targetId) ?? -1;
    if (ctx.flatNodes[targetIndex - 1]?.id === sourceId) targetIndex--;
    if (targetIndex > 0) {
      anchorNode = ctx.flatNodes[targetIndex - 1] ?? null;
    }
  }

  if (!anchorNode) {
    return { parentId: scopeRootId, index: 0 };
  }

  if (targetProjectedLevel === anchorNode.level + 1) {
    return { parentId: anchorNode.id, index: 0 };
  }
  if (targetProjectedLevel === anchorNode.level) {
    if (anchorNode.parentId) {
      return { parentId: anchorNode.parentId, index: anchorNode.indexInParent + 1 };
    }
    if (anchorNode.id === scopeRootId || anchorNode.level === 0) {
      return { parentId: scopeRootId, index: 0 };
    }
    return null;
  }

  let current: FlatNode | undefined = anchorNode;
  while (current && current.level > targetProjectedLevel) {
    const parent = current?.parentId ? ctx.flatNodeById.get(current.parentId) : undefined;
    current = parent;
  }

  if (current && current.parentId) {
    return { parentId: current.parentId, index: current.indexInParent + 1 };
  }
  if (current && (current.level === 0 || current.id === scopeRootId)) {
    return {
      parentId: scopeRootId,
      index: current.id === scopeRootId ? 0 : current.indexInParent + 1,
    };
  }
  return null;
}
