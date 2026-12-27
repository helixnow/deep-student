import './local-runtime-fixture.ts';
import { expect, it } from 'vitest';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { parseChangeKey, pathIdMatchesDevice } from '../src/change-keys.ts';
import { deviceManifestKey, MANIFESTS_PREFIX, parseSyncManifest } from '../src/remote-manifest.ts';
import { MemoryStorage, onDevice, syncDevice, useDeviceFixtures as registerDeviceFixtures, type DeviceSpec, type SyncResponse } from './pending-convergence.support.ts';

const { initDevice } = registerDeviceFixtures();
const plain = 'data_governance_run_sync';
const progress = 'data_governance_run_sync_with_progress';

const logs = (db: SqlExecutor) => db.all<{ id: number }>(
  "SELECT id FROM __change_log WHERE table_name='todo_lists' AND record_id='target' AND sync_version=0 ORDER BY id",
).map(r => r.id);
const receipts = (db: SqlExecutor) => db.pluck("SELECT count(*) FROM legacy_processed_key WHERE instance_id LIKE ' local-upload-v1/%'");
const title = (db: SqlExecutor) => db.pluck("SELECT title FROM todo_lists WHERE id='target'");
function shards(device: DeviceSpec) {
  return device.cloud.keys().filter(key => {
    const parsed = parseChangeKey(key);
    return parsed && parsed.kind !== 'legacy' && pathIdMatchesDevice(parsed.deviceId, device.deviceId);
  });
}

async function loseReply(device: DeviceSpec, command: string, prior: boolean) {
  const { cloud } = device;
  const manifest = deviceManifestKey(device.deviceId);
  if (prior) await onDevice(device, async ({ host, storage }) => {
    storage.database('vfs').run("INSERT INTO todo_lists(id,title,created_at,updated_at) VALUES ('prior','known','2025-01-01T00:00:00Z','2025-01-01T00:00:00Z')");
    await syncDevice(host, 'upload');
  });
  const before = cloud.bytes(manifest);
  if (prior) expect(parseSyncManifest(cloud.text(manifest)!).published_max_seq).toBe(1);
  else expect(before).toBeNull();
  const put = cloud.put.bind(cloud);
  const attempted = new Set<string>();
  // Keep the reply and its readback unavailable until the writer restarts.
  const get = cloud.get.bind(cloud);
  const readbacks: string[] = [];
  cloud.get = async key => {
    if (!attempted.has(key)) return get(key);
    readbacks.push(key);
    throw new Error('timeout after storing the shard during readback');
  };
  cloud.put = async (key, bytes) => {
    await put(key, bytes);
    if (parseChangeKey(key)) {
      attempted.add(key);
      throw new Error('timeout after storing the shard');
    }
  };
  try {
    await onDevice(device, async ({ host, storage }) => {
      const db = storage.database('vfs');
      db.run("INSERT INTO todo_lists(id,title,created_at,updated_at) VALUES ('target','initial','2025-01-02T00:00:00Z','2025-01-02T00:00:00Z')");
      const run = host.invoke<SyncResponse>(command, { direction: 'upload' });
      if (command === plain) await expect(run).rejects.toContain('timeout after storing');
      else expect(await run).toMatchObject({ success: false, changes_uploaded: 0, error_message: expect.stringContaining('timeout after storing') });
      expect(logs(db)).toHaveLength(1);
      expect(receipts(storage.database('sync_state'))).toBe(1);
    });
  } finally { cloud.put = put; cloud.get = get; }
  expect(attempted.size).toBe(1);
  const [key] = attempted;
  expect(readbacks).toEqual(command === plain ? [key] : [key, key]);
  expect(cloud.putLog.filter(path => path === key)).toEqual([key]);
  expect(shards(device)).toHaveLength(prior ? 2 : 1);
  expect(cloud.bytes(manifest)).toEqual(before);
  return [...attempted][0]!;
}

async function peerEdit(peer: DeviceSpec) {
  await onDevice(peer, async ({ host, storage }) => {
    const db = storage.database('vfs');
    await syncDevice(host, 'download');
    expect(title(db)).toBe('initial');
    db.run("UPDATE todo_lists SET title='peer edit',updated_at='2025-03-01T00:00:00Z',local_version=local_version+1 WHERE id='target'");
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(1);
  });
}

it.each([
  [plain, progress, false, 'keep_latest'],
  [progress, plain, true, 'keep_latest'],
  [plain, progress, true, 'use_cloud'],
  [progress, plain, false, 'use_cloud'],
] as const)('recovers %s then %s download (older manifest %s, %s)', async (upload, pull, prior, strategy) => {
  const cloud = new MemoryStorage('webdav');
  if (prior) await cloud.put('data_governance/format.json', Buffer.from('{"format_version":4,"min_client":4}'));
  const writer = await initDevice('writer', cloud);
  const peer = await initDevice('editor', cloud);
  const key = await loseReply(writer, upload, prior);
  const original = cloud.bytes(key);
  expect(original).not.toBeNull();
  await peerEdit(peer);
  const peerKey = deviceManifestKey(peer.deviceId);
  const seen = parseSyncManifest(cloud.text(peerKey)!);
  expect(seen.cursors.writer).toBe(prior ? 2 : 1);
  // Simulate a stale LIST on alternating observations, keeping both
  // immutable shards readable even while the peer manifest is omitted.
  const list = cloud.listOutcome.bind(cloud);
  let reads = 0;
  if (prior) cloud.listOutcome = async prefix => {
    const result = await list(prefix);
    if (prefix !== MANIFESTS_PREFIX || ++reads % 2 === 0) return result;
    return { ...result, files: result.files.filter(file => file.key !== peerKey) };
  };
  const mark = cloud.putLog.length;
  const manifest = deviceManifestKey(writer.deviceId);
  await onDevice(writer, async ({ host, storage }) => {
    const db = storage.database('vfs');
    const result = await host.invoke<SyncResponse>(pull, { direction: 'download', strategy });
    const conflicts = await host.invoke('data_governance_list_record_conflicts', {});
    expect(result).toMatchObject({ success: true, changes_uploaded: 0, changes_downloaded: 1, conflicts_detected: 0 });
    expect(conflicts).toEqual([]);
    expect(title(db)).toBe('peer edit');
    expect(logs(db)).toEqual([]);
    expect(receipts(storage.database('sync_state'))).toBe(0);
    expect(parseSyncManifest(cloud.text(manifest)!).published_max_seq).toBe(prior ? 2 : 1);
  });
  cloud.listOutcome = list;
  if (prior) expect(reads).toBeGreaterThan(1);
  await onDevice(writer, async ({ host, storage }) => {
    const db = storage.database('vfs');
    const result = await host.invoke<SyncResponse>(upload, { direction: 'upload' });
    expect(result).toMatchObject({ success: true, changes_uploaded: 0 });
    expect(await host.invoke('data_governance_list_record_conflicts', {})).toEqual([]);
    expect(title(db)).toBe('peer edit');
    expect(logs(db)).toEqual([]);
    expect(receipts(storage.database('sync_state'))).toBe(0);
    expect(parseSyncManifest(cloud.text(manifest)!).published_max_seq).toBe(prior ? 2 : 1);
  });
  expect(cloud.putLog.slice(mark).filter(key => parseChangeKey(key))).toEqual([]);
  expect(cloud.bytes(key)).toEqual(original);
}, 60_000);

it('does not acknowledge a changed shard on the strength of a peer cursor', async () => {
  const cloud = new MemoryStorage('webdav');
  const writer = await initDevice('writer', cloud);
  const key = await loseReply(writer, plain, false);
  await peerEdit(await initDevice('editor', cloud));
  const bytes = cloud.bytes(key)!.slice();
  bytes[0] = bytes[0]! ^ 1;
  await cloud.put(key, bytes);
  const mark = cloud.putLog.length;
  await onDevice(writer, async ({ host, storage }) => {
    const db = storage.database('vfs');
    const before = logs(db);
    await expect(host.invoke(plain, { direction: 'download', strategy: 'use_cloud' })).rejects.toContain('E_SYNC_UPLOAD_UNCONFIRMED');
    expect(logs(db)).toEqual(before);
    expect(receipts(storage.database('sync_state'))).toBe(1);
    expect(title(db)).toBe('initial');
  });
  expect(cloud.putLog.slice(mark).filter(key => parseChangeKey(key))).toEqual([]);
});

it.each([plain, progress])('confirms a readable shard once after a lost reply (%s)', async command => {
  const cloud = new MemoryStorage('webdav');
  const writer = await initDevice('writer', cloud);
  const put = cloud.put.bind(cloud);
  const writes: string[] = [];
  cloud.put = async (key, bytes) => {
    await put(key, bytes);
    if (!parseChangeKey(key)) return;
    writes.push(key);
    throw new Error('timeout after storing the shard');
  };
  try {
    await onDevice(writer, async ({ host, storage }) => {
      const db = storage.database('vfs');
      db.run("INSERT INTO todo_lists(id,title,created_at,updated_at) VALUES ('target','initial','2025-01-02T00:00:00Z','2025-01-02T00:00:00Z')");
      const result = await host.invoke<SyncResponse>(command, { direction: 'upload' });
      expect(result).toMatchObject({ success: true, changes_uploaded: 1 });
      expect(logs(db)).toEqual([]);
      expect(receipts(storage.database('sync_state'))).toBe(0);
    });
  } finally { cloud.put = put; }
  expect(writes).toHaveLength(1);
  expect(shards(writer)).toEqual(writes);
  expect(parseSyncManifest(cloud.text(deviceManifestKey(writer.deviceId))!).published_max_seq).toBe(1);
  await onDevice(writer, async ({ host }) => {
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(0);
  });
  expect(cloud.putLog.filter(key => parseChangeKey(key))).toEqual(writes);
});
