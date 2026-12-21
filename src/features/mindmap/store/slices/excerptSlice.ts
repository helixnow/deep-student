/**
 * mindmapStore slice：摘录入图与知识汇聚中枢（MarginNote 5 式学习流，W08 + C7 §3）。
 *
 * 涵盖：
 * 1. 待整理池（Staging Tray）：暂存、归入选中节点、拖拽上树、移除与清空（全单步 Cmd+Z）；
 * 2. 复合摘录卡片（Compound Excerpt Card）：多源摘录槽（excerpts[]）、个人批注（cardNote）、展开态；
 * 3. 双热区原子入图（Merge vs Child）：每次入图只走一次 applyMutation；
 * 4. 归纳总结大括号 `}`（Summary Braces）：同父兄弟区间创建、改名、调整范围与删除；
 * 5. 节点一键闪卡投影（isFlashcard）与分支矿物语义色反向广播。
 */

import { nanoid } from 'nanoid';
import i18next from 'i18next';
import type { ExcerptDragPayload, SemanticAnchor } from '@/ui-kernel/contracts/interop';
import type { MindMapNode, MindMapSummaryBrace } from '../../types';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { findNodeById } from '../../utils/node/find';
import {
  appendExcerptImage,
  appendExcerptNote,
  appendExcerptQuote,
  appendExcerptSlot,
  buildExcerptSlotFromPayload,
  buildExcerptsBatchTree,
  buildStagingExcerptFromPayload,
  distillExcerpt,
  extractVerbatimExcerptText,
  hasExplicitAutoExcerptTarget,
  resolveAutoExcerptParent,
  resolveExcerptPlacement,
  stagingExcerptToDragPayload,
  syncMindMapAnchorEdges,
  upsertNodeAnchorEdges,
  upsertNodesAnchorEdges,
  type IngestExcerptBatchOptions,
  type IngestExcerptOptions,
} from '../../utils/excerptIngest';
import {
  dedupeSemanticAnchors,
  safeSerializeAnchor,
  sanitizeCardNote,
} from '../../utils/nodeAnchors';
import {
  resolveSiblingRangeForSummary,
  sanitizeSummaryLabel,
} from '../../utils/summaryBraces';
import { reconcileMindMapProjectedFlashcards } from '../../interop/mindmapCardProjection';
import {
  MAX_MINDMAP_DEPTH,
  MAX_MINDMAP_NODES,
  countNodes,
  getCachedNodeIndex,
  getNodeAtIndexPath,
  resolveNodeIndexPath,
} from '../mindmapStoreHelpers';
import type { MindMapSliceCreator } from '../mindmapStoreRuntime';

/** 入场标记保留时长：--mm-agent-enter-ms(260ms) + 余量，之后自动清除 */
const EXCERPT_ENTERING_CLEAR_MS = 700;
/** 合并高亮保留时长：--mm-agent-updated-ms(900ms) + 余量 */
const EXCERPT_UPDATED_CLEAR_MS = 1100;

export const createExcerptSlice: MindMapSliceCreator<
  | 'ingestExcerpt'
  | 'ingestExcerptsBatch'
  | 'ingestAutoExcerpt'
  | 'stageExcerpt'
  | 'commitStagingExcerpt'
  | 'removeStagingExcerpt'
  | 'clearStagingExcerpts'
  | 'appendNodeAnchor'
  | 'removeNodeAnchor'
  | 'removeNodeExcerptSlot'
  | 'setNodeCardNote'
  | 'toggleNodeExpandedCard'
  | 'toggleNodeFlashcard'
  | 'addSummaryBrace'
  | 'updateSummaryBrace'
  | 'setSummaryBraceRange'
  | 'removeSummaryBrace'
> = (_set, get, rt) => {
  const { applyMutation } = rt;

  const scheduleFlagsClear = (nodeIds: readonly string[], kind: 'entering' | 'updated') => {
    if (nodeIds.length === 0) return;
    setTimeout(() => {
      const state = get();
      if (kind === 'entering') {
        const pending = nodeIds.filter((id) => state.agentEnteringIds.has(id));
        if (pending.length > 0) state.clearAgentEntering(pending);
      } else {
        const pending = nodeIds.filter((id) => state.agentUpdatedIds.has(id));
        if (pending.length > 0) state.clearAgentUpdated(pending);
      }
    }, kind === 'entering' ? EXCERPT_ENTERING_CLEAR_MS : EXCERPT_UPDATED_CLEAR_MS);
  };

  const removeStagedEntryInDraft = (
    doc: { stagingExcerpts?: Array<{ id: string }> },
    stagingId: string | undefined,
  ) => {
    if (!stagingId || !doc.stagingExcerpts?.length) return;
    doc.stagingExcerpts = doc.stagingExcerpts.filter((item) => item.id !== stagingId);
    if (doc.stagingExcerpts.length === 0) {
      delete doc.stagingExcerpts;
    }
  };

  const ingestExcerptInternal = (
    payload: ExcerptDragPayload,
    options: IngestExcerptOptions,
    removeStagingId?: string,
  ): string | null => {
    const before = get();
    if (before.reciteMode) return null;
    const placement = resolveExcerptPlacement(before.document.root, options, {
      viewRootId: before.viewRootId,
      maxDepth: MAX_MINDMAP_DEPTH,
    });
    if (!placement) return null;

    const distilled = distillExcerpt(payload, {
      regionDefaultTitle: i18next.t('mn5.regionExcerptDefaultTitle', { ns: 'mindmap' }),
    });
    const slot = buildExcerptSlotFromPayload(payload, distilled);
    const readOnlyIndex = getCachedNodeIndex(before.document.root);

    if (placement.kind === 'merge') {
      const mergePath = resolveNodeIndexPath(readOnlyIndex, placement.nodeId);
      if (!mergePath) return null;
      let merged = false;
      applyMutation(
        (state) => {
          const node =
            getNodeAtIndexPath(state.document.root, mergePath) ??
            findNodeById(state.document.root, placement.nodeId);
          if (!node) return;
          removeStagedEntryInDraft(state.document, removeStagingId);
          node.anchors = dedupeSemanticAnchors(node.anchors, [payload.anchor]);
          node.excerpts = appendExcerptSlot(node.excerpts, slot);
          if (node.excerpts.length >= 2 && node.isExpandedCard === undefined) {
            node.isExpandedCard = true;
          }
          if (!node.text.trim()) {
            node.text = distilled.text;
            const quote = distilled.excerptQuote
              ? appendExcerptQuote(node.excerptQuote, distilled.excerptQuote)
              : node.excerptQuote;
            if (quote) node.excerptQuote = quote;
            if (distilled.note) {
              const mergedNote = appendExcerptNote(node.note, distilled.note);
              if (mergedNote) node.note = mergedNote;
            }
          } else {
            const rawIncoming = extractVerbatimExcerptText(payload.text ?? '') || distilled.text;
            const quote = appendExcerptQuote(node.excerptQuote, rawIncoming);
            if (quote) node.excerptQuote = quote;
            if (distilled.note) {
              const mergedNote = appendExcerptNote(node.note, distilled.note);
              if (mergedNote) node.note = mergedNote;
            }
          }
          if (distilled.imageAssetId && !node.imageAssetId) {
            node.imageAssetId = distilled.imageAssetId;
          }
          const images = appendExcerptImage(node.images, distilled.image);
          if (images) node.images = images;
          const nextUpdated = new Set(state.agentUpdatedIds);
          nextUpdated.add(placement.nodeId);
          state.agentUpdatedIds = nextUpdated;
          merged = true;
        },
        { coalesceKey: null },
      );
      if (!merged) return null;
      const after = get();
      scheduleFlagsClear([placement.nodeId], 'updated');
      const updatedNode = getCachedNodeIndex(after.document.root).nodeById.get(placement.nodeId);
      upsertNodeAnchorEdges(after.mindmapId, updatedNode, {
        root: after.document.root,
        styleId: after.styleId,
      });
      reconcileMindMapProjectedFlashcards(after.mindmapId, after.document.root);
      return placement.nodeId;
    }

    if (countNodes(before.document.root) >= MAX_MINDMAP_NODES) {
      showGlobalNotification('warning', i18next.t('store.nodeCountExceeded', { ns: 'mindmap' }));
      return null;
    }

    const parentPath = resolveNodeIndexPath(readOnlyIndex, placement.parentId);
    if (!parentPath) return null;

    const newNode: MindMapNode = {
      id: `node_${nanoid(10)}`,
      text: distilled.text,
      ...(distilled.note ? { note: distilled.note } : {}),
      children: [],
      anchors: [payload.anchor],
      excerpts: [slot],
      ...(distilled.excerptQuote ? { excerptQuote: distilled.excerptQuote } : {}),
      ...(distilled.imageAssetId ? { imageAssetId: distilled.imageAssetId } : {}),
      ...(distilled.image ? { images: [distilled.image] } : {}),
    };

    let inserted = false;
    applyMutation(
      (state) => {
        const parent =
          getNodeAtIndexPath(state.document.root, parentPath) ??
          findNodeById(state.document.root, placement.parentId);
        if (!parent) return;
        removeStagedEntryInDraft(state.document, removeStagingId);
        if (parent.collapsed) parent.collapsed = false;
        const index = Math.max(0, Math.min(placement.index, parent.children.length));
        parent.children.splice(index, 0, newNode);
        state.focusedNodeId = newNode.id;
        state.selection = [];
        state.selectionAnchorId = null;
        state.lastExcerptContext = { parentId: parent.id, createdId: newNode.id };
        // 与焦点、入场动画同一提交写入，避免二次 set() 广播
        const nextEntering = new Set(state.agentEnteringIds);
        nextEntering.add(newNode.id);
        state.agentEnteringIds = nextEntering;
        state.excerptRevealRequest = {
          nodeId: newNode.id,
          nonce: (state.excerptRevealRequest?.nonce ?? 0) + 1,
        };
        inserted = true;
      },
      { coalesceKey: null },
    );
    if (!inserted) return null;

    const after = get();
    scheduleFlagsClear([newNode.id], 'entering');
    upsertNodeAnchorEdges(after.mindmapId, newNode, {
      root: after.document.root,
      styleId: after.styleId,
    });
    reconcileMindMapProjectedFlashcards(after.mindmapId, after.document.root);
    return newNode.id;
  };

  const ingestExcerptsBatch = (
    payloads: readonly ExcerptDragPayload[],
    options?: IngestExcerptBatchOptions,
  ): string[] => {
    if (!Array.isArray(payloads) || payloads.length === 0) return [];
    const before = get();
    if (before.reciteMode) return [];

    const resolvedMode = options?.mode ?? 'child';
    const resolvedTargetNodeId =
      resolvedMode === 'branch'
        ? undefined
        : (options?.targetNodeId ??
          resolveAutoExcerptParent(before.document.root, {
            focusedNodeId: before.focusedNodeId,
            selection: before.selection,
            viewRootId: before.viewRootId,
            lastExcerptContext: before.lastExcerptContext,
          }));

    const batchResult = buildExcerptsBatchTree(
      before.document.root,
      payloads,
      {
        ...options,
        mode: resolvedMode,
        targetNodeId: resolvedTargetNodeId,
      },
      {
        viewRootId: before.viewRootId,
        maxDepth: MAX_MINDMAP_DEPTH,
        maxNodes: MAX_MINDMAP_NODES,
        regionDefaultTitle: i18next.t('mn5.regionExcerptDefaultTitle', { ns: 'mindmap' }),
      },
    );

    if (batchResult.truncatedByLimitCount > 0) {
      showGlobalNotification('warning', i18next.t('store.nodeCountExceeded', { ns: 'mindmap' }));
    }
    if (!batchResult.changed || batchResult.affectedNodeIds.length === 0) {
      return [];
    }

    const { createdNodeIds, mergedNodeId, affectedNodeIds, parentId } = batchResult;
    const primaryRevealId = createdNodeIds[0] ?? mergedNodeId!;
    const lastCreatedId = createdNodeIds[createdNodeIds.length - 1];

    // 单次 Store set() 提交：历史栈仅推入 1 步，画布布局仅重算 1 次，未变子树保持严格结构共享
    applyMutation(
      (state) => {
        state.document.root = batchResult.root;
        if (lastCreatedId) {
          state.focusedNodeId = lastCreatedId;
          state.selection = createdNodeIds.length > 1 ? [...createdNodeIds] : [];
          state.selectionAnchorId = createdNodeIds.length > 1 ? createdNodeIds[0] : null;
          if (parentId) {
            state.lastExcerptContext = { parentId, createdId: lastCreatedId };
          }
          state.excerptRevealRequest = {
            nodeId: primaryRevealId,
            nonce: (state.excerptRevealRequest?.nonce ?? 0) + 1,
          };
          const nextEntering = new Set(state.agentEnteringIds);
          for (let i = 0; i < createdNodeIds.length; i += 1) {
            nextEntering.add(createdNodeIds[i]);
          }
          state.agentEnteringIds = nextEntering;
        }
        if (mergedNodeId) {
          const nextUpdated = new Set(state.agentUpdatedIds);
          nextUpdated.add(mergedNodeId);
          state.agentUpdatedIds = nextUpdated;
        }
      },
      { coalesceKey: null },
    );

    const after = get();
    if (createdNodeIds.length > 0) {
      scheduleFlagsClear(createdNodeIds, 'entering');
    }
    if (mergedNodeId) {
      scheduleFlagsClear([mergedNodeId], 'updated');
    }

    const afterIndex = getCachedNodeIndex(after.document.root);
    const affectedNodes = affectedNodeIds.map((id) => afterIndex.nodeById.get(id));
    upsertNodesAnchorEdges(after.mindmapId, affectedNodes, {
      root: after.document.root,
      styleId: after.styleId,
    });
    reconcileMindMapProjectedFlashcards(after.mindmapId, after.document.root);
    return affectedNodeIds;
  };

  const stageExcerpt = (payload: ExcerptDragPayload): string | null => {
    const before = get();
    if (before.reciteMode) return null;
    const existing = before.document.stagingExcerpts ?? [];
    const dup = existing.find(
      (item) =>
        item.anchorUri === payload.anchorUri &&
        item.text.trim() === payload.text.trim() &&
        (item.imageDataUrl ?? '') === (payload.imageDataUrl ?? ''),
    );
    if (dup) {
      before.setStagingTrayOpen(true);
      return dup.id;
    }

    const staged = buildStagingExcerptFromPayload(payload, {
      regionDefaultTitle: i18next.t('mn5.regionExcerptDefaultTitle', { ns: 'mindmap' }),
    });
    applyMutation(
      (state) => {
        if (!state.document.stagingExcerpts) {
          state.document.stagingExcerpts = [];
        }
        state.document.stagingExcerpts.push(staged);
        state.stagingTrayOpen = true;
      },
      { coalesceKey: null },
    );
    return staged.id;
  };

  return {
    ingestExcerpt: (payload, options) => ingestExcerptInternal(payload, options),

    ingestExcerptsBatch,

    stageExcerpt,

    ingestAutoExcerpt: (payload: ExcerptDragPayload) => {
      const state = get();
      if (state.reciteMode) return null;
      const selectionContext = {
        focusedNodeId: state.focusedNodeId,
        selection: state.selection,
        viewRootId: state.viewRootId,
        lastExcerptContext: state.lastExcerptContext,
      };
      if (
        state.excerptIntakeMode === 'staging' ||
        !hasExplicitAutoExcerptTarget(state.document.root, selectionContext)
      ) {
        return stageExcerpt(payload);
      }
      const targetNodeId = resolveAutoExcerptParent(state.document.root, selectionContext);
      return ingestExcerptInternal(payload, { mode: 'child', targetNodeId });
    },

    commitStagingExcerpt: (stagingId: string, options?: IngestExcerptOptions) => {
      const state = get();
      if (state.reciteMode) return null;
      const item = state.document.stagingExcerpts?.find((entry) => entry.id === stagingId);
      if (!item) return null;
      const payload = stagingExcerptToDragPayload(item);
      if (!payload) return null;

      const resolvedOptions: IngestExcerptOptions = options ?? {
        mode: 'child',
        targetNodeId: resolveAutoExcerptParent(state.document.root, {
          focusedNodeId: state.focusedNodeId,
          selection: state.selection,
          viewRootId: state.viewRootId,
          lastExcerptContext: state.lastExcerptContext,
        }),
      };
      return ingestExcerptInternal(payload, resolvedOptions, stagingId);
    },

    removeStagingExcerpt: (stagingId: string) => {
      const state = get();
      if (!state.document.stagingExcerpts?.some((entry) => entry.id === stagingId)) return;
      applyMutation(
        (draft) => {
          removeStagedEntryInDraft(draft.document, stagingId);
        },
        { coalesceKey: null },
      );
    },

    clearStagingExcerpts: () => {
      const state = get();
      if (!state.document.stagingExcerpts?.length) return;
      applyMutation(
        (draft) => {
          delete draft.document.stagingExcerpts;
        },
        { coalesceKey: null },
      );
    },

    appendNodeAnchor: (nodeId: string, anchor: SemanticAnchor) => {
      if (!safeSerializeAnchor(anchor)) return;
      const node = findNodeById(get().document.root, nodeId);
      if (!node) return;
      const next = dedupeSemanticAnchors(node.anchors, [anchor]);
      if (next.length === (node.anchors?.length ?? 0)) return;
      applyMutation(
        (state) => {
          const live = findNodeById(state.document.root, nodeId);
          if (live) live.anchors = next;
        },
        { coalesceKey: null },
      );
      const after = get();
      upsertNodeAnchorEdges(
        after.mindmapId,
        findNodeById(after.document.root, nodeId),
        { root: after.document.root, styleId: after.styleId },
      );
      reconcileMindMapProjectedFlashcards(after.mindmapId, after.document.root);
    },

    removeNodeAnchor: (nodeId: string, anchorUri: string) => {
      const node = findNodeById(get().document.root, nodeId);
      if (!node) return;
      const nextAnchors = (node.anchors ?? []).filter(
        (anchor) => safeSerializeAnchor(anchor) !== anchorUri,
      );
      const nextSlots = (node.excerpts ?? []).filter(
        (slot) => safeSerializeAnchor(slot.anchor) !== anchorUri,
      );
      const anchorsChanged = nextAnchors.length !== (node.anchors?.length ?? 0);
      const slotsChanged = nextSlots.length !== (node.excerpts?.length ?? 0);
      if (!anchorsChanged && !slotsChanged) return;

      applyMutation(
        (state) => {
          const live = findNodeById(state.document.root, nodeId);
          if (!live) return;
          if (nextAnchors.length > 0) live.anchors = nextAnchors;
          else delete live.anchors;
          if (nextSlots.length > 0) live.excerpts = nextSlots;
          else delete live.excerpts;
        },
        { coalesceKey: null },
      );
      const after = get();
      syncMindMapAnchorEdges(after.mindmapId, after.document.root, { styleId: after.styleId });
      reconcileMindMapProjectedFlashcards(after.mindmapId, after.document.root);
    },

    removeNodeExcerptSlot: (nodeId: string, slotId: string) => {
      const node = findNodeById(get().document.root, nodeId);
      if (!node?.excerpts?.length) return;
      const removedSlot = node.excerpts.find((slot) => slot.id === slotId);
      if (!removedSlot) return;
      const nextSlots = node.excerpts.filter((slot) => slot.id !== slotId);
      const removedUri = safeSerializeAnchor(removedSlot.anchor);
      const uriStillUsed =
        removedUri != null &&
        nextSlots.some((slot) => safeSerializeAnchor(slot.anchor) === removedUri);

      applyMutation(
        (state) => {
          const live = findNodeById(state.document.root, nodeId);
          if (!live) return;
          if (nextSlots.length > 0) live.excerpts = nextSlots;
          else delete live.excerpts;
          if (removedUri && !uriStillUsed && live.anchors?.length) {
            const nextAnchors = live.anchors.filter(
              (anchor) => safeSerializeAnchor(anchor) !== removedUri,
            );
            if (nextAnchors.length > 0) live.anchors = nextAnchors;
            else delete live.anchors;
          }
        },
        { coalesceKey: null },
      );
      const after = get();
      syncMindMapAnchorEdges(after.mindmapId, after.document.root, { styleId: after.styleId });
      reconcileMindMapProjectedFlashcards(after.mindmapId, after.document.root);
    },

    setNodeCardNote: (nodeId: string, cardNote: string | undefined) => {
      const node = findNodeById(get().document.root, nodeId);
      if (!node) return;
      const cleaned = sanitizeCardNote(cardNote);
      if (cleaned === node.cardNote) return;
      applyMutation(
        (state) => {
          const live = findNodeById(state.document.root, nodeId);
          if (!live) return;
          if (cleaned) live.cardNote = cleaned;
          else delete live.cardNote;
        },
        { coalesceKey: `cardNote:${nodeId}` },
      );
      const after = get();
      reconcileMindMapProjectedFlashcards(after.mindmapId, after.document.root);
    },

    toggleNodeExpandedCard: (nodeId: string, expanded?: boolean) => {
      const node = findNodeById(get().document.root, nodeId);
      if (!node) return;
      const current = node.isExpandedCard ?? (node.excerpts?.length ?? 0) >= 2;
      const next = expanded ?? !current;
      if (node.isExpandedCard === next) return;
      applyMutation(
        (state) => {
          const live = findNodeById(state.document.root, nodeId);
          if (live) live.isExpandedCard = next;
        },
        { coalesceKey: `cardExpand:${nodeId}` },
      );
    },

    toggleNodeFlashcard: (nodeId: string, enabled?: boolean) => {
      const node = findNodeById(get().document.root, nodeId);
      if (!node) return false;
      const next = enabled ?? !(node.isFlashcard === true);
      if ((node.isFlashcard === true) === next) return next;
      applyMutation(
        (state) => {
          const live = findNodeById(state.document.root, nodeId);
          if (!live) return;
          if (next) live.isFlashcard = true;
          else delete live.isFlashcard;
        },
        { coalesceKey: null },
      );
      const after = get();
      reconcileMindMapProjectedFlashcards(after.mindmapId, after.document.root);
      return next;
    },

    addSummaryBrace: (nodeIds?: readonly string[], label?: string) => {
      const state = get();
      if (state.reciteMode) return null;
      const candidateIds = nodeIds ?? state.selection;
      const range = resolveSiblingRangeForSummary(state.document.root, candidateIds);
      if (!range) return null;

      const defaultLabel = i18next.t('mn5.summaryDefaultLabel', { ns: 'mindmap' });
      const resolvedLabel = sanitizeSummaryLabel(label, defaultLabel);

      const existing = state.document.summaries?.find(
        (item) =>
          item.parentId === range.parentId &&
          item.startChildId === range.startChildId &&
          item.endChildId === range.endChildId,
      );
      if (existing) {
        if (label !== undefined && sanitizeSummaryLabel(label, existing.label) !== existing.label) {
          applyMutation(
            (draft) => {
              const live = draft.document.summaries?.find((s) => s.id === existing.id);
              if (live) live.label = sanitizeSummaryLabel(label, existing.label);
            },
            { coalesceKey: null },
          );
        }
        return existing.id;
      }

      const summary: MindMapSummaryBrace = {
        id: `summary_${nanoid(10)}`,
        parentId: range.parentId,
        startChildId: range.startChildId,
        endChildId: range.endChildId,
        label: resolvedLabel,
      };
      applyMutation(
        (draft) => {
          if (!draft.document.summaries) {
            draft.document.summaries = [];
          }
          draft.document.summaries.push(summary);
        },
        { coalesceKey: null },
      );
      return summary.id;
    },

    updateSummaryBrace: (id: string, label: string) => {
      const existing = get().document.summaries?.find((item) => item.id === id);
      if (!existing) return;
      const nextLabel = sanitizeSummaryLabel(label, '');
      if (nextLabel === existing.label) return;
      applyMutation(
        (draft) => {
          const live = draft.document.summaries?.find((item) => item.id === id);
          if (live) live.label = nextLabel;
        },
        { coalesceKey: `summary:${id}` },
      );
    },

    setSummaryBraceRange: (id, startChildId, endChildId) => {
      const { document, reciteMode, isExporting } = get();
      const current = document.summaries?.find((item) => item.id === id);
      if (!current || reciteMode || isExporting) return false;
      // 确认时重新按当前树校验，避免打开选择器后端点已被移动或删除。
      const range = resolveSiblingRangeForSummary(document.root, [startChildId, endChildId]);
      if (!range || range.parentId !== current.parentId || range.startChildId !== startChildId) return false;
      if (document.summaries?.some((item) =>
        item.parentId === current.parentId && item.startChildId === startChildId && item.endChildId === endChildId
      )) return false;

      applyMutation((draft) => {
        const live = draft.document.summaries?.find((item) => item.id === id);
        if (live) {
          live.startChildId = startChildId;
          live.endChildId = endChildId;
        }
      });
      return true;
    },

    removeSummaryBrace: (id: string) => {
      if (!get().document.summaries?.some((item) => item.id === id)) return;
      applyMutation(
        (draft) => {
          if (!draft.document.summaries) return;
          draft.document.summaries = draft.document.summaries.filter((item) => item.id !== id);
          if (draft.document.summaries.length === 0) {
            delete draft.document.summaries;
          }
        },
        { coalesceKey: null },
      );
    },
  };
};
