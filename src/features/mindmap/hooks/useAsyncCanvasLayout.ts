/**
 * 智能双轨画布布局调度 Hook（主线程 0 帧延迟快轨 + 单例 Web Worker 万级节点异步卸载轨）
 *
 * 调度策略：
 * 1. 当展开节点数 `< asyncThreshold`（默认 1,500）或当前运行环境不支持 Worker（或处于普通单测环境）时：
 *    直接在渲染阶段同步完成布局计算，保持 0 帧延迟与测试确定性；
 * 2. 当展开节点数 `>= asyncThreshold` 且 Worker 可用时：
 *    立即返回上一帧稳定布局快照并将 `isLayoutComputing` 置为 `true`，
 *    将计算任务投递至全局单例复用的 Web Worker，通过单调递增 `requestId` 自动丢弃所有过期的中间结果，
 *    并在 Worker 异常时无缝降级回主线程同步计算。
 */

import { useEffect, useRef, useState } from 'react';
import type { Edge, Node } from '@xyflow/react';
import type { LayoutConfig, LayoutResult, MindMapNode } from '../types';
import type { LayoutDirection } from '../registry/types';
import { LayoutRegistry } from '../registry';
import { registerBuiltinLayouts } from '../layouts';
import { DEFAULT_LAYOUT_CONFIG } from '../constants';
import type {
   DepthGapScalingConfig,
  SemanticSpacingConfig,
} from '../constants/layout';
import type { CompactionLayoutConfig } from '../utils/layout/compactTree';
import { calculatePlacedNodesBounds, type MacroLayoutConfig } from '../utils/layout/helpers';
import type { LayoutBoundsWithMeta } from '../registry/types';
import type { FishboneEdgeData } from '../layouts/fishbone/FishboneLayoutEngine';
import { MAX_TREE_DEPTH } from '../utils/layout/countDescendants';
import type {
  MindMapLayoutWorkerRequest,
  MindMapLayoutWorkerResponse,
} from '../workers/mindmapLayout.worker';

/** 默认异步卸载节点数阈值 */
export const ASYNC_LAYOUT_NODE_THRESHOLD = 1500;

export interface LayoutWorkerLike {
  onmessage: ((event: MessageEvent<MindMapLayoutWorkerResponse>) => void) | null;
  onerror: ((event: ErrorEvent | Event) => void) | null;
  onmessageerror?: ((event: MessageEvent) => void) | null;
  postMessage(message: MindMapLayoutWorkerRequest): void;
  terminate(): void;
}

export interface UseAsyncCanvasLayoutParams {
  root: MindMapNode | undefined;
  layoutId: string;
  direction: LayoutDirection;
  config?: LayoutConfig;
  /** 展开节点数达到该阈值时切换 Web Worker 异步卸载（默认 1500） */
  asyncThreshold?: number;
  /** 是否对产出的节点坐标执行整数像素对齐（默认 true） */
  pixelAlign?: boolean;
  /** 自定义 Worker 工厂（测试注入；未提供时复用模块级单例 Worker） */
  workerFactory?: () => LayoutWorkerLike;
  /** 单测环境下显式启用 Worker 异步轨道（默认 false，确保常规组件单测同步确定性） */
  enableWorkerInTests?: boolean;
}

export interface UseAsyncCanvasLayoutResult {
  nodes: Node[];
  edges: Edge[];
  bounds: LayoutResult['bounds'];
  isLayoutComputing: boolean;
  usedWorker: boolean;
}

const EMPTY_LAYOUT_RESULT: LayoutResult = {
  nodes: [],
  edges: [],
  bounds: {
    minX: 0,
    minY: 0,
    maxX: 0,
    maxY: 0,
    width: 0,
    height: 0,
  },
};

function ensureMainThreadLayoutsRegistered(): void {
  if (LayoutRegistry.size === 0) {
    registerBuiltinLayouts();
  }
}

export function pixelAlignLayoutResult(raw: LayoutResult, pixelAlign: boolean): LayoutResult {
  if (!pixelAlign || raw.nodes.length === 0) {
    return raw;
  }
  let nodesMutated = false;
  const alignedNodes = raw.nodes.map((n) => {
    if (Number.isInteger(n.position.x) && Number.isInteger(n.position.y)) {
      return n;
    }
    nodesMutated = true;
    return {
      ...n,
      position: {
        x: Math.round(n.position.x),
        y: Math.round(n.position.y),
      },
    };
  });

  let edgesMutated = false;
  const alignedEdges = raw.edges.map((edge) => {
    if (edge.type !== 'fishbone' || !edge.data) {
      return edge;
    }
    const fb = edge.data as FishboneEdgeData;
    const roundCoord = (v: number | undefined): number | undefined => {
      if (typeof v !== 'number' || !Number.isFinite(v) || Number.isInteger(v)) {
        return v;
      }
      edgesMutated = true;
      return Math.round(v);
    };
    const spineJunctionX = roundCoord(fb.spineJunctionX);
    const spineY = roundCoord(fb.spineY);
    const ribAttachX = roundCoord(fb.ribAttachX);
    const ribHeaderAnchorX = roundCoord(fb.ribHeaderAnchorX);
    const ribHeaderAnchorY = roundCoord(fb.ribHeaderAnchorY);
    if (
      spineJunctionX === fb.spineJunctionX &&
      spineY === fb.spineY &&
      ribAttachX === fb.ribAttachX &&
      ribHeaderAnchorX === fb.ribHeaderAnchorX &&
      ribHeaderAnchorY === fb.ribHeaderAnchorY
    ) {
      return edge;
    }
    return {
      ...edge,
      data: {
        ...fb,
        ...(spineJunctionX !== undefined ? { spineJunctionX } : {}),
        ...(spineY !== undefined ? { spineY } : {}),
        ...(ribAttachX !== undefined ? { ribAttachX } : {}),
        ...(ribHeaderAnchorX !== undefined ? { ribHeaderAnchorX } : {}),
        ...(ribHeaderAnchorY !== undefined ? { ribHeaderAnchorY } : {}),
      },
    };
  });

  if (!nodesMutated && !edgesMutated) {
    return raw;
  }

  const rawBoundsMeta = raw.bounds as LayoutBoundsWithMeta;
  const alignedBounds: LayoutBoundsWithMeta = nodesMutated
    ? {
        ...calculatePlacedNodesBounds(alignedNodes),
        ...(rawBoundsMeta.truncated ? { truncated: true } : {}),
      }
    : raw.bounds;

  return {
    ...raw,
    nodes: nodesMutated ? alignedNodes : raw.nodes,
    edges: edgesMutated ? alignedEdges : raw.edges,
    bounds: alignedBounds,
  };
}

function computeLayoutSynchronously(
  root: MindMapNode | undefined,
  layoutId: string,
  direction: LayoutDirection,
  config: LayoutConfig,
  pixelAlign: boolean,
): LayoutResult {
  if (!root) {
    return EMPTY_LAYOUT_RESULT;
  }
  ensureMainThreadLayoutsRegistered();
  const engine = LayoutRegistry.get(layoutId) ?? LayoutRegistry.get('tree');
  if (!engine) {
    return EMPTY_LAYOUT_RESULT;
  }
  const validDirection = engine.directions.includes(direction)
    ? direction
    : engine.defaultDirection;
  const raw = engine.calculate(root, config, validDirection);
  return pixelAlignLayoutResult(raw, pixelAlign);
}

// ============================================================================
// O(min(N, threshold)) 展开节点有界计数（带 WeakMap 缓存）
// ============================================================================

const expandedCountCache = new WeakMap<MindMapNode, { limit: number; count: number; exact: boolean }>();

/**
 * 统计当前展开可见节点数，一旦达到 `limit` 立即提前终止（避免在万级节点树上为判断阈值而全树扫描）
 */
export function countExpandedNodesUpTo(root: MindMapNode | undefined, limit: number): number {
  if (!root) return 0;
  const safeLimit = Math.max(1, limit);
  const cached = expandedCountCache.get(root);
  if (cached) {
    if (cached.exact) return cached.count;
    if (cached.count >= safeLimit) return cached.count;
  }

  let count = 0;
  const stack: Array<{ node: MindMapNode; depth: number }> = [{ node: root, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (depth > MAX_TREE_DEPTH) continue;
    count += 1;
    if (count >= safeLimit) {
      expandedCountCache.set(root, { limit: safeLimit, count, exact: false });
      return count;
    }
    if (!node.collapsed && node.children && node.children.length > 0 && depth < MAX_TREE_DEPTH) {
      for (let i = node.children.length - 1; i >= 0; i--) {
        stack.push({ node: node.children[i], depth: depth + 1 });
      }
    }
  }

  expandedCountCache.set(root, { limit: safeLimit, count, exact: true });
  return count;
}

function serializeStaticConfigSignature(config: LayoutConfig): string {
  const sem = config as SemanticSpacingConfig;
  const depthCfg = (config as DepthGapScalingConfig).depthGapScaling;
  const compactCfg = (config as CompactionLayoutConfig).compactSiblings;
  const appliedTier = (config as MacroLayoutConfig)._spacingTierApplied ?? '';
  const depthPart =
    depthCfg === false
      ? 'off'
      : depthCfg
        ? `${depthCfg.ratio}:${depthCfg.min}`
        : 'def';
  return [
    config.horizontalGap,
    config.verticalGap,
    config.nodeMinWidth,
    config.nodeMaxWidth,
    config.nodeHeight,
    config.rootNodeHeight,
    config.direction,
    config.spacingTier ?? 'default',
    appliedTier,
    config.unnamedNodeLabel ?? '',
    sem.siblingGap ?? '',
    sem.levelGap ?? '',
    depthPart,
    compactCfg === false ? '0' : '1',
  ].join('|');
}

// ============================================================================
// 模块级单例 Worker 多路复用调度器（含单飞合并防 HOL 队头阻塞 + 空闲自动回收）
// ============================================================================

type PendingWorkerCallback = (response: MindMapLayoutWorkerResponse) => void;

const IDLE_WORKER_TERMINATE_MS = 30_000;

let sharedWorkerInstance: LayoutWorkerLike | null = null;
let sharedWorkerFactoryRef: (() => LayoutWorkerLike) | null = null;
let sharedWorkerBroken = false;
let nextRequestId = 0;
let inFlightRequestId: number | null = null;
let mountedLayoutHookCount = 0;
let idleWorkerTimer: ReturnType<typeof setTimeout> | null = null;
const pendingWorkerCallbacks = new Map<number, PendingWorkerCallback>();
const queuedRequestsByOwner = new Map<symbol, MindMapLayoutWorkerRequest>();

function clearIdleWorkerTimer(): void {
  if (idleWorkerTimer !== null) {
    clearTimeout(idleWorkerTimer);
    idleWorkerTimer = null;
  }
}

function scheduleIdleWorkerReleaseIfNeeded(): void {
  clearIdleWorkerTimer();
  if (
    mountedLayoutHookCount > 0 ||
    !sharedWorkerInstance ||
    inFlightRequestId !== null ||
    queuedRequestsByOwner.size > 0
  ) {
    return;
  }
  idleWorkerTimer = setTimeout(() => {
    idleWorkerTimer = null;
    if (
      mountedLayoutHookCount === 0 &&
      inFlightRequestId === null &&
      queuedRequestsByOwner.size === 0
    ) {
      resetSharedLayoutWorker();
    }
  }, IDLE_WORKER_TERMINATE_MS);
  if (typeof (idleWorkerTimer as unknown as { unref?: () => void })?.unref === 'function') {
    (idleWorkerTimer as unknown as { unref: () => void }).unref();
  }
}

function createDefaultBrowserWorker(): LayoutWorkerLike {
  return new Worker(new URL('../workers/mindmapLayout.worker.ts', import.meta.url), {
    type: 'module',
    name: 'mindmap-layout',
  });
}

function failAllPendingRequests(reason: string): void {
  inFlightRequestId = null;
  queuedRequestsByOwner.clear();
  const entries = Array.from(pendingWorkerCallbacks.entries());
  pendingWorkerCallbacks.clear();
  for (let i = 0; i < entries.length; i++) {
    const [reqId, cb] = entries[i];
    cb({ requestId: reqId, error: reason });
  }
}

function pumpNextQueuedWorkerRequest(): void {
  if (
    inFlightRequestId !== null ||
    !sharedWorkerInstance ||
    sharedWorkerBroken ||
    queuedRequestsByOwner.size === 0
  ) {
    scheduleIdleWorkerReleaseIfNeeded();
    return;
  }
  const firstEntry = queuedRequestsByOwner.entries().next().value as
    | [symbol, MindMapLayoutWorkerRequest]
    | undefined;
  if (!firstEntry) {
    return;
  }
  const [ownerKey, nextReq] = firstEntry;
  queuedRequestsByOwner.delete(ownerKey);
  if (!pendingWorkerCallbacks.has(nextReq.requestId)) {
    pumpNextQueuedWorkerRequest();
    return;
  }
  inFlightRequestId = nextReq.requestId;
  try {
    sharedWorkerInstance.postMessage(nextReq);
  } catch {
    inFlightRequestId = null;
    sharedWorkerBroken = true;
    failAllPendingRequests('Layout worker postMessage error');
  }
}

function enqueueOrDispatchWorkerRequest(
  ownerKey: symbol,
  worker: LayoutWorkerLike,
  request: MindMapLayoutWorkerRequest,
): void {
  clearIdleWorkerTimer();
  const superseded = queuedRequestsByOwner.get(ownerKey);
  if (superseded) {
    pendingWorkerCallbacks.delete(superseded.requestId);
    queuedRequestsByOwner.delete(ownerKey);
  }
  if (inFlightRequestId === null) {
    inFlightRequestId = request.requestId;
    worker.postMessage(request);
    return;
  }
  queuedRequestsByOwner.set(ownerKey, request);
}

function getOrCreateSharedWorker(customFactory?: () => LayoutWorkerLike): LayoutWorkerLike | null {
  clearIdleWorkerTimer();
  const effectiveFactory = customFactory ?? createDefaultBrowserWorker;
  if (sharedWorkerInstance && sharedWorkerFactoryRef === effectiveFactory && !sharedWorkerBroken) {
    return sharedWorkerInstance;
  }

  if (sharedWorkerInstance) {
    try {
      sharedWorkerInstance.terminate();
    } catch {
      // ignore termination failure
    }
    sharedWorkerInstance = null;
  }

  inFlightRequestId = null;
  queuedRequestsByOwner.clear();
  sharedWorkerBroken = false;
  sharedWorkerFactoryRef = effectiveFactory;

  try {
    const worker = effectiveFactory();
    worker.onmessage = (event: MessageEvent<MindMapLayoutWorkerResponse>) => {
      const payload = event.data;
      if (!payload || typeof payload.requestId !== 'number') return;
      if (inFlightRequestId === payload.requestId) {
        inFlightRequestId = null;
      }
      const callback = pendingWorkerCallbacks.get(payload.requestId);
      if (callback) {
        pendingWorkerCallbacks.delete(payload.requestId);
        callback(payload);
      }
      pumpNextQueuedWorkerRequest();
    };
    worker.onerror = (event) => {
      if ('preventDefault' in event && typeof event.preventDefault === 'function') {
        event.preventDefault();
      }
      sharedWorkerBroken = true;
      failAllPendingRequests('Layout worker runtime error');
    };
    if ('onmessageerror' in worker) {
      worker.onmessageerror = () => {
        sharedWorkerBroken = true;
        failAllPendingRequests('Layout worker message deserialization error');
      };
    }
    sharedWorkerInstance = worker;
    return worker;
  } catch {
    sharedWorkerBroken = true;
    sharedWorkerInstance = null;
    return null;
  }
}

/**
 * 终止并重置全局单例布局 Worker（供生命周期销毁或单元测试清理使用）
 */
export function resetSharedLayoutWorker(): void {
  clearIdleWorkerTimer();
  if (sharedWorkerInstance) {
    try {
      sharedWorkerInstance.terminate();
    } catch {
      // ignore
    }
    sharedWorkerInstance = null;
  }
  sharedWorkerFactoryRef = null;
  sharedWorkerBroken = false;
  nextRequestId = 0;
  inFlightRequestId = null;
  queuedRequestsByOwner.clear();
  pendingWorkerCallbacks.clear();
}

interface LayoutInputToken {
  root: MindMapNode | undefined;
  layoutId: string;
  direction: LayoutDirection;
  configSig: string;
  heightsRef: Record<string, number> | undefined;
  pixelAlign: boolean;
}

function tokensEqual(a: LayoutInputToken | null, b: LayoutInputToken): boolean {
  if (!a) return false;
  return (
    a.root === b.root &&
    a.layoutId === b.layoutId &&
    a.direction === b.direction &&
    a.configSig === b.configSig &&
    a.heightsRef === b.heightsRef &&
    a.pixelAlign === b.pixelAlign
  );
}

interface AsyncCommitState {
  token: LayoutInputToken | null;
  result: LayoutResult;
  usedWorker: boolean;
}

export function useAsyncCanvasLayout(params: UseAsyncCanvasLayoutParams): UseAsyncCanvasLayoutResult {
  const {
    root,
    layoutId,
    direction,
    config = DEFAULT_LAYOUT_CONFIG,
    asyncThreshold = ASYNC_LAYOUT_NODE_THRESHOLD,
    pixelAlign = true,
    workerFactory,
    enableWorkerInTests = false,
  } = params;

  const isTestMode =
    typeof import.meta !== 'undefined' &&
    Boolean((import.meta as unknown as { env?: { MODE?: string } }).env?.MODE === 'test');

  const workerSupported =
    Boolean(workerFactory) ||
    (typeof Worker === 'function' && (!isTestMode || enableWorkerInTests));

  const expandedCount = countExpandedNodesUpTo(root, asyncThreshold);
  const shouldOffload = Boolean(root) && workerSupported && expandedCount >= asyncThreshold && !sharedWorkerBroken;

  const currentToken: LayoutInputToken = {
    root,
    layoutId,
    direction,
    configSig: serializeStaticConfigSignature(config),
    heightsRef: config.measuredNodeHeights,
    pixelAlign,
  };

  const ownerKeyRef = useRef<symbol | null>(null);
  if (ownerKeyRef.current === null) {
    ownerKeyRef.current = Symbol('mindmap-layout-owner');
  }
  const ownerKey = ownerKeyRef.current;

  const syncMemoRef = useRef<{ token: LayoutInputToken; result: LayoutResult } | null>(null);
  const stableResultRef = useRef<LayoutResult>(EMPTY_LAYOUT_RESULT);
  const activeRequestIdRef = useRef<number>(0);

  const [asyncCommit, setAsyncCommit] = useState<AsyncCommitState>({
    token: null,
    result: EMPTY_LAYOUT_RESULT,
    usedWorker: false,
  });

  useEffect(() => {
    mountedLayoutHookCount += 1;
    clearIdleWorkerTimer();
    return () => {
      mountedLayoutHookCount = Math.max(0, mountedLayoutHookCount - 1);
      queuedRequestsByOwner.delete(ownerKey);
      scheduleIdleWorkerReleaseIfNeeded();
    };
  }, [ownerKey]);

  // 同步快轨：展开节点数 < 1500 或无 Worker 支持时，直接在渲染阶段 0 帧延迟计算
  let syncResult: LayoutResult | null = null;
  if (!shouldOffload) {
    // 若此前有在途异步请求（例如用户刚刚折叠大分支使节点数降回阈值以下），立即递增令牌作废在途请求与排队任务
    if (activeRequestIdRef.current !== 0) {
      pendingWorkerCallbacks.delete(activeRequestIdRef.current);
      queuedRequestsByOwner.delete(ownerKey);
      activeRequestIdRef.current = 0;
    }
    if (syncMemoRef.current && tokensEqual(syncMemoRef.current.token, currentToken)) {
      syncResult = syncMemoRef.current.result;
    } else {
      syncResult = computeLayoutSynchronously(root, layoutId, direction, config, pixelAlign);
      syncMemoRef.current = { token: currentToken, result: syncResult };
    }
    stableResultRef.current = syncResult;
  }

  const asyncResolvedForCurrent =
    shouldOffload && tokensEqual(asyncCommit.token, currentToken);

  useEffect(() => {
    if (!shouldOffload || !root) {
      return;
    }
    if (tokensEqual(asyncCommit.token, currentToken)) {
      return;
    }

    const requestToken = currentToken;
    const worker = getOrCreateSharedWorker(workerFactory);
    if (!worker) {
      const fallbackResult = computeLayoutSynchronously(root, layoutId, direction, config, pixelAlign);
      stableResultRef.current = fallbackResult;
      setAsyncCommit({
        token: requestToken,
        result: fallbackResult,
        usedWorker: false,
      });
      return;
    }

    const requestId = ++nextRequestId;
    activeRequestIdRef.current = requestId;
    let cancelled = false;

    pendingWorkerCallbacks.set(requestId, (response) => {
      if (cancelled || activeRequestIdRef.current !== requestId) {
        return;
      }
      activeRequestIdRef.current = 0;
      if ('error' in response) {
        const fallbackResult = computeLayoutSynchronously(root, layoutId, direction, config, pixelAlign);
        stableResultRef.current = fallbackResult;
        setAsyncCommit({
          token: requestToken,
          result: fallbackResult,
          usedWorker: false,
        });
        return;
      }
      const aligned = pixelAlignLayoutResult(response.result, pixelAlign);
      stableResultRef.current = aligned;
      setAsyncCommit({
        token: requestToken,
        result: aligned,
        usedWorker: true,
      });
    });

    try {
      enqueueOrDispatchWorkerRequest(ownerKey, worker, {
        requestId,
        root,
        layoutId,
        direction,
        config,
      });
    } catch {
      pendingWorkerCallbacks.delete(requestId);
      queuedRequestsByOwner.delete(ownerKey);
      if (inFlightRequestId === requestId) {
        inFlightRequestId = null;
      }
      activeRequestIdRef.current = 0;
      sharedWorkerBroken = true;
      const fallbackResult = computeLayoutSynchronously(root, layoutId, direction, config, pixelAlign);
      stableResultRef.current = fallbackResult;
      setAsyncCommit({
        token: requestToken,
        result: fallbackResult,
        usedWorker: false,
      });
    }

    return () => {
      cancelled = true;
      pendingWorkerCallbacks.delete(requestId);
      if (queuedRequestsByOwner.get(ownerKey)?.requestId === requestId) {
        queuedRequestsByOwner.delete(ownerKey);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 由细粒度值签名 configSig + heightsRef 精确驱动
  }, [
    shouldOffload,
    root,
    layoutId,
    direction,
    currentToken.configSig,
    currentToken.heightsRef,
    pixelAlign,
    workerFactory,
  ]);

  if (!shouldOffload && syncResult) {
    return {
      nodes: syncResult.nodes,
      edges: syncResult.edges,
      bounds: syncResult.bounds,
      isLayoutComputing: false,
      usedWorker: false,
    };
  }

  if (asyncResolvedForCurrent) {
    return {
      nodes: asyncCommit.result.nodes,
      edges: asyncCommit.result.edges,
      bounds: asyncCommit.result.bounds,
      isLayoutComputing: false,
      usedWorker: asyncCommit.usedWorker,
    };
  }

  // Worker 正在后台计算中：保留上一帧稳定布局快照，置位 isLayoutComputing: true
  const retained = stableResultRef.current;
  return {
    nodes: retained.nodes,
    edges: retained.edges,
    bounds: retained.bounds,
    isLayoutComputing: true,
    usedWorker: false,
  };
}
