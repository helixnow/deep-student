import React from 'react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
    globalThis.ResizeObserver = originalResizeObserver;
    HTMLElement.prototype.scrollTo = originalScrollTo;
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
