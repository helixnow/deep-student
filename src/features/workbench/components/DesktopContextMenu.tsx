/**
 * DesktopContextMenu（O13）— 桌面空白区右键菜单 + 桌面手势
 * ---------------------------------------------------------------------------
 * 本文件集中承载 O13 的全部新增逻辑，WorkbenchDesktop（总装文件）只做薄接线：
 *
 * - `DesktopContextMenu`：桌面右键菜单（新建对话 / 资源库 / 整理窗口 / 平铺全部 /
 *   显示桌面 / 窗口俯瞰 / 壁纸预设 / 视觉材质 / 桌面设置），
 *   行来自 `app.menu` 的 `workbench.desktop`（无 UI 内核时用同一张官方表，见
 *   ui-plugins/official/menu/desktopMenu.tsx），本文件提供菜单动作并渲染，
 *   自绘玻璃面板（不用 Radix，避免把总装根节点包进 Trigger），
 *   键盘可达（↑↓ 移动、→ 进子菜单、← 退出、Enter 触发、Esc 关闭）；
 * - `useDesktopGestures`：桌面空白区 contextmenu / 双击 show desktop 手势
 *   （target === currentTarget 判空白；show desktop 走 hooks/showDesktop 共享 stash）；
 * 全部窗口操作走 windowStore / workbenchBus / useWorkbenchOverlay 现有 API，
 * 不新增 store 字段；设置持久化复用 P10 的 save_setting + 'workbench:settings-changed'
 * 事件契约（非 Tauri 环境回退 localStorage，与 WorkbenchDesktop.readSetting 对称）。
 */
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { addVisualViewportChangeListener, getVisualViewportSize } from '@/components/ui/visualViewport';
import { suppressTouchRelease, useLongPress } from '@/hooks/mobile/useLongPress';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import type { AppMenuDesktop } from '@/ui-sdk';
import { officialDesktopMenuEntries } from '@/ui-plugins/official/menu/desktopMenu';
import { inlineAppMenuSubmenus } from '@/ui-plugins/official/menu/appMenu';
import { useWindowStore } from '../core/windowStore';
import type { DisplayMode } from '../core/types';
import { getSortedWindows } from '../core/windowListCache';
import {
  WORKBENCH_SHORTCUT_DEFINITIONS,
  formatShortcutBinding,
  useWorkbenchOverlay,
} from '../core/shortcuts';
import { setMaterialTier, type MaterialTierSetting } from '../core/materialTier';
import { useLiquidGlassLens, WallpaperReplica } from '../core/liquidGlassLens';
import { toggleShowDesktop as toggleShowDesktopShared } from '../hooks/showDesktop';
import { WALLPAPER_PRESETS, type WallpaperConfig } from './WallpaperLayer';
import { OPEN_WALLPAPER_MANAGER_EVENT } from './WallpaperManagerDialog';
import { logWallpaperDiag } from '../core/wallpaperDiagnostics';
import { useAppMenuRows } from './appMenuHost';
import { ActionItem, DeskMenuRow } from './DeskMenuItems';
import './DesktopContextMenu.css';

// ---------------------------------------------------------------------------
// 设置读写（key 契约与 P10 设置页 / WorkbenchDesktop 一致）
// ---------------------------------------------------------------------------

const WALLPAPER_SETTING_KEY = 'desktop.workbenchWallpaper';
const MATERIAL_TIER_SETTING_KEY = 'desktop.workbenchMaterialTier';
/** 桌面组件（日程小组件等）显隐；缺省 = 显示，只有显式 'false' 才隐藏 */
export const DESKTOP_WIDGETS_SETTING_KEY = 'desktop.workbenchDesktopWidgets';

function isTauriRuntime(): boolean {
  return (
    typeof window !== 'undefined' &&
    (Boolean((window as unknown as Record<string, unknown>).__TAURI_INTERNALS__) ||
      Boolean((window as unknown as Record<string, unknown>).__TAURI_IPC__))
  );
}

async function readWorkbenchSetting(key: string): Promise<string | null> {
  try {
    if (!isTauriRuntime()) {
      return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
    }
    return await invoke<string | null>('get_setting', { key });
  } catch {
    return null;
  }
}

/**
 * 持久化 + 派发 'workbench:settings-changed'。
 * 桌面（WorkbenchDesktop）与设置页共用该事件热更新，菜单不直接改桌面 state。
 */
async function persistWorkbenchSetting(key: string, raw: string, parsed: unknown): Promise<void> {
  try {
    if (isTauriRuntime()) {
      await invoke('save_setting', { key, value: raw });
    } else if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, raw);
    }
  } catch {
    // 落盘失败仍派发热更新（本次会话内生效）
  }
  try {
    window.dispatchEvent(
      new CustomEvent('workbench:settings-changed', { detail: { key, value: parsed } }),
    );
  } catch {
    // noop
  }
}

// ---------------------------------------------------------------------------
// 桌面窗口批量操作（全部走 store 现有 action）
// ---------------------------------------------------------------------------

const ARRANGE_ORIGIN = 48;
const ARRANGE_STEP = 28;

/** 整理窗口：全部非最小化窗口恢复 floating 并按 z 序重新级联（尺寸不变，越界回卷） */
export function arrangeDesktopWindows(): void {
  const store = useWindowStore.getState();
  const wins = Object.values(store.windows)
    .filter((w) => !w.minimized && store.transientPhases?.[w.id] !== 'closing')
    .sort((a, b) => a.zIndex - b.zIndex);
  if (wins.length === 0) return;
  const { desktopSize } = store;
  let slot = 0;
  for (const win of wins) {
    if (win.displayMode !== 'floating') {
      store.setDisplayMode(win.id, 'floating');
    }
    const fresh = useWindowStore.getState().windows[win.id];
    if (!fresh) continue;
    const f = fresh.frame;
    let x = ARRANGE_ORIGIN + slot * ARRANGE_STEP;
    let y = ARRANGE_ORIGIN + slot * ARRANGE_STEP;
    if (slot > 0 && (x + f.w > desktopSize.w || y + f.h > desktopSize.h)) {
      slot = 0;
      x = ARRANGE_ORIGIN;
      y = ARRANGE_ORIGIN;
    }
    slot += 1;
    x = Math.max(0, Math.min(x, Math.max(0, desktopSize.w - f.w)));
    y = Math.max(0, Math.min(y, Math.max(0, desktopSize.h - f.h)));
    store.moveWindow(win.id, { ...f, x, y });
  }
}

/**
 * 平铺全部：按最近聚焦排序落位——1 窗最大化；2 窗左右分屏；
 * 3 窗左半 + 右上/右下；≥4 窗前四个进四分屏，其余保持原状（留在平铺层后面）。
 */
export function tileAllDesktopWindows(): void {
  const store = useWindowStore.getState();
  const wins = Object.values(store.windows)
    .filter((w) => !w.minimized && store.transientPhases?.[w.id] !== 'closing')
    .sort((a, b) => b.lastFocusedAt - a.lastFocusedAt || b.zIndex - a.zIndex);
  if (wins.length === 0) return;

  const entries: Array<{ id: string; mode: DisplayMode }> = [];
  if (wins.length === 1) {
    entries.push({ id: wins[0].id, mode: 'maximized' });
  } else if (wins.length === 2) {
    entries.push({ id: wins[0].id, mode: 'tiled-left' }, { id: wins[1].id, mode: 'tiled-right' });
  } else if (wins.length === 3) {
    entries.push(
      { id: wins[0].id, mode: 'tiled-left' },
      { id: wins[1].id, mode: 'tiled-tr' },
      { id: wins[2].id, mode: 'tiled-br' },
    );
  } else {
    const quads = ['tiled-tl', 'tiled-tr', 'tiled-bl', 'tiled-br'] as const;
    wins.slice(0, quads.length).forEach((w, i) => entries.push({ id: w.id, mode: quads[i] }));
  }

  if (typeof store.batchSetDisplayModes === 'function') {
    store.batchSetDisplayModes(entries);
  } else {
    for (const e of entries) store.setDisplayMode(e.id, e.mode);
  }
}

// ---------------------------------------------------------------------------
// 桌面手势：空白区右键（开菜单）+ 双击（show desktop 往返）
// ---------------------------------------------------------------------------

export interface DesktopMenuAnchor {
  /** 相对桌面根节点的坐标 */
  x: number;
  y: number;
}

export interface DesktopGestures {
  menuAnchor: DesktopMenuAnchor | null;
  closeMenu: () => void;
  /** show desktop 往返：有可见窗 → 全部最小化；否则恢复上次批量最小化的窗口 */
  toggleShowDesktop: () => void;
  onDesktopContextMenu: React.MouseEventHandler<HTMLElement>;
  onDesktopKeyDown: React.KeyboardEventHandler<HTMLElement>;
  onDesktopDoubleClick: React.MouseEventHandler<HTMLElement>;
  desktopPress: React.DOMAttributes<HTMLElement>;
}

export function useDesktopGestures(
  rootRef: React.RefObject<HTMLElement | null>,
): DesktopGestures {
  const [menuAnchor, setMenuAnchor] = useState<DesktopMenuAnchor | null>(null);

  const closeMenu = useCallback(() => setMenuAnchor(null), []);
  const held = useRef(false);

  const { bind, cancel } = useLongPress({
    onLongPress: ({ x, y }) => {
      const root = rootRef.current;
      if (!root) return;
      const rect = root.getBoundingClientRect();
      held.current = true;
      suppressTouchRelease(root);
      setMenuAnchor({ x: x - rect.left, y: y - rect.top });
    },
  });

  // A hold belongs only to the empty desktop. Child windows, icons and the
  // backdrop own their own gestures, including the next tap after opening.
  const desktopPress: React.DOMAttributes<HTMLElement> = {
    onPointerDown(event) {
      held.current = false;
      if (event.target !== event.currentTarget || event.isPrimary === false || event.pointerType === 'mouse') {
        cancel();
        return;
      }
      bind.onPointerDown(event);
    },
    onPointerMove: bind.onPointerMove,
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onPointerLeave: cancel,
    onTouchStart(event) {
      held.current = false;
      if (event.target !== event.currentTarget || event.touches.length !== 1) cancel();
      else bind.onTouchStart(event);
    },
    onTouchMove: bind.onTouchMove,
    onTouchEnd: bind.onTouchEnd,
    onTouchCancel: cancel,
  };

  const toggleShowDesktop = useCallback(() => {
    toggleShowDesktopShared();
  }, []);

  const onDesktopContextMenu = useCallback<React.MouseEventHandler<HTMLElement>>(
    (e) => {
      // 只处理真正落在桌面空白处的事件（窗口/Dock 等自带 pointer-events 的元素 target ≠ root）
      if (e.target !== e.currentTarget) return;
      e.preventDefault();
      cancel();
      if (held.current && menuAnchor) return;
      const rect = rootRef.current?.getBoundingClientRect();
      setMenuAnchor({
        x: e.clientX - (rect?.left ?? 0),
        y: e.clientY - (rect?.top ?? 0),
      });
    },
    [rootRef, cancel, menuAnchor],
  );

  const onDesktopDoubleClick = useCallback<React.MouseEventHandler<HTMLElement>>(
    (e) => {
      if (e.target !== e.currentTarget) return;
      toggleShowDesktop();
    },
    [toggleShowDesktop],
  );

  const onDesktopKeyDown = useCallback<React.KeyboardEventHandler<HTMLElement>>(
    (e) => {
      if (e.target !== e.currentTarget) return;
      if (e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10')) return;
      e.preventDefault();
      e.stopPropagation();
      // 键盘打开：落在工作区中心（此前 Math.min(32, …) 把锚点错钳到左上角）
      const rect = rootRef.current?.getBoundingClientRect();
      setMenuAnchor({
        x: Math.max(0, (rect?.width ?? 0) / 2),
        y: Math.max(0, (rect?.height ?? 0) / 2),
      });
    },
    [rootRef],
  );

  return {
    menuAnchor,
    desktopPress,
    closeMenu,
    toggleShowDesktop,
    onDesktopContextMenu,
    onDesktopKeyDown,
    onDesktopDoubleClick,
  };
}

// ---------------------------------------------------------------------------
// 菜单渲染
// ---------------------------------------------------------------------------

const MENU_FALLBACK_W = 240;
const MENU_FALLBACK_H = 320;
const MENU_EDGE_PAD = 8;
/** 子菜单展开侧判定用的近似宽度 */
const SUBMENU_APPROX_W = 190;
/** 离场编排：wb-kf-window-close(90ms) 播完再卸载 + 余量 */
const DESK_MENU_EXIT_MS = 180;

interface MenuPosition {
  left: number;
  top: number;
  maxHeight: number;
  maxWidth: number;
}

function visibleBounds() {
  const { width, height } = getVisualViewportSize();
  const left = window.visualViewport?.offsetLeft || 0;
  const top = window.visualViewport?.offsetTop || 0;
  return { left, top, right: left + width, bottom: top + height };
}

function samePosition(a: MenuPosition, b: MenuPosition) {
  return a.left === b.left && a.top === b.top && a.maxWidth === b.maxWidth && a.maxHeight === b.maxHeight;
}

function firstEnabledItem(panel: HTMLElement | null) {
  return panel?.querySelector<HTMLButtonElement>('button[data-wb-desk-item]:not(:disabled)');
}

/** 按 id 查全局快捷键的展示文案（无绑定时返回 undefined，菜单不渲染提示槽） */
function shortcutHintFor(id: string): string | undefined {
  const def = WORKBENCH_SHORTCUT_DEFINITIONS.find((d) => d.id === id);
  return def ? formatShortcutBinding(def.binding) : undefined;
}

export interface DesktopContextMenuProps {
  /** null = 关闭；坐标相对桌面根节点 */
  anchor: DesktopMenuAnchor | null;
  wallpaper: WallpaperConfig;
  onClose: () => void;
  onShowDesktop: () => void;
}

const DesktopContextMenuComponent: React.FC<DesktopContextMenuProps> = ({
  anchor,
  wallpaper,
  onClose,
  onShowDesktop,
}) => {
  const { t } = useTranslation();
  const desktopSize = useWindowStore((s) => s.desktopSize);
  const hasWindows = useWindowStore((s) => getSortedWindows(s.windows).length > 0);
  const hasVisibleWindows = useWindowStore((s) =>
    getSortedWindows(s.windows).some((w) => !w.minimized && s.transientPhases?.[w.id] !== 'closing'),
  );

  const panelRef = useRef<HTMLDivElement | null>(null);
  const subPanelRef = useRef<HTMLDivElement | null>(null);
  const focusedItemRef = useRef<HTMLElement | null>(null);
  const [pos, setPos] = useState<MenuPosition>({ left: 0, top: 0, maxHeight: desktopSize.h, maxWidth: desktopSize.w });
  // 指针进入仅预览，首次点击确认展开，之后再次点击同一父项才收起。
  const [submenu, setSubmenu] = useState<{ key: string; source: 'hover' | 'click' | 'keyboard' } | null>(null);
  const openSub = submenu?.key ?? null;
  /** 子菜单父项的包裹层（按行 key），定位与键盘回焦用 */
  const subParentRefs = useRef(new Map<string, HTMLElement>());
  const [submenuPosition, setSubmenuPosition] = useState<(MenuPosition & { opensLeft: boolean }) | null>(null);
  const [tierSetting, setTierSetting] = useState<MaterialTierSetting>('auto');
  const [widgetsVisible, setWidgetsVisible] = useState(true);
  const open = anchor !== null;
  useLiquidGlassLens(panelRef, open);
  useLiquidGlassLens(subPanelRef, open && openSub !== null);

  // ---- 离场编排：anchor 置空后保留面板播 wb-kf-window-close，播完再卸载 ----
  const [renderedAnchor, setRenderedAnchor] = useState<DesktopMenuAnchor | null>(anchor);
  // Mount on the opening render so the focus effect and lens see the panel.
  // renderedAnchor only keeps it alive during exit.
  const mounted = open || renderedAnchor !== null;
  const renderedAnchorRef = useRef(renderedAnchor);
  const exitTimerRef = useRef<number | null>(null);
  useEffect(() => {
    renderedAnchorRef.current = renderedAnchor;
  }, [renderedAnchor]);
  useEffect(() => {
    if (anchor) {
      // 打开/重开：取消进行中的离场，面板保持挂载复播入场动画
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
      setRenderedAnchor(anchor);
      return;
    }
    // renderedAnchor 走 ref 镜像、不列入依赖：closing 置位不应重触发本 effect
    if (!renderedAnchorRef.current) return;
    // 主面板淡出时子菜单同步卸载（此前子菜单 portal 会在 body 上多挂 ~180ms）
    setSubmenu(null);
    exitTimerRef.current = window.setTimeout(() => {
      exitTimerRef.current = null;
      setRenderedAnchor(null);
    }, DESK_MENU_EXIT_MS);
  }, [anchor]);

  // 卸载兜底：清掉进行中的离场计时器，避免对已卸载组件 setState
  useEffect(
    () => () => {
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
    },
    [],
  );

  const subOpensLeft = submenuPosition?.opensLeft;
  const subClassName = `wb-desk-menu wb-glass-lens wb-desk-menu-sub${subOpensLeft ? ' wb-desk-menu-sub--left' : ''}`;

  // ---- 开合副作用：定位钳制 / 焦点管理 / 全局兜底监听 ----

  const anchorRef = useRef(anchor);
  anchorRef.current = anchor;

  const lastParentPoint = useRef<{ x: number; y: number } | null>(null);
  const hoverTimer = useRef<number | null>(null);
  const cancelHover = useCallback(() => {
    if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current);
    hoverTimer.current = null;
  }, []);
  useLayoutEffect(() => {
    if (!openSub) lastParentPoint.current = null;
    return cancelHover;
  }, [open, openSub, cancelHover]);

  const hoverRow = (event: React.PointerEvent, enter: () => void) => {
    cancelHover();
    if (event.pointerType === 'touch' || event.pointerType === 'pen') return;
    const from = lastParentPoint.current;
    const panel = subPanelRef.current?.getBoundingClientRect();
    if (from && panel && panel.width > 0) {
      // Crossing a sibling row on a diagonal path to the open portal must not
      // close it. Limit the delay to the triangle between the cursor and its edge.
      const edge = from.x < panel.left ? panel.left : from.x > panel.right ? panel.right : from.x;
      const progress = edge === from.x ? 0 : (event.clientX - from.x) / (edge - from.x);
      const dy = event.clientY - from.y;
      if (progress > 0 && progress <= 1 && dy >= (panel.top - from.y) * progress
        && dy <= (panel.bottom - from.y) * progress) {
        hoverTimer.current = window.setTimeout(enter, 300);
        return;
      }
    }
    enter();
  };

  const dismissSubmenu = useCallback(() => {
    if (subPanelRef.current?.contains(document.activeElement)) {
      panelRef.current
        ?.querySelector<HTMLButtonElement>('button[data-wb-desk-sub][aria-expanded="true"]')
        ?.focus({ preventScroll: true });
    }
    setSubmenu(null);
  }, []);

  useLayoutEffect(() => {
    if (!anchor) return;
    dismissSubmenu();
    const clampToViewport = () => {
      const activeAnchor = anchorRef.current;
      if (!activeAnchor) return;
      const el = panelRef.current;
      // 优先读 offsetWidth / offsetHeight（不受进场 transform: scale(0.95) 缩水影响）
      const rect = el?.getBoundingClientRect();
      const w = el?.offsetWidth || (rect && rect.width > 0 ? Math.ceil(rect.width) : 0) || MENU_FALLBACK_W;
      const h = el?.offsetHeight || (rect && rect.height > 0 ? Math.ceil(rect.height) : 0) || MENU_FALLBACK_H;
      // The main panel uses desktop-local coordinates, unlike its fixed portal.
      const root = el?.offsetParent?.getBoundingClientRect();
      const view = visibleBounds();
      const left = Math.max(0, view.left - (root?.left ?? 0)) + MENU_EDGE_PAD;
      const top = Math.max(0, view.top - (root?.top ?? 0)) + MENU_EDGE_PAD;
      const right = Math.min(desktopSize.w, view.right - (root?.left ?? 0)) - MENU_EDGE_PAD;
      const bottom = Math.min(desktopSize.h, view.bottom - (root?.top ?? 0)) - MENU_EDGE_PAD;
      const next = {
        left: Math.max(left, Math.min(activeAnchor.x, right - w)),
        top: Math.max(top, Math.min(activeAnchor.y, bottom - h)),
        maxHeight: Math.max(0, bottom - top),
        maxWidth: Math.max(0, right - left),
      };
      setPos((prev) => samePosition(prev, next) ? prev : next);
    };
    clampToViewport();
    const el = panelRef.current;
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(clampToViewport) : null;
    if (el) ro?.observe(el);
    const unlisten = addVisualViewportChangeListener(clampToViewport);
    const unlistenResize = registerEventEntries([{ target: 'window', type: 'resize', listener: clampToViewport }]);
    return () => {
      ro?.disconnect();
      unlisten();
      unlistenResize();
    };
  }, [anchor, desktopSize, dismissSubmenu]);

  useEffect(() => {
    if (!open) return undefined;
    const prev = document.activeElement;
    const panel = panelRef.current;
    (firstEnabledItem(panel) ?? panel)?.focus();
    return () => {
      const focused = focusedItemRef.current;
      focusedItemRef.current = null;
      const active = document.activeElement;
      if (prev instanceof HTMLElement && prev.isConnected &&
          (active === document.body || panel?.contains(active) || active === focused)) {
        prev.focus({ preventScroll: true });
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    // 焦点逃逸（hover 子菜单开合等）时的兜底关闭通道
    const onDocKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    const onWindowBlur = () => onClose();
    document.addEventListener('keydown', onDocKeyDown);
    window.addEventListener('blur', onWindowBlur);
    return () => {
      document.removeEventListener('keydown', onDocKeyDown);
      window.removeEventListener('blur', onWindowBlur);
    };
  }, [open, onClose]);

  // 打开时回读材质档 / 桌面组件设置（仅菜单展示选中态用）
  useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    void readWorkbenchSetting(MATERIAL_TIER_SETTING_KEY).then((raw) => {
      if (cancelled) return;
      const v = String(raw ?? '');
      setTierSetting(v === 'full' || v === 'reduced' || v === 'minimal' ? v : 'auto');
    });
    void readWorkbenchSetting(DESKTOP_WIDGETS_SETTING_KEY).then((raw) => {
      if (cancelled) return;
      setWidgetsVisible(String(raw ?? '') !== 'false');
    });
    return () => {
      cancelled = true;
    };
  }, [open]);

  // Portal 首帧以 visibility:hidden 测量，浏览器只能在定位完成后聚焦。
  const positioned = submenuPosition !== null;
  useLayoutEffect(() => {
    if (open && positioned && submenu?.source === 'keyboard') firstEnabledItem(subPanelRef.current)?.focus();
  }, [open, positioned, submenu]);

  // ---- 动作（菜单行来自 app.menu 的 workbench.desktop；行执行后关闭菜单，closeOnRun: false 的行先关再执行） ----

  const desktop: AppMenuDesktop = {
    hasWindows,
    hasVisibleWindows,
    wallpaper,
    wallpaperPresets: WALLPAPER_PRESETS,
    materialTier: tierSetting,
    widgetsVisible,
    showDesktopShortcut: shortcutHintFor('show-desktop'),
    exposeShortcut: shortcutHintFor('expose'),
    closeMenu: onClose,
    toggleShowDesktop: onShowDesktop,
    arrangeWindows: arrangeDesktopWindows,
    tileAllWindows: tileAllDesktopWindows,
    toggleExpose: () => useWorkbenchOverlay.getState().toggleExpose(),
    openWallpaperManager: () => {
      try {
        window.dispatchEvent(new CustomEvent(OPEN_WALLPAPER_MANAGER_EVENT));
      } catch {
        // noop
      }
    },
    setWallpaperPreset: (presetId) => {
      const next: WallpaperConfig = { kind: 'theme', value: presetId };
      logWallpaperDiag('persist', {
        source: 'context-menu',
        key: WALLPAPER_SETTING_KEY,
        value: next,
      });
      void persistWorkbenchSetting(WALLPAPER_SETTING_KEY, JSON.stringify(next), next);
    },
    setMaterialTier: (next) => {
      setTierSetting(next);
      setMaterialTier(next);
      void persistWorkbenchSetting(MATERIAL_TIER_SETTING_KEY, next, next);
      // 桌面菜单单独改材质 → 性能档位记为自定义（与设置页一致）
      void persistWorkbenchSetting('desktop.workbenchPerformanceProfile', 'custom', 'custom');
    },
    /** 桌面组件显隐：走既有 desktop.* 设置通道，WorkbenchDesktop 经热更新事件收敛 */
    setWidgetsVisible: (next) => {
      setWidgetsVisible(next);
      void persistWorkbenchSetting(DESKTOP_WIDGETS_SETTING_KEY, String(next), next);
    },
  };
  const rows = useAppMenuRows('workbench.desktop', mounted ? desktop : null, officialDesktopMenuEntries);
  const openSubRow = openSub ? rows.find((row) => row.key === openSub) : undefined;
  const subRows = openSubRow && openSubRow.kind !== 'separator' && !openSubRow.disabled && openSubRow.submenu?.length
    ? inlineAppMenuSubmenus(openSubRow.submenu)
    : null;

  useLayoutEffect(() => {
    const parent = openSub && subParentRefs.current.get(openSub)?.querySelector<HTMLElement>('[data-wb-desk-sub]');
    const panel = subPanelRef.current;
    if (!parent || !panel) {
      setSubmenuPosition(null);
      return;
    }
    const place = () => {
      const rect = parent.getBoundingClientRect();
      const viewport = visibleBounds();
      const left = viewport.left + MENU_EDGE_PAD;
      const right = viewport.right - MENU_EDGE_PAD;
      const top = viewport.top + MENU_EDGE_PAD;
      const bottom = viewport.bottom - MENU_EDGE_PAD;
      const width = panel.offsetWidth || panel.getBoundingClientRect().width || SUBMENU_APPROX_W;
      const height = panel.offsetHeight || panel.getBoundingClientRect().height;
      const opensLeft = rect.right + 2 + width > right && rect.left - 2 - width >= left;
      const stacked = !opensLeft && rect.right + 2 + width > right;
      // On narrow screens preserve the whole trigger so a second tap can close it.
      const above = rect.top - 2 - top;
      const below = bottom - rect.bottom - 2;
      const placeAbove = stacked && above > below;
      const maxHeight = Math.max(0, stacked ? Math.max(above, below) : bottom - top);
      const x = stacked ? rect.left : opensLeft ? rect.left - width - 2 : rect.right + 2;
      const y = !stacked ? rect.top - 6 : placeAbove ? rect.top - 2 - height : rect.bottom + 2;
      const next = {
        left: Math.max(left, Math.min(x, right - width)),
        top: Math.max(top, Math.min(y, bottom - height)),
        maxWidth: Math.max(0, right - left),
        maxHeight,
        opensLeft,
      };
      setSubmenuPosition((prev) => prev && prev.opensLeft === opensLeft && samePosition(prev, next) ? prev : next);
    };
    place();
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : null;
    ro?.observe(panel);
    ro?.observe(parent);
    const unlisten = addVisualViewportChangeListener(place);
    return () => {
      ro?.disconnect();
      unlisten();
    };
    // Contributions above the active item can move its origin without resizing it.
  }, [openSub, pos, rows]);

  // 插件卸载、窗口最小化等会移除或禁用当前行。不要让旧 key 在插件重载后重新展开。
  useLayoutEffect(() => {
    if (!open) return;
    if (openSub && !subRows) setSubmenu(null);
    const focused = focusedItemRef.current;
    if (!focused || (focused.isConnected && !focused.matches(':disabled'))) return;
    if (document.activeElement !== document.body && document.activeElement !== focused) return;
    (firstEnabledItem(subPanelRef.current) ?? firstEnabledItem(panelRef.current) ?? panelRef.current)?.focus();
  }, [open, openSub, subRows, rows]);

  const rememberFocus = (event: React.FocusEvent<HTMLDivElement>) => {
    focusedItemRef.current = event.target;
  };

  // ---- 键盘导航 ----

  const collectItems = (scope: HTMLElement | null, mainPanelOnly: boolean): HTMLButtonElement[] => {
    if (!scope) return [];
    return Array.from(
      scope.querySelectorAll<HTMLButtonElement>('button[data-wb-desk-item]:not(:disabled)'),
    ).filter((el) => !mainPanelOnly || !el.closest('.wb-desk-menu-sub'));
  };

  const onPanelKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!open) return;
    if (e.repeat && (e.key === 'Enter' || e.key === ' ' || e.key === 'Escape')) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    const active = document.activeElement as HTMLButtonElement | null;
    const inSub = openSub !== null && Boolean(subPanelRef.current?.contains(active));
    const atSub = inSub || active?.getAttribute('aria-expanded') === 'true';
    const items = inSub
      ? collectItems(subPanelRef.current, false)
      : collectItems(panelRef.current, true);
    const idx = active ? items.indexOf(active) : -1;
    if (!inSub && openSub && ['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) {
      setSubmenu(null);
    }

    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        items[(idx + 1 + items.length) % Math.max(items.length, 1)]?.focus();
        break;
      case 'ArrowUp':
        e.preventDefault();
        items[idx <= 0 ? items.length - 1 : idx - 1]?.focus();
        break;
      case 'Home':
        e.preventDefault();
        items[0]?.focus();
        break;
      case 'End':
        e.preventDefault();
        items[items.length - 1]?.focus();
        break;
      case 'Enter':
      case ' ':
      case 'ArrowRight': {
        const subKey = active?.dataset.wbDeskSub !== undefined
          ? [...subParentRefs.current].find(([, wrap]) => wrap.contains(active))?.[0]
          : undefined;
        if (!inSub && subKey) {
          e.preventDefault();
          setSubmenu({ key: subKey, source: 'keyboard' });
        }
        break;
      }
      case 'ArrowLeft':
        if (atSub) {
          e.preventDefault();
          dismissSubmenu();
        }
        break;
      case 'Escape':
        e.preventDefault();
        e.stopPropagation();
        if (atSub) {
          dismissSubmenu();
        } else {
          onClose();
        }
        break;
      case 'Tab':
        e.preventDefault();
        onClose();
        break;
      default:
        break;
    }
  };

  if (!mounted) return null;

  return (
    <>
      {/* backdrop 在 closing 期间保留（仅拦截，不再触发关闭）：
          离场 ~90ms 内的点击不应穿透到桌面/窗口（首次点击只收起菜单语义） */}
      <div
        className="wb-desk-menu-backdrop"
        data-wb-desk-menu-backdrop
        aria-hidden="true"
        onPointerDown={open ? onClose : undefined}
        onContextMenu={(e) => {
          e.preventDefault();
          if (open) onClose();
        }}
      />
      <div
        ref={panelRef}
        className="wb-desk-menu wb-glass-lens"
        data-wb-desk-menu
        data-phase={open ? 'open' : 'closing'}
        aria-hidden={!open || undefined}
        {...(!open ? { inert: '' } : {})}
        role="menu"
        aria-label={t('workbench:desktopMenu.label')}
        tabIndex={-1}
        style={pos}
        onPointerLeave={cancelHover}
        onPointerDownCapture={cancelHover}
        onKeyDownCapture={cancelHover}
        onKeyDown={onPanelKeyDown}
        onFocus={rememberFocus}
        onScroll={dismissSubmenu}
        onContextMenu={(e) => e.preventDefault()}
      >
        <WallpaperReplica hostRef={panelRef} enabled={open} />
        {rows.map((row) => {
          if (row.kind === 'separator' || !row.submenu) {
            return <DeskMenuRow key={row.key} row={row} onDone={onClose} onPointerEnter={(event) => hoverRow(event, dismissSubmenu)} />;
          }
          const subKey = row.key;
          return (
            <div
              key={subKey}
              ref={(el) => {
                if (el) subParentRefs.current.set(subKey, el);
                else subParentRefs.current.delete(subKey);
              }}
              className="wb-desk-menu-subwrap"
              onPointerMove={(event) => {
                if (openSub === subKey && event.pointerType === 'mouse') {
                  lastParentPoint.current = { x: event.clientX, y: event.clientY };
                }
              }}
              onPointerEnter={(event) => {
                if (openSub === subKey) return cancelHover();
                const target = event.currentTarget;
                const point = { x: event.clientX, y: event.clientY };
                hoverRow(event, () => {
                  if (!target.isConnected) return;
                  if (row.disabled) return dismissSubmenu();
                  if (subPanelRef.current?.contains(document.activeElement)) {
                    target.querySelector('button')?.focus({ preventScroll: true });
                  }
                  lastParentPoint.current = point;
                  setSubmenu({ key: subKey, source: 'hover' });
                });
              }}
            >
              <ActionItem
                icon={row.icon}
                label={row.label}
                disabled={row.disabled}
                danger={row.danger}
                testId={row.testId}
                subId={row.id}
                subOpen={openSub === subKey}
                onClick={() => {
                  if (submenu?.key === subKey && submenu.source !== 'hover') dismissSubmenu();
                  else setSubmenu({ key: subKey, source: 'click' });
                }}
              />
            </div>
          );
        })}
      </div>
      {openSubRow && subRows && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={subPanelRef}
              onPointerEnter={cancelHover}
              className={subClassName}
              role="menu"
              aria-label={openSubRow.label}
              style={{
                left: submenuPosition?.left ?? 0,
                top: submenuPosition?.top ?? 0,
                maxHeight: submenuPosition?.maxHeight,
                maxWidth: submenuPosition?.maxWidth,
                visibility: submenuPosition ? 'visible' : 'hidden',
              }}
              onKeyDown={onPanelKeyDown}
              onFocus={rememberFocus}
              onContextMenu={(e) => e.preventDefault()}
            >
              <WallpaperReplica hostRef={subPanelRef} enabled={open && openSub !== null} />
              {subRows.map((row) => <DeskMenuRow key={row.key} row={row} onDone={onClose} />)}
            </div>,
            document.body,
          )
        : null}
    </>
  );
};

export const DesktopContextMenu = React.memo(DesktopContextMenuComponent);
DesktopContextMenu.displayName = 'DesktopContextMenu';

export default DesktopContextMenu;
