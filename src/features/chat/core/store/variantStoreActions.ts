import i18n from 'i18next';
import type { Draft } from 'immer';
import type { Message, Variant, VariantStatus } from '../types/message';
import type { BackendBlockForRestore, BackendMessageForRestore } from '../types/store';
import type { ChatStoreState, SetState, GetState } from './types';
import {
  type BackendVariantEvent,
  canSwitchToVariant,
  cleanupVariantTerminalBlocks,
  determineActiveVariantId,
  isUnfinishedVariant,
  resolveDisplayVariant,
  debouncedSwitchVariantBackend,
} from './variantActions';
import { sharedBlockIds } from './sharedContext';
import { insertBlockOrdered } from './slices/storeHelpers';
import { restoreArchivedReply } from './restoreActions';
import { chunkBuffer } from '../middleware/chunkBuffer';
import { EVENT_BRIDGE_GAP_TIMEOUT_MS } from '../constants';
import { registerTransientRuntime } from './transientRuntimeRegistry';
import { getErrorDetails, getErrorMessage } from '@/utils/errorUtils';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { logMultiVariant } from '@/shared/debug/channels/multiVariant';
import { modeRegistry } from '../../registry';
import {
  updateSingleMessage,
  batchUpdate,
  addToSet,
} from './immerHelpers';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { showOperationLockNotification } from './createChatStore';

const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;

/** The main list may contain every answer. Keep sibling and shared retrieval references. */
function releaseVariantBlocks(draft: Draft<ChatStoreState>, message: Draft<Message>, ids: string[]) {
  const removed = new Set(ids);
  for (const id of sharedBlockIds(message.sharedContext)) removed.delete(id);
  for (const sibling of message.variants ?? []) {
    for (const id of sibling.blockIds) removed.delete(id);
  }
  for (const id of removed) {
    if (draft.blocks.get(id)?.messageId !== message.id) continue;
    draft.blocks.delete(id);
    draft.activeBlockIds.delete(id);
  }
  message.blockIds = message.blockIds.filter(id => !removed.has(id));
}

function selectVariant(message: Draft<Message>, id: string | undefined) {
  message.activeVariantId = id;
  const modelId = message.variants?.find(v => v.id === id)?.modelId;
  if (modelId) {
    message._meta ??= {};
    message._meta.modelId = modelId;
  }
}

export function createVariantStoreActions(
  set: SetState,
  getState: GetState,
) {
  // Per-store, per-message. A selection made during generation must survive the host's
  // final write, which otherwise chooses the first success (or the last successful retry).
  const selections = new Map<string, { savedId?: string; targetId: string; saving?: string }>();

  function syncSelection(messageId: string, flush = false) {
    const selection = selections.get(messageId);
    if (!selection || selection.saving) return;
    const state = getState();
    const { sessionId, _switchVariantCallback: sync, messageOperationLock: lock, messageMap } = state;
    const message = messageMap.get(messageId);
    if (lock?.messageId === messageId && (lock.operation === 'retry' || lock.operation === 'delete')) return;
    if (!sync || !message || message.activeVariantId !== selection.targetId) {
      selections.delete(messageId);
      return;
    }
    // Only a local parallel run will deliver variant_end. A downloaded
    // reservation and a single-model version won't wake this selection up.
    if (state.currentStreamingMessageId === messageId && state.continuation?.messageId !== messageId
      && message.variants?.some(v => state.streamingVariantIds.has(v.id) && isUnfinishedVariant(v))
      && !message.variants.every(v => v.meta?.versioned)) return;
    const { targetId } = selection;
    const persist = async () => {
      const current = getState();
      if (selection.saving || selections.get(messageId) !== selection || selection.targetId !== targetId) return;
      const operation = current.messageOperationLock;
      if (operation?.messageId === messageId && (operation.operation === 'retry' || operation.operation === 'delete')) return;
      if (current.sessionId !== sessionId || current._switchVariantCallback !== sync
        || current.messageMap.get(messageId)?.activeVariantId !== targetId) {
        selections.delete(messageId);
        return;
      }
      selection.saving = targetId;
      try {
        await sync(messageId, targetId);
        selection.savedId = targetId;
      } catch (error) {
        if (selections.get(messageId) === selection && selection.targetId === targetId
          && getState().messageMap.get(messageId)?.activeVariantId === targetId) {
          set(updateSingleMessage(messageId, msg => {
            selectVariant(msg, resolveDisplayVariant(msg.variants ?? [], selection.savedId)?.id);
          }));
          showGlobalNotification('error', i18n.t('chatV2:variant.switchFailed'), getErrorMessage(error));
        }
      } finally {
        selection.saving = undefined;
        if (selections.get(messageId) === selection) {
          if (selection.targetId === targetId) selections.delete(messageId);
          else syncSelection(messageId);
        }
      }
    };
    if (flush) return persist();
    debouncedSwitchVariantBackend(sessionId, messageId, targetId, persist);
  }

  function flushPendingVariantSelections() {
    const writes = Array.from(selections, ([id, choice]) => {
      // The old acknowledgement cannot schedule a newer queued choice after
      // teardown. Dispatch only that unsent choice before dropping the owner.
      if (choice.saving && choice.saving !== choice.targetId) {
        selections.set(id, { savedId: choice.savedId, targetId: choice.targetId });
      }
      return syncSelection(id, true);
    });
    if (writes.some(Boolean)) return Promise.all(writes).then(() => {});
  }

  // The broadcast can arrive before the IPC reply, or be the only confirmation
  // in another window. Apply both through the same atomic store transition.
  function applyDeletion(messageId: string, variantId: string, newActiveId?: string, original?: Message) {
    set(batchUpdate(draft => {
      const msg = draft.messageMap.get(messageId);
      if (msg?.role !== 'assistant' || !msg.variants) return;
      const target = msg.variants.find(v => v.id === variantId) ?? original?.variants?.find(v => v.id === variantId);
      if (!target) return;
      msg.variants = msg.variants.filter(v => v.id !== variantId);
      releaseVariantBlocks(draft, msg, target.blockIds);
      const pendingLimit = draft.pendingBlockingInteraction;
      if (pendingLimit?.kind === 'tool_limit' && target.blockIds.includes(pendingLimit.blockId)
        && !draft.blocks.has(pendingLimit.blockId)) draft.pendingBlockingInteraction = null;
      draft.streamingVariantIds.delete(variantId);

      // null means the host retained its active answer. Preserve a later local
      // choice and remember the committed replacement for switch failure.
      const pending = selections.get(messageId);
      const changedWhileDeleting = original && original.activeVariantId !== msg.activeVariantId;
      if (pending && msg.variants.some(v => v.id === pending.targetId)) {
        pending.savedId = newActiveId ?? pending.savedId;
        selectVariant(msg, pending.targetId);
      } else if ((!changedWhileDeleting && newActiveId) || !msg.variants.some(v => v.id === msg.activeVariantId)) {
        selectVariant(msg, resolveDisplayVariant(msg.variants, newActiveId ?? pending?.savedId)?.id);
      }
      if (msg.variants.length === 1 && msg._meta) {
        const retained = msg.variants[0];
        msg._meta.usage = retained.usage;
        if (retained.status === 'success') {
          delete msg._meta.stoppedByUser;
          delete msg._meta.terminalError;
        }
      }
    }));
  }

  function busy(state: ChatStoreState) {
    if (!state.messageOperationLock && state.sessionStatus === 'idle' && !state.streamingVariantIds.size) return false;
    showOperationLockNotification(state.sessionId);
    return true;
  }

  interface VariantRetry {
    messageId: string;
    originals: Map<string, Variant>;
    stopped: Set<string>;
    started?: boolean;
    settled: boolean;
    result?: BackendMessageForRestore;
    writeError?: string;
    missingEndTimer?: ReturnType<typeof setTimeout>;
  }

  let currentRetry: VariantRetry | undefined;

  function beginVariant(draft: Draft<ChatStoreState>, message: Draft<Message>, variant: Draft<Variant>, incomingId?: string) {
    // The host only resets the previous reply after validation and asynchronous preparation.
    // A block may reach the bridge before variant_start. Reset once, at the first evidence of admission.
    if (variant.status === 'pending') {
      if (currentRetry?.messageId === message.id && currentRetry.originals.has(variant.id)) {
        currentRetry.started = true;
      }
      const oldIds = variant.blockIds.filter(id => id !== incomingId);
      variant.blockIds = [];
      delete variant.error;
      delete variant.usage;
      releaseVariantBlocks(draft, message, oldIds);
    }
    variant.status = 'streaming';
    draft.streamingVariantIds.add(variant.id);
  }

  function recoverSelection(state: Draft<ChatStoreState>, msg: Draft<Message>) {
    const variants = msg.variants ?? [];
    const active = variants.find(v => v.id === msg.activeVariantId);
    // A scoped retry changes the persisted selection only on success. A failed
    // retry can itself be the previously selected reply (including partial text).
    if (currentRetry?.messageId === msg.id && active) {
      const choice = selections.get(msg.id);
      if (active.status === 'error' && choice?.targetId === active.id) {
        selections.delete(msg.id);
        selectVariant(msg, resolveDisplayVariant(variants, choice.savedId)?.id);
      }
      return;
    }
    if (!active || active.status === 'error') {
      selectVariant(msg, determineActiveVariantId(variants));
    } else if (active.status === 'cancelled' && !selections.has(msg.id)
      && !variants.some(isUnfinishedVariant) && state.messageOperationLock?.operation !== 'retry') {
      const success = variants.find(v => v.status === 'success');
      if (success) selectVariant(msg, success.id);
    }
  }

  function applySavedSelection(msg: Draft<Message>, selectedId: string, succeeded: boolean) {
    const choice = selections.get(msg.id);
    if (choice) choice.savedId = selectedId;
    else selectVariant(msg, selectedId);
    if (succeeded && msg._meta) {
      delete msg._meta.terminalError;
      delete msg._meta.stoppedByUser;
    }
  }

  function handleVariantRetryResult(
    saved: BackendMessageForRestore,
    blocks: BackendBlockForRestore[],
    peerSnapshot?: Message,
  ) {
    const state = getState();
    const message = state.messageMap.get(saved.id);
    const attempt = peerSnapshot ? undefined : currentRetry;
    if (saved.sessionId !== state.sessionId || saved.role !== 'assistant' || message?.role !== 'assistant'
      || !message.variants || !saved.variants?.length
      || (saved.timestamp != null && saved.timestamp !== message.timestamp)) return;
    if (peerSnapshot) {
      // A choice can change while reading. A new restore or retry replaces the variants.
      if (state.currentStreamingMessageId || state.messageOperationLock || message.variants !== peerSnapshot.variants) return;
    } else if (attempt?.messageId !== saved.id || state.currentStreamingMessageId !== saved.id) return;

    const rows = new Map(saved.variants.map(v => [v.id, v]));
    const targets = message.variants.filter(v => !attempt || attempt.originals.has(v.id));
    for (const v of targets) {
      const row = rows.get(v.id);
      if (!row || isUnfinishedVariant(row) || (row.createdAt != null && row.createdAt !== v.createdAt)) return;
    }
    if (attempt) attempt.result = saved;
    // A status-only receipt can correct a failed save, but cannot replace text.
    if (!Array.isArray(blocks) || !Array.isArray(saved.blockIds)) return;
    // A listener can miss a whole answer or just its end. A rejected write
    // has no archived text, so let the event channel deliver it.
    const missing = targets.filter(v => {
      const row = rows.get(v.id)!;
      if (isUnfinishedVariant(v)) return true;
      if (!row.blockIds.length) return !!peerSnapshot && (row.status !== v.status || row.error !== v.error);
      return row.status !== v.status || row.modelId !== v.modelId || row.blockIds.length !== v.blockIds.length
        || row.blockIds.some((id, i) => id !== v.blockIds[i]);
    });
    if (!missing.length && !peerSnapshot) return;
    const archived = restoreArchivedReply(saved, blocks);
    for (const v of missing) {
      for (const id of v.blockIds) chunkBuffer.flushBlock(state.sessionId, id);
    }
    set(batchUpdate(draft => {
      const msg = draft.messageMap.get(saved.id);
      if (!msg?.variants) return;
      for (const v of missing) {
        const row = rows.get(v.id)!;
        const index = msg.variants.findIndex(item => item.id === v.id);
        if (index < 0 || (!row.blockIds.length && !peerSnapshot) || row.blockIds.some(id => !archived.blocks.has(id)
          || (draft.blocks.has(id) && draft.blocks.get(id)?.messageId !== saved.id))) continue;
        msg.variants[index] = row;
        releaseVariantBlocks(draft, msg, v.blockIds);
        for (const id of row.blockIds) {
          draft.blocks.set(id, archived.blocks.get(id)!);
          draft.activeBlockIds.delete(id);
        }
        draft.streamingVariantIds.delete(v.id);
      }
      if (peerSnapshot && peerSnapshot.activeVariantId === msg.activeVariantId && saved.activeVariantId) {
        const selected = msg.variants.find(v => v.id === saved.activeVariantId);
        if (selected) applySavedSelection(msg, selected.id, selected.status === 'success');
      }
    }));
  }

  // Ordinary parallel sends finish on stream_complete/error/cancelled. Scoped retries
  // have no session terminal. Wait for both their IPC persistence and variant_end events.
  function finishRetry(messageId: string) {
    const state = getState();
    if (!currentRetry?.settled || currentRetry.messageId !== messageId || state.currentStreamingMessageId !== messageId) return;
    const { originals, stopped, result, writeError } = currentRetry;
    // During preparation the host omits stopped batch members entirely. They
    // have no variant_start/end and their previous status and text stay intact.
    if (stopped.size) {
      set(batchUpdate(draft => {
        for (const v of draft.messageMap.get(messageId)?.variants ?? []) {
          const original = originals.get(v.id);
          if (!original || v.status !== 'pending' || !stopped.has(v.id)) continue;
          v.status = original.status;
          draft.streamingVariantIds.delete(v.id);
          originals.delete(v.id);
        }
      }));
      stopped.clear();
    }
    const targets = state.getVariants(messageId).filter(v => originals.has(v.id));
    if (targets.some(isUnfinishedVariant)) return;
    // A database rejection can overtake the block channel. Only now do we
    // know which streamed answers were successful but could not be saved.
    if (writeError) {
      set(batchUpdate(draft => {
        const msg = draft.messageMap.get(messageId);
        if (!msg) return;
        for (const v of msg.variants ?? []) {
          if (originals.has(v.id) && v.status === 'success'
            && result?.variants?.find(row => row.id === v.id)?.status === 'error') {
            v.status = 'error';
            v.error = i18n.t('chatV2:error.saveFailed');
          }
        }
        recoverSelection(draft, msg);
      }));
    }
    if (currentRetry.missingEndTimer) clearTimeout(currentRetry.missingEndTimer);
    currentRetry = undefined;
    const variants = state.getVariants(messageId);
    const succeeded = variants.filter(v => originals.has(v.id) && v.status === 'success');
    // Without a readback, follow the host's usual commit order. A peer
    // selection observed in the committed row supersedes that default.
    const selected = variants.find(v => v.id === result?.activeVariantId) ?? succeeded.at(-1);
    if (selected) {
      set(updateSingleMessage(messageId, msg => applySavedSelection(msg, selected.id, succeeded.includes(selected))));
    }
    state.completeStream(writeError ? 'error' : succeeded.length ? 'success'
      : targets.some(v => v.status === 'error') ? 'error' : 'cancelled', writeError);
  }

  async function retry(messageId: string, targets: Variant[], send: () => Promise<void>) {
    const state = getState();
    if (!targets.length || busy(state) || state.messageMap.get(messageId)?.variants?.some(isUnfinishedVariant)) return;
    const modePlugin = modeRegistry.getResolved(state.mode);
    if (modePlugin?.onSendMessage) {
      const index = state.messageOrder.indexOf(messageId);
      const prev = index > 0 ? state.messageMap.get(state.messageOrder[index - 1]) : null;
      const userContent = prev?.role === 'user'
        ? state.blocks.get(prev.blockIds.find(id => state.blocks.get(id)?.type === 'content') || '')?.content || ''
        : '';
      modePlugin.onSendMessage(state, userContent);
    }
    const stopGeneration = state.getQueueStopGeneration();
    const originals = new Map(targets.map(v => [v.id, v]));
    const attempt: VariantRetry = { messageId, originals, stopped: new Set(), settled: false };
    const timestamp = state.messageMap.get(messageId)?.timestamp;
    let ownsGeneration: ((generation: number) => boolean) | undefined;
    const lock = {
      messageId, operation: 'retry' as const,
      dispatchVariantRetry(owns: (generation: number) => boolean) { ownsGeneration = owns; },
      acceptVariantEvent(variantId: string, generation: number) {
        if (currentRetry !== attempt) return false;
        const original = originals.get(variantId);
        const reply = getState().messageMap.get(messageId);
        const target = reply?.variants?.find(v => v.id === variantId);
        if (!original || !target || reply?.timestamp !== timestamp || target.createdAt !== original.createdAt
          || !ownsGeneration?.(generation)) return false;
        // Stop can clear the streaming id before an end-only reservation reaches
        // the bridge. Remember admission without clearing the previous text.
        attempt.started = true;
        return true;
      },
    };
    currentRetry = attempt;
    set(batchUpdate(draft => {
      draft.messageOperationLock = lock;
      draft.sessionStatus = 'streaming';
      draft.currentStreamingMessageId = messageId;
      for (const variant of draft.messageMap.get(messageId)?.variants ?? []) {
        if (!originals.has(variant.id)) continue;
        variant.status = 'pending';
        draft.streamingVariantIds.add(variant.id);
      }
    }));

    try {
      await send();
      if (getState().messageOperationLock !== lock) return;
      attempt.settled = getState().currentStreamingMessageId === messageId;
    } catch (error) {
      const cancelled = getErrorDetails(error).code === 'CANCELLED';
      const stopped = state.getQueueStopGeneration() !== stopGeneration;
      if (!stopped && getState().messageOperationLock === lock) {
        const detail = getErrorMessage(error);
        if (attempt.result && getState().currentStreamingMessageId === messageId) {
          attempt.settled = true;
          attempt.writeError = detail;
          throw error;
        }
        const outcome = cancelled ? 'cancelled' : 'error';
        set(batchUpdate(draft => {
          const msg = draft.messageMap.get(messageId);
          let admitted = false;
          for (const v of msg?.variants ?? []) {
            const original = originals.get(v.id);
            if (!original) continue;
            // Rejected before start: nothing has been replaced. Keep the old status and reply.
            // Later failures must not invalidate already settled siblings or discard partial text.
            if (v.status === 'pending') v.status = original.status;
            else admitted = true;
            if (v.status === 'streaming') {
              v.status = outcome;
              if (!cancelled) v.error = detail;
              cleanupVariantTerminalBlocks(draft.blocks, draft.activeBlockIds, v.blockIds, outcome, detail);
            }
            draft.streamingVariantIds.delete(v.id);
          }
          draft.messageOperationLock = null;
          // No stream started. Do not mark the previous answer stopped or
          // reorder its blocks by running a new stream's terminal cleanup.
          if (!admitted && draft.currentStreamingMessageId === messageId) {
            draft.sessionStatus = 'idle';
            draft.currentStreamingMessageId = null;
            draft.lastStreamOutcome = outcome;
          }
        }));
        if (currentRetry === attempt && getState().currentStreamingMessageId === messageId) {
          getState().completeStream(outcome, detail);
        }
        syncSelection(messageId);
      }
      if (cancelled || (stopped && !attempt.started && !attempt.result)) return;
      throw error;
    } finally {
      if (currentRetry === attempt && !attempt.settled) currentRetry = undefined;
      if (getState().messageOperationLock === lock) {
        set({ messageOperationLock: null });
        finishRetry(messageId);
        syncSelection(messageId);
        // A failed write may still have local text in flight. Give the event
        // bridge its usual gap window, then use the confirmed empty terminal.
        if (currentRetry === attempt && attempt.result) {
          attempt.missingEndTimer = setTimeout(() => {
            if (currentRetry !== attempt || getState().currentStreamingMessageId !== messageId) return;
            for (const row of attempt.result?.variants ?? []) {
              if (!originals.has(row.id) || row.blockIds.length) continue;
              getState().handleVariantEnd({ type: 'variant_end', messageId, variantId: row.id,
                status: row.status, error: row.error ?? attempt.writeError });
            }
          }, EVENT_BRIDGE_GAP_TIMEOUT_MS);
        }
      }
    }
  }

  return {
        switchVariant: async (messageId: string, variantId: string): Promise<void> => {
          const state = getState();
          const message = state.messageMap.get(messageId);
          const variant = message?.variants?.find(v => v.id === variantId);
          if (!message || !variant || message.activeVariantId === variantId) return;
          if (!canSwitchToVariant(variant)) {
            showGlobalNotification('warning', i18n.t('chatV2:variant.cannotActivateFailed'));
            return;
          }
          set(updateSingleMessage(messageId, msg => selectVariant(msg, variantId)));
          // Whole-message regeneration owns its optimistic id swap and deferred selection.
          const lock = state.messageOperationLock;
          if (!state._switchVariantCallback || variantId.startsWith('var_pending_')
            || (lock?.messageId === messageId && lock.operation === 'retry' && lock.expectedFollowingIds)) return;
          const pending = selections.get(messageId);
          if (pending) pending.targetId = variantId;
          else {
            // Full restores can reuse both ids and the adapter. A history prepend,
            // unlike a restore, keeps the current optimistic selection alive.
            registerTransientRuntime(state.setPendingApproval, 'variant-selections', () => selections.clear());
            selections.set(messageId, { savedId: message.activeVariantId, targetId: variantId });
          }
          syncSelection(messageId);
        },

        deleteVariant: async (messageId: string, variantId: string): Promise<void> => {
          const state = getState();
          const message = state.messageMap.get(messageId);
          const variants = message?.variants;
          const target = variants?.find(v => v.id === variantId);
          if (!variants || !target || busy(state) || variants.some(isUnfinishedVariant)) return;
          if (variants.length <= 1) {
            showGlobalNotification('warning', i18n.t('chatV2:variant.cannotDeleteLast'));
            return;
          }
          if (!state._deleteVariantCallback) throw new Error(i18n.t('chatV2:variant.deleteFailed'));
          const lock = { messageId, operation: 'delete' as const };
          set({ messageOperationLock: lock });
          try {
            const result = await state._deleteVariantCallback(messageId, variantId);
            if (getState().messageOperationLock !== lock || result.messageDeleted) return;
            if (result.variantDeleted === false) throw new Error(i18n.t('chatV2:variant.deleteFailed'));
            applyDeletion(messageId, variantId, result.newActiveId, message);
          } finally {
            if (getState().messageOperationLock === lock) {
              set({ messageOperationLock: null });
              syncSelection(messageId);
            }
          }
        },

        retryVariant: async (messageId: string, variantId: string, modelOverride?: string): Promise<void> => {
          const state = getState();
          const target = state.messageMap.get(messageId)?.variants?.find(v => v.id === variantId);
          if (!target || (target.status !== 'error' && target.status !== 'cancelled')) return;
          const send = state._retryVariantCallback;
          if (!send) throw new Error(i18n.t('chatV2:variant.retryFailed'));
          await retry(messageId, [target], () => send(messageId, variantId, modelOverride));
        },

        cancelVariant: async (variantId: string): Promise<void> => {
          const state = getState();
          const messageId = state.currentStreamingMessageId;
          if (!messageId) return;
          const target = state.messageMap.get(messageId)?.variants?.find(v => v.id === variantId);
          if (!target || !isUnfinishedVariant(target)) return;
          // A continuation has one session stream, not a parallel variant token.
          if (state.continuation?.variantId === variantId) return state.abortStream();
          const attempt = currentRetry;
          // A rejected IPC must leave the stream stoppable. A natural end while awaiting it wins.
          if (state._cancelVariantCallback) await state._cancelVariantCallback(variantId);
          if (attempt && attempt === currentRetry && attempt.messageId === messageId
            && getState().getVariants(messageId).some(v => v.id === variantId && v.status === 'pending')) {
            attempt.stopped.add(variantId);
            finishRetry(messageId);
            return;
          }
          if (getState().messageOperationLock !== state.messageOperationLock) return;
          set(batchUpdate(draft => {
            if (draft.currentStreamingMessageId !== messageId) return;
            const msg = draft.messageMap.get(messageId);
            const variant = msg?.variants?.find(v => v.id === variantId);
            if (!msg || !variant || !isUnfinishedVariant(variant)) return;
            variant.status = 'cancelled';
            recoverSelection(draft, msg);
            cleanupVariantTerminalBlocks(draft.blocks, draft.activeBlockIds, variant.blockIds, 'cancelled', 'cancelled');
            draft.streamingVariantIds.delete(variantId);
          }));
          finishRetry(messageId);
          syncSelection(messageId);
        },

        retryAllVariants: async (messageId: string): Promise<void> => {
          const state = getState();
          const variants = state.messageMap.get(messageId)?.variants ?? [];
          const failed = variants.filter(v => v.status === 'error' || v.status === 'cancelled');
          const targets = failed.length ? failed : variants.filter(v => v.status === 'success');
          const send = state._retryAllVariantsCallback;
          if (!send) throw new Error(i18n.t('chatV2:variant.retryFailed'));
          try {
            await retry(messageId, targets, () => send(messageId, targets.map(v => v.id)));
          } catch (error) {
            // The desktop footer also calls this action directly.
            showGlobalNotification('error', i18n.t('chatV2:variant.retryFailedWithDetail', {
              error: getErrorMessage(error),
            }));
            throw error;
          }
        },

        handleVariantDeleted: applyDeletion,
        handleVariantRetryResult,
        flushPendingVariantSelections,

        handleVariantStart: (event: BackendVariantEvent): void => {
          const { messageId, variantId, modelId } = event;
          
          logMultiVariant('store', 'handleVariantStart_called', {
            messageId,
            variantId,
            modelId,
          }, 'info');

          if (!messageId || !variantId || !modelId) {
            logMultiVariant('store', 'handleVariantStart_missing_fields', {
              messageId,
              variantId,
              modelId,
            }, 'error');
            return;
          }

          // ✅ CRITICAL-002 修复: 在 batchUpdate 内部完成所有更新
          set((s) => {
            if (s.currentStreamingMessageId && s.currentStreamingMessageId !== messageId) return s;
            const message = s.messageMap.get(messageId);
            if (message && message.role !== 'assistant') return s;

            logMultiVariant('store', 'handleVariantStart_message_lookup', {
              messageId,
              messageFound: !!message,
              existingVariantsCount: message?.variants?.length ?? 0,
              currentActiveVariantId: message?.activeVariantId,
            }, message ? 'info' : 'warning');

            if (!message) {
              // 🆕 防御性：消息不存在时创建占位消息 + 变体
              const placeholderMessage = {
                id: messageId,
                role: 'assistant' as const,
                blockIds: [] as string[],
                timestamp: Date.now(),
                activeVariantId: variantId,
                variants: [
                  {
                    id: variantId,
                    modelId,
                    blockIds: [] as string[],
                    status: 'streaming' as VariantStatus,
                    createdAt: Date.now(),
                  },
                ],
                _meta: { modelId },
              };

              const newMessageMap = new Map(s.messageMap).set(messageId, placeholderMessage);
              const newMessageOrder = s.messageOrder.includes(messageId)
                ? s.messageOrder
                : [...s.messageOrder, messageId];

              return {
                sessionStatus: 'streaming' as const,
                currentStreamingMessageId: messageId,
                messageMap: newMessageMap,
                messageOrder: newMessageOrder,
                streamingVariantIds: addToSet(s.streamingVariantIds, variantId),
              };
            }

            const existingVariants = message.variants ?? [];
            const existingVariant = existingVariants.find((v) => v.id === variantId);
            if (existingVariant && !isUnfinishedVariant(existingVariant)) return s;

            return batchUpdate((draft) => {
              const msg = draft.messageMap.get(messageId);
              if (!msg) return;

              if (existingVariant) {
                // 更新现有变体状态
                const variantIndex = msg.variants!.findIndex((v) => v.id === variantId);
                if (variantIndex !== -1) {
                  beginVariant(draft, msg, msg.variants![variantIndex]);
                  // 🔧 修复：更新变体的 modelId（重试时可能使用不同模型）
                  msg.variants![variantIndex].modelId = modelId;
                }
                // 🔧 修复：如果是当前激活的变体，同步更新消息的 _meta.modelId
                // 解决重试时模型图标显示为空的问题
                if (msg.activeVariantId === variantId) {
                  if (!msg._meta) {
                    msg._meta = {};
                  }
                  msg._meta.modelId = modelId;
                }
                logMultiVariant('store', 'handleVariantStart_update_existing', {
                  variantId,
                  modelId,
                  newStatus: 'streaming',
                  updatedMeta: msg.activeVariantId === variantId,
                }, 'info');
              } else {
                // 创建新变体
                const newVariant: Variant = {
                  id: variantId,
                  modelId,
                  blockIds: [],
                  status: 'streaming',
                  createdAt: Date.now(),
                };

                if (!msg.variants) {
                  msg.variants = [];
                }
                msg.variants.push(newVariant);

                // 如果是第一个变体，设为激活
                if (!msg.activeVariantId) {
                  msg.activeVariantId = variantId;
                }

                // 🔧 修复：如果是当前激活的变体（包括刚设为激活的），同步更新消息的 _meta.modelId
                // 解决多变体模式下模型图标显示为空的问题
                if (msg.activeVariantId === variantId) {
                  if (!msg._meta) {
                    msg._meta = {};
                  }
                  msg._meta.modelId = modelId;
                }

                logMultiVariant('store', 'handleVariantStart_create_new', {
                  variantId,
                  modelId,
                  isFirstVariant: !message.activeVariantId,
                  activeVariantId: msg.activeVariantId,
                  totalVariants: msg.variants.length,
                  updatedMeta: msg.activeVariantId === variantId,
                }, 'success');
              }

              // 在 draft 内部更新 streamingVariantIds
              draft.streamingVariantIds.add(variantId);
              if (!draft.currentStreamingMessageId) {
                draft.currentStreamingMessageId = messageId;
                draft.sessionStatus = 'streaming';
              }
            })(s);
          });
        },

        handleVariantEnd: (event: BackendVariantEvent): void => {
          const { variantId, status, error, usage } = event;

          logMultiVariant('store', 'handleVariantEnd_called', {
            variantId,
            status,
            error,
            // 🆕 P0修复：日志中包含 usage 信息
            usage: usage ? { total: usage.totalTokens, source: usage.source } : undefined,
          }, status === 'error' ? 'error' : 'info');

          if (!variantId || !status) {
            logMultiVariant('store', 'handleVariantEnd_missing_fields', {
              variantId,
              status,
            }, 'error');
            return;
          }

          const state = getState();
          const messageId = event.messageId ?? state.currentStreamingMessageId;
          // A late/unknown end must never clear an unrelated (possibly single-model) stream.
          if (!messageId || messageId !== state.currentStreamingMessageId) return;
          const target = state.messageMap.get(messageId)?.variants?.find(v => v.id === variantId);
          if (!target || !isUnfinishedVariant(target)) return;

          set(batchUpdate(draft => {
            const msg = draft.messageMap.get(messageId);
            const variant = msg?.variants?.find(v => v.id === variantId);
            if (!msg || !variant) return;
            // A cancelled reservation may emit only variant_end, without start.
            if (variant.status === 'pending' && currentRetry?.messageId === messageId) {
              beginVariant(draft, msg, variant);
            }
            variant.status = status;
            variant.error = error ?? undefined;
            if (usage) variant.usage = usage;
            const { removedPreparingIds } = cleanupVariantTerminalBlocks(
              draft.blocks, draft.activeBlockIds, variant.blockIds, status, error,
            );
            if (removedPreparingIds.length) {
              const removed = new Set(removedPreparingIds);
              variant.blockIds = variant.blockIds.filter(id => !removed.has(id));
              msg.blockIds = msg.blockIds.filter(id => !removed.has(id));
            }
            recoverSelection(draft, msg);
            draft.streamingVariantIds.delete(variantId);
          }));
          finishRetry(messageId);
          syncSelection(messageId);
        },

        addBlockToVariant: (
          messageId: string,
          variantId: string,
          blockId: string
        ): void => {
          logMultiVariant('store', 'addBlockToVariant_called', {
            messageId,
            variantId,
            blockId,
          }, 'info');

          // ✅ P0-006: 使用 immer 优化
          set((s) => {
            const message = s.messageMap.get(messageId);

            if (!message) {
              logMultiVariant('store', 'addBlockToVariant_message_not_found', {
                messageId,
                variantId,
                blockId,
              }, 'error');
              return {};
            }

            const variant = message.variants?.find(v => v.id === variantId);
            logMultiVariant('store', 'addBlockToVariant_variant_lookup', {
              messageId,
              variantId,
              blockId,
              variantFound: !!variant,
              variantBlockIdsBefore: variant?.blockIds ?? [],
              messageBlockIdsBefore: message.blockIds,
            }, variant ? 'info' : 'warning');

            if (s.currentStreamingMessageId && s.currentStreamingMessageId !== messageId) return s;
            if (message.role !== 'assistant' || s.blocks.get(blockId)?.messageId !== messageId) return s;
            if (sharedBlockIds(message.sharedContext).includes(blockId)) return s;
            if (variant && !isUnfinishedVariant(variant)) return s;
            return batchUpdate((state) => {
              const draft = state.messageMap.get(messageId)!;
              draft.variants ??= [];
              let targetVariant = draft.variants.find(v => v.id === variantId);
              if (!targetVariant) {
                // A block can arrive before variant_start.
                targetVariant = {
                  id: variantId,
                  modelId: draft._meta?.modelId ?? '',
                  blockIds: [],
                  status: 'streaming',
                  createdAt: Date.now(),
                };
                draft.variants.push(targetVariant);
                draft.activeVariantId ??= variantId;
              }
              // createBlockInternal may have provisionally routed this block to a
              // live single-model version. An explicit variantId takes precedence.
              for (const sibling of draft.variants) {
                if (sibling.id === variantId || !sibling.meta?.versioned || !isUnfinishedVariant(sibling)) continue;
                const position = sibling.blockIds.indexOf(blockId);
                if (position >= 0) sibling.blockIds.splice(position, 1);
              }
              beginVariant(state, draft, targetVariant, blockId);
              if (!state.currentStreamingMessageId) {
                state.currentStreamingMessageId = messageId;
                state.sessionStatus = 'streaming';
              }
              const blockIndex = draft.blockIds.indexOf(blockId);
              if (blockIndex !== -1) draft.blockIds.splice(blockIndex, 1);
              insertBlockOrdered(s, messageId, targetVariant.blockIds, blockId, s.blocks.get(blockId)?.startedAt ?? Date.now());

              const updatedVariant = draft.variants?.find(v => v.id === variantId);
              logMultiVariant('store', 'addBlockToVariant_complete', {
                messageId,
                variantId,
                blockId,
                variantBlockIdsAfter: updatedVariant?.blockIds ?? [],
                messageBlockIdsAfter: draft.blockIds,
              }, 'success');
            })(s);
          });

          // 性能说明（P0）：此处不再调用 flushSync。
          // set() 已同步写入 store，后续 chunk 直接累积到 store，
          // React 在下一次批量渲染中挂载/更新组件即可读到完整内容。
        },

        addBlockToMessage: (messageId: string, blockId: string): void => {
          set((s) => {
            const newMessageMap = new Map(s.messageMap);
            const message = newMessageMap.get(messageId);

            if (message) {
              newMessageMap.set(messageId, {
                ...message,
                blockIds: [...message.blockIds, blockId],
              });
            }

            return { messageMap: newMessageMap };
          });

          console.log('[ChatStore] addBlockToMessage:', blockId, '->', messageId);
        },

        getActiveVariant: (messageId: string): Variant | undefined => {
          const state = getState();
          const message = state.messageMap.get(messageId);

          if (!message || !message.variants || message.variants.length === 0) {
            return undefined;
          }

          return resolveDisplayVariant(message.variants, message.activeVariantId);
        },

        getVariants: (messageId: string): Variant[] => {
          const state = getState();
          const message = state.messageMap.get(messageId);
          return message?.variants ?? [];
        },

        /**
         * 判断消息是否为多变体消息
         *
         * 判断标准：variants.length > 1
         * - variants 为 null/undefined：返回 false
         * - variants 为空数组 []：返回 false
         * - variants 只有 1 个元素（单变体重试产生）：返回 false
         * - variants 有 2+ 个元素（真正的多变体）：返回 true
         *
         * 注意：此判断逻辑需与后端 types.rs 的 is_multi_variant() 保持一致
         */
        isMultiVariantMessage: (messageId: string): boolean => {
          const state = getState();
          const message = state.messageMap.get(messageId);
          return (message?.variants?.length ?? 0) > 1;
        },

        // Preserve stored block order and avoid displaying every answer together on legacy records.
        getDisplayBlockIds: (messageId: string): string[] => {
          const message = getState().messageMap.get(messageId);
          if (!message) return [];
          return resolveDisplayVariant(message.variants ?? [], message.activeVariantId)?.blockIds ?? message.blockIds;
        },

        // ========== 变体回调设置 ==========

        setSwitchVariantCallback: (
          callback: ((messageId: string, variantId: string) => Promise<void>) | null
        ): void => {
          // Closing a tab can cancel the debounce timer before the first write.
          if (!callback) void flushPendingVariantSelections();
          if (callback !== getState()._switchVariantCallback) selections.clear();
          set({ _switchVariantCallback: callback } as Partial<ChatStoreState>);
          console.log('[ChatStore] SwitchVariant callback', callback ? 'set' : 'cleared');
        },

        setDeleteVariantCallback: (
          callback: ((
            messageId: string,
            variantId: string
          ) => Promise<{ variantDeleted?: boolean; messageDeleted?: boolean; newActiveId?: string }>) | null
        ): void => {
          set({ _deleteVariantCallback: callback } as Partial<ChatStoreState>);
          console.log('[ChatStore] DeleteVariant callback', callback ? 'set' : 'cleared');
        },

        setRetryVariantCallback: (
          callback: ((
            messageId: string,
            variantId: string,
            modelOverride?: string
          ) => Promise<void>) | null
        ): void => {
          set({ _retryVariantCallback: callback } as Partial<ChatStoreState>);
          console.log('[ChatStore] RetryVariant callback', callback ? 'set' : 'cleared');
        },

        setRetryAllVariantsCallback: (
          callback: ((messageId: string, variantIds: string[]) => Promise<void>) | null
        ): void => {
          set({ _retryAllVariantsCallback: callback } as Partial<ChatStoreState>);
          console.log('[ChatStore] RetryAllVariants callback', callback ? 'set' : 'cleared');
        },

        setCancelVariantCallback: (
          callback: ((variantId: string) => Promise<void>) | null
        ): void => {
          set({ _cancelVariantCallback: callback } as Partial<ChatStoreState>);
          console.log('[ChatStore] CancelVariant callback', callback ? 'set' : 'cleared');
        },

        // ========== 多变体触发 ==========

        setPendingParallelModelIds: (modelIds: string[] | null): void => {
          set({ pendingParallelModelIds: modelIds });
          if (modelIds && modelIds.length > 1) {
            console.log('[ChatStore] PendingParallelModelIds set:', modelIds);
          }
          // 🔧 调试日志
          if ((window as any).__multiVariantDebug?.log) {
            (window as any).__multiVariantDebug.log('store', 'setPendingParallelModelIds', {
              modelIds: modelIds ?? [],
              count: modelIds?.length ?? 0,
              // 多变体判断：variants.length > 1（统一标准，单变体重试产生的 1 个变体不算多变体）
              isMultiVariant: (modelIds?.length ?? 0) > 1,
            }, (modelIds?.length ?? 0) > 1 ? 'success' : 'info');
          }
        },

        // ========== 模型重试支持 ==========

        setModelRetryTarget: (messageId: string | null, confirmedFollowingIds?: string[]): void => {
          set({ modelRetryTarget: messageId, modelRetryFollowingIds: messageId ? confirmedFollowingIds : undefined });
          console.log('[ChatStore] ModelRetryTarget', messageId ? `set: ${messageId}` : 'cleared');
        },

        // ========== 🆕 压缩后上下文水位覆盖 ==========

        setContextUsageOverride: (
          override: { sessionId: string; tokensAfter: number } | null,
        ): void => {
          set({ contextUsageOverride: override });
        },

        setCompactionInProgress: (active: boolean): void => {
          set({ compactionInProgress: active });
        },
  };
}
