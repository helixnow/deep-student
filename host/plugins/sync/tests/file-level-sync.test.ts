import './local-runtime-fixture.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createSettingsStore } from '../../../platform/settings/index.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import { createPayloadCodec } from '../src/payload.ts';
import { syncPreferences } from '../src/preferences-sync.ts';
import { runFileLevelSync, FileLevelProgress, type FileLevelSyncOptions } from '../src/file-level-sync.ts';
import { OptionalEmitter, SyncProgressEmitter } from '../src/emitter.ts';
import type { CloudStorage } from '../../sync-providers/api.ts';
import type { SyncStateStore } from '../../sync-support/api.ts';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'sync-file-level-')); roots.push(root);
  const files = new Map<string, Uint8Array>();
  const cloud = { providerName: () => 'memory', instanceBindingHint: () => 'file-level',
    get: async (key: string) => files.get(key) ?? null,
    put: async (key: string, bytes: Uint8Array) => { files.set(key, bytes); },
    listOutcome: async () => ({ files: [], truncated: false }),
  } as unknown as CloudStorage;
  const empty = () => ({ entries: {}, updated_at: '' });
  const localStorage = createStorageService({ baseDir: root, dataLocalDir: root });
  const options: FileLevelSyncOptions = {
    deviceId: 'a', codec: await createPayloadCodec(undefined, null),
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    localStorage,
    openState: () => ({ bindInstance: vi.fn(), getTombstoneWatermark: () => 0n, setTombstoneWatermark: vi.fn() }) as unknown as SyncStateStore,
    isCancelled: () => false,
    tombstones: {
      downloadBlobTombstones: async () => empty(), downloadAssetTombstones: async () => empty(), downloadWorkspaceTombstones: async () => empty(),
      downloadBlobTombstonesAfter: async () => [empty(), []], downloadAssetTombstonesAfter: async () => [empty(), []], downloadWorkspaceTombstonesAfter: async () => [empty(), []],
      downloadBlobTombstonesForDevice: async () => empty(), downloadAssetTombstonesForDevice: async () => empty(), downloadWorkspaceTombstonesForDevice: async () => empty(),
      uploadBlobTombstones: vi.fn(), uploadAssetTombstones: vi.fn(), uploadWorkspaceTombstones: vi.fn(),
      DEFAULT_TOMBSTONE_RETENTION_DAYS: 90, pruneTombstones: () => 0, applyBlobTombstones: async () => [],
      validateTombstoneTimestamp: vi.fn(), pathModifiedAfter: () => false,
    },
  };
  return { root, cloud, files, options, localStorage };
}

it('keeps consent and transfer choices on this device and forwards only the winning preferences with their original times', async () => {
  const f = await setup();
  const db = f.localStorage.openFile(':memory:');
  try {
    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
    const settings = createSettingsStore({ db: () => db, secureStore: () => null, isSensitiveKey: () => false });
    const first = '2026-02-01 01:00:00';
    const last = '2026-02-01T12:00:00.123456+08:00';
    const after = '2026-02-01T04:00:01Z';
    settings.save('theme_custom_color', 'red', first);
    settings.save('pdf.settings', 'normal', first);
    settings.save('sync.include_skills', 'false', first);
    settings.save('sync.include_plugins', 'false', first);
    settings.save('skill.ui.trust_overrides', '{}', first);
    const path = 'data_governance/preferences/b.json';
    const rows = [
      { key: 'theme_custom_color', value: 'blue', updatedAt: last, privateExtra: 'secret' },
      { key: 'pdf.settings', value: 'normal', updatedAt: last },
      { key: 'shortcuts.custom', value: 'remote', updatedAt: last },
      { key: 'sync.include_skills', value: 'true', updatedAt: last },
      { key: 'sync.include_plugins', value: 'true', updatedAt: last },
      { key: 'skill.ui.enable_overrides', value: '{"plugin":true}', updatedAt: last },
      { key: 'skill.ui.trust_overrides', value: '{"plugin":true}', updatedAt: last },
      { key: 'cloud_storage_credentials', value: 'secret', updatedAt: last },
    ];
    const bytes = await f.options.codec.encode(new TextEncoder().encode(JSON.stringify(rows)));
    f.cloud.listOutcome = async () => ({ truncated: false, files: [{ key: path, size: bytes.length, lastModified: last }] });
    f.cloud.get = async key => {
      if (key !== path) return null;
      settings.save('shortcuts.custom', 'local', after);
      return bytes;
    };
    await syncPreferences(f.cloud, settings, 'a', 'Bidirectional', f.options.codec);
    const synced = [
      { key: 'theme_custom_color', value: 'blue', updatedAt: last },
      { key: 'pdf.settings', value: 'normal', updatedAt: last },
      { key: 'shortcuts.custom', value: 'local', updatedAt: after },
    ];
    expect(settings.listByPrefix('')).toEqual(expect.arrayContaining(synced));
    expect(settings.get('sync.include_skills')).toBe('false');
    expect(settings.get('sync.include_plugins')).toBe('false');
    expect(settings.get('skill.ui.enable_overrides')).toBeNull();
    expect(settings.get('skill.ui.trust_overrides')).toBe('{}');
    expect(settings.get('cloud_storage_credentials')).toBeNull();
    const payload = f.files.get('data_governance/preferences/a.json')!;
    const forwarded = JSON.parse(new TextDecoder().decode(await f.options.codec.decode(payload)));
    expect(forwarded).toHaveLength(synced.length);
    expect(forwarded).toEqual(expect.arrayContaining(synced));
  } finally {
    f.localStorage.close(db);
    f.options.codec.dispose();
    f.localStorage.dispose();
  }
});
it('a missing workspace barrier reports failure while blob and asset stages continue', async () => {
  const f = await setup(); const events = { emit: vi.fn() };
  const progress = new FileLevelProgress(new OptionalEmitter(new SyncProgressEmitter(events, vi.fn())), 20, 80);
  try {
    expect(await runFileLevelSync(f.cloud, f.root, 'Download', f.options, null, progress)).toEqual({ failed: true,
      warning: '工作区数据库同步已跳过: WorkspaceCoordinator 尚未初始化，无法取得一致性屏障' });
    expect(events.emit.mock.calls.map(call => call[1].current_item)).toEqual([
      'sync:fileSync.workspace', 'sync:fileSync.blob', 'sync:fileSync.assets', 'sync:fileSync.complete',
    ]);
    expect(events.emit.mock.calls.at(-1)?.[1].percent).toBe(80);
  } finally { f.options.codec.dispose(); f.localStorage.dispose(); }
});
it('workspace barrier exit retries three times and reports a persistent failure', async () => {
  const f = await setup();
  const coordinator = { enterMaintenanceMode: vi.fn(async () => undefined), exitMaintenanceMode: vi.fn(() => { throw new Error('still read-only'); }) };
  try {
    expect(await runFileLevelSync(f.cloud, f.root, 'Download', f.options, coordinator)).toEqual({ failed: true, warning: 'still read-only' });
    expect(coordinator.enterMaintenanceMode).toHaveBeenCalledTimes(1); expect(coordinator.exitMaintenanceMode).toHaveBeenCalledTimes(3);
    expect(f.options.logger.error).toHaveBeenCalledWith('[data_governance] 退出工作区维护模式连续失败，工作区保持只读以避免写入内存池丢失: still read-only');
  } finally { f.options.codec.dispose(); f.localStorage.dispose(); }
});
