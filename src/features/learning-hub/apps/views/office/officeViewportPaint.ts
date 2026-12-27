import type { OfficeClient, OfficeRect } from './officeClient';
import { intersects, type OfficeTile, type visibleArea } from './officeViewportGeometry';

type Area = ReturnType<typeof visibleArea>;
interface Surface {
  tile: OfficeTile;
  canvas: HTMLCanvasElement;
  pending?: 'paint' | 'when-visible';
}

/** Combine at most 2 × 2 tiles on a page that already has a preview.
 * Keep the backing canvases separate so scroll reuse and invalidation stay local. */
function paintBatch(first: Surface, dirty: Surface[], area: Area, page: OfficeRect, slide: boolean) {
  const { rect, pixelWidth, pixelHeight } = first.tile;
  // A short final slide row can share the same frame without rescaling its pixels.
  const sameRowHeight = (tile: OfficeTile, dy: number) =>
    (tile.rect.height === rect.height && tile.pixelHeight === pixelHeight) ||
    (slide && dy === 1 && tile.rect.y + tile.rect.height === page.y + page.height &&
      tile.rect.height < rect.height && tile.pixelHeight === Math.round(tile.rect.height * pixelHeight / rect.height));
  const neighbor = (dx: number, dy: number) => dirty.find(({ tile, pending }) =>
    pending === 'paint' && !tile.preview &&
    tile.rect.x === rect.x + dx * rect.width && tile.rect.y === rect.y + dy * rect.height &&
    tile.rect.width === rect.width && tile.pixelWidth === pixelWidth &&
    sameRowHeight(tile, dy) &&
    intersects(tile.rect, area) && intersects(tile.rect, page));
  const right = neighbor(1, 0);
  const below = neighbor(0, 1);
  if (right && below) {
    const corner = neighbor(1, 1);
    if (corner && corner.tile.pixelHeight === below.tile.pixelHeight) return [first, right, below, corner];
  }
  return right ? [first, right] : below ? [first, below] : [first];
}

function release(canvas: HTMLCanvasElement) {
  canvas.width = 0;
  delete canvas.dataset.officePainted;
  canvas.style.clipPath = '';
}

/** Use the same snapped CSS edges as the tile canvases, without a layout read. */
function clipPreviews(surfaces: Map<string, Surface>) {
  for (const { tile, canvas } of surfaces.values()) {
    if (!tile.preview || !canvas.dataset.officePainted) continue;
    const { left, top, width, height } = canvas.style;
    let path = `M 0 0 H ${parseFloat(width)} V ${parseFloat(height)} H 0 Z`;
    for (const { tile: high, canvas: target } of surfaces.values()) {
      if (high.preview || !target.dataset.officePainted || !intersects(tile.rect, high.rect)) continue;
      const x = parseFloat(target.style.left) - parseFloat(left);
      const y = parseFloat(target.style.top) - parseFloat(top);
      const w = parseFloat(target.style.width);
      path += ` M ${x} ${y} h ${w} v ${parseFloat(target.style.height)} h ${-w} Z`;
    }
    canvas.style.clipPath = `path(evenodd, "${path}")`;
  }
}

function decodePng(png: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('Invalid Office tile image'));
    image.src = 'data:image/png;base64,' + png;
  });
}

/**
 * The native process serializes painting with user input. Keep only one paint in flight.
 * The next iteration reads the latest viewport and skips every tile that scrolled away.
 */
export function createOfficePainter(
  client: OfficeClient, onError: (error: unknown) => void,
  onPainted?: (ready: boolean) => void, slide?: number,
) {
  let surfaces = new Map<string, Surface>();
  let viewport: Area | undefined;
  let lastArea: Area | undefined;
  let lastRefresh: number | undefined;
  let invalidatedRevision: number | undefined;
  let painted = false;
  let busy = false;
  let disposed = false;
  const scope = slide === undefined ? undefined : { part: slide, active: () => !disposed };

  async function paint() {
    if (busy || disposed) return;
    busy = true;
    try {
      while (!disposed) {
        if (viewport) {
          const pending = viewport;
          viewport = undefined;
          try {
            if (await client.viewport(pending, scope) === null) return;
          } catch (error) {
            if (lastArea !== pending) continue;
            throw error;
          }
          if (disposed || !lastArea) return;
        }
        // Preview canvases precede detail tiles. Cover missing pages first,
        // then paint visible detail before spending time on adjacent pages.
        const all = Array.from(surfaces.values());
        const dirty = all.filter(item => item.pending);
        const visible = dirty.find(item => lastArea && intersects(item.tile.rect, lastArea));
        const surface = visible ?? dirty.find(item => item.pending === 'paint');
        if (!surface) {
          if (viewport) continue;
          return;
        }
        const { tile } = surface;
        const preview = visible && !tile.preview && surface.pending === 'paint' &&
          all.find(item =>
            item.tile.preview && item.canvas.dataset.officePainted && intersects(item.tile.rect, tile.rect));
        const batch = preview && lastArea
          ? paintBatch(surface, dirty, lastArea, preview.tile.rect, slide !== undefined)
          : [surface];
        const columns = batch.length > 1 && batch[1].tile.rect.x !== tile.rect.x ? 2 : 1;
        const lower = batch[columns]?.tile;
        const pixelHeight = tile.pixelHeight + (lower?.pixelHeight ?? 0);
        for (const item of batch) item.pending = undefined;
        const current = (item: Surface) => !item.pending && surfaces.get(item.tile.key) === item;
        const inView = (item: Surface) => lastArea && intersects(item.tile.rect, lastArea);
        try {
          // A slide change can be queued ahead of this render on the same client.
          const region = batch.length === 1 ? tile.rect : {
            ...tile.rect, width: tile.rect.width * columns, height: tile.rect.height + (lower?.rect.height ?? 0),
          };
          const rect = slide === undefined ? region : { ...region, part: slide };
          const frame = scope
            ? await client.render(rect, tile.pixelWidth * columns, pixelHeight, scope)
            : await client.render(rect, tile.pixelWidth * columns, pixelHeight);
          if (frame === null) return;
          if (!batch.some(current)) continue;
          if (slide !== undefined && frame.part !== undefined && frame.part !== slide) {
            throw new Error('Unexpected Office slide');
          }
          if (batch.length > 1 && (frame.width !== tile.pixelWidth * columns || frame.height !== pixelHeight)) {
            throw new Error('Unexpected Office batch size');
          }
          const image = await decodePng(frame.png);
          if (scope && !await client.isSlideCurrent(scope)) return;
          for (const [index, item] of batch.entries()) {
            if (!current(item)) continue;
            const { canvas } = item;
            const context = canvas.getContext('2d');
            if (!context) throw new Error('Office canvas unavailable');
            context.globalCompositeOperation = 'copy';
            const { width, height } = canvas;
            if (batch.length === 1) context.drawImage(image, 0, 0, width, height);
            else context.drawImage(image, (index % columns) * width, Math.floor(index / columns) * tile.pixelHeight,
              width, height, 0, 0, width, height);
            canvas.dataset.officePainted = 'true';
          }
        } catch (error) {
          if (tile.preview) continue;
          // Retry failed batches individually. A speculative failure only
          // becomes actionable if the tile is still needed in the viewport.
          for (const item of batch) {
            if (!current(item)) continue;
            if (batch.length === 1 && visible && inView(item)) throw error;
            item.pending = 'when-visible';
          }
          continue;
        }
        clipPreviews(surfaces);
        if (!painted && batch.some(item => current(item) && inView(item))) {
          painted = true;
          onPainted?.(true);
        }
      }
    } catch (error) {
      if (disposed || (scope && !await client.isSlideCurrent(scope))) return;
      if (!disposed) onError(error);
    } finally {
      busy = false;
    }
  }

  return {
    update(area: Area | null, tiles: OfficeTile[], canvases: Map<string, HTMLCanvasElement>, refresh: number) {
      const next = new Map<string, Surface>();
      // Precise engine invalidations already queued every affected tile. A revision
      // without any invalidation still requires an unconditional refresh.
      const repaintAll = lastRefresh !== refresh && invalidatedRevision !== refresh;
      for (const tile of tiles) {
        const canvas = canvases.get(tile.key);
        if (!canvas) continue;
        const existing = surfaces.get(tile.key);
        if (canvas.width !== tile.pixelWidth) canvas.width = tile.pixelWidth;
        if (repaintAll && tile.preview && existing) {
          canvas.width = tile.pixelWidth;
          delete canvas.dataset.officePainted;
        }
        next.set(tile.key, existing?.canvas === canvas && !repaintAll
          ? existing : { tile, canvas, pending: 'paint' });
      }
      for (const [key, old] of surfaces) {
        if (next.get(key)?.canvas !== old.canvas) release(old.canvas);
      }
      surfaces = next;
      clipPreviews(surfaces);
      lastRefresh = refresh;
      if (!area) {
        viewport = lastArea = undefined;
        return;
      }
      // A cold jump must show loading feedback, never the previous page.
      if (tiles.some(tile => tile.preview)) {
        const ready = tiles.some(tile => intersects(tile.rect, area) && canvases.get(tile.key)?.dataset.officePainted);
        if (ready !== painted) {
          painted = ready;
          onPainted?.(ready);
        }
      }
      if (!lastArea || lastArea.x !== area.x || lastArea.y !== area.y || lastArea.width !== area.width ||
          lastArea.height !== area.height || lastArea.twipSize !== area.twipSize) {
        viewport = lastArea = area;
      }
      void paint();
    },
    invalidate(rect?: OfficeRect, revision?: number) {
      invalidatedRevision = revision;
      for (const surface of surfaces.values()) {
        if (rect && !intersects(surface.tile.rect, rect)) continue;
        surface.pending ??= 'paint';
        if (surface.tile.preview) {
          surface.canvas.width = surface.tile.pixelWidth;
          delete surface.canvas.dataset.officePainted;
        }
      }
      void paint();
    },
    dispose() {
      disposed = true;
      viewport = undefined;
      for (const { canvas } of surfaces.values()) release(canvas);
      surfaces.clear();
    },
  };
}
