import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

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

vi.mock('@xyflow/react', () => ({
  Position: {
    Left: 'left',
    Right: 'right',
    Top: 'top',
    Bottom: 'bottom',
  },
  BaseEdge: ({
    id,
    path,
    style,
    className,
    markerStart,
    markerEnd,
    interactionWidth,
  }: Record<string, unknown>) => (
    <path
      data-testid="rf-base-edge"
      id={id as string}
      d={path as string}
      data-marker-start={(markerStart as string | undefined) ?? ''}
      data-marker-end={(markerEnd as string | undefined) ?? ''}
      data-interaction-width={
        interactionWidth !== undefined ? String(interactionWidth) : 'default-20'
      }
      className={className as string}
      style={style as React.CSSProperties}
    />
  ),
  EdgeLabelRenderer: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  const t = (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key;
  return {
    ...actual,
    useTranslation: () => ({ t }),
  };
});

import { createMindMapStore, MindMapStoreContext } from '../../../../store';
import { useCanvasAssociationMode } from '../../hooks/useCanvasAssociationMode';
import {
  AssociationEdge,
  computeAssociationCubicGeometry,
  type AssociationEdgeData,
} from '../AssociationEdge';

function setupStoreWithAssociation() {
  const store = createMindMapStore();
  const rootId = store.getState().document.root.id;
  const nodeA = store.getState().addNode(rootId)!;
  const nodeB = store.getState().addNode(rootId)!;
  store.getState().updateNode(nodeA, { text: 'Branch Alpha' });
  store.getState().updateNode(nodeB, { text: 'Branch Beta' });
  const assocId = store.getState().addAssociation(nodeA, nodeB, '因果映射')!;
  return { store, assocId, nodeA, nodeB };
}

describe('AssociationEdge SOTA Wave 2 (Cubic Bezier Handles & Multi-Directional Arrows)', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('synthesizes exact cubic Bezier path and t=0.5 midpoint B(0.5) from auto + custom control offsets', () => {
    const geom = computeAssociationCubicGeometry({
      sourceX: 100,
      sourceY: 200,
      targetX: 300,
      targetY: 280,
      sourcePosition: 'right',
      targetPosition: 'left',
      controlOffset1: { dx: 20, dy: -40 },
      controlOffset2: { dx: -30, dy: 60 },
    });

    // distance = 300 - 100 = 200 -> auto arm = 0.5 * 200 = 100
    expect(geom.autoC1x).toBe(200);
    expect(geom.autoC1y).toBe(200);
    expect(geom.autoC2x).toBe(200);
    expect(geom.autoC2y).toBe(280);

    expect(geom.c1x).toBe(220);
    expect(geom.c1y).toBe(160);
    expect(geom.c2x).toBe(170);
    expect(geom.c2y).toBe(340);
    expect(geom.path).toBe('M 100,200 C 220,160 170,340 300,280');

    // Exact B(0.5) = 0.125*P0 + 0.375*C1 + 0.375*C2 + 0.125*P3
    const expectedMidX = 0.125 * 100 + 0.375 * 220 + 0.375 * 170 + 0.125 * 300;
    const expectedMidY = 0.125 * 200 + 0.375 * 160 + 0.375 * 340 + 0.125 * 280;
    expect(geom.midX).toBeCloseTo(expectedMidX, 6);
    expect(geom.midY).toBeCloseTo(expectedMidY, 6);

    const { store, assocId } = setupStoreWithAssociation();
    store.getState().updateAssociationCurve(assocId, {
      controlOffset1: { dx: 20, dy: -40 },
      controlOffset2: { dx: -30, dy: 60 },
    });

    render(
      <MindMapStoreContext.Provider value={store}>
        <AssociationEdge
          id={assocId}
          source="a"
          target="b"
          sourceX={100}
          sourceY={200}
          targetX={300}
          targetY={280}
          sourcePosition={'right' as never}
          targetPosition={'left' as never}
          selected
          data={{ kind: 'association', associationId: assocId }}
        />
      </MindMapStoreContext.Provider>,
    );

    expect(screen.getByTestId('rf-base-edge')).toHaveAttribute(
      'd',
      'M 100,200 C 220,160 170,340 300,280',
    );
    expect(screen.getByTestId('mm-association-label').style.transform).toBe(
      `translate(-50%, -50%) translate(${expectedMidX}px, ${expectedMidY}px)`,
    );
  });

  it('renders tangent guides and nopan/nodrag handles when selected, scales drag delta by zoom via Pointer Capture, and coalesces into 1 Undo step', () => {
    const { store, assocId } = setupStoreWithAssociation();

    const { rerender } = render(
      <MindMapStoreContext.Provider value={store}>
        <AssociationEdge
          id={assocId}
          source="a"
          target="b"
          sourceX={0}
          sourceY={100}
          targetX={200}
          targetY={100}
          sourcePosition={'right' as never}
          targetPosition={'left' as never}
          selected={false}
          data={{ kind: 'association', associationId: assocId, zoom: 0.5 }}
        />
      </MindMapStoreContext.Provider>,
    );

    // Unselected: zero guide lines, handles, or floating toolbar
    expect(screen.queryByTestId('mm-association-guides')).toBeNull();
    expect(screen.queryByTestId('mm-association-handle-1')).toBeNull();
    expect(screen.queryByTestId('mm-association-toolbar')).toBeNull();

    // Select the association edge
    rerender(
      <MindMapStoreContext.Provider value={store}>
        <AssociationEdge
          id={assocId}
          source="a"
          target="b"
          sourceX={0}
          sourceY={100}
          targetX={200}
          targetY={100}
          sourcePosition={'right' as never}
          targetPosition={'left' as never}
          selected
          data={{ kind: 'association', associationId: assocId, zoom: 0.5 }}
        />
      </MindMapStoreContext.Provider>,
    );

    const guide1 = screen.getByTestId('mm-association-guide-1');
    const guide2 = screen.getByTestId('mm-association-guide-2');
    expect(guide1).toHaveAttribute('x1', '0');
    expect(guide1).toHaveAttribute('y1', '100');
    expect(guide1).toHaveAttribute('x2', '100');
    expect(guide1).toHaveAttribute('y2', '100');
    expect(guide2).toHaveAttribute('x1', '200');
    expect(guide2).toHaveAttribute('x2', '100');

    const handle1 = screen.getByTestId('mm-association-handle-1');
    const handle2 = screen.getByTestId('mm-association-handle-2');
    expect(handle1.className).toContain('nopan');
    expect(handle1.className).toContain('nodrag');
    expect(handle2.className).toContain('nopan');
    expect(handle2.className).toContain('nodrag');

    const setCaptureSpy = vi.fn();
    const releaseCaptureSpy = vi.fn();
    Object.defineProperty(handle1, 'setPointerCapture', {
      value: setCaptureSpy,
      configurable: true,
    });
    Object.defineProperty(handle1, 'hasPointerCapture', {
      value: () => true,
      configurable: true,
    });
    Object.defineProperty(handle1, 'releasePointerCapture', {
      value: releaseCaptureSpy,
      configurable: true,
    });

    const historyBeforeDrag = store.getState().history.past.length;

    // Drag Handle 1 across 5 continuous frames at zoom = 0.5
    fireEvent.pointerDown(handle1, {
      pointerId: 7,
      pointerType: 'mouse',
      button: 0,
      clientX: 100,
      clientY: 100,
    });
    expect(setCaptureSpy).toHaveBeenCalledWith(7);

    for (let step = 1; step <= 5; step += 1) {
      fireEvent.pointerMove(handle1, {
        pointerId: 7,
        pointerType: 'mouse',
        clientX: 100 + step * 6, // +30px screen -> +60px flow at zoom=0.5
        clientY: 100 - step * 4, // -20px screen -> -40px flow at zoom=0.5
      });
    }

    fireEvent.pointerUp(handle1, { pointerId: 7, pointerType: 'mouse' });
    expect(releaseCaptureSpy).toHaveBeenCalledWith(7);

    const updated = store.getState().document.associations!.find((a) => a.id === assocId)!;
    expect(updated.controlOffset1).toEqual({ dx: 60, dy: -40 });
    expect(store.getState().history.past.length).toBe(historyBeforeDrag + 1);
    expect(screen.getByTestId('mm-association-guide-1')).toHaveAttribute('x2', '160');
    expect(screen.getByTestId('mm-association-guide-1')).toHaveAttribute('y2', '60');

    // Single undo restores default auto curve
    act(() => {
      store.getState().undo();
    });
    const undone = store.getState().document.associations!.find((a) => a.id === assocId)!;
    expect(undone.controlOffset1).toBeUndefined();
    expect(screen.getByTestId('mm-association-guide-1')).toHaveAttribute('x2', '100');
  });

  it('resets both control points to auto smooth curve on handle double-click or toolbar reset button', () => {
    const { store, assocId } = setupStoreWithAssociation();
    store.getState().updateAssociationCurve(assocId, {
      controlOffset1: { dx: 45, dy: -35 },
      controlOffset2: { dx: -25, dy: 50 },
    });

    render(
      <MindMapStoreContext.Provider value={store}>
        <AssociationEdge
          id={assocId}
          source="a"
          target="b"
          sourceX={0}
          sourceY={0}
          targetX={200}
          targetY={0}
          sourcePosition={'right' as never}
          targetPosition={'left' as never}
          selected
          data={{ kind: 'association', associationId: assocId }}
        />
      </MindMapStoreContext.Provider>,
    );

    expect(screen.getByTestId('mm-association-reset-curve')).toHaveAttribute(
      'data-has-custom-curve',
      'true',
    );

    // 1. Double-click Handle 2 -> resets both offsets
    fireEvent.doubleClick(screen.getByTestId('mm-association-handle-2'));
    let assoc = store.getState().document.associations!.find((a) => a.id === assocId)!;
    expect(assoc.controlOffset1).toBeUndefined();
    expect(assoc.controlOffset2).toBeUndefined();
    expect(screen.getByTestId('rf-base-edge')).toHaveAttribute('d', 'M 0,0 C 100,0 100,0 200,0');

    // Re-apply custom curve and test toolbar Reset Curve button
    act(() => {
      store.getState().updateAssociationCurve(assocId, {
        controlOffset1: { dx: 30, dy: 40 },
        controlOffset2: { dx: -15, dy: -20 },
      });
    });
    expect(screen.getByTestId('rf-base-edge')).toHaveAttribute(
      'd',
      'M 0,0 C 130,40 85,-20 200,0',
    );

    fireEvent.click(screen.getByTestId('mm-association-reset-curve'));
    assoc = store.getState().document.associations!.find((a) => a.id === assocId)!;
    expect(assoc.controlOffset1).toBeUndefined();
    expect(assoc.controlOffset2).toBeUndefined();
    expect(screen.getByTestId('mm-association-reset-curve')).toHaveAttribute(
      'data-has-custom-curve',
      'false',
    );
  });

  it('switches arrowMode across end, both (orient=auto-start-reverse), and none from the selected toolbar', () => {
    const { store, assocId } = setupStoreWithAssociation();

    render(
      <MindMapStoreContext.Provider value={store}>
        <AssociationEdge
          id={assocId}
          source="a"
          target="b"
          sourceX={0}
          sourceY={0}
          targetX={240}
          targetY={60}
          sourcePosition={'right' as never}
          targetPosition={'left' as never}
          selected
          data={{ kind: 'association', associationId: assocId }}
        />
      </MindMapStoreContext.Provider>,
    );

    const baseEdge = screen.getByTestId('rf-base-edge');
    const marker = screen.getByTestId('mm-association-arrow-marker');
    expect(marker).toHaveAttribute('orient', 'auto-start-reverse');

    // Default 'end': markerEnd active, markerStart empty
    expect(baseEdge.getAttribute('data-marker-end')).toContain('url(#mm-assoc-arrow-');
    expect(baseEdge.getAttribute('data-marker-start')).toBe('');
    expect(screen.getByTestId('mm-association-arrow-end')).toHaveAttribute('aria-pressed', 'true');

    // Switch to 'both': both markerStart and markerEnd active
    fireEvent.click(screen.getByTestId('mm-association-arrow-both'));
    expect(store.getState().document.associations![0]!.arrowMode).toBe('both');
    expect(baseEdge.getAttribute('data-marker-start')).toContain('url(#mm-assoc-arrow-');
    expect(baseEdge.getAttribute('data-marker-end')).toContain('url(#mm-assoc-arrow-');
    expect(screen.getByTestId('mm-association-arrow-both')).toHaveAttribute('aria-pressed', 'true');

    // Switch to 'none': no marker in DOM, both markerStart and markerEnd empty
    fireEvent.click(screen.getByTestId('mm-association-arrow-none'));
    expect(store.getState().document.associations![0]!.arrowMode).toBe('none');
    expect(screen.queryByTestId('mm-association-arrow-marker')).toBeNull();
    expect(baseEdge.getAttribute('data-marker-start')).toBe('');
    expect(baseEdge.getAttribute('data-marker-end')).toBe('');
    expect(screen.getByTestId('mm-association-arrow-none')).toHaveAttribute('aria-pressed', 'true');
  });

  it('uses Pointer Capture without raw window/document addEventListener in AssociationEdge.tsx', () => {
    const source = readFileSync(
      resolve(
        process.cwd(),
        'src/features/mindmap/components/mindmap/edges/AssociationEdge.tsx',
      ),
      'utf8',
    );
    expect(source).toContain('setPointerCapture');
    expect(source).not.toMatch(/\b(window|document)\.addEventListener\b/);
  });

  it('wires controlOffset1, controlOffset2, arrowMode, and live getZoom through useCanvasAssociationMode', () => {
    const { store, assocId, nodeA, nodeB } = setupStoreWithAssociation();
    store.getState().updateAssociationCurve(assocId, {
      controlOffset1: { dx: 18, dy: -12 },
      controlOffset2: { dx: -14, dy: 22 },
      arrowMode: 'both',
    });

    let capturedData: AssociationEdgeData | undefined;
    const Probe: React.FC = () => {
      const containerRef = React.useRef<HTMLDivElement | null>(null);
      const compEndRef = React.useRef(0);
      const rfInstance = React.useMemo(
        () =>
          ({
            getZoom: () => 1.75,
            screenToFlowPosition: (p: { x: number; y: number }) => p,
          }) as never,
        [],
      );
      const layoutNodes = React.useMemo(
        () => [
          { id: nodeA, position: { x: 0, y: 0 }, data: {} },
          { id: nodeB, position: { x: 200, y: 80 }, data: {} },
        ],
        [],
      );
      const mode = useCanvasAssociationMode({
        canvasContainerRef: containerRef,
        reactFlowInstance: rfInstance,
        storeApi: store,
        layoutNodes: layoutNodes as never,
        associations: store.getState().document.associations,
        focusedNodeId: null,
        selection: [],
        associationModeRequest: 0,
        isCanvasActive: false,
        reciteMode: false,
        openAssociationContextMenu: vi.fn(),
        lastCompositionEndAtRef: compEndRef,
      });
      capturedData = mode.associationEdges[0]?.data as AssociationEdgeData | undefined;
      return null;
    };

    render(<Probe />);
    expect(capturedData?.controlOffset1).toEqual({ dx: 18, dy: -12 });
    expect(capturedData?.controlOffset2).toEqual({ dx: -14, dy: 22 });
    expect(capturedData?.arrowMode).toBe('both');
    expect(capturedData?.getZoom?.()).toBe(1.75);
  });
});
