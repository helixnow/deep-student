import type { CSSProperties } from 'react';
import { observeAnchor } from '../overlayPlacement';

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
  return observeAnchor(anchor, content, update, dismiss, trigger);
}
