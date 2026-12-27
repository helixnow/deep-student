import i18n from 'i18next';
import type { Message, VariantStatus } from '../../types/message';
import type { Block } from '../../types/block';
import type { ChatStore } from '../../types';
import type { ChatStoreState, GetState, SetState } from '../types';
import { showGlobalNotification } from '@/components/UnifiedNotification';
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
  let abortGeneration = 0;

  function removeDeletedMessages(deletedIds: string[]) {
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
  }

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

      if (state.getSendSignal?.().aborted || !canEditResult || state.sessionStatus !== 'idle' || state.messageOperationLock) {
        logChatV2('message', 'store', 'editAndResend_operation_locked', {
          messageId, existingLock: state.messageOperationLock,
        }, 'warning', { messageId });
        throw new Error(i18n.t('chatV2:store.cannotEditLocked'));
      }
      if (!newContent.trim()) throw new Error(i18n.t('chatV2:messageItem.actions.emptyContent'));

      const message = state.messageMap.get(messageId);
      const index = state.messageOrder.indexOf(messageId);
      if (!message || index < 0) throw new Error(i18n.t('chatV2:store.messageNotFound'));
      if (message.role !== 'user') throw new Error(i18n.t('chatV2:store.canOnlyEditUser'));

      const original = state.getMessageBlocks(messageId);
      const content = original.filter(block => block.type === 'content');
      if (!content.length || original.length !== message.blockIds.length ||
          new Set(message.blockIds).size !== original.length ||
          original.some(block => block.messageId !== messageId)) {
        throw new Error(i18n.t('chatV2:store.messageNotFound'));
      }
      const editAndResendCallback = state._editAndResendCallback;
      if (!editAndResendCallback) {
        logChatV2('message', 'store', 'editAndResend_callback_missing', { messageId }, 'error', { messageId });
        const detail = i18n.t('chatV2:inputBar.sendGuard.notReady');
        showGlobalNotification('error', detail);
        throw new Error(detail);
      }

      modeRegistry.getResolved(state.mode)?.onSendMessage?.(state, newContent);

      const following = state.messageOrder.slice(index + 1);
      const lock = { messageId, operation: 'edit' as const, expectedFollowingIds: following };
      const removed = new Set(following);
      const messageMap = new Map(state.messageMap);
      following.forEach(id => messageMap.delete(id));
      const blocks = new Map(state.blocks);
      for (const [id, block] of blocks) {
        if (removed.has(block.messageId)) blocks.delete(id);
      }
      // The host keeps the ordered block IDs, replacing the first text segment
      // with the complete question and clearing the rest. Preserve tool blocks.
      const edited = content.map((block, i) => ({ ...block, content: i === 0 ? newContent : '' }));
      edited.forEach(block => blocks.set(block.id, block));
      set({
        messageOperationLock: lock,
        sessionStatus: 'streaming',
        messageMap,
        messageOrder: state.messageOrder.slice(0, index + 1),
        blocks,
      });

      logChatV2('message', 'store', 'editAndResend_streaming_started', {
        messageId, newContentLength: newContent.length, count: following.length,
      }, 'info', { messageId });

      // A restore can replace a question under the same ID without changing
      // the operation lock. Never replay our snapshot over the loaded history.
      const ownsEdit = () => {
        const live = getState();
        return live.messageOperationLock === lock && live.sessionId === state.sessionId &&
          live.messageMap.get(messageId) === message && live.messageOrder.includes(messageId);
      };
      const rollback = (lastStreamOutcome: 'error' | 'cancelled') => {
        const live = getState();
        const restoredMessages = new Map(live.messageMap);
        const restoredBlocks = new Map(live.blocks);
        // Another window can start a stream or load earlier pages while our
        // request is awaiting admission. Only put back what this edit removed.
        const missing = following.filter(id => !live.messageMap.has(id));
        for (const id of missing) {
          const saved = state.messageMap.get(id);
          if (saved) restoredMessages.set(id, saved);
        }
        for (const [id, block] of state.blocks) {
          if (removed.has(block.messageId) && !live.messageMap.has(block.messageId) && !restoredBlocks.has(id)) {
            restoredBlocks.set(id, block);
          }
        }
        content.forEach((block, i) => {
          if (live.blocks.get(block.id) === edited[i]) restoredBlocks.set(block.id, block);
        });
        const at = live.messageOrder.indexOf(messageId) + 1;
        set({
          messageOrder: [...live.messageOrder.slice(0, at), ...missing, ...live.messageOrder.slice(at)],
          messageMap: restoredMessages,
          blocks: restoredBlocks,
          ...(!live.currentStreamingMessageId && live.sessionStatus !== 'idle'
            ? { sessionStatus: 'idle' as const, lastStreamOutcome }
            : {}),
        });
      };
      try {
        // The inline editor changes text only. Reuse this question's saved references.
        const result = await editAndResendCallback(messageId, newContent, undefined);
        if (!ownsEdit()) return;
        if (result.cancelled) return rollback('cancelled');
        if (result.success === false) {
          throw new Error(result.error || i18n.t('chatV2:messageItem.actions.editFailed'));
        }
        const newMessageId = result.newMessageId;

        // The host starts the pipeline before replying to the edit IPC. A
        // stream event can already have created or completed this answer.
        const afterEdit = getState();
        if (newMessageId && !afterEdit.messageMap.has(newMessageId) &&
            afterEdit.sessionStatus === 'streaming' && !afterEdit.currentStreamingMessageId) {
          const currentChatParams = afterEdit.chatParams;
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
        if (!ownsEdit()) return;
        rollback('error');
        throw error;
      } finally {
        const live = getState();
        if (live.messageOperationLock === lock) {
          // A removed question no longer owns a snapshot to restore, but the
          // local wait must still end unless a stream has actually started.
          const abandoned = live.sessionId === state.sessionId && !ownsEdit() &&
            live.sessionStatus === 'streaming' && !live.currentStreamingMessageId;
          set({ messageOperationLock: null, ...(abandoned ? { sessionStatus: 'idle' as const } : {}) });
        }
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

      const retryCallback = getState()._retryCallback;

      if (!retryCallback) {
        logChatV2('message', 'store', 'retryMessage_callback_missing', {
          messageId,
        }, 'error', { messageId });
        console.warn(
          '[ChatStore] retryMessage: No retry callback set. Use setRetryCallback() to inject retry logic.',
        );
        return;
      }

      const index = state.messageOrder.indexOf(messageId);
      const expectedFollowingIds = index < 0 ? [] : state.messageOrder.slice(index + 1);
      const lock = { messageId, operation: 'retry' as const, expectedFollowingIds };
      set({ messageOperationLock: lock });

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

        const hadExistingVariants = Boolean(message.variants && message.variants.length > 0);
        const optimisticPendingVariantId = `var_pending_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

        logChatV2('message', 'store', 'retryMessage_clearing_blocks', {
          messageId,
          originalBlockIds,
          count: originalBlockIds.length,
        }, 'info', { messageId });

        set((s) => {
          const newMessageMap = new Map(s.messageMap);
          const newStreamingVariantIds = new Set(s.streamingVariantIds);

          const originalMessage = newMessageMap.get(messageId);
          if (originalMessage) {
            const nextMeta = { ...originalMessage._meta };
            delete nextMeta.stoppedByUser;
            nextMeta.modelId = resolvedModelDisplayName || resolvedModelId;
            nextMeta.modelDisplayName = resolvedModelDisplayName;
            nextMeta.chatParams = { ...currentState.chatParams };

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
              // Parallel blocks are assigned by variant_start, not the single-stream router.
              meta: { versioned: (currentState.pendingParallelModelIds?.length ?? 0) < 2 },
            };
            newStreamingVariantIds.add(optimisticPendingVariantId);
            newMessageMap.set(messageId, {
              ...originalMessage,
              blockIds: [],
              variants: [...baseVariants, nextVariant],
              activeVariantId: optimisticPendingVariantId,
              _meta: nextMeta,
            });
          }

          return {
            messageMap: newMessageMap,
            streamingVariantIds: newStreamingVariantIds,
            currentStreamingMessageId: messageId,
          };
        });

        console.log('[ChatStore] retryMessage: Prepared message for regeneration:', messageId);

        const result = await retryCallback(messageId, modelOverride);
        if (getState().messageOperationLock !== lock) return;
        if (result.cancelled) {
          set({ ...snapshot, lastStreamOutcome: 'cancelled' });
          return;
        }
        const returnedMessageId = result.messageId;

        {
          let deferredSwitchVariantId: string | undefined;
          set((s) => {
            const msg = s.messageMap.get(messageId);
            if (!msg?.variants) return {};
            const newMessageMap = new Map(s.messageMap);
            const newBlocks = new Map(s.blocks);
            const newStreamingVariantIds = new Set(s.streamingVariantIds);
            newStreamingVariantIds.delete(optimisticPendingVariantId);

            if (result.newVariantId) {
              const started = msg.variants.find((v) => v.id === result.newVariantId);
              const pendingVariant = started ?? msg.variants.find((v) => v.id === optimisticPendingVariantId);
              const isStillStreaming =
                s.sessionStatus === 'streaming'
                && (!pendingVariant || pendingVariant.status === 'streaming' || pendingVariant.status === 'pending');
              if (isStillStreaming) {
                newStreamingVariantIds.add(result.newVariantId);
              }
              // The first variant_start can precede the retry IPC acknowledgement.
              const swappedVariants = started
                ? msg.variants.filter((v) => v.id !== optimisticPendingVariantId)
                : msg.variants.map((v) => v.id === optimisticPendingVariantId
                  ? { ...v, id: result.newVariantId! }
                  : v);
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

        if (result.deletedMessageIds?.length) {
          // Parallel retries recreate the target using the same id. The host
          // includes its old row in deleted_message_ids alongside the suffix.
          removeDeletedMessages(result.deletedMessageIds.filter((id) => id !== messageId));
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

        if (snapshot && getState().messageOperationLock === lock) set({ ...snapshot, lastStreamOutcome: 'error' });
        throw error;
      } finally {
        if (getState().messageOperationLock === lock) set({ messageOperationLock: null });
      }
    },

    abortStream: async (): Promise<void> => {
      const state = getState();
      if (!state.canAbort()) return;

      // A terminal event can allow a same-ID retry before this receipt arrives.
      const generation = ++abortGeneration;
      const abortCallback = state._abortCallback;

      const activeBlockIds = Array.from(state.activeBlockIds);

      set({ sessionStatus: 'aborting', activeBlockIds: new Set() });

      const continuation = state.continuation;
      const stillAborting = () => {
        const latest = getState();
        return generation === abortGeneration && latest.sessionStatus === 'aborting'
          && latest.currentStreamingMessageId === state.currentStreamingMessageId
          && latest.continuation?.original === continuation?.original;
      };
      const resumeAfterRefusal = () => {
        if (!stillAborting()) return;
        const latest = getState();
        const active = new Set(latest.activeBlockIds);
        // A first block can arrive after Stop, while the IPC is outstanding.
        const reply = latest.currentStreamingMessageId && latest.messageMap.get(latest.currentStreamingMessageId);
        const candidates = new Set(activeBlockIds);
        if (reply) {
          for (const id of reply.blockIds) {
            if (state.blocks.get(id) !== latest.blocks.get(id)) candidates.add(id);
          }
          // Parallel starts move out of the reply list before Stop can be refused.
          for (const variant of reply.variants ?? []) {
            if (variant.status !== 'streaming' || !latest.streamingVariantIds.has(variant.id)) continue;
            for (const id of variant.blockIds) {
              const block = latest.blocks.get(id);
              if (block?.messageId === reply.id && block !== state.blocks.get(id)) candidates.add(id);
            }
          }
        }
        for (const id of candidates) {
          const block = latest.blocks.get(id);
          if (block && block.status !== 'success' && block.status !== 'error') active.add(id);
        }
        set({ sessionStatus: 'streaming', activeBlockIds: active });
      };
      if (continuation?.phase === 'requested' || continuation?.phase === 'preparing') {
        state.completeStream('cancelled');
        return;
      }
      if (abortCallback) {
        try {
          if (await abortCallback() === false) {
            resumeAfterRefusal();
            return;
          }
        } catch (error) {
          console.error('[ChatStore] Abort callback failed:', error);
          resumeAfterRefusal();
          return;
        }
      } else if (!IS_VITEST) {
        console.warn(
          '[ChatStore] abortStream: No abort callback set. ' +
          'Backend will not be notified. Use setAbortCallback() to inject backend logic.',
        );
      }

      // A terminal broadcast can finish this turn and dequeue another before the IPC returns.
      if (!stillAborting()) return;
      if (continuation) {
        state.completeStream('cancelled');
        return;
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
          lastStreamOutcome: 'cancelled',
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
          lastStreamOutcome: 'cancelled',
          currentStreamingMessageId: null,
          activeBlockIds: new Set(),
          blocks: newBlocks,
          streamingVariantIds: new Set(),
          messageOperationLock: null,
          continuation: undefined,
          pendingBlockingInteraction: null,
          pendingApprovalRequest: null,
          pendingParallelModelIds: null,
          modelRetryTarget: null,
          modelRetryFollowingIds: undefined,
        };
      });
    },
  };
}
