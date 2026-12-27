import type { OfficeInfo, OfficeRect } from './officeClient';

/** Input coordinates are already converted to twips (1440 per inch at 96 CSS px/in). */
const CALC_TWIPS_PER_PIXEL = 1440 / 96;

/** Native page and selection rectangles use twips, with extra fields on cell/shape callbacks. */
export function officeRects(payload: string): OfficeRect[] {
  let value = payload.trim();
  if (value.startsWith('{')) {
    try {
      const parsed = JSON.parse(value);
      value = parsed.rectangle ?? parsed.selection ?? '';
      if (typeof value !== 'string') return [];
    } catch {
      return [];
    }
  }
  const result: OfficeRect[] = [];
  for (const item of value.split(';')) {
    const [x, y, width, height] = item.split(',', 4).map(component => Number(component.trim() || NaN));
    if ([x, y, width, height].every(Number.isFinite) && width >= 0 && height >= 0) {
      result.push({ x, y, width, height });
    }
  }
  return result;
}

/** Writer reports a single continuous surface. Calc and Impress each render one local part. */
export function officePages(info: OfficeInfo): OfficeRect[] {
  const text = info.documentType === 'text';
  if (text) {
    const pages = officeRects(info.rectangles).filter(rect => rect.width > 0 && rect.height > 0);
    if (pages.length) return pages;
  }
  const count = Math.max(1, info.parts.length);
  return Array.from({ length: count }, (_, i) => {
    const y = text ? Math.round(i * info.height / count) : 0;
    const end = text ? Math.round((i + 1) * info.height / count) : info.height;
    return { x: 0, y, width: info.width, height: end - y };
  });
}

export interface OfficeScroll extends OfficeRect {
  dpr: number;
}

export interface OfficeTile {
  key: string;
  rect: OfficeRect;
  pixelWidth: number;
  pixelHeight: number;
  preview?: boolean;
}

export function intersects(a: OfficeRect, b: OfficeRect) {
  return a.x < b.x + b.width && a.y < b.y + b.height && a.x + a.width > b.x && a.y + a.height > b.y;
}

export function officeLayout(info: OfficeInfo, zoom: number, viewport: OfficeScroll) {
  const sheet = info.documentType === 'spreadsheet';
  const margin = sheet ? 0 : viewport.width < 500 ? 8 : 16;
  const fit = sheet ? 1 / CALC_TWIPS_PER_PIXEL : Math.max(1, viewport.width - 2 * margin) / info.width;
  const scale = fit * zoom;
  const width = info.width * scale;
  const height = info.height * scale;
  const left = sheet ? 0 : Math.max(margin, (viewport.width - width) / 2);
  const top = info.documentType === 'presentation' ? Math.max(margin, (viewport.height - height) / 2) : margin;
  return {
    left, top, scale,
    // Avoid a one-pixel horizontal scrollbar from floating-point rounding at fit width.
    width: !sheet && zoom <= 1 ? viewport.width : Math.max(viewport.width, Math.ceil(width + left + margin)),
    height: Math.max(viewport.height, Math.ceil(height + top + margin)),
  };
}

export type OfficeLayout = ReturnType<typeof officeLayout>;

export function visibleArea(info: OfficeInfo, layout: OfficeLayout, view: OfficeScroll) {
  const { left, top, scale } = layout;
  const x = Math.max(0, Math.min(info.width - 1, Math.floor((view.x - left) / scale)));
  const y = Math.max(0, Math.min(info.height - 1, Math.floor((view.y - top) / scale)));
  const endX = Math.ceil((view.x + view.width - left) / scale);
  const endY = Math.ceil((view.y + view.height - top) / scale);
  const pixelSize = 768;
  // The host caps the zoom denominator, including during narrow split-pane resizes.
  const twipSize = Math.min(1_000_000, Math.max(1, Math.round(pixelSize / (scale * view.dpr))));
  return {
    x, y, width: Math.max(1, Math.min(endX, info.width) - x),
    height: Math.max(1, Math.min(endY, info.height) - y),
    pixelSize, twipSize,
  };
}

/** Calc applies client zoom again when hit-testing selection handles. Sending tile
 * density here can turn an ordinary click inside A1 into a destructive autofill.
 * Keep the input grid at 100%, independently of zoom and display density. */
export function officeInputArea(info: OfficeInfo, area: ReturnType<typeof visibleArea>) {
  return info.documentType === 'spreadsheet'
    ? { ...area, twipSize: area.pixelSize * CALC_TWIPS_PER_PIXEL }
    : area;
}

/** Stable twip grid. Paint the visible tiles first and retain a small scrolling margin. */
export function officeTiles(
  pages: OfficeRect[], area: ReturnType<typeof visibleArea>, part: number, bounds?: OfficeRect, shiftColumns = false,
) {
  const { pixelSize, twipSize } = area;
  const pad = Math.ceil(twipSize / 3);
  const frame = bounds ?? { x: area.x - pad, y: area.y - pad, width: area.width + pad * 2, height: area.height + pad * 2 };
  const visiblePages = pages.filter(page => intersects(page, frame));
  const tiles: OfficeTile[] = [];
  for (const page of visiblePages) {
    // A shifted slide grid has a short first column. Clip both outer edges.
    const origin = page.x + (shiftColumns ? Math.floor(twipSize / 2) : 0);
    const firstX = origin + Math.floor((Math.max(page.x, frame.x) - origin) / twipSize) * twipSize;
    const firstY = page.y + Math.max(0, Math.floor((frame.y - page.y) / twipSize)) * twipSize;
    const endX = Math.min(page.x + page.width, frame.x + frame.width);
    const endY = Math.min(page.y + page.height, frame.y + frame.height);
    for (let y = firstY; y < endY; y += twipSize) {
      for (let column = firstX; column < endX; column += twipSize) {
        const x = Math.max(column, page.x);
        const width = Math.min(page.x + page.width, column + twipSize) - x;
        const height = Math.min(page.y + page.height - y, twipSize);
        tiles.push({
          key: [part, x, y, width, height, twipSize].join(':'),
          rect: { x, y, width, height },
          pixelWidth: Math.max(1, Math.round(width * pixelSize / twipSize)),
          pixelHeight: Math.max(1, Math.round(height * pixelSize / twipSize)),
        });
      }
    }
  }
  tiles.sort((a, b) => Number(intersects(b.rect, area)) - Number(intersects(a.rect, area)));
  return { visiblePages, tiles };
}

export function twipPoint(x: number, y: number, layout: OfficeLayout, info: OfficeInfo) {
  return {
    x: Math.min(info.width - 1, Math.max(0, Math.round((x - layout.left) / layout.scale))),
    y: Math.min(info.height - 1, Math.max(0, Math.round((y - layout.top) / layout.scale))),
  };
}
