import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SnapdomPlugin } from '@zumer/snapdom';
import { DEFAULT_LAYOUT_CONFIG } from '../../constants';
import { TreeLayoutEngine } from '../../layouts/mindmap/TreeLayoutEngine';
import { registerBuiltinStyles } from '../../styles';
import type { CanvasExportLayout, MindMapNode } from '../../types';
import { rasterizeRichNodes } from '../rasterizeRichNodes';
import * as native from '../nativeMathSvg';

const { toCanvas } = vi.hoisted(() => ({ toCanvas: vi.fn() }));
vi.mock('@zumer/snapdom', () => ({ snapdom: { toCanvas } }));

const root: MindMapNode = {
  id: 'root', text: '普通根', children: [
    { id: 'math', text: '$x^2$', children: [] },
    { id: 'plain', text: '普通节点', children: [] },
    { id: 'ref', text: '参考', refs: [{ type: 'note', sourceId: 'n1', name: '函数定义' }], children: [] },
    { id: 'note', text: '备注', note: '定义 $a_n=n^2$', children: [] },
  ],
};
const layout: CanvasExportLayout = {
  ...new TreeLayoutEngine().calculate(root, DEFAULT_LAYOUT_CONFIG, 'right'),
  root, styleId: 'dark', direction: 'right', edgeType: 'bezier',
};
const ids = ['math', 'ref', 'note'];

describe('rich node export batches', () => {
  beforeAll(registerBuiltinStyles);
  beforeEach(() => {
    // jsdom 不做排版和画布光栅化，节点、公式、主题和引用仍由真实组件生成。
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, 0, 100, this.classList.contains('react-flow__nodes') ? 80 : 40);
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,iVBORw0KGgo=');
    toCanvas.mockReset().mockResolvedValue({ width: 200, height: 160 });
  });
  afterEach(() => vi.restoreAllMocks());

  it('mounts only requested nodes and skips the hidden MathML copy without hiding visual math', async () => {
    const batches: string[][] = [];
    toCanvas.mockImplementation(async (atlas: HTMLElement, options: { exclude: string[]; plugins: SnapdomPlugin[] }) => {
      const cells = Array.from(atlas.querySelectorAll<HTMLElement>('.react-flow__node'));
      batches.push(cells.map(cell => cell.dataset.id!));
      const clone = atlas.cloneNode(true) as HTMLElement;
      clone.querySelectorAll(options.exclude.join(',')).forEach(node => node.remove());
      expect(options.plugins).toHaveLength(1);
      for (const plugin of options.plugins) await plugin.beforeRender?.({ element: atlas, clone });
      expect(clone.querySelector('.katex-mathml')).toBeNull();
      expect(clone.querySelector('.katex-html')!.textContent).toBe(atlas.querySelector('.katex-html')!.textContent);
      if (cells.some(cell => cell.dataset.id === 'ref')) expect(clone.textContent).toContain('函数定义');
      return { width: 200, height: 160 };
    });
    const measured = new Map<string, number>();
    const progress = vi.fn();
    const images = await rasterizeRichNodes(layout, ids, 2, (id, height) => measured.set(id, height), undefined, progress);
    expect(progress.mock.calls).toEqual([[2, 3], [3, 3]]);
    expect(batches).toEqual([['math', 'ref'], ['note']]);
    expect([...images.keys()]).toEqual(ids);
    expect([...measured.values()]).toEqual([40, 40, 40]);
    expect(document.querySelector('.mm-rich-export')).toBeNull();
  });

  it.each([
    [String.raw`$\frac{a}{b}$`, '.mfrac'],
    [String.raw`$\sqrt{x}$`, 'svg'],
    [String.raw`$\begin{matrix}a & b \\ c & d\end{matrix}$`, '.mtable'],
    [String.raw`$\overline{a}$`, '.overline-line'],
    [String.raw`$\underline{b}$`, '.underline-line'],
    [String.raw`$\color{red}{x}$`, '[style*=color]'],
    [String.raw`$\boxed{x}$`, '.fbox'],
    [String.raw`$\cancel{x}$`, 'svg'],
  ])('leaves complex formulas to the full screenshot path for %s', async (label, selector) => {
    const nodes = layout.nodes.map(node => node.id === 'math'
      ? { ...node, data: { ...node.data, label } }
      : node);
    toCanvas.mockImplementation((atlas: HTMLElement, options: { exclude: string[]; plugins: SnapdomPlugin[] }) => {
      expect(atlas.querySelector(`.katex-html ${selector}`)).not.toBeNull();
      expect(options.plugins).toHaveLength(0);
      expect(options.exclude).not.toContain('.katex-html');
      return Promise.resolve({ width: 200, height: 160 });
    });
    await rasterizeRichNodes({ ...layout, nodes }, ['math', 'note']);
  });

  it('captures only the remaining bitmap in a mixed vector and bitmap batch', async () => {
    vi.spyOn(native, 'nativeMathSvg').mockResolvedValueOnce({ markup: '<g/>' }).mockResolvedValueOnce(undefined);
    const vectors = vi.fn();
    const images = await rasterizeRichNodes(layout, ['math', 'ref'], 2, undefined, undefined, undefined, vectors);
    expect(vectors).toHaveBeenCalledWith('math', expect.anything());
    expect([...images.keys()]).toEqual(['ref']);
    expect(toCanvas).toHaveBeenCalledOnce();
    expect(toCanvas.mock.calls[0][0].dataset.id).toBe('ref');
    expect(toCanvas.mock.calls[0][0].querySelector('.katex-html')).toBeNull();
  });

  it('skips complete vector batches and reports progress across vectors and PNGs together', async () => {
    const vector = { markup: '<g/>' };
    vi.spyOn(native, 'nativeMathSvg').mockResolvedValueOnce(vector).mockResolvedValueOnce(vector)
      .mockResolvedValueOnce(undefined);
    const receive = vi.fn();
    const progress = vi.fn();
    const images = await rasterizeRichNodes(layout, ids, 2, undefined, undefined, progress, receive);
    expect(toCanvas).toHaveBeenCalledOnce();
    expect([...images.keys()]).toEqual(['note']);
    expect(receive.mock.calls).toEqual([['math', vector], ['ref', vector]]);
    expect(progress.mock.calls).toEqual([[2, 3], [3, 3]]);
  });

  it('does not publish partial vectors after cancellation', async () => {
    vi.spyOn(native, 'nativeMathSvg').mockResolvedValue({ markup: '<g/>' });
    const receive = vi.fn();
    let cancelled = false;
    await expect(rasterizeRichNodes(layout, ids, 2, undefined, () => cancelled, () => {
      cancelled = true;
    }, receive)).rejects.toMatchObject({ name: 'AbortError' });
    expect(receive).not.toHaveBeenCalled();
    expect(toCanvas).not.toHaveBeenCalled();
    expect(document.querySelector('.mm-rich-export')).toBeNull();
  });

  it('does not publish progress or heights when cancellation arrives during the final screenshot', async () => {
    let cancelled = false;
    const progress = vi.fn();
    const measure = vi.fn();
    toCanvas.mockImplementationOnce(async () => {
      cancelled = true;
      return { width: 200, height: 160 };
    });
    await expect(rasterizeRichNodes(layout, ['math'], 2, measure, () => cancelled, progress))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(measure).not.toHaveBeenCalled();
    expect(progress).not.toHaveBeenCalled();
    expect(document.querySelector('.mm-rich-export')).toBeNull();
  });

  it('discards partial heights and unmounts the export host when a later batch fails', async () => {
    toCanvas.mockResolvedValueOnce({ width: 200, height: 160 }).mockRejectedValueOnce(new Error('capture failed'));
    const measure = vi.fn();
    await expect(rasterizeRichNodes(layout, ids, 2, measure)).rejects.toThrow('capture failed');
    expect(measure).not.toHaveBeenCalled();
    expect(document.querySelector('.mm-rich-export')).toBeNull();
  });

  it('stops preparing branches between batches when the export dialog is cancelled', async () => {
    const measure = vi.fn();
    await expect(rasterizeRichNodes(layout, ids, 2, measure, () => toCanvas.mock.calls.length > 0))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(toCanvas).toHaveBeenCalledOnce();
    expect(measure).not.toHaveBeenCalled();
    expect(document.querySelector('.mm-rich-export')).toBeNull();
  });
});
