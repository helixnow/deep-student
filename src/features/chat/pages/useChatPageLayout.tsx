import React, { useEffect, useMemo, useCallback } from 'react';
import { ArrowSquareOut, FolderSimple, ListChecks, MagnifyingGlass, Plus, SidebarSimple } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { shellIconButtonClassName } from '@/components/ui/buttonPrimitiveContract';
import { useMobileHeader } from '@/components/layout';
import {
  useDesktopHeader,
  useHasDesktopHeaderHost,
  type DesktopBreadcrumbItem,
} from '@/components/layout/DesktopHeaderContext';
import { useDocumentTitle } from '@/hooks/useDocumentTitle';
import { MobileBreadcrumb } from '@/features/learning-hub/components/MobileBreadcrumb';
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
  /** 移动端右屏正在展示沙箱工作台 */
  mobileSandboxOpen: boolean;
  /** 关闭移动端沙箱工作台（同时收起右屏） */
  closeMobileSandbox: () => void;
  /** 沙箱工作台 owner key：顶栏刷新/检查器动作定向到本页实例 */
  sandboxOwnerKey: SandboxOwnerKey;
  /** 移动端右屏正在展示的资源标题（null = 资源库列表，显示面包屑） */
  openAppTitle: string | null;
  /** 关闭右屏资源预览（回到资源库列表上一层） */
  closeMobileOpenApp: () => void;
  /** 分组编辑器（inline 子屏）是否打开 */
  groupEditorOpen: boolean;
  /** 分组编辑器模式（决定顶栏标题） */
  groupEditorMode: 'create' | 'edit';
  /** 正在编辑的学习空间名称（用于桌面端经典壳面包屑） */
  editingGroupName?: string | null;
  /** 当前会话所属学习空间名称（仅归属具体空间时传入；收件箱/未分组为 null） */
  currentSessionGroupName?: string | null;
  /** 是否处于小屏移动布局 */
  isSmallScreen?: boolean;
  /** 关闭分组编辑器（顶栏返回箭头 / Android 返回键） */
  closeGroupEditor: () => void;
  /** 移动端右屏资源库：多选模式是否激活（全局顶栏勾选按钮高亮） */
  resourceMultiSelectActive: boolean;
  /** 移动端右屏资源库：多选模式切换句柄（由 LearningHubSidebar 持续写入） */
  resourceMultiSelectToggleRef: React.MutableRefObject<(() => void) | null>;
}

export function useChatPageLayout(deps: UseChatPageLayoutDeps) {
  const {
    currentSession, currentSessionId, expandGroup, currentSessionHasMessages,
    viewMode, t, sessionCount, createSession, isLoading,
    mobileResourcePanelOpen, finderBreadcrumbs, finderJumpToBreadcrumb,
    setMobileResourcePanelOpen, setSessionSheetOpen, setViewMode,
    mobileSandboxOpen, closeMobileSandbox, sandboxOwnerKey,
    openAppTitle, closeMobileOpenApp,
    groupEditorOpen, groupEditorMode, editingGroupName, currentSessionGroupName = null, isSmallScreen = false, closeGroupEditor,
    resourceMultiSelectActive, resourceMultiSelectToggleRef,
  } = deps;
  const hasDesktopHeaderHost = useHasDesktopHeaderHost();

  // 沙箱右屏顶栏动作：嵌入形态 hideToolbar 后，Surface 自绘工具栏的
  // 刷新/检查器入口上移到全局顶栏（与 SandboxWorkbenchPage 独立视图对齐）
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

  // 空态判断：没有会话或当前会话没有消息，即为空态新对话
  // 有消息则可以新建对话，避免创建多个空对话
  const isEmptyNewChat = !currentSessionId || !currentSessionHasMessages;

  const isGroupEditorActive = groupEditorOpen && viewMode !== 'browser';
  const groupEditorTitle = groupEditorMode === 'edit'
    ? t('page.editGroup')
    : t('page.createGroup');

  // 根据视图模式配置顶栏
  const headerTitle = useMemo(() => {
    if (viewMode === 'browser') {
      return t('browser.titleWithCount', { count: sessionCount });
    }
    if (isGroupEditorActive) {
      return groupEditorTitle;
    }
    return currentSession?.title?.trim() || undefined;
  }, [viewMode, isGroupEditorActive, groupEditorTitle, currentSession?.title, t, sessionCount]);

  // 同步窗口标题栏
  useDocumentTitle(isGroupEditorActive ? groupEditorTitle : currentSession?.title);

  // 经典壳桌面端：创建/编辑学习空间时同步顶部面包屑，避免继续残留旧会话标题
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
      onClick={() => window.dispatchEvent(new CustomEvent(CHAT_OPEN_MESSAGE_SEARCH_EVENT))}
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

  // 📱 移动端资源库面包屑导航回调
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
        <div className="flex min-w-0 w-full max-w-full items-center justify-center overflow-hidden">
          <span
            data-testid="chat-header-space-badge"
            title={trimmedSpaceName}
            className="inline-flex max-w-[160px] max-[420px]:max-w-[140px] shrink-0 items-center gap-1 rounded-full border border-border/50 bg-muted/65 px-2.5 py-0.5 text-2xs font-medium text-muted-foreground"
          >
            <FolderSimple size={11} className="shrink-0" aria-hidden="true" />
            <span className="min-w-0 truncate">{trimmedSpaceName}</span>
          </span>
        </div>
      );
    }
    if (!trimmedSpaceName) return undefined;
    return (
      <div className="flex min-w-0 w-full max-w-full items-center gap-1.5 overflow-hidden">
        {headerTitle ? (
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
            {headerTitle}
          </span>
        ) : null}
        <span
          data-testid="chat-header-space-badge"
          title={trimmedSpaceName}
          className="inline-flex max-w-[120px] max-[420px]:max-w-[96px] max-[420px]:px-1.5 shrink-0 items-center gap-1 rounded-full border border-border/50 bg-muted/65 px-2 py-0.5 text-2xs font-medium text-muted-foreground"
        >
          <FolderSimple size={11} className="shrink-0" aria-hidden="true" />
          <span className="min-w-0 truncate">{trimmedSpaceName}</span>
        </span>
      </div>
    );
  }, [headerTitle, isMinimalChatHeader, trimmedSpaceName, viewMode]);

  // 顶栏分支与移动端可见内容一一对应：
  // 右屏（沙箱 > 资源预览 > 资源库列表）→ 中屏子屏（分组编辑器）→ 默认（浏览视图/聊天）
  useMobileHeader('chat-v2', mobileSandboxOpen ? {
    title: t('common:navigation.sandbox_workbench', '沙箱工作台'),
    showBackArrow: true,
    onMenuClick: closeMobileSandbox,
    rightActions: (
      <>
        <DsButton
          variant="ghost"
          size="icon"
          iconOnly
          onClick={() => setSandboxInspectorOpen(!sandboxInspectorOpen, sandboxOwnerKey)}
          className={cn(
            '[@media(pointer:coarse)]:!h-11 [@media(pointer:coarse)]:!w-11',
            sandboxInspectorOpen
              && 'bg-primary/10 text-primary hover:bg-primary/15',
          )}
          aria-label={sandboxInspectorOpen
            ? t('workbench:sandbox.closeInspector', '收起检查器')
            : t('workbench:sandbox.openInspector', '打开检查器')}
          title={sandboxInspectorOpen
            ? t('workbench:sandbox.closeInspector', '收起检查器')
            : t('workbench:sandbox.openInspector', '打开检查器')}
        >
          <SidebarSimple size={20} />
        </DsButton>
      </>
    ),
  } : mobileResourcePanelOpen ? (
    openAppTitle !== null ? {
      title: openAppTitle || t('common:untitled', '未命名'),
      showBackArrow: true,
      onMenuClick: closeMobileOpenApp,
      // ★ 右屏资源预览 fullScreen 形态隐藏了面板自带工具栏（renderOpenAppPanel），
      // 「在学习中心打开」入口上移全局顶栏；句柄由 ChatV2Page 挂载期间写入
      rightActions: (
        <DsButton
          variant="ghost"
          size="icon"
          iconOnly
          className="[@media(pointer:coarse)]:!h-11 [@media(pointer:coarse)]:!w-11"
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
      // ★ 学习资源面板不再自带次顶栏：仅把「勾选文件」切换按钮放到全局顶栏右上角
      rightActions: (
        <DsButton
          variant="ghost"
          size="icon"
          iconOnly
          onClick={() => resourceMultiSelectToggleRef.current?.()}
          className={cn(
            '[@media(pointer:coarse)]:!h-11 [@media(pointer:coarse)]:!w-11',
            resourceMultiSelectActive
              && 'bg-primary/10 text-primary hover:bg-primary/15',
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
    // ★ 子屏主操作上移全局顶栏：提交句柄由 GroupEditorPanel 挂载期间写入
    rightActions: (
      <DsButton
        variant="primary"
        className="[@media(pointer:coarse)]:!min-h-11"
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
            {/* goal 模式 P0：会话目标状态紧凑 chip（goal 为 null 时自渲染空） */}
            {currentSessionId ? <GoalStatusChip sessionId={currentSessionId} compact /> : null}
            {sessionSearchAction}
            {sessionNewChatAction}
          </>
        ),
  }, [
    currentSessionId, homepageNewChatAction, sessionSearchAction, sessionNewChatAction, browserNewChatAction, headerTitle, chatHeaderTitleNode, mobileResourcePanelOpen, viewMode, isMinimalChatHeader,
    finderBreadcrumbs, handleFinderBreadcrumbNavigate, t,
    mobileSandboxOpen, closeMobileSandbox, openAppTitle, closeMobileOpenApp,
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
