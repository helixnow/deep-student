import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AssociationArrowMode,
  LayoutCategory,
  LayoutType,
  MindMapDocument,
  MindMapNode,
  SpacingTier,
  SubtreeStructureClass,
  VfsMindMap,
} from '../../types';
import zhMindMap from '@/locales/zh-CN/mindmap.json';
import enMindMap from '@/locales/en-US/mindmap.json';

const {
  getMindMapMock,
  getMindMapContentMock,
  createMindMapMock,
  updateMindMapMock,
  showGlobalNotificationMock,
} = vi.hoisted(() => ({
  getMindMapMock: vi.fn(),
  getMindMapContentMock: vi.fn(),
  createMindMapMock: vi.fn(),
  updateMindMapMock: vi.fn(),
  showGlobalNotificationMock: vi.fn(),
}));

vi.mock('../../api/mindmapApi', () => ({
  getMindMap: getMindMapMock,
  getMindMapContent: getMindMapContentMock,
  createMindMap: createMindMapMock,
  updateMindMap: updateMindMapMock,
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: showGlobalNotificationMock,
}));

import { createMindMapStore, getCachedNodeIndex } from '../mindmapStore';
import {
  readConflictSnapshot,
  readDraft,
  removeConflictSnapshot,
  removeDraftFromStorage,
  writeDraft,
} from '../mindmapDraftStorage';
import { traverseDFS } from '../../utils/node/traverse';

function makeVfsMeta(id: string, updatedAt = '2026-12-06T12:00:00.000Z'): VfsMindMap {
  return {
    id,
    resourceId: `res_${id}`,
    title: `Map ${id}`,
    isFavorite: false,
    defaultView: 'mindmap',
    createdAt: '2026-12-06T10:00:00.000Z',
    updatedAt,
  };
}

/**
 * 构建指定深度的测试导图：
 * root (depth 0) -> l1Count (depth 1) -> l2PerL1 (depth 2) -> l3PerL2 (depth 3) -> l4PerL3 (depth 4)
 */
function buildDeepTreeDocument(
  l1Count: number,
  l2PerL1: number,
  l3PerL2: number,
  l4PerL3: number,
): MindMapDocument {
  const l1Children: MindMapNode[] = [];
  for (let i = 0; i < l1Count; i += 1) {
    const l2Children: MindMapNode[] = [];
    for (let j = 0; j < l2PerL1; j += 1) {
      const l3Children: MindMapNode[] = [];
      for (let k = 0; k < l3PerL2; k += 1) {
        const l4Children: MindMapNode[] = [];
        for (let m = 0; m < l4PerL3; m += 1) {
          l4Children.push({
            id: `n_${i}_${j}_${k}_${m}`,
            text: `Leaf ${i}.${j}.${k}.${m}`,
            children: [],
          });
        }
        l3Children.push({
          id: `n_${i}_${j}_${k}`,
          text: `Topic ${i}.${j}.${k}`,
          children: l4Children,
        });
      }
      l2Children.push({
        id: `n_${i}_${j}`,
        text: `Section ${i}.${j}`,
        children: l3Children,
      });
    }
    l1Children.push({
      id: `n_${i}`,
      text: `Chapter ${i}`,
      children: l2Children,
    });
  }

  return {
    version: '1.0',
    root: {
      id: 'root',
      text: 'Root',
      children: l1Children,
    },
    meta: {
      createdAt: '2026-12-06T10:00:00.000Z',
      updatedAt: '2026-12-06T12:00:00.000Z',
    },
  };
}

function getNestedValue(obj: Record<string, unknown>, dottedKey: string): unknown {
  return dottedKey.split('.').reduce<unknown>((acc, part) => {
    if (acc && typeof acc === 'object' && part in (acc as Record<string, unknown>)) {
      return (acc as Record<string, unknown>)[part];
    }
    return undefined;
  }, obj);
}

describe('MindMap Batch Updates, History & Contracts Suite', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
  });

  it.each([
    ['New Mind Map', 'Central Topic'],
    ['新思维导图 2', '中心主题'],
  ])('names %s once on the first effective root edit, never on open or child edits', async (title, placeholder) => {
    const store = createMindMapStore();
    const meta = { ...makeVfsMeta('mm_initial_name'), title };
    const doc = buildDeepTreeDocument(1, 0, 0, 0);
    doc.root.text = placeholder;
    getMindMapMock.mockResolvedValueOnce(meta);
    getMindMapContentMock.mockResolvedValueOnce(JSON.stringify(doc));
    await store.getState().loadMindMap(meta.id);
    await store.getState().save();
    expect(updateMindMapMock).not.toHaveBeenCalled();
    store.getState().updateNode(doc.root.children[0].id, { text: '光反应' });
    updateMindMapMock.mockResolvedValueOnce(meta);
    await store.getState().save();
    expect(updateMindMapMock.mock.calls[0][1]).not.toHaveProperty('title');

    const named = { ...meta, title: '光合作用' };
    store.getState().updateNode('root', { text: '光合作用\n第二行' });
    updateMindMapMock.mockResolvedValueOnce(named);
    await store.getState().save();
    expect(updateMindMapMock.mock.calls[1][1]).toMatchObject({ title: named.title, expectedTitle: title });
    expect(JSON.parse(updateMindMapMock.mock.calls[1][1].content).root.text).toBe('光合作用\n第二行');
    expect(store.getState().metadata?.title).toBe(named.title);
    store.getState().updateNode('root', { text: '修订后的中心主题' });
    updateMindMapMock.mockResolvedValueOnce(named);
    await store.getState().save();
    expect(updateMindMapMock.mock.calls[2][1]).not.toHaveProperty('title');
  });

  it('keeps a replacement filename through a failed save, automatic retry and subsequent child edits', async () => {
    vi.useFakeTimers();
    try {
      const store = createMindMapStore();
      const meta = { ...makeVfsMeta('mm_replaced'), title: '新思维导图 2' };
      const original = buildDeepTreeDocument(1, 0, 0, 0);
      original.root.text = '中心主题';
      const imported = buildDeepTreeDocument(1, 0, 0, 0);
      imported.root.text = '导入的生物学教材';
      getMindMapMock.mockResolvedValueOnce(meta);
      getMindMapContentMock.mockResolvedValueOnce(JSON.stringify(original));
      await store.getState().loadMindMap(meta.id);
      updateMindMapMock.mockRejectedValueOnce(new Error('timeout'))
        .mockResolvedValueOnce(meta).mockResolvedValueOnce(meta);
      store.getState().setDocument(imported);
      expect(await store.getState().save()).toBe(false);
      await vi.advanceTimersByTimeAsync(5100);
      expect(store.getState().isDirty).toBe(false);
      store.getState().updateNode('n_0', { text: '修改子节点' });
      expect(await store.getState().save()).toBe(true);
      expect(updateMindMapMock).toHaveBeenCalledTimes(3);
      for (const [id, payload] of updateMindMapMock.mock.calls) {
        expect(id).toBe(meta.id);
        expect(payload).not.toHaveProperty('title');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('exports extended LayoutType, LayoutCategory, SubtreeStructureClass, SpacingTier, and AssociationArrowMode types', () => {
    const structureClasses: SubtreeStructureClass[] = [
      'tree',
      'logic-tree',
      'orgchart-vertical',
      'orgchart-horizontal',
      'timeline',
      'fishbone',
    ];
    const spacingTiers: SpacingTier[] = ['compact', 'default', 'spacious'];
    const arrowModes: AssociationArrowMode[] = ['end', 'both', 'none'];
    const layoutTypes: LayoutType[] = [
      'tree',
      'balanced',
      'logic-tree',
      'logic-balanced',
      'orgchart-vertical',
      'orgchart-horizontal',
      'timeline',
      'fishbone',
    ];
    const layoutCategories: LayoutCategory[] = [
      'mindmap',
      'logic',
      'orgchart',
      'fishbone',
      'custom',
    ];

    expect(structureClasses).toHaveLength(6);
    expect(spacingTiers).toHaveLength(3);
    expect(arrowModes).toHaveLength(3);
    expect(layoutTypes).toContain('fishbone');
    expect(layoutTypes).toContain('timeline');
    expect(layoutCategories).toContain('fishbone');
  });

  it('sets and deletes node structureClass and preferredSide on null or undefined in updateNode and updateNodesBatch', () => {
    const store = createMindMapStore();
    const doc = buildDeepTreeDocument(3, 2, 1, 0);
    store.getState().setDocument(doc);

    store.getState().updateNode('n_0', {
      structureClass: 'fishbone',
      preferredSide: 'left',
    });

    let n0 = getCachedNodeIndex(store.getState().document.root).nodeById.get('n_0')!;
    expect(n0.structureClass).toBe('fishbone');
    expect(n0.preferredSide).toBe('left');

    // Explicit null deletes structureClass while preserving preferredSide
    store.getState().updateNode('n_0', { structureClass: null });
    n0 = getCachedNodeIndex(store.getState().document.root).nodeById.get('n_0')!;
    expect(Object.prototype.hasOwnProperty.call(n0, 'structureClass')).toBe(false);
    expect(n0.preferredSide).toBe('left');

    // Explicit undefined deletes preferredSide
    store.getState().updateNode('n_0', { preferredSide: undefined });
    n0 = getCachedNodeIndex(store.getState().document.root).nodeById.get('n_0')!;
    expect(Object.prototype.hasOwnProperty.call(n0, 'preferredSide')).toBe(false);

    // Batch set & batch null clear
    store.getState().updateNodesBatch(['n_1', 'n_2'], {
      structureClass: 'timeline',
      preferredSide: 'right',
    });
    const idxAfterSet = getCachedNodeIndex(store.getState().document.root);
    expect(idxAfterSet.nodeById.get('n_1')?.structureClass).toBe('timeline');
    expect(idxAfterSet.nodeById.get('n_2')?.preferredSide).toBe('right');

    const versionBeforeNoop = store.getState()._documentVersion;
    store.getState().updateNodesBatch(['n_1', 'n_2'], {
      structureClass: 'timeline',
      preferredSide: 'right',
    });
    expect(store.getState()._documentVersion).toBe(versionBeforeNoop);

    store.getState().updateNodesBatch(['n_1', 'n_2'], {
      structureClass: null,
      preferredSide: null,
    });
    const idxAfterClear = getCachedNodeIndex(store.getState().document.root);
    expect(Object.prototype.hasOwnProperty.call(idxAfterClear.nodeById.get('n_1'), 'structureClass')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(idxAfterClear.nodeById.get('n_2'), 'preferredSide')).toBe(false);
  });

  it('persists spacingTier and taperedEdges in renderConfig and restores them on loadMindMap while keeping spotlightMode session-only', async () => {
    const store = createMindMapStore();
    expect(store.getState().spacingTier).toBe('default');
    expect(store.getState().taperedEdges).toBe(true);
    expect(store.getState().spotlightMode).toBe(false);

    // spotlightMode is pure UI session state (does not mark dirty)
    store.getState().setSpotlightMode(true);
    expect(store.getState().spotlightMode).toBe(true);
    expect(store.getState().isDirty).toBe(false);
    expect(store.getState()._documentVersion).toBe(0);

    // spacingTier & taperedEdges sync to renderConfig and mark dirty
    store.getState().setSpacingTier('spacious');
    store.getState().setTaperedEdges(false);
    expect(store.getState().spacingTier).toBe('spacious');
    expect(store.getState().taperedEdges).toBe(false);
    expect(store.getState().isDirty).toBe(true);

    const rc = store.getState().getRenderConfig();
    expect(rc.spacingTier).toBe('spacious');
    expect(rc.taperedEdges).toBe(false);
    expect(store.getState().document.meta.renderConfig?.spacingTier).toBe('spacious');
    expect(store.getState().document.meta.renderConfig?.taperedEdges).toBe(false);

    // Simulate loading another map that persisted compact + taperedEdges=false
    const persistedDoc = buildDeepTreeDocument(2, 2, 1, 0);
    persistedDoc.meta.renderConfig = {
      layoutId: 'balanced',
      direction: 'both',
      styleId: 'colorful',
      edgeType: 'curved',
      spacingTier: 'compact',
      taperedEdges: false,
      layoutConfig: {
        horizontalGap: 60,
        verticalGap: 18,
        nodeMinWidth: 80,
        nodeMaxWidth: 320,
        nodeHeight: 36,
        rootNodeHeight: 44,
        direction: 'both',
        spacingTier: 'compact',
      },
    };
    getMindMapMock.mockResolvedValueOnce(makeVfsMeta('mm_persisted'));
    getMindMapContentMock.mockResolvedValueOnce(JSON.stringify(persistedDoc));

    await store.getState().loadMindMap('mm_persisted');
    expect(store.getState().spacingTier).toBe('compact');
    expect(store.getState().taperedEdges).toBe(false);
    expect(store.getState().spotlightMode).toBe(false);
    expect(store.getState().isDirty).toBe(false);
  });

  it('does not announce automatic folding for a large shallow map without foldable branches', async () => {
    const store = createMindMapStore();
    const doc = buildDeepTreeDocument(20, 100, 0, 0);
    getMindMapMock.mockResolvedValueOnce(makeVfsMeta('mm_wide'));
    getMindMapContentMock.mockResolvedValueOnce(JSON.stringify(doc));

    await store.getState().loadMindMap('mm_wide');

    const state = store.getState();
    expect(state.autoFoldedInitialCount).toBeNull();
    expect(state.document.root.children.every((node) => !node.collapsed)).toBe(true);
    expect(state.isDirty).toBe(false);
  });

  it('auto-folds depth >= 3 branches in memory on >1500-node initial open without dirtying, and skips when manual folds or local drafts exist', async () => {
    vi.useFakeTimers();
    try {
      const store = createMindMapStore();
      // 1 + 10 + 50 + 250 + 1500 = 1811 nodes (> 1500), all expanded initially
      const hugeDoc = buildDeepTreeDocument(10, 5, 5, 6);
      getMindMapMock.mockResolvedValueOnce(makeVfsMeta('mm_huge_clean'));
      getMindMapContentMock.mockResolvedValueOnce(JSON.stringify(hugeDoc));

      await store.getState().loadMindMap('mm_huge_clean');

      const stateAfterCleanLoad = store.getState();
      expect(stateAfterCleanLoad.autoFoldedInitialCount).toBe(1811);
      expect(stateAfterCleanLoad.isDirty).toBe(false);
      expect(stateAfterCleanLoad._documentVersion).toBe(0);

      let depth0To2Collapsed = 0;
      let depth3BranchesTotal = 0;
      let depth3BranchesCollapsed = 0;
      traverseDFS(stateAfterCleanLoad.document.root, (node, _parent, _idx, depth) => {
        if (depth < 3 && node.collapsed === true) depth0To2Collapsed += 1;
        if (depth === 3 && node.children.length > 0) {
          depth3BranchesTotal += 1;
          if (node.collapsed === true) depth3BranchesCollapsed += 1;
        }
      });
      expect(depth0To2Collapsed).toBe(0);
      expect(depth3BranchesTotal).toBe(250);
      expect(depth3BranchesCollapsed).toBe(250);

      // Advance timers to verify auto-save is NEVER triggered
      await vi.advanceTimersByTimeAsync(5000);
      expect(updateMindMapMock).not.toHaveBeenCalled();

      // Dismiss notice clears autoFoldedInitialCount
      store.getState().dismissAutoFoldNotice();
      expect(store.getState().autoFoldedInitialCount).toBeNull();

      // Case 2: Map already has a manual collapsed === true branch -> do NOT auto-fold rest
      const manuallyFoldedDoc = buildDeepTreeDocument(10, 5, 5, 6);
      manuallyFoldedDoc.root.children[0].collapsed = true;
      getMindMapMock.mockResolvedValueOnce(makeVfsMeta('mm_huge_manual'));
      getMindMapContentMock.mockResolvedValueOnce(JSON.stringify(manuallyFoldedDoc));

      await store.getState().loadMindMap('mm_huge_manual');
      expect(store.getState().autoFoldedInitialCount).toBeNull();
      const untouchedD3 = getCachedNodeIndex(store.getState().document.root).nodeById.get('n_1_0_0');
      expect(untouchedD3?.collapsed).toBeUndefined();

      // Case 3: Recovered local draft -> do NOT auto-fold
      const draftDoc = buildDeepTreeDocument(10, 5, 5, 6);
      const updatedAt = '2026-12-06T15:00:00.000Z';
      writeDraft({
        mindmapId: 'mm_huge_draft',
        document: draftDoc,
        currentView: 'mindmap',
        focusedNodeId: 'root',
        savedAt: updatedAt,
        baseUpdatedAt: updatedAt,
        layoutId: 'balanced',
        layoutDirection: 'both',
        styleId: 'default',
        edgeType: 'bezier',
      });
      getMindMapMock.mockResolvedValueOnce(makeVfsMeta('mm_huge_draft', updatedAt));
      getMindMapContentMock.mockResolvedValueOnce(JSON.stringify(buildDeepTreeDocument(2, 1, 1, 0)));

      await store.getState().loadMindMap('mm_huge_draft');
      expect(store.getState().isDirty).toBe(true);
      expect(store.getState().autoFoldedInitialCount).toBeNull();
      const draftD3 = getCachedNodeIndex(store.getState().document.root).nodeById.get('n_0_0_0');
      expect(draftD3?.collapsed).toBeUndefined();
      removeDraftFromStorage('mm_huge_draft');
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces continuous updateAssociationCurve drag frames, resets control points on null, and updates arrowMode', () => {
    const store = createMindMapStore();
    store.getState().setDocument(buildDeepTreeDocument(3, 2, 1, 0));

    const assocId = store.getState().addAssociation('n_0', 'n_2', 'Cross-ref');
    expect(assocId).toBeTruthy();
    const historyAfterAdd = store.getState().history.past.length;

    // Simulate 5 rapid drag frames on controlOffset1 & controlOffset2 -> single Undo entry
    for (let step = 1; step <= 5; step += 1) {
      store.getState().updateAssociationCurve(assocId!, {
        controlOffset1: { dx: step * 12, dy: -step * 8 },
        controlOffset2: { dx: -step * 10, dy: step * 6 },
      });
    }

    expect(store.getState().history.past.length).toBe(historyAfterAdd + 1);
    let assoc = store.getState().document.associations!.find((a) => a.id === assocId)!;
    expect(assoc.controlOffset1).toEqual({ dx: 60, dy: -40 });
    expect(assoc.controlOffset2).toEqual({ dx: -50, dy: 30 });

    // Update arrowMode to 'both' (discrete history step)
    store.getState().updateAssociationCurve(assocId!, { arrowMode: 'both' });
    expect(store.getState().history.past.length).toBe(historyAfterAdd + 2);
    assoc = store.getState().document.associations!.find((a) => a.id === assocId)!;
    expect(assoc.arrowMode).toBe('both');

    // Reset controlOffset1 to null while keeping controlOffset2 and arrowMode
    store.getState().updateAssociationCurve(assocId!, { controlOffset1: null });
    assoc = store.getState().document.associations!.find((a) => a.id === assocId)!;
    expect(Object.prototype.hasOwnProperty.call(assoc, 'controlOffset1')).toBe(false);
    expect(assoc.controlOffset2).toEqual({ dx: -50, dy: 30 });
    expect(assoc.arrowMode).toBe('both');

    // Undo reset -> controlOffset1 restored; Undo arrowMode -> arrowMode undefined; Undo drag -> both offsets cleared
    store.getState().undo();
    assoc = store.getState().document.associations!.find((a) => a.id === assocId)!;
    expect(assoc.controlOffset1).toEqual({ dx: 60, dy: -40 });

    store.getState().undo();
    assoc = store.getState().document.associations!.find((a) => a.id === assocId)!;
    expect(assoc.arrowMode).toBeUndefined();

    store.getState().undo();
    assoc = store.getState().document.associations!.find((a) => a.id === assocId)!;
    expect(assoc.controlOffset1).toBeUndefined();
    expect(assoc.controlOffset2).toBeUndefined();
  });

  it('reorders siblings atomically via moveNodeBySiblingOffset with >=99.8% structural sharing and single-step Undo', () => {
    const store = createMindMapStore();
    // 1 + 10 + 50 + 200 + 800 = 1061 nodes
    const doc = buildDeepTreeDocument(10, 5, 4, 4);
    store.getState().setDocument(doc);

    const beforeRoot = store.getState().document.root;
    const beforeIndex = getCachedNodeIndex(beforeRoot);
    const historyLenBefore = store.getState().history.past.length;

    // Boundary checks: root, first child (-1), last child (+1) return false without pushing history
    expect(store.getState().moveNodeBySiblingOffset('root', -1)).toBe(false);
    expect(store.getState().moveNodeBySiblingOffset('n_0_0', -1)).toBe(false);
    expect(store.getState().moveNodeBySiblingOffset('n_0_4', 1)).toBe(false);
    expect(store.getState().history.past).toHaveLength(historyLenBefore);

    // Move n_0_2 up (-1) -> swaps into index 1 before n_0_1
    const movedUp = store.getState().moveNodeBySiblingOffset('n_0_2', -1);
    expect(movedUp).toBe(true);
    expect(store.getState().history.past).toHaveLength(historyLenBefore + 1);

    const afterRoot = store.getState().document.root;
    const afterIndex = getCachedNodeIndex(afterRoot);
    const parentChildrenIds = afterIndex.nodeById.get('n_0')!.children.map((c) => c.id);
    expect(parentChildrenIds).toEqual(['n_0_0', 'n_0_2', 'n_0_1', 'n_0_3', 'n_0_4']);

    // Structural sharing audit: ONLY 'root' and 'n_0' should be cloned (2 out of 1061 nodes => 99.81% shared!)
    let sharedCount = 0;
    let clonedCount = 0;
    for (const [id, prevNode] of beforeIndex.nodeById) {
      const nextNode = afterIndex.nodeById.get(id);
      if (nextNode === prevNode) {
        sharedCount += 1;
      } else {
        clonedCount += 1;
      }
    }
    expect(clonedCount).toBe(2);
    expect(sharedCount / beforeIndex.totalCount).toBeGreaterThan(0.998);

    // Single undo restores exact original order
    store.getState().undo();
    const restoredIds = getCachedNodeIndex(store.getState().document.root)
      .nodeById.get('n_0')!
      .children.map((c) => c.id);
    expect(restoredIds).toEqual(['n_0_0', 'n_0_1', 'n_0_2', 'n_0_3', 'n_0_4']);
  });

  it('defines all 45 mindmap layout & style i18n keys symmetrically in zh-CN and en-US with zero emojis', () => {
    const requiredKeys = [
      'layouts.fishbone',
      'layouts.fishboneDesc',
      'presets.fishboneRight',
      'presets.fishboneLeft',
      'structure.fishbone',
      'style.spacingTier',
      'style.spacingCompact',
      'style.spacingDefault',
      'style.spacingSpacious',
      'style.taperedEdges',
      'style.branchStructure',
      'style.branchStructureInherit',
      'style.preferredSide',
      'style.sideAuto',
      'style.sideLeft',
      'style.sideRight',
      'toolbar.spotlightMode',
      'toolbar.spotlightModeHint',
      'toolbar.autoFoldBanner',
      'toolbar.autoFoldExpandAll',
      'toolbar.autoFoldDismiss',
      'contextMenu.branchStructure',
      'contextMenu.structureInherit',
      'contextMenu.pinSide',
      'contextMenu.pinSideAuto',
      'contextMenu.pinSideLeft',
      'contextMenu.pinSideRight',
      'export.exportMermaid',
      'export.dialogExportMermaid',
      'export.filterMermaid',
      'export.exportFreemind',
      'export.dialogExportFreemind',
      'export.filterFreemind',
      'export.exportPureSvg',
      'export.dialogPureSvg',
      'import.filterMermaid',
      'import.filterFreemind',
      'association.resetCurve',
      'association.controlPointHint',
      'association.arrowEnd',
      'association.arrowBoth',
      'association.arrowNone',
      'shortcuts.collapseLevel1To5',
      'shortcuts.spotlightMode',
      'shortcuts.moveSibling',
    ];

    const emojiRegex = /\p{Extended_Pictographic}/u;

    for (const key of requiredKeys) {
      const zhVal = getNestedValue(zhMindMap as unknown as Record<string, unknown>, key);
      const enVal = getNestedValue(enMindMap as unknown as Record<string, unknown>, key);
      expect(typeof zhVal, `zh-CN missing ${key}`).toBe('string');
      expect(typeof enVal, `en-US missing ${key}`).toBe('string');
      expect((zhVal as string).trim().length).toBeGreaterThan(0);
      expect((enVal as string).trim().length).toBeGreaterThan(0);
      expect(emojiRegex.test(zhVal as string), `zh-CN ${key} contains emoji`).toBe(false);
      expect(emojiRegex.test(enVal as string), `en-US ${key} contains emoji`).toBe(false);
    }

    expect(
      getNestedValue(zhMindMap as unknown as Record<string, unknown>, 'toolbar.autoFoldBanner'),
    ).toContain('{{count}}');
    expect(
      getNestedValue(enMindMap as unknown as Record<string, unknown>, 'toolbar.autoFoldBanner'),
    ).toContain('{{count}}');
  });

  it('[P0-1] preserves local draft & conflict slot across failed conflict reloads and supports saveConflictAsCopy (Keep Both)', async () => {
    const mapId = 'mm_conflict_safe';
    removeDraftFromStorage(mapId);
    removeConflictSnapshot(mapId);

    const store = createMindMapStore();
    const initialDoc = buildDeepTreeDocument(2, 2, 1, 0);
    getMindMapMock.mockResolvedValueOnce(makeVfsMeta(mapId, '2026-12-07T01:00:00.000Z'));
    getMindMapContentMock.mockResolvedValueOnce(JSON.stringify(initialDoc));
    await store.getState().loadMindMap(mapId);

    // Local edits + persisted draft before conflict
    store.getState().updateNode('root', { text: 'My Local Precious Draft' });
    store.getState().setSpacingTier('spacious');
    store.getState().saveDraftSync();
    expect(readDraft(mapId)?.document.root.text).toBe('My Local Precious Draft');

    // Scenario A: save() hits MINDMAP_UPDATE_CONFLICT AND loadMindMap fails (e.g. IPC error / crash mid-reload)
    updateMindMapMock.mockRejectedValueOnce(
      new Error('MINDMAP_UPDATE_CONFLICT: expected_updated_at=2026-12-07T01:00:00.000Z'),
    );
    getMindMapMock.mockRejectedValueOnce(new Error('IPC pipe disconnected during reload'));

    const conflictSaveOk = await store.getState().save();
    expect(conflictSaveOk).toBe(false);
    // CRITICAL: Neither local draft nor persistent conflict slot may be deleted when loadMindMap failed!
    expect(readDraft(mapId)?.document.root.text).toBe('My Local Precious Draft');
    expect(readConflictSnapshot(mapId)?.document.root.text).toBe('My Local Precious Draft');
    expect(store.getState().conflictSnapshot?.document.root.text).toBe('My Local Precious Draft');

    // Simulate full browser restart -> fresh store instance loads server version and recovers conflictSnapshot from persistent conflict slot
    const restartedStore = createMindMapStore();
    const serverDoc = buildDeepTreeDocument(2, 2, 1, 0);
    serverDoc.root.text = 'Remote Collaborator Version';
    getMindMapMock.mockResolvedValueOnce(makeVfsMeta(mapId, '2026-12-07T02:00:00.000Z'));
    getMindMapContentMock.mockResolvedValueOnce(JSON.stringify(serverDoc));

    await restartedStore.getState().loadMindMap(mapId);
    expect(restartedStore.getState().document.root.text).toBe('Remote Collaborator Version');
    expect(restartedStore.getState().conflictSnapshot?.document.root.text).toBe('My Local Precious Draft');
    expect(restartedStore.getState().conflictSnapshot?.spacingTier).toBe('spacious');

    // Scenario B: Keep Both (saveConflictAsCopy) fails first -> conflict slot MUST stay intact
    createMindMapMock.mockRejectedValueOnce(new Error('Disk temporarily busy'));
    await expect(restartedStore.getState().saveConflictAsCopy()).rejects.toThrow('Disk temporarily busy');
    expect(readConflictSnapshot(mapId)).not.toBeNull();
    expect(restartedStore.getState().conflictSnapshot).not.toBeNull();

    // Scenario C: Keep Both succeeds -> forks a new mindmap via createMindMap and THEN clears conflict slot
    createMindMapMock.mockResolvedValueOnce(makeVfsMeta('mm_forked_copy', '2026-12-07T02:05:00.000Z'));
    const forkedId = await restartedStore.getState().saveConflictAsCopy();
    expect(forkedId).toBe('mm_forked_copy');
    expect(createMindMapMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: expect.stringContaining('My Local Precious Draft'),
        defaultView: 'mindmap',
      }),
    );
    const savedCopyDoc = JSON.parse(
      createMindMapMock.mock.calls[createMindMapMock.mock.calls.length - 1][0].content as string,
    ) as MindMapDocument;
    expect(savedCopyDoc.root.text).toBe('My Local Precious Draft');
    expect(savedCopyDoc.meta?.renderConfig?.spacingTier).toBe('spacious');
    expect(readConflictSnapshot(mapId)).toBeNull();
    expect(restartedStore.getState().conflictSnapshot).toBeNull();

    removeDraftFromStorage(mapId);
    removeConflictSnapshot(mapId);
  });

  it('[P1-4] strips untouched transient initial auto-folds when saving unrelated edits while preserving explicit user collapse toggles', async () => {
    const mapId = 'mm_transient_autofold';
    removeDraftFromStorage(mapId);
    const store = createMindMapStore();
    const hugeDoc = buildDeepTreeDocument(10, 5, 5, 6); // 1,811 nodes, 0 manual folds

    getMindMapMock.mockResolvedValueOnce(makeVfsMeta(mapId, '2026-12-07T03:00:00.000Z'));
    getMindMapContentMock.mockResolvedValueOnce(JSON.stringify(hugeDoc));
    await store.getState().loadMindMap(mapId);

    // Live memory view auto-folded all 250 depth-3 branches
    expect(store.getState().autoFoldedInitialCount).toBe(1811);
    expect(getCachedNodeIndex(store.getState().document.root).nodeById.get('n_0_0_0')?.collapsed).toBe(true);

    // User edits ONLY root title and explicitly toggles n_0_0_0 (expand) + n_0_0_1 (expand then re-collapse intentionally)
    store.getState().updateNode('root', { text: 'Edited Huge Root' });
    store.getState().toggleCollapse('n_0_0_0'); // now explicitly expanded (false)
    store.getState().toggleCollapse('n_0_0_1'); // expand
    store.getState().toggleCollapse('n_0_0_1'); // explicitly re-collapse (true)

    updateMindMapMock.mockResolvedValueOnce(makeVfsMeta(mapId, '2026-12-07T03:01:00.000Z'));
    const ok = await store.getState().save();
    expect(ok).toBe(true);

    const persistedJson = JSON.parse(
      updateMindMapMock.mock.calls[updateMindMapMock.mock.calls.length - 1][1].content as string,
    ) as MindMapDocument;

    let persistedCollapsedCount = 0;
    traverseDFS(persistedJson.root, (node) => {
      if (node.collapsed === true) persistedCollapsedCount += 1;
    });
    // ONLY the 1 branch explicitly collapsed by the user (n_0_0_1) is persisted as collapsed:true;
    // the remaining 248 untouched auto-folded branches stay unfolded!
    expect(persistedCollapsedCount).toBe(1);
    expect(getCachedNodeIndex(persistedJson.root).nodeById.get('n_0_0_1')?.collapsed).toBe(true);
    expect(getCachedNodeIndex(persistedJson.root).nodeById.get('n_2_0_0')?.collapsed).toBeUndefined();
    removeDraftFromStorage(mapId);
  });
});
