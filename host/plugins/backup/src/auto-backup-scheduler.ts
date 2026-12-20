/**
 * 自动备份调度器（`src-tauri/src/backup_config.rs:276–628` `start_auto_backup_scheduler` /
 * `check_and_perform_auto_backup`，`:693–711` 上次自动备份时间的读写）。
 *
 * - 启动 120 秒后首次检查，之后每次检查结束再等 3600 秒；每轮重新读取 `backup.config`，
 *   配置改动在下一轮生效（与 Rust 相同，没有立即触发）。
 * - 进程级重入标志 {@link AUTO_BACKUP_RUNNING} 对应 Rust 的 static `AUTO_BACKUP_RUNNING`。
 * - 计时器随插件卸载清除；在途备份在下一个检查点中止：释放快照屏障与全局租约、删除暂存目录，
 *   任务标记为取消，不写失败状态（Rust 进程退出时同样只留下本轮的尝试状态，下次启动重新到期）。
 */
import { realpath, rename } from 'node:fs/promises';
import type { Context } from '@deepseek-ai/cordis';
import type { BackgroundTasks } from '../../../platform/diagnostics/api.ts';
import { AppError } from '../../../platform/errors/api.ts';
import type { SettingsStore } from '../../../platform/settings/api.ts';
import {
  BackupConfigError, cleanupOldBackups, createAutoBackupLock, createAutoBackupOutputDir,
  createAutoBackupStagingDir, defaultAutoBackupStatus, defaultBackupConfig,
  getEffectiveBackupDir, parseAutoBackupStatus, parseBackupConfig, serializeAutoBackupStatus, sweepStaleAutoBackupStagingDirs,
  type AutoBackupStatus, type BackupConfig,
} from '../../../platform/settings/backup-config.ts';
import { isCryptoSecretBackupRelativePath } from '../../../platform/storage/backup-common.ts';
import { civilTime, nowEpochNanos, parseRfc3339, toRfc3339 } from '../../../platform/time/index.ts';
import { join } from '../../../platform/util/path.ts';
import { ZipFileReader } from '../../../platform/zip/index.ts';
import type { BackupJobContext, BackupJobManager, BackupJobResultPayload } from '../api.ts';
import { cleanupOldBackups as cleanupLocalBackups, createBackup, verifyWithAssets } from './backup-manager.ts';
import { assertPrivateBackupRoot, backupDir } from './paths.ts';
import { portableManifestObject } from './zip-policy.ts';
import { ioMessage, isPathWithin } from './io.ts';
import {
  MANIFEST_FILENAME, checkManifestCompatibility, classifyRecoveryKind, loadManifest, parseManifest, sha256FileFullAsync, validateForSlotRestore,
  type BackupManifest,
} from './manifest.ts';
import type { Operations } from './operations.ts';
import { exportBackupToZip } from './zip.ts';
import { formatBackupProgressMessage, resolveBackupLocale } from './progress-messages.ts';

export const AUTO_BACKUP_INITIAL_DELAY_MS = 120_000;
export const AUTO_BACKUP_CHECK_INTERVAL_MS = 3_600_000;

const BACKUP_CONFIG_KEY = 'backup.config';
const LAST_AUTO_BACKUP_KEY = 'backup.last_auto_backup_time';
const AUTO_BACKUP_STATUS_KEY = 'backup.auto_backup_status';

const HOUR_NS = 3_600_000_000_000n;
const GIB = 1024 * 1024 * 1024;
/** `PORTABLE_ASSET_BUDGET`（`backup_config.rs:445`）。 */
const PORTABLE_ASSET_BUDGET = 16 * GIB;
/** `PORTABLE_SNAPSHOT_BUDGET`（`backup_config.rs:481`）。 */
const PORTABLE_SNAPSHOT_BUDGET = 19n * BigInt(GIB);
const ABORTED_MESSAGE = '自动备份已中止：应用正在退出';

/** `AUTO_BACKUP_RUNNING`（`backup_config.rs:237`）：进程级，所有插件实例共享。 */
export const AUTO_BACKUP_RUNNING = createAutoBackupLock();

export interface AutoBackupSchedulerOptions {
  readonly ctx: Context;
  readonly jobs: BackupJobManager;
  readonly operations: Operations;
  /** Rust `Utc::now()`（纪元纳秒）；测试注入假时钟。 */
  readonly now?: () => bigint;
}

export interface AutoBackupScheduler {
  /** 启动调度（只生效一次）；120 秒后首次检查。 */
  start(): void;
  /** 清除计时器并中止在途备份；之后不再触发。 */
  stop(): void;
}

interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  debug(message: string): void;
}

interface CheckEnv {
  readonly ctx: Context;
  readonly jobs: BackupJobManager;
  readonly operations: Operations;
  readonly now: () => bigint;
  readonly aborted: () => boolean;
  readonly log: Logger;
}

interface PublishedBackup {
  artifactName: string;
  recoveryKind: 'disaster_recovery' | 'partial_archive';
  localBackupId: string;
}

class AutoBackupAborted extends Error {
  constructor() {
    super(ABORTED_MESSAGE);
    this.name = 'AutoBackupAborted';
  }
}

export function createAutoBackupScheduler(options: AutoBackupSchedulerOptions): AutoBackupScheduler {
  const { ctx, jobs, operations } = options;
  const log: Logger = ctx.logger('backup');
  const now = options.now ?? nowEpochNanos;
  let started = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const env: CheckEnv = { ctx, jobs, operations, now, aborted: () => stopped, log };

  const schedule = (delayMs: number): void => {
    if (stopped) return;
    timer = setTimeout(fire, delayMs);
  };

  const runOnce = async (): Promise<void> => {
    if (!AUTO_BACKUP_RUNNING.tryAcquire()) {
      log.debug('[AutoBackup] 上一次备份仍在运行，跳过本次检查');
      return;
    }
    let failure: unknown = null;
    try {
      await checkAndPerformAutoBackup(env);
    } catch (error) {
      failure = error;
    } finally {
      AUTO_BACKUP_RUNNING.release();
    }
    if (failure !== null) log.warn(`[AutoBackup] 自动备份检查失败: ${ioMessage(failure)}`);
  };

  function fire(): void {
    timer = null;
    if (stopped) return;
    const background = backgroundTasks(ctx);
    // F4 `backgroundTasks`：退出时等待在途检查；正在关闭时拒绝新任务。
    const pending = background === undefined ? runOnce() : background.spawn(runOnce);
    if (pending === null) return;
    const next = (): void => schedule(AUTO_BACKUP_CHECK_INTERVAL_MS);
    void pending.then(next, next);
  }

  return {
    start() {
      if (started || stopped) return;
      started = true;
      log.info('[AutoBackup] 自动备份调度器已启动');
      schedule(AUTO_BACKUP_INITIAL_DELAY_MS);
    },
    stop() {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}

function backgroundTasks(ctx: Context): BackgroundTasks | undefined {
  try { return ctx.get('backgroundTasks') as BackgroundTasks | undefined; }
  catch { return undefined; }
}

function databaseError(error: unknown): BackupConfigError {
  return new BackupConfigError(AppError.database(`数据库错误: ${ioMessage(error)}`), { cause: error });
}

function readSetting(settings: SettingsStore, key: string): string | null {
  try { return settings.get(key); }
  catch (error) { throw databaseError(error); }
}

function writeSetting(settings: SettingsStore, key: string, value: string): void {
  try { settings.save(key, value); }
  catch (error) { throw databaseError(error); }
}

/** `BackupConfig::load`。 */
function loadBackupConfig(settings: SettingsStore): BackupConfig {
  const raw = readSetting(settings, BACKUP_CONFIG_KEY);
  return raw === null ? defaultBackupConfig() : parseBackupConfig(raw);
}

/** `AutoBackupStatus::load`。 */
function loadAutoBackupStatus(settings: SettingsStore): AutoBackupStatus {
  const raw = readSetting(settings, AUTO_BACKUP_STATUS_KEY);
  return raw === null ? defaultAutoBackupStatus() : parseAutoBackupStatus(raw);
}

/** `AutoBackupStatus::save`。 */
function saveAutoBackupStatus(settings: SettingsStore, status: AutoBackupStatus): void {
  writeSetting(settings, AUTO_BACKUP_STATUS_KEY, serializeAutoBackupStatus(status));
}

/** `get_last_auto_backup_time`：解析失败记 warn 并视为从未备份。 */
function getLastAutoBackupTime(settings: SettingsStore, log: Logger): bigint | null {
  const raw = readSetting(settings, LAST_AUTO_BACKUP_KEY);
  if (raw === null) return null;
  const parsed = parseRfc3339(raw);
  if (parsed === null) {
    log.warn(`[AutoBackup] 解析上次备份时间失败: ${rfc3339ParseError(raw)}`);
    return null;
  }
  return parsed.epochNanos;
}

/**
 * chrono `ParseError` 的 Display（只用于日志）：形状不完整为 premature end of input，
 * 合法前缀后还有字符为 trailing input，形状完整但字段越界为 input is out of range。
 */
function rfc3339ParseError(value: string): string {
  const shape = 'dddd-dd-ddTdd:dd:dd';
  for (let i = 0; i < shape.length; i++) {
    if (i >= value.length) return 'premature end of input';
    const char = value[i]!;
    const expected = shape[i]!;
    const ok = expected === 'd' ? char >= '0' && char <= '9'
      : expected === 'T' ? char === 'T' || char === 't' || char === ' '
        : char === expected;
    if (!ok) return 'input contains invalid characters';
  }
  const tail = /^(?:\.\d+)?(?:[Zz]|[+\-\u2212]\d{2}:\d{2})/.exec(value.slice(shape.length));
  if (tail === null) {
    return /^(?:\.\d*)?(?:[+\-\u2212](?:\d{0,2}|\d{2}:\d?))?$/.test(value.slice(shape.length))
      ? 'premature end of input'
      : 'input contains invalid characters';
  }
  return shape.length + tail[0].length < value.length ? 'trailing input' : 'input is out of range';
}

/** `Utc::now().format("%Y%m%d-%H%M%S")`。 */
function zipTimestamp(epochNanos: bigint): string {
  const t = civilTime(epochNanos, false);
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0');
  return `${pad(t.year, 4)}${pad(t.month)}${pad(t.day)}-${pad(t.hour)}${pad(t.minute)}${pad(t.second)}`;
}

class AutoBackupConfigChanged extends Error {}

function ensureCurrentConfig(settings: SettingsStore, expected: BackupConfig): void {
  const current = loadBackupConfig(settings);
  if (!current.autoBackupEnabled || current.backupDirectory !== expected.backupDirectory
    || current.autoBackupIntervalHours !== expected.autoBackupIntervalHours
    || current.maxBackupCount !== expected.maxBackupCount) {
    throw new AutoBackupConfigChanged();
  }
}

/** `check_and_perform_auto_backup`（`backup_config.rs:318–628`）。 */
async function checkAndPerformAutoBackup(env: CheckEnv): Promise<void> {
  const { ctx, jobs, log } = env;
  const settings = ctx.settings;
  const config = loadBackupConfig(settings);

  if (!config.autoBackupEnabled) {
    const status = loadAutoBackupStatus(settings);
    if (status.nextDueAt !== null) {
      status.nextDueAt = null;
      saveAutoBackupStatus(settings, status);
    }
    return;
  }

  // Either success record may have failed independently after the files were published.
  const recorded = getLastAutoBackupTime(settings, log);
  let status: AutoBackupStatus;
  try {
    status = loadAutoBackupStatus(settings);
  } catch (error) {
    jobs.createJob('export').fail(`读取自动备份状态失败: ${ioMessage(error)}`);
    throw error;
  }
  const successful = status.lastSuccessAt ? parseRfc3339(status.lastSuccessAt)?.epochNanos ?? null : null;
  const lastBackupTime = recorded === null || (successful !== null && successful > recorded) ? successful : recorded;
  const now = env.now();
  const intervalHours = BigInt(config.autoBackupIntervalHours);
  const interval = intervalHours * HOUR_NS;
  const nextDue = lastBackupTime === null ? now : lastBackupTime + interval;
  // chrono `num_hours()` 向零截断，与 BigInt 除法相同；时钟回拨（now < last）时为负数，不到期。
  const shouldBackup = lastBackupTime === null || (now - lastBackupTime) / HOUR_NS >= intervalHours;

  if (!shouldBackup) {
    const nextDueAt = toRfc3339(nextDue);
    const attempt = status.lastAttemptAt ? parseRfc3339(status.lastAttemptAt)?.epochNanos ?? null : null;
    const recoverStatus = status.lastJobId && attempt !== null && recorded !== null && recorded >= attempt
      && (successful === null || successful < recorded);
    if (recoverStatus) status.lastSuccessAt = toRfc3339(recorded);
    if (recoverStatus || status.nextDueAt !== nextDueAt) {
      status.nextDueAt = nextDueAt;
      saveAutoBackupStatus(settings, status);
    }
    return;
  }

  const locale = resolveBackupLocale(env.ctx);
  log.info('[AutoBackup] 开始执行自动备份...');
  const job = jobs.createJob('export');
  job.setParams({ backup_type: 'automatic_backup', include_assets: true, compression_level: 6, include_checksums: true });
  job.markRunning('scan', 2, formatBackupProgressMessage(locale, 'auto_backup.building_snapshot'), 0, 4);

  status.lastAttemptAt = toRfc3339(now);
  status.lastError = null;
  status.lastJobId = job.job_id;
  status.nextDueAt = null;
  try {
    saveAutoBackupStatus(settings, status);
  } catch (error) {
    job.fail(`持久化自动备份尝试状态失败: ${ioMessage(error)}`);
    throw error;
  }

  let outcome: PublishedBackup;
  try {
    outcome = await performAttempt({ ...env, aborted: () => env.aborted() || job.isCancelled() }, config, job);
  } catch (error) {
    const configChanged = error instanceof AutoBackupConfigChanged;
    if (env.aborted() || job.isCancelled() || configChanged) {
      const reason = env.aborted() ? ABORTED_MESSAGE
        : formatBackupProgressMessage(locale, configChanged ? 'auto_backup.config_changed' : 'backup.cancelled');
      status.nextDueAt = env.aborted() || configChanged ? null : toRfc3339(env.now() + HOUR_NS);
      try { saveAutoBackupStatus(settings, status); }
      catch (saveError) { log.warn(`[AutoBackup] 持久化取消状态失败: ${ioMessage(saveError)}`); }
      job.cancelled(reason);
      log.info(`[AutoBackup] ${reason}`);
      return;
    }
    status.lastError = ioMessage(error);
    status.nextDueAt = toRfc3339(env.now() + HOUR_NS);
    try {
      saveAutoBackupStatus(settings, status);
    } catch (saveError) {
      log.error(`[AutoBackup] 持久化失败状态失败: ${ioMessage(saveError)}`);
    }
    job.fail(ioMessage(error));
    throw error;
  }

  const completedAt = env.now();
  let timeSaved = true;
  let statusSaved = true;
  try {
    writeSetting(settings, LAST_AUTO_BACKUP_KEY, toRfc3339(completedAt));
  } catch (error) {
    timeSaved = false;
    log.warn(`[AutoBackup] 持久化自动备份成功时间失败: ${ioMessage(error)}`);
  }
  status.lastSuccessAt = toRfc3339(completedAt);
  status.lastError = null;
  status.nextDueAt = toRfc3339(completedAt + interval);
  try {
    saveAutoBackupStatus(settings, status);
  } catch (error) {
    statusSaved = false;
    log.warn(`[AutoBackup] 持久化自动备份成功状态失败: ${ioMessage(error)}`);
  }
  const warning = timeSaved && statusSaved ? '' : ' ' + formatBackupProgressMessage(
    locale, timeSaved || statusSaved ? 'auto_backup.status_save_failed' : 'auto_backup.next_due_unknown',
  );
  const disasterRecovery = outcome.recoveryKind === 'disaster_recovery';
  const result: BackupJobResultPayload = {
    success: true,
    output_path: outcome.artifactName,
    resolved_path: null,
    message: formatBackupProgressMessage(
      locale,
      disasterRecovery ? 'auto_backup.completed_encrypted' : 'auto_backup.completed_portable',
    ) + warning,
    error: null,
    duration_ms: null,
    stats: {
      automatic: true, recovery_kind: outcome.recoveryKind, restorable: disasterRecovery,
      local_backup_id: outcome.localBackupId, local_restorable: true,
      ...(warning ? { status_persisted: false, next_due_known: timeSaved || statusSaved } : {}),
    },
    requires_restart: false,
    checkpoint_path: null,
    resumable_job_id: null,
  };
  job.complete(formatBackupProgressMessage(locale, 'auto_backup.completed', { zipName: outcome.artifactName }) + warning, 4, 4, result);
}

/** 全局租约内的一次备份尝试（`backup_config.rs:390–533` 的 permit + spawn_blocking 闭包）。 */
async function performAttempt(
  env: CheckEnv,
  config: BackupConfig,
  job: BackupJobContext,
): Promise<PublishedBackup> {
  const { ctx, operations, log } = env;
  // RUST-FIX(RF-W30-auto-backup-operation-guard): Rust 只拿 BACKUP_GLOBAL_LIMITER 许可（backup_config.rs:399），
  // 不登记当前操作、不持有跨进程锁；这里取完整数据治理租约，kind=AutoBackup。
  const acquired = await operations.acquireForJob('auto_backup', job.job_id, env.aborted);
  if (acquired === 'cancelled') throw new AutoBackupAborted();
  try {
    ensureCurrentConfig(ctx.settings, config);
    // The live slot is the only valid source. Falling back to another writable directory can
    // accidentally package a stale installation instead of the current study data.
    const root = ctx.storage.locations.activeDir;
    const backupsDir = await getEffectiveBackupDir(config, root);
    await createAutoBackupOutputDir(backupsDir);
    const appRoot = await realpath(ctx.app.dataDir);
    const slots = join(appRoot, 'slots');
    if (isPathWithin(slots, await realpath(backupsDir))) {
      throw new Error('自动备份目录不能位于学习数据槽内，请选择其他目录，避免备份递归或被恢复覆盖');
    }
    const localRoot = backupDir(ctx.app.dataDir);
    await createAutoBackupOutputDir(localRoot);
    assertPrivateBackupRoot(ctx.app.dataDir);
    // RUST-FIX(RF-W30-auto-backup-staging-sweep): Rust 的 TempDir 在进程退出或崩溃时不会 drop，暂存目录永久残留。
    await sweepStaleAutoBackupStagingDirs(root, message => log.warn(message), message => log.info(message));
    // 原始备份包含 crypto/，只能暂存在本机应用数据目录；自定义目录可能被网盘客户端同步。
    const staging = await createAutoBackupStagingDir(root);
    try {
      return await backupThroughStaging(env, config, job, root, staging.path, backupsDir);
    } finally {
      // tempfile::TempDir 的 drop：清理失败不覆盖本轮结果。
      await staging.cleanup().catch((error: unknown) => {
        log.debug(`[AutoBackup] 清理暂存目录失败 ${staging.path}: ${ioMessage(error)}`);
      });
    }
  } finally {
    acquired.release();
  }
}

async function backupThroughStaging(
  env: CheckEnv,
  config: BackupConfig,
  job: BackupJobContext,
  root: string,
  stagingDir: string,
  backupsDir: string,
): Promise<PublishedBackup> {
  const { ctx, operations, log } = env;
  let barrier;
  try { barrier = await operations.enterSnapshotBarrier(); }
  catch (error) { throw new Error(`无法建立一致自动备份快照: ${ioMessage(error)}`); }

  if (config.slimBackup || config.backupTiers !== undefined) {
    log.warn('[AutoBackup] 已忽略旧版精简/分级自动备份配置：自动恢复点必须是可替换数据槽的完整快照');
  }
  let manifest: BackupManifest | null = null;
  let backupFailure: unknown = null;
  try {
    // 自动恢复点不能因默认体积阈值静默降级；产物限制在导入器的解压预算内。
    manifest = await createBackup(
      { ctx, backupRoot: stagingDir, activeDir: root, baseDir: ctx.app.dataDir },
      {
        includeAssets: true,
        backupIdSuffix: 'auto',
        assetOptions: { max_file_size: PORTABLE_ASSET_BUDGET, max_total_size: PORTABLE_ASSET_BUDGET },
        checkContinue: () => { if (env.aborted()) throw new AutoBackupAborted(); },
      },
    );
  } catch (error) {
    backupFailure = error;
  }
  try { barrier.release(); }
  catch (error) { throw new Error(`自动备份后恢复数据库连接失败: ${ioMessage(error)}`); }
  if (backupFailure !== null) {
    if (env.aborted()) throw new AutoBackupAborted();
    throw new Error(`完整自动备份失败: ${ioMessage(backupFailure)}`);
  }
  if (manifest === null) throw new Error('完整自动备份失败: 备份未生成清单');

  const locale = resolveBackupLocale(ctx);
  job.markRunning('verify', 65, formatBackupProgressMessage(locale, 'auto_backup.verifying_snapshot'), 2, 4);
  try { checkManifestCompatibility(manifest); validateForSlotRestore(manifest); }
  catch (error) { throw new Error(`自动备份未达到可恢复完整快照要求，已拒绝导出: ${ioMessage(error)}`); }
  const databaseBytes = manifest.files.reduce((total, file) => total + BigInt(file.size), 0n);
  const assetBytes = BigInt(manifest.assets?.total_size ?? 0);
  if (databaseBytes + assetBytes > PORTABLE_SNAPSHOT_BUDGET) {
    throw new Error('自动备份超过 19 GiB 可移植恢复预算，已拒绝发布无法通过 ZIP 导入的恢复点');
  }

  const backupSubdir = join(stagingDir, manifest.backup_id);
  // The external ZIP uses the exporter's portable projection. Keep the verified local
  // directory intact so that it can be published without another full copy.
  const stripped = manifest.files.filter(file => isCryptoSecretBackupRelativePath(file.path)).length;
  if (stripped > 0) {
    let verification;
    try { verification = await verifyWithAssets(ctx, stagingDir, portableManifestObject(manifest)); }
    catch (error) { throw new Error(`便携归档剥离密钥后校验失败: ${ioMessage(error)}`); }
    // RUST-FIX(RF-W30-auto-backup-portable-verify-result): Rust 只处理 Err，is_valid=false 的结果被忽略后照常发布。
    if (!verification.isValid) {
      const errors = [...verification.databaseErrors,
        ...verification.assetErrors.map(error => `资产校验失败 [${error.path}]: ${error.message}`)];
      throw new Error(`便携归档剥离密钥后校验失败: ${errors.join('; ')}`);
    }
    log.info(`[AutoBackup] 已从备份产物剥离 ${stripped} 个敏感密钥条目（ZIP 不包含 API 凭据解密材料）`);
  }

  const zipName = `auto-backup-${zipTimestamp(env.now())}.zip`;
  job.markRunning('compress', 80, formatBackupProgressMessage(locale, 'auto_backup.compressing_and_publishing'), 3, 4);
  let publishedZip: Awaited<ReturnType<typeof exportBackupToZip>>;
  try {
    publishedZip = await exportBackupToZip(ctx, backupSubdir, {
      compressionLevel: 6,
      outputPath: join(backupsDir, zipName),
      includeChecksums: true,
      excludeTrash: true,
      beforePublish: () => {
        ensureCurrentConfig(ctx.settings, config);
        if (env.aborted() || !env.jobs.beginCommit(job.job_id)) throw new AutoBackupAborted();
      },
    }, () => undefined, env.aborted);
  } catch (error) {
    if (env.aborted()) throw new AutoBackupAborted();
    if (error instanceof AutoBackupConfigChanged) throw error;
    throw new Error(`ZIP 导出失败: ${ioMessage(error)}`);
  }
  // Only a fully published pair can retire older automatic backups. If the ZIP or
  // local rename fails, an earlier recoverable snapshot remains available.
  const { zipPath, zipChecksum } = publishedZip;
  const portable = await readPublishedManifest(zipPath);
  const localRoot = backupDir(ctx.app.dataDir);
  assertPrivateBackupRoot(ctx.app.dataDir);
  await rename(backupSubdir, join(localRoot, manifest.backup_id));
  // The portable copy can omit private material, so it cannot stand in for a
  // damaged local recovery point. Check both final paths before retiring either.
  const published = loadManifest(join(localRoot, manifest.backup_id, MANIFEST_FILENAME));
  if (published.backup_id !== manifest.backup_id) throw new Error('自动备份发布后的本机清单 ID 不匹配');
  checkManifestCompatibility(published);
  validateForSlotRestore(published);
  const checked = await verifyWithAssets(ctx, localRoot, published);
  if (!checked.isValid) {
    const detail = checked.databaseErrors[0] ?? checked.assetErrors[0]?.message ?? '文件不完整';
    throw new Error(`自动备份发布后本机恢复点校验失败，已保留旧备份: ${detail}`);
  }
  if (await sha256FileFullAsync(zipPath) !== zipChecksum) {
    throw new Error('自动备份发布后 ZIP 校验和不匹配，已保留旧备份');
  }
  if (config.maxBackupCount !== null) {
    const keep = Math.max(1, config.maxBackupCount);
    await cleanupOldBackups(backupsDir, keep, message => log.warn(message), message => log.info(message), zipName);
    await cleanupLocalBackups(ctx, localRoot, keep, message => log.warn(message), manifest.backup_id);
  }
  log.info(`[AutoBackup] 自动备份完成: ${zipName}`);
  return { artifactName: zipName, recoveryKind: classifyRecoveryKind(portable).kind, localBackupId: manifest.backup_id };
}

/** `zip_export::portable_manifest_bytes` 的结果：直接读取已发布 ZIP 里的清单。 */
async function readPublishedManifest(zipPath: string): Promise<BackupManifest> {
  let bytes: Uint8Array;
  try {
    const reader = await ZipFileReader.open(zipPath);
    try {
      const entry = reader.find(MANIFEST_FILENAME);
      if (entry === undefined) throw new Error(`ZIP 中缺少 ${MANIFEST_FILENAME}`);
      bytes = await reader.readEntry(entry);
    } finally {
      await reader.close();
    }
  } catch (error) {
    throw new Error(`生成便携清单用于分类失败: ${ioMessage(error)}`);
  }
  try { return parseManifest(JSON.parse(new TextDecoder().decode(bytes))); }
  catch (error) { throw new Error(`解析便携清单失败: ${ioMessage(error)}`); }
}
