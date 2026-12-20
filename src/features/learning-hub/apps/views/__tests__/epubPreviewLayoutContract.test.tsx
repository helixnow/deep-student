import React from 'react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import enLearningHub from '@/locales/en-US/learningHub.json';

function lookupEn(rawKey: string, opts?: Record<string, unknown>): string {
  const key = rawKey.includes(':') ? rawKey.slice(rawKey.indexOf(':') + 1) : rawKey;
  let cursor: unknown = enLearningHub;
  for (const part of key.split('.')) {
    if (cursor && typeof cursor === 'object' && part in (cursor as Record<string, unknown>)) {
      cursor = (cursor as Record<string, unknown>)[part];
    } else {
      cursor = undefined;
      break;
    }
  }
  let template = typeof cursor === 'string'
    ? cursor
    : (typeof opts?.defaultValue === 'string' ? opts.defaultValue : rawKey);
  if (opts) {
    for (const [k, v] of Object.entries(opts)) {
      if (k === 'defaultValue') continue;
      template = template.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'g'), String(v));
    }
  }
  return template;
}

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => lookupEn(key, opts),
  }),
}));

vi.mock('@/components/custom-scroll-area', () => ({
  CustomScrollArea: React.forwardRef(function MockScrollArea(
    {
      children,
      className,
      viewportRef,
    }: {
      children?: React.ReactNode;
      className?: string;
      viewportRef?: React.RefObject<HTMLDivElement>;
    },
    _ref,
  ) {
    return (
      <div className={className} ref={viewportRef}>
        {children}
      </div>
    );
  }),
}));

vi.mock('@/hooks/useBreakpoint', () => ({
  useIsMobile: () => false,
}));

vi.mock('@/app/navigation/androidBackCoordinator', () => ({
  BACK_PRIORITY: { overlay: 10 },
  registerBackHandler: () => () => {},
}));

vi.mock('@/shared/selection', () => ({
  useIframeTextSelection: () => null,
}));

vi.mock('@/features/pdf/components/PdfSelectionActions', () => ({
  PdfSelectionActions: () => null,
}));

import EpubPreview from '../EpubPreview';
import * as epubModel from '../epubReaderModel';

async function createTwoChapterEpubBase64(): Promise<string> {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip');
  zip.file('META-INF/container.xml', `<?xml version="1.0"?>
    <container xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
      <rootfiles><rootfile full-path="OPS/package.opf" media-type="application/oebps-package+xml"/></rootfiles>
    </container>`);
  zip.file('OPS/package.opf', `<?xml version="1.0"?>
    <package xmlns="http://www.idpf.org/2007/opf" version="3.0">
      <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
        <dc:title>Layout Contract Book</dc:title>
      </metadata>
      <manifest>
        <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
        <item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest>
      <spine><itemref idref="c1"/><itemref idref="c2"/></spine>
    </package>`);
  zip.file('OPS/ch1.xhtml', '<html><body><h1>Chapter One</h1><p>First chapter body.</p></body></html>');
  zip.file('OPS/ch2.xhtml', '<html><body><h1>Chapter Two</h1><p>Second chapter body.</p></body></html>');
  return zip.generateAsync({ type: 'base64' });
}

const viewsDir = path.join(process.cwd(), 'src/features/learning-hub/apps/views');

describe('EpubPreview layout containment and no-duplicate-<main> contract', () => {
  const originalResizeObserver = globalThis.ResizeObserver;
  const originalScrollTo = HTMLElement.prototype.scrollTo;

  beforeEach(() => {
    class MockObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MockObserver as unknown as typeof ResizeObserver;
    HTMLElement.prototype.scrollTo = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    globalThis.ResizeObserver = originalResizeObserver;
    HTMLElement.prototype.scrollTo = originalScrollTo;
  });

  it('opens at the metadata chapter even when reading local storage is blocked', async () => {
    const base64Content = await createTwoChapterEpubBase64();
    vi.stubGlobal('localStorage', {
      getItem() { throw new DOMException('Storage unavailable', 'SecurityError'); },
      setItem: vi.fn(),
    });
    const { container } = render(
      <EpubPreview base64Content={base64Content} resourceId="storage_blocked"
        fileName="book.epub" metadataProgress={{ page: 2 }} />,
    );
    await waitFor(() => expect(container.querySelector('iframe')?.srcdoc).toContain('Second chapter body.'));
  });

  it('does not replace a newer reading position from another window when closing an older reader', async () => {
    const key = 'epub-reader:shared_book';
    const { container, unmount } = render(
      <EpubPreview base64Content={await createTwoChapterEpubBase64()}
        resourceId="shared_book" fileName="book.epub" />,
    );
    await waitFor(() => expect(container.querySelector('iframe')?.srcdoc).toContain('First chapter body.'));
    const newer = JSON.stringify({ chapterIndex: 1, chapterProgress: 0.6, updatedAt: Date.now() + 1 });
    localStorage.setItem(key, newer);
    unmount();
    expect(localStorage.getItem(key)).toBe(newer);
  });

  it('flushes the last chapter when closed during the debounce and restores it on reopen', async () => {
    const props = {
      base64Content: await createTwoChapterEpubBase64(), resourceId: 'restore_on_close', fileName: 'book.epub',
    };
    const reader = render(<EpubPreview {...props} />);
    await waitFor(() => expect(reader.container.querySelector('iframe')?.srcdoc).toContain('First chapter body.'));
    fireEvent.click(screen.getByRole('button', { name: 'Next chapter' }));
    reader.unmount();
    const reopened = render(<EpubPreview {...props} />);
    await waitFor(() => expect(reopened.container.querySelector('iframe')?.srcdoc).toContain('Second chapter body.'));
  });

  it('retries a failed chapter in place without recording a jump back to the initial chapter', async () => {
    const report = vi.fn();
    const { container } = render(
      <EpubPreview base64Content={await createTwoChapterEpubBase64()}
        resourceId="retry_chapter" fileName="book.epub" onProgressChange={report} />,
    );
    await waitFor(() => expect(container.querySelector('iframe')?.srcdoc).toContain('First chapter body.'));
    vi.spyOn(epubModel, 'renderEpubChapter').mockRejectedValueOnce(new Error('Temporary failure'));
    fireEvent.click(screen.getByRole('button', { name: 'Next chapter' }));
    await screen.findByText('Temporary failure');
    fireEvent.click(screen.getByRole('button', { name: 'common:retry' }));
    await waitFor(() => expect(container.querySelector('iframe')?.srcdoc).toContain('Second chapter body.'));
    expect(report.mock.calls.map(([progress]) => progress.page)).toEqual([2]);
    fireEvent(container.querySelector('[data-epub-preview]')!, new CustomEvent('epub-preview-open-search'));
    expect(screen.getByRole('searchbox')).toBeInTheDocument();
  });

  it('ignores a queued scroll update from an outgoing chapter while the next one is loading', async () => {
    const { container } = render(
      <EpubPreview base64Content={await createTwoChapterEpubBase64()}
        resourceId="late_scroll" fileName="book.epub" />,
    );
    await waitFor(() => expect(container.querySelector('iframe')?.srcdoc).toContain('First chapter body.'));
    const frame = container.querySelector('iframe')!;
    const doc = frame.contentDocument!;
    doc.open();
    doc.write(frame.srcdoc);
    doc.close();
    const frameWindow = frame.contentWindow!;
    let onFrame!: FrameRequestCallback;
    frameWindow.requestAnimationFrame = callback => { onFrame = callback; return 1; };
    frameWindow.cancelAnimationFrame = vi.fn();
    fireEvent.load(frame);
    fireEvent.click(screen.getByRole('button', { name: 'Next chapter' }));
    act(() => onFrame(1));
    expect(container.querySelector('.epub-preview-progress')?.textContent).toContain('2 / 2 · 50%');
    await waitFor(() => expect(container.querySelector('iframe')?.srcdoc).toContain('Second chapter body.'));
  });

  it('renders .epub-preview-reader as a <div> instead of a duplicate <main> landmark and switches to Chapter 2 cleanly', async () => {
    const epubBase64 = await createTwoChapterEpubBase64();
    const { container } = render(
      <EpubPreview
        base64Content={epubBase64}
        fileName="layout.epub"
        resourceId="res_epub_layout_contract"
      />,
    );

    await waitFor(() => {
      const iframe = container.querySelector<HTMLIFrameElement>('iframe.epub-preview-frame');
      expect(iframe?.getAttribute('srcdoc')).toContain('First chapter body.');
    });

    // Must NOT render <main>, avoiding collision with global `main { height: 100dvh; max-height: 100dvh; }`
    expect(container.querySelector('main')).toBeNull();
    const reader = container.querySelector('.epub-preview-reader');
    expect(reader?.tagName).toBe('DIV');

    fireEvent.click(screen.getByRole('button', { name: 'Next chapter' }));

    await waitFor(() => {
      const iframe = container.querySelector<HTMLIFrameElement>('iframe.epub-preview-frame');
      expect(iframe?.getAttribute('srcdoc')).toContain('Second chapter body.');
    });
    expect(container.querySelector('.epub-preview-toolbar')).not.toBeNull();
    expect(container.querySelector('.epub-preview-footer')).not.toBeNull();
  });

  it('enforces bounded height and overflow clipping in EpubPreview.css and FileContentView.tsx', () => {
    const css = readFileSync(path.join(viewsDir, 'EpubPreview.css'), 'utf8');
    const previewBlock = css.match(/\.epub-preview\s*\{[\s\S]*?\}/)?.[0] ?? '';
    expect(previewBlock).toContain('min-height: 0;');
    expect(previewBlock).toContain('overflow: hidden;');
    expect(previewBlock).toContain('overflow: clip;');

    const bodyBlock = css.match(/\.epub-preview-body\s*\{[\s\S]*?\}/)?.[0] ?? '';
    expect(bodyBlock).toContain('overflow: hidden;');

    const readerBlock = css.match(/\.epub-preview-reader\s*\{[\s\S]*?\}/)?.[0] ?? '';
    expect(readerBlock).toContain('height: 100%;');
    expect(readerBlock).toContain('max-height: 100%;');
    expect(readerBlock).toContain('overflow: hidden;');

    const fileContentView = readFileSync(path.join(viewsDir, 'FileContentView.tsx'), 'utf8');
    expect(fileContentView).toMatch(/if \(isEpub && base64Content\)[\s\S]{0,120}h-full min-h-0 overflow-hidden ui-rise-in/);
  });
});
