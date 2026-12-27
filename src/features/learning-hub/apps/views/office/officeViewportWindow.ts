import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { OfficeRect } from './officeClient';
import { intersects, officeTiles, type OfficeTile, type visibleArea } from './officeViewportGeometry';

type Area = ReturnType<typeof visibleArea>;
const overscanViewports = 0.5;
const reanchorHysteresis = 0.25;
const zoomSettleMs = 120;
const previewSide = 220;
const previewPixels = 3 * previewSide ** 2;

export function boundedWindow(pages: OfficeRect[], area: Area, part: number, budget: number, shiftColumns = false) {
  const grid = (overscan: number, twipSize = area.twipSize) => {
    const frame = {
      x: area.x - overscan * area.width, y: area.y - overscan * area.height,
      width: area.width * (1 + 2 * overscan), height: area.height * (1 + 2 * overscan),
    };
    const result = officeTiles(pages, { ...area, twipSize }, part, frame, shiftColumns);
    const pixels = result.tiles.reduce((n, tile) => n + tile.pixelWidth * tile.pixelHeight, 0);
    return { ...result, pixels, frame, area, part, pages, budget, overscan, twipSize, shiftColumns };
  };
  const full = grid(overscanViewports);
  if (full.pixels <= budget) return full;

  // The grid includes whole boundary tiles. Count their actual backing pixels
  // before trading any on-screen detail for off-screen coverage.
  let best = grid(0);
  if (best.pixels > budget) {
    if (budget < best.visiblePages.length) throw new RangeError('Insufficient pixels for visible pages');
    while (best.pixels > budget) {
      const factor = Math.max(1.05, Math.sqrt(best.pixels / budget));
      best = grid(0, Math.ceil(best.twipSize * factor));
    }
    return best;
  }
  let high = overscanViewports;
  for (let step = 0; step < 10; step++) {
    const middle = (best.overscan + high) / 2;
    const candidate = grid(middle);
    if (candidate.pixels <= budget) best = candidate;
    else high = middle;
  }
  return best;
}

type Grid = ReturnType<typeof boundedWindow>;

export function reuseWindow(previous: Grid, area: Area) {
  const { frame, area: anchor } = previous;
  return area.twipSize === anchor.twipSize &&
    Math.abs(area.x - anchor.x) < area.width * reanchorHysteresis &&
    Math.abs(area.y - anchor.y) < area.height * reanchorHysteresis &&
    area.x >= frame.x && area.y >= frame.y &&
    area.x + area.width <= frame.x + frame.width && area.y + area.height <= frame.y + frame.height;
}

function previews(pages: OfficeRect[], visible: OfficeRect[], part: number): OfficeTile[] {
  // Keep adjacent pages warm. At low zoom, share the same small allowance
  // across all visible pages, even when more than three fit on screen.
  if (!visible.length) return [];
  const first = Math.max(0, pages.indexOf(visible[0]) - 1);
  const nearby = visible.length >= 3 ? visible : pages.slice(first, first + 3);
  const side = Math.min(previewSide, Math.floor(Math.sqrt(previewPixels / nearby.length)));
  return nearby.map(rect => {
    const scale = side / Math.max(rect.width, rect.height);
    return {
      key: ['preview', part, rect.x, rect.y, rect.width, rect.height, side].join(':'),
      rect, preview: true,
      pixelWidth: Math.max(1, Math.round(rect.width * scale)),
      pixelHeight: Math.max(1, Math.round(rect.height * scale)),
    };
  });
}

// A slide often straddles three columns even though the visible strip fits
// into two. Shift by half a tile only if that removes a visible column.
function fewerSlideColumns({ x, width, twipSize }: Area) {
  const columns = (origin: number) => Math.ceil((x + width - origin) / twipSize) - Math.floor((x - origin) / twipSize);
  return columns(Math.floor(twipSize / 2)) < columns(0);
}

export function useOfficeWindow(
  pages: OfficeRect[], area: Area | null, part: number, zoom: number, width: number, enabled: boolean, slide: boolean,
) {
  const previous = useRef<Grid>();
  const [settled, setSettled] = useState(zoom);
  useEffect(() => {
    if (!enabled || settled === zoom) return;
    const timer = window.setTimeout(() => setSettled(zoom), zoomSettleMs);
    return () => window.clearTimeout(timer);
  }, [enabled, zoom, settled]);

  const budget = (width < 900 ? 5 : 32) * 1024 ** 2 - previewPixels;
  const old = previous.current;
  let next: Grid | undefined;
  if (enabled && area) {
    // During a gesture only the paint grid is frozen. The layout, selection
    // coordinates and native input viewport always follow the pointer.
    const samePage = old && old.pages === pages && old.part === part;
    if (samePage && old.budget === budget && (zoom !== settled || reuseWindow(old, area))) {
      next = old;
    } else {
      // Keep the grid origin fixed while panning so cached columns stay reusable.
      const shift = slide && samePage && (old.area.twipSize === area.twipSize
        ? old.shiftColumns : fewerSlideColumns(area));
      next = boundedWindow(pages, area, part, budget, shift);
    }
  }
  useLayoutEffect(() => { previous.current = next; }, [next]);

  return useMemo(() => {
    if (!area) return { tiles: [], visiblePages: [] };
    if (!next) return officeTiles(pages, area, part);
    const visible = pages.filter(page => intersects(page, area));
    return {
      visiblePages: [...new Set([...visible, ...next.visiblePages])],
      tiles: [...previews(pages, visible, part), ...next.tiles],
    };
  }, [area, next, pages, part]);
}
