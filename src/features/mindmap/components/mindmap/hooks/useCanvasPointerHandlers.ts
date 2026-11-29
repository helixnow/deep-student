import type React from 'react';
import { useCallback } from 'react';
import type { Connection, Node, NodeChange } from '@xyflow/react';
import type { useMindMapStoreApi } from '../../../store';
import type { MindMapNode } from '../../../types';
import { findNodeById } from '../../../utils/node/find';
import { captureRfNodeDimensions } from './useCanvasNodeDrag';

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
  const onConnect = useCallback(
    (connection: Connection) => {
      const { source: sourceId, target: targetId } = connection;
      if (!sourceId || !targetId || sourceId === targetId) return;
      const targetNode = findNodeById(root, targetId);
      if (!targetNode) return;
      const state = storeApi.getState();
      state.moveNode(sourceId, targetId, targetNode.children.length);
      state.setSelection([sourceId]);
      state.setFocusedNodeId(sourceId);
    },
    [root, storeApi],
  );

  const onNodesChange = useCallback(
    (changes: NodeChange[]) => {
      captureRfNodeDimensions(changes, rfMeasuredRef.current);
    },
    [rfMeasuredRef],
  );

  const onNodeClick = useCallback(
    (event: React.MouseEvent, node: Node) => {
      if (touch.suppressNodeClickRef.current) {
        touch.suppressNodeClickRef.current = false;
        return;
      }
      const state = storeApi.getState();
      if (assoc.associatingFromId) {
        event.stopPropagation();
        if (node.id !== assoc.associatingFromId) {
          state.addAssociation(assoc.associatingFromId, node.id);
        }
        assoc.clearAssociationMode();
        assoc.setSelectedAssociationId(null);
        state.setSelection([node.id]);
        state.setFocusedNodeId(node.id);
        return;
      }

      assoc.setSelectedAssociationId(null);
      assoc.setEditingAssociationId(null);
      if (event.metaKey || event.ctrlKey || event.shiftKey) {
        const curSel = state.selection;
        state.setSelection(
          curSel.includes(node.id) ? curSel.filter((id) => id !== node.id) : [...curSel, node.id],
        );
        state.setFocusedNodeId(node.id);
        return;
      }

      if (isCoarsePointer && !reciteMode) {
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
    [touch.suppressNodeClickRef, storeApi, assoc, isCoarsePointer, reciteMode, prevFocusedNodeIdRef],
  );

  const onNodeDoubleClick = useCallback(
    (_: React.MouseEvent, node: Node) => {
      if (reciteMode) return;
      const state = storeApi.getState();
      if (state.editingNodeId === node.id) return;
      prevFocusedNodeIdRef.current = node.id;
      state.setSelection([node.id]);
      state.setFocusedNodeId(node.id);
      state.setEditingNodeId(node.id);
    },
    [reciteMode, storeApi, prevFocusedNodeIdRef],
  );

  const onPaneClick = useCallback(() => {
    if (assoc.associatingFromId) {
      assoc.clearAssociationMode();
      return;
    }
    const state = storeApi.getState();
    state.setFocusedNodeId(null);
    state.setSelection([]);
    state.setEditingNodeId(null);
    state.setEditingNoteNodeId(null);
    assoc.setSelectedAssociationId(null);
    assoc.setEditingAssociationId(null);
    closeContextMenu();
  }, [assoc, closeContextMenu, storeApi]);

  const onNodeContextMenu = useCallback(
    (event: React.MouseEvent, node: Node) => {
      event.preventDefault();
      if (reciteMode) return;
      if (isCoarsePointer) {
        touch.cancelLongPress();
        touch.suppressNextNodeClick();
        touch.openMobileNodeActions(node.id);
        return;
      }
      openNodeContextMenu(node.id, { x: event.clientX, y: event.clientY });
    },
    [openNodeContextMenu, reciteMode, isCoarsePointer, touch],
  );

  return {
    onConnect,
    onNodesChange,
    onNodeClick,
    onNodeDoubleClick,
    onPaneClick,
    onNodeContextMenu,
  };
}
