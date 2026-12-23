/**
 * PDF/教材文本格式化与多模态页面读取：移植 `chat_v2/vfs_resolver.rs`。
 */
import { distinctOcrPages, storedPdfPageCount } from '../../../vfs-repos/api.ts';
import { readPageBase64 } from './page-blob.ts';
import type { SqlExecutor } from '../../../../platform/storage/api.ts';
import { textbookFileRow } from '../../repository/vfs-resolver-repository.ts';
import { rustTrim } from '../../../../platform/util/index.ts';
import {
  escapeXmlAttr, escapeXmlContent, parseOcrPagesJson, resolvePdfInjectModes,
  silentVfsResolverLogger, textBlock,
  type ContentBlock, type VfsResolverLogger, type VfsResourceRef,
} from './model.ts';

// ------------------------------------------------------------------ PDF 文本格式

export function buildPdfRefTag(sourceId: string, pageNumber: number): string {
  return `[PDF@${sourceId}:${pageNumber}]`;
}

export function buildPdfPageLabel(vfsRef: VfsResourceRef, pageNumber: number): string {
  return `${buildPdfRefTag(vfsRef.sourceId, pageNumber)} ${escapeXmlContent(vfsRef.name)} 第${pageNumber}页`;
}

export function buildPdfPageLabelBlock(vfsRef: VfsResourceRef, pageNumber: number): ContentBlock {
  const label = buildPdfPageLabel(vfsRef, pageNumber);
  return textBlock(
    `<pdf_page name="${escapeXmlAttr(vfsRef.name)}" source_id="${escapeXmlAttr(vfsRef.sourceId)}" page="${pageNumber}">${label}</pdf_page>`,
  );
}

export function formatPdfPageText(vfsRef: VfsResourceRef, pageNumber: number, pageText: string): string {
  const label = buildPdfPageLabel(vfsRef, pageNumber);
  return `<pdf_page name="${escapeXmlAttr(vfsRef.name)}" source_id="${escapeXmlAttr(vfsRef.sourceId)}" page="${pageNumber}">${label}\n${escapeXmlContent(rustTrim(pageText))}</pdf_page>`;
}

export function formatPdfPagesText(vfsRef: VfsResourceRef, pages: readonly (string | null)[]): string | null {
  let result = '';
  pages.forEach((pageText, index) => {
    if (pageText === null) return;
    const trimmed = rustTrim(pageText);
    if (trimmed === '') return;
    if (result !== '') result += '\n\n';
    result += formatPdfPageText(vfsRef, index + 1, trimmed);
  });
  return result === '' ? null : result;
}

export function splitPdfTextByPage(text: string): string[] {
  // Empty pages still occupy a physical page number.
  return text.split('\f').map(rustTrim);
}

export function formatPdfTextWithPageMarkers(
  vfsRef: VfsResourceRef, text: string, ocrPagesJson?: string | null, pageCount?: number | null,
): string {
  const pages = splitPdfTextByPage(text);
  if (vfsRef.injectModes?.pdf == null && ocrPagesJson && pages.length > 1
    && (!pageCount || pages.length === pageCount) && pages.includes('')) {
    const ocr = parseOcrPagesJson(ocrPagesJson);
    pages.forEach((page, index) => { if (!page) pages[index] = ocr[index] ?? ''; });
  }
  return formatPdfPagesText(vfsRef, pages) ?? '';
}

export function buildPdfMetaBlock(vfsRef: VfsResourceRef, totalPages: number | null): ContentBlock {
  const totalHint = totalPages === null ? '' : ` total_pages="${totalPages}"`;
  const exampleTag1 = buildPdfRefTag(vfsRef.sourceId, 1);
  const exampleTag2 = buildPdfRefTag(vfsRef.sourceId, 2);
  return textBlock(
    `<pdf_meta name="${escapeXmlAttr(vfsRef.name)}" source_id="${escapeXmlAttr(vfsRef.sourceId)}"${totalHint}>` +
    `引用该 PDF 请使用格式：${exampleTag1}（每页单独引用）。引用多页时逐页标注，如 ${exampleTag1}${exampleTag2}。` +
    '禁止合并为范围格式。输出时必须包含页码。</pdf_meta>',
  );
}

// ------------------------------------------------------------------ 多模态页面

export interface PdfPagePreview {
  pageIndex: number;
  blobHash: string;
  width: number;
  height: number;
  mimeType: string;
  compressedBlobHash?: string | null;
}

export interface PdfPreviewJson {
  pages: PdfPagePreview[];
  renderDpi?: number;
  totalPages: number;
  renderedAt?: string;
  isTruncated?: boolean;
  maxRenderedPages?: number;
}

export const MULTIMODAL_BUDGET_MAX_PAGES = 100;
export const MULTIMODAL_BUDGET_MAX_BYTES = 50 * 1024 * 1024;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parsePreviewJson(
  raw: string | null,
  logger: VfsResolverLogger,
  label: string,
): PdfPreviewJson | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as PdfPreviewJson;
    // PdfPreviewJson / PdfPagePreview serde requires these fields; malformed legacy
    // previews fall back to text rather than producing undefined page references.
    const uint = (value: unknown, max = Number.MAX_VALUE): boolean =>
      typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;
    if (!parsed || !Array.isArray(parsed.pages) || !uint(parsed.totalPages)
      || !uint(parsed.renderDpi, 0xffff_ffff) || typeof parsed.renderedAt !== 'string') return null;
    if (parsed.isTruncated !== undefined && typeof parsed.isTruncated !== 'boolean') return null;
    if (parsed.maxRenderedPages !== undefined && !uint(parsed.maxRenderedPages)) return null;
    if (!parsed.pages.every(page => page !== null && typeof page === 'object'
      && uint(page.pageIndex) && uint(page.width, 0xffff_ffff) && uint(page.height, 0xffff_ffff)
      && typeof page.blobHash === 'string' && typeof page.mimeType === 'string'
      && (page.compressedBlobHash == null || typeof page.compressedBlobHash === 'string'))) return null;
    return parsed;
  } catch (error) {
    logger.warn(`[VfsResolver] Failed to parse ${label} preview_json: ${errorMessage(error)}`);
    return null;
  }
}

/**
 * `resolve_pdf_multimodal` / `resolve_textbook_multimodal` 的共同实现。
 * 优先压缩版本；页数/字节预算与 Rust 一致。
 */
export function resolveMultimodalPages(
  db: SqlExecutor,
  blobsDir: string,
  preview: PdfPreviewJson,
  vfsRef: VfsResourceRef,
  logger: VfsResolverLogger,
  label: 'PDF' | 'textbook',
): [ContentBlock[], boolean] {
  const blocks: ContentBlock[] = [];
  let totalBytes = 0;
  let truncated = false;
  let lastSent = -1;
  let attempts = 0;
  for (const page of [...preview.pages].sort((a, b) => a.pageIndex - b.pageIndex)) {
    if (page.pageIndex === lastSent) continue;
    // Missing blobs still cost a database lookup and a possible file read.
    if (attempts >= MULTIMODAL_BUDGET_MAX_PAGES) {
      truncated = true;
      break;
    }
    attempts++;
    if (totalBytes >= MULTIMODAL_BUDGET_MAX_BYTES) {
      truncated = true;
      logger.info(`[VfsResolver] ${label} ${vfsRef.sourceId} truncated: byte budget exceeded at page ${blocks.length}`);
      break;
    }
    const compressed = page.compressedBlobHash != null && page.compressedBlobHash !== page.blobHash
      ? readPageBase64(db, blobsDir, page.compressedBlobHash, logger) : null;
    const base64Content = compressed ?? readPageBase64(db, blobsDir, page.blobHash, logger);
    if (base64Content !== null) {
      if (totalBytes + base64Content.length > MULTIMODAL_BUDGET_MAX_BYTES) {
        truncated = true;
        if (blocks.length === 0) {
          logger.warn(`[VfsResolver] ${label} ${vfsRef.sourceId} first page exceeds budget, fallback to text`);
        } else if (label === 'PDF') {
          logger.info(`[VfsResolver] PDF ${vfsRef.sourceId} truncated at page ${page.pageIndex}: budget exceeded`);
        }
        break;
      }
      totalBytes += base64Content.length;
      lastSent = page.pageIndex;
      blocks.push(buildPdfPageLabelBlock(vfsRef, page.pageIndex + 1));
      blocks.push({ type: 'image', mediaType: compressed !== null ? 'image/jpeg' : page.mimeType, base64: base64Content });
    }
  }
  return [blocks, truncated];
}

// ------------------------------------------------------------------ 教材

/** Keep original text and OCR separate but in physical page order. */
export function getPdfTextBlocks(
  ocrPagesJson: string | null | undefined,
  extractedText: string | null | undefined,
  ref: VfsResourceRef,
  includeOcr: boolean,
  includeText: boolean,
  pageCount?: number | null,
): ContentBlock[] {
  const native = includeText && extractedText && rustTrim(extractedText) ? extractedText : null;
  const defaultScan = includeText && ref.injectModes?.pdf == null && !native;
  const pages = (includeOcr || defaultScan) && ocrPagesJson
    ? distinctOcrPages(parseOcrPagesJson(ocrPagesJson), native, pageCount) : [];
  const name = escapeXmlAttr(ref.name);
  const textbook = ref.type === 'textbook';
  const wrap = (body: string, ocr: boolean) => {
    const tag = textbook ? (ocr ? 'textbook_ocr' : 'textbook') : (ocr ? 'pdf_ocr' : 'pdf_text');
    return `<${tag} ${textbook ? 'title' : 'name'}="${name}">${body}</${tag}>`;
  };

  if (native && pages.some(Boolean) && native.includes('\f')) {
    const parts = splitPdfTextByPage(native);
    if ((!pageCount || parts.length === pageCount) && pages.length <= parts.length) {
      // An OCR reading that differs from the text layer belongs beside that page.
      const sections: string[] = [];
      const text: string[] = [];
      parts.forEach((part, index) => {
        const scan = pages[index];
        if (scan) {
          if (text.length) sections.push(wrap(text.splice(0).join('\n\n'), false));
          sections.push(wrap(formatPdfPageText(ref, index + 1, scan), true));
        }
        if (part) text.push(formatPdfPageText(ref, index + 1, part));
      });
      if (text.length) sections.push(wrap(text.join('\n\n'), false));
      return [textBlock(sections.join('\n\n'))];
    }
  }

  const blocks: ContentBlock[] = [];
  const ocr = formatPdfPagesText(ref, pages);
  if (ocr) blocks.push(textBlock(wrap(ocr, true)));
  if (native) {
    const formatted = formatPdfTextWithPageMarkers(ref, native, includeOcr ? null : ocrPagesJson, pageCount);
    blocks.push(textBlock(wrap(formatted, false)));
  }
  return blocks;
}

export { getPdfTextBlocks as getTextbookTextBlocks };

/** `resolve_textbook`：优先多模态页面图，否则 native text / OCR / 文件名兜底。 */
export function resolveTextbook(
  db: SqlExecutor,
  blobsDir: string,
  vfsRef: VfsResourceRef,
  isMultimodal: boolean,
  logger: VfsResolverLogger = silentVfsResolverLogger,
): ContentBlock[] {
  const pdfModes = vfsRef.injectModes?.pdf ?? null;
  const [includeText, includeOcr, includeImage] = resolvePdfInjectModes(pdfModes, isMultimodal);
  const row = textbookFileRow(db, vfsRef.sourceId);
  if (row === null) return [textBlock(`[教材未找到: ${vfsRef.name}]`)];

  const fileName = row.fileName ?? vfsRef.name;
  const preview = parsePreviewJson(row.previewJson, logger, 'textbook');
  const pageCount = storedPdfPageCount(row.pageCount, preview ?? row.previewJson);
  const metaBlock = buildPdfMetaBlock(vfsRef, pageCount);

  if (includeImage && preview !== null) {
    const [blocks, truncated] = resolveMultimodalPages(db, blobsDir, preview, vfsRef, logger, 'textbook');
    if (blocks.length > 0) {
      const result: ContentBlock[] = [metaBlock, ...blocks];
      const textBlocks = getPdfTextBlocks(
        row.ocrPagesJson, row.extractedText, vfsRef, includeOcr, includeText, pageCount,
      );
      if (textBlocks.length > 0) result.push(...textBlocks);
      if (truncated) {
        result.push(textBlock(
          `<system_note>注意：教材「${vfsRef.name}」内容较大，已截断为前 ${MULTIMODAL_BUDGET_MAX_PAGES} 页以节省预算。如需完整内容，请使用文本检索模式。</system_note>`,
        ));
      }
      return result;
    }
  }

  const textBlocks = getPdfTextBlocks(
    row.ocrPagesJson, row.extractedText, vfsRef, includeOcr, includeText, pageCount,
  );
  if (textBlocks.length > 0) return [metaBlock, ...textBlocks];

  return [
    metaBlock,
    textBlock(
      `<textbook title="${escapeXmlAttr(vfsRef.name)}">[PDF: ${escapeXmlContent(fileName)}，暂无文本内容]</textbook>`,
    ),
  ];
}
