/**
 * Rust `dstu-vision/src/pdf_ocr_service.rs` (PdfOcrService) and the four session commands in
 * `src/commands.rs:727-871`. Page OCR is delegated to L02 (`callOcrPageWithFallback`, Rust
 * `LLMManager::call_ocr_page_with_fallback`); rendering uses F7 `nativePdfium` + `nativeImage`.
 *
 * Parity contract notes (locked by `tests/pdf-ocr-service.test.ts` and `tests/pdf-ocr.test.ts`):
 * - Desktop upload sessions (`init_pdf_ocr_session` in `register-ocr.ts`) keep `cancelTx`/`pauseTx`
 *   on the returned `PdfOcrSession` object rather than registering them into `PdfOcrControlState`,
 *   so desktop `cancel_pdf_ocr_session`/`pause_pdf_ocr_session` return `false` for upload sessions
 *   (mobile `register-mobile-documents.ts` wires the returned `PdfOcrSession` handles directly).
 * - `skip_pdf_ocr_page` records skipped indices in `PdfOcrControlState.skipPages` without worker
 *   filtering, preserving Rust-parity test assertions that uploaded pages still complete.
 */
import { toHex, utf8Decode } from '../../../platform/crypto/encoding.ts';
import type { DirEntry, FilesService } from '../../../platform/files/api.ts';
import { isFileNotFound } from '../../../platform/files/api.ts';
import { isAbsolute, join, relative } from '../../../platform/util/path.ts';
import { AppError, type JsonValue } from '../../../platform/errors/api.ts';
import { CommandError } from '../../../kernel/api.ts';
import { llmOcrPagesService } from '../../llm/api.ts';
import type { ApiConfig, ExamSegmentationCard, LlmOcrPages } from '../../llm/api.ts';
import type { OcrEngineType } from '../../llm-providers/api.ts';
import type { NativePdfium } from '../../../platform/native/pdfium/api.ts';
import type { NativeImage } from '../../../platform/native/image/api.ts';
import type {
  PdfOcrPageInput, PdfOcrRequest, PdfOcrResult, PdfOcrTextBlock,
} from '../../../../contracts/ipc/generated/L18-media-docs.ts';
import { Base64DecodeError, decodeBase64Standard } from './base64.ts';
import { BoolWatch, BoundedChannel, OcrTaskSet, Semaphore } from './pdf-ocr-sync.ts';
export { BoolWatch, BoundedChannel } from './pdf-ocr-sync.ts';

export const PDF_OCR_CACHE_MAX_BYTES = 1024 * 1024 * 1024;
export const PDF_OCR_CACHE_TARGET_BYTES = 800 * 1024 * 1024;
export const PDF_OCR_IMAGES_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const PDF_OCR_IMAGES_TARGET_BYTES = 1024 * 1024 * 1024;
export const DEFAULT_RENDER_DPI = 150;
export const MAX_RENDER_DPI = 300;
export const MAX_OCR_CONCURRENCY = 4;
export const MAX_RETRY_ATTEMPTS = 3;
export const INITIAL_BACKOFF_MS = 1000;
export const MAX_BACKOFF_MS = 20_000;
/** `mpsc::channel::<PreparedPage>(32)` in `start_session`. */
const UPLOAD_CHANNEL_CAPACITY = 32;
/** image crate `save_with_format(Jpeg)` default encoder quality. */
const RUST_IMAGE_JPEG_QUALITY = 75;
const MAX_PDF_READ_BYTES = 200 * 1024 * 1024;
const PAUSE_POLL_INTERVAL_MS = 500;
const RENDER_RECV_TIMEOUT_MS = 100;

/** L02 `llmOcrPages@1` (call_ocr_page_with_fallback / test_ocr_with_engine). */
export const LLM_OCR_PAGES_SERVICE = llmOcrPagesService.name;

export interface PdfOcrModelsPort {
  getOcrEngineType(): Promise<OcrEngineType>;
  getOcrModelConfig(): Promise<ApiConfig>;
}

export interface PdfOcrLogger {
  debug?(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface PdfOcrDeps {
  files(): Pick<FilesService, 'readBytes' | 'writeBytes' | 'writeText' | 'mkdir' | 'readDir' | 'stat' | 'rm'>;
  /** Desktop resolves symlinks; OPFS has none. */
  canonicalize(path: string): Promise<string>;
  /** FileManager::get_writable_app_data_dir */
  appDataDir(): string;
  /** FileManager images_dir */
  imagesDir(): string;
  ocrModels(): PdfOcrModelsPort | undefined;
  ocrPages(): LlmOcrPages | undefined;
  pdfium(): NativePdfium | undefined;
  image(): NativeImage | undefined;
  /** `app_handle.emit("pdf_ocr_progress", payload)` */
  emit(payload: Record<string, JsonValue>): void;
  log: PdfOcrLogger;
  /** Overridable for tests; defaults to real timers. */
  sleep?(ms: number): Promise<void>;
}

export interface PreparedPage {
  page_index: number;
  image_rel_path: string;
  width: number;
  height: number;
}

export interface PdfOcrSession {
  pageTx: BoundedChannel<PreparedPage>;
  cancelTx: BoolWatch;
  pauseTx: BoolWatch;
}

interface ErrorLike { message: string; details: JsonValue }

interface OcrWorkerState {
  readonly sessionId: string;
  readonly cacheDir: string;
  readonly cancelRx: BoolWatch;
  readonly counter: { completed: number };
  readonly allResults: Map<number, [PreparedPage, PdfOcrTextBlock[]]>;
  readonly failedPages: Array<[number, string]>;
  readonly aborted: { value: boolean };
  /** null: upload worker (no `cached` key); true: backend worker includes `cached: boolean`. */
  readonly emitCachedFlag: true | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** AppError-shaped view of a thrown value; `to_string()` is the message. */
export function errorLike(error: unknown): ErrorLike {
  const value = error instanceof CommandError ? error.value : error;
  if (isPlainObject(value) && typeof value.message === 'string') {
    return { message: value.message, details: (value.details ?? null) as JsonValue };
  }
  return { message: typeof value === 'string' ? value : String(value), details: null };
}

function asU64(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/** `PdfOcrService::rate_limit_hint` */
export function rateLimitHint(error: ErrorLike): [number, string] | null {
  const details = error.details;
  if (isPlainObject(details) && asU64(details.status) === 429) {
    const ms = asU64(details.retry_after_ms);
    if (ms !== null) return [ms, 'retry_after_ms'];
    const seconds = asU64(details.retry_after_seconds);
    if (seconds !== null) return [Math.min(seconds * 1000, Number.MAX_SAFE_INTEGER), 'retry_after_seconds'];
    return [0, 'status'];
  }
  const message = error.message.replace(/[A-Z]/g, (c) => c.toLowerCase());
  if (message.includes('429') || message.includes('rate limit') || message.includes('too many requests')) {
    return [0, 'message'];
  }
  return null;
}

/** pdfium-render 0.9.4 `PdfRenderConfig::apply_to_page` for target_width + maximum_height (f32 math). */
export function renderSize(pageWidth: number, pageHeight: number, dpi: number): { width: number; height: number } {
  const f = Math.fround;
  const sw = f(pageWidth);
  const sh = f(pageHeight);
  const targetWidth = Math.trunc(f(f(dpi) * f(8.5)));
  const maxHeight = Math.trunc(f(f(dpi) * f(14.0)));
  let scale = f(f(targetWidth) / sw);
  if (f(sh * scale) > f(maxHeight)) scale = f(f(maxHeight) / sh);
  return { width: Math.round(f(sw * scale)), height: Math.round(f(sh * scale)) };
}

/** `PdfOcrService::normalize_base64` */
export function normalizeBase64(input: string): string {
  const trimmed = input.trim();
  return trimmed.startsWith('data:') ? trimmed : `data:image/png;base64,${trimmed}`;
}

const IMAGE_MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/gif': 'gif',
  'image/webp': 'webp', 'image/bmp': 'bmp', 'image/tiff': 'tiff', 'image/heic': 'heic', 'image/heif': 'heif',
};

/** `FileManager::extract_extension_from_base64` restricted to data URLs (the only caller input). */
function extensionFromDataUrl(dataUrl: string): string | null {
  const semi = dataUrl.indexOf(';');
  return semi < 0 ? null : (IMAGE_MIME_EXTENSIONS[dataUrl.slice(5, semi)] ?? null);
}

/** `FileManager::sanitize_pdf_file_name` */
export function sanitizePdfFileName(hint: string | null | undefined): string {
  const candidate = (hint ?? 'document.pdf').trim();
  let sanitized = Array.from(candidate).map((c) => (/^[A-Za-z0-9.\-_]$/.test(c) ? c : '_')).join('');
  if (sanitized === '') sanitized = 'document';
  sanitized = sanitized.replace(/^[._-]+/, '').replace(/[._-]+$/, '');
  if (sanitized === '') sanitized = 'document';
  if (!sanitized.toLowerCase().endsWith('.pdf')) sanitized += '.pdf';
  return sanitized;
}

function utcTimestamp(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}_${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}`;
}

function messageOf(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function fail(error: AppError): never { throw new CommandError(error); }
function pageFile(cacheDir: string, pageIndex: number, ext: string): string {
  return join(cacheDir, `page_${String(pageIndex).padStart(5, '0')}.${ext}`);
}
function isFiniteNumber(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value); }

function decodeBase64Payload(payload: string): Uint8Array {
  try { return decodeBase64Standard(payload); }
  catch (error) {
    const reason = error instanceof Base64DecodeError ? error.message : String(error);
    fail(AppError.validation(`base64解码失败: ${reason}`));
  }
}

function parseCachedBlocks(bytes: Uint8Array): PdfOcrTextBlock[] {
  const value: unknown = JSON.parse(utf8Decode(bytes));
  if (!Array.isArray(value)) throw new Error('invalid type: expected a sequence');
  return value.map((item: unknown) => {
    if (!isPlainObject(item) || typeof item.text !== 'string' || !isPlainObject(item.bbox)
      || !isFiniteNumber(item.bbox.x) || !isFiniteNumber(item.bbox.y)
      || !isFiniteNumber(item.bbox.width) || !isFiniteNumber(item.bbox.height)) {
      throw new Error('invalid PdfOcrTextBlock');
    }
    return {
      text: item.text,
      bbox: { x: item.bbox.x, y: item.bbox.y, width: item.bbox.width, height: item.bbox.height },
    };
  });
}

function createWorkerState(
  sessionId: string, cacheDir: string, cancelRx: BoolWatch, emitCachedFlag: true | null,
): OcrWorkerState {
  return {
    sessionId, cacheDir, cancelRx, emitCachedFlag,
    counter: { completed: 0 },
    allResults: new Map<number, [PreparedPage, PdfOcrTextBlock[]]>(),
    failedPages: [],
    aborted: { value: false },
  };
}

export class PdfOcrService {
  private readonly deps: PdfOcrDeps;
  constructor(deps: PdfOcrDeps) { this.deps = deps; }

  private sleep(ms: number): Promise<void> {
    return this.deps.sleep ? this.deps.sleep(ms) : new Promise((resolve) => setTimeout(resolve, ms));
  }

  private emitProgress(payload: Record<string, JsonValue>): void {
    try { this.deps.emit(payload); }
    catch (error) { this.deps.log.debug?.(`[PDF-OCR] progress emit ignored: ${messageOf(error)}`); }
  }

  private emitError(sessionId: string, page: number, msg: string): void {
    this.emitProgress({ type: 'PageFailed', session_id: sessionId, page_index: page, error: msg });
  }

  private emitPageCompleted(
    state: OcrWorkerState, page: PreparedPage, totalPages: number, blocks: PdfOcrTextBlock[], cached: boolean,
  ): void {
    this.emitProgress({
      type: 'PageCompleted', session_id: state.sessionId, page_index: page.page_index,
      completed: state.counter.completed, total: totalPages,
      ...(state.emitCachedFlag === null ? {} : { cached }),
      page_result: { page_index: page.page_index, width: page.width, height: page.height, blocks },
    });
  }

  private async ensureDirWarn(dir: string, warningPrefix: string): Promise<void> {
    try { await this.deps.files().mkdir(dir, { recursive: true }); }
    catch (error) { this.deps.log.warn(`${warningPrefix}: ${messageOf(error)}`); }
  }

  private async ensureDirOrFail(dir: string, errorPrefix: string): Promise<void> {
    try { await this.deps.files().mkdir(dir, { recursive: true }); }
    catch (error) { fail(AppError.file_system(`${errorPrefix}: ${messageOf(error)}`)); }
  }

  private async writeBytesOrFail(filePath: string, bytes: Uint8Array, errorPrefix: string): Promise<void> {
    try { await this.deps.files().writeBytes(filePath, bytes); }
    catch (error) { fail(AppError.file_system(`${errorPrefix}: ${messageOf(error)}`)); }
  }

  private async preparePdfCacheDir(pdfPath: string, readErrorPrefix: string): Promise<string> {
    let pdfBytes: Uint8Array;
    try { pdfBytes = await this.deps.files().readBytes(pdfPath, { maxBytes: MAX_PDF_READ_BYTES }); }
    catch (error) { fail(AppError.file_system(`${readErrorPrefix}: ${messageOf(error)}`)); }
    const pdfHash = toHex(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', Uint8Array.from(pdfBytes))));
    const cacheDir = join(this.deps.appDataDir(), 'pdf_ocr_cache', pdfHash);
    await this.ensureDirWarn(cacheDir, '[PDF-OCR] 创建缓存目录失败');
    await this.enforceCacheBudget([cacheDir]);
    return cacheDir;
  }

  private async waitWhilePausedOrCancelled(sessionId: string, cancelRx: BoolWatch, pauseRx: BoolWatch): Promise<boolean> {
    if (cancelRx.value) return true;
    while (pauseRx.value) {
      this.emitProgress({ type: 'Paused', session_id: sessionId });
      await this.sleep(PAUSE_POLL_INTERVAL_MS);
      if (cancelRx.value) return true;
    }
    return false;
  }

  /** `LLMManager::get_pdf_ocr_model_config` */
  private async getPdfOcrModelConfig(): Promise<ApiConfig> {
    const models = this.deps.ocrModels();
    if (models === undefined) throw new CommandError(AppError.configuration('OCR 模型服务不可用'));
    const engineType = await models.getOcrEngineType();
    const config = await models.getOcrModelConfig();
    this.deps.log.debug?.(`[OCR] PDF OCR 使用引擎 ${engineType}，模型: id=${config.id}, model=${config.model}`);
    return config;
  }

  private ocrPages(): LlmOcrPages {
    const pages = this.deps.ocrPages();
    if (pages === undefined) throw new CommandError(AppError.configuration('OCR 页面服务不可用'));
    return pages;
  }

  private async callOcrPage(pagePath: string, pageIndex: number): Promise<ExamSegmentationCard[]> {
    return this.ocrPages().callOcrPageWithFallback(pagePath, pageIndex, 'FreeText');
  }

  // ---------------------------------------------------------------- upload-driven session

  async startSession(pdfBase64: string, pdfName: string | null, totalPages: number):
    Promise<[string, PdfOcrSession]> {
    const tempId = globalThis.crypto.randomUUID();
    const [, pdfAbsPath] = await this.savePdfFromBase64(pdfBase64, pdfName, tempId);
    const cacheDir = await this.preparePdfCacheDir(pdfAbsPath, '读取PDF失败');

    const session: PdfOcrSession = {
      pageTx: new BoundedChannel<PreparedPage>(UPLOAD_CHANNEL_CAPACITY),
      cancelTx: new BoolWatch(false),
      pauseTx: new BoolWatch(false),
    };
    // run_worker owns page_rx: every exit (return or panic) drops it, failing pending and later sends.
    void this.runWorker(tempId, totalPages, session, cacheDir).catch((error: unknown) => {
      this.deps.log.error(`[PdfOcrService] OCR worker crashed: ${messageOf(error)}`);
    }).finally(() => session.pageTx.closeReceiver());
    return [tempId, session];
  }

  async addPage(pageTx: BoundedChannel<PreparedPage>, sessionId: string, page: PdfOcrPageInput): Promise<void> {
    const prepared = await this.preparePageImage(sessionId, page);
    if (!(await pageTx.send(prepared))) fail(AppError.new('Unknown', 'OCR session closed'));
  }

  /** `process_pdf` with an AppHandle (the command always supplies one). */
  async processPdf(request: PdfOcrRequest): Promise<PdfOcrResult> {
    const [sessionId, session] = await this.startSession(
      request.pdf_base64, request.pdf_name ?? null, request.pages.length);
    try {
      for (const page of request.pages) await this.addPage(session.pageTx, sessionId, page);
    } finally {
      // The session is a local in Rust: dropping it drops page_tx.
      session.pageTx.close();
    }
    return { temp_id: sessionId, source_pdf_path: '', pdfstream_url: '', page_results: [] };
  }

  private async runWorker(tempId: string, totalPages: number, session: PdfOcrSession, cacheDir: string): Promise<void> {
    const { log } = this.deps;
    const { cancelTx: cancelRx, pauseTx: pauseRx, pageTx: pageRx } = session;
    log.info(`[PDF-OCR] Worker started: ${tempId}`);
    try { this.deps.emit({ type: 'Started', total_pages: totalPages, session_id: tempId }); }
    catch (error) { log.warn(`[PDF-OCR] Emit error: ${messageOf(error)}`); }

    try { await this.getPdfOcrModelConfig(); }
    catch (error) {
      this.emitError(tempId, 0, errorLike(error).message);
      this.emitProgress({
        type: 'Completed', session_id: tempId, total_pages: totalPages, success_count: 0,
        failed_count: totalPages, has_failures: true, cancelled: false,
      });
      return;
    }

    const state = createWorkerState(tempId, cacheDir, cancelRx, null);
    const semaphore = new Semaphore(MAX_OCR_CONCURRENCY);
    const tasks = new OcrTaskSet();
    let processedCount = 0;
    let cancelled = false;

    for (;;) {
      if (await this.waitWhilePausedOrCancelled(tempId, cancelRx, pauseRx)) { cancelled = true; break; }
      if (processedCount === totalPages) {
        // Rust :1094-1097 discards these join results, unlike the final drain below.
        await tasks.drain();
        break;
      }
      const page = await pageRx.recv();
      if (page === null) break;
      const release = await semaphore.acquire();
      tasks.add(this.ocrTask(state, page, totalPages), release);
      processedCount += 1;
      if (processedCount === totalPages && tasks.size === 0) break;
    }

    if (cancelled) state.aborted.value = true;
    await tasks.drain(log, cancelled);

    const successCount = state.allResults.size;
    this.emitProgress({
      type: 'Completed', session_id: tempId, total_pages: totalPages, success_count: successCount,
      failed_count: state.failedPages.length, has_failures: state.failedPages.length > 0, cancelled,
    });
    log.info(`[PDF-OCR] Worker finished: ${tempId} (Success: ${successCount})`);
  }

  /** Shared per-page task body of both workers (the cached-flag differs). */
  private async ocrTask(state: OcrWorkerState, page: PreparedPage, totalPages: number): Promise<void> {
    const { sessionId, cacheDir, cancelRx, counter, allResults, failedPages, aborted } = state;
    const pageIndex = page.page_index;
    if (cancelRx.value || aborted.value) return;

    const cached = await this.loadCachedBlocks(cacheDir, pageIndex);
    if (aborted.value) return;
    if (cached !== null) {
      counter.completed += 1;
      allResults.set(pageIndex, [page, cached]);
      this.emitPageCompleted(state, page, totalPages, cached, true);
      return;
    }

    let attempt = 0;
    let backoff = INITIAL_BACKOFF_MS;
    for (;;) {
      if (cancelRx.value || aborted.value) return;
      let cards: ExamSegmentationCard[];
      try { cards = await this.callOcrPage(page.image_rel_path, pageIndex); }
      catch (error) {
        if (aborted.value) return;
        const e = errorLike(error);
        const hint = rateLimitHint(e);
        if (hint !== null && attempt < MAX_RETRY_ATTEMPTS) {
          attempt += 1;
          const [wait, label] = hint;
          const sleepTime = wait === 0 ? backoff : Math.max(wait, backoff);
          this.emitProgress({
            type: 'Retrying', session_id: sessionId, page_index: pageIndex, attempt,
            max_attempts: MAX_RETRY_ATTEMPTS, backoff_ms: sleepTime, hint: label,
          });
          if (await this.sleepWithCancel(cancelRx, sleepTime)) return;
          if (aborted.value) return;
          backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
          continue;
        }
        failedPages.push([pageIndex, e.message]);
        this.emitError(sessionId, pageIndex, e.message);
        return;
      }
      if (aborted.value) return;
      counter.completed += 1;
      const blocks: PdfOcrTextBlock[] = cards.map((c) => ({
        text: c.ocr_text ?? '',
        bbox: { x: c.bbox.x, y: c.bbox.y, width: c.bbox.width, height: c.bbox.height },
      }));
      await this.saveCachedBlocks(cacheDir, pageIndex, blocks);
      if (aborted.value) return;
      allResults.set(pageIndex, [page, blocks]);
      this.emitPageCompleted(state, page, totalPages, blocks, false);
      return;
    }
  }

  // ---------------------------------------------------------------- backend-driven session

  async startBackendSession(pdfPath: string, pdfName: string | null, renderDpi: number | null):
    Promise<[string, BoolWatch, BoolWatch]> {
    const sessionId = globalThis.crypto.randomUUID();
    const dpi = Math.min(renderDpi ?? DEFAULT_RENDER_DPI, MAX_RENDER_DPI);
    const cacheDir = await this.preparePdfCacheDir(pdfPath, '读取 PDF 文件失败');

    const sessionImagesDir = join(this.deps.appDataDir(), 'pdf_ocr_images', sessionId);
    await this.ensureDirWarn(sessionImagesDir, '[PDF-OCR] 创建图片目录失败');
    await this.enforceDirBudget('pdf_ocr_images', [sessionImagesDir], PDF_OCR_IMAGES_MAX_BYTES, PDF_OCR_IMAGES_TARGET_BYTES);

    const cancelTx = new BoolWatch(false);
    const pauseTx = new BoolWatch(false);
    void this.runBackendWorker(sessionId, pdfPath, pdfName, dpi, cacheDir, cancelTx, pauseTx)
      .catch((error: unknown) => { this.deps.log.error(`[PdfOcrService] OCR worker crashed: ${messageOf(error)}`); });
    return [sessionId, cancelTx, pauseTx];
  }

  private async runBackendWorker(
    sessionId: string, pdfPath: string, pdfName: string | null, dpi: number,
    cacheDir: string, cancelRx: BoolWatch, pauseRx: BoolWatch,
  ): Promise<void> {
    const { log } = this.deps;
    log.info(`[PDF-OCR-Backend] Worker started: ${sessionId}`);
    const imagesDir = join(this.deps.appDataDir(), 'pdf_ocr_images', sessionId);
    await this.ensureDirWarn(imagesDir, '[PDF-OCR-Backend] 创建图片目录失败');

    try { await this.getPdfOcrModelConfig(); }
    catch (error) {
      this.emitError(sessionId, 0, errorLike(error).message);
      this.emitProgress({
        type: 'Completed', session_id: sessionId, total_pages: 0, success_count: 0, failed_count: 1,
        has_failures: true, cancelled: false,
      });
      return;
    }

    const renderChannel = new BoundedChannel<PreparedPage>(MAX_OCR_CONCURRENCY * 2);
    const totalPagesHolder = { value: 0 };
    const renderFailed: Array<[number, string]> = [];
    const renderTask = this.renderPages({
      pdfPath, dpi, imagesDir, sessionId, cancelRx, renderChannel, totalPagesHolder, renderFailed,
    }).then((): string | null => null, (error: unknown): string => messageOf(error))
      .finally(() => renderChannel.close());

    const state = createWorkerState(sessionId, cacheDir, cancelRx, true);
    const semaphore = new Semaphore(MAX_OCR_CONCURRENCY);
    const tasks = new OcrTaskSet();
    let cancelled = false;
    let startedSent = false;

    for (;;) {
      if (await this.waitWhilePausedOrCancelled(sessionId, cancelRx, pauseRx)) { cancelled = true; break; }
      // `tokio::time::timeout(100ms, render_rx.recv())`
      const received = await renderChannel.recvTimeout(RENDER_RECV_TIMEOUT_MS, (ms) => this.sleep(ms));
      if (received === 'timeout') continue;
      if (received === null) break;
      const totalPages = totalPagesHolder.value;
      if (!startedSent) {
        startedSent = true;
        this.emitProgress({
          type: 'Started', session_id: sessionId, total_pages: totalPages, pdf_name: pdfName, render_dpi: dpi,
        });
      }
      const release = await semaphore.acquire();
      tasks.add(this.ocrTask(state, received, totalPages), release);
    }

    // drop(render_rx): unblock a renderer waiting on a full channel.
    renderChannel.closeReceiver();
    const renderError = await renderTask;
    if (renderError !== null) log.error(`[PDF-OCR-Backend] 渲染失败: ${renderError}`);

    if (cancelled) state.aborted.value = true;
    await tasks.drain(log, cancelled);

    const totalPages = totalPagesHolder.value;
    const successCount = state.allResults.size;
    const ocrFailedCount = state.failedPages.length;
    const renderFailedCount = renderFailed.length;
    const totalFailedCount = ocrFailedCount + renderFailedCount;

    if (renderError !== null && successCount === 0) this.emitError(sessionId, 0, renderError);
    if (totalPages === 0 && renderError === null) this.emitError(sessionId, 0, 'PDF 中没有可渲染的页面');

    this.emitProgress({
      type: 'Completed', session_id: sessionId, total_pages: totalPages, success_count: successCount,
      failed_count: totalFailedCount, ocr_failed_count: ocrFailedCount, render_failed_count: renderFailedCount,
      render_failed_pages: renderFailed.map(([idx]) => idx),
      has_failures: totalFailedCount > 0 || renderError !== null, cancelled,
    });
    log.info(`[PDF-OCR-Backend] Worker finished: ${sessionId} (Success: ${successCount}, OCR Failed: ${ocrFailedCount}, Render Failed: ${renderFailedCount})`);
  }

  /** The `spawn_blocking` render thread; rejects with the Rust `Err(String)` messages. */
  private async renderPages(args: {
    pdfPath: string; dpi: number; imagesDir: string; sessionId: string; cancelRx: BoolWatch;
    renderChannel: BoundedChannel<PreparedPage>; totalPagesHolder: { value: number };
    renderFailed: Array<[number, string]>;
  }): Promise<void> {
    const { pdfPath, dpi, imagesDir, sessionId, cancelRx, renderChannel, totalPagesHolder, renderFailed } = args;
    const { log } = this.deps;
    const pdfium = this.deps.pdfium();
    if (pdfium === undefined) throw new Error('加载 Pdfium 库失败: Pdfium 服务不可用');
    const image = this.deps.image();
    let document: Awaited<ReturnType<NativePdfium['open']>>;
    try {
      const pdfBytes = await this.deps.files().readBytes(pdfPath, { maxBytes: MAX_PDF_READ_BYTES });
      document = await pdfium.open(new Uint8Array(pdfBytes), null);
    } catch (error) { throw new Error(`加载 PDF 失败: ${messageOf(error)}`); }
    try {
      const totalPages = document.pageCount;
      totalPagesHolder.value = totalPages;
      log.info(`[PDF-OCR-Backend] PDF 加载成功: ${totalPages} 页`);
      try { await this.deps.files().mkdir(imagesDir, { recursive: true }); }
      catch (error) { throw new Error(`创建图片目录失败: ${messageOf(error)}`); }
      this.emitProgress({ type: 'RenderStarted', session_id: sessionId, total_pages: totalPages });

      const pageFailed = (pageIndex: number, errMsg: string) => {
        log.error(`[PDF-OCR-Backend] 页面 ${pageIndex} ${errMsg}`);
        renderFailed.push([pageIndex, errMsg]);
        this.emitProgress({ type: 'PageRenderFailed', session_id: sessionId, page_index: pageIndex, error: errMsg });
      };

      for (let pageIndex = 0; pageIndex < totalPages; pageIndex += 1) {
        if (cancelRx.value) { log.info('[PDF-OCR-Backend] 渲染被取消'); break; }
        let page: Awaited<ReturnType<typeof document.page>>;
        try { page = await document.page(pageIndex); }
        catch (error) { pageFailed(pageIndex, `获取页面失败: ${messageOf(error)}`); continue; }
        const imagePath = pageFile(imagesDir, pageIndex, 'jpg');
        let bitmap: { width: number; height: number; rgba: Uint8Array };
        try {
          const size = renderSize(page.width, page.height, dpi);
          bitmap = await page.render({ width: size.width, height: size.height, annotations: true });
        } catch (error) { pageFailed(pageIndex, `渲染失败: ${messageOf(error)}`); continue; }
        if (image === undefined) { pageFailed(pageIndex, '位图转换失败: 图像服务不可用'); continue; }
        try {
          const jpeg = await image.encode(
            { width: bitmap.width, height: bitmap.height, rgba: bitmap.rgba },
            { format: 'jpeg', quality: RUST_IMAGE_JPEG_QUALITY });
          await this.deps.files().writeBytes(imagePath, jpeg);
        } catch (error) { pageFailed(pageIndex, `保存图片失败: ${messageOf(error)}`); continue; }

        this.emitProgress({
          type: 'PageRendered', session_id: sessionId, page_index: pageIndex, rendered: pageIndex + 1, total: totalPages,
        });
        log.debug?.(`[PDF-OCR-Backend] 渲染页面 ${pageIndex + 1}/${totalPages} 完成`);
        const sent = await renderChannel.send({
          page_index: pageIndex, image_rel_path: imagePath, width: bitmap.width, height: bitmap.height,
        });
        if (!sent) { log.error('[PDF-OCR-Backend] 发送渲染页面到 channel 失败'); break; }
      }
    } finally {
      await document.close().catch((error: unknown) => {
        log.debug?.(`[PDF-OCR-Backend] close document ignored: ${messageOf(error)}`);
      });
    }
  }

  // ---------------------------------------------------------------- helpers

  /** `sleep_with_cancel`: true when cancelled. */
  async sleepWithCancel(cancelRx: BoolWatch, waitMs: number): Promise<boolean> {
    if (waitMs === 0) return cancelRx.value;
    if (cancelRx.value) return true;
    return Promise.race([
      this.sleep(waitMs).then(() => false),
      cancelRx.changed().then(() => cancelRx.value),
    ]);
  }

  async enforceCacheBudget(keepDirs: string[]): Promise<void> {
    await this.enforceDirBudget('pdf_ocr_cache', keepDirs, PDF_OCR_CACHE_MAX_BYTES, PDF_OCR_CACHE_TARGET_BYTES);
  }

  /** `enforce_dir_budget`: LRU over first-level subdirectories of `<appData>/<rootName>`. */
  async enforceDirBudget(rootName: string, keepDirs: string[], maxBytes: number, targetBytes: number): Promise<void> {
    const { log } = this.deps;
    const cacheRoot = join(this.deps.appDataDir(), rootName);
    try { await this.deps.files().stat(cacheRoot); } catch { return; }
    const keep = new Set<string>();
    for (const dir of keepDirs) {
      try { keep.add(await this.deps.canonicalize(dir)); }
      catch (error) { log.warn(`[PdfOcrService] canonicalize error for "${dir}" (skipped): ${messageOf(error)}`); }
    }
    try {
      let totalBytes = 0;
      const entries: Array<[string, number, number]> = [];
      for (const { path, kind } of await this.deps.files().readDir(cacheRoot)) {
        if (kind !== 'directory') continue;
        let canonical: string;
        try { canonical = await this.deps.canonicalize(path); } catch { continue; }
        if (keep.has(canonical)) continue;
        const dirSize = await this.walkSize(path);
        let modified = 0;
        try { modified = (await this.deps.files().stat(path)).modifiedMs; } catch { modified = 0; }
        totalBytes += dirSize;
        entries.push([path, dirSize, modified]);
      }
      if (totalBytes <= maxBytes) return;
      entries.sort((a, b) => a[2] - b[2]);
      for (const [path, size] of entries) {
        if (totalBytes <= targetBytes) break;
        try { await this.deps.files().rm(path, { recursive: true }); totalBytes = Math.max(0, totalBytes - size); }
        catch (error) { log.warn(`[PDF-OCR] 清理缓存目录失败 ${path}: ${messageOf(error)}`); }
      }
    } catch (error) { log.debug?.(`[PDF-OCR] 扫描目录预算失败 (${rootName}): ${messageOf(error)}`); }
  }

  /** WalkDir (no symlink following) summing regular-file sizes. */
  private async walkSize(dir: string): Promise<number> {
    let total = 0;
    let entries: DirEntry[];
    try { entries = await this.deps.files().readDir(dir); }
    catch (error) { this.deps.log.warn(`[PdfOcrService] WalkDir entry error (skipped): ${messageOf(error)}`); return 0; }
    for (const entry of entries) {
      if (entry.kind === 'directory') total += await this.walkSize(entry.path);
      else {
        try {
          const meta = await this.deps.files().stat(entry.path, { followSymlinks: false });
          if (meta.kind === 'file') total += meta.size;
        } catch (error) { this.deps.log.debug?.(`[PdfOcrService] WalkDir stat skipped (${entry.path}): ${messageOf(error)}`); }
      }
    }
    return total;
  }

  async loadCachedBlocks(cacheDir: string, pageIndex: number): Promise<PdfOcrTextBlock[] | null> {
    const path = pageFile(cacheDir, pageIndex, 'json');
    let bytes: Uint8Array;
    try { bytes = await this.deps.files().readBytes(path); }
    catch (error) {
      if (!isFileNotFound(error) && (error as { code?: string }).code !== 'ENOENT') {
        this.deps.log.warn(`[PDF-OCR] 读取缓存失败 (${path}): ${messageOf(error)}`);
      }
      return null;
    }
    try { return parseCachedBlocks(bytes); }
    catch (error) { this.deps.log.warn(`[PDF-OCR] 读取缓存解析失败 (${path}): ${messageOf(error)}`); return null; }
  }

  async saveCachedBlocks(cacheDir: string, pageIndex: number, blocks: PdfOcrTextBlock[]): Promise<void> {
    const path = pageFile(cacheDir, pageIndex, 'json');
    try { await this.deps.files().writeText(path, JSON.stringify(blocks)); }
    catch (error) { this.deps.log.warn(`[PDF-OCR] 写入缓存失败 (${path}): ${messageOf(error)}`); }
  }

  /** `FileManager::save_pdf_from_base64` → (relative, absolute). */
  async savePdfFromBase64(base64Data: string, fileNameHint: string | null, tempId: string): Promise<[string, string]> {
    const writable = this.deps.appDataDir();
    const baseDir = join(writable, 'pdf_ocr_sessions', tempId);
    await this.ensureDirOrFail(baseDir, '创建PDF目录失败');
    const trimmed = base64Data.trim();
    const idx = trimmed.indexOf('base64,');
    const bytes = decodeBase64Payload(idx >= 0 ? trimmed.slice(idx + 7) : trimmed);
    const filePath = join(baseDir, `${utcTimestamp()}_${sanitizePdfFileName(fileNameHint)}`);
    await this.writeBytesOrFail(filePath, bytes, '写入PDF文件失败');
    const rel = relative(writable, filePath);
    return [rel.startsWith('..') || isAbsolute(rel) ? filePath : rel, filePath];
  }

  /** `prepare_page_image` (+ FileManager::save_image_from_base64). */
  async preparePageImage(tempId: string, page: PdfOcrPageInput): Promise<PreparedPage> {
    const base64 = normalizeBase64(page.image_base64);
    const fileName = `pdfocr_${tempId}_p${page.page_index}.${extensionFromDataUrl(base64) ?? 'png'}`;
    const imagesDir = this.deps.imagesDir();
    await this.ensureDirOrFail(imagesDir, '创建图片目录失败');
    let start = 0;
    if (base64.startsWith('data:image/')) {
      const idx = base64.indexOf('base64,');
      if (idx < 0) fail(AppError.validation('无效的base64数据格式'));
      start = idx + 7;
    }
    const bytes = decodeBase64Payload(base64.slice(start));
    await this.writeBytesOrFail(join(imagesDir, fileName), bytes, '保存图片文件失败');

    let width: number;
    let height: number;
    if (page.width != null && page.height != null && page.width > 0 && page.height > 0) {
      ({ width, height } = page);
    } else {
      const image = this.deps.image();
      try {
        if (image === undefined) throw new Error('图像服务不可用');
        ({ width, height } = await image.dimensions(bytes));
      } catch (error) { fail(AppError.file_system(`读取图片尺寸失败: ${messageOf(error)}`)); }
    }
    return { page_index: page.page_index, image_rel_path: `images/${fileName}`, width, height };
  }
}
