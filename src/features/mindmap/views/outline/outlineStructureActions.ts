/**
 * 大纲行结构操作（缩进 / 反缩进 / 上移 / 下移）与多选切换的共享实现。
 *
 * 键盘快捷键（Tab / Shift+Tab / Mod+↑ / Mod+↓）与触屏「⋯」菜单走同一套
 * store 调用，保证 undo/history 粒度与约束（文档根与专注根不可移动、首个同级不可缩进、
 * 顶层及专注根直接子节点不可反缩进逃逸出当前专注视图等）完全一致。
 */

import type { MindMapNode } from '../../types';
import type { MindMapStoreState } from '../../store/mindmapStore';
import { findNodeById, findParentNode } from '../../utils/node/find';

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
  return nodeIds.filter((id) => canOutdentOutlineNode(root, id, viewRootId));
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
