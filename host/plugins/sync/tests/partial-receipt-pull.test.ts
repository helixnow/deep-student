import './local-runtime-fixture.ts';
import { expect, it } from 'vitest';
import { readRemoteInstanceId } from '../src/change-availability.ts';
import {
  MemoryStorage, onDevice, resolveDeviceRecord, syncDevice, useDeviceFixtures as registerDeviceFixtures, type SyncResponse,
} from './pending-convergence.support.ts';
import {
  expectSettled, initial, interrupt, manifest, pending, plain, progress, receipts, seed, shards,
} from './uploadReceiptRecovery.fixture.ts';

const { initDevice } = registerDeviceFixtures();

it.each([plain, progress])('pulls a peer rename without a false conflict after a rejected last shard (%s)', async command => {
  const cloud = new MemoryStorage('webdav');
  const writer = await initDevice('writer', cloud);
  const peer = await initDevice('peer', cloud);
  await seed(writer, 1005);
  const tail = await interrupt(writer, progress, 2n);
  const first = shards(writer)[0]!;
  const original = cloud.bytes(first)!;
  const instance = (await readRemoteInstanceId(cloud))!;
  await onDevice(peer, async ({ host, storage }) => {
    expect((await syncDevice(host, 'download')).changes_downloaded).toBe(1000);
    const db = storage.database('vfs');
    db.run(`UPDATE todo_lists SET title='Peer ' || id,updated_at='2025-03-01T00:00:00Z',local_version=local_version+1
      WHERE id IN ('list-500','list-501')`);
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(2);
  });
  expect(manifest(peer)?.cursors.writer).toBe(1);

  // A peer cursor permits verification of the prefix but cannot replace it.
  if (command === plain) {
    const get = cloud.get.bind(cloud);
    cloud.get = async key => key === first ? original.slice(0, original.length / 2) : get(key);
    try {
      await onDevice(writer, async ({ host, storage }) => {
        const saved = receipts(storage, writer);
        await expect(host.invoke(command, { direction: 'download', strategy: 'use_cloud' }))
          .rejects.toContain('E_SYNC_UPLOAD_UNCONFIRMED');
        expect(receipts(storage, writer)).toEqual(saved);
        expect(pending(storage)).toEqual([1005, 0]);
        expect(host.ctx.syncSupport.state.getCursor(instance, peer.deviceId)).toBe(0n);
        expect(storage.database('vfs').pluck("SELECT title FROM todo_lists WHERE id='list-500'")).toBe('Plan 500');
      });
    } finally { cloud.get = get; }
    expect(manifest(writer)).toBeNull();
  }

  await onDevice(writer, async ({ host, storage }) => {
    const db = storage.database('vfs');
    db.run(`UPDATE todo_lists SET title='Offline',updated_at='2025-02-01T00:00:00Z',local_version=local_version+1
      WHERE id='list-501'`);
    const result = await host.invoke<SyncResponse>(command, { direction: 'download', strategy: 'keep_latest' });
    expect(result).toMatchObject({ success: true, changes_downloaded: 2, changes_uploaded: 0 });
    expect(db.pluck("SELECT title FROM todo_lists WHERE id='list-500'")).toBe('Peer list-500');
    expect(db.pluck("SELECT title FROM todo_lists WHERE id='list-501'")).toBe('Offline');
    const conflicts = await host.invoke<{ record_id: string; side: string; data_json: string }[]>(
      'data_governance_list_record_conflicts', {});
    expect(conflicts.map(row => [row.record_id, row.side, JSON.parse(row.data_json).title]).sort()).toEqual([
      ['list-501', 'cloud', 'Peer list-501'], ['list-501', 'local', 'Offline'],
    ]);
    expect(pending(storage)).toEqual([6, 0]);
    expect(receipts(storage, writer)).toContainEqual(tail.receipt);
    await expect(host.ctx.sync.assertNoUnconfirmedUpload()).rejects.toThrow('E_SYNC_UPLOAD_UNCONFIRMED');
  });
  expect(cloud.bytes(tail.key)).toBeNull();
  expect(manifest(writer)?.published_max_seq).toBe(1);

  await onDevice(writer, async ({ host, storage }) => {
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(5);
    expect(pending(storage)).toEqual([1, 0]);
    expect(storage.database('vfs').pluck("SELECT title FROM todo_lists WHERE id='list-501'")).toBe('Offline');
  });
  expect(cloud.bytes(first)).toEqual(original);
  expect(cloud.bytes(tail.key)).toEqual(tail.bytes);
  expect(cloud.putLog.filter(key => key === first || key === tail.key)).toEqual([first, tail.key]);
  await onDevice(writer, async ({ host }) => {
    await resolveDeviceRecord(host, 'vfs', 'todo_lists', 'list-501', 'keep_cloud');
    await syncDevice(host, 'upload');
  });
  await expectSettled(writer, 3);
  for (const device of [writer, peer]) await onDevice(device, async ({ host, storage }) => {
    expect(await syncDevice(host, 'bidirectional')).toMatchObject({ changes_uploaded: 0, conflicts_detected: 0 });
    const db = storage.database('vfs');
    expect(db.pluck('SELECT count(*) FROM todo_lists')).toBe(1005);
    expect(db.pluck("SELECT count(*) FROM todo_lists WHERE title='Peer ' || id")).toBe(2);
    expect(db.pluck('SELECT count(*) FROM todo_lists WHERE updated_at=?', [initial])).toBe(1003);
    expect(await host.invoke('data_governance_list_record_conflicts', {})).toEqual([]);
  });
}, 120_000);
