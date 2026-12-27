/**
 * Production PDF/image stage runtime.
 *
 * Ports `run_pdf_pipeline_internal`, `run_image_pipeline_internal`,
 * `stage_pdf_page_compression`, `stage_ocr_processing`, `stage_image_ocr`,
 * `stage_vector_indexing` and `backfill_missing_previews` from
 * `crates/dstu-vfs/src/vfs/pdf_processing_service.rs`. Native PDF rendering is
 * F7 `nativePdfium`/`nativeImage`; JPEG policy is F3 `imageQuality`; OCR is L02
 * `llmOcrModels` + `llmOcrHedge`; embedding/indexing is the L12 full indexer.
 * Every dependency is resolved lazily so providers that load after L12 apply
 * are picked up without caching `undefined`.
 */
import type { PdfiumDocument } from '../../../platform/native/pdfium/api.ts';
import { createWebCrypto } from '../../../platform/crypto/web.ts';
import { toBase64, toHex } from '../../../platform/crypto/encoding.ts';
import * as path from '../../../platform/util/path.ts';
import type { ProcessingIssue, ProcessingProgress, ProcessingStage } from '../api.ts';
import type { BackfillScope, PdfProgressCallbacks, PdfStageRuntime } from './pdf-service.ts';
import { parseMediaType } from './pdf-service.ts';
import { hasValidText, OCR_FAILED_MARKER } from './indexing-content.ts';
import { MAX_IMAGE_BYTES, mixedPdfPages } from '../../vfs-repos/api.ts';
import { getFileOcrPagesById, updateResourceOcrTextIfEmpty, updateResourceOcrTextRow } from '../repository/index-content.ts';
import {
  getPdfRuntimeFileRow, getProcessingRow, listPdfIdsMissingPreview, setProcessingProgressJson,
  matchesOcrSource, type PdfRuntimeFileRow as PdfRuntimeFile,
  updateCompressedBlobHashRow, updateExtractedTextRow,
  updateOcrPagesJsonRow, updatePreviewJsonOnlyRow, updatePreviewJsonRow, updateResourceOcrTextForFileRow,
} from '../repository/pdf.ts';
import { getBool } from '../repository/index-state.ts';
import {
  coveredOcrPages, findMissingOcrPages, hasAnyNonEmptyOcrPage, ocrPageKey, ocrPageText, parseStoredOcrPagesMap,
  sortStoredOcrPages, type StoredOcrPage,
} from './pdf-ocr-merge.ts';
import { getResourceOcrText, getUnitsByResource } from '../repository/index-units.ts';
import { rustTrim, takeChars, utf8ByteLength } from '../../../platform/util/portable.ts';
import {
  compressImagePath, imageExtensionForMime, ProcessingSlots, serializeProcessingProgress, tryParseProcessingProgress,
} from './pdf-processing.ts';
import {
  effectivePreviewPageTarget, knownPdfPageCount, needsPreviewExpansion, parsePreviewJson, pdfPagesWithinLimit,
  readPdfPreviewMaxPages,
  serializePreviewJson, type PreviewJson, type PreviewPage,
} from './pdf-preview.ts';
import {
  compressImage, ImageInputError, JPEG_MIME, messageOf, PNG_MIME, readCheckedImage, readOriginalMediaBytes,
  type PdfNativeRuntimeDeps, type PdfOcrProvider,
} from './pdf-runtime-deps.ts';
import { PreviewBlobWrites } from './pdf-preview-blobs.ts';
import { runMediaStage } from './media-stage.ts';
import { openPdfWithEmptyPassword, readOpenPdfText } from './pdf-text.ts';
export { parsePreviewJson, type PreviewJson, type PreviewPage } from './pdf-preview.ts';
export {
  defaultPdfOcrConfig, type PdfIndexRunner, type PdfNativeRuntimeDeps, type PdfOcrConfig,
  type PdfOcrProvider, type PdfRuntimeFile,
} from './pdf-runtime-deps.ts';

/** `pdf_preview.rs` defaults used by attachment uploads and background expansion. */
const PREVIEW_RENDER_DPI = 150;
const PREVIEW_TARGET_WIDTH = 1200;
const PREVIEW_MAX_HEIGHT = 1600;
const BACKFILL_LIMIT = 50;
const OCR_CONCURRENCY = 4;
const OCR_INITIAL_BACKOFF_MS = 1_000;
const OCR_MAX_BACKOFF_MS = 20_000;
const OCR_MAX_ATTEMPTS = 3;

interface PreviewOptions {
  callbacks?: PdfProgressCallbacks;
  document?: PdfiumDocument;
  missing?: ReadonlySet<PreviewPage>;
}

interface OcrBlock {
  text: string;
  bbox: { x: number; y: number; width: number; height: number };
}

interface OcrPageResult {
  pageIndex: number | bigint;
  blocks: OcrBlock[];
}

function dataUrl(bytes: Uint8Array, mime: string): string {
  return `data:${mime};base64,${toBase64(bytes)}`;
}

/** 并发上限：Rust `available_parallelism` 的 Web 等价物（`navigator.hardwareConcurrency`），上限 4。 */
function availableParallelism(): number {
  const navigatorLike = (globalThis as { navigator?: { hardwareConcurrency?: number } }).navigator;
  const count = navigatorLike?.hardwareConcurrency ?? 1;
  return Number.isFinite(count) && count >= 1 ? Math.floor(count) : 1;
}

/** `detail.rs` stage order is owned by `pdf-processing.ts`; compare locally. */
const stageOrder: Record<ProcessingStage, number> = {
  pending: 0, queued: 0, decode: 1, vad: 2, asr: 5, indexing: 6,
  text_extraction: 1, page_rendering: 2, page_compression: 3, image_compression: 4,
  ocr_processing: 5, vector_indexing: 6, completed: 7, completed_with_issues: 8, error: 9,
};

function atOrBefore(stage: ProcessingStage, target: ProcessingStage): boolean {
  return stageOrder[stage] <= stageOrder[target];
}

export class NativePdfStageRuntime implements PdfStageRuntime {
  private readonly deps: PdfNativeRuntimeDeps;
  private readonly slots: ProcessingSlots;
  private readonly expandingFiles = new Map<string, Promise<PreviewJson | null>>();

  constructor(deps: PdfNativeRuntimeDeps) {
    this.deps = deps;
    this.slots = deps.slots ?? new ProcessingSlots(
      Math.max(1, Math.min(4, availableParallelism())),
    );
  }

  mediaTempDir(): string {
    return path.join(this.deps.appDataDir, 'tmp', 'media');
  }

  async run(
    fileId: string,
    startStage: ProcessingStage,
    signal: AbortSignal,
    callbacks: PdfProgressCallbacks,
  ): ReturnType<PdfStageRuntime['run']> {
    const file = getPdfRuntimeFileRow(this.deps.db, fileId);
    if (file === null) throw new Error(`File not found: ${fileId}`);
    const mediaType = parseMediaType(file.mimeType ?? '', file.fileName);
    if (mediaType === 'pdf') return this.runPdf(file, startStage, signal, callbacks);
    if (mediaType === 'image') return this.runImage(file, startStage, signal, callbacks);
    if (mediaType === 'audio' || mediaType === 'video') {
      return runMediaStage(this.deps, file, mediaType, this.mediaTempDir(), signal, callbacks);
    }
    throw new Error(
      `Media processing for ${mediaType ?? 'unknown'} files requires the L18 media transcription pipeline`,
    );
  }

    // ---------------------------------------------------------------- PDF

  private async runPdf(
    file: PdfRuntimeFile,
    startStage: ProcessingStage,
    signal: AbortSignal,
    callbacks: PdfProgressCallbacks,
  ): Promise<{ readyModes: string[]; failedStages?: ProcessingIssue[]; totalPages?: number | bigint }> {
    const issues: ProcessingIssue[] = [];
    const readyModes: string[] = [];
    const { preview, hasText, scanned, totalPages, configuredMaxPages, ocrEnabled, native, needsPages } =
      await this.preparePdf(file, startStage, signal, callbacks);
    if (signal.aborted || !matchesOcrSource(this.deps.db, file)) return { readyModes };
    const existingOcrMap = parseStoredOcrPagesMap(file.ocrPagesJson, preview?.pages);
    let workPages = pdfPagesWithinLimit(preview?.pages ?? [], configuredMaxPages);
    const mixed = native !== undefined && native.length === Number(totalPages);
    const needsOcr = scanned || (mixed && ocrEnabled);
    let hasValidOcr = hasAnyNonEmptyOcrPage(existingOcrMap.values());

    if (mixed && !ocrEnabled && atOrBefore(startStage, 'ocr_processing')) {
      const missing = native.filter((page, index) => !page.trim() && (!configuredMaxPages || index < configuredMaxPages)
        && !existingOcrMap.has(ocrPageKey(index))).length;
      if (missing) issues.push({
        stage: 'ocr_processing',
        message: `还有 ${missing} 页没有文本层且未识别，已保留现有文字。可在设置中启用扫描版 PDF 自动 OCR 后重试`,
        retriable: true,
      });
    }

    // A short text layer or an earlier OCR page remains usable even if the
    // preview is gone. Keep retry available for the missing scanned pages.
    if (needsOcr && (preview
      ? needsPages && needsPreviewExpansion(preview, totalPages, configuredMaxPages)
      : atOrBefore(startStage, 'ocr_processing') && (hasValidOcr || hasText))) {
      issues.push({
        stage: 'page_rendering',
        message: preview
          ? '部分 PDF 页面未能渲染，已保留可用页面。请检查原文件后重试。'
          : 'PDF 页面未能渲染，已保留现有文字。可重试以补充识别。',
        retriable: true,
      });
    }

    if (hasText) readyModes.push('text');
    if (hasValidOcr) readyModes.push('ocr');

    // Stage 2.5: page compression happens before OCR and gates `image`.
    if (preview?.pages.length) {
      try {
        const needsCompression = this.pagesNeedCompression(workPages);
        if (needsCompression && !signal.aborted) {
          callbacks.status('page_compression');
          const started: ProcessingProgress = {
            stage: 'page_compression', currentPage: 0, totalPages, percent: 5,
            readyModes: [...readyModes], mediaType: 'pdf',
          };
          callbacks.status('page_compression', started);
          this.emit(callbacks, 'page_compression', started);
          const writes = new PreviewBlobWrites(this.deps);
          let published = false;
          try {
            // A later OCR repair must never republish rolled-back image references.
            const draft = { ...preview, pages: preview.pages.map(page => ({ ...page })) };
            const draftPages = pdfPagesWithinLimit(draft.pages, configuredMaxPages);
            await this.compressPreviewPages(file, draftPages, signal, callbacks, readyModes, writes);
            if (signal.aborted || !matchesOcrSource(this.deps.db, file)) return { readyModes };
            const serialized = serializePreviewJson(draft);
            updatePreviewJsonOnlyRow(this.deps.db, file.id, serialized);
            published = true;
            preview.pages = draft.pages;
            workPages = draftPages;
            file.previewJson = serialized;
          } finally {
            writes.finish(published);
          }
        }
      } catch (error) {
        if (signal.aborted) return { readyModes };
        this.deps.logger?.warn(`[PdfProcessingService] Page compression failed for ${file.id}: ${messageOf(error)}`);
      }
      readyModes.push('image');
    }

    // Stage 3: OCR for scanned PDFs (full or incremental for newly expanded pages).
    if (atOrBefore(startStage, 'ocr_processing') && preview?.pages.length && needsOcr && !signal.aborted) {
      const missing = findMissingOcrPages(workPages, existingOcrMap, native);
      if (!ocrEnabled) {
        if (missing.length > 0) {
          issues.push({
            stage: 'ocr_processing',
            message: hasValidOcr
              ? `还有 ${missing.length} 页未识别，已保留现有文字。可在设置中启用扫描版 PDF 自动 OCR 后重试`
              : hasText
                ? '该 PDF 的文本少于识别阈值，目前仅可检索已提取的文字。可在设置中启用扫描版 PDF 自动 OCR 后重试'
                : '该 PDF 缺少文本层且自动 OCR 未启用，内容无法被检索。请在 设置 → OCR 中启用扫描版 PDF OCR（并配置多模态/OCR 模型）后重试',
            retriable: true,
          });
        }
      } else if (missing.length > 0) {
        const cached = workPages.length - missing.length;
        callbacks.status('ocr_processing');
        this.emit(callbacks, 'ocr_processing', {
          stage: 'ocr_processing', currentPage: cached, totalPages, percent: 20 + (cached / workPages.length) * 55,
          readyModes: [...readyModes], mediaType: 'pdf',
        });
        try {
          const result = await this.ocrPdfPages(
            file, preview, existingOcrMap, missing, workPages.length, signal, callbacks, readyModes,
          );
          hasValidOcr = result.usable;
          if (!hasValidOcr && readyModes.includes('ocr')) readyModes.splice(readyModes.indexOf('ocr'), 1);
          if (result.failed > 0) {
            issues.push({
              stage: 'ocr_processing',
              message: `有 ${result.failed} 页 OCR 失败，可重试。已识别的页面会保留`,
              retriable: true,
            });
          }
        } catch (error) {
          if (signal.aborted) return { readyModes };
          this.deps.logger?.warn(`[PdfProcessingService] OCR processing failed for file ${file.id}: ${messageOf(error)}`);
          issues.push({
            stage: 'ocr_processing',
            message: messageOf(error),
            retriable: true,
          });
        }
      }
    } else if (!hasValidOcr && !preview?.pages.length && !hasText) {
      issues.push({
        stage: 'ocr_processing',
        message: 'PDF 页面渲染失败且缺少文本层，无法执行 OCR，内容不可检索。可尝试删除后重新导入，或检查 PDF 是否损坏/加密',
        retriable: true,
      });
    }
    if (hasValidOcr && !readyModes.includes('ocr')) readyModes.push('ocr');
    if (!hasValidOcr && !hasText && issues.length === 0) {
      issues.push({ stage: 'ocr_processing', message: '该 PDF 未提取到可检索的文本', retriable: true });
    }

    // Stage 4: vector indexing. Failures are recorded, never fatal.
    if (atOrBefore(startStage, 'vector_indexing') && !signal.aborted) {
      callbacks.status('vector_indexing');
      await this.indexFile(file, callbacks, readyModes, issues, 'pdf');
    }

    return { readyModes, failedStages: issues.length > 0 ? issues : undefined, totalPages };
  }

  /** Keep one PDFium document through extraction and rendering, then release it before OCR. */
  private async preparePdf(
    file: PdfRuntimeFile,
    startStage: ProcessingStage,
    signal: AbortSignal,
    callbacks: PdfProgressCallbacks,
  ) {
    const ocrConfig = this.deps.ocrConfig();
    let preview = parsePreviewJson(file.previewJson);
    if (preview?.pages.length === 0) preview = null;
    const recover = preview === null && (!hasValidText(file.extractedText, 1) || !file.pageCount)
      && atOrBefore(startStage, 'ocr_processing') && !signal.aborted;
    let document: PdfiumDocument | undefined;
    try {
      if (recover) {
        try {
          document = await this.openSourcePdf(file, signal);
          if (document) await this.recoverPdfText(file, document, signal);
        } catch (error) {
          if (!signal.aborted) this.deps.logger?.warn(`Failed to recover PDF text for ${file.id}: ${messageOf(error)}`);
        }
      }
      const hasText = hasValidText(file.extractedText, 1);
      const scanned = !hasValidText(file.extractedText, ocrConfig.pdfTextThreshold);
      let totalPages = knownPdfPageCount(file.pageCount, preview);
      const configuredMaxPages = readPdfPreviewMaxPages(this.deps.db);
      const ocrEnabled = ocrConfig.enabled && ocrConfig.ocrScannedPdf;
      const native = !scanned && ocrConfig.pdfTextThreshold > 0
        ? mixedPdfPages(file.extractedText, totalPages, configuredMaxPages) : undefined;
      // A readable scan may have no eager preview. Waiting for indexing to
      // backfill it leaves OCR and the attachment's ready modes one run behind.
      const needsPages = preview === null
        ? (!hasText || scanned || (native !== undefined && ocrEnabled)) && totalPages > 0 && atOrBefore(startStage, 'ocr_processing')
        : needsPreviewExpansion(preview, totalPages, configuredMaxPages);
      if (needsPages && (!recover || document)
        && !signal.aborted && this.deps.pdfium() !== undefined && this.deps.nativeImage() !== undefined) {
        try {
          const expanded = await this.expandFilePreviewDeduped(file, preview, signal, { callbacks, document });
          if (expanded !== null) {
            preview = expanded;
            totalPages = preview.totalPages;
          }
        } catch (error) {
          if (!signal.aborted) this.deps.logger?.warn(
            `[PdfProcessingService] PDF preview expansion failed for ${file.id}: ${messageOf(error)}`,
          );
        }
      }
      return { preview, hasText, scanned, totalPages, configuredMaxPages, ocrEnabled, native, needsPages };
    } finally {
      await document?.close();
    }
  }

  private async openSourcePdf(file: PdfRuntimeFile, signal: AbortSignal): Promise<PdfiumDocument | undefined> {
    if (signal.aborted) return;
    const repos = this.deps.repositories();
    if (repos === undefined) throw new Error('L11 vfsRepo service is not available');
    const maxBytes = repos.attachments.maxUploadSizeBytes('application/pdf');
    const bytes = await readOriginalMediaBytes(this.deps.db, this.deps.blobsDir, repos, file,
      path => this.deps.files().readBytes(path, { maxBytes, signal }));
    if (bytes === null || signal.aborted) return;
    return openPdfWithEmptyPassword(bytes, this.deps.pdfium());
  }

  private async recoverPdfText(file: PdfRuntimeFile, document: PdfiumDocument, signal: AbortSignal): Promise<void> {
    const result = await readOpenPdfText(document, this.deps.logger, signal);
    if (signal.aborted || result.pageCount === 0 || !matchesOcrSource(this.deps.db, file)) return;
    const extractedText = hasValidText(file.extractedText, 1) ? file.extractedText! : result.text ?? '';
    if (file.extractedText === extractedText && file.pageCount === result.pageCount) return;
    updateExtractedTextRow(this.deps.db, file.id, extractedText, result.pageCount);
    file.extractedText = extractedText;
    file.pageCount = result.pageCount;
  }

  /**
   * Expand a missing or truncated PDF preview up to the configured
   * `indexing.pdf_preview_max_pages` target (default `0` = all pages) without
   * re-rendering already-cached pages. Concurrent calls for the same `fileId`
   * share a single in-flight render pass.
   */
  async expandTruncatedPreview(
    fileId: string,
    signal: AbortSignal = new AbortController().signal,
    options?: { notify?: boolean },
  ): Promise<boolean> {
    const file = getPdfRuntimeFileRow(this.deps.db, fileId);
    if (file === null) return false;
    if (this.deps.pdfium() === undefined || this.deps.nativeImage() === undefined) return false;
    const notify = options?.notify !== false;
    const preview = parsePreviewJson(file.previewJson);
    if (preview && !needsPreviewExpansion(preview, knownPdfPageCount(file.pageCount, preview),
      readPdfPreviewMaxPages(this.deps.db))) return false;
    const expanded = await this.expandFilePreviewDeduped(file, preview, signal);
    if (notify && expanded !== null && file.resourceId !== null) {
      this.deps.onPreviewExpanded?.(file.resourceId);
    }
    return expanded !== null;
  }

  private expandFilePreviewDeduped(
    file: PdfRuntimeFile,
    existing: PreviewJson | null,
    signal: AbortSignal,
    options: PreviewOptions = {},
  ): Promise<PreviewJson | null> {
    const inFlight = this.expandingFiles.get(file.id);
    if (inFlight !== undefined) {
      return inFlight.then((updated) => {
        if (updated !== null) {
          file.pageCount = Number(updated.totalPages);
          file.previewJson = serializePreviewJson(updated);
        }
        return updated;
      });
    }
    // A retry must not join a cancelled renderer that is still closing its
    // native document. A late finally must not remove the retry's renderer.
    const release = (): void => {
      if (this.expandingFiles.get(file.id) === task) this.expandingFiles.delete(file.id);
    };
    const task = this.renderPreview(file, existing, signal, options).finally(() => {
      signal.removeEventListener('abort', release);
      release();
    });
    this.expandingFiles.set(file.id, task);
    signal.addEventListener('abort', release, { once: true });
    return task;
  }

  private async renderPreview(
    file: PdfRuntimeFile,
    existing: PreviewJson | null,
    signal: AbortSignal,
    { callbacks, document: borrowed, missing }: PreviewOptions,
  ): Promise<PreviewJson | null> {
    const writes = new PreviewBlobWrites(this.deps);
    const configuredMaxPages = readPdfPreviewMaxPages(this.deps.db);
    const document = borrowed ?? await this.openSourcePdf(file, signal);
    if (!document) return null;
    let published = false;
    try {
      const totalPages = document.pageCount;
      const renderedCount = effectivePreviewPageTarget(totalPages, configuredMaxPages);
      const cachedPages = existing?.pages ?? [];
      if (renderedCount === 0) return null;
      // A lower limit restricts rendering, but does not invalidate previously cached pages.
      const pagesByIndex = new Map<number, PreviewPage>();
      for (const page of cachedPages) {
        if (missing?.has(page)) {
          // A missing file may still own a reference in the blob table.
          if (page.blobHash !== file.blobHash) writes.replace(page.blobHash);
          if (page.compressedBlobHash && page.compressedBlobHash !== page.blobHash
            && page.compressedBlobHash !== file.blobHash) writes.replace(page.compressedBlobHash);
          continue;
        }
        const idx = typeof page.pageIndex === 'bigint' ? Number(page.pageIndex) : page.pageIndex;
        if (Number.isSafeInteger(idx) && idx >= 0 && idx < totalPages) {
          pagesByIndex.set(idx, page);
        }
      }
      const image = this.deps.nativeImage();
      if (image === undefined) throw new Error('F7 nativeImage service is not available');
      // Use the upload JPEG format during active processing so a missing
      // preview does not require a second compression pass over the entire PDF.
      // Standalone backfill still creates lossless originals for later processing.
      const compress = existing !== null || callbacks !== undefined;
      const mimeType = compress ? JPEG_MIME : PNG_MIME;
      const previousCount = pagesByIndex.size;
      let failedPage = false;
      for (let index = 0; index < renderedCount; index += 1) {
        if (signal.aborted) return null;
        if (pagesByIndex.has(index)) continue;
        let rendered;
        try {
          const page = await document.page(index);
          const { width, height } = fitPage(page.width, page.height);
          rendered = await page.render({ width, height, annotations: false });
        } catch (error) {
          if (signal.aborted) return null;
          failedPage = true;
          this.deps.logger?.warn(`[PdfProcessingService] Failed to render ${file.id} page ${index + 1}: ${messageOf(error)}`);
          continue;
        }
        if (signal.aborted) return null;
        const encoded = await image.encode(rendered, compress ? { format: 'jpeg', quality: 75 } : { format: 'png' });
        if (signal.aborted) return null;
        const blobHash = await writes.store(encoded, mimeType);
        if (signal.aborted) return null;
        pagesByIndex.set(index, {
          pageIndex: index,
          blobHash,
          ...(compress ? { compressedBlobHash: blobHash } : {}),
          width: rendered.width,
          height: rendered.height,
          mimeType,
        });
        if (callbacks !== undefined) {
          this.emit(callbacks, 'page_rendering', {
            stage: 'page_rendering',
            currentPage: index + 1,
            totalPages: renderedCount,
            percent: renderedCount > 0 ? Math.min(5, ((index + 1) / renderedCount) * 5) : 5,
            readyModes: [],
            mediaType: 'pdf',
          });
        }
      }
      if (signal.aborted || (failedPage && pagesByIndex.size === previousCount)
        || !matchesOcrSource(this.deps.db, file)) return null;
      const pages = [...pagesByIndex.values()].sort((a, b) => Number(a.pageIndex) - Number(b.pageIndex));
      const expanded: PreviewJson = {
        pages,
        renderDpi: existing?.renderDpi || PREVIEW_RENDER_DPI,
        totalPages,
        renderedAt: this.nowIso(),
        isTruncated: totalPages > pages.length,
        maxRenderedPages: configuredMaxPages > 0 ? configuredMaxPages : renderedCount,
      };
      const serialized = serializePreviewJson(expanded);
      updatePreviewJsonRow(this.deps.db, file.id, serialized, totalPages);
      published = true;
      file.pageCount = totalPages;
      file.previewJson = serialized;
      this.deps.logger?.info(
        `[PdfProcessingService] Expanded PDF preview for ${file.id}: ${cachedPages.length} -> ${pages.length}/${totalPages} pages`,
      );
      return expanded;
    } finally {
      writes.finish(published);
      if (!borrowed) await document.close();
    }
  }

  private pagesNeedCompression(pages: readonly PreviewPage[]): boolean {
    const repos = this.deps.repositories();
    for (const page of pages) {
      const hash = page.compressedBlobHash;
      if (hash === undefined || rustTrim(hash) === '') return true;
      if (repos !== undefined
        && repos.blobs.getBlobPath(this.deps.db, this.deps.blobsDir, hash) === null) {
        return true;
      }
    }
    return false;
  }

  private async compressPreviewPages(
    file: PdfRuntimeFile,
    pages: readonly PreviewPage[],
    signal: AbortSignal,
    callbacks: PdfProgressCallbacks,
    readyModes: string[],
    writes: PreviewBlobWrites,
  ): Promise<void> {
    const { repos } = writes;
    const total = pages.length;
    for (const [index, page] of pages.entries()) {
      if (signal.aborted) return;
      const staleHash = page.compressedBlobHash;
      if (staleHash !== undefined && rustTrim(staleHash) !== ''
        && repos.blobs.getBlobPath(this.deps.db, this.deps.blobsDir, staleHash) !== null) {
        continue;
      }
      const sourcePath = repos.blobs.getBlobPath(this.deps.db, this.deps.blobsDir, page.blobHash);
      if (sourcePath === null) {
        this.deps.logger?.warn(
          `[PdfProcessingService] Blob not found for page ${index}: ${page.blobHash}`,
        );
        continue;
      }
      let compressed: Uint8Array | null;
      let originalSize = 0;
      try {
        const result = await compressImagePath({
          slots: this.slots,
          readFile: async (filePath) => this.deps.files().readBytes(filePath, { maxBytes: MAX_IMAGE_BYTES, signal }),
          compress: (bytes, quality) => compressImage(this.deps, bytes, quality),
        }, sourcePath, signal, 'low');
        compressed = result?.compressed ?? null;
        originalSize = result?.originalSize ?? 0;
      } catch (error) {
        this.deps.logger?.warn(
          `[PdfProcessingService] Failed to compress page ${index}: ${messageOf(error)}`,
        );
        continue;
      }
      if (compressed === null) return;
      if (staleHash && staleHash !== file.blobHash && staleHash !== page.blobHash) writes.replace(staleHash);
      page.compressedBlobHash = compressed.byteLength >= originalSize * 9 / 10 || compressed.byteLength === 0
        ? page.blobHash : await writes.store(compressed, JPEG_MIME);
      if (signal.aborted) return;
      const percent = total === 0 ? 5 : 5 + (index / total) * 15;
      this.emit(callbacks, 'page_compression', {
        stage: 'page_compression', currentPage: index + 1, totalPages: total,
        percent, readyModes: [...readyModes], mediaType: 'pdf',
      });
    }
  }

  private async ocrPdfPages(
    file: PdfRuntimeFile,
    preview: PreviewJson,
    existingOcrMap: ReadonlyMap<string, StoredOcrPage>,
    pagesToOcr: readonly PreviewPage[],
    total: number,
    signal: AbortSignal,
    callbacks: PdfProgressCallbacks,
    readyModes: string[],
  ): Promise<{ usable: boolean; failed: number }> {
    const provider = this.deps.ocr();
    if (provider === undefined || !(await provider.available())) {
      throw new Error('OCR 模型未配置或不可用');
    }
    const repos = this.deps.repositories();
    if (repos === undefined) throw new Error('L11 vfsRepo service is not available');
    const totalPages = knownPdfPageCount(file.pageCount, preview);
    const mergedMap = new Map<string, StoredOcrPage>(existingOcrMap);
    const readPage = async (page: PreviewPage): Promise<Uint8Array> => {
      const path = repos.blobs.getBlobPath(this.deps.db, this.deps.blobsDir, page.blobHash);
      if (path === null) throw new Error('Page image unavailable');
      const bytes = await this.deps.files().readBytes(path, { maxBytes: MAX_IMAGE_BYTES, signal });
      if (!bytes.length) throw new Error('Page image is empty');
      return bytes;
    };
    // Inspect the cache only after an actual read fails. Concurrent OCR workers
    // share one repair and reuse all other pages from the original preview.
    let repair: Promise<PreviewJson | null> | undefined;
    const rebuildMissing = async (failedPage: PreviewPage) => {
      if (!this.deps.pdfium() || !this.deps.nativeImage()) return null;
      const maxPages = readPdfPreviewMaxPages(this.deps.db);
      const missing = new Set<PreviewPage>();
      for (const cached of pdfPagesWithinLimit(preview.pages, maxPages)) {
        if (signal.aborted) return null;
        const path = repos.blobs.getBlobPath(this.deps.db, this.deps.blobsDir, cached.blobHash);
        if (cached.blobHash === failedPage.blobHash || path === null || !await this.deps.files().exists(path)) {
          missing.add(cached);
        }
      }
      return this.expandFilePreviewDeduped(file, preview, signal, { missing });
    };
    let failed = 0;
    let completed = total - pagesToOcr.length;
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < pagesToOcr.length) {
        if (signal.aborted) return;
        const index = cursor;
        cursor += 1;
        let page = pagesToOcr[index]!;
        try {
          let bytes: Uint8Array;
          try { bytes = await readPage(page); }
          catch (error) {
            if (signal.aborted) return;
            repair ??= rebuildMissing(page);
            const restored = (await repair)?.pages.find(item => item.pageIndex === page.pageIndex);
            if (!restored || signal.aborted) throw error;
            page = restored;
            bytes = await readPage(page);
          }
          if (signal.aborted) return;
          const mime = page.mimeType === JPEG_MIME ? JPEG_MIME : PNG_MIME;
          const pageText = await this.ocrWithRetry(provider, dataUrl(bytes, mime), bytes, page.pageIndex, signal);
          if (signal.aborted) return;
          const trimmedPageText = rustTrim(pageText);
          if (trimmedPageText === OCR_FAILED_MARKER) throw new Error('Page OCR failed');
          mergedMap.set(ocrPageKey(page.pageIndex), {
            pageIndex: page.pageIndex,
            blocks: trimmedPageText === ''
              ? []
              : [{
                text: pageText,
                bbox: { x: 0, y: 0, width: 1, height: 1 },
              }],
          });
        } catch {
          failed += 1;
        }
        if (signal.aborted) return;
        completed += 1;
        const percent = total > 0 ? 20 + (completed / total) * 55 : 75;
        this.emit(callbacks, 'ocr_processing', {
          stage: 'ocr_processing', currentPage: completed, totalPages, percent,
          readyModes: [...readyModes], mediaType: 'pdf',
        });
      }
    };
    // Abort listeners run synchronously. Save only accepted results before
    // a replacement can load this file, without rewriting a large PDF's full
    // cache on every page or waiting for a provider that ignores cancellation.
    const saveInterrupted = (): void => {
      if (mergedMap.size === existingOcrMap.size) return;
      try {
        if (!matchesOcrSource(this.deps.db, file) || getFileOcrPagesById(this.deps.db, file.id) !== file.ocrPagesJson) return;
        this.savePdfOcr(file, totalPages, sortStoredOcrPages(mergedMap.values()), existingOcrMap.size > 0);
        // cancel() persists its status before aborting. Only advertise text
        // after the partial cache is durable, without resuming a paused job.
        if (!hasAnyNonEmptyOcrPage(mergedMap.values())) return;
        const row = getProcessingRow(this.deps.db, file.id);
        if (row?.status !== 'cancelled' || !row.progressJson) return;
        const progress = tryParseProcessingProgress(row.progressJson);
        if (progress?.stage === 'cancelled' && !progress.readyModes.includes('ocr')) {
          progress.readyModes.push('ocr');
          setProcessingProgressJson(this.deps.db, file.id, serializeProcessingProgress(progress));
        }
      } catch (error) {
        this.deps.logger?.warn(`[PdfProcessingService] Failed to save interrupted OCR for ${file.id}: ${messageOf(error)}`);
      }
    };
    signal.addEventListener('abort', saveInterrupted, { once: true });
    try {
      await Promise.all(Array.from(
        { length: Math.min(OCR_CONCURRENCY, pagesToOcr.length) }, () => worker(),
      ));
    } finally {
      signal.removeEventListener('abort', saveInterrupted);
    }
    if (signal.aborted) return { usable: false, failed: 0 };
    // A manual edit or a concurrent recovery owns the newer cache. Keep its
    // actual ready state without replacing even an intentionally blank page.
    if (!matchesOcrSource(this.deps.db, file)) return { usable: false, failed: 0 };
    const latest = getFileOcrPagesById(this.deps.db, file.id);
    if (latest !== file.ocrPagesJson) {
      const pages = parseStoredOcrPagesMap(latest, preview.pages);
      return { usable: hasAnyNonEmptyOcrPage(pages.values()), failed: 0 };
    }
    // A failed retry must not normalize or replace the original cached data.
    if (failed === pagesToOcr.length) {
      return { usable: hasAnyNonEmptyOcrPage(existingOcrMap.values()), failed };
    }

    const mergedPages = sortStoredOcrPages(mergedMap.values());
    // Partial failures are reported separately. A readable page remains
    // selectable even if most of the other pages are still missing.
    const usable = hasAnyNonEmptyOcrPage(mergedPages);
    this.savePdfOcr(file, totalPages, mergedPages, existingOcrMap.size > 0);
    if (usable) {
      if (!readyModes.includes('ocr')) readyModes.push('ocr');
      if (failed > 0) {
        this.deps.logger?.info(
          `[PdfProcessingService] OCR partially succeeded for file ${file.id}: ${failed} pages failed`,
        );
      }
    }
    return { usable, failed };
  }

  private savePdfOcr(
    file: PdfRuntimeFile,
    totalPages: number | bigint,
    mergedPages: readonly StoredOcrPage[],
    incremental: boolean,
  ): void {
    const results: OcrPageResult[] = mergedPages.map((page) => ({
      pageIndex: page.pageIndex,
      blocks: page.blocks,
    }));
    const payload = {
      totalPages,
      coveredPages: coveredOcrPages(mergedPages),
      pages: results,
      completedAt: this.nowIso(),
    };
    const json = JSON as typeof JSON & { rawJSON(value: string): unknown };
    const serializedOcr = JSON.stringify(payload,
      (_key, value: unknown) => typeof value === 'bigint' ? json.rawJSON(value.toString()) : value);
    updateOcrPagesJsonRow(this.deps.db, file.id, serializedOcr);
    file.ocrPagesJson = serializedOcr;

    const joined = mergedPages
      .map((page) => {
        const pageText = ocrPageText(page);
        if (pageText === '') return null;
        const number = BigInt(page.pageIndex) + 1n;
        return `第 ${number} 页\n${pageText}`;
      })
      .filter((part): part is string => part !== null)
      .join('\n\n');
    if (joined && file.resourceId !== null) {
      if (incremental) {
        updateResourceOcrTextRow(
          this.deps.db, file.resourceId, joined, this.deps.repositories?.(),
        );
      } else {
        updateResourceOcrTextIfEmpty(
          this.deps.db, file.resourceId, joined, this.deps.repositories?.(),
        );
      }
    }
  }

  // ---------------------------------------------------------------- image

  private async runImage(
    file: PdfRuntimeFile,
    startStage: ProcessingStage,
    signal: AbortSignal,
    callbacks: PdfProgressCallbacks,
  ): Promise<{ readyModes: string[]; failedStages?: ProcessingIssue[]; currentPage?: number; totalPages?: number }> {
    const issues: ProcessingIssue[] = [];
    const readyModes: string[] = ['image'];
    const ocrConfig = this.deps.ocrConfig();
    const hasOcr = file.resourceId !== null && getResourceOcrText(this.deps.db, file.resourceId) !== null;

    if (hasOcr) readyModes.push('ocr');

    if (atOrBefore(startStage, 'image_compression') && !signal.aborted) {
      this.emit(callbacks, 'image_compression', {
        stage: 'image_compression', currentPage: 1, totalPages: 1, percent: 10,
        readyModes: [...readyModes], mediaType: 'image',
      });
      try {
        await compressImageFile(this.deps, this.slots, file, signal);
      } catch (error) {
        if (signal.aborted) return { readyModes };
        if (error instanceof ImageInputError) throw error;
        // Compression is an optimization: Rust keeps the original image.
        this.deps.logger?.warn(
          `[MediaProcessingService] Image compression failed for file ${file.id}: ${messageOf(error)}; using original`,
        );
      }
      this.emit(callbacks, 'image_compression', {
        stage: 'image_compression', currentPage: 1, totalPages: 1, percent: 25,
        readyModes: [...readyModes], mediaType: 'image',
      });
    }

    const multimodal = await this.deps.chatModelIsMultimodal();
    const shouldRunImageOcr = ocrConfig.enabled && ocrConfig.ocrImages && !multimodal;
    if (atOrBefore(startStage, 'ocr_processing') && !hasOcr && shouldRunImageOcr
      && !signal.aborted) {
      this.emit(callbacks, 'ocr_processing', {
        stage: 'ocr_processing', currentPage: 1, totalPages: 1, percent: 40,
        readyModes: [...readyModes], mediaType: 'image',
      });
      try {
        const text = await ocrImageFile(this.deps, file, signal);
        if (text !== null && rustTrim(text) !== '') {
          if (!readyModes.includes('ocr')) readyModes.push('ocr');
        }
      } catch (error) {
        if (signal.aborted) return { readyModes };
        if (error instanceof ImageInputError) throw error;
        this.deps.logger?.warn(`[MediaProcessingService] Image OCR failed for file ${file.id}: ${messageOf(error)}`);
        issues.push({
          stage: 'ocr_processing',
          message: messageOf(error),
          retriable: true,
        });
      }
    }

    if (atOrBefore(startStage, 'vector_indexing') && file.resourceId !== null && !signal.aborted) {
      callbacks.status('vector_indexing');
      await this.indexFile(file, callbacks, readyModes, issues, 'image');
    }
    return {
      readyModes, failedStages: issues.length > 0 ? issues : undefined, currentPage: 1, totalPages: 1,
    };
  }

  // ---------------------------------------------------------------- vector

  /** `stage_vector_indexing` (3309-3595); the caller already wrote `VectorIndexing`. */
  private async indexFile(
    file: PdfRuntimeFile,
    callbacks: PdfProgressCallbacks,
    readyModes: readonly string[],
    issues: ProcessingIssue[],
    mediaType: 'pdf' | 'image',
  ): Promise<void> {
    if (!matchesOcrSource(this.deps.db, file)) return;
    if (!getBool(this.deps.db, 'indexing.enabled', true)) {
      this.deps.logger?.info(`[PdfProcessingService] Automatic vector indexing disabled for file: ${file.id}`);
      return;
    }
    if (file.resourceId !== null && getUnitsByResource(this.deps.db, file.resourceId)
      .some((unit) => unit.textState === 'indexing' || unit.mmState === 'indexing')) {
      this.deps.logger?.warn(`[PdfProcessingService] Resource ${file.id} is already being indexed, skipping`);
      return;
    }
    const runner = this.deps.indexing();
    if (runner === undefined) {
      issues.push({ stage: 'vector_indexing', message: '嵌入索引服务不可用', retriable: true });
      return;
    }
    if (file.resourceId === null) {
      issues.push({
        stage: 'vector_indexing',
        message: `INVALID_OPERATION: vector_indexing - File ${file.id} has no associated resource`,
        retriable: true,
      });
      return;
    }
    const progress = (percent: number): ProcessingProgress => ({
      stage: 'vector_indexing',
      ...(file.pageCount === null ? {} : { totalPages: file.pageCount }),
      percent, readyModes: [...readyModes], mediaType,
    });
    this.emit(callbacks, 'vector_indexing', progress(75));
    // Rust syncs units here (vfs_index_units only); the full indexer re-syncs inside indexResource.
    this.emit(callbacks, 'vector_indexing', progress(85));
    try {
      // The last run may have saved OCR before cancellation or while indexing
      // was unavailable. Reconcile pages on retry without running OCR again.
      await runner.indexResource(file.resourceId, null, null, {
        recoverOcr: false, refreshUnits: mediaType === 'pdf' && file.ocrPagesJson !== null,
      });
    } catch (error) {
      // Rust :3568-3574: index failures only warn; the file stays usable.
      this.deps.logger?.warn(`[PdfProcessingService] Vector indexing failed for file ${file.id}: ${messageOf(error)}`);
    }
    this.emit(callbacks, 'vector_indexing', progress(95));
  }

  // ---------------------------------------------------------------- backfill

  backfillMissingPreviews(limit: number, scope?: BackfillScope): number {
    const count = Math.max(0, Math.min(limit, BACKFILL_LIMIT));
    if (count === 0) return 0;
    const configuredMaxPages = readPdfPreviewMaxPages(this.deps.db);
    const fileIds = listPdfIdsMissingPreview(this.deps.db, count, configuredMaxPages);
    if (fileIds.length === 0) {
      this.deps.logger?.info('[PdfProcessingService] Backfill: no historical PDFs missing preview_json');
      return 0;
    }
    this.deps.logger?.info(
      `[PdfProcessingService] Backfill: found ${fileIds.length} historical PDFs needing preview render/expansion, processing in background`,
    );
    const signal = scope?.signal ?? new AbortController().signal;
    const task = this.runBackfill(fileIds, signal).catch((error: unknown) => {
      this.deps.logger?.warn(`[PdfProcessingService] Backfill failed: ${messageOf(error)}`);
    });
    scope?.track(task);
    return fileIds.length;
  }

  private async runBackfill(fileIds: readonly string[], signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    // Yield past the synchronous startup finalizer turn using a portable microtask hop
    // (no Node-only globals or setTimeout timers).
    await Promise.resolve();
    for (const fileId of fileIds) {
      if (signal.aborted) return;
      const file = getPdfRuntimeFileRow(this.deps.db, fileId);
      if (file === null) continue;
      try {
        let updated: PreviewJson | null = null;
        const parsed = parsePreviewJson(file.previewJson);
        if (parsed === null) {
          updated = await this.expandFilePreviewDeduped(file, null, signal);
        } else {
          const totalPages = knownPdfPageCount(file.pageCount, parsed);
          const configuredMaxPages = readPdfPreviewMaxPages(this.deps.db);
          if (needsPreviewExpansion(parsed, totalPages, configuredMaxPages)) {
            updated = await this.expandFilePreviewDeduped(file, parsed, signal);
          }
        }
        if (updated !== null && file.resourceId !== null) {
          this.deps.onPreviewExpanded?.(file.resourceId);
        }
      } catch (error) {
        if (signal.aborted) return;
        this.deps.logger?.warn(
          `[PdfProcessingService] Backfill failed for file ${fileId}: ${messageOf(error)}`,
        );
      }
    }
  }

  // ---------------------------------------------------------------- helpers

  private async ocrWithRetry(
    provider: PdfOcrProvider,
    url: string,
    bytes: Uint8Array,
    pageIndex: number | bigint,
    signal: AbortSignal,
  ): Promise<string> {
    let attempt = 0;
    let backoff = OCR_INITIAL_BACKOFF_MS;
    for (;;) {
      if (signal.aborted) throw new Error('Cancelled');
      try {
        return await provider.recognize(url, bytes, signal);
      } catch (error) {
        if (signal.aborted) throw new Error('Cancelled');
        if (!isRateLimitError(error) || attempt >= OCR_MAX_ATTEMPTS) throw error;
        attempt += 1;
        this.deps.logger?.warn(
          `[PdfProcessingService] OCR rate limited for page ${pageIndex}, retrying (${attempt}/${OCR_MAX_ATTEMPTS}), backoff=${backoff}ms`,
        );
        await delay(backoff, signal);
        backoff = Math.min(backoff * 2, OCR_MAX_BACKOFF_MS);
      }
    }
  }

  private emit(
    callbacks: PdfProgressCallbacks,
    stage: ProcessingStage,
    progress: ProcessingProgress,
  ): void {
    callbacks.progress(stage, progress);
  }

  private nowIso(): string {
    return this.deps.nowIso?.() ?? new Date().toISOString();
  }
}

// ---------------------------------------------------------------- image file stages

/**
 * `pdf_processing_service.rs` image-file stages: `stage_image_compression` (low-quality JPEG
 * replacement kept only when it saves ≥10%) and `stage_image_ocr_with_base64` (free-text OCR
 * through a private temp file, persisted to `resources.ocr_text`).
 */
async function compressImageFile(
  deps: PdfNativeRuntimeDeps, slots: ProcessingSlots, file: PdfRuntimeFile, signal: AbortSignal,
): Promise<void> {
  const repos = deps.repositories();
  if (repos === undefined) throw new Error('L11 vfsRepo service is not available');
  if (file.blobHash === null) {
    deps.logger?.warn(`[MediaProcessingService] Image compression skipped: no content for file ${file.id}`);
    return;
  }
  const existing = file.compressedBlobHash;
  if (existing !== null && rustTrim(existing) !== ''
    && repos.blobs.getBlobPath(deps.db, deps.blobsDir, existing) !== null) {
    return;
  }
  const blobPath = repos.blobs.getBlobPath(deps.db, deps.blobsDir, file.blobHash);
  if (blobPath === null) throw new Error(`Blob not found: ${file.blobHash}`);
  const result = await compressImagePath({
    slots,
    readFile: async filePath => {
      const image = await readCheckedImage(file.mimeType, options => deps.files().readBytes(filePath, options), signal);
      if (image === null) throw new ImageInputError(`Image content not found: ${file.id}`);
      return image.bytes;
    },
    compress: (bytes, quality) => compressImage(deps, bytes, quality),
  }, blobPath, signal, 'low');
  if (result === null) return;
  let finalHash = file.blobHash;
  if (result.compressed.byteLength < result.originalSize * 9 / 10
    && result.compressed.byteLength > 0) {
    const compressedHash = toHex(await createWebCrypto().digest('SHA-256', result.compressed));
    const path = await repos.blobs.persistBlob(deps.db, deps.blobsDir, result.compressed, 'jpg');
    repos.blobs.storeBlob(deps.db, deps.blobsDir, result.compressed, JPEG_MIME, 'jpg', path);
    finalHash = compressedHash;
  }
  updateCompressedBlobHashRow(deps.db, file.id, finalHash);
  if (existing !== null && rustTrim(existing) !== '' && existing !== file.blobHash
    && existing !== finalHash) {
    try { repos.blobs.decrementRef(deps.db, existing); }
    catch (error) {
      deps.logger?.warn(
        `[MediaProcessingService] Failed to decrement stale compressed blob ${existing}: ${messageOf(error)}`,
      );
    }
  }
}

async function ocrImageFile(deps: PdfNativeRuntimeDeps, file: PdfRuntimeFile, signal: AbortSignal): Promise<string | null> {
  const repos = deps.repositories();
  const provider = deps.ocr();
  if (repos === undefined) throw new Error('L11 vfsRepo service is not available');
  if (provider === undefined || !(await provider.available())) {
    throw new Error('OCR 模型未配置或不可用');
  }
  const image = await readCheckedImage(file.mimeType, options => readOriginalMediaBytes(
    deps.db, deps.blobsDir, repos, file, (path, limits) => deps.files().readBytes(path, limits), options,
  ), signal);
  if (image === null) throw new Error(`Image content not found: ${file.id}`);
  const { bytes, mime } = image;
  if (signal.aborted) return '';
  deps.logger?.info(`[OCR_DIAG] stage_image_ocr_with_base64 START: file_id=${file.id}, mime_type=${mime}, base64_len=${4 * Math.ceil(bytes.length / 3)}`);
  deps.logger?.info(`[OCR_DIAG] file->resource mapping: file_id=${file.id} -> resource_id=${file.resourceId === null ? 'None' : `Some(${JSON.stringify(file.resourceId)})`}`);
  const files = deps.files();
  let directory: string | undefined;
  let ocrText: string;
  try {
    let imagePath: string;
    try {
      // `tempfile::tempdir`：唯一目录名 + 独占创建 0600 文件，目录与文件都经 `ctx.files`。
      directory = path.join(deps.appDataDir, 'tmp', 'media', `ds-attachment-ocr-${globalThis.crypto.randomUUID()}`);
      await files.mkdir(directory, { recursive: true });
      imagePath = path.join(directory, `${path.basename(directory)}${imageExtensionForMime(mime)}`);
      await files.writeBytes(imagePath, bytes, { exclusive: true, unixMode: 0o600 });
    } catch (error) {
      throw new Error(`Create OCR temp image failed: ${messageOf(error)}`);
    }
    deps.logger?.info(`[OCR_DIAG] calling OCR engines with fallback for file_id=${file.id}`);
    try {
      if (provider.recognizeFile === undefined) throw new Error('L02 llmOcrPages service is not available');
      // Rust's free-text file entry has no cancellation token or outer retry.
      ocrText = await provider.recognizeFile(imagePath);
    } catch (error) {
      deps.logger?.warn(`[OCR_DIAG] OCR (all engines) FAILED for file_id=${file.id}: ${messageOf(error)}`);
      throw new Error(`OCR API call failed: ${messageOf(error)}`);
    }
  } finally {
    // NamedTempFile Drop ignores close/unlink errors and never masks the OCR result.
    if (directory !== undefined) await files.rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
  if (signal.aborted) return '';
  // Recognition runs outside the DB. A new file binding or a newer cache
  // can arrive while the provider is still processing the original bytes.
  if (!matchesOcrSource(deps.db, file)) return null;
  const cached = file.resourceId === null ? null : getResourceOcrText(deps.db, file.resourceId);
  if (cached !== null) return cached;
  if (rustTrim(ocrText) === OCR_FAILED_MARKER) throw new Error('图片文字识别失败，可重试');
  deps.logger?.info(`[OCR_DIAG] OCR API returned for file_id=${file.id}: text_len=${utf8ByteLength(ocrText)}, preview="${takeChars(ocrText, 100)}"`);
  if (rustTrim(ocrText) === '') {
    deps.logger?.warn(
      `[OCR_DIAG] OCR API returned EMPTY text for file_id=${file.id}, NOT writing to DB (keeping ocr_text as NULL so retry is possible). Possible causes: (1) OCR model does not support vision, (2) API returned empty response, (3) image has no recognizable text`,
    );
    return ocrText;
  }
  const updated = updateResourceOcrTextForFileRow(deps.db, file.id, ocrText, repos);
  if (updated === 0) {
    deps.logger?.warn(`[OCR_DIAG] OCR text NOT persisted: file_id=${file.id}, rows_affected=0. resource_id lookup failed (files.resource_id may be NULL). Returning error to prevent ready_modes from falsely including 'ocr'.`);
    throw new Error(`OCR text produced but DB save failed (rows_affected=0) for file_id=${file.id}`);
  }
  deps.logger?.info(`[OCR_DIAG] OCR text saved to resources table: file_id=${file.id}, rows_affected=${updated}`);
  return ocrText;
}

function readMediaBytes(deps: PdfNativeRuntimeDeps, file: PdfRuntimeFile): Promise<Uint8Array | null> {
  return readOriginalMediaBytes(deps.db, deps.blobsDir, deps.repositories(), file, path => deps.files().readBytes(path));
}

function fitPage(pageWidth: number, pageHeight: number): { width: number; height: number } {
  if (pageWidth <= 0 || pageHeight <= 0) {
    return { width: PREVIEW_TARGET_WIDTH, height: PREVIEW_MAX_HEIGHT };
  }
  let width = PREVIEW_TARGET_WIDTH;
  let height = Math.round((pageHeight / pageWidth) * width);
  if (height > PREVIEW_MAX_HEIGHT) {
    height = PREVIEW_MAX_HEIGHT;
    width = Math.round((pageWidth / pageHeight) * height);
  }
  return { width, height };
}

function isRateLimitError(error: unknown): boolean {
  const message = messageOf(error).toLowerCase();
  return message.includes('429')
    || message.includes('rate limit')
    || message.includes('too many requests');
}

function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error('Cancelled')); return; }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Cancelled'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
