/**
 * SOTA03 P0 regression tests: debounced ResizeObserver in EnhancedPdfViewer.
 *
 * Verifies against the real exported `observeDebouncedResize` helper AND a real
 * mounted `<EnhancedPdfViewer>` instance:
 *   (a) Rapid intermediate resize events fired during CSS tiling transitions do
 *       NOT trigger intermediate containerWidth updates / `<Page>` re-renders.
 *   (b) After `PDF_RESIZE_DEBOUNCE_MS` elapses, the final settled size triggers
 *       exactly ONE update / `<Page>` re-render.
 *   (c) Unmount / cleanup cancels any pending debounce timer and disconnects
 *       the ResizeObserver without firing late callbacks.
 */

import React, { useEffect, useRef } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { renderedPageWidths, triggerSourceErrorRef, failPageOnce, protectedDocument, scrollToOffset, registerRowMeasure } = vi.hoisted(() => ({
  renderedPageWidths: [] as number[],
  triggerSourceErrorRef: { current: null as Error | null },
  failPageOnce: { current: null as 'onLoadError' | 'onRenderError' | null },
  protectedDocument: { reason: 0, answer: vi.fn(), destroy: vi.fn() },
  scrollToOffset: vi.fn(),
  registerRowMeasure: vi.fn(),
}));

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (_key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? _key,
      i18n: { language: 'en-US' },
    }),
  };
});

vi.mock('react-pdf', () => ({
  Document: ({
    children,
    onLoadSuccess,
    onSourceError,
    onPassword,
    loading,
  }: {
    children?: React.ReactNode;
    onLoadSuccess?: (doc: {
      numPages: number;
      getPage: (n: number) => Promise<{
        getViewport: () => { width: number; height: number };
        getTextContent: () => Promise<{ items: Array<{ str: string }> }>;
      }>;
      getOutline: () => Promise<unknown[]>;
      destroy: () => void;
    }) => void;
    onSourceError?: (err: Error) => void;
    onPassword?: (answer: (value: string | null) => void, reason: number) => void;
    loading?: React.ReactNode;
  }) => {
    const request = useRef(onPassword);
    request.current = onPassword;
    const firedRef = useRef(false);
    useEffect(() => {
      if (!protectedDocument.reason) return;
      request.current?.(protectedDocument.answer, protectedDocument.reason);
      return () => { protectedDocument.destroy(); };
    }, []);
    useEffect(() => {
      if (protectedDocument.reason || firedRef.current) return;
      firedRef.current = true;
      if (triggerSourceErrorRef.current) {
        onSourceError?.(triggerSourceErrorRef.current);
        return;
      }
      onLoadSuccess?.({
        numPages: 1,
        getPage: async () => ({
          getViewport: () => ({ width: 612, height: 792 }),
          getTextContent: async () => ({ items: [{ str: 'sample text' }] }),
        }),
        getOutline: async () => [],
        destroy: () => {},
      });
    }, [onLoadSuccess, onSourceError]);
    return <div data-testid="mock-pdf-document">{protectedDocument.reason ? loading : children}</div>;
  },
  Page: (props: React.ComponentProps<typeof import('react-pdf').Page>) => {
    const { width, pageNumber, renderTextLayer } = props;
    useEffect(() => {
      const event = failPageOnce.current;
      if (!event) return;
      failPageOnce.current = null;
      props[event]?.(new Error('Unavailable page'));
    }, []);
    if (typeof width === 'number') {
      renderedPageWidths.push(width);
    }
    return (
      <div data-testid={`mock-pdf-page-${pageNumber ?? 1}`} data-width={width}>
        {renderTextLayer && <div className="react-pdf__Page__textContent textLayer" />}
      </div>
    );
  },
  Thumbnail: () => null,
  pdfjs: { GlobalWorkerOptions: { workerSrc: '' }, version: '4.0.0' },
  PasswordResponses: { NEED_PASSWORD: 1, INCORRECT_PASSWORD: 2 },
}));

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, measureElement }: { count: number; measureElement?: unknown }) => ({
    getVirtualItems: () =>
      count > 0 ? [{ key: 0, index: 0, start: 0, size: 800, end: 800, lane: 0 }] : [],
    getVirtualItemForOffset: () =>
      count > 0 ? { key: 0, index: 0, start: 0, size: 800, end: 800, lane: 0 } : undefined,
    getTotalSize: () => count * 800,
    measure: () => {},
    measureElement: (row: HTMLElement | null) => {
      if (row) registerRowMeasure(row, measureElement);
    },
    scrollToIndex: () => {},
    measurementsCache: [{ index: 0, start: 0, size: 1600, end: 1600, lane: 0 }],
    scrollToOffset,
  }),
}));

import {
  EnhancedPdfViewer,
  PDF_RESIZE_DEBOUNCE_MS,
  observeDebouncedResize,
} from '../EnhancedPdfViewer';

interface MockResizeObserverRecord {
  target: Element | null;
  callback: ResizeObserverCallback;
  disconnected: boolean;
  trigger: (width: number, height?: number) => void;
}

function installMockResizeObserver() {
  const instances: MockResizeObserverRecord[] = [];
  class MockResizeObserver implements ResizeObserver {
    private record: MockResizeObserverRecord;

    constructor(callback: ResizeObserverCallback) {
      this.record = {
        target: null,
        callback,
        disconnected: false,
        trigger: (width: number, height = 800) => {
          if (this.record.disconnected || !this.record.target) return;
          const entry = {
            target: this.record.target,
            contentRect: {
              width,
              height,
              x: 0,
              y: 0,
              top: 0,
              left: 0,
              bottom: height,
              right: width,
              toJSON: () => ({}),
            } as DOMRectReadOnly,
            borderBoxSize: [],
            contentBoxSize: [],
            devicePixelContentBoxSize: [],
          } as ResizeObserverEntry;
          this.record.callback([entry], this);
        },
      };
      instances.push(this.record);
    }

    observe(target: Element) {
      this.record.target = target;
    }

    unobserve() {}

    disconnect() {
      this.record.disconnected = true;
    }
  }

  const original = globalThis.ResizeObserver;
  Object.defineProperty(globalThis, 'ResizeObserver', {
    configurable: true,
    writable: true,
    value: MockResizeObserver,
  });

  return {
    instances,
    restore: () => {
      Object.defineProperty(globalThis, 'ResizeObserver', {
        configurable: true,
        writable: true,
        value: original,
      });
    },
  };
}

const viewerSource = readFileSync(
  resolve(process.cwd(), 'src/features/pdf/components/EnhancedPdfViewer.tsx'),
  'utf8',
);

describe('EnhancedPdfViewer — debounced ResizeObserver (SOTA03 P0)', () => {
  let restoreResizeObserver: (() => void) | null = null;

  beforeEach(() => {
    renderedPageWidths.length = 0;
    triggerSourceErrorRef.current = null;
    failPageOnce.current = null;
    protectedDocument.reason = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    restoreResizeObserver?.();
    restoreResizeObserver = null;
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('wires both container and toolbar ResizeObservers through observeDebouncedResize', () => {
    expect(PDF_RESIZE_DEBOUNCE_MS).toBeGreaterThanOrEqual(100);
    expect(PDF_RESIZE_DEBOUNCE_MS).toBeLessThanOrEqual(150);
    expect(viewerSource).toContain('observeDebouncedResize(container');
    expect(viewerSource).not.toContain('new ResizeObserver(updateSize)');
  });

  it('(a) observeDebouncedResize does NOT fire on rapid intermediate sizes before debounce settles', () => {
    const mock = installMockResizeObserver();
    restoreResizeObserver = mock.restore;

    const el = document.createElement('div');
    const onResize = vi.fn();
    const stop = observeDebouncedResize(el, onResize);

    expect(mock.instances).toHaveLength(1);
    const observer = mock.instances[0];

    // Simulate CSS tiling transition firing intermediate frames
    observer.trigger(960);
    vi.advanceTimersByTime(16);
    observer.trigger(840);
    vi.advanceTimersByTime(16);
    observer.trigger(720);
    vi.advanceTimersByTime(16);
    observer.trigger(600);

    // Just before the trailing debounce window expires: still zero calls
    vi.advanceTimersByTime(PDF_RESIZE_DEBOUNCE_MS - 1);
    expect(onResize).not.toHaveBeenCalled();

    stop();
  });

  it('(b) observeDebouncedResize fires exactly once with the final settled size', () => {
    const mock = installMockResizeObserver();
    restoreResizeObserver = mock.restore;

    const el = document.createElement('div');
    const onResize = vi.fn();
    const stop = observeDebouncedResize(el, onResize);
    const observer = mock.instances[0];

    observer.trigger(1000);
    vi.advanceTimersByTime(20);
    observer.trigger(850);
    vi.advanceTimersByTime(20);
    observer.trigger(700);
    vi.advanceTimersByTime(20);
    observer.trigger(560);

    vi.advanceTimersByTime(PDF_RESIZE_DEBOUNCE_MS);

    expect(onResize).toHaveBeenCalledTimes(1);
    const entries = onResize.mock.calls[0][0] as ResizeObserverEntry[];
    expect(entries[0].contentRect.width).toBe(560);

    stop();
  });

  it.each(['wb-shell-dragging', 'wb-shell-resizing'])('waits for the owning shell to release %s', async (gesture) => {
    const mock = installMockResizeObserver();
    restoreResizeObserver = mock.restore;
    const shell = document.createElement('section');
    const el = shell.appendChild(document.createElement('div'));
    shell.classList.add(gesture);
    const onResize = vi.fn();
    const stop = observeDebouncedResize(el, onResize);
    mock.instances[0].trigger(880);
    vi.advanceTimersByTime(1000);
    mock.instances[0].trigger(910);
    vi.advanceTimersByTime(1000);
    expect(onResize).not.toHaveBeenCalled();
    shell.classList.remove(gesture);
    await Promise.resolve();
    vi.advanceTimersByTime(PDF_RESIZE_DEBOUNCE_MS);
    expect(onResize).toHaveBeenCalledOnce();
    expect(onResize.mock.calls[0][0][0].contentRect.width).toBe(910);
    shell.classList.add(gesture);
    mock.instances[0].trigger(770);
    vi.advanceTimersByTime(1000);
    stop();
    shell.classList.remove(gesture);
    await Promise.resolve();
    vi.advanceTimersByTime(1000);
    expect(onResize).toHaveBeenCalledOnce();
  });

  it('cleanup cancels a pending debounced resize and disconnects the observer', () => {
    const mock = installMockResizeObserver();
    restoreResizeObserver = mock.restore;

    const el = document.createElement('div');
    const onResize = vi.fn();
    const stop = observeDebouncedResize(el, onResize);
    const observer = mock.instances[0];

    observer.trigger(512);
    stop();

    expect(observer.disconnected).toBe(true);
    vi.advanceTimersByTime(PDF_RESIZE_DEBOUNCE_MS * 2);
    expect(onResize).not.toHaveBeenCalled();
  });

  it('handles missing global ResizeObserver gracefully without throwing', () => {
    const original = globalThis.ResizeObserver;
    Object.defineProperty(globalThis, 'ResizeObserver', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    restoreResizeObserver = () => {
      Object.defineProperty(globalThis, 'ResizeObserver', {
        configurable: true,
        writable: true,
        value: original,
      });
    };

    const el = document.createElement('div');
    const stop = observeDebouncedResize(el, vi.fn());
    expect(() => stop()).not.toThrow();
  });

  it('mounted EnhancedPdfViewer ignores intermediate resize widths and re-renders Page once on settled width', async () => {
    const mock = installMockResizeObserver();
    restoreResizeObserver = mock.restore;

    let currentViewportWidth = 1000;
    const { container } = render(
      <EnhancedPdfViewer url="https://example.test/sample.pdf" fileName="sample.pdf" />,
    );

    const viewport = container.querySelector('.ds-pdf__content-viewport') as HTMLElement | null;
    expect(viewport).not.toBeNull();
    Object.defineProperty(viewport!, 'clientWidth', {
      configurable: true,
      get: () => currentViewportWidth,
    });
    Object.defineProperty(viewport!, 'clientHeight', {
      configurable: true,
      get: () => 800,
    });

    const viewportObserver = mock.instances.find((inst) => inst.target === viewport);
    expect(viewportObserver).toBeDefined();

    // Settle initial mount width = 1000
    act(() => {
      viewportObserver!.trigger(1000, 800);
      vi.advanceTimersByTime(PDF_RESIZE_DEBOUNCE_MS);
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Clear initial mount renders so we strictly measure the tiling transition
    renderedPageWidths.length = 0;

    // Simulate tiling transition: 5 intermediate widths 16ms apart, settling at 520
    const transitionWidths = [920, 820, 720, 620, 520];
    act(() => {
      for (const width of transitionWidths) {
        currentViewportWidth = width;
        viewportObserver!.trigger(width, 800);
        vi.advanceTimersByTime(16);
      }
      // Advance to 1ms before trailing debounce fires
      vi.advanceTimersByTime(PDF_RESIZE_DEBOUNCE_MS - 17);
    });

    // (a) No intermediate widths triggered a Page re-render
    expect(renderedPageWidths).toEqual([]);

    // (b) Final 1ms completes debounce → exactly 1 settled Page width update (520)
    act(() => {
      vi.advanceTimersByTime(1);
    });

    expect(renderedPageWidths).toEqual([520]);
  });

  it('saves a touch selection once in Android highlight mode even when the primary pointer is fine', async () => {
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'android' });
    vi.stubGlobal('matchMedia', (media: string) => ({
      media,
      matches: media === '(max-width: 767.98px)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    restoreResizeObserver = installMockResizeObserver().restore;
    const onHighlightsChange = vi.fn();
    const { container, getByLabelText, getByText, getByTestId } = render(
      <EnhancedPdfViewer url="lecture.pdf" enableTextSelection onHighlightsChange={onHighlightsChange} />,
    );
    fireEvent.click(getByLabelText('pdf:toolbar.more'));
    fireEvent.click(getByText('pdf:toolbar.highlight'));
    expect(getByTestId('pdf-highlight-mode-bar')).toHaveTextContent('pdf:toolbar.highlight_mode_touch');
    const page = container.querySelector<HTMLElement>('[data-page-number="1"]')!;
    const word = document.createTextNode('Committee');
    page.querySelector('.textLayer')!.appendChild(word);
    const bounds = new DOMRect(12, 20, 320, 440);
    page.getBoundingClientRect = () => bounds;
    const range = document.createRange();
    range.selectNodeContents(word);
    const mark = new DOMRect(44, 64, 80, 22);
    range.getBoundingClientRect = () => mark;
    range.getClientRects = () => [mark] as unknown as DOMRectList;
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    onHighlightsChange.mockClear();
    fireEvent.touchEnd(page);
    document.dispatchEvent(new Event('selectionchange'));
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(onHighlightsChange).toHaveBeenCalledTimes(1);
    expect(onHighlightsChange).toHaveBeenCalledWith([expect.objectContaining({
      text: 'Committee', pageIndex: 1,
      rects: [{ x: 0.1, y: 0.1, width: 0.25, height: 0.05 }],
    })]);
    expect(selection.isCollapsed).toBe(true);
    expect(container.querySelector('.ds-pdf__highlight-bar')).toBeNull();
  });

  it('does not notify the annotation owner when a page control is selected', async () => {
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'android' });
    restoreResizeObserver = installMockResizeObserver().restore;
    const onHighlightsChange = vi.fn();
    const { container } = render(
      <EnhancedPdfViewer url="lecture.pdf" enableTextSelection onHighlightsChange={onHighlightsChange} />,
    );
    const page = container.querySelector<HTMLElement>('[data-page-number="1"]')!;
    const control = page.appendChild(document.createElement('button'));
    control.textContent = 'Select page';
    const range = document.createRange();
    range.selectNodeContents(control.firstChild!);
    range.getBoundingClientRect = () => new DOMRect(44, 64, 80, 22);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    onHighlightsChange.mockClear();
    fireEvent.touchEnd(control);
    document.dispatchEvent(new Event('selectionchange'));
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(onHighlightsChange).not.toHaveBeenCalled();
    expect(selection.toString()).toBe('Select page');
  });

  it('keeps the last measured page height while a retained library tab is hidden', () => {
    render(<EnhancedPdfViewer url="lecture.pdf" />);
    const [row, measure] = registerRowMeasure.mock.calls[0];
    const virtualizer = {
      indexFromElement: (element: HTMLElement) => Number(element.dataset.index),
      measurementsCache: [{ size: 468 }],
      options: { estimateSize: () => 800 },
    };

    // A hidden tab reports zero-height rows. Dropping a row would advance
    // the visible page on reopen even though the scroll offset hasn't changed.
    expect(row.offsetHeight).toBe(0);
    expect(measure(row, undefined, virtualizer)).toBe(468);
    virtualizer.measurementsCache = [];
    expect(measure(row, undefined, virtualizer)).toBe(800);
    Object.defineProperty(row, 'offsetHeight', { value: 921 });
    expect(measure(row, undefined, virtualizer)).toBe(921);
  });

  it('uses the previous viewport center when both width and height change on rotation', () => {
    const mock = installMockResizeObserver();
    restoreResizeObserver = mock.restore;
    const { container } = render(<EnhancedPdfViewer url="lecture.pdf" />);
    const viewport = container.querySelector<HTMLElement>('.ds-pdf__content-viewport')!;
    const observer = mock.instances.find((entry) => entry.target === viewport)!;
    const resize = (width: number, height: number) => {
      Object.defineProperties(viewport, {
        clientWidth: { configurable: true, value: width },
        clientHeight: { configurable: true, value: height },
      });
      act(() => {
        observer.trigger(width, height);
        vi.advanceTimersByTime(PDF_RESIZE_DEBOUNCE_MS);
      });
    };

    resize(320, 538);
    viewport.scrollTop = 32;
    // A row observer can run immediately after scrollToOffset, before the browser
    // sends scroll. It must not rewind the viewport to the pre-rotation offset.
    scrollToOffset.mockImplementationOnce(function (this: { shouldAdjustScrollPositionOnItemSizeChange?: () => boolean }) {
      expect(this.shouldAdjustScrollPositionOnItemSizeChange?.()).toBe(false);
    });
    resize(640, 266);
    act(() => {
      vi.advanceTimersByTime(40);
    });

    // Measured row height doubles on rotation. Keep the same passage under the center.
    expect(scrollToOffset).toHaveBeenCalledExactlyOnceWith((32 + 538 / 2) * 2 - 266 / 2);
    expect(scrollToOffset.mock.contexts[0]).toHaveProperty('shouldAdjustScrollPositionOnItemSizeChange', undefined);
  });

  async function mountZoomViewer(defaultScale: number | 'PageWidth' = 'PageWidth') {
    restoreResizeObserver = installMockResizeObserver().restore;
    const { container, getByTestId } = render(
      <EnhancedPdfViewer url="lecture.pdf" defaultScale={defaultScale} enableTextSelection />,
    );
    await act(async () => {});
    const viewport = container.querySelector<HTMLElement>('.ds-pdf__content-viewport')!;
    const sheet = container.querySelector<HTMLElement>('.ds-pdf__page-wrapper')!;
    const pages = container.querySelector<HTMLElement>('.ds-pdf__pages-container')!;
    const width = () => Number(getByTestId('mock-pdf-page-1').dataset.width);
    viewport.getBoundingClientRect = () => new DOMRect(0, 0, 600, 500);
    sheet.getBoundingClientRect = () => new DOMRect(
      -viewport.scrollLeft, -viewport.scrollTop, width(), width() * 1.5,
    );
    viewport.scrollBy = vi.fn((options: ScrollToOptions) => {
      viewport.scrollLeft += options.left ?? 0;
      viewport.scrollTop += options.top ?? 0;
    }) as typeof viewport.scrollBy;
    return { viewport, sheet, pages, width };
  }

  it('previews a wheel burst at the pointer and restores text 400ms after the last input', async () => {
    const { viewport, sheet, pages, width } = await mountZoomViewer();
    const base = width();
    const wheel = { clientX: 400, clientY: 200, deltaY: -37.5 };
    expect(sheet.querySelector('.textLayer')).not.toBeNull();
    expect(fireEvent.wheel(viewport, { ...wheel, ctrlKey: true })).toBe(false);
    act(() => { vi.advanceTimersByTime(75); });
    expect(fireEvent.wheel(viewport, { ...wheel, metaKey: true })).toBe(false);
    act(() => { vi.advanceTimersByTime(119); });
    expect(pages.style.transform).toContain('scale(');
    expect(width()).toBe(base);
    expect(sheet.querySelector('.textLayer')).toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    const ratio = Math.exp(0.075);
    expect(width()).toBeCloseTo(base * ratio, 8);
    expect(viewport.scrollLeft).toBeCloseTo(400 * (ratio - 1));
    expect(viewport.scrollTop).toBeCloseTo(200 * (ratio - 1));
    expect(pages.style.transform).toBe('');
    act(() => { vi.advanceTimersByTime(279); });
    expect(sheet.querySelector('.textLayer')).toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    expect(sheet.querySelector('.textLayer')).not.toBeNull();
  });

  it('keeps zoom when overflow shrinks, but abandons it on a native scroll before commit', async () => {
    const { viewport, width } = await mountZoomViewer();
    const base = width();
    const wheel = { clientX: 400, clientY: 200, ctrlKey: true, deltaY: 150 };
    Object.defineProperties(viewport, {
      clientWidth: { value: 420 },
      scrollWidth: { value: 540 },
    });
    viewport.scrollLeft = 150;
    fireEvent.wheel(viewport, wheel);
    viewport.scrollLeft = 120;
    act(() => { vi.advanceTimersByTime(420); });
    expect(width()).toBeCloseTo(base * Math.exp(-0.15), 8);
    const settled = width();
    fireEvent.wheel(viewport, wheel);
    viewport.scrollTop += 63;
    act(() => { vi.advanceTimersByTime(420); });
    expect(width()).toBe(settled);
  });

  it('discards a cancelled pinch and yields to native scrolling during alignment', async () => {
    const { viewport, sheet, pages, width } = await mountZoomViewer();
    const base = width();
    const fingers = (distance: number) => ({
      touches: [200, 200 + distance].map(clientX => ({ clientX, clientY: 250 })),
    });
    const word = sheet.querySelector('.textLayer')!.appendChild(document.createElement('span'));
    fireEvent.touchStart(word, fingers(170));
    fireEvent.touchMove(word, fingers(223));
    expect(word).toBeInTheDocument();
    expect(word).not.toBeVisible();
    fireEvent.touchCancel(word);
    expect(width()).toBe(base);
    expect(pages.style.transform).toBe('');
    expect(word).toBeVisible();
    fireEvent.touchStart(word, fingers(170));
    fireEvent.touchMove(word, fingers(185));
    fireEvent.touchMove(word, fingers(223));
    fireEvent.touchEnd(word);
    expect(sheet.querySelector('.textLayer')).toBeNull();
    const ratio = 223 / 170;
    expect(width()).toBeCloseTo(base * ratio, 8);
    expect(viewport.scrollLeft).toBeCloseTo(285 * ratio - 311.5);
    const userTop = viewport.scrollTop + 217;
    viewport.scrollTop = userTop;
    act(() => { vi.advanceTimersByTime(500); });
    expect(viewport.scrollTop).toBe(userTop);
    expect(sheet.querySelector('.textLayer')).not.toBeNull();
  });

  it('keeps a moving pinch center at the zoom ceiling when no new scale is committed', async () => {
    const { viewport, pages, width } = await mountZoomViewer(3);
    const base = width();
    viewport.scrollLeft = 500;
    viewport.scrollTop = 600;
    fireEvent.touchStart(viewport, {
      touches: [{ clientX: 240, clientY: 230 }, { clientX: 360, clientY: 230 }],
    });
    fireEvent.touchMove(viewport, {
      touches: [{ clientX: 258, clientY: 252 }, { clientX: 402, clientY: 252 }],
    });
    expect(pages.style.transform).toContain('translate(30px, 22px)');
    fireEvent.touchEnd(viewport);
    act(() => { vi.advanceTimersByTime(450); });
    expect(width()).toBe(base);
    expect(viewport.scrollLeft).toBeCloseTo(470);
    expect(viewport.scrollTop).toBeCloseTo(578);
    expect(pages.style.transform).toBe('');
  });

  it.each([
    ['onLoadError', 'common:messages.error.load_failed', 'pdf:actions.reopen_document'],
    ['onRenderError', 'pdf:errors.page_render_failed', 'common:retry'],
  ] as const)('isolates %s and retries at the correct scope', async (event, message, action) => {
    restoreResizeObserver = installMockResizeObserver().restore;
    failPageOnce.current = event;
    const { container, getByRole, getByTestId } = render(<EnhancedPdfViewer url="lecture.pdf" />);
    await act(async () => {});
    const doc = getByTestId('mock-pdf-document');
    const notice = getByRole('button', { name: `${action} pdf:toolbar.page` });
    expect(container.querySelector('.ds-pdf__error')).toBeNull();
    expect(notice.closest('.ds-pdf__page-wrapper')).toHaveTextContent(message);
    fireEvent.click(notice);
    await act(async () => {});
    // PDF.js retains a rejected page promise for the lifetime of the document.
    expect(getByTestId('mock-pdf-document') === doc).toBe(event === 'onRenderError');
    expect(getByTestId('mock-pdf-page-1')).toBeInTheDocument();
  });

  it.each([1, 2])('cancels password prompt %i without resubmitting and retries only on demand', reason => {
    restoreResizeObserver = installMockResizeObserver().restore;
    protectedDocument.reason = reason;
    const view = render(<EnhancedPdfViewer url="protected.pdf" />);
    const input = view.getByPlaceholderText('pdf:password.placeholder');
    fireEvent.change(input, { target: { value: 'draft' } });
    fireEvent.click(view.getByText('pdf:password.cancel'));
    expect(protectedDocument.answer).not.toHaveBeenCalled();
    expect(protectedDocument.destroy).toHaveBeenCalledTimes(1);
    expect(view.queryByTestId('mock-pdf-document')).toBeNull();
    expect(view.getByText('pdf:errors.password_protected')).toBeVisible();
    expect(view.queryByText('pdf:errors.password_protected_hint')).toBeNull();
    fireEvent.click(view.getByText('common:retry'));
    const fresh = view.getByPlaceholderText('pdf:password.placeholder');
    expect(fresh).toHaveValue('');
    fireEvent.change(fresh, { target: { value: 'manual' } });
    fireEvent.keyDown(fresh, { key: 'Enter' });
    expect(protectedDocument.answer).toHaveBeenCalledExactlyOnceWith('manual');
  });

  it('surfaces corrupt/source PDF errors via Document onSourceError (#216/#220)', () => {
    const mock = installMockResizeObserver();
    restoreResizeObserver = mock.restore;

    expect(viewerSource).toContain('onSourceError={handleDocumentLoadError}');
    triggerSourceErrorRef.current = new Error('Invalid PDF structure');

    const { container } = render(
      <EnhancedPdfViewer url="https://example.test/corrupt.pdf" fileName="corrupt.pdf" />,
    );

    expect(container.querySelector('.ds-pdf__error')).not.toBeNull();
  });
});
