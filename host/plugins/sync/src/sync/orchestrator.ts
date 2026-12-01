import type { SyncExecutionResponse } from '../../../../../contracts/ipc/generated/L20-sync.ts';
import { CommandError } from '../../../../kernel/api.ts';
import { fromHex } from '../../../../platform/crypto/encoding.ts';
import type { CoordinatedDatabaseName, StorageService } from '../../../../platform/storage/api.ts';
import { join } from '../../../../platform/util/path.ts';
import { syncGovernance } from '../../../backup/api.ts';
import {
  acquireSyncTargetLease,
  providerKey,
  type AcquireLeaseOptions,
  type CloudStorage,
  type RuntimeCloudStorageConfig,
  type SyncTargetLeaseGuard,
} from '../../../sync-providers/api.ts';
import { decodeUtf8Strict, encodeUtf8 } from '../../../../platform/util/portable.ts';
import { countQuarantineRows } from '../../repository/conflict-note-sync.ts';
import { validateSyncRegistryDrift } from '../../repository/registry-preflight.ts';
import { clearSyncCancelSlot, installSyncCancelSlot } from '../cancellation.ts';
import { assertNotInMaintenance } from '../cloud-runtime.ts';
import { collectFullSnapshotChanges, collectSyncChanges } from '../collect-sync-changes.ts';
import type { SyncContext } from '../dependencies.ts';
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
import { validateUploadSchemaCompatibility } from '../manifest-upload.ts';
import type { MergeStrategy } from '../merge.ts';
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

function countUnresolvedQuarantine(localStorage: StorageService): number {
  const dbNames: readonly CoordinatedDatabaseName[] = ['vfs', 'llm_usage', 'chat_v2', 'mistakes'];
  let count = 0;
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
      count += countQuarantineRows(db);
    } catch (_err) {
      void _err;
    } finally {
      localStorage.close(db);
    }
  }
  return count;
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

function pendingFullSnapshotPush(ctx: SyncContext, direction: FileSyncDirection): (() => void) | null {
  if (direction !== 'Upload') return null;
  const settings = ctx.reflect.get('settings') as {
    get?: (key: string) => string | null;
    save?: (key: string, value: string) => void;
    delete?: (key: string) => void;
  } | undefined;
  const raw = settings?.get?.(FULL_SNAPSHOT_PUSH_SETTING_KEY);
  if (!raw || raw.trim() === '' || raw === 'false' || raw === '0') return null;
  return () => {
    if (settings?.get?.(FULL_SNAPSHOT_PUSH_SETTING_KEY) !== raw) return;
    if (typeof settings.delete === 'function') settings.delete(FULL_SNAPSHOT_PUSH_SETTING_KEY);
    else settings.save?.(FULL_SNAPSHOT_PUSH_SETTING_KEY, '');
  };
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
    if (parsed !== 'Download') {
      const changes = await collectSyncChanges(ctx.storage, null);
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
      downloaded = (await runtime.pullAndApplyFromV5Cloud()).applied;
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
      details: { device_id: deviceId, protocol: 'v5', changes_uploaded: uploaded, changes_downloaded: downloaded },
    });
    return {
      success: true,
      direction: parsed.toLowerCase(),
      device_id: deviceId,
      changes_uploaded: uploaded,
      changes_downloaded: downloaded,
      conflicts_detected: 0,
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
  let parsed: FileSyncDirection;
  let merge: MergeStrategy;
  let config: RuntimeCloudStorageConfig;
  let deviceId = '';
  try {
    parsed = parseSyncDirection(direction);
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
    let storage;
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
      appDataDir: ctx.paths.appDataDir,
      mobile,
      compression: ctx.nativeCompression,
      application: {
        apply: (changes, selected) =>
          ctx.sync.applyDownloadedChangesToDatabases(changes, selected, {
            deferConflictingOverwrite: selected === 'KeepLatest' || selected === 'Manual',
            onDeferredConflict: key => deferredConflictKeys.add(key),
          }),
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
    if (parsed !== 'Download') {
      try {
        await validateRemoteFormat(storage, true, options);
      } catch (error) {
        throw new Error(`同步格式协商失败: ${message(error)}`);
      }
      await enforceRecordUploadEncryptionPolicy(storage, deviceId, configEncryptionPassword(config), {
        backup: ctx.secrets.backup,
        encryptionMemoryPath: join(ctx.app.dataDir, '.cloud-encrypted-roots.json'),
      });
    }
    validateSyncRegistryDrift(ctx.storage);
    const local = collectLocalManifest(ctx.storage, deviceId, false).manifest;
    try {
      await validateUploadSchemaCompatibility(storage, local, options);
    } catch (error) {
      throw new Error(`同步 schema 预检失败: ${message(error)}`);
    }
    const completeSnapshotPush = pendingFullSnapshotPush(ctx, parsed);
    const enriched = completeSnapshotPush
      ? await collectFullSnapshotChanges(ctx.storage, null)
      : await collectSyncChanges(ctx.storage, null);
    assertLeaseHeartbeatHealthy(lease);
    const [result, skipped] = await executePlainSync(storage, enriched, local, parsed, merge, options, ports.workspaceCoordinator, start);
    assertHealthy();
    const unresolvedQuarantine = parsed !== 'Upload' ? countUnresolvedQuarantine(ctx.storage) : 0;
    appendQuarantineVisibilityWarning(result, unresolvedQuarantine);
    if (result.success) {
      completeSnapshotPush?.();
      persistLastSyncAt(ctx);
    }
    logger.info(
      `[data_governance] 同步完成: direction=${result.direction.toLowerCase()}, uploaded=${result.changes_uploaded}, downloaded=${result.changes_downloaded}, conflicts=${result.conflicts_detected}, skipped=${skipped}, duration=${result.duration_ms}ms`,
    );
    ports.saveSyncAudit({
      direction: result.direction,
      recordsAffected: result.changes_uploaded + result.changes_downloaded,
      target: `cloud_sync/${result.direction.toLowerCase()}`,
      outcome: result.success
        ? { kind: 'complete', durationMs: result.duration_ms }
        : { kind: 'failed', error: result.error_message ?? 'sync failed', durationMs: result.duration_ms },
      details: {
        device_id: deviceId,
        direction: result.direction.toLowerCase(),
        strategy: strategy ?? 'keep_latest',
        changes_uploaded: result.changes_uploaded,
        changes_downloaded: result.changes_downloaded,
        conflicts_detected: result.conflicts_detected,
        quarantined: unresolvedQuarantine,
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
  let parsed: FileSyncDirection;
  let merge: MergeStrategy;
  let config: RuntimeCloudStorageConfig;
  let deviceId: string;
  try {
    parsed = parseSyncDirection(direction);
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
      return fail(new Error(`创建云存储失败: ${message(error)}`));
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
      appDataDir: ctx.paths.appDataDir,
      mobile,
      compression: ctx.nativeCompression,
      application: {
        apply: (changes, selected) =>
          ctx.sync.applyDownloadedChangesToDatabases(changes, selected, {
            deferConflictingOverwrite: selected === 'KeepLatest' || selected === 'Manual',
            onDeferredConflict: key => deferredConflictKeys.add(key),
          }),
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
      return fail(new Error(`同步格式协商失败: ${message(error)}`));
    }
    try {
      lease = await acquireSyncTargetLease(storage, deviceId, buildSyncLeaseOptions(ctx.app?.dataDir ?? '', mobile));
      bindLeaseLoss(lease, controller);
      recordLocalLeaseLock(ctx.app?.dataDir ?? '', lease, mobile);
      const assertHealthy = () => assertLeaseHeartbeatHealthy(lease);
      options.assertLeaseHealthy = assertHealthy;
      storage = guardSyncStorage(storage, assertHealthy);
    } catch (error) {
      return fail(error);
    }
    if (parsed !== 'Download') {
      try {
        await validateRemoteFormat(storage, true, options);
      } catch (error) {
        return fail(new Error(`同步格式协商失败: ${message(error)}`));
      }
      try {
        await enforceRecordUploadEncryptionPolicy(storage, deviceId, configEncryptionPassword(config), {
          backup: ctx.secrets.backup,
          encryptionMemoryPath: join(ctx.app.dataDir, '.cloud-encrypted-roots.json'),
        });
      } catch (error) {
        return fail(error);
      }
    }
    try {
      validateSyncRegistryDrift(ctx.storage);
    } catch (error) {
      return fail(error);
    }
    const local = collectLocalManifest(ctx.storage, deviceId, false).manifest;
    try {
      await validateUploadSchemaCompatibility(storage, local, options);
    } catch (error) {
      return fail(new Error(`同步 schema 预检失败: ${message(error)}`));
    }
    const completeSnapshotPush = pendingFullSnapshotPush(ctx, parsed);
    let enriched;
    try {
      enriched = completeSnapshotPush
        ? await collectFullSnapshotChanges(ctx.storage, emitter)
        : await collectSyncChanges(ctx.storage, emitter);
    } catch (error) {
      return fail(error);
    }
    try {
      assertLeaseHeartbeatHealthy(lease);
    } catch (error) {
      return fail(error);
    }
    const optional = new OptionalEmitter(emitter);
    let result: SyncExecutionResult;
    let skipped: number;
    try {
      if (parsed === 'Upload') {
        [result, skipped] = await executeUploadWithProgress(storage, enriched, local, options, ports.workspaceCoordinator, optional);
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
    const unresolvedQuarantine = parsed !== 'Upload' ? countUnresolvedQuarantine(ctx.storage) : 0;
    appendQuarantineVisibilityWarning(result, unresolvedQuarantine);
    if (result.success) completeSnapshotPush?.();
    if (result.success && result.error_message === null) {
      persistLastSyncAt(ctx);
      await emitter.emitCompleted();
    } else {
      if (result.success) persistLastSyncAt(ctx);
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
      outcome: result.success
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
        quarantined: unresolvedQuarantine,
        with_progress: true,
      },
    });
    return { ...result, direction: result.direction.toLowerCase(), device_id: deviceId, skipped_changes: skipped };
  } catch (error) {
    if (auditRecorded) throw error;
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
