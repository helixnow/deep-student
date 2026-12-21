/**
 * mindmapStore slice：保存（防竞态/冲突/自动重试）、冲突快照恢复、标脏与同步草稿。
 */

import i18next from 'i18next';
import { isInternalMemoryVfsName, parseNameWithNumber, sanitizeName } from '@/dstu/naming';
import * as api from '../../api/mindmapApi';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { DEFAULT_LAYOUT_CONFIG } from '../../constants';
import type { MindMapConflictSnapshot } from '../mindmapStoreTypes';
import { areMindMapDocumentsEquivalent, normalizeStyleId } from '../mindmapStoreHelpers';
import {
  readConflictSnapshot,
  readDraft,
  removeConflictSnapshot,
  removeDraftFromStorage,
  writeConflictSnapshot,
} from '../mindmapDraftStorage';
import { syncMindMapAnchorEdges } from '../../utils/excerptIngest';
import {
  cancelPendingMindMapInteropSync,
  reconcileMindMapProjectedFlashcards,
} from '../../interop/mindmapCardProjection';
import type { MindMapSliceCreator } from '../mindmapStoreRuntime';

// createEmpty 的文件名和中心主题是两个不同的占位值。语言切换后仍需识别原模板。
function initialFileTitle(current: string | undefined, rootText: string): string | undefined {
  if (!current) return;
  const { baseName, number } = parseNameWithNumber(current);
  if (baseName !== 'New Mind Map' && baseName !== '新思维导图') return;
  if (number !== null && (number < 2 || current !== `${baseName} ${number}`)) return;
  const title = sanitizeName(rootText.trim().split(/[\r\n]/, 1)[0]);
  if (!title || title === current || title === '中心主题' || title === 'Central Topic' ||
    title === '根节点' || isInternalMemoryVfsName(title)) return;
  return title;
}

export const createPersistenceSlice: MindMapSliceCreator<
  | 'registerInlineEditor'
  | 'save'
  | 'restoreConflictSnapshot'
  | 'saveConflictAsCopy'
  | 'dismissConflictSnapshot'
  | 'markDirty'
  | 'saveDraftSync'
> = (set, get, rt) => {
  const {
    MAX_SAVE_AUTO_RETRIES,
    SAVE_RETRY_BASE_DELAY_MS,
    lastDraftByMindmap,
    stripTransientAutoFolds,
    persistDraftNow,
    scheduleDraftPersist,
    captureUiSnapshot,
    pushHistory,
    debounceSave,
  } = rt;

  // 仅清理本次处理的版本。另存副本可能晚于另一窗口的新冲突或本窗口的新草稿完成。
  const clearResolvedConflict = (snap: MindMapConflictSnapshot, clearMatchingDraft = false) => {
    const current = readConflictSnapshot(snap.mindmapId);
    if (current && !areMindMapDocumentsEquivalent(current.document, snap.document)) return;
    removeConflictSnapshot(snap.mindmapId);
    if (clearMatchingDraft && !get().isDirty && get().mindmapId === snap.mindmapId) {
      const draft = readDraft(snap.mindmapId);
      if (draft && areMindMapDocumentsEquivalent(draft.document, snap.document)) {
        removeDraftFromStorage(snap.mindmapId);
        lastDraftByMindmap.delete(snap.mindmapId);
      }
    }
  };

  return {
    registerInlineEditor: rt.registerInlineEditor,
    // 保存（防竞态 + 冲突检测 + 自动重试）
    save: async (options) => {
      const saveSource = options?.source ?? 'manual';
      if (saveSource === 'manual') rt.commitInlineEditor();
      const { mindmapId, metadata, document, currentView, focusedNodeId, isDirty, isSaving, _documentVersion } = get();
      if (!mindmapId) return false;
      if (!isDirty) return true;
      if (isSaving) {
        // 保存进行中：登记补存请求，当前保存结束后自动再保存一次
        rt.pendingSaveRequested = true;
        return false;
      }

      // 捕获保存开始时的版本号，防止竞态（替代 JSON.stringify 全量比较，O(1) 性能）
      const savingMindmapId = mindmapId;
      const savingVersion = _documentVersion;
      const savingGeneration = rt.documentGeneration;
      const savingLoadSeq = get()._loadSeq;
      const expectedUpdatedAt = metadata?.updatedAt;

      if (rt.saveDebounceTimer) {
        clearTimeout(rt.saveDebounceTimer);
        rt.saveDebounceTimer = null;
      }
      if (rt.retrySaveTimer) {
        clearTimeout(rt.retrySaveTimer);
        rt.retrySaveTimer = null;
      }
      // 超限后的再次保存（通常为手动）：开启新一轮自动重试额度
      if (rt.saveRetryCount > MAX_SAVE_AUTO_RETRIES) {
        rt.saveRetryCount = 0;
      }

      set((state) => {
        state.isSaving = true;
      });

      try {
        const {
          layoutId: savingLayoutId,
          layoutDirection: savingLayoutDirection,
          styleId: savingStyleId,
          edgeType: savingEdgeType,
          spacingTier: savingSpacingTier,
          taperedEdges: savingTaperedEdges,
        } = get();
        const cleanDocument = stripTransientAutoFolds(document);
        const docWithViewState = {
          ...cleanDocument,
          meta: {
            ...cleanDocument.meta,
            lastFocusId: (rt.searchOrigin() ?? { focusedNodeId }).focusedNodeId || undefined,
            updatedAt: new Date().toISOString(),
            renderConfig: {
              layoutId: savingLayoutId,
              direction: savingLayoutDirection,
              styleId: savingStyleId,
              edgeType: savingEdgeType,
              spacingTier: savingSpacingTier,
              taperedEdges: savingTaperedEdges,
              layoutConfig: {
                ...DEFAULT_LAYOUT_CONFIG,
                direction: savingLayoutDirection,
                spacingTier: savingSpacingTier,
              },
            },
          },
        };

        const title = rt.editedRootText === cleanDocument.root.text
          ? initialFileTitle(metadata?.title, cleanDocument.root.text)
          : undefined;
        const updated = await api.updateMindMap(savingMindmapId, {
          ...(title ? { title, expectedTitle: metadata?.title } : {}),
          content: JSON.stringify(docWithViewState),
          defaultView: currentView,
          expectedUpdatedAt,
          versionSource: saveSource,
        });
        if (rt.documentGeneration !== savingGeneration || get().mindmapId !== savingMindmapId) return true;
        if (rt.editedRootText === cleanDocument.root.text) rt.editedRootText = undefined;

        // 只在本次实际写入了暂存版本时清理它。重载后再编辑产生的保存与旧冲突无关。
        const conflict = get().conflictSnapshot;
        const savedConflict = conflict && areMindMapDocumentsEquivalent(conflict.document, cleanDocument);
        if (savedConflict) clearResolvedConflict(conflict);
        set((state) => {
          state.isSaving = false;
          state.lastSavedAt = Date.now();
          if (savedConflict) state.conflictSnapshot = null;
          if (state.mindmapId === savingMindmapId) {
            state.metadata = updated;
          }
          // ★ 2026-02 优化：用版本号比较替代 JSON.stringify，O(1) 复杂度
          if (state.mindmapId === savingMindmapId &&
            state._documentVersion === savingVersion) {
            state.isDirty = false;
          }
        });

        // 出处反向链接与闪卡投影：取消防抖挂起并按已保存文档立即对账（无内核 / IPC 时静默跳过，永不影响保存结果）
        cancelPendingMindMapInteropSync(savingMindmapId);
        syncMindMapAnchorEdges(savingMindmapId, cleanDocument.root, { styleId: savingStyleId });
        reconcileMindMapProjectedFlashcards(savingMindmapId, cleanDocument.root);

        // 保存成功：重置自动重试计数
        rt.saveRetryCount = 0;

        const nextState = get();
        if (nextState.mindmapId === savingMindmapId) {
          if (!nextState.isDirty) {
            rt.pendingSaveRequested = false;
            rt.clearOwnDraft(savingMindmapId);
          } else if (rt.pendingSaveRequested) {
            // 保存期间有显式 save() 请求（如可见性 flush）：立即补存而非等 debounce
            rt.pendingSaveRequested = false;
            persistDraftNow(true);
            void get().save({ source: 'auto' });
          } else {
            persistDraftNow(true);
            // 保存期间若继续编辑，重排一次自动保存，避免漏存
            debounceSave();
          }
        }
        return true;
      } catch (error) {
        if (rt.documentGeneration !== savingGeneration || get().mindmapId !== savingMindmapId) return false;
        console.error('[MindMapStore] save failed:', error);
        // 失败路径交给重试/冲突流程处理，避免补存请求造成额外循环
        rt.pendingSaveRequested = false;
        set((state) => {
          state.isSaving = false;
        });

        const errorMessage =
          typeof error === 'string'
            ? error
            : error instanceof Error
              ? error.message
              : '';

        // 冲突时先将本地编辑写入独立持久化冲突槽（严禁在 loadMindMap 成功前清本地草稿），
        // 再重载服务端版本并提供「另存为冲突副本 / 恢复覆盖 / 放弃」完整闭环
        if (errorMessage.includes('MINDMAP_UPDATE_CONFLICT')) {
          rt.saveRetryCount = 0;
          const state = get();
          const localDocument = stripTransientAutoFolds(state.document);
          if (state._loadSeq !== savingLoadSeq || state._documentVersion !== savingVersion ||
              state.editingNodeId || state.editingNoteNodeId ||
              (state.conflictSnapshot && !areMindMapDocumentsEquivalent(state.conflictSnapshot.document, localDocument))) {
            persistDraftNow(true);
            if (state._loadSeq === savingLoadSeq) {
              if (state.editingNodeId || state.editingNoteNodeId) rt.pendingSaveRequested = true;
              else if (state._documentVersion !== savingVersion) debounceSave();
            }
            showGlobalNotification('warning', i18next.t('store.externalUpdatedDirty', { ns: 'mindmap' }));
            return false;
          }
          const localSnapshot: MindMapConflictSnapshot = {
            mindmapId: savingMindmapId,
            document: localDocument,
            currentView: state.currentView,
            focusedNodeId: (rt.searchOrigin() ?? state).focusedNodeId,
            layoutId: state.layoutId,
            layoutDirection: state.layoutDirection,
            styleId: state.styleId,
            edgeType: state.edgeType,
            spacingTier: state.spacingTier,
            taperedEdges: state.taperedEdges,
          };
          writeConflictSnapshot(localSnapshot);
          const reloadSeq = state._loadSeq + 1;
          try {
            await state.loadMindMap(savingMindmapId, { conflictReloadVersion: savingVersion });
            if (get()._loadSeq !== reloadSeq || get().mindmapId !== savingMindmapId) return false;
            if (rt.documentGeneration === savingGeneration) {
              if (!get().isDirty) {
                clearResolvedConflict(localSnapshot);
                return false;
              }
              // 等待刷新时用户继续编辑。先保全最新草稿，避免旧快照在重开时盖过它。
              if (persistDraftNow(true)) clearResolvedConflict(localSnapshot);
              if (get().editingNodeId || get().editingNoteNodeId) rt.pendingSaveRequested = true;
              showGlobalNotification('warning', i18next.t('store.externalUpdatedDirty', { ns: 'mindmap' }));
              return false;
            }
            if (!get().isDirty) {
              rt.clearOwnDraft(savingMindmapId);
            }
          } catch (reloadError) {
            if (get()._loadSeq !== reloadSeq) return false;
            set({ conflictSnapshot: localSnapshot });
            console.error('[MindMapStore] conflict auto-reload failed:', reloadError);
            showGlobalNotification('error', i18next.t('store.conflictReloadFailed', { ns: 'mindmap' }));
          }
          return false;
        }

        // 失败可能早于草稿防抖或空闲回调。返回失败前同步保全最新版本，供后台退出后恢复。
        persistDraftNow();
        const isStructuralError =
          errorMessage.includes('depth exceeds') ||
          errorMessage.includes('node count exceeds') ||
          errorMessage.includes('Invalid JSON') ||
          errorMessage.includes('VALIDATION') ||
          errorMessage.includes('too large') ||
          errorMessage.includes('size exceeds');

        let userMessage = i18next.t('store.saveFailed', { ns: 'mindmap' });
        if (errorMessage.includes('Mindmap depth exceeds limit')) {
          userMessage = i18next.t('store.depthExceeded', { ns: 'mindmap' });
        } else if (errorMessage.includes('Mindmap node count exceeds limit')) {
          userMessage = i18next.t('store.nodeCountExceeded', { ns: 'mindmap' });
        } else if (errorMessage.includes('Invalid JSON')) {
          userMessage = i18next.t('store.invalidContent', { ns: 'mindmap' });
        }

        const nextRetry = rt.saveRetryCount + 1;
        const canAutoRetry = !isStructuralError && nextRetry <= MAX_SAVE_AUTO_RETRIES;

        // 首次失败提示一次；自动重试过程中不再刷 toast；超限后改提示需手动保存
        if (isStructuralError) {
          showGlobalNotification('error', userMessage, i18next.t('store.saveFailedTitle', { ns: 'mindmap' }));
          rt.saveRetryCount = nextRetry;
        } else if (canAutoRetry) {
          if (rt.saveRetryCount === 0) {
            showGlobalNotification('warning', i18next.t('store.saveRetryPending', { ns: 'mindmap' }));
          }
          rt.saveRetryCount = nextRetry;
          if (!rt.retrySaveTimer) {
            const delayMs = SAVE_RETRY_BASE_DELAY_MS * nextRetry; // 5s / 10s / 15s
            rt.retrySaveTimer = setTimeout(() => {
              rt.retrySaveTimer = null;
              void get().save({ source: 'auto' });
            }, delayMs);
          }
        } else {
          rt.saveRetryCount = nextRetry;
          showGlobalNotification(
            'error',
            i18next.t('store.saveRetryExhausted', { ns: 'mindmap' }),
            i18next.t('store.saveFailedTitle', { ns: 'mindmap' })
          );
        }
        return false;
      }
    },

    // 把暂存的本地冲突快照重新应用为当前文档
    restoreConflictSnapshot: () => {
      const currentId = get().mindmapId;
      const snap = get().conflictSnapshot ?? (currentId ? readConflictSnapshot(currentId) : null);
      if (!snap) return;
      // 仅当仍停留在同一导图时才恢复，避免把快照写到别的导图
      if (get().mindmapId !== snap.mindmapId) {
        set((state) => {
          state.conflictSnapshot = null;
        });
        return;
      }
      rt.commitInlineEditor(true);
      pushHistory(get().document, captureUiSnapshot(get()));
      rt.lastCoalesce = null;
      rt.autoFoldedNodeIds.clear();
      set((state) => {
        state.document = snap.document;
        state.editingNodeId = null;
        state.editingNoteNodeId = null;
        state.currentView = snap.currentView;
        state.focusedNodeId = snap.focusedNodeId;
        state.layoutId = snap.layoutId;
        state.layoutDirection = snap.layoutDirection;
        state.styleId = normalizeStyleId(snap.styleId);
        state.edgeType = snap.edgeType;
        if (snap.spacingTier) state.spacingTier = snap.spacingTier;
        if (typeof snap.taperedEdges === 'boolean') state.taperedEdges = snap.taperedEdges;
        state.isDirty = true;
        state._documentVersion += 1;
        state.conflictSnapshot = null;
      });
      const nextState = get();
      if (nextState.mindmapId) {
        // 先同步落盘草稿再清冲突槽，保证任意时刻至少有一份持久化拷贝存活
        if (persistDraftNow(true)) clearResolvedConflict(snap);
        else set({ conflictSnapshot: snap });
      }
      // 以重载后的最新基线保存，使"我的修改"覆盖服务端
      debounceSave();
    },

    // 将冲突快照另存为一份全新的导图副本，落盘成功后再清除冲突持久化槽
    saveConflictAsCopy: async (customTitle?: string) => {
      const currentId = get().mindmapId;
      const snap = get().conflictSnapshot ?? (currentId ? readConflictSnapshot(currentId) : null);
      if (!snap) return null;

      const explicitTitle = customTitle?.trim();
      const isEnLocale = (i18next.language ?? '').toLowerCase().startsWith('en');
      const fallbackRootText = isEnLocale ? 'Central Topic' : '中心主题';
      const rawDefaultRootText = i18next.isInitialized
        ? i18next.t('defaultRootText', { ns: 'mindmap', defaultValue: fallbackRootText })
        : fallbackRootText;
      const baseTitle =
        snap.document.root.text?.trim() ||
        (get().mindmapId === snap.mindmapId ? get().metadata?.title?.trim() : undefined) ||
        rawDefaultRootText ||
        fallbackRootText;
      const now = new Date();
      const pad2 = (n: number) => String(n).padStart(2, '0');
      const formattedTime = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
      const fallbackCopyTitle = isEnLocale
        ? `${baseTitle} (Conflict Copy ${formattedTime})`
        : `${baseTitle}（冲突副本 ${formattedTime}）`;
      const translatedCopyTitle = i18next.isInitialized
        ? i18next.t('store.conflictCopyTitle', {
            ns: 'mindmap',
            title: baseTitle,
            time: formattedTime,
            defaultValue: fallbackCopyTitle,
          })
        : '';
      const copyTitle =
        explicitTitle && explicitTitle.length > 0
          ? explicitTitle
          : translatedCopyTitle && translatedCopyTitle !== 'store.conflictCopyTitle'
            ? translatedCopyTitle
            : fallbackCopyTitle;

      const resolvedStyleId = normalizeStyleId(snap.styleId || 'default');
      const resolvedSpacingTier = snap.spacingTier ?? 'default';
      const resolvedTaperedEdges = typeof snap.taperedEdges === 'boolean' ? snap.taperedEdges : true;
      const docForCopy = {
        ...snap.document,
        meta: {
          ...snap.document.meta,
          lastFocusId: snap.focusedNodeId || undefined,
          updatedAt: new Date().toISOString(),
          renderConfig: {
            layoutId: snap.layoutId || 'tree',
            direction: snap.layoutDirection || 'right',
            styleId: resolvedStyleId,
            edgeType: snap.edgeType || 'bezier',
            spacingTier: resolvedSpacingTier,
            taperedEdges: resolvedTaperedEdges,
            layoutConfig: {
              ...DEFAULT_LAYOUT_CONFIG,
              direction: snap.layoutDirection || 'right',
              spacingTier: resolvedSpacingTier,
            },
          },
        },
      };

      const created = await api.createMindMap({
        title: copyTitle,
        content: JSON.stringify(docForCopy),
        defaultView: snap.currentView || 'mindmap',
      });

      const activeSnapshot = get().conflictSnapshot;
      if (activeSnapshot?.mindmapId === snap.mindmapId && activeSnapshot !== snap) return created.id;
      clearResolvedConflict(snap, true);
      if (activeSnapshot === snap) {
        set((state) => {
          state.conflictSnapshot = null;
        });
      }
      return created.id;
    },

    // 放弃暂存快照，采用已重载的服务端版本
    dismissConflictSnapshot: () => {
      const currentId = get().mindmapId;
      const snap = get().conflictSnapshot ?? (currentId ? readConflictSnapshot(currentId) : null);
      set((state) => {
        state.conflictSnapshot = null;
      });
      if (snap) clearResolvedConflict(snap, true);
    },

    markDirty: () => {
      set((state) => {
        state.isDirty = true;
        state._documentVersion += 1;
      });
      scheduleDraftPersist();
      debounceSave();
    },

    // 同步写入 localStorage 草稿（组件卸载 / beforeunload / pagehide 时调用）
    saveDraftSync: () => {
      rt.commitInlineEditor();
      persistDraftNow();
    },
  };
};
