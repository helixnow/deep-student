/**
 * Chat V2 - TauriAdapter 拆分模块 —— 流式预期（streamExpectation）与 stream_complete 静默窗口结算
 *
 * 自 TauriAdapter.ts 拆出（行为不变）；函数首参 host 为适配器实例，
 * 由 ChatV2TauriAdapter 同名方法委托调用。
 */

import { reportAdapterError } from '../errors/adapterErrorChannel';
import type { ChatStore } from '../../core/types';
import {
  handleStreamComplete,
  flushPendingBackendEvents,
  flushOrphanTerminals,
  isBlockSequenceComplete,
} from '../../core/middleware/eventBridge';
import { chunkBuffer } from '../../core/middleware/chunkBuffer';
import type { SessionEventPayload } from '../types';
import {
  STREAM_COMPLETE_SETTLE_DELAY_MS,
  type PendingStreamCompletion,
  createStreamExpectation,
  withStreamExpectationMessageId,
  syncStreamExpectationState,
  shouldClearStreamExpectation,
  isStaleByExpectationTimestamp as isStaleByExpectationTimestampPure,
  isStaleByStreamGeneration as isStaleByStreamGenerationPure,
  isTargetingCurrentStreamMessage as isTargetingCurrentStreamMessagePure,
  canAdoptRetryReboundStreamStart as canAdoptRetryReboundStreamStartPure,
  clearStreamReconnectMetaPatch,
  forceSettlePendingStreamCompletion as forceSettlePendingStreamCompletionPure,
} from './streamLifecycle';
import { displaysContinuation } from '../../core/store/continuation';
import type { TauriAdapterHost } from './adapterHost';
import { alignCancelledMessageWithArchive, recoverDetachedStream } from './cancelAlignment';

export function beginStreamExpectation(host: TauriAdapterHost, messageId: string): void {
  if (!messageId) return;
  host.awaitingDetachedTerminal = false;
  host.cancelPendingStreamCompletion();
  host.streamExpectation = createStreamExpectation(messageId);
}

export function setStreamExpectationMessageId(host: TauriAdapterHost, messageId: string): void {
  if (!messageId) return;
  if (!host.streamExpectation) {
    host.beginStreamExpectation(messageId);
    return;
  }
  host.streamExpectation = withStreamExpectationMessageId(host.streamExpectation, messageId);
}

export function syncStreamExpectationFromEvent(
  host: TauriAdapterHost,
  messageId: string,
  timestamp?: number,
  streamGeneration?: number,
): void {
  if (!messageId) return;
  host.streamExpectation = syncStreamExpectationState(
    host.streamExpectation,
    messageId,
    timestamp,
    streamGeneration,
  );
  if (streamGeneration !== undefined) {
    host.lastStreamGenerationByMessageId.set(messageId, streamGeneration);
  }
}

export function clearStreamExpectation(host: TauriAdapterHost, messageId?: string): void {
  if (!shouldClearStreamExpectation(host.streamExpectation, messageId)) return;
  host.streamExpectation = null;
}

export function cancelPendingStreamCompletion(host: TauriAdapterHost): void {
  if (!host.pendingStreamCompletion) return;
  if (host.pendingStreamCompletion.timer !== null) {
    clearTimeout(host.pendingStreamCompletion.timer);
  }
  host.pendingStreamCompletion = null;
}

export function armPendingStreamCompletion(host: TauriAdapterHost, pending: PendingStreamCompletion): void {
  pending.timer = setTimeout(() => {
    if (host.pendingStreamCompletion !== pending) return;
    host.pendingStreamCompletion = null;
    host.settleStreamCompletion(pending.payload);
  }, STREAM_COMPLETE_SETTLE_DELAY_MS);
}

/** The lifecycle channel can overtake block events. Drain the events already
 * received while the stream is still active, including on error and cancel. */
export function flushStreamTail(host: TauriAdapterHost): boolean {
  const skippedGap = flushPendingBackendEvents(host.getCurrentState());
  flushOrphanTerminals(host.getCurrentState());
  chunkBuffer.flushSession(host.sessionId);
  return skippedGap;
}

/** Draining a gap can deliver the last event even when preceding text is missing. */
export function hasMissingBlockTail(host: TauriAdapterHost, payload: SessionEventPayload): boolean {
  if (payload.lastBlockSequenceId === undefined || !payload.messageId) return false;
  return !isBlockSequenceComplete(host.sessionId, payload.lastBlockSequenceId);
}

/** Parallel replies have locally selected variants and live-only blocks.
 * Fill their gaps without replacing the whole message with its archive. */
export function recoverMissingBlockTail(
  host: TauriAdapterHost, payload: SessionEventPayload, missingVariantEnds?: ReadonlySet<string>,
): void {
  const id = payload.messageId;
  if (!id || host.getCurrentState().sessionStatus !== 'idle') return;
  if (payload.streamRequestId || !host.getCurrentState().messageMap.get(id)?.variants?.length) {
    void recoverDetachedStream(host, id);
    return;
  }
  alignCancelledMessageWithArchive(host, id, { skippedGap: true, missingVariantEnds }).catch(cause => {
    reportAdapterError({
      code: 'stream_cleanup_failed', level: 'dev', sessionId: host.sessionId,
      message: 'Failed to restore missing variant blocks', cause,
    });
  });
}

/**
 * stream_complete 收尾执行体：32ms 静默窗口到期后由定时器调用，
 * 或被 goal 续跑的新 stream_start 经 forceSettlePendingStreamCompletion
 * 同步提前调用（见 handleSessionEvent 的 stream_start 分支）。
 */
export function settleStreamCompletion(host: TauriAdapterHost, payload: SessionEventPayload): void {
  if (
    !host.isSessionRuntimeOwner()
    || !payload.messageId
    || !host.isTargetingCurrentStreamMessage(payload.messageId)
    || host.isStaleByStreamGeneration(payload)
    || host.isStaleByExpectationTimestamp(payload)
  ) {
    return;
  }

  flushStreamTail(host);
  const { continuation, messageMap, streamingVariantIds } = host.getCurrentState();
  const message = messageMap.get(payload.messageId);
  const selected = !continuation || (message && displaysContinuation(message, continuation.variantId));
  const missingTail = hasMissingBlockTail(host, payload);
  host.clearStreamExpectation(payload.messageId);
  host.store.completeStream('success');
  if (selected) {
    host.store.updateMessageMeta(
      payload.messageId,
      clearStreamReconnectMetaPatch({ clearTerminalError: true }),
    );
  }
  handleStreamComplete(host.store, {
    messageId: payload.messageId,
    usage: selected ? payload.usage : undefined,
  }).catch((err) => {
    reportAdapterError({
      code: 'stream_cleanup_failed',
      level: 'dev',
      sessionId: host.sessionId,
      message: 'Error in handleStreamComplete',
      cause: err,
    });
  });
  if (missingTail) recoverMissingBlockTail(host, payload, streamingVariantIds);
}

/**
 * goal 续跑竞态补丁：新 stream_start 到达时旧轮仍在静默窗口内，
 * 同步结算旧轮（而不是把新轮当冲突丢弃）。
 */
export function forceSettlePendingStreamCompletion(host: TauriAdapterHost): void {
  const pending = host.pendingStreamCompletion;
  if (!pending) return;
  host.pendingStreamCompletion = null;
  forceSettlePendingStreamCompletionPure(pending, (payload) => {
    host.settleStreamCompletion(payload);
  });
}

export function scheduleStreamCompletion(host: TauriAdapterHost, payload: SessionEventPayload): void {
  host.cancelPendingStreamCompletion();
  const pending: PendingStreamCompletion = {
    payload: { ...payload },
    timer: null,
  };
  host.pendingStreamCompletion = pending;
  host.armPendingStreamCompletion(pending);
}

/** Restart the quiet window whenever a block callback arrives. */
export function touchPendingStreamCompletion(host: TauriAdapterHost): void {
  const pending = host.pendingStreamCompletion;
  if (!pending) return;
  if (pending.timer !== null) {
    clearTimeout(pending.timer);
  }
  host.armPendingStreamCompletion(pending);
}

export function isStaleByExpectationTimestamp(host: TauriAdapterHost, payload: SessionEventPayload): boolean {
  return isStaleByExpectationTimestampPure(host.streamExpectation, payload);
}

export function isStaleByStreamGeneration(host: TauriAdapterHost, payload: SessionEventPayload): boolean {
  return isStaleByStreamGenerationPure(
    host.streamExpectation,
    host.lastStreamGenerationByMessageId,
    payload,
  );
}

export function isTargetingCurrentStreamMessage(host: TauriAdapterHost, messageId?: string): boolean {
  return isTargetingCurrentStreamMessagePure(
    messageId,
    host.getCurrentState().currentStreamingMessageId,
    host.streamExpectation?.messageId ?? null,
  );
}

export function canAdoptRetryReboundStreamStart(
  host: TauriAdapterHost,
  state: ChatStore,
  incomingMessageId: string,
  currentStreamingMessageId: string | null,
  expectedMessageId: string | null,
): boolean {
  // 仅当当前流式消息仍是“清空待重试”状态时允许重绑，
  // 避免把普通 stale 事件误接入到现有流。
  const currentMsg = currentStreamingMessageId
    ? state.messageMap.get(currentStreamingMessageId)
    : undefined;
  return canAdoptRetryReboundStreamStartPure(
    incomingMessageId,
    currentStreamingMessageId,
    expectedMessageId,
    state.messageOperationLock,
    currentMsg,
  );
}
