import type { EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { serializeSemanticAnchor, type CustomSemanticAnchor } from '@/ui-kernel/contracts/interop';

// Keep editor ownership local to its DOM subtree without loading CodeMirror
// for other text formats. The floating toolbar reads the model only on demand.
const codeViews = new WeakMap<Element, EditorView>();

export function bindCodeSelection(view: EditorView) {
  codeViews.set(view.contentDOM, view);
  return () => codeViews.delete(view.contentDOM);
}

export function codeSelection(state: EditorState, limit = Infinity) {
  const { from, to } = state.selection.main;
  const text = state.doc.sliceString(from, Math.min(to, from + limit));
  const start = state.doc.lineAt(from).number;
  const end = state.doc.lineAt(Math.max(from, to - 1)).number;
  return { text, locator: start === end ? 'line:' + start : 'lines:' + start + '-' + end };
}

export function readCodeSelection(range: Range, sourceId: string, title: string) {
  const node = range.commonAncestorContainer;
  const root = (node instanceof Element ? node : node.parentElement)?.closest('.cm-content');
  const view = root && codeViews.get(root);
  if (!view) return;
  const { text, locator } = codeSelection(view.state);
  let fence = '~~~';
  for (const run of text.matchAll(/~{3,}/g)) {
    if (run[0].length >= fence.length) fence = run[0] + '~';
  }
  return {
    text,
    source: { kind: 'document' as const, sourceId, title, locator },
    note: {
      title: title + ' · ' + locator,
      content: fence + '\n' + text + '\n' + fence + '\n\n' + locator,
      origin: { kind: 'resource' as const, resourceId: sourceId, title, locator, quote: text.slice(0, 120) },
    },
  };
}

/** Locations always use one-based source record numbers, including the header.
 * Quoted newlines do not create additional records. Columns are zero-based. */
export interface CsvCell {
  line: number;
  col: number;
}

export interface CsvRange {
  lines: number[];
  firstCol: number;
  lastCol: number;
}

export type CsvSort = { col: number; dir: 'asc' | 'desc' };

export function csvColumnName(col: number): string {
  let name = '';
  for (let i = col + 1; i > 0; i = Math.floor((i - 1) / 26)) {
    name = String.fromCharCode(65 + ((i - 1) % 26)) + name;
  }
  return name;
}

function columnIndex(name: string): number {
  let number = 0;
  for (const letter of name) number = number * 26 + letter.charCodeAt(0) - 64;
  return number - 1;
}

/** Drag in visual order, cite in source order. Do not include intervening
 * records that were *not* selected in the sorted table. */
export function csvSelection(rows: ReadonlyArray<{ line: number }>, start: CsvCell, end: CsvCell): CsvRange {
  const from = rows.findIndex(row => row.line === start.line);
  const to = rows.findIndex(row => row.line === end.line);
  const lines = rows.slice(Math.min(from, to), Math.max(from, to) + 1)
    .map(row => row.line).sort((a, b) => a - b);
  return { lines, firstCol: Math.min(start.col, end.col), lastCol: Math.max(start.col, end.col) };
}

export function csvAddress({ lines, firstCol, lastCol }: CsvRange): string {
  const first = csvColumnName(firstCol);
  const last = csvColumnName(lastCol);
  const spans: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const from = lines[i];
    while (lines[i + 1] === lines[i] + 1) i++;
    const to = lines[i];
    spans.push(first + from + (first === last && from === to ? '' : ':' + last + to));
  }
  return spans.join(',');
}

/** Only accept in-bounds, consistently shaped, disjoint ranges. Reject a
 * stale or malformed reference as a whole rather than selecting part of it. */
export function parseCsvAddress(address: string, rowCount: number, colCount: number): CsvRange | null {
  const lines: number[] = [];
  let firstCol = -1;
  let lastCol = -1;
  for (const span of address.split(',')) {
    const match = /^([A-Z]+)([1-9]\d*)(?::([A-Z]+)([1-9]\d*))?$/.exec(span);
    if (!match) return null;
    const left = columnIndex(match[1]);
    const right = match[3] ? columnIndex(match[3]) : left;
    const from = Number(match[2]);
    const to = Number(match[4] || match[2]);
    if (left > right || right >= colCount || from > to || to > rowCount) return null;
    if (lines.length && (left !== firstCol || right !== lastCol || from <= lines[lines.length - 1])) return null;
    firstCol = left;
    lastCol = right;
    for (let line = from; line <= to; line++) lines.push(line);
  }
  return { firstCol, lastCol, lines };
}

export function parseCsvNumber(value: string): number | null {
  const s = value.trim();
  // Keep empty cells, dates, clocks and arbitrary comma-delimited values out of the sum.
  if (!/^[+-]?(?:(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/.test(s)) return null;
  const n = Number(s.replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

export function summarizeCsvSelection(rows: string[][], range: CsvRange) {
  let total = 0;
  let numbers = 0;
  const { firstCol, lastCol, lines } = range;
  const text = lines.map(line => {
    const values: string[] = [];
    for (let col = firstCol; col <= lastCol; col++) {
      const raw = rows[line - 1][col] ?? '';
      const numeric = parseCsvNumber(raw);
      if (numeric !== null) {
        numbers++;
        total += numeric;
      }
      values.push(/[\r\n\t"]/.test(raw) ? '"' + raw.replace(/"/g, '""') + '"' : raw);
    }
    return values.join('\t');
  }).join('\n');
  return {
    text,
    cells: lines.length * (lastCol - firstCol + 1),
    numbers,
    total: numbers && Number.isFinite(total) ? total : null,
    locator: csvAddress(range),
  };
}

export function tableReference(locator: string, resourceId?: string, revision?: string) {
  if (!resourceId || !revision) return null;
  const anchor: CustomSemanticAnchor = {
    kind: 'custom', namespace: 'table', resourceId, locator, label: locator, params: { revision },
  };
  try {
    return { anchor, anchorUri: serializeSemanticAnchor(anchor) };
  } catch {
    // A disjoint selection may be longer than the shared anchor URI budget.
    return null;
  }
}

export interface CsvViewState {
  selection: CsvRange | null;
  sort: CsvSort | null;
  hasHeader: boolean;
}

export function restoreCsvView(key: string | undefined, rows: number, cols: number): CsvViewState {
  const initial = { selection: null, sort: null, hasHeader: true };
  if (!key) return initial;
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (!saved) return initial;
    const sort = saved.sort;
    return {
      selection: typeof saved.address === 'string' ? parseCsvAddress(saved.address, rows, cols) : null,
      hasHeader: saved.hasHeader !== false,
      sort: sort && Number.isInteger(sort.col) && sort.col >= 0 && sort.col < cols
        && (sort.dir === 'asc' || sort.dir === 'desc') ? sort : null,
    };
  } catch {
    return initial;
  }
}

export function rememberCsvView(key: string, { selection, sort, hasHeader }: CsvViewState) {
  try {
    // No source text or selected cell values leave the reader.
    sessionStorage.setItem(key, JSON.stringify({ address: selection && csvAddress(selection), sort, hasHeader }));
  } catch {
    // The mounted reader still owns the live selection in private browsing.
  }
}
