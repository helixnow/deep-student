import { describe, expect, it } from 'vitest';
import { DEFAULT_LAYOUT_CONFIG } from '../../constants';
import { TreeLayoutEngine } from '../../layouts/mindmap/TreeLayoutEngine';
import type { CanvasExportLayout, MindMapDocument } from '../../types';
import { exportToPureVectorSvg } from '../sotaIoFormats';

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

const doc: MindMapDocument = {
  version: '1.0',
  meta: { createdAt: '2026-12-07T00:00:00Z' },
  root: {
    id: 'outside', text: '焦点外', children: [{
      id: 'focus', text: '当前分支', children: [
        { id: 'rich', text: '$x^2$', note: '公式备注', priority: 1, children: [] },
        { id: 'plain', text: '普通节点', collapsed: true, children: [
          { id: 'hidden', text: '折叠后代', children: [] },
        ] },
      ],
    }],
  },
};

describe('SVG node image substitution', () => {
  it('replaces only the requested visible node at its original bounds and keeps the rest of the focused graph', () => {
    const root = doc.root.children[0];
    const layout: CanvasExportLayout = {
      ...new TreeLayoutEngine().calculate(root, DEFAULT_LAYOUT_CONFIG, 'right'),
      root, styleId: 'default', direction: 'right', edgeType: 'bezier',
    };
    const parse = (nodeImages?: ReadonlyMap<string, string>) => new DOMParser().parseFromString(
      exportToPureVectorSvg(doc, { layout, nodeImages }), 'image/svg+xml',
    );
    const baseline = parse();
    const xml = parse(new Map([['outside', png], ['rich', png], ['hidden', png]]));
    expect(xml.querySelector('parsererror')).toBeNull();
    expect(xml.querySelectorAll('image')).toHaveLength(1);
    const rich = xml.querySelector('[data-node-id="rich"]')!;
    const image = rich.querySelector('image')!;
    expect(rich.children).toHaveLength(1);
    expect(rich.textContent).toBe('');
    expect(image.getAttribute('href')).toBe(png);
    expect(image.getAttribute('preserveAspectRatio')).toBe('none');
    const box = baseline.querySelector('[data-node-id="rich"] rect')!;
    for (const attr of ['x', 'y', 'width', 'height']) {
      expect(image.getAttribute(attr)).toBe(box.getAttribute(attr));
    }
    expect(xml.querySelectorAll('[data-node-id]')).toHaveLength(3);
    expect(xml.querySelector('[data-node-id="focus"]')?.textContent).toContain('当前分支');
    expect(xml.querySelector('[data-node-id="plain"]')?.textContent).toContain('普通节点');
    expect(xml.querySelector('[data-layer="edges"] path')).not.toBeNull();
    expect(xml.querySelector('[data-layer="edges"]')?.outerHTML)
      .toBe(baseline.querySelector('[data-layer="edges"]')?.outerHTML);
  });

  it('relayouts a tall image and its sibling without changing the focused canvas', () => {
    const root = doc.root.children[0];
    const layout: CanvasExportLayout = {
      ...new TreeLayoutEngine().calculate(root, DEFAULT_LAYOUT_CONFIG, 'right'),
      root, styleId: 'default', direction: 'right', edgeType: 'bezier', config: DEFAULT_LAYOUT_CONFIG,
    };
    const original = layout.nodes.map(n => [n.position.y, n.height]);
    const xml = new DOMParser().parseFromString(exportToPureVectorSvg(doc, {
      layout, layoutId: 'tree', nodeImages: new Map([['rich', png]]), nodeHeights: { rich: 175 },
    }), 'image/svg+xml');
    const image = xml.querySelector('image')!;
    expect(image.getAttribute('height')).toBe('175');
    const sibling = xml.querySelector('[data-node-id="plain"] rect')!;
    expect(Number(sibling.getAttribute('y'))).toBeGreaterThanOrEqual(Number(image.getAttribute('y')) + 175);
    expect(xml.querySelectorAll('[data-node-id]')).toHaveLength(3);
    expect(layout.nodes.map(n => [n.position.y, n.height])).toEqual(original);
  });

  it('retains every curve when splitting a large same-color path for rasterization', () => {
    const wide = { ...doc, root: { ...doc.root, children: Array.from({ length: 131 }, (_, i) => ({
      id: String(i), text: '分支', children: [],
    })) } };
    const paths = (forRasterization: boolean) => {
      const xml = new DOMParser().parseFromString(
        exportToPureVectorSvg(wide, { layoutId: 'timeline', forRasterization }), 'image/svg+xml',
      );
      return Array.from(xml.querySelectorAll('[data-layer="edges"] path'), path => path.getAttribute('d'));
    };
    const vector = paths(false);
    const raster = paths(true);
    expect(vector).toHaveLength(1);
    expect(raster.length).toBeGreaterThan(1);
    expect(raster.join(' ')).toEqual(vector.join(' '));
  });

  it('keeps the original vector node when the replacement is not a local PNG', () => {
    const baseline = exportToPureVectorSvg(doc);
    expect(baseline).toContain('公式备注');
    for (const src of [
      'https://example.com/tracker.png', 'blob:https://example.com/id',
      'data:image/svg+xml;base64,PHN2Zy8+', 'data:image/png;base64,AAAA',
      `${png}" onload="alert(1)`,
    ]) {
      expect(exportToPureVectorSvg(doc, { nodeImages: new Map([['rich', src]]) })).toBe(baseline);
    }
  });
});
