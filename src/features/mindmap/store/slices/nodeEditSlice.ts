/**
 * mindmapStore slice：节点编辑：更新/新增/复制/删除/移动、折叠展开、缩进反缩进。
 */

import { nanoid } from 'nanoid';
import i18next from 'i18next';
import type { MindMapNode, UpdateNodeParams } from '../../types';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { findNodeById } from '../../utils/node/find';
import {
  mergeRanges,
  validateRanges,
  remapRangesAfterTextEdit,
} from '../../utils/node/blankRanges';
import { collectTopLevelNodeIds, traverseDFS } from '../../utils/node/traverse';
import {
  MAX_MINDMAP_DEPTH,
  MAX_MINDMAP_NODES,
  countNodes,
  getSubtreeHeight,
  getCachedNodeIndex,
  resolveNodeIndexPath,
  getNodeAtIndexPath,
  collectSteinerAncestorIds,
  resolveDraftNodesById,
  collectNodeAndDescendantIds,
  removeNodesById,
  afterRemoveNodes,
  deepCloneNode,
} from '../mindmapStoreHelpers';
import type {
  MindMapBatchNodeUpdate,
  MindMapStoreState,
  UpdateNodesBatchOptions,
} from '../mindmapStoreTypes';
import type { MindMapSliceCreator } from '../mindmapStoreRuntime';
import { getNodeExcerptMetaMap, normalizeNodeExcerptFields } from '../../utils/nodeAnchors';
import { syncMindMapAnchorEdges, upsertNodeAnchorEdges } from '../../utils/excerptIngest';
import { reconcileSummariesWithTree } from '../../utils/summaryBraces';
import {
  cancelPendingMindMapInteropSync,
  reconcileMindMapProjectedFlashcards,
  scheduleMindMapInteropSync,
} from '../../interop/mindmapCardProjection';

/** 摘录与复合卡片字段：patch 中显式 null 等同 undefined（清除该字段并执行摘录归一化） */
const EXCERPT_NULLABLE_KEYS: ReadonlySet<keyof UpdateNodeParams> = new Set([
  'anchors',
  'excerptQuote',
  'imageAssetId',
  'excerpts',
  'cardNote',
  'isExpandedCard',
  'isFlashcard',
]);

/** 支持显式传 null 从节点上 delete 的全部可选字段（含摘录字段与分支异构/朝向锚定字段） */
const NULLABLE_PATCH_KEYS: ReadonlySet<keyof UpdateNodeParams> = new Set([
  ...EXCERPT_NULLABLE_KEYS,
  'structureClass',
  'preferredSide',
]);

const SMALL_BG_COLOR_SUBTREE_LIMIT = 64;

function applyPatchToDraftNode(
  state: MindMapStoreState,
  node: MindMapNode,
  patch: UpdateNodeParams,
  patchKeys: readonly string[],
  preserveBlankedRanges?: boolean,
): void {
  // 文本变更时对挖空区间做编辑重映射（替代旧「一改就全清」）；
  // 无法映射（区间文本被改写/删除）的区间被丢弃，全部失效才清除。
  // 挖空前 commit 文本走 preserveBlankedRanges 原样保留。
  if (
    patch.text !== undefined &&
    patch.text !== node.text &&
    !preserveBlankedRanges
  ) {
    if (node.blankedRanges?.length) {
      const prevRanges = mergeRanges(
        validateRanges(node.blankedRanges, node.text.length),
      );
      const remapped = remapRangesAfterTextEdit(
        node.text,
        patch.text,
        prevRanges,
      );
      if (remapped.length === 0) {
        delete node.blankedRanges;
        delete state.revealedBlanks[node.id];
      } else {
        node.blankedRanges = remapped;
        // 区间数变化时索引不再可靠，丢弃揭示状态；数目不变则保留
        if (remapped.length !== prevRanges.length) {
          delete state.revealedBlanks[node.id];
        }
      }
    }
  }

  for (const key of patchKeys as Array<keyof UpdateNodeParams>) {
    const value = patch[key];
    const record = node as unknown as Record<string, unknown>;
    if (value === undefined || (value === null && NULLABLE_PATCH_KEYS.has(key))) {
      delete record[key];
    } else {
      record[key] = value;
    }
  }

  if (patchKeys.some((key) => EXCERPT_NULLABLE_KEYS.has(key as keyof UpdateNodeParams))) {
    normalizeNodeExcerptFields(node);
  }
}

function areShallowObjectsEqual(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i];
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!Object.is(a[k], b[k])) return false;
  }
  return true;
}

function isPatchRedundantOnReadOnlyNode(
  node: MindMapNode,
  patch: UpdateNodeParams,
  patchKeys: readonly string[],
): boolean {
  if (patchKeys.length === 0) return true;
  const record = node as unknown as Record<string, unknown>;
  for (const key of patchKeys as Array<keyof UpdateNodeParams>) {
    const nextVal = patch[key];
    if (nextVal === undefined || (nextVal === null && NULLABLE_PATCH_KEYS.has(key))) {
      if (key in record && record[key] !== undefined) return false;
      continue;
    }
    if (EXCERPT_NULLABLE_KEYS.has(key)) {
      return false;
    }
    if (
      key === 'style' &&
      nextVal &&
      typeof nextVal === 'object' &&
      node.style &&
      typeof node.style === 'object'
    ) {
      if (
        !areShallowObjectsEqual(
          node.style as unknown as Record<string, unknown>,
          nextVal as unknown as Record<string, unknown>,
        )
      ) {
        return false;
      }
      continue;
    }
    if (!Object.is(record[key], nextVal)) {
      return false;
    }
  }
  return true;
}

function syncSmallSubtreeAnchorBgColorsImmediately(
  mindmapId: string | null,
  root: MindMapNode,
  styleId: string,
  targetNodeId: string,
): void {
  if (!mindmapId) return;
  const target = getCachedNodeIndex(root).nodeById.get(targetNodeId);
  if (!target) return;

  const anchoredNodes: MindMapNode[] = [];
  const stack: MindMapNode[] = [target];
  let visited = 0;
  while (stack.length > 0) {
    const current = stack.pop()!;
    visited += 1;
    if (visited > SMALL_BG_COLOR_SUBTREE_LIMIT) {
      return;
    }
    if ((current.anchors && current.anchors.length > 0) || (current.excerpts && current.excerpts.length > 0)) {
      anchoredNodes.push(current);
    }
    for (let i = current.children.length - 1; i >= 0; i -= 1) {
      stack.push(current.children[i]);
    }
  }

  for (const anchored of anchoredNodes) {
    upsertNodeAnchorEdges(mindmapId, anchored, { root, styleId });
  }
}

export const createNodeEditSlice: MindMapSliceCreator<
  | 'updateNode'
  | 'updateNodesBatch'
  | 'addNode'
  | 'cancelNewNode'
  | 'duplicateNodes'
  | 'deleteNode'
  | 'deleteNodes'
  | 'moveNode'
  | 'moveNodes'
  | 'moveNodeBySiblingOffset'
  | 'toggleCollapse'
  | 'collapseAll'
  | 'expandAll'
  | 'collapseSubtree'
  | 'expandSubtree'
  | 'collapseToDepth'
  | 'indentNode'
  | 'indentNodes'
  | 'outdentNode'
  | 'outdentNodes'
> = (set, get, rt) => {
  const { applyMutation } = rt;

  // 新建到首次提交标题是一个编辑动作。以不可变历史对象为键，不跨撤销、重做或换文档。
  // 额外检查根引用，避免回滚期间发生的 skipHistory 改动。
  type History = MindMapStoreState['history'];
  const additions = new WeakMap<History, {
    nodeId: string;
    root: MindMapNode;
    previous: History;
    autoFoldedParent?: string;
  }>();
  const pendingAddition = (state: MindMapStoreState, nodeId: string) => {
    const added = additions.get(state.history);
    return added?.nodeId === nodeId && added.root === state.document.root ? added : null;
  };

  const scheduleDeferredInteropReconcile = (expectedMindmapId: string | null) => {
    if (!expectedMindmapId) return;
    scheduleMindMapInteropSync(expectedMindmapId, () => {
      const latest = get();
      if (!latest.mindmapId || latest.mindmapId !== expectedMindmapId) return;
      if (getNodeExcerptMetaMap(latest.document.root).size > 0) {
        syncMindMapAnchorEdges(latest.mindmapId, latest.document.root, { styleId: latest.styleId });
      }
      reconcileMindMapProjectedFlashcards(latest.mindmapId, latest.document.root);
    });
  };

  return {
    // 更新节点（patch 中显式 undefined 的键会 delete，便于移除任务 completed 等可选字段）
    updateNode: (nodeId: string, patch: UpdateNodeParams, options) => {
      const before = get();
      const beforeIndex = getCachedNodeIndex(before.document.root);
      const indexPath = resolveNodeIndexPath(beforeIndex, nodeId);
      if (!indexPath) return;

      // U5：文本/备注/样式补丁默认按「节点+字段集」合并 history，
      // 连续打字/连点样式不再逐击键占用 undo 步；结构性字段（collapsed 等）不合并
      const patchKeys = Object.keys(patch).sort();
      const firstTitle = before.editingNodeId === nodeId && patchKeys.length === 1 &&
        patchKeys[0] === 'text' && pendingAddition(before, nodeId) !== null;
      if (firstTitle) additions.delete(before.history);
      const autoCoalescible =
        patchKeys.length > 0 &&
        patchKeys.every(
          (key) => key === 'text' || key === 'note' || key === 'cardNote' || key === 'style',
        );
      const coalesceKey =
        options?.coalesceKey !== undefined
          ? options.coalesceKey
          : autoCoalescible
            ? `update:${nodeId}:${patchKeys.join(',')}`
            : null;

      applyMutation((state) => {
        const node = getNodeAtIndexPath(state.document.root, indexPath);
        if (node && node.id === nodeId) {
          applyPatchToDraftNode(state, node, patch, patchKeys, options?.preserveBlankedRanges);
        }
      }, { ...options, coalesceKey, skipHistory: firstTitle || options?.skipHistory });

      const after = get();
      if (!after.mindmapId) return;

      const touchesAnchors =
        patchKeys.includes('anchors') || patchKeys.includes('excerpts');
      const touchesFlashcardToggle = patchKeys.includes('isFlashcard');
      const touchesBgColor = Boolean(
        patch.style && typeof patch.style === 'object' && 'bgColor' in patch.style,
      );

      if (touchesAnchors || touchesFlashcardToggle) {
        cancelPendingMindMapInteropSync(after.mindmapId);
        if (touchesAnchors) {
          syncMindMapAnchorEdges(after.mindmapId, after.document.root, { styleId: after.styleId });
        }
        reconcileMindMapProjectedFlashcards(after.mindmapId, after.document.root);
        return;
      }

      if (touchesBgColor) {
        syncSmallSubtreeAnchorBgColorsImmediately(
          after.mindmapId,
          after.document.root,
          after.styleId,
          nodeId,
        );
      }

      scheduleDeferredInteropReconcile(after.mindmapId);
    },

    // 批量更新多个节点（单次 applyMutation、按索引路径 O(depth) 直达 Draft，绝不在 Draft 上全树 buildNodeIndex）
    updateNodesBatch: (
      updatesOrIds: ReadonlyArray<MindMapBatchNodeUpdate> | readonly string[],
      patchOrOptions?:
        | UpdateNodeParams
        | ((node: MindMapNode) => UpdateNodeParams | null | undefined)
        | UpdateNodesBatchOptions,
      maybeOptions?: UpdateNodesBatchOptions,
    ) => {
      if (!Array.isArray(updatesOrIds) || updatesOrIds.length === 0) return;

      const before = get();
      const treeIndex = getCachedNodeIndex(before.document.root);

      let resolvedOptions: UpdateNodesBatchOptions | undefined;
      const mergedByNodeId = new Map<string, UpdateNodeParams>();

      const firstItem = updatesOrIds[0];
      if (typeof firstItem === 'string') {
        const nodeIds = updatesOrIds as readonly string[];
        const builderOrPatch = patchOrOptions as
          | UpdateNodeParams
          | ((node: MindMapNode) => UpdateNodeParams | null | undefined);
        resolvedOptions = maybeOptions;
        if (!builderOrPatch) return;

        for (const nodeId of nodeIds) {
          const node = treeIndex.nodeById.get(nodeId);
          if (!node) continue;
          const computedPatch =
            typeof builderOrPatch === 'function' ? builderOrPatch(node) : builderOrPatch;
          if (!computedPatch) continue;
          const prevPatch = mergedByNodeId.get(nodeId);
          mergedByNodeId.set(nodeId, prevPatch ? { ...prevPatch, ...computedPatch } : computedPatch);
        }
      } else {
        const entries = updatesOrIds as ReadonlyArray<MindMapBatchNodeUpdate>;
        resolvedOptions = patchOrOptions as UpdateNodesBatchOptions | undefined;
        for (const entry of entries) {
          if (!entry?.nodeId || !entry.patch) continue;
          if (!treeIndex.nodeById.has(entry.nodeId)) continue;
          const prevPatch = mergedByNodeId.get(entry.nodeId);
          mergedByNodeId.set(
            entry.nodeId,
            prevPatch ? { ...prevPatch, ...entry.patch } : entry.patch,
          );
        }
      }

      if (mergedByNodeId.size === 0) return;

      const plans: Array<{
        nodeId: string;
        indexPath: number[];
        patch: UpdateNodeParams;
        patchKeys: string[];
      }> = [];
      let hasImmediateInteropKeys = false;

      for (const [nodeId, patch] of mergedByNodeId) {
        const readOnlyNode = treeIndex.nodeById.get(nodeId);
        if (!readOnlyNode) continue;
        const patchKeys = Object.keys(patch).sort();
        if (isPatchRedundantOnReadOnlyNode(readOnlyNode, patch, patchKeys)) continue;
        const indexPath = resolveNodeIndexPath(treeIndex, nodeId);
        if (!indexPath) continue;
        if (
          patchKeys.includes('anchors') ||
          patchKeys.includes('excerpts') ||
          patchKeys.includes('isFlashcard')
        ) {
          hasImmediateInteropKeys = true;
        }
        plans.push({ nodeId, indexPath, patch, patchKeys });
      }

      if (plans.length === 0) return;

      applyMutation((state) => {
        for (let i = 0; i < plans.length; i += 1) {
          const plan = plans[i];
          const node = getNodeAtIndexPath(state.document.root, plan.indexPath);
          if (node && node.id === plan.nodeId) {
            applyPatchToDraftNode(
              state,
              node,
              plan.patch,
              plan.patchKeys,
              resolvedOptions?.preserveBlankedRanges,
            );
          }
        }
      }, resolvedOptions);

      const after = get();
      if (!after.mindmapId) return;

      if (hasImmediateInteropKeys) {
        cancelPendingMindMapInteropSync(after.mindmapId);
        syncMindMapAnchorEdges(after.mindmapId, after.document.root, { styleId: after.styleId });
        reconcileMindMapProjectedFlashcards(after.mindmapId, after.document.root);
      } else {
        scheduleDeferredInteropReconcile(after.mindmapId);
      }
    },

    // 添加节点（前端深度与节点数限制）
    addNode: (parentId: string, index?: number) => {
      const state = get();
      const treeIndex = getCachedNodeIndex(state.document.root);

      // 深度限制（O(1) 命中缓存索引）
      const parentDepth = treeIndex.depthById.get(parentId) ?? -1;
      if (parentDepth < 0 || parentDepth >= MAX_MINDMAP_DEPTH - 1) {
        if (parentDepth >= 0) {
          showGlobalNotification('warning', i18next.t('store.depthExceeded', { ns: 'mindmap' }));
        }
        return '';
      }

      // 节点数限制
      if (treeIndex.totalCount >= MAX_MINDMAP_NODES) {
        showGlobalNotification('warning', i18next.t('store.nodeCountExceeded', { ns: 'mindmap' }));
        return '';
      }

      const parentPath = resolveNodeIndexPath(treeIndex, parentId);
      if (!parentPath) return '';

      const newId = `node_${nanoid(10)}`;
      const autoFoldedParent = rt.autoFoldedNodeIds.has(parentId) ? parentId : undefined;
      const newNode: MindMapNode = {
        id: newId,
        text: '',
        children: [],
      };
      applyMutation((s) => {
        const parent = getNodeAtIndexPath(s.document.root, parentPath);
        if (parent && parent.id === parentId) {
          // 折叠父下新建时自动展开，避免节点存在但不可见
          if (parent.collapsed) {
            parent.collapsed = false;
            rt.autoFoldedNodeIds.delete(parent.id);
          }
          const insertIndex = index ?? parent.children.length;
          parent.children.splice(insertIndex, 0, newNode);
          s.focusedNodeId = newId;
          s.selection = [newId];
          s.selectionAnchorId = newId;
        }
      });

      const after = get();
      // 连续建点时只保留当前一步，避免先前的历史对象被串联保留。
      additions.delete(state.history);
      additions.set(after.history, { nodeId: newId, root: after.document.root, previous: state.history, autoFoldedParent });
      return newId;
    },

    cancelNewNode: (nodeId) => {
      const current = get();
      const added = pendingAddition(current, nodeId);
      const entry = current.history.past[current.history.past.length - 1];
      if (!added || !entry) return;
      additions.delete(current.history);
      if (added.autoFoldedParent) rt.autoFoldedNodeIds.add(added.autoFoldedParent);
      applyMutation((state) => {
        state.document.root = entry.document.root;
        state.history = added.previous;
        delete state.measuredNodeHeights[nodeId];
        rt.restoreUiSnapshot(state, entry);
      }, { skipHistory: true });
    },

    // 复制节点（在原位置后插入深拷贝；全部重新生成 id；单 history 步）
    duplicateNodes: (nodeIds: string[]) => {
      const { document } = get();
      const normalizedIds = collectTopLevelNodeIds(document.root, nodeIds, {
        excludeRoot: true,
      });
      if (normalizedIds.length === 0) return null;

      const treeIndex = getCachedNodeIndex(document.root);
      const sources = normalizedIds
        .map((id) => treeIndex.nodeById.get(id))
        .filter((node): node is MindMapNode => Boolean(node));
      if (sources.length !== normalizedIds.length) return null;

      const pendingCount = sources.reduce((sum, node) => sum + countNodes(node), 0);
      if (treeIndex.totalCount + pendingCount > MAX_MINDMAP_NODES) {
        showGlobalNotification('warning', i18next.t('store.nodeCountExceeded', { ns: 'mindmap' }));
        return null;
      }

      const usedIds = new Set(treeIndex.nodeById.keys());
      const nextNodeId = () => {
        let id = `node_${nanoid(10)}`;
        while (usedIds.has(id)) id = `node_${nanoid(10)}`;
        usedIds.add(id);
        return id;
      };
      // JSON 克隆深拷贝 style/refs/blankedRanges 等嵌套对象，再全量重生成 id
      const regenerateIds = (node: MindMapNode): MindMapNode => ({
        ...node,
        id: nextNodeId(),
        children: node.children.map(regenerateIds),
      });
      const plans: Array<{ sourceId: string; parentId: string; clone: MindMapNode }> = [];
      const parentIdSet = new Set<string>();
      for (let i = 0; i < normalizedIds.length; i += 1) {
        const sourceId = normalizedIds[i];
        const parent = treeIndex.parentById.get(sourceId);
        if (!parent) continue;
        parentIdSet.add(parent.id);
        plans.push({
          sourceId,
          parentId: parent.id,
          clone: regenerateIds(deepCloneNode(sources[i])),
        });
      }
      if (plans.length === 0) return null;

      const steinerAncestors = collectSteinerAncestorIds(treeIndex, parentIdSet);
      const newIds: string[] = [];
      applyMutation((state) => {
        const liveParents = resolveDraftNodesById(
          state.document.root,
          parentIdSet,
          steinerAncestors,
        );
        for (const plan of plans) {
          const liveParent = liveParents.get(plan.parentId);
          if (!liveParent) continue;
          const sourceIndex = liveParent.children.findIndex(
            (child) => child.id === plan.sourceId,
          );
          if (sourceIndex === -1) continue;
          liveParent.children.splice(sourceIndex + 1, 0, plan.clone);
          newIds.push(plan.clone.id);
        }
        if (newIds.length > 0) {
          state.focusedNodeId = newIds[0];
          state.selection = [...newIds];
          state.selectionAnchorId = newIds[0];
        }
      });

      if (newIds.length > 0) {
        const after = get();
        syncMindMapAnchorEdges(after.mindmapId, after.document.root, { styleId: after.styleId });
        reconcileMindMapProjectedFlashcards(after.mindmapId, after.document.root);
      }

      return newIds.length > 0 ? newIds : null;
    },

    // 删除节点
    deleteNode: (nodeId: string) => {
      get().deleteNodes([nodeId]);
    },

    deleteNodes: (nodeIds: string[]) => {
      const { document } = get();
      const normalizedIds = collectTopLevelNodeIds(document.root, nodeIds, { excludeRoot: true });
      if (normalizedIds.length === 0) return;

      const treeIndex = getCachedNodeIndex(document.root);
      const removedIds = collectNodeAndDescendantIds(document.root, normalizedIds);

      let nextFocusedNodeId = document.root.id;
      for (const nodeId of normalizedIds) {
        const parent = treeIndex.parentById.get(nodeId);
        if (parent) {
          nextFocusedNodeId = parent.id;
          break;
        }
      }

      const removeIdSet = new Set(normalizedIds);
      applyMutation((state) => {
        removeNodesById(state.document.root, removeIdSet);
        afterRemoveNodes(state, removedIds, nextFocusedNodeId);
      });

      const after = get();
      syncMindMapAnchorEdges(after.mindmapId, after.document.root, { styleId: after.styleId });
      reconcileMindMapProjectedFlashcards(after.mindmapId, after.document.root);
    },

    // 移动节点
    moveNode: (nodeId: string, newParentId: string, index: number) => {
      get().moveNodes([nodeId], newParentId, index);
    },

    moveNodes: (nodeIds: string[], newParentId: string, index: number) => {
      const { document } = get();
      const normalizedIds = collectTopLevelNodeIds(document.root, nodeIds, {
        excludeRoot: true,
      });
      if (normalizedIds.length === 0) return false;

      const treeIndex = getCachedNodeIndex(document.root);
      const nextParent = treeIndex.nodeById.get(newParentId);
      const nextParentDepth = treeIndex.depthById.get(newParentId);
      if (!nextParent || nextParentDepth === undefined) return false;

      const lookupIds = new Set<string>([newParentId]);
      const sourceParentIds: string[] = [];
      // 大纲拖入悬停时预展开的深层分支，释放时与移动一并展开祖先，撤销一并还原。
      const revealIds: string[] = [];
      for (let node: MindMapNode | undefined = nextParent; node; node = treeIndex.parentById.get(node.id) ?? undefined) {
        if (node.collapsed) {
          revealIds.push(node.id);
          lookupIds.add(node.id);
        }
      }
      for (const nodeId of normalizedIds) {
        let currentId: string | null = newParentId;
        while (currentId) {
          if (currentId === nodeId) return false;
          currentId = treeIndex.parentById.get(currentId)?.id ?? null;
        }
        const node = treeIndex.nodeById.get(nodeId);
        if (!node || nextParentDepth + 1 + getSubtreeHeight(node) >= MAX_MINDMAP_DEPTH) {
          showGlobalNotification('warning', i18next.t('store.depthExceeded', { ns: 'mindmap' }));
          return false;
        }
        lookupIds.add(nodeId);
        const srcParent = treeIndex.parentById.get(nodeId);
        if (srcParent) {
          lookupIds.add(srcParent.id);
          sourceParentIds.push(srcParent.id);
        }
      }

      const requestedIndex = Math.max(0, Math.floor(index));
      let removedBeforeTarget = 0;
      for (const nodeId of normalizedIds) {
        const parent = treeIndex.parentById.get(nodeId);
        if (parent?.id !== newParentId) continue;
        const sourceIndex = treeIndex.indexById.get(nodeId) ?? -1;
        if (sourceIndex >= 0 && sourceIndex < requestedIndex) removedBeforeTarget += 1;
      }
      const adjustedIndex = requestedIndex - removedBeforeTarget;
      const steinerAncestors = collectSteinerAncestorIds(treeIndex, lookupIds);

      let moved = false;
      applyMutation((state) => {
        const liveNodes = resolveDraftNodesById(state.document.root, lookupIds, steinerAncestors);
        const movingNodes = normalizedIds.flatMap((nodeId) => {
          const node = liveNodes.get(nodeId);
          return node ? [node] : [];
        });
        if (movingNodes.length !== normalizedIds.length) return;

        const movingIdSet = new Set(normalizedIds);
        const touchedParents = new Set<MindMapNode>();
        for (const parentId of sourceParentIds) {
          const parent = liveNodes.get(parentId);
          if (parent) touchedParents.add(parent);
        }
        for (const parent of touchedParents) {
          parent.children = parent.children.filter((child) => !movingIdSet.has(child.id));
        }

        const liveNextParent = liveNodes.get(newParentId);
        if (!liveNextParent) return;
        const boundedIndex = Math.max(
          0,
          Math.min(adjustedIndex, liveNextParent.children.length),
        );
        liveNextParent.children.splice(boundedIndex, 0, ...movingNodes);
        for (const id of revealIds) {
          const node = liveNodes.get(id);
          if (node) node.collapsed = false;
          rt.autoFoldedNodeIds.delete(id);
        }
        reconcileSummariesWithTree(state.document);
        moved = true;
      });

      if (moved) {
        const after = get();
        syncMindMapAnchorEdges(after.mindmapId, after.document.root, { styleId: after.styleId });
        reconcileMindMapProjectedFlashcards(after.mindmapId, after.document.root);
      }
      return moved;
    },

    // 兄弟节点原子上下调序（Alt+Shift+ArrowUp/ArrowDown，99.9%+ 结构共享，单步 Undo）
    moveNodeBySiblingOffset: (nodeId: string, offset: -1 | 1) => {
      if (!nodeId || (offset !== -1 && offset !== 1)) return false;
      const { document } = get();
      if (nodeId === document.root.id) return false;

      const treeIndex = getCachedNodeIndex(document.root);
      const parent = treeIndex.parentById.get(nodeId);
      const currentIndex = treeIndex.indexById.get(nodeId);
      if (!parent || currentIndex === undefined || currentIndex < 0) return false;

      const targetIndex = currentIndex + offset;
      if (targetIndex < 0 || targetIndex >= parent.children.length) return false;

      const parentPath = resolveNodeIndexPath(treeIndex, parent.id);
      if (!parentPath) return false;

      let moved = false;
      applyMutation((state) => {
        const liveParent = getNodeAtIndexPath(state.document.root, parentPath);
        if (!liveParent || liveParent.id !== parent.id) return;
        const fromIdx = liveParent.children.findIndex((child) => child.id === nodeId);
        if (fromIdx < 0) return;
        const toIdx = fromIdx + offset;
        if (toIdx < 0 || toIdx >= liveParent.children.length) return;
        const [movedNode] = liveParent.children.splice(fromIdx, 1);
        liveParent.children.splice(toIdx, 0, movedNode);
        reconcileSummariesWithTree(state.document);
        moved = true;
      });

      if (moved) {
        scheduleDeferredInteropReconcile(get().mindmapId);
      }
      return moved;
    },

    // 切换折叠
    toggleCollapse: (nodeId: string, options) => {
      const beforeIndex = getCachedNodeIndex(get().document.root);
      const indexPath = resolveNodeIndexPath(beforeIndex, nodeId);
      if (!indexPath) return;

      rt.autoFoldedNodeIds.delete(nodeId);
      applyMutation((state) => {
        const node = getNodeAtIndexPath(state.document.root, indexPath);
        if (node && node.id === nodeId) {
          node.collapsed = !node.collapsed;
        }
      }, options);
    },

    collapseAll: () => {
      const { document } = get();
      const treeIndex = getCachedNodeIndex(document.root);
      const toCollapseIds = new Set<string>();
      const toExpandIds = new Set<string>();

      traverseDFS(document.root, (node, parent) => {
        const shouldCollapse = parent !== null && node.children.length > 0;
        if (shouldCollapse) {
          if (node.collapsed !== true) toCollapseIds.add(node.id);
        } else if (node.collapsed === true) {
          toExpandIds.add(node.id);
        }
      });

      rt.autoFoldedNodeIds.clear();
      if (toCollapseIds.size === 0 && toExpandIds.size === 0) return;

      const changedIds = new Set<string>([...toCollapseIds, ...toExpandIds]);
      const steinerAncestors = collectSteinerAncestorIds(treeIndex, changedIds);

      applyMutation((state) => {
        const liveNodes = resolveDraftNodesById(state.document.root, changedIds, steinerAncestors);
        for (const id of toCollapseIds) {
          const node = liveNodes.get(id);
          if (node) node.collapsed = true;
        }
        for (const id of toExpandIds) {
          const node = liveNodes.get(id);
          if (node) node.collapsed = false;
        }
      });
    },

    expandAll: () => {
      const { document } = get();
      const treeIndex = getCachedNodeIndex(document.root);
      const toExpandIds = new Set<string>();

      traverseDFS(document.root, (node) => {
        // 仅展开真正折叠的节点，绝不向叶子或已展开节点写入 collapsed = false（保护全部 WeakMap 结构共享缓存）
        if (node.collapsed === true) {
          toExpandIds.add(node.id);
        }
      });

      rt.autoFoldedNodeIds.clear();
      if (toExpandIds.size === 0) return;

      const steinerAncestors = collectSteinerAncestorIds(treeIndex, toExpandIds);
      applyMutation((state) => {
        const liveNodes = resolveDraftNodesById(state.document.root, toExpandIds, steinerAncestors);
        for (const id of toExpandIds) {
          const node = liveNodes.get(id);
          if (node) node.collapsed = false;
        }
      });
    },

    // 折叠整个子树（单 history 步；替代 UI 层 forEach toggleCollapse + skipHistory 拼事务）
    collapseSubtree: (nodeId: string) => {
      const { document } = get();
      const treeIndex = getCachedNodeIndex(document.root);
      const targetReadOnly = treeIndex.nodeById.get(nodeId);
      if (!targetReadOnly) return;

      const isDocRoot = nodeId === document.root.id;
      const toCollapseIds = new Set<string>();
      traverseDFS(targetReadOnly, (node) => {
        if (isDocRoot && node.id === nodeId) return;
        if (node.children.length > 0) {
          rt.autoFoldedNodeIds.delete(node.id);
          if (node.collapsed !== true) {
            toCollapseIds.add(node.id);
          }
        }
      });
      if (toCollapseIds.size === 0) return;

      const steinerAncestors = collectSteinerAncestorIds(treeIndex, toCollapseIds);
      applyMutation((state) => {
        const liveNodes = resolveDraftNodesById(state.document.root, toCollapseIds, steinerAncestors);
        for (const id of toCollapseIds) {
          const node = liveNodes.get(id);
          if (node) node.collapsed = true;
        }
      });
    },

    // 展开整个子树（单 history 步）
    expandSubtree: (nodeId: string) => {
      const { document } = get();
      const treeIndex = getCachedNodeIndex(document.root);
      const targetReadOnly = treeIndex.nodeById.get(nodeId);
      if (!targetReadOnly) return;

      const toExpandIds = new Set<string>();
      traverseDFS(targetReadOnly, (node) => {
        rt.autoFoldedNodeIds.delete(node.id);
        if (node.collapsed === true) {
          toExpandIds.add(node.id);
        }
      });
      if (toExpandIds.size === 0) return;

      const steinerAncestors = collectSteinerAncestorIds(treeIndex, toExpandIds);
      applyMutation((state) => {
        const liveNodes = resolveDraftNodesById(state.document.root, toExpandIds, steinerAncestors);
        for (const id of toExpandIds) {
          const node = liveNodes.get(id);
          if (node) node.collapsed = false;
        }
      });
    },

    collapseToDepth: (depth: number) => {
      const targetDepth = Math.max(0, Math.floor(depth));
      const { document } = get();
      const treeIndex = getCachedNodeIndex(document.root);
      const toCollapseIds = new Set<string>();
      const toExpandIds = new Set<string>();

      traverseDFS(document.root, (node, _parent, _index, currentDepth) => {
        const shouldCollapse = currentDepth >= targetDepth && node.children.length > 0;
        if (shouldCollapse) {
          if (node.collapsed !== true) toCollapseIds.add(node.id);
        } else if (node.collapsed === true) {
          toExpandIds.add(node.id);
        }
      });

      rt.autoFoldedNodeIds.clear();
      if (toCollapseIds.size === 0 && toExpandIds.size === 0) return;

      const changedIds = new Set<string>([...toCollapseIds, ...toExpandIds]);
      const steinerAncestors = collectSteinerAncestorIds(treeIndex, changedIds);
      applyMutation((state) => {
        const liveNodes = resolveDraftNodesById(state.document.root, changedIds, steinerAncestors);
        for (const id of toCollapseIds) {
          const node = liveNodes.get(id);
          if (node) node.collapsed = true;
        }
        for (const id of toExpandIds) {
          const node = liveNodes.get(id);
          if (node) node.collapsed = false;
        }
      });
    },

    // 缩进节点
    indentNode: (nodeId: string) => {
      get().indentNodes([nodeId]);
    },

    indentNodes: (nodeIds: string[]) => {
      const { document } = get();
      const normalizedIds = collectTopLevelNodeIds(document.root, nodeIds, {
        excludeRoot: true,
      });
      if (normalizedIds.length === 0) return;

      const selectedIds = new Set(normalizedIds);
      const treeIndex = getCachedNodeIndex(document.root);

      const plans: Array<{ parentId: string; targetId: string; nodeIds: string[] }> = [];
      const lookupIds = new Set<string>();
      let exceedsDepth = false;
      traverseDFS(document.root, (parent) => {
        let index = 0;
        while (index < parent.children.length) {
          if (!selectedIds.has(parent.children[index].id)) {
            index += 1;
            continue;
          }
          const start = index;
          const blockIds: string[] = [];
          while (index < parent.children.length && selectedIds.has(parent.children[index].id)) {
            blockIds.push(parent.children[index].id);
            index += 1;
          }
          if (start === 0) continue;

          const target = parent.children[start - 1];
          const targetDepth = treeIndex.depthById.get(target.id) ?? -1;
          const blockFits = blockIds.every((id) => {
            const node = treeIndex.nodeById.get(id);
            return node && targetDepth + 1 + getSubtreeHeight(node) < MAX_MINDMAP_DEPTH;
          });
          if (!blockFits) {
            exceedsDepth = true;
            continue;
          }
          lookupIds.add(parent.id);
          lookupIds.add(target.id);
          plans.push({ parentId: parent.id, targetId: target.id, nodeIds: blockIds });
        }
      });

      if (exceedsDepth) {
        showGlobalNotification('warning', i18next.t('store.depthExceeded', { ns: 'mindmap' }));
        return;
      }
      if (plans.length === 0) return;

      const steinerAncestors = collectSteinerAncestorIds(treeIndex, lookupIds);
      applyMutation((state) => {
        const liveNodeById = resolveDraftNodesById(state.document.root, lookupIds, steinerAncestors);
        for (const plan of plans) {
          const parent = liveNodeById.get(plan.parentId);
          const target = liveNodeById.get(plan.targetId);
          if (!parent || !target) continue;
          const movingIds = new Set(plan.nodeIds);
          const movingNodes = parent.children.filter((child) => movingIds.has(child.id));
          if (movingNodes.length === 0) continue;
          parent.children = parent.children.filter((child) => !movingIds.has(child.id));
          target.children.push(...movingNodes);
          if (target.collapsed === true) {
            target.collapsed = false;
            rt.autoFoldedNodeIds.delete(target.id);
          }
        }
        reconcileSummariesWithTree(state.document);
      });
      const after = get();
      syncMindMapAnchorEdges(after.mindmapId, after.document.root, { styleId: after.styleId });
      reconcileMindMapProjectedFlashcards(after.mindmapId, after.document.root);
    },

    // 反缩进节点
    outdentNode: (nodeId: string) => {
      get().outdentNodes([nodeId]);
    },

    outdentNodes: (nodeIds: string[]) => {
      const { document } = get();
      const normalizedIds = collectTopLevelNodeIds(document.root, nodeIds, {
        excludeRoot: true,
      });
      if (normalizedIds.length === 0) return;

      const treeIndex = getCachedNodeIndex(document.root);
      const selectedIds = new Set(normalizedIds);
      const lookupIds = new Set<string>();
      const plans: Array<{
        parentId: string;
        grandParentId: string;
        nodeIds: string[];
        /** 反缩进语义：原后续同级被最后一个反缩进节点收养为子树 */
        adoptIds: string[];
      }> = [];
      const visit = (parent: MindMapNode, grandParent: MindMapNode | null) => {
        if (grandParent) {
          const movingIds = parent.children
            .filter((child) => selectedIds.has(child.id))
            .map((child) => child.id);
          if (movingIds.length > 0) {
            let lastSelectedIndex = -1;
            parent.children.forEach((child, index) => {
              if (selectedIds.has(child.id)) lastSelectedIndex = index;
            });
            const adoptIds = parent.children
              .slice(lastSelectedIndex + 1)
              .filter((child) => !selectedIds.has(child.id))
              .map((child) => child.id);
            lookupIds.add(parent.id);
            lookupIds.add(grandParent.id);
            plans.push({
              parentId: parent.id,
              grandParentId: grandParent.id,
              nodeIds: movingIds,
              adoptIds,
            });
          }
        }
        for (const child of parent.children) visit(child, parent);
      };
      visit(document.root, null);
      if (plans.length === 0) return;

      const steinerAncestors = collectSteinerAncestorIds(treeIndex, lookupIds);
      applyMutation((state) => {
        const liveNodeById = resolveDraftNodesById(state.document.root, lookupIds, steinerAncestors);
        for (const plan of plans) {
          const parent = liveNodeById.get(plan.parentId);
          const grandParent = liveNodeById.get(plan.grandParentId);
          if (!parent || !grandParent) continue;
          const movingIds = new Set(plan.nodeIds);
          const movingNodes = parent.children.filter((child) => movingIds.has(child.id));
          if (movingNodes.length === 0) continue;

          // 收养后续同级：深度不变（parent+1 → grandParent+2），无需重查深度限制
          const adoptIdSet = new Set(plan.adoptIds);
          const adoptedNodes = parent.children.filter((child) => adoptIdSet.has(child.id));

          parent.children = parent.children.filter(
            (child) => !movingIds.has(child.id) && !adoptIdSet.has(child.id),
          );
          const parentIndex = grandParent.children.findIndex((child) => child.id === parent.id);
          if (parentIndex < 0) {
            // 目标位置丢失时回滚本计划的收养，避免节点凭空消失
            parent.children.push(...adoptedNodes);
            continue;
          }
          grandParent.children.splice(parentIndex + 1, 0, ...movingNodes);

          if (adoptedNodes.length > 0) {
            const adopter = movingNodes[movingNodes.length - 1];
            adopter.children.push(...adoptedNodes);
            if (adopter.collapsed === true) adopter.collapsed = false;
          }
        }
        reconcileSummariesWithTree(state.document);
      });
      const after = get();
      syncMindMapAnchorEdges(after.mindmapId, after.document.root, { styleId: after.styleId });
      reconcileMindMapProjectedFlashcards(after.mindmapId, after.document.root);
    },
  };
};
