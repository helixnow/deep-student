import { autoUpdate } from '@floating-ui/dom';
import { subscribeMenuBounds } from './menuBounds';
import { addVisualViewportChangeListener } from './visualViewport';

export const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(value, max));

export function alignedEdge(
  start: number, end: number, size: number, align: 'start' | 'center' | 'end',
) {
  const fraction = align === 'start' ? 0 : align === 'end' ? 1 : 0.5;
  return start + (end - start - size) * fraction;
}

/** A portal behind the fullscreen top layer cannot receive pointer events. */
export function overlayPortal(anchor: HTMLElement | null | undefined) {
  const fullscreen = document.fullscreenElement;
  return fullscreen && anchor && fullscreen.contains(anchor)
    ? fullscreen
    : anchor?.closest<HTMLElement>('[data-overlay-container="true"]') ?? document.body;
}

/** Visibility follows the actual button, even when a menu measures its wrapper. */
export function observeAnchor(
  anchor: HTMLElement,
  content: HTMLElement,
  update: () => void,
  dismiss?: () => void,
  trigger = anchor,
) {
  const rect = trigger.getBoundingClientRect();
  const hasArea = rect.width > 0 && rect.height > 0;
  const visibility = dismiss && hasArea && typeof IntersectionObserver === 'function'
    ? new IntersectionObserver(([entry]) => {
        if (!entry.isIntersecting && content.isConnected) dismiss();
      })
    : null;
  visibility?.observe(trigger);
  const stop = autoUpdate(anchor, content, update, {
    // Callers also handle viewport pans and system insets.
    ancestorResize: false,
    ancestorScroll: false,
  });
  return () => {
    stop();
    visibility?.disconnect();
  };
}

/** Track the trigger and the untransformed surface, including content reflow and viewport pans. */
export function trackOverlay(
  trigger: HTMLElement,
  content: HTMLElement,
  update: () => void,
  options?: { dismiss?: () => void; closeOnScroll?: boolean },
) {
  const stop = observeAnchor(trigger, content, update, options?.dismiss);
  const onScroll = options?.closeOnScroll && options.dismiss ? options.dismiss : update;
  const removeBounds = subscribeMenuBounds(update);
  const removeViewport = addVisualViewportChangeListener(update);
  window.addEventListener('resize', update, { passive: true });
  window.addEventListener('scroll', onScroll, { capture: true, passive: true });
  return () => {
    stop();
    removeBounds();
    removeViewport();
    window.removeEventListener('resize', update);
    window.removeEventListener('scroll', onScroll, true);
  };
}
