/**
 * Pure DOM surface occlusion & runtime geometry helpers for the native child WebView.
 *
 * Native child WebViews do not participate in DOM stacking contexts. These helpers
 * compute visual/input occlusion rects from rendered workbench overlays, windows,
 * dock surfaces, and modal dialogs so the host can clip/shield the native surface.
 */
import {
  browserSurfaceOcclusionsFromRects,
  shouldSuspendBrowserSurfaceForShellMotion,
  type BrowserSurfaceBounds,
  type BrowserSurfaceOcclusion,
} from '@/features/browser';

interface TauriRuntimeWindow extends Window {
  __TAURI_INTERNALS__?: unknown;
}

let surfaceSequence = Date.now() * 1000;

export function nextSurfaceSequence(): number {
  surfaceSequence += 1;
  return surfaceSequence;
}

export function isTauriRuntime(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean((window as TauriRuntimeWindow).__TAURI_INTERNALS__)
  );
}

export function isOwnWorkbenchWindowDragging(slot: HTMLElement | null): boolean {
  return Boolean(slot?.closest('.wb-window.wb-shell-dragging'));
}

export function isWorkbenchShellMotionActive(slot: HTMLElement | null): boolean {
  if (typeof document === 'undefined') return false;
  const root = document.documentElement;
  return shouldSuspendBrowserSurfaceForShellMotion({
    globalDragging: root.hasAttribute('data-wb-dragging'),
    globalSettling: root.hasAttribute('data-wb-settling'),
    ownWindowDragging: isOwnWorkbenchWindowDragging(slot),
  });
}

export function elementIsRendered(element: HTMLElement): boolean {
  const style = window.getComputedStyle(element);
  const opacity = Number.parseFloat(style.opacity);
  return (
    style.display !== 'none' &&
    style.visibility !== 'hidden' &&
    (!Number.isFinite(opacity) || opacity > 0.01)
  );
}

export function stackingIndex(element: HTMLElement): number {
  const value = Number.parseFloat(window.getComputedStyle(element).zIndex);
  return Number.isFinite(value) ? value : 0;
}

export const DOM_SURFACE_VISUAL_OCCLUDER_SELECTOR = [
  '[data-browser-surface-occluder]',
  '[data-overlay-container="true"]',
  '[role="menu"]',
  '[data-testid="wb-dock-context-menu"]',
  '[data-testid="wb-dock-window-list"]',
  '[data-wb-tile-menu]',
  '[data-testid="workbench-dev-panel"]',
  '[data-wb-menubar]',
  '.wb-apps-root',
  '.wb-wpm-overlay',
  '[data-wb-expose-root]',
  '[data-wb-switcher-root]',
  '[data-wb-desk-menu]',
  '.wb-switcher-bar',
  '[data-testid="wb-snap-preview"]',
  '.wb-dock-mag',
  '.wb-dock-tip',
].join(',');

export const DOM_SURFACE_INPUT_SHIELD_SELECTOR = [
  '[data-browser-surface-input-shield]',
  '[data-overlay-container="true"]',
  '.wb-apps-root',
  '.wb-wpm-overlay',
  '[data-wb-expose-root]',
  '[role="menu"]',
  '[data-testid="wb-dock-context-menu"]',
  '[data-testid="wb-dock-window-list"]',
  '[data-wb-tile-menu]',
  '[data-wb-desk-menu-backdrop]',
  '[data-testid="wb-menubar-flyout-backdrop"]',
].join(',');

// A modal's backdrop needs the entire browser slot, not only the dialog
// panel. The native child cannot be dimmed by a DOM backdrop, so yield the
// full slot while any app-modal dialog is active.
export const MODAL_SURFACE_BLOCKER_SELECTOR = [
  '[data-overlay-container="true"]',
  '.wb-apps-root',
  '.wb-wpm-overlay',
  '[data-wb-expose-root]',
  '[role="dialog"][aria-modal="true"]',
  '[role="alertdialog"][aria-modal="true"]',
].join(',');

export const DOM_SURFACE_OBSERVED_ATTRIBUTES = [
  'class',
  'style',
  'hidden',
  'data-hidden',
  'data-open',
  'data-state',
  'data-wb-snap-visible',
  'aria-hidden',
  'aria-modal',
] as const;

export interface BrowserSurfaceOcclusionLayers {
  occlusions: BrowserSurfaceOcclusion[];
  inputOcclusions: BrowserSurfaceOcclusion[];
  blocksBrowserInput: boolean;
}

export function isSurfaceOccluderNode(node: EventTarget | Node | null): boolean {
  if (!(node instanceof Element)) return false;
  return (
    node.matches(DOM_SURFACE_VISUAL_OCCLUDER_SELECTOR) ||
    node.closest(DOM_SURFACE_VISUAL_OCCLUDER_SELECTOR) != null
  );
}

export function hasVisibleElement(
  selector: string,
  root: ParentNode = document,
): boolean {
  return Array.from(root.querySelectorAll<HTMLElement>(selector)).some((element) => {
    if (!elementIsRendered(element)) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  });
}

/**
 * Native child WebViews do not participate in the DOM stacking context. Mirror
 * every DOM surface above the browser page slot into the clip host. Menus have
 * a separate full-page input shield so their DOM outside-click handlers still
 * close them while the page remains visible outside the menu itself.
 */
export function computeBrowserSurfaceOcclusions(
  slot: HTMLElement,
  slotRect: DOMRectReadOnly,
  viewport: { width: number; height: number } = {
    width: window.innerWidth,
    height: window.innerHeight,
  },
  root: ParentNode = document,
): BrowserSurfaceOcclusionLayers {
  if (hasVisibleElement(MODAL_SURFACE_BLOCKER_SELECTOR, root)) {
    const fullSlot = browserSurfaceOcclusionsFromRects(slotRect, viewport, [slotRect]);
    return {
      occlusions: fullSlot,
      inputOcclusions: fullSlot,
      blocksBrowserInput: true,
    };
  }

  const ownWindow = slot.closest<HTMLElement>('[data-wb-window]');
  const ownZIndex = ownWindow ? stackingIndex(ownWindow) : 0;
  const candidates: DOMRectReadOnly[] = [];

  for (const windowElement of root.querySelectorAll<HTMLElement>('[data-wb-window]')) {
    if (windowElement === ownWindow || !elementIsRendered(windowElement)) continue;
    if (stackingIndex(windowElement) <= ownZIndex) continue;
    candidates.push(windowElement.getBoundingClientRect());
  }

  const dock = root.querySelector<HTMLElement>('[data-testid="wb-dock"]');
  if (dock && elementIsRendered(dock)) {
    candidates.push(dock.getBoundingClientRect());
  }
  // Keep the auto-hide activation strip reachable even while the Dock itself
  // is hidden behind the native browser child surface.
  const dockHotzone = root.querySelector<HTMLElement>('[data-testid="wb-dock-hotzone"]');
  if (dockHotzone && elementIsRendered(dockHotzone)) {
    candidates.push(dockHotzone.getBoundingClientRect());
  }

  for (const element of root.querySelectorAll<HTMLElement>(
    DOM_SURFACE_VISUAL_OCCLUDER_SELECTOR,
  )) {
    if (!elementIsRendered(element)) continue;
    candidates.push(element.getBoundingClientRect());
  }

  const occlusions = browserSurfaceOcclusionsFromRects(slotRect, viewport, candidates);
  const blocksBrowserInput = hasVisibleElement(DOM_SURFACE_INPUT_SHIELD_SELECTOR, root);
  const inputOcclusions = blocksBrowserInput
    ? browserSurfaceOcclusionsFromRects(slotRect, viewport, [slotRect])
    : occlusions;

  return { occlusions, inputOcclusions, blocksBrowserInput };
}

function serializeRects(rects: readonly BrowserSurfaceOcclusion[] | undefined): string {
  if (!rects || rects.length === 0) return '';
  return rects.map(({ x, y, width, height }) => `${x},${y},${width},${height}`).join(';');
}

export function serializeSurfaceBoundsKey(
  sessionId: string,
  bounds: BrowserSurfaceBounds,
): string {
  const occlusionKey = serializeRects(bounds.occlusions);
  const inputOcclusionKey = serializeRects(bounds.inputOcclusions);
  return `${sessionId}:${bounds.x}:${bounds.y}:${bounds.width}:${bounds.height}:${bounds.viewportWidth}:${bounds.viewportHeight}:${occlusionKey}:${inputOcclusionKey}`;
}
