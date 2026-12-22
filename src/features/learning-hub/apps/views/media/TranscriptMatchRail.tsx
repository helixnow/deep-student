import React, { useLayoutEffect, useState } from 'react';
import { formatTranscriptClock } from './mediaRefTime';
import type { TranscriptSegment } from './mediaTranscriptApi';
import './TranscriptMatchRail.css';

// Escape the query once. Unicode-aware matching keeps source offsets correct
// even for characters whose lowercase representation changes length.
export function literalPattern(query: string): RegExp | null {
  const text = query.trim();
  return text ? new RegExp('(' + text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'iu') : null;
}

export function highlightMatches(text: string, pattern: RegExp | null): React.ReactNode {
  if (!pattern) return text;
  return text.split(pattern).map((part, i) => i % 2
    ? <mark key={i} className="transcript-match">{part}</mark>
    : part);
}

interface Hit {
  row: TranscriptSegment;
  top: number;
}

interface Props {
  viewport: React.RefObject<HTMLDivElement | null>;
  segments: readonly TranscriptSegment[];
  pattern: RegExp;
  current: number | null;
  onLocate: (idx: number) => void;
}

/** Project rendered row centres, not cue numbers or timestamps, onto the track. */
export function measureHits(view: HTMLElement, segments: readonly TranscriptSegment[]): Hit[] {
  if (!view.clientHeight || view.scrollHeight <= view.clientHeight + 1) return [];
  const rows = view.querySelectorAll<HTMLElement>('[data-cue-index]');
  const scale = Math.max(0, view.clientHeight - 16) / view.scrollHeight;
  const hits: Hit[] = [];
  rows.forEach((node, i) => {
    const row = segments[i];
    if (!row || node.dataset.cueIndex !== String(row.idx)) return;
    hits.push({ row, top: 8 + scale * (node.offsetTop + node.offsetHeight / 2) });
  });
  return hits;
}

function excerpt(text: string, pattern: RegExp) {
  const match = pattern.exec(text);
  if (!match) return text;
  const start = Math.max(0, match.index - 22);
  const end = Math.min(text.length, match.index + match[0].length + 36);
  return (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
}

/** Extra visual navigation only. Native scrolling and accessible search controls stay intact. */
export function TranscriptMatchRail({ viewport, segments, pattern, current, onLocate }: Props) {
  const [hits, setHits] = useState<Hit[]>([]);
  const [hovered, setHovered] = useState<number | null>(null);

  useLayoutEffect(() => {
    const view = viewport.current;
    if (!view) return;
    setHovered(null);
    const measure = () => setHits(measureHits(view, segments));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(view);
    if (view.firstElementChild) observer.observe(view.firstElementChild);
    return () => observer.disconnect();
  }, [viewport, segments]);

  if (!hits.length) return null;
  const preview = hovered === null ? undefined : hits.find(hit => hit.row.idx === hovered);
  // For very long transcripts avoid a solid yellow stripe or thousands of
  // overlapping hit targets. Each visible tick leads to its actual cue.
  const currentTop = hits.find(hit => hit.row.idx === current)?.top;
  let previous = -Infinity;
  const ticks = hits.filter(hit => {
    if (hit.row.idx !== current && (hit.top - previous < 12 ||
      (currentTop !== undefined && Math.abs(hit.top - currentTop) < 12))) return false;
    previous = hit.top;
    return true;
  });
  return (
    <div className="transcript-rail" aria-hidden="true" onPointerLeave={() => setHovered(null)}>
      {ticks.map(({ row, top }) => (
        <span key={row.idx}
          data-match-id={row.idx}
          data-current={row.idx === current || undefined}
          style={{ top }}
          onPointerEnter={e => { if (e.pointerType !== 'touch') setHovered(row.idx); }}
          onPointerLeave={() => setHovered(null)}
          onMouseDown={e => e.preventDefault()}
          onClick={() => { setHovered(null); onLocate(row.idx); }}
        />
      ))}
      {preview && (
        <div className="transcript-match-preview" style={{ top: `clamp(min(54px, 50%), ${preview.top}px, max(50%, 100% - 54px))` }}>
          <time>{formatTranscriptClock(preview.row.startMs)}</time>
          <div>{highlightMatches(excerpt(preview.row.text, pattern), pattern)}</div>
        </div>
      )}
    </div>
  );
}
