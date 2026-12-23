import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import PomodoroAppWindow from '@/features/workbench/apps/system/PomodoroAppWindow';
import { PomodoroPanel } from '../PomodoroPanel';
import { PomodoroStatsContent } from '../PomodoroStatsPopover';
import { POMODORO_RECORD_SAVED_EVENT, usePomodoroStore } from '../../stores/usePomodoroStore';
import { formatLocalDateKey } from '../../utils/localDate';
import type { PomodoroDailyStat, PomodoroTodayStats } from '../../api';

const source = vi.hoisted(() => ({
  daily: vi.fn(), hours: vi.fn(), today: vi.fn(), record: vi.fn(), compact: false,
}));
vi.mock('../../api', () => ({
  getPomodoroDailyStats: source.daily,
  listPomodorosInRange: source.hours,
  getPomodoroTodayStats: source.today,
  createPomodoroRecord: source.record,
}));
vi.mock('@/features/todo/api', () => ({ listAllPendingItems: vi.fn(async () => []) }));
vi.mock('@/features/workbench/apps/system/flashcardsDueSource', () => ({
  getFlashcardsDueCount: () => 0, subscribeFlashcardsDueCount: () => () => {},
}));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => ({ isSmallScreen: source.compact }) }));
vi.mock('@/hooks/useMediaQuery', () => ({ useMediaQuery: () => false }));
vi.mock('@/utils/systemNotification', () => ({ sendSystemNotification: vi.fn() }));
vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tauri-apps/api/core')>(),
  invoke: async (command: string) => command === 'get_data_space_info' ? { active_slot: 'slotA' } : null,
}));

function snapshot(seconds: number): PomodoroTodayStats {
  return { completedCount: 0, interruptedCount: seconds > 0 ? 1 : 0, totalFocusSeconds: seconds };
}
function daily(seconds: number): PomodoroDailyStat[] {
  return [{ date: formatLocalDateKey(), focusSeconds: seconds, completedCount: 0, interruptedCount: 1 }];
}
function app(active = true) {
  return <PomodoroAppWindow windowId="timer" instanceKey={null} launchPayload={null}
    isActive={active} isVisible onTitleChange={vi.fn()} requestClose={vi.fn()} />;
}

describe('live focus summaries and keyboard ownership', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    source.compact = false;
    source.daily.mockResolvedValue(daily(15));
    source.hours.mockResolvedValue([]);
    source.today.mockResolvedValue(snapshot(15));
    source.record.mockResolvedValue({ id: 'saved' });
    usePomodoroStore.getState().stop(false);
  });
  afterEach(async () => {
    cleanup();
    await usePomodoroStore.getState().flushPendingRecords();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(['workbench', 'panel', 'mobile'])('requires an explicit abandon action after repeated preview taps in %s', async (surface) => {
    source.compact = surface === 'mobile';
    vi.useFakeTimers({ toFake: ['Date'] });
    const timer = usePomodoroStore.getState;
    timer().start();
    vi.setSystemTime(Date.now() + 59_000);
    timer().tick();
    render(surface === 'workbench' ? app() : <PomodoroPanel />);
    const end = screen.getByRole('button', { name: /结束预览|finishEarlyShort$/ });
    fireEvent.click(end);
    fireEvent.click(end);
    expect(timer().mode).toBe('work');
    expect(source.record).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('pomodoro-stop-confirm-btn'));
    await act(async () => { await timer().flushPendingRecords(); });
    expect(timer().mode).toBe('idle');
    expect(source.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      actualDuration: 59, status: 'interrupted',
    }));
  });

  it.each(['workbench', 'panel', 'mobile'])('credits one full minute exactly once in %s', async (surface) => {
    source.compact = surface === 'mobile';
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.stubGlobal('AudioContext', class {
      state = 'suspended';
      resume = () => new Promise<void>(() => {});
    });
    const timer = usePomodoroStore.getState;
    timer().start();
    vi.setSystemTime(Date.now() + 60_000);
    timer().tick();
    render(surface === 'workbench' ? app() : <PomodoroPanel />);
    const finish = screen.getByRole('button', { name: /提前完成并记录|finishEarly$/ });
    fireEvent.click(finish);
    fireEvent.click(finish);
    await act(async () => { await timer().flushPendingRecords(); });
    expect(timer().mode).toBe('short_break');
    expect(source.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      actualDuration: 60, status: 'completed',
    }));
  });

  it('previews the credited time while paused and records only time spent working', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const timer = usePomodoroStore.getState;
    timer().start();
    vi.setSystemTime(Date.now() + 65_000);
    timer().pause();
    vi.setSystemTime(Date.now() + 120_000);
    render(app());
    const hint = screen.getByText('已专注 01:05，提前完成计 1 次');
    expect(hint).toHaveAttribute('aria-hidden', 'false');
    fireEvent.click(screen.getByRole('button', { name: /提前完成并记录/ }));
    await act(async () => { await timer().flushPendingRecords(); });
    expect(source.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      actualDuration: 65, duration: 1500, status: 'completed',
    }));
  });

  it('refreshes trend, week and hours after persistence without changing the selected day or range', async () => {
    const { container } = render(<PomodoroStatsContent />);
    const radios = screen.getAllByRole('radio');
    fireEvent.click(radios[2]);
    const bar = await screen.findByRole('button', { pressed: false });
    fireEvent.click(bar);
    source.daily.mockResolvedValue(daily(90));
    await act(async () => { window.dispatchEvent(new CustomEvent(POMODORO_RECORD_SAVED_EVENT)); });
    expect(container.querySelector('strong[data-focus-seconds]')).toHaveAttribute('data-focus-seconds', '90');
    expect(screen.getByText('pomodoro.statsPopover.activeDailyAvg')).toBeInTheDocument();
    expect(screen.getByText('pomodoro.statsPopover.weekDailyAvg')).toBeInTheDocument();
    expect(radios[2]).toBeChecked();
    expect(screen.getByRole('button', { pressed: true })).toBe(bar);
    expect(source.hours).toHaveBeenCalledTimes(3);
    expect(source.daily.mock.calls.map(([days]) => days)).toEqual([7, 14, 30, 30, 14]);
  });

  it('refreshes another window’s saved duration only on confirmation in the active data slot', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    await usePomodoroStore.getState().flushPendingRecords();
    const { container } = render(<PomodoroPanel />);
    fireEvent.click(screen.getByLabelText('pomodoro.statsPopover.title'));
    await act(async () => {});
    const notify = (slot: string, newValue: string | null) => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'pomodoro-pending:' + slot + ':same-phase-0123456789', newValue,
      }));
    };
    source.today.mockResolvedValue(snapshot(105));
    source.daily.mockResolvedValue(daily(105));
    await act(async () => { notify('slotB', null); notify('slotA', '{}'); });
    expect(source.today).toHaveBeenCalledTimes(1);
    expect(source.daily).toHaveBeenCalledTimes(2);
    await act(async () => { notify('slotA', null); });
    expect(source.today).toHaveBeenCalledTimes(2);
    expect(source.daily).toHaveBeenCalledTimes(4);
    expect(container.querySelector('strong[data-focus-seconds]')).toHaveAttribute('data-focus-seconds', '105');
    expect(screen.getByTestId('pomodoro-today-badge').parentElement?.querySelector('[data-focus-seconds]'))
      .toHaveAttribute('data-focus-seconds', '105');
  });

  it('keeps the latest range if an older request settles out of order and retries one failed section', async () => {
    let resolveOld!: (stats: PomodoroDailyStat[]) => void;
    source.daily.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
    const { container } = render(<PomodoroStatsContent />);
    source.hours.mockRejectedValueOnce(new Error('unavailable'));
    fireEvent.keyDown(screen.getAllByRole('radio')[0], { key: 'End' });
    const retry = await screen.findByRole('button', { name: '重试' });
    await act(async () => resolveOld(daily(800)));
    expect(container.querySelector('strong[data-focus-seconds]')).toHaveAttribute('data-focus-seconds', '15');
    const requests = source.daily.mock.calls.length;
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    expect(source.hours).toHaveBeenCalledTimes(3);
    expect(source.daily).toHaveBeenCalledTimes(requests);
    expect(screen.getAllByRole('radio')[3]).toBeChecked();
  });

  it('retains the selected inline trend when the panel crosses its compact breakpoint and back', async () => {
    const { rerender } = render(<PomodoroPanel />);
    fireEvent.click(screen.getByLabelText('pomodoro.statsPopover.title'));
    fireEvent.click(screen.getAllByRole('radio')[2]);
    await act(async () => {});
    const count = source.daily.mock.calls.length;
    for (const compact of [true, false]) {
      source.compact = compact;
      rerender(<PomodoroPanel />);
      expect(screen.getAllByRole('radio')[2]).toBeChecked();
      expect(source.daily).toHaveBeenCalledTimes(count);
    }
  });

  it('keeps IME Escape inside inline content, then restores the trigger on a real Escape', async () => {
    render(<PomodoroPanel />);
    const trigger = screen.getByLabelText('pomodoro.statsPopover.title');
    fireEvent.click(trigger);
    const choice = screen.getAllByRole('radio')[0];
    choice.focus();
    fireEvent.keyDown(choice, { key: 'Escape', isComposing: true });
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(choice, { key: 'Escape' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
    expect(choice.closest('[inert]')).not.toBeNull();
  });

  it('leaves Escape to an open native dialog while the inline panel is visible', async () => {
    const { container } = render(<PomodoroPanel />);
    const trigger = screen.getByLabelText('pomodoro.statsPopover.title');
    fireEvent.click(trigger);
    const panel = container.querySelector<HTMLElement>('[data-pomodoro-mode]')!;
    panel.getClientRects = () => [new DOMRect(0, 0, 800, 500)] as unknown as DOMRectList;
    const dialog = document.createElement('dialog');
    dialog.open = true;
    panel.appendChild(dialog);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('uses the host result after a delayed save and discards an older summary in the workbench', async () => {
    let release!: (stats: PomodoroTodayStats) => void;
    let persist!: () => void;
    source.today.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    source.record.mockImplementationOnce(() => new Promise<void>(resolve => { persist = resolve; }));
    const timer = usePomodoroStore.getState;
    timer().start();
    usePomodoroStore.setState({ status: 'paused', phaseEndsAt: null, timeLeft: 1485 });
    const { container } = render(app());
    source.today.mockResolvedValue(snapshot(0));
    await act(async () => timer().stop());
    source.today.mockResolvedValue(snapshot(15));
    await act(async () => { persist(); await timer().flushPendingRecords(); });
    await act(async () => release(snapshot(1200)));
    expect(container.querySelector('.wb-sys-pomo-today-meta')).toHaveAttribute('data-focus-seconds', '15');
  });

  it('drops yesterday’s workbench total on an idle midnight wake', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 31, 23, 59));
    const { container } = render(app());
    await act(async () => {});
    expect(container.querySelector('[data-focus-seconds]')).toBeInTheDocument();
    source.today.mockResolvedValue(snapshot(0));
    vi.setSystemTime(new Date(2027, 0, 1, 0, 5));
    await act(async () => { fireEvent.focus(window); });
    expect(container.querySelector('[data-focus-seconds]')).toBeNull();
  });

  it('leaves inactive windows, nested dialogs and composing input alone on Escape', () => {
    const { container, rerender } = render(app());
    fireEvent.click(screen.getByRole('button', { name: '专注趋势' }));
    const sub = container.querySelector('.wb-sys-pomo-view-sub')!;
    rerender(app(false));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(sub).toHaveAttribute('data-active', 'true');
    rerender(app());
    fireEvent.keyDown(sub, { key: 'Escape', isComposing: true });
    expect(sub).toHaveAttribute('data-active', 'true');
    const dialog = document.createElement('dialog');
    sub.appendChild(dialog);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(sub).toHaveAttribute('data-active', 'true');
  });

  it.each([['专注趋势', '番茄钟设置'], ['番茄钟设置', '开始专注']])(
    'returns to %s on Escape and moves to %s on Tab', async (name, nextName) => {
      const user = userEvent.setup();
      render(app());
      const trigger = screen.getByRole('button', { name });
      await user.click(trigger);
      expect(screen.getByRole('region', { name })).toHaveFocus();
      await user.keyboard('{Escape}');
      await waitFor(() => expect(trigger).toHaveFocus());
      await user.tab();
      expect(screen.getByRole('button', { name: nextName })).toHaveFocus();
    },
  );
});
