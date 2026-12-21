import React from 'react';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const root = document.documentElement;

// All sizes here are controlled CSS pixels. Android may resize the layout
// viewport *after* the visual viewport. iOS may only report a scroll.
function installViewport(width = 360, height = 800) {
  const vv = Object.assign(new EventTarget(), { width, height, offsetTop: 0, scale: 1 });
  vi.stubGlobal('visualViewport', vv);
  let layout = height;
  vi.spyOn(root, 'clientHeight', 'get').mockImplementation(() => layout);
  return {
    vv,
    change(values: Partial<typeof vv>, event: 'resize' | 'scroll' = 'resize') {
      Object.assign(vv, values);
      act(() => { vv.dispatchEvent(new Event(event)); });
    },
    resizeWindow(next: number) {
      layout = next;
      act(() => { window.dispatchEvent(new Event('resize')); });
    },
  };
}

async function track() {
  const keyboard = await import('../useKeyboardHeight');
  const hook = renderHook(() => ({
    height: keyboard.useKeyboardHeight(),
    inset: keyboard.useKeyboardInset(),
    shown: keyboard.useIsKeyboardShown(),
  }));
  const check = (height: number, inset: number) => {
    expect(hook.result.current).toEqual({ height, inset, shown: height > 0 });
    expect(root.style.getPropertyValue('--keyboard-inset')).toBe(`${inset}px`);
  };
  return { ...hook, keyboard, check };
}

function focusDraft() {
  const form = render(<><textarea aria-label="草稿" /><input aria-label="Search" /></>);
  const [draft, search] = form.getAllByRole('textbox');
  act(() => draft.focus());
  return { draft, search };
}

describe('mobile keyboard viewport store', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'android' });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    root.style.removeProperty('--keyboard-inset');
  });

  it('does not turn an unfocused split pane into a keyboard and keeps the strict 150px boundary', async () => {
    const viewport = installViewport();
    const { check } = await track();
    viewport.resizeWindow(520);
    viewport.change({ height: 520 });
    check(0, 0);
    focusDraft();
    viewport.change({ height: 370 });
    check(0, 0);
    viewport.change({ height: 369 });
    check(151, 151);
    viewport.resizeWindow(369);
    check(151, 0);
    viewport.change({ height: 520 });
    check(0, 0);
  });

  it('drops stale padding on a late Android layout resize, even for dialogs subscribed to height alone', async () => {
    const viewport = installViewport();
    const { keyboard, check } = await track();
    const dialog = renderHook(() => keyboard.useKeyboardHeight() ? keyboard.getLayoutViewportObscuredHeight() : 0);
    focusDraft();
    viewport.change({ height: 490 });
    check(310, 310);
    expect(dialog.result.current).toBe(310);
    viewport.resizeWindow(490);
    check(310, 0);
    expect(dialog.result.current).toBe(0);
    viewport.resizeWindow(800);
    viewport.change({ height: 800 });
    check(0, 0);
  });

  it('uses a native iOS shell with a generic UA and restores a preexisting overlay after rotation', async () => {
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'ios' });
    const viewport = installViewport(430, 932);
    focusDraft();
    viewport.change({ height: 596, offsetTop: 36 });
    const { check } = await track();
    check(336, 300);
    viewport.resizeWindow(430);
    viewport.change({ width: 932, height: 228, offsetTop: 12 });
    check(202, 190);
    viewport.change({ height: 430, offsetTop: 0 });
    check(0, 0);
  });

  it('publishes scroll-only changes to iPadOS dialogs without mixing scroll with keyboard height', async () => {
    vi.stubGlobal('__DS_PLATFORM__', undefined);
    vi.stubGlobal('navigator', { userAgent: 'Macintosh', platform: 'MacIntel', maxTouchPoints: 5 });
    const viewport = installViewport(768, 900);
    const keyboard = await import('../useKeyboardHeight');
    const dialog = renderHook(() => [keyboard.useKeyboardHeight(), keyboard.getLayoutViewportObscuredHeight()]);
    focusDraft();
    viewport.change({ height: 580 });
    expect(dialog.result.current).toEqual([320, 320]);
    viewport.change({ offsetTop: 92 }, 'scroll');
    expect(dialog.result.current).toEqual([320, 228]);
    expect(keyboard.shouldBlockMobileNavigation()).toBe(false);
  });

  it('respects an explicit desktop host even with a multi-touch MacIntel UA', async () => {
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'desktop', os: 'macos' });
    vi.stubGlobal('navigator', { userAgent: 'Macintosh', platform: 'MacIntel', maxTouchPoints: 5 });
    const viewport = installViewport(1200, 900);
    const { check } = await track();
    focusDraft();
    viewport.change({ height: 540 });
    check(0, 0);
  });

  it('does not keep the old full-screen height after a focused iPad moves to a shorter pane', async () => {
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'ios' });
    const viewport = installViewport(768, 1024);
    const { check } = await track();
    focusDraft();
    viewport.change({ height: 704 });
    check(320, 320);
    viewport.resizeWindow(650);
    viewport.change({ height: 408 });
    check(242, 242);
    viewport.change({ height: 650 });
    check(0, 0);
  });

  it('does not attach a keyboard or navigation guard to read-only fields and checkboxes', async () => {
    const viewport = installViewport();
    const { check, keyboard } = await track();
    const form = render(<><textarea readOnly /><input type="checkbox" /></>);
    for (const control of [form.getByRole('textbox'), form.getByRole('checkbox')]) {
      act(() => control.focus());
      viewport.change({ height: 500 });
      check(0, 0);
      expect(keyboard.shouldBlockMobileNavigation()).toBe(false);
      expect(control).toHaveFocus();
      viewport.change({ height: 800 });
    }
  });

  it('keeps a late Android resize detectable after focus has returned to an already open overlay', async () => {
    vi.useFakeTimers();
    const viewport = installViewport();
    const { check } = await track();
    const { draft, search } = focusDraft();
    viewport.change({ height: 490 });
    act(() => { draft.blur(); vi.advanceTimersByTime(20); });
    check(0, 0);
    act(() => search.focus());
    check(310, 310);
    viewport.resizeWindow(490);
    check(310, 0);
  });

  it('counts only the keyboard portion at 2x zoom and ignores transient zero-sized frames', async () => {
    const viewport = installViewport();
    const { check } = await track();
    focusDraft();
    viewport.change({ width: 180, height: 400, scale: 2 });
    check(0, 0);
    viewport.change({ height: 240, offsetTop: 70 });
    check(320, 160);
    viewport.change({ height: 0 });
    check(320, 160);
    viewport.change({ height: 400 });
    check(0, 0);
    viewport.change({ width: 360, scale: 1, height: 800, offsetTop: 0 });
    check(0, 0);
  });

  it('keeps visibility-only subscribers stable while the keyboard pans and changes height', async () => {
    const viewport = installViewport();
    const keyboard = await import('../useKeyboardHeight');
    const renderVisibility = vi.fn(() => keyboard.useIsKeyboardShown());
    const { result } = renderHook(renderVisibility);
    focusDraft();
    viewport.change({ height: 520 });
    expect(result.current).toBe(true);
    renderVisibility.mockClear();
    viewport.change({ offsetTop: 48 }, 'scroll');
    viewport.change({ height: 480 });
    expect(renderVisibility).not.toHaveBeenCalled();
    viewport.change({ height: 800, offsetTop: 0 });
    expect(result.current).toBe(false);
  });

  it('releases padding on blur even when the WebView has gone temporarily inactive', async () => {
    vi.useFakeTimers();
    const viewport = installViewport();
    const { check } = await track();
    const { draft } = focusDraft();
    viewport.change({ height: 490 });
    check(310, 310);
    viewport.change({ height: 0 });
    act(() => { draft.blur(); vi.advanceTimersByTime(20); });
    check(0, 0);
    viewport.change({ height: 800 });
    act(() => draft.focus());
    viewport.change({ height: 560 });
    check(240, 240);
  });

  it('keeps focus handoff continuous and releases stale IME state after a real blur', async () => {
    vi.useFakeTimers();
    const viewport = installViewport();
    const { check } = await track();
    const { search } = focusDraft();
    viewport.change({ height: 480 });
    viewport.resizeWindow(480);
    act(() => { search.focus(); vi.advanceTimersByTime(20); });
    check(320, 0);
    act(() => { search.blur(); vi.advanceTimersByTime(20); });
    check(0, 0);
  });

  it('does not rearm the 200ms Android navigation guard for every prediction row resize', async () => {
    vi.useFakeTimers();
    const viewport = installViewport();
    const { keyboard } = await track();
    const { draft } = focusDraft();
    viewport.change({ height: 490 });
    expect(keyboard.shouldBlockMobileNavigation()).toBe(true);
    expect(draft).toHaveFocus();
    vi.advanceTimersByTime(220);
    viewport.change({ height: 448 });
    expect(keyboard.shouldBlockMobileNavigation()).toBe(false);
    expect(draft).not.toHaveFocus();
  });

  it('shares the listener set across hooks and detaches on the last hook-only unmount', async () => {
    const viewport = installViewport();
    const subscribe = vi.spyOn(viewport.vv, 'addEventListener');
    const remove = vi.spyOn(viewport.vv, 'removeEventListener');
    const first = await track();
    const second = await track();
    expect(subscribe).toHaveBeenCalledTimes(2);
    first.unmount();
    expect(remove).not.toHaveBeenCalled();
    focusDraft();
    viewport.change({ height: 500 });
    second.check(300, 300);
    second.unmount();
    expect(remove).toHaveBeenCalledTimes(2);
    expect(root.style.getPropertyValue('--keyboard-inset')).toBe('0px');
    viewport.change({ height: 420 });
    expect(root.style.getPropertyValue('--keyboard-inset')).toBe('0px');
  });
});
