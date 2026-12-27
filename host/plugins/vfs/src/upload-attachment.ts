/**
 * handlers.rs:1310-1639 `vfs_upload_attachment` / `upload_attachment_blocking`.
 *
 * Persistence goes through L11 `AttachmentRepository` (upload / bytes / media
 * stream), unit sync through L12 `vfsUnitBuilder`, pipeline status/start
 * through L12 `vfsIndex.pdf`; the default folder comes from this lane's
 * `AttachmentConfig`. Thread semantics: Rust runs the body in
 * `spawn_blocking`; here it runs on the host event loop (same gap as R13-02).
 */
import { repairReusedUploadMime, resolveUploadMimeType } from './upload-mime.ts';
import type { Context } from '@deepseek-ai/cordis';
import { CommandError } from '../../../kernel/api.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { mediaChunks } from './media-upload.ts';
import * as vfsReposApi from '../../vfs-repos/api.ts';
import type { VfsReposService, VfsUploadAttachmentParams, VfsUploadAttachmentResult } from '../../vfs-repos/api.ts';
import type { VfsUploadAttachmentResult as UploadAttachmentWireResult } from '../../../../contracts/ipc/generated/L13-vfs-api.ts';
import type { PdfProcessingService, ProcessingStage, UnitBuilderService } from '../../vfs-index/api.ts';
import { hasRetriableFailure } from '../../vfs-index/api.ts';
import type { AttachmentConfig } from './attachment-config.ts';
import { decodeBase64Standard } from '../../../platform/util/base64-core.ts';
import { fs } from './local-runtime.ts';
import { classifyPdfContent } from './ocr.ts';
import type { ResourceCreatedHooks } from './resource-created-hooks.ts';

/** handlers.rs:1310-1325 `VfsUploadAttachmentParamsExt` (camelCase, serde defaults). */
export interface VfsUploadAttachmentParamsExt {
  name: string;
  mimeType: string;
  base64Content?: string;
  stagedUploadId?: string | null;
  attachmentType?: string | null;
  folderId?: string | null;
}

export type MediaKindFn = (mimeType: string, fileName: string) => unknown;

export interface UploadAttachmentDeps {
  diskBackedMedia?: boolean;
  conn(): SqlExecutor;
  blobsDir(): string;
  repos: VfsReposService;
  attachmentConfig: AttachmentConfig;
  unitBuilder: UnitBuilderService;
  pdf: PdfProcessingService;
  hooks: ResourceCreatedHooks;
  log: Context['logger'];
  /** Overridable only to bind the owner's export; defaults to L11 `mediaKind`. */
  mediaKind?: MediaKindFn;
}

/** A complete first page alone cannot establish that every page is still indexed.
 * Whole-document text (including legacy PDFs) may legitimately use only one unit. */
export async function recoverReusedUploadUnits(
  deps: Pick<UploadAttachmentDeps, 'conn' | 'repos' | 'unitBuilder'>,
  file: Pick<vfsReposApi.VfsFile, 'id' | 'resourceId' | 'pageCount' | 'extractedText' | 'previewJson' | 'ocrPagesJson'>,
  isPdf: boolean,
): Promise<void> {
  const { resourceId, extractedText } = file;
  if (!resourceId || !deps.unitBuilder.syncResourceUnitsForResourceAsync) return;
  const conn = deps.conn();
  const count = isPdf ? vfsReposApi.storedPdfPageCount(file.pageCount, file.previewJson) ?? 1 : 1;
  const { embeddingUnits } = deps.repos;
  if (embeddingUnits.coversUnitRange(conn, resourceId, count)) return;
  const state = deps.repos.indexStates.getIndexState(conn, resourceId)?.state;
  if (state === 'disabled' || state === 'indexing') return;
  if (count > 1 && embeddingUnits.coversUnitRange(conn, resourceId, 1)
    && extractedText?.split('\f').length !== count) {
    // Only inspect the larger payloads on an apparent gap. The attachment
    // response omits OCR, so look at the original file before deciding.
    const ocr = file.ocrPagesJson ?? deps.repos.files.getFile(conn, file.id)?.ocrPagesJson;
    if (!ocr || !vfsReposApi.parseOcrPagesJson(ocr).slice(0, count).some(Boolean)) {
      if (extractedText?.trim() || !file.previewJson) return;
      let pages: unknown;
      try { pages = JSON.parse(file.previewJson)?.pages; } catch { return; }
      if (!vfsReposApi.previewImagesByPage(pages, count).some(Boolean)) return;
    }
  }
  await deps.unitBuilder.syncResourceUnitsForResourceAsync(resourceId);
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** dstu-core media_types.rs `media_kind`, published by L11 api.ts (commit 0a3d703ad). */
export function ownerMediaKind(): MediaKindFn {
  const fn = (vfsReposApi as unknown as { mediaKind?: MediaKindFn }).mediaKind;
  if (typeof fn !== 'function') throw new Error('L11 vfs-repos api.ts 未发布 mediaKind（dstu-core media_types.rs）');
  return fn;
}

/** base64 STANDARD engine: canonical alphabet with required padding. */
export function decodeStandardBase64(input: string, maxBytes = Number.MAX_SAFE_INTEGER): Uint8Array {
  if (input.length % 4 !== 0) throw new Error('Base64 decode failed: Invalid input length');
  const padding = input.endsWith('==') ? 2 : input.endsWith('=') ? 1 : 0;
  if (input.length / 4 * 3 - padding > maxBytes) throw new Error('File too large: decoded media exceeds the upload limit');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(input)) throw new Error('Base64 decode failed: Invalid symbol');
  const decoded = decodeBase64Standard(input);
  if (decoded.error !== undefined) throw new Error('Base64 decode failed: Invalid symbol');
  return decoded.bytes;
}

const isUint = (v: unknown, max = Number.MAX_SAFE_INTEGER) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max;
const U32_MAX = 0xffff_ffff;
/** serde `PdfPagePreview` (types.rs:2876-2898, camelCase, all but compressedBlobHash required). */
function pagePreviewCompressed(value: unknown): { ok: boolean; compressed: string | null } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { ok: false, compressed: null };
  const page = value as Record<string, unknown>;
  const ok = isUint(page.pageIndex) && typeof page.blobHash === 'string' && isUint(page.width, U32_MAX)
    && isUint(page.height, U32_MAX) && typeof page.mimeType === 'string'
    && (page.compressedBlobHash === undefined || page.compressedBlobHash === null || typeof page.compressedBlobHash === 'string');
  return { ok, compressed: typeof page.compressedBlobHash === 'string' ? page.compressedBlobHash : null };
}

/** handlers.rs:192-206 `pdf_preview_needs_compression`; serde failure (types.rs:2849-2873) → false. */
export function pdfPreviewNeedsCompression(previewJson: string): boolean {
  let preview: unknown;
  try { preview = JSON.parse(previewJson); } catch { return false; }
  if (preview === null || typeof preview !== 'object' || Array.isArray(preview)) return false;
  const record = preview as Record<string, unknown>;
  if (!Array.isArray(record.pages) || !isUint(record.renderDpi, U32_MAX) || !isUint(record.totalPages)
    || typeof record.renderedAt !== 'string'
    || (record.isTruncated !== undefined && typeof record.isTruncated !== 'boolean')
    || (record.maxRenderedPages !== undefined && !isUint(record.maxRenderedPages))) return false;
  const pages = record.pages.map(pagePreviewCompressed);
  if (pages.some(page => !page.ok)) return false;
  if (pages.length === 0) return false;
  return pages.some(page => page.compressed === null || page.compressed.trim() === '');
}

/** handlers.rs:209-238 `image_needs_compression_with_conn` via L11 FileRepository/BlobRepository. */
export function imageNeedsCompression(repos: VfsReposService, conn: SqlExecutor, blobsDir: string, fileId: string): boolean {
  let file;
  try { file = repos.files.getFile(conn, fileId); } catch { return false; }
  if (file === null) return false;
  const hash = file.compressedBlobHash;
  if (hash === undefined || hash === null) return true;
  if (hash.trim() === '') return true;
  try { return repos.blobs.getBlobPath(conn, blobsDir, hash) === null; } catch { return true; }
}

export async function uploadAttachmentCommand(deps: UploadAttachmentDeps, params: VfsUploadAttachmentParamsExt) {
  try { return await uploadAttachment(deps, { ...params, mimeType: resolveUploadMimeType(params.name, params.mimeType) }); }
  catch (error) { throw error instanceof CommandError ? error : new CommandError(message(error)); }
}

async function uploadAttachment(deps: UploadAttachmentDeps, params: VfsUploadAttachmentParamsExt) {
  const { log, repos } = deps;
  const folderIdParam = params.folderId ?? null;
  log.info('[VFS::handlers] vfs_upload_attachment: name=%s, mime_type=%s, folder_id=%s',
    params.name, params.mimeType, folderIdParam === null ? 'None' : `Some(${JSON.stringify(folderIdParam)})`);

  const isPdf = params.mimeType === 'application/pdf' || params.name.toLowerCase().endsWith('.pdf');
  const targetFolderId = folderIdParam !== null && folderIdParam !== ''
    ? folderIdParam
    : deps.attachmentConfig.getOrCreateRootFolder();

  const mediaKind = deps.mediaKind ?? ownerMediaKind();
  const kind = mediaKind(params.mimeType, params.name);
  const mime = params.mimeType.split(';', 1)[0]!.trim().toLowerCase();
  const isMedia = kind != null && (mime.startsWith('audio/') || mime.startsWith('video/')
    || vfsReposApi.isLinkItem(mime, params.name)
    || ((mime === 'application/octet-stream' || mime === 'binary/octet-stream') && !/\.ts$/i.test(params.name)));

  const uploadId = params.stagedUploadId ?? null;
  const staged = uploadId !== null && uploadId !== '' ? fs.takeStagedUpload(uploadId) : undefined;
  let result: VfsUploadAttachmentResult;
  let deferredPdfBytes: Uint8Array | undefined;
  try {
    if ((kind != null && mime.startsWith('image/')) || (isMedia && params.attachmentType === 'image')) {
      throw new Error('Image type conflicts with the declared attachment type');
    }
    let stagedBytes: Uint8Array | undefined;
    if (staged !== undefined && !isMedia) {
      stagedBytes = staged.readBounded(repos.attachments.maxUploadSizeBytes(params.mimeType));
    }
    const uploadParams: VfsUploadAttachmentParams = {
      name: params.name,
      mimeType: params.mimeType,
      base64Content: params.base64Content ?? '',
      type: params.attachmentType ?? null,
    };
    const conn = deps.conn();
    const blobsDir = deps.blobsDir();
    if (isMedia) {
      const limit = staged && deps.diskBackedMedia
        ? repos.attachments.maxUploadSizeBytes(params.mimeType, { name: params.name })
        : repos.attachments.maxUploadSizeBytes(params.mimeType);
      const chunks: Iterable<Uint8Array> = staged
        ? mediaChunks(staged, limit)
        : [decodeStandardBase64(uploadParams.base64Content.trim(), limit)];
      result = await repos.attachments.uploadMediaStreamPersisted(conn, blobsDir, uploadParams, chunks, targetFolderId);
    } else if (stagedBytes !== undefined) {
      result = await repos.attachments.uploadBytesWithFolderConn(conn, blobsDir, uploadParams, stagedBytes, targetFolderId);
      if (isPdf && result.isNew) deferredPdfBytes = stagedBytes;
    } else {
      result = await repos.attachments.uploadWithFolderConn(conn, blobsDir, uploadParams, targetFolderId);
      if (isPdf && result.isNew && uploadParams.base64Content.trim() !== '') {
        try { deferredPdfBytes = repos.attachments.decodeBase64(uploadParams.base64Content); }
        catch { deferredPdfBytes = undefined; }
      }
    }
  } finally {
    // StagedFile drop: the temp file is removed on every path.
    staged?.dispose();
  }

  if (isMedia) deps.hooks.notify(result.sourceId);

  log.info('[VFS::handlers] Attachment %s: source_id=%s, hash=%s, folder=%s',
    result.isNew ? 'uploaded' : 'reused', result.sourceId,
    result.resourceHash.slice(0, Math.min(16, result.resourceHash.length)), `Some(${JSON.stringify(targetFolderId)})`);

  const isImage = params.mimeType.startsWith('image/');
  let attachment = result.attachment;
  if (!result.isNew && (isPdf || isImage) && attachment.mimeType !== params.mimeType) {
    const conn = deps.conn();
    const file = repos.files.getFile(conn, result.sourceId);
    if (file?.sha256 === result.resourceHash) {
      const repaired = repairReusedUploadMime(conn, repos, file, params.mimeType);
      if (repaired.mimeType !== file.mimeType) {
        attachment = repos.attachments.getById(conn, result.sourceId) ?? attachment;
      }
    }
  }
  if (attachment.resourceId !== undefined && attachment.resourceId !== null) {
    try {
      // The attachment wire object omits OCR and transcript data. Reattaching
      // must not replace an existing index with this incomplete snapshot.
      const resourceId = attachment.resourceId;
      if (result.isNew) {
        const units = deps.unitBuilder.syncResourceUnits({
          resourceId, resourceType: 'attachment',
          blobHash: attachment.blobHash ?? null,
          pageCount: attachment.pageCount ?? null,
          extractedText: attachment.extractedText ?? null,
          previewJson: attachment.previewJson ?? null,
        });
        log.info('[VFS::handlers] Auto-synced %d units for attachment %s', units.length, result.sourceId);
      } else {
        await recoverReusedUploadUnits(deps, attachment, isPdf);
      }
    } catch (error) {
      log.warn('[VFS::handlers] Failed to auto-sync units for attachment %s: %s', result.sourceId, message(error));
    }
  }

  const textReady = () => (attachment.extractedText ?? '').trim() !== '';
  let processingStatus: string | undefined;
  let processingPercent: number | null | undefined;
  let readyModes: string[] | undefined;
  let needsProcessing = false;
  if (isPdf || isImage) {
    let status = null;
    try { status = deps.pdf.getStatus(result.sourceId); } catch { status = null; }
    if (status !== null) {
      const stage = status.stage === 'cancelled' ? status.stage : status.progress.stage;
      needsProcessing = stage === 'completed' || stage === 'error'
        ? false
        : stage === 'completed_with_issues' ? hasRetriableFailure(status.progress) : true;
      processingStatus = stage;
      // 契约（F5 b4a033c65）：ProcessingProgress.percent 为 number|null，null 是非有限 f32
      // 在 serde 中的输出形状。Rust 此处传 Some(percent)，故保留 null 出站；undefined 只表示
      // "没有处理状态"（Rust None → skip_serializing_if 省略该键），数值 0 与 null 都正常输出。
      processingPercent = status.progress.percent;
      readyModes = [...status.progress.readyModes];
    } else if (isPdf) {
      const hasPreviewOrText = attachment.previewJson !== undefined || textReady();
      processingStatus = hasPreviewOrText ? 'page_compression' : 'page_rendering';
      processingPercent = hasPreviewOrText ? 25.0 : 0.0;
      readyModes = textReady() ? ['text'] : [];
      needsProcessing = true;
    } else {
      processingStatus = 'image_compression';
      processingPercent = 10.0;
      readyModes = [];
      needsProcessing = true;
    }
  }

  let needsCompression = false;
  if (isPdf) {
    if (attachment.previewJson !== undefined && attachment.previewJson !== null) {
      needsCompression = pdfPreviewNeedsCompression(attachment.previewJson);
    }
  } else if (isImage) {
    let conn: SqlExecutor | undefined;
    try { conn = deps.conn(); } catch { conn = undefined; }
    if (conn !== undefined) needsCompression = imageNeedsCompression(repos, conn, deps.blobsDir(), result.sourceId);
  }
  if (needsCompression && processingStatus !== 'error') needsProcessing = true;
  if (needsCompression && (processingStatus === 'completed' || processingStatus === undefined)) {
    if (isPdf) {
      processingStatus = 'page_compression';
      processingPercent = 25.0;
      readyModes = textReady() ? ['text'] : [];
    } else if (isImage) {
      processingStatus = 'image_compression';
      processingPercent = 10.0;
      readyModes = [];
    }
  }

  // Re-attaching an existing file is not a request to resume cancelled OCR.
  if ((result.isNew || needsProcessing) && processingStatus !== 'cancelled' && (isPdf || isImage)) {
    const fileId = result.sourceId;
    const startStage: ProcessingStage = isPdf ? 'ocr_processing' : 'image_compression';
    const isNew = result.isNew;
    const needsDeferredPdfRender = isPdf && deferredPdfBytes !== undefined
      && attachment.previewJson === undefined && attachment.extractedText === undefined;
    const scheduleAsync = (fn: () => void) => {
      if (needsDeferredPdfRender) {
        // Yield a full macrotask tick so the IPC upload response flushes before pdfium runs.
        setTimeout(fn, 0);
      } else {
        queueMicrotask(fn);
      }
    };
    scheduleAsync(() => {
      const runPipeline = async () => {
        if (needsDeferredPdfRender && deferredPdfBytes !== undefined && repos.attachmentProcessing !== undefined) {
          // Cancelling, removing or explicitly retrying the attachment supersedes
          // this deferred job, including while the reader is rendering pages.
          const stillQueued = () => !deps.pdf.isRunning(fileId) && deps.pdf.getStatus(fileId)?.stage === 'page_rendering';
          if (!stillQueued()) return;
          try {
            const bgConn = deps.conn();
            const bgBlobsDir = deps.blobsDir();
            const rendered = await repos.attachmentProcessing.renderPdf(bgConn, bgBlobsDir, deferredPdfBytes, {
              ...vfsReposApi.DEFAULT_PDF_PREVIEW_CONFIG,
              maxPages: 3,
              pageTimeoutMs: 10_000,
              totalRenderBudgetMs: 15_000,
            });
            if (!stillQueued()) return;
            const renderedPreviewJson = rendered.previewJson === null ? null : JSON.stringify(rendered.previewJson);
            if (renderedPreviewJson !== null) {
              repos.files.updatePdfPreview(bgConn, fileId, renderedPreviewJson, rendered.pageCount);
            }
            if (rendered.extractedText !== null && rendered.extractedText.trim() !== '') {
              repos.files.updatePdfExtractedText(bgConn, fileId, rendered.extractedText, rendered.pageCount);
              if (attachment.resourceId !== undefined && attachment.resourceId !== null) {
                try { repos.resources.saveOcrText(bgConn, attachment.resourceId, rendered.extractedText); }
                catch (ocrError) { log.warn('[VFS::handlers] Failed to persist deferred PDF text for %s: %s', fileId, message(ocrError)); }
              }
            }
            const hasExtracted = rendered.extractedText !== null && rendered.extractedText.trim() !== '';
            const nextModes = hasExtracted ? ['text'] : [];
            const nextProgress = JSON.stringify({ stage: 'page_compression', percent: 25, readyModes: nextModes });
            repos.files.applyProcessingStatus(bgConn, fileId, 'page_compression', nextProgress, null, Date.now(), null);
            if (attachment.resourceId !== undefined && attachment.resourceId !== null) {
              try {
                deps.unitBuilder.syncResourceUnits({
                  resourceId: attachment.resourceId,
                  resourceType: 'attachment',
                  data: null,
                  ocrText: null,
                  ocrPagesJson: null,
                  blobHash: attachment.blobHash ?? null,
                  pageCount: rendered.pageCount,
                  extractedText: rendered.extractedText,
                  previewJson: renderedPreviewJson,
                });
              } catch (unitError) {
                log.warn('[VFS::handlers] Failed to re-sync units after deferred PDF render %s: %s', fileId, message(unitError));
              }
            }
          } catch (renderError) {
            if (!stillQueued()) return;
            log.warn('[VFS::handlers] Deferred PDF preview render failed for %s: %s', fileId, message(renderError));
          }
        }
        log.info('[VFS::handlers] Starting media pipeline for attachment: %s (pdf=%s, image=%s, is_new=%s, resume=%s)',
          fileId, isPdf, isImage, isNew, !isNew);
        await deps.pdf.startPipeline(fileId, startStage);
      };
      runPipeline().catch((error: unknown) => {
        log.error('[VFS::handlers] Failed to start media pipeline for attachment %s: %s', fileId, message(error));
      });
    });
  }

  const contentKind = isPdf ? classifyPdfContent(attachment.extractedText, 100, attachment.pageCount) : undefined;
  // 命令出站形状以本 lane 的 IPC 契约为准：processingPercent?: number | null（F5 b4a033c65）。
  // L11 的 VfsUploadAttachmentResult 仍是窄类型，不能为迁就它而丢弃 null 或改写对方类型。
  const out: UploadAttachmentWireResult = {
    sourceId: result.sourceId,
    resourceHash: result.resourceHash,
    isNew: result.isNew,
    attachment,
  };
  if (processingStatus !== undefined) out.processingStatus = processingStatus;
  if (processingPercent !== undefined) out.processingPercent = processingPercent;
  if (readyModes !== undefined) out.readyModes = readyModes;
  if (contentKind !== undefined) out.contentKind = contentKind;
  return out;
}
