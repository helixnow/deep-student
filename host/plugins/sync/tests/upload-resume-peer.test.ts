import './local-runtime-fixture.ts';
import { expect, it } from 'vitest';
import { compression } from '../../../platform/native/compression/index.ts';
import { parseChangeKey, pathIdMatchesDevice } from '../src/change-keys.ts';
import { deviceManifestKey, parseSyncManifest } from '../src/remote-manifest.ts';
import { MemoryStorage, onDevice, syncDevice, useDeviceFixtures as registerDeviceFixtures, type DeviceSpec, type SyncResponse } from './pending-convergence.support.ts';

const { initDevice } = registerDeviceFixtures();
const plain = 'data_governance_run_sync';
const progress = 'data_governance_run_sync_with_progress';

function shards(device: DeviceSpec) {
  return device.cloud.keys().filter(key => {
    const parsed = parseChangeKey(key);
    return parsed && parsed.kind !== 'legacy' && pathIdMatchesDevice(parsed.deviceId, device.deviceId);
  });
}

async function readRows(cloud: MemoryStorage, key: string) {
  const bytes = await compression.zstdDecode(cloud.bytes(key)!);
  return JSON.parse(Buffer.from(bytes).toString()).changes as Array<{
    change_log_id: number; record_id: string; data: { title: string; updated_at: string };
  }>;
}

async function seed(device: DeviceSpec, count: number) {
  await onDevice(device, async ({ storage }) => {
    storage.database('vfs').transaction(tx => {
      for (let i = 1; i <= count; i++) {
        tx.run(`INSERT INTO todo_lists(id,title,created_at,updated_at)
          VALUES (?1,'initial','2025-01-01T00:00:00Z','2025-01-01T00:00:00Z')`, [`list-${i}`]);
      }
    });
  });
}

async function interrupt(device: DeviceSpec, command: string, failure: 'second' | 'response' | 'manifest') {
  const { cloud } = device;
  const prior = shards(device);
  const manifest = deviceManifestKey(device.deviceId);
  const put = cloud.put.bind(cloud);
  const get = cloud.get.bind(cloud);
  let writes = 0;
  cloud.put = async (key, bytes) => {
    const parsed = parseChangeKey(key);
    if (failure === 'second' && parsed && parsed.kind !== 'legacy' && parsed.seq === 2n) {
      throw new Error('HTTP 503 before second write');
    }
    await put(key, bytes);
    if (failure === 'response' && parsed) throw new Error('HTTP 503 lost response');
    if (key === manifest) writes++;
  };
  cloud.get = async key => {
    if (failure === 'manifest' && key === manifest && writes) throw new Error('lost manifest readback');
    return get(key);
  };
  try {
    await onDevice(device, async ({ host }) => {
      const run = host.invoke<SyncResponse>(command, { direction: 'upload' });
      const detail = failure === 'manifest' ? 'lost manifest readback' : 'HTTP 503';
      if (command === plain) await expect(run).rejects.toContain(detail);
      else expect(await run).toMatchObject({ success: false, changes_uploaded: 0, error_message: expect.stringContaining(detail) });
      if (failure === 'manifest') {
        expect(writes).toBe(2);
        expect(parseSyncManifest(cloud.text(manifest)!).published_max_seq).toBe(1);
      }
    });
  } finally {
    cloud.put = put;
    cloud.get = get;
  }
  expect(shards(device)).toHaveLength(prior.length + 1);
  expect(shards(device)).toEqual(expect.arrayContaining(prior));
}

it.each(['second', 'response'] as const)('resumes only the five missing rows after a peer edits the committed first batch (%s)', async failure => {
  const cloud = new MemoryStorage('webdav');
  const writer = await initDevice('writer', cloud);
  const peer = await initDevice('editor', cloud);
  await seed(writer, 1005);
  await interrupt(writer, progress, failure);
  const first = await readRows(cloud, shards(writer)[0]!);
  expect(first).toHaveLength(1000);
  expect(first.some(row => row.record_id === 'list-500')).toBe(true);
  await onDevice(peer, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    storage.database('vfs').run(`UPDATE todo_lists SET title='edited',local_version=local_version+1,
      updated_at='2025-02-01T00:00:00Z' WHERE id='list-500'`);
    await syncDevice(host, 'upload');
  });
  await onDevice(writer, async ({ host, storage }) => {
    const result = await syncDevice(host, 'upload');
    expect.soft(shards(writer)).toHaveLength(2);
    const second = await readRows(cloud, shards(writer)[1]!);
    const published = new Set(first.map(row => row.record_id));
    expect.soft(second.filter(row => published.has(row.record_id)).length).toBe(0);
    expect.soft(second.length).toBe(5);
    expect.soft(new Set([...first, ...second].map(row => row.data.updated_at)).size).toBe(1);
    expect.soft([...first, ...second].every(row => row.data.updated_at === '2025-01-01T00:00:00Z')).toBe(true);
    expect.soft(result.changes_uploaded).toBe(5);
    expect(storage.database('vfs').pluck("SELECT count(*) FROM __change_log WHERE sync_version=0 AND table_name='todo_lists'")).toBe(0);
  });
  const reader = await initDevice('reader', cloud);
  for (const device of [reader, writer, peer, reader, writer, peer]) await onDevice(device, async ({ host, storage }) => {
    await syncDevice(host, 'bidirectional');
    const db = storage.database('vfs');
    expect.soft(db.pluck('SELECT count(*) FROM todo_lists')).toBe(1005);
    expect.soft(db.pluck("SELECT count(*) FROM todo_lists WHERE id!='list-500' AND updated_at='2025-01-01T00:00:00Z'")).toBe(1004);
    expect.soft(db.pluck("SELECT title FROM todo_lists WHERE id='list-500'")).toBe('edited');
    expect.soft(await host.invoke('data_governance_list_record_conflicts', {})).toEqual([]);
  });
}, 60_000);

it.each([plain, progress])('finishes the manifest without republishing rows after PUT succeeded but GET failed (%s)', async command => {
  const writer = await initDevice('writer', new MemoryStorage('webdav'));
  await seed(writer, 3);
  await interrupt(writer, command, 'manifest');
  const first = shards(writer);
  await onDevice(writer, async ({ host, storage }) => {
    const retry = await host.invoke<SyncResponse>(command, { direction: 'upload' });
    expect(shards(writer)).toEqual(first);
    expect(retry).toMatchObject({ success: true, changes_uploaded: 0 });
    expect(storage.database('vfs').pluck("SELECT count(*) FROM __change_log WHERE sync_version=0 AND table_name='todo_lists'")).toBe(0);
  });
});
