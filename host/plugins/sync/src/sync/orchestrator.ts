import type { SyncExecutionResponse } from '../../../../../contracts/ipc/generated/L20-sync.ts';
import { CommandError } from '../../../../kernel/api.ts';
import { fromHex } from '../../../../platform/crypto/encoding.ts';
import type { SettingsStore } from '../../../../platform/settings/api.ts';
import type { CoordinatedDatabaseName, StorageService } from '../../../../platform/storage/api.ts';
import { join } from '../../../../platform/util/path.ts';
import { syncGovernance } from '../../../backup/api.ts';
import {
  acquireSyncTargetLease,
  deviceIdShortHash,
  providerKey,
  type AcquireLeaseOptions,
  type CloudStorage,
  type RuntimeCloudStorageConfig,
  type SyncTargetLeaseGuard,
} from '../../../sync-providers/api.ts';
import { decodeUtf8Strict, encodeUtf8 } from '../../../../platform/util/portable.ts';
import { countQuarantineRows } from '../../repository/conflict-note-sync.ts';
import { pendingOwnerDecisionCount } from '../../repository/apply-quarantine.ts';
import { checkPendingFilePurges, filePurgeHistoryIndex, isFilePurge, stageOverlappingFilePurge } from '../../repository/file-purge-conflict.ts';
import { concurrentReviews, isReviewRow, reviewHistoryIndex, stageReviewConflicts } from '../../repository/review-conflicts.ts';
import { assertNoPendingCascadeEdit } from '../../repository/cascade-guard.ts';
import { reconcileAgreedCascades, stageCascadeDecision, stageRemoteCascade } from '../../repository/cascade-decisions.ts';
import { cascadeHistory, unsafeCascade, withoutRestoredTrash } from '../../repository/cascade-history.ts';
import { cascadeDatabase, pendingItemRemovals, softCascade } from '../../repository/cascade-members.ts';
import { restoredChatHistory } from '../../repository/chat-restoration.ts';
import { inferDatabaseFromTable } from '../../repository/apply-databases.ts';
import { validateSyncRegistryDrift } from '../../repository/registry-preflight.ts';
import { clearSyncCancelSlot, installSyncCancelSlot } from '../cancellation.ts';
import { assertNotInMaintenance } from '../cloud-runtime.ts';
import { collectFullSnapshotChanges, collectSyncChanges, retireExcludedPending, retireObsoleteWrites, type PendingRetirement } from '../collect-sync-changes.ts';
import { separatePendingApkgMedia } from '../anki-media.ts';
import type { SyncContext } from '../dependencies.ts';
import type { EngineChange } from '../change-payload.ts';
import { readFullHistory } from '../missing-records.ts';
import { checkUploadAgainstUnseenChanges } from '../download-changes.ts';
import { retainedNoteAssetKeys } from '../note-assets.ts';
import type { PairingSettings } from '../device-pairing.ts';
import {
  OptionalEmitter,
  SyncProgressEmitter,
  clearStatusSink,
  reportSyncStatus,
  setStatusSink,
} from '../emitter.ts';
import type { SyncExecutionResult } from '../execute-download.ts';
import { fs } from '../local-runtime.ts';
import { checkedUploadManifests } from '../manifest-upload.ts';
import { deviceManifestKey } from '../remote-manifest.ts';
import { hasUploadReceipts, resumeRecordUpload } from '../upload-recovery.ts';
import type { MergeStrategy, SyncManifest } from '../merge.ts';
import { assertSupplementTarget, confirmedMissingRecords, takeSupplementPreview } from '../missing-records.ts';
import { inspectRecordRoot, requireEmptyRecordRoot } from '../record-root.ts';
import { checkPendingTarget, checkUnconfirmedUpload } from './pending-target.ts';
import { createPayloadCodec, type FilePayloadCodec } from '../payload.ts';
import { executePlainSync } from '../record-plain.ts';
import {
  executeBidirectionalWithProgress,
  executeDownloadWithProgress,
  type SyncPassOptions,
} from '../record-progress.ts';
import { executeUploadWithProgress } from '../record-upload-progress.ts';
import { validateRemoteFormat } from '../remote-format.ts';
import { assembleSyncCommandPorts, type LocalSyncCommandPorts } from '../sync-command-needs.ts';
import { collectLocalManifest } from '../transfer-commands.ts';
import { configEncryptionPassword, enforceRecordUploadEncryptionPolicy } from '../upload-policy.ts';
import { SyncV5RuntimeCoordinator, storageWithV5Ranges } from '../v5-runtime-bridge.ts';
import type { FileSyncDirection } from '../workspace-sync.ts';

export const LAST_SYNC_AT_SETTING_KEY = 'data_governance.last_sync_at';
export const FULL_SNAPSHOT_PUSH_SETTING_KEY = 'data_governance.pending_full_snapshot_push';

const notConfigured = 'Cloud storage is not configured. Save a cloud config in Settings first.';
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function toStringCommandError(error: unknown, detail: string): CommandError {
  return error instanceof CommandError && typeof error.value === 'string' && error.value === detail
    ? error
    : new CommandError(detail);
}

function countUnresolvedQuarantine(localStorage: StorageService): { count: number; waiting: number } {
  const dbNames: readonly CoordinatedDatabaseName[] = ['vfs', 'llm_usage', 'chat_v2', 'mistakes'];
  let count = 0;
  let waiting = 0;
  for (const name of dbNames) {
    const path = localStorage.pathOf(name);
    if (!fs.existsSync(path)) continue;
    let db;
    try {
      db = localStorage.openFile(path, { profile: 'plain' });
    } catch (_err) {
      continue;
    }
    try {
      const rows = countQuarantineRows(db);
      count += rows;
      if (rows) waiting += pendingOwnerDecisionCount(db);
    } catch (_err) {
      void _err;
    } finally {
      localStorage.close(db);
    }
  }
  return { count, waiting };
}

function appendQuarantineVisibilityWarning(result: SyncExecutionResult, quarantineCount: number): void {
  if (quarantineCount <= 0) return;
  const notice = `同步部分完成：${quarantineCount} 条变更应用失败（详见隔离区）`;
  if (!result.error_message) {
    result.error_message = notice;
  } else if (!result.error_message.includes('隔离区')) {
    result.error_message = `${result.error_message}；${notice}`;
  }
}

// A successful transfer may still leave local records awaiting a decision.
function reportHeldUploads(result: SyncExecutionResult, count: number): boolean {
  if (!count) return result.success;
  const warning = `有 ${count} 条本地记录因同步冲突尚未上传。请处理冲突后再次同步。`;
  result.error_message = result.error_message ? `${result.error_message}；${warning}` : warning;
  return false;
}

function reportChatRestoration(result: SyncExecutionResult, mode: SyncPassOptions['chatRestoration']) {
  if (!mode || mode === 'grouped') return;
  const warning = mode === 'pending'
    ? '[E_SYNC_CHAT_RESTORE_PENDING] 还原的会话尚未上传。请恢复连接后再次同步。'
    : '[E_SYNC_CHAT_RESTORE_HISTORY_UNAVAILABLE] 云端历史不完整，未附加还原会话的旧消息与附件。请在原设备创建完整备份并核对各端内容。';
  result.error_message = result.error_message ? `${result.error_message}；${warning}` : warning;
  result.success = false;
}

/** Older QR setup persisted a request without a target. It can never
 * authorize a full push, including after an account switch or a restart. */
function clearLegacyPairingRequest(ctx: SyncContext): void {
  try {
    const settings = ctx.reflect?.get?.('settings') as SettingsStore | undefined;
    if (settings?.get?.(FULL_SNAPSHOT_PUSH_SETTING_KEY)) settings.delete(FULL_SNAPSHOT_PUSH_SETTING_KEY);
  } catch (error) {
    ctx.logger('sync').warn(`[sync] 清理已停用的配对标记失败: ${message(error)}`);
  }
}

function reconcileCascadeActions(storage: StorageService, changes: readonly EngineChange[]) {
  const rebuild = new Set<string>();
  for (const name of ['chat_v2', 'vfs', 'mistakes'] as const) {
    if (!fs.existsSync(storage.pathOf(name))) continue;
    const owners = reconcileAgreedCascades(storage.database(name), changes.filter(row =>
      (row.database_name ?? inferDatabaseFromTable(row.table_name)) === name));
    for (const key of owners) rebuild.add(key);
  }
  return rebuild;
}

async function reconcileEmptyPull(
  ctx: SyncContext, storage: CloudStorage, options: SyncPassOptions, local: SyncManifest, merge: MergeStrategy,
  result: SyncExecutionResult,
) {
  if (!result.success || result.direction === 'Upload' || result.changes_downloaded) return;
  const rebuild = reconcileCascadeActions(ctx.storage, []);
  if (!rebuild.size) return;
  const staged = await applyWithReviewConflicts(ctx, storage, options, local, [], merge, new Set(), rebuild);
  result.conflicts_detected += staged.total_conflicts;
}

/** Both types of deletion conflicts can require data outside the incremental
 * cursor. Under the target lease, verify the published history at most once
 * before applying either set of changes. */
async function applyWithReviewConflicts(
  ctx: SyncContext, storage: CloudStorage, options: SyncPassOptions, local: SyncManifest,
  changes: readonly EngineChange[], selected: MergeStrategy, deferred: Set<string>,
  requested?: ReadonlySet<string>,
) {
  await checkUnconfirmedUpload(storage, options);
  const defer = selected === 'KeepLatest' || selected === 'Manual';
  let conflicts = 0;
  changes = withoutRestoredTrash(changes);
  await separatePendingApkgMedia(storage, options, changes);
  const rebuild = requested ?? reconcileCascadeActions(ctx.storage, changes);
  const items = changes.some(row => row.table_name === 'todo_items' && (row.hard_delete || softCascade(row.table_name, row.data)))
    ? pendingItemRemovals(ctx.storage.database('vfs'), changes) : undefined;
  for (const root of changes) {
    if (root.table_name === 'todo_items' && !items?.has(root.record_id)) continue;
    const name = cascadeDatabase(root.table_name);
    if (!name || (root.database_name ?? name) !== name || (root.operation !== 'Delete' && !softCascade(root.table_name, root.data))) continue;
    const filtered = stageCascadeDecision(ctx.storage.database(name), options.deviceId, changes, root, deferred);
    if (filtered) {
      changes = filtered;
      conflicts += 2;
    }
  }
  // Row policies cannot choose consistently between a parent purge and
  // another writer's new review chain. Keep this decision at card level.
  const db = changes.some(isReviewRow) ? ctx.storage.database('mistakes') : undefined;
  // A task purge would remove even a card staged for manual review.
  // Stop before staging a choice that cannot survive its owning task.
  const tasks = changes.filter(row => row.table_name === 'document_tasks');
  if (tasks.length && db) assertNoPendingCascadeEdit(db, tasks);
  const reviews = db && concurrentReviews(db, changes);
  const cards = reviews && (reviews.purged.size || reviews.active.size) ? reviewHistoryIndex(reviews.purged) : undefined;
  const vfs = changes.some(row => (row.database_name ?? 'vfs') === 'vfs'
    && ['files', 'resources', 'folder_items', 'vfs_space_mounts'].includes(row.table_name)) ? ctx.storage.database('vfs') : undefined;
  if (vfs) checkPendingFilePurges(vfs, changes);
  const files = vfs && changes.some(isFilePurge) ? filePurgeHistoryIndex(vfs, changes) : undefined;
  const histories = (['chat_v2', 'vfs', 'mistakes'] as const).flatMap(name => {
    const group = changes.filter(row => (row.database_name ?? inferDatabaseFromTable(row.table_name)) === name);
    const history = (group.length || rebuild.size) && cascadeHistory(ctx.storage.database(name), name, group, rebuild);
    return history ? [history] : [];
  });
  try {
    if (reviews?.purged.size || files || histories.length) {
      await readFullHistory(ctx, storage, local,
        { ...options, isCancelled: () => ctx.syncProvider.isSyncCancelled() },
        { observe(row, acknowledged) {
          cards?.observe(row);
          for (const history of histories) history.observe(row);
          // Restore the owner as last seen here. A later edit in the same
          // download must go through ordinary apply after the decision.
          if (acknowledged) files?.observe(row);
        } }, 'pending-conflict');
    }
    for (const history of histories) {
      const staged = stageRemoteCascade(history, options.deviceId, changes, deferred);
      changes = staged.changes;
      conflicts += staged.conflicts;
    }
    if (db && cards) {
      const staged = stageReviewConflicts(db, options.deviceId, changes, cards, deferred);
      changes = staged.changes;
      conflicts += staged.conflicts;
    }
  } catch (error) {
    if (ctx.syncProvider.isSyncCancelled()) throw error;
    if (histories.length) throw unsafeCascade();
    const detail = message(error).replace(/^\[E_SYNC_SUPPLEMENT_(?:UNSAFE_HISTORY|NEEDS_SYNC)\] /u, '');
    if (files && !cards) throw new Error('[E_SYNC_FILE_HISTORY_REQUIRED] 无法核实另一份同内容资料的原阅读记录，尚未同步。请先在各设备分别创建完整备份。' + detail);
    throw new Error('[E_SYNC_REVIEW_HISTORY_REQUIRED] 无法核实被删除卡片的完整复习历史，尚未同步。请先在各设备分别创建完整备份。' + detail);
  }
  // Check each destination before committing any part of a package.
  // apply-guard checks again under the database write lock.
  for (const name of ['chat_v2', 'vfs', 'mistakes'] as const) {
    const group = changes.filter(row => (row.database_name ?? inferDatabaseFromTable(row.table_name)) === name);
    if (group.length) assertNoPendingCascadeEdit(ctx.storage.database(name), group);
  }
  if (vfs && files) stageOverlappingFilePurge(vfs, changes, files, options.deviceId);
  const applied = await ctx.sync.applyDownloadedChangesToDatabases(changes, selected, {
    deferConflictingOverwrite: defer,
    ...(files && { retainedFiles: files.files }),
    onDeferredConflict: key => deferred.add(key),
  });
  return { ...applied, total_conflicts: applied.total_conflicts + conflicts };
}

/** A peer can consume a verified shard before its writer publishes a
 * manifest. The cursor only permits recovery to recheck the original
 * shard and local receipt. It never acknowledges a journal entry itself. */
function observedUploadSequence(manifests: ReadonlyMap<string, SyncManifest>, deviceId: string): bigint | null {
  const own = manifests.get(deviceManifestKey(deviceId));
  if (own && (own.device_id !== deviceId || own.status !== 'Complete' || own.superseded_by != null)) return null;
  let observed = BigInt(own?.published_max_seq ?? 0);
  const ids = [deviceId, deviceIdShortHash(deviceId)];
  for (const [key, peer] of manifests) {
    if (!peer.device_id || peer.device_id === deviceId || peer.status !== 'Complete'
        || peer.superseded_by != null || key !== deviceManifestKey(peer.device_id)) continue;
    for (const id of ids) {
      if (!Object.hasOwn(peer.cursors, id)) continue;
      const seq = BigInt(peer.cursors[id]!);
      if (seq > observed) observed = seq;
    }
  }
  return observed;
}

/** Called only while the target lease is held. Initializing an empty record
 * repository is a distinct foreground action, never inferred from a reset
 * baseline or the absence of locally pending changes. */
async function collectOutgoing(
  ctx: SyncContext, storage: CloudStorage, local: SyncManifest, options: SyncPassOptions, emitter: SyncProgressEmitter | null,
  direction: FileSyncDirection, initialize: boolean, checkTarget: () => void,
  retirements: PendingRetirement[], heldKeys: Set<string>,
) {
  let manifests;
  try { manifests = await checkedUploadManifests(storage, local, options); }
  catch (error) { throw new Error(`同步 schema 预检失败: ${message(error)}`); }
  const plan = direction === 'Download' ? { retirements } : { retirements, heldKeys };
  let pending = await collectSyncChanges(options.localStorage, emitter, plan);
  if (await separatePendingApkgMedia(storage, options, pending, checkTarget)) {
    pending = await collectSyncChanges(options.localStorage, null, plan);
  }
  if (direction === 'Download') {
    if (!pending.length || !hasUploadReceipts(options.localStorage, options.deviceId)) return pending;
    // LIST can briefly omit the peer that consumed this shard. Recheck
    // once if the first inventory did not cover all outstanding receipts.
    let checked = 0n;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) manifests = await checkedUploadManifests(storage, local, options);
      const observed = observedUploadSequence(manifests, options.deviceId);
      if (observed === null) return pending;
      if (observed <= checked) continue;
      checked = observed;
      checkTarget();
      const resumed = await resumeRecordUpload(storage, pending, options, observed);
      if (!resumed.recovery.instanceId) continue;
      resumed.recovery.receipts.finish();
      return resumed.rows;
    }
    return pending;
  }
  if (initialize || await inspectRecordRoot(storage, options, manifests) === 'empty') {
    const excludedPending: EngineChange[] = [];
    const rows = await collectFullSnapshotChanges(options.localStorage, emitter,
      { pending, initializeEmpty: initialize, excludedPending });
    if (initialize && !rows.length) {
      throw new Error('[E_SYNC_INITIALIZE_EMPTY_REFUSED] 本机没有可用于初始化的学习记录。');
    }
    const incremental = new Set(pending);
    if (!initialize && rows.some(change => !incremental.has(change))) {
      throw new Error('[E_SYNC_INITIALIZE_EMPTY_REQUIRED] 云端还没有学习记录。普通同步会遗漏本机已有记录，请选择“初始化空云端”。');
    }
    if (initialize || excludedPending.length) {
      await requireEmptyRecordRoot(storage, options);
      checkTarget();
      retireExcludedPending(options.localStorage, excludedPending, rows);
    }
    return rows;
  }
  if (pending.some(row => row.table_name === 'chat_v2_sessions' && row.operation === 'Update')) {
    const history = restoredChatHistory(ctx.storage.database('chat_v2'), pending);
    if (history) options.chatRestoration = 'grouped';
    if (history?.needsHistory) {
      try {
        await readFullHistory(ctx, storage, local, { ...options, isCancelled: () => ctx.syncProvider.isSyncCancelled() },
          history, 'pending-conflict');
        options.assertLeaseHealthy?.();
        checkTarget();
        pending = pending.concat(history.queue());
      } catch (error) {
        if (ctx.syncProvider.isSyncCancelled()) throw error;
        if (message(error).startsWith('[E_SYNC_SUPPLEMENT_UNSAFE_HISTORY]')) {
          // An old archive or checkpoint can never prove the absence of
          // deletions. Preserve the existing incremental update semantics.
          options.chatRestoration = 'history_unavailable';
        } else {
          // Keep the actual restore UPDATE pending after transient failures.
          // Unrelated rows may still be published in this pass.
          pending = pending.filter(row => !history.related(row));
          options.chatRestoration = 'pending';
        }
        options.logger.warn(`[sync] 无法确认会话历史，未附加原消息：${message(error)}`);
      }
    }
  }
  if (direction === 'Upload' && pending.length) {
    await checkUploadAgainstUnseenChanges(storage, options, options.openState(), options.compression, manifests, pending, options.localStorage);
  }
  return pending;
}

/** Format negotiation can upgrade a V3 descriptor or publish a lease.
 * Leave remote metadata untouched on a rejected upload preflight. */
async function prepareUploadFormat(storage: CloudStorage, options: SyncPassOptions): Promise<void> {
  try { await validateRemoteFormat(storage, true, options); }
  catch (error) { throw new Error(`同步格式协商失败: ${message(error)}`); }
}

export function persistLastSyncAt(ctx: SyncContext): void {
  try {
    const settings = ctx.reflect?.get?.('settings') as {
      save?: (key: string, value: string) => void;
      set?: (key: string, value: string) => void;
    } | undefined;
    const timestamp = new Date().toISOString();
    if (settings && typeof settings.save === 'function') {
      settings.save(LAST_SYNC_AT_SETTING_KEY, timestamp);
    } else if (settings && typeof settings.set === 'function') {
      settings.set(LAST_SYNC_AT_SETTING_KEY, timestamp);
    }
  } catch (_err) {
    void _err;
  }
}

function leaseHeartbeatError(lease: SyncTargetLeaseGuard | null): Error | null {
  const failure = lease?.heartbeatFailure();
  return failure == null ? null : new Error(`同步租约心跳已失效，已中止本轮远端写入以防盲写云端: ${message(failure)}`);
}

function assertLeaseHeartbeatHealthy(lease: SyncTargetLeaseGuard | null): void {
  const error = leaseHeartbeatError(lease);
  if (error) throw error;
}

function bindLeaseLoss(lease: SyncTargetLeaseGuard, controller: AbortController): void {
  const signal = lease.lossSignal;
  const abort = () => controller.abort(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true, signal: controller.signal });
}

// Check provider calls on both sides of asynchronous I/O. The token also reaches transport retries.
function guardSyncStorage<T extends CloudStorage>(storage: T, assertHealthy: () => void): T {
  return new Proxy(storage, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      switch (property) {
        case 'get': case 'getBounded': case 'getPrefix': case 'getRange':
        case 'getFile': case 'getFileResumable': case 'list': case 'listOutcome':
        case 'stat': case 'exists': case 'verifyRemoteObjectSize':
        case 'put': case 'putFile': case 'putIfAbsent': case 'delete':
          return async (...args: unknown[]) => {
            assertHealthy();
            const result = await Reflect.apply(value, target, args);
            assertHealthy();
            return result;
          };
        default:
          return value.bind(target);
      }
    },
  });
}

const LOCAL_SYNC_LEASE_LOCK_FILE = '.sync-target-lease.lock.json';

interface RuntimeProcessLike {
  pid?: unknown;
  kill?: (pid: number, signal: number) => boolean;
}

function runtimeDesktopProcess(): RuntimeProcessLike | null {
  const candidate = Reflect.get(globalThis, 'process');
  if (candidate === null || typeof candidate !== 'object') return null;
  return candidate as RuntimeProcessLike;
}

function probeDesktopPid(pid: number): 'alive' | 'dead' | 'unknown' {
  if (!Number.isInteger(pid) || pid <= 0) return 'unknown';
  const proc = runtimeDesktopProcess();
  if (proc === null || typeof proc.kill !== 'function') return 'unknown';
  try {
    proc.kill(pid, 0);
    return 'alive';
  } catch (error) {
    const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
    if (code === 'ESRCH') return 'dead';
    if (code === 'EPERM') return 'alive';
    return 'unknown';
  }
}

function readLocalLeaseLock(dataDir: string): { operation_id?: string; pid?: number } | null {
  if (!dataDir) return null;
  const lockPath = join(dataDir, LOCAL_SYNC_LEASE_LOCK_FILE);
  try {
    if (!fs.existsSync(lockPath)) return null;
    const raw = JSON.parse(decodeUtf8Strict(fs.readFileSync(lockPath))) as unknown;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    return {
      ...(typeof record.operation_id === 'string' ? { operation_id: record.operation_id } : {}),
      ...(typeof record.pid === 'number' && Number.isInteger(record.pid) && record.pid > 0 ? { pid: record.pid } : {}),
    };
  } catch {
    return null;
  }
}

function buildSyncLeaseOptions(dataDir: string, mobile: boolean): AcquireLeaseOptions {
  if (mobile) {
    return { reclaimSelfResidual: false };
  }
  const proc = runtimeDesktopProcess();
  const currentPid = proc !== null && typeof proc.pid === 'number' && Number.isInteger(proc.pid) && proc.pid > 0
    ? proc.pid
    : null;
  if (currentPid === null) {
    return { reclaimSelfResidual: false };
  }
  return {
    reclaimSelfResidual: true,
    holderPid: currentPid,
    liveness: {
      currentPid: () => currentPid,
      checkHolderLiveness(lease) {
        const localLock = readLocalLeaseLock(dataDir);
        if (localLock?.pid !== undefined) {
          const lockState = probeDesktopPid(localLock.pid);
          if (localLock.operation_id === lease.operation_id) {
            return lockState;
          }
          if (lockState === 'alive') {
            return 'alive';
          }
        }
        if (lease.holder_pid !== undefined && Number.isInteger(lease.holder_pid) && lease.holder_pid > 0) {
          return probeDesktopPid(lease.holder_pid);
        }
        return 'unknown';
      },
    },
  };
}

function recordLocalLeaseLock(dataDir: string, lease: SyncTargetLeaseGuard | null, mobile: boolean): void {
  if (mobile || lease === null || !dataDir) return;
  const lockPath = join(dataDir, LOCAL_SYNC_LEASE_LOCK_FILE);
  try {
    const payload = encodeUtf8(JSON.stringify({
      operation_id: lease.lease.operation_id,
      holder_device_id: lease.lease.holder_device_id,
      ...(lease.lease.holder_pid === undefined ? {} : { pid: lease.lease.holder_pid }),
    }));
    const fd = fs.openSync(lockPath, 'w');
    try {
      fs.writeSync(fd, payload, 0, payload.byteLength);
    } finally {
      fs.closeSync(fd);
    }
  } catch (_err) {
    void _err;
  }
}

function clearLocalLeaseLock(dataDir: string, lease: SyncTargetLeaseGuard | null, mobile: boolean): void {
  if (mobile || lease === null || !dataDir) return;
  const lockPath = join(dataDir, LOCAL_SYNC_LEASE_LOCK_FILE);
  try {
    const existing = readLocalLeaseLock(dataDir);
    if (existing !== null && existing.operation_id !== undefined && existing.operation_id !== lease.lease.operation_id) {
      return;
    }
    fs.rmSync(lockPath, { force: true });
  } catch (_err) {
    void _err;
  }
}

export function parseSyncDirection(direction: string): FileSyncDirection {
  switch (direction.toLowerCase()) {
    case 'upload': return 'Upload';
    case 'download': return 'Download';
    case 'bidirectional':
    case 'both': return 'Bidirectional';
    default: throw new Error(`无效的同步方向: ${direction}。可选值: upload, download, bidirectional`);
  }
}

export function parseSyncStrategy(strategy: string | null | undefined): MergeStrategy {
  switch (strategy ?? 'keep_latest') {
    case 'keep_local': return 'KeepLocal';
    case 'use_cloud': return 'UseCloud';
    case 'keep_latest': return 'KeepLatest';
    case 'manual': return 'Manual';
    default: throw new Error(`无效的合并策略: ${strategy}。可选值: keep_local, use_cloud, keep_latest, manual`);
  }
}

export async function runSyncV5(
  ctx: SyncContext,
  localPorts: LocalSyncCommandPorts,
  direction: string,
  cloudConfig: RuntimeCloudStorageConfig | null = null,
  signal: AbortSignal | null = null,
): Promise<SyncExecutionResponse> {
  assertNotInMaintenance(ctx);
  const ports = assembleSyncCommandPorts(ctx, localPorts);
  const parsed = parseSyncDirection(direction);
  const permit = ports.limiter.tryAcquire();
  if (!permit) throw new CommandError('另一个数据治理任务（同步/备份/恢复）正在进行中，请稍后再试。');
  const start = performance.now();
  const controller = new AbortController();
  const cancel = () => controller.abort();
  let deviceId = '';
  let lease: SyncTargetLeaseGuard | null = null;
  const target = `cloud_sync/v5/${parsed.toLowerCase()}`;
  try {
    ctx.syncProvider.setCancelToken(controller.signal, () => { lease?.heartbeatFailure(); });
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
    const checkCancelled = () => {
      if (controller.signal.aborted || ctx.syncProvider.isSyncCancelled()) throw new Error('同步已取消');
    };
    checkCancelled();
    const config = cloudConfig ?? await ports.loadHydratedCloudConfig();
    if (!config) throw new Error(notConfigured);
    await syncGovernance(ctx).hydrateCloudConfig(config);
    deviceId = await ctx.paths.deviceId();
    ports.saveSyncAudit({
      direction: parsed,
      recordsAffected: 0,
      target,
      outcome: { kind: 'started' },
      details: { device_id: deviceId, protocol: 'v5' },
    });
    const settings = ctx.reflect.get('settings') as PairingSettings;
    const encodedRoot = await settings.getSecret('cloud_sync.v5_root');
    if (!encodedRoot) throw new Error('V5 repository keys are not configured. Pair this device first.');
    const root = JSON.parse(encodedRoot) as {
      repoId: string;
      kCid: string;
      masterKeys: [number, string][];
      contentEpoch: number;
    };
    const storage = storageWithV5Ranges(await ctx.syncProvider.createStorage(config));
    const appDataDir = ctx.app?.dataDir ?? '';
    lease = await acquireSyncTargetLease(storage, deviceId, buildSyncLeaseOptions(appDataDir, false));
    bindLeaseLoss(lease, controller);
    recordLocalLeaseLock(appDataDir, lease, false);
    checkCancelled();
    const names: CoordinatedDatabaseName[] = ['vfs', 'llm_usage', 'chat_v2', 'mistakes'];
    const databases = new Map(names.map(name => [name, ctx.storage.database(name)]));
    const stateDb = ctx.storage.database('sync_state');
    const runtime = new SyncV5RuntimeCoordinator({
      repoId: root.repoId,
      deviceId,
      stateDb,
      databases,
      storage: guardSyncStorage(storage, () => assertLeaseHeartbeatHealthy(lease)),
      secrets: {
        kCid: fromHex(root.kCid),
        masterKeys: new Map(root.masterKeys.map(([epoch, key]) => [epoch, fromHex(key)])),
      },
      contentEpoch: root.contentEpoch,
    });
    let uploaded = 0;
    let downloaded = 0;
    let skipped = 0;
    let conflicts = 0;
    if (parsed !== 'Download') {
      const changes = await collectSyncChanges(ctx.storage, null, { protocol: 'v5' });
      checkCancelled();
      assertLeaseHeartbeatHealthy(lease);
      const publication = await runtime.publishChangesToV5Cloud(changes, { isolateOversize: true });
      assertLeaseHeartbeatHealthy(lease);
      uploaded = publication.published;
      skipped = publication.quarantinedOversize ?? 0;
    }
    checkCancelled();
    if (parsed !== 'Upload') {
      assertLeaseHeartbeatHealthy(lease);
      const incoming = await runtime.pullAndApplyFromV5Cloud();
      downloaded = incoming.applied;
      conflicts = incoming.conflicts ?? 0;
      skipped += incoming.pendingForeignKeys ?? 0;
    }
    assertLeaseHeartbeatHealthy(lease);
    checkCancelled();
    persistLastSyncAt(ctx);
    const duration = Math.floor(performance.now() - start);
    ports.saveSyncAudit({
      direction: parsed,
      recordsAffected: uploaded + downloaded,
      target,
      outcome: { kind: 'complete', durationMs: duration },
      details: { device_id: deviceId, protocol: 'v5', changes_uploaded: uploaded, changes_downloaded: downloaded,
        conflicts_detected: conflicts, skipped_changes: skipped },
    });
    return {
      success: true,
      direction: parsed.toLowerCase(),
      device_id: deviceId,
      changes_uploaded: uploaded,
      changes_downloaded: downloaded,
      conflicts_detected: conflicts,
      duration_ms: duration,
      error_message: null,
      skipped_changes: skipped,
    };
  } catch (error) {
    const duration = Math.max(0, Math.floor(performance.now() - start));
    const detail = message(leaseHeartbeatError(lease) ?? error);
    ports.saveSyncAudit({
      direction: parsed,
      recordsAffected: 0,
      target,
      outcome: { kind: 'failed', error: detail, durationMs: duration },
      details: { device_id: deviceId, protocol: 'v5' },
    });
    throw toStringCommandError(error, detail);
  } finally {
    signal?.removeEventListener('abort', cancel);
    ctx.syncProvider.clearCancelToken();
    try {
      await lease?.release();
    } catch (error) {
      ctx.logger('sync').warn(`[sync-v5] 释放同步租约失败: ${message(error)}`);
    } finally {
      clearLocalLeaseLock(ctx.app?.dataDir ?? '', lease, false);
    }
    permit.release();
  }
}

export async function runSync(
  ctx: SyncContext,
  localPorts: LocalSyncCommandPorts,
  direction: string,
  cloudConfig: RuntimeCloudStorageConfig | null,
  strategy: string | null,
  signal: AbortSignal | null = null,
  mobile = false,
): Promise<SyncExecutionResponse> {
  const logger = ctx.logger('sync');
  logger.info(`[data_governance] 开始执行同步: direction=${direction}, strategy=${strategy === null ? 'None' : `Some(${JSON.stringify(strategy)})`}`);
  assertNotInMaintenance(ctx);
  const ports = assembleSyncCommandPorts(ctx, localPorts);
  const start = performance.now();
  const initialize = direction.toLowerCase() === 'initialize_empty';
  let parsed: FileSyncDirection;
  let merge: MergeStrategy;
  let config: RuntimeCloudStorageConfig;
  let deviceId = '';
  try {
    parsed = initialize ? 'Upload' : parseSyncDirection(direction);
    merge = parseSyncStrategy(strategy);
  } catch (error) {
    throw new CommandError(message(error));
  }
  try {
    const loaded = cloudConfig ?? await ports.loadHydratedCloudConfig();
    if (loaded === null) throw new Error(notConfigured);
    config = loaded;
    await syncGovernance(ctx).hydrateCloudConfig(config);
    deviceId = await ctx.paths.deviceId();
  } catch (error) {
    const detail = message(error);
    ports.saveSyncAudit({
      direction: parsed,
      recordsAffected: 0,
      target: `cloud_sync/${parsed.toLowerCase()}`,
      outcome: { kind: 'failed', error: detail, durationMs: Math.max(0, Math.floor(performance.now() - start)) },
      details: { device_id: deviceId || null, direction: parsed.toLowerCase(), strategy: strategy ?? 'keep_latest' },
    });
    throw toStringCommandError(error, detail);
  }
  ports.saveSyncAudit({
    direction: parsed,
    recordsAffected: 0,
    target: `cloud_sync/${parsed.toLowerCase()}`,
    outcome: { kind: 'started' },
    details: {
      device_id: deviceId,
      direction,
      strategy: strategy ?? 'keep_latest',
      provider: { webdav: 'WebDav', s3: 'S3', ftp: 'Ftp' }[providerKey(config.provider ?? 'webdav')],
      root: config.root ?? null,
    },
  });
  let permit;
  try {
    permit = ports.limiter.tryAcquire();
  } catch (error) {
    ports.saveSyncAudit({
      direction: parsed,
      recordsAffected: 0,
      target: `cloud_sync/${parsed.toLowerCase()}`,
      outcome: { kind: 'failed', error: message(error), durationMs: Math.floor(performance.now() - start) },
      details: { device_id: deviceId, direction: parsed.toLowerCase(), strategy: strategy ?? 'keep_latest' },
    });
    throw new CommandError(message(error));
  }
  if (permit === null) {
    const busy = '另一个数据治理任务（同步/备份/恢复）正在进行中，请稍后再试。';
    ports.saveSyncAudit({
      direction: parsed,
      recordsAffected: 0,
      target: `cloud_sync/${parsed.toLowerCase()}`,
      outcome: { kind: 'failed', error: busy, durationMs: Math.floor(performance.now() - start) },
      details: { device_id: deviceId, direction: parsed.toLowerCase(), strategy: strategy ?? 'keep_latest' },
    });
    throw new CommandError(busy);
  }
  let codec: FilePayloadCodec | null = null;
  let lease: SyncTargetLeaseGuard | null = null;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  try {
    ctx.syncProvider.setCancelToken(controller.signal, () => { lease?.heartbeatFailure(); });
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
    let storage: CloudStorage;
    try {
      storage = await ctx.syncProvider.createStorage(config);
    } catch (error) {
      throw new Error(`创建云存储失败: ${message(error)}`);
    }
    codec = await createPayloadCodec(ctx.secrets.backup, config.encryptionPassword);
    const deferredConflictKeys = new Set<string>();
    const options: SyncPassOptions = {
      deviceId,
      codec,
      logger,
      localStorage: ctx.storage,
      openState: () => ctx.syncSupport.state,
      settings: ctx.reflect.get('settings') as SyncPassOptions['settings'],
      retainedNoteAssets: () => retainedNoteAssetKeys(ctx),
      appDataDir: ctx.paths.appDataDir,
      mobile,
      compression: ctx.nativeCompression,
      application: {
        apply: (changes, selected) => applyWithReviewConflicts(ctx, storage, options, local, changes, selected, deferredConflictKeys),
        consumeDeferredConflictKeys: () => {
          const copy = new Set(deferredConflictKeys);
          deferredConflictKeys.clear();
          return copy;
        },
      },
      tombstones: ports.tombstones,
      isCancelled: () => ctx.syncProvider.isSyncCancelled(),
    };
    try {
      await validateRemoteFormat(storage, false, options);
    } catch (error) {
      throw new Error(`同步格式协商失败: ${message(error)}`);
    }
    lease = await acquireSyncTargetLease(storage, deviceId, buildSyncLeaseOptions(ctx.app?.dataDir ?? '', mobile));
    bindLeaseLoss(lease, controller);
    recordLocalLeaseLock(ctx.app?.dataDir ?? '', lease, mobile);
    const assertHealthy = () => assertLeaseHeartbeatHealthy(lease);
    options.assertLeaseHealthy = assertHealthy;
    storage = guardSyncStorage(storage, assertHealthy);
    const target = await checkPendingTarget(storage, options);
    if (parsed !== 'Download') {
      if (initialize) await requireEmptyRecordRoot(storage, options);
      await enforceRecordUploadEncryptionPolicy(storage, deviceId, configEncryptionPassword(config), {
        backup: ctx.secrets.backup,
        encryptionMemoryPath: join(ctx.app.dataDir, '.cloud-encrypted-roots.json'),
      });
    }
    validateSyncRegistryDrift(ctx.storage);
    const retirements: PendingRetirement[] = [];
    const heldKeys = new Set<string>();
    const local = collectLocalManifest(ctx.storage, deviceId, false).manifest;
    const enriched = await collectOutgoing(ctx, storage, local, options, null, parsed, initialize, target.check, retirements, heldKeys);
    target.check();
    if (parsed !== 'Download') await prepareUploadFormat(storage, options);
    assertLeaseHeartbeatHealthy(lease);
    const [result, skippedIncoming] = await executePlainSync(storage, enriched, local, parsed, merge, options, ports.workspaceCoordinator, start, initialize);
    assertHealthy();
    await reconcileEmptyPull(ctx, storage, options, local, merge, result);
    const unresolvedQuarantine = parsed !== 'Upload' ? countUnresolvedQuarantine(ctx.storage) : { count: 0, waiting: 0 };
    appendQuarantineVisibilityWarning(result, unresolvedQuarantine.count - unresolvedQuarantine.waiting);
    if (result.success) await target.remember();
    reportChatRestoration(result, options.chatRestoration);
    const complete = reportHeldUploads(result, heldKeys.size);
    const skipped = skippedIncoming + heldKeys.size;
    if (complete && parsed === 'Upload') clearLegacyPairingRequest(ctx);
    if (result.success && parsed !== 'Download') retireObsoleteWrites(ctx.storage, retirements);
    if (complete) persistLastSyncAt(ctx);
    logger.info(
      `[data_governance] 同步完成: direction=${result.direction.toLowerCase()}, uploaded=${result.changes_uploaded}, downloaded=${result.changes_downloaded}, conflicts=${result.conflicts_detected}, skipped=${skipped}, duration=${result.duration_ms}ms`,
    );
    ports.saveSyncAudit({
      direction: result.direction,
      recordsAffected: result.changes_uploaded + result.changes_downloaded,
      target: `cloud_sync/${result.direction.toLowerCase()}`,
      outcome: complete
        ? { kind: 'complete', durationMs: result.duration_ms }
        : { kind: 'failed', error: result.error_message ?? 'sync failed', durationMs: result.duration_ms },
      details: {
        device_id: deviceId,
        direction: result.direction.toLowerCase(),
        strategy: strategy ?? 'keep_latest',
        changes_uploaded: result.changes_uploaded,
        changes_downloaded: result.changes_downloaded,
        conflicts_detected: result.conflicts_detected,
        skipped_changes: skipped,
        quarantined: unresolvedQuarantine.count - unresolvedQuarantine.waiting,
      },
    });
    return { ...result, direction: result.direction.toLowerCase(), device_id: deviceId, skipped_changes: skipped };
  } catch (error) {
    const detail = message(leaseHeartbeatError(lease) ?? error);
    const duration = Math.floor(performance.now() - start);
    ports.saveSyncAudit({
      direction: parsed,
      recordsAffected: 0,
      target: `cloud_sync/${parsed.toLowerCase()}`,
      outcome: { kind: 'failed', error: detail, durationMs: duration },
      details: { device_id: deviceId, direction: parsed.toLowerCase(), strategy: strategy ?? 'keep_latest' },
    });
    throw toStringCommandError(error, detail);
  } finally {
    signal?.removeEventListener('abort', cancel);
    ctx.syncProvider.clearCancelToken();
    if (lease !== null) {
      try {
        await lease.release();
      } catch (error) {
        logger.warn(`[data_governance] 释放同步目标租约失败，将等待 TTL 回收: ${message(error)}`);
      } finally {
        clearLocalLeaseLock(ctx.app?.dataDir ?? '', lease, mobile);
      }
    }
    codec?.dispose();
    permit.release();
  }
}

export async function runSyncWithProgress(
  ctx: SyncContext,
  localPorts: LocalSyncCommandPorts,
  direction: string,
  cloudConfig: RuntimeCloudStorageConfig | null,
  strategy: string | null,
  signal: AbortSignal | null = null,
  mobile = false,
  previewId?: string | null,
): Promise<SyncExecutionResponse> {
  const logger = ctx.logger('sync');
  logger.info(`[data_governance] 开始执行带进度的同步: direction=${direction}, strategy=${strategy === null ? 'None' : `Some(${JSON.stringify(strategy)})`}`);
  assertNotInMaintenance(ctx);
  const ports = assembleSyncCommandPorts(ctx, localPorts);
  const start = performance.now();
  const emitter = new SyncProgressEmitter(ctx.backendEvents, text => logger.error(text));
  let cancelTokenInstalled = false;
  let auditRecorded = false;
  let auditParsed: FileSyncDirection | null = null;
  let auditDeviceId: string | null = null;
  let lease: SyncTargetLeaseGuard | null = null;
  const auditStrategy = strategy ?? 'keep_latest';
  const fail = async (error: unknown): Promise<never> => {
    const leaseError = leaseHeartbeatError(lease);
    const cancelled = !leaseError && cancelTokenInstalled && ctx.syncProvider.isSyncCancelled();
    const detail = cancelled ? '同步已取消' : message(leaseError ?? error);
    await emitter.emitFailed(detail);
    if (!auditRecorded && auditParsed !== null) {
      auditRecorded = true;
      const durationMs = Math.max(0, Math.floor(performance.now() - start));
      ports.saveSyncAudit({
        direction: auditParsed,
        recordsAffected: 0,
        target: `cloud_sync/${auditParsed.toLowerCase()}`,
        outcome: cancelled
          ? { kind: 'cancelled', error: detail, durationMs }
          : { kind: 'failed', error: detail, durationMs },
        details: {
          device_id: auditDeviceId,
          direction: auditParsed.toLowerCase(),
          strategy: auditStrategy,
          with_progress: true,
          cancelled,
        },
      });
    }
    throw toStringCommandError(error, detail);
  };
  const initialize = direction.toLowerCase() === 'initialize_empty';
  const supplement = direction.toLowerCase() === 'upload_missing' ? takeSupplementPreview(ctx, previewId) : null;
  let parsed: FileSyncDirection;
  let merge: MergeStrategy;
  let config: RuntimeCloudStorageConfig;
  let deviceId: string;
  try {
    parsed = initialize || supplement ? 'Upload' : parseSyncDirection(direction);
    merge = parseSyncStrategy(strategy);
    auditParsed = parsed;
    const loaded = cloudConfig ?? await ports.loadHydratedCloudConfig();
    if (loaded === null) throw new Error(notConfigured);
    config = loaded;
    await syncGovernance(ctx).hydrateCloudConfig(config);
    deviceId = await ctx.paths.deviceId();
    auditDeviceId = deviceId;
  } catch (error) {
    return fail(error);
  }
  ports.saveSyncAudit({
    direction: parsed,
    recordsAffected: 0,
    target: `cloud_sync/${parsed.toLowerCase()}`,
    outcome: { kind: 'started' },
    details: {
      device_id: deviceId,
      direction,
      strategy: auditStrategy,
      provider: { webdav: 'WebDav', s3: 'S3', ftp: 'Ftp' }[providerKey(config.provider ?? 'webdav')],
      root: config.root ?? null,
      with_progress: true,
    },
  });
  let permit;
  try {
    permit = ports.limiter.tryAcquire();
  } catch (error) {
    return fail(error);
  }
  if (permit === null) return fail(new Error('另一个数据治理任务（同步/备份/恢复）正在进行中，请稍后再试。'));
  const controller = new AbortController();
  const cancel = () => controller.abort();
  let hooks = false;
  let codec: FilePayloadCodec | null = null;
  try {
    await emitter.emitPreparing();
    ctx.syncProvider.setCancelToken(controller.signal, () => { lease?.heartbeatFailure(); });
    cancelTokenInstalled = true;
    installSyncCancelSlot(controller);
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
    ctx.syncProvider.setStatusHook(reportSyncStatus);
    setStatusSink(emitter);
    hooks = true;
    await emitter.emitDetectingChanges();
    let storage: CloudStorage;
    try {
      storage = await ctx.syncProvider.createStorage(config);
    } catch (error) {
      throw new Error(`创建云存储失败: ${message(error)}`);
    }
    if (supplement) await assertSupplementTarget(ctx, config, storage, deviceId, supplement);
    codec = await createPayloadCodec(ctx.secrets.backup, config.encryptionPassword);
    const deferredConflictKeys = new Set<string>();
    const options: SyncPassOptions = {
      deviceId,
      codec,
      logger,
      localStorage: ctx.storage,
      openState: () => ctx.syncSupport.state,
      settings: ctx.reflect.get('settings') as SyncPassOptions['settings'],
      retainedNoteAssets: () => retainedNoteAssetKeys(ctx),
      appDataDir: ctx.paths.appDataDir,
      mobile,
      compression: ctx.nativeCompression,
      application: {
        apply: (changes, selected) => applyWithReviewConflicts(ctx, storage, options, local, changes, selected, deferredConflictKeys),
        consumeDeferredConflictKeys: () => {
          const copy = new Set(deferredConflictKeys);
          deferredConflictKeys.clear();
          return copy;
        },
      },
      tombstones: ports.tombstones,
      isCancelled: () => ctx.syncProvider.isSyncCancelled(),
    };
    try {
      await validateRemoteFormat(storage, false, options);
    } catch (error) {
      throw new Error(`同步格式协商失败: ${message(error)}`);
    }
    lease = await acquireSyncTargetLease(storage, deviceId, buildSyncLeaseOptions(ctx.app?.dataDir ?? '', mobile));
    bindLeaseLoss(lease, controller);
    recordLocalLeaseLock(ctx.app?.dataDir ?? '', lease, mobile);
    const assertHealthy = () => assertLeaseHeartbeatHealthy(lease);
    options.assertLeaseHealthy = assertHealthy;
    storage = guardSyncStorage(storage, assertHealthy);
    const target = await checkPendingTarget(storage, options);
    if (parsed !== 'Download') {
      if (initialize) await requireEmptyRecordRoot(storage, options);
      await enforceRecordUploadEncryptionPolicy(storage, deviceId, configEncryptionPassword(config), {
        backup: ctx.secrets.backup,
        encryptionMemoryPath: join(ctx.app.dataDir, '.cloud-encrypted-roots.json'),
      });
    }
    validateSyncRegistryDrift(ctx.storage);
    const retirements: PendingRetirement[] = [];
    const heldKeys = new Set<string>();
    const local = collectLocalManifest(ctx.storage, deviceId, false).manifest;
    const enriched = supplement
      ? await confirmedMissingRecords(ctx, storage, local, options, supplement)
      : await collectOutgoing(ctx, storage, local, options, emitter, parsed, initialize, target.check, retirements, heldKeys);
    target.check();
    if (parsed !== 'Download') await prepareUploadFormat(storage, options);
    assertLeaseHeartbeatHealthy(lease);
    const optional = new OptionalEmitter(emitter);
    let result: SyncExecutionResult;
    let skipped: number;
    try {
      if (parsed === 'Upload') {
        [result, skipped] = await executeUploadWithProgress(storage, enriched, local, options, ports.workspaceCoordinator, optional,
          supplement ? 'supplement' : initialize ? 'initialize' : 'incremental');
      } else if (parsed === 'Download') {
        [result, skipped] = await executeDownloadWithProgress(storage, local, merge, options, ports.workspaceCoordinator, optional);
      } else {
        [result, skipped] = await executeBidirectionalWithProgress(
          storage,
          enriched,
          { total_count: enriched.length, entries: enriched.map(change => ({ id: change.change_log_id ?? 0 })) },
          local,
          merge,
          options,
          ports.workspaceCoordinator,
          optional,
        );
      }
      options.assertLeaseHealthy?.();
    } catch (error) {
      const leaseError = leaseHeartbeatError(lease);
      const cancelled = !leaseError && ctx.syncProvider.isSyncCancelled();
      const detail = cancelled ? '同步已取消' : message(leaseError ?? error);
      const durationMs = Math.max(0, Math.floor(performance.now() - start));
      await emitter.emitFailed(detail);
      logger.error(`[data_governance] 带进度同步失败: ${detail}`);
      auditRecorded = true;
      ports.saveSyncAudit({
        direction: parsed,
        recordsAffected: 0,
        target: `cloud_sync/${parsed.toLowerCase()}`,
        outcome: cancelled
          ? { kind: 'cancelled', error: detail, durationMs }
          : { kind: 'failed', error: detail, durationMs },
        details: { device_id: deviceId, direction: parsed.toLowerCase(), strategy: auditStrategy, with_progress: true, cancelled },
      });
      return {
        success: false,
        direction: parsed.toLowerCase(),
        changes_uploaded: 0,
        changes_downloaded: 0,
        conflicts_detected: 0,
        duration_ms: durationMs,
        device_id: deviceId,
        error_message: detail,
        skipped_changes: 0,
      };
    }
    await reconcileEmptyPull(ctx, storage, options, local, merge, result);
    const unresolvedQuarantine = parsed !== 'Upload' ? countUnresolvedQuarantine(ctx.storage) : { count: 0, waiting: 0 };
    appendQuarantineVisibilityWarning(result, unresolvedQuarantine.count - unresolvedQuarantine.waiting);
    if (result.success) await target.remember();
    reportChatRestoration(result, options.chatRestoration);
    if (result.success && parsed !== 'Download') retireObsoleteWrites(ctx.storage, retirements);
    const complete = reportHeldUploads(result, heldKeys.size);
    skipped += heldKeys.size;
    if (complete && parsed === 'Upload') clearLegacyPairingRequest(ctx);
    if (complete) persistLastSyncAt(ctx);
    if (complete && result.error_message === null) {
      await emitter.emitCompleted();
    } else {
      await emitter.emitPartial(result.error_message ?? '同步未完全成功：部分步骤失败或有变更被跳过，请检查同步详情。');
    }
    logger.info(
      `[data_governance] 带进度同步完成: direction=${result.direction.toLowerCase()}, uploaded=${result.changes_uploaded}, downloaded=${result.changes_downloaded}, conflicts=${result.conflicts_detected}, skipped=${skipped}, duration=${result.duration_ms}ms`,
    );
    auditRecorded = true;
    ports.saveSyncAudit({
      direction: result.direction,
      recordsAffected: result.changes_uploaded + result.changes_downloaded,
      target: `cloud_sync/${result.direction.toLowerCase()}`,
      outcome: complete
        ? { kind: 'complete', durationMs: result.duration_ms }
        : { kind: 'failed', error: result.error_message ?? 'sync failed', durationMs: result.duration_ms },
      details: {
        device_id: deviceId,
        direction: result.direction.toLowerCase(),
        strategy: auditStrategy,
        changes_uploaded: result.changes_uploaded,
        changes_downloaded: result.changes_downloaded,
        conflicts_detected: result.conflicts_detected,
        skipped_changes: skipped,
        quarantined: unresolvedQuarantine.count - unresolvedQuarantine.waiting,
        with_progress: true,
      },
    });
    return { ...result, direction: result.direction.toLowerCase(), device_id: deviceId, skipped_changes: skipped };
  } catch (error) {
    if (auditRecorded) throw error;
    // Observe rejection before releasing the lease. Returning a pending fail()
    // here or inside the try leaves it unhandled until the async finally ends.
    return await fail(error);
  } finally {
    signal?.removeEventListener('abort', cancel);
    if (hooks) {
      ctx.syncProvider.clearStatusHook();
      ctx.syncProvider.clearCancelToken();
      clearStatusSink();
      clearSyncCancelSlot(controller);
    } else {
      ctx.syncProvider.clearCancelToken();
    }
    if (lease !== null) {
      try {
        await lease.release();
      } catch (error) {
        logger.warn(`[data_governance] 释放带进度同步目标租约失败，将等待 TTL 回收: ${message(error)}`);
      } finally {
        clearLocalLeaseLock(ctx.app?.dataDir ?? '', lease, mobile);
      }
    }
    codec?.dispose();
    permit.release();
  }
}
