import type React from 'react';
import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import type { Connection, Node, NodeChange, ReactFlowInstance } from '@xyflow/react';
import type { useMindMapStoreApi } from '../../../store';
import { getCachedNodeIndex } from '../../../store/mindmapStoreHelpers';
import type { MindMapNode } from '../../../types';
import { normalizeMindMapViewport } from '../../../utils/viewport';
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
    (changes: NodeChange[]) => {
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
      if (event.metaKey || event.ctrlKey || event.shiftKey) {
        const curSel = state.selection;
        state.setSelection(
          curSel.includes(node.id) ? curSel.filter((id) => id !== node.id) : [...curSel, node.id],
        );
        state.setFocusedNodeId(node.id);
        return;
      }

      if (curCoarse && !curRecite) {
        const wasSoleSelection =
          state.focusedNodeId === node.id &&
          state.selection.length === 1 &&
          state.selection[0] === node.id &&
          state.editingNodeId !== node.id;
        if (wasSoleSelection) {
          prevFocusedNodeIdRef.current = node.id;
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
      if (state.editingNodeId === node.id) return;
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
      if (curRecite) return;
      if (curCoarse) {
        cancelLongPress();
        suppressNextNodeClick();
        openMobileNodeActions(node.id);
        return;
      }
      openNodeContextMenu(node.id, { x: event.clientX, y: event.clientY });
    },
    [openNodeContextMenu, cancelLongPress, suppressNextNodeClick, openMobileNodeActions],
  );

  return useMemo(
    () => ({
      onConnect,
      onNodesChange,
      onNodeClick,
      onNodeDoubleClick,
      onPaneClick,
      onNodeContextMenu,
    }),
    [onConnect, onNodesChange, onNodeClick, onNodeDoubleClick, onPaneClick, onNodeContextMenu],
  );
}
