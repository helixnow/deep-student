import React, { useEffect } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { usePdfFocusListener } from '@/features/learning-hub/apps/views/usePdfFocusListener';
import { TextbookPdfViewer } from '../TextbookPdfViewer';
import type { EnhancedPdfViewerProps } from '../EnhancedPdfViewer';

const reader = vi.hoisted(() => ({
  jumpToPage: vi.fn(),
  loaded: null as null | ((pages: number) => void),
}));

vi.mock('@tauri-apps/api/core', () => ({ convertFileSrc: (path: string) => path }));
vi.mock('@/hooks/useTheme', () => ({ default: () => ({ isDarkMode: false }) }));
vi.mock('@/utils/pdfDebug', () => ({ usePdfRenderTracker: () => {} }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('../EnhancedPdfViewer', () => ({
  EnhancedPdfViewer: ({ onRegisterCommands, onDocumentLoad }: EnhancedPdfViewerProps) => {
    useEffect(() => {
      reader.loaded = onDocumentLoad!;
      onRegisterCommands?.({ jumpToPage: reader.jumpToPage });
    }, [onDocumentLoad, onRegisterCommands]);
    return null;
  },
}));

function Preview({ id, active = true, source = id }: { id: string; active?: boolean; source?: string }) {
  const name = 'Workshop.pdf';
  const [request, handled] = usePdfFocusListener({
    enabled: true, nodeId: id, nodePath: '/' + id, nodeName: name,
  });
  return (
    <TextbookPdfViewer
      file={null}
      filePath={'/courses/' + source + '/' + name}
      fileName={name}
      resourcePath={'/' + id}
      selectedPages={new Set()}
      onPageSelectionChange={() => {}}
      isActive={active}
      focusRequest={request}
      onFocusHandled={handled}
    />
  );
}

function requestPage(sourceId: string, pageNumber: number, quote?: string) {
  const acknowledge = vi.fn();
  act(() => {
    document.dispatchEvent(new CustomEvent('pdf-ref:focus', {
      detail: { sourceId, pageNumber, quote, acknowledge },
    }));
  });
  return acknowledge;
}

describe('PDF citation focus when the same preview changes documents', () => {
  afterEach(() => {
    cleanup();
    reader.loaded = null;
    reader.jumpToPage.mockClear();
  });

  it('waits for the destination PDF before clamping the page and acknowledging', () => {
    const { rerender } = render(<Preview id="a" />);
    act(() => reader.loaded!(35));
    rerender(<Preview id="b" />);
    const ack = requestPage('b', 43);
    expect(reader.jumpToPage).not.toHaveBeenCalled();
    expect(ack).not.toHaveBeenCalled();

    act(() => reader.loaded!(48));
    expect(reader.jumpToPage).toHaveBeenCalledExactlyOnceWith(42);
    expect(ack).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('waits for a fresh load even when two resources share the same stream URL', () => {
    const { rerender } = render(<Preview id="a" source="shared" />);
    act(() => reader.loaded!(5));
    rerender(<Preview id="b" source="shared" />);
    const ack = requestPage('b', 42);
    expect(ack).not.toHaveBeenCalled();
    act(() => reader.loaded!(100));
    expect(reader.jumpToPage).toHaveBeenCalledExactlyOnceWith(41);
    expect(ack).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('cancels a delayed quote flash before the next book can display the same passage', async () => {
    vi.useFakeTimers();
    try {
      const { rerender, container } = render(<Preview id="a" />);
      act(() => reader.loaded!(35));
      requestPage('a', 3, 'Shared words');
      await vi.dynamicImportSettled();
      rerender(<Preview id="b" />);
      const page = document.createElement('div');
      page.dataset.pageNumber = '3';
      page.innerHTML = '<div class="textLayer"><span>Shared words</span></div>';
      const hit = page.querySelector('span')!;
      hit.scrollIntoView = vi.fn();
      container.querySelector('.textbook-pdf-viewer')!.appendChild(page);
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(hit.scrollIntoView).not.toHaveBeenCalled();
      expect(hit).not.toHaveClass('ds-pdf-quote-flash');
    } finally {
      vi.useRealTimers();
    }
  });

  it('never delivers a delayed citation to a different course with the same filename', () => {
    const { rerender } = render(<Preview id="a" active={false} />);
    const ack = requestPage('a', 13);
    rerender(<Preview id="b" />);
    act(() => reader.loaded!(48));
    expect(reader.jumpToPage).not.toHaveBeenCalled();
    expect(ack).not.toHaveBeenCalled();

    rerender(<Preview id="a" />);
    act(() => reader.loaded!(35));
    expect(reader.jumpToPage).toHaveBeenCalledExactlyOnceWith(12);
    expect(ack).toHaveBeenCalledExactlyOnceWith(true);
  });
});
