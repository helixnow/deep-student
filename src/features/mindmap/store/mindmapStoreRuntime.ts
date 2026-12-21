/**
 * mindmapStore 运行时：保存防抖/重试、草稿落盘、历史合并、批量变更（applyMutation）
 * 以及搜索/过滤/揭示状态的校正。
 */

import type { StateCreator } from 'zustand/vanilla';
import { nanoid } from 'nanoid';
import type { MindMapDocument } from '../types';
import { mergeRanges, validateRanges } from '../utils/node/blankRanges';
import { buildCompletedVisibilityIndex, resolveVisibleIdFromIndex } from '../utils/hideCompleted';
import { collectSearchPathIds, searchMindMapNodeIds } from '../utils/searchFilter';
import type {
  MindMapHistoryUiSnapshot,
  MindMapHistoryEntry,
  MindMapStoreState,
} from './mindmapStoreTypes';
import { getCachedNodeIndex } from './mindmapStoreHelpers';
import {
  readDraft,
  removeDraftFromStorage,
  stripTransientAutoFoldsFromDocument,
  writeDraft,
  type MindMapDraftPayload,
} from './mindmapDraftStorage';

const MAX_HISTORY = 50;
/** U5：同一 coalesceKey 在该时间窗内的连续变更合并为一个 undo 步 */
export const HISTORY_COALESCE_WINDOW_MS = 800;

// ============================================================================
// Store 运行时（每个 store 实例一份）
// ============================================================================

/** immer 中间件下的 set / get（与 createStore()(immer(...)) 回调参数一致） */
type MindMapImmerStateCreator = StateCreator<MindMapStoreState, [['zustand/immer', never]], []>;
export type MindMapStoreSet = Parameters<MindMapImmerStateCreator>[0];
export type MindMapStoreGet = Parameters<MindMapImmerStateCreator>[1];

/**
 * 每个 store 实例私有的闭包状态（定时器 / 计数器 / 合并键）与内部辅助函数。
 * 在 createMindMapStore 的 immer 回调内创建一次，所有 slice 共享同一份；
 * 可变的 let 变量经 getter/setter 暴露，slice 通过 rt.xxx 读写同一绑定。
 */
export function createMindMapStoreRuntime(set: MindMapStoreSet, get: MindMapStoreGet) {
  let saveDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let retrySaveTimer: ReturnType<typeof setTimeout> | null = null;
  /** 保存中再次请求或冲突刷新遇到正在编辑的节点时置位，等待保存完成或编辑器关闭后补存。 */
  let pendingSaveRequested = false;
  let inlineEditor: ((finish: boolean) => void) | null = null;
  let documentGeneration = 0;
  // 仅由实际编辑根节点产生。替换文档、读入文件和保存子节点都不申请改名。
  let editedRootText: string | undefined;
  /** 非结构性保存失败的自动重试计数（成功或用户新编辑周期后清零） */
  let saveRetryCount = 0;
  const MAX_SAVE_AUTO_RETRIES = 3;
  const SAVE_RETRY_BASE_DELAY_MS = 5000;
  let draftPersistTimer: ReturnType<typeof setTimeout> | null = null;
  let draftIdleId: number | null = null;
  let measuredFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let measuredFirstQueuedAt: number | null = null;
  const measuredHeightsQueue = new Map<string, number>();
  const lastDraftByMindmap = new Map<string, { version: number; draftId?: string }>();
  // 保存回包或丢弃时，另一分栏可能已写入同一资源的草稿。只清自己的或本次恢复的那份。
  const clearOwnDraft = (mindmapId: string) => {
    const last = lastDraftByMindmap.get(mindmapId);
    if (!last) return;
    const draft = readDraft(mindmapId);
    if (draft && draft.draftId === last.draftId) removeDraftFromStorage(mindmapId);
    lastDraftByMindmap.delete(mindmapId);
  };
  /** 大导图首开智能自动折叠记录的瞬态节点 ID（用户未显式改动前在持久化落盘时自动剥离） */
  const autoFoldedNodeIds = new Set<string>();
  /**
   * U5：最近一次进入 history 的合并键与时间。同键且在时间窗内的下一次变更
   * 不再 pushHistory（沿用上一个快照），使连续打字/调样式只占一个 undo 步。
   */
  let lastCoalesce: { key: string; at: number } | null = null;

  const flushMeasuredNodeHeights = () => {
    measuredFirstQueuedAt = null;
    if (measuredHeightsQueue.size === 0) return;
    const entries = Array.from(measuredHeightsQueue.entries());
    measuredHeightsQueue.clear();

    const currentHeights = get().measuredNodeHeights;
    let hasChanges = false;
    for (const [nodeId, height] of entries) {
      const prev = currentHeights[nodeId];
      if (prev === undefined || Math.abs(prev - height) > 1) {
        hasChanges = true;
        break;
      }
    }
    if (!hasChanges) return;

    set((state) => {
      for (const [nodeId, height] of entries) {
        const prev = state.measuredNodeHeights[nodeId];
        if (prev !== undefined && Math.abs(prev - height) <= 1) continue;
        state.measuredNodeHeights[nodeId] = height;
      }
    });
  };

  /**
   * 守卫实测高度上报：
   * - `prev !== undefined && Math.abs(prev - rounded) <= 1` 时直接跳过入队与定时器调度；
   * - 尚未写入自定义高度且传入 `expectedHeight` 时，若与预估高度误差 `<= 1px` 同样跳过，避免首帧重复触发布局重算。
   */
  const queueMeasuredNodeHeight = (
    nodeId: string,
    height: number,
    expectedHeight?: number,
  ): void => {
    if (!nodeId || !Number.isFinite(height) || height <= 0) {
      return;
    }
    const rounded = Math.round(height);
    const currentHeights = get().measuredNodeHeights;
    const prev = measuredHeightsQueue.get(nodeId) ?? currentHeights[nodeId];
    if (prev !== undefined && Math.abs(prev - rounded) <= 1) {
      return;
    }
    if (
      prev === undefined &&
      expectedHeight !== undefined &&
      Number.isFinite(expectedHeight) &&
      Math.abs(expectedHeight - rounded) <= 1
    ) {
      return;
    }

    measuredHeightsQueue.set(nodeId, rounded);
    const now = Date.now();
    if (measuredFirstQueuedAt === null) {
      measuredFirstQueuedAt = now;
    }
    const burst =
      measuredHeightsQueue.size > 30 || Object.keys(currentHeights).length > 80;
    if (measuredFlushTimer) {
      if (!burst || now - measuredFirstQueuedAt >= 250) {
        return;
      }
      clearTimeout(measuredFlushTimer);
    }
    const delayMs = burst ? 100 : 16;
    measuredFlushTimer = setTimeout(() => {
      measuredFlushTimer = null;
      flushMeasuredNodeHeights();
    }, delayMs);
  };

  const cancelDraftIdle = () => {
    if (draftIdleId !== null && typeof globalThis.cancelIdleCallback === 'function') {
      globalThis.cancelIdleCallback(draftIdleId);
    }
    draftIdleId = null;
  };

  const persistDraftNow = (force = false) => {
    cancelDraftIdle();
    const s = get();
    if (!s.isDirty || !s.mindmapId) return false;

    const lastVersion = lastDraftByMindmap.get(s.mindmapId)?.version;
    if (!force && lastVersion === s._documentVersion) return true;

    const draft = buildDraftPayload();
    if (!draft) return false;
    const complete = writeDraft(draft);
    if (complete || readDraft(s.mindmapId)?.draftId === draft.draftId) {
      // 精简版仍属于本次写入，但不能命中版本缓存，后续须重试完整草稿。
      lastDraftByMindmap.set(s.mindmapId, {
        version: complete ? s._documentVersion : -1,
        draftId: draft.draftId,
      });
    }
    return complete;
  };

  const scheduleDraftPersist = () => {
    if (draftPersistTimer) {
      clearTimeout(draftPersistTimer);
    }
    cancelDraftIdle();
    draftPersistTimer = setTimeout(() => {
      draftPersistTimer = null;
      // 非同步草稿落盘尽量让出空闲帧执行 JSON.stringify + localStorage，避免打字热路径掉帧
      if (typeof globalThis.requestIdleCallback === 'function') {
        draftIdleId = globalThis.requestIdleCallback(
          () => {
            draftIdleId = null;
            persistDraftNow();
          },
          { timeout: 600 },
        );
      } else {
        persistDraftNow();
      }
    }, 240);
  };

  const clearPendingTimers = () => {
    if (saveDebounceTimer) {
      clearTimeout(saveDebounceTimer);
      saveDebounceTimer = null;
    }
    if (retrySaveTimer) {
      clearTimeout(retrySaveTimer);
      retrySaveTimer = null;
    }
    saveRetryCount = 0;
    if (draftPersistTimer) {
      clearTimeout(draftPersistTimer);
      draftPersistTimer = null;
    }
    cancelDraftIdle();
    if (measuredFlushTimer) {
      clearTimeout(measuredFlushTimer);
      measuredFlushTimer = null;
    }
    measuredHeightsQueue.clear();
    lastCoalesce = null;
  };

  /** 捕获变更前的轻量 UI 快照（存引用，不深拷贝） */
  const captureUiSnapshot = (s: MindMapStoreState): MindMapHistoryUiSnapshot => ({
    focusedNodeId: s.focusedNodeId,
    selection: s.selection,
    selectionAnchorId: s.selectionAnchorId,
    viewRootId: s.viewRootId,
  });

  const pushHistory = (doc: MindMapDocument, ui?: MindMapHistoryUiSnapshot) => {
    set((state) => {
      // ★ 性能：store 经 immer 中间件，document 是 frozen 不可变树，
      // 每次 mutation 产生结构共享的新树。历史栈直接存引用即可，
      // 全量深克隆（旧实现）在大导图上每次编辑都有明显开销且浪费内存。
      state.history.past.push({ document: doc, ui });
      if (state.history.past.length > MAX_HISTORY) {
        state.history.past.shift();
      }
      state.history.future = [];
    });
  };

  // 搜索只借用展开和焦点。只要用户主动改树、切换专注根、编辑或选中节点，就保留现场。
  type SearchFrame = ReturnType<typeof captureUiSnapshot> & { root: MindMapDocument['root'] };
  let searchPreview: { origin: SearchFrame; displayed: SearchFrame } | null = null;
  const searchFrame = (): SearchFrame => ({ ...captureUiSnapshot(get()), root: get().document.root });
  function searchOrigin() {
    if (!searchPreview) return null;
    const s = get();
    const { displayed, origin } = searchPreview;
    if (s.document.root !== displayed.root || s.viewRootId !== displayed.viewRootId ||
        s.focusedNodeId !== displayed.focusedNodeId || s.selection !== displayed.selection ||
        s.selectionAnchorId !== displayed.selectionAnchorId || s.editingNodeId || s.editingNoteNodeId) {
      return null;
    }
    return origin;
  }
  const rememberSearch = (origin: SearchFrame | null) => {
    searchPreview = origin ? { origin, displayed: searchFrame() } : null;
  };
  const stripTransientAutoFolds = (doc: MindMapDocument): MindMapDocument => {
    const origin = doc.root === get().document.root && searchOrigin();
    return stripTransientAutoFoldsFromDocument(origin ? { ...doc, root: origin.root } : doc, autoFoldedNodeIds);
  };

  /** 构建草稿 payload（含布局字段），避免 7 处 writeDraft 重复 */
  const buildDraftPayload = (overrides?: Partial<MindMapDraftPayload>): MindMapDraftPayload | null => {
    const s = get();
    if (!s.mindmapId) return null;
    const rawDoc = overrides?.document ?? s.document;
    return {
      mindmapId: s.mindmapId,
      draftId: nanoid(),
      // frozen 树剥离未触碰的首开瞬态自动折叠后直接由 JSON.stringify 写入草稿
      document: stripTransientAutoFolds(rawDoc),
      currentView: overrides?.currentView ?? s.currentView,
      focusedNodeId: overrides?.focusedNodeId ?? (searchOrigin() ?? s).focusedNodeId,
      savedAt: new Date().toISOString(),
      baseUpdatedAt: s.metadata?.updatedAt,
      layoutId: s.layoutId,
      layoutDirection: s.layoutDirection,
      styleId: s.styleId,
      edgeType: s.edgeType,
      spacingTier: s.spacingTier,
      taperedEdges: s.taperedEdges,
    };
  };

  const debounceSave = () => {
    if (saveDebounceTimer) clearTimeout(saveDebounceTimer);
    if (retrySaveTimer) {
      clearTimeout(retrySaveTimer);
      retrySaveTimer = null;
    }
    // 用户新编辑触发的保存周期：重置自动重试计数
    saveRetryCount = 0;
    saveDebounceTimer = setTimeout(() => {
      void get().save({ source: 'auto' });
    }, 1500);
  };

  /**
   * D1：布局/主题等渲染配置变更。不进 history（撤销栈只管文档结构），
   * 但必须标脏 + 草稿落盘 + 调度保存——save() 会把当前布局字段拼进
   * meta.renderConfig，纯改布局后关闭不再丢失。
   */
  const applyRenderConfigChange = (mutate: (state: MindMapStoreState) => void) => {
    set((state) => {
      mutate(state);
      state.isDirty = true;
      state._documentVersion += 1;
    });
    if (get().mindmapId) {
      scheduleDraftPersist();
    }
    debounceSave();
  };

  const refreshSearchResults = (state: MindMapStoreState) => {
    if (!state.searchQuery.trim()) return;
    const currentId = state.searchResults[state.currentSearchIndex] ?? null;
    const results = searchMindMapNodeIds(state.document.root, state.searchQuery, state.searchOptions);
    state.searchResults = results;
    const retainedIndex = currentId ? results.indexOf(currentId) : -1;
    state.currentSearchIndex = retainedIndex >= 0 ? retainedIndex : (results.length > 0 ? 0 : -1);
  };

  const applyMutation = (
    mutate: (state: MindMapStoreState) => void,
    options?: {
      skipHistory?: boolean;
      skipSave?: boolean;
      markDirty?: boolean;
      /** U5：同键且时间窗内的连续变更合并为一个 undo 步 */
      coalesceKey?: string | null;
    }
  ) => {
    const before = get();
    let historyEntryToPush: MindMapHistoryEntry | null = null;
    if (!options?.skipHistory) {
      const now = Date.now();
      const key = options?.coalesceKey ?? null;
      const canCoalesce =
        key !== null &&
        lastCoalesce !== null &&
        lastCoalesce.key === key &&
        now - lastCoalesce.at <= HISTORY_COALESCE_WINDOW_MS &&
        before.history.past.length > 0 &&
        before.history.future.length === 0;
      if (canCoalesce) {
        // 沿用上一个快照：本次不 pushHistory，undo 一次回到合并组之前
        lastCoalesce = { key: key!, at: now };
      } else {
        // before.document 已由前序 Immer 事务冻结，合并进下方单次 set() 即可把每次编辑的 Zustand 广播从 2 次降为 1 次
        historyEntryToPush = {
          document: before.document,
          ui: captureUiSnapshot(before),
        };
        lastCoalesce = key !== null ? { key, at: now } : null;
      }
    } else {
      // skipHistory 变更（agent 演出等）不在合并组快照内，
      // 之后若继续合并会把这些变更一起吞进 undo，故打断合并链
      lastCoalesce = null;
    }
    set((state) => {
      if (historyEntryToPush) {
        state.history.past.push(historyEntryToPush);
        if (state.history.past.length > MAX_HISTORY) {
          state.history.past.shift();
        }
        state.history.future = [];
      }
      mutate(state);
      if (state.document.root.text !== before.document.root.text) {
        editedRootText = state.document.root.text;
      }
      refreshSearchResults(state);
      reconcileFilteredInteractionState(state);
      if (options?.markDirty !== false) {
        state.isDirty = true;
        state._documentVersion += 1;
      }
    });

    const nextState = get();
    if (nextState.mindmapId && nextState.isDirty) {
      scheduleDraftPersist();
    }

    if (!options?.skipSave) {
      debounceSave();
    }
  };

  function reconcileFilteredInteractionState(state: MindMapStoreState) {
    if (state.searchFilterMode && state.searchQuery.trim()) {
      const allowedIds = collectSearchPathIds(state.document.root, state.searchResults);
      state.selection = state.selection.filter((id) => allowedIds.has(id));
      if (state.editingNodeId && !allowedIds.has(state.editingNodeId)) {
        state.editingNodeId = null;
      }
      if (state.focusedNodeId && !allowedIds.has(state.focusedNodeId)) {
        state.focusedNodeId = state.searchResults.find((id) => allowedIds.has(id)) ?? null;
      }
      return;
    }

    if (!state.hideCompleted) return;
    const visibility = buildCompletedVisibilityIndex(state.document.root);
    state.selection = state.selection.filter((id) => visibility.visibleIds.has(id));
    state.focusedNodeId = resolveVisibleIdFromIndex(
      visibility,
      state.focusedNodeId,
      state.document.root.id,
    );
    if (state.editingNodeId && !visibility.visibleIds.has(state.editingNodeId)) {
      state.editingNodeId = null;
    }
    if (state.editingNoteNodeId && !visibility.visibleIds.has(state.editingNoteNodeId)) {
      state.editingNoteNodeId = null;
    }
  }

  /**
   * D5：undo/redo 恢复文档后校正 revealedBlanks——节点已不存在、挖空被清除
   * 或区间数变少时，丢弃越界的揭示状态，避免索引错位揭示到别的空。
   */
  function reconcileRevealedBlanks(state: MindMapStoreState) {
    const nodeIds = Object.keys(state.revealedBlanks);
    if (nodeIds.length === 0) return;
    const nodeById = getCachedNodeIndex(state.document.root).nodeById;
    for (const nodeId of nodeIds) {
      const node = nodeById.get(nodeId);
      if (!node?.blankedRanges?.length) {
        delete state.revealedBlanks[nodeId];
        continue;
      }
      const rangeCount = mergeRanges(
        validateRanges(node.blankedRanges, node.text.length),
      ).length;
      const next: Record<number, boolean> = {};
      for (const [key, value] of Object.entries(state.revealedBlanks[nodeId])) {
        const index = Number(key);
        if (index >= 0 && index < rangeCount) next[index] = value;
      }
      if (Object.keys(next).length > 0) {
        state.revealedBlanks[nodeId] = next;
      } else {
        delete state.revealedBlanks[nodeId];
      }
    }
  }

  /**
   * U3/U6：undo/redo 恢复 history 条目的 UI 快照。
   * 所有 ID 先对已恢复的 state.document 做存在性校验（复用 reconcile 思路），
   * 旧条目（无 ui 字段）退化为「清理不存在的 ID + meta.lastFocusId 兜底」。
   */
  function restoreUiSnapshot(state: MindMapStoreState, entry: MindMapHistoryEntry) {
    const nodeById = getCachedNodeIndex(entry.document.root).nodeById;
    if (entry.ui) {
      state.selection = entry.ui.selection.filter((id) => nodeById.has(id));
      const anchor = entry.ui.selectionAnchorId;
      state.selectionAnchorId = anchor && nodeById.has(anchor) ? anchor : state.selection[0] ?? null;
      state.viewRootId =
        entry.ui.viewRootId &&
        entry.ui.viewRootId !== state.document.root.id &&
        nodeById.has(entry.ui.viewRootId)
          ? entry.ui.viewRootId
          : null;
      if (entry.ui.focusedNodeId && nodeById.has(entry.ui.focusedNodeId)) {
        state.focusedNodeId = entry.ui.focusedNodeId;
      }
    } else {
      state.selection = state.selection.filter((id) => nodeById.has(id));
      if (state.viewRootId && !nodeById.has(state.viewRootId)) {
        state.viewRootId = null;
      }
    }
    // 多选时明确清空单点焦点，撤销后不能用根节点抢走选区的视口。
    if (entry.ui?.focusedNodeId === null && state.selection.length > 1) {
      state.focusedNodeId = null;
    } else if (!state.focusedNodeId || !nodeById.has(state.focusedNodeId)) {
      const metaFocusId = state.document.meta?.lastFocusId;
      state.focusedNodeId =
        metaFocusId && nodeById.has(metaFocusId) ? metaFocusId : state.document.root.id;
    }
    if (state.selectionAnchorId && !nodeById.has(state.selectionAnchorId)) {
      state.selectionAnchorId = null;
    }
  }

  return {
    registerInlineEditor(commit: (finish: boolean) => void) {
      inlineEditor = commit;
      return () => {
        if (inlineEditor !== commit) return false;
        inlineEditor = null;
        return true;
      };
    },
    commitInlineEditor: (finish = false) => inlineEditor?.(finish),
    get pendingSaveRequested(): boolean {
      return pendingSaveRequested;
    },
    set pendingSaveRequested(value: boolean) {
      pendingSaveRequested = value;
    },
    get documentGeneration(): number {
      return documentGeneration;
    },
    set documentGeneration(value: number) {
      documentGeneration = value;
      inlineEditor = null;
      editedRootText = undefined;
      searchPreview = null;
    },
    get editedRootText() {
      return editedRootText;
    },
    set editedRootText(value: string | undefined) {
      editedRootText = value;
    },
    get saveRetryCount(): number {
      return saveRetryCount;
    },
    set saveRetryCount(value: number) {
      saveRetryCount = value;
    },
    get saveDebounceTimer(): ReturnType<typeof setTimeout> | null {
      return saveDebounceTimer;
    },
    set saveDebounceTimer(value: ReturnType<typeof setTimeout> | null) {
      saveDebounceTimer = value;
    },
    get retrySaveTimer(): ReturnType<typeof setTimeout> | null {
      return retrySaveTimer;
    },
    set retrySaveTimer(value: ReturnType<typeof setTimeout> | null) {
      retrySaveTimer = value;
    },
    get measuredFlushTimer(): ReturnType<typeof setTimeout> | null {
      return measuredFlushTimer;
    },
    set measuredFlushTimer(value: ReturnType<typeof setTimeout> | null) {
      measuredFlushTimer = value;
    },
    get measuredFirstQueuedAt(): number | null {
      return measuredFirstQueuedAt;
    },
    set measuredFirstQueuedAt(value: number | null) {
      measuredFirstQueuedAt = value;
    },
    get lastCoalesce(): { key: string; at: number } | null {
      return lastCoalesce;
    },
    set lastCoalesce(value: { key: string; at: number } | null) {
      lastCoalesce = value;
    },
    MAX_SAVE_AUTO_RETRIES,
    SAVE_RETRY_BASE_DELAY_MS,
    measuredHeightsQueue,
    lastDraftByMindmap,
    clearOwnDraft,
    autoFoldedNodeIds,
    searchFrame,
    searchOrigin,
    rememberSearch,
    stripTransientAutoFolds,
    flushMeasuredNodeHeights,
    queueMeasuredNodeHeight,
    persistDraftNow,
    scheduleDraftPersist,
    clearPendingTimers,
    captureUiSnapshot,
    pushHistory,
    debounceSave,
    applyRenderConfigChange,
    refreshSearchResults,
    applyMutation,
    reconcileFilteredInteractionState,
    reconcileRevealedBlanks,
    restoreUiSnapshot,
  };
}

export type MindMapStoreRuntime = ReturnType<typeof createMindMapStoreRuntime>;

/** slice 工厂：返回 MindMapStoreState 中该 slice 负责的字段 */
export type MindMapSliceCreator<K extends keyof MindMapStoreState> = (
  set: MindMapStoreSet,
  get: MindMapStoreGet,
  rt: MindMapStoreRuntime,
) => Pick<MindMapStoreState, K>;
