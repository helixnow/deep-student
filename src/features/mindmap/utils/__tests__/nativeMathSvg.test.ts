import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MindMapDocument, MindMapNode } from '../../types';
import { nativeMathSvg } from '../nativeMathSvg';
import { renderLatexToHtml } from '../renderLatex';
import { exportToPureVectorSvg } from '../sotaIoFormats';

const fonts = vi.hoisted(() => ({
  nativeMathFonts: vi.fn(async (names: ReadonlySet<string>): Promise<readonly string[] | undefined> =>
    Object.freeze([...names].map(name => `<style>@font-face{font-family:${name}}</style>`))),
}));
vi.mock('../nativeMathFonts', () => fonts);

const node: MindMapNode = { id: 'n', text: '题 $x^2$', children: [] };
const doc: MindMapDocument = {
  version: '1.0', meta: { createdAt: '2026-12-07T00:00:00Z' },
  root: { id: 'r', text: '中心', children: [node, { ...node, id: 'm' }] },
};

describe('native math SVG export', () => {
  let cell: HTMLElement;
  beforeEach(() => {
    cell = document.createElement('div');
    cell.innerHTML = `<div data-node-chrome="underline"><span class="mm-node-text">题 &lt;x&gt;&amp;<span class="katex"><span class="katex-mathml">hidden</span><span class="katex-html"><span class="mord mathnormal">x</span><span class="mord mtight">2</span></span></span></span></div>`;
    const computed = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation(element => {
      const italic = element.classList.contains('mathnormal');
      const plainImage = element.matches('img, button');
      const color = element.matches('[style*="color"]') ? computed(element) : undefined;
      const size = element.matches('.small-op') ? 1 : element.matches('.large-op') ? 2 :
        element.matches('.delimsizing.size3') ? 3 : element.matches('.delimsizing.size4') ? 4 : 0;
      return {
        direction: 'ltr', visibility: 'visible', textDecorationLine: 'none', opacity: '1',
        fontFamily: size ? `KaTeX_Size${size}` : italic ? 'KaTeX_Math' :
          element.closest('.katex-html') ? 'KaTeX_Main, serif' : 'sans-serif',
        fontSize: element.matches('.mtight') ? '10px' : '14px',
        fontStyle: italic ? 'italic' : 'normal', fontWeight: element.matches('.mathbf') ? '700' : '400',
        color: color?.color ?? 'rgb(240, 241, 242)',
        borderBottomWidth: '1px', borderBottomStyle: 'solid', borderBottomColor: 'black',
        borderTopWidth: '0px', borderLeftWidth: '0px', borderRightWidth: '0px',
        fill: 'grey', stroke: 'none', strokeWidth: '1px', strokeLinecap: 'butt', strokeLinejoin: 'miter',
        transform: 'none',
        backgroundColor: color?.backgroundColor || (plainImage ? 'rgba(0, 0, 0, 0)' : 'white'),
        borderTopLeftRadius: '0px', boxShadow: 'none', backgroundImage: color?.backgroundImage || 'none',
        borderWidth: '0px', padding: '0px', borderRadius: element.getAttribute('data-radius') ?? '0px',
        filter: 'none', maskImage: element.getAttribute('data-mask') ?? 'none', clipPath: 'none',
        mixBlendMode: 'normal', objectFit: 'contain', objectPosition: '50% 50%',
      } as CSSStyleDeclaration;
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return new DOMRect(10, 20, 90, this === cell ? 36 : 31);
    });
    let current: Node;
    vi.spyOn(document, 'createRange').mockReturnValue({
      selectNodeContents(run: Node) { current = run; },
      getBoundingClientRect: () => new DOMRect(24, current.textContent === '2' ? 23 : 29, 7, 12),
    } as Range);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      measureText: () => ({ fontBoundingBoxAscent: 9, fontBoundingBoxDescent: 3 }),
    } as unknown as CanvasRenderingContext2D);
  });
  afterEach(() => {
    cell.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('uses the physical baseline on fractional-density screens and rejects multiline or mismatched text', async () => {
    const ratio = 2.625;
    vi.stubGlobal('devicePixelRatio', ratio);
    const rect = new DOMRect(24, 29, 12, 14.476192474365234);
    let lines = [rect];
    vi.mocked(document.createRange).mockReturnValue({
      selectNodeContents() {},
      getBoundingClientRect: () => rect,
      getClientRects: () => lines,
    } as unknown as Range);
    const ctx = {
      font: '',
      measureText() {
        return / (36\.75|26\.25)px /.test(this.font)
          ? { fontBoundingBoxAscent: 29, fontBoundingBoxDescent: 9 }
          : { fontBoundingBoxAscent: 10, fontBoundingBoxDescent: 4 };
      },
    };
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    const result = await nativeMathSvg(cell, node);
    expect(result?.markup).toContain(`y="${9 + 29 / ratio}"`);
    lines = [rect, new DOMRect(24, 36, 8, 7)];
    expect(await nativeMathSvg(cell, node)).toBeUndefined();
    lines = [rect];
    vi.stubGlobal('devicePixelRatio', 2);
    expect(await nativeMathSvg(cell, node)).toBeUndefined();
  });

  it('uses measured baselines and theme colors, escapes labels and shares fonts across nodes', async () => {
    const vector = await nativeMathSvg(cell, node);
    expect(vector).toBeDefined();
    const svg = exportToPureVectorSvg(doc, { nodeVectors: new Map([['n', vector!], ['m', vector!]]) });
    const xml = new DOMParser().parseFromString(svg, 'image/svg+xml');
    expect(xml.querySelector('parsererror, image, foreignObject')).toBeNull();
    expect(Array.from(xml.querySelectorAll('style'), el => el.textContent))
      .toEqual(['@font-face{font-family:MMMath}', '@font-face{font-family:MMMain}']);
    const g = xml.querySelector('[data-node-id="n"]')!;
    expect(g.textContent).toBe('题 <x>&x2');
    expect(g.querySelector('line')?.getAttribute('y1')).toBe('36');
    expect(g.querySelector('[font-family="MMMath"]')?.getAttribute('y')).toBe('18');
    expect(g.querySelector('[font-family="MMMain"]')?.getAttribute('y')).toBe('12');
    expect(g.querySelector('text')?.getAttribute('fill')).toBe('rgb(240, 241, 242)');
    expect(Object.isFrozen(vector)).toBe(true);
    expect(exportToPureVectorSvg(doc, {
      nodeVectors: new Map([['n', { ...vector!, markup: '<script/>', fonts: ['<script/>'] }]]),
    })).toBe(exportToPureVectorSvg(doc));
  });

  it('keeps unsupported shapes, unavailable fonts, and decorated nodes on the screenshot path', async () => {
    expect(await nativeMathSvg(cell, { ...node, progress: 0 })).toBeUndefined();
    expect(await nativeMathSvg(cell, { ...node, style: { showCheckbox: true } })).toBeUndefined();
    const glyph = cell.querySelector('.mathnormal')!;
    glyph.classList.add('overline-line');
    expect(await nativeMathSvg(cell, node)).toBeUndefined();
    glyph.classList.remove('overline-line');
    fonts.nativeMathFonts.mockResolvedValueOnce(undefined);
    expect(await nativeMathSvg(cell, node)).toBeUndefined();
  });

  it('recreates each fractional rule and over/underline at its own measured position', async () => {
    const text = String.raw`分数 $\overline{\frac{x}{1+\frac{a}{\underline{b}}}}$`;
    cell.querySelector('.mm-node-text')!.innerHTML = renderLatexToHtml(text)!;
    const lines = cell.querySelectorAll('.frac-line, .overline-line, .underline-line');
    expect(lines).toHaveLength(4);
    lines.forEach((line, i) => vi.spyOn(line, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(14 + i, 24 + i * 5, 9.5 + i, 1)));
    const vector = await nativeMathSvg(cell, { ...node, text });
    const xml = new DOMParser().parseFromString(vector!.markup, 'image/svg+xml');
    const bars = xml.querySelectorAll('rect[fill="black"]');
    expect(bars).toHaveLength(4);
    bars.forEach((bar, i) => {
      expect(['x', 'y', 'width', 'height'].map(key => Number(bar.getAttribute(key))))
        .toEqual([4 + i, 4 + i * 5, 9.5 + i, 1]);
    });
  });

  it('includes only the fonts used by the exported branch, even when an operator uses a new size', async () => {
    const title = cell.querySelector('.mm-node-text')!;
    title.innerHTML = renderLatexToHtml(String.raw`矩阵 $\begin{pmatrix}a&b\\c&d\end{pmatrix}$`)!;
    const matrix = await nativeMathSvg(cell, node);
    title.innerHTML = renderLatexToHtml(String.raw`积分 $\int_0^1 x dx$`)!;
    const integral = await nativeMathSvg(cell, node);
    expect(matrix).toBeDefined();
    expect(integral).toBeDefined();
    const nodeVectors = new Map([['n', matrix!], ['m', integral!]]);
    const svg = exportToPureVectorSvg(doc, { nodeVectors });
    expect(svg.match(/@font-face/g)).toHaveLength(4);
    expect(svg).toContain('font-family:MMSize3');
    expect(svg).toContain('font-family:MMSize1');
    const branch = exportToPureVectorSvg({ ...doc, root: { ...doc.root, children: [node] } }, { nodeVectors });
    expect(branch).toContain('font-family:MMSize3');
    expect(branch).not.toContain('font-family:MMSize1');
  });

  it.each([
    String.raw`$\sqrt{1+\sqrt{x}}$`, String.raw`$\sqrt{x}+\sqrt{y}$`,
    String.raw`$\begin{vmatrix}a&b\\c&d\end{vmatrix}$`,
  ])('retains both verified paths in %s and rejects a missing path', async text => {
    cell.querySelector('.mm-node-text')!.innerHTML = renderLatexToHtml(text)!;
    const paths = cell.querySelectorAll('.katex-html svg');
    expect(paths).toHaveLength(2);
    paths.forEach(svg => vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 90, 31)));
    const vector = await nativeMathSvg(cell, { ...node, text });
    expect(vector?.markup.match(/<path /g)).toHaveLength(2);
    paths[0].remove();
    expect(await nativeMathSvg(cell, { ...node, text })).toBeUndefined();
  });

  it.each([
    String.raw`$\colorbox{red}{x}$`, String.raw`$\boldsymbol{x}$`, String.raw`$\vec{x}$`,
    String.raw`$\boxed{x}$`, String.raw`$\begin{array}{c|c}a&b\\c&d\end{array}$`,
  ])('uses the screenshot path for unsupported geometry or fonts in %s', async text => {
    cell.querySelector('.mm-node-text')!.innerHTML = renderLatexToHtml(text)!;
    expect(await nativeMathSvg(cell, { ...node, text })).toBeUndefined();
  });

  it('preserves the verified KaTeX Main bold glyph and rejects unavailable bold fonts', async () => {
    const text = String.raw`粗体 $\mathbf{x}$`;
    cell.querySelector('.mm-node-text')!.innerHTML = renderLatexToHtml(text)!;
    const vector = await nativeMathSvg(cell, { ...node, text });
    const xml = new DOMParser().parseFromString(vector!.markup, 'image/svg+xml');
    expect(xml.querySelector('text[font-family="MMMainBold"][font-weight="700"]')?.textContent).toBe('x');
    expect(vector?.fonts).toEqual(['<style>@font-face{font-family:MMMainBold}</style>']);
    fonts.nativeMathFonts.mockResolvedValueOnce(undefined);
    expect(await nativeMathSvg(cell, { ...node, text })).toBeUndefined();
  });

  it('exports explicit opaque RGB alone, without accepting arbitrary paint or backgrounds', async () => {
    // jsdom 只会为已挂载的元素刷新 getComputedStyle 缓存，导出时节点也处于挂载状态。
    document.body.appendChild(cell);
    const text = String.raw`颜色 $\color{red}{x}$`;
    cell.querySelector('.mm-node-text')!.innerHTML = renderLatexToHtml(text)!;
    const vector = await nativeMathSvg(cell, { ...node, text });
    const xml = new DOMParser().parseFromString(vector!.markup, 'image/svg+xml');
    expect(xml.querySelector('text[fill="rgb(255, 0, 0)"]')?.textContent).toBe('x');
    expect(xml.querySelector('[style]')).toBeNull();
    const glyph = cell.querySelector('.katex-html .mathnormal')!;
    for (const value of [
      'color: rgba(255, 0, 0, .5)', 'color: url(#paint)', 'color: red; background-color: blue',
      'color: red; background-image: url(https://example.com/image.png)',
    ]) {
      glyph.setAttribute('style', value);
      expect(await nativeMathSvg(cell, { ...node, text })).toBeUndefined();
    }
  });

  it('rebuilds simple resource icons without copying event handlers or links', async () => {
    cell.querySelector('.katex')!.remove();
    cell.firstElementChild!.insertAdjacentHTML('beforeend',
      '<div class="group/ref"><svg viewBox="0 0 48 48"><path d="M0 0H4" onclick="bad()"/></svg><span>参考</span></div>');
    const ref = { ...node, refs: [{ name: '参考', type: 'note', sourceId: 'note1' }] };
    const vector = await nativeMathSvg(cell, ref);
    expect(vector?.markup).toContain('M0 0H4');
    expect(vector?.markup).toContain('参考');
    expect(vector?.markup).not.toContain('onclick');
    expect(vector?.fonts).toBeUndefined();
    cell.querySelector('svg')!.appendChild(document.createElementNS('http://www.w3.org/2000/svg', 'use'));
    expect(await nativeMathSvg(cell, ref)).toBeUndefined();
  });

  it('clips a single radical to its original viewport without copying SVG events or links', async () => {
    const span = cell.querySelector('.katex-html')!;
    span.innerHTML = `<span class="mord sqrt"><span class="svg-align"><span class="mord mathnormal">x</span></span><span class="hide-tail"><svg width="400em" viewBox="0 0 400000 1080" preserveAspectRatio="xMinYMin slice" onload="bad()"><path d="M0 900L800 80H400000" href="#bad"/></svg></span></span>`;
    const svg = span.querySelector('svg')!;
    const clip = new DOMRect(31, 24, 22.5, 16.5);
    vi.spyOn(span.querySelector('.hide-tail')!, 'getBoundingClientRect').mockReturnValue(clip);
    vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue(clip);
    const vector = await nativeMathSvg(cell, { ...node, text: String.raw`$\sqrt{x}$` });
    expect(vector).toBeDefined();
    const xml = new DOMParser().parseFromString(vector!.markup, 'image/svg+xml');
    const slice = xml.querySelector('svg[preserveAspectRatio="xMinYMin slice"][overflow="hidden"]')!;
    expect(['x', 'y', 'width', 'height'].map(key => slice.getAttribute(key))).toEqual(['21', '4', '22.5', '16.5']);
    expect(slice.getAttribute('viewBox')).toBe('0 0 400000 1080');
    expect(slice.querySelector('path')?.getAttribute('d')).toBe('M0 900L800 80H400000');
    expect(vector!.markup).not.toMatch(/onload|href|400em/);

    svg.setAttribute('preserveAspectRatio', 'none');
    expect(await nativeMathSvg(cell, node)).toBeUndefined();
    svg.setAttribute('preserveAspectRatio', 'xMinYMin slice');
    span.appendChild(span.firstElementChild!.cloneNode(true));
    expect(await nativeMathSvg(cell, node)).toBeUndefined();
  });

  it('keeps decoded PNG bytes in the measured image box and falls back for altered presentation or source', async () => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const source = { ...node, text: '图', images: [{ src: png }] };
    cell.querySelector('.mm-node-text')!.textContent = '图';
    cell.firstElementChild!.insertAdjacentHTML('afterbegin',
      '<div data-testid="mm-node-images"><button><img></button></div>');
    const image = cell.querySelector('img')!;
    const button = cell.querySelector('button')!;
    vi.spyOn(image, 'currentSrc', 'get').mockReturnValue(png);
    vi.spyOn(image, 'complete', 'get').mockReturnValue(true);
    const width = vi.spyOn(image, 'naturalWidth', 'get').mockReturnValue(240);
    vi.spyOn(image, 'naturalHeight', 'get').mockReturnValue(116);
    const box = new DOMRect(14, 21, 60, 29);
    vi.spyOn(image, 'getBoundingClientRect').mockReturnValue(box);
    const frame = vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(box);
    const vector = await nativeMathSvg(cell, source);
    expect(vector).toBeDefined();
    const xml = new DOMParser().parseFromString(vector!.markup, 'image/svg+xml');
    const embedded = xml.querySelector('image')!;
    expect(embedded.getAttribute('href')).toBe(png);
    expect(embedded.getAttribute('preserveAspectRatio')).toBe('xMidYMid meet');
    expect(['x', 'y', 'width', 'height'].map(key => embedded.getAttribute(key))).toEqual(['4', '1', '60', '29']);
    expect(vector!.markup).not.toContain('button');

    for (const src of ['https://example.com/image.png', 'data:image/svg+xml;base64,AA==', png + 'A']) {
      expect(await nativeMathSvg(cell, { ...source, images: [{ src }] })).toBeUndefined();
    }
    button.dataset.radius = '5px';
    expect(await nativeMathSvg(cell, source)).toBeUndefined();
    button.dataset.radius = '0px';
    image.dataset.mask = 'linear-gradient(white, transparent)';
    expect(await nativeMathSvg(cell, source)).toBeUndefined();
    image.dataset.mask = 'none';
    frame.mockReturnValueOnce(new DOMRect(14, 21, 59, 29));
    expect(await nativeMathSvg(cell, source)).toBeUndefined();
    width.mockReturnValue(4096);
    expect(await nativeMathSvg(cell, source)).toBeUndefined();
  });
});
