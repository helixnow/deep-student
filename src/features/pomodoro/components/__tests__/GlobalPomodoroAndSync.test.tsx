import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(async (_command: string, _args?: unknown) => null as unknown),
  isWebUiShell: vi.fn(() => false),
  isTouchPrimary: false,
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
  emit: vi.fn(async (name: string, payload: unknown): Promise<void> => {
    mocks.listeners.get(name)?.({ payload });
  }),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
}));

vi.mock('@/utils/platform', () => ({
  isWebUiShell: () => mocks.isWebUiShell(),
}));

vi.mock('@/hooks/useMediaQuery', () => ({
  useMediaQuery: (q: string) => (q.includes('coarse') ? mocks.isTouchPrimary : false),
}));

vi.mock('@/hooks/useKeyboardHeight', () => ({
  useKeyboardInset: () => 0,
  useIsKeyboardShown: () => false,
}));

vi.mock('@/hooks/useComposerDockHeight', () => ({
  useComposerDockHeight: () => '96px',
}));

vi.mock('@/stores/viewStore', () => ({
  useViewStore: (selector: (s: { currentView: string }) => unknown) => selector({ currentView: 'chat' }),
}));

vi.mock('@/features/workbench/core/windowStore', () => ({
  useWindowStore: (selector: (s: { windows: Record<string, unknown> }) => unknown) => selector({ windows: {} }),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, callback: (event: { payload: unknown }) => void) => {
    mocks.listeners.set(name, callback);
    return () => mocks.listeners.delete(name);
  },
  emit: mocks.emit,
}));
vi.mock('@/hooks/useTheme', () => ({ default: () => {} }));
vi.mock('@/utils/systemNotification', () => ({ sendSystemNotification: vi.fn() }));

import { GlobalPomodoroWidget } from '../GlobalPomodoroWidget';
import { PomodoroMiniWindow } from '../PomodoroMiniWindow';
import { EVT_MINI_COMMAND, EVT_MINI_READY } from '../../miniWindow';
import {
  POMODORO_SETTINGS_KEY,
  syncPomodoroSettingsFromBackend,
  usePomodoroStore,
} from '../../stores/usePomodoroStore';
import { DEFAULT_POMODORO_SETTINGS } from '../../types';

describe('GlobalPomodoroWidget & Pomodoro settings backend sync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listeners.clear();
    mocks.isWebUiShell.mockReturnValue(false);
    mocks.isTouchPrimary = false;
    usePomodoroStore.setState({
      mode: 'work',
      status: 'paused',
      timeLeft: 1200,
      sessionStartTime: new Date().toISOString(),
      phaseEndsAt: null,
      phaseStartedAt: null,
      sessionCountUp: false,
      sessionDuration: 1500,
      phaseExtraSeconds: 0,
      completedPomodorosToday: 0,
      currentTaskId: 'task-1',
      currentTaskTitle: '数学复习',
      settings: { ...DEFAULT_POMODORO_SETTINGS },
      isImmersive: false,
    });
  });

  afterEach(() => {
    cleanup();
    delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  });

  it('adds var(--keyboard-inset, 0px) to touch floating pill bottom style', () => {
    mocks.isTouchPrimary = true;
    const { container } = render(<GlobalPomodoroWidget />);
    const pill = container.querySelector('.fixed.right-6') as HTMLElement | null;
    expect(pill).not.toBeNull();
    expect(pill?.style.bottom).toContain('var(--keyboard-inset, 0px)');
  });

  it('hides pop-out mini window button when running inside WebUI shell', () => {
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    mocks.isTouchPrimary = false;

    mocks.isWebUiShell.mockReturnValue(true);
    const { container, rerender } = render(<GlobalPomodoroWidget />);
    expect(container.querySelector('[aria-label="pomodoro.controls.popOut"]')).toBeNull();

    mocks.isWebUiShell.mockReturnValue(false);
    rerender(<GlobalPomodoroWidget />);
    expect(container.querySelector('[aria-label="pomodoro.controls.popOut"]')).not.toBeNull();
  });

  it('mirrors updateSettings to backend pomodoro.settings and hydrates remote settings', async () => {
    usePomodoroStore.setState({ mode: 'idle', status: 'paused', settings: { ...DEFAULT_POMODORO_SETTINGS } });

    usePomodoroStore.getState().updateSettings({ workDuration: 1800, dailyGoal: 6 });
    expect(mocks.invoke).toHaveBeenCalledWith(
      'save_setting',
      expect.objectContaining({
        key: POMODORO_SETTINGS_KEY,
        value: expect.stringContaining('"workDuration":1800'),
      }),
    );

    mocks.invoke.mockResolvedValueOnce(JSON.stringify({ workDuration: 2400, shortBreak: 600 }));
    const applied = await syncPomodoroSettingsFromBackend();
    expect(applied).toBe(true);
    expect(usePomodoroStore.getState().settings.workDuration).toBe(2400);
    expect(usePomodoroStore.getState().settings.shortBreak).toBe(600);
    expect(usePomodoroStore.getState().timeLeft).toBe(2400);
  });

  async function openMini() {
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    render(<GlobalPomodoroWidget workbenchActive />);
    await waitFor(() => expect(mocks.listeners.has(EVT_MINI_READY)).toBe(true));
    render(<PomodoroMiniWindow />);
  }

  it('does not let a slow hydration response replace settings loaded by the mounted widget', async () => {
    usePomodoroStore.setState({ mode: 'idle' });
    let release!: (value: string) => void;
    mocks.invoke.mockImplementationOnce(() => new Promise<string>(resolve => { release = resolve; }));
    const hydration = syncPomodoroSettingsFromBackend();
    mocks.invoke.mockResolvedValueOnce(JSON.stringify({ workDuration: 2100 }));
    expect(await syncPomodoroSettingsFromBackend()).toBe(true);
    release(JSON.stringify({ workDuration: 900 }));
    expect(await hydration).toBe(false);
    expect(usePomodoroStore.getState().timeLeft).toBe(2100);
  });

  it('uses the locked duration on the ready event and ignores commands from an earlier session', async () => {
    usePomodoroStore.setState({
      settings: { ...DEFAULT_POMODORO_SETTINGS, workDuration: 2400 },
      timeLeft: 800, phaseExtraSeconds: 100,
    });
    await openMini();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50');
    fireEvent.click(screen.getByLabelText('pomodoro.controls.resume'));
    expect(usePomodoroStore.getState().status).toBe('running');
    const oldCommand = mocks.emit.mock.calls.find(([name]) => name === EVT_MINI_COMMAND)?.[1];
    act(() => {
      usePomodoroStore.getState().pause();
      usePomodoroStore.getState().start('task-2', 'History');
      usePomodoroStore.getState().pause();
    });
    await act(async () => { await mocks.emit(EVT_MINI_COMMAND, oldCommand); });
    expect(usePomodoroStore.getState()).toMatchObject({ currentTaskId: 'task-2', status: 'paused' });
  });

  it('accepts one stopwatch finish and ignores repeated finish commands during the break', async () => {
    usePomodoroStore.setState({
      sessionCountUp: true, status: 'running', phaseStartedAt: Date.now() - 75_000,
      timeLeft: 75, currentTaskId: null,
    });
    await openMini();
    fireEvent.click(screen.getByLabelText('pomodoro.controls.finish'));
    const finish = mocks.emit.mock.calls.find(([name]) => name === EVT_MINI_COMMAND)?.[1];
    await act(async () => {
      await mocks.emit(EVT_MINI_COMMAND, finish);
      await mocks.emit(EVT_MINI_COMMAND, { action: 'finish' });
    });
    expect(usePomodoroStore.getState()).toMatchObject({
      mode: 'short_break', completedPomodorosToday: 1,
    });
    expect(mocks.invoke.mock.calls.filter(([name]) => name === 'pomodoro_create_record')).toHaveLength(1);
  });
});
