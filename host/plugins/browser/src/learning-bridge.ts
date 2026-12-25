// Pure api.ts cross-plugin learning-loop bridge for the next-gen agent browser:
// - saveActivePageToVfs: handle-direct visibility-cleaned Markdown + LaTeX -> VFS + vfsIndex
// - importDownloadToVfs: verified learning download (magic/ext/SHA-256) -> VFS + PDF/vector pipeline
// - Re-exports pure academic metadata parsers (`./academic-metadata.ts`) and visible Markdown
//   sanitization (`./learning-content/visible-markdown.ts`).

import { sha256HexSync } from '../../../platform/crypto/sync.ts';
import type { DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';
import type {
  PdfProcessingService, UnitBuilderService, VfsIndexingApi,
} from '../../vfs-index/api.ts';
import type {
  VfsFile, VfsReposService, VfsResourceMetadata,
} from '../../vfs-repos/api.ts';
import { fileToDstuNode } from '../../vfs/api.ts';
import {
  extractStandardAcademicMetadata,
  type MetaTagInput,
  type StandardAcademicMetadata,
} from './academic-metadata.ts';
import type { DownloadRuntime, LearningDocumentExtension } from './download-runtime.ts';
import { deriveWebpageTitle, formatWebpageFileName } from './index-webpage.ts';
import { validateWebUrlForSave } from './index-webpage-executor.ts';
import {
  formatLearningWebpageMarkdown,
  sanitizeVisibleMarkdown,
} from './learning-content/visible-markdown.ts';

export {
  MAX_ACADEMIC_FIELD_CHARS,
  extractStandardAcademicMetadata,
  resolveAssociatedAcademicPdfUrl,
} from './academic-metadata.ts';
export type {
  AcademicMetadataSourceInput,
  AcademicMetadataSourceKind,
  MetaTagInput,
  StandardAcademicMetadata,
} from './academic-metadata.ts';
export { sanitizeVisibleMarkdown } from './learning-content/visible-markdown.ts';

export const TRUST_ORIGIN_WEB_UNTRUSTED = 'web_untrusted' as const;
const MAX_SAVE_PAGE_BYTES = 4 * 1024 * 1024;

export interface ActivePageCapturePayload {
  readonly url: string;
  readonly title?: string | null;
  readonly markdown?: string | null;
  readonly html?: string | null;
  readonly metaTags?: readonly MetaTagInput[] | null;
  readonly savedAt?: string | null;
}

export interface BrowserLearningVfsDeps {
  connection(): SqlExecutor | null;
  blobsDir(): string | null;
  repos(): VfsReposService | null;
  unitBuilder(): UnitBuilderService | null;
  indexing(): VfsIndexingApi | null;
  pdfProcessing?(): PdfProcessingService | null;
  emit?(event: string, payload: unknown): void;
  log?(level: 'debug' | 'info' | 'warn' | 'error', message: string): void;
  now?(): Date;
  dnsLookup?(hostname: string): Promise<readonly string[]>;
}

export interface SaveActivePageDeps extends BrowserLearningVfsDeps {
  /** Direct handle reader for the active browser page (zero LLM copy). */
  readActivePage?(): Promise<ActivePageCapturePayload>;
}

export interface SaveActivePageInput {
  readonly url?: string;
  readonly title?: string | null;
  readonly markdown?: string | null;
  readonly html?: string | null;
  readonly metaTags?: readonly MetaTagInput[] | null;
  readonly folderId?: string | null;
  readonly savedAt?: string | null;
  /** Explicitly opt in to user-granted loopback/local study origins (default false). */
  readonly allowLoopback?: boolean;
}

export type SaveActivePageResult =
  | {
    readonly ok: true;
    readonly resourceId: string;
    readonly fileId: string;
    readonly path: string;
    readonly indexed: boolean;
    readonly disposition: 'created' | 'restored' | 'deduplicated';
    readonly unitsCreated: number;
    readonly trustOrigin: typeof TRUST_ORIGIN_WEB_UNTRUSTED;
    readonly academicMetadata: StandardAcademicMetadata | null;
  }
  | {
    readonly ok: false;
    readonly code: string;
    readonly error: string;
  };

export interface ImportDownloadDeps extends BrowserLearningVfsDeps {
  downloads: Pick<DownloadRuntime, 'readVerifiedDownloadBytes'>;
}

export interface ImportDownloadInput {
  readonly downloadId: string;
  readonly folderId?: string | null;
  readonly browserSessionId?: string;
  readonly chatSessionId?: string;
  readonly title?: string | null;
}

export type ImportDownloadResult =
  | {
    readonly ok: true;
    readonly resourceId: string;
    readonly fileId: string;
    readonly path: string;
    readonly filename: string;
    readonly extension: LearningDocumentExtension;
    readonly mimeType: string;
    readonly sha256: string;
    readonly sizeBytes: number;
    readonly indexed: boolean;
    readonly pipelineTriggered: boolean;
    readonly disposition: 'created' | 'restored' | 'deduplicated';
    readonly trustOrigin: typeof TRUST_ORIGIN_WEB_UNTRUSTED;
  }
  | {
    readonly ok: false;
    readonly code: string;
    readonly error: string;
  };

type VfsDisposition = 'created' | 'restored' | 'deduplicated';

interface ResolvedVfsHandles {
  readonly conn: SqlExecutor;
  readonly repos: VfsReposService;
  readonly blobsDir: string;
  readonly unitBuilder: UnitBuilderService;
}

interface LearningVfsCommitSpec {
  readonly tag: string;
  readonly savepointName: string;
  readonly folderId: string | null;
  readonly sha256: string;
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly fileType: string;
  readonly mimeType: string;
  readonly blobBytes: Uint8Array;
  readonly blobMimeType: string;
  readonly blobExtension: string;
  readonly extractedText: string | null;
  readonly requireNonEmptyUnits: boolean;
  readonly missingResourceError: string;
  readonly buildMetadata: () => VfsResourceMetadata;
  readonly afterCommit?: (file: VfsFile) => void;
}

type LearningVfsCommitOutcome =
  | {
    readonly ok: true;
    readonly file: VfsFile;
    readonly resourceId: string;
    readonly path: string;
    readonly indexed: boolean;
    readonly disposition: VfsDisposition;
    readonly unitsCreated: number;
  }
  | {
    readonly ok: false;
    readonly code: string;
    readonly error: string;
  };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveVfsHandles(deps: BrowserLearningVfsDeps): ResolvedVfsHandles | null {
  const conn = deps.connection();
  const repos = deps.repos();
  const blobsDir = deps.blobsDir();
  const unitBuilder = deps.unitBuilder();
  return conn === null || repos === null || blobsDir === null || unitBuilder === null
    ? null
    : { conn, repos, blobsDir, unitBuilder };
}

function extractExistingResourceMetadata(
  repos: VfsReposService,
  conn: SqlExecutor,
  resourceId: string,
  log?: BrowserLearningVfsDeps['log'],
  tag = 'learning_bridge',
): { currentObj: Record<string, unknown> | null; existingExtra: Record<string, unknown> | null } {
  const currentRes = typeof repos.resources.getResource === 'function'
    ? repos.resources.getResource(conn, resourceId)
    : null;
  const rawMeta = currentRes !== null
    ? ((currentRes as unknown as { metadataJson?: unknown; metadata?: unknown }).metadataJson
      ?? (currentRes as unknown as { metadata?: unknown }).metadata)
    : null;
  let currentObj: Record<string, unknown> | null = null;
  if (typeof rawMeta === 'string') {
    try { currentObj = JSON.parse(rawMeta) as Record<string, unknown>; }
    catch (parseErr) { log?.('debug', `[${tag}] existing metadata parse skipped: ${errorMessage(parseErr)}`); }
  } else if (rawMeta !== null && typeof rawMeta === 'object' && !Array.isArray(rawMeta)) {
    currentObj = rawMeta as Record<string, unknown>;
  }
  const existingExtra = currentObj?.extra !== null && typeof currentObj?.extra === 'object' && !Array.isArray(currentObj?.extra)
    ? (currentObj.extra as Record<string, unknown>)
    : null;
  return { currentObj, existingExtra };
}

function tryResolveZeroWriteDedupe(
  conn: SqlExecutor,
  repos: VfsReposService,
  existing: VfsFile | null,
  folderId: string | null,
  requireNonEmptyUnits: boolean,
  log?: BrowserLearningVfsDeps['log'],
  tag = 'learning_bridge',
): { resourceId: string; unitsCount: number; alreadyIndexedOrQueued: boolean } | null {
  if (existing === null || existing.status !== 'active' || existing.resourceId == null || existing.blobHash == null) {
    return null;
  }
  if (typeof repos.folders.getFolderItemByItemId === 'function') {
    const folderItem = repos.folders.getFolderItemByItemId(conn, 'file', existing.id);
    if (folderItem === null || (folderItem.folderId ?? null) !== folderId) return null;
  }
  const { existingExtra } = extractExistingResourceMetadata(repos, conn, existing.resourceId, log, tag);
  if (existingExtra?.trust_origin !== TRUST_ORIGIN_WEB_UNTRUSTED) return null;

  let unitsCount = 0;
  if (typeof repos.embeddingUnits?.getByResource === 'function') {
    unitsCount = repos.embeddingUnits.getByResource(conn, existing.resourceId).length;
    if (requireNonEmptyUnits && unitsCount === 0) return null;
  }
  let alreadyIndexedOrQueued = false;
  if (typeof repos.indexStates?.getIndexState === 'function') {
    const idxState = repos.indexStates.getIndexState(conn, existing.resourceId);
    alreadyIndexedOrQueued = idxState !== null
      && (idxState.state === 'indexed' || idxState.state === 'indexing' || idxState.state === 'pending');
  }
  return { resourceId: existing.resourceId, unitsCount, alreadyIndexedOrQueued };
}

function runAtomicVfsWrite<T>(
  conn: SqlExecutor,
  savepointName: string,
  work: (txConn: SqlExecutor) => T,
  log?: BrowserLearningVfsDeps['log'],
  tag = 'learning_bridge',
): T {
  const handle = conn as Partial<DatabaseHandle>;
  if (typeof handle.transaction === 'function' && conn.inTransaction !== true) {
    return handle.transaction(tx => work(tx), { behavior: 'immediate' });
  }
  if (typeof conn.exec === 'function') {
    conn.exec(`SAVEPOINT ${savepointName}`);
    try {
      const result = work(conn);
      conn.exec(`RELEASE SAVEPOINT ${savepointName}`);
      return result;
    } catch (error) {
      try { conn.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`); }
      catch (rbErr) { log?.('debug', `[${tag}] savepoint rollback failed: ${errorMessage(rbErr)}`); }
      try { conn.exec(`RELEASE SAVEPOINT ${savepointName}`); }
      catch (relErr) { log?.('debug', `[${tag}] savepoint release failed: ${errorMessage(relErr)}`); }
      throw error;
    }
  }
  return work(conn);
}

function rollbackFailedVfsWrite(
  handles: ResolvedVfsHandles,
  deps: BrowserLearningVfsDeps,
  state: {
    readonly tag: string;
    readonly hasSqlTxCapability: boolean;
    readonly blobExistedBefore: boolean;
    readonly needsBlob: boolean;
    readonly writtenBlobHash: string | null;
    readonly pendingCreatedFile: VfsFile | null;
    readonly disposition: VfsDisposition;
  },
): void {
  const { conn, repos, blobsDir } = handles;
  if (state.hasSqlTxCapability) {
    if (!state.blobExistedBefore && state.writtenBlobHash !== null && typeof repos.blobs.removeUnregisteredBlobFile === 'function') {
      try { repos.blobs.removeUnregisteredBlobFile(conn, blobsDir, state.writtenBlobHash); }
      catch (cleanupErr) { deps.log?.('warn', `[${state.tag}] orphan blob cleanup failed: ${errorMessage(cleanupErr)}`); }
    }
    return;
  }

  if (state.pendingCreatedFile !== null) {
    const fileToRollback = state.pendingCreatedFile;
    try {
      if (state.disposition === 'created') {
        if (typeof repos.files.purgeFile === 'function') {
          repos.files.purgeFile(conn, blobsDir, fileToRollback.id);
        } else {
          repos.files.deleteFile?.(conn, fileToRollback.id);
          if (state.needsBlob && state.writtenBlobHash !== null) {
            repos.blobs.decrementRef(conn, state.writtenBlobHash);
            repos.blobs.cleanupBlob(conn, blobsDir, state.writtenBlobHash);
          }
        }
      } else if (state.disposition === 'restored' && typeof repos.files.deleteFile === 'function') {
        repos.files.deleteFile(conn, fileToRollback.id);
      }
    } catch (rollbackError) {
      deps.log?.('warn', `[${state.tag}] compensating rollback failed for ${fileToRollback.id}: ${errorMessage(rollbackError)}`);
    }
    return;
  }

  if (state.needsBlob && state.writtenBlobHash !== null) {
    try {
      repos.blobs.decrementRef(conn, state.writtenBlobHash);
      repos.blobs.cleanupBlob(conn, blobsDir, state.writtenBlobHash);
    } catch (cleanupError) {
      deps.log?.('warn', `[${state.tag}] blob cleanup failed: ${errorMessage(cleanupError)}`);
    }
  }
}

function enqueueVectorIndex(
  deps: BrowserLearningVfsDeps,
  resourceId: string,
  folderId: string | null,
  tag: string,
): boolean {
  const indexing = deps.indexing();
  if (indexing === null) return false;
  try {
    indexing.markResourcePending(resourceId);
    void indexing.indexResource(resourceId, folderId).catch(error => {
      deps.log?.('warn', `[${tag}] async indexResource(${resourceId}) failed: ${errorMessage(error)}`);
    });
    return true;
  } catch (error) {
    deps.log?.('warn', `[${tag}] enqueue vector index failed: ${errorMessage(error)}`);
    return false;
  }
}

function emitDstuChange(
  deps: BrowserLearningVfsDeps,
  file: VfsFile,
  disposition: VfsDisposition,
  tag: string,
): string {
  const node = fileToDstuNode(file);
  const event = {
    type: disposition === 'created' ? 'created' : disposition === 'restored' ? 'restored' : 'updated',
    path: node.path,
    node,
  };
  if (deps.emit) {
    for (const eventName of [`dstu:change:${node.path}`, 'dstu:change']) {
      try { deps.emit(eventName, event); }
      catch (error) { deps.log?.('warn', `[${tag}] emit ${eventName} failed: ${errorMessage(error)}`); }
    }
  }
  return node.path;
}

/**
 * Shared VFS persistence pipeline for learning artifacts (saved webpages & verified downloads):
 * zero-write dedupe check -> atomic blob/file/metadata/unit commit with rollback ->
 * optional post-commit hook -> vector indexing enqueue -> `dstu:change` event emission.
 */
function commitLearningResourceToVfs(
  handles: ResolvedVfsHandles,
  deps: BrowserLearningVfsDeps,
  spec: LearningVfsCommitSpec,
): LearningVfsCommitOutcome {
  const { conn, repos, blobsDir, unitBuilder } = handles;
  const existing = repos.files.getBySha256(conn, spec.sha256);
  const fastDedupe = tryResolveZeroWriteDedupe(
    conn, repos, existing, spec.folderId, spec.requireNonEmptyUnits, deps.log, spec.tag,
  );
  if (fastDedupe !== null && existing !== null) {
    const indexed = fastDedupe.alreadyIndexedOrQueued
      ? deps.indexing() !== null
      : enqueueVectorIndex(deps, fastDedupe.resourceId, spec.folderId, spec.tag);
    return {
      ok: true,
      file: existing,
      resourceId: fastDedupe.resourceId,
      path: fileToDstuNode(existing).path,
      indexed,
      disposition: 'deduplicated',
      unitsCreated: fastDedupe.unitsCount,
    };
  }

  const disposition: VfsDisposition = existing === null
    ? 'created'
    : existing.status === 'active' ? 'deduplicated' : 'restored';
  const needsBlob = existing === null || existing.blobHash === null;
  const blobExistedBefore = typeof repos.blobs.blobExists === 'function'
    ? repos.blobs.blobExists(conn, spec.sha256)
    : !needsBlob;
  const metadata = spec.buildMetadata();

  let writtenBlobHash: string | null = null;
  let pendingCreatedFile: VfsFile | null = null;
  const hasSqlTxCapability = (typeof (conn as Partial<DatabaseHandle>).transaction === 'function' && conn.inTransaction !== true)
    || typeof conn.exec === 'function';

  let committed: { file: VfsFile; resourceId: string; unitsCreated: number };
  try {
    committed = runAtomicVfsWrite(conn, spec.savepointName, txConn => {
      let blobHash = existing?.blobHash ?? null;
      if (needsBlob) {
        const blob = repos.blobs.storeBlob(txConn, blobsDir, spec.blobBytes, spec.blobMimeType, spec.blobExtension);
        blobHash = blob.hash;
        writtenBlobHash = blob.hash;
      }

      const [created] = repos.files.createFileWithDocDataInFolderOutcome(
        txConn, spec.sha256, spec.fileName, spec.sizeBytes, spec.fileType, spec.mimeType,
        blobHash, null, spec.folderId, null, spec.extractedText, null,
      );
      pendingCreatedFile = created;

      const resourceId = created.resourceId ?? null;
      if (resourceId === null) throw new Error(spec.missingResourceError);

      if (disposition !== 'deduplicated') {
        repos.resources.updateResourceMetadataWithConn(txConn, resourceId, JSON.stringify(metadata), Date.now());
      } else {
        const { currentObj, existingExtra } = extractExistingResourceMetadata(
          repos, txConn, resourceId, deps.log, spec.tag,
        );
        if (existingExtra?.trust_origin !== TRUST_ORIGIN_WEB_UNTRUSTED) {
          const merged = {
            ...(currentObj ?? metadata),
            extra: { ...(existingExtra ?? {}), ...((metadata.extra ?? {}) as Record<string, unknown>) },
          };
          repos.resources.updateResourceMetadataWithConn(txConn, resourceId, JSON.stringify(merged), Date.now());
        }
      }

      const units = unitBuilder.syncResourceUnits({
        resourceId, resourceType: 'file', data: null, ocrText: null, ocrPagesJson: null,
        blobHash, pageCount: null, extractedText: spec.extractedText, previewJson: null,
      });
      return { file: created, resourceId, unitsCreated: units.length };
    }, deps.log, spec.tag);
  } catch (error) {
    deps.log?.('warn', `[${spec.tag}] atomic VFS write failed, rolling back: ${errorMessage(error)}`);
    rollbackFailedVfsWrite(handles, deps, {
      tag: spec.tag, hasSqlTxCapability, blobExistedBefore, needsBlob,
      writtenBlobHash, pendingCreatedFile, disposition,
    });
    return { ok: false, code: 'VFS_WRITE_FAILED', error: errorMessage(error) };
  }

  spec.afterCommit?.(committed.file);
  const indexed = enqueueVectorIndex(deps, committed.resourceId, spec.folderId, spec.tag);
  const path = emitDstuChange(deps, committed.file, disposition, spec.tag);
  return {
    ok: true,
    file: committed.file,
    resourceId: committed.resourceId,
    path,
    indexed,
    disposition,
    unitsCreated: committed.unitsCreated,
  };
}

/**
 * Handle-direct bridge: writes the active page's computed-style visibility-cleaned
 * Markdown (preserving LaTeX & code blocks) + `trust_origin: 'web_untrusted'`
 * directly into the current study space VFS and enqueues `vfsIndex` vectorization.
 */
export async function saveActivePageToVfs(
  deps: SaveActivePageDeps,
  input: SaveActivePageInput = {},
): Promise<SaveActivePageResult> {
  const handles = resolveVfsHandles(deps);
  if (handles === null) {
    return { ok: false, code: 'DEPENDENCY_UNAVAILABLE', error: 'VFS dependencies are unavailable.' };
  }

  let capture: ActivePageCapturePayload | null = null;
  if (input.url === undefined || (input.markdown === undefined && input.html === undefined)) {
    if (!deps.readActivePage) {
      return { ok: false, code: 'ACTIVE_PAGE_UNAVAILABLE', error: 'No active page handle or page content was provided.' };
    }
    try { capture = await deps.readActivePage(); }
    catch (error) {
      return { ok: false, code: 'ACTIVE_PAGE_READ_FAILED', error: `Failed to read active page: ${errorMessage(error)}` };
    }
  }

  const url = (input.url ?? capture?.url ?? '').trim();
  if (url === '') return { ok: false, code: 'INVALID_ARGUMENT', error: 'Active page URL is empty.' };

  if (input.allowLoopback !== true) {
    try { await validateWebUrlForSave(url, deps.dnsLookup); }
    catch (error) {
      return { ok: false, code: 'URL_BLOCKED', error: typeof error === 'string' ? error : errorMessage(error) };
    }
  } else {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, code: 'INVALID_ARGUMENT', error: 'URL must use http or https.' };
      }
    } catch (error) {
      return { ok: false, code: 'INVALID_ARGUMENT', error: errorMessage(error) };
    }
  }

  const html = input.html ?? capture?.html ?? null;
  const rawMarkdown = input.markdown ?? capture?.markdown ?? null;
  const visibleContent = sanitizeVisibleMarkdown({ html, markdown: rawMarkdown });
  if (visibleContent === '') {
    return { ok: false, code: 'EMPTY_CONTENT', error: 'No visible page content remained after sanitization.' };
  }

  const metaTags = input.metaTags ?? capture?.metaTags ?? null;
  const fallbackTitle = (input.title ?? capture?.title ?? '').trim() || null;
  const parsedAcademic = extractStandardAcademicMetadata({ html, metaTags, url, fallbackTitle });
  const academicMetadata = parsedAcademic.sources.length > 0 ? parsedAcademic : null;

  const titleCandidate = (input.title ?? capture?.title ?? academicMetadata?.title ?? '').trim();
  const title = titleCandidate !== '' ? titleCandidate : deriveWebpageTitle(url);
  const savedAt = input.savedAt ?? capture?.savedAt ?? (deps.now?.() ?? new Date()).toISOString();
  const folderId = input.folderId ?? null;
  if (folderId !== null && !handles.repos.folders.folderExists(handles.conn, folderId)) {
    return { ok: false, code: 'FOLDER_NOT_FOUND', error: `Folder '${folderId}' was not found.` };
  }

  const markdown = formatLearningWebpageMarkdown(title, url, visibleContent, TRUST_ORIGIN_WEB_UNTRUSTED);
  const markdownBytes = new TextEncoder().encode(markdown);
  const byteLength = markdownBytes.byteLength;
  if (byteLength > MAX_SAVE_PAGE_BYTES) {
    return { ok: false, code: 'CONTENT_TOO_LARGE', error: `Archived Markdown exceeds ${MAX_SAVE_PAGE_BYTES} bytes.` };
  }

  const outcome = commitLearningResourceToVfs(handles, deps, {
    tag: 'browser_save_page',
    savepointName: 'browser_save_page_tx',
    folderId,
    sha256: sha256HexSync(markdownBytes),
    fileName: formatWebpageFileName(title),
    sizeBytes: byteLength,
    fileType: 'document',
    mimeType: 'text/markdown',
    blobBytes: markdownBytes,
    blobMimeType: 'text/markdown; charset=utf-8',
    blobExtension: 'md',
    extractedText: markdown,
    requireNonEmptyUnits: true,
    missingResourceError: 'Saved file has no VFS resource ID.',
    buildMetadata: () => ({
      name: title,
      title,
      mimeType: 'text/markdown',
      size: byteLength,
      source: url,
      extra: {
        sourceUrl: url,
        savedAt,
        archivedBy: 'browser_save_page',
        trust_origin: TRUST_ORIGIN_WEB_UNTRUSTED,
        ...(academicMetadata !== null ? {
          doi: academicMetadata.doi,
          bibtex: academicMetadata.bibtex,
          ...(academicMetadata.pdfUrl !== null ? { pdfUrl: academicMetadata.pdfUrl } : {}),
        } : {}),
      },
    }),
  });
  if (!outcome.ok) return outcome;

  return {
    ok: true,
    resourceId: outcome.resourceId,
    fileId: outcome.file.id,
    path: outcome.path,
    indexed: outcome.indexed,
    disposition: outcome.disposition,
    unitsCreated: outcome.unitsCreated,
    trustOrigin: TRUST_ORIGIN_WEB_UNTRUSTED,
    academicMetadata,
  };
}

/**
 * Verifies a browser download by `downloadId` (extension allowlist, magic bytes,
 * executable rejection, SHA-256 checksum), imports it into VFS with
 * `trust_origin: 'web_untrusted'`, and triggers PDF parsing / `vfsIndex` vectorization.
 */
export async function importDownloadToVfs(
  deps: ImportDownloadDeps,
  input: ImportDownloadInput,
): Promise<ImportDownloadResult> {
  const handles = resolveVfsHandles(deps);
  if (handles === null) {
    return { ok: false, code: 'DEPENDENCY_UNAVAILABLE', error: 'VFS dependencies are unavailable.' };
  }

  const folderId = input.folderId ?? null;
  if (folderId !== null && !handles.repos.folders.folderExists(handles.conn, folderId)) {
    return { ok: false, code: 'FOLDER_NOT_FOUND', error: `Folder '${folderId}' was not found.` };
  }

  const verified = await deps.downloads.readVerifiedDownloadBytes(input.downloadId, {
    browserSessionId: input.browserSessionId,
    chatSessionId: input.chatSessionId,
  });
  if (!verified.ok) return { ok: false, code: verified.code, error: verified.error };

  const isUtf8TextDoc = verified.extension === '.md' || verified.extension === '.csv' || verified.extension === '.ipynb';
  const extractedText = isUtf8TextDoc ? new TextDecoder('utf-8').decode(verified.bytes) : null;

  let pipelineTriggered = false;
  const outcome = commitLearningResourceToVfs(handles, deps, {
    tag: 'browser_import_download',
    savepointName: 'browser_import_download_tx',
    folderId,
    sha256: verified.sha256,
    fileName: verified.filename,
    sizeBytes: verified.sizeBytes,
    fileType: verified.fileType,
    mimeType: verified.mimeType,
    blobBytes: verified.bytes,
    blobMimeType: verified.mimeType,
    blobExtension: verified.extension.slice(1),
    extractedText,
    requireNonEmptyUnits: extractedText !== null && extractedText.trim() !== '',
    missingResourceError: 'Imported file has no VFS resource ID.',
    buildMetadata: () => ({
      name: verified.filename,
      title: (input.title ?? '').trim() || verified.filename,
      mimeType: verified.mimeType,
      size: verified.sizeBytes,
      source: verified.url,
      extra: {
        sourceUrl: verified.url,
        downloadId: verified.downloadId,
        sha256: verified.sha256,
        savedAt: (deps.now?.() ?? new Date()).toISOString(),
        archivedBy: 'browser_import_download',
        trust_origin: TRUST_ORIGIN_WEB_UNTRUSTED,
      },
    }),
    afterCommit: file => {
      if (verified.extension !== '.pdf') return;
      const pdfProcessing = deps.pdfProcessing?.() ?? null;
      if (pdfProcessing === null) return;
      pipelineTriggered = true;
      void pdfProcessing.startPipeline(file.id).catch(error => {
        deps.log?.('warn', `[browser_import_download] pdf startPipeline(${file.id}) failed: ${errorMessage(error)}`);
      });
    },
  });
  if (!outcome.ok) return outcome;

  return {
    ok: true,
    resourceId: outcome.resourceId,
    fileId: outcome.file.id,
    path: outcome.path,
    filename: verified.filename,
    extension: verified.extension,
    mimeType: verified.mimeType,
    sha256: verified.sha256,
    sizeBytes: verified.sizeBytes,
    indexed: outcome.indexed,
    pipelineTriggered,
    disposition: outcome.disposition,
    trustOrigin: TRUST_ORIGIN_WEB_UNTRUSTED,
  };
}
