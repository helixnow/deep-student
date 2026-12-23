/** 图片 / 文档 / PDF 解引用；文件内容读取归 vfsRepo，解析归 docs。 */
import type { SqlExecutor } from '../../../../platform/storage/api.ts';
import { storedPdfPageCount, type VfsReposService } from '../../../vfs-repos/api.ts';
import type { DocsService } from '../../../media/api.ts';
import { rustTrim } from '../../../../platform/util/index.ts';
import { fileExtractedTextRow, pdfFileRow, readableFileBinding, sameFileBinding } from '../../repository/vfs-resolver-repository.ts';
import { buildPdfMetaBlock, getPdfTextBlocks,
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

/** Keep raw page boundaries for the live OCR lookup. Missing bytes return
 * undefined, a parser failure returns null. */
async function parseFileFallback(db: SqlExecutor, blobsDir: string, ref: VfsResourceRef,
  logger: VfsResolverLogger, services: VfsResolverServices, pdf: boolean, fileId: string): Promise<string | null | undefined> {
  let content: string | null;
  const label = pdf ? 'PDF' : 'file';
  try {
    content = services.vfsRepo.files.getContent(db, blobsDir, fileId);
  } catch (error) {
    logger.warn(`[VfsResolver] Failed to get ${label} ${ref.sourceId}: ${errorMessage(error)}`);
    return undefined;
  }
  if (content === null) return undefined;
  try {
    return await services.docs.extractTextFromBase64(ref.name, content);
  } catch (error) {
    logger.warn(`[VfsResolver] Failed to parse ${pdf ? 'PDF' : 'document'} ${ref.sourceId}: ${errorMessage(error)}`);
    return null;
  }
}

/** Only parsing needs to yield. Keep the result private until all parsers in
 * the batch have finished, then read OCR, previews and cached text together. */
export async function prepareFile(db: SqlExecutor, blobsDir: string, ref: VfsResourceRef,
  isMultimodal: boolean, logger: VfsResolverLogger, services: VfsResolverServices,
  pdf = ref.name.toLowerCase().endsWith('.pdf')): Promise<() => ContentBlock[]> {
  const file = readableFileBinding(db, ref.sourceId);
  if (!file) return () => [];
  const includeText = !pdf || resolvePdfInjectModes(ref.injectModes?.pdf, isMultimodal)[0];
  const scan = pdf && ref.injectModes?.pdf == null ? pdfFileRow(db, file.id) : null;
  const stored = scan ? scan.extractedText : includeText ? fileExtractedTextRow(db, file.id) : null;
  const needsText = includeText && (stored === null || rustTrim(stored) === '');
  // A partial scan can hide a readable text layer in the original file.
  const pages = needsText && scan?.ocrPagesJson ? parseOcrPagesJson(scan.ocrPagesJson) : [];
  const count = pages.length ? storedPdfPageCount(scan?.pageCount, scan?.previewJson) : null;
  const hasScanText = count ? pages.length >= count && pages.slice(0, count).every(Boolean) : pages.some(Boolean);
  const fallback = needsText && !hasScanText
    ? await parseFileFallback(db, blobsDir, ref, logger, services, pdf, file.id) : undefined;
  return () => {
    if (!sameFileBinding(file, readableFileBinding(db, ref.sourceId))) return [];
    if (pdf) return pdfBlocks(db, blobsDir, ref, isMultimodal, logger, fallback);
    const cached = fileExtractedTextRow(db, file.id);
    const text = cached?.trim() ? cached : fallback;
    if (text === undefined) return [];
    if (text === null) return [textBlock(`[文档解析失败: ${ref.name}]`)];
    return [textBlock(`<file name="${escapeXmlAttr(ref.name)}">${escapeXmlContent(text)}</file>`)];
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
  isMultimodal: boolean, logger: VfsResolverLogger, fallback: string | null | undefined): ContentBlock[] {
  const [includeText, includeOcr, includeImage, downgraded] = resolvePdfInjectModes(ref.injectModes?.pdf, isMultimodal);
  const row = pdfFileRow(db, ref.sourceId);
  const preview = parsePreviewJson(row?.previewJson ?? null, logger, 'PDF');
  const totalPages = storedPdfPageCount(row?.pageCount, preview ?? row?.previewJson);
  const native = row?.extractedText && rustTrim(row.extractedText) ? row.extractedText : fallback;
  const textBlocks = getPdfTextBlocks(row?.ocrPagesJson, native, ref, includeOcr, includeText, totalPages);
  if (includeText && native === null) {
    textBlocks.push(textBlock(formatPdfPageText(ref, 1, '[PDF 解析失败]')));
  }
  if (row === null) return textBlocks;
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
  blocks.push(...textBlocks);
  contentAdded ||= textBlocks.length > 0;
  if (truncated) {
    blocks.push(textBlock(`<system_note>注意：PDF「${ref.name}」内容较大，已截断为前 ${MULTIMODAL_BUDGET_MAX_PAGES} 页以节省预算。如需完整内容，请使用文本检索模式。</system_note>`));
  }
  if (!contentAdded) logger.warn(`[VfsResolver] PDF ${ref.sourceId} selected modes produced no ready content`);
  debugLog(logger, `[VfsResolver] Resolved PDF ${ref.sourceId}: ${blocks.length} blocks`);
  return blocks;
}
