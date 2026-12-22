/**
 * AgentTaskPanel — AI agent 的 builtin todo_list 步骤面板
 *
 * 附着在 chat 输入栏上方，非阻塞式。展开即见全部 steps。
 * 设计语义对齐 composer shell，颜色随主题 palette 联动。
 *
 * 结构化分区（任务侧栏）：
 * 1. 计划 — todo steps 列表（completed/failed/running 可展开查看结果）
 * 2. 来源 — 只显示计数与「在消息中查看」提示（详情收敛到消息级来源面板）
 * 3. 本地 — runtime 环境状态 + 读/写/命令活动（危险操作 destructive 标注）
 * 4. 工作区文件 / 浏览器下载 — 任务结束后的产出物清单
 * 5. 产物 — 笔记/文件 chip（点击在面板中打开）
 * 6. 变更 — 写入/修改摘要（预览 / 撤销 / 存为笔记）
 * 7. 完成 — attempt_completion 总结 + 变更/产物计数一体叙事
 *
 * 数据提取逻辑在 ./agent-task/extractors.ts；分区 UI 在 ./agent-task/*.tsx，
 * 本文件只负责订阅 store 与编排。
 */

import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { useStore } from 'zustand';
import { resolveSourceWindowId } from '@/utils/sourceWindowId';
import { useShallow } from 'zustand/react/shallow';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { invoke } from '@tauri-apps/api/core';
import {
  ListChecks,
  CheckCircle,
  CaretDown,
  CaretUp,
  Notebook,
  File as FileIcon,
  Globe,
  Brain,
  BookOpen,
  MagnifyingGlass,
  Terminal,
  FolderOpen,
  DownloadSimple,
  SquaresFour,
  CardsThree,
  TreeStructure,
  Translate,
  Exam,
  PenNib,
} from '@phosphor-icons/react';
import type { Icon } from '@phosphor-icons/react';
import type { StoreApi } from 'zustand';
import { cn } from '@/utils/cn';
import { getOfficialResourceTypeUi } from '@/shared/resource-types/lookup';
import type { ResourceTypeUi } from '@/shared/resource-types/official';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { DsButton } from '@/components/ui/DsButton';
import { coarseHitClassFor28, coarseHitClassForBadge16 } from '@/components/ui/coarseHit';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { motion, AnimatePresence } from 'framer-motion';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import type { Block } from '../core/types/block';
import type { ChatStore } from '../core/types';
import {
  listRuntimeDirectory,
  listTaskBrowserDownloads,
  type RuntimeDirectoryPage,
} from '../api/taskWorkspaceApi';
import type { BrowserDownloadObservation } from '@/features/browser/types';
import type {
  AgentTaskStoreApi,
  AgentTaskStoreState,
  ChangeItem,
  SourceItem,
} from './agent-task/types';
import {
  extractChangeCoverageIssues,
  extractChanges,
  extractRuntimeEnvironment,
  extractRuntimeItems,
  extractSources,
  extractSteps,
  extractTaskCompletion,
} from './agent-task/extractors';
import { getBlocksDigest } from './agent-task/blocksDigest';
import { PlanSteps } from './agent-task/PlanSteps';
import { RuntimeSection } from './agent-task/RuntimeSection';
import { ChangesSection } from './agent-task/ChangesSection';
import { BrowserStepMicroCard } from '../plugins/blocks/components/BrowserStepMicroCard';
import {
  ProjectKnowledgeDagDrawer,
  type KnowledgePlan,
  type KnowledgeTodo,
  type ProjectKnowledgeStoreLike,
  type TodoDispatchPayload,
} from './ProjectKnowledgeDagDrawer';
import { canRevealInFolder, revealFileOrOpen } from '@/utils/systemFileOpener';
import {
  getSessionArtifacts,
  type ArtifactEntry,
  type ArtifactKind,
} from '../core/store/artifactRegistry';
import { useArtifactRegistrySync } from './artifacts/useArtifactRegistrySync';
import { useStreamPreferences } from './renderers/StreamPreferencesContext';
import { extractGenerativeUIIntent } from '@/features/generative-ui/bridge/chatBlockBridge';
import { GenerativeUIPanel } from '@/features/generative-ui/components/GenerativeUIPanel';
import { resolveGenerativeUIChatActionHandlers } from '@/features/generative-ui/bridge/resolveGenerativeUIChatActionHandlers';
import { AnkiCardsBlock } from '../plugins/blocks/ankiCardsBlock';
import {
  getSessionSnapshot,
  LazySwarmCapsuleBar,
  observeMeshSession,
  selectActiveExternalThreadForSession,
  useAgentMeshStore,
  useAgentMeshWorkbenchStore,
} from '@/features/agent-mesh';

// 兼容既有消费方/测试的提取函数出口（实现已迁移到 agent-task/extractors）
export {
  isChangeProducingTool,
  isRuntimeTool,
  extractChangeCoverageIssues,
} from './agent-task/extractors';

// ============================================================================
// 图标映射
// ============================================================================

const ORIGIN_ICONS: Record<string, Icon> = {
  web_search: Globe,
  memory: Brain,
  rag: BookOpen,
  multimodal: BookOpen,
  tool: MagnifyingGlass,
};

const ARTIFACT_RESOURCE_ICONS: Record<ResourceTypeUi['refIconToken'], Icon> = {
  NoteIcon: Notebook,
  TextbookIcon: BookOpen,
  ExamIcon: Exam,
  EssayIcon: PenNib,
  TranslationIcon: Translate,
  MindmapIcon: TreeStructure,
  GenericFileIcon: FileIcon,
};

function artifactPresentation(kind: ArtifactKind) {
  if (kind === 'generative-ui') return { icon: SquaresFour, labelKey: 'generativeUi' };
  if (kind === 'anki-cards') return { icon: CardsThree, labelKey: 'ankiCards' };
  const token = getOfficialResourceTypeUi(kind)?.refIconToken;
  return { icon: token ? ARTIFACT_RESOURCE_ICONS[token] : FileIcon, labelKey: kind };
}

/** 产物分区行尾的相对时间（刚刚 / N 分钟前 / N 小时前 / N 天前） */
function relativeTimeLabel(ts: number, t: TFunction): string {
  const minutes = Math.floor((Date.now() - ts) / 60_000);
  if (minutes < 1) return t('artifacts.time.justNow');
  if (minutes < 60) return t('artifacts.time.minutesAgo', { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('artifacts.time.hoursAgo', { count: hours });
  return t('artifacts.time.daysAgo', { count: Math.floor(hours / 24) });
}

// ============================================================================
// Section label
// ============================================================================

const SectionLabel: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="px-4 pt-2 pb-1 text-2xs font-semibold uppercase tracking-wider text-[color:var(--text-muted)] select-none">
    {children}
  </div>
);

const SectionDivider: React.FC = () => (
  <div className="h-px bg-[color:var(--composer-panel-border)] opacity-40 mx-4" />
);

// ============================================================================
// AgentTaskPanel
// ============================================================================

const EMPTY_BLOCKS: Block[] = [];

// Plain text/thinking chunks contribute no task details. Keep every other block
// and any source/tool payload, including sources attached to a content block.
const contributesTaskDetails = (block: Block): boolean =>
  (block.type !== 'content' && block.type !== 'thinking') ||
  Boolean(block.toolName || block.toolOutput || block.citations?.length);

interface Props {
  store: AgentTaskStoreApi;
  /** 完整 ChatStore（产物分区读写面：registry 水合 + AnkiCardsBlock）；调用方传真实 store */
  chatStore?: StoreApi<ChatStore> | null;
  /** 可选自定义项目知识 DAG Store；未传时自动从当前会话 steps 构建拓扑依赖 */
  knowledgeStore?: ProjectKnowledgeStoreLike;
  className?: string;
}

export const AgentTaskPanel: React.FC<Props> = ({
  store,
  chatStore = null,
  knowledgeStore,
  className,
}) => {
  const { t } = useTranslation('chatV2');
  const tr = useCallback(
    (key: string, defaultValue: string, vars?: Record<string, string | number>) => {
      const translated = t(key, { defaultValue, ...vars });
      if (translated && translated !== key && translated !== `chatV2:${key}`) {
        return translated;
      }
      if (!vars) return defaultValue;
      return defaultValue.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) =>
        vars[k] !== undefined ? String(vars[k]) : '',
      );
    },
    [t],
  );
  const [expanded, setExpanded] = useState(false);
  const [openArtifactId, setOpenArtifactId] = useState<string | null>(null);
  const [dagDrawerOpen, setDagDrawerOpen] = useState(false);
  const [dagOverridesBySession, setDagOverridesBySession] = useState<
    Record<string, Record<string, boolean>>
  >({});
  // 📱 小屏：面板高度受限 + 不自动展开（避免把输入栏挤出视口）
  const { isSmallScreen } = useBreakpoint();
  const ref = useRef<HTMLDivElement>(null);

  // Shared digest folds todo/runtime changes across panel and artifact consumers.
  // Expanded details still ignore plain text chunks; only the open artifact stays live.
  const expandedBlocks = useStore(store, useShallow((state: AgentTaskStoreState) =>
    expanded ? Array.from(state.blocks.values()).filter(contributesTaskDetails) : EMPTY_BLOCKS,
  ));
  const openArtifactBlock = useStore(store, (state) =>
    expanded && openArtifactId ? state.blocks.get(openArtifactId) : undefined,
  );
  const sessionId = useStore(store, (s) => s.sessionId);
  const hasActiveMeshOrSwarm = useAgentMeshWorkbenchStore((s) =>
    Boolean(
      sessionId &&
        s.swarmBySession[sessionId] &&
        s.swarmBySession[sessionId].status !== 'completed',
    ),
  );
  const { suspended = false } = useStreamPreferences();
  const meshHostVersion = useAgentMeshStore((s) => s.hostBridgeConnected ? s.hostBridgeVersion : null);
  const snapshotIssue = useAgentMeshStore((s) => {
    if (!sessionId || !s.snapshotIssues[sessionId]) return undefined;
    // Mesh is optional. A failed background read must not create a panel in an ordinary chat.
    return hasActiveMeshOrSwarm || s.selectedCliBySession[sessionId] ||
      selectActiveExternalThreadForSession(s, sessionId) ? s.snapshotIssues[sessionId] : undefined;
  });
  const meshRetrying = snapshotIssue === 'retrying' && meshHostVersion !== null;
  const refreshMesh = useCallback(() => {
    if (!sessionId || suspended || meshHostVersion === null) return;
    void getSessionSnapshot(sessionId);
    void useAgentMeshWorkbenchStore.getState().refreshSessionSnapshot(sessionId);
  }, [sessionId, suspended, meshHostVersion]);
  useEffect(() => {
    if (sessionId) return observeMeshSession(sessionId, suspended);
  }, [sessionId, suspended]);
  useEffect(refreshMesh, [refreshMesh]);
  const streaming = useStore(store, (s) => (s.activeBlockIds?.size ?? 0) > 0);
  const hasRuntimeActivity = useStore(store, (s) => getBlocksDigest(s.blocks).runtimeActivity);
  const todoBlocks = useStore(store, (s) => getBlocksDigest(s.blocks).todoBlocks);
  const browserActivity = useStore(store, (s) => getBlocksDigest(s.blocks).browserActivity);
  const [workspacePage, setWorkspacePage] = useState<RuntimeDirectoryPage | null>(null);
  const [workspaceLoading, setWorkspaceLoading] = useState(false);
  const [browserDownloads, setBrowserDownloads] = useState<BrowserDownloadObservation[]>([]);
  const workspaceRequestSeqRef = useRef(0);
  const downloadsRequestSeqRef = useRef(0);
  const prevSessionIdRef = useRef(sessionId);

  const loadWorkspacePage = useCallback(async (
    relativePath = '',
    cursor?: string,
    append = false,
  ) => {
    if (!sessionId) return;
    const reqSeq = ++workspaceRequestSeqRef.current;
    setWorkspaceLoading(true);
    try {
      const page = await listRuntimeDirectory({
        sessionId,
        rootId: 'workspace',
        relativePath,
        cursor,
        limit: 40,
      });
      if (workspaceRequestSeqRef.current !== reqSeq) return;
      setWorkspacePage((previous) => append && previous
        ? { ...page, entries: [...previous.entries, ...page.entries] }
        : page);
    } catch {
      if (workspaceRequestSeqRef.current !== reqSeq) return;
      setWorkspacePage(null);
    } finally {
      if (workspaceRequestSeqRef.current === reqSeq) {
        setWorkspaceLoading(false);
      }
    }
  }, [sessionId]);

  // todoBlocks 引用由 digest 折叠：todo 块未变时保持同一引用，
  // extractSteps 只在 todo 计划真正更新时重跑
  const { steps, title, isAllDone, message } = useMemo(
    () => extractSteps(todoBlocks),
    [todoBlocks],
  );

  const sessionDagKey = sessionId ?? '__default__';
  const dagCompletedOverrides = useMemo<Record<string, boolean>>(
    () => dagOverridesBySession[sessionDagKey] ?? {},
    [dagOverridesBySession, sessionDagKey],
  );

  const handleToggleDagTodo = useCallback(
    (todo: KnowledgeTodo, completed: boolean) => {
      setDagOverridesBySession((prev) => ({
        ...prev,
        [sessionDagKey]: {
          ...(prev[sessionDagKey] ?? {}),
          [todo.id]: completed,
        },
      }));
    },
    [sessionDagKey],
  );

  const handleDispatchDagTodo = useCallback(
    (payload: TodoDispatchPayload) => {
      const target = chatStore?.getState();
      if (!target || target.sessionId !== sessionId) return;
      target.setInputValue(target.inputValue ? target.inputValue + '\n\n' + payload.prompt : payload.prompt);
      showGlobalNotification(
        'info',
        tr('agentPanel.dagTaskDispatched', '已将就绪任务填入输入框'),
      );
    },
    [chatStore, sessionId, tr],
  );

  const dagPlanData = useMemo(() => {
    const planId = sessionId ? `plan-${sessionId}` : 'plan-session';
    const planHeading = title || tr('agentPanel.currentSessionPlan', '当前会话执行计划');
    const resolvedSteps = steps.map((step, idx) => {
      const id = step.id || `step-${idx + 1}`;
      const nativeCompleted = step.status === 'completed';
      const completed =
        id in dagCompletedOverrides ? dagCompletedOverrides[id] : nativeCompleted;
      return {
        id,
        description: step.description,
        completed,
      };
    });
    const planDone = resolvedSteps.filter((s) => s.completed).length;
    const plan: KnowledgePlan = {
      id: planId,
      body: [
        `# ${planHeading}`,
        '## Steps',
        ...resolvedSteps.map((s) => `- [${s.completed ? 'x' : ' '}] ${s.description}`),
      ].join('\n'),
      sessionId: sessionId ?? null,
      progress: {
        done: planDone,
        total: resolvedSteps.length,
      },
    };
    const todos: KnowledgeTodo[] = resolvedSteps.map((step, idx) => ({
      id: step.id,
      body: step.description,
      completed: step.completed,
      planId,
      dependsOn: idx > 0 ? [resolvedSteps[idx - 1].id] : [],
      sessionId: sessionId ?? null,
    }));
    return {
      plans: resolvedSteps.length > 0 ? [plan] : [],
      todos,
      notes: [],
    };
  }, [steps, title, sessionId, dagCompletedOverrides, tr]);

  // ── 产物架（会话级 registry：generative-ui / anki-cards / note / file）──
  // 折叠态也参与：有产物但无计划/运行时，面板同样出现（pill 显示「产物 N」）
  const { registryVersion } = useArtifactRegistrySync(sessionId ?? null, chatStore);
  const artifacts = useMemo<ArtifactEntry[]>(() => {
    if (!sessionId) return [];
    void registryVersion;
    return getSessionArtifacts(sessionId);
  }, [sessionId, registryVersion]);
  // 内联详情只对「产物即视图」的两类展开；note/file 走右侧附件预览（完整编辑器）
  // 工作区文件：与本次会话产物的关联弱（不一定在会话中变动），默认折叠且沉到面板末尾
  const [workspaceExpanded, setWorkspaceExpanded] = useState(false);

  const sources = useMemo(() => extractSources(expandedBlocks), [expandedBlocks]);

  const changes = useMemo(() => extractChanges(expandedBlocks), [expandedBlocks]);
  const changeCoverageIssues = useMemo(
    () => extractChangeCoverageIssues(expandedBlocks),
    [expandedBlocks],
  );
  const runtimeItems = useMemo(() => extractRuntimeItems(expandedBlocks), [expandedBlocks]);
  const runtimeEnvironment = useMemo(
    () => extractRuntimeEnvironment(expandedBlocks),
    [expandedBlocks],
  );
  const completion = useMemo(() => extractTaskCompletion(expandedBlocks), [expandedBlocks]);

  const done = steps.filter((s) => s.status === 'completed').length;
  const total = steps.length;
  const running = steps.find((s) => s.status === 'running');
  const has = steps.length > 0;
  const progressPercent = total > 0 ? Math.round((done / total) * 100) : 0;

  useEffect(() => {
    if (!expanded || !sessionId || (has && isAllDone !== true)) return;
    let cancelled = false;
    const reqSeq = ++downloadsRequestSeqRef.current;
    void loadWorkspacePage();
    void listTaskBrowserDownloads(sessionId)
      .then((downloads) => {
        if (cancelled || downloadsRequestSeqRef.current !== reqSeq) return;
        setBrowserDownloads(downloads);
      })
      .catch(() => {
        if (cancelled || downloadsRequestSeqRef.current !== reqSeq) return;
        setBrowserDownloads([]);
      });
    return () => {
      cancelled = true;
      workspaceRequestSeqRef.current += 1;
      downloadsRequestSeqRef.current += 1;
    };
  }, [expanded, has, isAllDone, loadWorkspacePage, sessionId]);

  /**
   * 产物点击：
   * - generative-ui / anki-cards → 面板内手风琴展开（产物即视图，无别的完整应用）
   * - note / file → 右侧附件预览面板（复用学习资源管理器预览器，完整编辑器）
   */
  const openArtifact = useCallback((entry: ArtifactEntry, element: EventTarget) => {
    if (entry.kind === 'generative-ui' || entry.kind === 'anki-cards') {
      setOpenArtifactId((prev) => (prev === entry.artifactId ? null : entry.artifactId));
      return;
    }
    if (!entry.targetId) return;
    window.dispatchEvent(new CustomEvent('CHAT_OPEN_ATTACHMENT_PREVIEW', {
      detail: {
        id: entry.targetId, type: entry.kind, title: entry.title,
        sourceSessionId: sessionId, sourceMessageId: entry.sourceMessageId,
        sourceWindowId: resolveSourceWindowId(element),
      },
    }));
  }, [sessionId]);

  /** 手风琴详情（仅 generative-ui / anki-cards 调用） */
  const renderArtifactDetail = useCallback((entry: ArtifactEntry) => {
    const block = openArtifactId === entry.artifactId ? openArtifactBlock : undefined;
    if (!block) {
      return (
        <div className="px-1 py-2 text-2xs text-[color:var(--text-muted)]">
          {t('artifacts.intentUnavailable')}
        </div>
      );
    }
    if (entry.kind === 'generative-ui') {
      const extracted = extractGenerativeUIIntent(
        block.toolOutput, block.content, block.toolInput, block.id,
      );
      const intent = extracted && !extracted.isStreaming ? extracted.intent : null;
      if (!intent) {
        return (
          <div className="px-1 py-2 text-2xs text-[color:var(--text-muted)]">
            {t('artifacts.intentUnavailable')}
          </div>
        );
      }
      return (
        <GenerativeUIPanel
          intent={intent}
          forceCompact
          actionHandlers={typeof intent === 'string' ? undefined : resolveGenerativeUIChatActionHandlers({
            intent,
            toolInput: block.toolInput,
            toolOutput: block.toolOutput,
          })}
        />
      );
    }
    if (!chatStore) {
      return (
        <div className="px-1 py-2 text-2xs text-[color:var(--text-muted)]">
          {t('artifacts.storeUnavailable')}
        </div>
      );
    }
    return <AnkiCardsBlock block={block} store={chatStore} />;
  }, [openArtifactId, openArtifactBlock, chatStore, t]);

  /** 桌面：在系统文件管理器中定位 runtime root 内的文件（artifacts/workspace 等）；
   *  移动端没有文件管理器定位，改为用其他应用打开该文件（systemFileOpener）。 */
  const revealRuntimeFile = useCallback(async (item: ChangeItem) => {
    if (!sessionId || !item.rootId || !item.relativePath) return;
    try {
      const absolutePath = await invoke<string>('chat_v2_resolve_runtime_path', {
        sessionId,
        rootId: item.rootId,
        relativePath: item.relativePath,
      });
      await revealFileOrOpen(absolutePath);
    } catch (error: unknown) {
      showGlobalNotification(
        'warning',
        t(canRevealInFolder() ? 'agentPanel.revealFailed' : 'agentPanel.openExternallyFailed'),
        getErrorMessage(error),
      );
    }
  }, [sessionId, t]);

  const revealResultFile = useCallback(async (rootId: string, relativePath: string) => {
    if (!sessionId) return;
    try {
      const absolutePath = await invoke<string>('chat_v2_resolve_runtime_path', {
        sessionId,
        rootId,
        relativePath,
      });
      await revealFileOrOpen(absolutePath);
    } catch (error: unknown) {
      showGlobalNotification(
        'warning',
        t(canRevealInFolder() ? 'agentPanel.revealFailed' : 'agentPanel.openExternallyFailed'),
        getErrorMessage(error),
      );
    }
  }, [sessionId, t]);

  const openWorkspaceParent = useCallback(() => {
    const current = workspacePage?.relativePath ?? '';
    const parent = current.split('/').filter(Boolean).slice(0, -1).join('/');
    void loadWorkspacePage(parent);
  }, [loadWorkspacePage, workspacePage?.relativePath]);

  // Auto-expand when a NEW running step appears.
  // 只在「进入 running 的步骤发生变化」时展开一次：原实现把 expanded 放进条件里，
  // 用户在步骤仍在 running 时手动折叠会被立刻重新展开，面板收不起来。
  const lastAutoExpandStepRef = useRef<string | null>(null);
  useEffect(() => {
    if (prevSessionIdRef.current === sessionId) return;
    prevSessionIdRef.current = sessionId;
    workspaceRequestSeqRef.current += 1;
    downloadsRequestSeqRef.current += 1;
    setExpanded(false);
    setOpenArtifactId(null);
    setDagDrawerOpen(false);
    setWorkspaceExpanded(false);
    setWorkspacePage(null);
    setWorkspaceLoading(false);
    setBrowserDownloads([]);
    lastAutoExpandStepRef.current = null;
  }, [sessionId]);
  useEffect(() => {
    if (!has || !streaming) return;
    // ★ 高-2 修复：小屏不自动展开（展开态面板会把输入栏挤出视口），
    // 用户仍可通过折叠 pill 手动展开
    if (isSmallScreen) return;
    const runningStep = steps.find((s) => s.status === 'running');
    if (!runningStep) return;
    const stepKey = runningStep.id || runningStep.description;
    if (lastAutoExpandStepRef.current === stepKey) return;
    lastAutoExpandStepRef.current = stepKey;
    setExpanded(true);
  }, [has, streaming, steps, isSmallScreen]);

  const hasBuiltinPanelContent = has || hasRuntimeActivity || artifacts.length > 0;
  if (!hasBuiltinPanelContent && !hasActiveMeshOrSwarm && !snapshotIssue) return null;

  const showSources = sources.length > 0;
  const showArtifacts = artifacts.length > 0;
  const showChanges = changes.length > 0 || changeCoverageIssues.length > 0;
  const showRuntime = runtimeItems.length > 0;
  const showWorkspaceResults = workspacePage !== null
    && (workspacePage.entries.length > 0 || workspacePage.truncated);
  const showBrowserDownloads = browserDownloads.length > 0;
  const artifactsOnly = showArtifacts && !has && !title && !showSources && !showChanges
    && !showRuntime && !showWorkspaceResults && !showBrowserDownloads;
  const showSections = showSources || showArtifacts || showChanges || showRuntime
    || showWorkspaceResults || showBrowserDownloads;
  const completionNarrative = completion?.result || message;
  const showCompletion = isAllDone === true && !!(completionNarrative || showChanges || showArtifacts);
  // 折叠 pill / 展开头部共用：无计划时优先显示产物，其次环境
  const PillIcon = has ? ListChecks : showArtifacts ? SquaresFour : Terminal;
  const baseLabel = title || (has
    ? t('agentPanel.plan')
    : showArtifacts
      ? `${t('agentPanel.artifacts')} ${artifacts.length}`
      : t('agentPanel.environment'));
  // 折叠态正在执行时显示当前步骤；展开头部保持标题（测试锁定旧语义）
  const pillLabel = running ? running.description : baseLabel;
  const meshLabel = snapshotIssue ? tr('agentMesh:mention.agentsSection', '编程与协同代理') : '';

  return (
    <div ref={ref} className={cn('w-full px-4 md:px-8 flex-shrink-0 pb-0', className)}>
      <div className="mx-auto max-w-[var(--chat-thread-max-w)]">
        {snapshotIssue && (
          <div className="flex min-w-0 items-center gap-2 text-caption text-muted-foreground">
            <span role="status" className="min-w-0 [overflow-wrap:anywhere]">
              {meshLabel} · {meshRetrying ? t('common:refreshing') : t('error.loadFailed')}
            </span>
            <DsButton
              variant="ghost"
              size="sm"
              className="min-h-11 min-w-11 shrink-0"
              aria-label={t('common.retryNamed', { name: meshLabel })}
              aria-disabled={meshRetrying || undefined}
              disabled={meshHostVersion === null}
              onClick={meshRetrying ? undefined : refreshMesh}
            >
              {t('error.retry')}
            </DsButton>
          </div>
        )}
        {hasActiveMeshOrSwarm && (
          <React.Suspense fallback={null}>
            <LazySwarmCapsuleBar sessionId={sessionId} />
          </React.Suspense>
        )}

        {/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
            Collapsed pill / Expanded header bar
            ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */}
        {hasBuiltinPanelContent && !expanded && (
          <div
            className={cn(
              'flex w-fit max-w-full items-center gap-2 h-7 px-2.5',
              'rounded-[var(--radius-shell-control)]',
              'transition-all duration-200 ease-out',
              'bg-transparent hover:bg-[color:var(--interactive-hover)]',
            )}
          >
            <DsButton
              variant="ghost"
              size="sm"
              onClick={() => setExpanded(true)}
              aria-expanded={false}
              className={cn(
                '!h-auto !min-w-0 !p-0.5 !gap-1.5 !text-xs !font-medium !text-[color:var(--text-secondary)] hover:!text-[color:var(--text-primary)] !border-none !bg-transparent !shadow-none',
                coarseHitClassFor28,
              )}
            >
              <PillIcon size={12} className="shrink-0 text-[color:hsl(var(--primary))]" weight="fill" />
              {running && (
                <span className="flex-shrink-0 text-2xs font-normal text-[color:var(--text-muted)]">
                  {t('agentPanel.runningPrefix')}
                </span>
              )}
              <span className="min-w-0 truncate max-w-[180px]">{pillLabel}</span>
              <CaretDown size={10} className="shrink-0 text-[color:var(--text-muted)]" />
            </DsButton>

            {has && (
              <>
                {/* 细进度条：done/total（数字计数已在旁，条形只做视觉辅助） */}
                <span
                  className="h-[3px] w-9 flex-shrink-0 overflow-hidden rounded-full bg-[color:var(--border-soft)]"
                  aria-hidden="true"
                >
                  <span
                    className="block h-full rounded-full bg-[color:hsl(var(--primary))]"
                    style={{
                      width: `${progressPercent}%`,
                      transition: 'width var(--chat-motion-base, 200ms) var(--chat-motion-ease, cubic-bezier(0.22, 1, 0.36, 1))',
                    }}
                  />
                </span>
                <span className="text-2xs tabular-nums text-[color:var(--text-muted)] font-medium min-w-[2em] text-right">
                  {done}/{total}
                </span>
              </>
            )}
          </div>
        )}

        {/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
            Expanded panel: plan / sources / runtime / results / changes / completion
            ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */}
        <AnimatePresence>
          {hasBuiltinPanelContent && expanded && (
            <motion.div
              data-slot="agent-task-panel"
              initial={{ opacity: 0, y: -4, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -4, scale: 0.98 }}
              transition={{ duration: 0.15, ease: [0.16, 1, 0.3, 1] }}
              data-wb-blur-surface
              className={cn(
                'mt-1',
                'w-full overflow-hidden',
                // ★ 高-2 修复：展开态设总高度上限 + 内部滚动，小屏不再把输入栏挤出视口
                'flex max-h-[min(60vh,480px)] flex-col',
                'rounded-[var(--radius-shell-toolbar)]',
                'border border-[color:var(--composer-panel-border)]',
                'bg-[color:var(--composer-panel-surface)]',
                'shadow-[var(--composer-panel-shadow)]',
                'backdrop-blur-[18px] saturate-[140%]',
              )}
            >
              <div className="flex flex-shrink-0 items-center gap-2 px-4 py-2.5">
                <PillIcon size={15} className="text-[color:hsl(var(--primary))] flex-shrink-0" />
                <span className="text-sm font-semibold text-[color:var(--text-primary)] truncate flex-1 min-w-0">
                  {baseLabel}
                </span>
                {has && (
                  <span className="text-caption tabular-nums text-[color:var(--text-muted)] flex-shrink-0">
                    {done}/{total}
                  </span>
                )}
                <DsButton
                  variant="ghost"
                  onClick={() => setExpanded(false)}
                  // ★ 触控目标：18px 视觉不变（caret 10 + p-1 8，leading-none 无 strut），
                  // 触屏 -inset-3.5 → 46px 命中（原 -inset-3 只有 42px）
                  className={cn(
                    '!h-auto !min-w-0 !p-1 !gap-0 !border-none !bg-transparent !shadow-none text-[color:var(--text-muted)] hover:text-[color:var(--text-primary)] relative',
                    coarseHitClassForBadge16,
                  )}
                  aria-label={t('agentPanel.collapsePanel')}
                  aria-expanded={true}
                >
                  <CaretUp size={10} />
                </DsButton>
              </div>
              {/* ★ 高-2：分区内容统一在此容器内滚动（头部保持固定） */}
              <CustomScrollArea className="min-h-0 flex-1">
              <SectionDivider />

              {/* ── 区 1：计划（无 todo 计划时整区隐藏，Runtime/Changes 仍可见） ── */}
              {has && (
                <div className="flex items-center justify-between px-4 pt-2 pb-1">
                  {showSections ? (
                    <span className="text-2xs font-semibold uppercase tracking-wider text-[color:var(--text-muted)] select-none">
                      {t('agentPanel.plan')}
                    </span>
                  ) : (
                    <span />
                  )}
                  <DsButton
                    variant="outline"
                    size="sm"
                    data-testid="toggle-project-knowledge-dag-drawer"
                    aria-expanded={dagDrawerOpen}
                    onClick={() => setDagDrawerOpen((prev) => !prev)}
                    className="!h-auto !gap-1 rounded border-border/35 bg-background/60 !px-2 !py-0.5 text-caption font-normal text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
                  >
                    <span>{tr('agentPanel.dagTopologyView', 'DAG 拓扑视图')}</span>
                  </DsButton>
                </div>
              )}
              {has && <PlanSteps steps={steps} />}
              {has && dagDrawerOpen && (
                <div className="border-t border-[color:var(--border-soft)]">
                  <ProjectKnowledgeDagDrawer
                    store={knowledgeStore}
                    data={knowledgeStore ? undefined : dagPlanData}
                    isOpen={dagDrawerOpen}
                    onClose={() => setDagDrawerOpen(false)}
                    onToggleTodo={handleToggleDagTodo}
                    onDispatchTodo={chatStore ? handleDispatchDagTodo : undefined}
                    embedded
                  />
                </div>
              )}

              {/* ── 区 2：来源（信息架构收敛：只显示计数，详情在消息级来源面板） ── */}
              {showSources && (
                <>
                  <SectionDivider />
                  <div className="flex min-w-0 items-center gap-2 px-4 py-2 text-caption">
                    <span className="flex-shrink-0 text-2xs font-semibold uppercase tracking-wider text-[color:var(--text-muted)] select-none">
                      {t('agentPanel.sources')}
                      <span className="ml-1.5 normal-case tracking-normal font-normal font-mono tabular-nums">{sources.length}</span>
                    </span>
                    {/* 来源类型概览图标（去重后每类一枚） */}
                    <span className="flex flex-shrink-0 items-center gap-1 text-[color:var(--text-muted)]">
                      {[...new Set(sources.map((s: SourceItem) => s.origin))].slice(0, 4).map((origin) => {
                        const OriginIcon = ORIGIN_ICONS[origin] ?? MagnifyingGlass;
                        return <OriginIcon key={origin} size={11} />;
                      })}
                    </span>
                    <span className="min-w-0 truncate text-[color:var(--text-muted)]">
                      {t('agentPanel.sourcesInMessage')}
                    </span>
                  </div>
                </>
              )}

              {/* ── 区 3：Runtime — Codex 式环境状态行 + 可展开本地活动 ── */}
              {showRuntime && (
                <>
                  <SectionDivider />
                  <RuntimeSection items={runtimeItems} environment={runtimeEnvironment} />
                </>
              )}

              {/* ── 区 3b：浏览器步骤微缩条 ── */}
              {browserActivity.length > 0 && (
                <>
                  <SectionDivider />
                  <div className="px-4 py-2">
                    <BrowserStepMicroCard entries={browserActivity} />
                  </div>
                </>
              )}

              {/* ── 区 4b：浏览器下载 ── */}
              {showBrowserDownloads && (
                <>
                  <SectionDivider />
                  <SectionLabel>
                    {t('agentPanel.browserDownloads')}
                    <span className="ml-1.5 normal-case tracking-normal font-normal">{browserDownloads.length}</span>
                  </SectionLabel>
                  <div className="px-4 pb-2">
                    {browserDownloads.map((download) => (
                      <DsButton
                        key={download.id}
                        variant="ghost"
                        size="sm"
                        disabled={download.state !== 'completed'}
                        onClick={() => void revealResultFile(download.rootId, download.relativePath)}
                        // ★ 触控目标：触屏行高提到 44px（列表内加高只增加滚动量）
                        className="!flex !h-7 w-full min-w-0 !justify-start !gap-2 !rounded-[5px] !border-none !bg-transparent !px-2 text-left text-caption font-normal text-foreground hover:!bg-[color:var(--interactive-hover)] disabled:cursor-default disabled:opacity-60"
                        title={download.locator}
                      >
                        <DownloadSimple size={12} className="shrink-0" />
                        <span className="min-w-0 flex-1 truncate">{download.filename}</span>
                        <span className="shrink-0 text-2xs text-[color:var(--text-muted)]">{download.state}</span>
                      </DsButton>
                    ))}
                  </div>
                </>
              )}

              {/* ── 区 5：产物（会话级产物架：列表点击展开/打开，替代原右侧产物面板） ── */}
              {showArtifacts && (
                <>
                  {!artifactsOnly && (
                    <>
                      <SectionDivider />
                      <SectionLabel>
                        {t('agentPanel.artifacts')}
                        <span className="ml-1.5 normal-case tracking-normal font-normal">{artifacts.length}</span>
                      </SectionLabel>
                    </>
                  )}
                  <div className="min-w-0 px-2 pb-2 [container-type:inline-size] md:px-4">
                    {artifacts.map((entry) => {
                      const { icon: ArtifactIcon, labelKey } = artifactPresentation(entry.kind);
                      const expandable = entry.kind === 'generative-ui' || entry.kind === 'anki-cards';
                      const isOpen = openArtifactId === entry.artifactId;
                      const kindLabel = entry.kind === 'anki-cards' && entry.cardCount !== undefined
                        ? t('artifacts.fallbackTitle.ankiCards', { count: entry.cardCount })
                        : t(`artifacts.kind.${labelKey}`);
                      return (
                        <div key={entry.artifactId}>
                          <DsButton
                            variant="ghost"
                            size="sm"
                            onClick={(event) => openArtifact(entry, event.currentTarget)}
                            aria-expanded={expandable ? isOpen : undefined}
                            className="!flex !h-auto min-h-11 w-full !min-w-0 !justify-start !gap-2 !whitespace-normal !rounded-[5px] !border-none !bg-transparent !px-2 !py-1.5 text-left text-caption font-normal text-foreground hover:!bg-[color:var(--interactive-hover)] [@container_(min-width:420px)]:min-h-7 [@container_(min-width:420px)]:!py-1"
                          >
                            <ArtifactIcon size={12} className="shrink-0 text-[color:hsl(var(--primary))]" />
                            {/* 窄栏先把类型和时间移到次行，保留区分不同课件和牌组的标题后缀。 */}
                            <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-left [@container_(min-width:420px)]:flex-row [@container_(min-width:420px)]:items-baseline [@container_(min-width:420px)]:gap-2">
                              <span className="min-w-0 [overflow-wrap:anywhere] [@container_(min-width:420px)]:flex-1">{entry.title}</span>
                              <span className="flex flex-wrap items-baseline gap-x-1 text-2xs text-[color:var(--text-muted)]">
                                {entry.title !== kindLabel && <span>{kindLabel} ·</span>}
                                <span className="whitespace-nowrap">{relativeTimeLabel(entry.createdAt, t)}</span>
                              </span>
                            </span>
                            {expandable && (
                              <CaretDown
                                size={10}
                                className={cn(
                                  'shrink-0 text-[color:var(--text-muted)] transition-transform',
                                  isOpen && 'rotate-180',
                                )}
                              />
                            )}
                          </DsButton>
                          {expandable && isOpen && (
                            <div className="mb-2 mt-1 min-w-0 py-1 [@container_(min-width:420px)]:border-l-2 [@container_(min-width:420px)]:border-[color:var(--border-soft)] [@container_(min-width:420px)]:pl-2.5">
                              {renderArtifactDetail(entry)}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </>
              )}

              {/* ── 区 6：变更 ── */}
              {showChanges && (
                <>
                  <SectionDivider />
                  <SectionLabel>
                    {t('agentPanel.changes')}
                    <span className="ml-1.5 normal-case tracking-normal font-normal">{changes.length}</span>
                  </SectionLabel>
                  <ChangesSection
                    changes={changes}
                    coverageIssues={changeCoverageIssues}
                    sessionId={sessionId}
                    onRevealRuntimeFile={(item) => void revealRuntimeFile(item)}
                  />
                </>
              )}

              {/* ── 区 7：完成 — 总结 + 变更/产物计数一体叙事（单一 footer） ── */}
              {showCompletion && (
                <div className="flex-shrink-0 space-y-1 border-t border-[color:var(--composer-panel-border)] px-4 py-2.5">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-[color:hsl(var(--success))]">
                    <CheckCircle size={14} weight="fill" />
                    {t('completion.title')}
                  </div>
                  {completionNarrative && (
                    <p className="m-0 whitespace-pre-wrap break-words text-xs leading-relaxed text-[color:var(--text-secondary)]">
                      {completionNarrative}
                    </p>
                  )}
                  {(showChanges || showArtifacts) && (
                    <div className="flex flex-wrap items-center gap-2 text-2xs text-[color:var(--text-muted)]">
                      {changes.length > 0 && (
                        <span>{t('agentPanel.completionChanges', { count: changes.length })}</span>
                      )}
                      {changes.length > 0 && artifacts.length > 0 && <span aria-hidden="true">·</span>}
                      {artifacts.length > 0 && (
                        <span>{t('agentPanel.completionArtifacts', { count: artifacts.length })}</span>
                      )}
                    </div>
                  )}
                  {completion?.command && (
                    <code className="block w-fit max-w-full truncate rounded bg-[color:var(--interactive-hover)] px-1.5 py-0.5 font-mono text-2xs text-[color:var(--text-secondary)]" title={completion.command}>
                      {completion.command}
                    </code>
                  )}
                </div>
              )}

              {/* ── 区 8：工作区文件（沉底 + 默认折叠：与本次会话产物关联弱，
                     不一定是会话内产生的变动；展开后仍可浏览/定位文件） ── */}
              {showWorkspaceResults && workspacePage && (
                <>
                  <SectionDivider />
                  <DsButton
                    variant="ghost"
                    size="sm"
                    onClick={() => setWorkspaceExpanded((prev) => !prev)}
                    aria-expanded={workspaceExpanded}
                    className="!flex !h-auto w-full !justify-start !gap-1.5 !border-none !bg-transparent !px-4 !pt-2 !pb-1 text-left text-2xs font-semibold uppercase tracking-wider text-[color:var(--text-muted)] select-none hover:!bg-transparent hover:text-[color:var(--text-primary)]"
                  >
                    <span>{t('agentPanel.workspaceFiles')}</span>
                    <span className="normal-case tracking-normal font-normal">
                      {workspacePage.entries.length}{workspacePage.truncated ? '+' : ''}
                    </span>
                    <CaretDown
                      size={10}
                      className={cn('transition-transform', workspaceExpanded && 'rotate-180')}
                    />
                  </DsButton>
                  {workspaceExpanded && (
                    <div className="px-4 pb-2">
                      <div className="flex min-w-0 items-center gap-1 px-2 pb-1 text-2xs text-[color:var(--text-muted)]">
                        {workspacePage.relativePath && (
                          <DsButton
                            variant="ghost"
                            size="sm"
                            onClick={openWorkspaceParent}
                            className="inline-flex !h-auto shrink-0 items-center !border-none !bg-transparent !p-0 text-2xs font-normal text-[color:var(--text-muted)] hover:!bg-transparent hover:text-[color:var(--text-primary)]"
                          >
                            .. /
                          </DsButton>
                        )}
                        <span className="truncate font-mono">{workspacePage.relativePath || '/'}</span>
                      </div>
                      <div>
                        {workspacePage.entries.map((entry) => {
                          const isDirectory = entry.kind === 'directory';
                          return (
                            <DsButton
                              key={`${entry.kind}:${entry.relativePath}`}
                              variant="ghost"
                              size="sm"
                              onClick={() => isDirectory
                                ? void loadWorkspacePage(entry.relativePath)
                                : void revealResultFile('workspace', entry.relativePath)}
                              // ★ 触控目标：触屏行高提到 44px（列表内加高只增加滚动量）
                              className="!flex !h-7 w-full min-w-0 !justify-start !gap-2 !rounded-[5px] !border-none !bg-transparent !px-2 text-left text-caption font-normal text-foreground hover:!bg-[color:var(--interactive-hover)]"
                              title={entry.relativePath}
                            >
                              {isDirectory ? <FolderOpen size={12} /> : <FileIcon size={12} />}
                              <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                              {entry.sizeBytes != null && (
                                <span className="shrink-0 text-2xs text-[color:var(--text-muted)]">{entry.sizeBytes} B</span>
                              )}
                            </DsButton>
                          );
                        })}
                      </div>
                      {workspacePage.nextCursor && (
                        <DsButton
                          variant="ghost"
                          size="sm"
                          disabled={workspaceLoading}
                          onClick={() => void loadWorkspacePage(
                            workspacePage.relativePath,
                            workspacePage.nextCursor ?? undefined,
                            true,
                          )}
                          className="mt-1 inline-flex !h-auto items-center !border-none !bg-transparent !px-2 !py-0.5 text-2xs font-normal text-[color:hsl(var(--primary))] hover:!bg-transparent disabled:opacity-50"
                        >
                          {workspaceLoading
                            ? t('agentPanel.loadingFiles')
                            : t('agentPanel.loadMoreFiles')}
                        </DsButton>
                      )}
                      {workspacePage.truncated && !workspacePage.nextCursor && (
                        <div className="px-2 pt-1 text-2xs text-[color:var(--text-muted)]">
                          {t('agentPanel.fileTreeTruncated')}
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
              </CustomScrollArea>{/* ★ 高-2 滚动容器结束 */}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
};

export default AgentTaskPanel;
