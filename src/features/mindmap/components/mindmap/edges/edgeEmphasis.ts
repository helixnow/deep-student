/**
 * 树边视觉权重与状态通道：
 * - 层级线宽自然渐缩（resolveTaperedStrokeWidth）
 * - 父节点选中出边强调（emphasized）
 * - 聚光灯专注模式降噪淡化（dimmedBySpotlight -> .mm-edge-spotlight-dimmed）
 *
 * 树边 selectable: false（避免抢节点交互），不走 edge.selected；
 * 仅变更 stroke / strokeWidth / opacity，零模糊滤镜与零合成层预提升。
 */

import type React from 'react';

const DEFAULT_EDGE_BASE_WIDTH = 1.5;
const EMPHASIS_STROKE_DELTA = 0.6;
export const SPOTLIGHT_DIMMED_EDGE_OPACITY = 0.16;

const EMPTY_EDGE_STYLE: React.CSSProperties = Object.freeze({});

const EMPHASIZED_EDGE_STYLE: React.CSSProperties = Object.freeze({
  stroke: 'var(--mm-edge-active, var(--mm-primary))',
  strokeWidth: 2.25,
  opacity: 1,
});

export interface TaperedStrokeWidthParams {
  baseWidth?: number;
  targetDepth?: number;
  tapered?: boolean;
  emphasized?: boolean;
}

export interface TreeEdgeVisualData {
  emphasized?: boolean;
  tapered?: boolean;
  targetDepth?: number;
  dimmedBySpotlight?: boolean;
  sourceLevel?: number;
}

export function getEdgeEmphasis(data: unknown): boolean {
  return (data as TreeEdgeVisualData | undefined)?.emphasized === true;
}

export function getEdgeSpotlightDimmed(data: unknown): boolean {
  return (data as TreeEdgeVisualData | undefined)?.dimmedBySpotlight === true;
}

/**
 * 自然树枝层级线宽渐缩计算：
 * - tapered === false 或未传入有效 targetDepth 时保持原有线宽行为；
 * - tapered !== false 且传入 targetDepth 时：
 *   depth <= 1 -> max(baseWidth, 3.0)
 *   depth === 2 -> max(baseWidth * 0.95, 2.25)
 *   depth === 3 -> 1.75
 *   depth >= 4 -> 1.35
 * - 若处于 emphasized 高亮路径则在此基础上 +0.6px 凸显主路径。
 */
export function resolveTaperedStrokeWidth({
  baseWidth,
  targetDepth,
  tapered,
  emphasized = false,
}: TaperedStrokeWidthParams = {}): number {
  const resolvedBase =
    typeof baseWidth === 'number' && Number.isFinite(baseWidth) && baseWidth > 0
      ? baseWidth
      : DEFAULT_EDGE_BASE_WIDTH;

  if (tapered === false || typeof targetDepth !== 'number' || !Number.isFinite(targetDepth)) {
    return emphasized ? Math.max(resolvedBase, 2.25) : resolvedBase;
  }

  const depth = Math.floor(targetDepth);
  let width: number;
  if (depth <= 1) {
    width = Math.max(resolvedBase, 3.0);
  } else if (depth === 2) {
    width = Math.max(resolvedBase * 0.95, 2.25);
  } else if (depth === 3) {
    width = 1.75;
  } else {
    width = 1.35;
  }

  if (emphasized) {
    width += EMPHASIS_STROKE_DELTA;
  }

  return Math.round(width * 10000) / 10000;
}

/** 强调态内联样式：复用冻结常量引用，避免数千边渲染每次分配临时对象 */
export function emphasizedEdgeStyle(emphasized: boolean): React.CSSProperties {
  return emphasized ? EMPHASIZED_EDGE_STYLE : EMPTY_EDGE_STYLE;
}

export function withEmphasisClass(base: string, emphasized: boolean): string {
  return emphasized ? `${base} mm-edge-emphasized` : base;
}

export function withTreeEdgeStateClasses(
  base: string,
  emphasized: boolean,
  dimmedBySpotlight: boolean,
): string {
  let next = emphasized ? `${base} mm-edge-emphasized` : base;
  if (dimmedBySpotlight) {
    next = `${next} mm-edge-spotlight-dimmed`;
  }
  return next;
}

export function buildTreeEdgeInlineStyle(params: {
  resolvedStrokeWidth: number;
  hasTargetDepth: boolean;
  emphasized: boolean;
  dimmedBySpotlight: boolean;
  style?: React.CSSProperties;
  defaultOpacity?: number;
  includeLineJoin?: boolean;
}): React.CSSProperties {
  const {
    resolvedStrokeWidth,
    hasTargetDepth,
    emphasized,
    dimmedBySpotlight,
    style,
    defaultOpacity,
    includeLineJoin = true,
  } = params;

  const styleStrokeWidth = style?.strokeWidth;
  const usesHoverCssVar =
    typeof styleStrokeWidth === 'string' &&
    styleStrokeWidth.startsWith('var(--mm-hover-stroke-width');

  const finalStrokeWidth: React.CSSProperties['strokeWidth'] = hasTargetDepth
    ? !emphasized && usesHoverCssVar
      ? `var(--mm-hover-stroke-width, ${resolvedStrokeWidth}px)`
      : resolvedStrokeWidth
    : emphasized
      ? resolvedStrokeWidth
      : (styleStrokeWidth ?? resolvedStrokeWidth);

  return {
    ...(defaultOpacity !== undefined ? { opacity: defaultOpacity } : {}),
    stroke: 'var(--mm-edge)',
    strokeLinecap: 'round',
    ...(includeLineJoin ? { strokeLinejoin: 'round' as const } : {}),
    fill: 'none',
    ...style,
    ...emphasizedEdgeStyle(emphasized),
    strokeWidth: finalStrokeWidth,
    ...(dimmedBySpotlight ? { opacity: SPOTLIGHT_DIMMED_EDGE_OPACITY } : {}),
  };
}
