/**
 * Chat V2 - InputBar Hook
 *
 * 从 V2 Store 订阅状态并封装 Actions。
 * 遵循 SSOT 原则：UI 只订阅 Store，不直接修改状态。
 */

import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { useStore, type StoreApi } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { bindComposerThread, resolveComposerRoute, selectComposerThread } from './resolveComposerRoute';
import type { ChatStore } from '../../core/types/store';
import { COMPOSER_PANEL_KEYS, type AttachmentMeta, type PanelStates, type PdfProcessingStatus } from '../../core/types/common';
import { QUEUE_HARD_CAP, RetiredDraftError } from '../../core/types/queue';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import type { SelectedPdfPagesContextSnapshot } from './usePdfPageRefs';
import { getErrorMessage } from '@/utils/errorUtils';
import { resolveDistinctModelDisplayLabel } from '@/utils/modelDisplayLabel';
import { getCachedModels } from '../../hooks/useAvailableModels';
import { useSystemStatusStore } from '@/stores/systemStatusStore';
import i18n from 'i18next';
import type { ModelInfo } from '../../utils/parseModelMentions';
import { isMultiModelSelectEnabled } from '@/config/featureFlags';
import { getLivePdfProcessingStatus } from './libraryAttachmentProcessing';
import {
  getMissingInjectModesForAttachment,
  getMediaTypeForAttachment,
  hasAnySelectedInjectModeReady,
  isCompletedProcessingStage,
  resolveExplicitInjectModes,
} from './injectModeUtils';
import { keepsTurnsWithoutChatModel, resolveChatReadiness, triggerOpenSettingsModels } from '../../readiness/readinessGate';
import { clearComposerDraft } from '@/shared/chat/composerDraftStorage';
import { generateId } from '../../core/store/createChatStore';
import { consumeSubmittedContext } from '../../core/store/attachmentBlobUtils';
import { watchSendPreparation } from '../../core/store/queueActions';
import { resetBridgeState } from '../../core/middleware/eventBridge';
import {
  agentMeshHost,
  isAgentMeshHostConnected,
  matchesThreadReply,
  normalizeAgentHandle,
  resolveAgentDisplayName,
  selectSelectedCliEffortForSession,
  selectSelectedCliForSession,
  selectSelectedCliModelForSession,
  useAgentMeshStore,
  type DetectedMeshAgent,
  type MeshThreadState,
} from '@/features/agent-mesh';
import { agentMentionLabel, type AgentMentionItem } from './useModelMentionAutocomplete';

// Editing and restoring identical text must not revive a pending click. Only
// watch the draft until it is handed off, then keep the ordinary send lock.
export function watchSubmission(store: StoreApi<ChatStore>) {
  const draft = store.getState();
  return watchSendPreparation(store, draft, current =>
    current.inputValue === draft.inputValue && current.attachments === draft.attachments &&
    current.pendingContextRefs === draft.pendingContextRefs);
}

async function ensureChatReady(isCurrent?: () => boolean) {
  const readiness = await resolveChatReadiness();
  if (isCurrent && !isCurrent()) return false;
  if (!readiness.ok && !keepsTurnsWithoutChatModel()) {
    const shouldOpenModels = readiness.cta === 'OPEN_SETTINGS_MODELS';
    showGlobalNotification(
      'warning',
      readiness.message || i18n.t('chatV2:readiness.not_ready'),
      undefined,
      shouldOpenModels
        ? {
            action: {
              label: i18n.t('chatV2:modelPicker.goToSettings'),
              onClick: triggerOpenSettingsModels,
            },
          }
        : undefined,
    );
    if (shouldOpenModels) triggerOpenSettingsModels();
    return false;
  }

  // 自动分配模型的提示通知
  if (readiness.code === 'MODEL2_AUTO_ASSIGNED' && readiness.message) {
    showGlobalNotification('info', readiness.message);
  }
  return true;
}

let sessionDraftLruClearer: ((sessionId: string) => void) | null = null;

/**
 * Registers the UI-layer LRU draft clearer without coupling this hook module
 * to InputBarUI's full component tree.
 */
export function registerSessionDraftLruClearer(
  clearer: ((sessionId: string) => void) | null,
): void {
  sessionDraftLruClearer = clearer;
}
// ============================================================================
// InputBar 选项
// ============================================================================

export interface UseInputBarV2Options {
  /** 可用模型列表（用于 @模型 解析，多变体支持） */
  availableModels?: ModelInfo[];
  /** 获取已选中的模型（chips）- 发送前调用 */
  getSelectedModels?: () => ModelInfo[];
  /** 清空已选中的模型 - 发送成功后调用 */
  clearSelectedModels?: () => void;
  /** 获取已选中的智能体（@agent chips）- 发送前调用 */
  getSelectedAgents?: () => AgentMentionItem[];
  /** 清空已选中的智能体 - 发送成功后调用 */
  clearSelectedAgents?: () => void;
  /** 获取当前会话绑定的本地编程 CLI 引擎（T3-Code 模式） */
  getSelectedSessionCli?: () => DetectedMeshAgent | null;
  /** ★ 构建 PDF 页码引用标签字符串（如 [PDF@sourceId:1][PDF@sourceId:3]） */
  buildPdfRefTags?: () => string;
  /** ★ 获取「选择此页」抽取的页面正文快照（发送时自动注入 <selection> 上下文） */
  getSelectedPagesContext?: (external?: boolean) => SelectedPdfPagesContextSnapshot | null;
  /** ★ 清除 PDF 页码选择（发送成功后调用） */
  clearPdfPageRefs?: () => void;
  /** 发送提交时同步清理会话级 LRU 草稿 */
  onClearDraft?: (sessionId: string | null | undefined) => void;
  /** 队列是否启用（来自设置开关）。默认 false（关闭则保持原冻结行为）。 */
  queueEnabled?: boolean;
}

/**
 * useInputBarV2 - V2 输入栏 Hook
 *
 * 细粒度订阅 Store 状态，封装 Actions。
 *
 * @param store - V2 Store 引用
 * @param options - 可选配置（教材页面注入等）
 * @returns 状态和 Actions
 */
export function useInputBarV2(
  store: StoreApi<ChatStore>,
  options?: UseInputBarV2Options
) {
  // 使用 ref 保持回调的最新引用，避免闭包陈旧问题
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const compositionRef = useRef<{ submitted?: string } | null>(null);
  const activeStore = useRef(store);
  activeStore.current = store;
  // 发送重入保护：sendMessage 在真正落库/入队前有多个 await（readiness、模型能力查询），
  // 期间快速连按 Enter / 连点发送会并发进入，队列模式下会把同一内容重复入队
  // 切换会话会复用输入栏。上一会话的在途请求不能阻止新会话发送，也不能替它解锁。
  const pendingSends = useRef(new Map<StoreApi<ChatStore>, ReturnType<typeof watchSubmission>>());
  // 🔧 订阅合并：使用单个聚合选择器 + shallow 比较
  const {
    sessionId,
    inputValue,
    attachments,
    panelStates,
    sessionStatus,
    queueLength,
    permissionPresetSyncing,
    resumeHead,
  } = useStore(
    store,
    useShallow((s) => ({
      sessionId: s.sessionId,
      inputValue: s.inputValue,
      attachments: s.attachments,
      panelStates: s.panelStates,
      sessionStatus: s.sessionStatus,
      queueLength: s.queuedMessages?.length ?? 0,
      permissionPresetSyncing: s.permissionPresetSyncing ?? false,
      resumeHead: options?.queueEnabled ? s.getResumableQueueHead?.() : undefined,
    }))
  );

  // Different sessions can finish independently. A replacement for the same
  // session owns the shared draft, even if the old view is shown again later.
  useLayoutEffect(() => {
    for (const [owner, send] of pendingSends.current) {
      if (owner !== store && owner.getState().sessionId === sessionId) {
        send.cancel();
        pendingSends.current.delete(owner);
      }
    }
  }, [store, sessionId]);
  useLayoutEffect(() => {
    const sends = pendingSends.current;
    return () => {
      for (const send of sends.values()) send.cancel();
      sends.clear();
    };
  }, []);

  const activeExternalThread = useAgentMeshStore((meshState) =>
    selectComposerThread(store, meshState),
  );
  const isExternalRunning = Boolean(activeExternalThread);
  const selectedCli = useAgentMeshStore(s => selectSelectedCliForSession(s, sessionId));
  const maintenance = useSystemStatusStore(s => s.maintenanceMode);

  // ========== 派生状态 ==========

  // 是否正在流式生成（包含 aborting 与外部 CLI 活跃回合，激活原生停止按钮与排队/引导栏）
  const isStreaming =
    sessionStatus === 'streaming' || sessionStatus === 'aborting' || isExternalRunning;

  // 是否可以发送：idle 状态下可发送；权限档位切换 IPC 在途时暂停发送，
  // 避免后端以旧档位执行本轮工具（切换竞态）。
  const canSend = sessionStatus === 'idle' && !permissionPresetSyncing;

  // 是否可以中断：streaming 状态或外部 CLI 运行中可中断
  const canAbort = sessionStatus === 'streaming' || isExternalRunning;

  // 队列设置（来自外部）
  const queueEnabled = options?.queueEnabled ?? false;

  // 是否可提交（idle 直发 OR streaming/外部 CLI 运行中且队列未满）
  const canSubmit = (sessionStatus === 'idle' && !permissionPresetSyncing)
    || (queueEnabled && queueLength < QUEUE_HARD_CAP)
    || (isExternalRunning && queueLength < QUEUE_HARD_CAP);

  // ========== 封装 Actions ==========

  // 设置输入内容
  const setInputValue = useCallback(
    (value: string) => {
      store.getState().setInputValue(value);
    },
    [store]
  );

  // A retry can reuse the head, and removing the head can keep the same turn.
  // Retire a click when its button disappears, even if that item returns later.
  const canResume = resumeHead && !maintenance && !isExternalRunning && !selectedCli;
  const pendingResume = useRef<{ isCurrent: () => boolean; cancel: () => void } | null>(null);
  useLayoutEffect(() => () => {
    pendingResume.current?.cancel();
    pendingResume.current = null;
  }, [store, resumeHead, canResume]);
  const resume = useCallback(async (isComposerReady: () => boolean) => {
    if (!resumeHead || pendingResume.current?.isCurrent()) return;
    pendingResume.current?.cancel();
    const state = store.getState();
    const turn = state.getTurnSignal();
    const ownsHead = (current: ChatStore) => current.getResumableQueueHead() === resumeHead;
    const preparation = watchSendPreparation(store, state, ownsHead);
    const isCurrent = () => {
      const mesh = useAgentMeshStore.getState();
      return activeStore.current === store && !!optionsRef.current?.queueEnabled && !turn.aborted &&
        preparation.isCurrent() && !pendingSends.current.get(store)?.isCurrent() &&
        !selectComposerThread(store, mesh) &&
        !selectSelectedCliForSession(mesh, sessionId) &&
        !optionsRef.current.getSelectedSessionCli?.() && ownsHead(store.getState()) && isComposerReady();
    };
    const request = { isCurrent, cancel: preparation.cancel };
    pendingResume.current = request;
    try {
      if (isCurrent() && await ensureChatReady(isCurrent) && isCurrent()) {
        preparation.handOff();
        void store.getState().maybeDequeue(resumeHead);
      }
    } finally {
      request.cancel();
      if (pendingResume.current === request) pendingResume.current = null;
    }
  }, [store, sessionId, resumeHead]);
  const resumeQueue = canResume ? resume : undefined;

  // 发送消息
  const sendMessage = useCallback(async () => {
    const pending = pendingSends.current.get(store);
    if (activeStore.current !== store || pending?.isCurrent()) return;
    pending?.cancel();
    const state = store.getState();
    const composition = compositionRef.current;
    const request = watchSubmission(store);
    const { isCurrent } = request;
    pendingSends.current.set(store, request);
    try {
      await sendMessageInner();
    } finally {
      // An earlier receipt can arrive while the next draft is checking readiness.
      request.cancel();
      if (pendingSends.current.get(store) === request) pendingSends.current.delete(store);
    }

    async function sendMessageInner() {
    // 🆕 维护模式检查：阻止发送消息
    if (useSystemStatusStore.getState().maintenanceMode) {
      showGlobalNotification('warning', i18n.t('common:maintenance.blocked_chat_send', '维护模式下无法发送消息，请稍后再试。'));
      return;
    }

    const resolveEffectiveSessionCli = (
      targetOpts: UseInputBarV2Options | undefined,
      sid: string | null | undefined,
    ): DetectedMeshAgent | null => {
      if (targetOpts?.getSelectedSessionCli) {
        return targetOpts.getSelectedSessionCli();
      }
      const meshState = useAgentMeshStore.getState();
      const cliId = selectSelectedCliForSession(meshState, sid);
      if (!cliId) return null;
      return (
        meshState.agents.find(
          (a) =>
            a.driverKind !== 'builtin' &&
            a.installed &&
            (a.id === cliId || normalizeAgentHandle(a.handle || a.id) === cliId),
        ) ?? null
      );
    };

    const liveExternalBeforeGuard = selectComposerThread(store);
    // 守卫检查
    // ★ B5 修复：所有 early-return 路径统一给出可见反馈（与注入模式守卫一致），
    // 竞态下用户点发送不再「无声失败」
    // 队列模式：sessionStatus 为 streaming 时也允许（会走 enqueue 分支）；
    // 若处于 aborting 过渡态且未开启队列，允许走后续抢占/发送恢复路径而不丢弃草稿
    const isAbortingTransition = state.sessionStatus === 'aborting';
    // During asynchronous queue preparation the session can still be idle.
    // A new submission must stay behind the item already being delivered.
    const shouldQueue = (s: ChatStore) =>
      s.sessionStatus === 'streaming' || s.dequeuing ||
      (queueEnabled && (s.sessionStatus === 'aborting' || s.queuedMessages?.length > 0));
    if (shouldQueue(state)) {
      // 队列守卫：必须启用（或外部 CLI 回合运行中支持排队/引导）且未满
      if ((!queueEnabled && !liveExternalBeforeGuard) || (state.queuedMessages?.length ?? 0) >= QUEUE_HARD_CAP) {
        console.warn('[useInputBarV2] Cannot enqueue: queue disabled or full');
        showGlobalNotification(
          'warning',
          !queueEnabled
            ? i18n.t('chatV2:inputBar.sendGuard.streaming')
            : i18n.t('chatV2:queue.fullTooltip')
        );
        return;
      }
    } else if (!isAbortingTransition && !state.canSend()) {
      console.warn('[useInputBarV2] Cannot send: guard check failed');
      showGlobalNotification(
        'warning',
        i18n.t('chatV2:inputBar.sendGuard.notReady')
      );
      return;
    }

    // 权限档位切换 IPC 在途：暂缓发送，等后端落库确认后再发，
    // 防止本轮工具调用以旧档位执行（直调 sendMessage 的防御路径）。
    if (state.permissionPresetSyncing) {
      console.warn('[useInputBarV2] Cannot send: permission preset switch in flight');
      showGlobalNotification(
        'warning',
        i18n.t('chatV2:authority.permissionPreset.switchInProgress', '权限档位切换中，请稍候再发送')
      );
      return;
    }

    // The getters follow the visible composer. Capture the destination and
    // page selection before waiting, so another session cannot redirect this send.
    const opts = optionsRef.current;
    const selectedAgents = opts?.getSelectedAgents?.() ?? [];
    const selectedModels = opts?.getSelectedModels?.() ?? [];
    const sessionCli = resolveEffectiveSessionCli(opts, state.sessionId);
    const {
      explicitExternalAgent,
      isSessionCliEngineTurn,
      isSingleExternalFastPath,
      isMultiAgentCoordinatorRoute,
      isSwarmBroadcastFastPath,
    } = resolveComposerRoute(selectedAgents, selectedModels, sessionCli);
    const pdfRefTags = opts?.buildPdfRefTags?.() || '';
    const selectedPagesSnapshot = pdfRefTags
      ? opts?.getSelectedPagesContext?.(isSingleExternalFastPath) ?? null
      : null;
    const liveExternalThread = selectComposerThread(store);
    const isQueueForRunningExternal =
      Boolean(liveExternalThread) &&
      selectedAgents.length === 0 &&
      selectedModels.length === 0 &&
      typeof state.enqueueMessage === 'function';

    if (!isSingleExternalFastPath && !isQueueForRunningExternal) {
      if (!(await ensureChatReady(isCurrent))) return;
    }

    if (!isCurrent()) return;
    const latestState = store.getState();
    const currentAttachments = latestState.attachments;
    const effectiveAttachments = currentAttachments;
    const pendingContextRefs = Array.isArray(latestState.pendingContextRefs)
      ? [...latestState.pendingContextRefs]
      : null;
    
    // ========== 多变体支持（chips 模式） ==========
    const content = latestState.inputValue.trim(); // 输入内容已是纯文本（不含 @模型）
    
    // 🔧 Feature Flag：检查多模型选择是否启用
    const multiModelSelectEnabled = isMultiModelSelectEnabled();
    
    // 🔧 Chip 模式：从 getSelectedModels 获取选中的模型
    // 🚩 当 enableMultiModelSelect 为 false 时，仍允许单模型覆盖，但不触发 parallel
    if (opts?.getSelectedModels) {
      // 🔧 调试日志
      if ((window as any).__multiVariantDebug?.log) {
        (window as any).__multiVariantDebug.log('hook', 'getSelectedModels', {
          count: selectedModels?.length ?? 0,
          modelIds: selectedModels?.map(m => m.id) ?? [],
          featureFlagEnabled: multiModelSelectEnabled,
        });
      }

      if (selectedModels && selectedModels.length >= 2 && multiModelSelectEnabled) {
        // 🔧 多变体模式：选择 >= 2 个模型
        // 使用 id 字段（API 配置数据库 ID）因为后端需要它来查找模型配置
        // 后端会从配置中提取真正的模型名称传递给前端用于 UI 显示
        const modelIds = selectedModels.map(m => m.id);
        
        // 🔧 调试日志
        if ((window as any).__multiVariantDebug?.log) {
          (window as any).__multiVariantDebug.log('hook', 'setPendingParallelModelIds', {
            modelIds,
            count: modelIds.length,
          }, 'success');
        }
        
        state.setPendingParallelModelIds(modelIds);
      } else if (selectedModels && selectedModels.length >= 1) {
        // 🔧 单模型覆盖：选择 1 个模型时，覆盖当前使用的模型
        const selectedModel = selectedModels[selectedModels.length - 1];
        const selectedModelId = selectedModel.id;
        
        // 🔧 调试日志
        if ((window as any).__multiVariantDebug?.log) {
          (window as any).__multiVariantDebug.log('hook', 'singleModelOverride', {
            modelId: selectedModelId,
            modelName: selectedModel.name,
          }, 'info');
        }
        
        // 设置单个模型为当前使用的模型
        // modelId: API 配置 ID，用于后端调用
        // modelDisplayName: 模型标识符（如 "Qwen/Qwen3-8B"），用于前端显示
        // modelIdPinnedByUser: 标记为用户显式固定，不随全局默认变化
        state.setChatParams({
          modelId: selectedModelId,
          model2OverrideId: selectedModelId,
          modelDisplayName:
            resolveDistinctModelDisplayLabel(selectedModel, getCachedModels() ?? selectedModels) ||
            selectedModel.model ||
            selectedModel.name,
          modelIdPinnedByUser: true,
        });
        state.setPendingParallelModelIds(null);
      } else {
        // 无选择，使用默认模型
        state.setPendingParallelModelIds(null);
      }
    } else {
      // 🔧 调试日志
      if ((window as any).__multiVariantDebug?.log) {
        (window as any).__multiVariantDebug.log('hook', 'noGetSelectedModels', {
          featureFlagEnabled: multiModelSelectEnabled,
          hasGetSelectedModels: !!opts?.getSelectedModels,
        }, 'warning');
      }
      // 清空（Feature Flag 关闭或无选择回调时）
      state.setPendingParallelModelIds(null);
    }
    
    const getAttachmentStatus = (attachment: AttachmentMeta): PdfProcessingStatus | undefined => {
      if (!attachment.sourceId) {
        return attachment.processingStatus;
      }
      return getLivePdfProcessingStatus(attachment.sourceId) || attachment.processingStatus;
    };

    const getMissingModesLabel = (attachment: AttachmentMeta, missingModes: string[]): string => {
      const mediaTypeKey = getMediaTypeForAttachment(attachment) === 'pdf' ? 'pdf' : 'image';
      const modeLabels = missingModes.map((mode) => i18n.t(`chatV2:injectMode.${mediaTypeKey}.${mode}`, {
        defaultValue: mode,
      }));
      return modeLabels.join(i18n.t('chatV2:inputBar.modeSeparator'));
    };

    // 源附件的注入选择不随 TM/MM 切换而改写。Rust context compiler 会为每个
    // 目标模型分别选择原图直读、辅助 MM 观察、OCR 或无视觉文本降级。

    // 检查是否有附件正在上传，或尚未完成 ContextRef 关联（防止后端落盘时缺失 userContextRefs 导致刷新后图片附件丢失）
    const pendingContextRefIds = pendingContextRefs
      ? new Set(pendingContextRefs.map((ref) => ref.resourceId))
      : null;
    const hasUnlinkedContextRefAttachment = pendingContextRefIds !== null && effectiveAttachments.some((attachment) => {
      if (attachment.status !== 'ready' && attachment.status !== 'processing') {
        return false;
      }
      return !attachment.resourceId || !pendingContextRefIds.has(attachment.resourceId);
    });
    const hasUploadingAttachments = effectiveAttachments.some(
      a => a.status === 'uploading' || a.status === 'pending'
    ) || hasUnlinkedContextRefAttachment;
    if (hasUploadingAttachments) {
      console.warn('[useInputBarV2] Cannot send: attachments still uploading or awaiting context ref');
      showGlobalNotification(
        'warning',
        i18n.t('chatV2:inputBar.attachmentsUploading')
      );
      return;
    }

    const blockingModeAttachment = effectiveAttachments.find((attachment) => {
      // SSOT 媒体识别：MIME OR 扩展名（含空 mime 的图片文件）
      const isMedia = getMediaTypeForAttachment(attachment) !== null;
      if (!isMedia) {
        return false;
      }
      if (attachment.status !== 'ready' && attachment.status !== 'processing') {
        return false;
      }
      const status = getAttachmentStatus(attachment);
      if (isCompletedProcessingStage(status?.stage)) {
        return false;
      }
      return !hasAnySelectedInjectModeReady(attachment, status);
    });

    if (blockingModeAttachment) {
      const status = getAttachmentStatus(blockingModeAttachment);
      const missingModes = getMissingInjectModesForAttachment(blockingModeAttachment, status);
      const missingLabel = getMissingModesLabel(blockingModeAttachment, missingModes);
      showGlobalNotification(
        'warning',
        i18n.t('chatV2:inputBar.attachmentNotReady', {
          name: blockingModeAttachment.name,
          modes: missingLabel || missingModes.join(', '),
        })
      );
      return;
    }

    // ★ P2：error 附件不再静默剔除——发送前明确列出被排除的文件名
    const errorAttachments = effectiveAttachments.filter((a) => a.status === 'error');
    if (errorAttachments.length > 0) {
      const separator = i18n.t('chatV2:inputBar.modeSeparator');
      const names = errorAttachments.map((a) => a.name).join(separator);
      showGlobalNotification(
        'warning',
        i18n.t('chatV2:inputBar.errorAttachmentsExcluded', {
          count: errorAttachments.length,
          names,
        })
      );
    }

    // 只发送 ready 状态，或 processing 但所选模式已就绪 / 已达终端态（如扫描件 completed_with_issues）的附件。
    const readyAttachments = effectiveAttachments.filter((attachment) => {
      const isMedia = getMediaTypeForAttachment(attachment) !== null;

      if (!isMedia) {
        return attachment.status === 'ready';
      }

      if (attachment.status !== 'ready' && attachment.status !== 'processing') {
        return false;
      }

      const status = getAttachmentStatus(attachment);
      if (isCompletedProcessingStage(status?.stage)) {
        return true;
      }
      return hasAnySelectedInjectModeReady(attachment, status);
    });

    // ========== PDF 页码引用注入 ==========
    // 如果用户选中了 PDF 页码，在消息末尾追加引用标签，并将所选页面的正文快照静默挂入本轮上下文
    let finalContent = content;

    if (pdfRefTags) {
      finalContent = content ? `${content}\n${pdfRefTags}` : pdfRefTags;
    }

    if (isMultiAgentCoordinatorRoute) {
      const handles = selectedAgents.map((agent) => `@${agent.agentHandle}`).join(', ');
      const routingHeader = `[协同智能体: ${handles}]`;
      finalContent = finalContent ? `${routingHeader}\n${finalContent}` : routingHeader;
    }

    // 合并附件
    const allAttachments = [...readyAttachments];

    // 内容检查
    if (!finalContent && allAttachments.length === 0) return;

    // Resolve immutable selections before clearing the draft. Other files, tools and chat history
    // belong to the local chat and are not implicitly forwarded to an external process.
    let externalSelections: Awaited<ReturnType<typeof import('../../context/messageSelections').prepareCliSelections>> | undefined;
    if (isSingleExternalFastPath && !shouldQueue(latestState) && (pdfRefTags || pendingContextRefs?.some(r => r.typeId === 'selection'))) {
      try {
        if (pdfRefTags && !selectedPagesSnapshot?.text) throw new Error('Missing PDF selection');
        const { prepareCliSelections } = await import('../../context/messageSelections');
        externalSelections = await prepareCliSelections(pendingContextRefs ?? [], selectedPagesSnapshot);
      } catch {
        if (!isCurrent()) return;
        showGlobalNotification('warning', i18n.t('agentMesh:handoff.missing'));
        return;
      }
      const current = store.getState();
      if (!isCurrent() || current.sessionId !== latestState.sessionId ||
          current.pendingContextRefs !== latestState.pendingContextRefs || current.sessionStatus !== latestState.sessionStatus ||
          (opts?.buildPdfRefTags?.() ?? '') !== pdfRefTags) return;
    }

    if (selectedPagesSnapshot?.text && !isSingleExternalFastPath && !isSwarmBroadcastFastPath) {
      try {
        const { createSelectionRef } = await import('@/features/chat/context/selectionSnapshot');
        const pageRef = await createSelectionRef({
          text: selectedPagesSnapshot.text,
          source: {
            kind: 'pdf',
            sourceId: selectedPagesSnapshot.sourceId || undefined,
            locator: selectedPagesSnapshot.locator,
            pages: selectedPagesSnapshot.pages,
            pagesContext: true,
            title: selectedPagesSnapshot.sourceName,
          },
        });
        if (!isCurrent()) return;
        request.handOff();
        latestState.addContextRef(pageRef);
      } catch (error) {
        if (!isCurrent()) return;
        showGlobalNotification('error', i18n.t('chatV2:selectionRef.failed'), getErrorMessage(error));
        return;
      }
    }

    // 正文已拷贝到 finalContent。先清草稿（sessionStorage + 内存 LRU）+ 乐观清空输入框：
    // 1) 避免异步 prep 期间 debounce 又把正文写回 sessionStorage
    // 2) 首条消息 empty→docked remount 或页面刷新时不会把已发送内容恢复进输入框
    // 附件和引用在本地提交时按发送前的快照清理。
    if (!isCurrent()) return;
    const submitted = store.getState();
    const willEnqueue = shouldQueue(submitted);
    if (willEnqueue && (submitted.queuedMessages?.length ?? 0) >= QUEUE_HARD_CAP) {
      showGlobalNotification('warning', i18n.t('chatV2:queue.fullTooltip'));
      return;
    }
    const releaseSubmittedContext = () => {
      store.setState(consumeSubmittedContext(store.getState(), submitted));
    };
    const restoreUnsentDraft = () => {
      const current = store.getState();
      // Failures after local commit already have a message and retry controls.
      if (current.messageOrder?.some(id => !submitted.messageMap?.has(id) && current.messageMap?.get(id)?.role === 'user')) return;
      if (activeStore.current !== store || current.inputValue !== '' || current.attachments !== submitted.attachments ||
          current.pendingContextRefs !== submitted.pendingContextRefs) {
        if (current.retainUnsentDraft) {
          current.retainUnsentDraft(finalContent, allAttachments,
            submitted.pendingContextRefs.filter(ref => !ref.isSticky && !ref.autoLoaded));
        } else {
          releaseSubmittedContext();
        }
      } else if (current.sessionStatus === 'idle' || current.sessionStatus === 'aborting') {
        current.setInputValue(submitted.inputValue);
      }
    };
    request.handOff();
    clearComposerDraft(latestState.sessionId);
    opts?.onClearDraft?.(latestState.sessionId);
    if (latestState.sessionId) {
      sessionDraftLruClearer?.(latestState.sessionId);
    }
    // Only the composition present at send time can echo this handoff.
    if (composition && submitted.inputValue) composition.submitted = submitted.inputValue;
    latestState.setInputValue('');

    try {
      // ── Fast-Path 2: 蜂群 @all 广播高优指令 ──
      if (isSwarmBroadcastFastPath && isAgentMeshHostConnected() && latestState.sessionId) {
        await agentMeshHost.swarmControl({
          action: 'post_board',
          chatSessionId: latestState.sessionId,
          text: `@all ${finalContent}`,
          priority: 'correction',
          mentions: ['all'],
        });
        releaseSubmittedContext();
        if (!isCurrent() || activeStore.current !== store) return;
        if (pdfRefTags && opts?.clearPdfPageRefs) {
          opts.clearPdfPageRefs();
        }
        opts?.clearSelectedAgents?.();
        return;
      }

      // ── 运行中的外部 CLI 会话：继续输入自动进入 QueuedMessageStack（支持一键 Steer 纠偏） ──
      const currentExternalThread = selectComposerThread(store);
      if (
        currentExternalThread &&
        selectedAgents.length === 0 &&
        (!selectedModels || selectedModels.length === 0) &&
        typeof latestState.enqueueMessage === 'function' &&
        (latestState.queuedMessages?.length ?? 0) < QUEUE_HARD_CAP
      ) {
        const nonStickyRefs = (store.getState().pendingContextRefs ?? []).filter(
          (r) => r.isSticky !== true,
        );
        latestState.enqueueMessage(finalContent, allAttachments, nonStickyRefs);
        if (activeStore.current === store && pdfRefTags && opts?.clearPdfPageRefs) {
          opts.clearPdfPageRefs();
        }
        return;
      }

      // ── Fast-Path 1: 单个外部编程 CLI 100% 原生 Chat V2 消息流执行 ──
      if (isSingleExternalFastPath && !willEnqueue && !currentExternalThread) {
        const targetAgentId = explicitExternalAgent
          ? explicitExternalAgent.agentId
          : sessionCli!.id;
        const agentDisplayName = explicitExternalAgent
          ? explicitExternalAgent.name || resolveAgentDisplayName(targetAgentId)
          : resolveAgentDisplayName(sessionCli!.id, sessionCli!.name);
        const displayUserContent = explicitExternalAgent
          ? [`@${agentMentionLabel(explicitExternalAgent)}`, finalContent].filter(Boolean).join(' ')
          : finalContent;

        const targetSessionId = latestState.sessionId || 'default';
        const meshSnapshot = useAgentMeshStore.getState();
        const sessionBoundCliId = selectSelectedCliForSession(meshSnapshot, latestState.sessionId);
        const appliesSessionCliOverrides =
          isSessionCliEngineTurn ||
          Boolean(sessionBoundCliId && normalizeAgentHandle(sessionBoundCliId) === normalizeAgentHandle(targetAgentId));
        const selectedCliModel = appliesSessionCliOverrides
          ? selectSelectedCliModelForSession(meshSnapshot, latestState.sessionId)
          : null;
        const selectedCliEffort = appliesSessionCliOverrides
          ? selectSelectedCliEffortForSession(meshSnapshot, latestState.sessionId)
          : null;
        const effectiveAssistantLabel = selectedCliModel
          ? `${agentDisplayName} (${selectedCliModel})`
          : agentDisplayName;
        const userMessageId = generateId('msg');
        const assistantMessageId = generateId('msg');

        const latestBeforeCommit = store.getState();
        const turn = latestBeforeCommit.getTurnSignal?.();
        const ownsReply = () => !turn?.aborted && store.getState().currentStreamingMessageId === assistantMessageId;
        let createdNativeMessages = false;
        const createdUserBlockIds: string[] = [];

        if (typeof latestBeforeCommit.sendMessageWithIds === 'function') {
          // The native placeholder is reversible until the host accepts the turn.
          // Keep the original previews and references available for rollback.
          await latestBeforeCommit.sendMessageWithIds(
            displayUserContent,
            readyAttachments,
            userMessageId,
            assistantMessageId,
            pendingContextRefs ?? [],
          );
          if (!ownsReply()) return;
          createdNativeMessages = true;

          const postCommitState = store.getState();
          if (postCommitState.messageMap instanceof Map) {
            const createdUser = postCommitState.messageMap.get(userMessageId);
            if (createdUser?.blockIds) {
              createdUserBlockIds.push(...createdUser.blockIds);
            }
            const createdAssistant = postCommitState.messageMap.get(assistantMessageId);
            if (createdAssistant) {
              const nextMap = new Map(postCommitState.messageMap);
              if (createdUser) {
                const userRefs = externalSelections?.refs ?? [];
                nextMap.set(userMessageId, {
                  ...createdUser,
                  _meta: {
                    ...createdUser._meta,
                    contextSnapshot: userRefs.length ? { userRefs, retrievalRefs: [] } : undefined,
                  },
                });
              }
              nextMap.set(assistantMessageId, {
                ...createdAssistant,
                _meta: {
                  ...createdAssistant._meta,
                  modelId: effectiveAssistantLabel,
                  modelDisplayName: effectiveAssistantLabel,
                },
              });
              store.setState({ messageMap: nextMap });
            }
          }
        }

        const rollbackNativeTurn = () => {
          if (createdNativeMessages && ownsReply()) {
            store.setState((s) => {
              const nextMap = s.messageMap instanceof Map ? new Map(s.messageMap) : s.messageMap;
              if (nextMap instanceof Map) {
                nextMap.delete(userMessageId);
                nextMap.delete(assistantMessageId);
              }
              const nextBlocks = s.blocks instanceof Map ? new Map(s.blocks) : s.blocks;
              if (nextBlocks instanceof Map) {
                createdUserBlockIds.forEach((id) => nextBlocks.delete(id));
              }
              const nextOrder = Array.isArray(s.messageOrder)
                ? s.messageOrder.filter((id) => id !== userMessageId && id !== assistantMessageId)
                : s.messageOrder;
              return {
                ...(nextMap instanceof Map ? { messageMap: nextMap } : {}),
                ...(nextBlocks instanceof Map ? { blocks: nextBlocks } : {}),
                ...(Array.isArray(nextOrder) ? { messageOrder: nextOrder } : {}),
                sessionStatus: 'idle' as const,
                currentStreamingMessageId: null,
              };
            });
          }
        };

        let startedThread: MeshThreadState | null = null;
        try {
          let binding = useAgentMeshStore.getState().workspaceBindings[targetSessionId] ?? null;
          if (!binding && latestState.sessionId) {
            binding = await agentMeshHost.getWorkspaceBinding(latestState.sessionId);
          }
          if (turn?.aborted) return;
          const cwd = binding?.rootPath ?? '';
          const promptForExternal = externalSelections?.text
            ? `${externalSelections.text}\n\n${finalContent}`
            : finalContent;

          resetBridgeState(targetSessionId);

          startedThread = await agentMeshHost.startTurn({
            chatSessionId: targetSessionId,
            agentId: targetAgentId,
            rosterName:
              explicitExternalAgent?.driverKind === 'swarm_member'
                ? explicitExternalAgent.agentHandle
                : undefined,
            cwd,
            prompt: promptForExternal,
            userPrompt: displayUserContent,
            ...(selectedCliModel ? { model: selectedCliModel } : {}),
            ...(selectedCliEffort ? { reasoningEffort: selectedCliEffort } : {}),
            timelineMode: 'native_chat',
            userMessageId,
            assistantMessageId,
            isolatedBranch: binding?.isolatedBranch,
            pdfRefTags: pdfRefTags || undefined,
            pdfContext: selectedPagesSnapshot,
            contextRefs: externalSelections?.refs,
          }, turn);
        } catch (startErr) {
          rollbackNativeTurn();
          throw startErr;
        }

        if (!startedThread && !isAgentMeshHostConnected()) {
          rollbackNativeTurn();
          restoreUnsentDraft();
          showGlobalNotification(
            'warning',
            i18n.t(
              'agentMesh:routing.hostUnavailable',
              '外部智能体宿主桥接未就绪，请在桌面端启用多智能体插件',
            ),
          );
          return;
        }

        if (startedThread && turn && createdNativeMessages) {
          bindComposerThread(store, startedThread, turn);
        }

        // Mock / 非原生事件桥回退：当宿主未返回 nativeTimelineAttached === true 时，
        // 在助手消息上创建内容块并镜像 useAgentMeshStore 状态更新直至终态。
        if (startedThread && startedThread.nativeTimelineAttached !== true && createdNativeMessages && ownsReply()) {
          const targetThreadId = startedThread.threadId;
          const owner = { chatSessionId: targetSessionId, assistantMessageId, userMessageId };
          let contentBlockId: string | null = null;
          const curStore = store.getState();
          if (typeof curStore.createBlock === 'function') {
            contentBlockId = curStore.createBlock(assistantMessageId, 'content');
          } else if (curStore.blocks instanceof Map && curStore.messageMap instanceof Map) {
            const fallbackBlockId = generateId('blk');
            contentBlockId = fallbackBlockId;
            store.setState((s) => {
              const nextBlocks = new Map(s.blocks);
              nextBlocks.set(fallbackBlockId, {
                id: fallbackBlockId,
                type: 'content',
                status: 'pending',
                messageId: assistantMessageId,
                content: '',
                startedAt: Date.now(),
              });
              const nextMap = new Map(s.messageMap);
              const assistantMsg = nextMap.get(assistantMessageId);
              if (assistantMsg) {
                nextMap.set(assistantMessageId, {
                  ...assistantMsg,
                  blockIds: [...assistantMsg.blockIds, fallbackBlockId],
                });
              }
              return { blocks: nextBlocks, messageMap: nextMap };
            });
          }

          let lastMirroredText = '';
          let settled = false;
          let unsubscribeMirror: (() => void) | null = null;

          const detachMirror = () => {
            settled = true;
            unsubscribeMirror?.();
            unsubscribeMirror = null;
            turn?.removeEventListener('abort', detachMirror);
          };
          const syncMirroredThread = (thread: MeshThreadState) => {
            if (settled || !matchesThreadReply(owner, thread)) return;
            if (!ownsReply() || thread.nativeTimelineAttached) return detachMirror();
            const s = store.getState();
            if (contentBlockId && thread.assistantText !== lastMirroredText) {
              if (typeof s.updateBlock === 'function') {
                const existingBlock = s.blocks instanceof Map ? s.blocks.get(contentBlockId) : undefined;
                s.updateBlock(contentBlockId, {
                  content: thread.assistantText,
                  ...(thread.assistantText.length > 0 && !existingBlock?.firstChunkAt
                    ? { firstChunkAt: Date.now() }
                    : {}),
                  ...(existingBlock?.status !== 'success' && existingBlock?.status !== 'error'
                    ? { status: 'running' }
                    : {}),
                });
              } else if (
                typeof s.updateBlockContent === 'function' &&
                thread.assistantText.startsWith(lastMirroredText)
              ) {
                s.updateBlockContent(contentBlockId, thread.assistantText.slice(lastMirroredText.length));
              }
              lastMirroredText = thread.assistantText;
            }

            if (
              thread.status === 'idle' ||
              thread.status === 'stopped' ||
              thread.status === 'failed'
            ) {
              detachMirror();
              if (!ownsReply()) return;
              const terminalStore = store.getState();
              if (contentBlockId) {
                if (thread.status === 'failed') {
                  const errMsg = thread.errorMessage || 'External CLI execution failed';
                  if (typeof terminalStore.setBlockError === 'function') {
                    terminalStore.setBlockError(contentBlockId, errMsg);
                  } else if (typeof terminalStore.updateBlockStatus === 'function') {
                    terminalStore.updateBlockStatus(contentBlockId, 'error');
                  }
                } else if (typeof terminalStore.updateBlockStatus === 'function') {
                  terminalStore.updateBlockStatus(contentBlockId, 'success');
                }
              }

              if (ownsReply() && typeof terminalStore.completeStream === 'function') {
                const reason =
                  thread.status === 'failed'
                    ? 'error'
                    : thread.status === 'stopped'
                      ? 'cancelled'
                      : 'success';
                terminalStore.completeStream(reason, thread.errorMessage);
              }
              // The idle subscription may already have advanced the queue.
              if (turn?.aborted) return;
              if (ownsReply()) {
                store.setState({ sessionStatus: 'idle', currentStreamingMessageId: null });
              }

              const afterSettle = store.getState();
              if (
                afterSettle.sessionStatus === 'idle' &&
                !afterSettle.dequeuing &&
                (afterSettle.queuedMessages?.length ?? 0) > 0 &&
                typeof afterSettle.maybeDequeue === 'function'
              ) {
                void afterSettle.maybeDequeue();
              }
            }
          };

          turn?.addEventListener('abort', detachMirror, { once: true });
          const initialThread =
            useAgentMeshStore.getState().threads[targetThreadId] ?? startedThread;
          syncMirroredThread(initialThread);

          if (!settled) {
            unsubscribeMirror = useAgentMeshStore.subscribe((meshState) => {
              const latestThread = meshState.threads[targetThreadId];
              if (latestThread) syncMirroredThread(latestThread);
            });
          }
        }

        releaseSubmittedContext();
        if (!isCurrent() || activeStore.current !== store) return;
        if (pdfRefTags && opts?.clearPdfPageRefs) {
          opts.clearPdfPageRefs();
        }
        opts?.clearSelectedAgents?.();
        return;
      }

      // 路由：streaming 时入队；aborting 过渡态优先走队首抢占（若 store 尚未回到 idle）；idle 时直发
      const latestBeforeCommit = store.getState();
      const shouldEnqueueForAborting =
        latestBeforeCommit.sessionStatus === 'aborting' &&
        typeof latestBeforeCommit.canSend === 'function' &&
        !latestBeforeCommit.canSend() &&
        typeof latestBeforeCommit.enqueueMessage === 'function' &&
        (latestBeforeCommit.queuedMessages?.length ?? 0) < QUEUE_HARD_CAP;

      if (willEnqueue || shouldEnqueueForAborting) {
        // 入队时移交本条附件和一次性引用，固定引用仍归会话所有。
        const nonStickyRefs = (latestBeforeCommit.pendingContextRefs ?? []).filter(
          (r) => r.isSticky !== true
        );
        latestBeforeCommit.enqueueMessage(finalContent, allAttachments, nonStickyRefs);
        // A failed item may have been recalled while idle. There won't be a
        // status change to resume the remaining queue after this submission.
        if (latestBeforeCommit.sessionStatus === 'idle') {
          void latestBeforeCommit.maybeDequeue();
        }
        if (shouldEnqueueForAborting) {
          const postQueue = store.getState().queuedMessages ?? [];
          const tail = postQueue[postQueue.length - 1];
          if (tail) {
            store.getState().markSteered?.(tail.id);
            store.getState().promoteQueued?.(tail.id);
          }
        }
      } else {
        // 直发只消费提交时的内容，准备期间可以继续写下一条。
        await latestBeforeCommit.sendMessage(finalContent, allAttachments);
      }

      // The composer may have been reused for another session during send.
      if (!isCurrent() || activeStore.current !== store) return;
      // ★ 发送成功后清除 PDF 页码选择
      if (pdfRefTags && opts?.clearPdfPageRefs) {
        opts.clearPdfPageRefs();
      }

      // 🔧 发送成功后清空模型与智能体 chips
      if (opts?.clearSelectedModels) {
        opts.clearSelectedModels();
      }
      opts?.clearSelectedAgents?.();
    } catch (error: unknown) {
      if (error instanceof RetiredDraftError) return;
      console.error('[useInputBarV2] Send message failed:', error);
      restoreUnsentDraft();
      throw error;
    }
    }
  }, [store, queueEnabled]);

  // 中断流式（含外部 CLI 活跃回合）
  const abortStream = useCallback(async (intent: 'stop' | 'steer' = 'stop') => {
    const state = store.getState();
    const externalThread = selectComposerThread(store);
    if (externalThread) {
      const turn = state.getTurnSignal();
      const interrupt = async () => {
        const accepted = await agentMeshHost.interruptTurn({
          threadId: externalThread.threadId,
          chatSessionId: state.sessionId || externalThread.chatSessionId,
        });
        const current = store.getState();
        const latest = useAgentMeshStore.getState().threads[externalThread.threadId];
        if (turn.aborted || current.currentStreamingMessageId !== state.currentStreamingMessageId ||
            current.sessionStatus !== 'streaming' || current.getSendSignal().aborted) return accepted;
        if (!accepted) {
          showGlobalNotification('warning', i18n.t('agentMesh:inlineCard.stopFailed'));
          return false;
        }
        // A native timeline owns its terminal event, even if it took over
        // while the stop was in flight. Only settle this same mirrored turn.
        if (!externalThread.nativeTimelineAttached && !latest?.nativeTimelineAttached &&
            latest?.status === 'stopped' && matchesThreadReply(externalThread, latest) && (!latest.assistantMessageId ||
              latest.assistantMessageId === current.currentStreamingMessageId)) {
          current.completeStream('cancelled');
        }
        return true;
      };
      if (intent === 'stop') await state.stopAndPauseQueue(interrupt);
      else await interrupt();
      return;
    }

    // 守卫检查
    if (!state.canAbort()) {
      console.warn('[useInputBarV2] Cannot abort: guard check failed');
      return;
    }

    try {
      if (queueEnabled && intent === 'stop') await state.stopAndPauseQueue();
      else await state.abortStream();
    } catch (error: unknown) {
      console.error('[useInputBarV2] Abort stream failed:', error);
      throw error;
    }
  }, [store, queueEnabled]);

  // 抢占打断并发送（Steer）
  const steerMessage = useCallback(async () => {
    const state = store.getState();
    const externalThread = selectComposerThread(store);
    if (externalThread && state.inputValue.trim()) {
      const previousInput = state.inputValue;
      const steerText = previousInput.trim();
      const signal = state.getSendSignal?.();
      try {
        const ok = await agentMeshHost.steerTurn({
          threadId: externalThread.threadId,
          chatSessionId: state.sessionId || externalThread.chatSessionId,
          text: steerText,
          priority: 'correction',
        });
        if (ok === true) {
          if (signal?.aborted || store.getState().inputValue !== previousInput ||
              (activeStore.current !== store && activeStore.current.getState().sessionId === state.sessionId)) return;
          clearComposerDraft(state.sessionId);
          optionsRef.current?.onClearDraft?.(state.sessionId);
          if (state.sessionId) sessionDraftLruClearer?.(state.sessionId);
          store.getState().setInputValue('');
        } else {
          showGlobalNotification(
            'error',
            i18n.t(
              'agentMesh:routing.hostUnavailable',
              '外部智能体宿主桥接未就绪，请在桌面端启用多智能体插件',
            ),
          );
        }
      } catch (err) {
        // Nothing was cleared before delivery. A blank field now is a user edit.
        showGlobalNotification('error', getErrorMessage(err));
      }
      return;
    }

    if (queueEnabled) {
      const prevQueueLen = state.queuedMessages?.length ?? 0;
      const stopGeneration = state.getQueueStopGeneration?.();
      await sendMessage();
      const postSendState = store.getState();
      if (postSendState.getQueueStopGeneration?.() !== stopGeneration) return;
      const queue = postSendState.queuedMessages ?? [];
      if (queue.length <= prevQueueLen) {
        return;
      }
      const newest = queue[queue.length - 1];
      if (newest) {
        postSendState.markSteered?.(newest.id);
        postSendState.promoteQueued?.(newest.id);
      }
      if (store.getState().sessionStatus === 'streaming') {
        try {
          await abortStream('steer');
        } catch (err) {
          console.error('[useInputBarV2] abort during steer failed:', err);
        }
      }
      if (store.getState().sessionStatus === 'idle') {
        await store.getState().maybeDequeue?.();
      }
      return;
    }

    if (state.sessionStatus === 'streaming' && state.canAbort()) {
      await abortStream('steer');
    }
    await sendMessage();
  }, [store, queueEnabled, sendMessage, abortStream]);

  // 添加附件
  const addAttachment = useCallback(
    (attachment: AttachmentMeta) => {
      store.getState().addAttachment(attachment);
    },
    [store]
  );

  // 更新附件（原地更新，避免闪烁）
  // ★ P0 契约（注入模式 SSOT）：附件与其 ContextRef 的 injectModes 必须始终一致，
  //   且 ContextRef 上永远显式携带（后端缺省逻辑不触发）。三条同步路径：
  //   1) updates.injectModes —— 用户在选择器中变更模式；
  //   2) updates.resourceId —— 上传完成建立 ContextRef 关联；
  //   3) 附件缺省 —— 兜底补写 UI 默认模式（PDF=['text'] / 图片=['image']）。
  const updateAttachment = useCallback(
    (attachmentId: string, updates: Partial<AttachmentMeta>) => {
      store.getState().updateAttachment(attachmentId, updates);

      // 统一读取更新后的最新状态（旧实现读更新前快照，附件刚创建时会漏同步）
      const state = store.getState();
      const attachment = state.attachments.find(a => a.id === attachmentId);
      if (!attachment) return;

      const modesTouched = updates.injectModes !== undefined;
      const refLinked = updates.resourceId !== undefined;
      if (!modesTouched && !refLinked) return;

      const resourceId = updates.resourceId ?? attachment.resourceId;
      if (!resourceId) return;

      // 显式解析生效模式：用户已选则用之，否则补 UI 默认（不允许 undefined 落到后端）
      const effectiveModes = resolveExplicitInjectModes(attachment);
      if (!effectiveModes) return; // 非 PDF/图片附件无注入模式概念

      // 附件本体缺省时回填，保持 SSOT 一致（避免 UI 读默认、快照读 undefined 的分裂）
      if (!attachment.injectModes) {
        state.updateAttachment(attachmentId, { injectModes: effectiveModes });
      }

      state.updateContextRefInjectModes(resourceId, {
        image: effectiveModes.image,
        pdf: effectiveModes.pdf,
      });
    },
    [store]
  );

  // 移除附件
  const removeAttachment = useCallback(
    (attachmentId: string) => {
      store.getState().removeAttachment(attachmentId);
    },
    [store]
  );

  // 清空附件
  const clearAttachments = useCallback(() => {
    store.getState().clearAttachments();
  }, [store]);

  // 设置面板状态
  const setPanelState = useCallback(
    (panel: keyof PanelStates, open: boolean) => {
      store.getState().setPanelState(panel, open);
    },
    [store]
  );

  // 完成流式（正常结束时由外部调用，如 eventBridge）
  const completeStream = useCallback(() => {
    store.getState().completeStream();
  }, [store]);

  // ========== 返回 ==========

  return useMemo(
    () => ({
      // 状态
      compositionRef,
      inputValue,
      canSend,
      canSubmit,
      canAbort,
      isStreaming,
      queueLength,
      attachments,
      panelStates,

      // Actions
      setInputValue,
      sendMessage,
      resumeQueue,
      steerMessage,
      abortStream,
      addAttachment,
      updateAttachment,
      removeAttachment,
      clearAttachments,
      setPanelState,
      completeStream,
    }),
    [
      inputValue,
      canSend,
      canSubmit,
      canAbort,
      isStreaming,
      queueLength,
      attachments,
      panelStates,
      setInputValue,
      sendMessage,
      resumeQueue,
      steerMessage,
      abortStream,
      addAttachment,
      updateAttachment,
      removeAttachment,
      clearAttachments,
      setPanelState,
      completeStream,
    ]
  );
}

/**
 * 创建面板互斥关闭函数
 *
 * 打开一个面板时关闭其他面板
 */
export function useTogglePanelExclusive(
  store: StoreApi<ChatStore>,
  currentPanel: keyof PanelStates
) {
  return useCallback(
    (open: boolean) => {
      const state = store.getState();

      if (open) {
        // 关闭其他所有面板
        COMPOSER_PANEL_KEYS.forEach((panel) => {
          if (panel !== currentPanel && state.panelStates[panel]) {
            state.setPanelState(panel, false);
          }
        });
      }

      // 设置当前面板状态
      state.setPanelState(currentPanel, open);
    },
    [store, currentPanel]
  );
}
