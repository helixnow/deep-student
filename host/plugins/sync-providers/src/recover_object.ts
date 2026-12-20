/** Read-only transfer of a backup missing from the normal version history. */
import { dirname, join } from '../../../platform/util/path.ts';
import { offerCloudTransfer } from '../../../platform/files/cloud-transfer.ts';
import type { FileInfo, RecoveredObject, RuntimeCloudStorageConfig } from '../api.ts';
import type { DownloadCommandOptions } from './cloud_commands.ts';
import { finishDownloadedObject, nonEmptyPassword } from './cloud_transfer.ts';
import { cloudTargetLocation } from './config.ts';
import { CloudStorageError, ioError } from './errors.ts';
import { fs, localFs } from './local-fs.ts';
import type { LogSink } from './logging.ts';
import {
  backupObjectVersionId, conflictingBackupVersion, decodeManifest,
  isStagedManifestKey, MANIFEST_OBJECT_MAX_BYTES, type ManifestVersion,
} from './manifest.ts';
import {
  BACKUPS_DIR, MANIFEST_BACKUP_FILE, MAX_BACKUP_FILE_SIZE, type CloudSyncManager,
} from './sync_manager.ts';

interface RecoverySource {
  info: FileInfo;
  checksum: string | null;
}

function unconfirmed(detail: string): CloudStorageError {
  return new CloudStorageError('Conflict',
    `[E_CLOUD_RECOVERY_UNCONFIRMED] 无法确认备份文件或清单状态，请重新巡检后重试（${detail}）`,
    { code: 'E_CLOUD_RECOVERY_UNCONFIRMED' });
}

export function assertRecoveryBinding(expected: string, actual: RuntimeCloudStorageConfig, generation: bigint, current: bigint): void {
  if (expected !== cloudTargetLocation(actual) || generation !== current) throw unconfirmed('云存储配置已变化');
}

export function validateRecoveryObjectKey(key: string): string {
  const id = backupObjectVersionId(key);
  if (id === null) {
    throw new CloudStorageError('Validation', '[E_CLOUD_RECOVERY_INVALID_KEY] 只能取回备份目录中的合法 ZIP 对象', {
      code: 'E_CLOUD_RECOVERY_INVALID_KEY',
    });
  }
  return id;
}

async function inspectSource(manager: CloudSyncManager, key: string, id: string): Promise<RecoverySource | null> {
  // A published version must still pass the ordinary history download checks.
  const { manifest, files } = await manager.readPublishedIndex('require-readable');
  const active = manifest.versions;
  if (active.some(v => v.id === id)) return null;
  const storage = manager.storage;
  // A case-insensitive WebDAV server can echo the requested casing in a stat
  // even though it opened another, already published object. Require a unique
  // exact name from the directory listing before trusting the stat.
  const objects = await storage.listOutcome(`${BACKUPS_DIR}/`);
  const matches = objects.files.filter(item => item.key === key);
  if (objects.truncated || matches.length !== 1) throw new Error('备份目录不完整或文件名不一致');
  if (active.some(v => v.id.toLowerCase() === id.toLowerCase()
    && !objects.files.some(item => item.key === `${BACKUPS_DIR}/${v.id}.zip`))) {
    throw new Error('无法区分大小写不同的历史文件');
  }
  const stages = files.map(item => item.key).filter(isStagedManifestKey);
  let evidence: ManifestVersion | undefined;
  for (const source of [MANIFEST_BACKUP_FILE, ...stages]) {
    const raw = await storage.getBounded(source, MANIFEST_OBJECT_MAX_BYTES);
    if (!raw) {
      if (source === MANIFEST_BACKUP_FILE) continue;
      throw new Error('清单已变化');
    }
    const version = decodeManifest(source, raw).versions.find(v => v.id === id);
    if (!version) continue;
    if (evidence && conflictingBackupVersion(evidence, version)) throw new Error('副本清单记录不一致');
    if (!evidence?.recoveryKind) evidence = version;
  }
  const info = await storage.stat(key);
  if (!info || info.key !== key || matches[0]?.size !== info.size || !Number.isSafeInteger(info.size)
    || info.size <= 0 || info.size > MAX_BACKUP_FILE_SIZE) throw new Error('文件不存在或大小无效');
  if (evidence && evidence.size !== BigInt(info.size)) throw new Error('文件大小与清单不符');
  if (!evidence && !info.etag?.trim() && !(Date.parse(info.lastModified) > 0)) {
    throw new Error('缺少可核对的文件元数据');
  }
  return { info, checksum: evidence?.checksum.toLowerCase() ?? null };
}

type RecoveryOptions = Omit<DownloadCommandOptions, 'localDir' | 'versionId' | 'allowPlaintextHistory'> & {
  destination: string;
  objectKey: string;
  confirmBinding(): Promise<void>;
};

async function createRecoveryDirectory(dataDir: string): Promise<string> {
  const backups = join(dataDir, 'backups');
  const downloads = join(backups, 'cloud-downloads');
  for (const path of [backups, downloads]) {
    await fs.mkdir(path, { recursive: true });
    const stat = await fs.lstat(path);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('本机备份下载目录无效');
  }
  const directory = await fs.mkdtemp(join(downloads, 'recovered-'));
  if ((await fs.readdir(directory)).length) throw new Error('取回目录已存在其他文件');
  return directory;
}

/** Keep resumable .part files at their stable location. Only the verified ZIP
 * belongs to this import, so even concurrent retries have different sources. */
export async function stageCloudImport<T extends { localPath: string }>(
  dataDir: string,
  log: LogSink,
  load: (downloads: string, destination: string) => Promise<T>,
): Promise<T> {
  const files = localFs();
  const directory = await createRecoveryDirectory(dataDir).catch(error => {
    throw new CloudStorageError('FileSystem', `创建取回目录失败: ${ioError(error)}`);
  });
  const destination = join(directory, 'recovered.zip');
  const cleanup = async () => {
    try {
      // Do not recursively discard a directory that has since acquired other files.
      for (const path of [dirname(dirname(directory)), dirname(directory), directory]) {
        const info = await files.lstat(path);
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('临时目录已变化');
      }
      await files.rm(destination, { force: true });
      await files.rmdir(directory);
    } catch (error) {
      log.warn(`清理备份传输副本失败: ${ioError(error)}`);
    }
  };
  try {
    const result = await load(dirname(directory), destination);
    if (result.localPath !== destination) throw new Error('备份下载路径与临时目录不匹配');
    offerCloudTransfer(dataDir, destination, 'import', cleanup);
    return result;
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** Does not publish a manifest or run restore. The caller must import and validate the ZIP. */
export async function runRecoverObjectCommand(options: RecoveryOptions): Promise<RecoveredObject> {
  const { manager, objectKey, backup, log, operationId, progress } = options;
  const id = validateRecoveryObjectKey(objectKey);
  const inspect = async () => {
    const source = await inspectSource(manager, objectKey, id).catch(error => {
      throw unconfirmed(error instanceof Error ? error.message : String(error));
    });
    if (!source) {
      throw new CloudStorageError('Conflict', '[E_CLOUD_RECOVERY_USE_HISTORY] 此版本已在正常历史中，请从历史记录下载', {
        code: 'E_CLOUD_RECOVERY_USE_HISTORY',
      });
    }
    return source;
  };
  const initial = await inspect();
  const marked = (await manager.readEncryptionMarker()) !== null;
  const remembered = await manager.encryptedRootRememberedLocally();
  const localPath = options.destination;
  const partial = join(dirname(localPath), 'transfer.partial');
  try {
    const report = (done: number, total: number) =>
      progress.transferring(operationId, 'download', '正在取回备份...', done, total);
    report(0, initial.info.size);
    const checksum = await manager.storage.getFile(objectKey, partial, null, report);
    const local = await fs.lstat(partial);
    const after = await inspect();
    if (!local.isFile() || local.isSymbolicLink() || local.size !== initial.info.size
      || initial.info.size !== after.info.size || initial.info.etag !== after.info.etag
      || initial.info.lastModified !== after.info.lastModified || initial.checksum !== after.checksum
      || (initial.checksum !== null && checksum.toLowerCase() !== initial.checksum)) {
      throw unconfirmed('文件已变化或校验和不符');
    }
    await finishDownloadedObject({
      backup,
      downloadedPath: partial,
      cloudMarkerPresent: marked || (await manager.readEncryptionMarker()) !== null,
      locallyRememberedEncrypted: remembered || await manager.encryptedRootRememberedLocally(),
      plaintextHistoryOptIn: false,
      requireEncryptedEnvelope: initial.checksum === null,
      encryptionPassword: nonEmptyPassword(options.encryptionPassword),
      log,
    });
    await options.confirmBinding();
    await fs.rename(partial, localPath);
    progress.done(operationId, 'download', '取回完成，请导入并核对备份', local.size);
    return { localPath, manifestChecksumVerified: initial.checksum !== null };
  } catch (error) {
    await fs.rm(partial, { force: true }).catch(cleanup => {
      log.warn(`清理未完成的备份取回文件失败: ${ioError(cleanup)}`);
    });
    if (!(error instanceof CloudStorageError)) {
      throw new CloudStorageError('FileSystem', `取回备份失败: ${ioError(error)}`);
    }
    throw error;
  }
}
