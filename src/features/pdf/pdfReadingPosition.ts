import type { ReadingPosition } from './pdfPaperNavigation';

function measurePage(viewport: HTMLElement, page: number) {
  const sheet = viewport.querySelector(`.ds-pdf__page-wrapper[data-page-number="${page}"]`)?.getBoundingClientRect();
  const pane = viewport.getBoundingClientRect();
  if (!sheet?.width || !sheet.height || !pane.width || !pane.height) return;
  return { sheet, midX: pane.left + pane.width / 2, midY: pane.top + pane.height / 2 };
}

// Use the page under the pointer, even across a spread or beside a page gap.
// Fractions of the actual sheet stay invariant as differently sized rows reflow.
export function capturePdfPoint(viewport: HTMLElement, x: number, y: number) {
  let nearest: { page: number; center: { x: number; y: number } } | undefined;
  let distance = Infinity;
  for (const sheet of viewport.querySelectorAll<HTMLElement>('.ds-pdf__page-wrapper[data-page-number]')) {
    const rect = sheet.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    const dx = Math.min(rect.width, Math.max(0, x - rect.left));
    const dy = Math.min(rect.height, Math.max(0, y - rect.top));
    const gap = Math.hypot(x - rect.left - dx, y - rect.top - dy);
    if (gap >= distance) continue;
    nearest = { page: Number(sheet.dataset.pageNumber), center: { x: dx / rect.width, y: dy / rect.height } };
    if (gap === 0) break;
    distance = gap;
  }
  return nearest;
}

export function captureReadingCenter(viewport: HTMLElement, page: number) {
  const layout = measurePage(viewport, page);
  if (!layout) return;
  const { sheet, midX, midY } = layout;
  // In a spread the midpoint can fall in the gutter. Save the nearest edge
  // of this page so an out-of-range x never discards the vertical position.
  return {
    x: Math.min(1, Math.max(0, (midX - sheet.left) / sheet.width)),
    y: Math.min(1, Math.max(0, (midY - sheet.top) / sheet.height)),
  };
}

/** Only a previously visible match may constrain toolbar zoom. Store page-relative bounds
 * before react-pdf tears down its text layer. A match can span several text items. */
export function captureVisibleEvidence(viewport: HTMLElement, page: number, toolbar?: DOMRect) {
  const layout = measurePage(viewport, page);
  if (!layout) return;
  const { sheet } = layout;
  const pane = viewport.getBoundingClientRect();
  const fragments = Array.from(viewport.querySelectorAll(
    `mark.ds-search-mark--current[data-match-page="${page}"]`,
  ), el => el.getBoundingClientRect()).filter(rect => rect.width && rect.height &&
      rect.left >= pane.left && rect.right <= pane.right && rect.top >= pane.top && rect.bottom <= pane.bottom &&
      !(toolbar && rect.right > toolbar.left && rect.left < toolbar.right && rect.top < toolbar.bottom));
  if (!fragments.length) return;
  return {
    left: (Math.min(...fragments.map(r => r.left)) - sheet.left) / sheet.width,
    right: (Math.max(...fragments.map(r => r.right)) - sheet.left) / sheet.width,
    top: (Math.min(...fragments.map(r => r.top)) - sheet.top) / sheet.height,
    bottom: (Math.max(...fragments.map(r => r.bottom)) - sheet.top) / sheet.height,
  };
}

/** Virtual rows can change size after the first pass. Check against page geometry, never an old scrollTop. */
export function alignReadingCenter(
  viewport: HTMLElement, page: number, center: NonNullable<ReadingPosition['center']>,
  evidence?: ReturnType<typeof captureVisibleEvidence>, toolbar?: DOMRect,
  pointer?: { x: number; y: number },
) {
  const layout = measurePage(viewport, page);
  if (!layout) return 'unmounted';
  const { sheet, midX, midY } = layout;
  let left = sheet.left + center.x * sheet.width - (pointer?.x ?? midX);
  let top = sheet.top + center.y * sheet.height - (pointer?.y ?? midY);
  if (evidence) {
    // Keep the centre fixed unless it would push a visible hit over the edge or under the search bar.
    const pane = viewport.getBoundingClientRect();
    const x = sheet.left + evidence.left * sheet.width;
    const right = sheet.left + evidence.right * sheet.width;
    const y = sheet.top + evidence.top * sheet.height;
    const bottom = sheet.top + evidence.bottom * sheet.height;
    const gap = 12;
    left = Math.min(x - pane.left - gap, Math.max(left, right - pane.right + gap));
    const overlaps = toolbar && right - left > toolbar.left && x - left < toolbar.right;
    const limit = overlaps ? Math.max(pane.top, toolbar.bottom) : pane.top;
    top = Math.min(y - limit - gap, Math.max(top, bottom - pane.bottom + gap));
  }
  if (Math.abs(top) < 1 && Math.abs(left) < 1) return 'stable';
  const { scrollTop, scrollLeft } = viewport;
  viewport.scrollBy({ left, top, behavior: 'instant' });
  // A centered page narrower than the viewport cannot follow the pointer horizontally.
  if (pointer && scrollTop === viewport.scrollTop && scrollLeft === viewport.scrollLeft) return 'stable';
  return 'adjusted';
}

/** Keep the text and its hit target still. Only an inert outline travels between visible matches. */
export function animateReadingMark(viewport: HTMLElement, from: DOMRect | undefined, mark: Element) {
  if (typeof mark.animate !== 'function') return;
  const to = mark.getBoundingClientRect();
  const pane = viewport.getBoundingClientRect();
  const visible = (r: DOMRect) => r.width && r.height && r.left >= pane.left && r.top >= pane.top &&
    r.right <= pane.right && r.bottom <= pane.bottom;
  if (!visible(to)) return;
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const page = mark.closest('.ds-pdf__page-wrapper');
  if (!page || !from || !visible(from) || reduced) {
    const fade = mark.animate([{ opacity: 0.55 }, { opacity: 1 }], { duration: 110 });
    return () => fade.cancel();
  }
  const origin = page.getBoundingClientRect();
  const outline = document.createElement('i');
  outline.setAttribute('aria-hidden', 'true');
  outline.className = 'ds-reading-cue';
  Object.assign(outline.style, {
    left: `${to.left - origin.left}px`, top: `${to.top - origin.top}px`,
    width: `${to.width}px`, height: `${to.height}px`,
  });
  page.appendChild(outline);
  const move = outline.animate([
    { transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width}, ${from.height / to.height})` },
    { transform: 'none', opacity: 0 },
  ], { duration: 220, easing: 'ease-in-out' });
  move.onfinish = () => outline.remove();
  return () => { move.cancel(); outline.remove(); };
}
