/**
 * 因果鱼骨图（Ishikawa / Fishbone）布局引擎
 *
 * 对标主流专业导图的因果分析鱼骨几何结构：
 * - 鱼头（rootNode）位于水平主脊柱起点，支持向右（right）与向左（left）双向镜像延伸；
 * - 一级大骨（root.children）沿水平主脊柱上下交替排布（偶数索引居上翼 top，奇数索引居下翼 bottom），
 *   上下两翼采用独立游标与因果错位步进（stagger），大骨主干按恒定斜率延伸至外端类别标题卡；
 * - 二级子骨沿大骨斜向主干等比阶梯挂载，三级及更深微骨沿水平方向展开；
 * - 复用 WeakMap 节点尺寸与子树高度缓存，单趟 O(N) 解算精确包围盒，天然保证任意深度与长文本零重叠。
 */

import React from 'react';
import { BaseEdge, type Edge, type EdgeProps, type Node } from '@xyflow/react';
import type { LayoutConfig, LayoutResult, MindMapNode, NodeStyle } from '../../types';
import type { LayoutBoundsWithMeta, LayoutCategory, LayoutDirection } from '../../registry/types';
import { BaseLayoutEngine, MAX_TREE_DEPTH } from '../base/LayoutEngine';
import { DEFAULT_LAYOUT_CONFIG } from '../../constants';
import { depthGapScale, getLevelGap, getSiblingGap } from '../../constants/layout';
import {
  emphasizedEdgeStyle,
  getEdgeEmphasis,
  withEmphasisClass,
} from '../../components/mindmap/edges/edgeEmphasis';
import {
  calculateNodeHeight,
  calculateNodeWidth,
  calculatePlacedNodesBounds,
  calculateSubtreeHeight,
  normalizeLayoutRoot,
} from '../../utils/layout/helpers';
import { isTreeDepthExceeded } from '../../utils/layout/countDescendants';

/** 大骨斜率系数：每偏离主脊柱 1px 垂直距离对应的水平推进量（约 74 度倾角，兼顾斜骨辨识度与横向紧凑性） */
export const FISHBONE_RIB_SLOPE = 0.28;

/** 二级子骨相对斜向大骨主干的水平引出短柄长度（px） */
const SUB_RIB_STEM = 18;

export type FishboneWing = 'top' | 'bottom';
export type FishboneBoneRole = 'main-rib' | 'sub-rib' | 'branch';

export interface FishboneEdgeData extends Record<string, unknown> {
  boneRole: FishboneBoneRole;
  direction: 'right' | 'left';
  wing: FishboneWing;
  /** 一级大骨在水平主脊柱上的交汇点 X 坐标（main-rib 专用） */
  spineJunctionX?: number;
  /** 主脊柱中心 Y 坐标（main-rib 专用） */
  spineY?: number;
  /** 二级子骨在斜向大骨主干上的精确挂载点 X 坐标（sub-rib 专用） */
  ribAttachX?: number;
  /** 一级大骨标题锚点坐标（sub-rib 强调态沿斜骨连续高亮专用） */
  ribHeaderAnchorX?: number;
  ribHeaderAnchorY?: number;
  /** 三级及更深分支阶梯导轨偏移（branch 专用） */
  railOffset?: number;
  emphasized?: boolean;
}

export interface FishboneNodeData extends Record<string, unknown> {
  label: string;
  note?: string;
  isRoot: boolean;
  level: number;
  collapsed: boolean;
  completed: boolean;
  hasChildren: boolean;
  childCount: number;
  nodeId: string;
  style?: NodeStyle;
  side?: 'left' | 'right';
  wing?: FishboneWing;
  branchIndex?: number;
  sourcePosition?: 'left' | 'right' | 'top' | 'bottom' | 'both';
  targetPosition?: 'left' | 'right' | 'top' | 'bottom';
  /** 强制使用盒中心 Handle（防止鱼骨斜肋挂载点因 level >= 2 下划线偏移失准） */
  forceBoxChrome?: boolean;
}

/**
 * 纯函数生成鱼骨图各层级连线的 SVG path `d` 字符串。
 * 同时供画布自定义边组件 FishboneEdge 与纯矢量无 DOM 导出器（exportToPureVectorSvg）共用。
 */
export function buildFishboneEdgePath(
  sourceX: number,
  sourceY: number,
  targetX: number,
  targetY: number,
  data?: Partial<FishboneEdgeData>,
): string {
  const role = data?.boneRole ?? 'branch';

  if (role === 'main-rib') {
    const spineY = typeof data?.spineY === 'number' ? data.spineY : sourceY;
    const junctionX =
      typeof data?.spineJunctionX === 'number'
        ? data.spineJunctionX
        : (sourceX + targetX) / 2;
    return `M ${sourceX} ${spineY} L ${junctionX} ${spineY} L ${targetX} ${targetY}`;
  }

  if (role === 'sub-rib') {
    const attachX =
      typeof data?.ribAttachX === 'number' ? data.ribAttachX : sourceX;
    if (
      data?.emphasized &&
      typeof data.ribHeaderAnchorX === 'number' &&
      typeof data.ribHeaderAnchorY === 'number'
    ) {
      return `M ${data.ribHeaderAnchorX} ${data.ribHeaderAnchorY} L ${attachX} ${targetY} L ${targetX} ${targetY}`;
    }
    return `M ${attachX} ${targetY} L ${targetX} ${targetY}`;
  }

  // 三级及更深微骨：圆角正交阶梯连线
  if (Math.abs(targetY - sourceY) < 1 || Math.abs(targetX - sourceX) < 1) {
    return `M ${sourceX} ${sourceY} L ${targetX} ${targetY}`;
  }

  const goingRight = targetX > sourceX;
  const goingDown = targetY > sourceY;
  const midX =
    typeof data?.railOffset === 'number'
      ? sourceX + (goingRight ? data.railOffset : -data.railOffset)
      : (sourceX + targetX) / 2;

  const railLen = Math.abs(targetY - sourceY);
  const branchLen = Math.abs(targetX - midX);
  const r = Math.max(0, Math.min(5, railLen / 2, branchLen / 2));

  if (r < 1) {
    return `M ${sourceX} ${sourceY} L ${midX} ${sourceY} L ${midX} ${targetY} L ${targetX} ${targetY}`;
  }

  const dx = goingRight ? r : -r;
  const dy = goingDown ? -r : r;
  return `M ${sourceX} ${sourceY} L ${midX} ${sourceY} L ${midX} ${targetY + dy} Q ${midX} ${targetY} ${midX + dx} ${targetY} L ${targetX} ${targetY}`;
}

const FishboneEdgeComponent: React.FC<EdgeProps> = ({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  data,
  markerStart,
  markerEnd,
  style,
}) => {
  const edgeData = data as FishboneEdgeData | undefined;
  const emphasized = getEdgeEmphasis(data);
  const isMainRib = edgeData?.boneRole === 'main-rib';
  const path = buildFishboneEdgePath(
    sourceX,
    sourceY,
    targetX,
    targetY,
    edgeData ? { ...edgeData, emphasized } : undefined,
  );

  return React.createElement(BaseEdge, {
    id,
    path,
    markerStart,
    markerEnd,
    interactionWidth: 0,
    className: withEmphasisClass('fishbone-edge mm-tree-edge', emphasized),
    style: {
      strokeWidth: isMainRib ? 2 : 1.5,
      stroke: 'var(--mm-edge)',
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      fill: 'none',
      ...style,
      ...emphasizedEdgeStyle(emphasized),
    },
  });
};

export const FishboneEdge = React.memo(FishboneEdgeComponent);
FishboneEdge.displayName = 'FishboneEdge';

/**
 * 因果鱼骨图布局引擎
 */
export class FishboneLayoutEngine extends BaseLayoutEngine {
  readonly id = 'fishbone';
  readonly name = 'layouts.fishbone';
  readonly nameEn = 'layouts.fishbone';
  readonly description = 'layouts.fishboneDesc';
  readonly category: LayoutCategory = 'logic';
  readonly directions: LayoutDirection[] = ['right', 'left'];
  readonly defaultDirection: LayoutDirection = 'right';

  readonly customEdgeTypes: Record<string, React.ComponentType<any>> = {
    fishbone: FishboneEdge,
  };

  calculate(
    root: MindMapNode,
    config: LayoutConfig = DEFAULT_LAYOUT_CONFIG,
    direction: LayoutDirection = this.defaultDirection,
  ): LayoutResult {
    root = normalizeLayoutRoot(root);
    const validDirection = this.getValidDirection(direction) as 'right' | 'left';
    const isLeft = validDirection === 'left';
    const dirSign = isLeft ? -1 : 1;
    const nodeSide: 'left' | 'right' = isLeft ? 'left' : 'right';

    const nodes: Node<FishboneNodeData>[] = [];
    const edges: Edge<FishboneEdgeData>[] = [];

    const baseSiblingGap = getSiblingGap(config);
    const baseLevelGap = getLevelGap(config);
    let truncated = isTreeDepthExceeded(root);

    const pushNode = (
      node: MindMapNode,
      x: number,
      y: number,
      width: number,
      height: number,
      level: number,
      sourcePosition: FishboneNodeData['sourcePosition'],
      targetPosition: FishboneNodeData['targetPosition'],
      wing?: FishboneWing,
      branchIndex?: number,
    ): number => {
      const isRootNode = level === 0;
      const hasChildren = Boolean(node.children && node.children.length > 0);
      const idx = nodes.length;
      nodes.push({
        id: node.id,
        type: isRootNode ? 'rootNode' : 'branchNode',
        position: { x, y },
        width,
        height,
        data: {
          label: node.text || '',
          note: node.note,
          refs: node.refs,
          isRoot: isRootNode,
          level,
          collapsed: Boolean(node.collapsed),
          completed: Boolean(node.completed),
          hasChildren,
          childCount: this.countAllDescendants(node),
          nodeId: node.id,
          style: node.style,
          blankedRanges: node.blankedRanges,
          side: isRootNode ? undefined : nodeSide,
          wing,
          branchIndex,
          sourcePosition,
          targetPosition: isRootNode ? undefined : targetPosition,
          forceBoxChrome: true,
        },
      });
      return idx;
    };

    // 鱼头（根节点）
    const rootWidth = calculateNodeWidth(root, config, true);
    const rootHeight = calculateNodeHeight(root, true, config);
    const spineY = rootHeight / 2;
    pushNode(root, 0, 0, rootWidth, rootHeight, 0, isLeft ? 'left' : 'right', undefined);

    if (root.collapsed || root.children.length === 0) {
      return {
        nodes,
        edges,
        bounds: {
          minX: 0,
          minY: 0,
          maxX: rootWidth,
          maxY: rootHeight,
          width: rootWidth,
          height: rootHeight,
          ...(truncated ? { truncated: true } : {}),
        },
      };
    }

    const spineClearance = Math.max(24, Math.round(baseSiblingGap * 1.25));
    const ribGapX = Math.max(32, Math.round(baseLevelGap * 0.65));
    const bottomStaggerX = Math.round(baseLevelGap * 0.4);
    const subChildGapBase = Math.max(28, Math.round(baseLevelGap * 0.55));

    let topCursorX = isLeft ? -baseLevelGap : rootWidth + baseLevelGap;
    let bottomCursorX = isLeft
      ? -baseLevelGap - bottomStaggerX
      : rootWidth + baseLevelGap + bottomStaggerX;

    /**
     * 在当前大骨局部相对坐标系（spineJunctionX = 0）下递归排布二级及更深子骨，
     * 同步维护局部水平包络 [ribMinRelX, ribMaxRelX]。
     */
    let ribMinRelX = 0;
    let ribMaxRelX = 0;

    const recordRelSpan = (relX: number, width: number) => {
      if (relX < ribMinRelX) ribMinRelX = relX;
      if (relX + width > ribMaxRelX) ribMaxRelX = relX + width;
    };

    const layoutSubBone = (
      node: MindMapNode,
      anchorRelX: number,
      topY: number,
      level: number,
      parentId: string,
      wing: FishboneWing,
      branchIndex: number,
      subRibMeta: { ribAttachRelX: number; headerAnchorRelX: number; headerAnchorY: number } | null,
    ): { height: number; subRibEdgeIdx: number } => {
      if (level > MAX_TREE_DEPTH) {
        console.warn(`[FishboneLayoutEngine] Layout depth exceeds limit (${MAX_TREE_DEPTH})`);
        truncated = true;
        return { height: config.nodeHeight, subRibEdgeIdx: -1 };
      }

      const nodeWidth = calculateNodeWidth(node, config, false);
      const nodeHeight = calculateNodeHeight(node, false, config);
      const hasChildren = Boolean(node.children && node.children.length > 0);
      const isCollapsed = Boolean(node.collapsed);

      const sourcePos: 'left' | 'right' = isLeft ? 'left' : 'right';
      const targetPos: 'left' | 'right' = isLeft ? 'right' : 'left';

      let subtreeHeight = nodeHeight;
      let childrenTotalHeight = 0;
      let childHeights: number[] | null = null;
      const localSiblingGap = baseSiblingGap * depthGapScale(config, level);
      const localLevelGap = subChildGapBase * depthGapScale(config, level);

      if (hasChildren && !isCollapsed) {
        const children = node.children;
        const len = children.length;
        childHeights = new Array<number>(len);
        for (let i = 0; i < len; i++) {
          const ch = calculateSubtreeHeight(children[i], config, false, level + 1, baseSiblingGap);
          childHeights[i] = ch;
          childrenTotalHeight += ch;
          if (i > 0) childrenTotalHeight += localSiblingGap;
        }
        subtreeHeight = Math.max(nodeHeight, childrenTotalHeight);
      }

      const nodeY = topY + (subtreeHeight - nodeHeight) / 2;
      // 二级节点（subRibMeta !== null）需按自身实际中心纵坐标精确贴合斜骨线
      let effectiveAnchorRelX = anchorRelX;
      let effectiveRibAttachRelX = subRibMeta ? subRibMeta.ribAttachRelX : 0;
      if (subRibMeta) {
        const nodeMidY = nodeY + nodeHeight / 2;
        const distFromSpine = Math.abs(nodeMidY - spineY);
        effectiveRibAttachRelX = dirSign * distFromSpine * FISHBONE_RIB_SLOPE;
        effectiveAnchorRelX = effectiveRibAttachRelX + dirSign * SUB_RIB_STEM;
        if (effectiveRibAttachRelX < ribMinRelX) ribMinRelX = effectiveRibAttachRelX;
        if (effectiveRibAttachRelX > ribMaxRelX) ribMaxRelX = effectiveRibAttachRelX;
      }

      const nodeRelX = isLeft ? effectiveAnchorRelX - nodeWidth : effectiveAnchorRelX;
      recordRelSpan(nodeRelX, nodeWidth);
      pushNode(
        node,
        nodeRelX,
        nodeY,
        nodeWidth,
        nodeHeight,
        level,
        sourcePos,
        targetPos,
        wing,
        branchIndex,
      );

      const edgeIdx = edges.length;
      if (subRibMeta) {
        edges.push({
          id: `e-${parentId}-${node.id}`,
          source: parentId,
          target: node.id,
          type: 'fishbone',
          data: {
            boneRole: 'sub-rib',
            direction: validDirection,
            wing,
            ribAttachX: effectiveRibAttachRelX,
            ribHeaderAnchorX: subRibMeta.headerAnchorRelX,
            ribHeaderAnchorY: subRibMeta.headerAnchorY,
          },
        });
      } else {
        const parentGap = subChildGapBase * depthGapScale(config, level - 1);
        edges.push({
          id: `e-${parentId}-${node.id}`,
          source: parentId,
          target: node.id,
          type: 'fishbone',
          data: {
            boneRole: 'branch',
            direction: validDirection,
            wing,
            railOffset: parentGap / 2,
          },
        });
      }

      if (hasChildren && !isCollapsed && childHeights) {
        const maxOuterDist = Math.max(
          Math.abs(topY - spineY),
          Math.abs(topY + subtreeHeight - spineY),
        );
        const ribEnvelopeOffset = maxOuterDist * FISHBONE_RIB_SLOPE + SUB_RIB_STEM;
        const nextAnchorRelX = isLeft
          ? Math.min(nodeRelX - localLevelGap, -ribEnvelopeOffset)
          : Math.max(nodeRelX + nodeWidth + localLevelGap, ribEnvelopeOffset);
        let curChildY = topY + (subtreeHeight - childrenTotalHeight) / 2;
        for (let i = 0; i < node.children.length; i++) {
          layoutSubBone(
            node.children[i],
            nextAnchorRelX,
            curChildY,
            level + 1,
            node.id,
            wing,
            branchIndex,
            null,
          );
          curChildY += childHeights[i] + localSiblingGap;
        }
      }

      return { height: subtreeHeight, subRibEdgeIdx: subRibMeta ? edgeIdx : -1 };
    };

    // 遍历一级大骨，按偶上奇下交替排布
    const mainChildren = root.children;
    for (let i = 0; i < mainChildren.length; i++) {
      const entry = mainChildren[i];
      const wing: FishboneWing = i % 2 === 0 ? 'top' : 'bottom';
      const entryWidth = calculateNodeWidth(entry, config, false);
      const entryHeight = calculateNodeHeight(entry, false, config);
      const hasVisibleChildren = Boolean(
        entry.children && entry.children.length > 0 && !entry.collapsed,
      );

      ribMinRelX = 0;
      ribMaxRelX = 0;
      const ribNodeStartIdx = nodes.length;
      const subRibEdgeIndices: number[] = [];

      const level1Gap = baseSiblingGap * depthGapScale(config, 1);
      let childrenBlockHeight = 0;
      let level2Heights: number[] | null = null;
      if (hasVisibleChildren) {
        const len = entry.children.length;
        level2Heights = new Array<number>(len);
        for (let j = 0; j < len; j++) {
          const h = calculateSubtreeHeight(entry.children[j], config, false, 2, baseSiblingGap);
          level2Heights[j] = h;
          childrenBlockHeight += h;
          if (j > 0) childrenBlockHeight += level1Gap;
        }
      }

      // 计算一级大骨标题卡在外端顶点的 Y 坐标与斜骨端点相对 X
      let entryY: number;
      let blockStartY = 0;
      if (wing === 'top') {
        if (hasVisibleChildren) {
          const blockBottomY = spineY - spineClearance;
          blockStartY = blockBottomY - childrenBlockHeight;
          entryY = blockStartY - level1Gap - entryHeight;
        } else {
          entryY = spineY - spineClearance - entryHeight;
        }
      } else {
        if (hasVisibleChildren) {
          blockStartY = spineY + spineClearance;
          entryY = blockStartY + childrenBlockHeight + level1Gap;
        } else {
          entryY = spineY + spineClearance;
        }
      }

      const entryMidY = entryY + entryHeight / 2;
      const entryDistFromSpine = Math.abs(entryMidY - spineY);
      const ribTipRelX = dirSign * entryDistFromSpine * FISHBONE_RIB_SLOPE;
      const entryRelX = isLeft ? ribTipRelX - entryWidth : ribTipRelX;
      recordRelSpan(entryRelX, entryWidth);

      const entrySourcePos: 'top' | 'bottom' = wing === 'top' ? 'bottom' : 'top';
      const entryTargetPos: 'left' | 'right' = isLeft ? 'right' : 'left';

      pushNode(
        entry,
        entryRelX,
        entryY,
        entryWidth,
        entryHeight,
        1,
        entrySourcePos,
        entryTargetPos,
        wing,
        i,
      );

      const mainRibEdgeIdx = edges.length;
      edges.push({
        id: `e-${root.id}-${entry.id}`,
        source: root.id,
        target: entry.id,
        type: 'fishbone',
        data: {
          boneRole: 'main-rib',
          direction: validDirection,
          wing,
          spineJunctionX: 0,
          spineY,
        },
      });

      if (hasVisibleChildren && level2Heights) {
        let curY = blockStartY;
        for (let j = 0; j < entry.children.length; j++) {
          const res = layoutSubBone(
            entry.children[j],
            0,
            curY,
            2,
            entry.id,
            wing,
            i,
            {
              ribAttachRelX: 0,
              headerAnchorRelX: ribTipRelX,
              headerAnchorY: entryMidY,
            },
          );
          if (res.subRibEdgeIdx >= 0) {
            subRibEdgeIndices.push(res.subRibEdgeIdx);
          }
          curY += level2Heights[j] + level1Gap;
        }
      }

      // 根据当前翼游标与局部包络一次性平移该大骨内所有节点与斜骨挂载点
      let spineJunctionX: number;
      if (!isLeft) {
        const cursor = wing === 'top' ? topCursorX : bottomCursorX;
        spineJunctionX = cursor - ribMinRelX;
        const nextCursor = spineJunctionX + ribMaxRelX + ribGapX;
        if (wing === 'top') topCursorX = nextCursor;
        else bottomCursorX = nextCursor;
      } else {
        const cursor = wing === 'top' ? topCursorX : bottomCursorX;
        spineJunctionX = cursor - ribMaxRelX;
        const nextCursor = spineJunctionX + ribMinRelX - ribGapX;
        if (wing === 'top') topCursorX = nextCursor;
        else bottomCursorX = nextCursor;
      }

      for (let k = ribNodeStartIdx; k < nodes.length; k++) {
        nodes[k].position.x += spineJunctionX;
      }

      const mainRibData = edges[mainRibEdgeIdx].data;
      if (mainRibData) {
        mainRibData.spineJunctionX = spineJunctionX;
      }
      for (let s = 0; s < subRibEdgeIndices.length; s++) {
        const subData = edges[subRibEdgeIndices[s]].data;
        if (subData) {
          subData.ribAttachX = (subData.ribAttachX ?? 0) + spineJunctionX;
          subData.ribHeaderAnchorX = (subData.ribHeaderAnchorX ?? 0) + spineJunctionX;
        }
      }
    }

    const bounds: LayoutBoundsWithMeta = {
      ...calculatePlacedNodesBounds(nodes),
      ...(truncated ? { truncated: true } : {}),
    };

    return { nodes, edges, bounds };
  }
}
