import './local-runtime-fixture.ts';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ASSET_MANIFEST_PREFIX, ASSET_OBJECT_PREFIX } from '../src/asset-manifest.ts';
import { readRemoteInstanceId } from '../src/change-availability.ts';
import { MemoryStorage, onDevice, syncDevice, useDeviceFixtures as registerDeviceFixtures, type DeviceHost } from './pending-convergence.support.ts';

const { initDevice } = registerDeviceFixtures();
const image = 'active/notes_assets/_global/demo/image.png';
const copy = 'active/documents/image.png', text = 'active/documents/independent.txt';
const photo = 'original bytes', words = 'unrelated text';
const object = (body: string) => ASSET_OBJECT_PREFIX + '/' + createHash('sha256').update(body).digest('hex');
const local = (root: string, key: string) => join(root, key.slice('active/'.length));

async function setup() {
  const cloud = new MemoryStorage('webdav');
  const author = await initDevice('author', cloud), receiver = await initDevice('receiver', cloud);
  await onDevice(author, async ({ host, storage }) => {
    await host.invoke('notes_create', { note: { title: '尚未接收的记录', content_md: '正文' } });
    for (const [key, body] of [[image, photo], [copy, photo], [text, words]] as const) {
      const file = local(storage.locations.activeDir, key);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, body);
      utimesSync(file, 1700000000, 1700000000);
    }
    await syncDevice(host, 'upload');
  });
  expect(cloud.text(object(photo))).toBe(photo);
  expect(cloud.text(object(words))).toBe(words);
  const instance = (await readRemoteInstanceId(cloud))!;
  const cursor = (host: DeviceHost, writer: string) =>
    host.ctx.syncSupport.state.getTombstoneWatermark(instance, 'event:' + writer, 'assets');
  const publish = async (writer: string, keys: string[], interrupted = true) => {
    const device = await initDevice(writer, cloud);
    await onDevice(device, async ({ host }) => {
      const marker = host.ctx.syncSupport.tombstones.assetDeviceTombstoneKey(writer);
      const put = cloud.put.bind(cloud);
      const fault = vi.spyOn(cloud, 'put').mockImplementation(async (name, data) => {
        if (interrupted && name === marker) throw new Error('manifest interrupted');
        await put(name, data);
      });
      try {
        for (const key of keys) {
          const mark = host.invoke('data_governance_mark_asset_deleted', { cloudConfig: {}, key });
          if (interrupted) await expect(mark).rejects.toContain('manifest interrupted');
          else await mark;
        }
      } finally { fault.mockRestore(); }
      if (interrupted) expect(cloud.bytes(marker)).toBeNull();
    });
  };
  return { cloud, receiver, cursor, publish };
}

it('holds both writers of a deferred image while acknowledging independent document events', async () => {
  const { cloud, receiver, cursor, publish } = await setup();
  await publish('one', [image]);
  await publish('two', [image]);
  await publish('docs', [copy, text]);
  await onDevice(receiver, async ({ host }) => {
    expect((await syncDevice(host, 'upload')).changes_downloaded).toBe(0);
    expect(cloud.text(object(photo))).toBe(photo);
    expect(cloud.bytes(object(words))).toBeNull();
    expect(cursor(host, 'docs')).toBe(2n);
    expect.soft(cursor(host, 'one')).toBe(0n);
    expect.soft(cursor(host, 'two')).toBe(0n);
  });
  await onDevice(receiver, async ({ host }) => {
    await syncDevice(host, 'bidirectional');
    expect(cursor(host, 'one')).toBe(1n);
    expect(cursor(host, 'two')).toBe(1n);
    expect(cloud.bytes(object(photo))).toBeNull();
  });
}, 120_000);

it('reclaims the older event after a legacy writer expires a newer overlapping marker', async () => {
  const { cloud, receiver, cursor, publish } = await setup();
  await publish('one', [image]);
  await publish('docs', [copy, text]);
  await onDevice(receiver, async ({ host }) => {
    const legacy = host.ctx.syncSupport.tombstones.LEGACY_ASSET_TOMBSTONE_KEY;
    const deleted_at = new Date(Date.now() + 1000).toISOString();
    await cloud.put(legacy, Buffer.from(JSON.stringify({
      entries: { [image]: { device_id: 'previous', deleted_at } }, updated_at: deleted_at,
    })));
    await syncDevice(host, 'upload');
    expect(cloud.text(object(photo))).toBe(photo);
    expect(cloud.bytes(object(words))).toBeNull();
    expect(cursor(host, 'docs')).toBe(2n);
    expect.soft(cursor(host, 'one')).toBe(0n);
    const instance = (await readRemoteInstanceId(cloud))!;
    expect(host.ctx.syncSupport.state.getTombstoneWatermark(instance, 'legacy', 'assets')).toBe(0n);
    await cloud.put(legacy, Buffer.from(JSON.stringify({ entries: {}, updated_at: deleted_at })));
  });
  await onDevice(receiver, async ({ host }) => {
    await syncDevice(host, 'bidirectional');
    expect(cursor(host, 'one')).toBe(1n);
    expect(cloud.bytes(object(photo))).toBeNull();
  });
}, 120_000);

it('reclaims an event-only document after download, reopen and upload', async () => {
  const { cloud, receiver, cursor, publish } = await setup();
  await publish('docs', [text]);
  await onDevice(receiver, async ({ host }) => {
    await syncDevice(host, 'download');
    expect(cloud.text(object(words))).toBe(words);
    expect.soft(cursor(host, 'docs')).toBe(0n);
  });
  await onDevice(receiver, async ({ host }) => {
    await syncDevice(host, 'upload');
    expect(cursor(host, 'docs')).toBe(1n);
    expect(cloud.bytes(object(words))).toBeNull();
    expect(cloud.text(object(photo))).toBe(photo);
  });
}, 120_000);

it('stops at the first deferred sequence and keeps a restored image on retry', async () => {
  const { cloud, receiver, cursor, publish } = await setup();
  await publish('mixed', [text, image, copy]);
  await publish('other', [image], false);
  await onDevice(receiver, async ({ host }) => {
    await syncDevice(host, 'upload');
    expect(cloud.bytes(object(words))).toBeNull();
    expect(cloud.text(object(photo))).toBe(photo);
    expect.soft(cursor(host, 'mixed')).toBe(1n);
    expect(cursor(host, 'other')).toBe(0n);
  });
  const manifest = cloud.keys().find(key => key.startsWith(ASSET_MANIFEST_PREFIX + '/'))!;
  const original = JSON.parse(cloud.text(manifest)!).entries[image];
  expect(original.object_key).toBe(object(photo));
  const updated_at = new Date(Date.now() + 1000).toISOString();
  await cloud.put(ASSET_MANIFEST_PREFIX + '/undo.json', Buffer.from(JSON.stringify({
    updated_at, entries: { [image]: { ...original, revision: original.revision + 1, updated_at } },
  })));
  await onDevice(receiver, async ({ host, storage }) => {
    const restored = local(storage.locations.activeDir, image);
    await syncDevice(host, 'bidirectional');
    expect(cursor(host, 'mixed')).toBe(3n);
    expect(cursor(host, 'other')).toBe(1n);
    expect(readFileSync(restored, 'utf8')).toBe(photo);
    expect(existsSync(local(storage.locations.activeDir, copy))).toBe(false);
    expect(cloud.text(object(photo))).toBe(photo);
    expect(cloud.deleted).not.toContain(object(photo));
  });
}, 120_000);

it('does not acknowledge a manifest-only deletion on download or failed remote removal', async () => {
  const { cloud, receiver } = await setup();
  const instance = (await readRemoteInstanceId(cloud))!;
  const cursor = (host: DeviceHost) => host.ctx.syncSupport.state.getTombstoneWatermark(instance, 'old', 'assets');
  await onDevice(receiver, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const path = local(storage.locations.activeDir, text);
    expect(readFileSync(path, 'utf8')).toBe(words);
    utimesSync(path, 1700000000, 1700000000);
    const key = host.ctx.syncSupport.tombstones.assetDeviceTombstoneKey('old');
    const deleted_at = new Date().toISOString();
    const entries = { [text]: { device_id: 'old', deleted_at } };
    await cloud.put(key, Buffer.from(JSON.stringify({ entries, updated_at: deleted_at })));
    await syncDevice(host, 'download');
    expect(existsSync(path)).toBe(false);
    expect(cloud.text(object(words))).toBe(words);
    expect.soft(cursor(host)).toBe(0n);
  });
  await onDevice(receiver, async ({ host }) => {
    const remove = cloud.delete.bind(cloud);
    const fault = vi.spyOn(cloud, 'delete').mockImplementation(async key => {
      if (key === object(words)) throw new Error('retry deletion');
      return remove(key);
    });
    try {
      const result = await host.invoke('data_governance_run_sync', { direction: 'upload' });
      expect(result).toMatchObject({ success: false, error_message: expect.stringContaining('retry deletion') });
    } finally { fault.mockRestore(); }
    expect(cloud.text(object(words))).toBe(words);
    expect.soft(cursor(host)).toBe(0n);
  });
  await onDevice(receiver, async ({ host, storage }) => {
    await syncDevice(host, 'upload');
    expect(cursor(host)).toBeGreaterThan(0n);
    expect(cloud.bytes(object(words))).toBeNull();
    expect(readFileSync(local(storage.locations.activeDir, image), 'utf8')).toBe(photo);
  });
});
