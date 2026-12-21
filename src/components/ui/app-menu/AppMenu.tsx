/**
 * AppMenu - 现代化下拉菜单/右键菜单通用组件
 * 
 * 特性：
 * - 柔和的深色/浅色主题适配
 * - 更大的圆角和内边距，视觉更精致
 * - 支持图标 + 文本 + 快捷键布局
 * - 分组标题、分隔线、底部元信息
 * - 搜索框、开关控件等高级元素
 * - 子菜单支持
 * - DropdownMenu 和 ContextMenu 两种模式
 */

import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../lib/utils';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { Check as PhosphorCheck, CaretRight, MagnifyingGlass } from '@phosphor-icons/react';
import { CustomScrollArea } from '../../custom-scroll-area';
import { useOverlayCoordinator } from '../../shared/OverlayCoordinator';
import { useNestedOverlayZ } from '../../shared/OverlayLayer';
import { registerBackHandler, BACK_PRIORITY } from '@/platform/navigation/backHandlers';
import { isBackTargetActive, isMouseBack } from '@/platform/navigation/backTarget';
import { subscribeMenuBounds } from '../menuBounds';
import { aboveMenuOwner, fitMenuWidth, menuPortal, menuSpace, trackMenuAnchor } from './menuPlacement';
import { readCssDurationMs, useMotionPresence } from '@/hooks/useMotionPresence';
import { addVisualViewportChangeListener, getVisualViewportSize } from '../visualViewport';
import { registerOverlayDismiss } from '../overlayDismiss';
import {
  subscribeWorkbenchGestureFrames,
  type WorkbenchGestureFrameSignal,
} from '@/features/workbench/core/workbenchGestureFollowers';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { isMenuControl, useLongPressMenu } from '@/hooks/mobile/useLongPressMenu';
import './AppMenu.css';

// ============ Context ============

interface AppMenuContextValue {
  open: boolean;
  setOpen: (open: boolean) => void;
  triggerRef: React.RefObject<HTMLDivElement>;
  contentRef: React.RefObject<HTMLDivElement>;
  menuId: string;
  mode: 'dropdown' | 'context';
  position: { x: number; y: number };
  setPosition: (pos: { x: number; y: number }) => void;
  /** ArrowUp enters at the end. Pointer open keeps focus on the menu shell. */
  openIntentRef: React.MutableRefObject<'keyboard' | 'last' | 'pointer'>;
  openerRef: React.RefObject<HTMLElement>;
  /** 浮层归属 ownerId：非 null 时菜单打开会向 OverlayCoordinator 登记归属。 */
  overlayOwnerId: string | null;
}

const AppMenuContext = React.createContext<AppMenuContextValue | null>(null);

// ============ Overlay Owner Context ============
// 面板级 overlayOwnerId 供给：面板（owner）用 Provider 包住内容后，其中所有
// AppMenu 打开时自动向 OverlayCoordinator 登记浮层归属，无需逐个调用点传 prop。
// 默认 null（不登记），既有调用点行为不变；AppMenu 的 overlayOwnerId prop
// 优先于该 context（就近覆盖）。

const AppMenuOverlayOwnerContext = React.createContext<string | null>(null);

export interface AppMenuOverlayOwnerProviderProps {
  /** 面板自定的稳定 ownerId（如 'input-bar-composer'）；null 表示不登记。 */
  ownerId: string | null;
  children: React.ReactNode;
}

export function AppMenuOverlayOwnerProvider({ ownerId, children }: AppMenuOverlayOwnerProviderProps) {
  return (
    <AppMenuOverlayOwnerContext.Provider value={ownerId}>
      {children}
    </AppMenuOverlayOwnerContext.Provider>
  );
}

// 键盘导航的起始锚点：识别"当前选中"的菜单项（勾选态 / aria-checked）
function isCheckedMenuItem(item: HTMLElement): boolean {
  return (
    item.getAttribute('aria-checked') === 'true' ||
    item.classList.contains('app-menu-item-checked')
  );
}

const menuItemSelector = '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], .app-menu-item button';
const unavailableSelector = '[disabled], [aria-disabled="true"], [inert], [hidden], [aria-hidden="true"]';

function enabledMenuItems(menu: HTMLElement | null) {
  if (!menu) return [];
  return Array.from(menu.querySelectorAll<HTMLElement>(menuItemSelector)).filter(
    item => !item.closest(unavailableSelector) && item.closest('[role="menu"]') === menu
      && item.checkVisibility?.({ visibilityProperty: true }) !== false,
  );
}

/** Child components can replace their own rows without rerendering the shell.
 * Keep the next key in this level, without activating a neighbour by accident. */
function useMenuFocusRecovery(ref: React.RefObject<HTMLElement> | undefined, open: boolean) {
  React.useLayoutEffect(() => {
    const menu = ref?.current;
    if (!open || !menu || typeof MutationObserver === 'undefined') return;
    let focused = menu.contains(document.activeElement) ? document.activeElement : null;
    const disconnect = registerEventEntries([
      { target: menu, type: 'focusin', listener: () => { focused = document.activeElement; } },
      { target: menu, type: 'focusout', listener: event => {
        if ((event as FocusEvent).relatedTarget) focused = null;
      } },
    ]);
    const observer = new MutationObserver(() => {
      if (!focused || focused === menu || !menu.isConnected) return;
      if (document.activeElement !== focused && document.activeElement !== document.body) return;
      if (menu.contains(focused) && !focused.closest(unavailableSelector)) return;
      menu.focus({ preventScroll: true });
    });
    observer.observe(menu, {
      subtree: true, childList: true, attributeFilter: ['disabled', 'aria-disabled', 'hidden', 'aria-hidden', 'inert'],
    });
    return () => {
      disconnect();
      observer.disconnect();
    };
  }, [open, ref]);
}

function revealMenuItem(item: HTMLElement) {
  item.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}

// 右键和长按菜单的触发器可能是整行，本身不可聚焦。优先还给实际发起操作的控件。
function restoreMenuFocus(container: HTMLElement | null, opener: HTMLElement | null) {
  if (!container) return;
  const target = opener && container.contains(opener) && !opener.matches(':disabled')
    ? opener
    : container.querySelector<HTMLElement>(
      'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex]:not([tabindex="-1"]), [contenteditable="true"]',
    );
  target?.focus({ preventScroll: true });
}

function useRevealOnResize(
  ref: React.RefObject<HTMLElement> | undefined,
  size: { availableHeight: number; availableWidth: number } | null,
) {
  React.useLayoutEffect(() => {
    const active = document.activeElement;
    const menu = ref?.current;
    if (active instanceof HTMLElement && menu && active !== menu && menu.contains(active)) revealMenuItem(active);
  }, [ref, size?.availableHeight, size?.availableWidth]);
}

function focusMenuItem(item: HTMLElement) {
  item.focus({ preventScroll: true });
  revealMenuItem(item);
}

/** Portal siblings have independent roving focus, including secondary buttons in a row. */
function navigateMenu(event: React.KeyboardEvent<HTMLDivElement>) {
  const key = event.key;
  if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return;
  // A loading or empty submenu must not move focus in the parent portal.
  event.stopPropagation();
  const items = enabledMenuItems(event.currentTarget);
  if (!items.length) return;
  const active = document.activeElement?.closest<HTMLElement>(menuItemSelector);
  const current = active ? items.indexOf(active) : -1;
  const checked = current < 0 ? items.findIndex(isCheckedMenuItem) : -1;
  const next = key === 'Home' ? 0 : key === 'End' ? items.length - 1
    : current >= 0 ? current + (key === 'ArrowDown' ? 1 : -1)
    : checked >= 0 ? checked : key === 'ArrowDown' ? 0 : items.length - 1;
  event.preventDefault();
  focusMenuItem(items[(next + items.length) % items.length]);
}

/** 识别直接或间接会渲染 <button> 的 React 节点，防止 <button> 嵌套 <button>（validateDOMNesting）。 */
function isButtonLikeElement(node: React.ReactNode): boolean {
  if (!React.isValidElement(node)) return false;
  if (node.type === 'button') return true;
  if (typeof node.type === 'function' || (typeof node.type === 'object' && node.type !== null)) {
    const comp = node.type as {
      displayName?: string;
      name?: string;
      render?: { displayName?: string; name?: string };
    };
    const name = comp.displayName || comp.name || comp.render?.displayName || comp.render?.name || '';
    if (/button/i.test(name)) return true;
  }
  return false;
}

function containsButtonLikeElement(node: React.ReactNode): boolean {
  let found = false;
  React.Children.forEach(node, (child) => {
    if (found || !React.isValidElement<{ children?: React.ReactNode }>(child)) return;
    if (isButtonLikeElement(child)) {
      found = true;
      return;
    }
    const props = child.props;
    if (props?.children !== undefined && containsButtonLikeElement(props.children)) {
      found = true;
    }
  });
  return found;
}

// ============ Root Component ============

export interface AppMenuProps {
  /** 受控模式的开关状态 */
  open?: boolean;
  /** 开关状态变化回调 */
  onOpenChange?: (open: boolean) => void;
  /** 菜单模式：dropdown (下拉) 或 context (右键) */
  mode?: 'dropdown' | 'context';
  /**
   * 浮层归属 ownerId（可选）。提供后（或由 AppMenuOverlayOwnerProvider 供给），
   * 菜单打开时会 registerOwnedOverlay({ ownerId, element: contentRef })，让 owner
   * 面板的外点关闭 / back 处理把"点在菜单里"识别为面板内。默认不登记。
   */
  overlayOwnerId?: string;
  /** 根容器类名 */
  className?: string;
  children: React.ReactNode;
}

export function AppMenu({ open, onOpenChange, mode = 'dropdown', overlayOwnerId, className, children }: AppMenuProps) {
  const isControlled = open !== undefined;
  const [internalOpen, setInternalOpen] = React.useState(false);
  const [position, setPosition] = React.useState({ x: 0, y: 0 });
  const actualOpen = isControlled ? !!open : internalOpen;
  const menuId = React.useId();
  const { dismissTooltips, registerInteractiveOverlay } = useOverlayCoordinator();
  // prop 优先于 context；两者都缺省时为 null（不登记，60 消费点零破坏）。
  const contextOverlayOwnerId = React.useContext(AppMenuOverlayOwnerContext);
  const resolvedOverlayOwnerId = overlayOwnerId ?? contextOverlayOwnerId;

  const setOpen = React.useCallback(
    (next: boolean) => {
      if (next) {
        dismissTooltips();
      }
      if (!isControlled) setInternalOpen(next);
      onOpenChange?.(next);
    },
    [dismissTooltips, isControlled, onOpenChange]
  );

  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const handleKeyDown = React.useCallback(
    (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !isComposingKeyEvent(event)) {
        if (!isBackTargetActive(containerRef.current)) return;
        event.preventDefault();
        setOpen(false);
      }
    },
    [setOpen]
  );

  const contentRef = React.useRef<HTMLDivElement | null>(null);
  const openIntentRef = React.useRef<'keyboard' | 'last' | 'pointer'>('pointer');
  const openerRef = React.useRef<HTMLElement | null>(null);
  React.useLayoutEffect(() => {
    const active = document.activeElement;
    if (actualOpen) {
      openerRef.current = active instanceof HTMLElement && containerRef.current?.contains(active) ? active : null;
      return;
    }
    // A selection may hand focus to a dialog or editor. Only reclaim focus
    // still inside this menu (including a portal submenu) during its exit.
    if (contentRef.current && active?.closest(`[data-app-menu-id="${menuId}"]`) && isBackTargetActive(containerRef.current)) {
      restoreMenuFocus(containerRef.current, openerRef.current);
    }
    openerRef.current = null;
  }, [actualOpen, menuId]);

  React.useEffect(() => {
    if (!actualOpen) return;
    return registerInteractiveOverlay();
  }, [actualOpen, registerInteractiveOverlay]);

  // 📱 Android 返回键：AppMenu 是自绘浮层（非 Radix），协调器的 Escape 兜底
  // 探测不到它；在根组件统一注册 overlay 级 handler，菜单打开时返回键先关菜单。
  // 父组件重渲染更换 onOpenChange 时保留打开顺序，不能越过后开的子菜单、确认框。
  const setOpenRef = React.useRef(setOpen);
  React.useLayoutEffect(() => { setOpenRef.current = setOpen; }, [setOpen]);
  React.useEffect(() => {
    if (!actualOpen) return;
    return registerBackHandler(() => {
      // 触发器所在视图离屏时（保活视图被 inert / display:none 隐藏）让行给当前
      // 活跃层：不吞返回键、也不关用户看不见的菜单。判定挂在触发器容器上——
      // 内容层 portal 到 body / overlay 容器，反映不了宿主视图的隐藏态。
      const el = containerRef.current;
      if (!el || el.closest('[inert]') || el.offsetParent === null) return false;
      if (!isBackTargetActive(el)) return false;
      setOpenRef.current(false);
      restoreMenuFocus(el, openerRef.current);
      return true;
    }, BACK_PRIORITY.overlay);
  }, [actualOpen]);

  React.useEffect(() => {
    if (!actualOpen) return;
    const handlePress = (event: Event) => {
      if (isMouseBack(event)) return;
      const target = event.target as Node;
      const targetElement = target instanceof Element ? target : null;
      if (targetElement?.closest(`[data-app-menu-id="${menuId}"]`)) return;
      if (containerRef.current && containerRef.current.contains(target)) return;
      if (contentRef.current && contentRef.current.contains(target)) return;
      setOpen(false);
    };
    return registerOverlayDismiss(handlePress, handleKeyDown);
  }, [actualOpen, handleKeyDown, menuId, setOpen]);

  React.useEffect(() => {
    if (!actualOpen || mode !== 'context') return;
    // Coordinates belong to the pressed row. When its list moves they can
    // point at a different row. Menu and submenu scrollers are not ancestors.
    return registerEventEntries([{
      target: 'window',
      type: 'scroll',
      options: { capture: true, passive: true },
      listener: ({ target }) => {
        const row = containerRef.current;
        if (row && target instanceof Node && target.contains(row)) setOpen(false);
      },
    }]);
  }, [actualOpen, mode, setOpen]);

  return (
    <AppMenuContext.Provider value={{ open: actualOpen, setOpen, triggerRef: containerRef, contentRef, menuId, mode, position, setPosition, openIntentRef, openerRef, overlayOwnerId: resolvedOverlayOwnerId }}>
      <div ref={containerRef} className={cn('app-menu-root relative inline-flex', className)}>
        {children}
      </div>
    </AppMenuContext.Provider>
  );
}

// ============ Trigger ============

export interface AppMenuTriggerProps extends React.HTMLAttributes<HTMLElement> {
  asChild?: boolean;
  /** Treat a touch hold on this item as a context click. */
  longPress?: boolean;
  children: React.ReactNode;
}

export const AppMenuTrigger = React.forwardRef<HTMLElement, AppMenuTriggerProps>(
  ({ asChild, longPress, children, className, onClick, onContextMenu, onKeyDown, ...rest }, ref) => {
  const ctx = React.useContext(AppMenuContext);
  const touchMenu = longPress && ctx?.mode === 'context';
  const press = useLongPressMenu(undefined, !touchMenu);
  if (!ctx) return <>{children}</>;

  // 防止双 <button> 嵌套：
  // 1. 显式 asChild 或单子元素本身就是按钮（<button>/<DsButton>）时，通过 Slot 合并到子元素；
  // 2. 非 asChild 且内部包含按钮（或 context 模式容器）时，退化为非 button 容器元素，避免 <button> 包裹 <button>/<div>。
  const childCount = React.Children.count(children);
  const singleValidChild = childCount === 1 && React.isValidElement(children) ? children : null;
  const autoSlot = !asChild && singleValidChild !== null && isButtonLikeElement(singleValidChild);
  const useSlot = Boolean(asChild) || autoSlot;
  const hasNestedButton = !useSlot && containsButtonLikeElement(children);
  const useNonButtonWrapper = !useSlot && (hasNestedButton || ctx.mode === 'context');
  const Comp = (useSlot ? Slot : useNonButtonWrapper ? (ctx.mode === 'context' ? 'div' : 'span') : 'button') as React.ElementType;

  const handleClick = (e: React.MouseEvent) => {
    onClick?.(e as React.MouseEvent<HTMLElement>);
    if (e.defaultPrevented) return;

    if (ctx.mode === 'dropdown') {
      // Keyboard activation synthesizes click with detail=0; keep the keydown intent.
      if (e.detail !== 0) {
        ctx.openIntentRef.current = 'pointer';
      }
      ctx.setOpen(!ctx.open);
      return;
    }

    // Context menus should only open from the native context-menu gesture.
    // A regular left click can still bubble to the child trigger for selection,
    // but it should never leave the menu open or reopen it.
    ctx.setOpen(false);
  };

  const handleContextMenu = (e: React.MouseEvent) => {
    if (touchMenu) {
      if (isMenuControl(e)) return;
      press.onContextMenu(e);
      if (e.isPropagationStopped()) return;
      e.stopPropagation();
    }
    onContextMenu?.(e as React.MouseEvent<HTMLElement>);
    if (e.defaultPrevented && ctx.mode !== 'context') return;

    if (ctx.mode === 'context') {
      e.preventDefault();
      ctx.setPosition({ x: e.clientX, y: e.clientY });
      ctx.openIntentRef.current = 'pointer';
      ctx.setOpen(true);
    }
  };

  const handleTriggerKeyDown = (e: React.KeyboardEvent) => {
    onKeyDown?.(e as React.KeyboardEvent<HTMLElement>);
    if (e.defaultPrevented || isComposingKeyEvent(e)) return;
    // 进场两帧内焦点仍在入口，不能让外层 Popover 先收到这次 Escape。
    if (ctx.open && e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      ctx.setOpen(false);
      return;
    }
    const keyboardContext = e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10');
    if (ctx.mode === 'context' && keyboardContext) {
      if (touchMenu && isMenuControl(e)) return;
      e.preventDefault();
      e.stopPropagation();
      const rect = e.currentTarget.getBoundingClientRect();
      ctx.setPosition({
        x: rect.left + Math.min(16, rect.width / 2),
        y: rect.top + Math.min(16, rect.height / 2),
      });
      ctx.openIntentRef.current = 'keyboard';
      ctx.setOpen(true);
      return;
    }
    if (
      ctx.mode === 'dropdown' &&
      (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ')
    ) {
      e.preventDefault();
      ctx.openIntentRef.current = e.key === 'ArrowUp' ? 'last' : 'keyboard';
      ctx.setOpen(true);
    }
  };

  return (
    <Comp
      ref={ref}
      id={ctx.menuId + '-trigger'}
      type={useSlot || useNonButtonWrapper ? undefined : 'button'}
      aria-haspopup="menu"
      aria-expanded={ctx.open}
      {...(touchMenu ? press : undefined)}
      onClick={handleClick}
      onContextMenu={handleContextMenu}
      onKeyDown={handleTriggerKeyDown}
      className={cn('app-menu-trigger', useNonButtonWrapper && ctx.mode !== 'context' && 'inline-flex', className)}
      {...rest}
    >
      {children}
    </Comp>
  );
  }
);
AppMenuTrigger.displayName = 'AppMenuTrigger';

// ============ Content ============

export interface AppMenuContentProps extends React.HTMLAttributes<HTMLDivElement> {
  align?: 'start' | 'center' | 'end';
  /** 视口边缘避让内边距（默认 8px） */
  collisionPadding?: number;
  /** 菜单宽度 */
  width?: number | string;
  /** 菜单最大高度（超出后滚动） */
  maxHeight?: number | string;
  /** 是否显示搜索框 */
  showSearch?: boolean;
  /** 搜索框占位符 */
  searchPlaceholder?: string;
  /** 搜索值 */
  searchValue?: string;
  /** 搜索值变化回调 */
  onSearchChange?: (value: string) => void;
}

export function AppMenuContent({
  className,
  align = 'start',
  collisionPadding = 8,
  width,
  maxHeight,
  showSearch,
  searchPlaceholder,
  searchValue,
  onSearchChange,
  children,
  style,
  onKeyDown,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  ...rest
}: AppMenuContentProps) {
  const ctx = React.useContext(AppMenuContext);
  const { t } = useTranslation('app_menu');
  const { registerOwnedOverlay } = useOverlayCoordinator();
  // 嵌套层级感知：从最近的 <OverlayLayerProvider> 读取基准 z-index 并抬升一档；
  // 没有 Provider 时退化为默认 popover 档（行为与未引入 Provider 前一致）。
  const nestedZ = useNestedOverlayZ();
  const [position, setPosition] = React.useState<{
    top: number;
    left: number;
    origin: 'top' | 'bottom';
    originX: number;
    availableWidth: number;
    inlineLimit?: number;
    availableHeight: number;
    ownerZ?: number;
    /** 下拉菜单上下都放不下时被限高（内部滚动） */
    constrained?: boolean;
  }>({ top: 0, left: 0, origin: 'top', originX: 0, availableWidth: 0, availableHeight: 0 });
  const [internalSearchValue, setInternalSearchValue] = React.useState('');
  const menuViewport = React.useRef<HTMLDivElement>(null);
  const fallbackContentRef = React.useRef<HTMLDivElement | null>(null);
  const contentRef = ctx?.contentRef ?? fallbackContentRef;
  const portalContainerRef = React.useRef<Element | null>(null);
  const searchInputRef = React.useRef<HTMLInputElement>(null);
  const isOpen = !!ctx?.open;
  const menuMode = ctx?.mode;
  const changeOpen = React.useRef(ctx?.setOpen);
  React.useLayoutEffect(() => { changeOpen.current = ctx?.setOpen; }, [ctx?.setOpen]);
  const triggerRef = ctx?.triggerRef;
  const contextPositionX = ctx?.position.x ?? 0;
  const contextPositionY = ctx?.position.y ?? 0;
  const presence = useMotionPresence(isOpen, {
    exitMs: readCssDurationMs('--dropdown-close-dur', 150),
    enter: 'transition',
  });
  const shouldRender = presence.mounted;
  const isClosing = presence.exiting;
  // Retain the same portal during exit even when the owner has just unmounted.
  const portalTarget = shouldRender && typeof document !== 'undefined'
    ? menuPortal(triggerRef?.current) ?? portalContainerRef.current ?? document.body
    : null;
  useRevealOnResize(contentRef, position);
  useMenuFocusRecovery(contentRef, isOpen && shouldRender);
  const resolvedSearchPlaceholder = searchPlaceholder || t('app_menu.search.placeholder');

  const actualSearchValue = searchValue !== undefined ? searchValue : internalSearchValue;
  const handleSearchChange = (value: string) => {
    if (onSearchChange) {
      onSearchChange(value);
    } else {
      setInternalSearchValue(value);
    }
  };

  // 浮层归属登记：ownerId 存在且菜单可见（含关闭动画期）时登记 contentRef。
  // effect 挂在 shouldRender 上而非 isOpen：portal 内容在 shouldRender 置 true
  // 的那次 commit 才挂载，effect 于 commit 后执行，此时 contentRef.current 必已
  // 就绪（挂在 isOpen/根组件上首开时 ref 还是 null，会被登记表判为无效登记）。
  // 附带 selector 兜底：子菜单 SubContent 各自 portal 到同层容器、不在 contentRef
  // 之内，但同样带 data-app-menu-id，selector 让点在飞出层里也判为归属内。
  // 无 Provider 时 registerOwnedOverlay 为 noop，cleanup 幂等。
  const overlayOwnerId = ctx?.overlayOwnerId ?? null;
  const menuId = ctx?.menuId;
  React.useEffect(() => {
    if (!shouldRender || !overlayOwnerId || !menuId) return;
    const element = contentRef.current;
    if (!element) return;
    return registerOwnedOverlay({
      ownerId: overlayOwnerId,
      element,
      selector: `[data-app-menu-id="${menuId}"]`,
    });
  }, [contentRef, menuId, overlayOwnerId, portalTarget, registerOwnedOverlay, shouldRender]);

  React.useLayoutEffect(() => {
    if (typeof document === 'undefined') return;
    portalContainerRef.current = portalTarget;
    if (!isOpen || !shouldRender) return;

    const updatePosition = () => {
      const contentEl = contentRef.current;
      if (!contentEl || contentEl.dataset.wbGestureFollow === 'drag') return;

      // Keep collision placement independent from ui-zoom-fade-in transforms.
      const contentRect = {
        width: contentEl.offsetWidth,
        height: contentEl.offsetHeight,
      };
      // 软键盘感知：用 visualViewport 尺寸做边界（键盘弹出时 innerHeight 不变，
      // 只有 visualViewport.height 缩小），桌面端两者相等、行为不变。
      const viewport = getVisualViewportSize();
      const pad = Math.max(0, collisionPadding);
      const bounds = menuSpace(contentEl, viewport, pad);
      const availableWidth = bounds.width;
      const inlineLimit = contentRect.width >= availableWidth ? availableWidth : undefined;
      const ownerZ = aboveMenuOwner(triggerRef?.current);
      contentRect.width = Math.min(contentRect.width, availableWidth);
      let anchorX: number;
      const gap = 6;
      let top: number;
      let left: number;
      let origin: 'top' | 'bottom' = 'top';
      let constrainedHeight: number | null = null;

      if (menuMode === 'context') {
        // 默认以点击点为左上角向下展开；下方空间不足时，改用同一点击点
        // 作为左下角向上展开。最后仍走统一边界钳位，处理菜单高于视口等极端情况。
        const pointY = bounds.y(contextPositionY);
        const fitsBelow = pointY + contentRect.height <= bounds.bottom;
        top = fitsBelow ? pointY : pointY - contentRect.height;
        left = anchorX = bounds.x(contextPositionX);
        if (!fitsBelow) origin = 'bottom';
        // Keep the scroll container after its first constrained measurement.
        if (Math.max(contentRect.height, contentEl.scrollHeight) > bounds.bottom - bounds.top) {
          constrainedHeight = Math.max(0, Math.floor(bounds.bottom - bounds.top));
        }
      } else {
        // 下拉菜单模式：使用触发器位置
        const triggerEl = triggerRef?.current;
        if (!triggerEl) return;
        const triggerRect = bounds.rect(triggerEl);

        // 下方放得下就向下；否则上方放得下就向上；两边都放不下时选空间大的一侧，
        // 并把菜单高度限制在该侧（内部滚动）。之前两边都放不下时整体贴到视口底部，
        // 菜单会盖住自己的触发按钮和顶部状态栏（导图「更多操作」这类长菜单）。
        // 限高菜单的滚动在内层。测量未裁切内容，防止位置观察器把收缩后的
        // 高度误当成自然高度，再次展开菜单并遮住触发器。
        const inner = menuViewport.current;
        const overflow = inner ? Math.max(0, inner.scrollHeight - inner.clientHeight) : 0;
        const desiredHeight = Math.max(contentRect.height + overflow, contentEl.scrollHeight);
        const naturalHeight = typeof maxHeight === 'number' ? Math.min(maxHeight, desiredHeight) : desiredHeight;
        const spaceBelow = bounds.bottom - (triggerRect.bottom + gap);
        const spaceAbove = triggerRect.top - gap - bounds.top;
        if (naturalHeight <= spaceBelow) {
          top = triggerRect.bottom + gap;
        } else if (naturalHeight <= spaceAbove) {
          top = triggerRect.top - gap - naturalHeight;
          origin = 'bottom';
        } else if (spaceBelow >= spaceAbove) {
          top = triggerRect.bottom + gap;
          constrainedHeight = Math.max(0, Math.floor(spaceBelow));
        } else {
          constrainedHeight = Math.max(0, Math.floor(spaceAbove));
          top = triggerRect.top - gap - constrainedHeight;
          origin = 'bottom';
        }
        if (constrainedHeight !== null) contentRect.height = constrainedHeight;

        const fraction = align === 'start' ? 0 : align === 'center' ? 0.5 : 1;
        anchorX = triggerRect.left + triggerRect.width * fraction;
        left = anchorX - contentRect.width * fraction;
      }

      // 边界检测
      left = Math.max(bounds.left, Math.min(left, bounds.right - contentRect.width));
      const originX = Math.min(contentRect.width, Math.max(0, anchorX - left));

      const maxTop = bounds.bottom - contentRect.height;
      top = Math.max(bounds.top, Math.min(top, maxTop));
      const remainingToBottom = Math.max(0, Math.floor(bounds.bottom - top));
      const availableHeight = constrainedHeight !== null
        ? Math.min(constrainedHeight, remainingToBottom)
        : remainingToBottom;
      const constrained = constrainedHeight !== null;

      setPosition((prev) => (
        prev.top === top
        && prev.left === left
        && prev.origin === origin
        && prev.originX === originX
        && prev.availableWidth === availableWidth
        && prev.inlineLimit === inlineLimit
        && prev.ownerZ === ownerZ
        && prev.availableHeight === availableHeight
        && prev.constrained === constrained
          ? prev
          : { top, left, origin, originX, availableWidth, inlineLimit, availableHeight, constrained, ownerZ }
      ));
    };

    // Workbench drag frames are emitted after WindowShell writes its transform.
    // Apply the same delta immediately; a follower rAF would lag by one frame.
    // On release, suppress the dropdown transition while the anchor commits,
    // otherwise the menu animates from the old unanchored position.
    const clearGestureFollow = (reposition: boolean) => {
      const el = contentRef.current;
      if (!el) return;
      const wasFollowing = el.dataset.wbGestureFollow === 'drag';
      if (!wasFollowing) {
        if (reposition) updatePosition();
        return;
      }
      delete el.dataset.wbGestureFollow;
      el.style.removeProperty('--wb-follow-x');
      el.style.removeProperty('--wb-follow-y');
      el.dataset.wbGestureRelease = 'true';
      // Flush the no-transition state before React commits the new left/top.
      void el.offsetWidth;
      if (reposition) updatePosition();
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          if (el.isConnected) delete el.dataset.wbGestureRelease;
        });
      });
    };
    const handleGestureFrame = (signal: WorkbenchGestureFrameSignal) => {
      const el = contentRef.current;
      if (!el) return;
      if (signal.phase === 'drag') {
        el.dataset.wbGestureFollow = 'drag';
        el.style.setProperty('--wb-follow-x', `${signal.x ?? 0}px`);
        el.style.setProperty('--wb-follow-y', `${signal.y ?? 0}px`);
        return;
      }
      clearGestureFollow(true);
    };

    let stopTracking: (() => void) | undefined;
    const observe = () => {
      const anchor = triggerRef?.current;
      const content = contentRef.current;
      if (anchor && content) {
        stopTracking = trackMenuAnchor(anchor, content, updatePosition, () => changeOpen.current?.(false));
      }
    };
    observe();
    const rafId = requestAnimationFrame(() => {
      // An initially-open controlled menu mounts before its parent's ref.
      if (!stopTracking) observe();
      else updatePosition();
    });
    window.addEventListener('resize', updatePosition, { passive: true });
    window.addEventListener('scroll', updatePosition, { capture: true, passive: true });
    // 软键盘弹出/收起只反映在 visualViewport 上（对照 ComposerPanelOverlay）；
    // window 监听保留作兜底，桌面无 visualViewport 变化时行为等价。
    const removeVisualViewportListener = addVisualViewportChangeListener(updatePosition);
    const removeBoundsListener = subscribeMenuBounds(updatePosition);
    const unsubscribeGestureFrames = subscribeWorkbenchGestureFrames(handleGestureFrame, () => triggerRef?.current);
    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
      stopTracking?.();
      removeVisualViewportListener();
      removeBoundsListener();
      unsubscribeGestureFrames();
    };
  }, [align, collisionPadding, contentRef, contextPositionX, contextPositionY, isOpen, maxHeight, menuMode, portalTarget, shouldRender, triggerRef]);

  // 打开后建立键盘入口；timer 必须随 close/reopen 清理，避免旧会话抢焦点。
  // 指针打开：焦点落在菜单容器（tabIndex=-1），避免第一项出现"假悬浮"高亮。
  // 键盘打开：按 APG 把焦点交给当前选中项或第一项。
  React.useEffect(() => {
    if (!isOpen || !shouldRender || !presence.shown) return undefined;
    const timer = window.setTimeout(() => {
      // 进场期间可能已切换工作台窗口，portal 本身仍然可见。
      if (!isOpen || !isBackTargetActive(triggerRef?.current ?? null)) return;
      // RUST-FIX(RF-W18-app-menu-open-focus-race): presence.shown 要等进入过渡的两帧；原版这之前焦点已进入本菜单（如键盘展开的子菜单项）也会被抢回容器
      const active = document.activeElement;
      if (menuId && active && active !== contentRef.current && active.closest(`[data-app-menu-id="${menuId}"]`)) return;
      if (showSearch && searchInputRef.current) {
        searchInputRef.current.focus({ preventScroll: true });
        return;
      }
      const items = enabledMenuItems(contentRef.current);
      const checked = items.find(isCheckedMenuItem);
      const intent = ctx?.openIntentRef.current;
      const target = checked ?? items[intent === 'last' ? items.length - 1 : 0];
      if (intent !== 'pointer' && target) {
        focusMenuItem(target);
      } else {
        contentRef.current?.focus({ preventScroll: true });
        if (checked) revealMenuItem(checked);
      }
    }, showSearch ? 50 : 0);
    return () => window.clearTimeout(timer);
  }, [contentRef, ctx?.openIntentRef, isOpen, menuId, presence.shown, shouldRender, showSearch, triggerRef]);

  const handleContentKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event);
    if (!ctx || isComposingKeyEvent(event)) return;
    if (event.defaultPrevented) {
      // A dialog's native focus trap may already have handled Tab before
      // React sees it. Keep the trap's destination and dismiss the old menu.
      if (event.key === 'Tab' && !document.activeElement?.closest(`[data-app-menu-id="${ctx.menuId}"]`)) {
        ctx.setOpen(false);
      }
      return;
    }
    const editing = event.target instanceof HTMLElement && event.target.closest('input, textarea, [contenteditable="true"]');
    if (editing && (event.key === 'Home' || event.key === 'End')) {
      // At an already reached boundary Chromium can scroll the whole menu
      // instead of moving the search caret. Keep normal editing and selection.
      const input = searchInputRef.current;
      if (input && editing === input && input.selectionStart === input.selectionEnd &&
        input.selectionStart === (event.key === 'Home' ? 0 : input.value.length)) {
        event.preventDefault();
      }
      return;
    }
    if (editing && editing !== searchInputRef.current && event.key.startsWith('Arrow')) return;
    switch (event.key) {
      case 'Escape':
      case 'Tab': {
        // Resume native Tab traversal at the trigger, not at the body portal.
        if (event.key === 'Escape') event.preventDefault();
        event.stopPropagation();
        ctx.setOpen(false);
        restoreMenuFocus(ctx.triggerRef.current, ctx.openerRef.current);
        break;
      }
      default:
        navigateMenu(event);
    }
  };

  if (!ctx || !portalTarget) return null;
  const triggerId = triggerRef?.current?.querySelector('.app-menu-trigger')?.id;
  const zIndex = position.ownerZ ? Math.max(position.ownerZ, nestedZ ?? 0) : nestedZ;

  return createPortal(
    <div
      ref={contentRef}
      role="menu"
      data-app-menu-id={ctx.menuId}
      data-state={isClosing || !isOpen ? 'closed' : 'open'}
      tabIndex={-1}
      aria-hidden={isClosing || !isOpen ? true : undefined}
      // P3-9 可访问名兜底：调用方未给 aria-label/labelledby 时，下拉菜单
      // 用触发器（按钮文本或其 aria-label）作为菜单名；context 模式触发器
      // 是大面积内容区，使用简短的通用名称。
      aria-label={ariaLabel ?? (!ariaLabelledBy && ctx.mode === 'context' ? t('common:actions.actions') : undefined)}
      aria-labelledby={
        ariaLabelledBy ??
        (ariaLabel || ctx.mode !== 'dropdown' ? undefined : triggerId || `${ctx.menuId}-trigger`)
      }
      className={cn(
        'app-menu-content',
        !maxHeight && 'max-h-[min(var(--radix-dropdown-menu-content-available-height,80dvh),calc(100dvh-1.5rem))] overflow-y-auto overscroll-contain',
        position.origin === 'bottom' ? 'app-menu-origin-bottom' : 'app-menu-origin-top',
        position.constrained && 'app-menu-constrained',
        isOpen && presence.shown && 'app-menu-open',
        isClosing && 'app-menu-closing',
        className
      )}
      style={{
        position: 'fixed',
        top: position.top,
        left: position.left,
        width: typeof width === 'number' && position.availableWidth ? Math.min(width, position.availableWidth) : width,
        // 保持在所属弹层之上，无 owner 时沿用 CSS 的默认层级。
        // 调用方传入的 style.zIndex 优先级最高（兼容显式覆盖）。
        ...(zIndex !== null ? { zIndex } : {}),
        // Use the actual anchor only after layout, including menus clamped to a screen edge.
        transformOrigin: position.availableWidth ? `${position.originX}px ${position.origin}` : undefined,
        '--app-menu-available-width': position.availableWidth ? `${position.availableWidth}px` : undefined,
        ...(maxHeight ? {
          maxHeight: position.availableHeight
            ? `min(${typeof maxHeight === 'number' ? `${maxHeight}px` : maxHeight}, ${position.availableHeight}px)`
            : maxHeight,
          display: 'flex',
          flexDirection: 'column' as const,
          overflow: 'hidden',
        } : {}),
        '--app-menu-available-height': position.availableHeight
          ? `${position.availableHeight}px`
          : undefined,
        '--radix-dropdown-menu-content-available-height': position.availableHeight
          ? `${position.availableHeight}px`
          : undefined,
        ...style,
        ...fitMenuWidth(style, position.inlineLimit),
      } as React.CSSProperties}
      onKeyDown={handleContentKeyDown}
      {...rest}
    >
      {showSearch && (
        <label className="app-menu-search" style={{ flexShrink: 0 }}>
          <MagnifyingGlass className="app-menu-search-icon" aria-hidden />
          <input
            ref={searchInputRef}
            type="search"
            className="app-menu-search-input ds-search-input"
            aria-label={resolvedSearchPlaceholder}
            placeholder={resolvedSearchPlaceholder}
            value={actualSearchValue}
            onChange={(e) => handleSearchChange(e.target.value)}
            onClick={(e) => e.stopPropagation()}
          />
        </label>
      )}
      <AppMenuSubLevelProvider hoverDelay={220}>
        {maxHeight ? (
          <CustomScrollArea viewportRef={menuViewport} viewportClassName="overscroll-contain" style={{ flex: 1, minHeight: 0 }}>
            {children}
          </CustomScrollArea>
        ) : (
          children
        )}
      </AppMenuSubLevelProvider>
    </div>,
    portalTarget
  );
}

// ============ Group ============

export interface AppMenuGroupProps extends React.HTMLAttributes<HTMLDivElement> {
  /** 分组标题 */
  label?: string;
}

export function AppMenuGroup({ label, className, children, ...rest }: AppMenuGroupProps) {
  return (
    <div className={cn('app-menu-group', className)} role="group" aria-label={label} {...rest}>
      {label && <div className="app-menu-group-label">{label}</div>}
      {children}
    </div>
  );
}

// ============ Item ============

export interface AppMenuItemProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  /** 左侧图标 */
  icon?: React.ReactNode;
  /** 快捷键显示 */
  shortcut?: string;
  /** 是否危险操作（红色） */
  destructive?: boolean;
  /** 是否禁用 */
  disabled?: boolean;
  /** 是否选中状态 */
  checked?: boolean;
  /** 右侧额外内容 */
  suffix?: React.ReactNode;
}

export const AppMenuItem = React.forwardRef<HTMLButtonElement, AppMenuItemProps>(
  ({ className, icon, children, shortcut, destructive, disabled, checked, suffix, onClick, onKeyDown, onMouseEnter, type = 'button', tabIndex = -1, ...rest }, ref) => {
    const ctx = React.useContext(AppMenuContext);
    const hasNestedButton = containsButtonLikeElement(children) || containsButtonLikeElement(suffix);
    const itemClassName = cn(
      'app-menu-item',
      destructive && 'app-menu-item-destructive',
      disabled && 'app-menu-item-disabled',
      checked && 'app-menu-item-checked',
      className
    );
    const handleMouseEnter = (event: React.MouseEvent<HTMLElement>) => {
      onMouseEnter?.(event as React.MouseEvent<HTMLButtonElement>);
      if (typeof children !== 'string' || rest.title) return;
      const label = event.currentTarget.querySelector<HTMLElement>(':scope > .app-menu-item-content');
      if (label) label.title = label.scrollWidth > label.clientWidth || label.scrollHeight > label.clientHeight ? children : '';
    };
    const inner = (
      <>
        {icon && <span className="app-menu-item-icon">{icon}</span>}
        <span className="app-menu-item-content">{children}</span>
        {checked !== undefined && (
          <span className="app-menu-item-check">
            {checked && (
              <Slot aria-hidden>
                <PhosphorCheck size={16} weight="bold" />
              </Slot>
            )}
          </span>
        )}
        {suffix && <span className="app-menu-item-suffix">{suffix}</span>}
        {shortcut && <span className="app-menu-item-shortcut">{shortcut}</span>}
      </>
    );

    if (hasNestedButton) {
      return (
        <div
          ref={ref as unknown as React.Ref<HTMLDivElement>}
          role="menuitem"
          aria-disabled={disabled || undefined}
          aria-current={checked && !rest.role ? true : undefined}
          tabIndex={tabIndex}
          className={itemClassName}
          onMouseEnter={handleMouseEnter}
          onClick={(event) => {
            if (disabled || isMenuControl(event)) return;
            onClick?.(event as unknown as React.MouseEvent<HTMLButtonElement>);
            if (event.defaultPrevented) return;
            ctx?.setOpen(false);
          }}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget || isComposingKeyEvent(event)) return;
            onKeyDown?.(event as unknown as React.KeyboardEvent<HTMLButtonElement>);
            if (event.defaultPrevented || disabled) return;
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              event.currentTarget.click();
            }
          }}
          {...(rest as unknown as React.HTMLAttributes<HTMLDivElement>)}
        >
          {inner}
        </div>
      );
    }

    return (
      <button
        ref={ref}
        type={type}
        role="menuitem"
        disabled={disabled}
        aria-current={checked && !rest.role ? true : undefined}
        tabIndex={tabIndex}
        className={itemClassName}
        onMouseEnter={handleMouseEnter}
        onClick={(event) => {
          if (disabled) return;
          onClick?.(event);
          if (event.defaultPrevented) return;
          ctx?.setOpen(false);
        }}
        onKeyDown={onKeyDown}
        {...rest}
      >
        {inner}
      </button>
    );
  }
);
AppMenuItem.displayName = 'AppMenuItem';

// ============ Sub 同级互斥协调 ============
// 同一层级（同一个 Content / SubContent 下）的多个 AppMenuSub 互斥：
// 打开一个时其余自动关闭。openOnClick 模式没有 mouseleave 收合路径，
// 没有协调器时多个飞出层会同时叠加显示。
interface AppMenuSubLevelContextValue {
  activeSubId: string | null;
  hoverDelay: number;
  protectUntil: React.MutableRefObject<number>;
  setActiveSubId: React.Dispatch<React.SetStateAction<string | null>>;
}

const AppMenuSubLevelContext = React.createContext<AppMenuSubLevelContextValue | null>(null);

/** Share sibling selection inside an existing menu shell. Click and keyboard never wait. */
export function AppMenuSubLevelProvider({ children, hoverDelay = 0 }: { children: React.ReactNode; hoverDelay?: number }) {
  const [activeSubId, setActiveSubId] = React.useState<string | null>(null);
  const protectUntil = React.useRef(0);
  const value = React.useMemo(
    () => ({ activeSubId, setActiveSubId, hoverDelay, protectUntil }),
    [activeSubId, hoverDelay],
  );
  return (
    <AppMenuSubLevelContext.Provider value={value}>
      {children}
    </AppMenuSubLevelContext.Provider>
  );
}

// ============ SubMenu ============

export interface AppMenuSubProps {
  children: React.ReactNode;
  openOnClick?: boolean;
}

interface AppMenuSubContextValue {
  open: boolean;
  setOpen: (open: boolean) => void;
  triggerRef: React.RefObject<HTMLDivElement>;
  contentRef: React.RefObject<HTMLDivElement>;
  openOnClick: boolean;
  focusRequest: { intent: 'keyboard' | 'pointer' } | null;
  openSub: () => void;
  hoverSub: () => void;
  openWithFocus: (intent: 'keyboard' | 'pointer') => void;
  closeSub: () => void;
  scheduleClose: () => void;
}

const AppMenuSubContext = React.createContext<AppMenuSubContextValue | null>(null);

export function AppMenuSub({ children, openOnClick = false }: AppMenuSubProps) {
  const isCoarsePointer = useMediaQuery('(pointer: coarse)');
  const shouldOpenOnClick = openOnClick || isCoarsePointer;
  const [open, setOpen] = React.useState(false);
  const [focusRequest, setFocusRequest] = React.useState<AppMenuSubContextValue['focusRequest']>(null);
  const triggerRef = React.useRef<HTMLDivElement>(null);
  const contentRef = React.useRef<HTMLDivElement>(null);
  const hoverTimerRef = React.useRef<number | null>(null);
  const subId = React.useId();
  const levelCtx = React.useContext(AppMenuSubLevelContext);
  const hoverDelay = levelCtx?.hoverDelay ?? 0;
  const protectUntil = levelCtx?.protectUntil;

  // Crossing a neighbouring row on the way to the flyout must not replace it.
  // Project the previous pointer position onto the flyout's near edge, including left flips.
  React.useEffect(() => {
    if (!open || shouldOpenOnClick || !hoverDelay || !protectUntil) return;
    let previous: MouseEvent | undefined;
    const dispose = registerEventEntries([{
      target: 'document', type: 'mousemove', listener: (event) => {
        const point = event as MouseEvent;
        const from = previous;
        previous = point;
        const panel = contentRef.current;
        if (!panel || !from || panel.contains(point.target as Node)) {
          protectUntil.current = 0;
          return;
        }
        const rect = panel.getBoundingClientRect();
        const edge = from.clientX < rect.left ? rect.left : rect.right;
        const progress = (point.clientX - from.clientX) / (edge - from.clientX);
        const movingInside = progress > 0 && progress <= 1
          && point.clientY >= from.clientY + progress * (rect.top - from.clientY)
          && point.clientY <= from.clientY + progress * (rect.bottom - from.clientY);
        protectUntil.current = movingInside ? Date.now() + 360 : 0;
      },
    }]);
    return () => {
      dispose();
      protectUntil.current = 0;
    };
  }, [hoverDelay, open, protectUntil, shouldOpenOnClick]);

  const clearHoverTimer = React.useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);

  const claimActive = React.useCallback(() => {
    levelCtx?.setActiveSubId(subId);
  }, [levelCtx, subId]);

  const releaseActive = React.useCallback(() => {
    levelCtx?.setActiveSubId((cur) => (cur === subId ? null : cur));
  }, [levelCtx, subId]);

  const openSub = React.useCallback(() => {
    clearHoverTimer();
    claimActive();
    setOpen(true);
  }, [claimActive, clearHoverTimer]);

  const openWithFocus = (intent: 'keyboard' | 'pointer') => {
    openSub();
    setFocusRequest({ intent });
  };

  const closeSub = React.useCallback(() => {
    clearHoverTimer();
    releaseActive();
    setOpen(false);
  }, [clearHoverTimer, releaseActive]);

  // 系统返回与子菜单内的 ArrowLeft / Escape 一样，只收起本级并归焦父项。
  // 父菜单退场动画仍保留子树，故同时检查根的打开状态及触发器所属视图。
  const root = React.useContext(AppMenuContext);
  const rootTrigger = root?.triggerRef;
  const closeSubRef = React.useRef(closeSub);
  React.useLayoutEffect(() => { closeSubRef.current = closeSub; }, [closeSub]);
  React.useEffect(() => {
    if (!open || !root?.open) return;
    return registerBackHandler(() => {
      if (!isBackTargetActive(rootTrigger?.current ?? null)) return false;
      closeSubRef.current();
      triggerRef.current?.focus({ preventScroll: true });
      return true;
    }, BACK_PRIORITY.overlay);
  }, [open, root?.open, rootTrigger]);

  const scheduleHover = React.useCallback((action: () => void, delay: number) => {
    clearHoverTimer();
    if (!delay) return action();
    const limit = Date.now() + 1200;
    const commit = () => {
      if (protectUntil && Date.now() < Math.min(limit, protectUntil.current)) {
        hoverTimerRef.current = window.setTimeout(commit, 80);
      } else {
        action();
      }
    };
    hoverTimerRef.current = window.setTimeout(commit, delay);
  }, [clearHoverTimer, protectUntil]);

  const hoverSub = () => scheduleHover(openSub, open ? 0 : hoverDelay);
  const scheduleClose = () => {
    if (shouldOpenOnClick) return;
    if (!open) return clearHoverTimer();
    scheduleHover(closeSub, hoverDelay ? 360 : 120);
  };

  // The parent's exit transition retains this React subtree. Its portal must
  // stop accepting input immediately and stay collapsed on a quick reopen.
  const parentSub = React.useContext(AppMenuSubContext);
  const parentOpen = (root?.open ?? true) && (parentSub?.open ?? true);
  React.useLayoutEffect(() => {
    if (!parentOpen) closeSub();
    if (!open) {
      setFocusRequest(null);
      // The owner may be disabled, scrolled away, or replaced by a sibling.
      if (parentOpen && contentRef.current?.contains(document.activeElement)) {
        triggerRef.current?.closest<HTMLElement>('[role="menu"]')?.focus({ preventScroll: true });
      }
    }
  }, [closeSub, open, parentOpen]);

  // 同级互斥：另一个同级子菜单成为激活项时，本子菜单立即收合
  const levelActiveSubId = levelCtx?.activeSubId;
  React.useEffect(() => {
    if (!levelCtx) return;
    if (open && levelActiveSubId !== subId) {
      clearHoverTimer();
      setOpen(false);
    }
  }, [clearHoverTimer, levelActiveSubId, levelCtx, open, subId]);

  React.useEffect(() => {
    return () => {
      clearHoverTimer();
    };
  }, [clearHoverTimer]);
  
  return (
    <AppMenuSubContext.Provider value={{
      open: open && parentOpen,
      setOpen,
      triggerRef,
      contentRef,
      openOnClick: shouldOpenOnClick,
      focusRequest,
      openSub,
      hoverSub,
      openWithFocus,
      closeSub,
      scheduleClose,
    }}>
      <div 
        className="app-menu-sub"
        onMouseLeave={shouldOpenOnClick ? undefined : scheduleClose}
        onBlur={(event) => {
          if (event.defaultPrevented) return;
          const next = event.relatedTarget;
          if (next instanceof Node && (contentRef.current?.contains(next) || triggerRef.current?.contains(next))) return;
          scheduleClose();
        }}
      >
        {children}
      </div>
    </AppMenuSubContext.Provider>
  );
}

export interface AppMenuSubTriggerProps extends React.HTMLAttributes<HTMLDivElement> {
  icon?: React.ReactNode;
  disabled?: boolean;
}

export function AppMenuSubTrigger({ icon, children, disabled, className, onClick, onKeyDown, onMouseEnter, ...rest }: AppMenuSubTriggerProps) {
  const subCtx = React.useContext(AppMenuSubContext);
  const triggerId = React.useId();
  const closeSub = subCtx?.closeSub;
  React.useLayoutEffect(() => {
    // Cancel pending hover as well as any already open choices.
    if (disabled) closeSub?.();
  }, [closeSub, disabled]);

  return (
    <div
      ref={subCtx?.triggerRef}
      id={triggerId}
      role="menuitem"
      aria-haspopup="menu"
      aria-expanded={subCtx?.open}
      aria-disabled={disabled || undefined}
      tabIndex={-1}
      className={cn(
        'app-menu-item app-menu-sub-trigger',
        disabled && 'app-menu-item-disabled',
        className
      )}
      onMouseEnter={(event) => {
        onMouseEnter?.(event);
        if (event.defaultPrevented) return;
        if (!disabled) {
          if (subCtx?.openOnClick) return;
          subCtx?.hoverSub();
        }
      }}
      onClick={(event) => {
        if (disabled) return;
        onClick?.(event);
        if (event.defaultPrevented || !subCtx) return;
        if (subCtx.openOnClick && subCtx.open) subCtx.closeSub();
        else subCtx.openWithFocus('pointer');
      }}
      onKeyDown={(event) => {
        if (disabled || isComposingKeyEvent(event)) return;
        onKeyDown?.(event);
        if (event.defaultPrevented || !subCtx) return;
        if (event.key === 'Enter' || event.key === ' ' || event.key === 'ArrowRight') {
          event.preventDefault();
          event.stopPropagation();
          subCtx.openWithFocus('keyboard');
        }
        if (subCtx.open && (event.key === 'Escape' || event.key === 'ArrowLeft')) {
          event.preventDefault();
          event.stopPropagation();
          subCtx.closeSub();
          subCtx.triggerRef.current?.focus({ preventScroll: true });
        }
      }}
      {...rest}
    >
      {icon && <span className="app-menu-item-icon">{icon}</span>}
      <span className="app-menu-item-content">{children}</span>
      <CaretRight className="app-menu-sub-arrow" aria-hidden />
    </div>
  );
}

export interface AppMenuSubContentProps extends React.HTMLAttributes<HTMLDivElement> {
  /** On narrow screens an overlapping submenu needs an explicit route back. */
  backLabel?: string;
}

export function AppMenuSubContent({
  className,
  style,
  backLabel,
  children,
  onKeyDown,
  onFocusCapture,
  onBlur,
  ...rest
}: AppMenuSubContentProps) {
  const subCtx = React.useContext(AppMenuSubContext);
  const rootMenuCtx = React.useContext(AppMenuContext);
  const rootTrigger = rootMenuCtx?.triggerRef;
  const { t } = useTranslation('common');
  const [position, setPosition] = React.useState<{
    left: number;
    top: number;
    availableHeight: number;
    availableWidth: number;
    inlineLimit?: number;
    ownerZ?: number;
    overlapsTrigger: boolean;
  } | null>(null);
  const presence = useMotionPresence(!!subCtx?.open, {
    exitMs: readCssDurationMs('--dropdown-close-dur', 150),
    enter: 'animation',
  });

  useRevealOnResize(subCtx?.contentRef, position);
  useMenuFocusRecovery(subCtx?.contentRef, !!subCtx?.open && presence.mounted);
  React.useEffect(() => {
    if (!subCtx?.open || !presence.mounted || !subCtx.focusRequest) return undefined;
    const timer = window.setTimeout(() => {
      if (!subCtx.open || (rootTrigger && !isBackTargetActive(rootTrigger.current))) return;
      const menu = subCtx.contentRef.current;
      if (!menu || (subCtx.focusRequest?.intent === 'pointer' && menu.contains(document.activeElement))) return;
      const items = enabledMenuItems(menu);
      const checked = items.find(isCheckedMenuItem);
      const target = checked ?? items.find(item => !item.classList.contains('app-menu-sub-back'));
      if (subCtx.focusRequest?.intent === 'keyboard' && target) focusMenuItem(target);
      else {
        menu.focus({ preventScroll: true });
        if (checked) revealMenuItem(checked);
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [
    presence.mounted,
    rootTrigger,
    subCtx?.contentRef,
    subCtx?.focusRequest,
    subCtx?.open,
  ]);

  React.useLayoutEffect(() => {
    if (!subCtx?.open || !presence.mounted || typeof window === 'undefined') return;

    const updatePosition = () => {
      const triggerEl = subCtx.triggerRef.current;
      const contentEl = subCtx.contentRef.current;
      if (!triggerEl || !contentEl) return;

      // The submenu has the same animated entry class as its parent menu.
      const contentRect = {
        width: contentEl.offsetWidth,
        height: contentEl.offsetHeight,
      };
      // 与主菜单一致：边界用 visualViewport 尺寸，感知软键盘
      const viewport = getVisualViewportSize();
      const viewportPadding = 8;
      const gap = 6;

      const bounds = menuSpace(contentEl, viewport, viewportPadding);
      const triggerRect = bounds.rect(triggerEl);
      const ownerZ = aboveMenuOwner(triggerEl);
      const availableWidth = bounds.width;
      const inlineLimit = contentRect.width >= availableWidth ? availableWidth : undefined;
      contentRect.width = Math.min(contentRect.width, availableWidth);
      const rightRoom = bounds.right - triggerRect.right - gap;
      const leftRoom = triggerRect.left - gap - bounds.left;
      const preferredLeft = rightRoom >= contentRect.width || rightRoom >= leftRoom
        ? triggerRect.right + gap
        : triggerRect.left - gap - contentRect.width;
      const left = Math.max(bounds.left, Math.min(preferredLeft, bounds.right - contentRect.width));

      const preferredTop = triggerRect.top - 4;
      const fitsBelow = preferredTop + contentRect.height <= bounds.bottom;
      const flippedUpTop = triggerRect.bottom + 4 - contentRect.height;
      const targetTop = fitsBelow
        ? preferredTop
        : (flippedUpTop >= bounds.top ? flippedUpTop : bounds.bottom - contentRect.height);
      const top = Math.max(bounds.top, Math.min(targetTop, bounds.bottom - contentRect.height));
      const availableHeight = Math.max(0, bounds.bottom - bounds.top);
      const overlapsTrigger = left < triggerRect.right && left + contentRect.width > triggerRect.left;

      setPosition((prev) => (
        prev
        && prev.left === left
        && prev.top === top
        && prev.availableHeight === availableHeight
        && prev.overlapsTrigger === overlapsTrigger
        && prev.availableWidth === availableWidth
        && prev.inlineLimit === inlineLimit
        && prev.ownerZ === ownerZ
          ? prev
          : { left, top, availableHeight, availableWidth, inlineLimit, overlapsTrigger, ownerZ }
      ));
    };

    const anchor = subCtx.triggerRef.current;
    const content = subCtx.contentRef.current;
    if (!anchor || !content) return;
    const stopTracking = trackMenuAnchor(anchor, content, updatePosition, subCtx.closeSub);
    const frame = window.requestAnimationFrame(updatePosition);
    window.addEventListener('resize', updatePosition, { passive: true });
    window.addEventListener('scroll', updatePosition, { capture: true, passive: true });
    const removeVisualViewportListener = addVisualViewportChangeListener(updatePosition);
    const removeBoundsListener = subscribeMenuBounds(updatePosition);

    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
      removeVisualViewportListener();
      removeBoundsListener();
      stopTracking();
    };
  }, [presence.mounted, subCtx]);

  if (!subCtx || !presence.mounted) return null;

  const handleSubContentKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented) return;
    if (event.target instanceof HTMLElement && event.target.closest('input, textarea, [contenteditable="true"]')
      && (isComposingKeyEvent(event) || event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End')) {
      event.stopPropagation();
      return;
    }
    switch (event.key) {
      case 'ArrowLeft':
      case 'Escape':
        event.preventDefault();
        event.stopPropagation();
        subCtx.closeSub();
        subCtx.triggerRef.current?.focus({ preventScroll: true });
        break;
      default:
        navigateMenu(event);
    }
  };

  return createPortal(
    <div
      ref={subCtx.contentRef}
      role="menu"
      aria-labelledby={rest['aria-label'] ? undefined : subCtx.triggerRef.current?.id}
      tabIndex={-1}
      data-app-menu-id={rootMenuCtx?.menuId}
      data-app-menu-sub-content=""
      className={cn('app-menu-sub-content', className)}
      data-state={presence.exiting || !subCtx.open ? 'closed' : 'open'}
      aria-hidden={presence.exiting || !subCtx.open ? true : undefined}
      onMouseEnter={subCtx.openOnClick ? undefined : subCtx.openSub}
      onMouseLeave={subCtx.openOnClick ? undefined : subCtx.scheduleClose}
      onFocusCapture={(event) => {
        onFocusCapture?.(event);
        if (!event.defaultPrevented) subCtx.openSub();
      }}
      onBlur={onBlur}
      onKeyDown={handleSubContentKeyDown}
      style={{
        position: 'fixed',
        left: position?.left ?? 8,
        top: position?.top ?? 8,
        visibility: position ? 'visible' : 'hidden',
        zIndex: position?.ownerZ,
        ...style,
        ...fitMenuWidth(style, position?.inlineLimit),
        pointerEvents: presence.exiting || !subCtx.open ? 'none' : 'auto',
        '--app-menu-available-width': position?.availableWidth ? `${position.availableWidth}px` : undefined,
        '--app-menu-available-height': position?.availableHeight
          ? `${position.availableHeight}px`
          : undefined,
      } as React.CSSProperties}
      {...rest}
    >
      <AppMenuSubLevelProvider hoverDelay={220}>
        {position?.overlapsTrigger && (
          <AppMenuItem
            className="app-menu-sub-back"
            icon={<CaretRight className="rotate-180" aria-hidden />}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              subCtx.closeSub();
              subCtx.triggerRef.current?.focus({ preventScroll: true });
            }}
          >
            {backLabel ?? t('back')}
          </AppMenuItem>
        )}
        {children}
      </AppMenuSubLevelProvider>
    </div>,
    subCtx.triggerRef.current?.closest('.app-menu-content, .app-menu-sub-content')?.parentElement
      ?? menuPortal(subCtx.triggerRef.current) ?? document.body
  );
}

// ============ Separator ============

export type AppMenuSeparatorProps = React.HTMLAttributes<HTMLDivElement>;

export function AppMenuSeparator({ className, ...rest }: AppMenuSeparatorProps) {
  return <div className={cn('app-menu-separator', className)} role="separator" {...rest} />;
}

// ============ Label ============

export type AppMenuLabelProps = React.HTMLAttributes<HTMLDivElement>;

export const AppMenuLabel = React.forwardRef<HTMLDivElement, AppMenuLabelProps>(
  ({ className, ...rest }, ref) => (
    <div
      ref={ref}
      className={cn('app-menu-label', className)}
      {...rest}
/>
  )
);
AppMenuLabel.displayName = 'AppMenuLabel';

// ============ Footer ============

export type AppMenuFooterProps = React.HTMLAttributes<HTMLDivElement>;

export function AppMenuFooter({ className, children, ...rest }: AppMenuFooterProps) {
  return (
    <div className={cn('app-menu-footer', className)} {...rest}>
      {children}
    </div>
  );
}

// ============ Switch Item ============

export interface AppMenuSwitchItemProps extends React.HTMLAttributes<HTMLDivElement> {
  icon?: React.ReactNode;
  checked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  disabled?: boolean;
}

export function AppMenuSwitchItem({
  icon,
  children,
  checked = false,
  onCheckedChange,
  disabled,
  className,
  onClick,
  onKeyDown,
  ...rest
}: AppMenuSwitchItemProps) {
  return (
    <div
      role="menuitemcheckbox"
      aria-checked={checked}
      aria-disabled={disabled || undefined}
      tabIndex={-1}
      className={cn(
        'app-menu-item app-menu-switch-item',
        disabled && 'app-menu-item-disabled',
        className
      )}
      onClick={(e) => {
        e.stopPropagation();
        if (disabled) return;
        onClick?.(e);
        if (!e.defaultPrevented) onCheckedChange?.(!checked);
      }}
      onKeyDown={(e) => {
        if (disabled || isComposingKeyEvent(e)) return;
        onKeyDown?.(e);
        if (e.defaultPrevented) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onCheckedChange?.(!checked);
        }
      }}
      {...rest}
    >
      {icon && <span className="app-menu-item-icon">{icon}</span>}
      <span className="app-menu-item-content">{children}</span>
      <span
        aria-hidden="true"
        className={cn('app-menu-switch', checked && 'app-menu-switch-checked')}
      >
        <span className="app-menu-switch-thumb" />
      </span>
    </div>
  );
}

// ============ Checkbox Item (复选框菜单项) ============

export interface AppMenuCheckboxItemProps extends React.HTMLAttributes<HTMLDivElement> {
  /** 是否选中 */
  checked?: boolean;
  /** 选中状态变更回调 */
  onCheckedChange?: (checked: boolean) => void;
  /** 是否禁用 */
  disabled?: boolean;
}

export function AppMenuCheckboxItem({
  children,
  checked = false,
  onCheckedChange,
  disabled,
  className,
  onClick,
  onKeyDown,
  ...rest
}: AppMenuCheckboxItemProps) {
  return (
    <div
      role="menuitemcheckbox"
      aria-checked={checked}
      aria-disabled={disabled || undefined}
      tabIndex={-1}
      className={cn(
        'app-menu-item app-menu-checkbox-item',
        checked && 'app-menu-checkbox-item-checked',
        disabled && 'app-menu-item-disabled',
        className
      )}
      onClick={(e) => {
        e.stopPropagation();
        if (disabled) return;
        onClick?.(e);
        if (!e.defaultPrevented) onCheckedChange?.(!checked);
      }}
      onKeyDown={(e) => {
        if (disabled || isComposingKeyEvent(e)) return;
        onKeyDown?.(e);
        if (e.defaultPrevented) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onCheckedChange?.(!checked);
        }
      }}
      {...rest}
    >
      <span aria-hidden="true" className={cn(
        'w-4 h-4 mr-2 flex items-center justify-center rounded',
        'border border-muted-foreground/40 transition-colors',
        checked && 'bg-primary border-primary',
        disabled && 'opacity-50'
      )}>
        {checked && (
          <svg
            width="12"
            height="12"
            viewBox="0 0 12 12"
            fill="none"
            className="text-primary-foreground"
          >
            <path
              d="M10 3L4.5 8.5L2 6"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
/>
          </svg>
        )}
      </span>
      <span className="app-menu-item-content flex-1">{children}</span>
    </div>
  );
}

// ============ Option Group (类似字体选择器) ============

export interface AppMenuOptionItem {
  value: string;
  label: React.ReactNode;
  description?: string;
}

export interface AppMenuOptionGroupProps extends React.HTMLAttributes<HTMLDivElement> {
  options: AppMenuOptionItem[];
  value?: string;
  onValueChange?: (value: string) => void;
}

export function AppMenuOptionGroup({
  options,
  value,
  onValueChange,
  className,
  ...rest
}: AppMenuOptionGroupProps) {
  return (
    <div className={cn('app-menu-option-group', className)} role="group" {...rest}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="menuitemradio"
          tabIndex={-1}
          aria-checked={value === option.value}
          className={cn(
            'app-menu-option-item',
            value === option.value && 'app-menu-option-item-selected'
          )}
          onClick={() => onValueChange?.(option.value)}
        >
          <span className="app-menu-option-label">{option.label}</span>
          {option.description && (
            <span className="app-menu-option-description">{option.description}</span>
          )}
        </button>
      ))}
    </div>
  );
}

// ============ Keyboard Shortcut Display ============

export type AppMenuShortcutProps = React.HTMLAttributes<HTMLSpanElement>;

export function AppMenuShortcut({ className, ...rest }: AppMenuShortcutProps) {
  return (
    <span className={cn('app-menu-shortcut', className)} {...rest} />
  );
}

// ============ Export All ============

export {
  AppMenu as Root,
  AppMenuOverlayOwnerProvider as OverlayOwnerProvider,
  AppMenuTrigger as Trigger,
  AppMenuContent as Content,
  AppMenuGroup as Group,
  AppMenuItem as Item,
  AppMenuSub as Sub,
  AppMenuSubTrigger as SubTrigger,
  AppMenuSubContent as SubContent,
  AppMenuSeparator as Separator,
  AppMenuLabel as Label,
  AppMenuFooter as Footer,
  AppMenuSwitchItem as SwitchItem,
  AppMenuOptionGroup as OptionGroup,
  AppMenuShortcut as Shortcut,
};
