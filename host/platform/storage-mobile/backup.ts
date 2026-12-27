import { mobileOperations } from './operation-guard.ts';
/**
 * 移动端数据迁移：标准 Deep Student ZIP 备份的导出 / 导入 / 恢复。
 *
 * 与桌面 `host/plugins/backup` 的区别只在传输层：
 * - 桌面备份目录是真实文件系统；移动端的数据库在 `opfs-sahpool`（`ctx.storage`），资产在
 *   `ctx.files`（OPFS 普通目录）里，所以这里用 `VACUUM INTO` + `exportFile` 生成一致的库快照，
 *   再把 `vfs_blobs/` 与快照一起写进同一个 ZIP；
 * - ZIP 条目布局、m 清单模型与桌面一致（`vfs.db`、`chat_v2.db`、`mistakes.db`、`llm_usage.db`、
 *   `databases/audit.db`、`assets/vfs_blobs/…`），所以桌面导出的备份能在这里导入，这里导出的
 *   备份也能被桌面 0.15.x / 0.20.0 导入；
 * - 导入只解到 `recovery/backups/imports/<backupId>/`，真正覆盖活动槽由 `restore_backup` 执行：
 *   关闭全部连接 → `importDb` 写回 pool → 替换 `vfs_blobs/` → 请求主线程重载页面。
 */
import type { Context } from '@deepseek-ai/cordis';
import { CommandError } from '../../kernel/core.ts';
import {
  MANIFEST_VERSION,
  MAX_MANIFEST_BYTES,
  ankiMediaWarning,
  markFull,
  markPartial,
  parseManifest,
  predatesAnkiMediaCoverage,
  manifestPathSizes,
  checkManifestCompatibility,
  assertSupportedSchema,
  isWorkspaceDatabase,
  isWorkspaceDatabaseOrSidecar,
  validateUntrusted,
  validateForSlotRestore,
  newCoverageLedger,
  persistentDomainRegistry,
  updateCoverage,
  type BackupFile,
  type BackupManifest,
} from '../../plugins/backup/src/manifest-model.ts';
import { ENCRYPTED_SECRETS_ENTRY, SEALED_BACKUP_PASSWORD_REQUIRED_CODE, SEALED_BACKUP_DECRYPT_FAILED_CODE } from '../../plugins/backup/src/zip-codes.ts';
import {
  archiveEntries, MAX_ARCHIVE_FILES, MAX_ARCHIVE_UNCOMPRESSED_BYTES,
  excludePortableTrashAssets, hasUnsealedDatabase, portableManifestObject, validateImportArchive, validateSecretsArchive,
} from '../../plugins/backup/src/zip-policy.ts';
import {
  assertDatabaseAssetEvidence, databaseAssetReferences, retainLegacyAnkiArchive, workspaceDatabaseMatches,
  VfsAttachmentError, type DatabaseAssetReference,
} from '../../plugins/backup/src/vfs-attachments.ts';
import {
  CLOUD_CREDENTIAL_KEYS, deviceSyncSettingsForRestore, isCloudCredentialFile, sanitizeWebviewSettings,
  type DeviceSyncSettings,
} from '../../plugins/backup/src/portable-settings.ts';
import { purgePortablePrivateSettings, purgePortableTrash } from '../../plugins/backup/repository/portable-trash.ts';
import { capturePluginRestoreState, parsePluginRestoreState, type PluginRestoreState } from '../../plugins/backup/repository/backup-settings.ts';
import { utf8ByteLength } from '../util/portable.ts';
import { portableReferences, type PortableReferences } from '../../plugins/backup/repository/portable-chat-trash.ts';
import { localCloudBindingForRestore } from '../../plugins/backup/src/cloud-config.ts';
import { ANDROID_CAPABILITIES } from '../../plugins/sync-providers/portable.ts';
import type { BackupJobSummary, BackupJobResultPayload } from '../../../contracts/ipc/generated/L21-backup-governance.ts';
import { catalog } from '../../plugins/backup/src/asset-catalog.ts';
import { sealBackupSecrets } from './backup-cipher.ts';
import { isFileNotFound, type FilesService, type WalkEntry } from '../files/api.ts';
import { createMobileSecrets } from '../secrets/mobile.ts';
import type { DatabaseName, MaintenanceLease } from '../storage/api.ts';
import { assertNoUnconfirmedUploadInDatabase } from '../storage/upload-receipts.ts';
import { ZipReader, ZipWriter, type ZipEntry } from '../zip/core/index.ts';
import type { MobileStorageService } from './service.ts';
import type { SqliteDatabase, SqliteRuntime } from './sqlite-wasm.ts';
import { mobileRestoreActivationPath, mobileRestoreIntentPath } from './restore-intent.ts';
import { MOBILE_MIGRATION_ORDER as CORE_DATABASES } from './migrations.ts';

/** 桌面 `DatabaseId::all_ordered()`：移动端同样按这个顺序导出。 */
type CoreDatabase = (typeof CORE_DATABASES)[number];

/** 归档内路径（桌面 `createBackup` 用 `<id>.db`；vfs 的恢复目标是 `databases/vfs.db`）。 */
const ARCHIVE_DATABASE: Readonly<Record<CoreDatabase, string>> = {
  vfs: 'vfs.db',
  llm_usage: 'llm_usage.db',
  chat_v2: 'chat_v2.db',
  mistakes: 'mistakes.db',
};

const AUDIT_ARCHIVE = 'databases/audit.db';
const ASSET_ROOTS = catalog.map(([root]) => root);
const PERSISTENT_FILES = ['webview_settings.json', 'custom_grading_modes.json'] as const;
const ISOLATED_ROOT = '.restore_pending_trust';
const ISOLATED_DOMAINS = [
  ['user-skills', 'persistent/user_skills'],
  ['agents', 'assets/workspaces/agents'],
] as const;
const ROOT_CRYPTO = '.master_key';
const SECURE_ROOT = '.secure';
// v1 is decoded in one allocation. Full snapshots use the existing streaming v2 envelope.
const MAX_LEGACY_SECRET_PAYLOAD = 256 * 1024 * 1024;

function cryptoRelative(path: string): string | null {
  if (path === 'crypto/.master_key') return ROOT_CRYPTO;
  if (/^crypto\/\.secure\/(?:\.key_seed|[^/\\]+\.enc)$/.test(path)) return path.slice('crypto/'.length);
  return null;
}

async function* readChunks(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) return;
      yield next.value;
    }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}

const MANIFEST_ENTRY = 'manifest.json';
const SQLITE_HEADER = 'SQLite format 3\0';
/** 单个数据库要整块读进 WebView 内存（`importDb` 只收完整字节）；超过上限直接拒绝而不是 OOM。 */
const MAX_DATABASE_BYTES = 1 << 30;

export interface MobileBackupContext {
  readonly ctx: Context;
  readonly storage: MobileStorageService;
  readonly runtime: SqliteRuntime;
  readonly files: FilesService;
}

export interface MobileBackupSelection {
  databases: readonly CoreDatabase[];
  assetRoots: readonly string[];
  maxAssetSize?: number;
}

interface MobileRestoreIntent {
  id: string;
  previousBackupId?: string;
  /** Destination's non-secret SSOT, paired only with credentials from this device. */
  destinationCloud?: string;
  destinationSync?: DeviceSyncSettings;
  destinationPlugins?: PluginRestoreState;
}

export interface MobileRestoreStartup {
  id: string;
  reason: string | null;
  previousBackupId: string | null;
  previousBackupBytes: number;
}

export interface BackupJobStart {
  job_id: string;
  kind: 'export' | 'import';
  status: 'queued';
  message: string;
}

type JobStatus = BackupJobSummary['status'];
type JobResultPayload = BackupJobResultPayload;

interface JobState {
  job_id: string;
  kind: 'export' | 'import';
  status: JobStatus;
  phase: BackupJobSummary['phase'];
  progress: number;
  message: string | null;
  processed_items: number;
  total_items: number;
  created_at: string;
  started_at?: string;
  finished_at?: string;
  result?: JobResultPayload;
  startedInstant?: number;
  cancellable: boolean;
  cancelRequested?: boolean;
}

export class MobileBackupCancelled extends Error {}
type CheckBackup = () => void;

const now = (): string => new Date().toISOString();

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 逐条发送桌面同形 `backup-job-progress` 事件（前端 `waitForJobTerminal` 消费）。 */
class MobileBackupJobs {
  private readonly ctx: Context;
  private readonly states = new Map<string, JobState>();

  constructor(ctx: Context) {
    this.ctx = ctx;
  }

  get busy(): boolean {
    return [...this.states.values()].some(state => state.status === 'queued' || state.status === 'running');
  }

  create(operation: 'backup' | 'restore' | 'zip_export' | 'zip_import'): { id: string; update(update: Partial<JobState>): void; complete(result: JobResultPayload): void; check(): void; fail(message: string, cause?: unknown, stats?: JobResultPayload['stats']): void } {
    if (this.busy) throw new CommandError('已有备份任务运行，请等待完成');
    const id = `mobile-${this.ctx.crypto.randomUUID()}`;
    const permit = mobileOperations.tryAcquire(operation, id);
    const kind = operation === 'restore' || operation === 'zip_import' ? 'import' : 'export';
    const state: JobState = {
      job_id: id, kind, status: 'queued', phase: 'queued', progress: 0, message: null,
      processed_items: 0, total_items: 0, created_at: now(), cancellable: true,
    };
    this.states.set(id, state);
    this.emit(state);
    const update = (patch: Partial<JobState>): void => {
      const current = this.states.get(id);
      if (!current) return;
      Object.assign(current, patch);
      if (patch.status === 'running' && current.started_at === undefined) current.started_at = now();
      if (patch.status === 'running' && current.startedInstant === undefined) current.startedInstant = performance.now();
      if (patch.progress !== undefined) current.progress = Math.min(100, Math.max(0, patch.progress));
      this.emit(current);
    };
    const finish = (status: JobStatus, message: string, result: JobResultPayload): void => {
      const current = this.states.get(id);
      if (!current) return;
      permit.release();
      Object.assign(current, { status, phase: status, progress: 100, message, finished_at: now(), result, cancellable: false });
      this.emit(current);
    };
    return {
      id,
      update,
      complete: result => finish('completed', result.message ?? '完成', result),
      check: () => { if (state.cancelRequested) throw new MobileBackupCancelled('已取消备份任务'); },
      fail: (message, cause, stats) => {
        const cancelled = cause instanceof MobileBackupCancelled || state.cancelRequested;
        if (cancelled) message = cause instanceof MobileBackupCancelled ? cause.message : '已取消备份任务';
        finish(cancelled ? 'cancelled' : 'failed', message, {
          success: false, output_path: null, message, error: cancelled ? null : message,
          ...(stats === undefined ? {} : { stats }),
          duration_ms: this.duration(id), requires_restart: false,
        });
      },
    };
  }

  cancel(id: string): boolean {
    const state = this.states.get(id);
    if (!state?.cancellable || state.cancelRequested) return false;
    state.cancelRequested = true;
    state.cancellable = false;
    this.emit(state);
    return true;
  }

  get(id: string): BackupJobSummary | null {
    const state = this.states.get(id);
    if (!state) return null;
    return {
      job_id: state.job_id,
      kind: state.kind,
      status: state.status,
      phase: state.phase,
      progress: state.progress,
      message: state.message,
      created_at: state.created_at,
      ...(state.started_at === undefined ? {} : { started_at: state.started_at }),
      ...(state.finished_at === undefined ? {} : { finished_at: state.finished_at }),
      ...(state.result === undefined ? {} : { result: { ...state.result } }),
      resumable: false,
    };
  }

  list(): BackupJobSummary[] {
    return [...this.states.keys()].map(id => this.get(id)).filter((job): job is BackupJobSummary => job !== null);
  }

  private duration(id: string): number | null {
    const state = this.states.get(id);
    return state?.startedInstant === undefined ? null : Math.trunc(performance.now() - state.startedInstant);
  }

  private emit(state: JobState): void {
    const payload = {
      job_id: state.job_id,
      kind: state.kind,
      status: state.status,
      phase: state.phase,
      progress: state.progress,
      message: state.message,
      processed_items: state.processed_items,
      total_items: state.total_items,
      eta_seconds: null,
      cancellable: state.cancellable,
      created_at: state.created_at,
      ...(state.started_at === undefined ? {} : { started_at: state.started_at }),
      ...(state.finished_at === undefined ? {} : { finished_at: state.finished_at }),
      ...(state.result === undefined ? {} : { result: { ...state.result } }),
    };
    try {
      this.ctx.backendEvents.emit('backup-job-progress', payload);
    } catch (error) {
      this.ctx.logger('storage').warn(`backup-job-progress emit failed: ${failureMessage(error)}`);
    }
  }
}

function backupId(prefix?: string): string {
  const stamp = now().replace(/[-:T]/g, '').replace(/\..*$/, '').replace(/(\d{8})(\d{6})/, '$1_$2');
  const random = Math.random().toString(16).slice(2, 10);
  return `${prefix ? `${prefix}_` : ''}${stamp}_${random}`;
}

function safeArchivePath(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  if (/[\0\r\n]/.test(normalized) || /^[A-Za-z]:/.test(normalized)) throw new CommandError(`备份包含不安全路径: ${path}`);
  const parts = normalized.split('/');
  if (parts.some(part => part === '' || part === '.' || part === '..')) {
    throw new CommandError(`备份包含不安全路径: ${path}`);
  }
  return parts.join('/');
}

function bytesHeader(bytes: Uint8Array): string {
  return new TextDecoder('ascii').decode(bytes.subarray(0, SQLITE_HEADER.length));
}

function assertSqliteDatabase(bytes: Uint8Array, label: string): void {
  if (bytes.byteLength < 512 || bytes.byteLength % 512 !== 0 || bytesHeader(bytes) !== SQLITE_HEADER) {
    throw new CommandError(`备份中的 ${label} 不是有效的 SQLite 数据库`);
  }
}

/** 还原归档条目到移动端注册库名；同时接受桌面扁平布局与旧包的 `databases/` 前缀。 */
function databaseForArchive(name: string): CoreDatabase | 'audit' | null {
  const base = name.toLowerCase().replace(/^databases\//, '');
  switch (base) {
    case 'vfs.db': return 'vfs';
    case 'chat_v2.db': return 'chat_v2';
    case 'mistakes.db': return 'mistakes';
    case 'llm_usage.db': return 'llm_usage';
    case 'audit.db': return 'audit';
    default: return null;
  }
}

/** 暂存与读取统一用移动端的归档名：旧包 `databases/vfs.db` 也落到 `<stage>/vfs.db`。 */
function archiveForDatabase(database: DatabaseName): string {
  switch (database) {
    case 'vfs': return 'vfs.db';
    case 'audit': return AUDIT_ARCHIVE;
    case 'browser': return 'browser.db';
    default: return `${database}.db`;
  }
}

function assetRelative(name: string): string | null {
  const normalized = name.replace(/\\/g, '/').replace(/^\.?\//, '');
  if (normalized.endsWith('/')) return null;
  const relative = normalized.replace(/^assets\//, '');
  if (ASSET_ROOTS.some(root => relative.startsWith(`${root}/`))) return safeArchivePath(relative);
  return null;
}

/** One path map for extraction and verification of the published stage. */
function stagedArchiveTarget(archive: string, destination?: string): string | null {
  safeArchivePath(archive);
  const db = databaseForArchive(archive);
  if (db) return archiveForDatabase(db);
  const asset = assetRelative(destination ?? archive);
  const canonical = asset ? `assets/${asset}` : archive;
  for (const [domain, prefix] of ISOLATED_DOMAINS) {
    if (canonical.startsWith(`${prefix}/`)) return `live/${ISOLATED_ROOT}/${domain}/${canonical.slice(prefix.length + 1)}`;
  }
  if (asset) return `live/${asset}`;
  if (isWorkspaceDatabase(archive)) return `live/${archive}`;
  const secret = cryptoRelative(archive);
  if (secret) return `root/${secret}`;
  const persistent = PERSISTENT_FILES.find(name => archive === `persistent/${name}`);
  return persistent ? `live/${persistent}` : null;
}

type DeclaredFile = BackupFile & { destination?: string };

function declaredArchiveFiles(manifest: BackupManifest): Map<string, DeclaredFile> {
  const declared = new Map<string, DeclaredFile>(manifest.files.map(file => [file.path, file]));
  for (const asset of manifest.assets?.files ?? []) {
    if (asset.is_directory || declared.has(asset.relative_path)) continue;
    const destination = safeArchivePath(asset.original_path);
    if (!destination.startsWith(`${asset.asset_type}/`) || !asset.relative_path.startsWith(`assets/${asset.asset_type}/`)) {
      throw new CommandError(`备份资产恢复目标与类型不一致: ${asset.relative_path}`);
    }
    declared.set(asset.relative_path, { path: asset.relative_path, destination, size: asset.size, sha256: asset.checksum ?? '' });
  }
  return declared;
}

function restoredEvidence(file: DeclaredFile): BackupFile {
  return file.destination ? { ...file, path: file.destination } : file;
}

function readRows(database: SqliteDatabase, sql: string, columns: number, read: (row: unknown[]) => void): void {
  const query = database.prepare(sql);
  try {
    while (query.step()) read(Array.from({ length: columns }, (_, column) => query.get(column)));
  } finally { query.finalize(); }
}

function snapshotSchemaVersion(database: SqliteDatabase): number {
  let hasHistory = false;
  readRows(database, 'PRAGMA table_info(refinery_schema_history)', 1, () => { hasHistory = true; });
  let version = 0;
  if (hasHistory) readRows(database, 'SELECT MAX(version) FROM refinery_schema_history', 1, ([value]) => { version = Number(value ?? 0); });
  if (!Number.isSafeInteger(version) || version < 0) throw new CommandError('备份数据库迁移历史版本无效');
  return version;
}

export function mobileAssetTypes() {
  return catalog.map(([id, name, priority]) => ({ id, name, priority, relative_path: id }));
}

async function listFiles(files: FilesService, root: string): Promise<WalkEntry[]> {
  const exists = await files.exists(root);
  if (!exists) return [];
  const entries: WalkEntry[] = [];
  for await (const entry of files.walk(root, { includeDirectories: false })) {
    if (entry.kind === 'file') entries.push(entry);
  }
  return entries.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

export async function scanMobileAssets(files: FilesService, activeDir: string, requested?: string[] | null) {
  const by_type: Record<string, { file_count: number; total_size: number }> = {};
  let total_files = 0;
  let total_size = 0;
  for (const root of ASSET_ROOTS) {
    if (requested?.length && !requested.includes(root)) continue;
    const entries = await listFiles(files, `${activeDir}/${root}`);
    let size = 0;
    for (const entry of entries) size += (await files.stat(entry.path)).size;
    by_type[root] = { file_count: entries.length, total_size: size };
    total_files += entries.length;
    total_size += size;
  }
  return { by_type, total_files, total_size };
}

export class MobileBackupService {
  readonly jobs: MobileBackupJobs;
  private readonly ctx: Context;
  private readonly storage: MobileStorageService;
  private readonly runtime: SqliteRuntime;
  private readonly filesService: FilesService;

  constructor(options: MobileBackupContext) {
    this.ctx = options.ctx;
    this.storage = options.storage;
    this.runtime = options.runtime;
    this.filesService = options.files;
    this.jobs = new MobileBackupJobs(options.ctx);
  }

  private get files() { return this.filesService; }

  get backupRoot(): string {
    return this.files.backupRoot;
  }

  async removeBackup(id: string): Promise<boolean> {
    const stage = this.stageDirectory(id);
    if (this.jobs.busy || await this.markerStat(this.restoreIntent) !== null
      || await this.markerStat(this.restoreActivation) !== null) throw new CommandError('备份或恢复正在进行');
    const path = await this.existingZip(id);
    const hasStage = await this.files.exists(`${stage}/${MANIFEST_ENTRY}`);
    if (!path && !hasStage) return false;
    const archive = `${this.backupRoot}/archived/${id}-${this.ctx.crypto.randomUUID()}`;
    // DirectoryHandle.move() is unavailable in some WebViews. A local ZIP already
    // preserves its extracted cache, whereas a standalone import is itself the copy.
    if (hasStage) {
      if (!path) await this.copyBlobTree(stage, archive);
      await this.files.rm(stage, { recursive: true, force: true });
    }
    if (path) await this.files.rename(path, `${archive}.zip`, { overwrite: false, createParents: true });
    return true;
  }

  /** Local ZIPs and imports staged by early Workers may still say full despite
   * omitting all APKG media. Only those old ledgers need a database read here. */
  private async listedIntegrity(
    manifest: BackupManifest, damaged: boolean, read: (path: string) => Promise<Uint8Array>,
  ) {
    const warning = ankiMediaWarning(manifest);
    if (!damaged && manifest.snapshot_kind === 'full' && manifest.key_policy !== 'included_encrypted'
      && !manifest.is_incremental && predatesAnkiMediaCoverage(manifest)) {
      try {
        const file = manifest.files.find(entry => databaseForArchive(entry.path) === 'mistakes');
        if (!file || file.size > MAX_DATABASE_BYTES) throw new CommandError('旧版备份卡片数据库缺失或过大');
        const bytes = await read(file.path);
        if (bytes.length !== file.size || await this.ctx.crypto.sha256Hex(bytes) !== file.sha256.toLowerCase()) {
          throw new CommandError('旧版备份卡片数据库校验失败');
        }
        const references = await this.inspectSnapshot(bytes, file.path, new Set());
        assertDatabaseAssetEvidence(references, [...declaredArchiveFiles(manifest).values()].map(restoredEvidence), () => false);
      } catch (error) {
        damaged = true;
        if (error instanceof VfsAttachmentError && error.domain === 'asset-root:anki_media') warning.anki_media_missing = true;
        this.ctx.logger('storage').warn(`旧版备份卡片数据库无法确认完整性：${failureMessage(error)}`);
      }
    }
    return { damaged, warning };
  }

  async describeBackup(path: string) {
    const zip = await this.openZip(path);
    try {
      const manifest = await this.manifestOf(zip.reader, 'list');
      if (manifest.is_incremental) {
        return { backup_type: 'incremental', recovery_kind: 'partial_archive', restorable: false,
          databases: Object.keys(manifest.schema_versions) };
      }
      const full = manifest.snapshot_kind === 'full';
      const sealed = manifest.key_policy === 'included_encrypted' || zip.reader.entries.some(entry => entry.name === ENCRYPTED_SECRETS_ENTRY);
      if (full && !sealed) validateForSlotRestore(manifest);
      // A locked ZIP has a different outer file list. Only compare declared files
      // to the central directory when both describe the same plaintext archive.
      let missing = false;
      if (!sealed && manifest.coverage) {
        const sizes = manifestPathSizes(manifest);
        for (const entry of zip.reader.entries) {
          if (sizes.get(entry.name) === entry.size) sizes.delete(entry.name);
        }
        missing = sizes.size > 0;
      }
      const { damaged, warning } = await this.listedIntegrity(manifest, missing, async name => {
        const entry = zip.reader.entries.find(item => item.name === name);
        if (!entry || entry.size > MAX_DATABASE_BYTES) throw new CommandError('备份卡片数据库条目缺失或过大');
        return zip.reader.readEntry(entry);
      });
      const restorable = full && !sealed && !damaged;
      return { backup_type: full ? 'full' : 'tiered',
        recovery_kind: damaged ? 'damaged' : restorable ? 'disaster_recovery' : 'partial_archive',
        ...warning,
        restorable, databases: Object.keys(manifest.schema_versions) };
    } finally { await zip.close(); }
  }

  /** 已导出的同名 ZIP（`run_backup` 之后 `export_zip` 直接复用，不重复扫描数据库）。 */
  async existingZip(id: string): Promise<string | null> {
    const path = `${this.backupRoot}/${id}.zip`;
    return (await this.files.exists(path).catch(() => false)) ? path : null;
  }

  /** An external import has no local ZIP. Its manifest was written last, after
   * checking the supplied password and every declared file. Keep it discoverable
   * across restarts without storing another plaintext copy or retaining a password. */
  async listImports(localIds: ReadonlySet<string>) {
    const root = `${this.backupRoot}/imports`;
    if (!await this.files.exists(root)) return [];
    const result = [];
    for (const entry of await this.files.readDir(root)) {
      const id = entry.name;
      if (entry.kind !== 'directory' || localIds.has(id) || sanitizeBackupId(id) !== id) continue;
      const marker = `${entry.path}/${MANIFEST_ENTRY}`;
      if (!await this.files.exists(marker)) continue;
      try {
        const { manifest, stage, restorable: eligible } = await this.readStage(id, 'list');
        const stat = await this.files.stat(marker);
        const declared = declaredArchiveFiles(manifest);
        const missing = !await this.hasStagedFiles(stage, declared.values());
        const { damaged, warning } = await this.listedIntegrity(manifest, missing,
          name => this.files.readBytes(`${stage}/${stagedArchiveTarget(name)}`, { maxBytes: MAX_DATABASE_BYTES }));
        const restorable = eligible && !damaged;
        result.push({
          path: id, created_at: new Date(stat.modifiedMs || Date.now()).toISOString(),
          backup_type: manifest.is_incremental ? 'incremental' : eligible ? 'full' : 'tiered',
          recovery_kind: damaged ? 'damaged' : restorable ? 'disaster_recovery' : 'partial_archive', restorable,
          ...warning,
          databases: Object.keys(manifest.schema_versions),
          size: [...declared.values()].reduce((sum, file) => sum + file.size, stat.size),
        });
      } catch (error) { this.ctx.logger('storage').warn(`Cannot read imported backup ${id}: ${failureMessage(error)}`); }
    }
    return result;
  }

  private async hasStagedFiles(stage: string, files: Iterable<DeclaredFile>): Promise<boolean> {
    for (const file of files) {
      const target = stagedArchiveTarget(file.path, file.destination);
      if (!target) continue;
      try {
        const info = await this.files.stat(`${stage}/${target}`);
        if (info.kind !== 'file' || info.size !== file.size) return false;
      } catch (error) {
        if (isFileNotFound(error)) return false;
        throw error;
      }
    }
    return true;
  }

  /** Recreate the ZIP view for verification or export only. The caller owns the
   * temporary file and never exposes it outside the sandbox. */
  async zipFromImport(id: string, check?: CheckBackup): Promise<string> {
    const { stage, manifest, restorable } = await this.readStage(id);
    if (!restorable) markPartial(manifest);
    manifest.backup_id = id;
    const temp = this.temp('zip');
    try {
      await this.createZip(temp, async writer => {
        for (const file of declaredArchiveFiles(manifest).values()) {
          check?.();
          const target = stagedArchiveTarget(file.path, file.destination);
          if (!target) throw new CommandError(`移动端无法重建该备份文件：${file.path}`);
          const input = await this.files.openRead(`${stage}/${target}`);
          await writer.addStream(file.path, readChunks(input), { compression: 'stored', sizeHint: file.size, onData: check });
        }
        await writer.addBytes(MANIFEST_ENTRY, new TextEncoder().encode(JSON.stringify(manifest)), { compression: 'stored' });
      });
      return temp;
    } catch (error) {
      await this.files.rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** 交给主线程 Web Share / File System Access / 浏览器下载；失败不影响备份本身。 */
  async deliver(zipPath: string, fileName: string): Promise<string> {
    const answer = await this.ctx.shell.request<{ method?: string }>('mobile:save-backup', { path: zipPath, fileName });
    if (typeof answer?.method !== 'string') throw new CommandError('系统没有完成备份文件保存');
    return answer.method;
  }

  /** 让主线程重载页面，结束旧 Worker 与旧连接。 */
  async requestRestart(): Promise<void> {
    try {
      await this.ctx.shell.request('process.restart');
    } catch (error) {
      this.ctx.logger('storage').warn(`请求应用重载失败: ${failureMessage(error)}`);
    }
  }

  /** `recovery/backups/imports/<id>/` 的字节数（磁盘空间预检）。 */
  async stagedSize(id: string): Promise<number> {
    const stageDir = this.stageDirectory(id);
    if (!await this.files.exists(`${stageDir}/${MANIFEST_ENTRY}`)) {
      const local = await this.existingZip(id);
      if (!local) throw new CommandError(`备份不存在：${id}`);
      const zip = await this.openZip(local);
      try { return zip.reader.entries.reduce((total, entry) => total + entry.size, 0); }
      finally { await zip.close(); }
    }
    let size = 0;
    for await (const entry of this.files.walk(stageDir, { includeDirectories: false })) {
      if (entry.kind === 'file') size += (await this.files.stat(entry.path)).size;
    }
    return size;
  }

  /** 把活动槽的全部核心库 + 审计库 + vfs_blobs 写进一个标准 ZIP。 */
  async exportBackup(id: string, outputPath?: string | null, onProgress?: (done: number, total: number, file: string) => void, selection?: MobileBackupSelection, check?: CheckBackup, publish?: () => void, maintenance?: MaintenanceLease) {
    const zipPath = outputPath && outputPath.startsWith('/') ? outputPath : `${this.backupRoot}/${id}.zip`;
    await this.files.mkdir(this.backupRoot, { recursive: true }).catch(() => undefined);
    const partial = `${zipPath}.in-progress`;
    const sink = await this.files.openFile(partial, { mode: 'truncate', createParents: true });
    let published = false;
    const writer = new ZipWriter({
      write: async (data, position) => { await sink.write(data, position); },
    }, { label: 'mobile-backup-export' });
    const files: BackupFile[] = [];
    const addFile = async (source: string, path: string): Promise<void> => {
      const hasher = this.ctx.crypto.createHasher('SHA-256');
      const sizeHint = (await this.files.stat(source)).size;
      let size = 0;
      await writer.addStream(path, readChunks(await this.files.openRead(source)), {
        compression: 'stored', sizeHint,
        onData: chunk => { check?.(); size += chunk.byteLength; hasher.update(chunk); },
      });
      files.push({ path, size, sha256: hasher.digestHex() });
      totalSize += size;
      fileCount += 1;
    };
    let totalSize = 0;
    let fileCount = 0;
    const addDatabase = async (path: string, bytes: Uint8Array, database?: CoreDatabase) => {
      if (bytes.byteLength > MAX_DATABASE_BYTES) throw new CommandError(`备份数据库过大: ${path}`);
      assertSqliteDatabase(bytes, path);
      const sha256 = await this.ctx.crypto.sha256Hex(bytes);
      await writer.addBytes(path, bytes, { compression: 'stored' });
      const file: BackupFile = { path, size: bytes.byteLength, sha256 };
      if (database) file.database_id = database;
      files.push(file);
      totalSize += bytes.byteLength;
      fileCount += 1;
    };
    const staging: string[] = [];
    const schemaVersions: BackupManifest['schema_versions'] = {};
    let attachments: DatabaseAssetReference[] = [];
    const attachmentIssues: VfsAttachmentError[] = [];
    const recordExistingDamage = (error: unknown) => {
      // Only a mandatory pre-restore copy may contain pre-existing attachment damage.
      // Read, write and cancellation failures still abort before any live data changes.
      if (!maintenance || !(error instanceof VfsAttachmentError)) throw error;
      attachmentIssues.push(error);
      this.ctx.logger('storage').warn(`当前资料已损坏，恢复前仅归档现有数据：${error.message}`);
    };
    try {
      // 1. 数据库一致性快照：VACUUM INTO 到 pool 内的临时文件，再整块读出写进 ZIP。
      const audited: Array<CoreDatabase | 'audit'> = [...(selection?.databases ?? CORE_DATABASES)];
      if (!selection && this.runtime.exists(this.storage.pathOf('audit'))) audited.push('audit');
      // Hold all databases at the same cut, but release normal readers before hashing,
      // compressing or copying attachments. During restore the caller owns the longer lease.
      const lease = maintenance ?? await this.storage.enterMaintenance(audited);
      try {
        for (const [index, name] of audited.entries()) {
          check?.();
          const temp = `${this.storage.locations.baseDir}/backup-staging-${id}-${index}.db`;
          staging.push(temp);
          const version = this.snapshotFrozenDatabase(name, temp);
          if (name !== 'audit') schemaVersions[name] = version;
        }
      } finally { if (!maintenance) lease.release(); }
      for (const [index, name] of audited.entries()) {
        check?.();
        const archive = name === 'audit' ? null : ARCHIVE_DATABASE[name];
        const temp = staging[index]!;
        if (!selection && (name === 'vfs' || name === 'chat_v2' || name === 'mistakes')) {
          try { attachments = attachments.concat(this.snapshotAssetReferences(name, temp, check)); }
          catch (error) { recordExistingDamage(error); }
        }
        const archivePath = archive ?? AUDIT_ARCHIVE;
        await addDatabase(archivePath, this.runtime.exportFile(temp), name === 'audit' ? undefined : name);
        onProgress?.(index + 1, audited.length + 1, archivePath);
      }

      const { activeDir, baseDir } = this.storage.locations;
      const requiredAssetPaths = new Set(attachments.map(reference => reference.path));
      const ownedWorkspaces = new Set<string>();
      for (const root of selection?.assetRoots ?? ASSET_ROOTS) {
        for (const entry of await listFiles(this.files, `${activeDir}/${root}`)) {
          // Upload staging and crash remnants are not user assets.
          if (root === 'vfs_blobs' && !selection && !requiredAssetPaths.has(`${root}/${entry.relativePath}`)
            && (entry.relativePath.startsWith('.staging/') || entry.relativePath.endsWith('.tmp'))) continue;
          if (selection?.maxAssetSize != null && (await this.files.stat(entry.path)).size > selection.maxAssetSize) continue;
          const relative = `${root}/${entry.relativePath}`;
          // Desktop workspace databases live next to workspace assets in OPFS, but have
          // their own archive namespace. Never package a live WAL as an attachment.
          if (isWorkspaceDatabase(relative)) {
            if (selection) continue;
            if (!requiredAssetPaths.has(relative)) await addFile(entry.path, relative);
            else {
              // Inspect exactly the bytes that enter the archive. A placeholder
              // can have the same size and SQLite schema as a real workspace.
              const bytes = await this.files.readBytes(entry.path, { maxBytes: MAX_DATABASE_BYTES });
              await this.inspectSnapshot(bytes, relative, ownedWorkspaces, check);
              await addDatabase(relative, bytes);
            }
          } else if (isWorkspaceDatabaseOrSidecar(relative)) {
            if (!selection) throw new CommandError(`工作区数据库仍有未合并的日志：${relative}`);
          } else {
            await addFile(entry.path, `assets/${relative}`);
          }
        }
      }
      if (!selection) {
        try { assertDatabaseAssetEvidence(attachments, files, path => ownedWorkspaces.has(path), check); }
        catch (error) { recordExistingDamage(error); }
      }
      if (!selection) for (const name of PERSISTENT_FILES) {
        const source = `${activeDir}/${name}`;
        if (await this.files.exists(source)) await addFile(source, `persistent/${name}`);
      }
      if (!selection) {
        // Installed packages live outside the active slot. Never trust or replace them on import.
        for (const entry of await listFiles(this.files, `${baseDir}/skills`)) {
          await addFile(entry.path, `persistent/user_skills/${entry.relativePath}`);
        }
        // A mobile → desktop transfer must carry forward unreviewed packages too. Preserve
        // both versions when an independently installed package has the same relative path.
        const included = new Map(files.map(file => [file.path, file]));
        for (const [domain, prefix] of ISOLATED_DOMAINS) {
          for (const entry of await listFiles(this.files, `${activeDir}/${ISOLATED_ROOT}/${domain}`)) {
            let path = `${prefix}/${entry.relativePath}`;
            const installed = included.get(path);
            if (installed) {
              const hash = this.ctx.crypto.createHasher('SHA-256');
              for await (const chunk of readChunks(await this.files.openRead(entry.path))) { check?.(); hash.update(chunk); }
              if (hash.digestHex() === installed.sha256) continue;
              path = `${prefix}/.restored-${id}/${entry.relativePath}`;
            }
            await addFile(entry.path, path);
            included.set(path, files[files.length - 1]!);
          }
        }
        const master = `${baseDir}/${ROOT_CRYPTO}`;
        if (await this.files.exists(master)) await addFile(master, `crypto/${ROOT_CRYPTO}`);
        for (const entry of await listFiles(this.files, `${baseDir}/${SECURE_ROOT}`)) {
          const path = `crypto/${SECURE_ROOT}/${entry.relativePath}`;
          if (cryptoRelative(path) === null) throw new CommandError(`Unrecognized local secure store file: ${entry.relativePath}`);
          await addFile(entry.path, path);
        }
      }

      // 3. 清单最后写：它要引用上面每个文件的大小与 SHA-256。
      check?.();
      const restorable = selection === undefined && attachmentIssues.length === 0;
      const manifest = this.buildManifest(id, files, restorable, schemaVersions);
      for (const { domain, message } of attachmentIssues) {
        updateCoverage(manifest, domain, 'failed', manifest.coverage!.domains[domain]!.paths, message);
      }
      if (attachmentIssues.length) markPartial(manifest);
      validateUntrusted(manifest);
      checkManifestCompatibility(manifest);
      if (restorable) validateForSlotRestore(manifest);
      const manifestBytes = new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`);
      if (manifestBytes.length > MAX_MANIFEST_BYTES || fileCount + 1 > MAX_ARCHIVE_FILES ||
          totalSize + manifestBytes.length > Number(MAX_ARCHIVE_UNCOMPRESSED_BYTES)) throw new CommandError('备份超出 ZIP 可导入范围');
      await writer.addBytes(MANIFEST_ENTRY, manifestBytes, { compression: 'stored' });
      const compressedSize = await writer.finish();
      await sink.sync();
      await sink.close();
      check?.();
      publish?.();
      await this.files.rename(partial, zipPath, { overwrite: false });
      published = true;
      return { zipPath, fileCount: fileCount + 1, totalSize: totalSize + manifestBytes.byteLength, compressedSize, backupId: id, restorable };
    } finally {
      await sink.close().catch(() => undefined);
      if (!published) await this.files.rm(partial, { force: true }).catch(() => undefined);
      for (const temp of staging) {
        try { this.runtime.unlink(temp); }
        catch { /* boundary-allow empty-catch: pool file may already be gone */ }
      }
    }
  }

  /** Maintenance drained and closed the registered handle, so this connection has exclusive access. */
  private snapshotFrozenDatabase(name: DatabaseName, destination: string): number {
    const path = this.storage.pathOf(name);
    if (!this.runtime.exists(path)) throw new CommandError(`备份缺少数据库：${name}`);
    const database = this.runtime.open(path);
    try {
      // SAH pool has no shared-memory interface. A WAL source requires exclusive locking
      // before *any* database access, just like MobileConnection's regular startup path.
      database.exec('PRAGMA locking_mode = EXCLUSIVE');
      database.exec(`VACUUM INTO '${destination.replaceAll("'", "''")}'`);
      return name === 'audit' ? 0 : snapshotSchemaVersion(database);
    } finally {
      database.close();
    }
  }

  private buildManifest(id: string, files: BackupFile[], full: boolean, schemaVersions: BackupManifest['schema_versions']): BackupManifest {
    const manifest: BackupManifest = {
      version: MANIFEST_VERSION,
      app_version: this.ctx.app.version,
      created_at: now(),
      platform: 'mobile',
      schema_versions: schemaVersions,
      files,
      is_incremental: false,
      incremental_base: null,
      backup_id: id,
      snapshot_kind: 'partial_overlay',
      snapshot_epoch: this.ctx.crypto.randomUUID(),
      required_components: [],
      included_components: [],
      key_policy: files.some(file => cryptoRelative(file.path) !== null) ? 'included_local' : 'not_present',
      coverage: newCoverageLedger(),
    };
    // markFull 要求每个持久域都有证据；先把没纳入的域标 absent，再覆盖实际导出的域。
    for (const spec of persistentDomainRegistry()) updateCoverage(manifest, spec.id, 'absent', []);
    for (const name of CORE_DATABASES) {
      const file = files.find(candidate => candidate.database_id === name);
      if (!file) { if (full) throw new CommandError(`备份缺少核心数据库 ${name}`); continue; }
      updateCoverage(manifest, `database:${name}`, 'complete', [file.path]);
    }
    const workspaces = files.filter(file => isWorkspaceDatabase(file.path)).map(file => file.path);
    if (workspaces.length) updateCoverage(manifest, 'workspaces-root', 'complete', workspaces);
    const audit = files.find(candidate => candidate.path === AUDIT_ARCHIVE);
    updateCoverage(manifest, 'audit', audit ? 'complete' : 'absent', audit ? [audit.path] : []);
    const crypto = files.filter(file => cryptoRelative(file.path) !== null).map(file => file.path);
    updateCoverage(manifest, 'crypto', crypto.length ? 'complete' : 'absent', crypto);
    for (const [name, domain] of [['webview_settings.json', 'webview-settings'], ['custom_grading_modes.json', 'custom-grading-modes']] as const) {
      const path = `persistent/${name}`;
      if (files.some(file => file.path === path)) updateCoverage(manifest, domain, 'complete', [path]);
    }
    for (const root of ASSET_ROOTS) {
      const paths = files.filter(file => file.path.startsWith(`assets/${root}/`)).map(file => file.path);
      // The workspace asset tree has its own catalog entry; no executable trust is implied.
      updateCoverage(manifest, `asset-root:${root}`, paths.length ? 'complete' : 'empty', paths);
    }
    for (const [domain, prefix] of ISOLATED_DOMAINS) {
      const paths = files.filter(file => file.path.startsWith(`${prefix}/`)).map(file => file.path);
      if (paths.length) updateCoverage(manifest, domain, 'complete', paths);
    }
    const assets = files.filter(file => file.path.startsWith('assets/')).map(file => {
      const original = file.path.slice('assets/'.length);
      return { relative_path: file.path, original_path: original, asset_type: original.split('/')[0] as typeof ASSET_ROOTS[number],
        size: file.size, is_directory: false, checksum: file.sha256 };
    });
    if (assets.length) {
      const byType: NonNullable<BackupManifest['assets']>['by_asset_type'] = {};
      for (const asset of assets) {
        const stats = byType[asset.asset_type] ??= { file_count: 0, total_size: 0 };
        stats.file_count++;
        stats.total_size += asset.size;
      }
      manifest.assets = {
        files: assets, total_files: assets.length, total_size: assets.reduce((sum, asset) => sum + asset.size, 0),
        skipped_files: 0, skip_reasons: {}, incomplete_asset_types: [], by_asset_type: byType,
        started_at: manifest.created_at, completed_at: manifest.created_at,
      };
      manifest.files = manifest.files.filter(file => !file.path.startsWith('assets/'));
    }
    if (full) markFull(manifest);
    else markPartial(manifest);
    return manifest;
  }

  private snapshotAssetReferences(name: 'vfs' | 'chat_v2' | 'mistakes', path: string, check?: CheckBackup): DatabaseAssetReference[] {
    const database = this.runtime.open(path);
    try {
      database.exec('PRAGMA locking_mode = EXCLUSIVE; PRAGMA trusted_schema = OFF; PRAGMA query_only = ON');
      return databaseAssetReferences(name, (sql, columns, visit) => readRows(database, sql, columns, visit), check);
    } finally { database.close(); }
  }

  /** SHA-256 protects against changed bytes, but an archive can faithfully include a
   * corrupt or newer SQLite database. Validate inside an isolated pool file before cutover. */
  private async inspectSnapshot(
    bytes: Uint8Array, archive: string, ownedWorkspaces: Set<string>, check?: CheckBackup,
    mode: 'partial' | 'full' | 'restore' = 'full',
  ): Promise<DatabaseAssetReference[]> {
    const scratch = `${this.storage.locations.baseDir}/backup-validation-${this.ctx.crypto.randomUUID()}.db`;
    const files = [`${scratch}-wal`, `${scratch}-shm`, `${scratch}-journal`, scratch];
    if (files.some(path => this.runtime.exists(path))) throw new CommandError('备份校验临时数据库已占用');
    try {
      await this.importChecked(scratch, bytes, archive);
      check?.();
      const full = mode !== 'partial';
      const name = databaseForArchive(archive);
      let references: DatabaseAssetReference[];
      const db = this.runtime.open(scratch);
      try {
        db.exec('PRAGMA locking_mode = EXCLUSIVE; PRAGMA trusted_schema = OFF; PRAGMA query_only = ON');
        let ok = false;
        readRows(db, 'PRAGMA quick_check(1)', 1, ([value]) => { ok = value === 'ok'; });
        if (!ok) throw new CommandError(`备份数据库完整性校验失败：${archive}`);
        if (full && isWorkspaceDatabase(archive) &&
            workspaceDatabaseMatches(archive, (sql, columns, visit) => readRows(db, sql, columns, visit))) {
          ownedWorkspaces.add(archive);
        }
        if (name && name !== 'audit') assertSupportedSchema(name, snapshotSchemaVersion(db));
        references = full && (name === 'vfs' || name === 'chat_v2' || name === 'mistakes')
          ? databaseAssetReferences(name, (sql, columns, visit) => readRows(db, sql, columns, visit), check)
          : [];
      } finally { db.close(); }
      // A valid archive may still fail startup. Reopen only the disposable copy
      // for writes, after closing the SAH pool's single read-only connection.
      if (mode === 'restore' && name && name !== 'audit') {
        check?.();
        if (typeof this.storage.rehearseRestoreMigration === 'function') {
          this.storage.rehearseRestoreMigration(name, scratch);
        } else if (this.runtime.migrations) {
          throw new CommandError(`当前运行时缺少数据库 ${name} 迁移预检能力`);
        }
      }
      return references;
    } finally {
      for (const path of files) if (this.runtime.exists(path)) this.runtime.unlink(path);
    }
  }

  private async inspectStagedDatabases(
    stage: string, manifest: BackupManifest, evidence: readonly BackupFile[], check?: CheckBackup,
    mode: 'full' | 'restore' = 'full',
  ): Promise<void> {
    const ownedWorkspaces = new Set<string>();
    let attachments: DatabaseAssetReference[] = [];
    for (const file of manifest.files) {
      check?.();
      const db = databaseForArchive(file.path);
      if (!db && !isWorkspaceDatabase(file.path)) continue;
      if (file.size > MAX_DATABASE_BYTES) throw new CommandError(`备份数据库过大：${file.path}`);
      const bytes = await this.files.readBytes(`${stage}/${stagedArchiveTarget(file.path)}`, { maxBytes: MAX_DATABASE_BYTES });
      const references = await this.inspectSnapshot(bytes, file.path, ownedWorkspaces, check, mode);
      if (references.length) attachments = attachments.concat(references);
    }
    assertDatabaseAssetEvidence(attachments, evidence, path => ownedWorkspaces.has(path), check);
  }

  private async importChecked(path: string, bytes: Uint8Array, label: string): Promise<void> {
    if (!this.runtime.importDb) throw new CommandError('当前运行时无法导入 SQLite 数据库');
    if (bytes.byteLength > MAX_DATABASE_BYTES) throw new CommandError(`恢复暂存数据库过大：${label}`);
    assertSqliteDatabase(bytes, label);
    if (await this.runtime.importDb(path, bytes) !== bytes.byteLength) {
      throw new CommandError(`恢复数据库写入不完整：${label}`);
    }
  }

  private async openZip(path: string) {
    const file = await this.files.openFile(path, { mode: 'read' });
    try {
      const reader = await ZipReader.open({ size: file.size, read: (position, length) => file.read(position, length) }, {
        maxEntries: MAX_ARCHIVE_FILES,
      });
      return { reader, close: () => file.close() };
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  private async createZip(path: string, write: (writer: ZipWriter) => Promise<void>): Promise<number> {
    const file = await this.files.openFile(path, { mode: 'truncate', createParents: true });
    try {
      const writer = new ZipWriter({ write: async (data, position) => { await file.write(data, position); } });
      await write(writer);
      const size = await writer.finish();
      await file.sync();
      return size;
    } finally { await file.close(); }
  }

  private async manifestOf(reader: ZipReader, purpose: 'list' | 'use' = 'use'): Promise<BackupManifest> {
    const entry = reader.entries.find(item => item.name === MANIFEST_ENTRY);
    if (!entry || entry.size > MAX_MANIFEST_BYTES) throw new CommandError('ZIP 备份缺少有效的 manifest.json');
    const manifest = parseManifest(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await reader.readEntry(entry))));
    validateUntrusted(manifest);
    if (purpose === 'list' && manifest.is_incremental) return manifest;
    checkManifestCompatibility(manifest);
    return manifest;
  }

  private temp(extension: string): string {
    return `${this.storage.locations.baseDir}/tmp/backups/${this.ctx.crypto.randomUUID()}.${extension}`;
  }

  private async cipherFile(input: ReadableStream<Uint8Array>, destination: string, password: string, encrypt: boolean, check?: CheckBackup): Promise<void> {
    const file = await this.files.openFile(destination, { mode: 'truncate', createParents: true }).catch(async error => {
      await input.cancel().catch(() => undefined);
      throw error;
    });
    let position = 0;
    try {
      await sealBackupSecrets(this.ctx.crypto, password, input, new WritableStream({
        write: async (bytes: Uint8Array) => {
          check?.();
          if (position + bytes.byteLength > Number(MAX_ARCHIVE_UNCOMPRESSED_BYTES)) throw new CommandError('加密备份载荷过大');
          await file.write(bytes, position);
          position += bytes.byteLength;
        },
      }), encrypt);
      await file.sync();
    } finally { await file.close(); }
  }

  async verifyBackup(id: string) {
    this.stageDirectory(id); // validate before constructing any paths
    const local = await this.existingZip(id);
    if (local) return this.verifyBackupPath(local);
    const temp = await this.zipFromImport(id);
    try { return await this.verifyBackupPath(temp); }
    finally { await this.files.rm(temp, { force: true }).catch(() => undefined); }
  }

  private async verifyBackupPath(local: string, check?: CheckBackup) {
    const databaseErrors: string[] = [];
    const assetErrors: Array<{ path: string; error_type: string; message: string }> = [];
    const databases = new Map<string, { id: string; is_valid: boolean; error: string | null }>();
    let assetCount = 0;
    const zip = await this.openZip(local);
    try {
      const manifest = await this.manifestOf(zip.reader);
      if (manifest.snapshot_kind === 'full') validateForSlotRestore(manifest);
      const paths = declaredArchiveFiles(manifest);
      const entries = new Map<string, ZipEntry>();
      for (const item of validateSecretsArchive(archiveEntries(zip.reader), { allowFullArchive: true })) {
        if (item.name === MANIFEST_ENTRY || item.name === 'checksums.sha256') continue;
        if (!paths.has(item.name)) throw new CommandError(`ZIP 包含清单未声明的文件: ${item.name}`);
        entries.set(item.name, item.entry);
      }
      const verified: BackupFile[] = [];
      const ownedWorkspaces = new Set<string>();
      let attachments: DatabaseAssetReference[] = [];
      const verify = async (path: string, evidence: BackupFile, sqlite: boolean) => {
        const entry = entries.get(path);
        if (!entry) throw new Error(`备份缺少文件: ${path}`);
        if (sqlite || isWorkspaceDatabase(path)) {
          if (entry.size > MAX_DATABASE_BYTES || entry.size !== evidence.size) throw new CommandError(`备份数据库大小无效: ${path}`);
          const bytes = await zip.reader.readEntry(entry);
          if (await this.ctx.crypto.sha256Hex(bytes) !== evidence.sha256.toLowerCase()) throw new CommandError(`备份 SHA-256 校验失败: ${path}`);
          const references = await this.inspectSnapshot(bytes, path, ownedWorkspaces, check,
            manifest.snapshot_kind === 'full' ? 'full' : 'partial');
          if (references.length) attachments = attachments.concat(references);
        } else await this.verifyEntry(zip.reader, entry, evidence, undefined, false, check);
        verified.push(restoredEvidence(paths.get(path)!));
      };
      for (const file of manifest.files) {
        const db = databaseForArchive(file.path);
        let failure: string | null = null;
        try { await verify(file.path, file, db !== null); }
        catch (error) { failure = failureMessage(error); databaseErrors.push(failure); }
        if (db) databases.set(db, { id: db, is_valid: failure === null, error: failure });
      }
      for (const asset of manifest.assets?.files ?? []) {
        if (asset.is_directory) continue;
        assetCount++;
        try {
          await verify(asset.relative_path, { path: asset.relative_path, size: asset.size, sha256: asset.checksum ?? '' }, false);
        } catch (error) {
          assetErrors.push({ path: asset.relative_path, error_type: 'checksum_mismatch', message: failureMessage(error) });
        }
      }
      if (manifest.snapshot_kind === 'full') {
        if (!databases.get('vfs')?.is_valid) throw new CommandError('备份 VFS 数据库缺失或无效');
        assertDatabaseAssetEvidence(attachments, verified, path => ownedWorkspaces.has(path), check);
      }
    } catch (error) { databaseErrors.push(failureMessage(error)); }
    finally { await zip.close(); }
    const is_valid = databaseErrors.length === 0 && assetErrors.length === 0;
    return {
      base: { is_valid, checksum_match: is_valid, databases_verified: [...databases.values()], errors: [...databaseErrors, ...assetErrors.map(entry => entry.message)] },
      assets: { is_valid, database_errors: databaseErrors, asset_errors: assetErrors, has_assets: assetCount > 0, asset_file_count: assetCount },
    };
  }

  /** Sanitize a disposable database, leaving the authenticated recovery point untouched. */
  private async portableDatabaseSnapshot(
    bytes: Uint8Array, name: DatabaseName, excludeTrash: boolean, live: PortableReferences, check?: CheckBackup,
  ) {
    const scratch = `${this.storage.locations.baseDir}/backup-portable-${this.ctx.crypto.randomUUID()}.db`;
    const archive = archiveForDatabase(name);
    try {
      await this.importChecked(scratch, bytes, archive);
      const db = this.storage.openFile(scratch, { label: `${name}#portable`, mustExist: true });
      let excluded: Set<string>;
      try {
        db.exec('PRAGMA trusted_schema = OFF');
        if (name === 'mistakes') purgePortablePrivateSettings(db);
        check?.();
        excluded = excludeTrash ? purgePortableTrash(db, live) : new Set<string>();
        // Mobile connections always start in WAL. Detach only this disposable copy
        // before exporting so readers using sqlite3_deserialize need no sidecar files.
        db.exec('PRAGMA journal_mode = DELETE');
      } finally { this.storage.close(db); }
      const result = this.runtime.exportFile(scratch).slice();
      assertSqliteDatabase(result, archive);
      return { bytes: result, excluded };
    } finally { this.runtime.unlink(scratch); }
  }

  /** A password seals the original ZIP, including study databases, filenames, attachments and secrets. */
  async exportPortable(localPath: string, destination: string, password?: string, compressionLevel = 0, check?: CheckBackup, excludeTrash = true) {
    const validation = await this.verifyBackupPath(localPath, check);
    check?.();
    if (!validation.base.is_valid) throw new CommandError(`无法导出无效备份：${validation.base.errors[0]}`);
    const zip = await this.openZip(localPath);
    const sealedPath = this.temp('dsbk');
    const compression = compressionLevel > 0 ? 'deflated' : 'stored';
    try {
      const manifest = await this.manifestOf(zip.reader);
      const portable = portableManifestObject(manifest, Boolean(password));
      const included = declaredArchiveFiles(portable);
      if (password) {
        portable.key_policy = 'included_encrypted';
        check?.();
        await this.cipherFile(await this.files.openRead(localPath), sealedPath, password, true, check);
      }
      const portablePath = this.temp('zip');
      try {
        const result = await this.createZip(portablePath, async writer => {
          // The input ZIP may place attachment bytes before their database. Decide which
          // files to keep from the cleaned databases before writing any asset to the ZIP.
          const live = portableReferences();
          const trashed = new Set<string>();
          const order = (name: string) => {
            const database = databaseForArchive(name);
            return database === 'chat_v2' ? 0 : database ? 1 : 2;
          };
          const entries = password ? [] : [...zip.reader.entries].sort((a, b) => order(a.name) - order(b.name));
          for (const entry of entries) {
            check?.();
            const database = databaseForArchive(entry.name);
            // The same image can also belong to an exercise or a legacy chat
            // in another database. Wait until we have seen all its owners.
            if (!database && trashed.size) {
              for (const path of excludePortableTrashAssets(portable, trashed, live.assets)) included.delete(path);
              trashed.clear();
            }
            const evidence = included.get(entry.name);
            if (entry.isDirectory || !evidence) continue;
            const webview = entry.name === 'persistent/webview_settings.json';
            if (webview || (database && (excludeTrash || database === 'mistakes'))) {
              if (webview && entry.size > MAX_MANIFEST_BYTES) throw new CommandError('WebView 设置文件过大');
              const original = await zip.reader.readEntry(entry);
              let clean: Uint8Array;
              if (database) {
                const snapshot = await this.portableDatabaseSnapshot(original, database, excludeTrash, live, check);
                for (const path of snapshot.excluded) trashed.add(path);
                clean = snapshot.bytes;
              } else {
                clean = new TextEncoder().encode(sanitizeWebviewSettings(new TextDecoder().decode(original), true));
              }
              evidence.size = clean.byteLength;
              evidence.sha256 = await this.ctx.crypto.sha256Hex(clean);
              if (portable.coverage) updateCoverage(portable, webview ? 'webview-settings' : `database:${database}`, 'complete', [entry.name]);
              await writer.addBytes(entry.name, clean, { compression: 'stored' });
              continue;
            }
            // Leave easily compressible data stored, so our output also satisfies the import ZIP ratio policy.
            const method = entry.size > 1024 ? 'stored' : compression;
            await writer.addStream(entry.name, readChunks(await zip.reader.openEntry(entry)), { compression: method, level: compressionLevel, sizeHint: entry.size, onData: check });
          }
          if (password) {
            const hasher = this.ctx.crypto.createHasher('SHA-256');
            const size = (await this.files.stat(sealedPath)).size;
            await writer.addStream(ENCRYPTED_SECRETS_ENTRY, readChunks(await this.files.openRead(sealedPath)), {
              compression: 'stored', sizeHint: size, onData: bytes => { check?.(); hasher.update(bytes); },
            });
            portable.files.push({ path: ENCRYPTED_SECRETS_ENTRY, size, sha256: hasher.digestHex() });
          }
          check?.();
          validateUntrusted(portable);
          await writer.addBytes(MANIFEST_ENTRY, new TextEncoder().encode(JSON.stringify(portable)), { compression: 'stored' });
        });
        check?.();
        await this.files.rename(portablePath, destination, { overwrite: false, createParents: true });
        return { compressedSize: result, restorable: Boolean(password) && manifest.snapshot_kind === 'full' };
      } finally {
        await this.files.rm(portablePath, { force: true }).catch(() => undefined);
      }
    } finally {
      await zip.close().catch(() => undefined);
      if (password) await this.files.rm(sealedPath, { force: true }).catch(() => undefined);
    }
  }

  async importArchive(zipPath: string, requestedId?: string | null, password?: string | (() => Promise<string | undefined>), local = false, check?: CheckBackup, publish?: () => void): Promise<{
    backupId: string; databaseCount: number; blobCount: number; stageDir: string; restorable: boolean;
    legacyPartialEncryption?: boolean;
    legacyAnkiMediaMissing?: boolean;
  }> {
    const tempZip = await this.resolveZip(zipPath);
    const innerPath = this.temp('zip');
    let outer: Awaited<ReturnType<MobileBackupService['openZip']>> | undefined;
    let inner: Awaited<ReturnType<MobileBackupService['openZip']>> | undefined;
    let stageDir: string | undefined;
    try {
      check?.();
      outer = await this.openZip(tempZip.path);
      const outerManifest = await this.manifestOf(outer.reader);
      const entryList = archiveEntries(outer.reader);
      if (local) validateSecretsArchive(entryList, { allowFullArchive: true });
      else validateImportArchive(entryList);
      let manifest = outerManifest;
      const sealed = outer.reader.entries.find(entry => entry.name === ENCRYPTED_SECRETS_ENTRY);
      const entries = new Map(entryList.filter(item => !item.isDirectory).map(item => [item.name, { reader: outer!.reader, entry: item.entry }]));
      if (Boolean(sealed) !== (outerManifest.key_policy === 'included_encrypted')) throw new CommandError('备份清单与密码载荷不一致');
      if (sealed) {
        const resolvedPassword = typeof password === 'function' ? await password() : password;
        if (!resolvedPassword) throw new CommandError(`[${SEALED_BACKUP_PASSWORD_REQUIRED_CODE}] 这是加密备份，请输入导出时设置的备份密码`);
        const fullEnvelope = outerManifest.files.length === 1 && outerManifest.files[0]?.path === ENCRYPTED_SECRETS_ENTRY;
        if (fullEnvelope && [...entries.keys()].some(name => ![MANIFEST_ENTRY, ENCRYPTED_SECRETS_ENTRY, 'checksums.sha256'].includes(name))) {
          throw new CommandError('全量加密备份包含额外的明文文件');
        }
        const evidence = outerManifest.files.find(file => file.path === ENCRYPTED_SECRETS_ENTRY);
        await this.verifyEntry(outer.reader, sealed, evidence, undefined, false, check);
        try {
          await this.cipherFile(await outer.reader.openEntry(sealed), innerPath, resolvedPassword, false, check);
        } catch (error) {
          throw new CommandError(`[${SEALED_BACKUP_DECRYPT_FAILED_CODE}] 无法解封备份：${failureMessage(error)}`);
        }
        inner = await this.openZip(innerPath);
        manifest = await this.manifestOf(inner.reader);
        if (manifest.key_policy !== 'included_local' && manifest.key_policy !== 'not_present') throw new CommandError('密封载荷缺少原始完整清单');
        if (manifest.backup_id !== outerManifest.backup_id) throw new CommandError('密封载荷与 ZIP 的备份 ID 不一致');
        const privateEntries = validateSecretsArchive(archiveEntries(inner.reader), { allowFullArchive: fullEnvelope, decryptedManifest: manifest });
        for (const item of privateEntries) if (item.name !== MANIFEST_ENTRY) entries.set(item.name, { reader: inner.reader, entry: item.entry });
        entries.delete(ENCRYPTED_SECRETS_ENTRY);
      } else if (typeof password === 'string' && password) {
        throw new CommandError('此 ZIP 没有密码保护，请清空备份密码后重试');
      }

      if (requestedId != null && sanitizeBackupId(requestedId) !== requestedId) throw new CommandError('备份 ID 无效');
      const id = requestedId ?? backupId('import');
      if (!local && await this.existingZip(id)) throw new CommandError(`该 ID 已有本地备份：${id}`);
      stageDir = `${this.backupRoot}/imports/${id}`;
      const stage = stageDir;
      // A failed or interrupted import never leaves an activatable stage. Do not overwrite a completed one.
      if (await this.files.exists(stage)) {
        if (await this.files.exists(`${stage}/${MANIFEST_ENTRY}`)) {
          stageDir = undefined;
          throw new CommandError(`该恢复暂存已存在：${id}`);
        }
        // Reclaim only an incomplete staging directory from an interrupted import.
        await this.files.rm(stage, { recursive: true, force: true });
      }
      await this.files.mkdir(stage, { recursive: true });
      const targets = new Set<string>();
      const databases = new Set<DatabaseName>();
      const verified: BackupFile[] = [];
      let blobCount = 0;
      const declared = declaredArchiveFiles(manifest);
      for (const [archive, { reader, entry }] of entries) {
        check?.();
        if (archive === MANIFEST_ENTRY || archive === 'checksums.sha256') continue;
        safeArchivePath(archive);
        const evidence = declared.get(archive);
        if (!evidence) throw new CommandError(`ZIP 包含清单未声明的文件: ${archive}`);
        declared.delete(archive);
        const db = databaseForArchive(archive);
        const candidate = assetRelative(evidence.destination ?? archive);
        const workspaceDb = isWorkspaceDatabase(archive) ? archive : null;
        const asset = candidate?.startsWith('workspaces/agents/') ? null : candidate;
        const target = stagedArchiveTarget(archive, evidence.destination);
        if (target !== null) {
          if (targets.has(target)) throw new CommandError(`ZIP 包含重复恢复目标: ${target}`);
          targets.add(target);
          if (db || workspaceDb) {
            if (entry.size > MAX_DATABASE_BYTES) throw new CommandError(`备份数据库过大: ${archive}`);
            if (db) databases.add(db);
          }
          if (asset && !workspaceDb) blobCount += 1;
        }
        await this.verifyEntry(reader, entry, evidence, target === null ? undefined : `${stage}/${target}`, db !== null || workspaceDb !== null, check);
        verified.push(restoredEvidence(evidence));
      }
      if (declared.size > 0) throw new CommandError(`ZIP 缺少清单声明的文件: ${[...declared.keys()][0]}`);
      const required = CORE_DATABASES.filter(name => !databases.has(name));
      let legacyAnkiMediaMissing = false;
      if (manifest.snapshot_kind === 'full') {
        validateForSlotRestore(manifest);
        try { await this.inspectStagedDatabases(stage, manifest, verified, check); }
        catch (error) {
          if (!retainLegacyAnkiArchive(manifest, error)) throw error;
          legacyAnkiMediaMissing = true;
        }
        await this.verifyStagedKeys(stage);
      }
      const restorable = (local || Boolean(sealed)) && manifest.snapshot_kind === 'full' && required.length === 0;
      check?.();
      publish?.();
      await this.files.writeAtomic(`${stage}/${MANIFEST_ENTRY}`, JSON.stringify({ ...manifest, mobile_restorable: restorable }));
      // An external import is now a user-visible record. A local extraction is
      // still only a cache of its intact ZIP and can be rebuilt on the next try.
      if (!local) stageDir = undefined;
      if (!await this.hasStagedFiles(stage, declaredArchiveFiles(manifest).values())) {
        throw new CommandError(`导入后的备份 ${id} 文件缺失或大小不符。请重新选择原 ZIP 或从云端重新取回。`);
      }
      return {
        backupId: id, databaseCount: databases.size, blobCount, stageDir: stage, restorable,
        ...(sealed && hasUnsealedDatabase(entryList) ? { legacyPartialEncryption: true } : {}),
        ...(legacyAnkiMediaMissing ? { legacyAnkiMediaMissing: true } : {}),
      };
    } catch (error) {
      if (stageDir) await this.files.rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    } finally {
      await outer?.close().catch(() => undefined);
      await inner?.close().catch(() => undefined);
      await this.files.rm(innerPath, { force: true }).catch(() => undefined);
      if (tempZip.temporary) await this.files.rm(tempZip.path, { force: true }).catch(() => undefined);
    }
  }

  private async verifyEntry(reader: ZipReader, entry: ZipEntry, evidence?: BackupFile, destination?: string, sqlite = false, check?: CheckBackup): Promise<void> {
    if (!evidence || evidence.size !== entry.size) throw new CommandError(`备份清单大小校验失败: ${entry.name}`);
    const hasher = this.ctx.crypto.createHasher('SHA-256');
    const file = destination ? await this.files.openFile(destination, { mode: 'truncate', createParents: true }) : undefined;
    let position = 0;
    const header = new Uint8Array(SQLITE_HEADER.length);
    try {
      for await (const bytes of readChunks(await reader.openEntry(entry))) {
        check?.();
        if (position < header.length) header.set(bytes.subarray(0, header.length - position), position);
        hasher.update(bytes);
        await file?.write(bytes, position);
        position += bytes.byteLength;
      }
      // The shared decoder streams v2. V1 must fit in one in-memory allocation.
      if (entry.name === ENCRYPTED_SECRETS_ENTRY && entry.size > MAX_LEGACY_SECRET_PAYLOAD && header[4] !== 2) {
        throw new CommandError('旧版加密备份载荷过大');
      }
      if (sqlite && (bytesHeader(header) !== SQLITE_HEADER || position < 512 || position % 512 !== 0)) throw new CommandError(`SQLite 文件大小无效: ${entry.name}`);
      if (!/^[a-fA-F0-9]{64}$/.test(evidence.sha256) || hasher.digestHex().toLowerCase() !== evidence.sha256.toLowerCase()) {
        throw new CommandError(`备份 SHA-256 校验失败: ${entry.name}`);
      }
      await file?.sync();
    } finally { await file?.close(); }
  }

  private get restoreIntent(): string {
    return mobileRestoreIntentPath(this.storage.locations.baseDir);
  }

  private get restoreActivation(): string {
    return mobileRestoreActivationPath(this.storage.locations.baseDir);
  }

  private async markerStat(path: string) {
    try { return await this.files.stat(path); }
    catch (error) {
      if (isFileNotFound(error)) return null;
      throw error;
    }
  }

  private async assertMarkerAbsent(path: string): Promise<void> {
    if (await this.markerStat(path) !== null) throw new CommandError('已有未完成的备份恢复，请重启应用');
  }

  private stageDirectory(id: string): string {
    if (sanitizeBackupId(id) !== id) throw new CommandError('备份 ID 无效');
    return `${this.backupRoot}/imports/${id}`;
  }

  private async readStage(id: string, purpose: 'list' | 'use' = 'use') {
    const stage = this.stageDirectory(id);
    const marker = `${stage}/${MANIFEST_ENTRY}`;
    if (!await this.files.exists(marker)) throw new CommandError('备份导入未完成，不能恢复数据');
    let staged: { mobile_restorable?: boolean } | null;
    try { staged = JSON.parse(await this.files.readText(marker, { maxBytes: MAX_MANIFEST_BYTES })); }
    catch { throw new CommandError('恢复暂存清单无法读取或格式无效'); }
    const manifest = parseManifest(staged);
    if (manifest.is_incremental) {
      validateUntrusted(manifest);
      if (purpose === 'list') return { stage, manifest, restorable: false };
      checkManifestCompatibility(manifest);
    }
    const restorable = staged?.mobile_restorable === true && manifest.snapshot_kind === 'full';
    if (restorable) validateForSlotRestore(manifest);
    return { stage, manifest, restorable };
  }

  private replacements(stage: string) {
    const live = this.storage.locations.activeDir;
    const base = this.storage.locations.baseDir;
    return [
      ...[...ASSET_ROOTS, ISOLATED_ROOT].map(name => ({ destination: `${live}/${name}`, source: `${stage}/live/${name}`, directory: true, preserveIfAbsent: false })),
      ...PERSISTENT_FILES.map(name => ({ destination: `${live}/${name}`, source: `${stage}/live/${name}`, directory: false, preserveIfAbsent: false })),
      { destination: `${base}/${SECURE_ROOT}`, source: `${stage}/root/${SECURE_ROOT}`, directory: true, preserveIfAbsent: true },
      { destination: `${base}/${ROOT_CRYPTO}`, source: `${stage}/root/${ROOT_CRYPTO}`, directory: false, preserveIfAbsent: true },
    ];
  }

  private async assertCloudCredentialsSettled(): Promise<void> {
    const path = `${this.storage.locations.baseDir}/${SECURE_ROOT}/${CLOUD_CREDENTIAL_KEYS[1]}.enc`;
    if (await this.files.exists(path)) throw new CommandError('本机云凭据尚未完成保存，请先完成或取消云配置修改再恢复');
  }

  /** Keep the recipient's cloud account bound to its own seed. Rewrap only other service
   * credentials from the backup before any live data changes, including on interrupted replay. */
  private async prepareDestinationCloud(stage: string, settings: Context['settings'] | undefined): Promise<string | undefined> {
    await this.assertCloudCredentialsSettled();
    // Storage boots before settings, and recovery-only workers do not load account services.
    const secrets = this.ctx.get('secrets') as Context['secrets'] | undefined;
    if (!settings || !secrets) return;
    const binding = await localCloudBindingForRestore({
      settings, secrets, app: this.ctx.app, logger: this.ctx.logger.bind(this.ctx),
    }, ANDROID_CAPABILITIES);
    if (!binding) return;
    if (!await this.files.exists(`${stage}/root/${SECURE_ROOT}`)) return binding.config;
    const target = `${stage}/destination-cloud`;
    const origin = `${this.storage.locations.baseDir}/${SECURE_ROOT}`;
    const [active, pending, generation] = CLOUD_CREDENTIAL_KEYS;
    try {
      // A process may have stopped before publishing the activation intent.
      if (await this.files.exists(target)) await this.files.rm(target, { recursive: true });
      for (const name of ['.key_seed', `${active}.enc`, `${generation}.enc`]) {
        if (name === `${generation}.enc` && !binding.generation && !await this.files.exists(`${origin}/${name}`)) continue;
        await this.copyFile(`${origin}/${name}`, `${target}/${SECURE_ROOT}/${name}`);
      }
      // This scratch path can be reused after a failed attempt. Never reuse a cached seed.
      const staging = createMobileSecrets(this.files, this.ctx.crypto, target);
      const local = staging.openFallbackStore();
      if (await this.files.exists(`${origin}/${pending}.enc`) || !await local.getCloudCredentials()
        || await local.cloudCredentialsActiveGeneration() !== binding.generation) {
        throw new CommandError('本机云配置已变化，请重试恢复');
      }
      const imported = staging.openStore(`${stage}/root`);
      for (const key of await imported.listSensitiveKeys()) {
        if (isCloudCredentialFile(`${key}.enc`)) continue;
        const value = await imported.getSecret(key);
        if (value === null) throw new CommandError('无法读取备份中的服务凭据');
        await local.saveSecret(key, value);
      }
      return binding.config;
    } catch (error) {
      await this.files.rm(target, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** The account copy is derived locally and is outside the source ZIP manifest.
   * Reject a torn or stale rewrap before replay writes even the first database. */
  private async verifyDestinationCloud(stage: string): Promise<void> {
    const source = `${stage}/root`;
    if (!await this.files.exists(`${source}/${SECURE_ROOT}`)) return;
    const target = `${stage}/destination-cloud`;
    const dir = `${target}/${SECURE_ROOT}`;
    const invalid = () => new CommandError('本机云凭据恢复暂存不完整或无效，请改用完整备份恢复');
    if (!await this.files.exists(`${dir}/.key_seed`)) throw invalid();
    const staging = createMobileSecrets(this.files, this.ctx.crypto, target);
    const local = staging.openFallbackStore();
    const imported = staging.openStore(source);
    const [active, , generation] = CLOUD_CREDENTIAL_KEYS;
    const allowed = new Set(['.key_seed', `${active}.enc`, `${generation}.enc`]);
    if (!await local.getCloudCredentials()) throw invalid();
    for (const key of await imported.listSensitiveKeys()) {
      if (isCloudCredentialFile(`${key}.enc`)) continue;
      allowed.add(`${key}.enc`);
      if (await local.getSecret(key) !== await imported.getSecret(key)) throw invalid();
    }
    for (const entry of await this.files.readDir(dir)) {
      if (entry.kind !== 'file' || !allowed.has(entry.name)) throw invalid();
    }
  }

  private async restoreFile(source: string, destination: string, directory: boolean, hasSource: boolean, accountStage?: string): Promise<void> {
    if (hasSource && destination === `${this.storage.locations.activeDir}/webview_settings.json`) {
      const json = await this.files.readText(source, { maxBytes: MAX_MANIFEST_BYTES });
      await this.files.writeAtomic(destination, sanitizeWebviewSettings(json), { createParents: true });
      return;
    }
    await this.files.rm(destination, { recursive: directory, force: true });
    if (!hasSource) return;
    if (destination === `${this.storage.locations.baseDir}/${SECURE_ROOT}`) {
      if (accountStage) await this.copyBlobTree(`${accountStage}/destination-cloud/${SECURE_ROOT}`, destination);
      else await this.copyBlobTree(source, destination, true);
    } else if (directory) await this.copyBlobTree(source, destination);
    else await this.copyFile(source, destination);
  }

  private async readRestoreIntent(): Promise<MobileRestoreIntent> {
    let raw: unknown;
    try { raw = JSON.parse(await this.files.readText(this.restoreIntent, { maxBytes: 64 * 1024 })); }
    catch { throw new CommandError('无法读取上次数据恢复的意图文件'); }
    if (raw === null || typeof raw !== 'object' || !('id' in raw) || typeof raw.id !== 'string' || sanitizeBackupId(raw.id) !== raw.id) {
      throw new CommandError('待恢复数据的意图文件无效');
    }
    const previous = 'previousBackupId' in raw && typeof raw.previousBackupId === 'string' ? raw.previousBackupId : null;
    const destinationCloud = 'destinationCloud' in raw && typeof raw.destinationCloud === 'string' ? raw.destinationCloud : undefined;
    const sync = 'destinationSync' in raw && raw.destinationSync && typeof raw.destinationSync === 'object'
      ? raw.destinationSync as Record<string, unknown> : undefined;
    const destinationSync = deviceSyncSettingsForRestore(key => typeof sync?.[key] === 'string' ? sync[key] : null);
    const destinationPlugins = 'destinationPlugins' in raw ? parsePluginRestoreState(raw.destinationPlugins) : undefined;
    return { id: raw.id, destinationCloud, destinationSync, destinationPlugins,
      ...(previous && sanitizeBackupId(previous) === previous ? { previousBackupId: previous } : {}) };
  }

  private assertNoUnconfirmedUpload(): void {
    // Recovery can run before the sync plugin or a device ID is available.
    // Check every local writer in the existing pool database without creating it.
    const path = this.storage.pathOf('sync_state');
    if (!this.runtime.exists(path)) return;
    const reader = this.storage.openFile(path, { profile: { readonly: true }, mustExist: true, createParentDirs: false });
    try { assertNoUnconfirmedUploadInDatabase(reader); }
    finally { this.storage.close(reader); }
  }

  private async writeRestoreIntent(intent: MobileRestoreIntent): Promise<void> {
    // Both readers limit the marker to 64 KiB. Reserve room for the device rotation on restart.
    const limit = 60 * 1024;
    let json = JSON.stringify(intent);
    if (intent.destinationPlugins && utf8ByteLength(json) > limit) {
      this.ctx.logger('storage').warn('本机插件任务记录过多，恢复后将从当前时间重新开始调度');
      json = JSON.stringify({ ...intent, destinationPlugins: { ...intent.destinationPlugins, schedules: {} } });
    }
    if (utf8ByteLength(json) > limit) throw new CommandError('恢复标记过大，无法安全保存');
    // Staging and draining writers can outlive the initial check. Preserve any prior intent on failure.
    this.assertNoUnconfirmedUpload();
    await this.files.writeAtomic(this.restoreIntent, json, { createParents: true });
  }

  /** Replay an interrupted activation before any migrations or business connections can open a database. */
  async recoverPendingRestore(): Promise<MobileRestoreStartup> {
    let intent: MobileRestoreIntent | undefined;
    try {
      intent = await this.readRestoreIntent();
      await this.activatePendingStage(await this.validatePendingStage(intent.id), intent.destinationCloud);
      return { id: intent.id, reason: null, previousBackupId: null, previousBackupBytes: 0 };
    } catch (error) {
      const previous = intent?.previousBackupId;
      const info = previous ? await this.files.stat(`${this.backupRoot}/${previous}.zip`).catch(() => null) : null;
      this.ctx.logger('storage').warn(`Cannot replay interrupted mobile restore: ${failureMessage(error)}`);
      return {
        id: intent?.id ?? 'pending-mobile-restore',
        reason: failureMessage(error),
        previousBackupId: info?.kind === 'file' ? previous! : null,
        previousBackupBytes: info?.kind === 'file' ? info.size : 0,
      };
    }
  }

  /** The slot may contain mixed data. Use the existing durable snapshot or a newly verified full import. */
  async replacePendingRestore(id: string, previousBackupId: string | null, check: CheckBackup): Promise<void> {
    this.assertNoUnconfirmedUpload();
    let target = id;
    if (id === previousBackupId) {
      const previousZip = await this.existingZip(id);
      if (!previousZip) throw new CommandError('找不到恢复前的备份');
      // Use a fresh stage; the previous attempt may have left a corrupt snapshot under its own id.
      const imported = await this.importArchive(previousZip, null, undefined, true, check);
      if (!imported.restorable) throw new CommandError('恢复前的备份不完整');
      target = imported.backupId;
    }
    const stage = await this.validatePendingStage(target, check);
    const prior = await this.readRestoreIntent().catch(() => undefined);
    const intent: MobileRestoreIntent = {
      id: target,
      ...(prior?.destinationSync ? { destinationSync: prior.destinationSync } : {}),
      ...(prior?.destinationPlugins ? { destinationPlugins: prior.destinationPlugins } : {}),
      ...(previousBackupId ? { previousBackupId } : {}),
    };
    check();
    // Switch only after validation. If killed during activation the next startup can safely replay this new stage.
    await this.writeRestoreIntent(intent);
    await this.activatePendingStage(stage);
  }

  private async validatePendingStage(id: string, check?: CheckBackup) {
    if (!this.runtime.importDb) throw new CommandError('当前运行时无法导入 SQLite 数据库');
    const { stage, manifest, restorable } = await this.readStage(id);
    if (!restorable) throw new CommandError('便携或部分归档不能替换当前数据槽');
    checkManifestCompatibility(manifest);
    const evidence = [...declaredArchiveFiles(manifest).values()];
    const targets = new Set<string>();
    const databases = new Set<DatabaseName>();
    for (const file of evidence) {
      check?.();
      const target = stagedArchiveTarget(file.path, file.destination);
      if (target === null) continue;
      if (targets.has(target)) throw new CommandError('恢复暂存清单包含重复目标');
      targets.add(target);
      const path = `${stage}/${target}`;
      try {
        const info = await this.files.stat(path);
        if (info.kind !== 'file' || info.size !== file.size) throw new CommandError(`恢复暂存大小校验失败：${file.path}`);
      } catch (error) {
        if (isFileNotFound(error)) throw new CommandError(`恢复暂存缺少文件：${file.path}`);
        throw error;
      }
      const db = databaseForArchive(file.path);
      if (db && file.size > MAX_DATABASE_BYTES) throw new CommandError(`恢复暂存数据库过大：${file.path}`);
      const hasher = this.ctx.crypto.createHasher('SHA-256');
      for await (const bytes of readChunks(await this.files.openRead(path))) {
        check?.();
        hasher.update(bytes);
      }
      if (hasher.digestHex() !== file.sha256.toLowerCase()) throw new CommandError(`恢复暂存 SHA-256 校验失败：${file.path}`);
      if (db) databases.add(db);
    }
    const present = [...CORE_DATABASES, 'audit' as const].filter(db => databases.has(db));
    if (CORE_DATABASES.some(db => !databases.has(db))) throw new CommandError('恢复暂存缺少核心数据库');
    // The replacements below copy entire directories; never activate an undeclared file from a stale stage.
    for (const kind of ['live', 'root']) {
      if (!await this.files.exists(`${stage}/${kind}`)) continue;
      for await (const entry of this.files.walk(`${stage}/${kind}`, { includeDirectories: false })) {
        if (entry.kind === 'file' && !targets.has(`${kind}/${entry.relativePath}`)) throw new CommandError('恢复暂存包含未声明的数据文件');
      }
    }
    await this.inspectStagedDatabases(stage, manifest, evidence.map(restoredEvidence), check, 'restore');
    await this.verifyStagedKeys(stage);
    const isolatedDomains = ISOLATED_DOMAINS.map(([domain]) => domain)
      .filter(domain => [...targets].some(target => target.startsWith(`live/${ISOLATED_ROOT}/${domain}/`)));
    const isolatedCount = [...targets].filter(target => target.startsWith(`live/${ISOLATED_ROOT}/`)).length;
    const hasCloud = evidence.some(file => file.path.startsWith('crypto/.secure/') && isCloudCredentialFile(file.path));
    return { stage, present, isolatedDomains, isolatedCount, hasCloud };
  }

  private async activatePendingStage({ stage, present }: Awaited<ReturnType<MobileBackupService['validatePendingStage']>>, destinationCloud?: string): Promise<void> {
    await this.assertCloudCredentialsSettled();
    if (destinationCloud) await this.verifyDestinationCloud(stage);
    this.assertNoUnconfirmedUpload();
    for (const db of present) {
      const bytes = await this.files.readBytes(`${stage}/${archiveForDatabase(db)}`, { maxBytes: MAX_DATABASE_BYTES });
      await this.importChecked(this.storage.pathOf(db), bytes, db);
    }
    for (const { source, destination, directory, preserveIfAbsent } of this.replacements(stage)) {
      const hasSource = await this.files.exists(source);
      if (!hasSource && preserveIfAbsent) continue;
      await this.restoreFile(source, destination, directory, hasSource, destinationCloud ? stage : undefined);
    }
    await this.commitRestore();
    await this.files.rm(`${stage}/destination-cloud`, { recursive: true, force: true }).catch(() => undefined);
    await this.files.rm(`${stage}/rollback`, { recursive: true, force: true }).catch(() => undefined);
    this.ctx.logger('storage').info('Recovered interrupted mobile backup activation');
  }

  private async commitRestore(): Promise<void> {
    await this.files.rename(this.restoreIntent, mobileRestoreActivationPath(this.storage.locations.baseDir), { overwrite: true });
  }

  private async verifyStagedKeys(stageDir: string): Promise<void> {
    const secure = `${stageDir}/root/${SECURE_ROOT}`;
    if (await this.files.exists(secure) && !await this.files.exists(`${secure}/.key_seed`)) {
      throw new CommandError('备份包含安全存储数据但缺少 .key_seed');
    }
    for (const name of [ROOT_CRYPTO, `${SECURE_ROOT}/.key_seed`]) {
      const path = `${stageDir}/root/${name}`;
      if (!await this.files.exists(path)) continue;
      if ((await this.files.stat(path)).size > 4096) throw new CommandError(`备份密钥无效: ${name}`);
      const value = (await this.files.readText(path)).trim();
      const valid = name === ROOT_CRYPTO ? /^[A-Za-z0-9+/]{43}=$/.test(value) : /^[a-fA-F0-9]{64}$/.test(value);
      if (!valid) throw new CommandError(`此备份包含无法在移动端使用的密钥: ${name}`);
    }
  }

  /** Close active connections and replace the validated snapshot, leaving an intent before the first write. */
  async restoreArchive(id: string) {
    await this.assertMarkerAbsent(this.restoreIntent);
    this.assertNoUnconfirmedUpload();
    const { stage: stageDir, present, isolatedDomains, isolatedCount, hasCloud } = await this.validatePendingStage(id);
    const settings = this.ctx.get('settings') as Context['settings'] | undefined;
    const destinationSync = deviceSyncSettingsForRestore(key => settings?.get(key) ?? null);
    const destinationCloud = await this.prepareDestinationCloud(stageDir, settings);
    let destinationPlugins: PluginRestoreState | undefined;
    try {
      const local = capturePluginRestoreState(settings);
      if (local.ilinkbotEnabled || Object.keys(local.schedules).length) destinationPlugins = local;
    } catch {
      this.ctx.logger('storage').warn('无法读取本机插件状态，恢复后将重置调度基线并停用 iLink 自启');
    }

    // Keep readers out until every replaced file is durable or fully rolled back.
    let lease: MaintenanceLease;
    try {
      lease = await this.storage.enterMaintenance([...CORE_DATABASES, 'audit']);
    } catch (error) {
      await this.files.rm(`${stageDir}/destination-cloud`, { recursive: true, force: true }).catch(() => undefined);
      throw new CommandError(`无法进入维护模式，已取消恢复: ${failureMessage(error)}`);
    }
    let assetCount = 0;
    let previous: Awaited<ReturnType<MobileBackupService['exportBackup']>>;
    let intentWritten = false;
    let keepMaintenance = false;
    const snapshots = new Map<DatabaseName, Uint8Array | null>();
    const overwritten: DatabaseName[] = [];
    const replaced: Array<{ destination: string; backup: string | null; directory: boolean }> = [];
    try {
      // Keep a durable copy of the same frozen state used for in-process rollback.
      try {
        previous = await this.exportBackup(backupId('pre-restore'), undefined, undefined, undefined, undefined, undefined, lease);
      } catch (error) {
        throw new CommandError(`无法保存恢复前的备份，当前数据未改动：${failureMessage(error)}`);
      }
      // All handles have been closed/checkpointed by maintenance. Capture every
      // target before the first overwrite; exportFile buffers may be WASM views.
      for (const database of present) {
        const target = this.storage.pathOf(database);
        snapshots.set(database, this.runtime.exists(target) ? this.runtime.exportFile(target).slice() : null);
      }
      try {
        for await (const entry of this.files.walk(`${stageDir}/live`, { includeDirectories: false })) {
          if (entry.kind === 'file' && ASSET_ROOTS.some(root => entry.relativePath.startsWith(`${root}/`))) assetCount++;
        }
      } catch (error) {
        if (!isFileNotFound(error)) throw error;
      }
      // A partial copy is useful for manual extraction only. Never offer it as a rollback target.
      await this.assertCloudCredentialsSettled();
      const intent: MobileRestoreIntent = {
        id, destinationCloud, destinationSync, destinationPlugins, ...(previous.restorable ? { previousBackupId: previous.backupId } : {}),
      };
      await this.writeRestoreIntent(intent);
      intentWritten = true;
      for (const database of present) {
        const archive = archiveForDatabase(database);
        const bytes = await this.files.readBytes(`${stageDir}/${archive}`, { maxBytes: MAX_DATABASE_BYTES });
        overwritten.push(database);
        await this.importChecked(this.storage.pathOf(database), bytes, database);
      }
      for (const [index, { source, destination, directory, preserveIfAbsent }] of this.replacements(stageDir).entries()) {
        const hasReplacement = await this.files.exists(source);
        if (!hasReplacement && preserveIfAbsent) continue;
        const backup = await this.stageActiveFiles(destination, `${stageDir}/rollback/${index}`, directory);
        replaced.push({ destination, backup, directory });
        await this.restoreFile(source, destination, directory, hasReplacement, destinationCloud ? stageDir : undefined);
      }
      await this.commitRestore();
      keepMaintenance = true;
    } catch (error) {
      const rollbackErrors: unknown[] = [];
      for (const { destination, backup, directory } of replaced.reverse()) {
        try {
          await this.files.rm(destination, { recursive: directory, force: true });
          if (backup) {
            if (directory) await this.copyBlobTree(backup, destination);
            else await this.copyFile(backup, destination);
            await this.files.rm(backup, { recursive: directory, force: true });
          }
        } catch (rollbackError) { rollbackErrors.push(rollbackError); }
      }
      for (const database of overwritten.reverse()) {
        try {
          const bytes = snapshots.get(database)!;
          const target = this.storage.pathOf(database);
          if (bytes === null) {
            if (this.runtime.exists(target)) this.runtime.unlink(target);
          } else {
            await this.importChecked(target, bytes, database);
          }
        } catch (rollbackError) { rollbackErrors.push(rollbackError); }
      }
      if (rollbackErrors.length > 0) {
        // Do not reopen a partially rolled-back slot.
        keepMaintenance = true;
        throw new AggregateError([error, ...rollbackErrors], '恢复失败且数据库回滚失败，保持维护模式');
      }
      if (intentWritten) {
        try { await this.files.rm(this.restoreIntent, { force: true }); }
        catch (cleanupError) {
          keepMaintenance = true;
          throw new AggregateError([error, cleanupError], '恢复已回滚但无法清除恢复标记，保持维护模式');
        }
      }
      throw error;
    } finally {
      if (!keepMaintenance) lease.release();
      if (!keepMaintenance || !await this.files.exists(this.restoreIntent).catch(() => true)) {
        await this.files.rm(`${stageDir}/destination-cloud`, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    for (const { backup, directory } of replaced) {
      if (backup) await this.files.rm(backup, { recursive: directory, force: true }).catch((error) => {
        this.ctx.logger('storage').warn(`恢复成功后清理暂存失败: ${failureMessage(error)}`);
      });
    }
    return {
      databaseCount: present.length, blobCount: assetCount, preRestoreZip: previous.zipPath,
      preRestoreBackupId: previous.backupId, preRestoreRestorable: previous.restorable,
      isolatedDomains, isolatedCount, cloudSetupRequired: hasCloud && !destinationCloud, localCloudPreserved: Boolean(destinationCloud),
    };
  }

  /** Save the old value before the destination is touched, since OPFS cannot atomically rename directories. */
  private async stageActiveFiles(path: string, staged: string, directory: boolean): Promise<string | null> {
    if (!(await this.files.exists(path))) return null;
    if (await this.files.exists(staged)) throw new CommandError(`仍有未处理的恢复暂存：${staged}`);
    if (directory) {
      await this.files.mkdir(staged, { recursive: true });
      await this.copyBlobTree(path, staged);
    } else {
      try { await this.copyFile(path, staged); }
      catch (error) {
        await this.files.rm(staged, { force: true }).catch(() => undefined);
        throw error;
      }
    }
    return staged;
  }

  /** 逐文件复制目录树；中途失败时清掉半成品目标目录（源目录保持原样）。 */
  private async copyBlobTree(sourceRoot: string, destinationRoot: string, excludeCloudCredentials = false): Promise<void> {
    try {
      for await (const entry of this.files.walk(sourceRoot, { includeDirectories: false })) {
        if (entry.kind !== 'file') continue;
        if (excludeCloudCredentials && isCloudCredentialFile(entry.relativePath)) continue;
        await this.copyFile(entry.path, `${destinationRoot}/${entry.relativePath}`);
      }
    } catch (error) {
      await this.files.rm(destinationRoot, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async copyFile(sourcePath: string, destination: string): Promise<void> {
    const stream = await this.files.openRead(sourcePath);
    const source = stream.getReader();
    let sink: Awaited<ReturnType<FilesService['openFile']>> | undefined;
    let position = 0;
    try {
      sink = await this.files.openFile(destination, { mode: 'truncate', createParents: true });
      for (;;) {
        const next = await source.read();
        if (next.done) break;
        await sink.write(next.value, position);
        position += next.value.byteLength;
      }
      await sink.sync?.();
    } finally {
      await source.cancel().catch(() => undefined);
      source.releaseLock();
      await sink?.close();
    }
  }

  private async resolveZip(zipPath: string): Promise<{ path: string; temporary: boolean }> {
    if (zipPath.startsWith('mobile-picker:')) {
      const path = `${this.storage.locations.baseDir}/tmp/backups/${this.ctx.crypto.randomUUID()}.zip`;
      const answer = await this.ctx.shell.request<{ path?: unknown } | null>('mobile:pick-backup', { targetPath: path });
      if (answer === null || typeof answer !== 'object' || typeof answer.path !== 'string') {
        throw new MobileBackupCancelled('未选择备份文件');
      }
      if (answer.path !== path || !await this.files.exists(path)) {
        throw new CommandError(`选择的备份文件不可读: ${answer.path}`);
      }
      return { path: answer.path, temporary: true };
    }
    if (zipPath.startsWith('data:')) {
      const comma = zipPath.indexOf(',');
      if (comma < 0) throw new CommandError('无效的 data: URL 备份地址');
      const meta = zipPath.slice(5, comma);
      const payload = zipPath.slice(comma + 1);
      const binary = meta.includes(';base64') ? atobBytes(payload) : new TextEncoder().encode(decodeURIComponent(payload));
      const path = `${this.storage.locations.baseDir}/tmp/backups/${this.ctx.crypto.randomUUID()}.zip`;
      await this.files.writeBytes(path, binary, { createParents: true });
      return { path, temporary: true };
    }
    if (!zipPath.startsWith('/')) throw new CommandError(`移动端只支持应用内备份路径（收到 ${zipPath}）`);
    if (!(await this.files.exists(zipPath).catch(() => false))) throw new CommandError(`ZIP 文件不存在: ${zipPath}`);
    return { path: zipPath, temporary: false };
  }
}

function sanitizeBackupId(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > 128 || trimmed.startsWith('.') || trimmed.includes('..')) return null;
  return /^[A-Za-z0-9._-]+$/.test(trimmed) ? trimmed : null;
}

function atobBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
