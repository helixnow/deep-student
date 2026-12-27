/**
 * L4 AppsPanel：打开 / 搜索 / 启动 / 关闭 / 焦点陷阱 / 网格方向键
 */
import React from 'react';
import { describe, it, expect, beforeEach, beforeAll, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(async () => [] as unknown),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import type { AppDefinition, AppWindowProps } from '../../core/types';
import { appRegistry } from '../../core/appRegistry';
import { useWindowStore } from '../../core/windowStore';
import { workbenchBus } from '../../core/workbenchBus';
import { AppsPanel, getGridColumnCount } from '../AppsPanel';
import {
  APPS_DOCK_TYPE_ID,
  closeAppsPanel,
  isAppsPanelOpen,
  openAppsPanel,
} from '../appsPanelStore';
import { Dock } from '../Dock';
import { setDockPinned } from '../DockPinnedStore';
import { useWorkbenchOverlay } from '../../core/shortcuts';
import { shortcutManager } from '@/command-palette';
import * as browserGates from '@/features/browser/gates';
import { resetEmbeddingReadinessForTests } from '@/hooks/useEmbeddingReadiness';
import zh from '@/locales/zh-CN/learningHub.json';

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

function windowsOf(typeId: string) {
  return Object.values(useWindowStore.getState().windows).filter((w) => w.typeId === typeId);
}

beforeAll(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  workbenchBus.setEnabled(true);
  appRegistry.register(makeApp('chat'));
  appRegistry.register(makeApp('files'));
  appRegistry.register(makeApp('pomodoro'));
  appRegistry.register(makeApp('skills'));
  appRegistry.register(makeApp('resource-preview', { showInLauncher: false }));
});

beforeEach(() => {
  resetStore();
  setDockPinned(['chat']);
  closeAppsPanel();
  invokeMock.mockReset();
  invokeMock.mockResolvedValue([]);
  resetEmbeddingReadinessForTests();
});

afterEach(() => {
  closeAppsPanel();
  vi.useRealTimers();
});

describe('appsPanelStore', () => {
  it('openAppsPanel / closeAppsPanel 切换开合', () => {
    expect(isAppsPanelOpen()).toBe(false);
    openAppsPanel();
    expect(isAppsPanelOpen()).toBe(true);
    closeAppsPanel();
    expect(isAppsPanelOpen()).toBe(false);
  });

  it('__apps__ 伪 typeId 未注册进 appRegistry', () => {
    expect(appRegistry.get(APPS_DOCK_TYPE_ID)).toBeUndefined();
    expect(appRegistry.list().some((a) => a.typeId === APPS_DOCK_TYPE_ID)).toBe(false);
  });
});

describe('AppsPanel', () => {
  it('reserves commands only in the owning desktop until close or unmount', () => {
    const panel = render(<div data-wb-desktop><AppsPanel /></div>);
    const desktop = panel.container.firstElementChild!;
    act(openAppsPanel);
    expect(desktop).toHaveAttribute('data-wb-launcher-active');
    act(closeAppsPanel);
    expect(desktop).not.toHaveAttribute('data-wb-launcher-active');
    expect(screen.getByTestId('wb-apps-panel')).toHaveAttribute('data-wb-apps-open', 'false');
    act(openAppsPanel);
    expect(desktop).toHaveAttribute('data-wb-launcher-active');
    panel.unmount();
    expect(desktop).not.toHaveAttribute('data-wb-launcher-active');
  });

  it('打开后仅列出可独立启动的 registry 应用', () => {
    render(<AppsPanel />);
    expect(screen.queryByTestId('wb-apps-panel')).toBeNull();

    act(() => {
      openAppsPanel();
    });

    expect(screen.getByTestId('wb-apps-panel')).toBeInTheDocument();
    expect(screen.getByTestId('wb-apps-item-chat')).toBeInTheDocument();
    expect(screen.getByTestId('wb-apps-item-files')).toBeInTheDocument();
    expect(screen.getByTestId('wb-apps-item-pomodoro')).toBeInTheDocument();
    expect(screen.getByTestId('wb-apps-item-skills')).toBeInTheDocument();
    expect(screen.queryByTestId('wb-apps-item-resource-preview')).toBeNull();
  });

  it('搜索不会暴露需要资源上下文的应用', () => {
    render(<AppsPanel />);
    act(() => openAppsPanel());

    fireEvent.change(screen.getByTestId('wb-apps-search'), {
      target: { value: 'resource-preview' },
    });

    expect(screen.queryByTestId('wb-apps-item-resource-preview')).toBeNull();
  });

  it('搜索过滤应用名 / typeId', () => {
    render(<AppsPanel />);
    act(() => {
      openAppsPanel();
    });

    const search = screen.getByTestId('wb-apps-search');
    fireEvent.change(search, { target: { value: 'pomo' } });

    expect(screen.getByTestId('wb-apps-item-pomodoro')).toBeInTheDocument();
    expect(screen.queryByTestId('wb-apps-item-chat')).toBeNull();
    expect(screen.queryByTestId('wb-apps-item-files')).toBeNull();
  });

  it('无匹配时显示空状态', async () => {
    render(<AppsPanel />);
    act(() => {
      openAppsPanel();
    });

    fireEvent.change(screen.getByTestId('wb-apps-search'), {
      target: { value: 'zzz-no-match' },
    });
    // ≥2 字符会触发内容检索防抖；本地无命中时先加载再空态
    await waitFor(() => {
      expect(screen.getByTestId('wb-apps-empty')).toBeInTheDocument();
    });
    expect(screen.getByTestId('wb-apps-empty')).toHaveAttribute('role', 'status');
    expect(screen.getByTestId('wb-apps-result-count')).toHaveAttribute('aria-live', 'polite');
  });

  it('在已有结果和零结果时提示 PDF 搜索范围，输入不足时不提示', async () => {
    invokeMock.mockImplementation(async (...args: unknown[]) =>
      args[0] === 'vfs_get_embedding_readiness' ? { ready: false } : []);
    render(<AppsPanel />);
    act(openAppsPanel);
    const input = screen.getByTestId('wb-apps-search');
    fireEvent.change(input, { target: { value: 'p' } });
    expect(screen.queryByText(zh.finder.searchCoverageMissing)).toBeNull();
    fireEvent.change(input, { target: { value: 'pomo' } });
    expect(await screen.findByText(zh.finder.searchCoverageMissing)).toBeVisible();
    expect(screen.getByTestId('wb-apps-item-pomodoro')).toBeVisible();
    fireEvent.change(input, { target: { value: 'no-hit-anywhere' } });
    expect(await screen.findByTestId('wb-apps-empty')).toHaveTextContent(zh.finder.searchCoverageMissing);
  });

  it('内容检索进行中显示 loading，并播报 aria-live 结果计数', async () => {
    invokeMock.mockImplementation(() => new Promise(() => undefined));

    render(<AppsPanel />);
    act(() => {
      openAppsPanel();
    });

    fireEvent.change(screen.getByTestId('wb-apps-search'), {
      target: { value: 'zz' },
    });

    await waitFor(() => {
      expect(screen.getByTestId('wb-apps-loading')).toBeInTheDocument();
    });
    expect(screen.getByTestId('wb-apps-loading')).toHaveAttribute('role', 'status');
    expect(screen.getByTestId('wb-apps-result-count')).toHaveAttribute('aria-live', 'polite');
    expect(screen.getByRole('dialog')).toHaveAttribute('aria-modal', 'true');
  });

  it('点击应用 → launch(reason: api) 并关闭面板', async () => {
    const launchSpy = vi.spyOn(workbenchBus, 'launch');
    render(<AppsPanel />);
    act(() => {
      openAppsPanel();
    });

    fireEvent.click(screen.getByTestId('wb-apps-item-pomodoro'));

    expect(launchSpy).toHaveBeenCalledWith({ typeId: 'pomodoro', reason: 'api' });
    expect(windowsOf('pomodoro')).toHaveLength(1);
    expect(isAppsPanelOpen()).toBe(false);

    await waitFor(() => {
      expect(screen.getByTestId('wb-apps-panel')).toHaveAttribute('data-wb-apps-open', 'false');
    });

    launchSpy.mockRestore();
  });

  it('Enter 启动当前选中项', () => {
    const launchSpy = vi.spyOn(workbenchBus, 'launch');
    render(<AppsPanel />);
    act(() => {
      openAppsPanel();
    });

    fireEvent.change(screen.getByTestId('wb-apps-search'), { target: { value: 'skills' } });
    fireEvent.keyDown(screen.getByTestId('wb-apps-panel'), { key: 'Enter' });

    expect(launchSpy).toHaveBeenCalledWith({ typeId: 'skills', reason: 'api' });
    expect(isAppsPanelOpen()).toBe(false);
    launchSpy.mockRestore();
  });

  it('Esc 关闭面板', () => {
    render(<AppsPanel />);
    act(() => {
      openAppsPanel();
    });
    expect(isAppsPanelOpen()).toBe(true);

    fireEvent.keyDown(screen.getByTestId('wb-apps-panel'), { key: 'Escape' });
    expect(isAppsPanelOpen()).toBe(false);
  });

  it('遮罩可点关闭：禁止 inert（fireEvent 会绕过命中测试）', async () => {
    const user = userEvent.setup();
    render(<AppsPanel />);
    act(() => {
      openAppsPanel();
    });
    expect(isAppsPanelOpen()).toBe(true);

    const backdrop = screen.getByTestId('wb-apps-backdrop');
    // inert 使节点退出命中测试，真机点空白关不掉且事件穿透下层。
    // 勿只靠 fireEvent.click：它不走 pointer hit-test，会绿测掩盖失败。
    expect(backdrop).not.toHaveAttribute('inert');
    expect((backdrop as HTMLElement & { inert?: boolean }).inert).not.toBe(true);
    expect(backdrop).toHaveAttribute('aria-hidden', 'true');

    await user.click(backdrop);
    expect(isAppsPanelOpen()).toBe(false);
  });

  it('视图按钮上的方向键不改变结果选择', () => {
    render(<AppsPanel />);
    act(() => openAppsPanel());
    const button = screen.getByTestId('wb-apps-view-list');
    act(() => button.focus());
    const selected = screen.getByRole('option', { selected: true });
    fireEvent.keyDown(button, { key: 'End' });
    fireEvent.keyDown(button, { key: 'ArrowDown' });
    expect(button).toHaveFocus();
    expect(selected).toHaveAttribute('aria-selected', 'true');
  });

  it('方向键移动已聚焦的结果，指针停在旧结果时保持键盘选择', () => {
    render(<AppsPanel />);
    act(() => openAppsPanel());
    fireEvent.click(screen.getByTestId('wb-apps-view-list'));
    const [first, second] = screen.getAllByRole('option');
    act(() => first.focus());
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    fireEvent.mouseMove(first);
    expect(second).toHaveFocus();
    expect(second).toHaveAttribute('aria-selected', 'true');
    expect(first).toHaveAttribute('aria-selected', 'false');
  });

  it('↑↓ 移动选中项', () => {
    render(<AppsPanel />);
    act(() => {
      openAppsPanel();
    });

    fireEvent.click(screen.getByTestId('wb-apps-view-list'));
    const root = screen.getByTestId('wb-apps-panel');
    fireEvent.keyDown(root, { key: 'Home' });
    const firstActive = root.querySelector('[data-wb-apps-active="true"]');
    expect(firstActive).toHaveAttribute('data-wb-apps-index', '0');

    fireEvent.keyDown(root, { key: 'ArrowDown' });
    const secondActive = root.querySelector('[data-wb-apps-active="true"]');
    expect(secondActive).toHaveAttribute('data-wb-apps-index', '1');

    fireEvent.keyDown(root, { key: 'ArrowUp' });
    expect(root.querySelector('[data-wb-apps-active="true"]')).toHaveAttribute(
      'data-wb-apps-index',
      '0',
    );
  });

  it('列表滚到静止指针下方时保持键盘选中项，移动指针后再切换', () => {
    render(<AppsPanel />);
    act(() => openAppsPanel());
    fireEvent.click(screen.getByTestId('wb-apps-view-list'));
    const search = screen.getByTestId('wb-apps-search');
    act(() => search.focus());
    const [first, second] = screen.getAllByRole('option');

    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.mouseEnter(first);
    expect(second).toHaveAttribute('aria-selected', 'true');
    expect(search).toHaveFocus();
    fireEvent.mouseMove(first);
    expect(first).toHaveAttribute('aria-selected', 'true');
    expect(search).toHaveFocus();
  });

  it('Tab 进入结果后方向键同步移动焦点，Enter 启动新选中的应用', async () => {
    const user = userEvent.setup();
    render(<AppsPanel />);
    act(() => openAppsPanel());
    fireEvent.click(screen.getByTestId('wb-apps-view-list'));
    const [, second, third] = screen.getAllByRole('option');
    act(() => second.focus());
    expect(second).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{ArrowDown}');
    expect(third).toHaveFocus();
    expect(third).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{Enter}');
    expect(windowsOf(third.dataset.testid!.replace('wb-apps-item-', ''))).toHaveLength(1);
  });

  it('网格视图 ←/→ 按 index ±1 移动选中项', () => {
    render(<AppsPanel />);
    act(() => {
      openAppsPanel();
    });

    const root = screen.getByTestId('wb-apps-panel');
    expect(screen.getByTestId('wb-apps-view-grid')).toHaveAttribute('aria-pressed', 'true');

    fireEvent.keyDown(root, { key: 'Home' });
    const first = root.querySelector('[data-wb-apps-active="true"]');
    expect(first).toHaveAttribute('data-wb-apps-index', '0');

    fireEvent.keyDown(root, { key: 'ArrowRight' });
    expect(root.querySelector('[data-wb-apps-active="true"]')).toHaveAttribute(
      'data-wb-apps-index',
      '1',
    );

    fireEvent.keyDown(root, { key: 'ArrowLeft' });
    expect(root.querySelector('[data-wb-apps-active="true"]')).toHaveAttribute(
      'data-wb-apps-index',
      '0',
    );
  });

  it('搜索框 Left/Right/Home/End 保留原生 caret 行为，不移动应用选中项', () => {
    render(<AppsPanel />);
    act(() => openAppsPanel());
    const search = screen.getByTestId('wb-apps-search');
    const root = screen.getByTestId('wb-apps-panel');
    fireEvent.change(search, { target: { value: 'a' } });
    const before = root.querySelector('[data-wb-apps-active="true"]')?.getAttribute(
      'data-wb-apps-index',
    );
    for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      search.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(root.querySelector('[data-wb-apps-active="true"]')).toHaveAttribute(
      'data-wb-apps-index',
      before,
    );
  });

  it('打开 Apps 面板会关闭同层 Workbench overlay', () => {
    useWorkbenchOverlay.getState().openCheatsheet({ sticky: true });
    expect(useWorkbenchOverlay.getState().cheatsheetOpen).toBe(true);
    act(() => openAppsPanel());
    expect(useWorkbenchOverlay.getState().cheatsheetOpen).toBe(false);
    expect(isAppsPanelOpen()).toBe(true);
  });

  it('列表视图忽略 ←/→，仅 ↑↓ 步进', () => {
    render(<AppsPanel />);
    act(() => {
      openAppsPanel();
    });

    fireEvent.click(screen.getByTestId('wb-apps-view-list'));
    const root = screen.getByTestId('wb-apps-panel');
    fireEvent.keyDown(root, { key: 'Home' });
    expect(root.querySelector('[data-wb-apps-active="true"]')).toHaveAttribute(
      'data-wb-apps-index',
      '0',
    );

    fireEvent.keyDown(root, { key: 'ArrowRight' });
    expect(root.querySelector('[data-wb-apps-active="true"]')).toHaveAttribute(
      'data-wb-apps-index',
      '0',
    );

    fireEvent.keyDown(root, { key: 'ArrowDown' });
    expect(root.querySelector('[data-wb-apps-active="true"]')).toHaveAttribute(
      'data-wb-apps-index',
      '1',
    );
  });

  it('Tab / Shift+Tab 在 dialog 内循环（焦点陷阱）', async () => {
    render(<AppsPanel />);
    act(() => {
      openAppsPanel();
    });

    const search = screen.getByTestId('wb-apps-search');
    await waitFor(() => {
      expect(search).toHaveFocus();
    });

    const dialog = search.closest('[role="dialog"]') as HTMLElement;
    const focusables = Array.from(
      dialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    );

    expect(focusables.length).toBeGreaterThan(1);
    const first = focusables[0];
    const last = focusables[focusables.length - 1];

    act(() => {
      last.focus();
    });
    expect(last).toHaveFocus();

    // capture 阶段监听：直接派发到 document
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

  it('关闭后面板归还打开前焦点', async () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'trigger';
    document.body.appendChild(trigger);
    trigger.focus();
    expect(trigger).toHaveFocus();

    render(<AppsPanel />);
    act(() => {
      openAppsPanel();
    });

    await waitFor(() => {
      expect(screen.getByTestId('wb-apps-search')).toHaveFocus();
    });

    act(() => {
      closeAppsPanel();
    });

    await waitFor(() => {
      expect(trigger).toHaveFocus();
    });

    trigger.remove();
  });

  it('getGridColumnCount 按首行 top 估算列数', () => {
    const list = document.createElement('div');
    const makeItem = (index: number, top: number, left: number) => {
      const el = document.createElement('button');
      el.setAttribute('data-wb-apps-index', String(index));
      el.getBoundingClientRect = () =>
        ({
          top,
          left,
          bottom: top + 40,
          right: left + 96,
          width: 96,
          height: 40,
          x: left,
          y: top,
          toJSON: () => ({}),
        }) as DOMRect;
      list.appendChild(el);
    };
    // 2 列 × 2 行
    makeItem(0, 0, 0);
    makeItem(1, 0, 100);
    makeItem(2, 50, 0);
    makeItem(3, 50, 100);
    expect(getGridColumnCount(list)).toBe(2);
    expect(getGridColumnCount(null)).toBe(1);
  });
});

describe('Dock Apps 入口', () => {
  it('右侧固定按钮打开面板，不冒充普通 app', () => {
    render(
      <>
        <Dock />
        <AppsPanel />
      </>,
    );

    const btn = screen.getByTestId('wb-dock-apps-button');
    expect(btn).toHaveAttribute('data-type-id', APPS_DOCK_TYPE_ID);
    expect(appRegistry.get(APPS_DOCK_TYPE_ID)).toBeUndefined();

    fireEvent.click(btn);
    expect(isAppsPanelOpen()).toBe(true);
    expect(screen.getByTestId('wb-apps-panel')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// 统一搜索（应用 + 命令）：命令面板 Provider 以可替换 mock 注入
// ---------------------------------------------------------------------------

const { commandPaletteMock } = vi.hoisted(() => ({
  commandPaletteMock: {
    current: null as null | {
      searchCommands: (query: string) => unknown[];
      executeCommand: (id: string) => Promise<void>;
    },
  },
}));

vi.mock('@/command-palette/CommandPaletteProvider', () => ({
  useCommandPaletteSafe: () => commandPaletteMock.current,
}));

describe('统一搜索（应用 + 命令）', () => {
  const navCommand = {
    id: 'nav.goto.skills-management',
    name: '跳转到技能管理',
    description: 'MCP 技能与工具管理',
    category: 'navigation' as const,
    shortcut: 'mod+2',
    execute: () => undefined,
  };

  beforeEach(() => {
    commandPaletteMock.current = null;
  });

  it('无 Provider 时退化为仅应用搜索', async () => {
    render(<AppsPanel />);
    act(() => openAppsPanel());
    const input = await screen.findByTestId('wb-apps-search');
    fireEvent.change(input, { target: { value: 'chat' } });
    expect(screen.queryByText('命令')).not.toBeInTheDocument();
    expect(screen.getByTestId('wb-apps-item-chat')).toBeInTheDocument();
  });

  it('命令搜索结果使用当前自定义快捷键，覆盖命令声明的默认值', async () => {
    commandPaletteMock.current = {
      searchCommands: () => [navCommand],
      executeCommand: vi.fn(),
    };
    try {
      expect(shortcutManager.setShortcut(navCommand.id, 'f8')).toBeNull();
      render(<AppsPanel />);
      act(() => openAppsPanel());
      fireEvent.change(await screen.findByTestId('wb-apps-search'), { target: { value: '技能' } });
      const row = screen.getByTestId('wb-apps-command-nav.goto.skills-management');
      expect(row.querySelector('kbd')).toHaveTextContent('F8');
    } finally {
      shortcutManager.resetShortcut(navCommand.id);
    }
  });

  it('搜索时同时命中应用与命令并分区展示；点击命令执行并关闭', async () => {
    const executeCommand = vi.fn(async () => undefined);
    commandPaletteMock.current = {
      searchCommands: (q: string) => (q.includes('技能') ? [navCommand] : []),
      executeCommand,
    };
    render(<AppsPanel />);
    act(() => openAppsPanel());

    const input = await screen.findByTestId('wb-apps-search');
    fireEvent.change(input, { target: { value: '技能' } });

    // 应用区（测试应用名均为 key 串，无「技能」命中）不出现；命令区出现
    expect(screen.queryByText('应用')).not.toBeInTheDocument();
    expect(screen.getByText('命令')).toBeInTheDocument();
    const row = screen.getByTestId('wb-apps-command-nav.goto.skills-management');
    expect(row).toHaveTextContent('跳转到技能管理');
    expect(row).toHaveTextContent('MCP 技能与工具管理');

    fireEvent.click(row);
    expect(executeCommand).toHaveBeenCalledWith('nav.goto.skills-management');
    expect(isAppsPanelOpen()).toBe(false);
  });

  it('应用命中与命令命中同时存在时应用在前；Enter 执行当前选中命令', async () => {
    const executeCommand = vi.fn(async () => undefined);
    commandPaletteMock.current = {
      searchCommands: () => [navCommand],
      executeCommand,
    };
    render(<AppsPanel />);
    act(() => openAppsPanel());

    const input = await screen.findByTestId('wb-apps-search');
    // 「chat」命中测试应用 chat，同时命令 mock 恒返回 1 条 → 扁平序列 [chat, command]
    fireEvent.change(input, { target: { value: 'chat' } });
    expect(screen.getByText('应用')).toBeInTheDocument();
    expect(screen.getByText('命令')).toBeInTheDocument();

    // ↓ 移到命令项（扁平序列 [chat, command]），Enter 执行
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(executeCommand).toHaveBeenCalledWith('nav.goto.skills-management');
    expect(isAppsPanelOpen()).toBe(false);
  });

  it('过滤自我指涉的「打开命令面板」命令', async () => {
    commandPaletteMock.current = {
      searchCommands: () => [
        { id: 'global.command-palette', name: '打开命令面板', category: 'global' as const, execute: () => undefined },
        navCommand,
      ],
      executeCommand: vi.fn(async () => undefined),
    };
    render(<AppsPanel />);
    act(() => openAppsPanel());
    const input = await screen.findByTestId('wb-apps-search');
    fireEvent.change(input, { target: { value: '任意关键词' } });
    expect(screen.queryByTestId('wb-apps-command-global.command-palette')).not.toBeInTheDocument();
    expect(screen.getByTestId('wb-apps-command-nav.goto.skills-management')).toBeInTheDocument();
  });
});


describe('AppsPanel browser availability updates', () => {
  const available = {
    workbenchModeEnabled: true, browserEnabled: true,
    featureFlagEnabled: true, open: true, closeMessage: null,
  };
  const unavailable = { ...available, open: false, featureFlagEnabled: false };

  beforeEach(() => {
    appRegistry.register(makeApp('browser'));
    vi.spyOn(browserGates, 'resolveBrowserLaunchability').mockResolvedValue(available);
  });

  afterEach(() => {
    vi.mocked(browserGates.resolveBrowserLaunchability).mockRestore();
  });

  it('updates the browser entry when settings change while the panel remains open', async () => {
    render(<AppsPanel />);
    act(() => openAppsPanel());
    await screen.findByTestId('wb-apps-item-browser');
    vi.mocked(browserGates.resolveBrowserLaunchability).mockResolvedValue(unavailable);
    act(() => window.dispatchEvent(new CustomEvent('workbench:settings-changed')));
    await waitFor(() => expect(screen.queryByTestId('wb-apps-item-browser')).toBeNull());
    vi.mocked(browserGates.resolveBrowserLaunchability).mockResolvedValue(available);
    act(() => window.dispatchEvent(new CustomEvent('workbench:mode-changed')));
    await screen.findByTestId('wb-apps-item-browser');
  });

  it('ignores an older availability response after a newer gate change', async () => {
    render(<AppsPanel />);
    act(() => openAppsPanel());
    await screen.findByTestId('wb-apps-item-browser');
    let resolveOld!: (value: typeof available) => void;
    vi.mocked(browserGates.resolveBrowserLaunchability)
      .mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }))
      .mockResolvedValueOnce(unavailable);
    act(() => window.dispatchEvent(new CustomEvent('workbench:settings-changed')));
    act(() => window.dispatchEvent(new CustomEvent('workbench:settings-changed')));
    await act(async () => { resolveOld(available); });
    expect(screen.queryByTestId('wb-apps-item-browser')).toBeNull();
  });

  it('hides the entry when availability cannot be refreshed on focus', async () => {
    render(<AppsPanel />);
    act(() => openAppsPanel());
    await screen.findByTestId('wb-apps-item-browser');
    vi.mocked(browserGates.resolveBrowserLaunchability).mockRejectedValueOnce(new Error('offline'));
    act(() => window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(screen.queryByTestId('wb-apps-item-browser')).toBeNull());
  });

  it('keeps browser entry discoverable when feature flag is enabled but user toggle is not yet activated', async () => {
    vi.mocked(browserGates.resolveBrowserLaunchability).mockResolvedValueOnce({
      ...available,
      browserEnabled: false,
      open: false,
      featureFlagEnabled: true,
    });
    render(<AppsPanel />);
    act(() => openAppsPanel());
    await screen.findByTestId('wb-apps-item-browser');
  });
});

describe('AppsPanel closed backdrop inertness (S5-14)', () => {
  it('forces closed root and backdrop to pointer-events: none and visibility: hidden in AppsPanel.css', () => {
    const { readFileSync } = require('node:fs') as typeof import('node:fs');
    const { resolve } = require('node:path') as typeof import('node:path');
    const css = readFileSync(resolve(__dirname, '../AppsPanel.css'), 'utf8');
    expect(css).toContain(".wb-apps-root[data-wb-apps-open='false']");
    expect(css).toContain(".wb-apps-root[data-wb-apps-open='false'] .wb-apps-backdrop");
    expect(css).toMatch(/\.wb-apps-root\[data-wb-apps-open='false'\]\s*\.wb-apps-backdrop\s*\{[^}]*pointer-events:\s*none;/);
    expect(css).toMatch(/\.wb-apps-root\[data-wb-apps-open='false'\]\s*\.wb-apps-backdrop\s*\{[^}]*visibility:\s*hidden;/);
  });
});

describe('AppsPanel foreground focus above Settings (S4-12)', () => {
  it('focuses the search input reliably after rendered mounts and applies modal stacking z-index', async () => {
    const settingsBtn = document.createElement('button');
    settingsBtn.textContent = 'Settings control';
    document.body.appendChild(settingsBtn);
    settingsBtn.focus();

    render(<AppsPanel />);
    act(() => openAppsPanel());

    const root = screen.getByTestId('wb-apps-panel');
    expect(root.style.zIndex).toContain('--wb-z-modal');
    const searchInput = await screen.findByTestId('wb-apps-search');
    await waitFor(() => {
      expect(document.activeElement).toBe(searchInput);
    });
    settingsBtn.remove();
  });
});

describe('AppsPanel Sandbox discovery (S3-08)', () => {
  const sandboxDef = makeApp('sandbox', {
    nameKey: 'workbench:apps.sandbox',
    instanceMode: 'single',
    showInLauncher: false,
  });

  beforeEach(() => {
    appRegistry.register(sandboxDef);
  });

  afterEach(() => {
    appRegistry.unregister('sandbox', sandboxDef);
  });

  it('keeps All Apps browse grid clean while exposing Sandbox in search without leaking resource-bound hidden apps', () => {
    const launchSpy = vi.spyOn(workbenchBus, 'launch');
    render(<AppsPanel />);
    act(() => openAppsPanel());

    // 浏览态：主列表 #wb-apps-listbox 严格遵循 showInLauncher: false，不额外堆叠「工作台工具」区块
    const primaryListbox = document.querySelector('#wb-apps-listbox')!;
    expect(primaryListbox.querySelector('[data-testid="wb-apps-item-sandbox"]')).toBeNull();
    expect(screen.queryByTestId('wb-apps-tools-section')).toBeNull();
    expect(screen.queryByTestId('wb-apps-item-sandbox')).toBeNull();
    expect(screen.queryByTestId('wb-apps-item-resource-preview')).toBeNull();

    // 搜索态：按名称 / typeId 检索均可命中沙箱并 Enter 启动
    const search = screen.getByTestId('wb-apps-search');
    fireEvent.change(search, { target: { value: 'sandbox' } });
    expect(screen.getByTestId('wb-apps-item-sandbox')).toBeInTheDocument();

    fireEvent.keyDown(screen.getByTestId('wb-apps-panel'), { key: 'Enter' });
    expect(launchSpy).toHaveBeenCalledWith({ typeId: 'sandbox', reason: 'api' });
    expect(isAppsPanelOpen()).toBe(false);
    launchSpy.mockRestore();
  });
});

describe('AppsPanel backdrop recovery and bottom-row clearance (G02/U06/SOTA07)', () => {
  it('closes AppsPanel on Escape even when focus has moved outside wb-apps-panel', async () => {
    const outsideButton = document.createElement('button');
    outsideButton.textContent = 'MenuBar Settings';
    document.body.appendChild(outsideButton);

    try {
      render(<AppsPanel />);
      act(() => openAppsPanel());
      expect(isAppsPanelOpen()).toBe(true);

      act(() => {
        outsideButton.focus();
      });
      expect(document.activeElement).toBe(outsideButton);

      // IME composing Escape must not close the panel
      const composingEvent = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
        isComposing: true,
      });
      act(() => {
        outsideButton.dispatchEvent(composingEvent);
      });
      expect(isAppsPanelOpen()).toBe(true);

      // Non-composing Escape outside the dialog closes AppsPanel via document capture listener
      const escapeEvent = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        outsideButton.dispatchEvent(escapeEvent);
      });
      expect(escapeEvent.defaultPrevented).toBe(true);
      expect(isAppsPanelOpen()).toBe(false);
    } finally {
      outsideButton.remove();
    }
  });

  it('auto-closes AppsPanel without stealing focus when a window opens or top focus changes', async () => {
    const prevTrigger = document.createElement('button');
    prevTrigger.textContent = 'Previous trigger';
    const launchedWindowControl = document.createElement('button');
    launchedWindowControl.textContent = 'Launched window control';
    document.body.append(prevTrigger, launchedWindowControl);

    try {
      prevTrigger.focus();
      expect(document.activeElement).toBe(prevTrigger);

      render(<AppsPanel />);
      act(() => openAppsPanel());
      await waitFor(() => {
        expect(screen.getByTestId('wb-apps-search')).toHaveFocus();
      });

      // Launching a window externally via workbenchBus closes AppsPanel and skips focus return
      act(() => {
        launchedWindowControl.focus();
        workbenchBus.launch({ typeId: 'pomodoro', reason: 'api' });
      });
      expect(isAppsPanelOpen()).toBe(false);
      expect(document.activeElement).toBe(launchedWindowControl);

      // Focusing a different existing window while AppsPanel is open also closes without stealing focus
      let winA = '';
      act(() => {
        winA = useWindowStore.getState().openWindow({ typeId: 'chat' });
        useWindowStore.getState().openWindow({ typeId: 'files' });
      });

      prevTrigger.focus();
      act(() => openAppsPanel());
      await waitFor(() => {
        expect(screen.getByTestId('wb-apps-search')).toHaveFocus();
      });

      act(() => {
        launchedWindowControl.focus();
        useWindowStore.getState().focusWindow(winA);
      });
      expect(isAppsPanelOpen()).toBe(false);
      expect(document.activeElement).toBe(launchedWindowControl);
    } finally {
      prevTrigger.remove();
      launchedWindowControl.remove();
    }
  });

  it('gives .wb-apps-body-viewport extra bottom clearance so Workspace Tools tiles clear the footer', () => {
    const { readFileSync } = require('node:fs') as typeof import('node:fs');
    const { resolve } = require('node:path') as typeof import('node:path');
    const css = readFileSync(resolve(__dirname, '../AppsPanel.css'), 'utf8');
    expect(css).toContain('padding: 4px 12px calc(36px + var(--wb-dock-clearance, 0px));');
  });
});
