// Locale-independent matching. Lowercase first for capital sharp S. Fold
// non-ASCII cased scalars separately so final sigma and expansions agree
// between query and document, without merging dotless i with Latin i.
export function foldSearchText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/(?![a-z])\p{Cased}/gu,
    char => char === 'ı' ? char : char.toUpperCase().toLowerCase()).normalize('NFKC').replaceAll('\0', '\uFFFD');
}

// unicode61 can split punctuation, symbols and scripts newer than its Unicode
// tables. Keep common Han pairs readable and encode other scalars losslessly.
function symbol(char: string): string {
  return /[a-z0-9\u3400-\u4db5\u4e00-\u9fcc]/u.test(char) && char !== 'x'
    ? char : 'x' + char.codePointAt(0)!.toString(16) + 'x';
}

export function shortTokens(folded: string): string {
  let previous = '';
  let tokens = '';
  for (const char of folded) {
    const next = /\p{White_Space}/u.test(char) ? '' : symbol(char);
    if (previous) tokens += previous + next + ' ';
    previous = next;
  }
  return tokens + previous;
}

export function searchTerms(query: string) {
  const terms = [...new Set(foldSearchText(query).split(/\p{White_Space}+/u).filter(Boolean))];
  const long: string[] = [], short: string[] = [];
  // Bound the FTS expression. The verifier still requires every full term.
  for (const term of terms.slice(0, 32)) {
    const chars = Array.from(term);
    if (chars.length >= 3) long.push('"' + chars.slice(0, 128).join('').replaceAll('"', '""') + '"');
    else short.push('"' + chars.map(symbol).join('') + '"' + (chars.length === 1 ? '*' : ''));
  }
  return { terms, trigram: long.join(' '), pairs: short.join(' ') };
}

const graphemes = new Intl.Segmenter('und', { granularity: 'grapheme' });
type Range = [number, number];

// Keep adjacent hits separate. Adjacent matches in folded text can overlap
// after mapping both halves of an expansion back to one source grapheme.
function appendRange(ranges: Range[], start: number, end: number): void {
  const last = ranges.at(-1);
  if (last && start < last[1]) last[1] = Math.max(last[1], end);
  else ranges.push([start, end]);
}

// Stop at the source preview edge, not a fixed number of folded characters.
// Only retain the projection from the first hit through the visible suffix.
function previewWindow(text: string, folded: string, anchor: number, firstEnd: number) {
  const limit = (hitEnd: number) => {
    const end = text.length <= 80 ? text.length : Math.min(text.length, hitEnd + 64);
    return /[\uD800-\uDBFF]/.test(text[end - 1]!) ? end - 1 : end;
  };
  if (text === folded) {
    const end = limit(firstEnd);
    return { end, foldedEnd: end, source: null };
  }

  const source: Range[] = [];
  let offset = 0, sourceStart = 0, end = text.length;
  for (const { segment, index } of graphemes.segment(text)) {
    // Compatibility Hangul jamo can compose across original graphemes.
    // Advance only at an aligned boundary of the whole-string fold.
    if (index >= end) break;
    // A modifier may be outside the preview while its base is fully visible.
    // Use the same source edge for projection and for the returned text.
    const sourceEnd = Math.min(index + segment.length, end);
    let raw = text.slice(sourceStart, sourceEnd);
    let group = foldSearchText(raw);
    if (!folded.startsWith(group, offset)) {
      if (sourceEnd < end) continue;
      // A hidden mark can compose or reorder with the last visible mark.
      // Keep only a complete source prefix aligned with both folds.
      const visible = group;
      const scalars = Array.from(raw);
      do {
        scalars.pop();
        raw = scalars.join('');
        group = foldSearchText(raw);
      } while (!visible.startsWith(group) || !folded.startsWith(group, offset));
    }
    let next = offset + group.length;
    if (offset < firstEnd && next >= firstEnd) {
      end = limit(raw === group ? sourceStart + firstEnd - offset : sourceEnd);
      if (raw === group) next = Math.min(next, offset + end - sourceStart);
    }
    if (next > anchor) {
      // Unchanged runs keep literal offsets even when another part of the block folds.
      const span: Range = [sourceStart, sourceStart + raw.length];
      for (let i = Math.max(offset, anchor); i < next; i++) {
        const unit = sourceStart + i - offset;
        source.push(raw === group ? [unit, unit + 1] : span);
      }
    }
    sourceStart = sourceEnd;
    offset = next;
  }
  return { end, foldedEnd: offset, source };
}

export function searchPreview(content: string, terms: string[]) {
  if (!terms.length || terms.includes('')) return null;
  const folded = foldSearchText(content);
  const first = terms.map(term => folded.indexOf(term));
  if (first.includes(-1)) return null;
  const anchor = first.reduce((min, pos) => Math.min(min, pos));
  const firstEnd = terms.reduce((end, term, i) => first[i] === anchor ? Math.max(end, anchor + term.length) : end, anchor);
  const { end, foldedEnd, source } = previewWindow(content, folded, anchor, firstEnd);
  const visible = folded.slice(anchor, foldedEnd);
  const matches: Range[] = [];
  for (const term of terms) {
    for (let pos = visible.indexOf(term); pos >= 0; pos = visible.indexOf(term, pos + 1)) {
      const stop = pos + term.length;
      matches.push(source
        ? [source[pos]![0], source[stop - 1]![1]]
        : [anchor + pos, anchor + stop]);
    }
  }
  if (!matches.length) return null;
  matches.sort((a, b) => a[0] - b[0]);
  let start = content.length <= 80 ? 0 : Math.max(0, matches[0]![0] - 16);
  if (/[\uDC00-\uDFFF]/.test(content[start]!)) start--;
  const prefix = start ? '...' : '';
  const text = prefix + content.slice(start, end) + (end < content.length ? '...' : '');
  const ranges: Range[] = [];
  for (const [lo, hi] of matches) {
    if (lo < start || hi <= lo || hi > end) continue;
    appendRange(ranges, lo - start + prefix.length, hi - start + prefix.length);
  }
  if (!ranges.length) return null;
  // Legacy clients render snippet as HTML. Ranges always refer to plain text.
  const snippet = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  return { text, ranges, snippet };
}
