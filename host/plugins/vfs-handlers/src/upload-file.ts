import type { Context } from '@deepseek-ai/cordis';
import type { VfsUploadFileParams } from '../../../../contracts/ipc/generated/L13-vfs-api.ts';
import type { SettingsStore } from '../../../platform/settings/api.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import { basename } from '../../../platform/util/path.ts';
import { rustTrim } from '../../../platform/util/portable.ts';
import { VfsError } from '../../vfs/portable.ts';
import { VfsRepositoryError, type BlobRepository, type FileRepository, type PdfPreviewJson, type VfsFile } from '../../vfs-repos/api.ts';
import { withUploadSavepoint } from '../repository/upload-savepoint.ts';
import { parsePreview } from './pdf-preview.ts';

interface UploadSaveDeps {
  readonly files: FileRepository;
  readonly blobs: BlobRepository;
  readonly log: Context['logger'];
}

function messageOf(error: unknown): string {
  if (error instanceof VfsError) return error.toString();
  return error instanceof Error ? error.message : String(error);
}

/** handlers.rs:2047-2105 `OcrStrategyConfig::load_from_db`; read errors keep the default. */
export function loadOcrStrategy(settings: SettingsStore) {
  const config = { enabled: true, skipForMultimodal: false, pdfTextThreshold: 100n, ocrImages: true, ocrScannedPdf: true };
  const read = (key: string): string | null => {
    try { return settings.get(key); } catch { return null; } // Rust `if let Ok(Some(v))`.
  };
  const flag = (key: string): boolean | null => {
    const value = read(key);
    return value === null ? null : value.toLowerCase() === 'true';
  };
  config.enabled = flag('ocr.enabled') ?? config.enabled;
  config.skipForMultimodal = flag('ocr.skip_for_multimodal') ?? config.skipForMultimodal;
  const threshold = read('ocr.pdf_text_threshold');
  // Rust `v.parse::<usize>()`: optional '+', ASCII digits only.
  if (threshold !== null && /^\+?[0-9]+(?![\s\S])/.test(threshold)) {
    const parsed = BigInt(threshold);
    if (parsed <= 0xffff_ffff_ffff_ffffn) config.pdfTextThreshold = parsed;
  }
  config.ocrImages = flag('ocr.images') ?? config.ocrImages;
  config.ocrScannedPdf = flag('ocr.scanned_pdf') ?? config.ocrScannedPdf;
  return config;
}

/** `std::path::Path::extension` on the final `/`-separated component. */
function pathExtension(name: string): string | null {
  const file = basename(name);
  if (file === '' || file === '..') return null;
  const dot = file.lastIndexOf('.');
  if (dot <= 0) return null;
  return file.slice(dot + 1);
}

/**
 * Blob extension for `storeBlob`. Content-addressed blobs stored as
 * `<sha256>.bin` made the streaming protocols infer `application/octet-stream`
 * (and `pdfstream://` reject PDFs by extension); keep the real extension when
 * the upload has one, otherwise map the MIME type.
 */
function extensionForMime(name: string, mimeType: string): string | null {
  const fromName = pathExtension(name);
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
    case 'application/zip':
    case 'application/x-zip-compressed': return 'zip';
    case 'application/x-rar-compressed':
    case 'application/vnd.rar': return 'rar';
    case 'application/x-7z-compressed': return '7z';
    default: return null;
  }
}

/** handlers.rs:192-207. */
export function pdfPreviewNeedsCompression(previewJson: string): boolean {
  let preview: ReturnType<typeof parsePreview>;
  try { preview = parsePreview(previewJson, false); } catch { return false; }
  return preview.pages.some(page => {
    const hash = 'compressedBlobHash' in page ? page.compressedBlobHash : null;
    return typeof hash !== 'string' || rustTrim(hash) === '';
  });
}

/** upload_saga.rs:100-200 compensation ledger. */
export class UploadSaga {
  private refs: string[] = [];
  private committed = false;
  private readonly deps: Pick<UploadSaveDeps, 'blobs' | 'log'>;
  constructor(deps: Pick<UploadSaveDeps, 'blobs' | 'log'>) { this.deps = deps; }
  recordBlobRef(hash: string): void { this.refs.push(hash); }
  recordPreviewBlobs(preview: PdfPreviewJson): void {
    for (const page of preview.pages) {
      this.recordBlobRef(page.blobHash);
      if (page.compressedBlobHash !== undefined && page.compressedBlobHash !== page.blobHash) {
        this.recordBlobRef(page.compressedBlobHash);
      }
    }
  }
  commit(): void { this.committed = true; this.refs = []; }
  abort(conn: DatabaseHandle, blobsDir: string): void {
    if (this.committed) return;
    const refs = this.refs;
    this.refs = [];
    if (refs.length === 0) return;
    this.deps.log.info('[VFS::UploadSaga] Aborting upload, compensating %d blob ref(s)', refs.length);
    for (const hash of [...refs].reverse()) {
      const short = hash.slice(0, 16);
      try {
        this.deps.blobs.decrementRef(conn, hash);
      } catch (error) {
        if (error instanceof VfsRepositoryError && error.code === 'VFS_NOT_FOUND') {
          this.deps.log.debug('[VFS::UploadSaga] Blob %s already gone during compensation', short);
        } else {
          this.deps.log.warn('[VFS::UploadSaga] Failed to decrement blob %s during compensation: %s (left to background sweep)', short, messageOf(error));
        }
        continue;
      }
      try {
        this.deps.blobs.cleanupBlob(conn, blobsDir, hash);
      } catch (error) {
        this.deps.log.warn('[VFS::UploadSaga] Failed to cleanup blob %s during compensation: %s (left to background sweep)', short, messageOf(error));
      }
    }
  }
}

/** handlers.rs:2425-2499. All writes use the caller's single connection. */
export function saveUploadedFile(deps: UploadSaveDeps,
  conn: DatabaseHandle, blobsDir: string, input: {
    params: VfsUploadFileParams; content: Uint8Array; sha256: string; fileType: string;
    targetFolderId: string; previewJson: string | null; extractedText: string | null; pageCount: number | null;
  }, saga: UploadSaga): { file: VfsFile; created: boolean } {
  const { params, content, sha256, fileType, targetFolderId, previewJson, extractedText, pageCount } = input;
  // Every upload keeps its bytes. The old `< 1 MiB non-image` branch wrote an
  // inline `('inline', '')` resource row and dropped the content, so neither
  // read_file_bytes nor vfs_get_file_content could recover the file.
  const blobExtension = extensionForMime(params.name, params.mimeType);
  let blobHash: string | null;
  let file: VfsFile;
  let created: boolean;
  try {
    ({ blobHash, file, created } = withUploadSavepoint(conn, deps.log, () => {
      const hash = deps.blobs.storeBlob(conn, blobsDir, content, params.mimeType, blobExtension).hash;
      const [row, isCreated] = deps.files.createFileWithDocDataInFolderOutcome(conn, sha256, params.name, content.length,
        fileType, params.mimeType, hash, null, targetFolderId, previewJson, extractedText, pageCount);
      return { blobHash: hash, file: row, created: isCreated };
    }));
  } catch (error) {
    deps.log.warn('[VFS::handlers] 上传事务失败，已回滚 DB 写入，开始补偿: %s', messageOf(error));
    saga.abort(conn, blobsDir);
    try { deps.blobs.removeUnregisteredBlobFile(conn, blobsDir, sha256); }
    catch (cleanup) { deps.log.error('[VFS::handlers] 补偿删除孤儿 blob 文件失败（内容寻址可自愈）: %s', messageOf(cleanup)); }
    throw error;
  }

  if (created) {
    saga.commit();
  } else {
    deps.log.info('[VFS::handlers] 上传去重命中已有文件 %s，回退本次新增的 blob 引用', file.id);
    if (blobHash !== null) saga.recordBlobRef(blobHash);
    saga.abort(conn, blobsDir);
  }
  return { file, created };
}
