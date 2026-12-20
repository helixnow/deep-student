/** commands_sync.rs:3372-3565. File phase first, then batches of 1000 enriched rows. */
import type { CloudStorage } from '../../sync-providers/api.ts';
import type { WorkspaceCoordinator } from '../../agent-workspace/api.ts';
import type { EngineChange } from './change-payload.ts';
import type { SyncManifest } from './merge.ts';
import type { SyncExecutionResult } from './execute-download.ts';
import type { SyncPassOptions } from './record-progress.ts';
import { OptionalEmitter } from './emitter.ts';
import { publishFileDeletions, runFileLevelSync, FileLevelProgress } from './file-level-sync.ts';
import { uploadEnrichedChanges, type UploadChangesOptions } from './upload-changes.ts';
import { uploadManifest } from './manifest-upload.ts';
import { collectLocalManifest } from './transfer-commands.ts';
import { snapshotUploadBatches } from './snapshot-batches.ts';
import { markUploadedChanges, rollbackMarkedChanges, archiveSyncedChangeLogs } from '../repository/sync-pass.ts';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
export async function executeUploadWithProgress(
  storage: CloudStorage, enriched: readonly EngineChange[], local: SyncManifest, options: SyncPassOptions,
  coordinator: Pick<WorkspaceCoordinator, 'enterMaintenanceMode' | 'exitMaintenanceMode'> | null, emitter: OptionalEmitter,
  mode: 'incremental' | 'initialize' | 'supplement' = 'incremental',
): Promise<[SyncExecutionResult, number]> {
  const start = performance.now(), total = enriched.length;
  // The supplement was approved for specific record inserts only. Running
  // the normal file phase here could also propagate unrelated file deletes.
  if (mode !== 'supplement') {
    const report = await runFileLevelSync(storage, options.localStorage.locations.activeDir, 'Upload', options, coordinator, new FileLevelProgress(emitter, 10, 55), enriched);
    if (report.failed) return [{ success: false, direction: 'Upload', changes_uploaded: 0, changes_downloaded: 0, conflicts_detected: 0,
      duration_ms: Math.floor(performance.now() - start), error_message: report.warning }, 0];
  }
  if (total === 0) {
    try { await uploadManifest(storage, local, options, options.openState); }
    catch (error) { throw new Error(`上传清单失败: ${message(error)}`); }
  } else {
    await emitter.emitUploading(0, total, null);
    const target = 1000;
    const batches = mode === 'incremental' && options.chatRestoration !== 'grouped'
      ? null : snapshotUploadBatches(enriched, target);
    const count = batches?.length ?? Math.ceil(total / target);
    // A restored row retains its source time. It is not a new local edit,
    // so never lift updated_at over a later review on another device.
    const uploadOptions: UploadChangesOptions = {
      ...options, reviewUpdatedAt: new Map(), localStorage: mode === 'supplement' ? undefined : options.localStorage,
    };
    for (let index = 0; index < count; index++) {
      options.assertLeaseHealthy?.();
      const f = Math.fround;
      const base = f(60 + f(f(f(index) / f(count)) * 25)), span = f(25 / f(count)); let last = 0;
      const progress = (done: number, bytes: number) => {
        if (!(bytes > 0 && done >= bytes)) { const now = Math.max(0, Date.now()); if (Math.max(0, now - last) < 100) return; last = now; }
        const inner = bytes > 0 ? f(f(done) / f(bytes)) : 0;
        emitter.emitForceSync({ operation_id: null, outcome: null, phase: 'uploading', percent: f(base + f(inner * span)), current: done, total: bytes,
          current_item: `sync:fileSync.uploadBatch::${index + 1}/${count}`, speed_bytes_per_sec: null, eta_seconds: null, error: null });
      };
      const batch = batches?.[index] ?? enriched.slice(index * target, (index + 1) * target);
      try { await uploadEnrichedChanges(storage, batch, uploadOptions, options.openState, options.compression, progress); }
      catch (error) { throw new Error(`上传同步失败（批次 ${index + 1}/${count}）: ${message(error)}`); }
      await new Promise<void>(resolve => { setTimeout(resolve, 0); });
    }
    await emitter.emitUploading(total, total, null);
    const marked = markUploadedChanges(options.localStorage, enriched, false, options.logger);
    try {
      const refreshed = collectLocalManifest(options.localStorage, options.deviceId, false).manifest;
      await uploadManifest(storage, refreshed, options, options.openState);
    }
    catch (error) { rollbackMarkedChanges(options.localStorage, marked, options.logger); throw new Error(`上传清单失败: ${message(error)}`); }
  }
  options.logger.info('[sync] 跳过 v1 UPSERT-only 快照发布：权威 replace/delete-set 协议尚未启用');
  const deletionWarning = mode === 'incremental'
    ? await publishFileDeletions(storage, options, coordinator, 'Upload', 0)
    : null;
  await emitter.emitApplying(total, total, null);
  options.logger.info('[sync] 自动 prune 已禁用：当前快照不具备权威 replace/delete-set 语义');
  archiveSyncedChangeLogs(options.localStorage, 30, options.deviceId, options.logger);
  return [{ success: !deletionWarning, direction: 'Upload', changes_uploaded: total, changes_downloaded: 0, conflicts_detected: 0,
    duration_ms: Math.floor(performance.now() - start), error_message: deletionWarning }, 0];
}
