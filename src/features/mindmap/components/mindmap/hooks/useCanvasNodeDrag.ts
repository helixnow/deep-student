import { useCallback, useEffect, useRef, useState } from 'react';
import type React from 'react';
import type { Node, NodeChange, OnNodeDrag, Position } from '@xyflow/react';
import type { LayoutDirection, MindMapNode } from '../../../types';
import { isDescendantOf } from '../../../utils/node/find';
import { collectOrderedBranchIds, getCachedNodeIndex } from '../../../store/mindmapStoreHelpers';
import {
  resolveDropTarget,
  dropOrientationForDirection,
  buildDropSpatialGrid,
  findChildDropAtPointer,
  queryDropSpatialGrid,
  DROP_TARGET_RADIUS,
  DROP_GRID_CELL_SIZE,
  type DropMode,
  type DropCandidate,
  type DropOrientation,
  type DropSpatialGrid,
} from '../../../utils/dropTarget';
import {
  computeDropPreview,
  dropPreviewEquals,
  type DropPreviewRect,
} from '../../../utils/dragLayoutPreview';
import {
  collectCanvasDragSubtreeIds,
  resolveCanvasDragNodeIds,
} from '../../../utils/canvasDragSelection';

type StaticNodeHandle = NonNullable<Node['handles']>[number];

const DEFAULT_HANDLE_SIZE = 6;
const CONNECTOR_HANDLE_SIZE = 1;
const RF_POS_LEFT = 'left' as Position;
const RF_POS_RIGHT = 'right' as Position;
const RF_POS_TOP = 'top' as Position;
const RF_POS_BOTTOM = 'bottom' as Position;

function toRfPosition(raw: string | undefined, fallback: Position): Position {
  switch (raw) {
    case 'left':
      return RF_POS_LEFT;
    case 'right':
      return RF_POS_RIGHT;
    case 'top':
      return RF_POS_TOP;
    case 'bottom':
      return RF_POS_BOTTOM;
    default:
      return fallback;
  }
}

function buildBoxEdgeHandle(
  type: 'source' | 'target',
  position: Position,
  width: number,
  height: number,
  handleSize = DEFAULT_HANDLE_SIZE,
  id?: string,
): StaticNodeHandle {
  const half = handleSize / 2;
  switch (position) {
    case RF_POS_LEFT:
      return {
        ...(id ? { id } : {}),
        type,
        position,
        x: -half,
        y: height / 2 - half,
        width: handleSize,
        height: handleSize,
      };
    case RF_POS_RIGHT:
      return {
        ...(id ? { id } : {}),
        type,
        position,
        x: width - half,
        y: height / 2 - half,
        width: handleSize,
        height: handleSize,
      };
    case RF_POS_TOP:
      return {
        ...(id ? { id } : {}),
        type,
        position,
        x: width / 2 - half,
        y: -half,
        width: handleSize,
        height: handleSize,
      };
    case RF_POS_BOTTOM:
    default:
      return {
        ...(id ? { id } : {}),
        type,
        position,
        x: width / 2 - half,
        y: height - half,
        width: handleSize,
        height: handleSize,
      };
  }
}

function buildUnderlineBranchHandle(
  type: 'source' | 'target',
  posStr: string,
  width: number,
  height: number,
): StaticNodeHandle {
  if (posStr === 'top') {
    return {
      type,
      position: RF_POS_TOP,
      x: width / 2 - 3,
      y: -3,
      width: DEFAULT_HANDLE_SIZE,
      height: DEFAULT_HANDLE_SIZE,
    };
  }
  if (posStr === 'bottom') {
    return {
      type,
      position: RF_POS_BOTTOM,
      x: width / 2 - 3,
      y: height - 2,
      width: DEFAULT_HANDLE_SIZE,
      height: DEFAULT_HANDLE_SIZE,
    };
  }
  if (posStr === 'left') {
    return {
      type,
      position: RF_POS_LEFT,
      x: -3,
      y: height - 2,
      width: DEFAULT_HANDLE_SIZE,
      height: DEFAULT_HANDLE_SIZE,
    };
  }
  return {
    type,
    position: RF_POS_RIGHT,
    x: width - 3,
    y: height - 2,
    width: DEFAULT_HANDLE_SIZE,
    height: DEFAULT_HANDLE_SIZE,
  };
}

/**
 * 为导图节点预计算与 RootNode / BranchNode / ConnectorNode DOM 锚点逐像素一致的静态 handles，
 * 使 @xyflow/react 的 getNodesInside 在首帧即拥有完整的 handleBounds，避免视口外节点触发 forceInitialRender 挂载回流。
 */
export function computeStaticNodeHandles(
  nodeType: string | undefined,
  nodeData: Record<string, unknown> | undefined,
  width: number,
  height: number,
): StaticNodeHandle[] {
  if (nodeType === 'connectorNode') {
    const dir = (nodeData?.direction as string | undefined) || 'down';
    const w = width > 0 ? width : 2;
    const h = height > 0 ? height : 2;
    switch (dir) {
      case 'up':
        return [
          buildBoxEdgeHandle('target', RF_POS_BOTTOM, w, h, CONNECTOR_HANDLE_SIZE),
          buildBoxEdgeHandle('source', RF_POS_TOP, w, h, CONNECTOR_HANDLE_SIZE),
        ];
      case 'left':
        return [
          buildBoxEdgeHandle('target', RF_POS_RIGHT, w, h, CONNECTOR_HANDLE_SIZE),
          buildBoxEdgeHandle('source', RF_POS_LEFT, w, h, CONNECTOR_HANDLE_SIZE),
        ];
      case 'right':
        return [
          buildBoxEdgeHandle('target', RF_POS_LEFT, w, h, CONNECTOR_HANDLE_SIZE),
          buildBoxEdgeHandle('source', RF_POS_RIGHT, w, h, CONNECTOR_HANDLE_SIZE),
        ];
      default:
        return [
          buildBoxEdgeHandle('target', RF_POS_TOP, w, h, CONNECTOR_HANDLE_SIZE),
          buildBoxEdgeHandle('source', RF_POS_BOTTOM, w, h, CONNECTOR_HANDLE_SIZE),
        ];
    }
  }

  if (nodeType === 'rootNode' || nodeType === 'root') {
    const sourcePos = (nodeData?.sourcePosition as string | undefined) || 'right';
    if (sourcePos === 'both') {
      return [
        buildBoxEdgeHandle('source', RF_POS_LEFT, width, height, DEFAULT_HANDLE_SIZE, 'left'),
        buildBoxEdgeHandle('source', RF_POS_RIGHT, width, height, DEFAULT_HANDLE_SIZE, 'right'),
      ];
    }
    return [
      buildBoxEdgeHandle(
        'source',
        toRfPosition(sourcePos, RF_POS_RIGHT),
        width,
        height,
        DEFAULT_HANDLE_SIZE,
      ),
    ];
  }

  const targetPos = (nodeData?.targetPosition as string | undefined) || 'left';
  const sourcePos = (nodeData?.sourcePosition as string | undefined) || 'right';
  const level = typeof nodeData?.level === 'number' ? nodeData.level : 1;
  const isUnderline = level >= 2 && nodeData?.forceBoxChrome !== true;

  if (isUnderline) {
    return [
      buildUnderlineBranchHandle('target', targetPos, width, height),
      buildUnderlineBranchHandle('source', sourcePos, width, height),
    ];
  }

  return [
    buildBoxEdgeHandle(
      'target',
      toRfPosition(targetPos, RF_POS_LEFT),
      width,
      height,
      DEFAULT_HANDLE_SIZE,
    ),
    buildBoxEdgeHandle(
      'source',
      toRfPosition(sourcePos, RF_POS_RIGHT),
      width,
      height,
      DEFAULT_HANDLE_SIZE,
    ),
  ];
}

function canReuseStaticHandles(
  prevNode: Node,
  nextType: string | undefined,
  nextData: Record<string, unknown>,
  measured: Node['measured'],
): boolean {
  if (!prevNode.handles || prevNode.type !== nextType) return false;
  if (!measuredEqual(prevNode.measured, measured)) return false;
  const prevData = prevNode.data as Record<string, unknown> | undefined;
  return (
    prevData?.sourcePosition === nextData.sourcePosition &&
    prevData?.targetPosition === nextData.targetPosition &&
    prevData?.level === nextData.level &&
    prevData?.direction === nextData.direction &&
    prevData?.forceBoxChrome === nextData.forceBoxChrome
  );
}

export interface UseCanvasNodeDragOptions {
  root: MindMapNode;
  /** 当前视图根节点 ID（分支聚焦时锁死 viewRootId 不可拖拽且仅允许作为父级接收子节点；默认回退 document.root.id） */
  effectiveRootId?: string;
  /** 当前激活的布局引擎 ID（balanced / logic-balanced 下支持左右侧粘性锚定 preferredSide） */
  layoutId?: string;
  /** 是否禁用节点拖拽（背诵/关联线模式等，拖拽中禁用会立即中断并复位状态） */
  disabled?: boolean;
  selection: string[];
  effectiveLayoutDirection: LayoutDirection;
  getNodes: () => Node[];
  setSelection: (ids: string[]) => void;
  setFocusedNodeId: (id: string | null) => void;
  moveNodes: (nodeIds: string[], newParentId: string, index: number) => boolean;
  updateNode?: (
    nodeId: string,
    patch: { preferredSide?: 'left' | 'right' | null },
  ) => void;
  updateNodesBatch?: (
    nodeIds: readonly string[],
    patch: { preferredSide?: 'left' | 'right' | null },
  ) => void;
  prevFocusedNodeIdRef: React.MutableRefObject<string | null>;
  screenToFlowPosition?: (point: Node['position']) => Node['position'];
}

/** 判断当前布局是否支持根下一级分支左右侧粘性锚定 */
export function isBalancedSideAnchorLayout(layoutId: string | undefined): boolean {
  return layoutId === 'balanced' || layoutId === 'logic-balanced';
}

/** 根据释放中心 X 坐标与根节点中心 X 坐标判定平衡布局左右侧归属 */
export function resolveBalancedPreferredSide(
  dropCenterX: number,
  rootCenterX: number,
): 'left' | 'right' {
  return dropCenterX < rootCenterX ? 'left' : 'right';
}

export interface UseCanvasNodeDragResult {
  isDragging: boolean;
  dropTargetId: string | null;
  isOverDropTarget: boolean;
  dropMode: DropMode;
  dropOrientation: DropOrientation;
  dropPreview: DropPreviewRect | null;
  dragCount: number;
  dragPositionOverride: Record<string, { x: number; y: number }>;
  dragNodeIdRef: React.MutableRefObject<string | null>;
  dragNodeSizeRef: React.MutableRefObject<{ width: number; height: number }>;
  dragSubtreeOffsetsRef: React.MutableRefObject<Record<string, { dx: number; dy: number }>>;
  cancelDrag: () => void;
  onNodePointerDownCapture: React.PointerEventHandler<HTMLDivElement>;
  onNodeDragStart: OnNodeDrag;
  onNodeDrag: OnNodeDrag;
  onNodeDragStop: OnNodeDrag;
}

/**
 * 计算将拖拽节点作为目标节点的子节点放下时的插入索引：
 * 默认追加到目标节点子节点列表末尾（符合主流导图与用户直觉）。
 */
export function resolveChildAppendIndex(root: MindMapNode, targetId: string): number {
  const targetNode = getCachedNodeIndex(root).nodeById.get(targetId);
  return targetNode ? targetNode.children.length : 0;
}

/** 计算节点在拖拽态下的基础 CSS 类名（落点目标或正在拖拽的子树） */
export function resolveNodeDragClassName(params: {
  nodeId: string;
  isDragging: boolean;
  dragNodeId: string | null;
  dragSubtreeOffsets: Record<string, { dx: number; dy: number }>;
  dropTargetId: string | null;
  dropMode: DropMode;
  dropOrientation: DropOrientation;
}): { className?: string; isSubtreeOfDragged: boolean } {
  const {
    nodeId,
    isDragging,
    dragNodeId,
    dragSubtreeOffsets,
    dropTargetId,
    dropMode,
    dropOrientation,
  } = params;
  const isBeingDragged = isDragging && nodeId === dragNodeId;
  const isSubtreeOfDragged = isDragging && nodeId in dragSubtreeOffsets;
  if (nodeId === dropTargetId) {
    if (dropMode === 'child') {
      return { className: 'mm-drop-target mm-drop-child', isSubtreeOfDragged };
    }
    const orientationClass =
      dropOrientation === 'horizontal'
        ? 'mm-drop-sibling--horizontal'
        : 'mm-drop-sibling--vertical';
    const className =
      dropMode === 'sibling-before'
        ? `mm-drop-target mm-drop-sibling-before ${orientationClass}`
        : `mm-drop-target mm-drop-sibling-after ${orientationClass}`;
    return { className, isSubtreeOfDragged };
  }
  if (isBeingDragged || isSubtreeOfDragged) {
    return { className: isSubtreeOfDragged ? 'mm-dragging mm-drag-descendant' : 'mm-dragging', isSubtreeOfDragged };
  }
  return { className: undefined, isSubtreeOfDragged };
}

/** 仅对被拖拽子树节点叠加位置 override，其余节点保持对象引用不变 */
export function applyDragPositionOverrides<T extends Node>(
  nodes: T[],
  dragPositionOverride: Record<string, { x: number; y: number }>,
): T[] {
  const keys = Object.keys(dragPositionOverride);
  if (keys.length === 0) return nodes;
  return nodes.map((node) => {
    const posOverride = dragPositionOverride[node.id];
    return posOverride ? { ...node, position: posOverride } : node;
  });
}

/** 同步收集 ReactFlow 的节点尺寸测量结果，避免受控 nodes 重建后丢失 measured */
export function captureRfNodeDimensions(
  changes: Iterable<NodeChange>,
  measuredById: Map<string, { width: number; height: number }>,
): void {
  for (const change of changes) {
    if (change.type === 'dimensions' && change.dimensions) {
      const prev = measuredById.get(change.id);
      if (
        !prev ||
        prev.width !== change.dimensions.width ||
        prev.height !== change.dimensions.height
      ) {
        measuredById.set(change.id, {
          width: change.dimensions.width,
          height: change.dimensions.height,
        });
      }
    }
  }
}

function measuredEqual(
  a: Node['measured'] | undefined,
  b: Node['measured'] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.width === b.width && a.height === b.height;
}

export interface EnrichCanvasNodesParams {
  layoutNodes: Node[];
  rootId: string;
  focusedNodeId: string | null;
  selection: string[];
  agentEnteringIds: Set<string>;
  agentExitingIds: Set<string>;
  agentUpdatedIds: Set<string>;
  isDragging: boolean;
  dragNodeId: string | null;
  dragSubtreeOffsets: Record<string, { dx: number; dy: number }>;
  dropTargetId: string | null;
  dropMode: DropMode;
  dropOrientation: DropOrientation;
  excerptNodeTargetId: string | null;
  excerptNodeTargetMerge: boolean;
  spotlightActiveIds: Set<string> | null;
  branchIndexById: ReadonlyMap<string, number>;
  showMasteryOverlay: boolean;
  masteryStatusByNodeId?: Readonly<Record<string, 'due' | 'struggling' | 'learning' | 'mastered'>>;
  openNodeContextMenu: (nodeId: string, position: { x: number; y: number }) => void;
  dataCache: WeakMap<object, Record<string, unknown>>;
  measuredById?: ReadonlyMap<string, { width: number; height: number }>;
  prevNodesById?: ReadonlyMap<string, Node>;
}

/**
 * 组装画布节点展示态：
 * - 合并拖拽/Agent/摘录/Spotlight 类名；
 * - 预注入估算或实测 measured 与静态 handles，实现 @xyflow/react 零屏外 DOM 首帧挂载；
 * - 通过 WeakMap 缓存与字段比对结构共享未变节点，避免击穿 React.memo。
 */
export function enrichCanvasNodes({
  layoutNodes,
  rootId,
  focusedNodeId,
  selection,
  agentEnteringIds,
  agentExitingIds,
  agentUpdatedIds,
  isDragging,
  dragNodeId,
  dragSubtreeOffsets,
  dropTargetId,
  dropMode,
  dropOrientation,
  excerptNodeTargetId,
  excerptNodeTargetMerge,
  spotlightActiveIds,
  branchIndexById,
  showMasteryOverlay,
  masteryStatusByNodeId,
  openNodeContextMenu,
  dataCache,
  measuredById,
  prevNodesById,
}: EnrichCanvasNodesParams): Node[] {
  const selectionSet = selection.length > 0 ? new Set(selection) : null;
  const masteryActive = Boolean(showMasteryOverlay);

  return layoutNodes.map((node) => {
    const { className: dragClass, isSubtreeOfDragged } = resolveNodeDragClassName({
      nodeId: node.id,
      isDragging,
      dragNodeId,
      dragSubtreeOffsets,
      dropTargetId,
      dropMode,
      dropOrientation,
    });

    const classes: string[] = [];
    if (dragClass) classes.push(dragClass);
    if (agentEnteringIds.has(node.id)) classes.push('agent-entering');
    if (agentExitingIds.has(node.id)) classes.push('agent-exiting');
    if (agentUpdatedIds.has(node.id)) classes.push('agent-updated');
    if (excerptNodeTargetId === node.id) {
      classes.push(
        excerptNodeTargetMerge ? 'mm-mn5-drop-node mm-mn5-drop-merge' : 'mm-mn5-drop-node',
      );
    }
    const dimmedBySpotlight = Boolean(spotlightActiveIds && !spotlightActiveIds.has(node.id));
    if (dimmedBySpotlight) {
      classes.push('mm-spotlight-dimmed');
    }

    const layoutData = node.data as object;
    const branchIndex = branchIndexById.get(node.id);
    const masteryStatus = masteryActive ? masteryStatusByNodeId?.[node.id] : undefined;
    let data = dataCache.get(layoutData);
    if (
      !data ||
      data.onOpenMenu !== openNodeContextMenu ||
      data.branchIndex !== branchIndex ||
      data.showMasteryOverlay !== masteryActive ||
      data.masteryStatus !== masteryStatus ||
      data.dimmedBySpotlight !== dimmedBySpotlight
    ) {
      data = {
        ...node.data,
        onOpenMenu: openNodeContextMenu,
        ...(branchIndex !== undefined ? { branchIndex } : {}),
        showMasteryOverlay: masteryActive,
        masteryStatus,
        dimmedBySpotlight,
      };
      dataCache.set(layoutData, data);
    }

    const selected = selectionSet ? selectionSet.has(node.id) : node.id === focusedNodeId;
    // 普通节点继承画布的 nodesDraggable，根和正跟随父级移动的子树始终锁定。
    const draggable = node.id === rootId || isSubtreeOfDragged ? false : undefined;
    // React Flow 为选中节点的内联层级加 1000，放置目标须显示在拖动预览上方。
    const zIndex = node.id === dropTargetId ? 1001 : node.zIndex;
    const className = classes.length > 0 ? classes.join(' ') : undefined;

    const rawMeasured = measuredById?.get(node.id) ?? node.measured;
    const resolvedWidth =
      typeof rawMeasured?.width === 'number' && rawMeasured.width > 0
        ? rawMeasured.width
        : typeof node.width === 'number' && node.width > 0
          ? node.width
          : 100;
    const resolvedHeight =
      typeof rawMeasured?.height === 'number' && rawMeasured.height > 0
        ? rawMeasured.height
        : typeof node.height === 'number' && node.height > 0
          ? node.height
          : 36;
    const prevNode = prevNodesById?.get(node.id);
    const candidateMeasured =
      rawMeasured && rawMeasured.width === resolvedWidth && rawMeasured.height === resolvedHeight
        ? rawMeasured
        : { width: resolvedWidth, height: resolvedHeight };
    const resolvedMeasured =
      prevNode?.measured && measuredEqual(prevNode.measured, candidateMeasured)
        ? prevNode.measured
        : candidateMeasured;

    const handles =
      prevNode && canReuseStaticHandles(prevNode, node.type, data, resolvedMeasured)
        ? prevNode.handles!
        : computeStaticNodeHandles(node.type, data, resolvedWidth, resolvedHeight);

    if (
      prevNode &&
      prevNode.type === node.type &&
      prevNode.position.x === node.position.x &&
      prevNode.position.y === node.position.y &&
      prevNode.width === node.width &&
      prevNode.height === node.height &&
      prevNode.data === data &&
      prevNode.selected === selected &&
      prevNode.draggable === draggable &&
      prevNode.zIndex === zIndex &&
      prevNode.className === className &&
      prevNode.style === node.style &&
      prevNode.measured === resolvedMeasured &&
      prevNode.handles === handles
    ) {
      return prevNode;
    }

    return {
      ...node,
      measured: resolvedMeasured,
      handles,
      data,
      selected,
      draggable,
      zIndex,
      className,
    };
  });
}

export function applyCanvasSelection(
  nodes: Node[], selection: string[], focusedNodeId: string | null, allowTouchDrag: boolean,
  touchMultiSelectMode = false,
): Node[] {
  if (!selection.length && !focusedNodeId) return nodes;
  const selected = new Set(selection.length ? selection : [focusedNodeId]);
  return nodes.map((node) => {
    if (!selected.has(node.id)) return node;
    // 触屏先选中再拖动。初始焦点、搜索定位和未选中节点仍可作为平移的起点。
    const canDrag = allowTouchDrag && node.draggable !== false &&
      (selection.length === 1 || (touchMultiSelectMode && selection.length > 1));
    return { ...node, selected: true, draggable: canDrag ? true : node.draggable };
  });
}

/**
 * 画布节点拖拽编排 Hook：
 * - 拖拽开始一次性构建 250x250 二维空间网格，将落点检索从 O(N) 降为 O(1) 邻域查询
 * - Leading + rAF 尾部合帧节流，消除高回报率鼠标（240Hz~1000Hz）下的同帧重复计算
 * - 对当前视图根 effectiveRootId 强制钳制为 child 模式，杜绝分支聚焦下拖至边缘把节点踢出当前视图
 */
export function useCanvasNodeDrag({
  root,
  effectiveRootId,
  layoutId,
  disabled = false,
  selection,
  effectiveLayoutDirection,
  getNodes,
  setSelection,
  setFocusedNodeId,
  moveNodes,
  updateNode,
  updateNodesBatch,
  prevFocusedNodeIdRef,
  screenToFlowPosition,
}: UseCanvasNodeDragOptions): UseCanvasNodeDragResult {
  const lockedRootId = effectiveRootId ?? root.id;
  const lockedRootIdRef = useRef(lockedRootId);
  lockedRootIdRef.current = lockedRootId;
  const layoutIdRef = useRef(layoutId);
  layoutIdRef.current = layoutId;
  const updateNodeRef = useRef(updateNode);
  updateNodeRef.current = updateNode;
  const updateNodesBatchRef = useRef(updateNodesBatch);
  updateNodesBatchRef.current = updateNodesBatch;
  const pointerDownRef = useRef<{ id: string; x: number; y: number } | null>(null);
  const dragCorrectionRef = useRef<{
    x: number; y: number; grabX: number; grabY: number;
  } | null>(null);

  const onNodePointerDownCapture = useCallback<React.PointerEventHandler<HTMLDivElement>>((event) => {
    const id = (event.target as Element).closest<HTMLElement>('.react-flow__node')?.dataset.id;
    pointerDownRef.current = id && event.button === 0
      ? { id, x: event.clientX, y: event.clientY }
      : null;
  }, []);

  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const [dropMode, setDropMode] = useState<DropMode>('child');
  const dropTargetIdRef = useRef<string | null>(null);
  const dropModeRef = useRef<DropMode>('child');
  const [isDragging, setIsDragging] = useState(false);
  const dragNodeIdRef = useRef<string | null>(null);
  const dragRootIdsRef = useRef<string[]>([]);
  const dragSubtreeIdsRef = useRef<Set<string>>(new Set());
  const spatialGridRef = useRef<DropSpatialGrid | null>(null);
  const dragStartPosRef = useRef<{ x: number; y: number } | null>(null);
  const lastDraggedNodeRef = useRef<Node | null>(null);
  const rootCenterXRef = useRef<number | null>(null);

  const [dropPreview, setDropPreview] = useState<DropPreviewRect | null>(null);
  const dropPreviewRef = useRef<DropPreviewRect | null>(null);
  const [dragCount, setDragCount] = useState(0);
  const dragNodeSizeRef = useRef<{ width: number; height: number }>({ width: 100, height: 36 });
  const [dragPositionOverride, setDragPositionOverride] = useState<
    Record<string, { x: number; y: number }>
  >({});

  const pendingDragNodeRef = useRef<Node | null>(null);
  const dragFrameRafRef = useRef<number | null>(null);
  const dragSubtreeOffsetsListRef = useRef<Array<{ id: string; dx: number; dy: number }>>([]);
  const dragSubtreeOffsetsRef = useRef<Record<string, { dx: number; dy: number }>>({});

  const dropOrientation = dropOrientationForDirection(effectiveLayoutDirection);
  const dropOrientationRef = useRef(dropOrientation);
  dropOrientationRef.current = dropOrientation;
  const effectiveLayoutDirectionRef = useRef(effectiveLayoutDirection);
  effectiveLayoutDirectionRef.current = effectiveLayoutDirection;

  const evaluateDropForNode = useCallback(
    (draggedNode: Node) => {
      const dragId = dragNodeIdRef.current;
      if (!dragId) return;
      const dragPos = draggedNode.position;
      const dragW = draggedNode.measured?.width || draggedNode.width || 100;
      const dragH = draggedNode.measured?.height || draggedNode.height || 36;
      const dragCenterX = dragPos.x + dragW / 2;
      const dragCenterY = dragPos.y + dragH / 2;

      let candidates: DropCandidate[];
      const grid = spatialGridRef.current;
      const grab = dragCorrectionRef.current;
      const direct = grid && grab && findChildDropAtPointer(
        grid, dragPos.x + grab.grabX, dragPos.y + grab.grabY, dropOrientationRef.current,
      );
      if (direct) {
        candidates = [direct];
      } else if (grid) {
        candidates = queryDropSpatialGrid(grid, dragCenterX, dragCenterY, DROP_TARGET_RADIUS);
      } else {
        const allNodes = getNodes();
        const offsets = dragSubtreeOffsetsRef.current;
        const dragSubtreeIds = dragSubtreeIdsRef.current;
        candidates = [];
        for (let i = 0; i < allNodes.length; i += 1) {
          const n = allNodes[i]!;
          if (n.id === dragId || n.id in offsets || dragSubtreeIds.has(n.id)) continue;
          const width = n.measured?.width || n.width || 100;
          const height = n.measured?.height || n.height || 36;
          if (
            Math.abs(dragCenterX - (n.position.x + width / 2)) > DROP_TARGET_RADIUS ||
            Math.abs(dragCenterY - (n.position.y + height / 2)) > DROP_TARGET_RADIUS
          ) {
            continue;
          }
          candidates.push({ id: n.id, x: n.position.x, y: n.position.y, width, height });
        }
      }

      const resolved = direct ? { targetId: direct.id, mode: 'child' as const } : resolveDropTarget({
        dragCenterX,
        dragCenterY,
        candidates,
        previousTargetId: dropTargetIdRef.current,
        previousMode: dropModeRef.current,
        orientation: dropOrientationRef.current,
        lockedChildOnlyId: lockedRootIdRef.current,
      });

      if (resolved.targetId !== dropTargetIdRef.current) {
        dropTargetIdRef.current = resolved.targetId;
        setDropTargetId(resolved.targetId);
      }
      if (resolved.targetId) {
        if (resolved.mode !== dropModeRef.current) {
          dropModeRef.current = resolved.mode;
          setDropMode(resolved.mode);
        }
      } else if (dropModeRef.current !== 'child') {
        dropModeRef.current = 'child';
        setDropMode('child');
      }

      let nextPreview: DropPreviewRect | null = null;
      if (resolved.targetId) {
        const target =
          grid?.byId.get(resolved.targetId) ??
          candidates.find((c) => c.id === resolved.targetId);
        if (target) {
          nextPreview = computeDropPreview({
            target,
            mode: resolved.mode,
            orientation: dropOrientationRef.current,
            layoutDirection: effectiveLayoutDirectionRef.current,
            dragCenterX,
            dragCenterY,
          });
        }
      }
      if (!dropPreviewEquals(dropPreviewRef.current, nextPreview)) {
        dropPreviewRef.current = nextPreview;
        setDropPreview(nextPreview);
      }
    },
    [getNodes],
  );

  const commitDragPositionForNode = useCallback((draggedNode: Node) => {
    const dragId = dragNodeIdRef.current;
    if (!dragId) return;
    const offsetList = dragSubtreeOffsetsListRef.current;
    // 受控 nodes 不会自行应用 React Flow 的位置变更，单叶也需要跟随指针。
    const dragPos = draggedNode.position;
    const next: Record<string, { x: number; y: number }> = { [dragId]: dragPos };
    for (let i = 0; i < offsetList.length; i += 1) {
      const item = offsetList[i]!;
      next[item.id] = { x: dragPos.x + item.dx, y: dragPos.y + item.dy };
    }
    setDragPositionOverride(next);
  }, []);

  const cancelPendingDragOverride = useCallback(() => {
    if (dragFrameRafRef.current != null) {
      cancelAnimationFrame(dragFrameRafRef.current);
      dragFrameRafRef.current = null;
    }
    pendingDragNodeRef.current = null;
  }, []);

  const resetDragState = useCallback(() => {
    dragNodeIdRef.current = null;
    dragRootIdsRef.current = [];
    dragSubtreeIdsRef.current = new Set();
    dragSubtreeOffsetsListRef.current = [];
    dragSubtreeOffsetsRef.current = {};
    spatialGridRef.current = null;
    dragStartPosRef.current = null;
    dragCorrectionRef.current = null;
    pointerDownRef.current = null;
    lastDraggedNodeRef.current = null;
    rootCenterXRef.current = null;
    cancelPendingDragOverride();
    dropTargetIdRef.current = null;
    dropModeRef.current = 'child';
    dropPreviewRef.current = null;
    setIsDragging(false);
    setDragPositionOverride({});
    setDragCount(0);
    setDropTargetId(null);
    setDropMode('child');
    setDropPreview(null);
  }, [cancelPendingDragOverride]);

  // 第二根手指加入时 RF 可能直接中止手势，不再发出 onNodeDragStop。
  const cancelDrag = useCallback(() => {
    if (dragNodeIdRef.current) resetDragState();
  }, [resetDragState]);

  useEffect(() => () => cancelPendingDragOverride(), [cancelPendingDragOverride]);

  // 拖拽中断清理：窗口失焦或按下 Escape 时立即复位所有拖拽状态，并终止底层 d3-drag 会话
  useEffect(() => {
    if (!isDragging) return;
    const win = window;
    const handleBlur = () => {
      resetDragState();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && dragNodeIdRef.current) {
        event.preventDefault();
        event.stopPropagation();
        resetDragState();
        if (typeof MouseEvent === 'function') {
          // d3-drag 从 event.view 清理拖拽监听和临时禁用的文本选择。
          const view = event.currentTarget as Window;
          view.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, view }));
        }
      }
    };
    win.addEventListener('blur', handleBlur);
    win.addEventListener('keydown', handleKeyDown, true);
    return () => {
      win.removeEventListener('blur', handleBlur);
      win.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [isDragging, resetDragState]);

  // 拖拽中被禁用（切入背诵/关联模式）或被拖节点从文档中消失（Agent 删除/撤销）时自动复位
  useEffect(() => {
    if (!isDragging) return;
    if (disabled) {
      resetDragState();
      return;
    }
    const draggedId = dragNodeIdRef.current;
    if (draggedId && !getCachedNodeIndex(root).nodeById.has(draggedId)) {
      resetDragState();
    }
  }, [isDragging, disabled, root, resetDragState]);

  const onNodeDragStart = useCallback<OnNodeDrag>(
    (event, node) => {
      if (disabled || node.id === lockedRootId) return;
      prevFocusedNodeIdRef.current = node.id;
      // 多选从任意分支起拖，按树中原有顺序移动，并且只搬运一次选中父节点的后代。
      const dragRootIds = selection.length > 1 && selection.includes(node.id)
        ? collectOrderedBranchIds(root, selection.filter(id => id !== lockedRootId))
        : resolveCanvasDragNodeIds(root, selection, node.id);
      if (!selection.includes(node.id)) setSelection([node.id]);
      setFocusedNodeId(node.id);
      dragNodeIdRef.current = node.id;
      dragRootIdsRef.current = dragRootIds;
      dragStartPosRef.current = { x: node.position.x, y: node.position.y };
      lastDraggedNodeRef.current = node;
      const draggedTreeIds = collectCanvasDragSubtreeIds(root, dragRootIds);
      dragSubtreeIdsRef.current = draggedTreeIds;
      dropTargetIdRef.current = null;
      dropModeRef.current = 'child';
      setDropTargetId(null);
      setDropMode('child');
      setIsDragging(true);
      setDragCount(dragRootIds.length);
      dragNodeSizeRef.current = {
        width: node.measured?.width || node.width || 100,
        height: node.measured?.height || node.height || 36,
      };
      dropPreviewRef.current = null;
      setDropPreview(null);

      // 一次扫描同时收集：(a) 后代偏移列表与字典；(b) 非拖拽子树节点的二维空间哈希网格；(c) 根节点中心 X
      const allNodes = getNodes();
      const nodeById = new Map<string, Node>();
      const staticCandidates: DropCandidate[] = [];
      let foundRootCenterX: number | null = null;
      for (let i = 0; i < allNodes.length; i += 1) {
        const n = allNodes[i]!;
        nodeById.set(n.id, n);
        if (n.id === lockedRootId) {
          const rw = n.measured?.width || n.width || 140;
          foundRootCenterX = n.position.x + rw / 2;
        }
        if (n.id === node.id || draggedTreeIds.has(n.id) || n.type === 'connectorNode') {
          continue;
        }
        staticCandidates.push({
          id: n.id,
          x: n.position.x,
          y: n.position.y,
          width: n.measured?.width || n.width || 100,
          height: n.measured?.height || n.height || 36,
        });
      }
      rootCenterXRef.current = foundRootCenterX;
      spatialGridRef.current = buildDropSpatialGrid(staticCandidates, DROP_GRID_CELL_SIZE);

      const offsets: Record<string, { dx: number; dy: number }> = {};
      const offsetList: Array<{ id: string; dx: number; dy: number }> = [];

      for (const draggedId of draggedTreeIds) {
        if (draggedId === node.id) continue;
        const layoutNode = nodeById.get(draggedId);
        if (!layoutNode) continue;
        const dx = layoutNode.position.x - node.position.x;
        const dy = layoutNode.position.y - node.position.y;
        offsets[draggedId] = { dx, dy };
        offsetList.push({ id: draggedId, dx, dy });
      }

      dragSubtreeOffsetsRef.current = offsets;
      dragSubtreeOffsetsListRef.current = offsetList;
      cancelPendingDragOverride();
      // RF 在越过 nodeDragThreshold 时才记录抓取点。补回按下至该事件的位移，
      // 保留边缘抓取的相对偏移；后续帧复用该差值，不反复读取容器矩形。
      const down = pointerDownRef.current;
      const pointer = 'touches' in event ? event.touches[0] : event;
      if (screenToFlowPosition && down?.id === node.id && pointer) {
        const from = screenToFlowPosition({ x: down.x, y: down.y });
        const to = screenToFlowPosition({ x: pointer.clientX, y: pointer.clientY });
        const delta = { x: to.x - from.x, y: to.y - from.y };
        dragCorrectionRef.current = {
          ...delta,
          grabX: from.x - node.position.x,
          grabY: from.y - node.position.y,
        };
        const moved = {
          ...node,
          position: { x: node.position.x + delta.x, y: node.position.y + delta.y },
        };
        lastDraggedNodeRef.current = moved;
        commitDragPositionForNode(moved);
        evaluateDropForNode(moved);
      }
    },
    [
      root,
      lockedRootId,
      disabled,
      selection,
      setFocusedNodeId,
      setSelection,
      getNodes,
      cancelPendingDragOverride,
      screenToFlowPosition,
      commitDragPositionForNode,
      evaluateDropForNode,
      prevFocusedNodeIdRef,
    ],
  );

  const onNodeDrag = useCallback<OnNodeDrag>(
    (_, node) => {
      if (!dragNodeIdRef.current) return;
      const delta = dragCorrectionRef.current;
      const draggedNode = delta
        ? { ...node, position: { x: node.position.x + delta.x, y: node.position.y + delta.y } }
        : node;
      lastDraggedNodeRef.current = draggedNode;
      // 首事件立即做一次 O(1) 网格落点评估保证零延迟反馈，同帧后续高频指针事件合并到下一 rAF 统一处理
      if (dragFrameRafRef.current == null) {
        evaluateDropForNode(draggedNode);
        pendingDragNodeRef.current = draggedNode;
        dragFrameRafRef.current = requestAnimationFrame(() => {
          dragFrameRafRef.current = null;
          const latest = pendingDragNodeRef.current;
          pendingDragNodeRef.current = null;
          if (!latest) return;
          commitDragPositionForNode(latest);
          if (latest !== draggedNode) {
            evaluateDropForNode(latest);
          }
        });
        return;
      }
      pendingDragNodeRef.current = draggedNode;
    },
    [commitDragPositionForNode, evaluateDropForNode],
  );

  const applyPreferredSidePatch = useCallback(
    (nodeIds: readonly string[], preferredSide: 'left' | 'right' | null) => {
      if (nodeIds.length === 0) return;
      const fnSingle = updateNodeRef.current;
      const fnBatch = updateNodesBatchRef.current;
      if (nodeIds.length > 1 && fnBatch) {
        fnBatch(nodeIds, { preferredSide });
        return;
      }
      if (fnSingle) {
        for (let i = 0; i < nodeIds.length; i += 1) {
          fnSingle(nodeIds[i]!, { preferredSide });
        }
      }
    },
    [],
  );

  const onNodeDragStop = useCallback<OnNodeDrag>(
    (event, stoppedNode) => {
      const draggedId = dragNodeIdRef.current;
      if (!draggedId) return;
      if (event.type === 'touchcancel') {
        resetDragState();
        return;
      }

      // Android WebView 可能把最后一段位移仅交给 touchend。用释放时的视口换算，
      // 再减去按下时的抓取偏移，以兼容拖至边缘自动平移和非居中抓取。
      const touch = 'changedTouches' in event ? event.changedTouches[0] : undefined;
      const grab = dragCorrectionRef.current;
      let finalNode = pendingDragNodeRef.current;
      if (touch && grab && screenToFlowPosition) {
        const end = screenToFlowPosition({ x: touch.clientX, y: touch.clientY });
        finalNode = {
          ...stoppedNode,
          position: { x: end.x - grab.grabX, y: end.y - grab.grabY },
        };
      }
      if (finalNode) {
        lastDraggedNodeRef.current = finalNode;
        evaluateDropForNode(finalNode);
      }

      const draggedRootIds = dragRootIdsRef.current;
      const draggedSubtreeIds = dragSubtreeIdsRef.current;
      const finalTargetId = dropTargetIdRef.current;
      const curLockedRootId = lockedRootIdRef.current;
      const finalMode = finalTargetId === curLockedRootId ? 'child' : dropModeRef.current;
      const startPos = dragStartPosRef.current;
      const latestNode = lastDraggedNodeRef.current;
      // 与预览和落点判定共用最后一次校正后的坐标。
      const resolvedStoppedNode = latestNode ?? stoppedNode;
      const cachedRootCenterX = rootCenterXRef.current;
      const draggedSize = dragNodeSizeRef.current;

      resetDragState();
      const balancedAnchorActive = isBalancedSideAnchorLayout(layoutIdRef.current);
      const resolveCurrentRootCenterX = (): number | null => {
        if (cachedRootCenterX !== null && Number.isFinite(cachedRootCenterX)) {
          return cachedRootCenterX;
        }
        const rfRoot = getNodes().find((n) => n.id === curLockedRootId);
        if (!rfRoot) return null;
        const rw = rfRoot.measured?.width || rfRoot.width || 140;
        return rfRoot.position.x + rw / 2;
      };
      const resolveDropCenterX = (): number | null => {
        if (!resolvedStoppedNode) return null;
        const w =
          resolvedStoppedNode.measured?.width ||
          resolvedStoppedNode.width ||
          draggedSize.width ||
          100;
        return resolvedStoppedNode.position.x + w / 2;
      };

      if (finalTargetId && draggedId !== finalTargetId) {
        const isInvalidSelfDrop =
          draggedSubtreeIds.size > 0
            ? draggedSubtreeIds.has(finalTargetId)
            : isDescendantOf(root, draggedId, finalTargetId);
        if (!isInvalidSelfDrop) {
          const idsToMove = draggedRootIds.length > 0 ? draggedRootIds : [draggedId];
          let resolvedNewParentId = finalTargetId;
          if (finalMode === 'child') {
            moveNodes(idsToMove, finalTargetId, resolveChildAppendIndex(root, finalTargetId));
          } else {
            const indexCache = getCachedNodeIndex(root);
            const parent = indexCache.parentById.get(finalTargetId) ?? null;
            const idx = indexCache.indexById.get(finalTargetId);
            if (parent && idx !== undefined) {
              const insertIdx = finalMode === 'sibling-before' ? idx : idx + 1;
              resolvedNewParentId = parent.id;
              moveNodes(idsToMove, parent.id, insertIdx);
            } else {
              moveNodes(idsToMove, finalTargetId, resolveChildAppendIndex(root, finalTargetId));
            }
          }

          if (balancedAnchorActive) {
            if (resolvedNewParentId === curLockedRootId) {
              const dropCenterX = resolveDropCenterX();
              const rootCenterX = resolveCurrentRootCenterX();
              if (dropCenterX !== null && rootCenterX !== null) {
                applyPreferredSidePatch(
                  idsToMove,
                  resolveBalancedPreferredSide(dropCenterX, rootCenterX),
                );
              }
            } else {
              applyPreferredSidePatch(idsToMove, null);
            }
          }
          return;
        }
      }

      // 平衡布局下：拖拽现有一级分支越过根节点中轴线释放至空白区时，直接更新左右侧粘性锚定
      if (
        balancedAnchorActive &&
        resolvedStoppedNode &&
        startPos &&
        Math.hypot(
          resolvedStoppedNode.position.x - startPos.x,
          resolvedStoppedNode.position.y - startPos.y,
        ) >= 4
      ) {
        const indexCache = getCachedNodeIndex(root);
        const candidateIds = draggedRootIds.length > 0 ? draggedRootIds : [draggedId];
        const directRootChildIds = candidateIds.filter(
          (id) => indexCache.parentById.get(id)?.id === curLockedRootId,
        );
        if (directRootChildIds.length > 0) {
          const dropCenterX = resolveDropCenterX();
          const rootCenterX = resolveCurrentRootCenterX();
          if (dropCenterX !== null && rootCenterX !== null) {
            applyPreferredSidePatch(
              directRootChildIds,
              resolveBalancedPreferredSide(dropCenterX, rootCenterX),
            );
          }
        }
      }
    },
    [root, getNodes, moveNodes, resetDragState, evaluateDropForNode, applyPreferredSidePatch, screenToFlowPosition],
  );

  // 邻近吸附时继续平移，指针或拖动中心进入目标卡片时才暂停。
  // 复用已提交的拖动位置和起拖时建立的网格，不新增指针监听或每帧状态更新。
  const position = dragNodeIdRef.current && dragPositionOverride[dragNodeIdRef.current];
  const target = dropTargetId && spatialGridRef.current?.byId.get(dropTargetId);
  const grab = dragCorrectionRef.current;
  const overTarget = (dx: number, dy: number) => !!(position && target &&
    Math.abs(position.x + dx - target.x - target.width / 2) <= target.width / 2 &&
    Math.abs(position.y + dy - target.y - target.height / 2) <= target.height / 2);
  const isOverDropTarget = overTarget(dragNodeSizeRef.current.width / 2, dragNodeSizeRef.current.height / 2) ||
    !!(grab && overTarget(grab.grabX, grab.grabY));
  return {
    isDragging,
    dropTargetId,
    isOverDropTarget,
    dropMode,
    dropOrientation,
    dropPreview,
    dragCount,
    dragPositionOverride,
    dragNodeIdRef,
    dragNodeSizeRef,
    dragSubtreeOffsetsRef,
    cancelDrag,
    onNodePointerDownCapture,
    onNodeDragStart,
    onNodeDrag,
    onNodeDragStop,
  };
}
