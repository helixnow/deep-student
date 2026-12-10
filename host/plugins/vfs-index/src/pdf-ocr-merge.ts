/**
 * Pure incremental OCR helpers for multi-page PDFs.
 *
 * Parses all three persisted `files.ocr_pages_json` formats (legacy string array,
 * camelCase pipeline object, snake_case recovery object), identifies newly rendered
 * preview pages missing from the OCR cache, and merges incremental OCR results
 * without discarding previously recognized pages.
 */
import { rustTrim } from '../../../platform/util/portable.ts';
import { hasValidText, OCR_FAILED_MARKER } from './indexing-content.ts';
import { parsePreviewJson, type PreviewPage } from './pdf-preview.ts';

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
    if (Array.from(rustTrim(ocrPageText(page))).length >= 1) return true;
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

export interface StoredOcrState {
  readonly pages: Map<string, StoredOcrPage>;
  /**
   * Number of leading preview pages already covered by a previous OCR pass
   * (from explicit `covered_pages`/`coveredPages`, or legacy snake_case `total_pages`
   * which always recorded `preview.pages.length`). `0` when unknown.
   */
  readonly coveredPages: number;
}

/**
 * Parses `files.ocr_pages_json` into a per-page map plus legacy coverage watermark.
 *
 * - Non-empty recognized pages keep their blocks.
 * - Succeeded blank pages (`blocks: []` or `""` in legacy arrays) are retained as
 *   `blocks: []` so genuinely blank divider pages are not re-OCR'd endlessly.
 * - Failed pages (`__OCR_FAILED__` or omitted indices) are excluded so retries cover them.
 */
export function parseStoredOcrState(json: string | null | undefined): StoredOcrState {
  const result = new Map<string, StoredOcrPage>();
  if (json === null || json === undefined) return { pages: result, coveredPages: 0 };
  const trimmed = rustTrim(json);
  if (trimmed === '') return { pages: result, coveredPages: 0 };

  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return { pages: result, coveredPages: 0 };
  }

  if (Array.isArray(value)) {
    if (!value.every((item) => item === null || typeof item === 'string')) {
      return { pages: result, coveredPages: 0 };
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
    return { pages: result, coveredPages: 0 };
  }

  if (value === null || typeof value !== 'object') return { pages: result, coveredPages: 0 };
  const record = value as Record<string, unknown>;
  const rawPages = Array.isArray(record['pages']) ? record['pages'] : null;
  if (rawPages === null) return { pages: result, coveredPages: 0 };

  rawPages.forEach((entry, index) => {
    if (entry === null || typeof entry !== 'object') return;
    const pageRecord = entry as Record<string, unknown>;
    const rawIdx = pageRecord['page_index'] ?? pageRecord['pageIndex'];
    const pageIndex = typeof rawIdx === 'number' && Number.isInteger(rawIdx) && rawIdx >= 0
      ? rawIdx
      : index;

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
      finalBlocks = blockJoined.length >= textField.length
        ? blocks
        : [{ text: textField, bbox: { ...DEFAULT_BBOX } }];
    } else if (blocks.length > 0) {
      finalBlocks = blocks;
    } else if (!sawFailedMarker && rawBlocks !== null && rawBlocks.length === 0) {
      // Explicit empty `blocks: []` records a genuinely blank page that succeeded OCR.
      finalBlocks = [];
    }

    if (finalBlocks !== null) {
      result.set(ocrPageKey(pageIndex), { pageIndex, blocks: finalBlocks });
    }
  });

  const explicitCovered = record['covered_pages'] ?? record['coveredPages'];
  let coveredPages = 0;
  if (typeof explicitCovered === 'number' && Number.isInteger(explicitCovered) && explicitCovered > 0) {
    coveredPages = explicitCovered;
  } else if (typeof record['total_pages'] === 'number' && Number.isInteger(record['total_pages']) && record['total_pages'] > 0) {
    // Legacy `ocr-recovery.ts` format always set `total_pages = preview.pages.length`
    // and omitted genuinely blank pages from `pages[]`.
    coveredPages = record['total_pages'];
  }

  return { pages: result, coveredPages };
}

export function parseStoredOcrPagesMap(json: string | null | undefined): Map<string, StoredOcrPage> {
  return parseStoredOcrState(json).pages;
}

export function findMissingOcrPages(
  previewPages: readonly PreviewPage[],
  existing: ReadonlyMap<string, StoredOcrPage>,
  coveredPages = 0,
): PreviewPage[] {
  const hasCoveredWatermark = coveredPages > 0 && hasAnyNonEmptyOcrPage(existing.values());
  return previewPages.filter((page) => {
    if (existing.has(ocrPageKey(page.pageIndex))) return false;
    if (hasCoveredWatermark) {
      const idx = typeof page.pageIndex === 'bigint' ? Number(page.pageIndex) : page.pageIndex;
      if (Number.isInteger(idx) && idx >= 0 && idx < coveredPages) return false;
    }
    return true;
  });
}

export function sortStoredOcrPages(pages: Iterable<StoredOcrPage>): StoredOcrPage[] {
  return [...pages].sort((left, right) => comparePageIndex(left.pageIndex, right.pageIndex));
}

export function hasUncoveredScannedOcrPages(
  previewJson: string | null | undefined,
  ocrPagesJson: string | null | undefined,
  extractedText: string | null | undefined,
  pdfTextThreshold: number | bigint,
): boolean {
  if (hasValidText(extractedText, pdfTextThreshold)) return false;
  const preview = parsePreviewJson(previewJson ?? null);
  if (preview === null || preview.pages.length === 0) return false;
  const state = parseStoredOcrState(ocrPagesJson);
  return findMissingOcrPages(preview.pages, state.pages, state.coveredPages).length > 0;
}
