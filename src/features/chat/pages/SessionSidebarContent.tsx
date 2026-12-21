import React from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  DndContext,
  DragOverlay,
  pointerWithin,
  useDraggable,
  useDroppable,
  type DragEndEvent,
  type DragStartEvent,
} from '@dnd-kit/core';
import { useTouchFriendlyDndSensors, SHELL_SAFE_AUTO_SCROLL } from '@/hooks/useTouchFriendlyDndSensors';
import {
  Archive,
  CaretRight,
  ChatCenteredText,
  CircleNotch,
  DotsThree,
  FolderSimple,
  Gear,
  MagnifyingGlass,
  PencilSimple,
  Plus,
  SquaresFour,
  Tray,
  X,
} from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { INBOX_SPACE_ID } from '@/shared/study-space/types';
import { formatSpaceCountdown, stripEmojiText } from '@/shared/study-space/spaceCountdown';
import { useActiveStudySpace } from '@/components/study-space/useActiveStudySpace';
import { useSpaceAutoScope } from '@/components/study-space/useSpaceAutoScope';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import { DsButton } from '@/components/ui/DsButton';
import { DeepStudentMark } from '@/components/ui/DeepStudentLogo';
import { Input } from '@/components/ui/shad/Input';
import {
  AppMenu,
  AppMenuContent,
  AppMenuGroup,
  AppMenuItem,
  AppMenuSeparator,
  AppMenuTrigger,
} from '@/components/ui/app-menu/AppMenu';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import {
  mobileDrawerNavRowClassName,
  mobileDrawerRowIconWrapClassName,
  mobileDrawerRowTitleClassName,
  mobileDrawerSectionLabelClassName,
  mobileDrawerThreadRowClassName,
} from '@/components/layout/mobileDrawerStyles';
import { openArchivedSessionsSettings } from '@/utils/pendingSettingsTab';
import { ChatErrorBoundary } from '../components/ChatErrorBoundary';
import { SessionListLoadError } from '@/components/sidebar/SessionListLoadError';
import { selectSessionListFailure, useSessionListStore } from '../stores/sessionListStore';
import { SidebarFilterMenu } from '../components/SidebarFilterMenu';
import { compareSessionsForSidebar, isSessionPinned, isSuperAgentSession } from '../utils/sessionPin';
import { useSuperSessionEntry } from '../superSession/useSuperSessionEntry';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { isMobilePlatform } from '@/utils/platform';
import { getSessionTitleText } from '../utils/sessionTitle';
import { getSidebarStudyRowClassName } from './sessionSidebarStyles';
import type { SessionDragState, SessionItemRenderOptions } from './SessionItemRenderer';
import type { SessionGroup } from '../types/group';
import type { ChatSession } from '../types/session';
import type { CurrentView } from '@/types/navigation';
import type { TFunction } from 'i18next';
import { displayQuickLearningLabel } from '@/quick-assistant/displayName';

const EXPANDED_FOLDERS_STORAGE_KEY = 'chat-v2-sidebar-expanded-folders';

function readPersistedExpandedFolders(): Set<string> {
  try {
    const raw = localStorage.getItem(EXPANDED_FOLDERS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return new Set(parsed.filter((id): id is string => typeof id === 'string'));
      }
    }
  } catch {
    // ignore storage errors
  }
  return new Set();
}

const RECENT_FLAT_SESSION_LIMIT = 5;

export interface UseSessionSidebarContentDeps {
  searchQuery: string;
  setSearchQuery: React.Dispatch<React.SetStateAction<string>>;
  viewMode: 'sidebar' | 'browser';
  setViewMode: React.Dispatch<React.SetStateAction<'sidebar' | 'browser'>>;
  setSessionSheetOpen: React.Dispatch<React.SetStateAction<boolean>>;
  editableGroupIds: Set<string>;
  onCreateGroup: () => void;
  onRenameGroup: (group: SessionGroup) => void;
  onEditGroup: (group: SessionGroup) => void;
  onArchiveGroup: (group: SessionGroup) => void;
  isInitialLoading: boolean;
  sessions: ChatSession[];
  visibleGroups: SessionGroup[];
  allGroups?: SessionGroup[];
  groupsLoaded?: boolean;
  sessionsByGroup: Map<string, ChatSession[]>;
  ungroupedSessions: ChatSession[];
  currentSessionId: string | null;
  hasMoreSessions: boolean;
  isLoadingMore: boolean;
  t: TFunction<any, any>;
  resetDeleteConfirmation: () => void;
  createSession: (groupId?: string) => Promise<void>;
  loadMoreSessions: () => Promise<void>;
  renderSessionItem: (session: ChatSession, drag?: SessionDragState, options?: SessionItemRenderOptions) => React.ReactNode;
  onSessionDragEnd?: (event: DragEndEvent) => void;
}

const DraggableSessionRow: React.FC<{
  session: ChatSession;
  sourceDroppableId: string;
  renderSessionItem: (session: ChatSession, drag?: SessionDragState) => React.ReactNode;
}> = ({ session, sourceDroppableId, renderSessionItem }) => {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `session:${session.id}`,
    data: { sourceDroppableId },
  });

  return (
    <>
      {renderSessionItem(session, {
        setNodeRef,
        attributes,
        listeners,
        isDragging,
        style: isDragging ? { opacity: 0.4 } : undefined,
      })}
    </>
  );
};

const DroppableFolderSectionActive: React.FC<{
  droppableId: string;
  className?: string;
  children: React.ReactNode;
}> = ({ droppableId, className, children }) => {
  const { setNodeRef, isOver } = useDroppable({ id: droppableId });

  return (
    <section
      ref={setNodeRef}
      className={cn(
        'space-y-1 rounded-2xl transition-colors duration-150',
        isOver && 'bg-[color:var(--interactive-hover)] ring-1 ring-primary/25',
        className,
      )}
    >
      {children}
    </section>
  );
};

const DroppableFolderSection: React.FC<{
  droppableId: string;
  enabled: boolean;
  className?: string;
  children: React.ReactNode;
}> = ({ droppableId, enabled, className, children }) => {
  if (!enabled) {
    return <section className={cn('space-y-1', className)}>{children}</section>;
  }
  return (
    <DroppableFolderSectionActive droppableId={droppableId} className={className}>
      {children}
    </DroppableFolderSectionActive>
  );
};

export function useSessionSidebarContent(deps: UseSessionSidebarContentDeps) {
  const {
    searchQuery, setSearchQuery, viewMode, setViewMode, setSessionSheetOpen,
    editableGroupIds, onCreateGroup, onRenameGroup, onEditGroup, onArchiveGroup,
    isInitialLoading, sessions, visibleGroups, allGroups, groupsLoaded, sessionsByGroup, ungroupedSessions,
    currentSessionId,
    hasMoreSessions, isLoadingMore,
    t,
    resetDeleteConfirmation,
    createSession, loadMoreSessions,
    renderSessionItem,
    onSessionDragEnd,
  } = deps;

  const prefersReducedMotion = useReducedMotion();
  const isTouchPrimary = useMediaQuery('(pointer: coarse)') || isMobilePlatform();

  const listFailure = useSessionListStore(selectSessionListFailure);
  const refresh = useSessionListStore(state => state.refresh);
  const normalizedSearchQuery = searchQuery.trim().toLowerCase();
  const isSearching = normalizedSearchQuery.length > 0;
  const searchInput = React.useRef<HTMLInputElement>(null);
  const [searchCollapsed, setSearchCollapsed] = React.useState<Set<string>>(new Set());

  const [pendingArchiveGroupId, setPendingArchiveGroupId] = React.useState<string | null>(null);
  const archiveConfirmTimeoutRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearArchiveConfirm = React.useCallback(() => {
    if (archiveConfirmTimeoutRef.current) {
      clearTimeout(archiveConfirmTimeoutRef.current);
      archiveConfirmTimeoutRef.current = null;
    }
    setPendingArchiveGroupId(null);
  }, []);
  const requestArchiveConfirm = React.useCallback((groupId: string) => {
    if (archiveConfirmTimeoutRef.current) {
      clearTimeout(archiveConfirmTimeoutRef.current);
    }
    setPendingArchiveGroupId(groupId);
    archiveConfirmTimeoutRef.current = setTimeout(() => {
      archiveConfirmTimeoutRef.current = null;
      setPendingArchiveGroupId(null);
    }, 6000);
  }, []);
  React.useEffect(() => () => {
    if (archiveConfirmTimeoutRef.current) {
      clearTimeout(archiveConfirmTimeoutRef.current);
    }
  }, []);

  const sessionDndSensors = useTouchFriendlyDndSensors();
  const [activeDragSessionId, setActiveDragSessionId] = React.useState<string | null>(null);
  const activeDragSession = React.useMemo(
    () => (activeDragSessionId
      ? sessions.find((session) => session.id === activeDragSessionId) ?? null
      : null),
    [activeDragSessionId, sessions]
  );

  const handleSessionDragStart = React.useCallback((event: DragStartEvent) => {
    setActiveDragSessionId(String(event.active.id).replace(/^session:/, ''));
  }, []);

  const handleSessionDragCancel = React.useCallback(() => {
    setActiveDragSessionId(null);
  }, []);

  const handleSessionDragEnd = React.useCallback((event: DragEndEvent) => {
    setActiveDragSessionId(null);
    clearArchiveConfirm();
    onSessionDragEnd?.(event);
  }, [clearArchiveConfirm, onSessionDragEnd]);

  const handleSearchChange = React.useCallback((value: string) => {
    resetDeleteConfirmation();
    clearArchiveConfirm();
    setSearchCollapsed((current) => current.size ? new Set() : current);
    setSearchQuery(value);
  }, [clearArchiveConfirm, resetDeleteConfirmation, setSearchQuery]);

  const renderAnimatedSessionRow = React.useCallback(
    (session: ChatSession) => (
      <motion.div
        key={session.id}
        layout={prefersReducedMotion ? false : 'position'}
        initial={prefersReducedMotion ? false : { opacity: 0, y: 4 }}
        animate={{ opacity: 1, y: 0 }}
        exit={prefersReducedMotion ? undefined : { opacity: 0, scale: 0.98 }}
        transition={{ duration: prefersReducedMotion ? 0 : 0.15, ease: [0.22, 1, 0.36, 1] }}
      >
        {renderSessionItem(session)}
      </motion.div>
    ),
    [prefersReducedMotion, renderSessionItem]
  );

  const superSessionEntry = useSuperSessionEntry();
  const superSessionId = superSessionEntry.enabled ? superSessionEntry.sessionId : null;
  const superSession: ChatSession | null = React.useMemo(
    () => (superSessionId
      ? (sessions.find((session) => session.id === superSessionId) ?? superSessionEntry.session ?? null)
      : null),
    [sessions, superSessionEntry.session, superSessionId]
  );
  const refreshSuperSessionEntry = superSessionEntry.refresh;
  const handleSessionsUpdatedForSuper = React.useCallback(() => {
    refreshSuperSessionEntry?.();
  }, [refreshSuperSessionEntry]);
  useEventRegistry([
    {
      target: 'window',
      type: 'chat-v2:sessions-updated',
      listener: handleSessionsUpdatedForSuper as EventListener,
    },
  ], [handleSessionsUpdatedForSuper]);
  const isListedAsRegularSession = React.useCallback(
    (session: ChatSession) => session.id !== superSessionId && !isSuperAgentSession(session),
    [superSessionId]
  );

  const renderSuperSessionRow = React.useCallback(
    (session: ChatSession) => (
      <motion.div
        key={session.id}
        layout={prefersReducedMotion ? false : 'position'}
        initial={prefersReducedMotion ? false : { opacity: 0, y: 4 }}
        animate={{ opacity: 1, y: 0 }}
        exit={prefersReducedMotion ? undefined : { opacity: 0, scale: 0.98 }}
        transition={{ duration: prefersReducedMotion ? 0 : 0.15, ease: [0.22, 1, 0.36, 1] }}
      >
        {renderSessionItem(session, undefined, { variant: 'super' })}
      </motion.div>
    ),
    [prefersReducedMotion, renderSessionItem]
  );

  const sortedSessions = React.useMemo(
    () => sessions.filter(isListedAsRegularSession).sort(compareSessionsForSidebar),
    [isListedAsRegularSession, sessions]
  );

  const matchesSearchQuery = React.useCallback(
    (session: ChatSession) =>
      !normalizedSearchQuery
      || getSessionTitleText(session.title, '').toLowerCase().includes(normalizedSearchQuery),
    [normalizedSearchQuery]
  );

  const pinnedSessions = React.useMemo(
    () => sortedSessions.filter(isSessionPinned).filter(matchesSearchQuery),
    [matchesSearchQuery, sortedSessions]
  );

  const recentFlatSessions = React.useMemo(
    () => sessions
      .filter((session) => !isSessionPinned(session) && isListedAsRegularSession(session))
      .filter(matchesSearchQuery)
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
      .slice(0, RECENT_FLAT_SESSION_LIMIT),
    [isListedAsRegularSession, matchesSearchQuery, sessions]
  );

  const visibleSuperSession = superSession && matchesSearchQuery(superSession) ? superSession : null;

  const currentSession = React.useMemo(
    () => sessions.find((session) => session.id === currentSessionId) ?? null,
    [currentSessionId, sessions]
  );

  const authoritativeGroups = allGroups ?? visibleGroups;

  const {
    activeSpaceId,
    spaces,
    viewFilter,
    setActiveSpace,
  } = useActiveStudySpace(authoritativeGroups);

  const spacesById = React.useMemo(
    () => new Map(spaces.map((space) => [space.spaceId, space])),
    [spaces]
  );

  const { createScopedSession } = useSpaceAutoScope({
    currentSessionId,
    currentSession,
    groups: authoritativeGroups,
    groupsLoaded: groupsLoaded === true,
    sessions,
    createSession,
  });

  const prevSessionSelectionRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (!currentSession) return;
    const hasActiveGroup = Boolean(
      currentSession.groupId &&
      authoritativeGroups.some(
        (g) => g.id === currentSession.groupId && g.persistStatus === 'active',
      ),
    );
    if (currentSession.groupId && !hasActiveGroup) return;
    const selection = `${currentSessionId}:${currentSession.groupId ?? ''}`;
    if (prevSessionSelectionRef.current === selection) return;
    if (prevSessionSelectionRef.current === null) {
      prevSessionSelectionRef.current = selection;
      return;
    }
    prevSessionSelectionRef.current = selection;
    const targetSpaceId = hasActiveGroup && currentSession.groupId
      ? currentSession.groupId
      : INBOX_SPACE_ID;
    if (useStudySpaceStore.getState().activeSpaceId !== targetSpaceId) {
      setActiveSpace(targetSpaceId);
    }
  }, [authoritativeGroups, currentSession, currentSessionId, setActiveSpace]);

  const ungroupedTotalCount = React.useMemo(
    () => sessions.filter((session) => !session.groupId && isListedAsRegularSession(session)).length,
    [isListedAsRegularSession, sessions]
  );

  const [expandedGroupIds, setExpandedGroupIds] = React.useState<Set<string>>(readPersistedExpandedFolders);

  React.useEffect(() => {
    try {
      localStorage.setItem(EXPANDED_FOLDERS_STORAGE_KEY, JSON.stringify([...expandedGroupIds]));
    } catch {
      // ignore storage errors
    }
  }, [expandedGroupIds]);

  const selectedFolder = currentSession ? currentSession.groupId || 'ungrouped' : undefined;
  const firstFolder = !currentSession && !isSearching ? visibleGroups[0]?.id : undefined;
  React.useEffect(() => {
    setExpandedGroupIds((current) => {
      const id = selectedFolder ?? (current.size === 0 ? firstFolder : undefined);
      if (!id || current.has(id)) return current;
      return new Set(current).add(id);
    });
  }, [currentSessionId, selectedFolder, firstFolder]);

  const handleCreateSession = React.useCallback(() => {
    setViewMode('sidebar');
    setSessionSheetOpen(false);
    void createScopedSession();
  }, [createScopedSession, setSessionSheetOpen, setViewMode]);

  const handleOpenBrowser = React.useCallback(() => {
    setViewMode('browser');
    setSessionSheetOpen(false);
  }, [setSessionSheetOpen, setViewMode]);

  const handleCreateSessionInFolder = React.useCallback((folderId: string) => {
    setViewMode('sidebar');
    setSessionSheetOpen(false);
    setExpandedGroupIds((current) => {
      if (current.has(folderId)) return current;
      const next = new Set(current);
      next.add(folderId);
      return next;
    });
    if (folderId === 'ungrouped') {
      setActiveSpace(INBOX_SPACE_ID);
      void createScopedSession(null);
    } else {
      setActiveSpace(folderId);
      void createScopedSession(folderId);
    }
  }, [createScopedSession, setActiveSpace, setSessionSheetOpen, setViewMode]);

  const toggleGroup = React.useCallback((groupId: string) => {
    const update = isSearching ? setSearchCollapsed : setExpandedGroupIds;
    update((current) => {
      const next = new Set(current);
      if (next.has(groupId)) {
        next.delete(groupId);
      } else {
        next.add(groupId);
      }
      return next;
    });
  }, [isSearching]);

  const handleFolderHeaderClick = React.useCallback((folderId: string, group?: SessionGroup) => {
    if (folderId === 'ungrouped') {
      setActiveSpace(INBOX_SPACE_ID);
    } else if (group) {
      setActiveSpace(group.id, { applyWorkbenchPreset: true });
    }
    toggleGroup(folderId);
  }, [setActiveSpace, toggleGroup]);

  const renderPrimaryItem = (
    id: CurrentView | 'new-chat' | 'session-browser',
    label: string,
    Icon: React.ElementType,
    active: boolean,
    onClick: () => void,
    unified = false,
  ) => (
    <DsButton
      key={id}
      variant="ghost"
      type="button"
      aria-current={active ? 'page' : undefined}
      onClick={onClick}
      className={
        unified
          ? mobileDrawerNavRowClassName(active, 'group gap-2.5')
          : cn(
              'group inline-flex min-h-[2.125rem] [@media(pointer:coarse)]:min-h-[2.75rem] w-full min-w-0 shrink-0 appearance-none items-center justify-start gap-2.5 overflow-hidden whitespace-nowrap rounded-[10px] [@media(pointer:coarse)]:rounded-2xl border border-transparent bg-transparent px-2.5 py-1 text-left text-sm [@media(pointer:coarse)]:text-base font-normal leading-none shadow-none',
              active
                ? 'bg-[color:var(--interactive-selected)] text-[color:var(--sidebar-foreground)]'
                : 'text-[color:var(--sidebar-foreground)] hover:bg-[color:var(--interactive-hover)] hover:text-[color:var(--sidebar-foreground)]',
            )
      }
    >
      <span className={unified ? mobileDrawerRowIconWrapClassName : undefined}>
        <Icon
          size={17}
          weight="regular"
          className={unified ? undefined : 'h-4 w-4 shrink-0 text-[color:var(--sidebar-foreground)]'}
        />
      </span>
      <span className={unified ? mobileDrawerRowTitleClassName : 'min-w-0 flex-1 truncate'}>{label}</span>
    </DsButton>
  );

  const renderSectionLabel = (label: string, unified: boolean) =>
    unified ? (
      <span className={mobileDrawerSectionLabelClassName}>{label}</span>
    ) : (
      <div className="px-2.5">
        <p className="text-2xs font-normal text-[color:var(--sidebar-muted)]">{label}</p>
      </div>
    );

  const renderFolderRow = (
    id: string,
    label: string,
    sessionsForFolder: ChatSession[],
    active: boolean,
    unified = false,
    trailing?: React.ReactNode,
    group?: SessionGroup,
  ) => {
    const isInboxRow = id === 'ungrouped';
    const isExpanded = isSearching ? !searchCollapsed.has(id) : expandedGroupIds.has(id);
    const nonPinnedSessions = sessionsForFolder.filter((session) => !isSessionPinned(session) && isListedAsRegularSession(session));
    const folderSessionCount = isInboxRow
      ? ungroupedTotalCount
      : sessionsForFolder.filter(isListedAsRegularSession).length;
    const spaceForGroup = group ? spacesById.get(group.id) : undefined;
    const countdown = spaceForGroup ? formatSpaceCountdown(spaceForGroup.examDate, { t }) : null;
    const isActiveSpaceHighlight = group
      ? activeSpaceId === group.id
      : activeSpaceId === INBOX_SPACE_ID && active;
    const createSessionLabel = isInboxRow
      ? t('page.newSession')
      : t('page.newSessionInGroup', { groupName: label });
    const hasGroupMenu = !!group && editableGroupIds.has(group.id);
    const droppableId = isInboxRow ? 'session-ungrouped' : `session-group:${id}`;
    const cleanArchiveName = group
      ? stripEmojiText(displayQuickLearningLabel(group.name)) || displayQuickLearningLabel(group.name)
      : label;

    const showContextMenu = hasGroupMenu && (unified || isTouchPrimary);
    const groupMenu = hasGroupMenu && group ? (
      <AppMenuContent align="end" width={200}>
        <AppMenuGroup>
          <AppMenuItem
            icon={<PencilSimple size={16} />}
            onClick={() => onRenameGroup(group)}
          >
            {t('page.renameGroup')}
          </AppMenuItem>
          <AppMenuItem
            icon={<Gear size={16} />}
            onClick={() => onEditGroup(group)}
          >
            {t('page.editGroup')}
          </AppMenuItem>
          <AppMenuSeparator />
          <AppMenuItem
            icon={<Archive size={16} />}
            onClick={() => requestArchiveConfirm(group.id)}
          >
            {t('page.archiveGroup')}
          </AppMenuItem>
        </AppMenuGroup>
      </AppMenuContent>
    ) : null;
    const folderToggle = (
      <DsButton
        variant="ghost"
        size="sm"
        type="button"
        aria-label={label}
        aria-expanded={isExpanded}
        onClick={() => handleFolderHeaderClick(id, group)}
        className={
          unified
            ? mobileDrawerThreadRowClassName(
                active || isActiveSpaceHighlight,
                cn(
                  'group !h-auto !gap-1.5 !pr-1',
                  isActiveSpaceHighlight && 'border border-border/35 bg-[var(--surface-elevated)]',
                ),
              )
            : getSidebarStudyRowClassName({
                variant: 'section',
                selected: active || isActiveSpaceHighlight,
                className: cn(
                  'appearance-none overflow-hidden whitespace-nowrap text-left text-sm [@media(pointer:coarse)]:text-base font-normal leading-none outline-none select-none [&_svg]:shrink-0 [&_svg]:text-inherit',
                  '[@media(pointer:coarse)]:!h-auto',
                  isActiveSpaceHighlight && 'border border-border/35 bg-[var(--surface-elevated)]',
                ),
              })
        }
      >
        {isInboxRow ? (
          <span className={unified ? 'flex w-[var(--md-row-icon,22px)] shrink-0 items-center justify-center text-[color:var(--shell-navigation-foreground)]' : 'inline-flex items-center'}>
            <Tray
              size={15}
              className={unified ? undefined : 'h-4 w-4 shrink-0 text-[color:var(--sidebar-foreground)]'}
            />
          </span>
        ) : unified ? (
          <span className="flex w-[var(--md-row-icon,22px)] shrink-0 items-center justify-center text-[color:var(--shell-navigation-foreground)]">
            <FolderSimple
              size={16}
              style={group?.color ? { color: group.color } : undefined}
            />
          </span>
        ) : (
          <span className="inline-flex shrink-0 items-center">
            <FolderSimple
              size={16}
              className="h-4 w-4 shrink-0 text-[color:var(--sidebar-foreground)]"
              style={group?.color ? { color: group.color } : undefined}
            />
          </span>
        )}
        <span className={cn(
          'flex min-w-0 flex-1 items-center gap-x-1.5 gap-y-0.5',
          countdown && (unified ? 'flex-wrap' : '[@media(pointer:coarse)]:flex-wrap'),
        )}>
          <span className={cn(
            unified && mobileDrawerRowTitleClassName,
            'min-w-0 flex-auto truncate',
            unified && 'whitespace-normal text-balance text-left [overflow-wrap:anywhere] leading-tight',
            unified && !isExpanded && 'line-clamp-2',
          )}>{label}</span>
          <span className={cn(
            'flex shrink-0 items-center gap-1.5 text-xs text-[var(--text-secondary)] transition-opacity',
            countdown && unified && 'max-w-full flex-wrap gap-y-0.5',
            !unified && '[@media(pointer:fine)]:group-hover/folder-row:opacity-0 [@media(pointer:fine)]:group-focus-within/folder-row:opacity-0',
          )}>
            {countdown ? (
              <span
                data-testid={group ? `space-countdown-${group.id}` : undefined}
                className="inline-flex items-center rounded bg-muted/60 px-1.5 py-0.5 font-mono text-2xs tabular-nums text-[var(--text-secondary)]"
              >
                <span>{countdown.label}</span>
              </span>
            ) : null}
            <span
              data-testid={isInboxRow ? 'sidebar-inbox-count' : group ? `space-session-count-${group.id}` : undefined}
              className={cn(
                'font-mono tabular-nums',
                unified
                  ? 'text-[length:var(--font-size-ui)] leading-none text-[color:var(--shell-navigation-muted)]'
                  : 'text-xs text-[var(--text-secondary)]',
              )}
            >
              {folderSessionCount}
            </span>
            <CaretRight
              size={unified ? 16 : 14}
              className={cn(
                'shrink-0 text-[color:var(--sidebar-muted)] transition-transform duration-150 ease-[var(--dropdown-ease)] motion-reduce:transition-none',
                !unified && '[@media(pointer:fine)]:group-hover/folder-row:opacity-0 [@media(pointer:fine)]:group-focus-within/folder-row:opacity-0',
                isExpanded && 'rotate-90'
              )}
            />
          </span>
        </span>
      </DsButton>
    );

    return (
      <DroppableFolderSection
        key={id}
        droppableId={droppableId}
        enabled={Boolean(onSessionDragEnd)}
      >
        {/* 触屏操作占独立列，展开按钮的可点范围止于箭头一侧。 */}
        <div className="group/folder-row relative grid grid-cols-[minmax(0,1fr)_auto] items-center">
          {showContextMenu ? (
            <AppMenu mode="context" className="flex w-full min-w-0">
              <AppMenuTrigger asChild longPress>{folderToggle}</AppMenuTrigger>
              {groupMenu}
            </AppMenu>
          ) : folderToggle}
          {/* 细指针下渐变悬浮动作簇，不永久预留 pr-20 截断标题 */}
          <div
            className={cn(
              'flex items-center rounded-r-[10px] transition-opacity',
              !unified && [
                'gap-0.5 pr-1 [@media(pointer:fine)]:absolute [@media(pointer:fine)]:inset-y-0 [@media(pointer:fine)]:right-0',
                '[@media(pointer:fine)]:pointer-events-none [@media(pointer:fine)]:bg-gradient-to-l [@media(pointer:fine)]:from-[var(--shell-navigation-surface)] [@media(pointer:fine)]:via-[var(--shell-navigation-surface)]/92 [@media(pointer:fine)]:to-transparent [@media(pointer:fine)]:pl-5 [@media(pointer:fine)]:opacity-0',
                '[@media(pointer:fine)]:group-hover/folder-row:pointer-events-auto [@media(pointer:fine)]:group-hover/folder-row:opacity-100',
                '[@media(pointer:fine)]:group-focus-within/folder-row:pointer-events-auto [@media(pointer:fine)]:group-focus-within/folder-row:opacity-100',
              ],
            )}
          >
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              className="lg:h-7 lg:w-7 p-0 text-[color:var(--sidebar-muted)] hover:text-[color:var(--sidebar-foreground)]"
              aria-label={createSessionLabel}
              title={createSessionLabel}
              onClick={() => handleCreateSessionInFolder(id)}
            >
              <Plus size={unified ? 18 : 15} />
            </DsButton>
            {!showContextMenu && groupMenu && (
              <AppMenu>
                <AppMenuTrigger asChild>
                  <DsButton
                    variant="ghost"
                    size="icon"
                    iconOnly
                    className="lg:h-7 lg:w-7 p-0 text-[color:var(--sidebar-muted)] hover:text-[color:var(--sidebar-foreground)]"
                    aria-label={t('page.groupActions')}
                    title={t('page.groupActions')}
                  >
                    <DotsThree size={16} className="text-muted-foreground/80" />
                  </DsButton>
                </AppMenuTrigger>
                {groupMenu}
              </AppMenu>
            )}
          </div>
        </div>

        {group && pendingArchiveGroupId === group.id && (
          <div
            role="alertdialog"
            aria-label={t('page.archiveGroupTitle')}
            className="mx-1 flex items-center gap-2 rounded-2xl border border-warning/40 bg-warning/10 px-3 py-2"
          >
            <span className="min-w-0 flex-1 text-ui leading-4 text-foreground/90">
              {t('page.archiveGroupConfirmInline', { name: cleanArchiveName })}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              <DsButton
                variant="warning"
                size="sm"
                className="lg:h-7 px-2 text-xs"
                onClick={() => {
                  clearArchiveConfirm();
                  onArchiveGroup(group);
                }}
              >
                {t('page.archiveGroupConfirm')}
              </DsButton>
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                className="lg:h-7 lg:w-7"
                aria-label={t('common:cancel')}
                onClick={clearArchiveConfirm}
              >
                <X size={13} />
              </DsButton>
            </div>
          </div>
        )}

        <div
          aria-hidden={!isExpanded}
          {...(!isExpanded ? { inert: '' } : {})}
          className={cn(
            'grid transition-[grid-template-rows,opacity] duration-200 ease-[var(--panel-ease)]',
            isExpanded ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'
          )}
        >
          <div
            className={cn(
              'space-y-0.5 overflow-hidden',
              unified
                ? 'ml-4 border-l border-[color:var(--shell-navigation-border)] pl-2'
                : 'pl-3',
              !isExpanded && 'pointer-events-none',
            )}
          >
            {onSessionDragEnd ? (
              <div className="space-y-0.5">
                {nonPinnedSessions.map((session) => (
                  <DraggableSessionRow
                    key={`session:${session.id}`}
                    session={session}
                    sourceDroppableId={droppableId}
                    renderSessionItem={renderSessionItem}
                  />
                ))}
              </div>
            ) : (
              <AnimatePresence initial={false} mode="popLayout">
                {nonPinnedSessions.map(renderAnimatedSessionRow)}
              </AnimatePresence>
            )}
            {trailing}
          </div>
        </div>
      </DroppableFolderSection>
    );
  };

  const renderStudySidebarContent = (unified = false) => {
    if (isInitialLoading) {
      return <div role="status" className="px-3 py-4 text-sm text-muted-foreground">{t('page.loading')}</div>;
    }

    const ungroupedNonPinned = ungroupedSessions.filter((session) => !isSessionPinned(session) && isListedAsRegularSession(session));
    const activeGroupId = currentSession?.groupId && visibleGroups.some((group) => group.id === currentSession.groupId)
      ? currentSession.groupId
      : (!currentSession?.groupId && currentSession ? 'ungrouped' : null);
    const filteredVisibleGroups = viewFilter === 'inbox'
      ? []
      : viewFilter === 'all'
        ? visibleGroups
        : visibleGroups.filter((group) => group.id === viewFilter);
    const shouldShowInboxRow = viewFilter === 'all' || viewFilter === 'inbox';
    const hasAnySearchResult = Boolean(visibleSuperSession)
      || pinnedSessions.length > 0
      || filteredVisibleGroups.length > 0
      || (shouldShowInboxRow && (ungroupedNonPinned.length > 0 || hasMoreSessions));

    if (isSearching && !hasAnySearchResult) {
      return (
        <div role="status" className="px-3 py-6 text-center text-ui text-muted-foreground">
          {t('browser.noResults')}
        </div>
      );
    }

    const rawInbox = t('studySpace.inbox');
    const rawNamespacedInbox = t('chatV2:studySpace.inbox');
    const inboxCandidate =
      rawInbox && rawInbox !== 'studySpace.inbox' && rawInbox !== 'chatV2:studySpace.inbox'
        ? rawInbox
        : rawNamespacedInbox &&
            rawNamespacedInbox !== 'chatV2:studySpace.inbox' &&
            rawNamespacedInbox !== 'studySpace.inbox'
          ? rawNamespacedInbox
          : '';
    const fallbackUngrouped = t('page.ungrouped');
    const inboxLabel =
      inboxCandidate ||
      (fallbackUngrouped && fallbackUngrouped !== 'page.ungrouped'
        ? fallbackUngrouped
        : 'Inbox');

    const ungroupedFolder = shouldShowInboxRow && (ungroupedNonPinned.length > 0 || hasMoreSessions || !isSearching) ? (
      <div
        data-testid="sidebar-inbox-pinned"
        className={unified ? 'pb-0.5' : 'border-b border-border/35 pb-1.5'}
      >
        {renderFolderRow(
          'ungrouped',
          inboxLabel,
          ungroupedNonPinned,
          activeGroupId === 'ungrouped',
          unified,
          hasMoreSessions ? (
            <DsButton
              variant="ghost"
              size="sm"
              onClick={() => { void loadMoreSessions(); }}
              disabled={isLoadingMore}
              className="w-full justify-start gap-2 rounded-2xl px-3 text-ui font-normal text-[color:var(--sidebar-muted)] hover:text-[color:var(--sidebar-foreground)]"
            >
              {isLoadingMore && <CircleNotch size={14} className="animate-spin" aria-hidden="true" />}
              <span>{isLoadingMore ? t('page.loading') : t('page.loadMore')}</span>
            </DsButton>
          ) : undefined,
        )}
      </div>
    ) : null;

    return (
      <div className={cn('space-y-2.5', unified ? 'pb-0' : 'pb-2 pt-1')}>
        {(visibleSuperSession || pinnedSessions.length > 0) && (
          <section className="space-y-0.5">
            <div className="space-y-0.5" role="list" aria-label={t('page.pinnedSessions')}>
              <AnimatePresence initial={false} mode="popLayout">
                {visibleSuperSession ? renderSuperSessionRow(visibleSuperSession) : null}
                {pinnedSessions.map(renderAnimatedSessionRow)}
              </AnimatePresence>
            </div>
          </section>
        )}

        <section className="space-y-1" aria-label={t('page.studySessions')}>
          <div className={cn('flex items-center justify-between gap-2', unified ? 'rounded-xl px-1' : 'pr-0.5')}>
            <div className="min-w-0 flex-1">
              {renderSectionLabel(t('page.studySessions'), unified)}
            </div>
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              onClick={onCreateGroup}
              aria-label={t('page.createGroup')}
              title={t('page.createGroup')}
              className="lg:h-7 lg:w-7 -my-1 shrink-0 text-muted-foreground/80"
            >
              <Plus size={unified ? 18 : 15} />
            </DsButton>
          </div>
          <div className="space-y-0.5">
            {ungroupedFolder}
            {filteredVisibleGroups.map((group) => {
              const rawName = displayQuickLearningLabel(group.name);
              const cleanGroupLabel = stripEmojiText(rawName) || rawName;
              return renderFolderRow(
                group.id,
                cleanGroupLabel,
                sessionsByGroup.get(group.id) ?? [],
                activeGroupId === group.id,
                unified,
                undefined,
                group,
              );
            })}
            {filteredVisibleGroups.length === 0 && !ungroupedFolder && !isSearching ? (
              <div className="px-3 py-2 text-ui text-muted-foreground opacity-80">
                {t('page.studySessionsEmpty')}
              </div>
            ) : null}
          </div>
        </section>

        {!unified && recentFlatSessions.length > 0 && (
          <section className="space-y-0.5" aria-label={t('page.recentSessions')}>
            {renderSectionLabel(t('page.recentSessions'), unified)}
            <div className="space-y-0.5" role="list">
              <AnimatePresence initial={false} mode="popLayout">
                {recentFlatSessions.map(renderAnimatedSessionRow)}
              </AnimatePresence>
            </div>
          </section>
        )}

        <section className="space-y-0.5">
          <DsButton
            variant="ghost"
            type="button"
            onClick={() => {
              setSessionSheetOpen(false);
              openArchivedSessionsSettings();
            }}
            className={
              unified
                ? mobileDrawerThreadRowClassName(false, 'group gap-2.5 text-muted-foreground')
                : 'group inline-flex min-h-[2.125rem] [@media(pointer:coarse)]:min-h-[2.75rem] w-full min-w-0 shrink-0 appearance-none items-center justify-start gap-2.5 overflow-hidden whitespace-nowrap rounded-[10px] border border-transparent bg-transparent px-2.5 py-1 text-ui font-normal leading-none text-[color:var(--sidebar-muted)] shadow-none hover:bg-[color:var(--interactive-hover)] hover:text-[color:var(--sidebar-foreground)] select-none'
            }
          >
            <span className={unified ? mobileDrawerRowIconWrapClassName : undefined}>
              <Archive size={unified ? 18 : 15} className={unified ? undefined : 'h-4 w-4 shrink-0'} />
            </span>
            <span className={unified ? mobileDrawerRowTitleClassName : 'min-w-0 flex-1 truncate'}>{t('page.archivedSessionsEntry')}</span>
          </DsButton>
        </section>
      </div>
    );
  };

  const renderSearchInput = (unified = false) => (
    <div
      data-mobile-drawer-search={unified ? '' : undefined}
      className={cn('flex items-center', unified ? 'gap-2 px-0.5' : 'gap-1 px-2.5')}
    >
      <div className="relative min-w-0 flex-1">
        <MagnifyingGlass
          size={16}
          className={cn(
            'pointer-events-none absolute top-1/2 -translate-y-1/2 text-[color:var(--sidebar-muted)]',
            unified ? 'left-3.5' : 'left-3',
          )}
          aria-hidden="true"
        />
        <Input
          ref={searchInput}
          type="search"
          value={searchQuery}
          onChange={(event) => handleSearchChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === 'Escape' && searchQuery) {
              event.preventDefault();
              event.stopPropagation();
              handleSearchChange('');
            }
          }}
          placeholder={t('page.searchPlaceholder')}
          aria-label={t('page.searchPlaceholder')}
          className={cn(
            unified
              ? 'h-11 min-h-0 w-full rounded-xl border border-[color:var(--shell-navigation-border)] bg-[color:var(--interactive-hover)] pl-10 pr-9 text-base shadow-none'
              : 'h-9 [@media(pointer:coarse)]:h-11 min-h-0 w-full rounded-xl border border-border/80 bg-muted/50 pl-9 pr-9 text-sm [@media(pointer:coarse)]:text-base shadow-none',
            'text-[color:var(--sidebar-foreground)] placeholder:text-[color:var(--sidebar-muted)] [&::-webkit-search-cancel-button]:appearance-none [@media(pointer:coarse)]:pr-11',
            'transition-colors duration-150 focus:border-primary/40 focus:bg-background'
          )}
        />
        {searchQuery && (
          <DsButton
            variant="ghost"
            size="icon"
            iconOnly
            className="absolute right-1.5 top-1/2 h-7 w-7 -translate-y-1/2 [@media(pointer:coarse)]:right-0 [@media(pointer:coarse)]:!size-11"
            aria-label={t('page.clearSearch')}
            onClick={() => {
              handleSearchChange('');
              searchInput.current?.focus();
            }}
          >
            <X size={14} />
          </DsButton>
        )}
      </div>
      <SidebarFilterMenu
        t={t}
        triggerClassName={cn(
          'shrink-0 text-[color:var(--sidebar-muted)] hover:text-[color:var(--sidebar-foreground)]',
          unified
            ? 'h-11 w-11 rounded-xl border border-[color:var(--shell-navigation-border)] bg-[color:var(--interactive-hover)] [&_svg]:size-5'
            : 'h-9 w-9',
        )}
      />
    </div>
  );

  const renderUnifiedMobileSidebarHeader = React.useCallback(() => (
    <div
      data-mobile-sidebar-fixed-region="top"
      className="flex min-w-0 items-center gap-2.5"
    >
      <DeepStudentMark className="size-[26px] shrink-0" />
      <p className="min-w-0 truncate text-xl font-semibold leading-none tracking-[-0.02em] text-foreground">
        DeepStudent
      </p>
      <DsButton
        variant="ghost"
        size="icon"
        iconOnly
        className="ml-auto !size-11 shrink-0 rounded-xl"
        aria-label={t('page.searchPlaceholder')}
        onClick={handleOpenBrowser}
      >
        <MagnifyingGlass size={20} />
      </DsButton>
    </div>
  ), [handleOpenBrowser, t]);

  const buildSessionSidebarBody = (unified: boolean, includeUnifiedHeader = true) => {
    const shouldShowSearch = !unified || sessions.length >= 6 || hasMoreSessions || searchQuery.length > 0;
    const shouldRenderUnifiedHeader = unified && includeUnifiedHeader;
    const body = (
      <div className={cn('space-y-2.5 pb-1', unified ? (shouldRenderUnifiedHeader ? 'pt-1.5' : 'pt-1') : 'pt-1')}>
        {shouldRenderUnifiedHeader ? renderUnifiedMobileSidebarHeader() : null}
        {!unified ? (
          <nav aria-label={t('page.primaryNavigation')} className="space-y-0.5">
            {renderPrimaryItem('new-chat', t('page.newChat'), ChatCenteredText, !currentSessionId, handleCreateSession, false)}
            {renderPrimaryItem('session-browser', t('browser.allSessions'), SquaresFour, viewMode === 'browser', handleOpenBrowser, false)}
          </nav>
        ) : null}
        {!isInitialLoading && shouldShowSearch && renderSearchInput(unified)}
        {!isInitialLoading && <SessionListLoadError failure={listFailure} onRetry={refresh} />}
        {renderStudySidebarContent(unified)}
      </div>
    );

    return onSessionDragEnd ? (
      <DndContext
        sensors={sessionDndSensors}
        autoScroll={SHELL_SAFE_AUTO_SCROLL}
        collisionDetection={pointerWithin}
        onDragStart={handleSessionDragStart}
        onDragEnd={handleSessionDragEnd}
        onDragCancel={handleSessionDragCancel}
      >
        {body}
        {createPortal(
          <DragOverlay
            dropAnimation={{ duration: 200, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }}
          >
            {activeDragSession ? (
              <div className="pointer-events-none" aria-hidden="true" {...{ inert: '' }}>
                {renderSessionItem(activeDragSession)}
              </div>
            ) : null}
          </DragOverlay>,
          document.body
        )}
      </DndContext>
    ) : body;
  };

  const renderSessionSidebarContent = (options?: {
    unifiedMobileDrawer?: boolean;
    mobileDrawerHeader?: 'inline' | 'fixed';
  }) => {
    const unified = options?.unifiedMobileDrawer ?? false;
    const includeUnifiedHeader = options?.mobileDrawerHeader !== 'fixed';
    return (
      <ChatErrorBoundary>
        <div className={cn(
          'font-sidebar-study-ui flex min-h-0 flex-col',
          unified
            ? 'text-foreground'
            : 'text-[color:var(--sidebar-foreground)]',
        )}>
          {unified ? (
            buildSessionSidebarBody(true, includeUnifiedHeader)
          ) : (
            <div className="flex h-full min-h-0 flex-col bg-[color:var(--shell-navigation-surface)]">
              <CustomScrollArea className="min-h-0 flex-1" viewportClassName="h-full w-full min-h-0">
                <div className="px-2 py-1">
                  {buildSessionSidebarBody(false)}
                </div>
              </CustomScrollArea>
            </div>
          )}
        </div>
      </ChatErrorBoundary>
    );
  };

  return {
    renderSessionSidebarContent,
    renderSessionSidebarHeader: renderUnifiedMobileSidebarHeader,
  };
}
