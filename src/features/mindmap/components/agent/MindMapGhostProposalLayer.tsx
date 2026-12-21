import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRight, Check, GitBranch, X } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { cn } from '@/utils/cn';
import {
  acceptMindmapSuggestionBranch,
  rejectMindmapSuggestionBranch,
  getMindmapSuggestion,
  subscribeMindmapSuggestions,
  type MindmapAgentSuggestion,
} from '@/stores/mindmapSuggestionStore';
import { useMindMapStore, useMindMapStoreApi } from '../../store';
import {
  computeGhostCanvasProjection,
  type GhostCanvasProjection,
  type RenderedNodeBox,
} from './ghostProjection';
import '../../styles/ghost-proposal.css';

// ============================================================================
// Camera-Comfort 常量与几何类型定义
// ============================================================================

export const GHOST_CAMERA_TOP_SAFE_INSET = 64;
export const GHOST_CAMERA_BOTTOM_SAFE_INSET = 76;
export const GHOST_CAMERA_SIDE_SAFE_INSET = 24;
export const GHOST_CAMERA_COMFORT_DURATION_MS = 280;
export const GHOST_CAMERA_MIN_ZOOM = 0.45;

const SAFE_INNER_CUSHION_PX = 16;
const MIN_SAFE_VIEWPORT_SPAN_PX = 40;
const BOUNDS_EPSILON = 0.5;
const DEFAULT_ANCHOR_WIDTH = 120;
const DEFAULT_ANCHOR_HEIGHT = 38;
const DIFF_PILL_TOP_OFFSET = 30;
const DIFF_PILL_MIN_WIDTH = 164;

export interface GhostWorldBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

export interface SafeWorldRect {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

export interface CameraComfortInsets {
  top?: number;
  bottom?: number;
  side?: number;
}

export interface CameraComfortDecision {
  shouldMove: boolean;
  safeWorldRect: SafeWorldRect;
  targetCenter: { x: number; y: number };
  targetViewport: { x: number; y: number; zoom: number };
  targetZoom: number;
  minZoom: number;
  maxZoom: number;
  duration: number;
}

export interface GhostReactFlowBridge {
  getNodes?: () => unknown[];
  getViewport?: () => { x: number; y: number; zoom: number };
  getZoom?: () => number;
  setCenter?: (
    x: number,
    y: number,
    options?: { zoom?: number; duration?: number },
  ) => unknown;
  fitBounds?: (
    bounds: { x: number; y: number; width: number; height: number },
    options?: { padding?: number | `${number}%`; duration?: number },
  ) => unknown;
  setViewport?: (
    viewport: { x: number; y: number; zoom: number },
    options?: { duration?: number },
  ) => unknown;
}

// ============================================================================
// 跨组件镜头定位事件总线（供建议条按需聚焦整体提案或指定分支）
// ============================================================================

export interface GhostProposalCameraFocusRequest {
  mindmapId: string;
  branchId?: string | null;
}

type GhostCameraFocusListener = (req: GhostProposalCameraFocusRequest) => boolean;

const ghostCameraFocusListeners = new Set<GhostCameraFocusListener>();
const pendingCameraFocusByMindmap = new Map<string, GhostProposalCameraFocusRequest>();

export function requestGhostProposalCameraFocus(
  mindmapId: string,
  branchId?: string | null,
): void {
  const req: GhostProposalCameraFocusRequest = {
    mindmapId,
    branchId: branchId ?? null,
  };
  let handled = false;
  for (const listener of ghostCameraFocusListeners) {
    if (listener(req)) {
      handled = true;
    }
  }
  if (!handled) {
    pendingCameraFocusByMindmap.set(mindmapId, req);
  }
}

export function subscribeGhostProposalCameraFocus(
  listener: GhostCameraFocusListener,
): () => void {
  ghostCameraFocusListeners.add(listener);
  return () => {
    ghostCameraFocusListeners.delete(listener);
  };
}

export function __clearPendingGhostCameraFocus(): void {
  pendingCameraFocusByMindmap.clear();
}

// ============================================================================
// Camera-Comfort 纯几何计算函数
// ============================================================================

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function resolveEffectiveScreenInsets(
  containerWidth: number,
  containerHeight: number,
  insets?: CameraComfortInsets,
): { left: number; right: number; top: number; bottom: number } {
  const rawTop = Math.max(0, insets?.top ?? GHOST_CAMERA_TOP_SAFE_INSET);
  const rawBottom = Math.max(0, insets?.bottom ?? GHOST_CAMERA_BOTTOM_SAFE_INSET);
  const rawSide = Math.max(0, insets?.side ?? GHOST_CAMERA_SIDE_SAFE_INSET);

  const verticalBudget = Math.max(0, containerHeight - MIN_SAFE_VIEWPORT_SPAN_PX);
  const totalVerticalInset = rawTop + rawBottom;
  const vScale =
    totalVerticalInset > verticalBudget && totalVerticalInset > 0
      ? verticalBudget / totalVerticalInset
      : 1;

  const horizontalBudget = Math.max(0, containerWidth - MIN_SAFE_VIEWPORT_SPAN_PX);
  const totalHorizontalInset = rawSide * 2;
  const hScale =
    totalHorizontalInset > horizontalBudget && totalHorizontalInset > 0
      ? horizontalBudget / totalHorizontalInset
      : 1;

  const effSide = rawSide * hScale;
  const effTop = rawTop * vScale;
  const effBottom = rawBottom * vScale;

  return {
    left: effSide,
    right: Math.max(effSide + 1, containerWidth - effSide),
    top: effTop,
    bottom: Math.max(effTop + 1, containerHeight - effBottom),
  };
}

export function computeSafeWorldRect(
  viewport: readonly [number, number, number],
  containerWidth: number,
  containerHeight: number,
  insets?: CameraComfortInsets,
): SafeWorldRect {
  const [tx, ty, rawZoom] = viewport;
  const zoom = Number.isFinite(rawZoom) && rawZoom > 0.01 ? rawZoom : 1;
  const screenBox = resolveEffectiveScreenInsets(containerWidth, containerHeight, insets);

  const minX = (screenBox.left - tx) / zoom;
  const maxX = (screenBox.right - tx) / zoom;
  const minY = (screenBox.top - ty) / zoom;
  const maxY = (screenBox.bottom - ty) / zoom;

  return {
    minX,
    minY,
    maxX,
    maxY,
    width: Math.max(1, maxX - minX),
    height: Math.max(1, maxY - minY),
  };
}

function parseSvgMoveStart(pathD: string): { x: number; y: number } | null {
  const match = pathD.match(/^\s*M\s*([+-]?\d+(?:\.\d+)?)\s+([+-]?\d+(?:\.\d+)?)/);
  if (!match) return null;
  const x = Number(match[1]);
  const y = Number(match[2]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

function extractFallbackPositionMap(
  rawNodes: readonly unknown[] | undefined,
): Map<string, RenderedNodeBox> {
  const fallback = new Map<string, RenderedNodeBox>();
  if (!Array.isArray(rawNodes)) return fallback;
  for (const raw of rawNodes) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as {
      id?: unknown;
      position?: { x?: unknown; y?: unknown };
      measured?: { width?: unknown; height?: unknown };
      width?: unknown;
      height?: unknown;
    };
    if (typeof item.id !== 'string') continue;
    const x = item.position?.x;
    const y = item.position?.y;
    if (typeof x !== 'number' || !Number.isFinite(x)) continue;
    if (typeof y !== 'number' || !Number.isFinite(y)) continue;
    const width =
      typeof item.measured?.width === 'number' && item.measured.width > 0
        ? item.measured.width
        : typeof item.width === 'number' && item.width > 0
          ? item.width
          : DEFAULT_ANCHOR_WIDTH;
    const height =
      typeof item.measured?.height === 'number' && item.measured.height > 0
        ? item.measured.height
        : typeof item.height === 'number' && item.height > 0
          ? item.height
          : DEFAULT_ANCHOR_HEIGHT;
    fallback.set(item.id, { x, y, width, height });
  }
  return fallback;
}

export interface ComputeGhostProposalBoundsInput {
  projection: GhostCanvasProjection;
  suggestion: MindmapAgentSuggestion;
  realPositions: ReadonlyMap<string, RenderedNodeBox>;
  rawNodes?: readonly unknown[];
  branchId?: string | null;
}

export function computeGhostProposalBounds({
  projection,
  suggestion,
  realPositions,
  rawNodes,
  branchId,
}: ComputeGhostProposalBoundsInput): GhostWorldBounds | null {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let hasBox = false;

  const includeRect = (x1: number, y1: number, x2: number, y2: number): void => {
    if (
      !Number.isFinite(x1) ||
      !Number.isFinite(y1) ||
      !Number.isFinite(x2) ||
      !Number.isFinite(y2)
    ) {
      return;
    }
    hasBox = true;
    if (x1 < minX) minX = x1;
    if (y1 < minY) minY = y1;
    if (x2 > maxX) maxX = x2;
    if (y2 > maxY) maxY = y2;
  };

  const targetBranches = branchId
    ? suggestion.branches.filter((b) => b.branchId === branchId)
    : suggestion.branches;
  const targetBranchIds = branchId
    ? new Set(targetBranches.map((b) => b.branchId))
    : null;

  const fallbackNodes = extractFallbackPositionMap(rawNodes);
  const resolveAnchorBox = (nodeId: string): RenderedNodeBox | undefined =>
    realPositions.get(nodeId) ?? fallbackNodes.get(nodeId);

  for (const gNode of projection.ghostNodes) {
    if (targetBranchIds && !targetBranchIds.has(gNode.branchId)) continue;
    includeRect(gNode.x, gNode.y, gNode.x + gNode.width, gNode.y + gNode.height);
  }

  for (const ann of projection.annotations) {
    if (targetBranchIds && !targetBranchIds.has(ann.branchId)) continue;
    const pillWidth = Math.max(ann.width + 4, DIFF_PILL_MIN_WIDTH);
    includeRect(
      ann.x - 4,
      ann.y - DIFF_PILL_TOP_OFFSET,
      ann.x + pillWidth,
      ann.y + ann.height + 4,
    );
  }

  for (const branch of targetBranches) {
    const anchorBox = resolveAnchorBox(branch.anchorNodeId);
    if (anchorBox) {
      includeRect(
        anchorBox.x,
        anchorBox.y,
        anchorBox.x + anchorBox.width,
        anchorBox.y + anchorBox.height,
      );
    } else {
      const entryEdge = projection.ghostEdges.find(
        (e) => e.branchId === branch.branchId && e.sourceId === branch.anchorNodeId,
      );
      const startPt = entryEdge ? parseSvgMoveStart(entryEdge.pathD) : null;
      if (startPt) {
        const firstGhost = projection.ghostNodes.find((g) => g.branchId === branch.branchId);
        const growsRight = !firstGhost || firstGhost.x >= startPt.x;
        const ax1 = growsRight ? startPt.x - DEFAULT_ANCHOR_WIDTH : startPt.x;
        includeRect(
          ax1,
          startPt.y - DEFAULT_ANCHOR_HEIGHT / 2,
          ax1 + DEFAULT_ANCHOR_WIDTH,
          startPt.y + DEFAULT_ANCHOR_HEIGHT / 2,
        );
      }
    }

    if (branch.targetParentId) {
      const targetBox = resolveAnchorBox(branch.targetParentId);
      if (targetBox) {
        includeRect(
          targetBox.x,
          targetBox.y,
          targetBox.x + targetBox.width,
          targetBox.y + targetBox.height,
        );
      }
    }
  }

  if (!hasBox) return null;

  return {
    minX,
    minY,
    maxX,
    maxY,
    width: Math.max(1, maxX - minX),
    height: Math.max(1, maxY - minY),
  };
}

export interface EvaluateCameraComfortInput {
  ghostBounds: GhostWorldBounds;
  viewport: readonly [number, number, number];
  containerWidth: number;
  containerHeight: number;
  mode?: 'auto' | 'manual';
  reducedMotion?: boolean;
  insets?: CameraComfortInsets;
}

export function evaluateCameraComfortFraming({
  ghostBounds,
  viewport,
  containerWidth,
  containerHeight,
  mode = 'auto',
  reducedMotion = false,
  insets,
}: EvaluateCameraComfortInput): CameraComfortDecision {
  const [tx, ty, rawZoom] = viewport;
  const currentZoom = Number.isFinite(rawZoom) && rawZoom > 0.01 ? rawZoom : 1;
  const minZoom = GHOST_CAMERA_MIN_ZOOM;
  const maxZoom = Math.max(currentZoom, 1.0);
  const duration = reducedMotion ? 0 : GHOST_CAMERA_COMFORT_DURATION_MS;

  const screenBox = resolveEffectiveScreenInsets(containerWidth, containerHeight, insets);
  const safeWorldRect = computeSafeWorldRect(
    [tx, ty, currentZoom],
    containerWidth,
    containerHeight,
    insets,
  );

  const isInsideSafeRect =
    ghostBounds.minX >= safeWorldRect.minX - BOUNDS_EPSILON &&
    ghostBounds.maxX <= safeWorldRect.maxX + BOUNDS_EPSILON &&
    ghostBounds.minY >= safeWorldRect.minY - BOUNDS_EPSILON &&
    ghostBounds.maxY <= safeWorldRect.maxY + BOUNDS_EPSILON;

  if (mode === 'auto' && isInsideSafeRect) {
    return {
      shouldMove: false,
      safeWorldRect,
      targetCenter: {
        x: (containerWidth / 2 - tx) / currentZoom,
        y: (containerHeight / 2 - ty) / currentZoom,
      },
      targetViewport: { x: tx, y: ty, zoom: currentZoom },
      targetZoom: currentZoom,
      minZoom,
      maxZoom,
      duration,
    };
  }

  const safeScreenWidth = Math.max(MIN_SAFE_VIEWPORT_SPAN_PX, screenBox.right - screenBox.left);
  const safeScreenHeight = Math.max(MIN_SAFE_VIEWPORT_SPAN_PX, screenBox.bottom - screenBox.top);
  const availWidth = Math.max(MIN_SAFE_VIEWPORT_SPAN_PX, safeScreenWidth - SAFE_INNER_CUSHION_PX * 2);
  const availHeight = Math.max(
    MIN_SAFE_VIEWPORT_SPAN_PX,
    safeScreenHeight - SAFE_INNER_CUSHION_PX * 2,
  );

  const fitZoom = Math.min(
    availWidth / Math.max(1, ghostBounds.width),
    availHeight / Math.max(1, ghostBounds.height),
  );

  const baseDesiredZoom =
    mode === 'manual' ? Math.max(currentZoom, 0.85) : Math.max(currentZoom, minZoom);
  const targetZoom = clamp(Math.min(baseDesiredZoom, fitZoom), minZoom, maxZoom);

  const intersectsCurrentSafeRect =
    ghostBounds.maxX >= safeWorldRect.minX &&
    ghostBounds.minX <= safeWorldRect.maxX &&
    ghostBounds.maxY >= safeWorldRect.minY &&
    ghostBounds.minY <= safeWorldRect.maxY;

  const fitsComfortablyAtCurrentZoom =
    Math.abs(targetZoom - currentZoom) < 1e-4 &&
    ghostBounds.width * targetZoom <= availWidth &&
    ghostBounds.height * targetZoom <= availHeight;

  let nextTx: number;
  let nextTy: number;

  if (mode === 'auto' && intersectsCurrentSafeRect && fitsComfortablyAtCurrentZoom) {
    const gLeft = ghostBounds.minX * targetZoom + tx;
    const gRight = ghostBounds.maxX * targetZoom + tx;
    const gTop = ghostBounds.minY * targetZoom + ty;
    const gBottom = ghostBounds.maxY * targetZoom + ty;

    const minAllowedLeft = screenBox.left + SAFE_INNER_CUSHION_PX;
    const maxAllowedRight = screenBox.right - SAFE_INNER_CUSHION_PX;
    const minAllowedTop = screenBox.top + SAFE_INNER_CUSHION_PX;
    const maxAllowedBottom = screenBox.bottom - SAFE_INNER_CUSHION_PX;

    let dx = 0;
    if (gLeft < minAllowedLeft) {
      dx = minAllowedLeft - gLeft;
    } else if (gRight > maxAllowedRight) {
      dx = maxAllowedRight - gRight;
    }

    let dy = 0;
    if (gTop < minAllowedTop) {
      dy = minAllowedTop - gTop;
    } else if (gBottom > maxAllowedBottom) {
      dy = maxAllowedBottom - gBottom;
    }

    nextTx = tx + dx;
    nextTy = ty + dy;
  } else {
    const safeScreenCenterX = (screenBox.left + screenBox.right) / 2;
    const safeScreenCenterY = (screenBox.top + screenBox.bottom) / 2;
    const ghostCenterX = (ghostBounds.minX + ghostBounds.maxX) / 2;
    const ghostCenterY = (ghostBounds.minY + ghostBounds.maxY) / 2;

    nextTx = safeScreenCenterX - ghostCenterX * targetZoom;
    nextTy = safeScreenCenterY - ghostCenterY * targetZoom;
  }

  const targetCenter = {
    x: (containerWidth / 2 - nextTx) / targetZoom,
    y: (containerHeight / 2 - nextTy) / targetZoom,
  };

  return {
    shouldMove: true,
    safeWorldRect,
    targetCenter,
    targetViewport: { x: nextTx, y: nextTy, zoom: targetZoom },
    targetZoom,
    minZoom,
    maxZoom,
    duration,
  };
}

// ============================================================================
// 视口读取与镜头执行辅助函数
// ============================================================================

function parseCssViewportTransform(
  hostEl: HTMLElement | null,
): [number, number, number] | null {
  if (!hostEl) return null;
  const vpEl = hostEl.querySelector<HTMLElement>('.react-flow__viewport');
  const styleStr = vpEl?.style?.transform || vpEl?.getAttribute('style') || '';
  if (!styleStr) return null;

  const translateMatch = styleStr.match(
    /translate(?:3d)?\(\s*([+-]?\d+(?:\.\d+)?)px\s*,\s*([+-]?\d+(?:\.\d+)?)px/,
  );
  const scaleMatch = styleStr.match(/scale\(\s*([+-]?\d+(?:\.\d+)?)\s*\)/);
  if (!translateMatch && !scaleMatch) return null;

  const tx = translateMatch ? Number(translateMatch[1]) : 0;
  const ty = translateMatch ? Number(translateMatch[2]) : 0;
  const zoom = scaleMatch ? Number(scaleMatch[1]) : 1;
  if (!Number.isFinite(tx) || !Number.isFinite(ty) || !Number.isFinite(zoom) || zoom <= 0.01) {
    return null;
  }
  return [tx, ty, zoom];
}

function resolveCurrentViewport(
  rfBridge: GhostReactFlowBridge | null | undefined,
  hostEl: HTMLElement | null,
  fallbackViewport?: { x?: number; y?: number; zoom?: number } | null,
): [number, number, number] {
  try {
    const vp = rfBridge?.getViewport?.();
    if (
      vp &&
      Number.isFinite(vp.x) &&
      Number.isFinite(vp.y) &&
      Number.isFinite(vp.zoom) &&
      vp.zoom > 0.01
    ) {
      return [vp.x, vp.y, vp.zoom];
    }
  } catch {
    // 忽略卸载期实例读取异常
  }

  const fromDom = parseCssViewportTransform(hostEl);
  if (fromDom) return fromDom;

  if (
    fallbackViewport &&
    typeof fallbackViewport.x === 'number' &&
    Number.isFinite(fallbackViewport.x) &&
    typeof fallbackViewport.y === 'number' &&
    Number.isFinite(fallbackViewport.y) &&
    typeof fallbackViewport.zoom === 'number' &&
    Number.isFinite(fallbackViewport.zoom) &&
    fallbackViewport.zoom > 0.01
  ) {
    return [fallbackViewport.x, fallbackViewport.y, fallbackViewport.zoom];
  }

  const rfZoom = rfBridge?.getZoom?.();
  if (typeof rfZoom === 'number' && Number.isFinite(rfZoom) && rfZoom > 0.01) {
    return [0, 0, rfZoom];
  }

  return [0, 0, 1];
}

function resolveContainerDimensions(
  hostEl: HTMLElement | null,
): { width: number; height: number } | null {
  if (!hostEl) return null;
  const rect = hostEl.getBoundingClientRect();
  const width = rect.width > 1 ? rect.width : hostEl.clientWidth;
  const height = rect.height > 1 ? rect.height : hostEl.clientHeight;
  if (width > 1 && height > 1) {
    return { width, height };
  }
  const rfEl = hostEl.querySelector<HTMLElement>('.react-flow');
  if (rfEl) {
    const rfRect = rfEl.getBoundingClientRect();
    const rfW = rfRect.width > 1 ? rfRect.width : rfEl.clientWidth;
    const rfH = rfRect.height > 1 ? rfRect.height : rfEl.clientHeight;
    if (rfW > 1 && rfH > 1) {
      return { width: rfW, height: rfH };
    }
  }
  return null;
}

function hasCameraActuator(rfBridge: GhostReactFlowBridge | null | undefined): boolean {
  if (!rfBridge) return false;
  return (
    typeof rfBridge.setCenter === 'function' ||
    typeof rfBridge.fitBounds === 'function' ||
    typeof rfBridge.setViewport === 'function'
  );
}

function actuateCameraComfort(
  rfBridge: GhostReactFlowBridge,
  ghostBounds: GhostWorldBounds,
  decision: CameraComfortDecision,
): boolean {
  if (!decision.shouldMove) return false;

  if (typeof rfBridge.setCenter === 'function') {
    void rfBridge.setCenter(decision.targetCenter.x, decision.targetCenter.y, {
      zoom: decision.targetZoom,
      duration: decision.duration,
    });
    return true;
  }

  if (typeof rfBridge.fitBounds === 'function') {
    void rfBridge.fitBounds(
      {
        x: ghostBounds.minX,
        y: ghostBounds.minY,
        width: ghostBounds.width,
        height: ghostBounds.height,
      },
      {
        padding: '6.9%',
        duration: decision.duration,
      },
    );
    return true;
  }

  if (typeof rfBridge.setViewport === 'function') {
    void rfBridge.setViewport(decision.targetViewport, {
      duration: decision.duration,
    });
    return true;
  }

  return false;
}

// ============================================================================
// Props 与分支操作胶囊组件
// ============================================================================

export interface MindMapGhostProposalLayerProps {
  hostRef: React.RefObject<HTMLElement | null>;
}

interface BranchActionCapsuleProps {
  branchId: string;
  branchSummary?: string;
  acceptLabel: string;
  rejectLabel: string;
  disabled: boolean;
  onAccept: (branchId: string) => void;
  onReject: (branchId: string) => void;
}

function stopCanvasPropagation(e: React.SyntheticEvent): void {
  e.stopPropagation();
}

function stopCanvasKeyPropagation(e: React.KeyboardEvent): void {
  if (e.key === 'Enter' || e.key === ' ' || e.key === 'Backspace' || e.key === 'Delete') {
    e.stopPropagation();
  }
}

const BranchActionCapsule: React.FC<BranchActionCapsuleProps> = ({
  branchId,
  branchSummary,
  acceptLabel,
  rejectLabel,
  disabled,
  onAccept,
  onReject,
}) => (
  <span
    role="group"
    aria-label={branchSummary || undefined}
    className="mm-ghost-action-capsule nodrag nopan pointer-events-auto motion-reduce:transition-none"
    onPointerDown={stopCanvasPropagation}
    onMouseDown={stopCanvasPropagation}
    onDoubleClick={stopCanvasPropagation}
    onClick={stopCanvasPropagation}
    onKeyDown={stopCanvasKeyPropagation}
  >
    <DsButton
      variant="ghost"
      size="sm"
      className="mm-ghost-action-btn nodrag nopan pointer-events-auto motion-reduce:transition-none motion-reduce:transform-none"
      disabled={disabled}
      title={branchSummary ? `${acceptLabel} (${branchSummary})` : acceptLabel}
      onPointerDown={stopCanvasPropagation}
      onMouseDown={stopCanvasPropagation}
      onDoubleClick={stopCanvasPropagation}
      onKeyDown={stopCanvasKeyPropagation}
      onClick={(e) => {
        e.stopPropagation();
        onAccept(branchId);
      }}
      aria-label={acceptLabel}
    >
      <Check size={12} weight="bold" className="shrink-0" aria-hidden="true" />
      <span>{acceptLabel}</span>
    </DsButton>
    <DsButton
      variant="ghost"
      size="sm"
      className="mm-ghost-action-btn mm-ghost-action-btn--reject nodrag nopan pointer-events-auto motion-reduce:transition-none motion-reduce:transform-none"
      disabled={disabled}
      title={branchSummary ? `${rejectLabel} (${branchSummary})` : rejectLabel}
      onPointerDown={stopCanvasPropagation}
      onMouseDown={stopCanvasPropagation}
      onDoubleClick={stopCanvasPropagation}
      onKeyDown={stopCanvasKeyPropagation}
      onClick={(e) => {
        e.stopPropagation();
        onReject(branchId);
      }}
      aria-label={rejectLabel}
    >
      <X size={12} weight="bold" className="shrink-0" aria-hidden="true" />
      <span>{rejectLabel}</span>
    </DsButton>
  </span>
);

function extractRenderedPositionsAndRawNodes(
  reactFlowGetter: (() => { getNodes?: () => unknown[] }) | null,
): { positions: Map<string, RenderedNodeBox>; rawNodes: unknown[] } {
  const positions = new Map<string, RenderedNodeBox>();
  if (!reactFlowGetter) return { positions, rawNodes: [] };
  try {
    const rawNodes = reactFlowGetter()?.getNodes?.();
    if (!Array.isArray(rawNodes)) return { positions, rawNodes: [] };
    for (const raw of rawNodes) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as {
        id?: unknown;
        position?: { x?: unknown; y?: unknown };
        measured?: { width?: unknown; height?: unknown };
        width?: unknown;
        height?: unknown;
      };
      if (typeof item.id !== 'string') continue;
      const x = item.position?.x;
      const y = item.position?.y;
      const width =
        typeof item.measured?.width === 'number' && item.measured.width > 0
          ? item.measured.width
          : typeof item.width === 'number' && item.width > 0
            ? item.width
            : undefined;
      const height =
        typeof item.measured?.height === 'number' && item.measured.height > 0
          ? item.measured.height
          : typeof item.height === 'number' && item.height > 0
            ? item.height
            : undefined;
      if (
        typeof x === 'number' &&
        Number.isFinite(x) &&
        typeof y === 'number' &&
        Number.isFinite(y) &&
        width !== undefined &&
        height !== undefined
      ) {
        positions.set(item.id, { x, y, width, height });
      }
    }
    return { positions, rawNodes };
  } catch {
    return { positions, rawNodes: [] };
  }
}

// ============================================================================
// 仅在存在活跃 AI 建议且非背诵模式时挂载的投影层（无建议时零 document.root / measuredNodeHeights 订阅）
// ============================================================================

const MindMapGhostProposalLayerActive: React.FC<{
  hostRef: React.RefObject<HTMLElement | null>;
  mindmapId: string;
  suggestion: MindmapAgentSuggestion;
}> = ({ hostRef, mindmapId, suggestion }) => {
  const { t } = useTranslation(['graph_conflict', 'mindmap']);
  const storeApi = useMindMapStoreApi();
  const markerUid = useId().replace(/:/g, '');
  const arrowMarkerId = `mm-ghost-arrow-${markerUid}`;

  const root = useMindMapStore((s) => s.document.root);
  const viewRootId = useMindMapStore((s) => s.viewRootId);
  const layoutId = useMindMapStore((s) => s.layoutId);
  const layoutDirection = useMindMapStore((s) => s.layoutDirection);
  const measuredNodeHeights = useMindMapStore((s) => s.measuredNodeHeights);
  const reactFlowGetter = useMindMapStore((s) => s._reactFlowGetter);

  const [busyBranchId, setBusyBranchId] = useState<string | null>(null);
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);
  const [highlightedBranchId, setHighlightedBranchId] = useState<string | null>(null);
  const [hostReadyTick, setHostReadyTick] = useState(0);

  const lastFramedSignatureRef = useRef<string | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const syncPortalTarget = useCallback(() => {
    const hostEl = hostRef.current;
    if (!hostEl) {
      setPortalTarget((prev) => (prev === null ? prev : null));
      return;
    }
    const vp = hostEl.querySelector('.react-flow__viewport') as HTMLElement | null;
    const next = vp ?? hostEl;
    setPortalTarget((prev) => (prev === next ? prev : next));
  }, [hostRef]);

  useEffect(() => {
    syncPortalTarget();
  }, [syncPortalTarget, reactFlowGetter, suggestion]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  const handleAcceptBranch = useCallback(
    (branchId: string) => {
      if (busyBranchId) return;
      setBusyBranchId(branchId);
      void acceptMindmapSuggestionBranch(suggestion.id, mindmapId, branchId)
        .then((result) => {
          if (!result) return;
          if (result.failed.length > 0) {
            showGlobalNotification(
              'warning',
              result.applied === 0
                ? result.failed[0]
                : t('mindmap:agent.suggestion_bar.accept_partial', {
                    applied: result.applied,
                    failed: result.failed.length,
                  }),
              result.applied === 0 && result.failed.length <= 1
                ? undefined
                : result.failed.slice(0, 3).join('\n'),
            );
          }
          if (result.applied > 0 && !result.saved) {
            showGlobalNotification('warning', t('mindmap:agent.suggestion_bar.save_failed'));
          }
        })
        .finally(() => {
          setBusyBranchId(null);
        });
    },
    [mindmapId, suggestion.id, busyBranchId, t],
  );

  const handleRejectBranch = useCallback(
    (branchId: string) => {
      if (busyBranchId) return;
      rejectMindmapSuggestionBranch(suggestion.id, mindmapId, branchId);
    },
    [mindmapId, suggestion.id, busyBranchId],
  );

  const projectionBundle = useMemo(() => {
    const { positions, rawNodes } = extractRenderedPositionsAndRawNodes(reactFlowGetter);
    const computed = computeGhostCanvasProjection({
      root,
      viewRootId,
      suggestion,
      layoutId,
      layoutDirection,
      measuredNodeHeights,
      realRenderedNodePositions: positions,
    });
    return {
      projection: computed,
      realPositions: positions,
      rawNodes,
    };
  }, [
    suggestion,
    root,
    viewRootId,
    layoutId,
    layoutDirection,
    measuredNodeHeights,
    reactFlowGetter,
  ]);

  const { projection, realPositions, rawNodes } = projectionBundle;

  const branchSummaryById = useMemo(() => {
    const map = new Map<string, string>();
    for (const branch of suggestion.branches) {
      map.set(branch.branchId, branch.summaryLabel);
    }
    return map;
  }, [suggestion.branches]);

  const proposalSignature = `${suggestion.id}:${suggestion.runId ?? ''}:${suggestion.createdAt}`;

  // Camera-Comfort 自动跟拍：同一提案签名仅评估一次，若已完整落在安全舒适区内则保持镜头 0 干扰
  useEffect(() => {
    if (!projection) return;
    if (
      projection.ghostNodes.length === 0 &&
      projection.annotations.length === 0
    ) {
      return;
    }
    if (lastFramedSignatureRef.current === proposalSignature) {
      return;
    }

    const hostEl = hostRef.current;
    const dims = resolveContainerDimensions(hostEl);
    const rfBridge = reactFlowGetter?.() as GhostReactFlowBridge | null | undefined;
    if (!dims || !rfBridge || !hasCameraActuator(rfBridge)) {
      if (hostReadyTick < 2) {
        const timer = setTimeout(() => {
          setHostReadyTick((n) => n + 1);
        }, 0);
        return () => clearTimeout(timer);
      }
      return undefined;
    }

    const ghostBounds = computeGhostProposalBounds({
      projection,
      suggestion,
      realPositions,
      rawNodes,
    });
    if (!ghostBounds) return undefined;

    lastFramedSignatureRef.current = proposalSignature;

    const currentViewport = resolveCurrentViewport(
      rfBridge,
      hostEl,
      storeApi.getState().viewports?.mindmap,
    );
    const decision = evaluateCameraComfortFraming({
      ghostBounds,
      viewport: currentViewport,
      containerWidth: dims.width,
      containerHeight: dims.height,
      mode: 'auto',
      reducedMotion: prefersReducedMotion(),
    });

    if (decision.shouldMove) {
      actuateCameraComfort(rfBridge, ghostBounds, decision);
    }
    return undefined;
  }, [
    proposalSignature,
    projection,
    suggestion,
    realPositions,
    rawNodes,
    reactFlowGetter,
    hostRef,
    storeApi,
    hostReadyTick,
  ]);

  const executeManualCameraFocus = useCallback(
    (targetBranchId?: string | null): boolean => {
      if (!projection) return false;
      const normalizedBranchId = targetBranchId ?? null;

      if (normalizedBranchId) {
        setHighlightedBranchId(normalizedBranchId);
        if (highlightTimerRef.current !== null) {
          clearTimeout(highlightTimerRef.current);
        }
        highlightTimerRef.current = setTimeout(() => {
          setHighlightedBranchId((prev) => (prev === normalizedBranchId ? null : prev));
        }, 1600);

        const matchedBranch = suggestion.branches.find((b) => b.branchId === normalizedBranchId);
        if (matchedBranch?.anchorNodeId) {
          storeApi.getState().setFocusedNodeId(matchedBranch.anchorNodeId);
        }
      } else {
        setHighlightedBranchId(null);
      }

      const hostEl = hostRef.current;
      const dims = resolveContainerDimensions(hostEl);
      const latestGetter = storeApi.getState()._reactFlowGetter ?? reactFlowGetter;
      const rfBridge = latestGetter?.() as GhostReactFlowBridge | null | undefined;
      if (!dims || !rfBridge || !hasCameraActuator(rfBridge)) {
        return false;
      }

      const fresh = extractRenderedPositionsAndRawNodes(latestGetter);
      const ghostBounds = computeGhostProposalBounds({
        projection,
        suggestion,
        realPositions: fresh.positions.size > 0 ? fresh.positions : realPositions,
        rawNodes: fresh.rawNodes.length > 0 ? fresh.rawNodes : rawNodes,
        branchId: normalizedBranchId,
      });
      if (!ghostBounds) return false;

      const currentViewport = resolveCurrentViewport(
        rfBridge,
        hostEl,
        storeApi.getState().viewports?.mindmap,
      );
      const decision = evaluateCameraComfortFraming({
        ghostBounds,
        viewport: currentViewport,
        containerWidth: dims.width,
        containerHeight: dims.height,
        mode: 'manual',
        reducedMotion: prefersReducedMotion(),
      });

      actuateCameraComfort(rfBridge, ghostBounds, decision);
      return true;
    },
    [projection, suggestion, realPositions, rawNodes, reactFlowGetter, hostRef, storeApi],
  );

  // 响应来自 MindmapAgentSuggestionBar 的按需定位请求（含大纲切回画布后的挂起请求消费）
  useEffect(() => {
    const pending = pendingCameraFocusByMindmap.get(mindmapId);
    if (pending) {
      if (executeManualCameraFocus(pending.branchId)) {
        pendingCameraFocusByMindmap.delete(mindmapId);
      }
    }

    return subscribeGhostProposalCameraFocus((req) => {
      if (req.mindmapId !== mindmapId) return false;
      return executeManualCameraFocus(req.branchId);
    });
  }, [mindmapId, executeManualCameraFocus, hostReadyTick]);

  if (!projection) {
    return null;
  }

  if (
    projection.ghostNodes.length === 0 &&
    projection.ghostEdges.length === 0 &&
    projection.annotations.length === 0
  ) {
    return null;
  }

  const acceptLabel = t('mindmapGhost.acceptBranch');
  const rejectLabel = t('mindmapGhost.rejectBranch');
  const aiBadgeLabel = t('mindmapGhost.aiBadge');

  const overlay = (
    <div
      className="mm-ghost-proposal-layer pointer-events-none"
      data-testid="mindmap-ghost-proposal-layer"
    >
      <svg className="mm-ghost-edges-svg pointer-events-none" aria-hidden="true">
        <defs>
          <marker
            id={arrowMarkerId}
            viewBox="0 0 8 8"
            refX="6"
            refY="4"
            markerWidth="5"
            markerHeight="5"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--mm-ghost-stroke)" />
          </marker>
        </defs>
        {projection.ghostEdges.map((edge) => {
          const isHighlighted = highlightedBranchId === edge.branchId;
          return (
            <path
              key={edge.edgeId}
              d={edge.pathD}
              fill="none"
              stroke={isHighlighted ? 'var(--mm-primary)' : 'var(--mm-ghost-stroke)'}
              strokeWidth={isHighlighted ? 2 : 1.5}
              strokeDasharray="5 4"
              markerEnd={edge.kind === 'move_branch' ? `url(#${arrowMarkerId})` : undefined}
              className="pointer-events-none"
            />
          );
        })}
      </svg>

      {projection.ghostNodes.map((gNode) => {
        const isHighlighted = highlightedBranchId === gNode.branchId;
        const branchSummary = branchSummaryById.get(gNode.branchId);
        return (
          <div
            key={gNode.ghostId}
            data-ghost-id={gNode.ghostId}
            data-branch-id={gNode.branchId}
            data-highlighted={isHighlighted ? 'true' : undefined}
            className={cn(
              'mm-ghost-node border border-dashed pointer-events-none rounded-[10px] px-3 py-1.5 motion-reduce:transition-none',
              isHighlighted && 'ring-1 ring-[var(--mm-primary)] border-[var(--mm-primary)]',
            )}
            style={{
              left: gNode.x,
              top: gNode.y,
              minWidth: gNode.width,
            }}
          >
            {gNode.isBranchEntry && (
              <div className="mb-1 flex items-center justify-between gap-2 pointer-events-none">
                <span className="inline-flex items-center gap-1 text-2xs font-medium text-[var(--mm-ghost-accent)]">
                  <GitBranch size={11} weight="bold" className="shrink-0" aria-hidden="true" />
                  <span>{aiBadgeLabel}</span>
                </span>
                <BranchActionCapsule
                  branchId={gNode.branchId}
                  branchSummary={branchSummary}
                  acceptLabel={acceptLabel}
                  rejectLabel={rejectLabel}
                  disabled={busyBranchId !== null}
                  onAccept={handleAcceptBranch}
                  onReject={handleRejectBranch}
                />
              </div>
            )}
            <div className="text-sm leading-snug text-[var(--mm-text)] break-words pointer-events-none">
              {gNode.text}
            </div>
            {gNode.note && (
              <div className="mt-0.5 text-2xs text-[var(--mm-text-secondary)] line-clamp-2 pointer-events-none">
                {gNode.note}
              </div>
            )}
          </div>
        );
      })}

      {projection.annotations.map((ann) => {
        const isHighlighted = highlightedBranchId === ann.branchId;
        const branchSummary = branchSummaryById.get(ann.branchId);

        if (ann.kind === 'modify_node') {
          const textDiffers =
            ann.afterText !== undefined && ann.afterText !== ann.beforeText;
          return (
            <React.Fragment key={`ann_${ann.branchId}`}>
              <div
                className={cn(
                  'mm-ghost-diff-halo border border-dashed pointer-events-none',
                  isHighlighted && 'ring-1 ring-[var(--mm-primary)] border-[var(--mm-primary)]',
                )}
                style={{
                  left: ann.x - 2,
                  top: ann.y - 2,
                  width: ann.width + 4,
                  height: ann.height + 4,
                }}
              />
              <div
                data-annotation-kind="modify_node"
                data-branch-id={ann.branchId}
                data-highlighted={isHighlighted ? 'true' : undefined}
                className={cn(
                  'mm-ghost-diff-pill pointer-events-none text-2xs',
                  isHighlighted && 'ring-1 ring-[var(--mm-primary)] border-[var(--mm-primary)]',
                )}
                style={{
                  left: ann.x,
                  top: ann.y - 28,
                }}
              >
                {textDiffers ? (
                  <>
                    <span className="line-through opacity-60 max-w-[120px] truncate text-[var(--mm-text)]">
                      {ann.beforeText}
                    </span>
                    <ArrowRight
                      size={11}
                      className="shrink-0 text-[var(--mm-ghost-accent)]"
                      aria-hidden="true"
                    />
                    <span className="font-medium text-[var(--mm-ghost-accent)] max-w-[160px] truncate">
                      {ann.afterText}
                    </span>
                  </>
                ) : (
                  <span className="font-medium text-[var(--mm-ghost-accent)]">
                    {ann.noteChanged
                      ? t('mindmapGhost.noteModified')
                      : t('mindmapGhost.styleModified')}
                  </span>
                )}
                <BranchActionCapsule
                  branchId={ann.branchId}
                  branchSummary={branchSummary}
                  acceptLabel={acceptLabel}
                  rejectLabel={rejectLabel}
                  disabled={busyBranchId !== null}
                  onAccept={handleAcceptBranch}
                  onReject={handleRejectBranch}
                />
              </div>
            </React.Fragment>
          );
        }

        if (ann.kind === 'remove_subtree') {
          const subtreeCount = ann.removedSubtreeCount ?? 1;
          return (
            <React.Fragment key={`ann_${ann.branchId}`}>
              <div
                data-annotation-kind="remove_subtree"
                data-branch-id={ann.branchId}
                data-highlighted={isHighlighted ? 'true' : undefined}
                className={cn(
                  'mm-ghost-remove-overlay border border-dashed pointer-events-none flex items-center px-2',
                  isHighlighted && 'ring-1 ring-[var(--mm-ghost-remove-fg)]',
                )}
                style={{
                  left: ann.x - 2,
                  top: ann.y - 2,
                  width: ann.width + 4,
                  height: ann.height + 4,
                }}
              >
                {ann.beforeText && (
                  <span className="line-through opacity-75 text-xs truncate text-[var(--mm-ghost-remove-fg)] pointer-events-none">
                    {ann.beforeText}
                  </span>
                )}
              </div>
              <div
                className={cn(
                  'mm-ghost-remove-badge pointer-events-none text-2xs',
                  isHighlighted && 'ring-1 ring-[var(--mm-ghost-remove-fg)]',
                )}
                style={{
                  left: ann.x,
                  top: ann.y - 28,
                }}
                title={
                  subtreeCount > 1
                    ? t('mindmapGhost.removeSubtreeCount', { count: subtreeCount })
                    : undefined
                }
              >
                <span className="font-medium">{t('mindmapGhost.removeBadge')}</span>
                {subtreeCount > 1 && (
                  <span className="font-mono tabular-nums text-2xs opacity-85">
                    {`· -${subtreeCount}`}
                  </span>
                )}
                <BranchActionCapsule
                  branchId={ann.branchId}
                  branchSummary={branchSummary}
                  acceptLabel={acceptLabel}
                  rejectLabel={rejectLabel}
                  disabled={busyBranchId !== null}
                  onAccept={handleAcceptBranch}
                  onReject={handleRejectBranch}
                />
              </div>
            </React.Fragment>
          );
        }

        return (
          <React.Fragment key={`ann_${ann.branchId}`}>
            <div
              className={cn(
                'mm-ghost-diff-halo border border-dashed pointer-events-none',
                isHighlighted && 'ring-1 ring-[var(--mm-primary)] border-[var(--mm-primary)]',
              )}
              style={{
                left: ann.x - 2,
                top: ann.y - 2,
                width: ann.width + 4,
                height: ann.height + 4,
              }}
            />
            <div
              data-annotation-kind="move_branch"
              data-branch-id={ann.branchId}
              data-highlighted={isHighlighted ? 'true' : undefined}
              className={cn(
                'mm-ghost-diff-pill pointer-events-none text-2xs',
                isHighlighted && 'ring-1 ring-[var(--mm-primary)] border-[var(--mm-primary)]',
              )}
              style={{
                left: ann.x,
                top: ann.y - 28,
              }}
            >
              <span className="font-medium text-[var(--mm-ghost-accent)] max-w-[180px] truncate">
                {t('mindmapGhost.moveBadge', { target: ann.moveTargetParentText ?? '' })}
              </span>
              <BranchActionCapsule
                branchId={ann.branchId}
                branchSummary={branchSummary}
                acceptLabel={acceptLabel}
                rejectLabel={rejectLabel}
                disabled={busyBranchId !== null}
                onAccept={handleAcceptBranch}
                onReject={handleRejectBranch}
              />
            </div>
          </React.Fragment>
        );
      })}
    </div>
  );

  const resolvedPortalTarget =
    (hostRef.current?.querySelector('.react-flow__viewport') as HTMLElement | null) ??
    portalTarget ??
    hostRef.current;

  return resolvedPortalTarget ? createPortal(overlay, resolvedPortalTarget) : overlay;
};

export const MindMapGhostProposalLayer: React.FC<MindMapGhostProposalLayerProps> = ({
  hostRef,
}) => {
  const mindmapId = useMindMapStore((s) => s.mindmapId);
  const reciteMode = useMindMapStore((s) => s.reciteMode);
  const [suggestionVersion, setSuggestionVersion] = useState(0);

  useEffect(() => {
    if (!mindmapId) return undefined;
    return subscribeMindmapSuggestions((changedId) => {
      if (changedId === mindmapId) {
        setSuggestionVersion((v) => v + 1);
      }
    });
  }, [mindmapId]);

  const suggestion = useMemo(() => {
    void suggestionVersion;
    return mindmapId ? getMindmapSuggestion(mindmapId) : null;
  }, [mindmapId, suggestionVersion]);

  if (!mindmapId || reciteMode || !suggestion) {
    return null;
  }

  return (
    <MindMapGhostProposalLayerActive
      hostRef={hostRef}
      mindmapId={mindmapId}
      suggestion={suggestion}
    />
  );
};

export default MindMapGhostProposalLayer;
