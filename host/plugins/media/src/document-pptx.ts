import { MAX_SINGLE_ENTRY_SIZE } from './document-guards.ts';
import { xmlTokens } from './document-xml.ts';
import { rustTrim } from './transcript.ts';
import { zipDirectory, zipEntryData } from './zip.ts';

interface EditableTable {
  headers: string[];
  rows: string[][];
}

interface EditableSlide {
  title: string;
  bullets: string[];
  tables: EditableTable[];
}

const SLIDE_MARKER = /^<!-- Slide (\d+) -->\s*/u;

/**
 * pptx Markdown 表格行（`| a | b |`，至少 5 字节）：分隔行返回 `'separator'`，
 * 否则返回 `trimmed[1..len-1]` 按 `|` 切分并逐格 trim 的单元格。
 */
function pptxTableRow(trimmed: string): string[] | 'separator' | null {
  if (Buffer.byteLength(trimmed, 'utf8') < 5 || !trimmed.startsWith('|') || !trimmed.endsWith('|')) return null;
  const inner = trimmed.slice(1, -1);
  if (/^[-|: ]*$/u.test(inner)) return 'separator';
  return inner.split('|').map(cell => rustTrim(cell));
}

/** WASI returns slide parts in path order. The editable views need the presentation's
 * actual sequence, including manual reordering. Keep all original pages if the map is incomplete. */
function presentationOrder(part: (name: string) => string | undefined, pages: string[]): string[] {
  const presentation = part('ppt/presentation.xml');
  const relationships = part('ppt/_rels/presentation.xml.rels');
  if (!presentation || !relationships) return pages;
  const byNumber = new Map(pages.map(page => [SLIDE_MARKER.exec(page)?.[1], page]));
  if (byNumber.size !== pages.length || byNumber.has(undefined)) return pages;
  const byId = new Map<string, string>();
  for (const token of xmlTokens(relationships)) {
    if (token.kind !== 'start' || token.local !== 'Relationship' || token.attrs.TargetMode === 'External') continue;
    const number = /^(?:\.\/|\/)?(?:ppt\/)?slides\/slide(\d+)\.xml$/u.exec(token.attrs.Target ?? '')?.[1];
    if (number && token.attrs.Id) byId.set(token.attrs.Id, number);
  }
  const ordered: string[] = [];
  const stack: string[] = [];
  // xmlTokens strips attribute prefixes. Distinguish r:id from the numeric id on the same element.
  for (const token of xmlTokens(presentation.replace(/(\s)[\w.-]+:id(?=\s*=)/gu, '$1relationshipId'))) {
    if (token.kind === 'end') { stack.pop(); continue; }
    if (token.kind !== 'start') continue;
    if (stack.length === 2 && stack[1] === 'sldIdLst' && token.local === 'sldId') {
      const number = byId.get(token.attrs.relationshipId ?? '');
      const page = byNumber.get(number);
      if (page === undefined) return pages;
      ordered.push(page);
      byNumber.delete(number);
    }
    stack.push(token.local);
  }
  return byNumber.size ? pages : ordered;
}

/** Keep the text runs in a cell together and preserve both paragraph and soft line breaks. */
function* slideTables(xml: string): Generator<string[][]> {
  let table: string[][] | undefined;
  let row: string[] = [];
  let lines: string[] = [];
  let inText = false;
  for (const token of xmlTokens(xml)) {
    if (token.kind === 'start' && token.local === 'tbl') table = [];
    if (!table) continue;
    if (token.kind === 'text') {
      if (inText && lines.length) lines[lines.length - 1] += token.text;
    } else if (token.local === 't') {
      inText = token.kind === 'start';
    } else if (token.kind === 'start') {
      if (token.local === 'p' || token.local === 'br') lines.push('');
    } else if (token.local === 'tc') {
      row.push(lines.join('\n'));
      lines = [];
    } else if (token.local === 'tr') {
      table.push(row);
      row = [];
    } else if (token.local === 'tbl') {
      yield table;
      table = undefined;
    }
  }
}

/** WASI joins paragraphs and emits literal pipes. Only restore a grid when its
 * complete flattened text matches this slide's Markdown, including the header rule. */
function pptxTableCells(markdown: readonly string[], xml: string): Map<number, string[]> {
  const cells = new Map<number, string[]>();
  const flatten = (row: string[]) => '| ' + row.join(' | ').replaceAll('\n', '') + ' |';
  let cursor = 0;
  for (const table of slideTables(xml)) {
    const header = table[0];
    if (!header?.length) continue;
    const title = flatten(header);
    const rule = '|' + ' --- |'.repeat(header.length);
    while (cursor < markdown.length && (markdown[cursor] !== title || markdown[cursor + 1] !== rule)) cursor++;
    if (cursor >= markdown.length) break;
    const lineIndex = (index: number) => cursor + index + (index === 0 ? 0 : 1);
    if (table.every((row, index) => flatten(row) === markdown[lineIndex(index)])) {
      table.forEach((row, index) => cells.set(lineIndex(index), row));
    }
    cursor += table.length + 1;
  }
  return cells;
}

function bulletText(line: string): string {
  return line.replace(/^(?:\d+\. |(?:- )*(?:\* )*(?:• )*)/u, '');
}

/** Parse each heading and table once for both editable specs and table extraction.
 * The original WASI Markdown stays unchanged for raw and paged text consumers. */
export function editablePptxSlides(bytes: Uint8Array, pages: string[]): EditableSlide[] {
  const directory = new Map(zipDirectory(bytes)?.map(entry => [entry.name, entry]));
  const part = (name: string) => {
    const entry = directory.get(name);
    return entry ? zipEntryData(bytes, entry, MAX_SINGLE_ENTRY_SIZE)?.toString('utf8') : undefined;
  };
  const slides: EditableSlide[] = [];
  for (const page of presentationOrder(part, pages)) {
    const marker = SLIDE_MARKER.exec(page);
    const body = page.slice(marker?.[0].length ?? 0).replace(/^\*\*(.+?)\*\*(?=\r?\n|$)/u, '# $1');
    const lines = body.split('\n').map(line => rustTrim(line));
    const xml = marker && lines.some(line => line.startsWith('| --- |'))
      ? part('ppt/slides/slide' + marker[1] + '.xml') : undefined;
    const cells = xml ? pptxTableCells(lines, xml) : undefined;
    let slide: EditableSlide = { title: '', bullets: [], tables: [] };
    const flush = () => {
      if (slide.title || slide.bullets.length || slide.tables.length) slides.push(slide);
    };
    let table: EditableTable | undefined;
    for (const [index, line] of lines.entries()) {
      const row = cells?.get(index) ?? pptxTableRow(line);
      if (row === 'separator') continue;
      if (row) {
        if (table) table.rows.push(row);
        else {
          table = { headers: row, rows: [] };
          slide.tables.push(table);
        }
        continue;
      }
      table = undefined;
      if (/^#(?:$|#? )/u.test(line)) {
        flush();
        slide = { title: rustTrim(line.replace(/^#+/, '')), bullets: [], tables: [] };
      } else if (line) {
        slide.bullets.push(bulletText(line));
      }
    }
    flush();
  }
  return slides;
}
