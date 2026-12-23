import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { getViewportForBounds, ViewportPortal, useViewportStore, type FitViewOptions, type Edge, type Node, type ReactFlowInstance } from '@xyflow/react';
import type { LayoutConfig, LayoutDirection, MindMapNode, SpacingTier } from '../../../types';
import type { ILayoutEngine, IStyleTheme } from '../../../registry/types';
import {
  DEFAULT_LAYOUT_CONFIG,
  REACTFLOW_CONFIG,
  ROOT_NODE_STYLE,
  calculateBaseNodeHeight,
  getBranchColor,
} from '../../../constants';
import { filterCompletedTree } from '../../../utils/hideCompleted';
import { applySpacingTierToConfig } from '../../../utils/layout/helpers';
import {
  computeExtendedEdgeAABB,
  queryCrossViewportEdgeVisibility,
} from '../../../utils/layout/subtreeCulling';
import { getCachedNodeIndex } from '../../../store/mindmapStoreHelpers';
import { pixelAlignLayoutResult } from '../../../hooks/useAsyncCanvasLayout';
import { computeLayoutNodesBounds } from '../../../hooks/useProgressiveLargeGraph';
import type { FollowViewport } from '../../../hooks/useViewportFollowContainerResize';
import { DEFAULT_MINDMAP_VIEWPORT, normalizeMindMapViewport } from '../../../utils/viewport';
import { prefersReducedMotion } from '@/styles/motion-springs';
import { computeAssociationCubicGeometry, type AssociationEdgeData } from '../edges/AssociationEdge';
import { buildFishboneEdgePath, type FishboneEdgeData } from '../../../layouts/fishbone';

import { touchReadingViewport } from './touchReadingViewport';

const HOVER_PATH_CLASS = 'mm-edge-hover-path';

/** 节点间距密度档位对应的水平/垂直缩放系数 */
export const SPACING_TIER_MULTIPLIERS: Readonly<
  Record<SpacingTier, { readonly h: number; readonly v: number }>
> = {
  compact: { h: 0.76, v: 0.72 },
  default: { h: 1, v: 1 },
  spacious: { h: 1.32, v: 1.35 },
};

/** 解析参与当前画布排版的有效子树根节点（支持分支聚焦与隐藏已完成任务） */
export function resolveCanvasLayoutRoot(
  root: MindMapNode | undefined,
  viewRootId: string | null,
  hideCompleted: boolean,
): MindMapNode | undefined {
  if (!root) return undefined;
  let layoutRoot = root;
  if (viewRootId) {
    const focused = getCachedNodeIndex(root).nodeById.get(viewRootId);
    if (focused) layoutRoot = focused;
  }
  if (hideCompleted) layoutRoot = filterCompletedTree(layoutRoot);
  return layoutRoot;
}

/** 构造注入了 spacingTier 缩放系数与主题基础高度的 LayoutConfig */
export function buildCanvasLayoutConfig(params: {
  layoutDirection: LayoutDirection;
  activeTheme?: IStyleTheme | undefined;
  branchBaseHeight?: number;
  leafBaseHeight?: number;
  measuredNodeHeights: Record<string, number>;
  unnamedNodeLabel: string;
  spacingTier?: SpacingTier;
  horizontalGap?: number;
  verticalGap?: number;
}): LayoutConfig {
  const {
    layoutDirection,
    activeTheme,
    branchBaseHeight,
    leafBaseHeight,
    measuredNodeHeights,
    unnamedNodeLabel,
    spacingTier = 'default',
    horizontalGap,
    verticalGap,
  } = params;
  const resolvedBranchBaseHeight =
    branchBaseHeight ?? calculateBaseNodeHeight(activeTheme?.node?.branch, 15, '6px 12px');
  const resolvedLeafBaseHeight =
    leafBaseHeight ?? calculateBaseNodeHeight(activeTheme?.node?.leaf, 14, '4px 8px');
  const baseHorizontal = horizontalGap ?? DEFAULT_LAYOUT_CONFIG.horizontalGap;
  const baseVertical = verticalGap ?? DEFAULT_LAYOUT_CONFIG.verticalGap;

  // 统一交由 applySpacingTierToConfig 执行单次幂等缩放（附带 _spacingTierApplied 标记，防止主线程与 Worker 二次累乘）
  return applySpacingTierToConfig({
    ...DEFAULT_LAYOUT_CONFIG,
    horizontalGap: baseHorizontal,
    verticalGap: baseVertical,
    direction: layoutDirection,
    nodeHeight: Math.max(
      DEFAULT_LAYOUT_CONFIG.nodeHeight,
      resolvedBranchBaseHeight,
      resolvedLeafBaseHeight,
    ),
    rootNodeHeight: Math.max(
      DEFAULT_LAYOUT_CONFIG.rootNodeHeight,
      calculateBaseNodeHeight(ROOT_NODE_STYLE, 18, '12px 24px'),
    ),
    measuredNodeHeights,
    unnamedNodeLabel,
    spacingTier,
  });
}

/** 为布局引擎产出的树连线预置 selectable: false 与 kind: 'tree' 标识 */
export function normalizeTreeEdges(rawEdges: Edge[]): Edge[] {
  if (rawEdges.length === 0) return rawEdges;
  return rawEdges.map((edge) => ({
    ...edge,
    selectable: false,
    data: { ...(edge.data as object | undefined), kind: 'tree' as const },
  }));
}

/** 计算像素对齐后的画布布局节点与树边（树边预置 selectable: false 与 kind: 'tree'，避免渲染期二次克隆） */
export function computeCanvasLayout(params: {
  root: MindMapNode | undefined;
  viewRootId: string | null;
  hideCompleted: boolean;
  layoutId: string;
  layoutDirection: string;
  layoutEngine: ILayoutEngine | undefined;
  activeTheme?: IStyleTheme | undefined;
  branchBaseHeight?: number;
  leafBaseHeight?: number;
  measuredNodeHeights: Record<string, number>;
  unnamedNodeLabel: string;
  spacingTier?: SpacingTier;
}): { nodes: Node[]; edges: Edge[] } {
  const {
    root,
    viewRootId,
    hideCompleted,
    layoutId,
    layoutDirection,
    layoutEngine,
    activeTheme,
    branchBaseHeight,
    leafBaseHeight,
    measuredNodeHeights,
    unnamedNodeLabel,
    spacingTier = 'default',
  } = params;
  if (!root || !layoutEngine) {
    if (root && !layoutEngine) {
      console.warn(`Layout engine "${layoutId}" not found and no default available`);
    }
    return { nodes: [], edges: [] };
  }

  const validDirection = layoutEngine.directions.includes(layoutDirection as LayoutDirection)
    ? (layoutDirection as LayoutDirection)
    : layoutEngine.defaultDirection;

  const layoutConfig = buildCanvasLayoutConfig({
    layoutDirection: validDirection,
    activeTheme,
    branchBaseHeight,
    leafBaseHeight,
    measuredNodeHeights,
    unnamedNodeLabel,
    spacingTier,
  });

  const layoutRoot = resolveCanvasLayoutRoot(root, viewRootId, hideCompleted);
  if (!layoutRoot) return { nodes: [], edges: [] };

  const layoutResult = layoutEngine.calculate(layoutRoot, layoutConfig, validDirection);
  const aligned = pixelAlignLayoutResult(layoutResult, true);
  return { nodes: aligned.nodes, edges: normalizeTreeEdges(aligned.edges) };
}

/** 计算新节点生长动画起点（父节点中心） */
export function computeNodeSpawnOrigin(
  node: Node,
  parentIdByNodeId: ReadonlyMap<string, string>,
  layoutNodeById: ReadonlyMap<string, Node>,
): { x: number; y: number } | undefined {
  if (node.className && /\bagent-(?:entering|exiting)\b/.test(node.className)) {
    return undefined;
  }
  const parentId = parentIdByNodeId.get(node.id);
  const parent = parentId ? layoutNodeById.get(parentId) : undefined;
  if (!parent) return undefined;
  const parentW = (parent.width as number | undefined) ?? parent.measured?.width ?? 100;
  const parentH = (parent.height as number | undefined) ?? parent.measured?.height ?? 36;
  const nodeW = (node.width as number | undefined) ?? node.measured?.width ?? 100;
  const nodeH = (node.height as number | undefined) ?? node.measured?.height ?? 36;
  return {
    x: parent.position.x + parentW / 2 - nodeW / 2,
    y: parent.position.y + parentH / 2 - nodeH / 2,
  };
}

/** 基于当前激活主题色板构建 MiniMap 分支配色表（自动同步暗色/主题切换） */
export function buildMinimapBranchColorMap(
  branchIndexById: ReadonlyMap<string, number>,
  palette: readonly string[] | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!palette || palette.length === 0) return map;
  branchIndexById.forEach((index, id) => {
    map.set(id, palette[index % palette.length]);
  });
  return map;
}

/** 视图根一级分支索引映射（供 BranchNode、彩虹分支连线与 MiniMap 复用，O(n) 单次构建） */
export function computeBranchIndexMap(
  root: MindMapNode,
  viewRootId: string | null,
): Map<string, number> {
  const map = new Map<string, number>();
  let branchRoot = root;
  if (viewRootId) {
    const focused = getCachedNodeIndex(root).nodeById.get(viewRootId);
    if (focused) branchRoot = focused;
  }
  branchRoot.children.forEach((branch, index) => {
    const stack: MindMapNode[] = [branch];
    while (stack.length > 0) {
      const current = stack.pop()!;
      map.set(current.id, index);
      for (const child of current.children) stack.push(child);
    }
  });
  return map;
}

/**
 * 聚光灯专注模式（spotlightMode）激活节点集合（O(N) 复杂度）：
 * 包含所有当前选中节点 + 其完整祖先链 + 其全部已展开后代子树；
 * 当 spotlightMode 关闭或选区为空时返回 null（绝不暗化画布）。
 */
export function computeSelectionSpotlightActiveIds(
  root: MindMapNode,
  spotlightMode: boolean,
  selectedNodeIds: readonly string[],
): Set<string> | null {
  if (!spotlightMode || selectedNodeIds.length === 0) return null;
  const { nodeById, parentById } = getCachedNodeIndex(root);
  const active = new Set<string>();
  const ancestorVisited = new Set<string>();
  const descendantVisited = new Set<string>();

  for (let i = 0; i < selectedNodeIds.length; i += 1) {
    const selId = selectedNodeIds[i]!;
    const target = nodeById.get(selId);
    if (!target) continue;

    let curId: string | undefined = selId;
    while (curId && !ancestorVisited.has(curId)) {
      ancestorVisited.add(curId);
      active.add(curId);
      const parent = parentById.get(curId);
      if (!parent) break;
      curId = parent.id;
    }

    if (!descendantVisited.has(target.id)) {
      const stack: MindMapNode[] = [target];
      while (stack.length > 0) {
        const current = stack.pop()!;
        if (descendantVisited.has(current.id)) continue;
        descendantVisited.add(current.id);
        active.add(current.id);
        if (!current.collapsed && current.children.length > 0) {
          for (let c = current.children.length - 1; c >= 0; c -= 1) {
            stack.push(current.children[c]!);
          }
        }
      }
    }
  }

  return active.size > 0 ? active : null;
}

/** Spotlight 激活节点集合（优先分支演示模式，其次选区聚光灯专注模式） */
export function computeSpotlightActiveIds(
  root: MindMapNode,
  viewRootId: string | null,
  presentationMode: boolean,
  presentationBranchId: string | null,
  spotlightMode = false,
  selectedNodeIds: readonly string[] = [],
): Set<string> | null {
  if (presentationMode && presentationBranchId) {
    const branchNode = getCachedNodeIndex(root).nodeById.get(presentationBranchId);
    if (!branchNode) return null;
    const active = new Set<string>([root.id]);
    if (viewRootId) active.add(viewRootId);
    const stack: MindMapNode[] = [branchNode];
    while (stack.length > 0) {
      const current = stack.pop()!;
      active.add(current.id);
      for (const child of current.children) stack.push(child);
    }
    return active;
  }
  if (!presentationMode && spotlightMode && selectedNodeIds.length > 0) {
    return computeSelectionSpotlightActiveIds(root, spotlightMode, selectedNodeIds);
  }
  return null;
}

/** 处理 Alt+Click（macOS Option+Click）节点：选中聚焦该节点并切换/开启聚光灯专注模式 */
export function tryHandleSpotlightAltClick(params: {
  event: React.MouseEvent;
  nodeId: string;
  associatingFromId: string | null;
  presentationMode: boolean;
  reciteMode: boolean;
  prevFocusedNodeIdRef: React.MutableRefObject<string | null>;
  clearSelectedAssociations: () => void;
  getSpotlightState: () => {
    spotlightMode: boolean;
    selection: string[];
    setSelection: (ids: string[]) => void;
    setFocusedNodeId: (id: string | null) => void;
    setSpotlightMode: (enabled: boolean) => void;
  };
}): boolean {
  const {
    event,
    nodeId,
    associatingFromId,
    presentationMode,
    reciteMode,
    prevFocusedNodeIdRef,
    clearSelectedAssociations,
    getSpotlightState,
  } = params;
  if (!event.altKey || associatingFromId || presentationMode || reciteMode) {
    return false;
  }
  event.preventDefault();
  event.stopPropagation();
  const state = getSpotlightState();
  const wasSoleSpotlightTarget =
    state.spotlightMode && state.selection.length === 1 && state.selection[0] === nodeId;
  prevFocusedNodeIdRef.current = nodeId;
  clearSelectedAssociations();
  state.setSelection([nodeId]);
  state.setFocusedNodeId(nodeId);
  state.setSpotlightMode(!wasSoleSpotlightTarget);
  return true;
}

export interface BuildStyledCanvasEdgesParams {
  allEdges: Edge[];
  layoutNodeById: ReadonlyMap<string, Node>;
  ancestorPathEdgeKeys: Set<string> | null;
  focusedNodeId: string | null;
  useBranchPalette: boolean;
  branchIndexById: ReadonlyMap<string, number>;
  isDarkTheme: boolean;
  spotlightActiveIds: Set<string> | null;
  /** 是否开启层级连线粗细渐缩（默认 true） */
  taperedEdges?: boolean;
  /** 上一帧已着色的边索引（用于结构共享复用未变化边引用，避免切焦点触发全图边重渲染） */
  prevEdgesById?: ReadonlyMap<string, Edge>;
}

/**
 * 构建画布最终边样式：
 * - 建筑感层级渐缩描边与透明度（支持 taperedEdges 开关与 data.tapered / data.targetDepth 契约）
 * - 焦点祖先路径高亮（.mm-edge-ancestor-path）+ 焦点出边强调（emphasized）
 * - 矿物彩虹分支连线（仅 colorful / colorful-dark 等 useBranchPalette 主题）
 * - CSS 变量回退槽位（--mm-hover-*），供零重渲染悬停路径类名直接覆盖
 * - Spotlight 演示/聚光灯模式非激活边淡化（.mm-spotlight-dimmed + data.dimmedBySpotlight）
 * - 结构共享：若边拓扑、类名、强调态与样式均未变，直接复用 prevEdgesById 中的旧引用
 */
export function buildStyledCanvasEdges({
  allEdges,
  layoutNodeById,
  ancestorPathEdgeKeys,
  focusedNodeId,
  useBranchPalette,
  branchIndexById,
  isDarkTheme,
  spotlightActiveIds,
  taperedEdges = true,
  prevEdgesById,
}: BuildStyledCanvasEdgesParams): Edge[] {
  const resolvedTapered = Boolean(taperedEdges);
  return allEdges.map((edge) => {
    const isAssociation = (edge.data as { kind?: string } | undefined)?.kind === 'association';
    const edgeKey = `${edge.source}->${edge.target}`;
    const sourceNode = layoutNodeById.get(edge.source);
    const sourceLevel = sourceNode
      ? sourceNode.type === 'rootNode' || sourceNode.type === 'root'
        ? 0
        : ((sourceNode.data as { level?: number } | undefined)?.level ?? 1)
      : 0;
    const targetNode = layoutNodeById.get(edge.target);
    const rawTargetLevel = (targetNode?.data as { level?: number } | undefined)?.level;
    const targetDepth =
      typeof rawTargetLevel === 'number' && rawTargetLevel >= 1
        ? rawTargetLevel
        : sourceLevel + 1;
    const taperedStrokeWidth = resolvedTapered
      ? sourceLevel === 0
        ? 1.8
        : sourceLevel === 1
          ? 1.35
          : 1.05
      : 1.5;
    const taperedOpacity = resolvedTapered
      ? sourceLevel === 0
        ? 0.92
        : sourceLevel === 1
          ? 0.78
          : 0.65
      : 0.85;
    const isAncestorPath = !isAssociation && !!ancestorPathEdgeKeys?.has(edgeKey);
    const isEmphasized =
      !isAssociation && !isAncestorPath && !!focusedNodeId && edge.source === focusedNodeId;

    let branchStroke: string | undefined;
    if (!isAssociation && !isAncestorPath && useBranchPalette) {
      const branchIdx = branchIndexById.get(edge.target) ?? branchIndexById.get(edge.source);
      if (branchIdx !== undefined) {
        branchStroke = getBranchColor(branchIdx, Math.max(0, sourceLevel), isDarkTheme);
      }
    }

    const isSpotlightDimmed =
      !!spotlightActiveIds &&
      !(spotlightActiveIds.has(edge.source) && spotlightActiveIds.has(edge.target));

    const classes: string[] = [];
    if (edge.className) classes.push(edge.className);
    if (isAncestorPath) classes.push('mm-edge-ancestor-path');
    if (isSpotlightDimmed) classes.push('mm-spotlight-dimmed');
    const nextClassName = classes.length > 0 ? classes.join(' ') : undefined;

    const baseStroke =
      branchStroke ?? (edge.style?.stroke as string | undefined) ?? 'var(--mm-edge)';
    const nextStyle = isAssociation
      ? { ...edge.style, opacity: edge.selected ? 1 : 0.72 }
      : isAncestorPath
        ? {
            ...edge.style,
            stroke: 'var(--mm-edge-active, var(--mm-primary))',
            strokeWidth: 2.25,
            opacity: 1,
          }
        : {
            ...edge.style,
            stroke: `var(--mm-hover-stroke, ${baseStroke})`,
            strokeWidth: `var(--mm-hover-stroke-width, ${taperedStrokeWidth}px)`,
            opacity: `var(--mm-hover-opacity, ${taperedOpacity})` as unknown as number,
          };

    const prevEdge = prevEdgesById?.get(edge.id);
    if (
      prevEdge &&
      prevEdge.source === edge.source &&
      prevEdge.target === edge.target &&
      prevEdge.type === edge.type &&
      prevEdge.sourceHandle === edge.sourceHandle &&
      prevEdge.targetHandle === edge.targetHandle &&
      prevEdge.selected === edge.selected &&
      prevEdge.selectable === edge.selectable &&
      prevEdge.className === nextClassName &&
      prevEdge.style?.stroke === nextStyle.stroke &&
      prevEdge.style?.strokeWidth === nextStyle.strokeWidth &&
      prevEdge.style?.opacity === nextStyle.opacity
    ) {
      if (isAssociation) {
        if (prevEdge.data === edge.data) return prevEdge;
      } else {
        const prevData = prevEdge.data as
          | {
              sourceLevel?: number;
              targetDepth?: number;
              tapered?: boolean;
              dimmedBySpotlight?: boolean;
              emphasized?: boolean;
            }
          | undefined;
        if (
          prevData?.sourceLevel === sourceLevel &&
          prevData?.targetDepth === targetDepth &&
          prevData?.tapered === resolvedTapered &&
          prevData?.dimmedBySpotlight === isSpotlightDimmed &&
          Boolean(prevData?.emphasized) === isEmphasized
        ) {
          return prevEdge;
        }
      }
    }

    return {
      ...edge,
      className: nextClassName,
      data: isAssociation
        ? edge.data
        : {
            ...(edge.data as object | undefined),
            sourceLevel,
            targetDepth,
            tapered: resolvedTapered,
            dimmedBySpotlight: isSpotlightDimmed,
            ...(isEmphasized ? { emphasized: true } : {}),
          },
      style: nextStyle,
    };
  });
}

type StyledCanvasEdgesOptions = Omit<BuildStyledCanvasEdgesParams, 'allEdges' | 'prevEdgesById'> & {
  edges: Edge[];
  associationEdges: Edge[];
};

/** 切换焦点时只重算祖先链和当前出边，离开焦点的边直接回到基础样式。 */
export function useStyledCanvasEdges({
  edges, associationEdges, layoutNodeById, ancestorPathEdgeKeys, focusedNodeId,
  useBranchPalette, branchIndexById, isDarkTheme, spotlightActiveIds, taperedEdges,
}: StyledCanvasEdgesOptions): Edge[] {
  const previousBase = useRef(new Map<string, Edge>());
  const options = useMemo(() => ({
    layoutNodeById, useBranchPalette, branchIndexById, isDarkTheme, spotlightActiveIds, taperedEdges,
  }), [layoutNodeById, useBranchPalette, branchIndexById, isDarkTheme, spotlightActiveIds, taperedEdges]);
  const base = useMemo(() => {
    const styled = buildStyledCanvasEdges({
      ...options,
      allEdges: associationEdges.length ? [...edges, ...associationEdges] : edges,
      focusedNodeId: null,
      ancestorPathEdgeKeys: null,
      prevEdgesById: previousBase.current,
    });
    const byId = new Map<string, Edge>();
    for (const edge of styled) byId.set(edge.id, edge);
    previousBase.current = byId;
    return styled;
  }, [edges, associationEdges, options]);

  return useMemo(() => {
    if (!focusedNodeId) return base;
    const indices: number[] = [];
    const affected: Edge[] = [];
    for (let i = 0; i < edges.length; i++) {
      const edge = edges[i];
      if (edge.source === focusedNodeId || ancestorPathEdgeKeys?.has(`${edge.source}->${edge.target}`)) {
        indices.push(i);
        affected.push(edge);
      }
    }
    if (!affected.length) return base;
    const highlighted = buildStyledCanvasEdges({
      ...options, allEdges: affected, focusedNodeId, ancestorPathEdgeKeys,
    });
    const result = base.slice();
    for (let i = 0; i < indices.length; i++) result[indices[i]] = highlighted[i];
    return result;
  }, [base, edges, options, focusedNodeId, ancestorPathEdgeKeys]);
}

/**
 * O(depth) 回溯节点 -> 根的树边键列表（"parent->child"），
 * 优先使用传入的 parentIdByNodeId，缺省走 WeakMap 缓存树索引 getCachedNodeIndex(root)。
 */
function collectAncestorEdgeKeysFast(
  root: MindMapNode,
  nodeId: string,
  parentIdByNodeId?: ReadonlyMap<string, string>,
): string[] {
  const keys: string[] = [];
  const visited = new Set<string>();
  if (parentIdByNodeId && parentIdByNodeId.has(nodeId)) {
    let cur: string | undefined = nodeId;
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      const parentId = parentIdByNodeId.get(cur);
      if (!parentId) break;
      keys.push(`${parentId}->${cur}`);
      cur = parentId;
    }
    return keys;
  }

  const parentById = getCachedNodeIndex(root).parentById;
  let cur: string | null = nodeId;
  while (cur && !visited.has(cur)) {
    visited.add(cur);
    const parent = parentById.get(cur);
    if (!parent) break;
    keys.push(`${parent.id}->${cur}`);
    cur = parent.id;
  }
  return keys;
}

/** 计算节点 -> 根的祖先链树边键集合（"parent->child"），O(depth) 复杂度 */
export function computeAncestorPathEdgeKeys(
  root: MindMapNode,
  nodeId: string | null,
  parentIdByNodeId?: ReadonlyMap<string, string>,
): Set<string> | null {
  if (!nodeId) return null;
  const edgeKeys = collectAncestorEdgeKeysFast(root, nodeId, parentIdByNodeId);
  if (edgeKeys.length === 0) return null;
  return new Set(edgeKeys);
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export interface UseCanvasHoverPathOptions {
  canvasContainerRef: React.RefObject<HTMLDivElement | null>;
  root: MindMapNode;
  edges: Edge[];
  parentIdByNodeId?: ReadonlyMap<string, string>;
  focusedNodeId: string | null;
  ancestorPathEdgeKeys: Set<string> | null;
  isCoarsePointer: boolean;
  isDragging: boolean;
}

export interface UseCanvasHoverPathResult {
  onNodeMouseEnter: (_: React.MouseEvent, node: Node) => void;
  onNodeMouseLeave: () => void;
  clearHoverPath: () => void;
}

/**
 * 零 React 重渲染的悬停祖先路径高亮：
 * - O(depth) 父指针回溯 + DOM classList 操作，0 state 更新，0 styledEdges 重建；
 * - 通过 ref 读取动态状态，保持 onNodeMouseEnter / onNodeMouseLeave 引用恒定，不击穿 ReactFlow 内部 memo。
 */
export function useCanvasHoverPath({
  canvasContainerRef,
  root,
  edges,
  parentIdByNodeId,
  focusedNodeId,
  ancestorPathEdgeKeys,
  isCoarsePointer,
  isDragging,
}: UseCanvasHoverPathOptions): UseCanvasHoverPathResult {
  const activeEdgeElsRef = useRef<Element[]>([]);

  const edgeIdByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const edge of edges) {
      map.set(`${edge.source}->${edge.target}`, edge.id);
    }
    return map;
  }, [edges]);

  const liveRef = useRef({
    root,
    parentIdByNodeId,
    edgeIdByKey,
    focusedNodeId,
    ancestorPathEdgeKeys,
    isCoarsePointer,
    isDragging,
  });
  liveRef.current = {
    root,
    parentIdByNodeId,
    edgeIdByKey,
    focusedNodeId,
    ancestorPathEdgeKeys,
    isCoarsePointer,
    isDragging,
  };

  const clearHoverPath = useCallback(() => {
    const active = activeEdgeElsRef.current;
    if (active.length === 0) return;
    for (let i = 0; i < active.length; i++) {
      active[i].classList.remove(HOVER_PATH_CLASS);
    }
    activeEdgeElsRef.current = [];
  }, []);

  const onNodeMouseEnter = useCallback(
    (_: React.MouseEvent, node: Node) => {
      const {
        root: curRoot,
        parentIdByNodeId: curParentMap,
        edgeIdByKey: curEdgeMap,
        focusedNodeId: curFocusedId,
        ancestorPathEdgeKeys: curAncestorKeys,
        isCoarsePointer,
        isDragging: curDragging,
      } = liveRef.current;
      if (isCoarsePointer) return;
      clearHoverPath();
      if (curDragging || !node.id || node.id === curFocusedId) return;

      const container = canvasContainerRef.current;
      if (!container) return;

      const edgeKeys = collectAncestorEdgeKeysFast(curRoot, node.id, curParentMap);
      if (edgeKeys.length === 0) return;

      const nextActive: Element[] = [];
      for (let i = 0; i < edgeKeys.length; i++) {
        const edgeKey = edgeKeys[i]!;
        if (curAncestorKeys?.has(edgeKey)) continue;
        const edgeId = curEdgeMap.get(edgeKey);
        if (!edgeId) continue;
        const el = container.querySelector(
          `.react-flow__edge[data-id="${escapeAttrValue(edgeId)}"]`,
        );
        if (el) {
          el.classList.add(HOVER_PATH_CLASS);
          nextActive.push(el);
        }
      }
      activeEdgeElsRef.current = nextActive;
    },
    [canvasContainerRef, clearHoverPath],
  );

  const onNodeMouseLeave = useCallback(() => {
    clearHoverPath();
  }, [clearHoverPath]);

  // 拖拽开始、切换触屏或拓扑/焦点变更时清理悬停路径，防止残留高亮
  useEffect(() => {
    clearHoverPath();
  }, [isDragging, isCoarsePointer, focusedNodeId, edgeIdByKey, clearHoverPath]);

  useEffect(() => clearHoverPath, [clearHoverPath]);

  return useMemo(
    () => ({
      onNodeMouseEnter,
      onNodeMouseLeave,
      clearHoverPath,
    }),
    [onNodeMouseEnter, onNodeMouseLeave, clearHoverPath],
  );
}

export function useCanvasFitView(
  canvasContainerRef: React.RefObject<HTMLElement | null>,
  isCanvasReady: boolean,
  reactFlowInstance: ReactFlowInstance,
  autoFitViewportRef: React.MutableRefObject<FollowViewport | null>,
) {
  return useCallback(
    (duration: number, padding: FitViewOptions['padding'] = REACTFLOW_CONFIG.fitViewPadding, options?: { layoutNodes?: readonly Node[]; minZoom?: number }): boolean => {
      const rect = canvasContainerRef.current?.getBoundingClientRect();
      if (
        !isCanvasReady ||
        window.document.visibilityState === 'hidden' ||
        !rect ||
        rect.width <= 1 ||
        rect.height <= 1
      ) {
        return false;
      }
      autoFitViewportRef.current = null;
      const minZoom = options?.minZoom ?? REACTFLOW_CONFIG.minZoom;
      const bounds = options?.layoutNodes && computeLayoutNodesBounds(options.layoutNodes);
      const fit = bounds
        ? reactFlowInstance.setViewport(
            getViewportForBounds(bounds, rect.width, rect.height, minZoom, 1, padding),
            { duration },
          )
        : reactFlowInstance.fitView({ padding, duration, minZoom, maxZoom: 1 });
      void Promise.resolve(fit).then((fitted) => {
        if (fitted) {
          autoFitViewportRef.current = normalizeMindMapViewport(reactFlowInstance.getViewport());
        }
      });
      return true;
    },
    [canvasContainerRef, isCanvasReady, reactFlowInstance, autoFitViewportRef],
  );
}

export interface UseCanvasViewportLifecycleOptions {
  touchBranchRootId?: string | null;
  touchParents?: ReadonlyMap<string, string>;
  canvasContainerRef?: React.RefObject<HTMLElement | null>;
  safeInitialViewport: FollowViewport | null;
  focusedNodeId: string | null;
  prevFocusedNodeIdRef: React.MutableRefObject<string | null>;
  hasFitViewRef: React.MutableRefObject<boolean>;
  autoFitViewportRef: React.MutableRefObject<FollowViewport | null>;
  nodesLength: number;
  isCanvasReady: boolean;
  isLargeGraph: boolean;
  isProgressiveComplete: boolean;
  isLayoutComputing: boolean;
  layoutNodes: Node[];
  layoutNodeById: ReadonlyMap<string, Node>;
  effectiveRootId: string;
  layoutId: string;
  layoutDirection: string;
  spacingTier: SpacingTier;
  reciteMode: boolean;
  readableFitMinZoom: number;
  reactFlowInstance: ReactFlowInstance;
  fitVisibleNodes: ReturnType<typeof useCanvasFitView>;
  ensureNodeVisible: (nodeId: string, mode?: 'intersecting' | 'fully') => void;
}

/** 聚合画布初始视口恢复、首帧 fitView、布局/间距切换跟随、聚焦居中与背诵模式自适应副作用 */
export function useCanvasViewportLifecycle({
  touchBranchRootId,
  touchParents, canvasContainerRef,
  safeInitialViewport,
  focusedNodeId,
  prevFocusedNodeIdRef,
  hasFitViewRef,
  autoFitViewportRef,
  nodesLength,
  isCanvasReady,
  isLargeGraph,
  isProgressiveComplete,
  isLayoutComputing,
  layoutNodes,
  layoutNodeById,
  effectiveRootId,
  layoutId,
  layoutDirection,
  spacingTier,
  reciteMode,
  readableFitMinZoom,
  reactFlowInstance,
  fitVisibleNodes,
  ensureNodeVisible,
}: UseCanvasViewportLifecycleOptions): void {
  useEffect(() => {
    if (!safeInitialViewport) return;
    reactFlowInstance.setViewport(safeInitialViewport, { duration: 0 });
    if (focusedNodeId) prevFocusedNodeIdRef.current = focusedNodeId;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅挂载时恢复一次
  }, []);

  // 初始 fitView
  useEffect(() => {
    if (nodesLength === 0 || !isCanvasReady || hasFitViewRef.current) return;
    const canvas = canvasContainerRef?.current;
    if (touchParents && canvas && layoutNodes.length > 1 && !reciteMode) {
      const formatBar = isLargeGraph
        ? canvas.closest('.mm-content-stage')?.querySelector<HTMLElement>('.mm-format-dock')
        : null;
      const initial = touchReadingViewport(layoutNodes, effectiveRootId, focusedNodeId, touchParents, {
        width: canvas.clientWidth, height: canvas.clientHeight,
      }, formatBar?.offsetHeight);
      if (initial) {
        hasFitViewRef.current = true;
        prevFocusedNodeIdRef.current = focusedNodeId;
        // 阅读视口旋转时锚定当前内容。只有用户显式适应全图后才跟随画布重新 fit。
        autoFitViewportRef.current = null;
        void reactFlowInstance.setViewport(initial, { duration: 0 });
        return;
      }
    }
    if (isLargeGraph && !isProgressiveComplete) {
      const bounds = computeLayoutNodesBounds(layoutNodes);
      if (bounds) {
        void Promise.resolve(reactFlowInstance.fitBounds(bounds, { padding: REACTFLOW_CONFIG.fitViewPadding, duration: 0 })).then((fitted) => {
          if (!fitted) return;
          const fittedViewport = normalizeMindMapViewport(reactFlowInstance.getViewport());
          if (fittedViewport && fittedViewport.zoom < readableFitMinZoom) {
            const rootLayoutNode = layoutNodeById.get(effectiveRootId) ?? layoutNodes[0];
            if (rootLayoutNode) {
              const nodeWidth = rootLayoutNode.measured?.width ?? rootLayoutNode.width ?? 140;
              const nodeHeight = rootLayoutNode.measured?.height ?? rootLayoutNode.height ?? 44;
              void Promise.resolve(
                reactFlowInstance.setCenter(
                  rootLayoutNode.position.x + nodeWidth / 2,
                  rootLayoutNode.position.y + nodeHeight / 2,
                  { zoom: readableFitMinZoom, duration: 0 },
                ),
              ).then(() => {
                autoFitViewportRef.current = normalizeMindMapViewport(reactFlowInstance.getViewport());
              });
              return;
            }
          }
          autoFitViewportRef.current = fittedViewport;
        });
        hasFitViewRef.current = true;
      }
      return;
    }
    if (!isProgressiveComplete) return;
    const timer = setTimeout(() => {
      if (hasFitViewRef.current) return;
      hasFitViewRef.current = readableFitMinZoom > REACTFLOW_CONFIG.minZoom
        ? fitVisibleNodes(0, undefined, { minZoom: readableFitMinZoom })
        : fitVisibleNodes(0);
    }, 50);
    return () => clearTimeout(timer);
  }, [
    touchParents, canvasContainerRef, reciteMode, focusedNodeId, prevFocusedNodeIdRef,
    nodesLength, isCanvasReady, isLargeGraph, isProgressiveComplete,
    layoutNodes, layoutNodeById, effectiveRootId, readableFitMinZoom,
    reactFlowInstance, fitVisibleNodes, hasFitViewRef, autoFitViewportRef,
  ]);

  useEffect(() => {
    if (!isCanvasReady) return;
    if (!normalizeMindMapViewport(reactFlowInstance.getViewport())) {
      reactFlowInstance.setViewport(safeInitialViewport ?? { ...DEFAULT_MINDMAP_VIEWPORT }, { duration: 0 });
    }
  }, [isCanvasReady, reactFlowInstance, safeInitialViewport]);

  // 触屏切入专注时，React Flow 中的节点可能仍在旧位置。只在新分支布局就绪时定位一次。
  const previousTouchBranch = useRef(touchBranchRootId);
  useEffect(() => {
    if (isLayoutComputing || previousTouchBranch.current === touchBranchRootId) return;
    previousTouchBranch.current = touchBranchRootId;
    if (touchBranchRootId && isCanvasReady && hasFitViewRef.current) {
      fitVisibleNodes(prefersReducedMotion() ? 0 : 200, undefined, { layoutNodes });
    }
  }, [touchBranchRootId, isLayoutComputing, isCanvasReady, hasFitViewRef, fitVisibleNodes, layoutNodes]);

  // 仅切换布局时调整镜头。节点测量和 Worker 回包也会改变 ensureNodeVisible
  // 的引用，不能因此把初始阅读位置或用户刚平移的视口拉回根节点。
  const layoutCamera = useRef({ focusedNodeId, ensureNodeVisible, fitVisibleNodes, layoutNodes });
  useEffect(() => {
    layoutCamera.current = { focusedNodeId, ensureNodeVisible, fitVisibleNodes, layoutNodes };
  }, [focusedNodeId, ensureNodeVisible, fitVisibleNodes, layoutNodes]);
  const lastLayout = useRef({ layoutId, layoutDirection, spacingTier });
  const touch = !!touchParents;
  useEffect(() => {
    // Worker 计算期间 layoutNodes 仍是上次布局，等新结果提交后再定位。
    if (isLayoutComputing) return;
    const prev = lastLayout.current;
    lastLayout.current = { layoutId, layoutDirection, spacingTier };
    if (!isCanvasReady || !hasFitViewRef.current ||
      (prev.layoutId === layoutId && prev.layoutDirection === layoutDirection && prev.spacingTier === spacingTier)) return;
    const structureChanged = prev.layoutId !== layoutId || prev.layoutDirection !== layoutDirection;
    if (structureChanged) {
      // React Flow 中的坐标还在插值动画中，直接以布局引擎给出的终点计算视口。
      const camera = layoutCamera.current;
      camera.fitVisibleNodes(prefersReducedMotion() ? 0 : 300, undefined, { layoutNodes: camera.layoutNodes });
      return;
    }
    const timer = setTimeout(() => {
      const camera = layoutCamera.current;
      if (camera.focusedNodeId) camera.ensureNodeVisible(camera.focusedNodeId, touch ? 'fully' : 'intersecting');
      else camera.fitVisibleNodes(prefersReducedMotion() ? 0 : 300);
    }, layoutCamera.current.focusedNodeId ? 260 : 50);
    return () => clearTimeout(timer);
  }, [layoutId, layoutDirection, spacingTier, isLayoutComputing, isCanvasReady, hasFitViewRef, touch]);

  useEffect(() => {
    if (!isCanvasReady || isLayoutComputing) return;
    if (focusedNodeId && focusedNodeId !== prevFocusedNodeIdRef.current) {
      // 从专注分支跳往整图时，上轮布局还没有目标，不能提前消费此次定位。
      if (!layoutNodeById.has(focusedNodeId)) return;
      const timer = setTimeout(() => {
        ensureNodeVisible(focusedNodeId, touch ? 'fully' : 'intersecting');
        prevFocusedNodeIdRef.current = focusedNodeId;
      }, 50);
      return () => clearTimeout(timer);
    }
    if (!focusedNodeId) prevFocusedNodeIdRef.current = null;
  }, [focusedNodeId, isCanvasReady, isLayoutComputing, layoutNodeById, ensureNodeVisible, prevFocusedNodeIdRef, touch]);

  const prevReciteModeRef = useRef(reciteMode);
  useEffect(() => {
    const enteredRecite = reciteMode && !prevReciteModeRef.current;
    prevReciteModeRef.current = reciteMode;
    if (!enteredRecite || !isCanvasReady || nodesLength === 0) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const raf = requestAnimationFrame(() => {
      timer = setTimeout(() => {
        fitVisibleNodes(prefersReducedMotion() ? 0 : 250, '6.9%');
      }, 80);
    });
    return () => {
      cancelAnimationFrame(raf);
      if (timer) clearTimeout(timer);
    };
  }, [reciteMode, isCanvasReady, nodesLength, fitVisibleNodes]);
}

/** 筛选外包络超出标准端点矩形的候选边（弯曲关联线与鱼骨斜肋），普通树图恒返回空数组 */
export function selectBulgingEdgeCandidates(
  edges: readonly Edge[],
  nodeById: ReadonlyMap<string, Node>,
): Edge[] {
  const candidates: Edge[] = [];
  for (let i = 0; i < edges.length; i += 1) {
    const edge = edges[i];
    if (edge.type !== 'association' && edge.type !== 'fishbone') continue;
    const sNode = nodeById.get(edge.source);
    const tNode = nodeById.get(edge.target);
    if (!sNode || !tNode) continue;
    if (computeExtendedEdgeAABB(edge, sNode, tNode).bulgesBeyondEndpoints) {
      candidates.push(edge);
    }
  }
  return candidates;
}

export interface BulgingEdgeRescueProps {
  candidateEdges: Edge[];
  nodeById: ReadonlyMap<string, Node>;
  containerRef: React.RefObject<HTMLElement | null>;
}

/**
 * 轻量视口外凸边救援层：
 * 当 onlyRenderVisibleElements 开启时，ReactFlow 内部 isEdgeVisible 仅检查两端节点合并矩形；
 * 对控制点弧线横穿视口的弯曲关联线或斜肋折点外凸的鱼骨边，仅在其被标准端点盒误裁且真实曲线命中视口时补绘。
 */
export const CanvasBulgingEdgesRescue: React.FC<BulgingEdgeRescueProps> = React.memo(
  ({ candidateEdges, nodeById, containerRef }) => {
    const { transform, width, height } = useViewportStore();
    const viewportRect = useMemo(() => {
      const [tx, ty, scale] = transform;
      const zoom = Number.isFinite(scale) && scale > 1e-6 ? scale : 1;
      return {
        x: -(Number.isFinite(tx) ? tx : 0) / zoom,
        y: -(Number.isFinite(ty) ? ty : 0) / zoom,
        width: (width || containerRef.current?.clientWidth || 1280) / zoom,
        height: (height || containerRef.current?.clientHeight || 800) / zoom,
      };
    }, [transform, width, height, containerRef]);

    const rescuedEdges = useMemo(
      () =>
        queryCrossViewportEdgeVisibility(candidateEdges, nodeById, viewportRect, {
          onlyCulledByStandardBox: true,
        }).edges,
      [candidateEdges, nodeById, viewportRect],
    );

    if (rescuedEdges.length === 0) return null;

    const pathElements = rescuedEdges.map((edge) => {
      const sNode = nodeById.get(edge.source);
      const tNode = nodeById.get(edge.target);
      if (!sNode || !tNode) return null;
      const sw = sNode.measured?.width ?? sNode.width ?? 100;
      const sh = sNode.measured?.height ?? sNode.height ?? 36;
      const tw = tNode.measured?.width ?? tNode.width ?? 100;
      const th = tNode.measured?.height ?? tNode.height ?? 36;

      if (
        edge.type === 'association' ||
        (edge.data as AssociationEdgeData | undefined)?.kind === 'association'
      ) {
        const aData = edge.data as AssociationEdgeData | undefined;
        const sSide =
          (edge.sourceHandle as string | undefined) ||
          (sNode.data as { sourcePosition?: string } | undefined)?.sourcePosition ||
          (sNode.position.x <= tNode.position.x ? 'right' : 'left');
        const tSide =
          (edge.targetHandle as string | undefined) ||
          (tNode.data as { targetPosition?: string } | undefined)?.targetPosition ||
          (sNode.position.x <= tNode.position.x ? 'left' : 'right');
        const sx =
          sSide === 'left'
            ? sNode.position.x
            : sSide === 'top' || sSide === 'bottom'
              ? sNode.position.x + sw / 2
              : sNode.position.x + sw;
        const sy =
          sSide === 'top'
            ? sNode.position.y
            : sSide === 'bottom'
              ? sNode.position.y + sh
              : sNode.position.y + sh / 2;
        const tx =
          tSide === 'left'
            ? tNode.position.x
            : tSide === 'top' || tSide === 'bottom'
              ? tNode.position.x + tw / 2
              : tNode.position.x + tw;
        const ty =
          tSide === 'top'
            ? tNode.position.y
            : tSide === 'bottom'
              ? tNode.position.y + th
              : tNode.position.y + th / 2;
        const geom = computeAssociationCubicGeometry({
          sourceX: sx,
          sourceY: sy,
          targetX: tx,
          targetY: ty,
          sourcePosition: sSide,
          targetPosition: tSide,
          controlOffset1: aData?.controlOffset1,
          controlOffset2: aData?.controlOffset2,
        });
        return React.createElement('path', {
          key: edge.id,
          d: geom.path,
          fill: 'none',
          stroke: 'var(--mm-assoc-color, var(--mm-edge, #64748b))',
          strokeWidth: 1.75,
          strokeDasharray: '6 4',
        });
      }

      if (edge.type === 'fishbone') {
        const fbData = edge.data as FishboneEdgeData | undefined;
        const isLeft = fbData?.direction === 'left';
        const sx = isLeft ? sNode.position.x : sNode.position.x + sw;
        const sy = sNode.position.y + sh / 2;
        const tx = isLeft ? tNode.position.x + tw : tNode.position.x;
        const ty = tNode.position.y + th / 2;
        const d = buildFishboneEdgePath(sx, sy, tx, ty, fbData);
        return React.createElement('path', {
          key: edge.id,
          d,
          fill: 'none',
          stroke: (edge.style?.stroke as string | undefined) ?? 'var(--mm-edge, #94a3b8)',
          strokeWidth:
            (edge.style?.strokeWidth as number | undefined) ??
            (fbData?.boneRole === 'main-rib' ? 2.2 : 1.5),
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        });
      }
      return null;
    });

    return React.createElement(
      ViewportPortal,
      null,
      React.createElement(
        'svg',
        {
          'data-testid': 'mm-bulging-edge-rescue',
          'aria-hidden': 'true',
          style: {
            position: 'absolute',
            left: 0,
            top: 0,
            width: 1,
            height: 1,
            overflow: 'visible',
            pointerEvents: 'none',
            zIndex: 0,
          },
        },
        ...pathElements,
      ),
    );
  },
);
CanvasBulgingEdgesRescue.displayName = 'CanvasBulgingEdgesRescue';
