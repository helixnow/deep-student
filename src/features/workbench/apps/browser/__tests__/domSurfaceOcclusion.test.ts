import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeBrowserSurfaceOcclusions,
  DOM_SURFACE_INPUT_SHIELD_SELECTOR,
  DOM_SURFACE_VISUAL_OCCLUDER_SELECTOR,
  elementIsRendered,
  hasVisibleElement,
  isOwnWorkbenchWindowDragging,
  isSurfaceOccluderNode,
  isTauriRuntime,
  isWorkbenchShellMotionActive,
  MODAL_SURFACE_BLOCKER_SELECTOR,
  nextSurfaceSequence,
  serializeSurfaceBoundsKey,
  stackingIndex,
} from '../domSurfaceOcclusion';

function mockRect(el: HTMLElement, x: number, y: number, width: number, height: number): void {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(new DOMRect(x, y, width, height));
}

describe('domSurfaceOcclusion', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    document.documentElement.removeAttribute('data-wb-dragging');
    document.documentElement.removeAttribute('data-wb-settling');
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    vi.restoreAllMocks();
  });

  it('generates strictly increasing surface sequence numbers', () => {
    const a = nextSurfaceSequence();
    const b = nextSurfaceSequence();
    const c = nextSurfaceSequence();
    expect(b).toBeGreaterThan(a);
    expect(c).toBeGreaterThan(b);
  });

  it('detects Tauri runtime presence without throwing', () => {
    expect(isTauriRuntime()).toBe(false);
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    expect(isTauriRuntime()).toBe(true);
  });

  it('detects workbench shell motion and own-window drag state', () => {
    const win = document.createElement('div');
    win.className = 'wb-window';
    const slot = document.createElement('div');
    win.appendChild(slot);
    document.body.appendChild(win);

    expect(isOwnWorkbenchWindowDragging(slot)).toBe(false);
    expect(isWorkbenchShellMotionActive(slot)).toBe(false);

    win.classList.add('wb-shell-dragging');
    expect(isOwnWorkbenchWindowDragging(slot)).toBe(true);
    // Live window drag stays aligned without suspending the native surface;
    // only layout settle (`data-wb-settling`) suspends the native surface.
    expect(isWorkbenchShellMotionActive(slot)).toBe(false);

    win.classList.remove('wb-shell-dragging');
    document.documentElement.setAttribute('data-wb-dragging', 'true');
    expect(isWorkbenchShellMotionActive(slot)).toBe(false);

    document.documentElement.removeAttribute('data-wb-dragging');
    document.documentElement.setAttribute('data-wb-settling', 'true');
    expect(isWorkbenchShellMotionActive(slot)).toBe(true);
  });

  it('evaluates element visibility and z-index stacking order', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    expect(elementIsRendered(el)).toBe(true);
    expect(stackingIndex(el)).toBe(0);

    el.style.zIndex = '45';
    expect(stackingIndex(el)).toBe(45);

    el.style.display = 'none';
    expect(elementIsRendered(el)).toBe(false);

    el.style.display = 'block';
    el.style.visibility = 'hidden';
    expect(elementIsRendered(el)).toBe(false);

    el.style.visibility = 'visible';
    el.style.opacity = '0.005';
    expect(elementIsRendered(el)).toBe(false);

    el.style.opacity = '0.5';
    expect(elementIsRendered(el)).toBe(true);
  });

  it('identifies direct and descendant visual occluder nodes', () => {
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    const item = document.createElement('span');
    menu.appendChild(item);
    const plain = document.createElement('div');
    document.body.append(menu, plain);

    expect(isSurfaceOccluderNode(menu)).toBe(true);
    expect(isSurfaceOccluderNode(item)).toBe(true);
    expect(isSurfaceOccluderNode(plain)).toBe(false);
    expect(isSurfaceOccluderNode(document.createTextNode('text'))).toBe(false);
    expect(isSurfaceOccluderNode(null)).toBe(false);
  });

  it('checks hasVisibleElement against both computed styles and non-zero bounding rect', () => {
    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    document.body.appendChild(modal);

    mockRect(modal, 0, 0, 0, 0);
    expect(hasVisibleElement(MODAL_SURFACE_BLOCKER_SELECTOR)).toBe(false);

    mockRect(modal, 100, 100, 400, 300);
    expect(hasVisibleElement(MODAL_SURFACE_BLOCKER_SELECTOR)).toBe(true);

    modal.style.display = 'none';
    expect(hasVisibleElement(MODAL_SURFACE_BLOCKER_SELECTOR)).toBe(false);
  });

  it('yields full slot visual & input occlusion when a modal dialog is visible', () => {
    const slot = document.createElement('div');
    document.body.appendChild(slot);
    const slotRect = new DOMRect(100, 80, 800, 500);

    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(dialog);
    mockRect(dialog, 300, 200, 400, 200);

    const layers = computeBrowserSurfaceOcclusions(slot, slotRect, { width: 1280, height: 800 });
    expect(layers.blocksBrowserInput).toBe(true);
    expect(layers.occlusions).toEqual([{ x: 100, y: 80, width: 800, height: 500 }]);
    expect(layers.inputOcclusions).toEqual([{ x: 100, y: 80, width: 800, height: 500 }]);
  });

  it('clips only higher-z-index sibling windows, dock, and dock hotzone', () => {
    const ownWin = document.createElement('div');
    ownWin.setAttribute('data-wb-window', 'browser');
    ownWin.style.zIndex = '20';
    const slot = document.createElement('div');
    ownWin.appendChild(slot);

    const lowerWin = document.createElement('div');
    lowerWin.setAttribute('data-wb-window', 'notes');
    lowerWin.style.zIndex = '10';
    mockRect(lowerWin, 100, 80, 300, 300);

    const higherWin = document.createElement('div');
    higherWin.setAttribute('data-wb-window', 'chat');
    higherWin.style.zIndex = '30';
    mockRect(higherWin, 600, 100, 300, 200);

    const hiddenHigherWin = document.createElement('div');
    hiddenHigherWin.setAttribute('data-wb-window', 'hidden');
    hiddenHigherWin.style.zIndex = '40';
    hiddenHigherWin.style.display = 'none';
    mockRect(hiddenHigherWin, 100, 80, 200, 200);

    const dock = document.createElement('div');
    dock.setAttribute('data-testid', 'wb-dock');
    mockRect(dock, 300, 540, 400, 60);

    const dockHotzone = document.createElement('div');
    dockHotzone.setAttribute('data-testid', 'wb-dock-hotzone');
    mockRect(dockHotzone, 0, 570, 1280, 10);

    document.body.append(ownWin, lowerWin, higherWin, hiddenHigherWin, dock, dockHotzone);

    const slotRect = new DOMRect(100, 80, 800, 500);
    const layers = computeBrowserSurfaceOcclusions(slot, slotRect, { width: 1280, height: 800 });

    expect(layers.blocksBrowserInput).toBe(false);
    // Non-overlapping viewport-space union clipped to slotRect [100..900, 80..580]:
    // - higherWin: [600..900, 100..300]
    // - dock above hotzone: [300..700, 540..570]
    // - dockHotzone merged with dock bottom band: [100..900, 570..580]
    expect(layers.occlusions).toEqual([
      { x: 600, y: 100, width: 300, height: 200 },
      { x: 300, y: 540, width: 400, height: 30 },
      { x: 100, y: 570, width: 800, height: 10 },
    ]);
    expect(layers.inputOcclusions).toEqual(layers.occlusions);
  });

  it('keeps page visually open around menus while applying a full-slot input shield', () => {
    const slot = document.createElement('div');
    document.body.appendChild(slot);
    const slotRect = new DOMRect(100, 80, 800, 500);

    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    document.body.appendChild(menu);
    mockRect(menu, 200, 120, 180, 140);

    const layers = computeBrowserSurfaceOcclusions(slot, slotRect, { width: 1280, height: 800 });
    expect(layers.blocksBrowserInput).toBe(true);
    expect(layers.occlusions).toEqual([{ x: 200, y: 120, width: 180, height: 140 }]);
    expect(layers.inputOcclusions).toEqual([{ x: 100, y: 80, width: 800, height: 500 }]);
  });

  it('clips visual-only occluders without blocking browser input', () => {
    const slot = document.createElement('div');
    document.body.appendChild(slot);
    const slotRect = new DOMRect(100, 80, 800, 500);

    const badge = document.createElement('div');
    badge.setAttribute('data-browser-surface-occluder', 'true');
    document.body.appendChild(badge);
    mockRect(badge, 120, 100, 60, 30);

    const layers = computeBrowserSurfaceOcclusions(slot, slotRect, { width: 1280, height: 800 });
    expect(layers.blocksBrowserInput).toBe(false);
    expect(layers.occlusions).toEqual([{ x: 120, y: 100, width: 60, height: 30 }]);
    expect(layers.inputOcclusions).toEqual(layers.occlusions);
    expect(DOM_SURFACE_VISUAL_OCCLUDER_SELECTOR).toContain('[data-browser-surface-occluder]');
    expect(DOM_SURFACE_INPUT_SHIELD_SELECTOR).toContain('[data-browser-surface-input-shield]');
  });

  it('produces deterministic, sensitivity-preserving bounds keys', () => {
    const base = {
      x: 10,
      y: 20,
      width: 800,
      height: 500,
      viewportWidth: 1280,
      viewportHeight: 800,
      occlusions: [{ x: 1, y: 2, width: 30, height: 40 }],
      inputOcclusions: [{ x: 0, y: 0, width: 800, height: 500 }],
    };
    const key1 = serializeSurfaceBoundsKey('bs_1', base);
    const key2 = serializeSurfaceBoundsKey('bs_1', { ...base });
    const keyDifferentSession = serializeSurfaceBoundsKey('bs_2', base);
    const keyDifferentInput = serializeSurfaceBoundsKey('bs_1', {
      ...base,
      inputOcclusions: base.occlusions,
    });

    expect(key1).toBe(key2);
    expect(key1).not.toBe(keyDifferentSession);
    expect(key1).not.toBe(keyDifferentInput);
  });
});
