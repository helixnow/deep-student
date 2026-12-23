/** Port of dstu-vfs pdf_preview.rs configuration and async rendering pipeline. */
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { NativePdfium } from '../../../platform/native/pdfium/api.ts';
import type { PdfPagePreview, PdfPreviewJson } from '../api.ts';
import { logDebug, logInfo, logWarn } from './logger.ts';
import { utcNow } from './timestamps.ts';
import { MAX_OCR_PAGES } from './ocr-utils.ts';
import { utf8ByteLength } from '../../../platform/util/portable.ts';

export interface PdfPreviewConfig {
  renderDpi: number;
  maxPages: number;
  targetWidth: number;
  maxHeight: number;
  jpegQuality: number;
  compressionEnabled: boolean;
  /** Per-page rasterization + encode timeout in ms (prevents pathological pages from hanging import). */
  pageTimeoutMs?: number;
  /** Total synchronous preview rendering time budget in ms before truncating remaining pages. */
  totalRenderBudgetMs?: number;
}

export interface PdfPreviewResult {
  previewJson: PdfPreviewJson | null;
  extractedText: string | null;
  pageCount: number;
}

/** Older files may have a partial page count in either the row or the preview. */
export function storedPdfPageCount(count: number | null | undefined, preview: unknown): number | null {
  if (typeof preview === 'string') {
    try { preview = JSON.parse(preview); } catch { preview = null; }
  }
  const metadata = preview as { totalPages?: unknown; total_pages?: unknown } | null;
  const valid = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value)
    && value > 0 && value <= MAX_OCR_PAGES ? value : 0;
  return Math.max(valid(count), valid(metadata?.totalPages ?? metadata?.total_pages)) || null;
}

/** Missing renders leave gaps. Match the page number used for native text
 * and OCR, falling back to array order only for old previews without indices. */
export function previewImagesByPage(raw: unknown, count: number): Array<[string, string] | null> {
  const images: Array<[string, string] | null> = Array(count).fill(null);
  if (!Array.isArray(raw)) return images;
  raw.forEach((entry, position) => {
    if (!entry || typeof entry !== 'object') return;
    const page = entry as Record<string, unknown>;
    const index = page.pageIndex ?? page.page_index ?? position;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= count) return;
    const hash = page.compressedBlobHash ?? page.compressed_blob_hash ?? page.blobHash ?? page.blob_hash ?? page.hash ?? page.image_hash;
    const mime = page.mimeType ?? page.mime_type;
    if (typeof hash === 'string' && hash && !images[index]) {
      images[index] = [hash, typeof mime === 'string' && mime.startsWith('image/') ? mime : 'image/png'];
    }
  });
  return images;
}

export const DEFAULT_PDF_PREVIEW_CONFIG: PdfPreviewConfig = {
  renderDpi: 150,
  maxPages: 50,
  targetWidth: 1200,
  maxHeight: 1600,
  jpegQuality: 75,
  compressionEnabled: true,
};

/** Synchronous import preview caps: fast cover/first-N rasterization with bounded latency. */
export const EAGER_IMPORT_PDF_PREVIEW_MAX_PAGES = 3;
export const LARGE_PDF_PAGE_THRESHOLD = 20;
export const LARGE_PDF_EAGER_PREVIEW_MAX_PAGES = 2;
export const DEFAULT_PDF_PAGE_RENDER_TIMEOUT_MS = 10_000;
export const DEFAULT_PDF_TOTAL_RENDER_BUDGET_MS = 15_000;

export const EAGER_IMPORT_PDF_PREVIEW_CONFIG: PdfPreviewConfig = {
  ...DEFAULT_PDF_PREVIEW_CONFIG,
  maxPages: EAGER_IMPORT_PDF_PREVIEW_MAX_PAGES,
  pageTimeoutMs: DEFAULT_PDF_PAGE_RENDER_TIMEOUT_MS,
  totalRenderBudgetMs: DEFAULT_PDF_TOTAL_RENDER_BUDGET_MS,
};

/**
 * F7 `NativeImage.encode` (`Res::encode`, image 0.24). The formal main
 * `NativeImage` currently publishes only `dimensions`/`decodeRgba`; the F7
 * branch (`f00fd62c1`+) publishes this method, so callers inject it.
 */
export interface PdfImageEncoder {
  encode(input: { width: number; height: number; rgba: Uint8Array },
    options: { format: 'png' | 'jpeg'; quality?: number }): Promise<Uint8Array>;
}

export interface PdfPreviewStoreBlob {
  (conn: SqlExecutor, blobsDir: string, bytes: Uint8Array, mimeType: string, extension: string): { hash: string } | Promise<{ hash: string }>;
}

/** Lazily resolved F7 capabilities used by the async PDF preview pipeline. */
export interface PdfPreviewDependencies {
  /** F7 `nativePdfium`; absence reproduces Rust's warn-and-text-only path. */
  pdfium(): NativePdfium | null;
  /** F7 `nativeImage.encode`; absence makes page rendering fail per page. */
  image(): PdfImageEncoder | null;
  storeBlob: PdfPreviewStoreBlob;
}

/**
 * Async port of `pdf_preview.rs::render_pdf_preview`. Rust is synchronous
 * because pdfium-render is native; Host resolves F7 `nativePdfium`/`nativeImage`.
 * Rendering failures stay non-fatal: text-only result with `page_count=0`,
 * exactly like Rust's `match render_pdf_pages { Err => (None, 0) }`.
 */
export interface PdfPreviewRenderer {
  render(conn: SqlExecutor, blobsDir: string, pdfBytes: Uint8Array,
    config: PdfPreviewConfig): Promise<PdfPreviewResult>;
}

function pdfMagic(bytes: Uint8Array): boolean {
  return bytes.length >= 5
    && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
}

/**
 * Rust `.trim_matches(|c| c != PDF_PAGE_SEPARATOR && c.is_whitespace())`.
 * `char::is_whitespace` is Unicode White_Space: unlike JS `\s` it includes U+0085
 * and excludes U+FEFF. All White_Space code points are BMP, so UTF-16 indexing is safe.
 */
function trimPreservingFormFeed(text: string): string {
  const isTrimmable = (char: string): boolean => char !== '\f' && /\p{White_Space}/u.test(char);
  let start = 0;
  let end = text.length;
  while (start < end && isTrimmable(text[start]!)) start += 1;
  while (end > start && isTrimmable(text[end - 1]!)) end -= 1;
  return text.slice(start, end);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function extractPdfText(
  bytes: Uint8Array,
  deps: PdfPreviewDependencies,
  timeoutMs: number,
): Promise<string | null> {
  const pdfium = deps.pdfium();
  if (pdfium === null) {
    logWarn('[PDF-Preview] Failed to load pdfium for text extraction: nativePdfium is not available');
    return null;
  }
  try {
    const rawText = await withTimeout(pdfium.extractText(bytes), timeoutMs, 'PDF text extraction');
    const text = trimPreservingFormFeed(rawText);
    if (text === '') {
      logDebug('[PDF-Preview] Extracted empty text from PDF');
      return null;
    }
    // Rust `String::len()` counts UTF-8 bytes despite the "chars" wording.
    logDebug(`[PDF-Preview] Extracted ${utf8ByteLength(text)} chars from PDF`);
    return text;
  } catch (error) {
    logWarn('[PDF-Preview] Failed to extract text:', error);
    return null;
  }
}

/** `PdfRenderConfig::set_target_width(1200).set_maximum_height(1600)`. */
function fitPage(pageWidth: number, pageHeight: number, config: PdfPreviewConfig): { width: number; height: number } {
  if (pageWidth <= 0 || pageHeight <= 0) {
    return { width: config.targetWidth, height: config.maxHeight };
  }
  let width = config.targetWidth;
  let height = Math.round((pageHeight / pageWidth) * width);
  if (height > config.maxHeight) {
    height = config.maxHeight;
    width = Math.round((pageWidth / pageHeight) * height);
  }
  return { width, height };
}

async function renderSinglePage(
  conn: SqlExecutor,
  blobsDir: string,
  document: Awaited<ReturnType<NativePdfium['open']>>,
  pageIndex: number,
  config: PdfPreviewConfig,
  deps: PdfPreviewDependencies,
): Promise<PdfPagePreview> {
  const page = await document.page(pageIndex);
  const { width, height } = fitPage(page.width, page.height, config);
  const rendered = await page.render({ width, height, annotations: false });
  const encoder = deps.image();
  if (encoder === null) {
    throw new Error('image encoder (F7 NativeImage.encode) is not available');
  }
  const imageBytes = await encoder.encode(
    { width: rendered.width, height: rendered.height, rgba: rendered.rgba },
    config.compressionEnabled
      ? { format: 'jpeg', quality: config.jpegQuality }
      : { format: 'png' },
  );
  const mimeType = config.compressionEnabled ? 'image/jpeg' : 'image/png';
  const extension = config.compressionEnabled ? 'jpg' : 'png';
  const blob = await deps.storeBlob(conn, blobsDir, imageBytes, mimeType, extension);
  logDebug(`[PDF-Preview] Page ${pageIndex} rendered: ${rendered.width}x${rendered.height}, `
    + `size=${imageBytes.length} bytes, format=${mimeType}, hash=${blob.hash.slice(0, 16)}`);
  return {
    pageIndex,
    blobHash: blob.hash,
    width: rendered.width,
    height: rendered.height,
    mimeType,
  };
}

async function renderPdfPages(
  conn: SqlExecutor,
  blobsDir: string,
  pdfBytes: Uint8Array,
  config: PdfPreviewConfig,
  deps: PdfPreviewDependencies,
  progress?: (currentPage: number, totalPages: number) => void,
): Promise<{ preview: PdfPreviewJson; totalPages: number }> {
  const pdfium = deps.pdfium();
  if (pdfium === null) throw new Error('PDF 功能不可用：未找到 pdfium 库');
  const document = await pdfium.open(pdfBytes, null);
  try {
    const totalPages = document.pageCount;
    // Cap eager preview rendering further for large PDFs (>20 pages) to keep latency bounded.
    const effectiveMaxPages = config.maxPages <= EAGER_IMPORT_PDF_PREVIEW_MAX_PAGES && totalPages > LARGE_PDF_PAGE_THRESHOLD
      ? Math.min(config.maxPages, LARGE_PDF_EAGER_PREVIEW_MAX_PAGES)
      : config.maxPages;
    // Rust clamps to `config.max_pages` and `u16::MAX` (audit M5).
    const renderPages = Math.min(totalPages, effectiveMaxPages, 0xffff);
    logInfo(`[PDF-Preview] Rendering PDF: ${totalPages} pages (max: ${effectiveMaxPages})`);

    const pageTimeoutMs = config.pageTimeoutMs ?? DEFAULT_PDF_PAGE_RENDER_TIMEOUT_MS;
    const totalBudgetMs = config.totalRenderBudgetMs ?? DEFAULT_PDF_TOTAL_RENDER_BUDGET_MS;
    const startedAt = Date.now();

    const pages: PdfPagePreview[] = [];
    for (let pageIndex = 0; pageIndex < renderPages; pageIndex += 1) {
      if (pageIndex > 0 && Number.isFinite(totalBudgetMs) && totalBudgetMs > 0
        && Date.now() - startedAt >= totalBudgetMs) {
        logWarn(`[PDF-Preview] Total render budget (${totalBudgetMs}ms) reached after ${pages.length} pages; deferring remaining pages`);
        break;
      }
      progress?.(pageIndex + 1, renderPages);
      try {
        pages.push(
          await withTimeout(
            renderSinglePage(conn, blobsDir, document, pageIndex, config, deps),
            pageTimeoutMs,
            `PDF preview page ${pageIndex}`,
          ),
        );
      } catch (error) {
        logWarn(`[PDF-Preview] Failed to render page ${pageIndex}:`, error);
      }
    }
    if (pages.length === 0 && renderPages > 0) {
      throw new Error(`PDF 预渲染失败：${renderPages} 页全部渲染失败`);
    }

    // Missing pages can also be in the middle of the preview if a render failed.
    const isTruncated = pages.length < totalPages;
    if (isTruncated) {
      logWarn(`[PDF-Preview] Incomplete preview: total ${totalPages} pages, rendered ${pages.length} pages (max: ${effectiveMaxPages})`);
    }
    const preview: PdfPreviewJson = {
      pages,
      renderDpi: config.renderDpi,
      totalPages,
      renderedAt: utcNow(),
      isTruncated,
      maxRenderedPages: effectiveMaxPages,
    };
    logInfo(`[PDF-Preview] Rendered ${pages.length} pages successfully (truncated: ${isTruncated})`);
    return { preview, totalPages };
  } finally {
    await document.close();
  }
}

/**
 * Let the reader decide whether it can open the PDF without credentials.
 * An /Encrypt entry alone can also describe a readable document.
 * Render errors degrade to text-only.
 */
export async function renderPdfPreview(
  conn: SqlExecutor,
  blobsDir: string,
  pdfBytes: Uint8Array,
  config: PdfPreviewConfig,
  deps: PdfPreviewDependencies,
  progress?: (currentPage: number, totalPages: number) => void,
): Promise<PdfPreviewResult> {
  if (!pdfMagic(pdfBytes)) {
    throw new Error('不是有效的 PDF 文档（缺少 PDF 文件头）');
  }

  const extractTimeoutMs = config.totalRenderBudgetMs ?? DEFAULT_PDF_TOTAL_RENDER_BUDGET_MS;
  const extractedText = await extractPdfText(pdfBytes, deps, extractTimeoutMs);
  let previewJson: PdfPreviewJson | null = null;
  let pageCount = 0;
  try {
    const rendered = await renderPdfPages(conn, blobsDir, pdfBytes, config, deps, progress);
    previewJson = rendered.preview;
    pageCount = rendered.totalPages;
  } catch (error) {
    logWarn('[PDF-Preview] Pdfium render failed, text-only mode:', error);
  }
  return { previewJson, extractedText, pageCount };
}
