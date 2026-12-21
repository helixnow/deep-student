import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { Edge, Node } from '@xyflow/react';
import {
  computeLayoutNodesBounds,
  LARGE_GRAPH_BATCH_DELAY_MS,
  LARGE_GRAPH_INITIAL_BATCH,
  LARGE_GRAPH_MAX_BATCHES,
  useProgressiveLargeGraph,
} from '../useProgressiveLargeGraph';

function makeGraph(count: number): { nodes: Node[]; edges: Edge[] } {
  const nodes: Node[] = Array.from({ length: count }, (_, i) => ({
    id: `n_${i}`,
    position: { x: i * 10, y: 0 },
    data: { label: `Node ${i}` },
  }));
  const edges: Edge[] = Array.from({ length: Math.max(0, count - 1) }, (_, i) => ({
    id: `e_${i}`,
    source: `n_${i}`,
    target: `n_${i + 1}`,
  }));
  return { nodes, edges };
}

describe('useProgressiveLargeGraph', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('passes small graphs through untouched with zero staging', () => {
    const { nodes, edges } = makeGraph(40);
    const { result } = renderHook(() =>
      useProgressiveLargeGraph(nodes, edges, { resetKey: 'root_1' }),
    );
    expect(result.current.isComplete).toBe(true);
    expect(result.current.nodes).toBe(nodes);
    expect(result.current.edges).toBe(edges);
  });

  it('stages >120 node graphs across frames and filters incident edges until complete', () => {
    const { nodes, edges } = makeGraph(250);
    const { result } = renderHook(() =>
      useProgressiveLargeGraph(nodes, edges, { resetKey: 'root_large' }),
    );

    expect(result.current.isComplete).toBe(false);
    expect(result.current.nodes).toHaveLength(LARGE_GRAPH_INITIAL_BATCH);
    expect(result.current.edges).toHaveLength(LARGE_GRAPH_INITIAL_BATCH - 1);

    for (let step = 0; step < 8; step += 1) {
      act(() => {
        vi.advanceTimersByTime(LARGE_GRAPH_BATCH_DELAY_MS + 20);
      });
    }

    expect(result.current.isComplete).toBe(true);
    expect(result.current.nodes).toBe(nodes);
    expect(result.current.edges).toBe(edges);
  });

  it('bypasses staging when disabled (e.g. export mode)', () => {
    const { nodes, edges } = makeGraph(250);
    const { result } = renderHook(() =>
      useProgressiveLargeGraph(nodes, edges, { enabled: false, resetKey: 'root_large' }),
    );
    expect(result.current.isComplete).toBe(true);
    expect(result.current.nodes).toBe(nodes);
  });

  it('never hands the full Worker result to the canvas before the first batch', () => {
    const graph = makeGraph(2995);
    graph.nodes.forEach((node, i) => { node.data.level = i < 95 ? 1 : 5; });
    const sizes: number[] = [];
    const { rerender, result } = renderHook(({ nodes, edges }) => {
      const visible = useProgressiveLargeGraph(nodes, edges, { resetKey: 'root' });
      // Record every render, including the one before effects run.
      if (sizes.at(-1) !== visible.nodes.length) sizes.push(visible.nodes.length);
      return visible;
    }, { initialProps: makeGraph(0) });

    rerender(graph);
    expect(sizes).toEqual([0, 95]);
    for (let step = 0; step < LARGE_GRAPH_MAX_BATCHES; step += 1) {
      act(() => { vi.advanceTimersByTime(LARGE_GRAPH_BATCH_DELAY_MS + 20); });
    }
    expect(sizes).toEqual([0, 95, 675, 1255, 1835, 2415, 2995]);
    expect(result.current.edges).toBe(graph.edges);
    expect(result.current.isComplete).toBe(true);
  });

  it('retains completion when shallow graphs change focus or gain deeper nodes', () => {
    const graph = makeGraph(250);
    for (const node of graph.nodes) node.data.level = 2;
    const readLevel = vi.fn(() => 2);
    Object.defineProperty(graph.nodes[0]!.data, 'level', { get: readLevel });
    const { result, rerender } = renderHook(({ nodes, edges, focus }) =>
      useProgressiveLargeGraph(nodes, edges, { resetKey: 'wide', pinnedNodeIds: [focus] }),
    { initialProps: { ...graph, focus: 'n_1' } });

    expect(result.current.isComplete).toBe(true);
    expect(readLevel).toHaveBeenCalled();
    readLevel.mockClear();
    rerender({ ...graph, focus: 'n_2' });
    expect(readLevel).not.toHaveBeenCalled();
    const larger = makeGraph(500);
    rerender({ ...larger, focus: 'n_3' });
    expect(result.current.nodes).toBe(larger.nodes);
  });

  it('registers the offscreen remainder in one batch when the initial viewport is known', () => {
    const graph = makeGraph(3000);
    const { result } = renderHook(() => useProgressiveLargeGraph(graph.nodes, graph.edges, {
      resetKey: 'root',
      priorityBounds: { x: 16000, y: 0, width: 800, height: 600 },
      pinnedNodeIds: ['n_0'],
    }));
    const ids = new Set(result.current.nodes.map(node => node.id));
    expect(result.current.isComplete).toBe(false);
    expect(ids.has('n_0')).toBe(true);
    expect(ids.has('n_1620')).toBe(true);
    expect(ids.has('n_2999')).toBe(false);
    expect(result.current.edges.every(edge => ids.has(edge.source) && ids.has(edge.target))).toBe(true);
    act(() => { vi.advanceTimersByTime(LARGE_GRAPH_BATCH_DELAY_MS + 20); });
    expect(result.current.isComplete).toBe(true);
    expect(result.current.nodes).toBe(graph.nodes);
    expect(result.current.edges).toBe(graph.edges);
  });

  it('skips edge visibility scans when the entire tree is already in the first batch', () => {
    const graph = makeGraph(1201);
    graph.nodes[0]!.type = 'rootNode';
    for (const node of graph.nodes.slice(1)) node.data.level = 1;
    const readSource = vi.fn(() => 'n_0');
    Object.defineProperty(graph.edges[0]!, 'source', { get: readSource });
    const { result } = renderHook(() => useProgressiveLargeGraph(graph.nodes, graph.edges, {
      resetKey: 'star', priorityBounds: { x: 0, y: 0, width: 800, height: 600 },
    }));
    expect(result.current.nodes).toBe(graph.nodes);
    expect(result.current.edges).toBe(graph.edges);
    expect(readSource).not.toHaveBeenCalled();
  });

  it('starts a fresh batch on root or size transitions, but keeps the full graph after export', () => {
    const graph = makeGraph(250);
    const props = { ...graph, resetKey: 'root', enabled: true };
    const { rerender, result } = renderHook(({ nodes, edges, resetKey, enabled }) =>
      useProgressiveLargeGraph(nodes, edges, { resetKey, enabled }),
    { initialProps: { ...props, ...makeGraph(10) } });
    rerender(props);
    expect(result.current.nodes).toHaveLength(LARGE_GRAPH_INITIAL_BATCH);
    rerender({ ...props, enabled: false });
    expect(result.current.nodes).toBe(graph.nodes);
    rerender(props);
    expect(result.current.nodes).toBe(graph.nodes);
    rerender({ ...props, resetKey: 'branch' });
    expect(result.current.nodes).toHaveLength(LARGE_GRAPH_INITIAL_BATCH);
    act(() => { vi.advanceTimersByTime(LARGE_GRAPH_BATCH_DELAY_MS + 20); });
    expect(result.current.nodes.length).toBeGreaterThan(LARGE_GRAPH_INITIAL_BATCH);
    rerender({ ...props, resetKey: 'branch', ...makeGraph(1) });
    rerender({ ...props, resetKey: 'branch' });
    expect(result.current.nodes).toHaveLength(LARGE_GRAPH_INITIAL_BATCH);
  });

  it('computes full layout bounding box for immediate large-graph fitBounds', () => {
    const bounds = computeLayoutNodesBounds([
      { id: 'a', position: { x: -100, y: 20 }, width: 120, height: 40, data: {} },
      { id: 'b', position: { x: 400, y: 260 }, width: 160, height: 50, data: {} },
    ]);
    expect(bounds).toEqual({ x: -100, y: 20, width: 660, height: 290 });
    expect(computeLayoutNodesBounds([])).toBeNull();
  });

  it('prioritizes viewport bounds, shallow backbone (level <= 2), and pinned nodes on frame 0 and finishes 3,000 nodes within LARGE_GRAPH_MAX_BATCHES steps', () => {
    const nodes: Node[] = Array.from({ length: 3000 }, (_, i) => ({
      id: `n_${i}`,
      type: i === 0 ? 'rootNode' : 'branchNode',
      position: { x: (i % 100) * 200, y: Math.floor(i / 100) * 80 },
      width: 120,
      height: 36,
      data: {
        label: `Node ${i}`,
        // Simulate DFS ordering where main branches are scattered at indices 0, 500, 1000, 1500, 2000, 2500
        level: i === 0 ? 0 : i % 500 === 0 ? 1 : i % 500 === 1 ? 2 : 5,
      },
    }));
    const edges: Edge[] = Array.from({ length: 2999 }, (_, i) => ({
      id: `e_${i}`,
      source: i % 500 === 0 ? 'n_0' : `n_${i - 1}`,
      target: `n_${i + 1}`,
    }));

    const { result } = renderHook(() =>
      useProgressiveLargeGraph(nodes, edges, {
        resetKey: 'root_3000',
        priorityBounds: { x: 0, y: 0, width: 600, height: 300 },
        pinnedNodeIds: ['n_2999'],
      }),
    );

    expect(result.current.isComplete).toBe(false);
    const initialIds = new Set(result.current.nodes.map((n) => n.id));
    // Scattered level-1 branches and pinned tail node are immediately mounted in Batch 0
    expect(initialIds.has('n_0')).toBe(true);
    expect(initialIds.has('n_500')).toBe(true);
    expect(initialIds.has('n_2500')).toBe(true);
    expect(initialIds.has('n_2999')).toBe(true);

    for (let step = 0; step < LARGE_GRAPH_MAX_BATCHES; step += 1) {
      act(() => {
        vi.advanceTimersByTime(LARGE_GRAPH_BATCH_DELAY_MS + 20);
      });
    }

    expect(result.current.isComplete).toBe(true);
    expect(result.current.nodes).toHaveLength(3000);
    expect(result.current.edges).toHaveLength(2999);
  });
});
