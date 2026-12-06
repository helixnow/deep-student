import React from 'react';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactFlowInstance } from '@xyflow/react';
import {
  DS_EXCERPT_MIME,
  sanitizeExcerptDragPayload,
  type ExcerptDragPayload,
  type PdfSemanticAnchor,
} from '@/ui-sdk';
import { createMindMapStore } from '../../store/mindmapStore';
import type { MindMapDocument, MindMapNode } from '../../types';
import { useCanvasExcerptDrop } from '../../components/mindmap/hooks/useCanvasExcerptDrop';
import { findNodeById } from '../node/find';
import {
  __resetMindMapAnchorEdgeSyncForTests,
  DS_EXCERPT_BATCH_MIME,
  EXCERPT_TITLE_MAX_CODE_POINTS,
  buildExcerptsBatchTree,
  distillExcerpt,
  distillExcerptTitle,
  parseExcerptDragPayloads,
  registerMindMapAnchorEdgeSink,
} from '../excerptIngest';

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

function makePdfAnchor(page: number, label = 'Functional Analysis Notes'): PdfSemanticAnchor {
  return {
    kind: 'pdf',
    resourceId: 'pdf_functional_analysis_01',
    page,
    rect: { x: 0.1, y: 0.18 + (page % 5) * 0.1, w: 0.72, h: 0.08 },
    label,
  };
}

function makeExcerpt(
  text: string,
  page = 101,
  sourceTitle = 'Functional Analysis Notes',
): ExcerptDragPayload {
  const payload = sanitizeExcerptDragPayload({
    excerptKind: 'text',
    text,
    anchor: makePdfAnchor(page, sourceTitle),
    sourceTitle,
  });
  if (!payload) {
    throw new Error('Failed to build valid ExcerptDragPayload in test');
  }
  return payload;
}

function makeLargeMindMapDocument(branchCount = 100, leavesPerBranch = 50): MindMapDocument {
  const branches: MindMapNode[] = [];
  for (let b = 0; b < branchCount; b += 1) {
    const leaves: MindMapNode[] = [];
    for (let l = 0; l < leavesPerBranch; l += 1) {
      leaves.push({
        id: `b_${b}_leaf_${l}`,
        text: `Topic ${b}.${l}`,
        children: [],
      });
    }
    branches.push({
      id: `b_${b}`,
      text: `Chapter ${b}`,
      collapsed: b === 0,
      children: leaves,
    });
  }
  return {
    version: '1.0',
    root: {
      id: 'root',
      text: 'Graduate Mathematics Map',
      children: branches,
    },
    meta: { createdAt: '2026-12-06T00:00:00.000Z' },
  };
}

function collectAllNodeObjectRefs(root: MindMapNode): Map<string, MindMapNode> {
  const map = new Map<string, MindMapNode>();
  const stack: MindMapNode[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    map.set(cur.id, cur);
    for (let i = cur.children.length - 1; i >= 0; i -= 1) {
      stack.push(cur.children[i]);
    }
  }
  return map;
}

describe('Wave 2 Track 7: MarginNote 5 Batch Excerpt Ingest & Progressive Disclosure', () => {
  beforeEach(() => {
    __resetMindMapAnchorEdgeSyncForTests();
  });

  afterEach(() => {
    __resetMindMapAnchorEdgeSyncForTests();
    vi.restoreAllMocks();
  });

  it('commits multi-excerpt batch in ONE store transaction, ONE undo step, ONE edge upsert batch, and >=99.9% structural sharing on 5,101 nodes', () => {
    const upsertAnchorEdges = vi.fn(async () => undefined);
    const pruneAnchorEdgesBySource = vi.fn(async () => undefined);
    const unregister = registerMindMapAnchorEdgeSink({
      upsertAnchorEdges,
      pruneAnchorEdgesBySource,
    });

    const largeDoc = makeLargeMindMapDocument(100, 50); // 1 + 100 + 5000 = 5,101 nodes
    const beforeRefs = collectAllNodeObjectRefs(largeDoc.root);
    expect(beforeRefs.size).toBe(5101);

    const store = createMindMapStore();
    store.setState({
      mindmapId: 'mm_wave2_batch',
      document: largeDoc,
      isDirty: false,
    });

    let storeBroadcastCount = 0;
    const unsub = store.subscribe(() => {
      storeBroadcastCount += 1;
    });

    const batchPayloads = Array.from({ length: 12 }, (_, idx) =>
      makeExcerpt(
        `Lemma ${idx + 1}: Closed subspaces of reflexive Banach spaces remain reflexive. Proof uses weak-star compactness of the unit ball.`,
        210 + idx,
      ),
    );

    const createdIds = store.getState().ingestExcerptsBatch(batchPayloads, {
      mode: 'child',
      targetNodeId: 'b_0_leaf_0',
    });

    unsub();

    expect(createdIds).toHaveLength(12);
    // Single Zustand set() broadcast -> layout engine & canvas subscribers run ONCE
    expect(storeBroadcastCount).toBe(1);
    // Single Undo history step
    expect(store.getState().history.past).toHaveLength(1);
    // Single batch IPC upsert for all 12 anchor edges
    expect(upsertAnchorEdges).toHaveBeenCalledTimes(1);
    expect(upsertAnchorEdges.mock.calls[0]?.[0]).toHaveLength(12);

    // Verify >=99.9% structural sharing across the 5,101 original nodes
    // Only the 3 spine ancestors ('root', 'b_0', 'b_0_leaf_0') should be cloned!
    const afterRoot = store.getState().document.root;
    const afterRefs = collectAllNodeObjectRefs(afterRoot);
    let sharedIdenticalCount = 0;
    for (const [id, prevObj] of beforeRefs.entries()) {
      if (afterRefs.get(id) === prevObj) {
        sharedIdenticalCount += 1;
      }
    }
    expect(sharedIdenticalCount).toBe(5101 - 3);
    expect(sharedIdenticalCount / beforeRefs.size).toBeGreaterThan(0.999);

    // Verify all 12 cards are mounted under 'b_0_leaf_0' and entering state was recorded in the same commit
    const targetParent = findNodeById(afterRoot, 'b_0_leaf_0')!;
    expect(targetParent.children.map((c) => c.id)).toEqual(createdIds);
    for (const id of createdIds) {
      expect(store.getState().agentEnteringIds.has(id)).toBe(true);
    }

    // Single Cmd+Z reverts all 12 excerpt cards in one atomic step
    store.getState().undo();
    expect(findNodeById(store.getState().document.root, 'b_0_leaf_0')!.children).toHaveLength(0);
    expect(store.getState().history.past).toHaveLength(0);

    // Redo brings all 12 back
    store.getState().redo();
    expect(findNodeById(store.getState().document.root, 'b_0_leaf_0')!.children).toHaveLength(12);

    unregister();
  });

  it('enforces idempotent deduplication across intra-batch duplicates and already-ingested tree excerpts', () => {
    const store = createMindMapStore();
    store.setState({
      mindmapId: 'mm_idempotent',
      document: makeLargeMindMapDocument(3, 3),
    });

    const p1 = makeExcerpt('Hahn-Banach extension preserves sublinear functional bounds.', 45);
    const p2 = makeExcerpt('Uniform Boundedness Principle requires completeness of domain.', 48);
    const p3 = makeExcerpt('Open Mapping Theorem maps open balls onto neighborhoods of zero.', 52);

    // Batch with intra-batch duplicate p1
    const firstRun = store.getState().ingestExcerptsBatch([p1, p2, p1], {
      mode: 'child',
      targetNodeId: 'b_1',
    });
    expect(firstRun).toHaveLength(2);
    expect(store.getState().history.past).toHaveLength(1);

    // Pure re-drop of exact same [p1, p2] -> 100% idempotent no-op (0 mutations, 0 history entries, identical root ref)
    const rootBeforeNoOp = store.getState().document.root;
    let notifyCount = 0;
    const unsub = store.subscribe(() => {
      notifyCount += 1;
    });
    const duplicateRun = store.getState().ingestExcerptsBatch([p1, p2], {
      mode: 'child',
      targetNodeId: 'b_1',
    });
    unsub();

    expect(duplicateRun).toEqual([]);
    expect(notifyCount).toBe(0);
    expect(store.getState().document.root).toBe(rootBeforeNoOp);
    expect(store.getState().history.past).toHaveLength(1);

    // Overlapping batch [p2, p3] -> skips existing p2 and inserts only p3 in 1 undo step
    const partialRun = store.getState().ingestExcerptsBatch([p2, p3], {
      mode: 'child',
      targetNodeId: 'b_1',
    });
    expect(partialRun).toHaveLength(1);
    expect(findNodeById(store.getState().document.root, 'b_1')!.children).toHaveLength(3 + 3);
    expect(store.getState().history.past).toHaveLength(2);

    // Pure tree helper exposes exact skippedCount diagnostics
    const pureRes = buildExcerptsBatchTree(store.getState().document.root, [p1, p2, p3], {
      mode: 'child',
      targetNodeId: 'b_1',
    });
    expect(pureRes.changed).toBe(false);
    expect(pureRes.skippedCount).toBe(3);
    expect(pureRes.root).toBe(store.getState().document.root);
  });

  it('progressively distills 500+ char Chinese & English academic excerpts into concise titles while preserving verbatim text + page provenance in note / sourceRef', () => {
    // 1. 560+ char Chinese academic excerpt with multi-paragraph break, inline LaTeX, and long opening sentence (>72 code points)
    const longChineseVerbatim = [
      '在无穷维可分复希尔伯特空间中，紧自伴线性算子 $T \\in \\mathcal{B}(H)$ 关于由其特征向量构成的标准正交基具有谱分解表示，且除零特征值外每个非零特征值的几何重数均为有限维。',
      '',
      '进一步地，若算子序列 $\\{T_n\\}$ 按算子范数收敛于紧算子 $T$，则每个孤立非零谱点处的里斯谱投影算子亦按范数收敛；这一性质构成了量子力学微扰论与积分方程数值谱逼近严格收敛性证明的核心基石，使得高维连续谱问题可以稳定约化为有限秩矩阵特征值计算。',
      '此外，当核函数满足平方可积条件 $K \\in L^2(\\Omega \\times \\Omega)$ 时，对应的希尔伯特-施密特积分算子天然属于紧算子理想，其奇异值平方和严格等于核函数的二范数平方。',
      '由此可推知，任何第一类弗雷德霍姆积分方程在无穷维空间上的逆算子必定无界，必须借助吉洪诺夫正则化抑制高频观测噪声放大。',
      '上述谱定理与正则化框架共同奠定了现代反问题数学理论的严密体系。',
    ].join('\n');

    expect(Array.from(longChineseVerbatim).length).toBeGreaterThan(320);

    const cnPayload = makeExcerpt(longChineseVerbatim, 314, '泛函分析讲义');
    const store = createMindMapStore();
    const [cnNodeId] = store.getState().ingestExcerptsBatch([cnPayload], {
      mode: 'child',
      targetNodeId: store.getState().document.root.id,
    });

    const cnNode = findNodeById(store.getState().document.root, cnNodeId)!;
    // Title is refined at semantic comma boundary (<= 72 code points) rather than 350+ char giant block
    expect(Array.from(cnNode.text).length).toBeLessThanOrEqual(EXCERPT_TITLE_MAX_CODE_POINTS);
    expect(cnNode.text).toBe(
      '在无穷维可分复希尔伯特空间中，紧自伴线性算子 $T \\in \\mathcal{B}(H)$ 关于由其特征向量构成的标准正交基具有谱分解表示\u2026',
    );
    // Verbatim full text (including blank line `\n\n` and LaTeX) + page provenance P.314 preserved losslessly in `note`
    expect(cnNode.note).toBeDefined();
    expect(cnNode.note!.includes(longChineseVerbatim)).toBe(true);
    expect(cnNode.note).toContain('泛函分析讲义 (P.314)');
    expect(cnNode.excerptQuote).toBe(longChineseVerbatim);
    expect(cnNode.anchors?.[0]).toMatchObject({ kind: 'pdf', page: 314 });

    // 2. 620+ char English academic excerpt with abbreviations (`Theorem 4.2.`, `e.g.`, `cf. p. 142`) and explicit sourceRef check
    const longEnglishVerbatim =
      'Theorem 4.2. For every compact metric space K (cf. Rudin, p. 142, e.g. closed bounded subsets of Euclidean space), any equicontinuous and pointwise bounded family of complex-valued functions on K contains a uniformly convergent subsequence on K.\n\n' +
      'Proof sketch: Choose a countable dense subset S of K by separability, apply a Cantor diagonalization argument across S to extract a subsequence converging at every point of S, and combine equicontinuity with the finite epsilon-net covering of K to upgrade pointwise convergence on S to uniform convergence across the entire compact domain K without invoking additional differentiability hypotheses.';

    expect(longEnglishVerbatim.length).toBeGreaterThan(600);
    const enPayload = makeExcerpt(longEnglishVerbatim, 142, 'Principles of Mathematical Analysis');
    const distilledEn = distillExcerpt(enPayload, { regionDefaultTitle: 'Excerpt' });

    // Does NOT falsely chop at "Theorem 4.2." or "cf." or "p." or "e.g."!
    expect(distilledEn.text.length).toBeLessThanOrEqual(EXCERPT_TITLE_MAX_CODE_POINTS);
    expect(distilledEn.text.startsWith('Theorem 4.2. For every compact metric space K')).toBe(true);
    expect(distilledEn.note!.includes(longEnglishVerbatim)).toBe(true);
    expect(distilledEn.note).toContain('Principles of Mathematical Analysis (P.142)');
    expect(distilledEn.sourceRef).toMatchObject({
      sourceId: 'pdf_functional_analysis_01',
      type: 'pdf',
      page: 142,
      locator: 'P.142',
      name: 'Principles of Mathematical Analysis (P.142)',
    });

    // 3. Explicit short title override keeps short title and still preserves full verbatim text + provenance
    const distilledWithExplicit = distillExcerpt(enPayload, {
      regionDefaultTitle: 'Excerpt',
      explicitTitle: 'Arzela-Ascoli Compactness Criterion',
    });
    expect(distilledWithExplicit.text).toBe('Arzela-Ascoli Compactness Criterion');
    expect(distilledWithExplicit.note!.includes(longEnglishVerbatim)).toBe(true);
    expect(distillExcerptTitle('# Spectral Decomposition\nBody text')).toBe('Spectral Decomposition');
  });

  it('parses JSON array, envelope object, and batch MIME drops in useCanvasExcerptDrop and prioritizes ingestExcerptsBatch', () => {
    const p1 = makeExcerpt('First batch highlight from PDF page 10.', 10);
    const p2 = makeExcerpt('Second batch highlight from PDF page 11.', 11);
    const p3 = makeExcerpt('Third batch highlight from PDF page 12.', 12);

    // Pure parser supports JSON array, `{ excerpts }`, `{ items }`, and NDJSON
    expect(parseExcerptDragPayloads(JSON.stringify([p1, p2])).isBatch).toBe(true);
    expect(parseExcerptDragPayloads(JSON.stringify([p1, p2])).payloads).toHaveLength(2);
    expect(parseExcerptDragPayloads(JSON.stringify({ excerpts: [p1, p2, p3] })).payloads).toHaveLength(3);
    expect(parseExcerptDragPayloads(`${JSON.stringify(p1)}\n${JSON.stringify(p2)}`).payloads).toHaveLength(2);

    const store = createMindMapStore();
    store.setState({
      mindmapId: 'mm_canvas_drop',
      document: makeLargeMindMapDocument(2, 2),
    });
    const batchSpy = vi.spyOn(store.getState(), 'ingestExcerptsBatch');

    const containerDiv = document.createElement('div');
    const containerRef = { current: containerDiv };
    const prevFocusedRef = { current: null as string | null };
    const mockRf = {
      screenToFlowPosition: ({ x, y }: { x: number; y: number }) => ({ x, y }),
      flowToScreenPosition: ({ x, y }: { x: number; y: number }) => ({ x, y }),
      getNodes: () => [],
      getZoom: () => 1,
      setCenter: vi.fn(),
    } as unknown as ReactFlowInstance;

    const { result } = renderHook(() =>
      useCanvasExcerptDrop({
        canvasContainerRef: containerRef,
        reactFlowInstance: mockRf,
        storeApi: store,
        layoutDirection: 'right',
        layoutNodeById: new Map([
          ['b_0', { id: 'b_0', position: { x: 200, y: 100 }, width: 140, height: 36, data: {} }],
          ['b_1', { id: 'b_1', position: { x: 200, y: 240 }, width: 140, height: 36, data: {} }],
        ]),
        reciteMode: false,
        isExporting: false,
        isCanvasReady: true,
        prevFocusedNodeIdRef: prevFocusedRef,
      }),
    );

    const makeSyntheticDropEvent = (
      mime: string,
      serialized: string,
      clientX: number,
      clientY: number,
      targetEl: EventTarget = containerDiv,
    ) => {
      const nativeEv = new MouseEvent('drop', { bubbles: true, cancelable: true, clientX, clientY });
      const dataTransfer = {
        types: [mime],
        dropEffect: 'copy',
        getData: (k: string) => (k === mime ? serialized : ''),
      };
      Object.defineProperty(nativeEv, 'dataTransfer', { value: dataTransfer });
      return {
        nativeEvent: nativeEv as unknown as DragEvent,
        dataTransfer,
        target: targetEl,
        currentTarget: containerDiv,
        clientX,
        clientY,
        altKey: false,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      } as unknown as React.DragEvent;
    };

    // 1. Drop JSON array of 3 excerpts onto canvas pane at y = 170 (between b_0 and b_1 -> insertIndex = 1)
    act(() => {
      result.current.handleExcerptDrop(
        makeSyntheticDropEvent(DS_EXCERPT_MIME, JSON.stringify([p1, p2, p3]), 220, 170),
      );
    });

    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(batchSpy).toHaveBeenLastCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ text: p1.text }),
        expect.objectContaining({ text: p2.text }),
        expect.objectContaining({ text: p3.text }),
      ]),
      { mode: 'branch', insertIndex: 1 },
    );
    expect(store.getState().document.root.children).toHaveLength(2 + 3);
    expect(store.getState().history.past).toHaveLength(1);

    // 2. Drop `{ excerpts: [...] }` envelope via DS_EXCERPT_BATCH_MIME onto node 'b_0' center 60% (merge mode)
    const nodeDom = document.createElement('div');
    nodeDom.className = 'react-flow__node';
    nodeDom.setAttribute('data-id', 'b_0');
    vi.spyOn(nodeDom, 'getBoundingClientRect').mockReturnValue({
      x: 100,
      y: 100,
      left: 100,
      top: 100,
      width: 200,
      height: 60,
      right: 300,
      bottom: 160,
      toJSON: () => ({}),
    });
    containerDiv.appendChild(nodeDom);

    const p4 = makeExcerpt('Fourth excerpt merged into compound card.', 60);
    const p5 = makeExcerpt('Fifth excerpt merged into compound card.', 61);
    act(() => {
      result.current.handleExcerptDrop(
        makeSyntheticDropEvent(
          DS_EXCERPT_BATCH_MIME,
          JSON.stringify({ excerpts: [p4, p5] }),
          200,
          130,
          nodeDom,
        ),
      );
    });

    expect(batchSpy).toHaveBeenCalledTimes(2);
    expect(batchSpy).toHaveBeenLastCalledWith(
      expect.any(Array),
      { mode: 'merge', targetNodeId: 'b_0' },
    );
    const mergedB0 = findNodeById(store.getState().document.root, 'b_0')!;
    expect(mergedB0.excerpts).toHaveLength(2);
    expect(mergedB0.isExpandedCard).toBe(true);
    expect(store.getState().history.past).toHaveLength(2);

    // 3. Non-excerpt OS file drops are ignored without calling preventDefault or ingestExcerptsBatch
    const fileDrop = makeSyntheticDropEvent('Files', '', 200, 130);
    act(() => {
      result.current.handleExcerptDrop(fileDrop);
    });
    expect(fileDrop.preventDefault).not.toHaveBeenCalled();
    expect(batchSpy).toHaveBeenCalledTimes(2);
  });
});
