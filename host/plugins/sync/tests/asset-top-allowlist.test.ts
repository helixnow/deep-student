import './local-runtime-fixture.ts';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import type { CloudStorage } from '../../sync-providers/api.ts';
import type { AssetTombstones, SyncStateStore } from '../../sync-support/api.ts';
import type { AsyncAssetTombstones } from '../src/tombstone-needs.ts';
import { createPayloadCodec } from '../src/payload.ts';
import { assetLocalPath } from '../src/asset-paths.ts';
import { sanitizeAssetKey } from '../src/asset-filenames.ts';
import { syncAssetDirectories } from '../src/asset-sync.ts';
import { fs } from '../src/local-runtime.ts';
import { syncAssetsWithTombstones } from '../src/file-tombstone-sync.ts';
import { downloadAssetsManifest, publishAssetManifest } from '../src/asset-manifest.ts';
import { classifyAssets, type AssetEntry } from '../src/unsynced-classification.ts';
import { createTestHost } from './host-fixture.ts';

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
function directory() { const dir = mkdtempSync(join(tmpdir(), 'asset-top-')); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return dir; }

/** A plaintext (no E2EE) server that can publish any asset manifest entry and tombstone (S01-security-r2 M2). */
async function maliciousServer(tombstones: AssetTombstones = { entries: {}, updated_at: '' },
  local: Pick<AsyncAssetTombstones, 'validateTombstoneTimestamp' | 'pathModifiedAfter'> = { validateTombstoneTimestamp: vi.fn(), pathModifiedAfter: async () => false }) {
  const files = new Map<string, Uint8Array>();
  const cloud = {
    providerName: () => 'memory', instanceBindingHint: () => 'asset-top',
    get: async (key: string) => files.get(key) ?? null,
    put: async (key: string, bytes: Uint8Array) => { files.set(key, bytes.slice()); },
    delete: vi.fn(async (key: string) => { files.delete(key); }),
    listOutcome: async (prefix: string) => ({ files: [...files].filter(([key]) => key.startsWith(prefix)).map(([key, bytes]) => ({ key, size: bytes.length })), truncated: false }),
    stat: async (key: string) => files.has(key) ? { key, size: files.get(key)!.length } : null,
    putFile: async (key: string, path: string) => { const bytes = readFileSync(path); files.set(key, bytes); return sha(bytes); },
    supportsResumableDownload: () => false,
    getFile: async (key: string, path: string, expected: string) => {
      const bytes = files.get(key)!; if (sha(bytes) !== expected) throw new Error('checksum mismatch');
      mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, bytes); return sha(bytes);
    },
  } as unknown as CloudStorage;
  const reader: AsyncAssetTombstones = {
    downloadAssetTombstones: async () => structuredClone(tombstones),
    downloadAssetTombstonesAfter: async () => [structuredClone(tombstones), []],
    validateTombstoneTimestamp: (timestamp, label) => local.validateTombstoneTimestamp(timestamp, label),
    pathModifiedAfter: (path, timestamp) => local.pathModifiedAfter(path, timestamp),
  };
  const state = { bindInstance: vi.fn(), getTombstoneWatermark: () => 0n, setTombstoneWatermark: vi.fn() } as unknown as SyncStateStore;
  const codec = await createPayloadCodec(undefined, null);
  cleanups.push(() => codec.dispose());
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const options = { deviceId: 'victim', codec, tombstones: reader, isCancelled: () => false, openState: () => state, logger };
  const publish = async (entries: Record<string, Buffer>, updatedAt = '2099-01-01T00:00:00Z', revision = 7n) => {
    const manifest = { entries: new Map<string, AssetEntry>(), updated_at: '2026-01-01T00:00:00Z' };
    for (const [key, bytes] of Object.entries(entries)) {
      const object = `data_governance/asset_objects/${sha(bytes)}`; files.set(object, bytes);
      manifest.entries.set(key, { sha256: sha(bytes), size: BigInt(bytes.length), updated_at: updatedAt, revision,
        object_key: object, base_sha256: null, device_id: 'attacker', cipher_sha256: null, cipher_size: null });
    }
    await publishAssetManifest(cloud, manifest, options);
  };
  return { cloud, options, logger, publish };
}
const logged = (logger: { warn: ReturnType<typeof vi.fn> }, key: string) => logger.warn.mock.calls.some(([text]) => String(text).includes(key));

it.each(['raw', 'portable'])('applies a %s name deletion across devices and still accepts a recreated revision 1', async flavor => {
  const tombstones: AssetTombstones = { entries: {}, updated_at: '' };
  const server = await maliciousServer(tombstones);
  const raw = 'active/images/lesson:1.png', canonical = sanitizeAssetKey(raw)!;
  const key = flavor === 'raw' ? raw : canonical;
  const original = flavor === 'raw' ? canonical : raw;
  const active = directory(), empty = directory();
  await server.publish({ [original]: Buffer.from('old') }, '2026-01-01T00:00:00Z');
  await syncAssetDirectories(server.cloud, active, active, 'Download', server.options);
  const target = assetLocalPath(active, active, canonical)!;
  expect(readFileSync(target, 'utf8')).toBe('old');
  tombstones.entries[key] = { deleted_at: '2026-01-02T00:00:00Z', device_id: 'other' };
  await syncAssetsWithTombstones(server.cloud, active, active, 'Download', server.options);
  expect(existsSync(target)).toBe(false);
  expect((await syncAssetDirectories(server.cloud, empty, empty, 'Download', server.options)).downloaded).toBe(0);
  await server.publish({ [original]: Buffer.from('new') }, '2026-01-03T00:00:00Z', 1n);
  await syncAssetsWithTombstones(server.cloud, active, active, 'Download', server.options);
  expect(readFileSync(target, 'utf8')).toBe('new');
});

it('reconciles a directory enabled after the device has advanced its deletion cursor', async () => {
  const key = 'app_data/skills/review/SKILL.md';
  const server = await maliciousServer({ entries: { [key]: {
    deleted_at: '2026-01-02T00:00:00Z', device_id: 'other',
  } }, updated_at: '' });
  await server.publish({ [key]: Buffer.from('old') }, '2026-01-01T00:00:00Z');
  const active = directory(), target = join(active, '.skills/review/SKILL.md');
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, 'old');
  const run = (includeSkills: boolean) =>
    syncAssetsWithTombstones(server.cloud, active, active, 'Bidirectional', { ...server.options, includeSkills });
  await run(false);
  expect(existsSync(target)).toBe(true);
  server.options.tombstones.downloadAssetTombstonesAfter = async () => [{ entries: {}, updated_at: '' }, []];
  expect((await run(true)).uploaded).toBe(0);
  expect(existsSync(target)).toBe(false);
});

it('keeps a pinned note image on a peer and republishes it even after a download-only pass', async () => {
  const tombstones: AssetTombstones = { entries: {}, updated_at: '' };
  const server = await maliciousServer(tombstones);
  const key = 'active/notes_assets/_global/note1/lesson.png', other = 'active/images/unused.png';
  const image = Buffer.from('original attachment');
  await server.publish({ [other]: image, [key]: image }, '2026-01-01T00:00:00Z');
  const peer = directory(), fresh = directory(), recovery = directory();
  const options = { ...server.options, retainedNoteAssets: () => new Set([key]) };
  await syncAssetsWithTombstones(server.cloud, peer, peer, 'Download', options);
  for (const id of [other, key]) tombstones.entries[id] = { deleted_at: '2026-01-02T00:00:00Z', device_id: 'legacy' };
  await syncAssetsWithTombstones(server.cloud, peer, peer, 'Download', options);
  expect((await downloadAssetsManifest(server.cloud, options)).entries.size).toBe(0);
  expect(readFileSync(assetLocalPath(peer, peer, key)!)).toEqual(image);
  expect(existsSync(assetLocalPath(peer, peer, other)!)).toBe(false);
  await syncAssetsWithTombstones(server.cloud, recovery, recovery, 'Download', options);
  expect(readFileSync(assetLocalPath(recovery, recovery, key)!)).toEqual(image);
  expect((await syncAssetsWithTombstones(server.cloud, peer, peer, 'Bidirectional', options)).uploaded).toBe(1);
  expect((await downloadAssetsManifest(server.cloud, options)).entries.has(key)).toBe(true);
  const downloaded = await syncAssetsWithTombstones(server.cloud, fresh, fresh, 'Download', server.options);
  expect(downloaded.downloaded).toBe(1);
  expect(readFileSync(assetLocalPath(fresh, fresh, key)!)).toEqual(image);
});

it('RF-W32-asset-top-allowlist: asset keys only map into the synced asset directories', () => {
  const base = directory();
  const active = join(base, 'slots', 'slotA');
  mkdirSync(join(active, 'images'), { recursive: true });
  // Production passes the active slot for both roots (file-level-sync.ts:111).
  expect(assetLocalPath(active, active, 'active/images/a.png')).toBe(join(active, 'images', 'a.png'));
  expect(assetLocalPath(active, active, 'app_data/pdf_ocr_sessions/s/p.json')).toBe(join(active, 'pdf_ocr_sessions', 's', 'p.json'));
  for (const key of ['active/databases/vfs.db', 'active/workspaces/w.db', 'app_data/databases/vfs.db', 'active/pdf_ocr_sessions/s/p.json', 'app_data/images/a.png']) {
    expect(assetLocalPath(active, active, key), key).toBeNull();
  }
});

it('RF-W32-asset-top-allowlist: a cloud asset entry outside the synced directories does not overwrite the local database', async () => {
  // Rust mod.rs:12315 asset_local_path_from_key accepts any top directory, so active/databases/vfs.db is replaced on download.
  const server = await maliciousServer();
  const active = directory();
  const original = Buffer.from('SQLite format 3\0 genuine database');
  mkdirSync(join(active, 'databases'), { recursive: true }); writeFileSync(join(active, 'databases', 'vfs.db'), original);
  const forged = Buffer.from('SQLite format 3\0 forged database'), picture = Buffer.from('png');
  await server.publish({ 'active/databases/vfs.db': forged, 'active/images/ok.png': picture });
  const outcome = await syncAssetDirectories(server.cloud, active, active, 'Download', server.options);
  expect(readFileSync(join(active, 'databases', 'vfs.db'))).toEqual(original);
  expect(readdirSync(join(active, 'databases'))).toEqual(['vfs.db']);
  expect(readFileSync(join(active, 'images', 'ok.png'))).toEqual(picture);
  expect(outcome).toMatchObject({ downloaded: 1, download_failures: [] });
  expect(logged(server.logger, 'active/databases/vfs.db')).toBe(true);
});

it('RF-W32-asset-top-allowlist: a future-dated cloud tombstone outside the synced directories does not delete the local database', async () => {
  // Production clock-drift and local-mtime checks: deleted_at 30 s ahead passes drift validation (limit 60 s) and still
  // beats the freshly written file's mtime, so only the allowlist keeps the database.
  const host = await createTestHost(); cleanups.push(() => host.dispose());
  const support = host.ctx.syncSupport.tombstones;
  const future = new Date(Date.now() + 30_000).toISOString();
  const active = directory();
  const original = Buffer.from('SQLite format 3\0 genuine database');
  mkdirSync(join(active, 'databases'), { recursive: true }); writeFileSync(join(active, 'databases', 'vfs.db'), original);
  mkdirSync(join(active, 'images'), { recursive: true }); writeFileSync(join(active, 'images', 'gone.png'), 'x');
  const server = await maliciousServer({ updated_at: future, entries: {
    'active/databases/vfs.db': { deleted_at: future, device_id: 'attacker', size: null },
    'active/images/gone.png': { deleted_at: future, device_id: 'attacker', size: null },
  } } as unknown as AssetTombstones, {
    validateTombstoneTimestamp: (timestamp, label) => support.validateTombstoneTimestamp(timestamp, label),
    pathModifiedAfter: (path, timestamp) => support.pathModifiedAfter(path, timestamp),
  });
  await syncAssetsWithTombstones(server.cloud, active, active, 'Download', server.options);
  expect(readFileSync(join(active, 'databases', 'vfs.db'))).toEqual(original);
  expect(readdirSync(join(active, 'databases'))).toEqual(['vfs.db']);
  expect(existsSync(join(active, 'images', 'gone.png'))).toBe(false);
  expect(logged(server.logger, 'active/databases/vfs.db')).toBe(true);
});

it('RF-W32-asset-top-allowlist: unsynced diagnostics report keys outside the synced directories as invalid', async () => {
  const active = directory();
  const entry = (sha256: string): AssetEntry => ({ sha256, size: 1n, updated_at: '2026-08-24T00:00:00Z', cipher_sha256: null, revision: 0n });
  const manifest = { updated_at: '', entries: new Map([
    ['active/databases/vfs.db', entry('a')], ['app_data/images/x.png', entry('b')], ['active/pdf_ocr_sessions/s.json', entry('c')],
    ['active/images/ok.png', entry('d')], ['app_data/pdf_ocr_sessions/s.json', entry('e')],
  ]) };
  const kinds = Object.fromEntries((await classifyAssets(manifest, active, active, false)).map(item => [item.key, item.kind]));
  expect(kinds).toEqual({
    'active/databases/vfs.db': 'invalidKey', 'app_data/images/x.png': 'invalidKey', 'active/pdf_ocr_sessions/s.json': 'invalidKey',
    'active/images/ok.png': 'downloadPending', 'app_data/pdf_ocr_sessions/s.json': 'downloadPending',
  });
});

it('mobile uploads cannot replace a same-name desktop plugin or claim an unknown partial package', async () => {
  const server = await maliciousServer(), active = directory();
  const desktop = Buffer.from(JSON.stringify({ platforms: ['desktop'], native: true }));
  const mobile = Buffer.from(JSON.stringify({ platforms: ['mobile'] }));
  const old = Buffer.from('desktop data');
  await server.publish({
    'app_data/plugins/desktop/manifest.json': desktop,
    'app_data/plugins/desktop/data.txt': old,
    'app_data/plugins/unknown/data.txt': old,
    'app_data/plugins/retry/data.txt': Buffer.from('same'),
  }, '2020-01-01T00:00:00Z');
  for (const name of ['desktop', 'unknown', 'retry']) {
    const dir = join(active, 'plugins', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'manifest.json'), mobile);
    writeFileSync(join(dir, 'data.txt'), name === 'retry' ? 'same' : 'mobile data');
  }
  const result = await syncAssetDirectories(server.cloud, active, active, 'Upload', { ...server.options, mobile: true });
  expect(result.upload_failures).toHaveLength(2);
  expect(result.uploaded).toBe(1);
  const { entries } = await downloadAssetsManifest(server.cloud, server.options);
  expect(entries.get('app_data/plugins/desktop/manifest.json')?.sha256).toBe(sha(desktop));
  expect(entries.get('app_data/plugins/desktop/data.txt')?.sha256).toBe(sha(old));
  expect(entries.get('app_data/plugins/unknown/data.txt')?.sha256).toBe(sha(old));
  expect(entries.has('app_data/plugins/unknown/manifest.json')).toBe(false);
  expect(entries.get('app_data/plugins/retry/manifest.json')?.sha256).toBe(sha(mobile));
});

it('leaves a mobile plugin manifest available to retry a locked deletion and never removes a native package', async () => {
  const active = directory(), tombstones: AssetTombstones = { entries: {}, updated_at: '' };
  const server = await maliciousServer(tombstones);
  const files: Record<string, Buffer> = {};
  for (const name of ['mobile', 'native']) {
    const prefix = 'app_data/plugins/' + name + '/';
    files[prefix + 'manifest.json'] = Buffer.from(JSON.stringify({ platforms: ['mobile'], native: name === 'native' }));
    files[prefix + 'lesson.md'] = Buffer.from('lesson ' + name);
  }
  for (const [key, bytes] of Object.entries(files)) {
    const target = assetLocalPath(active, active, key)!;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    tombstones.entries[key] = { deleted_at: '2099-01-02T00:00:00Z', device_id: 'peer' };
  }
  await server.publish(files, '2026-01-01T00:00:00Z');
  const run = (includePlugins: boolean) =>
    syncAssetsWithTombstones(server.cloud, active, active, 'Download', { ...server.options, mobile: true, includePlugins });
  const manifest = join(active, 'plugins', 'mobile', 'manifest.json');
  const lesson = join(active, 'plugins', 'mobile', 'lesson.md');
  await run(false);
  expect(existsSync(lesson)).toBe(true);
  server.options.tombstones.downloadAssetTombstonesAfter = async () => [{ entries: {}, updated_at: '' }, []];
  const locked = vi.spyOn(fs, 'rm').mockRejectedValueOnce(new Error('file is locked'));
  try {
    await expect(run(true)).rejects.toThrow('file is locked');
    expect(locked.mock.calls[0]?.[0]).toBe(lesson);
    expect(existsSync(manifest)).toBe(true);
  } finally { locked.mockRestore(); }
  await run(true);
  expect(existsSync(manifest)).toBe(false);
  expect(existsSync(lesson)).toBe(false);
  expect(readFileSync(join(active, 'plugins', 'native', 'lesson.md'), 'utf8')).toBe('lesson native');
  expect(existsSync(join(active, 'plugins', 'native', 'manifest.json'))).toBe(true);
});
