/**
 * Wave-2C OOD PDF Viewer regression suite (G13 + G14):
 * 1. Deep-page jump programmatic lock & anti-drift suppression
 * 2. Zero TextLayer rebuild on Search Next/Prev + throttled scan completion + Enter advance
 * 3. Scanned-PDF banner doc-switch & load-error reset, deduplicated hint, complete en-US/zh-CN i18n
 * 4. More -> Highlight explicit active mode bar (keeps text selection ON) & always-visible More -> Export
 * 5. Intrinsic PDF /Rotate preservation (rotate={undefined} when user rotation === 0)
 */
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dstu } from '@/dstu';
import { cancelPdfProcessing, getPdfProcessingStatus, retryPdfProcessing, startPdfProcessing } from '@/api/vfsPdfProcessingApi';
import { usePdfProcessingStore } from '../stores/pdfProcessingStore';
import { loadPdfViewState, pdfViewStateKey, savePdfViewState } from '../pdfViewState';
import { addTypedEventListener, dispatchTypedEvent } from '@/events';
import { requestLibraryPdfSearch } from '@/events/libraryPdfSearch';
import { usePdfPageRefs } from '@/features/chat/components/input-bar/usePdfPageRefs';
import type { PdfPageRefTarget } from '@/features/chat/components/input-bar/pdfPageRefRouting';
import type { PdfSemanticAnchor } from '@/ui-kernel/contracts/interop';
import { PdfWindowActiveContext } from '../components/CancelablePdfCanvas';

import enPdfLocale from '@/locales/en-US/pdf.json';
import zhPdfLocale from '@/locales/zh-CN/pdf.json';
import {
  applyActiveSearchMarkInViewport,
  collectPageSearchMatches,
  renderSearchHighlightedText,
  stepSearchMatchIndex,
} from '../pdfSearch';

const mockState = vi.hoisted(() => ({
  eventHandlers: new Map<string, (event: { payload: unknown }) => void>(),
  locale: 'en-US',
  registerReveal: vi.fn((_kind: string, _handler: {
    reveal: (anchor: PdfSemanticAnchor, ctx: { pulse: boolean }) => Promise<boolean>;
  }) => () => {}),
  saveBinaryFile: vi.fn(async () => ({ canceled: false })),
  showGlobalNotification: vi.fn(),
  scrollToIndex: vi.fn(),
  measure: vi.fn(),
  documentBehavior: {
    mode: 'text' as 'text' | 'scanned' | 'error',
    numPages: 12,
    pageTexts: new Map<number, string>(),
    intrinsicRotate: 0,
  },
  pageRenderLog: [] as Array<{
    pageNumber: number;
    rotate: number | undefined;
    customTextRenderer: unknown;
  }>,
  virtualItemCount: 1,
  thumbnailPage: { cleanup: vi.fn() },
  getOutline: vi.fn(async (): Promise<unknown> => null),
  getDestination: vi.fn(),
  loads: [] as Array<{ succeed: () => void; fail: () => void }>,
}));

vi.mock('@/api/vfsPdfProcessingApi', () => ({
  cancelPdfProcessing: vi.fn(),
  getPdfProcessingStatus: vi.fn(),
  retryPdfProcessing: vi.fn(),
  startPdfProcessing: vi.fn(),
}));
vi.mock('@tauri-apps/api/event', async importOriginal => ({
  ...await importOriginal<typeof import('@tauri-apps/api/event')>(),
  listen: async (name: string, callback: (event: { payload: unknown }) => void) => {
    mockState.eventHandlers.set(name, callback);
    return () => mockState.eventHandlers.delete(name);
  },
}));

vi.mock('react-i18next', () => {
  const lookup = (obj: Record<string, unknown>, path: string): string | undefined => {
    let cur: unknown = obj;
    for (const part of path.split('.')) {
      if (!cur || typeof cur !== 'object') return undefined;
      cur = (cur as Record<string, unknown>)[part];
    }
    return typeof cur === 'string' ? cur : undefined;
  };
  return {
    initReactI18next: { type: '3rdParty', init: () => {} },
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) => {
        const stripped = key.startsWith('pdf:') ? key.slice(4) : key;
        const locale = mockState.locale === 'zh-CN' ? zhPdfLocale : enPdfLocale;
        let resolved = lookup(locale as unknown as Record<string, unknown>, stripped);
        if (!resolved && typeof opts?.defaultValue === 'string') {
          resolved = opts.defaultValue;
        }
        if (!resolved) return key;
        if (opts) {
          for (const [k, v] of Object.entries(opts)) {
            if (k === 'defaultValue') continue;
            resolved = resolved.replaceAll(`{{${k}}}`, String(v));
          }
        }
        return resolved;
      },
    }),
  };
});

vi.mock('@/utils/fileManager', () => ({
  fileManager: {
    saveBinaryFile: mockState.saveBinaryFile,
  },
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: mockState.showGlobalNotification,
}));

vi.mock('@/ui-kernel/bootstrap', () => ({
  getAppKernel: () => ({
    anchors: {
      queryAnchorEdgesByTarget: vi.fn(async () => []),
      subscribeAnchorEdgesChanged: vi.fn(() => () => {}),
      registerAnchorRevealHandler: mockState.registerReveal,
      reveal: vi.fn(),
    },
  }),
}));

vi.mock('@/dstu', () => ({
  dstu: {
    get: vi.fn(async () => ({ ok: false })),
    setMetadata: vi.fn(),
    update: vi.fn(async () => ({ ok: true })),
  },
}));

vi.mock('@/components/custom-scroll-area', () => ({
  CustomScrollArea: React.forwardRef<
    HTMLDivElement,
    {
      children?: React.ReactNode;
      className?: string;
      viewportClassName?: string;
      viewportRef?: React.Ref<HTMLDivElement>;
    }
  >(({ children, className, viewportClassName, viewportRef }, _ref) => (
    <div className={className}>
      <div
        ref={viewportRef}
        className={viewportClassName}
        data-testid="pdf-scroll-viewport"
        style={{ height: 800, overflow: 'auto' }}
      >
        {children}
      </div>
    </div>
  )),
}));

vi.mock('@tanstack/react-virtual', () => ({
  // The real virtualizer survives rerenders. Replacing it while a reveal is
  // pending would run the viewer's cleanup and silently cancel its jump lock.
  useVirtualizer: ({ count }: { count: number }) => React.useMemo(() => {
    const visibleCount = Math.min(count, Math.max(1, mockState.virtualItemCount));
    const items = Array.from({ length: visibleCount }, (_, index) => ({
      key: index,
      index,
      start: index * 1000,
      size: 1000,
      end: (index + 1) * 1000,
    }));
    return {
      getVirtualItems: () => items,
      getTotalSize: () => count * 1000,
      scrollToIndex: mockState.scrollToIndex,
      scrollToOffset: vi.fn(),
      measure: mockState.measure,
      measureElement: () => {},
      measurementsCache: items,
      getVirtualItemForOffset: () => items[0],
    };
  }, [count]),
}));

vi.mock('react-pdf', () => {
  const Document: React.FC<{
    file: unknown;
    options?: Record<string, unknown>;
    onLoadSuccess?: (doc: unknown) => void;
    onLoadError?: (error: Error) => void;
    children?: React.ReactNode;
  }> = ({ file, onLoadSuccess, onLoadError, children }) => {
    const onLoadSuccessRef = React.useRef(onLoadSuccess);
    const onLoadErrorRef = React.useRef(onLoadError);
    onLoadSuccessRef.current = onLoadSuccess;
    onLoadErrorRef.current = onLoadError;

    React.useEffect(() => {
      if (!file) return;
      const cfg = mockState.documentBehavior;
      if (cfg.mode === 'error') {
        onLoadErrorRef.current?.(new Error('Invalid PDF structure'));
        return;
      }
      const fakeDoc = {
        numPages: cfg.numPages,
        destroy: vi.fn(),
        getOutline: mockState.getOutline,
        getDestination: mockState.getDestination,
        getPageIndex: vi.fn(async (ref: { num: number }) => ref.num - 1),
        getData: vi.fn(async () => new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])),
        getPage: vi.fn(async (pageNum: number) => ({
          pageNumber: pageNum,
          rotate: cfg.intrinsicRotate,
          getViewport: ({ scale }: { scale: number }) => ({
            width: 600 * scale,
            height: 800 * scale,
          }),
          getTextContent: vi.fn(async () => {
            if (cfg.mode === 'scanned') {
              return { items: [] };
            }
            const text = cfg.pageTexts.get(pageNum) ?? `Body content on page ${pageNum}`;
            return { items: [{ str: text, hasEOL: false }] };
          }),
        })),
      };
      const succeed = onLoadSuccessRef.current;
      const fail = onLoadErrorRef.current;
      mockState.loads.push({
        succeed: () => succeed?.(fakeDoc),
        fail: () => fail?.(new Error('Invalid PDF structure')),
      });
      onLoadSuccessRef.current?.(fakeDoc);
    }, [file]);

    return <div data-testid="mock-pdf-document">{children}</div>;
  };

  const Page: React.FC<{
    pageNumber: number;
    rotate?: number;
    inputRef?: React.Ref<HTMLDivElement>;
    onGetTextSuccess?: (content: { lang: string | null }) => void;
    customTextRenderer?: (props: { pageNumber: number; itemIndex: number; str: string }) => string;
  }> = ({ pageNumber, rotate, customTextRenderer, inputRef, onGetTextSuccess }) => {
    React.useEffect(() => { onGetTextSuccess?.({ lang: 'en' }); }, [onGetTextSuccess]);
    mockState.pageRenderLog.push({ pageNumber, rotate, customTextRenderer });
    const text = mockState.documentBehavior.pageTexts.get(pageNumber) ?? `Body content on page ${pageNumber}`;
    const renderedHtml = customTextRenderer
      ? customTextRenderer({ pageNumber, itemIndex: 0, str: text })
      : text;
    return (
      <div ref={inputRef} className="react-pdf__Page" data-mock-page={pageNumber} data-mock-rotate={String(rotate)}>
        <div
          className="react-pdf__Page__textContent"
          dangerouslySetInnerHTML={{ __html: renderedHtml }}
        />
      </div>
    );
  };

  return {
    Document,
    Page,
    Thumbnail: ({ pageNumber, onItemClick, children }: {
      pageNumber: number;
      onItemClick?: () => void;
      children?: (props: { page: typeof mockState.thumbnailPage }) => React.ReactNode;
    }) => (
      <a href="#" data-testid={`mock-thumbnail-${pageNumber}`} onClick={event => {
        event.preventDefault();
        // A standalone react-pdf thumbnail has no Document link service.
        if (!onItemClick) throw new Error('Thumbnail requires onItemClick');
        onItemClick();
      }}>{pageNumber}{children?.({ page: mockState.thumbnailPage })}</a>
    ),
    pdfjs: { GlobalWorkerOptions: { workerSrc: '' } },
    PasswordResponses: { INCORRECT_PASSWORD: 2 },
  };
});

import {
  EnhancedPdfViewer,
  PDF_RESIZE_DEBOUNCE_MS,
  type Highlight,
  createProgrammaticJumpLock,
  getPageSearchTextRenderer,
  shouldSuppressScrollPageSync,
} from '../components/EnhancedPdfViewer';

function highlightFirstLine(container: HTMLElement, key: '1' | 'n' = '1') {
  const page = container.querySelector<HTMLElement>('.ds-pdf__page-wrapper')!;
  const text = page.querySelector('.react-pdf__Page__textContent')!.firstChild!;
  page.getBoundingClientRect = () => new DOMRect(0, 0, 600, 800);
  const range = document.createRange();
  range.selectNodeContents(text);
  const mark = new DOMRect(60, 160, 120, 40);
  range.getBoundingClientRect = () => mark;
  range.getClientRects = () => [mark] as unknown as DOMRectList;
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  fireEvent.mouseUp(page);
  fireEvent.keyDown(page, { key });
  expect(page.querySelector('.ds-pdf__highlight-rect')).not.toBeNull();
}

function removeFirstHighlight(container: HTMLElement) {
  fireEvent.click(container.querySelector('.ds-pdf__highlight-rect')!);
  fireEvent.click(within(container).getByTitle(enPdfLocale.toolbar.delete_highlight));
  expect(container.querySelector('.ds-pdf__highlight-rect')).toBeNull();
}

const CJK_RE = /[\u4E00-\u9FFF]/;

describe('PDF Viewer OOD Regressions (G13 + G14)', () => {
  beforeEach(() => {
    mockState.locale = 'en-US';
    usePdfProcessingStore.getState().clear();
    vi.mocked(getPdfProcessingStatus).mockReset().mockRejectedValue(new Error('status unavailable'));
    vi.mocked(cancelPdfProcessing).mockReset();
    vi.mocked(retryPdfProcessing).mockReset();
    vi.mocked(startPdfProcessing).mockReset();
    mockState.saveBinaryFile.mockClear();
    mockState.showGlobalNotification.mockClear();
    mockState.scrollToIndex.mockClear();
    mockState.measure.mockClear();
    mockState.pageRenderLog.length = 0;
    mockState.loads.length = 0;
    mockState.getDestination.mockReset();
    mockState.virtualItemCount = 1;
    mockState.documentBehavior = {
      mode: 'text',
      numPages: 12,
      pageTexts: new Map(),
      intrinsicRotate: 0,
    };
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('matches the selectable text to PDF.js measurement language without relabeling surrounding UI', async () => {
    const { container } = render(<div lang="zh-CN"><EnhancedPdfViewer url="english.pdf" enableTextSelection /></div>);
    await waitFor(() => expect(container.querySelector('.react-pdf__Page__textContent')).toHaveAttribute('lang', 'en'));
    expect(container.firstElementChild).toHaveAttribute('lang', 'zh-CN');
  });

  describe('Pure helpers: jump lock, stable search renderer, match stepping, and i18n parity', () => {
    it('suppresses scroll-back page overwrites while programmatic jump lock is active', () => {
      const lock = createProgrammaticJumpLock(1, 65, 64, 1000, 900);
      expect(shouldSuppressScrollPageSync(lock, 1000)).toBe(true);
      expect(shouldSuppressScrollPageSync(lock, 1899)).toBe(true);
      expect(shouldSuppressScrollPageSync(lock, 1900)).toBe(false);
      expect(shouldSuppressScrollPageSync(null, 1000)).toBe(false);
    });

    it('keeps search customTextRenderer identity stable and toggles .ds-search-mark--current imperatively', () => {
      const { itemRanges } = collectPageSearchMatches(
        [{ str: 'theorem one and theorem two' }],
        'theorem',
      );
      const r1 = getPageSearchTextRenderer(itemRanges);
      const r2 = getPageSearchTextRenderer(itemRanges);
      expect(r1).toBe(r2);

      const html = renderSearchHighlightedText(
        'theorem one and theorem two',
        3,
        itemRanges.get(0),
        (s) => s,
      );
      const host = document.createElement('div');
      host.innerHTML = html;

      // Neither mark bakes --current into HTML
      expect(host.querySelectorAll('mark.ds-search-mark')).toHaveLength(2);
      expect(host.querySelectorAll('mark.ds-search-mark--current')).toHaveLength(0);

      // Step 1/2 -> 2/2 -> 1/2 strictly by 1 without rebuilding HTML
      const first = applyActiveSearchMarkInViewport(host, { pageIndex: 3, matchIndex: 0 });
      expect(first?.getAttribute('data-match-ordinal')).toBe('0');
      expect(host.querySelectorAll('mark.ds-search-mark--current')).toHaveLength(1);

      const idx2 = stepSearchMatchIndex(0, 8, 1);
      expect(idx2).toBe(1);
      const idx3 = stepSearchMatchIndex(idx2, 8, 1);
      expect(idx3).toBe(2);
      expect(stepSearchMatchIndex(0, 8, -1)).toBe(7);
      expect(stepSearchMatchIndex(7, 8, 1)).toBe(0);

      const second = applyActiveSearchMarkInViewport(host, { pageIndex: 3, matchIndex: 1 });
      expect(second?.getAttribute('data-match-ordinal')).toBe('1');
      expect(host.querySelectorAll('mark.ds-search-mark--current')).toHaveLength(1);
      expect(first?.classList.contains('ds-search-mark--current')).toBe(false);
    });

    it('defines all scanned-banner, highlight-mode, and export keys in both en-US and zh-CN with zero CJK leakage in en-US', () => {
      const requiredToolbarKeys = [
        'scanned_no_text_banner',
        'ocr_processing_banner',
        'ocr_failed_banner',
        'scanned_search_hint',
        'ocr_requires_library',
        'dismiss_banner',
        'highlight_mode_active',
        'highlight_mode_touch',
        'highlight_mode_exit',
      ] as const;

      for (const key of requiredToolbarKeys) {
        const enVal = enPdfLocale.toolbar[key];
        const zhVal = zhPdfLocale.toolbar[key];
        expect(enVal, `en-US toolbar.${key}`).toBeTruthy();
        expect(zhVal, `zh-CN toolbar.${key}`).toBeTruthy();
        expect(CJK_RE.test(enVal), `en-US toolbar.${key} leaked CJK`).toBe(false);
      }

      const requiredAnnotationKeys = [
        'export_pdf',
        'export_pdf_copy',
        'export_pdf_copy_hint',
        'export_pdf_copy_success',
        'export_pdf_encrypted_unsupported',
      ] as const;

      for (const key of requiredAnnotationKeys) {
        const enVal = enPdfLocale.annotations[key];
        const zhVal = zhPdfLocale.annotations[key];
        expect(enVal, `en-US annotations.${key}`).toBeTruthy();
        expect(zhVal, `zh-CN annotations.${key}`).toBeTruthy();
        expect(CJK_RE.test(enVal), `en-US annotations.${key} leaked CJK`).toBe(false);
      }

      expect(enPdfLocale.page_rendering_slow).toBeTruthy();
      expect(CJK_RE.test(enPdfLocale.page_rendering_slow)).toBe(false);
      expect(zhPdfLocale.page_rendering_slow).toBeTruthy();
    });
  });

  describe('annotation persistence during reading', () => {
    const path = '/tb_edit';
    const view = <EnhancedPdfViewer resourcePath={path} url="edit.pdf" enableTextSelection />;
    let saved: Highlight[];
    let version: number;
    const read = (): Awaited<ReturnType<typeof dstu.get>> => ({
      ok: true,
      value: {
        id: 'tb_edit', sourceId: 'tb_edit', path, name: 'edit.pdf', type: 'textbook',
        createdAt: 1, updatedAt: version, metadata: { highlights: saved, annotationRevision: String(version) },
      },
    });
    const write = async (_path: string, metadata: Record<string, unknown>, revision?: string) => {
      expect(revision).toBe(String(version));
      saved = metadata.highlights as Highlight[];
      version++;
      return { ok: true, value: undefined } as const;
    };
    beforeEach(() => {
      vi.useFakeTimers();
      saved = [];
      version = 1;
      vi.mocked(dstu.get).mockImplementation(async () => read());
      vi.mocked(dstu.setMetadata).mockReset().mockImplementation(write);
    });
    afterEach(() => {
      vi.mocked(dstu.get).mockReset().mockResolvedValue({ ok: false } as never);
    });

    it('does not reinsert A as a new local edit when returning before B loads', async () => {
      saved = [{ id: 'older', text: 'Once', pageIndex: 1, createdAt: 1, color: '#fef08a',
        coordVersion: 2, rects: [{ x: 0.1, y: 0.2, width: 0.2, height: 0.05 }] }];
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      vi.mocked(dstu.get).mockImplementation(async resource => {
        if (resource === '/tb_later') await pending;
        return read();
      });
      const { container, rerender } = render(view);
      await act(async () => {});
      expect(within(container).getAllByTitle('Once')).toHaveLength(1);
      rerender(<EnhancedPdfViewer resourcePath="/tb_later" url="later.pdf" enableTextSelection />);
      expect(within(container).queryByTitle('Once')).toBeNull();
      rerender(view);
      await act(async () => { finish(); await vi.advanceTimersByTimeAsync(2100); });
      expect(within(container).getAllByTitle('Once')).toHaveLength(1);
      expect(dstu.setMetadata).not.toHaveBeenCalled();
      expect(saved).toHaveLength(1);
    });

    it('places tool highlights on the correct repeated passage and keeps their raw indexes after editing', async () => {
      mockState.virtualItemCount = 2;
      mockState.documentBehavior.pageTexts = new Map([[1, 'Same line'], [2, 'Same line']]);
      saved = [0, 1].map(pageIndex => ({
        id: 'hl-agent-' + pageIndex, pageIndex, text: 'Same line', color: '#fef08a', createdAt: 2,
        coordVersion: 2, rects: [{ x: 0.1, y: 0.2, width: 0.2, height: 0.05 }],
      }));
      const { container, unmount } = render(view);
      await act(async () => {});
      const pages = container.querySelectorAll<HTMLElement>('.ds-pdf__page-wrapper');
      expect(pages[0].querySelector('[data-highlight-id]')).toHaveAttribute('data-highlight-id', 'hl-agent-0');
      expect(pages[1].querySelector('[data-highlight-id]')).toHaveAttribute('data-highlight-id', 'hl-agent-1');
      fireEvent.click(within(pages[1]).getByTitle('Same line'));
      fireEvent.click(within(container).getByLabelText(enPdfLocale.annotations.add_note));
      const editor = within(container).getByRole('textbox', { name: enPdfLocale.annotations.edit_note });
      fireEvent.change(editor, { target: { value: '第二页' } });
      fireEvent.keyDown(editor, { key: 'Enter', metaKey: true });
      unmount();
      await act(async () => {});
      expect(saved.map(h => [h.pageIndex, h.comment])).toEqual([[0, undefined], [1, '第二页']]);
      const reopened = render(view);
      await act(async () => {});
      expect(reopened.container.querySelector('[data-page-number="2"] [data-highlight-id="hl-agent-1"] .ds-pdf__highlight-rect'))
        .toHaveAttribute('title', 'Same line\n— 第二页');
    });

    const canLeave = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

    const noted = (id: string): Highlight => ({
      id, pageIndex: 1, text: id, comment: 'Original', color: 'yellow',
      createdAt: 1, rects: [{ x: 10, y: 10, width: 80, height: 15 }],
    });
    const submitNote = (container: HTMLElement, text: string, id?: string) => {
      if (id) {
        fireEvent.click(container.querySelector(`[data-highlight-id="${id}"] .ds-pdf__highlight-rect`)!);
        fireEvent.click(within(container).getByLabelText(enPdfLocale.annotations.edit_note));
      }
      const editor = within(container).getByRole('textbox', { name: enPdfLocale.annotations.edit_note });
      fireEvent.change(editor, { target: { value: text } });
      fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true });
    };

    it('persists a submitted comment without waiting for the highlight timer or unmount', async () => {
      const { container } = render(view);
      await act(async () => {});
      highlightFirstLine(container, 'n');
      const editor = within(container).getByRole('textbox', { name: enPdfLocale.annotations.edit_note });
      fireEvent.change(editor, { target: { value: 'Compare the final result' } });
      expect(dstu.setMetadata).not.toHaveBeenCalled();
      fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true });
      await act(async () => {});
      expect(saved).toMatchObject([{ pageIndex: 1, comment: 'Compare the final result' }]);
      expect(canLeave()).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
      expect(dstu.setMetadata).toHaveBeenCalledOnce();
    });

    it('protects a submitted comment behind an earlier write, then uses the new revision', async () => {
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      vi.mocked(dstu.setMetadata).mockImplementationOnce(async (...args) => {
        await pending;
        return write(...args);
      });
      const { container } = render(view);
      await act(async () => {});
      highlightFirstLine(container, 'n');
      await act(async () => { await vi.advanceTimersByTimeAsync(2001); });
      expect(dstu.setMetadata).toHaveBeenCalledOnce();
      const editor = within(container).getByRole('textbox', { name: enPdfLocale.annotations.edit_note });
      fireEvent.change(editor, { target: { value: 'Recheck the scale' } });
      fireEvent.click(within(container).getByRole('button', { name: enPdfLocale.annotations.save_note }));
      await act(async () => {});
      expect(dstu.setMetadata).toHaveBeenCalledOnce();
      expect(canLeave()).toBe(false);
      await act(async () => { finish(); });
      expect(saved).toMatchObject([{ comment: 'Recheck the scale' }]);
      expect(vi.mocked(dstu.setMetadata).mock.calls.map(call => call[2])).toEqual(['1', '2']);
      expect(canLeave()).toBe(true);
    });

    it('guards an explicitly cleared comment until a failed save is retried', async () => {
      saved = [noted('clear')];
      vi.mocked(dstu.setMetadata).mockRejectedValueOnce(new Error('offline'));
      const { container } = render(view);
      await act(async () => {});
      submitNote(container, '', 'clear');
      await act(async () => {});
      expect(saved[0].comment).toBe('Original');
      expect(canLeave()).toBe(false);
      const alert = within(container).getByRole('alert');
      await act(async () => { fireEvent.click(within(alert).getByRole('button')); });
      expect(saved[0].comment).toBeUndefined();
      expect(canLeave()).toBe(true);
      expect(dstu.setMetadata).toHaveBeenCalledTimes(2);
    });

    it.each([false, true])('releases a clear when its mark disappears (after conflict %s)', async later => {
      saved = [noted('mark')];
      const { container } = render(view);
      await act(async () => {});
      submitNote(container, '', 'mark');
      saved = later ? [{ ...saved[0], comment: 'Remote' }] : [];
      version++;
      await act(async () => {});
      if (later) {
        expect(canLeave()).toBe(false);
        saved = [];
        version++;
        await act(async () => {
          mockState.eventHandlers.get('pdf-annotations:changed')!({ payload: { resource_path: path } });
        });
      }
      expect(container.querySelector('.ds-pdf__highlight-rect')).toBeNull();
      expect(canLeave()).toBe(true);
      expect(dstu.setMetadata).not.toHaveBeenCalled();
    });

    it('keeps a submitted note after remote removal until explicitly discarded', async () => {
      saved = [noted('mark')];
      const { container } = render(view);
      await act(async () => {});
      submitNote(container, 'Unmerged note', 'mark');
      saved = [];
      version++;
      await act(async () => {});
      expect(canLeave()).toBe(false);
      fireEvent.click(within(container).getByLabelText(enPdfLocale.toolbar.document_panel));
      await act(async () => {
        fireEvent.click(within(container).getByRole('tab', { name: enPdfLocale.toolbar.highlights }));
        await import('../components/PdfAnnotationsPanel');
      });
      expect(within(container).getByDisplayValue('Unmerged note')).toHaveAttribute('readonly');
      fireEvent.click(within(container).getByRole('button', { name: 'common:actions.discard' }));
      expect(within(container).queryByDisplayValue('Unmerged note')).toBeNull();
      expect(canLeave()).toBe(true);
      expect(dstu.setMetadata).not.toHaveBeenCalled();
    });

    it.each([false, true])('flushes removal of a submitted note (write in flight %s)', async blocked => {
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      if (blocked) vi.mocked(dstu.setMetadata).mockImplementationOnce(async (...args) => {
        await pending;
        return write(...args);
      });
      const { container } = render(view);
      await act(async () => {});
      highlightFirstLine(container, 'n');
      submitNote(container, 'New note');
      await act(async () => {});
      fireEvent.click(within(container).getByTitle(enPdfLocale.toolbar.delete_highlight));
      expect(container.querySelector('.ds-pdf__highlight-rect')).toBeNull();
      expect(canLeave()).toBe(false);
      await act(async () => { finish(); });
      expect(saved).toEqual([]);
      expect(vi.mocked(dstu.setMetadata).mock.calls.map(call => call[2])).toEqual(['1', '2']);
      expect(canLeave()).toBe(true);
    });

    it('protects a failed removal until retry succeeds', async () => {
      saved = [noted('mark')];
      vi.mocked(dstu.setMetadata).mockRejectedValueOnce(new Error('offline'));
      const { container } = render(view);
      await act(async () => {});
      removeFirstHighlight(container);
      await act(async () => {});
      expect(saved).toHaveLength(1);
      expect(canLeave()).toBe(false);
      const alert = within(container).getByRole('alert');
      await act(async () => { fireEvent.click(within(alert).getByRole('button')); });
      expect(saved).toEqual([]);
      expect(canLeave()).toBe(true);
    });

    it('lets a same-turn removal cancel the write without accelerating later highlights', async () => {
      const { container } = render(view);
      await act(async () => {});
      highlightFirstLine(container, 'n');
      submitNote(container, 'Reverted');
      fireEvent.click(within(container).getByTitle(enPdfLocale.toolbar.delete_highlight));
      await act(async () => {});
      expect(canLeave()).toBe(true);
      highlightFirstLine(container);
      await act(async () => {});
      expect(dstu.setMetadata).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(2001); });
      expect(dstu.setMetadata).toHaveBeenCalledOnce();
    });

    it.each(['independent', 'conflict', 'revised'])('reconciles queued notes with the actual merge (%s)', async kind => {
      saved = [noted('claim'), noted('scale')];
      const { container } = render(view);
      await act(async () => {});
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      vi.mocked(dstu.get).mockImplementationOnce(async () => { await pending; return read(); });
      submitNote(container, 'First edit', 'claim');
      await act(async () => {});
      if (kind === 'revised') fireEvent.click(within(container).getByText('First edit'));
      submitNote(container, 'Second edit', kind === 'revised' ? undefined : 'scale');
      await act(async () => {});
      if (kind !== 'independent') {
        saved = [{ ...saved[0], comment: 'Remote' }, saved[1]];
        version++;
      }
      await act(async () => { finish(); });
      if (kind === 'independent') {
        expect(saved.map(row => row.comment)).toEqual(['First edit', 'Second edit']);
        expect(canLeave()).toBe(true);
        return;
      }
      expect(saved.map(row => row.comment)).toEqual(['Remote', kind === 'revised' ? 'Original' : 'Second edit']);
      expect(canLeave()).toBe(false);
      if (kind === 'conflict') fireEvent.click(container.querySelector('[data-highlight-id="claim"] .ds-pdf__highlight-rect')!);
      fireEvent.click(within(container).getByText('Remote'));
      const draft = within(container).getByDisplayValue(kind === 'revised' ? 'Second edit' : 'First edit');
      fireEvent.keyDown(draft, { key: 'Escape' });
      expect(canLeave()).toBe(true);
    });

    it('does not flush a reverted highlight on close during the debounce', async () => {
      const { container, unmount } = render(view);
      await act(async () => {});
      highlightFirstLine(container);
      removeFirstHighlight(container);
      unmount();
      await act(async () => {});
      expect(dstu.setMetadata).not.toHaveBeenCalled();
      expect(saved).toEqual([]);
    });

    it('writes the deletion after an earlier write finishes, even if the reader already closed', async () => {
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      vi.mocked(dstu.setMetadata).mockImplementationOnce(async (...args) => {
        await pending;
        return write(...args);
      });
      const { container, unmount } = render(view);
      await act(async () => {});
      highlightFirstLine(container);
      await act(async () => { await vi.advanceTimersByTimeAsync(2001); });
      expect(dstu.setMetadata).toHaveBeenCalledOnce();
      removeFirstHighlight(container);
      unmount();
      await act(async () => { finish(); });
      expect(saved).toEqual([]);
      expect(dstu.setMetadata).toHaveBeenCalledTimes(2);
    });

    it('merges independent additions from two readers without overwriting either on reopen', async () => {
      const a = render(view);
      const b = render(view);
      await act(async () => {});
      highlightFirstLine(a.container);
      highlightFirstLine(b.container);
      await act(async () => { await vi.advanceTimersByTimeAsync(2001); });
      expect(saved).toHaveLength(2);
      expect(new Set(saved.map(h => h.id)).size).toBe(2);
      expect(dstu.setMetadata).toHaveBeenCalledTimes(2);
      a.unmount();
      b.unmount();
      const reopened = render(view);
      await act(async () => {});
      expect(reopened.container.querySelectorAll('.ds-pdf__highlight-rect')).toHaveLength(2);
    });

    it('keeps a failed write visible and retries the same selection without a duplicate', async () => {
      vi.mocked(dstu.setMetadata).mockRejectedValueOnce(new Error('offline'));
      const { container } = render(view);
      await act(async () => {});
      highlightFirstLine(container);
      await act(async () => { await vi.advanceTimersByTimeAsync(2001); });
      expect(saved).toEqual([]);
      const notice = within(container).getByRole('alert');
      expect(notice).toHaveTextContent(enPdfLocale.annotations.unsaved);
      expect(container.querySelector('.ds-pdf__highlight-rect')).not.toBeNull();
      await act(async () => { fireEvent.click(within(notice).getByRole('button')); });
      expect(saved).toHaveLength(1);
      expect(dstu.setMetadata).toHaveBeenCalledTimes(2);
      expect(within(container).queryByRole('alert')).toBeNull();
    });

    it('offers an inline retry when metadata is unavailable and restores existing notes', async () => {
      vi.mocked(dstu.get).mockResolvedValue({ ok: false } as never);
      const { container } = render(view);
      await act(async () => {});
      const alert = within(container).getByRole('alert');
      expect(alert).toHaveTextContent(enPdfLocale.annotations.load_failed);
      saved = [{ id: 'old', pageIndex: 1, text: 'Recovered', color: 'yellow', createdAt: 1,
        rects: [{ x: 1, y: 1, width: 10, height: 5 }] }];
      vi.mocked(dstu.get).mockImplementation(async () => read());
      await act(async () => { fireEvent.click(within(alert).getByRole('button')); });
      expect(within(container).queryByRole('alert')).toBeNull();
      expect(within(container).getByTitle('Recovered')).toBeInTheDocument();
      expect(dstu.setMetadata).not.toHaveBeenCalled();
    });

    it('keeps the remote note and makes a conflicting local note available for editing', async () => {
      saved = [{ id: 'same', pageIndex: 1, text: 'Original', color: 'yellow', createdAt: 1,
        rects: [{ x: 10, y: 10, width: 80, height: 15 }] }];
      const { container } = render(view);
      await act(async () => {});
      fireEvent.click(within(container).getByTitle('Original'));
      fireEvent.click(within(container).getByLabelText(enPdfLocale.annotations.add_note));
      const editor = within(container).getByRole('textbox', { name: enPdfLocale.annotations.edit_note });
      fireEvent.change(editor, { target: { value: 'Local note' } });
      fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true });
      saved = [{ ...saved[0], comment: 'Remote note' }];
      version++;
      await act(async () => { await vi.advanceTimersByTimeAsync(2001); });
      expect(dstu.setMetadata).not.toHaveBeenCalled();
      expect(saved[0].comment).toBe('Remote note');
      fireEvent.click(within(container).getByText('Remote note'));
      expect(within(container).getByDisplayValue('Local note')).toBeInTheDocument();
    });

    it.each([false, true])('keeps unrelated edits when the tool rewrites the same rows (conflict %s)', async conflict => {
      const rect = { x: 0.1, y: 0.1, width: 0.4, height: 0.02 };
      const original = { pageIndex: 1, text: 'Selection', rects: [rect], id: 'edit', color: '#fef08a',
        createdAt: 5, coordVersion: 2, comment: 'Original' };
      saved = [original];
      const { container } = render(view);
      await act(async () => {});
      fireEvent.click(container.querySelector('[data-highlight-id="edit"] .ds-pdf__highlight-rect')!);
      fireEvent.click(within(container).getByLabelText(enPdfLocale.annotations.edit_note));
      const editor = within(container).getByRole('textbox', { name: enPdfLocale.annotations.edit_note });
      fireEvent.change(editor, { target: { value: 'Local note' } });
      fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true });
      highlightFirstLine(container);
      // The tool serializes id before pageIndex, and a different reader may
      // also write rectangle fields in a different order.
      const { id, ...rest } = original;
      saved = [
        { id, ...rest, rects: [{ width: 0.4, height: 0.02, x: 0.1, y: 0.1 }],
          comment: conflict ? 'Other reader' : 'Original' },
        { ...original, id: 'hl-agent-new', pageIndex: 0, text: 'Tool addition' },
      ];
      version++;
      await act(async () => { await vi.advanceTimersByTimeAsync(2001); });
      expect(saved.map(h => h.text)).toEqual(['Selection', 'Tool addition', 'Body content on page 1']);
      expect(saved[0].comment).toBe(conflict ? 'Other reader' : 'Local note');
      expect(dstu.setMetadata).toHaveBeenCalledOnce();
      if (conflict) {
        fireEvent.click(within(container).getByText('Other reader'));
        expect(within(container).getByDisplayValue('Local note')).toBeInTheDocument();
      }
    });

    it('keeps both the stored and the newly selected text when the initial read arrives late', async () => {
      saved = [{ id: 'existing', pageIndex: 2, text: 'Older note', color: 'yellow', rects: [], createdAt: 1 }];
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      vi.mocked(dstu.get).mockImplementation(async () => { await pending; return read(); });
      const { container } = render(view);
      highlightFirstLine(container);
      await act(async () => { finish(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(2001); });
      expect(saved.map(h => h.text)).toEqual(['Older note', 'Body content on page 1']);
      expect(dstu.setMetadata).toHaveBeenCalledOnce();
    });
  });

  describe('EnhancedPdfViewer interactive regressions', () => {
    it('leaves focus and find with notes when a visible background PDF finishes loading', async () => {
      render(
        <>
          <section data-wb-window><EnhancedPdfViewer url="left.pdf" /></section>
          <section data-wb-window data-focused="true">Notes</section>
        </>,
      );
      await screen.findByText('Body content on page 1');
      expect(document.body).toHaveFocus();
      expect(fireEvent.keyDown(document.body, { key: 'f', ctrlKey: true })).toBe(true);
      expect(screen.queryByRole('searchbox')).toBeNull();
    });

    it('checks the active workbench window again when the PDF still holds DOM focus', async () => {
      const view = (focused: boolean) => (
        <section data-wb-window data-focused={focused || undefined}>
          <EnhancedPdfViewer url="left.pdf" />
        </section>
      );
      const { container, rerender } = render(view(true));
      await screen.findByText('Body content on page 1');
      const viewer = container.querySelector<HTMLElement>('[data-pdf-preview]')!;
      expect(viewer).toHaveFocus();
      rerender(view(false));
      expect(fireEvent.keyDown(viewer, { key: 'f', metaKey: true })).toBe(true);
      expect(screen.queryByRole('searchbox')).toBeNull();
      rerender(view(true));
      expect(fireEvent.keyDown(viewer, { key: 'f', metaKey: true })).toBe(false);
      expect(screen.getByRole('searchbox')).toBeInTheDocument();
    });

    it.each([
      [360, 740, true], [430, 932, true], [844, 390, true], [420, 720, false],
    ] as const)('preserves a dismissed note and supports keyboard save at %i×%i (touch %s)', async (width, height, touch) => {
      vi.stubGlobal('innerWidth', touch ? width : 1280);
      vi.stubGlobal('innerHeight', height);
      vi.stubGlobal('matchMedia', (media: string) => ({
        media, matches: media === '(pointer: coarse)' ? touch : media === '(max-width: 767.98px)' && touch && width < 768,
        addEventListener: vi.fn(), removeEventListener: vi.fn(),
      }));
      const original = { id: 'note', pageIndex: 1, text: 'Claim', color: '#fef08a', createdAt: 1,
        coordVersion: 2, rects: [{ x: 0.1, y: 0.1, width: 0.5, height: 0.1 }] };
      const change = vi.fn();
      const { container } = render(<EnhancedPdfViewer url="notes.pdf" style={{ width, height }}
        initialHighlights={[original]} onHighlightsChange={change} />);
      await act(async () => {});
      const mark = container.querySelector('.ds-pdf__highlight-rect')!;
      const edit = () => {
        fireEvent.click(mark);
        const bar = container.querySelector(touch ? '.ds-pdf__highlight-bar--column' : '.ds-highlight-menu--action')!;
        fireEvent.click(within(bar as HTMLElement).getByRole('button', {
          name: touch ? enPdfLocale.annotations.edit_note : enPdfLocale.annotations.add_note,
        }));
        return within(container).getByRole('textbox', { name: enPdfLocale.annotations.edit_note });
      };
      const draft = '跨页批注 ' + 'unbroken'.repeat(50);
      fireEvent.change(edit(), { target: { value: draft } });
      fireEvent.click(mark);
      expect(within(container).queryByDisplayValue(draft)).toBeNull();
      const editor = edit();
      expect(editor).toHaveValue(draft);
      fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true, isComposing: true });
      expect(editor).toBeInTheDocument();
      fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true });
      expect(change).toHaveBeenLastCalledWith([expect.objectContaining({ comment: draft })]);
    });

    it('splits a cross-page selection into page-relative text and rectangles before saving', async () => {
      mockState.virtualItemCount = 2;
      mockState.documentBehavior.pageTexts = new Map([[1, '正文 · 第一页'], [2, 'Second page']]);
      const onHighlightsChange = vi.fn();
      const { container } = render(<EnhancedPdfViewer url="spread.pdf" enableTextSelection
        onHighlightsChange={onHighlightsChange} />);
      await act(async () => {});
      const pages = container.querySelectorAll<HTMLElement>('.ds-pdf__page-wrapper');
      const first = pages[0].querySelector('.react-pdf__Page__textContent')!.firstChild!;
      const last = pages[1].querySelector('.react-pdf__Page__textContent')!.firstChild!;
      pages[0].getBoundingClientRect = () => new DOMRect(20, 20, 400, 600);
      pages[1].getBoundingClientRect = () => new DOMRect(60, 640, 320, 400);
      const lines = [new DOMRect(60, 560, 80, 30), new DOMRect(140, 680, 80, 20)];
      const range = document.createRange();
      range.setStart(first, 5);
      range.setEnd(last, 6);
      range.getBoundingClientRect = () => new DOMRect(60, 560, 160, 140);
      range.getClientRects = () => lines as unknown as DOMRectList;
      const clone = range.cloneRange.bind(range);
      range.cloneRange = () => {
        const part = clone();
        part.getClientRects = () => [lines[part.intersectsNode(first) ? 0 : 1]] as unknown as DOMRectList;
        return part;
      };
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      fireEvent.mouseUp(pages[1]);
      fireEvent.keyDown(pages[1], { key: '1' });
      expect(onHighlightsChange).toHaveBeenLastCalledWith([
        expect.objectContaining({ text: '第一页', pageIndex: 1,
          rects: [{ x: 0.1, y: 0.9, width: 0.2, height: 0.05 }] }),
        expect.objectContaining({ text: 'Second', pageIndex: 2,
          rects: [{ x: 0.25, y: 0.1, width: 0.25, height: 0.05 }] }),
      ]);
      expect(pages[1].querySelector('.ds-pdf__highlight-rect')).not.toBeNull();
    });

    it('rotates saved v2 highlights with the page while preserving their stored coordinates', async () => {
      const rect = { x: 0.125, y: 0.25, width: 0.25, height: 0.125 };
      const highlight = { id: 'rotated', pageIndex: 1, text: 'Quarter', color: 'yellow',
        createdAt: 1, coordVersion: 2, rects: [rect] };
      const { container } = render(<EnhancedPdfViewer url="rotate.pdf" initialHighlights={[highlight]} />);
      await act(async () => {});
      fireEvent.click(screen.getByRole('button', { name: 'More' }));
      fireEvent.click(screen.getByText(enPdfLocale.toolbar.rotate_cw));
      const mark = container.querySelector<HTMLElement>('.ds-pdf__highlight-rect')!;
      expect([mark.style.left, mark.style.top, mark.style.width, mark.style.height])
        .toEqual(['62.5%', '12.5%', '12.5%', '25%']);
      expect(rect).toEqual({ x: 0.125, y: 0.25, width: 0.25, height: 0.125 });
    });

    it('ignores old PDF load events and commands after switching documents', async () => {
      const onDocumentLoad = vi.fn();
      const onPageChange = vi.fn();
      const register = vi.fn();
      const open = (id: string) => <EnhancedPdfViewer url={id} resourcePath={'/' + id}
        onDocumentLoad={onDocumentLoad} onPageChange={onPageChange} onRegisterCommands={register} />;
      const { container, rerender } = render(open('a'));
      await act(async () => {});
      const old = mockState.loads[0];
      const commands = register.mock.calls.at(-1)![0];
      mockState.documentBehavior.numPages = 124;
      rerender(open('b'));
      await act(async () => {});
      expect(onDocumentLoad).toHaveBeenLastCalledWith(124);
      onDocumentLoad.mockClear();
      onPageChange.mockClear();
      await act(async () => {
        old.succeed();
        old.fail();
        commands.jumpToPage(6);
      });
      expect(onDocumentLoad).not.toHaveBeenCalled();
      expect(onPageChange).not.toHaveBeenCalled();
      expect(container.querySelector('.ds-pdf__error')).toBeNull();
      expect(container.querySelector('input[inputmode="numeric"]')).toHaveValue('1');
    });

    it('restores a deep page after replacing a short document in the same reader', async () => {
      const { rerender, container } = render(<EnhancedPdfViewer url="short.pdf" initialPage={1} />);
      await waitFor(() => expect(mockState.scrollToIndex).toHaveBeenCalledWith(1, { align: 'start' }));
      mockState.scrollToIndex.mockClear();
      mockState.documentBehavior.numPages = 180;
      rerender(<EnhancedPdfViewer url="long.pdf" initialPage={152} />);
      await waitFor(() => expect(mockState.scrollToIndex).toHaveBeenCalledWith(152, { align: 'start' }));
      expect(container.querySelector('input[inputmode="numeric"]')).toHaveValue('153');
    });

    it('releases a thumbnail page when the reader closes its sidebar', async () => {
      mockState.thumbnailPage.cleanup.mockClear();
      render(<EnhancedPdfViewer url="reading.pdf" />);
      const panel = screen.getByRole('button', { name: enPdfLocale.toolbar.document_panel });
      fireEvent.click(panel);
      await screen.findByTestId('mock-thumbnail-1');
      expect(mockState.thumbnailPage.cleanup).not.toHaveBeenCalled();
      fireEvent.click(panel);
      await waitFor(() => expect(mockState.thumbnailPage.cleanup).toHaveBeenCalledTimes(1));
    });

    it('navigates once from a standalone thumbnail link and also accepts its page caption', async () => {
      mockState.virtualItemCount = 3;
      const onPageChange = vi.fn();
      render(<EnhancedPdfViewer url="reading.pdf" onPageChange={onPageChange} />);
      fireEvent.click(screen.getByRole('button', { name: enPdfLocale.toolbar.document_panel }));
      const link = await screen.findByTestId('mock-thumbnail-3');
      onPageChange.mockClear();
      fireEvent.click(link);
      expect(onPageChange).toHaveBeenCalledExactlyOnceWith(2);
      const panel = screen.getByRole('button', { name: enPdfLocale.toolbar.document_panel });
      if (panel.getAttribute('aria-expanded') !== 'true') fireEvent.click(panel);
      const other = await screen.findByTestId('mock-thumbnail-2');
      fireEvent.click(other.parentElement!.querySelector('.ds-thumbnail-number')!);
      expect(onPageChange).toHaveBeenCalledTimes(2);
      expect(onPageChange).toHaveBeenLastCalledWith(1);
    });

    it('never resolves the old outline against the replacement PDF', async () => {
      vi.useFakeTimers();
      const onPageChange = vi.fn();
      let release!: (dest: unknown[]) => void;
      mockState.getOutline.mockResolvedValueOnce([{ title: 'Late chapter', dest: 'chapter' }]);
      mockState.getDestination.mockReturnValue(new Promise(resolve => { release = resolve; }));
      const { rerender } = render(<EnhancedPdfViewer url="one.pdf" onPageChange={onPageChange} />);
      await act(async () => {});
      fireEvent.click(screen.getByRole('button', { name: enPdfLocale.toolbar.document_panel }));
      fireEvent.click(screen.getByText('Late chapter'));
      expect(mockState.getDestination).toHaveBeenCalledWith('chapter');
      rerender(<EnhancedPdfViewer url="two.pdf" onPageChange={onPageChange} />);
      await act(async () => { release([{ num: 7 }]); });
      expect(onPageChange).not.toHaveBeenCalled();
    });

    it('commits a bookmark rename before a same-turn close can dispose the book', async () => {
      const mark = { id: 'chapter', page: 1, title: 'Chapter 1', createdAt: 1 };
      const onBookmarksChange = vi.fn();
      const { unmount } = render(<EnhancedPdfViewer url="/chapters.pdf" resourcePath="/tb_chapters"
        bookmarks={[mark]} onBookmarksChange={onBookmarksChange} />);
      fireEvent.click(await screen.findByRole('button', { name: 'More' }));
      fireEvent.click(screen.getByRole('button', { name: 'Edit Bookmark' }));
      const input = await screen.findByDisplayValue(mark.title);
      fireEvent.change(input, { target: { value: '  Summary  ' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      unmount();
      expect(onBookmarksChange).toHaveBeenCalledExactlyOnceWith([{ ...mark, title: 'Summary' }]);
    });

    it('honors an explicit first page over an older local reading position, retaining the fallback if omitted', async () => {
      const resourcePath = '/tb_position';
      const open = (initialPage?: number) => render(
        <EnhancedPdfViewer url="/position.pdf" resourcePath={resourcePath} initialPage={initialPage} />,
      );
      savePdfViewState(resourcePath, { page: 8 });
      try {
        const fallback = open();
        await waitFor(() => expect(mockState.scrollToIndex).toHaveBeenCalledWith(7, { align: 'start' }));
        fallback.unmount();
        mockState.scrollToIndex.mockClear();
        const first = open(0);
        await waitFor(() => expect(first.container.querySelector('input[inputmode="numeric"]')).toHaveValue('1'));
        expect(mockState.scrollToIndex).not.toHaveBeenCalled();
      } finally {
        localStorage.removeItem(pdfViewStateKey(resourcePath));
      }
    });

    it.each([false, true])('restores the same passage across a space remount (hidden before unmount: %s)', async (hideFirst) => {
      const resourcePath = '/tb_comparison';
      mockState.virtualItemCount = 2;
      const pane = (visible: boolean) => (
        <PdfWindowActiveContext.Provider value={visible}>
          <EnhancedPdfViewer url="/compare.pdf" resourcePath={resourcePath} initialPage={1} />
        </PdfWindowActiveContext.Provider>
      );
      try {
        const previous = render(pane(true));
        await waitFor(() => expect(mockState.scrollToIndex).toHaveBeenCalledWith(1, { align: 'start' }));
        const viewport = screen.getByTestId('pdf-scroll-viewport');
        const page = previous.container.querySelector<HTMLElement>('[data-page-number="2"]')!;
        viewport.getBoundingClientRect = () => new DOMRect(0, 0, 400, 600);
        page.getBoundingClientRect = () => new DOMRect(-100, -450, 800, 1000);
        if (hideFirst) previous.rerender(pane(false));
        previous.unmount();
        expect(loadPdfViewState(resourcePath)).toMatchObject({ page: 2, center: { x: 0.375, y: 0.75 } });

        const current = render(pane(true));
        const next = screen.getByTestId('pdf-scroll-viewport');
        const sheet = current.container.querySelector<HTMLElement>('[data-page-number="2"]')!;
        next.getBoundingClientRect = () => new DOMRect(0, 0, 300, 500);
        let left = 0;
        let top = 0;
        sheet.getBoundingClientRect = () => new DOMRect(left, top, 600, 800);
        next.scrollBy = (({ left: dx, top: dy }: ScrollToOptions) => {
          left -= dx ?? 0;
          top -= dy ?? 0;
        }) as typeof next.scrollBy;
        await waitFor(() => expect(top).toBeCloseTo(-350));
        expect(left).toBeCloseTo(-75);
        current.unmount();
      } finally {
        localStorage.removeItem(pdfViewStateKey(resourcePath));
      }
    });

    it.each([false, true])('keeps a reverted highlight after close, including when a write has started (%s)', async (inFlight) => {
      const original = {
        id: 'change-me', pageIndex: 1, text: 'Claim', color: '#fef08a', coordVersion: 2,
        createdAt: 1, rects: [{ x: .15, y: .25, width: .4, height: .1 }],
      };
      let highlights = [original];
      let revision = 1;
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      const read = vi.mocked(dstu.get);
      const write = vi.mocked(dstu.setMetadata);
      read.mockImplementation(async () => ({
        ok: true, value: { metadata: { highlights, annotationRevision: String(revision) } },
      } as never));
      write.mockReset().mockImplementation(async (_path, data) => {
        if (inFlight) await pending;
        highlights = data.highlights as typeof highlights;
        revision++;
        return { ok: true, value: undefined };
      });
      try {
        const { unmount } = render(<EnhancedPdfViewer url="/claim.pdf" resourcePath="/tb_claim" />);
        fireEvent.click(await screen.findByTitle('Claim'));
        const color = (name: string) => screen.getByTitle(new RegExp('^' + name + ' ·'));
        vi.useFakeTimers();
        fireEvent.click(color('Green'));
        expect(color('Green')).toHaveAttribute('aria-pressed', 'true');
        if (inFlight) {
          await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
          expect(write).toHaveBeenCalledTimes(1);
        }
        fireEvent.click(color('Yellow'));
        expect(color('Yellow')).toHaveAttribute('aria-pressed', 'true');
        unmount();
        await act(async () => { finish(); });
        expect(highlights).toEqual([original]);
        expect(write).toHaveBeenCalledTimes(inFlight ? 2 : 0);
      } finally {
        finish();
        read.mockReset();
        write.mockReset();
      }
    });

    it('keeps an empty page draft and never jumps for invalid or out-of-range pages', async () => {
      mockState.documentBehavior.numPages = 100;
      const onPageChange = vi.fn();
      const { container } = render(
        <EnhancedPdfViewer data={new Uint8Array([37, 80, 68, 70])}
          fileName="draft.pdf" resourcePath="/tb_draft" initialPage={33} onPageChange={onPageChange} />,
      );
      await waitFor(() => expect(mockState.scrollToIndex).toHaveBeenCalledWith(33, { align: 'start' }));
      const input = container.querySelector<HTMLInputElement>('input[inputmode="numeric"]')!;
      expect(input.value).toBe('34');
      mockState.scrollToIndex.mockClear();
      onPageChange.mockClear();
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: '' } });
      expect(input.value).toBe('');
      fireEvent.change(input, { target: { value: input.value + '5' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(mockState.scrollToIndex).toHaveBeenCalledWith(4, { align: 'start' });
      expect(onPageChange).toHaveBeenLastCalledWith(4);
      for (const value of ['345', '0', 'abc', '']) {
        fireEvent.change(input, { target: { value } });
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(input.value).toBe(value);
        expect(input).toHaveAttribute('aria-invalid', 'true');
        expect(document.getElementById(input.getAttribute('aria-describedby')!)).toHaveAttribute('role', 'alert');
      }
      expect(mockState.scrollToIndex).toHaveBeenCalledTimes(1);
      expect(onPageChange).toHaveBeenCalledTimes(1);
      fireEvent.blur(input);
      expect(input.value).toBe('5');
      expect(input).not.toHaveAttribute('aria-invalid');
    });

    function trackViewportResize() {
      let resize!: () => void;
      vi.stubGlobal('ResizeObserver', class {
        constructor(private readonly onResize: (entries: ResizeObserverEntry[]) => void) {}
        observe(node: Element) {
          if (node.matches('[data-testid="pdf-scroll-viewport"]')) resize = () => this.onResize([]);
        }
        disconnect() {}
      });
      return () => resize();
    }

    it.each([false, true])('centers a retained library match once after layout unless interrupted (interrupted %s)', async interrupted => {
      const resize = trackViewportResize();
      const { container } = render(
        <div data-library-search-host="learning-hub">
          <EnhancedPdfViewer url="/reading.pdf" selectionSourceId="pdf_a" />
        </div>,
      );
      const viewport = screen.getByTestId('pdf-scroll-viewport');
      let width = 0;
      Object.defineProperties(viewport, {
        clientWidth: { get: () => width }, clientHeight: { value: 600 },
      });
      viewport.getBoundingClientRect = () => new DOMRect(0, 0, width, 600);
      viewport.scrollBy = vi.fn();
      vi.useFakeTimers();
      await act(async () => {
        requestLibraryPdfSearch('learning-hub', 'pdf_a', {
          kind: 'pdf', page: 1, query: 'content', snippet: 'Body content on page 1',
        });
        await vi.advanceTimersByTimeAsync(20);
      });
      const hit = container.querySelector('mark.ds-search-mark--current')!;
      expect(hit).toHaveTextContent('content');
      hit.getBoundingClientRect = () => new DOMRect(30, 800, 90, 20);
      expect(viewport.scrollBy).not.toHaveBeenCalled();
      if (interrupted) fireEvent.wheel(viewport);
      mockState.scrollToIndex.mockClear();
      width = 410;
      for (let i = 0; i < 2; i++) {
        resize();
        await act(async () => { await vi.advanceTimersByTimeAsync(PDF_RESIZE_DEBOUNCE_MS); });
      }
      expect(mockState.scrollToIndex).not.toHaveBeenCalled();
      if (interrupted) expect(viewport.scrollBy).not.toHaveBeenCalled();
      else expect(viewport.scrollBy).toHaveBeenCalledExactlyOnceWith({ top: 510, left: 0, behavior: 'instant' });
    });

    it.each([true, false])('replays a hidden mobile reader jump only if the passage is still unlocated (exact %s)', async (exact) => {
      const resize = trackViewportResize();
      vi.stubGlobal('matchMedia', (media: string) => ({
        media, matches: media === '(pointer: coarse)' || media === '(max-width: 767.98px)',
        addEventListener: vi.fn(), removeEventListener: vi.fn(),
      }));
      const { container } = render(
        <EnhancedPdfViewer url="/reading.pdf" selectionSourceId="pdf_a" initialPage={1} />,
      );
      const viewport = screen.getByTestId('pdf-scroll-viewport');
      const page = container.querySelector<HTMLElement>('[data-page-number="1"]')!;
      let visible = false;
      Object.defineProperties(viewport, {
        clientWidth: { get: () => visible ? 410 : 0 },
        clientHeight: { get: () => visible ? 630 : 0 },
      });
      page.getBoundingClientRect = () => visible ? new DOMRect(0, 0, 720, 1024) : new DOMRect();
      vi.useFakeTimers();
      await act(async () => {
        await mockState.registerReveal.mock.lastCall![1].reveal(
          { kind: 'pdf', resourceId: 'pdf_a', page: 1, rect: { x: 0.08, y: 0.78, w: 0.83, h: 0.02 } },
          { pulse: exact },
        );
        await vi.advanceTimersByTimeAsync(20);
      });
      // A hidden PDF opens before the tab switch. The pulse can commit after visibility
      // changes but before the resize debounce flushes the deferred page jump.
      visible = true;
      resize();
      const measure = HTMLElement.prototype.getBoundingClientRect;
      const layout = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        return this.matches('.ds-pdf__anchor-pulse') ? new DOMRect(40, 790, 590, 20) : measure.call(this);
      });
      try {
        await act(async () => { await vi.advanceTimersByTimeAsync(40); });
      } finally {
        layout.mockRestore();
      }
      expect(Boolean(viewport.querySelector('.ds-pdf__anchor-pulse'))).toBe(exact);
      mockState.scrollToIndex.mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(PDF_RESIZE_DEBOUNCE_MS); });
      if (exact) expect(mockState.scrollToIndex).not.toHaveBeenCalled();
      else expect(mockState.scrollToIndex).toHaveBeenCalledWith(0, { align: 'start' });
    });

    it.each([1, 2])('restores both axes after following a note from page 2 to page %i in a hidden tab', async (targetPage) => {
      mockState.virtualItemCount = 2;
      const tab = (active: boolean) => (
        <div data-testid="reader-tab" style={{ display: active ? 'flex' : 'none' }}>
          <PdfWindowActiveContext.Provider value={active}>
            <EnhancedPdfViewer url="/reading.pdf" selectionSourceId="pdf_a" initialPage={1} />
          </PdfWindowActiveContext.Provider>
        </div>
      );
      const { container, rerender } = render(tab(true));
      await waitFor(() => expect(mockState.scrollToIndex).toHaveBeenCalledWith(1, { align: 'start' }));
      const panel = screen.getByTestId('reader-tab');
      const viewport = screen.getByTestId('pdf-scroll-viewport');
      const page = container.querySelector<HTMLElement>('[data-page-number="2"]')!;
      let pageLeft = -137;
      let pageTop = -185;
      viewport.getBoundingClientRect = () => panel.style.display === 'none'
        ? new DOMRect() : new DOMRect(0, 0, 410, 630);
      page.getBoundingClientRect = () => panel.style.display === 'none'
        ? new DOMRect() : new DOMRect(pageLeft, pageTop, 720, 1024);
      viewport.scrollBy = vi.fn(({ left, top }: ScrollToOptions) => {
        pageLeft -= left ?? 0;
        pageTop -= top ?? 0;
      }) as typeof viewport.scrollBy;
      rerender(tab(false));
      await act(async () => {
        await mockState.registerReveal.mock.lastCall![1].reveal(
          { kind: 'pdf', resourceId: 'pdf_a', page: targetPage }, { pulse: false },
        );
      });
      pageLeft = -61;
      pageTop = 536;
      rerender(tab(true));
      fireEvent.click(screen.getByText('Back to page 2'));
      expect(pageLeft).toBeCloseTo(-137);
      expect(pageTop).toBeCloseTo(-185);
    });

    it.each(['wheel', 'PageDown', 'back', 'uninterrupted'])('only centers a late anchor quote while the reader is still waiting (%s)', async action => {
      mockState.virtualItemCount = 2;
      const { container } = render(<EnhancedPdfViewer url="/reading.pdf" selectionSourceId="pdf_a" />);
      const viewport = screen.getByTestId('pdf-scroll-viewport');
      const page = viewport.querySelector<HTMLElement>('[data-page-number="2"]')!;
      Object.defineProperties(viewport, { clientWidth: { value: 600 }, clientHeight: { value: 450 } });
      viewport.scrollBy = vi.fn();
      page.getBoundingClientRect = () => new DOMRect(0, 0, 600, 900);
      vi.useFakeTimers();
      await act(async () => {
        await mockState.registerReveal.mock.lastCall![1].reveal(
          { kind: 'pdf', resourceId: 'pdf_a', page: 2, quote: 'late passage' }, { pulse: true },
        );
        await import('../quoteFlash');
      });
      expect(mockState.scrollToIndex).toHaveBeenCalledWith(1, { align: 'start' });
      if (action === 'wheel') fireEvent.wheel(viewport, { deltaY: 200 });
      if (action === 'PageDown') {
        fireEvent.keyDown(container.querySelector('.ds-pdf-viewer')!, { key: 'PageDown' });
        expect(viewport.scrollBy).toHaveBeenCalledOnce();
      }
      if (action === 'back') {
        fireEvent.click(screen.getByText('Back to page 1'));
        expect(mockState.scrollToIndex).toHaveBeenLastCalledWith(0, { align: 'start' });
      }
      // Overscan keeps the old target mounted while PDF.js completes its text layer.
      const hit = document.createElement('span');
      hit.textContent = 'late passage';
      hit.scrollIntoView = vi.fn();
      page.querySelector('.react-pdf__Page__textContent')!.appendChild(hit);
      await act(async () => { await vi.advanceTimersByTimeAsync(150); });
      expect(hit.scrollIntoView).toHaveBeenCalledTimes(action === 'uninterrupted' ? 1 : 0);
      expect(hit.classList.contains('ds-pdf-quote-flash')).toBe(action === 'uninterrupted');
      expect(mockState.showGlobalNotification).not.toHaveBeenCalled();
    });

    it('keeps the restored reading center when returning before the anchor page settles', async () => {
      mockState.virtualItemCount = 2;
      render(<EnhancedPdfViewer url="/reading.pdf" selectionSourceId="pdf_a" />);
      const viewport = screen.getByTestId('pdf-scroll-viewport');
      Object.defineProperties(viewport, { clientWidth: { value: 600 }, clientHeight: { value: 450 } });
      viewport.getBoundingClientRect = () => new DOMRect(0, 0, 600, 450);
      viewport.scrollTop = 125;
      viewport.scrollBy = (({ top }: ScrollToOptions) => { viewport.scrollTop += top ?? 0; }) as typeof viewport.scrollBy;
      const pages = viewport.querySelectorAll<HTMLElement>('.ds-pdf__page-wrapper');
      pages.forEach((page, i) => { page.getBoundingClientRect = () => new DOMRect(0, 1000 * i - viewport.scrollTop, 600, 900); });
      vi.useFakeTimers();
      await act(async () => {
        await mockState.registerReveal.mock.lastCall![1].reveal(
          { kind: 'pdf', resourceId: 'pdf_a', page: 2 }, { pulse: false },
        );
      });
      expect(mockState.scrollToIndex).toHaveBeenCalledWith(1, { align: 'start' });
      viewport.scrollTop = 1000;
      fireEvent.click(screen.getByText('Back to page 1'));
      expect(viewport.scrollTop).toBeCloseTo(125);
      mockState.scrollToIndex.mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(mockState.scrollToIndex).not.toHaveBeenCalled();
      expect(viewport.scrollTop).toBeCloseTo(125);
    });

    it('returns to the page read before opening a review card source, even after an earlier jump', async () => {
      mockState.documentBehavior.numPages = 17;
      const onPageChange = vi.fn();
      const { container } = render(
        <EnhancedPdfViewer data={new Uint8Array([37, 80, 68, 70])} selectionSourceId="pdf_a" onPageChange={onPageChange} />,
      );
      await waitFor(() => expect(mockState.pageRenderLog.length).toBeGreaterThan(0));
      const input = container.querySelector<HTMLInputElement>('.ds-pdf__toolbar--bottom input')!;
      for (const value of ['17', '3']) {
        fireEvent.focus(input);
        fireEvent.change(input, { target: { value } });
        fireEvent.keyDown(input, { key: 'Enter' });
      }
      await act(async () => {
        await mockState.registerReveal.mock.lastCall![1].reveal(
          { kind: 'pdf', resourceId: 'pdf_a', page: 17 }, { pulse: false },
        );
      });
      expect(onPageChange).toHaveBeenLastCalledWith(16);
      fireEvent.click(screen.getByText('Back to page 3'));
      expect(onPageChange).toHaveBeenLastCalledWith(2);
    });

    it('keeps an empty page draft and lets readers correct an out-of-range page before moving', async () => {
      mockState.documentBehavior.numPages = 17;
      const onPageChange = vi.fn();
      const { container } = render(
        <EnhancedPdfViewer data={new Uint8Array([37, 80, 68, 70])} fileName="jump.pdf" onPageChange={onPageChange} />,
      );
      await waitFor(() => expect(mockState.pageRenderLog.length).toBeGreaterThan(0));
      const input = container.querySelector<HTMLInputElement>('.ds-pdf__toolbar--bottom input')!;
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: '' } });
      expect(input.value).toBe('');
      fireEvent.change(input, { target: { value: '18' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(input).toHaveAttribute('aria-invalid', 'true');
      expect(input.value).toBe('18');
      expect(onPageChange).not.toHaveBeenCalledWith(16);
      fireEvent.change(input, { target: { value: '17' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(input).not.toHaveAttribute('aria-invalid');
      expect(onPageChange).toHaveBeenLastCalledWith(16);
      expect(input.value).toBe('17');
    });

    it('jumps by matching line and immediately clears stale matches when the query changes', async () => {
      mockState.virtualItemCount = 2;
      mockState.documentBehavior.numPages = 2;
      mockState.documentBehavior.pageTexts = new Map([[1, 'Produce NADPH'], [2, 'NADPH reduces']]);
      const { container } = render(
        <EnhancedPdfViewer data={new Uint8Array([37, 80, 68, 70])} fileName="lines.pdf" />,
      );
      await waitFor(() => expect(mockState.pageRenderLog.length).toBeGreaterThan(0));
      fireEvent.click(screen.getByRole('button', { name: 'Search' }));
      const input = screen.getByRole('searchbox');
      fireEvent.change(input, { target: { value: 'nadph' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.click(await screen.findByText('1 / 2'));
      const hits = container.querySelectorAll('.ds-search-hit');
      expect(hits[0]).toHaveTextContent('Produce NADPH');
      expect(hits[1]).toHaveTextContent('NADPH reduces');
      fireEvent.click(hits[1]!);
      expect(container.querySelector('.ds-search-hits')).toBeNull();
      expect(screen.getByText('2 / 2')).toBeInTheDocument();
      expect(mockState.scrollToIndex).toHaveBeenCalledWith(1, { align: 'start' });
      fireEvent.change(input, { target: { value: 'absent' } });
      expect(screen.queryByText('2 / 2')).toBeNull();
      expect(container.querySelector('.ds-search-mark--current')).toBeNull();
    });

    it('commits page 90 on Enter using virtual row 89 and a zero-based callback', async () => {
      mockState.documentBehavior.numPages = 164;
      const onPageChange = vi.fn();
      const { container } = render(
        <EnhancedPdfViewer data={new Uint8Array([37, 80, 68, 70])}
          fileName="navigation.pdf" resourcePath="/tb_navigation" initialPage={75} onPageChange={onPageChange} />,
      );
      await waitFor(() => expect(mockState.scrollToIndex).toHaveBeenCalledWith(75, { align: 'start' }));
      const input = container.querySelector<HTMLInputElement>('input[inputmode="numeric"]')!;
      fireEvent.change(input, { target: { value: '90' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(mockState.scrollToIndex).toHaveBeenCalledWith(89, { align: 'start' });
      expect(onPageChange).toHaveBeenLastCalledWith(89);
      expect(input.value).toBe('90');
    });

    it.each([
      [360, 740, 'zh-CN'], [430, 900, 'en-US'], [844, 390, 'zh-CN'], [610, 850, 'en-US'],
    ] as const)('reopens partial OCR and retries without a composer at %i × %i (%s)', async (width, height, locale) => {
      mockState.locale = locale;
      const en = locale === 'en-US';
      const fileId = 'file_partial';
      const partial = {
        stage: 'completed_with_issues' as const, readyModes: ['ocr', 'image'], totalPages: 3, percent: 100,
        error: 'ocr_processing: 有 1 页 OCR 失败，可重试。已识别的页面会保留',
      };
      mockState.documentBehavior.mode = 'scanned';
      const launch = Promise.withResolvers<void>();
      vi.mocked(retryPdfProcessing).mockReturnValueOnce(launch.promise);
      vi.mocked(getPdfProcessingStatus).mockResolvedValue(partial);
      vi.mocked(dstu.get).mockResolvedValue({
        ok: true, value: { metadata: { ocrPagesJson: JSON.stringify(['usable first page', null, 'last page']) } },
      } as never);
      try {
        render(<EnhancedPdfViewer url="partial.pdf" resourcePath={'/' + fileId} style={{ width, height }} />);
        await act(async () => {});
        expect(getPdfProcessingStatus).toHaveBeenCalledWith(fileId);
        const banner = screen.getByTestId('pdf-scanned-banner');
        expect(banner).toHaveTextContent(en ? /1 page/ : /1 页/);
        expect(banner.textContent).not.toContain('ocr_processing');
        if (en) expect(banner.textContent).not.toMatch(CJK_RE);
        const button = within(banner).getByRole('button', { name: en ? /Retry/ : /重试/ });
        button.focus();
        expect(button).toHaveFocus();
        fireEvent.click(button);
        fireEvent.click(button);
        expect(retryPdfProcessing).toHaveBeenCalledExactlyOnceWith(fileId);
        expect(startPdfProcessing).not.toHaveBeenCalled();
        expect(button).toBeDisabled();
        vi.mocked(getPdfProcessingStatus).mockResolvedValue({ stage: 'ocr_processing', readyModes: ['image'], percent: 20 });
        await act(async () => { launch.resolve(); });
        expect(banner).toHaveTextContent(en ? /Recognizing/ : /正在识别/);
        expect(usePdfProcessingStore.getState().get(fileId)?.readyModes).toContain('ocr');
        vi.mocked(getPdfProcessingStatus).mockResolvedValue({ stage: 'completed', readyModes: ['ocr', 'image'], percent: 100 });
        await act(async () => {
          mockState.eventHandlers.get('media-processing-completed')!({
            payload: { fileId, stage: 'completed', readyModes: ['ocr', 'image'], mediaType: 'pdf' },
          });
        });
        expect(screen.queryByTestId('pdf-scanned-banner')).toBeNull();
        expect(usePdfProcessingStore.getState().get(fileId)?.error).toBeUndefined();
      } finally {
        vi.mocked(dstu.get).mockReset().mockResolvedValue({ ok: false } as never);
      }
    });

    it('keeps a partial result actionable if retry fails, including PDFs with native text', async () => {
      vi.mocked(getPdfProcessingStatus).mockResolvedValue({
        stage: 'completed_with_issues', percent: 100, readyModes: ['text', 'image'],
        error: 'ocr_processing: OCR 模型未配置或不可用',
      });
      vi.mocked(retryPdfProcessing).mockRejectedValue(new Error('offline'));
      render(<EnhancedPdfViewer resourcePath="/file_native" url="short.pdf" />);
      await act(async () => {});
      const banner = screen.getByTestId('pdf-scanned-banner');
      expect(banner).toHaveTextContent(/OCR engine/);
      const button = within(banner).getByRole('button', { name: /Retry/ });
      await act(async () => { fireEvent.click(button); });
      expect(button).toBeEnabled();
      expect(usePdfProcessingStore.getState().get('file_native')).toMatchObject({
        stage: 'completed_with_issues', readyModes: ['text', 'image'],
      });
      expect(banner).toHaveTextContent(/Could not/);
    });

    it.each(['en-US', 'zh-CN'] as const)('cancels once, keeps partial progress and resumes on request in %s', async locale => {
      mockState.locale = locale;
      const labels = (locale === 'en-US' ? enPdfLocale : zhPdfLocale).toolbar;
      const progress = { readyModes: ['image'], percent: 38, currentPage: 1, totalPages: 3 };
      const stop = Promise.withResolvers<boolean>();
      vi.mocked(cancelPdfProcessing).mockReturnValueOnce(stop.promise);
      vi.mocked(getPdfProcessingStatus).mockResolvedValue({ ...progress, stage: 'ocr_processing' });
      const { unmount } = render(<EnhancedPdfViewer resourcePath="/file_part" url="part.pdf" />);
      const cancel = await screen.findByRole('button', { name: labels.cancel_processing });
      fireEvent.click(cancel);
      fireEvent.click(cancel);
      expect(cancel).toBeDisabled();
      expect(cancelPdfProcessing).toHaveBeenCalledExactlyOnceWith('file_part');
      vi.mocked(getPdfProcessingStatus).mockResolvedValue({ ...progress, stage: 'cancelled' });
      await act(async () => { stop.resolve(true); });
      expect(screen.getByTestId('pdf-scanned-banner')).toHaveTextContent(labels.processing_cancelled);
      expect(usePdfProcessingStore.getState().get('file_part')).toMatchObject({ ...progress, stage: 'cancelled' });
      unmount();
      usePdfProcessingStore.getState().clear();
      render(<EnhancedPdfViewer resourcePath="/file_part" url="part.pdf" />);
      const resume = await screen.findByRole('button', { name: labels.resume_processing });
      expect(retryPdfProcessing).not.toHaveBeenCalled();
      vi.mocked(getPdfProcessingStatus).mockResolvedValue({ stage: 'completed', percent: 100, readyModes: ['image', 'ocr'] });
      await act(async () => { fireEvent.click(resume); });
      expect(retryPdfProcessing).toHaveBeenCalledExactlyOnceWith('file_part');
      expect(startPdfProcessing).not.toHaveBeenCalled();
      expect(screen.queryByTestId('pdf-scanned-banner')).toBeNull();
    });

    it('retains a completed result when cancellation arrives after the job finishes', async () => {
      vi.mocked(getPdfProcessingStatus)
        .mockResolvedValueOnce({ stage: 'ocr_processing', percent: 98, readyModes: ['image'] })
        .mockResolvedValue({ stage: 'completed', percent: 100, readyModes: ['image', 'ocr'] });
      vi.mocked(cancelPdfProcessing).mockResolvedValueOnce(false);
      render(<EnhancedPdfViewer resourcePath="/file_done" url="done.pdf" />);
      const cancel = await screen.findByRole('button', { name: enPdfLocale.toolbar.cancel_processing });
      await act(async () => { fireEvent.click(cancel); });
      expect(usePdfProcessingStore.getState().get('file_done')?.stage).toBe('completed');
      expect(screen.queryByTestId('pdf-scanned-banner')).toBeNull();
      expect(mockState.showGlobalNotification).not.toHaveBeenCalled();
    });

    it('does not show an old cancellation failure in the next PDF', async () => {
      const stop = Promise.withResolvers<boolean>();
      vi.mocked(cancelPdfProcessing).mockReturnValueOnce(stop.promise);
      vi.mocked(getPdfProcessingStatus).mockImplementation(async fileId => ({
        stage: fileId === 'file_old' ? 'ocr_processing' : 'completed',
        percent: fileId === 'file_old' ? 1 : 100, readyModes: ['image'],
      }));
      const view = render(<EnhancedPdfViewer resourcePath="/file_old" url="old.pdf" />);
      fireEvent.click(await screen.findByRole('button', { name: enPdfLocale.toolbar.cancel_processing }));
      view.rerender(<EnhancedPdfViewer resourcePath="/file_new" url="new.pdf" />);
      await act(async () => { stop.reject(new Error('offline')); });
      expect(usePdfProcessingStore.getState().get('file_new')?.stage).toBe('completed');
      expect(screen.queryByTestId('pdf-scanned-banner')).toBeNull();
      expect(mockState.showGlobalNotification).not.toHaveBeenCalled();
    });

    it('allows an explicit resume from More after a cancelled job leaves a stale active row', async () => {
      vi.mocked(getPdfProcessingStatus).mockResolvedValue({
        stage: 'ocr_processing', percent: 20, currentPage: 0, totalPages: 1, readyModes: ['image'],
      });
      render(<EnhancedPdfViewer resourcePath="/file_cancel" url="cancel.pdf" />);
      await act(async () => {});
      expect(startPdfProcessing).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'More' }));
      const button = screen.getByRole('button', { name: 'Resume PDF processing' });
      vi.mocked(getPdfProcessingStatus).mockResolvedValue({
        stage: 'completed', percent: 100, readyModes: ['image', 'ocr'],
      });
      await act(async () => { fireEvent.click(button); });
      expect(startPdfProcessing).toHaveBeenCalledExactlyOnceWith('file_cancel');
      expect(retryPdfProcessing).not.toHaveBeenCalled();
      expect(screen.queryByTestId('pdf-scanned-banner')).toBeNull();
    });

    it('ignores late OCR status and retry failures after switching documents', async () => {
      const old = Promise.withResolvers<Awaited<ReturnType<typeof getPdfProcessingStatus>>>();
      vi.mocked(getPdfProcessingStatus).mockReturnValueOnce(old.promise).mockResolvedValueOnce({
        stage: 'completed_with_issues', percent: 100, readyModes: ['text'], error: 'vector_indexing: offline',
      }).mockResolvedValue({ stage: 'completed', percent: 100, readyModes: ['text'] });
      const launch = Promise.withResolvers<void>();
      vi.mocked(retryPdfProcessing).mockReturnValueOnce(launch.promise);
      const open = (id: string) => <EnhancedPdfViewer resourcePath={'/file_' + id} url={id + '.pdf'} />;
      const view = render(open('old'));
      view.rerender(open('partial'));
      await act(async () => { old.resolve({ stage: 'error', error: 'old', percent: 0, readyModes: [] }); });
      expect(screen.getByTestId('pdf-scanned-banner')).toHaveTextContent('Search indexing');
      fireEvent.click(screen.getByRole('button', { name: 'Retry processing' }));
      view.rerender(open('current'));
      await act(async () => { launch.reject(new Error('offline')); });
      expect(screen.queryByTestId('pdf-scanned-banner')).toBeNull();
      expect(usePdfProcessingStore.getState().get('file_old')).toBeUndefined();
      expect(usePdfProcessingStore.getState().get('file_current')?.stage).toBe('completed');
      expect(usePdfProcessingStore.getState().get('file_partial')?.stage).toBe('completed_with_issues');
    });

    it('resets scanned-PDF banner on doc switch and load error, and deduplicates search no-text hint', async () => {
      mockState.documentBehavior = {
        mode: 'scanned',
        numPages: 3,
        pageTexts: new Map(),
        intrinsicRotate: 0,
      };
      const pdfA = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]);
      const pdfB = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x32]);

      const { rerender } = render(
        <EnhancedPdfViewer data={pdfA} fileName="scan.pdf" resourcePath="/tb_scan" />,
      );

      // Scanned banner appears in en-US
      const banner = await screen.findByTestId('pdf-scanned-banner');
      expect(banner.textContent).toContain('scanned with no native text layer');
      expect(CJK_RE.test(banner.textContent ?? '')).toBe(false);

      // Open search and search -> search bar shows concise "No matches found" rather than duplicating scanned hint
      fireEvent.click(screen.getByRole('button', { name: 'Search' }));
      const searchInput = screen.getByRole('searchbox');
      fireEvent.change(searchInput, { target: { value: 'hello' } });
      fireEvent.keyDown(searchInput, { key: 'Enter' });

      await waitFor(() => {
        expect(screen.getByText('No matches found')).toBeInTheDocument();
      });
      expect(screen.queryByText(/run OCR first/i)).toBeNull();

      // Switch to a text-bearing document -> scanned banner MUST clear and stay absent
      mockState.documentBehavior = {
        mode: 'text',
        numPages: 5,
        pageTexts: new Map([[1, 'Real native text content on page 1']]),
        intrinsicRotate: 0,
      };
      rerender(<EnhancedPdfViewer data={pdfB} fileName="text.pdf" resourcePath="/tb_text" />);

      await waitFor(() => {
        expect(screen.queryByTestId('pdf-scanned-banner')).toBeNull();
      });

      // Switch to a broken document (onLoadError) -> banner stays absent
      const pdfC = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x33]);
      mockState.documentBehavior = {
        mode: 'error',
        numPages: 0,
        pageTexts: new Map(),
        intrinsicRotate: 0,
      };
      rerender(<EnhancedPdfViewer data={pdfC} fileName="broken.pdf" resourcePath="/tb_broken" />);
      await waitFor(() => {
        expect(screen.queryByTestId('pdf-scanned-banner')).toBeNull();
      });
    });

    it('activates explicit Highlight mode bar (keeping selection enabled) and always exposes Export in More menu', async () => {
      mockState.documentBehavior = {
        mode: 'text',
        numPages: 4,
        pageTexts: new Map([[1, 'Selectable paper paragraph']]),
        intrinsicRotate: 90,
      };
      const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x34]);

      render(
        <EnhancedPdfViewer
          data={pdfBytes}
          fileName="paper.pdf"
          resourcePath="/tb_paper"
          initialHighlights={[]}
        />,
      );

      await waitFor(() => {
        expect(mockState.pageRenderLog.length).toBeGreaterThan(0);
      });
      // Intrinsic /Rotate preserved: when user rotation === 0, <Page rotate={undefined}>
      expect(mockState.pageRenderLog[0]!.rotate).toBeUndefined();

      // Open More menu -> Export PDF is present and enabled even with 0 highlights!
      fireEvent.click(screen.getByRole('button', { name: 'More' }));
      const exportBtn = screen.getByRole('button', { name: 'Export PDF' });
      expect(exportBtn).not.toBeDisabled();
      fireEvent.click(exportBtn);

      await waitFor(() => {
        expect(mockState.saveBinaryFile).toHaveBeenCalledTimes(1);
      });

      // Open More menu -> Click Highlight -> shows explicit highlight mode bar with 5 color swatches + Done
      fireEvent.click(screen.getByRole('button', { name: 'More' }));
      fireEvent.click(screen.getByRole('button', { name: 'Highlight' }));

      const modeBar = screen.getByTestId('pdf-highlight-mode-bar');
      expect(modeBar).toBeInTheDocument();
      expect(modeBar.textContent).toContain('Highlight mode');
      expect(modeBar.querySelectorAll('.ds-highlight-color')).toHaveLength(5);

      // Click Done exits highlight mode cleanly
      fireEvent.click(screen.getByRole('button', { name: 'Done' }));
      expect(screen.queryByTestId('pdf-highlight-mode-bar')).toBeNull();
    });

    it.each(['back', 'command'])('cancels a deferred query replay after another %s navigation', async (action) => {
      mockState.documentBehavior.pageTexts.set(8, '27.3 table and 41.0 in the text');
      mockState.virtualItemCount = 8;
      const onPageChange = vi.fn();
      let jumpToPage: (index: number) => void;
      const { container } = render(<EnhancedPdfViewer url="paper.pdf" onPageChange={onPageChange}
        onRegisterCommands={commands => { jumpToPage = commands.jumpToPage; }} />);
      await waitFor(() => expect(mockState.pageRenderLog.length).toBeGreaterThan(0));
      fireEvent.click(screen.getByRole('button', { name: 'Search' }));
      const search = screen.getByRole('searchbox');
      for (const word of ['27.3', '41.0']) {
        fireEvent.change(search, { target: { value: word } });
        fireEvent.keyDown(search, { key: 'Enter' });
        await waitFor(() => expect(container.querySelector('.ds-search-mark--current')).toHaveTextContent(word));
      }
      const step = (index: number) => fireEvent.click(container.querySelectorAll('.ds-search-history-step')[index]);
      step(0);
      expect(search).toHaveValue('27.3');
      if (action === 'back') step(0);
      else act(() => jumpToPage(10));
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 320)); });
      expect(onPageChange).toHaveBeenLastCalledWith(action === 'back' ? 0 : 10);
      if (action === 'back') {
        for (const word of ['27.3', '41.0']) {
          step(1);
          await waitFor(() => expect(container.querySelector('.ds-search-mark--current')).toHaveTextContent(word));
        }
      }
    });

    it('inherits zoom for a new file and restores the previous custom scale after explicit fit width', async () => {
      const a = '/tb_zoom_A';
      const b = '/tb_zoom_B';
      const view = (resourcePath: string) =>
        <EnhancedPdfViewer url={resourcePath + '.pdf'} resourcePath={resourcePath} defaultScale="PageWidth" />;
      savePdfViewState(a, { zoomMode: 'custom', scale: 1.5, page: 8 });
      try {
        const { container, rerender } = render(view(a));
        const readout = () => container.querySelector('.ds-zoom-readout')?.textContent;
        await waitFor(() => expect(mockState.pageRenderLog.length).toBeGreaterThan(0));
        const initial = readout();
        rerender(view(b));
        await act(async () => {});
        expect(readout()).toBe(initial);
        fireEvent.click(screen.getByTitle(enPdfLocale.toolbar.zoom_level));
        fireEvent.click(screen.getByText(enPdfLocale.toolbar.fit_width));
        await waitFor(() => expect(loadPdfViewState(b).zoomMode).toBe('fitWidth'));
        rerender(view(a));
        await act(async () => {});
        expect(readout()).toBe(initial);
        expect(loadPdfViewState(a)).toMatchObject({ zoomMode: 'custom', scale: 1.5, page: 8 });
      } finally {
        [a, b].forEach(key => localStorage.removeItem(pdfViewStateKey(key)));
      }
    });

    it('advances search results 1-by-1 on Enter and Next without changing customTextRenderer identity', async () => {
      mockState.documentBehavior = {
        mode: 'text',
        numPages: 3,
        pageTexts: new Map([
          [1, 'alpha beta alpha gamma alpha'],
          [2, 'no match here'],
          [3, 'alpha on page 3'],
        ]),
        intrinsicRotate: 0,
      };
      const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x35]);

      render(<EnhancedPdfViewer data={pdfBytes} fileName="search.pdf" resourcePath="/tb_search" />);

      await waitFor(() => {
        expect(mockState.pageRenderLog.length).toBeGreaterThan(0);
      });

      fireEvent.click(screen.getByRole('button', { name: 'Search' }));
      const input = screen.getByRole('searchbox');
      fireEvent.change(input, { target: { value: 'alpha' } });
      fireEvent.keyDown(input, { key: 'Enter' });

      // Wait for search to finish scanning all 3 pages -> 4 matches total, progress cleared
      await waitFor(() => {
        expect(screen.getByText('1 / 4')).toBeInTheDocument();
        expect(screen.queryByText(/Scanned/i)).toBeNull();
      });

      // Snapshot customTextRenderer passed to page 1 after matches land
      const page1RendersAfterSearch = mockState.pageRenderLog.filter((r) => r.pageNumber === 1);
      const rendererAfterSearch = page1RendersAfterSearch[page1RendersAfterSearch.length - 1]!.customTextRenderer;

      // Press Enter with unchanged query -> advances 1 / 4 -> 2 / 4 (does NOT restart!)
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(screen.getByText('2 / 4')).toBeInTheDocument();

      // Click Next in search bar -> advances strictly 2 / 4 -> 3 / 4 (never skips to 4 / 4!)
      const searchBar = document.querySelector('.ds-pdf__search-bar') as HTMLElement;
      expect(searchBar).not.toBeNull();
      fireEvent.click(within(searchBar).getByRole('button', { name: 'Next' }));
      expect(screen.getByText('3 / 4')).toBeInTheDocument();

      // Verify customTextRenderer identity on page 1 NEVER changed during Next/Enter!
      const page1RendersAfterNext = mockState.pageRenderLog.filter((r) => r.pageNumber === 1);
      const rendererAfterNext = page1RendersAfterNext[page1RendersAfterNext.length - 1]!.customTextRenderer;
      expect(rendererAfterNext).toBe(rendererAfterSearch);

      // Verify imperative active mark class switched to ordinal 2 (3rd match on page 1)
      const activeMarks = document.querySelectorAll('mark.ds-search-mark--current');
      expect(activeMarks).toHaveLength(1);
      expect(activeMarks[0]!.getAttribute('data-match-ordinal')).toBe('2');
    });

    it('keeps deep-page target locked against scroll bounce during programmatic jump', async () => {
      mockState.documentBehavior = {
        mode: 'text',
        numPages: 139,
        pageTexts: new Map([[1, 'Title page']]),
        intrinsicRotate: 0,
      };
      const onPageChange = vi.fn();
      let registeredCommands: { jumpToPage: (pageIndex: number) => void } | null = null;

      render(
        <EnhancedPdfViewer
          data={new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x36])}
          fileName="book-139p.pdf"
          resourcePath="/tb_book"
          onPageChange={onPageChange}
          onRegisterCommands={(cmds) => {
            registeredCommands = cmds;
          }}
        />,
      );

      await waitFor(() => {
        expect(registeredCommands).not.toBeNull();
        const navigation = document.querySelector<HTMLElement>('.ds-pdf__toolbar-center--top')!;
        expect(within(navigation).getByText('/ 139')).toBeInTheDocument();
      });

      // Jump to page 65 (0-based index 64)
      act(() => {
        registeredCommands!.jumpToPage(64);
      });

      expect(mockState.scrollToIndex).toHaveBeenCalledWith(64, { align: 'start' });
      expect(onPageChange).toHaveBeenLastCalledWith(64);

      // Simulate virtualizer height-measurement scroll bounce immediately after jump
      const viewport = screen.getByTestId('pdf-scroll-viewport');
      act(() => {
        fireEvent.scroll(viewport);
      });

      // Programmatic jump lock must prevent handleScroll from overwriting currentPage back to 1
      expect(onPageChange).toHaveBeenLastCalledWith(64);
    });

    it('keeps Batch 1 @container (max-width: 540px) CSS rules intact in enhanced-pdf.css', () => {
      const css = readFileSync(
        resolve(process.cwd(), 'src/features/pdf/styles/enhanced-pdf.css'),
        'utf8',
      );
      expect(css).toContain('@container (max-width: 540px)');
      expect(css).toContain('.ds-pdf__highlight-mode-bar');
    });

    it('does not send a replacement document to the previous page selection target', async () => {
      const listener = vi.fn();
      const unsubscribe = addTypedEventListener('pdf-page-refs:content', listener, undefined, 'document');
      try {
        const open = (id: string) => <EnhancedPdfViewer url={id} selectionSourceId={id}
          selectedPages={new Set([1])} />;
        const { rerender } = render(open('a'));
        await act(async () => {
          dispatchTypedEvent('pdf-page-refs:update', {
            sourceId: 'a', sourceName: 'A.pdf', targetSessionId: 'session-a', selectionId: '1', pages: [1],
          }, 'document');
        });
        expect(listener).toHaveBeenCalledOnce();
        listener.mockClear();
        rerender(open('b'));
        await act(async () => {});
        expect(listener).not.toHaveBeenCalled();
      } finally {
        unsubscribe();
      }
    });

    it('delivers scanned-page OCR text with targetSessionId and selectionId only to the owning chat session', async () => {
      mockState.documentBehavior = {
        mode: 'scanned',
        numPages: 4,
        pageTexts: new Map(),
        intrinsicRotate: 0,
      };
      vi.mocked(dstu.get).mockResolvedValueOnce({
        ok: true,
        value: {
          metadata: {
            ocrPagesJson: JSON.stringify([
              'Scanned OCR title on page 1',
              'Scanned OCR integral formula on page 2',
            ]),
          },
        },
      } as never);

      const mainComposer = renderHook(() => usePdfPageRefs('main-session'));
      const independentComposer = renderHook(() => usePdfPageRefs('independent-session'));
      const target: PdfPageRefTarget = {
        targetSessionId: 'independent-session',
        sourceId: 'tb_scan_ocr',
        selectionId: 'preview-scan-1',
      };
      act(() => {
        dispatchTypedEvent(
          'pdf-page-refs:update',
          { ...target, sourceName: 'ScannedBook.pdf', pages: [2] },
          'document',
        );
      });

      const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x39]);
      render(
        <EnhancedPdfViewer
          data={pdfBytes}
          fileName="ScannedBook.pdf"
          resourcePath="/tb_scan_ocr"
          selectionSourceId="tb_scan_ocr"
          selectedPages={new Set([2])}
          selectionTarget={target}
        />,
      );

      await waitFor(() => {
        expect(independentComposer.result.current.getSelectedPagesContext?.()?.text).toContain(
          'Scanned OCR integral formula on page 2',
        );
      });
      expect(mainComposer.result.current.getSelectedPagesContext?.()).toBeNull();
      mainComposer.unmount();
      independentComposer.unmount();
    });
  });
});
