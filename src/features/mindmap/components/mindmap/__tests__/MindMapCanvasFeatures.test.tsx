import React, { useRef } from 'react';
import { render, act, fireEvent } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import type { Edge, Node, ReactFlowInstance } from '@xyflow/react';
import type { MindMapNode } from '../../../types';
import { getBranchColor } from '../../../constants/colors';
import {
  COLORFUL_LIGHT_PALETTE,
  COLORFUL_DARK_PALETTE,
} from '../../../styles/themes/palettes';
import {
  useCanvasHoverPath,
  computeAncestorPathEdgeKeys,
  computeBranchIndexMap,
  computeSpotlightActiveIds,
  buildStyledCanvasEdges,
  buildMinimapBranchColorMap,
} from '../hooks/useCanvasHoverPath';
import {
  resolveChildAppendIndex,
  enrichCanvasNodes,
  computeStaticNodeHandles,
  useCanvasNodeDrag,
} from '../hooks/useCanvasNodeDrag';
import {
  useCanvasPointerHandlers,
  useOffscreenEditViewportRescue,
} from '../hooks/useCanvasPointerHandlers';
import { EMPTY_ASSOCIATION_EDGES } from '../hooks/useCanvasAssociationMode';
import { buildDropSpatialGrid, queryDropSpatialGrid } from '../../../utils/dropTarget';
import { collapseDeepBranchesForEmbedPreview } from '../MindMapEmbed';
import {
  buildInitialXmindCollapsedIds,
  flattenVisibleXmindRows,
  type XmindPreviewNode,
} from '@/features/learning-hub/apps/views/XmindPreview';
import {
  buildCanvasThemeVars,
  useCanvasZoomShortcuts,
  useCanvasEditAutoZoom,
  useCanvasSpotlightCamera,
  CanvasBottomControls,
  CanvasTopBanners,
} from '../CanvasBottomControls';
import { darkTheme, defaultTheme } from '../../../styles/themes';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (_key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? _key,
    }),
  };
});

vi.mock('@xyflow/react', async () => {
  const actual = await vi.importActual<typeof import('@xyflow/react')>('@xyflow/react');
  return {
    ...actual,
    Controls: (props: { showFitView?: boolean; showInteractive?: boolean; className?: string }) => (
      <div
        data-testid="mock-rf-controls"
        data-show-fit-view={String(props.showFitView ?? true)}
        data-show-interactive={String(props.showInteractive ?? true)}
        className={props.className}
      />
    ),
    useReactFlow: () => ({
      zoomTo: vi.fn(),
      zoomIn: vi.fn(),
      zoomOut: vi.fn(),
      fitView: vi.fn(),
      getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
      setViewport: vi.fn(),
      getNodes: () => [],
      getZoom: () => 1,
      setCenter: vi.fn(),
    }),
    useViewportStore: (selector: (s: { transform: [number, number, number] }) => unknown) =>
      selector({ transform: [0, 0, 1] }),
  };
});

function createSampleTree(): MindMapNode {
  return {
    id: 'root',
    text: 'Root',
    children: [
      {
        id: 'b1',
        text: 'Branch 1',
        children: [
          { id: 'b1-1', text: 'Leaf 1-1', children: [] },
          { id: 'b1-2', text: 'Leaf 1-2', children: [] },
        ],
      },
      {
        id: 'b2',
        text: 'Branch 2',
        children: [{ id: 'b2-1', text: 'Leaf 2-1', children: [] }],
      },
    ],
  };
}

function createSampleFlowGraph(): { nodes: Node[]; edges: Edge[] } {
  const nodes: Node[] = [
    { id: 'root', type: 'root', position: { x: 0, y: 0 }, data: { nodeId: 'root', label: 'Root' } },
    { id: 'b1', type: 'branch', position: { x: 200, y: 0 }, data: { nodeId: 'b1', label: 'Branch 1', level: 1 } },
    { id: 'b1-1', type: 'branch', position: { x: 400, y: -30 }, data: { nodeId: 'b1-1', label: 'Leaf 1-1', level: 2 } },
    { id: 'b1-2', type: 'branch', position: { x: 400, y: 30 }, data: { nodeId: 'b1-2', label: 'Leaf 1-2', level: 2 } },
    { id: 'b2', type: 'branch', position: { x: 200, y: 120 }, data: { nodeId: 'b2', label: 'Branch 2', level: 1 } },
    { id: 'b2-1', type: 'branch', position: { x: 400, y: 120 }, data: { nodeId: 'b2-1', label: 'Leaf 2-1', level: 2 } },
  ];
  const edges: Edge[] = [
    { id: 'e-root-b1', source: 'root', target: 'b1' },
    { id: 'e-b1-b1-1', source: 'b1', target: 'b1-1' },
    { id: 'e-b1-b1-2', source: 'b1', target: 'b1-2' },
    { id: 'e-root-b2', source: 'root', target: 'b2' },
    { id: 'e-b2-b2-1', source: 'b2', target: 'b2-1' },
  ];
  return { nodes, edges };
}

describe('MindMapCanvas M6 modular features & P0 fixes', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('1. Zero-rerender hover ancestor path (useCanvasHoverPath)', () => {
    it('toggles .mm-edge-hover-path directly on DOM edges with zero React re-renders and respects coarse pointer / dragging', () => {
      const root = createSampleTree();
      const { nodes, edges } = createSampleFlowGraph();
      let renderCount = 0;
      let handlers!: ReturnType<typeof useCanvasHoverPath>;

      function Harness({
        isCoarsePointer = false,
        isDragging = false,
        focusedNodeId = null as string | null,
      }) {
        renderCount += 1;
        const containerRef = useRef<HTMLDivElement>(null);
        const ancestorPathEdgeKeys = computeAncestorPathEdgeKeys(root, focusedNodeId);
        handlers = useCanvasHoverPath({
          canvasContainerRef: containerRef,
          root,
          edges,
          focusedNodeId,
          ancestorPathEdgeKeys,
          isCoarsePointer,
          isDragging,
        });
        return (
          <div ref={containerRef} className="mindmap-container">
            {edges.map((e) => (
              <div key={e.id} className="react-flow__edge" data-id={e.id} />
            ))}
          </div>
        );
      }

      const { container, rerender } = render(<Harness />);
      expect(renderCount).toBe(1);

      // Hovering b1-1 highlights root->b1 and b1->b1-1 with 0 React re-renders
      handlers.onNodeMouseEnter({} as React.MouseEvent, nodes[2]);
      expect(renderCount).toBe(1);
      expect(container.querySelector('[data-id="e-root-b1"]')?.classList.contains('mm-edge-hover-path')).toBe(true);
      expect(container.querySelector('[data-id="e-b1-b1-1"]')?.classList.contains('mm-edge-hover-path')).toBe(true);
      expect(container.querySelector('[data-id="e-root-b2"]')?.classList.contains('mm-edge-hover-path')).toBe(false);

      // Leaving removes the classes with 0 React re-renders
      handlers.onNodeMouseLeave();
      expect(renderCount).toBe(1);
      expect(container.querySelector('[data-id="e-root-b1"]')?.classList.contains('mm-edge-hover-path')).toBe(false);
      expect(container.querySelector('[data-id="e-b1-b1-1"]')?.classList.contains('mm-edge-hover-path')).toBe(false);

      // Starting drag clears active hover classes
      handlers.onNodeMouseEnter({} as React.MouseEvent, nodes[2]);
      expect(container.querySelector('[data-id="e-root-b1"]')?.classList.contains('mm-edge-hover-path')).toBe(true);
      rerender(<Harness isDragging />);
      expect(container.querySelector('[data-id="e-root-b1"]')?.classList.contains('mm-edge-hover-path')).toBe(false);

      // Coarse pointer skips hover highlighting completely
      rerender(<Harness isCoarsePointer />);
      handlers.onNodeMouseEnter({} as React.MouseEvent, nodes[2]);
      expect(container.querySelector('[data-id="e-root-b1"]')?.classList.contains('mm-edge-hover-path')).toBe(false);
    });
  });

  describe('2. Drag child drop appends to end (useCanvasNodeDrag)', () => {
    it('announces the target and distinguishes reparenting from sibling reordering outside the zoom layer', () => {
      const props = {
        dropTarget: createSampleTree().children[0],
        breadcrumbPath: [], associatingFromId: null, isCoarsePointer: false,
        onSetViewRootId: vi.fn(), onClearAssociationMode: vi.fn(),
      };
      const { getByRole, rerender } = render(<CanvasTopBanners {...props} dropMode="child" />);
      expect(getByRole('status')).toHaveTextContent('canvas.dropChild');
      expect(getByRole('status')).toHaveTextContent('Branch 1');
      rerender(<CanvasTopBanners {...props} dropMode="sibling-before" />);
      expect(getByRole('status')).toHaveTextContent('canvas.dropBefore');
      rerender(<CanvasTopBanners {...props} dropMode="sibling-after" />);
      expect(getByRole('status')).toHaveTextContent('canvas.dropAfter');
    });

    it('resolves child append index to target.children.length', () => {
      const root = createSampleTree();
      expect(resolveChildAppendIndex(root, 'b1')).toBe(2);
      expect(resolveChildAppendIndex(root, 'b2')).toBe(1);
      expect(resolveChildAppendIndex(root, 'b1-1')).toBe(0);
    });

    it('calls moveNodes with target.children.length when dropping onto a target node as child', () => {
      const root = createSampleTree();
      const moveNodes = vi.fn(() => true);
      const setSelection = vi.fn();
      const setFocusedNodeId = vi.fn();
      const flowNodes: Node[] = [
        { id: 'root', position: { x: 0, y: 0 }, measured: { width: 100, height: 40 }, data: {} },
        { id: 'b1', position: { x: 200, y: 0 }, measured: { width: 100, height: 40 }, data: {} },
        { id: 'b2', position: { x: 200, y: 120 }, measured: { width: 100, height: 40 }, data: {} },
      ];
      let dragApi!: ReturnType<typeof useCanvasNodeDrag>;

      function DragHarness() {
        const prevRef = useRef<string | null>(null);
        dragApi = useCanvasNodeDrag({
          root,
          selection: ['b2'],
          effectiveLayoutDirection: 'right',
          getNodes: () => flowNodes,
          setSelection,
          setFocusedNodeId,
          moveNodes,
          prevFocusedNodeIdRef: prevRef,
        });
        return null;
      }

      render(<DragHarness />);

      act(() => {
        dragApi.onNodeDragStart({} as React.MouseEvent, flowNodes[2], [flowNodes[2]]);
      });
      // Drag b2 directly over center of b1 (200, 0) -> child mode
      act(() => {
        dragApi.onNodeDrag(
          {} as React.MouseEvent,
          { ...flowNodes[2], position: { x: 200, y: 0 } },
          [flowNodes[2]],
        );
      });
      act(() => {
        dragApi.onNodeDragStop({} as React.MouseEvent, flowNodes[2], [flowNodes[2]]);
      });

      // b1 has 2 children (b1-1, b1-2), so b2 must be appended at index 2 (NOT 0)
      expect(moveNodes).toHaveBeenCalledWith(['b2'], 'b1', 2);
    });
  });

  describe('3. Mineral rainbow edges, MiniMap dark sync, Mastery overlay & Spotlight', () => {
    it('colors tree edges with getBranchColor when useBranchPalette is true and keeps default monochrome', () => {
      const root = createSampleTree();
      const { nodes, edges } = createSampleFlowGraph();
      const layoutNodeById = new Map(nodes.map((n) => [n.id, n]));
      const branchIndexById = computeBranchIndexMap(root, null);

      const colorfulLight = buildStyledCanvasEdges({
        allEdges: edges.map((e) => ({ ...e, data: { kind: 'tree' } })),
        layoutNodeById,
        ancestorPathEdgeKeys: null,
        focusedNodeId: null,
        useBranchPalette: true,
        branchIndexById,
        isDarkTheme: false,
        spotlightActiveIds: null,
      });

      // Root -> b1 (branchIndex 0, sourceLevel 0)
      expect(colorfulLight[0].style?.stroke).toContain(getBranchColor(0, 0, false));
      // b1 -> b1-1 (branchIndex 0, sourceLevel 1)
      expect(colorfulLight[1].style?.stroke).toContain(getBranchColor(0, 1, false));
      // Root -> b2 (branchIndex 1, sourceLevel 0)
      expect(colorfulLight[3].style?.stroke).toContain(getBranchColor(1, 0, false));

      const colorfulDark = buildStyledCanvasEdges({
        allEdges: edges.map((e) => ({ ...e, data: { kind: 'tree' } })),
        layoutNodeById,
        ancestorPathEdgeKeys: null,
        focusedNodeId: null,
        useBranchPalette: true,
        branchIndexById,
        isDarkTheme: true,
        spotlightActiveIds: null,
      });
      expect(colorfulDark[0].style?.stroke).toContain(getBranchColor(0, 0, true));

      const defaultTheme = buildStyledCanvasEdges({
        allEdges: edges.map((e) => ({ ...e, data: { kind: 'tree' } })),
        layoutNodeById,
        ancestorPathEdgeKeys: null,
        focusedNodeId: null,
        useBranchPalette: false,
        branchIndexById,
        isDarkTheme: false,
        spotlightActiveIds: null,
      });
      expect(defaultTheme[0].style?.stroke).toContain('var(--mm-edge)');

      // Structural sharing: switching focusedNodeId reuses unaffected edge references
      const prevEdgesById = new Map(defaultTheme.map((e) => [e.id, e]));
      const afterFocusB1 = buildStyledCanvasEdges({
        allEdges: edges.map((e) => ({ ...e, data: { kind: 'tree' } })),
        layoutNodeById,
        ancestorPathEdgeKeys: new Set(['root->b1']),
        focusedNodeId: 'b1',
        useBranchPalette: false,
        branchIndexById,
        isDarkTheme: false,
        spotlightActiveIds: null,
        prevEdgesById,
      });
      expect(afterFocusB1.find((e) => e.target === 'b1')).not.toBe(
        defaultTheme.find((e) => e.target === 'b1'),
      );
      expect(afterFocusB1.find((e) => e.target === 'b2')).toBe(
        defaultTheme.find((e) => e.target === 'b2'),
      );
    });

    it('updates MiniMap branch color map immediately when switching light/dark theme palettes', () => {
      const root = createSampleTree();
      const branchIndexById = computeBranchIndexMap(root, null);

      const lightMap = buildMinimapBranchColorMap(branchIndexById, COLORFUL_LIGHT_PALETTE);
      const darkMap = buildMinimapBranchColorMap(branchIndexById, COLORFUL_DARK_PALETTE);

      expect(lightMap.get('b1')).toBe(COLORFUL_LIGHT_PALETTE[0]);
      expect(lightMap.get('b1-1')).toBe(COLORFUL_LIGHT_PALETTE[0]);
      expect(darkMap.get('b1')).toBe(COLORFUL_DARK_PALETTE[0]);
      expect(darkMap.get('b1')).not.toBe(lightMap.get('b1'));
    });

    it('raises the drop target above a selected drag preview and restores its layout layer on leave', () => {
      const { nodes } = createSampleFlowGraph();
      const target = nodes.find(node => node.id === 'b2')!;
      target.zIndex = 7;
      const base: Parameters<typeof enrichCanvasNodes>[0] = {
        layoutNodes: nodes, rootId: 'root', focusedNodeId: 'b1', selection: ['b1'],
        agentEnteringIds: new Set(), agentExitingIds: new Set(), agentUpdatedIds: new Set(),
        isDragging: true, dragNodeId: 'b1', dragSubtreeOffsets: {},
        dropTargetId: target.id, dropMode: 'child', dropOrientation: 'vertical',
        excerptNodeTargetId: null, excerptNodeTargetMerge: false, spotlightActiveIds: null,
        branchIndexById: new Map(), showMasteryOverlay: false, openNodeContextMenu: vi.fn(),
        dataCache: new WeakMap(),
      };
      const hovering = enrichCanvasNodes(base);
      const prevNodesById = new Map(hovering.map(node => [node.id, node]));
      expect(prevNodesById.get(target.id)?.zIndex).toBeGreaterThan(1000);
      const leaving = enrichCanvasNodes({ ...base, dropTargetId: null, prevNodesById });
      expect(leaving.find(node => node.id === target.id)?.zIndex).toBe(7);
      expect(leaving[0]).toBe(hovering[0]);
    });

    it('injects branchIndex and FSRS masteryStatus into nodes while preserving React.memo cache stability', () => {
      const root = createSampleTree();
      const { nodes } = createSampleFlowGraph();
      const branchIndexById = computeBranchIndexMap(root, null);
      const cache = new WeakMap<object, Record<string, unknown>>();
      const openMenu = vi.fn();

      const first = enrichCanvasNodes({
        layoutNodes: nodes,
        rootId: 'root',
        focusedNodeId: null,
        selection: [],
        agentEnteringIds: new Set(),
        agentExitingIds: new Set(),
        agentUpdatedIds: new Set(),
        isDragging: false,
        dragNodeId: null,
        dragSubtreeOffsets: {},
        dropTargetId: null,
        dropMode: 'child',
        dropOrientation: 'vertical',
        excerptNodeTargetId: null,
        excerptNodeTargetMerge: false,
        spotlightActiveIds: null,
        branchIndexById,
        showMasteryOverlay: true,
        masteryStatusByNodeId: { root: 'mastered', b1: 'due', 'b2-1': 'struggling' },
        openNodeContextMenu: openMenu,
        dataCache: cache,
      });

      expect(first[0].data.showMasteryOverlay).toBe(true);
      expect(first[0].data.masteryStatus).toBe('mastered');
      expect(first[1].data.branchIndex).toBe(0);
      expect(first[1].data.masteryStatus).toBe('due');
      expect(first[4].data.branchIndex).toBe(1);

      // Updating only b1's mastery status must preserve data reference for untouched nodes (root, b2)
      const second = enrichCanvasNodes({
        layoutNodes: nodes,
        rootId: 'root',
        focusedNodeId: null,
        selection: [],
        agentEnteringIds: new Set(),
        agentExitingIds: new Set(),
        agentUpdatedIds: new Set(),
        isDragging: false,
        dragNodeId: null,
        dragSubtreeOffsets: {},
        dropTargetId: null,
        dropMode: 'child',
        dropOrientation: 'vertical',
        excerptNodeTargetId: null,
        excerptNodeTargetMerge: false,
        spotlightActiveIds: null,
        branchIndexById,
        showMasteryOverlay: true,
        masteryStatusByNodeId: { root: 'mastered', b1: 'learning', 'b2-1': 'struggling' },
        openNodeContextMenu: openMenu,
        dataCache: cache,
      });

      expect(second[0].data).toBe(first[0].data);
      expect(second[4].data).toBe(first[4].data);
      expect(second[1].data).not.toBe(first[1].data);
      expect(second[1].data.masteryStatus).toBe('learning');
    });

    it('dims non-active nodes and edges during Spotlight presentation mode', () => {
      const root = createSampleTree();
      const { nodes, edges } = createSampleFlowGraph();
      const layoutNodeById = new Map(nodes.map((n) => [n.id, n]));
      const branchIndexById = computeBranchIndexMap(root, null);
      const spotlightActiveIds = computeSpotlightActiveIds(root, null, true, 'b1');

      expect(spotlightActiveIds).not.toBeNull();
      expect(spotlightActiveIds?.has('root')).toBe(true);
      expect(spotlightActiveIds?.has('b1')).toBe(true);
      expect(spotlightActiveIds?.has('b1-1')).toBe(true);
      expect(spotlightActiveIds?.has('b2')).toBe(false);
      expect(spotlightActiveIds?.has('b2-1')).toBe(false);

      const enriched = enrichCanvasNodes({
        layoutNodes: nodes,
        rootId: 'root',
        focusedNodeId: null,
        selection: [],
        agentEnteringIds: new Set(),
        agentExitingIds: new Set(),
        agentUpdatedIds: new Set(),
        isDragging: false,
        dragNodeId: null,
        dragSubtreeOffsets: {},
        dropTargetId: null,
        dropMode: 'child',
        dropOrientation: 'vertical',
        excerptNodeTargetId: null,
        excerptNodeTargetMerge: false,
        spotlightActiveIds,
        branchIndexById,
        showMasteryOverlay: false,
        openNodeContextMenu: vi.fn(),
        dataCache: new WeakMap(),
      });

      expect(enriched.find((n) => n.id === 'root')?.className ?? '').not.toContain('mm-spotlight-dimmed');
      expect(enriched.find((n) => n.id === 'b1-1')?.className ?? '').not.toContain('mm-spotlight-dimmed');
      expect(enriched.find((n) => n.id === 'b2')?.className).toContain('mm-spotlight-dimmed');
      expect(enriched.find((n) => n.id === 'b2-1')?.className).toContain('mm-spotlight-dimmed');

      const styledEdges = buildStyledCanvasEdges({
        allEdges: edges.map((e) => ({ ...e, data: { kind: 'tree' } })),
        layoutNodeById,
        ancestorPathEdgeKeys: null,
        focusedNodeId: null,
        useBranchPalette: false,
        branchIndexById,
        isDarkTheme: false,
        spotlightActiveIds,
      });

      expect(styledEdges.find((e) => e.id === 'e-root-b1')?.className ?? '').not.toContain('mm-spotlight-dimmed');
      expect(styledEdges.find((e) => e.id === 'e-b1-b1-1')?.className ?? '').not.toContain('mm-spotlight-dimmed');
      expect(styledEdges.find((e) => e.id === 'e-root-b2')?.className).toContain('mm-spotlight-dimmed');
      expect(styledEdges.find((e) => e.id === 'e-b2-b2-1')?.className).toContain('mm-spotlight-dimmed');
    });
  });

  describe('4. Zoom shortcuts, CJK IME safety & low-zoom edit auto zoom-in', () => {
    it('handles Mod+0, Mod+1, Mod+=, Mod+- while ignoring inputs and IME composition', () => {
      const fitVisibleNodes = vi.fn(() => true);
      const zoomTo = vi.fn();
      const zoomIn = vi.fn();
      const zoomOut = vi.fn();
      const rfMock = { zoomTo, zoomIn, zoomOut } as unknown as ReactFlowInstance;
      const lastCompRef = { current: 0 };

      function ZoomHarness() {
        useCanvasZoomShortcuts({
          isCanvasActive: true,
          fitVisibleNodes,
          reactFlowInstance: rfMock,
          lastCompositionEndAtRef: lastCompRef,
        });
        return <input data-testid="text-input" />;
      }

      const { getByTestId } = render(<ZoomHarness />);

      fireEvent.keyDown(window.document, { key: '0', metaKey: true });
      expect(fitVisibleNodes).toHaveBeenCalledTimes(1);

      fireEvent.keyDown(window.document, { key: '1', metaKey: true });
      expect(zoomTo).toHaveBeenCalledWith(1, expect.any(Object));

      fireEvent.keyDown(window.document, { key: '=', ctrlKey: true });
      expect(zoomIn).toHaveBeenCalledTimes(1);

      fireEvent.keyDown(window.document, { key: '-', ctrlKey: true });
      expect(zoomOut).toHaveBeenCalledTimes(1);

      // Inside input -> ignored
      fireEvent.keyDown(getByTestId('text-input'), { key: '1', metaKey: true });
      expect(zoomTo).toHaveBeenCalledTimes(1);

      // During IME composition (keyCode 229) -> ignored
      fireEvent.keyDown(window.document, { key: '1', metaKey: true, keyCode: 229 });
      expect(zoomTo).toHaveBeenCalledTimes(1);

      // Within 100ms of Safari compositionend -> ignored
      lastCompRef.current = Date.now();
      fireEvent.keyDown(window.document, { key: '0', metaKey: true });
      expect(fitVisibleNodes).toHaveBeenCalledTimes(1);
    });

    it('auto-zooms to 0.85 when entering edit mode below 0.55 zoom, and delegates to ensureNodeVisible otherwise', () => {
      const setCenter = vi.fn();
      const ensureNodeVisible = vi.fn();
      let currentZoom = 0.4;
      const node: Node = {
        id: 'b1',
        position: { x: 100, y: 200 },
        measured: { width: 120, height: 40 },
        data: {},
      };
      const rfMock = {
        getNode: (id: string) => id === node.id ? node : undefined,
        getZoom: () => currentZoom,
        setCenter,
      } as unknown as ReactFlowInstance;

      function EditZoomHarness({ editingNodeId }: { editingNodeId: string | null }) {
        useCanvasEditAutoZoom({
          editingNodeId,
          reactFlowInstance: rfMock,
          ensureNodeVisible,
        });
        return null;
      }

      const { rerender } = render(<EditZoomHarness editingNodeId="b1" />);
      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(setCenter).toHaveBeenCalledWith(160, 220, expect.objectContaining({ zoom: 0.85 }));
      expect(ensureNodeVisible).not.toHaveBeenCalled();

      // At normal zoom (>= 0.55), delegates to ensureNodeVisible('b1', 'fully')
      setCenter.mockClear();
      currentZoom = 0.9;
      rerender(<EditZoomHarness editingNodeId={null} />);
      rerender(<EditZoomHarness editingNodeId="b1" />);
      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(setCenter).not.toHaveBeenCalled();
      expect(ensureNodeVisible).toHaveBeenCalledWith('b1', 'fully');
    });
  });

  describe('5. Controls dedup & canvas contracts', () => {
    it('keeps desktop controls while touch uses just the percentage reset and no zoom step buttons', () => {
      const { queryByTestId, container, rerender } = render(
        <CanvasBottomControls
          isCoarsePointer={false}
          reciteMode={false}
          showMobileToolbar={false}
          dragMode="select"
          setDragMode={vi.fn()}
          onFitView={vi.fn()}
          onAddTopic={vi.fn()}
        />,
      );

      expect(queryByTestId('mock-rf-controls')).toBeNull();
      expect(container.querySelector('.mm-canvas-wheel-toggle')).toBeNull();
      expect(container.querySelector('.mm-shortcut-hint-pill')).toBeNull();
      expect(container.querySelector('[data-testid="mm-shortcut-hint-pill"]')).toBeNull();

      rerender(
        <CanvasBottomControls
          isCoarsePointer
          reciteMode={false}
          showMobileToolbar={false}
          dragMode="select"
          setDragMode={vi.fn()}
          onFitView={vi.fn()}
          onAddTopic={vi.fn()}
        />,
      );
      expect(queryByTestId('mock-rf-controls')).toBeNull();
      expect(container.querySelector('.mm-canvas-mode-switch')).toBeNull();
      expect(container.querySelector('.mm-canvas-zoom-indicator')).toHaveTextContent('100%');
      expect(container.querySelectorAll('.mm-canvas-touch-actions button')).toHaveLength(2);
      rerender(
        <CanvasBottomControls isCoarsePointer reciteMode={false} showMobileToolbar
          dragMode="select" setDragMode={vi.fn()} onFitView={vi.fn()} onAddTopic={vi.fn()} />,
      );
      expect(container.querySelectorAll('.mm-canvas-touch-actions button')).toHaveLength(1);
      expect(container.querySelector('.mm-canvas-zoom-indicator')).toBeTruthy();
    });

    it('satisfies MindMapCanvas modular size (<1100 lines), multi-select menu retention, MiniMap glass, and Background dots contracts', () => {
      const canvasSource = readFileSync(
        resolve(process.cwd(), 'src/features/mindmap/components/mindmap/MindMapCanvas.tsx'),
        'utf-8',
      );
      const lineCount = canvasSource.split('\n').length;
      expect(lineCount).toBeLessThan(1100);
      // Preserves multi-selection on right click
      expect(canvasSource).toContain('state.selection.length > 1 && state.selection.includes(nodeId)');
      // Passes onAiNodeAction to CanvasContextMenu
      expect(canvasSource).toContain('onAiNodeAction={onAiNodeAction}');
      // MiniMap no longer overrides glass surface with inline backgroundColor
      expect(canvasSource).not.toContain("backgroundColor: 'var(--mm-bg-elevated)'");
      // Background uses --mm-border token via color-mix instead of opacity: 0.3 or hardcoded --border
      expect(canvasSource).not.toContain('style={{ opacity: 0.3 }}');
      expect(canvasSource).toContain('color="color-mix(in srgb, var(--mm-border) 55%, transparent)"');
      // Uses effectiveLayoutDirection and effectiveRootId consistently
      expect(canvasSource).toContain('layoutDirection: effectiveLayoutDirection');
      expect(canvasSource).toContain('layoutDirection={effectiveLayoutDirection}');
      expect(canvasSource).toContain('rootId: effectiveRootId');
      expect(canvasSource).toContain('state.addNode(effectiveRootId)');
      // Presentation mode hides MiniMap and unlocks direct left-drag pan
      expect(canvasSource).toContain('!presentationMode && layoutNodes.length > 10');
      expect(canvasSource).toContain('panOnDrag={presentationMode ? true : marqueeProps.panOnDrag}');
    });

    it('hides bottom chrome controls in presentationMode to avoid colliding with MindMapPresentationBar', () => {
      const { container, rerender } = render(
        <CanvasBottomControls
          isCoarsePointer={false}
          reciteMode={false}
          presentationMode
          showMobileToolbar={false}
          dragMode="select"
          setDragMode={vi.fn()}
          onFitView={vi.fn()}
          onAddTopic={vi.fn()}
        />,
      );

      expect(container.querySelector('.mm-canvas-mode-switch')).toBeNull();
      expect(container.querySelector('.mm-shortcut-hint-pill')).toBeNull();

      rerender(
        <CanvasBottomControls
          isCoarsePointer
          reciteMode={false}
          presentationMode
          showMobileToolbar={false}
          dragMode="select"
          setDragMode={vi.fn()}
          onFitView={vi.fn()}
          onAddTopic={vi.fn()}
        />,
      );
      expect(container.querySelector('.mm-canvas-touch-actions')).toBeNull();
    });

    it('prevents Spotlight camera stealing on doc edits, guards initial fitView, and resets overview when branch returns to null', () => {
      const { nodes } = createSampleFlowGraph();
      const fitView = vi.fn(() => Promise.resolve(true));
      const fitVisibleNodes = vi.fn(() => true);
      const hasFitViewRef = { current: false };
      const nodesRef = { current: nodes };

      function SpotlightHarness({
        presentationMode,
        presentationBranchId,
        activeIds,
      }: {
        presentationMode: boolean;
        presentationBranchId: string | null;
        activeIds: Set<string> | null;
      }) {
        useCanvasSpotlightCamera({
          presentationMode,
          presentationBranchId,
          isCanvasReady: true,
          spotlightActiveIds: activeIds,
          nodesRef,
          hasFitViewRef,
          fitView,
          fitVisibleNodes,
        });
        return null;
      }

      const { rerender } = render(
        <SpotlightHarness
          presentationMode
          presentationBranchId="b1"
          activeIds={new Set(['root', 'b1', 'b1-1'])}
        />,
      );

      // Immediately marks hasFitViewRef so initial mount fitView(0) will not fight it
      expect(hasFitViewRef.current).toBe(true);
      act(() => {
        vi.advanceTimersByTime(60);
      });
      expect(fitView).toHaveBeenCalledTimes(1);

      // Re-rendering with a brand new Set reference (simulating document edit) must NOT re-trigger fitView
      rerender(
        <SpotlightHarness
          presentationMode
          presentationBranchId="b1"
          activeIds={new Set(['root', 'b1', 'b1-1', 'b1-2'])}
        />,
      );
      act(() => {
        vi.advanceTimersByTime(60);
      });
      expect(fitView).toHaveBeenCalledTimes(1);

      // Switching back to full overview (branchId -> null) while still in presentationMode resets camera
      rerender(
        <SpotlightHarness
          presentationMode
          presentationBranchId={null}
          activeIds={null}
        />,
      );
      act(() => {
        vi.advanceTimersByTime(60);
      });
      expect(fitVisibleNodes).toHaveBeenCalledTimes(1);
    });

    it('supplements dark text/border/elevated tokens when explicit dark theme is used in light app mode', () => {
      const darkInLight = buildCanvasThemeVars(darkTheme, false) as Record<string, string>;
      expect(darkInLight['--mm-bg']).toBe(darkTheme.canvas?.background);
      expect(darkInLight['--mm-text']).toBe(darkTheme.node?.branch?.foreground);
      expect(darkInLight['--mm-text-secondary']).toBe(darkTheme.node?.leaf?.foreground);
      expect(darkInLight['--mm-border']).toBe(darkTheme.edge?.stroke);
      expect(darkInLight['--mm-bg-elevated']).toBe(darkTheme.node?.branch?.background);

      const lightInLight = buildCanvasThemeVars(defaultTheme, false) as Record<string, string>;
      expect(lightInLight['--mm-text']).toBeUndefined();
    });

    it('treats rootNode type as sourceLevel 0 in buildStyledCanvasEdges', () => {
      const root = createSampleTree();
      const nodes: Node[] = [
        { id: 'root', type: 'rootNode', position: { x: 0, y: 0 }, data: { nodeId: 'root', label: 'Root' } },
        { id: 'b1', type: 'branchNode', position: { x: 200, y: 0 }, data: { nodeId: 'b1', label: 'Branch 1', level: 1 } },
      ];
      const edges: Edge[] = [
        { id: 'e-root-b1', source: 'root', target: 'b1', data: { kind: 'tree' } },
      ];
      const styled = buildStyledCanvasEdges({
        allEdges: edges,
        layoutNodeById: new Map(nodes.map((n) => [n.id, n])),
        ancestorPathEdgeKeys: null,
        focusedNodeId: null,
        useBranchPalette: true,
        branchIndexById: computeBranchIndexMap(root, null),
        isDarkTheme: false,
        spotlightActiveIds: null,
      });

      expect((styled[0].data as { sourceLevel?: number }).sourceLevel).toBe(0);
      expect(styled[0].style?.strokeWidth).toBe('var(--mm-hover-stroke-width, 1.8px)');
      expect(styled[0].style?.stroke).toContain(getBranchColor(0, 0, false));
    });

    it('resets drag state on window blur, Escape, disabled toggle, and dragged node deletion, and locks effectiveRootId', () => {
      const root = createSampleTree();
      const moveNodes = vi.fn(() => true);
      const flowNodes: Node[] = [
        { id: 'root', position: { x: 0, y: 0 }, measured: { width: 100, height: 40 }, data: {} },
        { id: 'b1', position: { x: 200, y: 0 }, measured: { width: 100, height: 40 }, data: {} },
        { id: 'b2', position: { x: 200, y: 120 }, measured: { width: 100, height: 40 }, data: {} },
      ];
      let dragApi!: ReturnType<typeof useCanvasNodeDrag>;

      function InterruptDragHarness({
        tree,
        effectiveRootId = 'root',
        disabled = false,
      }: {
        tree: MindMapNode;
        effectiveRootId?: string;
        disabled?: boolean;
      }) {
        const prevRef = useRef<string | null>(null);
        dragApi = useCanvasNodeDrag({
          root: tree,
          effectiveRootId,
          disabled,
          selection: ['b2'],
          effectiveLayoutDirection: 'right',
          getNodes: () => flowNodes,
          setSelection: vi.fn(),
          setFocusedNodeId: vi.fn(),
          moveNodes,
          prevFocusedNodeIdRef: prevRef,
        });
        return null;
      }

      const { rerender } = render(<InterruptDragHarness tree={root} />);

      // 1. Window blur resets dragging
      act(() => {
        dragApi.onNodeDragStart({} as React.MouseEvent, flowNodes[2], [flowNodes[2]]);
      });
      expect(dragApi.isDragging).toBe(true);
      act(() => {
        window.dispatchEvent(new Event('blur'));
      });
      expect(dragApi.isDragging).toBe(false);
      expect(dragApi.dragPositionOverride).toEqual({});

      // 2. Escape resets dragging and stops propagation so outer listeners don't receive it
      const downstreamListener = vi.fn();
      window.addEventListener('keydown', downstreamListener);
      act(() => {
        dragApi.onNodeDragStart({} as React.MouseEvent, flowNodes[2], [flowNodes[2]]);
      });
      expect(dragApi.isDragging).toBe(true);
      const escEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      act(() => {
        window.dispatchEvent(escEvent);
      });
      expect(escEvent.defaultPrevented).toBe(true);
      expect(downstreamListener).not.toHaveBeenCalled();
      window.removeEventListener('keydown', downstreamListener);
      expect(dragApi.isDragging).toBe(false);

      // 3. Disabled flip resets dragging
      act(() => {
        dragApi.onNodeDragStart({} as React.MouseEvent, flowNodes[2], [flowNodes[2]]);
      });
      expect(dragApi.isDragging).toBe(true);
      rerender(<InterruptDragHarness tree={root} disabled />);
      expect(dragApi.isDragging).toBe(false);

      // 4. Dragged node disappearing from tree resets dragging
      rerender(<InterruptDragHarness tree={root} disabled={false} />);
      act(() => {
        dragApi.onNodeDragStart({} as React.MouseEvent, flowNodes[2], [flowNodes[2]]);
      });
      expect(dragApi.isDragging).toBe(true);
      const treeWithoutB2: MindMapNode = { ...root, children: [root.children[0]] };
      rerender(<InterruptDragHarness tree={treeWithoutB2} />);
      expect(dragApi.isDragging).toBe(false);

      // 5. effectiveRootId (viewRootId) cannot be dragged
      rerender(<InterruptDragHarness tree={root} effectiveRootId="b2" />);
      act(() => {
        dragApi.onNodeDragStart({} as React.MouseEvent, flowNodes[2], [flowNodes[2]]);
      });
      expect(dragApi.isDragging).toBe(false);
    });

    it('waits for isCanvasReady and prefers final layoutNodeById coordinates in useCanvasEditAutoZoom', () => {
      const setCenter = vi.fn();
      const ensureNodeVisible = vi.fn();
      const animatedNode: Node = {
        id: 'b1',
        position: { x: 10, y: 20 },
        measured: { width: 120, height: 40 },
        data: {},
      };
      const finalLayoutNode: Node = {
        id: 'b1',
        position: { x: 500, y: 300 },
        width: 120,
        height: 40,
        data: {},
      };
      const rfMock = {
        getNode: (id: string) => id === animatedNode.id ? animatedNode : undefined,
        getZoom: () => 0.4,
        setCenter,
      } as unknown as ReactFlowInstance;

      function EditZoomReadyHarness({
        editingNodeId,
        isCanvasReady,
      }: {
        editingNodeId: string | null;
        isCanvasReady: boolean;
      }) {
        useCanvasEditAutoZoom({
          editingNodeId,
          isCanvasReady,
          layoutNodeById: new Map([['b1', finalLayoutNode]]),
          reactFlowInstance: rfMock,
          ensureNodeVisible,
        });
        return null;
      }

      const { rerender } = render(<EditZoomReadyHarness editingNodeId="b1" isCanvasReady={false} />);
      act(() => {
        vi.advanceTimersByTime(120);
      });
      expect(setCenter).not.toHaveBeenCalled();

      rerender(<EditZoomReadyHarness editingNodeId="b1" isCanvasReady />);
      act(() => {
        vi.advanceTimersByTime(100);
      });
      // Targets final layout coordinates (500 + 60, 300 + 20) instead of mid-animation (10, 20)
      expect(setCenter).toHaveBeenCalledWith(560, 320, expect.objectContaining({ zoom: 0.85 }));
    });
  });

  describe('6. Canvas virtualization, static handles, spatial grid & embed hardening', () => {
    it('keeps onlyRenderVisibleElements={!isExporting} active during editing and rescues offscreen edited nodes synchronously', () => {
      const canvasSource = readFileSync(
        resolve(process.cwd(), 'src/features/mindmap/components/mindmap/MindMapCanvas.tsx'),
        'utf-8',
      );
      expect(canvasSource).toContain('onlyRenderVisibleElements={!isExporting}');
      expect(canvasSource).not.toContain('!editingNodeId && !editingNoteNodeId');
      expect(canvasSource).not.toContain('prevMeasureScopeRef.current.layoutDirection !== layoutDirection');

      const setCenter = vi.fn();
      const offscreenNode: Node = {
        id: 'offscreen-edit',
        position: { x: 2400, y: 1800 },
        width: 140,
        height: 40,
        data: {},
      };
      const visibleNode: Node = {
        id: 'visible-edit',
        position: { x: 120, y: 100 },
        width: 120,
        height: 40,
        data: {},
      };
      const layoutNodeById = new Map<string, Node>([
        ['offscreen-edit', offscreenNode],
        ['visible-edit', visibleNode],
      ]);
      const rfMock = {
        getNodes: () => [offscreenNode, visibleNode],
        getZoom: () => 0.7,
        flowToScreenPosition: (p: { x: number; y: number }) => p,
        setCenter,
      } as unknown as ReactFlowInstance;

      function RescueHarness({
        editingNodeId = null as string | null,
        editingNoteNodeId = null as string | null,
      }) {
        const containerRef = useRef<HTMLDivElement>(null);
        const rfMeasuredRef = useRef(new Map<string, { width: number; height: number }>());
        React.useLayoutEffect(() => {
          if (containerRef.current) {
            containerRef.current.getBoundingClientRect = () =>
              ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 } as DOMRect);
          }
        }, []);
        useOffscreenEditViewportRescue({
          editingNodeId,
          editingNoteNodeId,
          isCanvasReady: true,
          canvasContainerRef: containerRef,
          layoutNodeById,
          rfMeasuredRef,
          reactFlowInstance: rfMock,
        });
        return <div ref={containerRef} />;
      }

      const { rerender } = render(<RescueHarness editingNodeId="visible-edit" />);
      expect(setCenter).not.toHaveBeenCalled();

      rerender(<RescueHarness editingNodeId="offscreen-edit" />);
      expect(setCenter).toHaveBeenCalledWith(
        2470,
        1820,
        expect.objectContaining({ zoom: 0.85, duration: 0 }),
      );

      setCenter.mockClear();
      rerender(<RescueHarness editingNoteNodeId="offscreen-edit" />);
      expect(setCenter).not.toHaveBeenCalled(); // same active target already rescued
      rerender(<RescueHarness editingNoteNodeId={null} />);
      rerender(<RescueHarness editingNoteNodeId="offscreen-edit" />);
      expect(setCenter).toHaveBeenCalledTimes(1);
    });

    it('precomputes deterministic measured and static handles for rootNode (both/single), branchNode (box/underline), and connectorNode while preserving reference stability', () => {
      const bothHandles = computeStaticNodeHandles('rootNode', { sourcePosition: 'both' }, 160, 48);
      expect(bothHandles).toHaveLength(2);
      expect(bothHandles[0]).toMatchObject({ id: 'left', type: 'source', position: 'left' });
      expect(bothHandles[1]).toMatchObject({ id: 'right', type: 'source', position: 'right' });

      const underlineHandles = computeStaticNodeHandles(
        'branchNode',
        { level: 2, targetPosition: 'left', sourcePosition: 'right' },
        120,
        34,
      );
      expect(underlineHandles).toHaveLength(2);
      expect(underlineHandles[0].y).toBe(32);
      expect(underlineHandles[1].y).toBe(32);

      const connectorHandles = computeStaticNodeHandles('connectorNode', { direction: 'down' }, 2, 2);
      expect(connectorHandles).toHaveLength(2);
      expect(connectorHandles[0].position).toBe('top');
      expect(connectorHandles[1].position).toBe('bottom');

      const root = createSampleTree();
      const { nodes } = createSampleFlowGraph();
      const branchIndexById = computeBranchIndexMap(root, null);
      const cache = new WeakMap<object, Record<string, unknown>>();
      const openMenu = vi.fn();

      const first = enrichCanvasNodes({
        layoutNodes: nodes.map((n) => ({ ...n, width: 120, height: 38 })),
        rootId: 'root',
        focusedNodeId: 'b1',
        selection: ['b1'],
        agentEnteringIds: new Set(),
        agentExitingIds: new Set(),
        agentUpdatedIds: new Set(),
        isDragging: false,
        dragNodeId: null,
        dragSubtreeOffsets: {},
        dropTargetId: null,
        dropMode: 'child',
        dropOrientation: 'vertical',
        excerptNodeTargetId: null,
        excerptNodeTargetMerge: false,
        spotlightActiveIds: null,
        branchIndexById,
        showMasteryOverlay: false,
        openNodeContextMenu: openMenu,
        dataCache: cache,
      });

      expect(first.every((n) => n.measured?.width === 120 && Array.isArray(n.handles) && n.handles.length > 0)).toBe(true);
      const prevMap = new Map(first.map((n) => [n.id, n]));

      const second = enrichCanvasNodes({
        layoutNodes: nodes.map((n) => ({ ...n, width: 120, height: 38 })),
        rootId: 'root',
        focusedNodeId: 'b2',
        selection: ['b2'],
        agentEnteringIds: new Set(),
        agentExitingIds: new Set(),
        agentUpdatedIds: new Set(),
        isDragging: false,
        dragNodeId: null,
        dragSubtreeOffsets: {},
        dropTargetId: null,
        dropMode: 'child',
        dropOrientation: 'vertical',
        excerptNodeTargetId: null,
        excerptNodeTargetMerge: false,
        spotlightActiveIds: null,
        branchIndexById,
        showMasteryOverlay: false,
        openNodeContextMenu: openMenu,
        dataCache: cache,
        prevNodesById: prevMap,
      });

      // Unchanged nodes keep exact object identity; changed selection node still reuses static handles array
      expect(second[2]).toBe(first[2]);
      expect(second[1].handles).toBe(first[1].handles);
      expect(EMPTY_ASSOCIATION_EDGES).toHaveLength(0);
    });

    it('queries 2D spatial grid in O(1) neighborhood and clamps effectiveRootId (viewRootId) drops to child mode so focused-branch nodes never vanish', () => {
      const candidates = Array.from({ length: 2000 }, (_, i) => ({
        id: `n_${i}`,
        x: (i % 50) * 320,
        y: Math.floor(i / 50) * 180,
        width: 120,
        height: 40,
      }));
      const grid = buildDropSpatialGrid(candidates);
      const nearby = queryDropSpatialGrid(grid, 640 + 60, 360 + 20, 150);
      expect(nearby.some((c) => c.id === 'n_102')).toBe(true);
      expect(nearby.length).toBeLessThan(12);

      // Focus branch mode: effectiveRootId = 'b1' (whose parent in document.root is 'root').
      // Dragging 'b1-2' onto top edge of 'b1' MUST clamp to child of 'b1', NEVER sibling under 'root'!
      const root = createSampleTree();
      const moveNodes = vi.fn(() => true);
      const flowNodes: Node[] = [
        { id: 'b1', position: { x: 0, y: 100 }, measured: { width: 120, height: 48 }, data: {} },
        { id: 'b1-1', position: { x: 240, y: 60 }, measured: { width: 120, height: 36 }, data: {} },
        { id: 'b1-2', position: { x: 240, y: 140 }, measured: { width: 120, height: 36 }, data: {} },
      ];
      let dragApi!: ReturnType<typeof useCanvasNodeDrag>;

      function FocusedRootDragHarness() {
        const prevRef = useRef<string | null>(null);
        dragApi = useCanvasNodeDrag({
          root,
          effectiveRootId: 'b1',
          selection: ['b1-2'],
          effectiveLayoutDirection: 'right',
          getNodes: () => flowNodes,
          setSelection: vi.fn(),
          setFocusedNodeId: vi.fn(),
          moveNodes,
          prevFocusedNodeIdRef: prevRef,
        });
        return null;
      }

      render(<FocusedRootDragHarness />);
      act(() => {
        dragApi.onNodeDragStart({} as React.MouseEvent, flowNodes[2], [flowNodes[2]]);
      });
      // Drag 'b1-2' to the extreme top band of 'b1' (y = 82 -> well above b1 center 124)
      act(() => {
        dragApi.onNodeDrag(
          {} as React.MouseEvent,
          { ...flowNodes[2], position: { x: 0, y: 64 } },
          [flowNodes[2]],
        );
      });
      expect(dragApi.dropTargetId).toBe('b1');
      expect(dragApi.dropMode).toBe('child');
      act(() => {
        dragApi.onNodeDragStop({} as React.MouseEvent, flowNodes[2], [flowNodes[2]]);
      });
      expect(moveNodes).toHaveBeenCalledWith(['b1-2'], 'b1', 2);
    });

    it('keeps pointer handlers reference-stable across assoc/touch wrapper re-allocations', () => {
      const root = createSampleTree();
      const storeApi = {
        getState: () => ({
          document: { root },
          selection: [] as string[],
          focusedNodeId: null,
          editingNodeId: null,
          setSelection: vi.fn(),
          setFocusedNodeId: vi.fn(),
          setEditingNodeId: vi.fn(),
          setEditingNoteNodeId: vi.fn(),
          addAssociation: vi.fn(),
          moveNode: vi.fn(),
        }),
      } as unknown as Parameters<typeof useCanvasPointerHandlers>[0]['storeApi'];

      const clearAssociationMode = vi.fn();
      const setSelectedAssociationId = vi.fn();
      const setEditingAssociationId = vi.fn();
      const cancelLongPress = vi.fn();
      const suppressNextNodeClick = vi.fn();
      const openMobileNodeActions = vi.fn();
      const openNodeContextMenu = vi.fn();
      const closeContextMenu = vi.fn();
      const suppressNodeClickRef = { current: false };
      const rfMeasuredRef = { current: new Map<string, { width: number; height: number }>() };
      const prevFocusedRef = { current: null as string | null };

      let latest!: ReturnType<typeof useCanvasPointerHandlers>;
      function HandlerHarness({ tick }: { tick: number }) {
        void tick;
        latest = useCanvasPointerHandlers({
          root: { ...root },
          storeApi,
          assoc: {
            associatingFromId: null,
            clearAssociationMode,
            setSelectedAssociationId,
            setEditingAssociationId,
          },
          touch: {
            suppressNodeClickRef,
            cancelLongPress,
            suppressNextNodeClick,
            openMobileNodeActions,
          },
          isCoarsePointer: false,
          reciteMode: false,
          rfMeasuredRef,
          prevFocusedNodeIdRef: prevFocusedRef,
          openNodeContextMenu,
          closeContextMenu,
        });
        return null;
      }

      const { rerender } = render(<HandlerHarness tick={0} />);
      const firstHandlers = latest;
      rerender(<HandlerHarness tick={1} />);
      expect(latest).toBe(firstHandlers);
      expect(latest.onNodeClick).toBe(firstHandlers.onNodeClick);
      expect(latest.onConnect).toBe(firstHandlers.onConnect);
    });

    it('hardens MindMapEmbed and XmindPreview with virtualization, deep-branch auto-collapse, and shad Tooltip', () => {
      const embedSource = readFileSync(
        resolve(process.cwd(), 'src/features/mindmap/components/mindmap/MindMapEmbed.tsx'),
        'utf-8',
      );
      expect(embedSource).toContain('onlyRenderVisibleElements');
      expect(embedSource).toContain('MindMapStoreContext.Provider');
      expect(embedSource).toContain('MindMapThemeContext.Provider');
      expect(embedSource).not.toContain('CommonTooltip');

      const deepDocRoot: MindMapNode = {
        id: 'r',
        text: 'Root',
        children: [
          {
            id: 'l1',
            text: 'L1',
            children: [
              {
                id: 'l2',
                text: 'L2',
                children: [{ id: 'l3', text: 'L3', children: [] }],
              },
            ],
          },
        ],
      };
      const collapsedPreview = collapseDeepBranchesForEmbedPreview(deepDocRoot, 2);
      expect(collapsedPreview.children[0].collapsed).toBeFalsy();
      expect(collapsedPreview.children[0].children[0].collapsed).toBe(true);
      expect(deepDocRoot.children[0].children[0].collapsed).toBeUndefined();

      // Build > 300 node XMind sheet and verify depth >= 2 branches auto-collapse
      const xmindRoot: XmindPreviewNode = {
        id: 'xr',
        title: 'XRoot',
        labels: [],
        children: Array.from({ length: 10 }, (_, b) => ({
          id: `xb_${b}`,
          title: `Branch ${b}`,
          labels: [],
          children: Array.from({ length: 8 }, (__, s) => ({
            id: `xs_${b}_${s}`,
            title: `Sub ${b}-${s}`,
            labels: [],
            children: Array.from({ length: 4 }, (___, l) => ({
              id: `xl_${b}_${s}_${l}`,
              title: `Leaf ${l}`,
              labels: [],
              children: [],
            })),
          })),
        })),
      };
      const collapsedSet = buildInitialXmindCollapsedIds({
        id: 'sheet_big',
        title: 'Big',
        root: xmindRoot,
        nodeCount: 411,
      });
      expect(collapsedSet.has('xb_0')).toBe(false);
      expect(collapsedSet.has('xs_0_0')).toBe(true);
      const flat = flattenVisibleXmindRows(xmindRoot, collapsedSet);
      // 1 root + 10 level-1 + 80 collapsed level-2 = 91 visible rows instead of 411!
      expect(flat).toHaveLength(91);
    });
  });
});
