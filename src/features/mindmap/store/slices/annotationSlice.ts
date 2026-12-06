/**
 * mindmapStore slice：节点资源引用与跨分支关联线。
 */

import { nanoid } from 'nanoid';
import type { MindMapNodeRef, MindMapAssociation } from '../../types';
import { findNodeById } from '../../utils/node/find';
import { findAssociationPair } from '../mindmapStoreHelpers';
import type {
  AssociationCurvePatch,
  UpdateAssociationCurveOptions,
} from '../mindmapStoreTypes';
import type { MindMapSliceCreator } from '../mindmapStoreRuntime';

function isValidControlOffset(
  offset: { dx: number; dy: number } | null | undefined,
): offset is { dx: number; dy: number } {
  return (
    Boolean(offset) &&
    Number.isFinite(offset!.dx) &&
    Number.isFinite(offset!.dy)
  );
}

function areOffsetsEqual(
  a: { dx: number; dy: number } | undefined,
  b: { dx: number; dy: number } | null | undefined,
): boolean {
  if (b === null || b === undefined) {
    return a === undefined;
  }
  if (!a) return false;
  return Object.is(a.dx, b.dx) && Object.is(a.dy, b.dy);
}

export const createAnnotationSlice: MindMapSliceCreator<
  | 'addNodeRef'
  | 'removeNodeRef'
  | 'addAssociation'
  | 'updateAssociationLabel'
  | 'updateAssociationCurve'
  | 'removeAssociation'
> = (set, get, rt) => {
  const { applyMutation } = rt;

  return {
    // 节点资源引用
    addNodeRef: (nodeId: string, ref: MindMapNodeRef) => {
      applyMutation((state) => {
        const node = findNodeById(state.document.root, nodeId);
        if (!node) return;
        if (!node.refs) {
          node.refs = [];
        }
        // 去重：同一 sourceId 不重复添加
        if (node.refs.some((r) => r.sourceId === ref.sourceId)) return;
        node.refs.push(ref);
      });
    },

    removeNodeRef: (nodeId: string, sourceId: string) => {
      applyMutation((state) => {
        const node = findNodeById(state.document.root, nodeId);
        if (!node?.refs) return;
        node.refs = node.refs.filter((r) => r.sourceId !== sourceId);
        if (node.refs.length === 0) {
          delete node.refs;
        }
      });
    },

    // 跨分支关联线
    addAssociation: (source: string, target: string, label?: string) => {
      if (!source || !target || source === target) return null;
      const { document } = get();
      if (!findNodeById(document.root, source) || !findNodeById(document.root, target)) {
        return null;
      }
      if (findAssociationPair(document.associations, source, target)) {
        return null;
      }

      const id = `assoc_${nanoid(10)}`;
      const association: MindMapAssociation = {
        id,
        source,
        target,
        ...(label != null && label !== '' ? { label } : {}),
      };

      applyMutation((state) => {
        if (!state.document.associations) {
          state.document.associations = [];
        }
        state.document.associations.push(association);
      });

      return id;
    },

    updateAssociationLabel: (id: string, label: string) => {
      const { document } = get();
      const existing = document.associations?.find((a) => a.id === id);
      if (!existing) return;

      applyMutation((state) => {
        const assoc = state.document.associations?.find((a) => a.id === id);
        if (!assoc) return;
        const trimmed = label.trim();
        if (trimmed) {
          assoc.label = trimmed;
        } else {
          delete assoc.label;
        }
      });
    },

    updateAssociationCurve: (
      id: string,
      patch: AssociationCurvePatch,
      options?: UpdateAssociationCurveOptions,
    ) => {
      if (!id || !patch) return;
      const existing = get().document.associations?.find((a) => a.id === id);
      if (!existing) return;

      const hasOffset1 = Object.prototype.hasOwnProperty.call(patch, 'controlOffset1');
      const hasOffset2 = Object.prototype.hasOwnProperty.call(patch, 'controlOffset2');
      const hasArrowMode = patch.arrowMode !== undefined;
      if (!hasOffset1 && !hasOffset2 && !hasArrowMode) return;

      const offset1Unchanged =
        !hasOffset1 ||
        (patch.controlOffset1 === null
          ? existing.controlOffset1 === undefined
          : isValidControlOffset(patch.controlOffset1)
            ? areOffsetsEqual(existing.controlOffset1, patch.controlOffset1)
            : true);
      const offset2Unchanged =
        !hasOffset2 ||
        (patch.controlOffset2 === null
          ? existing.controlOffset2 === undefined
          : isValidControlOffset(patch.controlOffset2)
            ? areOffsetsEqual(existing.controlOffset2, patch.controlOffset2)
            : true);
      const arrowUnchanged = !hasArrowMode || existing.arrowMode === patch.arrowMode;

      if (offset1Unchanged && offset2Unchanged && arrowUnchanged) return;

      const isContinuousOffsetDrag =
        !hasArrowMode &&
        patch.controlOffset1 !== null &&
        patch.controlOffset2 !== null &&
        (isValidControlOffset(patch.controlOffset1) || isValidControlOffset(patch.controlOffset2));

      const coalesceKey =
        options?.coalesceKey !== undefined
          ? options.coalesceKey
          : isContinuousOffsetDrag
            ? `assoc-curve:${id}`
            : null;

      applyMutation(
        (state) => {
          const assoc = state.document.associations?.find((a) => a.id === id);
          if (!assoc) return;

          if (hasOffset1) {
            if (patch.controlOffset1 === null || patch.controlOffset1 === undefined) {
              delete assoc.controlOffset1;
            } else if (isValidControlOffset(patch.controlOffset1)) {
              assoc.controlOffset1 = {
                dx: patch.controlOffset1.dx,
                dy: patch.controlOffset1.dy,
              };
            }
          }

          if (hasOffset2) {
            if (patch.controlOffset2 === null || patch.controlOffset2 === undefined) {
              delete assoc.controlOffset2;
            } else if (isValidControlOffset(patch.controlOffset2)) {
              assoc.controlOffset2 = {
                dx: patch.controlOffset2.dx,
                dy: patch.controlOffset2.dy,
              };
            }
          }

          if (hasArrowMode && patch.arrowMode) {
            assoc.arrowMode = patch.arrowMode;
          }
        },
        { ...options, coalesceKey },
      );
    },

    removeAssociation: (id: string) => {
      const { document } = get();
      if (!document.associations?.some((a) => a.id === id)) return;

      applyMutation((state) => {
        if (!state.document.associations) return;
        state.document.associations = state.document.associations.filter((a) => a.id !== id);
        if (state.document.associations.length === 0) {
          delete state.document.associations;
        }
      });
    },
  };
};
