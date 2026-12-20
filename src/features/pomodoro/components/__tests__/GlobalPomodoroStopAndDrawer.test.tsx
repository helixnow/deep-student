import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MobileHeaderProvider, useSetMobileDrawerOpen } from '@/components/layout/MobileHeaderContext';
import { Z_INDEX } from '@/config/zIndex';

const mocks = vi.hoisted(() => ({
  isTouchPrimary: false,
  isCompactViewport: false,
  isSmallScreen: false,
  keyboardShown: false,
  currentView: 'chat-v2',
  composerDockHeight: null as string | null,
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
  useIsKeyboardShown: () => mocks.keyboardShown,
}));

vi.mock('@/hooks/useComposerDockHeight', () => ({
  useComposerDockHeight: () => mocks.composerDockHeight,
}));

vi.mock('@/stores/viewStore', () => ({
  useViewStore: (selector: (s: { currentView: string }) => unknown) => selector({ currentView: mocks.currentView }),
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
    mocks.keyboardShown = false;
    mocks.currentView = 'chat-v2';
    mocks.composerDockHeight = null;
    usePomodoroStore.setState({
      mode: 'work',
      status: 'running',
      timeLeft: 1400, // 100s elapsed (>10s -> requires 2-step confirm)
      phaseEndsAt: Date.now() + 1400_000,
      phaseStartedAt: null,
      sessionCountUp: false,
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

  it.each([false, true])('keeps compact timer controls in their own row (touch %s)', (touch) => {
    mocks.isCompactViewport = true;
    mocks.isTouchPrimary = touch;
    const dock = document.createElement('div');
    const { rerender } = render(<GlobalPomodoroWidget dockTarget={dock} />);
    const timer = dock.querySelector<HTMLElement>('[data-testid="global-pomodoro-pill"]')!;
    expect(timer).toHaveAttribute('data-docked', 'true');
    expect(timer).not.toHaveClass('fixed');
    expect(timer.style.bottom).toBe('');
    fireEvent.click(timer.querySelector('[data-testid="pomodoro-pill-stop-btn"]')!);
    expect(timer.querySelector('[data-testid="pomodoro-pill-stop-confirm-btn"]')).not.toBeNull();
    expect(timer.querySelector('[aria-label="pomodoro.controls.pause"]')).toBeNull();
    expect(timer).toHaveTextContent('23:20');

    mocks.keyboardShown = true;
    rerender(<GlobalPomodoroWidget dockTarget={dock} />);
    expect(dock).toBeEmptyDOMElement();
    expect(usePomodoroStore.getState().status).toBe('running');
    mocks.keyboardShown = false;
    mocks.currentView = 'todo';
    rerender(<GlobalPomodoroWidget dockTarget={dock} />);
    expect(dock).toBeEmptyDOMElement();
  });

  it('only reserves a kept-alive composer’s height while chat is visible', () => {
    mocks.isCompactViewport = true;
    mocks.composerDockHeight = '415px';
    const { rerender } = render(<GlobalPomodoroWidget />);
    const pill = screen.getByTestId('global-pomodoro-pill');
    expect(pill.style.bottom).toContain('415px');

    mocks.currentView = 'learning-hub';
    rerender(<GlobalPomodoroWidget />);
    expect(pill.style.bottom).toContain('96px');
    expect(pill.style.bottom).toContain('--keyboard-inset');

    mocks.currentView = 'chat-v2';
    rerender(<GlobalPomodoroWidget />);
    expect(pill.style.bottom).toContain('415px');
  });

  it('releases a temporary resize offset after the keyboard and composer settle', async () => {
    mocks.isCompactViewport = true;
    mocks.composerDockHeight = '415px';
    const { rerender } = render(<GlobalPomodoroWidget />);
    const pill = screen.getByTestId('global-pomodoro-pill');
    vi.spyOn(pill, 'getBoundingClientRect').mockReturnValue(new DOMRect(172, 150, 124, 48));
    let top = -109;
    Object.defineProperties(pill, {
      offsetTop: { get: () => top },
      offsetHeight: { value: 48 },
    });
    fireEvent(window, new Event('resize'));
    await waitFor(() => expect(pill.style.transform).toContain('translateY(133px)'));

    top = 26;
    mocks.composerDockHeight = '280px';
    rerender(<GlobalPomodoroWidget />);
    await waitFor(() => expect(pill.style.transform).not.toContain('translateY'));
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

  it('only lets paused controls yield to quick add while the keyboard is up and tools are closed', () => {
    mocks.isSmallScreen = true;
    usePomodoroStore.setState({ status: 'paused', phaseEndsAt: null });
    const { container, rerender } = render(<PomodoroPanel />);
    const collapsible = () => container.querySelector('[data-collapse-on-quick-add]');
    expect(collapsible()).toBeNull();
    mocks.keyboardShown = true;
    rerender(<PomodoroPanel />);
    expect(collapsible()).toContainElement(screen.getByTestId('pomodoro-mobile-secondary-bar'));
    const more = screen.getByRole('button', { name: /更多操作|pomodoro.controls.more|More actions/i });
    expect(collapsible()).not.toContainElement(more);
    fireEvent.click(more);
    expect(collapsible()).toBeNull();
    fireEvent.click(more);
    expect(collapsible()).not.toBeNull();
  });

  it('toggles mobile tools during focus without taking away phase controls', () => {
    mocks.isSmallScreen = true;
    mocks.keyboardShown = true;
    const { container } = render(<PomodoroPanel />);
    expect(container.querySelector('[data-collapse-on-quick-add]')).toBeNull();
    const more = screen.getByRole('button', { name: /更多操作|pomodoro.controls.more|More actions/i });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    const count = screen.getByTestId('pomodoro-mobile-secondary-bar').querySelectorAll('button').length;
    fireEvent.click(more);
    expect(more).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('pomodoro-mobile-secondary-bar').querySelectorAll('button').length).toBeGreaterThan(count);
    fireEvent.click(more);
    expect(more).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTestId('pomodoro-mobile-secondary-bar').querySelectorAll('button')).toHaveLength(count);
    expect(screen.getByTestId('pomodoro-stop-btn')).toBeVisible();
  });

  it.each(['panel', 'pill'])('clears the %s stop confirmation when switching to another task', async (surface) => {
    mocks.isSmallScreen = true;
    mocks.isTouchPrimary = true;
    render(surface === 'panel' ? <PomodoroPanel /> : <GlobalPomodoroWidget />);
    const prefix = surface === 'panel' ? 'pomodoro' : 'pomodoro-pill';
    // The floating controls enter from opacity 0. Wait for a visible target before clicking.
    await waitFor(() => expect(screen.getByTestId(`${prefix}-stop-btn`)).toBeVisible());
    fireEvent.click(screen.getByTestId(`${prefix}-stop-btn`));
    expect(screen.getByTestId(`${prefix}-stop-confirm-btn`)).toBeVisible();

    act(() => usePomodoroStore.getState().start('task-2', '新任务'));
    expect(screen.queryByTestId(`${prefix}-stop-confirm-btn`)).toBeNull();
    expect(screen.getByTestId(`${prefix}-stop-btn`)).toBeVisible();
    expect(usePomodoroStore.getState()).toMatchObject({
      mode: 'work', status: 'running', currentTaskId: 'task-2',
    });
  });

  it('keeps the mobile primary controls outside the scrollable tools when time runs low', () => {
    mocks.isSmallScreen = true;
    usePomodoroStore.setState({ timeLeft: 121 });
    render(<PomodoroPanel />);
    const more = screen.getByRole('button', { name: /更多操作|pomodoro.controls.more|More actions/i });
    const tools = screen.getByTestId('pomodoro-mobile-secondary-bar');
    const initialCount = tools.querySelectorAll('button').length;
    act(() => usePomodoroStore.setState({ timeLeft: 120 }));
    expect(tools.querySelectorAll('button')).toHaveLength(initialCount);
    expect(tools.closest('.overflow-y-auto')).toBeTruthy();
    expect(more.closest('.overflow-y-auto')).toBeNull();
    fireEvent.click(more);
    expect(screen.getAllByRole('button', { name: /pomodoro.controls.extendTitle|延长当前阶段|Extend current phase/i })).toHaveLength(2);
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
