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

import i18next from 'i18next';
import type { Node as ProseNode } from '@milkdown/prose/model';
import {
  NodeSelection,
  Plugin,
  PluginKey,
  TextSelection,
  type EditorState,
  type Transaction,
} from '@milkdown/prose/state';
import { CellSelection, goToNextCell, isInTable, selectedRect } from '@milkdown/prose/tables';
import { Transform } from '@milkdown/prose/transform';
import type { EditorView } from '@milkdown/prose/view';
import { $prose } from '@milkdown/kit/utils';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { createCleanBodyRowFromHeader, deleteGfmRows } from './commands';
import { bindTableControls, labelTableControls } from './controls';
import { normalizeTableClipboardHTML, pasteIntoTable } from './paste';
import {
  escapeTableMathLatex,
  escapeUnescapedPipesInTableMath,
} from '../../crepeMarkdownSanitizer';
import './tableEnhancements.css';

export { escapeTableMathLatex, escapeUnescapedPipesInTableMath };

// A table block may be drawn by a Milkdown NodeView which reuses <table> even
// for a whole-document paste. Keep the document's own ID when present. In
// legacy notes map the first interior position through edits, never saving
// a synthetic identifier or changing the Markdown.
interface TableBlock {
  pos: number;
  blockId: string | null;
  owner: object;
  header: ProseNode | null;
}

function readTableBlocks(doc: ProseNode, previous: TableBlock[] = [], tr?: Transaction): TableBlock[] {
  const surviving = new Map<number, object>();
  if (tr) {
    for (const block of previous) {
      const mapped = tr.mapping.mapResult(block.pos + 1, -1);
      if (!mapped.deletedAcross) surviving.set(mapped.pos - 1, block.owner);
    }
  }
  const tables: TableBlock[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== 'table') return !node.isTextblock;
    tables.push({ pos, blockId: node.attrs.dsBlockId ?? null, owner: surviving.get(pos) ?? {}, header: node.firstChild });
    return false;
  });
  return tables;
}

export const TABLE_ENHANCEMENTS_PLUGIN_KEY = new PluginKey<TableBlock[]>('DS_TABLE_ENHANCEMENTS');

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
  getTableBlocks?: () => TableBlock[] | undefined;
  withDomObserverMuted?: (fn: () => void) => void;
  onCommitColWidths?: (tableIndex: number, widths: ColumnWidthList) => void;
  onExitResize?: () => void;
  onSafeDeleteSoleBodyRow?: (tableEl: HTMLTableElement) => boolean;
}

export interface TableEnhancementsController {
  syncNow: () => void;
  cancelResize: () => void;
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
    .map((cell) => (cell.textContent ?? '').trim().replace(/\s+/g, ' ').replace(/[\\|]/g, '\\$&'))
    .join('|');
  const nonEmptyHeaders = headerFingerprint.replace(/\|/g, '').length > 0;
  const keyBody = nonEmptyHeaders ? `${colCount}:${headerFingerprint}` : `${colCount}:idx-${tableIndex}`;
  return `${scopeId}::${keyBody}`;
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

// The parser represents a header-only GFM table with a zero-cell body row.
// Make that row editable before history captures the initial selection. If
// deferred to the first edit, fixTables repairs it again on every undo.
export function prepareInitialTableRows(doc: ProseNode): ProseNode {
  const transform = new Transform(doc);
  doc.descendants((node, pos) => {
    if (node.type.name !== 'table') return !node.isTextblock;
    if (node.childCount === 2 && !node.lastChild!.childCount) {
      const header = node.firstChild!;
      const row = createCleanBodyRowFromHeader(doc.type.schema, header);
      if (row) transform.insert(transform.mapping.map(pos + header.nodeSize + 2), row.content);
    }
    return false;
  });
  return transform.doc;
}

function isRowContentBlank(row: ProseNode): boolean {
  // Image, formula and wiki-link atoms can have no textContent.
  return row.textBetween(0, row.content.size, '', '\uFFFC').trim().length === 0;
}

function handleSafeTableDelete(view: EditorView): boolean {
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
    const rect = selectedRect(state);
    if (rect.top === 1 && rect.bottom === rect.map.height) {
      const header = tableNode.firstChild;
      if (header && !isRowContentBlank(header)) return deleteGfmRows(state, view.dispatch);
      const tr = replaceTableWithEmptyParagraph(state, tablePos, tableNode);
      if (!tr) return false;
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
    const rectWidth = cell.offsetWidth || cell.getBoundingClientRect().width;
    if (rectWidth > 0) return Math.round(rectWidth);
    const cachedVal = cached?.[idx];
    if (typeof cachedVal === 'number' && cachedVal > 0) return cachedVal;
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
    tableEl.style.removeProperty('--ds-table-min-width');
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
    tableEl.style.removeProperty(`--ds-table-col-${colgroup.children.length}-width`);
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
  // Only automatic columns should absorb extra space in a wide editor.
  tableEl.style.setProperty('--ds-table-min-width', widths.every(w => w != null) ? '0' : '100%');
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
  minPx = DEFAULT_MIN_COL_WIDTH,
  maxPx = DEFAULT_MAX_COL_WIDTH,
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
    grip.tabIndex = 0;
    rail.appendChild(grip);
  }

  const shellRect = shell.getBoundingClientRect();
  let cumulativeLeft = tableEl.offsetLeft || 0;

  for (let i = 0; i < cells.length; i += 1) {
    const grip = rail.children[i] as HTMLDivElement;
    grip.dataset.colIndex = String(i);
    const cellRect = cells[i]!.getBoundingClientRect();
    const width = clampWidth(measuredWidths[i] ?? cellRect.width, minPx, maxPx);
    const column = i + 1;
    grip.setAttribute('aria-label', i18next.t('notes:editor.table.column_width', {
      column, defaultValue: '第 {{column}} 列宽度',
    }) || `第 ${column} 列宽度`);
    grip.setAttribute('aria-valuemin', String(minPx));
    grip.setAttribute('aria-valuemax', String(maxPx));
    grip.setAttribute('aria-valuenow', String(width));
    grip.setAttribute('aria-valuetext', i18next.t('notes:editor.table.width_pixels', {
      width, defaultValue: '{{width}} 像素',
    }) || `${width} 像素`);
    grip.setAttribute('aria-keyshortcuts', 'ArrowLeft ArrowRight Shift+ArrowLeft Shift+ArrowRight Home End');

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
  let activePointerDrag = false;
  let suppressCompatMouseUntil = 0;
  const trackedTables = new Set<HTMLTableElement>();
  const tableKeys = new WeakMap<HTMLTableElement, string | null>();
  const tableBlocks = new WeakMap<HTMLTableElement, TableBlock>();
  const localWidths = new WeakMap<HTMLTableElement, ColumnWidthList | null>();
  // Keep a removed column's cached width only while history retains its cell.
  const widthsByCell = new WeakMap<ProseNode, number | null>();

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
    _tableIndex: number,
    cells: readonly HTMLElement[],
  ): ColumnWidthList | null => {
    const sig = tableKeys.get(tableEl);
    if (!sig) {
      const widths = localWidths.get(tableEl);
      if (widths !== undefined) return widths && sanitizeWidthList(widths, cells.length, minPx, maxPx);
      return readWidthsFromDomOrAttrs(cells, minPx, maxPx);
    }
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

  // Container changes can move column edges without a document transaction.
  // Update only the overlay here, never reapply cached widths during a drag.
  const resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(entries => {
    withObserverMuted(() => {
      for (const { target } of entries) {
        if (!(target instanceof HTMLTableElement) || !trackedTables.has(target)) continue;
        const cells = readHeaderCells(target);
        const measured = measureCurrentColumnWidths(cells, localWidths.get(target) ?? null, fallbackPx);
        syncResizeRailHandles(target, hostRoot, cells, measured, isEditable(), minPx, maxPx);
      }
    });
  });

  const syncTableAt = (tableEl: HTMLTableElement, tableIndex: number): void => {
    if (!trackedTables.has(tableEl)) resizeObserver?.observe(tableEl);
    trackedTables.add(tableEl);
    labelTableControls(tableEl);
    const cells = readHeaderCells(tableEl);
    if (cells.length === 0) {
      syncColgroupAndCssVars(tableEl, 0, null, fallbackPx);
      syncResizeRailHandles(tableEl, hostRoot, [], [], false);
      return;
    }

    const widths = lookupCachedWidths(tableEl, tableIndex, cells);
    if (widths && tableKeys.get(tableEl)) localWidths.set(tableEl, widths);
    syncColgroupAndCssVars(tableEl, cells.length, widths, fallbackPx);
    const measured = measureCurrentColumnWidths(cells, widths, fallbackPx);
    syncResizeRailHandles(tableEl, hostRoot, cells, measured, isEditable(), minPx, maxPx);
  };

  const syncNow = (): void => {
    withObserverMuted(() => {
      const tables = collectContentTables(hostRoot);
      // Never infer identity from document order. If two tables share a fallback
      // key, keep each width on its DOM node even after one table is removed.
      const counts = new Map<string, number>();
      const blocks = options.getTableBlocks?.();
      const owners = new Set(blocks?.map(block => block.owner));
      const keys = tables.map((table, index) => {
        const blockId = blocks?.[index]?.blockId ?? table.dataset.dsBlockId;
        const key = blockId ? `${scopeId}::block:${blockId}` : computeTableSignature(table, 0, scopeId);
        counts.set(key, (counts.get(key) ?? 0) + 1);
        return key;
      });
      // Once the last matching table leaves a live document, its headers no
      // longer identify a table. Closing the editor still preserves widths.
      for (const previous of trackedTables) {
        const block = tableBlocks.get(previous);
        const replaced = block ? !owners.has(block.owner) : !hostRoot.contains(previous);
        if (!replaced && hostRoot.contains(previous)) continue;
        trackedTables.delete(previous);
        resizeObserver?.unobserve(previous);
        if (!hostRoot.contains(previous)) {
          tableToRailMap.get(previous)?.remove();
          tableToRailMap.delete(previous);
        }
        const key = tableKeys.get(previous);
        if (key && !block?.blockId && !previous.dataset.dsBlockId && (replaced || !counts.has(key))
          && (memoryWidthCache.has(key) || readPersistedCacheMap(storageKey)[key])) {
          writePersistedCacheMap(storageKey, key, null);
        }
        tableKeys.delete(previous);
        tableBlocks.delete(previous);
        localWidths.delete(previous);
      }
      // 一旦同一键指向多张表，旧宽度即失去归属。仅保留节点自己的列宽，
      // 否则移走原表并重开笔记后，剩下的表会再次匹配旧缓存。
      tables.forEach((tableEl, idx) => {
        const key = keys[idx]!;
        const unique = counts.get(key) === 1;
        const previous = tableKeys.get(tableEl);
        const block = blocks?.[idx];
        const oldHeader = tableBlocks.get(tableEl)?.header;
        if (block) tableBlocks.set(tableEl, block);
        // Renaming a header in place does not replace the table. Transfer the
        // width only while both old and new unlabelled keys are unambiguous.
        if (previous && previous !== key && !block?.blockId && !tableEl.dataset.dsBlockId) {
          const widths = localWidths.get(tableEl);
          if (widths && !counts.has(previous)) {
            writePersistedCacheMap(storageKey, previous, null);
            if (unique) writePersistedCacheMap(storageKey, key, widths);
          }
        }
        if (!unique && previous !== null && (memoryWidthCache.has(key) || readPersistedCacheMap(storageKey)[key])) {
          writePersistedCacheMap(storageKey, key, null);
        }
        tableKeys.set(tableEl, unique && previous !== null ? key : null);
        // GFM insert/delete retains the header nodes of surviving columns.
        // A reopened Markdown table may only have cached widths, whereas
        // undo can restore a deleted cell with an explicit colwidth.
        if (oldHeader && block?.header && oldHeader.childCount !== block.header.childCount) {
          const oldWidths = localWidths.get(tableEl);
          oldHeader.forEach((cell, _offset, i) => widthsByCell.set(cell, oldWidths?.[i] ?? null));
          const current = new Set(block.header.content.content);
          const next = block.header.content.content.map((cell, i) => {
            if (cell.attrs.colwidth?.[0]) return cell.attrs.colwidth[0];
            if (widthsByCell.has(cell)) return widthsByCell.get(cell);
            // A paste can overwrite the header and append columns in one
            // transaction. Keep widths of overwritten, not displaced, cells.
            return current.has(oldHeader.content.content[i]) ? null : oldWidths?.[i];
          });
          const widths = sanitizeWidthList(next, next.length, minPx, maxPx);
          if (oldWidths || widths) {
            localWidths.set(tableEl, widths);
            if (tableKeys.get(tableEl)) writePersistedCacheMap(storageKey, key, widths);
          }
        }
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
    const sig = tableKeys.get(tableEl);
    localWidths.set(tableEl, normalized);
    if (sig) writePersistedCacheMap(storageKey, sig, normalized);

    withObserverMuted(() => {
      syncColgroupAndCssVars(tableEl, cells.length, normalized, fallbackPx);
      const measured = measureCurrentColumnWidths(cells, normalized, fallbackPx);
      syncResizeRailHandles(tableEl, hostRoot, cells, measured, isEditable(), minPx, maxPx);
    });

    options.onCommitColWidths?.(
      tableIndex,
      normalized ?? Array.from({ length: cells.length }, () => null),
    );
  };

  const startResizeDrag = (
    event: PointerEvent | MouseEvent,
    channel: 'pointer' | 'mouse',
    tableEl: HTMLTableElement,
    tableIndex: number,
    colIndex: number,
    gripEl?: HTMLElement | null,
  ): void => {
    const cells = readHeaderCells(tableEl);
    if (colIndex < 0 || colIndex >= cells.length) return;

    event.preventDefault();
    event.stopPropagation();

    activeDragCleanup?.();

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
    const captureTarget =
      gripEl ?? (event.target instanceof HTMLElement ? event.target : null);
    const capturedPointerId =
      channel === 'pointer' && 'pointerId' in event && typeof event.pointerId === 'number'
        ? event.pointerId
        : undefined;

    if (channel === 'pointer') {
      activePointerDrag = true;
      suppressCompatMouseUntil = Date.now() + 500;
      if (capturedPointerId !== undefined && captureTarget && typeof captureTarget.setPointerCapture === 'function') {
        try {
          captureTarget.setPointerCapture(capturedPointerId);
        } catch {
          // Ignore synthetic PointerEvent in headless DOM environments without active pointer table.
        }
      }
    }

    hostRoot.classList.add(RESIZING_ACTIVE_CLASS);
    if (gripEl) gripEl.dataset.dragging = 'true';

    let finished = false;

    const applyLive = (clientX: number): void => {
      const delta = clientX - startX;
      workingWidths[colIndex] = clampWidth(startWidth + delta, minPx, maxPx);
      withObserverMuted(() => {
        syncColgroupAndCssVars(tableEl, cells.length, workingWidths, fallbackPx);
        const liveMeasured = measureCurrentColumnWidths(cells, workingWidths, fallbackPx);
        syncResizeRailHandles(tableEl, hostRoot, cells, liveMeasured, true, minPx, maxPx);
      });
    };

    const onMove = (moveEv: PointerEvent | MouseEvent): void => {
      if (
        capturedPointerId !== undefined
        && 'pointerId' in moveEv
        && typeof moveEv.pointerId === 'number'
        && moveEv.pointerId !== capturedPointerId
      ) {
        return;
      }
      applyLive(moveEv.clientX);
    };

    const finish = (endEv?: PointerEvent | MouseEvent, cancelled = false): void => {
      if (finished) return;
      if (
        endEv
        && capturedPointerId !== undefined
        && 'pointerId' in endEv
        && typeof endEv.pointerId === 'number'
        && endEv.pointerId !== capturedPointerId
      ) {
        return;
      }
      finished = true;

      if (channel === 'pointer') {
        win.removeEventListener('pointermove', onMove as EventListener);
        win.removeEventListener('pointerup', finish as EventListener);
        win.removeEventListener('pointercancel', finish as EventListener);
        activePointerDrag = false;
        suppressCompatMouseUntil = Date.now() + 250;
        if (
          capturedPointerId !== undefined
          && captureTarget
          && typeof captureTarget.releasePointerCapture === 'function'
        ) {
          try {
            if (captureTarget.hasPointerCapture?.(capturedPointerId) ?? true) {
              captureTarget.releasePointerCapture(capturedPointerId);
            }
          } catch {
            // Ignore synthetic pointer release errors.
          }
        }
      } else {
        win.removeEventListener('mousemove', onMove as EventListener);
        win.removeEventListener('mouseup', finish as EventListener);
      }

      win.removeEventListener('blur', onWindowAbort);
      win.removeEventListener('keydown', onDragKey, true);
      doc.removeEventListener('focusin', onFocusChange, true);
      doc.removeEventListener('visibilitychange', onVisibilityChange);
      hostRoot.classList.remove(RESIZING_ACTIVE_CLASS);
      if (gripEl) delete gripEl.dataset.dragging;
      activeDragCleanup = null;

      if (cancelled || endEv?.type === 'pointercancel' || !isEditable()
        || collectContentTables(hostRoot)[tableIndex] !== tableEl) {
        syncNow();
        return;
      }
      if (endEv && typeof endEv.clientX === 'number') {
        const delta = endEv.clientX - startX;
        workingWidths[colIndex] = clampWidth(startWidth + delta, minPx, maxPx);
      }
      commitColumnWidths(tableEl, tableIndex, cells, workingWidths);
    };

    const onWindowAbort = (): void => {
      finish();
    };

    const cancel = (): void => finish(undefined, true);
    const onDragKey = (key: KeyboardEvent): void => {
      if (key.key !== 'Escape' || isComposingKeyEvent(key)) return;
      key.preventDefault();
      key.stopPropagation();
      cancel();
    };
    const onFocusChange = (event: FocusEvent): void => {
      if (event.target instanceof Node && !hostRoot.contains(event.target)) cancel();
    };

    const onVisibilityChange = (): void => {
      if (doc.visibilityState === 'hidden') {
        finish();
      }
    };

    activeDragCleanup = cancel;

    if (channel === 'pointer') {
      win.addEventListener('pointermove', onMove as EventListener);
      win.addEventListener('pointerup', finish as EventListener);
      win.addEventListener('pointercancel', finish as EventListener);
    } else {
      win.addEventListener('mousemove', onMove as EventListener);
      win.addEventListener('mouseup', finish as EventListener);
    }
    win.addEventListener('blur', onWindowAbort);
    win.addEventListener('keydown', onDragKey, true);
    doc.addEventListener('focusin', onFocusChange, true);
    doc.addEventListener('visibilitychange', onVisibilityChange);
  };

  const isTouchOrNarrowTableViewport = (event: MouseEvent | PointerEvent): boolean => {
    if ('pointerType' in event && event.pointerType === 'touch') {
      return true;
    }
    const win = hostRoot.ownerDocument.defaultView ?? (typeof window !== 'undefined' ? window : null);
    if (win && typeof win.matchMedia === 'function') {
      try {
        if (win.matchMedia('(pointer: coarse)').matches || win.matchMedia('(max-width: 767.98px)').matches) {
          return true;
        }
      } catch {
        // Ignore matchMedia shim limitations.
      }
    }
    return false;
  };

  const resolveResizeTargetFromEvent = (
    event: MouseEvent | PointerEvent,
  ): {
    tableEl: HTMLTableElement;
    tableIndex: number;
    colIndex: number;
    gripEl: HTMLElement | null;
  } | null => {
    if (isTouchOrNarrowTableViewport(event)) return null;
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

  const tryHandleSoleBodyRowDeleteButton = (event: PointerEvent | MouseEvent): boolean => {
    if (!(event.target instanceof Element) || !options.onSafeDeleteSoleBodyRow) return false;
    const rowDeleteBtn = event.target.closest(
      '.milkdown-table-block .cell-handle[data-role="row-drag-handle"] .button-group button',
    );
    if (!rowDeleteBtn) return false;
    const block = rowDeleteBtn.closest('.milkdown-table-block');
    // Crepe puts a hidden drag-preview table before the editable table.
    const tableEl = block instanceof HTMLElement ? collectContentTables(block)[0] : null;
    const rowCount = tableEl ? tableEl.querySelectorAll('tr').length : 0;
    if (tableEl && rowCount <= 2 && options.onSafeDeleteSoleBodyRow(tableEl)) {
      event.preventDefault();
      event.stopPropagation();
      return true;
    }
    return false;
  };

  const onPointerDownCapture = (event: PointerEvent): void => {
    if (!isEditable()) return;
    if ('button' in event && event.button !== 0) return;
    if (tryHandleSoleBodyRowDeleteButton(event)) return;

    const hit = resolveResizeTargetFromEvent(event);
    if (!hit) return;
    startResizeDrag(event, 'pointer', hit.tableEl, hit.tableIndex, hit.colIndex, hit.gripEl);
  };

  const onMouseDownCapture = (event: MouseEvent): void => {
    if (!isEditable()) return;
    if (activePointerDrag || Date.now() < suppressCompatMouseUntil) return;
    if ('button' in event && event.button !== 0) return;
    if (tryHandleSoleBodyRowDeleteButton(event)) return;

    const hit = resolveResizeTargetFromEvent(event);
    if (!hit) return;
    startResizeDrag(event, 'mouse', hit.tableEl, hit.tableIndex, hit.colIndex, hit.gripEl);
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
    if (!isEditable()) return;
    if (!(event.target instanceof HTMLElement)) return;
    if (!event.target.classList.contains(COL_RESIZER_CLASS)) return;
    // A focused separator must not invoke editing commands in the last cell.
    // Native Tab traversal and IME handling still run.
    event.stopPropagation();
    if (isComposingKeyEvent(event)) return;
    if (event.key === 'Escape' && options.onExitResize) {
      event.preventDefault();
      options.onExitResize();
      return;
    }
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;

    const rail = event.target.closest<HTMLElement>(`.${RESIZE_RAIL_CLASS}`);
    const tableEl = (rail && railToTableMap.get(rail)) ?? findDirectTableInShell(event.target.closest(`.${SCROLL_SHELL_CLASS}`));
    if (!tableEl) return;

    const colIndex = Number(event.target.dataset.colIndex ?? -1);
    const cells = readHeaderCells(tableEl);
    if (colIndex < 0 || colIndex >= cells.length) return;

    event.preventDefault();
    activeDragCleanup?.();
    const tables = collectContentTables(hostRoot);
    const tableIndex = Math.max(0, tables.indexOf(tableEl));
    const existing = lookupCachedWidths(tableEl, tableIndex, cells);
    const measured = measureCurrentColumnWidths(cells, existing, fallbackPx);
    const next: ColumnWidthList = existing
      ? [...existing]
      : Array.from({ length: cells.length }, () => null);
    const step = event.shiftKey ? 1 : KEYBOARD_RESIZE_STEP_PX;
    const delta = event.key === 'ArrowRight' ? step : -step;
    next[colIndex] = event.key === 'Home' ? minPx : event.key === 'End' ? maxPx
      : clampWidth((measured[colIndex] ?? fallbackPx) + delta, minPx, maxPx);
    commitColumnWidths(tableEl, tableIndex, cells, next);
    event.target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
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

  hostRoot.addEventListener('pointerdown', onPointerDownCapture, true);
  hostRoot.addEventListener('mousedown', onMouseDownCapture, true);
  hostRoot.addEventListener('dblclick', onDblClickCapture, true);
  hostRoot.addEventListener('keydown', onKeyDownCapture, true);
  i18next.on?.('languageChanged', syncNow);

  syncNow();

  return {
    syncNow,
    cancelResize: () => activeDragCleanup?.(),
    getWidthsForTable: (tableEl, tableIndex = 0) => {
      const cells = readHeaderCells(tableEl);
      return lookupCachedWidths(tableEl, tableIndex, cells);
    },
    destroy: (cleanupDom = true) => {
      activeDragCleanup?.();
      observer?.disconnect();
      resizeObserver?.disconnect();
      hostRoot.removeEventListener('pointerdown', onPointerDownCapture, true);
      hostRoot.removeEventListener('mousedown', onMouseDownCapture, true);
      hostRoot.removeEventListener('dblclick', onDblClickCapture, true);
      hostRoot.removeEventListener('keydown', onKeyDownCapture, true);
      i18next.off?.('languageChanged', syncNow);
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
  parseMarkdown?: (text: string) => ProseNode | null | undefined,
  completionKeys: readonly PluginKey[] = [],
): Plugin {
  const protectMathPipes = options.protectMathPipesInCells ?? true;
  const syncColwidthAttr = options.syncProseColwidthAttr ?? true;

  return new Plugin<TableBlock[]>({
    key: TABLE_ENHANCEMENTS_PLUGIN_KEY,
    state: {
      init: (_, state) => readTableBlocks(state.doc),
      apply: (tr, tables) => tr.docChanged ? readTableBlocks(tr.doc, tables, tr) : tables,
    },
    props: {
      transformPastedHTML: normalizeTableClipboardHTML,
      handlePaste(view, event, slice) {
        return pasteIntoTable(view, event, slice, parseMarkdown);
      },
      handleDOMEvents: {
        keydown(view, event) {
          if (!view.editable || !isInTable(view.state)) return false;
          // Skip editor shortcuts without preventing the browser's IME event.
          if (view.composing || isComposingKeyEvent(event)) return true;
          // At the last cell GFM declines Tab and Milkdown's indentation
          // fallback inserts spaces. Allow native focus traversal at that edge.
          const { selection } = view.state;
          if (event.key !== 'Tab' || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey
            || !(selection instanceof TextSelection) || !selection.$from.sameParent(selection.$to)
            || goToNextCell(1)(view.state)) return false;
          // Only an active completion in this editor may claim terminal Tab.
          // A pending search or another editor's listbox must not enable indent.
          for (const key of completionKeys) {
            const plugin = key.get(view.state);
            if (plugin?.props.handleKeyDown?.call(plugin, view, event)) break;
          }
          return true;
        },
      },
      handleKeyDown(view, event) {
        const { selection } = view.state;
        if (event.key === 'Escape' && selection instanceof CellSelection && view.editable
          && !view.composing && !isComposingKeyEvent(event)
          && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey) {
          const caret = TextSelection.near(view.state.doc.resolve(selection.$headCell.pos + 1));
          view.dispatch(view.state.tr.setSelection(caret).scrollIntoView());
          return true;
        }
        return (event.key === 'Backspace' || event.key === 'Delete')
          && view.editable && !view.composing && !isComposingKeyEvent(event) && handleSafeTableDelete(view);
      },
    },
    appendTransaction(transactions, _oldState, newState) {
      if (!transactions.some((t) => t.docChanged)) return null;

      let tr: Transaction | null = null;
      const degenerateTables: Array<{ pos: number; node: ProseNode }> = [];
      const emptyRows: Array<{ pos: number; header: ProseNode }> = [];
      const mathUpdates: Array<{ pos: number; node: ProseNode; nextValue: string }> = [];

      newState.doc.descendants((node, pos) => {
        if (node.type.name !== 'table') return true;
        if (isDegenerateTableNode(node)) {
          const header = node.firstChild;
          if (!header?.childCount || node.childCount < 2) {
            degenerateTables.push({ pos, node });
            return false;
          }
          // A valid header-only GFM table parses with a zero-cell body
          // row. Fill only that row, preserving the header and the caret.
          node.forEach((row, offset) => {
            if (!row.childCount) emptyRows.push({ pos: pos + offset + 2, header });
          });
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

      for (const { pos, header } of emptyRows) {
        const row = createCleanBodyRowFromHeader(newState.schema, header);
        if (!row) continue;
        if (!tr) tr = newState.tr;
        tr.insert(tr.mapping.map(pos), row.content);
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
        onExitResize: () => editorView.focus(),
        getTableBlocks: () => TABLE_ENHANCEMENTS_PLUGIN_KEY.getState(editorView.state),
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
      });
      const unbindControls = bindTableControls(editorView, () => handleSafeTableDelete(editorView));

      return {
        update(view, previous) {
          // A preview belongs to the document and column at pointerdown.
          // A replacement can reuse the same table DOM and numeric index.
          if (!view.editable || previous.doc !== view.state.doc) controller.cancelResize();
          controller.syncNow();
        },
        destroy() {
          unbindControls();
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
