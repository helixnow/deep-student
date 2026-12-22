import { createRequire } from 'node:module';
import { sheetTextUnits, tableCellText } from './table-cell.ts';

// pptxgenjs 4.0.1's CJS `export default` declaration is a namespace under NodeNext.
// Require the actual CJS constructor, retaining the small API surface used here.
interface Presentation {
  layout: string; title: string;
  addSlide(): {
    addText(text: string | Array<{ text: string; options: { bullet: boolean; breakLine: boolean } }>, options: Record<string, unknown>): void;
    addTable(rows: Array<Array<string | { text: string; options: Record<string, unknown> }>>, options: Record<string, unknown>): void;
  };
  write(options: { outputType: 'uint8array' }): Promise<Uint8Array>;
}
const PptxGenJS = createRequire(import.meta.url)('pptxgenjs') as new () => Presentation;

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const str = (value: unknown, fallback = ''): string => typeof value === 'string' ? value : fallback;
// Native 4:3 slides use inches. Keep titles, subtitles and the table on one left margin.
const frame = { x: 0.65, w: 8.7 };
const ink = '192D43';
const subheading = '305570';
const divider = { type: 'solid', color: 'B6C5D1', pt: 0.75 };
const noRule = { type: 'none', pt: 0 };
const cellInset = 0.12;
const minTableFont = 12;
const compactTop = 1.3;
const compactRowHeight = minTableFont * 1.35 / 72;

/** Keep a record on a single slide. PptxGenJS's line-based autoPage can split a row. */
function compactTablePages(table: string[][], columns: number, hasHeader: boolean,
  top: number, normalFont: number, padding: number): string[][][] | undefined {
  const cellWidth = (frame.w / columns - 2 * cellInset) * 72;
  const measure = (fontSize: number) => {
    const unitsPerLine = Math.max(1, Math.floor(cellWidth / (fontSize * 0.62)));
    return table.map(row => row.reduce((tallest, text) => {
      const count = text.split(/\r?\n/u).reduce((sum, line) =>
        sum + Math.max(1, Math.ceil(sheetTextUnits(line, line.length * 2) / unitsPerLine)), 0);
      return Math.max(tallest, count);
    }, 1));
  };
  const normal = measure(normalFont);
  const total = normal.reduce((sum, count) => sum + count, 0);
  // Existing compact single-line tables can use the remaining space up to the slide edge.
  const singleLineCapacity = Math.floor((7.5 - compactTop) * 72 / (1.2 * minTableFont));
  if (total === table.length && total <= singleLineCapacity) return;
  if (total * normalFont * 1.35 / 72 + 2 * padding * table.length <= 7 - top) return;
  const lines = normalFont === minTableFont ? normal : measure(minTableFont);
  const capacity = Math.floor((7 - top) / compactRowHeight);
  const header = hasHeader ? [table[0]!] : [];
  const headerLines = hasHeader ? lines[0]! : 0;
  const pages: string[][][] = [];
  let page = [...header], used = headerLines;
  for (let i = header.length; i < table.length; i++) {
    if (used + lines[i]! > capacity && page.length > header.length) {
      pages.push(page);
      page = [...header];
      used = headerLines;
    }
    page.push(table[i]!);
    used += lines[i]!;
  }
  pages.push(page);
  return pages;
}

/** document_parser.rs:2773–2887; ppt-rs 0.2.14 constants, 10×7.5in. */
export async function generatePptx(value: unknown): Promise<Uint8Array> {
  const spec = object(value), title = str(spec.title, 'Presentation');
  const pptx = new PptxGenJS();
  pptx.layout = 'LAYOUT_4x3';
  pptx.title = title;
  const slides = array(spec.slides);
  for (const raw of slides.length === 0 ? [{ title }] : slides) {
    const data = object(raw), slide = pptx.addSlide(), type = str(data.type, 'content');
    if (type === 'title') {
      const subtitle = str(data.subtitle);
      slide.addText(str(data.title), { ...frame, y: subtitle ? 1.1 : 2.45, h: 2.5, margin: 0,
        fontSize: 42, bold: true, color: ink, valign: subtitle ? 'bottom' : 'middle', fit: 'shrink' });
      if (subtitle) slide.addText(subtitle, { ...frame, y: 3.91, h: 1.52, margin: 0,
        fontSize: 23, color: subheading, valign: 'top', fit: 'shrink' });
      continue;
    }
    const headers = array(data.headers), rows = array(data.rows);
    const rowCount = rows.length + Number(headers.length > 0);
    // Dense tables may borrow some title whitespace before the 12 pt text floor.
    const tableY = type === 'table' ? Math.max(compactTop, Math.min(1.98, 7 - rowCount * 1.3 * minTableFont / 72)) : 1.98;
    const addHeading = (target: ReturnType<Presentation['addSlide']>) => target.addText(str(data.title),
      { ...frame, y: 0.38, h: tableY - 0.74, margin: 0, fontSize: 32, bold: true, color: ink, fit: 'shrink' });
    addHeading(slide);
    const bullets = type === 'content' ? array(data.bullets).filter((v): v is string => typeof v === 'string') : [];
    if (bullets.length !== 0) slide.addText(bullets.map(text => ({ text, options: { bullet: true, breakLine: true } })), {
      ...frame, y: 1.98, h: 4.96, margin: 0, fontSize: 25, color: ink, valign: 'top', fit: 'shrink',
    });
    if (type === 'table') {
      const table: string[][] = [];
      if (headers.length > 0) table.push(headers.map(tableCellText));
      for (const row of rows) if (Array.isArray(row)) table.push(row.map(tableCellText));
      const columns = table.reduce((widest, row) => Math.max(widest, row.length), 0);
      if (columns === 0) continue;
      // A ragged grid loses columns or shows stray fills in Impress. Bound the expanded grid
      // before padding so one wide row cannot multiply a sparse input without limit.
      if (columns * table.length > 1_000_000) throw new Error('PPTX 表格展开后超过 1000000 个单元格');
      for (const row of table) while (row.length < columns) row.push('');
      const defaultHeight = Math.min(0.94, (7 - tableY) / table.length);
      const defaultFont = Math.max(minTableFont, Math.min(23, Math.floor(defaultHeight * 44), Math.floor(126 / columns)));
      // Yield padding before shrinking readable text. Dense rows need column guides.
      const padding = Math.min(0.06, Math.max(0, (defaultHeight - 1.3 * defaultFont / 72) / 2));
      const compact = compactTablePages(table, columns, headers.length > 0, tableY, defaultFont, padding);
      const rowH = compact ? compactRowHeight : defaultHeight;
      const fontSize = compact ? minTableFont : defaultFont;
      const verticalPadding = compact ? (compactRowHeight - 1.3 * minTableFont / 72) / 2 : padding;
      const columnAlign: ('left' | 'right' | undefined)[] = [];
      for (const row of rows) {
        if (!Array.isArray(row)) continue;
        row.forEach((value, col) => {
          if (value == null || value === '') return;
          if (typeof value === 'number') columnAlign[col] ??= 'right';
          else columnAlign[col] = 'left';
        });
      }
      for (const [pageIndex, page] of (compact ?? [table]).entries()) {
        const target = pageIndex ? pptx.addSlide() : slide;
        if (pageIndex) addHeading(target);
        const cells = page.map((row, index) => row.map((text, col) => {
          const header = index === 0 && headers.length > 0;
          return { text, options: { align: columnAlign[col] ?? 'left', bold: header, color: header ? subheading : ink,
            fontSize: header ? Math.max(minTableFont, fontSize - 2) : fontSize,
            border: [noRule, noRule, divider, verticalPadding === 0 && col > 0 ? divider : noRule] } };
        }));
        target.addTable(cells, {
          ...frame, y: tableY, h: rowH * page.length, rowH, autoPage: false, fontSize, valign: 'middle',
          margin: [verticalPadding, cellInset, verticalPadding, cellInset],
        });
      }
    }
  }
  try {
    return new Uint8Array(await pptx.write({ outputType: 'uint8array' }) as Uint8Array);
  } catch (error) { throw new Error(`PPTX解析错误: PPTX 生成失败: ${error instanceof Error ? error.message : String(error)}`); }
}
