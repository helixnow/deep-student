// Port of browser/service.rs DownloadRuntime and its transitions:
// on_download_requested (:1316), on_download_finished (:1445),
// finish_download_hash (:1514), list_downloads / list_task_downloads.

import { sha256HexSync } from '../../../platform/crypto/sync.ts';
import { extname, isAbsolute, normalize, resolve, sep } from '../../../platform/util/path.ts';
import type { BrowserDownloadObservation } from '../../../../contracts/ipc/generated/L19-mcp-browser.ts';
import type { BrowserSession } from './session.ts';
import { formatTimestamp, nowTimestamp } from './time.ts';
import {
  downloadOwnerForSession, hashDownloadFileBounded, releaseTaskDownloadReservation,
  sanitizeDownloadFilename, taskDownloadBudgetAvailable, MAX_BROWSER_DOWNLOAD_BYTES,
  MAX_DOWNLOAD_OBSERVATIONS, type DownloadHashResult,
} from './service.ts';
import {
  TaskObjectHandleBuilder, derivedEdge, hashTransformParams, managedLocator, withParamsHash,
  type TaskObjectHandle,
} from '../../agent-skills/api.ts';

const DOWNLOAD_ARTIFACT_DIR = 'browser-downloads';
export const USER_DOWNLOAD_OWNER = '__browser_user__';

/** Native receipt identity correlates callbacks, never authorizes a file read. */
export interface DownloadSource {
  guid?: string;
  browserSessionId?: string;
}

export const LEARNING_DOCUMENT_EXTENSIONS = [
  '.pdf', '.epub', '.docx', '.pptx', '.md', '.csv', '.ipynb',
] as const;

export type LearningDocumentExtension = (typeof LEARNING_DOCUMENT_EXTENSIONS)[number];

export const BLOCKED_EXECUTABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.exe', '.dmg', '.pkg', '.msi', '.msp', '.msix', '.appx',
  '.bat', '.cmd', '.ps1', '.psm1', '.psd1', '.sh', '.bash', '.zsh', '.csh', '.ksh', '.fish',
  '.dll', '.sys', '.drv', '.ocx', '.cpl', '.so', '.dylib', '.app', '.com', '.scr',
  '.vbs', '.vbe', '.js', '.jse', '.mjs', '.cjs', '.wsf', '.wsh', '.jar', '.jnlp',
  '.py', '.pyc', '.pyo', '.pyw', '.rb', '.pl', '.php',
  '.crx', '.xpi', '.wasm', '.apk', '.ipa', '.deb', '.rpm', '.appimage', '.run',
  '.command', '.workflow', '.action', '.applescript', '.scpt',
  '.html', '.htm', '.xhtml', '.shtml', '.mhtml', '.svg', '.hta', '.chm', '.hlp',
  '.lnk', '.url', '.desktop', '.webloc', '.reg', '.inf', '.pif', '.scf', '.gadget',
  '.iso', '.img', '.vhd', '.vhdx',
]);

const LEARNING_EXTENSION_META: Readonly<Record<LearningDocumentExtension, {
  mimeType: string;
  fileType: 'pdf' | 'document';
}>> = {
  '.pdf': { mimeType: 'application/pdf', fileType: 'pdf' },
  '.epub': { mimeType: 'application/epub+zip', fileType: 'document' },
  '.docx': {
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    fileType: 'document',
  },
  '.pptx': {
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    fileType: 'document',
  },
  '.md': { mimeType: 'text/markdown', fileType: 'document' },
  '.csv': { mimeType: 'text/csv', fileType: 'document' },
  '.ipynb': { mimeType: 'application/x-ipynb+json', fileType: 'document' },
};

export interface SafeLearningDownloadEntry {
  readonly downloadId: string;
  readonly browserSessionId: string;
  readonly chatSessionId: string;
  readonly url: string;
  readonly filename: string;
  readonly extension: LearningDocumentExtension;
  readonly mimeType: string;
  readonly fileType: 'pdf' | 'document';
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly finishedAt: string | null;
}

export type LearningDocumentValidationResult =
  | {
    readonly ok: true;
    readonly extension: LearningDocumentExtension;
    readonly mimeType: string;
    readonly fileType: 'pdf' | 'document';
    readonly sha256: string;
    readonly sizeBytes: number;
  }
  | {
    readonly ok: false;
    readonly code:
      | 'BLOCKED_EXECUTABLE'
      | 'UNSUPPORTED_EXTENSION'
      | 'INVALID_MAGIC_BYTES'
      | 'SHA256_MISMATCH'
      | 'EMPTY_FILE'
      | 'SIZE_EXCEEDED';
    readonly error: string;
  };

export type VerifiedLearningDownloadReadResult =
  | {
    readonly ok: true;
    readonly downloadId: string;
    readonly browserSessionId: string;
    readonly chatSessionId: string;
    readonly url: string;
    readonly filename: string;
    readonly extension: LearningDocumentExtension;
    readonly mimeType: string;
    readonly fileType: 'pdf' | 'document';
    readonly sha256: string;
    readonly sizeBytes: number;
    readonly bytes: Uint8Array;
  }
  | {
    readonly ok: false;
    readonly code:
      | 'DOWNLOAD_NOT_FOUND'
      | 'DOWNLOAD_NOT_COMPLETED'
      | 'DOWNLOAD_OWNER_MISMATCH'
      | 'DOWNLOAD_PATH_UNAVAILABLE'
      | 'DOWNLOAD_SYMLINK_BLOCKED'
      | 'DOWNLOAD_READ_FAILED'
      | 'BLOCKED_EXECUTABLE'
      | 'UNSUPPORTED_EXTENSION'
      | 'INVALID_MAGIC_BYTES'
      | 'SHA256_MISMATCH'
      | 'EMPTY_FILE'
      | 'SIZE_EXCEEDED';
    readonly error: string;
  };

function normalizedExtension(filename: string): string {
  const cleaned = filename.trim().replace(/[. ]+$/g, '');
  return extname(cleaned).toLowerCase();
}

export function isBlockedExecutableFilename(filename: string): boolean {
  const ext = normalizedExtension(filename);
  return ext !== '' && BLOCKED_EXECUTABLE_EXTENSIONS.has(ext);
}

export function getLearningDocumentExtension(filename: string): LearningDocumentExtension | null {
  const ext = normalizedExtension(filename);
  return (LEARNING_DOCUMENT_EXTENSIONS as readonly string[]).includes(ext)
    ? (ext as LearningDocumentExtension)
    : null;
}

export function isAllowedLearningDocumentExtension(filename: string): boolean {
  return getLearningDocumentExtension(filename) !== null;
}

function startsWithBytes(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

export function hasExecutableMagicBytes(bytes: Uint8Array): boolean {
  return startsWithBytes(bytes, [0x4d, 0x5a]) // PE / MZ
    || startsWithBytes(bytes, [0x7f, 0x45, 0x4c, 0x46]) // ELF
    || startsWithBytes(bytes, [0xfe, 0xed, 0xfa, 0xce]) // Mach-O 32 BE
    || startsWithBytes(bytes, [0xfe, 0xed, 0xfa, 0xcf]) // Mach-O 64 BE
    || startsWithBytes(bytes, [0xce, 0xfa, 0xed, 0xfe]) // Mach-O 32 LE
    || startsWithBytes(bytes, [0xcf, 0xfa, 0xed, 0xfe]) // Mach-O 64 LE
    || startsWithBytes(bytes, [0xca, 0xfe, 0xba, 0xbe]) // Mach-O universal / Java class
    || startsWithBytes(bytes, [0x00, 0x61, 0x73, 0x6d]) // WebAssembly \0asm
    || startsWithBytes(bytes, [0x23, 0x21]); // Shebang #!
}

function isZipArchiveMagic(bytes: Uint8Array): boolean {
  return startsWithBytes(bytes, [0x50, 0x4b, 0x03, 0x04])
    || startsWithBytes(bytes, [0x50, 0x4b, 0x05, 0x06])
    || startsWithBytes(bytes, [0x50, 0x4b, 0x07, 0x08]);
}

function isValidUtf8Text(bytes: Uint8Array): string | null {
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] === 0x00) return null;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function validateLearningDocumentBytes(
  filename: string,
  bytes: Uint8Array,
  expectedSha256?: string | null,
): LearningDocumentValidationResult {
  if (isBlockedExecutableFilename(filename)) {
    return {
      ok: false,
      code: 'BLOCKED_EXECUTABLE',
      error: `Blocked executable or script file '${filename}'.`,
    };
  }
  const extension = getLearningDocumentExtension(filename);
  if (extension === null) {
    return {
      ok: false,
      code: 'UNSUPPORTED_EXTENSION',
      error: `File '${filename}' is not in the safe learning document allowlist (${LEARNING_DOCUMENT_EXTENSIONS.join(', ')}).`,
    };
  }
  if (bytes.byteLength === 0) {
    return { ok: false, code: 'EMPTY_FILE', error: `File '${filename}' is empty.` };
  }
  if (bytes.byteLength > MAX_BROWSER_DOWNLOAD_BYTES) {
    return {
      ok: false,
      code: 'SIZE_EXCEEDED',
      error: `File '${filename}' exceeds the ${MAX_BROWSER_DOWNLOAD_BYTES}-byte download limit.`,
    };
  }
  if (hasExecutableMagicBytes(bytes)) {
    return {
      ok: false,
      code: 'BLOCKED_EXECUTABLE',
      error: `File '${filename}' contains an executable or script magic signature.`,
    };
  }

  switch (extension) {
    case '.pdf': {
      if (!startsWithBytes(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
        return {
          ok: false,
          code: 'INVALID_MAGIC_BYTES',
          error: `File '${filename}' does not start with a valid %PDF- signature.`,
        };
      }
      break;
    }
    case '.epub':
    case '.docx':
    case '.pptx': {
      if (!isZipArchiveMagic(bytes)) {
        return {
          ok: false,
          code: 'INVALID_MAGIC_BYTES',
          error: `File '${filename}' does not have a valid ZIP container signature for ${extension}.`,
        };
      }
      break;
    }
    case '.md':
    case '.csv': {
      if (isValidUtf8Text(bytes) === null) {
        return {
          ok: false,
          code: 'INVALID_MAGIC_BYTES',
          error: `File '${filename}' is not valid UTF-8 text.`,
        };
      }
      break;
    }
    case '.ipynb': {
      const text = isValidUtf8Text(bytes);
      if (text === null) {
        return {
          ok: false,
          code: 'INVALID_MAGIC_BYTES',
          error: `File '${filename}' is not valid UTF-8 JSON.`,
        };
      }
      try {
        const parsed = JSON.parse(text) as unknown;
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)
          || !Array.isArray((parsed as Record<string, unknown>).cells)) {
          return {
            ok: false,
            code: 'INVALID_MAGIC_BYTES',
            error: `File '${filename}' is not a valid Jupyter notebook JSON document.`,
          };
        }
      } catch {
        return {
          ok: false,
          code: 'INVALID_MAGIC_BYTES',
          error: `File '${filename}' is not valid JSON.`,
        };
      }
      break;
    }
  }

  const sha256 = sha256HexSync(bytes);
  if (expectedSha256 !== undefined && expectedSha256 !== null && sha256 !== expectedSha256.toLowerCase()) {
    return {
      ok: false,
      code: 'SHA256_MISMATCH',
      error: `SHA-256 checksum mismatch for '${filename}'.`,
    };
  }
  const meta = LEARNING_EXTENSION_META[extension];
  return {
    ok: true,
    extension,
    mimeType: meta.mimeType,
    fileType: meta.fileType,
    sha256,
    sizeBytes: bytes.byteLength,
  };
}

/**
 * Physical isolation guard between browser download quarantine directories and
 * upload allowlists: returns true if `candidatePath` resides inside any tracked
 * download directory or contains the `browser-downloads` quarantine segment.
 */
function normalizePathSafe(target: string): string {
  const normalized = normalize(target);
  return isAbsolute(normalized) ? resolve(normalized) : normalized;
}

export function isPathInsideDownloadQuarantine(
  candidatePath: string,
  trackedDownloadDirs: readonly string[] = [],
): boolean {
  if (candidatePath.trim() === '') return false;
  const resolvedCandidate = normalizePathSafe(candidatePath);
  const segments = resolvedCandidate.split(/[\\/]+/).map(part => part.toLowerCase());
  if (segments.includes(DOWNLOAD_ARTIFACT_DIR)) return true;
  for (const dir of trackedDownloadDirs) {
    const resolvedDir = normalizePathSafe(dir);
    if (resolvedCandidate === resolvedDir || resolvedCandidate.startsWith(`${resolvedDir}${sep}`)) {
      return true;
    }
  }
  return false;
}

export interface DownloadFileStat {
  readonly isFile: boolean;
  readonly isSymbolicLink: boolean;
  readonly size: number;
}

export interface DownloadRuntimeOptions {
  /** Artifact root resolver (chat runtime). Downloads stay user-owned while null. */
  artifactRoot: ((chatSessionId: string) => Promise<string>) | null;
  now: () => Date;
  logWarn: (message: string) => void;
  /** `create_dir_all`; throws like the Rust `io::Error`. */
  createDirAll: (path: string) => void;
  /** `remove_file`; throws like the Rust `io::Error`. */
  removeFile: (path: string) => void;
  /** Optional portable file stat port (e.g. `ctx.files` / desktop fs adapter). */
  statFile?: (path: string) => Promise<DownloadFileStat>;
  /** Optional portable file read port (e.g. `ctx.files` / desktop fs adapter). */
  readFile?: (path: string) => Promise<Uint8Array>;
  onCompleted?: (item: Readonly<BrowserDownloadObservation>, filename: string) => void;
}

/** Owned by BrowserRuntimeService; detached hash work reaches it only through a WeakRef. */
export class DownloadRuntime {
  private readonly options: DownloadRuntimeOptions;
  private readonly observations: BrowserDownloadObservation[] = [];
  private readonly completedBytes = new Map<string, number>();
  private readonly reservedBytes = new Map<string, number>();
  private readonly filesById = new Map<string, {
    registeredPaths: readonly string[];
    managedPath: string;
    filename: string;
    nativeId?: string;
    hashedPath?: string;
  }>();
  private readonly pendingFailures = new Map<string, { rows: BrowserDownloadObservation[]; count: number }>();
  private readonly quarantineDirs = new Set<string>();
  private disposed = false;

  constructor(options: DownloadRuntimeOptions) {
    this.options = options;
  }

  list(sessionId: string): BrowserDownloadObservation[] {
    return this.observations.filter(item => item.browserSessionId === sessionId)
      .map(item => ({ ...item }));
  }

  listForTask(chatSessionId: string): BrowserDownloadObservation[] {
    return this.observations.filter(item => item.chatSessionId === chatSessionId)
      .map(item => ({ ...item }));
  }

  /**
   * Read-only manifest of completed downloads eligible for safe learning VFS
   * import (whitelisted extension, non-executable, verified SHA-256 present).
   * Raw host filesystem paths are intentionally omitted.
   */
  listSafeLearningDownloads(filter?: {
    browserSessionId?: string;
    chatSessionId?: string;
  }): ReadonlyArray<SafeLearningDownloadEntry> {
    const entries: SafeLearningDownloadEntry[] = [];
    for (const item of this.observations) {
      if (item.state !== 'completed' || item.sha256 === null || item.sizeBytes === null) continue;
      if (filter?.browserSessionId !== undefined && item.browserSessionId !== filter.browserSessionId) continue;
      if (filter?.chatSessionId !== undefined && item.chatSessionId !== filter.chatSessionId) continue;
      if (isBlockedExecutableFilename(item.filename)) continue;
      const extension = getLearningDocumentExtension(item.filename);
      if (extension === null) continue;
      const meta = LEARNING_EXTENSION_META[extension];
      entries.push(Object.freeze({
        downloadId: item.id,
        browserSessionId: item.browserSessionId,
        chatSessionId: item.chatSessionId,
        url: item.url,
        filename: item.filename,
        extension,
        mimeType: meta.mimeType,
        fileType: meta.fileType,
        sha256: item.sha256,
        sizeBytes: item.sizeBytes,
        finishedAt: item.finishedAt,
      }));
    }
    return Object.freeze(entries);
  }

  /**
   * Returns true if `candidatePath` falls inside any browser download quarantine
   * directory, enforcing physical isolation from browser file-upload allowlists.
   */
  isQuarantinedDownloadPath(candidatePath: string): boolean {
    return isPathInsideDownloadQuarantine(candidatePath, [...this.quarantineDirs]);
  }

  /**
   * Reads a completed download by `downloadId` after enforcing ownership,
   * symlink rejection, extension allowlist, magic-byte validation, executable
   * signature rejection, and SHA-256 verification.
   */
  async readVerifiedDownloadBytes(
    downloadId: string,
    options?: {
      browserSessionId?: string;
      chatSessionId?: string;
      statFile?: (path: string) => Promise<DownloadFileStat>;
      readFile?: (path: string) => Promise<Uint8Array>;
    },
  ): Promise<VerifiedLearningDownloadReadResult> {
    const observation = this.observations.find(item => item.id === downloadId);
    if (observation === undefined) {
      return {
        ok: false,
        code: 'DOWNLOAD_NOT_FOUND',
        error: 'Download was not found.',
      };
    }
    if (options?.browserSessionId !== undefined && observation.browserSessionId !== options.browserSessionId) {
      return {
        ok: false,
        code: 'DOWNLOAD_OWNER_MISMATCH',
        error: 'Download does not belong to this browser session.',
      };
    }
    if (options?.chatSessionId !== undefined && observation.chatSessionId !== options.chatSessionId) {
      return {
        ok: false,
        code: 'DOWNLOAD_OWNER_MISMATCH',
        error: 'Download does not belong to this chat session.',
      };
    }
    if (observation.state !== 'completed' || observation.sha256 === null) {
      return {
        ok: false,
        code: 'DOWNLOAD_NOT_COMPLETED',
        error: `Download '${downloadId}' is not completed (state: ${observation.state}).`,
      };
    }
    const controlledPath = this.filesById.get(downloadId)?.hashedPath ?? null;
    if (controlledPath === null) {
      return {
        ok: false,
        code: 'DOWNLOAD_PATH_UNAVAILABLE',
        error: `Controlled path for download '${downloadId}' is unavailable.`,
      };
    }
    const statFileFn = options?.statFile ?? this.options.statFile;
    const readFileFn = options?.readFile ?? this.options.readFile;
    if (readFileFn === undefined) {
      return {
        ok: false,
        code: 'DOWNLOAD_READ_FAILED',
        error: `No portable file reader is configured for download '${downloadId}'.`,
      };
    }
    let bytes: Uint8Array;
    try {
      if (statFileFn !== undefined) {
        const stats = await statFileFn(controlledPath);
        if (stats.isSymbolicLink || !stats.isFile) {
          return {
            ok: false,
            code: 'DOWNLOAD_SYMLINK_BLOCKED',
            error: `Download '${downloadId}' is not a regular file.`,
          };
        }
        if (stats.size > MAX_BROWSER_DOWNLOAD_BYTES) {
          return {
            ok: false,
            code: 'SIZE_EXCEEDED',
            error: `Download '${downloadId}' exceeds the ${MAX_BROWSER_DOWNLOAD_BYTES}-byte limit.`,
          };
        }
      }
      bytes = await readFileFn(controlledPath);
    } catch {
      return { ok: false, code: 'DOWNLOAD_READ_FAILED', error: 'Could not read the downloaded file.' };
    }
    const validation = validateLearningDocumentBytes(observation.filename, bytes, observation.sha256);
    if (!validation.ok) return validation;
    return {
      ok: true,
      downloadId: observation.id,
      browserSessionId: observation.browserSessionId,
      chatSessionId: observation.chatSessionId,
      url: observation.url,
      filename: observation.filename,
      extension: validation.extension,
      mimeType: validation.mimeType,
      fileType: validation.fileType,
      sha256: validation.sha256,
      sizeBytes: validation.sizeBytes,
      bytes,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.pendingFailures.clear();
    for (const item of this.observations) {
      if (item.state === 'started') this.failDownload(item, 'download service disposed');
    }
  }

  hasNativeId(id: string): boolean {
    return this.observations.some(item => this.filesById.get(item.id)?.nativeId === id);
  }

  async requested(
    session: BrowserSession | null,
    browserSessionId: string,
    url: string,
    originalName: string,
    savePath?: string | null,
    nativeId?: string,
    isCurrent: () => boolean = () => true,
  ): Promise<{ allow: boolean; path: string | null }> {
    if (this.disposed || !isCurrent()) return { allow: false, path: null };
    const owner = downloadOwnerForSession(session, browserSessionId);
    if (!owner.ok) return { allow: false, path: null };
    const { artifactRoot, now, logWarn, createDirAll } = this.options;
    if (isBlockedExecutableFilename(originalName)
      || (typeof savePath === 'string' && isBlockedExecutableFilename(savePath))) {
      logWarn('[browser] rejecting blocked executable or script download');
      return { allow: false, path: null };
    }
    if (owner.owner === null && artifactRoot === null) return { allow: true, path: null };
    if (artifactRoot === null) {
      logWarn('[browser] failed to resolve download artifact root: artifacts root unavailable');
      return { allow: false, path: null };
    }
    const effectiveOwner = owner.owner ?? USER_DOWNLOAD_OWNER;
    let root: string;
    try { root = await artifactRoot(effectiveOwner); }
    catch {
      if (this.disposed || !isCurrent()) return { allow: false, path: null };
      logWarn('[browser] failed to resolve download artifact root');
      return owner.owner === null ? { allow: true, path: null } : { allow: false, path: null };
    }
    const currentOwner = downloadOwnerForSession(session, browserSessionId);
    if (this.disposed || !isCurrent() || !currentOwner.ok || currentOwner.owner !== owner.owner) {
      return { allow: false, path: null };
    }
    const normalizedRoot = root.replace(/\/+$/, '');
    const downloadsDir = `${normalizedRoot}/${DOWNLOAD_ARTIFACT_DIR}`;
    try { createDirAll(downloadsDir); }
    catch {
      logWarn('[browser] failed to create download artifact directory');
      return { allow: false, path: null };
    }
    const filenameSafe = sanitizeDownloadFilename(originalName);
    const id = `bd_${globalThis.crypto.randomUUID()}`;
    const normalizedSavePath = typeof savePath === 'string' && savePath.trim() !== '' ? savePath : null;
    // Compare native separators for the locator only. Keep the exact receipt path for I/O.
    const prefix = `${normalize(downloadsDir)}${sep}`;
    const nativePath = normalizedSavePath?.replaceAll('/', sep);
    const stagedName = nativePath?.startsWith(prefix) ? nativePath.slice(prefix.length) : '';
    const filename = stagedName && stagedName === sanitizeDownloadFilename(stagedName)
      ? stagedName
      : `${id.slice(3, 11)}-${filenameSafe}`;
    const relativePath = `${DOWNLOAD_ARTIFACT_DIR}/${filename}`;
    let objectHandle: TaskObjectHandle;
    try {
      objectHandle = new TaskObjectHandleBuilder(
        `browser_download:${id}`, 'file', filename, 'browser_download',
      )
        .sourceUri(url)
        .tool('browser_downloads')
        .derivedEdge(withParamsHash(derivedEdge(url, 'browser.download'), hashTransformParams({ url })))
        .locator(managedLocator('artifacts', relativePath))
        .capabilities({
          readable: true, materializable: true, writable: false,
          shareable: false, sendable: false, deletable: true,
        })
        .observedAt(formatTimestamp(now()))
        .build();
    } catch {
      logWarn('[browser] failed to build download object handle');
      return { allow: false, path: null };
    }
    if (nativeId !== undefined && (!nativeId || nativeId.trim() !== nativeId || this.hasNativeId(nativeId))) {
      return { allow: false, path: null };
    }
    const completed = this.completedBytes.get(effectiveOwner) ?? 0;
    const reserved = this.reservedBytes.get(effectiveOwner) ?? 0;
    if (!taskDownloadBudgetAvailable(completed, reserved)) {
      logWarn('[browser] rejecting download because task budget is exhausted');
      return { allow: false, path: null };
    }
    this.reservedBytes.set(effectiveOwner, reserved + MAX_BROWSER_DOWNLOAD_BYTES);
    const observation: BrowserDownloadObservation = {
      id,
      browserSessionId,
      chatSessionId: effectiveOwner,
      url,
      filename,
      state: 'started',
      rootId: 'artifacts',
      relativePath,
      locator: `runtime://artifacts/${relativePath}`,
      sha256: null,
      sizeBytes: null,
      error: null,
      startedAt: nowTimestamp(now),
      finishedAt: null,
      objectHandle,
    };
    this.observations.push(observation);
    const artifactPath = `${normalizedRoot}/${relativePath}`;
    const controlledPath = normalizedSavePath ?? artifactPath;
    this.quarantineDirs.add(normalizePathSafe(downloadsDir));
    this.filesById.set(id, {
      nativeId,
      managedPath: prefix + filename,
      registeredPaths: controlledPath === artifactPath ? [artifactPath] : [controlledPath, artifactPath],
      filename: sanitizeDownloadFilename(originalName.split(/[\\/]/u).at(-1) ?? ''),
    });
    // Rust keeps `MAX_DOWNLOAD_OBSERVATIONS` entries and evicts the oldest
    // completed/failed observation; started downloads are never evicted.
    while (this.observations.length > MAX_DOWNLOAD_OBSERVATIONS) {
      const index = this.observations.findIndex(
        item => item.state === 'completed' || item.state === 'failed',
      );
      if (index < 0) break;
      const [removed] = this.observations.splice(index, 1);
      if (removed === undefined) break;
      this.filesById.delete(removed.id);
    }
    return { allow: true, path: controlledPath };
  }

  finished(url: string, path: string | null, success: boolean, source?: DownloadSource): void {
    const matches = this.observations.filter(item => item.url === url
      && this.filesById.get(item.id)?.nativeId === source?.guid
      && (source?.browserSessionId === undefined || item.browserSessionId === source.browserSessionId));
    const registered = path === null ? [] : matches.filter(item =>
      this.filesById.get(item.id)?.registeredPaths.includes(path));
    // A late legacy receipt cannot distinguish two uses of the same location.
    if (registered.length > 1) return;
    const candidates = (registered.length ? registered : matches).filter(item => item.state === 'started');
    const [observation, ambiguous] = candidates;
    if (!observation) return;
    if (ambiguous) {
      if (!success && path === null && source?.guid === undefined && candidates.every(item =>
        item.browserSessionId === observation.browserSessionId && item.chatSessionId === observation.chatSessionId)) {
        this.reconcileFailures(observation, candidates);
      }
      return;
    }
    if (!success || path === null || registered.length === 0) {
      this.failDownload(observation, success ? 'unregistered download path' : 'native download reported failure');
    } else {
      observation.state = 'processing';
      this.startHash(observation.id, path);
    }
    if (source?.guid === undefined) this.reconcileFailures(observation);
  }

  private failDownload(item: BrowserDownloadObservation, error: string): void {
    releaseTaskDownloadReservation(this.reservedBytes, item.chatSessionId);
    item.state = 'failed';
    item.error = error;
    item.finishedAt = nowTimestamp(this.options.now);
  }

  // Older surfaces do not identify failed transfers. Only a later anonymous
  // failure can widen the group; new requests alone must not inherit failures.
  private reconcileFailures(item: BrowserDownloadObservation, candidates?: BrowserDownloadObservation[]): void {
    const key = JSON.stringify([item.browserSessionId, item.chatSessionId, item.url]);
    let pending = this.pendingFailures.get(key);
    if (candidates) {
      pending = { rows: candidates, count: (pending?.count ?? 0) + 1 };
      this.pendingFailures.set(key, pending);
    }
    if (!pending) return;
    const remaining = pending.rows.filter(row => row.state === 'started');
    if (pending.count < remaining.length) return;
    this.pendingFailures.delete(key);
    for (const row of remaining) this.failDownload(row, 'native download reported failure');
  }

  private startHash(id: string, controlledPath: string): void {
    // Rust captures Weak<BrowserService>: detached hash work must not retain the
    // service, which owns this runtime and its warn sink.
    const weak = new WeakRef(this);
    const result = hashDownloadFileBounded(controlledPath, MAX_BROWSER_DOWNLOAD_BYTES,
      () => { weak.deref()?.options.logWarn('[browser] download hash worker unavailable; hashing inline'); });
    if (result instanceof Promise) {
      void result.then(hash => weak.deref()?.finishHash(id, controlledPath, hash));
    } else {
      // Rust's spawn failure finishes the inline fallback before this callback returns.
      this.finishHash(id, controlledPath, result);
    }
  }

  private removeOversizedArtifact(id: string, path: string): void {
    // A registered Save As path is readable, but only this transfer's own
    // direct child of the artifact directory is eligible for cleanup.
    const target = path.replaceAll('/', sep);
    if (!isAbsolute(target) || target !== this.filesById.get(id)?.managedPath) return;
    // Treat possible aliases conservatively on case-insensitive volumes.
    const pathKey = (value: string) => normalize(value).normalize('NFC').toLowerCase();
    const key = pathKey(target);
    for (const [otherId, other] of this.filesById) {
      if (otherId !== id && other.registeredPaths.some(candidate => pathKey(candidate) === key)) return;
    }
    try { this.options.removeFile(path); }
    catch { this.options.logWarn('[browser] failed to remove oversized download'); }
  }

  private finishHash(id: string, controlledPath: string, result: DownloadHashResult): void {
    const observation = this.observations.find(item => item.id === id);
    const file = this.filesById.get(id);
    if (observation?.state !== 'processing' || !file) return;
    if (!result.ok) {
      const oversized = result.error === 'download exceeds per-file byte limit';
      this.failDownload(observation, oversized ? result.error : 'download verification failed');
      if (oversized) this.removeOversizedArtifact(id, controlledPath);
      return;
    }
    releaseTaskDownloadReservation(this.reservedBytes, observation.chatSessionId);
    // Import must recheck the exact registered file selected for hashing.
    file.hashedPath = controlledPath;
    this.completedBytes.set(
      observation.chatSessionId,
      (this.completedBytes.get(observation.chatSessionId) ?? 0) + result.size,
    );
    observation.state = 'completed';
    observation.sha256 = result.sha256;
    observation.sizeBytes = result.size;
    const handle = observation.objectHandle as TaskObjectHandle | null;
    if (handle !== null) {
      handle.sha256 = result.sha256;
      handle.sizeBytes = result.size;
    }
    observation.finishedAt = nowTimestamp(this.options.now);
    if (result.size > 0 && isAllowedLearningDocumentExtension(observation.filename)
      && isAllowedLearningDocumentExtension(file.filename)) {
      this.options.onCompleted?.(observation, file.filename);
    }
  }
}
