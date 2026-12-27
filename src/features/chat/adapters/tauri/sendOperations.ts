/**
 * Chat V2 - TauriAdapter 拆分模块 —— 发送链路：sendMessage / executeSendMessage / executeWakeSession
 *
 * 自 TauriAdapter.ts 拆出（行为不变）；函数首参 host 为适配器实例，
 * 由 ChatV2TauriAdapter 同名方法委托调用。
 */

import { invoke } from '@tauri-apps/api/core';
import i18n from 'i18next';
import { shallow } from 'zustand/shallow';
import { keepsTurnsWithoutChatModel, triggerOpenSettingsModels } from '../../readiness/readinessGate';
import { MissingChatModelError } from './modelSelection';
import { formatUserFacingErrorWithThinkingBudgetHint, getErrorMessage } from '@/utils/errorUtils';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { buildPinnedArtifactContextHint } from '@/components/previews/pinnedArtifactContextBridge';
import type { AttachmentMeta, ChatParams, ChatStore, DeliverOutcome } from '../../core/types';
import { RetiredDraftError } from '../../core/types/queue';
import { PausedPreparationError, watchSendPreparation } from '../../core/store/queueActions';
import { resetBridgeState } from '../../core/middleware/eventBridge';
import { logMultiVariant } from '@/shared/debug/channels/multiVariant';
import type { SendMessageRequest, SendOptions } from '../types';
import {
  buildSendContextRefsWithPaths,
  getPendingContextRefs,
  validateContextRefs,
  logSendContextRefsSummary,
  collectContextTypeHints,
  truncateContextByTokens,
} from '../contextHelper';
import type { ContextRef } from '../../context/types';
import { logAttachment } from '../../debug/chatV2Logger';
import {
  filterStagedPathMap,
  materializeRetainedBinaryContextRefs,
} from '../attachmentMaterialization';
import { SKILL_INSTRUCTION_TYPE_ID } from '../../skills/types';
// 🆕 工作区状态（用于传递 workspaceId 到后端）
import { resolveWorkspaceIdForSession } from '../../workspace/workspaceStore';
import { buildAttachmentRequestAudit } from '../../debug/attachmentRequestAudit';
import { LOG_PREFIX, adapterConsole as console } from './diagnostics';
import { isActiveStreamConflict, normalizeStreamTerminalError } from './errors';
import type { TauriAdapterHost } from './adapterHost';

/**
 * 生成消息 ID（格式：msg_{uuid}）
 */
export function generateMessageId(host: TauriAdapterHost): string {
  return `msg_${crypto.randomUUID()}`;
}

function modelChanged(submitted: ChatParams, current: ChatParams): boolean {
  return submitted.modelId !== current.modelId || submitted.model2OverrideId !== current.model2OverrideId
    || submitted.modelIdPinnedByUser !== current.modelIdPinnedByUser;
}

async function selectModelForSend(
  host: TauriAdapterHost,
  options: SendOptions,
  submitted: ChatStore,
  ownsSession: () => boolean,
) {
  // The shared selector reads the pin from store, the budget from getCurrentState
  // and writes back the display name after IPC. Scope both reads to this submission
  // without mutating the live adapter or changing another concurrent send.
  const modelHost: TauriAdapterHost = Object.create(host);
  modelHost.getCurrentState = () => submitted;
  modelHost.store = {
    ...submitted,
    setChatParams: patch => {
      if (ownsSession() && !modelChanged(submitted.chatParams, host.getCurrentState().chatParams)) {
        host.store.setChatParams(patch);
      }
    },
  };
  try {
    return await modelHost.applyRuntimeModelSelection(options);
  } catch (error) {
    if (!(error instanceof MissingChatModelError) || !keepsTurnsWithoutChatModel()) throw error;
    // The Node Host will select a model or save a failed reply beside the question.
    options.modelId = undefined;
    options.model2OverrideId = undefined;
    return null;
  }
}

function showModelSetupAction(): void {
  showGlobalNotification('warning', i18n.t('chatV2:readiness.retry_after_setup'), undefined, {
    action: { label: i18n.t('chatV2:modelPicker.goToSettings'), onClick: triggerOpenSettingsModels },
  });
}

export async function sendMessage(host: TauriAdapterHost, content: string, attachments?: AttachmentMeta[]): Promise<void> {
  console.warn(
    LOG_PREFIX,
    'sendMessage() called directly. Prefer using store.sendMessage() instead.'
  );
  return sendTurn(host, content, attachments);
}

/**
 * 执行系统唤醒（内部方法，供 callback 使用）。
 *
 * 唤醒内容仍进入 Pipeline 的 user content，但后端强制跳过用户消息持久化；
 * 本地 store 已仅创建 assistant 占位，以避免出现伪用户气泡。
 */
export async function executeWakeSession(
  host: TauriAdapterHost,
  content: string,
  assistantMessageId: string,
): Promise<void> {
  console.log(LOG_PREFIX, 'Executing wake session:', {
    content: content.substring(0, 50),
    assistantMessageId,
  });

  try {
    host.beginStreamExpectation(assistantMessageId);
    resetBridgeState(host.sessionId);

    const state = host.getCurrentState();
    const activeModelId = state.chatParams.model2OverrideId || state.chatParams.modelId;
    await host.ensureModelMetadataReady(activeModelId);
    const options = await host.buildSendOptions({ state, pendingContextRefs: [] });
    await host.applyRuntimeModelSelection(options);

    const returnedAssistantMessageId = await invoke<string>('chat_v2_wake_session', {
      sessionId: host.sessionId,
      content,
      assistantMessageId,
      options,
    });
    if (returnedAssistantMessageId && returnedAssistantMessageId !== assistantMessageId) {
      host.setStreamExpectationMessageId(returnedAssistantMessageId);
      host.store.setCurrentStreamingMessage(returnedAssistantMessageId);
    }
  } catch (error) {
    host.clearStreamExpectation(assistantMessageId);
    const errorMsg = getErrorMessage(error);
    if (isActiveStreamConflict(errorMsg)) {
      console.warn(LOG_PREFIX, 'Wake deferred because the backend stream is still active');
      throw error;
    }
    console.error(LOG_PREFIX, 'Execute wake session failed:', errorMsg);
    host.store.updateMessageMeta(assistantMessageId, { terminalError: errorMsg });
    host.store.completeStream('error', normalizeStreamTerminalError(error));
    showGlobalNotification('error', formatUserFacingErrorWithThinkingBudgetHint(
      error,
      'chatV2:error.sendFailed',
      'Wake failed',
    ));
    throw error;
  }
}

/**
 * Super 会话收件箱投递（内部方法，供 store.deliverSuperInbox 的 callback 使用）。
 *
 * 用与普通发送同一套 buildSendOptions 组装 options，调用 chat_v2_super_deliver_inbox。
 * 后端把收件箱 drain 成一条持久化 user 消息并开启流式回合；非 started 结果不是错误，
 * 只需撤销流期望，由 store 撤掉 assistant 占位。
 */
export async function executeDeliverInbox(
  host: TauriAdapterHost,
  userMessageId: string,
  assistantMessageId: string,
  force: boolean,
): Promise<DeliverOutcome> {
  console.log(LOG_PREFIX, 'Executing super inbox delivery:', {
    userMessageId,
    assistantMessageId,
    force,
  });

  host.beginStreamExpectation(assistantMessageId);
  let outcome: DeliverOutcome;
  try {
    resetBridgeState(host.sessionId);

    const state = host.getCurrentState();
    const activeModelId = state.chatParams.model2OverrideId || state.chatParams.modelId;
    await host.ensureModelMetadataReady(activeModelId);
    const options = await host.buildSendOptions({ state, pendingContextRefs: [] });
    await host.applyRuntimeModelSelection(options);

    outcome = await invoke<DeliverOutcome>('chat_v2_super_deliver_inbox', {
      request: {
        sessionId: host.sessionId,
        userMessageId,
        assistantMessageId,
        options,
        force,
      },
    });
  } catch (error) {
    host.clearStreamExpectation(assistantMessageId);
    const errorMsg = getErrorMessage(error);
    if (isActiveStreamConflict(errorMsg)) {
      console.warn(LOG_PREFIX, 'Super inbox delivery deferred because the backend stream is still active');
      return { status: 'busy' };
    }
    console.error(LOG_PREFIX, 'Execute super inbox delivery failed:', errorMsg);
    throw error;
  }

  if (outcome.status !== 'started') {
    host.clearStreamExpectation(assistantMessageId);
    return outcome;
  }
  if (outcome.assistantMessageId && outcome.assistantMessageId !== assistantMessageId) {
    host.setStreamExpectationMessageId(outcome.assistantMessageId);
    host.store.setCurrentStreamingMessage(outcome.assistantMessageId);
  }
  return outcome;
}

/**
 * 执行发送消息（内部方法，供 callback 使用）
 *
 * 与 sendMessage 的区别：使用调用方传入的消息 ID，而不是自己生成。
 * 这确保了 Store.sendMessage() 生成的 ID 与后端使用的 ID 一致。
 */
export async function executeSendMessage(
  host: TauriAdapterHost,
  content: string,
  attachments: AttachmentMeta[] | undefined,
  userMessageId: string,
  assistantMessageId: string,
  queuedRefs?: ContextRef[]
): Promise<void> {
  return sendTurn(host, content, attachments, { userMessageId, assistantMessageId, queuedRefs });
}

/** Store submissions and direct calls share the same preparation and commit boundary. */
async function sendTurn(
  host: TauriAdapterHost,
  content: string,
  attachments: AttachmentMeta[] | undefined,
  submitted?: { userMessageId: string; assistantMessageId: string; queuedRefs?: ContextRef[] },
): Promise<void> {
  const { sessionId, setupGeneration } = host;
  const userMessageId = submitted?.userMessageId ?? host.generateMessageId();
  const assistantMessageId = submitted?.assistantMessageId ?? host.generateMessageId();
  const queuedRefs = submitted?.queuedRefs;
  // Reopening can reuse both the store and the adapter. An old submission
  // must still stop if close already returned its preparation to the user.
  const preparation = watchSendPreparation(host.storeApi, host.getCurrentState());
  const { signal: sendSignal, wasStopped } = preparation;
  // A background session is still live. Only a detached or replaced adapter loses its send.
  const ownsSession = () => {
    const currentId = host.getCurrentState().sessionId;
    return host.setupGeneration === setupGeneration && host.sessionId === sessionId
      && (!setupGeneration || host.isSetup || host.unlisteners.length > 0)
      && (!currentId || currentId === sessionId) && host.isSessionRuntimeOwner?.() !== false;
  };
  const checkSession = () => {
    if (!ownsSession() || !preparation.isCurrent()) {
      throw new Error(i18n.t('chatV2:inputBar.sendGuard.notReady'));
    }
  };
  const checkDispatch = () => {
    const state = host.getCurrentState();
    // A synchronous store subscriber can close the session or stop the turn
    // while sendMessageWithIds is yielding. No backend terminal will follow.
    const current = state.currentStreamingMessageId;
    const superseded = current !== assistantMessageId
      && (current || (host.storeApi && state.messageMap.has(assistantMessageId)));
    if (!ownsSession() || sendSignal?.aborted || superseded || state.sessionStatus === 'aborting' || wasStopped()) {
      if (current === assistantMessageId && !wasStopped()) host.store.completeStream('cancelled');
      throw new DOMException(i18n.t('chatV2:inputBar.streamStopped'), 'AbortError');
    }
    if (!preparation.isCurrent()) {
      if (current === assistantMessageId) host.store.completeStream('cancelled');
      throw new PausedPreparationError(i18n.t('chatV2:inputBar.sendGuard.notReady'));
    }
  };

  let localTurnCommitted = false;
  try {
    checkSession();
    const sendStateSnapshot = host.getCurrentState();
    let pendingContextRefs = queuedRefs ?? getPendingContextRefs(host.storeApi ?? host.store);
    const backendStreamActive = await invoke<boolean>('chat_v2_has_active_stream', { sessionId });
    checkSession();
    if (backendStreamActive) {
      throw new Error('Session has an active stream. Please wait for completion or cancel first.');
    }

    logAttachment('adapter', 'get_pending_context_refs', {
      count: pendingContextRefs.length,
      refs: pendingContextRefs.map(r => ({ resourceId: r.resourceId, typeId: r.typeId, hash: r.hash })),
    });

    // Validation must not remove draft refs before staging succeeds. The store
    // consumes submitted one-shot refs on commit, including the skipped ones.
    let invalidRefs: ContextRef[] = [];
    if (pendingContextRefs.length > 0) {
      const result = await validateContextRefs(pendingContextRefs, { notifyUser: false });
      checkSession();
      pendingContextRefs = result.validRefs;
      invalidRefs = result.invalidRefs;
    }

    // 1. 构建发送选项（包含 parallelModelIds），并先同步当前会话模型
    // 这样 sendMessageWithIds 创建的助手占位消息会立即显示本轮实际模型。
    const activeModelId = sendStateSnapshot.chatParams.model2OverrideId || sendStateSnapshot.chatParams.modelId;
    await host.ensureModelMetadataReady(activeModelId);
    checkSession();
    const options = await host.buildSendOptions({
      state: sendStateSnapshot,
      pendingContextRefs,
    });
    checkSession();
    const selection = await selectModelForSend(host, options, sendStateSnapshot, ownsSession);
    checkSession();

    // 🔧 调试打点：发送消息时的状态
    if (options.parallelModelIds && options.parallelModelIds.length >= 2) {
      logMultiVariant('adapter', 'executeSendMessage', {
        userMessageId,
        assistantMessageId,
        parallelModelIds: options.parallelModelIds,
        isMultiVariant: true,
      }, 'success');
    }

    // 注意：不在这里清空 pendingParallelModelIds，等待发送成功后再清空
    // 这样如果发送失败，用户可以重试而不会丢失多变体配置

    // ========== 🆕 统一上下文注入 ==========
    // 附件已通过 pendingContextRefs 处理，不再使用旧的 attachments 字段

    // 3. 构建 SendContextRef[]（按优先级排序，获取资源内容，调用 formatToBlocks）
    // ★ 根据当前模型的多模态能力决定注入图片还是文本
    // ★ 文档28 Prompt10：使用 buildSendContextRefsWithPaths 获取 pathMap
    let userContextRefs: SendMessageRequest['userContextRefs'];
    let contextPathMap: Record<string, string> | undefined;
    let isMultimodalModel = false;
    // 🔧 2026-02-22: 过滤掉 skill_instruction 类型 refs
    // 技能内容改由后端 auto-load_skills 工具结果投递（role: tool），不再注入 user message
    const refsForUserMessage = pendingContextRefs.filter(
      (ref) => ref.typeId !== SKILL_INSTRUCTION_TYPE_ID
    );
    if (refsForUserMessage.length > 0) {
      console.log(LOG_PREFIX, 'Building SendContextRefs for', refsForUserMessage.length, 'refs (filtered', pendingContextRefs.length - refsForUserMessage.length, 'skill_instruction refs)');
      const currentModelId = options.modelId;
      const isMultimodal = await host.shouldResolveContextAsMultimodal(options);
      checkSession();
      isMultimodalModel = isMultimodal;
      console.debug('[TauriAdapter] send: model =', currentModelId, 'isMultimodal =', isMultimodal);
      const { sendRefs, pathMap, binaryStageCandidates } = await buildSendContextRefsWithPaths(refsForUserMessage, { isMultimodal });

      checkSession();
      // 3.1 Token 预估和截断（基于模型预算，防止上下文过长）
      const contextTokenLimit = host.getContextTruncateLimit(options.contextLimit);
      const truncateResult = truncateContextByTokens(sendRefs, contextTokenLimit);

      if (truncateResult.wasTruncated) {
        if (!content.trim() && !truncateResult.truncatedRefs.length) {
          throw new Error(i18n.t('chatV2:chat.context_truncated', { count: truncateResult.removedCount }));
        }
        // 发生截断，记录警告日志
        console.warn(
          LOG_PREFIX,
          'Context truncated:',
          `original=${truncateResult.originalTokens} tokens,`,
          `final=${truncateResult.finalTokens} tokens,`,
          `removed=${truncateResult.removedCount} refs,`,
          `kept=${truncateResult.truncatedRefs.length} refs`
        );

        host.notifyContextTruncated(truncateResult.removedCount);
      } else {
        // 未截断，记录 debug 日志
        console.log(
          LOG_PREFIX,
          'Context within token limit:',
          `${truncateResult.finalTokens} / ${contextTokenLimit} tokens,`,
          `${sendRefs.length} refs`
        );
      }

      userContextRefs = truncateResult.truncatedRefs;
      const stagedPathMap = await materializeRetainedBinaryContextRefs(
        sessionId, userContextRefs, binaryStageCandidates, pathMap,
      );
      logSendContextRefsSummary(userContextRefs);
      const retainedPaths = filterStagedPathMap(
        stagedPathMap, new Set(userContextRefs.map(ref => ref.resourceId)),
      );
      if (Object.keys(retainedPaths).length) contextPathMap = retainedPaths;
      const hints = collectContextTypeHints(userContextRefs);
      if (hints.length) options.contextTypeHints = hints;
    }

    // Mirror the host's admission rule before consuming an attachment-only draft.
    if (!content.trim() && !userContextRefs?.length) {
      throw new Error(invalidRefs.length
        ? i18n.t('chatV2:input.attachmentSourceUnavailable')
        : i18n.t('chatV2:messageItem.actions.emptyContent'));
    }

    // 🔧 P1 修复：仅当本会话确实属于当前工作区时才附加 workspaceId，避免跨会话串台
    const attachedWorkspaceId = resolveWorkspaceIdForSession(sessionId);

    const pinnedArtifactHint = buildPinnedArtifactContextHint(sessionId);
    if (pinnedArtifactHint) {
      options.contextTypeHints = [
        ...(options.contextTypeHints ?? []),
        pinnedArtifactHint,
      ];
    }

    // 5. 调用后端
    const request: SendMessageRequest = {
      sessionId,
      content,
      // 🆕 附件已通过 userContextRefs 传递，不再使用 attachments 字段
      options,
      userMessageId,
      assistantMessageId,
      userContextRefs, // 🆕 统一上下文注入（包含附件）
      pathMap: contextPathMap, // ★ 文档28 Prompt10：传递路径映射给后端保存
      workspaceId: attachedWorkspaceId, // 🆕 工作区 ID（多 Agent 协作，仅限工作区成员会话）
    };

    const requestAudit = buildAttachmentRequestAudit(request, {
      source: 'frontend',
      modelId: options.modelId,
      isMultimodalModel,
    });
    logAttachment('adapter', 'send_request_audit_frontend', requestAudit as unknown as Record<string, unknown>, requestAudit.expectation.expectationMet ? 'success' : 'warning');

    // Commit the exact retained refs, including an empty result. The store projects
    // them to metadata and consumes only the original draft, never its replacement.
    checkSession();
    if (host.getCurrentState().canSend?.() === false) {
      throw new Error(i18n.t('chatV2:inputBar.sendGuard.notReady'));
    }
    const files = attachments ?? sendStateSnapshot.attachments;
    const retainedFiles = files?.filter(file => !file.resourceId
      || userContextRefs?.some(ref => ref.resourceId === file.resourceId));
    const skippedFiles = retainedFiles?.length !== files?.length;
    // The store identifies an in-flight composer/queue submission by the
    // attachment array itself. Keep that identity until its recovery copy clears.
    await host.store.sendMessageWithIds(
      content, skippedFiles && !queuedRefs ? retainedFiles : attachments, userMessageId, assistantMessageId,
      userContextRefs ?? [], queuedRefs ? undefined : sendStateSnapshot,
    );
    localTurnCommitted = true;
    checkDispatch();
    if (skippedFiles && queuedRefs && host.storeApi) {
      const { messageMap } = host.storeApi.getState();
      const user = messageMap.get(userMessageId);
      // Otherwise an omitted inline image resurfaces as a legacy preview.
      if (user?.attachments === attachments) {
        host.storeApi.setState({
          messageMap: new Map(messageMap).set(userMessageId, { ...user, attachments: retainedFiles }),
        });
      }
    }
    // sendMessageWithIds reads the live composer for the assistant placeholder.
    // Later model, sampling or budget changes belong to the next turn only.
    const assistant = host.getCurrentState().messageMap.get(assistantMessageId);
    if (selection && assistant) {
      const modelDisplayName = selection.modelDisplayName || selection.effectiveModelId;
      const chatParams = { ...sendStateSnapshot.chatParams, modelDisplayName };
      if (!shallow(chatParams, assistant._meta?.chatParams)) {
        host.store.updateMessageMeta(assistantMessageId, { modelId: modelDisplayName, modelDisplayName, chatParams });
      }
    }
    if (invalidRefs.length) {
      // Composer and queued turns both borrow the session's sticky objects.
      // A later selection can reuse the same resource ID.
      for (const ref of invalidRefs) {
        if (ref.isSticky && host.getCurrentState().pendingContextRefs.includes(ref)) {
          host.store.removeContextRef(ref.resourceId);
        }
      }
      showGlobalNotification('warning', i18n.t('chatV2:chat.context_invalid_removed', { count: invalidRefs.length }));
    }
    if (contextPathMap) host.store.updateMessagePathMap(userMessageId, contextPathMap);
    checkDispatch();
    preparation.handOff();
    resetBridgeState(sessionId);
    host.beginStreamExpectation(assistantMessageId);

    const previousGeneration = host.lastStreamGenerationByMessageId?.get(assistantMessageId);
    const returnedAssistantMessageId = await invoke<string>('chat_v2_send_message', { request })
      .catch((error: unknown) => {
        // A stream_start for this exact turn confirms admission even if the
        // IPC reply is lost. The stream may already have finished and settled.
        const accepted = host.lastStreamGenerationByMessageId?.get(assistantMessageId);
        if (accepted === undefined || accepted === previousGeneration || !ownsSession()) throw error;
        return assistantMessageId;
      });
    if (!ownsSession() || wasStopped()) return;
    if (selection === null) showModelSetupAction();

    if (host.getCurrentState().pendingParallelModelIds === sendStateSnapshot.pendingParallelModelIds) {
      host.store.setPendingParallelModelIds(null);
    }

    // 🆕 开发者调试：保存完整请求体到助手消息的元数据
    // ★ 2026-02-14: 如果后端已推送真实 LLM 请求体（_source='backend_llm'），则不覆盖
    const existingMeta = host.getCurrentState().messageMap.get(assistantMessageId)?._meta;
    const existingRaw = existingMeta?.rawRequest as { _source?: string } | undefined;
    if (submitted && existingRaw?._source !== 'backend_llm') {
      host.store.updateMessageMeta(assistantMessageId, { rawRequest: request });
    }

    console.log(LOG_PREFIX, 'Message sent, assistant ID:', returnedAssistantMessageId);

    // 6. 验证 ID 一致性
    if (returnedAssistantMessageId && returnedAssistantMessageId !== assistantMessageId
      && host.getCurrentState().currentStreamingMessageId === assistantMessageId) {
      console.warn(LOG_PREFIX, 'Backend returned different ID:', returnedAssistantMessageId);
      host.setStreamExpectationMessageId(returnedAssistantMessageId);
      host.store.setCurrentStreamingMessage(returnedAssistantMessageId);
    }
  } catch (error) {
    const paused = !preparation.isCurrent();
    preparation.handOff();
    if (!localTurnCommitted && sendSignal?.aborted) {
      if (queuedRefs) throw new RetiredDraftError(i18n.t('chatV2:inputBar.streamStopped'));
      throw new DOMException(i18n.t('chatV2:inputBar.streamStopped'), 'AbortError');
    }
    if (!ownsSession() || (localTurnCommitted && wasStopped())) throw error;
    if (!localTurnCommitted && paused) {
      throw new PausedPreparationError(i18n.t('chatV2:inputBar.sendGuard.notReady'));
    }
    if (error instanceof DOMException && error.name === 'AbortError'
      && host.getCurrentState().currentStreamingMessageId !== assistantMessageId) throw error;
    const errorMsg = getErrorMessage(error);
    const conflict = isActiveStreamConflict(errorMsg);
    const reason = conflict ? i18n.t('chatV2:inputBar.sendGuard.streaming')
      : errorMsg.startsWith('AgentKillSwitch tripped:') ? i18n.t('chatV2:error.killSwitchBlocked')
        : undefined;
    console.error(LOG_PREFIX, 'Execute sendMessage failed:', errorMsg);
    const current = host.getCurrentState();
    if (localTurnCommitted) {
      // A rejected admission owns no backend stream to cancel. A stream_start
      // received before a lost acknowledgement still owns its terminal event.
      if (host.streamExpectation?.messageId === assistantMessageId
        && host.streamExpectation.streamGeneration != null) throw error;
      host.clearStreamExpectation(assistantMessageId);
      if (current.currentStreamingMessageId === assistantMessageId) {
        host.store.updateMessageMeta(assistantMessageId, { terminalError: reason ?? errorMsg });
        host.store.completeStream('error', reason ?? errorMsg);
      }
    } else if (!submitted && !conflict && current.sessionStatus === 'idle' && current.currentStreamingMessageId === null) {
      // Preserve direct-call cleanup without interrupting a different streaming turn.
      try { await host.store.abortStream(); } catch { /* Keep the original send error. */ }
    }
    showGlobalNotification('error', reason ?? formatUserFacingErrorWithThinkingBudgetHint(
      error,
      'chatV2:error.sendFailed',
      'Send failed',
    ));
    throw error;
  }
}
