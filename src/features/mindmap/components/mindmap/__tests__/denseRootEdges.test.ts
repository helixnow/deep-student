import { renderHook } from '@testing-library/react';
import { Position, type Edge, type InternalNode } from '@xyflow/react';
import { describe, expect, it } from 'vitest';
import { splitDenseRootEdges, visibleRootCurves } from '../edges/DenseRootEdges';
import { buildStyledCanvasEdges, useStyledCanvasEdges } from '../hooks/useCanvasHoverPath';

const curve = (source: string, target: string): Edge => ({
  id: `${source}-${target}`, source, target, type: 'curved', data: { kind: 'tree' }, selectable: false,
});

describe('dense mind map rendering', () => {
  const rootEdges = Array.from({ length: 1000 }, (_, i) => curve('root', String(i)));
  const association = { id: 'a', type: 'association', source: 'root', target: '1', data: { kind: 'association' } };

  it('shares an SVG only for noninteractive, unadorned root curves', () => {
    const other = [
      association, curve('1', '2'), { ...curve('root', 'b'), markerEnd: 'url(#end)' },
      { ...curve('root', 'c'), selectable: true }, { ...curve('root', 'd'), type: 'fishbone' },
    ];
    const mixed = [...other, ...rootEdges];
    const split = splitDenseRootEdges(mixed, 'root');
    expect(split.rootEdges).toEqual(rootEdges);
    expect(split.nativeEdges).toEqual(other);
    expect(splitDenseRootEdges(mixed, null).nativeEdges).toBe(mixed);
    expect(splitDenseRootEdges(mixed, '1').nativeEdges).toBe(mixed);
    const small = mixed.slice(0, -1);
    expect(splitDenseRootEdges(small, 'root').nativeEdges).toBe(small);
  });

  it('retains visible targets, selected paths, dragged nodes and crossings on touch screens', () => {
    const node = (id: string, y: number, flags = {}): [string, InternalNode] => {
      const userNode = { id, position: { x: 10, y }, data: {}, ...flags };
      return [id, {
        ...userNode,
        internals: { positionAbsolute: userNode.position, z: 0, userNode },
        measured: { width: 40, height: 20 },
      }];
    };
    const edges = rootEdges.slice(0, 6);
    edges[5] = { ...edges[5], className: 'mm-edge-ancestor-path' };
    const nodeLookup = new Map([
      node('root', 0), node('0', -15), node('1', 295), node('2', 1600),
      node('3', 1700, { selected: true }), node('4', 1800, { dragging: true }), node('5', 1900),
    ]);
    const visible = (y: number) => visibleRootCurves(edges, 'root', {
      nodeLookup, width: 300, height: 300, transform: [0, y, 1],
    });
    expect(visible(0)).toEqual({ foreground: [edges[0], edges[1], edges[3], edges[4], edges[5]], background: [] });
    expect(visible(-800)).toEqual({ foreground: [edges[3], edges[4], edges[5]], background: [edges[2]] });
  });

  it.each(['horizontal', 'vertical'])('keeps distinct %s crossings when the root moves offscreen', axis => {
    const horizontal = axis === 'horizontal';
    const node = (id: string, offset: number): [string, InternalNode] => {
      const main = id === 'root' ? 0 : 120;
      const position = horizontal ? { x: main, y: offset } : { x: offset, y: main };
      const userNode = { id, position, data: {} };
      const handle = { nodeId: id, id: null, x: 0, y: 0, width: 4, height: 4 };
      return [id, {
        ...userNode, measured: { width: 40, height: 20 },
        internals: {
          positionAbsolute: position, z: 0, userNode,
          handleBounds: {
            source: [{ ...handle, type: 'source', position: horizontal ? Position.Right : Position.Bottom }],
            target: [{ ...handle, type: 'target', position: horizontal ? Position.Left : Position.Top }],
          },
        },
      }];
    };
    const nodeLookup = new Map([
      node('root', 0), node('0', 100), node('1', 2000), node('2', 100000),
      node('3', 100000), node('4', -100000),
    ]);
    const visible = (shift: number, touch = false) => visibleRootCurves(rootEdges.slice(0, 5), 'root', {
      nodeLookup, width: 300, height: 300, transform: horizontal ? [0, shift, 1] : [shift, 0, 1],
    }, touch);
    expect(visible(0, true)).toEqual({ foreground: [rootEdges[0]], background: [] });
    expect(visible(-800, true)).toEqual(visible(-800));
    expect(visible(0)).toEqual({
      foreground: [rootEdges[0]], background: [rootEdges[1], rootEdges[2], rootEdges[4]],
    });
    expect(visible(-800)).toEqual({ foreground: [], background: [rootEdges[1], rootEdges[2]] });
  });

  it('restores base edge references and preserves branch colors, path and spotlight styling', () => {
    const edges = [curve('root', '1'), curve('1', '2'), curve('root', '3')];
    const associationEdges = [association];
    const options = {
      layoutNodeById: new Map(), useBranchPalette: true,
      branchIndexById: new Map([['1', 2], ['3', 1]]), isDarkTheme: true, taperedEdges: false,
      spotlightActiveIds: new Set(['root', '1']),
    };
    const focus = (id: string | null) => ({
      focusedNodeId: id, ancestorPathEdgeKeys: id ? new Set([`root->${id}`]) : null,
    });
    const { result, rerender } = renderHook((id: string | null) => (
      useStyledCanvasEdges({ ...options, edges, associationEdges, ...focus(id) })
    ), { initialProps: null as string | null });
    const base = result.current;
    rerender('1');
    expect(result.current).toEqual(buildStyledCanvasEdges({
      ...options, allEdges: [...edges, association], ...focus('1'),
    }));
    expect(result.current[2]).toBe(base[2]);
    expect(result.current[3]).toBe(base[3]);
    rerender('3');
    expect(result.current[0]).toBe(base[0]);
    expect(result.current[1]).toBe(base[1]);
    rerender(null);
    expect(result.current).toBe(base);
  });
});
