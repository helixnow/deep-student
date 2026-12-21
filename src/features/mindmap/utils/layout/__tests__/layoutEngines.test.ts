/**
 * 布局引擎行为回归测试
 *
 * 覆盖：LogicBalanced 左侧右缘锚点对齐、超长文本换行高度估算、
 * 重叠消除、空树/children 缺失防御、OrgChart 语义化间距、
 * 兄弟轮廓紧凑、深度超限 truncated 信号、间距档位解析、
 * 深度间距收敛（depthGapScaling：层距/兄弟距随深度收紧、下限截断、
 * 关闭开关回归旧值、timeline 豁免）。
 *
 * 注意：本套测试只依赖估算尺寸（不注入 measuredNodeHeights），
 * 断言使用相对关系而非绝对坐标，容忍估算参数微调；
 * 深度收敛断言测量的是「间距差值」（child 边缘 − parent 边缘），
 * 与节点宽高估算解耦，期望值均在注释中手工推导。
 */

import { describe, expect, it } from 'vitest';
import type { Node } from '@xyflow/react';
import type { MindMapNode, LayoutConfig } from '../../../types';
import type { LayoutBoundsWithMeta } from '../../../registry/types';
import { DEFAULT_LAYOUT_CONFIG } from '../../../constants';
import { BalancedLayoutEngine } from '../../../layouts/mindmap/BalancedLayoutEngine';
import { TreeLayoutEngine } from '../../../layouts/mindmap/TreeLayoutEngine';
import { LogicBalancedLayoutEngine } from '../../../layouts/logic/LogicBalancedLayoutEngine';
import { LogicTreeLayoutEngine } from '../../../layouts/logic/LogicTreeLayoutEngine';
import { VerticalOrgChartEngine } from '../../../layouts/orgchart/VerticalOrgChartEngine';
import { HorizontalOrgChartEngine } from '../../../layouts/orgchart/HorizontalOrgChartEngine';
import { TimelineLayoutEngine } from '../../../layouts/timeline/TimelineLayoutEngine';
import {
  calculateNodeHeight,
  calculateNodeWidth,
  calculateSubtreeHeight,
  calculateSubtreeWidth,
  calculateSubtreeSize,
  estimateTextWidth,
  normalizeLayoutRoot,
} from '../helpers';
import { resolveSpacingConfig, normalizeSpacingTier } from '../spacingPresets';

const balanced = new BalancedLayoutEngine();
const tree = new TreeLayoutEngine();
const logicBalanced = new LogicBalancedLayoutEngine();
const logicTree = new LogicTreeLayoutEngine();
const verticalOrg = new VerticalOrgChartEngine();
const horizontalOrg = new HorizontalOrgChartEngine();
const timeline = new TimelineLayoutEngine();

const allEngines = [
  balanced,
  tree,
  logicBalanced,
  logicTree,
  verticalOrg,
  horizontalOrg,
  timeline,
] as const;

let seq = 0;
function n(text: string, children: MindMapNode[] = [], extra: Partial<MindMapNode> = {}): MindMapNode {
  return { id: `t${seq++}`, text, children, ...extra };
}

/** 每次调用返回新 config 引用（helpers 缓存按 config 身份失效） */
function freshConfig(overrides: Record<string, unknown> = {}): LayoutConfig {
  return { ...DEFAULT_LAYOUT_CONFIG, ...overrides } as LayoutConfig;
}

function chain(depth: number): MindMapNode {
  const root = n('chain-root');
  let cursor = root;
  for (let i = 0; i < depth; i++) {
    const child = n(`c${i}`);
    cursor.children.push(child);
    cursor = child;
  }
  return root;
}

function byId(nodes: Node[], id: string): Node {
  const found = nodes.find(node => node.id === id);
  expect(found, `node ${id} missing from layout`).toBeDefined();
  return found!;
}

function box(node: Node) {
  return {
    minX: node.position.x,
    maxX: node.position.x + (node.width ?? 0),
    minY: node.position.y,
    maxY: node.position.y + (node.height ?? 0),
  };
}

/** 全对节点盒无重叠断言（X 相交则 Y 必须分离，允许 0.5px 浮点容差） */
function assertNoOverlaps(nodes: Node[]) {
  const eps = 0.5;
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const a = box(nodes[i]);
      const b = box(nodes[j]);
      const xOverlap = a.minX < b.maxX - eps && b.minX < a.maxX - eps;
      const yOverlap = a.minY < b.maxY - eps && b.minY < a.maxY - eps;
      expect(
        xOverlap && yOverlap,
        `nodes ${nodes[i].id} and ${nodes[j].id} overlap`
      ).toBe(false);
    }
  }
}

// ---------------------------------------------------------------------------
// LogicBalanced 左侧右缘锚点（B1 / P0-1）
// ---------------------------------------------------------------------------

describe('LogicBalancedLayoutEngine left anchor', () => {
  it('right-edge-aligns left-side root children of different widths', () => {
    // 6 个等高但宽度差异极大的子节点，保证左右两侧都有分布
    const root = n('root', [
      n('短'),
      n('一个非常非常非常长的中文标题节点'),
      n('mid length'),
      n('x'),
      n('another fairly long english title'),
      n('中'),
    ]);
    const config = freshConfig();
    const result = logicBalanced.calculate(root, config, 'both');

    const leftLevel1 = result.nodes.filter(
      node => (node.data as { side?: string }).side === 'left' &&
        (node.data as { level?: number }).level === 1
    );
    expect(leftLevel1.length).toBeGreaterThan(0);
    for (const node of leftLevel1) {
      // 右边缘统一锚在根左边缘 - horizontalGap
      expect(node.position.x + (node.width ?? 0)).toBeCloseTo(-config.horizontalGap, 3);
    }
  });

  it('matches BalancedLayoutEngine positions on a flat tree', () => {
    // 扁平树（无孙子）下紧凑后处理无效果，两引擎坐标应完全一致
    const root = n('root', [n('短'), n('一个很长很长很长的标题'), n('mid'), n('leaf-4')]);
    const config = freshConfig();

    const a = balanced.calculate(root, config, 'both');
    const b = logicBalanced.calculate(root, config, 'both');

    const posOf = (r: { nodes: Node[] }) =>
      Object.fromEntries(r.nodes.map(node => [node.id, node.position]));
    expect(posOf(b)).toEqual(posOf(a));
  });

  it('anchors grandchildren of a left branch to parent left edge minus gap', () => {
    // 用大子树强制其中一支在左侧
    const heavy = n('heavy', [n('h1'), n('h2'), n('h3'), n('h4')]);
    const light = n('light-parent', [n('短孙'), n('很长很长的孙节点标题')]);
    const root = n('root', [heavy, light]);
    const config = freshConfig();
    const result = logicBalanced.calculate(root, config, 'both');

    const leftParents = result.nodes.filter(
      node => (node.data as { side?: string }).side === 'left' &&
        (node.data as { level?: number }).level === 1 &&
        (node.data as { hasChildren?: boolean }).hasChildren
    );
    for (const parent of leftParents) {
      const childEdges = result.edges.filter(e => e.source === parent.id);
      for (const edge of childEdges) {
        const child = byId(result.nodes, edge.target);
        // 左侧子节点右缘 = 父节点左缘 - 深度收敛后的层距
        // 深度间距收敛默认开启：level-1 父节点 → level-2 子节点的层距
        // = horizontalGap × 0.9¹ = 80 × 0.9 = 72
        expect(child.position.x + (child.width ?? 0)).toBeCloseTo(
          parent.position.x - config.horizontalGap * 0.9,
          3
        );
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 超长文本换行高度（P0-2）与重叠消除
// ---------------------------------------------------------------------------

describe('long text height estimation and overlap resolution', () => {
  const LONG_TEXT =
    '这是一个非常长的没有手动换行符的标题文本它应该在到达节点最大宽度后自动折行从而需要更高的节点高度来容纳多行内容';

  it('estimates wrapped title height above single-line base height', () => {
    const config = freshConfig();
    const short = calculateNodeHeight(n('短标题'), false, config);
    const long = calculateNodeHeight(n(LONG_TEXT), false, config);
    expect(short).toBe(config.nodeHeight);
    expect(long).toBeGreaterThan(config.nodeHeight);
  });

  it('keeps long-text siblings from overlapping in tree and balanced layouts', () => {
    const root = n('root', [
      n(LONG_TEXT, [n(LONG_TEXT), n('leaf-a')]),
      n(LONG_TEXT),
      n('short', [n(LONG_TEXT)]),
      n(LONG_TEXT),
    ]);

    assertNoOverlaps(tree.calculate(root, freshConfig(), 'right').nodes);
    assertNoOverlaps(balanced.calculate(root, freshConfig(), 'both').nodes);
    assertNoOverlaps(logicTree.calculate(root, freshConfig(), 'right').nodes);
    assertNoOverlaps(logicBalanced.calculate(root, freshConfig(), 'both').nodes);
  });

  it('keeps orgchart layouts free of overlaps with long text', () => {
    const root = n('root', [
      n(LONG_TEXT, [n('a'), n(LONG_TEXT)]),
      n('b'),
      n(LONG_TEXT),
    ]);
    assertNoOverlaps(verticalOrg.calculate(root, freshConfig(), 'down').nodes);
    assertNoOverlaps(horizontalOrg.calculate(root, freshConfig(), 'right').nodes);
  });
});

// ---------------------------------------------------------------------------
// 空树 / children 缺失防御
// ---------------------------------------------------------------------------

describe('empty tree and missing children defense', () => {
  it('normalizeLayoutRoot backfills missing children array', () => {
    const broken = { id: 'x', text: 'broken' } as unknown as MindMapNode;
    const normalized = normalizeLayoutRoot(broken);
    expect(Array.isArray(normalized.children)).toBe(true);
    expect(normalized.children).toHaveLength(0);
    // 已有 children 时保持对象身份（不破坏 WeakMap 缓存）
    const ok = n('ok');
    expect(normalizeLayoutRoot(ok)).toBe(ok);
  });

  it('all engines survive a root without children field', () => {
    for (const engine of allEngines) {
      const broken = { id: `broken-${engine.id}`, text: 'broken' } as unknown as MindMapNode;
      const result = engine.calculate(broken, freshConfig(), engine.defaultDirection);
      expect(result.nodes).toHaveLength(1);
      expect(result.edges).toHaveLength(0);
      expect(result.bounds.width).toBeGreaterThan(0);
    }
  });

  it('all engines handle an empty-children root', () => {
    for (const engine of allEngines) {
      const result = engine.calculate(n('empty'), freshConfig(), engine.defaultDirection);
      expect(result.nodes).toHaveLength(1);
      expect(result.edges).toHaveLength(0);
    }
  });
});

// ---------------------------------------------------------------------------
// OrgChart 语义化间距（siblingGap / levelGap）
// ---------------------------------------------------------------------------

describe('orgchart semantic gaps', () => {
  it('vertical orgchart uses siblingGap along X and levelGap along Y', () => {
    const root = n('r', [n('c1'), n('c2')]);
    const config = freshConfig({ siblingGap: 40, levelGap: 100 });
    const result = verticalOrg.calculate(root, config, 'down');

    const rootNode = byId(result.nodes, root.id);
    const c1 = byId(result.nodes, root.children[0].id);
    const c2 = byId(result.nodes, root.children[1].id);

    // 层距：子节点顶边 = 根底边 + levelGap
    expect(c1.position.y).toBeCloseTo(
      rootNode.position.y + (rootNode.height ?? 0) + 100,
      3
    );
    // 兄弟距：叶子子树宽 = 节点宽，水平净距 = siblingGap
    expect(c2.position.x - (c1.position.x + (c1.width ?? 0))).toBeCloseTo(40, 3);
  });

  it('falls back to legacy verticalGap/horizontalGap when semantic fields absent', () => {
    const root = n('r', [n('c1'), n('c2')]);
    const config = freshConfig();
    const result = verticalOrg.calculate(root, config, 'down');

    const rootNode = byId(result.nodes, root.id);
    const c1 = byId(result.nodes, root.children[0].id);
    const c2 = byId(result.nodes, root.children[1].id);

    // 旧行为兼容：层距回退 horizontalGap，兄弟距回退 verticalGap
    expect(c1.position.y).toBeCloseTo(
      rootNode.position.y + (rootNode.height ?? 0) + config.horizontalGap,
      3
    );
    expect(c2.position.x - (c1.position.x + (c1.width ?? 0))).toBeCloseTo(
      config.verticalGap,
      3
    );
  });

  it('horizontal orgchart keeps a tall root centered on its children', () => {
    // 根节点带手动多行文本 → 根高度显著大于分支基准高度；
    // 子树高预计算若低估根高度会导致初排/居中错位
    const root = n('第一行\n第二行\n第三行\n第四行', [n('child-1'), n('child-2')]);
    const config = freshConfig();
    const result = horizontalOrg.calculate(root, config, 'right');

    const rootNode = byId(result.nodes, root.id);
    const c1 = byId(result.nodes, root.children[0].id);
    const c2 = byId(result.nodes, root.children[1].id);
    const rootCenter = rootNode.position.y + (rootNode.height ?? 0) / 2;
    const childrenCenter =
      (c1.position.y + (c2.position.y + (c2.height ?? 0))) / 2;
    expect(rootCenter).toBeCloseTo(childrenCenter, 1);
    assertNoOverlaps(result.nodes);
  });
});

// ---------------------------------------------------------------------------
// 兄弟轮廓紧凑（compactSiblings）
// ---------------------------------------------------------------------------

describe('sibling contour compaction', () => {
  const TALL = '很长很长很长很长很长很长很长很长很长很长很长很长很长很长的多行文本节点标题';

  /**
   * 构造「深窄」形态：child A 自身矮，但其孙代（更远 X 带）很高；
   * child B 是叶子。包围盒分离会把 B 推到 A 整个子树下方，
   * 轮廓紧凑应允许 B 贴到 A 节点自身下方。
   */
  function deepNarrowTree(): MindMapNode {
    return n('root', [
      n('A', [n('A1', [n(TALL), n(TALL), n(TALL)])]),
      n('B'),
    ]);
  }

  it('pulls a leaf sibling closer than envelope stacking in tree layout', () => {
    const rootCompact = deepNarrowTree();
    const compactResult = tree.calculate(rootCompact, freshConfig(), 'right');

    const rootLoose = deepNarrowTree();
    const looseResult = tree.calculate(rootLoose, freshConfig({ compactSiblings: false }), 'right');

    const bCompact = byId(compactResult.nodes, rootCompact.children[1].id);
    const bLoose = byId(looseResult.nodes, rootLoose.children[1].id);

    // 紧凑后 B 相对其兄弟 A 的距离应严格小于关闭紧凑时
    const aCompact = byId(compactResult.nodes, rootCompact.children[0].id);
    const aLoose = byId(looseResult.nodes, rootLoose.children[0].id);
    const gapCompact = bCompact.position.y - (aCompact.position.y + (aCompact.height ?? 0));
    const gapLoose = bLoose.position.y - (aLoose.position.y + (aLoose.height ?? 0));
    expect(gapCompact).toBeLessThan(gapLoose);

    // 紧凑后仍不得产生重叠
    assertNoOverlaps(compactResult.nodes);
    assertNoOverlaps(looseResult.nodes);
  });

  it('keeps balanced layout overlap-free with compaction enabled (default)', () => {
    const root = n('root', [
      n('A', [n('A1', [n(TALL), n(TALL)])]),
      n('B'),
      n('C', [n('C1', [n(TALL), n(TALL)])]),
      n('D'),
    ]);
    const result = balanced.calculate(root, freshConfig(), 'both');
    assertNoOverlaps(result.nodes);
  });

  it('respects the compactSiblings: false escape hatch', () => {
    const root = deepNarrowTree();
    const result = tree.calculate(root, freshConfig({ compactSiblings: false }), 'right');
    // 关闭紧凑 = 纯包围盒分离：B 顶边不高于 A 子树包围盒底边 - gap 之上
    // （用「所有 A 子树节点的最大底边」近似包围盒底边）
    const aSubtreeIds = new Set<string>();
    const collect = (node: MindMapNode) => {
      aSubtreeIds.add(node.id);
      node.children.forEach(collect);
    };
    collect(root.children[0]);
    const aBottom = Math.max(
      ...result.nodes
        .filter(node => aSubtreeIds.has(node.id))
        .map(node => node.position.y + (node.height ?? 0))
    );
    const b = byId(result.nodes, root.children[1].id);
    expect(b.position.y).toBeGreaterThanOrEqual(aBottom);
  });
});

// ---------------------------------------------------------------------------
// 深度超限 truncated 信号
// ---------------------------------------------------------------------------

describe('depth truncation signal', () => {
  it('marks bounds.truncated when tree exceeds MAX_TREE_DEPTH', () => {
    const deep = chain(520);
    for (const engine of [tree, balanced, logicTree, logicBalanced, verticalOrg, horizontalOrg, timeline]) {
      const result = engine.calculate(deep, freshConfig(), engine.defaultDirection);
      expect(
        (result.bounds as LayoutBoundsWithMeta).truncated,
        `${engine.id} should flag truncation`
      ).toBe(true);
    }
  });

  it('leaves truncated unset for shallow trees', () => {
    const shallow = n('root', [n('a', [n('b')]), n('c')]);
    for (const engine of allEngines) {
      const result = engine.calculate(shallow, freshConfig(), engine.defaultDirection);
      expect((result.bounds as LayoutBoundsWithMeta).truncated).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------
// 间距档位与子树尺寸缓存
// ---------------------------------------------------------------------------

describe('spacing tiers', () => {
  it('normalizes unknown tiers to default', () => {
    expect(normalizeSpacingTier('compact')).toBe('compact');
    expect(normalizeSpacingTier('spacious')).toBe('spacious');
    expect(normalizeSpacingTier('nope')).toBe('default');
    expect(normalizeSpacingTier(undefined)).toBe('default');
  });

  it('returns a fresh config object per call (cache invalidation contract)', () => {
    expect(resolveSpacingConfig('compact')).not.toBe(resolveSpacingConfig('compact'));
  });

  it('tier gaps flow into engine coordinates', () => {
    const build = () => n('root', [n('only')]);
    const compactCfg = resolveSpacingConfig('compact');
    const spaciousCfg = resolveSpacingConfig('spacious');

    // 直接比较层距：child.x - root 右边缘 = horizontalGap
    const compactResult = tree.calculate(build(), compactCfg, 'right');
    const spaciousResult = tree.calculate(build(), spaciousCfg, 'right');
    const gapOf = (result: { nodes: Node[] }) => {
      const [rootNode, child] = [result.nodes[0], result.nodes[1]];
      return child.position.x - (rootNode.position.x + (rootNode.width ?? 0));
    };
    expect(gapOf(compactResult)).toBeCloseTo(compactCfg.horizontalGap, 3);
    expect(gapOf(spaciousResult)).toBeCloseTo(spaciousCfg.horizontalGap, 3);
  });
});

// ---------------------------------------------------------------------------
// 深度间距收敛（depthGapScaling）
// ---------------------------------------------------------------------------
//
// 规则：scale(d) = max(min, ratio^d)，d 为拥有该间距的父节点层级（根 = 0）。
// 默认 ratio 0.9 / min 0.6，默认开启；depthGapScaling: false 显式关闭。
// DEFAULT_LAYOUT_CONFIG：horizontalGap 80（层距基准）、verticalGap 24（兄弟距基准）。

describe('depth gap scaling', () => {
  /** 沿单链树逐层测量父子层距（child 左缘 − parent 右缘，水平生长引擎用） */
  function chainLevelGapsX(result: { nodes: Node[] }, root: MindMapNode): number[] {
    const gaps: number[] = [];
    let parent: MindMapNode = root;
    while (parent.children.length > 0) {
      const child = parent.children[0];
      const p = byId(result.nodes, parent.id);
      const c = byId(result.nodes, child.id);
      gaps.push(c.position.x - (p.position.x + (p.width ?? 0)));
      parent = child;
    }
    return gaps;
  }

  /** 沿单链树逐层测量父子层距（child 顶缘 − parent 底缘，垂直组织图用） */
  function chainLevelGapsY(result: { nodes: Node[] }, root: MindMapNode): number[] {
    const gaps: number[] = [];
    let parent: MindMapNode = root;
    while (parent.children.length > 0) {
      const child = parent.children[0];
      const p = byId(result.nodes, parent.id);
      const c = byId(result.nodes, child.id);
      gaps.push(c.position.y - (p.position.y + (p.height ?? 0)));
      parent = child;
    }
    return gaps;
  }

  /** 相邻兄弟的垂直净距（second 顶缘 − first 底缘） */
  function siblingGapY(result: { nodes: Node[] }, first: MindMapNode, second: MindMapNode): number {
    const a = byId(result.nodes, first.id);
    const b = byId(result.nodes, second.id);
    return b.position.y - (a.position.y + (a.height ?? 0));
  }

  const posOf = (r: { nodes: Node[] }) =>
    Object.fromEntries(r.nodes.map(node => [node.id, { ...node.position }]));

  it('converges level gaps by depth across horizontal-growth engines', () => {
    // 单链无兄弟 → 重叠消除/紧凑均为 no-op，层距即初排公式值。
    // 推导（horizontalGap = 80，默认 ratio 0.9）：
    //   depth0（根→一级）：80 × 0.9⁰ = 80（根到一级保持现值）
    //   depth1：80 × 0.9¹ = 72
    //   depth2：80 × 0.9² = 64.8
    //   depth3：80 × 0.9³ = 58.32
    for (const engine of [tree, logicTree, balanced, logicBalanced, horizontalOrg]) {
      const root = chain(4);
      const result = engine.calculate(root, freshConfig(), engine.defaultDirection);
      const gaps = chainLevelGapsX(result, root);
      expect(gaps, engine.id).toHaveLength(4);
      expect(gaps[0], `${engine.id} depth0`).toBeCloseTo(80, 6);
      expect(gaps[1], `${engine.id} depth1`).toBeCloseTo(72, 6);
      expect(gaps[2], `${engine.id} depth2`).toBeCloseTo(64.8, 6);
      expect(gaps[3], `${engine.id} depth3`).toBeCloseTo(58.32, 6);
    }
  });

  it('converges level gaps by depth in vertical orgchart (Y axis)', () => {
    // 垂直组织图层距沿 Y 轴，levelGap 缺省回退 horizontalGap = 80，序列同上
    const root = chain(4);
    const result = verticalOrg.calculate(root, freshConfig(), 'down');
    const gaps = chainLevelGapsY(result, root);
    // depth0: 80×1 = 80；depth1: 80×0.9 = 72；depth2: 80×0.81 = 64.8；depth3: 80×0.729 = 58.32
    expect(gaps[0]).toBeCloseTo(80, 6);
    expect(gaps[1]).toBeCloseTo(72, 6);
    expect(gaps[2]).toBeCloseTo(64.8, 6);
    expect(gaps[3]).toBeCloseTo(58.32, 6);
  });

  it('clamps the scale at the configured minimum', () => {
    // 默认 min = 0.6：
    //   depth4：0.9⁴ = 0.6561 ≥ 0.6 → 80 × 0.6561 = 52.488
    //   depth5：0.9⁵ = 0.59049 < 0.6 → 截断为 80 × 0.6 = 48
    //   depth6：0.9⁶ = 0.531441 < 0.6 → 同样 48（触底后不再收紧）
    const root = chain(7);
    const result = tree.calculate(root, freshConfig(), 'right');
    const gaps = chainLevelGapsX(result, root);
    expect(gaps[4]).toBeCloseTo(52.488, 6);
    expect(gaps[5]).toBeCloseTo(48, 6);
    expect(gaps[6]).toBeCloseTo(48, 6);
  });

  it('honors a custom ratio and min', () => {
    // ratio 0.5 / min 0.25：
    //   depth0：80 × 1 = 80
    //   depth1：80 × 0.5 = 40
    //   depth2：80 × 0.25 = 20
    //   depth3：0.5³ = 0.125 < 0.25 → 80 × 0.25 = 20
    const root = chain(4);
    const result = tree.calculate(
      root,
      freshConfig({ depthGapScaling: { ratio: 0.5, min: 0.25 } }),
      'right'
    );
    const gaps = chainLevelGapsX(result, root);
    expect(gaps[0]).toBeCloseTo(80, 6);
    expect(gaps[1]).toBeCloseTo(40, 6);
    expect(gaps[2]).toBeCloseTo(20, 6);
    expect(gaps[3]).toBeCloseTo(20, 6);
  });

  it('converges sibling gaps by parent depth', () => {
    // 兄弟距基准 verticalGap = 24，随「父节点层级」收敛。
    // 各用独立小树，保证初排间距 == 分离/紧凑目标间距（clearance == gap → 双向不动）。

    // 根的直接子节点间（父层级 0）：24 × 0.9⁰ = 24
    const t0 = n('r0', [n('x'), n('y')]);
    const r0 = tree.calculate(t0, freshConfig(), 'right');
    expect(siblingGapY(r0, t0.children[0], t0.children[1])).toBeCloseTo(24, 6);

    // level-1 父的子节点间（父层级 1）：24 × 0.9¹ = 21.6
    const t1 = n('r1', [n('a', [n('a1'), n('a2')])]);
    const r1 = tree.calculate(t1, freshConfig(), 'right');
    const aNode = t1.children[0];
    expect(siblingGapY(r1, aNode.children[0], aNode.children[1])).toBeCloseTo(21.6, 6);

    // level-2 父的子节点间（父层级 2）：24 × 0.9² = 19.44
    const t2 = n('r2', [n('a', [n('b', [n('b1'), n('b2')])])]);
    const r2 = tree.calculate(t2, freshConfig(), 'right');
    const bNode = t2.children[0].children[0];
    expect(siblingGapY(r2, bNode.children[0], bNode.children[1])).toBeCloseTo(19.44, 6);
  });

  it('converges vertical orgchart sibling gaps along X', () => {
    // 垂直组织图兄弟距沿 X 轴，siblingGap 缺省回退 verticalGap = 24。
    // level-1 父的子节点间（父层级 1）：24 × 0.9 = 21.6
    const root = n('r', [n('a', [n('a1'), n('a2')])]);
    const result = verticalOrg.calculate(root, freshConfig(), 'down');
    const aNode = root.children[0];
    const c1 = byId(result.nodes, aNode.children[0].id);
    const c2 = byId(result.nodes, aNode.children[1].id);
    expect(c2.position.x - (c1.position.x + (c1.width ?? 0))).toBeCloseTo(21.6, 6);
  });

  it('depthGapScaling: false reproduces legacy uniform gaps（关闭 = 旧值回归）', () => {
    // 旧行为：层距恒为 horizontalGap = 80、兄弟距恒为 verticalGap = 24，与深度无关。
    // 这是无法运行旧代码情况下的安全网：关闭开关时所有 scale 恒为 1，
    // gap × 1 为 IEEE754 恒等运算，输出须与收敛落地前逐位一致。
    const chainRoot = chain(5);
    const chainResult = tree.calculate(chainRoot, freshConfig({ depthGapScaling: false }), 'right');
    for (const gap of chainLevelGapsX(chainResult, chainRoot)) {
      expect(gap).toBeCloseTo(80, 6); // 每层都是基准 80
    }
    // 旧布局的单链 Y：每个子节点垂直居中于父节点，
    // 非根节点 y = rootNodeHeight/2 − nodeHeight/2 = 44/2 − 34/2 = 5
    for (const node of chainResult.nodes) {
      if (!(node.data as { isRoot?: boolean }).isRoot) {
        expect(node.position.y).toBeCloseTo(5, 6);
      }
    }

    // 深层兄弟距同样回到基准 24（收敛开启时该处应为 21.6）
    const t1 = n('r1', [n('a', [n('a1'), n('a2')])]);
    const r1 = tree.calculate(t1, freshConfig({ depthGapScaling: false }), 'right');
    const aNode = t1.children[0];
    expect(siblingGapY(r1, aNode.children[0], aNode.children[1])).toBeCloseTo(24, 6);
  });

  it('disabled output is identical to neutral { ratio: 1, min: 1 } scaling', () => {
    // 两条「scale ≡ 1」路径（显式关闭 vs 中性系数）必须产出完全相同的坐标，
    // 锁定开关本身不引入任何旁路差异（多分支复杂树覆盖 resolve/compact/recenter 全管线）
    const root = n('root', [
      n('长标题的一级节点甲', [n('a1', [n('a11'), n('a12')]), n('a2')]),
      n('乙'),
      n('丙', [n('c1'), n('c2', [n('c21')])]),
    ]);
    for (const engine of [tree, balanced, logicTree, logicBalanced, verticalOrg, horizontalOrg]) {
      const off = engine.calculate(root, freshConfig({ depthGapScaling: false }), engine.defaultDirection);
      const neutral = engine.calculate(
        root,
        freshConfig({ depthGapScaling: { ratio: 1, min: 1 } }),
        engine.defaultDirection
      );
      expect(posOf(neutral), engine.id).toEqual(posOf(off));
    }
  });

  it('keeps flat (depth-1) trees identical whether scaling is on or off', () => {
    // 根→一级处 scale(0) = 1（Math.pow(ratio, 0) 精确为 1），
    // 扁平树没有更深层级 → 收敛开启与关闭输出必须完全一致（根到一级保持现值）
    const root = n('root', [n('一'), n('二'), n('三个字的')]);
    for (const engine of allEngines) {
      const on = engine.calculate(root, freshConfig(), engine.defaultDirection);
      const off = engine.calculate(root, freshConfig({ depthGapScaling: false }), engine.defaultDirection);
      expect(posOf(on), engine.id).toEqual(posOf(off));
    }
  });

  it('timeline engine is exempt from depth gap scaling', () => {
    // 时间轴的深层节点是固定缩进列表（层级由缩进表达、行距须均匀），
    // 引擎豁免收敛 → 开关取值不影响输出
    const root = n('root', [
      n('2024', [n('e1', [n('e11')]), n('e2')]),
      n('2025', [n('e3')]),
    ]);
    const on = timeline.calculate(root, freshConfig(), 'right');
    const off = timeline.calculate(root, freshConfig({ depthGapScaling: false }), 'right');
    expect(posOf(on)).toEqual(posOf(off));
  });

  it('falls back to default coefficients for invalid scaling fields', () => {
    // 持久化数据可能带入非法值：ratio NaN / min 0 → 逐字段回退默认 0.9 / 0.6
    // depth1 层距 = 80 × 0.9 = 72
    const root = chain(2);
    const result = tree.calculate(
      root,
      freshConfig({ depthGapScaling: { ratio: Number.NaN, min: 0 } }),
      'right'
    );
    const gaps = chainLevelGapsX(result, root);
    expect(gaps[0]).toBeCloseTo(80, 6);
    expect(gaps[1]).toBeCloseTo(72, 6);
  });
});

describe('subtree size cache', () => {
  it('returns the cached object for repeated non-root queries with same config', () => {
    const child = n('child', [n('g1'), n('g2')]);
    const config = freshConfig();
    const first = calculateSubtreeSize(child, config);
    const second = calculateSubtreeSize(child, config);
    expect(second).toBe(first);

    // 换 config 引用后缓存失效（值相等但对象不同）
    const third = calculateSubtreeSize(child, freshConfig());
    expect(third).not.toBe(first);
    expect(third).toEqual(first);
  });
});

// ---------------------------------------------------------------------------
// 布局性能优化回归：零正则字宽、跨帧字面量 config 子树缓存、组织图深链与延迟偏移
// ---------------------------------------------------------------------------

describe('Layout perf & caching regressions', () => {
  it('reserves each visible title control and invalidates cached widths when controls change', () => {
    const node = n('研究目标与方法');
    const config = freshConfig();
    const plain = calculateNodeWidth(node, config);
    const plainRoot = calculateNodeWidth(node, config, true);
    node.style = { icon: '🧭' };
    expect(calculateNodeWidth(node, config)).toBe(plain + 24);
    expect(calculateNodeWidth(node, config, true)).toBe(plainRoot + 24);
    node.completed = false;
    expect(calculateNodeWidth(node, config)).toBe(plain + 48);
    expect(calculateNodeWidth(node, config, true)).toBe(plainRoot + 24);
    node.style = { showCheckbox: false };
    expect(calculateNodeWidth(node, config)).toBe(plain);
    node.style = { showCheckbox: true };
    node.progress = 0;
    node.priority = 1;
    node.href = 'https://example.org/';
    expect(calculateNodeWidth(node, config)).toBe(plain + 24 + 18 + 19 + 24);
  });

  it('accounts for controls at the width cap without subtracting them from the separate note row', () => {
    const config = freshConfig({ nodeMaxWidth: 160 });
    const node = n('提交社区调研报告');
    const plainHeight = calculateNodeHeight(node, false, config);
    node.completed = false;
    expect(calculateNodeWidth(node, config)).toBe(160);
    const wrappedHeight = calculateNodeHeight(node, false, config);
    expect(wrappedHeight).toBeGreaterThan(plainHeight);
    node.note = '附上访谈记录和照片。';
    const oneLine = calculateNodeHeight(node, false, config);
    expect(oneLine - wrappedHeight).toBe(19);
    node.note = '附上访谈记录和现场照片。';
    expect(calculateNodeHeight(node, false, config)).toBeGreaterThan(oneLine);
  });

  it('keeps title controls in node bounds across all layout engines', () => {
    for (const engine of allEngines) {
      const config = freshConfig();
      const plain = n('观察表与现场记录');
      const icon = n(plain.text, [], { style: { icon: '📷' } });
      const task = n('提交社区调研报告', [], { completed: false, note: '附上访谈记录和现场照片。' });
      const root = n('城市更新与社区调研', [plain, icon, task]);
      const { nodes } = engine.calculate(root, config, engine.defaultDirection);
      const titleWidth = byId(nodes, plain.id).width!;
      expect(byId(nodes, icon.id).width, engine.id).toBe(titleWidth + 24);
      expect(byId(nodes, task.id).width, engine.id).toBe(titleWidth + 24);
      expect(byId(nodes, icon.id).height, engine.id).toBe(byId(nodes, plain.id).height);
      assertNoOverlaps(nodes);
    }
  });

  it('estimates CJK, full-width punctuation, Kana/Hangul, and surrogate-pair emoji widths without regex', () => {
    const size = 20;
    expect(estimateTextWidth('', size)).toBe(0);
    expect(estimateTextWidth('ABC12', size)).toBeCloseTo(5 * (size * 0.6), 6);
    // 中文汉字 + 全角标点均按 1.0 × fontSize 计宽
    expect(estimateTextWidth('你好，世界！', size)).toBeCloseTo(6 * size, 6);
    // 代理对 Emoji（每个占 2 个 UTF-16 code unit，但只计 1 个全角字符宽度）
    expect(estimateTextWidth('🚀🎯', size)).toBeCloseTo(2 * size, 6);
    expect(estimateTextWidth('Hi🚀', size)).toBeCloseTo(2 * (size * 0.6) + size, 6);
  });

  it('overlays measuredNodeHeights without poisoning intrinsic node size WeakMap cache', () => {
    const node = n('缓存隔离验证节点');
    const baseCfg = freshConfig();
    const intrinsicHeight = calculateNodeHeight(node, false, baseCfg);
    const intrinsicWidth = calculateNodeWidth(node, baseCfg, false);

    const measuredCfg = freshConfig({ measuredNodeHeights: { [node.id]: 128 } });
    expect(calculateNodeHeight(node, false, measuredCfg)).toBe(128);
    expect(calculateNodeWidth(node, measuredCfg, false)).toBe(intrinsicWidth);

    // 移除 measuredNodeHeights 后仍精确返回固有估算高度
    expect(calculateNodeHeight(node, false, freshConfig())).toBe(intrinsicHeight);
  });

  it('preserves >99% subtreeHeightCache and subtreeWidthCache hits across fresh config object literals and alternating callers', () => {
    // 构造 4 个大分支，模拟编辑第 0 分支的一个叶子（immer 结构共享：第 1..3 分支引用不变）
    const buildSubtree = (prefix: string, depth: number, fanout: number): MindMapNode => {
      if (depth <= 0) return n(`${prefix}-leaf`);
      const children: MindMapNode[] = [];
      for (let i = 0; i < fanout; i++) {
        children.push(buildSubtree(`${prefix}-${i}`, depth - 1, fanout));
      }
      return n(prefix, children);
    };

    const untouchedBranch1 = buildSubtree('b1', 4, 3);
    const untouchedBranch2 = buildSubtree('b2', 4, 3);
    const untouchedBranch3 = buildSubtree('b3', 4, 3);
    const editedBranchV1 = buildSubtree('b0', 4, 3);
    const rootV1 = n('root', [editedBranchV1, untouchedBranch1, untouchedBranch2, untouchedBranch3]);

    // 首帧计算（预热子树缓存）
    const sharedMeasured = { [editedBranchV1.id]: 52 };
    tree.calculate(rootV1, freshConfig({ measuredNodeHeights: sharedMeasured }), 'right');
    verticalOrg.calculate(rootV1, freshConfig({ measuredNodeHeights: sharedMeasured }), 'down');

    // 交替插入另一组不同配置（如 Ghost 预览层无实测高度 + compact 档位），验证多槽 LRU 不互相冲刷
    tree.calculate(rootV1, resolveSpacingConfig('compact'), 'right');
    tree.calculate(rootV1, freshConfig(), 'right');

    // 在未变分支的深层内部节点挂计数器：下一帧传入全新 `{ ...DEFAULT_LAYOUT_CONFIG }` 字面量时，
    // calculateSubtreeHeight / calculateSubtreeWidth 应在分支根处直接 O(1) 命中 WeakMap，不深入孙层读取 children
    let deepChildrenReads = 0;
    const deepProbe = untouchedBranch1.children[0].children[0];
    const rawDeepChildren = deepProbe.children;
    Object.defineProperty(deepProbe, 'children', {
      configurable: true,
      get: () => {
        deepChildrenReads += 1;
        return rawDeepChildren;
      },
    });

    const h1 = calculateSubtreeHeight(
      untouchedBranch1,
      freshConfig({ measuredNodeHeights: sharedMeasured }),
      false,
      1,
    );
    const w1 = calculateSubtreeWidth(
      untouchedBranch1,
      freshConfig({ measuredNodeHeights: sharedMeasured }),
      false,
      1,
    );
    expect(h1).toBeGreaterThan(0);
    expect(w1).toBeGreaterThan(0);
    expect(deepChildrenReads).toBe(0);
  });

  it('eliminates O(N²) blowup on 250-level deep chains in HorizontalOrgChartEngine and VerticalOrgChartEngine', () => {
    const deepChain = chain(250);

    const tH = performance.now();
    const hRes = horizontalOrg.calculate(deepChain, freshConfig(), 'right');
    const hMs = performance.now() - tH;

    const tV = performance.now();
    const vRes = verticalOrg.calculate(deepChain, freshConfig(), 'down');
    const vMs = performance.now() - tV;

    expect(hRes.nodes).toHaveLength(251);
    expect(vRes.nodes).toHaveLength(251);
    assertNoOverlaps(hRes.nodes);
    assertNoOverlaps(vRes.nodes);
    expect(hMs, `HorizontalOrgChart 250-chain took ${hMs.toFixed(2)}ms`).toBeLessThan(25);
    expect(vMs, `VerticalOrgChart 250-chain took ${vMs.toFixed(2)}ms`).toBeLessThan(25);
  });

  it('resolves cascading multi-level measured height overlaps in O(N) via deferred single-pass shifts', () => {
    // 构造 120 层毛毛虫树，每层首子注入超预期的实测高度迫使每层都产生子树推移
    const measuredNodeHeights: Record<string, number> = {};
    const root = n('caterpillar-root');
    let cursor = root;
    for (let d = 0; d < 120; d++) {
      const tallSibling = n(`tall-${d}`);
      measuredNodeHeights[tallSibling.id] = 96;
      const spine = n(`spine-${d}`);
      cursor.children.push(tallSibling, spine);
      cursor = spine;
    }

    const cfg = freshConfig({ measuredNodeHeights });
    const treeRes = tree.calculate(root, cfg, 'right');
    const hOrgRes = horizontalOrg.calculate(root, cfg, 'right');
    const vOrgRes = verticalOrg.calculate(root, cfg, 'down');

    assertNoOverlaps(treeRes.nodes);
    assertNoOverlaps(hOrgRes.nodes);
    assertNoOverlaps(vOrgRes.nodes);
  });

  it('does not pull depth-500 boundary parent toward (0,0) when depth-501 children are truncated', () => {
    const deepBranch = chain(510);
    const root = n('root', [
      n('upper-tall-branch', [n('u1'), n('u2'), n('u3'), n('u4'), n('u5')]),
      deepBranch,
    ]);
    const res = tree.calculate(root, freshConfig(), 'right');
    expect((res.bounds as LayoutBoundsWithMeta).truncated).toBe(true);
    // 第 500 层节点不得被第 501 层未入表幽灵盒拉回 y=0，应与第 499 层父节点保持正常垂直对齐
    const level499 = res.nodes[res.nodes.length - 2];
    const level500 = res.nodes[res.nodes.length - 1];
    expect(Math.abs(level500.position.y - level499.position.y)).toBeLessThan(1);
  });
});
