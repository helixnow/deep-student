/**
 * 三态子树层次包围盒（BVH）视锥剪枝与框选加速引擎
 *
 * 核心设计：
 * 1. 自底向上单趟迭代后序遍历展开树（跳过 collapsed 后代与超过 MAX_TREE_DEPTH 的深层节点），
 *    为每个可见节点聚合自身包围盒 `selfBox` 与整棵子树包络盒 `subtreeBox`，
 *    并以 `WeakMap<nodesRef, WeakMap<root, SubtreeSpatialIndex>>` 双重弱引用缓存，
 *    使 120fps 画布平移与框选拖拽期间索引构建开销恒为 O(1)（0ms）。
 * 2. 视口剪枝 `queryVisibleSubtreeNodeIds` 执行三态几何分类：
 *    - 完全不相交（Disjoint）：O(1) 一次性剪掉整棵子树（即便其下挂载数千节点也只做 1 次矩形比较）；
 *    - 完全包含（Contained）：整棵子树直接批量直收，跳过内部逐节点 AABB 相交检测；
 *    - 部分相交（Intersecting）：检测当前节点 `selfBox` 并下探子节点；
 *    - `pinnedIds`（编辑中/选中焦点节点）无条件保活并入可见集。
 * 3. 框选查询 `queryMarqueeIntersectingNodeIds` 共享同一套三态子树层次索引，
 *    将 5,000 节点每帧 O(N) 线性扫描压缩为 O(log_k N + K)。
 */

import type { MindMapNode } from '../../types';
import { MAX_TREE_DEPTH } from './countDescendants';

export interface AABB {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

/** 支持 min/max 边界形式或 x/y/width/height 矩形形式（兼容反向拖拽产生的负宽高） */
export type RectInput =
  | {
      readonly minX: number;
      readonly minY: number;
      readonly maxX: number;
      readonly maxY: number;
    }
  | {
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
    };

export interface CullableLayoutNode {
  readonly id: string;
  readonly position: { readonly x: number; readonly y: number };
  readonly width?: number;
  readonly height?: number;
  readonly measured?: { readonly width?: number; readonly height?: number };
}

export interface SubtreeSpatialNode {
  readonly id: string;
  readonly selfBox: AABB;
  readonly subtreeBox: AABB;
  readonly subtreeSize: number;
  readonly children: readonly SubtreeSpatialNode[];
}

export interface SubtreeSpatialIndex {
  readonly root: SubtreeSpatialNode | null;
  readonly nodeById: ReadonlyMap<string, SubtreeSpatialNode>;
  /** 布局结果中存在但未挂在当前展开树下的独立节点（防御性兜底，确保零漏节点） */
  readonly orphans: readonly SubtreeSpatialNode[];
  readonly totalNodes: number;
}

export interface SubtreeCullStats {
  boxTests: number;
  prunedSubtrees: number;
  prunedNodes: number;
  containedSubtrees: number;
  containedNodes: number;
}

export interface SubtreeCullOptions {
  /** 视口四周外扩的世界坐标缓冲像素（默认 0） */
  overscanPx?: number;
  /** 无条件强制保留的节点 ID 集合（如正在编辑、聚焦或选中的节点） */
  pinnedIds?: ReadonlySet<string>;
  /** 可选诊断统计器（生产环境不传则零额外开销） */
  stats?: SubtreeCullStats;
}

export interface MarqueeQueryOptions {
  /** 'intersect'（默认，相交即选中）或 'contain'（节点完全落入框内才选中） */
  mode?: 'intersect' | 'contain';
  /** 可选诊断统计器 */
  stats?: SubtreeCullStats;
}

export interface CullableEdgeLike {
  readonly id: string;
  readonly source: string;
  readonly target: string;
  readonly type?: string;
  readonly sourceHandle?: string | null;
  readonly targetHandle?: string | null;
  readonly data?: Record<string, unknown>;
}

export interface ExtendedEdgeBounds {
  /** 仅按两端节点包围盒合并得到的标准矩形（与 ReactFlow isEdgeVisible 一致） */
  readonly standardBox: AABB;
  /** 计入三次贝塞尔控制点外包络与鱼骨斜肋挂载点后的真实几何包围盒 */
  readonly extendedBox: AABB;
  /** 真实曲线/斜骨包络是否超出两端节点合并矩形之外 */
  readonly bulgesBeyondEndpoints: boolean;
}

const DEFAULT_FALLBACK_WIDTH = 100;
const DEFAULT_FALLBACK_HEIGHT = 36;

const spatialIndexCache = new WeakMap<
  readonly CullableLayoutNode[],
  WeakMap<MindMapNode, SubtreeSpatialIndex>
>();

/** 归一化任意矩形输入并叠加外扩像素 */
export function normalizeRectToAABB(rect: RectInput, overscanPx = 0): AABB {
  const pad = Number.isFinite(overscanPx) ? overscanPx : 0;
  if ('minX' in rect) {
    const loX = Math.min(rect.minX, rect.maxX);
    const hiX = Math.max(rect.minX, rect.maxX);
    const loY = Math.min(rect.minY, rect.maxY);
    const hiY = Math.max(rect.minY, rect.maxY);
    return {
      minX: loX - pad,
      minY: loY - pad,
      maxX: hiX + pad,
      maxY: hiY + pad,
    };
  }
  const x2 = rect.x + rect.width;
  const y2 = rect.y + rect.height;
  const loX = Math.min(rect.x, x2);
  const hiX = Math.max(rect.x, x2);
  const loY = Math.min(rect.y, y2);
  const hiY = Math.max(rect.y, y2);
  return {
    minX: loX - pad,
    minY: loY - pad,
    maxX: hiX + pad,
    maxY: hiY + pad,
  };
}

/**
 * 将屏幕视口变换 `{ x, y, zoom }` 与容器像素宽高转换为世界坐标系 AABB
 */
export function viewportTransformToWorldAABB(
  viewport: { readonly x: number; readonly y: number; readonly zoom: number },
  containerWidth: number,
  containerHeight: number,
  overscanScreenPx = 0,
): AABB {
  const safeZoom = Number.isFinite(viewport.zoom) && viewport.zoom > 1e-6 ? viewport.zoom : 1;
  const sx = Number.isFinite(viewport.x) ? viewport.x : 0;
  const sy = Number.isFinite(viewport.y) ? viewport.y : 0;
  const padWorld = (Number.isFinite(overscanScreenPx) ? overscanScreenPx : 0) / safeZoom;

  const minX = -sx / safeZoom - padWorld;
  const minY = -sy / safeZoom - padWorld;
  const maxX = (Math.max(0, containerWidth) - sx) / safeZoom + padWorld;
  const maxY = (Math.max(0, containerHeight) - sy) / safeZoom + padWorld;

  return { minX, minY, maxX, maxY };
}

function toSelfAABB(layoutNode: CullableLayoutNode): AABB {
  const x = layoutNode.position.x;
  const y = layoutNode.position.y;
  const w =
    layoutNode.measured?.width ??
    layoutNode.width ??
    DEFAULT_FALLBACK_WIDTH;
  const h =
    layoutNode.measured?.height ??
    layoutNode.height ??
    DEFAULT_FALLBACK_HEIGHT;
  const safeW = w > 0 ? w : DEFAULT_FALLBACK_WIDTH;
  const safeH = h > 0 ? h : DEFAULT_FALLBACK_HEIGHT;
  return {
    minX: x,
    minY: y,
    maxX: x + safeW,
    maxY: y + safeH,
  };
}

/**
 * 自底向上单趟迭代后序构建子树空间包围盒索引（带双重 WeakMap 缓存）
 */
export function buildSubtreeSpatialIndex(
  root: MindMapNode | undefined | null,
  nodes: readonly CullableLayoutNode[],
): SubtreeSpatialIndex {
  if (!root || nodes.length === 0) {
    return {
      root: null,
      nodeById: new Map(),
      orphans: [],
      totalNodes: 0,
    };
  }

  let byRoot = spatialIndexCache.get(nodes);
  if (byRoot) {
    const cached = byRoot.get(root);
    if (cached) return cached;
  }

  const layoutById = new Map<string, CullableLayoutNode>();
  for (let i = 0; i < nodes.length; i++) {
    const ln = nodes[i];
    layoutById.set(ln.id, ln);
  }

  const nodeById = new Map<string, SubtreeSpatialNode>();
  let rootSpatial: SubtreeSpatialNode | null = null;

  if (layoutById.has(root.id)) {
    // 迭代先序收集展开节点，逆序扫描即严格自底向上后序聚合（防 500 层深链栈溢出，同时防御异常环路）
    const preOrder: Array<{ model: MindMapNode; layout: CullableLayoutNode; depth: number }> = [];
    const visitedIds = new Set<string>();
    const stack: Array<{ model: MindMapNode; depth: number }> = [{ model: root, depth: 0 }];

    while (stack.length > 0) {
      const { model, depth } = stack.pop()!;
      if (depth > MAX_TREE_DEPTH || visitedIds.has(model.id)) {
        continue;
      }
      const layout = layoutById.get(model.id);
      if (!layout) {
        continue;
      }
      visitedIds.add(model.id);
      preOrder.push({ model, layout, depth });

      if (!model.collapsed && model.children && model.children.length > 0 && depth < MAX_TREE_DEPTH) {
        // 逆序入栈，保证出栈顺序与文档 children 顺序一致
        for (let i = model.children.length - 1; i >= 0; i--) {
          stack.push({ model: model.children[i], depth: depth + 1 });
        }
      }
    }

    for (let i = preOrder.length - 1; i >= 0; i--) {
      const { model, layout, depth } = preOrder[i];
      const selfBox = toSelfAABB(layout);
      let minX = selfBox.minX;
      let minY = selfBox.minY;
      let maxX = selfBox.maxX;
      let maxY = selfBox.maxY;
      let subtreeSize = 1;
      const spatialChildren: SubtreeSpatialNode[] = [];

      if (!model.collapsed && model.children && model.children.length > 0 && depth < MAX_TREE_DEPTH) {
        for (let c = 0; c < model.children.length; c++) {
          const childSpatial = nodeById.get(model.children[c].id);
          if (!childSpatial) continue;
          spatialChildren.push(childSpatial);
          subtreeSize += childSpatial.subtreeSize;
          const cb = childSpatial.subtreeBox;
          if (cb.minX < minX) minX = cb.minX;
          if (cb.minY < minY) minY = cb.minY;
          if (cb.maxX > maxX) maxX = cb.maxX;
          if (cb.maxY > maxY) maxY = cb.maxY;
        }
      }

      const spatialNode: SubtreeSpatialNode = {
        id: model.id,
        selfBox,
        subtreeBox:
          spatialChildren.length === 0
            ? selfBox
            : { minX, minY, maxX, maxY },
        subtreeSize,
        children: spatialChildren,
      };
      nodeById.set(model.id, spatialNode);
    }

    rootSpatial = nodeById.get(root.id) ?? null;
  }

  // 防御性收集未挂在展开树下的独立布局节点（例如临时预览节点或焦点子树外挂节点）
  const orphans: SubtreeSpatialNode[] = [];
  if (nodeById.size < layoutById.size) {
    for (let i = 0; i < nodes.length; i++) {
      const ln = nodes[i];
      if (nodeById.has(ln.id)) continue;
      const selfBox = toSelfAABB(ln);
      const orphan: SubtreeSpatialNode = {
        id: ln.id,
        selfBox,
        subtreeBox: selfBox,
        subtreeSize: 1,
        children: [],
      };
      nodeById.set(ln.id, orphan);
      orphans.push(orphan);
    }
  }

  const built: SubtreeSpatialIndex = {
    root: rootSpatial,
    nodeById,
    orphans,
    totalNodes: nodeById.size,
  };

  if (!byRoot) {
    byRoot = new WeakMap();
    spatialIndexCache.set(nodes, byRoot);
  }
  byRoot.set(root, built);
  return built;
}

function collectWholeSubtreeSet(node: SubtreeSpatialNode, out: Set<string>): void {
  const stack: SubtreeSpatialNode[] = [node];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    out.add(cur.id);
    const children = cur.children;
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i]);
    }
  }
}

function collectWholeSubtreeList(node: SubtreeSpatialNode, out: string[]): void {
  const stack: SubtreeSpatialNode[] = [node];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    out.push(cur.id);
    const children = cur.children;
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i]);
    }
  }
}

/**
 * 三态子树视锥剪枝查询（O(log_k N + m)）
 */
export function queryVisibleSubtreeNodeIds(
  index: SubtreeSpatialIndex,
  viewportRect: RectInput,
  options?: SubtreeCullOptions,
): Set<string> {
  const visible = new Set<string>();
  const frustum = normalizeRectToAABB(viewportRect, options?.overscanPx ?? 0);
  const fMinX = frustum.minX;
  const fMinY = frustum.minY;
  const fMaxX = frustum.maxX;
  const fMaxY = frustum.maxY;
  const stats = options?.stats;

  if (index.root) {
    const stack: SubtreeSpatialNode[] = [index.root];
    while (stack.length > 0) {
      const current = stack.pop()!;
      const sb = current.subtreeBox;
      if (stats) stats.boxTests += 1;

      // 状态 1：整棵子树与视口完全不相交 → O(1) 一次性剪枝
      if (sb.maxX < fMinX || sb.minX > fMaxX || sb.maxY < fMinY || sb.minY > fMaxY) {
        if (stats) {
          stats.prunedSubtrees += 1;
          stats.prunedNodes += current.subtreeSize;
        }
        continue;
      }

      // 状态 2：整棵子树完全落在视口内 → 批量直收全部后代，免除内部 AABB 比较
      if (sb.minX >= fMinX && sb.maxX <= fMaxX && sb.minY >= fMinY && sb.maxY <= fMaxY) {
        if (stats) {
          stats.containedSubtrees += 1;
          stats.containedNodes += current.subtreeSize;
        }
        collectWholeSubtreeSet(current, visible);
        continue;
      }

      // 状态 3：部分相交 → 检查自身节点盒并继续下探子节点
      const b = current.selfBox;
      if (stats) stats.boxTests += 1;
      if (b.maxX >= fMinX && b.minX <= fMaxX && b.maxY >= fMinY && b.minY <= fMaxY) {
        visible.add(current.id);
      }

      const children = current.children;
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push(children[i]);
      }
    }
  }

  for (let i = 0; i < index.orphans.length; i++) {
    const orphan = index.orphans[i];
    const b = orphan.selfBox;
    if (stats) stats.boxTests += 1;
    if (b.maxX >= fMinX && b.minX <= fMaxX && b.maxY >= fMinY && b.minY <= fMaxY) {
      visible.add(orphan.id);
    }
  }

  // 状态 4：强制保活集合（编辑态、焦点或选中节点）无条件加入返回集
  if (options?.pinnedIds) {
    for (const pinnedId of options.pinnedIds) {
      visible.add(pinnedId);
    }
  }

  return visible;
}

/**
 * 基于子树层次包围盒的快速框选查询（将每帧 O(N) 全节点遍历降为 O(log_k N + K)）
 */
export function queryMarqueeIntersectingNodeIds(
  index: SubtreeSpatialIndex,
  selectionRect: RectInput,
  options?: MarqueeQueryOptions,
): string[] {
  const matched: string[] = [];
  const sel = normalizeRectToAABB(selectionRect, 0);
  const sMinX = sel.minX;
  const sMinY = sel.minY;
  const sMaxX = sel.maxX;
  const sMaxY = sel.maxY;
  const requireContain = options?.mode === 'contain';
  const stats = options?.stats;

  if (index.root) {
    const stack: SubtreeSpatialNode[] = [index.root];
    while (stack.length > 0) {
      const current = stack.pop()!;
      const sb = current.subtreeBox;
      if (stats) stats.boxTests += 1;

      // 整棵子树在选框外 → O(1) 剪枝
      if (sb.maxX < sMinX || sb.minX > sMaxX || sb.maxY < sMinY || sb.minY > sMaxY) {
        if (stats) {
          stats.prunedSubtrees += 1;
          stats.prunedNodes += current.subtreeSize;
        }
        continue;
      }

      // 整棵子树完全被选框包裹 → 无论 intersect 还是 contain 模式，全子树节点均必然命中
      if (sb.minX >= sMinX && sb.maxX <= sMaxX && sb.minY >= sMinY && sb.maxY <= sMaxY) {
        if (stats) {
          stats.containedSubtrees += 1;
          stats.containedNodes += current.subtreeSize;
        }
        collectWholeSubtreeList(current, matched);
        continue;
      }

      // 部分相交 → 按模式判定自身节点盒后下探子节点
      const b = current.selfBox;
      if (stats) stats.boxTests += 1;
      const selfHit = requireContain
        ? b.minX >= sMinX && b.maxX <= sMaxX && b.minY >= sMinY && b.maxY <= sMaxY
        : b.maxX >= sMinX && b.minX <= sMaxX && b.maxY >= sMinY && b.minY <= sMaxY;
      if (selfHit) {
        matched.push(current.id);
      }

      const children = current.children;
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push(children[i]);
      }
    }
  }

  for (let i = 0; i < index.orphans.length; i++) {
    const orphan = index.orphans[i];
    const b = orphan.selfBox;
    if (stats) stats.boxTests += 1;
    const hit = requireContain
      ? b.minX >= sMinX && b.maxX <= sMaxX && b.minY >= sMinY && b.maxY <= sMaxY
      : b.maxX >= sMinX && b.minX <= sMaxX && b.maxY >= sMinY && b.minY <= sMaxY;
    if (hit) {
      matched.push(orphan.id);
    }
  }

  return matched;
}

// ============================================================================
// 跨视口弯曲关联线 & 鱼骨斜肋外扩包络几何计算（防断头线误裁）
// ============================================================================

const ASSOC_MIN_TANGENT_ARM = 24;
const ASSOC_DEFAULT_CURVATURE = 0.25;

function computeNodeBoxFromCullable(node: CullableLayoutNode): AABB {
  const x = Number.isFinite(node.position.x) ? node.position.x : 0;
  const y = Number.isFinite(node.position.y) ? node.position.y : 0;
  const rawW = node.measured?.width ?? node.width;
  const rawH = node.measured?.height ?? node.height;
  const w = typeof rawW === 'number' && Number.isFinite(rawW) && rawW > 0 ? rawW : DEFAULT_FALLBACK_WIDTH;
  const h = typeof rawH === 'number' && Number.isFinite(rawH) && rawH > 0 ? rawH : DEFAULT_FALLBACK_HEIGHT;
  return { minX: x, minY: y, maxX: x + w, maxY: y + h };
}

function resolveHandleAnchor(
  box: AABB,
  pos: string | null | undefined,
  fallbackSide: 'left' | 'right',
): [number, number, string] {
  const effective = pos || fallbackSide;
  const midX = (box.minX + box.maxX) / 2;
  const midY = (box.minY + box.maxY) / 2;
  switch (effective) {
    case 'left':
      return [box.minX, midY, 'left'];
    case 'right':
      return [box.maxX, midY, 'right'];
    case 'top':
      return [midX, box.minY, 'top'];
    case 'bottom':
      return [midX, box.maxY, 'bottom'];
    default:
      return fallbackSide === 'left' ? [box.minX, midY, 'left'] : [box.maxX, midY, 'right'];
  }
}

function computeAssocAutoControlArm(distance: number, curvature = ASSOC_DEFAULT_CURVATURE): number {
  const raw = distance >= 0 ? 0.5 * distance : curvature * 25 * Math.sqrt(-distance);
  return Math.max(ASSOC_MIN_TANGENT_ARM, raw);
}

function computeAssocControlPoint(
  x: number,
  y: number,
  otherX: number,
  otherY: number,
  side: string,
): [number, number] {
  switch (side) {
    case 'left':
      return [x - computeAssocAutoControlArm(x - otherX), y];
    case 'right':
      return [x + computeAssocAutoControlArm(otherX - x), y];
    case 'top':
      return [x, y - computeAssocAutoControlArm(y - otherY)];
    case 'bottom':
      return [x, y + computeAssocAutoControlArm(otherY - y)];
    default:
      return [x + (otherX - x) * 0.35, y + (otherY - y) * 0.35];
  }
}

/**
 * 计算连线的标准端点盒与包含三次贝塞尔控制点/鱼骨斜肋折点的真实几何外包络 AABB
 */
export function computeExtendedEdgeAABB(
  edge: CullableEdgeLike,
  sourceNode: CullableLayoutNode,
  targetNode: CullableLayoutNode,
): ExtendedEdgeBounds {
  const sBox = computeNodeBoxFromCullable(sourceNode);
  const tBox = computeNodeBoxFromCullable(targetNode);
  const standardBox: AABB = {
    minX: Math.min(sBox.minX, tBox.minX),
    minY: Math.min(sBox.minY, tBox.minY),
    maxX: Math.max(sBox.maxX, tBox.maxX),
    maxY: Math.max(sBox.maxY, tBox.maxY),
  };

  let minX = standardBox.minX;
  let minY = standardBox.minY;
  let maxX = standardBox.maxX;
  let maxY = standardBox.maxY;

  const expandPoint = (px: number | undefined, py: number | undefined) => {
    if (typeof px === 'number' && Number.isFinite(px)) {
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
    }
    if (typeof py === 'number' && Number.isFinite(py)) {
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
  };

  const data = edge.data;
  const isAssociation = edge.type === 'association' || data?.kind === 'association';
  if (isAssociation) {
    const sNodeData = (sourceNode as { data?: Record<string, unknown> }).data;
    const tNodeData = (targetNode as { data?: Record<string, unknown> }).data;
    const defaultSourceSide =
      (edge.sourceHandle as string | undefined) ||
      (sNodeData?.sourcePosition as string | undefined) ||
      (sBox.minX <= tBox.minX ? 'right' : 'left');
    const defaultTargetSide =
      (edge.targetHandle as string | undefined) ||
      (tNodeData?.targetPosition as string | undefined) ||
      (sBox.minX <= tBox.minX ? 'left' : 'right');

    const [sx, sy, sSide] = resolveHandleAnchor(sBox, defaultSourceSide, 'right');
    const [tx, ty, tSide] = resolveHandleAnchor(tBox, defaultTargetSide, 'left');
    const [autoC1x, autoC1y] = computeAssocControlPoint(sx, sy, tx, ty, sSide);
    const [autoC2x, autoC2y] = computeAssocControlPoint(tx, ty, sx, sy, tSide);
    const off1 = data?.controlOffset1 as { dx?: number; dy?: number } | undefined;
    const off2 = data?.controlOffset2 as { dx?: number; dy?: number } | undefined;
    const c1x = autoC1x + (typeof off1?.dx === 'number' && Number.isFinite(off1.dx) ? off1.dx : 0);
    const c1y = autoC1y + (typeof off1?.dy === 'number' && Number.isFinite(off1.dy) ? off1.dy : 0);
    const c2x = autoC2x + (typeof off2?.dx === 'number' && Number.isFinite(off2.dx) ? off2.dx : 0);
    const c2y = autoC2y + (typeof off2?.dy === 'number' && Number.isFinite(off2.dy) ? off2.dy : 0);
    expandPoint(c1x, c1y);
    expandPoint(c2x, c2y);
  } else if (edge.type === 'fishbone' && data) {
    expandPoint(data.spineJunctionX as number | undefined, data.spineY as number | undefined);
    expandPoint(data.ribAttachX as number | undefined, undefined);
    expandPoint(
      data.ribHeaderAnchorX as number | undefined,
      data.ribHeaderAnchorY as number | undefined,
    );
  }

  const extendedBox: AABB = { minX, minY, maxX, maxY };
  const bulgesBeyondEndpoints =
    minX < standardBox.minX - 0.5 ||
    maxX > standardBox.maxX + 0.5 ||
    minY < standardBox.minY - 0.5 ||
    maxY > standardBox.maxY + 0.5;

  return {
    standardBox,
    extendedBox,
    bulgesBeyondEndpoints,
  };
}

export function isAABBIntersecting(a: AABB, b: AABB): boolean {
  return a.maxX >= b.minX && a.minX <= b.maxX && a.maxY >= b.minY && a.minY <= b.maxY;
}

/**
 * 查询几何外包络穿过当前视口但被标准端点矩形测试漏裁的外凸边（弯曲关联线与鱼骨斜肋），
 * 或返回所有与视口相交的特殊外扩边端点集合。
 */
export function queryCrossViewportEdgeVisibility<E extends CullableEdgeLike>(
  edges: readonly E[],
  nodeById: ReadonlyMap<string, CullableLayoutNode>,
  viewportRect: RectInput,
  options?: { overscanPx?: number; onlyCulledByStandardBox?: boolean },
): { edges: E[]; endpointIds: Set<string> } {
  const viewBox = normalizeRectToAABB(viewportRect, options?.overscanPx ?? 0);
  const onlyCulled = options?.onlyCulledByStandardBox === true;
  const matchedEdges: E[] = [];
  const endpointIds = new Set<string>();

  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i];
    const isSpecial =
      edge.type === 'association' ||
      edge.type === 'fishbone' ||
      edge.data?.kind === 'association';
    if (!isSpecial && onlyCulled) {
      continue;
    }
    const sourceNode = nodeById.get(edge.source);
    const targetNode = nodeById.get(edge.target);
    if (!sourceNode || !targetNode) continue;

    const { standardBox, extendedBox, bulgesBeyondEndpoints } = computeExtendedEdgeAABB(
      edge,
      sourceNode,
      targetNode,
    );
    if (onlyCulled && !bulgesBeyondEndpoints) {
      continue;
    }
    if (!isAABBIntersecting(extendedBox, viewBox)) {
      continue;
    }
    if (onlyCulled && isAABBIntersecting(standardBox, viewBox)) {
      continue;
    }
    matchedEdges.push(edge);
    endpointIds.add(edge.source);
    endpointIds.add(edge.target);
  }

  return { edges: matchedEdges, endpointIds };
}

