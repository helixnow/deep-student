import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { act, fireEvent, render as renderRoot, screen, waitFor, within, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOfficialUiTestKernel } from '@/ui-plugins/testing/render';
import { UiKernelProvider } from '@/ui-kernel/react';
import type { UiKernel } from '@/ui-kernel/kernel';
import { ModernSidebar, reorderSidebarSessionGroups } from '@/components/ModernSidebar';
import { __resetSessionListStoreForTests, useSessionListStore } from '@/features/chat/stores/sessionListStore';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import {
  markChatPageReady,
  peekPendingChatNavigation,
  resetChatNavigationHandshakeForTest,
} from '@/shared/pendingChatNavigation';
import { COMMAND_EVENTS } from '@/command-palette/hooks/useCommandEvents';
import { rememberCardsHubView, resetCardsHubMemoryForTests } from '@/app/navigation/cardsHub';

let kernel: UiKernel;
beforeAll(async () => { kernel = await createOfficialUiTestKernel(); });
afterAll(async () => { cleanup(); await kernel.dispose(); });
const render: typeof renderRoot = (ui, options) => renderRoot(ui, {
  ...options,
  wrapper: ({ children }) => <UiKernelProvider kernel={kernel}>{children}</UiKernelProvider>,
});

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
}));

const { getCurrentSessionIdMock } = vi.hoisted(() => ({
  getCurrentSessionIdMock: vi.fn(),
}));

const { getAllSessionIdsMock } = vi.hoisted(() => ({
  getAllSessionIdsMock: vi.fn(() => []),
}));

const { getSessionStoreMock } = vi.hoisted(() => ({
  getSessionStoreMock: vi.fn(),
}));

const { showGlobalNotificationMock } = vi.hoisted(() => ({
  showGlobalNotificationMock: vi.fn(),
}));

const { openSessionSearchMock } = vi.hoisted(() => ({
  openSessionSearchMock: vi.fn(),
}));

vi.mock('@/components/ui/app-menu/AppMenu', async (importOriginal) => {
  const React = require('react');

  const AppMenuContext = React.createContext(null);

  return {
    ...await importOriginal<typeof import('@/components/ui/app-menu/AppMenu')>(),
    AppMenu: ({ children, open = false, onOpenChange }) => {
      const [internalOpen, setInternalOpen] = React.useState(open);
      const handleOpenChange = (nextOpen) => {
        setInternalOpen(nextOpen);
        onOpenChange?.(nextOpen);
      };
      return (
        <AppMenuContext.Provider value={{ open: internalOpen, setOpen: handleOpenChange }}>
          {children}
        </AppMenuContext.Provider>
      );
    },
    AppMenuTrigger: ({ children }) => {
      const ctx = React.useContext(AppMenuContext);
      if (!React.isValidElement(children) || !ctx) return <>{children}</>;
      return React.cloneElement(children, {
        onClick: (event) => {
          children.props.onClick?.(event);
          ctx.setOpen(!ctx.open);
        },
        onContextMenu: (event) => {
          children.props.onContextMenu?.(event);
          ctx.setOpen(true);
        },
      });
    },
    AppMenuContent: ({ children }) => {
      const ctx = React.useContext(AppMenuContext);
      if (!ctx?.open) return null;
      return <div data-testid="modern-sidebar-context-menu">{children}</div>;
    },
    AppMenuGroup: ({ children }) => <div>{children}</div>,
    AppMenuSeparator: () => <div data-testid="modern-sidebar-context-menu-separator" />,
    AppMenuItem: ({ children, icon, onClick }) => (
      <button type="button" onClick={onClick}>
        {icon}
        <span>{children}</span>
      </button>
    ),
    AppMenuSwitchItem: ({ children, icon, checked, onCheckedChange }) => (
      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={checked}
        onClick={() => onCheckedChange?.(!checked)}
      >
        {icon}
        <span>{children}</span>
      </button>
    ),
  };
});

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

vi.mock('@/features/chat/core/session/sessionManager', () => ({
  sessionManager: {
    getCurrentSessionId: getCurrentSessionIdMock,
    getAllSessionIds: getAllSessionIdsMock,
    get: getSessionStoreMock,
  },
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: showGlobalNotificationMock,
}));

// ModernSidebar 为瘦身构建改为深路径 import（绕开 barrel），
// mock 必须打在同一个模块路径上才生效
vi.mock('@/command-palette/CommandPaletteProvider', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/command-palette/CommandPaletteProvider')>(),
  useCommandPalette: () => ({
    openSessionSearch: openSessionSearchMock,
  }),
}));

vi.mock('@/hooks/useEventRegistry', () => ({
  useEventRegistry: () => undefined,
}));

describe('ModernSidebar shell navigation', () => {
  beforeEach(() => {
    // The sidebar reads the shared module-level session list, which survives unmount
    // and throttles reloads for 30s. Each case needs a cold store to see its own IPC.
    __resetSessionListStoreForTests();
    useStudySpaceStore.getState().resetForTests();
    resetChatNavigationHandshakeForTest();
    getCurrentSessionIdMock.mockReturnValue(null);
    getAllSessionIdsMock.mockReturnValue([]);
    getSessionStoreMock.mockReturnValue(undefined);
    showGlobalNotificationMock.mockReset();
    openSessionSearchMock.mockReset();
    invokeMock.mockImplementation((command: string) => {
      if (command === 'chat_v2_list_sessions') {
        return Promise.resolve([]);
      }
      if (command === 'chat_v2_list_groups') {
        return Promise.resolve([]);
      }
      return Promise.resolve([]);
    });
  });

  it('keeps shared shell destinations in the global left sidebar', async () => {
    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    expect(await screen.findByRole('button', { name: '新会话' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '资源库' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /待办|sidebar:navigation\.todo/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '技能管理' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '设置' })).toBeInTheDocument();
  });

  it('collapses flashcards, card tasks and templates into one flashcards hub entry', async () => {
    resetCardsHubMemoryForTests();
    const onViewChange = vi.fn();
    const { rerender } = render(
      <ModernSidebar
        currentView="template-management"
        onViewChange={onViewChange}
      />
    );

    const hubEntry = await screen.findByRole('button', { name: '闪卡' });
    expect(hubEntry).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('button', { name: 'Anki制卡' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '模板管理' })).not.toBeInTheDocument();

    // 组内点击入口：停留在当前分区，不跳回「复习」
    fireEvent.click(hubEntry);
    expect(onViewChange).toHaveBeenLastCalledWith('template-management');

    // 组外点击入口：回到最近访问的分区
    rememberCardsHubView('task-dashboard');
    rerender(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={onViewChange}
      />
    );
    const idleEntry = screen.getByRole('button', { name: '闪卡' });
    expect(idleEntry).not.toHaveAttribute('aria-current');
    fireEvent.click(idleEntry);
    expect(onViewChange).toHaveBeenLastCalledWith('task-dashboard');
    resetCardsHubMemoryForTests();
  });

  it('renders the new-conversation icon to the right of the conversation section title', async () => {
    const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    const conversationHeader = screen.getByRole('button', { name: '对话' });
    const section = conversationHeader.closest('section');

    expect(section).not.toBeNull();
    expect(section).toContainElement(conversationHeader);

    const sectionHeader = conversationHeader.parentElement;
    expect(sectionHeader).not.toBeNull();
    const newConversationAction = sectionHeader?.querySelector('[data-sidebar-section-action="create-conversation"]');
    expect(newConversationAction).not.toBeNull();
    const newConversationButton = within(newConversationAction as HTMLElement).getByRole('button', { name: '新建对话' });
    expect(conversationHeader.compareDocumentPosition(newConversationButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(newConversationButton.querySelector('svg')).not.toBeNull();

    await userEvent.setup().click(newConversationButton);

    expect(dispatchEventSpy).toHaveBeenCalledWith(expect.objectContaining({
      type: 'modern-sidebar:group-action',
    }));
  });

  it('keeps only conversation navigation in the Workbench Chat scope', async () => {
    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
        navigationScope="chat"
      />
    );

    expect(await screen.findByRole('button', { name: '新会话' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '资源库' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /待办|sidebar:navigation\.todo/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '技能管理' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '制卡任务' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '模板管理' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '设置' })).not.toBeInTheDocument();
  });

  it('shows a quiet empty hint inside expanded groups with no conversations', async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === 'chat_v2_list_sessions') {
        return Promise.resolve([]);
      }
      if (command === 'chat_v2_list_groups') {
        return Promise.resolve([
          {
            id: 'group-114',
            name: '114514',
            icon: null,
            status: 'active',
            sortOrder: 0,
            createdAt: '2026-04-27T00:00:00.000Z',
            updatedAt: '2026-04-27T00:00:00.000Z',
          },
        ]);
      }
      return Promise.resolve([]);
    });

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    expect(await screen.findByRole('button', { name: '114514' })).toBeInTheDocument();
    expect(screen.getByText('暂无对话')).toBeInTheDocument();
  });

  it('does not render the update badge before an update is available', async () => {
    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
        updater={{
          checking: false,
          available: false,
          info: null,
          downloading: false,
          performUpdateAction: vi.fn(async () => {}),
        }}
      />
    );

    expect(await screen.findByRole('button', { name: '设置' })).toBeInTheDocument();
    expect(screen.queryByText('更新')).not.toBeInTheDocument();
  });

  it('hides the settings-row update badge when the sidebar is collapsed', async () => {
    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
        sidebarCollapsed
        updater={{
          checking: false,
          available: true,
          info: { version: '1.2.3' },
          downloading: false,
          performUpdateAction: vi.fn(async () => {}),
        }}
      />
    );

    expect(await screen.findByRole('button', { name: '设置' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '点击更新' })).not.toBeInTheDocument();
  });

  it('renders the update badge and triggers update action when clicked', async () => {
    const performUpdateAction = vi.fn(async () => {});

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
        updater={{
          checking: false,
          available: true,
          info: { version: '1.2.3' },
          downloading: false,
          performUpdateAction,
        }}
      />
    );

    const badge = await screen.findByText('更新');
    fireEvent.click(badge);

    expect(performUpdateAction).toHaveBeenCalledTimes(1);
  });

  it('keeps an accessible icon-only badge while update is downloading', async () => {
    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
        updater={{
          checking: false,
          available: true,
          info: { version: '1.2.3' },
          downloading: true,
          performUpdateAction: vi.fn(async () => {}),
        }}
      />
    );

    expect(await screen.findByRole('button', { name: '下载中...' })).toBeInTheDocument();
    expect(screen.queryByText('下载中')).not.toBeInTheDocument();
  });

  it('appends the download percentage only when progress is a finite number', async () => {
    const { rerender } = render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
        updater={{
          checking: false,
          available: true,
          info: { version: '1.2.3' },
          downloading: true,
          progress: 42,
          performUpdateAction: vi.fn(async () => {}),
        }}
      />
    );

    expect(await screen.findByRole('button', { name: '下载中... 42%' })).toBeInTheDocument();

    // progress 缺失时整体回退到纯文案，绝不把 NaN% 泄进 aria-label 或徽标。
    rerender(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
        updater={{
          checking: false,
          available: true,
          info: { version: '1.2.3' },
          downloading: true,
          progress: undefined as unknown as number,
          performUpdateAction: vi.fn(async () => {}),
        }}
      />
    );

    expect(await screen.findByRole('button', { name: '下载中...' })).toBeInTheDocument();
    expect(screen.queryByText(/NaN/)).not.toBeInTheDocument();
  });

  it('keeps the global chat entry label fixed even when the current session has a title', async () => {
    getCurrentSessionIdMock.mockReturnValue('session-2');
    getSessionStoreMock.mockReturnValue({
      getState: () => ({
        title: '当前会话标题',
      }),
    });
    invokeMock.mockResolvedValue([
      { id: 'session-1', title: '旧会话' },
      { id: 'session-2', title: '当前会话标题' },
    ]);

    const { container } = render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    const chatNavButton = await waitFor(() => container.querySelector('[data-tour-id="nav-chat-v2"]'));
    expect(chatNavButton).toHaveAttribute('aria-label', '新会话');
    expect(screen.getByRole('button', { name: '新会话' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '当前会话标题' })).toBeInTheDocument();
  });

  it('keeps the global chat entry label fixed when the current store is unavailable', async () => {
    getCurrentSessionIdMock.mockReturnValue('session-2');
    invokeMock.mockResolvedValue([
      { id: 'session-1', title: '旧会话' },
      { id: 'session-2', title: '最近列表标题' },
    ]);

    const { container } = render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    const chatNavButton = await waitFor(() => container.querySelector('[data-tour-id="nav-chat-v2"]'));
    expect(chatNavButton).toHaveAttribute('aria-label', '新会话');
    expect(screen.getByRole('button', { name: '最近列表标题' })).toBeInTheDocument();
  });

  it('treats the primary chat nav entry as a new-session action', async () => {
    const user = userEvent.setup();
    const onViewChange = vi.fn();
    const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');

    render(
      <ModernSidebar
        currentView="learning-hub"
        onViewChange={onViewChange}
      />
    );

    await user.click(await screen.findByRole('button', { name: '新会话' }));

    expect(onViewChange).toHaveBeenCalledWith('chat-v2');
    await waitFor(() => {
      expect(dispatchEventSpy).toHaveBeenCalledWith(expect.objectContaining({
        type: COMMAND_EVENTS.CHAT_NEW_SESSION,
      }));
    });
  });

  it('does not mark the new-session action as the current page', async () => {
    const { container } = render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    const chatNavButton = await waitFor(() => container.querySelector('[data-tour-id="nav-chat-v2"]'));

    expect(chatNavButton).not.toHaveAttribute('aria-current');
    expect(chatNavButton).not.toHaveClass('desktop-shell-nav-row--active');
  });

  it('keeps the new-session shortcut hint scoped to macOS desktop hover', () => {
    const sidebarSource = readFileSync(resolve(process.cwd(), 'src/components/ModernSidebar.tsx'), 'utf-8')
      + readFileSync(resolve(process.cwd(), 'src/components/sidebar/SessionRow.tsx'), 'utf-8');

    expect(sidebarSource).toContain("import { formatShortcut } from '@/command-palette/registry/shortcutUtils';");
    expect(sidebarSource).toContain("import { isMacOS, isMobilePlatform } from '@/utils/platform';");
    expect(sidebarSource).toContain('function NewSessionShortcutHint({ shortcut }: { shortcut: string })');
    expect(sidebarSource).toContain('function isFinePointerDesktopSurface(): boolean');
    expect(sidebarSource).toContain("window.matchMedia('(pointer: fine)').matches");
    expect(sidebarSource).toContain('() => isMacOS() && !isMobilePlatform() && isFinePointerDesktopSurface()');
    expect(sidebarSource).toContain("useCommandShortcut('chat.new-session')");
    expect(sidebarSource).toContain('<NewSessionShortcutHint shortcut={newSessionShortcutLabel} />');
    expect(sidebarSource).toContain("className={isNewSessionAction ? 'group/new-session-action' : undefined}");
    expect(sidebarSource).toContain('group-hover/new-session-action:opacity-100');
    expect(sidebarSource).toContain('group-focus-visible/new-session-action:opacity-100');
    expect(sidebarSource).toContain('lg:inline-flex');
    expect(sidebarSource).toContain('rightSlot={isNewSessionAction && shouldShowMacDesktopNewSessionShortcut && newSessionShortcutLabel ? (');
  });

  it('falls back to the default chat label when the current session title is unavailable', async () => {
    getCurrentSessionIdMock.mockReturnValue('missing-session');
    invokeMock.mockResolvedValue([
      { id: 'session-1', title: '别的会话' },
    ]);

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    expect(await screen.findByRole('button', { name: '新会话' })).toBeInTheDocument();
  });

  it('renders topics and loose conversations as separate collapsible sidebar sections', async () => {
    getCurrentSessionIdMock.mockReturnValue('session-2');
    invokeMock.mockImplementation((command: string) => {
      if (command === 'chat_v2_list_sessions') {
        return Promise.resolve([
          { id: 'session-1', title: '代数复习', updatedAt: '2026-04-06T08:00:00Z', createdAt: '2026-04-06T08:00:00Z', mode: 'chat', groupId: 'group-math' },
          { id: 'session-2', title: '几何证明', updatedAt: '2026-04-06T09:00:00Z', createdAt: '2026-04-06T09:00:00Z', mode: 'chat', groupId: 'group-math' },
          { id: 'session-3', title: '未分组会话', updatedAt: '2026-04-06T07:00:00Z', createdAt: '2026-04-06T07:00:00Z', mode: 'chat' },
        ]);
      }
      if (command === 'chat_v2_list_groups') {
        return Promise.resolve([
          { id: 'group-math', name: '数学', icon: '📘', sortOrder: 0, defaultSkillIds: [], pinnedResourceIds: [], persistStatus: 'active', createdAt: '2026-04-01T00:00:00Z', updatedAt: '2026-04-05T00:00:00Z' },
        ]);
      }
      return Promise.resolve([]);
    });

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    expect(await screen.findByRole('button', { name: /^数学$/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^课题$/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^对话$/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^未分组$/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '代数复习' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '几何证明' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '未分组会话' })).toBeInTheDocument();

    const conversationNav = screen.getByRole('navigation', { name: '对话' });
    expect(within(conversationNav).getByRole('button', { name: '未分组会话' })).toBeInTheDocument();
    expect(conversationNav.querySelector('.lucide-folder')).toBeNull();
  });

  it('keeps primary navigation outside the recent sessions scroll viewport', async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === 'chat_v2_list_sessions') {
        return Promise.resolve([
          { id: 'session-1', title: '代数复习', updatedAt: '2026-04-06T08:00:00Z', createdAt: '2026-04-06T08:00:00Z', mode: 'chat', groupId: 'group-math' },
        ]);
      }
      if (command === 'chat_v2_list_groups') {
        return Promise.resolve([
          { id: 'group-math', name: '数学', icon: '📘', sortOrder: 0, defaultSkillIds: [], pinnedResourceIds: [], persistStatus: 'active', createdAt: '2026-04-01T00:00:00Z', updatedAt: '2026-04-05T00:00:00Z' },
        ]);
      }
      return Promise.resolve([]);
    });

    const { container } = render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    expect(await screen.findByRole('button', { name: '数学' })).toBeInTheDocument();

    const fixedRegion = container.querySelector('[data-sidebar-fixed-region="primary-navigation"]');
    const scrollRegion = container.querySelector('[data-sidebar-scroll-region="sessions"]');

    expect(fixedRegion).not.toBeNull();
    expect(scrollRegion).not.toBeNull();
    expect(within(fixedRegion as HTMLElement).getByRole('button', { name: '新会话' })).toBeInTheDocument();
    expect(within(scrollRegion as HTMLElement).queryByRole('button', { name: '新会话' })).not.toBeInTheDocument();
    expect(within(scrollRegion as HTMLElement).getByRole('button', { name: '数学' })).toBeInTheDocument();
    expect(within(scrollRegion as HTMLElement).getByRole('button', { name: '代数复习' })).toBeInTheDocument();
  });

  it('keeps empty topics visible before they contain sessions', async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === 'chat_v2_list_sessions') {
        return Promise.resolve([
          { id: 'session-1', title: '未分组会话', updatedAt: '2026-04-06T07:00:00Z', createdAt: '2026-04-06T07:00:00Z', mode: 'chat' },
        ]);
      }
      if (command === 'chat_v2_list_groups') {
        return Promise.resolve([
          { id: 'group-empty', name: '空分组', icon: '📁', sortOrder: 0, defaultSkillIds: [], pinnedResourceIds: [], persistStatus: 'active', createdAt: '2026-04-01T00:00:00Z', updatedAt: '2026-04-05T00:00:00Z' },
        ]);
      }
      return Promise.resolve([]);
    });

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    expect(await screen.findByRole('button', { name: /^空分组$/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^课题$/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^对话$/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^未分组$/ })).not.toBeInTheDocument();
  });

  it('keeps the conversation section visible when hidden drafts leave no visible sessions', async () => {
    const user = userEvent.setup();
    const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    const conversationButton = await screen.findByRole('button', { name: /^对话$/ });
    expect(conversationButton).toBeInTheDocument();
    expect(screen.queryByText('最近')).not.toBeInTheDocument();

    await user.hover(conversationButton);
    await user.click(screen.getByRole('button', { name: '新建对话' }));

    expect(dispatchEventSpy).toHaveBeenCalledWith(expect.objectContaining({
      type: 'modern-sidebar:group-action',
      detail: { action: 'create-session', groupId: null },
    }));
  });

  it('collapses pinned topics and loose conversation sections from their section headers', async () => {
    const user = userEvent.setup();
    invokeMock.mockImplementation((command: string) => {
      if (command === 'chat_v2_list_sessions') {
        return Promise.resolve([
          { id: 'session-pinned', title: '优先会话', updatedAt: '2026-04-06T10:00:00Z', createdAt: '2026-04-06T10:00:00Z', mode: 'chat', metadata: { pinned: true } },
          { id: 'session-topic', title: '代数复习', updatedAt: '2026-04-06T08:00:00Z', createdAt: '2026-04-06T08:00:00Z', mode: 'chat', groupId: 'group-math' },
          { id: 'session-loose', title: '随手问答', updatedAt: '2026-04-06T07:00:00Z', createdAt: '2026-04-06T07:00:00Z', mode: 'chat' },
        ]);
      }
      if (command === 'chat_v2_list_groups') {
        return Promise.resolve([
          { id: 'group-math', name: '数学', icon: '📘', sortOrder: 0, defaultSkillIds: [], pinnedResourceIds: [], persistStatus: 'active', createdAt: '2026-04-01T00:00:00Z', updatedAt: '2026-04-05T00:00:00Z' },
        ]);
      }
      return Promise.resolve([]);
    });

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    expect(await screen.findByRole('button', { name: '优先会话' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '数学' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '随手问答' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^置顶$/ }));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '优先会话' })).not.toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /^课题$/ }));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '数学' })).not.toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /^对话$/ }));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '随手问答' })).not.toBeInTheDocument();
    });
  });

  it('collapses grouped topic sessions when the group header is toggled', async () => {
    const user = userEvent.setup();
    invokeMock.mockImplementation((command: string) => {
      if (command === 'chat_v2_list_sessions') {
        return Promise.resolve([
          { id: 'session-1', title: '代数复习', updatedAt: '2026-04-06T08:00:00Z', createdAt: '2026-04-06T08:00:00Z', mode: 'chat', groupId: 'group-math' },
        ]);
      }
      if (command === 'chat_v2_list_groups') {
        return Promise.resolve([
          { id: 'group-math', name: '数学', icon: '📘', sortOrder: 0, defaultSkillIds: [], pinnedResourceIds: [], persistStatus: 'active', createdAt: '2026-04-01T00:00:00Z', updatedAt: '2026-04-05T00:00:00Z' },
        ]);
      }
      return Promise.resolve([]);
    });

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    const groupButton = await screen.findByRole('button', { name: /^数学$/ });
    expect(screen.getByRole('button', { name: '代数复习' })).toBeInTheDocument();

    await user.click(groupButton);

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '代数复习' })).not.toBeInTheDocument();
    });
  });

  it('limits topic group sessions to five and toggles overflow from the bottom control', async () => {
    const user = userEvent.setup();
    invokeMock.mockImplementation((command: string) => {
      if (command === 'chat_v2_list_sessions') {
        return Promise.resolve(
          Array.from({ length: 7 }, (_, index) => {
            const sessionNumber = index + 1;
            return {
              id: `session-${sessionNumber}`,
              title: `数学会话 ${sessionNumber}`,
              updatedAt: `2026-04-06T0${sessionNumber}:00:00Z`,
              createdAt: `2026-04-06T0${sessionNumber}:00:00Z`,
              mode: 'chat',
              groupId: 'group-math',
            };
          })
        );
      }
      if (command === 'chat_v2_list_groups') {
        return Promise.resolve([
          { id: 'group-math', name: '数学', icon: '📘', sortOrder: 0, defaultSkillIds: [], pinnedResourceIds: [], persistStatus: 'active', createdAt: '2026-04-01T00:00:00Z', updatedAt: '2026-04-05T00:00:00Z' },
        ]);
      }
      return Promise.resolve([]);
    });

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    const groupButton = await screen.findByRole('button', { name: '数学' });
    const groupSection = groupButton.closest('section') as HTMLElement;

    expect(within(groupSection).getByRole('button', { name: '数学会话 7' })).toBeInTheDocument();
    expect(within(groupSection).getByRole('button', { name: '数学会话 3' })).toBeInTheDocument();
    expect(within(groupSection).queryByRole('button', { name: '数学会话 2' })).not.toBeInTheDocument();
    expect(within(groupSection).queryByRole('button', { name: '数学会话 1' })).not.toBeInTheDocument();

    const expandButton = within(groupSection).getByRole('button', { name: '展开显示' });
    expect(within(groupSection).getAllByRole('button').at(-1)).toBe(expandButton);
    expect(expandButton.querySelector('svg')).toBeNull();
    expect(expandButton.className).not.toContain('hover:');
    expect(expandButton).toHaveClass('text-left');
    expect(expandButton).toHaveClass('pl-7');
    expect(expandButton).toHaveClass('cursor-default');
    expect(expandButton).not.toHaveClass('px-2.5');
    expect(expandButton).not.toHaveClass('text-center');
    expect(expandButton).not.toHaveClass('cursor-pointer');

    await user.click(expandButton);

    expect(await within(groupSection).findByRole('button', { name: '数学会话 2' })).toBeInTheDocument();
    expect(within(groupSection).getByRole('button', { name: '数学会话 1' })).toBeInTheDocument();
    const collapseButton = within(groupSection).getByRole('button', { name: '折叠显示' });
    expect(within(groupSection).getAllByRole('button').at(-1)).toBe(collapseButton);
    expect(collapseButton.querySelector('svg')).toBeNull();
    expect(collapseButton.className).not.toContain('hover:');
    expect(collapseButton).toHaveClass('text-left');
    expect(collapseButton).toHaveClass('pl-7');
    expect(collapseButton).toHaveClass('cursor-default');
    expect(collapseButton).not.toHaveClass('px-2.5');
    expect(collapseButton).not.toHaveClass('text-center');
    expect(collapseButton).not.toHaveClass('cursor-pointer');

    await user.click(collapseButton);

    await waitFor(() => {
      expect(within(groupSection).queryByRole('button', { name: '数学会话 2' })).not.toBeInTheDocument();
    });
    expect(within(groupSection).queryByRole('button', { name: '数学会话 1' })).not.toBeInTheDocument();
    expect(within(groupSection).getByRole('button', { name: '展开显示' })).toBeInTheDocument();
  });

  it('limits loose conversation sessions to five and toggles overflow from the bottom control', async () => {
    const user = userEvent.setup();
    invokeMock.mockImplementation((command: string) => {
      if (command === 'chat_v2_list_sessions') {
        return Promise.resolve(
          Array.from({ length: 8 }, (_, index) => {
            const sessionNumber = index + 1;
            return {
              id: `conversation-${sessionNumber}`,
              title: `对话会话 ${sessionNumber}`,
              updatedAt: `2026-04-06T0${sessionNumber}:00:00Z`,
              createdAt: `2026-04-06T0${sessionNumber}:00:00Z`,
              mode: 'chat',
            };
          })
        );
      }
      if (command === 'chat_v2_list_groups') {
        return Promise.resolve([]);
      }
      return Promise.resolve([]);
    });

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    const conversationNav = await screen.findByRole('navigation', { name: '对话' });

    expect(within(conversationNav).getByRole('button', { name: '对话会话 8' })).toBeInTheDocument();
    expect(within(conversationNav).getByRole('button', { name: '对话会话 4' })).toBeInTheDocument();
    expect(within(conversationNav).queryByRole('button', { name: '对话会话 3' })).not.toBeInTheDocument();
    expect(within(conversationNav).queryByRole('button', { name: '对话会话 1' })).not.toBeInTheDocument();

    const expandButton = within(conversationNav).getByRole('button', { name: '展开显示' });
    const navButtons = within(conversationNav)
      .getAllByRole('button')
      .filter((btn) => btn.getAttribute('data-testid') !== 'sidebar-archived-sessions-entry');
    expect(navButtons.at(-1)).toBe(expandButton);
    expect(expandButton.querySelector('svg')).toBeNull();
    expect(expandButton.className).not.toContain('hover:');
    expect(expandButton).toHaveClass('text-left');
    expect(expandButton).toHaveClass('pl-7');
    expect(expandButton).toHaveClass('cursor-default');
    expect(expandButton).not.toHaveClass('px-2.5');
    expect(expandButton).not.toHaveClass('text-center');
    expect(expandButton).not.toHaveClass('cursor-pointer');

    await user.click(expandButton);

    expect(await within(conversationNav).findByRole('button', { name: '对话会话 3' })).toBeInTheDocument();
    expect(within(conversationNav).getByRole('button', { name: '对话会话 1' })).toBeInTheDocument();
    const collapseButton = within(conversationNav).getByRole('button', { name: '折叠显示' });
    const expandedNavButtons = within(conversationNav)
      .getAllByRole('button')
      .filter((btn) => btn.getAttribute('data-testid') !== 'sidebar-archived-sessions-entry');
    expect(expandedNavButtons.at(-1)).toBe(collapseButton);
    expect(collapseButton.querySelector('svg')).toBeNull();
    expect(collapseButton.className).not.toContain('hover:');
    expect(collapseButton).toHaveClass('text-left');
    expect(collapseButton).toHaveClass('pl-7');
    expect(collapseButton).toHaveClass('cursor-default');
    expect(collapseButton).not.toHaveClass('px-2.5');
    expect(collapseButton).not.toHaveClass('text-center');
    expect(collapseButton).not.toHaveClass('cursor-pointer');

    await user.click(collapseButton);

    await waitFor(() => {
      expect(within(conversationNav).queryByRole('button', { name: '对话会话 3' })).not.toBeInTheDocument();
    });
    expect(within(conversationNav).queryByRole('button', { name: '对话会话 1' })).not.toBeInTheDocument();
    expect(within(conversationNav).getByRole('button', { name: '展开显示' })).toBeInTheDocument();
  });

  it('does not render a trailing chevron after grouped session actions', async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === 'chat_v2_list_sessions') {
        return Promise.resolve([
          { id: 'session-1', title: '代数复习', updatedAt: '2026-04-06T08:00:00Z', createdAt: '2026-04-06T08:00:00Z', mode: 'chat', groupId: 'group-math' },
        ]);
      }
      if (command === 'chat_v2_list_groups') {
        return Promise.resolve([
          { id: 'group-math', name: '数学', icon: '📘', sortOrder: 0, defaultSkillIds: [], pinnedResourceIds: [], persistStatus: 'active', createdAt: '2026-04-01T00:00:00Z', updatedAt: '2026-04-05T00:00:00Z' },
        ]);
      }
      return Promise.resolve([]);
    });

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    const groupButton = await screen.findByRole('button', { name: /^数学$/ });

    const groupSection = within(groupButton.closest('section')!);
    expect(groupSection.getByRole('button', { name: 'Group Actions' })).toBeInTheDocument();
    expect(groupButton.querySelector('button')).toBeNull();
    expect(groupSection.getByRole('button', { name: '在 数学 中新建会话' })).toBeInTheDocument();
    expect(groupButton.querySelector('.lucide-chevron-right')).toBeNull();
  });

  it('toggles all topic groups from the topic section header action', async () => {
    const user = userEvent.setup();
    invokeMock.mockImplementation((command: string) => {
      if (command === 'chat_v2_list_sessions') {
        return Promise.resolve([
          { id: 'session-1', title: '代数复习', updatedAt: '2026-04-06T08:00:00Z', createdAt: '2026-04-06T08:00:00Z', mode: 'chat', groupId: 'group-math' },
          { id: 'session-2', title: '力学推导', updatedAt: '2026-04-06T09:00:00Z', createdAt: '2026-04-06T09:00:00Z', mode: 'chat', groupId: 'group-physics' },
        ]);
      }
      if (command === 'chat_v2_list_groups') {
        return Promise.resolve([
          { id: 'group-math', name: '数学', icon: '📘', sortOrder: 0, defaultSkillIds: [], pinnedResourceIds: [], persistStatus: 'active', createdAt: '2026-04-01T00:00:00Z', updatedAt: '2026-04-05T00:00:00Z' },
          { id: 'group-physics', name: '物理', icon: '🚀', sortOrder: 1, defaultSkillIds: [], pinnedResourceIds: [], persistStatus: 'active', createdAt: '2026-04-01T00:00:00Z', updatedAt: '2026-04-05T00:00:00Z' },
        ]);
      }
      return Promise.resolve([]);
    });

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    expect(await screen.findByRole('button', { name: '代数复习' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '力学推导' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '收起所有课题' }));

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '代数复习' })).not.toBeInTheDocument();
    });
    expect(screen.queryByRole('button', { name: '力学推导' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '展开所有课题' }));

    expect(await screen.findByRole('button', { name: '代数复习' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '力学推导' })).toBeInTheDocument();
  });

  it('dispatches create-group action from the topic section header folder button', async () => {
    const user = userEvent.setup();
    const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');
    invokeMock.mockImplementation((command: string) => {
      if (command === 'chat_v2_list_sessions') {
        return Promise.resolve([
          { id: 'session-1', title: '代数复习', updatedAt: '2026-04-06T08:00:00Z', createdAt: '2026-04-06T08:00:00Z', mode: 'chat', groupId: 'group-math' },
        ]);
      }
      if (command === 'chat_v2_list_groups') {
        return Promise.resolve([
          { id: 'group-math', name: '数学', icon: '📘', sortOrder: 0, defaultSkillIds: [], pinnedResourceIds: [], persistStatus: 'active', createdAt: '2026-04-01T00:00:00Z', updatedAt: '2026-04-05T00:00:00Z' },
        ]);
      }
      return Promise.resolve([]);
    });

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    await screen.findByRole('button', { name: '数学' });
    await user.click(screen.getByRole('button', { name: '新建课题' }));

    expect(dispatchEventSpy).toHaveBeenCalledTimes(1);
    expect(dispatchEventSpy.mock.calls[0]?.[0]).toBeInstanceOf(CustomEvent);
    expect((dispatchEventSpy.mock.calls[0]?.[0] as CustomEvent).detail).toMatchObject({
      action: 'create-group',
    });
  });

  it('keeps only the current session active instead of also highlighting its parent group', async () => {
    getCurrentSessionIdMock.mockReturnValue('session-2');
    invokeMock.mockImplementation((command: string) => {
      if (command === 'chat_v2_list_sessions') {
        return Promise.resolve([
          { id: 'session-1', title: '代数复习', updatedAt: '2026-04-06T08:00:00Z', createdAt: '2026-04-06T08:00:00Z', mode: 'chat', groupId: 'group-math' },
          { id: 'session-2', title: '几何证明', updatedAt: '2026-04-06T09:00:00Z', createdAt: '2026-04-06T09:00:00Z', mode: 'chat', groupId: 'group-math' },
        ]);
      }
      if (command === 'chat_v2_list_groups') {
        return Promise.resolve([
          { id: 'group-math', name: '数学', icon: '📘', sortOrder: 0, defaultSkillIds: [], pinnedResourceIds: [], persistStatus: 'active', createdAt: '2026-04-01T00:00:00Z', updatedAt: '2026-04-05T00:00:00Z' },
        ]);
      }
      return Promise.resolve([]);
    });

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    const groupButton = await screen.findByRole('button', { name: '数学' });
    const activeSessionButton = screen.getByRole('button', { name: '几何证明' });

    expect(groupButton).not.toHaveClass('desktop-shell-nav-row--active');
    expect(activeSessionButton).toHaveClass('desktop-shell-thread-row--active');
  });

  it('does not mark any expanded groups as active when a specific session is selected', async () => {
    getCurrentSessionIdMock.mockReturnValue('session-2');
    invokeMock.mockImplementation((command: string) => {
      if (command === 'chat_v2_list_sessions') {
        return Promise.resolve([
          { id: 'session-1', title: '代数复习', updatedAt: '2026-04-06T08:00:00Z', createdAt: '2026-04-06T08:00:00Z', mode: 'chat', groupId: 'group-math' },
          { id: 'session-2', title: '几何证明', updatedAt: '2026-04-06T09:00:00Z', createdAt: '2026-04-06T09:00:00Z', mode: 'chat', groupId: 'group-math' },
          { id: 'session-3', title: '力学推导', updatedAt: '2026-04-06T10:00:00Z', createdAt: '2026-04-06T10:00:00Z', mode: 'chat', groupId: 'group-physics' },
        ]);
      }
      if (command === 'chat_v2_list_groups') {
        return Promise.resolve([
          { id: 'group-math', name: '数学', icon: '📘', sortOrder: 0, defaultSkillIds: [], pinnedResourceIds: [], persistStatus: 'active', createdAt: '2026-04-01T00:00:00Z', updatedAt: '2026-04-05T00:00:00Z' },
          { id: 'group-physics', name: '物理', icon: '🚀', sortOrder: 1, defaultSkillIds: [], pinnedResourceIds: [], persistStatus: 'active', createdAt: '2026-04-01T00:00:00Z', updatedAt: '2026-04-05T00:00:00Z' },
        ]);
      }
      return Promise.resolve([]);
    });

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    const firstGroupButton = await screen.findByRole('button', { name: '数学' });
    const secondGroupButton = screen.getByRole('button', { name: '物理' });

    expect(firstGroupButton).not.toHaveClass('desktop-shell-nav-row--active');
    expect(secondGroupButton).not.toHaveClass('desktop-shell-nav-row--active');
  });

  it('aligns recent session titles with recent group titles on the same left text baseline', async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === 'chat_v2_list_sessions') {
        return Promise.resolve([
          { id: 'session-1', title: '114514', updatedAt: '2026-04-06T08:00:00Z', createdAt: '2026-04-06T08:00:00Z', mode: 'chat', groupId: 'group-math' },
          { id: 'session-2', title: '', updatedAt: '2026-04-06T09:00:00Z', createdAt: '2026-04-06T09:00:00Z', mode: 'chat' },
        ]);
      }
      if (command === 'chat_v2_list_groups') {
        return Promise.resolve([
          { id: 'group-math', name: '未命名会话', icon: '📘', sortOrder: 0, defaultSkillIds: [], pinnedResourceIds: [], persistStatus: 'active', createdAt: '2026-04-01T00:00:00Z', updatedAt: '2026-04-05T00:00:00Z' },
        ]);
      }
      return Promise.resolve([]);
    });

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    const topicsNav = await screen.findByRole('navigation', { name: '课题' });
    const conversationsNav = await screen.findByRole('navigation', { name: '对话' });
    const groupButton = within(topicsNav).getByRole('button', { name: '未命名会话' });
    const titledSessionButton = screen.getByRole('button', { name: '114514' });
    const untitledSessionButton = within(conversationsNav).getByRole('button', { name: '未命名会话' });

    const groupRow = groupButton.querySelector('span.flex.min-w-0.flex-1.items-center.gap-2');
    const titledSessionLabel = titledSessionButton.querySelector('span.block.min-w-0.flex-1.overflow-hidden.whitespace-nowrap');
    const untitledSessionLabel = untitledSessionButton.querySelector('span.block.min-w-0.flex-1.overflow-hidden.whitespace-nowrap');
    const titledSessionOffsetRow = titledSessionButton.querySelector('span.flex.min-w-0.flex-1.items-center.gap-2');

    expect(groupRow).not.toBeNull();
    expect(titledSessionLabel).not.toBeNull();
    expect(untitledSessionLabel).not.toBeNull();
    expect(titledSessionOffsetRow).not.toBeNull();
  });

  it('marks topic session groups as draggable and exposes grabbed state during drag start', async () => {
    invokeMock.mockImplementation((command: string, payload?: unknown) => {
      if (command === 'chat_v2_list_sessions') {
        return Promise.resolve([
          { id: 'session-1', title: '代数复习', updatedAt: '2026-04-06T08:00:00Z', createdAt: '2026-04-06T08:00:00Z', mode: 'chat', groupId: 'group-math' },
          { id: 'session-2', title: '力学推导', updatedAt: '2026-04-06T09:00:00Z', createdAt: '2026-04-06T09:00:00Z', mode: 'chat', groupId: 'group-physics' },
        ]);
      }
      if (command === 'chat_v2_list_groups') {
        return Promise.resolve([
          { id: 'group-math', name: '数学', icon: '📘', sortOrder: 0, defaultSkillIds: [], pinnedResourceIds: [], persistStatus: 'active', createdAt: '2026-04-01T00:00:00Z', updatedAt: '2026-04-05T00:00:00Z' },
          { id: 'group-physics', name: '物理', icon: '🚀', sortOrder: 1, defaultSkillIds: [], pinnedResourceIds: [], persistStatus: 'active', createdAt: '2026-04-01T00:00:00Z', updatedAt: '2026-04-05T00:00:00Z' },
        ]);
      }
      if (command === 'chat_v2_reorder_groups') {
        return Promise.resolve(payload ?? null);
      }
      return Promise.resolve([]);
    });

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    const mathButton = await screen.findByRole('button', { name: '数学' });
    const physicsButton = screen.getByRole('button', { name: '物理' });
    const dataTransfer = {
      effectAllowed: 'all',
      dropEffect: 'move',
      setData: vi.fn(),
      getData: vi.fn(() => 'group-physics'),
    };

    fireEvent.dragStart(physicsButton, { dataTransfer });
    await waitFor(() => {
      expect(physicsButton).toHaveAttribute('aria-grabbed', 'true');
    });

    expect(physicsButton).toHaveAttribute('draggable', 'true');
    expect(mathButton).toHaveAttribute('draggable', 'true');
  });

  it('reorders sidebar session groups by source and target ids', () => {
    const reordered = reorderSidebarSessionGroups([
      { id: 'group-math', name: '数学', icon: '📘', sortOrder: 0, defaultSkillIds: [], pinnedResourceIds: [], persistStatus: 'active', createdAt: '2026-04-01T00:00:00Z', updatedAt: '2026-04-05T00:00:00Z' },
      { id: 'group-physics', name: '物理', icon: '🚀', sortOrder: 1, defaultSkillIds: [], pinnedResourceIds: [], persistStatus: 'active', createdAt: '2026-04-01T00:00:00Z', updatedAt: '2026-04-05T00:00:00Z' },
      { id: 'group-chemistry', name: '化学', icon: '🧪', sortOrder: 2, defaultSkillIds: [], pinnedResourceIds: [], persistStatus: 'active', createdAt: '2026-04-01T00:00:00Z', updatedAt: '2026-04-05T00:00:00Z' },
    ], 'group-physics', 'group-math');

    expect(reordered.map((group) => group.id)).toEqual(['group-physics', 'group-math', 'group-chemistry']);
    expect(reordered.map((group) => group.sortOrder)).toEqual([0, 1, 2]);
  });

  it('wires topic group drop handlers to persist reordered group ids through the sidebar source', () => {
    const sidebarSource = readFileSync(resolve(process.cwd(), 'src/components/ModernSidebar.tsx'), 'utf-8')
      + readFileSync(resolve(process.cwd(), 'src/components/sidebar/SessionRow.tsx'), 'utf-8');

    expect(sidebarSource).toContain("await invoke('chat_v2_reorder_groups', { groupIds: reorderedIds });");
    expect(sidebarSource).toContain("onDrop={(event) => void handleRecentGroupDrop(event, group.id)}");
    expect(sidebarSource).toContain('draggable');
  });

  it('shows direct pin and archive quick actions on hover and requires a second click to confirm archive', async () => {
    const user = userEvent.setup();
    invokeMock.mockImplementation((command: string) => {
      if (command === 'chat_v2_list_sessions') {
        return Promise.resolve([
          { id: 'session-1', title: '会话 A', updatedAt: '2026-04-10T00:00:00Z', createdAt: '2026-04-10T00:00:00Z', mode: 'chat' },
          { id: 'session-2', title: '会话 B', updatedAt: '2026-04-10T00:10:00Z', createdAt: '2026-04-10T00:10:00Z', mode: 'chat' },
        ]);
      }
      if (command === 'chat_v2_list_groups') {
        return Promise.resolve([]);
      }
      if (command === 'chat_v2_update_session_settings' || command === 'chat_v2_archive_session') {
        return Promise.resolve(null);
      }
      return Promise.resolve([]);
    });

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    const pinThreadButton = await screen.findByRole('button', { name: '会话 A' });
    await user.hover(pinThreadButton);
    const sessionARow = pinThreadButton.parentElement;
    expect(sessionARow).not.toBeNull();

    const pinQuickAction = within(sessionARow!).getByRole('button', { name: '置顶会话' });
    expect(pinQuickAction).toBeInTheDocument();
    const archiveQuickAction = within(sessionARow!).getByRole('button', { name: '归档会话' });
    expect(archiveQuickAction).toBeInTheDocument();
    expect(archiveQuickAction.querySelector('.t-icon-swap')).toHaveAttribute('data-state', 'a');
    expect(screen.queryByRole('button', { name: '归档线程' })).not.toBeInTheDocument();
    expect(screen.queryByText('刚刚')).not.toBeInTheDocument();

    await user.click(pinQuickAction);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('chat_v2_update_session_settings', {
        sessionId: 'session-1',
        settings: { metadataPatch: { pinned: true } },
      });
    });

    const archiveThreadButton = await screen.findByRole('button', { name: '会话 B' });
    await user.hover(archiveThreadButton);
    const sessionBRow = archiveThreadButton.parentElement;
    expect(sessionBRow).not.toBeNull();
    await user.click(within(sessionBRow!).getByRole('button', { name: '归档会话' }));

    const confirmArchiveQuickAction = within(sessionBRow!).getByRole('button', { name: '确认归档会话' });
    expect(confirmArchiveQuickAction).toBeInTheDocument();
    expect(confirmArchiveQuickAction.querySelector('.t-icon-swap')).toHaveAttribute('data-state', 'b');
    expect(invokeMock).not.toHaveBeenCalledWith('chat_v2_archive_session', { sessionId: 'session-2' });

    await user.click(confirmArchiveQuickAction);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('chat_v2_archive_session', { sessionId: 'session-2' });
    });
    expect(showGlobalNotificationMock).toHaveBeenCalledWith(
      'success',
      '已归档。查看已归档的会话：',
      undefined,
      {
        action: {
          label: '设置',
          onClick: expect.any(Function),
        },
        borderTone: 'neutral',
      }
    );
  });

  it('does not navigate away from a later choice or archive twice while the host is pending', async () => {
    const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent').mockClear();
    invokeMock.mockClear();
    getCurrentSessionIdMock.mockReturnValue('a');
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'chat_v2_list_sessions') return ['a', 'b', 'c'].map((id) => ({
        id, title: '对话-' + id, mode: 'chat', updatedAt: '2026-11-01', createdAt: '2026-11-01',
      }));
      if (command === 'chat_v2_archive_session') return pending;
      return [];
    });
    render(<ModernSidebar currentView="chat-v2" onViewChange={() => undefined} />);
    const row = (await screen.findByRole('button', { name: '对话-a' })).parentElement!;
    fireEvent.click(within(row).getByRole('button', { name: '归档会话' }));
    const confirm = within(row).getByRole('button', { name: '确认归档会话' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    fireEvent.click(screen.getByRole('button', { name: '对话-c' }));
    getCurrentSessionIdMock.mockReturnValue('c');
    await act(async () => { finish(); await pending; });
    const nav = dispatchEventSpy.mock.calls.filter(([event]) => event.type === 'navigate-to-session');
    expect(nav.map(([event]) => (event as CustomEvent).detail.sessionId)).toEqual(['c']);
    expect(invokeMock.mock.calls.filter(([command]) => command === 'chat_v2_archive_session')).toHaveLength(1);
    expect(dispatchEventSpy.mock.calls.some(([event]) => event instanceof CustomEvent
      && event.type === 'modern-sidebar:session-action' && event.detail?.action === 'session-archived'
      && event.detail.sessionId === 'a')).toBe(true);
  });

  it('keeps the second title draft when an earlier rename finishes', async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'chat_v2_list_sessions') return ['a', 'b'].map((id) => ({
        id, title: '编辑-' + id, mode: 'chat', updatedAt: '2026-11-01', createdAt: '2026-11-01',
      }));
      if (command === 'chat_v2_update_session_settings') return pending;
      return [];
    });
    render(<ModernSidebar currentView="chat-v2" onViewChange={() => undefined} />);
    const edit = async (id: string) => {
      fireEvent.contextMenu(await screen.findByRole('button', { name: '编辑-' + id }));
      fireEvent.click(screen.getByText('重命名会话'));
      const input = screen.getByRole('textbox', { name: '对话名称' });
      fireEvent.change(input, { target: { value: 'new-' + id } });
      return input;
    };
    fireEvent.keyDown(await edit('a'), { key: 'Enter' });
    const second = await edit('b');
    await act(async () => { finish(); await pending; });
    expect(second).toHaveFocus();
    expect(second).toHaveValue('new-b');
  });

  it('navigates to the next visible session after archiving the active recent session', async () => {
    const user = userEvent.setup();
    const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');

    getCurrentSessionIdMock.mockReturnValue('session-2');
    invokeMock.mockImplementation((command: string) => {
      if (command === 'chat_v2_list_sessions') {
        return Promise.resolve([
          { id: 'session-2', title: '当前会话', updatedAt: '2026-04-10T00:10:00Z', createdAt: '2026-04-10T00:10:00Z', mode: 'chat' },
          { id: 'session-1', title: '下一个会话', updatedAt: '2026-04-10T00:00:00Z', createdAt: '2026-04-10T00:00:00Z', mode: 'chat' },
        ]);
      }
      if (command === 'chat_v2_list_groups') {
        return Promise.resolve([]);
      }
      if (command === 'chat_v2_archive_session') {
        return Promise.resolve(null);
      }
      return Promise.resolve([]);
    });

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    const activeSessionButton = await screen.findByRole('button', { name: '当前会话' });
    await user.hover(activeSessionButton);
    fireEvent.click(screen.getAllByRole('button', { name: '归档会话' })[0]);
    fireEvent.click(screen.getByRole('button', { name: '确认归档会话' }));

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('chat_v2_archive_session', { sessionId: 'session-2' });
    });

    expect(dispatchEventSpy.mock.calls.some(([event]) => (
      event instanceof CustomEvent
      && event.type === 'navigate-to-session'
      && event.detail?.sessionId === 'session-1'
    ))).toBe(true);
  });

  it.each([true, false])('keeps the selected space after archive with a same-space replacement available = %s', async (hasNext) => {
    const dispatch = vi.spyOn(window, 'dispatchEvent');
    const user = userEvent.setup();
    getCurrentSessionIdMock.mockReturnValue('math-now');
    useStudySpaceStore.getState().setActiveSpace('math');
    const updatedAt = '2026-04-06T08:00:00Z';
    const item = { updatedAt, createdAt: updatedAt, persistStatus: 'active', mode: 'chat' };
    let archived = false;
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'chat_v2_list_groups') {
        return [{ ...item, id: 'math', name: '数学', sortOrder: 0, defaultSkillIds: [], pinnedResourceIds: [] }];
      }
      if (command === 'chat_v2_list_sessions') {
        return [
          { ...item, id: 'inbox', title: '收件箱话题', updatedAt: '2026-04-07T09:00:00Z' },
          ...(!archived ? [{ ...item, id: 'math-now', groupId: 'math', title: '微积分' }] : []),
          ...(hasNext ? [{ ...item, id: 'math-next', groupId: 'math', title: '几何证明' }] : []),
        ];
      }
      if (command === 'chat_v2_archive_session') archived = true;
      return [];
    });
    render(<ModernSidebar currentView="chat-v2" onViewChange={() => undefined} />);
    const active = await screen.findByRole('button', { name: '微积分' });
    await user.hover(active);
    fireEvent.click(within(active.parentElement!).getByRole('button', { name: '归档会话' }));
    fireEvent.click(screen.getByRole('button', { name: '确认归档会话' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: '微积分' })).toBeNull());
    expect(useStudySpaceStore.getState().activeSpaceId).toBe('math');
    const reveal = () => dispatch.mock.calls
      .map(([event]) => event)
      .filter((event): event is CustomEvent => event instanceof CustomEvent && event.type === 'navigate-to-session')
      .map((event) => event.detail.sessionId);
    if (hasNext) {
      expect(reveal()).toEqual(['math-next']);
      expect(peekPendingChatNavigation()).toEqual({ kind: 'session', sessionId: 'math-next' });
      const release = markChatPageReady();
      expect(reveal()).toEqual(['math-next', 'math-next']);
      release();
    } else {
      expect(reveal()).toEqual([]);
      expect(dispatch.mock.calls.some(([event]) => event instanceof CustomEvent
        && event.type === 'modern-sidebar:group-action'
        && event.detail.action === 'create-session' && event.detail.groupId === 'math')).toBe(true);
    }
  });

  it('creates a blank session after archiving the last visible recent session', async () => {
    const user = userEvent.setup();
    const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');

    getCurrentSessionIdMock.mockReturnValue('session-1');
    invokeMock.mockImplementation((command: string) => {
      if (command === 'chat_v2_list_sessions') {
        return Promise.resolve([
          { id: 'session-1', title: '最后一个会话', updatedAt: '2026-04-10T00:10:00Z', createdAt: '2026-04-10T00:10:00Z', mode: 'chat' },
        ]);
      }
      if (command === 'chat_v2_list_groups') {
        return Promise.resolve([]);
      }
      if (command === 'chat_v2_archive_session') {
        return Promise.resolve(null);
      }
      return Promise.resolve([]);
    });

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    const onlySessionButton = await screen.findByRole('button', { name: '最后一个会话' });
    await user.hover(onlySessionButton);
    fireEvent.click(screen.getByRole('button', { name: '归档会话' }));
    fireEvent.click(screen.getByRole('button', { name: '确认归档会话' }));

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('chat_v2_archive_session', { sessionId: 'session-1' });
    });

    expect(dispatchEventSpy.mock.calls.some(([event]) => (
      event instanceof CustomEvent
      && event.type === 'modern-sidebar:group-action'
      && event.detail?.action === 'create-session'
      && event.detail?.groupId === null
    ))).toBe(true);
  });

  it('uses context-mode app menus for recent session rows so left click does not open the menu', () => {
    const sidebarSource = readFileSync(resolve(process.cwd(), 'src/components/ModernSidebar.tsx'), 'utf-8')
      + readFileSync(resolve(process.cwd(), 'src/components/sidebar/SessionRow.tsx'), 'utf-8');

    expect(sidebarSource).toContain('<AppMenu');
    expect(sidebarSource).toContain('mode="context"');
  });

  it('does not expose direct pin actions on the selected thread row', async () => {
    getCurrentSessionIdMock.mockReturnValue('session-1');
    invokeMock.mockImplementation((command: string) => {
      if (command === 'chat_v2_list_sessions') {
        return Promise.resolve([
          { id: 'session-1', title: '当前会话', updatedAt: '2026-04-10T00:00:00Z', createdAt: '2026-04-10T00:00:00Z', mode: 'chat' },
        ]);
      }
      if (command === 'chat_v2_list_groups') {
        return Promise.resolve([]);
      }
      return Promise.resolve([]);
    });

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    await screen.findByRole('button', { name: '当前会话' });
    expect(screen.queryByRole('button', { name: '置顶线程' })).not.toBeInTheDocument();
  });

  it('keeps thread text padding unchanged without left or right quick action buttons', () => {
    const sidebarSource = readFileSync(resolve(process.cwd(), 'src/components/ModernSidebar.tsx'), 'utf-8')
      + readFileSync(resolve(process.cwd(), 'src/components/sidebar/SessionRow.tsx'), 'utf-8');
    const primitiveSource = readFileSync(resolve(process.cwd(), 'src/features/workbench/components/sidebar/WorkbenchSidebar.tsx'), 'utf-8');

    expect(primitiveSource).toContain('function WorkbenchSidebarRow(');
    expect(primitiveSource).toContain("rowType === 'thread' ? 'desktop-shell-thread-row' : 'desktop-shell-nav-row'");
    expect(primitiveSource).toContain("rowType === 'thread' ? 'desktop-shell-thread-row--active' : 'desktop-shell-nav-row--active'");
    expect(primitiveSource).toContain("'!w-full !justify-start !px-1 !py-1.5 text-left'");
    expect(sidebarSource).toContain('<SidebarRow');
    expect(sidebarSource).toContain('rowType="thread"');
    expect(sidebarSource).toContain('rowType="nav"');
    expect(primitiveSource).toContain('flex min-w-0 flex-1 items-center gap-2');
    expect(primitiveSource).toContain('w-4 shrink-0');
    expect(primitiveSource).toContain('min-w-0 flex-1');
    expect(primitiveSource).toContain('min-w-[24px] shrink-0');
    expect(primitiveSource).not.toContain('{leftSlot ? (');
    expect(sidebarSource).not.toContain("showPinAction ? '!pl-10 !pr-3' : '!px-2.5'");
    expect(sidebarSource).not.toContain("'absolute left-3 top-1/2 z-10 -translate-x-full -translate-y-1/2 !h-6 !w-6'");
  });

  it('keeps grouped session titles aligned while allowing long titles to scroll on hover', () => {
    const sidebarSource = readFileSync(resolve(process.cwd(), 'src/components/ModernSidebar.tsx'), 'utf-8')
      + readFileSync(resolve(process.cwd(), 'src/components/sidebar/SessionRow.tsx'), 'utf-8');

    expect(sidebarSource).toContain("'space-y-0.5 overflow-hidden'");
    expect(sidebarSource).toContain('<HoverScrollSidebarLabel text={sessionTitle} />');
    expect(sidebarSource).toContain('maskImage:');
    expect(sidebarSource).toContain('WebkitMaskImage:');
    expect(sidebarSource).toContain('maskImage: isScrolling');
    expect(sidebarSource).not.toContain("pl-[26px]");
  });

  it('moves pinned sessions into a dedicated section above recent and unpins from the context menu', async () => {
    const user = userEvent.setup();
    let sessions = [
      { id: 'session-1', title: '会话 A', metadata: { authorityMode: 'craft' }, updatedAt: '2026-04-10T00:00:00Z', createdAt: '2026-04-10T00:00:00Z', mode: 'chat' },
      { id: 'session-2', title: '会话 B', updatedAt: '2026-04-10T00:10:00Z', createdAt: '2026-04-10T00:10:00Z', mode: 'chat' },
    ];

    invokeMock.mockImplementation((command: string, payload?: any) => {
      if (command === 'chat_v2_list_sessions') {
        return Promise.resolve(sessions);
      }
      if (command === 'chat_v2_list_groups') {
        return Promise.resolve([]);
      }
      if (command === 'chat_v2_update_session_settings') {
        const metadata = { authorityMode: 'plan', plan: { batchId: 'remote' } };
        const updated = {
          ...sessions[0],
          metadata: payload.settings.metadataPatch.pinned ? { ...metadata, pinned: true } : metadata,
        };
        sessions = [updated, sessions[1]];
        return Promise.resolve(updated);
      }
      return Promise.resolve([]);
    });

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    const sessionAButton = await screen.findByRole('button', { name: '会话 A' });
    await user.hover(sessionAButton);
    fireEvent.contextMenu(sessionAButton);
    fireEvent.click(await screen.findByText('置顶线程'));

    const pinnedNav = await screen.findByRole('navigation', { name: '置顶会话' });
    expect(invokeMock).toHaveBeenCalledWith('chat_v2_update_session_settings', {
      sessionId: 'session-1', settings: { metadataPatch: { pinned: true } },
    });
    const currentMetadata = () => useSessionListStore.getState().sessions.find(row => row.id === 'session-1')?.metadata;
    expect(currentMetadata()).toEqual({ authorityMode: 'plan', plan: { batchId: 'remote' }, pinned: true });
    const pinnedLabel = screen.getByText('置顶');
    const recentLabel = screen.getByText('课题');

    expect(pinnedLabel).toHaveClass('desktop-shell-nav-section-label');
    expect(recentLabel).toHaveClass('desktop-shell-nav-section-label');
    expect(within(pinnedNav).getByRole('button', { name: '会话 A' })).toBeInTheDocument();
    expect(within(pinnedNav).getByTestId('recent-session-pin-icon')).toBeInTheDocument();
    expect(screen.queryByText('已置顶')).not.toBeInTheDocument();

    const pinnedSessionButton = within(pinnedNav).getByRole('button', { name: '会话 A' });
    await user.hover(pinnedSessionButton);
    fireEvent.contextMenu(pinnedSessionButton);
    fireEvent.click(await screen.findByText('取消置顶'));

    await waitFor(() => {
      expect(screen.queryByRole('navigation', { name: '置顶会话' })).not.toBeInTheDocument();
    });
    expect(invokeMock).toHaveBeenCalledWith('chat_v2_update_session_settings', {
      sessionId: 'session-1', settings: { metadataPatch: { pinned: null } },
    });
    expect(currentMetadata()).toEqual({ authorityMode: 'plan', plan: { batchId: 'remote' } });
    expect(screen.queryByText('置顶')).not.toBeInTheDocument();
  });

  it('pins topic groups into the pinned section from the group action menu', async () => {
    let groups = [
      { id: 'group-math', name: '数学', icon: '📘', sortOrder: 0, defaultSkillIds: [], pinnedResourceIds: [], persistStatus: 'active', createdAt: '2026-04-01T00:00:00Z', updatedAt: '2026-04-05T00:00:00Z' },
      { id: 'group-physics', name: '物理', icon: '🚀', sortOrder: 1, defaultSkillIds: [], pinnedResourceIds: [], persistStatus: 'active', createdAt: '2026-04-01T00:00:00Z', updatedAt: '2026-04-05T00:00:00Z' },
    ];

    invokeMock.mockImplementation((command: string, payload?: any) => {
      if (command === 'chat_v2_list_sessions') {
        return Promise.resolve([
          { id: 'session-1', title: '代数复习', updatedAt: '2026-04-06T08:00:00Z', createdAt: '2026-04-06T08:00:00Z', mode: 'chat', groupId: 'group-math' },
          { id: 'session-2', title: '力学推导', updatedAt: '2026-04-06T09:00:00Z', createdAt: '2026-04-06T09:00:00Z', mode: 'chat', groupId: 'group-physics' },
        ]);
      }
      if (command === 'chat_v2_list_groups') {
        return Promise.resolve(groups);
      }
      if (command === 'chat_v2_update_group') {
        groups = groups.map((group) =>
          group.id === payload.groupId
            ? { ...group, ...payload.request, updatedAt: '2026-04-06T10:00:00Z' }
            : group
        );
        return Promise.resolve(groups.find((group) => group.id === payload.groupId));
      }
      return Promise.resolve([]);
    });

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    const recentNav = await screen.findByRole('navigation', { name: '课题' });
    const mathGroup = within(recentNav).getByRole('button', { name: '数学' });

    fireEvent.click(within(mathGroup.closest('section')!).getByRole('button', { name: 'Group Actions' }));
    fireEvent.click(await screen.findByText('置顶分组'));

    const updateCall = invokeMock.mock.calls.find(([command]) => command === 'chat_v2_update_group');
    expect(updateCall?.[1]).toMatchObject({
      groupId: 'group-math',
      request: { sortOrder: expect.any(Number) },
    });
    expect(updateCall?.[1].request.sortOrder).toBeLessThan(0);

    const pinnedNav = await screen.findByRole('navigation', { name: '置顶会话' });
    expect(screen.getByText('置顶')).toHaveClass('desktop-shell-nav-section-label');
    const pinnedMathGroup = within(pinnedNav).getByRole('button', { name: '数学' });
    expect(pinnedMathGroup).toBeInTheDocument();
    if (pinnedMathGroup.getAttribute('aria-expanded') === 'false') {
      fireEvent.click(pinnedMathGroup);
    }
    expect(within(pinnedNav).getByRole('button', { name: '代数复习' })).toBeInTheDocument();
    expect(within(screen.getByRole('navigation', { name: '课题' })).queryByRole('button', { name: '数学' })).not.toBeInTheDocument();
    expect(within(screen.getByRole('navigation', { name: '课题' })).getByRole('button', { name: '物理' })).toBeInTheDocument();

    invokeMock.mockClear();
    fireEvent.click(within(pinnedMathGroup.closest('section')!).getByRole('button', { name: 'Group Actions' }));
    fireEvent.click(await screen.findByText('取消置顶分组'));

    const unpinCall = invokeMock.mock.calls.find(([command]) => command === 'chat_v2_update_group');
    expect(unpinCall?.[1]).toMatchObject({
      groupId: 'group-math',
      request: { sortOrder: expect.any(Number) },
    });
    expect(unpinCall?.[1].request.sortOrder).toBeGreaterThanOrEqual(0);
    await waitFor(() => {
      expect(screen.queryByRole('navigation', { name: '置顶会话' })).not.toBeInTheDocument();
    });
    expect(within(screen.getByRole('navigation', { name: '课题' })).getByRole('button', { name: '数学' })).toBeInTheDocument();
  });

  it('shows pin rename and archive actions from the recent session context menu', async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === 'chat_v2_list_sessions') {
        return Promise.resolve([
          { id: 'session-1', title: '右键会话', updatedAt: '2026-04-10T00:00:00Z', createdAt: '2026-04-10T00:00:00Z', mode: 'chat' },
        ]);
      }
      if (command === 'chat_v2_list_groups') {
        return Promise.resolve([]);
      }
      if (command === 'chat_v2_update_session_settings' || command === 'chat_v2_archive_session') {
        return Promise.resolve(null);
      }
      return Promise.resolve([]);
    });

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    fireEvent.contextMenu(await screen.findByRole('button', { name: '右键会话' }));

    expect(screen.getByText('重命名会话')).toBeInTheDocument();
    expect(screen.getByText('置顶线程')).toBeInTheDocument();
    expect(screen.getByText('归档线程')).toBeInTheDocument();

    fireEvent.click(screen.getByText('重命名会话'));
    const renameInput = await screen.findByRole('textbox', { name: '对话名称' });
    expect(renameInput).toHaveValue('右键会话');
    fireEvent.keyDown(renameInput, { key: 'Escape' });

    fireEvent.contextMenu(await screen.findByRole('button', { name: '右键会话' }));
    fireEvent.click(screen.getByText('置顶线程'));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('chat_v2_update_session_settings', {
        sessionId: 'session-1',
        settings: { metadataPatch: { pinned: true } },
      });
    });

    fireEvent.contextMenu(screen.getAllByRole('button', { name: '右键会话' })[0]);
    fireEvent.click(screen.getAllByText('归档线程')[0]);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('chat_v2_archive_session', { sessionId: 'session-1' });
    });
  });

  it('renames recent sessions from a simple dialog opened by the left sidebar context menu', async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === 'chat_v2_list_sessions') {
        return Promise.resolve([
          { id: 'session-1', title: '旧标题', updatedAt: '2026-04-10T00:00:00Z', createdAt: '2026-04-10T00:00:00Z', mode: 'chat' },
        ]);
      }
      if (command === 'chat_v2_list_groups') {
        return Promise.resolve([]);
      }
      if (command === 'chat_v2_update_session_settings') {
        return Promise.resolve({
          id: 'session-1',
          title: '新标题',
          updatedAt: '2026-04-10T00:01:00Z',
          createdAt: '2026-04-10T00:00:00Z',
          mode: 'chat',
        });
      }
      return Promise.resolve([]);
    });

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    fireEvent.contextMenu(await screen.findByRole('button', { name: '旧标题' }));
    fireEvent.click(screen.getByText('重命名会话'));

    const input = await screen.findByRole('textbox', { name: '对话名称' });
    expect(input).toHaveValue('旧标题');

    fireEvent.change(input, { target: { value: '新标题' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('chat_v2_update_session_settings', {
        sessionId: 'session-1',
        settings: { title: '新标题' },
      });
    });
    expect(await screen.findByRole('button', { name: '新标题' })).toBeInTheDocument();
  });

  it('shows unnamed recent sessions as a placeholder in the rename dialog', async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === 'chat_v2_list_sessions') {
        return Promise.resolve([
          { id: 'session-1', updatedAt: '2026-04-10T00:00:00Z', createdAt: '2026-04-10T00:00:00Z', mode: 'chat' },
        ]);
      }
      if (command === 'chat_v2_list_groups') {
        return Promise.resolve([]);
      }
      return Promise.resolve([]);
    });

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    const conversationsNav = await screen.findByRole('navigation', { name: '对话' });
    fireEvent.contextMenu(within(conversationsNav).getByRole('button', { name: '未命名会话' }));
    fireEvent.click(screen.getByText('重命名会话'));

    const input = await screen.findByRole('textbox', { name: '对话名称' });
    expect(input).toHaveValue('');
    expect(input).toHaveAttribute('placeholder', '未命名会话');
  });

  it('G30: renders an accessible load-error banner with Retry when session loading fails and recovers on click', async () => {
    const user = userEvent.setup();
    let shouldFail = true;
    invokeMock.mockImplementation((command: string, args?: { groupId?: string }) => {
      if (command === 'chat_v2_list_sessions') {
        if (shouldFail) return Promise.reject(new Error('sqlite busy'));
        if (args?.groupId === '*') return Promise.resolve([]);
        return Promise.resolve([
          { id: 'sess-recovered-1', title: '已恢复会话', updatedAt: '2026-11-25T10:00:00Z', createdAt: '2026-11-25T10:00:00Z', mode: 'chat' },
        ]);
      }
      if (command === 'chat_v2_list_groups') return Promise.resolve([]);
      return Promise.resolve([]);
    });

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    expect(await screen.findByTestId('sidebar-sessions-load-error')).toBeInTheDocument();
    const retryButton = screen.getByTestId('sidebar-sessions-retry');
    shouldFail = false;
    await user.click(retryButton);

    expect(await screen.findByRole('button', { name: '已恢复会话' })).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByTestId('sidebar-sessions-load-error')).not.toBeInTheDocument();
    });
  });

  it('shows a retry after group failure even with an accessible inbox, and reloads topics', async () => {
    const user = userEvent.setup();
    let offline = true;
    invokeMock.mockImplementation(async (command: string, args?: { groupId?: string }) => {
      if (command === 'chat_v2_list_groups') {
        if (offline) throw new Error('busy');
        return [{ id: 'topic-a', name: '词汇复习', sortOrder: 0, updatedAt: '2026-11-25T10:00:00Z' }];
      }
      if (command === 'chat_v2_list_sessions' && args?.groupId === '') {
        return [{ id: 'inbox-a', mode: 'chat', title: '会话仍可访问', updatedAt: '2026-11-25T10:00:00Z' }];
      }
      return [];
    });
    render(<ModernSidebar currentView="chat-v2" onViewChange={() => undefined} />);
    expect(await screen.findByRole('button', { name: '会话仍可访问' })).toBeInTheDocument();
    const retry = within(screen.getByRole('alert')).getByRole('button');
    offline = false;
    await user.click(retry);
    expect(await screen.findByText('词汇复习')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('G30: renders paginated rows for 205 seeded sessions and allows expanding & loading more', async () => {
    const user = userEvent.setup();
    const allSeeded = Array.from({ length: 205 }, (_, index) => ({
      id: `sess-seed-${index + 1}`,
      title: `Seeded Chat ${index + 1}`,
      updatedAt: new Date(Date.UTC(2026, 10, 20, 0, index)).toISOString(),
      createdAt: new Date(Date.UTC(2026, 10, 20, 0, index)).toISOString(),
      mode: 'chat',
      persistStatus: 'active',
    })).reverse();

    invokeMock.mockImplementation((command: string, args?: { groupId?: string; limit?: number; offset?: number }) => {
      if (command === 'chat_v2_list_groups') return Promise.resolve([]);
      if (command === 'chat_v2_list_sessions') {
        if (args?.groupId === '*') return Promise.resolve([]);
        const offset = args?.offset ?? 0;
        const limit = args?.limit ?? 50;
        return Promise.resolve(allSeeded.slice(offset, offset + limit));
      }
      return Promise.resolve([]);
    });

    render(
      <ModernSidebar
        currentView="chat-v2"
        onViewChange={() => undefined}
      />
    );

    expect(await screen.findByRole('button', { name: 'Seeded Chat 205' })).toBeInTheDocument();
    const conversationsNav = screen.getByRole('navigation', { name: '对话' });
    await user.click(within(conversationsNav).getByRole('button', { name: '展开显示' }));
    expect(await within(conversationsNav).findByRole('button', { name: 'Seeded Chat 156' })).toBeInTheDocument();
    await user.click(within(conversationsNav).getByRole('button', { name: '加载更多' }));
    expect(await within(conversationsNav).findByRole('button', { name: 'Seeded Chat 106' })).toBeInTheDocument();
  });
});
