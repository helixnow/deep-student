import { randomUUID } from 'node:crypto';
import { lstat, mkdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { rustTrim } from '../../../../platform/util/portable.ts';
import { ZipEntrySizeMismatchError, type ZipEntry } from '../../../../platform/zip/index.ts';
import { ioMessage } from '../io.ts';
import {
  loadManifest, MAX_MANIFEST_BYTES, parseManifest, sha256FileFullAsync, validateUntrusted,
  type BackupFile, type BackupManifest,
} from '../manifest.ts';
import {
  ENCRYPTED_SECRETS_ENTRY,
  SEALED_BACKUP_DECRYPT_FAILED_CODE,
  SEALED_BACKUP_PASSWORD_REQUIRED_CODE,
} from '../zip-codes.ts';
import { ArchiveReader, allowPath, writeStreamToFile, type ArchiveIo } from '../zip-io.ts';
import {
  MAX_ARCHIVE_FILES,
  MAX_ARCHIVE_UNCOMPRESSED_BYTES,
  archiveEntries,
  isPortableExcludedRelativePath,
  tooManyEntries,
  validateSecretsArchive,
} from '../zip-policy.ts';
import { openArchive, writeImportableArchive } from './ManifestValidator.ts';
import {
  KEY_SEED_RELATIVE_PATH,
  MIN_ENCRYPTION_PASSWORD_CHARS,
  PORTABLE_ZIP_PASSWORD_NOT_NEEDED_MESSAGE,
  archiveIo,
  removeTempFile,
  sha256Bytes,
  walkExportEntries,
  writeVerifiedZipFile,
  type WalkEntry,
  zipCancelled,
  zipError,
  type ExtractBudget,
} from './shared.ts';

export interface SealedPayload {
  payloadPath: string;
  entry: BackupFile;
  cleanup(): Promise<void>;
}

export async function buildSealedSecretsPayload(
  ctx: Context,
  io: ArchiveIo,
  backupDir: string,
  password: string,
  isCancelled: () => boolean,
  sealFullArchive = false,
): Promise<SealedPayload> {
  if (rustTrim(password) === '' || Array.from(password).length < MIN_ENCRYPTION_PASSWORD_CHARS) {
    throw new Error(`[E_CLOUD_ENCRYPTION_PASSWORD_TOO_SHORT] 备份密码至少需要 ${MIN_ENCRYPTION_PASSWORD_CHARS} 个字符（不能为空白）`);
  }
  if (isCancelled()) throw zipCancelled('导出');

  const original = loadManifest(join(backupDir, 'manifest.json'));
  if (original.snapshot_kind === 'legacy_candidate') {
    throw new Error('旧版备份缺少 coverage ledger，不支持加密全保真导出；请先在本机创建一次新版完整备份');
  }
  const sealedFiles: WalkEntry[] = [];
  let sealedBytes = 0n;
  for (const entry of await walkExportEntries(backupDir, original, { includePortableExcluded: true })) {
    if (isCancelled()) throw zipCancelled('导出');
    if (entry.isDirectory) continue;
    const shouldSeal = sealFullArchive
      ? entry.relative !== 'manifest.json' && entry.relative.toLowerCase() !== 'checksums.sha256'
      : isPortableExcludedRelativePath(entry.relative);
    if (!shouldSeal) continue;
    sealedBytes += BigInt(entry.size);
    if (sealedBytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES) throw new Error('敏感数据总大小超出归档策略上限');
    sealedFiles.push(entry);
    if (sealedFiles.length > MAX_ARCHIVE_FILES) throw new Error('敏感数据文件数量超出归档策略上限');
  }

  const innerManifest = structuredClone(original);
  const seed = sealedFiles.find(file => file.relative === KEY_SEED_RELATIVE_PATH);
  let seedPlaintext: Buffer | null = null;
  if (seed) {
    const plaintext = await ctx.secrets.resolveSeedFilePlaintext(seed.absolute);
    seedPlaintext = Buffer.from(plaintext, 'utf8');
    const record = innerManifest.files.find(file => file.path === KEY_SEED_RELATIVE_PATH);
    if (record) {
      const previousSize = record.size;
      record.size = seedPlaintext.length;
      record.sha256 = sha256Bytes(seedPlaintext);
      const coverage = innerManifest.coverage;
      if (coverage) {
        for (const evidence of Object.values(coverage.domains)) {
          if (evidence.paths.includes(KEY_SEED_RELATIVE_PATH)) {
            evidence.total_size = Math.max(0, evidence.total_size - previousSize) + seedPlaintext.length;
          }
        }
      }
    }
  }

  const tempDir = join(ctx.app.dataDir, 'temp_zip_export');
  await mkdir(tempDir, { recursive: true });
  const innerPath = join(tempDir, `zip-seal-inner-${randomUUID()}.zip`);
  const payloadPath = join(tempDir, `zip-seal-payload-${randomUUID()}.dsbk`);
  try {
    await writeImportableArchive(ctx, io, innerPath, async (inner, stored) => {
      await inner.addBuffer('manifest.json', JSON.stringify(innerManifest), {
        compression: stored.has('manifest.json') ? 'stored' : 'deflated',
      });
      for (const file of sealedFiles) {
        if (isCancelled()) throw zipCancelled('导出');
        const compression = stored.has(file.relative) ? 'stored' : 'deflated';
        if (file.relative === KEY_SEED_RELATIVE_PATH && seedPlaintext) {
          await inner.addBuffer(file.relative, seedPlaintext, { compression });
        } else {
          await writeVerifiedZipFile(inner, file, compression, isCancelled);
        }
      }
    }, { allowFullArchive: sealFullArchive });
    if (isCancelled()) throw zipCancelled('导出');
    await ctx.secrets.backup.encryptBackupFile(innerPath, payloadPath, password);
  } catch (error) {
    await removeTempFile(ctx, payloadPath);
    throw error;
  } finally {
    await removeTempFile(ctx, innerPath);
  }
  const payloadSize = (await stat(payloadPath)).size;
  return {
    payloadPath,
    entry: {
      path: ENCRYPTED_SECRETS_ENTRY,
      size: payloadSize,
      sha256: await sha256FileFullAsync(payloadPath),
    },
    cleanup: () => removeTempFile(ctx, payloadPath),
  };
}

export async function zipContainsEncryptedSecrets(ctx: Context, zipPath: string): Promise<boolean> {
  const io = archiveIo(ctx);
  const revoke = await allowPath(io.files, zipPath);
  try {
    const reader = await openArchive(io, zipPath);
    try {
      return reader.has(ENCRYPTED_SECRETS_ENTRY);
    } finally {
      await reader.close();
    }
  } finally {
    revoke();
  }
}

export async function trialDecryptSealedEntry(
  ctx: Context,
  io: ArchiveIo,
  reader: ArchiveReader,
  password: string,
): Promise<void> {
  const entry = reader.find(ENCRYPTED_SECRETS_ENTRY);
  if (!entry) return;
  if (entry.isDirectory) throw new Error(`密封载荷必须是普通文件条目: ${ENCRYPTED_SECRETS_ENTRY}`);
  const tempDir = join(ctx.app.dataDir, 'temp_zip_export');
  await mkdir(tempDir, { recursive: true });
  const input = join(tempDir, `zip-precheck-${randomUUID()}.dsbk`);
  const output = join(tempDir, `zip-precheck-${randomUUID()}.zip`);
  try {
    const handle = await io.files.openFile(input, { mode: 'exclusive' });
    try {
      await writeStreamToFile(await reader.openEntry(entry), handle);
    } catch (error) {
      if (error instanceof ZipEntrySizeMismatchError) {
        const actual = error.truncated ? Math.min(error.actual, error.expected + 1) : error.actual;
        throw new Error(`密封载荷实际大小与中央目录不一致: expected=${error.expected}, actual=${actual}`);
      }
      throw zipError(error);
    } finally {
      await handle.close();
    }
    try {
      await ctx.secrets.backup.decryptBackupFile(input, output, password);
    } catch (error) {
      throw new Error(`[${SEALED_BACKUP_DECRYPT_FAILED_CODE}] 解封加密备份失败（备份密码错误或载荷损坏）: ${ioMessage(error)}`);
    }
  } finally {
    await removeTempFile(ctx, input);
    await removeTempFile(ctx, output);
  }
}

export async function precheckSealedPayloadPassword(
  ctx: Context,
  io: ArchiveIo,
  reader: ArchiveReader,
  password: string | null,
  resumable: boolean,
): Promise<void> {
  const hasSealed = reader.has(ENCRYPTED_SECRETS_ENTRY);
  if (password !== null) {
    if (!hasSealed) throw new Error(PORTABLE_ZIP_PASSWORD_NOT_NEEDED_MESSAGE);
    if (!resumable) await trialDecryptSealedEntry(ctx, io, reader, password);
    return;
  }
  if (!hasSealed) return;
  const message = resumable
    ? '这是加密全保真备份 ZIP：断点续传必须携带导出时设置的备份密码。请提供备份密码后重新恢复导入任务'
    : '这是加密全保真备份 ZIP：请提供导出时设置的备份密码后重试导入';
  throw new Error(`[${SEALED_BACKUP_PASSWORD_REQUIRED_CODE}] ${message}`);
}

export async function unsealEncryptedSecrets(
  ctx: Context,
  io: ArchiveIo,
  targetDir: string,
  password: string | null,
  extractHelpers: {
    prepareImportDestination: (targetDir: string, relative: string, isDirectory: boolean) => Promise<string>;
    extractEntryAtomically: (
      ctx: Context,
      io: ArchiveIo,
      reader: ArchiveReader,
      entry: ZipEntry,
      destination: string,
      budget: ExtractBudget,
    ) => Promise<number>;
  },
): Promise<boolean> {
  const manifest = loadManifest(join(targetDir, 'manifest.json'));
  const declaredEncrypted = manifest.key_policy === 'included_encrypted';
  const payloadPath = join(targetDir, ENCRYPTED_SECRETS_ENTRY);
  let payloadPresent = false;
  try {
    const metadata = await lstat(payloadPath);
    if (metadata.isSymbolicLink() || !metadata.isFile()) throw new Error('密封载荷必须是普通文件');
    payloadPresent = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  if (!declaredEncrypted && !payloadPresent) {
    if (password !== null) throw new Error(PORTABLE_ZIP_PASSWORD_NOT_NEEDED_MESSAGE);
    return false;
  }
  if (declaredEncrypted && !payloadPresent) {
    throw new Error(`清单声明为加密全保真备份，但缺少密封载荷 ${ENCRYPTED_SECRETS_ENTRY}`);
  }
  if (!declaredEncrypted && payloadPresent) {
    throw new Error(`ZIP 携带密封载荷 ${ENCRYPTED_SECRETS_ENTRY} 但清单未声明 key_policy=included_encrypted`);
  }
  if (password === null) {
    throw new Error(`[${SEALED_BACKUP_PASSWORD_REQUIRED_CODE}] 这是加密全保真备份 ZIP：请提供导出时设置的备份密码后重试导入`);
  }

  const payload = manifest.files.find(file => file.path === ENCRYPTED_SECRETS_ENTRY);
  if (!payload || (await stat(payloadPath)).size !== payload.size
    || await sha256FileFullAsync(payloadPath) !== payload.sha256.toLowerCase()) {
    throw new Error('密封载荷大小或 SHA-256 与 ZIP 清单不一致');
  }
  const tempDir = join(ctx.app.dataDir, 'temp_zip_export');
  await mkdir(tempDir, { recursive: true });
  const innerPath = join(tempDir, `zip-unseal-${randomUUID()}.zip`);
  try {
    try {
      await ctx.secrets.backup.decryptBackupFile(payloadPath, innerPath, password);
    } catch (error) {
      throw new Error(`[${SEALED_BACKUP_DECRYPT_FAILED_CODE}] 解封加密备份失败（备份密码错误或载荷损坏）: ${ioMessage(error)}`);
    }
    let inner: ArchiveReader;
    try {
      inner = await ArchiveReader.open(io, innerPath, { maxEntries: MAX_ARCHIVE_FILES, tooManyEntries });
    } catch (error) {
      throw new Error(`密封载荷不是有效 ZIP: ${ioMessage(zipError(error))}`);
    }
    const written: string[] = [];
    try {
      const isFullSealed = manifest.files.length === 1 && manifest.files[0]?.path === ENCRYPTED_SECRETS_ENTRY;
      const original = inner.find('manifest.json');
      if (!original || original.size > MAX_MANIFEST_BYTES) throw new Error('密封载荷缺少有效的 manifest.json');
      const decryptedManifest = parseManifest(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await inner.readEntry(original))));
      validateUntrusted(decryptedManifest);
      if (decryptedManifest.backup_id !== manifest.backup_id) throw new Error('密封载荷与 ZIP 的备份 ID 不一致');
      const entries = validateSecretsArchive(archiveEntries(inner), { allowFullArchive: isFullSealed, decryptedManifest });
      const budget: ExtractBudget = { written: 0n };
      try {
        for (const entry of entries) {
          const destination = await extractHelpers.prepareImportDestination(targetDir, entry.name, false);
          await extractHelpers.extractEntryAtomically(ctx, io, inner, entry.entry, destination, budget);
          written.push(destination);
        }
      } catch (error) {
        let removed = 0;
        for (const path of written) {
          try {
            await unlink(path);
            removed += 1;
          } catch (cleanupError) {
            if ((cleanupError as NodeJS.ErrnoException).code === 'ENOENT') {
              removed += 1;
            } else {
              ctx.logger('backup').warn(`清理半成品解封文件失败 ${path}: ${ioMessage(cleanupError)}`);
            }
          }
        }
        throw new Error(
          `解封敏感数据中断（已清理 ${removed}/${written.length} 个半成品明文文件）: ${ioMessage(error)}`,
        );
      }
    } finally {
      await inner.close();
    }
    await unlink(payloadPath);
    try {
      await unlink(join(targetDir, 'checksums.sha256'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    let unsealed: BackupManifest;
    try {
      unsealed = loadManifest(join(targetDir, 'manifest.json'));
    } catch (error) {
      throw new Error(`解封后的原始清单无法解析: ${ioMessage(error)}`);
    }
    if (unsealed.key_policy === 'included_encrypted') {
      throw new Error('密封载荷未还原原始清单（key_policy 仍为 included_encrypted）');
    }
    return true;
  } finally {
    await removeTempFile(ctx, innerPath);
  }
}
