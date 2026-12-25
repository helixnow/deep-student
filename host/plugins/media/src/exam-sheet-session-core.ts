/**
 * `dstu-vision/src/exam_sheet_service.rs`: VFS-backed session detail,
 * per-session serialized card updates, archive migration and rename.
 *
 * Rust owns the commands (`src/commands.rs:945/957/980`) in L14-qbank; this
 * service is the provider L14 calls.  Errors carry the exact `AppError` value.
 * The stored-row -> detail projection lives in `exam-sheet-projection.ts`.
 */
import type { FileOperations } from '../../../platform/files/api.ts';
import { hostPath as path } from '../../../platform/util/path.ts';
import { Service, type Context } from '@deepseek-ai/cordis';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { JsonValue } from '../../../platform/errors/api.ts';
import type { NativeImage } from '../../../platform/native/image/api.ts';
import type { ExamRepository, Question, QuestionRepository, VfsExamSheet } from '../../vfs-repos/api.ts';
import type {
  ExamCardPreview, ExamSheetPreviewPage, ExamSheetPreviewResult, ExamSheetSessionDetail,
  ExamSheetSessionMetadata, ExamSheetSessionSummary, RenameExamSheetSessionRequest,
  UpdateExamSheetCardsRequest,
} from '../../../../contracts/ipc/generated/L14-qbank.ts';
import { AppError } from '../../../platform/errors/api.ts';
import { nowEpochNanos, toRfc3339Opts } from '../../../platform/time/index.ts';
import type { ExamSheetSessionService, ExamSheetUpdateOutcome } from '../api.ts';
import { applyExamNameUpdate } from './exam-sheet.ts';
import { ExamSheetSessionError } from './errors.ts';
import {
  approxEqBbox, clampBbox, compareUtf8, decodePreview, encodeMetadata, encodePreview,
  normalizedBboxToPixels, resolvedBboxToPixels, sanitizeLabel, trimOwned, type BBox, type BBoxPixels,
} from './exam-sheet-model.ts';
import { projectExamSheetDetail } from './exam-sheet-projection.ts';

const ARCHIVE_PREFIX = 'images/';
const ZERO_BBOX: BBox = { x: 0, y: 0, width: 0, height: 0 };

/** `std::io::Error` Display for the codes the exam-sheet paths can hit. */
const IO_ERROR_TEXT: Readonly<Record<string, string>> = {
  ENOENT: 'No such file or directory (os error 2)',
  EPERM: 'Operation not permitted (os error 1)',
  EACCES: 'Permission denied (os error 13)',
  EEXIST: 'File exists (os error 17)',
  ENOTDIR: 'Not a directory (os error 20)',
  EISDIR: 'Is a directory (os error 21)',
  ENOSPC: 'No space left on device (os error 28)',
  EROFS: 'Read-only file system (os error 30)',
};

export { ExamSheetSessionError };

/** Raw pixels handed to F7 `nativeImage.encode` (same shape as its `RgbaImage`). */
export interface RgbaImageInput { width: number; height: number; rgba: Uint8Array; }

export interface ExamSheetSessionDeps {
  db(): SqlExecutor;
  exams(): ExamRepository;
  questions(): QuestionRepository;
  nativeImage(): NativeImage;
  /** F7 `nativeImage.encode({ format: 'png' })`; production must not encode PNG itself. */
  encodePng(input: RgbaImageInput): Promise<Uint8Array>;
  files(): Pick<FileOperations, 'readBytes' | 'writeBytes' | 'exists' | 'mkdir' | 'copyFile' | 'rm'>;
  resolveImagePath(relative: string): string;
  log: { warn(message: string): void; info(message: string): void };
}

type CardUpdateInput = NonNullable<UpdateExamSheetCardsRequest['cards']>[number];
type CardCreateInput = NonNullable<UpdateExamSheetCardsRequest['create_cards']>[number];
type PageDims = { width: number; height: number };

interface ArchiveMigrationResult {
  migrated: boolean;
  originalPaths: Map<number, string>;
  cardPaths: Map<string, string>;
}

interface PreparedCardCreation {
  pageIndex: number;
  page: ExamSheetPreviewPage;
  candidate: BBoxPixels;
  normalized: BBox;
  resolved: BBox;
  label: string;
  ocrText: string;
  tags: string[];
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const failure = (appError: AppError): never => { throw new ExamSheetSessionError(appError); };
const databaseFailure = (prefix: string, error: unknown): never => failure(AppError.database(`${prefix}: ${messageOf(error)}`));
const validationFailure = (message: string): never => failure(AppError.validation(message));
const notFoundFailure = (message: string): never => failure(AppError.not_found(message));
const ensureImagesPrefix = (value: string): string => (value.startsWith(ARCHIVE_PREFIX) ? value : `images/${value.replace(/^\/+/, '')}`);
const examArchiveRoot = (sessionId: string): string => `images/exam_sheet_archive/${sessionId}`;
const nowTimestamp = (): string => toRfc3339Opts(nowEpochNanos(), 'AutoSi', true);

function ioText(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && IO_ERROR_TEXT[code] !== undefined) return IO_ERROR_TEXT[code];
  }
  return messageOf(error);
}

function pixelsToBboxPair(pixels: BBoxPixels, imgWidth: number, imgHeight: number): { normalized: BBox; resolved: BBox } {
  const maxWidth = Math.max(1, imgWidth);
  const maxHeight = Math.max(1, imgHeight);
  return {
    normalized: {
      x: Math.min(Math.max(pixels.x / maxWidth, 0), 1),
      y: Math.min(Math.max(pixels.y / maxHeight, 0), 1),
      width: Math.min(Math.max(pixels.width / maxWidth, 0), 1),
      height: Math.min(Math.max(pixels.height / maxHeight, 0), 1),
    },
    resolved: { x: pixels.x, y: pixels.y, width: pixels.width, height: pixels.height },
  };
}

function sanitizeCardTags(tags: readonly string[], dedupeAndSort: boolean): string[] {
  const cleaned = tags.map(tag => trimOwned(tag)).filter((tag): tag is string => tag !== null);
  return dedupeAndSort ? [...new Set(cleaned)].sort(compareUtf8) : cleaned;
}

function utcTimestampPrefix(): string {
  const now = new Date();
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `exam_${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`
    + `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
}

export class ExamSheetSessionCore implements ExamSheetSessionService {
  readonly version = 1 as const;
  private readonly locks = new Map<string, Promise<void>>();
  private readonly deps: ExamSheetSessionDeps;

  constructor(deps: ExamSheetSessionDeps) { this.deps = deps; }

  private resolveImagePath(relativePath: string): string { return this.deps.resolveImagePath(relativePath); }

  private async mkdirBestEffort(dirAbs: string, label: string): Promise<void> {
    try { await this.deps.files().mkdir(dirAbs, { recursive: true }); }
    catch (error) { this.deps.log.info(`⚠️ [exam-sheet] ${label} ${dirAbs}: ${messageOf(error)}`); }
  }

  private async dimensions(absPath: string): Promise<PageDims> {
    let bytes: Uint8Array;
    try { bytes = await this.deps.files().readBytes(absPath); }
    catch (error) { throw new Error(ioText(error)); }
    return this.deps.nativeImage().dimensions(bytes);
  }

  private async getPageDimensions(pageIndex: number, page: ExamSheetPreviewPage, cache: Map<number, PageDims>): Promise<PageDims> {
    const cached = cache.get(pageIndex);
    if (cached !== undefined) return cached;
    try {
      const dims = await this.dimensions(this.resolveImagePath(page.original_image_path ?? ''));
      cache.set(pageIndex, dims);
      return dims;
    } catch (error) {
      return failure(AppError.file_system(`读取试卷图片尺寸失败: ${messageOf(error)}`));
    }
  }

  private saveToVfs(detail: ExamSheetSessionDetail): void {
    try {
      this.deps.exams().upsertExamSheet(this.deps.db(), {
        examName: detail.summary.exam_name ?? null,
        tempId: detail.summary.temp_id,
        status: detail.summary.status,
        metadataJson: encodeMetadata(detail.summary.metadata) as unknown as JsonValue,
        previewJson: encodePreview(detail.preview) as unknown as JsonValue,
        folderId: null,
      }, detail.summary.id);
    } catch (error) { databaseFailure('VFS 保存整卷失败', error); }
  }

  private getFromVfs(sessionId: string): ExamSheetSessionDetail | null {
    let exam: VfsExamSheet | null;
    try { exam = this.deps.exams().getExamSheet(this.deps.db(), sessionId); }
    catch (error) { return databaseFailure('VFS 查询整卷失败', error); }
    if (exam === null) return null;

    const formal: Question[] = [];
    for (let page = 1; ; page += 1) {
      let result;
      try { result = this.deps.questions().listQuestions(this.deps.db(), sessionId, {}, page, 100); }
      catch (error) { return databaseFailure('读取正式题目失败', error); }
      formal.push(...result.questions);
      if (!result.has_more) break;
    }
    return projectExamSheetDetail(exam, formal, this.deps.log);
  }

  private validatePreviewOwnership(detail: ExamSheetSessionDetail): void {
    const sessionId = detail.summary.id;
    // A preview can arrive via sync. Never adopt or edit a different exam's archive.
    if (!sessionId || /[\\/]/.test(sessionId) || sessionId === '.' || sessionId === '..') {
      return validationFailure('整卷会话 ID 无效');
    }
    for (const page of detail.preview.pages) {
      for (const ref of [page.original_image_path, ...page.cards.map(card => card.cropped_image_path)]) {
        if (!ref) continue;
        const parts = ref.trim().split(/[\\/]+/).filter(part => part !== '.');
        const archive = parts.findIndex(part => part.toLowerCase() === 'exam_sheet_archive');
        if (parts.includes('..') || (archive !== -1 && parts[archive + 1] !== sessionId)) {
          return validationFailure('整卷图片不属于当前会话');
        }
      }
    }
  }

  private collectPreviewImageRefs(preview: ExamSheetPreviewResult): Set<string> {
    const refs = new Set<string>();
    for (const page of preview.pages) {
      const original = (page.original_image_path ?? '').trim();
      if (original !== '') refs.add(original);
      for (const card of page.cards) {
        const cropped = (card.cropped_image_path ?? '').trim();
        if (cropped !== '') refs.add(cropped);
      }
    }
    return refs;
  }

  private collectPreviewAbsPaths(preview: ExamSheetPreviewResult): Set<string> {
    const absPaths = new Set<string>();
    for (const ref of this.collectPreviewImageRefs(preview)) {
      try { absPaths.add(this.resolveImagePath(ref)); }
      catch (error) {
        this.deps.log.info(`⚠️ [exam-sheet] 解析存活路径失败 ${ref}: ${messageOf(error)}`);
      }
    }
    return absPaths;
  }

  private collectLiveReferencedAbsPaths(sessionId: string): Set<string> {
    let liveExam: VfsExamSheet | null;
    try { liveExam = this.deps.exams().getExamSheet(this.deps.db(), sessionId); }
    catch (error) {
      this.deps.log.info(`⚠️ [exam-sheet] 清理前查询会话失败 ${sessionId}: ${messageOf(error)}`);
      return new Set<string>();
    }
    if (liveExam === null) return new Set<string>();
    let livePreview: ExamSheetPreviewResult;
    try { livePreview = decodePreview(liveExam.previewJson); }
    catch (error) {
      this.deps.log.info(`⚠️ [exam-sheet] 清理前解析预览失败 ${sessionId}: ${messageOf(error)}`);
      return new Set<string>();
    }
    return this.collectPreviewAbsPaths(livePreview);
  }

  private async cleanupRelativeFilesBestEffort(
    relPaths: readonly string[],
    protectedAbsPaths?: ReadonlySet<string>,
  ): Promise<void> {
    const absPaths: string[] = [];
    for (const rel of new Set(relPaths)) {
      if (rel.trim() === '') continue;
      try { absPaths.push(this.resolveImagePath(rel)); }
      catch (error) {
        this.deps.log.info(`⚠️ [exam-sheet] 解析待清理图片路径失败 ${rel}: ${messageOf(error)}`);
      }
    }
    for (const abs of new Set(absPaths)) {
      if (protectedAbsPaths?.has(abs)) continue;
      let exists = false;
      try { exists = await this.deps.files().exists(abs); }
      catch (error) {
        this.deps.log.info(`⚠️ [exam-sheet] 检查待清理图片失败 ${abs}: ${messageOf(error)}`);
        continue;
      }
      if (!exists) continue;
      try { await this.deps.files().rm(abs); }
      catch (error) { this.deps.log.info(`⚠️ [exam-sheet] 清理图片失败 ${abs}: ${messageOf(error)}`); }
    }
  }

  private async copyAssetToArchive(
    sourceRel: string,
    archiveRootRel: string,
    copiedRelPaths?: string[],
  ): Promise<string | undefined> {
    const normalizedSource = sourceRel.trim().replaceAll('\\', '/');
    if (normalizedSource === '') return undefined;
    if (normalizedSource.startsWith(archiveRootRel)) return ensureImagesPrefix(normalizedSource);

    const sourceAbs = this.resolveImagePath(normalizedSource);
    if (!await this.deps.files().exists(sourceAbs)) {
      this.deps.log.info(`⚠️ [exam-sheet] 原始图片不存在，跳过持久化: ${sourceAbs}`);
      return undefined;
    }

    let fileName = path.basename(normalizedSource);
    if (normalizedSource.endsWith('/') || fileName === '.' || fileName === '..' || fileName === '') {
      fileName = `asset_${globalThis.crypto.randomUUID()}`;
    }

    const normalizedRoot = ensureImagesPrefix(archiveRootRel).replace(/\/+$/, '');
    const destDirAbs = this.resolveImagePath(normalizedRoot);
    try { await this.deps.files().mkdir(destDirAbs, { recursive: true }); }
    catch (error) { return failure(AppError.file_system(`创建整卷归档目录失败: ${ioText(error)}`)); }
    const destRel = ensureImagesPrefix(`${normalizedRoot}/${fileName}`);
    const destAbs = this.resolveImagePath(destRel);
    const existedBefore = await this.deps.files().exists(destAbs);
    try { await this.deps.files().copyFile(sourceAbs, destAbs); }
    catch (error) { return failure(AppError.file_system(`复制整卷图片失败: ${ioText(error)}`)); }
    if (!existedBefore) copiedRelPaths?.push(destRel);
    return destRel;
  }

  private previewNeedsArchive(preview: ExamSheetPreviewResult, sessionId: string): boolean {
    const archivePrefix = examArchiveRoot(sessionId);
    return preview.pages.some(page =>
      (page.blob_hash == null && (page.original_image_path ?? '') !== '' && !(page.original_image_path ?? '').startsWith(archivePrefix))
      || page.cards.some(card => (card.cropped_image_path ?? '') !== '' && !(card.cropped_image_path ?? '').startsWith(archivePrefix)));
  }

  private async archivePreviewAssets(
    preview: ExamSheetPreviewResult,
    sessionId: string,
    copiedRelPaths?: string[],
  ): Promise<ArchiveMigrationResult> {
    const archiveRoot = examArchiveRoot(sessionId);
    const originalPaths = new Map<number, string>();
    const cardPaths = new Map<string, string>();
    let migrated = false;
    for (const page of preview.pages) {
      if (page.blob_hash == null) {
        const original = await this.copyAssetToArchive(page.original_image_path ?? '', archiveRoot, copiedRelPaths);
        if (original !== undefined && original !== page.original_image_path) {
          originalPaths.set(page.page_index, original);
          migrated = true;
        }
      }
      for (const card of page.cards) {
        const cropped = await this.copyAssetToArchive(card.cropped_image_path ?? '', archiveRoot, copiedRelPaths);
        if (cropped !== undefined && cropped !== card.cropped_image_path) {
          cardPaths.set(card.card_id, cropped);
          migrated = true;
        }
      }
    }
    return { migrated, originalPaths, cardPaths };
  }

  private applyArchivedPathsToPreview(
    preview: ExamSheetPreviewResult,
    sessionId: string,
    migration: ArchiveMigrationResult,
  ): boolean {
    const archivePrefix = examArchiveRoot(sessionId);
    let applied = false;
    for (const page of preview.pages) {
      const archivedOriginal = migration.originalPaths.get(page.page_index);
      if (archivedOriginal !== undefined && page.blob_hash == null
        && (page.original_image_path ?? '') !== ''
        && !(page.original_image_path ?? '').startsWith(archivePrefix)) {
        page.original_image_path = archivedOriginal;
        applied = true;
      }
      for (const card of page.cards) {
        const archivedCrop = migration.cardPaths.get(card.card_id);
        if (archivedCrop !== undefined
          && (card.cropped_image_path ?? '') !== ''
          && !(card.cropped_image_path ?? '').startsWith(archivePrefix)) {
          card.cropped_image_path = archivedCrop;
          applied = true;
        }
      }
    }
    return applied;
  }

  private async archivePreviewAssetsIfNeeded(detail: ExamSheetSessionDetail): Promise<void> {
    const sessionId = detail.summary.id;
    if (!this.previewNeedsArchive(detail.preview, sessionId)) return;
    const copiedRelPaths: string[] = [];
    let migration: ArchiveMigrationResult;
    try {
      migration = await this.archivePreviewAssets(detail.preview, sessionId, copiedRelPaths);
    } catch (error) {
      await this.cleanupRelativeFilesBestEffort(copiedRelPaths, this.collectLiveReferencedAbsPaths(sessionId));
      this.deps.log.info(`⚠️ [exam-sheet] enrich时归档资源失败: ${messageOf(error)}，将继续使用原路径显示`);
      return;
    }
    if (!migration.migrated) return;

    const db = this.deps.db();
    const savepoint = 'exam_sheet_archive_migrate';
    let committed = false;
    let savepointOpened = false;
    let committedLiveDetail: ExamSheetSessionDetail | null = null;
    try {
      db.exec(`SAVEPOINT ${savepoint}`);
      savepointOpened = true;
      const liveDetail = this.getFromVfs(sessionId);
      if (liveDetail !== null) {
        const hadSessionId = liveDetail.preview.session_id != null;
        liveDetail.preview.session_id ??= sessionId;
        delete liveDetail.summary.linked_mistake_ids;
        const applied = this.applyArchivedPathsToPreview(liveDetail.preview, sessionId, migration);
        if (applied || !hadSessionId) {
          this.saveToVfs(liveDetail);
        }
        committedLiveDetail = liveDetail;
      }
      db.exec(`RELEASE ${savepoint}`);
      savepointOpened = false;
      if (committedLiveDetail !== null) {
        detail.summary = committedLiveDetail.summary;
        detail.preview = committedLiveDetail.preview;
        committed = true;
      }
    } catch (error) {
      if (savepointOpened) {
        try { db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`); }
        catch (rollbackError) {
          this.deps.log.info(`⚠️ [exam-sheet] 回滚归档回写事务失败: ${messageOf(rollbackError)}`);
        }
      }
      this.deps.log.warn(`⚠️ enrich时回写归档后的会话失败: ${messageOf(error)}`);
    }
    if (!committed) {
      await this.cleanupRelativeFilesBestEffort(copiedRelPaths, this.collectLiveReferencedAbsPaths(sessionId));
    } else if (committedLiveDetail !== null && copiedRelPaths.length > 0) {
      await this.cleanupRelativeFilesBestEffort(copiedRelPaths, this.collectPreviewAbsPaths(committedLiveDetail.preview));
    }
  }

  private async hydrateMissingResolvedBboxes(detail: ExamSheetSessionDetail): Promise<void> {
    for (const page of detail.preview.pages) {
      let width = 0;
      let height = 0;
      if (page.width != null && page.height != null) {
        if (page.width > 0 && page.height > 0) { width = page.width; height = page.height; }
      } else if ((page.original_image_path ?? '') !== '') {
        const abs = this.resolveImagePath(page.original_image_path!);
        try { ({ width, height } = await this.dimensions(abs)); }
        catch (error) { this.deps.log.info(`⚠️ [exam-sheet] 读取页面尺寸失败 ${abs}: ${messageOf(error)}`); }
      }
      for (const card of page.cards) {
        if (card.resolved_bbox == null && width > 0 && height > 0) {
          const resolved = clampBbox(card.bbox, width, height);
          card.resolved_bbox = { x: resolved.x, y: resolved.y, width: resolved.width, height: resolved.height };
        }
        delete card.linked_mistake_ids;
      }
    }
  }

  private async enrichSessionDetail(detail: ExamSheetSessionDetail, mode: 'read' | 'migrate' = 'migrate'): Promise<void> {
    this.validatePreviewOwnership(detail);

    // Fill the projected preview only. Explicit edits already persist it via saveToVfs.
    detail.preview.session_id ??= detail.summary.id;
    delete detail.summary.linked_mistake_ids;
    if (mode === 'migrate') await this.archivePreviewAssetsIfNeeded(detail);
    await this.hydrateMissingResolvedBboxes(detail);
  }

  async getExamSheetSessionDetail(
    sessionId: string, mode: 'read' | 'migrate' = 'migrate',
  ): Promise<ExamSheetSessionDetail> {
    const detail = this.getFromVfs(sessionId);
    if (detail === null) return notFoundFailure('未找到指定的整卷会话');
    await this.enrichSessionDetail(detail, mode);
    return detail;
  }

  private async withSessionLock<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const chained = previous.then(() => gate);
    this.locks.set(sessionId, chained);
    await previous;
    try { return await operation(); }
    finally {
      release();
      if (this.locks.get(sessionId) === chained) this.locks.delete(sessionId);
    }
  }

  private async cropAndSaveAsync(originalAbs: string, cropAbs: string, pixels: BBoxPixels, invalidMessage: string): Promise<void> {
    const image = this.deps.nativeImage();
    let decoded: RgbaImageInput;
    try { decoded = await image.decodeRgba(await this.deps.files().readBytes(originalAbs)); }
    catch (error) { return failure(AppError.file_system(`加载试卷图片失败: ${ioText(error)}`)); }
    // exam_sheet_service.rs:526-536,744-756: crop_imm clips to the image, then 0-extent is invalid.
    const cropped = image.cropRgba(decoded, pixels);
    if (cropped.width === 0 || cropped.height === 0) return validationFailure(invalidMessage);
    let png: Uint8Array;
    try { png = await this.deps.encodePng(cropped); }
    catch (error) { return failure(AppError.file_system(`保存裁剪题目失败: ${messageOf(error)}`)); }
    try { await this.deps.files().writeBytes(cropAbs, png); }
    catch (error) { return failure(AppError.file_system(`保存裁剪题目失败: ${ioText(error)}`)); }
  }

  private applyCardDeletionsInMemory(
    detail: ExamSheetSessionDetail,
    deleteCardIds: readonly string[],
    pendingUpdates: readonly CardUpdateInput[],
  ): { remainingUpdates: CardUpdateInput[]; cropPathsToRemove: string[]; modified: boolean } {
    if (deleteCardIds.length === 0) {
      return { remainingUpdates: [...pendingUpdates], cropPathsToRemove: [], modified: false };
    }
    const deleteSet = new Set(deleteCardIds);
    for (const page of detail.preview.pages) {
      for (const card of page.cards) {
        if (deleteSet.has(card.card_id) && (card.linked_mistake_ids?.length ?? 0) > 0) {
          return validationFailure(`题目 ${card.question_label} 已关联错题，请先解除关联后再删除。`);
        }
      }
    }

    let modified = false;
    const cropPathsToRemove: string[] = [];
    for (const page of detail.preview.pages) {
      page.cards = page.cards.filter(card => {
        if (!deleteSet.has(card.card_id)) return true;
        if ((card.cropped_image_path ?? '').trim() !== '') cropPathsToRemove.push(card.cropped_image_path!);
        modified = true;
        return false;
      });
    }
    return {
      remainingUpdates: pendingUpdates.filter(u => !deleteSet.has(u.card_id)),
      cropPathsToRemove,
      modified,
    };
  }

  private async prepareCardCreations(
    detail: ExamSheetSessionDetail,
    createCards: readonly CardCreateInput[],
    pageDimsCache: Map<number, PageDims>,
  ): Promise<PreparedCardCreation[]> {
    if (createCards.length === 0) return [];
    const pendingCountByPage = new Map<number, number>();
    const prepared: PreparedCardCreation[] = [];

    for (const create of createCards) {
      const page = detail.preview.pages[create.page_index];
      if (page === undefined) return validationFailure(`新增题目失败：未找到第 ${create.page_index + 1} 页`);

      const dims = await this.getPageDimensions(create.page_index, page, pageDimsCache);
      let candidate: BBoxPixels;
      if (create.resolved_bbox != null) candidate = resolvedBboxToPixels(create.resolved_bbox, dims.width, dims.height);
      else if (create.bbox != null) candidate = clampBbox(create.bbox, dims.width, dims.height);
      else return validationFailure('新增题目缺少分割框信息');
      if (candidate.width < 4 || candidate.height < 4) return validationFailure('新增题目的分割框过小');

      const { normalized, resolved } = pixelsToBboxPair(candidate, dims.width, dims.height);
      const currentCount = pendingCountByPage.get(create.page_index) ?? page.cards.length;
      pendingCountByPage.set(create.page_index, currentCount + 1);
      let label = create.question_label == null ? null : trimOwned(create.question_label);
      if (label === null || label.trim() === '') label = `Q${currentCount + 1}`;

      prepared.push({
        pageIndex: create.page_index,
        page,
        candidate,
        normalized,
        resolved,
        label,
        ocrText: create.ocr_text ?? '',
        tags: sanitizeCardTags(create.tags ?? [], true),
      });
    }
    return prepared;
  }

  private validateCardUpdatesExist(
    detail: ExamSheetSessionDetail,
    pendingUpdates: readonly CardUpdateInput[],
  ): Map<string, [number, number]> {
    const cardLookup = new Map<string, [number, number]>();
    detail.preview.pages.forEach((page, pIdx) => page.cards.forEach((card, cIdx) => cardLookup.set(card.card_id, [pIdx, cIdx])));
    for (const update of pendingUpdates) {
      const location = cardLookup.get(update.card_id);
      if (location === undefined) return notFoundFailure(`未找到题目卡片: ${update.card_id}`);
      const [pageIndex, cardIndex] = location;
      const page = detail.preview.pages[pageIndex];
      if (page === undefined) return notFoundFailure('题目所在页不存在');
      if (page.cards[cardIndex] === undefined) return notFoundFailure('题目不存在');
    }
    return cardLookup;
  }

  private async executeCardCreations(
    detail: ExamSheetSessionDetail,
    preparedCreates: readonly PreparedCardCreation[],
    createdCropRels: string[],
  ): Promise<boolean> {
    if (preparedCreates.length === 0) return false;
    const archiveRootRel = examArchiveRoot(detail.summary.id);
    await this.mkdirBestEffort(this.resolveImagePath(archiveRootRel), '创建 archive 目录失败');

    for (const item of preparedCreates) {
      const newCardId = `${detail.summary.temp_id}-${globalThis.crypto.randomUUID()}`;
      const suffix = [...newCardId].filter(char => /^[A-Za-z0-9]$/.test(char)).slice(0, 8).join('');
      const cropRel = `${archiveRootRel}/${utcTimestampPrefix()}_p${item.pageIndex}_${sanitizeLabel(item.label)}_${suffix}.png`;
      const cropAbs = this.resolveImagePath(cropRel);
      await this.mkdirBestEffort(path.dirname(cropAbs), '创建裁剪目录失败');
      createdCropRels.push(cropRel);
      await this.cropAndSaveAsync(
        this.resolveImagePath(item.page.original_image_path ?? ''),
        cropAbs,
        item.candidate,
        '新增题目的分割框无效',
      );

      const newCard: ExamCardPreview = {
        card_id: newCardId, page_index: item.pageIndex, question_label: item.label,
        bbox: item.normalized, resolved_bbox: item.resolved, cropped_image_path: cropRel,
        ocr_text: item.ocrText, tags: item.tags,
        status: 'new', attempt_count: 0, correct_count: 0, source_type: 'ocr_image',
      };
      item.page.cards.push(newCard);
      item.page.cards.sort((a, b) => (a.resolved_bbox?.y ?? 0) - (b.resolved_bbox?.y ?? 0));
    }
    return true;
  }

  private async applyCardUpdates(
    detail: ExamSheetSessionDetail,
    pendingUpdates: readonly CardUpdateInput[],
    pageDimsCache: Map<number, PageDims>,
    createdCropRels: string[],
    cropPathsToRemove: string[],
  ): Promise<boolean> {
    const cardLookup = this.validateCardUpdatesExist(detail, pendingUpdates);
    const updateMap = new Map(pendingUpdates.map(u => [u.card_id, u] as const));
    const archiveRootRel = examArchiveRoot(detail.summary.id);

    let modified = false;
    for (const [cardId, update] of updateMap) {
      const [pageIndex, cardIndex] = cardLookup.get(cardId)!;
      const page = detail.preview.pages[pageIndex]!;
      const card = page.cards[cardIndex]!;

      let hasChange = false;
      if (update.question_label != null) {
        const trimmed = trimOwned(update.question_label);
        if (trimmed !== null && trimmed !== card.question_label) { card.question_label = trimmed; hasChange = true; }
      }
      if (update.tags != null) {
        const sanitized = sanitizeCardTags(update.tags, false);
        if (sanitized.length !== card.tags.length || sanitized.some((tag, i) => tag !== card.tags[i])) {
          card.tags = sanitized;
          hasChange = true;
        }
      }
      if (update.ocr_text != null) {
        const trimmed = trimOwned(update.ocr_text);
        if (trimmed !== null && trimmed !== card.ocr_text) { card.ocr_text = trimmed; hasChange = true; }
      }
      if (update.bbox != null || update.resolved_bbox != null) {
        const dims = await this.getPageDimensions(pageIndex, page, pageDimsCache);
        if (dims.width > 0 && dims.height > 0) {
          const pixels = update.resolved_bbox != null
            ? resolvedBboxToPixels(update.resolved_bbox, dims.width, dims.height)
            : normalizedBboxToPixels(update.bbox!, dims.width, dims.height);
          if (pixels.width > 0 && pixels.height > 0) {
            const { normalized, resolved } = pixelsToBboxPair(pixels, dims.width, dims.height);
            if (!approxEqBbox(normalized, card.bbox) || !approxEqBbox(resolved, card.resolved_bbox ?? ZERO_BBOX)) {
              // Write to a fresh unique archive path so the live crop file stays untouched on any abort.
              const uniqueSuffix = globalThis.crypto.randomUUID().replaceAll('-', '').slice(0, 12);
              const cropRel = `${archiveRootRel}/${utcTimestampPrefix()}_p${pageIndex}_${sanitizeLabel(card.question_label)}_${uniqueSuffix}.png`;
              const cropAbs = this.resolveImagePath(cropRel);
              await this.mkdirBestEffort(path.dirname(cropAbs), '创建裁剪目录失败');
              createdCropRels.push(cropRel);
              await this.cropAndSaveAsync(
                this.resolveImagePath(page.original_image_path ?? ''),
                cropAbs,
                pixels, '调整后的分割框无效 (0 宽或高)');
              const previousCropPath = (card.cropped_image_path ?? '').trim();
              if (previousCropPath !== '') cropPathsToRemove.push(previousCropPath);
              card.cropped_image_path = cropRel;
              card.bbox = normalized;
              card.resolved_bbox = resolved;
              hasChange = true;
            }
          }
        }
      }
      if (hasChange) modified = true;
    }
    return modified;
  }

  private refreshSessionMetadata(detail: ExamSheetSessionDetail): void {
    const tags = [...new Set(detail.preview.pages.flatMap(page => page.cards).flatMap(card => card.tags))].sort(compareUtf8);
    const metadata: ExamSheetSessionMetadata = detail.summary.metadata ?? { source_type: 'ocr_image' };
    metadata.tags = tags.length === 0 ? undefined : tags;
    metadata.page_count = detail.preview.pages.length;
    metadata.card_count = detail.preview.pages.reduce((sum, page) => sum + page.cards.length, 0);
    detail.summary.metadata = metadata;
    detail.summary.updated_at = nowTimestamp();
  }

  private commitUpdatedDetail(
    sessionId: string,
    detail: ExamSheetSessionDetail,
    opts: {
      hasCardMutations: boolean;
      cardsRequested: boolean;
      requestedExamName: string | null;
      initialExamName: string | null;
      initialStatus: string;
      migration: ArchiveMigrationResult;
    },
  ): ExamSheetSessionDetail {
    const db = this.deps.db();
    const savepoint = 'exam_sheet_update';
    try { db.exec(`SAVEPOINT ${savepoint}`); }
    catch (error) { databaseFailure('开启整卷更新事务失败', error); }

    try {
      let liveExam: VfsExamSheet | null;
      try { liveExam = this.deps.exams().getExamSheet(db, sessionId); }
      catch (error) { return databaseFailure('VFS 查询整卷失败', error); }
      if (liveExam === null) {
        return notFoundFailure('未找到指定的整卷会话');
      }

      if (opts.cardsRequested) {
        let count: number;
        try { count = this.deps.questions().countQuestions(db, sessionId); }
        catch (error) { return failure(AppError.database(messageOf(error))); }
        if (count > 0) {
          return validationFailure('该题目集使用正式题目实体，请通过题目编辑/删除接口操作，不能单独修改兼容预览');
        }
      }

      let targetDetail = detail;
      let shouldWrite = true;

      if (!opts.hasCardMutations) {
        // Rename-only or archive-only write: rebase onto live row so concurrent card edits survive.
        const liveDetail = this.getFromVfs(sessionId);
        if (liveDetail === null) return notFoundFailure('未找到指定的整卷会话');
        this.validatePreviewOwnership(liveDetail);
        liveDetail.preview.session_id ??= sessionId;
        delete liveDetail.summary.linked_mistake_ids;
        const carriedArchive = this.applyArchivedPathsToPreview(liveDetail.preview, sessionId, opts.migration);
        const nameState = {
          summary: liveDetail.summary.exam_name ?? null,
          preview: liveDetail.preview.exam_name ?? null,
        };
        const renamedAny = applyExamNameUpdate(nameState, opts.requestedExamName);
        if (renamedAny) {
          liveDetail.summary.exam_name = nameState.summary ?? undefined;
          liveDetail.preview.exam_name = nameState.preview;
          this.refreshSessionMetadata(liveDetail);
        }
        targetDetail = liveDetail;
        shouldWrite = renamedAny || carriedArchive;
      } else {
        // Card mutations present: preserve concurrent rename and status changes from live row.
        const liveName = liveExam.examName ?? null;
        if (liveName !== opts.initialExamName) {
          targetDetail.summary.exam_name = liveName ?? undefined;
          targetDetail.preview.exam_name = liveName;
        }
        if (liveExam.status !== opts.initialStatus) {
          targetDetail.summary.status = liveExam.status;
        }
        const nameState = {
          summary: targetDetail.summary.exam_name ?? null,
          preview: targetDetail.preview.exam_name ?? null,
        };
        const renamedAny = applyExamNameUpdate(nameState, opts.requestedExamName);
        if (renamedAny) {
          targetDetail.summary.exam_name = nameState.summary ?? undefined;
          targetDetail.preview.exam_name = nameState.preview;
        }
        this.refreshSessionMetadata(targetDetail);
      }

      if (shouldWrite) {
        try { this.saveToVfs({ summary: targetDetail.summary, preview: targetDetail.preview }); }
        catch (error) {
          if (error instanceof ExamSheetSessionError) throw error;
          return databaseFailure('更新整卷会话失败', error);
        }
      }

      try { db.exec(`RELEASE ${savepoint}`); }
      catch (error) { return databaseFailure('提交整卷更新事务失败', error); }
      return targetDetail;
    } catch (error) {
      try { db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`); }
      catch (rollbackError) {
        this.deps.log.info(`⚠️ [exam-sheet] 回滚整卷更新事务失败: ${messageOf(rollbackError)}`);
      }
      throw error;
    }
  }

  async updateExamSheetCards(request: UpdateExamSheetCardsRequest): Promise<ExamSheetUpdateOutcome> {
    const sessionId = request.session_id;
    const cardsRequested = (request.cards?.length ?? 0) > 0
      || (request.create_cards?.length ?? 0) > 0
      || (request.delete_card_ids?.length ?? 0) > 0;
    const renameRequested = request.exam_name != null;

    if (cardsRequested) {
      let count: number;
      try { count = this.deps.questions().countQuestions(this.deps.db(), sessionId); }
      catch (error) { return failure(AppError.database(messageOf(error))); }
      if (count > 0) {
        return validationFailure('该题目集使用正式题目实体，请通过题目编辑/删除接口操作，不能单独修改兼容预览');
      }
    }
    if (!cardsRequested && !renameRequested) return validationFailure('没有需要更新的内容');

    return this.withSessionLock(sessionId, async () => {
      const detail = this.getFromVfs(sessionId);
      if (detail === null) return notFoundFailure('未找到指定的整卷会话');
      this.validatePreviewOwnership(detail);

      const initialExamName = detail.summary.exam_name ?? null;
      const initialStatus = detail.summary.status;
      detail.preview.session_id ??= sessionId;
      delete detail.summary.linked_mistake_ids;

      const copiedArchiveRels: string[] = [];
      const createdCropRels: string[] = [];
      let migration: ArchiveMigrationResult = {
        migrated: false,
        originalPaths: new Map<number, string>(),
        cardPaths: new Map<string, string>(),
      };

      let committedDetail: ExamSheetSessionDetail;
      let cropPathsToRemove: string[] = [];
      try {
        if (this.previewNeedsArchive(detail.preview, sessionId)) {
          const attemptCopied: string[] = [];
          try {
            migration = await this.archivePreviewAssets(detail.preview, sessionId, attemptCopied);
            if (migration.migrated) {
              this.applyArchivedPathsToPreview(detail.preview, sessionId, migration);
            }
            copiedArchiveRels.push(...attemptCopied);
          } catch (error) {
            await this.cleanupRelativeFilesBestEffort(attemptCopied, this.collectLiveReferencedAbsPaths(sessionId));
            this.deps.log.info(`⚠️ [exam-sheet] enrich时归档资源失败: ${messageOf(error)}，将继续使用原路径显示`);
          }
        }
        await this.hydrateMissingResolvedBboxes(detail);

        const pageDimsCache = new Map<number, PageDims>();
        const deletion = this.applyCardDeletionsInMemory(
          detail, request.delete_card_ids ?? [], request.cards ?? []);
        cropPathsToRemove = deletion.cropPathsToRemove;

        // Validate all creations and updates BEFORE mutating or deleting any crop files on disk.
        const preparedCreates = await this.prepareCardCreations(
          detail, request.create_cards ?? [], pageDimsCache);
        this.validateCardUpdatesExist(detail, deletion.remainingUpdates);

        const createdAny = await this.executeCardCreations(detail, preparedCreates, createdCropRels);
        const updatedAny = await this.applyCardUpdates(
          detail, deletion.remainingUpdates, pageDimsCache, createdCropRels, cropPathsToRemove);
        const hasCardMutations = deletion.modified || createdAny || updatedAny;

        if (!hasCardMutations && !renameRequested && !migration.migrated) {
          return { detail, updated_mistake_ids: [] };
        }

        committedDetail = this.commitUpdatedDetail(sessionId, detail, {
          hasCardMutations,
          cardsRequested,
          requestedExamName: request.exam_name ?? null,
          initialExamName,
          initialStatus,
          migration,
        });
      } catch (error) {
        const cleanupTargets = [...createdCropRels, ...copiedArchiveRels];
        if (cleanupTargets.length > 0) {
          await this.cleanupRelativeFilesBestEffort(cleanupTargets, this.collectLiveReferencedAbsPaths(sessionId));
        }
        throw error;
      }

      // Delete orphaned cropped image files and unreferenced archive copies ONLY after the DB update commits.
      const postCommitCleanupTargets = [...cropPathsToRemove, ...copiedArchiveRels];
      if (postCommitCleanupTargets.length > 0) {
        const stillReferencedAbs = this.collectPreviewAbsPaths(committedDetail.preview);
        await this.cleanupRelativeFilesBestEffort(postCommitCleanupTargets, stillReferencedAbs);
      }

      await this.enrichSessionDetail(committedDetail, 'read');
      return { detail: committedDetail, updated_mistake_ids: [] };
    });
  }

  async renameExamSheetSession(request: RenameExamSheetSessionRequest): Promise<ExamSheetSessionSummary> {
    return (await this.updateExamSheetCards({ session_id: request.session_id, exam_name: request.exam_name ?? '' })).detail.summary;
  }

  decodePreview(value: unknown): ExamSheetPreviewResult { return decodePreview(value); }
  encodePreview(preview: ExamSheetPreviewResult): Record<string, JsonValue> {
    return encodePreview(preview) as Record<string, JsonValue>;
  }
}

/** Cordis provider: registers as `examSheetSession`. */
export class ExamSheetSessionCordisService extends Service {
  readonly version = 1 as const;
  private readonly core: ExamSheetSessionCore;

  constructor(ctx: Context, deps: ExamSheetSessionDeps) {
    super(ctx, 'examSheetSession');
    this.core = new ExamSheetSessionCore(deps);
  }

  getExamSheetSessionDetail(sessionId: string): Promise<ExamSheetSessionDetail> {
    // A lookup must not archive images or publish edits to the sheet and its resource.
    return this.core.getExamSheetSessionDetail(sessionId, 'read');
  }

  updateExamSheetCards(request: UpdateExamSheetCardsRequest): Promise<ExamSheetUpdateOutcome> { return this.core.updateExamSheetCards(request); }
  renameExamSheetSession(request: RenameExamSheetSessionRequest): Promise<ExamSheetSessionSummary> { return this.core.renameExamSheetSession(request); }
  decodePreview(value: unknown): ExamSheetPreviewResult { return this.core.decodePreview(value); }
  encodePreview(preview: ExamSheetPreviewResult): Record<string, JsonValue> { return this.core.encodePreview(preview); }
}
