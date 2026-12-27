import { clampPdfScale } from './pdfViewState';
import { capturePdfPoint } from './pdfReadingPosition';

interface ZoomCallbacks {
  currentScale: () => number;
  interrupt: () => void;
  preview: (value: number | null) => void;
  hideText: (hidden: boolean) => void;
  commit: (scale: number, x: number, y: number, point: ReturnType<typeof capturePdfPoint>) => void;
}

/** Shrinking a page can clamp either scroll offset without any user input. */
export function hasScrolledSince(viewport: HTMLElement, { top, left }: { top: number; left: number }) {
  return (viewport.scrollTop !== top &&
    viewport.scrollTop !== Math.min(top, Math.max(0, viewport.scrollHeight - viewport.clientHeight))) ||
    (viewport.scrollLeft !== left &&
    viewport.scrollLeft !== Math.min(left, Math.max(0, viewport.scrollWidth - viewport.clientWidth)));
}

/** Preview both input streams on the existing canvas. Only the settled size reaches PDF.js. */
export function observePdfZoom(viewport: HTMLElement, pages: HTMLElement, callbacks: ZoomCallbacks) {
  let wheelTimer: number | undefined;
  let textTimer: number | undefined;
  let hiddenLayers: Array<() => void> | undefined;
  let gesture: ReturnType<typeof begin> | undefined;

  function begin(x: number, y: number, distance: number) {
    callbacks.interrupt();
    const rect = pages.getBoundingClientRect();
    const scale = callbacks.currentScale();
    pages.style.transformOrigin = `${x - rect.left}px ${y - rect.top}px`;
    pages.style.willChange = 'transform';
    return {
      point: capturePdfPoint(viewport, x, y), distance, scale, x, y,
      next: scale, targetX: x, targetY: y,
      top: viewport.scrollTop, left: viewport.scrollLeft,
    };
  }

  function preview() {
    if (!gesture) return;
    const { scale, next, x, y, targetX, targetY } = gesture;
    window.clearTimeout(textTimer);
    if (gesture.distance) {
      // Touch events stay bound to their original target. Unmounting a touched
      // text span here would detach the rest of the pinch from the viewport.
      hiddenLayers ??= Array.from(pages.querySelectorAll<HTMLElement>('.textLayer'), layer => {
        const previous = layer.style.visibility;
        layer.style.visibility = 'hidden';
        return () => { layer.style.visibility = previous; };
      });
    } else {
      callbacks.hideText(true);
    }
    pages.style.transform = `translate(${targetX - x}px, ${targetY - y}px) scale(${next / scale})`;
  }

  function clearPreview() {
    window.clearTimeout(wheelTimer);
    hiddenLayers?.forEach(restore => restore());
    hiddenLayers = undefined;
    gesture = undefined;
    pages.style.transform = '';
    pages.style.transformOrigin = '';
    pages.style.willChange = '';
    callbacks.preview(null);
  }

  function cancel() {
    if (!gesture && textTimer === undefined) return;
    if (gesture) clearPreview();
    window.clearTimeout(textTimer);
    textTimer = undefined;
    callbacks.hideText(false);
  }

  function finish() {
    if (!gesture) return;
    const { next, targetX, targetY, point, top, left } = gesture;
    const changed = next !== gesture.scale || targetX !== gesture.x || targetY !== gesture.y;
    // A native scroll can precede its scroll event.
    const moved = hasScrolledSince(viewport, { top, left });
    if (hiddenLayers) callbacks.hideText(true);
    clearPreview();
    if (changed && !moved) callbacks.commit(next, targetX, targetY, point);
  }

  function showTextWhenSettled() {
    window.clearTimeout(textTimer);
    textTimer = window.setTimeout(() => {
      textTimer = undefined;
      callbacks.hideText(false);
    }, 400);
  }

  function onWheel(event: WheelEvent) {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    if (!event.deltaY || gesture?.distance) return;
    const { clientX: x, clientY: y } = event;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1;
    const scale = gesture?.next ?? callbacks.currentScale();
    const next = clampPdfScale(scale * Math.exp(-event.deltaY * unit / 1000));
    if (next === scale) return;
    gesture ??= begin(x, y, 0);
    // A trackpad may move its focal point between successive wheel events.
    gesture.targetX = x + (gesture.targetX - x) * next / scale;
    gesture.targetY = y + (gesture.targetY - y) * next / scale;
    gesture.next = next;
    preview();
    callbacks.preview(next);
    window.clearTimeout(wheelTimer);
    wheelTimer = window.setTimeout(finish, 120);
    showTextWhenSettled();
  }

  function onTouch(event: TouchEvent) {
    if (event.touches.length !== 2) return;
    const [a, b] = event.touches;
    const x = (a.clientX + b.clientX) / 2;
    const y = (a.clientY + b.clientY) / 2;
    const distance = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    if (event.type === 'touchstart') {
      if (distance > 0) gesture = begin(x, y, distance);
    } else if (gesture?.distance) {
      event.preventDefault();
      gesture.targetX = x;
      gesture.targetY = y;
      gesture.next = clampPdfScale(gesture.scale * distance / gesture.distance);
      preview();
    }
  }

  function onTouchEnd(event: TouchEvent) {
    if (!gesture?.distance || event.touches.length >= 2) return;
    finish();
    showTextWhenSettled();
  }

  viewport.addEventListener('wheel', onWheel, { passive: false });
  viewport.addEventListener('touchstart', onTouch, { passive: true });
  viewport.addEventListener('touchmove', onTouch, { passive: false });
  viewport.addEventListener('touchend', onTouchEnd);
  viewport.addEventListener('touchcancel', cancel);
  return {
    cancel,
    dispose() {
      cancel();
      viewport.removeEventListener('wheel', onWheel);
      viewport.removeEventListener('touchstart', onTouch);
      viewport.removeEventListener('touchmove', onTouch);
      viewport.removeEventListener('touchend', onTouchEnd);
      viewport.removeEventListener('touchcancel', cancel);
    },
  };
}
