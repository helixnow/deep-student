import type { TranscriptSegment } from './mediaTranscriptApi';

export type CuePosition = { idx: number; offset: number } | { idx: number; align: number };

// Capture the first visible cue and its offset, even if it is clipped. The
// list is ordered by display position, not necessarily by segment id.
export function readingPosition(view: HTMLElement | null): CuePosition | null {
  const rows = view?.firstElementChild?.children;
  if (!view || !rows?.length) return null;
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const row = rows[mid] as HTMLElement;
    if (row.offsetTop + row.offsetHeight <= view.scrollTop) lo = mid + 1;
    else hi = mid;
  }
  const row = rows[lo] as HTMLElement | undefined;
  if (!row?.dataset.cueIndex) return null;
  return { idx: Number(row.dataset.cueIndex), offset: view.scrollTop - row.offsetTop };
}

export function cueBounds(view: HTMLElement, row: HTMLElement) {
  // An entire transcript paragraph can be taller than the viewport. In
  // that case align the first matched word, not the paragraph centre.
  if (row.offsetHeight > view.clientHeight) {
    const mark = row.querySelector('mark')?.getClientRects()[0];
    if (mark) return { top: mark.top - view.getBoundingClientRect().top + view.scrollTop, height: mark.height };
  }
  return { top: row.offsetTop, height: Math.min(row.offsetHeight, view.clientHeight) };
}

// Only intersect the selection with the visible text spans. Browser selection
// strings also contain time labels and controls between the two endpoints.
export function selectedCueText(
  list: HTMLElement | null, visible: readonly TranscriptSegment[], input: Selection | null,
) {
  if (!list || !input || input.isCollapsed || !input.rangeCount) return null;
  const range = input.getRangeAt(0);
  const cue = (node: Node) => {
    if (!list.contains(node)) return null;
    const element = node instanceof Element ? node : node.parentElement;
    return element?.closest('[data-cue-text]')?.closest<HTMLElement>('[data-cue-index]') ?? null;
  };
  const first = cue(range.startContainer);
  const last = cue(range.endContainer);
  if (!first || !last || first.parentElement !== last.parentElement) return null;
  const parts: string[] = [];
  const segments: TranscriptSegment[] = [];
  let pos = visible.findIndex(s => String(s.idx) === first.dataset.cueIndex);
  if (pos < 0) return null;
  for (let row: Element | null = first; row; row = row.nextElementSibling, pos++) {
    const seg = visible[pos];
    if (!seg || row.getAttribute('data-cue-index') !== String(seg.idx)) return null;
    const span = row.querySelector('[data-cue-text]');
    if (seg.status === 'done' && span && range.intersectsNode(span)) {
      const slice = document.createRange();
      slice.selectNodeContents(span);
      if (row === first) slice.setStart(range.startContainer, range.startOffset);
      if (row === last) slice.setEnd(range.endContainer, range.endOffset);
      const text = slice.toString().trim();
      if (text) {
        parts.push(text);
        segments.push(seg);
      }
    }
    if (row === last) break;
  }
  return segments.length ? { text: parts.join('\n'), segments } : null;
}
