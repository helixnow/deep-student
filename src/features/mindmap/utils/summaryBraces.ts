/**
 * 归纳总结大括号 `}`（Summary Braces）纯逻辑与几何计算：
 * - 校验多选节点是否为同一父节点下的兄弟区间（resolveSiblingRangeForSummary）
 * - 节点删除 / 移动 / 缩进后的大括号裁剪与对齐（reconcileSummariesWithTree）
 * - 画布 flow 坐标系下的子树包络与三次贝塞尔大括号 SVG 路径（computeSummaryBraceGeometry）
 */

import { isDraft } from 'immer';
import type { LayoutDirection, MindMapDocument, MindMapNode, MindMapSummaryBrace } from '../types';
import { findNodeById } from './node/find';
import { getCachedNodeIndex } from './node/traverse';

export interface SiblingSummaryRange {
  parentId: string;
  startChildId: string;
  endChildId: string;
  startIndex: number;
  endIndex: number;
  coveredChildIds: string[];
}

export interface NodeBoxGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type SummaryBraceOrientation = 'right' | 'left' | 'down' | 'up';

export interface SummaryBraceGeometry {
  id: string;
  label: string;
  orientation: SummaryBraceOrientation;
  /** SVG cubic-bezier curly brace path in flow coordinates */
  path: string;
  /** Tip point of the curly brace where the summary pill attaches */
  tipX: number;
  tipY: number;
  /** Anchor position for the summary pill container */
  labelX: number;
  labelY: number;
  /** Bounding box of the brace stroke in flow coordinates (used to size SVG without 1x1 culling) */
  bounds: {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
  };
}

const MAX_SUMMARY_LABEL_CHARS = 240;

function buildParentChildMap(root: MindMapNode): Map<string, { parent: MindMapNode; index: number }> {
  const map = new Map<string, { parent: MindMapNode; index: number }>();
  const stack: MindMapNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    const children = node.children ?? [];
    for (let i = 0; i < children.length; i += 1) {
      map.set(children[i].id, { parent: node, index: i });
      stack.push(children[i]);
    }
  }
  return map;
}

function lookupParentAndIndex(
  root: MindMapNode,
  fallbackMap: Map<string, { parent: MindMapNode; index: number }> | null,
  nodeId: string,
): { parent: MindMapNode; index: number; getFallbackMap: () => Map<string, { parent: MindMapNode; index: number }> } {
  let mapRef = fallbackMap;
  const ensureMap = () => {
    if (!mapRef) mapRef = buildParentChildMap(root);
    return mapRef;
  };
  if (!isDraft(root)) {
    const cached = getCachedNodeIndex(root);
    const parent = cached.parentById.get(nodeId) ?? null;
    const index = cached.indexById.get(nodeId);
    return {
      parent: parent as MindMapNode,
      index: parent && index !== undefined ? index : -1,
      getFallbackMap: ensureMap,
    };
  }
  const hit = ensureMap().get(nodeId);
  return {
    parent: (hit?.parent ?? null) as MindMapNode,
    index: hit ? hit.index : -1,
    getFallbackMap: ensureMap,
  };
}

function lookupNodeByIdFast(root: MindMapNode, nodeId: string): MindMapNode | null {
  if (!isDraft(root)) {
    return getCachedNodeIndex(root).nodeById.get(nodeId) ?? null;
  }
  return findNodeById(root, nodeId);
}

/**
 * 判断选中的节点集合是否构成同一父节点下至少 2 个兄弟节点的连续或跨度区间。
 * 满足时返回 `[minIndex .. maxIndex]` 兄弟区间；否则返回 null。
 */
export function resolveSiblingRangeForSummary(
  root: MindMapNode,
  selectedNodeIds: readonly string[],
): SiblingSummaryRange | null {
  if (!Array.isArray(selectedNodeIds) || selectedNodeIds.length < 2) return null;
  const uniqueIds = Array.from(new Set(selectedNodeIds.filter(Boolean)));
  if (uniqueIds.length < 2) return null;

  let draftParentMap: Map<string, { parent: MindMapNode; index: number }> | null = null;
  let sharedParent: MindMapNode | null = null;
  let minIndex = Infinity;
  let maxIndex = -Infinity;

  for (const nodeId of uniqueIds) {
    const entry = lookupParentAndIndex(root, draftParentMap, nodeId);
    if (isDraft(root)) draftParentMap = entry.getFallbackMap();
    if (!entry.parent || entry.index < 0) return null; // root 或不存在的节点
    if (!sharedParent) {
      sharedParent = entry.parent;
    } else if (sharedParent.id !== entry.parent.id) {
      return null; // 跨父节点不可直接生成同级大括号
    }
    if (entry.index < minIndex) minIndex = entry.index;
    if (entry.index > maxIndex) maxIndex = entry.index;
  }

  if (!sharedParent || minIndex >= maxIndex) return null;
  const covered = sharedParent.children.slice(minIndex, maxIndex + 1).map((c) => c.id);
  if (covered.length < 2) return null;

  return {
    parentId: sharedParent.id,
    startChildId: sharedParent.children[minIndex].id,
    endChildId: sharedParent.children[maxIndex].id,
    startIndex: minIndex,
    endIndex: maxIndex,
    coveredChildIds: covered,
  };
}

export function sanitizeSummaryLabel(raw: unknown, fallback = ''): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/\r\n?/g, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.length > MAX_SUMMARY_LABEL_CHARS
    ? cleaned.slice(0, MAX_SUMMARY_LABEL_CHARS)
    : cleaned;
}

/** 校验并清洗文档 summaries 列表；缺省 id 自动生成稳定唯一 ID，无效或退化为单节点的条目自动丢弃 */
export function sanitizeDocumentSummaries(
  raw: unknown,
  root: MindMapNode,
): MindMapSummaryBrace[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: MindMapSummaryBrace[] = [];
  const seenIds = new Set<string>();
  const seenRanges = new Set<string>();
  const reservedExplicitIds = new Set<string>();

  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rawId = (item as Record<string, unknown>).id;
    if (typeof rawId === 'string' && rawId.trim()) {
      reservedExplicitIds.add(rawId.trim());
    }
  }

  let draftParentMap: Map<string, { parent: MindMapNode; index: number }> | null = null;
  for (let idx = 0; idx < raw.length; idx += 1) {
    const item = raw[idx];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const candidate = item as Record<string, unknown>;
    const rawId = typeof candidate.id === 'string' ? candidate.id.trim() : '';
    let parentId = typeof candidate.parentId === 'string' ? candidate.parentId.trim() : '';
    let rawStart =
      typeof candidate.startChildId === 'string'
        ? candidate.startChildId.trim()
        : typeof candidate.startId === 'string'
          ? candidate.startId.trim()
          : typeof candidate.startNodeId === 'string'
            ? candidate.startNodeId.trim()
            : '';
    let rawEnd =
      typeof candidate.endChildId === 'string'
        ? candidate.endChildId.trim()
        : typeof candidate.endId === 'string'
          ? candidate.endId.trim()
          : typeof candidate.endNodeId === 'string'
            ? candidate.endNodeId.trim()
            : '';

    const rawNodeIds = Array.isArray(candidate.nodeIds)
      ? candidate.nodeIds.filter((value): value is string => typeof value === 'string' && value.trim().length > 0).map((value) => value.trim())
      : [];
    if ((!parentId || !rawStart || !rawEnd) && rawNodeIds.length > 0) {
      let inferredParent: MindMapNode | null = null;
      let minIdx = Infinity;
      let maxIdx = -1;
      for (const nid of rawNodeIds) {
        const hit = lookupParentAndIndex(root, draftParentMap, nid);
        if (isDraft(root)) draftParentMap = hit.getFallbackMap();
        if (!hit.parent || hit.index < 0) {
          inferredParent = null;
          break;
        }
        if (!inferredParent) {
          inferredParent = hit.parent;
        } else if (inferredParent.id !== hit.parent.id) {
          inferredParent = null;
          break;
        }
        if (hit.index < minIdx) minIdx = hit.index;
        if (hit.index > maxIdx) maxIdx = hit.index;
      }
      if (inferredParent && minIdx <= maxIdx && minIdx >= 0) {
        parentId = parentId || inferredParent.id;
        rawStart = rawStart || inferredParent.children[minIdx].id;
        rawEnd = rawEnd || inferredParent.children[maxIdx].id;
      }
    }
    if (!parentId && rawStart && rawEnd) {
      const hitA = lookupParentAndIndex(root, draftParentMap, rawStart);
      if (isDraft(root)) draftParentMap = hitA.getFallbackMap();
      const hitB = lookupParentAndIndex(root, draftParentMap, rawEnd);
      if (isDraft(root)) draftParentMap = hitB.getFallbackMap();
      if (hitA.parent && hitB.parent && hitA.parent.id === hitB.parent.id) {
        parentId = hitA.parent.id;
      }
    }
    if (!parentId || !rawStart || !rawEnd) continue;
    if (rawId && seenIds.has(rawId)) continue;

    const parent = lookupNodeByIdFast(root, parentId);
    if (!parent || !Array.isArray(parent.children) || parent.children.length < 1) continue;

    const idxA = parent.children.findIndex((c) => c.id === rawStart);
    const idxB = parent.children.findIndex((c) => c.id === rawEnd);
    if (idxA < 0 || idxB < 0) continue;

    const startIndex = Math.min(idxA, idxB);
    const endIndex = Math.max(idxA, idxB);
    const startChildId = parent.children[startIndex].id;
    const endChildId = parent.children[endIndex].id;
    const rangeKey = `${parentId}:${startChildId}:${endChildId}`;
    if (seenRanges.has(rangeKey)) continue;

    let id = rawId;
    if (!id) {
      let suffix = idx;
      id = `sum_${parentId}_${startIndex}_${endIndex}_${suffix}`;
      while (seenIds.has(id) || reservedExplicitIds.has(id)) {
        suffix += 1;
        id = `sum_${parentId}_${startIndex}_${endIndex}_${suffix}`;
      }
    }

    const rawLabel = candidate.label ?? candidate.text ?? candidate.title;
    seenIds.add(id);
    seenRanges.add(rangeKey);
    out.push({
      id,
      parentId,
      startChildId,
      endChildId,
      label: sanitizeSummaryLabel(rawLabel, ''),
    });
  }

  return out.length > 0 ? out : undefined;
}

/** 树结构变更（删除 / 移动 / 缩进 / 反缩进）后同步修剪失效的大括号 */
export function reconcileSummariesWithTree(document: MindMapDocument): void {
  const record = document as unknown as Record<string, unknown>;
  if (!('summaries' in record)) return;
  const sanitized = sanitizeDocumentSummaries(document.summaries, document.root);
  if (sanitized && sanitized.length > 0) {
    document.summaries = sanitized;
  } else {
    delete record.summaries;
  }
}

export interface SummaryBoundsRect {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

const MAX_SUMMARY_DEPTH = 500;

/**
 * 单趟显式栈后序预计算整棵可见树的子树几何包络（O(N) 时间，零递归爆栈风险）。
 * 供纯矢量 SVG 导出等多大括号批量计算直接 O(1) 查表，避免 O(S·N) 重复遍历。
 */
export function precomputeVisibleSubtreeBounds(
  root: MindMapNode,
  layoutById: ReadonlyMap<string, NodeBoxGeometry>,
): Map<string, SummaryBoundsRect> {
  const result = new Map<string, SummaryBoundsRect>();
  interface Frame {
    node: MindMapNode;
    depth: number;
    visitedChildren: boolean;
  }
  const stack: Frame[] = [{ node: root, depth: 0, visitedChildren: false }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    const { node, depth } = frame;
    const selfBox = layoutById.get(node.id);
    if (!selfBox) continue;

    if (
      !frame.visitedChildren &&
      depth < MAX_SUMMARY_DEPTH &&
      !node.collapsed &&
      node.children?.length
    ) {
      stack.push({ node, depth, visitedChildren: true });
      for (let i = node.children.length - 1; i >= 0; i -= 1) {
        stack.push({ node: node.children[i]!, depth: depth + 1, visitedChildren: false });
      }
      continue;
    }

    const bounds: SummaryBoundsRect = {
      minX: selfBox.x,
      minY: selfBox.y,
      maxX: selfBox.x + selfBox.width,
      maxY: selfBox.y + selfBox.height,
    };
    if (depth < MAX_SUMMARY_DEPTH && !node.collapsed && node.children?.length) {
      for (let i = 0; i < node.children.length; i += 1) {
        const childBounds = result.get(node.children[i]!.id);
        if (!childBounds) continue;
        if (childBounds.minX < bounds.minX) bounds.minX = childBounds.minX;
        if (childBounds.minY < bounds.minY) bounds.minY = childBounds.minY;
        if (childBounds.maxX > bounds.maxX) bounds.maxX = childBounds.maxX;
        if (childBounds.maxY > bounds.maxY) bounds.maxY = childBounds.maxY;
      }
    }
    result.set(node.id, bounds);
  }
  return result;
}

function collectVisibleSubtreeBounds(
  node: MindMapNode,
  layoutById: ReadonlyMap<string, NodeBoxGeometry>,
): SummaryBoundsRect | null {
  const selfBox = layoutById.get(node.id);
  if (!selfBox) return null;

  const bounds: SummaryBoundsRect = {
    minX: selfBox.x,
    minY: selfBox.y,
    maxX: selfBox.x + selfBox.width,
    maxY: selfBox.y + selfBox.height,
  };

  if (!node.collapsed && node.children?.length) {
    const stack: Array<{ cur: MindMapNode; depth: number }> = [];
    for (let i = node.children.length - 1; i >= 0; i -= 1) {
      stack.push({ cur: node.children[i]!, depth: 1 });
    }
    while (stack.length > 0) {
      const { cur, depth } = stack.pop()!;
      const box = layoutById.get(cur.id);
      if (!box) continue;
      if (box.x < bounds.minX) bounds.minX = box.x;
      if (box.y < bounds.minY) bounds.minY = box.y;
      if (box.x + box.width > bounds.maxX) bounds.maxX = box.x + box.width;
      if (box.y + box.height > bounds.maxY) bounds.maxY = box.y + box.height;
      if (depth < MAX_SUMMARY_DEPTH && !cur.collapsed && cur.children?.length) {
        for (let i = cur.children.length - 1; i >= 0; i -= 1) {
          stack.push({ cur: cur.children[i]!, depth: depth + 1 });
        }
      }
    }
  }
  return bounds;
}

/** 生成平滑的 SVG 三次贝塞尔大括号路径 */
export function buildCurlyBraceSvgPath(
  orientation: SummaryBraceOrientation,
  spanStart: number,
  spanEnd: number,
  anchorCoord: number,
  armDepth = 10,
): { path: string; tipX: number; tipY: number } {
  const start = Math.min(spanStart, spanEnd);
  const end = Math.max(spanStart, spanEnd);
  const mid = (start + end) / 2;
  const r = Math.min(armDepth, Math.max(4, (end - start) / 4));

  if (orientation === 'right' || orientation === 'left') {
    const dir = orientation === 'right' ? 1 : -1;
    const baseX = anchorCoord;
    const spineX = baseX + dir * r;
    const tipX = spineX + dir * r;
    const path = [
      `M ${baseX} ${start}`,
      `Q ${spineX} ${start} ${spineX} ${start + r}`,
      `L ${spineX} ${mid - r}`,
      `Q ${spineX} ${mid} ${tipX} ${mid}`,
      `Q ${spineX} ${mid} ${spineX} ${mid + r}`,
      `L ${spineX} ${end - r}`,
      `Q ${spineX} ${end} ${baseX} ${end}`,
    ].join(' ');
    return { path, tipX, tipY: mid };
  }

  const dir = orientation === 'down' ? 1 : -1;
  const baseY = anchorCoord;
  const spineY = baseY + dir * r;
  const tipY = spineY + dir * r;
  const path = [
    `M ${start} ${baseY}`,
    `Q ${start} ${spineY} ${start + r} ${spineY}`,
    `L ${mid - r} ${spineY}`,
    `Q ${mid} ${spineY} ${mid} ${tipY}`,
    `Q ${mid} ${spineY} ${mid + r} ${spineY}`,
    `L ${end - r} ${spineY}`,
    `Q ${end} ${spineY} ${end} ${baseY}`,
  ].join(' ');
  return { path, tipX: mid, tipY };
}

/**
 * 计算单个归纳大括号在画布 flow 坐标系中的几何与标签锚点。
 * 若父节点已折叠或覆盖节点均未在当前视口子树内（如专注模式下不可见），返回 null。
 */
export function computeSummaryBraceGeometry(
  summary: MindMapSummaryBrace,
  root: MindMapNode,
  layoutById: ReadonlyMap<string, NodeBoxGeometry>,
  direction: LayoutDirection,
  precomputedSubtreeBounds?: ReadonlyMap<string, SummaryBoundsRect>,
): SummaryBraceGeometry | null {
  const parent = lookupNodeByIdFast(root, summary.parentId);
  if (!parent || parent.collapsed || !parent.children?.length) return null;

  const idxA = parent.children.findIndex((c) => c.id === summary.startChildId);
  const idxB = parent.children.findIndex((c) => c.id === summary.endChildId);
  if (idxA < 0 || idxB < 0) return null;

  const startIdx = Math.min(idxA, idxB);
  const endIdx = Math.max(idxA, idxB);

  let union: SummaryBoundsRect | null = null;
  for (let i = startIdx; i <= endIdx; i += 1) {
    const child = parent.children[i]!;
    const childBounds = precomputedSubtreeBounds
      ? precomputedSubtreeBounds.get(child.id) ?? null
      : collectVisibleSubtreeBounds(child, layoutById);
    if (!childBounds) continue;
    if (!union) {
      union = { ...childBounds };
    } else {
      if (childBounds.minX < union.minX) union.minX = childBounds.minX;
      if (childBounds.minY < union.minY) union.minY = childBounds.minY;
      if (childBounds.maxX > union.maxX) union.maxX = childBounds.maxX;
      if (childBounds.maxY > union.maxY) union.maxY = childBounds.maxY;
    }
  }
  if (!union) return null;

  let orientation: SummaryBraceOrientation = 'right';
  if (direction === 'left') {
    orientation = 'left';
  } else if (direction === 'down') {
    orientation = 'down';
  } else if (direction === 'up') {
    orientation = 'up';
  } else if (direction === 'both') {
    const parentBox = layoutById.get(parent.id);
    if (parentBox) {
      const parentCenterX = parentBox.x + parentBox.width / 2;
      const groupCenterX = (union.minX + union.maxX) / 2;
      orientation = groupCenterX < parentCenterX ? 'left' : 'right';
    }
  }

  const gap = 14;
  const labelGap = 8;
  if (orientation === 'right') {
    const spanStart = union.minY + 2;
    const spanEnd = Math.max(union.maxY - 2, spanStart + 20);
    const baseX = union.maxX + gap;
    const { path, tipX, tipY } = buildCurlyBraceSvgPath(
      'right',
      spanStart,
      spanEnd,
      baseX,
    );
    return {
      id: summary.id,
      label: summary.label,
      orientation,
      path,
      tipX,
      tipY,
      labelX: tipX + labelGap,
      labelY: tipY,
      bounds: {
        minX: Math.min(baseX, tipX),
        minY: spanStart,
        maxX: Math.max(baseX, tipX),
        maxY: spanEnd,
      },
    };
  }
  if (orientation === 'left') {
    const spanStart = union.minY + 2;
    const spanEnd = Math.max(union.maxY - 2, spanStart + 20);
    const baseX = union.minX - gap;
    const { path, tipX, tipY } = buildCurlyBraceSvgPath(
      'left',
      spanStart,
      spanEnd,
      baseX,
    );
    return {
      id: summary.id,
      label: summary.label,
      orientation,
      path,
      tipX,
      tipY,
      labelX: tipX - labelGap,
      labelY: tipY,
      bounds: {
        minX: Math.min(baseX, tipX),
        minY: spanStart,
        maxX: Math.max(baseX, tipX),
        maxY: spanEnd,
      },
    };
  }
  if (orientation === 'down') {
    const spanStart = union.minX + 2;
    const spanEnd = Math.max(union.maxX - 2, spanStart + 20);
    const baseY = union.maxY + gap;
    const { path, tipX, tipY } = buildCurlyBraceSvgPath(
      'down',
      spanStart,
      spanEnd,
      baseY,
    );
    return {
      id: summary.id,
      label: summary.label,
      orientation,
      path,
      tipX,
      tipY,
      labelX: tipX,
      labelY: tipY + labelGap,
      bounds: {
        minX: spanStart,
        minY: Math.min(baseY, tipY),
        maxX: spanEnd,
        maxY: Math.max(baseY, tipY),
      },
    };
  }
  const spanStart = union.minX + 2;
  const spanEnd = Math.max(union.maxX - 2, spanStart + 20);
  const baseY = union.minY - gap;
  const { path, tipX, tipY } = buildCurlyBraceSvgPath(
    'up',
    spanStart,
    spanEnd,
    baseY,
  );
  return {
    id: summary.id,
    label: summary.label,
    orientation,
    path,
    tipX,
    tipY,
    labelX: tipX,
    labelY: tipY - labelGap,
    bounds: {
      minX: spanStart,
      minY: Math.min(baseY, tipY),
      maxX: spanEnd,
      maxY: Math.max(baseY, tipY),
    },
  };
}
