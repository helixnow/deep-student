import { act, renderHook } from '@testing-library/react';
import type { Node, ReactFlowInstance } from '@xyflow/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  useCanvasFitView,
  useCanvasViewportLifecycle,
  type UseCanvasViewportLifecycleOptions,
} from '../hooks/useCanvasHoverPath';

function graph(offset: number): Node[] {
  return [
    { id: 'root', position: { x: 0, y: 0 }, width: 120, height: 44, data: {} },
    { id: 'child', position: { x: offset, y: 0 }, width: 140, height: 36, data: {} },
  ];
}

function setup(initialFit = true) {
  const layoutNodes = graph(300);
  const fit = vi.fn(() => true);
  const props: UseCanvasViewportLifecycleOptions = {
    safeInitialViewport: null,
    focusedNodeId: 'child',
    prevFocusedNodeIdRef: { current: 'child' },
    hasFitViewRef: { current: initialFit },
    autoFitViewportRef: { current: null },
    nodesLength: layoutNodes.length,
    isCanvasReady: true,
    isLargeGraph: false,
    isProgressiveComplete: true,
    isLayoutComputing: false,
    layoutNodes,
    layoutNodeById: new Map(layoutNodes.map(node => [node.id, node])),
    effectiveRootId: 'root',
    layoutId: 'tree',
    layoutDirection: 'right',
    spacingTier: 'default',
    reciteMode: false,
    readableFitMinZoom: 0.55,
    reactFlowInstance: {
      getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
    } as ReactFlowInstance,
    fitVisibleNodes: fit,
    ensureNodeVisible: vi.fn(),
  };
  const { rerender } = renderHook(useCanvasViewportLifecycle, { initialProps: props });
  return { props, rerender, fit };
}

describe('canvas layout camera', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('centers the final layout even while live React Flow positions are animated', () => {
    const canvas = document.createElement('div');
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 36, 1280, 764));
    const setViewport = vi.fn().mockResolvedValue(true);
    const fitView = vi.fn().mockResolvedValue(true);
    const flow = {
      setViewport,
      fitView,
      getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
    } as unknown as ReactFlowInstance;
    const { result } = renderHook(() => useCanvasFitView({ current: canvas }, true, flow, { current: null }));
    result.current(300, undefined, { layoutNodes: graph(2544) });
    expect(fitView).not.toHaveBeenCalled();
    const [viewport, options] = setViewport.mock.calls[0]!;
    expect(options).toEqual({ duration: 300 });
    expect(viewport.zoom).toBeLessThan(0.55);
    // React Flow 13 treats a bare number as pixels. Keep the previous proportional margin.
    expect(viewport.x).toBeCloseTo(106, 0);
    expect(viewport.x + 2684 * viewport.zoom / 2).toBeCloseTo(640);
    expect(viewport.y + 44 * viewport.zoom / 2).toBeCloseTo(382);

    result.current(300);
    expect(fitView).toHaveBeenCalledWith(expect.objectContaining({ minZoom: 0.1, maxZoom: 1 }));
  });

  it('applies the reading zoom floor only on the initial fit', () => {
    vi.useFakeTimers();
    const { props, rerender, fit } = setup(false);
    act(() => vi.advanceTimersByTime(50));
    expect(fit).toHaveBeenCalledWith(0, undefined, { minZoom: 0.55 });
    const layoutNodes = graph(-3000);
    rerender({ ...props, layoutDirection: 'left', layoutNodes });
    expect(fit).toHaveBeenLastCalledWith(expect.any(Number), undefined, { layoutNodes });
  });

  it('waits for the requested layout and ignores subsequent same-layout measurements', () => {
    const { props, rerender, fit } = setup();
    const pending = { ...props, layoutId: 'balanced', isLayoutComputing: true };
    rerender(pending);
    expect(fit).not.toHaveBeenCalled();
    const layoutNodes = graph(-500);
    const settled = { ...pending, isLayoutComputing: false, layoutNodes };
    rerender(settled);
    expect(fit).toHaveBeenCalledWith(expect.any(Number), undefined, { layoutNodes });
    rerender({ ...settled, layoutNodes: graph(-510) });
    expect(fit).toHaveBeenCalledOnce();
  });

  it('does not consume cross-branch focus until the new layout contains the result', () => {
    vi.useFakeTimers();
    const { props, rerender } = setup();
    const next = { ...props, focusedNodeId: 'sibling' };
    rerender({ ...next, isLayoutComputing: true });
    act(() => vi.advanceTimersByTime(100));
    rerender(next);
    act(() => vi.advanceTimersByTime(100));
    expect(props.ensureNodeVisible).not.toHaveBeenCalled();
    expect(props.prevFocusedNodeIdRef.current).toBe('child');
    const layoutNodes = [...props.layoutNodes, { ...props.layoutNodes[1]!, id: 'sibling' }];
    rerender({ ...next, layoutNodes, layoutNodeById: new Map(layoutNodes.map(n => [n.id, n])) });
    act(() => vi.advanceTimersByTime(100));
    expect(props.ensureNodeVisible).toHaveBeenCalledWith('sibling', 'intersecting');
    expect(props.prevFocusedNodeIdRef.current).toBe('sibling');
  });

  it('fits a touch branch once its final layout arrives, leaving later panning and exit alone', () => {
    const { props, rerender, fit } = setup();
    const entering = { ...props, touchBranchRootId: 'child', effectiveRootId: 'child' };
    rerender({ ...entering, isLayoutComputing: true });
    expect(fit).not.toHaveBeenCalled();
    const layoutNodes = graph(0).slice(1);
    rerender({ ...entering, layoutNodes });
    expect(fit).toHaveBeenCalledWith(expect.any(Number), undefined, { layoutNodes });
    rerender({ ...entering, layoutNodes: graph(1).slice(1) });
    rerender({ ...props, touchBranchRootId: null });
    expect(fit).toHaveBeenCalledOnce();
    rerender({ ...entering, layoutNodes });
    expect(fit).toHaveBeenCalledTimes(2);
  });
});
