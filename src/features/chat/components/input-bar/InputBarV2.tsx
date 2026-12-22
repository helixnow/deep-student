/**
 * Chat V2 - InputBarV2 入口组件
 *
 * 接收 Store，调用 useInputBarV2 获取状态和 Actions，渲染 InputBarUI。
 * 遵循 SSOT 原则：所有状态从 Store 订阅。
 *
 * 模式扩展：通过 ModePlugin 注入自定义按钮和面板
 */

import React, { memo, useMemo, useRef, useState, useCallback, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { useStore } from 'zustand';
import { sameMessageIds } from '../message/messageItemUtils';
import { useShallow } from 'zustand/react/shallow';
import { invoke } from '@tauri-apps/api/core';
import { CircleNotch } from '@phosphor-icons/react';
import * as InputBarUIModule from './InputBarUI';
import { useInputBarV2 } from './useInputBarV2';

const getGlobalSessionDraftLru = () =>
  'globalSessionDraftLru' in InputBarUIModule
    ? InputBarUIModule.globalSessionDraftLru
    : undefined;
import { useQueueSettings } from '../../queue/useQueueSettings';
import { QueuedMessageStack } from './QueuedMessageStack';
import { DsButton } from '@/components/ui/DsButton';
import { cn } from '@/lib/utils';
import { DsDialog, DsDialogBody, DsDialogHeader, DsDialogTitle } from '@/components/ui/DsDialog';
import { modeRegistry, resolveSessionFeatureFlags } from '../../registry';
import { ModelPicker, type ModelPickerMode } from './ModelPicker';
import { parseLeadingSkillCommands } from '../../skills/slashCommands';

const LazySkillSelector = React.lazy(() =>
  import('../../skills/components/SkillSelector').then((m) => ({ default: m.SkillSelector })),
);
import { parseSubmittedBuiltinSlashCommand } from '../../commands/slashCommandProtocol';
import type {
  SlashCommandExecutorDeps,
  SlashOverlayCardState,
} from '../../commands/slashCommandExecutor';
import type { BuiltinSlashActionPayload, SlashCommandRuntimeStatus } from './SkillSlashPopover';

const LazySlashOverlayCard = React.lazy(() =>
  import('./SlashOverlayCards').then((m) => ({ default: m.SlashOverlayCard })),
);

async function runBuiltinSlashCommandLazy(
  deps: SlashCommandExecutorDeps,
  action: BuiltinSlashActionPayload,
): Promise<void> {
  const { executeBuiltinSlashCommand } = await import('../../commands/slashCommandExecutor');
  await executeBuiltinSlashCommand(deps, action);
}
import { ThreadContentShell } from '../ui/ThreadContentShell';
import { useLoadedSkills } from '../../skills/hooks/useLoadedSkills';
import type { InputBarV2Props } from './types';
import {
  agentMentionLabel,
  isExternalCliMentionItem,
  useModelMentionAutocomplete,
  type AgentMentionItem,
  type AgentMentionStatus,
  type BrowserTabMentionItem,
} from './useModelMentionAutocomplete';
import {
  CLI_ENGINE_ID_PREFIX,
  parseCliModelSelectionId,
} from './RuntimeModelSubmenuBody';
import { ModelMentionChips } from './ModelMentionChip';
const LazyExternalCliApprovalBar = React.lazy(() =>
  import('./ExternalCliApprovalBar').then((m) => ({ default: m.ExternalCliApprovalBar })),
);
import {
  formatCompactCliModelName,
  isAgentMeshHostConnected,
  normalizeAgentHandle,
  getSessionSnapshot,
  probeAgents,
  resolveAgentDisplayName,
  resolveCliAvailableModels,
  selectActiveExternalThreadForSession,
  selectSelectedCliForSession,
  selectSelectedCliModelForSession,
  useAgentMeshStore,
  type DetectedMeshAgent,
} from '@/features/agent-mesh';

export { CLI_ENGINE_ID_PREFIX };
import { useMessageHandoff } from './useMessageHandoff';
import { useRecentChatModels } from '../../hooks/useRecentChatModels';
import { COMPOSER_PANEL_KEYS } from '../../core/types/common';
import { QUEUE_HARD_CAP } from '../../core/types/queue';
import type { StudyScopeChipProps } from './StudyScopeChip';
import { resolveComposerRoute } from './resolveComposerRoute';
import { usePdfPageRefs } from './usePdfPageRefs';
import { useBrowserInputBridge } from './useBrowserInputBridge';
import { useBrowserTabsAttachment } from './useBrowserTabsAttachment';
import { ComposerResourcePicker } from './ComposerResourcePicker';
import {
  clearComposerDraft,
  composerDraftStorageKey,
  readComposerDraft,
  writeComposerDraft,
} from '@/shared/chat/composerDraftStorage';
import { restoreComposerDraftIfSafe } from './composerDraftStorage';
import { useDialogControl } from '@/contexts/DialogControlContext';
import { isBuiltinServer } from '@/mcp/builtinMcpServer';
import type { ModelInfo } from '../../utils/parseModelMentions';
import { isMultiModelSelectEnabled } from '@/config/featureFlags';
import { inferCapabilities, inferInputContextBudget } from '@/utils/modelCapabilities';
import { deriveContextWindowUsage } from './contextWindowUsage';
import { useSessionUsageSummary } from './useSessionUsageSummary';
import { findActiveCompactionInfo, type ContextCompactionInfo } from './contextCompactionInfo';
import {
  compactionReasonI18nKey,
  normalizeCompactSessionResponse,
} from '../../utils/compactionFeedback';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { APP_EVENTS, dispatchAppEvent } from '@/events/app';
import { setPendingSettingsTab } from '@/utils/pendingSettingsTab';
import { isAvailableChatModel, type ChatModelEligibilityInput } from '@/utils/chatModelEligibility';
import { resolveDistinctModelDisplayLabel } from '@/utils/modelDisplayLabel';
import {
  coerceReasoningLevel,
  type ReasoningLevel,
} from '@/utils/reasoning';
import { resolveReasoningControl } from '@/utils/reasoning';
import { MAX_TOKENS_DEFAULT, MAX_TOKENS_LIMIT } from '@/features/chat/core/constants';

/**
 * InputBarV2 - V2 输入栏入口组件
 *
 * @example
 * ```tsx
 * import { InputBarV2 } from '@/features/chat/components/input-bar';
 * import { useChatStore } from '@/features/chat/core/store';
 *
 * function ChatView() {
 *   const store = useChatStore();
 *   return <InputBarV2 store={store} />;
 * }
 * ```
 */
/**
 * 🔧 聚合选择器返回类型
 * 合并多个 useStore 订阅为单个，使用 shallow 比较避免多次重渲染
 */
interface AggregatedStoreState {
  mode: string;
  inputValue: string;
  enableThinking: boolean;
  modelId: string;
  modelDisplayName?: string;
  modelIdPinnedByUser?: boolean;
  model2OverrideId: string | null;
  maxTokens: number;
  contextLimit?: number;
  reasoningEffort?: string;
  thinkingBudget?: number;
  modelRetryTarget: string | null;
  setChatParams: (params: any) => void;
}

interface ModelProfileDisplayRecord {
  id: string;
  label?: string;
  model?: string;
  vendorId?: string;
  reasoningEffort?: string;
}

// 值 → i18n 键后缀（chatV2:inputBar.thinkingDepth.*）。
// 统一五档后所有渠道共用同一张表：档位可用性由后端能力表映射，
// 前端不再按 kind 裁剪标签集合。
const THINKING_DEPTH_LABEL_KEYS: Record<ReasoningLevel, string> = {
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
};

const THINKING_DEPTH_LABEL_FALLBACKS: Record<string, string> = {
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '超高',
};

function getThinkingDepthLabel(value: ReasoningLevel | undefined, t: TFunction): string {
  if (!value) return t('chatV2:inputBar.thinkingOn');
  const keySuffix = THINKING_DEPTH_LABEL_KEYS[value];
  if (!keySuffix) return value;
  return t(
    `chatV2:inputBar.thinkingDepth.${keySuffix}`,
    THINKING_DEPTH_LABEL_FALLBACKS[keySuffix] ?? value
  );
}

function normalizeModelIdentity(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function matchesModelIdentity(model: ModelInfo, candidates: unknown[]): boolean {
  const normalizedCandidates = new Set(candidates.map(normalizeModelIdentity).filter(Boolean));
  if (normalizedCandidates.size === 0) return false;

  // 候选中包含 config ID 时严格按 ID 匹配，避免同名模型跨供应商误匹配
  if (normalizedCandidates.has(normalizeModelIdentity(model.id))) return true;

  // 无 config ID 匹配时才回退到名称/别名模糊匹配
  const aliases = Array.isArray(model.aliases) ? model.aliases : [];
  return [model.model, model.name, ...aliases].some((value) =>
    normalizedCandidates.has(normalizeModelIdentity(value))
  );
}

function getModelDisplayLabel(
  model: ModelInfo | undefined,
  siblings?: readonly ModelInfo[],
): string | undefined {
  return (
    resolveDistinctModelDisplayLabel(model, siblings) ||
    model?.model ||
    model?.name ||
    (!looksLikeInternalModelConfigId(model?.id) ? model?.id : undefined) ||
    undefined
  );
}

function looksLikeInternalModelConfigId(value: string | undefined): boolean {
  if (!value) return false;
  return /^builtin-[a-z0-9_-]+$/i.test(value) || /^vm_\d+(?:_[a-z0-9-]+)*$/i.test(value);
}

function resolveStoredModelDisplayName(
  modelId: string | undefined,
  modelDisplayName: string | undefined,
  profileDisplayMap: Map<string, string>
): string | undefined {
  const normalizedDisplayName = typeof modelDisplayName === 'string' ? modelDisplayName.trim() : '';
  const normalizedModelId = typeof modelId === 'string' ? modelId.trim() : '';
  const mappedDisplayName = normalizedModelId ? profileDisplayMap.get(normalizedModelId) : undefined;

  if (normalizedDisplayName) {
    const shouldReplaceStoredDisplayName =
      normalizedDisplayName === normalizedModelId ||
      looksLikeInternalModelConfigId(normalizedDisplayName);
    if (!shouldReplaceStoredDisplayName) {
      return normalizedDisplayName;
    }
    return mappedDisplayName || undefined;
  }

  return mappedDisplayName || undefined;
}

function getModelProviderLabel(model: ModelInfo | undefined): string | undefined {
  return (
    getModelStringField(model, 'vendorName') ||
    getModelStringField(model, 'providerName') ||
    getModelStringField(model, 'provider') ||
    getModelStringField(model, 'providerScope') ||
    getModelStringField(model, 'providerType')
  );
}

function getModelStringField(model: ModelInfo | undefined, key: string): string | undefined {
  const value = model?.[key];
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function getModelBooleanField(model: ModelInfo | undefined, key: string): boolean | undefined {
  const value = model?.[key];
  return typeof value === 'boolean' ? value : undefined;
}

function resolveModelReasoningSupport(model: ModelInfo | undefined): boolean {
  if (!model) {
    return true;
  }

  const isReasoning = getModelBooleanField(model, 'isReasoning');
  const supportsReasoning = getModelBooleanField(model, 'supportsReasoning');
  if (isReasoning === true || supportsReasoning === true) {
    return true;
  }
  if (isReasoning === false && supportsReasoning === false) {
    return false;
  }

  return inferCapabilities({
    id: model.model || model.id,
    name: model.name,
    providerScope: getModelStringField(model, 'providerScope'),
  }).supportsReasoning;
}

function getManualPinnedSkillIds(
  skillStateJson: string | null | undefined,
  fallbackActiveSkillIds: string[]
): string[] {
  if (!skillStateJson) {
    return fallbackActiveSkillIds.filter(
      (skillId): skillId is string => typeof skillId === 'string' && skillId.length > 0
    );
  }

  try {
    const parsed = JSON.parse(skillStateJson) as { manualPinnedSkillIds?: unknown };
    if (Array.isArray(parsed?.manualPinnedSkillIds)) {
      return parsed.manualPinnedSkillIds.filter(
        (skillId): skillId is string => typeof skillId === 'string' && skillId.length > 0
      );
    }
  } catch {
    return fallbackActiveSkillIds.filter(
      (skillId): skillId is string => typeof skillId === 'string' && skillId.length > 0
    );
  }

  return [];
}

function getSentTextToSuppress(state: {
  messageOrder?: readonly string[];
  messageMap?: ReadonlyMap<string, { role?: string; blockIds?: readonly string[]; timestamp?: number }>;
  blocks?: ReadonlyMap<string, { type?: string; content?: string }>;
  queuedMessages?: readonly { createdAt: number }[];
  unsentDrafts?: readonly { createdAt: number }[];
}): string | null {
  const messageOrder = Array.isArray(state.messageOrder) ? state.messageOrder : [];
  if (messageOrder.length === 0 || !(state.messageMap instanceof Map) || !(state.blocks instanceof Map)) {
    return null;
  }
  const scanFloor = Math.max(0, messageOrder.length - 30);
  for (let i = messageOrder.length - 1; i >= scanFloor; i -= 1) {
    const message = state.messageMap.get(messageOrder[i]);
    if (message?.role !== 'user') continue;
    // 后续入队时已同步清过输入草稿。此后重新输入相同正文也属于新的草稿。
    const sentAt = message.timestamp;
    if (sentAt && (state.queuedMessages?.some(item => item.createdAt > sentAt) ||
        state.unsentDrafts?.some(item => item.createdAt > sentAt))) return null;
    const text = (message.blockIds ?? [])
      .map((blockId) => state.blocks?.get(blockId))
      .filter((block) => block?.type === 'content' && typeof block.content === 'string')
      .map((block) => block!.content!)
      .join('\n')
      .trim();
    return text || null;
  }
  return null;
}

export const InputBarV2: React.FC<InputBarV2Props> = memo(
  ({ store, placeholder, sendShortcut, leftAccessory, extraButtonsRight, inputToolSlot, composerInlinePanel, className, autoFocus, onFilesUpload, textbookOpen, onTextbookToggle, availableModels }) => {
    const { t } = useTranslation(['chatV2', 'agentMesh']);
    const { recentModels, recordSelection } = useRecentChatModels(availableModels ?? []);
    // 🔧 订阅合并：使用单个聚合选择器 + shallow 比较，避免多次重渲染
    const {
      sessionId,
      isDataLoaded,
      latestPersistedUserText,
      mode,
      inputValue,
      enableThinking,
      modelId,
      modelDisplayName,
      modelIdPinnedByUser,
      model2OverrideId,
      maxTokens,
      contextLimit,
      reasoningEffort,
      thinkingBudget,
      lastAssistantUsage,
      contextUsageOverride,
      compactionInProgress,
      modelRetryTarget,
      setChatParams,
      // ★ Skills 系统（多选模式）
      activeSkillIds,
      skillStateJson,
      activateSkill,
      deactivateSkill,
      // 🔧 P1-27: 上下文引用
      pendingContextRefs,
      removeContextRef,
      clearContextRefs,
      // 🆕 工具审批请求
      pendingApprovalRequest,
      permissionPreset,
      setPermissionPreset,
      authorityMode,
      goal,
      knowledgeBaseProactive,
      ragEnabled,
      webSearchEnabled,
      setFeature,
    } = useStore(
      store,
      useShallow((s) => {
        const featureFlags = resolveSessionFeatureFlags(s);
        return {
          sessionId: s.sessionId,
          isDataLoaded: s.isDataLoaded,
          latestPersistedUserText:
            s.isDataLoaded === false ? null : getSentTextToSuppress(s),
          mode: s.mode,
          inputValue: s.inputValue,
          enableThinking: s.chatParams.enableThinking,
          modelId: s.chatParams.modelId,
          modelDisplayName: s.chatParams.modelDisplayName,
          modelIdPinnedByUser: s.chatParams.modelIdPinnedByUser,
          model2OverrideId: s.chatParams.model2OverrideId ?? null,
          maxTokens: s.chatParams.maxTokens,
          contextLimit: s.chatParams.contextLimit,
          reasoningEffort: s.chatParams.reasoningEffort,
          thinkingBudget: s.chatParams.thinkingBudget,
          lastAssistantUsage: (() => {
            const messageOrder = Array.isArray(s.messageOrder) ? s.messageOrder : [];
            const messageMap = s.messageMap instanceof Map ? s.messageMap : new Map();
            // ★ 性能：selector 在流式期间每次 store flush 都会执行；
            // 倒序扫描封顶 30 条——带 usage 的助手消息几乎总在末尾，
            // 避免长会话（数百条）时每 32ms 全量倒扫
            const scanFloor = Math.max(0, messageOrder.length - 30);
            for (let i = messageOrder.length - 1; i >= scanFloor; i -= 1) {
              const message = messageMap.get(messageOrder[i]);
              if (message?.role === 'assistant' && message._meta?.usage) {
                return message._meta.usage;
              }
            }
            return undefined;
          })(),
          contextUsageOverride: s.contextUsageOverride,
          compactionInProgress: s.compactionInProgress,
          modelRetryTarget: s.modelRetryTarget,
          setChatParams: s.setChatParams,
          // ★ 2026-01 改造：Anki 工具已迁移到内置 MCP 服务器，移除 enableAnkiTools
          // ☆ Skills 系统（多选模式）
          activeSkillIds: s.activeSkillIds,
          skillStateJson: s.skillStateJson,
          activateSkill: s.activateSkill,
          deactivateSkill: s.deactivateSkill,
          // 🔧 P1-27: 上下文引用列表
          pendingContextRefs: s.pendingContextRefs,
          removeContextRef: s.removeContextRef,
          clearContextRefs: s.clearContextRefs,
          // 🆕 阻塞交互请求
          pendingApprovalRequest: s.pendingBlockingInteraction,
          permissionPreset: s.permissionPreset ?? 'relaxed',
          setPermissionPreset: s.setPermissionPreset,
          authorityMode: s.authorityMode ?? 'ask',
          goal: s.goal ?? null,
          // 🆕 知识库主动检索开关（features 与 messageMap 同理做 Map 防御，
          // 恢复/测试路径可能给到普通对象）
          knowledgeBaseProactive:
            s.features instanceof Map ? (s.features.get('kbProactive') ?? false) : false,
          ragEnabled: featureFlags.ragEnabled,
          webSearchEnabled: featureFlags.webSearchEnabled,
          setFeature: s.setFeature,
        };
      })
    );

    // 🆕 知识库主动检索 / 知识库检索 / 联网搜索开关（持久化到会话 features）
    const handleKnowledgeBaseProactiveChange = useCallback(
      (enabled: boolean) => setFeature('kbProactive', enabled),
      [setFeature],
    );
    const handleRagEnabledChange = useCallback(
      (enabled: boolean) => setFeature('rag', enabled),
      [setFeature],
    );
    const handleWebSearchEnabledChange = useCallback(
      (enabled: boolean) => setFeature('webSearch', enabled),
      [setFeature],
    );

    // 全局默认对话模型 config ID（未固定会话的生效模型）
    const [globalDefaultModelId, setGlobalDefaultModelId] = useState<string | null>();
    useEffect(() => {
      let cancelled = false;
      const fetchDefault = async () => {
        try {
          const assignments = await invoke<{ model2_config_id?: string | null }>('get_model_assignments');
          if (!cancelled) {
            setGlobalDefaultModelId(assignments?.model2_config_id ?? null);
          }
        } catch {
          if (!cancelled) setGlobalDefaultModelId(null);
        }
      };
      void fetchDefault();
      const handler = () => { void fetchDefault(); };
      window.addEventListener('model_assignments_changed', handler);
      return () => {
        cancelled = true;
        window.removeEventListener('model_assignments_changed', handler);
      };
    }, []);

    // ★ U01：检测当前是否完全未配置可用对话模型 / API Key，用于输入栏友好引导横幅
    const [hasNoConfiguredModel, setHasNoConfiguredModel] = useState(false);
    useEffect(() => {
      if (availableModels && availableModels.length > 0) {
        setHasNoConfiguredModel(false);
        return;
      }
      let cancelled = false;
      const checkConfiguredModels = async () => {
        try {
          const configs = await invoke<unknown>('get_api_configurations');
          if (cancelled || !Array.isArray(configs)) return;
          const hasEligibleChatModel = configs.some((item) => {
            if (!item || typeof item !== 'object') return false;
            const cfg = item as ChatModelEligibilityInput & { isBuiltin?: boolean };
            if (!isAvailableChatModel(cfg)) return false;
            if (cfg.isBuiltin && cfg.enabled !== true) return false;
            return true;
          });
          setHasNoConfiguredModel(!hasEligibleChatModel);
        } catch {
          // 无法读取配置时不误报缺失
        }
      };
      void checkConfiguredModels();
      const handleConfigChanged = () => {
        void checkConfiguredModels();
      };
      window.addEventListener('api_configurations_changed', handleConfigChanged);
      window.addEventListener('model_assignments_changed', handleConfigChanged);
      return () => {
        cancelled = true;
        window.removeEventListener('api_configurations_changed', handleConfigChanged);
        window.removeEventListener('model_assignments_changed', handleConfigChanged);
      };
    }, [availableModels]);

    const missingApiKey =
      hasNoConfiguredModel && (!availableModels || availableModels.length === 0);

    const handleOpenApiSettings = useCallback(() => {
      setPendingSettingsTab('apis');
      dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_TAB, { tabName: 'settings' });
      dispatchAppEvent(APP_EVENTS.SETTINGS_NAVIGATE_TAB, { tab: 'apis' });
    }, []);

    // 未固定会话的生效模型 config ID：全局默认 > 空
    const effectiveUnpinnedModelId = modelIdPinnedByUser ? modelId : (globalDefaultModelId ?? modelId);

    // 🆕 队列模式设置（来自本地存储）
    const queueSettings = useQueueSettings();

    // 🔧 从 DialogControlContext 获取 MCP 选中状态、可用服务器列表和清除方法
    const { availableMcpServers, selectedMcpServers, setSelectedMcpServers } = useDialogControl();

    // 🔧 计算非内置服务器的数量（只有内置服务器时不显示气泡数字）
    const nonBuiltinMcpServerCount = useMemo(() => {
      return selectedMcpServers.filter(id => !isBuiltinServer(id)).length;
    }, [selectedMcpServers]);

    // 🔧 是否存在任何非内置 MCP 服务器（可用列表或已选列表里有都算）
    // 用途：用户从未在设置里配置任何非内置 MCP 服务器时，隐藏 chat 栏的扳手按钮，
    // 减少新用户首屏的工具栏噪音；built-in server 一直自动启用，无 UI 也不影响行为。
    const hasAnyNonBuiltinMcp = useMemo(() => {
      return (
        availableMcpServers.some(s => !isBuiltinServer(s.id)) ||
        selectedMcpServers.some(id => !isBuiltinServer(id))
      );
    }, [availableMcpServers, selectedMcpServers]);
    
    // 🔧 清除所有选中的 MCP 服务器
    const handleClearMcpServers = useCallback(() => {
      setSelectedMcpServers([]);
    }, [setSelectedMcpServers]);

    // 🔧 订阅工具调用加载的技能状态
    const { loadedSkillIds } = useLoadedSkills(sessionId);
    const hasLoadedSkills = loadedSkillIds.size > 0;

    // ★ PDF 页码引用（精准提问）
    const {
      pageRefs: pdfPageRefs,
      clearPageRefs: clearPdfPageRefs,
      removePageRef: removePdfPageRef,
      buildRefTags: buildPdfRefTags,
      getSelectedPagesContext,
      hasPageRefs: hasPdfPageRefs,
    } = usePdfPageRefs(sessionId, store);

    // 🔧 会话切换检测：用于通知子组件重置状态
    const prevSessionIdRef = useRef(sessionId);
    const [sessionSwitchKey, setSessionSwitchKey] = useState(0);
    
    React.useEffect(() => {
      if (prevSessionIdRef.current !== sessionId) {
        prevSessionIdRef.current = sessionId;
        // 会话切换时增加 key，触发子组件重置
        setSessionSwitchKey((k) => k + 1);
      }
    }, [sessionId]);

    // ★ 会话级 composer 草稿：sessionStorage keyed by sessionId。
    // 切换会话/视图后回到本会话时恢复未发送草稿；发送后 inputValue 置空 → 自动清除。
    // 只存文本，不存附件二进制（附件由 Store/VFS 管理）。
    //
    // 首次发送后 empty→docked 会重新挂载。提交会同步清掉本轮缓存，
    // 流式期间新写入的 LRU 属于下一条，不能随上一轮的状态一起丢弃。
    const draftStorageKey = composerDraftStorageKey(sessionId);
    const restoredDraftRef = useRef<{ key: string; store: typeof store } | null>(null);

    // An explicit clear wins before the child restores paste chips and cached text.
    React.useLayoutEffect(() => {
      if (!sessionId || isDataLoaded === false) return;
      const state = store.getState();
      if (!state.inputValueDirty || state.inputValue) return;
      const lru = getGlobalSessionDraftLru();
      const draft = lru?.getDraft(sessionId);
      writeComposerDraft(sessionId, '');
      if (draft?.pastedPills.length) lru?.saveDraft(sessionId, { ...draft, text: '' });
      else lru?.deleteDraft(sessionId);
    }, [sessionId, store, isDataLoaded]);

    useEffect(() => {
      if (!draftStorageKey) return;
      // 刷新/首次加载期间等待后端会话历史落位再恢复本地草稿，
      // 防止抢跑写入 inputValueDirty 并把已发送的 RAG 提问复活到输入框
      if (isDataLoaded === false) return;
      if (restoredDraftRef.current?.key === draftStorageKey && restoredDraftRef.current.store === store) return;
      restoredDraftRef.current = { key: draftStorageKey, store };
      const state = store.getState();
      const sessionDraftLru = getGlobalSessionDraftLru();
      const lruDraft = sessionId ? sessionDraftLru?.getDraft(sessionId) ?? null : null;
      const latestSentUserText = getSentTextToSuppress(state);
      // 重连已有回复时，宿主上次保存可能失败。用已加载的历史排除已发正文，
      // 同标签页的新稿优先于宿主快照，但不覆盖当前编辑器的实时输入。
      if (state.inputValueDirty) return;
      const preferLocalDraft = (state.sessionStatus === 'streaming' || state.sessionStatus === 'idle') && !!state.messageOrder?.length;
      const restoredText = preferLocalDraft
        ? readComposerDraft(sessionId) || lruDraft?.text
        : lruDraft?.text ?? restoreComposerDraftIfSafe(sessionId, state.inputValue, state.sessionStatus);
      if (!lruDraft?.pastedPills.length && restoredText && latestSentUserText && restoredText.trim() === latestSentUserText) {
        clearComposerDraft(sessionId);
        if (sessionId) sessionDraftLru?.deleteDraft(sessionId);
        return;
      }
      if (restoredText && restoredText !== state.inputValue && (!state.inputValue || preferLocalDraft)) {
        state.setInputValue(restoredText);
      }
      if (restoredText && sessionId && !lruDraft) {
        sessionDraftLru?.saveDraft(sessionId, {
          text: restoredText,
          attachments: [],
          pastedPills: [],
        });
      }
    }, [draftStorageKey, isDataLoaded, sessionId, store]);

    useEffect(() => {
      if (!draftStorageKey) return;
      // 恢复动作尚未执行前不要用空值覆盖已存草稿
      if (restoredDraftRef.current?.key !== draftStorageKey || restoredDraftRef.current.store !== store) return;
      const liveInput = store.getState().inputValue;
      const effectiveInput = inputValue || liveInput;
      // 清空必须同步：empty→docked remount 发生在同一轮 commit，等 300ms 会丢竞态
      if (!effectiveInput) {
        const lruDraft = sessionId ? getGlobalSessionDraftLru()?.getDraft(sessionId) ?? null : null;
        if (lruDraft?.pastedPills.length) {
          writeComposerDraft(sessionId, '');
        } else if (!lruDraft?.text) {
          clearComposerDraft(sessionId);
        }
        return;
      }
      const save = () => {
        const latest = store.getState();
        if (latest.sessionId === sessionId && latest.inputValue === effectiveInput) {
          writeComposerDraft(sessionId, effectiveInput);
        }
      };
      const timer = window.setTimeout(save, 300);
      return () => {
        window.clearTimeout(timer);
        // 切屏或卸载时补齐最后一次输入。继续打字或已移交的旧值不会写回。
        save();
      };
    }, [draftStorageKey, inputValue, sessionId, store]);

    const handleContextRefCreated = useCallback((payload: { contextRef: { resourceId: string; hash: string; typeId: string }; attachmentId: string }) => {
      const state = store.getState();
      const attachmentStillExists = state.attachments.some((attachment) => attachment.id === payload.attachmentId);
      if (!attachmentStillExists) {
        console.warn('[InputBarV2] Drop stale context ref creation after attachment removed:', payload);
        return;
      }
      state.addContextRef(payload.contextRef);
    }, [store]);

    const currentModelInfo = useMemo(
      // 未固定会话：用全局默认 config ID 精确匹配，避免同名模型跨供应商误匹配
      // 已固定会话：用会话持久化的 modelId 精确匹配
      () => availableModels?.find((model) => model.id === effectiveUnpinnedModelId),
      [availableModels, effectiveUnpinnedModelId]
    );

    const runtimeOverrideModelInfo = useMemo(
      () =>
        model2OverrideId
          ? availableModels?.find((model) => matchesModelIdentity(model, [model2OverrideId]))
          : undefined,
      [availableModels, model2OverrideId]
    );
    const activeRuntimeModelInfo = model2OverrideId ? runtimeOverrideModelInfo : currentModelInfo;
    // An unpinned composer remounts on the first send. Its default is unresolved
    // until get_model_assignments finishes. Only a resolved change revokes sharing.
    const desktopModelLoading = !modelIdPinnedByUser && !model2OverrideId && globalDefaultModelId === undefined;

    const contextUsageLimitTokens = useMemo(() => {
      const inferredModelMaxOutput =
        typeof activeRuntimeModelInfo?.maxOutputTokens === 'number' && Number.isFinite(activeRuntimeModelInfo.maxOutputTokens)
          ? activeRuntimeModelInfo.maxOutputTokens
          : undefined;
      const providerScope = typeof activeRuntimeModelInfo?.providerScope === 'string'
        ? activeRuntimeModelInfo.providerScope
        : undefined;
      const configContextWindow =
        typeof activeRuntimeModelInfo?.contextWindow === 'number' && Number.isFinite(activeRuntimeModelInfo.contextWindow)
          ? activeRuntimeModelInfo.contextWindow
          : undefined;
      const effectiveModelId = model2OverrideId || effectiveUnpinnedModelId;
      const effectiveModelDisplayName = model2OverrideId ? undefined : modelDisplayName;

      return inferInputContextBudget({
        modelLike: {
          id: activeRuntimeModelInfo?.model ?? effectiveModelDisplayName ?? effectiveModelId,
          name: activeRuntimeModelInfo?.name ?? effectiveModelDisplayName ?? effectiveModelId,
          providerScope,
        },
        userContextLimit: contextLimit,
        maxOutputTokens: Math.max(maxTokens || 0, inferredModelMaxOutput || 0),
        configContextWindow,
      });
    }, [
      activeRuntimeModelInfo?.contextWindow,
      activeRuntimeModelInfo?.maxOutputTokens,
      activeRuntimeModelInfo?.model,
      activeRuntimeModelInfo?.name,
      activeRuntimeModelInfo?.providerScope,
      contextLimit,
      maxTokens,
      model2OverrideId,
      modelDisplayName,
      effectiveUnpinnedModelId,
    ]);

    // 🆕 压缩完成瞬间优先用后端下发的覆盖值渲染水位环；
    // 下一轮真实 usage 到达时 eventBridge 会清除覆盖，回到精确数据源
    const effectiveLastAssistantUsage = useMemo(() => {
      if (
        contextUsageOverride &&
        contextUsageOverride.sessionId === sessionId &&
        contextUsageOverride.tokensAfter > 0
      ) {
        return {
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: contextUsageOverride.tokensAfter,
          lastRoundPromptTokens: contextUsageOverride.tokensAfter,
          source: 'heuristic' as const,
        };
      }
      return lastAssistantUsage;
    }, [contextUsageOverride, sessionId, lastAssistantUsage]);
    const contextWindowUsage = useMemo(
      () => deriveContextWindowUsage(effectiveLastAssistantUsage, contextUsageLimitTokens),
      [contextUsageLimitTokens, effectiveLastAssistantUsage]
    );
    const [isManualCompactingContext, setIsCompactingContext] = useState(false);
    const isCompactingContext = isManualCompactingContext || compactionInProgress === true;
    const [compactContextStatus, setCompactContextStatus] = useState<
      'success' | 'not-needed' | 'skipped' | 'error' | null
    >(null);
    const compactionPendingRef = useRef<Set<string>>(new Set());
    useEffect(() => {
      setIsCompactingContext(Boolean(sessionId && compactionPendingRef.current.has(sessionId)));
      setCompactContextStatus(null);
    }, [sessionId]);
    // ★ 1.2 本会话累计用量（每轮回复结束后刷新）
    const sessionUsage = useSessionUsageSummary(sessionId, lastAssistantUsage);

    const runtimeModelSupportsReasoning = useMemo(
      () => resolveModelReasoningSupport(activeRuntimeModelInfo),
      [activeRuntimeModelInfo]
    );

    const thinkingControl = useMemo(
      () =>
        resolveReasoningControl({
          model: activeRuntimeModelInfo?.model ?? model2OverrideId ?? modelDisplayName ?? effectiveUnpinnedModelId,
          modelId: activeRuntimeModelInfo?.id ?? model2OverrideId ?? effectiveUnpinnedModelId,
          adapterId: activeRuntimeModelInfo?.resolvedAdapterId as string | undefined,
          providerType: activeRuntimeModelInfo?.providerType,
          providerScope: activeRuntimeModelInfo?.providerScope,
          baseUrl: activeRuntimeModelInfo?.baseUrl,
          supportsReasoning: runtimeModelSupportsReasoning,
        }),
      [
        activeRuntimeModelInfo?.model,
        activeRuntimeModelInfo?.id,
        activeRuntimeModelInfo?.resolvedAdapterId,
        activeRuntimeModelInfo?.providerType,
        activeRuntimeModelInfo?.providerScope,
        activeRuntimeModelInfo?.baseUrl,
        runtimeModelSupportsReasoning,
        model2OverrideId,
        modelDisplayName,
        effectiveUnpinnedModelId,
      ]
    );

    const effectiveEnableThinking = runtimeModelSupportsReasoning && enableThinking;
    const effectiveReasoningEffort = reasoningEffort ?? (activeRuntimeModelInfo?.reasoningEffort as string | undefined);
    const effectiveThinkingBudget = thinkingBudget ?? (activeRuntimeModelInfo?.thinkingBudget as number | undefined);
    const normalizedThinkingSelection = useMemo(() => {
      // 统一五档：档位只做「合法性归一」（未知值丢弃），不做能力裁剪——
      // 该模型是否支持该档由后端能力表映射。强制思考模型（canDisable=false）
      // 永远按开启状态展示。
      const enableThinkingValue = thinkingControl.canDisable ? effectiveEnableThinking : true;
      if (!enableThinkingValue) {
        return {
          enableThinking: false,
          reasoningEffort: undefined,
          thinkingBudget: effectiveThinkingBudget,
        };
      }
      // 用户未显式选档时回落到渠道默认档（用于状态标签展示）。
      // 实际发送值仍由后端按模型能力就近映射，此处不影响请求正确性。
      const level =
        coerceReasoningLevel(effectiveReasoningEffort) ?? thinkingControl.defaultValue;
      return {
        enableThinking: true,
        reasoningEffort: level,
        thinkingBudget: effectiveThinkingBudget,
      };
    }, [
      thinkingControl.canDisable,
      thinkingControl.defaultValue,
      effectiveEnableThinking,
      effectiveReasoningEffort,
      effectiveThinkingBudget,
    ]);
    const runtimeDepthIsSet = reasoningEffort !== undefined || thinkingBudget !== undefined;

    useEffect(() => {
      if (!runtimeModelSupportsReasoning) {
        if (!enableThinking && reasoningEffort === undefined && thinkingBudget === undefined) return;

        setChatParams({
          enableThinking: false,
          reasoningEffort: undefined,
          thinkingBudget: undefined,
        });
        return;
      }

      if (
        !runtimeDepthIsSet &&
        thinkingControl.kind !== 'toggle-only' &&
        (thinkingControl.canDisable || enableThinking)
      ) return;

      const nextEnableThinking = normalizedThinkingSelection.enableThinking;
      const nextReasoningEffort = normalizedThinkingSelection.reasoningEffort;
      const nextThinkingBudget = normalizedThinkingSelection.thinkingBudget;
      if (
        enableThinking === nextEnableThinking &&
        reasoningEffort === nextReasoningEffort &&
        thinkingBudget === nextThinkingBudget
      ) return;

      setChatParams({
        enableThinking: nextEnableThinking,
        reasoningEffort: nextReasoningEffort,
        thinkingBudget: nextThinkingBudget,
      });
    }, [
      enableThinking,
      normalizedThinkingSelection.enableThinking,
      normalizedThinkingSelection.reasoningEffort,
      normalizedThinkingSelection.thinkingBudget,
      reasoningEffort,
      runtimeDepthIsSet,
      runtimeModelSupportsReasoning,
      setChatParams,
      thinkingBudget,
      thinkingControl.canDisable,
      thinkingControl.kind,
    ]);

    // 方案 E：会话最大输出跟随模型 —— 模型切换且用户未手动调整 maxTokens 时，
    // 取注册表推断的模型最大输出（受 maxTokensLimit 夹紧）。用户一旦手调
    //（当前值 != 上一次自动应用值且 != 全局默认 32768），不再自动改写。
    const lastAutoMaxTokensRef = useRef<{ modelKey: string; value: number } | null>(null);
    useEffect(() => {
      const modelKey =
        activeRuntimeModelInfo?.id ?? model2OverrideId ?? effectiveUnpinnedModelId ?? '';
      if (!modelKey) return;
      const modelMax =
        typeof activeRuntimeModelInfo?.maxOutputTokens === 'number' && activeRuntimeModelInfo.maxOutputTokens > 0
          ? activeRuntimeModelInfo.maxOutputTokens
          : undefined;
      if (!modelMax) return;
      const current = store.getState().chatParams.maxTokens;
      const prevApplied = lastAutoMaxTokensRef.current;
      const untouched =
        prevApplied === null
          ? current === MAX_TOKENS_DEFAULT
          : prevApplied.modelKey === modelKey || current === prevApplied.value || current === MAX_TOKENS_DEFAULT;
      if (!untouched) return;
      const clamped = Math.min(modelMax, MAX_TOKENS_LIMIT);
      if (clamped > 0 && current !== clamped) {
        lastAutoMaxTokensRef.current = { modelKey, value: clamped };
        setChatParams({ maxTokens: clamped });
      } else if (prevApplied?.modelKey !== modelKey) {
        lastAutoMaxTokensRef.current = { modelKey, value: current };
      }
    }, [
      activeRuntimeModelInfo?.id,
      activeRuntimeModelInfo?.maxOutputTokens,
      model2OverrideId,
      effectiveUnpinnedModelId,
      setChatParams,
      store,
    ]);

    // 切换推理模式回调（使用 store.getState 避免闭包陈旧）
    const handleToggleThinking = useCallback(() => {
      const state = store.getState();
      if (state.chatParams.enableThinking && !thinkingControl.canDisable) return;
      if (state.chatParams.enableThinking) {
        state.setChatParams({
          enableThinking: false,
          reasoningEffort: undefined,
          thinkingBudget: undefined,
        });
      } else {
        state.setChatParams({ enableThinking: true });
      }
    }, [store, thinkingControl.canDisable]);

    const handleSetThinkingDepth = useCallback(
      (value: ReasoningLevel | 'off') => {
        if (!runtimeModelSupportsReasoning) {
          store.getState().setChatParams({
            enableThinking: false,
            reasoningEffort: undefined,
            thinkingBudget: undefined,
          });
          return;
        }

        if (value === 'off') {
          if (!thinkingControl.canDisable) return;
          store.getState().setChatParams({
            enableThinking: false,
            reasoningEffort: undefined,
            thinkingBudget: undefined,
          });
          return;
        }

        // 统一五档：前端只记录用户选择的档位原值，不做任何映射。
        // 该档位对该模型是否可用、需要吸附到哪一档，全部由后端的档位能力表
        // （resources/registries/reasoning-level-registry.json）在请求前完成。历史上前端
        // 在此处做过 max→xhigh 等改写，与后端归一表构成双份映射并相互漂移。
        store.getState().setChatParams({
          enableThinking: true,
          reasoningEffort: value,
          // budget 仅作为未开放 reasoning_effort 的宿主/代际的兜底：
          // 由后端在未配置 effort 时决定是否发送，前端不再预先换算。
          thinkingBudget: undefined,
        });
      },
      [store, thinkingControl.canDisable, runtimeModelSupportsReasoning]
    );

    const thinkingStateLabel = useMemo(() => {
      if (!runtimeModelSupportsReasoning) return t('chatV2:inputBar.thinkingState.unsupported');
      if (!effectiveEnableThinking) return t('chatV2:inputBar.thinkingState.off');
      const depthLabel = getThinkingDepthLabel(
        normalizedThinkingSelection.reasoningEffort as ReasoningLevel | undefined,
        t
      );
      return t('chatV2:inputBar.thinkingState.on', { depth: depthLabel });
    }, [effectiveEnableThinking, normalizedThinkingSelection.reasoningEffort, runtimeModelSupportsReasoning, t]);

    // ★ 2026-01 改造：Anki 工具已迁移到内置 MCP 服务器，移除 handleToggleAnkiTools
    // Anki 工具现在始终可用，无需单独开关

    // 获取模式插件（自动合并继承链）
    const modePlugin = useMemo(() => modeRegistry.getResolved(mode), [mode]);

    // 🔧 多选模型与智能体状态
    const [selectedModels, setSelectedModels] = useState<ModelInfo[]>([]);
    const [selectedAgents, setSelectedAgents] = useState<AgentMentionItem[]>([]);
    // 🆕 ModelPicker 模式：single 替换会话模型；compare 多选并行
    const [compareMode, setCompareMode] = useState(false);
    const [modelProfileDisplayMap, setModelProfileDisplayMap] = useState<Map<string, string>>(new Map());

    // 使用 ref 存储 selectedModels / selectedAgents，让回调能访问最新值
    const selectedModelsRef = useRef(selectedModels);
    selectedModelsRef.current = selectedModels;
    const selectedAgentsRef = useRef(selectedAgents);
    selectedAgentsRef.current = selectedAgents;

    const meshAgents = useAgentMeshStore((meshState) => meshState.agents);
    const meshHostConnected = useAgentMeshStore((meshState) => meshState.hostBridgeConnected);
    const activeSwarm = useAgentMeshStore((meshState) =>
      sessionId && meshState.swarmBySession[sessionId]?.status !== 'completed'
        ? (meshState.swarmBySession[sessionId] ?? null)
        : null,
    );
    const meshThreadsMap = useAgentMeshStore((meshState) => meshState.threads);
    const sessionThreadIds = useAgentMeshStore((meshState) =>
      sessionId ? meshState.sessionThreadOrder[sessionId] : undefined,
    );
    const activeExternalThread = useAgentMeshStore((meshState) =>
      selectActiveExternalThreadForSession(meshState, sessionId),
    );
    const selectedCliAgentId = useAgentMeshStore((meshState) =>
      selectSelectedCliForSession(meshState, sessionId),
    );
    const selectedCliModel = useAgentMeshStore((meshState) =>
      selectSelectedCliModelForSession(meshState, sessionId),
    );

    const installedExternalAgents = useMemo(
      () => meshAgents.filter((agent) => agent.driverKind !== 'builtin' && agent.installed),
      [meshAgents],
    );

    const selectedSessionCliAgent = useMemo(
      () =>
        selectedCliAgentId
          ? installedExternalAgents.find(
              (a) =>
                a.id === selectedCliAgentId ||
                normalizeAgentHandle(a.handle || a.id) === selectedCliAgentId,
            ) ?? null
          : null,
      [installedExternalAgents, selectedCliAgentId],
    );
    const selectedSessionCliAgentRef = useRef<DetectedMeshAgent | null>(selectedSessionCliAgent);
    selectedSessionCliAgentRef.current = selectedSessionCliAgent;

    const sessionMeshThreads = useMemo(() => {
      if (!sessionThreadIds || sessionThreadIds.length === 0) return [];
      return sessionThreadIds
        .map((id) => meshThreadsMap[id])
        .filter((item): item is NonNullable<typeof item> => Boolean(item));
    }, [meshThreadsMap, sessionThreadIds]);

    useEffect(() => {
      if (sessionId && (meshHostConnected || isAgentMeshHostConnected())) {
        void getSessionSnapshot(sessionId);
      }
    }, [meshHostConnected, sessionId]);

    useEffect(() => {
      setSelectedAgents([]);
      setSelectedModels([]);
      setCompareMode(false);
    }, [sessionId]);

    useEffect(() => {
      let active = true;
      void invoke<ModelProfileDisplayRecord[]>('get_model_profiles')
        .then((profiles) => {
          if (!active) return;
          const normalizedProfiles = (profiles || []).map((profile) => ({
            id: typeof profile.id === 'string' ? profile.id.trim() : '',
            name: typeof profile.label === 'string' ? profile.label.trim() : '',
            model: typeof profile.model === 'string' ? profile.model.trim() : '',
            vendorId: typeof profile.vendorId === 'string' ? profile.vendorId.trim() : undefined,
            reasoningEffort:
              typeof profile.reasoningEffort === 'string' ? profile.reasoningEffort.trim() : undefined,
          }));
          const displayMap = new Map<string, string>();
          normalizedProfiles.forEach((profile) => {
            if (!profile.id) return;
            const displayName =
              resolveDistinctModelDisplayLabel(profile, normalizedProfiles) ||
              profile.model ||
              profile.name ||
              (!looksLikeInternalModelConfigId(profile.id) ? profile.id : '');
            if (displayName) {
              displayMap.set(profile.id, displayName);
            }
          });
          setModelProfileDisplayMap(displayMap);
        })
        .catch(() => {
          if (active) {
            setModelProfileDisplayMap(new Map());
          }
        });
      return () => {
        active = false;
      };
    }, []);

    const resolvedStoredModelDisplayName = useMemo(() => {
      const effectiveModelId = model2OverrideId || modelId;
      return resolveStoredModelDisplayName(
        effectiveModelId ?? undefined,
        modelDisplayName,
        modelProfileDisplayMap
      );
    }, [model2OverrideId, modelDisplayName, modelId, modelProfileDisplayMap]);

    useEffect(() => {
      if (!resolvedStoredModelDisplayName) return;
      if ((modelDisplayName ?? '') === resolvedStoredModelDisplayName) return;
      setChatParams({ modelDisplayName: resolvedStoredModelDisplayName });
    }, [modelDisplayName, resolvedStoredModelDisplayName, setChatParams]);

    const runtimeCurrentModelId = selectedSessionCliAgent
      ? `${CLI_ENGINE_ID_PREFIX}${selectedSessionCliAgent.id}`
      : model2OverrideId;

    const runtimeModelLabel = useMemo(() => {
      if (selectedSessionCliAgent) {
        const baseName = resolveAgentDisplayName(
          selectedSessionCliAgent.id,
          selectedSessionCliAgent.name,
        );
        return selectedCliModel
          ? `${baseName} · ${formatCompactCliModelName(selectedCliModel)}`
          : baseName;
      }
      return (
        getModelDisplayLabel(runtimeOverrideModelInfo, availableModels) ||
        (model2OverrideId ? resolvedStoredModelDisplayName : undefined) ||
        (!looksLikeInternalModelConfigId(model2OverrideId) ? model2OverrideId : undefined) ||
        getModelDisplayLabel(currentModelInfo, availableModels) ||
        resolvedStoredModelDisplayName ||
        (!looksLikeInternalModelConfigId(effectiveUnpinnedModelId) ? effectiveUnpinnedModelId : undefined) ||
        undefined
      );
    }, [
      selectedSessionCliAgent,
      selectedCliModel,
      availableModels,
      currentModelInfo,
      model2OverrideId,
      effectiveUnpinnedModelId,
      resolvedStoredModelDisplayName,
      runtimeOverrideModelInfo,
    ]);
    const runtimeModelProviderLabel = useMemo(
      () =>
        selectedSessionCliAgent
          ? t('agentMesh:picker.localCodingCli', { defaultValue: '本地编程 CLI' })
          : getModelProviderLabel(activeRuntimeModelInfo),
      [activeRuntimeModelInfo, selectedSessionCliAgent, t]
    );
    const runtimeModelIconId = useMemo(() => {
      return (
        activeRuntimeModelInfo?.model ||
        activeRuntimeModelInfo?.name ||
        activeRuntimeModelInfo?.id ||
        runtimeModelLabel ||
        resolvedStoredModelDisplayName ||
        model2OverrideId ||
        effectiveUnpinnedModelId ||
        ''
      );
    }, [
      activeRuntimeModelInfo?.id,
      activeRuntimeModelInfo?.model,
      activeRuntimeModelInfo?.name,
      model2OverrideId,
      effectiveUnpinnedModelId,
      resolvedStoredModelDisplayName,
      runtimeModelLabel,
    ]);

    // 🚩 Feature Flag：关闭时仅允许单模型选中
    const multiModelSelectEnabled = isMultiModelSelectEnabled();

    // 选中模型回调
    const handleSelectModel = useCallback((model: ModelInfo) => {
      setSelectedModels(prev => {
        if (!multiModelSelectEnabled) {
          if (prev.length === 1 && prev[0].id === model.id) return prev;
          return [model];
        }
        if (prev.some(m => m.id === model.id)) return prev;
        return [...prev, model];
      });
    }, [multiModelSelectEnabled]);

    // 取消选中模型回调
    const handleDeselectModel = useCallback((modelId: string) => {
      setSelectedModels(prev => prev.filter(m => m.id !== modelId));
    }, []);

    // 清空所有选中模型
    const clearSelectedModels = useCallback(() => {
      setSelectedModels([]);
    }, []);

    // 选中智能体回调（始终允许多选以支持 2+ @agent 语义协同编排）
    const handleSelectAgent = useCallback((agent: AgentMentionItem) => {
      setSelectedAgents((prev) => {
        if (prev.some((item) => item.id === agent.id)) return prev;
        return [...prev, agent];
      });
    }, []);

    const handleDeselectAgent = useCallback((agentItemId: string) => {
      setSelectedAgents((prev) => prev.filter((item) => item.id !== agentItemId));
    }, []);

    const clearSelectedAgents = useCallback(() => {
      setSelectedAgents([]);
    }, []);

    // 🆕 对比模式 toggle：开启时维持 selectedModels；关闭时清空
    const handleCompareModeChange = useCallback((nextMode: ModelPickerMode) => {
      setCompareMode(nextMode === 'compare');
      if (nextMode === 'single') {
        setSelectedModels([]);
      }
    }, []);

    // 🆕 单选本地编程 CLI 引擎（T3-Code 风格：写入会话级 selectedCliBySession，不污染 LLM model2OverrideId）
    const handleSelectCliAgent = useCallback(
      (agentId: string, cliModel?: string | null) => {
        if (sessionId) {
          const meshActions = useAgentMeshStore.getState();
          meshActions.setSelectedCliForSession(sessionId, agentId);
          if (cliModel !== undefined) {
            meshActions.setSelectedCliModelForSession(sessionId, cliModel);
          }
        }
        setSelectedModels([]);
        setCompareMode(false);
        store.getState().setPanelState('model', false);
      },
      [sessionId, store],
    );

    const handleClearSessionCli = useCallback(() => {
      if (sessionId) {
        useAgentMeshStore.getState().setSelectedCliForSession(sessionId, null);
      }
    }, [sessionId]);

    // 🆕 单选模式：选中常规 LLM 即清除会话 CLI 引擎并替换会话模型、关闭面板
    const handlePickSingleModel = useCallback((model: ModelInfo) => {
      if (sessionId) {
        useAgentMeshStore.getState().setSelectedCliForSession(sessionId, null);
      }
      setChatParams({
        model2OverrideId: model.id,
        modelDisplayName:
          resolveDistinctModelDisplayLabel(model, availableModels) ||
          model.model ||
          model.name ||
          model.id,
      });
      recordSelection(model.id);
      setSelectedModels([]);
      setCompareMode(false);
      store.getState().setPanelState('model', false);
    }, [availableModels, recordSelection, sessionId, setChatParams, store]);

    // 🆕 对比/重试模式行点击：切换选中
    const handleToggleCompareModel = useCallback((model: ModelInfo) => {
      setSelectedModels(prev => {
        const existing = prev.findIndex(m => m.id === model.id);
        if (existing >= 0) {
          return prev.filter((_, i) => i !== existing);
        }
        if (!multiModelSelectEnabled) {
          return [model];
        }
        return [...prev, model];
      });
    }, [multiModelSelectEnabled]);

    // 🔧 重试模式：使用选中的模型重试指定消息
    const handleRetryWithModels = useCallback(async (modelIds: string[]) => {
      const { modelRetryTarget: retryMessageId, modelRetryFollowingIds, messageOrder } = store.getState();
      if (!retryMessageId || modelIds.length === 0) return;

      try {
        const index = messageOrder.indexOf(retryMessageId);
        if (index < 0 || !sameMessageIds(messageOrder.slice(index + 1), modelRetryFollowingIds ?? [])) {
          // 只有消息上的确认条能提供「另开分支」，范围变化时退回该入口。
          showGlobalNotification('warning', t('chatV2:messageItem.actions.retryRangeChanged'));
          return;
        }
        // 与正常发送路径保持一致：多模型时走 parallelModelIds，多变体并行重试
        if (multiModelSelectEnabled && modelIds.length >= 2) {
          store.getState().setPendingParallelModelIds(modelIds);
          recordSelection(modelIds);
          await store.getState().retryMessage(retryMessageId);
        } else {
          store.getState().setPendingParallelModelIds(null);
          recordSelection(modelIds);
          await store.getState().retryMessage(retryMessageId, modelIds[0]);
        }
      } finally {
        // 清理状态
        store.getState().setModelRetryTarget(null);
        store.getState().setPanelState('model', false);
        clearSelectedModels();
      }
    }, [store, clearSelectedModels, multiModelSelectEnabled, recordSelection, t]);

    // 🔧 面板关闭时清理重试状态
    const handleCloseModelPanel = useCallback(() => {
      // 先检查是否是重试模式，再清除状态
      const wasRetryMode = store.getState().modelRetryTarget !== null;
      store.getState().setModelRetryTarget(null);
      store.getState().setPanelState('model', false);
      // 如果是重试模式，清空选中的模型
      if (wasRetryMode) {
        clearSelectedModels();
      }
      // 关闭后重置对比模式（若未在 compare 中保留选择）
      if (selectedModelsRef.current.length === 0) {
        setCompareMode(false);
      }
    }, [store, clearSelectedModels]);

    // 构建 useInputBarV2 选项（多变体支持 + PDF 页码引用）
    const inputBarOptions = useMemo(() => {
      const opts: Parameters<typeof useInputBarV2>[1] = {};
      if (availableModels && availableModels.length > 0) opts.availableModels = availableModels;
      // 🔧 面板模式：传递获取/清空选中模型与智能体的回调
      opts.getSelectedModels = () => selectedModelsRef.current;
      opts.clearSelectedModels = clearSelectedModels;
      opts.getSelectedAgents = () => selectedAgentsRef.current;
      opts.clearSelectedAgents = clearSelectedAgents;
      opts.getSelectedSessionCli = () => selectedSessionCliAgentRef.current;
      // ★ PDF 页码引用
      opts.buildPdfRefTags = buildPdfRefTags;
      opts.getSelectedPagesContext = getSelectedPagesContext;
      opts.clearPdfPageRefs = clearPdfPageRefs;
      opts.onClearDraft = (sid) => {
        if (sid) getGlobalSessionDraftLru()?.deleteDraft(sid);
      };
      // 🆕 队列模式启用开关（控制 useInputBarV2 内部 submit 路由）
      opts.queueEnabled = queueSettings.queueEnabled;
      return opts;
    }, [availableModels, clearSelectedModels, clearSelectedAgents, buildPdfRefTags, getSelectedPagesContext, clearPdfPageRefs, queueSettings.queueEnabled]);

    // 从 Store 订阅状态和 Actions
    const {
      // 状态
      canSend,
      canSubmit,
      queueLength,
      canAbort,
      isStreaming,
      attachments,
      panelStates,
      // Actions
      setInputValue,
      sendMessage,
      steerMessage,
      abortStream,
      addAttachment,
      updateAttachment,
      removeAttachment,
      clearAttachments,
      setPanelState,
    } = useInputBarV2(store, inputBarOptions);

    // CLI version probes can create config files and start native helpers. A plain
    // chat should not launch them until the user needs the catalog or resumes a CLI.
    const needsCliCatalog = panelStates.model || Boolean(selectedCliAgentId || activeExternalThread);
    useEffect(() => {
      if (!needsCliCatalog || !(meshHostConnected || isAgentMeshHostConnected())) return;
      if (useAgentMeshStore.getState().agents.length === 0) void probeAgents();
    }, [meshHostConnected, needsCliCatalog]);

    useBrowserInputBridge({
      sessionId,
      store,
      addAttachment,
      setInputValue,
    });

    const {
      openTabs: openBrowserTabs,
      refreshBrowserTabs,
      attachBrowserTabById,
      attachAllBrowserTabs,
    } = useBrowserTabsAttachment({
      chatSessionId: sessionId,
      store,
      pendingContextRefs,
    });

    // 手动压缩上下文（放在 useInputBarV2 之后：依赖其解构出的 isStreaming）
    const handleCompactContext = useCallback(async (focusHint?: string) => {
      const targetSessionId = sessionId;
      const modelConfigId =
        model2OverrideId || activeRuntimeModelInfo?.id || currentModelInfo?.id || modelId;
      if (
        !targetSessionId || !modelConfigId || compactionPendingRef.current.has(targetSessionId) || isStreaming
        || store.getState().compactionInProgress
      ) return;
      compactionPendingRef.current.add(targetSessionId);
      setIsCompactingContext(true);
      setCompactContextStatus(null);
      showGlobalNotification(
        'info',
        t('chatV2:compaction.started'),
        t('chatV2:compaction.startedTitle'),
      );
      try {
        // 契约：新版返回 { status, reason? }；联调期间可能仍是旧 boolean，
        // normalizeCompactSessionResponse 内部做降级兼容
        const rawResult = await invoke<unknown>('chat_v2_compact_session', {
          sessionId: targetSessionId,
          modelConfigId,
          contextLimit: contextUsageLimitTokens || null,
        });
        const result = normalizeCompactSessionResponse(rawResult);
        const reasonText = t(`chatV2:${compactionReasonI18nKey(result.reason)}`);
        const isStillCurrentSession = store.getState().sessionId === targetSessionId;

        switch (result.status) {
          case 'compacted':
            if (isStillCurrentSession) {
              setCompactContextStatus('success');
            }
            showGlobalNotification(
              'success',
              result.tokensBefore && result.tokensAfter
                ? t('chatV2:compaction.completedWithUsage', {
                    before: result.tokensBefore.toLocaleString(),
                    after: result.tokensAfter.toLocaleString(),
                  })
                : t('chatV2:compaction.completed'),
              t('chatV2:compaction.completedTitle'),
            );
            if (focusHint && focusHint.trim()) {
              showGlobalNotification(
                'info',
                t('chatV2:slashCommands.compact.focusAppliedToast', { focus: focusHint.trim() }),
              );
            }
            if (store.getState().sessionId === targetSessionId) {
              // 手动压缩同样立即刷新水位环（命令返回值携带压缩后估算）
              if (typeof result.tokensAfter === 'number' && result.tokensAfter > 0) {
                store.getState().setContextUsageOverride({
                  sessionId: targetSessionId,
                  tokensAfter: result.tokensAfter,
                });
              }
              try {
                await store.getState().loadSession(targetSessionId);
              } catch (reloadError) {
                console.error(
                  '[InputBarV2] Context compacted but session reload failed:',
                  reloadError
                );
              }
            }
            break;
          case 'notNeeded':
            if (isStillCurrentSession) {
              setCompactContextStatus('not-needed');
            }
            showGlobalNotification(
              'info',
              t('chatV2:compaction.manualSkipped', { reason: reasonText }),
              t('chatV2:inputBar.plusMenu.compactionSkipped'),
            );
            break;
          case 'skipped':
            if (isStillCurrentSession) {
              setCompactContextStatus('skipped');
            }
            showGlobalNotification(
              'info',
              t('chatV2:compaction.manualSkipped', { reason: reasonText }),
              t('chatV2:inputBar.plusMenu.compactionSkipped'),
            );
            break;
          case 'failed':
            if (isStillCurrentSession) {
              setCompactContextStatus('error');
            }
            showGlobalNotification(
              'error',
              t('chatV2:compaction.manualFailed', { reason: reasonText }),
              t('chatV2:inputBar.plusMenu.compactionFailed'),
            );
            break;
        }
      } catch (error) {
        console.error('[InputBarV2] Manual context compaction failed:', error);
        if (store.getState().sessionId === targetSessionId) {
          setCompactContextStatus('error');
        }
        showGlobalNotification(
          'error',
          t('chatV2:compaction.manualFailed', {
            reason: error instanceof Error ? error.message : String(error),
          }),
          t('chatV2:inputBar.plusMenu.compactionFailed'),
        );
      } finally {
        compactionPendingRef.current.delete(targetSessionId);
        if (store.getState().sessionId === targetSessionId) {
          setIsCompactingContext(false);
        }
      }
    }, [
      activeRuntimeModelInfo?.id,
      contextUsageLimitTokens,
      currentModelInfo?.id,
      isStreaming,
      model2OverrideId,
      modelId,
      sessionId,
      store,
      t,
    ]);

    // ★ 上下文用量弹层：懒读 store（弹层打开时才扫描 blocks），避免流式期间反复计算
    const getCompactionInfo = useCallback((): ContextCompactionInfo | null => {
      const state = store.getState();
      return findActiveCompactionInfo({
        messageOrder: state.messageOrder,
        messageMap: state.messageMap,
        blocks: state.blocks,
      });
    }, [store]);

    const handleOpenRuntimeModelPanel = useCallback((mode: 'single' | 'compare' = 'single') => {
      const currentState = store.getState();
      const isOpen = currentState.panelStates?.model === true;
      setCompareMode(mode === 'compare');

      if (isOpen) {
        currentState.setPanelState('model', false);
        return;
      }

      COMPOSER_PANEL_KEYS.forEach((panel) => {
        if (panel !== 'model') {
          currentState.setPanelState(panel, false);
        }
      });
      currentState.setPanelState('model', true);
    }, [store]);

    // 🔧 监听 model 面板关闭，自动清除 modelRetryTarget
    // 解决：点击面板外部关闭时 closeAllPanels 不会调用 handleCloseModelPanel 的问题
    useEffect(() => {
      if (!panelStates.model && modelRetryTarget) {
        store.getState().setModelRetryTarget(null);
        clearSelectedModels();
      }
    }, [panelStates.model, modelRetryTarget, store, clearSelectedModels]);

    // 🔧 统一 @agent + @model 内联补全（零外部 CLI 且无活跃蜂群时 availableAgents 为空，100% 零打扰）
    const availableAgents = useMemo<AgentMentionItem[]>(() => {
      if (installedExternalAgents.length === 0 && !activeSwarm) {
        return [];
      }

      const resolveCapabilityBadge = (agent: DetectedMeshAgent): string => {
        const caps = agent.capabilities ?? {};
        if (caps.midTurnSteer && caps.nativeSubagentTree) {
          return t('agentMesh:mention.capabilities.steerAndSubagents', {
            defaultValue: '实时纠偏 · 子代理树',
          });
        }
        if (caps.midTurnSteer && caps.mcpInjection) {
          return t('agentMesh:mention.capabilities.steerAndMcp', {
            defaultValue: '实时纠偏 · 网格互通',
          });
        }
        if (caps.mcpInjection && caps.sessionResume) {
          return t('agentMesh:mention.capabilities.mcpAndResume', {
            defaultValue: '网格互通 · 断点续跑',
          });
        }
        return t('agentMesh:mention.capabilities.cli', {
          defaultValue: '外部 CLI',
        });
      };

      const resolveLiveThreadStatus = (
        agentId: string,
        handle: string,
        fallbackStatus?: AgentMentionStatus,
      ): { status: AgentMentionStatus; subagentCount: number } => {
        for (let i = sessionMeshThreads.length - 1; i >= 0; i -= 1) {
          const thread = sessionMeshThreads[i];
          if (
            thread.agentId === agentId ||
            normalizeAgentHandle(thread.agentId) === handle ||
            thread.rosterName === handle
          ) {
            const runningChildren = thread.childSubagents.filter(
              (c) => c.status === 'running',
            ).length;
            if (thread.status === 'running') {
              return { status: 'working', subagentCount: runningChildren };
            }
            if (thread.status === 'waiting_children') {
              return {
                status: 'waiting_children',
                subagentCount: Math.max(1, runningChildren || thread.childSubagents.length),
              };
            }
            if (thread.status === 'waiting_approval') {
              return { status: 'waiting_approval', subagentCount: runningChildren };
            }
          }
        }
        return { status: fallbackStatus ?? 'ready', subagentCount: 0 };
      };

      const items: AgentMentionItem[] = [];
      const seenHandles = new Set<string>();

      if (activeSwarm) {
        items.push({
          id: 'mesh-agent:all',
          name: t('agentMesh:mention.swarmAll', { defaultValue: '全体蜂群成员' }),
          model: '@all',
          aliases: ['all', 'everyone'],
          mentionKind: 'agent',
          agentId: 'all',
          agentHandle: 'all',
          driverKind: 'swarm_broadcast',
          isExternalCli: false,
          agentStatus: 'ready',
          capabilityBadge: t('agentMesh:mention.capabilities.broadcast', {
            defaultValue: '全员唤醒',
          }),
          sessionId: sessionId || undefined,
        });
        seenHandles.add('all');

        for (const member of activeSwarm.members) {
          const handle = normalizeAgentHandle(member.rosterName);
          if (!handle || seenHandles.has(handle)) continue;
          const isBuiltIn = normalizeAgentHandle(member.agentId) === 'deepstudent';
          const mappedStatus: AgentMentionStatus =
            member.status === 'working'
              ? 'working'
              : member.status === 'waiting_children'
                ? 'waiting_children'
                : member.status === 'waiting_approval'
                  ? 'waiting_approval'
                  : member.status === 'parked'
                    ? 'parked'
                    : 'ready';
          items.push({
            id: `mesh-swarm:${handle}`,
            name: member.roleTitle || resolveAgentDisplayName(member.agentId),
            model: `@${handle}`,
            aliases: [handle, member.agentId],
            mentionKind: 'agent',
            agentId: member.agentId,
            agentHandle: handle,
            driverKind: isBuiltIn ? 'builtin' : 'swarm_member',
            isExternalCli: !isBuiltIn,
            agentStatus: mappedStatus,
            capabilityBadge: member.roleTitle || resolveAgentDisplayName(member.agentId),
            subagentCount: member.activeSubagentCount,
            sessionId: sessionId || undefined,
          });
          seenHandles.add(handle);
        }
      }

      for (const agent of installedExternalAgents) {
        const handle = normalizeAgentHandle(agent.handle || agent.id);
        if (!handle || seenHandles.has(handle)) continue;
        const live = resolveLiveThreadStatus(agent.id, handle, agent.status);
        items.push({
          id: `mesh-agent:${handle}`,
          name: resolveAgentDisplayName(agent.id, agent.name),
          model: `@${handle}`,
          aliases: [handle, agent.id, ...(agent.aliases ?? [])],
          mentionKind: 'agent',
          agentId: agent.id,
          agentHandle: handle,
          driverKind: agent.driverKind,
          isExternalCli: true,
          agentStatus: live.status,
          capabilityBadge: resolveCapabilityBadge(agent),
          subagentCount: live.subagentCount,
          sessionId: sessionId || undefined,
        });
        seenHandles.add(handle);
      }

      if (!seenHandles.has('deepstudent')) {
        items.push({
          id: 'mesh-agent:deepstudent',
          name: 'DeepStudent',
          model: '@deepstudent',
          aliases: ['deepstudent', 'ds', 'coordinator'],
          mentionKind: 'agent',
          agentId: 'deepstudent',
          agentHandle: 'deepstudent',
          driverKind: 'builtin',
          isExternalCli: false,
          agentStatus: isStreaming ? 'working' : 'ready',
          capabilityBadge: t('agentMesh:mention.capabilities.coordinator', {
            defaultValue: '全局编排 · 学习闭环',
          }),
          sessionId: sessionId || undefined,
        });
      }

      return items;
    }, [activeSwarm, installedExternalAgents, isStreaming, sessionId, sessionMeshThreads, t]);

    useMessageHandoff({
      store, sessionId, availableAgents, selectedAgents, selectedModels,
      pageRefs: pdfPageRefs, onSelectAgent: handleSelectAgent,
    });

    const handleRemoveLastSelectedModel = useCallback(() => {
      setSelectedModels(prev => prev.slice(0, -1));
    }, []);

    const availableBrowserTabs = useMemo<BrowserTabMentionItem[]>(() => {
      const unattached = openBrowserTabs.filter((tab) => !tab.attached);
      if (unattached.length === 0) return [];
      const items: BrowserTabMentionItem[] = unattached.map((tab) => ({
        id: `browser-tab:${tab.id}`,
        name: tab.title || tab.host || tab.url,
        model: '@tab',
        aliases: ['tab', 'tabs', 'browser', tab.host, tab.url].filter(Boolean),
        mentionKind: 'browser_tab',
        tabId: tab.id,
        tabUrl: tab.url,
        tabHost: tab.host || undefined,
        isActiveTab: tab.active,
      }));
      if (unattached.length >= 2) {
        items.push({
          id: 'browser-tab:__all__',
          name: t('chatV2:inputBar.plusMenu.browserTabsAttachAll', {
            count: openBrowserTabs.length,
          }),
          model: '@tabs',
          aliases: ['tab', 'tabs', 'all', 'browser'],
          mentionKind: 'browser_tab',
          tabId: '__all__',
          tabUrl: '',
          isAttachAllTabs: true,
          tabCount: openBrowserTabs.length,
        });
      }
      return items;
    }, [openBrowserTabs, t]);

    const handleSelectBrowserTabMention = useCallback(
      (item: BrowserTabMentionItem) => {
        if (item.isAttachAllTabs || item.tabId === '__all__') {
          void attachAllBrowserTabs();
          return;
        }
        void attachBrowserTabById(item.tabId);
      },
      [attachAllBrowserTabs, attachBrowserTabById],
    );

    const { state: modelMentionState, actions: modelMentionActions } = useModelMentionAutocomplete({
      availableModels,
      availableAgents,
      availableBrowserTabs,
      inputValue,
      // 重试模式下模型选择走 ModelPicker 面板，避免两套选择心智叠加
      enabled: !modelRetryTarget,
      selectedModels,
      selectedAgents,
      // 🔧 重试模式下不显示 chips（选中的模型仅在面板内显示）
      displaySelectedModels: modelRetryTarget ? [] : selectedModels,
      displaySelectedAgents: modelRetryTarget ? [] : selectedAgents,
      onSelectModel: handleSelectModel,
      onSelectAgent: handleSelectAgent,
      onSelectBrowserTab: handleSelectBrowserTabMention,
      onOpenMention: () => {
        void refreshBrowserTabs();
      },
      onDeselectModel: handleDeselectModel,
      onDeselectAgent: handleDeselectAgent,
      onRemoveLastModel: handleRemoveLastSelectedModel,
    });

    // 合并模式插件的扩展组件
    const ModeLeftAccessory = modePlugin?.renderInputBarLeft;
    const ModeRightAccessory = modePlugin?.renderInputBarRight;

    const mergedLeftAccessory = useMemo(() => (
      <>
        {leftAccessory}
        {ModeLeftAccessory && <ModeLeftAccessory store={store} />}
      </>
    ), [leftAccessory, ModeLeftAccessory, store]);

    const mergedRightAccessory = useMemo(() => (
      <>
        {ModeRightAccessory && <ModeRightAccessory store={store} />}
        {extraButtonsRight}
      </>
    ), [extraButtonsRight, ModeRightAccessory, store]);

    // 🔧 模型选择面板渲染函数（统一 ModelPicker：单选/对比/重试）
    // hideHeader 供外部宿主（如命令面板）复用时隐藏内置头部；
    // 移动端面板已改为 composer 内联展开（P0-1），不存在底部抽屉形态
    const renderModelPanel = useMemo(() => {
      const RuntimeModelPanel = modePlugin?.renderModelPanel;
      const hasAvailableModels = Boolean(availableModels && availableModels.length > 0);
      const hasExternalCliAgents = installedExternalAgents.length > 0;
      if (!RuntimeModelPanel && !hasAvailableModels && !hasExternalCliAgents) {
        return undefined;
      }

      return (options?: { hideHeader?: boolean; onClose?: () => void }) => {
        const hideHeader = options?.hideHeader ?? false;
        const handleClose = options?.onClose ?? handleCloseModelPanel;
        if (hasAvailableModels || hasExternalCliAgents) {
          // 推导面板模式：retry 强制 compare；显式 compareMode 或已有 selectedModels 时进入 compare
          const pickerMode: ModelPickerMode =
            compareMode || selectedModels.length > 0 ? 'compare' : 'single';
          return (
            <ModelPicker
              mode={pickerMode}
              onModeChange={handleCompareModeChange}
              allowCompareToggle={multiModelSelectEnabled}
              singleSelectedId={selectedSessionCliAgent ? null : model2OverrideId}
              compareSelected={selectedModels}
              onSelectSingle={handlePickSingleModel}
              onToggleCompare={handleToggleCompareModel}
              externalCliAgents={installedExternalAgents}
              selectedCliAgentId={selectedSessionCliAgent?.id ?? null}
              onSelectCliAgent={handleSelectCliAgent}
              onClose={handleClose}
              disabled={isStreaming}
              hideHeader={hideHeader}
              retryMessageId={modelRetryTarget}
              onRetry={handleRetryWithModels}
            />
          );
        }

        if (!RuntimeModelPanel) return null;
        return <RuntimeModelPanel store={store} onClose={handleClose} />;
      };
    }, [
      availableModels,
      installedExternalAgents,
      selectedSessionCliAgent,
      compareMode,
      selectedModels,
      multiModelSelectEnabled,
      model2OverrideId,
      handleCompareModeChange,
      handlePickSingleModel,
      handleSelectCliAgent,
      handleToggleCompareModel,
      handleCloseModelPanel,
      handleRetryWithModels,
      isStreaming,
      modelRetryTarget,
      modePlugin?.renderModelPanel,
      store,
    ]);

    const runtimeModelOptions = useMemo(() => {
      const cliOptions = installedExternalAgents.map((agent) => ({
        id: `${CLI_ENGINE_ID_PREFIX}${agent.id}`,
        label: resolveAgentDisplayName(agent.id, agent.name),
        providerId: '__coding_cli__',
        providerLabel: t('agentMesh:picker.localCodingCli', { defaultValue: '本地编程 CLI' }),
        iconId: agent.id,
        isExternalCli: true,
        cliAgentId: agent.id,
        cliDriverKind: agent.driverKind,
        cliDefaultModel: agent.defaultModel ?? null,
        cliAvailableModels: resolveCliAvailableModels(agent),
      }));
      if (!availableModels || availableModels.length === 0) {
        return cliOptions;
      }
      const recentRankById = new Map(recentModels.map((model, index) => [model.id, index] as const));
      const modelScopeCounts = new Map<string, number>();
      for (const model of availableModels) {
        const scopeKey = `${(model.vendorId ?? model.vendorName ?? '').trim().toLowerCase()}\u0000${(model.model ?? '').trim().toLowerCase()}`;
        modelScopeCounts.set(scopeKey, (modelScopeCounts.get(scopeKey) ?? 0) + 1);
      }
      const llmOptions = availableModels.map((model) => {
        const scopeKey = `${(model.vendorId ?? model.vendorName ?? '').trim().toLowerCase()}\u0000${(model.model ?? '').trim().toLowerCase()}`;
        const hasSameModelSiblings = (modelScopeCounts.get(scopeKey) ?? 0) > 1;
        const label = hasSameModelSiblings
          ? (model.name || model.model || model.id)
          : (model.model || model.name || model.id);
        return {
          id: model.id,
          label,
          providerLabel: model.vendorName,
          providerId: model.vendorId,
          providerType: typeof model.providerType === 'string' ? model.providerType : undefined,
          iconId: model.model || model.name || model.id,
          isRecent: recentRankById.has(model.id),
          recentRank: recentRankById.get(model.id),
        };
      });
      return cliOptions.length > 0 ? [...cliOptions, ...llmOptions] : llmOptions;
    }, [availableModels, installedExternalAgents, recentModels, t]);

    // 🆕 runtime 模型子菜单内的多选（并行回答）：复用 ModelPicker compare 模式的同一份状态与回调，
    // 不改变发送路径（发送时仍读取 selectedModels → parallelModelIds）
    const selectedModelIds = useMemo(() => selectedModels.map((model) => model.id), [selectedModels]);
    const runtimeModelMultiSelect = useMemo(() => {
      if (!multiModelSelectEnabled || modelRetryTarget) return undefined;
      return {
        active: compareMode || selectedModels.length > 0,
        selectedIds: selectedModelIds,
        onActiveChange: (active: boolean) => handleCompareModeChange(active ? 'compare' : 'single'),
        onToggle: (modelId: string) => {
          const model = availableModels?.find((candidate) => candidate.id === modelId)
            ?? selectedModels.find((candidate) => candidate.id === modelId);
          if (model) handleToggleCompareModel(model);
        },
      };
    }, [
      availableModels,
      compareMode,
      handleCompareModeChange,
      handleToggleCompareModel,
      modelRetryTarget,
      multiModelSelectEnabled,
      selectedModelIds,
      selectedModels,
    ]);

    const handleSelectRuntimeModel = useCallback((modelId: string) => {
      const cliParsed = parseCliModelSelectionId(modelId);
      if (cliParsed) {
        handleSelectCliAgent(cliParsed.cliAgentId, cliParsed.cliModel);
        return;
      }
      const selected = availableModels?.find((model) => model.id === modelId);
      if (!selected) return;
      handlePickSingleModel(selected);
    }, [availableModels, handlePickSingleModel, handleSelectCliAgent]);

    // 高级设置面板渲染函数（支持模型选择器内 embedded 原位变异模式）
    const renderAdvancedPanel = useMemo(() => {
      if (!modePlugin?.renderAdvancedPanel) return undefined;
      const AdvancedPanel = modePlugin.renderAdvancedPanel;
      return (opts?: { embedded?: boolean; onClose?: () => void }) => (
        <AdvancedPanel
          store={store}
          onClose={opts?.onClose ?? (() => setPanelState('advanced', false))}
          embeddedInPopover={opts?.embedded}
        />
      );
    }, [modePlugin?.renderAdvancedPanel, store, setPanelState]);

    // MCP 工具面板渲染函数
    // 🔧 当用户没有配置任何非内置 MCP 服务器时，整体禁用面板（按钮 / ⌘⇧M 快捷键 /
    // 面板渲染都会因 renderMcpPanel === undefined 而自动跳过）。built-in server
    // 一直自动启用，没有 UI 也不影响调用行为。
    const renderMcpPanel = useMemo(() => {
      if (!modePlugin?.renderMcpPanel) return undefined;
      if (!hasAnyNonBuiltinMcp) return undefined;
      const McpPanel = modePlugin.renderMcpPanel;
      return () => <McpPanel store={store} onClose={() => setPanelState('mcp', false)} />;
    }, [modePlugin?.renderMcpPanel, hasAnyNonBuiltinMcp, store, setPanelState]);

    // ★ Skills 技能选择面板渲染函数（多选模式）
    const handleToggleSkill = useCallback(async (skillId: string) => {
      if (activeSkillIds.includes(skillId)) {
        await deactivateSkill(skillId);
      } else {
        await activateSkill(skillId);
      }
    }, [activeSkillIds, activateSkill, deactivateSkill]);

    const handleDeactivateSkill = useCallback(async (skillId: string) => {
      await deactivateSkill(skillId);
    }, [deactivateSkill]);

    const handleClearAllSkills = useCallback(async () => {
      await deactivateSkill();
    }, [deactivateSkill]);


    const displayActiveSkillIds = useMemo(
      () => getManualPinnedSkillIds(skillStateJson, activeSkillIds),
      [skillStateJson, activeSkillIds]
    );

    const renderSkillPanel = useMemo(() => {
      return (opts?: { variant?: 'panel' | 'menu'; onClose?: () => void }) => (
        <React.Suspense fallback={null}>
          <LazySkillSelector
            activeSkillIds={activeSkillIds}
            onToggleSkill={handleToggleSkill}
            onClose={() => {
              if (opts?.variant === 'menu') {
                opts.onClose?.();
                return;
              }
              setPanelState('skill', false);
            }}
            disabled={isStreaming}
            sessionId={sessionId}
            variant={opts?.variant ?? 'panel'}
          />
        </React.Suspense>
      );
    }, [activeSkillIds, handleToggleSkill, setPanelState, isStreaming, sessionId]);

    // ★ 统一斜杠命令执行引擎与上浮交互卡片（/btw, /learn, /memory, /context, /doctor, /help）
    const [slashOverlayCardState, setSlashOverlayCardState] = useState<SlashOverlayCardState | null>(null);
    useEffect(() => {
      setSlashOverlayCardState(null);
    }, [sessionSwitchKey]);

    const sendRawPromptForSlash = useCallback(async (promptText: string) => {
      store.getState().setInputValue(promptText);
      await sendMessage();
    }, [store, sendMessage]);

    const slashExecutorDeps = useMemo<SlashCommandExecutorDeps>(() => ({
      store,
      sessionId,
      isStreaming,
      t,
      onCompactContext: handleCompactContext,
      activeSkillIds,
      activateSkill,
      toggleSkill: handleToggleSkill,
      clearAllSkills: handleClearAllSkills,
      runtimeModelOptions,
      onSelectRuntimeModel: handleSelectRuntimeModel,
      onOpenRuntimeModelPanel: handleOpenRuntimeModelPanel,
      enableThinking: effectiveEnableThinking,
      thinkingCanDisable: thinkingControl.canDisable,
      thinkingDepthOptions: runtimeModelSupportsReasoning ? thinkingControl.options : [],
      onToggleThinking: handleToggleThinking,
      onSetThinkingDepth: handleSetThinkingDepth,
      permissionPreset,
      onPermissionPresetChange: (preset, confirm) => setPermissionPreset(preset, confirm),
      webSearchEnabled,
      onWebSearchEnabledChange: handleWebSearchEnabledChange,
      ragEnabled,
      onRagEnabledChange: handleRagEnabledChange,
      knowledgeBaseProactive,
      onKnowledgeBaseProactiveChange: handleKnowledgeBaseProactiveChange,
      setPanelState,
      hasMcpPanel: Boolean(renderMcpPanel),
      onTextbookToggle,
      sendRawPrompt: sendRawPromptForSlash,
      openOverlayCard: setSlashOverlayCardState,
    }), [
      store,
      sessionId,
      isStreaming,
      t,
      handleCompactContext,
      activeSkillIds,
      activateSkill,
      handleToggleSkill,
      handleClearAllSkills,
      runtimeModelOptions,
      handleSelectRuntimeModel,
      handleOpenRuntimeModelPanel,
      effectiveEnableThinking,
      thinkingControl.canDisable,
      thinkingControl.options,
      runtimeModelSupportsReasoning,
      handleToggleThinking,
      handleSetThinkingDepth,
      permissionPreset,
      setPermissionPreset,
      webSearchEnabled,
      handleWebSearchEnabledChange,
      ragEnabled,
      handleRagEnabledChange,
      knowledgeBaseProactive,
      handleKnowledgeBaseProactiveChange,
      setPanelState,
      renderMcpPanel,
      onTextbookToggle,
      sendRawPromptForSlash,
    ]);

    const slashExecutorDepsRef = useRef(slashExecutorDeps);
    slashExecutorDepsRef.current = slashExecutorDeps;

    const handleExecuteBuiltinSlashCommand = useCallback(async (action: BuiltinSlashActionPayload) => {
      await runBuiltinSlashCommandLazy(slashExecutorDepsRef.current, action);
    }, []);

    const slashRuntimeStatus = useMemo<SlashCommandRuntimeStatus>(() => ({
      hasActiveGoal: Boolean(goal && goal.status !== 'complete'),
      goalStatusLabel: goal ? goal.status : undefined,
      authorityMode,
      enableThinking: effectiveEnableThinking,
      thinkingStateLabel,
      thinkingDepthValue: runtimeModelSupportsReasoning
        ? (normalizedThinkingSelection.reasoningEffort as string | undefined)
        : undefined,
      permissionPreset,
      permissionLabel: t(`chatV2:authority.permissionPreset.modes.${permissionPreset}`),
      webSearchEnabled,
      ragEnabled,
      knowledgeBaseProactive,
      runtimeModelLabel,
      runtimeCurrentModelId,
      runtimeModelOptions,
      pluginWorkshopActive: activeSkillIds.includes('dstu-plugin-development'),
      textbookOpen,
      hasTextbookToggle: Boolean(onTextbookToggle),
      selectedMcpServerCount: nonBuiltinMcpServerCount,
      activeSkillCount: displayActiveSkillIds.length,
    }), [
      goal,
      authorityMode,
      effectiveEnableThinking,
      thinkingStateLabel,
      runtimeModelSupportsReasoning,
      normalizedThinkingSelection.reasoningEffort,
      permissionPreset,
      t,
      webSearchEnabled,
      ragEnabled,
      knowledgeBaseProactive,
      runtimeModelLabel,
      runtimeCurrentModelId,
      runtimeModelOptions,
      activeSkillIds,
      textbookOpen,
      onTextbookToggle,
      nonBuiltinMcpServerCount,
      displayActiveSkillIds.length,
    ]);

    // 普通提交和打断共用同一份发送前快照。技能激活期间仍允许编辑、清空和切换会话。
    const submitWithSkillPrefix = useCallback(async (submit: () => Promise<void>) => {
      const draft = store.getState();
      const parsed = parseLeadingSkillCommands(draft.inputValue);
      if (parsed.skillIds.length > 0) {
        const signal = draft.getSendSignal?.();
        for (const skillId of parsed.skillIds) {
          if (activeSkillIds.includes(skillId)) continue;
          const activated = await activateSkill(skillId);
          const current = store.getState();
          if (
            !activated || signal?.aborted || prevSessionIdRef.current !== draft.sessionId ||
            current.sessionId !== draft.sessionId || current.inputValue !== draft.inputValue ||
            current.attachments !== draft.attachments || current.pendingContextRefs !== draft.pendingContextRefs
          ) return;
        }
        // 纯激活命令只清除已处理的前缀。
        draft.setInputValue(parsed.rest);
        if (!parsed.rest.trim()) return;
      }
      await submit();
    }, [store, activeSkillIds, activateSkill]);

    const sendMessageWithSkillCommands = useCallback(async () => {
      const currentState = store.getState();
      const rawInput = currentState.inputValue;
      const isCurrentSessionCompacting = Boolean(
        currentState.sessionId && compactionPendingRef.current.has(currentState.sessionId),
      );
      const builtinInvocation = parseSubmittedBuiltinSlashCommand(rawInput);
      if (builtinInvocation) {
        if (builtinInvocation.spec.id === 'compact') {
          if (isStreaming || isCurrentSessionCompacting || currentState.compactionInProgress) return;
        } else if (isCurrentSessionCompacting || currentState.compactionInProgress) {
          return;
        } else if (isStreaming && !builtinInvocation.spec.allowDuringStream) {
          showGlobalNotification('info', t('chatV2:slashCommands.common.busyStreaming'));
          return;
        }
        store.getState().setInputValue('');
        await runBuiltinSlashCommandLazy(slashExecutorDepsRef.current, {
          commandId: builtinInvocation.spec.id,
          args: builtinInvocation.rawArgs,
        });
        return;
      }
      if (isCurrentSessionCompacting || currentState.compactionInProgress) return;
      await submitWithSkillPrefix(sendMessage);
    }, [store, submitWithSkillPrefix, sendMessage, isStreaming, t]);

    const steerMessageWithSkillCommands = useCallback(async () => {
      const currentState = store.getState();
      const rawInput = currentState.inputValue;
      const isCurrentSessionCompacting = Boolean(
        currentState.sessionId && compactionPendingRef.current.has(currentState.sessionId),
      );
      if (isCurrentSessionCompacting || currentState.compactionInProgress) return;
      const builtinInvocation = parseSubmittedBuiltinSlashCommand(rawInput);
      if (builtinInvocation && builtinInvocation.spec.allowDuringStream) {
        store.getState().setInputValue('');
        await runBuiltinSlashCommandLazy(slashExecutorDepsRef.current, {
          commandId: builtinInvocation.spec.id,
          args: builtinInvocation.rawArgs,
        });
        return;
      }
      await submitWithSkillPrefix(steerMessage ?? (async () => {
        await abortStream();
        await sendMessage();
      }));
    }, [store, submitWithSkillPrefix, steerMessage, abortStream, sendMessage]);

    const hasBoundWorkspace = useAgentMeshStore((s) =>
      Boolean(sessionId && s.workspaceBindings[sessionId]),
    );
    const hasExternalMentionChip = Boolean(
      modelMentionState?.selectedModels.some(isExternalCliMentionItem),
    );
    const showSessionCliWorkspaceRow =
      (Boolean(selectedSessionCliAgent) || hasBoundWorkspace) && !hasExternalMentionChip;
    const pendingExternalApproval = activeExternalThread?.pendingApproval ?? null;

    const materials = (pendingContextRefs ?? []).filter((ref) =>
      !ref.autoLoaded && ref.typeId !== 'skill' && ref.typeId !== 'skill_instruction' &&
      !attachments.some((attachment) => attachment.resourceId === ref.resourceId));
    let studyScope: StudyScopeChipProps | undefined;
    if (hasPdfPageRefs || materials.length > 0 || attachments.length > 0) {
      const { explicitExternalAgent, isSingleExternalFastPath, isSwarmBroadcastFastPath, isMultiAgentCoordinatorRoute } =
        resolveComposerRoute(selectedAgents, selectedModels, selectedSessionCliAgent);
      const route = isSwarmBroadcastFastPath && isAgentMeshHostConnected()
        ? 'broadcast'
        : isStreaming
          ? 'queued'
          : isSingleExternalFastPath
            ? 'cli'
            : isMultiAgentCoordinatorRoute ? 'coordinator' : 'model';
      const recipients: string[] = [];
      if (route === 'broadcast') {
        recipients.push('@all');
      } else if (route === 'cli') {
        const agentId = explicitExternalAgent?.agentId ?? selectedSessionCliAgent?.id;
        if (agentId) {
          recipients.push(explicitExternalAgent?.name || resolveAgentDisplayName(agentId, selectedSessionCliAgent?.name));
          if (selectedCliModel && selectedCliAgentId &&
              (!explicitExternalAgent || normalizeAgentHandle(selectedCliAgentId) === normalizeAgentHandle(agentId))) {
            recipients.push(selectedCliModel);
          }
        }
      } else if (route === 'queued') {
        if (activeExternalThread) recipients.push(resolveAgentDisplayName(activeExternalThread.agentId, activeExternalThread.agentName));
      } else {
        const models = selectedModels.length
          ? (multiModelSelectEnabled ? selectedModels : selectedModels.slice(-1))
          : [activeRuntimeModelInfo];
        for (const model of models) {
          const label = getModelDisplayLabel(model, availableModels) ||
            (!selectedSessionCliAgent && !desktopModelLoading ? runtimeModelLabel : undefined);
          if (label) recipients.push([label, getModelProviderLabel(model)].filter(Boolean).join(' · '));
        }
        if (route === 'coordinator') recipients.push(...selectedAgents.map((agent) => `@${agentMentionLabel(agent)}`));
      }
      studyScope = {
        materials, attachments, pageRefs: pdfPageRefs, recipients, route,
        authorityMode, permissionPreset, webSearchEnabled, ragEnabled,
        onRemoveSelection: isStreaming ? undefined : removeContextRef,
        onRemovePage: isStreaming ? undefined : removePdfPageRef,
      };
    }

    const mergedComposerInlinePanel = useMemo(() => {
      if (!composerInlinePanel && !showSessionCliWorkspaceRow && !pendingExternalApproval) {
        return undefined;
      }
      return (
        <div className="flex w-full flex-col gap-2">
          {composerInlinePanel}
          {pendingExternalApproval && activeExternalThread && (
            <React.Suspense fallback={null}>
              <LazyExternalCliApprovalBar
                thread={activeExternalThread}
                approval={pendingExternalApproval}
              />
            </React.Suspense>
          )}
          {showSessionCliWorkspaceRow && (selectedSessionCliAgent || hasBoundWorkspace) && (
            <ModelMentionChips
              models={[]}
              onRemove={handleDeselectModel}
              disabled={isStreaming}
              sessionId={sessionId}
              sessionCliAgent={
                selectedSessionCliAgent
                  ? {
                      id: selectedSessionCliAgent.id,
                      name: selectedSessionCliAgent.name,
                      selectedModel: selectedCliModel,
                    }
                  : null
              }
              hasBoundWorkspace={hasBoundWorkspace}
              onClearSessionCli={handleClearSessionCli}
              className="mb-0"
            />
          )}
        </div>
      );
    }, [
      activeExternalThread,
      composerInlinePanel,
      handleClearSessionCli,
      handleDeselectModel,
      hasBoundWorkspace,
      isStreaming,
      pendingExternalApproval,
      selectedCliModel,
      selectedSessionCliAgent,
      sessionId,
      showSessionCliWorkspaceRow,
    ]);

    const [resourcePickerOwner, setResourcePickerOwner] = useState<typeof store | null>(null);
    if (resourcePickerOwner && resourcePickerOwner !== store) setResourcePickerOwner(null);
    const openResourcePicker = useCallback(() => setResourcePickerOwner(store), [store]);
    const closeResourcePicker = useCallback(() => setResourcePickerOwner(null), []);

    const ResolvedInputBarUI = InputBarUIModule.InputBarUI;
    const queueSlot = useRef<HTMLDivElement>(null);
    const draftCount = useStore(store, s => s.unsentDrafts?.length ?? 0);
    const itemCount = queueLength + draftCount;
    const [collapsed, setCollapsed] = useState(false);
    const [queueOpen, setQueueOpen] = useState(false);
    React.useLayoutEffect(() => {
      const slot = queueSlot.current;
      if (!slot || !itemCount) {
        if (slot) slot.inert = false;
        setCollapsed(false);
        setQueueOpen(false);
        return;
      }
      // Keep the measured slot in flow. If even a single control no longer fits
      // (keyboard, split pane or search), remove the whole stack from tab order.
      const measure = () => {
        const button = slot.querySelector('button');
        const hidden = slot.clientHeight < (button?.offsetHeight || 1);
        slot.inert = hidden;
        setCollapsed(hidden);
      };
      measure();
      if (typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(measure);
      observer.observe(slot);
      return () => observer.disconnect();
    }, [itemCount, store]);
    useEffect(() => { setQueueOpen(false); }, [store]);
    const queueTitle = t('chatV2:queue.viewPending', { count: itemCount });
    const queueStack = (
      <QueuedMessageStack store={store} allowSteer={queueSettings.allowSteer || Boolean(activeExternalThread)} />
    );

    return (
      <>
        {/* 🆕 排队气泡的横向布局与 InputBarUI 内部容器保持一致：
            外层 px-4 / md:px-8 + 内层 mx-auto max-w-thread，
            使「引导」气泡和下方 chat 输入栏左右边对齐。 */}
        <div ref={queueSlot} className={cn('chat-queue-slot w-full px-4 md:px-8', collapsed && 'invisible')}>
          <ThreadContentShell>
            {queueStack}
            {isCompactingContext && (
              <div
                role="status"
                aria-live="polite"
                className="flex min-w-0 items-center gap-2 py-2 text-xs text-muted-foreground"
                data-testid="context-compaction-progress"
              >
                <CircleNotch className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                <span className="min-w-0 break-words">{t('chatV2:inputBar.plusMenu.compactingContext')}</span>
              </div>
            )}
          </ThreadContentShell>
        </div>
        {queueOpen && (
          <DsDialog open onOpenChange={setQueueOpen} aria-label={queueTitle}>
            <DsDialogHeader><DsDialogTitle>{queueTitle}</DsDialogTitle></DsDialogHeader>
            <DsDialogBody>{queueStack}</DsDialogBody>
          </DsDialog>
        )}
        {resourcePickerOwner === store && (
          <ComposerResourcePicker
            store={store}
            effectiveChatModelId={model2OverrideId || effectiveUnpinnedModelId}
            onClose={closeResourcePicker}
          />
        )}
        <ResolvedInputBarUI
        onOpenResourceLibrary={openResourcePicker}
        // 状态
        inputValue={inputValue}
        canSend={canSend && !isCompactingContext}
        canAbort={canAbort}
        isStreaming={isStreaming}
        // 🆕 队列模式：允许流式时入队，并在队列满时禁用发送
        queueEnabled={queueSettings.queueEnabled}
        queueLength={queueLength}
        collapsedQueueControl={collapsed && itemCount > 0 && (
          <DsButton
            variant="ghost" size="sm" aria-haspopup="dialog" data-testid="open-message-queue"
            className="min-w-0 max-w-full !px-1 !text-xs [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]"
            onClick={() => setQueueOpen(true)}
          >
            {queueTitle}
          </DsButton>
        )}
        queueFull={queueLength >= QUEUE_HARD_CAP}
        allowSteer={queueSettings.allowSteer || Boolean(activeExternalThread)}
        canSubmit={canSubmit && !isCompactingContext}
        contextWindowUsage={contextWindowUsage}
        sessionUsage={sessionUsage}
        attachments={attachments}
        panelStates={panelStates}
        // 回调
        onInputChange={setInputValue}
        onSend={sendMessageWithSkillCommands}
        onSteerSend={steerMessageWithSkillCommands}
        onAbort={abortStream}
        onAddAttachment={addAttachment}
        onUpdateAttachment={updateAttachment}
        onRemoveAttachment={removeAttachment}
        onClearAttachments={clearAttachments}
        onFilesUpload={onFilesUpload}
        onSetPanelState={setPanelState}
        onCompactContext={() => handleCompactContext()}
        isCompactingContext={isCompactingContext}
        compactContextStatus={compactContextStatus}
        getCompactionInfo={getCompactionInfo}
        slashRuntimeStatus={slashRuntimeStatus}
        onExecuteBuiltinSlashCommand={handleExecuteBuiltinSlashCommand}
        slashOverlayCard={
          slashOverlayCardState ? (
            <React.Suspense fallback={null}>
              <LazySlashOverlayCard
                card={slashOverlayCardState}
                onClose={() => setSlashOverlayCardState(null)}
                onInsertToComposer={(text) => {
                  const prev = store.getState().inputValue;
                  store.getState().setInputValue(prev ? `${prev}\n${text}` : text);
                }}
                onCreateFlashcardFromBtw={(question, answer) => {
                  void runBuiltinSlashCommandLazy(slashExecutorDepsRef.current, {
                    commandId: 'anki',
                    args: `${question}\n${answer}`,
                  });
                }}
                runtimeModelLabel={runtimeModelLabel}
                effectiveChatModelId={model2OverrideId || effectiveUnpinnedModelId}
                thinkingStateLabel={thinkingStateLabel}
                permissionLabel={t(`chatV2:authority.permissionPreset.modes.${permissionPreset}`)}
                authorityMode={authorityMode}
                webSearchEnabled={webSearchEnabled}
                ragEnabled={ragEnabled}
                knowledgeBaseProactive={knowledgeBaseProactive}
                activeSkillIds={displayActiveSkillIds}
                selectedMcpServerCount={nonBuiltinMcpServerCount}
                contextWindowUsage={contextWindowUsage}
                sessionUsage={sessionUsage}
                goal={goal}
              />
            </React.Suspense>
          ) : undefined
        }
        // UI 配置
        placeholder={placeholder}
        sendShortcut={sendShortcut}
        leftAccessory={mergedLeftAccessory}
        extraButtonsRight={mergedRightAccessory}
        inputToolSlot={inputToolSlot}
        composerInlinePanel={mergedComposerInlinePanel}
        className={className}
        autoFocus={autoFocus}
        // 模式插件面板
        renderModelPanel={renderModelPanel}
        renderAdvancedPanel={renderAdvancedPanel}
        renderMcpPanel={renderMcpPanel}
        renderSkillPanel={renderSkillPanel}
        onOpenRuntimeModelPanel={handleOpenRuntimeModelPanel}
        // 🔧 MCP 选中状态
        mcpEnabled={selectedMcpServers.length > 0}
        selectedMcpServerCount={nonBuiltinMcpServerCount}
        onClearMcpServers={handleClearMcpServers}
        // ★ Skills 系统（多选模式）
        activeSkillIds={displayActiveSkillIds}
        hasLoadedSkills={hasLoadedSkills}
        onToggleSkill={handleToggleSkill}
        onDeactivateSkill={handleDeactivateSkill}
        onClearAllSkills={handleClearAllSkills}
        // 教材侧栏控制
        textbookOpen={textbookOpen}
        onTextbookToggle={onTextbookToggle}
        // ★ P1（2026-09-07）：当前会话生效模型 ID（附件默认注入模式按其多模态能力取默认）
        effectiveChatModelId={model2OverrideId || effectiveUnpinnedModelId}
        desktopModelId={desktopModelLoading ? undefined : !selectedSessionCliAgent && !runtimeModelMultiSelect?.active &&
          activeRuntimeModelInfo?.isMultimodal !== false && activeRuntimeModelInfo?.supportsTools !== false &&
          (!activeRuntimeModelInfo?.apiProtocol || activeRuntimeModelInfo.apiProtocol === 'openai_responses' ||
            activeRuntimeModelInfo.apiProtocol === 'openai_chat_completions')
            ? activeRuntimeModelInfo?.id ?? null : null}
        // 模型 @mention 自动完成
        modelMentionState={modelMentionState}
        modelMentionActions={modelMentionActions}
        runtimeModelLabel={runtimeModelLabel}
        runtimeModelProviderLabel={runtimeModelProviderLabel}
        runtimeModelIconId={runtimeModelIconId}
        runtimeCurrentModelId={runtimeCurrentModelId}
        runtimeModelOptions={runtimeModelOptions}
        onSelectRuntimeModel={handleSelectRuntimeModel}
        runtimeModelMultiSelect={runtimeModelMultiSelect}
        // 推理模式
        enableThinking={effectiveEnableThinking}
        thinkingStateLabel={thinkingStateLabel}
        thinkingUnsupported={!runtimeModelSupportsReasoning}
        thinkingCanDisable={thinkingControl.canDisable}
        thinkingDepthOptions={runtimeModelSupportsReasoning ? thinkingControl.options : []}
        thinkingDepthValue={runtimeModelSupportsReasoning ? normalizedThinkingSelection.reasoningEffort as ReasoningLevel | undefined : undefined}
        onToggleThinking={handleToggleThinking}
        onSetThinkingDepth={handleSetThinkingDepth}
        // ★ 2026-01 改造：Anki 工具已迁移到内置 MCP 服务器，移除开关
        // 🔧 会话切换 key（用于重置内部状态）
        sessionSwitchKey={sessionSwitchKey}
        // 🔧 P1-27: 上下文引用可视化（仅清空本组件可见引用，不误清技能/伪附件托管引用）
        pendingContextRefs={pendingContextRefs}
        onRemoveContextRef={removeContextRef}
        onClearContextRefs={(resourceIds) => resourceIds.forEach((id) => removeContextRef(id))}
        onContextRefCreated={handleContextRefCreated}
        // 🆕 工具审批请求
        pendingApprovalRequest={pendingApprovalRequest}
        sessionId={sessionId}
        permissionPreset={permissionPreset}
        onPermissionPresetChange={(preset, confirm) => setPermissionPreset(preset, confirm)}
        // 🆕 知识库主动检索 / 知识库检索 / 联网搜索
        knowledgeBaseProactive={knowledgeBaseProactive}
        onKnowledgeBaseProactiveChange={handleKnowledgeBaseProactiveChange}
        ragEnabled={ragEnabled}
        onRagEnabledChange={handleRagEnabledChange}
        webSearchEnabled={webSearchEnabled}
        onWebSearchEnabledChange={handleWebSearchEnabledChange}
        browserTabs={openBrowserTabs}
        onAttachBrowserTab={async (tabId: string) => {
          await attachBrowserTabById(tabId);
        }}
        onAttachAllBrowserTabs={async () => {
          await attachAllBrowserTabs();
        }}
        onRefreshBrowserTabs={refreshBrowserTabs}
        // ★ PDF 页码引用
        studyScope={studyScope}
        pdfPageRefs={pdfPageRefs}
        onRemovePdfPageRef={removePdfPageRef}
        onClearPdfPageRefs={clearPdfPageRefs}
        // ★ U01：缺失 AI 模型 / API 密钥一键引导
        missingApiKey={
          missingApiKey &&
          !selectedSessionCliAgent &&
          !selectedAgents.some((agent) => agent.isExternalCli)
        }
        onOpenApiSettings={handleOpenApiSettings}
        suppressDraftRestore={isDataLoaded === false}
        latestPersistedUserText={latestPersistedUserText}
        />
      </>
    );
  }
);

InputBarV2.displayName = 'InputBarV2';

export default InputBarV2;
