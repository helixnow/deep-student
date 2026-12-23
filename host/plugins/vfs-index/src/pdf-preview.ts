/** PdfPreviewJson/PdfPagePreview serde projection (vfs/types.rs:2849-2897). */
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { JsonReader, JsonSyntaxError, rustTrim } from '../../../platform/util/portable.ts';
import { getConfig } from '../repository/index-state.ts';

export const PDF_PREVIEW_MAX_PAGES_CONFIG_KEY = 'indexing.pdf_preview_max_pages';
/** `0` means unlimited (cover the PDF's full page count, up to `PDF_PREVIEW_HARD_CEILING`). */
export const DEFAULT_PDF_PREVIEW_MAX_PAGES = 0;
export const PDF_PREVIEW_HARD_CEILING = 65_535;

export interface PreviewPage {
  pageIndex: number | bigint;
  blobHash: string;
  width: number;
  height: number;
  mimeType: string;
  compressedBlobHash?: string;
}

export interface PreviewJson {
  pages: PreviewPage[];
  renderDpi: number;
  totalPages: number | bigint;
  renderedAt: string;
  isTruncated?: boolean;
  maxRenderedPages?: number | bigint;
}

function readUsize(reader: JsonReader): number | bigint {
  const value = reader.readUnsigned('usize', 18446744073709551615n);
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
}

const pageFields = ['pageIndex', 'blobHash', 'width', 'height', 'mimeType', 'compressedBlobHash'] as const;
function readPageField(reader: JsonReader, field: typeof pageFields[number], page: PreviewPage): void {
  switch (field) {
    case 'pageIndex': page.pageIndex = readUsize(reader); break;
    case 'blobHash': page.blobHash = reader.readString(); break;
    case 'width': page.width = Number(reader.readUnsigned('u32', 4294967295n)); break;
    case 'height': page.height = Number(reader.readUnsigned('u32', 4294967295n)); break;
    case 'mimeType': page.mimeType = reader.readString(); break;
    case 'compressedBlobHash':
      if (!reader.readOptionNone()) page.compressedBlobHash = reader.readString();
      break;
  }
}

function readPage(reader: JsonReader): PreviewPage {
  const page: PreviewPage = { pageIndex: 0, blobHash: '', width: 0, height: 0, mimeType: '' };
  if (reader.peekKind() === 'array') {
    reader.beginArray();
    let count = 0;
    while (reader.nextItem()) {
      const field = pageFields[count++];
      if (field === undefined) throw reader.error('extra PdfPagePreview element');
      readPageField(reader, field, page);
    }
    if (count < pageFields.length) throw reader.error('missing PdfPagePreview element');
  } else {
    reader.beginObject('struct PdfPagePreview');
    const seen = new Set<typeof pageFields[number]>();
    for (let key = reader.nextKey(); key !== null; key = reader.nextKey()) {
      const field = pageFields.find(value => value === key);
      if (field === undefined) { reader.skipIgnoredValue(); continue; }
      if (seen.has(field)) throw reader.fieldError(`duplicate field \`${field}\``);
      seen.add(field);
      readPageField(reader, field, page);
    }
    for (const field of pageFields.slice(0, 5)) {
      if (!seen.has(field)) throw reader.error(`missing field \`${field}\``);
    }
  }
  return page;
}

const previewFields = ['pages', 'renderDpi', 'totalPages', 'renderedAt', 'isTruncated', 'maxRenderedPages'] as const;
function readPreviewField(reader: JsonReader, field: typeof previewFields[number], preview: PreviewJson): void {
  switch (field) {
    case 'pages':
      reader.beginArray();
      while (reader.nextItem()) preview.pages.push(readPage(reader));
      break;
    case 'renderDpi': preview.renderDpi = Number(reader.readUnsigned('u32', 4294967295n)); break;
    case 'totalPages': preview.totalPages = readUsize(reader); break;
    case 'renderedAt': preview.renderedAt = reader.readString(); break;
    case 'isTruncated': preview.isTruncated = reader.readBool(); break;
    case 'maxRenderedPages': preview.maxRenderedPages = readUsize(reader); break;
  }
}

/** All-or-nothing serde decode; callers retain their existing invalid-preview fallback. */
export function parsePreviewJson(text: string | null): PreviewJson | null {
  if (text === null) return null;
  try {
    return decodePreviewJson(text);
  } catch (error) {
    if (error instanceof JsonSyntaxError) return null;
    throw error;
  }
}

/** `serde_json::from_str::<PdfPreviewJson>`: a malformed document throws serde's `JsonSyntaxError`. */
export function decodePreviewJson(text: string): PreviewJson {
  const reader = new JsonReader(text);
  const preview: PreviewJson = {
    pages: [], renderDpi: 0, totalPages: 0, renderedAt: '', isTruncated: false, maxRenderedPages: 0,
  };
  if (reader.peekKind() === 'array') {
    reader.beginArray();
    let count = 0;
    while (reader.nextItem()) {
      const field = previewFields[count++];
      if (field === undefined) throw reader.error('extra PdfPreviewJson element');
      readPreviewField(reader, field, preview);
    }
    if (count < 4) throw reader.error('missing PdfPreviewJson element');
  } else {
    reader.beginObject('struct PdfPreviewJson');
    const seen = new Set<typeof previewFields[number]>();
    for (let key = reader.nextKey(); key !== null; key = reader.nextKey()) {
      const field = previewFields.find(value => value === key);
      if (field === undefined) { reader.skipIgnoredValue(); continue; }
      if (seen.has(field)) throw reader.fieldError(`duplicate field \`${field}\``);
      seen.add(field);
      readPreviewField(reader, field, preview);
    }
    for (const field of previewFields.slice(0, 4)) {
      if (!seen.has(field)) throw reader.error(`missing field \`${field}\``);
    }
  }
  reader.end();
  return preview;
}

/** serde emits both default fields, omits None hashes and writes usize as JSON numbers. */
export function serializePreviewJson(preview: PreviewJson): string {
  const json = JSON as typeof JSON & { rawJSON(value: string): unknown };
  return JSON.stringify({ ...preview,
    isTruncated: preview.isTruncated ?? false, maxRenderedPages: preview.maxRenderedPages ?? 0,
  }, (_key, value: unknown) => typeof value === 'bigint' ? json.rawJSON(value.toString()) : value);
}

export function readPdfPreviewMaxPages(db: SqlExecutor): number {
  const raw = getConfig(db, PDF_PREVIEW_MAX_PAGES_CONFIG_KEY);
  if (raw === null) return DEFAULT_PDF_PREVIEW_MAX_PAGES;
  const trimmed = rustTrim(raw);
  if (trimmed === '' || trimmed.toLowerCase() === 'all') return 0;
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    if (parsed === 0) return 0;
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      return Math.min(parsed, PDF_PREVIEW_HARD_CEILING);
    }
  }
  return DEFAULT_PDF_PREVIEW_MAX_PAGES;
}

/** Limit new work by physical page number without truncating a sparse or previously expanded cache. */
export function pdfPagesWithinLimit(pages: readonly PreviewPage[], configuredMax: number): readonly PreviewPage[] {
  return configuredMax > 0 ? pages.filter(page => page.pageIndex < configuredMax) : pages;
}

export function effectivePreviewPageTarget(totalPages: number | bigint, configuredMax: number): number {
  const total = typeof totalPages === 'bigint' ? Number(totalPages) : Math.floor(totalPages);
  if (!Number.isFinite(total) || total <= 0) return 0;
  return configuredMax > 0
    ? Math.min(total, configuredMax, PDF_PREVIEW_HARD_CEILING)
    : Math.min(total, PDF_PREVIEW_HARD_CEILING);
}

/** Older file rows can contain just the number of eagerly rendered pages. */
export function knownPdfPageCount(fileCount: number | null, preview: PreviewJson | null): number | bigint {
  const count = fileCount ?? 0;
  return preview && preview.totalPages > count ? preview.totalPages : count;
}

export function needsPreviewExpansion(
  preview: PreviewJson,
  totalPages: number | bigint,
  configuredMax: number,
): boolean {
  const target = effectivePreviewPageTarget(totalPages, configuredMax);
  if (preview.pages.length < target) return true;
  // A failed page can leave a gap even when the array length meets the cap.
  for (let index = 0; index < target; index++) {
    if (Number(preview.pages[index]!.pageIndex) !== index) return true;
  }
  return false;
}
