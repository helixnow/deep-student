import React from 'react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const { pendingItemsMock } = vi.hoisted(() => ({
  pendingItemsMock: vi.fn(async () => [
    {
      id: 'todo_bound_1',
      todoListId: 'tdl_inbox',
      title: '完成考研数学错题整理',
      status: 'pending',
      priority: 'high',
      tagsJson: '[]',
      sortOrder: 0,
      attachmentsJson: '[]',
      createdAt: '2026-11-24T00:00:00Z',
      updatedAt: '2026-11-24T00:00:00Z',
    },
  ]),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: string | Record<string, unknown>) =>
      typeof opts === 'string'
        ? opts
        : opts && typeof opts.defaultValue === 'string'
          ? opts.defaultValue
          : key,
    i18n: { language: 'zh-CN' },
  }),
}));

vi.mock('@/features/todo/api', () => ({
  listAllPendingItems: pendingItemsMock,
}));

vi.mock('@/features/pomodoro/api', () => ({
  createPomodoroRecord: vi.fn(async () => ({ id: 'rec_1' })),
  getPomodoroTodayStats: vi.fn(async () => ({
    completedPomodoros: 0,
    totalFocusSeconds: 0,
    completedFocusSeconds: 0,
    streakDays: 0,
  })),
}));

vi.mock('@/features/pomodoro/components/PomodoroStatsPopover', () => ({
  PomodoroStatsContent: () => null,
}));

vi.mock('../PomodoroWindowSettings', () => ({
  PomodoroWindowSettings: () => null,
}));

vi.mock('../flashcardsDueSource', () => ({
  getFlashcardsDueCount: () => 0,
  subscribeFlashcardsDueCount: () => () => {},
}));

import { createPomodoroRecord } from '@/features/pomodoro/api';
import { DEFAULT_POMODORO_SETTINGS } from '@/features/pomodoro/types';
import { usePomodoroStore } from '@/features/pomodoro/stores/usePomodoroStore';
import PomodoroAppWindow from '../PomodoroAppWindow';

beforeAll(() => {
  if (typeof globalThis.ResizeObserver !== 'function') {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

describe('PomodoroAppWindow todo binding & <60s preview guard (S4-10)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usePomodoroStore.setState({
      mode: 'idle',
      status: 'paused',
      timeLeft: DEFAULT_POMODORO_SETTINGS.workDuration,
      phaseEndsAt: null,
      phaseStartedAt: null,
      currentTaskId: null,
      currentTaskTitle: null,
      sessionStartTime: null,
      sessionCountUp: null,
      phaseExtraSeconds: 0,
      settings: { ...DEFAULT_POMODORO_SETTINGS, countUp: false, strictMode: false },
      completedPomodorosToday: 0,
      lastActiveDate: null,
      isImmersive: false,
    });
  });

  it('keeps a single phase label in the title, badge and timer across pause and resume', () => {
    const onTitleChange = vi.fn();
    usePomodoroStore.setState({
      mode: 'work', status: 'running', timeLeft: 1475, currentTaskTitle: '线代复习',
    });
    const { container } = render(
      <PomodoroAppWindow windowId="w-pomo" instanceKey={null} launchPayload={null}
        isActive isVisible onTitleChange={onTitleChange} requestClose={vi.fn()} />,
    );
    const checkState = (key: string) => {
      expect(container.querySelectorAll('.wb-sys-pomo-chip')).toHaveLength(1);
      expect(container.querySelector('.wb-sys-pomo-chip')).toHaveTextContent(key);
      expect(screen.getByRole('timer')).toHaveAccessibleName(`${key} 24:35`);
      expect(onTitleChange).toHaveBeenLastCalledWith(`${key} · 线代复习`);
    };
    checkState('pomodoro.modes.focusing');
    act(() => usePomodoroStore.getState().pause());
    checkState('pomodoro.modes.focusPaused');
    fireEvent.click(screen.getByTestId('pomodoro-stop-btn'));
    fireEvent.click(screen.getByRole('button', { name: 'common:actions.cancel' }));
    expect(screen.queryByTestId('pomodoro-stop-confirm-btn')).toBeNull();
    expect(usePomodoroStore.getState().status).toBe('paused');
    checkState('pomodoro.modes.focusPaused');
    act(() => usePomodoroStore.getState().resume());
    checkState('pomodoro.modes.focusing');
    act(() => usePomodoroStore.setState({ mode: 'short_break', status: 'paused' }));
    checkState('pomodoro.modes.breakPaused');
  });

  it('keeps six slots without padding the visible minutes or changing the spoken time', () => {
    usePomodoroStore.setState({ mode: 'work', status: 'paused', sessionDuration: 6000, timeLeft: 6000 });
    const { container } = render(<PomodoroAppWindow windowId="w-pomo" instanceKey={null} launchPayload={null}
      isActive isVisible onTitleChange={vi.fn()} requestClose={vi.fn()} />);
    const digits = container.querySelector('.wb-sys-pomo-time')!;
    expect(digits).toHaveStyle({ minInlineSize: '6ch' });
    expect(digits).toHaveTextContent(/^100:00$/);
    act(() => usePomodoroStore.setState({ timeLeft: 5999 }));
    expect(digits).toHaveStyle({ minInlineSize: '6ch' });
    expect(digits).toHaveTextContent(/^99:59$/);
    expect(screen.getByRole('timer')).toHaveAccessibleName(/ 99:59$/);
  });

  it('offers an explicit interrupt-to-rest decision and discards stale confirmations', () => {
    usePomodoroStore.setState({ mode: 'work', status: 'paused', sessionDuration: 1500, timeLeft: 1410 });
    render(<PomodoroAppWindow windowId="w-pomo" instanceKey={null} launchPayload={null}
      isActive isVisible onTitleChange={vi.fn()} requestClose={vi.fn()} />);
    const request = () => fireEvent.click(screen.getByLabelText('跳过到休息'));
    request();
    expect(usePomodoroStore.getState().mode).toBe('work');
    expect(screen.queryByTestId('pomodoro-stop-btn')).toBeNull();
    fireEvent.keyDown(screen.getByRole('button', {name: 'common:actions.cancel'}), { key: 'Escape' });
    request();
    act(() => usePomodoroStore.setState({ currentTaskId: 'changed' }));
    expect(screen.queryByTestId('pomodoro-stop-confirm-btn')).toBeNull();
    request();
    fireEvent.click(screen.getByTestId('pomodoro-stop-confirm-btn'));
    expect(usePomodoroStore.getState()).toMatchObject({ mode: 'short_break', completedPomodorosToday: 0 });
  });

  it('blocks the second click in a pointer sequence, then lets a fresh keyboard confirmation through', () => {
    usePomodoroStore.setState({ mode: 'work', status: 'paused', sessionDuration: 1500, timeLeft: 1465 });
    render(<PomodoroAppWindow windowId="w-pomo" instanceKey={null} launchPayload={null}
      isActive isVisible onTitleChange={vi.fn()} requestClose={vi.fn()} />);
    const preview = () => screen.getByRole('button', { name: '结束预览（不足 1 分钟不计番茄）' });
    fireEvent.click(preview(), { detail: 1 });
    const confirm = screen.getByTestId('pomodoro-stop-confirm-btn');
    fireEvent.click(confirm, { detail: 2 });
    expect(usePomodoroStore.getState().mode).toBe('work');
    const cancel = screen.getByRole('button', { name: 'common:actions.cancel' });
    expect(cancel).toHaveFocus();
    fireEvent.keyDown(cancel, { key: 'Escape' });
    expect(preview()).toHaveFocus();
    fireEvent.click(preview());
    fireEvent.click(screen.getByTestId('pomodoro-stop-confirm-btn'), { detail: 0 });
    expect(usePomodoroStore.getState()).toMatchObject({ mode: 'idle', completedPomodorosToday: 0 });
  });

  it.each(['pointer', 'Space', 'repeated Space'])('never upgrades a held preview to a finish on %s release', input => {
    usePomodoroStore.setState({ mode: 'work', status: 'paused', sessionDuration: 1500, timeLeft: 1441,
      sessionStartTime: new Date(Date.now() - 60000).toISOString() });
    render(<PomodoroAppWindow windowId="w-pomo" instanceKey={null} launchPayload={null}
      isActive isVisible onTitleChange={vi.fn()} requestClose={vi.fn()} />);
    const button = screen.getByRole('button', { name: '结束预览（不足 1 分钟不计番茄）' });
    button.focus();
    if (input === 'pointer') fireEvent.pointerDown(button);
    else fireEvent.keyDown(button, { key: ' ' });
    act(() => usePomodoroStore.setState({ timeLeft: 1440 }));
    if (input === 'repeated Space') fireEvent.keyDown(button, { key: ' ', repeat: true });
    if (input === 'pointer') fireEvent.pointerUp(button);
    else fireEvent.keyUp(button, { key: ' ' });
    fireEvent.click(button);
    expect(button).toHaveFocus();
    expect(button).toHaveAccessibleName('提前完成并记录');
    expect(usePomodoroStore.getState()).toMatchObject({ mode: 'work', completedPomodorosToday: 0 });
    fireEvent.pointerDown(button);
    fireEvent.pointerUp(button);
    fireEvent.click(button);
    expect(usePomodoroStore.getState()).toMatchObject({ mode: 'short_break', completedPomodorosToday: 1 });
  });

  it('reserves the same extension buttons throughout the countdown, disabling them when unavailable', () => {
    usePomodoroStore.setState({ mode: 'work', status: 'paused', sessionDuration: 1500, timeLeft: 121 });
    const { container } = render(<PomodoroAppWindow windowId="w-pomo" instanceKey={null} launchPayload={null}
      isActive isVisible onTitleChange={vi.fn()} requestClose={vi.fn()} />);
    const extensions = container.querySelectorAll('.wb-sys-pomo-extensions button');
    expect(extensions).toHaveLength(2);
    expect(extensions[0]).toBeDisabled();
    expect(extensions[0].parentElement).toHaveAttribute('aria-hidden', 'true');
    act(() => usePomodoroStore.setState({ timeLeft: 120 }));
    expect(extensions[0]).toBeEnabled();
    expect(extensions[0].parentElement).toHaveAttribute('aria-hidden', 'false');
    fireEvent.click(extensions[0]);
    expect(usePomodoroStore.getState().timeLeft).toBe(180);
    expect(extensions[0]).toBeDisabled();
    expect(extensions[1]).toBeDisabled();
  });

  it('offers cancel, whole-session transfer, or an interrupted record before switching tasks', async () => {
    usePomodoroStore.getState().start('old', 'Task A');
    usePomodoroStore.setState({ timeLeft: 300, phaseEndsAt: Date.now() + 300000 });
    render(<PomodoroAppWindow windowId="w-pomo" instanceKey={null} launchPayload={null} isActive isVisible
      onTitleChange={vi.fn()} requestClose={vi.fn()} />);
    const select = await screen.findByLabelText('绑定待办任务');
    const choose = () => fireEvent.change(select, { target: { value: 'todo_bound_1' } });
    await screen.findByText('完成考研数学错题整理');
    choose();
    fireEvent.click(await screen.findByText('actions.cancel'));
    expect(usePomodoroStore.getState()).toMatchObject({ currentTaskId: 'old', timeLeft: 300 });
    choose();
    fireEvent.click(await screen.findByText('pomodoro.taskSwitch.transfer'));
    expect(usePomodoroStore.getState()).toMatchObject({ currentTaskId: 'todo_bound_1', timeLeft: 300 });
    expect(createPomodoroRecord).not.toHaveBeenCalled();
    act(() => usePomodoroStore.getState().bindTask('old', 'Task A'));
    choose();
    fireEvent.click(await screen.findByText('pomodoro.taskSwitch.restart'));
    expect(createPomodoroRecord).toHaveBeenCalledWith(expect.objectContaining({
      todoItemId: 'old', actualDuration: 1200, status: 'interrupted',
    }));
    expect(usePomodoroStore.getState()).toMatchObject({ currentTaskId: 'todo_bound_1', timeLeft: 1500 });
  });

  it('preserves selected todo binding when clicking Start Focus', async () => {
    render(
      <PomodoroAppWindow
        windowId="w-pomo"
        instanceKey={null}
        launchPayload={null}
        isActive
        isVisible
        onTitleChange={vi.fn()}
        requestClose={vi.fn()}
      />,
    );

    const select = (await screen.findByLabelText('绑定待办任务')) as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBeGreaterThan(1));

    fireEvent.change(select, { target: { value: 'todo_bound_1' } });
    expect(select.value).toBe('todo_bound_1');
    expect(usePomodoroStore.getState().currentTaskId).toBe('todo_bound_1');

    // Click primary Start button -> bound todo must NOT be cleared to null
    const startBtn = screen.getByRole('button', { name: 'pomodoro.controls.startFocus' });
    fireEvent.click(startBtn);

    expect(usePomodoroStore.getState().mode).toBe('work');
    expect(usePomodoroStore.getState().status).toBe('running');
    expect(usePomodoroStore.getState().currentTaskId).toBe('todo_bound_1');
    expect(usePomodoroStore.getState().currentTaskTitle).toBe('完成考研数学错题整理');
    expect(select.value).toBe('todo_bound_1');
  });

  it('marks <60s work sessions as short preview and suppresses full pomodoro completion', async () => {
    const origFinish = usePomodoroStore.getState().finishWorkEarly;
    const origStop = usePomodoroStore.getState().stop;
    const finishSpy = vi.fn();
    const stopSpy = vi.fn();
    usePomodoroStore.setState({
      mode: 'work',
      status: 'running',
      timeLeft: DEFAULT_POMODORO_SETTINGS.workDuration - 5,
      phaseEndsAt: Date.now() + (DEFAULT_POMODORO_SETTINGS.workDuration - 5) * 1000,
      currentTaskId: 'todo_bound_1',
      currentTaskTitle: '完成考研数学错题整理',
      finishWorkEarly: finishSpy,
      stop: stopSpy,
    });

    try {
      render(
        <PomodoroAppWindow
          windowId="w-pomo"
          instanceKey={null}
          launchPayload={null}
          isActive
          isVisible
          onTitleChange={vi.fn()}
          requestClose={vi.fn()}
        />,
      );

      const previewBtn = await screen.findByRole('button', {
        name: '结束预览（不足 1 分钟不计番茄）',
      });
      expect(previewBtn).toHaveAttribute('data-short-preview', 'true');
      expect(previewBtn).toHaveTextContent(/^结束预览$/);
      expect(screen.getByText('不足 1 分钟不计入番茄数')).toBeInTheDocument();

      act(() => {
        fireEvent.click(previewBtn);
      });
      expect(finishSpy).not.toHaveBeenCalled();
      expect(stopSpy).toHaveBeenCalledWith(true);
    } finally {
      usePomodoroStore.setState({ finishWorkEarly: origFinish, stop: origStop });
    }
  });

  it('S4-10: keeps active session timeLeft intact when duration setting changes, stops immediately <=10s, and keeps bound todoId across round completion', async () => {
    const { PomodoroWindowSettings } = await vi.importActual<typeof import('../PomodoroWindowSettings')>(
      '../PomodoroWindowSettings',
    );
    usePomodoroStore.setState({
      mode: 'idle',
      status: 'paused',
      timeLeft: 1500,
      phaseEndsAt: null,
      phaseStartedAt: null,
      currentTaskId: null,
      currentTaskTitle: null,
      sessionDuration: null,
      sessionCountUp: null,
      phaseExtraSeconds: 0,
      settings: DEFAULT_POMODORO_SETTINGS,
    });

    // 1) 绑定任务后启动，25 分钟（1500s）运行中改设为 2 分钟（120s），当前倒计时不被裁切
    usePomodoroStore.getState().start('todo-bound-7', '背单词');
    usePomodoroStore.setState({
      timeLeft: 1495,
      phaseEndsAt: Date.now() + 1495 * 1000,
    });
    usePomodoroStore.getState().updateSettings({ workDuration: 120 });

    const afterUpdate = usePomodoroStore.getState();
    expect(afterUpdate.sessionDuration).toBe(1500);
    expect(afterUpdate.timeLeft).toBe(1495);
    expect(afterUpdate.settings.workDuration).toBe(120);

    const settingsView = render(<PomodoroWindowSettings />);
    expect(settingsView.getByTestId('pomodoro-settings-next-round-hint')).toBeInTheDocument();
    settingsView.unmount();

    // 2) 完成本轮并跳过休息回到 idle，再无参 start() 开启下一轮 → todoId 持续绑定，且新一轮应用 2 分钟
    usePomodoroStore.getState().completeCurrentSession();
    expect(usePomodoroStore.getState().currentTaskId).toBe('todo-bound-7');
    usePomodoroStore.getState().skipBreak();
    expect(usePomodoroStore.getState().currentTaskId).toBe('todo-bound-7');
    usePomodoroStore.getState().start();
    expect(usePomodoroStore.getState().currentTaskId).toBe('todo-bound-7');
    expect(usePomodoroStore.getState().sessionDuration).toBe(120);
    expect(usePomodoroStore.getState().timeLeft).toBe(120);

    // 3) <=10s 内点击「停止」直接停止而非假响应
    usePomodoroStore.setState({
      mode: 'work',
      status: 'running',
      timeLeft: 115,
      sessionDuration: 120,
    });
    render(
      <PomodoroAppWindow
        windowId="w-pomo-stop"
        instanceKey={null}
        launchPayload={null}
        isActive
        isVisible
        onTitleChange={vi.fn()}
        requestClose={vi.fn()}
      />,
    );
    const stopBtn = await screen.findByRole('button', { name: 'pomodoro.controls.stop' });
    fireEvent.click(stopBtn);
    expect(usePomodoroStore.getState().mode).toBe('idle');
  });

  it('guards PomodoroWindowSettings number input against single-key Enter IME composition (keyCode 229)', async () => {
    const { PomodoroWindowSettings } = await vi.importActual<typeof import('../PomodoroWindowSettings')>(
      '../PomodoroWindowSettings',
    );
    usePomodoroStore.setState({
      mode: 'idle',
      settings: { ...DEFAULT_POMODORO_SETTINGS, workDuration: 1500 },
    });

    const settingsView = render(<PomodoroWindowSettings />);
    const inputs = settingsView.getAllByRole('spinbutton') as HTMLInputElement[];
    const workInput = inputs[0];

    fireEvent.focus(workInput);
    fireEvent.change(workInput, { target: { value: '35.4' } });
    expect(usePomodoroStore.getState().settings.workDuration).toBe(1500);

    // IME composing Enter (keyCode 229) must NOT commit rounded draft
    fireEvent.keyDown(workInput, { key: 'Enter', isComposing: true, keyCode: 229 });
    expect(usePomodoroStore.getState().settings.workDuration).toBe(1500);

    // Non-composing Enter commits rounded draft (35 min = 2100s)
    fireEvent.keyDown(workInput, { key: 'Enter', isComposing: false, keyCode: 13 });
    expect(usePomodoroStore.getState().settings.workDuration).toBe(2100);
    settingsView.unmount();
  });
});
