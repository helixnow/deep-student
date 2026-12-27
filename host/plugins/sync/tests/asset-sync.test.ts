import './local-runtime-fixture.ts';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { createBackupCrypto } from '../../../platform/secrets/backup-crypto.ts';
import { createPayloadCodec } from '../src/payload.ts';
import { syncAssetDirectories } from '../src/asset-sync.ts';
import { downloadAssetsManifest, publishAssetManifest, type AssetSyncOptions } from '../src/asset-manifest.ts';
import { scanAssets } from '../src/asset-paths.ts';
import { classifyAssets } from '../src/unsynced-classification.ts';
import { localRuntime } from '../src/local-runtime.ts';
import type { CloudStorage } from '../../sync-providers/api.ts';

const roots: string[] = [];
function directory() { const root = mkdtempSync(join(tmpdir(), 'sync-assets-')); roots.push(root); return root; }
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

it('file_e2ee_asset_roundtrip_and_legacy_rejection', async () => {
  const real = createBackupCrypto();
  const backup = { ...real, createFileCipherSession: (pw: string) => real.createFileCipherSession(pw, { mCost: 8, tCost: 1, pCost: 1 }) };
  const files = new Map<string, Uint8Array>();
  const cloud = {
    providerName: () => 'memory',
    get: async (key: string) => files.get(key) ?? null,
    put: async (key: string, bytes: Uint8Array) => { files.set(key, bytes.slice()); },
    listOutcome: async (prefix: string) => ({ files: [...files].filter(([key]) => key.startsWith(prefix)).map(([key, bytes]) => ({ key, size: bytes.length })), truncated: false }),
    stat: async (key: string) => files.has(key) ? { key, size: files.get(key)!.length } : null,
    putFile: async (key: string, path: string) => { const bytes = readFileSync(path); files.set(key, bytes); return sha(bytes); },
    supportsResumableDownload: () => false,
    getFile: async (key: string, path: string, expected: string) => {
      const bytes = files.get(key)!; if (sha(bytes) !== expected) throw new Error('checksum mismatch');
      mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, bytes); return sha(bytes);
    }, instanceBindingHint: () => 'asset-tests',
  } as unknown as CloudStorage;
  async function options(deviceId: string): Promise<AssetSyncOptions> {
    return { deviceId, codec: await createPayloadCodec(backup, 'shared-pw'), isCancelled: () => false,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      tombstones: { downloadAssetTombstones: async () => ({ entries: {}, updated_at: '' }) },
    };
  }
  const a = await options('a'), b = await options('b'), rootA = directory(), rootB = directory();
  mkdirSync(join(rootA, 'images')); const plain = Buffer.from('png bytes here'); writeFileSync(join(rootA, 'images/pic.png'), plain);
  writeFileSync(join(rootA, 'images/duplicate.png'), plain);
  utimesSync(join(rootA, 'images/pic.png'), 1672531200, 1672531200);
  try {
    expect(await syncAssetDirectories(cloud, rootA, rootA, 'Upload', a)).toEqual({ uploaded: 2, downloaded: 0, upload_failures: [], download_failures: [] });
    const entry = (await downloadAssetsManifest(cloud, a)).entries.get('active/images/pic.png')!;
    const key = entry.object_key!, bytes = files.get(key)!;
    expect(real.isEncryptedBackup(bytes)).toBe(true);
    expect(key).toBe(`data_governance/asset_objects/${sha(bytes)}`);
    expect(entry.cipher_sha256).toBe(sha(bytes)); expect(entry.sha256).toBe(sha(plain));
    expect(await syncAssetDirectories(cloud, rootB, rootB, 'Download', b)).toEqual({ uploaded: 0, downloaded: 2, upload_failures: [], download_failures: [] });
    expect(readFileSync(join(rootB, 'images/pic.png'))).toEqual(plain);
    expect(readFileSync(join(rootB, 'images/duplicate.png'))).toEqual(plain);
    const dest = join(rootB, 'images/pic.png');
    expect(statSync(dest).mtimeMs).toBe(1672531200000);
    writeFileSync(dest, 'unsynced local image');
    utimesSync(dest, 1000, 1000);
    const copy = vi.spyOn(localRuntime(), 'copyFileDurably').mockRejectedValue(new Error('ENOSPC'));
    try {
      const failed = await syncAssetDirectories(cloud, rootB, rootB, 'Download', b);
      expect(copy).toHaveBeenCalled();
      expect(failed.download_failures).toEqual(['active/images/pic.png']);
      expect(readFileSync(dest, 'utf8')).toBe('unsynced local image');
    } finally { copy.mockRestore(); }
    expect((await syncAssetDirectories(cloud, rootB, rootB, 'Download', b)).downloaded).toBe(1);
    expect(readFileSync(dest)).toEqual(plain);

    // Archive extraction can change bytes while preserving size and timestamp.
    const source = join(rootA, 'images/pic.png');
    const changed = Buffer.from('png bytes 0000');
    expect(changed.length).toBe(plain.length);
    expect(sha(changed) < sha(plain)).toBe(true);
    writeFileSync(source, changed);
    utimesSync(source, 1672531200, 1672531200);
    const diverged = await classifyAssets(await downloadAssetsManifest(cloud, a), rootA, rootA, true);
    expect(diverged.map(item => item.key)).toContain('active/images/pic.png');
    expect((await syncAssetDirectories(cloud, rootA, rootA, 'Upload', a)).uploaded).toBe(1);
    expect((await syncAssetDirectories(cloud, rootB, rootB, 'Bidirectional', b)).downloaded).toBe(1);
    expect(readFileSync(dest)).toEqual(changed);
    // An intentional later undo must stay eligible even if the bytes equal the previous base.
    writeFileSync(dest, plain);
    utimesSync(dest, 1672531300, 1672531300);
    expect((await syncAssetDirectories(cloud, rootB, rootB, 'Bidirectional', b)).uploaded).toBe(1);
    expect((await syncAssetDirectories(cloud, rootA, rootA, 'Bidirectional', a)).downloaded).toBe(1);
    expect(readFileSync(source)).toEqual(plain);
    const legacy = Buffer.from('legacy plaintext asset'), legacyKey = `data_governance/asset_objects/${sha(legacy)}`; files.set(legacyKey, legacy);
    const manifest = await downloadAssetsManifest(cloud, a);
    manifest.entries.set('active/images/legacy.png', { sha256: sha(legacy), size: BigInt(legacy.length), updated_at: '2026-01-01T00:00:00Z',
      object_key: legacyKey, base_sha256: null, revision: 1n, device_id: 'legacy', cipher_sha256: null, cipher_size: null });
    await publishAssetManifest(cloud, manifest, a);
    expect((await syncAssetDirectories(cloud, rootB, rootB, 'Download', b)).download_failures).toEqual(['active/images/legacy.png']);
    expect(existsSync(join(rootB, 'images/legacy.png'))).toBe(false);
  } finally { a.codec.dispose(); b.codec.dispose(); }
});

it('asset scans leave interrupted transfers and symbolic links out of the cloud', async () => {
  const root = directory(), dir = join(root, 'images');
  mkdirSync(dir);
  for (const name of ['lesson.png', '.photo.0123456789abcdef.ds-dl.part', '.dsbk-pt-12345678-abcd-4321-8def-123456789012.tmp', 'part.txt']) {
    writeFileSync(join(dir, name), name);
  }
  if (process.platform !== 'win32') {
    writeFileSync(join(root, 'private.txt'), 'local only');
    symlinkSync(join(root, 'private.txt'), join(dir, 'link.txt'));
    symlinkSync(root, join(dir, 'loop'));
    symlinkSync(dir, join(root, 'documents'));
  }
  const [assets] = await scanAssets(root, root);
  expect([...assets.keys()].sort()).toEqual(['active/images/lesson.png', 'active/images/part.txt']);
});
