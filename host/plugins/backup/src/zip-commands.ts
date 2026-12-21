import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, statSync } from 'node:fs';
import { rename, rm, rmdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { rustTrim } from '../../../platform/util/portable.ts';
import {
  claimCloudTransfer, handCloudTransferToCheckpoint, offerCloudTransfer,
} from '../../../platform/files/cloud-transfer.ts';
import type {
  BackupJobStartResponse, ResumableJobResponse,
} from '../../../../contracts/ipc/generated/L21-backup-governance.ts';
import type {
  BackupJobContext, BackupJobResultPayload, BackupJobParams, PersistedJob,
} from '../api.ts';
import { isZipExportCheckpoint, parseJobParams, type Jobs } from './jobs.ts';
import type { Governance } from './governance.ts';
import type { BackupCommands } from './backup-commands.ts';
import { backupInfo, createBackup, deleteBackup, type BackupContext } from './backup-manager.ts';
import { classifyRecoveryKind, loadManifest, normalizeBackupIdForDir, sha256FileFullAsync, type BackupManifest } from './manifest.ts';
import {
  assertPrivateBackupRoot, backupDir, isAutomaticBackupId, sanitizePathForUser, userHomeDir, validateBackupId, validateUserPath,
} from './paths.ts';
import {
  exportBackupToZip, importBackupFromZip, zipContainsEncryptedSecrets,
} from './zip.ts';
import { completeAuditLog, failAuditLog, newAuditLog, withAuditDetails } from '../repository/audit.ts';
import { ioMessage } from './io.ts';
import { readCloudZipAccess, readStoredZipPassword } from './zip-password.ts';
import type { Operations } from './operations.ts';
import { formatBackupProgressMessage, resolveBackupLocale } from './progress-messages.ts';
import { requestsAllAssetTypes } from './asset-catalog.ts';
import { DATABASE_IDS, type CoordinatedId } from './migrations.ts';
import { removeTempFile, walkActualFiles } from './zip/shared.ts';

// A failed import can be retried days later, after a download has reused the file name.
function zipRevision(path: string): string {
  const file = statSync(path, { bigint: true });
  return `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`;
}

/** A checkpoint can outlive its process. Only a marked, app-allocated source
 * in the exact private directory is disposable, even if the job was edited. */
async function removeTransferCopy(ctx: Context, path: string, kind: 'upload' | 'import'): Promise<void> {
  const dir = dirname(path);
  try {
    if (kind === 'import') {
      const root = join(ctx.app.dataDir, 'backups', 'cloud-downloads');
      if (dirname(dir) !== root || !/^recovered-[a-zA-Z0-9]{6}$/.test(basename(dir))
        || path !== join(dir, 'recovered.zip') || !lstatSync(dirname(root)).isDirectory()
        || !lstatSync(root).isDirectory()) return;
    } else {
      assertPrivateBackupRoot(ctx.app.dataDir);
      if (dirname(dir) !== backupDir(ctx.app.dataDir) || !/^\.cloud-upload-[a-zA-Z0-9]{6}$/.test(basename(dir))
        || path !== join(dir, 'upload.zip')) return;
    }
    if (!lstatSync(dir).isDirectory()) return;
    if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) await removeTempFile(ctx, path);
    await rmdir(dir);
  } catch (error) {
    ctx.logger('backup').warn(`清理备份传输副本失败: ${ioMessage(error)}`);
  }
}

export const STORED_CLOUD_ENCRYPTION_PASSWORD_REQUIRED_CODE = 'E_STORED_CLOUD_ENCRYPTION_PASSWORD_REQUIRED';
export const STORED_CLOUD_ENCRYPTION_PASSWORD_REQUIRED =
  '[E_STORED_CLOUD_ENCRYPTION_PASSWORD_REQUIRED] 已开启云端端到端加密，但安全存储里没有可用的备份密码。已拒绝继续，以免把无法整槽恢复的便携归档当成加密全保真。请重新配置云端加密密码后再试。';

const CLOUD_ENCRYPTION_PASSWORD_TOO_SHORT_CODE = 'E_CLOUD_ENCRYPTION_PASSWORD_TOO_SHORT';
const MIN_CLOUD_ENCRYPTION_PASSWORD_CHARS = 8;

export interface ZipCommandsOptions {
  readonly ctx: Context;
  readonly jobs: Jobs;
  readonly operations: Operations;
  readonly governance: Governance;
  readonly backupCommands: BackupCommands;
}

function nonEmptyPassword(password: string | null | undefined): string | null {
  if (password == null || rustTrim(password) === '') return null;
  return password;
}

function acceptZipEncryptionPassword(password: string): string {
  if (Array.from(password).length < MIN_CLOUD_ENCRYPTION_PASSWORD_CHARS) {
    throw new Error(`[${CLOUD_ENCRYPTION_PASSWORD_TOO_SHORT_CODE}] 云端端到端加密密码至少需要 ${MIN_CLOUD_ENCRYPTION_PASSWORD_CHARS} 个字符（不能为空白）`);
  }
  return password;
}

/** `commands_zip::resolve_zip_encryption_password`。 */
export function resolveZipEncryptionPassword(
  explicitPassword: string | null | undefined,
  useStored: boolean | null | undefined,
  storedPassword: string | null | undefined,
): string | null {
  const explicit = nonEmptyPassword(explicitPassword);
  if (explicit !== null) return acceptZipEncryptionPassword(explicit);
  if (useStored === true) {
    const stored = nonEmptyPassword(storedPassword);
    if (stored === null) throw new Error(STORED_CLOUD_ENCRYPTION_PASSWORD_REQUIRED);
    return acceptZipEncryptionPassword(stored);
  }
  return null;
}

/** `commands_zip::resolve_import_zip_password`。 */
export function resolveImportZipPassword(
  explicitPassword: string | null | undefined,
  useStored: boolean | null | undefined,
  storedPassword: string | null | undefined,
  zipHasSealedSecrets: boolean,
): string | null {
  if (!zipHasSealedSecrets) return nonEmptyPassword(explicitPassword);
  const explicit = nonEmptyPassword(explicitPassword);
  if (explicit !== null) return explicit;
  if (useStored === true) {
    const stored = nonEmptyPassword(storedPassword);
    if (stored === null) throw new Error(STORED_CLOUD_ENCRYPTION_PASSWORD_REQUIRED);
    return stored;
  }
  return null;
}

function storedCloudEncryptionPassword(ctx: Context): Promise<string | null> {
  return readStoredZipPassword(ctx.cloudConfig, ctx.secrets.openStore(ctx.app.dataDir));
}

function importBackupId(now = new Date()): string {
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0');
  const timestamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}_${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  const rand8 = randomUUID().replace(/-/g, '').slice(0, 8);
  return `${timestamp}_${rand8}_${pad(now.getUTCMilliseconds(), 3)}_imported`;
}

export class ZipCommands {
  readonly ctx: Context;
  readonly jobs: Jobs;
  readonly operations: Operations;
  readonly governance: Governance;
  readonly backupCommands: BackupCommands;
  private readonly importing = new Map<string, string>();

  constructor(options: ZipCommandsOptions) {
    this.ctx = options.ctx;
    this.jobs = options.jobs;
    this.operations = options.operations;
    this.governance = options.governance;
    this.backupCommands = options.backupCommands;
  }

  private context(): BackupContext { return this.backupCommands.context(); }

  private checkImportSource(path: string, jobId?: string): string {
    const revision = zipRevision(path);
    const current = this.importing.get(revision);
    if (current && current !== jobId) {
      throw new Error(formatBackupProgressMessage(resolveBackupLocale(this.ctx), 'zip.import.in_progress'));
    }
    return revision;
  }

  async listResumableJobs(): Promise<ResumableJobResponse[]> {
    const jobs = this.jobs.listResumableJobs();
    const result: ResumableJobResponse[] = [];
    for (const job of jobs) {
      result.push({ ...job, requires_password: await this.resumableJobRequiresPassword(job) });
    }
    return result;
  }

  private async resumableJobRequiresPassword(job: PersistedJob): Promise<boolean> {
    if (job.kind !== 'import') return false;
    let params: BackupJobParams;
    try {
      params = parseJobParams(job.params);
    } catch (error) {
      this.ctx.logger('backup').warn(`无法解析可恢复导入任务参数，暂不标记密码要求: job_id=${job.job_id}, ${ioMessage(error)}`);
      return false;
    }
    if (typeof params.zip_path !== 'string') return false;
    try {
      return await zipContainsEncryptedSecrets(this.ctx, params.zip_path);
    } catch (error) {
      this.ctx.logger('backup').warn(`无法检查可恢复导入任务是否携带密封载荷: job_id=${job.job_id}, ${ioMessage(error)}`);
      return false;
    }
  }

  async exportZip(args: {
    backupId: string;
    outputPath?: string | null;
    forCloudUpload?: boolean;
    expectedCloudGeneration?: number | null;
    compressionLevel?: number | null;
    includeChecksums?: boolean | null;
    encryptionPassword?: string | null;
    useStoredCloudEncryptionPassword?: boolean | null;
    excludeTrash?: boolean | null;
  }): Promise<BackupJobStartResponse> {
    const backupId = validateBackupId(args.backupId);
    if (args.outputPath != null) validateUserPath(args.outputPath);
    const managed = args.forCloudUpload === true && args.outputPath == null;
    const useStored = args.useStoredCloudEncryptionPassword === true && nonEmptyPassword(args.encryptionPassword) === null;
    const access = managed || useStored
      ? await readCloudZipAccess(this.ctx.cloudConfig, this.ctx.secrets.openStore(this.ctx.app.dataDir),
        useStored, args.expectedCloudGeneration)
      : null;
    const encryptionPassword = resolveZipEncryptionPassword(
      args.encryptionPassword, args.useStoredCloudEncryptionPassword, access?.password ?? null,
    );

    const compressionLevel = Math.min(args.compressionLevel ?? 6, 9);
    const includeChecksums = args.includeChecksums ?? true;
    const job = this.jobs.createJob('export');
    this.governance.trySaveAuditLog(withAuditDetails(newAuditLog({
      type: 'Backup', backup_type: 'Full', file_count: 0, total_size: 0,
    }, `zip_export/${backupId}`), {
      job_id: job.job_id, backup_id: backupId, compression_level: compressionLevel,
      include_checksums: includeChecksums, output_path: args.outputPath ?? null, subtype: 'zip_export',
    }));
    void this.executeExport(job, backupId, {
      outputPath: args.outputPath ?? null, compressionLevel, includeChecksums,
      cloudGeneration: managed ? access?.generation : undefined,
      encryptionPassword,
      excludeTrash: args.excludeTrash ?? null,
    }).catch(error => job.fail(`ZIP 导出失败: ${ioMessage(error)}`));
    const locale = resolveBackupLocale(this.ctx);
    return {
      job_id: job.job_id, kind: 'export', status: 'queued',
      message: formatBackupProgressMessage(locale, 'zip.export.started'),
    };
  }

  private async executeExport(
    job: BackupJobContext,
    backupId: string,
    options: {
      outputPath: string | null; compressionLevel: number; includeChecksums: boolean; cloudGeneration?: bigint;
      encryptionPassword: string | null;
      excludeTrash: boolean | null;
    },
  ): Promise<void> {
    const start = performance.now();
    const locale = resolveBackupLocale(this.ctx);
    const recordAuditFailure = (message: string): void => {
      this.governance.trySaveAuditLog(failAuditLog(withAuditDetails(newAuditLog({
        type: 'Backup', backup_type: 'Full', file_count: 0, total_size: 0,
      }, `zip_export/${backupId}`), { job_id: job.job_id, backup_id: backupId, subtype: 'zip_export' }),
      message, Math.trunc(performance.now() - start)));
    };
    const failJob = (message: string): void => {
      recordAuditFailure(message);
      job.fail(message);
    };
    const cancelJob = (message: string): void => {
      recordAuditFailure(message);
      job.cancelled(message);
    };
    const password = options.encryptionPassword;

    job.markRunning('queued', 0, formatBackupProgressMessage(locale, 'backup.waiting_for_operation'), 0, 0);
    let acquired: Awaited<ReturnType<Operations['acquireForJob']>>;
    try { acquired = await this.operations.acquireForJob('zip_export', job.job_id, () => job.isCancelled()); }
    catch (error) { failJob(`获取全局备份锁失败: ${ioMessage(error)}`); return; }
    if (acquired === 'cancelled') { cancelJob(formatBackupProgressMessage(locale, 'backup.cancelled_in_queue')); return; }
    const guard = acquired;
    let temporaryPath: string | undefined;
    try {
      const root = backupDir(this.ctx.app.dataDir);
      const source = join(root, backupId);
      if (!existsSync(source)) {
        failJob(`备份不存在: ${backupId}`);
        return;
      }
      const encrypted = password !== null;
      job.markRunning('scan', 0,
        formatBackupProgressMessage(
          locale,
          encrypted ? 'zip.export.sealing_full_start' : 'zip.export.scanning_backup_dir',
        ), 0, 1);
      if (job.isCancelled()) { cancelJob(formatBackupProgressMessage(locale, 'zip.export.cancelled')); return; }

      if (options.cloudGeneration !== undefined) {
        assertPrivateBackupRoot(this.ctx.app.dataDir);
        temporaryPath = join(mkdtempSync(join(root, '.cloud-upload-')), 'upload.zip');
      }
      const sourceManifest = loadManifest(join(source, 'manifest.json'));
      let restorable = false;
      try { restorable = encrypted && classifyRecoveryKind(sourceManifest).restorable; }
      catch { restorable = false; }

      const result = await exportBackupToZip(this.ctx, source, {
        compressionLevel: options.compressionLevel,
        outputPath: temporaryPath ?? options.outputPath,
        includeChecksums: options.includeChecksums,
        encryptionPassword: password,
        sealFullArchive: encrypted,
        beforePublish: () => { if (!this.jobs.beginCommit(job.job_id)) throw new Error('任务已被取消'); },
        excludeTrash: !encrypted && options.excludeTrash !== false,
      }, progress => {
        if (progress.phase === 'completed') return;
        const phase = progress.phase === 'scan' ? 'scan'
          : progress.phase === 'seal' || progress.phase === 'compress' ? 'compress' : 'verify';
        job.markRunning(phase, progress.progress, progress.message, progress.processedFiles, progress.totalFiles);
      }, () => job.isCancelled());
      if (job.isCancelled()) { cancelJob(formatBackupProgressMessage(locale, 'zip.export.cancelled')); return; }

      job.markRunning('cleanup', 98, formatBackupProgressMessage(locale, 'zip.export.finalizing'), result.fileCount, result.fileCount);
      const ratio = result.totalSize === 0 ? 0 : 1 - result.compressedSize / result.totalSize;
      const durationMs = Math.trunc(performance.now() - start);
      const recoveryKind = restorable ? 'disaster_recovery' : 'partial_archive';
      this.governance.trySaveAuditLog(completeAuditLog(withAuditDetails(newAuditLog({
        type: 'Backup', backup_type: 'Full', file_count: result.fileCount, total_size: result.compressedSize,
      }, `zip_export/${backupId}`), {
        job_id: job.job_id, backup_id: backupId, zip_path: result.zipPath,
        file_count: result.fileCount, total_size: result.totalSize,
        compressed_size: result.compressedSize, compression_ratio: ratio,
        zip_checksum: result.zipChecksum, subtype: 'zip_export', encrypted,
        recovery_kind: recoveryKind,
      }), durationMs));

      if (temporaryPath) {
        const zipPath = result.zipPath;
        offerCloudTransfer(this.ctx.app.dataDir, zipPath, 'upload',
          () => removeTransferCopy(this.ctx, zipPath, 'upload'), options.cloudGeneration);
        temporaryPath = undefined;
      }
      job.complete(formatBackupProgressMessage(locale, 'zip.export.completed_path', { zipPath: result.zipPath }), result.fileCount, result.fileCount, {
        success: true,
        output_path: result.zipPath,
        resolved_path: result.zipPath,
        message: encrypted
          ? formatBackupProgressMessage(
            locale,
            restorable ? 'zip.export.completed_encrypted_restorable' : 'zip.export.completed_encrypted_partial',
          )
          : formatBackupProgressMessage(locale, 'zip.export.completed_portable', {
            fileCount: result.fileCount, ratioPercent: (ratio * 100).toFixed(1),
          }),
        error: null,
        duration_ms: durationMs,
        stats: {
          file_count: result.fileCount, total_size: result.totalSize,
          compressed_size: result.compressedSize, compression_ratio: ratio,
          zip_checksum: result.zipChecksum, encrypted,
          recovery_kind: recoveryKind, restorable,
        },
        requires_restart: false,
        checkpoint_path: null,
        resumable_job_id: null,
      });
    } catch (error) {
      if (job.isCancelled()) { cancelJob(formatBackupProgressMessage(locale, 'zip.export.cancelled')); return; }
      const message = locale === 'en-US' ? `ZIP export failed: ${ioMessage(error)}` : `ZIP 导出失败: ${ioMessage(error)}`;
      recordAuditFailure(message);
      job.fail(message);
    } finally {
      if (temporaryPath) await removeTransferCopy(this.ctx, temporaryPath, 'upload');
      guard.release();
    }
  }

  async importZip(args: {
    zipPath: string;
    backupId?: string | null;
    password?: string | null;
    useStoredCloudEncryptionPassword?: boolean | null;
  }): Promise<BackupJobStartResponse> {
    const requestedBackupId = args.backupId == null ? null : validateBackupId(args.backupId);
    validateUserPath(args.zipPath);
    if (!existsSync(args.zipPath)) {
      throw new Error(`ZIP 文件不存在: ${sanitizePathForUser(args.zipPath, userHomeDir(this.ctx))}。请确认文件路径正确，或重新选择文件`);
    }
    const revision = this.checkImportSource(args.zipPath);
    const job = this.jobs.createJob('import');
    this.governance.trySaveAuditLog(withAuditDetails(newAuditLog({
      type: 'Backup', backup_type: 'Full', file_count: 0, total_size: 0,
    }, `zip_import/${requestedBackupId ?? 'auto'}`), {
      job_id: job.job_id, zip_path: args.zipPath, backup_id: requestedBackupId, subtype: 'zip_import',
    }));
    void this.executeImport(job, args.zipPath, revision, requestedBackupId, args.password ?? null,
      args.useStoredCloudEncryptionPassword ?? null, false)
      .catch(error => job.fail(`ZIP 导入失败: ${ioMessage(error)}`));
    const locale = resolveBackupLocale(this.ctx);
    return {
      job_id: job.job_id, kind: 'import', status: 'queued',
      message: formatBackupProgressMessage(locale, 'zip.import.started'),
    };
  }

  private async executeImport(
    job: BackupJobContext,
    zipPath: string,
    revision: string,
    backupId: string | null,
    explicitPassword: string | null,
    useStored: boolean | null,
    resumable: boolean,
    managedCheckpoint = false,
  ): Promise<void> {
    const root = this.ctx.app.dataDir;
    const release = managedCheckpoint ? () => removeTransferCopy(this.ctx, zipPath, 'import')
      : claimCloudTransfer(root, zipPath, 'import')?.release;
    this.importing.set(revision, job.job_id);
    try {
      await this.importFromPath(job, zipPath, revision, backupId, explicitPassword, useStored, resumable, release !== undefined);
    } finally {
      this.importing.delete(revision);
      if (release) {
        const status = this.jobs.getJob(job.job_id)?.status;
        if (status === 'completed' || status === 'cancelled' || !job.getCheckpoint()) await release();
        else handCloudTransferToCheckpoint(root, zipPath);
      }
    }
  }

  private async importFromPath(
    job: BackupJobContext,
    zipPath: string,
    revision: string,
    backupId: string | null,
    explicitPassword: string | null,
    useStored: boolean | null,
    resumable: boolean,
    managed: boolean,
  ): Promise<void> {
    const start = performance.now();
    const locale = resolveBackupLocale(this.ctx);
    const recordAuditFailure = (targetId: string, message: string): void => {
      this.governance.trySaveAuditLog(failAuditLog(withAuditDetails(newAuditLog({
        type: 'Backup', backup_type: 'Full', file_count: 0, total_size: 0,
      }, `zip_import/${targetId}`), {
        job_id: job.job_id, zip_path: zipPath, backup_id: targetId, subtype: 'zip_import',
      }), message, Math.trunc(performance.now() - start)));
    };
    const cancelEarly = (targetId: string, message: string): void => {
      recordAuditFailure(targetId, message);
      job.cancelled(message);
    };
    const failEarly = (targetId: string, message: string): void => {
      if (job.isCancelled()) return cancelEarly(targetId, formatBackupProgressMessage(locale, 'zip.import.cancelled'));
      recordAuditFailure(targetId, message);
      job.fail(message);
    };
    const initialAuditId = backupId ?? 'auto';
    let sealed: boolean;
    try { sealed = await zipContainsEncryptedSecrets(this.ctx, zipPath); }
    catch (error) {
      failEarly(initialAuditId, `无法读取 ZIP 文件: ${ioMessage(error)}`);
      return;
    }
    let password: string | null;
    try {
      const stored = (sealed && useStored === true && nonEmptyPassword(explicitPassword) === null)
        ? await storedCloudEncryptionPassword(this.ctx)
        : null;
      password = resolveImportZipPassword(explicitPassword, useStored, stored, sealed);
    } catch (error) {
      failEarly(initialAuditId, ioMessage(error));
      return;
    }

    job.markRunning('queued', 0, formatBackupProgressMessage(locale, 'backup.waiting_for_operation'), 0, 0);
    let acquired: Awaited<ReturnType<Operations['acquireForJob']>>;
    try { acquired = await this.operations.acquireForJob('zip_import', job.job_id, () => job.isCancelled()); }
    catch (error) { failEarly(initialAuditId, `获取全局备份锁失败: ${ioMessage(error)}`); return; }
    if (acquired === 'cancelled') { cancelEarly(initialAuditId, formatBackupProgressMessage(locale, 'backup.cancelled_in_queue')); return; }
    const guard = acquired;
    const root = backupDir(this.ctx.app.dataDir);
    let targetId = backupId ?? importBackupId();
    let targetDir = join(root, targetId);
    let stagingDir: string | null = null;
    try {
      if (revision !== zipRevision(zipPath)) throw new Error(formatBackupProgressMessage(locale, 'zip.import.source_changed'));
      try { targetId = validateBackupId(targetId); }
      catch (error) { failEarly(targetId, `backup_id 非法: ${ioMessage(error)}`); return; }
      if (isAutomaticBackupId(targetId)) {
        failEarly(targetId, '此名称为自动备份保留，请为导入的备份另取名称，避免被自动清理');
        return;
      }
      targetDir = join(root, targetId);
      const checkpoint = job.getCheckpoint();
      const processedCount = checkpoint
        ? Math.max(checkpoint.current_index, checkpoint.processed_items.length)
        : 0;
      // A failed job can be retried after another import has claimed the same backup ID.
      // Never resume into a published backup, even if an old checkpoint names it directly.
      if (lstatSync(targetDir, { throwIfNoEntry: false })) {
        failEarly(targetId, `备份已存在: ${targetId}`);
        return;
      }
      mkdirSync(root, { recursive: true, mode: 0o700 });
      assertPrivateBackupRoot(this.ctx.app.dataDir);
      const importRoot = join(root, '.importing');
      mkdirSync(importRoot, { recursive: true, mode: 0o700 });
      if (!lstatSync(importRoot).isDirectory()) throw new Error('ZIP 暂存根必须是普通目录');
      const stage = join(importRoot, validateBackupId(job.job_id));
      const existing = lstatSync(stage, { throwIfNoEntry: false });
      let isResuming = resumable && checkpoint?.partial_output === stage && existing?.isDirectory() === true;
      if (existing && !isResuming) throw new Error('ZIP 暂存目标已存在，拒绝覆盖');
      if (isResuming && (await walkActualFiles(stage)).some(path => /^\..+\.[\da-f-]{36}\.tmp$/i.test(basename(path)))) {
        // An interrupted atomic entry write is neither a verified file nor part
        // of the archive. Preserve the old private directory and extract afresh.
        await rename(stage, join(importRoot, `.${job.job_id}.${randomUUID()}.interrupted`));
        isResuming = false;
      }
      if (!isResuming) mkdirSync(stage, { mode: 0o700 });
      stagingDir = stage;

      const sourceParams: BackupJobParams = {
        zip_path: zipPath, zip_revision: revision, include_assets: false, include_checksums: false,
        ...(managed ? { cloud_transfer: true } : {}),
      };
      job.setParams({ ...sourceParams, backup_id: targetId });
      if (checkpoint === null) job.initCheckpoint(0);
      job.setPartialOutput(stagingDir);
      job.markRunning('scan', 0, formatBackupProgressMessage(
        locale,
        isResuming ? 'zip.import.resuming_validating' : 'zip.import.validating',
      ), 0, 0);
      job.updateZipCheckpoint(isResuming ? processedCount : 0, isResuming ? checkpoint?.total_items ?? 0 : 0);
      job.checkContinue();

      let legacyPartialEncryption = false;
      let legacyAnkiMediaMissing = false;
      let lastCheckpoint = 0;
      const fileCount = await importBackupFromZip(this.ctx, zipPath, stagingDir, {
        password,
        skipExisting: isResuming,
        onLegacyPartialEncryption: () => { legacyPartialEncryption = true; },
        onLegacyAnkiMediaMissing: () => { legacyAnkiMediaMissing = true; },
        onProgress: progress => {
          // Extraction completes in private staging. Only the published, checked copy is a result.
          if (progress.phase === 'completed') return;
          job.markRunning(progress.phase, progress.progress, progress.message, progress.processedFiles, progress.totalFiles);
          // Bound the number of job-record writes independently of the ZIP entry count.
          if (progress.progress >= lastCheckpoint + 5) {
            lastCheckpoint = progress.progress;
            // The extraction index includes directory entries, the verified file count does not.
            job.updateZipCheckpoint(progress.phase === 'verify' ? progress.totalFiles : progress.processedFiles, progress.totalFiles);
          }
        },
        isCancelled: () => job.isCancelled(),
      });
      if (revision !== zipRevision(zipPath)) throw new Error(formatBackupProgressMessage(locale, 'zip.import.source_changed'));
      if (!this.jobs.beginCommit(job.job_id)) throw new Error('任务已被取消');
      if (lstatSync(targetDir, { throwIfNoEntry: false })) throw new Error(`备份已存在: ${targetId}`);
      await rename(stagingDir, targetDir);
      stagingDir = null;
      const durationMs = Math.trunc(performance.now() - start);
      job.markRunning('cleanup', 95, formatBackupProgressMessage(locale, 'zip.import.cleaning_temp'), fileCount, fileCount);

      let info;
      try {
        const published = loadManifest(join(targetDir, 'manifest.json'));
        normalizeBackupIdForDir(published, targetId);
        info = backupInfo(published, root);
        if (info.recovery_kind === 'damaged') throw new Error('文件缺失或大小不符');
      } catch (error) {
        // The published directory is now a separate recovery record. A retry must
        // use a fresh ID while the checkpoint continues to own the same source ZIP.
        job.setParams(sourceParams);
        throw new Error(`导入后的备份 ${targetId} 校验失败：${ioMessage(error)}。请在未完成的备份任务中重试，将创建新副本。`);
      }
      const { restorable, recovery_kind: recoveryKind } = info;
      this.governance.trySaveAuditLog(completeAuditLog(withAuditDetails(newAuditLog({
        type: 'Backup', backup_type: 'Full', file_count: fileCount, total_size: 0,
      }, `zip_import/${targetId}`), {
        job_id: job.job_id, zip_path: zipPath, backup_id: targetId,
        backup_path: targetDir, file_count: fileCount, subtype: 'zip_import',
      }), durationMs));

      const payload: BackupJobResultPayload = {
        success: true,
        output_path: targetDir,
        resolved_path: null,
        message: formatBackupProgressMessage(locale, 'zip.import.completed_summary', {
          fileCount, backupId: targetId, restorable,
        }),
        error: null,
        duration_ms: durationMs,
        stats: {
          file_count: fileCount, backup_id: targetId, backup_path: targetDir,
          recovery_kind: recoveryKind, restorable,
          ...(legacyPartialEncryption ? { legacy_partial_encryption: true } : {}),
          ...(legacyAnkiMediaMissing ? { legacy_anki_media_missing: true } : {}),
        },
        requires_restart: false,
        checkpoint_path: null,
        resumable_job_id: null,
      };
      job.complete(formatBackupProgressMessage(locale, 'zip.import.completed', { fileCount }), fileCount, fileCount, payload);
    } catch (error) {
      if ((job.isCancelled() || !resumable) && stagingDir && existsSync(stagingDir)) {
        try { await rm(stagingDir, { recursive: true, force: true }); }
        catch (cleanupError) { this.ctx.logger('backup').warn(`清理失败的导入目录时出错: ${ioMessage(cleanupError)}`); }
      }
      if (job.isCancelled()) {
        cancelEarly(targetId, formatBackupProgressMessage(locale, 'zip.import.cancelled'));
        return;
      }
      const message = ioMessage(error);
      this.ctx.logger('backup').error(
        resumable ? `[data_governance] ZIP 导入失败: ${message}` : `[data_governance] ZIP 导入任务失败: ${message}`,
      );
      recordAuditFailure(targetId, message);
      job.fail(locale === 'en-US' ? `ZIP import failed: ${message}` : `ZIP 导入失败: ${message}`);
    } finally {
      guard.release();
    }
  }

  async backupAndExportZip(args: {
    outputPath: string;
    compressionLevel?: number | null;
    addToBackupList?: boolean | null;
    useTiered?: boolean | null;
    tiers?: string[] | null;
    includeAssets?: boolean | null;
    assetTypes?: string[] | null;
    encryptionPassword?: string | null;
    excludeTrash?: boolean | null;
  }): Promise<BackupJobStartResponse> {
    validateUserPath(args.outputPath);
    const compressionLevel = Math.min(args.compressionLevel ?? 6, 9);
    const addToBackupList = args.addToBackupList ?? true;
    const useTiered = args.useTiered ?? false;
    const job = this.jobs.createJob('export');
    this.governance.trySaveAuditLog(withAuditDetails(newAuditLog({
      type: 'Backup', backup_type: 'Full', file_count: 0, total_size: 0,
    }, `zip_export_backup/${job.job_id}`), {
      job_id: job.job_id, output_path: args.outputPath, compression_level: compressionLevel,
      add_to_backup_list: addToBackupList, use_tiered: useTiered, subtype: 'backup_and_export',
    }), { createIfMissing: false });
    void this.executeBackupAndExport(job, {
      outputPath: args.outputPath, compressionLevel, addToBackupList, useTiered,
      tiers: args.tiers ?? null, includeAssets: args.includeAssets ?? null,
      assetTypes: args.assetTypes ?? null, encryptionPassword: args.encryptionPassword ?? null,
      excludeTrash: args.excludeTrash ?? null,
    }).catch(error => job.fail(`备份导出失败: ${ioMessage(error)}`));
    const locale = resolveBackupLocale(this.ctx);
    return {
      job_id: job.job_id, kind: 'export', status: 'queued',
      message: formatBackupProgressMessage(locale, 'zip.backup_and_export.started'),
    };
  }

  private async executeBackupAndExport(
    job: BackupJobContext,
    args: {
      outputPath: string; compressionLevel: number; addToBackupList: boolean; useTiered: boolean;
      tiers: string[] | null; includeAssets: boolean | null; assetTypes: string[] | null;
      encryptionPassword: string | null; excludeTrash: boolean | null;
    },
  ): Promise<void> {
    const start = performance.now();
    const locale = resolveBackupLocale(this.ctx);
    const root = backupDir(this.ctx.app.dataDir);
    let manifest: BackupManifest | null = null;
    // The local manifest is published before ZIP compression. Report only an
    // actual, intact local copy, independently of the requested retention flag.
    const retainedSnapshot = () => {
      if (!manifest) return undefined;
      try {
        const saved = loadManifest(join(root, manifest.backup_id, 'manifest.json'));
        if (saved.backup_id !== manifest.backup_id) return undefined;
        const info = backupInfo(saved, root);
        if (info.recovery_kind === 'damaged') return undefined;
        return { add_to_backup_list: true, backup_id: info.path, local_restorable: info.restorable };
      } catch { return undefined; }
    };
    const recordAuditFailure = (message: string): void => {
      this.governance.trySaveAuditLog(failAuditLog(withAuditDetails(newAuditLog({
        type: 'Backup', backup_type: 'Full', file_count: 0, total_size: 0,
      }, `zip_export_backup/${job.job_id}`), {
        job_id: job.job_id, output_path: args.outputPath, subtype: 'backup_and_export',
      }), message, Math.trunc(performance.now() - start)));
    };
    const failJob = (message: string): void => {
      recordAuditFailure(message);
      job.fail(message, retainedSnapshot());
    };
    const cancelJob = (message: string): void => {
      recordAuditFailure(message);
      job.cancelled(message, retainedSnapshot());
    };
    job.markRunning('queued', 0, formatBackupProgressMessage(locale, 'backup.waiting_for_operation'), 0, 0);
    let acquired: Awaited<ReturnType<Operations['acquireForJob']>>;
    try { acquired = await this.operations.acquireForJob('backup', job.job_id, () => job.isCancelled()); }
    catch (error) { failJob(`获取全局备份锁失败: ${ioMessage(error)}`); return; }
    if (acquired === 'cancelled') { cancelJob(formatBackupProgressMessage(locale, 'backup.cancelled_in_queue')); return; }
    const guard = acquired;
    try {
      if (lstatSync(args.outputPath, { throwIfNoEntry: false })) {
        failJob(formatBackupProgressMessage(locale, 'zip.export.already_exists'));
        return;
      }
      const includeAssets = args.includeAssets ?? !args.useTiered;
      job.setParams({
        backup_type: args.useTiered ? 'tiered' : includeAssets ? 'full' : 'database_only',
        include_assets: includeAssets,
        asset_types: args.assetTypes ?? undefined,
        output_path: args.outputPath,
        compression_level: args.compressionLevel,
        include_checksums: true,
      });
      if (!existsSync(root)) mkdirSync(root, { recursive: true });
      job.markRunning('scan', 2, formatBackupProgressMessage(locale, 'backup.preparing'), 0, 1);
      if (job.isCancelled()) { cancelJob(formatBackupProgressMessage(locale, 'zip.backup_and_export.cancelled')); return; }

      let selected: readonly CoordinatedId[] = DATABASE_IDS;
      let backupIdSuffix: string | undefined;
      let missingStyle: 'full' | 'tiered' = 'full';
      if (args.useTiered) {
        const parsedTiers = (args.tiers ?? ['core']).map(tier => tier.toLowerCase()).filter(tier => {
          if (['core', 'important', 'rebuildable', 'large_assets', 'largeassets'].includes(tier)) return true;
          this.ctx.logger('backup').warn(`[data_governance] 未知分层备份层级: ${tier}`);
          return false;
        });
        if (parsedTiers.length === 0) { failJob('分层备份至少需要一个有效层级'); return; }
        selected = DATABASE_IDS.filter(id =>
          parsedTiers.some(tier => (tier === 'core' && (id === 'chat_v2' || id === 'vfs' || id === 'mistakes'))
            || (tier === 'important' && id === 'llm_usage')));
        backupIdSuffix = 'tiered';
        missingStyle = 'tiered';
      }

      job.markRunning('checkpoint', 15, formatBackupProgressMessage(locale, 'backup.checkpointing_databases'), 0, selected.length);
      // Rust commands_zip.rs:427-516：屏障覆盖数据库/资产 staging，释放失败优先于备份结果。
      let barrier;
      try { barrier = await this.operations.enterSnapshotBarrier(); }
      catch (error) { failJob(`无法建立一致备份快照: ${ioMessage(error)}`); return; }
      let backupFailure: unknown = null;
      try {
        const fullSelection = includeAssets && requestsAllAssetTypes(args.assetTypes);
        manifest = await createBackup(this.context(), {
          includeAssets,
          requireFull: !args.useTiered && fullSelection,
          assetTypes: args.assetTypes,
          selectedDatabases: selected,
          backupIdSuffix,
          missingDatabaseStyle: missingStyle,
          ...(fullSelection
            ? { assetOptions: { max_file_size: Number.MAX_SAFE_INTEGER, max_total_size: Number.MAX_SAFE_INTEGER } }
            : {}),
          onProgress: (phase, message, processed, total) => {
            if (phase === 'verify' && processed === total) return;
            job.markRunning(phase === 'verify' ? 'verify' : 'checkpoint', phase === 'verify' ? 55 : 30, message, processed, total);
          },
          checkContinue: () => job.checkContinue(),
        });
      } catch (error) { backupFailure = error; }
      let releaseFailure: unknown = null;
      try { barrier.release(); } catch (error) { releaseFailure = error; }
      if (releaseFailure !== null) { failJob(ioMessage(releaseFailure)); return; }
      if (backupFailure !== null) throw backupFailure;
      if (manifest === null) throw new Error('备份并导出未生成清单');
      if (job.isCancelled()) { cancelJob(formatBackupProgressMessage(locale, 'zip.backup_and_export.cancelled')); return; }

      job.markRunning('compress', 62, formatBackupProgressMessage(locale, 'zip.export.compressing_archive'), 0, 1);
      const zipPath = args.outputPath;
      const result = await exportBackupToZip(this.ctx, join(root, manifest.backup_id), {
        compressionLevel: args.compressionLevel,
        outputPath: zipPath,
        includeChecksums: true,
        encryptionPassword: args.encryptionPassword,
        sealFullArchive: args.encryptionPassword !== null,
        beforePublish: () => { if (!this.jobs.beginCommit(job.job_id)) throw new Error('任务已被取消'); },
        excludeTrash: args.encryptionPassword === null && args.excludeTrash !== false,
      }, progress => {
        if (progress.phase === 'completed') return;
        job.markRunning('compress', 62 + (progress.progress / 100) * 33,
          progress.message, progress.processedFiles, progress.totalFiles);
      }, () => job.isCancelled());

      let restorable = false;
      if (args.encryptionPassword !== null) {
        try { restorable = classifyRecoveryKind(manifest).restorable; }
        catch { restorable = false; }
      }
      const recoveryKind = restorable ? 'disaster_recovery' : 'partial_archive';
      job.markRunning('cleanup', 98, formatBackupProgressMessage(locale, 'zip.export.finalizing'), 1, 1);

      let savedLocally = args.addToBackupList;
      if (!args.addToBackupList) {
        // This is the only path that retires a verified source. Check the final
        // name, not just the private file hashed before publication.
        const published = lstatSync(result.zipPath, { throwIfNoEntry: false });
        if (!published?.isFile() || published.size !== result.compressedSize
          || await sha256FileFullAsync(result.zipPath) !== result.zipChecksum) {
          throw new Error(formatBackupProgressMessage(locale, 'zip.export.file_changed'));
        }
        try { await deleteBackup(root, manifest.backup_id); }
        catch (error) {
          savedLocally = retainedSnapshot() !== undefined;
          this.ctx.logger('backup').warn(`备份已导出但清理中间目录失败: ${manifest.backup_id} - ${ioMessage(error)}`);
        }
      }

      const durationMs = Math.trunc(performance.now() - start);
      const ratio = result.totalSize === 0 ? 0 : 1 - result.compressedSize / result.totalSize;
      const payload: BackupJobResultPayload = {
        success: true,
        output_path: result.zipPath,
        resolved_path: null,
        message: args.encryptionPassword !== null && !restorable
          ? formatBackupProgressMessage(locale, 'zip.export.completed_encrypted_partial')
          : formatBackupProgressMessage(locale, 'zip.backup_and_export.completed_summary', {
            fileCount: result.fileCount, compressedSize: result.compressedSize, restorable,
          }),
        error: null,
        duration_ms: durationMs,
        stats: {
          backup_id: manifest.backup_id,
          zip_path: result.zipPath,
          compression_level: args.compressionLevel,
          compression_ratio: ratio,
          add_to_backup_list: savedLocally,
          use_tiered: args.useTiered,
          include_assets: includeAssets,
          encrypted: args.encryptionPassword !== null,
          recovery_kind: recoveryKind,
          restorable,
        },
        requires_restart: false,
        checkpoint_path: null,
        resumable_job_id: null,
      };
      this.governance.trySaveAuditLog(completeAuditLog(withAuditDetails(newAuditLog({
        type: 'Backup', backup_type: 'Full', file_count: result.fileCount, total_size: result.compressedSize,
      }, `zip_export_backup/${manifest.backup_id}`), {
        job_id: job.job_id, backup_id: manifest.backup_id, zip_path: result.zipPath,
        compressed_size: result.compressedSize, encrypted: args.encryptionPassword !== null,
        recovery_kind: recoveryKind, subtype: 'backup_and_export',
      }), durationMs));
      job.complete(formatBackupProgressMessage(locale, 'zip.backup_and_export.completed'), 1, 1, payload);
    } catch (error) {
      if (job.isCancelled()) { cancelJob(formatBackupProgressMessage(locale, 'zip.backup_and_export.cancelled')); return; }
      failJob(locale === 'en-US' ? `Backup export failed: ${ioMessage(error)}` : `备份导出失败: ${ioMessage(error)}`);
    } finally {
      guard.release();
    }
  }

  async resumeBackupJob(args: { jobId: string; password?: string | null }): Promise<BackupJobStartResponse> {
    const persisted = this.jobs.loadPersistedJobs().find(job => job.job_id === args.jobId);
    if (!persisted) throw new Error(`未找到可恢复的任务: ${args.jobId}`);
    if (persisted.status !== 'failed') {
      throw new Error(`任务状态为 ${persisted.status}，仅失败状态的任务可恢复。请等待任务完成或创建新任务`);
    }
    if (!persisted.checkpoint) throw new Error('任务没有检查点信息，无法恢复。请创建新的备份任务重试');

    const locale = resolveBackupLocale(this.ctx);
    if (isZipExportCheckpoint(persisted)) throw new Error(formatBackupProgressMessage(locale, 'zip.export.restart_required'));
    if (persisted.kind === 'export') return this.backupCommands.resumeExportJob(persisted);

    let params: BackupJobParams;
    try {
      params = parseJobParams(persisted.params);
    } catch {
      params = { include_assets: false, include_checksums: false };
    }
    if (typeof params.zip_path !== 'string') throw new Error('导入任务缺少 ZIP 路径参数');
    const zipPath = params.zip_path;
    if (!existsSync(zipPath)) {
      throw new Error(`ZIP 文件不存在: ${sanitizePathForUser(zipPath, userHomeDir(this.ctx))}。请确认文件路径正确，或重新选择文件`);
    }
    const revision = this.checkImportSource(zipPath, args.jobId);
    if (params.zip_revision && params.zip_revision !== revision) {
      throw new Error(formatBackupProgressMessage(locale, 'zip.import.source_changed'));
    }
    const restored = this.jobs.restoreJobFromPersisted(persisted);
    void this.executeImport(restored, zipPath, revision, params.backup_id ?? null,
      args.password ?? null, null, true, params.cloud_transfer === true)
      .catch(error => restored.fail(`ZIP 导入失败: ${ioMessage(error)}`));
    return {
      job_id: restored.job_id, kind: 'import', status: 'queued',
      message: formatBackupProgressMessage(locale, 'zip.import.resumed'),
    };
  }
}
