/** Port of dstu-vfs ocr_utils::parse_ocr_pages_json. */
import { logWarn } from './logger.ts';
import { rustTrim, utf8ByteLength } from '../../../platform/util/portable.ts';

// Match the PDF reference readers. A corrupt count or index must not drive allocation.
export const MAX_OCR_PAGES = 100_000;
export const OCR_FAILED_MARKER = '__OCR_FAILED__';

/** A mixed PDF can exceed the document text threshold while individual scans have no text. */
export function mixedPdfPages(
  text: string | null | undefined, pageCount?: number | bigint | null, maxPages = 0,
): string[] | undefined {
  if (!text?.includes('\f')) return undefined;
  const pages = text.split('\f');
  if (pageCount && pages.length !== Number(pageCount)) return undefined;
  if (!pages.some((page, index) => (!maxPages || index < maxPages) && !page.trim())) return undefined;
  return pages.some(page => page.trim()) ? pages : undefined;
}

/** Only suppress identical text on the same physical page when sending both sources. */
export function distinctOcrPages(
  pages: readonly (string | null)[], nativeText?: string | null, pageCount?: number | null,
): readonly (string | null)[] {
  if (!nativeText || !pages.length) return pages;
  const native = nativeText.split('\f');
  if (pageCount && native.length !== pageCount) return pages;
  // Duplicate cache entries can pad the parsed array with empty positions.
  if (pages.length > native.length && pages.slice(native.length).some(Boolean)) return pages;
  return pages.slice(0, native.length).map((page, index) =>
    page !== null && rustTrim(page) === rustTrim(native[index]!) ? null : page);
}

export function cleanPage(text: string | null): string | null {
  if (text === null) return null;
  const trimmed = rustTrim(text);
  if (trimmed === OCR_FAILED_MARKER || trimmed === '') return null;
  return text;
}

/** Rust `parse_ocr_pages_json`: accepts string/null arrays, object pages, or returns []. */
export function parseOcrPagesJson(
  jsonStr: string,
  log: { warn(message: string, ...args: unknown[]): void } = { warn: logWarn },
): (string | null)[] {
  const trimmed = rustTrim(jsonStr);
  if (trimmed === '') return [];

  let value: unknown;
  try { value = JSON.parse(trimmed); }
  catch (error) {
    log.warn('[OcrUtils] Failed to parse ocr_pages_json:', error);
    return [];
  }

  if (Array.isArray(value) && value.every(entry => entry === null || typeof entry === 'string')) {
    return (value as (string | null)[]).map(cleanPage);
  }

  if (value === null || typeof value !== 'object') {
    log.warn('[OcrUtils] ocr_pages_json has no pages array');
    return [];
  }
  const root = value as Record<string, unknown>;
  const pages = root.pages;
  if (!Array.isArray(pages)) {
    log.warn('[OcrUtils] ocr_pages_json has no pages array');
    return [];
  }

  const count = root.total_pages ?? root.totalPages;
  const total = typeof count === 'number' && Number.isInteger(count) && count >= 0 && count <= MAX_OCR_PAGES ? count : 0;
  const result: (string | null)[] = Array(Math.max(total, pages.length)).fill(null);

  pages.forEach((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return;
    const page = entry as Record<string, unknown>;
    const pageIndex = (Object.hasOwn(page, 'page_index') ? page.page_index : page.pageIndex) ?? index;
    if (typeof pageIndex !== 'number' || !Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= MAX_OCR_PAGES) return;

    let blockText: string | null = null;
    if (Array.isArray(page.blocks)) {
      const parts: string[] = [];
      for (const block of page.blocks) {
        if (block === null || typeof block !== 'object') continue;
        const text = (block as Record<string, unknown>).text;
        if (typeof text !== 'string') continue;
        const part = rustTrim(text);
        if (part !== '' && part !== OCR_FAILED_MARKER) parts.push(part);
      }
      if (parts.length > 0) blockText = parts.join('\n');
    }

    const textField = typeof page.text === 'string' ? cleanPage(rustTrim(page.text)) : null;

    let pageText: string | null;
    if (blockText !== null && textField !== null) {
      pageText = utf8ByteLength(blockText) >= utf8ByteLength(textField)
        ? blockText : textField;
    } else {
      pageText = blockText ?? textField;
    }

    while (result.length <= pageIndex) result.push(null);
    // A later malformed or failed duplicate must not overwrite readable text.
    if (pageText !== null) result[pageIndex] = pageText;
  });

  return result;
}

/** Rust `Vec<Option<String>>` serialization used by save_page_ocr. */
export function serializeOcrPages(pages: readonly (string | null)[]): string {
  return JSON.stringify(pages);
}
