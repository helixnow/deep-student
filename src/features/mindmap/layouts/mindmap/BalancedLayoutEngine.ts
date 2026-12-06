/**
 * 平衡布局引擎
 * 
 * 根节点居中，子节点左右分布的平衡布局
 */

import type React from 'react';
import type { Node, Edge } from '@xyflow/react';
import type { MindMapNode, LayoutConfig, LayoutResult, NodeStyle } from '../../types';
import type { LayoutCategory, LayoutDirection } from '../../registry/types';
import type { LayoutBoundsWithMeta } from '../../registry/types';
import { DEFAULT_LAYOUT_CONFIG } from '../../constants';
import { getDepthHorizontalGap, getDepthVerticalGap } from '../../constants/layout';
import {
  applySpacingTierToConfig,
  calculateSubtreeHeight,
  calculateNodeWidth,
  calculateNodeHeight,
  calculatePlacedNodesBounds,
  resolveSubtreeOverlaps,
  recenterParents,
  normalizeLayoutRoot,
} from '../../utils/layout/helpers';
import { isTreeDepthExceeded } from '../../utils/layout/countDescendants';
import { compactSiblingSubtrees, isCompactionEnabled } from '../../utils/layout/compactTree';
import { BaseLayoutEngine, MAX_TREE_DEPTH } from '../base/LayoutEngine';
import { FishboneEdge } from '../fishbone/FishboneLayoutEngine';
import { composeMixedSubtreeLayout } from '../mixedSubtreeComposer';
import './TreeLayoutEngine';
import '../logic/LogicTreeLayoutEngine';

/** 节点数据类型 */
interface BalancedNodeData extends Record<string, unknown> {
  label: string;
  note?: string;
  isRoot: boolean;
  level: number;
  collapsed: boolean;
  completed: boolean;
  hasChildren: boolean;
  childCount: number;
  nodeId: string;
  side: 'left' | 'right' | 'center';
  style?: NodeStyle;
  sourcePosition?: 'left' | 'right' | 'top' | 'bottom' | 'both';
  targetPosition?: 'left' | 'right' | 'top' | 'bottom';
}

/**
 * 平衡布局引擎
 * 
 * 将思维导图节点按照左右平衡的方式进行布局，
 * 根节点居中，子节点根据子树大小自动分配到左侧或右侧
 */
export class BalancedLayoutEngine extends BaseLayoutEngine {
  readonly id = 'balanced';
  readonly name = 'layouts.balanced';
  readonly nameEn = 'layouts.balanced';
  readonly description = 'layouts.balancedDesc';
  readonly category: LayoutCategory = 'mindmap';
  readonly directions: LayoutDirection[] = ['both'];
  readonly defaultDirection: LayoutDirection = 'both';
  readonly customEdgeTypes: Record<string, React.ComponentType<any>> = {
    fishbone: FishboneEdge,
  };

  /**
   * 按子树视觉高度与粘性侧锚定（preferredSide）分配左右
   *
   * 1. 若一级子节点显式指定 `preferredSide === 'left' | 'right'`，严格尊重其锚定侧并先行累计侧高度，
   *    彻底消除其他分支增删节点导致的左右侧跳变；
   * 2. 未指定 `preferredSide` 的自由子节点按视觉高度降序贪心补充到当前累计高度较矮的一侧；
   * 3. 分配完成后恢复子节点在文档中的原始顺序。
   */
  private distributeChildren(
    children: MindMapNode[],
    config: LayoutConfig
  ): { left: MindMapNode[]; right: MindMapNode[] } {
    if (children.length === 0) {
      return { left: [], right: [] };
    }

    const childrenWithHeight = children.map((child, originalIndex) => ({
      node: child,
      height: calculateSubtreeHeight(child, config, false, 1),
      originalIndex,
    }));

    const leftIndices: number[] = [];
    const rightIndices: number[] = [];
    let leftHeight = 0;
    let rightHeight = 0;
    const unpinned: typeof childrenWithHeight = [];

    // 第一阶段：先行固定显式设置 preferredSide 的粘性分支
    for (let i = 0; i < childrenWithHeight.length; i++) {
      const item = childrenWithHeight[i];
      if (item.node.preferredSide === 'left') {
        const gap = leftIndices.length > 0 ? config.verticalGap : 0;
        leftIndices.push(item.originalIndex);
        leftHeight += item.height + gap;
      } else if (item.node.preferredSide === 'right') {
        const gap = rightIndices.length > 0 ? config.verticalGap : 0;
        rightIndices.push(item.originalIndex);
        rightHeight += item.height + gap;
      } else {
        unpinned.push(item);
      }
    }

    // 第二阶段：未锚定分支按视觉高度降序贪心填充较矮一侧
    const sorted = [...unpinned].sort((a, b) => b.height - a.height);
    for (const item of sorted) {
      const placeRight =
        rightHeight < leftHeight ||
        (rightHeight === leftHeight && rightIndices.length <= leftIndices.length);
      if (placeRight) {
        const gap = rightIndices.length > 0 ? config.verticalGap : 0;
        rightIndices.push(item.originalIndex);
        rightHeight += item.height + gap;
      } else {
        const gap = leftIndices.length > 0 ? config.verticalGap : 0;
        leftIndices.push(item.originalIndex);
        leftHeight += item.height + gap;
      }
    }

    // 恢复原始顺序，保持用户创建的子节点排列
    leftIndices.sort((a, b) => a - b);
    rightIndices.sort((a, b) => a - b);

    return {
      left: leftIndices.map(i => children[i]),
      right: rightIndices.map(i => children[i]),
    };
  }

  /**
   * 计算平衡布局
   * @param root 根节点
   * @param config 布局配置
   * @param _direction 布局方向（平衡布局始终使用 'both'）
   * @returns 布局结果
   */
  calculate(
    root: MindMapNode,
    config: LayoutConfig = DEFAULT_LAYOUT_CONFIG,
    _direction: LayoutDirection = this.defaultDirection
  ): LayoutResult {
    // 入口防御：children 缺失时补空数组，并按 spacingTier 缩放间距
    root = normalizeLayoutRoot(root);
    config = applySpacingTierToConfig(config);

    const mixedResult = composeMixedSubtreeLayout({
      root,
      config,
      defaultBranchSide: 'right',
      runHostLayout: (proxyRoot, macroConfig) => this.calculateCore(proxyRoot, macroConfig),
    });
    if (mixedResult) {
      return mixedResult;
    }

    return this.calculateCore(root, config);
  }

  private calculateCore(
    root: MindMapNode,
    config: LayoutConfig
  ): LayoutResult {
    const nodes: Node<BalancedNodeData>[] = [];
    const edges: Edge[] = [];
    // 深度超限截断标记（随 bounds 返回，供上层提示；折叠深树由 countDescendants 缓存 O(1) 兜底检测）
    let truncated = isTreeDepthExceeded(root);

    // 根节点
    const rootWidth = calculateNodeWidth(root, config, true);
    const rootHeight = calculateNodeHeight(root, true, config);

    nodes.push({
      id: root.id,
      type: 'rootNode',
      position: { x: 0, y: 0 },
      width: rootWidth,
      height: rootHeight,
      data: {
        label: root.text || '',
        note: root.note,
        refs: root.refs,
        isRoot: true,
        level: 0,
        collapsed: false,
        completed: !!root.completed,
        hasChildren: root.children.length > 0,
        childCount: this.countAllDescendants(root),
        nodeId: root.id,
        side: 'center',
        style: root.style,
        blankedRanges: root.blankedRanges,
        sourcePosition: 'both', // 根节点需要左右都有 Handle
      },
    });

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

    // 分配左右子节点（基于视觉高度）
    const { left, right } = this.distributeChildren(root.children, config);

    /**
     * 布局一侧的子树
     */
    const layoutSide = (
      children: MindMapNode[],
      side: 'left' | 'right',
      startX: number
    ) => {
      if (children.length === 0) return;

      // 计算子树高度（一级节点绝对层级为 1；根级兄弟距 scale(0)=1 不收敛）
      const subtreeHeights = children.map(child =>
        calculateSubtreeHeight(child, config, false, 1)
      );
      const totalHeight = subtreeHeights.reduce(
        (sum, h, i) => sum + h + (i > 0 ? config.verticalGap : 0),
        0
      );

      // 起始 Y 位置
      let currentY = rootHeight / 2 - totalHeight / 2;

      children.forEach((child, index) => {
        layoutSubtree(child, startX, currentY, 1, root.id, side);
        currentY += subtreeHeights[index] + config.verticalGap;
      });
    };

    /**
     * 递归布局子树
     * ★ P0 修复：添加深度限制检查
     */
    /**
     * 递归布局子树
     * @param x 右侧分支为左边缘；左侧分支为右边缘锚点（同 TreeLayoutEngine 的向左语义）
     */
    const layoutSubtree = (
      node: MindMapNode,
      x: number,
      y: number,
      level: number,
      parentId: string,
      side: 'left' | 'right'
    ): number => {
      // 深度限制检查
      if (level > MAX_TREE_DEPTH) {
        console.warn(`[BalancedLayoutEngine] Layout depth exceeds limit (${MAX_TREE_DEPTH})`);
        truncated = true;
        return config.nodeHeight;
      }
      
      const hasChildren = node.children && node.children.length > 0;
      const nodeWidth = calculateNodeWidth(node, config);
      const nodeHeight = calculateNodeHeight(node, false, config);
      // 左侧：x 是右边缘锚点，实际左边缘 = x - ownWidth（宽窄兄弟各自独立，避免共用 children[0] 宽度）
      const nodeX = side === 'left' ? x - nodeWidth : x;

      // 根据分支位置设置 Handle 位置
      // 左侧分支：target 在右边（连接根节点），source 在左边（连接子节点）
      // 右侧分支：target 在左边（连接根节点），source 在右边（连接子节点）
      const sourcePosition = side === 'left' ? 'left' : 'right';
      const targetPosition = side === 'left' ? 'right' : 'left';

      nodes.push({
        id: node.id,
        type: 'branchNode',
        position: { x: nodeX, y },
        width: nodeWidth,
        height: nodeHeight,
        data: {
          label: node.text || '',
          note: node.note,
          refs: node.refs,
          isRoot: false,
          level,
          collapsed: !!node.collapsed,
          completed: !!node.completed,
          // 折叠节点也要保留 hasChildren=true，展开按钮/子数徽章依赖它（与 Tree/OrgChart 语义一致）
          hasChildren,
          childCount: this.countAllDescendants(node),
          nodeId: node.id,
          side,
          style: node.style,
          blankedRanges: node.blankedRanges,
          sourcePosition,
          targetPosition,
        },
      });

      // 如果父节点是根节点，需要指定 sourceHandle（根节点有左右两个 Handle）
      const isConnectingToRoot = parentId === root.id;
      edges.push({
        id: `e-${parentId}-${node.id}`,
        source: parentId,
        target: node.id,
        type: 'curved',
        sourceHandle: isConnectingToRoot ? side : undefined,
      });

      if (!hasChildren || node.collapsed) {
        return nodeHeight;
      }

      // 层距/兄弟距随本节点层级收敛（level >= 1，一级节点的子代起开始收紧）
      const levelGap = getDepthHorizontalGap(config, level);
      const siblingGap = getDepthVerticalGap(config, level);

      // 右侧：子节点左边缘；左侧：子节点右边缘锚点（各子节点再按自身宽度回退）
      const childX =
        side === 'right'
          ? nodeX + nodeWidth + levelGap
          : nodeX - levelGap;

      const subtreeHeights = node.children!.map(child =>
        calculateSubtreeHeight(child, config, false, level + 1)
      );
      const totalHeight = subtreeHeights.reduce(
        (sum, h, i) => sum + h + (i > 0 ? siblingGap : 0),
        0
      );

      let currentY = y + nodeHeight / 2 - totalHeight / 2;

      node.children!.forEach((child, index) => {
        layoutSubtree(child, childX, currentY, level + 1, node.id, side);
        currentY += subtreeHeights[index] + siblingGap;
      });

      return Math.max(nodeHeight, totalHeight);
    };

    // 布局左侧：传入右边缘锚点（根左边缘 0 - gap），各子节点按自身宽度定位
    // 根到一级为 scale(0)=1，层距保持基准 horizontalGap 不收敛
    if (left.length > 0) {
      const leftAnchorX = -config.horizontalGap;
      layoutSide(left, 'left', leftAnchorX);
    }

    // 布局右侧
    if (right.length > 0) {
      const rightX = rootWidth + config.horizontalGap;
      layoutSide(right, 'right', rightX);
    }

    const nodesById = new Map(nodes.map(node => [node.id, node]));
    // 基于实测高度的子树碰撞消除
    resolveSubtreeOverlaps(root, nodesById, config, true);
    recenterParents(root, nodesById, config, true);
    // 轮廓紧凑（须在 resolve/recenter 之后）：按子树实际轮廓上提同侧兄弟，
    // 减少「深窄子树旁的大片空白」；左右分支分组独立，不产生新重叠
    if (isCompactionEnabled(config)) {
      compactSiblingSubtrees(root, nodesById, config, true);
    }

    // 直接从已布局节点的最终坐标与自身尺寸单趟计算边界
    const bounds: LayoutBoundsWithMeta = {
      ...calculatePlacedNodesBounds(nodes),
      ...(truncated ? { truncated: true } : {}),
    };

    return { nodes, edges, bounds };
  }
}
