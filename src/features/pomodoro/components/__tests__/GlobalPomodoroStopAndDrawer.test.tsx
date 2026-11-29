import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MobileHeaderProvider, useSetMobileDrawerOpen } from '@/components/layout/MobileHeaderContext';
import { Z_INDEX } from '@/config/zIndex';

const mocks = vi.hoisted(() => ({
  isTouchPrimary: false,
  isCompactViewport: false,
  isSmallScreen: false,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => null),
}));

vi.mock('@/utils/platform', () => ({
  isWebUiShell: () => false,
  isAndroidMobileShell: () => false,
}));

vi.mock('@/hooks/useMediaQuery', () => ({
  useMediaQuery: (q: string) => {
    if (q.includes('coarse')) return mocks.isTouchPrimary;
    if (q.includes('max-width')) return mocks.isCompactViewport;
    return false;
  },
}));

vi.mock('@/hooks/useBreakpoint', () => ({
  useBreakpoint: () => ({ isSmallScreen: mocks.isSmallScreen }),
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

vi.mock('../miniWindow', () => ({
  openPomodoroMiniWindow: vi.fn(async () => true),
  closePomodoroMiniWindow: vi.fn(async () => undefined),
  broadcastPomodoroState: vi.fn(),
  isPomodoroMiniWindowOpen: () => false,
  subscribePomodoroMiniWindowOpen: () => () => {},
  EVT_MINI_COMMAND: 'pomodoro:mini-command',
  EVT_MINI_READY: 'pomodoro:mini-ready',
}));

import { GlobalPomodoroWidget } from '../GlobalPomodoroWidget';
import { PomodoroPanel } from '../PomodoroPanel';
import { usePomodoroStore } from '../../stores/usePomodoroStore';
import { DEFAULT_POMODORO_SETTINGS } from '../../types';

const DrawerDriver: React.FC<{ open: boolean }> = ({ open }) => {
  const setDrawerOpen = useSetMobileDrawerOpen();
  React.useEffect(() => {
    setDrawerOpen(open);
  }, [open, setDrawerOpen]);
  return null;
};

describe('Pomodoro floating pill occlusion & running Stop regression fixes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isTouchPrimary = false;
    mocks.isCompactViewport = false;
    mocks.isSmallScreen = false;
    usePomodoroStore.setState({
      mode: 'work',
      status: 'running',
      timeLeft: 1400, // 100s elapsed (>10s -> requires 2-step confirm)
      sessionDuration: 1500,
      phaseExtraSeconds: 0,
      sessionStartTime: new Date().toISOString(),
      currentTaskId: 'task-1',
      currentTaskTitle: '线代复习',
      settings: { ...DEFAULT_POMODORO_SETTINGS },
      isImmersive: false,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('hides floating pill when mobile navigation drawer opens and keeps z-index below drawer/inputBar', async () => {
    const { rerender } = render(
      <MobileHeaderProvider>
        <DrawerDriver open={false} />
        <GlobalPomodoroWidget />
      </MobileHeaderProvider>,
    );

    const pill = screen.getByTestId('global-pomodoro-pill');
    expect(Number(pill.style.zIndex)).toBe(Z_INDEX.fullscreenContent);
    expect(Number(pill.style.zIndex)).toBeLessThan(Z_INDEX.drawer);

    rerender(
      <MobileHeaderProvider>
        <DrawerDriver open={true} />
        <GlobalPomodoroWidget />
      </MobileHeaderProvider>,
    );

    await waitFor(() => {
      expect(screen.queryByTestId('global-pomodoro-pill')).toBeNull();
    });
  });

  it('stops a running pomodoro reliably from GlobalPomodoroWidget even if pointer leaves between clicks', async () => {
    render(<GlobalPomodoroWidget />);
    const pill = screen.getByTestId('global-pomodoro-pill');

    fireEvent.mouseEnter(pill);
    const stopBtn = screen.getByTestId('pomodoro-pill-stop-btn');
    fireEvent.click(stopBtn);

    // Confirm state must survive mouseLeave (no silent reset)
    fireEvent.mouseLeave(pill);
    const confirmBtn = screen.getByTestId('pomodoro-pill-stop-confirm-btn');
    expect(confirmBtn).toBeInTheDocument();

    fireEvent.click(confirmBtn);
    expect(usePomodoroStore.getState().mode).toBe('idle');
    await waitFor(() => {
      expect(screen.queryByTestId('global-pomodoro-pill')).toBeNull();
    });
  });

  it('wraps mobile PomodoroPanel secondary controls cleanly and stops running timer on confirm', () => {
    mocks.isSmallScreen = true;
    mocks.isTouchPrimary = true;

    render(<PomodoroPanel />);
    const bar = screen.getByTestId('pomodoro-mobile-secondary-bar');
    expect(bar.className).toContain('flex-wrap');
    expect(bar.className).not.toContain('overflow-x-auto');

    fireEvent.click(screen.getByTestId('pomodoro-stop-btn'));
    const confirmBtn = screen.getByTestId('pomodoro-stop-confirm-btn');
    expect(confirmBtn).toBeInTheDocument();

    fireEvent.click(confirmBtn);
    expect(usePomodoroStore.getState().mode).toBe('idle');
  });
});
