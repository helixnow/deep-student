/** Anki stores the card ordinal from zero, and the deletion number from one. */
export function clozeIndexForCard(fields?: Record<string, unknown> | null): number | null {
  if (fields?.AnkiCardScope === 'note') return null;
  const raw = fields?.AnkiCardOrd;
  const ordinal = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw) : raw;
  return typeof ordinal === 'number' && ordinal >= 0 && Number.isSafeInteger(ordinal + 1)
    ? ordinal + 1
    : null;
}

export interface ClozeDeletion {
  index: number;
  answer: string;
  hint: string | null;
}

export function parseClozeBody(body: string): { text: string; hint: string | null } {
  const split = body.lastIndexOf('::');
  return split < 0
    ? { text: body, hint: null }
    : { text: body.slice(0, split), hint: body.slice(split + 2) || null };
}

interface Marker {
  index: number;
  start: number;
  body: number;
  end: number;
  separator: number;
  braces: number;
  children: Marker[];
  hasAnswer: boolean;
  inHint: boolean;
  rendered: string;
}

// Finish inner deletions first. Ordinary braces, including TeX groups such
// as \sqrt{\frac{1}{2}}, must close before "}}" can terminate a marker.
function scan(text: string) {
  const open: Marker[] = [];
  const roots: Marker[] = [];
  const markers: Marker[] = [];
  const opening = /\{\{c(\d*)::/iy;
  let badIndex = 0;
  for (let pos = 0; pos < text.length; pos++) {
    const char = text[pos];
    if (char === '\\' && (text[pos + 1] === '{' || text[pos + 1] === '}' || text[pos + 1] === '\\')) {
      pos++;
      continue;
    }
    if (char === '{' && text[pos + 1] === '{') {
      opening.lastIndex = pos;
      const match = opening.exec(text);
      const index = Number(match?.[1]);
      // Lint uses the Anki u32 range. Historical safe integer ordinals remain readable.
      if (match && (index < 1 || index > 0xffff_ffff)) badIndex++;
      if (Number.isSafeInteger(index) && index > 0) {
        open.push({
          index, start: pos, body: opening.lastIndex, end: 0, separator: -1, braces: 0,
          children: [], hasAnswer: false, inHint: false, rendered: '',
        });
        pos = opening.lastIndex - 1;
        continue;
      }
    }
    const current = open.at(-1);
    if (!current) continue;
    if (char === '{') current.braces++;
    else if (char === '}' && current.braces) current.braces--;
    else if (!current.braces && char === ':' && text[pos + 1] === ':') {
      current.separator = pos;
      pos++;
    } else if (char === '}' && text[pos + 1] === '}') {
      open.pop();
      current.end = pos + 2;
      const end = current.separator < 0 ? pos : current.separator;
      pos++;
      // A nested empty marker alone is not an answer. Child renderings are
      // still empty at scan time, so this checks only the surrounding text.
      current.hasAnswer = current.children.some(child => child.end <= end && child.hasAnswer)
        || joinRange(text, current.body, end, current.children).trim() !== '';
      markers.push(current);
      (open.at(-1)?.children ?? roots).push(current);
    }
  }
  // A missing outer terminator must not make a closed inner answer visible.
  for (const parent of open) {
    for (const child of parent.children) roots.push(child);
  }
  // A marker inside a hint never appears on the answer side. It cannot
  // produce a sibling, and must not disclose its contents in the hint.
  for (let i = markers.length - 1; i >= 0; i--) {
    const parent = markers[i]!;
    for (const child of parent.children) {
      child.inHint = parent.inHint || (parent.separator >= 0 && child.start > parent.separator);
    }
  }
  return { roots, markers, unclosed: open.length, badIndex };
}

function joinRange(text: string, start: number, end: number, children: Marker[]): string {
  let result = '';
  for (const child of children) {
    if (child.start < start || child.end > end) continue;
    result += text.slice(start, child.start) + child.rendered;
    start = child.end;
  }
  return result + text.slice(start, end);
}

interface ClozeSpan extends ClozeDeletion {
  start: number;
  end: number;
}

export function replaceClozeDeletions(
  text: string,
  index: number | null | undefined,
  format: (deletion: ClozeSpan, targeted: boolean, raw: string) => string,
): string {
  if (!text.includes('{{')) return text;
  const { roots, markers } = scan(text);
  // A missing or empty ordinal on an old row must mask all actual answers.
  const all = index == null || !markers.some(m => m.index === index && m.hasAnswer && !m.inHint);
  for (const marker of markers) {
    const { start, body, end, separator, children } = marker;
    if (marker.inHint) {
      marker.rendered = '[...]';
      continue;
    }
    const answer = joinRange(text, body, separator < 0 ? end - 2 : separator, children);
    const hint = separator < 0 ? null : joinRange(text, separator + 2, end - 2, children) || null;
    const raw = children.length ? joinRange(text, start, end, children) : text.slice(start, end);
    if (!marker.hasAnswer) {
      // Keep the broken placeholder editable, without presenting it as a
      // deletion. Other siblings only need its (blank) context.
      marker.rendered = all && (index == null || marker.index === index) ? raw : answer;
      continue;
    }
    marker.rendered = format({ start, end, index: marker.index, answer, hint }, all || marker.index === index, raw);
  }
  return joinRange(text, 0, text.length, roots);
}

export function clozeSpans(text: string): ClozeSpan[] {
  const result: ClozeSpan[] = [];
  replaceClozeDeletions(text, null, span => {
    result.push(span);
    return span.answer;
  });
  return result.sort((a, b) => a.start - b.start);
}

export function parseClozeDeletions(text: string): ClozeDeletion[] {
  return clozeSpans(text).map(({ index, answer, hint }) => ({ index, answer, hint }));
}

/** Only answered numbers are questions. A mixed note also has historical
 * storage slots for the empty numbers, keyed by (number - 1) and focused text. */
export function inspectCloze(text: string | null | undefined) {
  const { markers, unclosed, badIndex } = scan(typeof text === 'string' && text.includes('{{') ? text : '');
  const answered = new Set<number>();
  const slots = new Set<number>();
  let empty = 0;
  for (const marker of markers) {
    if (marker.inHint) continue;
    slots.add(marker.index);
    if (marker.hasAnswer) answered.add(marker.index);
    else empty++;
  }
  const indices = [...answered].sort((a, b) => a - b);
  const storageIndices = answered.size && answered.size !== slots.size
    ? [...slots].sort((a, b) => a - b)
    : indices;
  return { indices, storageIndices, empty, unclosed, badIndex };
}

export function extractClozeIndices(text: string | null | undefined): number[] {
  return inspectCloze(text).indices;
}

/** This is a persistence projection. Render the full Text with the card's
 * ordinal instead, especially when its own answer is missing. */
export function focusClozeForIndex(text: string, activeIndex: number): string {
  if (!text.includes('{{')) return text;
  const { roots, markers } = scan(text);
  if (!markers.some(m => !m.inHint && m.index === activeIndex)) return text;
  for (const marker of markers) {
    const { start, body, end, separator, children } = marker;
    marker.rendered = marker.inHint || marker.index === activeIndex
      ? joinRange(text, start, end, children)
      : joinRange(text, body, separator < 0 ? end - 2 : separator, children);
  }
  return joinRange(text, 0, text.length, roots);
}
