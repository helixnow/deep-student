import React from 'react';
import { createPortal } from 'react-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { shortcutManager } from '@/command-palette/registry/shortcutManager';
import { AppShellChrome, type AppShellChromeProps } from '../AppShellChrome';
import { useDesktopShellChatPanePortal } from '../DesktopShellHeaderPortal';

const platform = vi.hoisted(() => ({ windows: false, web: false }));

vi.mock('@/utils/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/platform')>()),
  isMacOS: () => false,
  isWindows: () => platform.windows,
  isWebUiShell: () => platform.web,
  isMobilePlatform: () => false,
}));

vi.mock('@/components/system-status/MigrationStatusBanner', () => ({
  MigrationStatusBanner: () => null,
}));
vi.mock('@/components/NotificationContainer', () => ({
  NotificationContainer: () => null,
}));
vi.mock('@/features/pomodoro/components/GlobalPomodoroWidget', () => ({
  GlobalPomodoroWidget: () => null,
}));
vi.mock('@/features/learning-today/DueMistakesReviewHost', () => ({
  DueMistakesReviewHost: () => null,
}));
vi.mock('@/components/exam-sprint', () => ({
  DailySprintHost: () => null,
}));
vi.mock('@/features/learning-hub', () => ({
  LearningHubNavigationProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/command-palette/CommandPaletteProvider', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/command-palette/CommandPaletteProvider')>(),
  CommandPaletteProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useCommandPalette: () => ({ isOpen: false, open: vi.fn() }),
}));
vi.mock('@/components/context-menu/TextContextMenu', () => ({
  TextContextMenuProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/layout', () => ({
  MobileLayoutProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  MobileHeaderProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  MobileHeaderNavProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  MobileHeaderActiveViewSync: () => null,
  MobileAppNavigationProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

function createProps(overrides: Partial<AppShellChromeProps> = {}): AppShellChromeProps {
  return {
    t: ((key: string) => key) as AppShellChromeProps['t'],
    isSmallScreen: false,
    workbenchActive: false,
    leftPanelCollapsed: false,
    currentView: 'settings',
    isDemoShell: false,
    commandPaletteNavigate: vi.fn(),
    toggleDarkMode: vi.fn(),
    isDarkMode: false,
    switchLanguage: vi.fn(),
    handleMobileAppNavigate: vi.fn(() => true),
    mobileHeaderCanGoBack: false,
    handleMobileHeaderBack: vi.fn(),
    unifiedCanGoBack: false,
    unifiedCanGoForward: false,
    unifiedGoBack: vi.fn(),
    unifiedGoForward: vi.fn(),
    desktopShellViewLabel: '设置',
    desktopShellHeaderBreadcrumb: '模型与 AI',
    cardsHubMobileTabs: undefined,
    handleViewChange: vi.fn(),
    setCurrentView: vi.fn(),
    layout: {
      appShellRef: { current: null },
      appShellCustomProperties: {},
      isDesktopSidebarSurfaceVisible: true,
      isDesktopSidebarResizing: false,
      shellTitlebarTopInset: 0,
      shellTitlebarOccupiedHeight: 40,
      desktopNavigationWidth: 260,
      desktopSidebarToggleLabel: 'Toggle sidebar',
      desktopSidebarResizeLabel: 'Resize sidebar',
      handleDesktopSidebarResizeStart: vi.fn(),
      handleDesktopSidebarResize: vi.fn(),
      handleDesktopSidebarResizeEnd: vi.fn(),
      toggleDesktopSidebar: vi.fn(),
    } as unknown as AppShellChromeProps['layout'],
    interactions: {
      navigationShortcuts: { back: 'Alt+Left', forward: 'Alt+Right' },
      commandPaletteTriggerRef: { current: null },
      handleDesktopTitlebarMouseDown: vi.fn(),
      handleHeaderHotzoneMouseDown: vi.fn(),
      handleHeaderHotzoneMouseMove: vi.fn(),
      handleHeaderHotzoneMouseUp: vi.fn(),
      handleHeaderHotzoneMouseLeave: vi.fn(),
      handleCreateChatSession: vi.fn(),
      openCommandPalette: vi.fn(),
    },
    toggleDesktopWindowMaximize: vi.fn(),
    activeShell: {
      sidebarKind: 'settings',
      sidebarOwnsBackNavigation: true,
      hideExpandedSidebarToggle: true,
      contentClass: 'settings-view',
    },
    currentChatHeaderTitle: '',
    currentChatHeaderGroupName: '',
    currentChatHeaderSessionId: null,
    saveCurrentChatHeaderTitle: vi.fn(async () => {}),
    setDesktopPageHeaderTarget: vi.fn(),
    setDesktopChatHeaderTarget: vi.fn(),
    desktopShellSidebarPortalValue: { target: null, currentView: 'settings' },
    desktopShellHeaderPortalValue: { target: null, chatHeaderTarget: null, currentView: 'settings' },
    desktopShellSidebarKind: 'settings',
    desktopShellSidebarLayers: [['settings', null]],
    registeredViewLayers: null,
    contentBodyRef: { current: null },
    maintenanceMode: false,
    maintenanceReason: '',
    maintenanceRequiresRestart: false,
    showCloudStorageSettings: false,
    setShowCloudStorageSettings: vi.fn(),
    debugPanelRequested: false,
    debugPanelOpenRequest: 0,
    welcomeOnboardingOpen: false,
    dismissWelcomeOnboarding: vi.fn(),
    ...overrides,
  };
}

describe('AppShellChrome desktop header breadcrumb', () => {
  it('tracks a rebound, disabled or restored palette shortcut while the tooltip is open', async () => {
    const id = 'global.command-palette';
    render(<AppShellChrome {...createProps()} />);
    const button = screen.getByRole('button', { name: '命令面板' });
    act(() => button.focus());
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip).toHaveTextContent('命令面板 (Ctrl+K)');
    try {
      act(() => { shortcutManager.setShortcut(id, 'mod+shift+j'); });
      expect(tooltip).toHaveTextContent('命令面板 (Ctrl+Shift+J)');
      act(() => shortcutManager.disableShortcut(id));
      expect(tooltip.textContent).toBe('命令面板');
    } finally {
      act(() => shortcutManager.resetShortcut(id));
    }
    expect(tooltip).toHaveTextContent('命令面板 (Ctrl+K)');
  });

  it('mounts the right pane control separately from chat search only on desktop chat', () => {
    function ChatPaneProbe() {
      const target = useDesktopShellChatPanePortal();
      return target ? createPortal(<button>画布</button>, target) : null;
    }
    const chatProps = createProps({
      currentView: 'chat-v2',
      desktopShellHeaderPortalValue: { currentView: 'chat-v2', target: null, chatHeaderTarget: null },
      registeredViewLayers: <ChatPaneProbe />,
    });
    const { container, rerender } = render(<AppShellChrome {...chatProps} />);
    const slot = container.querySelector('[data-shell-slot="chat-pane"]');
    expect(slot?.querySelector('button')?.textContent).toBe('画布');
    expect(slot?.closest('header')?.querySelector('[data-shell-slot="chat-search"]')).not.toBeNull();
    expect(slot?.nextElementSibling?.hasAttribute('data-no-drag')).toBe(true);

    rerender(<AppShellChrome {...chatProps} isSmallScreen />);
    expect(container.querySelector('[data-shell-slot="chat-pane"]')).toBeNull();
    rerender(<AppShellChrome {...createProps()} />);
    expect(container.querySelector('[data-shell-slot="chat-pane"]')).toBeNull();
  });

  it.each([false, true])('keeps the Windows buttons after the pane toggle (compact: %s)', (isSmallScreen) => {
    platform.windows = true;
    try {
      const props = createProps({ currentView: 'chat-v2', isSmallScreen });
      const { container, rerender } = render(<AppShellChrome {...props} />);
      const titlebar = container.querySelector<HTMLElement>('[data-shell-layer="window-chrome"]')!;
      fireEvent.mouseDown(titlebar, { button: 0 });
      expect(props.interactions.handleDesktopTitlebarMouseDown).toHaveBeenCalledTimes(1);
      expect(titlebar.querySelector('.desktop-shell-sidebar-top-accessory') !== null).toBe(!isSmallScreen);
      expect(container.querySelector('.desktop-shell-sidebar-track') !== null).toBe(!isSmallScreen);
      expect(container.querySelector('.desktop-shell-sidebar-resize-handle') !== null).toBe(!isSmallScreen);
      const slot = titlebar.querySelector('[data-shell-slot="chat-pane"]');
      const controls = slot?.nextElementSibling?.querySelectorAll<HTMLElement>('[data-shell-window-button]');
      expect(Array.from(controls ?? [], button => button.dataset.shellWindowButton))
        .toEqual(['minimize', 'maximize', 'close']);
      expect(container.querySelector('[data-shell-layer="workspace"]')).toHaveStyle({ paddingTop: '40px' });
      rerender(<AppShellChrome {...props} workbenchActive />);
      expect(container.querySelector('[data-shell-layer="window-chrome"]')).toBeNull();
      expect(container.querySelector('.desktop-shell-sidebar-track')).toBeNull();
      expect(container.querySelector('[data-shell-layer="workspace"]')).toHaveStyle({ paddingTop: '0px' });
      platform.web = true;
      rerender(<AppShellChrome {...props} />);
      expect(container.querySelector('[data-shell-window-controls]')).toBeNull();
      expect(container.querySelector('[data-shell-layer="window-chrome"]') !== null).toBe(!isSmallScreen);
      expect(container.querySelector('[data-shell-layer="workspace"]'))
        .toHaveStyle({ paddingTop: isSmallScreen ? '0px' : '40px' });
    } finally {
      platform.windows = false;
      platform.web = false;
    }
  });

  it('renders the settings category title in the topbar breadcrumb position', () => {
    const { container, rerender } = render(<AppShellChrome {...createProps()} />);

    const breadcrumb = container.querySelector('[data-shell-header-breadcrumb="true"]');
    expect(breadcrumb).not.toBeNull();
    expect(breadcrumb?.textContent).toBe('设置/模型与 AI');

    rerender(<AppShellChrome {...createProps({ desktopShellHeaderBreadcrumb: null })} />);
    expect(container.querySelector('[data-shell-header-breadcrumb="true"]')).toBeNull();
    expect(container.querySelector('.desktop-shell-header-title')?.textContent).toBe('设置');
  });
});
