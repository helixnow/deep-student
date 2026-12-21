import { randomUUID } from 'node:crypto';
import { copyFile, link, lstat, mkdir, mkdtemp, open, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { rustTrim } from '../../../../platform/util/portable.ts';
import type { ZipCompressionMethod } from '../../../../platform/zip/index.ts';
import { cleanPortableDatabase } from '../../repository/zip-trash-purge.ts';
import { verifyDatabaseAssets } from '../../repository/backup-verify.ts';
import { resolveExistingBackupFile } from '../backup-manager.ts';
import { portableReferences } from '../../repository/portable-chat-trash.ts';
import { sanitizeWebviewSettings } from '../portable-settings.ts';
import { ioMessage } from '../io.ts';
import { MAX_MANIFEST_BYTES, indexManifestFiles, isWorkspaceDatabase, loadManifest, sha256FileFullAsync, type BackupManifest } from '../manifest.ts';
import { formatBackupProgressMessage, resolveBackupLocale } from '../progress-messages.ts';
import { ENCRYPTED_SECRETS_ENTRY } from '../zip-codes.ts';
import { allowPath } from '../zip-io.ts';
import {
  MAX_ARCHIVE_FILES,
  MAX_ARCHIVE_UNCOMPRESSED_BYTES,
  excludePortableTrashAssets,
  isPortableExcludedRelativePath,
  isPortableExportExcluded,
} from '../zip-policy.ts';
import { buildSealedSecretsPayload, type SealedPayload } from './EncryptionStream.ts';
import { portableManifestBytes, writeImportableArchive } from './ManifestValidator.ts';
import {
  MIN_ENCRYPTION_PASSWORD_CHARS,
  archiveIo,
  ensureZipOutputOutsideSource,
  removeTempFile,
  sha256Bytes,
  walkExportEntries,
  writeVerifiedZipFile,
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

const WEBVIEW_SETTINGS = 'persistent/webview_settings.json';

async function portableWebviewCopy(entries: WalkEntry[]): Promise<Buffer | null> {
  const entry = entries.find(entry => entry.relative === WEBVIEW_SETTINGS && !entry.isDirectory);
  if (!entry) return null;
  if (entry.size > MAX_MANIFEST_BYTES) throw new Error('WebView 设置文件过大，请使用加密全量备份');
  const bytes = await readFile(entry.absolute);
  if (entry.sha256 && sha256Bytes(bytes) !== entry.sha256.toLowerCase()) {
    throw new Error(`备份文件 SHA-256 与清单不符: ${entry.relative}`);
  }
  const raw = bytes.toString('utf8');
  const safe = sanitizeWebviewSettings(raw, true);
  return safe === raw ? null : Buffer.from(safe, 'utf8');
}

async function stagePortableFiles(
  ctx: Context,
  entries: WalkEntry[],
  manifest: BackupManifest,
  excludeTrash: boolean,
  webview: Buffer | null,
): Promise<{
  stageDir: string;
  entries: WalkEntry[];
  manifest: BackupManifest;
} | null> {
  const governed = new Set(manifest.files.filter(file => file.database_id || isWorkspaceDatabase(file.path))
    .map(file => file.path));
  const dbEntries = entries.filter(entry => !entry.isDirectory && !isPortableExcludedRelativePath(entry.relative)
    && (entry.relative === 'mistakes.db' || (excludeTrash && governed.has(entry.relative))));
  if (dbEntries.length === 0 && !webview) return null;

  const stageDir = await mkdtemp(join(tmpdir(), 'ds-zip-clean-'));
  const trashed = new Set<string>();
  const live = portableReferences();
  const replacements = new Map<string, { absolute: string; size: number; sha256: string }>();
  try {
    if (webview) {
      const absolute = join(stageDir, WEBVIEW_SETTINGS);
      await mkdir(dirname(absolute), { recursive: true });
      await writeFile(absolute, webview, { mode: 0o600 });
      replacements.set(WEBVIEW_SETTINGS, { absolute, size: webview.byteLength, sha256: sha256Bytes(webview) });
    }
    // Chat owns both VFS references and the mapping to legacy messages in mistakes.db.
    dbEntries.sort((a, b) => Number(b.relative === 'chat_v2.db') - Number(a.relative === 'chat_v2.db'));
    for (const entry of dbEntries) {
      if (!(await isSqliteFile(entry.absolute))) continue;
      const dest = join(stageDir, entry.relative);
      await mkdir(dirname(dest), { recursive: true });
      await copyFile(entry.absolute, dest);
      if (entry.sha256 && await sha256FileFullAsync(dest) !== entry.sha256.toLowerCase()) {
        throw new Error(`备份文件 SHA-256 与清单不符: ${entry.relative}`);
      }
      // Online backup snapshots are self-contained. Unlisted WAL files must never be replayed.
      const excluded = cleanPortableDatabase(dest, entry.relative === 'mistakes.db', excludeTrash, live);
      if (entry.relative === 'vfs.db' || entry.relative === 'chat_v2.db' || entry.relative === 'mistakes.db') {
        for (const path of excluded) trashed.add(path);
      }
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
      const files = indexManifestFiles(nextManifest);
      for (const domain of Object.values(nextManifest.coverage.domains)) {
        if (domain.paths.some(path => replacements.has(path))) {
          domain.total_size = domain.paths.reduce((sum, path) => sum + (files.get(path)?.size ?? 0), 0);
        }
      }
    }
    const removed = excludePortableTrashAssets(nextManifest, trashed, live.assets);
    const nextEntries = entries.filter(entry => !removed.has(entry.relative)).map(entry => {
      const rep = replacements.get(entry.relative);
      return rep ? { ...entry, ...rep } : entry;
    });
    return { stageDir, entries: nextEntries, manifest: nextManifest };
  } catch (error) {
    ctx.logger('backup').warn(`处理未加密 ZIP 数据库副本失败: ${ioMessage(error)}`);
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
  if (!Number.isInteger(options.compressionLevel) || options.compressionLevel < 0 || options.compressionLevel > 9) {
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
    let sourceManifest = loadManifest(join(backupDir, 'manifest.json'));
    if (sourceManifest.files.some(file => file.database_id != null && file.size === 0)) {
      throw new Error(formatBackupProgressMessage(locale, 'zip.export.empty_database'));
    }
    // Older internal callers only asked to seal the key directory. A database or a
    // private attachment would then either leak or be lost during portable filtering.
    const walked = await walkExportEntries(backupDir, sourceManifest);
    const webview = options.sealFullArchive ? null : await portableWebviewCopy(walked);
    const sealFullArchive = encryptionPassword !== null && (options.sealFullArchive === true || webview !== null
      || sourceManifest.files.some(file => file.path === 'mistakes.db' || (!isPortableExcludedRelativePath(file.path) && isPortableExportExcluded(file.path)))
      || sourceManifest.assets?.files.some(asset =>
        isPortableExportExcluded(asset.relative_path) || isPortableExportExcluded(asset.original_path)) === true);
    if (sealFullArchive && sourceManifest.snapshot_kind === 'full') {
      // Older snapshots can have valid checksums while omitting referenced
      // files. Check the frozen references before publishing a recovery ZIP.
      // The archive writer already hashes each file as it streams it.
      for (const file of sourceManifest.files) {
        const name = file.database_id;
        if (name !== 'vfs' && name !== 'chat_v2' && name !== 'mistakes') continue;
        if (isCancelled()) throw zipCancelled('导出');
        const db = ctx.storage.openFile(join(backupDir, file.path), {
          label: `zip-source:${name}`, profile: { readonly: true }, createParentDirs: false,
        });
        try { verifyDatabaseAssets(db, sourceManifest, name, ctx.storage, relative => resolveExistingBackupFile(backupDir, relative)); }
        finally { ctx.storage.close(db); }
      }
    }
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
    let entries = sealFullArchive ? walked.filter(entry => entry.relative === 'manifest.json') : walked;
    if (encryptionPassword === null) {
      const staged = await stagePortableFiles(ctx, entries, sourceManifest, options.excludeTrash === true, webview);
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

    let zipPath = options.outputPath ?? join(dirname(backupDir), `${basename(backupDir)}.zip`);
    await ensureZipOutputOutsideSource(backupDir, zipPath);
    await mkdir(dirname(zipPath), { recursive: true });
    revokes.push(await allowPath(io.files, dirname(zipPath)));

    const compression: ZipCompressionMethod = options.compressionLevel === 0 ? 'stored' : 'deflated';
    const tempPath = join(dirname(zipPath), `.${basename(zipPath)}.${randomUUID()}.tmp`);
    let totalSize = 0n;
    let fileCount = 0;
    let processed = 0;
    let compressedSize: number;
    let zipChecksum: string;
    try {
      await writeImportableArchive(ctx, io, tempPath, async (writer, stored) => {
        totalSize = 0n;
        fileCount = 0;
        const checksums: Array<[string, string]> = [];
        processed = 0;
        const progressFor = (): number => 10 + (processed / Math.max(1, totalEntries)) * 80;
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
            await writer.addBuffer(entry.relative, manifestBytes, { compression: stored.has(entry.relative) ? 'stored' : compression });
            if (options.includeChecksums) checksums.push([entry.relative, sha256Bytes(manifestBytes)]);
          } else {
            const digest = await writeVerifiedZipFile(
              writer, entry, stored.has(entry.relative) ? 'stored' : compression, isCancelled,
            );
            if (options.includeChecksums) checksums.push([entry.relative, digest]);
          }
          processed += 1;
          if (!stored.size) onProgress({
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
          if (!stored.size) onProgress({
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
          await writer.addBuffer('checksums.sha256', content, { compression: stored.has('checksums.sha256') ? 'stored' : compression });
          fileCount += 1;
          processed += 1;
        }
        if (isCancelled()) throw zipCancelled('导出');

        if (!stored.size) onProgress({
          phase: 'finalize',
          progress: 90,
          processedFiles: processed,
          totalFiles: totalEntries,
          currentFile: null,
          message: formatBackupProgressMessage(locale, 'zip.export.publishing'),
        });
      });
      if (isCancelled()) throw zipCancelled('导出');
      onProgress({
        phase: 'finalize',
        progress: 95,
        processedFiles: processed,
        totalFiles: totalEntries,
        currentFile: null,
        message: formatBackupProgressMessage(locale, 'zip.export.computing_checksum'),
      });
      const verified = await lstat(tempPath, { bigint: true });
      compressedSize = Number(verified.size);
      zipChecksum = await sha256FileFullAsync(tempPath);
      if (isCancelled()) throw zipCancelled('导出');
      options.beforePublish?.();
      const current = await lstat(tempPath, { bigint: true });
      if (!current.isFile() || verified.dev !== current.dev || verified.ino !== current.ino
        || verified.size !== current.size || verified.mtimeNs !== current.mtimeNs || verified.ctimeNs !== current.ctimeNs) {
        throw new Error(formatBackupProgressMessage(locale, 'zip.export.file_changed'));
      }
      // Publish the fully synced file without replacing a ZIP saved by another window.
      // Both names are in the same directory. A copy fallback would expose a partial ZIP.
      try { await link(tempPath, zipPath); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') {
          if (options.outputPath != null) throw new Error(formatBackupProgressMessage(locale, 'zip.export.already_exists'));
          // No path was selected. Keep both generated archives and return the actual name.
          zipPath = join(dirname(backupDir), `${basename(backupDir)}-${randomUUID()}.zip`);
          await link(tempPath, zipPath);
        } else if (code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'EPERM') {
          throw new Error(formatBackupProgressMessage(locale, 'zip.export.cannot_publish'));
        } else throw error;
      }
      await removeTempFile(ctx, tempPath);
    } catch (error) {
      await removeTempFile(ctx, tempPath);
      throw error;
    }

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
