/**
 * Chat V2 - TauriAdapter 拆分模块 —— 变体操作：切换、删除、重试、批量重试、取消
 *
 * 自 TauriAdapter.ts 拆出（行为不变）；函数首参 host 为适配器实例，
 * 由 ChatV2TauriAdapter 同名方法委托调用。
 */

import { invoke } from '@tauri-apps/api/core';
import { getErrorDetails, getErrorMessage } from '@/utils/errorUtils';
import { type BackendEvent, clearBridgeState, clearEventContext, isEventProcessed } from '../../core/middleware/eventBridge';
import { LOG_PREFIX, adapterConsole as console } from './diagnostics';
import type { LoadMessagesPageResponseType, TauriAdapterHost } from './adapterHost';
import { STREAM_COMPLETE_SETTLE_DELAY_MS } from './streamLifecycle';

/**
 * 执行切换变体操作（内部方法，供 callback 使用）
 */
export async function executeSwitchVariant(
  host: TauriAdapterHost,
  messageId: string,
  variantId: string
): Promise<void> {
  console.log(LOG_PREFIX, 'Executing switch variant:', messageId, '->', variantId);

  const { setupGeneration } = host;
  const before = host.getCurrentState();
  try {
    await invoke('chat_v2_switch_variant', {
      sessionId: host.sessionId,
      messageId,
      variantId,
    });

    const current = host.getCurrentState();
    if (setupGeneration === host.setupGeneration && host.isSessionRuntimeOwner()
      && current.messageMap.get(messageId) === before.messageMap.get(messageId)
      && current.skillStateJson === before.skillStateJson) host.store.setSkillStateJson(null);

    console.log(LOG_PREFIX, 'Variant switched successfully:', variantId);
  } catch (error) {
    const errorMsg = getErrorMessage(error);
    console.error(LOG_PREFIX, 'Switch variant failed:', errorMsg);
    throw error;
  }
}

/**
 * 执行删除变体操作（内部方法，供 callback 使用）
 * @returns 删除结果，包含新的激活变体 ID
 */
export async function executeDeleteVariant(
  host: TauriAdapterHost,
  messageId: string,
  variantId: string
): Promise<{ variantDeleted?: boolean; messageDeleted?: boolean; newActiveId?: string }> {
  console.log(LOG_PREFIX, 'Executing delete variant:', messageId, '->', variantId);

  try {
    const result = await invoke<{
      deletedVariantId: string;
      remainingCount: number;
      newActiveVariantId: string | null;
    }>('chat_v2_delete_variant', {
      sessionId: host.sessionId,
      messageId,
      variantId,
    });

    host.store.setSkillStateJson(null);

    console.log(LOG_PREFIX, 'Variant deleted successfully:', result);

    return {
      variantDeleted: true,
      messageDeleted: false,
      newActiveId: result.newActiveVariantId ?? undefined,
    };
  } catch (error) {
    const errorMsg = getErrorMessage(error);
    console.error(LOG_PREFIX, 'Delete variant failed:', errorMsg);
    throw error;
  }
}

async function readVariantPage(host: TauriAdapterHost, messageId: string) {
  const index = host.getCurrentState().messageOrder.indexOf(messageId);
  if (index < 0) return;
  const page = await invoke<LoadMessagesPageResponseType>('chat_v2_load_messages_page', {
    sessionId: host.sessionId, offset: (host.historyWindowStartOffset ?? 0) + index, limit: 1,
  });
  const saved = page?.messages?.find(m => m.id === messageId && m.sessionId === host.sessionId);
  if (saved) return { saved, blocks: page.blocks };
}

/** Scoped retries have no session terminal. Another window can already be
 * showing this reply, or still be paging towards it when the retry finishes. */
export function handleVariantRetryEvent(host: TauriAdapterHost, event: BackendEvent): boolean {
  const { variantId, streamGeneration } = event;
  if (!variantId || host.streamExpectation) return false;
  const state = host.getCurrentState();
  const lock = state.messageOperationLock;
  if (event.sessionId && event.sessionId !== host.sessionId) return true;
  if (lock?.operation === 'retry' && !lock.expectedFollowingIds) {
    if (event.messageId && event.messageId !== lock.messageId) return true;
    if (streamGeneration !== undefined) {
      const previous = host.lastStreamGenerationByMessageId.get(lock.messageId);
      if (previous !== undefined && streamGeneration < previous) return true;
      const start = event.type === 'variant_start' && lock.messageId === state.currentStreamingMessageId;
      const end = event.type === 'variant_end' && event.phase === 'end' && event.status;
      if ((start || end) && event.sequenceId !== undefined && lock.acceptVariantEvent) {
        if (isEventProcessed(host.sessionId, event.sequenceId)) return true;
        const accepted = lock.acceptVariantEvent(variantId, streamGeneration);
        // A peer start advances the session counter but cannot admit this retry.
        if (start || accepted) host.lastStreamGenerationByMessageId.set(lock.messageId, streamGeneration);
        return !accepted;
      }
      if (start) host.lastStreamGenerationByMessageId.set(lock.messageId, streamGeneration);
    }
    return false;
  }
  if (lock || state.currentStreamingMessageId || state.continuation) return false;
  const { awaitingDetachedTerminal, setupGeneration } = host;
  if (!awaitingDetachedTerminal && state.sessionStatus !== 'idle') return false;
  if (typeof awaitingDetachedTerminal === 'object' && streamGeneration !== undefined
    && streamGeneration < awaitingDetachedTerminal.streamGeneration) return true;
  if (event.type !== 'variant_end') return !!awaitingDetachedTerminal || !!state.hasMoreHistory || !state.isDataLoaded;

  const message = Array.from(state.messageMap.values()).find(m => m.variants?.some(v => v.id === variantId));
  if (message && streamGeneration !== undefined) {
    const previous = host.lastStreamGenerationByMessageId.get(message.id);
    if (previous !== undefined && streamGeneration <= previous) return true;
    host.lastStreamGenerationByMessageId.set(message.id, streamGeneration);
  }
  // Invalidate a concurrent initial activity probe or a history page that
  // already read the pending reservation before this terminal arrived.
  const streamTerminalRevision = ++host.streamTerminalRevision;
  if (!message && !awaitingDetachedTerminal) return true;
  const current = () => host.setupGeneration === setupGeneration && host.isSessionRuntimeOwner()
    && host.streamTerminalRevision === streamTerminalRevision && !host.streamExpectation
    && host.awaitingDetachedTerminal === awaitingDetachedTerminal
    && host.getCurrentState().sessionStatus === state.sessionStatus
    && !host.getCurrentState().currentStreamingMessageId && !host.getCurrentState().messageOperationLock;
  // Let the host release the session reservation and let ordinary parallel
  // sends deliver their own stream_complete before checking the detached turn.
  setTimeout(async () => {
    if (!current()) return;
    let inactive = false;
    try {
      if (awaitingDetachedTerminal) {
        inactive = await invoke('chat_v2_has_active_stream', { sessionId: host.sessionId }) === false;
        if (!inactive) return;
      }
      if (!current()) return;
      const reply = message && await readVariantPage(host, message.id);
      if (reply && current()) state.handleVariantRetryResult(reply.saved, reply.blocks, message);
    } catch (error) {
      console.warn(LOG_PREFIX, 'Cannot verify peer retry:', getErrorMessage(error));
    } finally {
      if (inactive && current()) {
        host.awaitingDetachedTerminal = false;
        state.completeStream(event.status === 'error' || event.status === 'cancelled' ? event.status : 'success');
      }
    }
  }, STREAM_COMPLETE_SETTLE_DELAY_MS);
  return true;
}

function variantRetryRequest(host: TauriAdapterHost, messageId: string, ids: string[]) {
  const { sessionId, setupGeneration } = host;
  const lock = host.getCurrentState().messageOperationLock;
  const current = () => host.sessionId === sessionId && host.setupGeneration === setupGeneration
    && host.isSessionRuntimeOwner() && host.getCurrentState().messageOperationLock === lock;

  function begin() {
    const state = host.getCurrentState();
    if (!current() || (lock && (state.currentStreamingMessageId !== messageId
      || !ids.every(id => state.streamingVariantIds.has(id))))) {
      throw { code: 'CANCELLED' };
    }
  }

  begin();
  // The host's sequence counter is session-wide. Discard the old queues,
  // but keep processed ids so a late replay cannot replace a retried answer.
  clearBridgeState(sessionId);
  clearEventContext(sessionId);

  function dispatch() {
    begin();
    // A buffered terminal can be replayed before its sequence has been
    // processed. All siblings of this dispatch share one newer generation.
    let admitted: number | undefined;
    lock?.dispatchVariantRetry?.(generation => {
      if (!current()) return false;
      if (admitted !== undefined) return generation === admitted;
      const previous = host.lastStreamGenerationByMessageId.get(messageId);
      if (previous !== undefined && generation <= previous) return false;
      admitted = generation;
      return true;
    });
  }

  // The retry IPC returns no selected id. The transaction preserves a peer's
  // newer selection and a rejected batch can still contain committed siblings.
  async function readResult(error?: unknown) {
    if (lock?.operation !== 'retry' || lock.messageId !== messageId || !current()
      || (error !== undefined && getErrorDetails(error).code !== 'DATABASE_ERROR')) return;
    try {
      const state = host.getCurrentState();
      if (state.sessionId !== sessionId || state.currentStreamingMessageId !== messageId) return;
      if (error === undefined && state.getVariants(messageId).length < 2 && !state.streamingVariantIds.size) return;
      const reply = await readVariantPage(host, messageId);
      if (!reply || !current()) return;
      if (error !== undefined && !state.getVariants(messageId).some(v => {
        if (!ids.includes(v.id)) return false;
        if (v.status !== 'pending') return true;
        // A database error can also reject preparation. Only the replacement
        // of a previous answer proves admission if no start was delivered.
        const row = reply.saved.variants?.find(item => item.id === v.id);
        return row && (row.blockIds.length !== v.blockIds.length || row.blockIds.some((id, i) => id !== v.blockIds[i]));
      })) return;
      state.handleVariantRetryResult(reply.saved, reply.blocks);
    } catch (readError) {
      // A failed read must not replace the original database error or erase local text.
      console.warn(LOG_PREFIX, 'Cannot verify saved variants:', getErrorMessage(readError));
    }
  }
  return { dispatch, current, readResult };
}

/**
 * 执行重试变体操作（内部方法，供 callback 使用）
 */
export async function executeRetryVariant(
  host: TauriAdapterHost,
  messageId: string,
  variantId: string,
  modelOverride?: string
): Promise<void> {
  console.log(LOG_PREFIX, 'Executing retry variant:', messageId, '->', variantId, 'model:', modelOverride);
  const retry = variantRetryRequest(host, messageId, [variantId]);

  try {
    const currentParams = host.getCurrentState().chatParams;
    const activeModelId = currentParams.model2OverrideId || currentParams.modelId;
    await host.ensureModelMetadataReady(activeModelId);
    const options = host.applyOriginalReplaySkillState(
      messageId,
      await host.buildSendOptions(),
      host.getCurrentState().chatParams.selectedMcpServers,
      variantId,
    );
    await host.applyRuntimeModelSelection(options);
    if (modelOverride) {
      const validIds = await host.getValidChatModelIdSet();
      const trimmedOverride = modelOverride.trim();
      if (trimmedOverride && (validIds.size === 0 || validIds.has(trimmedOverride))) {
        options.modelId = trimmedOverride;
        options.model2OverrideId = trimmedOverride;
        await host.ensureModelMetadataReady(trimmedOverride);
        host.applyRuntimeThinkingCapability(options);
        host.applyRuntimeContextBudget(options);
      }
    }

    retry.dispatch();
    await invoke('chat_v2_retry_variant', {
      sessionId: host.sessionId,
      messageId,
      variantId,
      modelOverride: modelOverride ?? null,
      options,
    });

    await retry.readResult();
    if (retry.current()) host.store.setPendingParallelModelIds(null);

    console.log(LOG_PREFIX, 'Variant retry initiated:', variantId);
  } catch (error) {
    await retry.readResult(error);
    const errorMsg = getErrorMessage(error);
    console.error(LOG_PREFIX, 'Retry variant failed:', errorMsg);
    throw error;
  }
}

/**
 * 执行批量重试变体操作（内部方法，供 callback 使用）
 */
export async function executeRetryAllVariants(
  host: TauriAdapterHost,
  messageId: string,
  variantIds: string[]
): Promise<void> {
  console.log(
    LOG_PREFIX,
    'Executing retry all variants:',
    messageId,
    'variants:',
    variantIds.length
  );
  const retry = variantRetryRequest(host, messageId, variantIds);

  try {
    const currentParams = host.getCurrentState().chatParams;
    const activeModelId = currentParams.model2OverrideId || currentParams.modelId;
    await host.ensureModelMetadataReady(activeModelId);
    const options = host.applyOriginalReplaySkillState(
      messageId,
      await host.buildSendOptions(),
      host.getCurrentState().chatParams.selectedMcpServers,
    );
    await host.applyRuntimeModelSelection(options);

    retry.dispatch();
    await invoke('chat_v2_retry_variants', {
      sessionId: host.sessionId,
      messageId,
      variantIds,
      options,
    });

    await retry.readResult();
    if (retry.current()) host.store.setPendingParallelModelIds(null);

    console.log(LOG_PREFIX, 'Retry all variants initiated:', variantIds.length);
  } catch (error) {
    await retry.readResult(error);
    const errorMsg = getErrorMessage(error);
    console.error(LOG_PREFIX, 'Retry all variants failed:', errorMsg);
    throw error;
  }
}

/**
 * 执行取消变体操作（内部方法，供 callback 使用）
 */
export async function executeCancelVariant(host: TauriAdapterHost, variantId: string): Promise<void> {
  console.log(LOG_PREFIX, 'Executing cancel variant:', variantId);

  try {
    await invoke('chat_v2_cancel_variant', {
      sessionId: host.sessionId,
      variantId,
    });

    console.log(LOG_PREFIX, 'Variant cancelled successfully:', variantId);
  } catch (error) {
    const errorMsg = getErrorMessage(error);
    console.error(LOG_PREFIX, 'Cancel variant failed:', errorMsg);
    throw error;
  }
}
