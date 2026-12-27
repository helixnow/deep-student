import React, { useMemo, useCallback, useEffect, useRef, useState } from 'react';
import { useSuperAgentEnabledStore } from '@/stores/superAgentEnabledStore';
import { useSuperSessionEntry } from '@/features/chat/superSession/useSuperSessionEntry';
import { SessionRow, useStableSessionRowActions } from './sidebar/SessionRow';
import { invoke } from '@tauri-apps/api/core';
import { AnimatePresence } from 'framer-motion';
import { useTranslation } from 'react-i18next';
import {
  Archive,
  Atom,
  BookOpen,
  Bookmark,
  Brain,
  Calculator,
  Camera,
  CaretDoubleDown,
  CaretDoubleUp,
  ChartLine,
  Circuitry,
  Code,
  Cpu,
  Database,
  Desktop,
  Dna,
  FileText,
  Flask,
  Folder,
  FolderPlus,
  FolderOpen,
  Function as FunctionIcon,
  Globe,
  GraduationCap,
  Graph,
  Heart,
  Translate,
  Lightbulb,
  MathOperations,
  Microscope,
  CircleNotch,
  Chat,
  MagnifyingGlass,
  MusicNote,
  Network,
  Palette,
  Rocket,
  Scales,
  Sigma,
  Sparkle,
  Star,
  Target,
  Terminal,
  Trophy,
  X,
} from '@phosphor-icons/react';
import type { Icon } from '@phosphor-icons/react';
import { useSlot } from '@/ui-kernel/react';
import type { ShellNavItem } from '@/ui-kernel/contracts/shell';
import { renderNavigationIcon } from '@/ui-plugins/official/shell/renderNavigationIcon';
import { shellNavigationItems } from '@/ui-plugins/official/shell/navigation';
import type { SlotEntry } from '@/ui-kernel/slots';
import { isNavEntryActive, resolveNavEntryClick } from '@/app/navigation/cardsHub';
import { useIsUILabEnabled } from '../utils/uiLabToggle';
import { cn } from '@/utils/cn';
import { DsButton } from '@/components/ui/DsButton';
import { CommonTooltip } from '@/components/shared/CommonTooltip';
import { sessionManager } from '@/features/chat/core/session/sessionManager';
import type { ChatSession } from '@/features/chat/types/session';
import type { SessionGroup } from '@/features/chat/types/group';
import { buildPinnedSessionMetadata, isSessionPinned, isSuperAgentSession } from '@/features/chat/utils/sessionPin';
import { getSessionTitleText } from '@/features/chat/utils/sessionTitle';
import { useSidebarSessionData } from '@/features/chat/hooks/useSessionManagement';
import {
  isVisibleHistorySession,
  useSidebarFilterPrefs,
} from '@/features/chat/hooks/useSidebarFilterPrefs';
import { SidebarFilterMenu } from '@/features/chat/components/SidebarFilterMenu';
import { SessionGroupActions } from '@/features/chat/pages/SessionGroupActions';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { readLastActiveSessionId } from '@/shared/chat/sessionStorage';
import { requestChatSessionNavigation } from '@/shared/pendingChatNavigation';
import { hasPendingSidebarMove, moveSidebarSession } from '@/api/moveSidebarSession';
import { SessionListLoadError, SessionPageError } from './sidebar/SessionListLoadError';
import type { AppUpdaterController } from '@/hooks/useAppUpdater';
import type { CurrentView } from '@/types/navigation';
import { useCommandPalette, useCommandShortcut } from '@/command-palette/CommandPaletteProvider';
import { pageLifecycleTracker } from '@/debug-panel/services/pageLifecycleTracker';
import { StudyComposeIcon } from './icons/StudySidebarIcons';
import {
  persistWorkbenchModeEnabled,
  readWorkbenchModeEnabled,
} from '@/features/settings/components/workbenchMode';
import { isWorkbenchHostEnabled, subscribeWorkbenchHost } from '@/shared/workbenchHost';
import { COMMAND_EVENTS } from '@/command-palette/hooks/useCommandEvents';
import { formatShortcut } from '@/command-palette/registry/shortcutUtils';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { showArchiveSessionToast } from '@/features/chat/utils/archiveSessionToast';
import { openArchivedSessionsSettings } from '@/utils/pendingSettingsTab';
import {
  markSessionSidebarIndicatorSeen,
  useSessionSidebarIndicators,
} from '@/features/chat/hooks/useSessionSidebarIndicators';
import { isMacOS, isMobilePlatform } from '@/utils/platform';
import { displayQuickLearningLabel } from '@/quick-assistant/displayName';
import {
  WorkbenchSidebarRow as SidebarRow,
  WorkbenchSidebarRowLabel as SidebarRowLabel,
  WorkbenchSidebarSectionHeader,
  WorkbenchSidebarSurface,
  WorkbenchSidebarFixed,
  WorkbenchSidebarScroll,
} from '@/features/workbench/components/sidebar';
import { INBOX_SPACE_ID } from '@/shared/study-space/types';
import { formatSpaceCountdown } from '@/shared/study-space/spaceCountdown';
import { requestChatGroupAction } from '@/shared/study-space/pendingGroupAction';
import { projectStudySpace, useStudySpaceStore } from '@/stores/studySpaceStore';

interface ModernSidebarProps {
  currentView: CurrentView;
  onViewChange: (view: CurrentView) => void;
  /** Workbench Chat 窗口只保留会话管理，不显示全局应用入口。 */
  navigationScope?: 'full' | 'chat';
  sidebarCollapsed?: boolean;
  updater?: SidebarUpdater;
}

export type SidebarUpdater = Pick<
  AppUpdaterController,
  'checking' | 'available' | 'info' | 'downloading' | 'progress' | 'readyToRelaunch' | 'performUpdateAction'
>;

type SidebarSectionId = 'pinned' | 'topics' | 'conversations';
const SIDEBAR_SESSION_PREVIEW_LIMIT = 5;

interface RecentSessionGroup {
  id: string;
  label: string;
  icon?: string;
  color?: string;
  sessions: ChatSession[];
}

const RECENT_GROUP_PRESET_ICONS: Record<string, Icon> = {
  folder: Folder,
  'folder-open': FolderOpen,
  star: Star,
  heart: Heart,
  'book-open': BookOpen,
  'graduation-cap': GraduationCap,
  code: Code,
  calculator: Calculator,
  flask: Flask,
  atom: Atom,
  globe: Globe,
  languages: Translate,
  translate: Translate,
  cpu: Cpu,
  function: FunctionIcon,
  circuit: Circuitry,
  circuitry: Circuitry,
  network: Network,
  graph: Graph,
  math: MathOperations,
  sigma: Sigma,
  terminal: Terminal,
  database: Database,
  microscope: Microscope,
  dna: Dna,
  scales: Scales,
  chart: ChartLine,
  music: MusicNote,
  palette: Palette,
  camera: Camera,
  lightbulb: Lightbulb,
  target: Target,
  trophy: Trophy,
  rocket: Rocket,
  brain: Brain,
  sparkles: Sparkle,
  'message-square': Chat,
  'file-text': FileText,
  bookmark: Bookmark,
};

function isSessionGroup(value: unknown): value is SessionGroup {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<SessionGroup>;
  return typeof candidate.id === 'string'
    && typeof candidate.name === 'string'
    && typeof candidate.sortOrder === 'number';
}

function normalizeStudySpaceGroup(group: SessionGroup): SessionGroup {
  return {
    ...group,
    defaultSkillIds: Array.isArray(group.defaultSkillIds) ? group.defaultSkillIds : [],
    pinnedResourceIds: Array.isArray(group.pinnedResourceIds) ? group.pinnedResourceIds : [],
    persistStatus: group.persistStatus ?? 'active',
  };
}

function sortSessionsByUpdatedAt(sessions: ChatSession[]): ChatSession[] {
  return [...sessions].sort((left, right) => {
    const pinDelta = Number(isSessionPinned(right)) - Number(isSessionPinned(left));
    if (pinDelta !== 0) return pinDelta;

    const leftTimestamp = left.updatedAt ?? left.createdAt ?? '';
    const rightTimestamp = right.updatedAt ?? right.createdAt ?? '';
    return rightTimestamp.localeCompare(leftTimestamp);
  });
}

function sortGroups(groups: SessionGroup[]): SessionGroup[] {
  return [...groups].sort((left, right) => {
    const pinDelta = Number(isSessionGroupPinned(right)) - Number(isSessionGroupPinned(left));
    if (pinDelta !== 0) {
      return pinDelta;
    }
    if (left.sortOrder !== right.sortOrder) {
      return left.sortOrder - right.sortOrder;
    }
    return (right.updatedAt ?? '').localeCompare(left.updatedAt ?? '');
  });
}

function isSessionGroupPinned(group: Pick<SessionGroup, 'sortOrder'>): boolean {
  return group.sortOrder < 0;
}

function getNextPinnedGroupSortOrder(groups: SessionGroup[], groupId: string): number {
  const pinnedSortOrders = groups
    .filter((group) => group.id !== groupId && isSessionGroupPinned(group))
    .map((group) => group.sortOrder);

  return Math.min(0, ...pinnedSortOrders) - 1;
}

function getNextUnpinnedGroupSortOrder(groups: SessionGroup[], groupId: string): number {
  const unpinnedSortOrders = groups
    .filter((group) => group.id !== groupId && !isSessionGroupPinned(group))
    .map((group) => group.sortOrder);

  return Math.max(0, ...unpinnedSortOrders) + 1;
}

function NewSessionShortcutHint({ shortcut }: { shortcut: string }) {
  return (
    <kbd
      aria-hidden="true"
      className="hidden shrink-0 items-center rounded-md border border-black/10 bg-white/55 px-1.5 py-0.5 text-2xs font-medium leading-none text-[color:var(--shell-navigation-muted)] opacity-0 transition-opacity duration-150 ease-out group-hover/new-session-action:opacity-100 group-focus-visible/new-session-action:opacity-100 motion-reduce:transition-none dark:border-white/10 dark:bg-white/5 lg:inline-flex"
    >
      {shortcut}
    </kbd>
  );
}

function isFinePointerDesktopSurface(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return true;
  }

  return window.matchMedia('(pointer: fine)').matches;
}

function SidebarSessionOverflowToggle({
  label,
  onClick,
}: {
  label: string;
  onClick: React.MouseEventHandler<HTMLButtonElement>;
}) {
  return (
    // Explicitly plain text: no icon, no hover visual treatment.
    // eslint-disable-next-line ds-components/no-native-button
    <button
      type="button"
      aria-label={label}
      className="sidebar-session-toggle block w-full cursor-default appearance-none border-0 bg-transparent py-1 pl-7 pr-2.5 text-left text-xs font-normal leading-none text-[color:var(--shell-navigation-muted)] outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
      onClick={onClick}
    >
      {label}
    </button>
  );
}

export function reorderSidebarSessionGroups(groups: SessionGroup[], sourceGroupId: string, targetGroupId: string): SessionGroup[] {
  const sourceIndex = groups.findIndex((group) => group.id === sourceGroupId);
  const targetIndex = groups.findIndex((group) => group.id === targetGroupId);

  if (sourceIndex === -1 || targetIndex === -1 || sourceIndex === targetIndex) {
    return groups;
  }

  const next = [...groups];
  const [movedGroup] = next.splice(sourceIndex, 1);
  next.splice(targetIndex, 0, movedGroup);

  return next.map((group, index) => ({
    ...group,
    sortOrder: index,
  }));
}

const ModernSidebarImpl: React.FC<ModernSidebarProps> = ({
  currentView,
  onViewChange,
  navigationScope = 'full',
  sidebarCollapsed = false,
  updater,
}) => {
  const { t, i18n } = useTranslation(['sidebar', 'common', 'chatV2', 'command_palette']);
  const { openSessionSearch } = useCommandPalette();
  // 统一数据源：与 ChatV2 移动侧栏相同的「分组全量 + 未分组分页」策略（替代旧 limit:8 孤立拉取）
  const {
    sessions: rawRecentSessions,
    groups: rawRecentGroups,
    hasMoreUngrouped: hasMoreUngroupedSessions,
    isLoadingMore: isLoadingMoreSessions,
    loadMoreUngrouped: loadMoreUngroupedSessions,
    refresh: refreshSidebarData,
    listFailure,
    pageFailed,
    commitRemoval,
    exportSession,
    findReplacement,
    setSessions: setRecentSessions,
    setGroups: setRecentGroups,
  } = useSidebarSessionData();
  // 侧栏过滤偏好（方案 A 纯前端过滤）：默认隐藏子代理会话，过滤菜单统一切换
  const showSubagentSessions = useSidebarFilterPrefs((state) => state.showSubagentSessions);
  // Super-agent 会话：在置顶区最上面单独渲染（按 id 拉取，分页后也不会丢），并从普通列表按 id 去重
  const superSessionEntry = useSuperSessionEntry();
  const superSessionId = superSessionEntry.enabled ? superSessionEntry.sessionId : null;
  // 普通列表里若带回了该会话（本地重命名等会先更新列表），优先用它；否则用按 id 拉取的摘要
  const superSession: ChatSession | null = superSessionId
    ? (rawRecentSessions.find((session) => session.id === superSessionId) ?? superSessionEntry.session ?? null)
    : null;
  const refreshSuperSessionEntry = superSessionEntry.refresh;
  const recentSessions = useMemo(
    () => sortSessionsByUpdatedAt(
      rawRecentSessions.filter(session =>
        session.id !== superSessionId && isVisibleHistorySession(session, showSubagentSessions)
      )
    ),
    [rawRecentSessions, showSubagentSessions, superSessionId]
  );
  const recentGroups = useMemo(
    () => sortGroups(rawRecentGroups.filter(isSessionGroup)),
    [rawRecentGroups]
  );
  const [collapsedRecentGroupIds, setCollapsedRecentGroupIds] = useState<Set<string>>(() => new Set());
  const [expandedRecentGroupSessionIds, setExpandedRecentGroupSessionIds] = useState<Set<string>>(() => new Set());
  const [conversationSessionsExpanded, setConversationSessionsExpanded] = useState(false);
  const [collapsedSidebarSectionIds, setCollapsedSidebarSectionIds] = useState<Set<SidebarSectionId>>(() => new Set());
  const [draggedRecentGroupId, setDraggedRecentGroupId] = useState<string | null>(null);
  const [dragOverRecentGroupId, setDragOverRecentGroupId] = useState<string | null>(null);
  const [draggedSessionId, setDraggedSessionId] = useState<string | null>(null);
  const [dragOverUngroupedZone, setDragOverUngroupedZone] = useState(false);
  const [openRecentSessionMenuId, setOpenRecentSessionMenuId] = useState<string | null>(null);
  const [confirmingArchiveSessionId, setConfirmingArchiveSessionId] = useState<string | null>(null);
  const [confirmingDeleteSessionId, setConfirmingDeleteSessionId] = useState<string | null>(null);
  const renameRevision = useRef(0);
  const removingSessions = useRef(new Set<string>());
  const [editingRecentSessionId, setEditingRecentSessionId] = useState<string | null>(null);
  const [editingRecentSessionTitle, setEditingRecentSessionTitle] = useState('');
  const [renamingRecentSessionId, setRenamingRecentSessionId] = useState<string | null>(null);
  const [recentRenameError, setRecentRenameError] = useState<string | null>(null);
  const [workbenchModeEnabled, setWorkbenchModeEnabled] = useState(true);
  const [isTogglingWorkbenchMode, setIsTogglingWorkbenchMode] = useState(false);
  const workbenchModePendingRef = useRef(false);
  const draggedRecentGroupIdRef = useRef<string | null>(null);
  const draggedSessionIdRef = useRef<string | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(
    () => sessionManager.getCurrentSessionId() || readLastActiveSessionId()
  );
  const selection = useRef({ activeSessionId, recentSessions, recentGroups });
  React.useLayoutEffect(() => {
    selection.current = { activeSessionId, recentSessions, recentGroups };
    return () => { selection.current.activeSessionId = null; };
  }, [activeSessionId, recentSessions, recentGroups]);
  const streamingSessionIds = useSessionSidebarIndicators((state) => state.streamingSessionIds);
  const blockingSessionIds = useSessionSidebarIndicators((state) => state.blockingSessionIds);
  const unreadSessionIds = useSessionSidebarIndicators((state) => state.unreadSessionIds);
  const viewedSessionId = useSessionSidebarIndicators((state) => state.viewContext.activeSessionId);
  const streamingSessionIdSet = useMemo(() => new Set(streamingSessionIds), [streamingSessionIds]);
  const blockingSessionIdSet = useMemo(() => new Set(blockingSessionIds), [blockingSessionIds]);
  const unreadSessionIdSet = useMemo(() => new Set(unreadSessionIds), [unreadSessionIds]);
  const activeSpaceId = useStudySpaceStore((s) => s.activeSpaceId);
  const profilesBySpaceId = useStudySpaceStore((s) => s.profilesBySpaceId);
  const mountsBySpaceId = useStudySpaceStore((s) => s.mountsBySpaceId);

  useEffect(() => {
    if (recentGroups.length === 0) return;
    const state = useStudySpaceStore.getState();
    if (!state.loading && Object.keys(state.groupsById).length === 0) {
      void state.hydrateFromGroups(recentGroups.map(normalizeStudySpaceGroup));
    }
  }, [recentGroups]);

  const uiLabEnabled = useIsUILabEnabled();
  const navEntries = useSlot<ShellNavItem>('nav');
  const navItems = useMemo(
    () => shellNavigationItems(navEntries, { dev: import.meta.env.DEV, uiLabEnabled }, 'desktop'),
    [navEntries, uiLabEnabled],
  );
  const primaryItems = useMemo(
    () => navItems.filter((item) => {
      if (navigationScope === 'chat') {
        return item.desktop?.chatScope;
      }
      return item.desktop?.placement === 'primary';
    }),
    [navItems, navigationScope]
  );
  const settingsNavItem = navItems.find(item => item.desktop?.placement === 'settings');
  const SettingsNavIcon = settingsNavItem?.icon;
  const shouldShowMacDesktopNewSessionShortcut = useMemo(
    () => isMacOS() && !isMobilePlatform() && isFinePointerDesktopSurface(),
    []
  );
  const newSessionShortcut = useCommandShortcut('chat.new-session');
  const newSessionShortcutLabel = formatShortcut(newSessionShortcut ?? '') || undefined;
  const shouldShowUpdateBadge = Boolean(
    !sidebarCollapsed && updater && !updater.checking && updater.available && updater.info
  );
  // progress 只在下载中才有意义，且并非所有调用方都会传（测试夹具、部分嵌入场景）。
  // 缺失或非法时必须整体回退到纯文案，绝不能让 NaN% 泄进 aria-label 或徽标。
  const updateProgressPercent = Number.isFinite(updater?.progress)
    ? Math.round(updater.progress)
    : null;
  // 包装 onViewChange，添加点击追踪
  const handleViewChange = useCallback((view: CurrentView) => {
    if (view !== currentView) {
      pageLifecycleTracker.log(
        'sidebar',
        'ModernSidebar',
        'sidebar_click',
        `${currentView} -> ${view}`
      );
    }
    onViewChange(view);
  }, [currentView, onViewChange]);

  useEffect(() => {
    let cancelled = false;
    void readWorkbenchModeEnabled().then((enabled) => {
      if (!cancelled) setWorkbenchModeEnabled(enabled);
    });
    const onModeChanged = (event: Event) => {
      const enabled = (event as CustomEvent<{ enabled?: boolean }>).detail?.enabled;
      if (typeof enabled === 'boolean') setWorkbenchModeEnabled(enabled);
    };
    window.addEventListener('workbench:mode-changed', onModeChanged);
    return () => {
      cancelled = true;
      window.removeEventListener('workbench:mode-changed', onModeChanged);
    };
  }, []);

  const handleWorkbenchModeAction = useCallback(async () => {
    if (workbenchModePendingRef.current) return;
    const previousEnabled = workbenchModeEnabled;
    const nextEnabled = !previousEnabled;
    workbenchModePendingRef.current = true;
    setIsTogglingWorkbenchMode(true);
    try {
      const saved = await persistWorkbenchModeEnabled(nextEnabled);
      if (saved) {
        setWorkbenchModeEnabled(nextEnabled);
      } else {
        setWorkbenchModeEnabled(previousEnabled);
      }
    } catch (error) {
      setWorkbenchModeEnabled(previousEnabled);
      showGlobalNotification('error', getErrorMessage(error));
    } finally {
      workbenchModePendingRef.current = false;
      setIsTogglingWorkbenchMode(false);
    }
  }, [workbenchModeEnabled]);

  useEffect(() => {
    if (currentView === 'chat-v2') {
      // Startup restore and draft creation can finish after the sidebar mounts,
      // without dispatching a navigation event.
      setActiveSessionId(viewedSessionId ?? sessionManager.getCurrentSessionId());
    }
  }, [currentView, viewedSessionId]);

  const syncActiveSession = useCallback((event?: Event) => {
    const detail = (event as CustomEvent<{ sessionId?: string }> | undefined)?.detail;
    setActiveSessionId(detail?.sessionId ?? sessionManager.getCurrentSessionId());
  }, []);

  // 数据刷新由 useSidebarSessionData 内部订阅 sessions/groups 更新事件完成，
  // 这里只需要同步高亮的当前会话。
  // 会话列表变化（重命名、删除重建、开关）时同步刷新按 id 拉取的 Super-agent 会话摘要
  const handleSessionsUpdated = useCallback(() => {
    // A list invalidation is not a navigation. The manager can still point
    // to the previous session while the page verifies the latest click.
    refreshSuperSessionEntry?.();
  }, [refreshSuperSessionEntry]);

  useEventRegistry([
    {
      target: 'window',
      type: 'navigate-to-session',
      listener: syncActiveSession as EventListener,
    },
    {
      target: 'window',
      type: 'chat-v2:sessions-updated',
      listener: handleSessionsUpdated as EventListener,
    },
  ], [handleSessionsUpdated, syncActiveSession]);

  useEffect(() => {
    if (draggedRecentGroupId === null) {
      return undefined;
    }

    const previousBodyCursor = document.body.style.cursor;
    const previousRootCursor = document.documentElement.style.cursor;
    document.body.style.cursor = 'grabbing';
    document.documentElement.style.cursor = 'grabbing';

    return () => {
      document.body.style.cursor = previousBodyCursor;
      document.documentElement.style.cursor = previousRootCursor;
    };
  }, [draggedRecentGroupId]);

  const handleRecentSessionOpen = useCallback((sessionId: string) => {
    setConfirmingDeleteSessionId(null);
    markSessionSidebarIndicatorSeen(sessionId);
    setActiveSessionId(sessionId);
    const targetSession = selection.current.recentSessions.find((item) => item.id === sessionId);
    if (targetSession) {
      const nextSpaceId = targetSession.groupId && selection.current.recentGroups.some((group) => group.id === targetSession.groupId)
        ? targetSession.groupId
        : INBOX_SPACE_ID;
      if (useStudySpaceStore.getState().activeSpaceId !== nextSpaceId) {
        useStudySpaceStore.getState().setActiveSpace(nextSpaceId);
      }
    }
    if (currentView !== 'chat-v2') {
      handleViewChange('chat-v2');
    }
    requestChatSessionNavigation(sessionId);
  }, [currentView, handleViewChange]);

  const handleRecentSessionPinToggle = useCallback(async (session: ChatSession) => {
    const effectivePinned = isSuperAgentSession(session) || !isSessionPinned(session);

    try {
      const updated = await invoke<ChatSession | undefined>('chat_v2_update_session_settings', {
        sessionId: session.id,
        settings: { metadataPatch: { pinned: effectivePinned ? true : null } },
      });

      setRecentSessions((previous) =>
        sortSessionsByUpdatedAt(
          previous.map((item) =>
            item.id === session.id
              ? {
                  ...item,
                  metadata: updated ? updated.metadata : buildPinnedSessionMetadata(item.metadata, effectivePinned),
                }
              : item
          )
        )
      );
      window.dispatchEvent(new CustomEvent('chat-v2:sessions-updated'));
    } catch (error) {
      console.warn('[ModernSidebar] Failed to toggle recent session pin:', error);
      showGlobalNotification('error', getErrorMessage(error));
    }
  }, [setRecentSessions]);

  const resetDeleteConfirmation = useCallback(() => {
    setConfirmingDeleteSessionId(null);
  }, []);

  // 删除是危险操作：菜单点击后进入行内二次确认，保持可见直到用户取消、确认、按 Esc、点击空白处或切换条目
  const beginDeleteConfirmation = useCallback((sessionId: string) => {
    setOpenRecentSessionMenuId(null);
    setConfirmingArchiveSessionId(null);
    setConfirmingDeleteSessionId(sessionId);
  }, []);

  useEventRegistry(
    confirmingDeleteSessionId
      ? [
          {
            target: 'document',
            type: 'keydown',
            listener: (event: Event) => {
              const keyEvent = event as KeyboardEvent;
              if (keyEvent.isComposing || keyEvent.keyCode === 229) return;
              if (keyEvent.key === 'Escape') {
                keyEvent.preventDefault();
                setConfirmingDeleteSessionId(null);
              }
            },
          },
          {
            target: 'document',
            type: 'pointerdown',
            listener: (event: Event) => {
              const target = event.target as HTMLElement | null;
              if (target?.closest('[data-session-delete-confirm]')) return;
              setConfirmingDeleteSessionId(null);
            },
          },
        ]
      : [],
    [confirmingDeleteSessionId],
  );

  const startRecentSessionRename = useCallback((session: ChatSession) => {
    renameRevision.current += 1;
    setRenamingRecentSessionId(null);
    setOpenRecentSessionMenuId(null);
    setConfirmingArchiveSessionId(null);
    resetDeleteConfirmation();
    setRecentRenameError(null);
    setEditingRecentSessionId(session.id);
    setEditingRecentSessionTitle(getSessionTitleText(session.title, ''));
  }, [resetDeleteConfirmation]);

  const cancelRecentSessionRename = useCallback(() => {
    renameRevision.current += 1;
    setRenamingRecentSessionId(null);
    setRecentRenameError(null);
    setEditingRecentSessionId(null);
    setEditingRecentSessionTitle('');
  }, []);

  const saveRecentSessionRename = useCallback(async (sessionId: string) => {
    const trimmedTitle = editingRecentSessionTitle.trim();
    if (!trimmedTitle) {
      setRecentRenameError(t('chatV2:page.renameEmptyError'));
      return;
    }

    const currentSession = recentSessions.find((session) => session.id === sessionId);
    const currentTitle = getSessionTitleText(currentSession?.title, '');
    if (currentTitle === trimmedTitle) {
      cancelRecentSessionRename();
      return;
    }

    const revision = ++renameRevision.current;
    try {
      setRecentRenameError(null);
      setRenamingRecentSessionId(sessionId);
      await invoke('chat_v2_update_session_settings', {
        sessionId,
        settings: { title: trimmedTitle },
      });

      setRecentSessions((previous) =>
        sortSessionsByUpdatedAt(
          previous.map((item) => {
            if (item.id !== sessionId) return item;
            // The reply can predate a move or pin on this row.
            return { ...item, title: trimmedTitle, titleLocked: true };
          })
        )
      );

      sessionManager.get(sessionId)?.setState({ title: trimmedTitle });
      if (revision === renameRevision.current) cancelRecentSessionRename();
      window.dispatchEvent(new CustomEvent('chat-v2:sessions-updated'));
    } catch (error) {
      console.warn('[ModernSidebar] Failed to rename recent session:', error);
      if (revision === renameRevision.current) setRecentRenameError(t('chatV2:page.renameFailed'));
    } finally {
      if (revision === renameRevision.current) setRenamingRecentSessionId(null);
    }
  }, [cancelRecentSessionRename, editingRecentSessionTitle, recentSessions, setRecentSessions, t]);

  const replaceRemovedSelection = useCallback((sessionId: string, replacementId?: string | null) => {
    if (selection.current.activeSessionId !== sessionId) return;
    const groupId = useStudySpaceStore.getState().activeSpaceId;
    const target = replacementId && replacementId !== sessionId
      ? replacementId
      : findReplacement(groupId, removingSessions.current, superSessionId);
    if (target) {
      handleRecentSessionOpen(target);
    } else {
      setActiveSessionId(null);
      const otherRemovals = [...removingSessions.current].filter(id => id !== sessionId);
      requestChatGroupAction({
        action: 'create-session', groupId, replacingSessionId: sessionId,
        ...(otherRemovals.length && { pendingRemovalIds: otherRemovals }),
      });
    }

    // Focus follows the selection only if the departing thread still owns it.
    const focused = document.activeElement?.closest<HTMLElement>('[data-sidebar-session-id]');
    if (focused?.dataset.sidebarSessionId === sessionId) {
      const sidebar = focused.closest('[data-workbench-sidebar]');
      const next = Array.from(sidebar?.querySelectorAll<HTMLElement>('[data-sidebar-session-id]') ?? [])
        .find(row => row.dataset.sidebarSessionId === target)
        ?.querySelector<HTMLElement>('[data-workbench-sidebar-row="thread"]');
      (next ?? sidebar?.querySelector<HTMLElement>('[data-sidebar-new-session]'))?.focus();
    }
  }, [findReplacement, handleRecentSessionOpen, superSessionId]);

  const handleRecentSessionArchive = useCallback(async (sessionId: string) => {
    if (removingSessions.current.has(sessionId)) return;
    removingSessions.current.add(sessionId);
    try {
      await invoke('chat_v2_archive_session', { sessionId });
      // Move focus in the same turn as list removal, even without exit animations.
      commitRemoval(sessionId, 'archive');
      replaceRemovedSelection(sessionId);
      window.dispatchEvent(new CustomEvent('modern-sidebar:session-action', {
        detail: { action: 'session-archived', sessionId },
      }));
      window.dispatchEvent(new CustomEvent('chat-v2:sessions-updated'));
      showArchiveSessionToast(t, 'chatV2');
    } catch (error) {
      console.warn('[ModernSidebar] Failed to archive recent session:', error);
      showGlobalNotification('error', getErrorMessage(error));
      void refreshSidebarData();
    } finally {
      setConfirmingArchiveSessionId((current) => (current === sessionId ? null : current));
      removingSessions.current.delete(sessionId);
    }
  }, [commitRemoval, refreshSidebarData, replaceRemovedSelection, t]);

  // 永久删除（区别于归档；行内二次确认后才会走到这里）
  const handleRecentSessionDelete = useCallback(async (sessionId: string) => {
    resetDeleteConfirmation();
    if (removingSessions.current.has(sessionId)) return;
    removingSessions.current.add(sessionId);
    const isDeletingSuperSession = sessionId === superSessionId;
    try {
      await invoke('chat_v2_delete_session', { sessionId });
      commitRemoval(sessionId, 'delete');

      // 删除 Super-agent 会话：后端已停止其后台任务并新建空的 Super-agent 会话
      // （super_session_changed 广播新 id）；这里主动拉一次状态，正停在旧会话时切到新会话。
      const replacementSuperSessionId = isDeletingSuperSession
        ? (await useSuperAgentEnabledStore.getState().refresh())?.sessionId ?? null
        : null;

      replaceRemovedSelection(sessionId, replacementSuperSessionId);

      // 通知 ChatV2Page 同步其本地 sessions 状态（Browser/移动列表即时移除）
      window.dispatchEvent(new CustomEvent('modern-sidebar:session-action', {
        detail: { action: 'session-deleted', sessionId },
      }));
      window.dispatchEvent(new CustomEvent('chat-v2:sessions-updated'));
    } catch (error) {
      console.warn('[ModernSidebar] Failed to delete recent session:', error);
      showGlobalNotification('error', getErrorMessage(error));
      void refreshSidebarData();
    } finally {
      removingSessions.current.delete(sessionId);
    }
  }, [commitRemoval, refreshSidebarData, replaceRemovedSelection, resetDeleteConfirmation, superSessionId]);

  // 拖拽会话到分组行 / 「对话」区（未分组）
  const moveRecentSessionToGroup = useCallback(async (sessionId: string, groupId: string | null) => {
    const session = recentSessions.find((item) => item.id === sessionId);
    if (!session || ((session.groupId ?? null) === groupId && !hasPendingSidebarMove(sessionId))) return;

    try {
      await moveSidebarSession(sessionId, groupId);
      setRecentSessions((previous) =>
        previous.map((item) =>
          item.id === sessionId ? { ...item, groupId: groupId ?? undefined } : item
        )
      );
      sessionManager.get(sessionId)?.setState({ groupId });
      // 通知 ChatV2Page 走 applySessionGroupUpdate（含分组 snapshot 元数据同步）
      window.dispatchEvent(new CustomEvent('modern-sidebar:session-action', {
        detail: { action: 'session-moved', sessionId, groupId },
      }));
      window.dispatchEvent(new CustomEvent('chat-v2:sessions-updated'));
    } catch (error) {
      console.warn('[ModernSidebar] Failed to move session to group:', error);
      showGlobalNotification('error', getErrorMessage(error));
      void refreshSidebarData();
    }
  }, [recentSessions, refreshSidebarData, setRecentSessions]);

  const toggleRecentGroup = useCallback((groupId: string) => {
    setCollapsedRecentGroupIds((previous) => {
      const next = new Set(previous);
      if (next.has(groupId)) {
        next.delete(groupId);
      } else {
        next.add(groupId);
      }
      return next;
    });
  }, []);

  const handleTopicGroupClick = useCallback((sessionGroup: SessionGroup) => {
    const store = useStudySpaceStore.getState();
    const isCurrentlyExpanded = !collapsedRecentGroupIds.has(sessionGroup.id);

    if (store.activeSpaceId === sessionGroup.id && isCurrentlyExpanded) {
      store.setActiveSpace(INBOX_SPACE_ID, { applyWorkbenchPreset: true });
      toggleRecentGroup(sessionGroup.id);
      return;
    }

    if (
      !store.loading
      && !store.groupsById?.[sessionGroup.id]
      && sessionGroup.persistStatus !== 'archived'
      && sessionGroup.persistStatus !== 'deleted'
    ) {
      store.upsertGroupInState?.(normalizeStudySpaceGroup(sessionGroup));
    }

    store.setActiveSpace(sessionGroup.id, { applyWorkbenchPreset: true });
    toggleRecentGroup(sessionGroup.id);
  }, [collapsedRecentGroupIds, toggleRecentGroup]);

  const handleEditRecentGroup = useCallback((group: SessionGroup) => {
    if (currentView !== 'chat-v2') {
      handleViewChange('chat-v2');
    }
    requestChatGroupAction({ action: 'edit-group', group });
  }, [currentView, handleViewChange]);

  const toggleRecentGroupSessions = useCallback((groupId: string) => {
    setExpandedRecentGroupSessionIds((previous) => {
      const next = new Set(previous);
      if (next.has(groupId)) {
        next.delete(groupId);
      } else {
        next.add(groupId);
      }
      return next;
    });
  }, []);

  const toggleSidebarSection = useCallback((sectionId: SidebarSectionId) => {
    setCollapsedSidebarSectionIds((previous) => {
      const next = new Set(previous);
      if (next.has(sectionId)) {
        next.delete(sectionId);
      } else {
        next.add(sectionId);
      }
      return next;
    });
  }, []);

  const handleCreateRecentGroup = useCallback(() => {
    if (currentView !== 'chat-v2') {
      handleViewChange('chat-v2');
    }
    requestChatGroupAction({ action: 'create-group' });
  }, [currentView, handleViewChange]);

  const handleRecentGroupPinToggle = useCallback(async (group: SessionGroup, pinned: boolean) => {
    const nextSortOrder = pinned
      ? getNextPinnedGroupSortOrder(recentGroups, group.id)
      : getNextUnpinnedGroupSortOrder(recentGroups, group.id);

    try {
      const updatedGroup = await invoke<SessionGroup | null>('chat_v2_update_group', {
        groupId: group.id,
        request: { sortOrder: nextSortOrder },
      });

      setRecentGroups((previous) =>
        sortGroups(
          previous.map((item) => {
            if (item.id !== group.id) return item;
            return isSessionGroup(updatedGroup)
              ? updatedGroup
              : { ...item, sortOrder: nextSortOrder };
          })
        )
      );
      window.dispatchEvent(new CustomEvent('chat-v2:groups-updated'));
    } catch (error) {
      console.warn('[ModernSidebar] Failed to toggle recent group pin:', error);
      showGlobalNotification('error', getErrorMessage(error));
      void refreshSidebarData();
    }
  }, [refreshSidebarData, recentGroups]);

  const clearRecentGroupDragState = useCallback(() => {
    draggedRecentGroupIdRef.current = null;
    draggedSessionIdRef.current = null;
    setDraggedRecentGroupId(null);
    setDraggedSessionId(null);
    setDragOverRecentGroupId(null);
    setDragOverUngroupedZone(false);
  }, []);

  const handleRecentGroupDragStart = useCallback((event: React.DragEvent<HTMLButtonElement>, groupId: string) => {
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('application/x-modern-sidebar-group-id', groupId);
      event.dataTransfer.setData('text/plain', groupId);
    }
    draggedRecentGroupIdRef.current = groupId;
    setDraggedRecentGroupId(groupId);
    setDragOverRecentGroupId(groupId);
  }, []);

  const handleRecentSessionDragStart = useCallback((event: React.DragEvent<HTMLButtonElement>, sessionId: string) => {
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('application/x-modern-sidebar-session-id', sessionId);
      event.dataTransfer.setData('text/plain', sessionId);
    }
    draggedSessionIdRef.current = sessionId;
    setDraggedSessionId(sessionId);
  }, []);

  // 分组行同时承接两种拖拽：分组重排 + 会话移入分组
  const handleRecentGroupDragOver = useCallback((event: React.DragEvent<HTMLButtonElement>, groupId: string) => {
    const draggingGroupId = draggedRecentGroupIdRef.current;
    const draggingSessionId = draggedSessionIdRef.current;
    if (draggingSessionId !== null) {
      event.preventDefault();
      event.stopPropagation();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'move';
      }
      setDragOverRecentGroupId((current) => (current === groupId ? current : groupId));
      return;
    }

    if (draggingGroupId === null || draggingGroupId === groupId) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
    setDragOverRecentGroupId((current) => (current === groupId ? current : groupId));
  }, []);

  const handleRecentGroupDrop = useCallback(async (event: React.DragEvent<HTMLButtonElement>, targetGroupId: string) => {
    event.preventDefault();
    event.stopPropagation();

    const draggingSessionId =
      draggedSessionIdRef.current
      ?? event.dataTransfer?.getData('application/x-modern-sidebar-session-id')
      ?? null;
    if (draggingSessionId) {
      clearRecentGroupDragState();
      await moveRecentSessionToGroup(draggingSessionId, targetGroupId);
      return;
    }

    const draggingGroupId =
      draggedRecentGroupIdRef.current
      ?? event.dataTransfer?.getData('application/x-modern-sidebar-group-id')
      ?? event.dataTransfer?.getData('text/plain')
      ?? null;
    if (draggingGroupId === null || draggingGroupId === targetGroupId) {
      clearRecentGroupDragState();
      return;
    }

    let reorderedIds: string[] = [];

    setRecentGroups((previous) => {
      const next = reorderSidebarSessionGroups(previous, draggingGroupId, targetGroupId);
      reorderedIds = next.map((group) => group.id);
      return next;
    });

    clearRecentGroupDragState();

    if (reorderedIds.length === 0) {
      return;
    }

    try {
      await invoke('chat_v2_reorder_groups', { groupIds: reorderedIds });
      window.dispatchEvent(new CustomEvent('chat-v2:groups-updated'));
    } catch (error) {
      console.warn('[ModernSidebar] Failed to reorder recent groups:', error);
      showGlobalNotification('error', getErrorMessage(error));
      void refreshSidebarData();
    }
  }, [clearRecentGroupDragState, moveRecentSessionToGroup, refreshSidebarData, setRecentGroups]);

  // 「对话」区作为未分组落点：把分组内会话拖回未分组
  const handleUngroupedZoneDragOver = useCallback((event: React.DragEvent<HTMLElement>) => {
    if (draggedSessionIdRef.current === null) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
    setDragOverUngroupedZone(true);
  }, []);

  const handleUngroupedZoneDragLeave = useCallback((event: React.DragEvent<HTMLElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDragOverUngroupedZone(false);
  }, []);

  const handleUngroupedZoneDrop = useCallback(async (event: React.DragEvent<HTMLElement>) => {
    const draggingSessionId =
      draggedSessionIdRef.current
      ?? event.dataTransfer?.getData('application/x-modern-sidebar-session-id')
      ?? null;
    if (!draggingSessionId) return;
    event.preventDefault();
    clearRecentGroupDragState();
    await moveRecentSessionToGroup(draggingSessionId, null);
  }, [clearRecentGroupDragState, moveRecentSessionToGroup]);

  const renderNavRow = useCallback((item: ShellNavItem & Pick<SlotEntry<ShellNavItem>, 'owner' | 'origin'>) => {
    const view = item.viewId as CurrentView;
    const resolvedLabelKey = item.owner && !item.labelKey.includes(':') && typeof i18n?.exists === 'function'
      ? (i18n.exists(`${item.owner}:${item.labelKey}`)
          ? `${item.owner}:${item.labelKey}`
          : (i18n.exists(`${item.owner}:title`) ? `${item.owner}:title` : item.labelKey))
      : item.labelKey;
    const label = item.desktop?.omitFallback || item.fallback === undefined ? t(resolvedLabelKey) : t(resolvedLabelKey, item.fallback);
    const Icon = item.icon;
    const isNewSessionAction = item.desktop?.action === 'new-session';
    const isActive = !isNewSessionAction && isNavEntryActive(view, currentView);
    const handleClick = () => {
      if (isNewSessionAction) {
        if (currentView !== view) {
          handleViewChange(view);
        }

        window.dispatchEvent(new CustomEvent(COMMAND_EVENTS.CHAT_NEW_SESSION));
        return;
      }

      // 闪卡中心入口：已在组内时保持当前分区，否则回到最近访问的分区
      handleViewChange(resolveNavEntryClick(view, currentView));
    };

    return (
      <SidebarRow
        key={`${item.owner}/${item.id}`}
        rowType="nav"
        onClick={handleClick}
        aria-label={label}
        aria-current={isActive ? 'page' : undefined}
        isActive={isActive}
        className={isNewSessionAction ? 'group/new-session-action' : undefined}
        data-tour-id={`nav-${view}`}
        data-sidebar-new-session={isNewSessionAction || undefined}
        leftSlot={renderNavigationIcon(item.origin, item.owner, item.id, Icon, { className: 'size-[18px]', strokeWidth: 2 })}
        rightSlot={isNewSessionAction && shouldShowMacDesktopNewSessionShortcut && newSessionShortcutLabel ? (
          <NewSessionShortcutHint shortcut={newSessionShortcutLabel} />
        ) : undefined}
      >
        <SidebarRowLabel>{label}</SidebarRowLabel>
      </SidebarRow>
    );
  }, [currentView, handleViewChange, newSessionShortcutLabel, shouldShowMacDesktopNewSessionShortcut, t]);

  const [nowMinute, setNowMinute] = useState(() => Math.floor(Date.now() / 60_000));

  useEffect(() => {
    if (sidebarCollapsed) return;
    const updateNowMinute = () => setNowMinute(Math.floor(Date.now() / 60_000));
    const delay = 60_000 - (Date.now() % 60_000);
    let interval: ReturnType<typeof setInterval> | null = null;
    const timeout = setTimeout(() => {
      updateNowMinute();
      interval = setInterval(updateNowMinute, 60_000);
    }, delay);
    return () => {
      clearTimeout(timeout);
      if (interval) clearInterval(interval);
    };
  }, [sidebarCollapsed]);

  const sessionRowActions = useStableSessionRowActions({
    open: handleRecentSessionOpen,
    setMenuOpen: (sessionId, open) => {
      setOpenRecentSessionMenuId((current) => open ? sessionId : current === sessionId ? null : current);
    },
    startRename: (sessionId) => {
      const session = recentSessions.find((item) => item.id === sessionId)
        ?? (superSession?.id === sessionId ? superSession : undefined);
      if (session) startRecentSessionRename(session);
    },
    changeRenameTitle: (title) => {
      setEditingRecentSessionTitle(title);
      setRecentRenameError(null);
    },
    saveRename: saveRecentSessionRename,
    cancelRename: cancelRecentSessionRename,
    togglePin: (sessionId) => {
      const session = recentSessions.find((item) => item.id === sessionId);
      if (session) void handleRecentSessionPinToggle(session);
    },
    archive: handleRecentSessionArchive,
    exportSession,
    setArchiveConfirmation: setConfirmingArchiveSessionId,
    clearArchiveConfirmation: (sessionId) => {
      setConfirmingArchiveSessionId((current) => current === sessionId ? null : current);
    },
    beginDeleteConfirmation,
    resetDeleteConfirmation,
    delete: handleRecentSessionDelete,
    dragStart: handleRecentSessionDragStart,
    dragEnd: clearRecentGroupDragState,
  });

  const canOpenSessionInNewWindow = React.useSyncExternalStore(
    subscribeWorkbenchHost, isWorkbenchHostEnabled, isWorkbenchHostEnabled,
  );
  const renderRecentSessionRow = useCallback((session: ChatSession, collapsed = false, variant?: 'super') => (
    <SessionRow
      key={session.id}
      sessionId={session.id}
      title={getSessionTitleText(session.title, '')}
      updatedAt={session.updatedAt ?? session.createdAt}
      pinned={variant === 'super' || isSessionPinned(session)}
      variant={variant}
      collapsed={collapsed}
      isActive={currentView === 'chat-v2' && activeSessionId === session.id}
      isSessionStreaming={streamingSessionIdSet.has(session.id)}
      hasBlockingInteraction={blockingSessionIdSet.has(session.id)}
      hasUnreadAssistantReply={unreadSessionIdSet.has(session.id)}
      isConfirmingArchive={confirmingArchiveSessionId === session.id}
      isConfirmingDelete={confirmingDeleteSessionId === session.id}
      isMenuOpen={openRecentSessionMenuId === session.id}
      isDragged={draggedSessionId === session.id}
      isEditing={editingRecentSessionId === session.id}
      isRenaming={renamingRecentSessionId === session.id}
      editingTitle={editingRecentSessionId === session.id ? editingRecentSessionTitle : ''}
      renameError={editingRecentSessionId === session.id ? recentRenameError : null}
      canOpenInNewWindow={canOpenSessionInNewWindow}
      nowMinute={nowMinute}
      actions={sessionRowActions}
    />
  ), [activeSessionId, blockingSessionIdSet, canOpenSessionInNewWindow, confirmingArchiveSessionId, confirmingDeleteSessionId, currentView, draggedSessionId, editingRecentSessionId, editingRecentSessionTitle, nowMinute, openRecentSessionMenuId, recentRenameError, renamingRecentSessionId, sessionRowActions, streamingSessionIdSet, unreadSessionIdSet]);

  const pinnedRecentSessions = useMemo(
    () => sortSessionsByUpdatedAt(recentSessions.filter((session) => isSessionPinned(session))),
    [recentSessions]
  );

  const {
    pinnedRecentGroups,
    topicSessionGroups,
    conversationSessions,
  } = useMemo<{ pinnedRecentGroups: RecentSessionGroup[]; topicSessionGroups: RecentSessionGroup[]; conversationSessions: ChatSession[] }>(() => {
    const sessionsByGroup = new Map<string, ChatSession[]>();
    const groupLookup = new Map(recentGroups.map((group) => [group.id, group]));
    const looseSessions: ChatSession[] = [];

    recentSessions.forEach((session) => {
      if (isSessionPinned(session)) {
        return;
      }

      if (session.groupId && groupLookup.has(session.groupId)) {
        const groupSessions = sessionsByGroup.get(session.groupId) ?? [];
        groupSessions.push(session);
        sessionsByGroup.set(session.groupId, groupSessions);
        return;
      }
      looseSessions.push(session);
    });

    const toRecentGroupSection = (group: SessionGroup): RecentSessionGroup => ({
      id: group.id,
      label: displayQuickLearningLabel(group.name),
      icon: group.icon,
      color: group.color,
      sessions: sortSessionsByUpdatedAt(sessionsByGroup.get(group.id) ?? []),
    });

    const pinnedGroups = recentGroups
      .filter(isSessionGroupPinned)
      .map(toRecentGroupSection);

    const topicGroups: RecentSessionGroup[] = recentGroups
      .filter((group) => !isSessionGroupPinned(group))
      .map(toRecentGroupSection);

    return {
      pinnedRecentGroups: pinnedGroups,
      topicSessionGroups: topicGroups,
      conversationSessions: sortSessionsByUpdatedAt(looseSessions),
    };
  }, [recentGroups, recentSessions]);

  const areAllTopicGroupsExpanded = useMemo(
    () => topicSessionGroups.length > 0 && topicSessionGroups.every((group) => !collapsedRecentGroupIds.has(group.id)),
    [collapsedRecentGroupIds, topicSessionGroups]
  );

  const handleToggleAllTopicGroups = useCallback(() => {
    if (topicSessionGroups.length === 0) {
      return;
    }

    setCollapsedRecentGroupIds(
      areAllTopicGroupsExpanded
        ? new Set(topicSessionGroups.map((group) => group.id))
        : new Set()
    );
  }, [areAllTopicGroupsExpanded, topicSessionGroups]);

  const renderRecentGroupIcon = useCallback((group: RecentSessionGroup) => {
    const iconColorClass = group.color ? '' : '!text-[color:var(--shell-navigation-foreground)]';
    const iconStyle = group.color ? { color: group.color } : undefined;
    const rawIcon = group.icon?.trim();

    if (!rawIcon) {
      return <Folder className={`size-[16px] ${iconColorClass}`} strokeWidth={2} style={iconStyle} />;
    }

    const PresetIcon = RECENT_GROUP_PRESET_ICONS[rawIcon] ?? RECENT_GROUP_PRESET_ICONS[rawIcon.toLowerCase()];
    if (PresetIcon) {
      const IconComponent = PresetIcon;
      return <IconComponent className={`size-[16px] ${iconColorClass}`} strokeWidth={2} style={iconStyle} />;
    }

    // 任意未知英文 token（纯 ASCII 词）一律回退标准单色 Folder 图标，避免裸渲染成文字叠在空间名上
    if (/^[A-Za-z0-9_-]+$/.test(rawIcon)) {
      return <Folder className={`size-[16px] ${iconColorClass}`} strokeWidth={2} style={iconStyle} />;
    }

    return (
      <span aria-hidden="true" className={`text-sm leading-none ${iconColorClass}`} style={iconStyle}>
        {rawIcon}
      </span>
    );
  }, []);

  const renderRecentGroup = useCallback((group: RecentSessionGroup) => {
    const isExpanded = !collapsedRecentGroupIds.has(group.id);
    const isSpaceActive = activeSpaceId === group.id;
    const sessionGroup = recentGroups.find(g => g.id === group.id);
    if (!sessionGroup) {
      return null;
    }
    const isPinnedGroup = isSessionGroupPinned(sessionGroup);
    const spaceForGroup = projectStudySpace(
      normalizeStudySpaceGroup(sessionGroup),
      profilesBySpaceId[group.id],
      mountsBySpaceId[group.id],
    );
    const countdown = formatSpaceCountdown(spaceForGroup.examDate, { t });
    const isSessionListExpanded = expandedRecentGroupSessionIds.has(group.id);
    const hasSessionOverflow = group.sessions.length > SIDEBAR_SESSION_PREVIEW_LIMIT;
    const visibleSessions = hasSessionOverflow && !isSessionListExpanded
      ? group.sessions.slice(0, SIDEBAR_SESSION_PREVIEW_LIMIT)
      : group.sessions;
    const sessionOverflowLabel = isSessionListExpanded
      ? t('sidebar:actions.collapse_group_sessions')
      : t('sidebar:actions.expand_group_sessions');

    const sessionList = (
      <div className="t-acc-panel">
        <div
          aria-hidden={!isExpanded}
          className={cn(
            'space-y-0.5 overflow-hidden',
            't-acc-panel-inner',
            !isExpanded && 'pointer-events-none'
          )}
          role="list"
        >
          {group.sessions.length > 0 ? (
            <>
              <AnimatePresence initial={false}>
                {visibleSessions.map((session) => renderRecentSessionRow(session, !isExpanded))}
              </AnimatePresence>
              {hasSessionOverflow ? (
                <SidebarSessionOverflowToggle
                  label={sessionOverflowLabel}
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    toggleRecentGroupSessions(group.id);
                  }}
/>
              ) : null}
            </>
          ) : (
            <div className="py-1.5 pl-7 pr-2 text-xs text-[color:var(--shell-navigation-muted)] opacity-70">
              {t('sidebar:sections.emptyGroup')}
            </div>
          )}
        </div>
      </div>
    );

    return (
      <section key={group.id} className="t-acc space-y-0.5" data-open={String(isExpanded)}>
        <SessionGroupActions
          group={sessionGroup}
          labels={{
            groupActions: t('chatV2:page.groupActions', 'Group Actions'),
            newSession: t('chatV2:page.newSession', 'New Session'),
            newSessionInGroup: t('chatV2:page.newSessionInGroup', {
              groupName: displayQuickLearningLabel(sessionGroup.name),
            }),
            pinGroup: t('chatV2:page.pinGroup'),
            unpinGroup: t('chatV2:page.unpinGroup'),
            renameGroup: t('chatV2:page.renameGroup', 'Rename Group'),
            editGroup: t('chatV2:page.editGroup', 'Edit Group'),
            archiveGroup: t('chatV2:page.archiveGroup', 'Archive Group'),
          }}
          isPinned={isPinnedGroup}
          onCreateSession={(groupId) => {
            if (currentView !== 'chat-v2') {
              handleViewChange('chat-v2');
            }
            requestChatGroupAction({ action: 'create-session', groupId });
          }}
          onTogglePinGroup={(g, pinned) => {
            void handleRecentGroupPinToggle(g, pinned);
          }}
          onRenameGroup={(g) => {
            if (currentView !== 'chat-v2') {
              handleViewChange('chat-v2');
            }
            requestChatGroupAction({ action: 'rename-group', group: g });
          }}
          onEditGroup={handleEditRecentGroup}
          onArchiveGroup={(g) => {
            if (currentView !== 'chat-v2') {
              handleViewChange('chat-v2');
            }
            requestChatGroupAction({ action: 'archive-group', group: g });
          }}
        >
          {({ quickAction, onContextMenu, menuOpen }) => (
            <div
              className="group/sidebar-section relative"
              data-menu-open={menuOpen ? 'true' : 'false'}
            >
              <SidebarRow
                rowType="nav"
                onClick={() => handleTopicGroupClick(sessionGroup)}
                onContextMenu={onContextMenu}
                onDragEnd={clearRecentGroupDragState}
                onDragOver={(event) => handleRecentGroupDragOver(event, group.id)}
                onDragStart={(event) => handleRecentGroupDragStart(event, group.id)}
                onDrop={(event) => void handleRecentGroupDrop(event, group.id)}
                aria-label={group.label}
                aria-expanded={isExpanded}
                aria-current={isSpaceActive ? 'true' : undefined}
                data-study-space-active={isSpaceActive ? 'true' : undefined}
                aria-grabbed={draggedRecentGroupId === group.id}
                draggable={!isPinnedGroup}
                isActive={false}
                className={cn(
                  // 分组 icon 与「课题」分区标题共用 x=12px 左侧基准线；操作菜单作为同级兄弟挂载，右侧在展开操作时让出空间
                  't-acc-head !pl-1 !pr-2 select-none group-hover/sidebar-section:!pr-14 group-focus-within/sidebar-section:!pr-14 group-data-[menu-open=true]/sidebar-section:!pr-14 [@media(pointer:coarse)]:!pr-[5.5rem]',
                  draggedRecentGroupId === group.id && 'cursor-grabbing opacity-60',
                  dragOverRecentGroupId === group.id && draggedRecentGroupId !== group.id && 'bg-[color:var(--sidebar-quiet-hover)] ring-1 ring-black/8 dark:ring-white/10'
                )}
                leftSlot={renderRecentGroupIcon(group)}
                rightSlot={countdown ? (
                  <span
                    data-testid={`space-countdown-${group.id}`}
                    className="inline-flex items-center rounded bg-muted/60 px-1.5 py-0.5 font-mono text-2xs tabular-nums text-[color:var(--shell-navigation-muted)] transition-opacity duration-150 group-hover/sidebar-section:opacity-0 group-focus-within/sidebar-section:opacity-0 group-data-[menu-open=true]/sidebar-section:opacity-0 [@media(pointer:coarse)]:opacity-100"
                  >
                    <span>{countdown.label}</span>
                  </span>
                ) : undefined}
              >
                <SidebarRowLabel>{group.label}</SidebarRowLabel>
              </SidebarRow>
              <div
                data-sidebar-row-actions
                className="pointer-events-none absolute right-1 top-1/2 flex -translate-y-1/2 shrink-0 items-center gap-1.5 text-[color:var(--shell-navigation-muted)] group-hover/sidebar-section:pointer-events-auto group-focus-within/sidebar-section:pointer-events-auto group-data-[menu-open=true]/sidebar-section:pointer-events-auto [@media(pointer:coarse)]:pointer-events-auto"
              >
                {quickAction}
              </div>
            </div>
          )}
        </SessionGroupActions>
        {sessionList}
      </section>
    );
  }, [activeSpaceId, clearRecentGroupDragState, collapsedRecentGroupIds, currentView, dragOverRecentGroupId, draggedRecentGroupId, expandedRecentGroupSessionIds, handleEditRecentGroup, handleRecentGroupDragOver, handleRecentGroupDragStart, handleRecentGroupDrop, handleRecentGroupPinToggle, handleTopicGroupClick, handleViewChange, mountsBySpaceId, profilesBySpaceId, recentGroups, renderRecentGroupIcon, renderRecentSessionRow, t, toggleRecentGroupSessions]);

  const hasPinnedContent = Boolean(superSession) || pinnedRecentGroups.length > 0 || pinnedRecentSessions.length > 0;
  const isPinnedSectionCollapsed = collapsedSidebarSectionIds.has('pinned');
  const isTopicsSectionCollapsed = collapsedSidebarSectionIds.has('topics');
  const isConversationsSectionCollapsed = collapsedSidebarSectionIds.has('conversations');
  const pinnedSectionLabel = t('sidebar:sections.pinned');
  const topicsSectionLabel = t('sidebar:sections.topics');
  const conversationsSectionLabel = t('sidebar:sections.conversations');
  const newConversationLabel = t('sidebar:actions.create_conversation');
  const toggleAllTopicsLabel = areAllTopicGroupsExpanded
    ? t('sidebar:actions.collapse_all_topics')
    : t('sidebar:actions.expand_all_topics');
  const createTopicLabel = t('sidebar:actions.create_topic');
  const hasConversationSessionOverflow = conversationSessions.length > SIDEBAR_SESSION_PREVIEW_LIMIT;
  const visibleConversationSessions = hasConversationSessionOverflow && !conversationSessionsExpanded
    ? conversationSessions.slice(0, SIDEBAR_SESSION_PREVIEW_LIMIT)
    : conversationSessions;
  const conversationSessionOverflowLabel = conversationSessionsExpanded
    ? t('sidebar:actions.collapse_group_sessions')
    : t('sidebar:actions.expand_group_sessions');

  const renderSidebarSectionHeader = ({
    id,
    label,
    action,
  }: {
    id: SidebarSectionId;
    label: string;
    action?: React.ReactNode;
  }) => {
    const isCollapsed = collapsedSidebarSectionIds.has(id);

    return <WorkbenchSidebarSectionHeader label={label} collapsed={isCollapsed} onToggle={() => toggleSidebarSection(id)} action={action} />;
  };

  const conversationHeaderAction = (
    <span
      data-sidebar-section-action="create-conversation"
      className="relative z-10 ml-auto flex shrink-0 items-center gap-1 text-[color:var(--shell-navigation-foreground)] opacity-0 transition-opacity duration-150 group-hover/sidebar-top-section:opacity-100 group-focus-within/sidebar-top-section:opacity-100 [@media(pointer:coarse)]:opacity-100 motion-reduce:transition-none"
    >
      <CommonTooltip
        content={newConversationLabel}
        position="right"
        {...(newSessionShortcutLabel && { shortcut: newSessionShortcutLabel })}
      >
        <DsButton
          variant="ghost"
          size="icon"
          iconOnly
          aria-label={newConversationLabel}
          className="lg:h-6 lg:w-6 lg:min-h-6 lg:min-w-6 rounded-md text-[color:var(--shell-navigation-muted)] hover:bg-transparent hover:text-[color:var(--shell-navigation-foreground)] active:bg-transparent active:text-[color:var(--shell-navigation-foreground)]"
          onClick={(event) => {
            event.stopPropagation();
            if (useStudySpaceStore.getState().activeSpaceId !== INBOX_SPACE_ID) {
              useStudySpaceStore.getState().setActiveSpace(INBOX_SPACE_ID);
            }
            if (currentView !== 'chat-v2') {
              handleViewChange('chat-v2');
            }
            requestChatGroupAction({ action: 'create-session', groupId: null });
          }}
        >
          <StudyComposeIcon className="w-3.5 h-3.5" />
        </DsButton>
      </CommonTooltip>
    </span>
  );

  return (
    <WorkbenchSidebarSurface
      ariaLabel={t('sidebar:aria.sidebar_navigation')}
      className="z-20"
      style={{ paddingTop: 'var(--shell-titlebar-height)' }}
    >
      <WorkbenchSidebarFixed
        data-no-drag
        data-sidebar-fixed-region="sidebar-brand"
      >
        <div className="flex h-8 items-center justify-between gap-2 px-1">
          <span className="min-w-0 truncate font-[var(--font-family-display,var(--font-family))] text-lg font-semibold leading-none text-[color:var(--shell-navigation-foreground)]">
            DeepStudent
          </span>
          <div className="flex shrink-0 items-center gap-0.5">
            <SidebarFilterMenu
              t={t}
              triggerClassName="lg:h-7 lg:w-7 lg:min-h-7 lg:min-w-7 rounded-lg shrink-0 text-[color:var(--shell-navigation-muted)] hover:text-[color:var(--shell-navigation-foreground)]"
            />
            <CommonTooltip content={t('command_palette:session_search_placeholder', '搜索会话...')} position="right">
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                aria-label={t('command_palette:session_search_placeholder', '搜索会话...')}
                className="lg:h-7 lg:w-7 lg:min-h-7 lg:min-w-7 rounded-lg shrink-0 text-[color:var(--shell-navigation-muted)] hover:text-[color:var(--shell-navigation-foreground)]"
                onClick={openSessionSearch}
              >
                <MagnifyingGlass size={16} weight="bold" />
              </DsButton>
            </CommonTooltip>
          </div>
        </div>
      </WorkbenchSidebarFixed>

      <WorkbenchSidebarFixed
        data-no-drag
        data-sidebar-fixed-region="primary-navigation"
      >
        <nav aria-label={t('sidebar:aria.workspace_primary_entry')}>
          <div className="space-y-0.5" role="list">
            {primaryItems.map(renderNavRow)}
          </div>
        </nav>
      </WorkbenchSidebarFixed>

      <WorkbenchSidebarScroll>
          {/* pt-5：让静止时首个分区标题避开 viewport 顶部 28px 渐隐 mask */}
          <div
            className="flex flex-col gap-3 px-2 pb-6 pt-5"
            data-no-drag
          >
            {!sidebarCollapsed && <SessionListLoadError failure={listFailure} onRetry={refreshSidebarData} />}
            {hasPinnedContent ? (
              <section className="space-y-0.5 pt-1">
                {renderSidebarSectionHeader({ id: 'pinned', label: pinnedSectionLabel })}
                {!isPinnedSectionCollapsed ? (
                  <nav aria-label={t('sidebar:aria.pinned_sessions')}>
                    <div className="space-y-0.5" role="list">
                      {/* Super-agent 会话固定在置顶区最上面（与普通会话行同一外观与状态点） */}
                      <AnimatePresence initial={false}>
                        {superSession ? renderRecentSessionRow(superSession, false, 'super') : null}
                      </AnimatePresence>
                      {pinnedRecentGroups.map((group) => renderRecentGroup(group))}
                      <AnimatePresence initial={false}>
                        {pinnedRecentSessions.map((session) => renderRecentSessionRow(session))}
                      </AnimatePresence>
                    </div>
                  </nav>
                ) : null}
              </section>
            ) : null}

            <section className="space-y-0.5 pt-1">
              {renderSidebarSectionHeader({
                id: 'topics',
                label: topicsSectionLabel,
                action: (
                  <div className="flex items-center gap-1">
                    {topicSessionGroups.length > 0 ? (
                      <CommonTooltip content={toggleAllTopicsLabel} position="right">
                        <DsButton
                          variant="ghost"
                          size="icon"
                          iconOnly
                          aria-label={toggleAllTopicsLabel}
                          className="lg:h-6 lg:w-6 lg:min-h-6 lg:min-w-6 rounded-md text-[color:var(--shell-navigation-muted)] hover:bg-transparent hover:text-[color:var(--shell-navigation-foreground)] active:bg-transparent active:text-[color:var(--shell-navigation-foreground)]"
                          onClick={handleToggleAllTopicGroups}
                        >
                          {areAllTopicGroupsExpanded ? (
                            <CaretDoubleUp className="size-3.5" strokeWidth={2} />
                          ) : (
                            <CaretDoubleDown className="size-3.5" strokeWidth={2} />
                          )}
                        </DsButton>
                      </CommonTooltip>
                    ) : null}
                    <CommonTooltip content={createTopicLabel} position="right">
                      <DsButton
                        variant="ghost"
                        size="icon"
                        iconOnly
                        aria-label={createTopicLabel}
                        className="lg:h-6 lg:w-6 lg:min-h-6 lg:min-w-6 rounded-md text-[color:var(--shell-navigation-muted)] hover:bg-transparent hover:text-[color:var(--shell-navigation-foreground)] active:bg-transparent active:text-[color:var(--shell-navigation-foreground)]"
                        onClick={handleCreateRecentGroup}
                      >
                        <FolderPlus className="size-3.5" strokeWidth={2} />
                      </DsButton>
                    </CommonTooltip>
                  </div>
                ),
              })}
              {!isTopicsSectionCollapsed ? (
                <nav aria-label={t('sidebar:aria.topic_sessions')}>
                  <div className="space-y-0.5" role="list">
                    {topicSessionGroups.map((group) => renderRecentGroup(group))}
                  </div>
                </nav>
              ) : null}
            </section>

            {/* 「对话」区同时是未分组落点：从分组把会话拖回这里即可取消分组 */}
            <section
              className={cn(
                'space-y-0.5 rounded-[10px] pt-1 transition-colors',
                dragOverUngroupedZone && draggedSessionId !== null
                  && 'bg-[color:var(--sidebar-quiet-hover)] ring-1 ring-black/8 dark:ring-white/10'
              )}
              onDragOver={handleUngroupedZoneDragOver}
              onDragLeave={handleUngroupedZoneDragLeave}
              onDrop={(event) => void handleUngroupedZoneDrop(event)}
            >
              {renderSidebarSectionHeader({
                id: 'conversations',
                label: conversationsSectionLabel,
                action: conversationHeaderAction,
              })}
            {!isConversationsSectionCollapsed ? (
              <nav aria-label={t('sidebar:aria.conversation_sessions')}>
                <div className="space-y-0.5" role="list">
                  <AnimatePresence initial={false}>
                    {visibleConversationSessions.map((session) => renderRecentSessionRow(session))}
                  </AnimatePresence>
                  {hasConversationSessionOverflow ? (
                    <SidebarSessionOverflowToggle
                      label={conversationSessionOverflowLabel}
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        setConversationSessionsExpanded((expanded) => !expanded);
                      }}
                    />
                  ) : null}
                  {/* 展开后（或当前页可见会话不足预览上限时）如未分组会话仍有分页余量，可继续加载 */}
                  {(conversationSessionsExpanded || !hasConversationSessionOverflow) && hasMoreUngroupedSessions ? (
                    <>
                      {pageFailed && <SessionPageError />}
                      <SidebarSessionOverflowToggle
                        label={isLoadingMoreSessions ? t('chatV2:page.loading') : t('chatV2:page.loadMore')}
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          void loadMoreUngroupedSessions();
                        }}
                      />
                    </>
                  ) : null}
                  {!sidebarCollapsed ? (
                    <DsButton
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => openArchivedSessionsSettings()}
                      className="mt-1 lg:h-7 w-full justify-start gap-2 rounded-lg !border-0 !bg-transparent px-1 py-1.5 text-left text-xs font-normal text-muted-foreground transition-colors hover:!bg-muted/60 hover:text-foreground"
                      data-testid="sidebar-archived-sessions-entry"
                    >
                      <span className="flex w-4 shrink-0 items-center justify-center">
                        <Archive size={14} className="shrink-0 opacity-75" />
                      </span>
                      <span className="truncate">{t('chatV2:page.archivedSessionsEntry', { defaultValue: 'Archived Sessions' })}</span>
                    </DsButton>
                  ) : null}
                </div>
              </nav>
            ) : null}
            </section>
          </div>
      </WorkbenchSidebarScroll>

      {navigationScope === 'full' && settingsNavItem ? (
      <div className="mt-auto shrink-0 px-2 pb-3 pt-1" data-no-drag>
        <div className="flex items-center gap-1">
          <div className="relative min-w-0 flex-1">
            <SidebarRow
              rowType="nav"
              aria-label={t(settingsNavItem.labelKey)}
              aria-current={currentView === settingsNavItem.viewId ? 'page' : undefined}
              isActive={currentView === settingsNavItem.viewId}
              data-tour-id={`nav-${settingsNavItem.viewId}`}
              onClick={() => handleViewChange(settingsNavItem.viewId as CurrentView)}
              leftSlot={renderNavigationIcon(settingsNavItem.origin, settingsNavItem.owner, settingsNavItem.id, SettingsNavIcon, { className: 'size-[18px]', strokeWidth: 2 })}
            >
              <SidebarRowLabel>{t(settingsNavItem.labelKey)}</SidebarRowLabel>
            </SidebarRow>
            {shouldShowUpdateBadge ? (
              <button
                type="button"
                data-slot="sidebar-update-badge"
                className="desktop-shell-update-badge absolute right-2 top-1/2 -translate-y-1/2 inline-flex h-5 min-w-8 items-center justify-center rounded-full bg-primary px-1.5 text-[10px] font-medium leading-none text-primary-foreground shadow-sm transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-70 [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-3 [@media(pointer:coarse)]:after:content-['']"
                onClick={(event) => {
                  event.stopPropagation();
                  void updater.performUpdateAction();
                }}
                aria-label={
                  updater?.downloading
                    ? updateProgressPercent === null
                      ? t('sidebar:update.downloading')
                      : `${t('sidebar:update.downloading')} ${updateProgressPercent}%`
                    : updater?.readyToRelaunch
                      ? t('sidebar:update.restart')
                      : t('sidebar:update.available')
                }
                disabled={updater?.downloading}
              >
                {updater?.downloading ? (
                  <span className="inline-flex items-center gap-0.5" aria-hidden="true">
                    <CircleNotch size={10} className="animate-spin" />
                    {updateProgressPercent === null ? null : <span>{updateProgressPercent}%</span>}
                  </span>
                ) : updater?.readyToRelaunch ? (
                  t('sidebar:update.restart')
                ) : t('sidebar:update.short')}
              </button>
            ) : null}
          </div>
          {!sidebarCollapsed && !isMobilePlatform() ? (
            <CommonTooltip
              content={
                workbenchModeEnabled
                  ? t('sidebar:navigation.hide_workbench_mode', { defaultValue: 'Hide Study Desktop' })
                  : t('sidebar:navigation.show_workbench_mode', { defaultValue: 'Show Study Desktop' })
              }
              position="top"
            >
              <DsButton
                variant="ghost"
                size="icon"
                className="h-9 w-9 shrink-0 rounded-lg text-muted-foreground hover:text-foreground"
                aria-label={
                  workbenchModeEnabled
                    ? t('sidebar:navigation.hide_workbench_mode', { defaultValue: 'Hide Study Desktop' })
                    : t('sidebar:navigation.show_workbench_mode', { defaultValue: 'Show Study Desktop' })
                }
                disabled={isTogglingWorkbenchMode}
                onClick={() => void handleWorkbenchModeAction()}
              >
                <Desktop size={17} />
              </DsButton>
            </CommonTooltip>
          ) : null}
        </div>
      </div>
      ) : null}
    </WorkbenchSidebarSurface>
  );
};

export const ModernSidebar = React.memo(ModernSidebarImpl);
