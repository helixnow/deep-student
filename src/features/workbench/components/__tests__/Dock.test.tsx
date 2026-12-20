/**
 * P5 Dock 测试：三分支点击 / 多实例弹层 / 右键菜单固定切换与关闭全部 /
 * badge / 运行指示点 / roving tabindex 键盘 / autohide / 分区排序
 */
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, beforeEach, beforeAll, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';

import type { AppDefinition, AppWindowProps } from '../../core/types';
import { appRegistry } from '../../core/appRegistry';
import { notifyAppBadgeChanged } from '../../core/badgeBus';
import { useWindowStore } from '../../core/windowStore';
import { workbenchBus } from '../../core/workbenchBus';
import { Dock } from '../Dock';
import { getDockPinned, setDockPinned } from '../DockPinnedStore';
import { closeAppsPanel, isAppsPanelOpen } from '../appsPanelStore';
import { resetMaterialTierForTests, setMaterialTier } from '../../core/materialTier';
import {
  resetDockMagnificationForTests,
  setDockMagnificationEnabled,
} from '../../core/dockMagnificationStore';
import { AGENT_CONTROL_DISCOVERY_SEEN_KEY } from '../AgentControlCenter';

const NullApp: React.FC<AppWindowProps> = () => null;

function makeApp(typeId: string, over?: Partial<AppDefinition>): AppDefinition {
  return {
    typeId,
    nameKey: `workbench:app.${typeId}`,
    icon: <span data-testid={`icon-${typeId}`}>{typeId[0]}</span>,
    instanceMode: 'multi',
    memoryWeight: 1,
    defaultFrame: { w: 400, h: 300 },
    minSize: { w: 200, h: 150 },
    render: React.lazy(async () => ({ default: NullApp })),
    ...over,
  };
}

function resetStore() {
  useWindowStore.setState({
    windows: {},
    focusStack: [],
    lifecycles: {},
    launchPayloads: {},
    tilingRatios: {},
    desktopSize: { w: 1600, h: 900 },
  });
}

function openWin(typeId: string, instanceKey: string, title = '') {
  return useWindowStore.getState().openWindow({ typeId, instanceKey, title });
}

function windowsOf(typeId: string) {
  return Object.values(useWindowStore.getState().windows).filter((w) => w.typeId === typeId);
}

/** Dock 图标按钮（不依赖会随 running/badge 变化的 aria-label） */
function dockButton(typeId: string): HTMLButtonElement {
  const wrap = screen.getByTestId(`wb-dock-item-${typeId}`);
  const button = wrap.querySelector('button');
  if (!button) throw new Error(`Dock button missing for ${typeId}`);
  return button;
}

beforeAll(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  workbenchBus.setEnabled(true);
  appRegistry.register(makeApp('chat'));
  appRegistry.register(makeApp('files', { instanceMode: 'single' }));
});

beforeEach(() => {
  resetStore();
  setDockPinned([]);
  closeAppsPanel();
  resetDockMagnificationForTests();
  localStorage.removeItem(AGENT_CONTROL_DISCOVERY_SEEN_KEY);
  sessionStorage.removeItem('wb.dock.compactCollapsed');
  sessionStorage.removeItem('ds.workbench.activeSession');
});

afterEach(() => {
  vi.useRealTimers();
});

describe('Dock 三分支点击', () => {
  it('applies and clamps the configured Dock size', () => {
    const { rerender } = render(<Dock size={120} />);
    const dock = screen.getByTestId('wb-dock');
    expect(dock).toHaveAttribute('data-size', '120');
    expect(dock.style.getPropertyValue('--wb-dock-scale')).toBe('1.2');

    rerender(<Dock size={200} />);
    expect(dock).toHaveAttribute('data-size', '125');
    expect(dock.style.getPropertyValue('--wb-dock-scale')).toBe('1.25');
  });

  it('820px 桌面折叠多出的运行中应用，恢复宽度后还原', () => {
    const ids = Array.from({ length: 17 }, (_, index) => 'narrow-dock-' + index);
    ids.forEach((typeId) => {
      appRegistry.register(makeApp(typeId));
      openWin(typeId, 'a', typeId);
    });
    useWindowStore.setState({ desktopSize: { w: 820, h: 540 } });
    render(<Dock />);
    expect(screen.queryByTestId('wb-dock-item-narrow-dock-16')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('wb-dock-minimized-overflow'));
    const list = screen.getByRole('menu');
    fireEvent.keyDown(list, { key: 'End' });
    expect(within(list).getByText('narrow-dock-16').closest('button')).toHaveFocus();
    const appsButton = screen.getByTestId('wb-dock-apps-button');
    act(() => appsButton.focus());
    expect(appsButton).toHaveFocus();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('wb-dock-minimized-overflow'));
    fireEvent.click(within(screen.getByRole('menu')).getByText('narrow-dock-16'));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    act(() => useWindowStore.setState({ desktopSize: { w: 1600, h: 900 } }));
    expect(screen.getByTestId('wb-dock-item-narrow-dock-16')).toBeInTheDocument();
  });

  it('无实例 → launch 新窗口', () => {
    setDockPinned(['chat']);
    render(<Dock />);
    fireEvent.click(dockButton("chat"));
    expect(windowsOf('chat')).toHaveLength(1);
  });

  it('单实例未聚焦 → 聚焦', () => {
    const chatId = openWin('chat', 'a');
    openWin('files', 'f'); // files 成为焦点栈顶
    render(<Dock />);
    fireEvent.click(dockButton("chat"));
    const state = useWindowStore.getState();
    expect(state.focusStack[state.focusStack.length - 1]).toBe(chatId);
  });

  it('单实例已聚焦 → 最小化；再点击 → 恢复聚焦', async () => {
    const chatId = openWin('chat', 'a');
    render(<Dock />);
    const button = dockButton("chat");

    fireEvent.click(button);
    // O9：requestMinimizeAnimated；无壳时 orphan 下一帧提交
    await waitFor(() => {
      expect(useWindowStore.getState().windows[chatId].minimized).toBe(true);
    });

    fireEvent.click(button);
    const state = useWindowStore.getState();
    expect(state.windows[chatId].minimized).toBe(false);
    expect(state.focusStack[state.focusStack.length - 1]).toBe(chatId);
  });

  it('多实例 → 弹出窗口列表', () => {
    openWin('chat', 'a', '会话 A');
    openWin('chat', 'b', '会话 B');
    render(<Dock />);
    fireEvent.click(dockButton("chat"));

    const list = screen.getByTestId('wb-dock-window-list');
    const items = within(list).getAllByRole('menuitem');
    // 窗口项在前；末项是「显示全部窗口」App Exposé 入口（P2）
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveAccessibleName('会话 A');
    expect(items[1]).toHaveAccessibleName('会话 B');
    expect(items[2]).toHaveAccessibleName('显示全部窗口');
  });
});

describe('DockWindowList 弹层', () => {
  it('点击条目聚焦对应窗口并关闭弹层', async () => {
    const idA = openWin('chat', 'a', '会话 A');
    openWin('chat', 'b', '会话 B');
    render(<Dock />);
    fireEvent.click(dockButton("chat"));

    const list = screen.getByTestId('wb-dock-window-list');
    fireEvent.click(within(list).getByRole('menuitem', { name: '会话 A' }));

    // DockWindowList 退场动画结束后才 onSelect / 卸载
    await waitFor(() => {
      const state = useWindowStore.getState();
      expect(state.focusStack[state.focusStack.length - 1]).toBe(idA);
    });
    await waitFor(() => {
      expect(screen.queryByTestId('wb-dock-window-list')).not.toBeInTheDocument();
    });
  });

  it('标记 minimized 窗口', () => {
    openWin('chat', 'a', '会话 A');
    const idB = openWin('chat', 'b', '会话 B');
    useWindowStore.getState().minimizeWindow(idB);
    render(<Dock />);
    fireEvent.click(dockButton("chat"));

    const list = screen.getByTestId('wb-dock-window-list');
    expect(within(list).getByText('已最小化')).toBeInTheDocument();
  });

  it('Esc 关闭并把焦点还给 Dock 按钮', async () => {
    openWin('chat', 'a', '会话 A');
    openWin('chat', 'b', '会话 B');
    render(<Dock />);
    const button = dockButton("chat");
    fireEvent.click(button);

    const list = screen.getByTestId('wb-dock-window-list');
    fireEvent.keyDown(within(list).getByRole('menuitem', { name: '会话 A' }), { key: 'Escape' });

    await waitFor(() => {
      expect(screen.queryByTestId('wb-dock-window-list')).not.toBeInTheDocument();
    });
    expect(document.activeElement).toBe(button);
  });

  it('外部 pointerdown 关闭弹层', () => {
    openWin('chat', 'a', '会话 A');
    openWin('chat', 'b', '会话 B');
    render(<Dock />);
    fireEvent.click(dockButton("chat"));
    expect(screen.getByTestId('wb-dock-window-list')).toBeInTheDocument();

    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId('wb-dock-window-list')).not.toBeInTheDocument();
  });

  it('弹层内 ↑/↓ 移动 roving 焦点', () => {
    openWin('chat', 'a', '会话 A');
    openWin('chat', 'b', '会话 B');
    render(<Dock />);
    fireEvent.click(dockButton("chat"));

    const list = screen.getByTestId('wb-dock-window-list');
    const items = within(list).getAllByRole('menuitem');
    expect(document.activeElement).toBe(items[0]);

    fireEvent.keyDown(list, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1]);

    fireEvent.keyDown(list, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(items[0]);
  });
});

describe('DockContextMenu 右键菜单', () => {
  it('固定 / 取消固定切换', () => {
    openWin('chat', 'a', '会话 A');
    render(<Dock />);

    fireEvent.contextMenu(dockButton("chat"));
    fireEvent.click(screen.getByText('固定到 Dock'));
    expect(getDockPinned()).toEqual(['chat']);

    // 固定后条目从运行区移动到固定区（DOM 重建），需重新查询
    fireEvent.contextMenu(dockButton("chat"));
    fireEvent.click(screen.getByText('从 Dock 移除'));
    expect(getDockPinned()).toEqual([]);
  });

  it('未运行的固定应用：菜单无「关闭全部窗口」，仍可取消固定', () => {
    setDockPinned(['chat']);
    render(<Dock />);
    fireEvent.contextMenu(dockButton("chat"));

    expect(screen.queryByText('关闭全部窗口')).not.toBeInTheDocument();
    expect(screen.getByText('从 Dock 移除')).toBeInTheDocument();
  });

  it('逐窗列表点击聚焦', () => {
    const idA = openWin('chat', 'a', '会话 A');
    openWin('chat', 'b', '会话 B');
    render(<Dock />);
    fireEvent.contextMenu(dockButton("chat"));

    const menu = screen.getByRole('menu');
    fireEvent.click(within(menu).getByText('会话 A'));

    const state = useWindowStore.getState();
    expect(state.focusStack[state.focusStack.length - 1]).toBe(idA);
  });

  it('关闭全部窗口', async () => {
    openWin('chat', 'a', '会话 A');
    openWin('chat', 'b', '会话 B');
    render(<Dock />);
    fireEvent.contextMenu(dockButton("chat"));

    fireEvent.click(screen.getByText('关闭全部窗口'));
    await waitFor(() => expect(windowsOf('chat')).toHaveLength(0));
  });

  it('关闭全部窗口尊重 canClose 拦截', async () => {
    appRegistry.register(makeApp('locked', { canClose: () => false }));
    openWin('locked', 'x', '不可关');
    openWin('locked', 'y', '也不可关');
    render(<Dock />);
    fireEvent.contextMenu(dockButton("locked"));

    fireEvent.click(screen.getByText('关闭全部窗口'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(windowsOf('locked')).toHaveLength(2);
  });
});

describe('badge 与运行指示点', () => {
  it('badgeSource 计数角标：badgeBus 推送即时反映，30s 兜底轮询对账，源清空后消失', () => {
    vi.useFakeTimers();
    let value: number | null = 3;
    appRegistry.register(
      makeApp('tasks', {
        badgeSource: () => (value == null ? null : { kind: 'count', value }),
      }),
    );
    setDockPinned(['tasks']);
    render(<Dock />);

    expect(screen.getByTestId('wb-dock-badge-tasks')).toHaveTextContent('3');

    // 推送通道：数据源变化后 notify，无需等轮询即更新
    value = 5;
    act(() => {
      notifyAppBadgeChanged('tasks');
    });
    expect(screen.getByTestId('wb-dock-badge-tasks')).toHaveTextContent('5');

    // 低频兜底：事件丢失时 30s 轮询仍能对账
    value = 7;
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(screen.getByTestId('wb-dock-badge-tasks')).toHaveTextContent('7');

    value = null;
    act(() => {
      notifyAppBadgeChanged('tasks');
    });
    expect(screen.queryByTestId('wb-dock-badge-tasks')).not.toBeInTheDocument();
  });

  it('dot 角标无文本', () => {
    appRegistry.register(makeApp('dotapp', { badgeSource: () => ({ kind: 'dot' }) }));
    setDockPinned(['dotapp']);
    render(<Dock />);
    const badge = screen.getByTestId('wb-dock-badge-dotapp');
    expect(badge).toHaveAttribute('data-kind', 'dot');
    expect(badge).toHaveTextContent('');
  });

  it('运行指示点只在有窗口时显示', () => {
    setDockPinned(['chat']);
    const { rerender } = render(<Dock />);
    expect(screen.queryByTestId('wb-dock-indicator-chat')).not.toBeInTheDocument();

    openWin('chat', 'a');
    rerender(<Dock />);
    expect(screen.getByTestId('wb-dock-indicator-chat')).toBeInTheDocument();
  });

  it('aria-label 合并应用名、运行中与角标数量；角标节点 aria-hidden', () => {
    appRegistry.register(
      makeApp('tasks', {
        badgeSource: () => ({ kind: 'count', value: 3 }),
      }),
    );
    setDockPinned(['tasks']);
    openWin('tasks', 't');
    render(<Dock />);

    const button = screen.getByTestId('wb-dock-item-tasks').querySelector('button');
    expect(button).toHaveAttribute('aria-label', 'tasks, 运行中, 3');
    expect(screen.getByTestId('wb-dock-badge-tasks')).toHaveAttribute('aria-hidden', 'true');
  });
});

describe('分区与排序', () => {
  it('固定区在前、运行区在后、之间有分隔符', () => {
    setDockPinned(['chat']);
    openWin('files', 'f');
    render(<Dock />);

    const dock = screen.getByTestId('wb-dock');
    const buttons = within(dock).getAllByRole('button');
    expect(buttons[0]).toHaveAccessibleName('chat');
    expect(buttons[1]).toHaveAccessibleName(/files.*运行中/);
    expect(screen.getByTestId('wb-dock-separator')).toBeInTheDocument();
  });

  it('运行中的固定应用不重复出现、无运行区分隔符；仍有 Apps 入口', () => {
    setDockPinned(['chat']);
    openWin('chat', 'a');
    render(<Dock />);

    const dock = screen.getByTestId('wb-dock');
    // chat + 右侧全部应用入口 + 常驻 AI 操控入口
    expect(within(dock).getAllByRole('button')).toHaveLength(3);
    expect(screen.queryByTestId('wb-dock-separator')).not.toBeInTheDocument();
    expect(screen.getByTestId('wb-dock-apps-separator')).toBeInTheDocument();
    expect(screen.getByTestId('wb-dock-apps-button')).toBeInTheDocument();
    expect(screen.getByTestId('wb-dock-agent-control-button')).toBeInTheDocument();
  });

  it('Apps 按钮 toggle 面板并同步 aria-expanded', () => {
    setDockPinned(['chat']);
    render(<Dock />);
    const appsBtn = screen.getByTestId('wb-dock-apps-button');

    expect(appsBtn).toHaveAttribute('aria-expanded', 'false');
    expect(isAppsPanelOpen()).toBe(false);

    fireEvent.click(appsBtn);
    expect(isAppsPanelOpen()).toBe(true);
    expect(appsBtn).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(appsBtn);
    expect(isAppsPanelOpen()).toBe(false);
    expect(appsBtn).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('键盘可达（roving tabindex）', () => {
  it('只有活动项 tabIndex=0，←/→/Home/End 移动焦点（含 Apps 与 AI 操控入口）', () => {
    setDockPinned(['chat', 'files']);
    render(<Dock />);
    const dock = screen.getByTestId('wb-dock');
    const chatBtn = dockButton("chat");
    const filesBtn = dockButton("files");
    const appsBtn = screen.getByTestId('wb-dock-apps-button');
    const agentBtn = screen.getByTestId('wb-dock-agent-control-button');

    expect(chatBtn).toHaveAttribute('tabindex', '0');
    expect(filesBtn).toHaveAttribute('tabindex', '-1');
    expect(appsBtn).toHaveAttribute('tabindex', '-1');
    expect(agentBtn).toHaveAttribute('tabindex', '-1');

    fireEvent.keyDown(dock, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(filesBtn);
    expect(filesBtn).toHaveAttribute('tabindex', '0');
    expect(chatBtn).toHaveAttribute('tabindex', '-1');

    fireEvent.keyDown(dock, { key: 'ArrowRight' }); // → Apps
    expect(document.activeElement).toBe(appsBtn);

    fireEvent.keyDown(dock, { key: 'ArrowRight' }); // → AI 操控
    expect(document.activeElement).toBe(agentBtn);

    fireEvent.keyDown(dock, { key: 'ArrowRight' }); // 循环回第一个
    expect(document.activeElement).toBe(chatBtn);

    fireEvent.keyDown(dock, { key: 'End' });
    expect(document.activeElement).toBe(agentBtn);
    fireEvent.keyDown(dock, { key: 'Home' });
    expect(document.activeElement).toBe(chatBtn);
  });
});

describe('dock 60fps 波浪放大、光学扫光与 0ms Tooltip 会话', () => {
  const dispatchPointer = (
    el: Element,
    type: 'pointerenter' | 'pointermove' | 'pointerleave',
    clientX: number,
    pointerType = 'mouse',
  ) => {
    const event = new MouseEvent(type, {
      bubbles: type === 'pointermove',
      cancelable: true,
      clientX,
      clientY: 860,
    });
    Object.defineProperty(event, 'pointerType', { value: pointerType });
    fireEvent(el, event);
  };

  afterEach(() => {
    resetMaterialTierForTests();
    resetDockMagnificationForTests();
    vi.unstubAllGlobals();
  });

  it('显式开启放大后悬停移动启动连续波浪放大与 --wb-dock-cursor-x 扫光，离场清空回弹', () => {
    setMaterialTier('full');
    setDockMagnificationEnabled(true);
    setDockPinned(['chat', 'files']);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    render(<Dock />);
    const dock = screen.getByTestId('wb-dock');
    expect(dock).toHaveClass('wb-glass-rim');
    expect(dock).not.toHaveClass('mb-2');
    // Dock 走真实 backdrop-filter 液态玻璃，不再挂载会遮挡底层的 .wb-glass-replica
    expect(dock.querySelector('.wb-glass-replica')).toBeNull();
    expect(screen.getByTestId('wb-dock-apps-button').querySelector('.wb-dock-utility-tile')).toBeInTheDocument();
    expect(
      screen.getByTestId('wb-dock-agent-control-button').querySelector('.wb-dock-utility-tile'),
    ).toBeInTheDocument();

    const makeRect = (left: number, width: number): DOMRect =>
      ({
        left,
        top: 840,
        width,
        height: 44,
        right: left + width,
        bottom: 884,
        x: left,
        y: 840,
        toJSON: () => ({}),
      }) as DOMRect;

    const dockSpy = vi.spyOn(dock, 'getBoundingClientRect').mockReturnValue(makeRect(80, 260));
    const chatWrap = screen.getByTestId('wb-dock-item-chat');
    const filesWrap = screen.getByTestId('wb-dock-item-files');
    const chatSpy = vi.spyOn(chatWrap, 'getBoundingClientRect').mockReturnValue(makeRect(100, 44));
    const filesSpy = vi.spyOn(filesWrap, 'getBoundingClientRect').mockReturnValue(makeRect(150, 44));

    try {
      dispatchPointer(dock, 'pointermove', 122);

      expect(dock).toHaveAttribute('data-wb-dock-magging', 'true');
      expect(dock).toHaveAttribute('data-wb-dock-shimmer', 'true');
      expect(dock.style.getPropertyValue('--wb-dock-cursor-x')).toContain('%');

      const chatMag = chatWrap.querySelector<HTMLElement>('[data-wb-dock-mag-item="chat"]');
      const filesMag = filesWrap.querySelector<HTMLElement>('[data-wb-dock-mag-item="files"]');
      expect(chatMag?.style.transform).toContain('scale(1.38');
      expect(filesMag?.style.transform).toContain('translate3d(');
      expect(chatWrap.style.getPropertyValue('--wb-dock-tip-lift')).not.toBe('');

      fireEvent.pointerLeave(dock);
      expect(dock).not.toHaveAttribute('data-wb-dock-magging');
      expect(dock).not.toHaveAttribute('data-wb-dock-shimmer');
      expect(chatMag?.style.transform ?? '').toBe('');
    } finally {
      dockSpy.mockRestore();
      chatSpy.mockRestore();
      filesSpy.mockRestore();
    }
  });

  it('默认（纯静态 Dock）不启动波浪放大，但仍保持扫光与静止图标', () => {
    setMaterialTier('full');
    setDockPinned(['chat']);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });

    render(<Dock />);
    const dock = screen.getByTestId('wb-dock');
    dispatchPointer(dock, 'pointermove', 120);
    expect(dock).not.toHaveAttribute('data-wb-dock-magging');
    const magLayer = screen
      .getByTestId('wb-dock-item-chat')
      .querySelector<HTMLElement>('[data-wb-dock-mag-item="chat"]');
    expect(magLayer?.style.transform ?? '').toBe('');
  });

  it('0ms 连续 Tooltip 会话：首次 ~70ms 显现，横划相邻图标 0ms 即时切换', () => {
    vi.useFakeTimers();
    setDockPinned(['chat', 'files']);
    render(<Dock />);

    const dock = screen.getByTestId('wb-dock');
    const chatWrap = screen.getByTestId('wb-dock-item-chat');
    const filesWrap = screen.getByTestId('wb-dock-item-files');

    fireEvent.pointerEnter(chatWrap);
    expect(chatWrap).not.toHaveAttribute('data-tip-active');

    act(() => {
      vi.advanceTimersByTime(70);
    });
    expect(dock).toHaveAttribute('data-tip-session', 'active');
    expect(chatWrap).toHaveAttribute('data-tip-active', 'true');

    // 划到相邻图标：0ms 即时切换，无需再次等待
    fireEvent.pointerLeave(chatWrap);
    fireEvent.pointerEnter(filesWrap);
    expect(filesWrap).toHaveAttribute('data-tip-active', 'true');
    expect(chatWrap).not.toHaveAttribute('data-tip-active');

    // 离开 Dock 后会话重置
    fireEvent.pointerLeave(dock);
    expect(dock).not.toHaveAttribute('data-tip-session');
    expect(filesWrap).not.toHaveAttribute('data-tip-active');
  });
});

describe('最小化窗口缩略槽位', () => {
  it('展示最多 3 张微缩玻璃窗口卡，点击直接恢复聚焦并触发 Genie restoring 相位', () => {
    setDockPinned(['chat']);
    const id1 = openWin('chat', 'a', '高数笔记');
    const id2 = openWin('chat', 'b', '线性代数');
    useWindowStore.getState().minimizeWindow(id1, true);
    useWindowStore.getState().minimizeWindow(id2, true);

    render(<Dock />);
    expect(screen.getByTestId('wb-dock-minimized-separator')).toBeInTheDocument();
    expect(screen.getByTestId(`wb-dock-minimized-${id1}`)).toBeInTheDocument();
    expect(screen.getByTestId(`wb-dock-tip-min-${id1}`)).toHaveTextContent('高数笔记');
    expect(screen.getByTestId(`wb-dock-minimized-${id2}`)).toBeInTheDocument();
    expect(screen.queryByTestId('wb-dock-minimized-overflow')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId(`wb-dock-minimized-button-${id1}`));
    const state = useWindowStore.getState();
    expect(state.windows[id1].minimized).toBe(false);
    expect(state.focusStack[state.focusStack.length - 1]).toBe(id1);
    expect(state.transientPhases?.[id1]).toBe('restoring');
  });

  it('超过 3 个最小化窗口时显示 +N 溢出入口并支持点击恢复', () => {
    const ids = [
      openWin('chat', '1', '窗口 1'),
      openWin('chat', '2', '窗口 2'),
      openWin('chat', '3', '窗口 3'),
      openWin('chat', '4', '窗口 4'),
      openWin('chat', '5', '窗口 5'),
    ];
    for (const id of ids) {
      useWindowStore.getState().minimizeWindow(id, true);
    }

    render(<Dock />);
    expect(screen.getByTestId(`wb-dock-minimized-${ids[0]}`)).toBeInTheDocument();
    expect(screen.getByTestId(`wb-dock-minimized-${ids[1]}`)).toBeInTheDocument();
    expect(screen.getByTestId(`wb-dock-minimized-${ids[2]}`)).toBeInTheDocument();
    expect(screen.queryByTestId(`wb-dock-minimized-${ids[3]}`)).not.toBeInTheDocument();

    const overflowBtn = screen.getByTestId('wb-dock-minimized-overflow');
    expect(overflowBtn).toHaveTextContent('+2');

    fireEvent.click(overflowBtn);
    const list = screen.getByTestId('wb-dock-minimized-overflow-list');
    expect(within(list).getByTestId(`wb-dock-minimized-overflow-item-${ids[3]}`)).toHaveTextContent('窗口 4');
    expect(within(list).getByTestId(`wb-dock-minimized-overflow-item-${ids[4]}`)).toHaveTextContent('窗口 5');

    fireEvent.click(within(list).getByTestId(`wb-dock-minimized-overflow-item-${ids[4]}`));
    const state = useWindowStore.getState();
    expect(state.windows[ids[4]].minimized).toBe(false);
    expect(state.focusStack[state.focusStack.length - 1]).toBe(ids[4]);
    expect(state.transientPhases?.[ids[4]]).toBe('restoring');
  });
});

describe('autohide', () => {
  it('默认隐藏，热区指针进入延迟滑出，指针离开延迟收回', () => {
    vi.useFakeTimers();
    setDockPinned(['chat']);
    render(<Dock autohide />);
    const dock = screen.getByTestId('wb-dock');
    expect(dock).toHaveAttribute('data-hidden', 'true');

    fireEvent.pointerEnter(screen.getByTestId('wb-dock-hotzone'));
    // reveal 延迟 180ms：未到时仍隐藏
    expect(dock).toHaveAttribute('data-hidden', 'true');
    act(() => {
      vi.advanceTimersByTime(180);
    });
    expect(dock).not.toHaveAttribute('data-hidden');
    expect(dock).toHaveAttribute('data-revealing', 'true');

    fireEvent.animationEnd(dock, { animationName: 'wb-dock-reveal' });
    expect(dock).not.toHaveAttribute('data-revealing');

    fireEvent.pointerLeave(dock);
    // conceal 延迟 150ms
    expect(dock).not.toHaveAttribute('data-hidden');
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(dock).toHaveAttribute('data-hidden', 'true');
  });

  it('点击滑出时经过静止指针不会自行收回，主动移入再移出仍会收回', () => {
    vi.useFakeTimers();
    setDockPinned(['chat']);
    render(<Dock autohide />);
    const dock = screen.getByTestId('wb-dock');
    fireEvent.click(screen.getByTestId('wb-dock-hotzone'));
    fireEvent.pointerEnter(dock);
    fireEvent.pointerLeave(dock);
    fireEvent.animationEnd(dock, { animationName: 'wb-dock-reveal' });
    act(() => vi.advanceTimersByTime(300));
    expect(dock).not.toHaveAttribute('data-hidden');

    fireEvent.pointerEnter(dock);
    fireEvent.pointerMove(dock, { clientX: 64 });
    fireEvent.pointerLeave(dock);
    act(() => vi.advanceTimersByTime(150));
    expect(dock).toHaveAttribute('data-hidden', 'true');
  });

  it('热区短暂划过（未满 reveal 延迟）不弹出', () => {
    vi.useFakeTimers();
    setDockPinned(['chat']);
    render(<Dock autohide />);
    const dock = screen.getByTestId('wb-dock');
    const hotzone = screen.getByTestId('wb-dock-hotzone');

    fireEvent.pointerEnter(hotzone);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    fireEvent.pointerLeave(hotzone);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(dock).toHaveAttribute('data-hidden', 'true');
  });

  it('弹出后指针未进入 Dock 直接离开底缘 → 收起', () => {
    vi.useFakeTimers();
    setDockPinned(['chat']);
    render(<Dock autohide />);
    const dock = screen.getByTestId('wb-dock');
    const hotzone = screen.getByTestId('wb-dock-hotzone');

    fireEvent.pointerEnter(hotzone);
    act(() => {
      vi.advanceTimersByTime(180);
    });
    expect(dock).not.toHaveAttribute('data-hidden');

    // 指针一直停在底缘热区（从未上移到 Dock）就离开 → conceal 150ms 后隐藏
    fireEvent.pointerLeave(hotzone);
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(dock).toHaveAttribute('data-hidden', 'true');
  });

  it('焦点在 Dock 内时不收回', () => {
    vi.useFakeTimers();
    setDockPinned(['chat']);
    render(<Dock autohide />);
    const dock = screen.getByTestId('wb-dock');
    const button = dockButton("chat");

    act(() => button.focus());
    expect(dock).not.toHaveAttribute('data-hidden');

    fireEvent.pointerLeave(dock);
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(dock).not.toHaveAttribute('data-hidden');

    act(() => button.blur());
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(dock).toHaveAttribute('data-hidden', 'true');
  });

  it('非 autohide 模式无热区且始终可见', () => {
    setDockPinned(['chat']);
    render(<Dock />);
    expect(screen.queryByTestId('wb-dock-hotzone')).not.toBeInTheDocument();
    expect(screen.getByTestId('wb-dock')).not.toHaveAttribute('data-hidden');
  });

  it('收起态保持 macOS 原生纯净底缘热区（无呼吸条），点击可立即唤出', () => {
    setDockPinned(['chat']);
    render(<Dock autohide />);
    const dock = screen.getByTestId('wb-dock');
    const hotzone = screen.getByTestId('wb-dock-hotzone');

    expect(dock).toHaveAttribute('data-hidden', 'true');
    expect(hotzone).toHaveAttribute('data-collapsed', 'true');
    expect(hotzone.getAttribute('aria-label')).toContain('程序坞');
    expect(hotzone.getAttribute('title')).toContain('程序坞');
    expect(screen.queryByTestId('wb-dock-autohide-pill')).not.toBeInTheDocument();

    // 点击底缘热区可无需等待悬停延迟立即唤出 Dock
    fireEvent.click(hotzone);
    expect(dock).not.toHaveAttribute('data-hidden');
    expect(hotzone).toHaveAttribute('data-collapsed', 'false');
    expect(hotzone.className).toContain('h-4');
  });

  it('S3-02/S4-12: 收起热区缩至 6px，点击唤出后即使 hotzone 触发 pointerLeave 也不秒收，点击 Dock 图标正常聚焦并退出 Exposé', () => {
    vi.useFakeTimers();
    setDockPinned(['chat', 'files']);
    const chatId = openWin('chat', 'a', '会话 A');
    openWin('files', 'f', '文件'); // files 在顶层，chat 在后方

    render(<Dock autohide />);
    const dock = screen.getByTestId('wb-dock');
    const hotzone = screen.getByTestId('wb-dock-hotzone');
    expect(dock).toHaveAttribute('data-hidden', 'true');
    expect(hotzone.className).toContain('h-1.5');
    expect(hotzone.className).toContain('min-h-[6px]');

    // 点击唤出后立即触发 hotzone pointerLeave（真实浏览器热区位移/松手离开场景）→ 仍保持展开
    fireEvent.click(hotzone);
    expect(dock).not.toHaveAttribute('data-hidden');
    fireEvent.pointerLeave(hotzone);
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(dock).not.toHaveAttribute('data-hidden');

    // 点击运行中的后台窗口 → 成功拉起聚焦
    fireEvent.click(dockButton('chat'));
    const state = useWindowStore.getState();
    expect(state.focusStack[state.focusStack.length - 1]).toBe(chatId);
  });

  it('S3-17/S4-17: 360px 窄屏有未最小化窗口时 Dock 自动隐藏释放底部空间', () => {
    const origMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('max-width: 640px'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    try {
      setDockPinned(['chat']);
      const { rerender } = render(<Dock />);
      const dock = screen.getByTestId('wb-dock');
      // 空桌面时可见，便于启动应用
      expect(dock).not.toHaveAttribute('data-hidden');

      act(() => {
        openWin('chat', 'mobile', '对话');
      });
      rerender(<Dock />);
      expect(dock).toHaveAttribute('data-hidden', 'true');
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: origMatchMedia,
      });
    }
  });

  it('窄屏（<= 767px）约束 Dock 最大宽度在视口内并启用隐藏滚动条的横向滚动', () => {
    const css = readFileSync(resolve(__dirname, '../Dock.css'), 'utf8');
    const collapsedHotzoneIdx = css.indexOf(".wb-dock-hotzone[data-collapsed='true']");
    expect(collapsedHotzoneIdx).toBeGreaterThan(-1);
    expect(css.slice(collapsedHotzoneIdx, collapsedHotzoneIdx + 120)).toContain('height: 6px;');
    const mediaIdx = css.indexOf('@media (max-width: 767px)');
    expect(mediaIdx).toBeGreaterThan(-1);
    const mobileBlock = css.slice(mediaIdx);
    expect(mobileBlock).toContain('max-width: calc(100vw - 16px);');
    expect(mobileBlock).toContain('overflow-x: auto;');
    expect(mobileBlock).toContain('scrollbar-width: none;');
    expect(mobileBlock).toContain('flex-shrink: 0;');
  });

  it('S4-17: 移动端（<= 640px）刷新重载在异步恢复完成前立即保持 Dock 收起态', () => {
    const origMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('max-width: 640px'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    try {
      setDockPinned(['chat', 'files']);
      // 模拟上一轮存在前台窗后触发 reload：window 尚未异步回放完成，仅会话标记存在
      sessionStorage.setItem('wb.dock.compactCollapsed', '1');
      sessionStorage.setItem('ds.workbench.activeSession', '1');

      render(<Dock />);
      const dock = screen.getByTestId('wb-dock');
      expect(dock).toHaveAttribute('data-hidden', 'true');
      expect(dock).toHaveAttribute('inert');
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: origMatchMedia,
      });
    }
  });

  it('S3-02: 点击单例工作区应用（essay）始终恢复/拉起并聚焦可见窗口', () => {
    appRegistry.register(makeApp('essay', { instanceMode: 'single' }));
    setDockPinned(['essay']);
    const essayId = openWin('essay', 'workspace', '作文批改');
    act(() => {
      useWindowStore.getState().minimizeWindow(essayId, true);
      useWindowStore.getState().setWindowTransient?.(essayId, 'closing');
    });

    render(<Dock />);
    fireEvent.click(dockButton('essay'));

    const state = useWindowStore.getState();
    expect(state.windows[essayId].minimized).toBe(false);
    expect(state.focusStack[state.focusStack.length - 1]).toBe(essayId);
    expect(state.transientPhases?.[essayId]).not.toBe('closing');
  });

  it('S4-17: 360px 窄屏唤出程序坞后支持「收起程序坞」按钮、Escape、外部点击与聚焦输入框立即收起，不遮挡底部操作栏', () => {
    const origMatchMedia = window.matchMedia;
    const origInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 360,
    });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('max-width: 767px') || query.includes('max-width: 640px'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    try {
      useWindowStore.setState({ desktopSize: { w: 360, h: 740 } });
      setDockPinned(['chat', 'files']);
      openWin('chat', 'mobile-chat', '对话');

      render(
        <div>
          <div data-testid="chat-bottom-toolbar">
            <button type="button" aria-label="添加与会话选项">附件</button>
            <button type="button" aria-label="语音输入">语音</button>
            <button type="button" aria-label="发送消息">发送</button>
            <textarea data-testid="chat-composer" aria-label="输入消息" />
          </div>
          <Dock />
        </div>,
      );

      const dock = screen.getByTestId('wb-dock');
      const hotzone = screen.getByTestId('wb-dock-hotzone');
      expect(dock).toHaveAttribute('data-hidden', 'true');

      // 1) 点击热区唤出后，显式提供「收起程序坞」关闭按钮，按 Escape 立即收起
      fireEvent.click(hotzone);
      expect(dock).not.toHaveAttribute('data-hidden');
      const collapseBtn = screen.getByTestId('wb-dock-collapse-button');
      expect(collapseBtn).toHaveAttribute('aria-label', '收起程序坞');

      fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' });
      expect(dock).toHaveAttribute('data-hidden', 'true');
      expect(dock).toHaveAttribute('inert');

      // 2) 再次唤出后点击显式「收起程序坞」按钮 → 立即收起
      fireEvent.click(hotzone);
      expect(dock).not.toHaveAttribute('data-hidden');
      fireEvent.click(screen.getByTestId('wb-dock-collapse-button'));
      expect(dock).toHaveAttribute('data-hidden', 'true');

      // 3) 再次唤出后在外部执行纯 click（无 pointerdown）→ 立即收起
      fireEvent.click(hotzone);
      expect(dock).not.toHaveAttribute('data-hidden');
      fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
      expect(dock).toHaveAttribute('data-hidden', 'true');

      // 4) 再次唤出后聚焦聊天输入框 → 立即收起，释放底部操作行
      fireEvent.click(hotzone);
      expect(dock).not.toHaveAttribute('data-hidden');
      act(() => {
        screen.getByTestId('chat-composer').focus();
      });
      expect(dock).toHaveAttribute('data-hidden', 'true');
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: origInnerWidth,
      });
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: origMatchMedia,
      });
    }
  });

  it('S4-17: < 768px 小屏（如 720px）有打开窗口时程序坞同样自动隐藏', () => {
    useWindowStore.setState({ desktopSize: { w: 720, h: 820 } });
    setDockPinned(['chat']);
    openWin('chat', 'small-tablet', '对话');

    render(<Dock />);
    expect(screen.getByTestId('wb-dock')).toHaveAttribute('data-hidden', 'true');
  });

  it('S4-17: 360px 展开程序坞时动态暴露布局让位变量与属性，收起后归零，且外部点按发送按钮期间不提前回弹导致错位', () => {
    vi.useFakeTimers();
    const origMatchMedia = window.matchMedia;
    const origInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 360,
    });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('max-width: 767px') || query.includes('max-width: 640px'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    try {
      useWindowStore.setState({ desktopSize: { w: 360, h: 760 } });
      setDockPinned(['chat', 'files']);
      openWin('chat', 'mobile-clearance', '对话');
      const onMobileClearanceChange = vi.fn();
      const onSendClick = vi.fn();

      const { unmount } = render(
        <div data-wb-workbench-root="" data-testid="wb-root">
          <div data-wb-desktop="" data-testid="wb-desktop">
            <div data-wb-window-layer="" data-testid="wb-window-layer">
              <button type="button" aria-label="发送消息" onClick={onSendClick}>
                发送
              </button>
            </div>
            <Dock onMobileClearanceChange={onMobileClearanceChange} />
          </div>
        </div>,
      );

      const root = screen.getByTestId('wb-root');
      const desktop = screen.getByTestId('wb-desktop');
      const dock = screen.getByTestId('wb-dock');
      const hotzone = screen.getByTestId('wb-dock-hotzone');

      // 模拟真实渲染下的程序坞高度（62px）
      Object.defineProperty(dock, 'offsetHeight', { configurable: true, value: 62 });

      // 初始收起态：无 data-wb-dock-revealed，让位高度为 0px
      expect(document.documentElement).not.toHaveAttribute('data-wb-dock-revealed');
      expect(document.documentElement.style.getPropertyValue('--wb-mobile-dock-clearance')).toBe('0px');
      expect(root).not.toHaveAttribute('data-wb-dock-revealed');
      expect(desktop).not.toHaveAttribute('data-wb-dock-revealed');

      // 点击底缘热区展开：立即写入 data-wb-dock-revealed="true" 与 --wb-mobile-dock-clearance（62 + 4 + 10 = 76px）
      fireEvent.click(hotzone);
      expect(dock).not.toHaveAttribute('data-hidden');
      expect(document.documentElement).toHaveAttribute('data-wb-dock-revealed', 'true');
      expect(document.documentElement.style.getPropertyValue('--wb-mobile-dock-clearance')).toBe('76px');
      expect(root).toHaveAttribute('data-wb-dock-revealed', 'true');
      expect(root.style.getPropertyValue('--wb-mobile-dock-clearance')).toBe('76px');
      expect(desktop).toHaveAttribute('data-wb-dock-revealed', 'true');
      expect(desktop.style.getPropertyValue('--wb-mobile-dock-clearance')).toBe('76px');
      expect(onMobileClearanceChange).toHaveBeenLastCalledWith({ revealed: true, clearancePx: 76 });

      // Escape 收起：立即归零
      fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' });
      expect(dock).toHaveAttribute('data-hidden', 'true');
      expect(document.documentElement).not.toHaveAttribute('data-wb-dock-revealed');
      expect(document.documentElement.style.getPropertyValue('--wb-mobile-dock-clearance')).toBe('0px');
      expect(onMobileClearanceChange).toHaveBeenLastCalledWith({ revealed: false, clearancePx: 0 });

      // 再次展开后点击「收起程序坞」按钮：立即归零
      fireEvent.click(hotzone);
      expect(document.documentElement).toHaveAttribute('data-wb-dock-revealed', 'true');
      fireEvent.click(screen.getByTestId('wb-dock-collapse-button'));
      expect(document.documentElement).not.toHaveAttribute('data-wb-dock-revealed');
      expect(document.documentElement.style.getPropertyValue('--wb-mobile-dock-clearance')).toBe('0px');

      // 再次展开后在真实指针序列（pointerdown → pointerup → click）中点击发送按钮：
      // pointerdown 瞬间先收起程序坞但保持让位，避免按钮移走导致一次点不中；松手 click 后自动归零
      fireEvent.click(hotzone);
      expect(document.documentElement).toHaveAttribute('data-wb-dock-revealed', 'true');
      const sendBtn = screen.getByRole('button', { name: '发送消息' });
      fireEvent.pointerDown(sendBtn);
      expect(dock).toHaveAttribute('data-hidden', 'true');
      expect(document.documentElement).toHaveAttribute('data-wb-dock-revealed', 'true');
      expect(document.documentElement.style.getPropertyValue('--wb-mobile-dock-clearance')).toBe('76px');

      fireEvent.pointerUp(sendBtn);
      fireEvent.click(sendBtn);
      expect(onSendClick).toHaveBeenCalledTimes(1);

      act(() => {
        vi.advanceTimersByTime(10);
      });
      expect(document.documentElement).not.toHaveAttribute('data-wb-dock-revealed');
      expect(document.documentElement.style.getPropertyValue('--wb-mobile-dock-clearance')).toBe('0px');

      // 卸载后清理全局属性与变量
      unmount();
      expect(document.documentElement).not.toHaveAttribute('data-wb-dock-revealed');
      expect(document.documentElement.style.getPropertyValue('--wb-mobile-dock-clearance')).toBe('');

      // 验证 Dock.css 在 <= 767px 下绑定 --wb-mobile-dock-clearance 与窗口层收缩规则
      const css = readFileSync(resolve(__dirname, '../Dock.css'), 'utf8');
      const mobile767Block = css.slice(css.indexOf('@media (max-width: 767px)'));
      expect(mobile767Block).toContain('bottom: var(--wb-mobile-dock-clearance, 0px);');
      expect(mobile767Block).toContain('max-height: 100%;');
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: origInnerWidth,
      });
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: origMatchMedia,
      });
    }
  });

  it('S4-17: 桌面宽屏（1600px）展开 autohide 程序坞时不触发移动端布局让位', () => {
    useWindowStore.setState({ desktopSize: { w: 1600, h: 900 } });
    setDockPinned(['chat']);
    const onMobileClearanceChange = vi.fn();

    render(<Dock autohide onMobileClearanceChange={onMobileClearanceChange} />);
    fireEvent.click(screen.getByTestId('wb-dock-hotzone'));

    expect(screen.getByTestId('wb-dock')).not.toHaveAttribute('data-hidden');
    expect(document.documentElement).not.toHaveAttribute('data-wb-dock-revealed');
    expect(document.documentElement.style.getPropertyValue('--wb-mobile-dock-clearance')).toBe('0px');
    expect(onMobileClearanceChange).toHaveBeenLastCalledWith({ revealed: false, clearancePx: 0 });
  });
});

describe('S1-14 / S3-02: Dock 图标点击通用可靠性（打开 / 聚焦 / 恢复 / 唤醒）', () => {
  it('点击任意已固定 Dock 应用图标（含 notes、essay、sandbox）都能完整经过指针按抬点击并打开/聚焦/恢复窗口', () => {
    appRegistry.register(makeApp('notes', { instanceMode: 'single' }));
    appRegistry.register(makeApp('essay', { instanceMode: 'single' }));
    appRegistry.register(makeApp('sandbox', { instanceMode: 'single', showInLauncher: false }));
    setDockPinned(['notes', 'essay', 'sandbox', 'files']);

    render(<Dock />);

    const clickWithPointer = (typeId: string, pointerId: number) => {
      const btn = dockButton(typeId);
      const down = new MouseEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: 120,
        clientY: 860,
      });
      Object.defineProperty(down, 'pointerId', { value: pointerId });
      Object.defineProperty(down, 'pointerType', { value: 'mouse' });
      fireEvent(btn, down);

      const up = new MouseEvent('pointerup', {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: 120,
        clientY: 860,
      });
      Object.defineProperty(up, 'pointerId', { value: pointerId });
      Object.defineProperty(up, 'pointerType', { value: 'mouse' });
      fireEvent(btn, up);

      fireEvent.click(btn);
    };

    // 1) 冷启动：每个固定应用点击后均应创建并聚焦窗口，且生命周期即时置为 focused
    for (const [idx, typeId] of (['notes', 'essay', 'sandbox', 'files'] as const).entries()) {
      clickWithPointer(typeId, idx + 1);
      const wins = windowsOf(typeId);
      expect(wins).toHaveLength(1);
      const state = useWindowStore.getState();
      expect(state.windows[wins[0].id].minimized).toBe(false);
      expect(state.focusStack[state.focusStack.length - 1]).toBe(wins[0].id);
      expect(state.lifecycles[wins[0].id]).toBe('focused');
    }

    // 2) 最小化 + 卡在 closing/minimizing/frozen 状态时，点击 Dock 图标始终恢复并聚焦
    const notesWin = windowsOf('notes')[0];
    const essayWin = windowsOf('essay')[0];
    act(() => {
      useWindowStore.getState().minimizeWindow(notesWin.id, true);
      useWindowStore.getState().setWindowTransient?.(notesWin.id, 'minimizing');
      useWindowStore.getState().setLifecycles({
        ...useWindowStore.getState().lifecycles,
        [essayWin.id]: 'frozen',
      });
    });

    clickWithPointer('notes', 20);
    let state = useWindowStore.getState();
    expect(state.windows[notesWin.id].minimized).toBe(false);
    expect(state.focusStack[state.focusStack.length - 1]).toBe(notesWin.id);
    expect(state.lifecycles[notesWin.id]).toBe('focused');

    // 将 essay 设为栈顶但处于 frozen 生命周期时，点击 Dock 图标应唤醒而非最小化
    act(() => {
      useWindowStore.getState().focusWindow(essayWin.id);
      useWindowStore.getState().setLifecycles({
        ...useWindowStore.getState().lifecycles,
        [essayWin.id]: 'frozen',
      });
    });
    clickWithPointer('essay', 21);
    state = useWindowStore.getState();
    expect(state.windows[essayWin.id].minimized).toBe(false);
    expect(state.focusStack[state.focusStack.length - 1]).toBe(essayWin.id);
    expect(state.lifecycles[essayWin.id]).toBe('focused');
  });

  it('意外失焦中断旧指针拖拽会话后，后续点击 Dock 图标仍可正常打开窗口', () => {
    appRegistry.register(makeApp('notes', { instanceMode: 'single' }));
    setDockPinned(['notes', 'files']);
    render(<Dock />);

    const notesBtn = dockButton('notes');
    const staleDown = new MouseEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: 100,
      clientY: 860,
    });
    Object.defineProperty(staleDown, 'pointerId', { value: 99 });
    Object.defineProperty(staleDown, 'pointerType', { value: 'mouse' });
    fireEvent(notesBtn, staleDown);

    // 模拟窗口失焦中断指针序列（无 pointerup）
    fireEvent(window, new Event('blur'));

    // 再次点击应顺利打开窗口
    fireEvent.click(notesBtn);
    expect(windowsOf('notes')).toHaveLength(1);
    const state = useWindowStore.getState();
    expect(state.focusStack[state.focusStack.length - 1]).toBe(windowsOf('notes')[0].id);
  });

  it('autohide 模式下点击 AI 桌面操控弹层内控件不收起 Dock，按 Escape 优先关闭弹层', async () => {
    appRegistry.register(makeApp('notes', { instanceMode: 'single' }));
    setDockPinned(['notes']);
    render(<Dock autohide />);

    // 先通过底缘热区呼出 Dock
    fireEvent.click(screen.getByTestId('wb-dock-hotzone'));
    const dock = screen.getByTestId('wb-dock');
    expect(dock).not.toHaveAttribute('data-hidden', 'true');

    // 点击「AI 桌面操控」打开 Portal 弹层
    const agentBtn = screen.getByTestId('wb-dock-agent-control-button');
    fireEvent.click(agentBtn);
    const dialog = await screen.findByRole('dialog', { name: 'AI 桌面操控' });
    expect(dialog).toBeInTheDocument();

    // 指针移出 Dock 移入弹层并点击弹层内按钮：Dock 必须保持展开不被误收起
    fireEvent.pointerLeave(dock);
    const expandBtn = screen.getByRole('button', { name: '全部能力' });
    fireEvent.pointerDown(expandBtn);
    fireEvent.click(expandBtn);
    expect(dock).not.toHaveAttribute('data-hidden', 'true');
    expect(screen.getByRole('button', { name: '收起' })).toBeInTheDocument();

    // 按 Escape 优先关闭弹层，而非吞掉事件只收起 Dock
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(dock).not.toHaveAttribute('data-hidden', 'true');
  });
});
