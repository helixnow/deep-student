/**
 * AppsPanel（L4）— Spotlight 式全局搜索（应用 / 命令 / 学习资源 / 聊天）
 *
 * - 玻璃面板 + 顶部搜索；无输入时网格 / 列表展示可独立启动的注册应用
 * - 有输入时分区展示：应用 / 命令 / 资源 / 聊天（内容检索需 ≥2 字符）
 * - 应用 / 命令为本地即时过滤；dstu / chat 走独立 250ms 防抖 providers
 * - Enter / 点击 → 对应 open()（launch / executeCommand / 资源窗 / chat 会话）并关闭
 * - OS 模式下它是唯一的搜索入口（CommandPaletteProvider 在 workbenchActive 时改道至此）
 *
 * 开合状态见 appsPanelStore（openAppsPanel / closeAppsPanel）。
 */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ChatCenteredText,
  File as FileIcon,
  GridFour,
  Lightning,
  List,
  MagnifyingGlass,
  X,
} from '@phosphor-icons/react';
import { splitFilenameForMiddleEllipsis } from '@/utils/splitFilenameForMiddleEllipsis';
import { renderHighlightedText } from '@/shared/renderHighlightedText';
import { DsButton } from '@/components/ui/DsButton';
import { useImeSafeControlledValue } from '@/components/ui/shad/useImeSafeControlledValue';
import { cn } from '../../../lib/utils';
import { appRegistry } from '../core/appRegistry';
import { useWindowStore } from '../core/windowStore';
import { workbenchBus } from '../core/workbenchBus';
import type { AppDefinition } from '../core/types';
import { formatShortcut, shortcutManager, useCommandPaletteSafe, type Command } from '@/command-palette';
import { LibrarySearchHint, SearchFeedback } from '@/components/SearchFeedback';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import {
  CONTENT_SEARCH_MIN_CHARS,
  GLOBAL_SEARCH_DEBOUNCE_MS,
  createChatProvider,
  createDstuProvider,
  openChatInWorkbench,
  openDstuInWorkbench,
  useAbortableDebouncedQuery,
  type GlobalSearchItem,
  type GlobalSearchKind,
  type WorkbenchSearchHost,
} from '../search/globalSearchProviders';
import { useSearchInvalidation } from '../search/useSearchInvalidation';
import { closeAppsPanel, useAppsPanelOpen } from './appsPanelStore';
import { useLiquidGlassLens, WallpaperReplica } from '../core/liquidGlassLens';
import { hasWorkbenchAppIcon, WorkbenchAppIcon } from './WorkbenchAppIcon';
import './AppsPanel.css';
import { resolveBrowserLaunchability } from '@/features/browser';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { isMobilePlatform, isWebUiShell } from '@/utils/platform';

/** 避免静态依赖 apps/browser/register（该模块仅在 Workbench 装配期懒加载）。 */
const BROWSER_APP_TYPE_ID = 'browser';

/**
 * 虽在冻结的应用清单中标记 showInLauncher: false、但具备独立工作台入口且无需外部
 * 资源上下文的内置工具应用（例如 S3-08 沙箱工作台），使其在「全部应用」中可见可检索。
 */
const STANDALONE_COMPANION_APP_TYPE_IDS = new Set(['sandbox']);

/** 退场动画保留挂载时长（与 CSS --wb-apps-duration 对齐） */
export const APPS_PANEL_EXIT_MS = 200;

type ViewMode = 'grid' | 'list';

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function getFocusable(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.closest('[inert]')) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none';
  });
}

/** 网格首行可见项数量 → 列数（auto-fill 布局下的可靠估算） */
export function getGridColumnCount(listEl: HTMLElement | null): number {
  if (!listEl) return 1;
  const items = listEl.querySelectorAll<HTMLElement>('[data-wb-apps-index]');
  if (items.length <= 1) return 1;
  const firstTop = items[0].getBoundingClientRect().top;
  let cols = 1;
  for (let i = 1; i < items.length; i++) {
    if (Math.abs(items[i].getBoundingClientRect().top - firstTop) > 1) break;
    cols += 1;
  }
  return Math.max(1, cols);
}

function wrapIndex(index: number, length: number): number {
  if (length <= 0) return 0;
  return ((index % length) + length) % length;
}

function useRegistryVersion(): number {
  const [version, setVersion] = useState(0);
  useEffect(() => appRegistry.subscribe(() => setVersion((v) => v + 1)), []);
  return version;
}

function resolveAppSearchKeywords(
  app: AppDefinition,
  t: (key: string, fallback: string) => string,
): string {
  // 仅针对真实注册应用（workbench:apps.*）读取多语言/别名检索词，
  // 保持合成测试应用（如 workbench:app.skills）的纯名称匹配契约不变。
  if (!app.nameKey.startsWith('workbench:apps.')) return '';
  const suffix = app.nameKey.slice('workbench:apps.'.length).split('.')[0];
  if (!suffix) return '';
  return t(`workbench:appsPanel.searchKeywords.${suffix}`, '').toLowerCase();
}

function filterApps(apps: AppDefinition[], query: string, t: (key: string, fallback: string) => string) {
  const q = query.trim().toLowerCase();
  const sorted = [...apps].sort((a, b) => {
    const na = t(a.nameKey, a.typeId);
    const nb = t(b.nameKey, b.typeId);
    return na.localeCompare(nb, undefined, { sensitivity: 'base' });
  });
  if (!q) return sorted;

  const matched: Array<{ app: AppDefinition; rank: number }> = [];
  for (const app of sorted) {
    const name = t(app.nameKey, app.typeId).toLowerCase();
    const typeId = app.typeId.toLowerCase();
    if (name === q || typeId === q) {
      matched.push({ app, rank: 0 });
    } else if (name.startsWith(q) || typeId.startsWith(q)) {
      matched.push({ app, rank: 1 });
    } else if (name.includes(q) || typeId.includes(q)) {
      matched.push({ app, rank: 2 });
    } else {
      const keywords = resolveAppSearchKeywords(app, t);
      if (keywords && keywords.includes(q)) {
        matched.push({ app, rank: 3 });
      }
    }
  }

  matched.sort((a, b) => a.rank - b.rank);
  return matched.map((entry) => entry.app);
}

function itemTestId(item: GlobalSearchItem): string {
  switch (item.kind) {
    case 'app':
      return `wb-apps-item-${item.id.replace(/^app:/, '')}`;
    case 'command':
      return `wb-apps-command-${item.id.replace(/^command:/, '')}`;
    case 'dstu':
      return `wb-apps-dstu-${item.id.replace(/^dstu:/, '')}`;
    case 'chat':
      return `wb-apps-chat-${item.id.replace(/^chat:/, '')}`;
    default:
      return `wb-apps-result-${item.id}`;
  }
}

function itemOptionId(item: GlobalSearchItem): string {
  return `wb-apps-option-${item.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
}

export interface AppsPanelProps {
  className?: string;
}

const SECTION_ORDER: GlobalSearchKind[] = ['app', 'command', 'dstu', 'chat'];

const AppsPanelComponent: React.FC<AppsPanelProps> = ({ className }) => {
  const { t } = useTranslation();
  const open = useAppsPanelOpen();
  const registryVersion = useRegistryVersion();
  const commandPalette = useCommandPaletteSafe();

  const [rendered, setRendered] = useState(open);
  const exitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [query, setQuery] = useState('');
  const [viewMode, setViewMode] = useState<ViewMode>('grid');
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const composingRef = useRef(false);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const skipFocusReturnRef = useRef(false);
  const isKeyboardNavRef = useRef(false);

  const visibleOrExiting = open || rendered;

  // 液态玻璃透镜：入场 320ms 真折射读出透镜感，之后自动降级静态毛玻璃
  // （Chromium + full 档；其余环境由 wb-glass-lens 的 CSS 回退普通玻璃）。
  // 挂载期（含退场动画）保持附着；非常驻大面折射，不触碰性能纪律。
  useLiquidGlassLens(dialogRef, visibleOrExiting);

  const searching = query.trim().length > 0;
  const contentSearchReady = query.trim().length >= 1;

  const [browserDiscoverable, setBrowserDiscoverable] = useState(
    () => !isMobilePlatform() && !isWebUiShell(),
  );
  useEffect(() => {
    if (!open && !rendered) return;
    let cancelled = false;
    let generation = 0;
    const refresh = () => {
      const request = ++generation;
      void resolveBrowserLaunchability().then((snap) => {
        // 只要平台/宿主策略未禁用功能开关，就在全部应用中保留入口，点击后由空态一键激活。
        if (!cancelled && request === generation) {
          setBrowserDiscoverable(snap.open || snap.featureFlagEnabled);
        }
      }).catch(() => {
        if (!cancelled && request === generation) setBrowserDiscoverable(false);
      });
    };
    refresh();
    window.addEventListener('workbench:mode-changed', refresh);
    window.addEventListener('workbench:settings-changed', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      cancelled = true;
      window.removeEventListener('workbench:mode-changed', refresh);
      window.removeEventListener('workbench:settings-changed', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [open, rendered]);

  const launchableApps = useMemo(() => {
    void registryVersion;
    return appRegistry.list().filter((app) => {
      if (app.showInLauncher === false) return false;
      if (app.typeId === BROWSER_APP_TYPE_ID && !browserDiscoverable) return false;
      return true;
    });
  }, [registryVersion, browserDiscoverable]);

  const companionApps = useMemo(() => {
    void registryVersion;
    return appRegistry.list().filter(
      (app) => app.showInLauncher === false && STANDALONE_COMPANION_APP_TYPE_IDS.has(app.typeId),
    );
  }, [registryVersion]);

  const searchableApps = useMemo(
    () => (companionApps.length > 0 ? [...launchableApps, ...companionApps] : launchableApps),
    [launchableApps, companionApps],
  );

  const host = useMemo<WorkbenchSearchHost>(
    () => ({
      listLaunchableApps: () => searchableApps,
      appName: (app) => t(app.nameKey, app.typeId),
      searchCommands: (q) => {
        if (!commandPalette) return [];
        try {
          return commandPalette.searchCommands(q);
        } catch {
          return [];
        }
      },
      openApp: (typeId) => {
        skipFocusReturnRef.current = true;
        workbenchBus.launch({ typeId, reason: 'api' });
        closeAppsPanel();
      },
      openCommand: (id) => {
        skipFocusReturnRef.current = true;
        closeAppsPanel();
        void commandPalette?.executeCommand(id);
      },
      openDstu: (node) => {
        skipFocusReturnRef.current = true;
        closeAppsPanel();
        openDstuInWorkbench(node);
      },
      openChat: (sessionId, target) => {
        skipFocusReturnRef.current = true;
        closeAppsPanel();
        openChatInWorkbench(sessionId, target);
      },
      untitledSessionTitle: t('workbench:appsPanel.untitledChat', '未命名会话'),
    }),
    [searchableApps, commandPalette, t],
  );

  const dstuProvider = useMemo(() => createDstuProvider(host), [host]);
  const chatProvider = useMemo(() => createChatProvider(host, 'messages'), [host]);

  const invalidated = useSearchInvalidation(open && searching);
  const dstuState = useAbortableDebouncedQuery(
    query,
    open && searching && invalidated !== 'all',
    dstuProvider.search,
    {
      debounceMs: GLOBAL_SEARCH_DEBOUNCE_MS,
      minChars: CONTENT_SEARCH_MIN_CHARS,
      empty: [] as GlobalSearchItem[],
    },
  );

  const chatState = useAbortableDebouncedQuery(
    query,
    open && searching && !invalidated,
    chatProvider.search,
    {
      debounceMs: GLOBAL_SEARCH_DEBOUNCE_MS,
      minChars: chatProvider.minChars,
      empty: [] as GlobalSearchItem[],
    },
  );

  const apps = useMemo(
    () => filterApps(searching ? searchableApps : launchableApps, query, t),
    [launchableApps, searchableApps, query, searching, t],
  );

  const commands = useMemo<Command[]>(() => {
    if (!searching || !commandPalette) return [];
    try {
      return commandPalette
        .searchCommands(query)
        .filter((command) => command.id !== 'global.command-palette');
    } catch {
      return [];
    }
  }, [commandPalette, query, searching]);

  const appItems = useMemo<GlobalSearchItem[]>(
    () =>
      apps.map((app) => ({
        id: `app:${app.typeId}`,
        kind: 'app' as const,
        title: t(app.nameKey, app.typeId),
        subtitle: undefined,
        score: 1,
        open: () => host.openApp(app.typeId),
      })),
    [apps, host, t],
  );

  const commandItems = useMemo<GlobalSearchItem[]>(
    () =>
      commands.map((command) => ({
        id: `command:${command.id}`,
        kind: 'command' as const,
        title: command.name,
        subtitle: command.description,
        score: 0.95,
        shortcut: shortcutManager.getShortcut(command.id),
        open: () => {
          void host.openCommand(command.id);
        },
      })),
    [commands, host],
  );

  const itemsByKind = useMemo(
    () => ({
      app: appItems,
      command: searching ? commandItems : [],
      dstu: searching ? dstuState.data : [],
      chat: searching ? chatState.data : [],
    }),
    [appItems, chatState.data, commandItems, dstuState.data, searching],
  );

  const items = useMemo<GlobalSearchItem[]>(() => {
    if (!searching) return appItems;
    return [
      ...itemsByKind.app,
      ...itemsByKind.command,
      ...itemsByKind.dstu,
      ...itemsByKind.chat,
    ];
  }, [appItems, itemsByKind, searching]);

  // 分组异步到达时，选择跟随条目，避免同一索引变成另一条命令。
  // A vanished selection must not make Enter launch an unrelated app or file.
  const activeIndex = selectedId === null ? 0 : items.findIndex((item) => item.id === selectedId);
  const loading = dstuState.loading || chatState.loading || Boolean(invalidated);
  useLayoutEffect(() => {
    if (!open) return;
    const desktop = dialogRef.current?.closest('[data-wb-desktop]');
    desktop?.setAttribute('data-wb-launcher-active', '');
    return () => desktop?.removeAttribute('data-wb-launcher-active');
  }, [open]);

  // 开合：退场动画 + 重置搜索
  useEffect(() => {
    if (open) {
      if (exitTimerRef.current) {
        clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
      composingRef.current = false;
      setRendered(true);
      setQuery('');
      setSelectedId(null);
      return undefined;
    }
    if (!rendered) return undefined;
    exitTimerRef.current = setTimeout(() => {
      exitTimerRef.current = null;
      setRendered(false);
      setQuery('');
      setSelectedId(null);
    }, APPS_PANEL_EXIT_MS);
    return () => {
      if (exitTimerRef.current) {
        clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
    };
  }, [open, rendered]);

  useEffect(() => {
    if (!open) return undefined;
    skipFocusReturnRef.current = false;
    prevFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      const prev = prevFocusRef.current;
      prevFocusRef.current = null;
      const skipReturn = skipFocusReturnRef.current;
      skipFocusReturnRef.current = false;
      if (!skipReturn && prev && prev.isConnected) prev.focus({ preventScroll: true });
    };
  }, [open]);

  useEffect(() => {
    if (!open || !visibleOrExiting) return undefined;
    const focusSearch = () => {
      const input = searchRef.current;
      if (!input) return;
      input.focus({ preventScroll: true });
    };
    focusSearch();
    const timerId = window.setTimeout(() => {
      if (!dialogRef.current?.contains(document.activeElement)) {
        focusSearch();
      }
    }, 0);
    const rafId =
      typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame(() => {
            if (!dialogRef.current?.contains(document.activeElement)) {
              focusSearch();
            }
          })
        : 0;
    return () => {
      window.clearTimeout(timerId);
      if (rafId && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [open, visibleOrExiting]);

  useEffect(() => {
    if (!open) return undefined;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (composingRef.current || isComposingKeyEvent(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeAppsPanel();
        return;
      }
      if (e.key !== 'Tab') return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusables = getFocusable(dialog);
      if (focusables.length === 0) {
        e.preventDefault();
        dialog.focus({ preventScroll: true });
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement as HTMLElement | null;
      const inside = active ? dialog.contains(active) : false;
      if (e.shiftKey) {
        if (!inside || active === first) {
          e.preventDefault();
          last.focus();
        }
      } else if (!inside || active === last) {
        e.preventDefault();
        first.focus({ preventScroll: true });
      }
    };

    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open]);

  // 面板打开期间若外部打开新窗口或切换焦点窗口（例如从菜单栏启动设置/复习），
  // 自动收起面板并跳过焦点归还，避免透明 backdrop 滞留在新窗口之上或抢回焦点。
  useEffect(() => {
    if (!open) return undefined;
    const initial = useWindowStore.getState();
    let prevTop = initial.focusStack[initial.focusStack.length - 1] ?? null;
    let prevWindowIds = new Set(Object.keys(initial.windows));

    return useWindowStore.subscribe((state) => {
      const nextTop = state.focusStack[state.focusStack.length - 1] ?? null;
      const nextWindowIds = Object.keys(state.windows);
      const hasNewWindow = nextWindowIds.some((id) => !prevWindowIds.has(id));
      const focusChanged = nextTop !== null && nextTop !== prevTop;

      if (hasNewWindow || focusChanged) {
        skipFocusReturnRef.current = true;
        closeAppsPanel();
        return;
      }

      prevTop = nextTop;
      prevWindowIds = new Set(nextWindowIds);
    });
  }, [open]);

  useEffect(() => {
    if (!open || !rendered) return;
    if (activeIndex < 0 && document.activeElement === document.body) {
      searchRef.current?.focus({ preventScroll: true });
    }
    if (!isKeyboardNavRef.current) return;
    const el = listRef.current?.querySelector<HTMLElement>(
      `[data-wb-apps-index="${activeIndex}"]`,
    );
    // 搜索框用 aria-activedescendant 导航；Tab 进入按钮后，Enter 会触发实际焦点。
    if (document.activeElement !== searchRef.current) el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open, rendered, viewMode, selectedId]);

  useEffect(() => {
    isKeyboardNavRef.current = false;
    if (listRef.current) {
      listRef.current.scrollTop = 0;
    }
  }, [query]);

  const switchView = (mode: ViewMode) => {
    // 网格与列表的行高不同，切换后把原选项带回视区。
    isKeyboardNavRef.current = true;
    setViewMode(mode);
  };

  const handleClearSearch = useCallback(() => {
    setQuery('');
    setSelectedId(null);
    searchRef.current?.focus({ preventScroll: true });
  }, []);

  const searchInputProps = useImeSafeControlledValue<HTMLInputElement>({
    value: query,
    onCompositionStart: () => { composingRef.current = true; },
    onCompositionEnd: () => { composingRef.current = false; },
    onBlur: () => { composingRef.current = false; },
    onChange: (e) => {
      composingRef.current = false;
      setQuery(e.target.value);
      setSelectedId(null);
    },
  });

  // Scroll edge effect（对标 macOS）：视口上/下仍有隐藏内容时，
  // 该侧边缘内容溶解进玻璃，维持浮层与内容层的分离感。
  const syncScrollEdge = useCallback(() => {
    const vp = listRef.current;
    if (!vp) return;
    const top = vp.scrollTop > 2;
    const bottom = vp.scrollHeight - vp.scrollTop - vp.clientHeight > 2;
    if (vp.dataset.wbEdgeTop !== String(top)) vp.dataset.wbEdgeTop = String(top);
    if (vp.dataset.wbEdgeBottom !== String(bottom)) vp.dataset.wbEdgeBottom = String(bottom);
  }, []);

  useEffect(() => {
    syncScrollEdge();
  }, [syncScrollEdge, items, viewMode, searching, open]);

  const activateItem = (item: GlobalSearchItem | undefined) => {
    if (!item) return;
    void item.open();
  };

  const onRootKeyDown = (e: React.KeyboardEvent) => {
    // 搜索框 IME 组字中的 Enter/方向键/Esc 属于输入法
    if (!open || composingRef.current || isComposingKeyEvent(e)) return;
    if (e.key === 'Enter' && e.repeat) {
      e.preventDefault();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeAppsPanel();
      return;
    }

    if (items.length === 0) return;
    const targetIsSearch = e.target === searchRef.current;
    const gridNav = !searching && viewMode === 'grid';

    const targetIsResult = (e.target as HTMLElement).closest('[data-wb-apps-index]');
    // 视图切换、清除等按钮只响应自己的键盘操作。
    if (!targetIsSearch && !targetIsResult && e.target !== e.currentTarget) return;
    const moveTo = (index: number) => {
      e.preventDefault();
      const next = wrapIndex(index, items.length);
      isKeyboardNavRef.current = true;
      setSelectedId(items[next].id);
      if (targetIsResult) {
        document.getElementById(itemOptionId(items[next]))?.focus({ preventScroll: true });
      }
    };

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const step = gridNav ? getGridColumnCount(listRef.current?.querySelector('.wb-apps-grid') ?? null) : 1;
      if (activeIndex < 0) moveTo(e.key === 'ArrowDown' ? 0 : items.length - 1);
      else moveTo(activeIndex + (e.key === 'ArrowDown' ? step : -step));
      return;
    }
    if (!targetIsSearch) {
      if (gridNav && e.key === 'ArrowRight') return moveTo(activeIndex + 1);
      if (gridNav && e.key === 'ArrowLeft') return moveTo(activeIndex - 1);
      if (e.key === 'Home') return moveTo(0);
      if (e.key === 'End') return moveTo(items.length - 1);
    }
    if (e.key === 'Enter') {
      const target = e.target as HTMLElement | null;
      if (target !== searchRef.current && target?.closest('button')) return;
      e.preventDefault();
      activateItem(items[activeIndex]);
    }
  };

  if (!visibleOrExiting) return null;

  const listClass = viewMode === 'grid' ? 'wb-apps-grid' : 'wb-apps-list';
  const activeItem = items[activeIndex];
  const activeOptionId = activeItem ? itemOptionId(activeItem) : undefined;

  const sectionLabel = (kind: GlobalSearchKind): string => {
    switch (kind) {
      case 'app':
        return t('workbench:appsPanel.sectionApps');
      case 'command':
        return t('workbench:appsPanel.sectionCommands');
      case 'dstu':
        return t('workbench:appsPanel.sectionResources');
      case 'chat':
        return t('workbench:appsPanel.sectionChat');
      default:
        return kind;
    }
  };

  const kindIcon = (kind: GlobalSearchKind) => {
    switch (kind) {
      case 'command':
        return <Lightning size={18} weight="regular" />;
      case 'dstu':
        return <FileIcon size={18} weight="regular" />;
      case 'chat':
        return <ChatCenteredText size={18} weight="regular" />;
      default:
        return null;
    }
  };

  const renderResultRow = (item: GlobalSearchItem, index: number) => {
    const active = index === activeIndex;
    const resourceTitle = item.kind === 'dstu' && !item.id.startsWith('dstu:flashcard:')
      ? splitFilenameForMiddleEllipsis(item.title) : null;
    const typeId = item.kind === 'app' ? item.id.replace(/^app:/, '') : null;
    return (
      <li key={item.id} role="presentation">
        <button
          type="button"
          role="option"
          id={itemOptionId(item)}
          className={cn('wb-apps-item', item.kind !== 'app' && 'wb-apps-command')}
          data-testid={itemTestId(item)}
          data-wb-apps-index={index}
          data-wb-apps-active={active || undefined}
          data-wb-apps-kind={item.kind}
          aria-selected={active}
          aria-label={item.kind === 'chat' || resourceTitle ? [item.title, item.subtitle].filter(Boolean).join(' ') : undefined}
          onClick={() => activateItem(item)}
          onFocus={() => setSelectedId(item.id)}
          onMouseMove={() => {
            // 键盘焦点在结果行时，滚动产生的指针事件不能改选；点击仍直接打开该行。
            if (active || document.activeElement?.hasAttribute('data-wb-apps-index')) return;
            isKeyboardNavRef.current = false;
            setSelectedId(item.id);
          }}
        >
          <span className="wb-apps-item-icon" aria-hidden>
            {item.kind === 'app' && typeId && hasWorkbenchAppIcon(typeId) ? (
              <WorkbenchAppIcon typeId={typeId} />
            ) : item.kind === 'app' && typeId ? (
              appRegistry.get(typeId)?.icon
            ) : (
              kindIcon(item.kind)
            )}
          </span>
          {item.kind === 'app' && !searching ? (
            <span className="wb-apps-item-name">{item.title}</span>
          ) : (
            <span className="wb-apps-command-text">
              {resourceTitle ? (
                <span className="wb-apps-item-name !flex min-w-0 items-baseline" title={item.title}>
                  <span className="min-w-0 truncate">{resourceTitle.head}</span>
                  <span className="shrink-0 whitespace-pre" data-search-title-tail>{resourceTitle.tail}</span>
                </span>
              ) : <span className="wb-apps-item-name">{item.title}</span>}
              {item.subtitle && (
                <span className="wb-apps-command-desc">
                  {item.kind === 'chat' ? renderHighlightedText(item.subtitle, query) : item.subtitle}
                </span>
              )}
            </span>
          )}
          {item.shortcut && (
            <kbd className="wb-apps-command-shortcut">{formatShortcut(item.shortcut)}</kbd>
          )}
        </button>
      </li>
    );
  };

  let flatOffset = 0;
  const sectionBlocks = SECTION_ORDER.map((kind) => {
    const sectionItems = itemsByKind[kind];
    const start = flatOffset;
    flatOffset += sectionItems.length;
    return { kind, sectionItems, start };
  });

  const failures = [...dstuState.failures, ...chatState.failures];
  const shortQuery = searching && query.trim().length < CONTENT_SEARCH_MIN_CHARS;
  const showEmpty = searching && items.length === 0 && !loading && !failures.length && !shortQuery;
  const showContentLoading = searching && contentSearchReady && loading && items.length === 0;
  const showCount = searching && (items.length > 0 || showEmpty);

  return (
    <div
      className={cn('wb-apps-root', className)}
      data-wb-apps-open={open ? 'true' : 'false'}
      data-testid="wb-apps-panel"
      style={{ zIndex: 'var(--wb-z-modal, 9700)', pointerEvents: open ? 'auto' : 'none' }}
      onKeyDown={onRootKeyDown}
    >
      <div
        className="wb-apps-backdrop"
        data-wb-apps-backdrop
        data-testid="wb-apps-backdrop"
        onClick={closeAppsPanel}
        aria-hidden="true"
      />
      <div
        ref={dialogRef}
        className="wb-glass wb-glass-highlight wb-glass-lens wb-glass-rim wb-apps-panel"
        data-command-palette
        role="dialog"
        aria-modal="true"
        aria-label={t('workbench:appsPanel.title')}
        tabIndex={-1}
      >
        <WallpaperReplica hostRef={dialogRef} enabled={visibleOrExiting} />
        <div className="wb-apps-search-wrap">
          <MagnifyingGlass size={18} className="wb-apps-search-icon" aria-hidden />
          <input
            ref={searchRef}
            type="search"
            className="wb-apps-search [&::-webkit-search-cancel-button]:hidden"
            data-testid="wb-apps-search"
            {...searchInputProps}
            placeholder={t('workbench:appsPanel.searchPlaceholder')}
            aria-label={t('workbench:appsPanel.searchPlaceholder')}
            aria-controls={showContentLoading || showEmpty ? undefined : 'wb-apps-listbox'}
            aria-activedescendant={activeOptionId}
            autoComplete="off"
            spellCheck={false}
          />
          {query.length > 0 ? (
            <DsButton
              type="button"
              variant="ghost"
              size="icon"
              data-testid="wb-apps-search-clear"
              aria-label={t('workbench:appsPanel.clearSearch')}
              title={t('workbench:appsPanel.clearSearch')}
              onClick={handleClearSearch}
              className="lg:h-6 lg:w-6 rounded-full border-transparent bg-transparent text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-colors motion-reduce:transition-none"
            >
              <X size={13} />
            </DsButton>
          ) : (
            <div className="wb-apps-view-toggle" role="group" aria-label={t('workbench:appsPanel.view')}>
              <button
                type="button"
                className="wb-apps-view-btn"
                aria-pressed={viewMode === 'grid'}
                aria-label={t('workbench:appsPanel.gridView')}
                data-testid="wb-apps-view-grid"
                onClick={() => switchView('grid')}
              >
                <GridFour size={15} weight="bold" />
              </button>
              <button
                type="button"
                className="wb-apps-view-btn"
                aria-pressed={viewMode === 'list'}
                aria-label={t('workbench:appsPanel.listView')}
                data-testid="wb-apps-view-list"
                onClick={() => switchView('list')}
              >
                <List size={15} weight="bold" />
              </button>
            </div>
          )}
        </div>

        <CustomScrollArea
          className="wb-apps-body"
          viewportRef={listRef}
          viewportClassName="wb-apps-body-viewport"
          viewportProps={{ onScroll: syncScrollEdge }}
          trackOffsetTop={4}
          trackOffsetBottom={12}
          trackOffsetRight={4}
        >
          <SearchFeedback
            shortQuery={shortQuery}
            failures={failures}
            loading={loading}
            onRetry={() => {
              searchRef.current?.focus();
              if (dstuState.failures.length) dstuState.retry();
              if (chatState.failures.length) chatState.retry();
            }}
          />
          {open && searching && !shortQuery && !loading && !failures.includes('files') && !showEmpty
            && <LibrarySearchHint />}
          {showContentLoading ? (
            <div className="wb-apps-loading" data-testid="wb-apps-loading" role="status">
              {t('workbench:appsPanel.searching')}
            </div>
          ) : showEmpty ? (
            <div className="wb-apps-empty" data-testid="wb-apps-empty" role="status">
              <MagnifyingGlass size={24} className="wb-apps-empty-icon" aria-hidden />
              <span className="wb-apps-empty-title">
                {t('workbench:appsPanel.empty')}
              </span>
              <LibrarySearchHint empty />
              <div className="mt-2.5 flex flex-wrap items-center justify-center gap-2">
                <DsButton
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="wb-apps-empty-clear"
                  onClick={handleClearSearch}
                  className="h-auto lg:h-7 px-3 py-1.5 text-xs rounded-lg border-border/60 bg-background/70 text-foreground hover:bg-muted/70 active:scale-[0.98] transition-[background-color,border-color,color,transform] duration-150 motion-reduce:transition-none motion-reduce:active:scale-100"
                >
                  {t('workbench:appsPanel.clearSearch')}
                </DsButton>
                {launchableApps.some((a) => a.typeId === 'chat') && (
                  <DsButton
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="wb-apps-empty-ask-ai"
                    onClick={() => host.openApp('chat')}
                    className="h-auto lg:h-7 gap-1.5 px-3 py-1.5 text-xs rounded-lg border-primary/30 bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary active:scale-[0.98] transition-[background-color,border-color,color,transform] duration-150 motion-reduce:transition-none motion-reduce:active:scale-100"
                  >
                    <ChatCenteredText size={14} />
                    <span>{t('workbench:appsPanel.askAi')}</span>
                  </DsButton>
                )}
              </div>
            </div>
          ) : !searching ? (
            <ul
              id="wb-apps-listbox"
              className={listClass}
              role="listbox"
              aria-label={t('workbench:appsPanel.title')}
            >
              { items.map((item, index) => renderResultRow(item, index)) }
            </ul>
          ) : (
            <div
              id="wb-apps-listbox"
              className="wb-apps-results"
              role="listbox"
              aria-busy={loading}
              aria-label={t('workbench:appsPanel.title')}
            >
              {sectionBlocks.map(({ kind, sectionItems, start }) => {
                if (sectionItems.length === 0) return null;
                return (
                  <React.Fragment key={kind}>
                    <div className="wb-apps-section" role="presentation">
                      {sectionLabel(kind)}
                    </div>
                    <ul className="wb-apps-list" role="presentation">
                      {sectionItems.map((item, i) => renderResultRow(item, start + i))}
                    </ul>
                  </React.Fragment>
                );
              })}
              {loading && items.length > 0 && (
                <div
                  className="wb-apps-section-loading"
                  data-testid="wb-apps-loading-more"
                  role="status"
                >
                  {t('workbench:appsPanel.searching')}
                </div>
              )}
            </div>
          )}
        </CustomScrollArea>

        {searching && (loading || showCount) ? (
          <div
            className="sr-only"
            role="status"
            aria-live="polite"
            aria-atomic="true"
            data-testid="wb-apps-result-count"
          >
            {loading
              ? t('workbench:appsPanel.searching')
              : t('workbench:appsPanel.resultCount', '{{count}} results', {
                  count: items.length,
                })}
          </div>
        ) : null}

        <div className="wb-apps-footer">
          <span className="wb-apps-footer-hint">
            <kbd>{!searching && viewMode === 'grid' ? '↑↓←→' : '↑↓'}</kbd>
            {t('workbench:appsPanel.hintSelect')}
          </span>
          <span className="wb-apps-footer-hint">
            <kbd>Enter</kbd>
            {t('workbench:appsPanel.hintOpen')}
          </span>
          <span className="wb-apps-footer-hint">
            <kbd>Esc</kbd>
            {t('workbench:appsPanel.hintClose')}
          </span>
          {showCount && !loading ? (
            <span
              data-testid="wb-apps-footer-count"
              className="ml-auto font-mono tabular-nums text-2xs"
            >
              {t('workbench:appsPanel.resultCount', '{{count}} results', {
                count: items.length,
              })}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
};

export const AppsPanel = React.memo(AppsPanelComponent);
AppsPanel.displayName = 'AppsPanel';

export default AppsPanel;
