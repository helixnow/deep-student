/**
 * `VfsFullIndexingService::try_auto_ocr` / `try_auto_ocr_pdf_pages` /
 * `try_auto_ocr_single_image` (indexing.rs:3271-3960).
 *
 * Indexing-time OCR recovery is deliberately separate from the upload-time PDF
 * pipeline: it reuses the pages rendered into `preview_json`, calls L02's
 * free-text OCR engine chain, then persists `files.ocr_pages_json` and
 * `resources.ocr_text`. All table writes go through L11 owner repositories,
 * using the exact conditional, timestamp-less or SQLite timestamp cache method.
 */
import type { FilesService } from '../../../platform/files/api.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { toBase64 } from '../../../platform/crypto/encoding.ts';
import type { VfsReposService } from '../../vfs-repos/api.ts';
import type { OcrRecovery } from './full-indexing.ts';
import { SupersededTextIndex } from '../repository/text-publication.ts';
import { getResourceOcrText, type VfsResourceRecord } from '../repository/index-units.ts';
import {
  getFileOcrPagesById, updateResourceOcrTextIfEmpty, updateResourceOcrTextRow,
  updateResourceOcrTextWithoutTimestamp,
} from '../repository/index-content.ts';
import {
  fileExistsRow, getFileIdByResourceRow, getFileOcrSourceRow, matchesOcrSource, type FileOcrSourceRow as FileOcrRow,
  getProcessingProgressJson, getProcessingRow, RESTART_RECOVERY_REASON, setProcessingProgressJson, updateOcrPagesJsonRow,
} from '../repository/pdf.ts';
import { joinOcrPagesText, OCR_FAILED_MARKER, parseOcrPagesJson } from './indexing-content.ts';
import {
  coveredOcrPages, findMissingOcrPages, ocrPageKey, ocrPageText,
  parseStoredOcrPagesMap, sortStoredOcrPages, type StoredOcrPage,
} from './pdf-ocr-merge.ts';
import { processingProgressSnapshot, serializeProcessingProgress, tryParseProcessingProgress } from './pdf-processing.ts';
import {
  decodePreviewJson, knownPdfPageCount, pdfPagesWithinLimit, readPdfPreviewMaxPages, type PreviewJson,
} from './pdf-preview.ts';
import { readCheckedImage, readOriginalMediaBytes, type PdfOcrConfig, type PdfOcrProvider } from './pdf-runtime-deps.ts';
import type { LaneLogger } from './logger.ts';
import { JsonSyntaxError, rustTrim, utf8ByteLength } from '../../../platform/util/portable.ts';

const AUTO_OCR_CONCURRENCY = 3;

export interface OcrRecoveryDeps {
  readonly db: SqlExecutor;
  readonly blobsDir: string;
  readonly provider: PdfOcrProvider;
  readonly pdfOcrConfig?: () => PdfOcrConfig;
  readonly isPdfRunning?: (fileId: string) => boolean;
  /** L11 owner repositories; lazily resolved so plugin load order is irrelevant. */
  readonly repositories: () => VfsReposService | undefined;
  /** `ctx.files.readBytes`：OCR 页图片字节（移动端同一套异步接口）。 */
  readonly readBytes: FilesService['readBytes'];
  readonly logger?: LaneLogger;
  /** `app_handle.emit`; absent like Rust's `app_handle: None`, which skips the readyModes progress events. */
  readonly events?: { emit(event: string, payload: unknown): void };
}

interface OcrPageResult {
  page_index: number | bigint;
  blocks: Array<{
    text: string;
    bbox: { x: number; y: number; width: number; height: number };
  }>;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function text(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

export class VfsOcrRecovery implements OcrRecovery {
  readonly pdfOcrConfig?: () => PdfOcrConfig;
  private readonly isPdfRunning: OcrRecoveryDeps['isPdfRunning'];
  private readonly db: SqlExecutor;
  private readonly blobsDir: string;
  private readonly provider: PdfOcrProvider;
  private readonly repositories: () => VfsReposService | undefined;
  private readonly readBytes: OcrRecoveryDeps['readBytes'];
  private readonly logger: LaneLogger | undefined;
  private readonly events: OcrRecoveryDeps['events'];

  constructor(deps: OcrRecoveryDeps) {
    this.db = deps.db;
    this.blobsDir = deps.blobsDir;
    this.provider = deps.provider;
    this.pdfOcrConfig = deps.pdfOcrConfig;
    this.isPdfRunning = deps.isPdfRunning;
    this.repositories = deps.repositories;
    this.readBytes = deps.readBytes;
    this.logger = deps.logger;
    this.events = deps.events;
  }

  async recover(
    resource: VfsResourceRecord,
    emit: (event: Record<string, unknown>) => void,
    nativePages?: readonly string[],
  ): Promise<string | null> {
    switch (resource.resourceType) {
      case 'image':
        return this.recoverImage(resource);
      case 'textbook':
      case 'file':
        return this.recoverPdfPages(resource, emit, nativePages);
      default:
        return null;
    }
  }

  // ---------------------------------------------------------------- image

  private async recoverImage(resource: VfsResourceRecord): Promise<string | null> {
    const file = this.findFile(resource);
    if (file === null || file.mimeType === null) return null;
    if (file.mimeType === 'application/pdf') {
      return this.recoverPdfPages(resource, () => undefined);
    }
    if (!file.mimeType.startsWith('image/')) return null;
    return this.recoverSingleImage(resource, file);
  }

  private async recoverSingleImage(
    resource: VfsResourceRecord,
    file: FileOcrRow,
  ): Promise<string | null> {
    const cached = () => getResourceOcrText(this.db, resource.id);
    const existing = cached();
    const superseded = this.recoveryGuard(file.id);
    if (!superseded) return existing;
    if (existing !== null) {
      this.markOcrReady(file.id, 'image');
      return existing;
    }
    const config = this.pdfOcrConfig?.();
    if (config && (!config.enabled || !config.ocrImages)) return null;
    const available = await this.provider.available();
    if (!matchesOcrSource(this.db, file, resource.id)) return null;
    if (!available || superseded()) return cached();
    const image = await readCheckedImage(file.mimeType, options => readOriginalMediaBytes(
      this.db, this.blobsDir, this.repositories(), file, this.readBytes, options,
    ));
    if (!matchesOcrSource(this.db, file, resource.id)) return null;
    const current = cached();
    if (current !== null || image === null || superseded()) return current;

    this.logger?.info(
      `[try_auto_ocr_single_image] Calling OCR for file ${resource.id} (${file.mimeType})`,
    );
    const ocrText = rustTrim(await this.recognize(image.mime, image.bytes));
    if (!matchesOcrSource(this.db, file, resource.id)) return null;
    const latest = cached();
    if (latest !== null || superseded()) return latest;
    if (ocrText === '' || ocrText === OCR_FAILED_MARKER) return null;
    // `indexing.rs:3354/3949`: image OCR caches without touching `updated_at`.
    this.cacheResourceOcrText(resource.id, ocrText, 'withoutTimestamp');
    if (cached() === ocrText) this.markOcrReady(file.id, 'image');
    return ocrText;
  }

  // ---------------------------------------------------------------- PDF pages

  private async recoverPdfPages(
    resource: VfsResourceRecord,
    emit: (event: Record<string, unknown>) => void,
    nativePages?: readonly string[],
  ): Promise<string | null> {
    const file = this.findFile(resource);
    if (file === null) {
      this.logger?.info(
        `[try_auto_ocr_pdf_pages] No file_id found for resource ${resource.id}, skipping`,
      );
      return null;
    }

    // Concurrency guard: the upload pipeline may have finished first, or a previous
    // truncated preview may have OCR'd only a subset of the now-expanded pages.
    const existing = file.ocrPagesJson ?? getFileOcrPagesById(this.db, file.id);
    const existingPages = existing !== null ? parseOcrPagesJson(existing) : [];
    const existingJoined = joinOcrPagesText(existingPages, '第', '页');

    if (file.mimeType !== null && file.mimeType.startsWith('image/')) {
      if (existingJoined !== null && existingJoined !== '') {
        this.cacheResourceOcrText(resource.id, existingJoined, 'ifEmpty');
        return existingJoined;
      }
      return this.recoverSingleImage(resource, file);
    }
    if (file.mimeType !== null && file.mimeType !== 'application/pdf') {
      if (existingJoined !== null && existingJoined !== '') {
        this.cacheResourceOcrText(resource.id, existingJoined, 'ifEmpty');
        return existingJoined;
      }
      this.logger?.info(
        `[try_auto_ocr_pdf_pages] File ${resource.id} has unsupported MIME type (${file.mimeType}), skipping OCR`,
      );
      return null;
    }

    if (file.previewJson === null || rustTrim(file.previewJson) === '') {
      if (existingJoined !== null && existingJoined !== '') {
        this.cacheResourceOcrText(resource.id, existingJoined, 'ifEmpty');
        return existingJoined;
      }
      this.logger?.info(
        `[try_auto_ocr_pdf_pages] No preview_json for file ${file.id} (resource ${resource.id}), cannot OCR without rendered pages`,
      );
      return null;
    }
    let preview: PreviewJson;
    try {
      preview = decodePreviewJson(file.previewJson);
    } catch (error) {
      if (!(error instanceof JsonSyntaxError)) throw error;
      if (existingJoined !== null && existingJoined !== '') {
        this.cacheResourceOcrText(resource.id, existingJoined, 'ifEmpty');
        return existingJoined;
      }
      throw new Error(`Failed to parse preview_json for file ${file.id}: ${error.message}`);
    }
    if (preview.pages.length === 0) {
      if (existingJoined !== null && existingJoined !== '') {
        this.cacheResourceOcrText(resource.id, existingJoined, 'ifEmpty');
        return existingJoined;
      }
      this.logger?.info(`[try_auto_ocr_pdf_pages] preview_json has 0 pages for file ${file.id}, skipping`);
      return null;
    }

    const existingOcrMap = parseStoredOcrPagesMap(existing, preview.pages);
    const workPages = pdfPagesWithinLimit(preview.pages, readPdfPreviewMaxPages(this.db));
    if (nativePages && nativePages.length !== Number(preview.totalPages)) return existingJoined;
    const pageInputs = findMissingOcrPages(workPages, existingOcrMap, nativePages);
    const superseded = this.recoveryGuard(file.id);
    if (!superseded) return existingJoined;
    // A later indexing pass must not bypass upload preferences. An empty
    // index still permits reuse of cached OCR, even with recognition disabled.
    const config = this.pdfOcrConfig?.();
    if (pageInputs.length === 0 || (config && (!config.enabled || !config.ocrScannedPdf || config.pdfTextThreshold < 1))) {
      if (existingJoined !== null && existingJoined !== '') {
        this.cacheResourceOcrText(resource.id, existingJoined, 'ifEmpty');
      }
      return existingJoined;
    }
    if (existing !== null && existingJoined === null && existingOcrMap.size === 0) {
      this.logger?.info(
        `[try_auto_ocr_pdf_pages] Existing ocr_pages_json for file ${file.id} could not be parsed into text, will re-OCR`,
      );
    }

    const available = await this.provider.available();
    if (!matchesOcrSource(this.db, file, resource.id)) return null;
    if (superseded()) return existingJoined;
    if (!available) {
      this.logger?.warn(
        `[try_auto_ocr_pdf_pages] OCR 模型未配置或不可用，跳过资源 ${resource.id} 的自动 OCR`,
      );
      if (existingJoined !== null && existingJoined !== '') {
        this.cacheResourceOcrText(resource.id, existingJoined, 'ifEmpty');
        return existingJoined;
      }
      return null;
    }

    const totalPages = workPages.length;
    this.logger?.info(
      existingOcrMap.size > 0
        ? `[try_auto_ocr_pdf_pages] Starting incremental auto-OCR for resource ${resource.id} (file=${file.id}, ${pageInputs.length} new pages out of ${totalPages})`
        : `[try_auto_ocr_pdf_pages] Starting auto-OCR for resource ${resource.id} (file=${file.id}, ${totalPages} pages)`,
    );
    emit({
      type: 'auto_ocr_started',
      resourceId: resource.id,
      fileId: file.id,
      totalPages: pageInputs.length,
      message: `开始自动 OCR (${pageInputs.length} 页)...`,
    });

    // A sibling can finish after the file has already been restored. Once any
    // worker sees a changed source, the whole batch must stay interrupted.
    let interrupted = false;
    const canContinue = () => {
      interrupted ||= superseded() || !matchesOcrSource(this.db, file, resource.id);
      return !interrupted;
    };
    const mergedMap = new Map<string, StoredOcrPage>(existingOcrMap);
    let failedCount = 0;
    let successCount = 0;
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (cursor < pageInputs.length) {
        const current = pageInputs[cursor];
        cursor += 1;
        if (current === undefined) return;
        try {
          const blobPath = this.blobPath(current.blobHash);
          if (blobPath === null) {
            throw new Error(`Blob not found: ${current.blobHash}`);
          }
          const bytes = await this.readBytes(blobPath);
          if (!canContinue()) return;
          const pageText = rustTrim(await this.recognize(current.mimeType, bytes));
          if (pageText === OCR_FAILED_MARKER) throw new Error('Page OCR failed');
          if (!canContinue()) return;
          mergedMap.set(ocrPageKey(current.pageIndex), {
            pageIndex: current.pageIndex,
            blocks: pageText === ''
              ? []
              : [{
                text: pageText,
                bbox: { x: 0, y: 0, width: 1, height: 1 },
              }],
          });
          successCount += 1;
        } catch (error) {
          if (!canContinue()) return;
          failedCount += 1;
          this.logger?.warn(
            `[try_auto_ocr_pdf_pages] OCR failed for page ${current.pageIndex} of resource ${resource.id}: ${messageOf(error)}`,
          );
        }
        const completed = successCount + failedCount;
        emit({
          type: 'auto_ocr_page',
          resourceId: resource.id,
          fileId: file.id,
          currentPage: completed,
          totalPages: pageInputs.length,
          successCount,
          percent: pageInputs.length > 0 ? Math.floor((completed / pageInputs.length) * 100) : 0,
          message: `自动 OCR 进度: ${completed}/${pageInputs.length} 页`,
        });
      }
    };
    await Promise.all(Array.from(
      { length: Math.min(AUTO_OCR_CONCURRENCY, pageInputs.length) }, () => worker(),
    ));

    // An explicit retry can finish in the time it takes a provider to reply.
    // Never publish an older result over the newer page cache or its progress.
    if (!matchesOcrSource(this.db, file, resource.id)) return null;
    const latest = getFileOcrPagesById(this.db, file.id);
    if (superseded() || latest !== existing) {
      return latest === null ? null : joinOcrPagesText(parseOcrPagesJson(latest), '第', '页');
    }
    // The original source is active again. A null result would index it as empty.
    if (interrupted) throw new SupersededTextIndex(resource.id);
    const mergedPages = sortStoredOcrPages(mergedMap.values());
    const results: OcrPageResult[] = mergedPages.map((page) => ({
      page_index: page.pageIndex,
      blocks: page.blocks,
    }));

    if (successCount === 0) {
      emit({
        type: 'auto_ocr_completed',
        resourceId: resource.id,
        fileId: file.id,
        success: false,
        successCount: 0,
        failCount: failedCount,
        totalPages: pageInputs.length,
        message: `自动 OCR 失败: 所有 ${pageInputs.length} 页均识别失败`,
      });
      if (existingJoined !== null && existingJoined !== '') {
        this.cacheResourceOcrText(resource.id, existingJoined, 'ifEmpty');
      }
      return existingJoined;
    }

    const totalPagesStored = knownPdfPageCount(preview.pages.length, preview);
    const json = JSON as typeof JSON & { rawJSON(value: string): unknown };
    const ocrJson = JSON.stringify({
      total_pages: totalPagesStored,
      covered_pages: coveredOcrPages(mergedPages),
      pages: results,
      completed_at: new Date().toISOString(),
    }, (_key, value: unknown) => typeof value === 'bigint' ? json.rawJSON(value.toString()) : value);
    if (successCount > 0) {
      updateOcrPagesJsonRow(this.db, file.id, ocrJson);
    }

    const combinedText = mergedPages
      .map((page) => ocrPageText(page))
      .filter((value) => rustTrim(value) !== '')
      .join('\n\n');
    if (combinedText !== '') {
      // `indexing.rs:3778`: combined PDF-page OCR updates `updated_at`.
      this.cacheResourceOcrText(resource.id, combinedText, 'withTimestamp');
      this.markOcrReady(file.id);
    }

    this.logger?.info(
      `[try_auto_ocr_pdf_pages] OCR completed for resource ${resource.id}: ${successCount} success, ${failedCount} failed out of ${pageInputs.length} pages (total cached=${mergedPages.length}/${totalPagesStored})`,
    );
    emit({
      type: 'auto_ocr_completed',
      resourceId: resource.id,
      fileId: file.id,
      success: combinedText !== '',
      successCount,
      failCount: failedCount,
      totalPages: pageInputs.length,
      textLength: utf8ByteLength(combinedText),
      message: combinedText === '' ? '自动 OCR 未识别到文本' : `自动 OCR 完成: ${successCount}/${pageInputs.length} 页成功`,
    });
    return combinedText === '' ? null : combinedText;
  }

  // ---------------------------------------------------------------- helpers

  /** Re-indexing can reuse cached OCR, but must yield to a cancelled, running or restarted upload. */
  private recoveryGuard(fileId: string): (() => boolean) | undefined {
    const initial = getProcessingRow(this.db, fileId);
    if (!initial || initial.status === 'cancelled' || this.isPdfRunning?.(fileId)
      || (initial.status === 'pending' && initial.error === RESTART_RECOVERY_REASON)) return undefined;
    return () => {
      if (this.isPdfRunning?.(fileId)) return true;
      const current = getProcessingRow(this.db, fileId);
      return !current || current.status !== initial.status || current.startedAt !== initial.startedAt
        || current.completedAt !== initial.completedAt;
    };
  }

  private findFile(resource: VfsResourceRecord): FileOcrRow | null {
    let fileId: string | null = null;
    const sourceId = resource.sourceId;
    if (sourceId !== null
      && (sourceId.startsWith('file_') || sourceId.startsWith('att_') || sourceId.startsWith('tb_'))) {
      if (fileExistsRow(this.db, sourceId)) fileId = sourceId;
    }
    if (fileId === null) fileId = getFileIdByResourceRow(this.db, resource.id);
    if (fileId === null) return null;
    const file = getFileOcrSourceRow(this.db, fileId);
    return file && matchesOcrSource(this.db, file, resource.id) ? file : null;
  }

  private blobPath(blobHash: string): string | null {
    const repos = this.repositories();
    if (repos === undefined) throw new Error('L11 vfsRepo service is not available');
    return repos.blobs.getBlobPath(this.db, this.blobsDir, blobHash);
  }

  private async recognize(mime: string | null, bytes: Uint8Array): Promise<string> {
    const mediaType = mime !== null && mime.startsWith('image/') ? mime : 'image/png';
    const dataUrl = `data:${mediaType};base64,${toBase64(bytes)}`;
    return this.provider.recognize(dataUrl, bytes, new AbortController().signal);
  }

  private cacheResourceOcrText(
    resourceId: string,
    textValue: string,
    mode: 'ifEmpty' | 'withTimestamp' | 'withoutTimestamp',
  ): void {
    const repos = this.repositories();
    if (repos === undefined) throw new Error('L11 vfsRepo service is not available');
    try {
      if (mode === 'ifEmpty') {
        updateResourceOcrTextIfEmpty(this.db, resourceId, textValue, repos);
      } else if (mode === 'withoutTimestamp') {
        updateResourceOcrTextWithoutTimestamp(this.db, resourceId, textValue, repos);
      } else {
        // indexing.rs:3777-3786: SQLite datetime('now') and unwrapped SQL errors;
        // the warning below remains best-effort, before readiness/completion.
        updateResourceOcrTextRow(this.db, resourceId, textValue, repos);
      }
    } catch (error) {
      this.logger?.warn(`[VfsIndexing] Failed to cache ocr_text for resource ${resourceId}: ${messageOf(error)}`);
    }
  }

  /** indexing.rs:3789-3833: step 10 runs whether or not any page text was recognised. */
  private markOcrReady(fileId: string, mediaType: 'pdf' | 'image' = 'pdf'): void {
    const raw = getProcessingProgressJson(this.db, fileId);
    if (raw === null) return;
    // indexing.rs:3799 `if let Ok(..) = serde_json::from_str`: unparsable progress is left untouched.
    const progress = tryParseProcessingProgress(raw);
    if (progress === null) return;
    if (mediaType === 'image') {
      if (progress.readyModes.includes('ocr')) return;
      progress.mediaType = mediaType;
    }
    if (!progress.readyModes.includes('ocr')) {
      progress.readyModes = [...progress.readyModes, 'ocr'];
      try { setProcessingProgressJson(this.db, fileId, serializeProcessingProgress(progress)); }
      catch (error) {
        this.logger?.warn(`[VfsIndexing] Failed to update processing_progress for file ${fileId}: ${messageOf(error)}`);
      }
    }
    // PDF events are emitted even when `ocr` was already ready (indexing.rs:3814-3831).
    if (this.events === undefined) return;
    const event = { fileId, status: processingProgressSnapshot(progress), mediaType };
    this.events.emit('media-processing-progress', event);
    if (mediaType === 'pdf') this.events.emit('pdf-processing-progress', event);
    this.logger?.info(`[VfsIndexing] Emitted media-processing-progress after auto-OCR: file=${fileId}, ready_modes=[${
      progress.readyModes.map((mode) => JSON.stringify(mode)).join(', ')}]`);
  }
}
