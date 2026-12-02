import i18n from 'i18next';
import type { Message, VariantStatus } from '../../types/message';
import type { Block } from '../../types/block';
import type { ContextRef } from '../../../resources/types';
import type { EditMessageResult, RetryMessageResult } from '../../../adapters/types';
import type { ChatStore } from '../../types';
import type { ChatStoreState, GetState, SetState } from '../types';
import { getErrorMessage } from '@/utils/errorUtils';
import { logChatV2 } from '../../../debug/chatV2Logger';
import { blockRegistry, modeRegistry } from '../../../registry';
import { chunkBuffer } from '../../middleware/chunkBuffer';
import { clearBridgeState, clearEventContext } from '../../middleware/eventBridge';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { isStoreSubagentSession } from '../../subagentSession';
import { resetTransientRuntimes } from '../transientRuntimeRegistry';
import { debouncedSwitchVariantBackend } from '../variantActions';
import {
  IS_VITEST,
  deepCloneForSnapshot,
  showOperationLockNotification,
} from './storeHelpers';

const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;

export function createMessageRegenerateSlice(
  set: SetState,
  getState: GetState,
) {
  return {
    editAndResend: async (
      messageId: string,
      newContent: string,
    ): Promise<void> => {
      logChatV2('message', 'store', 'editAndResend_called', {
        messageId,
        newContentLength: newContent.length,
      }, 'info', { messageId });

      const state = getState();
      if (isStoreSubagentSession(state)) {
        console.warn('[ChatStore] editAndResend blocked for read-only subagent session:', messageId);
        return;
      }

      const canEditResult = state.canEdit(messageId);
      logChatV2('message', 'store', 'editAndResend_canEdit_check', {
        messageId,
        canEdit: canEditResult,
        sessionStatus: state.sessionStatus,
        activeBlockIds: Array.from(state.activeBlockIds),
      }, canEditResult ? 'info' : 'warning', { messageId });

      if (!canEditResult) {
        throw new Error(i18n.t('chatV2:store.cannotEditLocked'));
      }

      if (state.messageOperationLock) {
        logChatV2('message', 'store', 'editAndResend_operation_locked', {
          messageId,
          existingLock: state.messageOperationLock,
        }, 'warning', { messageId });
        console.warn('[ChatStore] editAndResend: Operation in progress, ignoring:', state.messageOperationLock);
        showOperationLockNotification(state.sessionId);
        return;
      }

      const message = state.messageMap.get(messageId);
      if (!message) {
        throw new Error(i18n.t('chatV2:store.messageNotFound'));
      }
      if (message.role !== 'user') {
        throw new Error(i18n.t('chatV2:store.canOnlyEditUser'));
      }

      const modePlugin = modeRegistry.getResolved(state.mode);
      if (modePlugin?.onSendMessage) {
        modePlugin.onSendMessage(state, newContent);
      }

      set({ messageOperationLock: { messageId, operation: 'edit' } });

      const editAndResendCallback = (getState() as ChatStoreState & ChatStore & {
        _editAndResendCallback?: ((
          messageId: string,
          newContent: string,
          newContextRefs?: ContextRef[],
        ) => Promise<EditMessageResult>) | null;
      })._editAndResendCallback;

      if (!editAndResendCallback) {
        logChatV2('message', 'store', 'editAndResend_callback_missing', {
          messageId,
        }, 'error', { messageId });
        console.warn(
          '[ChatStore] editAndResend: No callback set. Use setEditAndResendCallback() to inject logic.',
        );
        set({ messageOperationLock: null });
        return;
      }

      const currentState = getState();
      const snapshotMessageMap = new Map(currentState.messageMap);
      const snapshotMessageOrder = [...currentState.messageOrder];
      const snapshotBlocks = new Map(currentState.blocks);

      snapshotMessageMap.set(messageId, deepCloneForSnapshot(message));

      const contentBlockId = message.blockIds.find((id) => {
        const block = currentState.blocks.get(id);
        return block?.type === 'content';
      });
      const originalContentBlock = contentBlockId
        ? deepCloneForSnapshot(currentState.blocks.get(contentBlockId) ?? null)
        : null;
      if (contentBlockId && originalContentBlock) {
        snapshotBlocks.set(contentBlockId, originalContentBlock);
      }

      const messageIndex = currentState.messageOrder.indexOf(messageId);
      const messagesToDelete = messageIndex >= 0
        ? currentState.messageOrder.slice(messageIndex + 1)
        : [];

      if (contentBlockId) {
        set((s) => {
          const block = s.blocks.get(contentBlockId);
          if (block) {
            const newBlocks = new Map(s.blocks);
            newBlocks.set(contentBlockId, { ...block, content: newContent });
            return { blocks: newBlocks };
          }
          return {};
        });
      }

      if (messagesToDelete.length > 0) {
        logChatV2('message', 'store', 'editAndResend_deleting_messages', {
          messageId,
          messagesToDelete,
          count: messagesToDelete.length,
        }, 'info', { messageId });
        console.log('[ChatStore] editAndResend: Deleting subsequent messages:', messagesToDelete);
        set((s) => {
          const newMessageMap = new Map(s.messageMap);
          const newBlocks = new Map(s.blocks);
          for (const msgId of messagesToDelete) {
            const msg = newMessageMap.get(msgId);
            if (msg) {
              msg.blockIds.forEach((blockId) => newBlocks.delete(blockId));
              newMessageMap.delete(msgId);
            }
          }
          return {
            messageMap: newMessageMap,
            messageOrder: s.messageOrder.filter((id) => !messagesToDelete.includes(id)),
            blocks: newBlocks,
          };
        });
      }

      set({ sessionStatus: 'streaming' });

      logChatV2('message', 'store', 'editAndResend_streaming_started', {
        messageId,
        newContentLength: newContent.length,
      }, 'info', { messageId });

      console.log('[ChatStore] editAndResend:', messageId, 'new content length:', newContent.length);

      try {
        const pendingRefs = currentState.pendingContextRefs;
        const pendingRefsDirty = currentState.pendingContextRefsDirty === true;
        const newContextRefs: ContextRef[] | undefined = pendingRefsDirty
          ? [...pendingRefs]
          : undefined;

        const result = await editAndResendCallback(messageId, newContent, newContextRefs);
        const newMessageId = result.newMessageId;

        if (result.deletedMessageIds && result.deletedMessageIds.length > 0) {
          const deletedIds = result.deletedMessageIds;
          logChatV2('message', 'store', 'editAndResend_sync_deleted_messages', {
            messageId,
            deletedIds,
            count: deletedIds.length,
          }, 'info', { messageId });

          set((s) => {
            const newMessageMap = new Map(s.messageMap);
            const newBlocks = new Map(s.blocks);
            const deletedSet = new Set(deletedIds);

            for (const deletedId of deletedIds) {
              const msg = newMessageMap.get(deletedId);
              if (msg) {
                msg.blockIds.forEach((blockId) => newBlocks.delete(blockId));
                if (msg.variants) {
                  msg.variants.forEach((v) => {
                    v.blockIds?.forEach((blockId) => newBlocks.delete(blockId));
                  });
                }
                newMessageMap.delete(deletedId);
              }
            }

            return {
              messageMap: newMessageMap,
              messageOrder: s.messageOrder.filter((id) => !deletedSet.has(id)),
              blocks: newBlocks,
            };
          });

          console.log('[ChatStore] editAndResend: Synced deleted messages from backend:', deletedIds);
        }

        if (newMessageId) {
          const currentChatParams = getState().chatParams;
          const newAssistantMessage = {
            id: newMessageId,
            role: 'assistant' as const,
            blockIds: [] as string[],
            timestamp: Date.now(),
            _meta: {
              modelId: currentChatParams.modelDisplayName || currentChatParams.modelId,
              modelDisplayName: currentChatParams.modelDisplayName,
              chatParams: { ...currentChatParams },
            },
          };

          set((s) => ({
            messageMap: new Map(s.messageMap).set(newMessageId, newAssistantMessage),
            messageOrder: s.messageOrder.includes(newMessageId)
              ? s.messageOrder
              : [...s.messageOrder, newMessageId],
            currentStreamingMessageId: newMessageId,
          }));

          console.log('[ChatStore] editAndResend: Created assistant message:', newMessageId);
        }

        set((s) => ({
          pendingContextRefs: s.pendingContextRefs.filter((ref) => ref.isSticky === true),
          pendingContextRefsDirty: false,
        }));

        logChatV2('message', 'store', 'editAndResend_completed', {
          messageId,
          newMessageId,
          deletedMessageIds: result.deletedMessageIds,
          newVariantId: result.newVariantId,
        }, 'success', { messageId });
      } catch (error) {
        const errorMsg = getErrorMessage(error);
        logChatV2('message', 'store', 'editAndResend_failed', {
          messageId,
          error: errorMsg,
        }, 'error', { messageId });
        console.error('[ChatStore] editAndResend failed, rolling back state:', errorMsg);

        const blocksToRestore = (contentBlockId && originalContentBlock)
          ? new Map(snapshotBlocks).set(contentBlockId, originalContentBlock)
          : snapshotBlocks;

        set({
          sessionStatus: 'idle',
          currentStreamingMessageId: null,
          messageMap: snapshotMessageMap,
          messageOrder: snapshotMessageOrder,
          blocks: blocksToRestore,
          activeBlockIds: new Set(),
        });

        console.log('[ChatStore] editAndResend: State rolled back to snapshot');
        throw error;
      } finally {
        set({ messageOperationLock: null });
      }
    },

    retryMessage: async (
      messageId: string,
      modelOverride?: string,
    ): Promise<void> => {
      logChatV2('message', 'store', 'retryMessage_called', {
        messageId,
        modelOverride,
      }, 'info', { messageId });

      const state = getState();
      if (isStoreSubagentSession(state)) {
        console.warn('[ChatStore] retryMessage blocked for read-only subagent session:', messageId);
        return;
      }

      const canEditResult = state.canEdit(messageId);
      logChatV2('message', 'store', 'retryMessage_canEdit_check', {
        messageId,
        canEdit: canEditResult,
        sessionStatus: state.sessionStatus,
        activeBlockIds: Array.from(state.activeBlockIds),
      }, canEditResult ? 'info' : 'warning', { messageId });

      if (!canEditResult) {
        throw new Error(i18n.t('chatV2:store.cannotRetryLocked'));
      }

      if (state.messageOperationLock) {
        logChatV2('message', 'store', 'retryMessage_operation_locked', {
          messageId,
          existingLock: state.messageOperationLock,
        }, 'warning', { messageId });
        console.warn('[ChatStore] retryMessage: Operation in progress, ignoring:', state.messageOperationLock);
        showOperationLockNotification(state.sessionId);
        return;
      }

      const message = state.messageMap.get(messageId);
      if (!message) {
        throw new Error(i18n.t('chatV2:store.messageNotFound'));
      }
      if (message.role !== 'assistant') {
        throw new Error(i18n.t('chatV2:store.canOnlyRetryAssistant'));
      }

      const modePlugin = modeRegistry.getResolved(state.mode);
      if (modePlugin?.onSendMessage) {
        const msgIndex = state.messageOrder.indexOf(messageId);
        const prevUserMsgId = msgIndex > 0 ? state.messageOrder[msgIndex - 1] : null;
        const prevUserMsg = prevUserMsgId ? state.messageMap.get(prevUserMsgId) : null;
        const userContent = prevUserMsg?.role === 'user'
          ? state.blocks.get(prevUserMsg.blockIds.find((id) => state.blocks.get(id)?.type === 'content') || '')?.content || ''
          : '';
        modePlugin.onSendMessage(state, userContent);
      }

      const retryCallback = (getState() as ChatStoreState & ChatStore & {
        _retryCallback?: ((messageId: string, modelOverride?: string) => Promise<RetryMessageResult>) | null;
      })._retryCallback;

      if (!retryCallback) {
        logChatV2('message', 'store', 'retryMessage_callback_missing', {
          messageId,
        }, 'error', { messageId });
        console.warn(
          '[ChatStore] retryMessage: No retry callback set. Use setRetryCallback() to inject retry logic.',
        );
        return;
      }

      set({ messageOperationLock: { messageId, operation: 'retry' } });

      const preRetrySessionStatus = state.sessionStatus;
      const preRetryCurrentStreamingMessageId = state.currentStreamingMessageId;

      set({ sessionStatus: 'streaming' });

      logChatV2('message', 'store', 'retryMessage_streaming_started', {
        messageId,
        modelOverride,
      }, 'info', { messageId });

      console.log(
        '[ChatStore] retryMessage:',
        messageId,
        'model override:',
        modelOverride,
      );

      let snapshot: {
        messageMap: Map<string, Message>;
        messageOrder: string[];
        blocks: Map<string, Block>;
        activeBlockIds: Set<string>;
        streamingVariantIds: Set<string>;
        currentStreamingMessageId: string | null;
        sessionStatus: ChatStoreState['sessionStatus'];
      } | null = null;

      try {
        const currentState = getState();
        const originalBlockIds = message.blockIds || [];
        const resolvedModelId = modelOverride || currentState.chatParams.modelId;
        const resolvedModelDisplayName =
          modelOverride && modelOverride !== currentState.chatParams.modelId
            ? modelOverride
            : (currentState.chatParams.modelDisplayName || currentState.chatParams.modelId);

        snapshot = {
          messageMap: new Map(currentState.messageMap),
          messageOrder: [...currentState.messageOrder],
          blocks: new Map(currentState.blocks),
          activeBlockIds: new Set(currentState.activeBlockIds),
          streamingVariantIds: new Set(currentState.streamingVariantIds),
          currentStreamingMessageId: preRetryCurrentStreamingMessageId,
          sessionStatus: preRetrySessionStatus,
        };
        snapshot.messageMap.set(messageId, deepCloneForSnapshot(message));

        const isParallelRetry = (currentState.pendingParallelModelIds?.length ?? 0) >= 2;
        const preserveVersion = message.role === 'assistant' && !isParallelRetry;
        const hadExistingVariants = Boolean(message.variants && message.variants.length > 0);
        const optimisticPendingVariantId = preserveVersion
          ? `var_pending_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
          : null;

        logChatV2('message', 'store', 'retryMessage_clearing_blocks', {
          messageId,
          originalBlockIds,
          count: originalBlockIds.length,
          preserveVersion,
        }, 'info', { messageId });

        set((s) => {
          const newMessageMap = new Map(s.messageMap);
          const newBlocks = new Map(s.blocks);
          const newStreamingVariantIds = new Set(s.streamingVariantIds);

          const originalMessage = newMessageMap.get(messageId);
          if (originalMessage) {
            const nextMeta = { ...originalMessage._meta };
            delete nextMeta.stoppedByUser;
            nextMeta.modelId = resolvedModelDisplayName || resolvedModelId;
            nextMeta.modelDisplayName = resolvedModelDisplayName;
            nextMeta.chatParams = { ...currentState.chatParams };

            if (preserveVersion && optimisticPendingVariantId) {
              const baseVariants = originalMessage.variants && originalMessage.variants.length > 0
                ? originalMessage.variants.map((v) => ({
                    ...v,
                    meta: { ...v.meta, versioned: true },
                  }))
                : [
                    {
                      id: `var_v1_${messageId}`,
                      modelId: originalMessage._meta?.modelId || resolvedModelDisplayName || resolvedModelId || 'default',
                      blockIds: [...originalMessage.blockIds],
                      status: (originalMessage._meta?.stoppedByUser ? 'cancelled' : 'success') as VariantStatus,
                      ...(originalMessage._meta?.usage ? { usage: originalMessage._meta.usage } : {}),
                      createdAt: originalMessage.timestamp,
                      meta: {
                        ...(originalMessage._meta?.executionSnapshot ? { executionSnapshot: originalMessage._meta.executionSnapshot } : {}),
                        ...(originalMessage._meta?.skillSnapshotBefore ? { skillSnapshotBefore: originalMessage._meta.skillSnapshotBefore } : {}),
                        ...(originalMessage._meta?.skillSnapshotAfter ? { skillSnapshotAfter: originalMessage._meta.skillSnapshotAfter } : {}),
                        ...(originalMessage._meta?.skillRuntimeBefore ? { skillRuntimeBefore: originalMessage._meta.skillRuntimeBefore } : {}),
                        ...(originalMessage._meta?.skillRuntimeAfter ? { skillRuntimeAfter: originalMessage._meta.skillRuntimeAfter } : {}),
                        versioned: true,
                      },
                    },
                  ];
              const nextVariant = {
                id: optimisticPendingVariantId,
                modelId: resolvedModelDisplayName || resolvedModelId || 'default',
                blockIds: [],
                status: 'streaming' as VariantStatus,
                createdAt: Date.now(),
                meta: { versioned: true },
              };
              newStreamingVariantIds.add(optimisticPendingVariantId);
              newMessageMap.set(messageId, {
                ...originalMessage,
                blockIds: [],
                variants: [...baseVariants, nextVariant],
                activeVariantId: optimisticPendingVariantId,
                _meta: nextMeta,
              });
            } else {
              newMessageMap.set(messageId, {
                ...originalMessage,
                blockIds: [],
                _meta: nextMeta,
              });
              for (const blockId of originalBlockIds) {
                newBlocks.delete(blockId);
              }
            }
          }

          return {
            messageMap: newMessageMap,
            blocks: newBlocks,
            streamingVariantIds: newStreamingVariantIds,
            currentStreamingMessageId: messageId,
          };
        });

        console.log('[ChatStore] retryMessage: Prepared message for regeneration:', messageId, { preserveVersion });

        const result = await retryCallback(messageId, modelOverride);
        const returnedMessageId = result.messageId;

        if (preserveVersion && optimisticPendingVariantId) {
          let deferredSwitchVariantId: string | undefined;
          set((s) => {
            const msg = s.messageMap.get(messageId);
            if (!msg?.variants) return {};
            const newMessageMap = new Map(s.messageMap);
            const newBlocks = new Map(s.blocks);
            const newStreamingVariantIds = new Set(s.streamingVariantIds);
            newStreamingVariantIds.delete(optimisticPendingVariantId);

            if (result.newVariantId) {
              const pendingVariant = msg.variants.find((v) => v.id === optimisticPendingVariantId);
              const isStillStreaming =
                s.sessionStatus === 'streaming'
                && (!pendingVariant || pendingVariant.status === 'streaming' || pendingVariant.status === 'pending');
              if (isStillStreaming) {
                newStreamingVariantIds.add(result.newVariantId);
              }
              const swappedVariants = msg.variants.map((v) =>
                v.id === optimisticPendingVariantId
                  ? { ...v, id: result.newVariantId! }
                  : v,
              );
              const nextActiveVariantId =
                msg.activeVariantId === optimisticPendingVariantId
                  ? result.newVariantId
                  : msg.activeVariantId;
              if (
                nextActiveVariantId
                && nextActiveVariantId !== result.newVariantId
                && !nextActiveVariantId.startsWith('var_pending_')
              ) {
                deferredSwitchVariantId = nextActiveVariantId;
              }
              newMessageMap.set(messageId, {
                ...msg,
                variants: swappedVariants,
                activeVariantId: nextActiveVariantId,
              });
            } else if (!hadExistingVariants) {
              for (const blockId of originalBlockIds) {
                newBlocks.delete(blockId);
              }
              newMessageMap.set(messageId, {
                ...msg,
                variants: undefined,
                activeVariantId: undefined,
              });
            }

            return {
              messageMap: newMessageMap,
              blocks: newBlocks,
              streamingVariantIds: newStreamingVariantIds,
            };
          });

          if (deferredSwitchVariantId) {
            const latestAfterRetry = getState();
            const switchCallback = (latestAfterRetry as ChatStoreState & ChatStore & {
              _switchVariantCallback?: ((messageId: string, variantId: string) => Promise<void>) | null;
            })._switchVariantCallback;
            if (switchCallback) {
              const targetVarId = deferredSwitchVariantId;
              debouncedSwitchVariantBackend(
                latestAfterRetry.sessionId,
                messageId,
                targetVarId,
                async () => {
                  await switchCallback(messageId, targetVarId);
                },
              );
            }
          }
        }

        if (returnedMessageId && returnedMessageId !== messageId) {
          console.warn(
            '[ChatStore] retryMessage: Backend returned different ID:',
            returnedMessageId,
            'expected:',
            messageId,
          );
        }

        if (result.deletedVariantIds && result.deletedVariantIds.length > 0) {
          const deletedVariantIds = result.deletedVariantIds;
          logChatV2('message', 'store', 'retryMessage_sync_deleted_variants', {
            messageId,
            deletedVariantIds,
            count: deletedVariantIds.length,
          }, 'info', { messageId });

          set((s) => {
            const newMessageMap = new Map(s.messageMap);
            const newBlocks = new Map(s.blocks);
            const newStreamingVariantIds = new Set(s.streamingVariantIds);
            const deletedSet = new Set(deletedVariantIds);

            const msg = newMessageMap.get(messageId);
            if (msg && msg.variants) {
              const remainingVariants = msg.variants.filter((v) => !deletedSet.has(v.id));
              for (const variant of msg.variants) {
                if (deletedSet.has(variant.id) && variant.blockIds) {
                  variant.blockIds.forEach((blockId) => newBlocks.delete(blockId));
                }
              }
              for (const variantId of deletedVariantIds) {
                newStreamingVariantIds.delete(variantId);
              }
              let newActiveVariantId = msg.activeVariantId;
              if (msg.activeVariantId && deletedSet.has(msg.activeVariantId)) {
                newActiveVariantId = remainingVariants.length > 0 ? remainingVariants[0].id : undefined;
              }
              newMessageMap.set(messageId, {
                ...msg,
                variants: remainingVariants,
                activeVariantId: newActiveVariantId,
              });
            }

            return {
              messageMap: newMessageMap,
              blocks: newBlocks,
              streamingVariantIds: newStreamingVariantIds,
            };
          });

          console.log('[ChatStore] retryMessage: Synced deleted variants from backend:', deletedVariantIds);
        }

        console.log('[ChatStore] retryMessage: Retry initiated for message:', messageId);

        logChatV2('message', 'store', 'retryMessage_completed', {
          messageId,
          returnedMessageId,
          deletedVariantIds: result.deletedVariantIds,
          newVariantId: result.newVariantId,
        }, 'success', { messageId });
      } catch (error) {
        const errorMsg = getErrorMessage(error);
        logChatV2('message', 'store', 'retryMessage_failed', {
          messageId,
          error: errorMsg,
        }, 'error', { messageId });
        console.error('[ChatStore] retryMessage failed:', errorMsg);

        if (snapshot) {
          set({
            sessionStatus: snapshot.sessionStatus,
            currentStreamingMessageId: snapshot.currentStreamingMessageId,
            messageMap: snapshot.messageMap,
            messageOrder: snapshot.messageOrder,
            blocks: snapshot.blocks,
            activeBlockIds: snapshot.activeBlockIds,
            streamingVariantIds: snapshot.streamingVariantIds,
          });
        }
        throw error;
      } finally {
        set({ messageOperationLock: null });
      }
    },

    abortStream: async (): Promise<void> => {
      const state = getState();
      if (!state.canAbort()) return;

      const abortCallback = (getState() as ChatStoreState & ChatStore & {
        _abortCallback?: (() => Promise<void>) | null;
      })._abortCallback;

      const activeBlockIds = Array.from(state.activeBlockIds);

      set({
        sessionStatus: 'aborting',
        activeBlockIds: new Set(),
      });

      if (abortCallback) {
        try {
          await abortCallback();
        } catch (error) {
          console.error('[ChatStore] Abort callback failed:', error);
          if (getState().sessionStatus === 'aborting') {
            set({ sessionStatus: 'streaming', activeBlockIds: new Set(activeBlockIds) });
          }
          return;
        }
      } else if (!IS_VITEST) {
        console.warn(
          '[ChatStore] abortStream: No abort callback set. ' +
          'Backend will not be notified. Use setAbortCallback() to inject backend logic.',
        );
      }

      const hasPendingToolApproval = getState().pendingBlockingInteraction?.kind === 'tool_approval';
      if (hasPendingToolApproval) {
        resetTransientRuntimes(getState().setPendingApproval);
      }

      set((s) => {
        const newBlocks = new Map(s.blocks);
        const targetMessageId = s.currentStreamingMessageId;
        const targetMessage = targetMessageId ? s.messageMap.get(targetMessageId) : undefined;
        const now = Date.now();
        const candidateBlockIds = new Set<string>(activeBlockIds);
        if (targetMessage) {
          for (const id of targetMessage.blockIds) {
            candidateBlockIds.add(id);
          }
          if (targetMessage.variants) {
            for (const variant of targetMessage.variants) {
              for (const id of variant.blockIds) {
                candidateBlockIds.add(id);
              }
            }
          }
        }

        candidateBlockIds.forEach((blockId) => {
          const block = newBlocks.get(blockId);
          if (block && (block.isPreparing || block.status === 'running' || block.status === 'pending')) {
            const plugin = blockRegistry.get(block.type);
            const onAbort =
              plugin?.onAbort ??
              (block.type === 'thinking' || block.type === 'content' ? 'keep-content' : 'mark-error');
            const shouldKeepContent = !block.isPreparing && onAbort === 'keep-content';

            newBlocks.set(blockId, {
              ...block,
              isPreparing: false,
              status: shouldKeepContent ? 'success' : 'error',
              error: shouldKeepContent ? undefined : 'aborted',
              aborted: true,
              endedAt: now,
            });
          }
        });

        let newMessageMap = s.messageMap;
        if (targetMessageId && targetMessage) {
          newMessageMap = new Map(s.messageMap);
          const nextMeta = { ...targetMessage._meta, stoppedByUser: true };
          delete nextMeta.preparingToolCall;
          newMessageMap.set(targetMessageId, {
            ...targetMessage,
            _meta: nextMeta,
            ...(targetMessage.variants
              ? {
                  variants: targetMessage.variants.map((variant) =>
                    variant.status === 'streaming' || variant.status === 'pending'
                      ? { ...variant, status: 'cancelled' as const }
                      : variant,
                  ),
                }
              : {}),
          });
        }

        return {
          sessionStatus: 'idle',
          currentStreamingMessageId: null,
          activeBlockIds: new Set(),
          streamingVariantIds: new Set(),
          blocks: newBlocks,
          messageMap: newMessageMap,
          ...(hasPendingToolApproval
            ? { pendingBlockingInteraction: null, pendingApprovalRequest: null }
            : {}),
        };
      });
    },

    forceResetToIdle: (): void => {
      console.warn('[ChatStore] forceResetToIdle called - emergency state recovery');
      const sessionId = getState().sessionId;

      chunkBuffer.flushSession(sessionId);
      clearEventContext(sessionId);
      clearBridgeState(sessionId);

      set((s) => {
        const newBlocks = new Map(s.blocks);

        s.activeBlockIds.forEach((blockId) => {
          const block = newBlocks.get(blockId);
          if (block && block.status !== 'success' && block.status !== 'error') {
            const plugin = blockRegistry.get(block.type);
            const shouldKeepContent = plugin?.onAbort === 'keep-content';
            newBlocks.set(blockId, {
              ...block,
              status: shouldKeepContent ? 'success' : 'error',
              error: shouldKeepContent ? undefined : 'force_reset',
              aborted: shouldKeepContent ? true : undefined,
              endedAt: Date.now(),
            });
          }
        });

        return {
          sessionStatus: 'idle',
          currentStreamingMessageId: null,
          activeBlockIds: new Set(),
          blocks: newBlocks,
          streamingVariantIds: new Set(),
          messageOperationLock: null,
          pendingBlockingInteraction: null,
          pendingApprovalRequest: null,
          pendingParallelModelIds: null,
          modelRetryTarget: null,
        };
      });
    },
  };
}
