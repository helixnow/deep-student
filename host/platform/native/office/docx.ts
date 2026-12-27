import {
  AlignmentType, BorderStyle, Document, ExternalHyperlink, ImageRun, LineRuleType, Math as DocxMath, Packer, PageBreak, Paragraph,
  Table, TableCell, TableRow, TextRun, WidthType, type IParagraphOptions, type IRunOptions,
} from 'docx';
import { rustTrim } from '../../util/portable.ts';
import { fromBase64, toBase64 } from '../../crypto/encoding.ts';
import type { NativeImage, RgbaImage } from '../image/api.ts';
import { buildRichParagraphChildren, latexToDocxMath, type ParagraphTextMode } from './docx-math.ts';
import { tableCellText } from './table-cell.ts';

type DocxImage = Pick<NativeImage, 'decodeRgba' | 'resizeDimensions' | 'resizeRgba' | 'encode'>;

type JsonObject = Record<string, unknown>;
const object = (value: unknown): JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
const str = (value: unknown): string => typeof value === 'string' ? value : '';
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const fonts = (cn: string): IRunOptions['font'] => ({ ascii: 'Times New Roman', hAnsi: 'Times New Roman', eastAsia: cn, cs: 'Times New Roman' });
const exact = { line: 560, lineRule: LineRuleType.EXACT };
const reportInk = '192D43';
const reportHeading = '305570';
const reportRule = { style: BorderStyle.SINGLE, size: 4, color: 'B6C5D1' };
const noRule = { style: BorderStyle.NONE, size: 0 };
const headingLevel = (value: unknown): number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 1;

const MAX_DOCX_IMAGE_BYTES = 50 * 1024 * 1024;
const MAX_DOCX_IMAGE_BASE64_CHARS = Math.ceil(MAX_DOCX_IMAGE_BYTES / 3) * 4 + 16;
const MAX_DOCX_IMAGE_PIXELS = 36_000_000;
const MAX_DOCX_IMAGE_SIDE = 16_384;

function sanitizeDocxXmlText(raw: string, preserveLineBreaks = false): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += raw.slice(i, i + 2);
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if (code === 0xfffe || code === 0xffff || code === 0x7f) continue;
    if (code <= 0x1f) {
      if (preserveLineBreaks && (code === 0x09 || code === 0x0a || code === 0x0d)) {
        out += raw[i]!;
      } else if (code === 0x09 || code === 0x0a || code === 0x0d) {
        out += ' ';
      }
      continue;
    }
    out += raw[i]!;
  }
  return out;
}

/**
 * Inspect raster image headers BEFORE `decodeRgba` so crafted multi-gigapixel
 * headers (e.g. 25000x25000 -> 2.5 GB RGBA) are rejected in O(1) without allocating RGBA buffers.
 */
export function sniffImageDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  const len = bytes.byteLength;
  if (len < 10) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);

  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR at 12..16 + width(16..20) + height(20..24)
  if (
    len >= 24
    && view.getUint32(0, false) === 0x8950_4e47
    && view.getUint32(4, false) === 0x0d0a_1a0a
    && view.getUint32(12, false) === 0x4948_4452
  ) {
    return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
  }

  // GIF87a / GIF89a
  if (
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) {
    return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
  }

  // BMP: 'BM'
  if (len >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    const dibSize = view.getUint32(14, true);
    if (dibSize === 12) {
      return { width: view.getUint16(18, true), height: view.getUint16(20, true) };
    }
    if (dibSize >= 40) {
      const width = view.getInt32(18, true);
      const rawHeight = view.getInt32(22, true);
      return { width, height: Math.abs(rawHeight) };
    }
  }

  // WebP: 'RIFF' .... 'WEBP'
  if (
    len >= 30
    && view.getUint32(0, false) === 0x5249_4646
    && view.getUint32(8, false) === 0x5745_4250
  ) {
    const chunk = view.getUint32(12, false);
    // 'VP8 '
    if (chunk === 0x5650_3820 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      return {
        width: view.getUint16(26, true) & 0x3fff,
        height: view.getUint16(28, true) & 0x3fff,
      };
    }
    // 'VP8L'
    if (chunk === 0x5650_384c && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true);
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >>> 14) & 0x3fff) + 1,
      };
    }
    // 'VP8X'
    if (chunk === 0x5650_3858) {
      const widthMinusOne = bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16);
      const heightMinusOne = bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16);
      return { width: widthMinusOne + 1, height: heightMinusOne + 1 };
    }
  }

  // JPEG: FF D8 ... SOF markers
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 <= len) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < len && bytes[offset] === 0xff) offset += 1;
      if (offset >= len) break;
      const marker = bytes[offset]!;
      offset += 1;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (marker === 0xd9 || marker === 0xda) break;
      if (offset + 2 > len) break;
      const segLen = view.getUint16(offset, false);
      if (segLen < 2 || offset + segLen > len) break;
      const isSof = (
        (marker >= 0xc0 && marker <= 0xc3)
        || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb)
        || (marker >= 0xcd && marker <= 0xcf)
      );
      if (isSof && segLen >= 7) {
        return {
          height: view.getUint16(offset + 3, false),
          width: view.getUint16(offset + 5, false),
        };
      }
      offset += segLen;
    }
  }

  return null;
}

function assertWithinPixelBudget(width: number, height: number): void {
  if (
    !Number.isFinite(width)
    || !Number.isFinite(height)
    || width <= 0
    || height <= 0
    || width > MAX_DOCX_IMAGE_SIDE
    || height > MAX_DOCX_IMAGE_SIDE
    || width * height > MAX_DOCX_IMAGE_PIXELS
  ) {
    throw new Error(`Image dimensions (${width}x${height}) exceed pixel budget`);
  }
}

function paragraph(
  value: string, run: IRunOptions = {}, options: IParagraphOptions = {}, mode: ParagraphTextMode = 'markdown',
): Paragraph {
  const children = buildRichParagraphChildren(sanitizeDocxXmlText(value, true), run, mode);
  const spacing = options.spacing;
  // Let tall inline equations expand the fixed-height lines of handouts.
  const inlineMath = spacing?.lineRule === LineRuleType.EXACT && children.some(child =>
    child instanceof DocxMath || (child instanceof ExternalHyperlink && child.options.children.some(run => run instanceof DocxMath)));
  return new Paragraph({ children, ...options,
    ...(inlineMath ? { spacing: { ...spacing, lineRule: LineRuleType.AT_LEAST } } : {}),
  });
}
async function picture(block: JsonObject, handout: boolean, image: DocxImage, specParagraph: typeof paragraph): Promise<Paragraph[]> {
  const caption = rustTrim(sanitizeDocxXmlText(str(block.caption)));
  // Rust decode_image_data(..).and_then(prepare_png): invalid base64 and
  // image::load_from_memory failures are `.ok()?` — no warning, caption kept.
  let decoded: RgbaImage | null = null;
  try {
    let raw = str(block.data);
    const index = raw.indexOf('base64,');
    if (raw.startsWith('data:') && index !== -1) raw = raw.slice(index + 7);
    raw = raw.replace(/\p{White_Space}/gu, '');
    if (raw.length > MAX_DOCX_IMAGE_BASE64_CHARS) throw new Error('Image base64 exceeds size limit');
    const data = fromBase64(raw);
    if (data.byteLength > MAX_DOCX_IMAGE_BYTES) throw new Error('Image bytes exceed size limit');
    if (toBase64(data) !== raw) throw new Error('Invalid image base64');
    const headerDims = sniffImageDimensions(data);
    if (headerDims !== null) {
      assertWithinPixelBudget(headerDims.width, headerDims.height);
    }
    decoded = await image.decodeRgba(data);
    assertWithinPixelBudget(decoded.width, decoded.height);
  } catch {
    decoded = null;
  }
  let prepared: { data: Uint8Array; width: number; height: number } | null = null;
  if (decoded !== null) {
    if (Math.max(decoded.width, decoded.height) > 2000) {
      const size = image.resizeDimensions(decoded.width, decoded.height, 2000, 2000);
      decoded = image.resizeRgba(decoded, size.width, size.height, 'triangle');
    }
    // DynamicImage::write_to(Png) into a Vec cannot fail for a decoded RGBA8 image, so an
    // encoder failure is a Host engine fault (e.g. a missing codec module): surface it instead
    // of silently turning every picture into "[image]".
    try {
      prepared = { data: await image.encode(decoded, { format: 'png' }), width: decoded.width, height: decoded.height };
    } catch (error) {
      throw new Error(`DOCX 图片 PNG 编码失败: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  const paragraphs: Paragraph[] = [];
  if (prepared === null) {
    const alt = rustTrim(str(block.alt));
    paragraphs.push(specParagraph(alt === '' ? '[image]' : `[${alt}]`, { size: 24 }, { alignment: AlignmentType.CENTER }));
  } else {
    const max = (handout ? 8845 : 8504) * 635;
    const ew = Math.min(prepared.width * 9525, max);
    const eh = prepared.width * 9525 <= max ? prepared.height * 9525
      : Math.max(1, Math.floor(prepared.height * 9525 * max / (prepared.width * 9525)));
    paragraphs.push(new Paragraph({ alignment: AlignmentType.CENTER, keepNext: caption !== '', children: [new ImageRun({
      type: 'png', data: prepared.data, transformation: { width: ew / 9525, height: eh / 9525 },
    })] }));
  }
  if (caption !== '') paragraphs.push(specParagraph(caption, handout
    ? { size: 24, font: fonts('楷体') } : { size: 21, italics: true }, { alignment: AlignmentType.CENTER }));
  return paragraphs;
}

export async function generateDocx(value: unknown, image: DocxImage): Promise<Uint8Array> {
  const spec = object(value);
  // Earlier exports with equations carry only the escaping flag.
  const mode = spec.escapedMathText === true ? 'word-math' : spec.textSource === 'word' ? 'plain' : 'markdown';
  const specParagraph = (text: string, run: IRunOptions = {}, options: IParagraphOptions = {}) =>
    paragraph(text, run, options, mode);
  function body(value: string, cn = '仿宋', bold = false, options: IParagraphOptions = {}): Paragraph {
    return specParagraph(value, { size: 32, font: fonts(cn), bold }, {
      spacing: exact, indent: { firstLine: 640 }, alignment: AlignmentType.BOTH, ...options,
    });
  }
  function centered(value: string, cn: string, size: number, keepNext = false): Paragraph {
    return specParagraph(value, { font: fonts(cn), size }, { alignment: AlignmentType.CENTER, spacing: exact, keepNext });
  }
  const handout = spec.template === 'handout' || spec.template === 'official';
  const children: Array<Paragraph | Table> = [];
  const reportText = (text: string, run: IRunOptions = {}, alignment?: IParagraphOptions['alignment']) =>
    specParagraph(text, { size: 24, color: reportInk, ...run }, {
      alignment,
      spacing: { line: 336, lineRule: LineRuleType.AUTO, before: children.at(-1) instanceof Table ? 240 : 0, after: 180 },
    });
  const title = handout ? rustTrim(str(spec.title)) : str(spec.title);
  if (handout ? title !== '' : typeof spec.title === 'string') {
    children.push(specParagraph(title, handout ? { size: 44, bold: true, font: fonts('宋体') } : { size: 52, bold: true, color: reportInk },
      handout ? { style: 'Title', alignment: AlignmentType.CENTER, spacing: { before: 240, after: 480 } }
        : { style: 'Title', keepNext: true, spacing: { before: 0, after: 320 } }));
  }
  if (handout) for (const key of ['subtitle', 'date']) {
    const line = rustTrim(str(spec[key]));
    if (line !== '') children.push(centered(line, '楷体', 32));
  }
  for (const raw of array(spec.blocks)) {
    const block = object(raw), content = str(block.text);
    switch (block.type) {
      case 'heading': {
        const level = Math.min(6, Math.max(1, headingLevel(block.level)));
        children.push(handout ? body(content, level <= 1 ? '黑体' : level === 2 ? '楷体' : '仿宋', level > 2, {
          style: `Heading${level}`, keepNext: true, alignment: AlignmentType.LEFT,
        }) : specParagraph(content, { bold: true, color: reportHeading, size: [34, 30, 28, 26, 24, 24][level - 1] },
          { style: `Heading${level}`, keepNext: true, spacing: { before: 280, after: 140 } }));
        break;
      }
      case 'paragraph': {
        if (handout) children.push(block.role === 'caption' ? centered(content, '楷体', 24)
          : body(content, block.role === 'note' ? '楷体' : '仿宋', block.role === 'note' ? false : block.bold === true));
        else {
          const alignment = block.alignment === undefined ? undefined : ({ center: AlignmentType.CENTER, right: AlignmentType.RIGHT,
            both: AlignmentType.BOTH, justify: AlignmentType.BOTH }[str(block.alignment)] ?? AlignmentType.LEFT);
          children.push(reportText(content, { bold: block.bold === true, italics: block.italic === true }, alignment));
        }
        break;
      }
      case 'image': children.push(...await picture(block, handout, image, specParagraph)); break;
      case 'math': children.push(new Paragraph({ alignment: AlignmentType.CENTER, children: [latexToDocxMath(content)] })); break;
      case 'table': {
        const caption = rustTrim(str(block.caption));
        if (handout && caption !== '') children.push(centered(caption, '黑体', 24, true));
        const headers = array(block.headers);
        const data = array(block.rows);
        const first = array(data[0]);
        const hasHeaders = headers.length > 0;
        const repeated = hasHeaders && first.length === headers.length
          && headers.every((value, column) => value === first[column]);
        const rows = (hasHeaders && !repeated ? [headers, ...data] : data).map((row, i) => {
          const header = i === 0 && (hasHeaders || (handout && block.header === true));
          const cells = array(row).map(cell => new TableCell({ children: [specParagraph(tableCellText(cell), handout
            ? { size: 21, font: fonts(header ? '黑体' : '仿宋'), bold: header }
            : { size: 24, bold: header, color: header ? reportHeading : reportInk },
          { ...(header && handout ? { alignment: AlignmentType.CENTER } : {}) })] }));
          return cells.length === 0 && handout ? null : new TableRow({ children: cells });
        }).filter((row): row is TableRow => row !== null);
        children.push(new Table({ rows, ...(handout ? { width: { size: 8845, type: WidthType.DXA } } : {
          width: { size: 100, type: WidthType.PERCENTAGE },
          margins: { top: 104, bottom: 104, left: 108, right: 108 },
          borders: { top: reportRule, bottom: reportRule, insideHorizontal: reportRule,
            left: noRule, right: noRule, insideVertical: noRule },
        }) }));
        break;
      }
      case 'list': array(block.items).forEach((item, index) => {
        const line = `${block.ordered === true ? `${index + 1}. ` : handout ? '● ' : '• '}${str(item)}`;
        children.push(handout ? body(line) : reportText(line));
      }); break;
      case 'code': {
        const lines = handout ? content.split(/\r?\n/u) : [content];
        if (handout && lines.at(-1) === '') lines.pop();
        for (const line of lines) children.push(new Paragraph({ children: [new TextRun({ text: sanitizeDocxXmlText(line),
          size: 20, font: handout ? { ascii: 'Courier New', hAnsi: 'Courier New' } : { ascii: 'Courier New' },
        })] }));
        break;
      }
      case 'pagebreak': children.push(new Paragraph({ children: [new PageBreak()] })); break;
      default: if (handout ? content !== '' : typeof block.text === 'string') children.push(handout ? body(content) : reportText(content));
    }
  }
  const document = new Document({
    ...(handout ? { styles: { default: { document: { run: { size: 32, font: fonts('仿宋') } } } } } : {}),
    sections: [{ properties: { page: { size: { width: 11906, height: 16838 }, margin: handout
      ? { top: 2098, bottom: 1984, left: 1587, right: 1474, header: 851, footer: 992, gutter: 0 }
      : { top: 1985, bottom: 1701, left: 1701, right: 1701, header: 851, footer: 992, gutter: 0 } } }, children }],
  });
  // docx-rs writes <w:evenAndOddHeaders/> only when enabled; npm docx always emits it (w:val="false").
  const settings = (document.Settings as unknown as { root: Array<{ rootKey?: string }> }).root;
  const evenAndOdd = settings.findIndex(child => child.rootKey === 'w:evenAndOddHeaders');
  if (evenAndOdd >= 0) settings.splice(evenAndOdd, 1);
  try { return new Uint8Array(await Packer.toArrayBuffer(document)); }
  catch (error) { throw new Error(`DOCX解析错误: DOCX 生成失败: ${error instanceof Error ? error.message : String(error)}`); }
}
