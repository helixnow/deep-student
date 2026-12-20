import { randomUUID } from 'node:crypto';
import { lstat, mkdir, rename } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { ZipEntrySizeMismatchError, type ZipEntry } from '../../../../platform/zip/index.ts';
import { formatBackupProgressMessage, resolveBackupLocale } from '../progress-messages.ts';
import { ArchiveReader, allowPath, writeStreamToFile, type ArchiveIo } from '../zip-io.ts';
import {
  MAX_ARCHIVE_UNCOMPRESSED_BYTES,
  archiveEntries,
  copyWithActualSizeBudget,
  hasUnsealedDatabase,
  validateImportArchive,
} from '../zip-policy.ts';
import { precheckSealedPayloadPassword, unsealEncryptedSecrets } from './EncryptionStream.ts';
import { openArchive, validateImportedBackupDir } from './ManifestValidator.ts';
import {
  archiveIo,
  removeTempFile,
  zipCancelled,
  zipError,
  type ExtractBudget,
  type ZipImportProgress,
} from './shared.ts';

export async function prepareImportDestination(
  targetDir: string,
  relative: string,
  isDirectory: boolean,
): Promise<string> {
  let destination = targetDir;
  const components = relative.split('/');
  for (let index = 0; index < components.length; index++) {
    const component = components[index]!;
    if (component === '' || component === '.' || component === '..') {
      throw new Error(`ZIP 包含不安全路径: ${relative}`);
    }
    destination = join(destination, component);
    const isLast = index + 1 === components.length;
    let metadata;
    try {
      metadata = await lstat(destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && (!isLast || isDirectory)) {
        await mkdir(destination);
        const created = await lstat(destination);
        if (created.isSymbolicLink() || !created.isDirectory()) {
          throw new Error(`ZIP 解压目录创建后校验失败: ${destination}`);
        }
        continue;
      }
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && isLast) return destination;
      throw error;
    }
    if (metadata.isSymbolicLink()) throw new Error(`ZIP 解压目标路径不允许包含符号链接: ${relative}`);
    if (!isLast && !metadata.isDirectory()) throw new Error(`ZIP 解压目标父路径不是目录: ${destination}`);
    if (isLast && isDirectory && !metadata.isDirectory()) throw new Error(`ZIP 目录条目与现有文件冲突: ${destination}`);
    if (isLast && !isDirectory && !metadata.isFile()) throw new Error(`ZIP 文件条目与现有目录冲突: ${destination}`);
  }
  return destination;
}

export async function extractEntryAtomically(
  ctx: Context,
  io: ArchiveIo,
  reader: ArchiveReader,
  entry: ZipEntry,
  destination: string,
  budget: ExtractBudget,
): Promise<number> {
  const parent = dirname(destination);
  const temp = join(parent, `.${basename(destination)}.${randomUUID()}.tmp`);
  const remaining = MAX_ARCHIVE_UNCOMPRESSED_BYTES > budget.written
    ? MAX_ARCHIVE_UNCOMPRESSED_BYTES - budget.written
    : 0n;
  const handle = await io.files.openFile(temp, { mode: 'exclusive' });
  let closed = false;
  try {
    const source = await reader.openEntry(entry, {
      onData: (_bytes, total) => {
        if (BigInt(total) > remaining) {
          throw new Error(`ZIP 实际解压总量超限: > ${MAX_ARCHIVE_UNCOMPRESSED_BYTES} bytes`);
        }
      },
    });
    const position = await writeStreamToFile(source, handle);
    if (position !== entry.size) {
      throw new Error(`ZIP 条目实际大小与中央目录不一致: ${destination} expected=${entry.size}, actual=${position}`);
    }
    budget.written = copyWithActualSizeBudget(BigInt(position), budget.written, MAX_ARCHIVE_UNCOMPRESSED_BYTES);
    await handle.sync();
    await handle.close();
    closed = true;
    await rename(temp, destination);
    return position;
  } catch (error) {
    if (!closed) await handle.close().catch(() => undefined);
    await removeTempFile(ctx, temp);
    if (error instanceof ZipEntrySizeMismatchError) {
      throw new Error(
        `ZIP 条目实际大小与中央目录不一致: ${destination} expected=${error.expected}, actual=${error.actual}`,
      );
    }
    throw zipError(error);
  }
}

export interface ImportOptions {
  password: string | null;
  skipExisting: boolean;
  onLegacyPartialEncryption?: () => void;
  onLegacyAnkiMediaMissing?: () => void;
  onProgress: (progress: ZipImportProgress) => void;
  isCancelled: () => boolean;
}

/** A previous run may have written a different revision with exactly the same byte length. */
async function matchesArchivedEntry(io: ArchiveIo, path: string, entry: ZipEntry): Promise<boolean> {
  const file = await io.files.openFile(path);
  try {
    if (file.size !== entry.size) return false;
    let crc = 0;
    for (let offset = 0; offset < file.size;) {
      const bytes = await file.read(offset, Math.min(1 << 20, file.size - offset));
      if (bytes.length === 0) return false;
      crc = io.codec.crc32(bytes, crc);
      offset += bytes.length;
    }
    return crc === entry.crc32;
  } finally { await file.close(); }
}

export async function importBackupFromZip(
  ctx: Context,
  zipPath: string,
  targetDir: string,
  options: ImportOptions,
): Promise<number> {
  const locale = resolveBackupLocale(ctx);
  const { onProgress, isCancelled } = options;
  onProgress({
    phase: 'scan',
    progress: 0,
    processedFiles: 0,
    totalFiles: 0,
    currentFile: null,
    message: formatBackupProgressMessage(locale, 'zip.import.validating'),
  });
  if (isCancelled()) throw zipCancelled('导入');

  const io = archiveIo(ctx);
  const revokes: Array<() => void> = [];
  let reader: ArchiveReader;
  try {
    revokes.push(await allowPath(io.files, zipPath));
    revokes.push(await allowPath(io.files, targetDir));
    reader = await openArchive(io, zipPath);
  } catch (error) {
    for (const revoke of revokes) revoke();
    throw error;
  }
  try {
    const entries = archiveEntries(reader);
    validateImportArchive(entries);
    await precheckSealedPayloadPassword(ctx, io, reader, options.password, options.skipExisting);

    const totalFiles = entries.length;
    onProgress({
      phase: 'scan',
      progress: 5,
      processedFiles: 0,
      totalFiles,
      currentFile: null,
      message: formatBackupProgressMessage(locale, 'zip.import.validated', { totalFiles }),
    });
    if (isCancelled()) throw zipCancelled('导入');

    await mkdir(targetDir, { recursive: true });
    const targetMetadata = await lstat(targetDir);
    if (targetMetadata.isSymbolicLink() || !targetMetadata.isDirectory()) {
      throw new Error(`ZIP 解压目标必须是普通目录: ${targetDir}`);
    }

    let fileCount = 0;
    let skippedCount = 0;
    const budget: ExtractBudget = { written: 0n };
    const extractRange = 75;
    for (let index = 0; index < entries.length; index++) {
      if (isCancelled()) throw zipCancelled('导入');
      const entry = entries[index]!;
      const outpath = await prepareImportDestination(targetDir, entry.name, entry.isDirectory);
      const currentProgress = totalFiles > 0
        ? 5 + (index / totalFiles) * extractRange
        : 5 + extractRange;

      if (options.skipExisting && !entry.isDirectory) {
        const lower = entry.name.toLowerCase();
        const isDbFile = lower.endsWith('.db');
        const isManifest = basename(entry.name).toLowerCase() === 'manifest.json';
        if (!isDbFile && !isManifest) {
          try {
            const metadata = await lstat(outpath);
            if (metadata.isSymbolicLink() || !metadata.isFile()) {
              throw new Error(`断点续传目标不是普通文件: ${outpath}`);
            }
            if (metadata.size === entry.size && await matchesArchivedEntry(io, outpath, entry.entry)) {
              skippedCount += 1;
              fileCount += 1;
              onProgress({
                phase: 'extract',
                progress: currentProgress,
                processedFiles: index,
                totalFiles,
                currentFile: entry.name,
                message: formatBackupProgressMessage(locale, 'zip.import.skipping_existing', {
                  entry: entry.name,
                  index: index + 1,
                  total: totalFiles,
                }),
              });
              continue;
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        }
      }

      onProgress({
        phase: 'extract',
        progress: currentProgress,
        processedFiles: index,
        totalFiles,
        currentFile: entry.name,
        message: formatBackupProgressMessage(locale, 'zip.import.extracting_entry', {
          entry: entry.name,
          index: index + 1,
          total: totalFiles,
        }),
      });
      if (entry.isDirectory) continue;

      await extractEntryAtomically(ctx, io, reader, entry.entry, outpath, budget);
      fileCount += 1;
    }
    if (skippedCount > 0) {
      ctx.logger('backup').info(`断点续传：跳过 ${skippedCount} 个已存在文件，新解压 ${fileCount - skippedCount} 个文件`);
    }

    onProgress({
      phase: 'verify',
      progress: 80,
      processedFiles: fileCount,
      totalFiles,
      currentFile: null,
      message: formatBackupProgressMessage(locale, 'zip.import.verifying_extracted'),
    });
    if (isCancelled()) throw zipCancelled('导入');

    const unsealed = await unsealEncryptedSecrets(ctx, io, targetDir, options.password, {
      prepareImportDestination,
      extractEntryAtomically,
    });
    if (unsealed) {
      onProgress({
        phase: 'verify',
        progress: 84,
        processedFiles: fileCount,
        totalFiles,
        currentFile: null,
        message: formatBackupProgressMessage(locale, 'zip.import.unsealed_verifying'),
      });
    }
    const { legacyAnkiMediaMissing } = await validateImportedBackupDir(ctx, targetDir, unsealed);
    if (isCancelled()) throw zipCancelled('导入');
    if (unsealed && hasUnsealedDatabase(entries)) options.onLegacyPartialEncryption?.();
    if (legacyAnkiMediaMissing) options.onLegacyAnkiMediaMissing?.();

    onProgress({
      phase: 'verify',
      progress: 90,
      processedFiles: fileCount,
      totalFiles,
      currentFile: null,
      message: formatBackupProgressMessage(locale, 'zip.import.verification_complete'),
    });
    onProgress({
      phase: 'completed',
      progress: 100,
      processedFiles: fileCount,
      totalFiles,
      currentFile: null,
      message: formatBackupProgressMessage(locale, 'zip.import.completed_extracted', { fileCount }),
    });
    return fileCount;
  } finally {
    await reader.close();
    for (const revoke of revokes) revoke();
  }
}
