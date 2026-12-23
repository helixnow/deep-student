/**
 * Pure incremental OCR helpers for multi-page PDFs.
 *
 * Parses all three persisted `files.ocr_pages_json` formats (legacy string array,
 * camelCase pipeline object, snake_case recovery object), identifies newly rendered
 * preview pages missing from the OCR cache, and merges incremental OCR results
 * without discarding previously recognized pages.
 */
import { rustTrim, utf8ByteLength } from '../../../platform/util/portable.ts';
import { MAX_OCR_PAGES, mixedPdfPages } from '../../vfs-repos/api.ts';
import { hasValidText, OCR_FAILED_MARKER } from './indexing-content.ts';
import { parsePreviewJson, pdfPagesWithinLimit, type PreviewPage } from './pdf-preview.ts';

export interface StoredOcrBlock {
  text: string;
  bbox: { x: number; y: number; width: number; height: number };
}

export interface StoredOcrPage {
  pageIndex: number | bigint;
  blocks: StoredOcrBlock[];
}

const DEFAULT_BBOX = { x: 0, y: 0, width: 1, height: 1 } as const;

export function ocrPageKey(pageIndex: number | bigint): string {
  return String(pageIndex);
}

export function comparePageIndex(left: number | bigint, right: number | bigint): number {
  const a = typeof left === 'bigint' ? left : BigInt(left);
  const b = typeof right === 'bigint' ? right : BigInt(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

export function ocrPageText(page: StoredOcrPage): string {
  return page.blocks
    .map((block) => rustTrim(block.text))
    .filter((part) => part !== '' && part !== OCR_FAILED_MARKER)
    .join('\n');
}

export function hasAnyNonEmptyOcrPage(pages: Iterable<StoredOcrPage>): boolean {
  for (const page of pages) {
    if (ocrPageText(page) !== '') return true;
  }
  return false;
}

function parseBbox(raw: unknown): StoredOcrBlock['bbox'] {
  if (raw === null || typeof raw !== 'object') return { ...DEFAULT_BBOX };
  const record = raw as Record<string, unknown>;
  const x = typeof record['x'] === 'number' && Number.isFinite(record['x']) ? record['x'] : 0;
  const y = typeof record['y'] === 'number' && Number.isFinite(record['y']) ? record['y'] : 0;
  const width = typeof record['width'] === 'number' && Number.isFinite(record['width']) ? record['width'] : 1;
  const height = typeof record['height'] === 'number' && Number.isFinite(record['height']) ? record['height'] : 1;
  return { x, y, width, height };
}

/**
 * Parses `files.ocr_pages_json` into a per-page map.
 *
 * - Non-empty recognized pages keep their blocks.
 * - Succeeded blank pages (`blocks: []` or `""` in legacy arrays) are retained as
 *   `blocks: []` so genuinely blank divider pages are not re-OCR'd endlessly.
 * - Failed pages (`__OCR_FAILED__` or omitted indices) are excluded so retries cover them.
 */
export function parseStoredOcrPagesMap(
  json: string | null | undefined,
  previewPages: readonly PreviewPage[] = [],
): Map<string, StoredOcrPage> {
  const result = new Map<string, StoredOcrPage>();
  if (json === null || json === undefined) return result;
  const trimmed = rustTrim(json);
  if (trimmed === '') return result;

  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return result;
  }

  if (Array.isArray(value)) {
    if (!value.every((item) => item === null || typeof item === 'string')) {
      return result;
    }
    value.forEach((item, index) => {
      if (item === null) return;
      const normalized = rustTrim(item as string);
      if (normalized === OCR_FAILED_MARKER) return;
      const blocks: StoredOcrBlock[] = normalized === ''
        ? []
        : [{ text: item as string, bbox: { ...DEFAULT_BBOX } }];
      result.set(ocrPageKey(index), { pageIndex: index, blocks });
    });
    return result;
  }

  if (value === null || typeof value !== 'object') return result;
  const record = value as Record<string, unknown>;
  const rawPages = Array.isArray(record['pages']) ? record['pages'] : null;
  if (rawPages === null) return result;

  const failed = new Set<string>();
  let maxRecordedIndex = -1;
  rawPages.forEach((entry, index) => {
    if (entry === null || typeof entry !== 'object') return;
    const pageRecord = entry as Record<string, unknown>;
    const pageIndex = (Object.hasOwn(pageRecord, 'page_index') ? pageRecord['page_index'] : pageRecord['pageIndex']) ?? index;
    if (typeof pageIndex !== 'number' || !Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= MAX_OCR_PAGES) {
      // A damaged index cannot be used to infer a successful legacy blank either.
      maxRecordedIndex = Infinity;
      return;
    }
    maxRecordedIndex = Math.max(maxRecordedIndex, pageIndex);

    const rawBlocks = Array.isArray(pageRecord['blocks']) ? pageRecord['blocks'] : null;
    const blocks: StoredOcrBlock[] = [];
    let sawFailedMarker = false;
    if (rawBlocks !== null) {
      for (const rawBlock of rawBlocks) {
        if (rawBlock === null || typeof rawBlock !== 'object') continue;
        const blockRecord = rawBlock as Record<string, unknown>;
        const textVal = blockRecord['text'];
        if (typeof textVal !== 'string') continue;
        const trimmedBlock = rustTrim(textVal);
        if (trimmedBlock === OCR_FAILED_MARKER) {
          sawFailedMarker = true;
          continue;
        }
        if (trimmedBlock !== '') {
          blocks.push({ text: trimmedBlock, bbox: parseBbox(blockRecord['bbox']) });
        }
      }
    }

    const rawText = pageRecord['text'];
    const textField = typeof rawText === 'string' ? rustTrim(rawText) : null;
    if (textField === OCR_FAILED_MARKER) sawFailedMarker = true;

    const blockJoined = blocks.map((block) => block.text).join('\n');
    let finalBlocks: StoredOcrBlock[] | null = null;
    if (textField !== null && textField !== '' && textField !== OCR_FAILED_MARKER) {
      finalBlocks = utf8ByteLength(blockJoined) >= utf8ByteLength(textField)
        ? blocks
        : [{ text: textField, bbox: { ...DEFAULT_BBOX } }];
    } else if (blocks.length > 0) {
      finalBlocks = blocks;
    } else if (!sawFailedMarker && rawBlocks !== null && rawBlocks.length === 0) {
      // Explicit empty `blocks: []` records a genuinely blank page that succeeded OCR.
      finalBlocks = [];
    }

    if (finalBlocks !== null) {
      const key = ocrPageKey(pageIndex);
      if (finalBlocks.length || !result.has(key)) result.set(key, { pageIndex, blocks: finalBlocks });
    } else {
      failed.add(ocrPageKey(pageIndex));
    }
  });

  // Older recovery records omitted successful blank pages. New writers store
  // explicit [] blocks, but their historical coverage counters also included
  // failed pages. Only the old format can imply a blank from an absent index.
  // The old count measured rendered pages, not the last page number. A
  // sparse preview (or an index beyond the count) invalidates that inference.
  const legacyTotal = record['total_pages'];
  if (!Object.hasOwn(record, 'covered_pages') && !Object.hasOwn(record, 'coveredPages')
    && typeof legacyTotal === 'number' && Number.isSafeInteger(legacyTotal) && legacyTotal > 0
    && maxRecordedIndex < legacyTotal && previewPages.length >= legacyTotal
    && previewPages.slice(0, legacyTotal).every((page, index) => Number(page.pageIndex) === index)
    && hasAnyNonEmptyOcrPage(result.values())) {
    for (const { pageIndex } of previewPages) {
      const key = ocrPageKey(pageIndex);
      if (pageIndex < legacyTotal && !result.has(key) && !failed.has(key)) {
        result.set(key, { pageIndex, blocks: [] });
      }
    }
  }
  return result;
}

export function findMissingOcrPages(
  previewPages: readonly PreviewPage[],
  existing: ReadonlyMap<string, StoredOcrPage>,
  nativePages?: readonly string[],
): PreviewPage[] {
  return previewPages.filter(page => !existing.has(ocrPageKey(page.pageIndex))
    && (!nativePages || nativePages[Number(page.pageIndex)]?.trim() === ''));
}

/** Count only the consecutive prefix of successful pages, including blank pages. */
export function coveredOcrPages(sorted: readonly StoredOcrPage[]): number {
  const gap = sorted.findIndex((page, index) => page.pageIndex !== index && page.pageIndex !== BigInt(index));
  return gap === -1 ? sorted.length : gap;
}

export function sortStoredOcrPages(pages: Iterable<StoredOcrPage>): StoredOcrPage[] {
  return [...pages].sort((left, right) => comparePageIndex(left.pageIndex, right.pageIndex));
}

export function hasUncoveredScannedOcrPages(
  previewJson: string | null | undefined,
  ocrPagesJson: string | null | undefined,
  extractedText: string | null | undefined,
  pdfTextThreshold: number | bigint,
  configuredMaxPages = 0,
): boolean {
  if (pdfTextThreshold <= 0) return false;
  const scanned = !hasValidText(extractedText, pdfTextThreshold);
  if (!scanned && !extractedText?.includes('\f')) return false;
  const preview = parsePreviewJson(previewJson ?? null);
  if (preview === null || preview.pages.length === 0) return false;
  const native = scanned ? undefined : mixedPdfPages(extractedText, preview.totalPages, configuredMaxPages);
  if (!scanned && !native) return false;
  const existing = parseStoredOcrPagesMap(ocrPagesJson, preview.pages);
  return findMissingOcrPages(pdfPagesWithinLimit(preview.pages, configuredMaxPages), existing, native).length > 0;
}
