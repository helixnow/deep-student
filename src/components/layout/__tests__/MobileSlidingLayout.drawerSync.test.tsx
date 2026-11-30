import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MobileHeaderProvider } from '@/components/layout/MobileHeaderContext';
import { MobileSlidingLayout } from '@/components/layout/MobileSlidingLayout';
import { GlobalPomodoroWidget } from '@/features/pomodoro/components/GlobalPomodoroWidget';
import { usePomodoroStore } from '@/features/pomodoro/stores/usePomodoroStore';
import { DEFAULT_POMODORO_SETTINGS } from '@/features/pomodoro/types';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => null),
}));

vi.mock('@/utils/platform', () => ({
  isWebUiShell: () => false,
  isAndroidMobileShell: () => false,
  isMacOS: () => false,
  isMobilePlatform: () => true,
}));

vi.mock('@/hooks/useMediaQuery', () => ({
  useMediaQuery: () => false,
}));

vi.mock('@/hooks/useKeyboardHeight', () => ({
  useKeyboardInset: () => 0,
}));

vi.mock('@/hooks/useComposerDockHeight', () => ({
  useComposerDockHeight: () => null,
}));

vi.mock('@/stores/viewStore', () => ({
  useViewStore: (selector: (s: { currentView: string }) => unknown) => selector({ currentView: 'chat-v2' }),
}));

vi.mock('@/features/workbench/core/windowStore', () => ({
  useWindowStore: (selector: (s: { windows: Record<string, unknown> }) => unknown) => selector({ windows: {} }),
}));

vi.mock('@/features/pomodoro/miniWindow', () => ({
  openPomodoroMiniWindow: vi.fn(async () => true),
  closePomodoroMiniWindow: vi.fn(async () => undefined),
  broadcastPomodoroState: vi.fn(),
  isPomodoroMiniWindowOpen: () => false,
  subscribePomodoroMiniWindowOpen: () => () => {},
  EVT_MINI_COMMAND: 'pomodoro:mini-command',
  EVT_MINI_READY: 'pomodoro:mini-ready',
}));

describe('MobileSlidingLayout <-> GlobalPomodoroWidget real drawer sync & a11y', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usePomodoroStore.setState({
      mode: 'work',
      status: 'running',
      timeLeft: 1400,
      sessionDuration: 1500,
      phaseExtraSeconds: 0,
      sessionStartTime: new Date().toISOString(),
      currentTaskId: 'task-sync-1',
      currentTaskTitle: '微积分作业',
      settings: { ...DEFAULT_POMODORO_SETTINGS },
      isImmersive: false,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('synchronizes MobileSlidingLayout drawerOpen state into MobileHeaderContext so GlobalPomodoroWidget yields automatically', async () => {
    const { rerender } = render(
      <MobileHeaderProvider>
        <MobileSlidingLayout
          sidebar={<div>Sidebar Nav</div>}
          sidebarOpen={false}
          onSidebarOpenChange={vi.fn()}
          showSidebarAppNavigation={false}
        >
          <div>Main Content</div>
        </MobileSlidingLayout>
        <GlobalPomodoroWidget />
      </MobileHeaderProvider>,
    );

    expect(screen.getByTestId('global-pomodoro-pill')).toBeInTheDocument();

    rerender(
      <MobileHeaderProvider>
        <MobileSlidingLayout
          sidebar={<div>Sidebar Nav</div>}
          sidebarOpen={true}
          onSidebarOpenChange={vi.fn()}
          showSidebarAppNavigation={false}
        >
          <div>Main Content</div>
        </MobileSlidingLayout>
        <GlobalPomodoroWidget />
      </MobileHeaderProvider>,
    );

    await waitFor(() => {
      expect(screen.queryByTestId('global-pomodoro-pill')).toBeNull();
    });

    rerender(
      <MobileHeaderProvider>
        <MobileSlidingLayout
          sidebar={<div>Sidebar Nav</div>}
          sidebarOpen={false}
          onSidebarOpenChange={vi.fn()}
          showSidebarAppNavigation={false}
        >
          <div>Main Content</div>
        </MobileSlidingLayout>
        <GlobalPomodoroWidget />
      </MobileHeaderProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('global-pomodoro-pill')).toBeInTheDocument();
    });
  });

  it('exposes a descriptive accessible aria-label on the Abandon? confirm button', () => {
    render(<GlobalPomodoroWidget />);
    const pill = screen.getByTestId('global-pomodoro-pill');

    fireEvent.mouseEnter(pill);
    fireEvent.click(screen.getByTestId('pomodoro-pill-stop-btn'));

    const confirmBtn = screen.getByTestId('pomodoro-pill-stop-confirm-btn');
    const ariaLabel = confirmBtn.getAttribute('aria-label') ?? '';
    expect(ariaLabel.trim().length).toBeGreaterThan(0);
  });
});
