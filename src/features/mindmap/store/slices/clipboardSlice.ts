/**
 * mindmapStore slice：复制/剪切/粘贴（节点、多行文本、Markdown 列表）。
 */

import { nanoid } from 'nanoid';
import i18next from 'i18next';
import type { MindMapAssociation, MindMapNode, MindMapSummaryBrace } from '../../types';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { findNodeById, findParentNode } from '../../utils/node/find';
import { splitBlankRanges } from '../../utils/node/blankRanges';
import { collectTopLevelNodeIds } from '../../utils/node/traverse';
import { markdownListToNodes } from '../../utils/pasteMarkdown';
import {
  MAX_MINDMAP_DEPTH,
  MAX_MINDMAP_NODES,
  getNodeDepth,
  countNodes,
  getSubtreeHeight,
  getCachedNodeIndex,
  collectNodeAndDescendantIds,
  removeNodesById,
  afterRemoveNodes,
  deepCloneNode,
  resolveDraftBlankRanges,
} from '../mindmapStoreHelpers';
import { syncMindMapAnchorEdges } from '../../utils/excerptIngest';
import { reconcileMindMapProjectedFlashcards } from '../../interop/mindmapCardProjection';
import type { MindMapStoreState } from '../mindmapStoreTypes';
import type { MindMapSliceCreator } from '../mindmapStoreRuntime';

type Clipboard = NonNullable<MindMapStoreState['clipboard']>;

function selectPastedRoots(state: MindMapStoreState, roots: MindMapNode[]) {
  state.selection = roots.map(node => node.id);
  state.selectionAnchorId = roots[0].id;
  state.focusedNodeId = roots[0].id;
}

export const createClipboardSlice: MindMapSliceCreator<
  | 'copyNodes'
  | 'cutNodes'
  | 'pasteNodes'
  | 'pasteTextChildren'
  | 'pasteMarkdownChildren'
> = (set, get, rt) => {
  const { applyMutation } = rt;

  // 只有当前实例自己生成的剪贴板可携带图内关系。外部结构化载荷不继承本图的身份。
  const relations = new WeakMap<Clipboard, {
    generation: number;
    mindmapId: string | null;
    ids: Set<string>;
    associations: MindMapAssociation[];
    summaries: MindMapSummaryBrace[];
  }>();

  function writeNodes(nodeIds: string[], operation: Clipboard['sourceOperation']) {
    const { document, mindmapId } = get();
    const cutting = operation === 'cut';
    const roots = collectTopLevelNodeIds(document.root, nodeIds, { excludeRoot: cutting });
    if (!roots.length) return;
    const index = getCachedNodeIndex(document.root);
    const ids = collectNodeAndDescendantIds(document.root, roots);
    const clipboard: Clipboard = {
      nodes: roots.map(id => deepCloneNode(index.nodeById.get(id)!)),
      sourceOperation: operation,
      copiedAt: Date.now(),
    };
    relations.set(clipboard, {
      generation: rt.documentGeneration,
      mindmapId,
      ids,
      associations: document.associations?.filter(a => ids.has(a.source) || ids.has(a.target)) ?? [],
      summaries: document.summaries?.filter(s => ids.has(s.startChildId) && ids.has(s.endChildId)) ?? [],
    });
    if (!cutting) {
      set(state => { state.clipboard = clipboard; });
      return;
    }
    const parentId = index.parentById.get(roots[0])?.id ?? document.root.id;
    applyMutation(state => {
      state.clipboard = clipboard;
      removeNodesById(state.document.root, new Set(roots));
      afterRemoveNodes(state, ids, parentId);
    });
    const after = get();
    syncMindMapAnchorEdges(after.mindmapId, after.document.root, { styleId: after.styleId });
  }

  return {
    copyNodes: nodeIds => writeNodes(nodeIds, 'copy'),
    cutNodes: nodeIds => writeNodes(nodeIds, 'cut'),

    pasteNodes: (targetId: string, mode: 'child' | 'sibling-after' = 'child') => {
      const { clipboard, document } = get();
      if (!clipboard || clipboard.nodes.length === 0) return;

      // C4：sibling-after 贴到 target 的父节点内、target 之后；target 为根时回退为 child
      const siblingParent =
        mode === 'sibling-after' ? findParentNode(document.root, targetId) : null;
      const effectiveMode: 'child' | 'sibling-after' =
        mode === 'sibling-after' && siblingParent ? 'sibling-after' : 'child';
      const insertParentId = effectiveMode === 'sibling-after' ? siblingParent!.id : targetId;

      const parentDepth = getNodeDepth(document.root, insertParentId);
      if (parentDepth < 0) return;
      const pendingCount = clipboard.nodes.reduce((sum, node) => sum + countNodes(node), 0);
      if (countNodes(document.root) + pendingCount > MAX_MINDMAP_NODES) {
        showGlobalNotification('warning', i18next.t('store.nodeCountExceeded', { ns: 'mindmap' }));
        return;
      }
      const pendingHeight = Math.max(...clipboard.nodes.map(getSubtreeHeight));
      if (parentDepth + 1 + pendingHeight >= MAX_MINDMAP_DEPTH) {
        showGlobalNotification('warning', i18next.t('store.depthExceeded', { ns: 'mindmap' }));
        return;
      }

      const usedIds = new Set(getCachedNodeIndex(document.root).nodeById.keys());
      const source = relations.get(clipboard);
      const clearClipboard = clipboard.sourceOperation === 'cut';
      // 撤销剪切后再粘贴时原节点仍然存在，整棵森林必须作为独立副本插入。
      const move = clearClipboard && source?.generation === rt.documentGeneration
        && source.mindmapId === get().mindmapId && !Array.from(source.ids).some(id => usedIds.has(id));
      const pastedIds = new Map<string, string>();
      function assignIds(node: MindMapNode) {
        const original = node.id;
        if (!move) {
          do { node.id = `node_${nanoid(10)}`; } while (usedIds.has(node.id));
        }
        usedIds.add(node.id);
        pastedIds.set(original, node.id);
        node.children.forEach(assignIds);
      }
      const forest = clipboard.nodes.map(deepCloneNode);
      forest.forEach(assignIds);

      applyMutation((state) => {
        const parentNode = findNodeById(state.document.root, insertParentId);
        if (!parentNode) return;
        if (effectiveMode === 'sibling-after') {
          const targetIndex = parentNode.children.findIndex((child) => child.id === targetId);
          const insertAt = targetIndex >= 0 ? targetIndex + 1 : parentNode.children.length;
          parentNode.children.splice(insertAt, 0, ...forest);
        } else {
          // 与 addNode 一致：折叠父下粘贴时自动展开，避免节点存在但不可见
          if (parentNode.collapsed === true) {
            parentNode.collapsed = false;
            rt.autoFoldedNodeIds.delete(parentNode.id);
          }
          parentNode.children.push(...forest);
        }
        // 移动恢复仍有两端的关联线；复制只保留副本内部的连线，避免改动原图。
        for (const edge of source?.associations ?? []) {
          const from = pastedIds.get(edge.source) ?? (move ? edge.source : null);
          const to = pastedIds.get(edge.target) ?? (move ? edge.target : null);
          if (!from || !to || !usedIds.has(from) || !usedIds.has(to)) continue;
          (state.document.associations ??= []).push({
            ...edge, id: move ? edge.id : `assoc_${nanoid(10)}`, source: from, target: to,
          });
        }
        for (const brace of source?.summaries ?? []) {
          const start = pastedIds.get(brace.startChildId);
          const end = pastedIds.get(brace.endChildId);
          if (!start || !end) continue;
          (state.document.summaries ??= []).push({
            ...brace, id: move ? brace.id : `summary_${nanoid(10)}`,
            parentId: pastedIds.get(brace.parentId) ?? parentNode.id,
            startChildId: start, endChildId: end,
          });
        }
        selectPastedRoots(state, forest);
        if (clearClipboard) state.clipboard = null;
      });

      const after = get();
      syncMindMapAnchorEdges(after.mindmapId, after.document.root, { styleId: after.styleId });
      reconcileMindMapProjectedFlashcards(after.mindmapId, after.document.root);
    },

    pasteTextChildren: (targetId: string, lines: string[]) => {
      const texts = lines.map((line) => line.trim()).filter(Boolean);
      if (texts.length === 0) return;

      const { document } = get();
      const parentDepth = getNodeDepth(document.root, targetId);
      if (parentDepth < 0) return;
      if (parentDepth + 1 >= MAX_MINDMAP_DEPTH) {
        showGlobalNotification('warning', i18next.t('store.depthExceeded', { ns: 'mindmap' }));
        return;
      }
      if (countNodes(document.root) + texts.length > MAX_MINDMAP_NODES) {
        showGlobalNotification('warning', i18next.t('store.nodeCountExceeded', { ns: 'mindmap' }));
        return;
      }

      const usedIds = new Set(getCachedNodeIndex(document.root).nodeById.keys());
      const nodes = texts.map((text) => {
        let id = `node_${nanoid(10)}`;
        while (usedIds.has(id)) id = `node_${nanoid(10)}`;
        usedIds.add(id);
        return { id, text, children: [] } satisfies MindMapNode;
      });

      applyMutation((state) => {
        const parentNode = findNodeById(state.document.root, targetId);
        if (!parentNode) return;
        // 与 addNode 一致：折叠父下粘贴时自动展开
        if (parentNode.collapsed === true) {
          parentNode.collapsed = false;
          rt.autoFoldedNodeIds.delete(parentNode.id);
        }
        parentNode.children.push(...nodes);
        selectPastedRoots(state, nodes);
      });
    },

    pasteMarkdownChildren: (targetId, markdown, options) => {
      let forest: MindMapNode[];
      try {
        forest = markdownListToNodes(markdown);
      } catch (error) {
        console.error('[MindMapStore] pasteMarkdownChildren parse failed:', error);
        showGlobalNotification('warning', i18next.t('clipboard.pasteParseFailed', { ns: 'mindmap' }));
        return;
      }
      if (forest.length === 0) return;

      const { document } = get();
      // C0.2：'sibling-after' 把森林插到 targetId 之后同级；target 为根时回退为 child
      const siblingParent =
        options?.position === 'sibling-after'
          ? findParentNode(document.root, targetId)
          : null;
      const effectivePosition: 'child' | 'sibling-after' =
        options?.position === 'sibling-after' && siblingParent
          ? 'sibling-after'
          : 'child';
      const insertParentId =
        effectivePosition === 'sibling-after' ? siblingParent!.id : targetId;
      const parentDepth = getNodeDepth(document.root, insertParentId);
      if (parentDepth < 0) return;

      const totalNodes = countNodes(document.root);
      const trailing = options?.trailingText;
      const pendingCount = forest.reduce((sum, n) => sum + countNodes(n), trailing ? 1 : 0);

      if (totalNodes + pendingCount > MAX_MINDMAP_NODES) {
        showGlobalNotification('warning', i18next.t('store.nodeCountExceeded', { ns: 'mindmap' }));
        return;
      }

      const maxExtraDepth = (nodes: MindMapNode[], depth = 1): number => {
        let max = depth;
        for (const n of nodes) {
          if (n.children.length > 0) {
            max = Math.max(max, maxExtraDepth(n.children, depth + 1));
          } else {
            max = Math.max(max, depth);
          }
        }
        return max;
      };
      if (parentDepth + maxExtraDepth(forest) >= MAX_MINDMAP_DEPTH) {
        showGlobalNotification('warning', i18next.t('store.depthExceeded', { ns: 'mindmap' }));
        return;
      }

      applyMutation((state) => {
        const targetNode = findNodeById(state.document.root, targetId);
        if (!targetNode) return;

        // 先完成所有校验，拆分和插入共用一份撤销快照。
        const title = options?.currentText ?? targetNode.text;
        let suffix: MindMapNode | undefined;
        if (trailing) {
          const { left, right } = splitBlankRanges(
            resolveDraftBlankRanges(targetNode, title + trailing), title.length,
          );
          suffix = { id: `node_${nanoid(10)}`, text: trailing, children: [] };
          if (right.length) suffix.blankedRanges = right;
          if (left.length) targetNode.blankedRanges = left;
          else delete targetNode.blankedRanges;
        } else if (title !== targetNode.text) {
          delete targetNode.blankedRanges;
        }
        if (trailing || title !== targetNode.text) {
          targetNode.text = title;
          delete state.revealedBlanks[targetId];
        }

        if (effectivePosition === 'sibling-after') {
          const liveParent = findParentNode(state.document.root, targetId);
          if (!liveParent) return;
          const targetIndex = liveParent.children.findIndex(
            (child) => child.id === targetId,
          );
          const insertAt =
            targetIndex >= 0 ? targetIndex + 1 : liveParent.children.length;
          liveParent.children.splice(insertAt, 0, ...forest);
          if (suffix) liveParent.children.splice(insertAt + forest.length, 0, suffix);
        } else {
          // 与 addNode 一致：折叠父下粘贴时自动展开
          if (targetNode.collapsed === true) {
            targetNode.collapsed = false;
            rt.autoFoldedNodeIds.delete(targetNode.id);
          }
          if (suffix) targetNode.children.unshift(suffix);
          targetNode.children.push(...forest);
        }
        selectPastedRoots(state, forest);
      });
    },
  };
};
