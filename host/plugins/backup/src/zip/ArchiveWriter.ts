import { createHash, randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, mkdtemp, open, rename, rm, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { rustTrim } from '../../../../platform/util/portable.ts';
import type { ZipCompressionMethod } from '../../../../platform/zip/index.ts';
import { purgeSoftDeletedRowsFromStagedDb } from '../../repository/zip-trash-purge.ts';
import { purgeAndCompactFts5 } from '../backup-manager.ts';
import { ioMessage } from '../io.ts';
import { loadManifest, sha256FileFullAsync, type BackupManifest } from '../manifest.ts';
import { formatBackupProgressMessage, resolveBackupLocale } from '../progress-messages.ts';
import { ENCRYPTED_SECRETS_ENTRY } from '../zip-codes.ts';
import { ArchiveWriter, allowPath } from '../zip-io.ts';
import {
  MAX_ARCHIVE_FILES,
  MAX_ARCHIVE_UNCOMPRESSED_BYTES,
  isPortableExcludedRelativePath,
} from '../zip-policy.ts';
import { buildSealedSecretsPayload, type SealedPayload } from './EncryptionStream.ts';
import { portableManifestBytes, validateArchivePath } from './ManifestValidator.ts';
import {
  MIN_ENCRYPTION_PASSWORD_CHARS,
  archiveIo,
  ensureZipOutputOutsideSource,
  pathExists,
  removeTempFile,
  sha256Bytes,
  walkExportEntries,
  zipCancelled,
  type WalkEntry,
  type ZipExportOptions,
  type ZipExportProgress,
  type ZipExportResult,
} from './shared.ts';

const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');

async function isSqliteFile(path: string): Promise<boolean> {
  const handle = await open(path, 'r');
  try {
    const buf = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buf, 0, 16, 0);
    return bytesRead === 16 && buf.equals(SQLITE_HEADER_MAGIC);
  } catch (_err) {
    return false;
  } finally {
    await handle.close();
  }
}

async function stageTrashExcludedDatabases(
  ctx: Context,
  entries: WalkEntry[],
  manifest: BackupManifest,
): Promise<{
  stageDir: string;
  entries: WalkEntry[];
  manifest: BackupManifest;
} | null> {
  const dbEntries = entries.filter(
    entry => !entry.isDirectory && entry.relative.endsWith('.db') && !isPortableExcludedRelativePath(entry.relative),
  );
  if (dbEntries.length === 0) return null;

  const stageDir = await mkdtemp(join(tmpdir(), 'ds-zip-clean-'));
  const replacements = new Map<string, { absolute: string; size: number; sha256: string }>();
  try {
    for (const entry of dbEntries) {
      if (!(await isSqliteFile(entry.absolute))) continue;
      const dest = join(stageDir, entry.relative);
      await mkdir(dirname(dest), { recursive: true });
      await copyFile(entry.absolute, dest);
      for (const sidecar of ['-wal', '-shm']) {
        if (await pathExists(`${entry.absolute}${sidecar}`)) {
          await copyFile(`${entry.absolute}${sidecar}`, `${dest}${sidecar}`);
        }
      }
      purgeSoftDeletedRowsFromStagedDb(dest, purgeAndCompactFts5);
      for (const sidecar of ['-wal', '-shm']) {
        await unlink(`${dest}${sidecar}`).catch(() => undefined);
      }
      const newSize = (await stat(dest)).size;
      const newSha = await sha256FileFullAsync(dest);
      replacements.set(entry.relative, { absolute: dest, size: newSize, sha256: newSha });
    }
    if (replacements.size === 0) {
      await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
      return null;
    }
    const nextManifest = structuredClone(manifest);
    for (const file of nextManifest.files) {
      const rep = replacements.get(file.path);
      if (!rep) continue;
      file.size = rep.size;
      file.sha256 = rep.sha256;
    }
    if (nextManifest.coverage) {
      for (const domain of Object.values(nextManifest.coverage.domains)) {
        if (domain.paths.some(path => replacements.has(path))) {
          domain.total_size = domain.paths.reduce((sum, path) => {
            const rep = replacements.get(path);
            if (rep) return sum + rep.size;
            const file = nextManifest.files.find(candidate => candidate.path === path);
            return sum + (file?.size ?? 0);
          }, 0);
        }
      }
    }
    const nextEntries = entries.map(entry => {
      const rep = replacements.get(entry.relative);
      return rep ? { ...entry, absolute: rep.absolute, size: rep.size } : entry;
    });
    return { stageDir, entries: nextEntries, manifest: nextManifest };
  } catch (error) {
    ctx.logger('backup').warn(`清理未加密 ZIP 回收站数据时回退清理临时目录: ${ioMessage(error)}`);
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function exportBackupToZip(
  ctx: Context,
  backupDir: string,
  options: ZipExportOptions,
  onProgress: (progress: ZipExportProgress) => void,
  isCancelled: () => boolean,
): Promise<ZipExportResult> {
  const start = performance.now();
  let metadata;
  try {
    metadata = await lstat(backupDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Backup directory not found: ${backupDir}`);
    }
    throw error;
  }
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    throw new Error('备份路径必须是普通目录，不能是文件或符号链接');
  }
  if (options.compressionLevel > 9) {
    throw new Error(`Invalid compression level: ${options.compressionLevel} (must be 0-9)`);
  }
  if (isCancelled()) throw zipCancelled('导出');

  const locale = resolveBackupLocale(ctx);
  const io = archiveIo(ctx);
  const revokes: Array<() => void> = [];
  let sealed: SealedPayload | null = null;
  let stagedCleanDir: string | null = null;
  try {
    revokes.push(await allowPath(io.files, backupDir));
    const hasExplicitPassword = typeof options.encryptionPassword === 'string';
    const encryptionPassword = hasExplicitPassword ? options.encryptionPassword! : null;
    if (hasExplicitPassword && rustTrim(encryptionPassword!) === '') {
      throw new Error(
        `[E_CLOUD_ENCRYPTION_PASSWORD_TOO_SHORT] 备份密码至少需要 ${MIN_ENCRYPTION_PASSWORD_CHARS} 个字符（不能为空白）`,
      );
    }
    if (options.sealFullArchive === true && encryptionPassword === null) {
      throw new Error('[E_CLOUD_ENCRYPTION_PASSWORD_REQUIRED] 全量加密导出必须提供非空备份密码');
    }
    const sealFullArchive = Boolean(encryptionPassword !== null && options.sealFullArchive);
    if (encryptionPassword !== null) {
      onProgress({
        phase: 'seal',
        progress: 2,
        processedFiles: 0,
        totalFiles: 0,
        currentFile: null,
        message: formatBackupProgressMessage(
          locale,
          sealFullArchive ? 'zip.export.sealing_full' : 'zip.export.sealing_secrets',
        ),
      });
      sealed = await buildSealedSecretsPayload(ctx, io, backupDir, encryptionPassword, isCancelled, sealFullArchive);
    }

    onProgress({
      phase: 'scan',
      progress: 5,
      processedFiles: 0,
      totalFiles: 0,
      currentFile: null,
      message: formatBackupProgressMessage(locale, 'zip.export.precheck_portable'),
    });
    let sourceManifest = loadManifest(join(backupDir, 'manifest.json'));
    const walked = await walkExportEntries(backupDir);
    let entries = sealFullArchive ? walked.filter(entry => entry.relative === 'manifest.json') : walked;
    if (encryptionPassword === null && options.excludeTrash === true) {
      const staged = await stageTrashExcludedDatabases(ctx, entries, sourceManifest);
      if (staged) {
        stagedCleanDir = staged.stageDir;
        revokes.push(await allowPath(io.files, stagedCleanDir));
        entries = staged.entries;
        sourceManifest = staged.manifest;
      }
    }
    const manifestBytes = portableManifestBytes(
      sourceManifest,
      sealed ? 'included_encrypted' : 'excluded_portable',
      sealed ? 'sealed into password-encrypted portable payload' : 'excluded from unencrypted portable archive',
      sealed?.entry ?? null,
      sealFullArchive,
    );
    let totalEntries = entries.length + (sealed ? 1 : 0);
    let uncompressed = 0n;
    for (const entry of entries) {
      if (entry.isDirectory) continue;
      uncompressed += BigInt(entry.relative === 'manifest.json' ? manifestBytes.length : entry.size);
    }
    if (sealed) uncompressed += BigInt(sealed.entry.size);
    if (totalEntries > MAX_ARCHIVE_FILES) throw new Error(`ZIP 文件数量超限: ${totalEntries} > ${MAX_ARCHIVE_FILES}`);
    if (uncompressed > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
      throw new Error(`ZIP 解压后总大小超限: ${uncompressed} > ${MAX_ARCHIVE_UNCOMPRESSED_BYTES}`);
    }
    if (options.includeChecksums) totalEntries += 1;
    onProgress({
      phase: 'scan',
      progress: 10,
      processedFiles: 0,
      totalFiles: totalEntries,
      currentFile: null,
      message: formatBackupProgressMessage(locale, 'zip.export.precheck_done', { totalEntries, uncompressed }),
    });
    if (isCancelled()) throw zipCancelled('导出');

    const zipPath = options.outputPath ?? join(dirname(backupDir), `${basename(backupDir)}.zip`);
    await ensureZipOutputOutsideSource(backupDir, zipPath);
    await mkdir(dirname(zipPath), { recursive: true });
    revokes.push(await allowPath(io.files, dirname(zipPath)));

    const compression: ZipCompressionMethod = options.compressionLevel === 0 ? 'stored' : 'deflated';
    const tempPath = join(dirname(zipPath), `.${basename(zipPath)}.${randomUUID()}.tmp`);
    const writer = await ArchiveWriter.create(io, tempPath);
    const checksums: Array<[string, string]> = [];
    let totalSize = 0n;
    let fileCount = 0;
    let processed = 0;
    const progressFor = (): number => 10 + (processed / Math.max(1, totalEntries)) * 80;
    try {
      for (const entry of entries) {
        if (isCancelled()) throw zipCancelled('导出');
        if (entry.isDirectory) {
          await writer.addDirectory(entry.relative);
          processed += 1;
          continue;
        }
        const isManifest = entry.relative === 'manifest.json';
        const size = isManifest ? manifestBytes.length : entry.size;
        totalSize += BigInt(size);
        fileCount += 1;
        if (isManifest) {
          await writer.addBuffer(entry.relative, manifestBytes, { compression });
          if (options.includeChecksums) checksums.push([entry.relative, sha256Bytes(manifestBytes)]);
        } else {
          const current = await lstat(entry.absolute);
          if (current.isSymbolicLink() || !current.isFile()) {
            throw new Error(`导出文件在读取前变为非常规条目: ${entry.absolute}`);
          }
          const hash = options.includeChecksums ? createHash('sha256') : null;
          const written = await writer.addFile(entry.relative, entry.absolute, {
            compression,
            verifyOpened: (openedSize, isFile) => {
              if (!isFile || openedSize !== entry.size) {
                throw new Error(`导出文件在打开期间发生变化: ${entry.absolute}`);
              }
            },
            ...(hash === null ? {} : { onData: (chunk: Uint8Array) => { hash.update(chunk); } }),
          });
          if (written.size !== entry.size) {
            throw new Error(`导出文件读取大小变化: ${entry.absolute} expected=${entry.size}, actual=${written.size}`);
          }
          if (hash !== null) checksums.push([entry.relative, hash.digest('hex')]);
        }
        processed += 1;
        onProgress({
          phase: 'compress',
          progress: progressFor(),
          processedFiles: processed,
          totalFiles: totalEntries,
          currentFile: entry.relative,
          message: formatBackupProgressMessage(locale, 'zip.export.compressing_entry', {
            entry: entry.relative,
            processed,
            total: totalEntries,
          }),
        });
      }

      if (sealed) {
        if (isCancelled()) throw zipCancelled('导出');
        const written = await writer.addFile(ENCRYPTED_SECRETS_ENTRY, sealed.payloadPath, { compression: 'stored' });
        if (written.size !== sealed.entry.size) {
          throw new Error(`密封载荷写入大小不一致: expected=${sealed.entry.size}, actual=${written.size}`);
        }
        totalSize += BigInt(sealed.entry.size);
        fileCount += 1;
        if (options.includeChecksums) checksums.push([ENCRYPTED_SECRETS_ENTRY, sealed.entry.sha256]);
        processed += 1;
        onProgress({
          phase: 'compress',
          progress: progressFor(),
          processedFiles: processed,
          totalFiles: totalEntries,
          currentFile: ENCRYPTED_SECRETS_ENTRY,
          message: formatBackupProgressMessage(locale, 'zip.export.sealed_payload_written'),
        });
      }

      if (options.includeChecksums && checksums.length > 0) {
        const content = checksums.map(([path, hash]) => `${hash}  ${path}`).join('\n');
        await writer.addBuffer('checksums.sha256', content, { compression });
        fileCount += 1;
        processed += 1;
      }
      if (isCancelled()) throw zipCancelled('导出');

      onProgress({
        phase: 'finalize',
        progress: 90,
        processedFiles: processed,
        totalFiles: totalEntries,
        currentFile: null,
        message: formatBackupProgressMessage(locale, 'zip.export.publishing'),
      });
      await writer.finish({ sync: true });
      await validateArchivePath(io, tempPath);
      if (isCancelled()) throw zipCancelled('导出');
      await rename(tempPath, zipPath);
    } catch (error) {
      await writer.abort();
      await removeTempFile(ctx, tempPath);
      throw error;
    }

    onProgress({
      phase: 'finalize',
      progress: 95,
      processedFiles: processed,
      totalFiles: totalEntries,
      currentFile: null,
      message: formatBackupProgressMessage(locale, 'zip.export.computing_checksum'),
    });
    const compressedSize = (await stat(zipPath)).size;
    const zipChecksum = await sha256FileFullAsync(zipPath);
    const durationMs = Math.trunc(performance.now() - start);

    if (options.deleteSourceOnSuccess) {
      try {
        await rm(backupDir, { recursive: true, force: true });
      } catch (error) {
        ctx.logger('backup').warn(`删除原始备份目录失败: ${ioMessage(error)}`);
      }
    }

    onProgress({
      phase: 'completed',
      progress: 100,
      processedFiles: processed,
      totalFiles: totalEntries,
      currentFile: null,
      message: formatBackupProgressMessage(locale, 'zip.export.completed_files', { fileCount }),
    });
    return { zipPath, totalSize: Number(totalSize), compressedSize, fileCount, durationMs, zipChecksum };
  } finally {
    await sealed?.cleanup();
    if (stagedCleanDir) {
      await rm(stagedCleanDir, { recursive: true, force: true }).catch(() => undefined);
    }
    for (const revoke of revokes) revoke();
  }
}
