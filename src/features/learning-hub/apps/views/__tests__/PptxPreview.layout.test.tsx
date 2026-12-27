import React from 'react';
import JSZip from 'jszip';
import PptxGenJS from 'pptxgenjs';
import { render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openSlideArchive } from '../office/slideArchive';
import { desktopSlideSource } from '../office/slideSource';
import { OFFICE_MATH } from '../officeMath';
import { PptxPreview } from '../PptxPreview';

// Node's ESM loader cannot resolve the named imports from lodash in the
// library's browser entry. Use the same package's bundled build in jsdom.
vi.mock('pptx-preview', async () => {
  const { createRequire } = await import('node:module');
  return createRequire(import.meta.url)('pptx-preview/dist/pptx-preview.umd.js');
});

vi.mock('@tauri-apps/api/core', () => ({
  convertFileSrc: (_path: string, protocol: string) => protocol + '://localhost/lecture',
  invoke: async (name: string, args: { id: string }) =>
    name === 'vfs_get_file_blob_path' && args.id === 'file_lecture' ? 'lecture.bin' : null,
}));

afterEach(() => vi.restoreAllMocks());

async function sample(
  setup: (slide: PptxGenJS.Slide, deck: PptxGenJS) => void,
  edit?: (xml: string) => string,
  part = 'ppt/slides/slide1.xml',
) {
  const deck = new PptxGenJS();
  const page = deck.addSlide();
  setup(page, deck);
  const bytes = await deck.write({ outputType: 'base64' }) as string;
  const zip = await JSZip.loadAsync(bytes, { base64: true });
  if (edit) {
    zip.file(part, edit(await zip.file(part)!.async('string')));
  }
  const data = await zip.generateAsync({ type: 'base64' });
  const { container } = render(<PptxPreview fileName="sample.pptx" base64Content={data} />);
  await waitFor(() => expect(container.querySelector('.pptx-preview-slide-wrapper')).toBeTruthy());
  expect(container.querySelector('.pptx-fallback-slide')).toBeNull();
  return container.querySelector('.slide-wrapper')!;
}

describe('lightweight presentation fidelity', () => {
  it('preserves a subtitle default paragraph size specified by the slide', async () => {
    const slide = await sample(page => {
      page.addText('正文', { x: 1, y: 2, w: 8, h: 1 });
    }, xml => xml.replace('<p:nvPr>', '<p:nvPr><p:ph type="subTitle"/>')
      .replace(/<a:lstStyle\s*\/>|<a:lstStyle>.*?<\/a:lstStyle>/,
        '<a:lstStyle><a:defPPr><a:defRPr sz="1900"/></a:defPPr></a:lstStyle>'));
    expect(slide.querySelector<HTMLElement>('p span')?.style.fontSize).toBe('19px');
  });

  it('inherits body size for multi-line subtitles while keeping title and explicit run sizes', async () => {
    const slide = await sample(page => {
      page.addText('标题', { x: 1, y: 1, w: 8, h: 1 });
      page.addText('这是一段需要在一行显示的文字。\n第二行正文\n第三行正文', {
        x: 1.5, y: 2.5, w: 7, h: 1.92,
      });
      page.addText('指定字号', { x: 1, y: 4.5, w: 8, h: 1, fontSize: 21 });
    }, xml => xml.replace(/<p:sp>[\s\S]*?<\/p:sp>/g, shape => {
      const type = shape.includes('标题') ? 'ctrTitle' : 'subTitle';
      return shape.replace('<p:nvPr>', `<p:nvPr><p:ph type="${type}"/>`);
    }));
    const runs = Array.from(slide.querySelectorAll<HTMLElement>('p span'));
    expect(runs.map(run => run.style.fontSize)).toEqual(['44px', '32px', '32px', '32px', '21px']);
  });

  it('restores a formula and its surrounding runs, using only one compatible drawing per placeholder', async () => {
    const slide = await sample(page => {
      page.addText('Heading', { x: 1, y: 0, w: 8, h: 0.5 });
      page.addText('Intro', { x: 1, y: 1, w: 8, h: 1, color: '13579B' });
      page.addText('Final', { x: 1, y: 3, w: 8, h: 1 });
    }, xml => xml.replace(/<p:sp>[\s\S]*?<\/p:sp>/g, shape => {
      if (shape.includes('Heading')) return shape;
      const choice = shape.replace('<a:t>Intro</a:t></a:r>',
        `<a:t>Intro</a:t></a:r><m:oMath xmlns:m="${OFFICE_MATH}"><m:f>` +
        '<m:num><m:r><m:t>2</m:t></m:r></m:num><m:den><m:r><m:t>7</m:t></m:r></m:den>' +
        '</m:f></m:oMath><a:r><a:t>After</a:t></a:r>').replace('Final', 'Unavailable');
      return '<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">' +
        '<mc:Choice Requires="m">' + choice + '</mc:Choice>' +
        '<mc:Fallback>' + shape + '</mc:Fallback></mc:AlternateContent>';
    }));
    expect(slide.querySelectorAll('math mfrac')).toHaveLength(1);
    expect(slide.textContent).toContain('Intro27After');
    const formula = slide.querySelector('math')!;
    expect(getComputedStyle(slide.closest('.pptx-preview-slide-wrapper')!).color).toBe('rgb(0, 0, 0)');
    expect(getComputedStyle(formula.previousElementSibling!).color).toBe('rgb(19, 87, 155)');
    expect(formula.getAttribute('style')).toContain('rgb(19, 87, 155)');
    expect(slide.textContent?.match(/Final/g)).toHaveLength(1);
    expect(slide.textContent).not.toContain('Unavailable');
  });

  it('preserves small nested group coordinates until the parent scale has been applied', async () => {
    const slide = await sample(page => {
      page.addText('Nested', { x: 0, y: 0, w: 1, h: 1 });
    }, xml => {
      function group(id: number, offset: number, extent: number, child: number, inner: string) {
        return `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${id}" name="Group"/><p:cNvGrpSpPr/><p:nvPr/>` +
          `</p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="${offset}" y="${offset}"/>` +
          `<a:ext cx="${extent}" cy="${extent}"/><a:chOff x="0" y="0"/>` +
          `<a:chExt cx="${child}" cy="${child}"/></a:xfrm></p:grpSpPr>${inner}</p:grpSp>`;
      }
      return xml.replace(/<p:sp>[\s\S]*?<\/p:sp>/, shape =>
        group(10, 0, 1828800, 1000, group(11, 250, 500, 914400, shape)));
    });
    const outer = slide.querySelector<HTMLElement>('.group')!;
    const inner = outer.querySelector<HTMLElement>('.group')!;
    const width = parseFloat(outer.style.width);
    expect(width).toBeGreaterThan(0);
    expect(parseFloat(inner.style.left)).toBeCloseTo(width / 4);
    expect(parseFloat(inner.style.width)).toBeCloseTo(width / 2);
    expect(inner.textContent).toContain('Nested');
  });

  it('does not double-apply margins or padding to cells sized by the slide grid', async () => {
    const slide = await sample(page => {
      page.addTable([[{ text: 'A' }, { text: 'B' }], [{ text: '1' }, { text: '2' }]], {
        x: 1, y: 1, w: 6, h: 1, rowH: 0.5, margin: 0.1,
      });
    });
    const table = slide.querySelector('table')!;
    expect(table.querySelectorAll('td')).toHaveLength(4);
    expect(getComputedStyle(table).marginTop).toBe('0px');
    const cell = table.querySelector('td')!;
    expect(getComputedStyle(cell).paddingTop).toBe('0px');
    expect(parseFloat(getComputedStyle(cell.querySelector('.text-wrapper')!).paddingTop)).toBeGreaterThan(0);
  });

  it('keeps bars visible without a series palette and the legend background transparent', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      measureText: (text: string) => ({ width: text.length * 7 }),
    } as unknown as CanvasRenderingContext2D);
    const slide = await sample((page, deck) => {
      page.addChart(deck.ChartType.bar, [
        { name: 'Example', labels: ['A', 'B'], values: [7, 2] },
      ], { x: 1, y: 1, w: 6, h: 3, showLegend: true, showTitle: true, title: 'Activity' });
    }, xml => xml.replace(/<c:spPr>[\s\S]*?<\/c:spPr>/g, ''), 'ppt/charts/chart1.xml');
    const paths = Array.from(slide.querySelectorAll<SVGPathElement>('.chart-node svg path'));
    const colored = paths.filter(path => {
      const fill = path.getAttribute('fill');
      return fill && fill !== 'none' && fill !== '#000' && fill !== '#fff';
    });
    expect(colored.length).toBeGreaterThanOrEqual(2);
    expect(paths.some(path => path.style.fillOpacity === '0')).toBe(true);
  });

  it('renders embedded scatter values into the sanitized SVG snapshot', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      measureText: (text: string) => ({ width: text.length * 7 }),
    } as unknown as CanvasRenderingContext2D);
    const slide = await sample((page, deck) => {
      page.addChart(deck.ChartType.scatter, [
        { name: 'X', values: [1, 7, 11] }, { name: 'Y', values: [3, 8, 4] },
      ], { x: 1, y: 1, w: 6, h: 3 });
    });
    expect(slide.querySelectorAll('.chart-node svg path[transform]').length).toBeGreaterThanOrEqual(3);
    expect(slide.querySelectorAll('.chart-node svg text').length).toBeGreaterThan(1);
  });
});

describe('paged presentation preview', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads bounded ranges and rejects changed lengths or whole-file replies without buffering them', async () => {
    const signal = new AbortController().signal;
    const chunk = 512 * 1024;
    const length = 120 * 1024 * 1024;
    const range = (start: number, end: number, size: number) => new Response(new Uint8Array(end - start + 1), {
      status: 206, headers: {
        'Content-Range': 'bytes ' + start + '-' + end + '/' + size, 'Content-Length': String(end - start + 1),
      },
    });
    const full = new Response(null);
    const buffer = vi.spyOn(full, 'arrayBuffer');
    const fetchRange = vi.fn()
      .mockResolvedValueOnce(new Response(null, { headers: { 'Content-Length': String(length) } }))
      .mockResolvedValueOnce(range(1, chunk, length))
      .mockResolvedValueOnce(range(chunk + 1, chunk + 2, length))
      .mockResolvedValueOnce(range(0, 3, length + 1))
      .mockResolvedValueOnce(full);
    vi.stubGlobal('fetch', fetchRange);
    const source = await desktopSlideSource({ path: 'lecture.pptx' }, signal);
    expect((await source.read(1, chunk + 2)).length).toBe(chunk + 2);
    expect(fetchRange.mock.calls.slice(1).map(([, init]) => init.headers.Range))
      .toEqual(['bytes=1-524288', 'bytes=524289-524290']);
    await expect(source.read(0, 4)).rejects.toThrow('Invalid presentation range');
    await expect(source.read(0, 4)).rejects.toThrow('Invalid presentation range');
    expect(buffer).not.toHaveBeenCalled();
    await expect(source.read(0, length)).rejects.toThrow('Invalid slide range');
    expect(fetchRange).toHaveBeenCalledTimes(5);
  });

  it('interrupts a stalled slide range without closing the document', async () => {
    const zip = new JSZip();
    zip.file('ppt/slides/slide1.xml', '<sld/>');
    zip.file('ppt/slides/slide2.xml', '<sld/>');
    const data = await zip.generateAsync({ type: 'uint8array' });
    const document = new AbortController();
    const page = new AbortController();
    let stalled = false;
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      if (init.method === 'HEAD') return new Response(null, { headers: { 'Content-Length': String(data.length) } });
      if (stalled) {
        expect(init.signal).toBe(page.signal);
        return new Promise<Response>((_, reject) => {
          init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
        });
      }
      const span = (init.headers as Record<string, string>).Range.slice(6);
      const [start, end] = span.split('-').map(Number);
      return new Response(data.slice(start, end + 1), { status: 206, headers: {
        'Content-Range': 'bytes ' + span + '/' + data.length,
        'Content-Length': String(end - start + 1),
      } });
    });
    const bytes = await desktopSlideSource({ fileId: 'file_lecture' }, document.signal);
    const archive = await openSlideArchive(bytes, () => true);
    stalled = true;
    const first = archive!.page(0, () => !page.signal.aborted, page.signal);
    page.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    stalled = false;
    expect(await archive!.page(1, () => true)).toBeDefined();
    expect(document.signal.aborted).toBe(false);
  });

  it.each(['inline', 'asset', 'filestream'])('loads pages in order and releases offscreen formulas via %s', async protocol => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      measureText: (text: string) => ({ width: text.length * 7 }),
    } as unknown as CanvasRenderingContext2D);
    const deck = new PptxGenJS();
    for (let page = 1; page <= 12; page++) {
      const slide = deck.addSlide();
      slide.addText('Page ' + page, { x: 1, y: 1, w: 6, h: 1 });
      if (page === 12) {
        slide.addChart(deck.ChartType.bar, [
          { name: 'Example', labels: ['A', 'B'], values: [7, 2] },
        ], { x: 1, y: 2, w: 6, h: 3 });
      }
    }
    const zip = await JSZip.loadAsync(await deck.write({ outputType: 'arraybuffer' }) as ArrayBuffer);
    const path = 'ppt/slides/slide12.xml';
    zip.file(path, (await zip.file(path)!.async('string')).replace('</a:r>',
      `</a:r><m:oMath xmlns:m="${OFFICE_MATH}"><m:f>` +
      '<m:num><m:r><m:t>2</m:t></m:r></m:num><m:den><m:r><m:t>7</m:t></m:r></m:den></m:f></m:oMath>'));
    const presentation = await zip.file('ppt/presentation.xml')!.async('string');
    zip.file('ppt/presentation.xml', presentation.replace(/<p:sldIdLst>(.*?)<\/p:sldIdLst>/,
      (_, list: string) => '<p:sldIdLst>' + list.match(/<p:sldId .*?\/>/g)!.reverse().join('') + '</p:sldIdLst>'));
    let scroll: (entries: Partial<IntersectionObserverEntry>[]) => void;
    const disconnect = vi.fn();
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: typeof scroll, options: IntersectionObserverInit) {
        if (options?.rootMargin && options.root) scroll = callback;
      }
      observe() {}
      disconnect = disconnect;
    });
    const data = await zip.generateAsync({ type: 'uint8array' });
    const signals: AbortSignal[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      expect(url).toBe(protocol + '://localhost/lecture');
      signals.push(init.signal!);
      if (init.method === 'HEAD') return new Response(null, { headers: { 'Content-Length': String(data.length) } });
      const span = (init.headers as Record<string, string>).Range.slice(6);
      const [start, end] = span.split('-').map(Number);
      return new Response(data.slice(start, end + 1), { status: 206, headers: {
        'Content-Range': 'bytes ' + span + '/' + data.length,
        'Content-Length': String(end - start + 1),
      } });
    });
    const source = protocol === 'asset' ? { path: 'lecture.pptx' }
      : protocol === 'filestream' ? { fileId: 'file_lecture' } : undefined;
    const { container, unmount } = render(<PptxPreview fileName="lecture.pptx" slideSource={source}
      base64Content={source ? '' : Buffer.from(data).toString('base64')} />);
    await waitFor(() => expect(container.querySelector('math mfrac')).toBeTruthy());
    const pages = container.querySelectorAll('.pptx-preview-slide-wrapper');
    expect(pages).toHaveLength(12);
    expect(pages[0].textContent).toContain('Page 1227');
    expect(pages[0].querySelector('.chart-node svg path')).toBeTruthy();
    expect(container.querySelectorAll('.slide-wrapper')).toHaveLength(1);
    expect(container.querySelector('.pptx-fallback-slide')).toBeNull();
    scroll!([{ target: pages[0], isIntersecting: false }, { target: pages[9], isIntersecting: true }]);
    await waitFor(() => expect(pages[9].textContent).toBe('Page 3'));
    expect(pages[0].childNodes).toHaveLength(0);
    expect(container.querySelectorAll('.slide-wrapper')).toHaveLength(1);
    scroll!([{ target: pages[9], isIntersecting: false }, { target: pages[0], isIntersecting: true }]);
    await waitFor(() => expect(pages[0].querySelector('.chart-node svg path')).toBeTruthy());
    expect(pages[0].querySelector('math mfrac')).toBeTruthy();
    expect(pages[9].childNodes).toHaveLength(0);
    unmount();
    expect(disconnect).toHaveBeenCalled();
    expect(signals.length > 1).toBe(Boolean(source));
    expect(signals.every(signal => signal.aborted)).toBe(true);
    scroll!([{ target: pages[0], isIntersecting: true }]);
    expect(pages[0].getAttribute('aria-busy')).toBeNull();
  });
});
