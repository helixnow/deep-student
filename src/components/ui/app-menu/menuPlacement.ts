import type { CSSProperties } from 'react';
import { autoUpdate } from '@floating-ui/dom';
import { getAndroidSafeAreaInsets } from '@/utils/platform';
import { menuBounds } from '../menuBounds';
import type { ViewportSize } from '../visualViewport';

/** Keep every level inside its owner's focus scope, outside the scrolling panel. */
export function menuPortal(anchor: HTMLElement | null | undefined) {
  if (!anchor) return null;
  const overlay = anchor.closest<HTMLElement>('[data-overlay-container="true"]');
  if (overlay) return overlay;
  // shad/Dialog uses a viewport or split-pane wrapper around the animated panel.
  const wrapper = anchor.closest('[role="dialog"][aria-modal="true"]')?.parentElement;
  if (wrapper?.matches('.pointer-events-none.fixed, .pointer-events-none.absolute')) return wrapper;
  return document.fullscreenElement?.contains(anchor) ? document.fullscreenElement : null;
}

export function aboveMenuOwner(anchor: HTMLElement | null | undefined) {
  const owner = anchor?.closest('[role="menu"], [role="dialog"], [role="alertdialog"]');
  if (!owner) return undefined;
  const z = parseInt(getComputedStyle(owner).zIndex, 10);
  return Number.isFinite(z) ? z + 1 : undefined;
}

/**
 * Client rects and pointer coordinates are relative to the layout viewport.
 * Measure the visible region once, then express it and the anchor in the
 * portal's CSS coordinates. Never measure the menu's animated transform.
 */
export function menuSpace(content: HTMLElement, viewport: ViewportSize, pad: number) {
  const vv = window.visualViewport;
  const offset = vv && Number.isFinite(vv.offsetLeft) ? Math.max(0, vv.offsetLeft) : 0;
  const insets = getAndroidSafeAreaInsets();
  const css = insets ? null : getComputedStyle(document.documentElement);
  const inset = (edge: 'left' | 'right' | 'top' | 'bottom') =>
    insets?.[edge] ?? (parseFloat(css!.getPropertyValue(`--mobile-safe-area-${edge}`)) || 0);
  let left = offset + inset('left') + pad;
  let right = offset + viewport.width - inset('right') - pad;
  let { top, bottom } = menuBounds(viewport.height, pad);
  if (!insets) {
    const start = vv?.offsetTop || 0;
    top = Math.max(top, start + inset('top') + pad);
    const covered = Math.max(0, document.documentElement.clientHeight - start - viewport.height);
    bottom -= Math.max(0, inset('bottom') - covered);
  }

  const parent = content.offsetParent;
  let originX = 0;
  let originY = 0;
  let scaleX = 1;
  let scaleY = 1;
  if (parent instanceof HTMLElement && parent !== document.body) {
    // A transform on the portal or a containing window makes fixed positioning
    // relative to its padding box (including its own scroll offset).
    const rect = parent.getBoundingClientRect();
    if (parent.offsetWidth && rect.width) scaleX = rect.width / parent.offsetWidth;
    if (parent.offsetHeight && rect.height) scaleY = rect.height / parent.offsetHeight;
    originX = rect.left + (parent.clientLeft - parent.scrollLeft) * scaleX;
    originY = rect.top + (parent.clientTop - parent.scrollTop) * scaleY;
    const style = getComputedStyle(parent);
    if (style.overflowX !== 'visible' && parent.clientWidth) {
      left = Math.max(left, rect.left + parent.clientLeft * scaleX + pad);
      right = Math.min(right, rect.left + (parent.clientLeft + parent.clientWidth) * scaleX - pad);
    }
    if (style.overflowY !== 'visible' && parent.clientHeight) {
      top = Math.max(top, rect.top + parent.clientTop * scaleY + pad);
      bottom = Math.min(bottom, rect.top + (parent.clientTop + parent.clientHeight) * scaleY - pad);
    }
  } else if (content.style.position === 'absolute') {
    originX = -window.scrollX;
    originY = -window.scrollY;
  }

  const x = (value: number) => (value - originX) / scaleX;
  const y = (value: number) => (value - originY) / scaleY;
  return {
    left: x(left), right: x(right), top: y(top), bottom: y(bottom),
    width: Math.max(0, Math.floor((right - left) / scaleX)),
    x, y,
    rect: (element: HTMLElement) => {
      const r = element.getBoundingClientRect();
      return { left: x(r.left), right: x(r.right), top: y(r.top), bottom: y(r.bottom), width: r.width / scaleX };
    },
  };
}

// Inline constraints (e.g. maxWidth: 'none' on the runtime model picker)
// override the CSS defaults. Preserve narrower caller limits on each axis.
export function fitMenuWidth(style: CSSProperties | undefined, available?: number): CSSProperties {
  if (!style || !available) return {};
  const cap = (value: CSSProperties['maxWidth']) => {
    if (typeof value === 'number') return Math.min(value, available);
    if (value === 'none') return available;
    return `min(${value}, ${available}px)`;
  };
  return {
    ...(style.minWidth != null ? { minWidth: cap(style.minWidth) } : {}),
    ...(style.maxWidth != null ? { maxWidth: cap(style.maxWidth) } : {}),
  };
}

/** Watch size and layout shifts even when no scroll or window resize occurs. */
export function trackMenuAnchor(
  anchor: HTMLElement,
  content: HTMLElement,
  update: () => void,
  dismiss: () => void,
) {
  // RuntimeModelMenu uses a deliberate zero-size reference. A controlled
  // context menu may supply coordinates without rendering a trigger at all.
  const trigger = anchor.querySelector<HTMLElement>('.app-menu-trigger') ?? anchor;
  const rect = trigger.getBoundingClientRect();
  const hasArea = rect.width > 0 && rect.height > 0;
  const visibility = hasArea && typeof IntersectionObserver === 'function'
    ? new IntersectionObserver(([entry]) => {
        if (!entry.isIntersecting && content.isConnected) dismiss();
      })
    : null;
  visibility?.observe(trigger);
  const stop = autoUpdate(anchor, content, update, {
    // AppMenu already handles these, including visualViewport and system insets.
    ancestorResize: false,
    ancestorScroll: false,
  });
  return () => {
    stop();
    visibility?.disconnect();
  };
}
