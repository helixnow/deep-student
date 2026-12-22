import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { createPortal } from 'react-dom';
import { cn } from '../../../lib/utils';
import { Z_INDEX } from '@/config/zIndex';
import { useOverlayCoordinator } from '../../shared/OverlayCoordinator';
import { readCssDurationMs, useMotionPresence } from '@/hooks/useMotionPresence';
import { registerBackHandler, BACK_PRIORITY } from '@/platform/navigation/backHandlers';
import { isBackTargetActive, isMouseBack } from '@/platform/navigation/backTarget';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { registerOverlayDismiss } from '../overlayDismiss';
import { menuBounds, subscribeMenuBounds } from '../menuBounds';
import { addVisualViewportChangeListener, getVisualViewportSize } from '../visualViewport';

interface PopoverContextValue {
  open: boolean;
  setOpen: (open: boolean) => void;
  containerId: string;
  containerRef: React.RefObject<HTMLDivElement>;
  contentRef: React.RefObject<HTMLDivElement>;
  triggerRef: React.MutableRefObject<HTMLElement | null>;
}

const PopoverContext = React.createContext<PopoverContextValue | null>(null);

interface PopoverProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: React.ReactNode;
}

export function Popover({ open, onOpenChange, children }: PopoverProps) {
  const isControlled = open !== undefined;
  const [internalOpen, setInternalOpen] = React.useState(false);
  const actualOpen = isControlled ? !!open : internalOpen;
  const { dismissTooltips, registerInteractiveOverlay } = useOverlayCoordinator();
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

  const containerId = React.useId();
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const contentRef = React.useRef<HTMLDivElement | null>(null);
  const triggerRef = React.useRef<HTMLElement | null>(null);
  const closeWithEscape = React.useCallback((event: KeyboardEvent | React.KeyboardEvent) => {
    if (!actualOpen || event.key !== 'Escape' || event.defaultPrevented || isComposingKeyEvent(event)) return;
    if (!isBackTargetActive(containerRef.current) || !isBackTargetActive(contentRef.current)) return;
    if (event.target instanceof Element && !contentRef.current?.contains(event.target)) {
      const dialogSelector = '[role="dialog"], [role="alertdialog"]';
      if (event.target.closest(dialogSelector) !== containerRef.current?.closest(dialogSelector)) return;
    }
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    // Preserve focus in an editor when the trigger deliberately kept its selection.
    if (contentRef.current?.contains(document.activeElement)) triggerRef.current?.focus({ preventScroll: true });
  }, [actualOpen, setOpen]);

  React.useEffect(() => {
    if (!actualOpen) return;
    return registerInteractiveOverlay();
  }, [actualOpen, registerInteractiveOverlay]);

  // 保持打开时的栈位。内部 Select 打开时父浮层会被 Radix 标记为 aria-hidden。
  const setOpenRef = React.useRef(setOpen);
  React.useLayoutEffect(() => { setOpenRef.current = setOpen; }, [setOpen]);
  React.useEffect(() => {
    if (!actualOpen) return;
    return registerBackHandler(() => {
      if (!isBackTargetActive(containerRef.current) || !isBackTargetActive(contentRef.current)) return false;
      const restoreFocus = contentRef.current.contains(document.activeElement);
      setOpenRef.current(false);
      if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
      return true;
    }, BACK_PRIORITY.overlay);
  }, [actualOpen]);

  React.useEffect(() => {
    if (!actualOpen) return;
    const handlePress = (event: Event) => {
      if (isMouseBack(event)) return;
      const target = event.target as Node;
      if (containerRef.current && containerRef.current.contains(target)) return;
      if (contentRef.current && contentRef.current.contains(target)) return;
      setOpen(false);
    };
    return registerOverlayDismiss(handlePress, closeWithEscape);
  }, [actualOpen, setOpen, closeWithEscape]);

  return (
    <PopoverContext.Provider value={{ open: actualOpen, setOpen, containerId, containerRef, contentRef, triggerRef }}>
      <div id={actualOpen ? containerId : undefined} ref={containerRef} className="relative inline-flex" onKeyDown={(event) => {
        // Portals bubble through this root too. Consume Escape before a parent
        // dialog's document listener, while letting nested menus handle it first.
        if (event.target instanceof Node && (containerRef.current?.contains(event.target) || contentRef.current?.contains(event.target))) {
          closeWithEscape(event);
        }
      }}>
        {children}
      </div>
    </PopoverContext.Provider>
  );
}

interface PopoverTriggerProps extends React.HTMLAttributes<HTMLElement> {
  asChild?: boolean;
  children: React.ReactNode;
}

export const PopoverTrigger = React.forwardRef<HTMLElement, PopoverTriggerProps>(
  ({ asChild, children, onClick, ...rest }, ref) => {
  const ctx = React.useContext(PopoverContext);
  const triggerRef = ctx?.triggerRef;
  const assignTriggerRef = React.useCallback((node: HTMLElement | null) => {
    if (triggerRef) triggerRef.current = node;
    if (typeof ref === 'function') ref(node);
    else if (ref) ref.current = node;
  }, [triggerRef, ref]);
  if (!ctx) return <>{children}</>;
  const Comp = (asChild ? Slot : 'button') as React.ElementType;
  return (
    <Comp
      ref={assignTriggerRef}
      type={asChild ? undefined : 'button'}
      aria-expanded={ctx.open}
      onClick={(event: React.MouseEvent<HTMLElement>) => {
        onClick?.(event);
        if (event.defaultPrevented) return;
        ctx.setOpen(!ctx.open);
      }}
      {...rest}
    >
      {children}
    </Comp>
  );
  }
);
PopoverTrigger.displayName = 'PopoverTrigger';

interface PopoverContentProps extends React.HTMLAttributes<HTMLDivElement> {
  align?: 'start' | 'center' | 'end';
  side?: 'top' | 'bottom'; // 弹出方向，默认 bottom
  sideOffset?: number; // 与触发器的间距，默认 8
  portal?: boolean; // 是否通过 portal/fixed 定位渲染，默认 true
  collisionPadding?: number; // 与屏幕边缘的最小距离，默认 8
  /** Limit a composer popover to one side of its trigger, above the soft keyboard. */
  fitToTriggerSide?: boolean;
}

export interface PopoverPositionInput {
  triggerRect: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom' | 'width'>;
  contentWidth: number;
  contentHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  verticalBounds?: { top: number; bottom: number };
  align: 'start' | 'center' | 'end';
  side: 'top' | 'bottom';
  sideOffset: number;
  collisionPadding: number;
}

export interface PopoverPosition {
  left: number;
  top: number;
  translateX: number;
}

const clampToViewport = (value: number, min: number, max: number) =>
  Math.min(Math.max(value, min), Math.max(min, max));

/** Resolves placement once, including the case where neither side can fully fit. */
export function resolvePopoverPosition({
  triggerRect,
  contentWidth,
  contentHeight,
  viewportWidth,
  viewportHeight,
  align,
  side,
  sideOffset,
  collisionPadding,
  verticalBounds = { top: collisionPadding, bottom: viewportHeight - collisionPadding },
}: PopoverPositionInput): PopoverPosition {
  let anchoredLeft = triggerRect.left;
  if (align === 'center') {
    anchoredLeft = triggerRect.left + triggerRect.width / 2 - contentWidth / 2;
  } else if (align === 'end') {
    anchoredLeft = triggerRect.right - contentWidth;
  }

  const left = clampToViewport(
    anchoredLeft,
    collisionPadding,
    viewportWidth - collisionPadding - contentWidth,
  );

  const above = triggerRect.top - contentHeight - sideOffset;
  const below = triggerRect.bottom + sideOffset;
  const fitsAbove = above >= verticalBounds.top;
  const fitsBelow = below + contentHeight <= verticalBounds.bottom;
  const anchoredTop = side === 'bottom'
    ? (fitsBelow || !fitsAbove ? below : above)
    : (fitsAbove || !fitsBelow ? above : below);

  return {
    left,
    top: clampToViewport(
      anchoredTop,
      verticalBounds.top,
      verticalBounds.bottom - contentHeight,
    ),
    // `left` is already the visible content edge, not an anchor point.
    translateX: 0,
  };
}

export const PopoverContent = React.forwardRef<HTMLDivElement, PopoverContentProps>(function PopoverContent(
  { className, align = 'center', side = 'bottom', sideOffset = 8, portal = true, collisionPadding = 8,
    fitToTriggerSide = false, style, ...rest },
  forwardedRef,
) {
  const ctx = React.useContext(PopoverContext);
  const isMenu = rest.role === 'menu';
  const useVisualBounds = isMenu || fitToTriggerSide;
  const [position, setPosition] = React.useState<(PopoverPosition & { maxHeight?: number; origin?: string }) | null>(null);
  const localContentRef = React.useRef<HTMLDivElement | null>(null);

  const assignContentRef = React.useCallback((node: HTMLDivElement | null) => {
    localContentRef.current = node;
    if (ctx?.contentRef) {
      (ctx.contentRef as any).current = node;
    }
    if (typeof forwardedRef === 'function') {
      forwardedRef(node);
    } else if (forwardedRef) {
      forwardedRef.current = node;
    }
  }, [ctx?.contentRef, forwardedRef]);

  // 计算位置并处理边界碰撞
  const updatePosition = React.useCallback(() => {
    if (!ctx?.containerRef.current || !localContentRef.current) return;

    const rect = ctx.containerRef.current.getBoundingClientRect();
    const { width: viewportWidth, height: viewportHeight } = useVisualBounds
      ? getVisualViewportSize()
      : { width: window.innerWidth, height: window.innerHeight };
    const bounds = useVisualBounds ? menuBounds(viewportHeight, collisionPadding) : undefined;
    let maxHeight = bounds && Math.max(0, bounds.bottom - bounds.top);
    let placement = side;
    let height = localContentRef.current.offsetHeight;
    if (fitToTriggerSide && bounds) {
      const above = Math.max(0, Math.min(bounds.bottom, rect.top - sideOffset) - bounds.top);
      const below = Math.max(0, bounds.bottom - Math.max(bounds.top, rect.bottom + sideOffset));
      if (height > (side === 'top' ? above : below)) placement = above >= below ? 'top' : 'bottom';
      maxHeight = placement === 'top' ? above : below;
      height = Math.min(height, maxHeight);
    }

    // offset* is unaffected by ui-zoom-fade-in scale/translate. Using the
    // transformed rect here makes overflow collision placement visibly jump.
    const nextPosition = resolvePopoverPosition({
      triggerRect: rect,
      contentWidth: localContentRef.current.offsetWidth,
      contentHeight: height,
      viewportWidth,
      viewportHeight,
      verticalBounds: bounds,
      align,
      side: placement,
      sideOffset,
      collisionPadding,
    });

    const origin = fitToTriggerSide
      ? `${rect.left + rect.width / 2 - nextPosition.left}px ${placement === 'top' ? 'bottom' : 'top'}`
      : undefined;
    setPosition((current) => (
      current
      && current.left === nextPosition.left
      && current.top === nextPosition.top
      && current.maxHeight === maxHeight
      && current.origin === origin
      && current.translateX === nextPosition.translateX
        ? current
        : { ...nextPosition, maxHeight, origin }
    ));
  }, [ctx?.containerRef, align, side, sideOffset, collisionPadding, useVisualBounds, fitToTriggerSide]);

  const presence = useMotionPresence(!!ctx?.open, {
    exitMs: readCssDurationMs('--dropdown-close-dur', 150),
    enter: 'animation',
  });

  // 退场动画完全卸载后再清空缓存位置，避免关闭首帧回退到估算高度产生可见跳动。
  React.useEffect(() => {
    if (!presence.mounted) {
      setPosition(null);
    }
  }, [presence.mounted]);

  // 初始定位 + 滚动/resize 跟随
  React.useLayoutEffect(() => {
    if (!ctx?.open || !portal || typeof window === 'undefined') {
      return;
    }

    // 监听滚动和 resize，让 popover 跟随触发器
    const handleScroll = () => updatePosition();
    const handleResize = () => updatePosition();
    const scrollParents: EventTarget[] = [];
    let resizeObserver: ResizeObserver | null = null;

    // 若 Portal DOM 已同步就绪，在首帧绘制前立即计算精确坐标，避免首帧猜测高度导致的跳动。
    updatePosition();

    // Portal 子树的 ref 可能晚于父层 layout effect 就绪，因此在下一帧统一
    // 连接定位、滚动祖先和尺寸监听。
    const frameId = requestAnimationFrame(() => {
      updatePosition();

      const contentNode = localContentRef.current;
      const triggerNode = ctx.containerRef.current;
      if (!contentNode || !triggerNode) return;

      scrollParents.push(window);
      let el: HTMLElement | null = triggerNode;
      while (el) {
        if (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth) {
          scrollParents.push(el);
        }
        el = el.parentElement;
      }
      scrollParents.forEach((parent) => {
        parent.addEventListener('scroll', handleScroll, { passive: true });
      });

      // 折叠、异步内容和字体加载都会改变尺寸；变化后必须重新锚定。
      if (typeof ResizeObserver !== 'undefined') {
        resizeObserver = new ResizeObserver(() => updatePosition());
        resizeObserver.observe(contentNode);
        resizeObserver.observe(triggerNode);
      }
    });
    window.addEventListener('resize', handleResize, { passive: true });
    const removeBounds = useVisualBounds ? subscribeMenuBounds(updatePosition) : undefined;
    const removeViewport = useVisualBounds ? addVisualViewportChangeListener(updatePosition) : undefined;

    return () => {
      removeBounds?.();
      removeViewport?.();
      cancelAnimationFrame(frameId);
      resizeObserver?.disconnect();
      scrollParents.forEach((parent) => parent.removeEventListener('scroll', handleScroll));
      window.removeEventListener('resize', handleResize);
    };
  }, [ctx?.open, ctx?.containerRef, portal, updatePosition, useVisualBounds]);

  if (!ctx || !presence.mounted) return null;

  // 当通过 portal/fixed 定位渲染时
  if (portal && typeof window !== 'undefined' && ctx.containerRef.current) {
    // Keep dialog-owned popovers inside its focus scope and above its content.
    // The overlay root is viewport-fixed; the animated dialog itself is not.
    // A body portal behind the fullscreen top layer cannot receive pointer events.
    const fullscreen = document.fullscreenElement;
    const overlayRoot = fullscreen?.contains(ctx.containerRef.current)
      ? fullscreen
      : ctx.containerRef.current.closest<HTMLElement>('[data-overlay-container="true"]');
    const parentDialog = ctx.containerRef.current.closest<HTMLElement>('[role="dialog"], [role="alertdialog"]');
    const parentZIndex = parentDialog ? Number.parseInt(getComputedStyle(parentDialog).zIndex, 10) || 0 : 0;
    // 使用计算后的位置，或默认初始位置
    const rect = ctx.containerRef.current.getBoundingClientRect();
    const defaultLeft = align === 'center' ? rect.left + rect.width / 2 : align === 'end' ? rect.right : rect.left;
    const defaultTranslateX = align === 'center' ? -50 : align === 'end' ? -100 : 0;
    const defaultTop = side === 'top' ? rect.top - sideOffset - 200 : rect.bottom + sideOffset; // 200 是估计的内容高度

    const finalLeft = position?.left ?? defaultLeft;
    const finalTop = position?.top ?? defaultTop;
    const finalTranslateX = position?.translateX ?? defaultTranslateX;

    const node = (
      <div
        role="dialog"
        data-back-host={ctx.containerId}
        ref={assignContentRef}
          className={cn(
            'fixed min-w-[200px] rounded-lg border border-border/40 bg-popover p-1.5 text-sm outline-none shadow-none',
            presence.exiting ? 'ui-zoom-fade-out' : 'ui-zoom-fade-in',
            className
          )}
        data-state={presence.exiting ? 'closed' : 'open'}
        style={{
          position: 'fixed',
          zIndex: Math.max(Z_INDEX.popover, parentZIndex + 1),
          left: finalLeft,
          top: finalTop,
          ...(isMenu ? { maxHeight: position?.maxHeight, overflowY: 'auto' } : {}),
          ...(fitToTriggerSide && position && {
            '--popover-available-height': `${position.maxHeight}px`,
            '--ui-zoom-origin': position.origin,
            overflowY: 'auto',
          }),
          ...(finalTranslateX !== 0 ? { transform: `translateX(${finalTranslateX}%)` } : {}),
          ...style,
        }}
        {...rest}
        aria-hidden={!ctx.open || rest['aria-hidden']}
        {...(!ctx.open ? ({ inert: '' } as unknown as React.HTMLAttributes<HTMLDivElement>) : {})}
      />
    );
    return createPortal(node, overlayRoot ?? document.body);
  }

  // 回退：不使用 portal 时仍采用绝对定位（可能会被裁剪）
  const alignmentClass = align === 'start' ? 'left-0' : align === 'end' ? 'right-0' : 'left-1/2 -translate-x-1/2';
  return (
    <div
      role="dialog"
      ref={assignContentRef}
      className={cn(
        'absolute mt-2 min-w-[200px] rounded-lg border border-border/40 bg-popover p-1.5 text-sm outline-none shadow-none',
        presence.exiting ? 'ui-zoom-fade-out' : 'ui-zoom-fade-in',
        alignmentClass,
        className
      )}
      data-state={presence.exiting ? 'closed' : 'open'}
      style={{ zIndex: Z_INDEX.inputBarInner, ...style }}
      {...rest}
      aria-hidden={!ctx.open || rest['aria-hidden']}
      {...(!ctx.open ? ({ inert: '' } as unknown as React.HTMLAttributes<HTMLDivElement>) : {})}
    />
  );
});
PopoverContent.displayName = 'PopoverContent';
