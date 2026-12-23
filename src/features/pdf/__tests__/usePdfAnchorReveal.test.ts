import { createElement } from 'react';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AnchorRegistry } from '@/ui-kernel/services/anchors';
import { usePdfAnchorReveal } from '../interop/usePdfAnchorReveal';

let registry: AnchorRegistry;
const rect = { x: 0.1, y: 0.2, w: 0.4, h: 0.1 };
const anchor = { kind: 'pdf', resourceId: 'pdf_a', page: 3 } as const;
const focusWindow = vi.hoisted(() => vi.fn());
vi.mock('@/features/workbench', () => ({
  useWindowStore: { getState: () => ({ focusWindow }) },
}));
vi.mock('@/ui-kernel/bootstrap', () => ({ getAppKernel: () => ({ anchors: registry }) }));

function setup(resourceId = 'pdf_a', numPages = 300) {
  const root = document.createElement('div');
  Object.defineProperties(root, {
    clientWidth: { value: 600, configurable: true },
    clientHeight: { value: 450 },
  });
  document.body.appendChild(root);
  return {
    documentKey: {} as unknown,
    resourceIds: [resourceId],
    containerRef: { current: root },
    viewportRef: { current: root },
    numPages,
    onNavigate: vi.fn(),
  };
}
function addPage(root: HTMLElement, page: number) {
  const el = document.createElement('div');
  el.dataset.pageNumber = String(page);
  el.getBoundingClientRect = () => ({ width: 600, height: 900 }) as DOMRect;
  root.appendChild(el);
  return el;
}
function addPulse(page: HTMLElement) {
  const pulse = document.createElement('div');
  pulse.className = 'ds-pdf__anchor-pulse';
  pulse.getBoundingClientRect = () => new DOMRect(80, 700, 350, 24);
  pulse.scrollIntoView = vi.fn();
  page.appendChild(pulse);
  return pulse;
}
function addText(page: HTMLElement, text: string) {
  const layer = document.createElement('div');
  layer.className = 'textLayer';
  const span = document.createElement('span');
  span.textContent = text;
  span.scrollIntoView = vi.fn();
  layer.appendChild(span);
  page.appendChild(layer);
  return span;
}

beforeEach(() => { registry = new AnchorRegistry(); focusWindow.mockClear(); });
afterEach(() => { cleanup(); document.body.replaceChildren(); vi.useRealTimers(); });

describe('PDF reveal lifecycle', () => {
  it.each([
    { width: 1000, inline: 'nearest' },
    { width: 412, inline: 'start' },
  ])('centers the committed source after a virtual page replacement at width $width', async ({ width, inline }) => {
    vi.useFakeTimers();
    const options = { ...setup(), onRevealFeedback: vi.fn() };
    const viewport = options.viewportRef.current;
    Object.defineProperty(viewport, 'clientWidth', { value: width });
    const scroll = vi.fn();
    function Reader() {
      const overlay = usePdfAnchorReveal(options);
      // The page is already mounted in the overscan area when the user clicks.
      // Navigating replaces its node before React commits the blue rectangle.
      return createElement('div', {
        key: overlay?.key ?? 'previous-row',
        'data-page-number': '3',
        ref: (node: HTMLElement | null) => {
          if (node) node.getBoundingClientRect = () => new DOMRect(0, 0, 720, 1017);
        },
      }, overlay && createElement('div', {
        className: 'ds-pdf__anchor-pulse',
        ref: (node: HTMLElement | null) => {
          if (!node) return;
          node.getBoundingClientRect = () => new DOMRect(60, 790, 596, 18);
          node.scrollIntoView = scroll;
        },
      }));
    }
    render(createElement(Reader), { container: viewport });
    const previous = viewport.firstElementChild!;
    await act(async () => {
      await registry.reveal({ ...anchor, rect });
      // A frame scheduled from the navigation promise can precede the commit.
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(previous.isConnected).toBe(false);
    expect(options.onNavigate).toHaveBeenCalledExactlyOnceWith(3);
    expect(scroll).toHaveBeenCalledExactlyOnceWith({ block: 'center', inline, behavior: 'instant' });
    expect(scroll.mock.contexts[0]).toBe(viewport.querySelector('.ds-pdf__anchor-pulse'));
    expect(options.onRevealFeedback.mock.invocationCallOrder[0]).toBeLessThan(scroll.mock.invocationCallOrder[0]);
  });

  it.each(['resume', 'abort', 'expire'])('waits for a replaced pulse in a collapsed viewport (%s)', async outcome => {
    vi.useFakeTimers();
    const options = { ...setup(), onRevealFeedback: vi.fn() };
    const viewport = options.viewportRef.current;
    const page = addPage(viewport, 3);
    let resize!: () => void;
    const disconnect = vi.fn();
    vi.stubGlobal('ResizeObserver', class {
      constructor(onResize: ResizeObserverCallback) { resize = () => onResize([], this); }
      observe() {}
      unobserve() {}
      disconnect = disconnect;
    });
    try {
      const view = renderHook(() => usePdfAnchorReveal(options));
      const controller = new AbortController();
      await act(async () => { await registry.reveal({ ...anchor, rect }, { signal: controller.signal }); });
      expect(options.onRevealFeedback).not.toHaveBeenCalled();
      let width = 0;
      Object.defineProperty(viewport, 'clientWidth', { get: () => width });
      const pulse = addPulse(page);
      view.rerender();
      expect(options.onRevealFeedback).not.toHaveBeenCalled();
      expect(pulse.scrollIntoView).not.toHaveBeenCalled();
      if (outcome === 'abort') act(() => controller.abort());
      if (outcome === 'expire') await act(async () => { await vi.runAllTimersAsync(); });
      width = 600;
      act(resize);
      expect(disconnect).toHaveBeenCalled();
      if (outcome !== 'resume') {
        expect(pulse.scrollIntoView).not.toHaveBeenCalled();
        expect(options.onRevealFeedback).not.toHaveBeenCalled();
        return;
      }
      expect(pulse.scrollIntoView).toHaveBeenCalledOnce();
      expect(options.onRevealFeedback).toHaveBeenCalledExactlyOnceWith({ status: 'exact', page: 3, via: 'rect' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([0, 4])('silences a synchronous route abort with %i loaded pages', async (numPages) => {
    vi.useFakeTimers();
    const options = { ...setup('pdf_a', numPages), onRevealFeedback: vi.fn() };
    const view = renderHook((props) => usePdfAnchorReveal(props), { initialProps: options });
    const controller = new AbortController();
    await act(async () => {
      const result = registry.reveal({ ...anchor, rect }, { signal: controller.signal });
      controller.abort();
      expect(await result).toMatchObject({ ok: false, outcome: 'unhandled' });
    });
    view.rerender({ ...options, numPages: 4 });
    await vi.runAllTimersAsync();
    expect(options.onNavigate).toHaveBeenCalledTimes(numPages ? 1 : 0);
    expect(options.onRevealFeedback.mock.calls).toEqual(numPages ? [] : [
      [{ status: 'pending', reason: 'document-loading', requestedPage: 3 }],
    ]);
  });

  it.each([
    { firstScope: undefined, nextScope: undefined, cancelled: true },
    { firstScope: 'win-a', nextScope: 'win-b', cancelled: false },
    { firstScope: 'win-a', nextScope: undefined, cancelled: false },
    { firstScope: 'win-a', nextScope: 'win-a', cancelled: true },
  ])('coordinates readers from $firstScope to $nextScope', async ({ firstScope, nextScope, cancelled }) => {
    vi.useFakeTimers();
    const first = { ...setup(), focusScopeId: 'win-a', onRevealFeedback: vi.fn() };
    const next = { ...setup(), focusScopeId: nextScope ?? 'win-b', onRevealFeedback: vi.fn() };
    renderHook(() => usePdfAnchorReveal(first));
    renderHook(() => usePdfAnchorReveal(next));
    addPulse(addPage(next.viewportRef.current, 2));
    first.containerRef.current.tabIndex = next.containerRef.current.tabIndex = 0;
    await act(async () => {
      first.containerRef.current.focus();
      expect((await registry.reveal({ ...anchor, rect }, { targetScopeId: firstScope })).ok).toBe(true);
      next.containerRef.current.focus();
      expect((await registry.reveal({ ...anchor, page: 2, rect }, { targetScopeId: nextScope })).ok).toBe(true);
    });
    expect(first.onNavigate).toHaveBeenCalledExactlyOnceWith(3);
    expect(next.onRevealFeedback).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      status: 'exact', page: 2, via: 'rect',
    }));
    await act(async () => { await vi.runAllTimersAsync(); });
    if (cancelled) expect(first.onRevealFeedback).not.toHaveBeenCalled();
    else expect(first.onRevealFeedback).toHaveBeenCalledExactlyOnceWith({
      status: 'degraded', reason: 'page-timeout', page: 3, requestedPage: 3, targetScopeId: firstScope,
    });
  });

  it('treats a raw whitespace quote as page-only even without registry sanitization', async () => {
    const register = vi.spyOn(registry, 'registerAnchorRevealHandler');
    const options = { ...setup(), onRevealFeedback: vi.fn() };
    addText(addPage(options.viewportRef.current, 3), 'text');
    renderHook(() => usePdfAnchorReveal(options));
    const handler = register.mock.calls[0][1];
    await act(async () => {
      await handler.reveal({ ...anchor, quote: '   ' }, { pulse: true });
      await vi.dynamicImportSettled();
    });
    expect(options.onRevealFeedback).toHaveBeenCalledExactlyOnceWith({ status: 'page-only', page: 3 });
  });

  it('cancels the text layer wait when the handler signal aborts', async () => {
    vi.useFakeTimers();
    const register = vi.spyOn(registry, 'registerAnchorRevealHandler');
    const options = { ...setup(), onRevealFeedback: vi.fn() };
    addPage(options.viewportRef.current, 3);
    renderHook(() => usePdfAnchorReveal(options));
    const controller = new AbortController();
    await act(async () => {
      await register.mock.calls[0][1].reveal({ ...anchor, quote: 'target passage' }, {
        pulse: true, signal: controller.signal,
      });
      await vi.dynamicImportSettled();
      expect(vi.getTimerCount()).toBe(1);
      controller.abort();
      await vi.runAllTimersAsync();
    });
    expect(options.onRevealFeedback).not.toHaveBeenCalled();
  });

  it('raises an already mounted background reader before navigating to its source page', async () => {
    const options = setup();
    options.containerRef.current.dataset.wbWindowId = 'reader';
    renderHook(() => usePdfAnchorReveal(options));
    await act(async () => { await registry.reveal({ kind: 'pdf', resourceId: 'pdf_a', page: 17 }, { pulse: false }); });
    expect(focusWindow).toHaveBeenCalledWith('reader');
    expect(options.onNavigate).toHaveBeenCalledWith(17);
    expect(focusWindow.mock.invocationCallOrder[0]).toBeLessThan(options.onNavigate.mock.invocationCallOrder[0]);
  });

  it('lets an already focused jump supersede an earlier background request without refocusing', async () => {
    const options = { ...setup(), onRevealFeedback: vi.fn() };
    options.containerRef.current.dataset.wbWindowId = 'reader';
    renderHook(() => usePdfAnchorReveal(options));
    await act(async () => {
      const older = registry.reveal({ ...anchor, page: 500, rect });
      options.containerRef.current.dataset.focused = 'true';
      const newer = registry.reveal(anchor);
      expect((await older).ok).toBe(true);
      expect((await newer).ok).toBe(true);
    });
    expect(focusWindow).not.toHaveBeenCalled();
    expect(options.onNavigate).toHaveBeenCalledExactlyOnceWith(3);
    expect(options.onRevealFeedback).toHaveBeenCalledExactlyOnceWith({ status: 'page-only', page: 3 });
  });

  it('uses the originating reader even when the same PDF is mounted in a second window', async () => {
    const first = { ...setup(), focusScopeId: 'first' };
    const other = { ...setup(), focusScopeId: 'second' };
    renderHook(() => usePdfAnchorReveal(first));
    renderHook(() => usePdfAnchorReveal(other));
    await act(async () => {
      await registry.reveal({ kind: 'pdf', resourceId: 'pdf_a', page: 18 }, {
        targetScopeId: 'first', pulse: false,
      });
    });
    expect(first.onNavigate).toHaveBeenCalledWith(18);
    expect(other.onNavigate).not.toHaveBeenCalled();
  });

  it('only reports feedback in the focused reader when a newer reader has the same PDF', async () => {
    const first = { ...setup(), onRevealFeedback: vi.fn() };
    const second = { ...setup(), onRevealFeedback: vi.fn() };
    renderHook(() => usePdfAnchorReveal(first));
    renderHook(() => usePdfAnchorReveal(second));
    first.containerRef.current.tabIndex = 0;
    first.containerRef.current.focus();
    addPulse(addPage(first.viewportRef.current, 3));
    await act(async () => { await registry.reveal({ ...anchor, rect }); });
    expect(first.onRevealFeedback).toHaveBeenCalledExactlyOnceWith({ status: 'exact', page: 3, via: 'rect' });
    expect(second.onNavigate).not.toHaveBeenCalled();
    expect(second.onRevealFeedback).not.toHaveBeenCalled();
  });

  it('routes two PDFs and a media viewer independently and unregisters only the disposed viewer', async () => {
    const a = setup();
    const b = setup('pdf_b');
    const mediaSeek = vi.fn(() => true);
    const unregisterMedia = registry.registerAnchorRevealHandler('media', { canHandle: () => 'exact-mounted', reveal: mediaSeek });
    const first = renderHook(() => usePdfAnchorReveal(a));
    renderHook(() => usePdfAnchorReveal(b));
    await act(async () => { await registry.reveal({ kind: 'pdf', resourceId: 'pdf_a', page: 218 }, { pulse: false }); });
    expect(a.onNavigate).toHaveBeenCalledWith(218);
    expect(b.onNavigate).not.toHaveBeenCalled();
    first.unmount();
    await act(async () => { await registry.reveal({ kind: 'pdf', resourceId: 'pdf_b', page: 12 }, { pulse: false }); });
    expect(b.onNavigate).toHaveBeenCalledWith(12);
    await registry.reveal({ kind: 'media', resourceId: 'lecture', startMs: 5000 });
    expect(mediaSeek).toHaveBeenCalledTimes(1);
    unregisterMedia();
  });

  it('uses latest page count/navigation after zoom and cancels the old binary document registration', async () => {
    const a = setup();
    const view = renderHook((props) => usePdfAnchorReveal(props), { initialProps: a });
    const nextNavigate = vi.fn();
    view.rerender({ ...a, numPages: 12, onNavigate: nextNavigate });
    await act(async () => { await registry.reveal({ kind: 'pdf', resourceId: 'pdf_a', page: 218 }, { pulse: false }); });
    expect(nextNavigate).toHaveBeenCalledWith(12);
    expect(a.onNavigate).not.toHaveBeenCalled();
    view.rerender({ ...a, documentKey: {}, resourceIds: ['pdf_b'], onNavigate: nextNavigate });
    const result = await registry.reveal({ kind: 'pdf', resourceId: 'pdf_a', page: 2 }, { splitIfClosed: false });
    expect(result.ok).toBe(false);
    await act(async () => { await registry.reveal({ kind: 'pdf', resourceId: 'pdf_b', page: 3 }, { pulse: false }); });
    expect(nextNavigate).toHaveBeenLastCalledWith(3);
  });

  it('reports the nearest page instead of painting a stale rectangle on it', async () => {
    const options = { ...setup('pdf_a', 4), onPageOnly: vi.fn() };
    addPage(options.viewportRef.current, 4);
    const view = renderHook(() => usePdfAnchorReveal(options));
    await act(async () => {
      await registry.reveal({ kind: 'pdf', resourceId: 'pdf_a', page: 8, rect: { x: 0.1, y: 0.2, w: 0.4, h: 0.1 } });
    });
    expect(options.onNavigate).toHaveBeenCalledWith(4);
    expect(options.onPageOnly).toHaveBeenCalledWith(4, 8);
    expect(view.result.current).toBeNull();
  });

  it('reports out-of-range once through the structured callback, without a misplaced pulse', async () => {
    const options = { ...setup('pdf_a', 2), onPageOnly: vi.fn(), onRevealFeedback: vi.fn() };
    addPage(options.viewportRef.current, 2);
    const view = renderHook(() => usePdfAnchorReveal(options));
    await act(async () => { await registry.reveal({ ...anchor, rect }); });
    expect(options.onNavigate).toHaveBeenCalledExactlyOnceWith(2);
    expect(options.onRevealFeedback).toHaveBeenCalledExactlyOnceWith({
      status: 'degraded', reason: 'out-of-range', requestedPage: 3, page: 2,
    });
    expect(options.onPageOnly).not.toHaveBeenCalled();
    expect(view.result.current).toBeNull();
  });

  it('claims the request while loading but only reports a hit after the pulse mounts', async () => {
    const options = { ...setup('pdf_a', 0), onRevealFeedback: vi.fn() };
    const view = renderHook((props) => usePdfAnchorReveal(props), { initialProps: options });
    await act(async () => {
      expect(await registry.reveal({ ...anchor, rect })).toMatchObject({ ok: true, outcome: 'revealed-in-open-pane' });
    });
    expect(options.onRevealFeedback).toHaveBeenCalledExactlyOnceWith({
      status: 'pending', reason: 'document-loading', requestedPage: 3,
    });
    expect(options.onNavigate).not.toHaveBeenCalled();
    expect(view.result.current).toBeNull();
    addPulse(addPage(options.viewportRef.current, 3));
    await act(async () => { view.rerender({ ...options, numPages: 4 }); });
    expect(options.onNavigate).toHaveBeenCalledExactlyOnceWith(3);
    expect(view.result.current).toMatchObject({ page: 3, rect: { ...rect, h: expect.closeTo(rect.h, 12) } });
    expect(options.onRevealFeedback).toHaveBeenCalledTimes(2);
    expect(options.onRevealFeedback).toHaveBeenLastCalledWith({ status: 'exact', page: 3, via: 'rect' });
    view.rerender({ ...options, documentKey: {}, numPages: 4 });
    expect(view.result.current).toBeNull();
    expect(options.onRevealFeedback).toHaveBeenCalledTimes(2);
  });

  it('drops a queued reveal when the document changes even if its resource ID is reused', async () => {
    const options = { ...setup('pdf_a', 0), onRevealFeedback: vi.fn() };
    const view = renderHook((props) => usePdfAnchorReveal(props), { initialProps: options });
    await act(async () => { await registry.reveal({ ...anchor, rect }); });
    view.rerender({ ...options, documentKey: {}, numPages: 1 });
    expect(options.onNavigate).not.toHaveBeenCalled();
    expect(options.onRevealFeedback).toHaveBeenCalledTimes(1);
    expect(view.result.current).toBeNull();
  });

  it('retains only the last pre-load reveal and navigates when the new PDF loads', async () => {
    const options = setup('pdf_a', 0);
    const view = renderHook((props) => usePdfAnchorReveal(props), { initialProps: options });
    await act(async () => {
      await registry.reveal({ kind: 'pdf', resourceId: 'pdf_a', page: 12 }, { pulse: false });
      await registry.reveal({ kind: 'pdf', resourceId: 'pdf_a', page: 218 }, { pulse: false });
    });
    expect(options.onNavigate).not.toHaveBeenCalled();
    // 异步 VFS 别名加入不能丢掉此前的跳页意图。
    view.rerender({ ...options, resourceIds: ['pdf_a', 'vfs_a'] });
    view.rerender({ ...options, resourceIds: ['pdf_a', 'vfs_a'], numPages: 250 });
    expect(options.onNavigate).toHaveBeenCalledExactlyOnceWith(218);
  });

  it('aborts pending page timers immediately on superseding reveal, document switch and unmount', async () => {
    vi.useFakeTimers();
    const options = { ...setup(), onRevealFeedback: vi.fn() };
    const view = renderHook((props) => usePdfAnchorReveal(props), { initialProps: options });
    await act(async () => {
      await registry.reveal({ kind: 'pdf', resourceId: 'pdf_a', page: 218, quote: 'pending text' });
      await registry.reveal({ kind: 'pdf', resourceId: 'pdf_a', page: 12, quote: 'new target' });
    });
    expect(vi.getTimerCount()).toBe(1);
    view.rerender({ ...options, documentKey: {}, resourceIds: ['pdf_b'] });
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => { await registry.reveal({ kind: 'pdf', resourceId: 'pdf_b', page: 2, quote: 'waiting' }); });
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
    await vi.runAllTimersAsync();
    expect(options.onRevealFeedback).not.toHaveBeenCalled();
  });

  it('distinguishes page mount timeout from a quote the text layer cannot locate', async () => {
    vi.useFakeTimers();
    const options = { ...setup(), onRevealFeedback: vi.fn(), onPageOnly: vi.fn() };
    renderHook(() => usePdfAnchorReveal(options));
    await act(async () => {
      await registry.reveal({ ...anchor, quote: 'missing page' });
      await vi.runAllTimersAsync();
    });
    expect(options.onRevealFeedback).toHaveBeenCalledExactlyOnceWith({
      status: 'degraded', reason: 'page-timeout', page: 3, requestedPage: 3,
    });
    expect(options.onPageOnly).not.toHaveBeenCalled();
  });

  it.each(['different passage', null])('reports quote-unlocated for text layer %s', async (text) => {
    vi.useFakeTimers();
    const options = { ...setup(), onRevealFeedback: vi.fn(), onPageOnly: vi.fn() };
    const page = addPage(options.viewportRef.current, 3);
    if (text) addText(page, text);
    renderHook(() => usePdfAnchorReveal(options));
    await act(async () => {
      await registry.reveal({ ...anchor, quote: 'target passage' });
      await vi.dynamicImportSettled();
      await vi.runAllTimersAsync();
    });
    expect(options.onNavigate).toHaveBeenCalledExactlyOnceWith(3);
    expect(options.onRevealFeedback).toHaveBeenCalledExactlyOnceWith({
      status: 'degraded', reason: 'quote-unlocated', page: 3, requestedPage: 3,
    });
    expect(options.onPageOnly).not.toHaveBeenCalled();
  });

  it('aborts a superseded text search and clears a successful quote flash on unmount', async () => {
    vi.useFakeTimers();
    const options = { ...setup(), onRevealFeedback: vi.fn() };
    const oldPage = addPage(options.viewportRef.current, 3);
    const hit = addText(addPage(options.viewportRef.current, 4), 'the target passage');
    const view = renderHook(() => usePdfAnchorReveal(options));
    await act(async () => {
      await registry.reveal({ ...anchor, quote: 'old passage' });
      await vi.dynamicImportSettled();
      expect(vi.getTimerCount()).toBe(1);
      await registry.reveal({ ...anchor, page: 4, quote: 'target passage' });
      await vi.dynamicImportSettled();
    });
    const stale = addText(oldPage, 'old passage');
    await vi.advanceTimersByTimeAsync(120);
    expect(stale.scrollIntoView).not.toHaveBeenCalled();
    expect(stale.classList.contains('ds-pdf-quote-flash')).toBe(false);
    expect(hit.classList.contains('ds-pdf-quote-flash')).toBe(true);
    expect(options.onRevealFeedback).toHaveBeenCalledExactlyOnceWith({ status: 'exact', page: 4, via: 'quote' });
    view.unmount();
    await vi.runAllTimersAsync();
    expect(hit.classList.contains('ds-pdf-quote-flash')).toBe(false);
    expect(options.onRevealFeedback).toHaveBeenCalledTimes(1);
  });

  it('does not claim an exact hit for disabled pulses or page-only requests', async () => {
    const options = { ...setup(), onRevealFeedback: vi.fn(), onPageOnly: vi.fn() };
    addPage(options.viewportRef.current, 3);
    const view = renderHook(() => usePdfAnchorReveal(options));
    await act(async () => {
      await registry.reveal({ ...anchor, rect, quote: 'target passage' }, { pulse: false });
      await registry.reveal({ ...anchor, page: 4 });
    });
    expect(options.onRevealFeedback.mock.calls).toEqual([
      [{ status: 'page-only', page: 3 }],
      [{ status: 'page-only', page: 4 }],
    ]);
    expect(options.onPageOnly).not.toHaveBeenCalled();
    expect(view.result.current).toBeNull();
  });

  it('clips a pulse, cancels its timer and clears it when a pulse-free reveal supersedes it', async () => {
    vi.useFakeTimers();
    const options = setup();
    addPage(options.viewportRef.current, 3);
    const view = renderHook(() => usePdfAnchorReveal(options));
    await act(async () => {
      await registry.reveal({ kind: 'pdf', resourceId: 'pdf_a', page: 3, rect: { x: 0.1, y: 0.2, w: 0.4, h: 0.1 } });
    });
    expect(view.result.current?.page).toBe(3);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await act(async () => { await registry.reveal({ kind: 'pdf', resourceId: 'pdf_a', page: 4 }, { pulse: false }); });
    expect(view.result.current).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not cancel an active pulse when the same document gains its VFS alias', async () => {
    vi.useFakeTimers();
    const options = setup();
    addPage(options.viewportRef.current, 3);
    const view = renderHook((props) => usePdfAnchorReveal(props), { initialProps: options });
    await act(async () => {
      await registry.reveal({ kind: 'pdf', resourceId: 'pdf_a', page: 3, rect: { x: 0.1, y: 0.2, w: 0.4, h: 0.1 } });
    });
    view.rerender({ ...options, resourceIds: ['pdf_a', 'vfs_a'] });
    expect(view.result.current?.page).toBe(3);
    expect(options.onNavigate).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels pending page waits when caller aborts two microtasks later or after handoff', async () => {
    vi.useFakeTimers();
    const options = { ...setup(), onRevealFeedback: vi.fn(), onPageOnly: vi.fn() };
    renderHook(() => usePdfAnchorReveal(options));

    const microtaskAbort = new AbortController();
    let result!: Awaited<ReturnType<typeof registry.reveal>>;
    await act(async () => {
      const pending = registry.reveal({ ...anchor, rect }, { signal: microtaskAbort.signal });
      await Promise.resolve();
      await Promise.resolve();
      microtaskAbort.abort();
      result = await pending;
      await vi.runAllTimersAsync();
    });
    expect(result.ok).toBe(false);
    expect(result.outcome).toBe('unhandled');
    expect(options.onRevealFeedback).not.toHaveBeenCalled();

    const postHandoffAbort = new AbortController();
    await act(async () => {
      const claimed = await registry.reveal({ ...anchor, rect }, { signal: postHandoffAbort.signal });
      expect(claimed.ok).toBe(true);
      postHandoffAbort.abort();
      await vi.runAllTimersAsync();
    });
    expect(options.onRevealFeedback).not.toHaveBeenCalled();
  });

  it('preserves cold-start targeted and host-opened reveals until pages load, and honors post-alias aborts', async () => {
    vi.useFakeTimers();

    // 1. Targeted cold start (targetScopeId)
    const targetedOptions = { ...setup('pdf_a', 0), focusScopeId: 'reader-slot', onRevealFeedback: vi.fn() };
    const targetedPromise = registry.reveal({ ...anchor, rect }, { targetScopeId: 'reader-slot' });
    const targetedView = renderHook((props) => usePdfAnchorReveal(props), { initialProps: targetedOptions });
    const targetedResult = await targetedPromise;
    expect(targetedResult).toMatchObject({ ok: true, outcome: 'opened-and-revealed' });
    addPage(targetedOptions.viewportRef.current, 3);
    await act(async () => {
      targetedView.rerender({ ...targetedOptions, numPages: 10 });
    });
    expect(targetedOptions.onNavigate).toHaveBeenCalledExactlyOnceWith(3);
    targetedView.unmount();

    // 2. Host-opened cold start (openAnchor)
    const hostOptions = { ...setup('pdf_b', 0), onRevealFeedback: vi.fn() };
    let hostView: ReturnType<typeof renderHook<ReturnType<typeof usePdfAnchorReveal>, typeof hostOptions>> | null = null;
    registry.dispose();
    registry = new AnchorRegistry({
      openAnchor: () => {
        hostView = renderHook((props) => usePdfAnchorReveal(props), { initialProps: hostOptions });
        return true;
      },
    });
    const hostResult = await registry.reveal({ kind: 'pdf', resourceId: 'pdf_b', page: 3, rect });
    expect(hostResult).toMatchObject({ ok: true, outcome: 'opened-and-revealed' });
    addPage(hostOptions.viewportRef.current, 3);
    await act(async () => {
      hostView!.rerender({ ...hostOptions, numPages: 10 });
    });
    expect(hostOptions.onNavigate).toHaveBeenCalledExactlyOnceWith(3);
    hostView!.unmount();

    // 2b. Cold-start caller abort after opened-and-revealed cancels pending PDF jump
    const coldAbortOptions = { ...setup('pdf_d', 0), focusScopeId: 'cold-abort-slot', onRevealFeedback: vi.fn() };
    const coldCallerAbort = new AbortController();
    const coldAbortPromise = registry.reveal(
      { kind: 'pdf', resourceId: 'pdf_d', page: 3, rect },
      { targetScopeId: 'cold-abort-slot', signal: coldCallerAbort.signal },
    );
    const coldAbortView = renderHook((props) => usePdfAnchorReveal(props), { initialProps: coldAbortOptions });
    const coldAbortResult = await coldAbortPromise;
    expect(coldAbortResult).toMatchObject({ ok: true, outcome: 'opened-and-revealed' });
    coldCallerAbort.abort();
    addPage(coldAbortOptions.viewportRef.current, 3);
    await act(async () => {
      coldAbortView.rerender({ ...coldAbortOptions, numPages: 10 });
      await vi.runAllTimersAsync();
    });
    expect(coldAbortOptions.onNavigate).not.toHaveBeenCalled();
    coldAbortView.unmount();

    // 3. External caller abort still cancels pending reveal after a VFS alias arrives
    const aliasOptions = { ...setup('pdf_c', 0), onRevealFeedback: vi.fn() };
    const aliasView = renderHook((props) => usePdfAnchorReveal(props), { initialProps: aliasOptions });
    const callerAbort = new AbortController();
    await act(async () => {
      const claimed = await registry.reveal(
        { kind: 'pdf', resourceId: 'pdf_c', page: 3, rect },
        { signal: callerAbort.signal },
      );
      expect(claimed.ok).toBe(true);
    });
    aliasView.rerender({ ...aliasOptions, resourceIds: ['pdf_c', 'vfs_c'] });
    callerAbort.abort();
    addPage(aliasOptions.viewportRef.current, 3);
    await act(async () => {
      aliasView.rerender({ ...aliasOptions, resourceIds: ['pdf_c', 'vfs_c'], numPages: 10 });
      await vi.runAllTimersAsync();
    });
    expect(aliasOptions.onNavigate).not.toHaveBeenCalled();
    expect(aliasOptions.onRevealFeedback).toHaveBeenCalledExactlyOnceWith({
      status: 'pending', reason: 'document-loading', requestedPage: 3,
    });
    aliasView.unmount();
  });
});
