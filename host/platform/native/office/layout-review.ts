import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RenderImagesRequest } from '@deepseek-ai/libreoffice-kit';
import { image } from '../image/index.ts';
import type { RgbaImage } from '../image/api.ts';
import type { OfficeLayoutReview } from './api.ts';
import { runWithOfficeConverter } from './libreoffice-runtime.ts';
import { sheetColumnWidth, sheetTextUnits, tableCellText, XLSX_WRAP_WIDTH } from './table-cell.ts';

const MAX_VISUAL_BYTES = 512 * 1024;
const MAX_RASTER_BYTES = 5 * 1024 * 1024;
const MAX_PIXELS = 1_600_000;
const MAX_SIDE = 1600;
type Format = 'docx' | 'pptx' | 'xlsx';
const record = (value: unknown) => value && typeof value === 'object' ? value as Record<string, unknown> : {};

/** Calc splits large rectangles. Choose complete cells for one image, including wrapped rows.
 * At 96 DPI allow eight pixels per digit and 24 pixels per line, with room for grid lines. */
function sheetSample(sheet: Record<string, unknown>) {
  const rows: unknown[][] = Array.isArray(sheet.rows) ? sheet.rows : [];
  const header: unknown[] = Array.isArray(sheet.headers) ? sheet.headers : [];
  const visible = header.length ? [header, ...rows.slice(0, 19)] : rows.slice(0, 20);
  const widths = Array<number>(Math.min(8, Math.max(1, ...visible.map(row => row.length)))).fill(9);
  // A long value below the crop still widens the whole column.
  const measure = (row: unknown[]) => {
    for (let i = 0; i < Math.min(row.length, widths.length); i++) {
      widths[i] = Math.max(widths[i]!, sheetColumnWidth(sheetTextUnits(tableCellText(row[i]))));
    }
  };
  measure(header);
  for (const row of rows) measure(row);
  let pixels = widths.reduce((total, width) => total + width * 8, 0);
  while (pixels > MAX_SIDE && widths.length > 1) pixels -= widths.pop()! * 8;
  const lineBudget = Math.floor(Math.min(MAX_SIDE, MAX_PIXELS / pixels) / 24);
  let height = 0, used = 0, emptyRange = true;
  for (const row of visible) {
    const cells = row.slice(0, widths.length).map(tableCellText);
    let lines = 1;
    for (const cell of cells) {
      const chunks = cell.slice(0, (lineBudget + 1) * XLSX_WRAP_WIDTH).split('\n');
      const count = chunks.reduce((total, line) => total + Math.max(1,
        Math.ceil(sheetTextUnits(line, line.length * 2) / XLSX_WRAP_WIDTH)), 0);
      lines = Math.max(lines, count);
    }
    if (height && used + lines > lineBudget) break;
    if (cells.some(cell => cell !== '')) emptyRange = false;
    height++;
    used += lines;
  }
  return { sheet: typeof sheet.name === 'string' ? sheet.name : 'Sheet1',
    range: 'A1:' + String.fromCharCode(64 + widths.length) + Math.max(1, height), emptyRange };
}

/** Sample one useful region of the generated file. A cover alone rarely exercises deck layout. */
function sample(format: Format, spec: unknown): Pick<RenderImagesRequest, 'pages' | 'sheet' | 'range'> & { emptyRange?: boolean } {
  const data = record(spec);
  if (format === 'xlsx') {
    const sheet = Array.isArray(data.sheets) && data.sheets.length ? record(data.sheets[0]) : data;
    return sheetSample(sheet);
  }
  if (format === 'pptx' && Array.isArray(data.slides)) {
    const table = data.slides.findIndex(slide => record(slide).type === 'table');
    const content = data.slides.findIndex(slide => record(slide).type !== 'title');
    return { pages: [(table >= 0 ? table : Math.max(0, content)) + 1] };
  }
  return { pages: [1] };
}

/** Report only observable pixels. Bleed may be intentional, and interior text can still overlap. */
export function rasterFindings({ width, height, rgba }: RgbaImage, format: Format): string[] {
  // Impress rasterizes its page outline into the outer pixels, even on an empty slide.
  const inset = format === 'pptx' && width > 4 && height > 4 ? 2 : 0;
  const background = (inset * width + inset) * 4;
  let uniform = true;
  const edges = new Set<string>();
  for (let y = inset; y < height - inset; y++) {
    for (let x = inset; x < width - inset; x++) {
      const i = (y * width + x) * 4;
      if (rgba[i] === rgba[background] && rgba[i + 1] === rgba[background + 1]
        && rgba[i + 2] === rgba[background + 2] && rgba[i + 3] === rgba[background + 3]) continue;
      uniform = false;
      if (format === 'xlsx') return []; // Grid lines at a selected range boundary are expected.
      if (x === inset) edges.add('左');
      if (x === width - inset - 1) edges.add('右');
      if (y === inset) edges.add('上');
      if (y === height - inset - 1) edges.add('下');
    }
  }
  if (uniform) return ['抽样图为纯色，没有可见内容。请核对该页是否应为空白。'];
  return edges.size ? ['抽样图的' + [...edges].join('、') + '边缘有内容，请检查是否截断。满版设计可忽略。'] : [];
}

/** Only receives bytes just written by the local OOXML generator, never a path or an imported document. */
export async function reviewGenerated(
  bytes: Uint8Array, format: Format, spec: unknown, signal: AbortSignal,
): Promise<OfficeLayoutReview> {
  return runWithOfficeConverter({
    bytes, format, signal, timeoutMs: 6000, maxInputBytes: 16 * 1024 * 1024, maxOutputBytes: MAX_RASTER_BYTES,
  }, async (converter, inputPath, workDir) => {
    const { emptyRange, ...selection } = sample(format, spec);
    const result = await converter.renderImages({
      inputPath, outputDir: join(workDir, 'preview'), ...selection,
      dpi: 96, maxPages: 1, maxPixels: MAX_PIXELS, maxDimension: MAX_SIDE,
    }, signal);
    const tile = result.images[0];
    if (!tile || tile.byteLength > MAX_RASTER_BYTES) throw new Error('Invalid Office sample.');
    const png = await readFile(tile.path, { signal });
    const pixels = await image.decodeRgba(png);
    signal.throwIfAborted();
    const report: OfficeLayoutReview['report'] = {
      status: 'rendered',
      ...(format === 'xlsx' ? { sheet_count: result.pageCount } : { page_count: result.pageCount }),
      sample: { width: pixels.width, height: pixels.height,
        ...(tile.page ? { page: tile.page } : { sheet: tile.sheet, range: tile.range }) },
      missing_fonts: result.missingFonts.slice(0, 12),
      findings: emptyRange ? ['抽样范围内的输入单元格均为空，请核对是否遗漏数据。'] : rasterFindings(pixels, format),
    };
    const slides = format === 'pptx' ? record(spec).slides : undefined;
    if (Array.isArray(slides) && slides.length && result.pageCount > slides.length) {
      report.findings.push(`长表格已按完整数据行分页。原规格 ${slides.length} 页，实际生成 ${result.pageCount} 页，仅抽样第 ${tile.page} 页。`);
    }
    if (png.byteLength <= MAX_VISUAL_BYTES) return { report, image: { mime: 'image/png', bytes: png } };
    try {
      const jpeg = await image.encodeJpegWithinLimit(pixels, MAX_VISUAL_BYTES, [82, 65]);
      return { report, image: { mime: 'image/jpeg', bytes: jpeg } };
    } catch { return { report }; }
  });
}
