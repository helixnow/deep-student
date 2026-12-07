import { useEffect, useMemo, useRef, useState } from 'react';
import type { Edge, Node } from '@xyflow/react';
import {
  queryCrossViewportEdgeVisibility,
  queryVisibleSubtreeNodeIds,
  type SubtreeSpatialIndex,
} from '../utils/layout/subtreeCulling';

export const LARGE_GRAPH_PROGRESSIVE_THRESHOLD = 120;
export const LARGE_GRAPH_INITIAL_BATCH = 40;
export const LARGE_GRAPH_BATCH_STEP = 35;
export const LARGE_GRAPH_BATCH_DELAY_MS = 16;
export const LARGE_GRAPH_MAX_BATCHES = 5;

export interface LayoutNodesBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface UseProgressiveLargeGraphOptions {
  enabled?: boolean;
  resetKey: string;
  /** 首帧优先保证完整的视口区域（flow 坐标系包围盒，命中节点直接并入首帧批次） */
  priorityBounds?: LayoutNodesBounds | null;
  /** 必须首帧立即可见的锚定节点 ID（如编辑节点、焦点节点、引用定位目标） */
  pinnedNodeIds?: readonly (string | null | undefined)[];
  /** 可选 BVH 子树空间索引（提供时首帧视口筛选从 O(N) 线性扫描升级为 O(log_k N + K) 层次剪枝） */
  spatialIndex?: SubtreeSpatialIndex | null;
}

export interface ProgressiveLargeGraphResult {
  nodes: Node[];
  edges: Edge[];
  isComplete: boolean;
}

/** 根据布局节点预估全图包围盒，供大图首批挂载时即完成 fitBounds，避免末批切视口瞬时挂 200+ 节点 */
export function computeLayoutNodesBounds(nodes: readonly Node[]): LayoutNodesBounds | null {
  if (nodes.length === 0) return null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < nodes.length; i += 1) {
    const n = nodes[i]!;
    const x = n.position?.x;
    const y = n.position?.y;
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      continue;
    }
    const w = n.measured?.width ?? n.width ?? 140;
    const h = n.measured?.height ?? n.height ?? 36;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x + w > maxX) maxX = x + w;
    if (y + h > maxY) maxY = y + h;
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  return {
    x: minX,
    y: minY,
    width: Math.max(1, maxX - minX),
    height: Math.max(1, maxY - minY),
  };
}

/** 计算大图首帧优先挂载的视口包围盒（flow 坐标系，含 overscan 缓冲） */
export function computePriorityViewportBounds(params: {
  isLargeGraph: boolean;
  containerEl: HTMLElement | null;
  initialViewport: { x: number; y: number; zoom: number } | null;
  rootNode: Node | undefined;
  minReadableZoom: number;
  overscanPx?: number;
}): LayoutNodesBounds | null {
  const {
    isLargeGraph,
    containerEl,
    initialViewport,
    rootNode,
    minReadableZoom,
    overscanPx = 240,
  } = params;
  if (!isLargeGraph) return null;
  const cw = containerEl && containerEl.clientWidth > 1 ? containerEl.clientWidth : 1280;
  const ch = containerEl && containerEl.clientHeight > 1 ? containerEl.clientHeight : 800;
  if (initialViewport) {
    const z = initialViewport.zoom || 1;
    return {
      x: (-initialViewport.x - overscanPx) / z,
      y: (-initialViewport.y - overscanPx) / z,
      width: (cw + overscanPx * 2) / z,
      height: (ch + overscanPx * 2) / z,
    };
  }
  if (!rootNode) return null;
  const rw = rootNode.measured?.width ?? rootNode.width ?? 140;
  const rh = rootNode.measured?.height ?? rootNode.height ?? 44;
  const spanW = (cw + overscanPx * 2) / minReadableZoom;
  const spanH = (ch + overscanPx * 2) / minReadableZoom;
  return {
    x: rootNode.position.x + rw / 2 - spanW / 2,
    y: rootNode.position.y + rh / 2 - spanH / 2,
    width: spanW,
    height: spanH,
  };
}

/** 自适应计算每批推进步长：保证 1,000~5,000+ 节点也在 <= LARGE_GRAPH_MAX_BATCHES 批（约 80ms）内完成 */
export function resolveProgressiveBatchStep(
  totalNodes: number,
  initialCount = LARGE_GRAPH_INITIAL_BATCH,
): number {
  const remaining = Math.max(0, totalNodes - initialCount);
  if (remaining === 0) return LARGE_GRAPH_BATCH_STEP;
  return Math.max(
    LARGE_GRAPH_BATCH_STEP,
    Math.ceil(remaining / LARGE_GRAPH_MAX_BATCHES),
  );
}

function isNodeIntersectingBounds(node: Node, bounds: LayoutNodesBounds): boolean {
  const x = node.position?.x;
  const y = node.position?.y;
  if (typeof x !== 'number' || typeof y !== 'number') return false;
  const w = node.measured?.width ?? node.width ?? 140;
  const h = node.measured?.height ?? node.height ?? 36;
  return !(
    x + w < bounds.x ||
    x > bounds.x + bounds.width ||
    y + h < bounds.y ||
    y > bounds.y + bounds.height
  );
}

interface PreparedProgressiveSchedule {
  orderedNodes: Node[];
  orderedEdges: Edge[];
  /** orderedNodes 前 (k+1) 个节点就绪时对应的 orderedEdges 前缀长度 */
  edgePrefixCounts: Int32Array;
  initialBatchCount: number;
}

/**
 * 单次 O(N + E) 预编排：
 * 1. 按 [锚定节点 + 视口内节点 + BFS 浅层主干(level <= 2) -> 中层(level <= 4) -> 深层后代] 分桶排序，
 *    避免前序 DFS 把一级主干分支压在数组末尾导致首屏半边空白；
 * 2. 对边按两端节点的最大就绪序号做计数桶排序，使每轮推进仅需 O(1) 前缀查表 + 原生 slice，
 *    彻底消除每帧重建 Set 与全量 edges.filter 的 O(N^2 / STEP) 二次方开销。
 */
function buildProgressiveSchedule(
  nodes: Node[],
  edges: Edge[],
  priorityBounds: LayoutNodesBounds | null | undefined,
  pinnedSet: ReadonlySet<string>,
  spatialIndex?: SubtreeSpatialIndex | null,
): PreparedProgressiveSchedule {
  const count = nodes.length;
  const nodeById = new Map<string, Node>();
  for (let i = 0; i < count; i += 1) {
    nodeById.set(nodes[i]!.id, nodes[i]!);
  }

  // 优先走 BVH O(log_k N + K) 视锥剪枝获取视口可见节点；无空间索引时回退单趟 AABB 检测
  const bvhVisibleIds: Set<string> | null =
    priorityBounds && spatialIndex
      ? queryVisibleSubtreeNodeIds(spatialIndex, priorityBounds, { pinnedIds: pinnedSet })
      : null;

  // 跨视口弯曲关联线 & 鱼骨斜肋保护：若控制点弧线或斜肋横穿视口，两端节点同步并入首帧批次
  const crossViewportEdgeEndpoints: ReadonlySet<string> | null = priorityBounds
    ? queryCrossViewportEdgeVisibility(edges, nodeById, priorityBounds).endpointIds
    : null;

  const tier0Ids = new Set<string>();
  let hasExplicitTier = false;
  const levels = new Int16Array(count);

  for (let i = 0; i < count; i += 1) {
    const node = nodes[i]!;
    const rawLevel = (node.data as { level?: unknown } | undefined)?.level;
    const level =
      node.type === 'rootNode' || node.type === 'root'
        ? 0
        : typeof rawLevel === 'number'
          ? rawLevel
          : -1;
    levels[i] = level;
    if (level >= 0) hasExplicitTier = true;

    const isPinned = pinnedSet.has(node.id);
    const inPriorityBounds = priorityBounds
      ? bvhVisibleIds
        ? bvhVisibleIds.has(node.id)
        : isNodeIntersectingBounds(node, priorityBounds)
      : false;
    const inCrossEdge = crossViewportEdgeEndpoints ? crossViewportEdgeEndpoints.has(node.id) : false;

    if (isPinned || inPriorityBounds || inCrossEdge || (level >= 0 && level <= 2)) {
      tier0Ids.add(node.id);
    }
  }

  // 防断头线：若视口内子节点已进入 tier0，将其直接父节点一并提升进 tier0，确保首帧入边完整闭合
  if (tier0Ids.size > 0 && tier0Ids.size < count) {
    for (let i = 0; i < edges.length; i += 1) {
      const edge = edges[i]!;
      if (tier0Ids.has(edge.target) && !tier0Ids.has(edge.source) && nodeById.has(edge.source)) {
        tier0Ids.add(edge.source);
      }
    }
  }

  const tier0: Node[] = [];
  const tier1: Node[] = [];
  const tier2: Node[] = [];
  for (let i = 0; i < count; i += 1) {
    const node = nodes[i]!;
    const level = levels[i]!;
    if (tier0Ids.has(node.id)) {
      tier0.push(node);
    } else if (level >= 0 && level <= 4) {
      tier1.push(node);
    } else {
      tier2.push(node);
    }
  }

  const orderedNodes =
    hasExplicitTier || priorityBounds || pinnedSet.size > 0
      ? [...tier0, ...tier1, ...tier2]
      : nodes;

  const initialBatchCount = Math.min(
    count,
    Math.max(LARGE_GRAPH_INITIAL_BATCH, tier0.length),
  );

  const rankById = new Map<string, number>();
  for (let i = 0; i < count; i += 1) {
    rankById.set(orderedNodes[i]!.id, i);
  }

  const buckets: Edge[][] = Array.from({ length: count }, () => []);
  for (let i = 0; i < edges.length; i += 1) {
    const edge = edges[i]!;
    const sRank = rankById.get(edge.source);
    const tRank = rankById.get(edge.target);
    if (sRank === undefined || tRank === undefined) continue;
    const readyRank = sRank > tRank ? sRank : tRank;
    buckets[readyRank]!.push(edge);
  }

  const orderedEdges: Edge[] = [];
  const edgePrefixCounts = new Int32Array(count);
  for (let r = 0; r < count; r += 1) {
    const bucket = buckets[r]!;
    for (let j = 0; j < bucket.length; j += 1) {
      orderedEdges.push(bucket[j]!);
    }
    edgePrefixCounts[r] = orderedEdges.length;
  }

  return {
    orderedNodes,
    orderedEdges,
    edgePrefixCounts,
    initialBatchCount,
  };
}

/**
 * 大图渐进分批挂载（>120 节点）：
 * 首帧优先呈现锚定节点、视口内节点与浅层主干，随后通过自适应步长在 <= 5 批内快速补齐剩余节点；
 * 配合静态 handles 预注入可确保视口外节点零真实 DOM 挂载。
 */
export function useProgressiveLargeGraph(
  nodes: Node[],
  edges: Edge[],
  options: UseProgressiveLargeGraphOptions,
): ProgressiveLargeGraphResult {
  const { enabled = true, resetKey, priorityBounds = null, pinnedNodeIds, spatialIndex = null } = options;
  const shouldStage = enabled && nodes.length > LARGE_GRAPH_PROGRESSIVE_THRESHOLD;

  const pinnedKey = useMemo(() => {
    if (!pinnedNodeIds || pinnedNodeIds.length === 0) return '';
    return pinnedNodeIds.filter(Boolean).join('\u0000');
  }, [pinnedNodeIds]);

  const pinnedSet = useMemo(() => {
    if (!pinnedKey) return new Set<string>();
    return new Set(pinnedKey.split('\u0000'));
  }, [pinnedKey]);

  // 仅锁定首轮进入 staging 时的视口包围盒，避免渐进期间视口微调反复重排批次
  const lockedPriorityBoundsRef = useRef<LayoutNodesBounds | null>(priorityBounds);
  const prevResetKeyRef = useRef(resetKey);
  const prevWasLargeRef = useRef(shouldStage);

  if (prevResetKeyRef.current !== resetKey || (!prevWasLargeRef.current && shouldStage)) {
    lockedPriorityBoundsRef.current = priorityBounds;
  }

  const [visibleLimit, setVisibleLimit] = useState<number>(() =>
    shouldStage ? LARGE_GRAPH_INITIAL_BATCH : Number.POSITIVE_INFINITY,
  );

  useEffect(() => {
    const keyChanged = prevResetKeyRef.current !== resetKey;
    const enteredLarge = !prevWasLargeRef.current && shouldStage;
    prevResetKeyRef.current = resetKey;
    prevWasLargeRef.current = shouldStage;

    if (!shouldStage) {
      setVisibleLimit(Number.POSITIVE_INFINITY);
      return;
    }
    if (keyChanged || enteredLarge) {
      setVisibleLimit(LARGE_GRAPH_INITIAL_BATCH);
    }
  }, [resetKey, shouldStage]);

  const isComplete = !shouldStage || visibleLimit >= nodes.length;

  const schedule = useMemo<PreparedProgressiveSchedule | null>(() => {
    if (isComplete) return null;
    return buildProgressiveSchedule(
      nodes,
      edges,
      lockedPriorityBoundsRef.current,
      pinnedSet,
      spatialIndex,
    );
  }, [isComplete, nodes, edges, pinnedSet, spatialIndex]);

  const effectiveLimit = schedule
    ? Math.min(nodes.length, Math.max(visibleLimit, schedule.initialBatchCount))
    : nodes.length;

  useEffect(() => {
    if (!shouldStage || effectiveLimit >= nodes.length) return;
    const initialCount = schedule?.initialBatchCount ?? LARGE_GRAPH_INITIAL_BATCH;
    const step = resolveProgressiveBatchStep(nodes.length, initialCount);
    let rafId: number | null = null;
    const timer = setTimeout(() => {
      const advance = () => {
        setVisibleLimit((prev) => {
          const base = Math.max(prev, initialCount);
          const next = base + step;
          return next >= nodes.length ? Number.POSITIVE_INFINITY : next;
        });
      };
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(advance);
      } else {
        advance();
      }
    }, LARGE_GRAPH_BATCH_DELAY_MS);
    return () => {
      clearTimeout(timer);
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
    };
  }, [shouldStage, effectiveLimit, nodes.length, schedule]);

  return useMemo(() => {
    if (isComplete || !schedule || effectiveLimit >= nodes.length) {
      return { nodes, edges, isComplete: true };
    }
    const stagedNodes = schedule.orderedNodes.slice(0, effectiveLimit);
    const edgeCount = effectiveLimit > 0 ? (schedule.edgePrefixCounts[effectiveLimit - 1] ?? 0) : 0;
    const stagedEdges = schedule.orderedEdges.slice(0, edgeCount);
    return { nodes: stagedNodes, edges: stagedEdges, isComplete: false };
  }, [isComplete, nodes, edges, schedule, effectiveLimit]);
}
