import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, readdir, realpath, rename, rm, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { FileError, type FilesService } from '../../../../platform/files/api.ts';
import {
  ZipFormatError,
  fileZipSink,
  fileZipSource,
  nodeZipCodec,
  type ZipCompressionMethod,
} from '../../../../platform/zip/index.ts';
import { ioMessage, isPathWithin } from '../io.ts';
import { isPortableExcludedRelativePath, isPortableExportExcluded } from '../zip-policy.ts';
import type { ArchiveFiles, ArchiveIo, ArchiveWriter } from '../zip-io.ts';
import { indexManifestFiles, type BackupManifest } from '../manifest-model.ts';

export const PORTABLE_ZIP_PASSWORD_NOT_NEEDED_MESSAGE =
  '该 ZIP 不是加密全保真备份，无需提供备份密码；请去掉密码后重试导入';

export const KEY_SEED_RELATIVE_PATH = 'crypto/.secure/.key_seed';
export const MIN_ENCRYPTION_PASSWORD_CHARS = 8;

export interface ZipExportOptions {
  compressionLevel: number;
  outputPath?: string | null;
  includeChecksums: boolean;
  encryptionPassword?: string | null;
  sealFullArchive?: boolean;
  deleteSourceOnSuccess?: boolean;
  beforePublish?: () => void;
  /** 未加密便携 ZIP 导出时排除回收站软删除内容 */
  excludeTrash?: boolean;
}

export interface ZipExportResult {
  zipPath: string;
  totalSize: number;
  compressedSize: number;
  fileCount: number;
  durationMs: number;
  zipChecksum: string;
}

export type ZipExportPhase = 'seal' | 'scan' | 'compress' | 'finalize' | 'completed';

export interface ZipExportProgress {
  phase: ZipExportPhase;
  progress: number;
  processedFiles: number;
  totalFiles: number;
  currentFile: string | null;
  message: string;
}

export type ZipImportPhase = 'scan' | 'extract' | 'verify' | 'completed';

export interface ZipImportProgress {
  phase: ZipImportPhase;
  progress: number;
  processedFiles: number;
  totalFiles: number;
  currentFile: string | null;
  message: string;
}

export interface WalkEntry {
  relative: string;
  absolute: string;
  isDirectory: boolean;
  size: number;
  sha256?: string | null;
}

export interface ExtractBudget {
  written: bigint;
}

export function compressionRatio(result: Pick<ZipExportResult, 'totalSize' | 'compressedSize'>): number {
  if (result.totalSize === 0) return 0;
  return 1 - result.compressedSize / result.totalSize;
}

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function zipCancelled(action: '导出' | '导入'): NodeJS.ErrnoException {
  return Object.assign(new Error(`IO error: 用户取消${action}`), { code: 'EINTR' });
}

export function zipError(error: unknown): Error {
  if (error instanceof ZipFormatError) {
    return new Error(error.kind === 'Io' ? `IO error: ${error.message}` : `ZIP error: ${error.message}`);
  }
  return error instanceof Error ? error : new Error(String(error));
}

const directFiles: ArchiveFiles = {
  async openFile(path, options = {}) {
    const handle = await open(path, options.mode === 'exclusive' ? 'wx' : 'r');
    try {
      const info = await handle.stat();
      if (info.isDirectory()) {
        throw new FileError('IsADirectory', 'openFile', path, 'Is a directory (os error 21)', { osCode: 'EISDIR' });
      }
      const source = fileZipSource(handle, info.size);
      const sink = fileZipSink(handle);
      return {
        size: info.size,
        read: source.read,
        write: sink.write,
        sync: () => handle.sync(),
        close: () => handle.close(),
      };
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw error;
    }
  },
  rm: (path, options) => rm(path, options),
};

export function archiveIo(ctx: Context): ArchiveIo {
  return { files: (ctx.get('files') as FilesService | undefined) ?? directFiles, codec: nodeZipCodec };
}

export async function removeTempFile(ctx: Context, path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    ctx.logger('backup').warn(`清理临时文件失败 ${path}: ${ioMessage(error)}`);
  }
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function canonicalizeAllowingMissing(path: string): Promise<string> {
  const missing: string[] = [];
  let current = resolve(path);
  for (;;) {
    try {
      return join(await realpath(current), ...missing.reverse());
    } catch (error) {
      const parent = dirname(current);
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === current) throw error;
      missing.push(basename(current));
      current = parent;
    }
  }
}

export async function ensureZipOutputOutsideSource(sourceDir: string, outputPath: string): Promise<void> {
  const canonicalSource = await realpath(sourceDir);
  const resolvedOutput = join(await canonicalizeAllowingMissing(dirname(resolve(outputPath))), basename(outputPath));
  if (isPathWithin(canonicalSource, resolvedOutput)) {
    throw new Error(`ZIP 输出路径不能位于备份源目录内: ${outputPath}`);
  }
  if (await pathExists(outputPath)) {
    if (isPathWithin(canonicalSource, await realpath(outputPath))) {
      throw new Error(`ZIP 输出路径不能指向备份源目录内: ${outputPath}`);
    }
  }
}

export async function walkExportEntries(
  root: string,
  manifest: BackupManifest,
  options: { includePortableExcluded?: boolean } = {},
): Promise<WalkEntry[]> {
  const entries: WalkEntry[] = [];
  const includePortableExcluded = options.includePortableExcluded === true;
  const pending = indexManifestFiles(manifest);
  if (!includePortableExcluded) {
    for (const path of pending.keys()) if (isPortableExportExcluded(path)) pending.delete(path);
    for (const asset of manifest.assets?.files ?? []) if (isPortableExportExcluded(asset.original_path)) pending.delete(asset.relative_path);
  }
  const visit = async (dir: string, prefix: string): Promise<void> => {
    for (const name of (await readdir(dir)).sort()) {
      const absolute = join(dir, name);
      const rel = prefix === '' ? name : `${prefix}/${name}`;
      if (!includePortableExcluded && isPortableExcludedRelativePath(rel)) continue;
      if (rel.toLowerCase() === 'checksums.sha256') continue;
      const metadata = await lstat(absolute);
      if (metadata.isSymbolicLink()) throw new Error(`导出期间发现符号链接: ${absolute}`);
      if (metadata.isDirectory()) {
        entries.push({ relative: rel, absolute, isDirectory: true, size: 0 });
        const count = entries.length;
        await visit(absolute, rel);
        if (entries.length === count) entries.pop();
      } else if (metadata.isFile()) {
        const declared = pending.get(rel);
        // Never archive unlisted sidecars, credentials or other files left beside a snapshot.
        if (!declared && rel !== 'manifest.json') continue;
        if (declared && rel !== KEY_SEED_RELATIVE_PATH && metadata.size !== declared.size) {
          throw new Error(`备份文件大小与清单不符: ${rel}`);
        }
        pending.delete(rel);
        entries.push({ relative: rel, absolute, isDirectory: false, size: metadata.size, sha256: declared?.sha256 });
      } else {
        throw new Error(`备份目录包含非常规文件: ${absolute}`);
      }
    }
  };
  await visit(root, '');
  if (pending.size) throw new Error(`备份缺少清单中声明的文件: ${pending.keys().next().value}`);
  return entries;
}

/** Compare the exact bytes written to either ZIP layer, including when checksums.sha256 is disabled. */
export async function writeVerifiedZipFile(
  writer: ArchiveWriter, file: WalkEntry, compression: ZipCompressionMethod, isCancelled: () => boolean,
): Promise<string> {
  const current = await lstat(file.absolute);
  if (current.isSymbolicLink() || !current.isFile()) throw new Error(`导出文件在读取前变为非常规条目: ${file.absolute}`);
  const hash = createHash('sha256');
  const written = await writer.addFile(file.relative, file.absolute, {
    compression,
    verifyOpened: (size, regular) => {
      if (!regular || size !== file.size) throw new Error(`导出文件在打开期间发生变化: ${file.absolute}`);
    },
    onData: chunk => {
      if (isCancelled()) throw zipCancelled('导出');
      hash.update(chunk);
    },
  });
  if (written.size !== file.size) throw new Error(`导出文件读取大小变化: ${file.absolute} expected=${file.size}, actual=${written.size}`);
  const digest = hash.digest('hex');
  if (file.sha256 && digest !== file.sha256.toLowerCase()) throw new Error(`备份文件 SHA-256 与清单不符: ${file.relative}`);
  return digest;
}

export async function walkActualFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const visit = async (dir: string, prefix: string): Promise<void> => {
    for (const name of await readdir(dir)) {
      const absolute = join(dir, name);
      const rel = prefix === '' ? name : `${prefix}/${name}`;
      const metadata = await lstat(absolute);
      if (metadata.isSymbolicLink()) throw new Error(`ZIP 解压结果包含非常规文件: ${absolute}`);
      if (metadata.isDirectory()) await visit(absolute, rel);
      else if (metadata.isFile()) files.push(rel);
      else throw new Error(`ZIP 解压结果包含非常规文件: ${absolute}`);
    }
  };
  await visit(root, '');
  return files;
}

/** Keep the checkpoint's directory reachable even if a second interruption stops cleanup. */
export async function quarantineInterruptedWrites(stage: string): Promise<void> {
  const parent = dirname(stage);
  const prefix = `.${basename(stage)}.`;
  // A crash may leave a fragment beside the checkpoint after rename and before removal.
  const suffix = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\.interrupted$/;
  for (const entry of await readdir(parent, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.startsWith(prefix) && suffix.test(entry.name.slice(prefix.length))) {
      await rm(join(parent, entry.name), { force: true });
    }
  }

  const files = await walkActualFiles(stage);
  const fragments = files.filter(path => /^\..+\.[\da-f-]{36}\.tmp$/i.test(basename(path)));
  for (const fragment of fragments) {
    const quarantine = join(parent, `${prefix}${randomUUID()}.interrupted`);
    await rename(join(stage, fragment), quarantine);
    await rm(quarantine, { force: true });
  }
}
