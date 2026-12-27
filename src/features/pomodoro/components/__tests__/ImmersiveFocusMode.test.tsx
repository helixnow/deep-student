import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ImmersiveFocusMode } from '../ImmersiveFocusMode';
import { usePomodoroStore } from '../../stores/usePomodoroStore';
import { DEFAULT_POMODORO_SETTINGS } from '../../types';
import { noiseEngine } from '../../noiseEngine';

const device = vi.hoisted(() => ({ language: 'zh-CN', reduced: false }));
vi.mock('react-i18next', async () => {
  const i18n = (await import('i18next')).createInstance();
  await i18n.init({
    lng: 'zh-CN',
    resources: {
      'zh-CN': { todo: (await import('@/locales/zh-CN/todo.json')).default },
      'en-US': { todo: (await import('@/locales/en-US/todo.json')).default },
    },
  });
  return {
    initReactI18next: { type: '3rdParty', init: vi.fn() },
    useTranslation: () => ({ t: i18n.getFixedT(device.language, 'todo'), i18n }),
  };
});
vi.mock('@/hooks/useMediaQuery', () => ({
  useMediaQuery: (query: string) => query.includes('coarse') || (device.reduced && query.includes('reduce')),
}));
vi.mock('../../noiseEngine', () => ({
  NOISE_TYPES: ['brown', 'pink', 'white', 'rain'],
  noiseEngine: { start: vi.fn(), stop: vi.fn(), setType: vi.fn(), setVolume: vi.fn() },
}));
vi.mock('@/utils/systemNotification', () => ({ sendSystemNotification: vi.fn() }));
vi.mock('../../api', () => ({ createPomodoroRecord: vi.fn(async () => ({ id: 'saved' })) }));

const state = usePomodoroStore.getState;

describe('immersive focus control ownership', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    device.language = 'zh-CN';
    device.reduced = false;
    state().stop(false);
    usePomodoroStore.setState({
      settings: { ...DEFAULT_POMODORO_SETTINGS, workDuration: 300 },
      noiseEnabled: false,
    });
    state().start('task', '英语听力复习 • Listening comprehension '.repeat(12));
    state().pause();
  });
  afterEach(() => {
    cleanup();
    document.documentElement.style.cssText = '';
    vi.unstubAllGlobals();
  });

  it.each([
    [360, 780, 'zh-CN', false, 130], [375, 667, 'zh-CN', true, 130], [430, 932, 'en-US', true, 130],
    [568, 320, 'en-US', true, 130], [640, 320, 'zh-CN', true, 130], [812, 375, 'en-US', false, 130],
    [640, 320, 'en-US', true, 200],
  ] as const)('keeps sound, task and control gaps separate at %i × %i %s reduced=%s scale=%i', async (width, height, language, reduced, scale) => {
    device.language = language;
    device.reduced = reduced;
    vi.stubGlobal('innerWidth', width);
    vi.stubGlobal('innerHeight', height);
    document.documentElement.style.cssText = `font-size:${16 * scale / 100}px;--mobile-safe-area-top:24px;--mobile-safe-area-bottom:24px`;
    const close = vi.fn();
    const user = userEvent.setup();
    const { container } = render(<ImmersiveFocusMode onClose={close} />);
    const zh = language === 'zh-CN';
    const enable = screen.getByRole('button', { name: zh ? '开启环境音' : 'Enable ambient sound' });
    await user.pointer({ keys: '[TouchA]', target: enable.querySelector('svg')! });
    expect(noiseEngine.start).toHaveBeenCalledTimes(1);
    expect(enable).toHaveAttribute('aria-pressed', 'true');
    const volume = screen.getByRole('slider');
    if (width >= 480) {
      fireEvent.change(volume, { target: { value: '42' } });
      fireEvent.click(volume);
      expect(state().settings.noiseVolume).toBe(0.42);
    } else {
      expect(volume).toHaveClass('hidden', 'min-[480px]:block');
    }
    const cycle = screen.getByRole('button', { name: zh ? '切换音色' : 'Cycle sound' });
    if (width >= 400) fireEvent.click(cycle);
    else expect(cycle).toHaveClass('hidden', 'min-[400px]:block');
    await user.pointer({ keys: '[TouchA]', target: enable });
    expect(noiseEngine.stop).toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ mode: 'work', status: 'paused', timeLeft: 300 });
    for (const target of [
      container.querySelector('.pomodoro-focus-header')!, screen.getByRole('timer'),
      screen.getByTitle(/Listening comprehension/), container.querySelector('.pomodoro-focus-actions')!,
    ]) {
      fireEvent.click(target);
      expect(state().status).toBe('paused');
    }
    fireEvent.click(screen.getByRole('button', { name: /退出专注模式|Exit focus mode/ }));
    expect(close).toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ status: 'paused', timeLeft: 300 });
  });

  it('uses Space on the focused sound button, ignores IME, and keeps intentional background taps', async () => {
    const user = userEvent.setup();
    const close = vi.fn();
    render(<ImmersiveFocusMode onClose={close} />);
    const sound = screen.getByRole('button', { name: '开启环境音' });
    sound.focus();
    await user.keyboard(' ');
    expect(state()).toMatchObject({ noiseEnabled: true, status: 'paused' });
    const dialog = screen.getByRole('dialog');
    fireEvent.keyDown(dialog, { key: 'Escape', keyCode: 229 });
    fireEvent.keyDown(dialog, { key: ' ', isComposing: true });
    fireEvent.keyDown(dialog, { key: ' ', repeat: true });
    expect(close).not.toHaveBeenCalled();
    expect(state().status).toBe('paused');
    fireEvent.click(dialog);
    expect(state().status).toBe('running');
    fireEvent.keyDown(dialog, { key: ' ' });
    expect(state().status).toBe('paused');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('returns focus to Stop on Escape before leaving immersive mode', async () => {
    const close = vi.fn();
    const user = userEvent.setup();
    usePomodoroStore.setState({ timeLeft: 250 });
    render(<ImmersiveFocusMode onClose={close} />);
    screen.getByRole('button', { name: '停止' }).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: '放弃' })).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(close).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '停止' })).toHaveFocus();
    expect(state()).toMatchObject({ mode: 'work', status: 'paused', timeLeft: 250 });

    await user.keyboard('{Escape}');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('dismisses the pending decision first on native dialog cancel without stealing slider focus', () => {
    const close = vi.fn();
    usePomodoroStore.setState({ timeLeft: 250, noiseEnabled: true });
    render(<ImmersiveFocusMode onClose={close} />);
    const dialog = screen.getByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    const volume = screen.getByRole('slider');
    volume.focus();
    const cancelDialog = () => fireEvent(dialog, new Event('cancel', { cancelable: true }));

    expect(cancelDialog()).toBe(false);
    expect(close).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '停止' })).toBeInTheDocument();
    expect(volume).toHaveFocus();
    expect(state()).toMatchObject({ mode: 'work', status: 'paused', timeLeft: 250 });

    expect(cancelDialog()).toBe(false);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('keeps a held preview from completing the immersive stopwatch on key repeat', () => {
    usePomodoroStore.setState({ sessionCountUp: true, status: 'running', phaseStartedAt: Date.now() - 59000,
      timeLeft: 59, completedPomodorosToday: 0 });
    render(<ImmersiveFocusMode onClose={vi.fn()} />);
    const button = screen.getByRole('button', { name: /结束预览/ });
    fireEvent.keyDown(button, { key: ' ' });
    act(() => usePomodoroStore.setState({ timeLeft: 60, phaseStartedAt: Date.now() - 60000 }));
    fireEvent.keyDown(button, { key: ' ', repeat: true });
    fireEvent.keyUp(button, { key: ' ' });
    fireEvent.click(button);
    expect(state()).toMatchObject({ mode: 'work', completedPomodorosToday: 0 });
    fireEvent.click(button);
    expect(state()).toMatchObject({ mode: 'short_break', completedPomodorosToday: 1 });
  });

  it('does not treat a second preview tap as tapping the explicit abandon control', () => {
    usePomodoroStore.setState({
      sessionCountUp: true, status: 'running', phaseStartedAt: Date.now() - 15_000, timeLeft: 15,
    });
    render(<ImmersiveFocusMode onClose={vi.fn()} />);
    const preview = screen.getByRole('button', { name: /结束预览/ });
    fireEvent.click(preview);
    fireEvent.click(preview);
    expect(state().mode).toBe('work');
    fireEvent.click(screen.getByTestId('immersive-pomodoro-stop-btn'));
    expect(state().mode).toBe('idle');
  });
});
