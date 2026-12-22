import type { OfficeClient, OfficeRect } from './officeClient';
import { intersects, type OfficeTile, type visibleArea } from './officeViewportGeometry';

type Area = ReturnType<typeof visibleArea>;
interface Surface { tile: OfficeTile; canvas: HTMLCanvasElement; dirty: boolean }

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
export function createOfficePainter(client: OfficeClient, onError: (error: unknown) => void, onReady?: () => void) {
  let surfaces = new Map<string, Surface>();
  let viewport: Area | undefined;
  let lastArea: Area | undefined;
  let lastRefresh: number | undefined;
  let invalidatedRevision: number | undefined;
  let painted = false;
  let busy = false;
  let disposed = false;

  async function paint() {
    if (busy || disposed) return;
    busy = true;
    try {
      while (!disposed) {
        if (viewport) {
          const pending = viewport;
          viewport = undefined;
          try {
            await client.viewport(pending);
          } catch (error) {
            if (lastArea !== pending) continue;
            throw error;
          }
          if (disposed || !lastArea) return;
        }
        const surface = Array.from(surfaces.values()).find(item => item.dirty);
        if (!surface) {
          if (viewport) continue;
          return;
        }
        surface.dirty = false;
        const { canvas, tile } = surface;
        const obsolete = () => surface.dirty || surfaces.get(tile.key) !== surface;
        let image: HTMLImageElement;
        try {
          const frame = await client.render(tile.rect, tile.pixelWidth, tile.pixelHeight);
          if (obsolete()) continue;
          image = await decodePng(frame.png);
        } catch (error) {
          // A late failure from a part or tile that is no longer visible does not
          // invalidate the new viewport. Current failures use the owner's Retry UI.
          if (obsolete()) continue;
          throw error;
        }
        // A repaint replaces the complete previous image only when the new one is decoded.
        if (obsolete()) continue;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Office canvas unavailable');
        context.globalCompositeOperation = 'copy';
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        canvas.dataset.officePainted = 'true';
        if (!painted) {
          painted = true;
          onReady?.();
        }
      }
    } catch (error) {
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
        next.set(tile.key, existing?.canvas === canvas && !repaintAll
          ? existing : { tile, canvas, dirty: true });
      }
      surfaces = next;
      lastRefresh = refresh;
      if (!area) {
        viewport = lastArea = undefined;
        return;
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
        if (!rect || intersects(surface.tile.rect, rect)) surface.dirty = true;
      }
      void paint();
    },
    dispose() {
      disposed = true;
      viewport = undefined;
      surfaces.clear();
    },
  };
}
