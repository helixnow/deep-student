import './local-runtime-fixture.ts';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createPaths } from '../../../platform/paths/index.ts';
import { createSecretsService } from '../../../platform/secrets/index.ts';
import { DataSpaceManager } from '../../../platform/storage/data-space.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import { createBackupHost, hostBackupRoot, waitForJob } from '../../backup/tests/helpers.ts'; // boundary-allow cross-plugin-impl: exercise backup and restore through their registered commands
import notes from '../../notes/index.ts';
import syncSupport from '../../sync-support/index.ts';
import vfsRepos from '../../vfs-repos/index.ts';
import sync from '../index.ts';
import { ensureConflictTable } from '../repository/conflict-resolver.ts';
import { uploadReceiptStore } from '../repository/upload-receipts.ts';
import { parseChangeKey } from '../src/change-keys.ts';
import { MemoryStorage, onDevice, syncDevice, useDeviceFixtures as registerDevices, type DeviceSpec, type SyncResponse } from './pending-convergence.support.ts';

const { initDevice } = registerDevices();

async function boot(spec: DeviceSpec) {
  const root = spec.dir;
  const env = { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, HOSTNAME: 'fixture' };
  const paths = createPaths({ dataDir: root, platform: 'linux', env, log: () => {} });
  const secrets = createSecretsService({ os: paths.os, env, keystore: null,
    log: { target: 'restore', error() {}, warn() {}, info() {}, debug() {}, trace() {} } });
  const space = new DataSpaceManager(root, secrets.publication);
  await space.initializeOnStart();
  const storage = createStorageService({ baseDir: root, dataLocalDir: root });
  const { host } = await createBackupHost({ dataDir: root, paths, dataSpace: space, storage, secretsService: secrets });
  host.ctx.effect(() => () => storage.dispose());
  try {
    expect((await storage.migrations.runAll()).success).toBe(true);
    host.ctx.provide('nativeCompression', {});
    host.ctx.provide('syncProvider', {});
    host.ctx.provide('vfsDatabase', { isInMaintenanceMode: () => false });
    host.ctx.provide('mastery', { recomputeAllStatesWithConn: () => 0, syncAllLearnerProfiles: () => 0 });
    await host.install(vfsRepos, notes, syncSupport, sync);
    await storage.runStartupFinalizers();
    return { host, storage, space, paths };
  } catch (error) {
    await host.dispose();
    throw error;
  }
}

type RestoreHost = Awaited<ReturnType<typeof boot>>;

async function backup({ host }: RestoreHost, signal: AbortSignal) {
  const { job_id } = await host.invoke<{ job_id: string }>('data_governance_run_backup', { includeAssets: true });
  const job = await waitForJob(host, job_id, signal);
  expect(job.status, String(job.message)).toBe('completed');
  return (job.result as { output_path: string }).output_path;
}

async function restore({ host }: RestoreHost, backupId: string, signal: AbortSignal) {
  const args = { backupId };
  expect(await host.invoke('data_governance_check_disk_space_for_restore', args)).toMatchObject({ has_enough_space: true });
  expect(await host.invoke('data_governance_verify_backup', args)).toMatchObject({ is_valid: true });
  const { job_id } = await host.invoke<{ job_id: string }>('data_governance_restore_backup', args);
  return waitForJob(host, job_id, signal);
}

async function interrupted(signal: AbortSignal) {
  const cloud = new MemoryStorage('webdav');
  const spec = await initDevice('original-writer', cloud);
  writeFileSync(join(spec.dir, '.device_id'), spec.deviceId);
  const original = await boot(spec);
  const old = await backup(original, signal).finally(() => original.host.dispose());
  const put = cloud.put.bind(cloud);
  const get = cloud.get.bind(cloud);
  const shardKeys: string[] = [];
  const readbacks: string[] = [];
  // A missing reply alone is recoverable when the stored bytes can be read.
  cloud.get = async key => {
    if (!shardKeys.includes(key)) return get(key);
    readbacks.push(key);
    throw new Error('lost receipt and readback unavailable');
  };
  cloud.put = async (key, bytes) => {
    await put(key, bytes);
    if (parseChangeKey(key)) {
      shardKeys.push(key);
      throw new Error('lost receipt');
    }
  };
  try {
    await onDevice(spec, async ({ host, storage }) => {
      const db = storage.database('vfs');
      db.run("INSERT INTO todo_lists(id,title,created_at,updated_at) VALUES('local','original','2025-01-01','2025-01-01')");
      const result = await host.invoke<SyncResponse>('data_governance_run_sync_with_progress', { direction: 'upload' });
      expect(result).toMatchObject({ success: false, changes_uploaded: 0, error_message: expect.stringContaining('lost receipt') });
      expect(shardKeys).toHaveLength(1);
      expect(readbacks).toEqual([shardKeys[0], shardKeys[0]]);
      ensureConflictTable(db);
      db.exec(`INSERT INTO __sync_conflicts(table_name,record_id,side,data_json)
        VALUES ('todo_lists','other','local','{"title":"here"}'),('todo_lists','other','cloud','{"title":"there"}')`);
      mkdirSync(join(storage.locations.activeDir, 'documents'), { recursive: true });
      writeFileSync(join(storage.locations.activeDir, 'documents', 'current.txt'), 'offline file');
    });
  } finally { cloud.put = put; cloud.get = get; }
  return { spec, old, shardKeys };
}

it('preserves interrupted uploads through a rejected restore, then allows restore and rollback after confirmation', async ({ signal }) => {
  const { spec, old, shardKeys } = await interrupted(signal);
  const current = await boot(spec);
  try {
    expect(await current.paths.deviceId()).toBe(spec.deviceId);
    const before = uploadReceiptStore(current.storage, spec.deviceId).saved;
    expect(before).toHaveLength(1);
    const previous = join(current.space.inactiveDir(), 'previous.txt');
    writeFileSync(previous, 'previous slot');
    const job = await restore(current, old, signal);
    expect(job.status, String(job.message)).toBe('failed');
    expect(job.message).toContain('E_SYNC_UPLOAD_UNCONFIRMED');
    expect(job.result).toMatchObject({ success: false, requires_restart: false });
    expect(current.space.restoreCutoverPending()).toBeNull();
    expect(readFileSync(previous, 'utf8')).toBe('previous slot');
    expect(uploadReceiptStore(current.storage, spec.deviceId).saved).toEqual(before);
    expect(await current.host.invoke('data_governance_get_maintenance_status')).toMatchObject({ is_in_maintenance_mode: false });
  } finally { await current.host.dispose(); }

  const restarted = await boot(spec);
  try {
    expect(restarted.space.activeSlot()).toBe('slotA');
    expect(await restarted.paths.deviceId()).toBe(spec.deviceId);
    expect(readFileSync(join(restarted.space.activeDir(), 'documents', 'current.txt'), 'utf8')).toBe('offline file');
    expect(await restarted.host.invoke('data_governance_list_record_conflicts', {})).toHaveLength(2);
  } finally { await restarted.host.dispose(); }
  await onDevice(spec, async ({ host, storage }) => {
    const db = storage.database('vfs');
    const pending = () => db.pluck("SELECT COUNT(*) FROM __change_log WHERE sync_version=0 AND record_id='local'");
    expect(pending()).toBe(1);
    await syncDevice(host, 'upload');
    expect(pending()).toBe(0);
    expect(uploadReceiptStore(storage, spec.deviceId).saved).toHaveLength(0);
    expect(spec.cloud.keys().filter(key => parseChangeKey(key))).toEqual([shardKeys[0]]);
    expect(spec.cloud.putLog.filter(key => parseChangeKey(key))).toEqual(shardKeys);
  });

  const confirmed = await boot(spec);
  let saved: string;
  try {
    const job = await restore(confirmed, old, signal);
    expect(job.status, String(job.message)).toBe('completed');
    saved = (job.result as { stats: { pre_restore_backup_id: string } }).stats.pre_restore_backup_id;
    expect(saved).toMatch(/_pre_restore$/);
    expect(readFileSync(join(hostBackupRoot(confirmed.host), saved, 'assets', 'documents', 'current.txt'), 'utf8')).toBe('offline file');
  } finally { await confirmed.host.dispose(); }
  const restored = await boot(spec);
  try {
    expect(restored.space.activeSlot()).toBe('slotB');
    expect(restored.space.restoreCutoverPending()).toBeNull();
    expect(await restored.paths.deviceId()).not.toBe(spec.deviceId);
    expect(existsSync(join(restored.space.activeDir(), 'documents', 'current.txt'))).toBe(false);
    const rollback = await restore(restored, saved, signal);
    expect(rollback.status, String(rollback.message)).toBe('completed');
  } finally { await restored.host.dispose(); }
  const rolled = await boot(spec);
  try {
    expect(rolled.space.activeSlot()).toBe('slotA');
    expect(readFileSync(join(rolled.space.activeDir(), 'documents', 'current.txt'), 'utf8')).toBe('offline file');
    const db = rolled.storage.database('vfs');
    expect(db.pluck("SELECT title FROM todo_lists WHERE id='local'")).toBe('original');
    expect(db.pluck("SELECT count(*) FROM __change_log WHERE sync_version=0 AND record_id='local'")).toBe(0);
    expect(db.all(`SELECT json_extract(data_json,'$.side') AS side,json_extract(data_json,'$.data_json') AS content
      FROM __sync_record_history WHERE reason='restored_source' AND json_extract(data_json,'$.source')='conflict'
      ORDER BY side`)).toEqual([{ side: 'cloud', content: '{"title":"there"}' }, { side: 'local', content: '{"title":"here"}' }]);
  } finally { await rolled.host.dispose(); }
}, 60_000);
