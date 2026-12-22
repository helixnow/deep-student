/**
 * Chat V2 - 正式页面入口
 *
 * 提供完整的 Chat V2 聊天界面，支持：
 * 1. 会话管理（创建/切换/删除）
 * 2. 消息交互（发送/流式回复）
 * 3. 多种功能（RAG/图谱/记忆/网络搜索）
 */

import { useChatReaderTabs, type OpenApp } from './useChatReaderTabs';
import { useChatReaderOutlet } from './useChatReaderOutlet';
import { getChatMessageListScrollHandle } from '../components/messageListScrollRegistry';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { MindmapEmbedHostContext } from '@/shared/mindmap/embedHost';
import { addTypedEventListener } from '@/events';
import { mobileMindmapHost, useMobileMindmapTargetLifetime } from '../components/mobileMindmapHost';
import React, { useState, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { createPortal } from 'react-dom';
import { CaretLeft, Plus, FileText, BookOpen, ClipboardText, Image, File, CircleNotch, Warning, ArrowSquareOut, SquaresFour } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { useDesktopShellChatPanePortal } from '@/app/shell/DesktopShellHeaderPortal';
import { ChatRightPanelControls } from '../components/ChatRightPanelControls';
import { cn } from '@/utils/cn';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { ChatContainer } from '../components/ChatContainer';
import { ChatErrorBoundary } from '../components/ChatErrorBoundary';
import { MobileNoteActions } from '../components/ui/MobileNoteActions';
import { ThreadEmptyStateShell } from '../components/ui/ThreadEmptyStateShell';
import { DeepStudentMark } from '../components/ui/DeepStudentMark';
import { SessionBrowser } from '../components/session-browser';
import {
  filterSidebarSessions,
  useSidebarFilterPrefs,
} from '../hooks/useSidebarFilterPrefs';
import { getErrorMessage } from '@/utils/errorUtils';
import { unifiedConfirm } from '@/utils/unifiedDialogs';
// Learning Hub 学习资源侧边栏
import { confirmTabClose, LearningHubSidebar } from '@/features/learning-hub';
import type { ResourceListItem, ResourceType } from '@/features/learning-hub/types';
import { useFinderStoreFor, FINDER_HOST_IDS } from '@/features/learning-hub/stores/finderStore';

import { GroupEditorPanel, PRESET_ICONS } from '../components/groups/GroupEditorDialog';
import { useGroupManagement } from '../hooks/useGroupManagement';
import { useGroupCollapse } from '../hooks/useGroupCollapse';
import type { SessionGroup } from '../types/group';
import type { ChatSession } from '../types/session';
import { getOfficialResourceTypeUi } from '@/shared/resource-types/lookup';
import { usePageMount } from '@/debug-panel/hooks/usePageLifecycle';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { MobileAppNavigationProvider, MobileSlidingLayout, type ScreenPosition } from '@/components/layout';
import { navigateFromChatMobileDrawer } from './mobileSidebarNavigation';
import type { CurrentView } from '@/types/navigation';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { useViewStore } from '@/stores/viewStore';
import { SandboxWorkbenchSurface, type CanvasScrollPosition } from '@/features/sandbox/components/SandboxWorkbenchSurface';
import {
  createSandboxOwnerKey,
  selectSandboxWorkbenchOwnerState,
  useSandboxWorkbenchStore,
} from '@/features/sandbox/store/useSandboxWorkbenchStore';
// P1-07: 导入 sessionManager 以访问当前会话 store
import { sessionManager } from '../core/session/sessionManager';
import { rebuildSessionBranchIndex } from '../core/session/sessionBranchIndex';
import {
  type ChatSearchTarget,
  invalidatePendingChatGroupAction,
  invalidatePendingChatNavigation,
} from '../navigation/pendingChatNavigation';
import { displayQuickLearningLabel } from '@/quick-assistant/displayName';
import { useUIStore } from '@/stores/uiStore';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import { INBOX_SPACE_ID } from '@/shared/study-space/types';

import { ChatReaderHeader, ChatReaderPane } from './ChatReaderPane';

// 🆕 对话控制面板（侧栏版）
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { useSessionLifecycle } from './useSessionLifecycle';
import { replaceRemovedSession } from './replaceRemovedSession';
import { useSessionListStore } from '../stores/sessionListStore';
import { useSessionEdit } from './useSessionEdit';
import { useChatPageLayout, openAppInLearningHubRef } from './useChatPageLayout';
import { useChatPageEvents } from './useChatPageEvents';
import { useSessionItemRenderer } from './SessionItemRenderer';
import { useSessionSidebarContent } from './SessionSidebarContent';
import { compareSessionsForSidebar } from '../utils/sessionPin';
import { StreamPreferencesProvider } from '../components/renderers/StreamPreferencesContext';
import type { StreamingSmoothingPreset } from '../components/renderers/streamingSmoothing';
import { NotesChromeSlotContext } from '@/features/notes/notesChromeSlot';
import { KbScopePickerHost } from '../kbScope/KbScopePickerHost';
import { getHiddenDraftSessionScope, isLocalDraftPlaceholder } from './draftSession';
import { LAST_ACTIVE_SESSION_KEY, clearLastActiveSessionIdIfMatches } from '@/shared/chat/sessionStorage';
import { persistLastActiveSessionId } from './lastActiveSession';
import { ParkedSessionViewManager } from '../utils/modelListCacheAndResume';
import {
  ChatReadingResizeHandle,
  getChatReadingWidth,
  getChatSecondaryWidth,
  MIN_CHAT_SPLIT_WIDTH,
  MIN_READING_LAYOUT_WIDTH,
  READING_DIVIDER_WIDTH,
} from './ChatReadingResizeHandle';

const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;

type DesktopSecondaryPanelMode = 'sandbox' | 'attachment' | 'canvas';

interface DesktopSecondaryPanelSnapshot {
  mode: DesktopSecondaryPanelMode;
  openApp: OpenApp | null;
}

const APP_ICONS = {
  note: FileText,
  textbook: BookOpen,
  exam: ClipboardText,
  image: Image,
  file: File,
} as const;

/**
 * 获取应用类型对应的图标
 */
export const getAppIcon = (type: ResourceType) =>
  Object.hasOwn(APP_ICONS, type) ? APP_ICONS[type as keyof typeof APP_ICONS] : FileText;
const isReadingResource = (type: ResourceType) => type === 'file' || type === 'textbook' || type === 'image';
const LAST_SESSION_KEY = LAST_ACTIVE_SESSION_KEY;
// 次级面板动效对齐 chat 动效 token（motion.css）：
// - 时长 = --chat-motion-base（200ms）；JS 侧 setTimeout 需要数值，
//   与下方 duration-[var(--chat-motion-base)] 保持同源语义（token 变更时同步此值）
// - 缓动 = --chat-motion-ease（标准出口曲线）
const DESKTOP_SECONDARY_PANEL_TRANSITION_MS = 200;
const DESKTOP_SECONDARY_PANEL_EASING = 'var(--chat-motion-ease, cubic-bezier(0.22, 1, 0.36, 1))';

// ============================================================================
// 组件实现
// ============================================================================

export interface ChatV2PageProps {
  /**
   * OS 模式壳层降档信号（缺省 balanced 全速，独立页面/移动端行为不变）：
   * 窗口不可见时由 ChatAppWindow 经 useDeferredStreamPreset 降为 silky。
   */
  streamPreset?: StreamingSmoothingPreset;
  /**
   * OS 模式 background 档：壳层已停绘（visibility:hidden），流式渲染提交
   * 应暂停（token 缓冲不丢，回可见立即补渲）。缺省 false 行为不变。
   */
  isSuspended?: boolean;
  /** Only the normal desktop shell offers document-first split reading. */
  allowReadingLayout?: boolean;
  titlebarTarget?: HTMLElement | null;
}

export const ChatV2Page: React.FC<ChatV2PageProps> = ({
  streamPreset = 'balanced',
  isSuspended = false,
  allowReadingLayout = false,
  titlebarTarget,
}) => {
  const { t } = useTranslation(['chatV2', 'learningHub', 'common']);

  // ========== 页面生命周期监控 ==========
  usePageMount('chat-v2', 'ChatV2Page');

  // ========== 响应式布局支持 ==========
  // A narrow desktop window still has a title bar, not mobile navigation.
  const breakpoint = useBreakpoint();
  const isSmallScreen = breakpoint.isSmallScreen && !titlebarTarget;
  const reduceReadingMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const readingViewportWideEnough = useMediaQuery(`(min-width: ${MIN_READING_LAYOUT_WIDTH}px)`);
  const [sandboxOwnerKey] = useState(() => createSandboxOwnerKey('chat-page'));

  useEffect(() => {
    return () => {
      useSandboxWorkbenchStore.getState().disposeOwner(sandboxOwnerKey);
    };
  }, [sandboxOwnerKey]);

  // 状态声明提前，供下方多个布局/事件 hook 使用
  const sessions = useSessionListStore((state) => state.sessions);
  const setSessions = useSessionListStore((state) => state.setSessions);
  const [searchTarget, setSearchTarget] = useState<ChatSearchTarget>();
  const [currentSessionId, setCurrentSessionIdState] = useState<string | null>(null);
  const [readingLayoutRequested, setReadingLayoutRequested] = useState(false);
  const reader = useChatReaderTabs();
  const { openApp, setOpenApp, resetReader, splitView, split: splitReader, closeTab: closeTabById } = reader;
  const [focusRequested, setFocusRequested] = useState(false);
  const [sandboxFullViewRequested, setSandboxFullViewRequested] = useState(false);
  const shellTitlebar = useDesktopShellChatPanePortal();
  const panelTarget = titlebarTarget ?? shellTitlebar;
  // Remember whether a document had a parent folder before hiding the pane.
  const reopenLibrary = useRef(false);
  const canvasScroll = useRef<CanvasScrollPosition | null>(null);
  const [mobileTitleHost, setMobileTitleHost] = useState<HTMLDivElement | null>(null);
  const [toolbarHost, setToolbarHost] = useState<HTMLDivElement | null>(null);
  const [preferredCanvasWidth, setPreferredCanvasWidth] = useState<number>();
  const [preferredReadingChatWidth, setPreferredReadingChatWidth] = useState<number>();
  const [desktopContent, setDesktopContent] = useState({ width: 0, fillsShell: false });
  const desktopContentRef = useRef<HTMLDivElement>(null);
  const desktopChatPaneRef = useRef<HTMLDivElement>(null);
  const desktopDocumentPaneRef = useRef<HTMLDivElement>(null);
  const previousReadingLayoutRef = useRef(false);

  useLayoutEffect(() => {
    const element = desktopContentRef.current;
    if (isSmallScreen || !element) return;
    const shell = element.closest('[data-shell-role="app-shell"]');
    const measure = () => {
      const width = element.getBoundingClientRect().width;
      const fillsShell = width >= (shell?.getBoundingClientRect().width ?? width);
      setDesktopContent((prev) => prev.width === width && prev.fillsShell === fillsShell
        ? prev : { width, fillsShell });
    };
    measure();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [isSmallScreen]);

  const sandboxWorkbenchOpen = useSandboxWorkbenchStore(
    (state) => selectSandboxWorkbenchOwnerState(state, sandboxOwnerKey).isOpen,
  );
  const {
    host: readerHost, attach: attachReader, attachmentPreviewOpen, setAttachmentPreviewOpen,
    mobileResourcePanelOpen, setMobileResourcePanelOpen, canvasSidebarOpen, setCanvasSidebarOpen,
  } = useChatReaderOutlet(isSmallScreen, !!openApp && !sandboxWorkbenchOpen);

  // 🔧 P1-26 + P1-28: 包装 setCurrentSessionId
  // - 同步更新 sessionManager（P1-26）
  // - 保存到 localStorage（P1-28）
  // 副作用移出 setState updater（updater 必须纯函数，StrictMode 下会被双调用）
  const currentSessionIdRef = useRef<string | null>(null);
  const selectionEpochRef = useRef(0);
  const earlyNewSessionIntentRef = useRef(false);
  const parkedSessionViewsRef = useRef(
    new ParkedSessionViewManager<{ visitedAt: number }>('__init__', () => ({ visitedAt: 0 })),
  );
  const setCurrentSessionId = useCallback((sessionIdOrUpdater: string | null | ((prev: string | null) => string | null), target?: ChatSearchTarget) => {
    setSearchTarget(target);
    if (target) {
      setViewMode('sidebar');
      setSessionSheetOpen(false);
      setMobileResourcePanelOpen(false);
    }
    selectionEpochRef.current += 1;
    const prev = currentSessionIdRef.current;
    const newId = typeof sessionIdOrUpdater === 'function' ? sessionIdOrUpdater(prev) : sessionIdOrUpdater;
    currentSessionIdRef.current = newId;
    if (newId) {
      parkedSessionViewsRef.current.activeSessionKey = newId;
      parkedSessionViewsRef.current.writeView(newId, { visitedAt: Date.now() });
    }
    // 同步更新 sessionManager 的当前会话 ID
    sessionManager.setCurrentSessionId(newId);
    // 🔧 P1-28 + P3-2: 仅持久化真实会话（排除隐藏草稿与子代理/Worker 会话）
    if (newId) {
      const storeState = sessionManager.peek(newId)?.getState();
      const listedSession = sessionsRef.current.find((session) => session.id === newId);
      persistLastActiveSessionId(newId, LAST_SESSION_KEY, {
        mode: storeState?.mode ?? listedSession?.mode ?? null,
        metadata: storeState?.sessionMetadata ?? listedSession?.metadata ?? null,
      });
    }
    // 🔧 Bug fix: 切换对话时关闭右侧预览面板，避免上一个对话的预览残留
    // 移动端同时收回右屏：只清 openApp 会让右屏退化成资源库列表盖住新会话
    if (newId !== prev) {
      reopenLibrary.current = false;
      setReadingLayoutRequested(false);
      setSandboxFullViewRequested(false);
      setFocusRequested(false);
      resetReader();
      setDesktopSecondaryPanelSnapshot(null);
      setAttachmentPreviewOpen(false);
      setMobileResourcePanelOpen(false);
      useSandboxWorkbenchStore.getState().closeSession(sandboxOwnerKey);
    }
    setCurrentSessionIdState(newId);
  }, [sandboxOwnerKey, resetReader, setAttachmentPreviewOpen, setMobileResourcePanelOpen]);
  // 🔧 P1-005 修复：使用 ref 追踪最新状态，避免 deleteSession 中的闭包竞态条件
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const [sessionSheetOpen, setSessionSheetOpen] = useState(false);
  const sandboxActiveSession = useSandboxWorkbenchStore(
    (state) => selectSandboxWorkbenchOwnerState(state, sandboxOwnerKey).activeSession,
  );
  const activateSandboxOwner = useSandboxWorkbenchStore((state) => state.activateOwner);
  const openSandboxWorkbench = useSandboxWorkbenchStore((state) => state.openWorkbench);
  const closeSandboxWorkbench = useSandboxWorkbenchStore((state) => state.closeWorkbench);
  const handleSandboxOwnerActivation = useCallback(() => {
    activateSandboxOwner(sandboxOwnerKey);
  }, [activateSandboxOwner, sandboxOwnerKey]);
  // ★ 移动端右屏资源库多选状态：学习资源面板不再自带次顶栏，多选切换按钮
  // 上移全局顶栏（useChatPageLayout 渲染），此处仅镜像状态 + 透传切换句柄。
  const [resourceMultiSelectActive, setResourceMultiSelectActive] = useState(false);
  const resourceMultiSelectToggleRef = useRef<(() => void) | null>(null);
  // 移动端：分组编辑器资源选择回调（右面板复用，返回 'added'|'removed'|false）
  const groupPickerAddRef = useRef<((sourceId: string) => 'added' | 'removed' | false) | null>(null);
  // 移动端：分组已关联资源 ID 集合（用于右面板高亮显示）
  const [groupPinnedIds, setGroupPinnedIds] = useState<Set<string>>(new Set());
  // 📱 移动端资源库面包屑导航（用于应用顶栏）
  // ★ LH-HOST：必须读右屏资源库自己的宿主桶；读全局单例会串到学习中心页 /
  // workbench Files 窗口的落点上。
  const useCanvasFinderStore = useFinderStoreFor(FINDER_HOST_IDS.canvasMobile);
  const finderCurrentPath = useCanvasFinderStore(state => state.currentPath);
  const finderJumpToBreadcrumb = useCanvasFinderStore(state => state.jumpToBreadcrumb);
  const finderBreadcrumbs = finderCurrentPath.breadcrumbs;
  const [isLoading, setIsLoading] = useState(false);
  // 🔧 防闪烁：首次加载会话列表期间为 true，避免短暂显示全空状态
  const [isInitialLoading, setIsInitialLoading] = useState(true);
  const globalLeftPanelCollapsed = useUIStore((state) => state.leftPanelCollapsed);
  const [localSidebarCollapsed, setLocalSidebarCollapsed] = useState(false);
  const sidebarCollapsed = globalLeftPanelCollapsed || localSidebarCollapsed;
  const handleSidebarCollapsedChange = useCallback((collapsed: boolean) => {
    setLocalSidebarCollapsed(collapsed);
    // 同步重置全局状态，避免 topbar 收起后本地切换失效
    if (!collapsed && globalLeftPanelCollapsed) {
      useUIStore.getState().setLeftPanelCollapsed(false);
    }
  }, [globalLeftPanelCollapsed]);
  const [pendingDeleteSessionId, setPendingDeleteSessionId] = useState<string | null>(null);
  const [pendingArchiveSessionId, setPendingArchiveSessionId] = useState<string | null>(null);

  const deleteConfirmTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearDeleteConfirmTimeout = useCallback(() => {
    if (!deleteConfirmTimeoutRef.current) return;
    clearTimeout(deleteConfirmTimeoutRef.current);
    deleteConfirmTimeoutRef.current = null;
  }, []);
  const resetDeleteConfirmation = useCallback(() => {
    setPendingDeleteSessionId(null);
    clearDeleteConfirmTimeout();
  }, [clearDeleteConfirmTimeout]);

  useEffect(() => clearDeleteConfirmTimeout, [clearDeleteConfirmTimeout]);

  // Learning Hub 学习资源状态
  // NotesProvider 已退役，canvasSidebarOpen/toggleCanvasSidebar 为本地 state
  const toggleCanvasSidebar = useCallback(() => {
    setCanvasSidebarOpen(prev => {
      const next = !prev;
      window.dispatchEvent(new CustomEvent(next ? 'canvas:opened' : 'canvas:closed'));
      return next;
    });
  }, [setCanvasSidebarOpen]);

  // P1 产物面板已收敛为会话底部可折叠产物列表（AgentTaskPanel 产物分区），
  // 顶栏入口与 DesktopSecondaryPanelMode 'artifacts' 已移除
  const [desktopSecondaryPanelSnapshot, setDesktopSecondaryPanelSnapshot] = useState<DesktopSecondaryPanelSnapshot | null>(null);

  // 会话切换加载态统一：由 ChatContainer 负责「保留上一帧 + 轻蒙层」，
  // 页面级不再叠加第二层全屏切换指示器（避免双指示器打架）

  // 会话重命名状态
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [renameError, setRenameError] = useState<string | null>(null);
  
  // 搜索过滤状态
  const [searchQuery, setSearchQuery] = useState('');

  // 分组管理
  const {
    groups,
    groupsLoaded,
    isLoading: isGroupsLoading,
    loadGroups,
    createGroup,
    updateGroup,
    archiveGroup,
    reorderGroups,
  } = useGroupManagement();
  const { collapsedMap, toggleGroupCollapse, expandGroup, pruneDeletedGroups } = useGroupCollapse();
  const [groupEditorOpen, setGroupEditorOpen] = useState(false);
  const [editingGroup, setEditingGroup] = useState<SessionGroup | null>(null);
  const [groupEditorAutoFocusField, setGroupEditorAutoFocusField] = useState<'name' | null>(null);
  const [groupEditorDirty, setGroupEditorDirty] = useState(false);
  const [pendingArchiveGroup, setPendingArchiveGroup] = useState<SessionGroup | null>(null);
  
  // 视图模式：sidebar（侧边栏+聊天）或 browser（全宽浏览）
  const [viewMode, setViewMode] = useState<'sidebar' | 'browser'>('sidebar');
  
  // ★ 待打开的资源（用于 openResource handler）
  const [pendingOpenResource, setPendingOpenResource] = useState<ResourceListItem | null>(null);
  
  
  // 侧栏过滤偏好（方案 A 纯前端过滤）：默认隐藏子代理会话，过滤菜单一处切换
  const showSubagentSessions = useSidebarFilterPrefs((state) => state.showSubagentSessions);
  const sidebarVisibleSessions = useMemo(
    () => filterSidebarSessions(sessions, { showSubagentSessions }),
    [sessions, showSubagentSessions]
  );

  const normalizedSearchQuery = useMemo(() => searchQuery.trim().toLowerCase(), [searchQuery]);

  // 过滤会话
  const filteredSessions = useMemo(() => {
    const filtered = !normalizedSearchQuery
      ? sidebarVisibleSessions
      : sidebarVisibleSessions.filter((s) => (s.title || '').toLowerCase().includes(normalizedSearchQuery));
    return [...filtered].sort(compareSessionsForSidebar);
  }, [normalizedSearchQuery, sidebarVisibleSessions]);

  // 按分组归类会话
  const sessionsByGroup = useMemo(() => {
    const map = new Map<string, ChatSession[]>();
    filteredSessions.forEach((session) => {
      if (!session.groupId) return;
      const list = map.get(session.groupId) ?? [];
      list.push(session);
      map.set(session.groupId, list);
    });
    map.forEach((list, key) => {
      map.set(key, [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
    });
    return map;
  }, [filteredSessions]);

  const activeGroupIds = useMemo(() => new Set(groups.map((group) => group.id)), [groups]);

  const staleSessionGroups = useMemo<SessionGroup[]>(() => {
    const staleGroupIds = Array.from(new Set(
      sessions
        .map((session) => session.groupId)
        .filter((groupId): groupId is string => !!groupId)
        .filter((groupId) => !activeGroupIds.has(groupId))
    ));
    const now = new Date().toISOString();
    return staleGroupIds.map((groupId, index) => ({
      id: groupId,
      name: t('browser.staleTopic'),
      description: t('browser.staleTopicDescription'),
      icon: 'Folder',
      color: 'muted',
      defaultSkillIds: [],
      pinnedResourceIds: [],
      sortOrder: Number.MAX_SAFE_INTEGER - staleGroupIds.length + index,
      persistStatus: 'archived',
      createdAt: now,
      updatedAt: now,
    }));
  }, [activeGroupIds, sessions, t]);

  const displayGroups = useMemo(
    () => [...groups, ...staleSessionGroups],
    [groups, staleSessionGroups]
  );

  const groupNameMap = useMemo(() => {
    const map = new Map<string, string>();
    displayGroups.forEach((group) => {
      // 图标名称（含 PRESET_ICONS 及任意 ASCII 图标标识如 cpu / function / translate / circuit / network）
      // 均不拼入空间文本名称，避免在顶栏徽章或列表中露出裸英文标识
      const rawIcon = group.icon?.trim() ?? '';
      const isAsciiToken = /^[A-Za-z0-9_-]+$/.test(rawIcon);
      const presetIcon = rawIcon ? PRESET_ICONS.find((p) => p.name === rawIcon) : null;
      const label = (rawIcon && !presetIcon && !isAsciiToken) ? `${rawIcon} ${group.name}` : group.name;
      map.set(group.id, label);
    });
    return map;
  }, [displayGroups]);

  const visibleGroups = useMemo(() => {
    if (!normalizedSearchQuery) return displayGroups;
    return displayGroups.filter((group) => {
      const text = `${group.name} ${group.description ?? ''}`.toLowerCase();
      if (text.includes(normalizedSearchQuery)) return true;
      return (sessionsByGroup.get(group.id) ?? []).length > 0;
    });
  }, [displayGroups, normalizedSearchQuery, sessionsByGroup]);

  const editableVisibleGroups = useMemo(
    () => visibleGroups.filter((group) => activeGroupIds.has(group.id)),
    [activeGroupIds, visibleGroups]
  );

  const groupDragDisabled = normalizedSearchQuery.length > 0;

  const sessionsForBrowser = useMemo(() => {
    // ★ 性能：分组查找建 Map，避免每个 session 在 displayGroups 上线性 find
    // （O(sessions×groups) → O(sessions+groups)）
    const groupById = new Map(displayGroups.map((group) => [group.id, group]));
    return sessions.map((s) => ({
      ...s,
      groupName: s.groupId ? groupNameMap.get(s.groupId) : undefined,
      workspaceKey: (() => {
        const metadata = s.metadata ?? {};
        const direct = metadata.workspaceId ?? metadata.workspace_id
          ?? metadata.defaultRuntimeRootId ?? metadata.default_runtime_root_id;
        if (typeof direct === 'string' && direct.trim()) return direct;
        const group = s.groupId ? groupById.get(s.groupId) : undefined;
        return group?.defaultRuntimeRootId ?? 'default';
      })(),
    }));
  }, [displayGroups, groupNameMap, sessions]);

  // 浏览模式的分组信息
  const browserGroups = useMemo(() => {
    return [...groups, ...staleSessionGroups].map((g) => ({
      id: g.id,
      name: g.name,
      icon: g.icon,
      color: g.color,
      sortOrder: g.sortOrder,
    }));
  }, [groups, staleSessionGroups]);

  // 未分组会话（仍按时间分组展示）
  const ungroupedSessions = useMemo(
    () => filteredSessions.filter((s) => !s.groupId),
    [filteredSessions]
  );

  useEffect(() => {
    loadGroups();
  }, [loadGroups]);

  // 「已从此处分支」角标索引：会话列表变化时用 metadata.branchedFrom 重建
  useEffect(() => {
    rebuildSessionBranchIndex(sessions);
  }, [sessions]);

  // P2-4 fix: Prune stale collapsed state when groups change
  useEffect(() => {
    if (groups.length > 0) {
      pruneDeletedGroups(groups.map((g) => g.id));
    }
  }, [groups, pruneDeletedGroups]);

  // P1-22: 分页状态
  const hasMoreSessions = useSessionListStore((state) => state.hasMoreUngrouped);
  const isLoadingMore = useSessionListStore((state) => state.isLoadingMore);
  // 真实的会话总数（用于显示）
  const [totalSessionCount, setTotalSessionCount] = useState<number | null>(null);
  const [ungroupedSessionCount, setUngroupedSessionCount] = useState<number | null>(null);

  // ===== 会话生命周期 hook =====
  const {
    loadUngroupedCount, createSession, createAnalysisSession,
    loadSessions, loadMoreSessions, deleteSession,
    getOrCreateHiddenDraftSession, beginSessionReplacement, promoteHiddenDraftSession, handleViewAgentSession,
  } = useSessionLifecycle({
    currentSessionId,
    currentSessionIdRef,
    selectionEpochRef,
    earlyNewSessionIntentRef,
    setSessions, setCurrentSessionId, setIsLoading, setTotalSessionCount,
    setUngroupedSessionCount, setIsInitialLoading, sessionsRef,
    t, LAST_SESSION_KEY,
  });

  // 加载会话列表（根据全局科目过滤）
  // 🔧 修复：不依赖 currentSessionId，避免与 useEffect 中的 setCurrentSessionId 形成循环
  // 🔧 分组懒加载修复：分别加载已分组会话（全量）和未分组会话（分页），确保每个分组都能显示其会话
  const [currentSessionHasMessages, setCurrentSessionHasMessages] = useState(false);
  
  useEffect(() => {
    if (!currentSessionId) {
      setCurrentSessionHasMessages(false);
      return;
    }
    
    const store = sessionManager.get(currentSessionId);
    if (!store) {
      setCurrentSessionHasMessages(false);
      return;
    }
    
    // 立即检查当前消息数量
    const initialState = store.getState();
    const initialHasMessages = initialState.messageOrder.length > 0;
    setCurrentSessionHasMessages(initialHasMessages);
    if (initialHasMessages) {
      if (getHiddenDraftSessionScope(initialState.sessionMetadata)) {
        void promoteHiddenDraftSession(currentSessionId, initialState.sessionMetadata);
      } else {
        persistLastActiveSessionId(currentSessionId, LAST_SESSION_KEY, {
          mode: initialState.mode,
          metadata: initialState.sessionMetadata,
        });
      }
    }
    
    // 订阅 store 的消息数量变化
    const unsubscribe = store.subscribe((state, prevState) => {
      const hasMessages = state.messageOrder.length > 0;
      const prevHasMessages = prevState.messageOrder.length > 0;
      // 只在状态变化时更新
      if (hasMessages !== prevHasMessages) {
        console.log('[ChatV2Page] Message count changed, hasMessages:', hasMessages);
        setCurrentSessionHasMessages(hasMessages);
        if (hasMessages) {
          if (getHiddenDraftSessionScope(state.sessionMetadata)) {
            void promoteHiddenDraftSession(currentSessionId, state.sessionMetadata);
          } else {
            persistLastActiveSessionId(currentSessionId, LAST_SESSION_KEY, {
              mode: state.mode,
              metadata: state.sessionMetadata,
            });
          }
        }
      }
    });
    
    return unsubscribe;
  }, [currentSessionId, promoteHiddenDraftSession]);

  // 🔧 修复：后端自动生成标题后，同步更新 sessions 列表
  useEffect(() => {
    if (!currentSessionId) return;
    const store = sessionManager.get(currentSessionId);
    if (!store) return;

    const unsubscribe = store.subscribe((state, prevState) => {
      if (state.title && state.title !== prevState.title) {
        setSessions((prev) => {
          // ★ 性能：列表项已是目标标题时返回原引用，跳过整页重渲染
          // 及其连带的会话列表排序/分组派生重算
          const existing = prev.find((s) => s.id === currentSessionId);
          if (
            !existing ||
            (existing.title === state.title &&
              existing.description === (state.description ?? existing.description))
          ) {
            return prev;
          }
          return prev.map((s) =>
            s.id === currentSessionId
              ? { ...s, title: state.title, description: state.description ?? s.description }
              : s
          );
        });
      }
    });
    return unsubscribe;
  }, [currentSessionId, setSessions]);

  // ========== 移动端统一顶栏配置 ==========
  const activeSpaceId = useStudySpaceStore((s) => s.activeSpaceId);
  const currentSession = sessions.find(s => s.id === currentSessionId);
  const effectiveSpaceGroupId = currentSession?.groupId
    ?? ((!currentSession || !currentSessionHasMessages) && activeSpaceId && activeSpaceId !== INBOX_SPACE_ID
      ? activeSpaceId
      : null);
  const currentSessionGroupName = effectiveSpaceGroupId
    ? groupNameMap.get(effectiveSpaceGroupId) ?? null
    : null;

  // ===== 会话编辑 hook =====
  const {
    startEditSession, saveSessionTitle, cancelEditSession, archiveSession, togglePinSession,
    openCreateGroup, openEditGroup, openRenameGroup, closeGroupEditor,
    handleSubmitGroup, confirmArchiveGroup, archiveGroupDirect, applySessionGroupUpdate,
    moveSessionToGroup, handleDragEnd, formatTime,
  } = useSessionEdit({
    resetDeleteConfirmation, currentSessionId, selectionEpochRef, setCurrentSessionId, setEditingSessionId, setEditingTitle,
    setRenamingSessionId, setRenameError, setSessions,
    setGroupEditorOpen, setEditingGroup, setGroupEditorAutoFocusField,
    setViewMode, setSessionSheetOpen, setPendingArchiveGroup,
    setGroupPinnedIds, setMobileResourcePanelOpen,
    editingTitle, editingGroup, pendingArchiveGroup, sessionsRef,
    groupPickerAddRef, t,
    updateGroup, createGroup, archiveGroup, reorderGroups,
    loadUngroupedCount, getOrCreateHiddenDraftSession, beginSessionReplacement, setTotalSessionCount, groupDragDisabled, visibleGroups: editableVisibleGroups,
  });

  const groupEditorCloseConfirmKeyRef = useRef(0);
  const groupEditorOpenRef = useRef(groupEditorOpen);
  groupEditorOpenRef.current = groupEditorOpen;
  const groupEditorDirtyRef = useRef(groupEditorDirty);
  groupEditorDirtyRef.current = groupEditorDirty;
  useEffect(() => {
    if (groupEditorOpen) {
      groupEditorCloseConfirmKeyRef.current += 1;
    }
  }, [groupEditorOpen]);

  useEffect(() => {
    window.dispatchEvent(new CustomEvent('chat-v2:group-editor-state', {
      detail: {
        open: groupEditorOpen,
        mode: editingGroup ? 'edit' : 'create',
        groupName: editingGroup ? displayQuickLearningLabel(editingGroup.name) : null,
      },
    }));
  }, [editingGroup, groupEditorOpen]);

  useEffect(() => () => {
    if (groupEditorOpenRef.current) {
      window.dispatchEvent(new CustomEvent('chat-v2:group-editor-state', {
        detail: { open: false, mode: 'create', groupName: null },
      }));
    }
  }, []);

  const requestCloseGroupEditor = useCallback((options?: { force?: boolean }) => {
    if (
      options?.force !== true &&
      groupEditorDirty &&
      !unifiedConfirm(
        t('page.groupUnsavedChangesConfirm'),
        { key: `chat-group-editor-unsaved-${groupEditorCloseConfirmKeyRef.current}` },
      )
    ) {
      return false;
    }
    setGroupEditorDirty(false);
    closeGroupEditor();
    return true;
  }, [closeGroupEditor, groupEditorDirty, t]);

  const handleMobileHeaderCloseGroupEditor = useCallback(() => {
    requestCloseGroupEditor();
  }, [requestCloseGroupEditor]);

  const closeGroupEditorIfClean = useCallback(() => {
    if (groupEditorOpenRef.current && !groupEditorDirtyRef.current) {
      setGroupEditorDirty(false);
      closeGroupEditor();
    }
  }, [closeGroupEditor]);

  const createSessionAndReveal = useCallback(async (groupId?: string) => {
    closeGroupEditorIfClean();
    return createSession(groupId);
  }, [closeGroupEditorIfClean, createSession]);

  // ===== 左侧主导航栏分组操作事件监听 =====
  useEffect(() => {
    const handler = (event: Event) => {
      invalidatePendingChatGroupAction();
      const { action, groupId, group, replacingSessionId, pendingRemovalIds } = (event as CustomEvent).detail ?? {};
      switch (action) {
        case 'create-group':
          openCreateGroup();
          break;
        case 'create-session':
          closeGroupEditorIfClean();
          if (typeof replacingSessionId === 'string') {
            void replaceRemovedSession({
              isCurrent: () => currentSessionIdRef.current === replacingSessionId,
              beginWaiting: beginSessionReplacement,
              sessions: () => useSessionListStore.getState().sessions,
              pendingRemoval: new Set([replacingSessionId, ...(Array.isArray(pendingRemovalIds) ? pendingRemovalIds : [])]),
              getDraft: getOrCreateHiddenDraftSession,
              select: setCurrentSessionId,
            });
            break;
          }
          void createSession(typeof groupId === 'string' && groupId.trim() ? groupId : undefined);
          break;
        case 'rename-group':
          if (group) openRenameGroup(group);
          break;
        case 'edit-group':
          if (group) openEditGroup(group);
          break;
        case 'archive-group':
          if (group) setPendingArchiveGroup(group);
          break;
      }
    };
    window.addEventListener('modern-sidebar:group-action', handler);
    return () => window.removeEventListener('modern-sidebar:group-action', handler);
  }, [beginSessionReplacement, closeGroupEditorIfClean, createSession, getOrCreateHiddenDraftSession, openCreateGroup, openRenameGroup, openEditGroup, setCurrentSessionId, setPendingArchiveGroup]);

  useEffect(() => {
    const handler = (event: Event) => {
      const { action, session, sessionId, groupId } = (event as CustomEvent).detail ?? {};

      // 桌面 ModernSidebar 直接删除/归档/移动会话后，同步本页 sessions 状态（避免 Browser/移动列表残留）
      if ((action === 'session-deleted' || action === 'session-archived') && typeof sessionId === 'string') {
        clearLastActiveSessionIdIfMatches(sessionId, LAST_SESSION_KEY);
        setSessions((prev) => prev.filter((item) => item.id !== sessionId));
        setTotalSessionCount((prev) => (prev !== null ? Math.max(0, prev - 1) : null));
        void loadUngroupedCount();
        return;
      }
      if (action === 'session-moved' && typeof sessionId === 'string') {
        applySessionGroupUpdate(sessionId, typeof groupId === 'string' && groupId ? groupId : null);
        void loadUngroupedCount();
        return;
      }

      if (action !== 'rename-session') {
        return;
      }

      const targetSession =
        sessionsRef.current.find((item) => item.id === sessionId)
        ?? (session && typeof session.id === 'string' ? session : null);

      if (!targetSession) {
        return;
      }

      setCurrentSessionId(targetSession.id);
      setViewMode('sidebar');
      setSessionSheetOpen(false);
      startEditSession(targetSession, { stopPropagation() {} } as React.MouseEvent);
    };

    window.addEventListener('modern-sidebar:session-action', handler);
    return () => window.removeEventListener('modern-sidebar:session-action', handler);
  }, [applySessionGroupUpdate, loadUngroupedCount, setCurrentSessionId, setSessionSheetOpen, setViewMode, startEditSession]);

  // ===== 移动端右屏/子屏收口 =====
  // 沙箱工作台占据右屏时，顶栏返回箭头与手势/返回键统一走这里收回
  const mobileSandboxOpen = sandboxWorkbenchOpen && !!sandboxActiveSession;
  const closeMobileSandbox = useCallback(() => {
    closeSandboxWorkbench(sandboxOwnerKey);
    setMobileResourcePanelOpen(false);
  }, [closeSandboxWorkbench, sandboxOwnerKey, setMobileResourcePanelOpen]);
  // 右屏资源预览的来源：右屏收起状态下直接带着资源进入（聊天正文附件/徽章经
  // CHAT_OPEN_ATTACHMENT_PREVIEW 或 openResource）→ 视为"从聊天打开"；
  // 右屏已展开时在资源库列表里点开 → 视为"从资源库打开"
  const mobileOpenAppFromChatRef = useRef(false);
  // The reader remains mounted behind the conversation. Its isActive flag
  // suppresses keyboard handlers, media playback and body-level overlays.
  const mobilePreview = openApp;
  useMobileMindmapTargetLifetime(
    currentSessionId,
    isSmallScreen && mobileResourcePanelOpen && openApp?.type === 'mindmap' ? openApp.id : undefined,
  );
  const prevMobileResourcePanelOpenRef = useRef(mobileResourcePanelOpen);
  const prevOpenAppRef = useRef<OpenApp | null>(openApp);
  useEffect(() => {
    const panelWasOpen = prevMobileResourcePanelOpenRef.current;
    const hadOpenApp = prevOpenAppRef.current !== null;
    prevMobileResourcePanelOpenRef.current = mobileResourcePanelOpen;
    prevOpenAppRef.current = openApp;
    if (!mobileResourcePanelOpen || (hadOpenApp && !openApp)) {
      mobileOpenAppFromChatRef.current = false;
    } else if (!panelWasOpen) {
      mobileOpenAppFromChatRef.current = openApp !== null || pendingOpenResource !== null;
    }
  }, [mobileResourcePanelOpen, openApp, pendingOpenResource]);
  // 顶栏返回箭头：从资源库打开的预览返回上一层（资源库列表）；从聊天打开的
  // 预览与 Android 返回键（MobileSlidingLayout → onScreenPositionChange('center')）
  // 一致，直接回到对话，而不是落到用户从未进入过的资源库列表
  const closeMobileOpenApp = useCallback(() => {
    if (mobileOpenAppFromChatRef.current) {
      setMobileResourcePanelOpen(false);
    } else {
      setOpenApp(null);
    }
  }, [setOpenApp, setMobileResourcePanelOpen]);

  // ===== Android 返回键：中屏子视图（会话浏览 / 分组编辑器）逐层返回 =====
  // 左/右屏由 MobileSlidingLayout 以 overlay 优先级先行消费，这里只处理中屏内容
  const mobileCenterBackRef = useRef({ viewMode, groupEditorOpen });
  mobileCenterBackRef.current = { viewMode, groupEditorOpen };
  useEffect(() => {
    if (!isSmallScreen) return;
    return registerBackHandler(() => {
      // 页面常驻挂载：仅在 chat-v2 为当前视图时消费返回键
      if (useViewStore.getState().currentView !== 'chat-v2') return false;
      const {
        viewMode: centerMode,
        groupEditorOpen: editorOpen,
      } = mobileCenterBackRef.current;
      if (centerMode === 'browser') {
        setViewMode('sidebar');
        setSessionSheetOpen(true);
        return true;
      }
      if (editorOpen) {
        requestCloseGroupEditor();
        return true;
      }
      return false;
    }, BACK_PRIORITY.view);
  }, [isSmallScreen, requestCloseGroupEditor, setSessionSheetOpen, setViewMode]);

  const handleEarlyNewSessionIntent = useCallback(() => {
    earlyNewSessionIntentRef.current = true;
  }, []);

  // 用户手动点选会话：先作废导航握手里挂起的意图（冷启动期的自动导航
  // 不得在就绪后把用户拽回目标会话），再执行常规切换
  const setCurrentSessionIdByUser = useCallback<typeof setCurrentSessionId>((value) => {
    invalidatePendingChatNavigation();
    closeGroupEditorIfClean();
    setCurrentSessionId(value);
  }, [closeGroupEditorIfClean, setCurrentSessionId]);

  // ===== 会话项渲染 hook =====
  const {
    renderSessionItem, handleBrowserSelectSession, handleBrowserRenameSession,
  } = useSessionItemRenderer({
    editingSessionId, hoveredSessionId: null, currentSessionId, pendingDeleteSessionId, pendingArchiveSessionId,
    editingTitle, renamingSessionId, renameError, groups: visibleGroups, sessions, totalSessionCount,
    t, resetDeleteConfirmation, setCurrentSessionId: setCurrentSessionIdByUser, setHoveredSessionId: () => {},
    setEditingTitle, setPendingDeleteSessionId, setPendingArchiveSessionId, setSessions, setViewMode,
    clearDeleteConfirmTimeout, deleteConfirmTimeoutRef,
    startEditSession, saveSessionTitle, cancelEditSession,
    moveSessionToGroup, deleteSession, archiveSession, togglePinSession, formatTime,
    // B3: 移动端点会话条目后收起左抽屉并回到聊天中屏
    //（浏览视图下打开抽屉选会话也能闭环；桌面端不渲染该侧栏，空操作无副作用）
    onSessionActivated: () => {
      closeGroupEditorIfClean();
      setViewMode('sidebar');
      setSessionSheetOpen(false);
    },
  });

  const selectHistoryResult = useCallback((sessionId: string, target?: ChatSearchTarget) => {
    handleBrowserSelectSession(sessionId);
    if (target) setSearchTarget(target);
  }, [handleBrowserSelectSession]);

  // ===== 侧边栏内容 hook =====
  const { renderSessionSidebarContent, renderSessionSidebarHeader } = useSessionSidebarContent({
    searchQuery, setSearchQuery, viewMode, setViewMode, setSessionSheetOpen,
    editableGroupIds: activeGroupIds,
    onCreateGroup: openCreateGroup,
    onRenameGroup: openRenameGroup,
    onEditGroup: openEditGroup,
    // 移动侧栏自带分组归档行内确认，确认后直接执行（不再走 pendingArchiveGroup 主区确认条）
    onArchiveGroup: (group) => { void archiveGroupDirect(group); },
    isInitialLoading, sessions: sidebarVisibleSessions, visibleGroups, allGroups: groups, groupsLoaded, sessionsByGroup, ungroupedSessions,
    currentSessionId,
    hasMoreSessions, isLoadingMore,
    t,
    resetDeleteConfirmation,
    createSession: createSessionAndReveal, loadMoreSessions,
    renderSessionItem,
    // 会话拖入分组（dnd-kit DnD；handleDragEnd 识别 session-group:/session-ungrouped）
    onSessionDragEnd: handleDragEnd,
  });

  const showAttachment = useCallback(() => {
    if (sandboxWorkbenchOpen) closeSandboxWorkbench(sandboxOwnerKey);
    if (!isSmallScreen) setAttachmentPreviewOpen(true);
  }, [sandboxWorkbenchOpen, closeSandboxWorkbench, sandboxOwnerKey, isSmallScreen, setAttachmentPreviewOpen]);

  const handleOpenApp = useCallback((item: ResourceListItem) => {
    console.log('[ChatV2Page] handleOpenApp:', item);
    setOpenApp({
      type: item.type,
      id: item.id,
      title: item.title,
      filePath: item.path,
    });
    // A file opened from the conversation's resource browser uses the same reader as an attachment.
    if (allowReadingLayout && !isSmallScreen && isReadingResource(item.type)) {
      showAttachment();
    } else if (sandboxWorkbenchOpen) {
      closeSandboxWorkbench(sandboxOwnerKey);
    }
  }, [allowReadingLayout, isSmallScreen, showAttachment, sandboxWorkbenchOpen, closeSandboxWorkbench, sandboxOwnerKey, setOpenApp]);
  
  // ★ 关闭应用面板
  const handleCloseApp = useCallback(() => {
    setReadingLayoutRequested(false);
    setFocusRequested(false);
    setOpenApp(null);
    setAttachmentPreviewOpen(false);
  }, [setOpenApp, setAttachmentPreviewOpen]);

  const handleCloseSandbox = useCallback(() => {
    setReadingLayoutRequested(false);
    setAttachmentPreviewOpen(!!openApp && !isSmallScreen);
    setCanvasSidebarOpen(false);
    setMobileResourcePanelOpen(!!openApp && isSmallScreen);
  }, [openApp, isSmallScreen, setCanvasSidebarOpen, setMobileResourcePanelOpen, setAttachmentPreviewOpen]);
  const desktopSecondaryPanelMode: DesktopSecondaryPanelMode | null = sandboxWorkbenchOpen && sandboxActiveSession
    ? 'sandbox'
    : attachmentPreviewOpen && openApp
      ? 'attachment'
      : canvasSidebarOpen
        ? 'canvas'
        : null;
  const desktopSecondaryPanelOpen = !isSmallScreen && desktopSecondaryPanelMode !== null;
  // Eligibility uses the whole window: collapsing the navigation frees its width.
  const hasReadingDocument = allowReadingLayout && !isSmallScreen
    && desktopSecondaryPanelMode === 'attachment' && !!openApp && isReadingResource(openApp.type);
  const readingLayoutAvailable = hasReadingDocument && readingViewportWideEnough;
  // The navigation may leave less than two usable panes even on a tablet.
  // Fit the reader to that space without changing the user's focus preference.
  const compactReader = desktopContent.width > 0 && desktopContent.width < MIN_CHAT_SPLIT_WIDTH;
  const readerFullView = (focusRequested || compactReader) && desktopSecondaryPanelMode === 'attachment' && !isSmallScreen;
  const readingLayoutActive = readingLayoutAvailable && readingLayoutRequested && !readerFullView
    && globalLeftPanelCollapsed && desktopContent.fillsShell && desktopContent.width >= MIN_READING_LAYOUT_WIDTH;
  const readingChatWidth = getChatReadingWidth(desktopContent.width, preferredReadingChatWidth);

  useLayoutEffect(() => {
    const changed = previousReadingLayoutRef.current !== readingLayoutActive;
    previousReadingLayoutRef.current = readingLayoutActive;
    const chat = desktopChatPaneRef.current;
    const documentPane = desktopDocumentPaneRef.current;
    if (!changed || !hasReadingDocument || reduceReadingMotion || !chat || !documentPane || !chat.animate) return;

    // Animate on the compositor after layout. Keeping widths out of the animation
    // avoids rerendering the PDF at a different scale on every frame.
    const style = getComputedStyle(chat);
    const time = style.getPropertyValue('--chat-motion-base').trim();
    const duration = parseFloat(time) * (time.endsWith('ms') ? 1 : 1000);
    if (duration === 0) return;
    const options = {
      duration: Number.isFinite(duration) ? duration : DESKTOP_SECONDARY_PANEL_TRANSITION_MS,
      easing: style.getPropertyValue('--chat-motion-ease').trim() || 'cubic-bezier(0.22, 1, 0.36, 1)',
    };
    const distance = readingLayoutActive ? 32 : -32;
    const enter = (pane: HTMLElement, x: number) => pane.animate(
      [{ translate: `${x}px 0`, opacity: 0.7 }, { translate: '0 0', opacity: 1 }],
      options,
    );
    const chatAnimation = enter(chat, -distance);
    const documentAnimation = enter(documentPane, distance);
    return () => {
      chatAnimation.cancel();
      documentAnimation.cancel();
    };
  }, [hasReadingDocument, readingLayoutActive, reduceReadingMotion]);

  useLayoutEffect(() => {
    // Expanding the sidebar leaves reading mode, even if it is opened while the window is narrow.
    if (readingLayoutRequested && !globalLeftPanelCollapsed) setReadingLayoutRequested(false);
  }, [readingLayoutRequested, globalLeftPanelCollapsed]);

  const toggleReadingLayout = useCallback(() => {
    if (!readingLayoutRequested && !useUIStore.getState().leftPanelCollapsed) {
      useUIStore.getState().setLeftPanelCollapsed(true);
    }
    setReadingLayoutRequested(!readingLayoutRequested);
  }, [readingLayoutRequested]);
  const desktopSecondaryPanelSnapshotApp = desktopSecondaryPanelMode === 'attachment'
    ? openApp
    : desktopSecondaryPanelSnapshot?.mode === 'attachment'
      ? desktopSecondaryPanelSnapshot.openApp
      : null;
  const desktopSecondaryPanelSnapshotMode = desktopSecondaryPanelMode ?? desktopSecondaryPanelSnapshot?.mode ?? null;
  const narrowDesktopOverlay = !isSmallScreen
    && !readingLayoutActive
    && desktopContent.width > 0
    && desktopContent.width < MIN_CHAT_SPLIT_WIDTH;
  const sandboxFullView = !isSmallScreen && desktopSecondaryPanelSnapshotMode === 'sandbox'
    && (narrowDesktopOverlay || sandboxFullViewRequested);
  const secondaryOverlay = narrowDesktopOverlay || sandboxFullView || readerFullView;
  const fullView = sandboxFullView || readerFullView;
  useEffect(() => {
    if (!readerFullView || isSuspended) return;
    return addTypedEventListener('keydown', (_detail, raw) => {
      const event = raw as unknown as KeyboardEvent;
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      setFocusRequested(false);
      if (compactReader) {
        setAttachmentPreviewOpen(false);
        setCanvasSidebarOpen(false);
      }
    });
  }, [readerFullView, compactReader, isSuspended, setAttachmentPreviewOpen, setCanvasSidebarOpen]);
  const toggleSandboxFullView = useCallback(() => setSandboxFullViewRequested(value => !value), []);
  const canvasWidth = getChatSecondaryWidth(desktopContent.width, preferredCanvasWidth);
  // Use one layout measurement for the header and body. Container units in a
  // titlebar portal resolve against a different ancestor than the document.
  const desktopSecondaryPanelWidth = desktopSecondaryPanelSnapshotMode === 'sandbox'
    ? canvasWidth
    : narrowDesktopOverlay ? Math.min(380, desktopContent.width * 0.88)
      : desktopSecondaryPanelSnapshotMode === 'attachment' ? canvasWidth : getChatSecondaryWidth(desktopContent.width);
  const readerWidth = readerFullView ? desktopContent.width : readingLayoutActive
    ? desktopContent.width - readingChatWidth - READING_DIVIDER_WIDTH : desktopSecondaryPanelWidth;
  const canCompare = !isSmallScreen && readerWidth >= MIN_CHAT_SPLIT_WIDTH;
  useLayoutEffect(() => {
    if (splitView && !canCompare && desktopSecondaryPanelOpen && desktopContent.width > 0) splitReader(null);
  }, [splitView, splitReader, canCompare, desktopSecondaryPanelOpen, desktopContent.width]);
  // Compact workbench windows reserve both ends of their title bar for window
  // controls. A document drawer can be wider than the remaining title bar.
  const inlineDocumentTools = !!titlebarTarget && !breakpoint.isSm && desktopSecondaryPanelSnapshotMode !== 'sandbox';
  const hasPanelToolbar = !!panelTarget && !isSmallScreen && !readingLayoutActive && !inlineDocumentTools;
  const panelExpanded = isSmallScreen ? mobileSandboxOpen || mobileResourcePanelOpen : desktopSecondaryPanelOpen;
  const toggleRightPanel = () => {
    if (isSmallScreen) {
      setSessionSheetOpen(false);
      if (mobileSandboxOpen) closeMobileSandbox();
      else if (mobileResourcePanelOpen) setMobileResourcePanelOpen(false);
      else if (sandboxActiveSession && !openApp) openSandboxWorkbench(sandboxOwnerKey);
      else setMobileResourcePanelOpen(true);
      return;
    }
    if (desktopSecondaryPanelOpen) {
      reopenLibrary.current = canvasSidebarOpen && !sandboxWorkbenchOpen;
      setFocusRequested(false);
      setReadingLayoutRequested(false);
      if (sandboxWorkbenchOpen) closeSandboxWorkbench(sandboxOwnerKey);
      if (attachmentPreviewOpen) setAttachmentPreviewOpen(false);
      if (canvasSidebarOpen) toggleCanvasSidebar();
    } else if (reopenLibrary.current) {
      toggleCanvasSidebar();
      if (openApp && allowReadingLayout && isReadingResource(openApp.type)) setAttachmentPreviewOpen(true);
    } else if (openApp) {
      setAttachmentPreviewOpen(true);
    } else if (sandboxActiveSession) {
      openSandboxWorkbench(sandboxOwnerKey);
    } else {
      toggleCanvasSidebar();
    }
  };

  // ===== 页面事件 hook =====
  useChatPageEvents({
    notesContext: null, t, loadSessions, isInitialLoading, currentSessionId,
    selectionEpochRef,
    createSession, createAnalysisSession,
    setSessions, setCurrentSessionId,
    canvasSidebarOpen, toggleCanvasSidebar, setPendingOpenResource,
    setOpenApp, isSmallScreen, setMobileResourcePanelOpen,
    toggleRightPanel, showAttachment,
    sidebarCollapsed, handleSidebarCollapsedChange,
    onEarlyNewSessionIntent: handleEarlyNewSessionIntent,
    onBeforeSessionReveal: closeGroupEditorIfClean,
  });

  useLayoutEffect(() => {
    if (desktopChatPaneRef.current) desktopChatPaneRef.current.inert = fullView && desktopSecondaryPanelOpen;
    if (desktopDocumentPaneRef.current) desktopDocumentPaneRef.current.inert = !desktopSecondaryPanelOpen;
  }, [fullView, desktopSecondaryPanelOpen]);

  useEffect(() => {
    if (!sandboxWorkbenchOpen) setSandboxFullViewRequested(false);
  }, [sandboxWorkbenchOpen]);

  useEffect(() => {
    if (isSmallScreen) {
      setDesktopSecondaryPanelSnapshot(null);
      return;
    }

    if (desktopSecondaryPanelMode) {
      // ★ 内容相同则跳过 set：避免每次 set 新对象字面量触发
      //   「状态变化 → 重渲染 → effect 重跑 → 又 set 新对象」的自续循环
      const nextOpenApp = desktopSecondaryPanelMode === 'attachment' ? openApp : null;
      if (
        desktopSecondaryPanelSnapshot?.mode === desktopSecondaryPanelMode &&
        desktopSecondaryPanelSnapshot.openApp === nextOpenApp
      ) {
        return;
      }
      setDesktopSecondaryPanelSnapshot({
        mode: desktopSecondaryPanelMode,
        openApp: nextOpenApp,
      });
      return;
    }

    if (!desktopSecondaryPanelSnapshot || (openApp && desktopSecondaryPanelSnapshot.mode === 'attachment')) {
      return;
    }

    const timer = window.setTimeout(() => {
      setDesktopSecondaryPanelSnapshot(null);
    }, DESKTOP_SECONDARY_PANEL_TRANSITION_MS);

    return () => window.clearTimeout(timer);
  }, [desktopSecondaryPanelMode, desktopSecondaryPanelSnapshot, isSmallScreen, openApp]);

  const desktopSecondaryPanelShouldRender = !isSmallScreen &&
    (desktopSecondaryPanelSnapshotMode !== null || reader.mountedTabs.length > 0);
  const desktopSecondaryPanelShellClassName = cn(
    'h-full overflow-hidden will-change-transform transition-[transform,opacity] duration-[var(--chat-motion-base,200ms)] motion-reduce:transition-none',
    desktopSecondaryPanelOpen ? 'translate-x-0 opacity-100' : 'pointer-events-none translate-x-full opacity-0'
  );

  const renderDesktopSecondaryPanel = (options?: { mode?: DesktopSecondaryPanelMode | null; openApp?: OpenApp | null }) => {
    const panelMode = options?.mode ?? desktopSecondaryPanelMode;
    const panelOpenApp = options?.openApp ?? openApp;

    const inCanvas = panelMode === 'sandbox';
    const browsing = panelMode === 'canvas';
    const readerShowing = !!panelOpenApp && !inCanvas && !!panelMode;
    const content = () => {
      if (panelMode === 'attachment' && panelOpenApp) {
        return renderOpenAppPanel({ openAppOverride: panelOpenApp });
      }
      return renderOpenAppPanel({ behindCanvas: !readerShowing });
    };
    // One surface per task. Keep both the directory and reader alive when
    // navigating back, without nesting a second file browser inside the pane.
    return (
      <>
        {(browsing || canvasSidebarOpen) && (
          <div className="h-full" hidden={!browsing || !!openApp}>
            <LearningHubSidebar
              mode="canvas"
              hostId={FINDER_HOST_IDS.canvas}
              sessionActive={canvasSidebarOpen && browsing && !openApp}
              commandsEnabled={false}
              toolbarHost={hasPanelToolbar && !openApp ? toolbarHost : undefined}
              onClose={panelTarget ? undefined : toggleCanvasSidebar}
              onOpenApp={handleOpenApp}
              className="h-full"
            />
          </div>
        )}
        <div className="h-full" hidden={!readerShowing}>{content()}</div>
        {inCanvas && sandboxActiveSession && (
          <SandboxWorkbenchSurface
            embedded
            className="h-full"
            toolbarHost={hasPanelToolbar ? toolbarHost : undefined}
            leadingAction={openApp && (
              <DsButton size="icon" iconOnly variant="ghost" className="pointer-events-auto h-7 w-7 shrink-0"
                data-wb-no-drag="" onClick={showAttachment} title={openApp.title} aria-label={openApp.title}>
                <CaretLeft size={15} />
              </DsButton>
            )}
            scrollPosition={canvasScroll}
            fullView={sandboxFullView}
            onToggleFullView={narrowDesktopOverlay ? undefined : toggleSandboxFullView}
            onClose={handleCloseSandbox}
            ownerKey={sandboxOwnerKey}
          />
        )}
      </>
    );
  };

  useEffect(() => {
    if (!sandboxActiveSession || !sandboxWorkbenchOpen) {
      return;
    }

    setReadingLayoutRequested(false);
    setFocusRequested(false);
    setAttachmentPreviewOpen(false);
    setCanvasSidebarOpen(false);
    setMobileResourcePanelOpen(true);
  }, [sandboxActiveSession, sandboxWorkbenchOpen, setCanvasSidebarOpen, setMobileResourcePanelOpen, setAttachmentPreviewOpen]);

  const navigateToShellView = useCallback((view: 'learning-hub' | 'skills-management' | 'settings') => {
    window.dispatchEvent(new CustomEvent('NAVIGATE_TO_VIEW', { detail: { view } }));
  }, []);

  // ★ 在学习中心打开当前资源（跳转到完整页面）
  const handleOpenInLearningHub = useCallback(() => {
    if (!openApp) return;
    const { type, id, title } = openApp;
    const dstuPath = openApp.filePath || (id.startsWith('/') ? id : `/${id}`);

    const openEvent = getOfficialResourceTypeUi(type)?.chatOpenEvent;
    if (openEvent) {
      const detailKey = openEvent === 'navigateToExamSheet'
        ? 'sessionId'
        : openEvent === 'navigateToNote'
          ? 'noteId'
          : openEvent === 'navigateToEssay'
            ? 'essayId'
            : 'translationId';
      window.dispatchEvent(new CustomEvent(openEvent, {
        detail: { [detailKey]: id, ...(detailKey === 'sessionId' || detailKey === 'noteId' ? {} : { title }) },
      }));
    } else {
      window.dispatchEvent(new CustomEvent('NAVIGATE_TO_VIEW', {
        detail: { view: 'learning-hub', openResource: dstuPath },
      }));
    }
    handleCloseApp();
    setMobileResourcePanelOpen(false);
  }, [openApp, handleCloseApp, setMobileResourcePanelOpen]);

  // 移动端右屏资源预览顶栏「在学习中心打开」：挂载期间写入桥接句柄
  //（与 groupEditorSubmitRef 同模式，见 useChatPageLayout）
  useEffect(() => {
    openAppInLearningHubRef.current = handleOpenInLearningHub;
    return () => {
      openAppInLearningHubRef.current = null;
    };
  }, [handleOpenInLearningHub]);


  // ===== 页面布局 hook =====
  useChatPageLayout({
    currentSession, currentSessionId, expandGroup, currentSessionHasMessages,
    viewMode, sessionSheetOpen, t, sessionCount: sessions.length,
    createSession, isLoading,
    mobileResourcePanelOpen, finderBreadcrumbs, finderJumpToBreadcrumb,
    setMobileResourcePanelOpen, setSessionSheetOpen, setViewMode,
    mobileSandboxOpen, closeMobileSandbox, sandboxOwnerKey,
    setReaderTitleHost: setMobileTitleHost,
    openAppTitle: openApp ? (openApp.title ?? '') : null,
    closeMobileOpenApp,
    groupEditorOpen,
    groupEditorMode: editingGroup ? 'edit' : 'create',
    editingGroupName: editingGroup ? displayQuickLearningLabel(editingGroup.name) : null,
    currentSessionGroupName,
    isSmallScreen,
    closeGroupEditor: handleMobileHeaderCloseGroupEditor,
    resourceMultiSelectActive,
    resourceMultiSelectToggleRef,
  });

  const returnToMessage = useCallback(async (messageId: string, windowId = openApp?.sourceWindowId) => {
    const sessionId = currentSessionIdRef.current;
    if (!sessionId) return;
    setFocusRequested(false);
    setReadingLayoutRequested(false);
    setSandboxFullViewRequested(false);
    if (sandboxWorkbenchOpen && (isSmallScreen || narrowDesktopOverlay)) closeSandboxWorkbench(sandboxOwnerKey);
    if (isSmallScreen) setMobileResourcePanelOpen(false);
    else if (narrowDesktopOverlay) {
      setAttachmentPreviewOpen(false);
      setCanvasSidebarOpen(false);
    }
    const handle = getChatMessageListScrollHandle(sessionId, windowId);
    const result = await handle?.scrollToMessage(messageId).catch(() => null);
    if (sessionId !== currentSessionIdRef.current) return;
    if (result?.status !== 'scrolled') {
      showGlobalNotification('warning', t('page.sourceMessageUnavailable'));
      return;
    }
    const { agentFlash } = await import('@/shared/utils/agentFlash');
    if (sessionId === currentSessionIdRef.current) {
      agentFlash('chat', messageId, { scroll: false, scope: result.element?.parentElement });
    }
  }, [isSmallScreen, narrowDesktopOverlay, openApp?.sourceWindowId, sandboxWorkbenchOpen, closeSandboxWorkbench,
    sandboxOwnerKey, setCanvasSidebarOpen, setMobileResourcePanelOpen, t, setAttachmentPreviewOpen]);

  /** 面板工具栏里的笔记页面级操作位（见 NotesChromeSlotContext）：与面板标题合为一行 */
  const [panelNotesChromeSlot, setPanelNotesChromeSlot] = useState<HTMLDivElement | null>(null);

  const currentReaderTabs = useRef(reader.tabs);
  currentReaderTabs.current = reader.tabs;
  const closeReaderTab = useCallback(async (id: string) => {
    const tab = currentReaderTabs.current.find(item => item.tabId === id);
    if (!tab || !await confirmTabClose(tab)) return;
    const tabs = currentReaderTabs.current;
    if (!tabs.some(item => item.tabId === id)) return;
    closeTabById(id);
    if (tabs.length === 1) {
      if (isSmallScreen) closeMobileOpenApp();
      else handleCloseApp();
    }
  }, [closeTabById, isSmallScreen, closeMobileOpenApp, handleCloseApp]);

  const showLibrary = useCallback(() => {
    handleCloseApp();
    if (isSmallScreen) setMobileResourcePanelOpen(true);
    else if (!canvasSidebarOpen) toggleCanvasSidebar();
  }, [handleCloseApp, isSmallScreen, canvasSidebarOpen, toggleCanvasSidebar, setMobileResourcePanelOpen]);

  const readerProps = {
    reader, mobile: isSmallScreen, compare: canCompare, focus: readerFullView,
    readAlong: readingLayoutActive, onClose: closeReaderTab,
    sessionId: currentSessionId && !isLocalDraftPlaceholder(currentSessionId) ? currentSessionId : undefined,
  };
  const renderOpenAppPanel = (
    options?: { fullScreen?: boolean; behindCanvas?: boolean; openAppOverride?: OpenApp | null }
  ) => {
    const panelOpenApp = options?.openAppOverride ?? openApp ?? reader.mountedTabs[0];
    if (!panelOpenApp) return null;
    const host = options?.fullScreen ? mobileTitleHost : hasPanelToolbar && !options?.behindCanvas ? toolbarHost : null;
    const toolbar = (
      <div
        data-chat-document={panelOpenApp.type}
        className={cn(
          'notes-tabbar-host items-center justify-between shrink-0',
          host ? 'flex h-full w-full gap-1 pl-2' : 'study-shell-toolbar flex px-3 py-2 border-b',
          options?.fullScreen && '!pl-0',
        )}
      >
        <ChatReaderHeader
          {...readerProps}
          fileIcon={getAppIcon(panelOpenApp.type)} openIcon={ArrowSquareOut}
          notesSlot={setPanelNotesChromeSlot}
          toggleFocus={!isSmallScreen && !compactReader && desktopSecondaryPanelMode === 'attachment' ? () => setFocusRequested(v => !v) : undefined}
          toggleReading={readingLayoutAvailable ? toggleReadingLayout : undefined}
          openCanvas={sandboxActiveSession ? () => openSandboxWorkbench(sandboxOwnerKey) : undefined}
          canvasTitle={sandboxActiveSession?.title || 'HTML'}
          showLibrary={showLibrary} openInHub={handleOpenInLearningHub} returnToMessage={returnToMessage}
        />
      </div>
    );
    return (
      <div className="flex h-full min-h-0 flex-col">
        {host ? createPortal(toolbar, host) : !options?.fullScreen && !hasPanelToolbar && toolbar}
        <div ref={attachReader} className="min-h-0 flex-1 overflow-hidden" />
      </div>
    );
  };

  // ★ 处理从 openResource 触发的待打开资源
  // 简化逻辑：直接调用 handleOpenApp，不再通过事件传递
  useEffect(() => {
    const resourcePanelReady = isSmallScreen ? mobileResourcePanelOpen : canvasSidebarOpen;
    if (pendingOpenResource && resourcePanelReady) {
      // 侧边栏已打开，直接设置 openApp
      handleOpenApp(pendingOpenResource);
      setPendingOpenResource(null);
    }
  }, [pendingOpenResource, canvasSidebarOpen, mobileResourcePanelOpen, isSmallScreen, handleOpenApp]);

  // ===== 无会话空状态 / 首屏加载态（统一在主内容槽内联渲染，不用模态） =====
  const localPlaceholder = isLocalDraftPlaceholder(currentSessionId);
  const renderNoSessionState = () => {
    if (isInitialLoading) {
      // 首次加载：延迟淡入的安静指示（chat-loading-shell-defer 自带 150ms 延迟，避免闪烁）
      return (
        <div className="chat-loading-shell-defer flex flex-1 items-center justify-center" role="status" aria-live="polite">
          <div className="flex items-center gap-2 text-muted-foreground">
            <CircleNotch size={16} className="animate-spin" aria-hidden="true" />
            <span className="text-sm">{t('page.loading')}</span>
          </div>
        </div>
      );
    }
    // 加载完成仍无会话（自动创建失败等）：与会话内空态共用 ThreadEmptyStateShell
    // 统一内容模型（品牌 → 标题 → 描述 → CTA → hint）
    return (
      <CustomScrollArea
        data-slot="chat-page-empty-state"
        className="chat-thread-enter min-h-0 flex-1"
        viewportClassName="px-6 py-8"
      >
        <div className="flex min-h-full items-center justify-center">
          <ThreadEmptyStateShell
            title={t(localPlaceholder ? 'page.emptyPage.unavailable' : 'page.welcome')}
            brandIcon={<DeepStudentMark className="h-9 w-9 text-muted-foreground/80" />}
            brandIconClassName="border-0 bg-transparent shadow-none"
            description={t(localPlaceholder ? 'page.emptyPage.retryDescription' : 'page.emptyPage.subtitle')}
            hint={isSmallScreen || localPlaceholder ? undefined : t('page.emptyPage.hint')}
            actions={
              <>
                <DsButton variant="primary" size="sm" disabled={isLoading} aria-busy={isLoading} onClick={() => void createSession()}>
                  {isLoading ? <CircleNotch size={14} className="animate-spin" aria-hidden /> : !localPlaceholder && <Plus size={14} />}
                  {t(localPlaceholder ? 'error.retry' : 'page.newChat')}
                </DsButton>
                {isSmallScreen && <MobileNoteActions />}
                {!isSmallScreen && sessions.length > 0 && (
                  <DsButton variant="outline" size="sm" onClick={() => setViewMode('browser')}>
                    <SquaresFour size={14} />
                    {t('browser.title')}
                  </DsButton>
                )}
              </>
            }
          />
        </div>
      </CustomScrollArea>
    );
  };

  // ===== 归档分组内联确认条（替代模态确认框；Esc 取消，取消键自动聚焦） =====
  const renderArchiveConfirmBar = () => pendingArchiveGroup ? (
    <div
      role="alertdialog"
      aria-label={t('page.archiveGroupTitle')}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          setPendingArchiveGroup(null);
        }
      }}
      className="chat-thread-enter z-30 mx-3 mt-3 flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-[var(--radius-shell-control)] border border-warning/40 bg-warning/10 px-3 py-2 shadow-[var(--shadow-shell-soft)]"
    >
      <Warning size={16} weight="fill" className="shrink-0 text-warning" aria-hidden="true" />
      <p className="min-w-0 flex-1 text-sm leading-snug text-foreground">
        {t('page.archiveGroupDesc', { name: pendingArchiveGroup.name })}
      </p>
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        <DsButton
          variant="ghost"
          size="sm"
          autoFocus
          onClick={() => setPendingArchiveGroup(null)}
        >
          {t('common:cancel')}
        </DsButton>
        <DsButton variant="warning" size="sm" onClick={() => void confirmArchiveGroup()}>
          {t('page.archiveGroupConfirm')}
        </DsButton>
      </div>
    </div>
  ) : null;

  // ★ 监听附件预览事件，在右侧面板打开附件
  // 使用独立的附件预览状态，不依赖于 NotesContext
  const renderMainContent = () => (
    <div className="flex h-full min-h-0 flex-col overflow-hidden relative">
      {renderArchiveConfirmBar()}
      {/* 使用 currentSessionId 作为主要判断条件，选中会话时立即显示内容 */}
      {viewMode === 'browser' && !isSmallScreen ? (
        <SessionBrowser
          sessions={sessionsForBrowser}
          groups={browserGroups}
          isLoading={isLoading}
          onSelectSession={selectHistoryResult}
          onDeleteSession={deleteSession}
          onCreateSession={() => {
            setViewMode('sidebar');
            void createSession();
          }}
          onRenameSession={handleBrowserRenameSession}
          hideCreateAction={!sidebarCollapsed}
          className="h-full flex-1"
        />
      ) : groupEditorOpen ? (
        <GroupEditorPanel
          mode={editingGroup ? 'edit' : 'create'}
          initial={editingGroup}
          autoFocusField={groupEditorAutoFocusField}
          onSubmit={handleSubmitGroup}
          onClose={requestCloseGroupEditor}
          onDirtyChange={setGroupEditorDirty}
          onArchive={editingGroup ? () => {
            setPendingArchiveGroup(editingGroup);
            closeGroupEditor();
          } : undefined}
          onMobileBrowse={isSmallScreen ? (addResource, currentIds) => {
            groupPickerAddRef.current = addResource;
            setGroupPinnedIds(new Set(currentIds));
            // 清掉残留的资源预览，确保右屏展示的是资源库选择列表
            setOpenApp(null);
            setMobileResourcePanelOpen(true);
          } : undefined}
        />
      ) : currentSessionId && !localPlaceholder ? (
        <ChatContainer
          sessionId={currentSessionId}
          sessionPending={isLoading}
          searchTarget={searchTarget}
          className="flex-1 h-full"
          emptyStateGroupName={currentSessionGroupName}
          onViewAgentSession={handleViewAgentSession}
        />
      ) : (
        renderNoSessionState()
      )}
    </div>
  );

  // Keep both DOM nodes in place: moving a scroll container resets its scroll offset.
  const desktopChatPane = !isSmallScreen && (
    <div
      key="conversation"
      ref={desktopChatPaneRef}
      data-testid="chat-conversation-pane"
      className={cn('isolate h-full min-h-0 min-w-0', readingLayoutActive ? 'order-3 shrink-0' : 'flex-1')}
      style={readingLayoutActive
        ? { width: readingChatWidth }
        // Keep the hidden thread at the split width so wrapping and scroll positions survive restore.
        : fullView && !narrowDesktopOverlay
          ? { marginInlineEnd: desktopSecondaryPanelWidth }
          : undefined}
    >
      {renderMainContent()}
    </div>
  );
  const desktopDocumentPane = desktopSecondaryPanelShouldRender && (
    <div
      key="secondary"
      ref={desktopDocumentPaneRef}
      data-testid="chat-secondary-pane"
      data-overlay-drawer={secondaryOverlay ? 'true' : undefined}
      data-sandbox-full-view={sandboxFullView || undefined}
      data-reader-full-view={readerFullView || undefined}
      className={cn(
        'h-full min-w-0 overflow-hidden bg-background',
        readingLayoutActive
          ? 'order-1 flex-1'
          : secondaryOverlay
            ? cn(
                fullView
                  ? 'absolute inset-0 z-20'
                  : 'absolute inset-y-0 right-0 z-20 border-l border-[color:var(--shell-inspector-border)] shadow-[-12px_0_32px_hsl(var(--shadow-base)/0.14)]',
                // A parked reader keeps its dimensions, but its opaque shell,
                // border and shadow must not obscure the conversation.
                !desktopSecondaryPanelOpen && 'invisible',
                !desktopSecondaryPanelOpen && 'pointer-events-none',
              )
            : 'shrink-0 border-l border-[color:var(--shell-inspector-border)]',
      )}
      style={readingLayoutActive || sandboxFullView ? undefined : {
        width: desktopSecondaryPanelOpen || narrowDesktopOverlay ? desktopSecondaryPanelWidth : 0,
        minWidth: readerFullView ? '100%' : undefined,
        transitionTimingFunction: DESKTOP_SECONDARY_PANEL_EASING,
      }}
    >
      <div
        className={cn(
          'h-full min-w-0',
          readingLayoutActive
            ? 'w-full'
            : secondaryOverlay
              ? cn('w-full', desktopSecondaryPanelShellClassName)
              : desktopSecondaryPanelShellClassName,
        )}
        style={
          readingLayoutActive
            ? undefined
            : secondaryOverlay
              ? { transitionTimingFunction: DESKTOP_SECONDARY_PANEL_EASING }
              : {
                  width: desktopSecondaryPanelWidth,
                  transitionTimingFunction: DESKTOP_SECONDARY_PANEL_EASING,
                }
        }
      >
        {renderDesktopSecondaryPanel({
          mode: desktopSecondaryPanelSnapshotMode,
          openApp: desktopSecondaryPanelSnapshotApp,
        })}
      </div>
    </div>
  );
  const paneDivider = readingLayoutActive ? (
    <ChatReadingResizeHandle
      key="reading-divider"
      label={t('page.resizeReadingLayout')}
      totalWidth={desktopContent.width}
      layout="reading"
      rightWidth={readingChatWidth}
      onResize={setPreferredReadingChatWidth}
    />
  ) : (desktopSecondaryPanelMode === 'sandbox' || desktopSecondaryPanelMode === 'attachment') && !secondaryOverlay && desktopContent.width > MIN_CHAT_SPLIT_WIDTH && (
    <ChatReadingResizeHandle
      key="canvas-divider"
      label={t('page.resizeCanvasLayout')}
      totalWidth={desktopContent.width}
      layout="canvas"
      rightWidth={canvasWidth}
      onResize={setPreferredCanvasWidth}
    />
  );

  const handleMobileDrawerAppNavigate = useCallback((view: CurrentView) => (
    navigateFromChatMobileDrawer(view, {
      closeDrawer: () => setSessionSheetOpen(false),
      focusChat: () => setViewMode('sidebar'),
    })
  ), [setViewMode]);

  return (
    <StreamPreferencesProvider preset={streamPreset} mode="blocked" suspended={isSuspended}>
      <div className={cn(
        "study-shell-page chat-v2 absolute inset-0 flex overflow-hidden",
        isSmallScreen && "flex-col"
      )}
        data-wb-chat-session={currentSessionId ?? undefined}
        data-sandbox-owner-key={sandboxOwnerKey}
        onPointerDownCapture={handleSandboxOwnerActivation}
        onFocusCapture={handleSandboxOwnerActivation}
      >
      <KbScopePickerHost />
      {/* 页面级错误隔离：SessionBrowser / GroupEditor / 次级面板等线程外区域的
          运行时错误在此兜底，避免打穿到 App ViewLayer 白屏整页。
          resetKey：切换会话时自动清除错误态并 remount 子树 */}
      <ChatErrorBoundary className="flex-1" resetKey={currentSessionId}>
      {/* ===== 移动端布局：DeepSeek 风格推拉式侧边栏 ===== */}
      {isSmallScreen ? (
        <MobileAppNavigationProvider navigate={handleMobileDrawerAppNavigate}>
        <MobileSlidingLayout
          className="flex-1"
          drawerHeader={renderSessionSidebarHeader()}
          sidebar={
            <div className="min-h-0">
              {renderSessionSidebarContent({ unifiedMobileDrawer: true, mobileDrawerHeader: 'fixed' })}
            </div>
          }
          rightPanel={
            <div
              className="study-shell-panel h-full flex flex-col !border-0 !shadow-none"
              style={{
                paddingBottom: 'var(--android-safe-area-bottom, env(safe-area-inset-bottom, 0px))',
              }}
            >
              {sandboxWorkbenchOpen && sandboxActiveSession && (
                <SandboxWorkbenchSurface
                  embedded
                  // 移动端右屏已有统一顶栏（useChatPageLayout 的 mobileSandboxOpen
                  // 分支，含刷新/检查器动作），再画 SandboxToolbar 会形成双顶栏
                  //（与 SandboxWorkbenchPage 独立视图的小屏处理对齐）
                  hideToolbar
                  hideInspectorToggle
                  className="h-full"
                  onClose={handleCloseSandbox}
                  ownerKey={sandboxOwnerKey}
                />
              )}
              <div className="h-full min-h-0" hidden={!mobilePreview || mobileSandboxOpen}>
                {renderOpenAppPanel({
                  fullScreen: true,
                  openAppOverride: mobilePreview,
                })}
              </div>
              {!mobilePreview && !mobileSandboxOpen && (
                <LearningHubSidebar
                  mode="canvas"
                  hostId={FINDER_HOST_IDS.canvasMobile}
                  sessionActive={mobileResourcePanelOpen}
                  commandsEnabled={false}
                  onClose={() => setMobileResourcePanelOpen(false)}
                  onMultiSelectModeChange={setResourceMultiSelectActive}
                  multiSelectToggleRef={resourceMultiSelectToggleRef}
                  onOpenApp={(item) => {
                    if (groupPickerAddRef.current) {
                      const result = groupPickerAddRef.current(item.id);
                      if (result === 'added') {
                        setGroupPinnedIds(prev => new Set([...prev, item.id]));
                      } else if (result === 'removed') {
                        setGroupPinnedIds(prev => {
                          const next = new Set(prev);
                          next.delete(item.id);
                          return next;
                        });
                      }
                      return;
                    }
                    handleOpenApp(item);
                  }}
                  highlightedIds={groupPickerAddRef.current ? groupPinnedIds : undefined}
                  className="h-full"
                  hideToolbarAndNav
                />
              )}
            </div>
          }
          screenPosition={
            sandboxWorkbenchOpen || mobileResourcePanelOpen ? 'right' :
            sessionSheetOpen ? 'left' : 'center'
          }
          onScreenPositionChange={(pos: ScreenPosition) => {
            setSessionSheetOpen(pos === 'left');
            setMobileResourcePanelOpen(pos === 'right');
            if (pos !== 'right' && sandboxWorkbenchOpen) {
              closeSandboxWorkbench(sandboxOwnerKey);
            }
          }}
          rightPanelEnabled={true}
          sidebarWidth="auto"
          showSidebarAppNavigation
          showContentOverlay
          enableGesture={true}
          edgeWidth={20}
          threshold={0.3}
        >
          {/* 移动端：会话浏览作为主内容区域的一部分，直接切换 */}
          <div className="relative flex h-full flex-col">
            {viewMode === 'browser' && renderArchiveConfirmBar()}
            {viewMode === 'browser' ? (
              <SessionBrowser
                sessions={sessionsForBrowser}
                groups={browserGroups}
                isLoading={isLoading}
                onSelectSession={selectHistoryResult}
                onDeleteSession={deleteSession}
                onCreateSession={() => {
                  setViewMode('sidebar');
                  void createSession();
                }}
                onRenameSession={handleBrowserRenameSession}
                className="min-h-0 flex-1"
                embeddedMode={true}
              />
            ) : (
              <div className="min-h-0 flex-1">
                <MindmapEmbedHostContext.Provider value={mobileMindmapHost}>
                  {renderMainContent()}
                </MindmapEmbedHostContext.Provider>
              </div>
            )}
          </div>
        </MobileSlidingLayout>
        </MobileAppNavigationProvider>
      ) : null}

      {!isSmallScreen && (
        <div
          ref={desktopContentRef}
          className={cn("relative flex flex-1 min-w-0 h-full overflow-hidden", allowReadingLayout && "[container-type:inline-size] [reading-flow:flex-visual]")}
          data-chat-reading-layout={readingLayoutActive ? 'reading' : 'chat'}
        >
          {desktopChatPane}
          {paneDivider}
          {desktopDocumentPane}
        </div>
      )}

      {readerHost && reader.mountedTabs.length > 0 && createPortal(
        <NotesChromeSlotContext.Provider value={isSmallScreen ? null : panelNotesChromeSlot}>
          <ChatReaderPane
            {...readerProps}
            active={!isSuspended && !sandboxWorkbenchOpen && !!openApp && panelExpanded}
          />
        </NotesChromeSlotContext.Provider>,
        readerHost,
      )}
      {panelTarget && (
        <ChatRightPanelControls
          target={panelTarget}
          sessionId={currentSessionId && currentSessionHasMessages && !isLocalDraftPlaceholder(currentSessionId) ? currentSessionId : undefined}
          onReturnToMessage={returnToMessage}
          expanded={panelExpanded}
          onToggle={toggleRightPanel}
          width={isSmallScreen || fullView || inlineDocumentTools ? 0
            : readingLayoutActive ? readingChatWidth + READING_DIVIDER_WIDTH / 2
            : desktopSecondaryPanelWidth}
          setToolbarHost={hasPanelToolbar && desktopSecondaryPanelOpen ? setToolbarHost : undefined}
        />
      )}

      </ChatErrorBoundary>
      </div>
    </StreamPreferencesProvider>
  );
};

export default ChatV2Page;
