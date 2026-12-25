/** v2 record progress paths, commands_sync.rs:3569-4017. */
import type { WorkspaceCoordinator } from '../../agent-workspace/api.ts';
import type { CloudStorage } from '../../sync-providers/api.ts';
import type { NativeCompression } from '../../../platform/native/api.ts';
import type { CoordinatedDatabaseName, StorageService } from '../../../platform/storage/api.ts';
import type { ApplyToDatabasesResult } from '../repository/apply-databases.ts';
import { keyOf, qualifySyncKey } from '../repository/apply-shared.ts';
import { logicalRecordId } from '../repository/sqlite-values.ts';
import { changeLogTableExists, getPendingChanges, markSyncedWithTimestamp, pendingChangeLogMaxId } from '../repository/change-log.ts';
import { unresolvedUploadKeyMatches, unresolvedUploadKeys } from '../repository/conflicts.ts';
import { markChangesAcrossDatabases, markUploadedChanges, rollbackMarkedChanges, archiveSyncedChangeLogs, type MarkedChanges } from '../repository/sync-pass.ts';
import { isJsonObject } from '../../../platform/util/lossless-json.ts';
import { fs } from './local-runtime.ts';
import { filterPendingChangesForDatabase } from './change-log.ts';
import type { EngineChange } from './change-payload.ts';
import type { SyncManifest, MergeStrategy } from './merge.ts';
import { collectLocalManifest } from './transfer-commands.ts';
import { detectChangeLogGaps } from './change-availability.ts';
import { changeLogGapDiagnostic } from './change-keys.ts';
import { executeDownload, executeBidirectional, type SyncExecutionResult, type PendingChangeSummary } from './execute-download.ts';
import { commitDownloadProgress, type DownloadChangesResult } from './download-changes.ts';
import { uploadManifest } from './manifest-upload.ts';
import { uploadEnrichedChanges } from './upload-changes.ts';
import { resumeRecordUpload } from './upload-recovery.ts';
import { publishFileDeletionsWithOutcome, runFileLevelSync, FileLevelProgress, type FileLevelSyncOptions } from './file-level-sync.ts';
import { OptionalEmitter } from './emitter.ts';

/** Shared orchestration boundary; the production caller uses ctx.sync's public multi-DB apply. */
export interface SyncDatabaseApplication {
  /** applied_keys encodes Rust (table_name, record_id) as `${table}\u001f${recordId}`. */
  apply(changes: readonly EngineChange[], strategy: MergeStrategy): ApplyToDatabasesResult | Promise<ApplyToDatabasesResult>;
  consumeDeferredConflictKeys?: () => Set<string>;
}
export interface SyncPassOptions extends FileLevelSyncOptions {
  compression: NativeCompression;
  application: SyncDatabaseApplication;
  chatRestoration?: 'grouped' | 'pending' | 'history_unavailable';
}
type Maintenance = Pick<WorkspaceCoordinator, 'enterMaintenanceMode' | 'exitMaintenanceMode'>;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
function append(result: SyncExecutionResult, text: string): void { result.error_message = result.error_message ? `${result.error_message}；${text}` : text; }
export async function enforcePruneGapCheck(storage: CloudStorage, options: SyncPassOptions): Promise<void> {
  let availability;
  try { availability = await detectChangeLogGaps(storage, options, options.openState); }
  catch (error) { throw new Error(`检查云端变更断层失败: ${message(error)}`); }
  if (availability.gaps.length > 0) throw new Error(availability.gaps.map(changeLogGapDiagnostic).join('；'));
}
export function ensureDownloadApplyIsDurable(result: ApplyToDatabasesResult): void {
  if (result.db_errors.length > 0) throw new Error(`下载变更未能持久处理，已保留远端游标等待重试：${result.db_errors.map(([db, error]) => `${db}: ${error}`).join('；')}`);
}
export interface PartitionedUploadCandidates {
  toUpload: EngineChange[];
  supersededByDownload: EngineChange[];
  toMark: EngineChange[];
}

const coordinatedDatabases: readonly CoordinatedDatabaseName[] = ['vfs', 'llm_usage', 'chat_v2', 'mistakes'];
const logKey = (change: EngineChange) => `${change.database_name ?? 'vfs'}\u001f${change.change_log_id}`;

function expandDeferredChangeKeys(
  deferredConflictKeys: ReadonlySet<string>,
  changes: readonly EngineChange[],
): Set<string> {
  const keys = new Set([...deferredConflictKeys].map(normalizeSyncKey));
  const deferredNoteIds = new Set<string>();
  const deferredResourceIds = new Set<string>();
  const disputedQuestions = new Set<string>();
  for (const key of deferredConflictKeys) {
    if (key.startsWith('notes\u001f')) deferredNoteIds.add(key.slice('notes\u001f'.length));
    else if (key.startsWith('resources\u001f')) deferredResourceIds.add(key.slice('resources\u001f'.length));
  }
  for (const change of changes) {
    if (change.table_name === 'answer_submissions' && keys.has(keyOf(change.table_name, change.record_id))
      && isJsonObject(change.data) && typeof change.data.question_id === 'string') {
      disputedQuestions.add(change.data.question_id);
      keys.add(keyOf('questions', change.data.question_id));
    }
    if (change.table_name === 'notes' && isJsonObject(change.data) && typeof change.data.resource_id === 'string'
      && deferredResourceIds.has(change.data.resource_id)) {
      deferredNoteIds.add(change.record_id);
    }
  }
  for (const noteId of deferredNoteIds) {
    keys.add(keyOf('notes', noteId));
    keys.add(keyOf('note_document_formats', noteId));
  }
  for (const change of changes) {
    if (!isJsonObject(change.data)) continue;
    const { note_id, resource_id, question_id } = change.data;
    if (change.table_name === 'review_plans' && typeof question_id === 'string' && disputedQuestions.has(question_id)) {
      keys.add(keyOf(change.table_name, change.record_id));
    }
    if (change.table_name === 'notes' && deferredNoteIds.has(change.record_id) && typeof resource_id === 'string') {
      keys.add(keyOf('resources', resource_id));
    }
    if ((change.table_name === 'note_learning_relations' && typeof resource_id === 'string' && deferredResourceIds.has(resource_id))
      || ((change.table_name === 'note_document_revisions' || change.table_name === 'note_learning_relations')
        && typeof note_id === 'string' && deferredNoteIds.has(note_id))) {
      keys.add(logicalKeyOf(change.table_name, change.record_id));
    }
  }
  return keys;
}

export function partitionUploadCandidatesAfterDownload(
  enriched: readonly EngineChange[],
  appliedKeys: ReadonlySet<string>,
  deferredConflictKeys: ReadonlySet<string>,
  downloadedChanges: readonly EngineChange[] = [],
  local?: StorageService,
): PartitionedUploadCandidates {
  const deferredLogicalKeys = expandDeferredChangeKeys(deferredConflictKeys, [...enriched, ...downloadedChanges]);
  // An overwrite accepted by the download policy can save snapshots without deferring it.
  if (deferredConflictKeys.size > 0 && local && typeof local.pathOf === 'function') {
    const databases = new Set(enriched.map(change => change.database_name ?? 'vfs'));
    for (const name of coordinatedDatabases) {
      if (!databases.has(name)) continue;
      const path = local.pathOf(name);
      if (!path || !fs.existsSync(path)) continue;
      const db = local.openFile(path, { profile: 'plain' });
      try {
        for (const key of unresolvedUploadKeys(db, logicalKeyOf)) deferredLogicalKeys.add(qualifySyncKey(name, key));
      } finally { local.close(db); }
    }
  }
  const appliedLogicalKeys = new Set([...appliedKeys].map(normalizeSyncKey));
  const deferredChangeLogIds = new Set<string>();
  const toUpload: EngineChange[] = [];
  const rawSuperseded: EngineChange[] = [];
  for (const change of enriched) {
    const table = qualifySyncKey(change.database_name, change.table_name);
    const key = logicalKeyOf(table, change.record_id);
    if (unresolvedUploadKeyMatches(deferredLogicalKeys, table, change.record_id)) {
      if (change.change_log_id != null) deferredChangeLogIds.add(logKey(change));
      continue;
    }
    if (appliedLogicalKeys.has(key)) {
      rawSuperseded.push(change);
      continue;
    }
    toUpload.push(change);
  }
  // Enriched note dependencies can share their parent change-log entry.
  const canMark = (change: EngineChange) => change.change_log_id == null || !deferredChangeLogIds.has(logKey(change));
  const supersededByDownload = rawSuperseded.filter(canMark);
  return { toUpload, supersededByDownload, toMark: [...toUpload.filter(canMark), ...supersededByDownload] };
}

function logicalKeyOf(table: string, recordId: string): string {
  return keyOf(table, logicalRecordId(table, recordId));
}

function normalizeSyncKey(key: string): string {
  const sep = key.indexOf('\u001f');
  return sep < 0 ? key : logicalKeyOf(key.slice(0, sep), key.slice(sep + 1));
}

export function filterUploadCandidatesAfterDownload(
  enriched: readonly EngineChange[],
  appliedKeys: ReadonlySet<string>,
  deferredConflictKeys: ReadonlySet<string>,
  downloadedChanges: readonly EngineChange[] = [],
): EngineChange[] {
  return partitionUploadCandidatesAfterDownload(enriched, appliedKeys, deferredConflictKeys, downloadedChanges).toUpload;
}

export function captureDownloadPendingWatermarks(local: StorageService): ReadonlyMap<CoordinatedDatabaseName, bigint> {
  const watermarks = new Map<CoordinatedDatabaseName, bigint>();
  for (const name of coordinatedDatabases) {
    const path = local.pathOf(name);
    if (!fs.existsSync(path)) continue;
    const db = local.openFile(path, { profile: 'plain' });
    try {
      if (!changeLogTableExists(db)) continue;
      const maxId = pendingChangeLogMaxId(db);
      if (maxId !== null) watermarks.set(name, maxId);
    } finally {
      local.close(db);
    }
  }
  return watermarks;
}

/** Mark local pending RowSync `__change_log` entries superseded by applied remote changes (`appliedKeys \ deferredConflictKeys`). */
export function markDownloadSupersededKeys(
  local: StorageService | undefined,
  watermarks: ReadonlyMap<CoordinatedDatabaseName, bigint>,
  appliedKeys: ReadonlySet<string>,
  deferredConflictKeys: ReadonlySet<string>,
  downloadedChanges: readonly EngineChange[] = [],
  logger?: SyncPassOptions['logger'],
): MarkedChanges {
  if (!local || typeof local.pathOf !== 'function' || appliedKeys.size === 0) return new Map();
  const deferredLogicalKeys = expandDeferredChangeKeys(deferredConflictKeys, downloadedChanges);
  const eligibleKeys = new Set([...appliedKeys].map(normalizeSyncKey).filter(key => !deferredLogicalKeys.has(key)));
  if (eligibleKeys.size === 0) return new Map();

  return markChangesAcrossDatabases(local, logger, marked => {
    for (const [name, maxId] of watermarks) {
      const path = local.pathOf(name);
      if (!path || !fs.existsSync(path)) throw new Error(`标记变更失败: 数据库 ${name} 不存在`);
      let db;
      try { db = local.openFile(path, { profile: 'plain' }); }
      catch (error) { throw new Error(`打开数据库 ${name} 失败: ${message(error)}`); }
      try {
        if (!changeLogTableExists(db)) continue;
        const unresolvedKeys = deferredConflictKeys.size > 0 ? unresolvedUploadKeys(db, logicalKeyOf) : deferredLogicalKeys;
        const pending = filterPendingChangesForDatabase(getPendingChanges(db, null, null, maxId), name);
        const ids = pending.entries
          .filter(entry => {
            const key = qualifySyncKey(name, logicalKeyOf(entry.table_name, entry.record_id));
            return eligibleKeys.has(key) && !unresolvedUploadKeyMatches(unresolvedKeys, entry.table_name, entry.record_id);
          })
          .map(entry => entry.id);
        if (ids.length === 0) continue;
        markSyncedWithTimestamp(db, ids);
        marked.set(name, ids);
      } finally {
        local.close(db);
      }
    }
  });
}
export function markApplyFailuresVisible(result: SyncExecutionResult, applied: ApplyToDatabasesResult): void {
  if (applied.total_failed === 0) return;
  result.success = false;
  result.changes_uploaded = 0;
  append(result, applied.db_errors.length === 0
    ? `${applied.total_failed} 条云端变更未能应用，已移入同步隔离区或失败记录。请处理后重试同步。`
    : `${applied.total_failed} 条云端变更未能应用：${applied.db_errors.map(([db, error]) => `${db}: ${error}`).join('；')}。请处理后重试同步。`);
}
function skippedWarning(result: SyncExecutionResult, count: number): void {
  if (count > 0) append(result, `同步已完成，但有 ${count} 条变更因数据不完整被跳过。建议在源设备重新执行完整同步以补全数据。`);
}
export async function commitDownloadProgressIfNeeded(
  storage: CloudStorage, downloaded: DownloadChangesResult, options: SyncPassOptions, markedSuperseded?: MarkedChanges,
): Promise<void> {
  if (!downloaded.needs_manifest_refresh && downloaded.cursor_advancements.size === 0 && downloaded.legacy_processed_keys.length === 0) return;
  try { await commitDownloadProgress(storage, downloaded, options, options.openState); }
  catch (error) {
    if (markedSuperseded) rollbackMarkedChanges(options.localStorage, markedSuperseded, options.logger);
    throw new Error(`提交下载游标失败: ${message(error)}`);
  }
  // The local rows and cursors are durable now. A failed manifest PUT must
  // retry publication without reopening edits that cannot be downloaded again.
  const manifest = collectLocalManifest(options.localStorage, options.deviceId, false).manifest;
  try { await uploadManifest(storage, manifest, options, options.openState, downloaded.instance_id); }
  catch (error) { throw new Error(`上传当前设备清单失败: ${message(error)}`); }
}

/** An interruption after the download cursor commits must not leave an
 * overwritten edit queued for upload. A note and its dependencies can share
 * a log id, so wait until the upload if any part of that id is still outgoing. */
export async function commitBidirectionalDownload(
  storage: CloudStorage, downloaded: DownloadChangesResult, options: SyncPassOptions,
  enriched: readonly EngineChange[], appliedKeys: ReadonlySet<string>,
) {
  const deferred = options.application.consumeDeferredConflictKeys?.() ?? new Set<string>();
  const partition = partitionUploadCandidatesAfterDownload(enriched, appliedKeys, deferred, downloaded.changes, options.localStorage);
  if (partition.supersededByDownload.length === 0) {
    await commitDownloadProgressIfNeeded(storage, downloaded, options);
    return partition;
  }
  const outgoing = new Set(partition.toUpload.map(logKey));
  const superseded = partition.supersededByDownload.filter(change => !outgoing.has(logKey(change)));
  const markedSuperseded = markUploadedChanges(options.localStorage, superseded, false, options.logger);
  await commitDownloadProgressIfNeeded(storage, downloaded, options, markedSuperseded);
  return { ...partition, toMark: partition.toMark.filter(change => outgoing.has(logKey(change))) };
}

export async function executeDownloadWithProgress(
  storage: CloudStorage, local: SyncManifest, strategy: MergeStrategy, options: SyncPassOptions,
  coordinator: Maintenance | null, emitter: OptionalEmitter,
): Promise<[SyncExecutionResult, number]> {
  const watermarks = captureDownloadPendingWatermarks(options.localStorage);
  await enforcePruneGapCheck(storage, options);
  // commands_sync.rs:3646-3656 explicitly disables UPSERT-only snapshot bootstrap.
  await emitter.emitDownloading(0, 0, null);
  let result: SyncExecutionResult, downloaded: DownloadChangesResult;
  try { [result, downloaded] = await executeDownload(storage, local, strategy, options, options.openState, options.compression); }
  catch (error) { throw new Error(`下载同步失败: ${message(error)}`); }
  const total = downloaded.changes.length;
  await emitter.emitDownloading(total, total, null);
  result.conflicts_detected = 0; let skipped = 0; let appliedKeys = new Set<string>();
  if (total > 0) {
    await emitter.emitApplying(0, total, 'sync:fileSync.applyingChanges');
    const applied = await options.application.apply(downloaded.changes, strategy);
    result.conflicts_detected = applied.total_conflicts; skipped = applied.total_incomplete_skipped;
    markApplyFailuresVisible(result, applied); ensureDownloadApplyIsDurable(applied); appliedKeys = applied.applied_keys; skippedWarning(result, skipped);
    await emitter.emitApplying(total, total, null);
  }
  const deferredConflictKeys = options.application.consumeDeferredConflictKeys?.() ?? new Set<string>();
  const markedSuperseded = markDownloadSupersededKeys(options.localStorage, watermarks, appliedKeys, deferredConflictKeys, downloaded.changes, options.logger);
  await commitDownloadProgressIfNeeded(storage, downloaded, options, markedSuperseded);
  if (!result.success) return [result, skipped];
  const report = await runFileLevelSync(storage, options.localStorage.locations.activeDir, 'Download', options, coordinator, new FileLevelProgress(emitter, 85, 100));
  if (report.failed) { result.success = false; if (report.warning !== null) append(result, report.warning); }
  return [result, skipped];
}
export async function finishBidirectionalFileSync(
  storage: CloudStorage, options: SyncPassOptions, coordinator: Maintenance | null,
  result: SyncExecutionResult, skipped: number, progress?: FileLevelProgress,
): Promise<void> {
  const { status, warning } = await publishFileDeletionsWithOutcome(storage, options, coordinator, 'Bidirectional', skipped);
  if (options.isCancelled?.()) throw new Error('同步已取消');
  if (status !== 'completed' || warning !== null) {
    result.success = false;
    if (warning !== null) append(result, warning);
    if (status !== 'deferred_before_write') return;
  }
  const download = await runFileLevelSync(storage, options.localStorage.locations.activeDir, 'Download', options, coordinator, progress);
  if (download.failed) { result.success = false; if (download.warning !== null) append(result, download.warning); }
}

export async function executeBidirectionalWithProgress(
  storage: CloudStorage, enriched: readonly EngineChange[], pending: PendingChangeSummary, local: SyncManifest, strategy: MergeStrategy,
  options: SyncPassOptions, coordinator: Maintenance | null, emitter: OptionalEmitter,
): Promise<[SyncExecutionResult, number]> {
  await enforcePruneGapCheck(storage, options);
  const resumed = await resumeRecordUpload(storage, enriched, options);
  enriched = resumed.rows;
  const { recovery } = resumed;
  let result: SyncExecutionResult, ids: (number | bigint)[], downloaded: DownloadChangesResult;
  try { [result, ids, downloaded] = await executeBidirectional(storage, pending, local, strategy, options, options.openState, options.compression); }
  catch (error) { throw new Error(`双向同步失败: ${message(error)}`); }
  const total = downloaded.changes.length;
  if (total > 0) await emitter.emitDownloading(total, total, null);
  result.conflicts_detected = 0; let skipped = 0, appliedKeys = new Set<string>();
  if (total > 0) {
    await emitter.emitApplying(0, total, 'sync:fileSync.applyingDownloadedChanges');
    const applied = await options.application.apply(downloaded.changes, strategy);
    result.conflicts_detected = applied.total_conflicts; skipped = applied.total_incomplete_skipped;
    markApplyFailuresVisible(result, applied); ensureDownloadApplyIsDurable(applied); appliedKeys = applied.applied_keys; skippedWarning(result, skipped);
    await emitter.emitApplying(total, total, null);
  }
  const { toUpload: filtered, supersededByDownload, toMark } =
    await commitBidirectionalDownload(storage, downloaded, options, enriched, appliedKeys);
  if (!result.success) return [result, skipped];
  if (filtered.length < enriched.length) options.logger.info(`[data_governance] 双向同步: 已从上传列表中剔除 ${enriched.length - filtered.length} 条被下载覆盖或存在未决冲突的记录`);
  result.changes_uploaded = 0;
  const active = options.localStorage.locations.activeDir;
  options = { ...options, deferredPluginManifests: new Set() };
  const upload = await runFileLevelSync(storage, active, 'Upload',
    { ...options, recoverWorkspacePlaceholders: true }, coordinator, new FileLevelProgress(emitter, 60, 70), filtered);
  if (upload.failed) { result.success = false; if (upload.warning !== null) append(result, upload.warning); return [result, skipped]; }
  if (filtered.length > 0 || recovery.retry) {
    if (filtered.length) await emitter.emitUploading(0, filtered.length, null);
    let last = 0;
    const progress = (done: number, bytes: number) => {
      if (!(bytes > 0 && done >= bytes)) { const now = Math.max(0, Date.now()); if (Math.max(0, now - last) < 100) return; last = now; }
      const percent = bytes > 0 ? Math.fround(60 + Math.fround(Math.fround(Math.fround(done) / Math.fround(bytes)) * 25)) : 60;
      emitter.emitForceSync({ operation_id: null, outcome: null, phase: 'uploading', percent, current: done, total: bytes,
        current_item: null, speed_bytes_per_sec: null, eta_seconds: null, error: null });
    };
    try { await uploadEnrichedChanges(storage, filtered, { ...options, recovery }, options.openState, options.compression, progress); }
    catch (error) { throw new Error(`上传变更失败: ${message(error)}`); }
    if (filtered.length) await emitter.emitUploading(filtered.length, filtered.length, null);
    result.changes_uploaded = filtered.length;
  }
  const marked = markUploadedChanges(options.localStorage, toMark, false, options.logger);
  if (supersededByDownload.length > 0) {
    options.logger.info(`[data_governance] 双向同步: 已将 ${supersededByDownload.length} 条被下载覆盖的本地待同步变更标记为已同步`);
  }
  if (ids.length > 0) options.logger.debug(`[data_governance] 双向同步标记变更完成: ${ids.length} 条`);
  try {
    const refreshed = collectLocalManifest(options.localStorage, options.deviceId, false).manifest;
    await uploadManifest(storage, refreshed, options, options.openState, recovery.instanceId);
  }
  catch (error) {
    rollbackMarkedChanges(options.localStorage, marked, options.logger);
    throw new Error(`上传刷新清单失败: ${message(error)}`);
  }
  // mod.rs:3510,3893: authoritative replacement is disabled in the Rust build.
  recovery.receipts.finish();
  options.logger.info('[sync] 跳过 v1 UPSERT-only 快照发布：权威 replace/delete-set 协议尚未启用');
  await finishBidirectionalFileSync(storage, options, coordinator, result, skipped, new FileLevelProgress(emitter, 85, 100));
  if (!result.success) return [result, skipped];
  options.logger.info('[sync] 自动 prune 已禁用：当前快照不具备权威 replace/delete-set 语义');
  archiveSyncedChangeLogs(options.localStorage, 30, options.deviceId, options.logger);
  return [result, skipped];
}
