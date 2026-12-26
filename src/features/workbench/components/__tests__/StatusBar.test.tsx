/**
 * StatusBar SB2/SB3：信号项、学习中心 flyout、Esc、due payload、焦点陷阱、
 * 聚焦应用 / 窗口菜单、时钟与今日日程 flyout、菜单栏 autohide
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';

import { addTypedEventListener } from '@/events';
import { workbenchBus } from '../../core/workbenchBus';
import { useWorkbenchOverlay } from '../../core/shortcuts';
import { useWindowStore, resetWindowStoreForTests } from '../../core/windowStore';
import { CommandPaletteProvider, useCommandPalette } from '@/command-palette';
import { usePomodoroStore } from '@/features/pomodoro/stores/usePomodoroStore';
import {
  getFlashcardsDueCount,
  refreshFlashcardsDueCount,
  stopFlashcardsDueWatcher,
} from '../../apps/system/flashcardsDueSource';
import {
  getActiveAnkiTaskCount,
  refreshAnkiTaskCount,
  stopAnkiTaskWatcher,
} from '../../apps/system/ankiTaskSource';
import { resetTodoAgendaSourceForTests } from '../../apps/system/todoAgendaSource';
import { StatusBar } from '../StatusBar';
import { formatStatusBarTime } from '../StatusBarItems';
import { formatMenuBarClock } from '../StatusBarClock';
import {
  MENUBAR_AUTOHIDE_SETTING_KEY,
  resetMenuBarAutohideForTests,
  useMenuBarAutohideStore,
} from '../menuBarAutohideStore';
import { closeAppsPanel, isAppsPanelOpen } from '../appsPanelStore';
import {
  GLASS_CLARITY_STORAGE_KEY,
  resetLiquidGlassAppearanceForTests,
} from '../../core/liquidGlassAppearanceStore';

const { invokeMock, startDraggingMock, toggleMaximizeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>(async () => []),
  startDraggingMock: vi.fn(async () => undefined),
  toggleMaximizeMock: vi.fn(async () => undefined),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
// workbenchMode 的读写已收口到 settingsApi（jsdom 下非 Tauri 运行时会落
// localStorage 而非 invoke）——把 get/saveSetting 路由回 invokeMock，
// 让「退出学习桌面」的 save_setting 调用断言继续生效。
vi.mock('@/utils/settingsApi', () => ({
  getSetting: (key: string) => invokeMock('get_setting', { key }),
  saveSetting: (key: string, value: string) => invokeMock('save_setting', { key, value }),
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => undefined),
}));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    startDragging: startDraggingMock,
    toggleMaximize: toggleMaximizeMock,
  }),
}));

const { todaySnapshot, openTodayReviewTargetMock } = vi.hoisted(() => ({
  todaySnapshot: { cards: 0, mistakes: 0, notes: 0, dueNotes: [] as unknown[] },
  openTodayReviewTargetMock: vi.fn(),
}));
vi.mock('@/features/learning-today/todayLearningStore', () => ({
  getTodayLearningSnapshot: () => todaySnapshot,
  subscribeTodayLearning: () => () => {},
}));
vi.mock('@/features/learning-today/openTodayReview', () => ({
  openTodayReviewTarget: openTodayReviewTargetMock,
}));

const FLASHCARDS_DUE_PAYLOAD = { screen: 'session', mode: 'due' } as const;
const FLASHCARDS_DUE_ACTIVATE = {
  typeId: 'flashcards',
  instanceKey: '',
  action: 'startReview',
  payload: FLASHCARDS_DUE_PAYLOAD,
  fallbackLaunch: {
    typeId: 'flashcards',
    reason: 'api',
    payload: FLASHCARDS_DUE_PAYLOAD,
  },
} as const;

let launchSpy: ReturnType<typeof vi.spyOn>;
let activateSpy: ReturnType<typeof vi.spyOn>;

const CommandPaletteStateProbe: React.FC = () => {
  const { isOpen } = useCommandPalette();
  return <output data-testid="command-palette-state">{String(isOpen)}</output>;
};

beforeEach(async () => {
  launchSpy = vi.spyOn(workbenchBus, 'launch').mockReturnValue(null);
  activateSpy = vi.spyOn(workbenchBus, 'activate').mockResolvedValue(true);
  stopFlashcardsDueWatcher();
  stopAnkiTaskWatcher();
  invokeMock.mockReset();
  invokeMock.mockResolvedValue({ due: 0 });
  startDraggingMock.mockReset();
  toggleMaximizeMock.mockReset();
  await refreshFlashcardsDueCount();
  await refreshAnkiTaskCount();
  usePomodoroStore.setState({
    mode: 'idle',
    status: 'paused',
    timeLeft: 1500,
  });
  useWorkbenchOverlay.setState({ exposeOpen: false });
  resetWindowStoreForTests();
  resetMenuBarAutohideForTests();
  resetLiquidGlassAppearanceForTests();
});

afterEach(() => {
  vi.useRealTimers();
  launchSpy.mockRestore();
  activateSpy.mockRestore();
  stopFlashcardsDueWatcher();
  stopAnkiTaskWatcher();
  resetTodoAgendaSourceForTests();
  usePomodoroStore.setState({
    mode: 'idle',
    status: 'paused',
    timeLeft: 1500,
  });
  useWorkbenchOverlay.setState({ exposeOpen: false });
  resetWindowStoreForTests();
  resetMenuBarAutohideForTests();
  resetLiquidGlassAppearanceForTests();
  localStorage.removeItem('dstu-theme-mode');
  document.documentElement.classList.remove('dark');
});

describe('formatStatusBarTime', () => {
  it('格式化为 m:ss', () => {
    expect(formatStatusBarTime(754)).toBe('12:34');
    expect(formatStatusBarTime(5)).toBe('0:05');
    expect(formatStatusBarTime(0)).toBe('0:00');
  });
});

describe('StatusBar 今日节律 · 错题 / 笔记两条复习线', () => {
  afterEach(() => {
    Object.assign(todaySnapshot, { mistakes: 0, notes: 0 });
    openTodayReviewTargetMock.mockReset();
  });

  it('只在有到期时列出，点击进入对应复习并收起 flyout', () => {
    Object.assign(todaySnapshot, { mistakes: 3, notes: 0 });
    render(<StatusBar />);
    fireEvent.click(screen.getByTestId('wb-menubar-center'));
    const row = screen.getByTestId('wb-menubar-module-mistakes');
    expect(row.textContent).toContain('3 道待复习');
    expect(screen.queryByTestId('wb-menubar-module-notes')).toBeNull();
    fireEvent.click(row);
    expect(openTodayReviewTargetMock).toHaveBeenCalledWith('mistakes');
  });
});

describe('StatusBar 信号项可见性', () => {
  it('无信号时不渲染番茄 / 闪卡 / 制卡项，仍显示应用和全局入口', () => {
    render(<StatusBar />);
    expect(screen.getByTestId('wb-menubar-brand')).toBeTruthy();
    // 无焦点窗口 → 聚焦应用菜单显示默认名（品牌钮只留 logo）
    expect(screen.getByText('学习桌面')).toBeTruthy();
    expect(screen.getByTestId('wb-menubar-command')).toBeTruthy();
    expect(screen.queryByTestId('wb-menubar-settings')).toBeNull();
    expect(screen.queryByTestId('wb-menubar-pomodoro')).toBeNull();
    expect(screen.queryByTestId('wb-menubar-flashcards')).toBeNull();
    expect(screen.queryByTestId('wb-menubar-anki-tasks')).toBeNull();
    expect(screen.getByTestId('wb-menubar-automations')).toBeTruthy();
    expect(screen.getByTestId('wb-menubar-center')).toBeTruthy();
    expect(screen.getByTestId('wb-menubar-appmenu')).toBeTruthy();
    expect(screen.getByTestId('wb-menubar-windowmenu')).toBeTruthy();
    expect(screen.getByTestId('wb-menubar-clock')).toBeTruthy();
  });

  it('定时任务入口常驻并打开待办自动化视图', () => {
    render(<StatusBar />);
    fireEvent.click(screen.getByTestId('wb-menubar-automations'));
    expect(activateSpy).toHaveBeenCalledWith({
      typeId: 'todo',
      instanceKey: '',
      action: 'showAutomations',
      fallbackLaunch: {
        typeId: 'todo',
        reason: 'api',
        payload: { todoView: 'automations' },
      },
    });
  });

  it('同时有运行和失败时优先显示运行数量与运行状态', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'chat_v2_automation_summary') {
        return {
          enabledCount: 4,
          runningCount: 2,
          failedCount: 1,
          backgroundEnabled: true,
        };
      }
      return [];
    });
    render(<StatusBar />);
    const entry = await screen.findByTestId('wb-menubar-automations');
    await waitFor(() => expect(entry).toHaveTextContent('2'));
    expect(entry).toHaveAttribute('data-status', 'running');
    // running>0 → 图标脉冲；failed>0 → 红点角标
    expect(entry.querySelector('.wb-menubar-automation-iconwrap')).toHaveAttribute('data-pulse', 'true');
    expect(screen.getByTestId('wb-menubar-automations-failed-dot')).toBeTruthy();
  });

  it('命令入口打开统一搜索面板（应用 + 命令），不再弹独立命令面板', () => {
    render(
      <CommandPaletteProvider
        currentView="chat-v2"
        navigate={() => undefined}
        toggleTheme={() => undefined}
        isDarkMode={false}
        switchLanguage={() => undefined}
      >
        <StatusBar />
        <CommandPaletteStateProbe />
      </CommandPaletteProvider>,
    );

    expect(screen.getByTestId('command-palette-state')).toHaveTextContent('false');
    expect(isAppsPanelOpen()).toBe(false);
    fireEvent.click(screen.getByTestId('wb-menubar-command'));
    // 独立命令面板不打开；全部应用面板（统一搜索）打开
    expect(screen.getByTestId('command-palette-state')).toHaveTextContent('false');
    expect(isAppsPanelOpen()).toBe(true);
    closeAppsPanel();
  });

  it('品牌菜单：全部应用 / 系统设置 / 退出学习桌面', async () => {
    // 与 App 的 useWorkbenchMode 启动路径一致：设置模块提供真实写通道。
    // 菜单迁移到 settings/api 后不再自行导入它；只挂 StatusBar 会让退出调用一直等服务。
    await import('@/features/settings/components/workbenchMode');
    workbenchBus.setEnabled(true);
    render(<StatusBar />);

    // 打开品牌菜单（macOS 苹果菜单语义）
    fireEvent.click(screen.getByTestId('wb-menubar-brand'));
    const appsItem = await screen.findByTestId('wb-menubar-brand-apps');
    expect(screen.getByTestId('wb-menubar-brand-settings')).toBeInTheDocument();
    expect(screen.getByTestId('wb-menubar-brand-exit')).toBeInTheDocument();

    // 全部应用 → 打开统一搜索面板
    fireEvent.click(appsItem);
    expect(isAppsPanelOpen()).toBe(true);
    closeAppsPanel();

    // 系统设置 → launch settings 应用窗口
    fireEvent.click(screen.getByTestId('wb-menubar-brand'));
    fireEvent.click(await screen.findByTestId('wb-menubar-brand-settings'));
    expect(launchSpy).toHaveBeenCalledWith({ typeId: 'settings', reason: 'api' });

    // 退出学习桌面 → persist false + browser_close 联动 + bus 关闭
    fireEvent.click(screen.getByTestId('wb-menubar-brand'));
    fireEvent.click(await screen.findByTestId('wb-menubar-brand-exit'));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('save_setting', {
        key: 'desktop.workbenchMode',
        value: 'false',
      }),
    );
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('browser_close', {}));
    expect(workbenchBus.isEnabled()).toBe(false);
  });

  it('番茄 mode≠idle 时显示 m:ss，点击 launch pomodoro', () => {
    usePomodoroStore.setState({
      mode: 'work',
      status: 'running',
      timeLeft: 754, // 12:34
    });
    render(<StatusBar />);
    const btn = screen.getByTestId('wb-menubar-pomodoro');
    expect(btn.textContent).toContain('12:34');
    expect(btn.getAttribute('aria-label')).toMatch(/12:34/);
    expect(btn.getAttribute('aria-label')).toContain('专注剩余');
    fireEvent.click(btn);
    expect(launchSpy).toHaveBeenCalledWith({ typeId: 'pomodoro', reason: 'api' });
  });

  it('番茄休息阶段状态项文案为「休息剩余」而非「专注剩余」', () => {
    usePomodoroStore.setState({
      mode: 'short_break',
      status: 'running',
      timeLeft: 240, // 4:00
    });
    render(<StatusBar />);
    const btn = screen.getByTestId('wb-menubar-pomodoro');
    expect(btn.getAttribute('aria-label')).toContain('休息剩余');
    expect(btn.getAttribute('aria-label')).toMatch(/4:00/);
    expect(btn.getAttribute('data-status')).toBe('break');
  });

  it('番茄暂停态文案为「已暂停」（data-status=paused 供 CSS 压暗）', () => {
    usePomodoroStore.setState({
      mode: 'work',
      status: 'paused',
      timeLeft: 600, // 10:00
    });
    render(<StatusBar />);
    const btn = screen.getByTestId('wb-menubar-pomodoro');
    expect(btn.getAttribute('aria-label')).toContain('已暂停');
    expect(btn.getAttribute('aria-label')).toMatch(/10:00/);
    expect(btn.getAttribute('data-status')).toBe('paused');
  });

  it('due>0 显示闪卡数字，点击 activate flashcards due session', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'fsrs_get_stats') return { due: 3 };
      return { due: 0 };
    });
    await act(async () => {
      await refreshFlashcardsDueCount();
    });
    expect(getFlashcardsDueCount()).toBe(3);

    render(<StatusBar />);
    const btn = await screen.findByTestId('wb-menubar-flashcards');
    expect(btn.textContent).toContain('3');
    expect(btn.getAttribute('aria-label')).toMatch(/3/);
    fireEvent.click(btn);
    expect(activateSpy).toHaveBeenCalledWith(FLASHCARDS_DUE_ACTIVATE);
  });

  it('制卡任务>0 显示数字，点击 launch taskDashboard', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'list_document_sessions') {
        return [{ activeTasks: 2 }, { activeTasks: 1 }];
      }
      return [];
    });
    await act(async () => {
      await refreshAnkiTaskCount();
    });
    expect(getActiveAnkiTaskCount()).toBe(3);

    render(<StatusBar />);
    const btn = await screen.findByTestId('wb-menubar-anki-tasks');
    expect(btn.textContent).toContain('3');
    expect(btn.getAttribute('aria-label')).toMatch(/3/);
    fireEvent.click(btn);
    expect(launchSpy).toHaveBeenCalledWith({ typeId: 'taskDashboard', reason: 'api' });
  });
});

describe('StatusBar 订阅复用', () => {
  it('挂载后通过既有 subscribe 收到计数更新（无独立轮询）', async () => {
    render(<StatusBar />);
    expect(screen.queryByTestId('wb-menubar-flashcards')).toBeNull();

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'fsrs_get_stats') return { due: 2 };
      return { due: 0 };
    });
    await act(async () => {
      await refreshFlashcardsDueCount();
    });

    const btn = await screen.findByTestId('wb-menubar-flashcards');
    expect(btn.textContent).toContain('2');
  });
});

describe('StatusBar 学习中心 SB3', () => {
  it('点击图标入口开合 flyout；点遮罩关闭', async () => {
    render(<StatusBar />);
    const centerBtn = screen.getByTestId('wb-menubar-center');
    expect(screen.queryByTestId('wb-menubar-flyout')).toBeNull();

    fireEvent.click(centerBtn);
    expect(screen.getByTestId('wb-menubar-flyout')).toBeTruthy();
    expect(centerBtn.getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(screen.getByTestId('wb-menubar-flyout-backdrop'));
    expect(centerBtn.getAttribute('aria-expanded')).toBe('false');
    // 离场动画播完才卸载
    await waitFor(() => {
      expect(screen.queryByTestId('wb-menubar-flyout')).toBeNull();
    });
  });

  it('Esc 关闭 flyout', async () => {
    render(<StatusBar />);
    fireEvent.click(screen.getByTestId('wb-menubar-center'));
    expect(screen.getByTestId('wb-menubar-flyout')).toBeTruthy();

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await waitFor(() => {
      expect(screen.queryByTestId('wb-menubar-flyout')).toBeNull();
    });
  });

  it('今日复习瓷砖带 due session payload', async () => {
    render(<StatusBar />);
    fireEvent.click(screen.getByTestId('wb-menubar-center'));
    fireEvent.click(screen.getByTestId('wb-menubar-module-flashcards'));
    expect(activateSpy).toHaveBeenCalledWith(FLASHCARDS_DUE_ACTIVATE);
    await waitFor(() => {
      expect(screen.queryByTestId('wb-menubar-flyout')).toBeNull();
    });
  });

  it('flyout 为今日节律面板，aria-labelledby 挂到标题 h2', () => {
    render(<StatusBar />);
    fireEvent.click(screen.getByTestId('wb-menubar-center'));
    const flyout = screen.getByTestId('wb-menubar-flyout');
    expect(screen.getByTestId('wb-menubar-rhythm')).toBeTruthy();
    expect(flyout.querySelector('.wb-menubar-rhythm')).toBeTruthy();
    expect(screen.getByTestId('wb-menubar-module-flashcards')).toBeTruthy();
    expect(screen.getByTestId('wb-menubar-module-pomodoro')).toBeTruthy();
    expect(screen.getByTestId('wb-menubar-module-automations')).toBeTruthy();
    expect(screen.getByTestId('wb-menubar-module-tasks')).toBeTruthy();
    expect(screen.queryByTestId('wb-menubar-module-desktop')).toBeNull();
    const labelledBy = flyout.getAttribute('aria-labelledby');
    expect(labelledBy).toBeTruthy();
    const title = document.getElementById(labelledBy!);
    expect(title?.tagName).toBe('H2');
    expect(title?.classList.contains('wb-menubar-flyout-title')).toBe(true);
    expect(title?.textContent).toMatch(/今日节律|rhythm/i);
    expect(flyout).toHaveAttribute('role', 'dialog');
    expect(flyout).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByTestId('wb-menubar-module-flashcards')).toHaveAttribute('aria-label');
    expect(screen.getByTestId('wb-menubar-module-tasks')).toHaveAttribute('aria-label');
  });

  it('节律面板展示自动化健康计数并可打开自动化视图', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'chat_v2_automation_summary') {
        return {
          enabledCount: 4,
          runningCount: 1,
          failedCount: 2,
          backgroundEnabled: true,
        };
      }
      return [];
    });
    render(<StatusBar />);
    fireEvent.click(screen.getByTestId('wb-menubar-center'));
    const row = await screen.findByTestId('wb-menubar-module-automations');
    await waitFor(() => {
      expect(row.textContent).toMatch(/1/);
      expect(row.textContent).toMatch(/2/);
      expect(row.textContent).toMatch(/4/);
    });
    fireEvent.click(row);
    expect(activateSpy).toHaveBeenCalledWith({
      typeId: 'todo',
      instanceKey: '',
      action: 'showAutomations',
      fallbackLaunch: {
        typeId: 'todo',
        reason: 'api',
        payload: { todoView: 'automations' },
      },
    });
  });

  it('Tab / Shift+Tab 在 flyout 内循环（焦点陷阱）', async () => {
    render(<StatusBar />);
    fireEvent.click(screen.getByTestId('wb-menubar-center'));

    const flyout = screen.getByTestId('wb-menubar-flyout');
    await waitFor(() => {
      expect(flyout.contains(document.activeElement)).toBe(true);
    });

    const focusables = Array.from(
      flyout.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      ),
    );
    expect(focusables.length).toBeGreaterThan(1);
    const first = focusables[0];
    const last = focusables[focusables.length - 1];

    act(() => {
      last.focus();
    });
    expect(last).toHaveFocus();

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    });
    expect(first).toHaveFocus();

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(last).toHaveFocus();
  });

  it('Expose 打开时关闭学习中心', async () => {
    render(<StatusBar />);
    fireEvent.click(screen.getByTestId('wb-menubar-center'));
    expect(screen.getByTestId('wb-menubar-flyout')).toBeTruthy();

    act(() => {
      useWorkbenchOverlay.getState().openExpose();
    });
    await waitFor(() => {
      expect(screen.queryByTestId('wb-menubar-flyout')).toBeNull();
    });
  });

  it('Windows 下 menubar 标记 chrome inset', () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      configurable: true,
    });

    try {
      render(<StatusBar />);
      const bar = screen.getByTestId('wb-menubar');
      expect(bar.getAttribute('data-chrome-inset')).toBe('windows');
      expect(bar.hasAttribute('data-macos-chrome')).toBe(false);
    } finally {
      Object.defineProperty(navigator, 'userAgent', {
        value: originalUserAgent,
        configurable: true,
      });
    }
  });

  it('macOS 下状态栏与原生交通灯共面，并由空白区接管拖拽和双击缩放', () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
      configurable: true,
    });

    try {
      render(<StatusBar />);
      const bar = screen.getByTestId('wb-menubar');
      expect(bar.getAttribute('data-macos-chrome')).toBe('integrated');
      expect(bar.hasAttribute('data-chrome-inset')).toBe(false);
      expect(bar.hasAttribute('data-tauri-drag-region')).toBe(false);
      const dragRegion = screen.getByTestId('wb-menubar-drag-region');

      fireEvent.mouseDown(dragRegion, { button: 0, detail: 1 });
      expect(startDraggingMock).toHaveBeenCalledTimes(1);

      fireEvent.mouseDown(dragRegion, { button: 0, detail: 2 });
      expect(toggleMaximizeMock).toHaveBeenCalledTimes(1);

      fireEvent.mouseDown(screen.getByTestId('wb-menubar-center'), { button: 0, detail: 1 });
      expect(startDraggingMock).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(navigator, 'userAgent', {
        value: originalUserAgent,
        configurable: true,
      });
    }
  });
});

describe('formatMenuBarClock', () => {
  it('zh：7月19日 周日 20:18；en：Sun Jul 19 20:18', () => {
    const date = new Date(2026, 6, 19, 20, 18);
    expect(formatMenuBarClock(date, 'zh-CN')).toBe('7月19日 周日 20:18');
    expect(formatMenuBarClock(date, 'en-US')).toBe('Sun Jul 19 20:18');
  });
});

describe('StatusBar 时钟与今日日程', () => {
  it('时钟显示当前日期时间，点击开合日程 flyout', async () => {
    // The agenda commands return arrays. The flashcard fixture { due: 0 } is a read error here.
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === 'todo_list_lists' || cmd === 'todo_list_all_pending' ? [] : { due: 0 });
    render(<StatusBar />);
    const clock = screen.getByTestId('wb-menubar-clock');
    // 与 formatMenuBarClock 同源（避免跨分钟边界的偶发不一致，只断言时间样式）
    expect(clock.textContent).toMatch(/\d{1,2}:\d{2}/);
    expect(screen.queryByTestId('wb-menubar-clock-flyout')).toBeNull();

    fireEvent.click(clock);
    expect(screen.getByTestId('wb-menubar-clock-flyout')).toBeTruthy();
    expect(clock.getAttribute('aria-expanded')).toBe('true');
    // 数据源复用 todoAgendaSource：空数据 → 空态
    expect(await screen.findByTestId('wb-menubar-agenda-empty')).toBeTruthy();

    fireEvent.click(screen.getByTestId('wb-menubar-clock-backdrop'));
    expect(clock.getAttribute('aria-expanded')).toBe('false');
    await waitFor(() => {
      expect(screen.queryByTestId('wb-menubar-clock-flyout')).toBeNull();
    });
  });

  it('今日/逾期待办渲染为可点行，点击打开待办今天视图', async () => {
    const todayKey = (() => {
      const d = new Date();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${d.getFullYear()}-${m}-${day}`;
    })();
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'todo_list_lists') {
        return [{ id: 'list1', title: '学习清单' }];
      }
      if (cmd === 'todo_list_all_pending') {
        return [
          {
            id: 'item1',
            todoListId: 'list1',
            title: '复习线性代数',
            status: 'pending',
            priority: 'high',
            dueDate: todayKey,
            dueTime: '09:00',
            sortOrder: 0,
          },
        ];
      }
      return [];
    });
    render(<StatusBar />);
    fireEvent.click(screen.getByTestId('wb-menubar-clock'));
    const row = await screen.findByTestId('wb-menubar-agenda-item-item1');
    expect(row.textContent).toContain('复习线性代数');
    expect(row.textContent).toContain('09:00');

    const detailedSpy = vi
      .spyOn(workbenchBus, 'activateDetailed')
      .mockResolvedValue({ delivered: true, result: { handled: true } });
    fireEvent.click(row);
    expect(detailedSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        typeId: 'todo',
        action: 'showView',
        payload: { view: 'today' },
      }),
    );
    detailedSpy.mockRestore();
    await waitFor(() => {
      expect(screen.queryByTestId('wb-menubar-clock-flyout')).toBeNull();
    });
  });
});

describe('StatusBar 聚焦应用菜单', () => {
  it('无焦点窗口：显示默认名，菜单退化为全部应用入口', async () => {
    render(<StatusBar />);
    const appMenuBtn = screen.getByTestId('wb-menubar-appmenu');
    expect(appMenuBtn.textContent).toBe('学习桌面');

    fireEvent.click(appMenuBtn);
    const allApps = await screen.findByTestId('wb-menubar-app-all-apps');
    fireEvent.click(allApps);
    expect(isAppsPanelOpen()).toBe(true);
    closeAppsPanel();
  });

  it('有焦点窗口：显示所属应用名，提供新建/关闭窗口/全部关闭', async () => {
    render(<StatusBar />);
    let winA = '';
    let winB = '';
    act(() => {
      winA = useWindowStore.getState().openWindow({ typeId: 'todo' });
      winB = useWindowStore.getState().openWindow({ typeId: 'todo' });
    });
    const appMenuBtn = screen.getByTestId('wb-menubar-appmenu');
    // 未注册 appRegistry 定义时回退 typeId
    expect(appMenuBtn.textContent).toBe('todo');

    // 新建窗口 → workbenchBus.launch
    fireEvent.click(appMenuBtn);
    fireEvent.click(await screen.findByTestId('wb-menubar-app-new-window'));
    expect(launchSpy).toHaveBeenCalledWith({ typeId: 'todo', reason: 'api' });

    // 关闭窗口 → 只关焦点窗（走 requestCloseAnimated：先标 closing，动画收尾后才落库）
    fireEvent.click(appMenuBtn);
    fireEvent.click(await screen.findByTestId('wb-menubar-app-close-window'));
    await waitFor(() => {
      expect(useWindowStore.getState().windows[winB]).toBeUndefined();
    });
    expect(useWindowStore.getState().windows[winA]).toBeTruthy();

    // 全部关闭 → 同应用全关
    fireEvent.click(appMenuBtn);
    fireEvent.click(await screen.findByTestId('wb-menubar-app-close-all'));
    await waitFor(() => {
      expect(Object.keys(useWindowStore.getState().windows)).toHaveLength(0);
    });
    // 焦点窗清空后回落默认名
    await waitFor(() => {
      expect(appMenuBtn.textContent).toBe('学习桌面');
    });
  });
});

describe('StatusBar 窗口菜单', () => {
  it('列出全部窗口（点击聚焦）并提供平铺命令', async () => {
    render(<StatusBar />);
    let winA = '';
    let winB = '';
    act(() => {
      winA = useWindowStore.getState().openWindow({ typeId: 'todo', title: '待办 A' });
      winB = useWindowStore.getState().openWindow({ typeId: 'flashcards', title: '闪卡 B' });
    });

    const windowMenuBtn = screen.getByTestId('wb-menubar-windowmenu');
    fireEvent.click(windowMenuBtn);
    const itemA = await screen.findByTestId(`wb-menubar-window-item-${winA}`);
    expect(itemA.textContent).toContain('待办 A');
    expect(screen.getByTestId(`wb-menubar-window-item-${winB}`).textContent).toContain('闪卡 B');
    // 焦点窗（B）带勾选语义
    expect(screen.getByTestId(`wb-menubar-window-item-${winB}`).getAttribute('aria-checked')).toBe(
      'true',
    );

    // 点击窗口行 → 聚焦
    fireEvent.click(itemA);
    expect(useWindowStore.getState().focusStack.at(-1)).toBe(winA);

    // 平铺命令作用于焦点窗（windowStore 冻结 API）
    fireEvent.click(windowMenuBtn);
    fireEvent.click(await screen.findByTestId('wb-menubar-window-tile-left'));
    expect(useWindowStore.getState().windows[winA].displayMode).toBe('tiled-left');

    fireEvent.click(windowMenuBtn);
    fireEvent.click(await screen.findByTestId('wb-menubar-window-maximize'));
    expect(useWindowStore.getState().windows[winA].displayMode).toBe('maximized');
  });

  it('无窗口时显示空态且平铺命令禁用，但多窗俯瞰入口仍可打开', async () => {
    render(<StatusBar />);
    fireEvent.click(screen.getByTestId('wb-menubar-windowmenu'));
    expect(await screen.findByTestId('wb-menubar-window-empty')).toBeDisabled();
    expect(screen.getByTestId('wb-menubar-window-tile-left')).toBeDisabled();
    expect(screen.getByTestId('wb-menubar-window-tile-right')).toBeDisabled();
    expect(screen.getByTestId('wb-menubar-window-maximize')).toBeDisabled();

    const exposeBtn = screen.getByTestId('wb-menubar-window-expose');
    expect(exposeBtn).toBeEnabled();
    expect(exposeBtn).toHaveTextContent('多窗俯瞰');
    fireEvent.click(exposeBtn);
    expect(useWorkbenchOverlay.getState().exposeOpen).toBe(true);
    act(() => useWorkbenchOverlay.getState().closeExpose());
  });
});

describe('StatusBar autohide', () => {
  /** get_setting 返回 'true'：启动回放不覆盖测试预置的 settingEnabled */
  const mockAutohideSettingOn = () => {
    invokeMock.mockImplementation(async (cmd: string, args?: unknown) => {
      if (
        cmd === 'get_setting' &&
        (args as { key?: string } | undefined)?.key === MENUBAR_AUTOHIDE_SETTING_KEY
      ) {
        return 'true';
      }
      return { due: 0 };
    });
  };

  it('设置开启（workbench:settings-changed 热更新）→ 默认隐藏，热区延迟滑出，离开延迟收回', () => {
    vi.useFakeTimers();
    render(<StatusBar />);
    const bar = screen.getByTestId('wb-menubar');
    expect(bar.hasAttribute('data-autohide')).toBe(false);
    expect(screen.queryByTestId('wb-menubar-hotzone')).toBeNull();

    act(() => {
      window.dispatchEvent(
        new CustomEvent('workbench:settings-changed', {
          detail: { key: MENUBAR_AUTOHIDE_SETTING_KEY, value: true },
        }),
      );
    });
    expect(bar.getAttribute('data-autohide')).toBe('true');
    expect(bar.getAttribute('data-hidden')).toBe('true');

    const hotzone = screen.getByTestId('wb-menubar-hotzone');
    fireEvent.pointerEnter(hotzone);
    // reveal 延迟 180ms：未到时仍隐藏
    expect(bar.getAttribute('data-hidden')).toBe('true');
    act(() => {
      vi.advanceTimersByTime(180);
    });
    expect(bar.hasAttribute('data-hidden')).toBe(false);

    // 指针未进入菜单栏直接离开顶缘 → conceal 150ms 后隐藏
    fireEvent.pointerLeave(hotzone);
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(bar.getAttribute('data-hidden')).toBe('true');
  });

  it('热区短暂划过（未满 reveal 延迟）不弹出', () => {
    vi.useFakeTimers();
    mockAutohideSettingOn();
    act(() => {
      useMenuBarAutohideStore.getState().setSettingEnabled(true);
    });
    render(<StatusBar />);
    const bar = screen.getByTestId('wb-menubar');
    const hotzone = screen.getByTestId('wb-menubar-hotzone');

    fireEvent.pointerEnter(hotzone);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    fireEvent.pointerLeave(hotzone);
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(bar.getAttribute('data-hidden')).toBe('true');
  });

  it('外部强制（forceAutohide）同样生效，可被后续沉浸模式复用', () => {
    render(<StatusBar />);
    const bar = screen.getByTestId('wb-menubar');
    expect(bar.hasAttribute('data-autohide')).toBe(false);
    act(() => {
      useMenuBarAutohideStore.getState().setForceAutohide(true);
    });
    expect(bar.getAttribute('data-autohide')).toBe('true');
    expect(bar.getAttribute('data-hidden')).toBe('true');
    act(() => {
      useMenuBarAutohideStore.getState().setForceAutohide(false);
    });
    expect(bar.hasAttribute('data-autohide')).toBe(false);
    expect(bar.hasAttribute('data-hidden')).toBe(false);
  });

  it('浮层打开期间保持展开（学习中心 flyout 计入 overlaysOpen）', () => {
    mockAutohideSettingOn();
    act(() => {
      useMenuBarAutohideStore.getState().setSettingEnabled(true);
    });
    render(<StatusBar />);
    const bar = screen.getByTestId('wb-menubar');
    expect(bar.getAttribute('data-hidden')).toBe('true');

    fireEvent.click(screen.getByTestId('wb-menubar-center'));
    expect(bar.hasAttribute('data-hidden')).toBe(false);
  });
});

describe('StatusBar 菜单栏点击切换与键盘 ←/→ 循环', () => {
  it('无论菜单是否展开，鼠标悬停其他顶栏触发器都不会自动切换，仅点击切换', () => {
    render(<StatusBar />);
    const brand = screen.getByTestId('wb-menubar-brand');
    const app = screen.getByTestId('wb-menubar-appmenu');
    const win = screen.getByTestId('wb-menubar-windowmenu');
    const center = screen.getByTestId('wb-menubar-center');
    const clock = screen.getByTestId('wb-menubar-clock');

    // 未展开时划过不打开
    fireEvent.pointerEnter(app);
    expect(app).toHaveAttribute('aria-expanded', 'false');

    // 点击展开品牌菜单后，划过其他触发器不会自动切过去
    fireEvent.click(brand);
    expect(brand).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('wb-menubar-menu-backdrop')).toBeInTheDocument();

    fireEvent.pointerEnter(app);
    fireEvent.pointerEnter(win);
    fireEvent.pointerEnter(center);
    fireEvent.pointerEnter(clock);
    expect(brand).toHaveAttribute('aria-expanded', 'true');
    expect(app).toHaveAttribute('aria-expanded', 'false');
    expect(win).toHaveAttribute('aria-expanded', 'false');
    expect(center).toHaveAttribute('aria-expanded', 'false');
    expect(clock).toHaveAttribute('aria-expanded', 'false');

    // 显式点击才切换到目标菜单
    fireEvent.click(app);
    expect(brand).toHaveAttribute('aria-expanded', 'false');
    expect(app).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('wb-menubar-appmenu-panel')).toBeInTheDocument();

    fireEvent.click(win);
    expect(app).toHaveAttribute('aria-expanded', 'false');
    expect(win).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('wb-menubar-windowmenu-panel')).toBeInTheDocument();

    fireEvent.click(center);
    expect(win).toHaveAttribute('aria-expanded', 'false');
    expect(center).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('wb-menubar-flyout')).toBeInTheDocument();

    fireEvent.click(clock);
    expect(center).toHaveAttribute('aria-expanded', 'false');
    expect(clock).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByTestId('wb-menubar-flyout')).toBeNull();
    expect(screen.getByTestId('wb-menubar-clock-flyout')).toBeInTheDocument();
  });

  it('展开后支持键盘 ArrowRight / ArrowLeft 循环切换与 Escape 关闭（不拦截通透度滑块左右键）', () => {
    render(<StatusBar />);
    const brand = screen.getByTestId('wb-menubar-brand');
    const app = screen.getByTestId('wb-menubar-appmenu');
    const win = screen.getByTestId('wb-menubar-windowmenu');
    const center = screen.getByTestId('wb-menubar-center');
    const clock = screen.getByTestId('wb-menubar-clock');

    fireEvent.click(brand);
    expect(brand).toHaveAttribute('aria-expanded', 'true');

    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(app).toHaveAttribute('aria-expanded', 'true');

    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(win).toHaveAttribute('aria-expanded', 'true');

    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(center).toHaveAttribute('aria-expanded', 'true');

    // 焦点在通透度 range 滑块上时，ArrowRight 不切换菜单
    const slider = screen.getByTestId('wb-cc-clarity-slider');
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(center).toHaveAttribute('aria-expanded', 'true');

    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(clock).toHaveAttribute('aria-expanded', 'true');

    // 从时钟继续右移循环回品牌菜单；左移再回时钟
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(brand).toHaveAttribute('aria-expanded', 'true');

    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(clock).toHaveAttribute('aria-expanded', 'true');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(clock).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('StatusBar macOS 27 控制中心 2×2 玻璃网格与通透度滑块', () => {
  it('保存失败时仍向桌面派发一次布尔值自动隐藏设置', async () => {
    const changes: unknown[] = [];
    onTestFinished(addTypedEventListener('workbench:settings-changed', (detail) => {
      changes.push(detail);
    }));
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === 'save_setting') throw new Error('offline');
      return null;
    });
    render(<StatusBar />);
    fireEvent.click(screen.getByTestId('wb-menubar-center'));
    fireEvent.click(screen.getByTestId('wb-cc-tile-dock-autohide'));
    const key = 'desktop.workbenchDockAutohide';
    await waitFor(() => expect(changes).toEqual([{ key, value: true }]));
    expect(invokeMock).toHaveBeenCalledWith('save_setting', { key, value: 'true' });
  });

  it('渲染 2×2 快捷玻璃磁贴：支持自动隐藏程序坞/菜单栏、深浅色外观与壁纸快速切换', async () => {
    render(<StatusBar />);
    fireEvent.click(screen.getByTestId('wb-menubar-center'));

    expect(screen.getByTestId('wb-menubar-cc-grid')).toBeInTheDocument();
    const dockTile = screen.getByTestId('wb-cc-tile-dock-autohide');
    const menubarTile = screen.getByTestId('wb-cc-tile-menubar-autohide');
    const themeTile = screen.getByTestId('wb-cc-tile-theme');
    const wallpaperTile = screen.getByTestId('wb-cc-tile-wallpaper');

    // 1. 自动隐藏程序坞
    expect(dockTile).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(dockTile);
    expect(dockTile).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('save_setting', {
        key: 'desktop.workbenchDockAutohide',
        value: 'true',
      }),
    );

    // 2. 自动隐藏菜单栏
    expect(menubarTile).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(menubarTile);
    expect(menubarTile).toHaveAttribute('aria-pressed', 'true');
    expect(useMenuBarAutohideStore.getState().settingEnabled).toBe(true);
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('save_setting', {
        key: MENUBAR_AUTOHIDE_SETTING_KEY,
        value: 'true',
      }),
    );

    // 3. 深浅色外观切换
    const wasDark = document.documentElement.classList.contains('dark');
    fireEvent.click(themeTile);
    expect(document.documentElement.classList.contains('dark')).toBe(!wasDark);

    // 4. 桌面壁纸快速切换
    fireEvent.click(wallpaperTile);
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith(
        'save_setting',
        expect.objectContaining({
          key: 'desktop.workbenchWallpaper',
        }),
      ),
    );
  });

  it('拖动 Liquid Glass 通透度滑块实时更新百分比、持久化并调节 :root 玻璃 CSS 变量', () => {
    render(<StatusBar />);
    fireEvent.click(screen.getByTestId('wb-menubar-center'));

    const slider = screen.getByTestId('wb-cc-clarity-slider') as HTMLInputElement;
    const readout = screen.getByTestId('wb-cc-clarity-value');
    expect(slider.value).toBe('55');
    expect(readout.textContent).toBe('55%');

    fireEvent.change(slider, { target: { value: '88' } });
    expect(slider.value).toBe('88');
    expect(readout.textContent).toBe('88%');
    expect(localStorage.getItem(GLASS_CLARITY_STORAGE_KEY)).toBe('88');
    expect(document.documentElement.style.getPropertyValue('--wb-glass-clarity')).toBe('88');
    expect(document.documentElement.style.getPropertyValue('--wb-dock-bg')).toContain(
      'hsl(var(--card) /',
    );
    expect(document.documentElement.style.getPropertyValue('--wb-menubar-bg')).toContain(
      'hsl(var(--card) /',
    );
  });
});

describe('StatusBar MenuBar backdrop, Escape in inputs, and window-focus auto-dismiss (SOTA04 P2-1)', () => {
  it('closes an active MenuBar dropdown on Escape even when focus is inside an input', async () => {
    render(
      <>
        <StatusBar />
        <input data-testid="workspace-input" />
      </>,
    );

    const centerBtn = screen.getByTestId('wb-menubar-center');
    fireEvent.click(centerBtn);
    expect(centerBtn).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('wb-menubar-flyout')).toBeInTheDocument();

    const input = screen.getByTestId('workspace-input');
    input.focus();
    expect(document.activeElement).toBe(input);

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(centerBtn).toHaveAttribute('aria-expanded', 'false');
    await waitFor(() => {
      expect(screen.queryByTestId('wb-menubar-flyout')).toBeNull();
    });
  });

  it('auto-closes an active MenuBar dropdown when a window opens or top focus changes', () => {
    render(<StatusBar />);

    const brandBtn = screen.getByTestId('wb-menubar-brand');
    fireEvent.click(brandBtn);
    expect(brandBtn).toHaveAttribute('aria-expanded', 'true');

    let winA = '';
    act(() => {
      winA = useWindowStore.getState().openWindow({ typeId: 'settings', title: 'Settings' });
    });
    expect(brandBtn).toHaveAttribute('aria-expanded', 'false');

    act(() => {
      useWindowStore.getState().openWindow({ typeId: 'todo', title: 'Todo' });
    });

    const windowMenuBtn = screen.getByTestId('wb-menubar-windowmenu');
    fireEvent.click(windowMenuBtn);
    expect(windowMenuBtn).toHaveAttribute('aria-expanded', 'true');

    act(() => {
      useWindowStore.getState().focusWindow(winA);
    });
    expect(windowMenuBtn).toHaveAttribute('aria-expanded', 'false');
  });

  it('renders dismiss backdrop inside the isolated workbench root so Control Center controls stay clickable', () => {
    render(
      <div data-wb-workbench-root style={{ isolation: 'isolate' }}>
        <StatusBar />
      </div>,
    );

    const root = document.querySelector('[data-wb-workbench-root]') as HTMLElement;
    const centerBtn = screen.getByTestId('wb-menubar-center');
    fireEvent.click(centerBtn);

    const backdrop = screen.getByTestId('wb-menubar-flyout-backdrop');
    const flyout = screen.getByTestId('wb-menubar-flyout');
    // backdrop 必须与 .wb-menubar 共处同一隔离根内，绝不能 portal 到 document.body 压过控制中心
    expect(root.contains(backdrop)).toBe(true);
    expect(root.contains(flyout)).toBe(true);

    const dockToggle = screen.getByTestId('wb-cc-tile-dock-autohide');
    fireEvent.pointerDown(dockToggle);
    fireEvent.click(dockToggle);
    expect(centerBtn).toHaveAttribute('aria-expanded', 'true');
    expect(dockToggle).toHaveAttribute('aria-pressed', 'true');
  });

  it('dismisses an active MenuBar dropdown on Dock pointerdown without blocking the Dock click', async () => {
    const onDockClick = vi.fn();
    render(
      <>
        <StatusBar />
        <div className="wb-dock" data-testid="mock-dock">
          <button type="button" data-testid="mock-dock-apps-btn" onClick={onDockClick}>
            All Apps
          </button>
        </div>
      </>,
    );

    const centerBtn = screen.getByTestId('wb-menubar-center');
    fireEvent.click(centerBtn);
    expect(centerBtn).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('wb-menubar-flyout-backdrop')).toBeInTheDocument();

    const dockBtn = screen.getByTestId('mock-dock-apps-btn');
    fireEvent.pointerDown(dockBtn);
    expect(centerBtn).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(dockBtn);
    expect(onDockClick).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(screen.queryByTestId('wb-menubar-flyout')).toBeNull();
    });

    // Verify StatusBar.css stacks the dismiss backdrop below the Dock (z-index < --wb-z-dock)
    const { readFileSync } = require('node:fs') as typeof import('node:fs');
    const { resolve } = require('node:path') as typeof import('node:path');
    const css = readFileSync(resolve(__dirname, '../StatusBar.css'), 'utf8');
    expect(css).toMatch(/\.wb-menubar-dismiss-backdrop\s*\{[^}]*z-index:\s*calc\(var\(--wb-z-dock,\s*9000\)\s*-\s*1\);/);
  });
});

it('does not reserve native traffic light space or intercept window drag in the macOS web shell', () => {
  const previous = navigator.userAgent;
  vi.stubGlobal('__DS_WEBUI__', true);
  Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', configurable: true });
  try {
    render(<StatusBar />);
    expect(screen.getByTestId('wb-menubar')).not.toHaveAttribute('data-macos-chrome');
    expect(screen.queryByTestId('wb-menubar-drag-region')).toBeNull();
  } finally {
    vi.unstubAllGlobals();
    Object.defineProperty(navigator, 'userAgent', { value: previous, configurable: true });
  }
});
