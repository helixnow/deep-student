/**
 * subtreeCulling 单元测试
 *
 * 覆盖：
 * 1. 三态视锥剪枝（Disjoint O(1) 整棵大子树单次跳过、Contained 批量直收零内部 AABB 测试、Intersecting 精确递归）与朴素 O(N) 真值 100% 一致；
 * 2. collapsed 折叠后代自动排除、pinnedIds 无条件保活、overscanPx 外扩缓冲与 WeakMap 缓存命中；
 * 3. 快速框选 queryMarqueeIntersectingNodeIds（正反向拖拽矩形、intersect/contain 双模式）在 5,000 节点下的精度与 O(log N + K) 剪枝验证。
 */

import { describe, expect, it } from 'vitest';
import type { MindMapNode } from '../../../types';
import { DEFAULT_LAYOUT_CONFIG } from '../../../constants';
import { BalancedLayoutEngine } from '../../../layouts/mindmap/BalancedLayoutEngine';
import { TreeLayoutEngine } from '../../../layouts/mindmap/TreeLayoutEngine';
import {
  buildSubtreeSpatialIndex,
  computeExtendedEdgeAABB,
  normalizeRectToAABB,
  queryCrossViewportEdgeVisibility,
  queryMarqueeIntersectingNodeIds,
  queryVisibleSubtreeNodeIds,
  viewportTransformToWorldAABB,
  type CullableEdgeLike,
  type CullableLayoutNode,
  type RectInput,
  type SubtreeCullStats,
} from '../subtreeCulling';

const treeEngine = new TreeLayoutEngine();
const balancedEngine = new BalancedLayoutEngine();

function buildLargeClusteredMindMap(branchCount: number, nodesPerBranch: number): MindMapNode {
  let idSeq = 0;
  const root: MindMapNode = {
    id: `n_${idSeq++}`,
    text: '总纲中心节点',
    children: [],
  };

  for (let b = 0; b < branchCount; b++) {
    const branchRoot: MindMapNode = {
      id: `b_${b}_${idSeq++}`,
      text: `第 ${b + 1} 章核心专题分支`,
      children: [],
    };
    const queue: MindMapNode[] = [branchRoot];
    let createdInBranch = 1;
    while (createdInBranch < nodesPerBranch && queue.length > 0) {
      const parent = queue.shift()!;
      const fanout = Math.min(4, nodesPerBranch - createdInBranch);
      for (let k = 0; k < fanout; k++) {
        const child: MindMapNode = {
          id: `b_${b}_c_${idSeq++}`,
          text: `细分知识点卡片 ${b}-${createdInBranch++}`,
          children: [],
        };
        parent.children.push(child);
        queue.push(child);
      }
    }
    root.children.push(branchRoot);
  }

  return root;
}

/** 朴素 O(N) 逐节点线性扫描参考真值（用于校验三态剪枝结果 100% 零误差） */
function bruteForceVisibleSet(
  nodes: readonly CullableLayoutNode[],
  rect: RectInput,
  overscanPx = 0,
  pinnedIds?: ReadonlySet<string>,
): Set<string> {
  const f = normalizeRectToAABB(rect, overscanPx);
  const out = new Set<string>();
  for (const n of nodes) {
    const w = n.measured?.width ?? n.width ?? 100;
    const h = n.measured?.height ?? n.height ?? 36;
    const minX = n.position.x;
    const minY = n.position.y;
    const maxX = minX + w;
    const maxY = minY + h;
    if (maxX >= f.minX && minX <= f.maxX && maxY >= f.minY && minY <= f.maxY) {
      out.add(n.id);
    }
  }
  if (pinnedIds) {
    for (const id of pinnedIds) out.add(id);
  }
  return out;
}

function emptyStats(): SubtreeCullStats {
  return {
    boxTests: 0,
    prunedSubtrees: 0,
    prunedNodes: 0,
    containedSubtrees: 0,
    containedNodes: 0,
  };
}

describe('subtreeCulling BVH engine', () => {
  it('prunes 4,000+ offscreen nodes in O(1) per disjoint branch and matches brute-force O(N) truth across viewports', () => {
    // 10 个大分支 × 每支 500 节点 = 5,001 节点
    const root = buildLargeClusteredMindMap(10, 500);
    const layout = treeEngine.calculate(root, { ...DEFAULT_LAYOUT_CONFIG }, 'right');
    expect(layout.nodes).toHaveLength(5001);

    const index = buildSubtreeSpatialIndex(root, layout.nodes);
    // 重复调用命中 WeakMap，直接返回同一不可变索引对象引用
    expect(buildSubtreeSpatialIndex(root, layout.nodes)).toBe(index);
    expect(index.totalNodes).toBe(5001);

    // 将视口聚焦在第 0 个分支的局部小区域，其余 9 个各含 500 节点的分支完全落在视口外
    const firstBranchSpatial = index.nodeById.get(root.children[0].id)!;
    const localViewport = {
      minX: firstBranchSpatial.subtreeBox.minX,
      minY: firstBranchSpatial.subtreeBox.minY,
      maxX: firstBranchSpatial.subtreeBox.minX + 360,
      maxY: firstBranchSpatial.subtreeBox.minY + 320,
    };

    const stats = emptyStats();
    const pinned = new Set<string>([root.children[9].children[0].id, 'editing_transient_id']);
    const visible = queryVisibleSubtreeNodeIds(index, localViewport, {
      overscanPx: 40,
      pinnedIds: pinned,
      stats,
    });

    const expected = bruteForceVisibleSet(layout.nodes, localViewport, 40, pinned);
    expect(visible).toEqual(expected);

    // 核心复杂度断言：5,001 个节点中至少 4,000 个视口外节点被整棵子树 O(1) 剪枝，总 AABB 比较次数远小于 N
    expect(stats.prunedNodes).toBeGreaterThanOrEqual(4000);
    expect(stats.boxTests).toBeLessThan(600);
  });

  it('bulk-collects fully contained subtrees without per-node AABB checks', () => {
    const root = buildLargeClusteredMindMap(6, 300);
    const layout = balancedEngine.calculate(root, { ...DEFAULT_LAYOUT_CONFIG }, 'both');
    const index = buildSubtreeSpatialIndex(root, layout.nodes);

    // 包裹第 2 个分支整棵子树的视口：该分支内部 300 个节点应走 Contained 批量直收
    const targetBranch = index.nodeById.get(root.children[2].id)!;
    const branchBox = targetBranch.subtreeBox;
    const stats = emptyStats();
    const visible = queryVisibleSubtreeNodeIds(
      index,
      {
        minX: branchBox.minX - 5,
        minY: branchBox.minY - 5,
        maxX: branchBox.maxX + 5,
        maxY: branchBox.maxY + 5,
      },
      { stats },
    );

    const expected = bruteForceVisibleSet(layout.nodes, {
      minX: branchBox.minX - 5,
      minY: branchBox.minY - 5,
      maxX: branchBox.maxX + 5,
      maxY: branchBox.maxY + 5,
    });
    expect(visible).toEqual(expected);
    expect(stats.containedSubtrees).toBeGreaterThanOrEqual(1);
    expect(stats.containedNodes).toBeGreaterThanOrEqual(300);
    // 1,801 节点中总矩形比较次数不超过 150 次
    expect(stats.boxTests).toBeLessThan(150);
  });

  it('ignores collapsed descendants and converts viewport transform accurately', () => {
    const root: MindMapNode = {
      id: 'r',
      text: 'Root',
      children: [
        {
          id: 'c_collapsed',
          text: 'Collapsed Branch',
          collapsed: true,
          children: [{ id: 'hidden_leaf', text: 'Hidden', children: [] }],
        },
        {
          id: 'c_open',
          text: 'Open Branch',
          children: [{ id: 'open_leaf', text: 'Visible Leaf', children: [] }],
        },
      ],
    };
    const layout = treeEngine.calculate(root, { ...DEFAULT_LAYOUT_CONFIG }, 'right');
    const index = buildSubtreeSpatialIndex(root, layout.nodes);

    expect(index.nodeById.has('hidden_leaf')).toBe(false);
    expect(index.nodeById.has('open_leaf')).toBe(true);

    const worldRect = viewportTransformToWorldAABB({ x: -200, y: -100, zoom: 2 }, 800, 600, 20);
    expect(worldRect).toEqual({
      minX: 90,
      minY: 40,
      maxX: 510,
      maxY: 360,
    });
  });

  it('accelerates 5,000-node marquee selection in both intersect and contain modes (including reverse-dragged rects)', () => {
    const root = buildLargeClusteredMindMap(10, 500);
    const layout = treeEngine.calculate(root, { ...DEFAULT_LAYOUT_CONFIG }, 'right');
    const index = buildSubtreeSpatialIndex(root, layout.nodes);

    const branch3 = index.nodeById.get(root.children[3].id)!;
    // 模拟用户从右下往左上反向拖拽拉框（width / height 为负值）
    const reverseDragRect: RectInput = {
      x: branch3.subtreeBox.minX + 420,
      y: branch3.subtreeBox.minY + 260,
      width: -400,
      height: -240,
    };

    const intersectStats = emptyStats();
    const hitIntersect = queryMarqueeIntersectingNodeIds(index, reverseDragRect, {
      mode: 'intersect',
      stats: intersectStats,
    });
    const bruteIntersect = bruteForceVisibleSet(layout.nodes, reverseDragRect, 0);
    expect(new Set(hitIntersect)).toEqual(bruteIntersect);
    expect(intersectStats.prunedNodes).toBeGreaterThanOrEqual(4000);

    // contain 模式：仅完全包裹在选框内的节点命中，必然是 intersect 结果的子集
    const hitContain = queryMarqueeIntersectingNodeIds(index, reverseDragRect, {
      mode: 'contain',
    });
    const norm = normalizeRectToAABB(reverseDragRect, 0);
    const bruteContain = new Set(
      layout.nodes
        .filter((n) => {
          const w = n.width ?? 100;
          const h = n.height ?? 36;
          return (
            n.position.x >= norm.minX &&
            n.position.x + w <= norm.maxX &&
            n.position.y >= norm.minY &&
            n.position.y + h <= norm.maxY
          );
        })
        .map((n) => n.id),
    );
    expect(new Set(hitContain)).toEqual(bruteContain);
    expect(hitContain.length).toBeLessThanOrEqual(hitIntersect.length);
  });

  it('[P1-3] rescues cross-viewport curved AssociationEdges and protruding FishboneEdges whose endpoint boxes lie outside the viewport', () => {
    const nodes: CullableLayoutNode[] = [
      { id: 'src_below', position: { x: 100, y: 900 }, width: 120, height: 40 },
      { id: 'tgt_below', position: { x: 600, y: 900 }, width: 120, height: 40 },
      { id: 'fb_header', position: { x: 700, y: -320 }, width: 120, height: 36 },
      { id: 'fb_sub', position: { x: 640, y: 120 }, width: 110, height: 32 },
    ];
    const nodeById = new Map(nodes.map((n) => [n.id, n]));

    const edges: CullableEdgeLike[] = [
      {
        id: 'assoc_arc',
        source: 'src_below',
        target: 'tgt_below',
        type: 'association',
        data: {
          kind: 'association',
          controlOffset1: { dx: 0, dy: -720 },
          controlOffset2: { dx: 0, dy: -720 },
        },
      },
      {
        id: 'fb_sub_rib',
        source: 'fb_header',
        target: 'fb_sub',
        type: 'fishbone',
        data: {
          boneRole: 'sub-rib',
          direction: 'right',
          ribAttachX: 520,
          ribHeaderAnchorX: 700,
          ribHeaderAnchorY: -302,
        },
      },
    ];

    const viewport: RectInput = { x: 0, y: 0, width: 580, height: 500 };

    expect(computeExtendedEdgeAABB(edges[0], nodes[0], nodes[1]).bulgesBeyondEndpoints).toBe(true);
    expect(computeExtendedEdgeAABB(edges[1], nodes[2], nodes[3]).bulgesBeyondEndpoints).toBe(true);

    const rescued = queryCrossViewportEdgeVisibility(edges, nodeById, viewport, {
      onlyCulledByStandardBox: true,
    });
    expect(rescued.edges.map((e) => e.id)).toEqual(['assoc_arc', 'fb_sub_rib']);
    expect(rescued.endpointIds.has('src_below')).toBe(true);
    expect(rescued.endpointIds.has('fb_sub')).toBe(true);
  });
});
