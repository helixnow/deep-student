import { Blob as NodeBlob } from 'node:buffer';
import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CanvasExportLayout, MindMapDocument, MindMapNode } from '../../types';
import { exportBranchPng } from '../branchPngExport';

vi.mock('../sotaIoFormats', () => ({
  exportToPureVectorSvg: ({ root }: MindMapDocument) => root.children[0]!.note,
}));

function svg(width = 110, height = 40, extra = '') {
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height +
    '" viewBox="0 0 ' + width + ' ' + height + '">' + extra + '</svg>';
}

function setup(count: number, content: (index: number) => string = () => svg()) {
  const children: MindMapNode[] = Array.from({ length: count }, (_, i) => ({
    id: 'n' + i, text: '主题' + i, note: content(i), children: [],
  }));
  const root: MindMapNode = { id: 'root', text: '根', children };
  const doc: MindMapDocument = { version: '1.0', root, meta: { createdAt: '2026-01-01' } };
  const layout: CanvasExportLayout = {
    root, direction: 'right', styleId: 'colorful', edgeType: 'curved', nodes: [], edges: [],
    bounds: { minX: 0, minY: 0, maxX: 1, maxY: 1, width: 1, height: 1 },
  };
  const pages: string[] = [];
  const revoke = vi.fn();
  const draw = vi.fn();
  let current: Blob;
  vi.stubGlobal('Blob', NodeBlob);
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL(blob: Blob) { current = blob; return 'blob:test'; }
    static revokeObjectURL = revoke;
  });
  vi.stubGlobal('Image', class {
    naturalWidth = 0;
    naturalHeight = 0;
    async decode() {
      const xml = await current.text();
      pages.push(xml);
      const page = new DOMParser().parseFromString(xml, 'image/svg+xml').documentElement;
      this.naturalWidth = Number(page.getAttribute('width'));
      this.naturalHeight = Number(page.getAttribute('height'));
    }
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockReturnValue({ drawImage: draw, clearRect: vi.fn() } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(cb => cb(new Blob(['png'])));
  return { doc, options: { layout, scale: 2, wholeSvg: new Blob(['whole']) }, pages, revoke, draw };
}

describe('branch PNG batching', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('requests a readback canvas for repeated Android PNG snapshots', async () => {
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'android' });
    const { doc, options } = setup(18);
    await exportBranchPng(doc, options);
    expect(HTMLCanvasElement.prototype.getContext).toHaveBeenCalledWith('2d', { willReadFrequently: true });
  });

  it('decodes adjacent branches together and crops each original viewBox in document order', async () => {
    const { doc, options, pages, draw, revoke } = setup(19, i => i === 1 ? svg(150, 60) : svg());
    const zip = await JSZip.loadAsync(await exportBranchPng(doc, options));
    expect(Object.keys(zip.files)).toHaveLength(20);
    expect(pages).toHaveLength(3);
    expect(revoke).toHaveBeenCalledTimes(pages.length);
    expect(pages[1]).toContain('<svg y="60"');
    expect(draw.mock.calls[1]?.slice(1)).toEqual([0, 0, 150, 60, 0, 0, 300, 120]);
    expect(draw.mock.calls[2]?.slice(1)).toEqual([0, 60, 110, 40, 0, 0, 220, 80]);
    expect(draw.mock.calls[17]?.slice(1)).toEqual([0, 0, 110, 40, 0, 0, 220, 80]);
  });

  it('isolates shared identifiers, embedded fonts and images and preserves oversized SVGs', async () => {
    const special = new Map([
      [2, svg(100, 80, '<defs><marker id="arrow"/></defs>')],
      [5, svg(110, 50, '<style>@font-face {font-family: example}</style>')],
      [8, svg(120, 55, '<image href="data:image/png;base64,AAA="/>')],
      [11, svg(8193, 80)],
    ]);
    const { doc, options, pages } = setup(20, i => special.get(i) ?? svg());
    const zip = await JSZip.loadAsync(await exportBranchPng(doc, options));
    for (const source of special.values()) expect(pages).toContain(source);
    expect(await zip.file('012-主题11.svg')!.async('string')).toBe(special.get(11));
    expect(zip.file('013-主题12.png')).not.toBeNull();
  });

  it.each([[1024, 512, 4], [128, 1400, 2]])('bounds decoded sheets for %i × %i tiles at 2x', async (w, h, perPage) => {
    const { doc, options, pages } = setup(17, () => svg(w, h));
    await exportBranchPng(doc, options);
    expect(pages).toHaveLength(1 + 16 / perPage);
    expect(pages[1]).toContain('height="' + (h * perPage) + '"');
  });

  it('releases the active sheet and schedules no more PNGs after cancellation', async () => {
    const { doc, options, pages, draw, revoke } = setup(32);
    await expect(exportBranchPng(doc, options, done => done < 2)).rejects.toMatchObject({ name: 'AbortError' });
    expect(draw).toHaveBeenCalledTimes(5);
    expect(pages).toHaveLength(2);
    expect(revoke).toHaveBeenCalledTimes(2);
  });

  it('reserves the whole SVG before the ZIP64 entry-count sentinel', async () => {
    const { doc, options, pages } = setup(1);
    doc.root.children.length = 65534;
    await expect(exportBranchPng(doc, options)).rejects.toThrow('Too many branches');
    expect(pages).toHaveLength(0);
  });
});
