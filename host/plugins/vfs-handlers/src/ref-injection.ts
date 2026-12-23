/**
 * Pure context-injection helpers for `ref_handlers.rs`: OCR page parsing/joining
 * (`ocr_utils.rs`), XML escaping and inject-mode resolution (`types.rs`).
 */
import { rustTrim } from '../../../platform/util/portable.ts';
export { parseOcrPagesJson } from '../../vfs-repos/api.ts';

/** ocr_utils.rs:204-234 `join_ocr_pages_text`. */
export function joinOcrPagesText(
  pages: readonly (string | null)[],
  prefix = '第',
  suffix = '页',
  startOffset = 0,
): string | null {
  const parts: string[] = [];
  pages.forEach((page, index) => {
    if (page === null) return;
    const text = rustTrim(page);
    if (text === '') return;
    parts.push(`--- ${prefix} ${startOffset + index + 1} ${suffix} ---\n${text}`);
  });
  return parts.length === 0 ? null : parts.join('\n\n');
}

/** ref_handlers.rs:412-427 */
export function escapeXmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/** ref_handlers.rs:421-427 */
export function escapeXmlContent(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** types.rs:2481-2502 `resolve_image_inject_modes`. */
export function resolveImageInjectModes(
  modes: readonly string[] | null | undefined,
  isMultimodal: boolean,
): { includeImage: boolean; includeOcr: boolean; downgraded: boolean } {
  let includeImage = true;
  let includeOcr = false;
  if (modes !== null && modes !== undefined && modes.length > 0) {
    includeImage = modes.includes('image');
    includeOcr = modes.includes('ocr');
  }
  let downgraded = false;
  if (includeImage && !isMultimodal) {
    includeImage = false;
    includeOcr = true;
    downgraded = true;
  }
  return { includeImage, includeOcr, downgraded };
}

/** types.rs:2505-2525 `resolve_pdf_inject_modes`. */
export function resolvePdfInjectModes(
  modes: readonly string[] | null | undefined,
  isMultimodal: boolean,
): { includeText: boolean; includeOcr: boolean; includeImage: boolean; downgraded: boolean } {
  let includeText = true;
  let includeOcr = false;
  let includeImage = false;
  if (modes !== null && modes !== undefined) {
    includeText = modes.includes('text');
    includeOcr = modes.includes('ocr');
    includeImage = modes.includes('image');
  }
  let downgraded = false;
  if (includeImage && !isMultimodal) {
    includeImage = false;
    includeOcr = true;
    downgraded = true;
  }
  return { includeText, includeOcr, includeImage, downgraded };
}
