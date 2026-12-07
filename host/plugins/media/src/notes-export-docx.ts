/**
 * `src-tauri/src/cmd/handout.rs:144-187 notes_export_docx` + v2 Lossless Rich-Text & Cornell Handout renderer.
 *
 * - Legacy v1 specs (used by Rust equivalence fixtures and raw `template: 'handout'` official tests)
 *   delegate directly to `nativeOfficeWriter.generateDocx` for 100% byte-level compatibility.
 * - v2 specs (`formatVersion === 2` / `layout === 'cornell'` / rich runs & callout blocks) render
 *   lossless inline formatting (bold, italic, strike, shaded inline code, highlight, hyperlinks,
 *   wikilinks, native OMML math), semantic Callouts, multi-line code blocks, rich tables/lists,
 *   and the academic Cornell Handout two-column Cues/Notes + Summary layout.
 */
import {
  AlignmentType,
  BorderStyle,
  Document,
  ExternalHyperlink,
  Footer,
  ImageRun,
  LevelFormat,
  LineRuleType,
  Math as DocxMath,
  MathRun,
  Packer,
  PageBreak,
  PageNumber,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableLayoutType,
  TableRow,
  TextRun,
  UnderlineType,
  WidthType,
  type INumberingOptions,
  type IParagraphOptions,
  type IRunOptions,
  type ITableBordersOptions,
} from 'docx';
import { latexToMath } from 'docx/math';
import { CommandError } from '../../../kernel/api.ts';
import { AppError } from '../../../platform/errors/api.ts';
import type { NativeOfficeWriter } from '../../../platform/native/office/api.ts';
import { toBase64 } from '../../../platform/crypto/encoding.ts';

export interface NotesExportDocxDeps {
  /** `state.file_manager.get_image_as_base64(&src)` (restricted to the app data dir). */
  imageAsBase64(src: string): Promise<string>;
  writer(): Pick<NativeOfficeWriter, 'generateDocx'>;
  warn(message: string): void;
}

type JsonObject = Record<string, unknown>;
type RichChild = TextRun | DocxMath | ExternalHyperlink;
type DocElement = Paragraph | Table;

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : null;
}

/** serde_json `Value::get(key)` on objects only (arrays/scalars yield None). */
function field(value: unknown, key: string): unknown {
  const object = asObject(value);
  return object !== null && Object.hasOwn(object, key) ? object[key] : undefined;
}

function strField(value: unknown, key: string): string {
  const v = field(value, key);
  return typeof v === 'string' ? v : '';
}

function boolField(value: unknown, key: string): boolean {
  return field(value, key) === true;
}

function arrayField(value: unknown, key: string): unknown[] {
  const v = field(value, key);
  return Array.isArray(v) ? v : [];
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Strip XML 1.0 invalid characters (`0x00-0x1F`, `0x7F`, `\uFFFE`, `\uFFFF`, and lone UTF-16 surrogates)
 * from text emitted into OOXML runs/attributes so Word/WPS never rejects the `.docx` archive.
 * Tabs/CR/LF inside single-line text runs are normalized to `' '` (`0x20`).
 */
export function sanitizeXml10Text(raw: string): string {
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
      if (code === 0x09 || code === 0x0a || code === 0x0d) out += ' ';
      continue;
    }
    out += raw[i]!;
  }
  return out;
}

const DocxTextRun = TextRun;

function safeTextRun(options: IRunOptions): TextRun {
  if (typeof options.text === 'string') {
    return new DocxTextRun({ ...options, text: sanitizeXml10Text(options.text) });
  }
  return new DocxTextRun(options);
}

/** handout.rs:151-182: fill `data` for local `src` images; failures only warn. */
export async function resolveNoteImages(
  spec: unknown,
  deps: Pick<NotesExportDocxDeps, 'imageAsBase64' | 'warn'>,
): Promise<void> {
  const blocks = field(spec, 'blocks');
  if (!Array.isArray(blocks)) return;
  for (const raw of blocks) {
    if (field(raw, 'type') !== 'image') continue;
    const block = raw as JsonObject;
    const data = field(block, 'data');
    if (typeof data === 'string' && data !== '') continue;
    const src = field(block, 'src');
    if (typeof src !== 'string') continue;
    // 不联网取图：退化为占位文字
    if (src.startsWith('http://') || src.startsWith('https://')) continue;
    try {
      block.data = await deps.imageAsBase64(src);
    } catch (error) {
      deps.warn(`[notes_export_docx] image unavailable: ${src} (${errorText(error)})`);
    }
  }
}

function isRichV2Spec(spec: unknown): boolean {
  const root = asObject(spec);
  if (root === null) return false;
  if (root.formatVersion === 2 || root.layout === 'cornell' || root.layout === 'standard') {
    return true;
  }
  const blocks = root.blocks;
  if (!Array.isArray(blocks)) return false;
  return blocks.some((b) => {
    const obj = asObject(b);
    if (obj === null) return false;
    return (
      obj.type === 'callout'
      || Array.isArray(obj.runs)
      || Array.isArray(obj.richItems)
      || Array.isArray(obj.richRows)
    );
  });
}

// TeX uppercase Greek lookalikes normalized for docx/math OMML generation.
const GREEK_ALIASES = new Map(
  Object.entries({
    Alpha: 'Α',
    Beta: 'Β',
    Epsilon: 'Ε',
    Zeta: 'Ζ',
    Eta: 'Η',
    Iota: 'Ι',
    Kappa: 'Κ',
    Mu: 'Μ',
    Nu: 'Ν',
    Omicron: 'Ο',
    Rho: 'Ρ',
    Tau: 'Τ',
    Chi: 'Χ',
  }),
);

function latexToOmMl(latex: string): DocxMath {
  const xmlSafe = sanitizeXml10Text(latex);
  try {
    const normalized = xmlSafe.replace(/\\(?:([A-Za-z]+)|[^])/gu, (command, name: string | undefined) => {
      if (name === 'operatorname') return '\\text';
      return name === undefined ? command : GREEK_ALIASES.get(name) ?? command;
    });
    return new DocxMath({ children: latexToMath(normalized) });
  } catch (err) {
    void err;
    return new DocxMath({ children: [new MathRun(xmlSafe)] });
  }
}

const BODY_FONT: IRunOptions['font'] = {
  ascii: 'Calibri',
  hAnsi: 'Calibri',
  eastAsia: 'PingFang SC',
  cs: 'Calibri',
};

const CODE_FONT: IRunOptions['font'] = {
  ascii: 'Consolas',
  hAnsi: 'Consolas',
  eastAsia: 'PingFang SC',
  cs: 'Consolas',
};

const DEFAULT_CALLOUT_PALETTE = { border: '2563EB', fill: 'EFF6FF', titleColor: '1E40AF' } as const;

const CALLOUT_PALETTE: Readonly<Record<string, { border: string; fill: string; titleColor: string }>> = {
  note: DEFAULT_CALLOUT_PALETTE,
  tip: { border: '059669', fill: 'ECFDF5', titleColor: '065F46' },
  important: { border: '7C3AED', fill: 'F5F3FF', titleColor: '5B21B6' },
  warning: { border: 'D97706', fill: 'FFFBEB', titleColor: '92400E' },
  caution: { border: 'DC2626', fill: 'FEF2F2', titleColor: '991B1B' },
};

const NONE_BORDER = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' } as const;

/** Parse inline `$...$` / `$$...$$` and `[label](https://...)` when a block has plain `text` without `runs`. */
function buildFallbackInlineChildren(value: string, baseRun: IRunOptions): RichChild[] {
  if (value === '') return [safeTextRun({ text: '', ...baseRun })];
  const children: RichChild[] = [];
  const pattern = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|\$\$([\s\S]+?)\$\$|\$([^\n$]+?)\$/gu;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(value)) !== null) {
    if (match.index > cursor) {
      children.push(safeTextRun({ text: value.slice(cursor, match.index), font: BODY_FONT, ...baseRun }));
    }
    if (match[1] !== undefined && match[2] !== undefined && URL.canParse(match[2])) {
      const href = new URL(match[2]).href;
      children.push(
        new ExternalHyperlink({
          link: href,
          children: [
            safeTextRun({
              text: match[1],
              font: BODY_FONT,
              ...baseRun,
              color: '1D4ED8',
              underline: { type: UnderlineType.SINGLE, color: '1D4ED8' },
              style: 'Hyperlink',
            }),
          ],
        }),
      );
    } else {
      const latex = (match[3] ?? match[4] ?? '').trim();
      if (latex !== '') {
        children.push(latexToOmMl(latex));
      } else {
        children.push(safeTextRun({ text: match[0], font: BODY_FONT, ...baseRun }));
      }
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < value.length || children.length === 0) {
    children.push(safeTextRun({ text: value.slice(cursor), font: BODY_FONT, ...baseRun }));
  }
  return children;
}

function buildRunsChildren(runs: unknown[], baseRun: IRunOptions): RichChild[] {
  const out: RichChild[] = [];
  for (const rawRun of runs) {
    const run = asObject(rawRun);
    if (run === null) continue;
    if (run.break === true) {
      out.push(safeTextRun({ break: 1 }));
      continue;
    }
    const text = strField(run, 'text');
    if (run.math === true) {
      if (text.trim() !== '') out.push(latexToOmMl(text));
      continue;
    }
    const isCode = run.code === true;
    const isHighlight = run.highlight === true;
    const wikilink = strField(run, 'wikilink');
    const link = strField(run, 'link');
    const baseSize = typeof baseRun.size === 'number' ? baseRun.size : 22;

    const runOpts: IRunOptions = {
      font: isCode ? CODE_FONT : BODY_FONT,
      ...baseRun,
      text,
      size: isCode ? Math.max(18, baseSize - 2) : baseSize,
      bold: baseRun.bold === true || run.bold === true,
      italics: baseRun.italics === true || run.italic === true,
      strike: run.strike === true,
      ...(isHighlight
        ? { shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'FEF08A' } }
        : isCode
          ? { shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'F4F4F5' }, color: '18181B' }
          : {}),
      ...(wikilink !== ''
        ? {
            color: '1D4ED8',
            underline: { type: UnderlineType.SINGLE, color: '1D4ED8' },
          }
        : {}),
    };

    if (link !== '' && /^https?:\/\//iu.test(link) && URL.canParse(link)) {
      const normalizedHref = new URL(link).href;
      out.push(
        new ExternalHyperlink({
          link: normalizedHref,
          children: [
            safeTextRun({
              ...runOpts,
              color: '1D4ED8',
              underline: { type: UnderlineType.SINGLE, color: '1D4ED8' },
              style: 'Hyperlink',
            }),
          ],
        }),
      );
    } else {
      out.push(safeTextRun(runOpts));
    }
  }
  return out.length > 0 ? out : [safeTextRun({ text: '', font: BODY_FONT, ...baseRun })];
}

function renderRichParagraph(
  blockOrCell: JsonObject,
  baseRun: IRunOptions = {},
  paraOpts: IParagraphOptions = {},
): Paragraph {
  const runs = field(blockOrCell, 'runs');
  const text = strField(blockOrCell, 'text');
  const children = Array.isArray(runs) && runs.length > 0
    ? buildRunsChildren(runs, baseRun)
    : buildFallbackInlineChildren(text, baseRun);
  return new Paragraph({
    spacing: { after: 120, line: 340, lineRule: LineRuleType.AT_LEAST },
    ...paraOpts,
    children,
  });
}

const ZIP_EOCD_SIG = 0x0605_4b50;
const ZIP_CENTRAL_SIG = 0x0201_4b50;
const ZIP_LOCAL_SIG = 0x0403_4b50;
const ZIP_DATA_DESC_SIG = 0x0807_4b50;
const ZIP_FLAG_ENCRYPTED = 0x0001;
const ZIP_FLAG_DATA_DESCRIPTOR = 0x0008;

async function inflateDeflateRaw(compressed: Uint8Array): Promise<Uint8Array | null> {
  if (typeof DecompressionStream !== 'function') return null;
  try {
    const copy = new Uint8Array(compressed.byteLength);
    copy.set(compressed);
    const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    const ab = await new Response(stream).arrayBuffer();
    return new Uint8Array(ab);
  } catch (err) {
    void err;
    return null;
  }
}

function resolveDataDescriptorPayloadEnd(
  view: DataView,
  dataStart: number,
  boundaryEnd: number,
): number | null {
  for (let p = dataStart; p + 16 <= boundaryEnd; p += 1) {
    if (view.getUint32(p, true) === ZIP_DATA_DESC_SIG) {
      const declaredCompressed = view.getUint32(p + 8, true);
      if (declaredCompressed === p - dataStart) {
        return p;
      }
    }
  }
  if (boundaryEnd - dataStart >= 12) {
    const unsignedDescPos = boundaryEnd - 12;
    const declaredCompressed = view.getUint32(unsignedDescPos + 4, true);
    if (declaredCompressed === unsignedDescPos - dataStart) {
      return unsignedDescPos;
    }
  }
  return null;
}

async function decodePngCandidate(
  zipBytes: Uint8Array,
  method: number,
  dataStart: number,
  dataEnd: number,
): Promise<{ png: Uint8Array; width: number; height: number } | null> {
  if (dataStart < 0 || dataEnd < dataStart || dataEnd > zipBytes.byteLength) return null;
  const slice = zipBytes.subarray(dataStart, dataEnd);
  let png: Uint8Array | null = null;
  if (method === 0) {
    png = new Uint8Array(slice.byteLength);
    png.set(slice);
  } else if (method === 8) {
    png = await inflateDeflateRaw(slice);
  }
  if (!png || png.byteLength < 24) return null;
  const pngView = new DataView(png.buffer, png.byteOffset, png.byteLength);
  // PNG magic + IHDR width/height at offsets 16..20, 20..24
  if (pngView.getUint32(0, false) !== 0x8950_4e47) return null;
  const width = Math.max(1, pngView.getUint32(16, false));
  const height = Math.max(1, pngView.getUint32(20, false));
  return { png, width, height };
}

/**
 * Extract normalized PNG media bytes & pixel dimensions from a minimal single-image DOCX ZIP.
 * Supports General Purpose Bit 3 (`0x0008` streaming Data Descriptor where local header sizes are 0)
 * via Central Directory resolution and Data Descriptor boundary scanning, while rejecting encrypted entries.
 */
export async function extractFirstPngFromDocxZip(
  zipBytes: Uint8Array,
): Promise<{ png: Uint8Array; width: number; height: number } | null> {
  if (zipBytes.byteLength < 22) return null;
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const decoder = new TextDecoder();

  let eocdOffset = -1;
  const minPos = Math.max(0, zipBytes.byteLength - 65_557);
  for (let i = zipBytes.byteLength - 22; i >= minPos; i -= 1) {
    if (view.getUint32(i, true) === ZIP_EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }

  if (eocdOffset >= 0) {
    const entryCount = view.getUint16(eocdOffset + 10, true);
    const centralOffset = view.getUint32(eocdOffset + 16, true);
    if (entryCount !== 0xffff && centralOffset < zipBytes.byteLength) {
      interface CentralEntry {
        name: string;
        flags: number;
        method: number;
        compressedSize: number;
        localOffset: number;
      }
      const entries: CentralEntry[] = [];
      let pos = centralOffset;
      let validCentral = true;
      for (let idx = 0; idx < entryCount; idx += 1) {
        if (pos + 46 > zipBytes.byteLength || view.getUint32(pos, true) !== ZIP_CENTRAL_SIG) {
          validCentral = false;
          break;
        }
        const flags = view.getUint16(pos + 8, true);
        const method = view.getUint16(pos + 10, true);
        const compressedSize = view.getUint32(pos + 20, true);
        const nameLen = view.getUint16(pos + 28, true);
        const extraLen = view.getUint16(pos + 30, true);
        const commentLen = view.getUint16(pos + 32, true);
        const localOffset = view.getUint32(pos + 42, true);
        if (pos + 46 + nameLen > zipBytes.byteLength) {
          validCentral = false;
          break;
        }
        const name = decoder.decode(zipBytes.subarray(pos + 46, pos + 46 + nameLen)).replace(/\\/g, '/');
        entries.push({ name, flags, method, compressedSize, localOffset });
        pos += 46 + nameLen + extraLen + commentLen;
      }

      if (validCentral) {
        const sortedBoundaries = [
          ...new Set([...entries.map((entry) => entry.localOffset), centralOffset]),
        ].sort((a, b) => a - b);

        for (const entry of entries) {
          if (!entry.name.startsWith('word/media/') || !entry.name.endsWith('.png')) continue;
          if (
            entry.localOffset + 30 > zipBytes.byteLength
            || view.getUint32(entry.localOffset, true) !== ZIP_LOCAL_SIG
          ) {
            return null;
          }
          const localFlags = view.getUint16(entry.localOffset + 6, true);
          const localMethod = view.getUint16(entry.localOffset + 8, true);
          const localCompressedSize = view.getUint32(entry.localOffset + 18, true);
          const localNameLen = view.getUint16(entry.localOffset + 26, true);
          const localExtraLen = view.getUint16(entry.localOffset + 28, true);
          const combinedFlags = entry.flags | localFlags;
          if ((combinedFlags & ZIP_FLAG_ENCRYPTED) !== 0) return null;

          const dataStart = entry.localOffset + 30 + localNameLen + localExtraLen;
          if (dataStart > zipBytes.byteLength) return null;

          const nextBoundary = sortedBoundaries.find((offset) => offset > entry.localOffset) ?? centralOffset;
          const hasDataDescriptor = (combinedFlags & ZIP_FLAG_DATA_DESCRIPTOR) !== 0;
          const method = entry.method || localMethod;

          let dataEnd: number | null = null;
          if (entry.compressedSize > 0 && entry.compressedSize !== 0xffff_ffff) {
            dataEnd = dataStart + entry.compressedSize;
          } else if (!hasDataDescriptor) {
            dataEnd = dataStart + localCompressedSize;
          } else {
            dataEnd = resolveDataDescriptorPayloadEnd(view, dataStart, Math.min(nextBoundary, zipBytes.byteLength));
          }
          if (dataEnd === null || dataEnd > nextBoundary || dataEnd > zipBytes.byteLength) return null;

          const decoded = await decodePngCandidate(zipBytes, method, dataStart, dataEnd);
          if (decoded !== null) return decoded;
          return null;
        }
        return null;
      }
    }
  }

  // Fallback for streaming ZIP buffers without EOCD: scan Local File Headers sequentially.
  let cursor = 0;
  while (cursor + 30 <= zipBytes.byteLength && view.getUint32(cursor, true) === ZIP_LOCAL_SIG) {
    const localFlags = view.getUint16(cursor + 6, true);
    if ((localFlags & ZIP_FLAG_ENCRYPTED) !== 0) return null;
    const method = view.getUint16(cursor + 8, true);
    const localCompressedSize = view.getUint32(cursor + 18, true);
    const nameLen = view.getUint16(cursor + 26, true);
    const extraLen = view.getUint16(cursor + 28, true);
    const headerEnd = cursor + 30 + nameLen + extraLen;
    if (headerEnd > zipBytes.byteLength) return null;
    const name = decoder.decode(zipBytes.subarray(cursor + 30, cursor + 30 + nameLen)).replace(/\\/g, '/');
    const hasDataDescriptor = (localFlags & ZIP_FLAG_DATA_DESCRIPTOR) !== 0;

    let dataEnd: number | null = null;
    let nextEntryPos: number;
    if (!hasDataDescriptor) {
      dataEnd = headerEnd + localCompressedSize;
      nextEntryPos = dataEnd;
    } else {
      dataEnd = resolveDataDescriptorPayloadEnd(view, headerEnd, zipBytes.byteLength);
      if (dataEnd === null) return null;
      const hasSig = dataEnd + 16 <= zipBytes.byteLength && view.getUint32(dataEnd, true) === ZIP_DATA_DESC_SIG;
      nextEntryPos = dataEnd + (hasSig ? 16 : 12);
    }
    if (dataEnd > zipBytes.byteLength) return null;

    if (name.startsWith('word/media/') && name.endsWith('.png')) {
      return decodePngCandidate(zipBytes, method, headerEnd, dataEnd);
    }
    cursor = nextEntryPos;
  }
  return null;
}

async function renderImageBlock(
  block: JsonObject,
  maxWidthTwips: number,
  writer: Pick<NativeOfficeWriter, 'generateDocx'>,
): Promise<Paragraph[]> {
  const data = strField(block, 'data').trim();
  const alt = sanitizeXml10Text(strField(block, 'alt')).trim();
  const caption = sanitizeXml10Text(strField(block, 'caption')).trim();
  const paragraphs: Paragraph[] = [];

  let extracted: { png: Uint8Array; width: number; height: number } | null = null;
  if (data !== '') {
    const miniDocx = await writer.generateDocx({
      blocks: [{ type: 'image', data, ...(alt ? { alt } : {}) }],
    });
    extracted = await extractFirstPngFromDocxZip(miniDocx);
  }

  if (extracted === null) {
    paragraphs.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 80, after: caption ? 40 : 120 },
        children: [
          safeTextRun({
            text: alt === '' ? '[image]' : `[${alt}]`,
            font: BODY_FONT,
            size: 20,
            color: '71717A',
          }),
        ],
      }),
    );
  } else {
    const maxEmu = Math.max(1, maxWidthTwips) * 635;
    const rawW = extracted.width * 9525;
    const rawH = extracted.height * 9525;
    const finalW = Math.min(rawW, maxEmu);
    const finalH = rawW <= maxEmu ? rawH : Math.max(1, Math.floor((rawH * maxEmu) / rawW));
    paragraphs.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        keepNext: caption !== '',
        spacing: { before: 100, after: caption ? 40 : 120 },
        children: [
          new ImageRun({
            type: 'png',
            data: extracted.png,
            transformation: { width: finalW / 9525, height: finalH / 9525 },
          }),
        ],
      }),
    );
  }

  if (caption !== '') {
    paragraphs.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 140 },
        children: [
          safeTextRun({
            text: caption,
            font: BODY_FONT,
            size: 19,
            italics: true,
            color: '52525B',
          }),
        ],
      }),
    );
  }
  return paragraphs;
}

function renderCalloutTable(block: JsonObject, widthTwips: number, isEnglish: boolean): Table {
  const kind = strField(block, 'calloutType') || 'note';
  const palette = CALLOUT_PALETTE[kind] ?? DEFAULT_CALLOUT_PALETTE;
  const fallbackTitle = isEnglish ? 'Note' : '提示';
  const title = sanitizeXml10Text(strField(block, 'title')).trim() || fallbackTitle;
  const bodyText = sanitizeXml10Text(strField(block, 'text'));
  const hasBody = bodyText.trim() !== '' || Array.isArray(field(block, 'runs'));

  const cellChildren: Paragraph[] = [
    new Paragraph({
      keepNext: hasBody,
      spacing: { before: 20, after: hasBody ? 60 : 20, line: 300, lineRule: LineRuleType.AT_LEAST },
      children: [
        safeTextRun({
          text: title,
          font: BODY_FONT,
          bold: true,
          size: 21,
          color: palette.titleColor,
        }),
      ],
    }),
  ];

  if (hasBody) {
    cellChildren.push(
      renderRichParagraph(
        block,
        { size: 21, color: '27272A' },
        { spacing: { after: 20, line: 320, lineRule: LineRuleType.AT_LEAST } },
      ),
    );
  }

  return new Table({
    width: { size: widthTwips, type: WidthType.DXA },
    layout: TableLayoutType.FIXED,
    columnWidths: [widthTwips],
    borders: {
      top: NONE_BORDER,
      bottom: NONE_BORDER,
      right: NONE_BORDER,
      insideHorizontal: NONE_BORDER,
      insideVertical: NONE_BORDER,
      left: { style: BorderStyle.SINGLE, size: 24, color: palette.border },
    },
    rows: [
      new TableRow({
        cantSplit: true,
        children: [
          new TableCell({
            width: { size: widthTwips, type: WidthType.DXA },
            shading: { type: ShadingType.CLEAR, color: 'auto', fill: palette.fill },
            margins: { top: 120, bottom: 120, left: 200, right: 160 },
            children: cellChildren,
          }),
        ],
      }),
    ],
  });
}

function renderCodeTable(block: JsonObject, widthTwips: number): Table {
  const codeText = strField(block, 'text').replace(/\t/g, '    ');
  const lang = sanitizeXml10Text(strField(block, 'lang')).trim();
  const rawLines = codeText.split(/\r?\n/u).map((line) => sanitizeXml10Text(line));
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === '') rawLines.pop();

  const paragraphs: Paragraph[] = [];
  if (lang !== '') {
    paragraphs.push(
      new Paragraph({
        keepNext: true,
        spacing: { after: 60 },
        children: [
          safeTextRun({
            text: lang.toUpperCase(),
            font: CODE_FONT,
            size: 16,
            bold: true,
            color: '71717A',
          }),
        ],
      }),
    );
  }

  for (let i = 0; i < rawLines.length; i += 1) {
    paragraphs.push(
      new Paragraph({
        keepLines: true,
        spacing: {
          after: i === rawLines.length - 1 ? 0 : 20,
          line: 260,
          lineRule: LineRuleType.AT_LEAST,
        },
        children: [
          safeTextRun({
            text: rawLines[i] === '' ? ' ' : rawLines[i],
            font: CODE_FONT,
            size: 19,
            color: '18181B',
          }),
        ],
      }),
    );
  }

  const border = { style: BorderStyle.SINGLE, size: 6, color: 'E4E4E7' } as const;
  return new Table({
    width: { size: widthTwips, type: WidthType.DXA },
    layout: TableLayoutType.FIXED,
    columnWidths: [widthTwips],
    borders: {
      top: border,
      bottom: border,
      left: border,
      right: border,
      insideHorizontal: NONE_BORDER,
      insideVertical: NONE_BORDER,
    },
    rows: [
      new TableRow({
        children: [
          new TableCell({
            width: { size: widthTwips, type: WidthType.DXA },
            shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'FAFAFA' },
            margins: { top: 120, bottom: 120, left: 160, right: 160 },
            children: paragraphs,
          }),
        ],
      }),
    ],
  });
}

function renderDataTable(block: JsonObject, widthTwips: number): DocElement[] {
  const out: DocElement[] = [];
  const caption = sanitizeXml10Text(strField(block, 'caption')).trim();
  if (caption !== '') {
    out.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        keepNext: true,
        spacing: { before: 120, after: 60 },
        children: [safeTextRun({ text: caption, font: BODY_FONT, bold: true, size: 20, color: '18181B' })],
      }),
    );
  }

  const rawRichRows = field(block, 'richRows');
  const plainRows = arrayField(block, 'rows');
  const sourceRows = Array.isArray(rawRichRows) && rawRichRows.length > 0 ? rawRichRows : plainRows;
  const colCount = Math.max(
    1,
    sourceRows.reduce<number>((max, r) => (Array.isArray(r) ? Math.max(max, r.length) : max), 0),
  );
  const colWidth = Math.max(400, Math.floor(widthTwips / colCount));
  const columnWidths = Array.from({ length: colCount }, (_, idx) =>
    idx === colCount - 1 ? Math.max(400, widthTwips - colWidth * (colCount - 1)) : colWidth,
  );
  const hasHeader = boolField(block, 'header');
  const gridBorder = { style: BorderStyle.SINGLE, size: 6, color: 'D4D4D8' } as const;
  const tableBorders: ITableBordersOptions = {
    top: gridBorder,
    bottom: gridBorder,
    left: gridBorder,
    right: gridBorder,
    insideHorizontal: gridBorder,
    insideVertical: gridBorder,
  };

  const rows: TableRow[] = [];
  for (let rowIdx = 0; rowIdx < sourceRows.length; rowIdx += 1) {
    const rawCells = Array.isArray(sourceRows[rowIdx]) ? (sourceRows[rowIdx] as unknown[]) : [];
    if (rawCells.length === 0) continue;
    const isHeaderRow = hasHeader && rowIdx === 0;
    const cells: TableCell[] = [];
    for (let colIdx = 0; colIdx < colCount; colIdx += 1) {
      const cellVal = rawCells[colIdx];
      const cellObj = asObject(cellVal) ?? { text: typeof cellVal === 'string' ? cellVal : '' };
      const w = columnWidths[colIdx] ?? colWidth;
      cells.push(
        new TableCell({
          width: { size: w, type: WidthType.DXA },
          ...(isHeaderRow
            ? { shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'F4F4F5' } }
            : {}),
          margins: { top: 80, bottom: 80, left: 110, right: 110 },
          children: [
            renderRichParagraph(
              cellObj,
              {
                size: 20,
                bold: isHeaderRow,
                color: '18181B',
              },
              {
                spacing: { after: 0, line: 280, lineRule: LineRuleType.AT_LEAST },
              },
            ),
          ],
        }),
      );
    }
    rows.push(
      new TableRow({
        tableHeader: isHeaderRow,
        cantSplit: true,
        children: cells,
      }),
    );
  }

  if (rows.length > 0) {
    out.push(
      new Table({
        width: { size: widthTwips, type: WidthType.DXA },
        layout: TableLayoutType.FIXED,
        columnWidths,
        borders: tableBorders,
        rows,
      }),
    );
    out.push(new Paragraph({ spacing: { after: 80 }, children: [] }));
  }
  return out;
}

const BULLET_LIST_REF = 'ds-bullet-list';
const ORDERED_LIST_REF = 'ds-ordered-list';

function buildDocumentNumbering(): INumberingOptions {
  const bulletGlyphs = ['\u2022', '\u25E6', '\u25AA', '\u2022', '\u25E6', '\u25AA'];
  const orderedFormats = [
    LevelFormat.DECIMAL,
    LevelFormat.LOWER_LETTER,
    LevelFormat.LOWER_ROMAN,
    LevelFormat.DECIMAL,
    LevelFormat.LOWER_LETTER,
    LevelFormat.LOWER_ROMAN,
  ];
  return {
    config: [
      {
        reference: BULLET_LIST_REF,
        levels: bulletGlyphs.map((glyph, level) => ({
          level,
          format: LevelFormat.BULLET,
          text: glyph,
          alignment: AlignmentType.LEFT,
          style: {
            paragraph: {
              indent: { left: 360 * (level + 1), hanging: 260 },
            },
            run: {
              font: BODY_FONT,
              size: 22,
              color: '3F3F46',
            },
          },
        })),
      },
      {
        reference: ORDERED_LIST_REF,
        levels: orderedFormats.map((format, level) => ({
          level,
          format,
          text: `%${level + 1}.`,
          alignment: AlignmentType.LEFT,
          style: {
            paragraph: {
              indent: { left: 360 * (level + 1), hanging: 260 },
            },
            run: {
              font: BODY_FONT,
              size: 22,
              color: '3F3F46',
            },
          },
        })),
      },
    ],
  };
}

function renderListBlock(block: JsonObject, allocateOrderedInstance: () => number): Paragraph[] {
  const richItems = field(block, 'richItems');
  const orderedTop = boolField(block, 'ordered');
  const out: Paragraph[] = [];
  let orderedInstance: number | null = null;
  const ensureOrderedInstance = (): number => {
    if (orderedInstance === null) orderedInstance = allocateOrderedInstance();
    return orderedInstance;
  };

  if (Array.isArray(richItems) && richItems.length > 0) {
    for (let idx = 0; idx < richItems.length; idx += 1) {
      const item = asObject(richItems[idx]);
      if (item === null) continue;
      const depth = typeof item.depth === 'number' && item.depth >= 0 ? Math.min(5, Math.trunc(item.depth)) : 0;
      const isOrdered = item.ordered === true;
      const checked = item.checked;

      const runs = field(item, 'runs');
      const bodyChildren = Array.isArray(runs) && runs.length > 0
        ? buildRunsChildren(runs, { size: 22, color: '18181B' })
        : buildFallbackInlineChildren(strField(item, 'text'), { size: 22, color: '18181B' });

      if (checked === true || checked === false) {
        const checkPrefix = checked ? '☑ ' : '☐ ';
        out.push(
          new Paragraph({
            indent: { left: 360 * (depth + 1), hanging: 260 },
            spacing: { after: 70, line: 320, lineRule: LineRuleType.AT_LEAST },
            children: [
              safeTextRun({ text: checkPrefix, font: BODY_FONT, size: 22, color: '3F3F46' }),
              ...bodyChildren,
            ],
          }),
        );
      } else {
        out.push(
          new Paragraph({
            numbering: isOrdered
              ? { reference: ORDERED_LIST_REF, level: depth, instance: ensureOrderedInstance() }
              : { reference: BULLET_LIST_REF, level: depth },
            spacing: { after: 70, line: 320, lineRule: LineRuleType.AT_LEAST },
            children: bodyChildren,
          }),
        );
      }
    }
    return out;
  }

  const items = arrayField(block, 'items');
  items.forEach((rawItem) => {
    const rawStr = typeof rawItem === 'string' ? rawItem : '';
    const leadingSpaces = rawStr.match(/^ +/)?.[0].length ?? 0;
    const depth = Math.min(5, Math.floor(leadingSpaces / 4));
    const trimmed = rawStr.trim().replace(/^–\s+/, '');
    const isOrdered = depth === 0 && orderedTop;
    out.push(
      new Paragraph({
        numbering: isOrdered
          ? { reference: ORDERED_LIST_REF, level: depth, instance: ensureOrderedInstance() }
          : { reference: BULLET_LIST_REF, level: depth },
        spacing: { after: 70, line: 320, lineRule: LineRuleType.AT_LEAST },
        children: buildFallbackInlineChildren(trimmed, { size: 22, color: '18181B' }),
      }),
    );
  });
  return out;
}

async function renderFlowBlocks(
  blocks: unknown[],
  widthTwips: number,
  isEnglish: boolean,
  writer: Pick<NativeOfficeWriter, 'generateDocx'>,
  allocateOrderedInstance: () => number,
): Promise<DocElement[]> {
  const children: DocElement[] = [];
  const headingSizes: Record<number, number> = { 1: 34, 2: 29, 3: 25, 4: 23, 5: 22, 6: 21 };

  for (const raw of blocks) {
    const block = asObject(raw);
    if (block === null) continue;
    const type = strField(block, 'type');

    switch (type) {
      case 'heading': {
        const rawLevel = field(block, 'level');
        const level = typeof rawLevel === 'number' && Number.isFinite(rawLevel)
          ? Math.min(6, Math.max(1, Math.trunc(rawLevel)))
          : 1;
        children.push(
          renderRichParagraph(
            block,
            { bold: true, size: headingSizes[level] ?? 22, color: '09090B' },
            {
              style: `Heading${level}`,
              keepNext: true,
              spacing: { before: level <= 2 ? 220 : 160, after: 90, line: 320, lineRule: LineRuleType.AT_LEAST },
            },
          ),
        );
        break;
      }
      case 'paragraph': {
        const role = strField(block, 'role');
        if (role === 'note') {
          children.push(
            new Table({
              width: { size: widthTwips, type: WidthType.DXA },
              layout: TableLayoutType.FIXED,
              columnWidths: [widthTwips],
              borders: {
                top: NONE_BORDER,
                bottom: NONE_BORDER,
                right: NONE_BORDER,
                insideHorizontal: NONE_BORDER,
                insideVertical: NONE_BORDER,
                left: { style: BorderStyle.SINGLE, size: 18, color: 'A1A1AA' },
              },
              rows: [
                new TableRow({
                  children: [
                    new TableCell({
                      width: { size: widthTwips, type: WidthType.DXA },
                      shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'FAFAFA' },
                      margins: { top: 80, bottom: 80, left: 180, right: 120 },
                      children: [
                        renderRichParagraph(
                          block,
                          { size: 21, color: '3F3F46', italics: true },
                          { spacing: { after: 0, line: 320, lineRule: LineRuleType.AT_LEAST } },
                        ),
                      ],
                    }),
                  ],
                }),
              ],
            }),
          );
          children.push(new Paragraph({ spacing: { after: 80 }, children: [] }));
        } else if (role === 'caption') {
          children.push(
            renderRichParagraph(
              block,
              { size: 19, italics: true, color: '52525B' },
              { alignment: AlignmentType.CENTER, spacing: { after: 120 } },
            ),
          );
        } else {
          children.push(
            renderRichParagraph(block, {
              size: 22,
              color: '18181B',
              bold: boolField(block, 'bold'),
            }),
          );
        }
        break;
      }
      case 'callout':
        children.push(renderCalloutTable(block, widthTwips, isEnglish));
        children.push(new Paragraph({ spacing: { after: 90 }, children: [] }));
        break;
      case 'list':
        children.push(...renderListBlock(block, allocateOrderedInstance));
        break;
      case 'table':
        children.push(...renderDataTable(block, widthTwips));
        break;
      case 'code':
        children.push(renderCodeTable(block, widthTwips));
        children.push(new Paragraph({ spacing: { after: 90 }, children: [] }));
        break;
      case 'math': {
        const latex = strField(block, 'text').trim();
        if (latex !== '') {
          children.push(
            new Paragraph({
              alignment: AlignmentType.CENTER,
              spacing: { before: 120, after: 120 },
              children: [latexToOmMl(latex)],
            }),
          );
        }
        break;
      }
      case 'image':
        children.push(...(await renderImageBlock(block, widthTwips, writer)));
        break;
      case 'pagebreak':
        children.push(new Paragraph({ children: [new PageBreak()] }));
        break;
      default: {
        const fallback = strField(block, 'text');
        if (fallback !== '') {
          children.push(renderRichParagraph(block, { size: 22, color: '18181B' }));
        }
      }
    }
  }
  return children;
}

/** Extract concise cue terms (bold/highlighted/wikilink phrases) from a Cornell section's blocks. */
function extractSectionCueTerms(sectionBlocks: JsonObject[]): string[] {
  const seen = new Set<string>();
  const cues: string[] = [];

  const scanRuns = (runs: unknown[]) => {
    for (const raw of runs) {
      const r = asObject(raw);
      if (r === null) continue;
      if (r.bold === true || r.highlight === true || typeof r.wikilink === 'string') {
        const label = strField(r, 'text').trim();
        const wl = strField(r, 'wikilink').trim();
        const term = wl !== '' && wl !== label ? `${label} (${wl})` : label;
        if (term.length >= 2 && term.length <= 48 && !seen.has(term)) {
          seen.add(term);
          cues.push(term);
          if (cues.length >= 5) return;
        }
      }
    }
  };

  for (const b of sectionBlocks) {
    if (cues.length >= 5) break;
    if (b.type === 'callout') {
      const calloutTitle = strField(b, 'title').trim();
      if (calloutTitle && !seen.has(calloutTitle)) {
        seen.add(calloutTitle);
        cues.push(calloutTitle);
      }
    }
    const runs = field(b, 'runs');
    if (Array.isArray(runs)) scanRuns(runs);
    const richItems = field(b, 'richItems');
    if (Array.isArray(richItems)) {
      for (const item of richItems) {
        const itemRuns = field(item, 'runs');
        if (Array.isArray(itemRuns)) scanRuns(itemRuns);
        if (cues.length >= 5) break;
      }
    }
  }
  return cues.slice(0, 5);
}

interface CornellSection {
  cueHeading: string;
  cueHeadingBlock: JsonObject | null;
  blocks: JsonObject[];
}

function buildCornellGridTable(
  headerCues: string,
  headerNotes: string,
  sections: CornellSection[],
  renderedSectionNotes: DocElement[][],
  cueColW: number,
  notesColW: number,
): Table {
  const totalW = cueColW + notesColW;
  const outerBorder = { style: BorderStyle.SINGLE, size: 8, color: 'CBD5E1' } as const;
  const innerHorizontal = { style: BorderStyle.SINGLE, size: 6, color: 'E2E8F0' } as const;
  const innerVertical = { style: BorderStyle.SINGLE, size: 8, color: '94A3B8' } as const;

  const headerRow = new TableRow({
    tableHeader: true,
    cantSplit: true,
    children: [
      new TableCell({
        width: { size: cueColW, type: WidthType.DXA },
        shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'F1F5F9' },
        margins: { top: 100, bottom: 100, left: 140, right: 120 },
        children: [
          new Paragraph({
            spacing: { after: 0 },
            children: [safeTextRun({ text: headerCues, font: BODY_FONT, bold: true, size: 20, color: '334155' })],
          }),
        ],
      }),
      new TableCell({
        width: { size: notesColW, type: WidthType.DXA },
        shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'F1F5F9' },
        margins: { top: 100, bottom: 100, left: 180, right: 140 },
        children: [
          new Paragraph({
            spacing: { after: 0 },
            children: [safeTextRun({ text: headerNotes, font: BODY_FONT, bold: true, size: 20, color: '334155' })],
          }),
        ],
      }),
    ],
  });

  const bodyRows: TableRow[] = sections.map((sec, idx) => {
    const cueChildren: Paragraph[] = [];
    const cueHeadingRuns = sec.cueHeadingBlock !== null ? field(sec.cueHeadingBlock, 'runs') : undefined;
    if (sec.cueHeading !== '' || (Array.isArray(cueHeadingRuns) && cueHeadingRuns.length > 0)) {
      if (sec.cueHeadingBlock !== null && Array.isArray(cueHeadingRuns) && cueHeadingRuns.length > 0) {
        cueChildren.push(
          renderRichParagraph(
            sec.cueHeadingBlock,
            { bold: true, size: 21, color: '0F172A' },
            { spacing: { after: 80, line: 300, lineRule: LineRuleType.AT_LEAST } },
          ),
        );
      } else {
        cueChildren.push(
          new Paragraph({
            spacing: { after: 80, line: 300, lineRule: LineRuleType.AT_LEAST },
            children: [
              safeTextRun({
                text: sec.cueHeading,
                font: BODY_FONT,
                bold: true,
                size: 21,
                color: '0F172A',
              }),
            ],
          }),
        );
      }
    }
    const cueTerms = extractSectionCueTerms(sec.blocks);
    for (const term of cueTerms) {
      if (term === sec.cueHeading) continue;
      cueChildren.push(
        new Paragraph({
          indent: { left: 180, hanging: 140 },
          spacing: { after: 50, line: 270, lineRule: LineRuleType.AT_LEAST },
          children: [
            safeTextRun({ text: '• ', font: BODY_FONT, size: 19, color: '64748B' }),
            safeTextRun({ text: term, font: BODY_FONT, size: 19, color: '334155' }),
          ],
        }),
      );
    }
    if (cueChildren.length === 0) {
      cueChildren.push(new Paragraph({ spacing: { after: 120 }, children: [] }));
    }

    const notesChildren = renderedSectionNotes[idx] ?? [];
    return new TableRow({
      children: [
        new TableCell({
          width: { size: cueColW, type: WidthType.DXA },
          shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'FAFAFA' },
          margins: { top: 140, bottom: 140, left: 140, right: 120 },
          children: cueChildren,
        }),
        new TableCell({
          width: { size: notesColW, type: WidthType.DXA },
          margins: { top: 140, bottom: 140, left: 180, right: 140 },
          children: notesChildren.length > 0 ? notesChildren : [new Paragraph({ children: [] })],
        }),
      ],
    });
  });

  return new Table({
    width: { size: totalW, type: WidthType.DXA },
    layout: TableLayoutType.FIXED,
    columnWidths: [cueColW, notesColW],
    borders: {
      top: outerBorder,
      bottom: outerBorder,
      left: outerBorder,
      right: outerBorder,
      insideHorizontal: innerHorizontal,
      insideVertical: innerVertical,
    },
    rows: [headerRow, ...bodyRows],
  });
}

function buildCornellSummaryTable(summaryHeader: string, summaryPrompt: string, totalW: number): Table {
  const boxBorder = { style: BorderStyle.SINGLE, size: 10, color: '64748B' } as const;
  const ruledLine = { style: BorderStyle.SINGLE, size: 4, color: 'E2E8F0' } as const;

  return new Table({
    width: { size: totalW, type: WidthType.DXA },
    layout: TableLayoutType.FIXED,
    columnWidths: [totalW],
    borders: {
      top: boxBorder,
      bottom: boxBorder,
      left: boxBorder,
      right: boxBorder,
      insideHorizontal: NONE_BORDER,
      insideVertical: NONE_BORDER,
    },
    rows: [
      new TableRow({
        cantSplit: true,
        children: [
          new TableCell({
            width: { size: totalW, type: WidthType.DXA },
            shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'F8FAFC' },
            margins: { top: 130, bottom: 140, left: 180, right: 180 },
            children: [
              new Paragraph({
                keepNext: true,
                spacing: { after: 50 },
                children: [
                  safeTextRun({ text: summaryHeader, font: BODY_FONT, bold: true, size: 21, color: '0F172A' }),
                ],
              }),
              new Paragraph({
                keepNext: true,
                spacing: { after: 100 },
                children: [
                  safeTextRun({ text: summaryPrompt, font: BODY_FONT, italics: true, size: 18, color: '64748B' }),
                ],
              }),
              new Paragraph({ border: { bottom: ruledLine }, spacing: { before: 180, after: 60 }, children: [] }),
              new Paragraph({ border: { bottom: ruledLine }, spacing: { before: 180, after: 60 }, children: [] }),
              new Paragraph({ border: { bottom: ruledLine }, spacing: { before: 180, after: 20 }, children: [] }),
            ],
          }),
        ],
      }),
    ],
  });
}

function buildPageFooter(template: string): Footer {
  const parts = template.split('{{current}}');
  const prefix = parts[0] ?? '';
  const suffix = parts.length > 1 ? parts.slice(1).join('') : '';
  return new Footer({
    children: [
      new Paragraph({
        alignment: AlignmentType.RIGHT,
        children: [
          ...(prefix ? [safeTextRun({ text: prefix, font: BODY_FONT, size: 18, color: '71717A' })] : []),
          safeTextRun({ children: [PageNumber.CURRENT], font: BODY_FONT, size: 18, color: '71717A' }),
          ...(suffix ? [safeTextRun({ text: suffix, font: BODY_FONT, size: 18, color: '71717A' })] : []),
        ],
      }),
    ],
  });
}

async function generateRichDocxV2(
  specObj: JsonObject,
  writer: Pick<NativeOfficeWriter, 'generateDocx'>,
): Promise<Uint8Array> {
  const locale = strField(specObj, 'locale') || 'zh-CN';
  const isEnglish = locale.toLowerCase().startsWith('en');
  const isCornell = strField(specObj, 'layout') === 'cornell';
  const labels = asObject(field(specObj, 'labels'));

  const cuesHeader = strField(labels, 'cornellCuesHeader') || (isEnglish ? 'Cues & Questions' : '线索与疑问');
  const notesHeader = strField(labels, 'cornellNotesHeader') || (isEnglish ? 'Lecture & Study Notes' : '课堂与精读笔记');
  const summaryHeader = strField(labels, 'cornellSummaryHeader') || (isEnglish ? 'Key Summary & Review' : '核心总结与复盘');
  const summaryPrompt = strField(labels, 'cornellSummaryPrompt')
    || (isEnglish
      ? 'Summarize the core takeaways, edge cases, and open questions in your own words:'
      : '用自己的话概括本节主线、易错边界与待巩固问题：');
  const footerTemplate = strField(labels, 'pageFooterTemplate') || (isEnglish ? 'Page {{current}}' : '第 {{current}} 页');

  const title = sanitizeXml10Text(strField(specObj, 'title')).trim();
  const subtitle = sanitizeXml10Text(strField(specObj, 'subtitle')).trim();
  const date = sanitizeXml10Text(strField(specObj, 'date')).trim();
  const rawBlocks = arrayField(specObj, 'blocks');

  const children: DocElement[] = [];
  let nextOrderedListInstance = 0;
  const allocateOrderedInstance = (): number => {
    nextOrderedListInstance += 1;
    return nextOrderedListInstance;
  };

  if (isCornell) {
    const totalW = 9386; // A4 11906 - 2 * 1260 twips (~165.5mm)
    const cueColW = 2440; // ~26%
    const notesColW = totalW - cueColW; // 6946 twips (~74%)
    const notesInnerW = notesColW - 320;

    if (title !== '') {
      children.push(
        new Paragraph({
          style: 'Title',
          keepNext: true,
          spacing: { before: 40, after: subtitle || date ? 60 : 160 },
          border: subtitle || date
            ? undefined
            : { bottom: { style: BorderStyle.SINGLE, size: 12, color: '0F172A', space: 6 } },
          children: [safeTextRun({ text: title, font: BODY_FONT, bold: true, size: 38, color: '0F172A' })],
        }),
      );
    }
    const metaLine = [subtitle, date].filter(Boolean).join('  ·  ');
    if (metaLine !== '') {
      children.push(
        new Paragraph({
          keepNext: true,
          spacing: { after: 180 },
          border: { bottom: { style: BorderStyle.SINGLE, size: 12, color: '0F172A', space: 6 } },
          children: [safeTextRun({ text: metaLine, font: BODY_FONT, size: 20, color: '475569' })],
        }),
      );
    }

    // Group blocks into page-break segments, and within each segment split Cornell rows on level-1 headings
    let currentSeg: JsonObject[] = [];
    const pageSegments: JsonObject[][] = [currentSeg];
    for (const raw of rawBlocks) {
      const b = asObject(raw);
      if (b === null) continue;
      if (b.type === 'pagebreak') {
        currentSeg = [];
        pageSegments.push(currentSeg);
      } else {
        currentSeg.push(b);
      }
    }

    for (let segIdx = 0; segIdx < pageSegments.length; segIdx += 1) {
      const segBlocks = pageSegments[segIdx] ?? [];
      if (segIdx > 0) {
        children.push(new Paragraph({ children: [new PageBreak()] }));
      }
      if (segBlocks.length === 0) continue;

      const sections: CornellSection[] = [];
      let currentSec: CornellSection | null = null;
      for (const b of segBlocks) {
        if (b.type === 'heading' && field(b, 'level') === 1) {
          currentSec = { cueHeading: sanitizeXml10Text(strField(b, 'text')).trim(), cueHeadingBlock: b, blocks: [] };
          sections.push(currentSec);
        } else {
          if (currentSec === null) {
            currentSec = { cueHeading: '', cueHeadingBlock: null, blocks: [] };
            sections.push(currentSec);
          }
          currentSec.blocks.push(b);
        }
      }

      const renderedSectionNotes: DocElement[][] = [];
      for (const sec of sections) {
        renderedSectionNotes.push(
          await renderFlowBlocks(sec.blocks, notesInnerW, isEnglish, writer, allocateOrderedInstance),
        );
      }

      children.push(
        buildCornellGridTable(cuesHeader, notesHeader, sections, renderedSectionNotes, cueColW, notesColW),
      );
      children.push(new Paragraph({ spacing: { after: 140 }, children: [] }));
    }

    children.push(buildCornellSummaryTable(summaryHeader, summaryPrompt, totalW));

    const doc = new Document({
      numbering: buildDocumentNumbering(),
      sections: [
        {
          properties: {
            page: {
              size: { width: 11906, height: 16838 },
              margin: { top: 1440, bottom: 1440, left: 1260, right: 1260, header: 720, footer: 840, gutter: 0 },
            },
          },
          footers: { default: buildPageFooter(footerTemplate) },
          children,
        },
      ],
    });
    return new Uint8Array(await Packer.toArrayBuffer(doc));
  }

  // Standard Editorial Layout
  const contentW = 8504; // A4 11906 - 2 * 1701 twips
  if (title !== '') {
    children.push(
      new Paragraph({
        style: 'Heading1',
        keepNext: true,
        spacing: { before: 80, after: subtitle || date ? 60 : 200 },
        children: [safeTextRun({ text: title, font: BODY_FONT, bold: true, size: 44, color: '09090B' })],
      }),
    );
  }
  const metaLine = [subtitle, date].filter(Boolean).join('  ·  ');
  if (metaLine !== '') {
    children.push(
      new Paragraph({
        spacing: { after: 180 },
        children: [safeTextRun({ text: metaLine, font: BODY_FONT, size: 20, color: '52525B' })],
      }),
    );
  }

  children.push(...(await renderFlowBlocks(rawBlocks, contentW, isEnglish, writer, allocateOrderedInstance)));

  const doc = new Document({
    numbering: buildDocumentNumbering(),
    sections: [
      {
        properties: {
          page: {
            size: { width: 11906, height: 16838 },
            margin: { top: 1800, bottom: 1701, left: 1701, right: 1701, header: 851, footer: 992, gutter: 0 },
          },
        },
        footers: { default: buildPageFooter(footerTemplate) },
        children,
      },
    ],
  });
  return new Uint8Array(await Packer.toArrayBuffer(doc));
}

/** Returns the DOCX bytes as standard base64. */
export async function notesExportDocx(spec: unknown, deps: NotesExportDocxDeps): Promise<string> {
  // Rust takes `mut spec` by value; never mutate the caller's object.
  const owned: unknown = spec === undefined ? null : structuredClone(spec);
  await resolveNoteImages(owned, deps);
  const writer = deps.writer();
  let bytes: Uint8Array;
  try {
    if (isRichV2Spec(owned)) {
      bytes = await generateRichDocxV2(owned as JsonObject, writer);
    } else {
      bytes = await writer.generateDocx(owned);
    }
  } catch (error) {
    // handout.rs:183-187: ParsingError → AppError::internal(e.to_string()).
    throw new CommandError(AppError.internal(error instanceof Error ? error.message : String(error)));
  }
  return toBase64(bytes);
}
