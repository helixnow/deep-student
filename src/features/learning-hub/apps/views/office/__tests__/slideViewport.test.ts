import { afterEach, expect, it, vi } from 'vitest';
import { createSlideViewport } from '../slideViewport';

afterEach(() => vi.unstubAllGlobals());

it('serializes decoding and retires stale page and thumbnail requests', async () => {
  let scroll!: (entries: Partial<IntersectionObserverEntry>[]) => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: typeof scroll) { scroll = callback; }
    observe() {}
    disconnect() {}
  });
  const completions: (() => void)[] = [];
  const page = vi.fn((_index: number) => new Promise<ArrayBuffer>(resolve => {
    completions.push(() => resolve(new ArrayBuffer(1)));
  }));
  const render = vi.fn(async () => {
    const container = document.createElement('div');
    container.innerHTML = '<div class="pptx-preview-slide-wrapper">Slide</div>';
    return container;
  });
  const viewport = createSlideViewport({ count: 20, aspect: 0.75, page }, null, 320, render, 'Failed');
  const pages = viewport.wrapper.children;
  viewport.start();
  expect(page).toHaveBeenCalledTimes(1);
  const obsolete = vi.fn();
  const cancel = viewport.watch(2, obsolete);
  const ready = vi.fn();
  const stop = viewport.watch(5, ready);
  cancel();
  scroll([{ target: pages[0], isIntersecting: false }]);
  expect(page).toHaveBeenCalledTimes(1);
  completions.shift()!();
  await vi.waitFor(() => expect(page).toHaveBeenCalledTimes(2));
  expect(page.mock.calls[1][0]).toBe(5);
  expect(render).not.toHaveBeenCalled();
  completions.shift()!();
  await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
  expect(pages[5].textContent).toBe('Slide');
  stop();
  expect(pages[5].textContent).toBe('');
  expect(obsolete).not.toHaveBeenCalled();
  scroll([{ target: pages[8], isIntersecting: true }]);
  viewport.dispose();
  completions.shift()!();
  await Promise.resolve();
  expect(render).toHaveBeenCalledTimes(1);
  expect(pages[8].childNodes).toHaveLength(0);
});

it('aborts a stalled read only when the viewport and thumbnail both leave the page', async () => {
  let scroll!: (entries: Partial<IntersectionObserverEntry>[]) => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: typeof scroll) { scroll = callback; }
    observe() {}
    disconnect() {}
  });
  const page = vi.fn((index: number, _current: () => boolean, signal?: AbortSignal) => {
    if (index !== 0) return Promise.resolve(new ArrayBuffer(1));
    return new Promise<ArrayBuffer>((_, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  const render = vi.fn(async () => {
    const container = document.createElement('div');
    container.innerHTML = '<div class="pptx-preview-slide-wrapper">Next page</div>';
    return container;
  });
  const viewport = createSlideViewport({ count: 2, aspect: 0.75, page }, null, 320, render, 'Failed');
  viewport.start();
  const pages = viewport.wrapper.children;
  const ready = vi.fn();
  const unwatch = viewport.watch(0, ready);
  scroll([{ target: pages[0], isIntersecting: false }, { target: pages[1], isIntersecting: true }]);
  const signal = page.mock.calls[0][2]!;
  expect(signal.aborted).toBe(false);
  expect(page).toHaveBeenCalledOnce();
  unwatch();
  expect(signal.aborted).toBe(true);
  await vi.waitFor(() => expect(pages[1].textContent).toBe('Next page'));
  expect(pages[0].childNodes).toHaveLength(0);
  expect(render).toHaveBeenCalledOnce();
  expect(ready).not.toHaveBeenCalled();
  viewport.dispose();
});
