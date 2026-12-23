/** vfs/ocr_utils.rs: legacy/current OCR payloads and PDF text-layer decisions. */
import { charCount, rustTrim } from '../../../platform/util/portable.ts';
import { mixedPdfPages } from '../../vfs-repos/api.ts';
export { parseOcrPagesJson as parseOcrPages } from '../../vfs-repos/api.ts';
export const OCR_FAILED_MARKER = '__OCR_FAILED__';
export function hasValidText(text: string | null | undefined, threshold: number): boolean {
  return text != null && charCount(rustTrim(text)) >= threshold;
}
export function hasValidOcrPages(pages: readonly (string | null)[], threshold: number): boolean {
  return pages.some(text => hasValidText(text, threshold));
}
export function classifyPdfContent(
  text: string | null | undefined, threshold: number, pageCount?: number | null,
): 'text' | 'scanned' {
  // Page delimiters are synthetic. A missing text layer counts as zero
  // characters, independently of whether any OCR text is ready.
  if (!hasValidText(text?.replaceAll('\f', '') ?? '', threshold)) return 'scanned';
  return threshold > 0 && mixedPdfPages(text, pageCount) ? 'scanned' : 'text';
}
