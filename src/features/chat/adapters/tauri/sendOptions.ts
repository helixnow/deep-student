/**
 * Chat V2 - TauriAdapter 拆分模块 —— 发送选项构建：上下文预算、系统提示（含 Skills 目录）、MCP 工具 Schema、瞬态技能注入
 *
 * 自 TauriAdapter.ts 拆出（行为不变）；函数首参 host 为适配器实例，
 * 由 ChatV2TauriAdapter 同名方法委托调用。
 */

import i18n from 'i18next';
import { getErrorMessage } from '@/utils/errorUtils';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { logMultiVariant } from '@/shared/debug/channels/multiVariant';
import { modeRegistry, resolveSessionFeatureFlags } from '../../registry';
import { getTestModeConfig } from '@/utils/testMode';
import type { SendOptions } from '../types';
import { getModelInfoByConfigId } from '../../hooks/useAvailableModels';
import { collectSchemaToolIds } from '../../tools/collector';
import { McpService, type ToolInfo } from '@/mcp/mcpService';
import { skillRegistry } from '../../skills/registry';
import { ensureHostSkillContent, hostSkillSchemaToolIds } from '../../skills/hostResources';
import { renderSkillContentWithArtifact } from '../../skills/artifactSkeleton';
import { groupCache } from '../../core/store/groupCache';
import { compareCodePoints } from '@/ui-sdk/order';
import type { SkillDefinition, ToolSchema } from '../../skills/types';
import { BUILTIN_SERVER_ID, getAvailableSearchEngines } from '@/mcp/searchEngineAvailability';
import {
  EXTERNAL_MCP_INLINE_TOOL_THRESHOLD,
  EXTERNAL_MCP_SKILL_ID,
  HOT_CORE_BUILTIN_TOOL_NAMES,
  INVOKE_TOOL_SCHEMA,
  LOAD_SKILLS_TOOL_SCHEMA,
  getRegisteredSkillRuntimeAdmission,
  getLoadedSkills,
  preloadAutoLoadSkillsForSession,
} from '../../skills/progressiveDisclosure';
import { PROACTIVE_KB_SYSTEM_PROMPT } from '../../skills/builtin-tools/knowledge-retrieval';
import { buildStudySpaceMemoryPromptBlock } from '@/shared/study-space/memoryPrompt';
// 🆕 工作区状态（用于传递 workspaceId 到后端）
import { useWorkspaceStore } from '../../workspace/workspaceStore';
import { inferInputContextBudget } from '@/utils/modelCapabilities';
import { LOG_PREFIX, adapterConsole as console } from './diagnostics';
import { resolveValidatedCompanionState } from './requestHelpers';
import type { TauriAdapterHost, BuildSendOptionsSnapshot } from './adapterHost';

export { buildStudySpaceMemoryPromptBlock };

const MAX_FROZEN_SESSION_PREFIXES = 32;

interface FrozenSessionSystemPrefix {
  groupId: string | null;
  mode: string;
  proactiveKbEnabled: boolean;
  groupSystemPromptKey: string;
  selectedExternalServersKey: string;
  groupSystemPrompt?: string;
  proactiveKbPrompt?: string;
  externalMcpCatalogPrompt?: string;
}

/**
 * Per-session LRU freeze table for frontend-assembled system prompt prefix blocks
 * (`group.systemPrompt`, `PROACTIVE_KB_SYSTEM_PROMPT`).
 *
 * Once a session has persisted turns (`hasPriorTurns === true`), background refreshes
 * of study-space metadata keep the frontend prefix byte-stable to preserve provider KV cache,
 * while explicit user toggles (`ragEnabled`, `kbProactive`) or Settings edits
 * (`group.systemPrompt`) invalidate the frozen entry and take effect immediately.
 * Study-space memory scope is resolved authoritatively on the host from `TurnStudyContext`
 * rather than injecting name-derived `Spaces/<name>` strings into `systemPromptOverride`.
 * Bounded to `MAX_FROZEN_SESSION_PREFIXES` (32) sessions with LRU eviction.
 */
const frozenSessionSystemPrefixes = new Map<string, FrozenSessionSystemPrefix>();

function touchFrozenSessionPrefix(
  sessionId: string,
  entry: FrozenSessionSystemPrefix,
): void {
  if (frozenSessionSystemPrefixes.has(sessionId)) {
    frozenSessionSystemPrefixes.delete(sessionId);
  } else if (frozenSessionSystemPrefixes.size >= MAX_FROZEN_SESSION_PREFIXES) {
    const oldestKey = frozenSessionSystemPrefixes.keys().next().value;
    if (oldestKey !== undefined) {
      frozenSessionSystemPrefixes.delete(oldestKey);
    }
  }
  frozenSessionSystemPrefixes.set(sessionId, entry);
}

/**
 * Invalidate the frozen frontend system prompt prefix for a single session
 * (e.g., on explicit settings reset or session disposal), or clear all entries
 * when called without a `sessionId`.
 */
export function invalidateFrozenSessionSystemPrefix(sessionId?: string): void {
  if (sessionId === undefined) {
    frozenSessionSystemPrefixes.clear();
    return;
  }
  frozenSessionSystemPrefixes.delete(sessionId);
}

export function getFrozenSessionSystemPrefixCacheSize(): number {
  return frozenSessionSystemPrefixes.size;
}

function resolveSessionSystemPrefixParts(args: {
  sessionId: string;
  hasPriorTurns: boolean;
  groupId: string | null;
  mode: string;
  proactiveKbEnabled: boolean;
  groupSystemPromptKey: string;
  selectedExternalServersKey: string;
  computeFresh: () => {
    groupSystemPrompt?: string;
    proactiveKbPrompt?: string;
    externalMcpCatalogPrompt?: string;
  };
}): {
  groupSystemPrompt?: string;
  proactiveKbPrompt?: string;
  externalMcpCatalogPrompt?: string;
} {
  const {
    sessionId,
    hasPriorTurns,
    groupId,
    mode,
    proactiveKbEnabled,
    groupSystemPromptKey,
    selectedExternalServersKey,
    computeFresh,
  } = args;
  if (!sessionId) {
    return computeFresh();
  }

  const existing = frozenSessionSystemPrefixes.get(sessionId);
  const sameContext =
    existing !== undefined &&
    existing.groupId === groupId &&
    existing.mode === mode &&
    existing.proactiveKbEnabled === proactiveKbEnabled &&
    existing.groupSystemPromptKey === groupSystemPromptKey &&
    existing.selectedExternalServersKey === selectedExternalServersKey;
  const shouldReuseFrozen = hasPriorTurns && sameContext;

  if (shouldReuseFrozen && existing) {
    touchFrozenSessionPrefix(sessionId, existing);
    return {
      groupSystemPrompt: existing.groupSystemPrompt,
      proactiveKbPrompt: existing.proactiveKbPrompt,
      externalMcpCatalogPrompt: existing.externalMcpCatalogPrompt,
    };
  }

  const fresh = computeFresh();
  touchFrozenSessionPrefix(sessionId, {
    groupId,
    mode,
    proactiveKbEnabled,
    groupSystemPromptKey,
    selectedExternalServersKey,
    groupSystemPrompt: fresh.groupSystemPrompt,
    proactiveKbPrompt: fresh.proactiveKbPrompt,
    externalMcpCatalogPrompt: fresh.externalMcpCatalogPrompt,
  });
  return fresh;
}

export function resolveInputContextLimit(
  host: TauriAdapterHost,
  modelId: string | undefined,
  model2OverrideId: string | undefined,
  maxTokens: number,
  userContextLimit: number | undefined
): number {
  const effectiveModelId = model2OverrideId || modelId;
  const modelInfo = getModelInfoByConfigId(effectiveModelId);
  const modelLike =
    (typeof modelInfo?.model === 'string' ? modelInfo.model : undefined) ||
    (typeof modelInfo?.name === 'string' ? modelInfo.name : undefined) ||
    effectiveModelId ||
    '';
  const inferredModelMaxOutput =
    typeof modelInfo?.maxOutputTokens === 'number' && Number.isFinite(modelInfo.maxOutputTokens)
      ? modelInfo.maxOutputTokens
      : undefined;

  // 优先使用 ApiConfig 中用户配置/推断引擎写入的 contextWindow
  const configContextWindow =
    typeof modelInfo?.contextWindow === 'number' && modelInfo.contextWindow > 0
      ? modelInfo.contextWindow
      : undefined;

  return inferInputContextBudget({
    modelLike,
    userContextLimit,
    maxOutputTokens: Math.max(maxTokens || 0, inferredModelMaxOutput || 0),
    configContextWindow,
  });
}

export function getContextTruncateLimit(host: TauriAdapterHost, contextLimit: number | undefined): number {
  if (typeof contextLimit === 'number' && Number.isFinite(contextLimit) && contextLimit > 0) {
    return Math.max(2048, Math.floor(contextLimit));
  }
  // 回退：基于当前模型动态计算（而非硬编码值）
  const currentState = host.getCurrentState();
  const { chatParams } = currentState;
  return host.resolveInputContextLimit(
    chatParams.modelId,
    chatParams.model2OverrideId || undefined,
    chatParams.maxTokens,
    undefined
  );
}

export function notifyContextTruncated(host: TauriAdapterHost, removedCount: number): void {
  showGlobalNotification('warning', i18n.t('chatV2:chat.context_truncated', { count: removedCount }));
}

/**
 * 从 Store 状态构建发送选项
 *
 * 集成 modeRegistry：
 * 1. 使用 buildSystemPrompt 生成系统提示
 * 2. 使用 getEnabledTools 获取启用的工具
 */
export async function buildSendOptions(host: TauriAdapterHost, snapshot?: BuildSendOptionsSnapshot): Promise<SendOptions> {
  // 🔧 使用 getCurrentState() 获取最新状态，而非构造时的快照
  // 这确保了 enableThinking 等用户实时修改的参数能正确传递
  const currentState = snapshot?.state ?? host.getCurrentState();
  const pendingContextRefs = snapshot?.pendingContextRefs ?? currentState.pendingContextRefs;
  const { chatParams, features, mode, modeState, sessionId, groupId, sessionMetadata } = currentState;

  // 获取模式插件（使用 getResolved 获取合并了继承链的完整插件）
  const modePlugin = modeRegistry.getResolved(mode);

  // 根据模式工具配置与会话 features 覆写解析功能开关（与 InputBarV2 共用）
  const { ragEnabled, memoryEnabled, webSearchEnabled, ankiEnabled } = resolveSessionFeatureFlags(
    currentState,
    (error) => {
      console.error(LOG_PREFIX, 'Error getting enabled tools:', getErrorMessage(error));
    },
  );

  // 构建系统提示（按会话冻结前端派生块以保护大模型 KV Cache；
  // 显式用户开关 ragEnabled/kbProactive 与 Settings 中的 group.systemPrompt 变更立即生效；
  // 学习空间记忆作用域由后端根据真实绑定权威解析，不再注入基于空间名称的 Spaces/<name> 文本）。
  const effectiveSessionId = (sessionId || host.sessionId || '').trim();
  const hasPriorTurns =
    (Array.isArray(currentState.messageOrder) && currentState.messageOrder.length > 0) ||
    (currentState.messageMap instanceof Map && currentState.messageMap.size > 0);
  const proactiveKbEnabled = Boolean(ragEnabled && features.get('kbProactive'));
  const liveGroup = groupId ? groupCache.get(groupId) : undefined;
  const liveGroupSystemPrompt = liveGroup
    ? (liveGroup.systemPrompt ?? '')
    : (typeof sessionMetadata?.groupSystemPromptSnapshot === 'string'
        ? sessionMetadata.groupSystemPromptSnapshot
        : '');
  const externalTools = await collectExternalToolSchemas(chatParams.selectedMcpServers);
  const selectedExternalServersKey = Array.from(
    new Set((chatParams.selectedMcpServers ?? []).filter((id) => Boolean(id) && id !== BUILTIN_SERVER_ID)),
  )
    .sort(compareCodePoints)
    .join(',');
  const frozenPrefixParts = resolveSessionSystemPrefixParts({
    sessionId: effectiveSessionId,
    hasPriorTurns,
    groupId: groupId || null,
    mode,
    proactiveKbEnabled,
    groupSystemPromptKey: liveGroupSystemPrompt,
    selectedExternalServersKey,
    computeFresh: () => {
      let groupSystemPrompt: string | undefined;
      if (groupId) {
        const group = groupCache.get(groupId);
        if (group?.systemPrompt) {
          groupSystemPrompt = group.systemPrompt;
        } else if (!group && sessionMetadata?.groupSystemPromptSnapshot) {
          groupSystemPrompt = sessionMetadata.groupSystemPromptSnapshot as string;
        }
      }

      // 知识库主动检索提示词（加号菜单 → 知识库 → 主动检索）
      // 仅在 RAG 未被关闭时注入，否则模型会被引导去调用注定被拦截的工具
      const proactiveKbPrompt = proactiveKbEnabled
        ? PROACTIVE_KB_SYSTEM_PROMPT
        : undefined;

      // 外部 MCP 工具超过内联阈值时，在首轮冻结的 system prompt 中声明发现入口，
      // 避免动态改写 tools[] 打碎 KV Cache，同时保证模型知晓 `__external_mcp__` 可按需加载。
      const externalMcpCatalogPrompt = buildDeferredExternalMcpCatalogPrompt(externalTools);

      return { groupSystemPrompt, proactiveKbPrompt, externalMcpCatalogPrompt };
    },
  });

  let systemPromptOverride: string | undefined = frozenPrefixParts.groupSystemPrompt;

  // 2) 模式插件 System Prompt（追加）
  if (modePlugin?.buildSystemPrompt) {
    try {
      const modePrompt = modePlugin.buildSystemPrompt({
        sessionId,
        mode,
        modeState,
      });
      if (modePrompt) {
        systemPromptOverride = systemPromptOverride
          ? `${systemPromptOverride}\n\n${modePrompt}`
          : modePrompt;
      }
    } catch (error) {
      console.error(LOG_PREFIX, 'Error building system prompt:', getErrorMessage(error));
    }
  }

  // 3) 知识库主动检索提示词（会话冻结）
  if (frozenPrefixParts.proactiveKbPrompt) {
    systemPromptOverride = systemPromptOverride
      ? `${systemPromptOverride}\n\n${frozenPrefixParts.proactiveKbPrompt}`
      : frozenPrefixParts.proactiveKbPrompt;
  }

  // 4) 外部 MCP 延迟目录发现提示（仅工具数 > 15 时出现，按会话与所选服务器冻结）
  if (frozenPrefixParts.externalMcpCatalogPrompt) {
    systemPromptOverride = systemPromptOverride
      ? `${systemPromptOverride}\n\n${frozenPrefixParts.externalMcpCatalogPrompt}`
      : frozenPrefixParts.externalMcpCatalogPrompt;
  }

  // pendingParallelModelIds 也从 currentState 获取（保持一致性）
  const parallelIds = currentState.pendingParallelModelIds;
  const contextLimit = host.resolveInputContextLimit(
    chatParams.modelId,
    chatParams.model2OverrideId || undefined,
    chatParams.maxTokens,
    chatParams.contextLimit
  );
  const testModeConfig = getTestModeConfig();

  // 新会话从首轮开始使用用户设为默认的技能指令。
  if (
    getLoadedSkills(host.sessionId).length === 0 &&
    (!Array.isArray(currentState.activeSkillIds) || currentState.activeSkillIds.length === 0)
  ) {
    const preloadedDefaultSkills = preloadAutoLoadSkillsForSession(host.sessionId);
    if (preloadedDefaultSkills.length > 0) {
      console.log(
        LOG_PREFIX,
        '[ProgressiveDisclosure] Preloaded default skills for first turn:',
        preloadedDefaultSkills
      );
    }
  }

  const structuredSkillState = host.getStructuredSkillStateFromStore();
  // Runtime-active skills must pass the same trust/enable/requires admission
  // used by load_skills and model-facing metadata.
  const authoritativeActiveSkillIds = (structuredSkillState
    ? structuredSkillState.manualPinnedSkillIds
    : currentState.activeSkillIds
  ).filter((id) => {
    const skill = skillRegistry.get(id);
    return Boolean(skill && getRegisteredSkillRuntimeAdmission(skill).allowed);
  });
  const modeRequiredSkillIds = (() => {
    const currentWorkspaceId = useWorkspaceStore.getState().currentWorkspaceId;
    return currentWorkspaceId ? ['workspace-tools'] : [];
  })();
  const runtimeLoadedSkillIds = getLoadedSkills(host.sessionId).map(s => s.id);

  const authoritativeLoadedSkillIds = structuredSkillState
    ? Array.from(new Set([
        ...structuredSkillState.agenticSessionSkillIds,
        ...structuredSkillState.branchLocalSkillIds,
        ...structuredSkillState.modeRequiredBundleIds,
        ...modeRequiredSkillIds,
        ...runtimeLoadedSkillIds,
      ]))
    : Array.from(new Set([
        ...runtimeLoadedSkillIds,
        ...modeRequiredSkillIds,
      ]));

  const enabledSkillIdSeed = Array.from(
    new Set([
      ...authoritativeLoadedSkillIds,
      ...authoritativeActiveSkillIds,
    ])
  );
  const enabledSkillIdSet = new Set<string>();
  const pendingSkillIds = [...enabledSkillIdSeed];
  while (pendingSkillIds.length > 0) {
    const skillId = pendingSkillIds.pop();
    if (!skillId || enabledSkillIdSet.has(skillId)) continue;
    const skill = skillRegistry.get(skillId);
    if (!skill || !getRegisteredSkillRuntimeAdmission(skill).allowed) continue;
    enabledSkillIdSet.add(skillId);
    for (const depId of skill?.dependencies ?? []) {
      if (depId && !enabledSkillIdSet.has(depId)) {
        pendingSkillIds.push(depId);
      }
    }
  }
  const authoritativeToolSkillIds = Array.from(enabledSkillIdSet);
  await Promise.all(authoritativeToolSkillIds.map(ensureHostSkillContent));

  const companionState = await resolveValidatedCompanionState({
    sessionId: effectiveSessionId,
    spaceId: groupId || null,
    modeState,
    resolveOpenDesktopNoteFallback: async () =>
      (await import('@/features/workbench')).resolveOpenDesktopCanvasNoteId(),
  });
  if (companionState.ambiguousCandidates && companionState.ambiguousCandidates.length > 1) {
    const titles = companionState.ambiguousCandidates.map((item) => item.title).join(' / ');
    showGlobalNotification(
      'info',
      i18n.t('notes:companion.ambiguousSelect', {
        titles,
        defaultValue: `检测到多个打开的伴随文档（${titles}），请点击目标窗口或使用“发送到对话”指定要审阅的内容。`,
      }),
    );
  }

  const allSkills = skillRegistry.getAll();
  const availableEngines = getAvailableSearchEngines();
  const { mcpToolSchemas, skillContents, skillEmbeddedTools } =
    buildToolCatalog(allSkills, availableEngines, externalTools);

  const options: SendOptions = {
    // ChatParams
    modelId: chatParams.modelId || undefined,
    temperature: chatParams.temperature,
    topP: chatParams.topP,
    frequencyPenalty: chatParams.frequencyPenalty,
    presencePenalty: chatParams.presencePenalty,
    maxTokens: chatParams.maxTokens,
    contextLimit,
    enableThinking: chatParams.enableThinking,
    reasoningEffort: chatParams.reasoningEffort,
    thinkingBudget: chatParams.thinkingBudget,
    replayMode: testModeConfig.replayMode ? 'original' as const : undefined,
    skillStateVersion: (() => {
      const raw = currentState.skillStateJson;
      if (!raw) return undefined;
      try {
        const parsed = JSON.parse(raw) as { version?: unknown };
        return typeof parsed?.version === 'number' ? parsed.version : undefined;
      } catch {
        return undefined;
      }
    })(),
    disableTools: chatParams.disableTools,
    model2OverrideId: chatParams.model2OverrideId || undefined,
    groupId: groupId || undefined,
    groupName: groupId
      ? (groupCache.get(groupId)?.name ?? undefined)
      : undefined,
    groupPinnedResourceIds: groupId
      ? (groupCache.get(groupId)?.pinnedResourceIds ?? [])
      : undefined,
    // 课题首选 runtime root：优先读当前 group 缓存，否则回退 session metadata snapshot。
    // 后端以 DB 课题字段为准；前端透传仅作可观测/兜底辅助，不可信任覆盖未校验 id。
    groupDefaultRuntimeRootId: (() => {
      if (!groupId) return undefined;
      const group = groupCache.get(groupId);
      if (group?.defaultRuntimeRootId) {
        return group.defaultRuntimeRootId;
      }
      const snapshot = sessionMetadata?.groupDefaultRuntimeRootIdSnapshot;
      return typeof snapshot === 'string' && snapshot.length > 0 ? snapshot : undefined;
    })(),
    maxToolRecursion: chatParams.maxToolRecursion,

    // 功能开关（结合用户设置和模式配置）
    ragEnabled,
    memoryEnabled,
    webSearchEnabled,
    ankiEnabled,

    // RAG 配置（从 chatParams 获取）
    ragTopK: chatParams.ragTopK,
    ragLibraryIds: chatParams.ragLibraryIds,
    // 🔧 P1-35: 传递 Rerank 开关配置
    ragEnableReranking: chatParams.ragEnableReranking,

    // 多模态知识库检索配置（由用户开关逐轮快照到请求中）
    multimodalRagEnabled: chatParams.multimodalRagEnabled ?? false,
    multimodalTopK: chatParams.multimodalTopK,
    // 多模态精排未显式设置时跟随全局 Rerank 开关（与 RagPanel 的 UI 默认一致）
    multimodalEnableReranking: chatParams.multimodalEnableReranking ?? chatParams.ragEnableReranking,
    multimodalLibraryIds: chatParams.multimodalLibraryIds,

    // 🆕 图片压缩策略（不设置时后端使用智能默认策略）
    visionQuality: chatParams.visionQuality,

    // ★ 2026-01 简化：VFS RAG 作为唯一知识检索方案
    // ragTopK 和 ragEnableReranking 直接用于 VFS RAG 检索

    // ★ graphIds/graphTopK 已废弃（图谱模块已移除）

    // MCP 工具（从 chatParams 获取选中的服务器）
    mcpTools: chatParams.selectedMcpServers,
    // ========== MCP 工具 Schema 注入 ==========
    // 从 mcpService 获取选中服务器的工具 Schema，传递给后端
    // 后端直接使用这些 Schema 注入到 LLM，而不需要自己连接 MCP 服务器
    mcpToolSchemas,

    // 搜索引擎（从 chatParams 获取选中的引擎）
    searchEngines: chatParams.selectedSearchEngines,

    // 系统提示（注入 Skills 元数据）。R4 发送等待点：首次快照会在此
    // await 持久化冻结成功后才放行，失败 fail-closed 中止发送。
    systemPromptOverride: await host.buildSystemPromptWithSkills(systemPromptOverride),

    // ========== 多变体选项 ==========
    // 从 Store 读取待发送的并行模型 ID，2+ 个模型时触发多变体模式
    parallelModelIds: parallelIds ?? undefined,

    // ========== Schema 工具注入选项（文档 26）==========
    schemaToolIds: undefined as string[] | undefined,

    // 激活技能列表（用于技能内容与工具渐进加载）
    activeSkillIds: authoritativeActiveSkillIds.length > 0 ? authoritativeActiveSkillIds : undefined,

    // ========== 分屏伴随上下文与 Canvas 笔记兼容选项 ==========
    // 每次发送只采集一次伴随快照并由全部并行变体共享；canvasNoteId 仅在伴随对象为笔记时派生。
    canvasNoteId: companionState.canvasNoteId,
    companion: companionState.companion,
  };

  // ========== Schema 工具收集（文档 26）==========
  // 从权威技能状态收集需要注入的 Schema 工具 ID
  // skill_instruction ContextRef 仅作为 UI / 历史兼容缓存，不再参与运行时权限决策
  const schemaToolResult = collectSchemaToolIds({
    pendingContextRefs,
  });
  schemaToolResult.schemaToolIds = [...new Set([
    ...schemaToolResult.schemaToolIds, ...hostSkillSchemaToolIds(authoritativeToolSkillIds),
  ])];
  if (schemaToolResult.schemaToolIds.length > 0) {
    options.schemaToolIds = schemaToolResult.schemaToolIds;
    console.log(LOG_PREFIX, 'Schema tools collected:', schemaToolResult);
  }

  // Transient skill injection includes every runtime-admitted skill so the
  // backend can service load_skills. Rejected skills are represented only by
  // a non-sensitive admission error; their content, metadata, and schemas
  // never cross the frontend/backend boundary.
  if (allSkills.length > 0 || Object.keys(skillContents).length > 0) {
    const skillDependencies: Record<string, string[]> = {};
    const skillPackageRoots: Record<string, string> = {};
    const skillAdmissionErrors: Record<string, string> = {};
    for (const skill of allSkills) {
      const admission = getRegisteredSkillRuntimeAdmission(skill);
      if (!admission.allowed) {
        skillAdmissionErrors[skill.id] = `${admission.code}: ${admission.message}`;
        console.log(LOG_PREFIX, '[TransientSkills] Skip rejected skill injection:', skill.id, admission.code);
        continue;
      }
      skillContents[skill.id] = renderSkillContentWithArtifact(skill);
      if (Array.isArray(skill.dependencies) && skill.dependencies.length > 0) {
        skillDependencies[skill.id] = skill.dependencies.filter(Boolean);
      }
      if (skill.embeddedTools && skill.embeddedTools.length > 0) {
        skillEmbeddedTools[skill.id] = skill.embeddedTools.map(tool => skillToolSchema(tool, availableEngines));
      }
      if (
        authoritativeToolSkillIds.includes(skill.id) &&
        skill.packageRoot &&
        !skill.packageRoot.startsWith('builtin://')
      ) {
        skillPackageRoots[skill.id] = skill.packageRoot;
      }
    }
    if (Object.keys(skillContents).length > 0) {
      options.skillContents = skillContents;
      options.replaySkillContents = { ...skillContents };
      console.log(LOG_PREFIX, '[TransientSkills] Injected skill contents:', Object.keys(skillContents).length);
    }
    if (Object.keys(skillDependencies).length > 0) {
      options.skillDependencies = skillDependencies;
    }
    if (Object.keys(skillEmbeddedTools).length > 0) {
      options.skillEmbeddedTools = skillEmbeddedTools;
      console.log(LOG_PREFIX, '[TransientSkills] Injected skill embeddedTools:', Object.keys(skillEmbeddedTools).length);
    }
    if (Object.keys(skillPackageRoots).length > 0) {
      options.skillPackageRoots = skillPackageRoots;
      console.log(LOG_PREFIX, '[TransientSkills] Injected skill package roots:', Object.keys(skillPackageRoots).length);
    }
    options.skillAdmissionErrors = skillAdmissionErrors;
  }

  // 🔧 调试日志：记录发送选项（包含 modelId）
  logMultiVariant('adapter', 'buildSendOptions', {
    modelId: options.modelId,
    hasModelId: !!options.modelId,
    hasParallelModelIds: !!parallelIds,
    parallelModelIds: parallelIds ?? [],
    count: parallelIds?.length ?? 0,
    willTriggerMultiVariant: (parallelIds?.length ?? 0) >= 2,
    enableThinking: chatParams.enableThinking,
    reasoningEffort: chatParams.reasoningEffort,
    thinkingBudget: chatParams.thinkingBudget,
    isSingleVariant: !parallelIds || parallelIds.length < 2,
  }, options.modelId ? 'success' : 'warning');

  // 单独记录思维链状态
  if (chatParams.enableThinking) {
    logMultiVariant('adapter', 'thinking_enabled', {
      modelId: chatParams.modelId,
      enableThinking: true,
      reasoningEffort: chatParams.reasoningEffort,
      thinkingBudget: chatParams.thinkingBudget,
    }, 'info');
  }

  return options;
}

type McpToolSchema = NonNullable<SendOptions['mcpToolSchemas']>[number];

export function skillToolSchema(tool: ToolSchema, availableEngines: readonly string[]): ToolSchema {
  const { name, description, inputSchema } = tool;
  if (name !== 'builtin-web_search' || availableEngines.length === 0) {
    return { name, description, inputSchema };
  }
  return {
    name, description,
    inputSchema: {
      ...inputSchema,
      properties: {
        ...inputSchema.properties,
        engine: {
          ...inputSchema.properties.engine,
          type: 'string',
          enum: [...availableEngines],
          description: `可用的搜索引擎：${availableEngines.join(', ')}。如果不指定，使用默认配置的引擎。`,
        },
      },
    },
  };
}

export function collectHotCoreToolSchemas(allSkills: readonly SkillDefinition[], availableEngines: readonly string[]) {
  const tools = new Map<string, ToolSchema>();
  for (const skill of allSkills) {
    if (!getRegisteredSkillRuntimeAdmission(skill).allowed) continue;
    for (const tool of skill.embeddedTools ?? []) {
      if (HOT_CORE_BUILTIN_TOOL_NAMES.includes(tool.name) && !tools.has(tool.name)) {
        tools.set(tool.name, skillToolSchema(tool, availableEngines));
      }
    }
  }
  return [...tools.values()].sort((a, b) => compareCodePoints(a.name, b.name));
}

export function externalToolSchema(serverId: string, tool: ToolInfo): McpToolSchema {
  return { name: tool.name, serverId, description: tool.description, inputSchema: tool.input_schema };
}

async function collectExternalToolSchemas(selectedServerIds?: string[]): Promise<McpToolSchema[]> {
  const external: McpToolSchema[] = [];
  for (const serverId of new Set(selectedServerIds)) {
    if (serverId === BUILTIN_SERVER_ID) continue;
    const tools = await McpService.ensureServerTools(serverId);
    external.push(...tools.map(tool => externalToolSchema(serverId, tool)));
  }
  return external;
}

export function buildDeferredExternalMcpCatalogPrompt(
  externalTools: readonly McpToolSchema[],
): string | undefined {
  if (externalTools.length <= EXTERNAL_MCP_INLINE_TOOL_THRESHOLD) {
    return undefined;
  }
  const serverIds = Array.from(
    new Set(externalTools.map((tool) => tool.serverId).filter((id): id is string => Boolean(id))),
  ).sort(compareCodePoints);
  const serverList = serverIds.length > 0 ? ` (servers: ${serverIds.join(', ')})` : '';
  return [
    '<external_mcp_catalog>',
    `There are ${externalTools.length} deferred external MCP tools${serverList}.`,
    `Call \`builtin-load_skills\` with \`skills: ["${EXTERNAL_MCP_SKILL_ID}"]\` to inspect their exact tool names, server_id values, and parameter schemas, then execute them via \`builtin-invoke_tool\` with \`server_id\`, \`tool\`, and \`args\`.`,
    '</external_mcp_catalog>',
  ].join('\n');
}

export function buildToolCatalog(
  allSkills: readonly SkillDefinition[],
  availableEngines: readonly string[],
  externalTools: McpToolSchema[],
) {
  const mcpToolSchemas: McpToolSchema[] = [
    LOAD_SKILLS_TOOL_SCHEMA, INVOKE_TOOL_SCHEMA, ...collectHotCoreToolSchemas(allSkills, availableEngines),
  ];
  const skillContents: Record<string, string> = {};
  const skillEmbeddedTools: Record<string, McpToolSchema[]> = {};
  const sorted = [...externalTools].sort((a, b) =>
    compareCodePoints(a.serverId ?? '', b.serverId ?? '') || compareCodePoints(a.name, b.name));
  if (sorted.length <= EXTERNAL_MCP_INLINE_TOOL_THRESHOLD) {
    mcpToolSchemas.push(...sorted);
  } else {
    skillEmbeddedTools[EXTERNAL_MCP_SKILL_ID] = sorted;
    skillContents[EXTERNAL_MCP_SKILL_ID] = [
      '外部 MCP 工具清单（server_id、tool）。按 <skill_tools> 参数契约调用 builtin-invoke_tool。',
      ...sorted.map(tool => JSON.stringify([tool.serverId, tool.name])),
    ].join('\n');
  }
  return { mcpToolSchemas, skillContents, skillEmbeddedTools };
}

export async function collectMcpToolSchemas(
  _host: TauriAdapterHost,
  selectedServerIds?: string[],
  _loadedSkillIds?: string[],
): Promise<McpToolSchema[]> {
  const externalTools = await collectExternalToolSchemas(selectedServerIds);
  return buildToolCatalog(skillRegistry.getAll(), getAvailableSearchEngines(), externalTools).mcpToolSchemas;
}

/**
 * 构建系统提示（注入 Skills 元数据）
 *
 * 🔧 2026-01-20: 渐进披露模式下，注入 available_skills 列表
 *
 * 将 Skills 元数据追加到系统提示后面，用于 LLM 自动发现和激活技能。
 *
 * 缓存前缀约束（ROUND-01-cache-prefix R1 / ROUND-02-synthesis P1-8）：
 * 目录不按已加载状态收缩，会话内保持恒定，避免 system 前缀在
 * load_skills 之后从第 0 字节变化、打碎整段 prompt cache。
 * 已加载状态由 load_skills 的 tool result 与瞬态技能消息表达。
 *
 * P0 会话快照：目录按 sessionId 冻结首次生成结果，会话中途
 * skill_install 改写 live registry 不会改已发出的 system 目录
 * （与 excludeLoaded 修复同一哲学，新技能由 tool result 表达）。
 *
 * R4 目录原子化：首次快照不再 fire-and-forget —— await 持久化冻结成功
 * （或拿到 first-write-wins 回灌值）后才返回 system，保证第一条 LLM
 * 请求使用的目录字节与 session.metadata 持久化权威一致。
 */
export async function buildSystemPromptWithSkills(
  host: TauriAdapterHost,
  basePrompt: string | undefined
): Promise<string | undefined> {
  // The shared generator applies trust/enable visibility before reading any
  // model-facing description or embedded-tool metadata. The per-session
  // snapshot freezes the first generated catalog so mid-session installs
  // never rewrite the already-sent system prefix.
  const skillMetadataPrompt = await host.ensureAvailableSkillsSnapshotFrozen();
  console.log(LOG_PREFIX, '[ProgressiveDisclosure] Generated available_skills prompt (session-frozen catalog snapshot)');

  // 如果没有 skills 元数据，返回原始提示
  if (!skillMetadataPrompt) {
    return basePrompt;
  }

  if (basePrompt) {
    return `${basePrompt}\n\n${skillMetadataPrompt}`;
  }

  return skillMetadataPrompt;
}
