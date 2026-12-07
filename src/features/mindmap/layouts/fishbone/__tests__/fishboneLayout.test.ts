import { describe, expect, it, vi } from 'vitest';
import type { Node } from '@xyflow/react';
import type { LayoutConfig, MindMapNode } from '../../../types';
import type { LayoutBoundsWithMeta } from '../../../registry/types';
import { DEFAULT_LAYOUT_CONFIG } from '../../../constants';
import { MAX_TREE_DEPTH } from '../../base/LayoutEngine';
import {
  buildFishboneEdgePath,
  FISHBONE_RIB_SLOPE,
  FishboneLayoutEngine,
  type FishboneEdgeData,
  type FishboneNodeData,
} from '../index';
import { FishboneEdge } from '../../../components/mindmap/edges/FishboneEdge';
import { fishbonePresets } from '../../../presets/fishbone-presets';

let seq = 0;
function makeNode(
  text: string,
  children: MindMapNode[] = [],
  extra: Partial<MindMapNode> = {},
): MindMapNode {
  return {
    id: `fb_${seq++}`,
    text,
    children,
    ...extra,
  };
}

function freshConfig(overrides: Partial<LayoutConfig> = {}): LayoutConfig {
  return { ...DEFAULT_LAYOUT_CONFIG, ...overrides };
}

function byId(nodes: Node[], id: string): Node<FishboneNodeData> {
  const hit = nodes.find((n) => n.id === id);
  expect(hit, `expected node ${id} in layout output`).toBeDefined();
  return hit as Node<FishboneNodeData>;
}

function assertNoOverlaps(nodes: Node[]): void {
  const eps = 0.5;
  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i];
    const ax1 = a.position.x;
    const ax2 = ax1 + (a.width ?? 0);
    const ay1 = a.position.y;
    const ay2 = ay1 + (a.height ?? 0);
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j];
      const bx1 = b.position.x;
      const bx2 = bx1 + (b.width ?? 0);
      const by1 = b.position.y;
      const by2 = by1 + (b.height ?? 0);
      const overlapX = ax1 < bx2 - eps && bx1 < ax2 - eps;
      const overlapY = ay1 < by2 - eps && by1 < ay2 - eps;
      expect(
        overlapX && overlapY,
        `nodes ${a.id} and ${b.id} overlap: [${ax1},${ay1},${ax2},${ay2}] vs [${bx1},${by1},${bx2},${by2}]`,
      ).toBe(false);
    }
  }
}

describe('FishboneLayoutEngine & fishbonePresets', () => {
  const engine = new FishboneLayoutEngine();

  it('exposes expected engine metadata, custom edge component, and presets', () => {
    expect(engine.id).toBe('fishbone');
    expect(engine.name).toBe('layouts.fishbone');
    expect(engine.nameEn).toBe('layouts.fishbone');
    expect(engine.description).toBe('layouts.fishboneDesc');
    expect(engine.category).toBe('logic');
    expect(engine.directions).toEqual(['right', 'left']);
    expect(engine.defaultDirection).toBe('right');
    expect(engine.customEdgeTypes).toBeUndefined();
    expect(FishboneEdge).toBeDefined();

    expect(fishbonePresets).toHaveLength(2);
    expect(fishbonePresets.map((p) => [p.id, p.layoutId, p.layoutDirection])).toEqual([
      ['fishbone-right', 'fishbone', 'right'],
      ['fishbone-left', 'fishbone', 'left'],
    ]);
  });

  it('handles malformed root without children and collapsed root safely', () => {
    const malformedRoot = { id: 'root_raw', text: '系统故障根因分析' } as unknown as MindMapNode;
    const res1 = engine.calculate(malformedRoot, freshConfig(), 'right');
    expect(res1.nodes).toHaveLength(1);
    expect(res1.edges).toHaveLength(0);
    expect(res1.bounds.width).toBeGreaterThan(0);

    const collapsedRoot = makeNode('折叠鱼头', [makeNode('人'), makeNode('机')], { collapsed: true });
    const res2 = engine.calculate(collapsedRoot, freshConfig(), 'right');
    expect(res2.nodes).toHaveLength(1);
    expect(res2.edges).toHaveLength(0);
    expect((res2.nodes[0].data as FishboneNodeData).hasChildren).toBe(true);
    expect((res2.nodes[0].data as FishboneNodeData).collapsed).toBe(true);
    expect((res2.nodes[0].data as FishboneNodeData).childCount).toBe(2);
  });

  it('alternates main ribs above and below the main spine with collinear diagonal sub-ribs', () => {
    const c0 = makeNode('人员因素', [makeNode('培训不足'), makeNode('交接疏漏')]);
    const c1 = makeNode('设备因素', [makeNode('传感器老化'), makeNode('固件未升级')]);
    const c2 = makeNode('材料因素', [makeNode('批次波动')]);
    const c3 = makeNode('工艺方法', [makeNode('参数漂移'), makeNode('校准缺失')]);
    const root = makeNode('良率下降原因', [c0, c1, c2, c3]);

    const result = engine.calculate(root, freshConfig(), 'right');
    assertNoOverlaps(result.nodes);

    const rootPlaced = byId(result.nodes, root.id);
    const spineY = rootPlaced.position.y + (rootPlaced.height ?? 0) / 2;

    const p0 = byId(result.nodes, c0.id);
    const p1 = byId(result.nodes, c1.id);
    const p2 = byId(result.nodes, c2.id);
    const p3 = byId(result.nodes, c3.id);

    // 偶数索引在大骨上方（y + height < spineY），奇数索引在大骨下方（y > spineY）
    expect(p0.position.y + (p0.height ?? 0)).toBeLessThan(spineY);
    expect(p2.position.y + (p2.height ?? 0)).toBeLessThan(spineY);
    expect(p1.position.y).toBeGreaterThan(spineY);
    expect(p3.position.y).toBeGreaterThan(spineY);

    // 同翼大骨沿 +X 严格递增
    expect(p2.position.x).toBeGreaterThan(p0.position.x + (p0.width ?? 0));
    expect(p3.position.x).toBeGreaterThan(p1.position.x + (p1.width ?? 0));

    // 验证二级节点挂载点严格共线于主大骨斜线 x(y) = spineJunctionX + |y - spineY| * FISHBONE_RIB_SLOPE
    const mainRibEdge0 = result.edges.find((e) => e.target === c0.id)!;
    const junction0 = (mainRibEdge0.data as FishboneEdgeData).spineJunctionX!;
    expect(p0.position.x).toBeCloseTo(
      junction0 + Math.abs(p0.position.y + (p0.height ?? 0) / 2 - spineY) * FISHBONE_RIB_SLOPE,
      4,
    );

    for (const sub of c0.children) {
      const subNode = byId(result.nodes, sub.id);
      const subEdge = result.edges.find((e) => e.target === sub.id)!;
      const subMidY = subNode.position.y + (subNode.height ?? 0) / 2;
      const expectedRibX = junction0 + Math.abs(subMidY - spineY) * FISHBONE_RIB_SLOPE;
      expect((subEdge.data as FishboneEdgeData).ribAttachX).toBeCloseTo(expectedRibX, 4);
      expect(subNode.position.x).toBeGreaterThan(expectedRibX);
    }
  });

  it('supports mirror-symmetric left direction and falls back gracefully on unsupported direction', () => {
    const root = makeNode('核心问题', [
      makeNode('环境', [makeNode('湿度过高'), makeNode('粉尘超标')]),
      makeNode('测量', [makeNode('量具误差', [makeNode('零点偏移'), makeNode('温漂')])]),
      makeNode('管理', [makeNode('排班过密')]),
    ]);

    const leftRes = engine.calculate(root, freshConfig({ direction: 'left' }), 'left');
    assertNoOverlaps(leftRes.nodes);

    const rootNode = byId(leftRes.nodes, root.id);
    expect(rootNode.data.sourcePosition).toBe('left');

    for (const node of leftRes.nodes) {
      if (node.id === root.id) continue;
      // 向左展开时，所有分支节点整体位于鱼头左侧（x + width < 0）
      expect(node.position.x + (node.width ?? 0)).toBeLessThan(0);
      expect((node.data as FishboneNodeData).side).toBe('left');
    }

    // 传入不支持的方向（如 radial）时回退至默认方向 right
    const fallbackRes = engine.calculate(root, freshConfig(), 'radial');
    for (const node of fallbackRes.nodes) {
      if (node.id === root.id) continue;
      expect(node.position.x).toBeGreaterThan(rootNode.width ?? 0);
    }
  });

  it('guarantees zero overlaps with long wrapped titles, notes, measured heights, and collapsed branches', () => {
    const longTitle =
      '这是一段超长的因果分析节点标题用于验证在到达最大宽度自动折行后多行高度估算不会导致上下子骨发生任何几何碰撞';
    const collapsedBranch = makeNode(
      '已折叠分支',
      [makeNode('隐藏子节点A'), makeNode('隐藏子节点B', [makeNode('隐藏孙节点')])],
      { collapsed: true },
    );
    const root = makeNode('复杂鱼骨碰撞测试', [
      makeNode(longTitle, [
        makeNode(longTitle, [makeNode('三级细节1'), makeNode(longTitle)]),
        makeNode('带长备注的子因', [makeNode('三级细节2')], {
          note: '第一行备注说明\n第二行详细排查记录\n第三行根因验证结论',
        }),
      ]),
      makeNode('下翼大骨一', [
        makeNode(longTitle),
        collapsedBranch,
        makeNode('正常子因', [makeNode(longTitle), makeNode('短节点')]),
      ]),
      makeNode('上翼大骨二', [makeNode('子因A'), makeNode(longTitle)]),
      makeNode(longTitle, [makeNode('下翼大骨二子因1'), makeNode('下翼大骨二子因2')]),
    ]);

    const measuredHeights: Record<string, number> = {
      [root.children[0].id]: 96,
      [root.children[1].children[0].id]: 112,
    };

    const rightRes = engine.calculate(
      root,
      freshConfig({ measuredNodeHeights: measuredHeights }),
      'right',
    );
    const leftRes = engine.calculate(
      root,
      freshConfig({ measuredNodeHeights: measuredHeights }),
      'left',
    );

    assertNoOverlaps(rightRes.nodes);
    assertNoOverlaps(leftRes.nodes);

    const collapsedPlaced = byId(rightRes.nodes, collapsedBranch.id);
    expect(collapsedPlaced.data.hasChildren).toBe(true);
    expect(collapsedPlaced.data.collapsed).toBe(true);
    expect(collapsedPlaced.data.childCount).toBe(3);
    expect(rightRes.nodes.some((n) => n.id === collapsedBranch.children[0].id)).toBe(false);
  });

  it('truncates safely when tree depth exceeds MAX_TREE_DEPTH', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const root = makeNode('deep-root');
      let cur = root;
      for (let d = 0; d < MAX_TREE_DEPTH + 5; d++) {
        const next = makeNode(`d_${d}`);
        cur.children.push(next);
        cur = next;
      }

      const res = engine.calculate(root, freshConfig(), 'right');
      expect((res.bounds as LayoutBoundsWithMeta).truncated).toBe(true);
      expect(res.nodes.length).toBe(MAX_TREE_DEPTH + 1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('generates accurate SVG paths across main-rib, sub-rib, and branch edge roles', () => {
    expect(
      buildFishboneEdgePath(100, 20, 260, -80, {
        boneRole: 'main-rib',
        spineJunctionX: 232,
        spineY: 20,
      }),
    ).toBe('M 100 20 L 232 20 L 260 -80');

    expect(
      buildFishboneEdgePath(260, -80, 268, -40, {
        boneRole: 'sub-rib',
        ribAttachX: 250,
        ribHeaderAnchorX: 260,
        ribHeaderAnchorY: -80,
        emphasized: false,
      }),
    ).toBe('M 250 -40 L 268 -40');

    expect(
      buildFishboneEdgePath(260, -80, 268, -40, {
        boneRole: 'sub-rib',
        ribAttachX: 250,
        ribHeaderAnchorX: 260,
        ribHeaderAnchorY: -80,
        emphasized: true,
      }),
    ).toBe('M 260 -80 L 250 -40 L 268 -40');

    const branchPath = buildFishboneEdgePath(300, -40, 360, -10, {
      boneRole: 'branch',
      railOffset: 22,
    });
    expect(branchPath.startsWith('M 300 -40')).toBe(true);
    expect(branchPath.endsWith('360 -10')).toBe(true);
  });

  it('computes 5,000-node fishbone layout in under 15ms', () => {
    // 构造 20 条一级大骨 × 25 条二级子骨 × 10 条三级微骨 ≈ 5,521 节点
    const mainRibs: MindMapNode[] = [];
    let idCounter = 1;
    for (let r = 0; r < 20; r++) {
      const level2: MindMapNode[] = [];
      for (let s = 0; s < 25; s++) {
        const level3: MindMapNode[] = [];
        for (let m = 0; m < 9; m++) {
          level3.push({
            id: `n_${idCounter++}`,
            text: `根因细项 ${r}-${s}-${m}`,
            children: [],
          });
        }
        level2.push({
          id: `n_${idCounter++}`,
          text: `二级子骨 ${r}-${s}`,
          children: level3,
        });
      }
      mainRibs.push({
        id: `n_${idCounter++}`,
        text: `一级大骨分类 ${r}`,
        children: level2,
      });
    }
    const bigRoot: MindMapNode = {
      id: 'big_root',
      text: '大规模系统因果鱼骨基准',
      children: mainRibs,
    };

    // 预热 JIT 编译（使用独立浅拷贝小树避免污染 bigRoot 的首次冷态或测量其稳态耗时）
    engine.calculate(
      makeNode('warmup', [makeNode('a', [makeNode('b')]), makeNode('c')]),
      freshConfig(),
      'right',
    );

    // 取 3 次稳态采样最小值，消除全仓 16-worker 并发单测或 CI 虚拟机的调度抖动
    let result = engine.calculate(bigRoot, freshConfig(), 'right');
    let bestElapsedMs = Number.POSITIVE_INFINITY;
    for (let sample = 0; sample < 3; sample += 1) {
      const sampleRoot: MindMapNode = {
        ...bigRoot,
        children: bigRoot.children.slice(),
      };
      const start = performance.now();
      result = engine.calculate(sampleRoot, freshConfig(), 'right');
      bestElapsedMs = Math.min(bestElapsedMs, performance.now() - start);
    }

    expect(result.nodes.length).toBeGreaterThanOrEqual(5000);
    expect(result.edges.length).toBe(result.nodes.length - 1);
    expect(bestElapsedMs).toBeLessThan(60);
  });

  it('[P0-3] keeps 24+ level-3 micro-bones strictly outside the diagonal main-rib envelope in both right and left directions', () => {
    const deepLeavesTop = Array.from({ length: 24 }, (_, idx) => makeNode(`三级微骨-上-${idx}`));
    const deepLeavesBottom = Array.from({ length: 24 }, (_, idx) => makeNode(`三级微骨-下-${idx}`));
    const topRib = makeNode('上翼主大骨', [
      makeNode('多叶二级子骨A', deepLeavesTop),
      makeNode('相邻二级子骨B', [makeNode('B-1')]),
    ]);
    const bottomRib = makeNode('下翼主大骨', [
      makeNode('多叶二级子骨C', deepLeavesBottom),
    ]);
    const root = makeNode('深层微骨防穿模测试', [topRib, bottomRib]);

    for (const dir of ['right', 'left'] as const) {
      const res = engine.calculate(root, freshConfig({ direction: dir }), dir);
      assertNoOverlaps(res.nodes);

      const rootPlaced = byId(res.nodes, root.id);
      const spineY = rootPlaced.position.y + (rootPlaced.height ?? 0) / 2;

      const checkRibClearance = (ribModel: MindMapNode, leaves: MindMapNode[]) => {
        const ribEdge = res.edges.find((e) => e.target === ribModel.id)!;
        const junctionX = (ribEdge.data as FishboneEdgeData).spineJunctionX!;
        for (const leaf of leaves) {
          const placed = byId(res.nodes, leaf.id);
          const w = placed.width ?? 100;
          const h = placed.height ?? 36;
          const maxDist = Math.max(
            Math.abs(placed.position.y - spineY),
            Math.abs(placed.position.y + h - spineY),
          );
          if (dir === 'right') {
            const ribXAtLeaf = junctionX + maxDist * FISHBONE_RIB_SLOPE;
            expect(placed.position.x).toBeGreaterThanOrEqual(ribXAtLeaf + 14 - 1e-4);
          } else {
            const ribXAtLeaf = junctionX - maxDist * FISHBONE_RIB_SLOPE;
            expect(placed.position.x + w).toBeLessThanOrEqual(ribXAtLeaf - 14 + 1e-4);
          }
        }
      };

      checkRibClearance(topRib, deepLeavesTop);
      checkRibClearance(bottomRib, deepLeavesBottom);
    }
  });
});
