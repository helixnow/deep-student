/**
 * mindmapStore slice：导图生命周期：加载、新建、销毁、草稿清除、重置。
 */

import i18next from 'i18next';
import type { MindMapDocument, MindMapNode, LayoutDirection, EdgeType } from '../../types';
import * as api from '../../api/mindmapApi';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import {
  normalizeStyleId,
  createDefaultDocument,
  getCachedNodeIndex,
  areMindMapDocumentsEquivalent,
} from '../mindmapStoreHelpers';
import {
  readConflictSnapshot,
  readDraft,
  removeConflictSnapshot,
  writeConflictSnapshot,
} from '../mindmapDraftStorage';
import { normalizeSpacingTier } from './renderConfigSlice';
import {
  normalizeDocumentStagingExcerpts,
  normalizeTreeExcerptFields,
  treeHasExcerptFields,
} from '../../utils/nodeAnchors';
import { reconcileSummariesWithTree } from '../../utils/summaryBraces';
import {
  cancelPendingMindMapInteropSync,
  seedMindMapProjectedFlashcardsBaseline,
} from '../../interop/mindmapCardProjection';
import type { MindMapSliceCreator } from '../mindmapStoreRuntime';

const AUTO_FOLD_VISIBLE_THRESHOLD = 1500;
const AUTO_FOLD_MIN_DEPTH = 3;

/**
 * 大导图首开智能自动折叠扫描：
 * 仅当整棵树无任何手动 `collapsed === true` 节点且展开可见节点数 > 1500 时，
 * 在内存中将 `depth >= 3` 且带子节点的分支标记为 `collapsed = true`。
 * 返回触发自动折叠时的全树总节点数（未触发则返回 null）。
 */
function applySmartInitialAutoFoldIfNeeded(
  root: MindMapNode,
  outFoldedIds: Set<string>,
): number | null {
  let totalCount = 0;
  const deepBranches: MindMapNode[] = [];

  const stack = [{ node: root, depth: 0 }];

  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    // 已有手动折叠时保留原图，其余情况下总数即展开数。
    if (node.collapsed === true) return null;
    totalCount += 1;
    if (depth >= AUTO_FOLD_MIN_DEPTH && node.children.length > 0) {
      deepBranches.push(node);
    }
    for (let i = node.children.length - 1; i >= 0; i -= 1) {
      stack.push({ node: node.children[i], depth: depth + 1 });
    }
  }

  if (deepBranches.length === 0 || totalCount <= AUTO_FOLD_VISIBLE_THRESHOLD) {
    return null;
  }

  for (let i = 0; i < deepBranches.length; i += 1) {
    deepBranches[i].collapsed = true;
    outFoldedIds.add(deepBranches[i].id);
  }
  return totalCount;
}

export const createLifecycleSlice: MindMapSliceCreator<
  | 'loadMindMap'
  | 'createNewMindMap'
  | 'dismissAutoFoldNotice'
  | 'destroy'
  | 'clearDraft'
  | 'reset'
> = (set, get, rt) => {
  const { lastDraftByMindmap, clearPendingTimers, debounceSave } = rt;

  const preserveCurrentDraft = () => {
    rt.commitInlineEditor();
    const current = get();
    return !current.mindmapId || !current.isDirty || rt.persistDraftNow();
  };

  return {
    // 加载知识导图（修复: 完整重置所有状态字段）
    loadMindMap: async (mindmapId, opts) => {
      const initialState = get();
      const shouldPreserveEdits = () => {
        if (!opts?.preserveLocalChanges && opts?.conflictReloadVersion === undefined) return false;
        const current = get();
        // 冲突刷新允许已有的脏版本，但不能覆盖请求期间新增的编辑。
        return (opts.preserveLocalChanges && current.isDirty) || current.isSaving ||
          current.metadata !== initialState.metadata ||
          current.editingNodeId !== null || current.editingNoteNodeId !== null ||
          current.document !== initialState.document ||
          current._documentVersion !== (opts.conflictReloadVersion ?? initialState._documentVersion);
      };
      if (shouldPreserveEdits()) return;

      // 递增加载序列号，防止快速切换时旧请求覆盖新数据
      let seq: number;
      set((state) => {
        seq = ++state._loadSeq;
      });

      try {
        const [metadata, contentStr] = await Promise.all([
          api.getMindMap(mindmapId),
          api.getMindMapContent(mindmapId),
        ]);

        // 请求返回后检查序列号，若已有更新的请求发出则丢弃旧结果
        if (get()._loadSeq !== seq! || shouldPreserveEdits()) return;

        if (!metadata) {
          throw new Error(`MindMap not found: ${mindmapId}`);
        }

        let document: MindMapDocument;
        if (contentStr) {
          try {
            const parsed = JSON.parse(contentStr) as MindMapDocument;
            if (!parsed?.root || !parsed.root.id || !Array.isArray(parsed.root.children)) {
              throw new Error('Invalid mindmap document structure');
            }
            document = parsed;
          } catch (parseError) {
            throw new Error(i18next.t('store.contentCorrupted', { ns: 'mindmap', error: parseError instanceof Error ? parseError.message : 'parse error' }));
          }
        } else {
          document = createDefaultDocument(metadata.title);
        }

        // 请求失败或过期时仍要让旧图正常保存。确认可以替换后，先保全等待期间的最后输入。
        if (opts?.conflictReloadVersion === undefined && !opts?.preserveLocalChanges && !preserveCurrentDraft()) {
          // 本地配额用尽时，先尝试写回原图。两条通道都失败则保留原编辑器和重试定时器。
          await get().save({ source: 'auto' });
          if (get()._loadSeq !== seq!) return;
          if (!preserveCurrentDraft()) throw new Error(i18next.t('store.draftSaveFailed', { ns: 'mindmap' }));
          // 刚写回的内容比本次请求得到的同图快照新。
          if (get().mindmapId === mindmapId) return;
        }
        let recoveredDraft = false;
        const localDraft = readDraft(mindmapId);
        if (localDraft && !localDraft.compact && opts?.conflictReloadVersion === undefined) {
          if (localDraft.baseUpdatedAt !== undefined && localDraft.baseUpdatedAt === metadata.updatedAt) {
            document = localDraft.document;
            recoveredDraft = true;
          }
        }

        // 摘录与汇聚中枢字段清洗；旧文档无这些字段时零开销跳过
        if (treeHasExcerptFields(document.root)) normalizeTreeExcerptFields(document.root);
        normalizeDocumentStagingExcerpts(document);
        reconcileSummariesWithTree(document);

        clearPendingTimers();
        if (initialState.mindmapId && initialState.mindmapId !== mindmapId) {
          cancelPendingMindMapInteropSync(initialState.mindmapId);
        }
        cancelPendingMindMapInteropSync(mindmapId);
        rt.pendingSaveRequested = false;
        rt.documentGeneration += 1;
        rt.autoFoldedNodeIds.clear();
        // 重载后的新编辑草稿与尚未处理的旧冲突属于两个版本，可以同时存在。
        const persistedConflict = readConflictSnapshot(mindmapId);
        const hasValidPersistedConflict = Boolean(
          persistedConflict &&
            !areMindMapDocumentsEquivalent(persistedConflict.document, document),
        );
        const hasConflictDraft = Boolean(
          localDraft &&
            !recoveredDraft &&
            !areMindMapDocumentsEquivalent(localDraft.document, document),
        );
        const resolvedConflictSnapshot = hasValidPersistedConflict
          ? persistedConflict
          : hasConflictDraft && localDraft
            ? {
                mindmapId,
                document: localDraft.document,
                currentView: localDraft.currentView,
                focusedNodeId: localDraft.focusedNodeId,
                layoutId: localDraft.layoutId || 'tree',
                layoutDirection: localDraft.layoutDirection || 'right',
                styleId: normalizeStyleId(localDraft.styleId || 'default'),
                edgeType: localDraft.edgeType || 'bezier',
                spacingTier: normalizeSpacingTier(
                  localDraft.spacingTier ??
                    localDraft.document.meta?.renderConfig?.spacingTier,
                ),
                taperedEdges:
                  typeof localDraft.taperedEdges === 'boolean'
                    ? localDraft.taperedEdges
                    : typeof localDraft.document.meta?.renderConfig?.taperedEdges === 'boolean'
                      ? localDraft.document.meta.renderConfig.taperedEdges
                      : true,
              }
            : null;
        if (resolvedConflictSnapshot && !hasValidPersistedConflict) {
          writeConflictSnapshot(resolvedConflictSnapshot);
        }
        const autoFoldedInitialCount = recoveredDraft
          ? null
          : applySmartInitialAutoFoldIfNeeded(document.root, rt.autoFoldedNodeIds);
        const loadedNodeIndex = getCachedNodeIndex(document.root);
        set((state) => {
          state.mindmapId = mindmapId;
          state.metadata = metadata;
          state.document = document;
          state.conflictSnapshot = resolvedConflictSnapshot;
          if (!opts?.preserveViewports) {
            state.currentView =
              (recoveredDraft ? localDraft?.currentView : undefined) ||
              metadata.defaultView ||
              'mindmap';
          }
          const focusedNodeId = opts?.preserveViewports
            ? state.focusedNodeId
            : (recoveredDraft ? localDraft?.focusedNodeId : undefined) ||
              document.meta?.lastFocusId || null;
          state.focusedNodeId = focusedNodeId && loadedNodeIndex.nodeById.has(focusedNodeId)
            ? focusedNodeId
            : null;
          state.editingNodeId = null; // 修复: 重置编辑状态
          state.editingNoteNodeId = null;
          state.selection = [];
          state.selectionAnchorId = null;
          state.history = { past: [], future: [] };
          state.isDirty = recoveredDraft;
          state.isSaving = false; // 修复: 重置保存状态
          state.lastSavedAt = null; // 修复: 重置最后保存时间
          state._documentVersion = recoveredDraft ? 1 : 0;
          state.measuredNodeHeights = {};
          // P1-3: 恢复布局/样式配置（优先草稿 > 文档 meta > 默认值）
          const rc = recoveredDraft ? localDraft : undefined;
          const persistedRenderConfig = document.meta?.renderConfig;
          state.layoutId = rc?.layoutId || persistedRenderConfig?.layoutId || 'tree';
          state.layoutDirection = (rc?.layoutDirection || persistedRenderConfig?.direction || 'right') as LayoutDirection;
          state.styleId = normalizeStyleId(rc?.styleId || persistedRenderConfig?.styleId || 'default');
          state.edgeType = (rc?.edgeType || persistedRenderConfig?.edgeType || 'bezier') as EdgeType;
          state.spacingTier = normalizeSpacingTier(rc?.spacingTier ?? persistedRenderConfig?.spacingTier);
          const taperedEdges = rc?.taperedEdges ?? persistedRenderConfig?.taperedEdges;
          state.taperedEdges = typeof taperedEdges === 'boolean' ? taperedEdges : true;
          state.spotlightMode = false;
          state.autoFoldedInitialCount = autoFoldedInitialCount;
          // 修复: 重置搜索状态
          state.searchQuery = '';
          state.searchOptions = {};
          state.searchResults = [];
          state.currentSearchIndex = -1;
          // 修复: 重置背诵模式状态
          state.reciteMode = false;
          state.revealedBlanks = {};
          state.reciteSessionLog = {};
          state.reciteTarget = null;
          state.reciteReviewQueue = null;
          state.reciteReviewIndex = 0;
          // ACR 瞬态入场/退场/更新标记随文档重载清除
          state.agentEnteringIds = new Set();
          state.agentExitingIds = new Set();
          state.agentUpdatedIds = new Set();
          state.lastExcerptContext = null;
          state.excerptRevealRequest = null;
          state.stagingTrayOpen = Boolean(document.stagingExcerpts?.length);
          seedMindMapProjectedFlashcardsBaseline(mindmapId, document.root);
          // 分支专注 / 视口保真为会话级，换图时重置；
          // preserveViewports（外部 watch 静默重载）时保留视口与当前视图
          state.viewRootId = null;
          if (!opts?.preserveViewports) {
            state.viewports = {};
          }
          // hideCompleted / searchFilterMode 为会话级 UI 偏好，切换导图时保留
        });

        if (recoveredDraft) {
          lastDraftByMindmap.set(mindmapId, { version: 1, draftId: localDraft?.draftId });
          showGlobalNotification('info', i18next.t('store.draftRecovered', { ns: 'mindmap' }));
          debounceSave();
        } else {
          // 冲突刷新由 save 在确认落地后，按原写入 ID 清理匹配的草稿。
          if (opts?.conflictReloadVersion === undefined) lastDraftByMindmap.delete(mindmapId);
          if (get().conflictSnapshot) {
            showGlobalNotification('warning', i18next.t('store.conflictSnapshotKept', { ns: 'mindmap' }));
          }
        }
      } catch (error) {
        if (get()._loadSeq !== seq! || shouldPreserveEdits()) return;
        console.error('[MindMapStore] loadMindMap failed:', error);
        throw error;
      }
    },

    // 创建新知识导图（B13：重置字段与 loadMindMap / reset 对齐）
    createNewMindMap: async (title: string, folderId?: string) => {
      const seq = get()._loadSeq + 1;
      set({ _loadSeq: seq });
      const doc = createDefaultDocument(title);

      const result = await api.createMindMap({
        title,
        content: JSON.stringify(doc),
        defaultView: 'mindmap',
        folderId,
      });

      if (get()._loadSeq !== seq) return result.id;
      if (!preserveCurrentDraft()) {
        await get().save({ source: 'auto' });
        // 文件已创建。旧图仍无法保存时，和过期请求一样返回新 ID，保留当前编辑现场。
        if (get()._loadSeq !== seq || !preserveCurrentDraft()) return result.id;
      }
      rt.documentGeneration += 1;
      rt.autoFoldedNodeIds.clear();

      // 与 loadMindMap 一致：切文档前清 pending 定时器，防止旧文档的 debounce 保存串扰
      clearPendingTimers();
      rt.pendingSaveRequested = false;
      lastDraftByMindmap.delete(result.id);
      rt.lastCoalesce = null;
      set((state) => {
        state.mindmapId = result.id;
        state.metadata = result;
        state.document = doc;
        state.currentView = 'mindmap';
        state.focusedNodeId = doc.root.id;
        state.editingNodeId = null;
        state.editingNoteNodeId = null;
        state.selection = [];
        state.selectionAnchorId = null;
        state.agentEnteringIds = new Set();
        state.agentExitingIds = new Set();
        state.agentUpdatedIds = new Set();
        state.history = { past: [], future: [] };
        state.isDirty = false;
        state.isSaving = false;
        state.lastSavedAt = null;
        state._documentVersion = 0;
        state.conflictSnapshot = null;
        state.measuredNodeHeights = {};
        // 新文档回到默认渲染配置（与 reset 一致）
        state.layoutId = 'tree';
        state.layoutDirection = 'right';
        state.styleId = 'default';
        state.edgeType = 'bezier';
        state.spacingTier = 'default';
        state.taperedEdges = true;
        state.spotlightMode = false;
        state.autoFoldedInitialCount = null;
        state.viewRootId = null;
        state.viewports = {};
        state.lastExcerptContext = null;
        state.excerptRevealRequest = null;
        state.stagingTrayOpen = false;
        state.reciteMode = false;
        state.revealedBlanks = {};
        state.reciteSessionLog = {};
        state.reciteTarget = null;
        state.reciteReviewQueue = null;
        state.reciteReviewIndex = 0;
        state.searchQuery = '';
        state.searchOptions = {};
        state.searchResults = [];
        state.currentSearchIndex = -1;
      });

      return result.id;
    },

    dismissAutoFoldNotice: () => {
      if (get().autoFoldedInitialCount === null) return;
      set((state) => {
        state.autoFoldedInitialCount = null;
      });
    },

    // 清全部 pending 定时器（宿主换 store 实例前调用）；幂等，不重置状态
    destroy: () => {
      const currentId = get().mindmapId;
      if (currentId) cancelPendingMindMapInteropSync(currentId);
      rt.documentGeneration += 1;
      rt.autoFoldedNodeIds.clear();
      set({ _loadSeq: get()._loadSeq + 1 });
      rt.pendingSaveRequested = false;
      clearPendingTimers();
    },

    // 公开草稿清除（Discard 关闭：调用后再卸载即可跳过 saveDraftSync 残留）
    clearDraft: () => {
      const currentId = get().mindmapId;
      if (!currentId) return;
      rt.clearOwnDraft(currentId);
    },

    // 重置状态（修复: 补全所有遗漏字段）
    reset: () => {
      rt.documentGeneration += 1;
      rt.autoFoldedNodeIds.clear();
      set({ _loadSeq: get()._loadSeq + 1 });
      // 清除 pending timer
      clearPendingTimers();
      rt.pendingSaveRequested = false;
      const currentId = get().mindmapId;
      if (currentId) {
        cancelPendingMindMapInteropSync(currentId);
        rt.clearOwnDraft(currentId);
        removeConflictSnapshot(currentId);
      }
      set((state) => {
        state.mindmapId = null;
        state.metadata = null;
        state.document = createDefaultDocument();
        state.currentView = 'mindmap';
        state.focusedNodeId = null;
        state.editingNodeId = null; // 修复: 重置编辑状态
        state.editingNoteNodeId = null;
        state.selection = [];
        state.selectionAnchorId = null;
        state.agentEnteringIds = new Set(); // ACR R1-11 瞬态
        state.agentExitingIds = new Set(); // ACR 4.0 A4 瞬态
        state.agentUpdatedIds = new Set(); // ACR 4.0 A4 瞬态
        state.agentFitViewNonce = 0; // ACR R2-02
        state.nodeLocateRequest = null;
        state.lastExcerptContext = null;
        state.excerptRevealRequest = null;
        state.stagingTrayOpen = false;
        state.excerptIntakeMode = 'direct';
        state.layoutId = 'tree';
        state.layoutDirection = 'right';
        state.styleId = 'default';
        state.edgeType = 'bezier';
        state.spacingTier = 'default';
        state.taperedEdges = true;
        state.spotlightMode = false;
        state.autoFoldedInitialCount = null;
        state.history = { past: [], future: [] };
        state.isDirty = false;
        state.isSaving = false;
        state.lastSavedAt = null; // 修复: 重置最后保存时间
        state._documentVersion = 0;
        state.conflictSnapshot = null; // 切换/重置导图时清除暂存冲突快照
        state.measuredNodeHeights = {};
        // 修复: 重置搜索状态
        state.searchQuery = '';
        state.searchOptions = {};
        state.searchResults = [];
        state.currentSearchIndex = -1;
        // 修复: 重置背诵模式状态
        state.reciteMode = false;
        state.revealedBlanks = {};
        state.reciteSessionLog = {};
        state.reciteTarget = null;
        state.reciteReviewQueue = null;
        state.reciteReviewIndex = 0;
        state.viewRootId = null;
        // hideCompleted / searchFilterMode 为会话级 UI 偏好，reset 时保留
        state.viewports = {};
        state.isExporting = false;
        state.exportProgress = 0;
        state._reactFlowGetter = null;
      });
    },
  };
};
