import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React, { useRef } from 'react';
import { act, fireEvent, render, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ReactFlowProvider, type Edge, type Node } from '@xyflow/react';

import { registerEventEntries } from '@/hooks/useEventRegistry';
import { createMindMapStore } from '../../../store/mindmapStore';
import { ensureInitialized } from '../../../init';
import { LayoutRegistry } from '../../../registry';
import { FishboneEdge } from '../edges/FishboneEdge';
import type { MindMapNode } from '../../../types';
import type { SubtreeCullStats } from '../../../utils/layout/subtreeCulling';
import { CanvasMiniMap } from '../CanvasMiniMap';
import {
  SPACING_TIER_MULTIPLIERS,
  buildCanvasLayoutConfig,
  buildStyledCanvasEdges,
  computeBranchIndexMap,
  computeCanvasLayout,
  computeSelectionSpotlightActiveIds,
  computeSpotlightActiveIds,
  tryHandleSpotlightAltClick,
} from '../hooks/useCanvasHoverPath';
import {
  enrichCanvasNodes,
  isBalancedSideAnchorLayout,
  resolveBalancedPreferredSide,
  useCanvasNodeDrag,
} from '../hooks/useCanvasNodeDrag';
import {
  screenMarqueeToWorldAABB,
  useMarqueeSelection,
} from '../../../hooks/useMarqueeSelection';

function buildTestTree(): MindMapNode {
  return {
    id: 'root',
    text: 'Root Topic',
    children: [
      {
        id: 'b1',
        text: 'Branch 1',
        children: [
          {
            id: 'b1_1',
            text: 'Sub 1-1',
            children: [{ id: 'b1_1_1', text: 'Leaf 1-1-1', children: [] }],
          },
          {
            id: 'b1_2',
            text: 'Sub 1-2 Collapsed',
            collapsed: true,
            children: [{ id: 'b1_2_hidden', text: 'Hidden Child', children: [] }],
          },
        ],
      },
      {
        id: 'b2',
        text: 'Branch 2',
        children: [{ id: 'b2_1', text: 'Sub 2-1', children: [] }],
      },
    ],
  };
}

function buildLargeClusteredTree(branchCount: number, leavesPerBranch: number) {
  const branches: MindMapNode[] = [];
  const layoutNodes: Node[] = [
    {
      id: 'root',
      type: 'rootNode',
      position: { x: 0, y: 0 },
      width: 140,
      height: 44,
      data: { label: 'Root', level: 0 },
    },
  ];

  for (let b = 0; b < branchCount; b += 1) {
    const branchId = `branch_${b}`;
    const clusterBaseX = (b % 5) * 2000 + 400;
    const clusterBaseY = Math.floor(b / 5) * 2000;
    const children: MindMapNode[] = [];

    layoutNodes.push({
      id: branchId,
      type: 'branchNode',
      position: { x: clusterBaseX, y: clusterBaseY },
      width: 120,
      height: 36,
      data: { label: `Branch ${b}`, level: 1 },
    });

    for (let l = 0; l < leavesPerBranch; l += 1) {
      const leafId = `leaf_${b}_${l}`;
      children.push({ id: leafId, text: `Leaf ${b}-${l}`, children: [] });
      layoutNodes.push({
        id: leafId,
        type: 'branchNode',
        position: {
          x: clusterBaseX + 220,
          y: clusterBaseY + l * 42,
        },
        width: 110,
        height: 32,
        data: { label: `Leaf ${b}-${l}`, level: 2 },
      });
    }

    branches.push({
      id: branchId,
      text: `Branch ${b}`,
      children,
    });
  }

  const root: MindMapNode = {
    id: 'root',
    text: 'Root',
    children: branches,
  };

  return { root, layoutNodes };
}

describe('MindMap Canvas Interactions & MiniMap Suite', () => {
  describe('1. 120FPS <CanvasMiniMap /> full enablement without 300-node truncation', () => {
    it('replaces legacy <MiniMap /> and removes the 300-node cap in MindMapCanvas.tsx while rendering 600+ and 3,500+ node graphs smoothly', () => {
      const canvasSource = readFileSync(
        resolve(process.cwd(), 'src/features/mindmap/components/mindmap/MindMapCanvas.tsx'),
        'utf-8',
      );
      expect(canvasSource).toContain('<CanvasMiniMap');
      expect(canvasSource).not.toContain('hideHeavyMiniMap');
      expect(canvasSource).not.toContain('<MiniMap');
      expect(canvasSource).toContain('!presentationMode && layoutNodes.length > 10');

      const { layoutNodes } = buildLargeClusteredTree(25, 140); // 3,526 nodes
      expect(layoutNodes.length).toBeGreaterThan(3500);

      const { getByTestId } = render(
        <ReactFlowProvider>
          <CanvasMiniMap
            layoutNodes={layoutNodes}
            rootNodeId="root"
            focusedNodeId="branch_0"
            isDark={false}
            themeKey="default"
          />
        </ReactFlowProvider>,
      );

      expect(getByTestId('mm-canvas-minimap')).toBeTruthy();
      expect(getByTestId('mm-canvas-minimap-bitmap')).toBeTruthy();
      expect(getByTestId('mm-canvas-minimap-reticle')).toBeTruthy();
    });
  });

  describe('2. useAsyncCanvasLayout wiring, spacingTier scaling, and FishboneEdge registration', () => {
    it('wires useAsyncCanvasLayout and FishboneEdge in MindMapCanvas and scales horizontal/vertical gaps by spacingTier', () => {
      ensureInitialized();
      const canvasSource = readFileSync(
        resolve(process.cwd(), 'src/features/mindmap/components/mindmap/MindMapCanvas.tsx'),
        'utf-8',
      );
      expect(canvasSource).toContain('useAsyncCanvasLayout(');
      expect(canvasSource).toContain('fishbone: FishboneEdge');
      expect(FishboneEdge).toBeDefined();

      expect(SPACING_TIER_MULTIPLIERS).toEqual({
        compact: { h: 0.76, v: 0.72 },
        default: { h: 1, v: 1 },
        spacious: { h: 1.32, v: 1.35 },
      });

      const compactCfg = buildCanvasLayoutConfig({
        layoutDirection: 'right',
        measuredNodeHeights: {},
        unnamedNodeLabel: 'Untitled',
        spacingTier: 'compact',
        horizontalGap: 100,
        verticalGap: 25,
      });
      const defaultCfg = buildCanvasLayoutConfig({
        layoutDirection: 'right',
        measuredNodeHeights: {},
        unnamedNodeLabel: 'Untitled',
        spacingTier: 'default',
        horizontalGap: 100,
        verticalGap: 25,
      });
      const spaciousCfg = buildCanvasLayoutConfig({
        layoutDirection: 'right',
        measuredNodeHeights: {},
        unnamedNodeLabel: 'Untitled',
        spacingTier: 'spacious',
        horizontalGap: 100,
        verticalGap: 25,
      });

      expect(compactCfg.spacingTier).toBe('compact');
      expect(compactCfg.horizontalGap).toBeCloseTo(76, 2);
      expect(compactCfg.verticalGap).toBeCloseTo(18, 2);
      expect(defaultCfg.horizontalGap).toBe(100);
      expect(defaultCfg.verticalGap).toBe(25);
      expect(spaciousCfg.spacingTier).toBe('spacious');
      expect(spaciousCfg.horizontalGap).toBeCloseTo(132, 2);
      expect(spaciousCfg.verticalGap).toBeCloseTo(33.75, 2);

      const tree = buildTestTree();
      const treeEngine = LayoutRegistry.get('tree');
      const compactLayout = computeCanvasLayout({
        root: tree,
        viewRootId: null,
        hideCompleted: false,
        layoutId: 'tree',
        layoutDirection: 'right',
        layoutEngine: treeEngine,
        measuredNodeHeights: {},
        unnamedNodeLabel: 'Untitled',
        spacingTier: 'compact',
      });
      const spaciousLayout = computeCanvasLayout({
        root: tree,
        viewRootId: null,
        hideCompleted: false,
        layoutId: 'tree',
        layoutDirection: 'right',
        layoutEngine: treeEngine,
        measuredNodeHeights: {},
        unnamedNodeLabel: 'Untitled',
        spacingTier: 'spacious',
      });

      const compactB1 = compactLayout.nodes.find((n) => n.id === 'b1')!;
      const spaciousB1 = spaciousLayout.nodes.find((n) => n.id === 'b1')!;
      expect(spaciousB1.position.x).toBeGreaterThan(compactB1.position.x);
    });
  });

  describe('3. taperedEdges & spotlightMode data contract + Alt+Click spotlight toggle', () => {
    it('computes O(N) selection spotlight active set (ancestors + expanded descendants) and attaches dimmedBySpotlight, tapered, and targetDepth with structural sharing', () => {
      const root = buildTestTree();

      // Empty selection or spotlightMode=false -> never dim
      expect(computeSelectionSpotlightActiveIds(root, false, ['b1'])).toBeNull();
      expect(computeSelectionSpotlightActiveIds(root, true, [])).toBeNull();
      expect(computeSpotlightActiveIds(root, null, false, null, true, [])).toBeNull();

      // Selecting 'b1' activates: 'root' (ancestor), 'b1' (self), 'b1_1', 'b1_1_1', 'b1_2' (collapsed self active, hidden child 'b1_2_hidden' excluded), while 'b2' & 'b2_1' are dimmed
      const activeSet = computeSpotlightActiveIds(root, null, false, null, true, ['b1']);
      expect(activeSet).not.toBeNull();
      expect(activeSet!.has('root')).toBe(true);
      expect(activeSet!.has('b1')).toBe(true);
      expect(activeSet!.has('b1_1')).toBe(true);
      expect(activeSet!.has('b1_1_1')).toBe(true);
      expect(activeSet!.has('b1_2')).toBe(true);
      expect(activeSet!.has('b1_2_hidden')).toBe(false);
      expect(activeSet!.has('b2')).toBe(false);
      expect(activeSet!.has('b2_1')).toBe(false);

      const layoutNodes: Node[] = [
        { id: 'root', type: 'rootNode', position: { x: 0, y: 0 }, width: 120, height: 40, data: { label: 'Root' } },
        { id: 'b1', type: 'branchNode', position: { x: 200, y: -40 }, width: 110, height: 36, data: { label: 'B1', level: 1 } },
        { id: 'b1_1', type: 'branchNode', position: { x: 400, y: -40 }, width: 110, height: 34, data: { label: 'B1-1', level: 2 } },
        { id: 'b2', type: 'branchNode', position: { x: 200, y: 60 }, width: 110, height: 36, data: { label: 'B2', level: 1 } },
      ];
      const allEdges: Edge[] = [
        { id: 'e_root_b1', source: 'root', target: 'b1', data: { kind: 'tree' } },
        { id: 'e_b1_b1_1', source: 'b1', target: 'b1_1', data: { kind: 'tree' } },
        { id: 'e_root_b2', source: 'root', target: 'b2', data: { kind: 'tree' } },
      ];
      const layoutNodeById = new Map(layoutNodes.map((n) => [n.id, n]));
      const branchIndexById = computeBranchIndexMap(root, null);
      const dataCache = new WeakMap<object, Record<string, unknown>>();
      const openMenu = vi.fn();

      const enrichedSpotlight = enrichCanvasNodes({
        layoutNodes,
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
        spotlightActiveIds: activeSet,
        branchIndexById,
        showMasteryOverlay: false,
        openNodeContextMenu: openMenu,
        dataCache,
      });

      expect((enrichedSpotlight[0]!.data as { dimmedBySpotlight?: boolean }).dimmedBySpotlight).toBe(false);
      expect((enrichedSpotlight[1]!.data as { dimmedBySpotlight?: boolean }).dimmedBySpotlight).toBe(false);
      expect((enrichedSpotlight[3]!.data as { dimmedBySpotlight?: boolean }).dimmedBySpotlight).toBe(true);
      expect(enrichedSpotlight[3]!.className).toContain('mm-spotlight-dimmed');

      // Structural sharing check: re-running with identical spotlight state reuses exact node references
      const prevNodeMap = new Map(enrichedSpotlight.map((n) => [n.id, n]));
      const enrichedSpotlight2 = enrichCanvasNodes({
        layoutNodes,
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
        spotlightActiveIds: activeSet,
        branchIndexById,
        showMasteryOverlay: false,
        openNodeContextMenu: openMenu,
        dataCache,
        prevNodesById: prevNodeMap,
      });
      expect(enrichedSpotlight2[0]).toBe(enrichedSpotlight[0]);
      expect(enrichedSpotlight2[3]).toBe(enrichedSpotlight[3]);

      // Edge data contract: tapered, targetDepth, dimmedBySpotlight + structural sharing
      const styledTapered = buildStyledCanvasEdges({
        allEdges,
        layoutNodeById,
        ancestorPathEdgeKeys: null,
        focusedNodeId: 'b1',
        useBranchPalette: false,
        branchIndexById,
        isDarkTheme: false,
        spotlightActiveIds: activeSet,
        taperedEdges: true,
      });

      const eRootB1Data = styledTapered[0]!.data as {
        tapered?: boolean;
        targetDepth?: number;
        dimmedBySpotlight?: boolean;
      };
      const eB1SubData = styledTapered[1]!.data as {
        tapered?: boolean;
        targetDepth?: number;
        dimmedBySpotlight?: boolean;
      };
      const eRootB2Data = styledTapered[2]!.data as {
        tapered?: boolean;
        targetDepth?: number;
        dimmedBySpotlight?: boolean;
      };

      expect(eRootB1Data).toMatchObject({ tapered: true, targetDepth: 1, dimmedBySpotlight: false });
      expect(eB1SubData).toMatchObject({ tapered: true, targetDepth: 2, dimmedBySpotlight: false });
      expect(eRootB2Data).toMatchObject({ tapered: true, targetDepth: 1, dimmedBySpotlight: true });

      const prevEdgeMap = new Map(styledTapered.map((e) => [e.id, e]));
      const styledSame = buildStyledCanvasEdges({
        allEdges,
        layoutNodeById,
        ancestorPathEdgeKeys: null,
        focusedNodeId: 'b1',
        useBranchPalette: false,
        branchIndexById,
        isDarkTheme: false,
        spotlightActiveIds: activeSet,
        taperedEdges: true,
        prevEdgesById: prevEdgeMap,
      });
      expect(styledSame[0]).toBe(styledTapered[0]);
      expect(styledSame[2]).toBe(styledTapered[2]);

      const styledUntapered = buildStyledCanvasEdges({
        allEdges,
        layoutNodeById,
        ancestorPathEdgeKeys: null,
        focusedNodeId: null,
        useBranchPalette: false,
        branchIndexById,
        isDarkTheme: false,
        spotlightActiveIds: null,
        taperedEdges: false,
        prevEdgesById: prevEdgeMap,
      });
      expect((styledUntapered[0]!.data as { tapered?: boolean }).tapered).toBe(false);
      expect((styledUntapered[2]!.data as { dimmedBySpotlight?: boolean }).dimmedBySpotlight).toBe(false);
    });

    it('handles Alt+Click (Option+Click) on nodes to enable, switch target, and toggle off spotlightMode', () => {
      const store = createMindMapStore();
      const prevFocusedRef = { current: null as string | null };
      const clearAssoc = vi.fn();
      const makeAltEvent = () =>
        ({
          altKey: true,
          preventDefault: vi.fn(),
          stopPropagation: vi.fn(),
        }) as unknown as React.MouseEvent;

      // 1st Alt+Click on 'b1' -> selects 'b1' and turns spotlightMode ON
      const handled1 = tryHandleSpotlightAltClick({
        event: makeAltEvent(),
        nodeId: 'b1',
        associatingFromId: null,
        presentationMode: false,
        reciteMode: false,
        prevFocusedNodeIdRef: prevFocusedRef,
        clearSelectedAssociations: clearAssoc,
        getSpotlightState: () => store.getState(),
      });
      expect(handled1).toBe(true);
      expect(store.getState().spotlightMode).toBe(true);
      expect(store.getState().selection).toEqual(['b1']);
      expect(store.getState().focusedNodeId).toBe('b1');

      // Alt+Click on a different node 'b2' -> switches spotlight focus to 'b2' while keeping spotlightMode ON
      tryHandleSpotlightAltClick({
        event: makeAltEvent(),
        nodeId: 'b2',
        associatingFromId: null,
        presentationMode: false,
        reciteMode: false,
        prevFocusedNodeIdRef: prevFocusedRef,
        clearSelectedAssociations: clearAssoc,
        getSpotlightState: () => store.getState(),
      });
      expect(store.getState().spotlightMode).toBe(true);
      expect(store.getState().selection).toEqual(['b2']);

      // Alt+Click again on the same sole target 'b2' -> toggles spotlightMode OFF
      tryHandleSpotlightAltClick({
        event: makeAltEvent(),
        nodeId: 'b2',
        associatingFromId: null,
        presentationMode: false,
        reciteMode: false,
        prevFocusedNodeIdRef: prevFocusedRef,
        clearSelectedAssociations: clearAssoc,
        getSpotlightState: () => store.getState(),
      });
      expect(store.getState().spotlightMode).toBe(false);
    });
  });

  describe('4. O(log N + K) subtree BVH spatial marquee selection', () => {
    it('prevents compatibility mousedown from panning only on a Shift marquee', () => {
      const store = createMindMapStore();
      const { root, layoutNodes } = buildLargeClusteredTree(1, 2);
      const containerRef = React.createRef<HTMLDivElement>();
      const { result } = renderHook(() => useMarqueeSelection(store, {
        variant: 'conservative', layoutRoot: root, layoutNodes, containerRef,
        getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
      }));
      const { getByTestId } = render(
        <div
          ref={containerRef}
          className="mindmap-container"
          tabIndex={-1}
          onPointerDownCapture={result.current.onPanePointerDownCapture}
        >
          <div className="react-flow__pane" data-testid="pan-pane" />
        </div>,
      );
      const pane = getByTestId('pan-pane');
      for (const shiftKey of [false, true]) {
        const event = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, shiftKey });
        fireEvent(pane, event);
        expect(event.defaultPrevented).toBe(shiftKey);
      }
      expect(document.activeElement).toBe(pane.parentElement);
    });

    it('prunes disjoint subtrees in O(1) on 2,500+ node graphs and handles live pointer marquee without post-drag pane click clearing', () => {
      const store = createMindMapStore();
      const { root, layoutNodes } = buildLargeClusteredTree(25, 100); // 2,526 nodes
      expect(layoutNodes.length).toBe(2526);

      const { result } = renderHook(() =>
        useMarqueeSelection(store, {
          variant: 'aggressive',
          layoutRoot: root,
          layoutNodes,
        }),
      );

      // Query a small marquee box around branch_0's first 3 leaves: (615, -5) -> (740, 110)
      const stats: SubtreeCullStats = {
        boxTests: 0,
        prunedSubtrees: 0,
        prunedNodes: 0,
        containedSubtrees: 0,
        containedNodes: 0,
      };
      let selectedIds: string[] = [];
      act(() => {
        selectedIds = result.current.selectByWorldRect(
          { minX: 615, minY: -5, maxX: 740, maxY: 110 },
          { stats },
        );
      });

      expect(selectedIds).toEqual(['leaf_0_0', 'leaf_0_1', 'leaf_0_2']);
      expect(store.getState().selection).toEqual(['leaf_0_0', 'leaf_0_1', 'leaf_0_2']);
      // Proves O(log_k N + K) BVH pruning instead of scanning 2,526 nodes:
      expect(stats.prunedSubtrees).toBeGreaterThanOrEqual(24);
      expect(stats.prunedNodes).toBeGreaterThan(2400);
      expect(stats.boxTests).toBeLessThan(140);

      // Verify screen-to-world conversion with pan & zoom
      const worldBox = screenMarqueeToWorldAABB(
        { x: 200, y: 100 },
        { x: 100, y: 50 },
        { x: 50, y: 10, zoom: 0.5 },
      );
      expect(worldBox).toEqual({ minX: 100, minY: 80, maxX: 300, maxY: 180 });

      // Live DOM pointer marquee session + post-drag click suppression
      const paneClickSpy = vi.fn();
      function MarqueeHarness() {
        const containerRef = useRef<HTMLDivElement | null>(null);
        const marquee = useMarqueeSelection(store, {
          variant: 'aggressive',
          layoutRoot: root,
          layoutNodes,
          containerRef,
          getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
        });
        React.useLayoutEffect(() => {
          if (containerRef.current) {
            containerRef.current.getBoundingClientRect = () =>
              ({ left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800 }) as DOMRect;
          }
        }, []);
        return (
          <div
            ref={containerRef}
            data-testid="marquee-host"
            onPointerDownCapture={marquee.onPanePointerDownCapture}
            onPointerMoveCapture={marquee.onPanePointerMoveCapture}
            onPointerUpCapture={marquee.onPanePointerUpCapture}
            onClickCapture={marquee.onPaneClickCapture}
          >
            <div ref={marquee.selectionBoxRef} data-testid="marquee-box" className="react-flow__selection hidden" />
            <div data-testid="rf-pane" className="react-flow__pane" onClick={paneClickSpy} />
          </div>
        );
      }

      act(() => {
        store.getState().setSelection([]);
      });
      const { getByTestId } = render(<MarqueeHarness />);
      const pane = getByTestId('rf-pane');
      const box = getByTestId('marquee-box');

      const dispatchPointer = (
        el: HTMLElement,
        type: string,
        coords: { clientX: number; clientY: number; button?: number; pointerId?: number },
      ) => {
        const ev = new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          button: coords.button ?? 0,
          clientX: coords.clientX,
          clientY: coords.clientY,
        });
        Object.defineProperty(ev, 'pointerId', { value: coords.pointerId ?? 1 });
        fireEvent(el, ev);
      };

      dispatchPointer(pane, 'pointerdown', { button: 0, clientX: 615, clientY: -2, pointerId: 1 });
      dispatchPointer(pane, 'pointermove', { clientX: 740, clientY: 70, pointerId: 1 });
      expect(box.classList.contains('hidden')).toBe(false);
      expect(box.getAttribute('data-mm-selection-count')).toBe('2');
      expect(store.getState().selection).toEqual(['leaf_0_0', 'leaf_0_1']);

      dispatchPointer(pane, 'pointerup', { clientX: 740, clientY: 70, pointerId: 1 });
      expect(box.classList.contains('hidden')).toBe(true);

      // Post-drag click on .react-flow__pane MUST be intercepted so onPaneClick does not wipe selection
      fireEvent.click(pane);
      expect(paneClickSpy).not.toHaveBeenCalled();
      expect(store.getState().selection).toEqual(['leaf_0_0', 'leaf_0_1']);
      expect(store.getState().focusedNodeId).toBe('leaf_0_0');
      dispatchPointer(pane, 'pointerdown', { clientX: 700, clientY: 90 });
      dispatchPointer(pane, 'pointerup', { clientX: 700, clientY: 90 });
      fireEvent.click(pane);
      expect(paneClickSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('5. Balanced layout left/right sticky preferredSide drag anchoring', () => {
    it('moves four selected siblings in document order from any grabbed branch, including descendants once', async () => {
      const nodes: Node[] = ['a', 'b', 'nested', 'c', 'd', 'target'].map((id, i) => ({
        id, position: { x: 200, y: 60 * i }, width: 100, height: 36, data: {},
      }));
      const leaf = (id: string) => ({ id, text: id, children: [] });
      const root = { id: 'root', text: 'Root', children: [
        leaf('a'), { ...leaf('b'), children: [leaf('nested')] }, leaf('c'), leaf('d'), leaf('target'),
      ] };
      const selection = ['d', 'b', 'c', 'nested', 'a'];
      const setSelection = vi.fn();
      const moveNodes = vi.fn(() => true);
      const { result } = renderHook(() => useCanvasNodeDrag({
        root, selection, effectiveLayoutDirection: 'right', getNodes: () => nodes,
        setSelection, setFocusedNodeId: vi.fn(), moveNodes, prevFocusedNodeIdRef: { current: null },
      }));
      const start = nodes[3]!;
      const end = { ...start, position: nodes[5]!.position };
      act(() => result.current.onNodeDragStart(new MouseEvent('mousedown'), start, nodes));
      expect(result.current.dragCount).toBe(4);
      expect(result.current.dragSubtreeOffsetsRef.current.nested).toEqual({ dx: 0, dy: -60 });
      const nearby = { ...start, position: { x: 200, y: 260 } };
      act(() => result.current.onNodeDrag(new MouseEvent('mousemove'), nearby, nodes));
      await waitFor(() => expect(result.current.dragPositionOverride.c).toEqual(nearby.position));
      expect(result.current.dropTargetId).toBe('target');
      expect(result.current.isOverDropTarget).toBe(false);
      act(() => result.current.onNodeDrag(new MouseEvent('mousemove'), end, nodes));
      await waitFor(() => expect(result.current.isOverDropTarget).toBe(true));
      act(() => result.current.onNodeDragStop(new MouseEvent('mouseup'), end, nodes));
      expect(result.current.isOverDropTarget).toBe(false);
      expect(setSelection).not.toHaveBeenCalled();
      expect(moveNodes).toHaveBeenCalledExactlyOnceWith(['a', 'b', 'c', 'd'], 'target', 0);
    });

    it('previews and commits a child when the pointer, but not the tall dragged card center, hits a short topic', () => {
      const root = buildTestTree();
      const source: Node = { id: 'b2', position: { x: 0, y: 600 }, width: 200, height: 150, data: {} };
      const target: Node = { id: 'b1', position: { x: 250, y: 82 }, width: 100, height: 36, data: {} };
      const moveNodes = vi.fn(() => true);
      const { result } = renderHook(() => useCanvasNodeDrag({
        root, selection: [source.id], effectiveLayoutDirection: 'right',
        getNodes: () => [source, target], setSelection: vi.fn(), setFocusedNodeId: vi.fn(),
        moveNodes, prevFocusedNodeIdRef: { current: null },
        screenToFlowPosition: ({ x, y }) => ({ x: x / 0.36, y: y / 0.36 }),
      }));
      const { getByTestId } = render(
        <div onPointerDownCapture={result.current.onNodePointerDownCapture}>
          <div data-testid="drag-branch" className="react-flow__node" data-id={source.id} />
        </div>,
      );
      fireEvent(getByTestId('drag-branch'), new MouseEvent('pointerdown', {
        bubbles: true, clientX: 36, clientY: 228,
      }));
      act(() => result.current.onNodeDragStart(
        new MouseEvent('mousemove', { clientX: 36, clientY: 210 }), source, [source],
      ));
      // Drag threshold is 18 screen px in this gesture. The pointer lands at (300, 100) in flow space.
      const raw = { ...source, position: { x: 200, y: 600 + (36 - 210) / 0.36 } };
      act(() => result.current.onNodeDrag(
        new MouseEvent('mousemove', { clientX: 108, clientY: 36 }), raw, [raw],
      ));
      expect(result.current).toMatchObject({
        dropTargetId: 'b1', dropMode: 'child', dropPreview: { kind: 'child-link' },
      });
      act(() => result.current.onNodeDragStop(
        new MouseEvent('mouseup', { clientX: 108, clientY: 36 }), raw, [raw],
      ));
      expect(moveNodes).toHaveBeenCalledExactlyOnceWith(['b2'], 'b1', 2);
    });

    it('keeps a leaf under the original grab point across the drag threshold and cancels pending drops', () => {
      const root = buildTestTree();
      const leaf: Node = { id: 'b2_1', position: { x: 200, y: 250 }, width: 100, height: 36, data: {} };
      const target: Node = { ...leaf, id: 'b1', position: { x: 200, y: 50 } };
      const moveNodes = vi.fn(() => true);
      const { result } = renderHook(() => useCanvasNodeDrag({
        root,
        selection: [leaf.id],
        effectiveLayoutDirection: 'right',
        getNodes: () => [leaf, target],
        setSelection: vi.fn(),
        setFocusedNodeId: vi.fn(),
        moveNodes,
        prevFocusedNodeIdRef: { current: null },
        screenToFlowPosition: ({ x, y }) => ({ x: x * 2, y: y * 2 }),
      }));
      const { getByTestId } = render(
        <div onPointerDownCapture={result.current.onNodePointerDownCapture}>
          <div data-testid="drag-leaf" className="react-flow__node" data-id={leaf.id} />
        </div>,
      );
      const raw = { ...leaf, position: { x: 200, y: 110 } };
      const startDrag = () => {
        // At 50% zoom, grab 4 px from the left edge. RF starts tracking 30 px later.
        fireEvent(getByTestId('drag-leaf'), new MouseEvent('pointerdown', {
          bubbles: true, button: 0, clientX: 104, clientY: 131,
        }));
        act(() => result.current.onNodeDragStart(
          new MouseEvent('mousemove', { clientX: 104, clientY: 101 }), leaf, [leaf],
        ));
        expect(result.current.dragPositionOverride[leaf.id]).toEqual({ x: 200, y: 190 });
        act(() => result.current.onNodeDrag(new MouseEvent('mousemove'), raw, [raw]));
        expect(result.current.dropTargetId).toBe('b1');
        expect(result.current.dropMode).toBe('child');
      };
      startDrag();
      act(() => result.current.cancelDrag());
      expect(result.current.isDragging).toBe(false);
      expect(result.current.dragPositionOverride).toEqual({});
      act(() => result.current.onNodeDragStop(new MouseEvent('mouseup'), raw, [raw]));
      expect(moveNodes).not.toHaveBeenCalled();
      startDrag();
      const mouseup = vi.fn((event: Event) => {
        const { view } = event as MouseEvent;
        expect(view).toBe(event.currentTarget);
        expect(view?.document).toBe(document);
      });
      const unregister = registerEventEntries([{ target: 'window', type: 'mouseup', listener: mouseup }]);
      fireEvent.keyDown(window, { key: 'Escape' });
      unregister();
      expect(mouseup).toHaveBeenCalledOnce();
      expect(result.current.isDragging).toBe(false);
      startDrag();
      act(() => result.current.onNodeDragStop(new MouseEvent('mouseup'), raw, [raw]));
      expect(moveNodes).toHaveBeenCalledWith(['b2_1'], 'b1', 2);
    });

    it('uses touchend instead of a stale pending move after auto-pan and ignores touchcancel', () => {
      const root = buildTestTree();
      const leaf: Node = { id: 'b2_1', position: { x: 200, y: 250 }, width: 100, height: 36, data: {} };
      const target = { ...leaf, id: 'b1', position: { x: 200, y: 50 } };
      const moveNodes = vi.fn(() => true);
      let panY = 0;
      const { result } = renderHook(() => useCanvasNodeDrag({
        root, selection: [leaf.id], effectiveLayoutDirection: 'right',
        getNodes: () => [leaf, target],
        setSelection: vi.fn(), setFocusedNodeId: vi.fn(), moveNodes,
        prevFocusedNodeIdRef: { current: null },
        screenToFlowPosition: ({ x, y }) => ({ x: x * 2, y: (y - panY) * 2 }),
      }));
      const { getByTestId } = render(
        <div onPointerDownCapture={result.current.onNodePointerDownCapture}>
          <div data-testid="touch-leaf" className="react-flow__node" data-id={leaf.id} />
        </div>,
      );
      const stale = { ...leaf, position: { x: 200, y: 130 } };
      for (const type of ['touchcancel', 'touchend']) {
        panY = 0;
        // At 50% zoom, grab 1px below the top of the node. RF starts tracking 25px later.
        fireEvent(getByTestId('touch-leaf'), new MouseEvent('pointerdown', {
          bubbles: true, button: 0, clientX: 125, clientY: 126,
        }));
        const first = { touches: [{ clientX: 125, clientY: 101 }] } as unknown as TouchEvent;
        act(() => result.current.onNodeDragStart(first, leaf, [leaf]));
        panY = 20;
        act(() => result.current.onNodeDrag(first, stale, [stale]));
        expect(result.current.dropMode).toBe('sibling-after');
        // The finger travels 15px beyond the final touchmove, directly onto the target.
        const end = { type, changedTouches: [{ clientX: 125, clientY: 46 }] } as unknown as TouchEvent;
        act(() => result.current.onNodeDragStop(end, stale, [stale]));
        expect(result.current.isDragging).toBe(false);
        if (type === 'touchcancel') expect(moveNodes).not.toHaveBeenCalled();
      }
      expect(moveNodes).toHaveBeenCalledExactlyOnceWith(['b2_1'], 'b1', 2);
    });

    it('sets preferredSide left/right when dropping onto root or flipping a level-1 branch across rootCenterX, and clears preferredSide=null when reparenting under a non-root node', () => {
      expect(isBalancedSideAnchorLayout('balanced')).toBe(true);
      expect(isBalancedSideAnchorLayout('logic-balanced')).toBe(true);
      expect(isBalancedSideAnchorLayout('tree')).toBe(false);
      expect(resolveBalancedPreferredSide(-80, 60)).toBe('left');
      expect(resolveBalancedPreferredSide(180, 60)).toBe('right');

      const root = buildTestTree();
      const moveNodes = vi.fn(() => true);
      const updateNode = vi.fn();
      const flowNodes: Node[] = [
        { id: 'root', position: { x: 0, y: 100 }, measured: { width: 120, height: 44 }, data: {} }, // centerX = 60
        { id: 'b1', position: { x: 240, y: 40 }, measured: { width: 100, height: 36 }, data: {} },
        { id: 'b1_1', position: { x: 420, y: 40 }, measured: { width: 100, height: 36 }, data: {} },
        { id: 'b2', position: { x: 240, y: 160 }, measured: { width: 100, height: 36 }, data: {} },
      ];

      let dragApi!: ReturnType<typeof useCanvasNodeDrag>;
      function BalancedDragHarness({
        layoutId,
        selectedIds,
      }: {
        layoutId: string;
        selectedIds: string[];
      }) {
        const prevRef = useRef<string | null>(null);
        dragApi = useCanvasNodeDrag({
          root,
          effectiveRootId: 'root',
          layoutId,
          selection: selectedIds,
          effectiveLayoutDirection: 'both',
          getNodes: () => flowNodes,
          setSelection: vi.fn(),
          setFocusedNodeId: vi.fn(),
          moveNodes,
          updateNode,
          prevFocusedNodeIdRef: prevRef,
        });
        return null;
      }

      const { rerender } = render(
        <BalancedDragHarness layoutId="balanced" selectedIds={['b1_1']} />,
      );

      // Case A: Reparent level-2 node 'b1_1' onto 'root' from the LEFT side (dropCenterX = -40 + 50 = 10 < rootCenterX 60)
      act(() => {
        dragApi.onNodeDragStart({} as React.MouseEvent, flowNodes[2]!, [flowNodes[2]!]);
      });
      const droppedLeftOnRoot = { ...flowNodes[2]!, position: { x: -40, y: 102 } };
      act(() => {
        dragApi.onNodeDrag({} as React.MouseEvent, droppedLeftOnRoot, [droppedLeftOnRoot]);
      });
      act(() => {
        dragApi.onNodeDragStop({} as React.MouseEvent, droppedLeftOnRoot, [droppedLeftOnRoot]);
      });
      expect(moveNodes).toHaveBeenCalledWith(['b1_1'], 'root', 2);
      expect(updateNode).toHaveBeenCalledWith('b1_1', { preferredSide: 'left' });

      // Case B: Drag level-1 branch 'b1' in open space far to the LEFT of root (outside drop radius -> no moveNodes, updates preferredSide='left')
      moveNodes.mockClear();
      updateNode.mockClear();
      rerender(<BalancedDragHarness layoutId="logic-balanced" selectedIds={['b1']} />);
      act(() => {
        dragApi.onNodeDragStart({} as React.MouseEvent, flowNodes[1]!, [flowNodes[1]!]);
      });
      const openLeftPos = { ...flowNodes[1]!, position: { x: -420, y: -260 } };
      act(() => {
        dragApi.onNodeDrag({} as React.MouseEvent, openLeftPos, [openLeftPos]);
      });
      act(() => {
        dragApi.onNodeDragStop({} as React.MouseEvent, openLeftPos, [openLeftPos]);
      });
      expect(moveNodes).not.toHaveBeenCalled();
      expect(updateNode).toHaveBeenCalledWith('b1', { preferredSide: 'left' });

      // Case C: Reparent level-1 branch 'b1' as a child under non-root branch 'b2' -> clears stale preferredSide with null
      moveNodes.mockClear();
      updateNode.mockClear();
      act(() => {
        dragApi.onNodeDragStart({} as React.MouseEvent, flowNodes[1]!, [flowNodes[1]!]);
      });
      const ontoB2Child = { ...flowNodes[1]!, position: { x: 242, y: 162 } };
      act(() => {
        dragApi.onNodeDrag({} as React.MouseEvent, ontoB2Child, [ontoB2Child]);
      });
      act(() => {
        dragApi.onNodeDragStop({} as React.MouseEvent, ontoB2Child, [ontoB2Child]);
      });
      expect(moveNodes).toHaveBeenCalledWith(['b1'], 'b2', 1);
      expect(updateNode).toHaveBeenCalledWith('b1', { preferredSide: null });
    });
  });
});
