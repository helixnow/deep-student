import React, { useSyncExternalStore } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Node, ReactFlowState } from '@xyflow/react';

// Ensure JSDOM preserves clientX/clientY/pointerId on PointerEvent dispatches
if (typeof window !== 'undefined' && typeof window.PointerEvent === 'undefined') {
  class JSDOMPointerEvent extends MouseEvent {
    readonly pointerId: number;
    readonly pointerType: string;
    constructor(type: string, params: PointerEventInit = {}) {
      super(type, params);
      this.pointerId = params.pointerId ?? 0;
      this.pointerType = params.pointerType ?? 'mouse';
    }
  }
  Object.defineProperty(window, 'PointerEvent', {
    configurable: true,
    writable: true,
    value: JSDOMPointerEvent,
  });
}

interface MockRfStoreState {
  transform: [number, number, number];
  width: number;
  height: number;
}

const rfMockController = vi.hoisted(() => {
  let state: MockRfStoreState = {
    transform: [0, 0, 1],
    width: 1200,
    height: 800,
  };
  const listeners = new Set<() => void>();

  return {
    setCenterMock: vi.fn(),
    getZoomMock: vi.fn(() => state.transform[2]),
    getState: () => state,
    setState: (patch: Partial<MockRfStoreState>) => {
      state = { ...state, ...patch };
      listeners.forEach((listener) => listener());
    },
    reset: () => {
      state = {
        transform: [0, 0, 1],
        width: 1200,
        height: 800,
      };
      listeners.clear();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
});

vi.mock('@xyflow/react', () => ({
  useReactFlow: () => ({
    setCenter: rfMockController.setCenterMock,
    getZoom: rfMockController.getZoomMock,
  }),
  useStore: <Slice,>(
    selector: (s: ReactFlowState) => Slice,
    equalityFn?: (a: Slice, b: Slice) => boolean,
  ): Slice => {
    const lastSliceRef = React.useRef<{ hasValue: boolean; value: Slice }>({
      hasValue: false,
      value: undefined as unknown as Slice,
    });

    const getSnapshot = () => {
      const next = selector(rfMockController.getState() as unknown as ReactFlowState);
      if (
        lastSliceRef.current.hasValue &&
        equalityFn &&
        equalityFn(lastSliceRef.current.value, next)
      ) {
        return lastSliceRef.current.value;
      }
      lastSliceRef.current = { hasValue: true, value: next };
      return next;
    };

    return useSyncExternalStore(rfMockController.subscribe, getSnapshot, getSnapshot);
  },
}));

vi.mock('@/components/ui/shad/Tooltip', () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode; asChild?: boolean }) => (
    <>{children}</>
  ),
  TooltipContent: ({
    children,
    side,
  }: {
    children: React.ReactNode;
    side?: string;
  }) => (
    <div data-testid="minimap-tooltip" data-side={side ?? ''}>
      {children}
    </div>
  ),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? _key,
  }),
}));

import {
  CanvasMiniMap,
  DEFAULT_MINIMAP_HEIGHT,
  DEFAULT_MINIMAP_WIDTH,
  computeMiniMapProjection,
  miniMapPointToWorld,
  paintMiniMapNodesCanvas,
} from '../CanvasMiniMap';

function createMockNodes(count: number): Node[] {
  const nodes: Node[] = [
    {
      id: 'root',
      type: 'rootNode',
      position: { x: 0, y: 0 },
      width: 160,
      height: 48,
      data: { level: 0 },
    },
  ];

  for (let i = 1; i < count; i += 1) {
    const branch = i % 7;
    const depth = (i % 6) + 1;
    const row = Math.floor(i / 7);
    nodes.push({
      id: `n-${i}`,
      type: 'branchNode',
      position: {
        x: depth * 220 * (branch % 2 === 0 ? 1 : -1),
        y: (row - count / 14) * 42 + (i % 3) * 2,
      },
      width: 120,
      height: 32,
      data: { level: depth },
    });
  }

  return nodes;
}

interface MockCanvas2DTracker {
  ctx: CanvasRenderingContext2D;
  clearRectCalls: number;
  fillCalls: number;
  rectCalls: number;
  setTransformCalls: number;
  fillStylesUsed: string[];
}

function createMockCanvasContext(): MockCanvas2DTracker {
  const tracker: MockCanvas2DTracker = {
    clearRectCalls: 0,
    fillCalls: 0,
    rectCalls: 0,
    setTransformCalls: 0,
    fillStylesUsed: [],
    ctx: null as unknown as CanvasRenderingContext2D,
  };

  let currentFillStyle = '';
  const ctxPartial = {
    get fillStyle() {
      return currentFillStyle;
    },
    set fillStyle(val: string) {
      currentFillStyle = val;
      tracker.fillStylesUsed.push(val);
    },
    setTransform: vi.fn(() => {
      tracker.setTransformCalls += 1;
    }),
    clearRect: vi.fn(() => {
      tracker.clearRectCalls += 1;
    }),
    beginPath: vi.fn(),
    rect: vi.fn(() => {
      tracker.rectCalls += 1;
    }),
    fill: vi.fn(() => {
      tracker.fillCalls += 1;
    }),
    fillRect: vi.fn(() => {
      tracker.rectCalls += 1;
    }),
  };

  tracker.ctx = ctxPartial as unknown as CanvasRenderingContext2D;
  return tracker;
}

describe('CanvasMiniMap', () => {
  beforeEach(() => {
    localStorage.clear();
    rfMockController.reset();
    rfMockController.setCenterMock.mockReset();
    rfMockController.getZoomMock.mockClear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('degrades safely without throwing when getContext("2d") returns null in headless environments', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const nodes = createMockNodes(50);

    expect(() => {
      render(<CanvasMiniMap layoutNodes={nodes} rootNodeId="root" />);
    }).not.toThrow();

    const region = screen.getByTestId('mm-canvas-minimap');
    expect(region).toHaveAttribute('aria-label', '缩略导航图');
    expect(region.className).toContain('react-flow__minimap');
    expect(region.className).toContain('bg-[var(--mm-bg-elevated)]/90');
    expect(screen.getByTestId('mm-canvas-minimap-reticle')).toBeInTheDocument();
  });

  it('redraws static bitmap 0 times across 60 pan/zoom frames while updating 0.5px-quantized reticle transform, and redraws on theme switch', () => {
    const tracker = createMockCanvasContext();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(((
      contextId: string,
    ) => (contextId === '2d' ? tracker.ctx : null)) as typeof HTMLCanvasElement.prototype.getContext);

    const nodes = createMockNodes(600);
    const paletteMap = new Map<string, string>();
    nodes.forEach((n, idx) => {
      paletteMap.set(n.id, `#${((idx % 7) + 2).toString().repeat(6).slice(0, 6)}`);
    });

    const { rerender } = render(
      <CanvasMiniMap
        layoutNodes={nodes}
        branchColorById={paletteMap}
        rootNodeId="root"
        isDark={false}
      />,
    );

    expect(tracker.clearRectCalls).toBe(1);
    const reticle = screen.getByTestId('mm-canvas-minimap-reticle');
    const initialTransform = reticle.style.transform;

    // Simulate 60 continuous pan/zoom frames with stable layoutNodes reference
    act(() => {
      for (let frame = 1; frame <= 60; frame += 1) {
        rfMockController.setState({
          transform: [-frame * 24, -frame * 12, 1 + (frame % 5) * 0.1],
        });
      }
    });

    // Static <canvas> MUST NOT redraw during camera pan/zoom
    expect(tracker.clearRectCalls).toBe(1);
    expect(reticle.style.transform).not.toBe(initialTransform);
    expect(reticle.style.transform).toMatch(/^translate3d\(-?\d+(?:\.5)?px, -?\d+(?:\.5)?px, 0\)$/);

    // Sub-0.5px jitter leaves quantized reticle unchanged
    const settledTransform = reticle.style.transform;
    act(() => {
      const [tx, ty, zoom] = rfMockController.getState().transform;
      rfMockController.setState({
        transform: [tx - 0.01, ty - 0.01, zoom],
      });
    });
    expect(reticle.style.transform).toBe(settledTransform);
    expect(tracker.clearRectCalls).toBe(1);

    // Switching dark/light theme triggers exactly 1 static canvas redraw
    rerender(
      <CanvasMiniMap
        layoutNodes={nodes}
        branchColorById={paletteMap}
        rootNodeId="root"
        isDark={true}
      />,
    );
    expect(tracker.clearRectCalls).toBe(2);
  });

  it('coalesces dense sub-pixel leaf blocks via occupancy grid and batches fill calls on 10,000 nodes', () => {
    const nodes = createMockNodes(10_000);
    const palette = [
      '#B55A52',
      '#C27D48',
      '#A6893E',
      '#2A6F5E',
      '#3B6E8C',
      '#6A5D8E',
      '#A85D74',
    ];
    const branchColorById = new Map<string, string>();
    for (let i = 1; i < nodes.length; i += 1) {
      branchColorById.set(nodes[i]!.id, palette[i % palette.length]!);
    }

    const canvas = document.createElement('canvas');
    const tracker = createMockCanvasContext();
    vi.spyOn(canvas, 'getContext').mockImplementation(((contextId: string) =>
      contextId === '2d' ? tracker.ctx : null) as typeof canvas.getContext);

    // Warm-up pass for JIT compilation before timing measurement
    const warmProjection = computeMiniMapProjection(
      nodes.slice(0, 500),
      DEFAULT_MINIMAP_WIDTH,
      DEFAULT_MINIMAP_HEIGHT,
    );
    paintMiniMapNodesCanvas({
      canvas,
      nodes: nodes.slice(0, 500),
      projection: warmProjection,
      width: DEFAULT_MINIMAP_WIDTH,
      height: DEFAULT_MINIMAP_HEIGHT,
      dpr: 2,
      branchColorById,
      rootNodeId: 'root',
    });

    tracker.clearRectCalls = 0;
    tracker.fillCalls = 0;
    tracker.rectCalls = 0;

    const t0 = performance.now();
    const projection = computeMiniMapProjection(
      nodes,
      DEFAULT_MINIMAP_WIDTH,
      DEFAULT_MINIMAP_HEIGHT,
    );
    const result = paintMiniMapNodesCanvas({
      canvas,
      nodes,
      projection,
      width: DEFAULT_MINIMAP_WIDTH,
      height: DEFAULT_MINIMAP_HEIGHT,
      dpr: 2,
      branchColorById,
      rootNodeId: 'root',
    });
    const elapsedMs = performance.now() - t0;

    expect(canvas.width).toBe(DEFAULT_MINIMAP_WIDTH * 2);
    expect(canvas.height).toBe(DEFAULT_MINIMAP_HEIGHT * 2);
    expect(result.skippedByOccupancy).toBeGreaterThan(1000);
    expect(result.drawnCount).toBeLessThan(nodes.length);
    // Color bucket batching keeps ctx.fill() calls bounded by unique palette colors * 2 layers
    expect(tracker.fillCalls).toBeLessThanOrEqual(18);
    expect(elapsedMs).toBeLessThan(20);
  });

  it('teleports camera on outside click and smoothly pans with grab-offset retention during reticle drag', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const nodes = createMockNodes(120);
    const projection = computeMiniMapProjection(
      nodes,
      DEFAULT_MINIMAP_WIDTH,
      DEFAULT_MINIMAP_HEIGHT,
    );

    // Zoom in so the viewport reticle occupies a small box near the center
    rfMockController.setState({
      transform: [-200, -100, 1.5],
      width: 600,
      height: 400,
    });

    render(<CanvasMiniMap layoutNodes={nodes} rootNodeId="root" />);

    const surface = screen.getByTestId('mm-canvas-minimap-surface');
    vi.spyOn(surface, 'getBoundingClientRect').mockReturnValue({
      x: 50,
      y: 80,
      left: 50,
      top: 80,
      width: DEFAULT_MINIMAP_WIDTH,
      height: DEFAULT_MINIMAP_HEIGHT,
      right: 50 + DEFAULT_MINIMAP_WIDTH,
      bottom: 80 + DEFAULT_MINIMAP_HEIGHT,
      toJSON: () => ({}),
    });

    // 1. Click near top-left corner (outside reticle): immediate teleport on pointerDown
    fireEvent.pointerDown(surface, {
      pointerId: 1,
      pointerType: 'mouse',
      button: 0,
      clientX: 50 + 16,
      clientY: 80 + 14,
    });

    const expectedTeleport = miniMapPointToWorld(16, 14, projection);
    expect(rfMockController.setCenterMock).toHaveBeenCalledTimes(1);
    const [teleX, teleY, teleOpts] = rfMockController.setCenterMock.mock.calls[0]!;
    expect(teleX).toBeCloseTo(expectedTeleport.x, 3);
    expect(teleY).toBeCloseTo(expectedTeleport.y, 3);
    expect(teleOpts).toEqual({ zoom: 1.5, duration: 0 });

    // Dragging further smoothly updates setCenter
    fireEvent.pointerMove(surface, {
      pointerId: 1,
      pointerType: 'mouse',
      clientX: 50 + 60,
      clientY: 80 + 50,
    });
    expect(rfMockController.setCenterMock).toHaveBeenCalledTimes(2);
    const expectedDrag = miniMapPointToWorld(60, 50, projection);
    expect(rfMockController.setCenterMock.mock.calls[1]![0]).toBeCloseTo(expectedDrag.x, 3);
    expect(rfMockController.setCenterMock.mock.calls[1]![1]).toBeCloseTo(expectedDrag.y, 3);

    fireEvent.pointerUp(surface, {
      pointerId: 1,
      pointerType: 'mouse',
      clientX: 50 + 60,
      clientY: 80 + 50,
    });

    // 2. Press directly inside reticle & drag: zero jump on pointerDown, smooth delta on pointerMove
    rfMockController.setCenterMock.mockClear();
    const reticle = screen.getByTestId('mm-canvas-minimap-reticle');
    const match = reticle.style.transform.match(/translate3d\(([-\d.]+)px,\s*([-\d.]+)px/);
    const retX = Number(match?.[1] ?? 0);
    const retY = Number(match?.[2] ?? 0);
    const retW = parseFloat(reticle.style.width);
    const retH = parseFloat(reticle.style.height);

    const grabMiniX = retX + retW * 0.25;
    const grabMiniY = retY + retH * 0.25;

    fireEvent.pointerDown(surface, {
      pointerId: 2,
      pointerType: 'mouse',
      button: 0,
      clientX: 50 + grabMiniX,
      clientY: 80 + grabMiniY,
    });
    expect(rfMockController.setCenterMock).not.toHaveBeenCalled();

    fireEvent.pointerMove(surface, {
      pointerId: 2,
      pointerType: 'mouse',
      clientX: 50 + grabMiniX + 20,
      clientY: 80 + grabMiniY + 10,
    });
    expect(rfMockController.setCenterMock).toHaveBeenCalledTimes(1);
    expect(rfMockController.setCenterMock.mock.calls[0]![2]).toEqual({
      zoom: 1.5,
      duration: 0,
    });

    fireEvent.pointerUp(surface, {
      pointerId: 2,
      pointerType: 'mouse',
      clientX: 50 + grabMiniX + 20,
      clientY: 80 + grabMiniY + 10,
    });
  });

  it('supports one-click collapse into compact capsule, persists state in localStorage, and does not pan when clicking collapse', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const storageKey = 'mindmap:test-minimap-collapse';
    const nodes = createMockNodes(40);

    const { unmount } = render(
      <CanvasMiniMap layoutNodes={nodes} storageKey={storageKey} />,
    );

    const collapseBtn = screen.getByTestId('mm-canvas-minimap-collapse');
    expect(collapseBtn).toHaveAttribute('aria-label', '收起缩略导航图');

    fireEvent.click(collapseBtn);
    expect(rfMockController.setCenterMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('mm-canvas-minimap')).toBeNull();
    expect(screen.getByTestId('mm-canvas-minimap-collapsed')).toBeInTheDocument();
    expect(localStorage.getItem(storageKey)).toBe('collapsed');

    // Remount and verify persisted collapsed state is restored
    unmount();
    render(<CanvasMiniMap layoutNodes={nodes} storageKey={storageKey} />);
    const expandBtn = screen.getByTestId('mm-canvas-minimap-expand');
    expect(expandBtn).toHaveAttribute('aria-label', '展开缩略导航图');

    fireEvent.click(expandBtn);
    expect(screen.getByTestId('mm-canvas-minimap')).toBeInTheDocument();
    expect(localStorage.getItem(storageKey)).toBe('expanded');
  });
});
