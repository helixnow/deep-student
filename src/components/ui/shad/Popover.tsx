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
import { useRevealOnResize } from '../app-menu/appMenuFocus';
import { registerOverlayDismiss } from '../overlayDismiss';
import { overlaySpace } from '../menuBounds';
import { alignedEdge, clamp, overlayPortal, trackOverlay } from '../overlayPlacement';
import { getVisualViewportSize } from '../visualViewport';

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
  horizontalBounds?: { left: number; right: number };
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
  horizontalBounds = { left: collisionPadding, right: viewportWidth - collisionPadding },
  verticalBounds = { top: collisionPadding, bottom: viewportHeight - collisionPadding },
}: PopoverPositionInput): PopoverPosition {
  const left = clamp(
    alignedEdge(triggerRect.left, triggerRect.right, contentWidth, align),
    horizontalBounds.left,
    horizontalBounds.right - contentWidth,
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
    top: clamp(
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
  const [position, setPosition] = React.useState<{
    left: number;
    top: number;
    maxWidth?: number;
    maxHeight?: number;
    availableWidth: number;
    availableHeight: number;
    origin: string;
  } | null>(null);
  const localContentRef = React.useRef<HTMLDivElement | null>(null);

  // Reopening during the exit animation reuses the panel and its previous dimensions.
  useRevealOnResize(ctx?.open && position ? localContentRef : undefined, position);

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

  const container = ctx?.containerRef.current;
  const triggerRef = ctx?.triggerRef;
  const updatePosition = React.useCallback(() => {
    const content = localContentRef.current;
    const wrapper = ctx?.containerRef.current;
    if (!content || !wrapper) return;

    const viewport = getVisualViewportSize();
    const bounds = overlaySpace(content, viewport, collisionPadding);
    const trigger = triggerRef?.current;
    const target = trigger && bounds.rect(trigger);
    const rect = target?.width ? target : bounds.rect(wrapper);
    // Use layout dimensions, never the animated zoom transform. A previously
    // capped panel still needs its full scroll height when the keyboard moves.
    const width = Math.min(content.offsetWidth, bounds.width);
    const above = clamp(rect.top - sideOffset - bounds.top, 0, bounds.height);
    const below = clamp(bounds.bottom - rect.bottom - sideOffset, 0, bounds.height);
    const room = Math.floor(Math.max(above, below));
    const desired = Math.max(content.offsetHeight, content.scrollHeight);
    const preferred = side === 'top' ? above : below;
    const placement = desired <= preferred ? side : above > below ? 'top' : 'bottom';
    const availableHeight = Math.floor(placement === 'top' ? above : below);
    const { left, top } = resolvePopoverPosition({
      triggerRect: rect,
      contentWidth: width,
      contentHeight: Math.min(content.offsetHeight, room),
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
      horizontalBounds: bounds,
      verticalBounds: bounds,
      align,
      side: placement,
      sideOffset,
      collisionPadding,
    });

    const anchor = alignedEdge(rect.left, rect.right, 0, align);
    const origin = `${clamp(anchor - left, 0, width)}px ${placement === 'top' ? 'bottom' : 'top'}`;
    // Leave narrower caller CSS limits and visible decorations intact unless
    // the panel actually collides with a viewport edge.
    const maxWidth = content.offsetWidth >= bounds.width ? bounds.width : undefined;
    const maxHeight = isMenu || content.offsetHeight >= room ? availableHeight : undefined;
    setPosition(current => (
      current && current.left === left && current.top === top
      && current.maxWidth === maxWidth && current.maxHeight === maxHeight
      && current.availableWidth === bounds.width && current.availableHeight === availableHeight
      && current.origin === origin
        ? current
        : { left, top, maxWidth, maxHeight, availableWidth: bounds.width, availableHeight, origin }
    ));
  }, [ctx?.containerRef, triggerRef, align, side, sideOffset, collisionPadding, isMenu]);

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

  React.useLayoutEffect(() => {
    if (!ctx?.open || !portal || !presence.mounted) return;
    if (!container) {
      // Initially controlled open: the parent's ref is attached after this
      // child commits. Measure again once the portal can mount in its owner.
      const frame = requestAnimationFrame(updatePosition);
      return () => cancelAnimationFrame(frame);
    }
    const content = localContentRef.current;
    if (content) return trackOverlay(triggerRef?.current ?? container, content, updatePosition);
  }, [ctx?.open, portal, presence.mounted, container, triggerRef, updatePosition]);

  if (!ctx || !presence.mounted) return null;

  // 当通过 portal/fixed 定位渲染时
  if (portal && typeof window !== 'undefined' && ctx.containerRef.current) {
    // Keep dialog-owned popovers inside its focus scope and above its content.
    const overlayRoot = overlayPortal(ctx.containerRef.current);
    const parentDialog = ctx.containerRef.current.closest<HTMLElement>('[role="dialog"], [role="alertdialog"]');
    const parentZIndex = parentDialog ? Number.parseInt(getComputedStyle(parentDialog).zIndex, 10) || 0 : 0;
    const node = (
      <div
        role="dialog"
        data-back-host={ctx.containerId}
        ref={assignContentRef}
        className={cn(
          'fixed min-w-[min(200px,var(--popover-available-width,200px))] rounded-lg border border-border/40 bg-popover p-1.5 text-sm outline-none shadow-none',
          presence.exiting ? 'ui-zoom-fade-out' : 'ui-zoom-fade-in',
          className
        )}
        data-state={presence.exiting ? 'closed' : 'open'}
        style={{
          position: 'fixed',
          zIndex: Math.max(Z_INDEX.popover, parentZIndex + 1),
          left: position?.left ?? 0,
          top: position?.top ?? 0,
          ...(position && {
            '--ui-zoom-origin': position.origin,
            '--popover-available-width': `${position.availableWidth}px`,
            '--popover-available-height': `${position.availableHeight}px`,
            '--radix-popover-content-available-height': `${position.availableHeight}px`,
          }),
          ...style,
          ...(position?.maxWidth !== undefined && { maxWidth: position.maxWidth }),
          ...(position?.maxHeight !== undefined && { maxHeight: position.maxHeight }),
          ...((isMenu || fitToTriggerSide || position?.maxHeight !== undefined) && {
            overflowY: 'auto',
            overscrollBehavior: 'contain',
          }),
        }}
        {...rest}
        aria-hidden={!ctx.open || rest['aria-hidden']}
        {...(!ctx.open ? ({ inert: '' } as unknown as React.HTMLAttributes<HTMLDivElement>) : {})}
      />
    );
    return createPortal(node, overlayRoot);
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
