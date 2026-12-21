import type { ContextRef } from '../../../context/types';
import i18n from 'i18next';
import type { AttachmentMeta, MessageMeta } from '../../types/message';
import type { BlockStatus, BlockType } from '../../types/block';
import type { ChatStore, DeliverOutcome, DeliverSuperInboxOptions } from '../../types';
import { RetiredDraftError } from '../../types/queue';
import type { ChatStoreState, GetState, SetState } from '../types';
import { getErrorMessage } from '@/utils/errorUtils';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { modeRegistry } from '../../../registry';
import { batchUpdate, updateSingleBlock } from '../immerHelpers';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { consumeSubmittedContext, revokeAttachmentBlobUrls, submittedRefs } from '../attachmentBlobUtils';
import { isStoreSubagentSession } from '../../subagentSession';
import {
  IS_VITEST,
  OPERATION_LOCK_TIMEOUT_MS,
  generateId,
  showOperationLockNotification,
} from './storeHelpers';

const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;

export function createMessageSlice(
  set: SetState,
  getState: GetState,
) {
  let lockWatchdogTimer: ReturnType<typeof setTimeout> | null = null;

  return {
    cancelLockWatchdog: (): void => {
      if (lockWatchdogTimer) {
        clearTimeout(lockWatchdogTimer);
        lockWatchdogTimer = null;
      }
    },

    sendMessage: async (
      content: string,
      attachments?: AttachmentMeta[],
      queuedRefs?: ContextRef[],
    ): Promise<void> => {
      if (isStoreSubagentSession(getState())) {
        console.warn('[ChatStore] sendMessage blocked for read-only subagent session');
        return;
      }
      const submitted = getState();
      if (submitted.getSendSignal?.().aborted) {
        throw new DOMException(i18n.t('chatV2:inputBar.streamStopped'), 'AbortError');
      }
      const sendCallback = submitted._sendCallback;

      const userMessageId = generateId('msg');
      const assistantMessageId = generateId('msg');

      if (sendCallback && attachments && !queuedRefs) {
        // An explicit composer submission owns its context as soon as the editor
        // clears. Use the same recovery slot and local commit as a dequeued turn.
        if (submitted.preparingQueuedMessage) throw new Error(i18n.t('chatV2:inputBar.sendGuard.notReady'));
        const refs = submittedRefs(submitted.attachments, attachments, submitted.pendingContextRefs);
        const preparing = {
          id: generateId('q'), content, attachments, createdAt: Date.now(), status: 'draft' as const,
          contextRefs: refs.filter(ref => !ref.isSticky && !ref.autoLoaded),
        };
        const remaining = submitted.attachments.filter(file => !attachments.includes(file));
        const remainingRefs = submitted.pendingContextRefs.filter(ref => ref.isSticky || !refs.includes(ref));
        set({
          preparingQueuedMessage: preparing,
          attachments: remaining,
          pendingContextRefs: remainingRefs,
          pendingContextRefsDirty: submitted.pendingContextRefsDirty || submitted.pendingContextRefs.length !== remainingRefs.length,
        });
        if (getState().preparingQueuedMessage !== preparing) {
          throw new RetiredDraftError(i18n.t('chatV2:inputBar.streamStopped'));
        }
        try {
          await sendCallback(content, attachments, userMessageId, assistantMessageId, refs);
        } catch (error) {
          const current = getState();
          if (current.preparingQueuedMessage === preparing) {
            // The composer restores the original text or keeps a separate manual
            // draft when the user has already started a different message.
            const untouched = current.inputValue === submitted.inputValue &&
              current.attachments === remaining && current.pendingContextRefs === remainingRefs;
            set({
              preparingQueuedMessage: null,
              ...(untouched && {
                attachments: submitted.attachments, pendingContextRefs: submitted.pendingContextRefs, pendingContextRefsDirty: true,
              }),
            });
          } else if (!(error instanceof RetiredDraftError)) {
            revokeAttachmentBlobUrls(attachments);
          }
          throw error;
        }
        if (getState().preparingQueuedMessage === preparing) set({ preparingQueuedMessage: null });
        revokeAttachmentBlobUrls(attachments);
      } else if (sendCallback) {
        await sendCallback(content, attachments, userMessageId, assistantMessageId, queuedRefs);
      } else {
        if (!IS_VITEST) {
          console.warn(
            '[ChatStore] sendMessage: No send callback set. Use setSendCallback() to inject backend logic. ' +
            'Message will only be added locally.',
          );
        }
        await getState().sendMessageWithIds(
          content,
          attachments,
          userMessageId,
          assistantMessageId,
          queuedRefs,
        );
      }
    },

    wakeSession: async (content: string): Promise<void> => {
      const state = getState();
      if (isStoreSubagentSession(state)) {
        console.warn('[ChatStore] wakeSession blocked for read-only subagent session');
        return;
      }
      if (!state.canSend()) {
        throw new Error(i18n.t('chatV2:store.cannotSendWhileStreaming'));
      }
      if (!content.trim()) {
        throw new Error('Wake content cannot be empty');
      }

      const assistantMessageId = generateId('msg');
      const assistantMessage = {
        id: assistantMessageId,
        role: 'assistant' as const,
        blockIds: [] as string[],
        timestamp: Date.now(),
        _meta: {
          modelId: state.chatParams.modelDisplayName || state.chatParams.modelId,
          modelDisplayName: state.chatParams.modelDisplayName,
          chatParams: { ...state.chatParams },
        },
      };
      const wakeCallback = (state as ChatStoreState & ChatStore)._wakeSessionCallback;

      set((s) => ({
        sessionStatus: 'streaming',
        messageMap: new Map(s.messageMap).set(assistantMessageId, assistantMessage),
        messageOrder: [...s.messageOrder, assistantMessageId],
        currentStreamingMessageId: assistantMessageId,
      }));

      try {
        if (!wakeCallback) {
          if (!IS_VITEST) {
            console.warn(
              '[ChatStore] wakeSession: No callback set. Use setWakeSessionCallback() to inject backend logic.',
            );
          }
          throw new Error('Wake session callback is not set');
        }
        await wakeCallback(content, assistantMessageId);
      } catch (error) {
        set((s) => {
          const messageMap = new Map(s.messageMap);
          messageMap.delete(assistantMessageId);
          return {
            sessionStatus: 'idle',
            currentStreamingMessageId: null,
            messageMap,
            messageOrder: s.messageOrder.filter((id) => id !== assistantMessageId),
            activeBlockIds: new Set(),
          };
        });
        throw error;
      }
    },

    deliverSuperInbox: async (
      opts?: DeliverSuperInboxOptions,
    ): Promise<DeliverOutcome> => {
      const state = getState();
      if (isStoreSubagentSession(state)) {
        return { status: 'disabled' };
      }
      if (!state.canSend()) {
        return { status: 'busy' };
      }
      const deliverCallback = (state as ChatStoreState & ChatStore)._deliverInboxCallback;
      if (!deliverCallback) {
        if (!IS_VITEST) {
          console.warn(
            '[ChatStore] deliverSuperInbox: No callback set. Use setDeliverInboxCallback() to inject backend logic.',
          );
        }
        return { status: 'disabled' };
      }

      const userMessageId = generateId('msg');
      const assistantMessageId = generateId('msg');
      const assistantMessage = {
        id: assistantMessageId,
        role: 'assistant' as const,
        blockIds: [] as string[],
        timestamp: Date.now(),
        _meta: {
          modelId: state.chatParams.modelDisplayName || state.chatParams.modelId,
          modelDisplayName: state.chatParams.modelDisplayName,
          chatParams: { ...state.chatParams },
        },
      };

      set((s) => ({
        sessionStatus: 'streaming',
        messageMap: new Map(s.messageMap).set(assistantMessageId, assistantMessage),
        messageOrder: [...s.messageOrder, assistantMessageId],
        currentStreamingMessageId: assistantMessageId,
      }));

      const rollbackPlaceholder = () => {
        set((s) => {
          const messageMap = new Map(s.messageMap);
          messageMap.delete(assistantMessageId);
          const stillOwned = s.currentStreamingMessageId === assistantMessageId;
          return {
            messageMap,
            messageOrder: s.messageOrder.filter((id) => id !== assistantMessageId),
            ...(stillOwned
              ? {
                  sessionStatus: 'idle' as const,
                  currentStreamingMessageId: null,
                  activeBlockIds: new Set<string>(),
                }
              : {}),
          };
        });
      };

      let outcome: DeliverOutcome;
      try {
        outcome = await deliverCallback(userMessageId, assistantMessageId, opts?.force === true);
      } catch (error) {
        rollbackPlaceholder();
        throw error;
      }

      if (outcome.status !== 'started') {
        rollbackPlaceholder();
        return outcome;
      }

      const backendUser = outcome.userMessage;
      const targetAssistantId = outcome.assistantMessageId || assistantMessageId;
      const userBlockId = generateId('blk');
      const ts = Number.isFinite(backendUser.timestampMs) ? backendUser.timestampMs : Date.now();
      const userBlock = {
        id: userBlockId,
        type: 'content' as BlockType,
        status: 'success' as BlockStatus,
        messageId: backendUser.id,
        content: backendUser.content,
        startedAt: ts,
        endedAt: ts,
      };
      const userMessage = {
        id: backendUser.id,
        role: 'user' as const,
        blockIds: [userBlockId],
        timestamp: ts,
        _meta: { inboundOrigin: backendUser.inboundOrigin },
      };

      set((s) => {
        if (s.messageMap.has(backendUser.id)) {
          return {};
        }
        const order = s.messageOrder.slice();
        let anchor = order.indexOf(targetAssistantId);
        if (anchor < 0) anchor = order.indexOf(assistantMessageId);
        if (anchor < 0) {
          order.push(backendUser.id);
        } else {
          order.splice(anchor, 0, backendUser.id);
        }
        return {
          messageMap: new Map(s.messageMap).set(backendUser.id, userMessage),
          messageOrder: order,
          blocks: new Map(s.blocks).set(userBlockId, userBlock),
        };
      });

      return outcome;
    },

    sendMessageWithIds: async (
      content: string,
      attachments: AttachmentMeta[] | undefined,
      userMessageId: string,
      assistantMessageId: string,
      turnRefs?: ContextRef[],
      submittedDraft?: Pick<ChatStore, 'inputValue' | 'attachments' | 'pendingContextRefs'>,
    ): Promise<void> => {
      const state = getState();
      if (isStoreSubagentSession(state)) {
        console.warn('[ChatStore] sendMessageWithIds blocked for read-only subagent session');
        return;
      }
      if (!state.canSend()) {
        throw new Error(i18n.t('chatV2:store.cannotSendWhileStreaming'));
      }

      const sendSignal = state.getSendSignal?.();
      set({ sessionStatus: 'sending' });

      try {
        getState().repairSkillState();
        const modePlugin = modeRegistry.getResolved(state.mode);
        if (modePlugin?.onSendMessage) {
          modePlugin.onSendMessage(state, content);
        }
        // Publishing 'sending' can synchronously close the session. Never
        // commit a turn that has just moved back into manual drafts.
        if (sendSignal?.aborted) throw new DOMException(i18n.t('chatV2:inputBar.streamStopped'), 'AbortError');
      } catch (prepError) {
        set({ sessionStatus: 'idle' });
        throw prepError;
      }

      // A queued turn carries its own refs and never consumes the composer.
      // Synchronous callers without an adapter submit the current draft.
      const draft = submittedDraft ?? (turnRefs ? undefined : state);
      const userRefs = turnRefs ?? state.pendingContextRefs;
      const userContextSnapshot = userRefs.length > 0
        ? {
            userRefs: userRefs.map((ref) => ({
              resourceId: ref.resourceId,
              hash: ref.hash,
              typeId: ref.typeId,
              displayName: ref.displayName,
              injectModes: ref.injectModes,
            })),
            retrievalRefs: [],
          }
        : undefined;

      const userMessage = {
        id: userMessageId,
        role: 'user' as const,
        blockIds: [] as string[],
        timestamp: Date.now(),
        attachments: attachments ?? draft?.attachments ?? [],
        _meta: userContextSnapshot ? { contextSnapshot: userContextSnapshot } : undefined,
      };

      const assistantMessage = {
        id: assistantMessageId,
        role: 'assistant' as const,
        blockIds: [] as string[],
        timestamp: Date.now(),
        _meta: {
          modelId: state.chatParams.modelDisplayName || state.chatParams.modelId,
          modelDisplayName: state.chatParams.modelDisplayName,
          chatParams: { ...state.chatParams },
        },
      };

      const userBlockId = generateId('blk');
      const userBlock = {
        id: userBlockId,
        type: 'content' as BlockType,
        status: 'success' as BlockStatus,
        messageId: userMessageId,
        content,
        startedAt: Date.now(),
        endedAt: Date.now(),
      };
      userMessage.blockIds = [userBlockId];

      const remainingContext = draft && consumeSubmittedContext(getState(), draft);

      set((s) => ({
        sessionStatus: 'streaming',
        messageMap: new Map(s.messageMap)
          .set(userMessageId, userMessage)
          .set(assistantMessageId, assistantMessage),
        messageOrder: [...s.messageOrder, userMessageId, assistantMessageId],
        blocks: new Map(s.blocks).set(userBlockId, userBlock),
        currentStreamingMessageId: assistantMessageId,
        // The queued send owns its attachment array, including an empty one.
        // Remove its recovery copy atomically with this exact local turn.
        ...(!draft && s.preparingQueuedMessage?.attachments === attachments && { preparingQueuedMessage: null }),
        ...(draft && {
          ...(s.inputValue === draft.inputValue && { inputValue: '', inputValueDirty: false }),
          ...remainingContext,
        }),
      }));

      if (!IS_VITEST) {
        console.log(
          '[ChatStore] sendMessageWithIds:',
          'user:',
          userMessageId,
          'assistant:',
          assistantMessageId,
        );
      }
    },

    deleteMessage: async (messageId: string): Promise<void> => {
      const state = getState();
      if (isStoreSubagentSession(state)) {
        console.warn('[ChatStore] deleteMessage blocked for read-only subagent session:', messageId);
        return;
      }
      if (!state.canDelete(messageId)) {
        throw new Error(i18n.t('chatV2:store.cannotDeleteLocked'));
      }

      if (state.messageOperationLock) {
        console.warn('[ChatStore] deleteMessage: Operation in progress, ignoring:', state.messageOperationLock);
        showOperationLockNotification(state.sessionId);
        return;
      }

      const message = state.messageMap.get(messageId);
      if (!message) return;

      set({ messageOperationLock: { messageId, operation: 'delete' } });
      if (lockWatchdogTimer) clearTimeout(lockWatchdogTimer);
      lockWatchdogTimer = setTimeout(() => {
        if (getState().messageOperationLock) {
          console.error('[ChatStore] Operation lock timeout, force releasing');
          set({ messageOperationLock: null });
        }
      }, OPERATION_LOCK_TIMEOUT_MS);

      try {
        const deleteCallback = (getState() as ChatStoreState & ChatStore & {
          _deleteCallback?: ((messageId: string) => Promise<void>) | null;
        })._deleteCallback;

        if (deleteCallback) {
          try {
            await deleteCallback(messageId);
          } catch (error) {
            const errorMsg = getErrorMessage(error);
            console.error('[ChatStore] deleteMessage backend failed:', errorMsg);
            const deleteFailedMsg = i18n.t('chatV2:messageItem.actions.deleteFailed');
            showGlobalNotification('error', `${deleteFailedMsg}: ${errorMsg}`);
            throw error;
          }
        }

        set(batchUpdate((draft) => {
          const msg = draft.messageMap.get(messageId);
          if (!msg) return;
          draft.messageMap.delete(messageId);
          msg.blockIds.forEach((blockId) => draft.blocks.delete(blockId));
          if (msg.variants) {
            msg.variants.forEach((variant) => {
              variant.blockIds?.forEach((blockId) => draft.blocks.delete(blockId));
            });
          }
          draft.messageOrder = draft.messageOrder.filter((id) => id !== messageId);
        }));

        console.log('[ChatStore] deleteMessage completed:', messageId);
      } finally {
        if (lockWatchdogTimer) {
          clearTimeout(lockWatchdogTimer);
          lockWatchdogTimer = null;
        }
        set({ messageOperationLock: null });
      }
    },

    editMessage: (messageId: string, content: string): void => {
      const state = getState();
      if (isStoreSubagentSession(state)) {
        console.warn('[ChatStore] editMessage blocked for read-only subagent session:', messageId);
        return;
      }
      if (!state.canEdit(messageId)) {
        throw new Error(i18n.t('chatV2:store.cannotEditLocked'));
      }

      const message = state.messageMap.get(messageId);
      if (!message || message.role !== 'user') return;

      const contentBlockId = message.blockIds.find((id) => {
        const block = state.blocks.get(id);
        return block?.type === 'content';
      });

      if (contentBlockId) {
        set(updateSingleBlock(contentBlockId, (draft) => {
          draft.content = content;
        }));

        const updateBlockContentCallback = (getState() as ChatStoreState & ChatStore & {
          _updateBlockContentCallback?: ((blockId: string, content: string) => Promise<void>) | null;
        })._updateBlockContentCallback;

        if (updateBlockContentCallback) {
          updateBlockContentCallback(contentBlockId, content).catch((error) => {
            console.error('[ChatStore] editMessage sync failed:', getErrorMessage(error));
            showGlobalNotification(
              'warning',
              i18n.t('common:chat.edit_save_failed'),
            );
          });
        }
      }
    },

    updateMessageMeta: (
      messageId: string,
      metaUpdate: Partial<MessageMeta>,
    ): void => {
      const state = getState();
      const message = state.messageMap.get(messageId);
      if (!message) {
        console.warn('[ChatStore] updateMessageMeta: Message not found:', messageId);
        return;
      }

      set((s) => {
        const msg = s.messageMap.get(messageId);
        if (!msg) return {};
        const newMessageMap = new Map(s.messageMap);
        newMessageMap.set(messageId, {
          ...msg,
          _meta: {
            ...msg._meta,
            ...metaUpdate,
          },
        });
        return { messageMap: newMessageMap };
      });

      if (metaUpdate.usage) {
        console.log(
          '[ChatStore] updateMessageMeta: Updated usage for message',
          messageId,
          'source:',
          metaUpdate.usage.source,
          'total:',
          metaUpdate.usage.totalTokens,
        );
      }
    },

    updateMessagePathMap: (
      messageId: string,
      pathMap: Record<string, string>,
    ): void => {
      const state = getState();
      const message = state.messageMap.get(messageId);
      if (!message) {
        console.warn('[ChatStore] updateMessagePathMap: Message not found:', messageId);
        return;
      }

      set((s) => {
        const msg = s.messageMap.get(messageId);
        if (!msg) return {};

        const newMessageMap = new Map(s.messageMap);
        const existingSnapshot = msg._meta?.contextSnapshot;
        newMessageMap.set(messageId, {
          ...msg,
          _meta: {
            ...msg._meta,
            contextSnapshot: existingSnapshot
              ? {
                  ...existingSnapshot,
                  pathMap: {
                    ...existingSnapshot.pathMap,
                    ...pathMap,
                  },
                }
              : {
                  userRefs: [],
                  retrievalRefs: [],
                  pathMap,
                },
          },
        });

        return { messageMap: newMessageMap };
      });

      console.log(
        '[ChatStore] updateMessagePathMap: Updated pathMap for message',
        messageId,
        'entries:',
        Object.keys(pathMap).length,
      );
    },
  };
}
