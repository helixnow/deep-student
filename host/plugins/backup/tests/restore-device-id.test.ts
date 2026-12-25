import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createPaths } from '../../../platform/paths/index.ts';
import { DataSpaceManager } from '../../../platform/storage/data-space.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import notes from '../../notes/index.ts';
import sync from '../../sync/index.ts';
import syncProviders from '../../sync-providers/index.ts';
import syncSupport from '../../sync-support/index.ts';
import vfs from '../../vfs/index.ts';
import vfsRepos from '../../vfs-repos/index.ts';
import { restoreActivationMarkerPath, writeRestoreActivationMarker } from '../src/restore-commands.ts';
import { createBackupHost } from './helpers.ts';
import { startupEventSink } from './startup-event-sink.ts';

async function boot(root: string) {
  const env = { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, HOSTNAME: 'fixture' };
  const paths = createPaths({ dataDir: root, platform: process.platform === 'win32' ? 'win32' : 'linux', env, log: () => {} });
  const dataSpace = new DataSpaceManager(root, { recover: async () => 'Clean' });
  await dataSpace.initializeOnStart();
  const storage = createStorageService({ baseDir: root, dataLocalDir: root });
  const { host } = await createBackupHost({ dataDir: root, paths, dataSpace, storage, secrets: true });
  host.ctx.effect(() => () => storage.dispose());
  try {
    expect((await storage.migrations.runAll()).success).toBe(true);
    host.ctx.provide('vfsIndex', {});
    host.ctx.provide('mastery', {});
    host.ctx.provide('nativeCompression', {});
    await host.install(vfsRepos, notes, vfs, syncSupport, syncProviders, sync);
    const sink = startupEventSink(host);
    await storage.runStartupFinalizers();
    return { host, dataSpace, storage, sink };
  } catch (error) {
    await host.dispose();
    throw error;
  }
}

it('retains the restore barrier until the legacy root can rotate, then status keeps the retried ID', async () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'restore-device-id-'));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const initial = new DataSpaceManager(root, { recover: async () => 'Clean' });
  initial.ensureLayout();
  const target = initial.slotDir('slotB');
  writeRestoreActivationMarker(target, 'restore-id', 'epoch');
  initial.markRestoreCutoverPending('slotB', 'restore-id');
  const marker = restoreActivationMarkerPath(target);
  const legacy = join(root, 'device_id');
  const primary = join(root, '.device_id');
  fs.writeFileSync(legacy, 'before');
  fs.writeFileSync(primary, 'before');

  const rename = fs.promises.rename;
  const lock = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
    if (to === legacy) throw Object.assign(new Error('legacy file busy'), { code: 'EBUSY' });
    return rename(from, to);
  });
  const failed = await boot(root).finally(() => lock.mockRestore());
  const next = fs.readFileSync(primary, 'utf8');
  try {
    expect(next).not.toBe('before');
    expect(fs.readFileSync(legacy, 'utf8')).toBe('before');
    expect(failed.dataSpace.restoreCutoverPending()).toMatchObject({ activation_committed: false });
    expect(JSON.parse(fs.readFileSync(marker, 'utf8'))).toMatchObject({ old_device_id: 'before', new_device_id: next });
    expect(failed.sink.migration).toContainEqual(expect.objectContaining({
      restore_activation_failed: true, maintenance_mode_forced: true, error: expect.stringContaining('legacy file busy'),
    }));
    expect(() => failed.storage.database('vfs')).toThrow('maintenance mode');
    expect(await failed.host.invoke('data_governance_get_maintenance_status')).toMatchObject({ is_in_maintenance_mode: true });
    expect(await failed.host.invoke('data_governance_get_sync_status')).toMatchObject({ device_id: next });
    expect(await failed.host.invoke('cloud_sync_get_device_id')).toBe(next);
  } finally {
    await failed.host.dispose();
  }

  const { host, dataSpace } = await boot(root);
  try {
    expect(dataSpace.restoreCutoverPending()).toBeNull();
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readFileSync(primary, 'utf8')).toBe(next);
    expect(fs.readFileSync(legacy, 'utf8')).toBe(next);
    expect(host.ctx.syncSupport.state.deviceRotationsForNew(next)).toEqual([['before', 'backup_restore_activation']]);
    expect(await host.invoke('data_governance_get_maintenance_status')).toMatchObject({ is_in_maintenance_mode: false });
    expect(await host.invoke('data_governance_get_sync_status')).toMatchObject({ device_id: next });
    expect(await host.invoke('cloud_sync_get_device_id')).toBe(next);
  } finally {
    await host.dispose();
  }
});
