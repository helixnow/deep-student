/**
 * 同步租约心跳失效防线（run-sync.ts）。
 *
 * 浏览器/移动端切后台会把定时器一起冻结：心跳续租停摆超过 TTL 后，云端租约
 * 已经被其他设备取走。恢复时若继续上传/提交，就等于在无租约状态下盲写云端。
 * 这些用例用假的 `SyncTargetLeaseGuard` 让 `heartbeatFailure()` 返回错误，
 * 验证 runSync / runSyncWithProgress 在远端写入前就中止本轮同步。
 */
import { createHash } from 'node:crypto';
import type { Socket } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createTestHost } from './host-fixture.ts';
import { createBackupCrypto } from '../../../platform/secrets/backup-crypto.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import syncProviders from '../../sync-providers/index.ts';
import { spawnFakeFtp } from '../../../testing/__fixtures__/fake-ftp.ts';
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

async function fixture(useFtp = false) {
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
  const save = vi.fn();
  const settings = { get: () => null, set: save, save, listByPrefix: () => [] };
  const ports = { limiter: { tryAcquire: () => permit }, tombstones: {}, application: {},
    loadHydratedCloudConfig: vi.fn(async () => null), saveSyncAudit: vi.fn(), workspaceCoordinator: null,
  } as unknown as SyncCommandPorts;
  const host = await createTestHost({ plugins: useFtp ? [syncProviders, sync] : [sync], provide: {
    backup: { hydrateCloudConfig: vi.fn(async () => undefined), syncCommandPorts: () => ports },
    agentWorkspace: { enterMaintenanceMode: async () => undefined, exitMaintenanceMode: () => undefined },
    settings,
    paths: { deviceId: async () => 'device' },
    syncProvider: useFtp ? undefined : {
      createStorage: vi.fn(async () => cloud), setStatusHook: vi.fn(), clearStatusHook: vi.fn(),
      setCancelToken: (signal: AbortSignal) => { token = signal; },
      clearCancelToken: () => { token = null; }, isSyncCancelled: () => token?.aborted ?? false,
    },
    secrets: { backup: createBackupCrypto() }, vfsDatabase: { isInMaintenanceMode: () => false },
    storage,
  } }); hosts.push(host);
  const release = vi.fn(async () => undefined);
  const lease = (failure: unknown) => ({ heartbeatFailure: () => failure, lossSignal: new AbortController().signal, release });
  return { host, cloud, put, get, deleteObject, afterList, permit, release, lease, storage, settings, ports, token: () => token };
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

it.each(['cancel', 'lease loss', 'plain lease loss'])(
  'keeps the unconfirmed FTP rename in the upload result and audit after %s', async mode => {
    const f = await fixture();
    const loss = new AbortController();
    leaseState.lease = { ...f.lease(null), lossSignal: loss.signal, heartbeatFailure: () => loss.signal.reason ?? null };
    const rename = vi.fn(async () => {
      if (mode === 'cancel') await f.host.invoke('data_governance_cancel_sync');
      else loss.abort(new Error('lease lost during rename'));
      throw new Error('[E_VERIFIED_PUBLISH_UNCONFIRMED] FTP RNTO 结果未确认，文件可能已发布，请核对远端内容');
    });
    f.cloud.putWithFinalCheck = rename;
    const args = { direction: 'upload', cloudConfig: {} };
    let detail: string;
    if (mode === 'plain lease loss') {
      detail = await f.host.invoke('data_governance_run_sync', args).then(() => 'unexpected success', String);
    } else {
      const result = await f.host.invoke<{ success: boolean; error_message: string }>('data_governance_run_sync_with_progress', args);
      expect(result.success).toBe(false);
      detail = result.error_message;
      expect(f.host.eventsNamed('data-governance-sync-progress')).toContainEqual(expect.objectContaining({ phase: 'failed', error: detail }));
    }
    expect(rename).toHaveBeenCalledTimes(1);
    expect(detail).toContain('E_VERIFIED_PUBLISH_UNCONFIRMED');
    expect(detail).toContain('核对远端');
    expect(detail).toContain(mode === 'cancel' ? '同步已取消' : 'lease lost during rename');
    expect(f.ports.saveSyncAudit).toHaveBeenCalledWith(expect.objectContaining({
      outcome: expect.objectContaining({ kind: mode === 'cancel' ? 'cancelled' : 'failed', error: detail }),
    }));
    expect(f.release).toHaveBeenCalledTimes(1);
    expect(f.token()).toBeNull();
  },
);

const renameFaults = ['cancel', 'lease loss', 'disconnect', 'refusal'] as const;

async function runFtpRename(
  f: Awaited<ReturnType<typeof fixture>>, mode: typeof renameFaults[number], matches: (line: string) => boolean,
) {
  const loss = new AbortController();
  leaseState.lease = { ...f.lease(null), lossSignal: loss.signal, heartbeatFailure: () => loss.signal.reason ?? null };
  let held!: (channel: Socket) => void;
  const pending = new Promise<Socket>(resolve => { held = resolve; });
  const isTarget = (line: string) => line.startsWith('RNTO ') && matches(line);
  const ftp = await spawnFakeFtp({
    files: { ['/sync/' + FORMAT_KEY]: FORMAT_JSON, ['/sync/' + INSTANCE_KEY]: '{"instance_id":"fixture"}' },
    stallControl: line => isTarget(line) ? held : undefined,
  });
  try {
    const provider = f.host.ctx.syncProvider;
    const remote = await provider.createStorage({
      provider: 'ftp', root: 'sync', ftp: { host: ftp.host, port: ftp.port, username: 'user', password: 'pass', useTls: false },
    });
    vi.spyOn(provider, 'createStorage').mockResolvedValue(remote);
    const clear = vi.spyOn(provider, 'clearCancelToken');
    const stream = vi.spyOn(remote, 'putFile');
    const put = vi.spyOn(remote, 'put');
    const guarded = vi.fn(remote.putWithFinalCheck!.bind(remote));
    remote.putWithFinalCheck = guarded;
    const run = f.host.invoke<{ success: boolean; error_message: string }>(
      'data_governance_run_sync_with_progress', { direction: 'upload', cloudConfig: { provider: 'ftp' } },
    );
    const channel = await Promise.race([pending, run.then(result => { throw new Error(result.error_message ?? 'missing RNTO'); })]);
    if (mode === 'cancel') await f.host.invoke('data_governance_cancel_sync');
    else if (mode === 'lease loss') loss.abort(new Error('lease lost during rename'));
    else if (mode === 'disconnect') channel.destroy();
    else channel.write('550 Rename refused\r\n');
    const result = await run;
    const renames = ftp.server.commands.filter(isTarget);
    expect(renames).toHaveLength(1);
    const name = renames[0]!.slice('RNTO '.length);
    expect(ftp.server.commands.filter(line => line.startsWith(`STOR ${name}.tmp-`))).toHaveLength(1);
    expect(f.release).toHaveBeenCalledTimes(1);
    expect(f.permit.release).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenCalledOnce();
    expect(provider.isSyncCancelled()).toBe(false);
    if (mode !== 'refusal') {
      expect(result).toMatchObject({ success: false, changes_uploaded: 0 });
      expect(f.settings.set).not.toHaveBeenCalledWith(LAST_SYNC_AT_SETTING_KEY, expect.anything());
      const detail = result.error_message;
      expect(detail).toContain('E_VERIFIED_PUBLISH_UNCONFIRMED');
      expect(detail).toContain('核对远端');
      if (mode === 'cancel') expect(detail).toContain('同步已取消');
      if (mode === 'lease loss') expect(detail).toContain('lease lost during rename');
      const events = f.host.eventsNamed('data-governance-sync-progress') as { phase: string }[];
      const terminal = events.filter(event => ['failed', 'completed'].includes(event.phase));
      expect(terminal).toEqual([expect.objectContaining({ phase: 'failed', outcome: 'failed', error: detail })]);
      expect(vi.mocked(f.ports.saveSyncAudit).mock.calls.map(([entry]) => entry.outcome)).toEqual([
        { kind: 'started' },
        expect.objectContaining({ kind: mode === 'cancel' ? 'cancelled' : 'failed', error: detail }),
      ]);
    }
    return { result, stream, put, guarded, renames };
  } finally { await ftp.server.close(); }
}

it.each(['cancel', 'lease loss'] as const)('retains an unconfirmed FTP shard rename on %s', async mode => {
  const f = await fixture(true);
  const db = f.storage.database('vfs');
  db.exec(`CREATE TABLE todo_lists(id TEXT PRIMARY KEY, title TEXT, updated_at TEXT);
    CREATE TABLE __change_log(id INTEGER PRIMARY KEY, table_name TEXT, record_id TEXT, operation TEXT,
      changed_at TEXT DEFAULT '2026-01-01T00:00:00Z', sync_version INTEGER DEFAULT 0);
    CREATE TRIGGER lists_insert AFTER INSERT ON todo_lists BEGIN
      INSERT INTO __change_log(table_name,record_id,operation) VALUES ('todo_lists',NEW.id,'INSERT'); END;
    CREATE TRIGGER lists_update AFTER UPDATE ON todo_lists BEGIN
      INSERT INTO __change_log(table_name,record_id,operation) VALUES ('todo_lists',NEW.id,'UPDATE'); END;
    CREATE TRIGGER lists_delete AFTER DELETE ON todo_lists BEGIN
      INSERT INTO __change_log(table_name,record_id,operation) VALUES ('todo_lists',OLD.id,'DELETE'); END;
    INSERT INTO todo_lists VALUES ('list', 'Study', '2026-01-01T00:00:00Z');`);
  const { stream, put, renames } = await runFtpRename(f, mode, line => line.endsWith('.json.zst'));
  expect(stream).toHaveBeenCalledTimes(1);
  const [key] = stream.mock.calls[0]!;
  expect(key).toMatch(/^data_governance\/v4\/shards\//);
  expect(renames).toEqual(['RNTO ' + key.split('/').at(-1)]);
  expect(put.mock.calls.map(([path]) => path)).not.toContain(key);
  expect(f.host.ctx.syncSupport.state.publishedMaxSeq('fixture', 'device')).toBe(0n);
  expect(db.pluck("SELECT sync_version FROM __change_log WHERE record_id='list'")).toBe(0);
});

it.each(renameFaults)('handles an FTP attachment rename on %s', async mode => {
  const f = await fixture(true);
  const bytes = Buffer.from('attachment');
  const hash = createHash('sha256').update(bytes).digest('hex');
  const rel = `${hash.slice(0, 2)}/${hash}.bin`;
  const path = join(f.storage.locations.activeDir, 'vfs_blobs', rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  const key = 'data_governance/blobs/' + rel;
  const rename = 'RNTO ' + hash + '.bin';
  const { result, stream, put, guarded } = await runFtpRename(f, mode, line => line === rename);
  expect(stream).toHaveBeenCalledTimes(1);
  expect(stream.mock.calls[0]![0]).toBe(key);
  expect(existsSync(stream.mock.calls[0]![1])).toBe(false);
  expect(existsSync(path)).toBe(true);
  expect(put.mock.calls.map(([path]) => path)).not.toContain(key);
  expect(guarded).not.toHaveBeenCalled();
  if (mode === 'refusal') {
    expect(result).toMatchObject({ success: false, error_message: expect.stringContaining('附件同步部分失败：1 个上传失败') });
  }
});

it.each(renameFaults)('handles an FTP device rotation rename on %s', async mode => {
  const f = await fixture(true);
  f.host.ctx.syncSupport.state.recordDeviceRotation('old', 'device', 'restore');
  const key = deviceManifestKey('old');
  const rename = 'RNTO ' + key.split('/').at(-1);
  const { result, stream, put, guarded } = await runFtpRename(f, mode, line => line === rename);
  expect(put.mock.calls.map(([path]) => path)).not.toContain(key);
  expect(stream).not.toHaveBeenCalled();
  expect(JSON.parse(new TextDecoder().decode(guarded.mock.calls[0]![1]))).toMatchObject({ device_id: 'old', superseded_by: 'device' });
  const keys = guarded.mock.calls.map(([path]) => path);
  expect(keys).toEqual(mode === 'refusal' ? [key, deviceManifestKey('device')] : [key]);
  if (mode === 'refusal') {
    expect(result.success).toBe(true);
    expect(f.settings.save).toHaveBeenCalledWith(LAST_SYNC_AT_SETTING_KEY, expect.any(String));
  }
});
