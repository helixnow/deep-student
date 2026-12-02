/**
 * Shared directory inspection and streaming library import core for:
 * - Agent tool `builtin-dstu_import_directory` (`mode: 'inspect' | 'import'`)
 * - Host-native IPC `vfs_import_directory` (native dropped folders + Web/mobile staged entries)
 *
 * Portable across desktop and mobile profiles: all filesystem access goes through `../local-runtime.ts`
 * and path manipulation through `../../../../platform/util/path.ts` (0 Node runtime imports).
 */
import * as path from '../../../../platform/util/path.ts';
import { toBase64, utf8Decode } from '../../../../platform/crypto/encoding.ts';
import { rustTrim, utf8ByteLength } from '../../../../platform/util/portable.ts';
import { parseInternetShortcut } from '../../../../platform/util/internet-shortcut.ts';
import { CommandError } from '../../../../kernel/api.ts';
import type { VfsDatabase, VfsFolder } from '../../api.ts';
import type { VfsUploadFileParams, VfsUploadFileResult } from '../upload-file.ts';
import type { AnkiApkgImportOptions } from '../../../anki/api.ts';
import type { VfsReposService } from '../../../vfs-repos/api.ts';
import { fs } from '../local-runtime.ts';
import { createFolderCommand, type FolderCommandDeps } from '../folders.ts';
import { createdEvent, updatedEvent } from '../dstu-types.ts';
import { fileToDstuNode, noteToDstuNode } from '../node-converters.ts';
import { emitDstuWatchEvent } from '../locations.ts';
import { createNoteInFolderWithConn } from '../../repository/create.ts';
import { callNoteRepository, notesRepository, vfsRepositories } from '../../repository/services.ts';
import { normalizeRuntimeRelativePath } from './runtime-relative-path.ts';
import { importMindmapBytesToFolder, recordSessionImportedResourceIds } from './mindmap-import.ts';
import type { MindmapXmlParser } from './mindmap-import-xml.ts';
import type { DstuRuntimeRootContext, DstuUploadPort, DstuUploadRoots } from './dstu-executor.ts';
import { MAX_IMPORT_BYTES as MAX_MINDMAP_IMPORT_BYTES } from './mindmap-import-formats.ts';

export const VFS_IMPORT_DIRECTORY_COMMAND = 'vfs_import_directory';

const DEFAULT_PAGE_LIMIT = 100;
const MAX_PAGE_LIMIT = 500;
const DEFAULT_TOOL_IMPORT_BATCH = 12;
const TOOL_IMPORT_BUDGET_MS = 75_000;
const MAX_WALK_DEPTH = 32;
const MAX_SCAN_ENTRIES = 10_000;
const MAX_NOTE_IMPORT_BYTES = 1024 * 1024;
const DROPPED_DIR_GRANT_TTL_MS = 15 * 60 * 1000;
const MAX_DROPPED_DIR_GRANTS = 128;

const OS_METADATA_NAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);
const MINDMAP_EXTENSIONS = new Set(['xmind', 'mmap', 'opml', 'mm']);
const MARKDOWN_EXTENSIONS = new Set(['md', 'mdx', 'markdown']);
const TEXTBOOK_EXTENSIONS = new Set(['pdf', 'epub']);
const URL_SHORTCUT_EXTENSIONS = new Set(['url', 'webloc']);
const MAX_URL_SHORTCUT_BYTES = 16 * 1024;

const EXTENDED_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  bmp: 'image/bmp',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  heic: 'image/heic',
  heif: 'image/heif',
  pdf: 'application/pdf',
  epub: 'application/epub+zip',
  doc: 'application/msword',
  url: 'application/internet-shortcut',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  xlsb: 'application/vnd.ms-excel.sheet.binary.macroEnabled.12',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  md: 'text/markdown',
  mdx: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  json: 'application/json',
  xml: 'application/xml',
  html: 'text/html',
  htm: 'text/html',
  rtf: 'application/rtf',
  vtt: 'text/vtt',
  srt: 'text/plain',
  yaml: 'text/plain',
  yml: 'text/plain',
  toml: 'text/plain',
  ini: 'text/plain',
  log: 'text/plain',
  sql: 'text/plain',
  py: 'text/plain',
  js: 'text/plain',
  ts: 'text/plain',
  tsx: 'text/plain',
  jsx: 'text/plain',
  rs: 'text/plain',
  go: 'text/plain',
  java: 'text/plain',
  c: 'text/plain',
  cpp: 'text/plain',
  h: 'text/plain',
  hpp: 'text/plain',
  sh: 'text/plain',
  tex: 'text/plain',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  m4a: 'audio/mp4',
  m4b: 'audio/mp4',
  flac: 'audio/flac',
  aac: 'audio/aac',
  opus: 'audio/opus',
  wma: 'audio/x-ms-wma',
  aiff: 'audio/aiff',
  aif: 'audio/aiff',
  caf: 'audio/x-caf',
  weba: 'audio/webm',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
  wmv: 'video/x-ms-wmv',
  flv: 'video/x-flv',
  '3gp': 'video/3gpp',
};

const asciiLower = (value: string) => value.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
const errorMessage = (error: unknown): string => {
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
    return error.message;
  }
  return String(error);
};

export function directoryMimeTypeFromName(name: string, isPlainTextCodeExtension?: (ext: string) => boolean): string {
  const ext = asciiLower(path.extname(name).slice(1));
  if (ext === '') return 'application/octet-stream';
  const mapped = EXTENDED_MIME[ext];
  if (mapped !== undefined) return mapped;
  if (isPlainTextCodeExtension?.(ext) === true) return 'text/plain';
  return 'application/octet-stream';
}

export interface TextbookDirectoryImportItemReceipt {
  source: string;
  fileName: string;
  status: 'imported' | 'reused' | 'failed';
  textbookId?: string;
  resourceId?: string | null;
  placement?: 'canonical' | 'mounted';
  mountId?: string;
  pageCount?: number | null;
  hasPreview?: boolean;
  encrypted?: boolean;
  indexingQueued?: boolean;
  error?: string;
}

export interface TextbookDirectoryImporterPort {
  addTextbooksWithReceipts?(args: {
    sources: string[];
    folderId?: string | null;
    spaceId?: string | null;
  }): Promise<{ receipts: TextbookDirectoryImportItemReceipt[] }>;
}

export interface BilibiliDirectoryImportItemReceipt {
  status: 'imported' | 'reused';
  fileId: string;
  resourceId: string | null;
  placement: 'canonical' | 'mounted' | null;
  mountId?: string;
  subtitleImported: boolean;
  subtitleNotice: string | null;
}

export interface BilibiliDirectoryImporterPort {
  addBilibiliLinkWithReceipt?(args: {
    input: string;
    folderId?: string | null;
    spaceId?: string | null;
    sessionId?: string | null;
    windowLabel?: string | null;
    allowWithoutSubtitle?: boolean;
  }): Promise<BilibiliDirectoryImportItemReceipt>;
}

export function extractUrlFromShortcutBytes(name: string, bytes: Uint8Array): string | null {
  const ext = asciiLower(path.extname(name).slice(1));
  if (ext === 'url') return parseInternetShortcut(name, bytes)?.url ?? null;
  const text = utf8Decode(bytes);
  if (ext === 'webloc') {
    const match = /<key>\s*URL\s*<\/key>\s*<string>\s*([^<]+?)\s*<\/string>/i.exec(text);
    if (!match?.[1]) return null;
    const candidate = rustTrim(match[1]).replace(/&amp;/g, '&');
    return candidate || null;
  }
  return null;
}

export function isBilibiliLectureShortcutUrl(rawUrl: string): boolean {
  const trimmed = rustTrim(rawUrl);
  return (
    /^https?:\/\/(?:(?:www|m)\.)?bilibili\.com\/video\/(?:BV[0-9A-Za-z]{10}|av\d+)/i.test(trimmed) ||
    /^https?:\/\/(?:www\.)?(?:b23\.tv|bili2233\.cn)\/[0-9A-Za-z_-]+/i.test(trimmed)
  );
}

export interface DroppedDirectoryGrantEntry {
  path: string;
  kind: 'file' | 'directory';
}

interface StoredDropGrant {
  windowLabel: string;
  canonicalPath: string;
  expiresAt: number;
}

/**
 * Tracks native OS directory drops authorized via `host://drag-drop-grant` (`source.native === true`).
 * Browser/WebUI clients cannot forge `source.native`, preventing arbitrary server path reads.
 */
export class DroppedDirectoryGrantRegistry {
  private readonly grants = new Map<string, StoredDropGrant>();

  private sweep(now = Date.now()): void {
    for (const [key, entry] of this.grants) {
      if (entry.expiresAt <= now) this.grants.delete(key);
    }
  }

  grantFromNativeDrop(
    windowLabel: string,
    entries: readonly DroppedDirectoryGrantEntry[],
    forbiddenPrefixes: readonly string[] = [],
  ): void {
    const label = rustTrim(windowLabel);
    if (label === '') return;
    const now = Date.now();
    this.sweep(now);
    for (const entry of entries) {
      if (!entry || entry.kind !== 'directory' || typeof entry.path !== 'string') continue;
      const raw = rustTrim(entry.path);
      if (raw === '') continue;
      let lstat;
      try { lstat = fs.lstatSync(raw); } catch { continue; }
      if (lstat.isSymbolicLink() || !lstat.isDirectory()) continue;
      let canonical: string;
      try { canonical = fs.realpathSync(raw); } catch { continue; }
      if (isCriticalOrForbiddenDirectory(canonical, forbiddenPrefixes)) continue;
      const key = `${label}::${canonical}`;
      if (!this.grants.has(key) && this.grants.size >= MAX_DROPPED_DIR_GRANTS) {
        const oldest = this.grants.keys().next().value;
        if (oldest !== undefined) this.grants.delete(oldest);
      }
      this.grants.set(key, {
        windowLabel: label,
        canonicalPath: canonical,
        expiresAt: now + DROPPED_DIR_GRANT_TTL_MS,
      });
    }
  }

  resolveAuthorizedPath(
    windowLabel: string,
    rawPath: string,
    forbiddenPrefixes: readonly string[] = [],
  ): string | null {
    const label = rustTrim(windowLabel);
    const trimmed = rustTrim(rawPath);
    if (label === '' || trimmed === '') return null;
    this.sweep();
    let lstat;
    try { lstat = fs.lstatSync(trimmed); } catch { return null; }
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) return null;
    let canonical: string;
    try { canonical = fs.realpathSync(trimmed); } catch { return null; }
    if (isCriticalOrForbiddenDirectory(canonical, forbiddenPrefixes)) return null;
    const entry = this.grants.get(`${label}::${canonical}`);
    return entry ? canonical : null;
  }
}

function isCriticalOrForbiddenDirectory(canonicalPath: string, forbiddenPrefixes: readonly string[]): boolean {
  const normalized = path.resolve(canonicalPath);
  if (normalized === '/' || /^[A-Za-z]:[\\/]?$/.test(normalized)) return true;
  const home = rustTrim(fs.homeDir());
  if (home !== '' && path.resolve(home) === normalized) return true;
  for (const rawForbidden of forbiddenPrefixes) {
    const trimmed = rustTrim(rawForbidden);
    if (trimmed === '') continue;
    let resolvedForbidden: string;
    try { resolvedForbidden = fs.realpathSync(trimmed); } catch { resolvedForbidden = path.resolve(trimmed); }
    const rel = path.relative(resolvedForbidden, normalized);
    if (rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

export interface StagedDirectoryEntryInput {
  relativePath: string;
  stagedUploadId: string;
  name?: string | null;
  mimeType?: string | null;
  size?: number | null;
}

export type DirectoryEntryDisposition = 'inspected' | 'imported' | 'reused' | 'skipped' | 'rejected' | 'failed';

export type DirectoryInferredCategory =
  | 'folder'
  | 'note'
  | 'mindmap'
  | 'textbook'
  | 'media'
  | 'image'
  | 'flashcards'
  | 'document'
  | 'unsupported';

export interface DirectoryEntryReceipt {
  relativePath: string;
  name: string;
  kind: 'file' | 'directory' | 'symlink' | 'special';
  size: number;
  inferredCategory: DirectoryInferredCategory;
  disposition: DirectoryEntryDisposition;
  entityType?: 'folder' | 'note' | 'mindmap' | 'textbook' | 'file' | 'flashcards';
  importedCards?: number;
  entityId?: string | null;
  resourceId?: string | null;
  targetFolderId?: string | null;
  placement?: 'canonical' | 'mounted';
  mountId?: string;
  reason?: string;
  bookmark?: { title: string; url: string; bvid?: string; page?: number };
}

export interface DirectoryImportSummary {
  total: number;
  fileCount: number;
  directoryCount: number;
  imported: number;
  reused: number;
  skipped: number;
  rejected: number;
  failed: number;
}

export interface DirectoryImportResult {
  success: boolean;
  mode: 'inspect' | 'import';
  rootLabel: string;
  rootFolderId: string | null;
  rootFolderTitle: string | null;
  rootFolderPath: string | null;
  totalEntries: number;
  summary: DirectoryImportSummary;
  limit: number;
  offset: number;
  hasMore: boolean;
  nextOffset: number | null;
  entries: DirectoryEntryReceipt[];
  entityIds: string[];
}

interface ApkgDirectoryImporterPort {
  importPathAsync(path: string, sessionId: string | null, options: AnkiApkgImportOptions):
    Promise<{ documentId: string; importedCards: number }>;
  importBytesAsync(bytes: Uint8Array, name: string, sessionId: string | null, options: AnkiApkgImportOptions):
    Promise<{ documentId: string; importedCards: number }>;
}

export interface DirectoryImportDeps {
  database: VfsDatabase;
  repos: VfsReposService;
  log: FolderCommandDeps['log'];
  emit?: (event: string, payload: unknown) => void;
  roots?: DstuUploadRoots;
  upload?: DstuUploadPort & {
    upload(params: VfsUploadFileParams, context?: DstuRuntimeRootContext): Promise<VfsUploadFileResult>;
  };
  mindmapXml?: () => MindmapXmlParser | undefined;
  apkgImporter?: () => ApkgDirectoryImporterPort | undefined;
  textbookImporter?: () => TextbookDirectoryImporterPort | undefined;
  bilibiliImporter?: () => BilibiliDirectoryImporterPort | undefined;
  isPlainTextCodeExtension?: (ext: string) => boolean;
  droppedGrants?: DroppedDirectoryGrantRegistry;
}

export interface DirectoryImportRequest {
  mode?: 'inspect' | 'import' | null;
  rootId?: string | null;
  relativePath?: string | null;
  droppedDirectoryPath?: string | null;
  stagedEntries?: readonly StagedDirectoryEntryInput[] | null;
  folderTitle?: string | null;
  targetFolderId?: string | null;
  createSubfolder?: boolean | null;
  spaceId?: string | null;
  sessionId?: string | null;
  limit?: number | null;
  offset?: number | null;
  windowLabel?: string | null;
  toolContext?: DstuRuntimeRootContext;
}

function sanitizeFolderTitle(rawTitle: string): string {
  const cleaned = [...rustTrim(rawTitle)]
    .slice(0, 200)
    .map((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code < 0x20 || (code >= 0x7f && code <= 0x9f) || ch === '/' || ch === '\\' ? '_' : ch;
    })
    .join('')
    .replace(/^_+|_+$/g, '');
  return rustTrim(cleaned) || 'Imported Folder';
}

function sanitizeNoteTitleFromFileName(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const cleaned = [...rustTrim(stem)]
    .slice(0, 480)
    .map((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return (code < 0x20 || (code >= 0x7f && code <= 0x9f)) && ch !== '\t' ? ' ' : ch;
    })
    .join('');
  return rustTrim(cleaned) || 'Untitled';
}

function isOsMetadataJunk(name: string): boolean {
  const lower = asciiLower(name);
  return OS_METADATA_NAMES.has(lower) || lower.startsWith('._');
}

function inferCategory(
  name: string,
  deps: Pick<DirectoryImportDeps, 'upload' | 'isPlainTextCodeExtension' | 'bilibiliImporter'>,
): { category: DirectoryInferredCategory; mimeType: string; ext: string } {
  const ext = asciiLower(path.extname(name).slice(1));
  if (MARKDOWN_EXTENSIONS.has(ext)) {
    return { category: 'note', mimeType: 'text/markdown', ext };
  }
  if (MINDMAP_EXTENSIONS.has(ext)) {
    return { category: 'mindmap', mimeType: 'application/octet-stream', ext };
  }
  if (TEXTBOOK_EXTENSIONS.has(ext)) {
    const mimeType = ext === 'pdf' ? 'application/pdf' : 'application/epub+zip';
    return { category: 'textbook', mimeType, ext };
  }
  if (URL_SHORTCUT_EXTENSIONS.has(ext)) {
    const hasBiliImporter = typeof deps.bilibiliImporter?.()?.addBilibiliLinkWithReceipt === 'function';
    return {
      category: hasBiliImporter ? 'media' : ext === 'url' ? 'document' : 'unsupported',
      mimeType: ext === 'url' ? 'application/internet-shortcut' : 'text/uri-list',
      ext,
    };
  }
  if (ext === 'apkg') return { category: 'flashcards', mimeType: 'application/zip', ext };
  const mimeType = directoryMimeTypeFromName(name, deps.isPlainTextCodeExtension);
  if (mimeType.startsWith('audio/') || mimeType.startsWith('video/')) {
    return { category: 'media', mimeType, ext };
  }
  if (mimeType.startsWith('image/')) {
    return { category: 'image', mimeType, ext };
  }
  if (deps.upload?.isSupportedUploadType(name, mimeType) === true) {
    return { category: 'document', mimeType, ext };
  }
  return { category: 'unsupported', mimeType, ext };
}

function parsePagination(rawLimit: number | null | undefined, rawOffset: number | null | undefined): [number, number] {
  const limit = rawLimit === undefined || rawLimit === null ? DEFAULT_PAGE_LIMIT : rawLimit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {
    throw new Error(`INVALID_ARGS: limit must be an integer between 1 and ${MAX_PAGE_LIMIT}`);
  }
  const offset = rawOffset === undefined || rawOffset === null ? 0 : rawOffset;
  if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > 0xffff_ffff) {
    throw new Error('INVALID_ARGS: offset must be a non-negative integer');
  }
  return [limit, offset];
}

function ensureChildFolder(
  deps: DirectoryImportDeps,
  parentId: string | null,
  rawTitle: string,
): { folder: VfsFolder; created: boolean } {
  const conn = deps.database.getConnSafe();
  const title = sanitizeFolderTitle(rawTitle);
  const siblings = vfsRepositories().folders.listFoldersByParent(conn, parentId);
  const existing = siblings.find((candidate) => candidate.title === title);
  if (existing !== undefined) {
    return { folder: existing, created: false };
  }
  const created = createFolderCommand({ database: deps.database, log: deps.log }, title, parentId, null, null);
  return { folder: created, created: true };
}

function resolveBaseTargetFolder(
  deps: DirectoryImportDeps,
  targetFolderId: string | null,
  dirLabel: string,
  createSubfolderOpt: boolean | null | undefined,
): { folderId: string | null; folderTitle: string | null; folderPath: string | null; createdEntityId: string | null } {
  const conn = deps.database.getConnSafe();
  const normalizedTarget = targetFolderId !== null && rustTrim(targetFolderId) !== '' && rustTrim(targetFolderId) !== 'root'
    ? rustTrim(targetFolderId)
    : null;
  let existingTarget: VfsFolder | null = null;
  if (normalizedTarget !== null) {
    existingTarget = vfsRepositories().folders.getFolder(conn, normalizedTarget);
    if (existingTarget === null) {
      throw new Error(`FOLDER_NOT_FOUND: Target folder does not exist: ${normalizedTarget}`);
    }
  }

  const sanitizedLabel = sanitizeFolderTitle(dirLabel);
  const shouldCreateSubfolder = createSubfolderOpt !== null && createSubfolderOpt !== undefined
    ? createSubfolderOpt
    : normalizedTarget === null || (existingTarget !== null && existingTarget.title !== sanitizedLabel);

  if (!shouldCreateSubfolder) {
    const folderPath = normalizedTarget !== null
      ? `/${vfsRepositories().folders.buildFolderPath(conn, normalizedTarget).replace(/^\/+|\/+$/g, '')}`
      : '/';
    return {
      folderId: normalizedTarget,
      folderTitle: existingTarget?.title ?? null,
      folderPath,
      createdEntityId: null,
    };
  }

  const { folder, created } = ensureChildFolder(deps, normalizedTarget, sanitizedLabel);
  const folderPath = `/${vfsRepositories().folders.buildFolderPath(conn, folder.id).replace(/^\/+|\/+$/g, '')}`;
  return {
    folderId: folder.id,
    folderTitle: folder.title,
    folderPath,
    createdEntityId: created ? folder.id : null,
  };
}

function resolveAuthorizedLocalDirectory(
  deps: DirectoryImportDeps,
  request: DirectoryImportRequest,
): { directoryPath: string; rootLabel: string } {
  const rootId = typeof request.rootId === 'string' ? rustTrim(request.rootId) : '';
  const droppedPath = typeof request.droppedDirectoryPath === 'string' ? rustTrim(request.droppedDirectoryPath) : '';

  if (rootId !== '') {
    if (!deps.roots) {
      throw new Error('SERVICE_UNAVAILABLE: runtime roots service is unavailable');
    }
    const rawRel = typeof request.relativePath === 'string' ? rustTrim(request.relativePath) : '';
    let relative = '';
    if (rawRel !== '' && rawRel !== '.') {
      relative = normalizeRuntimeRelativePath(rawRel);
    }
    const effectiveSessionId =
      typeof request.toolContext?.session_id === 'string' && rustTrim(request.toolContext.session_id) !== ''
        ? rustTrim(request.toolContext.session_id)
        : (typeof request.sessionId === 'string' && rustTrim(request.sessionId) !== ''
          ? rustTrim(request.sessionId)
          : '');
    if (effectiveSessionId === '') {
      throw new Error(`VALIDATION_ERROR: runtime root '${rootId}' requires a session_id`);
    }
    const safeRootContext: DstuRuntimeRootContext = {
      ...(request.toolContext ?? {}),
      session_id: effectiveSessionId,
    };
    const root = deps.roots.rootById(rootId, safeRootContext);
    const base = deps.roots.revalidate(root);
    let current = base;
    if (relative !== '') {
      for (const part of relative.split(path.sep).filter((segment) => segment !== '' && segment !== '.')) {
        current = path.join(current, part);
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink()) {
          throw new Error('UNSAFE_UPLOAD_PATH: directory source must not traverse symbolic links');
        }
      }
    } else {
      const rootStat = fs.lstatSync(base);
      if (rootStat.isSymbolicLink()) {
        throw new Error('UNSAFE_UPLOAD_PATH: runtime root must not be a symbolic link');
      }
    }
    const resolved = fs.realpathSync(current);
    const containment = path.relative(base, resolved);
    if (containment === '..' || containment.startsWith(`..${path.sep}`) || path.isAbsolute(containment)) {
      throw new Error('UNSAFE_UPLOAD_PATH: directory source escapes the authorized runtime root');
    }
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      throw new Error('INVALID_UPLOAD_SOURCE: source path is not a directory');
    }
    const label = rustTrim(request.folderTitle ?? '') || path.basename(resolved) || root.label || 'Imported Folder';
    return { directoryPath: resolved, rootLabel: label };
  }

  if (droppedPath !== '') {
    const forbidden = [deps.database.appDataDir(), deps.database.blobsDir()];
    const authorized = deps.droppedGrants?.resolveAuthorizedPath(request.windowLabel ?? '', droppedPath, forbidden) ?? null;
    if (authorized === null) {
      throw new Error(
        'UNAUTHORIZED_DIRECTORY_DROP: directory path was not authorized by a native OS drag-and-drop gesture in this window',
      );
    }
    const label = rustTrim(request.folderTitle ?? '') || path.basename(authorized) || 'Imported Folder';
    return { directoryPath: authorized, rootLabel: label };
  }

  throw new Error('INVALID_ARGS: provide root_id (+ optional relative_path), droppedDirectoryPath, or stagedEntries');
}

interface CandidateLocalEntry {
  relativePath: string;
  name: string;
  fullPath: string;
  kind: 'file' | 'directory' | 'symlink' | 'special';
  size: number;
  preSkipReason?: string;
}

function scanLocalDirectory(rootDir: string): CandidateLocalEntry[] {
  const entries: CandidateLocalEntry[] = [];
  const walk = (absDir: string, relPrefix: string, depth: number): void => {
    if (depth > MAX_WALK_DEPTH || entries.length >= MAX_SCAN_ENTRIES) return;
    let dirents;
    try {
      dirents = [...fs.readdirDirentsSync(absDir)].sort((a, b) => a.name.localeCompare(b.name));
    } catch (error) {
      entries.push({
        relativePath: relPrefix || '.',
        name: path.basename(absDir) || '.',
        fullPath: absDir,
        kind: 'directory',
        size: 0,
        preSkipReason: `unreadable_directory: ${errorMessage(error)}`,
      });
      return;
    }

    for (const dirent of dirents) {
      if (entries.length >= MAX_SCAN_ENTRIES) break;
      const childName = dirent.name;
      const relPath = relPrefix === '' ? childName : `${relPrefix}/${childName}`;
      const childFullPath = path.join(absDir, childName);

      if (isOsMetadataJunk(childName)) {
        entries.push({
          relativePath: relPath,
          name: childName,
          fullPath: childFullPath,
          kind: 'file',
          size: 0,
          preSkipReason: 'system_metadata_ignored',
        });
        continue;
      }

      let lstat;
      try {
        lstat = fs.lstatSync(childFullPath);
      } catch (error) {
        entries.push({
          relativePath: relPath,
          name: childName,
          fullPath: childFullPath,
          kind: 'special',
          size: 0,
          preSkipReason: `unreadable_entry: ${errorMessage(error)}`,
        });
        continue;
      }

      if (lstat.isSymbolicLink()) {
        entries.push({
          relativePath: relPath,
          name: childName,
          fullPath: childFullPath,
          kind: 'symlink',
          size: 0,
          preSkipReason: 'symbolic_link_skipped',
        });
        continue;
      }

      if (lstat.isDirectory()) {
        entries.push({
          relativePath: relPath,
          name: childName,
          fullPath: childFullPath,
          kind: 'directory',
          size: 0,
        });
        walk(childFullPath, relPath, depth + 1);
        continue;
      }

      if (lstat.isFile()) {
        let byteSize: number;
        try {
          const big = fs.statBigSync(childFullPath);
          byteSize = big.size <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big.size) : Number.MAX_SAFE_INTEGER;
        } catch {
          byteSize = lstat.size;
        }
        entries.push({
          relativePath: relPath,
          name: childName,
          fullPath: childFullPath,
          kind: 'file',
          size: byteSize,
        });
        continue;
      }

      entries.push({
        relativePath: relPath,
        name: childName,
        fullPath: childFullPath,
        kind: 'special',
        size: 0,
        preSkipReason: 'special_file_skipped',
      });
    }
  };

  walk(rootDir, '', 0);
  return entries;
}

async function importMarkdownNote(
  deps: DirectoryImportDeps,
  bytes: Uint8Array,
  fileName: string,
  targetFolderId: string | null,
): Promise<{ disposition: 'imported' | 'reused'; noteId: string; resourceId: string | null }> {
  const content = utf8Decode(bytes);
  const title = sanitizeNoteTitleFromFileName(fileName);
  const conn = deps.database.getConnSafe();
  if (targetFolderId !== null) {
    const existingNotes = callNoteRepository(() => notesRepository().listNotesByFolder(targetFolderId, 500, 0, conn));
    for (const candidate of existingNotes) {
      if (candidate.title !== title) continue;
      const candidateContent = callNoteRepository(() => notesRepository().getNoteContent(candidate.id, conn));
      if (candidateContent === content) {
        return {
          disposition: 'reused',
          noteId: candidate.id,
          resourceId: candidate.resourceId ?? null,
        };
      }
    }
  }
  const created = createNoteInFolderWithConn(conn, { title, content, tags: [] }, targetFolderId ?? undefined);
  const node = noteToDstuNode(created);
  emitDstuWatchEvent({ database: deps.database, log: deps.log, emit: deps.emit }, createdEvent(node.path, node));
  return {
    disposition: 'imported',
    noteId: created.id,
    resourceId: created.resourceId ?? null,
  };
}

interface SingleFileImportSource {
  kind: 'local' | 'staged';
  localPath?: string;
  stagedUploadId?: string;
  name: string;
  size: number;
  explicitMimeType?: string | null;
}

async function importSingleFileEntry(
  deps: DirectoryImportDeps,
  source: SingleFileImportSource,
  relativePath: string,
  targetFolderId: string | null,
  spaceId: string | null,
  sessionId: string | null,
  toolContext?: DstuRuntimeRootContext,
  windowLabel?: string | null,
): Promise<DirectoryEntryReceipt> {
  const { category, mimeType: inferredMime, ext } = inferCategory(source.name, deps);
  const mimeType = source.explicitMimeType && rustTrim(source.explicitMimeType) !== ''
    ? asciiLower(rustTrim(source.explicitMimeType))
    : inferredMime;

  const disposeStagedIfUnused = () => {
    if (source.kind === 'staged' && source.stagedUploadId) {
      try {
        fs.takeStagedUpload(source.stagedUploadId).dispose();
      } catch (disposeError) {
        deps.log.warn('[VFS::directory-import] staged cleanup skipped: %s', errorMessage(disposeError));
      }
    }
  };

  if (utf8ByteLength(source.name) > 255 || /\p{Cc}/u.test(source.name)) {
    disposeStagedIfUnused();
    return {
      relativePath,
      name: source.name,
      kind: 'file',
      size: source.size,
      inferredCategory: category,
      disposition: 'rejected',
      targetFolderId,
      reason: 'invalid_file_name',
    };
  }

  let bookmark: DirectoryEntryReceipt['bookmark'];
  let bookmarkBytes: Uint8Array | undefined;
  try {
    if (URL_SHORTCUT_EXTENSIONS.has(ext)) {
      if (source.size > MAX_URL_SHORTCUT_BYTES) {
        disposeStagedIfUnused();
        return {
          relativePath,
          name: source.name,
          kind: 'file',
          size: source.size,
          inferredCategory: 'unsupported',
          disposition: 'rejected',
          targetFolderId,
          reason: `shortcut_exceeds_limit: max ${MAX_URL_SHORTCUT_BYTES} bytes`,
        };
      }
      let shortcutBytes: Uint8Array;
      if (source.kind === 'staged' && source.stagedUploadId) {
        const staged = fs.takeStagedUpload(source.stagedUploadId);
        try { shortcutBytes = staged.readBounded(MAX_URL_SHORTCUT_BYTES); }
        finally { staged.dispose(); }
      } else {
        shortcutBytes = await fs.readFileBounded(source.localPath!, MAX_URL_SHORTCUT_BYTES);
      }
      const shortcutUrl = extractUrlFromShortcutBytes(source.name, shortcutBytes);
      const internetShortcut = ext === 'url' ? parseInternetShortcut(source.name, shortcutBytes) : null;
      const isBilibili = shortcutUrl !== null && isBilibiliLectureShortcutUrl(shortcutUrl);
      const bilibiliImporter = deps.bilibiliImporter?.();
      if (internetShortcut) {
        const url = new URL(internetShortcut.url);
        const bvid = isBilibili ? /^\/video\/(BV[0-9a-z]{10})(?:\/|$)/i.exec(url.pathname)?.[1] : undefined;
        const rawPage = url.searchParams.get('p');
        const page = rawPage !== null && /^\d+$/.test(rawPage) ? Number(rawPage) : 0;
        bookmark = {
          ...internetShortcut,
          ...(bvid ? { bvid, ...(page > 0 && page <= 0xffff_ffff ? { page } : {}) } : {}),
        };
        bookmarkBytes = shortcutBytes;
      }
      if (isBilibili && typeof bilibiliImporter?.addBilibiliLinkWithReceipt === 'function') {
        try {
          const receipt = await bilibiliImporter.addBilibiliLinkWithReceipt({
            input: shortcutUrl,
            folderId: targetFolderId,
            spaceId,
            sessionId,
            windowLabel: windowLabel ?? toolContext?.tauri_window?.window ?? null,
            allowWithoutSubtitle: true,
          });
          recordSessionImportedResourceIds(sessionId, [receipt.fileId, receipt.resourceId]);
          return {
            relativePath, name: source.name, kind: 'file', size: source.size, inferredCategory: 'media',
            disposition: receipt.status, entityType: 'file', entityId: receipt.fileId, resourceId: receipt.resourceId,
            targetFolderId, placement: receipt.placement ?? 'canonical',
            ...(receipt.mountId ? { mountId: receipt.mountId } : {}),
            ...(receipt.subtitleNotice ? { reason: receipt.subtitleNotice } : {}),
            ...(bookmark ? { bookmark } : {}),
          };
        } catch (error) {
          if (!bookmarkBytes) throw error;
          deps.log.warn('[VFS::directory-import] video import failed, saving the shortcut: %s', errorMessage(error));
        }
      }
      if (!bookmarkBytes) {
        return {
          relativePath, name: source.name, kind: 'file', size: source.size, inferredCategory: 'unsupported',
          disposition: isBilibili ? 'failed' : 'rejected', targetFolderId,
          reason: isBilibili ? 'bilibili_link_importer_unavailable' : 'non_bilibili_url_shortcut',
        };
      }
    }

    if (category === 'note' && source.size <= MAX_NOTE_IMPORT_BYTES) {
      let bytes: Uint8Array;
      if (source.kind === 'staged' && source.stagedUploadId) {
        const staged = fs.takeStagedUpload(source.stagedUploadId);
        try { bytes = staged.readBounded(MAX_NOTE_IMPORT_BYTES); }
        finally { staged.dispose(); }
      } else {
        bytes = await fs.readFileBounded(source.localPath!, MAX_NOTE_IMPORT_BYTES);
        if (bytes.length > MAX_NOTE_IMPORT_BYTES) {
          throw new Error(`Note exceeds ${MAX_NOTE_IMPORT_BYTES} bytes`);
        }
      }
      const noteResult = await importMarkdownNote(deps, bytes, source.name, targetFolderId);
      recordSessionImportedResourceIds(sessionId, [noteResult.noteId, noteResult.resourceId]);
      return {
        relativePath,
        name: source.name,
        kind: 'file',
        size: source.size,
        inferredCategory: 'note',
        disposition: noteResult.disposition,
        entityType: 'note',
        entityId: noteResult.noteId,
        resourceId: noteResult.resourceId,
        targetFolderId,
        placement: 'canonical',
      };
    }

    if (category === 'mindmap') {
      if (source.size > MAX_MINDMAP_IMPORT_BYTES) {
        disposeStagedIfUnused();
        return {
          relativePath,
          name: source.name,
          kind: 'file',
          size: source.size,
          inferredCategory: 'mindmap',
          disposition: 'rejected',
          targetFolderId,
          reason: `mindmap_exceeds_limit: max ${MAX_MINDMAP_IMPORT_BYTES} bytes`,
        };
      }
      const parser = deps.mindmapXml?.();
      if (parser !== undefined) {
        let bytes: Uint8Array;
        if (source.kind === 'staged' && source.stagedUploadId) {
          const staged = fs.takeStagedUpload(source.stagedUploadId);
          try { bytes = staged.readBounded(MAX_MINDMAP_IMPORT_BYTES); }
          finally { staged.dispose(); }
        } else {
          bytes = await fs.readFileBounded(source.localPath!, MAX_MINDMAP_IMPORT_BYTES);
          if (bytes.length > MAX_MINDMAP_IMPORT_BYTES) {
            throw new Error(`Mindmap file grew beyond ${MAX_MINDMAP_IMPORT_BYTES} bytes`);
          }
        }
        const outcome = await importMindmapBytesToFolder(
          {
            database: deps.database,
            repos: deps.repos,
            log: deps.log as Parameters<typeof importMindmapBytesToFolder>[0]['log'],
            emit: deps.emit,
          },
          parser,
          {
            bytes,
            fileName: source.name,
            folderId: targetFolderId,
            deduplicateInFolder: true,
          },
        );
        recordSessionImportedResourceIds(sessionId, [outcome.mindmap.id, outcome.mindmap.resourceId]);
        return {
          relativePath,
          name: source.name,
          kind: 'file',
          size: source.size,
          inferredCategory: 'mindmap',
          disposition: outcome.reused ? 'reused' : 'imported',
          entityType: 'mindmap',
          entityId: outcome.mindmap.id,
          resourceId: outcome.mindmap.resourceId,
          targetFolderId,
          placement: 'canonical',
        };
      }
      disposeStagedIfUnused();
      return {
        relativePath,
        name: source.name,
        kind: 'file',
        size: source.size,
        inferredCategory: 'mindmap',
        disposition: 'failed',
        targetFolderId,
        reason: 'mindmap_xml_parser_unavailable',
      };
    }

    if (category === 'textbook') {
      const textbookImporter = deps.textbookImporter?.();
      if (typeof textbookImporter?.addTextbooksWithReceipts === 'function') {
        const sourceSpec = source.kind === 'staged' && source.stagedUploadId
          ? `dstu-staged:${source.stagedUploadId}`
          : source.localPath!;
        const { receipts } = await textbookImporter.addTextbooksWithReceipts({
          sources: [sourceSpec],
          folderId: targetFolderId,
          spaceId,
        });
        const receipt = receipts[0];
        if (!receipt || receipt.status === 'failed') {
          return {
            relativePath,
            name: source.name,
            kind: 'file',
            size: source.size,
            inferredCategory: 'textbook',
            disposition: receipt?.encrypted ? 'rejected' : 'failed',
            targetFolderId,
            reason: receipt?.error ?? 'textbook_import_failed',
          };
        }
        recordSessionImportedResourceIds(sessionId, [receipt.textbookId, receipt.resourceId]);
        return {
          relativePath,
          name: source.name,
          kind: 'file',
          size: source.size,
          inferredCategory: 'textbook',
          disposition: receipt.status,
          entityType: 'textbook',
          entityId: receipt.textbookId ?? null,
          resourceId: receipt.resourceId ?? null,
          targetFolderId,
          placement: receipt.placement ?? 'canonical',
          ...(receipt.mountId ? { mountId: receipt.mountId } : {}),
        };
      }
      // Fallback to canonical VFS file upload when L18 media textbook service is not mounted.
    }

    if (ext === 'apkg') {
      const importer = deps.apkgImporter?.();
      if (!importer) throw new Error('anki_import_service_unavailable');
      const importOptions = { enqueueForReview: true, deduplicateExisting: true };
      const imported = source.kind === 'local'
        ? await importer.importPathAsync(source.localPath!, sessionId, importOptions)
        : await (async () => {
            const staged = fs.takeStagedUpload(source.stagedUploadId!);
            try {
              return await importer.importBytesAsync(
                staged.readBounded(deps.upload?.maxUploadSizeBytes('application/zip') ?? 50 * 1024 * 1024),
                source.name,
                sessionId,
                importOptions,
              );
            } finally {
              staged.dispose();
            }
          })();
      return {
        relativePath, name: source.name, kind: 'file', size: source.size,
        inferredCategory: 'flashcards', disposition: imported.importedCards > 0 ? 'imported' : 'reused',
        entityType: 'flashcards', entityId: imported.documentId, importedCards: imported.importedCards,
      };
    }

    const upload = deps.upload;
    if (!upload) {
      disposeStagedIfUnused();
      return {
        relativePath,
        name: source.name,
        kind: 'file',
        size: source.size,
        inferredCategory: category,
        disposition: 'failed',
        targetFolderId,
        reason: 'vfs_upload_service_unavailable',
      };
    }

    if (!upload.isSupportedUploadType(source.name, mimeType)) {
      disposeStagedIfUnused();
      return {
        relativePath,
        name: source.name,
        kind: 'file',
        size: source.size,
        inferredCategory: 'unsupported',
        disposition: 'rejected',
        targetFolderId,
        reason: `unsupported_file_type: ${source.name} (${mimeType})`,
      };
    }

    const maxBytes = upload.maxUploadSizeBytes(mimeType);
    if (source.size > maxBytes) {
      disposeStagedIfUnused();
      return {
        relativePath,
        name: source.name,
        kind: 'file',
        size: source.size,
        inferredCategory: category,
        disposition: 'rejected',
        targetFolderId,
        reason: `file_too_large: ${source.size} bytes exceeds limit ${maxBytes} bytes`,
      };
    }

    const uploadResult = await upload.upload(
      {
        name: source.name,
        mimeType,
        ...(bookmarkBytes ? { base64Content: toBase64(bookmarkBytes) } : source.kind === 'staged'
          ? { stagedUploadId: source.stagedUploadId ?? null }
          : { localSourcePath: source.localPath ?? null }),
        fileType: null,
        folderId: targetFolderId,
        spaceId,
      },
      toolContext,
    );
    const node = fileToDstuNode(uploadResult.file);
    emitDstuWatchEvent(
      { database: deps.database, log: deps.log, emit: deps.emit },
      uploadResult.isNew ? createdEvent(node.path, node) : updatedEvent(node.path, node),
    );
    recordSessionImportedResourceIds(sessionId, [uploadResult.sourceId, uploadResult.file.resourceId]);
    return {
      relativePath,
      name: source.name,
      kind: 'file',
      size: uploadResult.file.size,
      inferredCategory: bookmark ? 'document' : category,
      ...(bookmark ? { bookmark } : {}),
      disposition: uploadResult.isNew ? 'imported' : 'reused',
      entityType: 'file',
      entityId: uploadResult.sourceId,
      resourceId: uploadResult.file.resourceId ?? null,
      targetFolderId,
      placement: uploadResult.placement ?? 'canonical',
      ...(uploadResult.mountId ? { mountId: uploadResult.mountId } : {}),
    };
  } catch (error) {
    disposeStagedIfUnused();
    return {
      relativePath,
      name: source.name,
      kind: 'file',
      size: source.size,
      inferredCategory: category,
      disposition: 'failed',
      targetFolderId,
      reason: errorMessage(error),
    };
  }
}

function summarizeReceipts(receipts: readonly DirectoryEntryReceipt[]): DirectoryImportSummary {
  let fileCount = 0;
  let directoryCount = 0;
  let imported = 0;
  let reused = 0;
  let skipped = 0;
  let rejected = 0;
  let failed = 0;
  for (const entry of receipts) {
    if (entry.kind === 'directory') directoryCount += 1;
    else if (entry.kind === 'file') fileCount += 1;
    switch (entry.disposition) {
      case 'imported': imported += 1; break;
      case 'reused': reused += 1; break;
      case 'skipped': skipped += 1; break;
      case 'rejected': rejected += 1; break;
      case 'failed': failed += 1; break;
      default: break;
    }
  }
  return {
    total: receipts.length,
    fileCount,
    directoryCount,
    imported,
    reused,
    skipped,
    rejected,
    failed,
  };
}

export async function executeDirectoryImport(
  deps: DirectoryImportDeps,
  request: DirectoryImportRequest,
): Promise<DirectoryImportResult> {
  const mode = request.mode ?? 'import';
  if (mode !== 'inspect' && mode !== 'import') {
    throw new Error("INVALID_ARGS: mode must be 'inspect' or 'import'");
  }
  const batchToolImport = mode === 'import' && request.toolContext !== undefined;
  const [limit, offset] = parsePagination(
    request.limit ?? (batchToolImport ? DEFAULT_TOOL_IMPORT_BATCH : undefined), request.offset,
  );
  const spaceId = typeof request.spaceId === 'string' && rustTrim(request.spaceId) !== '' ? rustTrim(request.spaceId) : null;
  const sessionId = typeof request.sessionId === 'string' && rustTrim(request.sessionId) !== ''
    ? rustTrim(request.sessionId)
    : request.toolContext?.session_id ?? null;

  const hasStagedEntries = Array.isArray(request.stagedEntries) && request.stagedEntries.length > 0;
  if (hasStagedEntries) {
    return executeStagedDirectoryImport(deps, request, mode, limit, offset, spaceId, sessionId);
  }

  const { directoryPath, rootLabel } = resolveAuthorizedLocalDirectory(deps, request);
  const scanned = scanLocalDirectory(directoryPath);

  if (mode === 'inspect') {
    const receipts: DirectoryEntryReceipt[] = [];
    for (const item of scanned) {
      if (item.preSkipReason !== undefined) {
        receipts.push({
          relativePath: item.relativePath,
          name: item.name,
          kind: item.kind,
          size: item.size,
          inferredCategory: item.kind === 'directory' ? 'folder' : 'unsupported',
          disposition: 'skipped',
          reason: item.preSkipReason,
        });
        continue;
      }
      if (item.kind === 'directory') {
        receipts.push({
          relativePath: item.relativePath,
          name: item.name,
          kind: 'directory',
          size: 0,
          inferredCategory: 'folder',
          disposition: 'inspected',
        });
        continue;
      }
      const { category, ext } = inferCategory(item.name, deps);
      if (URL_SHORTCUT_EXTENSIONS.has(ext)) {
        if (item.size > MAX_URL_SHORTCUT_BYTES) {
          receipts.push({
            relativePath: item.relativePath,
            name: item.name,
            kind: 'file',
            size: item.size,
            inferredCategory: 'unsupported',
            disposition: 'rejected',
            reason: `shortcut_exceeds_limit: max ${MAX_URL_SHORTCUT_BYTES} bytes`,
          });
          continue;
        }
        try {
          const shortcutBytes = await fs.readFileBounded(item.fullPath, MAX_URL_SHORTCUT_BYTES);
          const shortcutUrl = extractUrlFromShortcutBytes(item.name, shortcutBytes);
          if (!shortcutUrl || (ext !== 'url' && !isBilibiliLectureShortcutUrl(shortcutUrl))) {
            receipts.push({
              relativePath: item.relativePath,
              name: item.name,
              kind: 'file',
              size: item.size,
              inferredCategory: 'unsupported',
              disposition: 'rejected',
              reason: 'non_bilibili_url_shortcut',
            });
            continue;
          }
        } catch (error) {
          receipts.push({
            relativePath: item.relativePath,
            name: item.name,
            kind: 'file',
            size: item.size,
            inferredCategory: 'unsupported',
            disposition: 'failed',
            reason: errorMessage(error),
          });
          continue;
        }
      }
      receipts.push({
        relativePath: item.relativePath,
        name: item.name,
        kind: 'file',
        size: item.size,
        inferredCategory: category,
        disposition: category === 'unsupported' ? 'rejected' : 'inspected',
        ...(category === 'unsupported' ? { reason: `unsupported_file_type: ${item.name}` } : {}),
      });
    }
    const summary = summarizeReceipts(receipts);
    const page = receipts.slice(offset, offset + limit);
    const hasMore = offset + page.length < receipts.length;
    return {
      success: true,
      mode: 'inspect',
      rootLabel,
      rootFolderId: request.targetFolderId ?? null,
      rootFolderTitle: null,
      rootFolderPath: null,
      totalEntries: summary.total,
      summary,
      limit,
      offset,
      hasMore,
      nextOffset: hasMore ? offset + page.length : null,
      entries: page,
      entityIds: [],
    };
  }

  if (request.toolContext?.isCancelled?.() === true) {
    throw new Error('CANCELLED: directory import cancelled before VFS mutation');
  }

  const baseTarget = resolveBaseTargetFolder(
    deps,
    request.targetFolderId ?? null,
    rootLabel,
    request.createSubfolder,
  );
  const folderMap = new Map<string, string | null>([['', baseTarget.folderId]]);
  const receipts: DirectoryEntryReceipt[] = [];
  const entityIds: string[] = [];
  if (baseTarget.createdEntityId !== null) entityIds.push(baseTarget.createdEntityId);

  const ensureRelativeFolder = (relDir: string): string | null => {
    const normalized = relDir.replace(/^\/+|\/+$/g, '');
    if (folderMap.has(normalized)) return folderMap.get(normalized) ?? null;
    const segments = normalized.split('/').filter((seg) => seg !== '');
    let currentRel = '';
    let parentFolderId = baseTarget.folderId;
    for (const seg of segments) {
      currentRel = currentRel === '' ? seg : `${currentRel}/${seg}`;
      const cached = folderMap.get(currentRel);
      if (cached !== undefined) {
        parentFolderId = cached;
        continue;
      }
      const { folder } = ensureChildFolder(deps, parentFolderId, seg);
      folderMap.set(currentRel, folder.id);
      parentFolderId = folder.id;
    }
    return parentFolderId;
  };

  const deadline = performance.now() + TOOL_IMPORT_BUDGET_MS;
  const importEntries = batchToolImport ? scanned.slice(offset, offset + limit) : scanned;
  for (const item of importEntries) {
    if (batchToolImport && receipts.length > 0 && performance.now() >= deadline) break;
    if (request.toolContext?.isCancelled?.() === true) {
      receipts.push({
        relativePath: item.relativePath,
        name: item.name,
        kind: item.kind,
        size: item.size,
        inferredCategory: item.kind === 'directory' ? 'folder' : inferCategory(item.name, deps).category,
        disposition: 'skipped',
        reason: 'cancelled_by_user',
      });
      continue;
    }

    if (item.preSkipReason !== undefined) {
      receipts.push({
        relativePath: item.relativePath,
        name: item.name,
        kind: item.kind,
        size: item.size,
        inferredCategory: item.kind === 'directory' ? 'folder' : 'unsupported',
        disposition: 'skipped',
        reason: item.preSkipReason,
      });
      continue;
    }

    if (item.kind === 'directory') {
      try {
        const slashIdx = item.relativePath.lastIndexOf('/');
        const parentRel = slashIdx < 0 ? '' : item.relativePath.slice(0, slashIdx);
        const parentFolderId = ensureRelativeFolder(parentRel);
        const { folder, created } = ensureChildFolder(deps, parentFolderId, item.name);
        folderMap.set(item.relativePath, folder.id);
        entityIds.push(folder.id);
        receipts.push({
          relativePath: item.relativePath,
          name: item.name,
          kind: 'directory',
          size: 0,
          inferredCategory: 'folder',
          disposition: created ? 'imported' : 'reused',
          entityType: 'folder',
          entityId: folder.id,
          targetFolderId: parentFolderId,
          placement: 'canonical',
        });
      } catch (error) {
        receipts.push({
          relativePath: item.relativePath,
          name: item.name,
          kind: 'directory',
          size: 0,
          inferredCategory: 'folder',
          disposition: 'failed',
          reason: errorMessage(error),
        });
      }
      continue;
    }

    const slashIdx = item.relativePath.lastIndexOf('/');
    const parentRel = slashIdx < 0 ? '' : item.relativePath.slice(0, slashIdx);
    let destinationFolderId: string | null;
    try {
      destinationFolderId = ensureRelativeFolder(parentRel);
    } catch (error) {
      receipts.push({
        relativePath: item.relativePath,
        name: item.name,
        kind: 'file',
        size: item.size,
        inferredCategory: inferCategory(item.name, deps).category,
        disposition: 'failed',
        reason: errorMessage(error),
      });
      continue;
    }

    const receipt = await importSingleFileEntry(
      deps,
      {
        kind: 'local',
        localPath: item.fullPath,
        name: item.name,
        size: item.size,
      },
      item.relativePath,
      destinationFolderId,
      spaceId,
      sessionId,
      request.toolContext,
      request.windowLabel ?? null,
    );
    if (receipt.entityId) entityIds.push(receipt.entityId);
    receipts.push(receipt);
  }

  const summary = summarizeReceipts(receipts);
  const page = batchToolImport ? receipts : receipts.slice(offset, offset + limit);
  const totalEntries = batchToolImport ? scanned.length : receipts.length;
  const hasMore = offset + page.length < totalEntries;
  return {
    success: summary.failed === 0,
    mode: 'import',
    rootLabel,
    rootFolderId: baseTarget.folderId,
    rootFolderTitle: baseTarget.folderTitle,
    rootFolderPath: baseTarget.folderPath,
    totalEntries,
    summary,
    limit,
    offset,
    hasMore,
    nextOffset: hasMore ? offset + page.length : null,
    entries: page,
    entityIds,
  };
}

async function executeStagedDirectoryImport(
  deps: DirectoryImportDeps,
  request: DirectoryImportRequest,
  mode: 'inspect' | 'import',
  limit: number,
  offset: number,
  spaceId: string | null,
  sessionId: string | null,
): Promise<DirectoryImportResult> {
  const stagedEntries = request.stagedEntries ?? [];
  const rootLabel = rustTrim(request.folderTitle ?? '') || 'Imported Folder';

  if (mode === 'inspect') {
    const receipts: DirectoryEntryReceipt[] = stagedEntries.map((item) => {
      const name = rustTrim(item.name ?? '') || path.basename(item.relativePath);
      const { category } = inferCategory(name, deps);
      return {
        relativePath: item.relativePath,
        name,
        kind: 'file',
        size: typeof item.size === 'number' && Number.isFinite(item.size) ? item.size : 0,
        inferredCategory: category,
        disposition: category === 'unsupported' ? 'rejected' : 'inspected',
      };
    });
    const summary = summarizeReceipts(receipts);
    const page = receipts.slice(offset, offset + limit);
    const hasMore = offset + page.length < receipts.length;
    return {
      success: true,
      mode: 'inspect',
      rootLabel,
      rootFolderId: request.targetFolderId ?? null,
      rootFolderTitle: null,
      rootFolderPath: null,
      totalEntries: summary.total,
      summary,
      limit,
      offset,
      hasMore,
      nextOffset: hasMore ? offset + page.length : null,
      entries: page,
      entityIds: [],
    };
  }

  const baseTarget = resolveBaseTargetFolder(
    deps,
    request.targetFolderId ?? null,
    rootLabel,
    request.createSubfolder,
  );
  const folderMap = new Map<string, string | null>([['', baseTarget.folderId]]);
  const receipts: DirectoryEntryReceipt[] = [];
  const entityIds: string[] = [];
  if (baseTarget.createdEntityId !== null) entityIds.push(baseTarget.createdEntityId);

  const ensureRelativeFolder = (relDir: string): string | null => {
    const normalized = relDir.replace(/^\/+|\/+$/g, '');
    if (folderMap.has(normalized)) return folderMap.get(normalized) ?? null;
    const segments = normalized.split('/').filter((seg) => seg !== '');
    let currentRel = '';
    let parentFolderId = baseTarget.folderId;
    for (const seg of segments) {
      currentRel = currentRel === '' ? seg : `${currentRel}/${seg}`;
      const cached = folderMap.get(currentRel);
      if (cached !== undefined) {
        parentFolderId = cached;
        continue;
      }
      const { folder, created } = ensureChildFolder(deps, parentFolderId, seg);
      folderMap.set(currentRel, folder.id);
      receipts.push({
        relativePath: currentRel,
        name: seg,
        kind: 'directory',
        size: 0,
        inferredCategory: 'folder',
        disposition: created ? 'imported' : 'reused',
        entityType: 'folder',
        entityId: folder.id,
        targetFolderId: parentFolderId,
        placement: 'canonical',
      });
      entityIds.push(folder.id);
      parentFolderId = folder.id;
    }
    return parentFolderId;
  };

  for (const item of stagedEntries) {
    let normalizedRel: string;
    try {
      normalizedRel = normalizeRuntimeRelativePath(item.relativePath).split(path.sep).join('/');
    } catch (error) {
      try {
        fs.takeStagedUpload(item.stagedUploadId).dispose();
      } catch (disposeError) {
        deps.log.warn('[VFS::directory-import] staged cleanup skipped: %s', errorMessage(disposeError));
      }
      receipts.push({
        relativePath: item.relativePath,
        name: rustTrim(item.name ?? '') || item.relativePath,
        kind: 'file',
        size: typeof item.size === 'number' ? item.size : 0,
        inferredCategory: 'unsupported',
        disposition: 'rejected',
        reason: `invalid_relative_path: ${errorMessage(error)}`,
      });
      continue;
    }
    const name = rustTrim(item.name ?? '') || path.basename(normalizedRel);
    if (isOsMetadataJunk(name)) {
      try {
        fs.takeStagedUpload(item.stagedUploadId).dispose();
      } catch (disposeError) {
        deps.log.warn('[VFS::directory-import] staged cleanup skipped: %s', errorMessage(disposeError));
      }
      receipts.push({
        relativePath: normalizedRel,
        name,
        kind: 'file',
        size: typeof item.size === 'number' ? item.size : 0,
        inferredCategory: 'unsupported',
        disposition: 'skipped',
        reason: 'system_metadata_ignored',
      });
      continue;
    }
    const slashIdx = normalizedRel.lastIndexOf('/');
    const parentRel = slashIdx < 0 ? '' : normalizedRel.slice(0, slashIdx);
    const destinationFolderId = ensureRelativeFolder(parentRel);
    const receipt = await importSingleFileEntry(
      deps,
      {
        kind: 'staged',
        stagedUploadId: item.stagedUploadId,
        name,
        size: typeof item.size === 'number' && Number.isFinite(item.size) ? item.size : 0,
        explicitMimeType: item.mimeType ?? null,
      },
      normalizedRel,
      destinationFolderId,
      spaceId,
      sessionId,
      request.toolContext,
      request.windowLabel ?? null,
    );
    if (receipt.entityId) entityIds.push(receipt.entityId);
    receipts.push(receipt);
  }

  const summary = summarizeReceipts(receipts);
  const page = receipts.slice(offset, offset + limit);
  const hasMore = offset + page.length < receipts.length;
  return {
    success: summary.failed === 0,
    mode: 'import',
    rootLabel,
    rootFolderId: baseTarget.folderId,
    rootFolderTitle: baseTarget.folderTitle,
    rootFolderPath: baseTarget.folderPath,
    totalEntries: summary.total,
    summary,
    limit,
    offset,
    hasMore,
    nextOffset: hasMore ? offset + page.length : null,
    entries: page,
    entityIds,
  };
}

export async function vfsImportDirectoryCommand(
  deps: DirectoryImportDeps,
  request: DirectoryImportRequest,
): Promise<DirectoryImportResult> {
  try {
    return await executeDirectoryImport(deps, request);
  } catch (error) {
    if (error instanceof CommandError) throw error;
    throw new CommandError(errorMessage(error));
  }
}
