/**
 * ProseMirror / Milkdown Table Column Resizing, Pipe Escape & Empty-Table Safety Plugin.
 *
 * Grounded against `@milkdown/preset-gfm` (`tableSchema`, `keepTableAlignPlugin`) and
 * `@milkdown/components/table-block` (`TableNodeView`):
 * 1. Safe Column Drag-Resizing: mounts non-intrusive column resize handles (`.ds-table-col-resizer`)
 *    and `<colgroup data-ds-table-colgroup="true">` outside `tbody.content-dom` (ignored by
 *    `TableNodeView.ignoreMutation`), exposes `--ds-table-col-N-width` CSS variables, persists
 *    column widths in a bounded cache, and keeps GFM Markdown serialization 100% lossless.
 * 2. GFM Table Math Pipe Protection: normalizes raw `|` -> `\vert` and `\|` -> `\Vert` inside
 *    `math_inline` nodes within table cells so GFM Markdown save/reload never splits cells.
 * 3. Empty / Degenerate Table Crash Guard: prevents `ReplaceError` and null-pointer dereferences
 *    when deleting the sole body row, deleting a full table, or encountering 0-column tables.
 */

import type { Node as ProseNode, Schema } from '@milkdown/prose/model';
import {
  NodeSelection,
  Plugin,
  PluginKey,
  TextSelection,
  type EditorState,
  type Transaction,
} from '@milkdown/prose/state';
import { CellSelection } from '@milkdown/prose/tables';
import type { EditorView } from '@milkdown/prose/view';
import { $prose } from '@milkdown/kit/utils';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import './tableEnhancements.css';

export const TABLE_ENHANCEMENTS_PLUGIN_KEY = new PluginKey('DS_TABLE_ENHANCEMENTS');

const STORAGE_KEY_DEFAULT = 'ds:crepe:table-col-widths:v1';
const MAX_CACHED_TABLES = 80;
const DEFAULT_MIN_COL_WIDTH = 64;
const DEFAULT_MAX_COL_WIDTH = 960;
const DEFAULT_FALLBACK_COL_WIDTH = 140;
const DEFAULT_BORDER_HIT_PX = 6;
const KEYBOARD_RESIZE_STEP_PX = 16;

const SCROLL_SHELL_CLASS = 'ds-table-scroll-shell';
const RESIZE_RAIL_CLASS = 'ds-table-resize-rail';
const COL_RESIZER_CLASS = 'ds-table-col-resizer';
const RESIZING_ACTIVE_CLASS = 'ds-table-resizing-active';
const COLGROUP_ATTR = 'data-ds-table-colgroup';

export type ColumnWidthList = Array<number | null>;

export interface TableEnhancementsOptions {
  /** Minimum column width in pixels when dragging. Default: `64`. */
  minColWidthPx?: number;
  /** Maximum column width in pixels when dragging. Default: `960`. */
  maxColWidthPx?: number;
  /** Fallback initial column width in environments without layout geometry (e.g. JSDOM). Default: `140`. */
  defaultColWidthPx?: number;
  /** Hit tolerance around cell right borders for direct border drag. Default: `6`. */
  borderHitWidthPx?: number;
  /** Optional scope identifier (e.g. noteId) to namespace cached column widths. */
  scopeId?: string;
  /** Custom `localStorage` key or `false` to keep column width cache memory-only. */
  storageKey?: string | false;
  /** Automatically escape raw `|` / `\|` inside `math_inline` nodes within tables. Default: `true`. */
  protectMathPipesInCells?: boolean;
  /** Sync ProseMirror cell `colwidth` attributes when supported by schema. Default: `true`. */
  syncProseColwidthAttr?: boolean;
}

export interface TableEnhancementsHostOptions extends TableEnhancementsOptions {
  isEditable?: () => boolean;
  withDomObserverMuted?: (fn: () => void) => void;
  onCommitColWidths?: (tableIndex: number, widths: ColumnWidthList) => void;
  onSafeDeleteSoleBodyRow?: (tableEl: HTMLTableElement) => boolean;
}

export interface TableEnhancementsController {
  syncNow: () => void;
  getWidthsForTable: (tableEl: HTMLTableElement, tableIndex?: number) => ColumnWidthList | null;
  destroy: (cleanupDom?: boolean) => void;
}

const memoryWidthCache = new Map<string, ColumnWidthList>();

function clampWidth(value: number, minPx: number, maxPx: number): number {
  return Math.round(Math.min(maxPx, Math.max(minPx, value)));
}

function sanitizeWidthList(
  widths: readonly (number | null | undefined)[],
  colCount: number,
  minPx: number,
  maxPx: number,
): ColumnWidthList | null {
  if (colCount <= 0) return null;
  const normalized: ColumnWidthList = Array.from({ length: colCount }, (_, idx) => {
    const raw = widths[idx];
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null;
    return clampWidth(raw, minPx, maxPx);
  });
  return normalized.some((v) => v !== null) ? normalized : null;
}

function readPersistedCacheMap(storageKey: string | false): Record<string, ColumnWidthList> {
  if (storageKey === false || typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, ColumnWidthList>;
  } catch {
    return {};
  }
}

function writePersistedCacheMap(
  storageKey: string | false,
  signature: string,
  widths: ColumnWidthList | null,
): void {
  if (widths) {
    memoryWidthCache.delete(signature);
    memoryWidthCache.set(signature, widths);
    while (memoryWidthCache.size > MAX_CACHED_TABLES) {
      const oldestKey = memoryWidthCache.keys().next().value;
      if (oldestKey === undefined) break;
      memoryWidthCache.delete(oldestKey);
    }
  } else {
    memoryWidthCache.delete(signature);
  }

  if (storageKey === false || typeof window === 'undefined') return;
  try {
    const existing = readPersistedCacheMap(storageKey);
    delete existing[signature];
    if (widths) {
      existing[signature] = widths;
    }
    const entries = Object.entries(existing);
    const trimmed = entries.slice(Math.max(0, entries.length - MAX_CACHED_TABLES));
    window.localStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(trimmed)));
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

export function clearTableEnhancementsWidthCache(storageKey: string | false = STORAGE_KEY_DEFAULT): void {
  memoryWidthCache.clear();
  if (storageKey === false || typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(storageKey);
  } catch {
    // Ignore storage errors.
  }
}

/**
 * Computes a deterministic cache signature for a table based on column count and header labels.
 */
export function computeTableSignature(
  tableEl: HTMLTableElement,
  tableIndex = 0,
  scopeId = 'global',
): string {
  const firstRow = tableEl.querySelector('tr');
  const cells = firstRow ? Array.from(firstRow.children) : [];
  const colCount = cells.length;
  const headerFingerprint = cells
    .map((cell) => (cell.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 24))
    .join('|');
  const nonEmptyHeaders = headerFingerprint.replace(/\|/g, '').length > 0;
  const keyBody = nonEmptyHeaders ? `${colCount}:${headerFingerprint}` : `${colCount}:idx-${tableIndex}`;
  return `${scopeId}::${keyBody}`;
}

/**
 * Escapes raw `|` and `\|` inside a LaTeX math expression so GFM table serialization
 * never splits table cells or unescapes norm bars (`\|` -> `\Vert`, `|` -> `\vert`).
 */
export function escapeTableMathLatex(latex: string): string {
  if (!latex || !latex.includes('|')) return latex;

  let out = '';
  for (let i = 0; i < latex.length; i += 1) {
    const ch = latex[i]!;
    if (ch === '\\') {
      const next = latex[i + 1];
      if (next === '\\') {
        out += '\\\\';
        i += 1;
        continue;
      }
      if (next === '|') {
        const after = latex[i + 2] ?? '';
        out += /[A-Za-z]/.test(after) ? '\\Vert ' : '\\Vert';
        i += 1;
        continue;
      }
      if (next && /[A-Za-z]/.test(next)) {
        let end = i + 1;
        while (end < latex.length && /[A-Za-z]/.test(latex[end]!)) {
          end += 1;
        }
        out += latex.slice(i, end);
        i = end - 1;
        continue;
      }
      if (next !== undefined) {
        out += ch + next;
        i += 1;
        continue;
      }
      out += ch;
      continue;
    }

    if (ch === '|') {
      const after = latex[i + 1] ?? '';
      out += /[A-Za-z]/.test(after) ? '\\vert ' : '\\vert';
      continue;
    }

    out += ch;
  }

  return out;
}

function sanitizeTableMarkdownLine(line: string): string {
  if (!line.includes('$') || !line.includes('|')) return line;
  const trimmed = line.trim();
  if (!trimmed.startsWith('|') && (trimmed.match(/\|/g)?.length ?? 0) < 2) {
    return line;
  }

  let out = '';
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === '`') {
      let tickCount = 1;
      while (line[i + tickCount] === '`') tickCount += 1;
      const fence = '`'.repeat(tickCount);
      const closeIdx = line.indexOf(fence, i + tickCount);
      if (closeIdx < 0) {
        out += line.slice(i);
        break;
      }
      out += line.slice(i, closeIdx + tickCount);
      i = closeIdx + tickCount;
      continue;
    }

    if (ch === '\\' && i + 1 < line.length) {
      out += line.slice(i, i + 2);
      i += 2;
      continue;
    }

    if (ch === '$') {
      const isDouble = line[i + 1] === '$';
      const delim = isDouble ? '$$' : '$';
      const startContent = i + delim.length;
      let searchFrom = startContent;
      let closeIdx = -1;
      while (searchFrom < line.length) {
        const candidate = line.indexOf(delim, searchFrom);
        if (candidate < 0) break;
        if (line[candidate - 1] !== '\\') {
          closeIdx = candidate;
          break;
        }
        searchFrom = candidate + 1;
      }
      if (closeIdx > startContent) {
        const inner = line.slice(startContent, closeIdx);
        out += `${delim}${escapeTableMathLatex(inner)}${delim}`;
        i = closeIdx + delim.length;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Pure Markdown sanitizer that protects inline math expressions inside GFM table rows
 * from being split by unescaped `|` delimiters.
 */
export function escapeUnescapedPipesInTableMath(markdown: string): string {
  if (!markdown || !markdown.includes('|') || !markdown.includes('$')) {
    return markdown;
  }

  const lineEnding = markdown.includes('\r\n') ? '\r\n' : '\n';
  const lines = markdown.split(/\r?\n/);
  let activeFence: string | null = null;
  let changed = false;

  const nextLines = lines.map((line) => {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!activeFence) {
        activeFence = marker[0]!.repeat(marker.length);
      } else if (line.trimStart().startsWith(activeFence)) {
        activeFence = null;
      }
      return line;
    }
    if (activeFence) return line;

    const updated = sanitizeTableMarkdownLine(line);
    if (updated !== line) changed = true;
    return updated;
  });

  return changed ? nextLines.join(lineEnding) : markdown;
}

/**
 * Checks whether a ProseMirror `table` node is empty or structurally degenerate
 * under Milkdown GFM's `table_header_row table_row+` contract.
 */
export function isDegenerateTableNode(node: ProseNode): boolean {
  if (node.type.name !== 'table') return false;
  if (node.childCount < 2) return true;
  const firstRow = node.firstChild;
  if (!firstRow || firstRow.childCount === 0) return true;
  for (let i = 0; i < node.childCount; i += 1) {
    if (node.child(i).childCount === 0) return true;
  }
  return false;
}

function findTableAncestorAtSelection(
  state: EditorState,
): { tableNode: ProseNode; tablePos: number } | null {
  const { selection } = state;
  if (selection instanceof NodeSelection && selection.node.type.name === 'table') {
    return { tableNode: selection.node, tablePos: selection.from };
  }
  const $pos = selection.$from;
  for (let d = $pos.depth; d >= 1; d -= 1) {
    const candidate = $pos.node(d);
    if (candidate.type.name === 'table') {
      return { tableNode: candidate, tablePos: $pos.before(d) };
    }
  }
  return null;
}

function replaceTableWithEmptyParagraph(
  state: EditorState,
  tablePos: number,
  tableNode: ProseNode,
): Transaction | null {
  const paragraphType = state.schema.nodes.paragraph;
  if (!paragraphType) return null;
  const paragraph = paragraphType.createAndFill();
  if (!paragraph) return null;

  const tr = state.tr.replaceWith(tablePos, tablePos + tableNode.nodeSize, paragraph);
  const targetPos = Math.min(tablePos + 1, tr.doc.content.size);
  tr.setSelection(TextSelection.near(tr.doc.resolve(targetPos), 1));
  return tr;
}

function createCleanBodyRowFromHeader(schema: Schema, headerRow: ProseNode): ProseNode | null {
  const rowType = schema.nodes.table_row;
  const cellType = schema.nodes.table_cell;
  if (!rowType || !cellType || headerRow.childCount === 0) return null;

  const cells: ProseNode[] = [];
  for (let i = 0; i < headerRow.childCount; i += 1) {
    const headerCell = headerRow.child(i);
    const cellAttrs: Record<string, unknown> = {};
    if ('alignment' in (cellType.spec.attrs ?? {})) {
      cellAttrs.alignment = headerCell.attrs?.alignment ?? 'left';
    }
    if ('colwidth' in (cellType.spec.attrs ?? {})) {
      cellAttrs.colwidth = headerCell.attrs?.colwidth ?? null;
    }
    const created = cellType.createAndFill(cellAttrs);
    if (!created) return null;
    cells.push(created);
  }
  return rowType.create(null, cells);
}

function isRowContentBlank(row: ProseNode): boolean {
  return row.textContent.trim().length === 0;
}

function handleSafeTableDeleteKey(view: EditorView, event: KeyboardEvent): boolean {
  if (isComposingKeyEvent(event)) return false;
  if (event.key !== 'Backspace' && event.key !== 'Delete') return false;

  const { state } = view;
  const { selection } = state;

  if (selection instanceof NodeSelection && selection.node.type.name === 'table') {
    const tr = replaceTableWithEmptyParagraph(state, selection.from, selection.node);
    if (!tr) return false;
    view.dispatch(tr.scrollIntoView());
    return true;
  }

  if (!(selection instanceof CellSelection)) return false;

  const found = findTableAncestorAtSelection(state);
  if (!found) return false;
  const { tableNode, tablePos } = found;

  const isFullTable = selection.isRowSelection() && selection.isColSelection();
  if (isFullTable) {
    const tr = replaceTableWithEmptyParagraph(state, tablePos, tableNode);
    if (!tr) return false;
    view.dispatch(tr.scrollIntoView());
    return true;
  }

  if (selection.isColSelection() && (tableNode.firstChild?.childCount ?? 0) <= 1) {
    const tr = replaceTableWithEmptyParagraph(state, tablePos, tableNode);
    if (!tr) return false;
    view.dispatch(tr.scrollIntoView());
    return true;
  }

  if (selection.isRowSelection()) {
    const selectedCellPositions = new Set<number>();
    selection.forEachCell((_cell, pos) => {
      selectedCellPositions.add(pos);
    });

    let remainingBodyRows = 0;
    let offset = tablePos + 1;
    for (let r = 0; r < tableNode.childCount; r += 1) {
      const row = tableNode.child(r);
      const firstCellPos = offset + 1;
      const rowSelected = row.childCount > 0 && selectedCellPositions.has(firstCellPos);
      if (r > 0 && !rowSelected) {
        remainingBodyRows += 1;
      }
      offset += row.nodeSize;
    }

    if (remainingBodyRows === 0) {
      const headerRow = tableNode.firstChild;
      if (!headerRow || isRowContentBlank(headerRow)) {
        const tr = replaceTableWithEmptyParagraph(state, tablePos, tableNode);
        if (!tr) return false;
        view.dispatch(tr.scrollIntoView());
        return true;
      }

      const cleanBodyRow = createCleanBodyRowFromHeader(state.schema, headerRow);
      if (!cleanBodyRow) return false;
      const bodyStart = tablePos + 1 + headerRow.nodeSize;
      const bodyEnd = tablePos + tableNode.nodeSize - 1;
      const tr = state.tr.replaceWith(bodyStart, bodyEnd, cleanBodyRow);
      tr.setSelection(TextSelection.near(tr.doc.resolve(bodyStart + 2), 1));
      view.dispatch(tr.scrollIntoView());
      return true;
    }
  }

  return false;
}

function collectContentTables(hostRoot: HTMLElement): HTMLTableElement[] {
  const all = Array.from(hostRoot.querySelectorAll<HTMLTableElement>('table'));
  return all.filter((table) => !table.closest('.drag-preview'));
}

function readHeaderCells(tableEl: HTMLTableElement): HTMLElement[] {
  const firstRow = tableEl.querySelector('tr');
  if (!firstRow) return [];
  return Array.from(firstRow.children).filter(
    (el): el is HTMLElement => el instanceof HTMLElement && (el.tagName === 'TH' || el.tagName === 'TD'),
  );
}

function readWidthsFromDomOrAttrs(
  cells: readonly HTMLElement[],
  minPx: number,
  maxPx: number,
): ColumnWidthList | null {
  const raw = cells.map((cell) => {
    const attr = cell.getAttribute('colwidth') ?? cell.dataset.colwidth;
    if (!attr) return null;
    const firstNum = Number(attr.split(',')[0]);
    return Number.isFinite(firstNum) && firstNum > 0 ? firstNum : null;
  });
  return sanitizeWidthList(raw, cells.length, minPx, maxPx);
}

function measureCurrentColumnWidths(
  cells: readonly HTMLElement[],
  cached: ColumnWidthList | null,
  fallbackPx: number,
): number[] {
  return cells.map((cell, idx) => {
    const cachedVal = cached?.[idx];
    if (typeof cachedVal === 'number' && cachedVal > 0) return cachedVal;
    const rectWidth = cell.getBoundingClientRect().width || cell.offsetWidth;
    if (rectWidth > 0) return Math.round(rectWidth);
    return fallbackPx;
  });
}

function findDirectColgroup(tableEl: HTMLTableElement): HTMLTableColElement | null {
  for (let i = 0; i < tableEl.children.length; i += 1) {
    const child = tableEl.children[i];
    if (
      child instanceof HTMLElement &&
      child.tagName === 'COLGROUP' &&
      child.getAttribute(COLGROUP_ATTR) === 'true'
    ) {
      return child as HTMLTableColElement;
    }
  }
  return null;
}

function findDirectTableInShell(shell: Element | null): HTMLTableElement | null {
  if (!shell) return null;
  for (let i = 0; i < shell.children.length; i += 1) {
    const child = shell.children[i];
    if (child instanceof HTMLTableElement) {
      return child;
    }
  }
  return null;
}

function syncColgroupAndCssVars(
  tableEl: HTMLTableElement,
  colCount: number,
  widths: ColumnWidthList | null,
  fallbackPx: number,
): void {
  const doc = tableEl.ownerDocument;
  let colgroup = findDirectColgroup(tableEl);

  if (!widths || colCount <= 0) {
    if (colgroup) colgroup.remove();
    delete tableEl.dataset.dsHasColWidths;
    tableEl.style.removeProperty('--ds-table-total-width');
    for (let i = 0; i < Math.max(colCount, 12); i += 1) {
      tableEl.style.removeProperty(`--ds-table-col-${i}-width`);
    }
    return;
  }

  if (!colgroup) {
    colgroup = doc.createElement('colgroup');
    colgroup.setAttribute(COLGROUP_ATTR, 'true');
    tableEl.insertBefore(colgroup, tableEl.firstChild);
  }

  while (colgroup.children.length > colCount) {
    colgroup.lastElementChild?.remove();
  }
  while (colgroup.children.length < colCount) {
    colgroup.appendChild(doc.createElement('col'));
  }

  let totalPx = 0;
  for (let i = 0; i < colCount; i += 1) {
    const colEl = colgroup.children[i] as HTMLElement;
    const w = widths[i];
    if (typeof w === 'number' && w > 0) {
      const cssVal = `${w}px`;
      if (colEl.style.width !== cssVal) colEl.style.width = cssVal;
      tableEl.style.setProperty(`--ds-table-col-${i}-width`, cssVal);
      totalPx += w;
    } else {
      if (colEl.style.width !== '') colEl.style.width = '';
      tableEl.style.removeProperty(`--ds-table-col-${i}-width`);
      totalPx += fallbackPx;
    }
  }

  tableEl.dataset.dsHasColWidths = 'true';
  tableEl.style.setProperty('--ds-table-total-width', `${totalPx}px`);
}

const railToTableMap = new WeakMap<HTMLElement, HTMLTableElement>();
const tableToRailMap = new WeakMap<HTMLTableElement, HTMLDivElement>();

function isEditableProseMirrorRoot(el: Element): boolean {
  return (
    el.classList.contains('ProseMirror') ||
    el.getAttribute('contenteditable') === 'true'
  );
}

function resolveRailContainer(tableEl: HTMLTableElement, hostRoot: HTMLElement): HTMLElement | null {
  const parent = tableEl.parentElement;
  if (!parent) return null;
  if (!isEditableProseMirrorRoot(parent)) {
    return parent;
  }
  return !isEditableProseMirrorRoot(hostRoot) ? hostRoot : null;
}

function syncResizeRailHandles(
  tableEl: HTMLTableElement,
  hostRoot: HTMLElement,
  cells: readonly HTMLElement[],
  measuredWidths: readonly number[],
  editable: boolean,
): HTMLElement | null {
  const shell = resolveRailContainer(tableEl, hostRoot);
  let rail = tableToRailMap.get(tableEl) ?? null;
  if (rail && rail.parentElement !== shell) {
    rail.remove();
    rail = null;
  }

  if (!shell || !editable || cells.length === 0) {
    rail?.remove();
    tableToRailMap.delete(tableEl);
    return null;
  }

  shell.classList.add(SCROLL_SHELL_CLASS);

  const doc = tableEl.ownerDocument;
  if (!rail) {
    rail = doc.createElement('div');
    rail.className = RESIZE_RAIL_CLASS;
    rail.setAttribute('contenteditable', 'false');
    shell.appendChild(rail);
    tableToRailMap.set(tableEl, rail);
  }
  railToTableMap.set(rail, tableEl);

  while (rail.children.length > cells.length) {
    rail.lastElementChild?.remove();
  }
  while (rail.children.length < cells.length) {
    const grip = doc.createElement('div');
    grip.className = COL_RESIZER_CLASS;
    grip.setAttribute('role', 'separator');
    grip.setAttribute('aria-orientation', 'vertical');
    grip.setAttribute('tabindex', '-1');
    rail.appendChild(grip);
  }

  const shellRect = shell.getBoundingClientRect();
  let cumulativeLeft = tableEl.offsetLeft || 0;

  for (let i = 0; i < cells.length; i += 1) {
    const grip = rail.children[i] as HTMLDivElement;
    grip.dataset.colIndex = String(i);
    grip.setAttribute('aria-label', `Column ${i + 1} width handle`);

    const cellRect = cells[i]!.getBoundingClientRect();
    let edgeLeft: number;
    if (cellRect.width > 0 && shellRect.width > 0) {
      edgeLeft = cellRect.right - shellRect.left + shell.scrollLeft;
    } else {
      cumulativeLeft += measuredWidths[i] ?? DEFAULT_FALLBACK_COL_WIDTH;
      edgeLeft = cumulativeLeft;
    }
    grip.style.left = `${Math.round(edgeLeft)}px`;
  }

  return rail;
}

/**
 * Attaches safe column drag-resizing, CSS variable sync, and persistent column width cache
 * to a container hosting GFM / Milkdown tables.
 */
export function attachTableEnhancementsHost(
  hostRoot: HTMLElement,
  options: TableEnhancementsHostOptions = {},
): TableEnhancementsController {
  const minPx = options.minColWidthPx ?? DEFAULT_MIN_COL_WIDTH;
  const maxPx = options.maxColWidthPx ?? DEFAULT_MAX_COL_WIDTH;
  const fallbackPx = options.defaultColWidthPx ?? DEFAULT_FALLBACK_COL_WIDTH;
  const borderHitPx = options.borderHitWidthPx ?? DEFAULT_BORDER_HIT_PX;
  const scopeId = options.scopeId ?? 'global';
  const storageKey = options.storageKey === undefined ? STORAGE_KEY_DEFAULT : options.storageKey;
  const isEditable = options.isEditable ?? (() => true);

  let isSyncing = false;
  let observer: MutationObserver | null = null;
  let activeDragCleanup: (() => void) | null = null;
  const trackedTables = new Set<HTMLTableElement>();

  const withObserverMuted = (fn: () => void): void => {
    if (isSyncing) return;
    isSyncing = true;
    try {
      if (options.withDomObserverMuted) {
        options.withDomObserverMuted(fn);
      } else {
        fn();
      }
    } finally {
      observer?.takeRecords();
      isSyncing = false;
    }
  };

  const lookupCachedWidths = (
    tableEl: HTMLTableElement,
    tableIndex: number,
    cells: readonly HTMLElement[],
  ): ColumnWidthList | null => {
    const sig = computeTableSignature(tableEl, tableIndex, scopeId);
    const inMem = memoryWidthCache.get(sig);
    if (inMem) {
      return sanitizeWidthList(inMem, cells.length, minPx, maxPx);
    }
    const persisted = readPersistedCacheMap(storageKey)[sig];
    if (persisted) {
      const valid = sanitizeWidthList(persisted, cells.length, minPx, maxPx);
      if (valid) memoryWidthCache.set(sig, valid);
      return valid;
    }
    return readWidthsFromDomOrAttrs(cells, minPx, maxPx);
  };

  const syncTableAt = (tableEl: HTMLTableElement, tableIndex: number): void => {
    trackedTables.add(tableEl);
    const cells = readHeaderCells(tableEl);
    if (cells.length === 0) {
      syncColgroupAndCssVars(tableEl, 0, null, fallbackPx);
      syncResizeRailHandles(tableEl, hostRoot, [], [], false);
      return;
    }

    const widths = lookupCachedWidths(tableEl, tableIndex, cells);
    syncColgroupAndCssVars(tableEl, cells.length, widths, fallbackPx);
    const measured = measureCurrentColumnWidths(cells, widths, fallbackPx);
    syncResizeRailHandles(tableEl, hostRoot, cells, measured, isEditable());
  };

  const syncNow = (): void => {
    withObserverMuted(() => {
      const tables = collectContentTables(hostRoot);
      tables.forEach((tableEl, idx) => {
        syncTableAt(tableEl, idx);
      });
    });
  };

  const commitColumnWidths = (
    tableEl: HTMLTableElement,
    tableIndex: number,
    cells: readonly HTMLElement[],
    nextWidths: ColumnWidthList | null,
  ): void => {
    const normalized = nextWidths
      ? sanitizeWidthList(nextWidths, cells.length, minPx, maxPx)
      : null;
    const sig = computeTableSignature(tableEl, tableIndex, scopeId);
    writePersistedCacheMap(storageKey, sig, normalized);

    withObserverMuted(() => {
      syncColgroupAndCssVars(tableEl, cells.length, normalized, fallbackPx);
      const measured = measureCurrentColumnWidths(cells, normalized, fallbackPx);
      syncResizeRailHandles(tableEl, hostRoot, cells, measured, isEditable());
    });

    options.onCommitColWidths?.(
      tableIndex,
      normalized ?? Array.from({ length: cells.length }, () => null),
    );
  };

  const startResizeDrag = (
    event: PointerEvent | MouseEvent,
    tableEl: HTMLTableElement,
    tableIndex: number,
    colIndex: number,
    gripEl?: HTMLElement | null,
  ): void => {
    const cells = readHeaderCells(tableEl);
    if (colIndex < 0 || colIndex >= cells.length) return;

    event.preventDefault();
    event.stopPropagation();

    const existing = lookupCachedWidths(tableEl, tableIndex, cells);
    const measured = measureCurrentColumnWidths(cells, existing, fallbackPx);
    const workingWidths: ColumnWidthList = existing
      ? [...existing]
      : Array.from({ length: cells.length }, () => null);
    const startX = event.clientX;
    const startWidth = measured[colIndex] ?? fallbackPx;
    workingWidths[colIndex] = startWidth;

    const doc = hostRoot.ownerDocument;
    const win = doc.defaultView ?? window;
    hostRoot.classList.add(RESIZING_ACTIVE_CLASS);
    if (gripEl) gripEl.dataset.dragging = 'true';

    const applyLive = (clientX: number): void => {
      const delta = clientX - startX;
      workingWidths[colIndex] = clampWidth(startWidth + delta, minPx, maxPx);
      withObserverMuted(() => {
        syncColgroupAndCssVars(tableEl, cells.length, workingWidths, fallbackPx);
        const liveMeasured = measureCurrentColumnWidths(cells, workingWidths, fallbackPx);
        syncResizeRailHandles(tableEl, hostRoot, cells, liveMeasured, true);
      });
    };

    const onMove = (moveEv: PointerEvent | MouseEvent): void => {
      applyLive(moveEv.clientX);
    };

    const finish = (endEv?: PointerEvent | MouseEvent): void => {
      win.removeEventListener('pointermove', onMove as EventListener);
      win.removeEventListener('mousemove', onMove as EventListener);
      win.removeEventListener('pointerup', finish as EventListener);
      win.removeEventListener('mouseup', finish as EventListener);
      win.removeEventListener('pointercancel', finish as EventListener);
      hostRoot.classList.remove(RESIZING_ACTIVE_CLASS);
      if (gripEl) delete gripEl.dataset.dragging;
      activeDragCleanup = null;

      if (endEv && typeof endEv.clientX === 'number') {
        const delta = endEv.clientX - startX;
        workingWidths[colIndex] = clampWidth(startWidth + delta, minPx, maxPx);
      }
      commitColumnWidths(tableEl, tableIndex, cells, workingWidths);
    };

    activeDragCleanup?.();
    activeDragCleanup = () => finish();

    win.addEventListener('pointermove', onMove as EventListener);
    win.addEventListener('mousemove', onMove as EventListener);
    win.addEventListener('pointerup', finish as EventListener);
    win.addEventListener('mouseup', finish as EventListener);
    win.addEventListener('pointercancel', finish as EventListener);
  };

  const resolveResizeTargetFromEvent = (
    event: MouseEvent | PointerEvent,
  ): {
    tableEl: HTMLTableElement;
    tableIndex: number;
    colIndex: number;
    gripEl: HTMLElement | null;
  } | null => {
    if (!(event.target instanceof Element)) return null;
    if (event.target.closest('button, .cell-handle, .add-button')) return null;

    const grip = event.target.closest<HTMLElement>(`.${COL_RESIZER_CLASS}`);
    if (grip) {
      const rail = grip.closest<HTMLElement>(`.${RESIZE_RAIL_CLASS}`);
      const tableEl = (rail && railToTableMap.get(rail)) ?? findDirectTableInShell(grip.closest(`.${SCROLL_SHELL_CLASS}`));
      if (!tableEl) return null;
      const tables = collectContentTables(hostRoot);
      const tableIndex = Math.max(0, tables.indexOf(tableEl));
      const colIndex = Number(grip.dataset.colIndex ?? -1);
      if (!Number.isInteger(colIndex) || colIndex < 0) return null;
      return { tableEl, tableIndex, colIndex, gripEl: grip };
    }

    const cellEl = event.target.closest<HTMLElement>('th, td');
    if (!cellEl) return null;
    const tableEl = cellEl.closest('table');
    if (!tableEl || tableEl.closest('.drag-preview') || !hostRoot.contains(tableEl)) return null;

    const rect = cellEl.getBoundingClientRect();
    if (rect.width <= 0) return null;
    const rowEl = cellEl.parentElement;
    if (!rowEl) return null;
    const colCells = Array.from(rowEl.children);
    const cellIdx = colCells.indexOf(cellEl);
    if (cellIdx < 0) return null;

    let resolvedCol = -1;
    if (Math.abs(rect.right - event.clientX) <= borderHitPx) {
      resolvedCol = cellIdx;
    } else if (cellIdx > 0 && Math.abs(event.clientX - rect.left) <= borderHitPx) {
      resolvedCol = cellIdx - 1;
    }
    if (resolvedCol < 0) return null;

    const tables = collectContentTables(hostRoot);
    const tableIndex = Math.max(0, tables.indexOf(tableEl));
    const rail = tableToRailMap.get(tableEl);
    const gripEl =
      rail?.querySelector<HTMLElement>(`.${COL_RESIZER_CLASS}[data-col-index="${resolvedCol}"]`) ??
      null;

    return { tableEl, tableIndex, colIndex: resolvedCol, gripEl };
  };

  const onPointerOrMouseDownCapture = (event: PointerEvent | MouseEvent): void => {
    if (!isEditable()) return;
    if ('button' in event && event.button !== 0) return;

    if (event.target instanceof Element && options.onSafeDeleteSoleBodyRow) {
      const rowDeleteBtn = event.target.closest(
        '.milkdown-table-block .cell-handle[data-role="row-drag-handle"] .button-group button',
      );
      if (rowDeleteBtn) {
        const block = rowDeleteBtn.closest('.milkdown-table-block');
        const tableEl = block?.querySelector<HTMLTableElement>('table.children, table');
        const rowCount = tableEl ? tableEl.querySelectorAll('tr').length : 0;
        if (tableEl && rowCount <= 2) {
          if (options.onSafeDeleteSoleBodyRow(tableEl)) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
        }
      }
    }

    const hit = resolveResizeTargetFromEvent(event);
    if (!hit) return;
    startResizeDrag(event, hit.tableEl, hit.tableIndex, hit.colIndex, hit.gripEl);
  };

  const onDblClickCapture = (event: MouseEvent): void => {
    if (!isEditable()) return;
    const hit = resolveResizeTargetFromEvent(event);
    if (!hit) return;
    event.preventDefault();
    event.stopPropagation();

    const cells = readHeaderCells(hit.tableEl);
    const existing = lookupCachedWidths(hit.tableEl, hit.tableIndex, cells);
    if (!existing) return;
    const next: ColumnWidthList = [...existing];
    next[hit.colIndex] = null;
    commitColumnWidths(hit.tableEl, hit.tableIndex, cells, next);
  };

  const onKeyDownCapture = (event: KeyboardEvent): void => {
    if (!isEditable() || isComposingKeyEvent(event)) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    if (!(event.target instanceof HTMLElement)) return;
    if (!event.target.classList.contains(COL_RESIZER_CLASS)) return;

    const rail = event.target.closest<HTMLElement>(`.${RESIZE_RAIL_CLASS}`);
    const tableEl = (rail && railToTableMap.get(rail)) ?? findDirectTableInShell(event.target.closest(`.${SCROLL_SHELL_CLASS}`));
    if (!tableEl) return;

    const colIndex = Number(event.target.dataset.colIndex ?? -1);
    const cells = readHeaderCells(tableEl);
    if (colIndex < 0 || colIndex >= cells.length) return;

    event.preventDefault();
    event.stopPropagation();

    const tables = collectContentTables(hostRoot);
    const tableIndex = Math.max(0, tables.indexOf(tableEl));
    const existing = lookupCachedWidths(tableEl, tableIndex, cells);
    const measured = measureCurrentColumnWidths(cells, existing, fallbackPx);
    const next: ColumnWidthList = existing
      ? [...existing]
      : Array.from({ length: cells.length }, () => null);
    const delta = event.key === 'ArrowRight' ? KEYBOARD_RESIZE_STEP_PX : -KEYBOARD_RESIZE_STEP_PX;
    next[colIndex] = clampWidth((measured[colIndex] ?? fallbackPx) + delta, minPx, maxPx);
    commitColumnWidths(tableEl, tableIndex, cells, next);
  };

  observer = new MutationObserver((mutations) => {
    if (isSyncing) return;
    let relevant = false;
    for (const m of mutations) {
      const targetEl = m.target instanceof HTMLElement ? m.target : m.target.parentElement;
      if (
        targetEl?.closest(`.${RESIZE_RAIL_CLASS}`) ||
        targetEl?.closest(`colgroup[${COLGROUP_ATTR}="true"]`)
      ) {
        continue;
      }
      relevant = true;
      break;
    }
    if (relevant) syncNow();
  });

  observer.observe(hostRoot, {
    childList: true,
    subtree: true,
  });

  hostRoot.addEventListener('pointerdown', onPointerOrMouseDownCapture, true);
  hostRoot.addEventListener('mousedown', onPointerOrMouseDownCapture, true);
  hostRoot.addEventListener('dblclick', onDblClickCapture, true);
  hostRoot.addEventListener('keydown', onKeyDownCapture, true);

  syncNow();

  return {
    syncNow,
    getWidthsForTable: (tableEl, tableIndex = 0) => {
      const cells = readHeaderCells(tableEl);
      return lookupCachedWidths(tableEl, tableIndex, cells);
    },
    destroy: (cleanupDom = true) => {
      activeDragCleanup?.();
      observer?.disconnect();
      hostRoot.removeEventListener('pointerdown', onPointerOrMouseDownCapture, true);
      hostRoot.removeEventListener('mousedown', onPointerOrMouseDownCapture, true);
      hostRoot.removeEventListener('dblclick', onDblClickCapture, true);
      hostRoot.removeEventListener('keydown', onKeyDownCapture, true);
      if (cleanupDom) {
        trackedTables.forEach((tableEl) => {
          findDirectColgroup(tableEl)?.remove();
          tableToRailMap.get(tableEl)?.remove();
          tableToRailMap.delete(tableEl);
          delete tableEl.dataset.dsHasColWidths;
        });
      }
      trackedTables.clear();
    },
  };
}

function findNthTableInDoc(
  doc: ProseNode,
  targetIndex: number,
): { node: ProseNode; pos: number } | null {
  let seen = 0;
  let result: { node: ProseNode; pos: number } | null = null;
  doc.descendants((node, pos) => {
    if (result) return false;
    if (node.type.name === 'table') {
      if (seen === targetIndex) {
        result = { node, pos };
        return false;
      }
      seen += 1;
      return false;
    }
    return true;
  });
  return result;
}

function syncProseTableColwidthAttrs(
  view: EditorView,
  tableIndex: number,
  widths: ColumnWidthList,
): void {
  const found = findNthTableInDoc(view.state.doc, tableIndex);
  if (!found) return;
  const { node: tableNode, pos: tablePos } = found;

  let tr: Transaction | null = null;
  let rowOffset = tablePos + 1;
  for (let r = 0; r < tableNode.childCount; r += 1) {
    const row = tableNode.child(r);
    let cellOffset = rowOffset + 1;
    for (let c = 0; c < row.childCount; c += 1) {
      const cell = row.child(c);
      if ('colwidth' in (cell.type.spec.attrs ?? {})) {
        const w = widths[c] ?? null;
        const nextColwidth = w ? [w] : null;
        const prevColwidth = Array.isArray(cell.attrs.colwidth) ? cell.attrs.colwidth : null;
        const same =
          (prevColwidth === null && nextColwidth === null) ||
          (prevColwidth !== null &&
            nextColwidth !== null &&
            prevColwidth.length === 1 &&
            prevColwidth[0] === nextColwidth[0]);
        if (!same) {
          if (!tr) tr = view.state.tr;
          tr.setNodeMarkup(cellOffset, undefined, {
            ...cell.attrs,
            colwidth: nextColwidth,
          });
        }
      }
      cellOffset += cell.nodeSize;
    }
    rowOffset += row.nodeSize;
  }

  if (tr && tr.docChanged) {
    tr.setMeta('addToHistory', false);
    view.dispatch(tr);
  }
}

/**
 * Raw ProseMirror `Plugin` factory for table column resizing, pipe escape & empty-table safety.
 */
export function createTableEnhancementsProsePlugin(
  options: TableEnhancementsOptions = {},
): Plugin {
  const protectMathPipes = options.protectMathPipesInCells ?? true;
  const syncColwidthAttr = options.syncProseColwidthAttr ?? true;

  return new Plugin({
    key: TABLE_ENHANCEMENTS_PLUGIN_KEY,
    props: {
      handleKeyDown(view, event) {
        return handleSafeTableDeleteKey(view, event);
      },
    },
    appendTransaction(transactions, _oldState, newState) {
      if (!transactions.some((t) => t.docChanged)) return null;

      let tr: Transaction | null = null;
      const degenerateTables: Array<{ pos: number; node: ProseNode }> = [];
      const mathUpdates: Array<{ pos: number; node: ProseNode; nextValue: string }> = [];

      newState.doc.descendants((node, pos) => {
        if (node.type.name !== 'table') return true;
        if (isDegenerateTableNode(node)) {
          degenerateTables.push({ pos, node });
          return false;
        }
        if (protectMathPipes) {
          node.descendants((child, relPos) => {
            if (child.type.name === 'math_inline' && typeof child.attrs?.value === 'string') {
              if (child.attrs.value.includes('|')) {
                const escaped = escapeTableMathLatex(child.attrs.value);
                if (escaped !== child.attrs.value) {
                  mathUpdates.push({
                    pos: pos + 1 + relPos,
                    node: child,
                    nextValue: escaped,
                  });
                }
              }
              return false;
            }
            return true;
          });
        }
        return false;
      });

      for (const item of mathUpdates) {
        if (!tr) tr = newState.tr;
        tr.setNodeMarkup(item.pos, undefined, {
          ...item.node.attrs,
          value: item.nextValue,
        });
      }

      if (degenerateTables.length > 0 && newState.schema.nodes.paragraph) {
        if (!tr) tr = newState.tr;
        for (let i = degenerateTables.length - 1; i >= 0; i -= 1) {
          const { pos, node } = degenerateTables[i]!;
          const paragraph = newState.schema.nodes.paragraph.createAndFill();
          if (!paragraph) continue;
          const mappedFrom = tr.mapping.map(pos);
          const mappedTo = tr.mapping.map(pos + node.nodeSize);
          tr.replaceWith(mappedFrom, mappedTo, paragraph);
        }
        const safePos = Math.min(
          tr.mapping.map(degenerateTables[0]!.pos) + 1,
          tr.doc.content.size,
        );
        tr.setSelection(TextSelection.near(tr.doc.resolve(safePos), 1));
      }

      return tr && tr.docChanged ? tr : null;
    },
    view(editorView) {
      const hostRoot = editorView.dom.parentElement ?? editorView.dom;
      const proseDomObserver = (
        editorView as unknown as {
          domObserver?: { stop?: () => void; start?: () => void };
        }
      ).domObserver;

      const controller = attachTableEnhancementsHost(hostRoot, {
        ...options,
        isEditable: () => editorView.editable,
        withDomObserverMuted: (fn) => {
          proseDomObserver?.stop?.();
          try {
            fn();
          } finally {
            proseDomObserver?.start?.();
          }
        },
        onCommitColWidths: (tableIndex, widths) => {
          if (syncColwidthAttr) {
            syncProseTableColwidthAttrs(editorView, tableIndex, widths);
          }
        },
        onSafeDeleteSoleBodyRow: (tableEl) => {
          const tables = collectContentTables(hostRoot);
          const tableIndex = tables.indexOf(tableEl);
          if (tableIndex < 0) return false;
          const found = findNthTableInDoc(editorView.state.doc, tableIndex);
          if (!found || found.node.childCount > 2) return false;
          const headerRow = found.node.firstChild;
          if (!headerRow || isRowContentBlank(headerRow)) {
            const tr = replaceTableWithEmptyParagraph(
              editorView.state,
              found.pos,
              found.node,
            );
            if (!tr) return false;
            editorView.dispatch(tr.scrollIntoView());
            return true;
          }
          const cleanRow = createCleanBodyRowFromHeader(editorView.state.schema, headerRow);
          if (!cleanRow) return false;
          const bodyStart = found.pos + 1 + headerRow.nodeSize;
          const bodyEnd = found.pos + found.node.nodeSize - 1;
          const tr = editorView.state.tr.replaceWith(bodyStart, bodyEnd, cleanRow);
          tr.setSelection(TextSelection.near(tr.doc.resolve(bodyStart + 2), 1));
          editorView.dispatch(tr.scrollIntoView());
          return true;
        },
      });

      return {
        update() {
          controller.syncNow();
        },
        destroy() {
          controller.destroy(false);
        },
      };
    },
  });
}

/**
 * Milkdown `$prose` plugin factory for GFM / Crepe table enhancements.
 */
export function createTableEnhancementsPlugin(options: TableEnhancementsOptions = {}) {
  return $prose(() => createTableEnhancementsProsePlugin(options));
}

export const tableEnhancementsPlugin = createTableEnhancementsPlugin();
