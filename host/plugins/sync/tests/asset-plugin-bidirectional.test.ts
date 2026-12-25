import './local-runtime-fixture.ts';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { ASSET_MANIFEST_PREFIX, ASSET_OBJECT_PREFIX } from '../src/asset-manifest.ts';
import { syncAssetsWithTombstones } from '../src/file-tombstone-sync.ts';
import { createPayloadCodec } from '../src/payload.ts';
import { readRemoteInstanceId } from '../src/change-availability.ts';
import { insertTestCard, MemoryStorage, onDevice, syncDevice, useDeviceFixtures as registerDeviceFixtures, type SyncResponse } from './pending-convergence.support.ts';

const { initDevice } = registerDeviceFixtures();
const progress = 'data_governance_run_sync_with_progress';
const manifest = '{"platforms":["desktop"]}';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const object = (text: string) => ASSET_OBJECT_PREFIX + '/' + hash(text);

async function setup(command = progress) {
  const cloud = new MemoryStorage('webdav'), device = await initDevice('reader', cloud);
  const dir = join(device.dir, 'plugins/demo'), entry = join(dir, 'entry.js');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'manifest.json'), manifest);
  writeFileSync(entry, 'original');
  utimesSync(entry, 1700000000, 1700000000);
  // Establish a real record root, target binding and installed package before the fault.
  const doc = await onDevice(device, async ({ host, storage, settings }) => {
    settings.save('sync.include_plugins', 'true');
    insertTestCard(storage);
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBeGreaterThan(0);
    return join(storage.locations.activeDir, 'documents/ordinary.txt');
  });
  expect(cloud.text(object(manifest))).toBe(manifest);
  await cloud.delete(object(manifest));
  const updated_at = '2025-01-01T00:00:00Z';
  const entries = { 'active/documents/ordinary.txt': {
    sha256: hash('ordinary'), object_key: object('ordinary'), size: 8, revision: 1, updated_at, device_id: 'other',
  } };
  await cloud.put(object('ordinary'), Buffer.from('ordinary'));
  await cloud.put(ASSET_MANIFEST_PREFIX + '/other.json', Buffer.from(JSON.stringify({ updated_at, entries })));
  const run = (direction = 'bidirectional') => onDevice(device, ({ host }) => host.invoke<SyncResponse>(command, { direction }));
  const restore = () => cloud.put(object(manifest), Buffer.from(manifest));
  return { cloud, device, dir, entry, doc, run, restore };
}

it.each([progress, 'data_governance_run_sync'])('%s isolates a missing plugin object across restarts', async command => {
  const { cloud, dir, doc, entry, run, restore } = await setup(command);
  expect(existsSync(doc)).toBe(false);
  for (let pass = 0; pass < 2; pass++) {
    const result = await run();
    expect(result.success).toBe(false);
    expect(result.error_message).toContain('1 个下载失败');
    expect(readFileSync(doc, 'utf8')).toBe('ordinary');
    expect(readFileSync(join(dir, 'manifest.json'), 'utf8')).toBe(manifest);
    expect(readFileSync(entry, 'utf8')).toBe('original');
    expect(cloud.bytes(object(manifest))).toBeNull();
  }
  await restore();
  expect(await run()).toMatchObject({ success: true });
  expect(readFileSync(doc, 'utf8')).toBe('ordinary');
});

it('does not report skipped edits as synced if the manifest reappears between legs', async () => {
  const { cloud, dir, doc, run, restore } = await setup();
  writeFileSync(join(dir, 'pending.js'), 'pending');
  const get = cloud.get.bind(cloud);
  cloud.get = async key => {
    const bytes = await get(key);
    if (key === object(manifest) && bytes === null) await restore();
    return bytes;
  };
  expect(await run()).toMatchObject({ success: false });
  expect(readFileSync(doc, 'utf8')).toBe('ordinary');
  expect(cloud.bytes(object('pending'))).toBeNull();
  expect(await run()).toMatchObject({ success: true });
  expect(cloud.text(object('pending'))).toBe('pending');
});

it('holds a queued plugin deletion until its package is readable', async () => {
  const { cloud, device, entry, doc, restore } = await setup();
  rmSync(entry);
  await onDevice(device, async ({ host, storage }) => {
    const db = storage.database('vfs'), key = 'app_data/plugins/demo/entry.js';
    const pending = () => db.pluck('SELECT COUNT(*) FROM __asset_deletion_queue WHERE key=?', [key]);
    db.run('INSERT INTO __asset_deletion_queue(key) VALUES (?)', [key]);
    const result = await host.invoke<SyncResponse>(progress, { direction: 'bidirectional' });
    expect(result.success).toBe(false);
    expect(readFileSync(doc, 'utf8')).toBe('ordinary');
    expect(pending()).toBe(1);
    expect(cloud.text(object('original'))).toBe('original');
    expect(existsSync(entry)).toBe(false);
    await restore();
    await syncDevice(host, 'bidirectional');
    expect(pending()).toBe(0);
    expect(cloud.bytes(object('original'))).toBeNull();
  });
});

it('holds the deletion cursor and ignores a late deletion of a deferred plugin until retry', async () => {
  const { cloud, device, entry, doc, restore } = await setup();
  await onDevice(device, async ({ host }) => {
    const { tombstones, state } = host.ctx.syncSupport;
    const instance = (await readRemoteInstanceId(cloud))!;
    const cursor = () => state.getTombstoneWatermark(instance, 'legacy', 'assets');
    const deleted_at = new Date().toISOString();
    const row = { device_id: 'legacy', deleted_at };
    const ordinary = { 'active/images/old.png': row };
    const publish = (entries: typeof ordinary) => cloud.put(tombstones.LEGACY_ASSET_TOMBSTONE_KEY,
      Buffer.from(JSON.stringify({ entries, updated_at: deleted_at })));
    await publish(ordinary);
    const get = cloud.get.bind(cloud);
    cloud.get = async key => {
      const bytes = await get(key);
      if (key === object(manifest) && !bytes) {
        const both = { ...ordinary, 'app_data/plugins/demo/entry.js': row };
        await publish(both);
      }
      return bytes;
    };
    expect(cursor()).toBe(0n);
    const result = await host.invoke<SyncResponse>(progress, { direction: 'bidirectional' });
    expect(result.success).toBe(false);
    expect(readFileSync(doc, 'utf8')).toBe('ordinary');
    expect(readFileSync(entry, 'utf8')).toBe('original');
    expect(cursor()).toBe(0n);
    await restore();
    await syncDevice(host, 'bidirectional');
    expect(cursor()).toBeGreaterThan(0n);
    expect(existsSync(entry)).toBe(false);
  });
});

it.each(['rate limit', 'read error', 'plugin decode', 'index decode', 'upload only'])(
  'does not bypass the upload barrier for %s', async fault => {
    const { cloud, doc, run } = await setup();
    let expected = 'plugins/demo/';
    if (fault === 'index decode') {
      await cloud.put(ASSET_MANIFEST_PREFIX + '/other.json', Buffer.from('DSBK'));
      expected = 'E_SYNC_E2EE_PASSWORD_REQUIRED';
    } else if (fault === 'plugin decode') {
      await cloud.put(object(manifest), Buffer.from('DSBK'));
    } else if (fault !== 'upload only') {
      const get = cloud.get.bind(cloud);
      if (fault === 'rate limit') expected = 'E_CLOUD_RATE_LIMITED';
      cloud.get = async key => {
        if (key === object(manifest)) throw new Error(fault === 'rate limit' ? '[E_CLOUD_RATE_LIMITED]' : 'ECONNRESET');
        return get(key);
      };
    }
    const result = await run(fault === 'upload only' ? 'upload' : 'bidirectional');
    expect(result.success).toBe(false);
    expect(result.error_message).toContain(expected);
    expect(existsSync(doc)).toBe(false);
  },
);

it('counts an ordinary failure separately from a corrupt plugin object', async () => {
  const { cloud, entry, doc, run } = await setup();
  await cloud.put(object(manifest), Buffer.from('corrupt'));
  await cloud.put(object('ordinary'), Buffer.from('bad body'));
  writeFileSync(entry, 'new');
  const first = await run();
  expect(first.success).toBe(false);
  expect(first.error_message).toContain('2 个下载失败');
  expect(existsSync(doc)).toBe(false);
  await cloud.put(object('ordinary'), Buffer.from('ordinary'));
  const second = await run();
  expect(second.success).toBe(false);
  expect(second.error_message).toContain('1 个下载失败');
  expect(readFileSync(doc, 'utf8')).toBe('ordinary');
  expect(cloud.text(object(manifest))).toBe('corrupt');
  expect(cloud.bytes(object('new'))).toBeNull();
  expect(readFileSync(entry, 'utf8')).toBe('new');
});

it('does not ignore an ordinary upload failure alongside a missing manifest', async () => {
  const { cloud, device, doc } = await setup();
  const put = cloud.putFile.bind(cloud);
  cloud.putFile = async (...args) => {
    if (args[0] === object('unsent')) throw new Error('lost connection');
    return put(...args);
  };
  const result = await onDevice(device, ({ host, storage }) => {
    mkdirSync(join(storage.locations.activeDir, 'documents'), { recursive: true });
    writeFileSync(join(storage.locations.activeDir, 'documents/local.txt'), 'unsent');
    return host.invoke<SyncResponse>(progress, { direction: 'bidirectional' });
  });
  expect(result.success).toBe(false);
  expect(result.error_message).toContain('1 个上传失败');
  expect(cloud.bytes(object('unsent'))).toBeNull();
  expect(existsSync(doc)).toBe(false);
});

const pluginFile = 'app_data/plugins/demo/entry.js';
const pluginManifest = 'app_data/plugins/demo/manifest.json';
async function markFrom(cloud: MemoryStorage, writer: string, ...keys: string[]) {
  const peer = await initDevice(writer, cloud);
  await onDevice(peer, async ({ host, settings }) => {
    settings.save('sync.include_plugins', 'true');
    for (const key of keys) await host.invoke('data_governance_mark_asset_deleted', { cloudConfig: {}, key });
  });
}

it('defers an existing plugin tombstone before reclaiming either copy of the file', async () => {
  const { cloud, device, entry, doc, run, restore } = await setup();
  const ordinary = join(dirname(doc), 'obsolete.txt');
  mkdirSync(dirname(doc), { recursive: true });
  writeFileSync(ordinary, 'original');
  const updated_at = '2023-11-14T22:13:20Z';
  const shared = { sha256: hash('original'), object_key: object('original'), size: 8, updated_at };
  await cloud.put(ASSET_MANIFEST_PREFIX + '/shared.json', Buffer.from(JSON.stringify({
    entries: { 'active/documents/obsolete.txt': shared }, updated_at,
  })));
  utimesSync(ordinary, 1700000000, 1700000000);
  await onDevice(device, async ({ host }) => {
    const deleted_at = new Date().toISOString();
    const row = { device_id: 'legacy', deleted_at };
    const entries = { 'active/documents/obsolete.txt': row, [pluginFile]: row };
    await cloud.put(host.ctx.syncSupport.tombstones.LEGACY_ASSET_TOMBSTONE_KEY,
      Buffer.from(JSON.stringify({ entries, updated_at: deleted_at })));
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await run()).toMatchObject({ success: false, error_message: expect.stringContaining('1 个下载失败') });
    expect(readFileSync(entry, 'utf8')).toBe('original');
    expect(cloud.text(object('original'))).toBe('original');
    expect(cloud.deleted).not.toContain(object('original'));
    expect(existsSync(ordinary)).toBe(false);
    expect(readFileSync(doc, 'utf8')).toBe('ordinary');
  }
  await restore();
  expect(await run()).toMatchObject({ success: true });
  expect(existsSync(entry)).toBe(false);
  expect(cloud.bytes(object('original'))).toBeNull();
});

it('holds both writers of a deferred path, including an event-only writer, but releases the document writer', async () => {
  const { cloud, device, entry, run, restore } = await setup();
  await markFrom(cloud, 'plugin-peer', pluginFile);
  // A newer marker for the same path hides the event-only writer in the merged delta.
  await markFrom(cloud, 'other-plugin-peer', pluginFile);
  await markFrom(cloud, 'doc-peer', 'active/documents/old.txt');
  const instance = (await readRemoteInstanceId(cloud))!;
  await onDevice(device, async ({ host }) => {
    const marker = host.ctx.syncSupport.tombstones.assetDeviceTombstoneKey('plugin-peer');
    expect(cloud.text(marker)).toContain(pluginFile);
    await cloud.delete(marker);
  });
  expect(await run()).toMatchObject({ success: false });
  await onDevice(device, async ({ host }) => {
    const cursor = (source: string) => host.ctx.syncSupport.state.getTombstoneWatermark(instance, source, 'assets');
    expect.soft(cursor('event:plugin-peer')).toBe(0n);
    expect.soft(cursor('event:other-plugin-peer')).toBe(0n);
    expect.soft(cursor('other-plugin-peer')).toBe(0n);
    expect.soft(cursor('event:doc-peer')).toBe(1n);
    expect.soft(cursor('doc-peer')).toBeGreaterThan(0n);
    expect.soft(existsSync(entry)).toBe(true);
    expect.soft(cloud.text(object('original'))).toBe('original');
    await restore();
    await syncDevice(host, 'bidirectional');
    expect(cursor('event:plugin-peer')).toBe(1n);
    expect(cursor('event:other-plugin-peer')).toBe(1n);
    expect(cursor('other-plugin-peer')).toBeGreaterThan(0n);
    expect(existsSync(entry)).toBe(false);
    expect(cloud.bytes(object('original'))).toBeNull();
  });
});

it('allows a complete package deletion even when the retired manifest object is gone', async () => {
  const { cloud, dir, entry, doc, run } = await setup();
  await markFrom(cloud, 'uninstall', pluginFile, pluginManifest);
  expect(await run()).toMatchObject({ success: true });
  expect(existsSync(entry)).toBe(false);
  expect(existsSync(join(dir, 'manifest.json'))).toBe(false);
  expect(cloud.bytes(object('original'))).toBeNull();
  expect(readFileSync(doc, 'utf8')).toBe('ordinary');
});

it('keeps a mobile installation intact when the cloud package is desktop-only', async () => {
  const { cloud, device, dir, entry, doc, restore } = await setup();
  await restore();
  writeFileSync(join(dir, 'manifest.json'), '{"platforms":["mobile"]}');
  await markFrom(cloud, 'desktop', pluginFile);
  await onDevice(device, async ({ host, storage }) => {
    const { tombstones, state } = host.ctx.syncSupport;
    const codec = await createPayloadCodec(undefined, null);
    try {
      const result = await syncAssetsWithTombstones(cloud, storage.locations.activeDir, device.dir, 'Download', {
        mobile: true, includePlugins: true, deviceId: device.deviceId, codec, tombstones,
        openState: () => state, isCancelled: () => false, logger: host.ctx.logger('sync'),
      });
      expect(result).toMatchObject({ uploaded: 0, downloaded: 1, upload_failures: [], download_failures: [] });
    } finally { codec.dispose(); }
  });
  expect(readFileSync(entry, 'utf8')).toBe('original');
  expect(readFileSync(doc, 'utf8')).toBe('ordinary');
});

it.each(['rate limit', 'read error', 'decode'])('protects tombstoned bytes on a manifest %s', async fault => {
  const { cloud, entry, doc, run } = await setup();
  await markFrom(cloud, 'deleter', pluginFile);
  let reads = 0;
  const get = cloud.get.bind(cloud);
  cloud.get = async key => {
    if (key !== object(manifest)) return get(key);
    reads++;
    if (fault === 'decode') return Buffer.from('DSBK');
    throw new Error(fault === 'rate limit' ? '[E_CLOUD_RATE_LIMITED]' : 'ECONNRESET');
  };
  const result = await run();
  expect(result.success).toBe(false);
  expect(result.error_message).toContain(fault === 'rate limit' ? 'E_CLOUD_RATE_LIMITED' : 'plugins/demo/');
  expect(reads).toBe(1);
  expect(existsSync(doc)).toBe(false);
  expect(readFileSync(entry, 'utf8')).toBe('original');
  expect(cloud.text(object('original'))).toBe('original');
});

it.each(['missing object', 'missing entry'])('holds a hidden manifest-only source until the plugin is verified (%s)', async fault => {
  const { cloud, device, entry, doc, run, restore } = await setup();
  const index = cloud.keys().find(key => key.startsWith(ASSET_MANIFEST_PREFIX + '/') && cloud.text(key)?.includes(pluginManifest))!;
  const original = cloud.bytes(index)!;
  if (fault === 'missing entry') {
    const partial = JSON.parse(cloud.text(index)!);
    delete partial.entries[pluginManifest];
    await cloud.put(index, Buffer.from(JSON.stringify(partial)));
  }
  const instance = (await readRemoteInstanceId(cloud))!;
  // The old client publishes a per-device manifest only. A newer event wins the path merge.
  await onDevice(device, async ({ host }) => {
    const key = host.ctx.syncSupport.tombstones.assetDeviceTombstoneKey('v3');
    const deleted_at = '2025-01-01T00:00:00Z';
    const entries = { [pluginFile]: { device_id: 'v3', deleted_at } };
    await cloud.put(key, Buffer.from(JSON.stringify({ entries, updated_at: deleted_at })));
  });
  await markFrom(cloud, 'newer', pluginFile);
  await markFrom(cloud, 'ordinary', 'active/documents/obsolete.txt');
  const result = await run();
  await onDevice(device, async ({ host }) => {
    const cursor = (source: string) => host.ctx.syncSupport.state.getTombstoneWatermark(instance, source, 'assets');
    expect.soft(result.success).toBe(false);
    expect.soft(cursor('v3')).toBe(0n);
    expect.soft(cursor('newer')).toBe(0n);
    expect.soft(cursor('event:newer')).toBe(0n);
    expect.soft(cursor('event:ordinary')).toBe(1n);
    expect.soft(cursor('ordinary')).toBeGreaterThan(0n);
    expect.soft(readFileSync(doc, 'utf8')).toBe('ordinary');
    expect.soft(existsSync(entry) && readFileSync(entry, 'utf8')).toBe('original');
    expect.soft(cloud.text(object('original'))).toBe('original');
    if (fault === 'missing entry') await cloud.put(index, original);
    await restore();
    await syncDevice(host, 'bidirectional');
    expect(cursor('v3')).toBeGreaterThan(0n);
    expect(cursor('newer')).toBeGreaterThan(0n);
    expect(cursor('event:newer')).toBe(1n);
    expect(existsSync(entry)).toBe(false);
    expect(cloud.bytes(object('original'))).toBeNull();
  });
});

it('isolates a divergent partial plugin while transferring unrelated documents and records', async () => {
  const { cloud, device, entry, doc, run } = await setup();
  const index = cloud.keys().find(key => key.startsWith(ASSET_MANIFEST_PREFIX + '/') && cloud.text(key)?.includes(pluginManifest))!;
  const partial = JSON.parse(cloud.text(index)!);
  delete partial.entries[pluginManifest];
  await cloud.put(index, Buffer.from(JSON.stringify(partial)));
  writeFileSync(entry, 'local edit');
  mkdirSync(dirname(doc), { recursive: true });
  writeFileSync(join(dirname(doc), 'local.txt'), 'local document');
  await onDevice(device, async ({ host }) => {
    await host.invoke('notes_create', { note: { title: '独立笔记', content_md: '普通正文' } });
  });
  const result = await run();
  expect(result.success).toBe(false);
  expect(result.changes_uploaded).toBeGreaterThan(0);
  expect(readFileSync(doc, 'utf8')).toBe('ordinary');
  expect(cloud.text(object('local document'))).toBe('local document');
  expect(readFileSync(entry, 'utf8')).toBe('local edit');
  expect(cloud.text(object('original'))).toBe('original');
  expect(cloud.bytes(object('local edit'))).toBeNull();
});

it('holds a deletion when the manifest is absent locally and missing in the remote index', async () => {
  const { cloud, device, dir, entry, doc, run } = await setup();
  rmSync(join(dir, 'manifest.json'));
  const index = cloud.keys().find(key => key.startsWith(ASSET_MANIFEST_PREFIX + '/') && cloud.text(key)?.includes(pluginManifest))!;
  const partial = JSON.parse(cloud.text(index)!);
  delete partial.entries[pluginManifest];
  await cloud.put(index, Buffer.from(JSON.stringify(partial)));
  await markFrom(cloud, 'writer', pluginFile);
  const instance = (await readRemoteInstanceId(cloud))!;
  expect((await run()).success).toBe(false);
  await onDevice(device, async ({ host }) => {
    for (const source of ['writer', 'event:writer']) {
      expect(host.ctx.syncSupport.state.getTombstoneWatermark(instance, source, 'assets')).toBe(0n);
    }
    expect(readFileSync(entry, 'utf8')).toBe('original');
    expect(cloud.text(object('original'))).toBe('original');
    expect(readFileSync(doc, 'utf8')).toBe('ordinary');
  });
});
