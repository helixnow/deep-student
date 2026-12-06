/**
 * 组织结构图专用边组件
 *
 * 支持两种模式：
 * 1. 从父节点到连接器节点的主干线（垂直或水平）
 * 2. 从连接器节点到子节点的分支线（L形或带圆角）
 */

import React from 'react';
import { BaseEdge, type EdgeProps } from '@xyflow/react';
import {
  buildTreeEdgeInlineStyle,
  getEdgeEmphasis,
  getEdgeSpotlightDimmed,
  resolveTaperedStrokeWidth,
  withTreeEdgeStateClasses,
  type TreeEdgeVisualData,
} from './edgeEmphasis';
import './edges.css';

interface OrgChartEdgeData extends TreeEdgeVisualData {
  /** 边类型: trunk=主干线, branch=分支线 */
  edgeMode?: 'trunk' | 'branch';
  /** 布局方向 */
  direction?: 'up' | 'down' | 'left' | 'right';
  /** 从 source handle 到 rail（分叉轨道）的固定偏移量，确保同父兄弟节点的 rail 对齐 */
  railOffset?: number;
}

/**
 * 计算主干线路径（父节点到连接器）
 * 强制画直线（垂直或水平）
 */
function getTrunkPath(
  sourceX: number,
  sourceY: number,
  targetX: number,
  targetY: number,
  direction: string
): string {
  const isVertical = direction === 'up' || direction === 'down';

  if (isVertical) {
    // 垂直布局：画垂直线（使用 sourceX）
    return `M ${sourceX} ${sourceY} L ${sourceX} ${targetY}`;
  } else {
    // 水平布局：画水平线（使用 sourceY）
    return `M ${sourceX} ${sourceY} L ${targetX} ${sourceY}`;
  }
}

/**
 * 计算分支线路径（父节点到子节点）
 *
 * 使用 3 段阶梯形路径（trunk -> rail -> drop）。
 * - 分叉处（trunk -> rail，多条边共享）：直角，确保重叠处平整
 * - 非分叉处（rail -> drop，各自独立）：圆角，视觉更柔和
 *
 * 垂直布局 (up/down)：竖直 -> 水平 -> 竖直
 * 水平布局 (left/right)：水平 -> 竖直 -> 水平
 */
function getBranchPath(
  sourceX: number,
  sourceY: number,
  targetX: number,
  targetY: number,
  direction: string,
  railOffset?: number,
  cornerRadius: number = 6
): string {
  const isVertical = direction === 'up' || direction === 'down';

  // 完全对齐时直接画直线
  if (isVertical && Math.abs(targetX - sourceX) < 1) {
    return `M ${sourceX} ${sourceY} L ${targetX} ${targetY}`;
  }
  if (!isVertical && Math.abs(targetY - sourceY) < 1) {
    return `M ${sourceX} ${sourceY} L ${targetX} ${targetY}`;
  }

  if (isVertical) {
    // 垂直布局（up/down）
    const goingDown = targetY > sourceY;
    const midY = railOffset != null
      ? sourceY + (goingDown ? railOffset : -railOffset)
      : (sourceY + targetY) / 2;
    const goingRight = targetX > sourceX;

    const railLen = Math.abs(targetX - sourceX);
    const dropLen = Math.abs(targetY - midY);
    const r = Math.max(0, Math.min(cornerRadius, railLen / 2, dropLen / 2));

    if (r < 1) {
      return `M ${sourceX} ${sourceY} L ${sourceX} ${midY} L ${targetX} ${midY} L ${targetX} ${targetY}`;
    }

    const c2dx = goingRight ? -r : r;
    const c2dy = goingDown ? r : -r;

    return `M ${sourceX} ${sourceY}
            L ${sourceX} ${midY}
            L ${targetX + c2dx} ${midY}
            Q ${targetX} ${midY} ${targetX} ${midY + c2dy}
            L ${targetX} ${targetY}`;
  } else {
    // 水平布局（left/right）
    const goingRight = targetX > sourceX;
    const midX = railOffset != null
      ? sourceX + (goingRight ? railOffset : -railOffset)
      : (sourceX + targetX) / 2;
    const goingDown = targetY > sourceY;

    const railLen = Math.abs(targetY - sourceY);
    const branchLen = Math.abs(targetX - midX);
    const r = Math.max(0, Math.min(cornerRadius, railLen / 2, branchLen / 2));

    if (r < 1) {
      return `M ${sourceX} ${sourceY} L ${midX} ${sourceY} L ${midX} ${targetY} L ${targetX} ${targetY}`;
    }

    const c2dy = goingDown ? -r : r;
    const c2dx = goingRight ? r : -r;

    return `M ${sourceX} ${sourceY}
            L ${midX} ${sourceY}
            L ${midX} ${targetY + c2dy}
            Q ${midX} ${targetY} ${midX + c2dx} ${targetY}
            L ${targetX} ${targetY}`;
  }
}

function renderOrgChartEdge(
  {
    sourceX,
    sourceY,
    targetX,
    targetY,
    id,
    data,
    markerEnd,
    markerStart,
    style,
  }: EdgeProps,
  defaultDirection: 'down' | 'right',
): React.ReactElement {
  const edgeData = data as OrgChartEdgeData | undefined;
  const edgeMode = edgeData?.edgeMode || 'branch';
  const direction = edgeData?.direction || defaultDirection;
  const railOffset = edgeData?.railOffset;

  const edgePath =
    edgeMode === 'trunk'
      ? getTrunkPath(sourceX, sourceY, targetX, targetY, direction)
      : getBranchPath(sourceX, sourceY, targetX, targetY, direction, railOffset);

  const emphasized = getEdgeEmphasis(data);
  const dimmedBySpotlight = getEdgeSpotlightDimmed(data);
  const hasTargetDepth =
    typeof edgeData?.targetDepth === 'number' && Number.isFinite(edgeData.targetDepth);
  const numericStyleWidth =
    typeof style?.strokeWidth === 'number' && Number.isFinite(style.strokeWidth)
      ? style.strokeWidth
      : undefined;
  const resolvedStrokeWidth = resolveTaperedStrokeWidth({
    baseWidth: numericStyleWidth ?? 1.5,
    targetDepth: edgeData?.targetDepth,
    tapered: edgeData?.tapered,
    emphasized,
  });

  return (
    <BaseEdge
      id={id}
      path={edgePath}
      markerEnd={markerEnd}
      markerStart={markerStart}
      interactionWidth={0}
      className={withTreeEdgeStateClasses(
        'orgchart-edge mm-tree-edge',
        emphasized,
        dimmedBySpotlight,
      )}
      style={buildTreeEdgeInlineStyle({
        resolvedStrokeWidth,
        hasTargetDepth,
        emphasized,
        dimmedBySpotlight,
        style,
      })}
    />
  );
}

const OrgChartEdgeComponent: React.FC<EdgeProps> = (props) =>
  renderOrgChartEdge(props, 'down');

export const OrgChartEdge = React.memo(OrgChartEdgeComponent);
OrgChartEdge.displayName = 'OrgChartEdge';

/**
 * 水平组织结构图专用边
 * 与 OrgChartEdge 相同，默认方向为 right，零临时 data 对象分配
 */
const OrgChartHorizontalEdgeComponent: React.FC<EdgeProps> = (props) =>
  renderOrgChartEdge(props, 'right');

export const OrgChartHorizontalEdge = React.memo(OrgChartHorizontalEdgeComponent);
OrgChartHorizontalEdge.displayName = 'OrgChartHorizontalEdge';
