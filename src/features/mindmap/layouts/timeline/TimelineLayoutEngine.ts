/**
 * 时间轴布局引擎
 *
 * 横向时间轴：根节点在最左侧，一级节点（时间节点）沿水平主轴从左到右排列，
 * 二级及更深的节点在各自时间节点下方以缩进列表的形式垂直堆叠，
 * 使用直角折线（orgchart 边）连接。
 *
 * 水平时间轴结构。
 *
 * ## 深度间距收敛豁免
 *
 * 本引擎不应用 depthGapScaling：时间轴的深层节点是「缩进列表」形态，
 * 层级由固定缩进（TIMELINE_CHILD_INDENT）表达，兄弟距在所有深度保持
 * 同一 siblingGap 才能维持列表的均匀行距；
 * 主轴一级节点本就处于 scale(0)=1 档，收敛对其无影响。
 */

import type { Node, Edge } from '@xyflow/react';
import type { MindMapNode, LayoutConfig, LayoutResult, NodeStyle } from '../../types';
import type { LayoutCategory, LayoutDirection, LayoutBoundsWithMeta } from '../../registry/types';
import { BaseLayoutEngine, MAX_TREE_DEPTH } from '../base/LayoutEngine';
import { DEFAULT_LAYOUT_CONFIG } from '../../constants';
import { getSiblingGap, getLevelGap } from '../../constants/layout';
import {
  calculateNodeWidth,
  calculateNodeHeight,
  calculatePlacedNodesBounds,
  normalizeLayoutRoot,
} from '../../utils/layout/helpers';
import { isTreeDepthExceeded } from '../../utils/layout/countDescendants';

/** 时间轴节点数据类型 */
interface TimelineNodeData extends Record<string, unknown> {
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
  sourcePosition?: 'left' | 'right' | 'top' | 'bottom' | 'both';
  targetPosition?: 'left' | 'right' | 'top' | 'bottom';
}

/** 二级及更深节点相对父节点的水平缩进（px） */
const TIMELINE_CHILD_INDENT = 24;
const MAX_TIMELINE_CACHE_SLOTS = 8;

interface HangingWidthCacheEntry {
  hangingWidth: number;
  childrenLen: number;
  collapsed: boolean;
}

const hangingWidthCacheSlots = new Map<string, WeakMap<MindMapNode, HangingWidthCacheEntry>>();

function getHangingWidthCacheMap(config: LayoutConfig): WeakMap<MindMapNode, HangingWidthCacheEntry> {
  const key = `${config.nodeMinWidth}|${config.nodeMaxWidth}|${config.unnamedNodeLabel ?? ''}`;
  let map = hangingWidthCacheSlots.get(key);
  if (map) {
    hangingWidthCacheSlots.delete(key);
    hangingWidthCacheSlots.set(key, map);
    return map;
  }
  if (hangingWidthCacheSlots.size >= MAX_TIMELINE_CACHE_SLOTS) {
    const oldest = hangingWidthCacheSlots.keys().next().value;
    if (oldest !== undefined) hangingWidthCacheSlots.delete(oldest);
  }
  map = new WeakMap();
  hangingWidthCacheSlots.set(key, map);
  return map;
}

/**
 * 时间轴布局引擎
 *
 * 一级节点水平铺开构成主轴，深层节点垂直缩进悬挂
 */
export class TimelineLayoutEngine extends BaseLayoutEngine {
  readonly id = 'timeline';
  readonly name = 'layouts.timeline';
  readonly nameEn = 'layouts.timeline';
  readonly description = 'layouts.timelineDesc';
  readonly category: LayoutCategory = 'logic';
  readonly directions: LayoutDirection[] = ['right', 'left'];
  readonly defaultDirection: LayoutDirection = 'right';

  /**
   * 计算悬挂子树占用的水平宽度（带多槽 WeakMap 缓存，与 layoutHanging 单趟回填共享缓存槽）
   */
  calculateHangingWidth(
    node: MindMapNode,
    config: LayoutConfig = DEFAULT_LAYOUT_CONFIG,
    depth: number = 0
  ): number {
    if (depth > MAX_TREE_DEPTH) {
      console.warn(`[TimelineLayoutEngine] calculateHangingWidth depth exceeds limit (${MAX_TREE_DEPTH})`);
      return calculateNodeWidth(node, config);
    }
    const cache = getHangingWidthCacheMap(config);
    const children = node.children;
    const childrenLen = children ? children.length : 0;
    const isCollapsed = !!node.collapsed;
    const cached = cache.get(node);
    if (
      cached !== undefined &&
      cached.childrenLen === childrenLen &&
      cached.collapsed === isCollapsed
    ) {
      return cached.hangingWidth;
    }

    const nodeWidth = calculateNodeWidth(node, config);
    let hangingWidth = nodeWidth;
    if (children && childrenLen > 0 && !isCollapsed) {
      let maxChildWidth = 0;
      for (let i = 0; i < childrenLen; i++) {
        const w = this.calculateHangingWidth(children[i], config, depth + 1);
        if (w > maxChildWidth) maxChildWidth = w;
      }
      hangingWidth = Math.max(nodeWidth, TIMELINE_CHILD_INDENT + maxChildWidth);
    }
    cache.set(node, { hangingWidth, childrenLen, collapsed: isCollapsed });
    return hangingWidth;
  }

  /**
   * 计算时间轴布局
   * @param root 根节点
   * @param config 布局配置
   * @param direction 布局方向（支持 'right' 向右主轴与 'left' 向左镜像主轴）
   */
  calculate(
    root: MindMapNode,
    config: LayoutConfig = DEFAULT_LAYOUT_CONFIG,
    direction: LayoutDirection = this.defaultDirection
  ): LayoutResult {
    // 入口防御：children 缺失时补空数组
    root = normalizeLayoutRoot(root);
    const validDirection = this.getValidDirection(direction) as 'right' | 'left';
    const isLeft = validDirection === 'left';
    const nodes: Node<TimelineNodeData>[] = [];
    const edges: Edge[] = [];
    const siblingGap = getSiblingGap(config);
    const levelGap = getLevelGap(config);
    const hangingWidthCache = getHangingWidthCacheMap(config);
    // 深度超限截断标记（随 bounds 返回，供上层提示；折叠深树由 countDescendants 缓存 O(1) 兜底检测）
    let truncated = isTreeDepthExceeded(root);

    const pushNode = (
      node: MindMapNode,
      x: number,
      y: number,
      width: number,
      height: number,
      level: number,
      sourcePosition: TimelineNodeData['sourcePosition'],
      targetPosition: TimelineNodeData['targetPosition']
    ) => {
      const isRootNode = level === 0;
      const hasChildren = !!node.children && node.children.length > 0;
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
          collapsed: !!node.collapsed,
          completed: !!node.completed,
          hasChildren,
          childCount: this.countAllDescendants(node),
          nodeId: node.id,
          style: node.style,
          blankedRanges: node.blankedRanges,
          ...(isRootNode ? {} : { side: validDirection }),
          sourcePosition,
          targetPosition: isRootNode ? undefined : targetPosition,
        },
      });
    };

    /**
     * 单趟递归布局悬挂子树（level >= 2 的缩进列表），同步返回子树垂直高度与水平悬挂宽度，
     * 并将子树悬挂宽度写入 WeakMap 缓存，彻底消除二次 calculateHangingWidth 遍历。
     * - 向右模式：anchorX 为当前节点左边缘，子级按 `anchorX + TIMELINE_CHILD_INDENT` 右缩进；
     * - 向左镜像模式：anchorX 为当前节点右边缘，节点坐标 `anchorX - nodeWidth`，子级按 `anchorX - TIMELINE_CHILD_INDENT` 左向镜像缩进。
     */
    const layoutHanging = (
      node: MindMapNode,
      anchorX: number,
      y: number,
      level: number,
      parentId: string
    ): { height: number; hangingWidth: number } => {
      if (level > MAX_TREE_DEPTH) {
        console.warn(`[TimelineLayoutEngine] Layout depth exceeds limit (${MAX_TREE_DEPTH})`);
        truncated = true;
        return {
          height: config.nodeHeight,
          hangingWidth: calculateNodeWidth(node, config),
        };
      }

      const nodeWidth = calculateNodeWidth(node, config);
      const nodeHeight = calculateNodeHeight(node, false, config);
      const nodeX = isLeft ? anchorX - nodeWidth : anchorX;
      pushNode(node, nodeX, y, nodeWidth, nodeHeight, level, 'bottom', 'top');
      edges.push({
        id: `e-${parentId}-${node.id}`,
        source: parentId,
        target: node.id,
        type: 'orgchart',
        data: {
          direction: 'down',
          railOffset: siblingGap / 2,
        },
      });

      const children = node.children;
      const childrenLen = children ? children.length : 0;
      const isCollapsed = !!node.collapsed;
      if (!children || childrenLen === 0 || isCollapsed) {
        hangingWidthCache.set(node, {
          hangingWidth: nodeWidth,
          childrenLen,
          collapsed: isCollapsed,
        });
        return { height: nodeHeight, hangingWidth: nodeWidth };
      }

      let currentY = y + nodeHeight + siblingGap;
      let maxChildWidth = 0;
      const nextChildAnchorX = isLeft
        ? anchorX - TIMELINE_CHILD_INDENT
        : anchorX + TIMELINE_CHILD_INDENT;
      for (let i = 0; i < childrenLen; i++) {
        const childRes = layoutHanging(
          children[i],
          nextChildAnchorX,
          currentY,
          level + 1,
          node.id
        );
        currentY += childRes.height + siblingGap;
        if (childRes.hangingWidth > maxChildWidth) {
          maxChildWidth = childRes.hangingWidth;
        }
      }
      const hangingWidth = Math.max(nodeWidth, TIMELINE_CHILD_INDENT + maxChildWidth);
      hangingWidthCache.set(node, {
        hangingWidth,
        childrenLen,
        collapsed: isCollapsed,
      });
      // 最后一个子树之后多加了一个 siblingGap，扣回
      return { height: currentY - siblingGap - y, hangingWidth };
    };

    // 根节点
    const rootWidth = calculateNodeWidth(root, config, true);
    const rootHeight = calculateNodeHeight(root, true, config);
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

    // 一级节点：沿主轴水平排列（向右递增或向左镜像递减），节点中心对齐根节点中心
    let currentX = isLeft ? -levelGap : rootWidth + levelGap;
    for (let i = 0; i < root.children.length; i++) {
      const entry = root.children[i];
      const entryWidth = calculateNodeWidth(entry, config);
      const entryHeight = calculateNodeHeight(entry, false, config);
      const entryY = rootHeight / 2 - entryHeight / 2;
      const entryX = isLeft ? currentX - entryWidth : currentX;

      pushNode(
        entry,
        entryX,
        entryY,
        entryWidth,
        entryHeight,
        1,
        'bottom',
        isLeft ? 'right' : 'left'
      );
      edges.push({
        id: `e-${root.id}-${entry.id}`,
        source: root.id,
        target: entry.id,
        type: 'orgchart',
        data: {
          direction: validDirection,
          railOffset: levelGap / 2,
        },
      });

      let slotWidth = entryWidth;
      // 悬挂后代：从时间节点正下方开始垂直堆叠，同时在单趟递归中汇聚最大悬挂宽度
      if (entry.children && entry.children.length > 0 && !entry.collapsed) {
        let currentY = entryY + entryHeight + siblingGap;
        let maxChildWidth = 0;
        const childAnchorX = isLeft
          ? currentX - TIMELINE_CHILD_INDENT
          : currentX + TIMELINE_CHILD_INDENT;
        for (let j = 0; j < entry.children.length; j++) {
          const childRes = layoutHanging(
            entry.children[j],
            childAnchorX,
            currentY,
            2,
            entry.id
          );
          currentY += childRes.height + siblingGap;
          if (childRes.hangingWidth > maxChildWidth) {
            maxChildWidth = childRes.hangingWidth;
          }
        }
        slotWidth = Math.max(entryWidth, TIMELINE_CHILD_INDENT + maxChildWidth);
      }
      hangingWidthCache.set(entry, {
        hangingWidth: slotWidth,
        childrenLen: entry.children ? entry.children.length : 0,
        collapsed: !!entry.collapsed,
      });

      if (isLeft) {
        currentX -= slotWidth + siblingGap;
      } else {
        currentX += slotWidth + siblingGap;
      }
    }

    // 直接从已布局节点的最终坐标与自身尺寸单趟计算边界
    const bounds: LayoutBoundsWithMeta = {
      ...calculatePlacedNodesBounds(nodes),
      ...(truncated ? { truncated: true } : {}),
    };

    return { nodes, edges, bounds };
  }
}
