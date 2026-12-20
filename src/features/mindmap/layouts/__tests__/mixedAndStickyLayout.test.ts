/**
 * 第二浪布局引擎合拢集成与回归测试
 *
 * 覆盖：
 * 1. 第 8 大布局引擎 FishboneLayoutEngine、FishboneEdge 与 fishbonePresets 注册表查找；
 * 2. helpers.ts 对接 glyphMeasure 后的 LaTeX 紧凑字宽估算与三档间距缩放（compact < default < spacious 单调性及幂等性）；
 * 3. Balanced / LogicBalanced 粘性侧锚定（preferredSide）在兄弟剧烈增删下的零跳变保证；
 * 4. 同画布异构子结构混排（balanced + fishbone + timeline + orgchart-vertical + orgchart-horizontal + 嵌套 logic-tree）
 *    零包围盒重叠、自定义边坐标精确平移与祖先 childCount 完整性；
 * 5. mindmapLayout.worker 全部 8 大引擎 + spacingTier + 异构混排与主线程逐位一致性。
 */

import { beforeEach, describe, expect, it } from 'vitest';
import type { Node } from '@xyflow/react';
import type { LayoutConfig, MindMapNode } from '../../types';
import { DEFAULT_LAYOUT_CONFIG } from '../../constants';
import { LayoutRegistry, PresetRegistry } from '../../registry';
import {
  balancedLayout,
  buildFishboneEdgePath,
  FishboneLayoutEngine,
  fishboneLayout,
  logicBalancedLayout,
  logicTreeLayout,
  registerBuiltinLayouts,
  treeLayout,
  type FishboneEdgeData,
} from '../index';
import { FishboneEdge } from '../../components/mindmap/edges/FishboneEdge';
import {
  allPresets,
  builtinPresets,
  fishbonePresets,
  registerBuiltinPresets,
} from '../../presets';
import {
  applySpacingTierToConfig,
  calculateNodeHeight,
  calculateNodeWidth,
  resolveSpacingTierMultipliers,
} from '../../utils/layout/helpers';
import { hasMixedSubtreeStructures } from '../mixedSubtreeComposer';
import { timelineLayout } from '../index';
import { executeMindMapLayoutWorkerTask } from '../../workers/mindmapLayout.worker';
import { buildCanvasLayoutConfig } from '../../components/mindmap/hooks/useCanvasHoverPath';
import { computeStaticNodeHandles } from '../../components/mindmap/hooks/useCanvasNodeDrag';

let seq = 0;
function makeNode(
  text: string,
  children: MindMapNode[] = [],
  extra: Partial<MindMapNode> = {},
): MindMapNode {
  return {
    id: `m_${seq++}`,
    text,
    children,
    ...extra,
  };
}

function assertNoOverlaps(nodes: readonly Node[]): void {
  const eps = 0.5;
  const sorted = nodes
    .map((node) => ({
      id: node.id,
      minX: node.position.x,
      maxX: node.position.x + (node.width ?? 0),
      minY: node.position.y,
      maxY: node.position.y + (node.height ?? 0),
    }))
    .sort((a, b) => a.minX - b.minX);

  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i];
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j];
      if (b.minX >= a.maxX - eps) break;
      const yOverlap = a.minY < b.maxY - eps && b.minY < a.maxY - eps;
      if (yOverlap) {
        throw new Error(
          `Bounding box overlap detected between ${a.id} [${a.minX},${a.minY}..${a.maxX},${a.maxY}] and ${b.id} [${b.minX},${b.minY}..${b.maxX},${b.maxY}]`,
        );
      }
    }
  }
}

function findNode(nodes: readonly Node[], id: string): Node {
  const found = nodes.find((n) => n.id === id);
  expect(found, `missing layout node ${id}`).toBeDefined();
  return found!;
}

describe('Mixed Subtree & Sticky Side Layout Convergence Suite', () => {
  beforeEach(() => {
    LayoutRegistry.clear();
    PresetRegistry.clear();
    registerBuiltinLayouts();
    registerBuiltinPresets();
  });

  it('registers FishboneLayoutEngine as the 8th builtin engine cleanly decoupled from React UI components', () => {
    expect(LayoutRegistry.size).toBe(8);
    const engine = LayoutRegistry.get('fishbone');
    expect(engine).toBe(fishboneLayout);
    expect(engine).toBeInstanceOf(FishboneLayoutEngine);
    expect(engine?.customEdgeTypes).toBeUndefined();
    expect(treeLayout.customEdgeTypes).toBeUndefined();
    expect(balancedLayout.customEdgeTypes).toBeUndefined();
    expect(logicTreeLayout.customEdgeTypes).toBeUndefined();
    expect(logicBalancedLayout.customEdgeTypes).toBeUndefined();
    expect(FishboneEdge).toBeDefined();

    expect(builtinPresets).toBe(allPresets);
    expect(fishbonePresets.length).toBeGreaterThanOrEqual(2);
    expect(PresetRegistry.get('fishbone-right')?.layoutId).toBe('fishbone');
    expect(PresetRegistry.get('fishbone-left')?.layoutDirection).toBe('left');
  });

  it('integrates glyphMeasure into helpers.ts for compact LaTeX width estimation and monotonic spacingTier scaling', () => {
    const formulaNode = makeNode('$\\frac{\\alpha + \\beta}{\\sqrt{x^2 + 1}}$');
    const rawEscapedNode = makeNode('alpha_beta_sqrt_raw_long_source_string_comparison');

    const formulaW = calculateNodeWidth(formulaNode, DEFAULT_LAYOUT_CONFIG, false);
    const rawW = calculateNodeWidth(rawEscapedNode, DEFAULT_LAYOUT_CONFIG, false);
    expect(formulaW).toBeLessThan(rawW * 0.6);
    expect(calculateNodeHeight(formulaNode, false, DEFAULT_LAYOUT_CONFIG)).toBe(
      DEFAULT_LAYOUT_CONFIG.nodeHeight,
    );

    // 验证三档间距系数与幂等缩放（重复调用 applySpacingTierToConfig 不得二次累乘）
    expect(resolveSpacingTierMultipliers('compact')).toEqual({ h: 0.76, v: 0.72 });
    expect(resolveSpacingTierMultipliers('default')).toEqual({ h: 1, v: 1 });
    expect(resolveSpacingTierMultipliers('spacious')).toEqual({ h: 1.32, v: 1.35 });

    const rawCompact: LayoutConfig = { ...DEFAULT_LAYOUT_CONFIG, spacingTier: 'compact' };
    const onceScaled = applySpacingTierToConfig(rawCompact);
    const twiceScaled = applySpacingTierToConfig(onceScaled);
    expect(twiceScaled).toBe(onceScaled);
    expect(onceScaled.horizontalGap).toBeCloseTo(DEFAULT_LAYOUT_CONFIG.horizontalGap * 0.76, 6);
    expect(onceScaled.verticalGap).toBeCloseTo(DEFAULT_LAYOUT_CONFIG.verticalGap * 0.72, 6);

    // 同一棵树切换 compact / default / spacious 档位时缓存自动隔离，输出边界严格单调递增
    const sampleTree = makeNode('中心议题', [
      makeNode('分支一', [makeNode('子项 A'), makeNode('子项 B')]),
      makeNode('分支二', [makeNode('子项 C'), makeNode('子项 D')]),
      makeNode('分支三'),
    ]);

    const resCompact = treeLayout.calculate(
      sampleTree,
      { ...DEFAULT_LAYOUT_CONFIG, spacingTier: 'compact' },
      'right',
    );
    const resDefault = treeLayout.calculate(
      sampleTree,
      { ...DEFAULT_LAYOUT_CONFIG, spacingTier: 'default' },
      'right',
    );
    const resSpacious = treeLayout.calculate(
      sampleTree,
      { ...DEFAULT_LAYOUT_CONFIG, spacingTier: 'spacious' },
      'right',
    );

    expect(resCompact.bounds.width).toBeLessThan(resDefault.bounds.width);
    expect(resDefault.bounds.width).toBeLessThan(resSpacious.bounds.width);
    expect(resCompact.bounds.height).toBeLessThan(resDefault.bounds.height);
    expect(resDefault.bounds.height).toBeLessThan(resSpacious.bounds.height);
  });

  it('keeps preferredSide-anchored branches completely stable when sibling subtrees grow or shrink in Balanced & LogicBalanced', () => {
    const pinnedLeftA = makeNode('固定左侧分支甲', [makeNode('左甲-1')], {
      preferredSide: 'left',
    });
    const pinnedLeftB = makeNode('固定左侧分支乙', [], {
      preferredSide: 'left',
    });
    const pinnedRightA = makeNode('固定右侧分支丙', [makeNode('右丙-1'), makeNode('右丙-2')], {
      preferredSide: 'right',
    });

    for (const engine of [balancedLayout, logicBalancedLayout]) {
      // 阶段 1：仅含锚定分支与 1 个自由小分支
      const rootStage1 = makeNode('主题', [
        pinnedLeftA,
        pinnedLeftB,
        pinnedRightA,
        makeNode('自由短分支'),
      ]);
      const stage1 = engine.calculate(rootStage1, { ...DEFAULT_LAYOUT_CONFIG }, 'both');
      expect((findNode(stage1.nodes, pinnedLeftA.id).data as { side?: string }).side).toBe('left');
      expect((findNode(stage1.nodes, pinnedLeftB.id).data as { side?: string }).side).toBe('left');
      expect((findNode(stage1.nodes, pinnedRightA.id).data as { side?: string }).side).toBe('right');

      // 阶段 2：在右侧/自由池连续塞入巨型深分支，验证已锚定分支绝不翻边，自由分支自动去往较矮侧
      const hugeFree = makeNode(
        '巨型自由分支',
        Array.from({ length: 18 }, (_, idx) => makeNode(`深层叶子 ${idx}`)),
      );
      const smallFree1 = makeNode('自由补充分支 1');
      const smallFree2 = makeNode('自由补充分支 2');
      const rootStage2 = makeNode('主题', [
        hugeFree,
        pinnedLeftA,
        smallFree1,
        pinnedRightA,
        pinnedLeftB,
        smallFree2,
      ]);
      const stage2 = engine.calculate(rootStage2, { ...DEFAULT_LAYOUT_CONFIG }, 'both');

      expect((findNode(stage2.nodes, pinnedLeftA.id).data as { side?: string }).side).toBe('left');
      expect((findNode(stage2.nodes, pinnedLeftB.id).data as { side?: string }).side).toBe('left');
      expect((findNode(stage2.nodes, pinnedRightA.id).data as { side?: string }).side).toBe('right');
      // 左侧锚定节点的左边缘严格在根左侧（x < 0），右侧锚定节点的左边缘严格在根右侧（x > 0）
      expect(findNode(stage2.nodes, pinnedLeftA.id).position.x).toBeLessThan(0);
      expect(findNode(stage2.nodes, pinnedRightA.id).position.x).toBeGreaterThan(0);
      assertNoOverlaps(stage2.nodes);
    }
  });

  it('composes heterogeneous per-branch structureClass (balanced + fishbone + timeline + orgchart-vertical + nested logic-tree) with zero overlaps', () => {
    const rightFishbone = makeNode(
      '质量归因鱼骨分支',
      [
        makeNode('人员因素', [makeNode('培训不足'), makeNode('交接疏漏')]),
        makeNode('设备因素', [makeNode('传感器漂移'), makeNode('校准过期')]),
        makeNode('环境因素', [makeNode('湿度波动')]),
      ],
      { structureClass: 'fishbone', preferredSide: 'right' },
    );

    const leftFishbone = makeNode(
      '左侧镜像鱼骨分支',
      [
        makeNode('输入延迟', [makeNode('主线程长任务')]),
        makeNode('网络抖动', [makeNode('弱网重传')]),
      ],
      { structureClass: 'fishbone', preferredSide: 'left' },
    );

    const timelineBranch = makeNode(
      '里程碑时间轴分支',
      [
        makeNode('Q1 立项', [makeNode('需求冻结'), makeNode('原型评审')]),
        makeNode('Q2 研发', [makeNode('核心引擎落地'), makeNode('基准压测')]),
        makeNode('Q3 发布', [makeNode('灰度放量')]),
      ],
      { structureClass: 'timeline', preferredSide: 'right' },
    );

    const verticalOrgBranch = makeNode(
      '组织架构分支',
      [
        makeNode('平台研发组', [makeNode('内核小组'), makeNode('工具链小组')]),
        makeNode('设计体验组', [makeNode('交互组')]),
        makeNode('质量保障组'),
      ],
      { structureClass: 'orgchart-vertical', preferredSide: 'left' },
    );

    const nestedLogicWithFishbone = makeNode(
      '逻辑推演含嵌套鱼骨',
      [
        makeNode('前提假设', [makeNode('公理一'), makeNode('公理二')]),
        makeNode(
          '二级嵌套鱼骨',
          [
            makeNode('主因 A', [makeNode('细因 A1')]),
            makeNode('主因 B', [makeNode('细因 B1')]),
          ],
          { structureClass: 'fishbone' },
        ),
      ],
      { structureClass: 'logic-tree', preferredSide: 'right' },
    );

    const normalMindmapBranch = makeNode('常规思维导图分支', [
      makeNode('普通子节点 1', [makeNode('孙节点 1-1')]),
      makeNode('普通子节点 2'),
    ]);

    const mixedRoot = makeNode('全域异构混排总控图', [
      rightFishbone,
      leftFishbone,
      timelineBranch,
      verticalOrgBranch,
      nestedLogicWithFishbone,
      normalMindmapBranch,
    ]);

    expect(hasMixedSubtreeStructures(mixedRoot)).toBe(true);
    expect(hasMixedSubtreeStructures(normalMindmapBranch)).toBe(false);

    const result = balancedLayout.calculate(mixedRoot, { ...DEFAULT_LAYOUT_CONFIG }, 'both');

    // 1. 节点与边总数必须与全展开树严格相等（43 个节点，42 条树边）
    const countNodes = (node: MindMapNode): number =>
      1 + node.children.reduce((sum, c) => sum + countNodes(c), 0);
    const totalExpectedNodes = countNodes(mixedRoot);
    expect(result.nodes).toHaveLength(totalExpectedNodes);
    expect(result.edges).toHaveLength(totalExpectedNodes - 1);

    // 2. 根节点 childCount 不因内部虚拟宏节点折叠代理而少算
    const rootOut = findNode(result.nodes, mixedRoot.id);
    expect((rootOut.data as { childCount: number }).childCount).toBe(totalExpectedNodes - 1);

    // 3. 全图 43 个异构节点盒两两零碰撞
    assertNoOverlaps(result.nodes);

    // 4. 子引擎专属连线类型与平移后的鱼骨绝对坐标完整性校验
    const fishboneEdges = result.edges.filter((e) => e.type === 'fishbone');
    expect(fishboneEdges.length).toBeGreaterThanOrEqual(8);

    const rightFbRootNode = findNode(result.nodes, rightFishbone.id);
    const firstRibEdge = fishboneEdges.find(
      (e) => e.source === rightFishbone.id && e.target === rightFishbone.children[0].id,
    )!;
    const ribData = firstRibEdge.data as FishboneEdgeData;
    // 平移后 spineJunctionX 必须位于右侧鱼骨根节点的右侧（而非残留局部原点 0）
    expect(ribData.spineJunctionX).toBeGreaterThan(
      rightFbRootNode.position.x + (rightFbRootNode.width ?? 0),
    );
    expect(ribData.spineY).toBeCloseTo(
      rightFbRootNode.position.y + (rightFbRootNode.height ?? 0) / 2,
      4,
    );
    const svgPath = buildFishboneEdgePath(
      rightFbRootNode.position.x + (rightFbRootNode.width ?? 0),
      ribData.spineY!,
      findNode(result.nodes, rightFishbone.children[0].id).position.x,
      findNode(result.nodes, rightFishbone.children[0].id).position.y + 17,
      ribData,
    );
    expect(svgPath.startsWith('M ')).toBe(true);

    // 左侧鱼骨自动按 'left' 镜像展开，大骨节点应位于其分支根左侧
    const leftFbRootNode = findNode(result.nodes, leftFishbone.id);
    const leftFbChildNode = findNode(result.nodes, leftFishbone.children[0].id);
    expect(leftFbChildNode.position.x).toBeLessThan(leftFbRootNode.position.x);

    // 单向 TreeLayoutEngine 与 LogicTreeLayoutEngine 同样支持异构分支零重叠混排
    assertNoOverlaps(treeLayout.calculate(mixedRoot, { ...DEFAULT_LAYOUT_CONFIG }, 'right').nodes);
    assertNoOverlaps(treeLayout.calculate(mixedRoot, { ...DEFAULT_LAYOUT_CONFIG }, 'left').nodes);
    assertNoOverlaps(logicTreeLayout.calculate(mixedRoot, { ...DEFAULT_LAYOUT_CONFIG }, 'right').nodes);
  });

  it('maintains 100% parity between mindmapLayout.worker and main thread across all 8 engines and spacingTiers', () => {
    const root = makeNode('Worker 八引擎一致性验证', [
      makeNode('甲分支', [makeNode('甲-1'), makeNode('甲-2')], {
        preferredSide: 'left',
      }),
      makeNode(
        '乙鱼骨子分支',
        [makeNode('原因 1', [makeNode('细项')]), makeNode('原因 2')],
        { structureClass: 'fishbone', preferredSide: 'right' },
      ),
      makeNode('丙分支', [makeNode('丙-1')]),
    ]);

    const engineIds = [
      'tree',
      'balanced',
      'logic-tree',
      'logic-balanced',
      'orgchart-vertical',
      'orgchart-horizontal',
      'timeline',
      'fishbone',
    ] as const;

    let reqId = 1;
    for (const layoutId of engineIds) {
      const engine = LayoutRegistry.get(layoutId)!;
      expect(engine, `engine ${layoutId} registered`).toBeDefined();
      const cfg: LayoutConfig = {
        ...DEFAULT_LAYOUT_CONFIG,
        spacingTier: 'spacious',
      };
      const mainRes = engine.calculate(root, cfg, engine.defaultDirection);
      const workerResp = executeMindMapLayoutWorkerTask({
        requestId: reqId++,
        root,
        layoutId,
        direction: engine.defaultDirection,
        config: { ...DEFAULT_LAYOUT_CONFIG, spacingTier: 'spacious' },
      });

      expect('result' in workerResp).toBe(true);
      if ('result' in workerResp) {
        expect(workerResp.result.nodes.map((n) => ({ id: n.id, pos: n.position }))).toEqual(
          mainRes.nodes.map((n) => ({ id: n.id, pos: n.position })),
        );
        expect(workerResp.result.bounds).toEqual(mainRes.bounds);
      }
    }
  });

  it('[P0-2 & P1-1] fixes mixed Fishbone center handles, subRoot branch width, left-wing Timeline mirroring, and single-pass spacingTier scaling', () => {
    const fbSubRoot = makeNode(
      '质量异常分析',
      [
        makeNode('人员', [makeNode('培训不足'), makeNode('疲劳作业')]),
        makeNode('设备', [makeNode('治具磨损')]),
      ],
      { structureClass: 'fishbone', preferredSide: 'right' },
    );
    const leftTimelineSubRoot = makeNode(
      '演进里程碑',
      [
        makeNode('阶段一', [makeNode('立项评审'), makeNode('架构冻结')]),
        makeNode('阶段二', [makeNode('灰度发布')]),
      ],
      { structureClass: 'timeline', preferredSide: 'left' },
    );
    const root = makeNode('混合排布中心', [fbSubRoot, leftTimelineSubRoot]);

    expect(timelineLayout.directions).toEqual(['right', 'left']);

    const mixedRes = balancedLayout.calculate(root, { ...DEFAULT_LAYOUT_CONFIG }, 'both');
    assertNoOverlaps(mixedRes.nodes);

    const placedFbRoot = findNode(mixedRes.nodes, fbSubRoot.id);
    expect(placedFbRoot.width).toBe(calculateNodeWidth(fbSubRoot, DEFAULT_LAYOUT_CONFIG, false));
    expect((placedFbRoot.data as { forceBoxChrome?: boolean }).forceBoxChrome).toBe(true);

    for (const ribChild of fbSubRoot.children) {
      const placedRib = findNode(mixedRes.nodes, ribChild.id);
      const ribW = placedRib.width ?? 100;
      const ribH = placedRib.height ?? 36;
      expect((placedRib.data as { level: number }).level).toBeGreaterThanOrEqual(2);
      expect((placedRib.data as { forceBoxChrome?: boolean }).forceBoxChrome).toBe(true);
      const handles = computeStaticNodeHandles(
        placedRib.type,
        placedRib.data as Record<string, unknown>,
        ribW,
        ribH,
      );
      const targetHandle = handles.find((h) => h.type === 'target')!;
      const sourceHandle = handles.find((h) => h.type === 'source')!;
      // Target handle ('left'/'right') sits at box vertical center (height / 2 - 3), NOT underline (height - 2)
      expect(targetHandle.y).toBeCloseTo(ribH / 2 - 3, 4);
      // Source handle ('top'/'bottom') sits horizontally centered on box edge
      expect(sourceHandle.x).toBeCloseTo(ribW / 2 - 3, 4);
      for (const subLeaf of ribChild.children) {
        const placedSub = findNode(mixedRes.nodes, subLeaf.id);
        const subH = placedSub.height ?? 36;
        const subHandles = computeStaticNodeHandles(
          placedSub.type,
          placedSub.data as Record<string, unknown>,
          placedSub.width ?? 100,
          subH,
        );
        for (const sh of subHandles) {
          expect(sh.y).toBeCloseTo(subH / 2 - 3, 4);
        }
      }
    }

    const placedTlRoot = findNode(mixedRes.nodes, leftTimelineSubRoot.id);
    expect((placedTlRoot.data as { sourcePosition?: string }).sourcePosition).toBe('left');
    expect((placedTlRoot.data as { targetPosition?: string }).targetPosition).toBe('right');
    for (const phase of leftTimelineSubRoot.children) {
      const placedPhase = findNode(mixedRes.nodes, phase.id);
      expect(placedPhase.position.x + (placedPhase.width ?? 0)).toBeLessThanOrEqual(placedTlRoot.position.x);
      for (const subItem of phase.children) {
        const placedSub = findNode(mixedRes.nodes, subItem.id);
        expect(placedSub.position.x + (placedSub.width ?? 0)).toBeLessThanOrEqual(
          placedPhase.position.x + (placedPhase.width ?? 0),
        );
      }
    }

    const simpleRoot = makeNode('Root', [makeNode('Child')]);
    const spaciousCanvasCfg = buildCanvasLayoutConfig({
      layoutDirection: 'right',
      measuredNodeHeights: {},
      unnamedNodeLabel: 'Untitled',
      spacingTier: 'spacious',
      horizontalGap: 80,
      verticalGap: 24,
    });
    expect(spaciousCanvasCfg.horizontalGap).toBeCloseTo(105.6, 3);
    expect(spaciousCanvasCfg.verticalGap).toBeCloseTo(32.4, 3);

    const syncSpacious = treeLayout.calculate(simpleRoot, spaciousCanvasCfg, 'right');
    const rNode = findNode(syncSpacious.nodes, simpleRoot.id);
    const cNode = findNode(syncSpacious.nodes, simpleRoot.children[0].id);
    const actualGapX = cNode.position.x - (rNode.position.x + (rNode.width ?? 0));
    expect(actualGapX).toBeCloseTo(105.6, 3);

    const workerSpacious = executeMindMapLayoutWorkerTask({
      requestId: 99,
      root: simpleRoot,
      layoutId: 'tree',
      direction: 'right',
      config: JSON.parse(JSON.stringify(spaciousCanvasCfg)) as LayoutConfig,
    });
    expect('result' in workerSpacious).toBe(true);
    if ('result' in workerSpacious) {
      const wRoot = findNode(workerSpacious.result.nodes, simpleRoot.id);
      const wChild = findNode(workerSpacious.result.nodes, simpleRoot.children[0].id);
      expect(wChild.position.x - (wRoot.position.x + (wRoot.width ?? 0))).toBeCloseTo(105.6, 3);
    }
  });
});

it('keeps existing branches on their sides on append, collapse and re-expansion', () => {
  const initial = ['光反应', '碳反应', '影响因素'].map(name =>
    makeNode(name, [makeNode('one'), makeNode('two')]));
  const extra = makeNode('实验设计', Array.from({ length: 9 }, () => makeNode('气泡')));
  for (const engine of [balancedLayout, logicBalancedLayout]) {
    const sides = (children: MindMapNode[]) => {
      const result = engine.calculate(makeNode('中心', children), { ...DEFAULT_LAYOUT_CONFIG }, 'both');
      return children.map(child => findNode(result.nodes, child.id).data.side);
    };
    const expanded = sides([...initial, extra]);
    expect(expanded.slice(0, 3)).toEqual(sides(initial));
    expect(sides([{ ...initial[0], collapsed: true }, ...initial.slice(1), extra])).toEqual(expanded);
  }
});
