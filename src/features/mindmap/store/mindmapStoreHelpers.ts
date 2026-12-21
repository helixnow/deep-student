/**
 * mindmapStore 纯函数辅助：节点深度/数量限制、树索引、删除后清理、挖空区间重映射、默认文档。
 */

import { isDraft } from 'immer';
import { nanoid } from 'nanoid';
import i18next from 'i18next';
import type { MindMapDocument, MindMapNode, MindMapAssociation, BlankRange } from '../types';
import { findNodeById } from '../utils/node/find';
import { mergeRanges, validateRanges, remapRangesAfterTextEdit } from '../utils/node/blankRanges';
import {
  buildNodeIndex,
  collectTopLevelNodeIds,
  getCachedNodeIndex,
  type NodeIndex,
} from '../utils/node/traverse';
import { normalizeTreeExcerptFields, treeHasExcerptFields } from '../utils/nodeAnchors';
import { reconcileSummariesWithTree } from '../utils/summaryBraces';
import type { MindMapStoreState } from './mindmapStoreTypes';

export { buildNodeIndex, getCachedNodeIndex, type NodeIndex };

/** 按原大纲顺序移动整组分支，不受用户点选顺序影响。 */
export function collectOrderedBranchIds(root: MindMapNode, ids: readonly string[]): string[] {
  return collectTopLevelNodeIds(root, ids, { excludeRoot: true, documentOrder: true });
}

/** 选区是无序 ID 集。同序时无需分配，顺序变化时仍线性比较。 */
export function selectionIdsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  if (a.length <= 1) return a[0] === b[0];
  if (a.every((id, index) => id === b[index])) return true;
  const selected = new Set(b);
  return a.every((id) => selected.has(id));
}

/** 将历史保存的主题 ID 规范化为中性命名。 */
export function normalizeStyleId(styleId: string): string {
  return ({ cardDark: 'cardDark', cardLight: 'cardLight' } as Record<string, string>)[styleId] ?? styleId;
}

// ============================================================================
// 前端节点深度/数量限制（与后端保持一致）
// ============================================================================

export const MAX_MINDMAP_DEPTH = 100;
export const MAX_MINDMAP_NODES = 10000;

export function getNodeDepth(root: MindMapNode, targetId: string, depth = 0): number {
  if (depth === 0 && !isDraft(root)) {
    return getCachedNodeIndex(root).depthById.get(targetId) ?? -1;
  }
  if (root.id === targetId) return depth;
  for (const child of root.children) {
    const found = getNodeDepth(child, targetId, depth + 1);
    if (found >= 0) return found;
  }
  return -1;
}

export function countNodes(node: MindMapNode): number {
  if (!isDraft(node)) {
    const cached = getCachedNodeIndex(node);
    return cached.totalCount;
  }
  return 1 + node.children.reduce((sum, child) => sum + countNodes(child), 0);
}

export function getSubtreeHeight(node: MindMapNode): number {
  let height = 0;
  for (const child of node.children) {
    height = Math.max(height, 1 + getSubtreeHeight(child));
  }
  return height;
}

/**
 * 基于只读树索引解析目标节点从根出发的子下标路径 `number[]`（根节点为 `[]`）。
 * 供 Immer `applyMutation` 内按路径 O(depth) 直达 Draft 节点，避免全树实例化 Draft Proxy。
 */
export function resolveNodeIndexPath(index: NodeIndex, nodeId: string): number[] | null {
  if (!index.nodeById.has(nodeId)) return null;
  const reversed: number[] = [];
  let currentId: string | null = nodeId;
  while (currentId !== null) {
    const parent = index.parentById.get(currentId) ?? null;
    if (!parent) break;
    const childIndex = index.indexById.get(currentId);
    if (childIndex === undefined) return null;
    reversed.push(childIndex);
    currentId = parent.id;
  }
  reversed.reverse();
  return reversed;
}

/** 按预先计算的子下标路径在树/Draft 上 O(depth) 直达目标节点 */
export function getNodeAtIndexPath(
  root: MindMapNode,
  path: readonly number[],
): MindMapNode | null {
  let current: MindMapNode | undefined = root;
  for (let i = 0; i < path.length; i += 1) {
    if (!current) return null;
    current = current.children[path[i]];
  }
  return current ?? null;
}

/**
 * 计算目标节点集合在只读树上的严格祖先集合（用于限定 Immer Draft 遍历仅走必要脊柱，不触碰无关子树）。
 */
export function collectSteinerAncestorIds(
  index: NodeIndex,
  targetIds: Iterable<string>,
): Set<string> {
  const ancestors = new Set<string>();
  for (const id of targetIds) {
    let parent = index.parentById.get(id) ?? null;
    while (parent && !ancestors.has(parent.id)) {
      ancestors.add(parent.id);
      parent = index.parentById.get(parent.id) ?? null;
    }
  }
  return ancestors;
}

/**
 * 在 Immer Draft 上仅沿 `ancestorIds` 脊柱查找 `targetIds`，避免对整棵 Draft 树调用 `buildNodeIndex`。
 */
export function resolveDraftNodesById(
  draftRoot: MindMapNode,
  targetIds: ReadonlySet<string>,
  ancestorIds: ReadonlySet<string>,
): Map<string, MindMapNode> {
  const result = new Map<string, MindMapNode>();
  if (targetIds.size === 0) return result;

  const visit = (node: MindMapNode) => {
    if (targetIds.has(node.id)) {
      result.set(node.id, node);
      if (result.size === targetIds.size && !ancestorIds.has(node.id)) return;
    }
    if (!ancestorIds.has(node.id)) return;
    for (let i = 0; i < node.children.length; i += 1) {
      const child = node.children[i];
      if (targetIds.has(child.id) || ancestorIds.has(child.id)) {
        visit(child);
        if (result.size === targetIds.size) {
          // 仍需确认当前分支无需继续：若全部目标均已命中即可提前结束
          return;
        }
      }
    }
  };

  visit(draftRoot);
  return result;
}

export function collectNodeAndDescendantIds(root: MindMapNode, nodeIds: readonly string[]): Set<string> {
  const nodeById = getCachedNodeIndex(root).nodeById;
  const result = new Set<string>();
  const stack = nodeIds.flatMap((id) => {
    const node = nodeById.get(id);
    return node ? [node] : [];
  });
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (result.has(node.id)) continue;
    result.add(node.id);
    stack.push(...node.children);
  }
  return result;
}

/**
 * 从树/Draft 中移除 `ids` 指定的节点，严格保持未受影响分支的 Immer 结构共享：
 * - 仅在直接子节点命中 `ids` 时才替换该父节点的 `children` 数组；
 * - 命中全部目标后立即停止递归，避免在 5,000 节点 Draft 上触发全树 Proxy 克隆。
 */
export function removeNodesById(root: MindMapNode, ids: ReadonlySet<string>): number {
  if (ids.size === 0) return 0;
  const remaining = { count: ids.size };
  let removedCount = 0;

  const walk = (node: MindMapNode): void => {
    if (remaining.count <= 0) return;
    const children = node.children;
    if (children.length === 0) return;

    let hasDirectHit = false;
    for (let i = 0; i < children.length; i += 1) {
      if (ids.has(children[i].id)) {
        hasDirectHit = true;
        remaining.count -= 1;
        removedCount += 1;
      }
    }

    if (hasDirectHit) {
      node.children = children.filter((child) => !ids.has(child.id));
    }

    if (remaining.count <= 0) return;
    const nextChildren = node.children;
    for (let i = 0; i < nextChildren.length; i += 1) {
      if (remaining.count <= 0) break;
      if (nextChildren[i].children.length > 0) {
        walk(nextChildren[i]);
      }
    }
  };

  walk(root);
  return removedCount;
}

/** 节点删除时级联清理关联线 */
export function pruneAssociationsForRemovedNodes(
  document: MindMapDocument,
  removedIds: ReadonlySet<string>,
): void {
  if (!document.associations?.length) return;
  document.associations = document.associations.filter(
    (a) => !removedIds.has(a.source) && !removedIds.has(a.target),
  );
  if (document.associations.length === 0) {
    delete document.associations;
  }
}

/**
 * 节点从树中移除后的统一后置清理（deleteNodes / cutNodes / agentDeleteNode / merge 共用）：
 * 关联线剪枝、焦点回退、编辑态退出、选中/锚点过滤、viewRootId 失效退出。
 * 必须在节点已从 state.document 移除之后调用。
 */
export function afterRemoveNodes(
  state: MindMapStoreState,
  removedIds: ReadonlySet<string>,
  fallbackFocusId?: string,
): void {
  pruneAssociationsForRemovedNodes(state.document, removedIds);
  reconcileSummariesWithTree(state.document);
  if (state.measuredNodeHeights) {
    for (const id of removedIds) {
      if (id in state.measuredNodeHeights) {
        delete state.measuredNodeHeights[id];
      }
    }
  }
  if (!state.focusedNodeId || removedIds.has(state.focusedNodeId)) {
    state.focusedNodeId = fallbackFocusId ?? state.document.root.id;
  }
  if (state.editingNodeId && removedIds.has(state.editingNodeId)) {
    state.editingNodeId = null;
  }
  if (state.editingNoteNodeId && removedIds.has(state.editingNoteNodeId)) {
    state.editingNoteNodeId = null;
  }
  if (state.selection.some((id) => removedIds.has(id))) {
    state.selection = state.selection.filter((id) => !removedIds.has(id));
  }
  if (state.selectionAnchorId && removedIds.has(state.selectionAnchorId)) {
    state.selectionAnchorId = null;
  }
  // 专注根被删（或其祖先被删导致不可达）时退出专注，避免视图指向已删节点
  if (
    state.viewRootId &&
    (removedIds.has(state.viewRootId) ||
      !findNodeById(state.document.root, state.viewRootId))
  ) {
    state.viewRootId = null;
  }
  if (
    state.lastExcerptContext &&
    (removedIds.has(state.lastExcerptContext.parentId) ||
      !findNodeById(state.document.root, state.lastExcerptContext.parentId))
  ) {
    state.lastExcerptContext = null;
  }
}

/**
 * 深拷贝节点子树，并规范化摘录字段（anchors / excerptQuote / imageAssetId，空数组或空白字段移除）。
 */
export function deepCloneNode(node: MindMapNode): MindMapNode {
  const cloned = JSON.parse(JSON.stringify(node)) as MindMapNode;
  if (treeHasExcerptFields(cloned)) {
    normalizeTreeExcerptFields(cloned);
  }
  return cloned;
}

/**
 * 拆分/合并保留挖空区间的辅助：把「以节点已提交文本为基」的挖空区间
 * 重映射到草稿文本（textOverride）。基文本与草稿一致时等价于深拷贝；
 * 无法映射（挖空文本本身被改写）的区间被丢弃。
 */
export function resolveDraftBlankRanges(node: MindMapNode, draftText: string): BlankRange[] {
  if (!node.blankedRanges?.length) return [];
  const baseText = node.text ?? '';
  const merged = mergeRanges(validateRanges(node.blankedRanges, baseText.length));
  return remapRangesAfterTextEdit(baseText, draftText, merged);
}

/** 合并拼接时整体平移被合并节点的挖空区间 */
export function shiftBlankRanges(ranges: BlankRange[], delta: number): BlankRange[] {
  return ranges.map((range) => ({ start: range.start + delta, end: range.end + delta }));
}

export function findAssociationPair(
  associations: MindMapAssociation[] | undefined,
  source: string,
  target: string,
): MindMapAssociation | undefined {
  if (!associations?.length) return undefined;
  return associations.find(
    (a) =>
      (a.source === source && a.target === target) ||
      (a.source === target && a.target === source),
  );
}

export function createDefaultDocument(title?: string): MindMapDocument {
  const resolvedTitle = title || i18next.t('placeholder.root', { ns: 'mindmap' });
  return {
    version: '1.0',
    root: {
      id: `root_${nanoid(8)}`,
      text: resolvedTitle,
      children: [],
    },
    meta: {
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  };
}

function areJsonLikeValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!areJsonLikeValuesEqual(a[i], b[i])) return false;
    }
    return true;
  }

  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  let definedCountA = 0;
  for (const key of Object.keys(objA)) {
    const valA = objA[key];
    if (valA === undefined) continue;
    definedCountA += 1;
    if (!Object.prototype.hasOwnProperty.call(objB, key) || objB[key] === undefined) {
      return false;
    }
    if (!areJsonLikeValuesEqual(valA, objB[key])) return false;
  }

  let definedCountB = 0;
  for (const key of Object.keys(objB)) {
    if (objB[key] !== undefined) definedCountB += 1;
  }
  return definedCountA === definedCountB;
}

function areMindMapNodePropsEqualExcludingChildren(
  nodeA: MindMapNode,
  nodeB: MindMapNode,
): boolean {
  if (nodeA.id !== nodeB.id || nodeA.text !== nodeB.text) return false;

  const recA = nodeA as unknown as Record<string, unknown>;
  const recB = nodeB as unknown as Record<string, unknown>;
  let definedCountA = 0;
  for (const key of Object.keys(recA)) {
    if (key === 'children') continue;
    const valA = recA[key];
    if (valA === undefined) continue;
    definedCountA += 1;
    if (!Object.prototype.hasOwnProperty.call(recB, key) || recB[key] === undefined) {
      return false;
    }
    if (key === 'id' || key === 'text') continue;
    if (!areJsonLikeValuesEqual(valA, recB[key])) return false;
  }

  let definedCountB = 0;
  for (const key of Object.keys(recB)) {
    if (key === 'children') continue;
    if (recB[key] !== undefined) definedCountB += 1;
  }
  return definedCountA === definedCountB;
}

/**
 * 短路结构化比较两份 `MindMapDocument` 是否语义等价（忽略值为 `undefined` 的可选键，与 JSON 序列化语义一致）。
 * 使用显式栈迭代比较节点树，首处差异 O(1) 短路返回，彻底消除加载期双倍 `JSON.stringify` 阻塞与大字符串分配。
 */
export function areMindMapDocumentsEquivalent(
  a: MindMapDocument,
  b: MindMapDocument,
): boolean {
  if (a === b) return true;
  if (a.version !== b.version) return false;

  const recA = a as unknown as Record<string, unknown>;
  const recB = b as unknown as Record<string, unknown>;
  let topDefinedA = 0;
  for (const key of Object.keys(recA)) {
    if (key === 'root') continue;
    const valA = recA[key];
    if (valA === undefined) continue;
    topDefinedA += 1;
    if (!Object.prototype.hasOwnProperty.call(recB, key) || recB[key] === undefined) {
      return false;
    }
    if (!areJsonLikeValuesEqual(valA, recB[key])) return false;
  }

  let topDefinedB = 0;
  for (const key of Object.keys(recB)) {
    if (key === 'root') continue;
    if (recB[key] !== undefined) topDefinedB += 1;
  }
  if (topDefinedA !== topDefinedB) return false;

  if (a.root === b.root) return true;
  const stack: Array<[MindMapNode, MindMapNode]> = [[a.root, b.root]];
  while (stack.length > 0) {
    const [nodeA, nodeB] = stack.pop()!;
    if (nodeA === nodeB) continue;
    const childrenA = nodeA.children ?? [];
    const childrenB = nodeB.children ?? [];
    if (childrenA.length !== childrenB.length) return false;
    if (!areMindMapNodePropsEqualExcludingChildren(nodeA, nodeB)) return false;
    for (let i = childrenA.length - 1; i >= 0; i -= 1) {
      if (childrenA[i] !== childrenB[i]) {
        stack.push([childrenA[i], childrenB[i]]);
      }
    }
  }
  return true;
}
