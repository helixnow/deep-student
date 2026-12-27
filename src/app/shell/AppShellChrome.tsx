import React, { Suspense, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { CaretLeft, CaretRight, Terminal, Warning } from '@phosphor-icons/react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/shad/Tooltip';
import { cn } from '@/lib/utils';
import { DsButton } from '@/components/ui/DsButton';
import { coarseHitClassFor24 } from '@/components/ui/coarseHit';
import { DsDialog, DsDialogBody } from '@/components/ui/DsDialog';
import { WindowControls } from '@/components/WindowControls';
import { DesktopShellTitleEditor } from '@/components/DesktopShellTitleEditor';
import { NotificationContainer } from '@/components/NotificationContainer';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { MigrationStatusBanner } from '@/components/system-status/MigrationStatusBanner';
import { WelcomeOnboardingDialog } from '@/components/onboarding/WelcomeOnboardingDialog';
import {
  MobileLayoutProvider,
  MobileHeaderProvider,
  MobileHeaderNavProvider,
  MobileHeaderActiveViewSync,
  MobileAppNavigationProvider,
} from '@/components/layout';
import { CommandPaletteProvider, useCommandPalette, useCommandShortcut } from '@/command-palette/CommandPaletteProvider';
import { formatShortcut } from '@/command-palette/registry/shortcutUtils';
import { TextContextMenuProvider } from '@/components/context-menu/TextContextMenu';
import { GlobalPomodoroWidget } from '@/features/pomodoro/components/GlobalPomodoroWidget';
import { DueMistakesReviewHost } from '@/features/learning-today/DueMistakesReviewHost';
import { DailySprintHost } from '@/components/exam-sprint';
import { LearningHubNavigationProvider } from '@/features/learning-hub/LearningHubNavigationContext';
import { GoalStatusChip } from '@/features/chat/components/GoalStatusChip';
import { StudyComposeIcon } from '@/components/icons/StudySidebarIcons';
import { SidebarFrameIcon, SidebarFrameWithLeftRailIcon } from './DesktopShellIcons';
import { TauriAPI } from '@/utils/tauriApi';
import { getErrorMessage } from '@/utils/errorUtils';
import { isMacOS, isWebUiShell, isWindows } from '@/utils/platform';
import { APP_EVENTS, dispatchAppEvent } from '@/events';
import { setPendingSettingsTab } from '@/utils/pendingSettingsTab';
import { Z_INDEX } from '@/config/zIndex';
import type { CurrentView } from '@/types/navigation';
import type { ShellView } from '@/ui-kernel/contracts/shell';
import { LazyImportConversationDialog, PageLoadingFallback } from '@/lazyComponents';
import { DesktopShellSidebarLayers } from './DesktopShellSidebarLayers';
import { DesktopSidebarResizeHandle } from './DesktopSidebarResizeHandle';
import { DesktopShellSidebarPortalProvider } from './DesktopShellSidebarPortal';
import { DesktopShellHeaderPortalProvider } from './DesktopShellHeaderPortal';
import './AppShellChrome.css';
import {
  DesktopHeaderActiveViewSync,
  DesktopHeaderProvider,
  useDesktopHeaderContextSafe,
  type DesktopBreadcrumbItem,
} from '@/components/layout/DesktopHeaderContext';
import { DesktopBreadcrumbBar } from '@/components/layout/DesktopBreadcrumbBar';
import {
  DESKTOP_SHELL,
  getShellSidebarMaxWidth,
} from './desktopShell';
import {
  handleDesktopToolbarButtonClick,
  handleDesktopToolbarButtonMouseDown,
  handleHeaderHotzoneClick,
  handleHeaderHotzoneKeyDown,
} from './desktopHeaderHotzone';
import { useDesktopSidebarLayout } from './useDesktopSidebarLayout';
import { useDesktopWindowMaximizeToggle } from '@/app/hooks/useDesktopWindowMaximizeToggle';
import type { useDesktopTitlebarInteractions } from '@/app/hooks/useDesktopTitlebarInteractions';
import { LazyAgentBridge, LazyWorkbenchDesktop } from '@/app/workbench/lazyDesktop';

const CloudStorageSection = React.lazy(() =>
  import('@/features/settings/components/CloudStorageSection').then(m => ({ default: m.CloudStorageSection }))
);
const LazyCommandPalette = React.lazy(() =>
  import('@/command-palette/CommandPalette').then(m => ({ default: m.CommandPalette }))
);
const LazyGlobalDebugPanel = React.lazy(() => import('@/components/dev/GlobalDebugPanel'));
const LazyDevMobileRecoveryFab = React.lazy(() => import('@/dev/DevMobileRecoveryFab'));

function CommandPaletteOutlet() {
  const { isOpen } = useCommandPalette();
  const [hasOpened, setHasOpened] = useState(Boolean(isOpen));
  useEffect(() => {
    if (isOpen) setHasOpened(true);
  }, [isOpen]);
  if (!hasOpened && !isOpen) return null;
  return (
    <Suspense fallback={null}>
      <LazyCommandPalette />
    </Suspense>
  );
}

export interface AppShellChromeProps {
  t: TFunction;
  isSmallScreen: boolean;
  workbenchActive: boolean;
  leftPanelCollapsed: boolean;
  currentView: CurrentView;
  isDemoShell: boolean;

  /** 命令面板 / 主题 / 语言 */
  commandPaletteNavigate: (view: CurrentView, params?: Record<string, unknown>) => void;
  toggleDarkMode: () => void;
  isDarkMode: boolean;
  switchLanguage: (lang: 'zh-CN' | 'en-US') => void;

  /** 移动壳与全局导航 */
  handleMobileAppNavigate: (view: CurrentView) => boolean;
  mobileHeaderCanGoBack: boolean;
  handleMobileHeaderBack: () => void;
  unifiedCanGoBack: boolean;
  unifiedCanGoForward: boolean;
  unifiedGoBack: () => void;
  unifiedGoForward: () => void;
  desktopShellViewLabel: string;
  desktopShellHeaderBreadcrumb?: string | null;
  cardsHubMobileTabs: React.ReactNode;
  handleViewChange: (view: CurrentView) => void;
  setCurrentView: (view: CurrentView) => void;

  /** 侧栏布局（宽度、拖拽、标题栏高度、CSS 变量） */
  layout: ReturnType<typeof useDesktopSidebarLayout>;
  /** 标题栏热区 / 新建会话 / 命令面板触发 */
  interactions: ReturnType<typeof useDesktopTitlebarInteractions>;
  toggleDesktopWindowMaximize: () => void | Promise<void>;
  activeShell: ShellView['shell'] | undefined;
  currentChatHeaderTitle: string;
  currentChatHeaderGroupName: string;
  currentChatHeaderSessionId: string | null;
  saveCurrentChatHeaderTitle: (sessionId: string, title: string) => Promise<void>;
  setDesktopPageHeaderTarget: (node: HTMLDivElement | null) => void;
  setDesktopChatHeaderTarget: (node: HTMLDivElement | null) => void;

  /** 侧栏门户与保活层 */
  desktopShellSidebarPortalValue: React.ComponentProps<typeof DesktopShellSidebarPortalProvider>['value'];
  desktopShellHeaderPortalValue: React.ComponentProps<typeof DesktopShellHeaderPortalProvider>['value'];
  desktopShellSidebarKind: React.ComponentProps<typeof DesktopShellSidebarLayers>['activeKind'];
  desktopShellSidebarLayers: React.ComponentProps<typeof DesktopShellSidebarLayers>['layers'];
  registeredViewLayers: React.ReactNode;
  contentBodyRef: React.RefObject<HTMLDivElement | null>;

  /** 维护模式横幅 */
  maintenanceMode: boolean;
  maintenanceReason: string;
  maintenanceRequiresRestart: boolean;

  /** 全局浮层 */
  showImportConversation: boolean;
  setShowImportConversation: (open: boolean) => void;
  handleImportConversationSuccess: (mistakeId: string) => Promise<void>;
  showCloudStorageSettings: boolean;
  setShowCloudStorageSettings: (open: boolean) => void;
  debugPanelRequested: boolean;
  debugPanelOpenRequest: number;
  welcomeOnboardingOpen: boolean;
  dismissWelcomeOnboarding: () => void;
}

/**
 * App 的壳层渲染树：providers → 桌面标题栏 / 侧栏 / 工作区 → 全局浮层。
 *
 * W38：从 App.tsx 原样搬出（DOM 结构、data-* 属性、条件与事件绑定不变）。
 * 视图内容仍由 `useViewLayer` 组装的 `registeredViewLayers` 传入，保持 children 引用稳定。
 */
export function AppShellChrome(props: AppShellChromeProps) {
  const {
    t, isSmallScreen, workbenchActive, leftPanelCollapsed, currentView, isDemoShell,
    commandPaletteNavigate, toggleDarkMode, isDarkMode, switchLanguage,
    handleMobileAppNavigate, mobileHeaderCanGoBack, handleMobileHeaderBack,
    unifiedCanGoBack, unifiedCanGoForward, unifiedGoBack, unifiedGoForward,
    desktopShellViewLabel, desktopShellHeaderBreadcrumb, cardsHubMobileTabs, setCurrentView,
    layout, interactions, toggleDesktopWindowMaximize, activeShell,
    currentChatHeaderTitle, currentChatHeaderGroupName, currentChatHeaderSessionId,
    saveCurrentChatHeaderTitle, setDesktopPageHeaderTarget, setDesktopChatHeaderTarget,
    desktopShellSidebarPortalValue, desktopShellHeaderPortalValue,
    desktopShellSidebarKind, desktopShellSidebarLayers, registeredViewLayers, contentBodyRef,
    maintenanceMode, maintenanceReason, maintenanceRequiresRestart,
    showImportConversation, setShowImportConversation, handleImportConversationSuccess,
    showCloudStorageSettings, setShowCloudStorageSettings,
    debugPanelRequested, debugPanelOpenRequest, welcomeOnboardingOpen, dismissWelcomeOnboarding,
  } = props;

  const {
    appShellRef,
    appShellCustomProperties,
    isDesktopSidebarSurfaceVisible,
    isDesktopSidebarResizing,
    shellTitlebarTopInset,
    shellTitlebarOccupiedHeight,
    desktopNavigationWidth,
    desktopSidebarToggleLabel,
    desktopSidebarResizeLabel,
    handleDesktopSidebarResizeStart,
    handleDesktopSidebarResize,
    handleDesktopSidebarResizeEnd,
    toggleDesktopSidebar,
  } = layout;
  const {
    navigationShortcuts,
    commandPaletteTriggerRef,
    handleDesktopTitlebarMouseDown,
    handleHeaderHotzoneMouseDown,
    handleHeaderHotzoneMouseMove,
    handleHeaderHotzoneMouseUp,
    handleHeaderHotzoneMouseLeave,
    handleCreateChatSession,
  } = interactions;

  const [chatPaneTarget, setChatPaneTarget] = useState<HTMLDivElement | null>(null);
  const [pomodoroDock, setPomodoroDock] = useState<HTMLDivElement | null>(null);
  const headerPortalValue = React.useMemo(() => ({
    ...desktopShellHeaderPortalValue,
    chatPaneTarget,
  }), [desktopShellHeaderPortalValue, chatPaneTarget]);

  // The frameless Windows client needs its window buttons even in compact layouts.
  // Workbench owns a separate menu bar, and browsers supply their own frame.
  const windowsFrame = isWindows() && !isWebUiShell();
  const showTitlebar = !workbenchActive && (!isSmallScreen || windowsFrame);
  const windowActions = (
    <>
      {currentView === 'chat-v2' && (
        <div
          ref={setChatPaneTarget}
          data-shell-slot="chat-pane"
          data-no-drag
          className="pointer-events-none isolate flex h-full shrink-0 items-center justify-end empty:hidden"
        />
      )}
      <div className="flex shrink-0 items-center gap-2" data-no-drag>
        {windowsFrame && <WindowControls />}
      </div>
    </>
  );

  const desktopFloatingAccessoryOffset = isMacOS() ? DESKTOP_SHELL.macTrafficLightsSpacer + 16 : 16;
  const desktopHeaderNavHotzoneLabel = t('chatV2:page.newSession');
  const desktopHeaderIconButtonSize = 28;
  const desktopHeaderControlGap = 4;
  // 收起态标题栏前导控件 = 侧栏开关 + DesktopHeaderNavControls 的三个按钮
  const desktopCollapsedControlCount = 4;
  const desktopCollapsedLeadingWidth =
    desktopHeaderIconButtonSize * desktopCollapsedControlCount
    + desktopHeaderControlGap * (desktopCollapsedControlCount - 1)
    + 16;
  const desktopTitlebarLeadingInset = !isSmallScreen && leftPanelCollapsed
    ? (isMacOS() ? DESKTOP_SHELL.macTrafficLightsSpacer : 0) + 16 + desktopCollapsedLeadingWidth
    : 0;
  const desktopHeaderNewSessionTooltipLabel = currentChatHeaderGroupName
    ? t('chatV2:page.newSessionInGroup', { groupName: currentChatHeaderGroupName })
    : desktopHeaderNavHotzoneLabel;
  const shouldShowDesktopSidebarToggle = !activeShell?.hideExpandedSidebarToggle || leftPanelCollapsed;
  const shouldShowDesktopHeaderNavControls =
    !(activeShell?.sidebarOwnsBackNavigation ?? false) || leftPanelCollapsed;
  const desktopHeaderNavControls = (
    <DesktopHeaderNavControls
      canGoBack={unifiedCanGoBack}
      canGoForward={unifiedCanGoForward}
      onGoBack={unifiedGoBack}
      onGoForward={unifiedGoForward}
      onNewSession={handleCreateChatSession}
      onTitlebarDoubleClick={toggleDesktopWindowMaximize}
      newSessionLabel={desktopHeaderNewSessionTooltipLabel}
      showNewSession={leftPanelCollapsed}
      backTitle={t('common:navigation.back_tooltip', { shortcut: navigationShortcuts.back })}
      backLabel={t('common:navigation.back')}
      forwardTitle={t('common:navigation.forward_tooltip', { shortcut: navigationShortcuts.forward })}
      forwardLabel={t('common:navigation.forward')}
    />
  );
  const desktopSidebarTopAccessoryContent = (
    <div className="flex min-w-0 items-center gap-1.5">
      {shouldShowDesktopSidebarToggle ? (
        <DesktopSidebarAccessory
          onToggle={toggleDesktopSidebar}
          label={desktopSidebarToggleLabel}
          collapsed={leftPanelCollapsed}
        />
      ) : null}
      {shouldShowDesktopHeaderNavControls ? desktopHeaderNavControls : null}
    </div>
  );

  return (
    <CommandPaletteProvider
        currentView={currentView}
        workbenchActive={workbenchActive}
        navigate={commandPaletteNavigate}
        toggleTheme={toggleDarkMode}
        isDarkMode={isDarkMode}
        switchLanguage={switchLanguage}
      >
      <Suspense fallback={null}>
        <LazyAgentBridge workbenchActive={workbenchActive} />
      </Suspense>
      <TextContextMenuProvider>
      <MobileLayoutProvider>
      <MobileAppNavigationProvider navigate={handleMobileAppNavigate}>
      <MobileHeaderProvider>
      {/* ★ 移动端顶栏活跃视图同步 - 必须在 MobileHeaderProvider 内部 */}
      <MobileHeaderActiveViewSync activeView={currentView} />
      <MobileHeaderNavProvider
        value={{
          canGoBack: mobileHeaderCanGoBack,
          onBack: handleMobileHeaderBack,
          canGoForward: unifiedCanGoForward,
          onForward: unifiedGoForward,
          fallbackTitle: desktopShellViewLabel,
          accessory: cardsHubMobileTabs,
        }}
      >
      <LearningHubNavigationProvider>
      <DesktopHeaderProvider>
      <DesktopHeaderActiveViewSync activeView={currentView} />
      <DesktopShellSidebarPortalProvider value={desktopShellSidebarPortalValue}>
      <DesktopShellHeaderPortalProvider value={headerPortalValue}>
      <div
        ref={appShellRef}
        data-shell-role="app-shell"
        data-sidebar-visible={isDesktopSidebarSurfaceVisible ? 'true' : 'false'}
        data-sidebar-resizing={isDesktopSidebarResizing ? 'true' : 'false'}
        className={cn(
          'relative flex h-dvh w-full overflow-hidden font-sans text-foreground'
          // 背景由 src/shared/styles/app.css 的 [data-shell-role="app-shell"] 规则根据 data-sidebar-visible
          // 切换到 --shell-navigation-surface / --shell-backdrop，保证工作区左下凹角
          // 透出的颜色与侧边栏严格同源，避免主题切换时出现色差（与左上凹角一致）。
          //
          // 注意：刻意不在此层加 `transition-colors duration-500`。
          // 工作区圆角凹陷处会透出本层背景；如果本层做颜色过渡，而相邻的 workspace、
          // titlebar 是瞬间变色，主题切换中间帧就会出现色差（左下凹角白底闪烁问题）。
          // 业界最佳实践（ Linear / VS Code）：主题切换瞬间生效，避免接缝问题。
        )}
        style={appShellCustomProperties}
      >
        {/* Skip navigation link for keyboard accessibility */}
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:absolute focus:z-[9999] focus:top-2 focus:left-2 focus:px-4 focus:py-2 focus:bg-primary focus:text-primary-foreground focus:rounded-md focus:text-sm focus:font-medium focus:shadow-lg"
        >
          {t('common:aria.skip_to_main_content')}
        </a>

        {/* 桌面端：固定顶部栏。工作台模式不渲染——窗口拖拽与 Win 三键
            全部由 Workbench StatusBar（wb-menubar）接管。 */}
        {showTitlebar && (
        <header
          data-shell-layer="window-chrome"
          data-sidebar-visible={isDesktopSidebarSurfaceVisible ? 'true' : 'false'}
          className="desktop-shell-titlebar fixed top-0 left-0 right-0 flex motion-reduce:transition-none"
          style={{
            zIndex: Z_INDEX.desktopTitlebar,
            paddingTop: `${shellTitlebarTopInset}px`,
            height: `${shellTitlebarOccupiedHeight}px`,
            minHeight: `${shellTitlebarOccupiedHeight}px`,
          }}
          onMouseDown={handleDesktopTitlebarMouseDown}
        >
          {isSmallScreen ? (
            <div className="desktop-shell-header-cell relative flex w-full min-w-0 items-center justify-end pl-4 pr-2">
              <span className="mr-auto truncate text-sm font-medium text-muted-foreground">DeepStudent</span>
              {windowActions}
            </div>
          ) : (
            <>
              <div
                className="desktop-shell-sidebar-top-accessory"
                data-no-drag
                style={{
                  left: `${desktopFloatingAccessoryOffset}px`,
                  top: `${shellTitlebarTopInset}px`,
                  height: `${DESKTOP_SHELL.titlebarBaseHeight}px`,
                }}
              >
                <div className="pointer-events-auto inline-flex h-full items-center">
                  {desktopSidebarTopAccessoryContent}
                </div>
              </div>

              <div
                className={cn(
                  'desktop-shell-header-cell desktop-shell-header-cell--nav relative z-10 flex min-w-0 shrink-0 items-center justify-end overflow-hidden',
                  leftPanelCollapsed ? 'px-0' : 'px-4'
                )}
                style={{
                  width: 'var(--shell-navigation-width)',
                }}
              >
                <div
                  className="desktop-shell-header-hotzone absolute inset-0 z-0 flex min-w-0 items-center justify-end"
                  data-no-drag
                  data-shell-hotzone="desktop-nav"
                  role="button"
                  tabIndex={0}
                  aria-label={desktopHeaderNewSessionTooltipLabel}
                  onMouseDown={handleHeaderHotzoneMouseDown}
                  onMouseMove={handleHeaderHotzoneMouseMove}
                  onMouseUp={handleHeaderHotzoneMouseUp}
                  onMouseLeave={handleHeaderHotzoneMouseLeave}
                  onClick={(event) => handleHeaderHotzoneClick(event, handleCreateChatSession)}
                  onKeyDown={(event) => handleHeaderHotzoneKeyDown(event, handleCreateChatSession)}
                >
                  {isMacOS() && <div className="flex-shrink-0" style={{ width: DESKTOP_SHELL.macTrafficLightsSpacer }} />}
                </div>
              </div>

              <div
                data-sidebar-visible={isDesktopSidebarSurfaceVisible ? 'true' : 'false'}
                className="desktop-shell-header-cell desktop-shell-header-cell--workspace relative z-10 flex flex-1 min-w-0 items-center justify-between gap-2 px-5"
                style={{ paddingLeft: `${20 + desktopTitlebarLeadingInset}px` }}
              >
                <DesktopWorkspaceLeading
                  t={t}
                  activeShell={activeShell}
                  desktopShellViewLabel={desktopShellViewLabel}
                  desktopShellHeaderBreadcrumb={desktopShellHeaderBreadcrumb}
                  currentChatHeaderSessionId={currentChatHeaderSessionId}
                  currentChatHeaderTitle={currentChatHeaderTitle}
                  currentChatHeaderGroupName={currentChatHeaderGroupName}
                  saveCurrentChatHeaderTitle={saveCurrentChatHeaderTitle}
                  onCommandPaletteReady={(trigger) => { commandPaletteTriggerRef.current = trigger; }}
                />

                {/* 弹性空白区 + 兼容历史 toolbarSlot（不挂 data-no-drag，保证全站空白区可拖拽/双击最大化） */}
                {activeShell?.toolbarSlot ? (
                  <div
                    ref={setDesktopPageHeaderTarget}
                    className="h-full min-w-0 flex-1"
                    data-shell-slot={activeShell.toolbarSlot}
                  />
                ) : null}

                <div
                  ref={setDesktopChatHeaderTarget}
                  className="flex h-full min-w-0 flex-1 items-center justify-end"
                  data-shell-slot="chat-search"
                />

                <DesktopWorkspaceActions />

                {windowActions}
              </div>
            </>
          )}
        </header>
        )}

        {/* 桌面端：主导航侧边栏（workbench 模式下隐藏，导航职责移交 Dock，设计 §3.1） */}
        {!isSmallScreen && !workbenchActive ? (
          <div
            className="desktop-shell-sidebar-track t-resize"
            style={{ width: 'var(--shell-navigation-width)' }}
          >
            <div className="desktop-shell-sidebar-motion-surface">
              <DesktopShellSidebarLayers
                activeKind={desktopShellSidebarKind}
                layers={desktopShellSidebarLayers}
              />
            </div>
          </div>
        ) : null}

        {!isSmallScreen && !workbenchActive && !leftPanelCollapsed ? (
          <DesktopSidebarResizeHandle
            label={desktopSidebarResizeLabel}
            width={desktopNavigationWidth}
            minWidth={DESKTOP_SHELL.navigationMinWidth}
            maxWidth={layout.maxSidebarWidth ?? getShellSidebarMaxWidth(typeof window === 'undefined' ? undefined : window.innerWidth)}
            onResizeStart={handleDesktopSidebarResizeStart}
            onResize={handleDesktopSidebarResize}
            onResizeEnd={handleDesktopSidebarResizeEnd}
          />
        ) : null}

        <div
          data-shell-layer="workspace"
          data-sidebar-visible={isDesktopSidebarSurfaceVisible ? 'true' : 'false'}
          className="desktop-shell-workspace flex flex-1 flex-col h-full min-w-0 relative overflow-hidden"
          style={{
            paddingTop: showTitlebar ? `${shellTitlebarOccupiedHeight}px` : 0,
          }}
        >
          <MigrationStatusBanner />

          {/* 维护模式全局横幅 */}
          {maintenanceMode && (
            <div
              role="status"
              aria-live="polite"
              className="flex items-center gap-2 px-4 py-2 bg-warning/15 border-b border-warning/30 text-warning text-sm"
            >
              <Warning size={16} className="shrink-0" />
              <span className="font-medium shrink-0">{t('common:maintenance.banner_title')}</span>
              <span className="flex-1 truncate">
                {maintenanceReason || t('common:maintenance.banner_description')}
              </span>
              <DsButton
                variant="ghost"
                size="sm"
                className={cn(
                  'shrink-0 text-warning hover:bg-warning/20 hover:text-warning px-2 text-xs',
                  coarseHitClassFor24,
                )}
                onClick={() => {
                  if (maintenanceRequiresRestart) {
                    void (async () => {
                      try {
                        await TauriAPI.restartApp();
                        if (import.meta.env.DEV) window.location.reload();
                      } catch (error: unknown) {
                        showGlobalNotification(
                          'error',
                          getErrorMessage(error),
                          t('common:maintenance.restart_failed'),
                        );
                      }
                    })();
                    return;
                  }
                  setPendingSettingsTab('data-governance');
                  dispatchAppEvent(APP_EVENTS.SETTINGS_NAVIGATE_TAB, { tab: 'data-governance' });
                  if (!workbenchActive) {
                    setCurrentView('settings');
                  }
                }}
              >
                {t(
                  maintenanceRequiresRestart
                    ? 'common:maintenance.restart_now'
                    : 'common:maintenance.go_to_data_governance',
                )}
              </DsButton>
            </div>
          )}

          <main
            id="main-content"
            role="main"
            className={cn(
              "flex-1 relative overflow-hidden w-full"
            )}
            data-tour-id="analysis-main"
          >
            <div
              ref={contentBodyRef}
              className={cn(
                'content-body w-full h-full relative',
                activeShell?.contentClass,
                // 学习桌面大量 transform（视差/Dock/AppsPanel）；content-body 的
                // contain:layout 会在 WebView2 上裁错合成脏区，表现为半屏撕裂。
                workbenchActive && 'content-body--workbench',
              )}
            >
              {workbenchActive ? (
              /* ★ Workbench 学习桌面：独立 lazy chunk，替换整个视图层；
                 关闭开关即卸载整棵树回到下方 legacy 视图（布局快照保留在磁盘） */
              <Suspense fallback={<PageLoadingFallback />}>
                <LazyWorkbenchDesktop />
              </Suspense>
              ) : (
              registeredViewLayers
              )}

            </div>
          </main>
          <DailySprintHost />
          <div ref={setPomodoroDock} data-shell-slot="pomodoro" className="shrink-0 empty:hidden" />
        </div>

      </div>
      {/* CmdK 由 Notes 模块内部管理 */}
      {/* 全局通知容器 */}
      <NotificationContainer />

      {/* 导入对话弹窗 - 全局挂载，确保在任意视图和 Workbench 模式下均可打开 */}
      {showImportConversation && (
        <Suspense fallback={null}>
          <LazyImportConversationDialog
            open={showImportConversation}
            onOpenChange={setShowImportConversation}
            onImportSuccess={(conversationId) => {
              void handleImportConversationSuccess(conversationId ?? '');
            }}
          />
        </Suspense>
      )}

      {/* 云存储配置弹窗 - 移到全局位置避免被 renderViewLayer 的 visibility 影响 */}
      <DsDialog
        open={showCloudStorageSettings}
        onOpenChange={setShowCloudStorageSettings}
        aria-label={t('cloudStorage:title', { defaultValue: '云存储' })}
        maxWidth="max-w-[min(94vw,640px)]"
        className="w-[min(94vw,640px)] max-h-[min(88dvh,780px)]"
      >
        <DsDialogBody>
          <Suspense fallback={<PageLoadingFallback />}>
            <CloudStorageSection isDialog />
          </Suspense>
        </DsDialogBody>
      </DsDialog>
      {/* 全局悬浮调试面板（按需懒加载，避免生产首包引入调试模块）；演示壳不出现 */}
      {debugPanelRequested && !isDemoShell && (
        <Suspense fallback={null}>
          <LazyGlobalDebugPanel openRequest={debugPanelOpenRequest} />
        </Suspense>
      )}

      {import.meta.env.DEV && isSmallScreen && !isDemoShell && (
        <Suspense fallback={null}>
          <LazyDevMobileRecoveryFab />
        </Suspense>
      )}

      {/* 命令面板（首次打开时按需懒加载，避免把搜索依赖链拖入首屏启动闭包） */}
      <CommandPaletteOutlet />

      {/* Global Pomodoro Timer（workbench 激活时药丸让位给菜单栏/番茄窗投射） */}
      <GlobalPomodoroWidget workbenchActive={workbenchActive} dockTarget={pomodoroDock} />

      {/* 跨题目集的到期错题复习（「今日待复习 · 错题」各入口共用，两种壳都挂在这里） */}
      <DueMistakesReviewHost />

      {/* 🆕 首启欢迎引导（协议同意后、未配置 AI 服务时展示一次） */}
      {welcomeOnboardingOpen && (
        <WelcomeOnboardingDialog
          onConfigure={() => {
            dismissWelcomeOnboarding();
            setPendingSettingsTab('apis');
            dispatchAppEvent(APP_EVENTS.SETTINGS_NAVIGATE_TAB, { tab: 'apis' });
            if (!workbenchActive) {
              setCurrentView('settings');
            }
          }}
          onSkip={dismissWelcomeOnboarding}
        />
      )}

      {/* 调试面板入口由全局悬浮按钮统一控制 */}
      </DesktopShellHeaderPortalProvider>
      </DesktopShellSidebarPortalProvider>
      </DesktopHeaderProvider>
      </LearningHubNavigationProvider>
      </MobileHeaderNavProvider>
      </MobileHeaderProvider>
      </MobileAppNavigationProvider>
      </MobileLayoutProvider>
      </TextContextMenuProvider>
      </CommandPaletteProvider>
  );
}

/**
 * 桌面端右侧顶栏左区：统一固定 `[>_ 命令面板] + [面包屑]` 骨架。
 * 仅本子组件订阅 DesktopHeaderContext，避免页面注册顶栏配置时触发整个 AppShellChrome 重渲染。
 */
function DesktopWorkspaceLeading({
  t,
  activeShell,
  desktopShellViewLabel,
  desktopShellHeaderBreadcrumb,
  currentChatHeaderSessionId,
  currentChatHeaderTitle,
  currentChatHeaderGroupName,
  saveCurrentChatHeaderTitle,
  onCommandPaletteReady,
}: {
  t: TFunction;
  activeShell: ShellView['shell'] | undefined;
  desktopShellViewLabel: string;
  desktopShellHeaderBreadcrumb?: string | null;
  currentChatHeaderSessionId: string | null;
  currentChatHeaderTitle: string;
  currentChatHeaderGroupName: string;
  saveCurrentChatHeaderTitle: (sessionId: string, title: string) => Promise<void>;
  onCommandPaletteReady: (trigger: (() => void) | null) => void;
}) {
  const headerCtx = useDesktopHeaderContextSafe();
  const registeredConfig = headerCtx?.config ?? null;

  const chatBreadcrumbs: DesktopBreadcrumbItem[] | null =
    activeShell?.chatHeader && currentChatHeaderSessionId && currentChatHeaderTitle
      ? [
          {
            id: 'chat-root',
            label: t('sidebar:navigation.sessions', { defaultValue: '会话' }),
          },
          ...(currentChatHeaderGroupName
            ? [{ id: 'chat-group', label: currentChatHeaderGroupName }]
            : []),
          {
            id: `chat-session-${currentChatHeaderSessionId}`,
            label: desktopShellViewLabel,
            render: (
              <DesktopShellTitleEditor
                key={currentChatHeaderSessionId}
                sessionId={currentChatHeaderSessionId}
                title={desktopShellViewLabel}
                renameLabel={t('chatV2:page.renameSession')}
                emptyTitleError={t('chatV2:page.renameEmptyError')}
                saveError={t('chatV2:page.renameFailed')}
                onSave={saveCurrentChatHeaderTitle}
                className="desktop-shell-header-title"
              />
            ),
          },
        ]
      : null;

  const fallbackBreadcrumbs: DesktopBreadcrumbItem[] = desktopShellHeaderBreadcrumb
    ? [
        { id: 'view-root', label: desktopShellViewLabel },
        { id: 'view-sub', label: desktopShellHeaderBreadcrumb },
      ]
    : [{ id: 'view-root', label: desktopShellViewLabel }];

  const hasRegisteredBreadcrumbs = Boolean(
    registeredConfig?.breadcrumbs && registeredConfig.breadcrumbs.length > 0,
  );
  const breadcrumbs =
    (hasRegisteredBreadcrumbs ? registeredConfig!.breadcrumbs! : null) ??
    chatBreadcrumbs ??
    fallbackBreadcrumbs;

  const meta = !hasRegisteredBreadcrumbs && chatBreadcrumbs ? (
    <>
      <GoalStatusChip sessionId={currentChatHeaderSessionId!} />
      {registeredConfig?.meta}
    </>
  ) : (
    registeredConfig?.meta
  );

  return (
    <div className="flex min-w-0 max-w-full shrink items-center gap-2.5">
      <CommandPaletteButton onOpenReady={onCommandPaletteReady} />
      <DesktopBreadcrumbBar items={breadcrumbs} meta={meta} />
    </div>
  );
}

/** 桌面端右侧顶栏动作区（仅在当前视图注册 actions 时渲染） */
function DesktopWorkspaceActions() {
  const headerCtx = useDesktopHeaderContextSafe();
  const actions = headerCtx?.config?.actions;
  if (!actions) return null;

  return (
    <div
      data-no-drag
      data-shell-header-actions="true"
      className="flex shrink-0 items-center gap-1.5"
    >
      {actions}
    </div>
  );
}

/**
 * 命令面板按钮 - 用于顶部栏（全站常驻，点击仅打开命令面板）
 */
function CommandPaletteButton({
  className,
  onOpenReady,
}: {
  className?: string;
  onOpenReady?: (trigger: (() => void) | null) => void;
}) {
  const { open } = useCommandPalette();
  const { t } = useTranslation('common');
  const label = t('common:command_palette_label');
  const binding = useCommandShortcut('global.command-palette', 'mod+k');
  const shortcut = formatShortcut(binding ?? '');

  useEffect(() => {
    onOpenReady?.(open);

    return () => {
      onOpenReady?.(null);
    };
  }, [onOpenReady, open]);
  
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <DsButton
          variant="ghost"
          size="icon"
          data-no-drag
          onClick={open}
          aria-label={label}
          className={cn('desktop-shell-toolbar-button lg:h-7 lg:w-7 lg:min-h-7 lg:min-w-7 rounded-lg shrink-0', className)}
        >
          <Terminal size={16} />
        </DsButton>
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {shortcut ? t('common:label_with_shortcut', { label, shortcut }) : label}
      </TooltipContent>
    </Tooltip>
  );
}

function DesktopSidebarAccessory({
  onToggle,
  label,
  collapsed,
}: {
  onToggle: () => void;
  label: string;
  collapsed: boolean;
}) {
  return (
    <div className="desktop-shell-accessory-group flex min-w-0 items-center">
      <Tooltip>
        <TooltipTrigger asChild>
          <DsButton
            variant="ghost"
            size="icon"
            onClick={onToggle}
            className="desktop-shell-toolbar-button desktop-shell-accessory-button lg:h-7 lg:w-7 lg:min-h-7 lg:min-w-7 rounded-lg"
            aria-label={label}
          >
            {collapsed ? <SidebarFrameIcon /> : <SidebarFrameWithLeftRailIcon />}
          </DsButton>
        </TooltipTrigger>
        <TooltipContent side="bottom">{label}</TooltipContent>
      </Tooltip>
    </div>
  );
}

function DesktopHeaderNavControls({
  canGoBack,
  canGoForward,
  onGoBack,
  onGoForward,
  onNewSession,
  onTitlebarDoubleClick,
  newSessionLabel,
  showNewSession,
  backTitle,
  backLabel,
  forwardTitle,
  forwardLabel,
}: {
  canGoBack: boolean;
  canGoForward: boolean;
  onGoBack: () => void;
  onGoForward: () => void;
  onNewSession: () => void;
  onTitlebarDoubleClick: () => void | Promise<void>;
  newSessionLabel: string;
  showNewSession: boolean;
  backTitle: string;
  backLabel: string;
  forwardTitle: string;
  forwardLabel: string;
}) {
  return (
    <div
      className="desktop-shell-toolbar-group"
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex">
            <DsButton
              variant="ghost"
              size="icon"
              onClick={onGoBack}
              disabled={!canGoBack}
              className="desktop-shell-toolbar-button lg:h-7 lg:w-7 lg:min-h-7 lg:min-w-7 rounded-lg"
              aria-label={backLabel}
            >
              <CaretLeft size={16} />
            </DsButton>
          </span>
        </TooltipTrigger>
        <TooltipContent side="bottom">{backTitle}</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex">
            <DsButton
              variant="ghost"
              size="icon"
              onClick={onGoForward}
              disabled={!canGoForward}
              className="desktop-shell-toolbar-button lg:h-7 lg:w-7 lg:min-h-7 lg:min-w-7 rounded-lg"
              aria-label={forwardLabel}
            >
              <CaretRight size={16} />
            </DsButton>
          </span>
        </TooltipTrigger>
        <TooltipContent side="bottom">{forwardTitle}</TooltipContent>
      </Tooltip>
      {showNewSession ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <DsButton
              variant="ghost"
              size="icon"
              onMouseDown={(event) => handleDesktopToolbarButtonMouseDown(event, onTitlebarDoubleClick)}
              onClick={(event) => handleDesktopToolbarButtonClick(event, onNewSession)}
              className="desktop-shell-toolbar-button lg:h-7 lg:w-7 lg:min-h-7 lg:min-w-7 rounded-lg"
              aria-label={newSessionLabel}
            >
              <StudyComposeIcon className="h-4 w-4" />
            </DsButton>
          </TooltipTrigger>
          <TooltipContent side="bottom">{newSessionLabel}</TooltipContent>
        </Tooltip>
      ) : null}
    </div>
  );
}
