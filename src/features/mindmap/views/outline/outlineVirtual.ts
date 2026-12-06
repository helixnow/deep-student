/**
 * 大纲窗口化渲染与可变行高分块前缀和索引（大图性能）。
 *
 * 设计要点：
 * 1. 行数达到 OUTLINE_VIRTUALIZATION_THRESHOLD（100）即启用窗口化，只挂载视口
 *    及上下 overscan 缓冲内的行，其余区间以精确高度 spacer 占位；
 * 2. 拖拽期间窗口化保持常开：通过 pinnedIndices 同时保活聚焦编辑行与拖拽源行，
 *    避免 3,000 行大纲在 dragstart 同一帧退化全量挂载造成主线程阻塞；
 * 3. 可变行高采用「内容特征冷启动估算 + 单一 ResizeObserver 实测回填 + 64 行分块累加索引」：
 *    单行高度更新 O(1)，滚动偏移转下标与区间高度求和 O(N/64 + 64)。
 */

import type { MindMapDescriptionPreview } from '../../utils/mindmapPreferences';
import type { OutlineFlatNode } from '../../utils/searchFilter';

/** 行数达到该阈值即启用窗口化（含备注/出处胶囊的中等大纲亦受益） */
export const OUTLINE_VIRTUALIZATION_THRESHOLD = 100;

/** 默认估算行高（px）：供无高度索引的纯函数调用方回退使用 */
export const OUTLINE_ESTIMATED_ROW_HEIGHT = 36;

/** 视口上下各多渲染的行数（滚动与自动滚屏拖拽缓冲） */
export const OUTLINE_OVERSCAN_ROWS = 12;

/** 分块前缀和块大小：2^6 = 64 行一块 */
export const OUTLINE_HEIGHT_BLOCK_SHIFT = 6;
export const OUTLINE_HEIGHT_BLOCK_SIZE = 1 << OUTLINE_HEIGHT_BLOCK_SHIFT;
const OUTLINE_HEIGHT_BLOCK_MASK = OUTLINE_HEIGHT_BLOCK_SIZE - 1;

export interface EstimateOutlineNodeHeightOptions {
  isCoarsePointer?: boolean;
  descriptionPreview?: MindMapDescriptionPreview;
}

export interface OutlineHeightLookup {
  findIndexAtOffset: (offset: number) => number;
  getRangeHeight: (startIndex: number, endIndex: number) => number;
  getOffsetBefore?: (index: number) => number;
  getRowHeight?: (index: number) => number;
}

export interface OutlineWindowParams {
  totalCount: number;
  scrollTop: number;
  viewportHeight: number;
  estimatedRowHeight?: number;
  overscan?: number;
  /** 单个必须保持挂载的行下标（向后兼容） */
  pinnedIndex?: number | null;
  /** 多个必须保持挂载的行下标（例如同时保活聚焦编辑行与拖拽源行） */
  pinnedIndices?: readonly number[] | null;
  /** 可选可变行高查询索引；缺省时按固定 estimatedRowHeight 计算 */
  heightLookup?: OutlineHeightLookup | null;
}

export type OutlineWindowBlock =
  | { type: 'spacer'; key: string; height: number }
  | { type: 'rows'; key: string; startIndex: number; endIndex: number };

export interface OutlineWindowResult {
  /** 主窗口 [startIndex, endIndex)（不含窗口外的 pinned 行） */
  startIndex: number;
  endIndex: number;
  /** 依序渲染的块序列 */
  blocks: OutlineWindowBlock[];
}

export function shouldVirtualizeOutline(totalCount: number): boolean {
  return totalCount >= OUTLINE_VIRTUALIZATION_THRESHOLD;
}

function countLineBreaks(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

/**
 * 基于节点内容特征的零 DOM 冷启动行高估算。
 * 实测 ResizeObserver 回填前显著缩小多行备注、图片、复合摘录卡片的占位误差。
 */
export function estimateFlatNodeHeight(
  flatNode: Pick<OutlineFlatNode, 'node' | 'level'>,
  options?: EstimateOutlineNodeHeightOptions,
): number {
  const { node, level } = flatNode;
  if (level === 0) return 60;

  const isCoarse = Boolean(options?.isCoarsePointer);
  const preview = options?.descriptionPreview ?? 'full';
  let height = isCoarse ? 44 : 28;

  const heading = node.style?.headingLevel;
  if (heading === 'h1') height += 10;
  else if (heading === 'h2') height += 5;
  else if (heading === 'h3') height += 2;

  const text = node.text ?? '';
  if (text.length > 0) {
    const hardBreaks = countLineBreaks(text);
    const softWraps = text.length > 48 ? Math.floor((text.length - 1) / 48) : 0;
    const extraLines = Math.min(8, hardBreaks + softWraps);
    if (extraLines > 0) height += extraLines * 24;
  }

  const note = node.note;
  if (note && note.length > 0) {
    if (preview === 'first-line') {
      height += 24;
    } else {
      const hardBreaks = countLineBreaks(note);
      const softWraps = note.length > 52 ? Math.floor((note.length - 1) / 52) : 0;
      const lines = Math.min(10, 1 + hardBreaks + softWraps);
      height += lines * 19.5 + 4;
    }
  }

  if (node.images && node.images.length > 0) {
    height += 52;
  }

  const slotCount = node.excerpts?.length ?? 0;
  const hasCompoundCard =
    slotCount >= 2 ||
    Boolean(
      node.excerpts?.some(
        (slot) =>
          slot.kind === 'qbank' ||
          (slot.kind === 'media' && (Boolean(slot.imageDataUrl) || slot.endMs !== undefined)),
      ),
    );

  if (hasCompoundCard) {
    const expanded = node.isExpandedCard ?? true;
    height += expanded ? 28 + Math.min(4, Math.max(1, slotCount)) * 52 : 28;
  } else if (node.excerptQuote && node.excerptQuote.trim().length > 0) {
    height += 44;
  }

  if (node.cardNote && node.cardNote.trim().length > 0) {
    height += 32;
  }

  if ((node.anchors && node.anchors.length > 0) || node.isFlashcard === true) {
    height += 24;
  }

  if (node.refs && node.refs.length > 0) {
    height += 28;
  }

  return Math.round(height * 2) / 2;
}

export interface OutlineHeightUpdateDelta {
  index: number;
  delta: number;
}

export interface OutlineHeightIndex extends OutlineHeightLookup {
  syncNodes: (
    flatNodes: readonly OutlineFlatNode[],
    options?: EstimateOutlineNodeHeightOptions,
  ) => void;
  updateMeasuredHeight: (id: string, measuredHeight: number) => OutlineHeightUpdateDelta | null;
  getOffsetBefore: (index: number) => number;
  getRowHeight: (index: number) => number;
  getTotalHeight: () => number;
  getCount: () => number;
  getScrollTopForIndex: (
    index: number,
    viewportHeight: number,
    align?: 'center' | 'nearest',
    currentScrollTop?: number,
  ) => number;
}

/**
 * 创建 64 行分块前缀和高度索引：
 * - measuredById 按节点 id 跨展开/折叠/过滤缓存实测高度；
 * - updateMeasuredHeight 仅改写单槽与对应 64 行分块和，严格 O(1)；
 * - getOffsetBefore / findIndexAtOffset 仅扫描块和与单块内部，3,000 行最多 ~110 次浮点加法。
 */
export function createOutlineHeightIndex(
  externalMeasuredById?: Map<string, number>,
): OutlineHeightIndex {
  const measuredById = externalMeasuredById ?? new Map<string, number>();
  let indexById = new Map<string, number>();
  let heights = new Float32Array(0);
  let blockSums = new Float64Array(0);
  let totalHeight = 0;

  const syncNodes = (
    flatNodes: readonly OutlineFlatNode[],
    options?: EstimateOutlineNodeHeightOptions,
  ): void => {
    const count = flatNodes.length;
    const nextIndexById = new Map<string, number>();
    const nextHeights = new Float32Array(count);
    const blockCount = count > 0 ? ((count - 1) >> OUTLINE_HEIGHT_BLOCK_SHIFT) + 1 : 0;
    const nextBlockSums = new Float64Array(blockCount);
    let sum = 0;

    for (let i = 0; i < count; i += 1) {
      const fn = flatNodes[i]!;
      nextIndexById.set(fn.id, i);
      const cached = measuredById.get(fn.id);
      const h =
        cached !== undefined && cached > 0
          ? cached
          : estimateFlatNodeHeight(fn, options);
      nextHeights[i] = h;
      nextBlockSums[i >> OUTLINE_HEIGHT_BLOCK_SHIFT] += h;
      sum += h;
    }

    indexById = nextIndexById;
    heights = nextHeights;
    blockSums = nextBlockSums;
    totalHeight = sum;
  };

  const updateMeasuredHeight = (
    id: string,
    measuredHeight: number,
  ): OutlineHeightUpdateDelta | null => {
    if (!Number.isFinite(measuredHeight) || measuredHeight <= 0) return null;
    const normalized = Math.max(1, Math.round(measuredHeight * 2) / 2);
    const prevCached = measuredById.get(id);
    const idx = indexById.get(id);

    if (idx === undefined || idx < 0 || idx >= heights.length) {
      if (prevCached === undefined || Math.abs(prevCached - normalized) >= 0.5) {
        measuredById.set(id, normalized);
      }
      return null;
    }

    const prevHeight = heights[idx]!;
    measuredById.set(id, normalized);
    const delta = normalized - prevHeight;
    if (Math.abs(delta) < 0.5) {
      return null;
    }

    heights[idx] = normalized;
    blockSums[idx >> OUTLINE_HEIGHT_BLOCK_SHIFT] += delta;
    totalHeight = Math.max(0, totalHeight + delta);
    return { index: idx, delta };
  };

  const getOffsetBefore = (index: number): number => {
    const count = heights.length;
    if (count === 0 || index <= 0) return 0;
    if (index >= count) return totalHeight;

    const fullBlocks = index >> OUTLINE_HEIGHT_BLOCK_SHIFT;
    let offset = 0;
    for (let b = 0; b < fullBlocks; b += 1) {
      offset += blockSums[b]!;
    }
    const start = fullBlocks << OUTLINE_HEIGHT_BLOCK_SHIFT;
    for (let i = start; i < index; i += 1) {
      offset += heights[i]!;
    }
    return offset;
  };

  const getRowHeight = (index: number): number => {
    if (index < 0 || index >= heights.length) return OUTLINE_ESTIMATED_ROW_HEIGHT;
    return heights[index]!;
  };

  const getRangeHeight = (startIndex: number, endIndex: number): number => {
    const s = Math.max(0, Math.min(startIndex, heights.length));
    const e = Math.max(s, Math.min(endIndex, heights.length));
    if (e <= s) return 0;
    return Math.max(0, getOffsetBefore(e) - getOffsetBefore(s));
  };

  const findIndexAtOffset = (offset: number): number => {
    const count = heights.length;
    if (count <= 1 || offset <= 0) return 0;
    if (offset >= totalHeight) return count - 1;

    let acc = 0;
    let targetBlock = blockSums.length - 1;
    for (let b = 0; b < blockSums.length; b += 1) {
      const nextAcc = acc + blockSums[b]!;
      if (nextAcc > offset) {
        targetBlock = b;
        break;
      }
      acc = nextAcc;
    }

    const start = targetBlock << OUTLINE_HEIGHT_BLOCK_SHIFT;
    const end = Math.min(count, start + OUTLINE_HEIGHT_BLOCK_SIZE);
    for (let i = start; i < end; i += 1) {
      acc += heights[i]!;
      if (acc > offset) return i;
    }
    return Math.min(count - 1, Math.max(0, end - 1));
  };

  const getScrollTopForIndex = (
    index: number,
    viewportHeight: number,
    align: 'center' | 'nearest' = 'center',
    currentScrollTop = 0,
  ): number => {
    const count = heights.length;
    if (count === 0) return 0;
    const clamped = Math.max(0, Math.min(index, count - 1));
    const top = getOffsetBefore(clamped);
    const rowH = heights[clamped] ?? OUTLINE_ESTIMATED_ROW_HEIGHT;
    const viewH = Math.max(0, viewportHeight);

    if (align === 'nearest') {
      const bottom = top + rowH;
      if (top < currentScrollTop) return Math.max(0, top);
      if (bottom > currentScrollTop + viewH) return Math.max(0, bottom - viewH);
      return Math.max(0, currentScrollTop);
    }

    return Math.max(0, top - viewH / 2 + rowH / 2);
  };

  return {
    syncNodes,
    updateMeasuredHeight,
    getOffsetBefore,
    getRowHeight,
    getRangeHeight,
    findIndexAtOffset,
    getTotalHeight: () => totalHeight,
    getCount: () => heights.length,
    getScrollTopForIndex,
  };
}

function collectValidPinnedIndices(
  totalCount: number,
  pinnedIndex: number | null | undefined,
  pinnedIndices: readonly number[] | null | undefined,
): number[] {
  const out: number[] = [];
  const pushIfValid = (idx: number | null | undefined) => {
    if (idx == null || !Number.isInteger(idx) || idx < 0 || idx >= totalCount) return;
    if (!out.includes(idx)) out.push(idx);
  };
  pushIfValid(pinnedIndex);
  if (pinnedIndices) {
    for (let i = 0; i < pinnedIndices.length; i += 1) {
      pushIfValid(pinnedIndices[i]);
    }
  }
  if (out.length > 1) out.sort((a, b) => a - b);
  return out;
}

/**
 * 计算窗口化渲染块。返回的 blocks 覆盖 [0, totalCount) 全区间：
 * rows 块按原下标渲染行，spacer 块以可变行高区间和（或固定估算行高）占位。
 */
export function computeOutlineWindow(params: OutlineWindowParams): OutlineWindowResult {
  const {
    totalCount,
    scrollTop,
    viewportHeight,
    estimatedRowHeight = OUTLINE_ESTIMATED_ROW_HEIGHT,
    overscan = OUTLINE_OVERSCAN_ROWS,
    pinnedIndex = null,
    pinnedIndices = null,
    heightLookup = null,
  } = params;

  if (totalCount <= 0) {
    return { startIndex: 0, endIndex: 0, blocks: [] };
  }

  const rowHeight = Math.max(1, estimatedRowHeight);
  const clampedScrollTop = Math.max(0, scrollTop);
  const clampedViewportHeight = Math.max(0, viewportHeight);

  let startIndex: number;
  let endIndex: number;

  if (heightLookup) {
    const firstVisible = heightLookup.findIndexAtOffset(clampedScrollTop);
    const lastVisible =
      clampedViewportHeight > 0
        ? heightLookup.findIndexAtOffset(clampedScrollTop + clampedViewportHeight)
        : firstVisible;
    startIndex = Math.max(0, Math.min(totalCount, firstVisible - overscan));
    endIndex = Math.max(startIndex, Math.min(totalCount, lastVisible + 1 + overscan));
  } else {
    const firstVisible = Math.floor(clampedScrollTop / rowHeight);
    const visibleCount = Math.ceil(clampedViewportHeight / rowHeight) + 1;
    startIndex = Math.max(0, Math.min(totalCount, firstVisible - overscan));
    endIndex = Math.max(startIndex, Math.min(totalCount, firstVisible + visibleCount + overscan));
  }

  // 收集主窗口 + 窗口外保活行，并合并相邻或重叠的连续区间
  const rawRanges: Array<[number, number]> = [];
  if (endIndex > startIndex) {
    rawRanges.push([startIndex, endIndex]);
  }
  const pins = collectValidPinnedIndices(totalCount, pinnedIndex, pinnedIndices);
  for (let i = 0; i < pins.length; i += 1) {
    const p = pins[i]!;
    if (p < startIndex || p >= endIndex) {
      rawRanges.push([p, p + 1]);
    }
  }
  rawRanges.sort((a, b) => a[0] - b[0]);

  const mergedRanges: Array<[number, number]> = [];
  for (let i = 0; i < rawRanges.length; i += 1) {
    const [rStart, rEnd] = rawRanges[i]!;
    if (rEnd <= rStart) continue;
    const prev = mergedRanges[mergedRanges.length - 1];
    if (prev && rStart <= prev[1]) {
      prev[1] = Math.max(prev[1], rEnd);
    } else {
      mergedRanges.push([rStart, rEnd]);
    }
  }

  const computeSpacerHeight = (from: number, to: number): number =>
    heightLookup ? heightLookup.getRangeHeight(from, to) : (to - from) * rowHeight;

  const blocks: OutlineWindowBlock[] = [];
  let cursor = 0;
  for (let i = 0; i < mergedRanges.length; i += 1) {
    const [rangeStart, rangeEnd] = mergedRanges[i]!;
    if (rangeStart > cursor) {
      const spacerHeight = computeSpacerHeight(cursor, rangeStart);
      if (spacerHeight > 0) {
        blocks.push({
          type: 'spacer',
          key: `spacer-${cursor}`,
          height: spacerHeight,
        });
      }
    }
    blocks.push({
      type: 'rows',
      key: `rows-${rangeStart}`,
      startIndex: rangeStart,
      endIndex: rangeEnd,
    });
    cursor = rangeEnd;
  }
  if (cursor < totalCount) {
    const tailHeight = computeSpacerHeight(cursor, totalCount);
    if (tailHeight > 0) {
      blocks.push({
        type: 'spacer',
        key: `spacer-${cursor}`,
        height: tailHeight,
      });
    }
  }

  return { startIndex, endIndex, blocks };
}

/**
 * 目标行在窗口外时的滚动定位：把目标行滚到视口中部。
 * 若传入 heightLookup 则使用分块前缀和精确偏移，否则按估算行高定位。
 */
export function estimateScrollTopForIndex(
  index: number,
  viewportHeight: number,
  estimatedRowHeight: number = OUTLINE_ESTIMATED_ROW_HEIGHT,
  heightLookup?: Pick<OutlineHeightIndex, 'getOffsetBefore' | 'getRowHeight'> | null,
): number {
  if (heightLookup) {
    const top = heightLookup.getOffsetBefore(index);
    const rowH = heightLookup.getRowHeight(index);
    return Math.max(0, top - viewportHeight / 2 + rowH / 2);
  }
  return Math.max(0, index * estimatedRowHeight - viewportHeight / 2 + estimatedRowHeight / 2);
}
