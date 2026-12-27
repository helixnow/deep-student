/** File-level E2EE and verified transfers, sync/mod.rs:998,2640,10273-10460. */
import { dirname, join } from '../../../platform/util/path.ts';
import {
  captureTransfer, calculateFileHash, cleanupStaleParts, contentKeyedPartPath, getFileWithOptionalResume,
  persistDownload, reserveDownloadPart, isCloudRateLimited, SYNC_E2EE_PASSWORD_REQUIRED_CODE,
  SYNC_E2EE_PLAINTEXT_LEGACY_REJECTED_CODE, SYNC_E2EE_WRONG_PASSWORD_CODE,
  type CloudStorage, type UploadProgressCallback,
} from '../../sync-providers/api.ts';
import { BackupCryptoError } from '../../../platform/secrets/dsbk-stream.ts';
import { errnoCode, ioMessage } from '../../../platform/paths/io-error.ts';
import type { FilePayloadCodec } from './payload.ts';
import type { SyncLogger } from './log.ts';
import { publicationGuard } from './publication-retry.ts';
import { PublicationConflict } from './remote-retry.ts';
import { SyncError } from './errors.ts';
import { fs, type LocalBigStats } from './local-runtime.ts';
import { parseFlexibleTimestampSqlite } from '../../../platform/time/index.ts';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const database = (text: string) => new SyncError(`Database error: ${text}`);
const network = (text: string, cause?: unknown) => new SyncError(`Network error: ${text}`, { cause });

/** Rust TempPath Drop and explicitly ignored remove_file; never mask a prior error. */
async function removeTemporary(path: string, recursive = false): Promise<void> {
  try { await fs.rm(path, { force: true, recursive }); }
  catch { // boundary-allow empty-catch: TempPath Drop and let _ = remove_file ignore cleanup errors in mod.rs:10459.
  }
}

export async function ensureFileUploadEncryptionPolicy(storage: CloudStorage, encrypted: boolean): Promise<void> {
  if (encrypted) return;
  let marker;
  try { marker = await storage.get('.encryption-marker'); }
  catch (error) { throw network(`读取云端加密标记失败，无法确认加密策略，已停止文件级上传（fail-closed）: ${message(error)}`, error); }
  if (marker !== null) throw database(`[${SYNC_E2EE_PLAINTEXT_LEGACY_REJECTED_CODE}] ` +
    '云端根目录已存在端到端加密标记（.encryption-marker），但本机未配置加密密码。' +
    '为避免明文文件与加密数据混布，已拒绝文件级明文上传。' +
    '请在云同步设置里填入该根目录既有的加密密码后重试，或改用一个全新的云端根目录。');
}

export interface UploadObject {
  path: string;
  sha256: string;
  size: bigint;
  dispose(): Promise<void>;
}

export async function encryptUploadObject(path: string, codec: FilePayloadCodec): Promise<UploadObject | null> {
  if (!codec.encrypted) return null;
  const cipher = await codec.fileCipher();
  if (cipher === null) throw database(`[${SYNC_E2EE_PASSWORD_REQUIRED_CODE}] 缺少加密会话，已停止文件上传`);
  let dir;
  try { dir = await fs.mkdtemp(join(fs.tmpDir('upload'), 'dsbk-up-')); }
  catch (error) { throw database(`创建加密临时文件失败: ${ioMessage(error)}`); }
  const encrypted = join(dir, 'payload.tmp');
  try {
    try { await cipher.encryptFile(path, encrypted); }
    catch (error) { throw database(`加密上传对象失败 ${JSON.stringify(path)}: ${message(error)}`); }
    let sha256;
    try { sha256 = await calculateFileHash(encrypted); }
    catch (error) { throw database(`计算密文哈希失败: ${message(error)}`); }
    let size;
    try { size = (await fs.statBig(encrypted)).size; }
    catch (error) { throw database(`读取密文大小失败: ${ioMessage(error)}`); }
    return { path: encrypted, sha256, size, dispose: () => removeTemporary(dir, true) };
  } catch (error) { await removeTemporary(dir, true); throw error; }
}

/** A shared object key may already serve other notes. Verify a private copy before
 * any PUT, including when encryption will read the source asynchronously. */
export async function prepareFileUpload(
  source: string, sha256: string, size: bigint, codec: FilePayloadCodec,
): Promise<UploadObject> {
  const dir = await fs.mkdtemp(join(fs.tmpDir('upload'), 'ds-sync-up-'));
  const path = join(dir, 'source.tmp');
  const dispose = () => removeTemporary(dir, true);
  try {
    const info = fs.lstatSync(source);
    if (info.isSymbolicLink() || !info.isFile()) throw database('上传源文件已被替换，请重新同步');
    await fs.copyFileDurably(source, path);
    if ((await fs.statBig(path)).size !== size || await calculateFileHash(path) !== sha256) {
      throw database('本地文件内容自扫描后已变化，请重新同步');
    }
    const encrypted = await encryptUploadObject(path, codec);
    if (!encrypted) return { path, sha256, size, dispose };
    await dispose();
    return encrypted;
  } catch (error) {
    await dispose();
    throw error;
  }
}

export function assertFileTransferActive(isCancelled: () => boolean): void {
  if (isCancelled()) throw new SyncError('Sync cancelled by user');
}

export async function putFileAndVerifySize(
  storage: CloudStorage, key: string, path: string, expected: bigint, progress: UploadProgressCallback | null,
  context: string, isCancelled: () => boolean, logger: SyncLogger, expectedHash?: string, assertLeaseHealthy?: () => void,
): Promise<void> {
  const active = captureTransfer(() => { assertLeaseHealthy?.(); assertFileTransferActive(isCancelled); });
  active();
  const matches = storage.matchesFile?.bind(storage);
  let uploadedHash: string;
  try {
    uploadedHash = matches && expectedHash
      ? await publicationGuard(storage, key, active, () => matches(key, expected, expectedHash, active))
        .put(check => storage.putFile(key, path, progress, check))
      : await storage.putFile(key, path, progress);
  } catch (error) {
    if (error instanceof PublicationConflict) throw error;
    throw network(`${context} 上传失败: ${message(error)}`, error);
  }
  active();
  if (expectedHash && uploadedHash.toLowerCase() !== expectedHash.toLowerCase()) {
    throw database(`${context} 内容在上传期间已变化，未发布清单`);
  }
  let info;
  try { info = await storage.stat(key, { size: expected, sha256: uploadedHash, check: active }); }
  catch (error) {
    active();
    if (isCloudRateLimited(message(error))) throw network(message(error), error);
    logger.warn(`[sync] 上传回验失败: key=${key}, err=${message(error)}`);
    throw network(`${context} 上传回验失败，已停止并不得写入清单`, error);
  }
  active();
  if (info !== null && BigInt(info.size) === expected) return;
  if (info === null) logger.warn(`[sync] 上传后对象不存在（回验失败）: key=${key}`);
  else logger.warn(`[sync] 上传 size 回验不符: key=${key}, 期望=${expected}, 实际=${info.size}`);
  throw network(`${context} 上传后大小不一致或对象不存在，已停止并不得写入清单`);
}

function sameVersion(now: LocalBigStats, expected: LocalBigStats): boolean {
  return now.dev === expected.dev && now.ino === expected.ino && now.size === expected.size
    && now.ctimeNs === expected.ctimeNs && now.mtimeNs === expected.mtimeNs && now.revision === expected.revision;
}

function transientFileError(error: unknown): boolean {
  return ['EBUSY', 'EIO', 'EMFILE', 'ENFILE', 'EAGAIN'].includes(errnoCode(error) ?? '');
}

// Conflict copies and workspace checks can yield after verification.
function unchanged(path: string, expected: LocalBigStats, report?: (error: unknown) => void): boolean {
  try {
    if (!fs.lstatSync(path).isFile()) return false;
    const now = fs.statBigSync(path);
    return sameVersion(now, expected);
  } catch (error) {
    // Retry only a failed read for cleanup, never a confirmed replacement.
    if (!report || !transientFileError(error)) return false;
    report(error);
    return unchanged(path, expected);
  }
}

// A timestamp change can conceal an intervening write to the same inode.
async function matchesTimedOutput(path: string, before: LocalBigStats, after: LocalBigStats, digest?: string): Promise<boolean> {
  return !!digest && after.isFile() && after.dev === before.dev && after.ino === before.ino &&
    after.revision === before.revision && after.size === before.size &&
    await calculateFileHash(path, Number(after.size)) === digest;
}

async function removeOutput(path: string, version: LocalBigStats, digest: string | undefined, report: (error: unknown) => void) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!unchanged(path, version, report)) return;
    if (attempt && version.size) {
      if (!digest || await calculateFileHash(path, Number(version.size)).catch(() => null) !== digest) return;
      if (!unchanged(path, version, report)) return;
    }
    try { await fs.rm(path, { force: true }, version.revision); return; }
    catch (error) {
      report(error);
      if (!transientFileError(error)) return;
    }
  }
}

function destinationVersion(path: string): LocalBigStats | null {
  let entry;
  try { entry = fs.lstatSync(path); }
  catch (error) {
    if (errnoCode(error) === 'ENOENT') return null;
    throw error;
  }
  if (!entry.isFile() || entry.isSymbolicLink()) throw database('下载目标不是普通文件，已停止替换');
  return fs.statBigSync(path);
}

export async function downloadFileObject(
  storage: CloudStorage, key: string, dest: string, expectedPlain: string | null, expectedCipher: string | null,
  codec: FilePayloadCodec, isCancelled: () => boolean, progress: UploadProgressCallback | null, label: string,
  expectedSize?: bigint, beforeReplace?: (verifiedPath: string) => void | Promise<void | LocalBigStats>, sourceTime?: string,
): Promise<void> {
  let verified: LocalBigStats | undefined;
  let plainVersion: LocalBigStats | undefined;
  const assertActive = captureTransfer(() => assertFileTransferActive(isCancelled));
  const verify = async (path: string, outputHash?: string) => {
    assertActive();
    if (expectedSize !== undefined && expectedSize > 0n && fs.statBigSync(path).size !== expectedSize) {
      throw database(`${label} 文件大小不匹配，未替换原文件`);
    }
    // A download must keep its source time or later remote edits look stale.
    const modified = sourceTime && parseFlexibleTimestampSqlite(sourceTime);
    if (modified && modified.epochNanos > 0n) {
      const before = plainVersion ?? fs.statBigSync(path);
      if (path === part) await checkpoint.check();
      try {
        const stamped = await fs.setModifiedTime?.(path, modified.epochNanos, expectedPlain ?? undefined, before);
        if (stamped === null || (stamped && plainVersion && !await matchesTimedOutput(path, before, stamped, outputHash))) {
          plainVersion = undefined;
          throw database(`${label} 设置时间时文件已变化，未替换原文件`);
        }
        if (stamped && plainVersion) plainVersion = stamped;
      } catch (error) {
        // The time update may have succeeded even if reading its result failed.
        // Re-establish ownership for cleanup or resume, never for publication.
        if (path === part && verifiedHash) {
          await checkpoint.confirm(verifiedHash).catch(checkpoint.reportError);
        } else if (plainVersion) {
          plainVersion = undefined;
          const after = await fs.statBig(path).catch(() => undefined);
          if (after && await matchesTimedOutput(path, before, after, outputHash).catch(() => false)) plainVersion = after;
        }
        throw error;
      }
      if (path === part && verifiedHash) await checkpoint.confirm(verifiedHash);
    } else if (expectedPlain) fs.markUntimedDownload?.(path, expectedPlain);
    assertActive();
    const source = fs.statBigSync(path);
    if (plainVersion && (plainVersion.revision ? source.revision !== plainVersion.revision : !sameVersion(source, plainVersion))) {
      throw database(`${label} 解密后文件已变化，未替换原文件`);
    }
    verified = source;
    // Pin the destination before copying it. Only a guarded workspace checkpoint
    // can supply a newer version of the same database inode.
    const original = destinationVersion(dest);
    const updated = await beforeReplace?.(path);
    if (updated && (!original || updated.dev !== original.dev || updated.ino !== original.ino)) {
      throw database(`${label} 目标文件已被替换`);
    }
    const target = updated ?? original;
    const beforeCommit = () => {
      if (!unchanged(path, source)) throw database(`${label} 校验后文件已变化，未替换原文件`);
      if (target ? !unchanged(dest, target) : destinationVersion(dest) !== null) {
        throw database(`${label} 目标文件已变化，已保留本地修改`);
      }
      assertActive();
    };
    beforeCommit();
    return beforeCommit;
  };
  assertActive();
  if (expectedCipher === null && codec.encrypted) throw database(`[${SYNC_E2EE_PLAINTEXT_LEGACY_REJECTED_CODE}] ` +
    `${label} 的云端条目是启用加密前的明文对象（缺少 cipher_sha256），` +
    '本端已启用端到端加密，为防止密文被明文静默替换已拒绝下载。' +
    '处理办法：在仍持有该数据的设备上配置同一加密密码并执行一次上传同步' +
    '（会自动把该对象重新加密上传）；或暂时清除本端加密密码取回旧明文数据后，' +
    '重新配置密码并执行一次完整上传。');
  const cipher = expectedCipher === null ? null : await codec.fileCipher();
  if (expectedCipher !== null && cipher === null) throw database(`[${SYNC_E2EE_PASSWORD_REQUIRED_CODE}] ` +
    `${label} 的云端对象已端到端加密（存在 cipher_sha256），但本端未配置加密密码，` +
    '无法解密。请在云同步设置中填入正确的加密密码后重试。');
  const parent = dirname(dest);
  if (cipher && parent === '.' && !dest.includes('/') && !dest.includes('\\')) throw database(`下载目标路径非法: ${JSON.stringify(dest)}`);
  const checksum = expectedCipher ?? expectedPlain;
  const preferred = contentKeyedPartPath(dest, checksum ?? 'unknown');
  const checkpoint = await reserveDownloadPart(dest, preferred, key, checksum);
  const part = checkpoint.path;
  let verifiedHash: string | undefined;
  try {
    assertActive();
    await cleanupStaleParts(dest, part);
    assertActive();
    try {
      verifiedHash = await getFileWithOptionalResume(storage, key, part, checksum, progress, {
        ...checkpoint, assertActive,
      });
    } catch (error) {
      assertActive();
      throw network(`下载${cipher ? '加密对象' : ''} ${label} 失败: ${message(error)}`, error);
    }
    if (!cipher) {
      const beforeCommit = await verify(part);
      assertActive();
      try { await persistDownload(part, dest, checkpoint.check, assertActive, beforeCommit); }
      catch (error) { throw database(`保存 ${label} 失败: ${message(error)}`); }
      return;
    }
    assertActive();
    const ciphertext = fs.statBigSync(part);
    const plain = join(parent, `.dsbk-pt-${globalThis.crypto.randomUUID()}.tmp`);
    const file = await fs.open(plain, 'wx', 0o600).catch(error => {
      throw database(`创建解密临时文件失败: ${ioMessage(error)}`);
    });
    let written: string | undefined;
    try {
      let output: LocalBigStats | undefined;
      let loadError: Error | undefined;
      try {
        if (file.transformFrom) {
          try {
            await file.transformFrom(part, cipher.decryptStream.bind(cipher), (digest, version) => {
              written = digest;
              output = version;
            });
          } finally { await file.close(); }
        } else {
          await file.close();
          plainVersion = fs.statBigSync(plain);
          await cipher.decryptFile(part, plain, digest => { written = digest; });
        }
      } catch (error) {
        if ((error instanceof BackupCryptoError && error.ioOperation) || errnoCode(error)) {
          loadError = database(`解密 ${label} 失败: ${message(error)}`);
        } else if (written && !output) {
          loadError = database(`读取 ${label} 解密结果失败: ${message(error)}`);
        } else {
          loadError = database(`[${SYNC_E2EE_WRONG_PASSWORD_CODE}] 解密 ${label} 失败（密码不一致或数据损坏）: ${message(error)}`);
        }
        if (!written) throw loadError;
      }
      // A failed desktop write can leave a prefix. Match both the still-open
      // writer's version and the bytes it accepted before claiming the path.
      const candidate = output ?? fs.statBigSync(plain);
      const matchesOutput = () => unchanged(plain, candidate, error => {
        // A second read can authorize cleanup, never publication.
        loadError ??= database(`读取 ${label} 解密结果失败: ${ioMessage(error)}`);
      });
      if ((output && !matchesOutput()) ||
          (!written && (candidate.dev !== plainVersion?.dev || candidate.ino !== plainVersion?.ino ||
            candidate.revision !== plainVersion?.revision))) {
        throw loadError ?? database(`${label} 解密后文件已变化，未替换原文件`);
      }
      let actual: string | undefined;
      if (written || expectedPlain !== null) {
        try { actual = await calculateFileHash(plain, Number(candidate.size)); }
        catch (error) {
          // The failed read cannot authorize publication. Keep the original
          // error and only reclaim the exact output the writer can prove.
          if (!written || (unchanged(plain, candidate) && await calculateFileHash(plain, Number(candidate.size)).catch(() => null) === written)) {
            plainVersion = candidate;
          }
          throw loadError ?? database(`计算 ${label} 明文哈希失败: ${message(error)}`);
        }
      }
      if ((written && actual !== written) || !matchesOutput()) {
        throw loadError ?? database(`${label} 解密后文件已变化，未替换原文件`);
      }
      plainVersion = candidate;
      if (loadError) throw loadError;
      if (expectedPlain !== null && actual !== expectedPlain) {
        throw database(`${label} 解密后明文哈希不匹配: 期望 ${expectedPlain}, 实际 ${actual}`);
      }
      const beforeCommit = await verify(plain, actual);
      assertActive();
      try { await persistDownload(plain, dest, undefined, assertActive, beforeCommit); }
      catch (error) { throw database(`替换 ${label} 目标文件失败: ${ioMessage(error)}`); }
      if (unchanged(part, ciphertext, checkpoint.reportError)) {
        // Publication has committed. Keep a verifiable receipt if the
        // ciphertext cannot be removed, without reporting a failed download.
        try { await checkpoint.remove(); }
        catch (error) {
          checkpoint.reportError(error);
          await checkpoint.pause(verifiedHash).catch(checkpoint.reportError);
        }
      }
    } finally {
      if (plainVersion) await removeOutput(plain, verified ?? plainVersion, written ?? expectedPlain ?? undefined, checkpoint.reportError);
    }
  } catch (error) {
    // A missing or unrecordable prefix must never hide the original transfer error.
    if (cipher || !verified || unchanged(part, verified, checkpoint.reportError)) {
      await checkpoint.pause(verifiedHash).catch(checkpoint.reportError);
    }
    throw error;
  }
}
