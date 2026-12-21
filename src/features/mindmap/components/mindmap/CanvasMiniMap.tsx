import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import { CaretDown, MapTrifold } from '@phosphor-icons/react';
import {
  useReactFlow,
  useEqualSelector,
  useViewportStore,
  type Node,
  type ViewportStore,
} from '@xyflow/react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/shad/Tooltip';
import { cn } from '@/utils/cn';

// ============================================================================
// Constants & Types
// ============================================================================

export const DEFAULT_MINIMAP_WIDTH = 196;
export const DEFAULT_MINIMAP_HEIGHT = 132;
export const DEFAULT_MINIMAP_PADDING = 10;
export const MINIMAP_DENSE_NODE_THRESHOLD = 3000;
export const DEFAULT_MINIMAP_STORAGE_KEY = 'mindmap:canvas-minimap-mode';

const DEFAULT_NODE_WIDTH = 120;
const DEFAULT_NODE_HEIGHT = 36;
const WORLD_BOUNDS_MIN_MARGIN = 64;
const WORLD_BOUNDS_MARGIN_RATIO = 0.06;
const MIN_RETICLE_WIDTH = 10;
const MIN_RETICLE_HEIGHT = 8;
const MIN_RETICLE_VISIBLE_EDGE = 8;
const FALLBACK_CONTAINER_WIDTH = 1280;
const FALLBACK_CONTAINER_HEIGHT = 800;

const ELEVATED_SURFACE_BG = 'color-mix(in srgb, var(--mm-bg-elevated) 90%, transparent)';

export type CanvasMiniMapMode = 'expanded' | 'collapsed';

export interface MiniMapProjection {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  worldWidth: number;
  worldHeight: number;
  scale: number;
  offsetX: number;
  offsetY: number;
}

export interface MiniMapReticleRect {
  /** Quantized to 0.5px for CSS translate3d */
  x: number;
  /** Quantized to 0.5px for CSS translate3d */
  y: number;
  /** Quantized to 0.5px */
  width: number;
  /** Quantized to 0.5px */
  height: number;
  /** Unclamped true viewport center X in minimap CSS coordinates */
  rawCenterX: number;
  /** Unclamped true viewport center Y in minimap CSS coordinates */
  rawCenterY: number;
}

export interface PaintMiniMapResult {
  drawnCount: number;
  skippedByOccupancy: number;
  bucketCount: number;
}

export interface CanvasMiniMapProps {
  /** Positioned layout nodes from computeCanvasLayout (stable across pan/zoom) */
  layoutNodes: readonly Node[];
  /** Precomputed branch palette map (nodeId -> CSS color string) */
  branchColorById?: ReadonlyMap<string, string>;
  /** Optional custom color resolver compatible with React Flow MiniMap */
  nodeColor?: (node: Node) => string;
  /** Optional root node ID for prominent focal rendering */
  rootNodeId?: string | null;
  /** Optional focused node ID for accent rendering */
  focusedNodeId?: string | null;
  /** Whether dark mode or dark mindmap theme is active */
  isDark?: boolean;
  /** Optional theme identifier to trigger static redraw when switching non-palette themes */
  themeKey?: string;
  /** MiniMap canvas CSS width in pixels (default 196) */
  width?: number;
  /** MiniMap canvas CSS height in pixels (default 132) */
  height?: number;
  /** Initial collapsed state when no persisted preference exists */
  defaultCollapsed?: boolean;
  /** Custom localStorage key for persisting expand/collapse state */
  storageKey?: string;
  /** Additional container className */
  className?: string;
}

interface ViewportSnapshot {
  zoom: number;
  reticle: MiniMapReticleRect;
}

// ============================================================================
// Persistent Collapse Mode Store (Cross-Instance Synchronized)
// ============================================================================

interface ModeStore {
  get: () => CanvasMiniMapMode;
  set: (next: CanvasMiniMapMode) => void;
  subscribe: (listener: () => void) => () => void;
  syncFromStorage: () => void;
}

const modeStores = new Map<string, ModeStore>();

function getOrCreateModeStore(
  storageKey: string,
  defaultMode: CanvasMiniMapMode,
): ModeStore {
  const cacheKey = `${storageKey}::${defaultMode}`;
  const existing = modeStores.get(cacheKey);
  if (existing) {
    existing.syncFromStorage();
    return existing;
  }

  const listeners = new Set<() => void>();

  const readStored = (): CanvasMiniMapMode | null => {
    if (typeof window === 'undefined') return null;
    try {
      const raw = window.localStorage.getItem(storageKey);
      return raw === 'expanded' || raw === 'collapsed' ? raw : null;
    } catch {
      return null;
    }
  };

  let current: CanvasMiniMapMode = readStored() ?? defaultMode;

  const syncFromStorage = (): void => {
    const stored = readStored();
    if (stored !== null) {
      current = stored;
    }
  };

  const get = (): CanvasMiniMapMode => current;

  const set = (next: CanvasMiniMapMode): void => {
    if (next === current) {
      try {
        window.localStorage.setItem(storageKey, next);
      } catch {}
      return;
    }
    current = next;
    try {
      window.localStorage.setItem(storageKey, next);
    } catch {}
    listeners.forEach((listener) => listener());
  };

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const store: ModeStore = { get, set, subscribe, syncFromStorage };
  modeStores.set(cacheKey, store);
  return store;
}

export function useCanvasMiniMapMode(
  storageKey = DEFAULT_MINIMAP_STORAGE_KEY,
  defaultCollapsed = false,
): [CanvasMiniMapMode, (mode: CanvasMiniMapMode) => void] {
  const defaultMode: CanvasMiniMapMode = defaultCollapsed ? 'collapsed' : 'expanded';
  const store = useMemo(
    () => getOrCreateModeStore(storageKey, defaultMode),
    [storageKey, defaultMode],
  );
  const mode = useSyncExternalStore(store.subscribe, store.get, () => defaultMode);
  const setMode = useCallback((next: CanvasMiniMapMode) => store.set(next), [store]);
  return [mode, setMode];
}

// ============================================================================
// Pure Geometry & Projection Helpers
// ============================================================================

export function quantizeHalfPx(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 2) / 2;
}

function getNodeSize(node: Node): { w: number; h: number } {
  const rawW =
    node.measured?.width ??
    (typeof node.width === 'number' ? node.width : undefined) ??
    node.initialWidth;
  const rawH =
    node.measured?.height ??
    (typeof node.height === 'number' ? node.height : undefined) ??
    node.initialHeight;
  return {
    w: typeof rawW === 'number' && Number.isFinite(rawW) && rawW > 0 ? rawW : DEFAULT_NODE_WIDTH,
    h: typeof rawH === 'number' && Number.isFinite(rawH) && rawH > 0 ? rawH : DEFAULT_NODE_HEIGHT,
  };
}

/**
 * Computes a stable world-to-minimap projection that depends exclusively on
 * `layoutNodes` and `(width, height)`. Because viewport `transform` is excluded,
 * panning or zooming the canvas never invalidates the static node bitmap.
 */
export function computeMiniMapProjection(
  nodes: readonly Node[],
  width: number,
  height: number,
  padding = DEFAULT_MINIMAP_PADDING,
): MiniMapProjection {
  const safeW = Math.max(1, width);
  const safeH = Math.max(1, height);
  const availW = Math.max(1, safeW - padding * 2);
  const availH = Math.max(1, safeH - padding * 2);

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    if (node.hidden) continue;
    const x = node.position?.x;
    const y = node.position?.y;
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      continue;
    }
    const { w, h } = getNodeSize(node);
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x + w > maxX) maxX = x + w;
    if (y + h > maxY) maxY = y + h;
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    return {
      minX: 0,
      minY: 0,
      maxX: safeW,
      maxY: safeH,
      worldWidth: safeW,
      worldHeight: safeH,
      scale: 1,
      offsetX: 0,
      offsetY: 0,
    };
  }

  const rawSpanW = Math.max(1, maxX - minX);
  const rawSpanH = Math.max(1, maxY - minY);
  const marginX = Math.max(WORLD_BOUNDS_MIN_MARGIN, rawSpanW * WORLD_BOUNDS_MARGIN_RATIO);
  const marginY = Math.max(WORLD_BOUNDS_MIN_MARGIN, rawSpanH * WORLD_BOUNDS_MARGIN_RATIO);

  const paddedMinX = minX - marginX;
  const paddedMinY = minY - marginY;
  const paddedMaxX = maxX + marginX;
  const paddedMaxY = maxY + marginY;
  const worldWidth = Math.max(1, paddedMaxX - paddedMinX);
  const worldHeight = Math.max(1, paddedMaxY - paddedMinY);

  const scale = Math.min(availW / worldWidth, availH / worldHeight);
  const offsetX = (safeW - worldWidth * scale) / 2 - paddedMinX * scale;
  const offsetY = (safeH - worldHeight * scale) / 2 - paddedMinY * scale;

  return {
    minX: paddedMinX,
    minY: paddedMinY,
    maxX: paddedMaxX,
    maxY: paddedMaxY,
    worldWidth,
    worldHeight,
    scale,
    offsetX,
    offsetY,
  };
}

/** Converts minimap CSS coordinates `(mx, my)` into React Flow world coordinates. */
export function miniMapPointToWorld(
  mx: number,
  my: number,
  projection: MiniMapProjection,
): { x: number; y: number } {
  const safeScale = projection.scale > 0 ? projection.scale : 1;
  return {
    x: (mx - projection.offsetX) / safeScale,
    y: (my - projection.offsetY) / safeScale,
  };
}

/**
 * Projects the live React Flow `[tx, ty, zoom]` and container `(cw, ch)` into a
 * 0.5px-quantized Viewport Reticle rectangle in minimap CSS space.
 */
export function computeViewportReticleRect(
  transform: readonly [number, number, number],
  containerWidth: number,
  containerHeight: number,
  projection: MiniMapProjection,
  miniWidth: number,
  miniHeight: number,
): MiniMapReticleRect {
  const tx = Number.isFinite(transform[0]) ? transform[0] : 0;
  const ty = Number.isFinite(transform[1]) ? transform[1] : 0;
  const zoom = Number.isFinite(transform[2]) && transform[2] > 0 ? transform[2] : 1;
  const cw = containerWidth > 1 ? containerWidth : FALLBACK_CONTAINER_WIDTH;
  const ch = containerHeight > 1 ? containerHeight : FALLBACK_CONTAINER_HEIGHT;

  const viewWorldX = -tx / zoom;
  const viewWorldY = -ty / zoom;
  const viewWorldW = cw / zoom;
  const viewWorldH = ch / zoom;

  const rawX = viewWorldX * projection.scale + projection.offsetX;
  const rawY = viewWorldY * projection.scale + projection.offsetY;
  const rawW = viewWorldW * projection.scale;
  const rawH = viewWorldH * projection.scale;
  const rawCenterX = rawX + rawW / 2;
  const rawCenterY = rawY + rawH / 2;

  const width = Math.max(MIN_RETICLE_WIDTH, rawW);
  const height = Math.max(MIN_RETICLE_HEIGHT, rawH);

  let x = rawW < MIN_RETICLE_WIDTH ? rawCenterX - width / 2 : rawX;
  let y = rawH < MIN_RETICLE_HEIGHT ? rawCenterY - height / 2 : rawY;

  const minXBound = MIN_RETICLE_VISIBLE_EDGE - width;
  const maxXBound = miniWidth - MIN_RETICLE_VISIBLE_EDGE;
  const minYBound = MIN_RETICLE_VISIBLE_EDGE - height;
  const maxYBound = miniHeight - MIN_RETICLE_VISIBLE_EDGE;

  if (x < minXBound) x = minXBound;
  else if (x > maxXBound) x = maxXBound;

  if (y < minYBound) y = minYBound;
  else if (y > maxYBound) y = maxYBound;

  return {
    x: quantizeHalfPx(x),
    y: quantizeHalfPx(y),
    width: quantizeHalfPx(width),
    height: quantizeHalfPx(height),
    rawCenterX,
    rawCenterY,
  };
}

export function areReticleRectsEqual(a: MiniMapReticleRect, b: MiniMapReticleRect): boolean {
  return (
    a.x === b.x &&
    a.y === b.y &&
    a.width === b.width &&
    a.height === b.height
  );
}

// ============================================================================
// High-Speed Static 2D Canvas Renderer (< 2ms @ 10,000 Nodes)
// ============================================================================

const CSS_VAR_PATTERN = /var\(\s*(--[\w-]+)\s*(?:,\s*([^)]+))?\)/g;

function createCanvasColorResolver(hostEl: HTMLElement | null, _isDark: boolean) {
  const hasComputedStyle =
    typeof window !== 'undefined' && typeof window.getComputedStyle === 'function';
  const computed = hostEl && hasComputedStyle ? window.getComputedStyle(hostEl) : null;
  const rootComputed =
    hasComputedStyle && typeof document !== 'undefined' && document.documentElement
      ? window.getComputedStyle(document.documentElement)
      : null;
  const cache = new Map<string, string>();

  const readCssVar = (varName: string): string => {
    const direct = computed?.getPropertyValue(varName).trim() ?? '';
    if (direct) return direct;
    return rootComputed?.getPropertyValue(varName).trim() ?? '';
  };

  const resolveVarTokens = (input: string, depth = 0): string => {
    if (!input.includes('var(') || depth > 3) return input.trim();
    const replaced = input.replace(CSS_VAR_PATTERN, (_match, varName: string, fallback?: string) => {
      const val = readCssVar(varName);
      if (val) return val;
      return fallback ? fallback.trim() : '';
    });
    return resolveVarTokens(replaced, depth + 1);
  };

  const readHslChannelToken = (varName: string, alpha?: number): string | null => {
    const raw = readCssVar(varName);
    if (!raw || raw.includes('var(')) return null;
    if (raw.includes('(')) return raw;
    return alpha !== undefined ? `hsl(${raw} / ${alpha})` : `hsl(${raw})`;
  };

  const inheritedText = computed?.color?.trim() || rootComputed?.color?.trim() || '';
  const fallbackPrimary =
    readHslChannelToken('--primary') ?? (inheritedText || 'CanvasText');
  const fallbackBranch =
    readHslChannelToken('--foreground', 0.78) ?? (inheritedText || 'CanvasText');
  const fallbackMuted =
    readHslChannelToken('--muted-foreground', 0.6) ?? 'GrayText';

  const resolve = (rawColor: string | undefined, role: 'primary' | 'branch' | 'muted'): string => {
    const roleDefault =
      role === 'primary'
        ? fallbackPrimary
        : role === 'branch'
          ? fallbackBranch
          : fallbackMuted;
    if (!rawColor) return roleDefault;

    const cacheKey = `${role}::${rawColor}`;
    const hit = cache.get(cacheKey);
    if (hit !== undefined) return hit;

    if (!rawColor.includes('var(')) {
      cache.set(cacheKey, rawColor);
      return rawColor;
    }

    const resolved = resolveVarTokens(rawColor);
    const valid =
      resolved.length > 0 &&
      !resolved.includes('var(') &&
      !resolved.endsWith('()');
    const finalColor = valid ? resolved : roleDefault;
    cache.set(cacheKey, finalColor);
    return finalColor;
  };

  return {
    resolve,
    primaryColor: resolve('var(--mm-primary)', 'primary'),
    branchDefaultColor: resolve('var(--mm-text-secondary)', 'branch'),
    mutedDefaultColor: resolve('var(--mm-text-muted)', 'muted'),
  };
}

function flushColorBuckets(
  ctx: CanvasRenderingContext2D,
  buckets: Map<string, number[]>,
): void {
  const canBatchPath =
    typeof ctx.beginPath === 'function' &&
    typeof ctx.rect === 'function' &&
    typeof ctx.fill === 'function';

  buckets.forEach((coords, color) => {
    if (coords.length === 0) return;
    ctx.fillStyle = color;
    if (canBatchPath) {
      ctx.beginPath();
      for (let i = 0; i < coords.length; i += 4) {
        ctx.rect(coords[i]!, coords[i + 1]!, coords[i + 2]!, coords[i + 3]!);
      }
      ctx.fill();
    } else {
      for (let i = 0; i < coords.length; i += 4) {
        ctx.fillRect(coords[i]!, coords[i + 1]!, coords[i + 2]!, coords[i + 3]!);
      }
    }
  });
}

function pushRectToBucket(
  buckets: Map<string, number[]>,
  color: string,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  let list = buckets.get(color);
  if (!list) {
    list = [];
    buckets.set(color, list);
  }
  list.push(x, y, w, h);
}

/**
 * Renders the static node snapshot onto the backing 2D `<canvas>`.
 * - Gracefully no-ops if `getContext('2d')` returns `null` (e.g. headless JSDOM).
 * - Above `MINIMAP_DENSE_NODE_THRESHOLD` (3,000 nodes), uses an L1-cache-friendly
 *   `Uint8Array` pixel-occupancy grid to coalesce sub-pixel leaf blocks while
 *   preserving root, focused, selected, and upper-level structural branch nodes.
 * - Batches draw primitives by `fillStyle` bucket to eliminate repeated CSS color parsing.
 */
export function paintMiniMapNodesCanvas(params: {
  canvas: HTMLCanvasElement;
  nodes: readonly Node[];
  projection: MiniMapProjection;
  width: number;
  height: number;
  dpr?: number;
  isDark?: boolean;
  branchColorById?: ReadonlyMap<string, string>;
  nodeColor?: (node: Node) => string;
  rootNodeId?: string | null;
  focusedNodeId?: string | null;
}): PaintMiniMapResult {
  const {
    canvas,
    nodes,
    projection,
    width,
    height,
    dpr: rawDpr,
    isDark = false,
    branchColorById,
    nodeColor,
    rootNodeId,
    focusedNodeId,
  } = params;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return { drawnCount: 0, skippedByOccupancy: 0, bucketCount: 0 };
  }

  const dpr = Math.min(
    Math.max(
      rawDpr ?? (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1),
      1,
    ),
    2,
  );
  const backingW = Math.max(1, Math.round(width * dpr));
  const backingH = Math.max(1, Math.round(height * dpr));
  if (canvas.width !== backingW) canvas.width = backingW;
  if (canvas.height !== backingH) canvas.height = backingH;

  if (typeof ctx.setTransform === 'function') {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  ctx.clearRect(0, 0, width, height);

  if (nodes.length === 0) {
    return { drawnCount: 0, skippedByOccupancy: 0, bucketCount: 0 };
  }

  const { scale, offsetX, offsetY } = projection;
  const isDense = nodes.length > MINIMAP_DENSE_NODE_THRESHOLD;
  const gridW = Math.max(1, Math.ceil(width));
  const gridH = Math.max(1, Math.ceil(height));
  const occupancy = isDense ? new Uint8Array(gridW * gridH) : null;

  const colorResolver = createCanvasColorResolver(canvas, isDark);
  const baseBuckets = new Map<string, number[]>();
  const priorityBuckets = new Map<string, number[]>();

  let drawnCount = 0;
  let skippedByOccupancy = 0;

  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    if (node.hidden) continue;
    const x = node.position?.x;
    const y = node.position?.y;
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      continue;
    }

    const { w, h } = getNodeSize(node);
    const rx = x * scale + offsetX;
    const ry = y * scale + offsetY;
    const projW = w * scale;
    const projH = h * scale;

    const isRoot =
      node.id === rootNodeId ||
      node.type === 'rootNode' ||
      node.type === 'root';
    const isFocusedOrSelected = Boolean(node.selected) || node.id === focusedNodeId;
    const nodeLevel = (node.data as { level?: number } | undefined)?.level;
    const isUpperBranch = typeof nodeLevel === 'number' && nodeLevel <= 2;
    const isPriority = isRoot || isFocusedOrSelected || isUpperBranch || projW >= 4 || projH >= 3;

    if (occupancy && !isPriority) {
      const px = rx | 0;
      const py = ry | 0;
      if (px >= 0 && px < gridW && py >= 0 && py < gridH) {
        const cellIdx = py * gridW + px;
        if (occupancy[cellIdx] !== 0) {
          skippedByOccupancy += 1;
          continue;
        }
        occupancy[cellIdx] = 1;
      }
    } else if (occupancy && isPriority) {
      const cx = (rx + projW * 0.5) | 0;
      const cy = (ry + projH * 0.5) | 0;
      if (cx >= 0 && cx < gridW && cy >= 0 && cy < gridH) {
        occupancy[cy * gridW + cx] = 1;
      }
    }

    const drawW = Math.max(isRoot ? 3.5 : isDense ? 1.5 : 2.2, projW);
    const drawH = Math.max(isRoot ? 2.5 : isDense ? 1.2 : 1.6, projH);

    let resolvedColor: string;
    if (isRoot || isFocusedOrSelected) {
      resolvedColor = nodeColor
        ? colorResolver.resolve(nodeColor(node), 'primary')
        : colorResolver.primaryColor;
    } else if (nodeColor) {
      resolvedColor = colorResolver.resolve(nodeColor(node), 'branch');
    } else {
      const branchRaw = branchColorById?.get(node.id);
      resolvedColor = branchRaw
        ? colorResolver.resolve(branchRaw, 'branch')
        : isUpperBranch
          ? colorResolver.branchDefaultColor
          : colorResolver.mutedDefaultColor;
    }

    pushRectToBucket(
      isPriority ? priorityBuckets : baseBuckets,
      resolvedColor,
      rx,
      ry,
      drawW,
      drawH,
    );
    drawnCount += 1;
  }

  flushColorBuckets(ctx, baseBuckets);
  flushColorBuckets(ctx, priorityBuckets);

  return {
    drawnCount,
    skippedByOccupancy,
    bucketCount: baseBuckets.size + priorityBuckets.size,
  };
}

// ============================================================================
// Subcomponents (Static Bitmap Layer vs 120FPS Reticle Layer)
// ============================================================================

interface StaticMiniMapCanvasProps {
  layoutNodes: readonly Node[];
  projection: MiniMapProjection;
  width: number;
  height: number;
  isDark: boolean;
  themeKey?: string;
  branchColorById?: ReadonlyMap<string, string>;
  nodeColor?: (node: Node) => string;
  rootNodeId?: string | null;
  focusedNodeId?: string | null;
}

const StaticMiniMapCanvas = React.memo(function StaticMiniMapCanvas({
  layoutNodes,
  projection,
  width,
  height,
  isDark,
  themeKey,
  branchColorById,
  nodeColor,
  rootNodeId,
  focusedNodeId,
}: StaticMiniMapCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    paintMiniMapNodesCanvas({
      canvas,
      nodes: layoutNodes,
      projection,
      width,
      height,
      isDark,
      branchColorById,
      nodeColor,
      rootNodeId,
      focusedNodeId,
    });
  }, [
    layoutNodes,
    projection,
    width,
    height,
    isDark,
    themeKey,
    branchColorById,
    nodeColor,
    rootNodeId,
    focusedNodeId,
  ]);

  return (
    <canvas
      ref={canvasRef}
      data-testid="mm-canvas-minimap-bitmap"
      aria-hidden="true"
      className="pointer-events-none block"
      style={{ width: `${width}px`, height: `${height}px` }}
    />
  );
});

interface MiniMapViewportReticleProps {
  projection: MiniMapProjection;
  width: number;
  height: number;
  viewportSnapshotRef: React.MutableRefObject<ViewportSnapshot>;
}

const MiniMapViewportReticle = React.memo(function MiniMapViewportReticle({
  projection,
  width,
  height,
  viewportSnapshotRef,
}: MiniMapViewportReticleProps) {
  const selector = useCallback(
    (state: ViewportStore): MiniMapReticleRect => {
      const rect = computeViewportReticleRect(
        state.transform,
        state.width,
        state.height,
        projection,
        width,
        height,
      );
      const rawZoom = state.transform[2];
      viewportSnapshotRef.current = {
        zoom: Number.isFinite(rawZoom) && rawZoom > 0 ? rawZoom : 1,
        reticle: rect,
      };
      return rect;
    },
    [projection, width, height, viewportSnapshotRef],
  );

  const reticle = useViewportStore(useEqualSelector(selector, areReticleRectsEqual));

  return (
    <div
      data-testid="mm-canvas-minimap-reticle"
      aria-hidden="true"
      className="pointer-events-none absolute left-0 top-0 rounded-[3px] border border-[var(--mm-primary)] bg-[var(--mm-primary-soft)] will-change-transform"
      style={{
        width: `${reticle.width}px`,
        height: `${reticle.height}px`,
        transform: `translate3d(${reticle.x}px, ${reticle.y}px, 0)`,
      }}
    />
  );
});

// ============================================================================
// Main Exported Component
// ============================================================================

export const CanvasMiniMap: React.FC<CanvasMiniMapProps> = React.memo(
  function CanvasMiniMap({
    layoutNodes,
    branchColorById,
    nodeColor,
    rootNodeId = null,
    focusedNodeId = null,
    isDark = false,
    themeKey,
    width = DEFAULT_MINIMAP_WIDTH,
    height = DEFAULT_MINIMAP_HEIGHT,
    defaultCollapsed = false,
    storageKey = DEFAULT_MINIMAP_STORAGE_KEY,
    className,
  }) {
    const { t } = useTranslation('mindmap');
    const reactFlow = useReactFlow();
    const [mode, setMode] = useCanvasMiniMapMode(storageKey, defaultCollapsed);

    const projection = useMemo(
      () => computeMiniMapProjection(layoutNodes, width, height),
      [layoutNodes, width, height],
    );

    const viewportSnapshotRef = useRef<ViewportSnapshot>({
      zoom: 1,
      reticle: {
        x: 0,
        y: 0,
        width,
        height,
        rawCenterX: width / 2,
        rawCenterY: height / 2,
      },
    });

    const dragStateRef = useRef<{
      pointerId: number;
      startX: number;
      startY: number;
      grabDx: number;
      grabDy: number;
      insideReticleOnStart: boolean;
      moved: boolean;
    } | null>(null);
    const handledByPointerRef = useRef(false);

    const resolveActiveZoom = useCallback((): number => {
      const snapshotZoom = viewportSnapshotRef.current.zoom;
      if (Number.isFinite(snapshotZoom) && snapshotZoom > 0) {
        return snapshotZoom;
      }
      const rfZoom = reactFlow.getZoom?.();
      return typeof rfZoom === 'number' && Number.isFinite(rfZoom) && rfZoom > 0 ? rfZoom : 1;
    }, [reactFlow]);

    const panCameraToMiniPoint = useCallback(
      (miniX: number, miniY: number) => {
        if (!Number.isFinite(miniX) || !Number.isFinite(miniY)) return;
        const clampedX = Math.min(Math.max(miniX, 0), width);
        const clampedY = Math.min(Math.max(miniY, 0), height);
        const worldPoint = miniMapPointToWorld(clampedX, clampedY, projection);
        void reactFlow.setCenter(worldPoint.x, worldPoint.y, {
          zoom: resolveActiveZoom(),
          duration: 0,
        });
      },
      [width, height, projection, reactFlow, resolveActiveZoom],
    );

    const readLocalCoordinates = useCallback(
      (
        targetEl: HTMLDivElement,
        clientX: number,
        clientY: number,
      ): { mx: number; my: number } | null => {
        if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
        const rect = targetEl.getBoundingClientRect();
        const scaleX = rect.width > 0 ? width / rect.width : 1;
        const scaleY = rect.height > 0 ? height / rect.height : 1;
        return {
          mx: (clientX - rect.left) * scaleX,
          my: (clientY - rect.top) * scaleY,
        };
      },
      [width, height],
    );

    const handleSurfacePointerDown = useCallback(
      (event: React.PointerEvent<HTMLDivElement>) => {
        if (event.pointerType === 'mouse' && typeof event.button === 'number' && event.button !== 0) {
          return;
        }
        const target = event.target as HTMLElement | null;
        if (target?.closest('[data-minimap-action="true"]')) return;

        const coords = readLocalCoordinates(event.currentTarget, event.clientX, event.clientY);
        if (!coords) return;

        event.preventDefault();
        event.stopPropagation();
        handledByPointerRef.current = true;

        const { mx, my } = coords;
        const { reticle } = viewportSnapshotRef.current;
        const insideReticle =
          mx >= reticle.x &&
          mx <= reticle.x + reticle.width &&
          my >= reticle.y &&
          my <= reticle.y + reticle.height;

        const grabDx = insideReticle ? mx - reticle.rawCenterX : 0;
        const grabDy = insideReticle ? my - reticle.rawCenterY : 0;

        dragStateRef.current = {
          pointerId: event.pointerId ?? 0,
          startX: mx,
          startY: my,
          grabDx,
          grabDy,
          insideReticleOnStart: insideReticle,
          moved: false,
        };

        try {
          event.currentTarget.setPointerCapture?.(event.pointerId);
        } catch {}

        if (!insideReticle) {
          panCameraToMiniPoint(mx, my);
        }
      },
      [panCameraToMiniPoint, readLocalCoordinates],
    );

    const handleSurfacePointerMove = useCallback(
      (event: React.PointerEvent<HTMLDivElement>) => {
        const drag = dragStateRef.current;
        if (!drag || drag.pointerId !== (event.pointerId ?? 0)) return;

        const coords = readLocalCoordinates(event.currentTarget, event.clientX, event.clientY);
        if (!coords) return;

        event.preventDefault();
        event.stopPropagation();

        const { mx, my } = coords;
        if (!drag.moved && Math.hypot(mx - drag.startX, my - drag.startY) >= 1.5) {
          drag.moved = true;
        }
        panCameraToMiniPoint(mx - drag.grabDx, my - drag.grabDy);
      },
      [panCameraToMiniPoint, readLocalCoordinates],
    );

    const finishPointerInteraction = useCallback(
      (event: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
        const drag = dragStateRef.current;
        if (!drag || drag.pointerId !== (event.pointerId ?? 0)) return;

        event.stopPropagation();
        dragStateRef.current = null;

        try {
          if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
            event.currentTarget.releasePointerCapture?.(event.pointerId);
          }
        } catch {}

        if (!cancelled && drag.insideReticleOnStart && !drag.moved) {
          const coords = readLocalCoordinates(event.currentTarget, event.clientX, event.clientY);
          if (coords) {
            panCameraToMiniPoint(coords.mx, coords.my);
          }
        }
      },
      [panCameraToMiniPoint, readLocalCoordinates],
    );

    const handleSurfacePointerUp = useCallback(
      (event: React.PointerEvent<HTMLDivElement>) => {
        finishPointerInteraction(event, false);
      },
      [finishPointerInteraction],
    );

    const handleSurfacePointerCancel = useCallback(
      (event: React.PointerEvent<HTMLDivElement>) => {
        finishPointerInteraction(event, true);
      },
      [finishPointerInteraction],
    );

    const handleSurfaceClick = useCallback(
      (event: React.MouseEvent<HTMLDivElement>) => {
        event.stopPropagation();
        if (handledByPointerRef.current) {
          handledByPointerRef.current = false;
          return;
        }
        const target = event.target as HTMLElement | null;
        if (target?.closest('[data-minimap-action="true"]')) return;
        const coords = readLocalCoordinates(event.currentTarget, event.clientX, event.clientY);
        if (coords) {
          panCameraToMiniPoint(coords.mx, coords.my);
        }
      },
      [panCameraToMiniPoint, readLocalCoordinates],
    );

    const stopCanvasEventPropagation = useCallback((event: React.SyntheticEvent) => {
      event.stopPropagation();
    }, []);

    const handleCollapse = useCallback(
      (event: React.MouseEvent<HTMLButtonElement>) => {
        event.stopPropagation();
        setMode('collapsed');
      },
      [setMode],
    );

    const handleExpand = useCallback(
      (event: React.MouseEvent<HTMLButtonElement>) => {
        event.stopPropagation();
        setMode('expanded');
      },
      [setMode],
    );

    const minimapRegionLabel = t('canvas.minimapAriaLabel', {
      defaultValue: '缩略导航图',
    });
    const collapseLabel = t('canvasV2.collapseMinimap', {
      defaultValue: '收起缩略导航图',
    });
    const expandLabel = t('canvasV2.expandMinimap', {
      defaultValue: '展开缩略导航图',
    });
    const surfaceLabel = t('canvasV2.minimapSurfaceAriaLabel', {
      defaultValue: '缩略图导览面板，点击或拖拽以移动视口',
    });

    if (mode === 'collapsed') {
      return (
        <div
          role="region"
          aria-label={minimapRegionLabel}
          data-testid="mm-canvas-minimap-collapsed"
          className={cn(
            'react-flow__panel bottom right react-flow__minimap mm-canvas-minimap nopan nodrag nowheel z-20 inline-flex items-center border-0 bg-transparent p-0 shadow-none select-none',
            className,
          )}
          onPointerDown={stopCanvasEventPropagation}
          onClick={stopCanvasEventPropagation}
          onDoubleClick={stopCanvasEventPropagation}
        >
          <Tooltip>
            <TooltipTrigger asChild>
              <DsButton
                variant="ghost"
                size="sm"
                iconOnly
                data-minimap-action="true"
                data-testid="mm-canvas-minimap-expand"
                aria-label={expandLabel}
                onClick={handleExpand}
                style={{ backgroundColor: ELEVATED_SURFACE_BG }}
                className="w-8 rounded-[10px] border border-[var(--mm-border)] bg-[var(--mm-bg-elevated)]/90 text-[var(--mm-text-secondary)] shadow-[var(--mm-shadow-dock)] hover:bg-[var(--mm-bg-hover)] hover:text-[var(--mm-text)] active:scale-95 transition-all duration-150 motion-reduce:transition-none motion-reduce:transform-none"
              >
                <MapTrifold size={15} />
              </DsButton>
            </TooltipTrigger>
            <TooltipContent side="left">{expandLabel}</TooltipContent>
          </Tooltip>
        </div>
      );
    }

    return (
      <div
        role="region"
        aria-label={minimapRegionLabel}
        data-testid="mm-canvas-minimap"
        className={cn(
          'react-flow__panel bottom right react-flow__minimap mm-canvas-minimap group nopan nodrag nowheel z-20 overflow-hidden rounded-[10px] border border-[var(--mm-border)] bg-[var(--mm-bg-elevated)]/90 shadow-[var(--mm-shadow-dock)] select-none',
          className,
        )}
        style={{
          width: `${width}px`,
          height: `${height}px`,
          backgroundColor: ELEVATED_SURFACE_BG,
        }}
        onClick={stopCanvasEventPropagation}
        onDoubleClick={stopCanvasEventPropagation}
        onWheel={stopCanvasEventPropagation}
      >
        <div
          role="application"
          aria-label={surfaceLabel}
          data-testid="mm-canvas-minimap-surface"
          className="relative h-full w-full touch-none cursor-grab active:cursor-grabbing"
          onPointerDown={handleSurfacePointerDown}
          onPointerMove={handleSurfacePointerMove}
          onPointerUp={handleSurfacePointerUp}
          onPointerCancel={handleSurfacePointerCancel}
          onClick={handleSurfaceClick}
        >
          <StaticMiniMapCanvas
            layoutNodes={layoutNodes}
            projection={projection}
            width={width}
            height={height}
            isDark={isDark}
            themeKey={themeKey}
            branchColorById={branchColorById}
            nodeColor={nodeColor}
            rootNodeId={rootNodeId}
            focusedNodeId={focusedNodeId}
          />
          <MiniMapViewportReticle
            projection={projection}
            width={width}
            height={height}
            viewportSnapshotRef={viewportSnapshotRef}
          />

          <div
            data-minimap-action="true"
            className="absolute right-1.5 top-1.5 z-10 inline-flex items-center"
          >
            <Tooltip>
              <TooltipTrigger asChild>
                <DsButton
                  variant="ghost"
                  size="sm"
                  iconOnly
                  data-minimap-action="true"
                  data-testid="mm-canvas-minimap-collapse"
                  aria-label={collapseLabel}
                  onClick={handleCollapse}
                  style={{ backgroundColor: ELEVATED_SURFACE_BG }}
                  className="!w-6 !min-w-0 !p-1 rounded-[7px] border border-transparent bg-[var(--mm-bg-elevated)]/90 text-[var(--mm-text-muted)] opacity-80 hover:border-[var(--mm-border)] hover:bg-[var(--mm-bg-hover)] hover:text-[var(--mm-text)] hover:opacity-100 focus-visible:opacity-100 active:scale-95 transition-all duration-120 motion-reduce:transition-none motion-reduce:transform-none"
                >
                  <CaretDown size={13} />
                </DsButton>
              </TooltipTrigger>
              <TooltipContent side="left">{collapseLabel}</TooltipContent>
            </Tooltip>
          </div>
        </div>
      </div>
    );
  },
);

CanvasMiniMap.displayName = 'CanvasMiniMap';

export default CanvasMiniMap;
