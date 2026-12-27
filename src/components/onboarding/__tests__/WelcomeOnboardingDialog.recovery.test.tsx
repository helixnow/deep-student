import React, { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { useTranslation } from 'react-i18next';
import { handleAndroidBack } from '@/app/navigation/androidBackCoordinator';
import { addAppEventListener, addTypedEventListener, APP_EVENTS } from '@/events';
import { installWorkbenchHost, uninstallWorkbenchHost } from '@/app/workbench/host-runtime';
import { workbenchBus } from '@/features/workbench/core/workbenchBus';
import {
  resetWelcomeOnboardingRuntimeState,
  useWelcomeOnboarding,
  WelcomeOnboardingDialog,
} from '../WelcomeOnboardingDialog';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

function Shell({ agreed = true }: { agreed?: boolean }) {
  const { open, dismiss } = useWelcomeOnboarding(agreed);
  return open ? <WelcomeOnboardingDialog onSkip={dismiss} onConfigure={dismiss} /> : null;
}

const configured = { id: 'c1', enabled: true, model: 'study-chat', name: 'Study chat' };
const doneKey = 'onboarding_completed_flows';
const focusKey = 'onboarding_starter_focus';
const cueKey = 'onboarding_starter_cue_dismissed';

function observeStarter() {
  const events: unknown[] = [];
  onTestFinished(addTypedEventListener('deepstudent:onboarding-starter-updated', (detail) => {
    events.push({ detail, focus: localStorage.getItem(focusKey), cue: localStorage.getItem(cueKey) });
  }));
  onTestFinished(addAppEventListener(APP_EVENTS.NAVIGATE_TO_VIEW, (detail) => {
    events.push(detail);
  }));
  return events;
}

describe('welcome check with the shell props', () => {
  beforeEach(() => {
    installWorkbenchHost();
    localStorage.clear();
    resetWelcomeOnboardingRuntimeState();
    invoke.mockReset().mockImplementation(async (command) =>
      command === 'chat_v2_count_sessions' ? 0 : [],
    );
  });

  afterEach(() => {
    uninstallWorkbenchHost();
    cleanup();
    vi.restoreAllMocks();
    resetWelcomeOnboardingRuntimeState();
    workbenchBus.setEnabled(false);
  });

  it.each([
    ['hub', 'learning-hub'],
    ['chat', 'chat-v2'],
    ['anki', 'flashcards'],
  ])('publishes the %s choice before classic navigation and again on dismissal', async (focus, view) => {
    const events = observeStarter();
    const update = { detail: null, focus, cue: null };
    localStorage.setItem(cueKey, 'true');
    render(<Shell />);
    fireEvent.click(await screen.findByTestId(`welcome-feature-card-${focus}`));
    expect(events).toEqual([update]);
    localStorage.setItem(cueKey, 'true');
    fireEvent.click(screen.getByRole('button', { name: '开始使用' }));
    expect(events).toEqual([update, update, { view }, update]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each([null, 'anki'])('keeps the dismissed cue and only fills a missing starter on Escape (saved %s)', async (saved) => {
    if (saved) localStorage.setItem(focusKey, saved);
    localStorage.setItem(cueKey, 'true');
    const events = observeStarter();
    const shell = render(<Shell />);
    expect(await screen.findByTestId(`welcome-feature-card-${saved ?? 'hub'}`)).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '先随便看看' })).toHaveAccessibleDescription(
      screen.getByTestId('welcome-steps-heading').textContent,
    );
    shell.rerender(<Shell agreed={false} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    invoke.mockResolvedValueOnce([configured]);
    shell.rerender(<Shell />);
    const focus = saved ?? 'chat';
    expect(await screen.findByTestId(`welcome-feature-card-${focus}`)).toHaveAttribute('aria-pressed', 'true');
    expect(events).toEqual([]);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(events).toEqual([{ detail: null, focus, cue: 'true' }]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('still opens the library without publishing an unsaved starter when storage is blocked', async () => {
    const events = observeStarter();
    render(<Shell />);
    const start = await screen.findByRole('button', { name: '先随便看看' });
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    fireEvent.click(start);
    expect(events).toEqual([{ view: 'learning-hub' }]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('survives a StrictMode effect cleanup and does not require a key to open the library', async () => {
    workbenchBus.setEnabled(true);
    const activate = vi.spyOn(workbenchBus, 'activate').mockResolvedValue(true);
    const view = render(<StrictMode><Shell /></StrictMode>);
    fireEvent.click(await screen.findByTestId('welcome-feature-card-hub'));
    fireEvent.click(screen.getByRole('button', { name: '开始使用' }));
    expect(activate).toHaveBeenCalledWith(expect.objectContaining({ typeId: 'files' }));
    expect(localStorage.getItem('onboarding_starter_focus')).toBe('hub');
    expect(localStorage.getItem(doneKey)).toContain('welcome-v1');
    expect(invoke.mock.calls.every(([command]) => command === 'get_api_configurations')).toBe(true);
    view.unmount();
    invoke.mockClear();
    render(<Shell />);
    expect(invoke).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('discards an old workspace result after leaving, including writes and cached model labels', async () => {
    let finishHistory!: (count: number) => void;
    const pending = new Promise<number>((resolve) => { finishHistory = resolve; });
    invoke.mockResolvedValueOnce([configured]).mockReturnValueOnce(pending);
    const view = render(<Shell />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('vfs_list_notes', expect.anything()));
    view.rerender(<Shell agreed={false} />);
    await act(async () => { finishHistory(3); });
    expect(localStorage.getItem(doneKey)).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    view.rerender(<Shell />);
    expect(await screen.findByTestId('byok-provisioner-card')).toBeInTheDocument();
    view.rerender(<Shell agreed={false} />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows a local retry instead of an empty setup on failure and accepts a fresh model on retry', async () => {
    let finish!: (configs: unknown[]) => void;
    invoke.mockRejectedValueOnce(new Error('unavailable'))
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    render(<Shell />);
    expect(await screen.findByRole('alert')).toHaveTextContent('读取');
    expect(screen.queryByTestId('byok-provisioner-card')).toBeNull();
    const retry = screen.getByRole('button', { name: /重试/ });
    fireEvent.click(retry);
    expect(screen.getByRole('status')).toHaveTextContent('读取');
    expect(localStorage.getItem(doneKey)).toBeNull();
    await act(async () => { finish([configured]); });
    expect(screen.getByTestId('welcome-ai-ready-card')).toHaveTextContent('Study chat');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByTestId('byok-provisioner-card')).toBeNull();
  });

  it('lets the user leave during a retry and never reopens over the chosen task', async () => {
    let finish!: (configs: unknown[]) => void;
    invoke.mockRejectedValueOnce(new Error('offline'))
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    render(<Shell />);
    fireEvent.click(await screen.findByRole('button', { name: /重试/ }));
    fireEvent.click(screen.getByTestId('welcome-feature-card-anki'));
    fireEvent.click(screen.getByRole('button', { name: '开始使用' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => { finish([configured]); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem('onboarding_starter_focus')).toBe('anki');
  });

  it('does not show disabled or non-chat configurations as ready', async () => {
    invoke.mockResolvedValueOnce([
      { ...configured, enabled: false, apiKey: 'synthetic' },
      { ...configured, id: 'embed', isEmbedding: true },
    ]);
    render(<Shell />);
    await screen.findByRole('dialog');
    expect(screen.queryByTestId('welcome-ai-ready-card')).toBeNull();
    expect(screen.getByTestId('byok-provisioner-card')).toBeInTheDocument();
  });

  it('finds a usable chat model after a disabled entry, including one without authentication', async () => {
    invoke.mockResolvedValueOnce([
      { ...configured, name: 'Disabled', enabled: false, apiKey: 'synthetic' },
      { ...configured, id: 'c2', apiKey: '', authMode: 'none' },
    ]);
    render(<Shell />);
    expect(await screen.findByTestId('welcome-ai-ready-card')).toHaveTextContent('Study chat');
  });

  it('keeps historical users skipped if one history source is enough, and retries inconclusive reads', async () => {
    invoke.mockResolvedValueOnce([configured]).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce([]).mockResolvedValueOnce([configured])
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([{ id: 'note' }]);
    render(<Shell />);
    fireEvent.click(await screen.findByRole('button', { name: /重试/ }));
    await waitFor(() => expect(localStorage.getItem(doneKey)).toContain('welcome-v1'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('continues without storage and honours an accessible legacy skip flag', async () => {
    localStorage.setItem('onboarding_skipped', 'true');
    const initial = render(<Shell />);
    expect(invoke).not.toHaveBeenCalled();
    initial.unmount();
    vi.spyOn(localStorage, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    render(<Shell />);
    expect(await screen.findByTestId('byok-provisioner-card')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('starts in the library for a new offline learner including the shortcut in the footer', async () => {
    workbenchBus.setEnabled(true);
    const activate = vi.spyOn(workbenchBus, 'activate').mockResolvedValue(true);
    render(<Shell />);
    expect(await screen.findByTestId('welcome-feature-card-hub')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('welcome-steps-heading')).toHaveTextContent('稍后');
    fireEvent.click(screen.getByRole('button', { name: '先随便看看' }));
    expect(activate).toHaveBeenCalledWith(expect.objectContaining({ typeId: 'files' }));
    expect(localStorage.getItem('onboarding_starter_focus')).toBe('hub');
  });

  it('keeps IME Escape inside setup and closes the active layer first on Android back', async () => {
    render(<Shell />);
    const input = await screen.findByTestId('byok-key-input');
    input.focus();
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    const link = screen.getByTestId('onboarding-privacy-link');
    link.focus();
    fireEvent.click(link);
    act(() => { expect(handleAndroidBack()).toBe(true); });
    expect(link).toHaveFocus();
    expect(localStorage.getItem(doneKey)).toBeNull();
    act(() => { expect(handleAndroidBack()).toBe(true); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(localStorage.getItem(doneKey)).toContain('welcome-v1');
  });

  it.each(['zh', 'zh-Hans', ''])('keeps the language selector consistent with the displayed default (%s)', (lang) => {
    const { i18n } = useTranslation();
    const previous = i18n.language;
    try {
      i18n.language = lang;
      render(<WelcomeOnboardingDialog onConfigure={vi.fn()} onSkip={vi.fn()} preconfiguredAi />);
      expect(screen.getByRole('radio', { name: '简体中文' })).toHaveAttribute('aria-checked', 'true');
      expect(screen.getByTestId('welcome-feature-card-hub')).toHaveTextContent('导入学习资料');
    } finally {
      i18n.language = previous;
    }
  });

  it('accepts a return to the original language while the first language bundle is still loading', async () => {
    const { i18n } = useTranslation();
    let finish!: () => void;
    const pending = new Promise<void>((done) => { finish = done; });
    const changeLanguage = vi.spyOn(i18n, 'changeLanguage').mockImplementationOnce(async () => {
      await pending;
      return i18n.t;
    });
    render(<WelcomeOnboardingDialog onConfigure={vi.fn()} onSkip={vi.fn()} preconfiguredAi />);
    fireEvent.click(screen.getByRole('radio', { name: 'English' }));
    fireEvent.click(screen.getByRole('radio', { name: '简体中文' }));
    await act(async () => { finish(); });
    expect(changeLanguage).toHaveBeenLastCalledWith('zh-CN');
    expect(invoke).toHaveBeenLastCalledWith('save_setting', { key: 'language', value: 'zh-CN' });
  });
});
