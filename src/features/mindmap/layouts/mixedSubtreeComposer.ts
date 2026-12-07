/**
 * 同画布分支异构子结构自底向上黑盒合成器（Per-Branch `node.structureClass`）
 *
 * 设计要点：
 * 1. 零开销快速通道：`hasMixedSubtreeStructures` 通过 `WeakMap<MindMapNode, boolean>` 缓存检测结果；
 *    当树中无任何展开的非根节点携带 `structureClass` 时，O(1) 立即短路返回 `null`，不引入任何对象分配。
 * 2. 自底向上子树黑盒合成（Bottom-Up Subtree Composition）：
 *    - 对设置 `structureClass` 且拥有可见子节点的分支节点 B，先用目标子引擎（fishbone / timeline /
 *      orgchart-vertical / orgchart-horizontal / logic-tree / tree）独立计算局部布局，获得精确外包围盒 `(subWidth, subHeight)`；
 *    - 在宿主布局树中将 B 替换为 `{ ...B, collapsed: true }` 虚拟宏节点（保留原始 `children` 引用，使祖先 `childCount` 100% 精确，
 *      同时通过 `macroNodeWidths` 与 `measuredNodeHeights` 将 `(subWidth, subHeight)` 注入初排、重叠消除、重居中与轮廓紧凑全管线）；
 *    - 宿主布局确定宏节点最终无碰撞槽位 `(macroX, macroY)` 后，将子引擎产出的节点与边整体平移对齐进该槽位
 *      （若分支最终落在左侧且子引擎支持向左镜像，自动按 `'left'` 方向产出镜像子树），同步平移 `FishboneEdgeData` 绝对坐标，
 *      数学上由 AABB 子集包含性严格保证同画布多结构零碰撞。
 */

import type { Edge, Node } from '@xyflow/react';
import type {
  LayoutConfig,
  LayoutResult,
  MindMapNode,
  SubtreeStructureClass,
} from '../types';
import type {
  ILayoutEngine,
  LayoutBoundsWithMeta,
  LayoutDirection,
} from '../registry/types';
import { LayoutRegistry } from '../registry';
import {
  applySpacingTierToConfig,
  calculatePlacedNodesBounds,
  type MacroLayoutConfig,
} from '../utils/layout/helpers';
import { MAX_TREE_DEPTH } from '../utils/layout/countDescendants';
import { FishboneLayoutEngine, type FishboneEdgeData } from './fishbone/FishboneLayoutEngine';
import { HorizontalOrgChartEngine } from './orgchart/HorizontalOrgChartEngine';
import { VerticalOrgChartEngine } from './orgchart/VerticalOrgChartEngine';
import { TimelineLayoutEngine } from './timeline/TimelineLayoutEngine';

const VALID_STRUCTURE_CLASSES = new Set<string>([
  'tree',
  'logic-tree',
  'orgchart-vertical',
  'orgchart-horizontal',
  'timeline',
  'fishbone',
]);

function isValidStructureClass(value: unknown): value is SubtreeStructureClass {
  return typeof value === 'string' && VALID_STRUCTURE_CLASSES.has(value);
}

const mixedPresenceCache = new WeakMap<MindMapNode, boolean>();

/**
 * 检测给定根节点之下是否存在至少一个需要异构子结构合成的可见非根分支（带 WeakMap O(1) 缓存）
 */
export function hasMixedSubtreeStructures(root: MindMapNode): boolean {
  const cached = mixedPresenceCache.get(root);
  if (cached !== undefined) {
    return cached;
  }

  if (root.collapsed || !root.children || root.children.length === 0) {
    mixedPresenceCache.set(root, false);
    return false;
  }

  let found = false;
  const stack: Array<{ node: MindMapNode; depth: number }> = [];
  for (let i = root.children.length - 1; i >= 0; i--) {
    stack.push({ node: root.children[i], depth: 1 });
  }

  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (depth > MAX_TREE_DEPTH) continue;
    const hasVisibleChildren = Boolean(!node.collapsed && node.children && node.children.length > 0);
    if (hasVisibleChildren && isValidStructureClass(node.structureClass)) {
      found = true;
      break;
    }
    if (hasVisibleChildren && depth < MAX_TREE_DEPTH) {
      for (let i = node.children.length - 1; i >= 0; i--) {
        stack.push({ node: node.children[i], depth: depth + 1 });
      }
    }
  }

  mixedPresenceCache.set(root, found);
  return found;
}

const fallbackEngines = new Map<SubtreeStructureClass, ILayoutEngine>();
const fallbackFactories = new Map<SubtreeStructureClass, () => ILayoutEngine>();

/**
 * 注册子结构引擎惰性兜底工厂（避免与 TreeLayoutEngine / LogicTreeLayoutEngine 产生循环引用）
 */
export function registerStructureEngineFallback(
  structureClass: SubtreeStructureClass,
  factory: () => ILayoutEngine,
): void {
  if (!fallbackFactories.has(structureClass)) {
    fallbackFactories.set(structureClass, factory);
  }
}

function resolveStructureEngine(
  structureClass: SubtreeStructureClass,
  hostFallbacks?: Partial<Record<SubtreeStructureClass, () => ILayoutEngine>>,
): ILayoutEngine | undefined {
  const fromRegistry = LayoutRegistry.get(structureClass);
  if (fromRegistry) return fromRegistry;

  const cached = fallbackEngines.get(structureClass);
  if (cached) return cached;

  let created: ILayoutEngine | undefined;
  const factory = hostFallbacks?.[structureClass] ?? fallbackFactories.get(structureClass);
  if (factory) {
    created = factory();
  } else {
    switch (structureClass) {
      case 'fishbone':
        created = new FishboneLayoutEngine();
        break;
      case 'timeline':
        created = new TimelineLayoutEngine();
        break;
      case 'orgchart-vertical':
        created = new VerticalOrgChartEngine();
        break;
      case 'orgchart-horizontal':
        created = new HorizontalOrgChartEngine();
        break;
      default:
        break;
    }
  }

  if (created) {
    fallbackEngines.set(structureClass, created);
  }
  return created;
}

function resolveSubEngineDirection(
  engine: ILayoutEngine,
  preferredSide: 'left' | 'right',
): LayoutDirection {
  if (engine.id === 'orgchart-vertical') {
    return 'down';
  }
  if (engine.directions.includes(preferredSide)) {
    return preferredSide;
  }
  return engine.defaultDirection;
}

/**
 * 为尚未内置接入合成器的子引擎（如 orgchart / timeline / fishbone 内部再嵌套异构子分支）执行递归合成
 */
function executeSubEngineBottomUp(
  subRoot: MindMapNode,
  engine: ILayoutEngine,
  config: LayoutConfig,
  side: 'left' | 'right',
  hostFallbacks?: Partial<Record<SubtreeStructureClass, () => ILayoutEngine>>,
): LayoutResult {
  const subDir = resolveSubEngineDirection(engine, side);
  const branchSizedConfig: MacroLayoutConfig = {
    ...config,
    rootNodeHeight: config.nodeHeight,
    subRootAsBranch: true,
  };

  // tree 与 logic-tree 自身 calculate 内部已接入 composeMixedSubtreeLayout，直接调用即可递归生效
  if (engine.id === 'tree' || engine.id === 'logic-tree' || !hasMixedSubtreeStructures(subRoot)) {
    return engine.calculate(subRoot, branchSizedConfig, subDir);
  }

  const nestedComposed = composeMixedSubtreeLayout({
    root: subRoot,
    config: branchSizedConfig,
    defaultBranchSide: side,
    hostFallbacks,
    runHostLayout: (proxyRoot, macroConfig) => engine.calculate(proxyRoot, macroConfig, subDir),
  });

  return nestedComposed ?? engine.calculate(subRoot, branchSizedConfig, subDir);
}

interface PreparedMixedBranch {
  branchNode: MindMapNode;
  engine: ILayoutEngine;
  initialSide: 'left' | 'right';
  initialResult: LayoutResult;
}

export interface ComposeMixedSubtreeParams {
  root: MindMapNode;
  config: LayoutConfig;
  /** 宿主布局对未指定侧分支的默认朝向（向右树传 'right'，向左树传 'left'，平衡树传 'right'） */
  defaultBranchSide: 'left' | 'right';
  /** 宿主引擎执行回调（接收将异构分支折叠为虚拟宏节点后的代理树与带宏尺寸覆盖的配置） */
  runHostLayout: (proxyRoot: MindMapNode, macroConfig: LayoutConfig) => LayoutResult;
  /** 可选惰性引擎工厂（供独立单测未调用 registerBuiltinLayouts 时解析 tree / logic-tree） */
  hostFallbacks?: Partial<Record<SubtreeStructureClass, () => ILayoutEngine>>;
}

function translateSubtreeEdges(edges: Edge[], dx: number, dy: number): Edge[] {
  return edges.map((edge) => {
    if (edge.type === 'fishbone' && edge.data) {
      const fb = edge.data as FishboneEdgeData;
      return {
        ...edge,
        data: {
          ...fb,
          ...(typeof fb.spineJunctionX === 'number'
            ? { spineJunctionX: fb.spineJunctionX + dx }
            : {}),
          ...(typeof fb.spineY === 'number' ? { spineY: fb.spineY + dy } : {}),
          ...(typeof fb.ribAttachX === 'number' ? { ribAttachX: fb.ribAttachX + dx } : {}),
          ...(typeof fb.ribHeaderAnchorX === 'number'
            ? { ribHeaderAnchorX: fb.ribHeaderAnchorX + dx }
            : {}),
          ...(typeof fb.ribHeaderAnchorY === 'number'
            ? { ribHeaderAnchorY: fb.ribHeaderAnchorY + dy }
            : {}),
        },
      };
    }
    return edge;
  });
}

/**
 * 若 `root` 下存在异构子结构分支，执行自底向上黑盒合成并返回最终无重叠 `LayoutResult`；
 * 若无异构分支，O(1) 返回 `null` 交由宿主引擎走零开销原路径。
 */
export function composeMixedSubtreeLayout(
  params: ComposeMixedSubtreeParams,
): LayoutResult | null {
  const { root, defaultBranchSide, runHostLayout, hostFallbacks } = params;
  if (!hasMixedSubtreeStructures(root)) {
    return null;
  }

  const effectiveConfig = applySpacingTierToConfig(params.config);
  const preparedById = new Map<string, PreparedMixedBranch>();
  const macroWidths: Record<string, number> = {
    ...(effectiveConfig as MacroLayoutConfig).macroNodeWidths,
  };
  const macroHeights: Record<string, number> = {
    ...effectiveConfig.measuredNodeHeights,
  };

  /**
   * 构造外层宿主布局所用的浅层代理树：
   * - 未含异构后代的子树直接原引用复用（零深拷贝，100% 保留 WeakMap 缓存）；
   * - 顶层异构分支节点替换为 `{ ...node, collapsed: true }` 虚拟宏节点，保留 `children` 保证祖先 `childCount` 准确。
   */
  const buildProxyTree = (
    node: MindMapNode,
    depth: number,
    inheritedSide: 'left' | 'right',
  ): MindMapNode => {
    if (depth > MAX_TREE_DEPTH || node.collapsed || !node.children || node.children.length === 0) {
      return node;
    }

    if (depth > 0 && isValidStructureClass(node.structureClass)) {
      const subEngine = resolveStructureEngine(node.structureClass, hostFallbacks);
      if (subEngine) {
        const candidateSide =
          depth === 1 && (node.preferredSide === 'left' || node.preferredSide === 'right')
            ? node.preferredSide
            : inheritedSide;
        const subResult = executeSubEngineBottomUp(
          node,
          subEngine,
          effectiveConfig,
          candidateSide,
          hostFallbacks,
        );
        preparedById.set(node.id, {
          branchNode: node,
          engine: subEngine,
          initialSide: candidateSide,
          initialResult: subResult,
        });
        macroWidths[node.id] = Math.max(effectiveConfig.nodeMinWidth, subResult.bounds.width);
        macroHeights[node.id] = Math.max(effectiveConfig.nodeHeight, subResult.bounds.height);
        return {
          ...node,
          collapsed: true,
        };
      }
    }

    let anyChildChanged = false;
    const nextChildren = new Array<MindMapNode>(node.children.length);
    for (let i = 0; i < node.children.length; i++) {
      const child = node.children[i];
      const childHintSide =
        depth === 0 && (child.preferredSide === 'left' || child.preferredSide === 'right')
          ? child.preferredSide
          : inheritedSide;
      const mapped = buildProxyTree(child, depth + 1, childHintSide);
      if (mapped !== child) {
        anyChildChanged = true;
      }
      nextChildren[i] = mapped;
    }

    return anyChildChanged ? { ...node, children: nextChildren } : node;
  };

  const proxyRoot = buildProxyTree(root, 0, defaultBranchSide);
  if (preparedById.size === 0) {
    return null;
  }

  const macroConfig: MacroLayoutConfig = {
    ...effectiveConfig,
    measuredNodeHeights: macroHeights,
    macroNodeWidths: macroWidths,
  };

  const outerResult = runHostLayout(proxyRoot, macroConfig);
  const mergedNodes: Node[] = [];
  const mergedEdges: Edge[] = [...outerResult.edges];
  let truncated = Boolean((outerResult.bounds as LayoutBoundsWithMeta).truncated);

  for (let i = 0; i < outerResult.nodes.length; i++) {
    const outerNode = outerResult.nodes[i];
    const prepared = preparedById.get(outerNode.id);
    if (!prepared) {
      mergedNodes.push(outerNode);
      continue;
    }

    const outerData = (outerNode.data ?? {}) as Record<string, unknown>;
    const outerSideRaw = outerData.side;
    const actualSide: 'left' | 'right' =
      outerSideRaw === 'left'
        ? 'left'
        : outerSideRaw === 'right'
          ? 'right'
          : outerData.targetPosition === 'right'
            ? 'left'
            : defaultBranchSide;

    const finalSubResult =
      actualSide !== prepared.initialSide && prepared.engine.directions.includes(actualSide)
        ? executeSubEngineBottomUp(
            prepared.branchNode,
            prepared.engine,
            effectiveConfig,
            actualSide,
            hostFallbacks,
          )
        : prepared.initialResult;

    if ((finalSubResult.bounds as LayoutBoundsWithMeta).truncated) {
      truncated = true;
    }

    const macroX = outerNode.position.x;
    const macroY = outerNode.position.y;
    const macroW = outerNode.width ?? finalSubResult.bounds.width;
    const dx =
      actualSide === 'left' && prepared.engine.directions.includes('left')
        ? macroX + macroW - finalSubResult.bounds.maxX
        : macroX - finalSubResult.bounds.minX;
    const dy = macroY - finalSubResult.bounds.minY;

    const baseLevel = typeof outerData.level === 'number' ? outerData.level : 1;
    const outerTargetPos =
      (outerData.targetPosition as 'left' | 'right' | 'top' | 'bottom' | undefined) ??
      (actualSide === 'left' ? 'right' : 'left');

    for (let j = 0; j < finalSubResult.nodes.length; j++) {
      const subNode = finalSubResult.nodes[j];
      const subData = (subNode.data ?? {}) as Record<string, unknown>;
      const isSubRoot = subNode.id === prepared.branchNode.id;
      const relLevel = typeof subData.level === 'number' ? subData.level : j === 0 ? 0 : 1;
      const subSourcePos = subData.sourcePosition as
        | 'left'
        | 'right'
        | 'top'
        | 'bottom'
        | 'both'
        | undefined;

      // 若子引擎自身出口方向恰好与父连线入口同侧（如左侧分支挂横向向右的时间轴），将入口改到顶侧避免进出线重叠
      const resolvedSubRootTarget =
        subSourcePos && subSourcePos === outerTargetPos ? 'top' : outerTargetPos;

      mergedNodes.push({
        ...subNode,
        type: 'branchNode',
        position: {
          x: subNode.position.x + dx,
          y: subNode.position.y + dy,
        },
        data: {
          ...subData,
          isRoot: false,
          level: baseLevel + relLevel,
          ...(outerSideRaw !== undefined ? { side: actualSide } : {}),
          ...(isSubRoot
            ? {
                collapsed: false,
                targetPosition: resolvedSubRootTarget,
                forceBoxChrome: true,
              }
            : {}),
        },
      });
    }

    const shiftedEdges = translateSubtreeEdges(finalSubResult.edges, dx, dy);
    for (let e = 0; e < shiftedEdges.length; e++) {
      mergedEdges.push(shiftedEdges[e]);
    }
  }

  const finalBounds: LayoutBoundsWithMeta = {
    ...calculatePlacedNodesBounds(mergedNodes),
    ...(truncated ? { truncated: true } : {}),
  };

  return {
    nodes: mergedNodes,
    edges: mergedEdges,
    bounds: finalBounds,
  };
}
