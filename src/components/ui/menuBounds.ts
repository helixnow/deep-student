import { getStorageWarningHeight, subscribeStorageWarningHeight, type ViewportSize } from './visualViewport';
import { getAndroidSafeAreaInsets, subscribeAndroidSafeArea } from '@/utils/platform';

// Portals are outside the app shell. The warning already includes the top inset.
export function menuBounds(height: number, padding: number) {
  const insets = getAndroidSafeAreaInsets();
  // Triggers and fixed portals use layout coordinates. The keyboard can pan
  // the visual viewport without changing its height or moving the warning.
  const viewport = typeof window === 'undefined' ? null : window.visualViewport;
  const offsetTop = Math.max(0, viewport?.offsetTop || 0);
  const top = Math.max(getStorageWarningHeight(), offsetTop + (insets?.top ?? 0)) + padding;
  const end = offsetTop + height;
  // Only reserve the part of the navigation bar not already behind the keyboard.
  const covered = viewport ? Math.max(0, document.documentElement.clientHeight - end) : 0;
  const bottom = end - Math.max(0, (insets?.bottom ?? 0) - covered) - padding;
  return { top, bottom };
}

export function subscribeMenuBounds(update: () => void) {
  const removeWarningListener = subscribeStorageWarningHeight(update);
  const removeInsetListener = subscribeAndroidSafeArea(update);
  return () => {
    removeWarningListener();
    removeInsetListener();
  };
}

/**
 * Client rects and pointer coordinates are relative to the layout viewport.
 * Measure the visible region once, then express it and the anchor in the
 * portal's CSS coordinates. Never measure the overlay's animated transform.
 */
export function overlaySpace(content: HTMLElement, viewport: ViewportSize, pad: number) {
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
    height: Math.max(0, Math.floor((bottom - top) / scaleY)),
    x, y,
    rect: (element: HTMLElement) => {
      const r = element.getBoundingClientRect();
      return { left: x(r.left), right: x(r.right), top: y(r.top), bottom: y(r.bottom), width: r.width / scaleX };
    },
  };
}
