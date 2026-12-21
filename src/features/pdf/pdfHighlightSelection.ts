import type { Highlight } from './components/EnhancedPdfViewer';
import { normalizePdfAcademicText } from './pdfAcademicText';

type PageFragment = Pick<Highlight, 'text' | 'pageIndex' | 'rects'>;

export interface PdfHighlightSelection {
  text: string;
  pageIndex: number;
  fragments: PageFragment[];
}

function pageOf(node: Node) {
  const element = node instanceof Element ? node : node.parentElement;
  return element?.closest<HTMLElement>('.ds-pdf__page-wrapper');
}

function pageRects(range: Range, page: DOMRect): Highlight['rects'] {
  const rects: Highlight['rects'] = [];
  if (!(page.width > 0 && page.height > 0)) return rects;
  const seen = new Set<string>();
  for (const rect of Array.from(range.getClientRects())) {
    // Clip before normalizing. Text-layer glyphs can extend past the media box.
    const left = Math.max(rect.left, page.left);
    const top = Math.max(rect.top, page.top);
    const width = Math.min(rect.left + rect.width, page.left + page.width) - left;
    const height = Math.min(rect.top + rect.height, page.top + page.height) - top;
    if (!(width > 0 && height > 0)) continue;
    // Range can report the same box for a selected span and its text node.
    const key = [left, top, width, height].join(',');
    if (seen.has(key)) continue;
    seen.add(key);
    rects.push({
      x: (left - page.left) / page.width,
      y: (top - page.top) / page.height,
      width: width / page.width,
      height: height / page.height,
    });
  }
  return rects;
}

/** Preserve the whole quote for copy/translation, but persist one highlight per page. */
export function capturePdfHighlightSelection(
  root: HTMLElement,
  range: Range,
  text: string,
  rotation: number,
): PdfHighlightSelection | null {
  const first = pageOf(range.startContainer);
  const last = pageOf(range.endContainer);
  if (!first || !last || !root.contains(first) || !root.contains(last)) return null;
  const fragments: PageFragment[] = [];
  const quotes: string[] = [];
  let pageIndex = Number(first.dataset.pageNumber);

  const pages = first === last ? [first] : root.querySelectorAll<HTMLElement>('.ds-pdf__page-wrapper');
  for (const page of pages) {
    const layer = page.querySelector('.react-pdf__Page__textContent, .textLayer');
    if (!layer || !range.intersectsNode(layer)) continue;
    let part = range;
    if (!layer.contains(range.startContainer) || !layer.contains(range.endContainer)) {
      // Selection can include the canvas and the controls between two pages.
      part = range.cloneRange();
      if (!layer.contains(range.startContainer)) part.setStart(layer, 0);
      if (!layer.contains(range.endContainer)) part.setEnd(layer, layer.childNodes.length);
    }
    // Range.toString() drops the line breaks PDF.js inserts between runs.
    const contents = part.cloneContents();
    const breaks = contents.querySelectorAll('br');
    for (const br of breaks) br.replaceWith('\n');
    const raw = part === range && breaks.length === 0 ? text : contents.textContent ?? '';
    const pageText = normalizePdfAcademicText(raw);
    if (!pageText) continue;
    if (!quotes.length) pageIndex = Number(page.dataset.pageNumber);
    quotes.push(pageText);
    if (rotation !== 0) continue;
    const rects = pageRects(part, page.getBoundingClientRect());
    if (rects.length) fragments.push({ pageIndex: Number(page.dataset.pageNumber), text: pageText, rects });
  }
  return quotes.length ? { text: normalizePdfAcademicText(quotes.join('\n')), pageIndex, fragments } : null;
}

export function createPdfHighlights(selection: PdfHighlightSelection, color: string, comment?: string): Highlight[] {
  const createdAt = Date.now();
  return selection.fragments.map((fragment, index) => ({
    ...fragment,
    id: `hl-${crypto.randomUUID()}`,
    color,
    createdAt,
    coordVersion: 2,
    ...(index === 0 && comment ? { comment, updatedAt: createdAt } : {}),
  }));
}
