/** 图片 / 文档 / PDF 解引用；文件内容读取归 vfsRepo，解析归 docs。 */
import type { SqlExecutor } from '../../../../platform/storage/api.ts';
import type { VfsReposService } from '../../../vfs-repos/api.ts';
import type { DocsService } from '../../../media/api.ts';
import { rustTrim } from '../../../../platform/util/index.ts';
import { fileExtractedTextRow, pdfFileRow, readableFileBinding, sameFileBinding } from '../../repository/vfs-resolver-repository.ts';
import { buildPdfMetaBlock, formatPdfPagesText, formatPdfTextWithPageMarkers,
  formatPdfPageText, parsePreviewJson, resolveMultimodalPages,
  MULTIMODAL_BUDGET_MAX_PAGES } from './pdf.ts';
import { debugLog, escapeXmlAttr, escapeXmlContent,
  parseOcrPagesJson, resolvePdfInjectModes, textBlock,
  type ContentBlock, type VfsResolverLogger, type VfsResourceRef } from './model.ts';

export interface VfsResolverServices {
  vfsRepo: Pick<VfsReposService, 'files' | 'blobs'>;
  docs: Pick<DocsService, 'extractTextFromBase64'>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export { resolveImage } from './image.ts';

/** `resolve_file` / `resolve_pdf_fallback`: separate repository failures from parser failures. */
async function parseFileFallback(db: SqlExecutor, blobsDir: string, ref: VfsResourceRef,
  logger: VfsResolverLogger, services: VfsResolverServices, pdf: boolean, fileId: string): Promise<ContentBlock[]> {
  let content: string | null;
  const label = pdf ? 'PDF' : 'file';
  try {
    content = services.vfsRepo.files.getContent(db, blobsDir, fileId);
  } catch (error) {
    logger.warn(`[VfsResolver] Failed to get ${label} ${ref.sourceId}: ${errorMessage(error)}`);
    return [];
  }
  if (content === null) return [];
  let text: string | null = null;
  try {
    text = await services.docs.extractTextFromBase64(ref.name, content);
  } catch (error) {
    logger.warn(`[VfsResolver] Failed to parse ${pdf ? 'PDF' : 'document'} ${ref.sourceId}: ${errorMessage(error)}`);
  }
  if (text === null) return [textBlock(pdf ? formatPdfPageText(ref, 1, '[PDF 解析失败]') : `[文档解析失败: ${ref.name}]`)];
  return [textBlock(pdf
    ? `<pdf_text name="${escapeXmlAttr(ref.name)}">${formatPdfTextWithPageMarkers(ref, text)}</pdf_text>`
    : `<file name="${escapeXmlAttr(ref.name)}">${escapeXmlContent(text)}</file>`)];
}

/** Only parsing needs to yield. Keep the result private until all parsers in
 * the batch have finished, then read OCR, previews and cached text together. */
export async function prepareFile(db: SqlExecutor, blobsDir: string, ref: VfsResourceRef,
  isMultimodal: boolean, logger: VfsResolverLogger, services: VfsResolverServices,
  pdf = ref.name.toLowerCase().endsWith('.pdf')): Promise<() => ContentBlock[]> {
  const file = readableFileBinding(db, ref.sourceId);
  if (!file) return () => [];
  const includeText = !pdf || resolvePdfInjectModes(ref.injectModes?.pdf, isMultimodal)[0];
  const stored = includeText ? fileExtractedTextRow(db, file.id) : null;
  const fallback = includeText && (stored === null || (pdf ? stored === '' : rustTrim(stored) === ''))
    ? await parseFileFallback(db, blobsDir, ref, logger, services, pdf, file.id) : [];
  return () => {
    if (!sameFileBinding(file, readableFileBinding(db, ref.sourceId))) return [];
    if (pdf) return pdfBlocks(db, blobsDir, ref, isMultimodal, logger, fallback);
    const text = fileExtractedTextRow(db, file.id);
    return text !== null && rustTrim(text) !== ''
      ? [textBlock(`<file name="${escapeXmlAttr(ref.name)}">${escapeXmlContent(text)}</file>`)] : fallback;
  };
}

export async function resolveFile(db: SqlExecutor, blobsDir: string, ref: VfsResourceRef,
  isMultimodal: boolean, logger: VfsResolverLogger, services: VfsResolverServices): Promise<ContentBlock[]> {
  const finish = await prepareFile(db, blobsDir, ref, isMultimodal, logger, services);
  return finish();
}

export async function resolvePdf(db: SqlExecutor, blobsDir: string, ref: VfsResourceRef,
  isMultimodal: boolean, logger: VfsResolverLogger, services: VfsResolverServices): Promise<ContentBlock[]> {
  const finish = await prepareFile(db, blobsDir, ref, isMultimodal, logger, services, true);
  return finish();
}

function pdfBlocks(db: SqlExecutor, blobsDir: string, ref: VfsResourceRef,
  isMultimodal: boolean, logger: VfsResolverLogger, fallback: ContentBlock[]): ContentBlock[] {
  const [includeText, includeOcr, includeImage, downgraded] = resolvePdfInjectModes(ref.injectModes?.pdf, isMultimodal);
  const row = pdfFileRow(db, ref.sourceId);
  if (row === null) return fallback;
  const preview = parsePreviewJson(row.previewJson, logger, 'PDF');
  const totalPages = preview?.totalPages ?? (row.pageCount !== null && row.pageCount > 0 ? row.pageCount : null);
  const blocks: ContentBlock[] = [buildPdfMetaBlock(ref, totalPages)];
  if (downgraded) {
    blocks.push(textBlock('<system_note>模型不支持图片输入，已自动移除 PDF 页面图片，保留 OCR 与文本内容。</system_note>'));
  }
  let truncated = false;
  let contentAdded = false;
  if (includeImage && preview !== null) {
    const [images, wasTruncated] = resolveMultimodalPages(db, blobsDir, preview, ref, logger, 'PDF');
    if (images.length > 0) {
      blocks.push(...images);
      truncated = wasTruncated;
      contentAdded = true;
    }
  }
  if (includeOcr && row.ocrPagesJson !== null) {
    const text = formatPdfPagesText(ref, parseOcrPagesJson(row.ocrPagesJson));
    if (text !== null) {
      blocks.push(textBlock(`<pdf_ocr name="${escapeXmlAttr(ref.name)}">${text}</pdf_ocr>`));
      contentAdded = true;
    }
  }
  if (includeText) {
    const textBlocks = row.extractedText !== null && row.extractedText !== ''
      ? [textBlock(`<pdf_text name="${escapeXmlAttr(ref.name)}">${formatPdfTextWithPageMarkers(ref, row.extractedText)}</pdf_text>`)]
      : fallback;
    blocks.push(...textBlocks);
    contentAdded ||= textBlocks.length > 0;
  }
  if (truncated) {
    blocks.push(textBlock(`<system_note>注意：PDF「${ref.name}」内容较大，已截断为前 ${MULTIMODAL_BUDGET_MAX_PAGES} 页以节省预算。如需完整内容，请使用文本检索模式。</system_note>`));
  }
  if (!contentAdded) logger.warn(`[VfsResolver] PDF ${ref.sourceId} selected modes produced no ready content`);
  debugLog(logger, `[VfsResolver] Resolved PDF ${ref.sourceId}: ${blocks.length} blocks`);
  return blocks;
}
