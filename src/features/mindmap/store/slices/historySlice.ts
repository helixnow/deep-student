/**
 * mindmapStore slice：Undo / Redo（恢复文档与变更前 UI 快照）。
 */

import type { MindMapNode } from '../../types';
import { getCachedNodeIndex } from '../mindmapStoreHelpers';
import type { MindMapHistoryEntry } from '../mindmapStoreTypes';
import type { MindMapSliceCreator } from '../mindmapStoreRuntime';
import { syncMindMapAnchorEdges } from '../../utils/excerptIngest';
import { reconcileMindMapProjectedFlashcards } from '../../interop/mindmapCardProjection';

/** 若目标节点位于已折叠祖先子树内部，返回最外层已折叠祖先 ID（避免 Undo/Redo 后强行展开刚折叠的父节点） */
function findCollapsedAncestorId(root: MindMapNode, targetId: string): string | null {
  const { parentById, depthById } = getCachedNodeIndex(root);
  let collapsed: string | null = null;
  let id = targetId;
  for (let depth = depthById.get(id) ?? 0; depth > 0; depth--) {
    const parent = parentById.get(id);
    if (!parent) break;
    if (parent.collapsed) collapsed = parent.id;
    id = parent.id;
  }
  return collapsed;
}

export const createHistorySlice: MindMapSliceCreator<
  | 'undo'
  | 'redo'
  | 'canUndo'
  | 'canRedo'
> = (set, get, rt) => {
  const {
    scheduleDraftPersist,
    captureUiSnapshot,
    debounceSave,
    refreshSearchResults,
    reconcileFilteredInteractionState,
    reconcileRevealedBlanks,
    restoreUiSnapshot,
  } = rt;

  return {
    // Undo（恢复文档 + 条目附带的 UI 快照，并对新树做存在性校验）
    undo: () => {
      rt.commitInlineEditor(true);
      const current = get();
      // 从不可变快照读取，避免在 Immer 草稿上构建整树索引，恢复焦点时可直接复用。
      const entry = current.history.past[current.history.past.length - 1];
      if (!entry) return;
      // undo 后继续输入应开启新的 undo 步
      rt.lastCoalesce = null;
      // document 为 immer frozen 树，直接存引用（见 pushHistory）
      const currentEntry: MindMapHistoryEntry = {
        document: current.document,
        ui: captureUiSnapshot(current),
      };

      let restoredFocusId: string | null = null;
      set((state) => {
        state.history.past.pop();
        state.history.future.push(currentEntry);
        state.document = entry.document;
        restoreUiSnapshot(state, entry);
        refreshSearchResults(state);
        reconcileFilteredInteractionState(state);
        reconcileRevealedBlanks(state);
        state.isDirty = true;
        state._documentVersion += 1;
        // ★ 2026-02 修复：退出编辑模式，防止 OutlineView 的 localText 与撤销后的文档不一致
        state.editingNodeId = null;
        state.editingNoteNodeId = null;
        restoredFocusId = state.focusedNodeId;
      });

      const nextState = get();
      if (restoredFocusId) {
        const collapsedAncestorId = findCollapsedAncestorId(nextState.document.root, restoredFocusId);
        if (collapsedAncestorId) {
          nextState.setFocusedNodeId(collapsedAncestorId);
        }
      }
      if (nextState.mindmapId) {
        scheduleDraftPersist();
      }
      syncMindMapAnchorEdges(nextState.mindmapId, nextState.document.root, {
        styleId: nextState.styleId,
      });
      reconcileMindMapProjectedFlashcards(nextState.mindmapId, nextState.document.root);

      debounceSave();
    },

    // Redo（对称恢复 undo 前的文档与 UI 状态）
    redo: () => {
      rt.commitInlineEditor(true);
      const current = get();
      const entry = current.history.future[current.history.future.length - 1];
      if (!entry) return;
      rt.lastCoalesce = null;
      // document 为 immer frozen 树，直接存引用（见 pushHistory）
      const currentEntry: MindMapHistoryEntry = {
        document: current.document,
        ui: captureUiSnapshot(current),
      };

      let restoredFocusId: string | null = null;
      set((state) => {
        state.history.future.pop();
        state.history.past.push(currentEntry);
        state.document = entry.document;
        restoreUiSnapshot(state, entry);
        refreshSearchResults(state);
        reconcileFilteredInteractionState(state);
        reconcileRevealedBlanks(state);
        state.isDirty = true;
        state._documentVersion += 1;
        state.editingNodeId = null;
        state.editingNoteNodeId = null;
        restoredFocusId = state.focusedNodeId;
      });

      const nextState = get();
      if (restoredFocusId) {
        const collapsedAncestorId = findCollapsedAncestorId(nextState.document.root, restoredFocusId);
        if (collapsedAncestorId) {
          nextState.setFocusedNodeId(collapsedAncestorId);
        }
      }
      if (nextState.mindmapId) {
        scheduleDraftPersist();
      }
      syncMindMapAnchorEdges(nextState.mindmapId, nextState.document.root, {
        styleId: nextState.styleId,
      });
      reconcileMindMapProjectedFlashcards(nextState.mindmapId, nextState.document.root);

      debounceSave();
    },

    canUndo: () => get().history.past.length > 0,
    canRedo: () => get().history.future.length > 0,
  };
};
