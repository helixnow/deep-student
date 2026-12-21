import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanvasExportLayout, MindMapDocument, MindMapNode } from '../../types';
import { DEFAULT_LAYOUT_CONFIG } from '../../constants';
import { TreeLayoutEngine } from '../../layouts/mindmap/TreeLayoutEngine';

const { snapdomMock, saveBinaryFileMock, saveTextFileMock, showGlobalNotificationMock } = vi.hoisted(() => ({
  snapdomMock: vi.fn(),
  saveBinaryFileMock: vi.fn(),
  saveTextFileMock: vi.fn(),
  showGlobalNotificationMock: vi.fn(),
}));

vi.mock('@zumer/snapdom', () => ({
  snapdom: snapdomMock,
}));

vi.mock('@/utils/fileManager', () => ({
  fileManager: {
    saveBinaryFile: saveBinaryFileMock,
    saveTextFile: saveTextFileMock,
  },
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: showGlobalNotificationMock,
}));

import {
  __resetMindMapStoreRegistry,
  createMindMapStore,
  flushPendingMindMapInteropSync,
  getCachedNodeIndex,
  registerMindMapStore,
  subscribeMindMapStoreReady,
} from '../mindmapStore';
import { areMindMapDocumentsEquivalent } from '../mindmapStoreHelpers';
import { readDraft, removeDraftFromStorage, writeDraft } from '../mindmapDraftStorage';
import { flattenVisibleNodeRefs, traverseBFS } from '../../utils/node/traverse';
import {
  collapseAll as pureCollapseAll,
  expandAll as pureExpandAll,
  expandToDepth as pureExpandToDepth,
} from '../../utils/node/update';
import { computeSummaryBraceGeometry, resolveSiblingRangeForSummary } from '../../utils/summaryBraces';
import { canRasterizeVectorLayout, exportToImage, MAX_CANVAS_DIMENSION } from '../../utils/exporters';
import {
  __resetMindMapCardProjectionForTests,
  registerMindMapCardProjectionSink,
} from '../../interop/mindmapCardProjection';

function buildBalancedTree(branchCount: number, leavesPerBranch: number): MindMapDocument {
  const branches: MindMapNode[] = [];
  for (let b = 0; b < branchCount; b += 1) {
    const children: MindMapNode[] = [];
    for (let l = 0; l < leavesPerBranch; l += 1) {
      children.push({
        id: `leaf_${b}_${l}`,
        text: `Leaf ${b}-${l}`,
        children: [],
      });
    }
    branches.push({
      id: `branch_${b}`,
      text: `Branch ${b}`,
      children,
    });
  }
  return {
    version: '1.0',
    root: {
      id: 'root',
      text: 'Root Topic',
      children: branches,
    },
    meta: {
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
    },
  };
}

function collectNodeRefMap(root: MindMapNode): Map<string, MindMapNode> {
  const map = new Map<string, MindMapNode>();
  const stack: MindMapNode[] = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    map.set(current.id, current);
    for (const child of current.children) {
      stack.push(child);
    }
  }
  return map;
}

describe('MindMap Store Operations — structural sharing, batch updates & index cache', () => {
  beforeEach(() => {
    __resetMindMapStoreRegistry();
    __resetMindMapCardProjectionForTests();
    snapdomMock.mockReset();
    saveBinaryFileMock.mockReset();
    saveTextFileMock.mockReset().mockResolvedValue({ canceled: false });
    showGlobalNotificationMock.mockReset();
    globalThis.localStorage?.clear();
    globalThis.sessionStorage?.clear();
    vi.useRealTimers();
  });

  it('caches NodeIndex per immutable root via WeakMap and reuses it in summaryBraces', () => {
    const doc = buildBalancedTree(10, 10);
    const first = getCachedNodeIndex(doc.root);
    const second = getCachedNodeIndex(doc.root);
    expect(second).toBe(first);
    expect(first.totalCount).toBe(111);

    const range = resolveSiblingRangeForSummary(doc.root, ['branch_1', 'branch_3']);
    expect(range).toMatchObject({
      parentId: 'root',
      startChildId: 'branch_1',
      endChildId: 'branch_3',
      coveredChildIds: ['branch_1', 'branch_2', 'branch_3'],
    });

    const layoutById = new Map([
      ['root', { x: 0, y: 100, width: 120, height: 40 }],
      ['branch_1', { x: 200, y: 40, width: 100, height: 36 }],
      ['branch_2', { x: 200, y: 100, width: 100, height: 36 }],
      ['branch_3', { x: 200, y: 160, width: 100, height: 36 }],
    ]);
    const geom = computeSummaryBraceGeometry(
      {
        id: 'sum_1',
        parentId: 'root',
        startChildId: 'branch_1',
        endChildId: 'branch_3',
        label: 'Summary',
      },
      doc.root,
      layoutById,
      'right',
    );
    expect(geom).not.toBeNull();
    expect(geom?.orientation).toBe('right');
  });

  it('preserves a multi-selection without a primary focus when undoing and redoing a summary', () => {
    const store = createMindMapStore();
    const selection = ['branch_0', 'branch_1'];
    store.setState({ document: buildBalancedTree(2, 1), selection, focusedNodeId: null });
    const id = store.getState().addSummaryBrace(selection, '知识点')!;
    store.getState().updateSummaryBrace(id, '总结');
    store.getState().undo();
    expect(store.getState().document.summaries?.[0].label).toBe('知识点');
    expect(store.getState()).toMatchObject({ selection, focusedNodeId: null });
    store.getState().redo();
    expect(store.getState().document.summaries?.[0].label).toBe('总结');
    expect(store.getState()).toMatchObject({ selection, focusedNodeId: null });
  });

  it('releases old indexes on root changes without invalidating other windows or undo and redo', () => {
    const a = createMindMapStore();
    const b = createMindMapStore();
    const doc = buildBalancedTree(2, 2);
    a.setState({ document: doc });
    b.setState({ document: doc });
    const first = getCachedNodeIndex(doc.root);
    const id = 'leaf_0_0';
    a.getState().setSelection([id]);
    a.getState().setFocusedNodeId(id);
    expect(getCachedNodeIndex(doc.root)).toBe(first);
    a.getState().updateNode(id, { text: 'A' });
    const secondRoot = a.getState().document.root;
    const second = getCachedNodeIndex(secondRoot);
    expect(a.getState().history.past[0].document.root).toBe(doc.root);
    expect(first.nodeById.get(id)?.text).toBe('Leaf 0-0');
    const shared = getCachedNodeIndex(b.getState().document.root);
    expect(shared).not.toBe(first);
    expect(shared.nodeById.get(id)).toBe(first.nodeById.get(id));
    a.getState().deleteNodes([id]);
    expect(getCachedNodeIndex(secondRoot)).not.toBe(second);
    const index = () => getCachedNodeIndex(a.getState().document.root);
    expect(index().nodeById.has(id)).toBe(false);
    a.getState().undo();
    expect(index().nodeById.get(id)?.text).toBe('A');
    expect(a.getState().focusedNodeId).toBe(id);
    expect(a.getState().selection).toEqual([id]);
    a.getState().undo();
    expect(index().nodeById.get(id)?.text).toBe('Leaf 0-0');
    a.getState().redo();
    expect(index().parentById.get(id)?.id).toBe('branch_0');
    expect(index().indexById.get(id)).toBe(0);
    expect(index().depthById.get(id)).toBe(2);
    a.getState().redo();
    expect(index().nodeById.has(id)).toBe(false);
    expect(getCachedNodeIndex(b.getState().document.root).nodeById.get(id)?.text).toBe('Leaf 0-0');
  });

  it('restores focus to the outermost collapsed ancestor after undo', () => {
    const store = createMindMapStore();
    const doc = buildBalancedTree(1, 1);
    doc.root.collapsed = true;
    doc.root.children[0].collapsed = true;
    store.setState({ document: doc, focusedNodeId: 'leaf_0_0' });
    store.getState().expandAll();
    store.getState().undo();
    expect(store.getState().focusedNodeId).toBe('root');
    store.getState().redo();
    expect(store.getState().focusedNodeId).toBe('leaf_0_0');
  });

  it('preserves selection order and skips notifications for an equivalent large selection', () => {
    const store = createMindMapStore();
    const ids = Array.from({ length: 9000 }, (_, index) => String(index));
    store.getState().setSelection(ids);
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    store.getState().setSelection([...ids]);
    store.getState().setSelection([...ids].reverse());
    expect(listener).not.toHaveBeenCalled();
    expect(store.getState().selection).toBe(ids);
    store.getState().setSelection([...ids.slice(1), 'replacement']);
    expect(listener).toHaveBeenCalledOnce();
    unsubscribe();
  });

  it('broadcasts a single Zustand set() per mutation while preserving undo/redo snapshots', () => {
    const store = createMindMapStore();
    store.setState({ document: buildBalancedTree(4, 5), history: { past: [], future: [] } });

    let listenerCalls = 0;
    const unsub = store.subscribe(() => {
      listenerCalls += 1;
    });

    store.getState().updateNode('leaf_2_3', { text: 'Edited Once' }, { coalesceKey: null });
    expect(listenerCalls).toBe(1);
    expect(store.getState().history.past).toHaveLength(1);

    store.getState().undo();
    expect(getCachedNodeIndex(store.getState().document.root).nodeById.get('leaf_2_3')?.text).toBe(
      'Leaf 2-3',
    );

    store.getState().redo();
    expect(getCachedNodeIndex(store.getState().document.root).nodeById.get('leaf_2_3')?.text).toBe(
      'Edited Once',
    );
    unsub();
  });

  it('updates 100 nodes in a single batch mutation and preserves untouched subtrees', () => {
    const store = createMindMapStore();
    const initialDoc = buildBalancedTree(20, 25); // 1 + 20 + 500 = 521 nodes
    store.setState({ document: initialDoc, history: { past: [], future: [] } });
    const beforeRefs = collectNodeRefMap(store.getState().document.root);

    const targetIds: string[] = [];
    for (let b = 0; b < 4; b += 1) {
      for (let l = 0; l < 25; l += 1) {
        targetIds.push(`leaf_${b}_${l}`);
      }
    }

    let broadcasts = 0;
    const unsub = store.subscribe(() => {
      broadcasts += 1;
    });

    store.getState().updateNodesBatch(
      targetIds.map((nodeId) => ({
        nodeId,
        patch: { style: { bgColor: '#2A6F5E' } },
      })),
      { coalesceKey: 'batch-style' },
    );
    unsub();

    expect(broadcasts).toBe(1);
    expect(store.getState().history.past).toHaveLength(1);

    const afterRefs = collectNodeRefMap(store.getState().document.root);
    for (const id of targetIds) {
      expect(afterRefs.get(id)?.style?.bgColor).toBe('#2A6F5E');
    }
    // Untouched branches 4..19 and all 400 of their leaves retain exact === identity
    for (let b = 4; b < 20; b += 1) {
      expect(afterRefs.get(`branch_${b}`)).toBe(beforeRefs.get(`branch_${b}`));
      for (let l = 0; l < 25; l += 1) {
        expect(afterRefs.get(`leaf_${b}_${l}`)).toBe(beforeRefs.get(`leaf_${b}_${l}`));
      }
    }

    // Calling updateNodesBatch again with identical style is a complete no-op
    let redundantBroadcasts = 0;
    const unsubRedundant = store.subscribe(() => {
      redundantBroadcasts += 1;
    });
    store.getState().updateNodesBatch(targetIds, { style: { bgColor: '#2A6F5E' } });
    unsubRedundant();
    expect(redundantBroadcasts).toBe(0);
  });

  it('preserves >99% structural sharing when deleting a single leaf in a 1000+ node tree', () => {
    const store = createMindMapStore();
    store.getState().setDocument(buildBalancedTree(40, 25)); // 1041 nodes
    const beforeRefs = collectNodeRefMap(store.getState().document.root);

    store.getState().deleteNodes(['leaf_12_7']);

    const afterRefs = collectNodeRefMap(store.getState().document.root);
    expect(afterRefs.has('leaf_12_7')).toBe(false);

    let sharedCount = 0;
    for (const [id, nextNode] of afterRefs) {
      if (beforeRefs.get(id) === nextNode) {
        sharedCount += 1;
      }
    }
    // Only root and branch_12 need new references; 1038 / 1040 (>99.8%) remain === identical
    expect(sharedCount).toBe(afterRefs.size - 2);
  });

  it('does not clone leaves or already-expanded nodes on collapseAll / expandAll / collapseToDepth', () => {
    const store = createMindMapStore();
    store.setState({ document: buildBalancedTree(20, 20), history: { past: [], future: [] } });
    const initialRoot = store.getState().document.root;

    // Tree is already expanded: expandAll is a pure no-op (zero clones, zero history)
    store.getState().expandAll();
    expect(store.getState().document.root).toBe(initialRoot);
    expect(store.getState().history.past).toHaveLength(0);

    const beforeCollapseRefs = collectNodeRefMap(store.getState().document.root);
    store.getState().collapseAll();
    const afterCollapseRefs = collectNodeRefMap(store.getState().document.root);

    // Every single leaf node (400 leaves) keeps its exact === reference and undefined collapsed field
    for (let b = 0; b < 20; b += 1) {
      expect(afterCollapseRefs.get(`branch_${b}`)?.collapsed).toBe(true);
      for (let l = 0; l < 20; l += 1) {
        const leaf = afterCollapseRefs.get(`leaf_${b}_${l}`)!;
        expect(leaf).toBe(beforeCollapseRefs.get(`leaf_${b}_${l}`));
        expect('collapsed' in leaf).toBe(false);
      }
    }

    // Pure utility functions in utils/node/update.ts also preserve leaf & expanded references
    const pureExpanded = pureExpandAll(initialRoot);
    expect(pureExpanded).toBe(initialRoot);
    const pureCollapsed = pureCollapseAll(initialRoot);
    expect(pureCollapsed.children[0].collapsed).toBe(true);
    expect(pureCollapsed.children[0].children[0]).toBe(initialRoot.children[0].children[0]);
    const pureDepth1 = pureExpandToDepth(pureCollapsed, 1);
    expect(pureDepth1.children[0].collapsed).toBe(true);
  });

  it('debounces ordinary updateNode interop sync by 250ms and flushes deterministically', () => {
    vi.useFakeTimers();
    const upserted: string[] = [];
    const unregisterSink = registerMindMapCardProjectionSink({
      upsertProjectedCard: (payload) => {
        upserted.push(payload.front);
      },
      removeProjectedCard: () => undefined,
    });

    const store = createMindMapStore();
    const doc = buildBalancedTree(2, 2);
    doc.root.children[0].children[0].isFlashcard = true;
    store.setState({ mindmapId: 'mm_debounce_test', document: doc });

    // Rapid typing on a flashcard node does not trigger synchronous full-tree projection per keystroke
    store.getState().updateNode('leaf_0_0', { text: 'Keystroke 1' });
    store.getState().updateNode('leaf_0_0', { text: 'Keystroke 2' });
    store.getState().updateNode('leaf_0_0', { text: 'Keystroke 3' });
    expect(upserted).toHaveLength(0);

    flushPendingMindMapInteropSync('mm_debounce_test');
    expect(upserted).toHaveLength(1);
    expect(upserted[0]).toContain('Keystroke 3');

    unregisterSink();
  });

  it('guards setMeasuredNodeHeight against <=1px jitter and expectedHeight matches', () => {
    vi.useFakeTimers();
    const store = createMindMapStore();
    let broadcasts = 0;
    const unsub = store.subscribe(() => {
      broadcasts += 1;
    });

    // Matches expectedHeight within 1px -> skipped completely
    store.getState().setMeasuredNodeHeight('n1', 40.4, 40);
    vi.advanceTimersByTime(50);
    expect(broadcasts).toBe(0);
    expect(store.getState().measuredNodeHeights.n1).toBeUndefined();

    // Real height deviation -> flushed once
    store.getState().setMeasuredNodeHeight('n1', 64, 40);
    vi.advanceTimersByTime(50);
    expect(broadcasts).toBe(1);
    expect(store.getState().measuredNodeHeights.n1).toBe(64);

    // Sub-pixel / 1px jitter around 64 -> skipped completely
    store.getState().setMeasuredNodeHeight('n1', 64.8);
    store.getState().setMeasuredNodeHeight('n1', 63.2);
    vi.advanceTimersByTime(50);
    expect(broadcasts).toBe(1);

    unsub();
  });

  it('unsubscribes ready-waiter store listeners immediately once the store becomes ready', () => {
    const store = createMindMapStore();
    const subscribeSpy = vi.spyOn(store, 'subscribe');

    // No waiters registered yet -> zero store subscriptions attached on mount
    const unregister = registerMindMapStore('mm_ready_1', store, 'win_1:mm_ready_1');
    expect(subscribeSpy).toHaveBeenCalledTimes(0);

    // Waiter arrives before mindmapId is loaded -> attaches 1 temporary subscription
    const onReady = vi.fn();
    subscribeMindMapStoreReady('mm_ready_1', onReady, 'win_1:mm_ready_1');
    expect(subscribeSpy).toHaveBeenCalledTimes(1);

    // Store finishes loading mindmapId -> waiter fires once and listener unsubscribes
    store.setState({ mindmapId: 'mm_ready_1' });
    expect(onReady).toHaveBeenCalledTimes(1);

    // Subsequent edits do not run dead waiter callbacks
    store.getState().updateNode(store.getState().document.root.id, { text: 'Updated Root' });
    expect(onReady).toHaveBeenCalledTimes(1);

    unregister();
    subscribeSpy.mockRestore();
  });

  it('compares MindMapDocuments structurally without JSON.stringify and handles draft quota fallback', () => {
    const docA = buildBalancedTree(5, 5);
    const docB = buildBalancedTree(5, 5);
    expect(areMindMapDocumentsEquivalent(docA, docB)).toBe(true);

    docB.root.children[4].children[4].text = 'Changed Tail';
    expect(areMindMapDocumentsEquivalent(docA, docB)).toBe(false);

    // Quota overflow fallback strips oversized data:image/ blobs while keeping text & imageAssetId
    const mapId = 'mm_quota_test';
    const docWithBigImage = buildBalancedTree(1, 1);
    docWithBigImage.root.children[0].images = [
      { id: 'img_asset_1', src: `data:image/png;base64,${'A'.repeat(16_000)}`, width: 200 },
    ];

    const makeQuotaBoundStorage = (maxChars: number): Storage => {
      const storeMap = new Map<string, string>();
      return {
        get length() {
          return storeMap.size;
        },
        clear: () => storeMap.clear(),
        getItem: (key: string) => storeMap.get(key) ?? null,
        key: (index: number) => Array.from(storeMap.keys())[index] ?? null,
        removeItem: (key: string) => {
          storeMap.delete(key);
        },
        setItem: (key: string, value: string) => {
          if (value.length > maxChars) {
            throw new DOMException('QuotaExceededError', 'QuotaExceededError');
          }
          storeMap.set(key, value);
        },
      };
    };

    const prevLocalDesc = Object.getOwnPropertyDescriptor(window, 'localStorage');
    const prevSessionDesc = Object.getOwnPropertyDescriptor(window, 'sessionStorage');
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: makeQuotaBoundStorage(8_000),
    });
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      value: makeQuotaBoundStorage(8_000),
    });

    try {
      writeDraft({
        mindmapId: mapId,
        document: docWithBigImage,
        currentView: 'mindmap',
        focusedNodeId: 'root',
        savedAt: '2026-12-06T01:00:00.000Z',
      });
      const recovered = readDraft(mapId);
      expect(recovered).not.toBeNull();
      expect(recovered?.document.root.children[0].text).toBe('Branch 0');
      expect(recovered?.document.root.children[0].images).toBeUndefined();
    } finally {
      if (prevLocalDesc) Object.defineProperty(window, 'localStorage', prevLocalDesc);
      if (prevSessionDesc) Object.defineProperty(window, 'sessionStorage', prevSessionDesc);
      removeDraftFromStorage(mapId);
    }
  });

  it('traverses BFS with O(N) cursor queue and flattens visible node refs accurately', () => {
    const doc = buildBalancedTree(3, 2);
    doc.root.children[1].collapsed = true;

    const bfsIds: string[] = [];
    traverseBFS(doc.root, (node) => {
      bfsIds.push(node.id);
    });
    expect(bfsIds).toEqual([
      'root',
      'branch_0',
      'branch_1',
      'branch_2',
      'leaf_0_0',
      'leaf_0_1',
      'leaf_1_0',
      'leaf_1_1',
      'leaf_2_0',
      'leaf_2_1',
    ]);

    const visibleIds = flattenVisibleNodeRefs(doc.root).map((n) => n.id);
    expect(visibleIds).toEqual([
      'root',
      'branch_0',
      'leaf_0_0',
      'leaf_0_1',
      'branch_1',
      'branch_2',
      'leaf_2_0',
      'leaf_2_1',
    ]);
  });

  it('exports the focused branch and unlocks subsequent exports after failure, cancellation or success', async () => {
    const store = createMindMapStore();
    const doc = buildBalancedTree(2, 122);
    const root = doc.root.children[0];
    const layout: CanvasExportLayout = {
      ...new TreeLayoutEngine().calculate(root, DEFAULT_LAYOUT_CONFIG, 'right'),
      root, styleId: 'default', direction: 'right', edgeType: 'bezier',
    };
    store.setState({ document: doc });
    store.getState().setReactFlowGetter(() => ({ getNodes: () => [], getExportLayout: () => layout }));
    const exportSvg = () => exportToImage({ format: 'svg', store });
    saveTextFileMock.mockRejectedValueOnce(new Error('save failed')).mockResolvedValueOnce({ canceled: true });
    await expect(exportSvg()).rejects.toThrow('save failed');
    await expect(exportSvg()).resolves.toMatchObject({ saved: false });
    await expect(exportSvg()).resolves.toMatchObject({ saved: true });
    await expect(exportSvg()).resolves.toMatchObject({ saved: true });
    const svg = saveTextFileMock.mock.calls[3][0].content;
    expect(svg).toContain('Branch 0');
    expect(svg).toContain('Leaf 0-121');
    expect(svg).not.toContain('Root Topic');
    expect(svg).not.toContain('Branch 1');
    expect(snapdomMock).not.toHaveBeenCalled();
  });

  it('holds the original layout while switching views and editing during a small SVG export', async () => {
    const store = createMindMapStore();
    const doc = buildBalancedTree(2, 2);
    const root = doc.root;
    const layout: CanvasExportLayout = {
      ...new TreeLayoutEngine().calculate(root, DEFAULT_LAYOUT_CONFIG, 'right'),
      root, styleId: 'default', direction: 'right', edgeType: 'bezier',
    };
    store.setState({ document: doc, currentView: 'mindmap' });
    store.getState().setReactFlowGetter(() => ({ getNodes: () => [], getExportLayout: () => layout }));
    const container = document.createElement('div');
    container.innerHTML = '<div class="react-flow"></div>';
    const task = exportToImage({ format: 'svg', container, store, isCancelled: () => false });
    expect(store.getState().isExporting).toBe(false);
    const concurrent = exportToImage({ format: 'svg', store });
    store.getState().updateNode('root', { text: 'New title' });
    store.setState({ currentView: 'outline', editingNodeId: 'root' });
    container.replaceChildren();
    await expect(concurrent).rejects.toThrow('already in progress');
    await expect(task).resolves.toMatchObject({ saved: true });
    const saved = saveTextFileMock.mock.calls[0][0].content;
    expect(saved).toContain('Root Topic');
    expect(saved).not.toContain('New title');
    expect(store.getState().document.root.text).toBe('New title');
    expect(store.getState()).toMatchObject({ currentView: 'outline', editingNodeId: 'root' });
    expect(snapdomMock).not.toHaveBeenCalled();
  });

  it('does not touch the live canvas or save when background export is cancelled or missing layout', async () => {
    const store = createMindMapStore();
    const doc = buildBalancedTree(2, 1);
    const container = document.createElement('div');
    container.innerHTML = '<div class="react-flow"></div>';
    store.setState({ document: doc, editingNodeId: 'root' });
    store.getState().setReactFlowGetter(() => ({ getNodes: () => [{ id: 'root', position: { x: 0, y: 0 }, data: {} }] }));
    await expect(exportToImage({ format: 'png', store, container, isCancelled: () => false }))
      .rejects.toThrow('Layout not ready');
    await expect(exportToImage({ format: 'png', store, container, isCancelled: () => true }))
      .resolves.toEqual({ saved: false });
    expect(store.getState().editingNodeId).toBe('root');
    expect(saveBinaryFileMock).not.toHaveBeenCalled();
    expect(snapdomMock).not.toHaveBeenCalled();
  });

  it('keeps rich content on the DOM path but rasterizes large trees with task badges', () => {
    const doc = buildBalancedTree(12, 10);
    const root = doc.root;
    const layout: CanvasExportLayout = {
      ...new TreeLayoutEngine().calculate(root, DEFAULT_LAYOUT_CONFIG, 'right'),
      root, styleId: 'default', direction: 'right', edgeType: 'bezier',
    };
    const leaf = root.children[0].children[0];
    leaf.completed = true;
    leaf.priority = 2;
    leaf.progress = 75;
    leaf.href = 'https://example.com';
    expect(canRasterizeVectorLayout(doc, layout)).toBe(true);
    leaf.text = '$x^2$';
    expect(canRasterizeVectorLayout(doc, layout)).toBe(false);
    leaf.text = 'Heading';
    leaf.imageAssetId = 'image-1';
    expect(canRasterizeVectorLayout(doc, layout)).toBe(false);
    root.children[0].collapsed = true;
    expect(canRasterizeVectorLayout(doc, layout)).toBe(true);
  });

  it('clamps exportToImage scale by MAX_CANVAS_DIMENSION (16384px) on wide single-axis graphs', async () => {
    const store = createMindMapStore();
    // Content width = 9880 + (40 + 20) * 2 = 10000px; height = 1000px.
    // Area at scale=2 is 40MP (< 268MP), so without MAX_CANVAS_DIMENSION it would exceed 16384px (20000px).
    const mockNodes = [
      {
        id: 'n_left',
        position: { x: 0, y: 0 },
        measured: { width: 200, height: 100 },
      },
      {
        id: 'n_right',
        position: { x: 9680, y: 780 },
        measured: { width: 200, height: 100 },
      },
    ];
    store.getState().setReactFlowGetter(() => ({ getNodes: () => mockNodes }));

    const container = document.createElement('div');
    container.className = 'mindmap-container';
    const rfEl = document.createElement('div');
    rfEl.className = 'react-flow';
    const vpEl = document.createElement('div');
    vpEl.className = 'react-flow__viewport';
    rfEl.appendChild(vpEl);
    container.appendChild(rfEl);
    document.body.appendChild(container);

    snapdomMock.mockResolvedValue({
      toBlob: vi.fn().mockResolvedValue({
        arrayBuffer: async () => new Uint8Array([137, 80, 78, 71]).buffer,
      }),
    });
    saveBinaryFileMock.mockResolvedValue({ canceled: false });

    try {
      const res = await exportToImage({
        format: 'png',
        scale: 2,
        padding: 40,
        container,
        store,
      });
      expect(res.saved).toBe(true);
      expect(snapdomMock).toHaveBeenCalledTimes(1);
      expect(snapdomMock.mock.calls[0]?.[1].exclude).toEqual(expect.arrayContaining([
        '.react-flow__handle', '.mm-canvas-mode-switch', '.mm-canvas-touch-actions',
        '.mm-node-actions', '.mm-collapse-btn:not(.is-collapsed)',
      ]));
      const passedOptions = snapdomMock.mock.calls[0]?.[1] as { scale: number };
      expect(passedOptions.scale).toBeLessThanOrEqual(MAX_CANVAS_DIMENSION / 10_000);
      expect(passedOptions.scale).toBe(1.63);
    } finally {
      container.remove();
    }
  });
});
