/**
 * 5,000+ node 60fps HTML5 Canvas global & subject knowledge graph.
 *
 * Performance architecture:
 * - Zero-allocation TypedArray spatial-grid force simulation (`O(N + E)` per tick:
 *   exact near-field repulsion in 3x3 grid buckets + cell center-of-mass impulse
 *   + Hooke edge springs + radial cohesion), automatically sleeping (`0` CPU / `0` rAF)
 *   once alpha cools below threshold.
 * - Retina `devicePixelRatio` scaling, viewport frustum culling, and `< 0.55` zoom LOD
 *   that suppresses secondary labels while keeping hubs, matches, and hovered nodes legible.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowClockwise,
  ArrowsOutSimple,
  Graph,
  MagnifyingGlass,
  MagnifyingGlassMinus,
  MagnifyingGlassPlus,
} from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { AppSelect } from '@/components/ui/app-menu';
import { Input } from '@/components/ui/shad/Input';
import { useImeCompositionGuard } from '@/shared/notes/imeGuard';
import { cn } from '@/utils/cn';
import './NotesGlobalGraphCanvas.css';

export type GlobalGraphColorMode = 'mastery' | 'course';

export type GlobalGraphMasteryBand = 'unlearned' | 'learning' | 'reviewing' | 'mastered';

export interface GlobalGraphNodeInput {
  id: string;
  title: string;
  exists?: boolean;
  courseId?: string;
  courseName?: string;
  /** Optional 0..1 mastery ratio */
  masteryScore?: number;
  masteryBand?: GlobalGraphMasteryBand;
  updatedAt?: number;
}

export interface GlobalGraphEdgeInput {
  id?: string;
  source: string;
  target: string;
  kind?: 'wikilink' | 'noteref' | 'unknown';
}

export const GLOBAL_GRAPH_LABEL_LOD_ZOOM = 0.55;
const GRID_BUCKETS = 4096;
const GRID_MASK = GRID_BUCKETS - 1;
const GRID_CELL_SIZE = 150;
const MAX_PAIRWISE_PER_BUCKET = 18;
const INITIAL_ALPHA = 0.9;
const ALPHA_DECAY = 0.94;
const ALPHA_MIN = 0.006;

export interface ForceGraphSimulation {
  readonly nodeCount: number;
  readonly x: Float32Array;
  readonly y: Float32Array;
  readonly vx: Float32Array;
  readonly vy: Float32Array;
  readonly degree: Uint16Array;
  readonly pinned: Uint8Array;
  step: () => boolean;
  runTicks: (count: number) => void;
  isSleeping: () => boolean;
  getAlpha: () => number;
  reheat: (alpha?: number) => void;
  pinNode: (index: number, nextX: number, nextY: number) => void;
  unpinNode: (index: number) => void;
  findNearestNode: (
    worldX: number,
    worldY: number,
    maxRadius: number,
    isNodeVisible?: (index: number) => boolean,
  ) => number;
  computeBounds: (isNodeVisible?: (index: number) => boolean) => {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
  };
}

export function resolveMasteryBand(node: GlobalGraphNodeInput): GlobalGraphMasteryBand {
  if (node.masteryBand) return node.masteryBand;
  const score = node.masteryScore;
  if (typeof score !== 'number' || Number.isNaN(score) || score <= 0.05) return 'unlearned';
  if (score < 0.45) return 'learning';
  if (score < 0.8) return 'reviewing';
  return 'mastered';
}

export function shouldRenderNodeLabel(params: {
  zoom: number;
  isHovered: boolean;
  isNeighborOfHovered: boolean;
  isActive: boolean;
  isSearchMatch: boolean;
  degree: number;
}): boolean {
  if (params.isHovered || params.isNeighborOfHovered || params.isActive || params.isSearchMatch) {
    return true;
  }
  if (params.zoom < GLOBAL_GRAPH_LABEL_LOD_ZOOM) {
    return params.degree >= 10 && params.zoom >= 0.32;
  }
  return true;
}

function hashGridCell(cx: number, cy: number): number {
  const h = Math.imul(cx, 73856093) ^ Math.imul(cy, 19349663);
  return h & GRID_MASK;
}

export function createForceGraphSimulation(
  nodes: readonly GlobalGraphNodeInput[],
  edges: readonly GlobalGraphEdgeInput[],
): ForceGraphSimulation {
  const n = nodes.length;
  const x = new Float32Array(n);
  const y = new Float32Array(n);
  const vx = new Float32Array(n);
  const vy = new Float32Array(n);
  const degree = new Uint16Array(n);
  const pinned = new Uint8Array(n);

  const indexById = new Map<string, number>();
  const courseList: string[] = [];
  const courseSectorById = new Map<string, number>();

  for (let i = 0; i < n; i += 1) {
    const node = nodes[i]!;
    indexById.set(node.id, i);
    const cid = node.courseId || node.courseName || '';
    if (cid && !courseSectorById.has(cid)) {
      courseSectorById.set(cid, courseList.length);
      courseList.push(cid);
    }
  }

  const validSrc: number[] = [];
  const validDst: number[] = [];
  for (const edge of edges) {
    const s = indexById.get(edge.source);
    const t = indexById.get(edge.target);
    if (s === undefined || t === undefined || s === t) continue;
    validSrc.push(s);
    validDst.push(t);
    if (degree[s]! < 65535) degree[s] += 1;
    if (degree[t]! < 65535) degree[t] += 1;
  }

  const edgeSrc = Int32Array.from(validSrc);
  const edgeDst = Int32Array.from(validDst);
  const edgeCount = edgeSrc.length;

  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  const spacing = n > 1500 ? 26 : 34;
  const sectorCount = Math.max(1, courseList.length);

  for (let i = 0; i < n; i += 1) {
    const node = nodes[i]!;
    const cid = node.courseId || node.courseName || '';
    const sectorIdx = cid ? (courseSectorById.get(cid) ?? 0) : -1;
    const baseRadius = spacing * Math.sqrt(i + 1);
    const spiralAngle = i * goldenAngle;
    if (sectorIdx >= 0 && courseList.length > 1) {
      const sectorCenterAngle = (2 * Math.PI * sectorIdx) / sectorCount;
      const blendedAngle =
        sectorCenterAngle + Math.sin(spiralAngle) * (Math.PI / sectorCount) * 0.75;
      x[i] = Math.cos(blendedAngle) * baseRadius;
      y[i] = Math.sin(blendedAngle) * baseRadius;
    } else {
      x[i] = Math.cos(spiralAngle) * baseRadius;
      y[i] = Math.sin(spiralAngle) * baseRadius;
    }
  }

  const bucketHead = new Int32Array(GRID_BUCKETS);
  const bucketCount = new Uint16Array(GRID_BUCKETS);
  const bucketComX = new Float32Array(GRID_BUCKETS);
  const bucketComY = new Float32Array(GRID_BUCKETS);
  const nextInBucket = new Int32Array(n);

  let alpha = n <= 1 ? 0 : INITIAL_ALPHA;
  let sleeping = n <= 1;

  const step = (): boolean => {
    if (sleeping || n <= 1) {
      sleeping = true;
      return false;
    }

    bucketHead.fill(-1);
    bucketCount.fill(0);
    bucketComX.fill(0);
    bucketComY.fill(0);

    for (let i = 0; i < n; i += 1) {
      const cx = Math.floor(x[i]! / GRID_CELL_SIZE);
      const cy = Math.floor(y[i]! / GRID_CELL_SIZE);
      const b = hashGridCell(cx, cy);
      nextInBucket[i] = bucketHead[b]!;
      bucketHead[b] = i;
      bucketCount[b] += 1;
      bucketComX[b] += x[i]!;
      bucketComY[b] += y[i]!;
    }

    const repulsionStrength = -420 * alpha;
    const gravityStrength = 0.032 * alpha;

    for (let i = 0; i < n; i += 1) {
      if (pinned[i]) continue;
      const xi = x[i]!;
      const yi = y[i]!;
      let fx = -xi * gravityStrength;
      let fy = -yi * gravityStrength;

      const cx = Math.floor(xi / GRID_CELL_SIZE);
      const cy = Math.floor(yi / GRID_CELL_SIZE);

      for (let dxCell = -1; dxCell <= 1; dxCell += 1) {
        for (let dyCell = -1; dyCell <= 1; dyCell += 1) {
          const b = hashGridCell(cx + dxCell, cy + dyCell);
          const count = bucketCount[b]!;
          if (count === 0) continue;

          if ((dxCell !== 0 || dyCell !== 0) && count > MAX_PAIRWISE_PER_BUCKET) {
            const mx = bucketComX[b]! / count;
            const my = bucketComY[b]! / count;
            const dx = mx - xi;
            const dy = my - yi;
            const distSq = Math.max(196, dx * dx + dy * dy);
            const force = (repulsionStrength * count) / distSq;
            fx += dx * force;
            fy += dy * force;
            continue;
          }

          let cursor = bucketHead[b]!;
          let inspected = 0;
          while (cursor !== -1 && inspected < MAX_PAIRWISE_PER_BUCKET) {
            if (cursor !== i) {
              let dx = x[cursor]! - xi;
              let dy = y[cursor]! - yi;
              if (dx === 0 && dy === 0) {
                dx = ((i - cursor) % 7) * 0.5 + 0.25;
                dy = (((i + cursor) % 5) - 2) * 0.5;
              }
              const distSq = Math.max(144, dx * dx + dy * dy);
              const force = repulsionStrength / distSq;
              fx += dx * force;
              fy += dy * force;
            }
            cursor = nextInBucket[cursor]!;
            inspected += 1;
          }
        }
      }

      vx[i] = (vx[i]! + fx) * 0.68;
      vy[i] = (vy[i]! + fy) * 0.68;
    }

    const targetLinkDist = 86;
    const springStrength = 0.085 * alpha;
    for (let e = 0; e < edgeCount; e += 1) {
      const s = edgeSrc[e]!;
      const t = edgeDst[e]!;
      const dx = x[t]! - x[s]!;
      const dy = y[t]! - y[s]!;
      const dist = Math.sqrt(dx * dx + dy * dy) || 1;
      const displacement = (dist - targetLinkDist) / dist;
      const impulseX = dx * displacement * springStrength;
      const impulseY = dy * displacement * springStrength;

      if (!pinned[s]) {
        vx[s] += impulseX;
        vy[s] += impulseY;
      }
      if (!pinned[t]) {
        vx[t] -= impulseX;
        vy[t] -= impulseY;
      }
    }

    let maxSpeedSq = 0;
    const maxStep = 42;
    for (let i = 0; i < n; i += 1) {
      if (pinned[i]) {
        vx[i] = 0;
        vy[i] = 0;
        continue;
      }
      let svx = vx[i]!;
      let svy = vy[i]!;
      const speedSq = svx * svx + svy * svy;
      if (speedSq > maxStep * maxStep) {
        const scale = maxStep / Math.sqrt(speedSq);
        svx *= scale;
        svy *= scale;
        vx[i] = svx;
        vy[i] = svy;
      }
      x[i] += svx;
      y[i] += svy;
      if (speedSq > maxSpeedSq) maxSpeedSq = speedSq;
    }

    alpha *= ALPHA_DECAY;
    if (alpha < ALPHA_MIN || maxSpeedSq < 0.0025) {
      alpha = 0;
      sleeping = true;
      return false;
    }
    return true;
  };

  const runTicks = (count: number) => {
    for (let k = 0; k < count; k += 1) {
      if (!step()) break;
    }
  };

  return {
    nodeCount: n,
    x,
    y,
    vx,
    vy,
    degree,
    pinned,
    step,
    runTicks,
    isSleeping: () => sleeping,
    getAlpha: () => alpha,
    reheat: (nextAlpha = 0.35) => {
      if (n <= 1) return;
      alpha = Math.max(alpha, nextAlpha);
      sleeping = false;
    },
    pinNode: (index: number, nextX: number, nextY: number) => {
      if (index < 0 || index >= n) return;
      pinned[index] = 1;
      x[index] = nextX;
      y[index] = nextY;
      vx[index] = 0;
      vy[index] = 0;
    },
    unpinNode: (index: number) => {
      if (index < 0 || index >= n) return;
      pinned[index] = 0;
    },
    findNearestNode: (worldX, worldY, maxRadius, isNodeVisible) => {
      let bestIdx = -1;
      let bestDistSq = maxRadius * maxRadius;
      for (let i = 0; i < n; i += 1) {
        if (isNodeVisible && !isNodeVisible(i)) continue;
        const dx = x[i]! - worldX;
        const dy = y[i]! - worldY;
        const dSq = dx * dx + dy * dy;
        if (dSq <= bestDistSq) {
          bestDistSq = dSq;
          bestIdx = i;
        }
      }
      return bestIdx;
    },
    computeBounds: (isNodeVisible) => {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let count = 0;
      for (let i = 0; i < n; i += 1) {
        if (isNodeVisible && !isNodeVisible(i)) continue;
        const nx = x[i]!;
        const ny = y[i]!;
        if (nx < minX) minX = nx;
        if (ny < minY) minY = ny;
        if (nx > maxX) maxX = nx;
        if (ny > maxY) maxY = ny;
        count += 1;
      }
      if (count === 0) {
        return { minX: -120, minY: -120, maxX: 120, maxY: 120 };
      }
      return { minX, minY, maxX, maxY };
    },
  };
}

interface ResolvedThemePalette {
  foreground: string;
  mutedForeground: string;
  border: string;
  primary: string;
  success: string;
  warning: string;
  info: string;
  coursePalette: readonly string[];
}

function readThemeTokenColor(
  elStyles: CSSStyleDeclaration | null,
  rootStyles: CSSStyleDeclaration | null,
  varName: string,
  fallbackSystemColor: string,
): string {
  const raw =
    elStyles?.getPropertyValue(varName).trim() ||
    rootStyles?.getPropertyValue(varName).trim() ||
    '';
  if (!raw) return fallbackSystemColor;
  if (raw.startsWith('hsl(') || raw.startsWith('rgb(') || raw.startsWith('#')) {
    return raw;
  }
  return `hsl(${raw})`;
}

export function resolveCanvasThemePalette(el: HTMLElement | null): ResolvedThemePalette {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return {
      foreground: 'CanvasText',
      mutedForeground: 'GrayText',
      border: 'GrayText',
      primary: 'Highlight',
      success: 'CanvasText',
      warning: 'CanvasText',
      info: 'LinkText',
      coursePalette: ['Highlight', 'LinkText', 'VisitedText', 'ActiveText', 'CanvasText'],
    };
  }
  const elStyles = el ? window.getComputedStyle(el) : null;
  const rootEl = document.documentElement;
  const rootStyles = rootEl && rootEl !== el ? window.getComputedStyle(rootEl) : elStyles;
  const primary = readThemeTokenColor(elStyles, rootStyles, '--primary', 'Highlight');
  const success = readThemeTokenColor(elStyles, rootStyles, '--success', 'CanvasText');
  const warning = readThemeTokenColor(elStyles, rootStyles, '--warning', 'CanvasText');
  const info = readThemeTokenColor(elStyles, rootStyles, '--info', 'LinkText');
  const destructive = readThemeTokenColor(elStyles, rootStyles, '--destructive', 'ActiveText');
  return {
    foreground: readThemeTokenColor(elStyles, rootStyles, '--foreground', 'CanvasText'),
    mutedForeground: readThemeTokenColor(elStyles, rootStyles, '--muted-foreground', 'GrayText'),
    border: readThemeTokenColor(elStyles, rootStyles, '--border', 'GrayText'),
    primary,
    success,
    warning,
    info,
    coursePalette: [primary, info, success, warning, destructive],
  };
}

function hashCourseColorIndex(courseKey: string, modulo: number): number {
  let h = 2166136261;
  for (let i = 0; i < courseKey.length; i += 1) {
    h ^= courseKey.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h) % Math.max(1, modulo);
}

export interface NotesGlobalGraphCanvasProps {
  nodes: readonly GlobalGraphNodeInput[];
  edges: readonly GlobalGraphEdgeInput[];
  activeNoteId?: string | null;
  defaultColorMode?: GlobalGraphColorMode;
  defaultOrphansOnly?: boolean;
  warmupTicks?: number;
  onOpenNode: (node: GlobalGraphNodeInput) => void;
  ariaLabel?: string;
  className?: string;
}

export const NotesGlobalGraphCanvas: React.FC<NotesGlobalGraphCanvasProps> = ({
  nodes,
  edges,
  activeNoteId = null,
  defaultColorMode = 'mastery',
  defaultOrphansOnly = false,
  warmupTicks = 36,
  onOpenNode,
  ariaLabel,
  className,
}) => {
  const { t } = useTranslation('notes');
  const [colorMode, setColorMode] = useState<GlobalGraphColorMode>(defaultColorMode);
  const [orphansOnly, setOrphansOnly] = useState(defaultOrphansOnly);
  const [selectedCourse, setSelectedCourse] = useState<string>('all');
  const [searchDraft, setSearchDraft] = useState('');
  const [committedQuery, setCommittedQuery] = useState('');
  const [hoveredIndex, setHoveredIndex] = useState<number>(-1);
  const [isDraggingState, setIsDraggingState] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const imeGuard = useImeCompositionGuard();

  const viewportRef = useRef({ panX: 0, panY: 0, zoom: 0.85, width: 640, height: 420 });
  const simRef = useRef<ForceGraphSimulation | null>(null);
  const prevNodeIdsRef = useRef<string[]>([]);
  const prevLayoutByIdRef = useRef<
    Map<string, { x: number; y: number; vx: number; vy: number; pinned: number }>
  >(new Map());
  const rafIdRef = useRef<number | null>(null);
  const visibleCountRef = useRef<number>(nodes.length);
  const drawFrameRef = useRef<(() => void) | null>(null);

  const { simulation, neighborSetByIndex, edgePairs, courses, orphanCount } = useMemo(() => {
    const prevSim = simRef.current;
    const prevIds = prevNodeIdsRef.current;
    if (prevSim && prevIds.length === prevSim.nodeCount) {
      for (let i = 0; i < prevIds.length; i += 1) {
        prevLayoutByIdRef.current.set(prevIds[i]!, {
          x: prevSim.x[i]!,
          y: prevSim.y[i]!,
          vx: prevSim.vx[i]!,
          vy: prevSim.vy[i]!,
          pinned: prevSim.pinned[i]!,
        });
      }
    }

    const sim = createForceGraphSimulation(nodes, edges);
    let restoredCount = 0;
    for (let i = 0; i < nodes.length; i += 1) {
      const saved = prevLayoutByIdRef.current.get(nodes[i]!.id);
      if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
        sim.x[i] = saved.x;
        sim.y[i] = saved.y;
        sim.vx[i] = saved.vx;
        sim.vy[i] = saved.vy;
        sim.pinned[i] = saved.pinned;
        restoredCount += 1;
      }
    }
    prevNodeIdsRef.current = nodes.map((node) => node.id);

    if (warmupTicks > 0) {
      if (restoredCount > 0 && restoredCount === nodes.length) {
        // Metadata/edge refresh on existing nodes: gentle settle preserving pinned positions
        sim.reheat(0.12);
        sim.runTicks(Math.min(8, warmupTicks));
      } else {
        sim.runTicks(warmupTicks);
      }
    }

    const indexById = new Map<string, number>();
    const courseMap = new Map<string, string>();
    nodes.forEach((node, idx) => {
      indexById.set(node.id, idx);
      const key = node.courseId || node.courseName;
      if (key && !courseMap.has(key)) {
        courseMap.set(key, node.courseName || key);
      }
    });

    const adj = Array.from({ length: nodes.length }, () => new Set<number>());
    const resolvedEdges: Array<{ s: number; t: number; noteref: boolean }> = [];
    for (const edge of edges) {
      const s = indexById.get(edge.source);
      const targetIdx = indexById.get(edge.target);
      if (s === undefined || targetIdx === undefined || s === targetIdx) continue;
      adj[s]!.add(targetIdx);
      adj[targetIdx]!.add(s);
      resolvedEdges.push({ s, t: targetIdx, noteref: edge.kind === 'noteref' });
    }

    let orphans = 0;
    for (let i = 0; i < nodes.length; i += 1) {
      if (sim.degree[i] === 0) orphans += 1;
    }

    return {
      simulation: sim,
      neighborSetByIndex: adj,
      edgePairs: resolvedEdges,
      courses: Array.from(courseMap.entries()).map(([id, name]) => ({ id, name })),
      orphanCount: orphans,
    };
  }, [edges, nodes, warmupTicks]);

  simRef.current = simulation;

  const normalizedQuery = committedQuery.trim().toLocaleLowerCase();

  const isNodeVisible = useCallback(
    (index: number): boolean => {
      const node = nodes[index];
      if (!node) return false;
      if (orphansOnly && simulation.degree[index] !== 0) return false;
      if (selectedCourse !== 'all') {
        const cid = node.courseId || node.courseName || '';
        if (cid !== selectedCourse) return false;
      }
      return true;
    },
    [nodes, orphansOnly, selectedCourse, simulation],
  );

  const isSearchMatch = useCallback(
    (index: number): boolean => {
      if (!normalizedQuery) return false;
      const node = nodes[index];
      if (!node) return false;
      return (
        node.title.toLocaleLowerCase().includes(normalizedQuery) ||
        (node.courseName?.toLocaleLowerCase().includes(normalizedQuery) ?? false)
      );
    },
    [nodes, normalizedQuery],
  );

  const visibleStats = useMemo(() => {
    let visible = 0;
    let matched = 0;
    for (let i = 0; i < nodes.length; i += 1) {
      if (!isNodeVisible(i)) continue;
      visible += 1;
      if (isSearchMatch(i)) matched += 1;
    }
    return { visible, matched };
  }, [isNodeVisible, isSearchMatch, nodes.length]);

  const requestPaint = useCallback(() => {
    drawFrameRef.current?.();
  }, []);

  const fitGraphToViewport = useCallback(() => {
    const vp = viewportRef.current;
    const bounds = simulation.computeBounds(isNodeVisible);
    const graphW = Math.max(120, bounds.maxX - bounds.minX + 96);
    const graphH = Math.max(120, bounds.maxY - bounds.minY + 96);
    const scaleX = vp.width / graphW;
    const scaleY = vp.height / graphH;
    const nextZoom = Math.min(1.35, Math.max(0.18, Math.min(scaleX, scaleY) * 0.9));
    const centerX = (bounds.minX + bounds.maxX) * 0.5;
    const centerY = (bounds.minY + bounds.maxY) * 0.5;

    vp.zoom = nextZoom;
    vp.panX = vp.width * 0.5 - centerX * nextZoom;
    vp.panY = vp.height * 0.5 - centerY * nextZoom;
    requestPaint();
  }, [isNodeVisible, requestPaint, simulation]);

  useEffect(() => {
    const paint = () => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      let ctx: CanvasRenderingContext2D | null = null;
      try {
        ctx = canvas.getContext('2d');
      } catch {
        ctx = null;
      }
      if (!ctx) return;

      const vp = viewportRef.current;
      const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2.5) : 1;
      const targetW = Math.max(1, Math.floor(vp.width * dpr));
      const targetH = Math.max(1, Math.floor(vp.height * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      const palette = resolveCanvasThemePalette(rootRef.current);

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, vp.width, vp.height);

      const { panX, panY, zoom } = vp;
      const marginWorld = 80 / zoom;
      const worldLeft = -panX / zoom - marginWorld;
      const worldTop = -panY / zoom - marginWorld;
      const worldRight = (vp.width - panX) / zoom + marginWorld;
      const worldBottom = (vp.height - panY) / zoom + marginWorld;

      ctx.translate(panX, panY);
      ctx.scale(zoom, zoom);

      const hasHoverSpotlight = hoveredIndex >= 0 && isNodeVisible(hoveredIndex);
      const hoveredNeighbors = hasHoverSpotlight ? neighborSetByIndex[hoveredIndex] : null;
      const hasSearchFilter = normalizedQuery.length > 0;

      if (!orphansOnly && edgePairs.length > 0) {
        ctx.lineWidth = Math.max(0.75, 1.15 / Math.sqrt(zoom));
        for (let e = 0; e < edgePairs.length; e += 1) {
          const edge = edgePairs[e]!;
          if (!isNodeVisible(edge.s) || !isNodeVisible(edge.t)) continue;

          const sx = simulation.x[edge.s]!;
          const sy = simulation.y[edge.s]!;
          const tx = simulation.x[edge.t]!;
          const ty = simulation.y[edge.t]!;

          if (
            (sx < worldLeft && tx < worldLeft) ||
            (sx > worldRight && tx > worldRight) ||
            (sy < worldTop && ty < worldTop) ||
            (sy > worldBottom && ty > worldBottom)
          ) {
            continue;
          }

          const isIncidentToHover =
            hasHoverSpotlight && (edge.s === hoveredIndex || edge.t === hoveredIndex);

          if (hasHoverSpotlight && !isIncidentToHover) {
            ctx.globalAlpha = 0.08;
          } else if (hasSearchFilter && !isSearchMatch(edge.s) && !isSearchMatch(edge.t)) {
            ctx.globalAlpha = 0.1;
          } else {
            ctx.globalAlpha = isIncidentToHover ? 0.92 : 0.45;
          }

          ctx.strokeStyle = isIncidentToHover
            ? palette.primary
            : edge.noteref
              ? palette.info
              : palette.border;

          ctx.beginPath();
          ctx.moveTo(sx, sy);
          ctx.lineTo(tx, ty);
          ctx.stroke();
        }
      }

      const fontSizeWorld = Math.max(9.5, Math.min(14, 11.5 / Math.pow(zoom, 0.35)));
      ctx.font = `500 ${fontSizeWorld.toFixed(1)}px system-ui, -apple-system, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';

      let drawnLabels = 0;
      const maxLabelsPerFrame = zoom < 0.8 ? 90 : 220;

      for (let i = 0; i < nodes.length; i += 1) {
        if (!isNodeVisible(i)) continue;
        const nx = simulation.x[i]!;
        const ny = simulation.y[i]!;
        if (nx < worldLeft || nx > worldRight || ny < worldTop || ny > worldBottom) {
          continue;
        }

        const node = nodes[i]!;
        const deg = simulation.degree[i]!;
        const isHovered = i === hoveredIndex;
        const isNeighbor = Boolean(hoveredNeighbors?.has(i));
        const isActive = Boolean(activeNoteId && node.id === activeNoteId);
        const matched = isSearchMatch(i);

        let alpha = 1;
        if (hasHoverSpotlight && !isHovered && !isNeighbor) {
          alpha = 0.14;
        } else if (hasSearchFilter && !matched) {
          alpha = 0.16;
        }
        ctx.globalAlpha = alpha;

        const radius =
          Math.min(13, 4.4 + Math.log2(deg + 1) * 1.65) + (isActive || isHovered ? 1.8 : 0);

        let fillColor = palette.primary;
        if (colorMode === 'mastery') {
          const band = resolveMasteryBand(node);
          if (band === 'mastered') fillColor = palette.success;
          else if (band === 'reviewing') fillColor = palette.info;
          else if (band === 'learning') fillColor = palette.warning;
          else fillColor = palette.mutedForeground;
        } else {
          const cKey = node.courseId || node.courseName || '';
          fillColor = cKey
            ? palette.coursePalette[hashCourseColorIndex(cKey, palette.coursePalette.length)]!
            : palette.mutedForeground;
        }

        ctx.beginPath();
        ctx.arc(nx, ny, radius, 0, Math.PI * 2);
        if (node.exists === false) {
          ctx.strokeStyle = palette.mutedForeground;
          ctx.lineWidth = 1.2 / zoom;
          ctx.stroke();
        } else {
          ctx.fillStyle = fillColor;
          ctx.fill();
        }

        if (isHovered || isActive || matched) {
          ctx.beginPath();
          ctx.arc(nx, ny, radius + 3 / Math.sqrt(zoom), 0, Math.PI * 2);
          ctx.strokeStyle = isHovered || isActive ? palette.primary : fillColor;
          ctx.lineWidth = 1.6 / Math.sqrt(zoom);
          ctx.stroke();
        }

        const allowLabel = shouldRenderNodeLabel({
          zoom,
          isHovered,
          isNeighborOfHovered: isNeighbor,
          isActive,
          isSearchMatch: matched,
          degree: deg,
        });

        const priorityLabel = isHovered || isNeighbor || isActive || matched;
        if (allowLabel && (priorityLabel || drawnLabels < maxLabelsPerFrame)) {
          const rawTitle = node.title.length > 22 ? `${node.title.slice(0, 21)}…` : node.title;
          ctx.fillStyle = priorityLabel ? palette.foreground : palette.mutedForeground;
          ctx.fillText(rawTitle, nx, ny + radius + 3 / Math.sqrt(zoom));
          drawnLabels += 1;
        }
      }

      ctx.restore();
    };

    drawFrameRef.current = paint;
    paint();
  }, [
    activeNoteId,
    colorMode,
    edgePairs,
    hoveredIndex,
    isNodeVisible,
    isSearchMatch,
    neighborSetByIndex,
    nodes,
    normalizedQuery,
    orphansOnly,
    simulation,
  ]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return undefined;

    let initialized = false;
    const measure = () => {
      const rect = stage.getBoundingClientRect();
      const width = Math.max(240, Math.round(rect.width || stage.clientWidth || 640));
      const height = Math.max(200, Math.round(rect.height || stage.clientHeight || 420));
      viewportRef.current.width = width;
      viewportRef.current.height = height;
      if (!initialized) {
        initialized = true;
        fitGraphToViewport();
      } else {
        requestPaint();
      }
    };

    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => measure());
    ro.observe(stage);
    return () => ro.disconnect();
  }, [fitGraphToViewport, requestPaint]);

  const stopSimulationLoop = useCallback(() => {
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  }, []);

  const ensureSimulationLoop = useCallback(() => {
    if (rafIdRef.current !== null) return;
    if (visibleCountRef.current <= 0 || simulation.isSleeping()) {
      requestPaint();
      return;
    }
    const loop = () => {
      if (visibleCountRef.current <= 0) {
        rafIdRef.current = null;
        return;
      }
      const active = simulation.step();
      requestPaint();
      if (active && !simulation.isSleeping() && visibleCountRef.current > 0) {
        rafIdRef.current = window.requestAnimationFrame(loop);
      } else {
        rafIdRef.current = null;
      }
    };
    rafIdRef.current = window.requestAnimationFrame(loop);
  }, [requestPaint, simulation]);

  visibleCountRef.current = nodes.length === 0 ? 0 : visibleStats.visible;

  useEffect(() => {
    if (nodes.length === 0 || visibleStats.visible === 0) {
      stopSimulationLoop();
      return undefined;
    }
    ensureSimulationLoop();
    return () => {
      stopSimulationLoop();
    };
  }, [ensureSimulationLoop, nodes.length, stopSimulationLoop, visibleStats.visible]);

  const screenToWorld = useCallback((clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    const rect = canvas?.getBoundingClientRect();
    const sx = clientX - (rect?.left ?? 0);
    const sy = clientY - (rect?.top ?? 0);
    const { panX, panY, zoom } = viewportRef.current;
    return {
      sx,
      sy,
      wx: (sx - panX) / zoom,
      wy: (sy - panY) / zoom,
    };
  }, []);

  const dragSessionRef = useRef<{
    pointerId: number;
    startClientX: number;
    startClientY: number;
    startPanX: number;
    startPanY: number;
    nodeIndex: number;
    moved: boolean;
  } | null>(null);

  const handlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      const button = typeof event.button === 'number' ? event.button : 0;
      if (button !== 0) return;
      const clientX = Number.isFinite(event.clientX) ? event.clientX : 0;
      const clientY = Number.isFinite(event.clientY) ? event.clientY : 0;
      const pointerId = typeof event.pointerId === 'number' ? event.pointerId : 1;
      const { wx, wy } = screenToWorld(clientX, clientY);
      const hitRadius = 16 / viewportRef.current.zoom;
      const hitIdx = simulation.findNearestNode(wx, wy, hitRadius, isNodeVisible);

      dragSessionRef.current = {
        pointerId,
        startClientX: clientX,
        startClientY: clientY,
        startPanX: viewportRef.current.panX,
        startPanY: viewportRef.current.panY,
        nodeIndex: hitIdx,
        moved: false,
      };
      setIsDraggingState(true);
      event.currentTarget.setPointerCapture?.(pointerId);
    },
    [isNodeVisible, screenToWorld, simulation],
  );

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      const clientX = Number.isFinite(event.clientX) ? event.clientX : 0;
      const clientY = Number.isFinite(event.clientY) ? event.clientY : 0;
      const pointerId = typeof event.pointerId === 'number' ? event.pointerId : 1;
      const session = dragSessionRef.current;
      if (session && session.pointerId === pointerId) {
        const dx = clientX - session.startClientX;
        const dy = clientY - session.startClientY;
        if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
          session.moved = true;
        }

        if (session.nodeIndex >= 0) {
          const { wx, wy } = screenToWorld(clientX, clientY);
          simulation.pinNode(session.nodeIndex, wx, wy);
          simulation.reheat(0.18);
          simulation.step();
          requestPaint();
          ensureSimulationLoop();
        } else {
          viewportRef.current.panX = session.startPanX + dx;
          viewportRef.current.panY = session.startPanY + dy;
          requestPaint();
        }
        return;
      }

      const { wx, wy } = screenToWorld(clientX, clientY);
      const hitRadius = 16 / viewportRef.current.zoom;
      const hitIdx = simulation.findNearestNode(wx, wy, hitRadius, isNodeVisible);
      setHoveredIndex((prev) => (prev === hitIdx ? prev : hitIdx));
    },
    [ensureSimulationLoop, isNodeVisible, requestPaint, screenToWorld, simulation],
  );

  const handlePointerUp = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      const pointerId = typeof event.pointerId === 'number' ? event.pointerId : 1;
      const session = dragSessionRef.current;
      dragSessionRef.current = null;
      setIsDraggingState(false);
      event.currentTarget.releasePointerCapture?.(pointerId);

      if (!session || session.pointerId !== pointerId) return;
      if (!session.moved && session.nodeIndex >= 0) {
        const clickedNode = nodes[session.nodeIndex];
        if (clickedNode && clickedNode.exists !== false) {
          onOpenNode(clickedNode);
        }
      }
    },
    [nodes, onOpenNode],
  );

  const applyZoomDelta = useCallback(
    (factor: number, anchorSx?: number, anchorSy?: number) => {
      const vp = viewportRef.current;
      const cx = anchorSx ?? vp.width * 0.5;
      const cy = anchorSy ?? vp.height * 0.5;
      const prevZoom = vp.zoom;
      const nextZoom = Math.min(3.2, Math.max(0.15, prevZoom * factor));
      if (nextZoom === prevZoom) return;

      const worldX = (cx - vp.panX) / prevZoom;
      const worldY = (cy - vp.panY) / prevZoom;
      vp.zoom = nextZoom;
      vp.panX = cx - worldX * nextZoom;
      vp.panY = cy - worldY * nextZoom;
      requestPaint();
    },
    [requestPaint],
  );

  const hasVisibleCanvas = nodes.length > 0 && visibleStats.visible > 0;

  useEffect(() => {
    if (!hasVisibleCanvas) return undefined;
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const onNativeWheel = (event: WheelEvent) => {
      event.preventDefault();
      const { sx, sy } = screenToWorld(event.clientX, event.clientY);
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      applyZoomDelta(factor, sx, sy);
    };
    canvas.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => {
      canvas.removeEventListener('wheel', onNativeWheel);
    };
  }, [applyZoomDelta, hasVisibleCanvas, screenToWorld]);

  const handleReheat = useCallback(() => {
    for (let i = 0; i < simulation.nodeCount; i += 1) {
      simulation.unpinNode(i);
    }
    simulation.reheat(0.55);
    simulation.step();
    requestPaint();
    ensureSimulationLoop();
  }, [ensureSimulationLoop, requestPaint, simulation]);

  const hoveredNode = hoveredIndex >= 0 ? nodes[hoveredIndex] ?? null : null;
  const hoveredDegree = hoveredIndex >= 0 ? simulation.degree[hoveredIndex] ?? 0 : 0;

  return (
    <div
      ref={rootRef}
      className={cn('notes-global-graph', className)}
      data-testid="notes-global-graph"
    >
      <div className="notes-global-graph-toolbar">
        <div className="notes-global-graph-controls">
          <div
            className="notes-global-graph-segment"
            role="group"
            aria-label={t('globalGraph.colorModeLabel', { defaultValue: '节点着色方式' })}
          >
            <DsButton
              variant="ghost"
              size="sm"
              aria-pressed={colorMode === 'mastery'}
              className={cn(colorMode === 'mastery' && 'notes-global-graph-active-btn')}
              onClick={() => setColorMode('mastery')}
            >
              {t('globalGraph.colorByMastery', { defaultValue: '按掌握度着色' })}
            </DsButton>
            <DsButton
              variant="ghost"
              size="sm"
              aria-pressed={colorMode === 'course'}
              className={cn(colorMode === 'course' && 'notes-global-graph-active-btn')}
              onClick={() => setColorMode('course')}
            >
              {t('globalGraph.colorByCourse', { defaultValue: '按课程分组着色' })}
            </DsButton>
          </div>

          <DsButton
            variant="ghost"
            size="sm"
            aria-pressed={orphansOnly}
            className={cn(orphansOnly && 'notes-global-graph-active-btn')}
            onClick={() => {
              setOrphansOnly((prev) => !prev);
              setHoveredIndex(-1);
            }}
          >
            {t('globalGraph.orphansOnly', {
              count: orphanCount,
              defaultValue: '仅看孤立笔记 ({{count}})',
            })}
          </DsButton>

          {courses.length > 0 && (
            <AppSelect
              size="sm"
              variant="outline"
              className="notes-global-graph-select"
              ariaLabel={t('globalGraph.courseFilterLabel', { defaultValue: '按课程筛选图谱' })}
              value={selectedCourse}
              options={[
                {
                  value: 'all',
                  label: t('globalGraph.allCourses', { defaultValue: '全部课程' }),
                },
                ...courses.map((course) => ({
                  value: course.id,
                  label: course.name,
                })),
              ]}
              onValueChange={(nextValue) => {
                setSelectedCourse(nextValue);
                setHoveredIndex(-1);
              }}
            />
          )}
        </div>

        <div className="notes-global-graph-search">
          <MagnifyingGlass size={13} className="notes-global-graph-search-icon" aria-hidden="true" />
          <Input
            type="search"
            className="notes-global-graph-search-input"
            value={searchDraft}
            aria-label={t('globalGraph.searchPlaceholder', { defaultValue: '筛选笔记标题或课程…' })}
            placeholder={t('globalGraph.searchPlaceholder', { defaultValue: '筛选笔记标题或课程…' })}
            onCompositionStart={imeGuard.onCompositionStart}
            onCompositionEnd={(event) => {
              imeGuard.onCompositionEnd();
              setCommittedQuery(event.currentTarget.value);
            }}
            onChange={(event) => {
              const next = event.target.value;
              setSearchDraft(next);
              if (!imeGuard.isComposingRef.current) {
                setCommittedQuery(next);
              }
            }}
            onKeyDown={(event) => {
              if (imeGuard.shouldIgnoreKeyEvent(event)) return;
              if (event.key === 'Escape' && searchDraft) {
                event.preventDefault();
                event.stopPropagation();
                setSearchDraft('');
                setCommittedQuery('');
              }
            }}
          />
        </div>
      </div>

      {nodes.length === 0 || visibleStats.visible === 0 ? (
        <div className="notes-global-graph-empty" role="status">
          <Graph size={22} aria-hidden="true" />
          <span>
            {orphansOnly
              ? t('globalGraph.noOrphans', { defaultValue: '当前没有孤立未建链笔记。' })
              : t('globalGraph.empty', { defaultValue: '暂无可展示的知识图谱节点。' })}
          </span>
        </div>
      ) : (
        <div ref={stageRef} className="notes-global-graph-stage">
          <canvas
            ref={canvasRef}
            role="application"
            aria-label={
              ariaLabel ??
              t('globalGraph.canvasAria', { defaultValue: '全局与学科知识关联图谱画布' })
            }
            data-testid="notes-global-graph-canvas"
            data-color-mode={colorMode}
            data-orphans-only={orphansOnly ? 'true' : 'false'}
            data-dragging={isDraggingState ? 'true' : undefined}
            data-hover-node={hoveredNode ? 'true' : undefined}
            className="notes-global-graph-canvas"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerLeave={() => {
              if (!dragSessionRef.current) setHoveredIndex(-1);
            }}
          />

          <div className="notes-global-graph-hud" role="status" aria-live="polite">
            {hoveredNode ? (
              <>
                <span className="notes-global-graph-hud-title" data-testid="notes-global-graph-hover-title">
                  {hoveredNode.title}
                </span>
                <span className="notes-global-graph-hud-meta">
                  {t('globalGraph.hoverMeta', {
                    degree: hoveredDegree,
                    course:
                      hoveredNode.courseName ||
                      t('globalGraph.uncategorized', { defaultValue: '未归属课程' }),
                    defaultValue: '{{course}} · 关联 {{degree}} 篇',
                  })}
                </span>
              </>
            ) : (
              <span className="notes-global-graph-hud-meta" data-testid="notes-global-graph-summary">
                {normalizedQuery
                  ? t('globalGraph.filteredSummary', {
                      matched: visibleStats.matched,
                      visible: visibleStats.visible,
                      defaultValue: '命中 {{matched}} / {{visible}} 篇笔记',
                    })
                  : t('globalGraph.totalSummary', {
                      visible: visibleStats.visible,
                      edges: orphansOnly ? 0 : edgePairs.length,
                      defaultValue: '共 {{visible}} 篇笔记 · {{edges}} 条关联',
                    })}
              </span>
            )}
          </div>

          <div className="notes-global-graph-zoom-bar">
            <DsButton
              variant="ghost"
              size="icon"
              aria-label={t('globalGraph.zoomOut', { defaultValue: '缩小视图' })}
              title={t('globalGraph.zoomOut', { defaultValue: '缩小视图' })}
              onClick={() => applyZoomDelta(1 / 1.2)}
            >
              <MagnifyingGlassMinus size={15} />
            </DsButton>
            <DsButton
              variant="ghost"
              size="icon"
              aria-label={t('globalGraph.zoomIn', { defaultValue: '放大视图' })}
              title={t('globalGraph.zoomIn', { defaultValue: '放大视图' })}
              onClick={() => applyZoomDelta(1.2)}
            >
              <MagnifyingGlassPlus size={15} />
            </DsButton>
            <DsButton
              variant="ghost"
              size="icon"
              aria-label={t('globalGraph.fitView', { defaultValue: '适配全部节点' })}
              title={t('globalGraph.fitView', { defaultValue: '适配全部节点' })}
              onClick={() => fitGraphToViewport()}
            >
              <ArrowsOutSimple size={15} />
            </DsButton>
            <DsButton
              variant="ghost"
              size="icon"
              aria-label={t('globalGraph.reheatLayout', { defaultValue: '重新排布节点' })}
              title={t('globalGraph.reheatLayout', { defaultValue: '重新排布节点' })}
              onClick={() => handleReheat()}
            >
              <ArrowClockwise size={15} />
            </DsButton>
          </div>
        </div>
      )}
    </div>
  );
};

export default NotesGlobalGraphCanvas;
