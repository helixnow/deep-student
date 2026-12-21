import type React from 'react';
import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import type { Connection, Node, NodeChangeset, ReactFlowInstance } from '@xyflow/react';
import type { useMindMapStoreApi } from '../../../store';
import { getCachedNodeIndex } from '../../../store/mindmapStoreHelpers';
import type { MindMapNode } from '../../../types';
import { normalizeMindMapViewport } from '../../../utils/viewport';
import { TOUCH_READING_MIN_ZOOM } from './touchReadingViewport';
import { captureRfNodeDimensions } from './useCanvasNodeDrag';
import { isNodeIntersectingViewport } from './useCanvasExcerptDrop';

const EDIT_RESCUE_MIN_ZOOM = 0.85;

/**
 * 保持 onlyRenderVisibleElements 常开的前提下：
 * 若刚进入标题或备注编辑的节点完全处于当前视口外，在绘制前同步将视口居中到目标节点，
 * 确保输入框首帧即被挂载并正常聚焦，而无需关闭全图虚拟化。
 */
export function useOffscreenEditViewportRescue(params: {
  editingNodeId: string | null;
  editingNoteNodeId: string | null;
  isCanvasReady: boolean;
  canvasContainerRef: React.RefObject<HTMLDivElement | null>;
  layoutNodeById: ReadonlyMap<string, Node>;
  rfMeasuredRef: React.MutableRefObject<Map<string, { width: number; height: number }>>;
  reactFlowInstance: ReactFlowInstance;
}): void {
  const {
    editingNodeId,
    editingNoteNodeId,
    isCanvasReady,
    canvasContainerRef,
    layoutNodeById,
    rfMeasuredRef,
    reactFlowInstance,
  } = params;
  const activeEditingTargetId = editingNodeId ?? editingNoteNodeId;

  useLayoutEffect(() => {
    if (!activeEditingTargetId || !isCanvasReady) return;
    const targetNode =
      layoutNodeById.get(activeEditingTargetId) ??
      reactFlowInstance.getNodes().find((n) => n.id === activeEditingTargetId);
    const viewportRect = canvasContainerRef.current?.getBoundingClientRect();
    if (!targetNode || !viewportRect || viewportRect.width <= 1 || viewportRect.height <= 1) {
      return;
    }
    const measuredDim = rfMeasuredRef.current.get(activeEditingTargetId);
    const nodeWidth = measuredDim?.width || targetNode.measured?.width || targetNode.width || 100;
    const nodeHeight = measuredDim?.height || targetNode.measured?.height || targetNode.height || 36;
    if (
      isNodeIntersectingViewport(
        reactFlowInstance.flowToScreenPosition,
        targetNode.position,
        nodeWidth,
        nodeHeight,
        viewportRect,
      )
    ) {
      return;
    }
    const currentZoom =
      normalizeMindMapViewport({ x: 0, y: 0, zoom: reactFlowInstance.getZoom() })?.zoom ?? 1;
    void reactFlowInstance.setCenter(
      targetNode.position.x + nodeWidth / 2,
      targetNode.position.y + nodeHeight / 2,
      {
        zoom: Math.max(currentZoom, EDIT_RESCUE_MIN_ZOOM),
        duration: 0,
      },
    );
  }, [
    activeEditingTargetId,
    isCanvasReady,
    canvasContainerRef,
    layoutNodeById,
    rfMeasuredRef,
    reactFlowInstance,
  ]);
}

interface CanvasAssociationController {
  associatingFromId: string | null;
  clearAssociationMode: () => void;
  setSelectedAssociationId: (id: string | null) => void;
  setEditingAssociationId: (id: string | null) => void;
}

interface CanvasTouchController {
  suppressNodeClickRef: React.MutableRefObject<boolean>;
  cancelLongPress: () => void;
  suppressNextNodeClick: () => void;
  openMobileNodeActions: (nodeId: string) => void;
}

export interface UseCanvasPointerHandlersOptions {
  reactFlowInstance?: ReactFlowInstance;
  onFitView?: () => void;
  root: MindMapNode;
  storeApi: ReturnType<typeof useMindMapStoreApi>;
  assoc: CanvasAssociationController;
  touch: CanvasTouchController;
  isCoarsePointer: boolean;
  reciteMode: boolean;
  rfMeasuredRef: React.MutableRefObject<Map<string, { width: number; height: number }>>;
  prevFocusedNodeIdRef: React.MutableRefObject<string | null>;
  openNodeContextMenu: (nodeId: string, position: { x: number; y: number }) => void;
  closeContextMenu: () => void;
}

/**
 * 画布节点与空白区指针交互回调：
 * 按原子字段与 ref 解耦 assoc / touch 包装对象，确保切焦点、框选与 60fps 拖拽期间
 * 所有传给 <ReactFlow> 的事件处理器引用恒定，不击穿 GraphView / NodeRenderer 的 React.memo。
 */
export function useCanvasPointerHandlers({
  reactFlowInstance,
  onFitView,
  root,
  storeApi,
  assoc,
  touch,
  isCoarsePointer,
  reciteMode,
  rfMeasuredRef,
  prevFocusedNodeIdRef,
  openNodeContextMenu,
  closeContextMenu,
}: UseCanvasPointerHandlersOptions) {
  const {
    associatingFromId,
    clearAssociationMode,
    setSelectedAssociationId,
    setEditingAssociationId,
  } = assoc;
  const {
    suppressNodeClickRef,
    cancelLongPress,
    suppressNextNodeClick,
    openMobileNodeActions,
  } = touch;

  const liveRef = useRef({
    root,
    associatingFromId,
    isCoarsePointer,
    reciteMode,
  });
  liveRef.current = {
    root,
    associatingFromId,
    isCoarsePointer,
    reciteMode,
  };

  // 缩小的相邻节点可能被浏览器合成为一次双击。用实际指针和节点判断，
  // 保留同一节点正文双击及混合设备上的鼠标和触笔。
  const lastTouchNode = useRef<string | null>(null);
  const crossedNodes = useRef(false);
  const lastTouchOnPane = useRef(false);
  const bothTouchesOnPane = useRef(false);
  const onTouchPointerDownCapture = useCallback((event: React.PointerEvent) => {
    const touch = event.pointerType === 'touch' && event.isPrimary;
    const target = event.target as Element;
    const pane = touch && target.classList.contains('react-flow__pane');
    bothTouchesOnPane.current = pane && lastTouchOnPane.current;
    lastTouchOnPane.current = pane;
    const id = touch ? target.closest<HTMLElement>('.react-flow__node')?.dataset.id : null;
    crossedNodes.current = !!id && !!lastTouchNode.current && id !== lastTouchNode.current;
    lastTouchNode.current = id ?? null;
  }, []);
  const onDoubleClickCapture = useCallback((event: React.MouseEvent) => {
    const multiSelect = storeApi.getState().touchMultiSelectMode;
    const target = event.target as Element;
    // 复用浏览器双击判定，触控双击空白收回全图，节点双击仍进入编辑。
    if (!multiSelect && bothTouchesOnPane.current && target.classList.contains('react-flow__pane')) {
      onFitView?.();
      return;
    }
    // 快速点击正文末尾和折叠按钮也可能合成为双击，避免折叠时同时唤起键盘。
    if (lastTouchNode.current && target.closest('.mm-collapse-btn')) {
      event.stopPropagation();
      return;
    }
    if (!multiSelect && !crossedNodes.current) return;
    if (target.closest('textarea, input, button, [contenteditable="true"]')) return;
    const id = target.closest<HTMLElement>('.react-flow__node')?.dataset.id;
    if (id && (multiSelect || id === lastTouchNode.current)) event.stopPropagation();
  }, [storeApi, onFitView]);

  const onConnect = useCallback(
    (connection: Connection) => {
      const { source: sourceId, target: targetId } = connection;
      if (!sourceId || !targetId || sourceId === targetId) return;
      const state = storeApi.getState();
      const activeRoot = state.document?.root ?? liveRef.current.root;
      const targetNode = getCachedNodeIndex(activeRoot).nodeById.get(targetId);
      if (!targetNode) return;
      state.moveNode(sourceId, targetId, targetNode.children.length);
      state.setSelection([sourceId]);
      state.setFocusedNodeId(sourceId);
    },
    [storeApi],
  );

  const onNodesChange = useCallback(
    (changes: NodeChangeset) => {
      captureRfNodeDimensions(changes, rfMeasuredRef.current);
    },
    [rfMeasuredRef],
  );

  const onNodeClick = useCallback(
    (event: React.MouseEvent, node: Node) => {
      if (suppressNodeClickRef.current) {
        suppressNodeClickRef.current = false;
        return;
      }
      const {
        associatingFromId: curAssociatingFromId,
        isCoarsePointer: curCoarse,
        reciteMode: curRecite,
      } = liveRef.current;
      const state = storeApi.getState();
      if (curAssociatingFromId) {
        event.stopPropagation();
        if (node.id !== curAssociatingFromId) {
          state.addAssociation(curAssociatingFromId, node.id);
        }
        clearAssociationMode();
        setSelectedAssociationId(null);
        state.setSelection([node.id]);
        state.setFocusedNodeId(node.id);
        return;
      }

      setSelectedAssociationId(null);
      setEditingAssociationId(null);
      if (state.touchMoveTargetPending) {
        if (!state.moveTouchSelectionTo(node.id)) state.setFocusedNodeId(null);
        // 工具条会按移动后的最终位置做最小避让，避免焦点监听再次居中。
        prevFocusedNodeIdRef.current = storeApi.getState().focusedNodeId;
        return;
      }
      if (state.touchMultiSelectMode || event.metaKey || event.ctrlKey || event.shiftKey) {
        const curSel = state.selection;
        if (state.touchMultiSelectMode && (node.id === state.document.root.id || node.id === state.viewRootId)) {
          // 节点自身的 click 先于画布回调设置焦点。根不能加入移动组，恢复选区焦点。
          state.setFocusedNodeId(curSel[curSel.length - 1] ?? null);
          return;
        }
        const selection = curSel.includes(node.id)
          ? curSel.filter((id) => id !== node.id)
          : [...curSel, node.id];
        // 空选区会回退高亮焦点节点，反选时必须一起移走焦点，防止 Delete 误删。
        const focusedNodeId = selection[selection.length - 1] ?? null;
        if (state.touchMultiSelectMode) prevFocusedNodeIdRef.current = focusedNodeId;
        storeApi.setState({ selection, focusedNodeId, selectionAnchorId: focusedNodeId });
        return;
      }

      if (curCoarse && !curRecite) {
        // 底部工具条会按可见区域微调画布，不要同时居中，避免第二次点按落空。
        prevFocusedNodeIdRef.current = node.id;
        if (reactFlowInstance && reactFlowInstance.getZoom() < TOUCH_READING_MIN_ZOOM) {
          // 全图中的一次轻触只用于定位。即便之前已选中，也不直接唤起键盘。
          state.setSelection([node.id]);
          state.setFocusedNodeId(node.id);
          // 保持主题中心的屏幕坐标不变，双击第二下仍落在同一主题。仅在遮挡时由底栏避让。
          const { x, y, zoom } = reactFlowInstance.getViewport();
          const cx = node.position.x + (node.measured?.width ?? node.width ?? 140) / 2;
          const cy = node.position.y + (node.measured?.height ?? node.height ?? 36) / 2;
          void reactFlowInstance.setViewport({ x: x + cx * (zoom - 1), y: y + cy * (zoom - 1), zoom: 1 });
          return;
        }
        const wasSoleSelection =
          state.focusedNodeId === node.id &&
          state.selection.length === 1 &&
          state.selection[0] === node.id &&
          state.editingNodeId !== node.id;
        if (wasSoleSelection) {
          state.setSelection([node.id]);
          state.setFocusedNodeId(node.id);
          state.setEditingNodeId(node.id);
          return;
        }
      }

      state.setSelection([node.id]);
      state.setFocusedNodeId(node.id);
    },
    [
      suppressNodeClickRef,
      reactFlowInstance,
      storeApi,
      clearAssociationMode,
      setSelectedAssociationId,
      setEditingAssociationId,
      prevFocusedNodeIdRef,
    ],
  );

  const onNodeDoubleClick = useCallback(
    (_: React.MouseEvent, node: Node) => {
      if (liveRef.current.reciteMode) return;
      const state = storeApi.getState();
      if (state.touchMultiSelectMode || state.editingNodeId === node.id) return;
      prevFocusedNodeIdRef.current = node.id;
      state.setSelection([node.id]);
      state.setFocusedNodeId(node.id);
      state.setEditingNodeId(node.id);
    },
    [storeApi, prevFocusedNodeIdRef],
  );

  const onPaneClick = useCallback(() => {
    if (liveRef.current.associatingFromId) {
      clearAssociationMode();
      return;
    }
    const state = storeApi.getState();
    if (state.touchMoveTargetPending) return;
    state.setFocusedNodeId(null);
    state.setSelection([]);
    state.setEditingNodeId(null);
    state.setEditingNoteNodeId(null);
    setSelectedAssociationId(null);
    setEditingAssociationId(null);
    closeContextMenu();
  }, [clearAssociationMode, setSelectedAssociationId, setEditingAssociationId, closeContextMenu, storeApi]);

  const onNodeContextMenu = useCallback(
    (event: React.MouseEvent, node: Node) => {
      event.preventDefault();
      const { reciteMode: curRecite, isCoarsePointer: curCoarse } = liveRef.current;
      if (curRecite || storeApi.getState().touchMultiSelectMode) return;
      if (curCoarse) {
        cancelLongPress();
        if ((event.target as Element | null)?.closest?.('.mm-collapse-btn')) return;
        suppressNextNodeClick();
        openMobileNodeActions(node.id);
        return;
      }
      openNodeContextMenu(node.id, { x: event.clientX, y: event.clientY });
    },
    [storeApi, openNodeContextMenu, cancelLongPress, suppressNextNodeClick, openMobileNodeActions],
  );

  return useMemo(
    () => ({
      onTouchPointerDownCapture,
      onDoubleClickCapture,
      onConnect,
      onNodesChange,
      onNodeClick,
      onNodeDoubleClick,
      onPaneClick,
      onNodeContextMenu,
    }),
    [
      onTouchPointerDownCapture, onDoubleClickCapture,
      onConnect, onNodesChange, onNodeClick, onNodeDoubleClick, onPaneClick, onNodeContextMenu,
    ],
  );
}
