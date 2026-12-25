import './local-runtime-fixture.ts';
import { expect, it } from 'vitest';
import type { StorageService } from '../../../platform/storage/api.ts';
import { deviceManifestKey } from '../src/remote-manifest.ts';
import {
  MemoryStorage, onDevice, syncDevice, useDeviceFixtures as registerDeviceFixtures, type DeviceSpec, type SyncResponse,
} from './pending-convergence.support.ts';
import {
  DelayedStorage, expectFailure, expectSettled, initial, interrupt, manifest, payload, pending,
  plain, progress, receipts, seed, shards,
} from './uploadReceiptRecovery.fixture.ts';

const { initDevice } = registerDeviceFixtures();

function expectPlans(storage: StorageService, count: number, editedAt?: string) {
  const db = storage.database('vfs');
  expect(db.pluck("SELECT count(*) FROM todo_lists WHERE id LIKE 'list-%'")).toBe(count);
  expect(db.all(`SELECT id,title,updated_at,local_version FROM todo_lists WHERE id LIKE 'list-%'
    AND (title != 'Plan ' || substr(id,6) OR updated_at != ?1 OR local_version != 7 OR deleted_at IS NOT NULL)
    ORDER BY id LIMIT 5`, [initial])).toEqual(editedAt
    ? [{ id: 'list-500', title: 'Peer revision', updated_at: editedAt, local_version: 8 }] : []);
}

// Read the recovered data before adding another edit. Reopening both ends again
// catches cursors or receipts that only appeared settled in the previous host.
async function continueOnWriter(writer: DeviceSpec, reader: DeviceSpec) {
  const before = shards(writer);
  await onDevice(writer, async ({ host, storage }) => {
    const db = storage.database('vfs');
    const list = host.ctx.vfsRepo.todos.getTodoList(db, 'list-1')!;
    host.ctx.vfsRepo.todos.updateTodoListIfVersion(db, list.id, { title: 'After restart' }, list.updatedAt);
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(1);
  });
  expect(shards(writer).slice(0, -1)).toEqual(before);
  await expectSettled(writer, before.length + 1);
  await onDevice(reader, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    expect(host.ctx.vfsRepo.todos.getTodoList(storage.database('vfs'), 'list-1')?.title).toBe('After restart');
  });
}

it.each([
  [plain, progress, 1005],
  [plain, progress, 2005],
  [progress, plain, 1005],
  [progress, plain, 2005],
] as const)('replays the exact rejected FTP shard across %s → %s with %i lists', async (first, retry, count) => {
  const cloud = new MemoryStorage('ftp');
  const writer = await initDevice('writer', cloud);
  await seed(writer, count);
  const original = await interrupt(writer, first, 1n);
  expect(original.body.changes).toHaveLength(first === plain ? count : 1000);
  await onDevice(writer, async ({ host, storage }) => {
    expect(pending(storage)).toEqual([count, 0]);
    const result = await host.invoke<SyncResponse>(retry, { direction: 'upload' });
    expect(result, result.error_message ?? '').toMatchObject({ success: true, changes_uploaded: count });
  });
  const keys = shards(writer);
  expect(keys[0]).toBe(original.key);
  expect(cloud.bytes(original.key)).toEqual(original.bytes);
  expect(cloud.putLog.filter(key => keys.includes(key))).toEqual(keys);
  const bodies = await Promise.all(keys.map(key => payload(cloud.bytes(key)!)));
  expect(bodies.map(body => body.changes.length)).toEqual(first === plain ? [count] : [1000, count - 1000]);
  const rows = bodies.flatMap(body => body.changes);
  expect(rows).toHaveLength(count);
  expect(new Set(rows.map(row => row.record_id))).toEqual(new Set(Array.from({ length: count }, (_, i) => `list-${i + 1}`)));
  await expectSettled(writer, keys.length);
  const reader = await initDevice('reader', cloud);
  await onDevice(reader, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    expectPlans(storage, count);
  });
  await continueOnWriter(writer, reader);
}, 60_000);

it('recovers 1000 reviews under the original FTP key before acknowledging one new vfs row', async () => {
  const cloud = new MemoryStorage('ftp');
  const writer = await initDevice('writer', cloud);
  await seed(writer, 1000, 1000);
  const original = await interrupt(writer, progress, 2n);
  const [first] = shards(writer);
  const committed = cloud.bytes(first!)!;
  expect((await payload(committed)).changes).toHaveLength(1000);
  expect(original.body.changes).toHaveLength(1000);
  expect(new Set(original.body.changes.map(row => row.database_name))).toEqual(new Set(['mistakes']));
  await onDevice(writer, async ({ host, storage }) => {
    storage.database('vfs').run(`INSERT INTO todo_lists(id,title,created_at,updated_at)
      VALUES ('extra-vfs','New plan','2025-01-02T00:00:00Z','2025-01-02T00:00:00Z')`);
    expect(pending(storage)).toEqual([1001, 1000]);
    const result = await host.invoke<SyncResponse>(progress, { direction: 'upload' });
    expect(result, result.error_message ?? '').toMatchObject({ success: true, changes_uploaded: 1001 });
  });
  await expectSettled(writer, 3);
  const keys = shards(writer);
  expect(keys.slice(0, 2)).toEqual([first, original.key]);
  expect(cloud.putLog.filter(key => keys.includes(key))).toEqual(keys);
  expect(cloud.bytes(first!)).toEqual(committed);
  expect(cloud.bytes(original.key)).toEqual(original.bytes);
  expect((await payload(cloud.bytes(keys[2]!)!)).changes).toMatchObject([
    { database_name: 'vfs', record_id: 'extra-vfs', data: { title: 'New plan' } },
  ]);
  const reader = await initDevice('reader', cloud);
  await onDevice(reader, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    expectPlans(storage, 1000);
    expect(host.ctx.vfsRepo.todos.getTodoList(storage.database('vfs'), 'extra-vfs')?.title).toBe('New plan');
    const db = storage.database('mistakes');
    expect(db.pluck('SELECT count(*) FROM review_sessions')).toBe(1000);
    expect(db.all(`SELECT id,title,updated_at,local_version FROM review_sessions
      WHERE title != 'Review ' || substr(id,6) OR updated_at != ?1 OR local_version != 3 OR deleted_at IS NOT NULL
      OR start_date != '2025-01-01' OR end_date != '2025-01-02' LIMIT 5`, [initial])).toEqual([]);
  });
  await continueOnWriter(writer, reader);
}, 60_000);

const unconfirmed = 'E_SYNC_UPLOAD_UNCONFIRMED';

it.each([
  ['webdav', false, progress],
  ['webdav', false, plain],
  ['ftp', false, progress],
  ['ftp', false, plain],
  ['webdav', true, progress],
  ['webdav', true, plain],
  ['ftp', true, progress],
  ['ftp', true, plain],
] as const)('%s with stored=%s and zero outgoing rows after %s adopts the peer value', async (provider, stored, command) => {
  const cloud = new DelayedStorage(provider);
  const writer = await initDevice('writer', cloud);
  const peer = await initDevice('peer', cloud);
  const reader = await initDevice('reader', cloud);
  await seed(writer, 1);
  const original = await interrupt(writer, progress, 1n, stored);
  if (stored) cloud.hidden = original.key;
  expect(await cloud.get(original.key)).toBeNull();
  expect(await cloud.getBounded(original.key, original.bytes.length)).toBeNull();
  expect(await cloud.stat(original.key)).toBeNull();
  expect((await cloud.list('')).map(file => file.key)).not.toContain(original.key);
  await onDevice(peer, async ({ host, storage }) => {
    storage.database('vfs').run(`INSERT INTO todo_lists(id,title,created_at,updated_at)
      VALUES ('list-1','Peer plan','2025-02-01T00:00:00Z','2025-02-01T00:00:00Z')`);
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(1);
  });
  const peerKey = shards(peer)[0]!;
  const peerBytes = cloud.bytes(peerKey);
  const mark = cloud.putLog.length;
  const blocked = stored || provider === 'ftp';
  await onDevice(writer, async ({ host, storage }) => {
    const result = await host.invoke<SyncResponse>(command, { direction: 'bidirectional', strategy: 'use_cloud' })
      .catch(error => ({ success: false, error_message: String(error) }));
    expect(storage.database('vfs').pluck("SELECT title FROM todo_lists WHERE id='list-1'")).toBe('Peer plan');
    expect(pending(storage)).toEqual([0, 0]);
    if (blocked) {
      expect.soft(result).toMatchObject({ success: false, error_message: expect.stringContaining(unconfirmed) });
      expect(receipts(storage, writer)).toMatchObject([original.receipt]);
      await expect(host.ctx.sync.assertNoUnconfirmedUpload()).rejects.toThrow(unconfirmed);
    } else {
      expect(result).toMatchObject({ success: true, changes_uploaded: 0 });
      expect.soft(receipts(storage, writer)).toEqual([]);
      await expect.soft(host.ctx.sync.assertNoUnconfirmedUpload()).resolves.toBeUndefined();
      expect.soft(manifest(writer)?.published_max_seq).toBe(1);
      expect.soft(cloud.created).toContain(original.key);
    }
  });
  if (blocked) {
    // An unavailable create-only operation and a rejected conditional create
    // both leave the backup guard closed, including on a no-op upload.
    for (const retry of [progress, plain]) {
      await onDevice(writer, async ({ host, storage }) => {
        await expectFailure(host, retry, unconfirmed);
        expect(pending(storage)).toEqual([0, 0]);
        expect(receipts(storage, writer)).toMatchObject([original.receipt]);
        await expect(host.ctx.sync.assertNoUnconfirmedUpload()).rejects.toThrow(unconfirmed);
        expect(storage.database('vfs').pluck("SELECT title FROM todo_lists WHERE id='list-1'")).toBe('Peer plan');
      });
      expect(manifest(writer)?.published_max_seq ?? 0).toBe(0);
      expect(cloud.putLog.slice(mark)).not.toContain(original.key);
      expect(cloud.bytes(original.key)).toEqual(stored ? original.bytes : null);
    }
    // Restore visibility, or enable create-only support on this same synthetic
    // root when no original was ever stored. Never clear a local receipt.
    cloud.hidden = undefined;
    if (!stored) cloud.supportsConditionalPut = () => true;
  }

  await onDevice(writer, async ({ host }) => {
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(0);
  });
  await expectSettled(writer, 1);
  expect(shards(writer)).toEqual([original.key]);
  if (stored) {
    expect(cloud.putLog.slice(mark)).not.toContain(original.key);
    expect(cloud.bytes(original.key)).toEqual(original.bytes);
  } else {
    expect(cloud.created.filter(key => key === original.key)).toHaveLength(1);
    expect(cloud.putLog.slice(mark).filter(key => key === original.key)).toHaveLength(1);
    expect(await payload(cloud.bytes(original.key)!)).toMatchObject({
      source_device_id: writer.deviceId, source_seq: 1n, changes: [],
    });
  }
  expect(cloud.bytes(peerKey)).toEqual(peerBytes);
  await onDevice(reader, async ({ host }) => { await syncDevice(host, 'download'); });
  await onDevice(reader, async ({ host, storage }) => {
    expect(host.ctx.vfsRepo.todos.getTodoList(storage.database('vfs'), 'list-1')?.title).toBe('Peer plan');
  });
  await continueOnWriter(writer, reader);
}, 60_000);

it('keeps a peer edit through a rejected tail, two failed manifests and two reopened sync rounds', async () => {
  const cloud = new MemoryStorage('webdav');
  const writer = await initDevice('writer', cloud);
  const peer = await initDevice('peer', cloud);
  await seed(writer, 1005);
  const tail = await interrupt(writer, progress, 2n);
  const first = shards(writer)[0]!;
  const committed = cloud.bytes(first)!;
  const { changes } = await payload(committed);
  expect(changes).toHaveLength(1000);
  expect(changes.some(row => row.record_id === 'list-500')).toBe(true);
  expect(tail.body.changes).toHaveLength(5);
  const edited = await onDevice(peer, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const db = storage.database('vfs');
    const [before, after] = host.ctx.vfsRepo.todos.updateTodoListIfVersion(
      db, 'list-500', { title: 'Peer revision' }, initial);
    expect(before.title).toBe('Plan 500');
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(1);
    return after;
  });
  const peerKey = shards(peer)[0]!;
  const peerBytes = cloud.bytes(peerKey);

  // The first retry publishes just the tail. Lose the manifest on two
  // consecutive upload commands, including their internal retries.
  const put = cloud.put.bind(cloud);
  cloud.put = async (key, bytes) => {
    if (key === deviceManifestKey(writer.deviceId)) throw new Error('HTTP 503 failed manifest');
    return put(key, bytes);
  };
  try {
    for (const command of [progress, plain]) {
      await onDevice(writer, async ({ host }) => expectFailure(host, command, '503 failed manifest'));
      await onDevice(writer, async ({ host, storage }) => {
        expect(pending(storage)).toEqual([1005, 0]);
        expect(receipts(storage, writer).map(row => row.key).sort()).toEqual([first, tail.key]);
        await expect(host.ctx.sync.assertNoUnconfirmedUpload()).rejects.toThrow(unconfirmed);
        expectPlans(storage, 1005);
      });
      expect(manifest(writer)).toBeNull();
      expect(cloud.bytes(first)).toEqual(committed);
      expect(cloud.bytes(tail.key)).toEqual(tail.bytes);
    }
  } finally {
    cloud.put = put;
  }
  await onDevice(writer, async ({ host }) => {
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(0);
  });
  await expectSettled(writer, 2);
  const reader = await initDevice('reader', cloud);
  for (const round of [1, 2]) {
    for (const device of [reader, writer, peer]) {
      await onDevice(device, async ({ host }) => {
        const result = await syncDevice(host, 'bidirectional');
        expect(result).toMatchObject({ changes_uploaded: 0, conflicts_detected: 0 });
        if (round === 2) expect(result.changes_downloaded).toBe(0);
      });
      await onDevice(device, async ({ host, storage }) => {
        expectPlans(storage, 1005, edited.updatedAt);
        expect(host.ctx.vfsRepo.todos.getTodoList(storage.database('vfs'), 'list-500')).toEqual(edited);
        expect(await host.invoke('data_governance_list_record_conflicts', {})).toEqual([]);
        expect(pending(storage)).toEqual([0, 0]);
        await expect(host.ctx.sync.assertNoUnconfirmedUpload()).resolves.toBeUndefined();
      });
    }
  }
  expect(shards(reader)).toEqual([]);
  expect(shards(peer)).toEqual([peerKey]);
  expect(shards(writer)).toEqual([first, tail.key]);
  expect(cloud.putLog.filter(key => shards(writer).includes(key))).toEqual([first, tail.key]);
  expect(cloud.bytes(first)).toEqual(committed);
  expect(cloud.bytes(tail.key)).toEqual(tail.bytes);
  expect(cloud.bytes(peerKey)).toEqual(peerBytes);
}, 120_000);
