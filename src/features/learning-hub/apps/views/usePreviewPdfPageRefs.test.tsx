import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addTypedEventListener, dispatchTypedEvent } from '@/events';
import type { PdfPageRefContent, PdfPageRefUpdate } from '@/features/chat';
import { usePreviewPdfPageRefs } from './usePreviewPdfPageRefs';

const { getTarget, getDocument, getContent } = vi.hoisted(() => ({
  getTarget: vi.fn(),
  getDocument: vi.fn(),
  getContent: vi.fn(),
}));

vi.mock('@/features/chat', async () => {
  const routing = await import('@/features/chat/components/input-bar/pdfPageRefRouting');
  return { ...routing, getPdfPageRefTargetSession: getTarget };
});
vi.mock('react-pdf', () => ({ pdfjs: { getDocument } }));
vi.mock('@/dstu', () => ({ dstu: { getContent } }));
vi.mock('@tauri-apps/api/core', () => ({ convertFileSrc: (path: string) => path }));
vi.mock('@/utils/pdfConfig', () => ({ createPdfDocumentOptions: () => ({}) }));

const preview = {
  resourceKey: 'file_lecture',
  resourcePath: '/file_lecture',
  sourceId: 'file_lecture',
  sourceName: 'Lecture.pdf',
  file: null,
  filePath: '/example/lecture.pdf',
};

afterEach(() => vi.clearAllMocks());

describe('preview PDF selection routing', () => {
  it('keeps extracted text and cleanup addressed to the original conversation', async () => {
    const loading = Promise.withResolvers<unknown>();
    const destroy = vi.fn(async () => undefined);
    getDocument.mockReturnValue({ promise: loading.promise, destroy });
    getTarget.mockReturnValue('independent');
    const update = vi.fn();
    const content = vi.fn();
    const stopUpdate = addTypedEventListener<PdfPageRefUpdate>('pdf-page-refs:update', update, undefined, 'document');
    const stopContent = addTypedEventListener<PdfPageRefContent>('pdf-page-refs:content', content, undefined, 'document');

    try {
      const reader = renderHook(() => usePreviewPdfPageRefs(preview));
      act(() => reader.result.current.handlePageSelectionChange(new Set([2])));
      expect(update.mock.calls[0][0]).toMatchObject({ targetSessionId: 'independent', pages: [2] });
      await waitFor(() => expect(getDocument).toHaveBeenCalledOnce());
      getTarget.mockReturnValue('main');
      loading.resolve({
        numPages: 5,
        getPage: async () => ({ getTextContent: async () => ({ items: [{ str: 'The selected PDF page' }] }) }),
      });
      await waitFor(() => expect(content).toHaveBeenCalledTimes(1));
      expect(content.mock.calls[0][0]).toEqual({
        targetSessionId: 'independent',
        sourceId: preview.sourceId,
        selectionId: update.mock.calls[0][0].selectionId,
        numPages: 5,
        pageTexts: [{ page: 2, text: 'The selected PDF page' }],
      });

      const selection = update.mock.calls[0][0];
      act(() => dispatchTypedEvent('pdf-page-refs:clear', { ...selection, targetSessionId: 'main' }, 'document'));
      expect([...reader.result.current.selectedPages]).toEqual([2]);
      reader.unmount();
      expect(update.mock.calls.at(-1)?.[0]).toMatchObject({ targetSessionId: 'independent', pages: [] });
      expect(destroy).toHaveBeenCalledTimes(1);
    } finally {
      stopUpdate();
      stopContent();
    }
  });

  it('uses indexed page text for scanned PDFs and cancels publication after clear', async () => {
    const pageText = Promise.withResolvers<unknown>();
    getDocument.mockReturnValue({
      promise: Promise.resolve({ numPages: 3, getPage: async () => ({ getTextContent: async () => ({ items: [] }) }) }),
      destroy: vi.fn(async () => undefined),
    });
    getContent.mockReturnValue(pageText.promise);
    getTarget.mockReturnValue('main');
    const update = vi.fn();
    const content = vi.fn();
    const stopUpdate = addTypedEventListener<PdfPageRefUpdate>('pdf-page-refs:update', update, undefined, 'document');
    const stopContent = addTypedEventListener<PdfPageRefContent>('pdf-page-refs:content', content, undefined, 'document');

    try {
      const reader = renderHook(() => usePreviewPdfPageRefs(preview));
      act(() => reader.result.current.handlePageSelectionChange(new Set([3])));
      await waitFor(() => expect(getContent).toHaveBeenCalledWith(preview.resourcePath));
      await act(async () => pageText.resolve({ ok: true, value: '--- 第 3 页 ---\nIndexed page text' }));
      expect(content.mock.calls[0][0].pageTexts).toEqual([{ page: 3, text: 'Indexed page text' }]);
      act(() => dispatchTypedEvent('pdf-page-refs:clear', update.mock.calls[0][0], 'document'));
      const lateText = Promise.withResolvers<unknown>();
      getContent.mockReturnValue(lateText.promise);
      act(() => reader.result.current.handlePageSelectionChange(new Set([2])));
      await waitFor(() => expect(getContent).toHaveBeenCalledTimes(2));
      act(() => dispatchTypedEvent('pdf-page-refs:clear', update.mock.calls.at(-1)?.[0], 'document'));
      await act(async () => lateText.resolve({ ok: true, value: '--- 第 2 页 ---\nLate result' }));
      expect(reader.result.current.selectedPages.size).toBe(0);
      expect(content).toHaveBeenCalledTimes(1);
    } finally {
      stopUpdate();
      stopContent();
    }
  });

  it('caches extracted page text by (sourceId, page) without reopening the PDF and routes late OCR events', async () => {
    const getPage = vi.fn(async (page: number) => ({
      getTextContent: async () => ({
        items: page === 4 ? [] : [{ str: `Native text page ${page}` }],
      }),
    }));
    getDocument.mockImplementation(() => ({
      promise: Promise.resolve({ numPages: 6, getPage }),
      destroy: vi.fn(async () => undefined),
    }));
    getContent.mockResolvedValue({ ok: true, value: '' });
    getTarget.mockReturnValue('session-ocr');

    const content = vi.fn();
    const stopContent = addTypedEventListener<PdfPageRefContent>(
      'pdf-page-refs:content',
      content,
      undefined,
      'document',
    );

    try {
      const reader = renderHook(() => usePreviewPdfPageRefs(preview));
      act(() => reader.result.current.handlePageSelectionChange(new Set([1, 2])));
      await waitFor(() => expect(content).toHaveBeenCalledTimes(1));
      expect(getDocument).toHaveBeenCalledTimes(1);
      expect(getPage).toHaveBeenCalledTimes(2);
      expect(reader.result.current.selectionTarget).toMatchObject({
        targetSessionId: 'session-ocr',
        sourceId: preview.sourceId,
      });

      // Unchecking page 2 reuses cached (sourceId, 1) without calling getDocument again
      act(() => reader.result.current.handlePageSelectionChange(new Set([1])));
      expect(getDocument).toHaveBeenCalledTimes(1);
      expect(content.mock.calls.at(-1)?.[0]).toMatchObject({
        targetSessionId: 'session-ocr',
        sourceId: preview.sourceId,
        numPages: 6,
        pageTexts: [{ page: 1, text: 'Native text page 1' }],
      });

      // Re-selecting cached {1, 2} still avoids reopening the PDF
      act(() => reader.result.current.handlePageSelectionChange(new Set([1, 2])));
      expect(getDocument).toHaveBeenCalledTimes(1);

      // Adding uncached scanned page 4 opens once for page 4 only, then absorbs viewer OCR broadcast
      act(() => reader.result.current.handlePageSelectionChange(new Set([1, 4])));
      await waitFor(() => expect(getDocument).toHaveBeenCalledTimes(2));
      expect(getPage).toHaveBeenCalledTimes(3);
      expect(getPage).toHaveBeenLastCalledWith(4);

      const activeTarget = reader.result.current.selectionTarget!;
      act(() => {
        dispatchTypedEvent(
          'pdf-page-refs:content',
          {
            ...activeTarget,
            numPages: 6,
            pageTexts: [{ page: 4, text: 'Scanned OCR theorem on page 4' }],
          },
          'document',
        );
      });

      // Re-selecting page 4 now serves the cached OCR text without reopening the PDF
      act(() => reader.result.current.handlePageSelectionChange(new Set([4])));
      expect(getDocument).toHaveBeenCalledTimes(2);
      expect(content.mock.calls.at(-1)?.[0]).toMatchObject({
        ...activeTarget,
        numPages: 6,
        pageTexts: [{ page: 4, text: 'Scanned OCR theorem on page 4' }],
      });
    } finally {
      stopContent();
    }
  });

  it('prevents a late in-flight pdfjs extraction from overwriting newer OCR cache after clear and reselect', async () => {
    const slowTextContent = Promise.withResolvers<{ items: Array<{ str: string }> }>();
    const getPage = vi.fn(async () => ({
      getTextContent: () => slowTextContent.promise,
    }));
    getDocument.mockImplementation(() => ({
      promise: Promise.resolve({ numPages: 5, getPage }),
      destroy: vi.fn(async () => undefined),
    }));
    getContent.mockResolvedValue({ ok: true, value: '' });
    getTarget.mockReturnValue('session-ocr-race');

    const content = vi.fn();
    const stopContent = addTypedEventListener<PdfPageRefContent>(
      'pdf-page-refs:content',
      content,
      undefined,
      'document',
    );

    try {
      const reader = renderHook(() => usePreviewPdfPageRefs(preview));

      // 1. Select page 2 -> triggers async pdfjs extraction (suspended inside getTextContent)
      act(() => reader.result.current.handlePageSelectionChange(new Set([2])));
      await waitFor(() => expect(getPage).toHaveBeenCalledWith(2));
      const firstTarget = reader.result.current.selectionTarget!;
      expect(firstTarget).toBeTruthy();

      // 2. Viewer OCR broadcast delivers fresh NEW-OCR text while pdfjs read is still in-flight
      act(() => {
        dispatchTypedEvent(
          'pdf-page-refs:content',
          {
            ...firstTarget,
            numPages: 5,
            pageTexts: [{ page: 2, text: 'NEW-OCR' }],
          },
          'document',
        );
      });
      expect(content).toHaveBeenCalledTimes(1);

      // 3. User clears selected pages before old pdfjs read finishes
      act(() => reader.result.current.handlePageSelectionChange(new Set()));
      expect(reader.result.current.selectedPages.size).toBe(0);
      expect(reader.result.current.selectionTarget).toBeNull();

      // 4. Late suspended pdfjs read resolves with stale OLD text -> must NOT poison pageTextCacheRef
      await act(async () => {
        slowTextContent.resolve({ items: [{ str: 'OLD' }] });
      });
      expect(content).toHaveBeenCalledTimes(1);

      // 5. User re-selects page 2 -> new selectionId must serve NEW-OCR from cache, never OLD
      act(() => reader.result.current.handlePageSelectionChange(new Set([2])));
      const secondTarget = reader.result.current.selectionTarget!;
      expect(secondTarget.selectionId).not.toBe(firstTarget.selectionId);
      expect(getDocument).toHaveBeenCalledTimes(1);
      expect(content).toHaveBeenCalledTimes(2);
      expect(content.mock.calls.at(-1)?.[0]).toEqual({
        ...secondTarget,
        numPages: 5,
        pageTexts: [{ page: 2, text: 'NEW-OCR' }],
      });
    } finally {
      stopContent();
    }
  });
});
