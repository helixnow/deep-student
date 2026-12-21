/** Image / OCR resolution is shared with mobile, independent of the desktop PDF reader. */
import type { SqlExecutor } from '../../../../platform/storage/api.ts';
import { rustTrim } from '../../../../platform/util/portable.ts';
import type { VfsReposService } from '../../../vfs-repos/api.ts';
import { imageOcrTextRow, readableFileId } from '../../repository/vfs-resolver-repository.ts';
import { escapeXmlAttr, escapeXmlContent, imageBlock, inferMediaTypeFromName, resolveImageInjectModes, textBlock,
  type ContentBlock, type VfsResolverLogger, type VfsResourceRef } from './model.ts';

interface ImageResolverServices {
  vfsRepo: Pick<VfsReposService, 'files' | 'blobs'>;
}

/** Rust ignores metadata lookup errors when choosing image MIME, but logs content errors. */
function hasCompressedImage(db: SqlExecutor, blobsDir: string, sourceId: string,
  services: ImageResolverServices): boolean {
  try {
    const file = services.vfsRepo.files.getFile(db, sourceId);
    if (file?.compressedBlobHash == null || file.compressedBlobHash === file.blobHash) return false;
    return services.vfsRepo.blobs.getBlobPath(db, blobsDir, file.compressedBlobHash) !== null;
  } catch {
    return false;
  }
}

export function resolveImage(db: SqlExecutor, blobsDir: string, ref: VfsResourceRef,
  isMultimodal: boolean, logger: VfsResolverLogger, services: ImageResolverServices): ContentBlock[] {
  const [includeImage, includeOcr, downgraded] = resolveImageInjectModes(ref.injectModes?.image, isMultimodal);
  const fileId = readableFileId(db, ref.sourceId);
  if (fileId === null) return [textBlock(`[图片加载失败: ${ref.name}]`)];
  const blocks: ContentBlock[] = [];
  if (downgraded) {
    blocks.push(textBlock('<system_note>模型不支持图片输入，已自动降级为 OCR 文本注入。</system_note>'));
  }
  if (includeImage) {
    const compressed = hasCompressedImage(db, blobsDir, fileId, services);
    try {
      const content = services.vfsRepo.files.getContent(db, blobsDir, fileId);
      if (content !== null) {
        blocks.push(imageBlock(compressed ? 'image/jpeg' : inferMediaTypeFromName(ref.name), content));
      } else {
        logger.warn(`[VfsResolver] Image content not found: ${ref.sourceId}`);
      }
    } catch (error) {
      logger.warn(`[VfsResolver] Failed to get image ${ref.sourceId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (includeOcr) {
    const ocr = imageOcrTextRow(db, fileId);
    if (ocr !== null && rustTrim(ocr) !== '') {
      blocks.push(textBlock(`<image_ocr name="${escapeXmlAttr(ref.name)}">${escapeXmlContent(ocr)}</image_ocr>`));
    }
  }
  if (blocks.length === 0) {
    logger.warn(`[VfsResolver] Image ${ref.sourceId} produced no content blocks (image=${includeImage}, ocr=${includeOcr})`);
    return [textBlock(`[图片加载失败: ${ref.name}]`)];
  }
  return blocks;
}
