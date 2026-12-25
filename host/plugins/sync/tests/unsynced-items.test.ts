import './local-runtime-fixture.ts';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { CloudStorage } from '../../sync-providers/api.ts';
import type { AsyncTombstoneReader, AsyncWorkspaceTombstones } from '../src/tombstone-needs.ts';
import { createPayloadCodec } from '../api.ts';
import { collectUnsyncedItems } from '../src/unsynced-items.ts';
import { listUnsyncedItemsCommand } from '../src/unsynced-command.ts';
import { createTestHost } from '../../../kernel/testing.ts';
import type { SyncContext } from '../src/dependencies.ts';
import type { RuntimeCloudStorageConfig } from '../../sync-providers/api.ts';

const roots: string[] = [];
const relative = (hash: string) => `${hash.slice(0, 2)}/${hash}`;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
async function setup(encrypted = false) {
  const root = mkdtempSync(join(tmpdir(), 'sync-unsynced-report-')); roots.push(root);
  const files = new Map<string, Uint8Array>();
  const calls: string[] = [];
  const cloud = {
    get: vi.fn(async (key: string) => { calls.push(key); return files.get(key) ?? null; }),
    listOutcome: vi.fn(async (prefix: string) => ({ files: [...files.keys()].filter(key => key.startsWith(prefix)).map(key => ({ key })), truncated: false })),
    put: vi.fn(), delete: vi.fn(), instanceBindingHint: () => 'memory',
  };
  const tombstones: AsyncTombstoneReader = {
    downloadBlobTombstones: vi.fn(async () => { calls.push('blob-tombstones'); return { entries: { gone: { deleted_at: '2026-01-02T00:00:00Z', device_id: 'peer' } }, updated_at: '' }; }),
    downloadAssetTombstones: vi.fn(async () => { calls.push('asset-tombstones'); return { entries: {}, updated_at: '' }; }),
  };
  const codec = await createPayloadCodec(undefined, null);
  const options = { activeDir: root, appDataDir: root, codec, encryptionEnabled: encrypted, tombstones };
  const run = () => collectUnsyncedItems(cloud as unknown as CloudStorage, options);
  const seed = (key: string, value: unknown) => files.set(key, Buffer.from(JSON.stringify(value)));
  return { root, files, cloud, calls, codec, options, seed, run };
}

it('aggregates manifests, filters tombstones before classification and preserves Rust enum ordering', async () => {
  const f = await setup(true);
  const pending = 'f'.repeat(64), legacy = 'a'.repeat(64);
  f.seed('data_governance/blobs_manifest.json', { entries: {
    gone: { relative_path: 'aa/gone', size: 1, updated_at: '2026-01-01T00:00:00Z' },
    [pending]: { relative_path: relative(pending), size: 2, cipher_sha256: 'cipher' },
    [legacy]: { relative_path: relative(legacy), size: 3 },
    bad: { relative_path: '../outside', size: 4 },
  } });
  f.seed('data_governance/file_manifests/assets/peer/old.json', { entries: {
    'active/images/b': { sha256: 'b', size: 5, cipher_sha256: 'cipher' },
  } });
  try {
    const result = await f.run();
    expect(result.items.map(item => [item.kind, item.key])).toEqual([
      ['downloadPending', 'active/images/b'], ['downloadPending', pending], ['legacyPlaintext', legacy], ['invalidKey', 'bad'],
    ]);
    expect(result).toMatchObject({ itemsTruncated: false, totalUnsynced: 4, blobEntriesTotal: 3, assetEntriesTotal: 1, encryptionEnabled: true });
    expect(result.items[0]).not.toHaveProperty('counterpart');
    expect(result.items[0]!.size).toBe(5n);
    expect(result.generatedAt).toMatch(/Z$/u);
    expect(f.calls.indexOf('blob-tombstones')).toBeLessThan(f.calls.indexOf('data_governance/assets_manifest.json'));
    expect(f.cloud.put).not.toHaveBeenCalled(); expect(f.cloud.delete).not.toHaveBeenCalled();
  } finally { f.codec.dispose(); }
});

it('counts the full report before the 500 item cap and preserves u64 sizes', async () => {
  const f = await setup();
  const entries = Object.fromEntries(Array.from({ length: 501 }, (_, i) => {
    const key = String(i).padStart(64, '0');
    return [key, { relative_path: relative(key), size: 1 }];
  }));
  f.seed('data_governance/blobs_manifest.json', { entries });
  f.files.set('data_governance/file_manifests/assets/u64.json', Buffer.from('{"entries":{"active/images/a":{"sha256":"x","size":18446744073709551615}}}'));
  try {
    const report = await f.run();
    expect(report).toMatchObject({ totalUnsynced: 502, itemsTruncated: true, blobEntriesTotal: 501, assetEntriesTotal: 1 });
    expect(report.items).toHaveLength(500);
    f.seed('data_governance/blobs_manifest.json', { entries: {} });
    expect((await f.run()).items[0]!.size).toBe(18446744073709551615n);
  } finally { f.codec.dispose(); }
});

it('rejects truncated listings and vanished objects rather than returning a partial report', async () => {
  const f = await setup();
  try {
    f.cloud.listOutcome.mockResolvedValueOnce({ files: [], truncated: true });
    await expect(f.run()).rejects.toMatchObject({ value: ' blob 清单列表被截断，无法给出可信的未同步清单' });
    f.cloud.listOutcome.mockResolvedValueOnce({ files: [{ key: 'missing.json' }], truncated: false });
    await expect(f.run()).rejects.toMatchObject({ value: '已列举的 blob 清单消失: missing.json' });
  } finally { f.codec.dispose(); }
});

it('reports legacy decode and structure errors with their distinct command contexts', async () => {
  const f = await setup();
  try {
    f.seed('data_governance/blobs_manifest.json', { entries: { bad: { size: 1 } } });
    await expect(f.run()).rejects.toMatchObject({ value: expect.stringContaining('旧 blob 清单损坏:') });
    f.options.codec = { ...f.codec, decode: async () => { throw new Error('wrong password'); } };
    await expect(f.run()).rejects.toMatchObject({ value: '旧 blob 清单无法解密（请检查加密密码）: wrong password' });
  } finally { f.codec.dispose(); }
});

it('unsynced command hydrates and resolves identity before creating storage, retaining command error context', async () => {
  const calls: string[] = [];
  const host = await createTestHost({ provide: {
    vfsDatabase: { isInMaintenanceMode: () => false }, storage: { locations: { activeDir: '/unused' } },
    backup: { hydrateCloudConfig: async () => { calls.push('hydrate'); } }, paths: { deviceId: async () => { calls.push('identity'); return 'reader'; } },
    secrets: { backup: undefined }, syncProvider: { createStorage: async () => { calls.push('storage'); throw new Error('offline'); } },
  } });
  try {
    await expect(listUnsyncedItemsCommand(host.ctx as SyncContext, {} as AsyncTombstoneReader, {} as RuntimeCloudStorageConfig))
      .rejects.toMatchObject({ value: '创建云存储失败: offline' });
    expect(calls).toEqual(['hydrate', 'identity', 'storage']);
  } finally { await host.dispose(); }
});

it('D3: exact internal u64 size becomes a JSON number only at the command boundary', async () => {
  const f = await setup();
  f.files.set('data_governance/blobs_manifest.json', Buffer.from('{"entries":{"large":{"relative_path":"aa/large","size":18446744073709551615}}}'));
  const host = await createTestHost({ provide: {
    vfsDatabase: { isInMaintenanceMode: () => false }, storage: { locations: { activeDir: f.root }, pathOf: () => join(f.root, 'vfs.db') },
    backup: { hydrateCloudConfig: async () => undefined }, paths: { deviceId: async () => 'reader' },
    secrets: { backup: undefined }, syncProvider: { createStorage: async () => f.cloud },
  } });
  try {
    expect((await f.run()).items[0]!.size).toBe(18446744073709551615n);
    const report = await listUnsyncedItemsCommand(host.ctx as SyncContext, f.options.tombstones, {} as RuntimeCloudStorageConfig);
    expect(typeof report.items[0]!.size).toBe('number');
    expect(report.items[0]!.size).toBe(JSON.parse('18446744073709551615'));
  } finally { f.codec.dispose(); await host.dispose(); }
});

it('uses the same skill, plugin lock and mobile plugin eligibility as file sync, without fetching disabled plugins', async () => {
  const f = await setup();
  const desktop = 'app_data/plugins/desktop/manifest.json', mobile = 'app_data/plugins/mobile/manifest.json';
  const entry = { sha256: digest('x'), size: 1 };
  f.seed('data_governance/assets_manifest.json', { entries: {
    'app_data/skills/calc/SKILL.md': entry, 'app_data/plugins/plugins-lock.json': entry,
    'app_data/plugins/native/addon.node': entry, 'app_data/plugins/mobile/user.profile.json': entry,
    'active/documents/lecture.txt': { sha256: digest('text'), size: 4, updated_at: '2026-06-01T00:00:00Z' },
  } });
  mkdirSync(join(f.root, '.skills', 'calc'), { recursive: true });
  mkdirSync(join(f.root, 'documents'));
  writeFileSync(join(f.root, '.skills', 'calc', 'SKILL.md'), 'x');
  writeFileSync(join(f.root, 'plugins-lock.json'), 'x');
  const lecture = join(f.root, 'documents', 'lecture.txt');
  writeFileSync(lecture, 'text');
  try {
    expect((await f.run()).items).toEqual([]);
    writeFileSync(lecture, 'x');
    utimesSync(lecture, 100, 100);
    expect((await f.run()).items).toMatchObject([{
      scope: 'asset', key: 'active/documents/lecture.txt', kind: 'downloadPending', detail: expect.stringContaining('1 字节'),
    }]);
    expect(readFileSync(lecture, 'utf8')).toBe('x');
    utimesSync(lecture, 2_000_000_000, 2_000_000_000);
    expect((await f.run()).items).toEqual([]);
    const desktopManifest = { platforms: ['desktop'], desktopOnly: true };
    const mobileManifest = { platforms: ['desktop', 'mobile'] };
    const manifestEntry = (value: object) => ({ sha256: digest(JSON.stringify(value)), size: Buffer.byteLength(JSON.stringify(value)) });
    f.seed('data_governance/file_manifests/assets/peer/portable.json', { entries: {
      [desktop]: manifestEntry(desktopManifest), [mobile]: manifestEntry(mobileManifest),
      'app_data/plugins/desktop/entry.js': entry, 'app_data/plugins/mobile/entry.js': entry,
      'app_data/skills/other/SKILL.md': entry, 'app_data/dstu-workshop/info.json': entry,
    } });
    f.seed('data_governance/assets/' + desktop, desktopManifest);
    f.seed('data_governance/assets/' + mobile, mobileManifest);
    const inspect = (includePlugins: boolean) => collectUnsyncedItems(f.cloud as unknown as CloudStorage,
      { ...f.options, mobile: true, includeSkills: false, includePlugins });
    expect((await inspect(false)).items).toEqual([]);
    expect(f.calls).not.toContain('data_governance/assets/' + desktop);
    expect((await inspect(true)).items.map(item => item.key)).toEqual(['app_data/plugins/mobile/entry.js', mobile]);
    f.seed('data_governance/assets/' + mobile, { platforms: ['mobile', 'desktop'] });
    f.seed('data_governance/file_manifests/assets/peer/notes.json', { entries: { 'active/documents/notes.md': entry } });
    const report = await inspect(true);
    expect(report.items).toHaveLength(2);
    expect(report.items).toContainEqual(expect.objectContaining({ key: 'active/documents/notes.md', kind: 'downloadPending' }));
    expect(report.items).toContainEqual(expect.objectContaining({ key: mobile, detail: expect.stringContaining('云端插件清单内容与同步记录不符') }));
    expect(f.cloud.put).not.toHaveBeenCalled();
    expect(f.cloud.delete).not.toHaveBeenCalled();
  } finally { f.codec.dispose(); }
});

it('uses both valid workspace file hashes, omits deleted workspaces, and never checkpoints a live database', async () => {
  const f = await setup();
  const dir = join(f.root, 'workspaces'); mkdirSync(dir);
  const entry = { sha256: digest('snapshot'), source_sha256: digest('source'), size: 8, updated_at: '2026-06-01T00:00:00Z' };
  f.seed('data_governance/workspaces_manifest.json', { entries: {
    ws_source: entry, ws_snapshot: entry, ws_missing: entry, ws_damage: entry, ws_deleted: entry, ws_open: entry,
    '../bad': entry,
  } });
  for (const [id, data] of Object.entries({ ws_source: 'source', ws_snapshot: 'snapshot', ws_damage: '', ws_open: 'active' })) {
    writeFileSync(join(dir, id + '.db'), data);
  }
  writeFileSync(join(dir, 'ws_open.db-wal'), 'pending changes');
  const tombstones: AsyncWorkspaceTombstones = {
    downloadWorkspaceTombstones: vi.fn(async () => ({ entries: { ws_deleted: {
      deleted_at: '2026-06-02T00:00:00Z', device_id: 'peer',
    } }, updated_at: '' })),
    downloadWorkspaceTombstonesAfter: vi.fn(), pathModifiedAfter: vi.fn(), validateTombstoneTimestamp: vi.fn(),
  };
  try {
    const result = await collectUnsyncedItems(f.cloud as unknown as CloudStorage, {
      ...f.options, workspace: { tombstones, codec: f.codec, deviceId: 'reader' },
    });
    expect(result.items).toMatchObject([
      { scope: 'workspace', key: 'ws_damage', kind: 'downloadPending', detail: expect.stringContaining('为空') },
      { scope: 'workspace', key: 'ws_missing', kind: 'downloadPending' },
      { scope: 'workspace', key: '../bad', kind: 'invalidKey' },
    ]);
    expect(readFileSync(join(dir, 'ws_open.db-wal'), 'utf8')).toBe('pending changes');
    expect(readFileSync(join(dir, 'ws_damage.db')).length).toBe(0);
    expect(tombstones.downloadWorkspaceTombstonesAfter).not.toHaveBeenCalled();
    expect(f.cloud.put).not.toHaveBeenCalled();
    expect(f.cloud.delete).not.toHaveBeenCalled();
  } finally { f.codec.dispose(); }
});

it('the diagnostic command honors device opt-outs and does not inspect desktop workspaces on mobile', async () => {
  const f = await setup();
  const entry = { sha256: digest('x'), size: 1 };
  f.seed('data_governance/assets_manifest.json', { entries: {
    'app_data/skills/excluded/SKILL.md': entry, 'app_data/plugins/p/manifest.json': entry,
    'active/images/pic.png': entry,
  } });
  const host = await createTestHost({ provide: {
    settings: { get: (key: string) => ['sync.include_skills', 'sync.include_plugins'].includes(key) ? 'false' : null },
    vfsDatabase: { isInMaintenanceMode: () => false }, storage: { locations: { activeDir: f.root }, pathOf: () => join(f.root, 'vfs.db') },
    backup: { hydrateCloudConfig: async () => undefined }, paths: { deviceId: async () => 'reader' },
    secrets: { backup: undefined }, syncProvider: { createStorage: async () => f.cloud },
  } });
  try {
    const result = await listUnsyncedItemsCommand(host.ctx as SyncContext, f.options.tombstones, {} as RuntimeCloudStorageConfig, true);
    expect(result.items).toMatchObject([{ key: 'active/images/pic.png' }]);
    expect(f.calls).not.toContain('data_governance/workspaces_manifest.json');
    expect(f.calls).not.toContain('data_governance/assets/app_data/plugins/p/manifest.json');
  } finally { f.codec.dispose(); await host.dispose(); }
});

it('shows a missing original retained by a revision even after its cloud manifest entry has disappeared', async () => {
  const f = await setup();
  const key = 'active/notes_assets/_global/original/pinned.png';
  const options = { ...f.options, retainedNoteAssets: () => new Set([key]) };
  try {
    const run = () => collectUnsyncedItems(f.cloud as unknown as CloudStorage, options);
    expect((await run()).items).toMatchObject([{ key, scope: 'asset', detail: expect.stringContaining('从备份恢复') }]);
    f.seed('data_governance/assets_manifest.json', { entries: { [key]: { sha256: digest('x'), size: 1 } } });
    expect((await run()).items).toMatchObject([{ key, scope: 'asset', detail: expect.stringContaining('尚未成功下载') }]);
    mkdirSync(join(f.root, 'notes_assets/_global/original'), { recursive: true });
    writeFileSync(join(f.root, 'notes_assets/_global/original/pinned.png'), 'x');
    expect((await run()).items).toEqual([]);
  } finally { f.codec.dispose(); }
});
