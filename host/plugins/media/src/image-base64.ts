/**
 * `src/commands.rs:8494 get_image_as_base64` → `dstu-storage/src/file_manager.rs:389`.
 * Accepts app-relative paths plus `file://` / `tauri://` / `asset://` URLs, then
 * confines the resolved file to the app data directory before building a data URL.
 */
import type { Context } from '@deepseek-ai/cordis';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { hostPath as path } from '../../../platform/util/path.ts';
import { AppError } from '../../../platform/errors/api.ts';
import type { VfsDatabase } from '../../vfs/api.ts';
import { containedBlobPath } from '../../vfs-index/api.ts';
import { resolveVfsImageLookup } from '../repository/textbook-files.ts';

export const MAX_NOTE_EXPORT_IMAGE_BYTES = 50 * 1024 * 1024;
const MAX_INLINE_IMAGE_BASE64_CHARS = Math.ceil(MAX_NOTE_EXPORT_IMAGE_BYTES / 3) * 4 + 64;

const NOTE_EXPORT_ALLOWED_SUBTREES = new Set(['notes_assets', 'images']);
const NOTE_EXPORT_IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
};
const ALLOWED_VFS_IMAGE_MIMES = new Set(Object.values(NOTE_EXPORT_IMAGE_MIME_BY_EXT));
const VFS_IMAGE_SCHEME_RE = /^vfs:\/\/([A-Za-z0-9._-]{1,128})$/i;

/**
 * Resolve the active data-space slot directory (`notes_assets/` & `images/` live here on desktop),
 * preferring `fileManagerPaths.getPersistentAppDataDir()` and `storage.locations.activeDir`
 * while safely falling back to `ctx.paths.appDataDir` when unit tests inject throwing storage proxies.
 */
export function resolveActiveAppDataDir(ctx: Context): string {
  const fm = ctx.get('fileManagerPaths') as { getPersistentAppDataDir?: () => string } | undefined;
  let resolved: string | null = null;
  if (typeof fm?.getPersistentAppDataDir === 'function') {
    try {
      const dir = fm.getPersistentAppDataDir();
      if (typeof dir === 'string' && dir.length > 0) resolved = dir;
    } catch {
      resolved = null;
    }
  }
  if (resolved !== null) return resolved;
  try {
    const locations = (ctx.storage as { locations?: unknown } | undefined)?.locations;
    if (locations !== null && typeof locations === 'object') {
      const activeDir = (locations as { activeDir?: unknown }).activeDir;
      if (typeof activeDir === 'string' && activeDir.length > 0) resolved = activeDir;
    }
  } catch {
    resolved = null;
  }
  return resolved ?? ctx.paths.appDataDir;
}

export class ImageBase64Error extends Error {
  readonly appError: ReturnType<typeof AppError.validation>;

  constructor(error: ReturnType<typeof AppError.validation>) {
    super(error.message);
    this.name = 'ImageBase64Error';
    this.appError = error;
  }
}

function hexValue(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  return -1;
}

/** `urlencoding::decode`：百分号转义非 UTF-8 序列时返回原文（Rust 的 `.unwrap_or_else`）。 */
export function urlDecodeLossy(raw: string): string {
  const bytes: number[] = [];
  for (let index = 0; index < raw.length;) {
    const code = raw.charCodeAt(index);
    if (code === 0x25 && index + 2 < raw.length) {
      const high = hexValue(raw.charCodeAt(index + 1));
      const low = hexValue(raw.charCodeAt(index + 2));
      if (high >= 0 && low >= 0) {
        bytes.push(high * 16 + low);
        index += 3;
        continue;
      }
    }
    const char = String.fromCodePoint(raw.codePointAt(index)!);
    bytes.push(...Buffer.from(char, 'utf8'));
    index += char.length;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes));
  } catch {
    return raw;
  }
}

/** Rust `Path::starts_with`（按路径组件比较，不是字符串前缀）。 */
function pathStartsWith(candidate: string, base: string): boolean {
  const relative = path.relative(base, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function requestedPath(appDataDir: string, relativePath: string): string {
  let raw = relativePath;
  if (raw.startsWith('tauri://localhost/')) raw = raw.replace('tauri://localhost/', '/');
  else if (raw.startsWith('tauri://')) raw = raw.replace('tauri://', '/');
  if (raw.startsWith('asset://localhost/')) raw = raw.replace('asset://localhost/', '/');
  else if (raw.startsWith('asset://')) raw = raw.replace('asset://', '/');
  if (raw.startsWith('file:///')) raw = raw.replace('file:///', '/');
  else if (raw.startsWith('file://')) raw = raw.replace('file://', '/');

  let decoded = urlDecodeLossy(raw);
  if (!decoded.startsWith('/')
    && (decoded.startsWith('Users/') || decoded.startsWith('home/')
      || decoded.startsWith('Volumes/') || decoded.startsWith('private/')
      || decoded.startsWith('var/'))) {
    decoded = `/${decoded}`;
  }
  const looksWindowsDrive = decoded.length > 2 && decoded[1] === ':'
    && (decoded[2] === '/' || decoded[2] === '\\');
  const absolute = path.isAbsolute(decoded) || looksWindowsDrive;
  return absolute ? decoded : path.join(appDataDir, decoded);
}

/** `FileManager::infer_mime_from_path`（扩展名大小写不敏感，默认 jpeg）。 */
export function inferImageMime(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  if (lower.endsWith('.heic')) return 'image/heic';
  if (lower.endsWith('.heif')) return 'image/heif';
  return 'image/jpeg';
}

/** `FileManager::get_image_as_base64`：返回 `data:<mime>;base64,<payload>`。 */
export async function getImageAsBase64(appDataDir: string, relativePath: string): Promise<string> {
  const requested = requestedPath(appDataDir, relativePath);
  let base: string;
  try {
    base = realpathSync(appDataDir);
  } catch (error) {
    throw new ImageBase64Error(AppError.file_system(
      `解析app_data_dir失败: ${error instanceof Error ? error.message : String(error)}`));
  }
  let canonical = requested;
  try { canonical = realpathSync(requested); } catch { canonical = requested; }
  if (!pathStartsWith(canonical, base)) {
    throw new ImageBase64Error(AppError.validation('拒绝访问：超出应用数据目录'));
  }
  if (!existsSync(canonical)) {
    throw new ImageBase64Error(AppError.not_found(`图片文件不存在: ${canonical}`));
  }
  try {
    const stat = statSync(canonical);
    if (stat.isFile() && stat.size > MAX_NOTE_EXPORT_IMAGE_BYTES) {
      throw new ImageBase64Error(AppError.validation('拒绝访问：图片文件超过 50 MB 上限'));
    }
  } catch (error) {
    if (error instanceof ImageBase64Error) throw error;
    throw new ImageBase64Error(AppError.file_system(
      `读取图片文件失败: ${error instanceof Error ? error.message : String(error)}`));
  }
  let bytes: Buffer;
  try {
    bytes = await readFile(canonical);
  } catch (error) {
    throw new ImageBase64Error(AppError.file_system(
      `读取图片文件失败: ${error instanceof Error ? error.message : String(error)}`));
  }
  return `data:${inferImageMime(canonical)};base64,${bytes.toString('base64')}`;
}

function strictWhitelistedImageMime(
  fileNameOrPath: string,
  explicitMime?: string | null,
): string | null {
  const normalizedMime = typeof explicitMime === 'string' ? explicitMime.trim().toLowerCase() : '';
  if (ALLOWED_VFS_IMAGE_MIMES.has(normalizedMime)) return normalizedMime;
  const ext = path.extname(fileNameOrPath).toLowerCase();
  return NOTE_EXPORT_IMAGE_MIME_BY_EXT[ext] ?? null;
}

export interface NoteExportImageDeps {
  readonly activeDir: string;
  readonly vfsDatabase?: VfsDatabase | undefined;
}

/**
 * Hardened image reader for `notes_export_docx`:
 * 1. Resolves `vfs://<fileId>` via `files`/`blobs` (whitelisted raster image MIME/extension + `containedBlobPath` + <= 50 MB).
 * 2. Confines local / `asset://` / `tauri://` / `file://` paths via `realpathSync` strictly under `<activeDir>/{notes_assets,images}/...`,
 *    enforcing standard raster image extensions and `stat.size <= 50 MB` before reading bytes.
 */
export async function getNoteExportImageAsBase64(
  deps: NoteExportImageDeps,
  rawSrc: string,
): Promise<string> {
  const trimmed = rawSrc.trim();
  const vfsMatch = VFS_IMAGE_SCHEME_RE.exec(trimmed);
  if (vfsMatch !== null) {
    const fileId = vfsMatch[1]!;
    if (deps.vfsDatabase === undefined) {
      throw new ImageBase64Error(AppError.configuration('VFS 数据库未提供，无法读取 vfs:// 图片资产'));
    }
    const conn = deps.vfsDatabase.getConnSafe();
    const record = resolveVfsImageLookup(conn, fileId);
    if (record === null) {
      throw new ImageBase64Error(AppError.not_found(`VFS 图片不存在: ${fileId}`));
    }
    const mime = strictWhitelistedImageMime(
      record.blobRelativePath ?? record.fileName,
      record.mimeType ?? record.blobMimeType,
    );
    if (mime === null) {
      throw new ImageBase64Error(AppError.validation(`拒绝导出非白名单图片格式: ${record.fileName}`));
    }
    if (record.blobRelativePath !== null) {
      const blobPath = containedBlobPath(deps.vfsDatabase.blobsDir(), record.blobRelativePath, realpathSync);
      if (blobPath === null || !existsSync(blobPath)) {
        throw new ImageBase64Error(AppError.not_found(`VFS 图片 Blob 不存在: ${fileId}`));
      }
      const stat = statSync(blobPath);
      if (!stat.isFile()) {
        throw new ImageBase64Error(AppError.validation('VFS 图片路径不是普通文件'));
      }
      if (stat.size > MAX_NOTE_EXPORT_IMAGE_BYTES) {
        throw new ImageBase64Error(AppError.validation('VFS 图片超过 50 MB 导出上限'));
      }
      const bytes = await readFile(blobPath);
      return `data:${mime};base64,${bytes.toString('base64')}`;
    }
    if (record.inlineData !== null) {
      if (record.inlineData.length > MAX_INLINE_IMAGE_BASE64_CHARS) {
        throw new ImageBase64Error(AppError.validation('VFS 内联图片超过 50 MB 导出上限'));
      }
      return record.inlineData.startsWith('data:')
        ? record.inlineData
        : `data:${mime};base64,${record.inlineData}`;
    }
    throw new ImageBase64Error(AppError.not_found(`VFS 图片无可用数据: ${fileId}`));
  }

  let base: string;
  try {
    base = realpathSync(deps.activeDir);
  } catch (error) {
    throw new ImageBase64Error(AppError.file_system(
      `解析活动数据目录失败: ${error instanceof Error ? error.message : String(error)}`));
  }

  const requested = requestedPath(deps.activeDir, trimmed);
  let canonical = requested;
  let exists = false;
  try {
    canonical = realpathSync(requested);
    exists = true;
  } catch {
    canonical = path.resolve(requested);
  }

  if (!pathStartsWith(canonical, base)) {
    throw new ImageBase64Error(AppError.validation('拒绝访问：超出活动数据目录'));
  }

  const rel = path.relative(base, canonical);
  const relSegments = rel.split(/[\\/]/).filter(seg => seg.length > 0);
  if (
    relSegments.length < 2
    || !NOTE_EXPORT_ALLOWED_SUBTREES.has(relSegments[0]!)
    || relSegments.includes('..')
  ) {
    throw new ImageBase64Error(AppError.validation('拒绝访问：仅允许读取 notes_assets 或 images 子目录内的图片'));
  }

  const mime = strictWhitelistedImageMime(canonical);
  if (mime === null) {
    throw new ImageBase64Error(AppError.validation('拒绝访问：不支持的导出图片扩展名'));
  }

  if (!exists || !existsSync(canonical)) {
    throw new ImageBase64Error(AppError.not_found(`图片文件不存在: ${canonical}`));
  }

  let stat;
  try {
    stat = statSync(canonical);
  } catch (error) {
    throw new ImageBase64Error(AppError.file_system(
      `读取图片状态失败: ${error instanceof Error ? error.message : String(error)}`));
  }
  if (!stat.isFile()) {
    throw new ImageBase64Error(AppError.validation('拒绝访问：目标不是普通图片文件'));
  }
  if (stat.size > MAX_NOTE_EXPORT_IMAGE_BYTES) {
    throw new ImageBase64Error(AppError.validation('拒绝访问：图片文件超过 50 MB 上限'));
  }

  let bytes: Buffer;
  try {
    bytes = await readFile(canonical);
  } catch (error) {
    throw new ImageBase64Error(AppError.file_system(
      `读取图片文件失败: ${error instanceof Error ? error.message : String(error)}`));
  }
  return `data:${mime};base64,${bytes.toString('base64')}`;
}
