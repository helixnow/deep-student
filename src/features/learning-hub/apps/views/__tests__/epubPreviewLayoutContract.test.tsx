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

  it('only mounts a prepared frame and restores chapter progress to that document', async () => {
    const renderChapter = epubModel.renderEpubChapter;
    let resume!: () => void;
    const ready = new Promise<void>(resolve => { resume = resolve; });
    const chapter = vi.spyOn(epubModel, 'renderEpubChapter').mockImplementationOnce(async (...args) => {
      await ready;
      return renderChapter(...args);
    });
    localStorage.setItem('epub-reader:partial', JSON.stringify({ chapterIndex: 1, chapterProgress: 0.58 }));
    const { container } = render(
      <EpubPreview base64Content={await createTwoChapterEpubBase64()} resourceId="partial" fileName="sample.epub" />,
    );
    await waitFor(() => expect(chapter).toHaveBeenCalled());
    expect(container.querySelector('iframe')).toBeNull();
    // jsdom emits load for about:blank and has no srcdoc layout. Install the
    // scroll geometry during capture, before React sees the first load event.
    const scrollTo = vi.fn();
    container.addEventListener('load', (event) => {
      const frame = event.target as HTMLIFrameElement;
      const win = frame.contentWindow!;
      win.scrollTo = scrollTo;
      Object.defineProperty(frame.contentDocument!.documentElement, 'scrollHeight', {
        value: win.innerHeight + 1000, configurable: true,
      });
    }, { capture: true, once: true });
    resume();
    await waitFor(() => expect(container.querySelector('iframe')?.srcdoc).toContain('Second chapter body.'));
    await waitFor(() => expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 580 })));
  });

  it('drops a book’s query, selection and late rendering work when switching resources', async () => {
    const base64Content = await createTwoChapterEpubBase64();
    const nextProgress = vi.fn();
    const view = render(<EpubPreview base64Content={base64Content} fileName="one.epub" resourceId="first_book" />);
    await waitFor(() => expect(view.container.querySelector('iframe')?.srcdoc).toContain('First chapter body.'));
    const frame = view.container.querySelector('iframe')!;
    const doc = frame.contentDocument!;
    doc.open();
    doc.write(frame.srcdoc);
    doc.close();
    fireEvent.load(frame);
    const selection = vi.fn();
    view.container.addEventListener('file-preview-selection', (event) => selection((event as CustomEvent).detail));
    doc.getSelection()!.selectAllChildren(doc.querySelector('p')!);
    fireEvent(doc, new Event('selectionchange'));
    expect(selection).toHaveBeenLastCalledWith({ selectedText: 'First chapter body.', locator: 'chapter:1' });
    let finish!: (result: epubModel.RenderedEpubChapter) => void;
    vi.spyOn(epubModel, 'renderEpubChapter').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const revoke = vi.fn();
    vi.stubGlobal('URL', class extends URL { static revokeObjectURL = revoke; });
    fireEvent.click(screen.getByRole('button', { name: 'Next chapter' }));
    expect(selection).toHaveBeenLastCalledWith({});
    fireEvent(view.container.querySelector('[data-epub-preview]')!, new CustomEvent('epub-preview-open-search'));
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'private phrase' } });
    view.rerender(<EpubPreview base64Content={base64Content} fileName="two.epub" resourceId="second_book"
      onProgressChange={nextProgress} />);
    await waitFor(() => expect(view.container.querySelector('iframe')?.title).toContain('two.epub'));
    await act(async () => finish({ srcDoc: 'old book', objectUrls: ['blob:retired'] }));
    expect(view.container.querySelector('iframe')?.srcdoc).toContain('First chapter body.');
    expect(revoke).toHaveBeenCalledWith('blob:retired');
    expect(nextProgress).not.toHaveBeenCalled();
    expect(screen.queryByRole('searchbox')).toBeNull();
    fireEvent(view.container.querySelector('[data-epub-preview]')!, new CustomEvent('epub-preview-open-search'));
    expect(screen.getByRole('searchbox')).toHaveValue('');
  });

  it('allows leaving a failed chapter without reporting it or losing the readable position', async () => {
    const report = vi.fn();
    const { container } = render(
      <EpubPreview base64Content={await createTwoChapterEpubBase64()}
        resourceId="skip_failure" fileName="book.epub" onProgressChange={report} />,
    );
    await waitFor(() => expect(container.querySelector('iframe')?.srcdoc).toContain('First chapter body.'));
    vi.spyOn(epubModel, 'renderEpubChapter').mockRejectedValueOnce(new Error('EPUB entry is missing: chapter2.xhtml'));
    fireEvent.click(screen.getByRole('button', { name: 'Next chapter' }));
    await screen.findByRole('alert');
    fireEvent(window, new Event('pagehide'));
    expect(report).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem('epub-reader:skip_failure')!).chapterIndex).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: 'Previous chapter' }));
    await waitFor(() => expect(container.querySelector('iframe')?.srcdoc).toContain('First chapter body.'));
    expect(report).not.toHaveBeenCalled();
  });

  it('keeps visible match ordinals across inline formatting and clears stale hits while typing', async () => {
    const zip = await JSZip.loadAsync(await createTwoChapterEpubBase64(), { base64: true });
    zip.file('OPS/ch1.xhtml', '<h1>学习</h1><p>学习<em>语言</em>，学习语言。</p>');
    zip.file('OPS/ch2.xhtml', '<h1>Appendix</h1><p>学习语言</p>');
    const { container } = render(<EpubPreview base64Content={await zip.generateAsync({ type: 'base64' })}
      resourceId="inline_search" fileName="中文.epub" />);
    await waitFor(() => expect(container.querySelector('iframe')?.srcdoc).toContain('学习<em>语言'));
    const frame = container.querySelector('iframe')!;
    const doc = frame.contentDocument!;
    doc.open();
    doc.write(frame.srcdoc);
    doc.close();
    const scrollIntoView = vi.fn();
    Object.getPrototypeOf(doc.createElement('mark')).scrollIntoView = scrollIntoView;
    fireEvent.load(frame);
    fireEvent(container.querySelector('[data-epub-preview]')!, new CustomEvent('epub-preview-open-search'));
    const input = screen.getByRole('searchbox');
    fireEvent.change(input, { target: { value: '学习语言' } });
    await screen.findByText('3 results');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(doc.querySelector('em > mark[data-current]')?.textContent).toBe('语言');
    expect(doc.querySelectorAll('mark[data-current]')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Next match' }));
    expect(doc.querySelector('mark[data-current]')?.textContent).toBe('学习语言');
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
    fireEvent.change(input, { target: { value: 'a different query' } });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(container.querySelector('.epub-preview-search-results button')).toBeNull();
    expect(doc.querySelector('mark')).toBeNull();
    expect(doc.querySelector('em')?.textContent).toBe('语言');
    await screen.findByText('No matches found');
    expect(container.querySelector('iframe')).toBe(frame);
  });

  it('distinguishes a failed search from no matches and retries the same query', async () => {
    const { container } = render(
      <EpubPreview base64Content={await createTwoChapterEpubBase64()} resourceId="retry_search" fileName="book.epub" />,
    );
    await waitFor(() => expect(container.querySelector('iframe')?.srcdoc).toContain('First chapter body.'));
    const search = vi.spyOn(epubModel, 'searchEpubBook').mockRejectedValueOnce(new Error('missing chapter'));
    fireEvent(container.querySelector('[data-epub-preview]')!, new CustomEvent('epub-preview-open-search'));
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'body' } });
    await screen.findByText('Search failed');
    fireEvent.click(screen.getByRole('button', { name: 'common:retry' }));
    await screen.findByText('2 results');
    expect(search).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('searchbox')).toHaveValue('body');
  });

  it('keeps arrow keys in the theme group and returns focus on closing and reopening search', async () => {
    const report = vi.fn();
    const view = render(<EpubPreview base64Content={await createTwoChapterEpubBase64()}
      fileName="keys.epub" resourceId="key_controls" onProgressChange={report} />);
    await waitFor(() => expect(view.container.querySelector('iframe')?.srcdoc).toContain('First chapter body.'));
    const light = screen.getByRole('radio', { name: 'Light' });
    light.focus();
    fireEvent.keyDown(light, { key: 'ArrowRight' });
    const sepia = screen.getByRole('radio', { name: 'Sepia' });
    expect(sepia).toHaveFocus();
    expect(sepia).toHaveAttribute('aria-checked', 'true');
    expect(light.tabIndex).toBe(-1);
    expect(report).not.toHaveBeenCalled();
    const toggle = screen.getByRole('button', { name: 'Toggle contents' });
    fireEvent(view.container.querySelector('[data-epub-preview]')!, new CustomEvent('epub-preview-open-search'));
    const input = screen.getByRole('searchbox', { name: 'Search this book' });
    expect(input).toHaveFocus();
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
    expect(input).toHaveFocus();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(toggle).toHaveFocus();
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(input).toHaveFocus();
    expect(screen.getByRole('progressbar')).toHaveAccessibleName(/Reading progress/);
  });

  it('identifies a single active destination when multiple entries share a chapter', async () => {
    const zip = await JSZip.loadAsync(await createTwoChapterEpubBase64(), { base64: true });
    const opf = await zip.file('OPS/package.opf')!.async('string');
    zip.file('OPS/package.opf', opf.replace('<manifest>', '<manifest><item id="nav" properties="nav" href="nav.xhtml"/>'));
    zip.file('OPS/nav.xhtml', '<nav><a href="ch1.xhtml">第一章</a><a href="ch1.xhtml#%E8%8A%82">第一节</a></nav>');
    zip.file('OPS/ch1.xhtml', '<p>First chapter body.</p><p id="节">内容</p>');
    const { container } = render(<EpubPreview base64Content={await zip.generateAsync({ type: 'base64' })}
      fileName="contents.epub" resourceId="sections" />);
    await waitFor(() => expect(container.querySelector('iframe')?.srcdoc).toContain('First chapter body.'));
    const frame = container.querySelector('iframe')!;
    const doc = frame.contentDocument!;
    doc.open();
    doc.write(frame.srcdoc);
    doc.close();
    const scroll = vi.fn();
    doc.getElementById('节')!.scrollIntoView = scroll;
    fireEvent.load(frame);
    fireEvent.click(screen.getByRole('button', { name: 'Toggle contents' }));
    expect(container.querySelectorAll('.epub-preview-toc .is-active')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '第一节' }));
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(container.querySelectorAll('.epub-preview-toc [aria-current]')).toHaveLength(1);
    expect(screen.getByRole('button', { name: '第一节' })).toHaveAttribute('aria-current', 'location');
  });

  it('waits for visible dimensions and flushes the last scroll even before the next animation frame', async () => {
    const key = 'epub-reader:background_reader';
    localStorage.setItem(key, JSON.stringify({ chapterProgress: 0.7, theme: 'app' }));
    const view = render(
      <EpubPreview base64Content={await createTwoChapterEpubBase64()} fileName="hidden.epub" resourceId="background_reader" />,
    );
    const scrollTo = vi.fn();
    view.container.addEventListener('load', (event) => {
      const frame = event.target as HTMLIFrameElement;
      const win = frame.contentWindow!;
      win.scrollTo = scrollTo;
      win.requestAnimationFrame = vi.fn(() => 1);
      win.cancelAnimationFrame = vi.fn();
      Object.defineProperty(win, 'innerHeight', { value: 0, configurable: true });
      Object.defineProperty(frame.contentDocument!.documentElement, 'scrollHeight', { value: 1600 });
    }, { once: true, capture: true });
    await waitFor(() => expect(view.container.querySelector('iframe')?.srcdoc).toContain('First chapter body.'));
    const win = view.container.querySelector('iframe')!.contentWindow!;
    expect(scrollTo).not.toHaveBeenCalled();
    Object.defineProperty(win, 'innerHeight', { value: 600 });
    fireEvent(win, new Event('resize'));
    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 700 }));
    Object.defineProperty(win, 'scrollY', { value: 320 });
    fireEvent.scroll(win);
    view.unmount();
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ chapterProgress: 0.32, theme: 'app' });
  });

  it('flushes a pending user jump to the outgoing metadata controller before it is disposed', async () => {
    const base64Content = await createTwoChapterEpubBase64();
    const previous = vi.fn();
    const next = vi.fn();
    const view = render(<EpubPreview base64Content={base64Content} resourceId="closing_book"
      fileName="book.epub" metadataProgress={{ page: 1 }} onProgressChange={previous} />);
    await waitFor(() => expect(view.container.querySelector('iframe')?.srcdoc).toContain('First chapter body.'));
    fireEvent.click(screen.getByRole('button', { name: 'Next chapter' }));
    view.rerender(<EpubPreview base64Content={base64Content} resourceId="new_book"
      fileName="book.epub" metadataProgress={{ page: 1 }} onProgressChange={next} />);
    expect(previous.mock.calls.map(([progress]) => progress.page)).toEqual([2]);
    await waitFor(() => expect(view.container.querySelector('iframe')?.srcdoc).toContain('First chapter body.'));
    expect(next).not.toHaveBeenCalled();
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
