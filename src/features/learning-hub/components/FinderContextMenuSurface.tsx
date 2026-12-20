import React, { useEffect, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { BACK_PRIORITY, registerBackHandler } from '@/app/navigation/androidBackCoordinator';
import { addVisualViewportChangeListener, getVisualViewportSize } from '@/components/ui/visualViewport';
import { Z_INDEX } from '@/config/zIndex';
import { useLiquidGlassLens, WallpaperReplica } from '@/features/workbench/core/liquidGlassLens';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { getStorageWarningHeight, subscribeStorageWarningHeight } from '@/app/shell/mobileShell';
import { cn } from '@/utils/cn';
import { isMobilePlatform } from '@/utils/platform';
import '@/features/workbench/styles/workbench.tokens.css';
import '@/features/workbench/components/DesktopContextMenu.css';
import './FinderContextMenuSurface.css';

export interface FinderMenuPosition {
  x: number;
  y: number;
  anchor?: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>;
}

/** Clicks (including keyboard clicks) belong to a button. Right clicks belong to a point. */
export function finderMenuPosition(event: React.MouseEvent): FinderMenuPosition {
  const { clientX: x, clientY: y, currentTarget } = event;
  if (currentTarget instanceof Element && (event.type === 'click' || (!x && !y))) {
    const { left, right, top, bottom } = currentTarget.getBoundingClientRect();
    return { x: left, y: bottom, anchor: { left, right, top, bottom } };
  }
  return { x, y };
}

interface Props {
  position: FinderMenuPosition;
  onClose: () => void;
  closing?: boolean;
  title?: string | null;
  className?: string;
  children: React.ReactNode;
}

export function FinderContextMenuSurface({ position, closing = false, title, className, onClose, children }: Props) {
  const menuRef = useRef<HTMLDivElement>(null);
  const pressedOnLayer = useRef(false);
  const compact = useMediaQuery('(pointer: coarse)') || isMobilePlatform();
  useLiquidGlassLens(menuRef, !compact);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu || closing) return;
    pressedOnLayer.current = false;
    const place = () => {
      const { width, height } = getVisualViewportSize();
      const x = window.visualViewport?.offsetLeft ?? 0;
      const y = window.visualViewport?.offsetTop ?? 0;
      const padding = getComputedStyle(menu.parentElement!);
      const left = x + parseFloat(padding.paddingLeft || '0') + 8;
      const right = x + width - parseFloat(padding.paddingRight || '0') - 8;
      const top = Math.max(y + parseFloat(padding.paddingTop || '0'), getStorageWarningHeight()) + 8;
      const bottom = y + height - parseFloat(padding.paddingBottom || '0') - 8;
      const { anchor } = position;
      const pointX = anchor ? (anchor.left + anchor.right) / 2 : position.x;
      const below = anchor ? anchor.bottom + 6 : position.y;
      const above = anchor ? anchor.top - 6 : position.y;
      const spaceBelow = bottom - below;
      const spaceAbove = above - top;
      const room = Math.max(spaceBelow, spaceAbove);
      const limit = compact ? Math.min(320, height / 2, Math.max(room, 132)) : bottom - top;
      menu.style.maxHeight = Math.max(0, Math.min(limit, bottom - top)) + 'px';
      menu.style.maxWidth = Math.max(0, right - left) + 'px';
      // Use layout dimensions, unaffected by the opening scale animation.
      const w = menu.offsetWidth;
      const h = menu.offsetHeight;
      const flip = spaceBelow < h && spaceAbove > spaceBelow;
      const preferredX = anchor && pointX > (left + right) / 2 ? anchor.right - w : position.x;
      const menuX = Math.max(left, Math.min(preferredX, right - w));
      const menuY = Math.max(top, Math.min(flip ? above - h : below, bottom - h));
      menu.style.left = menuX + 'px';
      menu.style.top = menuY + 'px';
      menu.style.transformOrigin = Math.max(0, Math.min(pointX - menuX, w)) + 'px ' + (flip ? 'bottom' : 'top');
    };
    menu.scrollTop = 0;
    place();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    observer?.observe(menu);
    const removeViewportListener = addVisualViewportChangeListener(place);
    const removeWarningListener = subscribeStorageWarningHeight(place);
    const removeWindowListener = registerEventEntries([{ target: 'window', type: 'resize', listener: place }]);
    return () => {
      observer?.disconnect();
      removeViewportListener();
      removeWarningListener();
      removeWindowListener();
    };
  }, [position, compact, closing]);

  useEffect(() => {
    if (closing) return;
    const outside = (event: Event) => {
      if (!(event.target instanceof Node) || !menuRef.current?.contains(event.target)) onClose();
    };
    const escape = (event: Event) => {
      if (event instanceof KeyboardEvent && event.key === 'Escape') onClose();
    };
    const removeBackHandler = registerBackHandler(() => {
      onClose();
      return true;
    }, BACK_PRIORITY.overlay);
    const removeListeners = registerEventEntries([
      // Mobile uses its own tap target so the dismissing tap cannot open the item underneath.
      ...(compact ? [] : [{ target: 'document' as const, type: 'pointerdown', listener: outside, options: true }]),
      { target: 'window', type: 'scroll', listener: outside, options: true },
      { target: 'document', type: 'keydown', listener: escape },
    ]);
    return () => {
      removeBackHandler();
      removeListeners();
    };
  }, [closing, compact, onClose]);

  // On touch release WebViews can retarget the opening gesture to the new
  // backdrop (or a command). A deliberate tap starts on this layer first.
  const ignoreOpeningGesture = (event: React.MouseEvent) => {
    if (!compact || pressedOnLayer.current || (event.type === 'click' && event.detail === 0)) return;
    event.preventDefault();
    event.stopPropagation();
  };

  return createPortal(
    <div
      className="finder-menu-layer"
      data-compact={compact}
      style={{ zIndex: Z_INDEX.contextMenu }}
      onPointerDownCapture={() => { pressedOnLayer.current = true; }}
      onTouchStartCapture={() => { pressedOnLayer.current = true; }}
      onClickCapture={ignoreOpeningGesture}
      onContextMenuCapture={ignoreOpeningGesture}
    >
      {compact && !closing && (
        <div
          className="finder-menu-dismiss"
          aria-hidden="true"
          onClick={(event) => { event.stopPropagation(); onClose(); }}
          onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); onClose(); }}
        />
      )}
      <div
        ref={menuRef}
        role="menu"
        aria-label={title ?? undefined}
        data-wb-blur-surface
        data-phase={closing ? 'closing' : 'open'}
        className={cn('wb-desk-menu scroll-area--native finder-context-menu', !compact && 'wb-glass-lens', className)}
      >
        {!compact && <WallpaperReplica hostRef={menuRef} enabled />}
        {compact && title && (
          <div className="mb-1 truncate border-b border-border/40 px-3 py-2 text-xs font-medium text-muted-foreground" title={title}>{title}</div>
        )}
        {children}
      </div>
    </div>,
    document.body,
  );
}
