import React, { useEffect, useMemo, useCallback } from 'react';
import { ArrowSquareOut, DotsThree, FolderSimple, ListChecks, ListDashes, MagnifyingGlass, Plus } from '@phosphor-icons/react';
import { AppMenu, AppMenuContent, AppMenuItem, AppMenuTrigger } from '@/components/ui/app-menu/AppMenu';
import { DsButton } from '@/components/ui/DsButton';
import { shellIconButtonClassName } from '@/components/ui/buttonPrimitiveContract';
import { useMobileHeader } from '@/components/layout';
import {
  useDesktopHeader,
  useHasDesktopHeaderHost,
  type DesktopBreadcrumbItem,
} from '@/components/layout/DesktopHeaderContext';
import { useDocumentTitle } from '@/hooks/useDocumentTitle';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { MobileBreadcrumb } from '@/features/learning-hub/components/MobileBreadcrumb';
import { ChatSessionMaterials } from '../components/ChatSessionMaterials';
import { GoalStatusChip } from '../components/GoalStatusChip';
import { CHAT_OPEN_MESSAGE_SEARCH_EVENT } from '../components/MessageSearchBar';
import { groupEditorSubmitRef } from '../components/groups/GroupEditorDialog';
import {
  selectSandboxWorkbenchOwnerState,
  useSandboxWorkbenchStore,
} from '@/features/sandbox/store/useSandboxWorkbenchStore';
import { cn } from '@/utils/cn';
import type { TFunction } from 'i18next';
import type { ChatSession } from '../types/session';
import type { BreadcrumbItem } from '@/features/learning-hub/stores/finderStore';
import type { SandboxOwnerKey } from '@/features/sandbox/types';

/**
 * 移动端全局顶栏「在学习中心打开」桥接：ChatV2Page 挂载期间写入
 * handleOpenInLearningHub（与 groupEditorSubmitRef 同一模式，避免把回调
 * 层层穿进布局 hook 的 deps）。卸载时清空，防止陈旧闭包被点击。
 */
export const openAppInLearningHubRef: React.MutableRefObject<(() => void) | null> = { current: null };

export interface UseChatPageLayoutDeps {
  currentSession: ChatSession | undefined;
  currentSessionId: string | null;
  expandGroup: (groupId: string) => void;
  currentSessionHasMessages: boolean;
  viewMode: 'sidebar' | 'browser';
  sessionSheetOpen: boolean;
  t: TFunction<any, any>;
  sessionCount: number;
  createSession: (groupId?: string) => Promise<void>;
  isLoading: boolean;
  mobileResourcePanelOpen: boolean;
  finderBreadcrumbs: BreadcrumbItem[];
  finderJumpToBreadcrumb: (index: number) => void;
  setMobileResourcePanelOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setSessionSheetOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setViewMode: React.Dispatch<React.SetStateAction<'sidebar' | 'browser'>>;
  mobileSandboxOpen: boolean;
  closeMobileSandbox: () => void;
  sandboxOwnerKey: SandboxOwnerKey;
  openAppTitle: string | null;
  setReaderTitleHost?: (element: HTMLDivElement | null) => void;
  closeMobileOpenApp: () => void;
  groupEditorOpen: boolean;
  groupEditorMode: 'create' | 'edit';
  editingGroupName?: string | null;
  currentSessionGroupName?: string | null;
  isSmallScreen?: boolean;
  closeGroupEditor: () => void;
  resourceMultiSelectActive: boolean;
  resourceMultiSelectToggleRef: React.MutableRefObject<(() => void) | null>;
}

function openMessageSearch() {
  window.dispatchEvent(new CustomEvent(CHAT_OPEN_MESSAGE_SEARCH_EVENT));
}

function SessionHeaderActions({
  children, createSession, isLoading, t,
}: React.PropsWithChildren<Pick<UseChatPageLayoutDeps, 'createSession' | 'isLoading' | 't'>>) {
  const actions = React.useRef<HTMLDivElement>(null);
  const coarse = useMediaQuery('(pointer: coarse)');
  const [collapsed, setCollapsed] = React.useState(false);

  React.useLayoutEffect(() => {
    const group = actions.current;
    // 顶栏标题紧邻右侧操作区，实际余量随目标、同步提示和安全区变化。
    const title = group?.parentElement?.previousElementSibling;
    if (!coarse || !group || !title || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      // 收纳后扣回省下的一个按钮和间距，避免在临界宽度反复切换。
      const saved = group.childElementCount === 1
        ? group.offsetWidth + parseFloat(getComputedStyle(group).columnGap)
        : 0;
      setCollapsed(entry.contentRect.width - saved < 48);
    });
    observer.observe(title);
    return () => observer.disconnect();
  }, [coarse]);

  return (
    <div ref={actions} className="flex items-center gap-1">
      {coarse && collapsed ? (
        <AppMenu>
          <AppMenuTrigger asChild>
            <DsButton variant="ghost" size="icon" iconOnly className={shellIconButtonClassName}
              disabled={isLoading} aria-label={t('common:more')} title={t('common:more')}>
              <DotsThree size={20} weight="bold" />
            </DsButton>
          </AppMenuTrigger>
          <AppMenuContent align="end">
            <AppMenuItem icon={<MagnifyingGlass size={16} />} disabled={isLoading} onClick={openMessageSearch}>
              {t('messageList.search.open')}
            </AppMenuItem>
            <AppMenuItem icon={<Plus size={16} />} disabled={isLoading} onClick={() => void createSession()}>
              {t('page.newSession')}
            </AppMenuItem>
          </AppMenuContent>
        </AppMenu>
      ) : children}
    </div>
  );
}

export function useChatPageLayout(deps: UseChatPageLayoutDeps) {
  const {
    currentSession, currentSessionId, expandGroup, currentSessionHasMessages,
    viewMode, t, sessionCount, createSession, isLoading,
    mobileResourcePanelOpen, finderBreadcrumbs, finderJumpToBreadcrumb,
    setMobileResourcePanelOpen, setSessionSheetOpen, setViewMode,
    mobileSandboxOpen, closeMobileSandbox, sandboxOwnerKey,
    openAppTitle, setReaderTitleHost, closeMobileOpenApp,
    groupEditorOpen, groupEditorMode, editingGroupName, currentSessionGroupName = null, isSmallScreen = false, closeGroupEditor,
    resourceMultiSelectActive, resourceMultiSelectToggleRef,
  } = deps;
  const hasDesktopHeaderHost = useHasDesktopHeaderHost();

  const sandboxInspectorOpen = useSandboxWorkbenchStore((state) => (
    selectSandboxWorkbenchOwnerState(state, sandboxOwnerKey).inspectorOpen
  ));
  const refreshSandboxSession = useSandboxWorkbenchStore((state) => state.refreshSession);
  const setSandboxInspectorOpen = useSandboxWorkbenchStore((state) => state.setInspectorOpen);

  const currentSessionGroupKey = currentSession ? (currentSession.groupId || 'ungrouped') : null;
  useEffect(() => {
    if (!currentSessionGroupKey) return;
    expandGroup(currentSessionGroupKey);
  }, [currentSessionId, currentSessionGroupKey, expandGroup]);

  const isEmptyNewChat = !currentSessionId || !currentSessionHasMessages;

  const isGroupEditorActive = groupEditorOpen && viewMode !== 'browser';
  const groupEditorTitle = groupEditorMode === 'edit'
    ? t('page.editGroup')
    : t('page.createGroup');

  const headerTitle = useMemo(() => {
    if (viewMode === 'browser') {
      return t('browser.titleWithCount', { count: sessionCount });
    }
    if (isGroupEditorActive) {
      return groupEditorTitle;
    }
    return currentSession?.title?.trim() || undefined;
  }, [viewMode, isGroupEditorActive, groupEditorTitle, currentSession?.title, t, sessionCount]);

  useDocumentTitle(isGroupEditorActive ? groupEditorTitle : currentSession?.title);

  const groupEditorDesktopBreadcrumbs = useMemo<DesktopBreadcrumbItem[]>(() => [
    {
      id: 'chat-root',
      label: t('sidebar:navigation.sessions', { defaultValue: '会话' }),
      onClick: closeGroupEditor,
    },
    ...(groupEditorMode === 'edit' && editingGroupName
      ? [{ id: 'chat-group', label: editingGroupName }]
      : []),
    {
      id: 'chat-group-editor',
      label: groupEditorTitle,
    },
  ], [closeGroupEditor, editingGroupName, groupEditorMode, groupEditorTitle, t]);

  useDesktopHeader(
    'chat-v2',
    {
      breadcrumbs: groupEditorDesktopBreadcrumbs,
    },
    [groupEditorDesktopBreadcrumbs],
    !isSmallScreen && hasDesktopHeaderHost && isGroupEditorActive,
  );

  const homepageNewChatAction = useMemo(() => (
    <DsButton
      variant="ghost"
      size="icon"
      iconOnly
      onClick={() => void createSession()}
      disabled={isLoading}
      className={shellIconButtonClassName}
      data-mobile-floating-menu-button
      aria-label={t('page.newSession')}
      title={t('page.newSession')}
    >
      <Plus size={21} weight="regular" />
    </DsButton>
  ), [createSession, isLoading, t]);

  const sessionSearchAction = useMemo(() => (
    <DsButton
      variant="ghost"
      size="icon"
      iconOnly
      onClick={openMessageSearch}
      disabled={isLoading || isEmptyNewChat}
      className={shellIconButtonClassName}
      aria-label={t('messageList.search.open', { defaultValue: '搜索消息' })}
      title={t('messageList.search.open', { defaultValue: '搜索消息' })}
    >
      <MagnifyingGlass size={20} />
    </DsButton>
  ), [isEmptyNewChat, isLoading, t]);

  const sessionNewChatAction = useMemo(() => (
    <DsButton
      variant="ghost"
      size="icon"
      iconOnly
      onClick={() => void createSession()}
      disabled={isLoading || isEmptyNewChat}
      className={shellIconButtonClassName}
      aria-label={t('page.newSession')}
      title={t('page.newSession')}
    >
      <Plus size={20} />
    </DsButton>
  ), [createSession, isEmptyNewChat, isLoading, t]);

  const browserNewChatAction = useMemo(() => (
    <DsButton
      variant="primary"
      size="icon"
      iconOnly
      onClick={() => {
        setViewMode('sidebar');
        void createSession();
      }}
      disabled={isLoading}
      aria-label={t('page.newSession')}
      title={t('page.newSession')}
    >
      <Plus size={20} />
    </DsButton>
  ), [createSession, isLoading, setViewMode, t]);

  const handleFinderBreadcrumbNavigate = useCallback((index: number) => {
    finderJumpToBreadcrumb(index);
  }, [finderJumpToBreadcrumb]);

  const isMinimalChatHeader = viewMode !== 'browser' && isEmptyNewChat;
  const trimmedSpaceName = currentSessionGroupName?.trim() || null;

  const chatHeaderTitleNode = useMemo(() => {
    if (viewMode === 'browser') return undefined;
    if (isMinimalChatHeader) {
      if (!trimmedSpaceName) return <></>;
      return (
        <div className="flex min-w-0 w-full max-w-full flex-col items-center justify-center overflow-hidden leading-tight">
          <span
            data-testid="chat-header-space-badge"
            title={trimmedSpaceName}
            className="inline-flex max-w-[180px] shrink-0 items-center gap-1 rounded-full border border-border/45 bg-muted/55 px-2.5 py-0.5 text-xs font-medium text-muted-foreground"
          >
            <FolderSimple size={12} className="shrink-0" aria-hidden="true" />
            <span className="min-w-0 truncate">{trimmedSpaceName}</span>
          </span>
        </div>
      );
    }
    if (!trimmedSpaceName) return undefined;
    return (
      <div className="flex min-w-0 w-full max-w-full flex-col justify-center overflow-hidden leading-tight">
        {headerTitle ? (
          <span className="min-w-0 truncate text-sm font-medium text-foreground">
            {headerTitle}
          </span>
        ) : null}
        <span
          data-testid="chat-header-space-badge"
          title={trimmedSpaceName}
          className="inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground"
        >
          <FolderSimple size={11} className="shrink-0" aria-hidden="true" />
          <span className="min-w-0 truncate">{trimmedSpaceName}</span>
        </span>
      </div>
    );
  }, [headerTitle, isMinimalChatHeader, trimmedSpaceName, viewMode]);

  useMobileHeader('chat-v2', mobileSandboxOpen ? {
    title: t('common:navigation.sandbox_workbench', '沙箱工作台'),
    showBackArrow: true,
    onMenuClick: closeMobileSandbox,
    rightActions: (
      <DsButton
        variant="ghost"
        size="icon"
        iconOnly
        onClick={() => setSandboxInspectorOpen(!sandboxInspectorOpen, sandboxOwnerKey)}
        aria-pressed={sandboxInspectorOpen}
        className={cn(
          shellIconButtonClassName,
          sandboxInspectorOpen && 'bg-primary/10 text-primary hover:bg-primary/15',
        )}
        aria-label={sandboxInspectorOpen
          ? t('workbench:sandbox.closeInspector', '收起检查器')
          : t('workbench:sandbox.openInspector', '打开检查器')}
        title={sandboxInspectorOpen
          ? t('workbench:sandbox.closeInspector', '收起检查器')
          : t('workbench:sandbox.openInspector', '打开检查器')}
      >
        <ListDashes size={20} />
      </DsButton>
    ),
  } : mobileResourcePanelOpen ? (
    openAppTitle !== null ? {
      title: openAppTitle || t('common:untitled', '未命名'),
      titleNode: setReaderTitleHost ? <div className="w-full min-w-0" ref={setReaderTitleHost} /> : undefined,
      showBackArrow: true,
      onMenuClick: closeMobileOpenApp,
      rightActions: (
        <DsButton
          variant="ghost"
          size="icon"
          iconOnly
          className={shellIconButtonClassName}
          onClick={() => openAppInLearningHubRef.current?.()}
          aria-label={t('page.openInLearningHub')}
          title={t('page.openInLearningHub')}
        >
          <ArrowSquareOut size={20} />
        </DsButton>
      ),
    } : {
      titleNode: (
        <MobileBreadcrumb
          rootTitle={t('learningHub:title')}
          breadcrumbs={finderBreadcrumbs}
          onNavigate={handleFinderBreadcrumbNavigate}
        />
      ),
      showBackArrow: true,
      onMenuClick: () => setMobileResourcePanelOpen(false),
      rightActions: (
        <DsButton
          variant="ghost"
          size="icon"
          iconOnly
          onClick={() => resourceMultiSelectToggleRef.current?.()}
          className={cn(
            shellIconButtonClassName,
            resourceMultiSelectActive && 'bg-primary/10 text-primary hover:bg-primary/15',
          )}
          aria-label={resourceMultiSelectActive
            ? t('learningHub:finder.canvas.exitMultiSelect')
            : t('learningHub:finder.canvas.multiSelect')}
          title={resourceMultiSelectActive
            ? t('learningHub:finder.canvas.exitMultiSelect')
            : t('learningHub:finder.canvas.multiSelect')}
        >
          <ListChecks size={20} />
        </DsButton>
      ),
    }
  ) : (groupEditorOpen && viewMode !== 'browser') ? {
    title: groupEditorMode === 'edit'
      ? t('page.editGroup')
      : t('page.createGroup'),
    showBackArrow: true,
    onMenuClick: closeGroupEditor,
    rightActions: (
      <DsButton
        variant="primary"
        size="sm"
        onClick={() => groupEditorSubmitRef.current?.()}
      >
        {t('common:save')}
      </DsButton>
    ),
  } : {
    title: isMinimalChatHeader ? undefined : headerTitle,
    titleNode: chatHeaderTitleNode,
    showMenu: viewMode !== 'browser',
    showBackArrow: viewMode === 'browser',
    onMenuClick: viewMode === 'browser'
      ? () => {
          setViewMode('sidebar');
          setSessionSheetOpen(true);
        }
      : () => setSessionSheetOpen(true),
    rightActions: viewMode === 'browser'
      ? browserNewChatAction
      : isMinimalChatHeader
        ? homepageNewChatAction
        : (
          <>
            {currentSessionId ? <GoalStatusChip sessionId={currentSessionId} compact /> : null}
            {currentSessionId && currentSessionHasMessages && (
              <ChatSessionMaterials key={currentSessionId} sessionId={currentSessionId} />
            )}
            <SessionHeaderActions createSession={createSession} isLoading={isLoading} t={t}>
              {sessionSearchAction}
              {sessionNewChatAction}
            </SessionHeaderActions>
          </>
        ),
  }, [
    currentSessionId, currentSessionHasMessages, homepageNewChatAction, sessionSearchAction, sessionNewChatAction, browserNewChatAction, headerTitle, chatHeaderTitleNode, mobileResourcePanelOpen, viewMode, isMinimalChatHeader,
    finderBreadcrumbs, handleFinderBreadcrumbNavigate, t,
    mobileSandboxOpen, closeMobileSandbox, openAppTitle, setReaderTitleHost, closeMobileOpenApp,
    sandboxOwnerKey, sandboxInspectorOpen, refreshSandboxSession, setSandboxInspectorOpen,
    groupEditorOpen, groupEditorMode, closeGroupEditor,
    setSessionSheetOpen,
    resourceMultiSelectActive, resourceMultiSelectToggleRef,
  ]);

  return {
    isEmptyNewChat,
    headerTitle,
  };
}
