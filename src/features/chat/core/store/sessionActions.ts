import type { AttachmentMeta } from '../types/message';
import type { ChatStore } from '../types';
import { COMPOSER_PANEL_KEYS, type ChatParams, type PanelStates } from '../types/common';
import type { ChatStoreState, SetState, GetState } from './types';
import { createDefaultChatParams, createDefaultPanelStates } from './types';
import { getErrorMessage } from '@/utils/errorUtils';
import { cancelPdfProcessing } from '@/api/vfsPdfProcessingApi';
import { logAttachment } from '../../debug/chatV2Logger';
import { modeRegistry } from '../../registry';
import { TERMINAL_STAGES, usePdfProcessingStore } from '@/features/pdf/stores/pdfProcessingStore';
import { refreshPdfProcessingStatus } from '@/hooks/usePdfProcessingProgress';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { revokeAttachmentBlobUrls } from './attachmentBlobUtils';
import { resetTransientRuntimes } from './transientRuntimeRegistry';
import { useSessionListStore } from '../../stores/sessionListStore';
import {
  createToolApprovalSlice,
  ensurePlanGateEventHandlerRegistered,
} from './slices/toolApprovalSlice';
import { createCompactionSlice } from './slices/compactionSlice';

const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;

/**
 * remove/clear 语义收敛（SSOT）：取消后端 PDF 处理属于"移除附件"动作本身，
 * 由 store 统一 fire-and-forget，UI 只负责传 id，不再各自补偿取消/释放逻辑。
 */
function cancelAttachmentProcessing(attachmentId: string, sourceId: string): boolean {
  const store = usePdfProcessingStore.getState();
  const previous = store.get(sourceId);
  // A PDF reader can still be using the page status after the chat removes its chip.
  const canClear = !previous || previous.mediaType === 'image';
  const reportError = (error: unknown) => {
    logAttachment('store', 'cancel_processing_failed', {
      attachmentId,
      sourceId,
      error: getErrorMessage(error),
    }, 'warning');
  };
  void cancelPdfProcessing(sourceId).catch(reportError).then((cancelled) => {
    if (cancelled === undefined || canClear || TERMINAL_STAGES.has(previous.stage)) return;
    if (store.get(sourceId) !== previous) return;
    return refreshPdfProcessingStatus(
      sourceId,
      () => store.get(sourceId) === previous,
      cancelled ? { stage: 'cancelled' } : undefined,
    );
  }).catch(reportError);
  return canClear;
}

// While resource creation is pending, the uploader is the only caller that
// knows whether the VFS created a new source or returned a shared one.
export function cancelUnlinkedAttachmentProcessing(attachmentId: string, sourceId: string): void {
  if (cancelAttachmentProcessing(attachmentId, sourceId)) {
    usePdfProcessingStore.getState().remove(sourceId);
  }
}

export function createSessionActions(
  set: SetState,
  getState: GetState,
  scheduleAutoSaveIfReady: () => void,
  isAttachmentSourceShared: (sourceId: string) => boolean = () => false,
) {
  return {
    setChatParams: (params: Partial<ChatParams>): void => {
      set((s) => ({
        chatParams: { ...s.chatParams, ...params },
      }));
      scheduleAutoSaveIfReady();
    },

    resetChatParams: (): void => {
      const current = getState().chatParams;
      const defaults = createDefaultChatParams();
      const keepPinned = current.modelIdPinnedByUser === true;
      set({
        chatParams: {
          ...defaults,
          modelId: keepPinned ? current.modelId : defaults.modelId,
          modelDisplayName: keepPinned ? current.modelDisplayName : defaults.modelDisplayName,
          modelIdPinnedByUser: keepPinned,
        },
      });
      scheduleAutoSaveIfReady();
    },

    setSkillStateJson: (value: string | null): void => {
      set({ skillStateJson: value });
      scheduleAutoSaveIfReady();
    },

    setFeature: (key: string, enabled: boolean): void => {
      set((s) => {
        const newFeatures = new Map(s.features);
        newFeatures.set(key, enabled);
        return { features: newFeatures };
      });
      scheduleAutoSaveIfReady();
    },

    toggleFeature: (key: string): void => {
      set((s) => {
        const newFeatures = new Map(s.features);
        newFeatures.set(key, !s.features.get(key));
        return { features: newFeatures };
      });
      scheduleAutoSaveIfReady();
    },

    getFeature: (key: string): boolean => {
      return getState().features.get(key) ?? false;
    },

    setModeState: (state: Record<string, unknown> | null): void => {
      set({ modeState: state });
      scheduleAutoSaveIfReady();
    },

    updateModeState: (updates: Record<string, unknown>): void => {
      set((s) => ({
        modeState: s.modeState ? { ...s.modeState, ...updates } : updates,
      }));
      scheduleAutoSaveIfReady();
    },

    setTitle: async (title: string): Promise<void> => {
      const currentState = getState();
      const previousTitle = currentState.title;
      const targetSessionId = currentState.sessionId;
      const updateSessionTitleInList = (nextTitle: string) => {
        if (!targetSessionId) return;
        useSessionListStore.setState((listState) => {
          if (!listState.sessions.some((session) => session.id === targetSessionId)) {
            return listState;
          }
          return {
            sessions: listState.sessions.map((session) =>
              session.id === targetSessionId ? { ...session, title: nextTitle } : session,
            ),
          };
        });
      };

      set({ title });
      updateSessionTitleInList(title);
      console.log('[ChatStore] Title set:', title);

      const updateSessionSettingsCallback = (getState() as ChatStoreState & ChatStore & {
        _updateSessionSettingsCallback?: ((settings: { title?: string }) => Promise<void>) | null;
      })._updateSessionSettingsCallback;

      if (updateSessionSettingsCallback) {
        try {
          await updateSessionSettingsCallback({ title });
        } catch (error) {
          console.error('[ChatStore] setTitle sync failed:', getErrorMessage(error));
          set({ title: previousTitle });
          updateSessionTitleInList(previousTitle);
          throw error;
        }
      }

      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('chat-v2:sessions-updated'));
      }
    },

    setDescription: (description: string): void => {
      set({ description });
      console.log('[ChatStore] Description set:', description);
    },

    setSummary: (title: string, description: string): void => {
      set({ title, description });
      console.log('[ChatStore] Summary set:', { title, description });
    },

    setInputValue: (value: string): void => {
      // Cold starts and reloads may both publish an empty placeholder.
      // Only a transition from text to empty can start a new clear.
      if (!value && !getState().inputValue) return;
      set({ inputValue: value, inputValueDirty: true });
      scheduleAutoSaveIfReady();
    },

    addAttachment: (attachment: AttachmentMeta): void => {
      set((s) => {
        if (attachment.resourceId) {
          const exists = s.attachments.some((a) => a.resourceId === attachment.resourceId);
          if (exists) {
            console.log('[ChatStore] addAttachment: 相同 resourceId 已存在（跳过）', attachment.resourceId);
            return {};
          }
        }
        return { attachments: [...s.attachments, attachment] };
      });
    },

    updateAttachment: (attachmentId: string, updates: Partial<AttachmentMeta>): void => {
      set((s) => {
        const attachments = s.attachments.map((a) =>
          a.id === attachmentId ? { ...a, ...updates } : a,
        );
        if (!updates.resourceId) return { attachments };
        // Upload completion order is independent of the order of the visible
        // chips. Reorder only the linked file slots, leaving other refs in place.
        const positions = new Map(attachments.map((file, i) => [file.resourceId, i]));
        const ordered = s.pendingContextRefs.filter(ref => positions.has(ref.resourceId))
          .sort((a, b) => positions.get(a.resourceId)! - positions.get(b.resourceId)!);
        let next = 0;
        const pendingContextRefs = s.pendingContextRefs.map(ref =>
          positions.has(ref.resourceId) ? ordered[next++] : ref);
        return pendingContextRefs.some((ref, index) => ref !== s.pendingContextRefs[index])
          ? { attachments, pendingContextRefs, pendingContextRefsDirty: true }
          : { attachments };
      });
    },

    removeAttachment: (attachmentId: string): void => {
      const state = getState();
      const attachment = state.attachments.find((a) => a.id === attachmentId);
      const remainingAttachments = state.attachments.filter((a) => a.id !== attachmentId);

      logAttachment('store', 'remove_attachment', {
        attachmentId,
        sourceId: attachment?.sourceId,
        resourceId: attachment?.resourceId,
        fileName: attachment?.name,
        status: attachment?.status,
      });

      if (
        attachment?.sourceId &&
        attachment.uploadStage !== 'creating' &&
        !remainingAttachments.some((a) => a.sourceId === attachment.sourceId) &&
        !isAttachmentSourceShared(attachment.sourceId)
      ) {
        if (cancelAttachmentProcessing(attachmentId, attachment.sourceId)) {
          usePdfProcessingStore.getState().remove(attachment.sourceId);
        }
      }

      set((s) => ({
        attachments: s.attachments.filter((a) => a.id !== attachmentId),
      }));

      if (attachment?.resourceId && !remainingAttachments.some((a) => a.resourceId === attachment.resourceId)) {
        state.removeContextRef(attachment.resourceId);
        console.log('[ChatStore] removeAttachment: Removed ContextRef for', attachment.resourceId);
      }

      if (attachment?.previewUrl?.startsWith('blob:') &&
        !remainingAttachments.some((a) => a.previewUrl === attachment.previewUrl)) {
        URL.revokeObjectURL(attachment.previewUrl);
        console.log('[ChatStore] removeAttachment: Revoked Blob URL');
      }
    },

    clearAttachments: (): void => {
      const state = getState();
      const attachmentCount = state.attachments.length;
      const attachmentInfo = state.attachments.map((a) => ({
        id: a.id,
        sourceId: a.sourceId,
        name: a.name,
        status: a.status,
      }));
      logAttachment('store', 'clear_attachments_start', {
        count: attachmentCount,
        attachments: attachmentInfo,
      });

      const sourceIds = new Set<string>();
      for (const att of state.attachments) {
        if (att.sourceId && att.uploadStage !== 'creating' &&
          !sourceIds.has(att.sourceId) && !isAttachmentSourceShared(att.sourceId)) {
          sourceIds.add(att.sourceId);
          if (cancelAttachmentProcessing(att.id, att.sourceId)) {
            usePdfProcessingStore.getState().remove(att.sourceId);
          }
        }
      }

      const blobUrls = [...new Set(state.attachments
        .filter((a) => a.previewUrl?.startsWith('blob:'))
        .map((a) => a.previewUrl!))];
      for (const url of blobUrls) {
        URL.revokeObjectURL(url);
      }
      if (blobUrls.length > 0) {
        console.log('[ChatStore] clearAttachments: Revoked', blobUrls.length, 'Blob URLs');
      }

      const resourceIds = [...new Set(state.attachments
        .filter((a) => a.resourceId)
        .map((a) => a.resourceId!))];

      set({ attachments: [] });

      for (const resourceId of resourceIds) {
        state.removeContextRef(resourceId);
      }
      if (resourceIds.length > 0) {
        console.log('[ChatStore] clearAttachments: Removed', resourceIds.length, 'ContextRefs');
      }
    },

    setPanelState: (panel: keyof PanelStates, open: boolean): void => {
      set((s) => {
        const nextPanelStates = { ...s.panelStates, [panel]: open };
        if (open) {
          COMPOSER_PANEL_KEYS.forEach((otherPanel) => {
            if (otherPanel !== panel) {
              nextPanelStates[otherPanel] = false;
            }
          });
        }
        return { panelStates: nextPanelStates };
      });
    },

    initSession: async (mode: string, initConfig?: Record<string, unknown>): Promise<void> => {
      const presetModeState = getState().modeState;

      ensurePlanGateEventHandlerRegistered();
      resetTransientRuntimes(getState().setPendingApproval);
      revokeAttachmentBlobUrls(getState().attachments);

      set({
        mode,
        sessionStatus: 'idle',
        messageMap: new Map(),
        messageOrder: [],
        blocks: new Map(),
        currentStreamingMessageId: null,
        activeBlockIds: new Set(),
        streamingVariantIds: new Set(),
        pendingContextRefs: [],
        pendingContextRefsDirty: false,
        chatParams: createDefaultChatParams(),
        features: new Map(),
        modeState: presetModeState,
        inputValue: '',
        inputValueDirty: false,
        attachments: [],
        panelStates: createDefaultPanelStates(),
        authorityMode: 'craft',
        permissionPreset: 'relaxed',
        permissionPresetSyncing: false,
        authorityAskBlockedHint: false,
        goal: null,
        pendingBlockingInteraction: null,
        pendingApprovalRequest: null,
      });

      const modePlugin = modeRegistry.getResolved(mode);
      if (modePlugin?.onInit) {
        try {
          await modePlugin.onInit(getState(), initConfig as Record<string, unknown> | undefined);
          console.log('[ChatV2:Store] Mode plugin initialized:', mode, 'config:', initConfig);
        } catch (error) {
          console.error('[ChatV2:Store] Mode plugin init failed:', mode, error);
        }
      }
    },

    loadSession: async (_sessionId: string): Promise<void> => {
      const loadCallback = (getState() as ChatStoreState & ChatStore & {
        _loadCallback?: (() => Promise<void>) | null;
      })._loadCallback;

      if (loadCallback) {
        await loadCallback();
      } else {
        console.warn(
          '[ChatStore] loadSession: No load callback set. Use setLoadCallback() to inject load logic.',
        );
      }
    },

    saveSession: async (): Promise<void> => {
      const state = getState() as ChatStoreState & ChatStore & { _saveCallback?: (() => Promise<void>) | null };
      if (state._saveCallback) {
        try {
          await state._saveCallback();
          console.log('[ChatStore] saveSession completed via callback');
        } catch (error) {
          console.error('[ChatStore] saveSession failed:', error);
          throw error;
        }
      } else {
        console.warn(
          '[ChatStore] saveSession: No save callback set. Use setSaveCallback() to inject save logic.',
        );
      }
    },

    ...createToolApprovalSlice(set, getState),
    ...createCompactionSlice(set, getState),
  };
}

ensurePlanGateEventHandlerRegistered();
