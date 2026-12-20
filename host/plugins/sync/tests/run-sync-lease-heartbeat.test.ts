/**
 * 同步租约心跳失效防线（run-sync.ts）。
 *
 * 浏览器/移动端切后台会把定时器一起冻结：心跳续租停摆超过 TTL 后，云端租约
 * 已经被其他设备取走。恢复时若继续上传/提交，就等于在无租约状态下盲写云端。
 * 这些用例用假的 `SyncTargetLeaseGuard` 让 `heartbeatFailure()` 返回错误，
 * 验证 runSync / runSyncWithProgress 在远端写入前就中止本轮同步。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createTestHost } from './host-fixture.ts';
import { createBackupCrypto } from '../../../platform/secrets/backup-crypto.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import type { CloudStorage } from '../../sync-providers/api.ts';
import { FORMAT_KEY } from '../src/remote-format.ts';
import { MANIFESTS_PREFIX, deviceManifestKey } from '../src/remote-manifest.ts';
import { INSTANCE_KEY } from '../src/change-availability.ts';
import { LAST_SYNC_AT_SETTING_KEY } from '../src/sync/orchestrator.ts';
import type { SyncCommandPorts } from '../src/sync-command-needs.ts';
import sync from '../index.ts';

/** 让被测代码拿到的租约守卫按需"心跳已失败"。 */
const leaseState = vi.hoisted(() => ({
  lease: null as null | { heartbeatFailure: () => unknown; lossSignal: AbortSignal; release: () => Promise<void> },
  acquired: false,
}));

vi.mock('../../sync-providers/api.ts', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, acquireSyncTargetLease: async () => { leaseState.acquired = true; return leaseState.lease; } };
});

const hosts: Awaited<ReturnType<typeof createTestHost>>[] = [];
const storageDirs: string[] = [];
afterEach(async () => {
  leaseState.lease = null;
  leaseState.acquired = false;
  for (const host of hosts.splice(0)) await host.dispose();
  for (const dir of storageDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const FORMAT_JSON = JSON.stringify({ format_version: 4, min_reader_version: 4 });

async function fixture() {
  const put = vi.fn(async (_key: string, _data: Uint8Array) => {});
  const deleteObject = vi.fn(async () => undefined);
  const afterList = vi.fn<(prefix: string) => void>();
  const get = vi.fn(async (key: string) => key === FORMAT_KEY
    ? new TextEncoder().encode(FORMAT_JSON)
    : key === INSTANCE_KEY ? new TextEncoder().encode('{"instance_id":"fixture"}') : null);
  let token: AbortSignal | null = null;
  const cloud = {
    providerName: () => 'fake',
    instanceBindingHint: () => 'fixture',
    get,
    getBounded: get,
    list: async () => [],
    listOutcome: async (prefix: string) => { afterList(prefix); return { files: [], truncated: false }; },
    stat: async () => null,
    delete: deleteObject,
    put,
  } as unknown as CloudStorage;
  // 远端写入前的守卫在 collectSyncChanges 之后，需要"数据库存在但为空"的最小布局
  const baseDir = mkdtempSync(join(tmpdir(), 'dstu-sync-lease-'));
  storageDirs.push(baseDir);
  const storage = createStorageService({ baseDir, dataLocalDir: baseDir });
  for (const name of ['vfs', 'llm_usage', 'chat_v2', 'mistakes'] as const) {
    const file = storage.pathOf(name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '');
  }
  const permit = { release: vi.fn() };
  const settings = { get: () => null, set: vi.fn(), listByPrefix: () => [] };
  const ports = { limiter: { tryAcquire: () => permit }, tombstones: {}, application: {},
    loadHydratedCloudConfig: vi.fn(async () => null), saveSyncAudit: vi.fn(), workspaceCoordinator: null,
  } as unknown as SyncCommandPorts;
  const host = await createTestHost({ plugins: [sync], provide: {
    backup: { hydrateCloudConfig: vi.fn(async () => undefined), syncCommandPorts: () => ports },
    agentWorkspace: { enterMaintenanceMode: async () => undefined, exitMaintenanceMode: () => undefined },
    settings,
    paths: { deviceId: async () => 'device' },
    syncProvider: {
      createStorage: vi.fn(async () => cloud), setStatusHook: vi.fn(), clearStatusHook: vi.fn(),
      setCancelToken: (signal: AbortSignal) => { token = signal; },
      clearCancelToken: () => { token = null; }, isSyncCancelled: () => token?.aborted ?? false,
    },
    secrets: { backup: createBackupCrypto() }, vfsDatabase: { isInMaintenanceMode: () => false },
    storage,
  } }); hosts.push(host);
  const release = vi.fn(async () => undefined);
  const lease = (failure: unknown) => ({ heartbeatFailure: () => failure, lossSignal: new AbortController().signal, release });
  return { host, put, get, deleteObject, afterList, permit, release, lease, storage, settings, ports, token: () => token };
}

it('plain sync aborts before remote writes when the lease heartbeat already failed', async () => {
  const f = await fixture();
  leaseState.lease = f.lease(new Error('心跳续租失败: WebDAV timeout'));

  await expect(
    f.host.invoke('data_governance_run_sync', { direction: 'download', cloudConfig: {} }),
  ).rejects.toContain('同步租约心跳已失效');

  // 远端没有发生任何写入，租约与许可都已释放
  expect(f.put).not.toHaveBeenCalled();
  expect(f.release).toHaveBeenCalledTimes(1);
  expect(f.permit.release).toHaveBeenCalledTimes(1);
});

it('progress sync fails the run and emits failed when the lease heartbeat already failed', async () => {
  const f = await fixture();
  leaseState.lease = f.lease(new Error('心跳续租失败: 401 Unauthorized'));

  await expect(
    f.host.invoke('data_governance_run_sync_with_progress', { direction: 'download', cloudConfig: {} }),
  ).rejects.toContain('同步租约心跳已失效');

  expect(f.put).not.toHaveBeenCalled();
  expect(f.release).toHaveBeenCalledTimes(1);
  expect(f.permit.release).toHaveBeenCalledTimes(1);
  expect(f.host.eventsNamed('data-governance-sync-progress').map((event: any) => event.phase)).toContain('failed');
});

it.each(['data_governance_run_sync', 'data_governance_run_sync_with_progress'])(
  '%s reports a pending-query failure without publishing or advancing last sync', async (command) => {
    const f = await fixture();
    leaseState.lease = f.lease(null);
    f.storage.database('mistakes').exec('CREATE TABLE __change_log (id INTEGER PRIMARY KEY, sync_version INTEGER)');
    await expect(f.host.invoke(command, { direction: 'upload', cloudConfig: {} }))
      .rejects.toContain('获取数据库 mistakes 待同步变更失败');
    expect(f.put).not.toHaveBeenCalled();
    expect(f.settings.set).not.toHaveBeenCalledWith(LAST_SYNC_AT_SETTING_KEY, expect.anything());
    expect(f.ports.saveSyncAudit).toHaveBeenCalledWith(expect.objectContaining({ outcome: expect.objectContaining({ kind: 'failed' }) }));
    if (command.endsWith('_with_progress')) {
      const phases = f.host.eventsNamed('data-governance-sync-progress').map((event: any) => event.phase);
      expect(phases).toContain('failed');
      expect(phases).not.toContain('completed');
    }
  },
);

it('stops manifest publication when the heartbeat fails during the manifest schema check', async () => {
  const f = await fixture();
  let failure: Error | null = null;
  leaseState.lease = { ...f.lease(null), heartbeatFailure: () => failure };
  let manifestListings = 0;
  f.afterList.mockImplementation(prefix => {
    if (prefix === MANIFESTS_PREFIX && ++manifestListings === 2) failure = new Error('heartbeat renewal failed');
  });

  const result = await f.host.invoke('data_governance_run_sync_with_progress', { direction: 'upload', cloudConfig: {} });
  expect(result).toMatchObject({ success: false, error_message: expect.stringContaining('heartbeat renewal failed') });
  expect(manifestListings).toBe(2);
  expect(f.put).not.toHaveBeenCalledWith(deviceManifestKey('device'), expect.anything());
  expect(f.deleteObject).not.toHaveBeenCalled();
  expect(f.settings.set).not.toHaveBeenCalledWith(LAST_SYNC_AT_SETTING_KEY, expect.anything());
});

it.each(['data_governance_run_sync', 'data_governance_run_sync_with_progress'])(
  '%s takes the lease before publishing the first format descriptor and aborts its in-flight PUT on lease loss',
  async (command) => {
    const f = await fixture();
    const loss = new AbortController();
    leaseState.lease = { ...f.lease(null), lossSignal: loss.signal, heartbeatFailure: () => loss.signal.reason ?? null };
    f.get.mockResolvedValue(null);
    let started!: () => void;
    const writing = new Promise<void>(resolve => { started = resolve; });
    f.put.mockImplementation(async (key) => {
      expect(key).toBe(FORMAT_KEY);
      expect(leaseState.acquired).toBe(true);
      const signal = f.token()!;
      started();
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });

    const run = f.host.invoke(command, { direction: 'upload', cloudConfig: {} });
    const result = expect(run).rejects.toContain('同步租约心跳已失效');
    await Promise.race([writing, run]);
    loss.abort(new Error('lease ownership lost during PUT'));
    await result;
    expect(f.put).toHaveBeenCalledTimes(1);
    expect(f.release).toHaveBeenCalledTimes(1);
    expect(f.token()).toBeNull();
  },
);
