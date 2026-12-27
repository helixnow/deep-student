/** commands_sync.rs:698-1013: file phases, progress and workspace maintenance. */
import { join } from '../../../platform/util/path.ts';
import type { WorkspaceCoordinator } from '../../agent-workspace/api.ts';
import { isCloudRateLimited, isUnconfirmedPublication, type CloudStorage } from '../../sync-providers/api.ts';
import type { AsyncAssetTombstones, AsyncBlobTombstones, AsyncTombstoneWriter, AsyncWorkspaceTombstones } from './tombstone-needs.ts';
import { applyWorkspaceDeletions, checkWorkspaceDeletions, syncWorkspaceDatabases, type WorkspaceSyncOptions, type FileSyncDirection, type FileTransferProgress } from './workspace-sync.ts';
import type { QueuedDeletion } from '../repository/deletion-queues.ts';
import { applyAssetDeletions, applyBlobDeletions, syncBlobsWithTombstones, syncAssetsWithTombstones } from './file-tombstone-sync.ts';
import { drainDeletionQueue } from './deletion-queues.ts';
import { assetSettings } from './file-deletions.ts';
import { hasUnappliedRemoteChanges } from './change-availability.ts';
import { pendingRowCount } from './status.ts';
import { unresolvedUploadKeys } from '../repository/conflicts.ts';
import { countQuarantineRows } from '../repository/conflict-note-sync.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { FILENAME_CONFLICT_MARKER } from './asset-filenames.ts';
import { OptionalEmitter } from './emitter.ts';
import type { EngineChange } from './change-payload.ts';
import type { SettingsStore } from '../../../platform/settings/api.ts';
import type { PortableAssetOptions } from './portable-assets.ts';
import { syncPreferences } from './preferences-sync.ts';

const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

export interface FileLevelSyncOptions extends WorkspaceSyncOptions, PortableAssetOptions {
  settings?: SettingsStore;
  retainedNoteAssets?: () => ReadonlySet<string>;
  appDataDir?: string;
  tombstones: AsyncWorkspaceTombstones & AsyncBlobTombstones & AsyncAssetTombstones & AsyncTombstoneWriter;
}
export interface FileLevelSyncReport { failed: boolean; warning: string | null }
type Maintenance = Pick<WorkspaceCoordinator, 'enterMaintenanceMode' | 'exitMaintenanceMode'>;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const f32 = Math.fround;
const clamp = (value: number) => Math.min(1, Math.max(0, value));

export class FileLevelProgress {
  private emitter: OptionalEmitter;
  private start: number;
  private end: number;
  constructor(emitter: OptionalEmitter, start: number, end: number) {
    this.emitter = emitter; this.start = f32(start); this.end = f32(end);
  }
  private send(direction: FileSyncDirection, current: number, total: number, percent: number, item: string): void {
    this.emitter.emitForceSync({ operation_id: null, outcome: null, phase: direction === 'Download' ? 'downloading' : 'uploading',
      percent, current, total, current_item: item, speed_bytes_per_sec: null, eta_seconds: null, error: null });
  }
  emit(direction: FileSyncDirection, current: number, total: number, item: string): void {
    total = Math.max(total, 1);
    const fraction = clamp(f32(f32(current) / f32(total)));
    this.send(direction, current, total, f32(this.start + f32(f32(this.end - this.start) * fraction)), item);
  }
  transferCallback(direction: FileSyncDirection, step: number, totalSteps: number, label: string): FileTransferProgress {
    const total = Math.max(totalSteps, 1); let last = 0;
    return (item, done, bytes) => {
      if (!(bytes > 0 && done >= bytes)) {
        const now = Math.max(0, Date.now());
        if (Math.max(0, now - last) < 100) return;
        last = now;
      }
      const inner = bytes > 0 ? clamp(f32(f32(done) / f32(bytes))) : 0;
      const stage = f32(f32(f32(step) + inner) / f32(total));
      const formattedItem = label.startsWith('sync:') ? `${label}::${item}` : `${label}：${item}`;
      this.send(direction, done, bytes, f32(this.start + f32(f32(this.end - this.start) * clamp(stage))), formattedItem);
    };
  }
}

function checkCancellation(options: FileLevelSyncOptions): void {
  if (options.isCancelled?.()) throw new Error('同步已取消');
}

async function exitWorkspace(coordinator: Maintenance, { logger }: FileLevelSyncOptions): Promise<string | null> {
  for (let attempt = 1; ; attempt++) {
    try { coordinator.exitMaintenanceMode(); return null; }
    catch (error) {
      if (attempt < 3) await sleep(50 * attempt);
      else {
        logger.error(`[data_governance] 退出工作区维护模式连续失败，工作区保持只读以避免写入内存池丢失: ${message(error)}`);
        return message(error);
      }
    }
  }
}

export type PublishFileDeletionsStatus = 'completed' | 'deferred_before_write' | 'failed';
export interface PublishFileDeletionsOutcome {
  readonly status: PublishFileDeletionsStatus;
  readonly warning: string | null;
}

class DeletionPreflightDeferred extends Error {}

export async function publishFileDeletions(
  cloud: CloudStorage, options: FileLevelSyncOptions, coordinator: Maintenance | null,
  direction: 'Upload' | 'Bidirectional', skipped: number,
): Promise<string | null> {
  return (await publishFileDeletionsWithOutcome(cloud, options, coordinator, direction, skipped)).warning;
}

/** Retire old contents only after publishing the record shards and manifest.
 * A failure can follow a committed batch. Only a clean deferral allows downloads. */
export async function publishFileDeletionsWithOutcome(
  cloud: CloudStorage, options: FileLevelSyncOptions, coordinator: Maintenance | null,
  direction: 'Upload' | 'Bidirectional', skipped: number,
): Promise<PublishFileDeletionsOutcome> {
  const { localStorage: local, logger } = options;
  const active = local.locations.activeDir;
  let checkedRemote = direction === 'Bidirectional';
  const beforePublish = async (db: SqlExecutor, name: 'vfs' | 'chat_v2', queued: readonly QueuedDeletion[]) => {
    if (!checkedRemote) {
      if (await hasUnappliedRemoteChanges(cloud, options, options.openState())) {
        throw new DeletionPreflightDeferred('云端仍有未接收的变更，请先双向同步');
      }
      checkedRemote = true;
    }
    if (name === 'chat_v2') await checkWorkspaceDeletions(cloud, queued, options);
    // The user can keep editing while files transfer. Check the live database,
    // including conflicts retained from an earlier session, after network I/O.
    if (skipped || unresolvedUploadKeys(db).size || countQuarantineRows(db) || pendingRowCount(db, name)) {
      throw new DeletionPreflightDeferred('请处理待上传、冲突或隔离中的记录后再次同步');
    }
    checkCancellation(options);
  };
  // Local cancellations also remove queue rows and change the journal.
  let enteredDeleteWrite = false;
  const enterDeleteWrite = () => { enteredDeleteWrite = true; };
  const guarded = { ...options, beforePublish, enterDeleteWrite };
  try {
    checkCancellation(options);
    const assetOptions = assetSettings(guarded);
    const drain = async (kind: 'blob' | 'asset' | 'workspace', preflightOnly = false) => {
      checkCancellation(options);
      const count = await drainDeletionQueue(local, cloud, kind, {
        ...(kind === 'asset' ? assetOptions : guarded), preflightOnly,
      });
      checkCancellation(options);
      return count;
    };
    // Check all participating queues before changing even the local journal.
    // Read and guard each batch again when draining it, after any network I/O.
    await drain('blob', true);
    await drain('asset', true);
    if (coordinator) await drain('workspace', true);
    if (await drain('blob')) {
      const applied = await applyBlobDeletions(cloud, join(active, 'vfs_blobs'), 'Upload', options);
      applied.acknowledge();
    }
    if (await drain('asset')) {
      const applied = await applyAssetDeletions(cloud, active, options.appDataDir ?? active, 'Upload', assetOptions);
      if (applied.missingReferences.length) throw new Error(applied.missingReferences.join('；'));
      applied.acknowledge();
    }
    if (coordinator && await drain('workspace')) {
      enterDeleteWrite();
      await coordinator.enterMaintenanceMode();
      let failure: string | null = null;
      try {
        checkCancellation(options);
        const applied = await applyWorkspaceDeletions(cloud, active, 'Upload', options);
        applied.acknowledge();
      } catch (error) { failure = message(error); }
      finally {
        const exit = await exitWorkspace(coordinator, options);
        if (exit !== null) failure = failure === null ? exit : `${failure}；${exit}`;
      }
      if (failure !== null) throw new Error(failure);
    }
    checkCancellation(options);
    return { status: 'completed', warning: null };
  } catch (error) {
    if (options.isCancelled?.() || /同步已取消/.test(message(error))) throw new Error('同步已取消');
    const detail = `记录已上传，文件删除尚未完成：${message(error)}`;
    logger.warn(`[data_governance] ${detail}`);
    checkCancellation(options);
    const deferred = !enteredDeleteWrite && error instanceof DeletionPreflightDeferred;
    return { status: deferred ? 'deferred_before_write' : 'failed', warning: detail };
  }
}

export async function runFileLevelSync(
  cloud: CloudStorage, active: string, direction: FileSyncDirection, options: FileLevelSyncOptions,
  coordinator: Maintenance | null, progress?: FileLevelProgress | null, publishing: readonly EngineChange[] = [],
): Promise<FileLevelSyncReport> {
  checkCancellation(options);
  const report: FileLevelSyncReport = { failed: false, warning: null }, { logger } = options;
  const isCancelError = (error: unknown) => Boolean(options.isCancelled?.()) || /同步已取消/.test(message(error));
  const append = (text: string) => { report.failed = true; report.warning = report.warning ? `${report.warning}；${text}` : text; };
  const rateLimited = () => report.warning !== null && isCloudRateLimited(report.warning);
  const transfer = (step: number) => progress?.transferCallback(direction, step, 3, 'sync:fileSync.transfer');
  // The mobile profile has no Agent Workspace service. Leave desktop workspace files and their tombstones to a host that owns them.
  if (!options.mobile || coordinator !== null) {
    progress?.emit(direction, 0, 3, 'sync:fileSync.workspace');
    let entered = false;
    try {
      if (coordinator === null) throw new Error('WorkspaceCoordinator 尚未初始化，无法取得一致性屏障');
      try { await coordinator.enterMaintenanceMode(); }
      catch (error) { throw new Error(`进入工作区维护模式失败: ${message(error)}`); }
      entered = true;
    } catch (error) {
      const detail = `工作区数据库同步已跳过: ${message(error)}`;
      logger.warn(`[data_governance] ${detail}`); append(detail);
    }
    if (entered) {
      let exit: string | null;
      try {
        checkCancellation(options);
        try { await syncWorkspaceDatabases(cloud, active, direction, options, transfer(0), publishing); }
        catch (error) { if (isCancelError(error)) throw new Error('同步已取消'); const detail = `工作区数据库同步失败: ${message(error)}`; logger.warn(`[data_governance] ${detail}`); append(detail); }
      } finally {
        exit = await exitWorkspace(coordinator!, options);
      }
      checkCancellation(options);
      if (exit !== null) { append(exit); if (direction !== 'Download') return report; }
    }
  }
  checkCancellation(options);
  if (rateLimited()) return report;
  progress?.emit(direction, 1, 3, 'sync:fileSync.blob');
  try {
    const result = await syncBlobsWithTombstones(cloud, join(active, 'vfs_blobs'), direction, options, transfer(1), publishing);
    if (result.upload_failures.length || result.download_failures.length) {
      const detail = `附件同步部分失败：${result.upload_failures.length} 个上传失败，${result.download_failures.length} 个下载失败`;
      logger.warn(`[data_governance] VFS blob 部分失败: ${detail}`); append(detail);
    }
  } catch (error) {
    if (isUnconfirmedPublication(message(error))) throw error;
    if (isCancelError(error)) throw new Error('同步已取消');
    const detail = `附件同步失败: ${message(error)}`;
    logger.error(`[data_governance] ${detail}`); append(detail);
  }
  checkCancellation(options);
  if (rateLimited()) return report;
  progress?.emit(direction, 2, 3, 'sync:fileSync.assets');
  try {
    // Rust intentionally maps legacy app_data asset keys to the active slot.
    if (options.settings) await syncPreferences(cloud, options.settings, options.deviceId, direction, options.codec);
    checkCancellation(options);
    const assetOptions = assetSettings(options);
    const result = await syncAssetsWithTombstones(cloud, active, options.appDataDir ?? active, direction, assetOptions, transfer(2));
    if (result.upload_failures.length || result.download_failures.length) {
      let detail = `资产目录同步部分失败：${result.upload_failures.length} 个上传失败，${result.download_failures.length} 个下载失败`;
      const conflict = [...result.upload_failures, ...result.download_failures].find(text => text.includes(FILENAME_CONFLICT_MARKER) || text.includes('[E_SYNC_ANKI_MEDIA_CONFLICT]'));
      if (conflict !== undefined) detail += `；${conflict}`;
      logger.warn(`[data_governance] 资产目录部分失败: ${detail}`); append(detail);
    }
  } catch (error) { if (isCancelError(error)) throw new Error('同步已取消'); const detail = `资产目录同步失败: ${message(error)}`; logger.error(`[data_governance] ${detail}`); append(detail); }
  progress?.emit(direction, 3, 3, 'sync:fileSync.complete');
  checkCancellation(options);
  return report;
}
