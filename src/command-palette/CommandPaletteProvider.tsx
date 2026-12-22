/**
 * 命令面板 Context Provider
 * 管理命令面板的全局状态和依赖注入
 *
 * 快捷键架构说明：
 * - 本组件是全局快捷键的 **最终处理层**，注册在 window 上
 * - 组件级快捷键应注册在 document 上并调用 e.stopPropagation()
 * - 自定义快捷键通过 shortcutManager 管理，resolveEffectiveShortcut 统一查询
 */

import React, {
  createContext,
  useContext,
  useState,
  useCallback,
  useMemo,
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { registerEventEntries, useEventRegistry } from '@/hooks/useEventRegistry';
import { emit } from '@tauri-apps/api/event';
import { readShellPlatform } from '@/ui-kernel/services/shell-platform';
import { MENU_COMMAND_PALETTE_EVENT, menuAccelerator } from '@/menu';
import type { CurrentView } from '@/types/navigation';
import {
  getWorkbenchHostBridge,
  isWorkbenchHostEnabled,
  launchWorkbenchApp,
  openWorkbenchAppsPanel,
  toggleWorkbenchAppsPanel,
  useFocusedWorkbenchAppTypeId,
} from '@/shared/workbenchHost';
import type { CommandView, DependencyResolver, Command } from './registry/types';
import { commandRegistry } from './registry/commandRegistry';
import { shortcutManager } from './registry/shortcutManager';
import { normalizeShortcut, buildShortcutString, isPaletteShortcutBlocked, isTextEditingShortcut } from './registry/shortcutUtils';
import { CrepeCommandPaletteContext } from '@/components/crepe/commandPaletteContext';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { APP_EVENTS, dispatchAppEvent } from '@/events';

export const WORKBENCH_OPEN_APPS_PANEL_EVENT = 'workbench:open-apps-panel';
export const WORKBENCH_TOGGLE_APPS_PANEL_EVENT = 'workbench:toggle-apps-panel';

export type GlobalPaletteHandledKeyboardEvent = KeyboardEvent & {
  __dsCommandPaletteHandled?: boolean;
};

interface CommandPaletteContextValue {
  /** 是否打开 */
  isOpen: boolean;
  /** 打开命令面板 */
  open: () => void;
  /** 打开仅检索会话的命令面板 */
  openSessionSearch: () => void;
  /** 关闭命令面板 */
  close: () => void;
  /** 切换命令面板 */
  toggle: () => void;
  /** 执行命令 */
  executeCommand: (id: string) => Promise<boolean>;
  /** 注册、卸载和改绑均需刷新已打开的搜索、收藏和历史。 */
  indexVersion: number;
  /** 搜索命令 */
  searchCommands: (query: string) => Command[];
  /** 依赖解析器 */
  deps: DependencyResolver;
  /** 当前视图（快照值，可能滞后于最新切换；优先使用 getCurrentView()） */
  currentView: CommandView;
  /** 当前面板是否只展示会话检索结果 */
  sessionSearchOnly: boolean;
  /** 获取最新视图（ref-based，始终返回最新值） */
  getCurrentView: () => CommandView;
}

const CommandPaletteContext = createContext<CommandPaletteContextValue | null>(null);

// ==================== Provider Props ====================

interface CommandPaletteProviderProps {
  children: ReactNode;
  /** 当前视图 */
  currentView: CurrentView;
  /** Workbench replaces the legacy view layer and has its own command scope. */
  workbenchActive?: boolean;
  /** 导航函数 */
  navigate: (view: CurrentView, params?: Record<string, unknown>) => void;
  /** 切换主题 */
  toggleTheme: () => void;
  /** 是否暗色模式 */
  isDarkMode: boolean;
  /** 切换语言 */
  switchLanguage: (lang: 'zh-CN' | 'en-US') => void;
}

// The regular keyboard pipeline deliberately ignores events owned by rich
// editors. After the link command has declined, invoke the existing menu intent
// directly. A synthetic window keydown has no Node target and loses this context.
function requestCommandPalette(): boolean {
  if (typeof window === 'undefined' || shortcutManager.isRecording() ||
      shortcutManager.hasCustomShortcut('global.command-palette') ||
      document.activeElement?.closest('[inert], [aria-modal="true"], dialog[open]')) return false;
  window.dispatchEvent(new CustomEvent(MENU_COMMAND_PALETTE_EVENT));
  return true;
}

// ==================== Provider 组件 ====================

export function CommandPaletteProvider({
  children,
  currentView,
  workbenchActive = false,
  navigate,
  toggleTheme,
  isDarkMode,
  switchLanguage,
}: CommandPaletteProviderProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [sessionSearchOnly, setSessionSearchOnly] = useState(false);
  const { t, i18n } = useTranslation();

  const focusedWorkbenchAppTypeId = useFocusedWorkbenchAppTypeId(workbenchActive);
  const commandView: CommandView = workbenchActive ? 'workbench' : currentView;

  // 🚀 用 ref 持有 command view，避免执行路径读取过期的 legacy 视图。
  const currentViewRef = useRef<CommandView>(commandView);
  currentViewRef.current = commandView;

  // OS 模式（workbench）：独立命令面板退役，所有「打开命令面板」的入口
  // （⌘K、顶栏搜索钮、命令内 openCommandPalette）统一改道到全部应用面板
  // （Spotlight：应用 / 命令 / 学习资源 / 聊天）。legacy 壳行为不变。
  const open = useCallback(() => {
    if (workbenchActive) {
      if (getWorkbenchHostBridge()) {
        openWorkbenchAppsPanel();
      } else {
        window.dispatchEvent(new CustomEvent(WORKBENCH_OPEN_APPS_PANEL_EVENT));
      }
      return;
    }
    setSessionSearchOnly(false);
    setIsOpen(true);
  }, [workbenchActive]);
  useEventRegistry([{ target: 'window', type: MENU_COMMAND_PALETTE_EVENT, listener: open }], [open]);

  const openSessionSearch = useCallback(() => {
    if (workbenchActive) {
      if (getWorkbenchHostBridge()) {
        openWorkbenchAppsPanel();
      } else {
        window.dispatchEvent(new CustomEvent(WORKBENCH_OPEN_APPS_PANEL_EVENT));
      }
      return;
    }
    setSessionSearchOnly(true);
    setIsOpen(true);
  }, [workbenchActive]);
  const close = useCallback(() => setIsOpen(false), []);
  // 两套壳共享同一个 Provider，切到工作台时让出焦点，返回时不复活旧搜索。
  useLayoutEffect(() => {
    if (workbenchActive) close();
  }, [workbenchActive, close]);

  const toggle = useCallback(() => {
    if (workbenchActive) {
      if (getWorkbenchHostBridge()) {
        toggleWorkbenchAppsPanel();
      } else {
        window.dispatchEvent(new CustomEvent(WORKBENCH_TOGGLE_APPS_PANEL_EVENT));
      }
      return;
    }
    // A global shortcut after closing the sidebar's search opens all scopes.
    setSessionSearchOnly(false);
    setIsOpen((prev) => !prev);
  }, [workbenchActive]);

  // 注册会触发索引刷新。只在实际译文变化时重建命令，避免 t 的引用变化引起重复注册。
  const isEn = i18n.language.toLowerCase().startsWith('en');
  const tileLeft = workbenchActive ? t('workbench:shortcuts.tileLeft', isEn ? 'Tile to left half' : '平铺到左半屏') : '';
  const tileRight = workbenchActive ? t('workbench:shortcuts.tileRight', isEn ? 'Tile to right half' : '平铺到右半屏') : '';
  const restoreFloating = workbenchActive ? t('workbench:shortcuts.restoreFloating', isEn ? 'Restore floating window layout' : '恢复浮动窗口排布') : '';
  const expose = workbenchActive ? t('workbench:shortcuts.exposeOverview', isEn ? 'Multi-window overview' : '多窗俯瞰') : '';
  useEffect(() => {
    if (!workbenchActive) return undefined;
    const dispatchWindowCmd = (action: 'tileLeft' | 'tileRight' | 'restoreFloating' | 'expose') => {
      window.dispatchEvent(
        new CustomEvent('workbench:window-command', { detail: { action } }),
      );
    };
    const unregister = commandRegistry.registerAll([
      {
        id: 'workbench.tile-left',
        name: tileLeft,
        description: isEn ? 'Tile focused window to left half of desktop' : '将当前焦点窗口平铺到左半屏',
        category: 'global',
        keywords: ['平铺', '左半屏', '分屏', 'split', 'tile', 'left', 'tileLeft'],
        visibleInViews: ['workbench'],
        priority: 85,
        execute: () => dispatchWindowCmd('tileLeft'),
      },
      {
        id: 'workbench.tile-right',
        name: tileRight,
        description: isEn ? 'Tile focused window to right half of desktop' : '将当前焦点窗口平铺到右半屏',
        category: 'global',
        keywords: ['平铺', '右半屏', '分屏', 'split', 'tile', 'right', 'tileRight'],
        visibleInViews: ['workbench'],
        priority: 84,
        execute: () => dispatchWindowCmd('tileRight'),
      },
      {
        id: 'workbench.restore-floating',
        name: restoreFloating,
        description: isEn ? 'Restore tiled or maximized windows to floating mode' : '将平铺或最大化窗口恢复为浮动窗口排布',
        category: 'global',
        keywords: ['恢复', '浮动', '取消平铺', '平铺', '取消分屏', 'restore', 'floating', 'split', 'tile', 'unsplit', 'restoreFloating'],
        visibleInViews: ['workbench'],
        priority: 83,
        execute: () => dispatchWindowCmd('restoreFloating'),
      },
      {
        id: 'workbench.expose',
        name: expose,
        description: isEn ? 'Show all open windows in overview' : '在多窗俯瞰视图中概览全部打开的窗口',
        category: 'global',
        keywords: ['多窗俯瞰', '窗口俯瞰', '俯瞰', '平铺', 'expose', 'overview', 'windows', 'split'],
        visibleInViews: ['workbench'],
        priority: 82,
        execute: () => dispatchWindowCmd('expose'),
      },
    ]);
    return unregister;
  }, [workbenchActive, isEn, tileLeft, tileRight, restoreFloating, expose]);

  const commandPaletteNavigate = useCallback((view: CurrentView, params?: Record<string, unknown>) => {
    if (workbenchActive && isWorkbenchHostEnabled()) {
      const workbenchTypeByView: Partial<Record<CurrentView, string>> = {
        'chat-v2': 'chat',
        'skills-management': 'skills',
        media: 'media',
        flashcards: 'flashcards',
        'task-dashboard': 'taskDashboard',
        todo: 'todo',
        'learning-hub': 'files',
        'pdf-reader': 'files',
        'template-management': 'templates',
        'sandbox-workbench': 'sandbox',
        settings: 'settings',
      };
      if (view === 'dashboard' || view === 'data-management') {
        dispatchAppEvent(APP_EVENTS.SETTINGS_NAVIGATE_TAB, { tab: 'data-governance' });
        return;
      }
      const mappedTypeId = workbenchTypeByView[view];
      if (mappedTypeId) {
        launchWorkbenchApp({ typeId: mappedTypeId, reason: 'command' });
        return;
      }
    }
    navigate(view, params);
  }, [navigate, workbenchActive]);

  const deps = useMemo<DependencyResolver>(() => ({
    navigate: commandPaletteNavigate,
    getCurrentView: () => currentViewRef.current,
    // 同一事件中切窗后，React 可能还没提交下一帧。执行和快捷键解析都读实时焦点。
    getFocusedWorkbenchAppTypeId: () => currentViewRef.current === 'workbench'
      ? getWorkbenchHostBridge()?.focusedAppTypeId() ?? null
      : null,
    t,
    showNotification: showGlobalNotification,
    toggleTheme,
    isDarkMode: () => isDarkMode,
    switchLanguage,
    getCurrentLanguage: () => i18n.language,
    openCommandPalette: open,
    closeCommandPalette: close,
  }), [
    commandPaletteNavigate,
    t,
    toggleTheme,
    isDarkMode,
    switchLanguage,
    i18n.language,
    open,
    close,
  ]);
  
  // 面板自己决定是否仍需关闭，旧操作的异步回调不能关掉下一次搜索。
  const executeCommand = useCallback(async (id: string) => {
    try {
      return await commandRegistry.tryExecute(id, deps);
    } catch (error: unknown) {
      console.error('[CommandPalette] 命令执行失败:', error);
      return false;
    }
  }, [deps]);
  
  // 聚焦应用改变时刷新工作台缓存的搜索结果。实际执行仍查询实时焦点。
  const searchCommands = useCallback((query: string) => {
    void focusedWorkbenchAppTypeId;
    return commandRegistry.search(query, currentViewRef.current, deps);
  }, [deps, focusedWorkbenchAppTypeId]);
  
  // ==================== 快捷键缓存索引 ====================

  // 版本号：shortcutManager 或 commandRegistry 变更时递增，触发索引重建
  const [indexVersion, setIndexVersion] = useState(0);

  useLayoutEffect(() => {
    const bump = () => setIndexVersion((version) => version + 1);
    const unsub1 = shortcutManager.subscribe(bump);
    const unsub2 = commandRegistry.subscribe(bump);
    return () => { unsub1(); unsub2(); };
  }, []);

  useEffect(() => {
    if (readShellPlatform()?.os !== 'macos') return;
    const accelerators = {
      command_palette: menuAccelerator(shortcutManager.getShortcut('global.command-palette')),
      preferences: menuAccelerator(shortcutManager.getShortcut('nav.goto.settings')),
      new_session: menuAccelerator(shortcutManager.getShortcut('chat.new-session')),
      toggle_sidebar: menuAccelerator(shortcutManager.getShortcut('chat.toggle-sidebar')),
    };
    void emit('menu://configure', { accelerators })
      .catch((error) => console.warn('[menu-bridge] shortcut sync failed', error));
  }, [indexVersion]);

  /**
   * 缓存索引：normalizedShortcut → Command[]
   *
   * 仅在命令注册 / 自定义快捷键变更时重建（约 100 条命令），
   * 每次按键只需 Map.get O(1) + 小数组 filter（通常 1-3 条候选）。
   */
  const effectiveShortcutIndex = useMemo(() => {
    const index = new Map<string, Command[]>();
    const allCommands = commandRegistry.getAll();

    for (const cmd of allCommands) {
      const effective = shortcutManager.getShortcut(cmd.id);
      if (!effective) continue;

      const normalized = normalizeShortcut(effective);
      let list = index.get(normalized);
      if (!list) {
        list = [];
        index.set(normalized, list);
      }
      list.push(cmd);
    }

    return index;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [indexVersion]);

  /**
   * 从缓存索引中解析有效快捷键 → 命令。
   * 尊重视图范围和 isEnabled，取最高优先级。
   */
  const resolveEffectiveShortcut = useCallback(
    (normalized: string, view: CommandView, d: DependencyResolver): Command | undefined => {
      const candidates = effectiveShortcutIndex.get(normalized);
      if (!candidates || candidates.length === 0) return undefined;

      let best: Command | undefined;
      let bestPriority = -Infinity;

      for (const cmd of candidates) {
        // 索引重建前，旧快捷键不能命中刚刚替换、卸载或改绑的命令。
        if (commandRegistry.getById(cmd.id) !== cmd
          || normalizeShortcut(shortcutManager.getShortcut(cmd.id) ?? '') !== normalized) continue;
        // 视图检查
        if (cmd.visibleInViews && cmd.visibleInViews.length > 0) {
          if (!cmd.visibleInViews.includes(view)) continue;
        }
        // 启用检查
        if (cmd.isEnabled && !cmd.isEnabled(d)) continue;

        const p = cmd.priority ?? 0;
        if (p > bestPriority) {
          bestPriority = p;
          best = cmd;
        }
      }

      return best;
    },
    [effectiveShortcutIndex],
  );

  // ==================== 全局快捷键监听 ====================

  const keydownStateRef = useRef({
    isOpen,
    toggle,
    commandView,
    deps,
    resolveEffectiveShortcut,
  });
  keydownStateRef.current = {
    isOpen,
    toggle,
    commandView,
    deps,
    resolveEffectiveShortcut,
  };

  useEffect(() => {
    // 只在捕获阶段保留命令面板入口（设置窗可能会停止所有键盘事件的冒泡）。
    const handleToggle = (e: GlobalPaletteHandledKeyboardEvent) => {
      if (e.__dsCommandPaletteHandled || e.defaultPrevented || shortcutManager.isRecording()) return;
      const { toggle: currentToggle, commandView: view, deps: activeDeps, resolveEffectiveShortcut: resolve } = keydownStateRef.current;
      if (shortcutManager.hasCustomShortcut('global.command-palette')) {
        const shortcut = buildShortcutString(e);
        if (!shortcut || resolve(normalizeShortcut(shortcut), view, activeDeps)?.id !== 'global.command-palette') return;
      } else if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey
        || (e.key.toLowerCase() !== 'k' && e.code !== 'KeyK')) {
        return;
      }
      if (isPaletteShortcutBlocked(e)) return;
      e.__dsCommandPaletteHandled = true;
      e.preventDefault();
      e.stopPropagation();
      currentToggle();
    };

    // 其余命令最后处理。编辑器和局部控件可以 preventDefault 或 stopPropagation。
    const handleShortcut = (e: GlobalPaletteHandledKeyboardEvent) => {
      const { isOpen: currentOpen, commandView: view, deps: activeDeps, resolveEffectiveShortcut: resolve } = keydownStateRef.current;
      if (currentOpen || e.defaultPrevented || e.__dsCommandPaletteHandled || shortcutManager.isRecording()) return;
      const shortcut = buildShortcutString(e);
      if (!shortcut || e.isComposing || e.keyCode === 229) return;
      const target = e.composedPath?.()[0] ?? e.target;
      const element = target instanceof Element ? target : document.activeElement;
      if (element?.closest('[aria-modal="true"], dialog[open], [inert]')) return;
      if (isTextEditingShortcut(e, element)) return;

      const command = resolve(normalizeShortcut(shortcut), view, activeDeps);
      if (!command || command.id === 'global.command-palette') return;
      e.preventDefault();
      if (!e.repeat) void commandRegistry.execute(command.id, activeDeps).catch(console.error);
    };

    return registerEventEntries([
      { target: 'window', type: 'keydown', listener: handleToggle as EventListener, options: true },
      { target: 'window', type: 'keydown', listener: handleShortcut as EventListener },
    ]);
  }, []);
  
  // 🚀 getCurrentView getter 替代直接暴露 currentView，使 contextValue 不随视图切换重建
  const getCurrentView = useCallback(() => currentViewRef.current, []);

  const contextValue = useMemo<CommandPaletteContextValue>(() => ({
    isOpen,
    open,
    openSessionSearch,
    close,
    toggle,
    executeCommand,
    indexVersion,
    searchCommands,
    deps,
    currentView: commandView,
    sessionSearchOnly,
    getCurrentView,
  }), [isOpen, open, openSessionSearch, close, toggle, executeCommand, indexVersion, searchCommands, deps, commandView, sessionSearchOnly, getCurrentView]);
  
  return (
    <CommandPaletteContext.Provider value={contextValue}>
      <CrepeCommandPaletteContext.Provider value={requestCommandPalette}>
        {children}
      </CrepeCommandPaletteContext.Provider>
    </CommandPaletteContext.Provider>
  );
}

// ==================== Hook ====================

function subscribeCommandShortcut(onChange: () => void) {
  const stopShortcuts = shortcutManager.subscribe(onChange);
  const stopCommands = commandRegistry.subscribe(onChange);
  return () => {
    stopShortcuts();
    stopCommands();
  };
}

/** 仅在命令尚未注册且用户没有覆盖时使用回退值，禁用也属于显式覆盖。 */
export function useCommandShortcut(commandId: string, fallbackDefault?: string): string | undefined {
  const getSnapshot = () => {
    if (fallbackDefault && !commandRegistry.getById(commandId) && !shortcutManager.hasCustomShortcut(commandId)) {
      return fallbackDefault;
    }
    return shortcutManager.getShortcut(commandId);
  };
  return useSyncExternalStore(subscribeCommandShortcut, getSnapshot, getSnapshot);
}

export function useCommandPalette() {
  const context = useContext(CommandPaletteContext);
  if (!context) {
    throw new Error('useCommandPalette must be used within a CommandPaletteProvider');
  }
  return context;
}

/**
 * 安全版本：Provider 外返回 null 而非抛错。
 * 供布局层共享组件（如移动端抽屉导航）使用，避免其单测/隔离渲染时崩溃。
 */
export function useCommandPaletteSafe() {
  return useContext(CommandPaletteContext);
}

// ==================== 辅助函数 ====================
// buildShortcutString / normalizeShortcut 等已统一到 shortcutUtils.ts
