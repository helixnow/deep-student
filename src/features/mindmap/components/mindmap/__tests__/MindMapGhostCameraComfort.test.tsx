import React, { useCallback, useRef } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

vi.mock('react-i18next', async () => {
  const zhGraph = (await import('@/locales/zh-CN/graph_conflict.json')).default as Record<
    string,
    unknown
  >;
  const zhMm = (await import('@/locales/zh-CN/mindmap.json')).default as Record<
    string,
    unknown
  >;
  const bundles: Record<string, Record<string, unknown>> = {
    graph_conflict: zhGraph,
    mindmap: zhMm,
  };

  function lookup(root: Record<string, unknown> | undefined, pathStr: string): string | undefined {
    if (!root) return undefined;
    let cur: unknown = root;
    for (const part of pathStr.split('.')) {
      if (!cur || typeof cur !== 'object') return undefined;
      cur = (cur as Record<string, unknown>)[part];
    }
    return typeof cur === 'string' ? cur : undefined;
  }

  function interpolate(tpl: string, opts?: Record<string, unknown>): string {
    if (!opts) return tpl;
    return tpl.replace(/\{\{\s*([^}\s]+)\s*\}\}/g, (m, k: string) =>
      opts[k] === undefined ? m : String(opts[k]),
    );
  }

  const cache = new Map<string, { t: (key: string, opts?: Record<string, unknown>) => string }>();
  return {
    useTranslation: (nsInput?: string | string[]) => {
      const defaultNs = Array.isArray(nsInput) ? nsInput[0] : (nsInput ?? 'common');
      const cacheKey = Array.isArray(nsInput) ? nsInput.join('|') : defaultNs;
      let entry = cache.get(cacheKey);
      if (!entry) {
        entry = {
          t: (key: string, opts?: Record<string, unknown>) => {
            let ns = typeof opts?.ns === 'string' ? opts.ns : defaultNs;
            let bareKey = key;
            if (key.includes(':')) {
              const [p, rest] = key.split(':', 2);
              ns = p;
              bareKey = rest;
            }
            const found = lookup(bundles[ns], bareKey);
            if (found !== undefined) return interpolate(found, opts);
            const fallback = typeof opts?.defaultValue === 'string' ? opts.defaultValue : key;
            return interpolate(fallback, opts);
          },
        };
        cache.set(cacheKey, entry);
      }
      return entry;
    },
    initReactI18next: { type: '3rdParty', init: () => {} },
  };
});

import {
  registerMindMapStore,
  useMindMapStore,
} from '@/features/mindmap/store/mindmapStore';
import type { MindMapDocument } from '@/features/mindmap/types';
import { proposeMindmapOps } from '@/features/workbench/agent/drivers/mindmapDriver';
import {
  __clearAllMindmapSuggestions,
  getMindmapSuggestion,
  rejectMindmapSuggestionBranch,
} from '@/features/workbench/agent/drivers/mindmapSuggestionStore';
import {
  __clearPendingGhostCameraFocus,
  computeSafeWorldRect,
  evaluateCameraComfortFraming,
  GHOST_CAMERA_BOTTOM_SAFE_INSET,
  GHOST_CAMERA_COMFORT_DURATION_MS,
  GHOST_CAMERA_MIN_ZOOM,
  GHOST_CAMERA_SIDE_SAFE_INSET,
  GHOST_CAMERA_TOP_SAFE_INSET,
  MindMapGhostProposalLayer,
} from '../../agent/MindMapGhostProposalLayer';
import { MindmapAgentSuggestionBar } from '../../agent/MindmapAgentSuggestionBar';

const MM_ID = 'mm_ghost_camera_comfort_test';
const CONTAINER_W = 1280;
const CONTAINER_H = 800;

let unregisterStore = () => undefined;

function createLargeSpanDoc(): MindMapDocument {
  return {
    version: '1.0',
    root: {
      id: 'root',
      text: '分布式系统架构总览',
      children: [
        { id: 'node_near', text: '共识协议', children: [] },
        { id: 'node_far', text: '跨地域容灾链路', children: [] },
      ],
    },
    meta: {
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  };
}

const CameraComfortHarness: React.FC = () => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const currentView = useMindMapStore((s) => s.currentView);

  const attachHostRef = useCallback((el: HTMLDivElement | null) => {
    hostRef.current = el;
    if (!el) return;
    Object.defineProperty(el, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: CONTAINER_W,
        bottom: CONTAINER_H,
        width: CONTAINER_W,
        height: CONTAINER_H,
        toJSON: () => ({}),
      }),
    });
  }, []);

  return (
    <div>
      <MindmapAgentSuggestionBar mindmapId={MM_ID} />
      {currentView === 'mindmap' ? (
        <div ref={attachHostRef} data-testid="canvas-host">
          <div className="react-flow__viewport" data-testid="rf-viewport" />
          <MindMapGhostProposalLayer hostRef={hostRef} />
        </div>
      ) : (
        <div data-testid="outline-placeholder" />
      )}
    </div>
  );
};

beforeEach(() => {
  __clearAllMindmapSuggestions();
  __clearPendingGhostCameraFocus();
  unregisterStore = registerMindMapStore(MM_ID, useMindMapStore, `win_cam:mindmap:${MM_ID}`);
  useMindMapStore.setState({
    mindmapId: MM_ID,
    metadata: null,
    document: JSON.parse(JSON.stringify(createLargeSpanDoc())) as MindMapDocument,
    currentView: 'mindmap',
    focusedNodeId: null,
    editingNodeId: null,
    selection: [],
    reciteMode: false,
    isDirty: false,
    isSaving: false,
    _documentVersion: 0,
    layoutId: 'tree',
    layoutDirection: 'right',
    measuredNodeHeights: {},
    save: vi.fn(async () => true),
  });
});

afterEach(() => {
  cleanup();
  __clearAllMindmapSuggestions();
  __clearPendingGhostCameraFocus();
  unregisterStore();
  useMindMapStore.getState().reset();
});

describe('MindMap Ghost Camera-Comfort Smart Framing & Branch Locate', () => {
  it('computes safeWorldRect reserving 64px top toolbar and 76px bottom suggestion bar and skips camera move when ghostBounds is already inside', () => {
    const safeRect = computeSafeWorldRect([120, -40, 0.8], 1280, 800);
    expect(safeRect.minX).toBeCloseTo((GHOST_CAMERA_SIDE_SAFE_INSET - 120) / 0.8, 4);
    expect(safeRect.maxX).toBeCloseTo((1280 - GHOST_CAMERA_SIDE_SAFE_INSET - 120) / 0.8, 4);
    expect(safeRect.minY).toBeCloseTo((GHOST_CAMERA_TOP_SAFE_INSET - -40) / 0.8, 4);
    expect(safeRect.maxY).toBeCloseTo((800 - GHOST_CAMERA_BOTTOM_SAFE_INSET - -40) / 0.8, 4);

    // Inside safeWorldRect -> zero disturbance
    const comfortableDecision = evaluateCameraComfortFraming({
      ghostBounds: {
        minX: 200,
        minY: 160,
        maxX: 620,
        maxY: 420,
        width: 420,
        height: 260,
      },
      viewport: [0, 0, 1],
      containerWidth: 1280,
      containerHeight: 800,
      mode: 'auto',
    });
    expect(comfortableDecision.shouldMove).toBe(false);

    // Inside raw 800px height (y=750), yet obscured under the 76px bottom suggestion bar (safeMaxY=724) -> gently shifts up
    const bottomObscuredDecision = evaluateCameraComfortFraming({
      ghostBounds: {
        minX: 300,
        minY: 580,
        maxX: 620,
        maxY: 750,
        width: 320,
        height: 170,
      },
      viewport: [0, 0, 1],
      containerWidth: 1280,
      containerHeight: 800,
      mode: 'auto',
    });
    expect(bottomObscuredDecision.shouldMove).toBe(true);
    expect(bottomObscuredDecision.duration).toBe(GHOST_CAMERA_COMFORT_DURATION_MS);
    expect(bottomObscuredDecision.targetZoom).toBeCloseTo(1, 4);
    const newScreenBottom =
      750 * bottomObscuredDecision.targetZoom + bottomObscuredDecision.targetViewport.y;
    expect(newScreenBottom).toBeLessThanOrEqual(800 - GHOST_CAMERA_BOTTOM_SAFE_INSET);
  });

  it('clamps zoom strictly within [0.45, max(currentZoom, 1.0)] and honors prefers-reduced-motion', () => {
    // Huge ghost subtree spanning 4200px -> clamps at minZoom 0.45
    const hugeDecision = evaluateCameraComfortFraming({
      ghostBounds: {
        minX: 0,
        minY: 0,
        maxX: 4200,
        maxY: 2800,
        width: 4200,
        height: 2800,
      },
      viewport: [0, 0, 1],
      containerWidth: 1280,
      containerHeight: 800,
      mode: 'auto',
    });
    expect(hugeDecision.shouldMove).toBe(true);
    expect(hugeDecision.targetZoom).toBe(GHOST_CAMERA_MIN_ZOOM);

    // User intentionally zoomed in at 1.35 -> maxZoom respects max(1.35, 1.0) = 1.35 and duration=0 when reducedMotion
    const zoomedInDecision = evaluateCameraComfortFraming({
      ghostBounds: {
        minX: 1100,
        minY: 200,
        maxX: 1320,
        maxY: 320,
        width: 220,
        height: 120,
      },
      viewport: [0, 0, 1.35],
      containerWidth: 1280,
      containerHeight: 800,
      mode: 'auto',
      reducedMotion: true,
    });
    expect(zoomedInDecision.shouldMove).toBe(true);
    expect(zoomedInDecision.maxZoom).toBeCloseTo(1.35, 4);
    expect(zoomedInDecision.targetZoom).toBeLessThanOrEqual(1.35);
    expect(zoomedInDecision.targetZoom).toBeGreaterThanOrEqual(GHOST_CAMERA_MIN_ZOOM);
    expect(zoomedInDecision.duration).toBe(0);
  });

  it('keeps camera completely untouched when ghost subtree and anchor parent already lie inside safeWorldRect', () => {
    const setCenterMock = vi.fn();
    const fitBoundsMock = vi.fn();
    const setViewportMock = vi.fn();

    useMindMapStore.setState({
      _reactFlowGetter: () =>
        ({
          getNodes: () => [
            { id: 'root', position: { x: 80, y: 260 }, width: 160, height: 48 },
            { id: 'node_near', position: { x: 300, y: 240 }, width: 120, height: 38 },
            { id: 'node_far', position: { x: 300, y: 340 }, width: 140, height: 38 },
          ],
          getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
          setCenter: setCenterMock,
          fitBounds: fitBoundsMock,
          setViewport: setViewportMock,
        }) as unknown as { getNodes: () => unknown[] },
    });

    act(() => {
      proposeMindmapOps({
        mindmapId: MM_ID,
        windowId: 'win_cam',
        ops: [
          {
            kind: 'add_node',
            anchor: { parent_id: 'node_near' },
            payload: { data: { text: 'Raft 日志复制机制', children: [] } },
            destructive: false,
            label: '补充 Raft 子节点',
          },
        ],
      });
    });

    render(<CameraComfortHarness />);

    expect(screen.getByText('Raft 日志复制机制')).toBeTruthy();
    expect(setCenterMock).not.toHaveBeenCalled();
    expect(fitBoundsMock).not.toHaveBeenCalled();
    expect(setViewportMock).not.toHaveBeenCalled();
  });

  it('gently frames off-screen ghost branch + anchor parent once (duration: 280) and never hijacks camera during subsequent manual panning or partial branch edits', () => {
    let viewportState = { x: 0, y: 0, zoom: 1 };
    const setCenterMock = vi.fn(
      (cx: number, cy: number, opts?: { zoom?: number; duration?: number }) => {
        const z = opts?.zoom ?? viewportState.zoom;
        viewportState = {
          x: CONTAINER_W / 2 - cx * z,
          y: CONTAINER_H / 2 - cy * z,
          zoom: z,
        };
      },
    );

    useMindMapStore.setState({
      _reactFlowGetter: () =>
        ({
          getNodes: () => [
            { id: 'root', position: { x: 80, y: 260 }, width: 160, height: 48 },
            { id: 'node_near', position: { x: 320, y: 200 }, width: 120, height: 38 },
            // Off the right & bottom safe edges on a 1280x800 screen
            { id: 'node_far', position: { x: 1380, y: 740 }, width: 150, height: 42 },
          ],
          getViewport: () => viewportState,
          setCenter: setCenterMock,
        }) as unknown as { getNodes: () => unknown[] },
    });

    act(() => {
      proposeMindmapOps({
        mindmapId: MM_ID,
        windowId: 'win_cam',
        ops: [
          {
            kind: 'add_node',
            anchor: { parent_id: 'node_far' },
            payload: {
              data: {
                text: '异地多活仲裁集群',
                children: [{ text: '单元化流量切流阈值', children: [] }],
              },
            },
            destructive: false,
            label: '扩写跨地域容灾分支',
          },
          {
            kind: 'update_node',
            anchor: { node_id: 'node_far' },
            payload: { patch: { text: '跨地域多活容灾链路' } },
            destructive: false,
            label: '优化容灾节点标题',
          },
        ],
      });
    });

    render(<CameraComfortHarness />);

    expect(setCenterMock).toHaveBeenCalledTimes(1);
    const [, , callOptions] = setCenterMock.mock.calls[0]!;
    expect(callOptions?.duration).toBe(280);
    expect(callOptions?.zoom).toBeGreaterThanOrEqual(0.45);
    expect(callOptions?.zoom).toBeLessThanOrEqual(1.0);

    // Anchor parent (x=1380..1530, y=740..782) must now sit inside screen safe comfort zone
    const anchorScreenLeft = 1380 * viewportState.zoom + viewportState.x;
    const anchorScreenTop = 740 * viewportState.zoom + viewportState.y;
    const anchorScreenBottom = 782 * viewportState.zoom + viewportState.y;
    expect(anchorScreenLeft).toBeGreaterThanOrEqual(GHOST_CAMERA_SIDE_SAFE_INSET - 1);
    expect(anchorScreenTop).toBeGreaterThanOrEqual(GHOST_CAMERA_TOP_SAFE_INSET - 1);
    expect(anchorScreenBottom).toBeLessThanOrEqual(CONTAINER_H - GHOST_CAMERA_BOTTOM_SAFE_INSET + 1);

    // Simulate user manually panning far away + node height measurement update + rejecting one branch
    act(() => {
      viewportState = { x: -2400, y: -1200, zoom: 0.9 };
      useMindMapStore.setState({ measuredNodeHeights: { node_near: 54 } });
      const active = getMindmapSuggestion(MM_ID)!;
      rejectMindmapSuggestionBranch(active.id, MM_ID, active.branches[1]!.branchId);
    });

    // Camera must NOT be hijacked for the same proposal signature
    expect(setCenterMock).toHaveBeenCalledTimes(1);

    // When a brand-new AI proposal arrives off-screen, auto-framing fires once for the new signature
    act(() => {
      proposeMindmapOps({
        mindmapId: MM_ID,
        windowId: 'win_cam',
        ops: [
          {
            kind: 'add_node',
            anchor: { parent_id: 'node_far' },
            payload: { data: { text: 'Paxos 多数派选主', children: [] } },
            destructive: false,
            label: '新增 Paxos 分支',
          },
        ],
      });
    });

    expect(setCenterMock).toHaveBeenCalledTimes(2);
  });

  it('supports fitBounds fallback actuator and SuggestionBar locate button (global, per-branch, keyboard navigation, and Outline-to-Canvas switch)', async () => {
    const fitBoundsMock = vi.fn();

    useMindMapStore.setState({
      currentView: 'outline',
      _reactFlowGetter: () =>
        ({
          getNodes: () => [
            { id: 'root', position: { x: 80, y: 260 }, width: 160, height: 48 },
            { id: 'node_near', position: { x: 320, y: 180 }, width: 120, height: 38 },
            { id: 'node_far', position: { x: 1680, y: 920 }, width: 150, height: 42 },
          ],
          getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
          fitBounds: fitBoundsMock,
        }) as unknown as { getNodes: () => unknown[] },
    });

    act(() => {
      proposeMindmapOps({
        mindmapId: MM_ID,
        windowId: 'win_cam',
        ops: [
          {
            kind: 'add_node',
            anchor: { parent_id: 'node_near' },
            payload: { data: { text: '租约续期心跳', children: [] } },
            destructive: false,
            label: '新增租约心跳',
          },
          {
            kind: 'add_node',
            anchor: { parent_id: 'node_far' },
            payload: { data: { text: '异地冷备快照校验', children: [] } },
            destructive: false,
            label: '新增冷备校验',
          },
        ],
      });
    });

    render(<CameraComfortHarness />);

    // In Outline view, canvas is not mounted yet; clicking [定位预览] switches to MindMap view and frames
    const locateAllBtn = screen.getByTestId('mindmap-ghost-locate-btn');
    act(() => {
      fireEvent.click(locateAllBtn);
    });

    await waitFor(() => {
      expect(useMindMapStore.getState().currentView).toBe('mindmap');
    });
    expect(fitBoundsMock).toHaveBeenCalled();
    const lastFitCall = fitBoundsMock.mock.calls[fitBoundsMock.mock.calls.length - 1]!;
    expect(lastFitCall[1]).toEqual(expect.objectContaining({ duration: 280 }));

    fitBoundsMock.mockClear();

    // Expand branch list in MindMap view, navigate with ArrowDown, and locate the second branch specifically
    const toggleBranchesBtn = screen.getByRole('button', { name: /分支明细/ });
    act(() => {
      fireEvent.click(toggleBranchesBtn);
    });

    const suggestion = getMindmapSuggestion(MM_ID)!;
    const firstLocateBtn = screen.getByTestId(
      `mindmap-ghost-locate-branch-${suggestion.branches[0]!.branchId}`,
    );
    const secondLocateBtn = screen.getByTestId(
      `mindmap-ghost-locate-branch-${suggestion.branches[1]!.branchId}`,
    );

    firstLocateBtn.focus();
    fireEvent.keyDown(screen.getByTestId('mindmap-ghost-branch-list'), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(secondLocateBtn);

    act(() => {
      fireEvent.click(secondLocateBtn);
    });

    expect(fitBoundsMock).toHaveBeenCalledTimes(1);
    const [branchBounds, branchFitOpts] = fitBoundsMock.mock.calls[0]!;
    // Focused specifically on node_far (x >= 1680), excluding node_near (x = 320)
    expect(branchBounds.x).toBeGreaterThanOrEqual(1680);
    expect(branchFitOpts).toEqual(expect.objectContaining({ duration: 280 }));
    expect(useMindMapStore.getState().focusedNodeId).toBe('node_far');

    // Highlight ring attribute applied to the located ghost branch on canvas
    const ghostLayer = screen.getByTestId('mindmap-ghost-proposal-layer');
    const highlightedGhost = ghostLayer.querySelector(
      `.mm-ghost-node[data-branch-id="${suggestion.branches[1]!.branchId}"]`,
    );
    expect(highlightedGhost?.getAttribute('data-highlighted')).toBe('true');
  });
});
