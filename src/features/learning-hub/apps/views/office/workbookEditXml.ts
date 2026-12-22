import type JSZip from 'jszip';
import type { WorkbookCalculationEdit, WorkbookCalculationResult } from './workbookCalculation';

export class WorkbookEditError extends Error {
  constructor(public readonly code: 'protected' | 'group' | 'unsupported' | 'invalid') {
    super(code);
    this.name = 'WorkbookEditError';
  }
}

export function point(address: string) {
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(address);
  if (!match) throw new WorkbookEditError('invalid');
  const col = [...match[1]].reduce((value, letter) => value * 26 + letter.charCodeAt(0) - 64, 0);
  const row = Number(match[2]);
  if (row > 1048576 || col > 16384) throw new WorkbookEditError('invalid');
  return { row, col };
}

function range(ref: string) {
  const [a, b = a] = ref.replace(/\$/g, '').split(':');
  const start = point(a);
  const end = point(b);
  return {
    start, end,
    covers: ({ row, col }: ReturnType<typeof point>) =>
      row >= start.row && row <= end.row && col >= start.col && col <= end.col,
  };
}

function addressOf(row: number, col: number) {
  let letters = '';
  while (col > 0) {
    col--;
    letters = String.fromCharCode(65 + col % 26) + letters;
    col = Math.floor(col / 26);
  }
  return letters + row;
}

function expandDimension(head: string, edits: WorkbookCalculationEdit[]) {
  if (!edits.length) return head;
  return head.replace(/(<(?:[\w.-]+:)?dimension\b[^>]*?\sref\s*=\s*["'])([^"']+)/,
    (_, opening, ref) => {
      const { start, end } = range(ref);
      for (const edit of edits) {
        const { row, col } = point(edit.address);
        start.row = Math.min(row, start.row);
        start.col = Math.min(col, start.col);
        end.row = Math.max(row, end.row);
        end.col = Math.max(col, end.col);
      }
      const first = addressOf(start.row, start.col);
      const last = addressOf(end.row, end.col);
      return opening + (first === last ? first : first + ':' + last);
    });
}

function xml(text: string, root: string) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.documentElement.localName !== root || doc.doctype) throw new WorkbookEditError('unsupported');
  return doc;
}

function create(parent: Element, name: string) {
  return parent.ownerDocument.createElementNS(parent.namespaceURI, parent.prefix ? parent.prefix + ':' + name : name);
}

function child(parent: Element, name: string) {
  return Array.from(parent.children).find(el => el.localName === name && el.namespaceURI === parent.namespaceURI);
}

type Results = WorkbookCalculationResult['results'];
type Value = string | number | boolean | { error: string };
type Counts = { calculated: number; unresolved: number; formulaChanged: boolean };

function writeValue(cell: Element, value: Value | null | undefined, formula: boolean) {
  child(cell, 'v')?.remove();
  child(cell, 'is')?.remove();
  cell.removeAttribute('t');
  if (value == null) return;
  const text = typeof value === 'string';
  const node = create(cell, text && !formula ? 'is' : 'v');
  if (text && !formula) {
    cell.setAttribute('t', 'inlineStr');
    const t = create(cell, 't');
    t.setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:space', 'preserve');
    t.textContent = value;
    node.append(t);
  } else {
    if (typeof value !== 'number') cell.setAttribute('t', text ? 'str' : typeof value === 'boolean' ? 'b' : 'e');
    node.textContent = typeof value === 'boolean' ? String(Number(value)) :
      typeof value === 'object' ? value.error : String(value);
  }
  cell.insertBefore(node, child(cell, 'extLst') ?? null);
}

/** Parse only rows with edits, formulas or array spill cells. A 5,000-row workbook can
 * contain over 100,000 styled cells. All other rows remain byte-for-byte unchanged. */
function patchSheet(
  source: string,
  edits: WorkbookCalculationEdit[],
  results: Map<string, Value> | undefined,
  counts: Counts,
) {
  const data = /<((?:[\w.-]+:)?sheetData)\b[^>]*?(?:\/>|>([\s\S]*?)<\/\1\s*>)/.exec(source);
  if (!data) throw new WorkbookEditError('unsupported');
  const body = data[2] ?? '';
  const hasFormula = /<(?:[\w.-]+:)?f(?=[\s/>])/;
  if (!edits.length && !hasFormula.test(body)) return source;
  // Never interpret row-like bytes in comments or CDATA as structural boundaries.
  if (/<!|<\?/.test(body) || /<!DOCTYPE/.test(source)) throw new WorkbookEditError('unsupported');
  const head = source.slice(0, data.index);
  const tail = source.slice(data.index + data[0].length);
  const open = data[0].slice(0, data[0].indexOf('>') + 1).replace(/\/>$/, '>');
  const close = '</' + data[1] + '>';
  const byAddress = new Map(edits.map(edit => [edit.address, edit]));
  const rows = new Set(edits.map(edit => point(edit.address).row));
  const arrays: ReturnType<typeof range>[] = [];
  for (const [tag] of body.matchAll(/<(?:[\w.-]+:)?f\s[^>]*>/g)) {
    const ref = /\sref\s*=\s*["']([^"']+)["']/.exec(tag)?.[1];
    if (!ref || !/\st\s*=\s*["'](?:array|dataTable|shared)["']/.test(tag)) continue;
    const group = range(ref);
    if (edits.some(edit => group.covers(point(edit.address)))) throw new WorkbookEditError('group');
    if (!/\st\s*=\s*["']shared["']/.test(tag)) arrays.push(group);
  }
  const rowPattern = /<((?:[\w.-]+:)?row)(?=[\s/>])([^>]*?)(?:\/>|>[\s\S]*?<\/\1\s*>)/g;
  const selected: string[] = [];
  const locations: { row: number; offset: number; length: number }[] = [];
  let previous = 0;
  for (const match of body.matchAll(rowPattern)) {
    const row = Number(/\sr\s*=\s*["'](\d+)["']/.exec(match[2])?.[1]);
    if (!Number.isInteger(row) || row <= previous) throw new WorkbookEditError('unsupported');
    previous = row;
    const touched = rows.has(row) || hasFormula.test(match[0]) ||
      arrays.some(group => row >= group.start.row && row <= group.end.row);
    if (touched) selected.push(match[0]);
    locations.push({ row, offset: match.index, length: touched ? match[0].length : 0 });
  }
  const doc = xml(head + open + selected.join('') + close + tail, 'worksheet');
  const sheet = doc.documentElement;
  const protection = child(sheet, 'sheetProtection');
  if (edits.length && protection && !/^(0|false)$/.test(protection.getAttribute('sheet') ?? '')) {
    throw new WorkbookEditError('protected');
  }
  const merges = child(sheet, 'mergeCells');
  if (edits.length && merges) {
    for (let merge = merges.firstElementChild; merge; merge = merge.nextElementSibling) {
      const ref = merge.getAttribute('ref');
      if (!ref) continue;
      const group = range(ref);
      if (edits.some(edit => edit.address !== ref.split(':')[0] && group.covers(point(edit.address)))) {
        throw new WorkbookEditError('group');
      }
    }
  }
  const grid = child(sheet, 'sheetData');
  if (!grid) throw new WorkbookEditError('unsupported');
  const targets = new Map(Array.from(grid.children, row => [Number(row.getAttribute('r')), row]));
  const ensureCell = (address: string) => {
    const pos = point(address);
    let row = targets.get(pos.row);
    if (!row) {
      row = create(grid, 'row');
      row.setAttribute('r', String(pos.row));
      targets.set(pos.row, row);
    }
    for (const cell of Array.from(row.children)) {
      if (cell.localName !== 'c') break;
      if (cell.getAttribute('r') === address) return;
    }
    const cell = create(row, 'c');
    cell.setAttribute('r', address);
    row.removeAttribute('spans');
    const next = Array.from(row.children).find(c => c.localName !== 'c' || point(c.getAttribute('r') ?? '').col > pos.col);
    row.insertBefore(cell, next ?? null);
  };
  for (const edit of edits) ensureCell(edit.address);
  if (arrays.length && results) {
    for (const address of results.keys()) {
      const pos = point(address);
      if (arrays.some(group => group.covers(pos))) ensureCell(address);
    }
  }
  for (const row of targets.values()) {
    for (const cell of Array.from(row.children)) {
      if (cell.localName !== 'c') continue;
      const address = cell.getAttribute('r');
      if (!address) throw new WorkbookEditError('unsupported');
      let formula = child(cell, 'f');
      const edit = byAddress.get(address);
      if (edit) {
        if (formula && !/^(normal)?$/.test(formula.getAttribute('t') ?? '')) throw new WorkbookEditError('group');
        if (cell.hasAttribute('cm') || cell.hasAttribute('vm')) throw new WorkbookEditError('unsupported');
        if (formula || edit.formula) counts.formulaChanged = true;
        formula?.remove();
        if (!edit.formula) {
          writeValue(cell, edit.value, false);
          continue;
        }
        formula = create(cell, 'f');
        formula.textContent = edit.formula;
        cell.prepend(formula);
      }
      if (!formula && !arrays.some(group => group.covers(point(address)))) continue;
      const value = results?.get(address);
      const resolved = value != null && (typeof value !== 'number' || Number.isFinite(value));
      writeValue(cell, resolved ? value : undefined, true);
      if (formula) {
        if (resolved) counts.calculated++;
        else counts.unresolved++;
      }
    }
  }
  const serializer = new XMLSerializer();
  const output: string[] = [];
  let cursor = 0;
  let index = 0;
  for (const [row, node] of [...targets].sort(([a], [b]) => a - b)) {
    while (index < locations.length && locations[index].row < row) index++;
    const slot = locations[index];
    const offset = slot?.offset ?? body.length;
    output.push(body.slice(cursor, offset), serializer.serializeToString(node));
    cursor = offset + (slot?.row === row ? slot.length : 0);
  }
  output.push(body.slice(cursor));
  return expandDimension(head, edits) + open + output.join('') + close + tail;
}

export async function patchWorkbook(
  zip: JSZip, changes: WorkbookCalculationEdit[], results: Results, signal?: AbortSignal,
) {
  const read = async (path: string) => {
    const file = zip.file(path);
    if (!file) throw new WorkbookEditError('unsupported');
    return file.async('string');
  };
  const bookPath = 'xl/workbook.xml';
  const relsPath = 'xl/_rels/workbook.xml.rels';
  const book = xml(await read(bookPath), 'workbook');
  const rels = xml(await read(relsPath), 'Relationships');
  const paths = new Map(Array.from(rels.documentElement.children)
    .filter(rel => rel.getAttribute('TargetMode') !== 'External')
    .map(rel => [rel.getAttribute('Id'), rel.getAttribute('Target')]));
  const counts = { calculated: 0, unresolved: 0, formulaChanged: false };
  let applied = 0;
  for (const sheet of Array.from(book.getElementsByTagNameNS('*', 'sheet'))) {
    signal?.throwIfAborted();
    const name = sheet.getAttribute('name');
    const target = paths.get(sheet.getAttribute('r:id'));
    if (!name || !target) continue;
    const path = target.startsWith('/') ? target.slice(1) : 'xl/' + target;
    if (!/^xl\/worksheets\/[^/]+\.xml$/i.test(path)) continue;
    const edits = changes.filter(edit => edit.sheet === name);
    const before = await read(path);
    const after = patchSheet(before, edits, results.get(name), counts);
    if (after !== before) zip.file(path, after, { createFolders: false });
    applied += edits.length;
  }
  if (applied !== changes.length) throw new WorkbookEditError('unsupported');
  const write = (path: string, doc: XMLDocument) => {
    zip.file(path, new XMLSerializer().serializeToString(doc), { createFolders: false });
  };
  if (counts.unresolved || counts.formulaChanged) {
    const root = book.documentElement;
    let calc = child(root, 'calcPr');
    if (!calc) {
      calc = create(root, 'calcPr');
      const next = Array.from(root.children).find(el =>
        /^(oleSize|customWorkbookViews|pivotCaches|smartTagPr|smartTagTypes|webPublishing|fileRecoveryPr|webPublishObjects|extLst)$/.test(el.localName));
      root.insertBefore(calc, next ?? null);
    }
    calc.setAttribute('fullCalcOnLoad', '1');
    write(bookPath, book);
  }
  // Formula edits change dependency ordering. Discard only the obsolete calculation
  // chain in this in-memory copy, along with its two package references.
  if (counts.formulaChanged && zip.file('xl/calcChain.xml')) {
    const types = xml(await read('[Content_Types].xml'), 'Types');
    for (const rel of Array.from(rels.documentElement.children)) {
      if (rel.getAttribute('Type')?.endsWith('/calcChain')) rel.remove();
    }
    for (const part of Array.from(types.documentElement.children)) {
      if (part.getAttribute('PartName') === '/xl/calcChain.xml') part.remove();
    }
    write(relsPath, rels);
    write('[Content_Types].xml', types);
    zip.remove('xl/calcChain.xml');
  }
  signal?.throwIfAborted();
  const base64Content = await zip.generateAsync({ type: 'base64', compression: 'DEFLATE' });
  signal?.throwIfAborted();
  return { base64Content, calculated: counts.calculated, unresolved: counts.unresolved };
}
