/**
 * Chat V2 - TauriAdapter 拆分模块 —— 消息操作：中断、重试、编辑重发、删除、消息内继续执行
 *
 * 自 TauriAdapter.ts 拆出（行为不变）；函数首参 host 为适配器实例，
 * 由 ChatV2TauriAdapter 同名方法委托调用。
 */

import { invoke } from '@tauri-apps/api/core';
import i18n from 'i18next';
import { addTypedEventListener } from '@/events';
import { formatUserFacingErrorWithThinkingBudgetHint, getErrorDetails, getErrorMessage } from '@/utils/errorUtils';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { reportAdapterError } from '../errors/adapterErrorChannel';
import { beginContinuation, rejectContinuation } from '../../core/store/continuation';
import { resetBridgeState } from '../../core/middleware/eventBridge';
// 🔧 优化：sessionManager 仅用于获取元数据，不再用于获取 Store 状态
// 构造函数现在接收 storeApi 参数，消除了循环依赖的核心问题
import { sessionManager } from '../../core/session/sessionManager';
import type { EditMessageResult, RetryMessageResult } from '../types';
import {
  buildSendContextRefsWithPaths,
  validateAndCleanupContextRefs,
  truncateContextByTokens,
} from '../contextHelper';
import type { ContextRef } from '../../resources/types';
import {
  filterStagedPathMap,
  materializeRetainedBinaryContextRefs,
} from '../attachmentMaterialization';
import { LOG_PREFIX, adapterConsole as console } from './diagnostics';
import { normalizeStreamTerminalError } from './errors';
import { ABORT_TIMEOUT_MS } from './streamLifecycle';
import type { TauriAdapterHost } from './adapterHost';
import { recoverDetachedStream } from './cancelAlignment';

export const BROWSER_HANDBACK_RESUME_CHAT_EVENT = 'browser:handback-resume-chat';

export interface BrowserHandbackResumeChatPayload {
  handoffId: string | null;
  browserSessionId: string;
  chatSessionId: string;
  messageId: string;
  variantId: string | null;
  blockId: string | null;
  toolCallId: string | null;
  tabId: string | null;
  origin: string | null;
  title: string | null;
  snapshot: string;
}

export interface BrowserHandbackOptionPayload {
  handoffId: string | null;
  browserSessionId: string;
  blockId: string | null;
  toolCallId: string | null;
  tabId: string | null;
  origin: string | null;
  title: string | null;
  snapshot: string;
}

const MAX_TRACKED_RESUMED_HANDOFFS = 64;
const resumedBrowserHandoffIds = new Set<string>();
const inFlightBrowserHandbacks = new Set<string>();
const stagedHandbackByMessage = new Map<string, BrowserHandbackOptionPayload>();
let browserHandbackListenerInstalled = false;

function recordResumedBrowserHandoff(key: string): void {
  if (resumedBrowserHandoffIds.has(key)) return;
  if (resumedBrowserHandoffIds.size >= MAX_TRACKED_RESUMED_HANDOFFS) {
    const oldest = resumedBrowserHandoffIds.values().next().value;
    if (oldest !== undefined) resumedBrowserHandoffIds.delete(oldest);
  }
  resumedBrowserHandoffIds.add(key);
}

export function __resetBrowserHandbackTrackingForTest(): void {
  resumedBrowserHandoffIds.clear();
  inFlightBrowserHandbacks.clear();
  stagedHandbackByMessage.clear();
}

export async function resumeBrowserTakeoverContinuation(
  payload: BrowserHandbackResumeChatPayload,
  hostOverride?: TauriAdapterHost,
): Promise<boolean> {
  if (!payload || !payload.chatSessionId || !payload.messageId || !payload.snapshot) {
    return false;
  }
  const dedupeKey =
    payload.handoffId && payload.handoffId.trim() !== ''
      ? payload.handoffId.trim()
      : `${payload.chatSessionId}:${payload.messageId}:${payload.blockId ?? ''}`;
  if (resumedBrowserHandoffIds.has(dedupeKey) || inFlightBrowserHandbacks.has(dedupeKey)) {
    return false;
  }
  inFlightBrowserHandbacks.add(dedupeKey);
  const receipt: BrowserHandbackOptionPayload = {
    handoffId: payload.handoffId,
    browserSessionId: payload.browserSessionId,
    blockId: payload.blockId,
    toolCallId: payload.toolCallId,
    tabId: payload.tabId,
    origin: payload.origin,
    title: payload.title,
    snapshot: payload.snapshot,
  };
  const stageKey = `${payload.chatSessionId}:${payload.messageId}`;
  try {
    if (hostOverride) {
      await continueMessage(hostOverride, payload.messageId, payload.variantId ?? undefined, {
        browserHandback: receipt,
      });
      recordResumedBrowserHandoff(dedupeKey);
      return true;
    }
    const storeApi = sessionManager.get(payload.chatSessionId);
    const continueCallback = storeApi
      ? (
          storeApi.getState() as unknown as {
            _continueMessageCallback?: ((messageId: string, variantId?: string) => Promise<void>) | null;
          }
        )._continueMessageCallback
      : null;
    if (typeof continueCallback === 'function') {
      stagedHandbackByMessage.set(stageKey, receipt);
      try {
        await continueCallback(payload.messageId, payload.variantId ?? undefined);
      } finally {
        stagedHandbackByMessage.delete(stageKey);
      }
      recordResumedBrowserHandoff(dedupeKey);
      return true;
    }
    await invoke<string>('chat_v2_continue_message', {
      sessionId: payload.chatSessionId,
      messageId: payload.messageId,
      variantId: payload.variantId,
      options: { browserHandback: receipt },
    });
    recordResumedBrowserHandoff(dedupeKey);
    return true;
  } finally {
    inFlightBrowserHandbacks.delete(dedupeKey);
    stagedHandbackByMessage.delete(stageKey);
  }
}

function ensureBrowserHandbackResumeListener(): void {
  if (browserHandbackListenerInstalled || typeof window === 'undefined') return;
  browserHandbackListenerInstalled = true;
  addTypedEventListener<BrowserHandbackResumeChatPayload>(
    BROWSER_HANDBACK_RESUME_CHAT_EVENT,
    (detail) => {
      if (!detail) return;
      void resumeBrowserTakeoverContinuation(detail).catch((error: unknown) => {
        console.error(LOG_PREFIX, 'Browser handback continuation failed:', getErrorMessage(error));
      });
    },
  );
}

ensureBrowserHandbackResumeListener();

export async function abortStream(host: TauriAdapterHost): Promise<void> {
  console.log(LOG_PREFIX, 'Aborting stream...');

  try {
    // 直接调用 Store 的 abortStream，它会通过回调通知后端
    await host.store.abortStream();
    console.log(LOG_PREFIX, 'Stream aborted');
  } catch (error) {
    // 强制重置前端状态
    console.warn(LOG_PREFIX, 'Forcing frontend state reset');
    host.store.forceResetToIdle?.();
    reportAdapterError({
      code: 'abort_failed',
      level: 'user',
      sessionId: host.sessionId,
      message: i18n.t('chatV2:error.abortFailedMessage'),
      title: i18n.t('chatV2:error.abortFailed'),
      cause: error,
      retryable: false,
      storeApi: host.getErrorStoreApi(),
    });
    throw error;
  }
}

// Retry and edit share the same cancellable wait. Before dispatch there is
// no host stream to stop, and the store still owns its rollback snapshot.
function prepareReplay(host: TauriAdapterHost) {
  const generation = host.setupGeneration;
  const lock = host.getCurrentState().messageOperationLock;
  const cancelled = new Error('Replay preparation cancelled');
  let cancel!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    cancel = () => {
      release();
      reject(cancelled);
    };
  });
  host.cancelReplayPreparation = cancel;
  const release = () => {
    if (host.cancelReplayPreparation === cancel) host.cancelReplayPreparation = undefined;
  };
  return {
    cancelled, release, lock,
    wait: <T>(work: Promise<T>) => Promise.race([work, stopped]),
    dispatch() {
      if (host.setupGeneration !== generation || host.getCurrentState().messageOperationLock !== lock
        || host.cancelReplayPreparation !== cancel) throw cancelled;
      release();
    },
  };
}

/** False leaves the outcome to a pending terminal or local rollback. */
export async function executeAbort(host: TauriAdapterHost): Promise<void | false> {
  if (host.cancelReplayPreparation) {
    host.cancelReplayPreparation();
    return false;
  }
  // A completion on the session channel still needs the block channel's tail.
  if (host.pendingStreamCompletion) return false;
  const generation = host.setupGeneration;
  const { currentStreamingMessageId, continuation } = host.getCurrentState();
  const detached = typeof host.awaitingDetachedTerminal === 'object' ? host.awaitingDetachedTerminal : undefined;
  const messageId = currentStreamingMessageId ?? detached?.messageId ?? '';
  const expectation = host.streamExpectation;
  const streamGeneration = expectation?.streamGeneration ?? continuation?.streamGeneration ?? detached?.streamGeneration;
  const stillCurrent = () => {
    const state = host.getCurrentState();
    return generation === host.setupGeneration && host.isSessionRuntimeOwner()
      && state.sessionStatus === 'aborting' && state.currentStreamingMessageId === currentStreamingMessageId
      && state.continuation?.original === continuation?.original && !host.pendingStreamCompletion;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      invoke<void>('chat_v2_cancel_stream', {
        sessionId: host.sessionId, messageId,
        ...(streamGeneration !== undefined ? { streamGeneration } : {}),
        ...(continuation?.streamRequestId ? { streamRequestId: continuation.streamRequestId } : {}),
      }).catch(async (error: unknown) => {
        if (!stillCurrent()) return false as const;
        if (await invoke<boolean>('chat_v2_has_active_stream', { sessionId: host.sessionId }) !== false) throw error;
        // Stop may reach the host before the continue command itself. The
        // receipt will retry Stop with the same request id, never by session.
        if (stillCurrent() && expectation?.unconfirmedEvents && expectation === host.streamExpectation) {
          expectation.cancelAfterAck = true;
          host.clearStreamExpectation(messageId);
          return;
        }
        // Otherwise the host has finished. Its saved result is authoritative
        // even if the terminal broadcast did not reach this listener.
        if (stillCurrent() && messageId) await recoverDetachedStream(host, messageId);
        else if (stillCurrent() && host.awaitingDetachedTerminal) {
          // Older hosts can only tell us the session is now idle.
          host.awaitingDetachedTerminal = false;
          host.storeApi?.setState({ sessionStatus: 'idle' });
        }
        return false as const;
      }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Stream cancellation timed out')), ABORT_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    const current = sessionManager.getCurrentSessionId?.();
    if (stillCurrent() && (!current || current === host.sessionId)) {
      showGlobalNotification('error', i18n.t('chatV2:error.abortFailed'));
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 执行重试操作（内部方法，供 callback 使用）
 * 🆕 P1 状态同步修复: 返回完整的 RetryMessageResult
 * @returns 重试结果，包含消息 ID 和状态变更信息
 */
export async function executeRetry(
  host: TauriAdapterHost,
  messageId: string,
  modelOverride?: string
): Promise<RetryMessageResult> {
  console.log(LOG_PREFIX, 'Executing retry for message:', messageId, 'model override:', modelOverride);

  const preparation = prepareReplay(host);
  const expectedFollowingIds = preparation.lock?.expectedFollowingIds;
  try {
    const currentParams = host.getCurrentState().chatParams;
    const activeModelId = currentParams.model2OverrideId || currentParams.modelId;
    await preparation.wait(host.ensureModelMetadataReady(activeModelId));
    const options = host.applyOriginalReplaySkillState(
      messageId,
      await preparation.wait(host.buildSendOptions()),
      host.getCurrentState().chatParams.selectedMcpServers,
    );
    const validIds = await preparation.wait(host.getValidChatModelIdSet());
    await preparation.wait(host.applyRuntimeModelSelection(options));
    if (modelOverride) {
      const trimmedOverride = modelOverride.trim();
      if (trimmedOverride && (validIds.size === 0 || validIds.has(trimmedOverride))) {
        options.modelId = trimmedOverride;
        options.model2OverrideId = trimmedOverride;
        await preparation.wait(host.ensureModelMetadataReady(trimmedOverride));
        host.applyRuntimeThinkingCapability(options);
        host.applyRuntimeContextBudget(options);
      }
    }

    // 🔧 2026-01-15: 超时机制已移除
    const retryOptions = {
      ...(options as Record<string, unknown>),
      preserveVariant: true,
    };

    preparation.dispatch();
    host.beginStreamExpectation(messageId);
    resetBridgeState(host.sessionId);
    // 🆕 P1 状态同步修复: 后端返回增强的结果，包含状态变更信息
    const result = await invoke<{
      message_id?: string;
      new_variant_id?: string;
      deleted_variant_ids?: string[];
      deleted_message_ids?: string[];
    }>('chat_v2_retry_message', {
      sessionId: host.sessionId,
      messageId,
      expectedFollowingIds,
      options: retryOptions,
    });

    const returnedMessageId = result.message_id ?? messageId;
    const newVariantId = result.new_variant_id;
    const deletedVariantIds = result.deleted_variant_ids ?? [];

    console.log(LOG_PREFIX, 'Retry initiated:', {
      messageId: returnedMessageId,
      newVariantId,
      deletedVariantIds: deletedVariantIds.length,
    });
    if (returnedMessageId && returnedMessageId !== messageId) {
      host.setStreamExpectationMessageId(returnedMessageId);
    }

    // 🆕 P1 状态同步修复: 返回完整的状态变更信息
    return {
      success: true,
      messageId: returnedMessageId,
      newVariantId,
      deletedMessageIds: result.deleted_message_ids,
      deletedVariantIds: deletedVariantIds.length > 0 ? deletedVariantIds : undefined,
    };
  } catch (error) {
    if (error === preparation.cancelled) return { success: false, cancelled: true };
    host.clearStreamExpectation(messageId);
    const errorMsg = getErrorMessage(error);
    console.error(LOG_PREFIX, 'Retry failed:', errorMsg);
    // 显示错误提示（使用 i18n）
    showGlobalNotification('error', formatUserFacingErrorWithThinkingBudgetHint(
      error,
      'chatV2:messageItem.actions.retryFailed',
      'Retry failed',
    ));
    throw error;
  } finally {
    preparation.release();
    // 无论成功/失败都清理重试阶段暂存的并行模型，避免污染下一次普通发送
    if (host.getCurrentState().messageOperationLock === preparation.lock) host.store.setPendingParallelModelIds(null);
  }
}

export async function retryMessage(host: TauriAdapterHost, messageId: string, modelOverride?: string): Promise<void> {
  console.log(LOG_PREFIX, 'Retrying message (direct call):', messageId, 'model override:', modelOverride);
  console.warn(
    LOG_PREFIX,
    'retryMessage() called directly. Prefer using store.retryMessage() instead.'
  );

  try {
    // 通过 store 的 retryMessage 方法处理
    // 它会自动调用注入的 _retryCallback（即 executeRetry）
    // 并正确更新本地状态和启动超时监控
    await host.store.retryMessage(messageId, modelOverride);

    console.log(LOG_PREFIX, 'Retry completed:', messageId);
  } catch (error) {
    console.error(LOG_PREFIX, 'Retry message failed:', getErrorMessage(error));
    throw error;
  }
}

export async function editAndResend(host: TauriAdapterHost, messageId: string, newContent: string): Promise<void> {
  console.log(LOG_PREFIX, 'Edit and resend (direct call):', messageId);
  console.warn(
    LOG_PREFIX,
    'editAndResend() called directly. Prefer using store.editAndResend() instead.'
  );

  try {
    // 通过 store 的 editAndResend 方法处理
    // 它会自动调用注入的 _editAndResendCallback（即 executeEditAndResend）
    // 并正确更新本地状态和启动超时监控
    await host.store.editAndResend(messageId, newContent);

    console.log(LOG_PREFIX, 'Edit and resend completed:', messageId);
  } catch (error) {
    console.error(LOG_PREFIX, 'Edit and resend failed:', getErrorMessage(error));
    throw error;
  }
}

/**
 * 执行删除操作（内部方法，供 callback 使用）
 */
export async function executeDelete(host: TauriAdapterHost, messageId: string): Promise<void> {
  console.log(LOG_PREFIX, 'Executing delete for message:', messageId);

  try {
    await invoke('chat_v2_delete_message', {
      sessionId: host.sessionId,
      messageId,
    });

    console.log(LOG_PREFIX, 'Message deleted from backend:', messageId);
  } catch (error) {
    console.error(LOG_PREFIX, 'Delete message failed:', getErrorMessage(error));
    throw error;
  }
}

export async function deleteMessage(host: TauriAdapterHost, messageId: string): Promise<void> {
  console.log(LOG_PREFIX, 'Deleting message (direct call):', messageId);
  console.warn(
    LOG_PREFIX,
    'deleteMessage() called directly. Prefer using store.deleteMessage() instead.'
  );

  try {
    // 通过 store 的 deleteMessage 方法处理
    // 它会自动调用注入的 _deleteCallback（即 executeDelete）
    // 并正确更新本地状态
    await host.store.deleteMessage(messageId);

    console.log(LOG_PREFIX, 'Message deleted:', messageId);
  } catch (error) {
    console.error(LOG_PREFIX, 'Delete message failed:', getErrorMessage(error));
    throw error;
  }
}

/**
 * 执行编辑并重发操作（内部方法，供 callback 使用）
 * 🆕 P1-2: 支持传递新的上下文引用
 * 🆕 P1 状态同步修复: 返回完整的 EditMessageResult
 * @returns 编辑结果，包含新消息 ID 和状态变更信息
 */
export async function executeEditAndResend(
  host: TauriAdapterHost,
  messageId: string,
  newContent: string,
  newContextRefs?: ContextRef[]
): Promise<EditMessageResult> {
  console.log(LOG_PREFIX, 'Executing editAndResend for message:', messageId, 'newContextRefs:', newContextRefs?.length ?? 0);

  const initial = host.getCurrentState();
  const generation = host.setupGeneration;
  const signal = initial.getSendSignal?.();
  const question = initial.messageMap?.get(messageId);
  const sourceBlocks = question?.blockIds.map(id => initial.blocks.get(id));
  const preparation = prepareReplay(host);
  const cancel = host.cancelReplayPreparation!;
  const expectedFollowingIds = preparation.lock?.expectedFollowingIds;
  const stillCurrent = () => {
    const live = host.getCurrentState();
    const lock = live.messageOperationLock;
    // Snapshot-only adapters may return a fresh projection on each read.
    // A live store must still own this exact operation, even after a reload.
    const ownsLock = lock === preparation.lock || (!host.storeApi && lock?.operation === 'edit' &&
      lock.messageId === messageId && !!expectedFollowingIds &&
      lock.expectedFollowingIds?.length === expectedFollowingIds.length &&
      lock.expectedFollowingIds.every((id, index) => id === expectedFollowingIds[index]));
    return ownsLock && generation === host.setupGeneration &&
      (!host.isSessionRuntimeOwner || host.isSessionRuntimeOwner()) &&
      (!live.sessionId || live.sessionId === host.sessionId) &&
      (!question || (live.messageMap.get(messageId) === question && live.messageOrder.includes(messageId) &&
        question.blockIds.every((id, index) => live.blocks.get(id) === sourceBlocks?.[index])));
  };
  try {
    if (signal?.aborted || !stillCurrent()) throw preparation.cancelled;
    signal?.addEventListener('abort', cancel, { once: true });
    const currentParams = initial.chatParams;
    const activeModelId = currentParams.model2OverrideId || currentParams.modelId;
    await preparation.wait(host.ensureModelMetadataReady(activeModelId));
    const options = host.applyOriginalReplaySkillState(
      messageId,
      await preparation.wait(host.buildSendOptions()),
      host.getCurrentState().chatParams.selectedMcpServers,
    );
    await preparation.wait(host.applyRuntimeModelSelection(options));

    // 🔧 2026-01-15: 超时机制已移除

    // 🆕 P1-2: 如果有新的上下文引用，构建 SendContextRef[]
    // ★ 根据当前模型的多模态能力决定注入图片还是文本
    // 注意：editAndResend 的新消息由后端创建，pathMap 在后端保存时处理
    let newContextRefsForBackend = undefined;
    let newPathMap: Record<string, string> | undefined;
    if (newContextRefs) {
      if (newContextRefs.length === 0) {
        // 显式清空上下文引用（传 [] 给后端，而不是 undefined）
        newContextRefsForBackend = [];
      } else {
        // 🆕 P1 修复：验证并清理已删除的资源引用
        const validContextRefs = await preparation.wait(validateAndCleanupContextRefs(
          host.storeApi ?? host.store,
          newContextRefs,
          { notifyUser: true, logDetails: true }
        ));
        console.log(LOG_PREFIX, 'Building SendContextRefs for editAndResend:', validContextRefs.length, '(validated from', newContextRefs.length, ')');
        // All resources may have been removed. Keep the replacement explicit:
        // undefined asks the backend to restore the original snapshot instead.
        newContextRefsForBackend = [];
        
        if (validContextRefs.length > 0) {
          const currentModelId = options.modelId;
          const isMultimodal = await preparation.wait(host.shouldResolveContextAsMultimodal(options));
          const { sendRefs, pathMap, binaryStageCandidates } = await preparation.wait(buildSendContextRefsWithPaths(validContextRefs, { isMultimodal }));

          // Token 预估和截断（基于模型预算，防止上下文过长）
          const contextTokenLimit = host.getContextTruncateLimit(options.contextLimit);
          const truncateResult = truncateContextByTokens(sendRefs, contextTokenLimit);

          if (truncateResult.wasTruncated) {
            console.warn(
              LOG_PREFIX,
              'Context truncated for editAndResend:',
              `original=${truncateResult.originalTokens} tokens,`,
              `final=${truncateResult.finalTokens} tokens,`,
              `removed=${truncateResult.removedCount} refs`
            );
            host.notifyContextTruncated(truncateResult.removedCount);
          }

          newContextRefsForBackend = truncateResult.truncatedRefs;
          const stagedPathMap = await preparation.wait(materializeRetainedBinaryContextRefs(
            host.sessionId,
            truncateResult.truncatedRefs,
            binaryStageCandidates,
            pathMap,
          ));
          const keptIds = new Set(truncateResult.truncatedRefs.map((ref) => ref.resourceId));
          const filteredPathMap = filterStagedPathMap(stagedPathMap, keptIds);
          newPathMap = Object.keys(filteredPathMap).length > 0 ? filteredPathMap : undefined;
          if (newPathMap) {
            console.log(LOG_PREFIX, 'PathMap for editAndResend:', Object.keys(newPathMap).length, 'entries');
          }
        }
      }
    }

    // Leave the current event bridge intact when preparing an edited attachment fails.
    const ready = host.getCurrentState();
    if (!stillCurrent() || signal?.aborted || host.cancelReplayPreparation !== cancel ||
        (question && preparation.lock && (ready.sessionStatus !== 'streaming' ||
          ready.currentStreamingMessageId || ready.messageOrder.at(-1) !== messageId))) {
      throw preparation.cancelled;
    }
    signal?.removeEventListener('abort', cancel);
    preparation.release();
    resetBridgeState(host.sessionId);
    const result = await invoke<{
      new_message_id?: string;
      deleted_message_ids?: string[];
      new_variant_id?: string;
    }>('chat_v2_edit_and_resend', {
      sessionId: host.sessionId,
      messageId,
      newContent,
      // 🆕 P1-2: 传递新的上下文引用给后端
      expectedFollowingIds,
      newContextRefs: newContextRefsForBackend,
      newPathMap,
      options,
    });

    if (!stillCurrent()) return { success: false, cancelled: true };
    if (!result?.new_message_id) throw new Error(i18n.t('chatV2:messageItem.actions.editFailed'));
    if (host.getCurrentState().pendingParallelModelIds === initial.pendingParallelModelIds) {
      host.store.setPendingParallelModelIds(null);
    }

    const newMessageId = result.new_message_id;
    const deletedMessageIds = result.deleted_message_ids ?? [];
    const newVariantId = result.new_variant_id;
    // Starting a fresh expectation cancels any pending stream completion.
    // Leave a stream already adopted by the event bridge alone.
    const afterEdit = host.getCurrentState();
    if (newMessageId && afterEdit.sessionStatus === 'streaming' &&
        !afterEdit.currentStreamingMessageId && !afterEdit.messageMap.has(newMessageId)) {
      host.beginStreamExpectation(newMessageId);
    }

    console.log(LOG_PREFIX, 'Edit and resend initiated:', {
      newMessageId,
      deletedMessageIds: deletedMessageIds.length,
      newVariantId,
    });

    // 🆕 P1 状态同步修复: 返回完整的状态变更信息
    return {
      success: true,
      newMessageId: newMessageId ?? undefined,
      deletedMessageIds: deletedMessageIds.length > 0 ? deletedMessageIds : undefined,
      newVariantId,
    };
  } catch (error) {
    if (error === preparation.cancelled || !stillCurrent() || getErrorDetails(error).code === 'CANCELLED') {
      return { success: false, cancelled: true };
    }
    const errorMsg = getErrorMessage(error);
    console.error(LOG_PREFIX, 'Edit and resend failed:', errorMsg);
    const activeSession = sessionManager.getCurrentSessionId?.();
    if (!activeSession || activeSession === host.sessionId) {
      showGlobalNotification('error', formatUserFacingErrorWithThinkingBudgetHint(
        error,
        'chatV2:messageItem.actions.editFailed',
        'Edit and resend failed',
      ));
    }
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
    preparation.release();
  }
}

export async function continueMessage(
  host: TauriAdapterHost,
  messageId: string,
  variantId?: string,
  extraOptions?: { browserHandback?: BrowserHandbackOptionPayload },
): Promise<void> {
  console.log(LOG_PREFIX, 'Continue message:', messageId, 'variant:', variantId);
  const stageKey = `${host.sessionId}:${messageId}`;
  const stagedHandback = stagedHandbackByMessage.get(stageKey);
  if (stagedHandback) {
    stagedHandbackByMessage.delete(stageKey);
  }
  const browserHandback = extraOptions?.browserHandback ?? stagedHandback;
  const storeApi = host.storeApi ?? sessionManager.get(host.sessionId);
  const initial = storeApi?.getState();
  const generation = host.setupGeneration;
  const ownsSession = () => generation === host.setupGeneration
    && (!host.isSessionRuntimeOwner || host.isSessionRuntimeOwner())
    && (!storeApi?.getState().sessionId || storeApi.getState().sessionId === host.sessionId);
  if (!ownsSession()) throw new Error(i18n.t('chatV2:messageItem.actions.continueFailed'));

  // The store action already reserved this turn. Browser handback and direct
  // adapter calls take the same path without clearing a second set of markers.
  const requested = initial?.continuation;
  const pending = requested?.phase === 'requested' && requested.messageId === messageId
    && requested.variantId === variantId && !browserHandback ? requested : undefined;
  const patch = initial && !pending ? beginContinuation(initial, messageId, variantId, browserHandback) : undefined;
  const attempt = pending ?? patch?.continuation;
  const targetId = attempt?.variantId ?? variantId;
  if (attempt) storeApi?.setState({ ...patch, continuation: { ...attempt, phase: 'preparing' } });
  const ownsAttempt = () => {
    const latest = storeApi?.getState();
    return !latest?.sessionId || (latest.sessionId === host.sessionId
      && latest.continuation?.original === attempt?.original && latest.currentStreamingMessageId === messageId);
  };
  const canPrepare = () => {
    if (!ownsAttempt()) return false;
    if (ownsSession()) return true;
    // This adapter was detached before dispatch. Release only its own
    // reservation, even when a new adapter now owns the same store.
    if (attempt && storeApi) storeApi.setState(rejectContinuation(storeApi.getState(), attempt, 'cancelled'));
    return false;
  };

  try {
    const currentParams = host.getCurrentState().chatParams;
    const activeModelId = currentParams.model2OverrideId || currentParams.modelId;
    await host.ensureModelMetadataReady(activeModelId);
    if (!canPrepare()) return;
    const sendOptions = await host.buildSendOptions();
    if (!canPrepare()) return;
    const options = host.applyOriginalReplaySkillState(
      messageId,
      sendOptions,
      host.getCurrentState().chatParams.selectedMcpServers,
      targetId,
    );
    await host.applyRuntimeModelSelection(options);

    if (!canPrepare()) return;
    const latest = storeApi?.getState().messageMap.get(messageId);
    if (attempt?.original.message && (!latest || (targetId && !latest.variants?.some(v => v.id === targetId)))) {
      throw new Error(i18n.t('chatV2:store.messageNotFound'));
    }
    host.beginStreamExpectation(messageId);
    resetBridgeState(host.sessionId);
    const streamRequestId = crypto.randomUUID();
    const early: Array<() => void> = [];
    const expectation = host.streamExpectation;
    if (expectation && attempt) expectation.unconfirmedEvents = early;
    if (attempt) storeApi?.setState({ continuation: { ...attempt, streamRequestId, phase: 'sent' } });
    else host.store.setCurrentStreamingMessage(messageId);
    const resultMessageId = await invoke<string>('chat_v2_continue_message', {
      sessionId: host.sessionId,
      messageId,
      streamRequestId,
      variantId: targetId,
      options: browserHandback ? { ...options, browserHandback } : options,
    });

    // The in-place command only returns the original assistant id. An unrelated
    // reply must never rebind a stream or copy source metadata to another row.
    if (resultMessageId && resultMessageId !== messageId) {
      throw new Error(i18n.t('chatV2:messageItem.actions.continueFailed'));
    }
    if (expectation?.cancelAfterAck) {
      await invoke('chat_v2_cancel_stream', { sessionId: host.sessionId, messageId, streamRequestId });
      return;
    }
    if (host.streamExpectation?.unconfirmedEvents === early) {
      delete host.streamExpectation.unconfirmedEvents;
      if (ownsSession() && ownsAttempt()) for (const replay of early) replay();
    }
    // The IPC receipt can be the only evidence of admission if the listener
    // is detached before stream_start. Do not settle a still-pending dispatch.
    const sent = storeApi?.getState().continuation;
    if (sent?.phase === 'sent' && sent.streamRequestId === streamRequestId) {
      storeApi?.setState({ continuation: { ...sent, acknowledged: true } });
    }
  } catch (error) {
    const latest = storeApi?.getState();
    if (!ownsAttempt() || latest?.continuation?.phase === 'started') throw error;
    if (!ownsSession()) {
      if (attempt && latest) storeApi?.setState(rejectContinuation(latest, attempt, 'error'));
      throw error;
    }
    host.clearStreamExpectation(messageId);
    if (latest && attempt) storeApi?.setState(rejectContinuation(latest, attempt, 'error'));
    if (!latest?.sessionId) {
      host.store.completeStream('error', normalizeStreamTerminalError(error));
      host.store.setCurrentStreamingMessage(null);
    }
    console.error(LOG_PREFIX, 'Continue message failed:', getErrorMessage(error));
    reportAdapterError({
      code: 'stream_error',
      level: 'user',
      sessionId: host.sessionId,
      message: formatUserFacingErrorWithThinkingBudgetHint(
        error,
        'chatV2:messageItem.actions.continueFailed',
        'Continue failed',
      ),
      title: i18n.t('chatV2:messageItem.actions.continueFailed'),
      cause: error,
      retryable: true,
      notify: false,
      storeApi: host.getErrorStoreApi?.(),
    });
    throw error;
  }
}
