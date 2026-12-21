import { Blob as NodeBlob, Buffer } from 'node:buffer';
import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_LAYOUT_CONFIG, getBranchColor } from '../../constants';
import { TreeLayoutEngine } from '../../layouts/mindmap/TreeLayoutEngine';
import type { CanvasExportLayout, MindMapDocument, MindMapNode } from '../../types';
import { branchPngSize, exportBranchPng, renderBranchSvg } from '../branchPngExport';

function fixture() {
  const root: MindMapNode = {
    id: 'focus', text: '当前主题', children: [
      { id: 'one', text: '../同名:\n', children: [] },
      { id: 'two', text: '同名', children: [
        { id: 'rich', text: '公式', children: [] },
        { id: 'folded', text: '折叠', collapsed: true, children: [
          { id: 'hidden', text: '不可见', children: [] },
        ] },
      ] },
    ],
  };
  const doc: MindMapDocument = {
    version: '1.0', meta: { createdAt: '2026-01-01' },
    root: { id: 'outside', text: '文档根', children: [root] },
    associations: [
      { id: 'a1', source: 'two', target: 'folded', label: '内部关联' },
      { id: 'a2', source: 'one', target: 'two', label: '跨分支关联' },
    ],
    summaries: [
      { id: 'brace', parentId: 'two', startChildId: 'rich', endChildId: 'folded', label: '本支总结' },
    ],
  };
  const layout: CanvasExportLayout = {
    ...new TreeLayoutEngine().calculate(root, DEFAULT_LAYOUT_CONFIG, 'right'),
    root, direction: 'right', config: DEFAULT_LAYOUT_CONFIG, styleId: 'colorful', edgeType: 'curved',
  };
  const options = { layout, layoutId: 'tree', scale: 2, backgroundColor: '#123456' };
  return { doc, root, options };
}

function browserMocks(size?: { width: number; height: number }) {
  const draw = vi.fn();
  const decode = vi.fn().mockResolvedValue(undefined);
  const revoke = vi.fn();
  vi.stubGlobal('Blob', NodeBlob);
  vi.stubGlobal('Image', class {
    naturalWidth = size?.width ?? 600;
    get naturalHeight() { return size?.height ?? (decode.mock.calls.length === 2 ? 9000 : 200); }
    decode = decode;
  });
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:branch');
    static revokeObjectURL = revoke;
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockReturnValue({ drawImage: draw, clearRect: vi.fn() } as unknown as CanvasRenderingContext2D);
  const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob')
    .mockImplementation(callback => callback(new Blob(['png'])));
  return { draw, decode, revoke, encode };
}

describe('branch PNG export', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('uses matching preview and PNG sizes, falling back to SVG only below native size', () => {
    expect(branchPngSize(500, 320, 3)).toEqual({ width: 1500, height: 960 });
    expect(branchPngSize(4096, 512, 3)).toEqual({ width: 8192, height: 1024 });
    expect(branchPngSize(2048, 2048, 2)).toEqual({ width: 2896, height: 2896 });
    expect(branchPngSize(3000, 3000, 1)).toBeNull();
    expect(branchPngSize(8193, 210, 1)).toBeNull();
  });

  it('previews one branch without visiting siblings, preserving focus, color, rich heights and folds', () => {
    const { doc, root, options } = fixture();
    Object.defineProperty(root.children[0]!, 'children', { get: () => { throw new Error('visited sibling'); } });
    const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
    const svg = renderBranchSvg(doc, {
      ...options, nodeImages: new Map([['rich', image]]), nodeHeights: { rich: 137 },
    }, 1);
    const tree = new DOMParser().parseFromString(svg, 'image/svg+xml');
    const ids = Array.from(tree.querySelectorAll('[data-node-id]'), el => el.getAttribute('data-node-id'));
    expect(ids.sort()).toEqual(['focus', 'folded', 'rich', 'two']);
    expect(tree.querySelector('image')?.getAttribute('href')).toBe(image);
    expect(tree.querySelector('image')?.getAttribute('height')).toBe('137');
    expect(svg).toContain('#123456');
    const color = getBranchColor(1, 0, false);
    expect(tree.querySelector('[data-node-id="two"] rect')?.getAttribute('stroke')).toBe(color);
    expect(tree.querySelector(`[data-layer="edges"] path[stroke="${color}"]`)).not.toBeNull();
    expect(svg).toContain('内部关联');
    expect(svg).toContain('本支总结');
    expect(svg).not.toContain('跨分支关联');
    expect(root.children).toHaveLength(2);
  });

  it('uses safe ordered filenames, honors scale and retains oversized branches as complete SVGs', async () => {
    const { doc, options } = fixture();
    const { draw, revoke } = browserMocks();
    const archive = await JSZip.loadAsync(await exportBranchPng(doc, options));
    expect(Object.keys(archive.files)).toEqual(['mindmap.svg', '001-同名.png', '002-同名.svg']);
    expect(draw).toHaveBeenCalledWith(expect.anything(), 0, 0, 1200, 400);
    expect(revoke).toHaveBeenCalledTimes(2);
    const whole = await archive.file('mindmap.svg')!.async('string');
    const branch = await archive.file('002-同名.svg')!.async('string');
    expect(whole).toContain('跨分支关联');
    expect(whole).not.toContain('文档根');
    expect(branch).toContain('内部关联');
    expect(branch).toContain('本支总结');
    expect(branch).not.toContain('跨分支关联');
    expect(branch).not.toContain('不可见');
  });

  it('prevents empty output and revokes temporary URLs on encode failure', async () => {
    const { doc, options } = fixture();
    const { encode, revoke } = browserMocks();
    encode.mockImplementationOnce(callback => callback(new Blob([])));
    await expect(exportBranchPng(doc, options)).rejects.toThrow('Empty export file');
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it('streams Unicode filenames and mixed PNG/SVG branches without returning a duplicate archive', async () => {
    const { doc, options } = fixture();
    browserMocks();
    const chunks: Uint8Array[] = [];
    const result = await exportBranchPng(doc, options, undefined, {
      async write(chunk) { chunks.push(chunk); },
    });
    expect(result).toBeUndefined();
    const zip = await JSZip.loadAsync(Buffer.concat(chunks), { checkCRC32: true });
    expect(Object.keys(zip.files)).toEqual(['mindmap.svg', '001-同名.png', '002-同名.svg']);
    expect(await zip.file('001-同名.png')!.async('string')).toBe('png');
    expect(await zip.file('002-同名.svg')!.async('string')).toContain('内部关联');
  });

  it.each([
    { width: 500, height: 330, concurrent: 4 },
    { width: 2048, height: 2048, concurrent: 2 },
    { width: 4096, height: 2048, concurrent: 1 },
  ])('writes $width × $height PNGs in order when callbacks complete in reverse', async size => {
    const { doc, options, root } = fixture();
    root.children = Array.from({ length: 8 }, (_, i) => ({ id: `b${i}`, text: '分支', children: [] }));
    const { encode } = browserMocks(size);
    const waiting: (() => void)[] = [];
    let peak = 0;
    encode.mockImplementation(callback => {
      const index = encode.mock.calls.length;
      waiting.push(() => callback(new Blob([`image-${index}`])));
      peak = Math.max(peak, waiting.length);
      if (waiting.length === 1) {
        setTimeout(() => { while (waiting.length) waiting.pop()!(); }, 0);
      }
    });
    const archive = await JSZip.loadAsync(await exportBranchPng(doc, { ...options, scale: 1 }));
    expect(peak).toBe(size.concurrent);
    const names = root.children.map((_, i) => `00${i + 1}-分支.png`);
    expect(Object.keys(archive.files)).toEqual(['mindmap.svg', ...names]);
    for (const [index, name] of names.entries()) {
      expect(await archive.file(name)!.async('string')).toBe(`image-${index + 1}`);
    }
  });

  it('stops scheduling branches as soon as cancellation is observed with PNGs in flight', async () => {
    const { doc, options, root } = fixture();
    root.children = Array.from({ length: 10 }, (_, i) => ({ id: `b${i}`, text: '分支', children: [] }));
    const { decode, encode, revoke } = browserMocks({ width: 500, height: 330 });
    const waiting: BlobCallback[] = [];
    encode.mockImplementation(callback => {
      if (encode.mock.calls.length <= 2) callback(new Blob(['png']));
      else waiting.push(callback);
    });
    await expect(exportBranchPng(doc, options, done => done < 2)).rejects.toMatchObject({ name: 'AbortError' });
    expect(waiting).toHaveLength(3);
    expect(revoke).toHaveBeenCalledTimes(5);
    for (const callback of waiting) callback(null);
    expect(decode).toHaveBeenCalledTimes(5);
  });

  it('rejects a collapsed view root and stops before encoding when cancelled', async () => {
    const { doc, root, options } = fixture();
    const { decode } = browserMocks();
    await expect(exportBranchPng(doc, options, () => false)).rejects.toMatchObject({ name: 'AbortError' });
    root.collapsed = true;
    await expect(exportBranchPng(doc, options)).rejects.toThrow('No visible branches');
    expect(decode).not.toHaveBeenCalled();
  });

  it('can still cancel while the ZIP entries are being collected', async () => {
    const { doc, options } = fixture();
    browserMocks();
    let encodingComplete = false;
    const result = exportBranchPng(doc, options, (done, total) => {
      if (encodingComplete) return false;
      encodingComplete = done === total;
      return true;
    });
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  });
});
