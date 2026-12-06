import { useCallback, useEffect, useMemo, useRef } from 'react';
import type React from 'react';
import type { Edge, Node } from '@xyflow/react';
import type { LayoutDirection, MindMapNode } from '../../../types';
import type { ILayoutEngine, IStyleTheme } from '../../../registry/types';
import {
  DEFAULT_LAYOUT_CONFIG,
  ROOT_NODE_STYLE,
  calculateBaseNodeHeight,
  getBranchColor,
} from '../../../constants';
import { filterCompletedTree } from '../../../utils/hideCompleted';
import { getCachedNodeIndex } from '../../../store/mindmapStoreHelpers';

const HOVER_PATH_CLASS = 'mm-edge-hover-path';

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

  const resolvedBranchBaseHeight =
    branchBaseHeight ?? calculateBaseNodeHeight(activeTheme?.node?.branch, 15, '6px 12px');
  const resolvedLeafBaseHeight =
    leafBaseHeight ?? calculateBaseNodeHeight(activeTheme?.node?.leaf, 14, '4px 8px');

  const layoutConfig = {
    ...DEFAULT_LAYOUT_CONFIG,
    direction: validDirection,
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
  };

  let layoutRoot = root;
  if (viewRootId) {
    const focused = getCachedNodeIndex(root).nodeById.get(viewRootId);
    if (focused) layoutRoot = focused;
  }
  if (hideCompleted) layoutRoot = filterCompletedTree(layoutRoot);

  const layoutResult = layoutEngine.calculate(layoutRoot, layoutConfig, validDirection);
  const pixelAlignedNodes = layoutResult.nodes.map((n) =>
    Number.isInteger(n.position.x) && Number.isInteger(n.position.y)
      ? n
      : { ...n, position: { x: Math.round(n.position.x), y: Math.round(n.position.y) } },
  );
  const treeEdges = layoutResult.edges.map((edge) => ({
    ...edge,
    selectable: false,
    data: { ...(edge.data as object | undefined), kind: 'tree' as const },
  }));
  return { nodes: pixelAlignedNodes, edges: treeEdges };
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

/** Spotlight 分支演示模式激活节点集合（根节点 + 视图根 + 当前分支及其全部后代） */
export function computeSpotlightActiveIds(
  root: MindMapNode,
  viewRootId: string | null,
  presentationMode: boolean,
  presentationBranchId: string | null,
): Set<string> | null {
  if (!presentationMode || !presentationBranchId) return null;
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

export interface BuildStyledCanvasEdgesParams {
  allEdges: Edge[];
  layoutNodeById: ReadonlyMap<string, Node>;
  ancestorPathEdgeKeys: Set<string> | null;
  focusedNodeId: string | null;
  useBranchPalette: boolean;
  branchIndexById: ReadonlyMap<string, number>;
  isDarkTheme: boolean;
  spotlightActiveIds: Set<string> | null;
  /** 上一帧已着色的边索引（用于结构共享复用未变化边引用，避免切焦点触发全图边重渲染） */
  prevEdgesById?: ReadonlyMap<string, Edge>;
}

/**
 * 构建画布最终边样式：
 * - 建筑感层级渐缩描边与透明度
 * - 焦点祖先路径高亮（.mm-edge-ancestor-path）+ 焦点出边强调（emphasized）
 * - 矿物彩虹分支连线（仅 colorful / colorful-dark 等 useBranchPalette 主题）
 * - CSS 变量回退槽位（--mm-hover-*），供零重渲染悬停路径类名直接覆盖
 * - Spotlight 演示模式非激活边淡化（.mm-spotlight-dimmed）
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
  prevEdgesById,
}: BuildStyledCanvasEdgesParams): Edge[] {
  return allEdges.map((edge) => {
    const isAssociation = (edge.data as { kind?: string } | undefined)?.kind === 'association';
    const edgeKey = `${edge.source}->${edge.target}`;
    const sourceNode = layoutNodeById.get(edge.source);
    const sourceLevel = sourceNode
      ? sourceNode.type === 'rootNode' || sourceNode.type === 'root'
        ? 0
        : ((sourceNode.data as { level?: number } | undefined)?.level ?? 1)
      : 0;
    const taperedStrokeWidth = sourceLevel === 0 ? 1.8 : sourceLevel === 1 ? 1.35 : 1.05;
    const taperedOpacity = sourceLevel === 0 ? 0.92 : sourceLevel === 1 ? 0.78 : 0.65;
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
        const prevData = prevEdge.data as { sourceLevel?: number; emphasized?: boolean } | undefined;
        if (
          prevData?.sourceLevel === sourceLevel &&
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
