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
export function createOfficePainter(client: OfficeClient, onError: (error: unknown) => void) {
  let surfaces = new Map<string, Surface>();
  let viewport: Area | undefined;
  let lastArea: Area | undefined;
  let lastRefresh: number | undefined;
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
          await client.viewport(pending);
        }
        const surface = Array.from(surfaces.values()).find(item => item.dirty);
        if (!surface) {
          if (viewport) continue;
          return;
        }
        surface.dirty = false;
        const { canvas, tile } = surface;
        const frame = await client.render(tile.rect, tile.pixelWidth, tile.pixelHeight);
        if (surfaces.get(tile.key) !== surface) continue;
        const image = await decodePng(frame.png);
        // A repaint replaces the complete previous image only when the new one is decoded.
        if (surfaces.get(tile.key) !== surface) continue;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Office canvas unavailable');
        context.globalCompositeOperation = 'copy';
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        canvas.dataset.officePainted = 'true';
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
      for (const tile of tiles) {
        const canvas = canvases.get(tile.key);
        if (!canvas) continue;
        const existing = surfaces.get(tile.key);
        next.set(tile.key, existing?.canvas === canvas && lastRefresh === refresh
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
    invalidate(rect?: OfficeRect) {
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
