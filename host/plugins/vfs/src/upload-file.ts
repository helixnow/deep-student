/**
 * handlers.rs:1985-2712 `vfs_upload_file` / `upload_file_blocking` (TD-03 saga).
 *
 * Owner surfaces: L11 files/blobs/indexStates/attachments + `attachmentProcessing`
 * (pdf preview, document text, zip manifest), L12 `vfsUnitBuilder` and
 * `vfsIndex.pdf`, L18 `docs.isPlainTextCodeExtension`, F4 settings (`ocr.*`).
 * Saga primitives (`UploadSaga`, savepoint) are this lane's own.
 *
 * Thread semantics: Rust runs the body in `spawn_blocking`; this runs on the host
 * event loop with the async F7 renderer awaited before the savepoint (see SPEC).
 */
import { repairReusedUploadMime, resolveUploadMimeType } from './upload-mime.ts';
import { subtitleDocumentText, type DocsService } from '../../media/api.ts';
import type { Context } from '@deepseek-ai/cordis';
import { createWebCrypto } from '../../../platform/crypto/web.ts';
import { toHex } from '../../../platform/crypto/encoding.ts';
import { utf8ByteLength } from '../../../platform/util/portable.ts';
import { CommandError } from '../../../kernel/api.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { DEFAULT_PDF_PREVIEW_CONFIG, type AttachmentProcessingAdapter, type PdfPreviewJson, type StagedBlob, type VfsFile,
  type VfsReposService } from '../../vfs-repos/api.ts';
import type { PdfProcessingService, ProcessingStage, UnitBuilderService } from '../../vfs-index/api.ts';
import type { AttachmentConfig } from './attachment-config.ts';
import { VfsError } from './error.ts';
import { fs } from './local-runtime.ts';
import { nanoid } from './nanoid.ts';
import { classifyPdfContent } from './ocr.ts';
import { fileImportKey, type FileDuplicateMode } from './file-import-mode.ts';
import type { ResourceCreatedHooks } from './resource-created-hooks.ts';
import type { UploadSaga } from './upload-saga.ts';
import { decodeStandardBase64, imageNeedsCompression, ownerMediaKind, pdfPreviewNeedsCompression, recoverReusedUploadUnits,
  type MediaKindFn } from './upload-attachment.ts';

type StagedFile = ReturnType<typeof fs.takeStagedUpload>;

function* localFileChunks(filePath: string, label: string): Generator<Uint8Array> {
  let fd: number;
  try { fd = fs.openSync(filePath, 'r'); }
  catch (error) { throw new Error(`Failed to open ${label}: ${message(error)}`); }
  try {
    const buffer = new Uint8Array(256 * 1024);
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) return;
      yield buffer.subarray(0, read);
    }
  } finally { fs.closeSync(fd); }
}

function* stagedFileChunks(staged: StagedFile): Generator<Uint8Array> {
  yield* localFileChunks(staged.path(), 'staged upload');
}

export type VfsItemPlacementKind = 'canonical' | 'mounted';

export interface VfsItemPlacementReceipt {
  placement: VfsItemPlacementKind;
  folderId: string;
  canonicalFolderId: string | null;
  mountId?: string;
}

function resolveRootAncestorFolderId(conn: SqlExecutor, repos: VfsReposService, folderId: string): string {
  const seen = new Set<string>();
  let current = folderId;
  while (!seen.has(current)) {
    seen.add(current);
    const folder = repos.folders.getFolder(conn, current);
    if (folder === null || folder.parentId === undefined || folder.parentId === null || folder.parentId === '') {
      return current;
    }
    current = folder.parentId;
  }
  return folderId;
}

function resolveSpaceIdForMountTarget(
  conn: SqlExecutor,
  repos: VfsReposService,
  targetFolderId: string,
  preferredSpaceId?: string | null,
): string {
  const trimmedPreferred = typeof preferredSpaceId === 'string' ? preferredSpaceId.trim() : '';
  if (trimmedPreferred !== '') {
    const profile = repos.studySpaces.getProfile(conn, trimmedPreferred);
    if (profile === null || repos.folders.getFolderIdsRecursive(conn, profile.rootFolderId).includes(targetFolderId)) {
      return trimmedPreferred;
    }
  }
  const profiles = repos.studySpaces.listProfiles(conn);
  for (const profile of profiles) {
    if (repos.folders.getFolderIdsRecursive(conn, profile.rootFolderId).includes(targetFolderId)) {
      return profile.spaceId;
    }
  }
  return `folder:${resolveRootAncestorFolderId(conn, repos, targetFolderId)}`;
}

/**
 * Ensures `itemId` (`file` | `note` | `mindmap`) is reachable inside `targetFolderId`.
 * - If the item has no active canonical `folder_items` entry yet, attaches it canonically.
 * - If the item is already canonically in `targetFolderId`, keeps that canonical placement.
 * - If the item already lives canonically in a different folder, creates an idempotent
 *   zero-copy `vfs_space_mounts` link into `targetFolderId` instead of stealing it from
 *   its existing folder.
 */
export function ensureVfsItemFolderPlacement(
  conn: SqlExecutor,
  repos: VfsReposService,
  options: {
    itemType: 'file' | 'note' | 'mindmap';
    itemId: string;
    targetFolderId: string;
    spaceId?: string | null;
  },
): VfsItemPlacementReceipt {
  const { itemType, itemId, targetFolderId, spaceId } = options;
  if (!repos.folders.folderExists(conn, targetFolderId)) {
    throw new Error(`Folder not found: ${targetFolderId}`);
  }
  const current = repos.folders.getFolderItemByItemId(conn, itemType, itemId);
  const currentFolderId = current?.folderId ?? null;
  if (currentFolderId === null || currentFolderId === '') {
    repos.folders.addItemToFolder(conn, {
      id: `fi_${nanoid(10)}`,
      folderId: targetFolderId,
      itemType,
      itemId,
      sortOrder: 0,
      createdAt: Date.now(),
    });
    return { placement: 'canonical', folderId: targetFolderId, canonicalFolderId: targetFolderId };
  }
  if (currentFolderId === targetFolderId) {
    return { placement: 'canonical', folderId: targetFolderId, canonicalFolderId: targetFolderId };
  }
  const existingMount = repos.studySpaces.listMounts(conn, { targetFolderId, itemType, itemId })[0];
  if (existingMount !== undefined) {
    return {
      placement: 'mounted',
      folderId: targetFolderId,
      canonicalFolderId: currentFolderId,
      mountId: existingMount.id,
    };
  }
  const mountSpaceId = resolveSpaceIdForMountTarget(conn, repos, targetFolderId, spaceId);
  const mount = repos.studySpaces.addMount(conn, {
    spaceId: mountSpaceId,
    targetFolderId,
    itemType,
    itemId,
  });
  return {
    placement: 'mounted',
    folderId: targetFolderId,
    canonicalFolderId: currentFolderId,
    mountId: mount.id,
  };
}

/** handlers.rs:1985-1995. */
export interface VfsUploadFileParams {
  name: string;
  mimeType: string;
  base64Content?: string;
  stagedUploadId?: string | null;
  fileType?: string | null;
  folderId?: string | null;
  /** Independent imports never join the automatic content-deduplication group. */
  duplicateMode?: FileDuplicateMode;
  /** Optional Study Space ID used when deduplicated blobs mount into an additional folder. */
  spaceId?: string | null;
  /** Host-internal pre-authorized local source path; never accepted directly from renderer IPC. */
  localSourcePath?: string | null;
}
/** handlers.rs:2013-2022. */
export interface IndexStatus { queued: boolean; unitsCreated: number; message: string }
/** handlers.rs:2024-2045 (`skipReason` omitted when None). */
export interface OcrStatus {
  performed: boolean; skipReason?: string; successCount: number; failedCount: number;
  blobMissingCount: number; totalPages: number; allSuccess: boolean; message: string;
}
/** handlers.rs:1997-2010. */
export interface VfsUploadFileResult {
  file: VfsFile; sourceId: string; resourceHash: string; isNew: boolean;
  ocrStatus?: OcrStatus; indexStatus?: IndexStatus;
  placement?: VfsItemPlacementKind;
  mountId?: string;
}

export interface SettingsReader { get(key: string): string | null }
export interface PlainTextCodeExtensions { isPlainTextCodeExtension(extension: string): boolean }

export interface FileUploadDeps {
  conn(): SqlExecutor;
  blobsDir(): string;
  repos: VfsReposService;
  attachmentConfig: AttachmentConfig;
  unitBuilder: UnitBuilderService;
  pdf: PdfProcessingService;
  hooks: ResourceCreatedHooks;
  createSaga(): UploadSaga;
  withSavepoint<T>(conn: SqlExecutor, name: string, work: () => T): T;
  /** F4 settings (`Database::get_setting`). */
  settings(): SettingsReader;
  /** L18 docs (`document_parser::is_plain_text_code_extension`). */
  docs(): PlainTextCodeExtensions;
  log: Context['logger'];
  mediaKind?: MediaKindFn;
  bindImportedSubtitle?: DocsService['bindImportedSubtitle'];
}

const SUBTITLE_EXTENSION = /\.(?:srt|vtt)$/i;
const MAX_SIBLING_SUBTITLE_BYTES = 20 * 1024 * 1024;

function fileStem(name: string): string {
  const extension = name.lastIndexOf('.');
  return (extension < 0 ? name : name.slice(0, extension)).normalize('NFC').toLowerCase();
}

function siblingStem(stem: string, subtitle: boolean): string {
  return stem.replace(subtitle ? /[ _-]+(?:同步字幕|字幕|subtitles?)$/ : /[ _-]+(?:真人口语|audio|video)$/, '');
}

/** Finds one same-name counterpart across canonical folder entries and space mounts. */
export function findSiblingMediaFile(conn: SqlExecutor, repos: VfsReposService, fileId: string, name: string,
  folderIds: readonly (string | null)[], mediaKind: MediaKindFn = ownerMediaKind()): VfsFile | null {
  const subtitle = SUBTITLE_EXTENSION.test(name);
  const rawStem = fileStem(name);
  const stem = siblingStem(rawStem, subtitle);
  if (!stem) return null;

  const exact = new Map<string, VfsFile>();
  const related = new Map<string, VfsFile>();
  const collect = (item: VfsFile, canonicalFolderId?: string): void => {
    if (item.id === fileId || item.status !== 'active' || item.deletedAt) return;
    const eligible = subtitle
      ? mediaKind(item.mimeType ?? '', item.fileName) != null
      : SUBTITLE_EXTENSION.test(item.fileName);
    if (!eligible) return;
    const itemStem = fileStem(item.fileName);
    const matches = itemStem === rawStem ? exact : siblingStem(itemStem, !subtitle) === stem ? related : null;
    if (matches === null || matches.has(item.id)) return;
    if (canonicalFolderId !== undefined
      && repos.folders.getFolderItemByItemId(conn, 'file', item.id)?.folderId !== canonicalFolderId) return;
    matches.set(item.id, item);
  };

  const pageSize = 200;
  for (const folderId of new Set(folderIds)) {
    if (!folderId || !repos.folders.folderExists(conn, folderId)) continue;
    for (let offset = 0; ; offset += pageSize) {
      const siblings = repos.files.listFilesByFolder(conn, folderId, pageSize, offset);
      for (const item of siblings) collect(item, folderId);
      if (siblings.length < pageSize) break;
    }
    for (const mount of repos.studySpaces.listMounts(conn, { targetFolderId: folderId, itemType: 'file' })) {
      if (mount.itemId === fileId) continue;
      const item = repos.files.getFile(conn, mount.itemId);
      if (item !== null) collect(item);
    }
  }
  const matches = exact.size ? exact : related;
  return matches.size === 1 ? matches.values().next().value ?? null : null;
}

async function bindSiblingSubtitle(deps: FileUploadDeps, file: VfsFile, originalName: string,
  folderIds: readonly (string | null)[], bytes: Uint8Array | null, media: boolean): Promise<void> {
  const bind = deps.bindImportedSubtitle;
  const subtitle = SUBTITLE_EXTENSION.test(originalName);
  if (!bind || (!subtitle && !media)) return;
  if (subtitle && (!bytes || bytes.byteLength > MAX_SIBLING_SUBTITLE_BYTES)) return;

  const { repos } = deps;
  const conn = deps.conn();
  const sibling = findSiblingMediaFile(conn, repos, file.id, originalName, folderIds, deps.mediaKind);
  if (sibling === null) return;
  if (subtitle && bytes) {
    bind(sibling.id, originalName, bytes);
  } else if (sibling.blobHash && sibling.size <= MAX_SIBLING_SUBTITLE_BYTES) {
    const blobPath = repos.blobs.getBlobPath(conn, deps.blobsDir(), sibling.blobHash);
    if (blobPath) bind(file.id, sibling.fileName, await fs.readFileBounded(blobPath, MAX_SIBLING_SUBTITLE_BYTES));
  }
}

function extractSubtitle(deps: FileUploadDeps, name: string, bytes: Uint8Array): string | null {
  try { return subtitleDocumentText(name, bytes) || null; }
  catch (error) {
    deps.log.warn('[VFS::handlers] Failed to extract subtitle text from %s: %s', name, message(error));
    return null;
  }
}

export const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const MIB = 1024 * 1024;
const DEFAULT_PDF_TEXT_THRESHOLD = 100;

/** L11 `vfsRepo.attachmentProcessing` (published in L11 0a3d703ad). */
export function ownerAttachmentProcessing(repos: VfsReposService): AttachmentProcessingAdapter {
  const processing = (repos as VfsReposService & { attachmentProcessing?: AttachmentProcessingAdapter | null }).attachmentProcessing;
  if (processing === undefined || processing === null) {
    throw new Error('L11 vfsRepo.attachmentProcessing 未发布（render_pdf_preview / DocumentParser 适配器）');
  }
  return processing;
}

/** types.rs:2006-2016 `VfsFile::infer_file_type`. */
export function inferFileType(mimeType: string): string {
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('audio/')) return 'audio';
  if (mimeType.startsWith('video/')) return 'video';
  return 'document';
}

/** handlers.rs:2051-2105 `OcrStrategyConfig::load_from_db`; read errors keep defaults (`if let Ok(Some(v))`). */
export function loadOcrStrategyConfig(settings: SettingsReader) {
  const config = { enabled: true, skipForMultimodal: false, pdfTextThreshold: DEFAULT_PDF_TEXT_THRESHOLD,
    ocrImages: true, ocrScannedPdf: true };
  const read = (key: string) => { try { return settings.get(key); } catch { return null; } };
  const enabled = read('ocr.enabled');
  if (enabled !== null) config.enabled = enabled.toLowerCase() === 'true';
  const skip = read('ocr.skip_for_multimodal');
  if (skip !== null) config.skipForMultimodal = skip.toLowerCase() === 'true';
  const threshold = read('ocr.pdf_text_threshold');
  // usize::from_str: ASCII digits with optional leading '+', no whitespace.
  if (threshold !== null && /^\+?[0-9]+$/.test(threshold)) {
    const n = BigInt(threshold);
    // The pipeline accepts the full u64 range. No JS string can reach MAX_SAFE_INTEGER.
    if (n <= 18446744073709551615n) config.pdfTextThreshold = Math.min(Number(n), Number.MAX_SAFE_INTEGER);
  }
  const images = read('ocr.images');
  if (images !== null) config.ocrImages = images.toLowerCase() === 'true';
  const scanned = read('ocr.scanned_pdf');
  if (scanned !== null) config.ocrScannedPdf = scanned.toLowerCase() === 'true';
  return config;
}

/** Rust `{:.2}` for f64; `toFixed` rounds exact ties up where Rust rounds to even (e.g. 0.125 MiB). */
const mb2 = (bytes: number) => (bytes / MIB).toFixed(2);
const extensionOf = (name: string): string | null => {
  // std::path::Path::extension on the final component; leading-dot names have none.
  const base = name.split('/').pop() ?? name;
  const index = base.lastIndexOf('.');
  if (index <= 0) return null;
  return base.slice(index + 1);
};

/**
 * Blob extension for `storeBlob`. Content-addressed blobs used to be stored as
 * `<sha256>.bin`, which made `pdfstream://`/`filestream://` infer
 * `application/octet-stream` and reject PDFs by extension. Prefer the upload's
 * real extension, then a known MIME mapping, and only fall back to `.bin`.
 */
export function extensionForMime(name: string, mimeType: string): string | null {
  const fromName = extensionOf(name);
  if (fromName !== null && /^[A-Za-z0-9]{1,9}$/u.test(fromName)) return fromName.toLowerCase();
  switch (mimeType.trim().toLowerCase()) {
    case 'application/pdf': return 'pdf';
    case 'application/epub+zip': return 'epub';
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': return 'docx';
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': return 'xlsx';
    case 'application/vnd.openxmlformats-officedocument.presentationml.presentation': return 'pptx';
    case 'application/vnd.ms-excel': return 'xls';
    case 'application/vnd.ms-excel.sheet.binary.macroEnabled.12': return 'xlsb';
    case 'application/vnd.oasis.opendocument.spreadsheet': return 'ods';
    case 'text/plain': return 'txt';
    case 'text/markdown': return 'md';
    case 'text/csv': return 'csv';
    case 'application/json': return 'json';
    case 'application/xml':
    case 'text/xml': return 'xml';
    case 'application/rtf':
    case 'text/rtf': return 'rtf';
    case 'application/vnd.xmind.workbook':
    case 'application/x-xmind': return 'xmind';
    case 'text/vtt': return 'vtt';
    case 'application/zip':
    case 'application/x-zip-compressed': return 'zip';
    case 'application/x-rar-compressed':
    case 'application/vnd.rar': return 'rar';
    case 'application/x-7z-compressed': return '7z';
    default: return null;
  }
}

/**
 * Rust `render_pdf_preview(.., &PdfPreviewConfig::default())` under catch_unwind (handlers.rs:2302, 7434);
 * every failure degrades to no preview.
 */
export async function renderPreview(deps: { log: Context['logger'] }, processing: AttachmentProcessingAdapter,
  conn: SqlExecutor, blobsDir: string, content: Uint8Array, saga: UploadSaga, prefix: string) {
  try {
    const result = await processing.renderPdf(conn, blobsDir, content, DEFAULT_PDF_PREVIEW_CONFIG);
    if (result.previewJson !== null) saga.recordPreviewBlobs(result.previewJson);
    const previewStr = result.previewJson === null ? null : JSON.stringify(result.previewJson satisfies PdfPreviewJson);
    return { previewJson: previewStr, extractedText: result.extractedText, pageCount: result.pageCount as number | null, rendered: result };
  } catch (error) {
    deps.log.warn(`${prefix} PDF preview failed: %s`, message(error));
    return { previewJson: null, extractedText: null, pageCount: null, rendered: null };
  }
}

export async function uploadFileCommand(deps: FileUploadDeps, params: VfsUploadFileParams) {
  try { return await uploadFile(deps, { ...params, mimeType: resolveUploadMimeType(params.name, params.mimeType) }); }
  catch (error) { throw error instanceof CommandError ? error : new CommandError(message(error)); }
}

const SUPPORTED_EXTENSIONS = ['doc', 'docx', 'xlsx', 'xls', 'xlsb', 'ods', 'ppt', 'pptx', 'epub',
  'rtf', 'txt', 'md', 'mdx', 'markdown', 'html', 'htm', 'csv', 'json', 'xml', 'srt', 'vtt'];

async function uploadFile(deps: FileUploadDeps, params: VfsUploadFileParams): Promise<VfsUploadFileResult> {
  const { log, repos } = deps;
  const ocrConfig = loadOcrStrategyConfig(deps.settings());
  const folderIdParam = params.folderId ?? null;
  log.info('[VFS::handlers] vfs_upload_file: name=%s, mime_type=%s, folder_id=%s', params.name, params.mimeType,
    folderIdParam === null ? 'None' : `Some(${JSON.stringify(folderIdParam)})`);

  const uploadId = params.stagedUploadId ?? null;
  const localSourcePath = params.localSourcePath ?? null;
  if (!uploadId && !localSourcePath && typeof params.base64Content !== 'string') {
    throw new Error('INVALID_ARGUMENT: base64Content or stagedUploadId is required');
  }
  const staged = uploadId !== null && uploadId !== '' ? fs.takeStagedUpload(uploadId) : undefined;
  const blobsDir = deps.blobsDir();
  const mediaKind = deps.mediaKind ?? ownerMediaKind();
  const kind = mediaKind(params.mimeType, params.name);
  const isMedia = kind !== null && kind !== undefined;

  let content: Uint8Array | null = null;
  let stagedBlob: StagedBlob | null = null;
  let sha256: string;
  let size: number;

  try {
    if (staged === undefined && (localSourcePath === null || localSourcePath === '')) {
      try { content = decodeStandardBase64(params.base64Content ?? ''); }
      catch (error) { throw new Error(message(error)); }
    }

    if (!repos.attachments.isSupportedUploadType(params.name, params.mimeType)) {
      const ext = extensionOf(params.name);
      const extDisplay = ext === null ? '(无扩展名)' : `.${ext.toLowerCase()}`;
      throw new Error(new VfsError('InvalidArgument', { param: 'mime_type',
        reason: `UNSUPPORTED_FILE_TYPE: 不支持的文件类型 ${extDisplay} (文件: ${params.name}, MIME: ${params.mimeType})` }).message);
    }

    const maxSize = repos.attachments.maxUploadSizeBytes(params.mimeType);
    if (staged !== undefined && isMedia) {
      // Stream large audio/video staged uploads directly into a staged blob without buffering >2 GiB in RAM.
      stagedBlob = repos.blobs.stageStream(blobsDir, stagedFileChunks(staged), maxSize);
      sha256 = stagedBlob.hash;
      size = stagedBlob.size;
    } else if (localSourcePath !== null && localSourcePath !== '' && isMedia) {
      // Stream pre-authorized local audio/video sources directly into a staged blob without base64 or full-buffer reads.
      stagedBlob = repos.blobs.stageStream(blobsDir, localFileChunks(localSourcePath, 'local upload source'), maxSize);
      sha256 = stagedBlob.hash;
      size = stagedBlob.size;
    } else {
      if (staged !== undefined) {
        content = staged.readBounded(maxSize);
      } else if (localSourcePath !== null && localSourcePath !== '') {
        const bytes = await fs.readFileBounded(localSourcePath, maxSize);
        if (bytes.length > maxSize) {
          throw new Error(new VfsError('InvalidArgument', { param: 'base64_content',
            reason: `File too large: max ${Math.floor(maxSize / MIB)}MB, got ${mb2(bytes.length)}MB` }).message);
        }
        content = bytes;
      }
      const bytes = content!;
      if (bytes.length > maxSize) {
        throw new Error(new VfsError('InvalidArgument', { param: 'base64_content',
          reason: `File too large: max ${Math.floor(maxSize / MIB)}MB, got ${mb2(bytes.length)}MB` }).message);
      }
      sha256 = toHex(await createWebCrypto().digest('SHA-256', bytes));
      size = bytes.length;
    }
  } finally {
    staged?.dispose();
  }

  const fileType = params.fileType ?? inferFileType(params.mimeType);
  const isImage = params.mimeType.startsWith('image/');
  const blobExtension = extensionForMime(params.name, params.mimeType);

  let conn = deps.conn();
  try {
  const fileKey = fileImportKey(sha256, params.duplicateMode);
  const existing = repos.files.getBySha256(conn, fileKey);
  if (existing !== null && existing.status === 'active') {
    if (existing.blobHash) {
      if (stagedBlob !== null) {
        await repos.blobs.persistStagedBlob(conn, blobsDir, stagedBlob, blobExtension, existing.blobHash);
      } else if (content !== null) {
        await repos.blobs.persistBlob(conn, blobsDir, content, blobExtension, existing.blobHash);
      }
    }
    // Persistence is asynchronous. A concurrently replaced/deleted file must not
    // be linked to the destination under the old content hash.
    const latest = repos.files.getBySha256(conn, fileKey);
    if (latest?.id !== existing.id || latest.status !== 'active' || latest.deletedAt
      || latest.blobHash !== existing.blobHash
      || (existing.blobHash && !repos.blobs.blobExists(conn, existing.blobHash))) {
      throw new Error('CONFLICT(vfs.file.reimport)');
    }
    let placementReceipt: VfsItemPlacementReceipt | null = null;
    if (folderIdParam !== null && folderIdParam !== '') {
      placementReceipt = ensureVfsItemFolderPlacement(conn, repos, {
        itemType: 'file',
        itemId: existing.id,
        targetFolderId: folderIdParam,
        spaceId: params.spaceId ?? null,
      });
    }
    log.info('[VFS::handlers] File reused: %s', existing.id);
    let reusedFile = repairReusedUploadMime(conn, repos, latest, params.mimeType);
    const reusedPdf = reusedFile.mimeType === 'application/pdf' || reusedFile.fileName.toLowerCase().endsWith('.pdf');
    const reusedImage = reusedFile.mimeType?.startsWith('image/') ?? false;
    try { await recoverReusedUploadUnits(deps, reusedFile, reusedPdf); }
    catch (error) { log.warn('[VFS::handlers] Failed to recover file units for %s: %s', existing.id, message(error)); }
    let needsProcessing = false;
    if (reusedPdf) {
      if (existing.previewJson === undefined || existing.previewJson === null) {
        needsProcessing = true;
      } else {
        needsProcessing = pdfPreviewNeedsCompression(existing.previewJson);
        if (!needsProcessing) {
          try {
            const parsed = JSON.parse(existing.previewJson) as { isTruncated?: unknown; pages?: unknown };
            if (parsed.isTruncated === true
              || (typeof existing.pageCount === 'number'
                && Array.isArray(parsed.pages)
                && parsed.pages.length < existing.pageCount)) {
              needsProcessing = true;
            }
          } catch (parseError) {
            log.debug('[VFS::handlers] Reused PDF preview_json parse skipped for %s: %s', existing.id, message(parseError));
          }
        }
      }
    } else if (reusedImage) {
      needsProcessing = imageNeedsCompression(repos, conn, blobsDir, existing.id);
    }
    if (needsProcessing && deps.pdf.getStatus(existing.id)?.stage !== 'cancelled') {
      startPipeline(deps, existing.id, reusedPdf ? 'ocr_processing' : 'image_compression',
        '[VFS::handlers] Starting media pipeline for reused file: %s (pdf=%s, image=%s)', [reusedPdf, reusedImage],
        '[VFS::handlers] Failed to start media pipeline for reused file %s: %s');
    }
    if (content !== null && SUBTITLE_EXTENSION.test(params.name) && !existing.extractedText?.trim()) {
      const text = extractSubtitle(deps, params.name, content);
      if (text !== null) {
        repos.files.backfillExtractedText(conn, existing.id, text);
        reusedFile = repos.files.getFile(conn, existing.id) ?? existing;
      }
    }
    const siblingFolders = placementReceipt === null
      ? [repos.folders.getFolderItemByItemId(conn, 'file', existing.id)?.folderId ?? null]
      : [placementReceipt.folderId, placementReceipt.canonicalFolderId];
    try { await bindSiblingSubtitle(deps, reusedFile, params.name, siblingFolders, content, isMedia); }
    catch (error) { log.warn('[VFS::handlers] Failed to attach sibling subtitle: %s', message(error)); }
    return {
      sourceId: existing.id,
      resourceHash: sha256,
      isNew: false,
      file: reusedFile,
      ...(placementReceipt === null
        ? {}
        : {
            placement: placementReceipt.placement,
            ...(placementReceipt.mountId ? { mountId: placementReceipt.mountId } : {}),
          }),
    };
  }

  const targetFolderId = folderIdParam !== null && folderIdParam !== ''
    ? folderIdParam
    : deps.attachmentConfig.getOrCreateRootFolder();
  conn = deps.conn();
  const isPdf = params.mimeType === 'application/pdf' || params.name.toLowerCase().endsWith('.pdf');
  const saga = deps.createSaga();
  const processing = ownerAttachmentProcessing(repos);
  let pagedTextPages: string[] | null = null;

  let previewJson: string | null = null;
  let hasPreviewPages = false;
  let extractedText: string | null = null;
  let pageCount: number | null = null;
  if (content !== null && isPdf) {
    log.info('[VFS::handlers] PDF detected, triggering preview render: %s', params.name);
    const rendered = await renderPreview(deps, processing, conn, blobsDir, content, saga, '[VFS::handlers]');
    ({ previewJson, extractedText, pageCount } = rendered);
    if (rendered.rendered !== null) {
      hasPreviewPages = Boolean(rendered.rendered.previewJson?.pages.length);
      log.info('[VFS::handlers] PDF preview rendered: %d pages, text_len=%d, has_preview=%s',
        rendered.rendered.pageCount, utf8ByteLength(rendered.extractedText ?? ''), previewJson !== null);
    }
  } else if (content !== null) {
    const extension = extensionOf(params.name)?.toLowerCase() ?? null;
    const isZipArchive = extension === 'zip'
      || ['application/zip', 'application/x-zip-compressed'].includes(params.mimeType.trim().toLowerCase());
    if (SUBTITLE_EXTENSION.test(params.name)) {
      extractedText = extractSubtitle(deps, params.name, content);
    } else if (isZipArchive) {
      const manifest = processing.buildZipManifest(params.name, content);
      if (manifest !== null) {
        log.info('[VFS::handlers] Built zip manifest for %s: %d chars', params.name, utf8ByteLength(manifest));
        extractedText = manifest;
      }
    } else if (extension !== null) {
      const isParseable = SUPPORTED_EXTENSIONS.includes(extension) || deps.docs().isPlainTextCodeExtension(extension);
      if (isParseable) {
        let pages: string[] | null = null;
        try { pages = await processing.extractPagedText(params.name, content); } catch { pages = null; }
        if (pages !== null && pages.length > 0) {
          const joined = pages.join('\n\n').trim();
          log.info('[VFS::handlers] Extracted paged text from %s: %d pages, %d chars', params.name, pages.length,
            utf8ByteLength(joined));
          pageCount = pages.length;
          pagedTextPages = pages;
          extractedText = joined;
        } else {
          try {
            const text = await processing.extractText(params.name, content);
            if (text !== null && text.trim() !== '') {
              log.info('[VFS::handlers] Extracted text from %s: %d chars', params.name, utf8ByteLength(text));
              extractedText = text;
            }
          } catch (error) {
            log.warn('[VFS::handlers] Failed to extract text from %s: %s', params.name, message(error));
          }
        }
      }
    }
  }

  // Every upload keeps its bytes: the previous `< 1 MiB non-image` branch
  // wrote an inline `('inline', '')` resource row and silently dropped the file
  // content, so neither read_file_bytes nor vfs_get_file_content could recover it.
  let saved: [string | null, VfsFile, boolean];
  try {
    const persistedPath = stagedBlob !== null
      ? await repos.blobs.persistStagedBlob(conn, blobsDir, stagedBlob, blobExtension)
      : await repos.blobs.persistBlob(conn, blobsDir, content!, blobExtension);
    saved = deps.withSavepoint(conn, 'vfs_upload_file_saga', () => {
      const blobHash = stagedBlob !== null
        ? repos.blobs.storeStagedBlob(conn, blobsDir, stagedBlob, params.mimeType, blobExtension, persistedPath).hash
        : repos.blobs.storeBlob(conn, blobsDir, content!, params.mimeType, blobExtension, persistedPath).hash;
      // A racing upload won the deduplication key. Do not let a late retry
      // reassign its canonical folder or publish the losing request's extracts.
      if (!existing && repos.files.getBySha256(conn, fileKey)) throw new Error('CONFLICT(vfs.file.reimport)');
      const [file, created] = repos.files.createFileWithDocDataInFolderOutcome(conn, fileKey, params.name, size, fileType,
        params.mimeType, blobHash, null, targetFolderId, previewJson, extractedText, pageCount);
      const savedFile = created ? file : repairReusedUploadMime(conn, repos, file, params.mimeType);
      return [blobHash, savedFile, created] as [string | null, VfsFile, boolean];
    });
  } catch (error) {
    log.warn('[VFS::handlers] 上传事务失败，已回滚 DB 写入，开始补偿: %s', message(error));
    saga.abort(conn, blobsDir);
    try { repos.blobs.removeUnregisteredBlobFile(conn, blobsDir, sha256); }
    catch (cleanupError) {
      log.error('[VFS::handlers] 补偿删除孤儿 blob 文件失败（内容寻址可自愈）: %s', message(cleanupError));
    }
    throw new Error(message(error));
  }
  const [blobHash, file, created] = saved;
  if (created) saga.commit();
  else {
    log.info('[VFS::handlers] 上传去重命中已有文件 %s，回退本次新增的 blob 引用', file.id);
    if (blobHash !== null) saga.recordBlobRef(blobHash);
    saga.abort(conn, blobsDir);
  }
  log.info('[VFS::handlers] File uploaded: %s (type=%s, folder=%s, has_text=%s)', file.id, fileType,
    `Some(${JSON.stringify(targetFolderId)})`, extractedText !== null);

  const ocrPagesJson = pagedTextPages === null ? null : JSON.stringify(pagedTextPages);
  // handlers.rs:2527-2538: `UPDATE files SET ocr_pages_json = ?1 WHERE id = ?2` on the same conn; updated_at untouched.
  if (created && ocrPagesJson !== null) {
    try { repos.files.setUploadOcrPagesWithConn(conn, file.id, ocrPagesJson); }
    catch (error) { log.warn('[VFS::handlers] Failed to write ocr_pages_json for %s: %s', file.id, message(error)); }
  }

  const needsImageOcr = isImage && ocrConfig.enabled && ocrConfig.ocrImages;
  const needsPdfOcr = isPdf && hasPreviewPages && ocrConfig.enabled && ocrConfig.ocrScannedPdf
    && classifyPdfContent(extractedText, ocrConfig.pdfTextThreshold, pageCount) === 'scanned';
  const needsOcr = (needsImageOcr || needsPdfOcr) && file.processingStatus !== 'cancelled';
  log.debug('[VFS::handlers] OCR config: enabled=%s, threshold=%d, images=%s, pdf=%s, needs_ocr=%s',
    ocrConfig.enabled, ocrConfig.pdfTextThreshold, ocrConfig.ocrImages, ocrConfig.ocrScannedPdf, needsOcr);

  let indexUnitsCreated = 0;
  let indexQueued = false;
  let indexError: string | null = null;
  if (file.resourceId !== undefined
    && (created || !['disabled', 'indexing'].includes(repos.indexStates.getIndexState(conn, file.resourceId)?.state ?? ''))) {
    try {
      // Restoration keeps the stored file and discards the new preview. Use
      // that same stored source for indexing, including its per-page OCR.
      const units = !created && deps.unitBuilder.syncResourceUnitsForResourceAsync
        ? await deps.unitBuilder.syncResourceUnitsForResourceAsync(file.resourceId)
        : deps.unitBuilder.syncResourceUnits({
          resourceId: file.resourceId, resourceType: 'file', data: null, ocrText: null,
          ocrPagesJson: created ? ocrPagesJson : file.ocrPagesJson,
          blobHash: file.blobHash ?? null, pageCount: file.pageCount ?? null,
          extractedText: file.extractedText ?? null, previewJson: file.previewJson ?? null,
        });
      indexUnitsCreated = units.length;
      indexQueued = true;
      log.info('[VFS::handlers] Auto-synced %d units for file %s', units.length, file.id);
    } catch (error) {
      indexError = message(error);
      log.warn('[VFS::handlers] Failed to auto-sync units for file %s: %s', file.id, indexError);
      try { repos.indexStates.markFailed(deps.conn(), file.resourceId, indexError); }
      catch (markError) {
        log.error('[VFS::handlers] Failed to mark index retry state for %s: %s (NULL state still retried by queue)',
          file.resourceId, message(markError));
      }
    }
  }

  let ocrStatus: OcrStatus | undefined;
  if (needsOcr) {
    const msg = !ocrConfig.enabled ? 'OCR 已在设置中禁用'
      : isPdf ? 'OCR 将由 Pipeline 异步处理'
        : isImage ? '图片 OCR 将由 Pipeline 处理' : '等待 OCR 处理';
    ocrStatus = {
      performed: false,
      ...(!ocrConfig.enabled ? { skipReason: 'OCR 已在设置中禁用' } : {}),
      successCount: 0, failedCount: 0, blobMissingCount: 0,
      totalPages: (pageCount ?? 0) >>> 0, allSuccess: false, message: msg,
    };
  }

  let indexStatus: IndexStatus | undefined;
  if (file.resourceId !== undefined) {
    const msg = indexError !== null ? `索引失败，已加入后台重试队列: ${indexError}`
      : indexQueued && indexUnitsCreated > 0 ? `已加入索引队列（${indexUnitsCreated} 个单元）`
        : indexQueued ? '已加入索引队列' : '未创建索引';
    indexStatus = { queued: indexQueued, unitsCreated: indexUnitsCreated, message: msg };
  }

  // An independent subtitle must not silently rewrite another file's transcript.
  try { if (params.duplicateMode !== 'independent') await bindSiblingSubtitle(deps, file, params.name, [targetFolderId], content, isMedia); }
  catch (error) { log.warn('[VFS::handlers] Failed to attach sibling subtitle: %s', message(error)); }

  if (created && isMedia) {
    deps.hooks.notify(file.id);
  }

  if ((isPdf || isImage) && file.processingStatus !== 'cancelled') {
    startPipeline(deps, file.id, isPdf ? 'ocr_processing' : 'image_compression',
      '[VFS::handlers] Starting media pipeline for file: %s (pdf=%s, image=%s)', [isPdf, isImage],
      '[VFS::handlers] Failed to start media pipeline for file %s: %s');
  }

  const out: VfsUploadFileResult = {
    file,
    sourceId: file.id,
    resourceHash: file.sha256,
    isNew: created,
    placement: 'canonical',
  };
  if (ocrStatus !== undefined) out.ocrStatus = ocrStatus;
  if (indexStatus !== undefined) out.indexStatus = indexStatus;
  return out;
  } finally {
    stagedBlob?.dispose();
  }
}

/** tokio::spawn(start_pipeline): detached, failure logged at error. */
function startPipeline(deps: Pick<FileUploadDeps, 'pdf' | 'log'>, fileId: string, stage: ProcessingStage,
  startMessage: string, flags: [boolean, boolean], failMessage: string) {
  queueMicrotask(() => {
    deps.log.info(startMessage, fileId, flags[0], flags[1]);
    deps.pdf.startPipeline(fileId, stage).catch((error: unknown) => {
      deps.log.error(failMessage, fileId, message(error));
    });
  });
}
