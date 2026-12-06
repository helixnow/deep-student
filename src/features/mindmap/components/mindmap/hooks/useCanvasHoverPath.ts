import { useCallback, useEffect, useMemo, useRef } from 'react';
import type React from 'react';
import type { Edge, Node, ReactFlowInstance } from '@xyflow/react';
import type { LayoutConfig, LayoutDirection, MindMapNode, SpacingTier } from '../../../types';
import type { ILayoutEngine, IStyleTheme } from '../../../registry/types';
import {
  DEFAULT_LAYOUT_CONFIG,
  ROOT_NODE_STYLE,
  calculateBaseNodeHeight,
  getBranchColor,
} from '../../../constants';
import { filterCompletedTree } from '../../../utils/hideCompleted';
import { getCachedNodeIndex } from '../../../store/mindmapStoreHelpers';
import { computeLayoutNodesBounds } from '../../../hooks/useProgressiveLargeGraph';
import type { FollowViewport } from '../../../hooks/useViewportFollowContainerResize';
import { DEFAULT_MINDMAP_VIEWPORT, normalizeMindMapViewport } from '../../../utils/viewport';
import { prefersReducedMotion } from '@/styles/motion-springs';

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
  const tierScale = SPACING_TIER_MULTIPLIERS[spacingTier] ?? SPACING_TIER_MULTIPLIERS.default;
  const baseHorizontal = horizontalGap ?? DEFAULT_LAYOUT_CONFIG.horizontalGap;
  const baseVertical = verticalGap ?? DEFAULT_LAYOUT_CONFIG.verticalGap;

  return {
    ...DEFAULT_LAYOUT_CONFIG,
    horizontalGap: Math.round(baseHorizontal * tierScale.h * 100) / 100,
    verticalGap: Math.round(baseVertical * tierScale.v * 100) / 100,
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
  };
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
  const pixelAlignedNodes = layoutResult.nodes.map((n) =>
    Number.isInteger(n.position.x) && Number.isInteger(n.position.y)
      ? n
      : { ...n, position: { x: Math.round(n.position.x), y: Math.round(n.position.y) } },
  );
  return { nodes: pixelAlignedNodes, edges: normalizeTreeEdges(layoutResult.edges) };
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

export interface UseCanvasViewportLifecycleOptions {
  safeInitialViewport: FollowViewport | null;
  focusedNodeId: string | null;
  prevFocusedNodeIdRef: React.MutableRefObject<string | null>;
  hasFitViewRef: React.MutableRefObject<boolean>;
  skipMountLayoutFitRef: React.MutableRefObject<boolean>;
  autoFitViewportRef: React.MutableRefObject<FollowViewport | null>;
  nodesLength: number;
  isCanvasReady: boolean;
  isLargeGraph: boolean;
  isProgressiveComplete: boolean;
  layoutNodes: Node[];
  layoutNodeById: ReadonlyMap<string, Node>;
  effectiveRootId: string;
  layoutId: string;
  layoutDirection: string;
  spacingTier: SpacingTier;
  reciteMode: boolean;
  readableFitMinZoom: number;
  reactFlowInstance: ReactFlowInstance;
  fitVisibleNodes: (duration: number, padding?: number) => boolean;
  ensureNodeVisible: (nodeId: string, mode?: 'intersecting' | 'fully') => void;
}

/** 聚合画布初始视口恢复、首帧 fitView、布局/间距切换跟随、聚焦居中与背诵模式自适应副作用 */
export function useCanvasViewportLifecycle({
  safeInitialViewport,
  focusedNodeId,
  prevFocusedNodeIdRef,
  hasFitViewRef,
  skipMountLayoutFitRef,
  autoFitViewportRef,
  nodesLength,
  isCanvasReady,
  isLargeGraph,
  isProgressiveComplete,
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
    if (isLargeGraph && !isProgressiveComplete) {
      const bounds = computeLayoutNodesBounds(layoutNodes);
      if (bounds) {
        void Promise.resolve(reactFlowInstance.fitBounds(bounds, { padding: 0.2, duration: 0 })).then(() => {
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
      if (!hasFitViewRef.current && fitVisibleNodes(0)) hasFitViewRef.current = true;
    }, 50);
    return () => clearTimeout(timer);
  }, [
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

  // 当布局变化时重新适应视图
  useEffect(() => {
    if (!isCanvasReady) return;
    if (skipMountLayoutFitRef.current) {
      skipMountLayoutFitRef.current = false;
      return;
    }
    if (nodesLength > 0 && hasFitViewRef.current) {
      if (focusedNodeId) {
        const focusTimer = setTimeout(() => ensureNodeVisible(focusedNodeId, 'intersecting'), 260);
        return () => clearTimeout(focusTimer);
      }
      const timer = setTimeout(() => fitVisibleNodes(300), 50);
      return () => clearTimeout(timer);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅布局/方向/间距/就绪时重跑
  }, [layoutId, layoutDirection, spacingTier, isCanvasReady, fitVisibleNodes, ensureNodeVisible]);

  useEffect(() => {
    if (!isCanvasReady) return;
    if (focusedNodeId && focusedNodeId !== prevFocusedNodeIdRef.current) {
      const timer = setTimeout(() => {
        ensureNodeVisible(focusedNodeId, 'intersecting');
        prevFocusedNodeIdRef.current = focusedNodeId;
      }, 50);
      return () => clearTimeout(timer);
    }
    if (!focusedNodeId) prevFocusedNodeIdRef.current = null;
  }, [focusedNodeId, isCanvasReady, ensureNodeVisible, prevFocusedNodeIdRef]);

  const prevReciteModeRef = useRef(reciteMode);
  useEffect(() => {
    const enteredRecite = reciteMode && !prevReciteModeRef.current;
    prevReciteModeRef.current = reciteMode;
    if (!enteredRecite || !isCanvasReady || nodesLength === 0) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const raf = requestAnimationFrame(() => {
      timer = setTimeout(() => {
        fitVisibleNodes(prefersReducedMotion() ? 0 : 250, 0.16);
      }, 80);
    });
    return () => {
      cancelAnimationFrame(raf);
      if (timer) clearTimeout(timer);
    };
  }, [reciteMode, isCanvasReady, nodesLength, fitVisibleNodes]);
}
