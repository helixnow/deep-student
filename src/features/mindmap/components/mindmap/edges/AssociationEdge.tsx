import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowCounterClockwise,
  ArrowRight,
  ArrowsLeftRight,
  Minus,
} from '@phosphor-icons/react';
import {
  BaseEdge,
  EdgeLabelRenderer,
  type EdgeProps,
  type Position,
} from '@xyflow/react';
import { useShallow } from 'zustand/react/shallow';
import { DsButton } from '@/components/ui/DsButton';
import { useImeCompositionGuard } from '../../../hooks/useImeCompositionGuard';
import { useMindMapTranslate } from '../../../hooks/useMindMapTheme';
import {
  useMindMapStore,
  useMindMapStoreApi,
  type MindMapStoreApi,
} from '../../../store';
import type { AssociationArrowMode } from '../../../types';
import './associationEdge.css';

export type AssociationEdgeData = {
  kind: 'association';
  associationId: string;
  label?: string;
  editing?: boolean;
  controlOffset1?: { dx: number; dy: number };
  controlOffset2?: { dx: number; dy: number };
  arrowMode?: AssociationArrowMode;
  zoom?: number;
  getZoom?: () => number;
  onLabelChange?: (associationId: string, label: string) => void;
  onLabelEditEnd?: (associationId: string) => void;
  onLabelEditStart?: (associationId: string) => void;
};

export interface AssociationCubicGeometry {
  path: string;
  autoC1x: number;
  autoC1y: number;
  autoC2x: number;
  autoC2y: number;
  c1x: number;
  c1y: number;
  c2x: number;
  c2y: number;
  midX: number;
  midY: number;
}

const MIN_TANGENT_ARM = 24;
const DEFAULT_CURVATURE = 0.25;

function computeAutoControlArm(distance: number, curvature = DEFAULT_CURVATURE): number {
  const raw = distance >= 0 ? 0.5 * distance : curvature * 25 * Math.sqrt(-distance);
  return Math.max(MIN_TANGENT_ARM, raw);
}

function computeAutoControlPoint(
  x: number,
  y: number,
  otherX: number,
  otherY: number,
  position: Position | string | undefined,
  curvature = DEFAULT_CURVATURE,
): [number, number] {
  switch (position) {
    case 'left':
      return [x - computeAutoControlArm(x - otherX, curvature), y];
    case 'right':
      return [x + computeAutoControlArm(otherX - x, curvature), y];
    case 'top':
      return [x, y - computeAutoControlArm(y - otherY, curvature)];
    case 'bottom':
      return [x, y + computeAutoControlArm(otherY - y, curvature)];
    default:
      return [x + (otherX - x) * 0.35, y + (otherY - y) * 0.35];
  }
}

/**
 * 计算三次贝塞尔关联线几何参数：
 * - 自动控制点 + 用户相对偏移 (controlOffset1 / controlOffset2)
 * - 精确三次贝塞尔路径 M sx,sy C c1x,c1y c2x,c2y tx,ty
 * - t=0.5 精确曲线中点 B(0.5) = 0.125*P0 + 0.375*C1 + 0.375*C2 + 0.125*P3
 */
export function computeAssociationCubicGeometry(params: {
  sourceX: number;
  sourceY: number;
  targetX: number;
  targetY: number;
  sourcePosition?: Position | string;
  targetPosition?: Position | string;
  controlOffset1?: { dx: number; dy: number } | null;
  controlOffset2?: { dx: number; dy: number } | null;
  curvature?: number;
}): AssociationCubicGeometry {
  const {
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition = 'right',
    targetPosition = 'left',
    controlOffset1,
    controlOffset2,
    curvature = DEFAULT_CURVATURE,
  } = params;

  const [autoC1x, autoC1y] = computeAutoControlPoint(
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    curvature,
  );
  const [autoC2x, autoC2y] = computeAutoControlPoint(
    targetX,
    targetY,
    sourceX,
    sourceY,
    targetPosition,
    curvature,
  );

  const c1x = autoC1x + (controlOffset1?.dx ?? 0);
  const c1y = autoC1y + (controlOffset1?.dy ?? 0);
  const c2x = autoC2x + (controlOffset2?.dx ?? 0);
  const c2y = autoC2y + (controlOffset2?.dy ?? 0);

  const path = `M ${sourceX},${sourceY} C ${c1x},${c1y} ${c2x},${c2y} ${targetX},${targetY}`;
  const midX = 0.125 * sourceX + 0.375 * c1x + 0.375 * c2x + 0.125 * targetX;
  const midY = 0.125 * sourceY + 0.375 * c1y + 0.375 * c2y + 0.125 * targetY;

  return {
    path,
    autoC1x,
    autoC1y,
    autoC2x,
    autoC2y,
    c1x,
    c1y,
    c2x,
    c2y,
    midX,
    midY,
  };
}

function resolveCanvasZoom(
  targetEl: HTMLElement | null,
  edgeData: AssociationEdgeData | undefined,
  storeApi: MindMapStoreApi,
): number {
  if (typeof edgeData?.zoom === 'number' && Number.isFinite(edgeData.zoom) && edgeData.zoom > 0.01) {
    return edgeData.zoom;
  }
  const fromCallback = edgeData?.getZoom?.();
  if (typeof fromCallback === 'number' && Number.isFinite(fromCallback) && fromCallback > 0.01) {
    return fromCallback;
  }
  const rfInstance = storeApi.getState()._reactFlowGetter?.() as
    | { getZoom?: () => number }
    | null
    | undefined;
  const rfZoom = rfInstance?.getZoom?.();
  if (typeof rfZoom === 'number' && Number.isFinite(rfZoom) && rfZoom > 0.01) {
    return rfZoom;
  }
  const viewportEl = targetEl
    ?.closest('.react-flow')
    ?.querySelector<HTMLElement>('.react-flow__viewport');
  const styleAttr = viewportEl?.getAttribute('style') ?? '';
  const scaleMatch = styleAttr.match(/scale\(([0-9.+-eE]+)\)/);
  if (scaleMatch) {
    const parsed = Number(scaleMatch[1]);
    if (Number.isFinite(parsed) && parsed > 0.01) {
      return parsed;
    }
  }
  return 1;
}

function roundCoord(value: number): number {
  return Math.round(value * 100) / 100;
}

interface ActiveHandleDrag {
  handle: 1 | 2;
  pointerId: number;
  startClientX: number;
  startClientY: number;
  baseDx: number;
  baseDy: number;
  zoom: number;
}

/**
 * 跨分支关联线：
 * - 支持双三次贝塞尔控制点手柄拖拽调节弧度（Pointer Capture + 单步 Undo 合并）
 * - 支持单向终点箭头 / 双向箭头 / 无箭头切换与双击重置默认平滑曲线
 * - 支持曲线 t=0.5 精确中点标签展示与内联编辑
 */
const AssociationEdgeComponent: React.FC<EdgeProps> = ({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  style,
  selected,
  data,
  markerEnd,
  interactionWidth,
}) => {
  const t = useMindMapTranslate();
  const storeApi = useMindMapStoreApi();
  const edgeData = data as AssociationEdgeData | undefined;
  const associationId = edgeData?.associationId ?? id;

  const storeSlice = useMindMapStore(
    useShallow((s) => {
      const found = s.document.associations?.find((a) => a.id === associationId);
      return {
        hasAssoc: Boolean(found),
        storeLabel: found?.label,
        dx1: found?.controlOffset1?.dx,
        dy1: found?.controlOffset1?.dy,
        dx2: found?.controlOffset2?.dx,
        dy2: found?.controlOffset2?.dy,
        arrowMode: found?.arrowMode,
        reciteMode: s.reciteMode,
      };
    }),
  );

  const label = (storeSlice.hasAssoc ? storeSlice.storeLabel : edgeData?.label) ?? edgeData?.label ?? '';
  const isEditing = !!edgeData?.editing;

  const controlOffset1 = useMemo(
    () =>
      storeSlice.hasAssoc
        ? storeSlice.dx1 !== undefined && storeSlice.dy1 !== undefined
          ? { dx: storeSlice.dx1, dy: storeSlice.dy1 }
          : undefined
        : edgeData?.controlOffset1,
    [edgeData?.controlOffset1, storeSlice.dx1, storeSlice.dy1, storeSlice.hasAssoc],
  );

  const controlOffset2 = useMemo(
    () =>
      storeSlice.hasAssoc
        ? storeSlice.dx2 !== undefined && storeSlice.dy2 !== undefined
          ? { dx: storeSlice.dx2, dy: storeSlice.dy2 }
          : undefined
        : edgeData?.controlOffset2,
    [edgeData?.controlOffset2, storeSlice.dx2, storeSlice.dy2, storeSlice.hasAssoc],
  );

  const arrowMode: AssociationArrowMode =
    (storeSlice.hasAssoc ? storeSlice.arrowMode : edgeData?.arrowMode) ?? 'end';

  const hasCustomCurve = Boolean(
    (controlOffset1 && (controlOffset1.dx !== 0 || controlOffset1.dy !== 0)) ||
      (controlOffset2 && (controlOffset2.dx !== 0 || controlOffset2.dy !== 0)),
  );

  const [draft, setDraft] = useState(label);
  const [draggingHandle, setDraggingHandle] = useState<1 | 2 | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const dragRef = useRef<ActiveHandleDrag | null>(null);
  const { onCompositionStart, onCompositionEnd, isComposingKeyEvent } = useImeCompositionGuard();

  useEffect(() => {
    if (!isEditing) return;
    setDraft(label);
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [isEditing, label]);

  const { path: edgePath, c1x, c1y, c2x, c2y, midX, midY } = computeAssociationCubicGeometry({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    controlOffset1,
    controlOffset2,
  });

  const commit = useCallback(() => {
    if (edgeData?.onLabelChange) {
      edgeData.onLabelChange(associationId, draft);
    } else {
      storeApi.getState().updateAssociationLabel(associationId, draft);
    }
    edgeData?.onLabelEditEnd?.(associationId);
  }, [associationId, draft, edgeData, storeApi]);

  const cancel = useCallback(() => {
    setDraft(label);
    edgeData?.onLabelEditEnd?.(associationId);
  }, [associationId, edgeData, label]);

  const handleResetCurve = useCallback(
    (e?: React.SyntheticEvent) => {
      e?.preventDefault();
      e?.stopPropagation();
      dragRef.current = null;
      setDraggingHandle(null);
      storeApi.getState().updateAssociationCurve(associationId, {
        controlOffset1: null,
        controlOffset2: null,
      });
    },
    [associationId, storeApi],
  );

  const handleSetArrowMode = useCallback(
    (nextMode: AssociationArrowMode, e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      storeApi.getState().updateAssociationCurve(associationId, { arrowMode: nextMode });
    },
    [associationId, storeApi],
  );

  const handleControlPointerDown = useCallback(
    (handle: 1 | 2, e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();

      const zoom = resolveCanvasZoom(e.currentTarget, edgeData, storeApi);
      const currentOffset = handle === 1 ? controlOffset1 : controlOffset2;
      const pointerId = e.pointerId ?? 0;

      dragRef.current = {
        handle,
        pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        baseDx: currentOffset?.dx ?? 0,
        baseDy: currentOffset?.dy ?? 0,
        zoom,
      };
      setDraggingHandle(handle);

      try {
        e.currentTarget.setPointerCapture?.(pointerId);
      } catch {}
    },
    [controlOffset1, controlOffset2, edgeData, storeApi],
  );

  const handleControlPointerMove = useCallback(
    (handle: 1 | 2, e: React.PointerEvent<HTMLDivElement>) => {
      const active = dragRef.current;
      const pointerId = e.pointerId ?? 0;
      if (!active || active.handle !== handle || active.pointerId !== pointerId) return;

      e.preventDefault();
      e.stopPropagation();

      const nextOffset = {
        dx: roundCoord(active.baseDx + (e.clientX - active.startClientX) / active.zoom),
        dy: roundCoord(active.baseDy + (e.clientY - active.startClientY) / active.zoom),
      };

      storeApi.getState().updateAssociationCurve(
        associationId,
        handle === 1 ? { controlOffset1: nextOffset } : { controlOffset2: nextOffset },
        { coalesceKey: `assoc-curve:${associationId}` },
      );
    },
    [associationId, storeApi],
  );

  const finishControlDrag = useCallback(
    (handle: 1 | 2, e: React.PointerEvent<HTMLDivElement>) => {
      const active = dragRef.current;
      const pointerId = e.pointerId ?? 0;
      if (!active || active.handle !== handle || active.pointerId !== pointerId) return;

      e.stopPropagation();
      dragRef.current = null;
      setDraggingHandle(null);

      try {
        if (e.currentTarget.hasPointerCapture?.(pointerId)) {
          e.currentTarget.releasePointerCapture?.(pointerId);
        }
      } catch {}
    },
    [],
  );

  const handleControlKeyDown = useCallback(
    (handle: 1 | 2, e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === 'Backspace' || e.key === 'Delete') {
        handleResetCurve(e);
        return;
      }
      const step = e.shiftKey ? 20 : 8;
      let deltaDx = 0;
      let deltaDy = 0;
      if (e.key === 'ArrowLeft') deltaDx = -step;
      else if (e.key === 'ArrowRight') deltaDx = step;
      else if (e.key === 'ArrowUp') deltaDy = -step;
      else if (e.key === 'ArrowDown') deltaDy = step;
      else return;

      e.preventDefault();
      e.stopPropagation();
      const base = handle === 1 ? controlOffset1 : controlOffset2;
      const nextOffset = {
        dx: roundCoord((base?.dx ?? 0) + deltaDx),
        dy: roundCoord((base?.dy ?? 0) + deltaDy),
      };
      storeApi.getState().updateAssociationCurve(
        associationId,
        handle === 1 ? { controlOffset1: nextOffset } : { controlOffset2: nextOffset },
        { coalesceKey: `assoc-curve:${associationId}` },
      );
    },
    [associationId, controlOffset1, controlOffset2, handleResetCurve, storeApi],
  );

  const stroke =
    (style?.stroke as string | undefined) ??
    'var(--mm-association-stroke, var(--mm-text-muted))';
  const strokeWidth = selected
    ? Math.max(Number(style?.strokeWidth ?? 1.5) + 1, 2.5)
    : Number(style?.strokeWidth ?? 1.5);

  const safeMarkerId = `mm-assoc-arrow-${associationId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  const resolvedMarkerEnd =
    arrowMode === 'none' ? undefined : (markerEnd ?? `url(#${safeMarkerId})`);
  const resolvedMarkerStart = arrowMode === 'both' ? `url(#${safeMarkerId})` : undefined;

  const showInteractiveControls = Boolean(selected && !storeSlice.reciteMode);
  const controlPointHint = t('association.controlPointHint', {
    defaultValue: '拖拽控制柄调整弧度，双击控制柄重置',
  });
  const arrowEndLabel = t('association.arrowEnd', { defaultValue: '单向箭头' });
  const arrowBothLabel = t('association.arrowBoth', { defaultValue: '双向箭头' });
  const arrowNoneLabel = t('association.arrowNone', { defaultValue: '无箭头' });
  const resetCurveLabel = t('association.resetCurve', { defaultValue: '重置为自动曲线' });

  return (
    <>
      {arrowMode !== 'none' && (
        <svg className="mm-association-defs-svg" width="0" height="0" aria-hidden="true">
          <defs>
            <marker
              id={safeMarkerId}
              data-testid="mm-association-arrow-marker"
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="6.5"
              markerHeight="6.5"
              markerUnits="strokeWidth"
              orient="auto-start-reverse"
            >
              <path
                d="M 1.5 1.75 L 8.5 5 L 1.5 8.25"
                fill="none"
                stroke={stroke}
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </marker>
          </defs>
        </svg>
      )}
      <BaseEdge
        id={id}
        path={edgePath}
        markerStart={resolvedMarkerStart}
        markerEnd={resolvedMarkerEnd}
        interactionWidth={interactionWidth ?? 20}
        className={selected ? 'mm-association-edge is-selected' : 'mm-association-edge'}
        style={{
          ...style,
          stroke,
          strokeWidth,
          strokeDasharray: (style?.strokeDasharray as string | undefined) ?? '6 4',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          fill: 'none',
          opacity: selected ? 1 : (typeof style?.opacity === 'number' ? style.opacity : 0.72),
        }}
      />
      {showInteractiveControls && (
        <svg
          className="mm-association-guides-svg"
          overflow="visible"
          aria-hidden="true"
          data-testid="mm-association-guides"
        >
          <line
            className="mm-association-guide-line"
            data-testid="mm-association-guide-1"
            x1={sourceX}
            y1={sourceY}
            x2={c1x}
            y2={c1y}
          />
          <line
            className="mm-association-guide-line"
            data-testid="mm-association-guide-2"
            x1={targetX}
            y1={targetY}
            x2={c2x}
            y2={c2y}
          />
        </svg>
      )}
      {(isEditing || !!label || selected) && (
        <EdgeLabelRenderer>
          <div
            className={`mm-association-label${selected ? ' is-selected' : ''}${isEditing ? ' is-editing' : ''}`}
            data-testid="mm-association-label"
            data-arrow-mode={arrowMode}
            style={{
              transform: `translate(-50%, -50%) translate(${midX}px, ${midY}px)`,
              pointerEvents: 'all',
            }}
            onDoubleClick={(e) => {
              e.stopPropagation();
              edgeData?.onLabelEditStart?.(associationId);
            }}
          >
            {isEditing ? (
              <input
                ref={inputRef}
                className="mm-association-label-input nodrag nopan"
                value={draft}
                placeholder={t('association.labelPlaceholder', { defaultValue: '标签' })}
                onChange={(e) => setDraft(e.target.value)}
                onBlur={commit}
                onCompositionStart={onCompositionStart}
                onCompositionEnd={onCompositionEnd}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (isComposingKeyEvent(e)) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commit();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    cancel();
                  }
                }}
                onClick={(e) => e.stopPropagation()}
              />
            ) : (
              <span className={label ? undefined : 'mm-association-label-empty'}>
                {label || t('association.doubleClickHint', { defaultValue: '双击编辑' })}
              </span>
            )}
          </div>

          {showInteractiveControls && !isEditing && (
            <div
              role="toolbar"
              aria-label={t('association.menuLabel', { defaultValue: '关联线菜单' })}
              data-testid="mm-association-toolbar"
              data-arrow-mode={arrowMode}
              className="mm-association-toolbar nopan nodrag"
              style={{
                transform: `translate(${midX}px, ${midY}px) translate(-50%, calc(-100% - 16px))`,
                pointerEvents: 'all',
              }}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
            >
              <DsButton
                variant="ghost"
                size="sm"
                iconOnly
                data-testid="mm-association-arrow-end"
                aria-label={arrowEndLabel}
                title={arrowEndLabel}
                aria-pressed={arrowMode === 'end'}
                className={`mm-association-tool-btn${arrowMode === 'end' ? ' is-active' : ''}`}
                onClick={(e) => handleSetArrowMode('end', e)}
              >
                <ArrowRight size={13} />
              </DsButton>
              <DsButton
                variant="ghost"
                size="sm"
                iconOnly
                data-testid="mm-association-arrow-both"
                aria-label={arrowBothLabel}
                title={arrowBothLabel}
                aria-pressed={arrowMode === 'both'}
                className={`mm-association-tool-btn${arrowMode === 'both' ? ' is-active' : ''}`}
                onClick={(e) => handleSetArrowMode('both', e)}
              >
                <ArrowsLeftRight size={13} />
              </DsButton>
              <DsButton
                variant="ghost"
                size="sm"
                iconOnly
                data-testid="mm-association-arrow-none"
                aria-label={arrowNoneLabel}
                title={arrowNoneLabel}
                aria-pressed={arrowMode === 'none'}
                className={`mm-association-tool-btn${arrowMode === 'none' ? ' is-active' : ''}`}
                onClick={(e) => handleSetArrowMode('none', e)}
              >
                <Minus size={13} />
              </DsButton>
              <span className="mm-association-toolbar-divider" aria-hidden="true" />
              <DsButton
                variant="ghost"
                size="sm"
                iconOnly
                data-testid="mm-association-reset-curve"
                data-has-custom-curve={hasCustomCurve ? 'true' : 'false'}
                aria-label={resetCurveLabel}
                title={resetCurveLabel}
                className={`mm-association-tool-btn${hasCustomCurve ? ' is-customized' : ''}`}
                onClick={handleResetCurve}
              >
                <ArrowCounterClockwise size={13} />
              </DsButton>
            </div>
          )}

          {showInteractiveControls && (
            <>
              <div
                role="button"
                tabIndex={0}
                data-testid="mm-association-handle-1"
                data-control-index="1"
                aria-label={`${controlPointHint} 1`}
                title={controlPointHint}
                className={`mm-association-control-handle nopan nodrag${draggingHandle === 1 ? ' is-dragging' : ''}${controlOffset1 ? ' is-customized' : ''}`}
                style={{
                  transform: `translate(-50%, -50%) translate(${c1x}px, ${c1y}px)`,
                  pointerEvents: 'all',
                }}
                onPointerDown={(e) => handleControlPointerDown(1, e)}
                onPointerMove={(e) => handleControlPointerMove(1, e)}
                onPointerUp={(e) => finishControlDrag(1, e)}
                onPointerCancel={(e) => finishControlDrag(1, e)}
                onLostPointerCapture={(e) => finishControlDrag(1, e)}
                onDoubleClick={handleResetCurve}
                onKeyDown={(e) => handleControlKeyDown(1, e)}
                onClick={(e) => e.stopPropagation()}
              >
                <span className="mm-association-control-dot" aria-hidden="true" />
              </div>
              <div
                role="button"
                tabIndex={0}
                data-testid="mm-association-handle-2"
                data-control-index="2"
                aria-label={`${controlPointHint} 2`}
                title={controlPointHint}
                className={`mm-association-control-handle nopan nodrag${draggingHandle === 2 ? ' is-dragging' : ''}${controlOffset2 ? ' is-customized' : ''}`}
                style={{
                  transform: `translate(-50%, -50%) translate(${c2x}px, ${c2y}px)`,
                  pointerEvents: 'all',
                }}
                onPointerDown={(e) => handleControlPointerDown(2, e)}
                onPointerMove={(e) => handleControlPointerMove(2, e)}
                onPointerUp={(e) => finishControlDrag(2, e)}
                onPointerCancel={(e) => finishControlDrag(2, e)}
                onLostPointerCapture={(e) => finishControlDrag(2, e)}
                onDoubleClick={handleResetCurve}
                onKeyDown={(e) => handleControlKeyDown(2, e)}
                onClick={(e) => e.stopPropagation()}
              >
                <span className="mm-association-control-dot" aria-hidden="true" />
              </div>
            </>
          )}
        </EdgeLabelRenderer>
      )}
    </>
  );
};

export const AssociationEdge = React.memo(AssociationEdgeComponent);
AssociationEdge.displayName = 'AssociationEdge';
