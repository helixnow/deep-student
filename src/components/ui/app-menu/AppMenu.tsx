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
import { Check as PhosphorCheck, CaretRight, MagnifyingGlass } from '@phosphor-icons/react';
import { CustomScrollArea } from '../../custom-scroll-area';
import { useOverlayCoordinator } from '../../shared/OverlayCoordinator';
import { useNestedOverlayZ } from '../../shared/OverlayLayer';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { menuBounds, subscribeMenuBounds } from '../menuBounds';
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
  /** Keyboard open focuses the first item; pointer open keeps focus on the menu shell. */
  openIntentRef: React.MutableRefObject<'keyboard' | 'pointer'>;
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

  const handleKeyDown = React.useCallback(
    (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
      }
    },
    [setOpen]
  );

  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const contentRef = React.useRef<HTMLDivElement | null>(null);
  const openIntentRef = React.useRef<'keyboard' | 'pointer'>('pointer');

  React.useEffect(() => {
    if (!actualOpen) return;
    return registerInteractiveOverlay();
  }, [actualOpen, registerInteractiveOverlay]);

  // 📱 Android 返回键：AppMenu 是自绘浮层（非 Radix），协调器的 Escape 兜底
  // 探测不到它；在根组件统一注册 overlay 级 handler，菜单打开时返回键先关菜单。
  // 桌面端注册无副作用（handleAndroidBack 仅由 Android native 桥调用）。
  React.useEffect(() => {
    if (!actualOpen) return;
    return registerBackHandler(() => {
      // 触发器所在视图离屏时（保活视图被 inert / display:none 隐藏）让行给当前
      // 活跃层：不吞返回键、也不关用户看不见的菜单。判定挂在触发器容器上——
      // 内容层 portal 到 body / overlay 容器，反映不了宿主视图的隐藏态。
      const el = containerRef.current;
      if (!el || el.closest('[inert]') || el.offsetParent === null) return false;
      setOpen(false);
      return true;
    }, BACK_PRIORITY.overlay);
  }, [actualOpen, setOpen]);

  React.useEffect(() => {
    if (!actualOpen) return;
    const handlePress = (event: Event) => {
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
    <AppMenuContext.Provider value={{ open: actualOpen, setOpen, triggerRef: containerRef, contentRef, menuId, mode, position, setPosition, openIntentRef, overlayOwnerId: resolvedOverlayOwnerId }}>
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
    if (e.defaultPrevented) return;
    const keyboardContext = e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10');
    if (ctx.mode === 'context' && keyboardContext) {
      e.preventDefault();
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
      (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ')
    ) {
      e.preventDefault();
      ctx.openIntentRef.current = 'keyboard';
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
    availableHeight: number;
    /** 下拉菜单上下都放不下时被限高（内部滚动） */
    constrained?: boolean;
  }>({ top: 0, left: 0, origin: 'top', availableHeight: 0 });
  const [internalSearchValue, setInternalSearchValue] = React.useState('');
  const menuViewport = React.useRef<HTMLDivElement>(null);
  const fallbackContentRef = React.useRef<HTMLDivElement | null>(null);
  const contentRef = ctx?.contentRef ?? fallbackContentRef;
  const portalContainerRef = React.useRef<HTMLElement | null>(null);
  const searchInputRef = React.useRef<HTMLInputElement>(null);
  const isOpen = !!ctx?.open;
  const menuMode = ctx?.mode;
  const triggerRef = ctx?.triggerRef;
  const contextPositionX = ctx?.position.x ?? 0;
  const contextPositionY = ctx?.position.y ?? 0;
  const presence = useMotionPresence(isOpen, {
    exitMs: readCssDurationMs('--dropdown-close-dur', 150),
    enter: 'transition',
  });
  const shouldRender = presence.mounted;
  const isClosing = presence.exiting;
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
  // 附带 selector 兜底：子菜单 SubContent 各自 portal 到 body、不在 contentRef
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
  }, [contentRef, menuId, overlayOwnerId, registerOwnedOverlay, shouldRender]);


  React.useLayoutEffect(() => {
    if (typeof document === 'undefined') return;
    const triggerEl = triggerRef?.current;
    portalContainerRef.current = triggerEl?.closest('[data-overlay-container="true"]') as HTMLElement | null;
    if (!shouldRender) return;
    
    const updatePosition = () => {
      const contentEl = contentRef.current;
      if (!contentEl) return;

      // Keep collision placement independent from ui-zoom-fade-in transforms.
      const contentRect = {
        width: contentEl.offsetWidth,
        height: contentEl.offsetHeight,
      };
      // 软键盘感知：用 visualViewport 尺寸做边界（键盘弹出时 innerHeight 不变，
      // 只有 visualViewport.height 缩小），桌面端两者相等、行为不变。
      const viewport = getVisualViewportSize();
      const pad = Math.max(0, collisionPadding);
      const bounds = menuBounds(viewport.height, pad);
      const gap = 6;
      let top: number;
      let left: number;
      let origin: 'top' | 'bottom' = 'top';
      let constrainedHeight: number | null = null;

      if (menuMode === 'context') {
        // 默认以点击点为左上角向下展开；下方空间不足时，改用同一点击点
        // 作为左下角向上展开。最后仍走统一边界钳位，处理菜单高于视口等极端情况。
        const fitsBelow = contextPositionY + contentRect.height <= bounds.bottom;
        top = fitsBelow ? contextPositionY : contextPositionY - contentRect.height;
        left = contextPositionX;
        if (!fitsBelow) origin = 'bottom';
      } else {
        // 下拉菜单模式：使用触发器位置
        const triggerEl = triggerRef?.current;
        if (!triggerEl) return;
        const triggerRect = triggerEl.getBoundingClientRect();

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

        if (align === 'start') {
          left = triggerRect.left;
        } else if (align === 'center') {
          left = triggerRect.left + triggerRect.width / 2 - contentRect.width / 2;
        } else {
          left = triggerRect.right - contentRect.width;
        }
      }

      // 边界检测
      const maxLeft = viewport.width - contentRect.width - pad;
      left = Math.min(Math.max(pad, left), maxLeft < pad ? pad : maxLeft);
      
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
        && prev.availableHeight === availableHeight
        && prev.constrained === constrained
          ? prev
          : { top, left, origin, availableHeight, constrained }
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

    const resizeObserver = typeof ResizeObserver === 'undefined'
      ? null
      : new ResizeObserver(() => updatePosition());
    const observeContent = () => {
      const el = contentRef.current;
      if (el) resizeObserver?.observe(el);
    };
    updatePosition();
    observeContent();
    const rafId = requestAnimationFrame(() => {
      updatePosition();
      observeContent();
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
      resizeObserver?.disconnect();
      removeVisualViewportListener();
      removeBoundsListener();
      unsubscribeGestureFrames();
    };
  }, [align, collisionPadding, contentRef, contextPositionX, contextPositionY, maxHeight, menuMode, shouldRender, triggerRef]);

  const getEnabledItems = React.useCallback((): HTMLElement[] => {
    const root = contentRef.current;
    if (!root) return [];
    return Array.from(
      root.querySelectorAll<HTMLElement>(
        '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]',
      ),
    ).filter(
      (item) =>
        !item.hasAttribute('disabled') &&
        item.getAttribute('aria-disabled') !== 'true' &&
        !item.closest('[data-app-menu-sub-content]'),
    );
  }, [contentRef]);

  // 打开后建立键盘入口；timer 必须随 close/reopen 清理，避免旧会话抢焦点。
  // 指针打开：焦点落在菜单容器（tabIndex=-1），避免第一项出现"假悬浮"高亮。
  // 键盘打开：按 APG 把焦点交给当前选中项或第一项。
  React.useEffect(() => {
    if (!isOpen || !shouldRender || !presence.shown) return undefined;
    const timer = window.setTimeout(() => {
      if (!isOpen) return;
      // RUST-FIX(RF-W18-app-menu-open-focus-race): presence.shown 要等进入过渡的两帧；原版这之前焦点已进入本菜单（如键盘展开的子菜单项）也会被抢回容器
      const active = document.activeElement;
      if (menuId && active && active !== contentRef.current && active.closest(`[data-app-menu-id="${menuId}"]`)) return;
      if (showSearch && searchInputRef.current) {
        searchInputRef.current.focus({ preventScroll: true });
        return;
      }
      if (ctx?.openIntentRef.current === 'keyboard') {
        const items = getEnabledItems();
        const target = items.find(isCheckedMenuItem) ?? items[0] ?? contentRef.current;
        target?.focus({ preventScroll: true });
        return;
      }
      contentRef.current?.focus({ preventScroll: true });
    }, showSearch ? 50 : 0);
    return () => window.clearTimeout(timer);
  }, [contentRef, ctx?.openIntentRef, getEnabledItems, isOpen, menuId, presence.shown, shouldRender, showSearch]);

  const handleContentKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented || !ctx) return;
    const items = getEnabledItems();
    const active = document.activeElement instanceof HTMLElement
      ? document.activeElement.closest<HTMLElement>(
          '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]',
        )
      : null;
    const index = active ? items.indexOf(active) : -1;
    // 尚无聚焦项时（菜单刚打开，焦点在容器上），键盘导航从当前选中项开始
    const checkedIndex = index < 0 ? items.findIndex(isCheckedMenuItem) : -1;
    const focusAt = (next: number) => {
      if (items.length === 0) return;
      const item = items[((next % items.length) + items.length) % items.length];
      item.focus({ preventScroll: true });
      item.scrollIntoView({ block: 'nearest' });
    };
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        event.stopPropagation();
        focusAt(index < 0 ? (checkedIndex >= 0 ? checkedIndex : 0) : index + 1);
        break;
      case 'ArrowUp':
        event.preventDefault();
        event.stopPropagation();
        focusAt(index < 0 ? (checkedIndex >= 0 ? checkedIndex : items.length - 1) : index - 1);
        break;
      case 'Home':
        if (event.target === searchInputRef.current) return;
        event.preventDefault();
        event.stopPropagation();
        focusAt(0);
        break;
      case 'End':
        if (event.target === searchInputRef.current) return;
        event.preventDefault();
        event.stopPropagation();
        focusAt(items.length - 1);
        break;
      case 'Escape': {
        event.preventDefault();
        event.stopPropagation();
        ctx.setOpen(false);
        const trigger = ctx.triggerRef.current?.querySelector<HTMLElement>(
          'button:not([disabled]), [tabindex]:not([tabindex="-1"]), input:not([disabled])',
        );
        trigger?.focus({ preventScroll: true });
        break;
      }
      case 'Tab':
        event.stopPropagation();
        ctx.setOpen(false);
        break;
      default:
        break;
    }
  };

  if (!ctx || !shouldRender) return null;
  if (typeof document === 'undefined') return null;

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
      // 是大面积内容区，不做兜底以免名字冗长。
      aria-label={ariaLabel}
      aria-labelledby={
        ariaLabelledBy ??
        (ariaLabel || ctx.mode !== 'dropdown' ? undefined : `${ctx.menuId}-trigger`)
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
        width: width,
        // 嵌套层级感知：仅当外层包裹了 <OverlayLayerProvider> 时才覆盖 z-index；
        // 否则保持 CSS（.app-menu-content 默认 110）行为不变，避免污染既有调用点。
        // 调用方传入的 style.zIndex 优先级最高（兼容显式覆盖）。
        ...(nestedZ !== null ? { zIndex: nestedZ } : {}),
        ...(maxHeight ? {
          maxHeight: position.constrained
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
      } as React.CSSProperties}
      onKeyDown={handleContentKeyDown}
      {...rest}
    >
      {showSearch && (
        <div className="app-menu-search" style={{ flexShrink: 0 }}>
          <MagnifyingGlass className="app-menu-search-icon" />
          <input
            ref={searchInputRef}
            type="search"
            className="app-menu-search-input ds-search-input"
            placeholder={resolvedSearchPlaceholder}
            value={actualSearchValue}
            onChange={(e) => handleSearchChange(e.target.value)}
            onClick={(e) => e.stopPropagation()}
/>
        </div>
      )}
      <AppMenuSubLevelProvider>
        {maxHeight ? (
          <CustomScrollArea viewportRef={menuViewport} style={{ flex: 1, minHeight: 0 }}>
            {children}
          </CustomScrollArea>
        ) : (
          children
        )}
      </AppMenuSubLevelProvider>
    </div>,
    portalContainerRef.current ?? document.body
  );
}

// ============ Group ============

export interface AppMenuGroupProps extends React.HTMLAttributes<HTMLDivElement> {
  /** 分组标题 */
  label?: string;
}

export function AppMenuGroup({ label, className, children, ...rest }: AppMenuGroupProps) {
  return (
    <div className={cn('app-menu-group', className)} role="group" {...rest}>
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
  ({ className, icon, children, shortcut, destructive, disabled, checked, suffix, onClick, onKeyDown, type = 'button', tabIndex = -1, ...rest }, ref) => {
    const ctx = React.useContext(AppMenuContext);
    const hasNestedButton = containsButtonLikeElement(children) || containsButtonLikeElement(suffix);
    const itemClassName = cn(
      'app-menu-item',
      destructive && 'app-menu-item-destructive',
      disabled && 'app-menu-item-disabled',
      checked && 'app-menu-item-checked',
      className
    );
    const inner = (
      <>
        {icon && <span className="app-menu-item-icon">{icon}</span>}
        <span className="app-menu-item-content">{children}</span>
        {checked !== undefined && (
          <span className="app-menu-item-check">
            {checked && <PhosphorCheck size={16} weight="bold" />}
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
          tabIndex={tabIndex}
          className={itemClassName}
          onClick={(event) => {
            if (disabled) return;
            onClick?.(event as unknown as React.MouseEvent<HTMLButtonElement>);
            if (event.defaultPrevented) return;
            ctx?.setOpen(false);
          }}
          onKeyDown={(event) => {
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
        tabIndex={tabIndex}
        className={itemClassName}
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
  keyboardFocusRequest: number;
  openSub: () => void;
  hoverSub: () => void;
  openSubWithKeyboard: () => void;
  closeSub: () => void;
  toggleSub: () => void;
  scheduleClose: () => void;
}

const AppMenuSubContext = React.createContext<AppMenuSubContextValue | null>(null);

export function AppMenuSub({ children, openOnClick = false }: AppMenuSubProps) {
  const isCoarsePointer = useMediaQuery('(pointer: coarse)');
  const shouldOpenOnClick = openOnClick || isCoarsePointer;
  const [open, setOpen] = React.useState(false);
  const [keyboardFocusRequest, setKeyboardFocusRequest] = React.useState(0);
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

  const openSubWithKeyboard = React.useCallback(() => {
    clearHoverTimer();
    claimActive();
    setOpen(true);
    setKeyboardFocusRequest((request) => request + 1);
  }, [claimActive, clearHoverTimer]);

  const closeSub = React.useCallback(() => {
    clearHoverTimer();
    releaseActive();
    setOpen(false);
  }, [clearHoverTimer, releaseActive]);

  const toggleSub = React.useCallback(() => {
    clearHoverTimer();
    const next = !open;
    if (next) {
      claimActive();
    } else {
      releaseActive();
    }
    setOpen(next);
  }, [claimActive, clearHoverTimer, open, releaseActive]);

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
      open,
      setOpen,
      triggerRef,
      contentRef,
      openOnClick: shouldOpenOnClick,
      keyboardFocusRequest,
      openSub,
      hoverSub,
      openSubWithKeyboard,
      closeSub,
      toggleSub,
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
  
  return (
    <div
      ref={subCtx?.triggerRef}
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
        onClick?.(event);
        if (event.defaultPrevented || disabled || !subCtx) return;
        if (subCtx.openOnClick) subCtx.toggleSub();
        else subCtx.openSub();
      }}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.defaultPrevented || disabled || !subCtx) return;
        if (event.key === 'Enter' || event.key === ' ' || event.key === 'ArrowRight') {
          event.preventDefault();
          event.stopPropagation();
          subCtx.openSubWithKeyboard();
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
      <CaretRight className="app-menu-sub-arrow" />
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
  const [position, setPosition] = React.useState<{
    left: number;
    top: number;
    availableHeight: number;
    overlapsTrigger: boolean;
  } | null>(null);
  const presence = useMotionPresence(!!subCtx?.open, {
    exitMs: readCssDurationMs('--dropdown-close-dur', 150),
    enter: 'animation',
  });

  const getEnabledItems = React.useCallback((): HTMLElement[] => {
    const root = subCtx?.contentRef.current;
    if (!root) return [];
    return Array.from(
      root.querySelectorAll<HTMLElement>(
        '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]',
      ),
    ).filter(
      (item) =>
        !item.hasAttribute('disabled') &&
        item.getAttribute('aria-disabled') !== 'true',
    );
  }, [subCtx?.contentRef]);

  React.useEffect(() => {
    if (!subCtx?.open || !presence.mounted || subCtx.keyboardFocusRequest === 0) return undefined;
    const timer = window.setTimeout(() => {
      if (!subCtx.open) return;
      // 键盘展开子菜单时优先聚焦选中项，其次第一项
      const items = getEnabledItems();
      const target = items.find(isCheckedMenuItem) ?? items[0] ?? subCtx.contentRef.current;
      target?.focus({ preventScroll: true });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [
    getEnabledItems,
    presence.mounted,
    subCtx?.contentRef,
    subCtx?.keyboardFocusRequest,
    subCtx?.open,
  ]);

  React.useLayoutEffect(() => {
    if (!subCtx?.open || !presence.mounted || typeof window === 'undefined') return;

    const updatePosition = () => {
      const triggerEl = subCtx.triggerRef.current;
      const contentEl = subCtx.contentRef.current;
      if (!triggerEl || !contentEl) return;

      const triggerRect = triggerEl.getBoundingClientRect();
      // The submenu has the same animated entry class as its parent menu.
      const contentRect = {
        width: contentEl.offsetWidth,
        height: contentEl.offsetHeight,
      };
      // 与主菜单一致：边界用 visualViewport 尺寸，感知软键盘
      const viewport = getVisualViewportSize();
      const viewportPadding = 8;
      const gap = 6;

      const fitsRight = triggerRect.right + gap + contentRect.width <= viewport.width - viewportPadding;
      const preferredLeft = fitsRight
        ? triggerRect.right + gap
        : triggerRect.left - gap - contentRect.width;
      const maxLeft = Math.max(viewportPadding, viewport.width - contentRect.width - viewportPadding);
      const left = Math.min(Math.max(viewportPadding, preferredLeft), maxLeft);

      const preferredTop = triggerRect.top - 4;
      const bounds = menuBounds(viewport.height, viewportPadding);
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
          ? prev
          : { left, top, availableHeight, overlapsTrigger }
      ));
    };

    updatePosition();
    const frame = window.requestAnimationFrame(updatePosition);
    window.addEventListener('resize', updatePosition, { passive: true });
    window.addEventListener('scroll', updatePosition, { capture: true, passive: true });
    const removeVisualViewportListener = addVisualViewportChangeListener(updatePosition);
    const removeBoundsListener = subscribeMenuBounds(updatePosition);

    // 异步子面板（如「+ -> 技能」面板）内容撑高后重新计算定位并自动向上翻转，防止底部裁切
    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(() => {
        updatePosition();
      });
      if (subCtx.contentRef.current) {
        resizeObserver.observe(subCtx.contentRef.current);
      }
      if (subCtx.triggerRef.current) {
        resizeObserver.observe(subCtx.triggerRef.current);
      }
    }

    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
      removeVisualViewportListener();
      removeBoundsListener();
      resizeObserver?.disconnect();
    };
  }, [presence.mounted, subCtx]);

  if (!subCtx || !presence.mounted) return null;

  const handleSubContentKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented) return;
    if (event.target instanceof HTMLElement && event.target.closest('input, textarea, [contenteditable="true"]')
      && (event.nativeEvent.isComposing || event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End')) {
      event.stopPropagation();
      return;
    }
    const items = getEnabledItems();
    const active = document.activeElement instanceof HTMLElement
      ? document.activeElement.closest<HTMLElement>(
          '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]',
        )
      : null;
    const index = active ? items.indexOf(active) : -1;
    const checkedIndex = index < 0 ? items.findIndex(isCheckedMenuItem) : -1;
    const focusAt = (next: number) => {
      if (items.length === 0) return;
      const item = items[((next % items.length) + items.length) % items.length];
      item.focus({ preventScroll: true });
      item.scrollIntoView({ block: 'nearest' });
    };

    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        event.stopPropagation();
        focusAt(index < 0 ? (checkedIndex >= 0 ? checkedIndex : 0) : index + 1);
        break;
      case 'ArrowUp':
        event.preventDefault();
        event.stopPropagation();
        focusAt(index < 0 ? (checkedIndex >= 0 ? checkedIndex : items.length - 1) : index - 1);
        break;
      case 'Home':
        event.preventDefault();
        event.stopPropagation();
        focusAt(0);
        break;
      case 'End':
        event.preventDefault();
        event.stopPropagation();
        focusAt(items.length - 1);
        break;
      case 'ArrowLeft':
      case 'Escape':
        event.preventDefault();
        event.stopPropagation();
        subCtx.closeSub();
        subCtx.triggerRef.current?.focus({ preventScroll: true });
        break;
      default:
        break;
    }
  };
  
  return createPortal(
    <div
      ref={subCtx.contentRef}
      role="menu"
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
        ...style,
        pointerEvents: presence.exiting || !subCtx.open ? 'none' : undefined,
        '--app-menu-available-height': position?.availableHeight
          ? `${position.availableHeight}px`
          : undefined,
      } as React.CSSProperties}
      {...rest}
    >
      <AppMenuSubLevelProvider>
        {backLabel && position?.overlapsTrigger && (
          <AppMenuItem
            className="app-menu-sub-back"
            icon={<CaretRight className="rotate-180" />}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              subCtx.closeSub();
              subCtx.triggerRef.current?.focus({ preventScroll: true });
            }}
          >
            {backLabel}
          </AppMenuItem>
        )}
        {children}
      </AppMenuSubLevelProvider>
    </div>,
    document.body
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
        if (!disabled) {
          onCheckedChange?.(!checked);
        }
      }}
      onKeyDown={(e) => {
        onKeyDown?.(e);
        if (e.defaultPrevented || disabled) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onCheckedChange?.(!checked);
        }
      }}
      {...rest}
    >
      {icon && <span className="app-menu-item-icon">{icon}</span>}
      <span className="app-menu-item-content">{children}</span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        tabIndex={-1}
        className={cn(
          'app-menu-switch',
          checked && 'app-menu-switch-checked'
        )}
        onClick={(e) => {
          e.stopPropagation();
          if (!disabled) {
            onCheckedChange?.(!checked);
          }
        }}
      >
        <span className="app-menu-switch-thumb" />
      </button>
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
        if (!disabled) {
          onCheckedChange?.(!checked);
        }
      }}
      onKeyDown={(e) => {
        onKeyDown?.(e);
        if (e.defaultPrevented || disabled) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onCheckedChange?.(!checked);
        }
      }}
      {...rest}
    >
      <span className={cn(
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
