import './local-runtime-fixture.ts';
import { expect, it } from 'vitest';
import { compression } from '../../../platform/native/compression/index.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { parseJsonLossless } from '../../../platform/util/lossless-json.ts';
import { parseChangeKey, pathIdMatchesDevice } from '../src/change-keys.ts';
import { parseChangesPayload } from '../src/download-payload.ts';
import { deviceManifestKey, parseSyncManifest } from '../src/remote-manifest.ts';
import { MemoryStorage, onDevice, syncDevice, useDeviceFixtures as registerDeviceFixtures, type DeviceSpec, type SyncResponse } from './pending-convergence.support.ts';

const { initDevice } = registerDeviceFixtures();

function pending(db: SqlExecutor, id: string) {
  return db.all<{ id: number }>(
    "SELECT id FROM __change_log WHERE table_name='todo_lists' AND record_id=?1 AND sync_version=0 ORDER BY id", [id],
  ).map(row => row.id);
}

async function publications(writer: DeviceSpec) {
  const rows = [];
  for (const key of writer.cloud.keys()) {
    const shard = parseChangeKey(key);
    if (!shard || shard.kind === 'legacy' || !pathIdMatchesDevice(shard.deviceId, writer.deviceId)) continue;
    const bytes = await compression.zstdDecode(writer.cloud.bytes(key)!);
    const payload = parseChangesPayload(parseJsonLossless(new TextDecoder().decode(bytes)));
    for (const row of payload.changes) {
      rows.push({ seq: payload.source_seq, log: row.change_log_id, data: row.data });
    }
  }
  return rows;
}

async function loseManifestReceipt(writer: DeviceSpec) {
  const { cloud } = writer;
  const key = deviceManifestKey(writer.deviceId);
  const get = cloud.get.bind(cloud);
  const readbacks: Uint8Array[] = [];
  // Both writes reach storage. Only the writer's immediate GETs see a 404.
  cloud.get = async path => {
    const bytes = await get(path);
    if (path === key && bytes && readbacks.length < 2) {
      readbacks.push(bytes);
      return null;
    }
    return bytes;
  };
  try {
    return await onDevice(writer, async ({ host, storage }) => {
      const db = storage.database('vfs');
      const list = host.ctx.vfsRepo.todos.createTodoList(db, { title: 'original' });
      const [log] = pending(db, list.id);
      const failed = await host.invoke<SyncResponse>('data_governance_run_sync_with_progress', { direction: 'upload' });
      expect(failed).toMatchObject({ success: false, changes_uploaded: 0, error_message: expect.stringContaining('上传后对象不存在') });
      expect(cloud.putLog.filter(path => path === key)).toHaveLength(2);
      expect(readbacks).toEqual([cloud.bytes(key), cloud.bytes(key)]);
      expect(parseSyncManifest(cloud.text(key)!).published_max_seq).toBe(1);
      expect(pending(db, list.id)).toEqual([log]);
      const original = await publications(writer);
      expect(original).toMatchObject([{ seq: 1n, log, data: { id: list.id, title: list.title, updated_at: list.updatedAt } }]);
      return { list, original };
    });
  } finally {
    cloud.get = get;
  }
}

it.each(['upload', 'download', 'bidirectional'])('keeps a peer rename on %s after losing the manifest receipt and restarting', async direction => {
  const cloud = new MemoryStorage('webdav');
  const writer = await initDevice('writer', cloud);
  const peer = await initDevice('peer', cloud);
  const { list, original } = await loseManifestReceipt(writer);
  const renamed = await onDevice(peer, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const db = storage.database('vfs');
    const [before, after] = host.ctx.vfsRepo.todos.updateTodoListIfVersion(db, list.id, { title: 'peer edit' }, list.updatedAt);
    expect(before.title).toBe(list.title);
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(1);
    expect(pending(db, list.id)).toEqual([]);
    return after;
  });
  await onDevice(writer, async ({ host, storage }) => {
    const db = storage.database('vfs');
    expect(pending(db, list.id)).toEqual([original[0]!.log]);
    const retry = await syncDevice(host, direction);
    if (direction !== 'upload') {
      expect(retry).toMatchObject({ changes_downloaded: 1, conflicts_detected: 0 });
      expect(host.ctx.vfsRepo.todos.getTodoList(db, list.id)).toEqual(renamed);
    }
    expect.soft(await publications(writer)).toEqual(original);
    expect.soft(retry.changes_uploaded).toBe(0);
    expect(pending(db, list.id)).toEqual([]);
  });
  await onDevice(peer, async ({ host, storage }) => {
    const result = await syncDevice(host, 'download');
    expect(host.ctx.vfsRepo.todos.getTodoList(storage.database('vfs'), list.id)).toEqual(renamed);
    expect(result).toMatchObject({ changes_downloaded: 0, conflicts_detected: 0 });
  });
});

it('uploads a new edit to the same list before recovery even when its row clock is unchanged', async () => {
  const cloud = new MemoryStorage('webdav');
  await cloud.put('data_governance/format.json', Buffer.from('{"format_version":4,"min_client":4}'));
  const writer = await initDevice('writer', cloud);
  const { list, original } = await loseManifestReceipt(writer);
  await onDevice(writer, async ({ host, storage }) => {
    const db = storage.database('vfs');
    db.run("UPDATE todo_lists SET title='offline edit',local_version=local_version+1 WHERE id=?1", [list.id]);
    const ids = pending(db, list.id);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(original[0]!.log);
    // Confirming the old manifest during a pull cannot retire the new edit.
    await syncDevice(host, 'download');
    expect(pending(db, list.id)).toContain(ids[1]);
    const retry = await host.invoke<SyncResponse>('data_governance_run_sync', { direction: 'upload' });
    expect(retry.success).toBe(true);
    expect(await publications(writer)).toContainEqual(expect.objectContaining({
      seq: 2n, log: ids[1], data: expect.objectContaining({ id: list.id, title: 'offline edit' }),
    }));
    expect(pending(db, list.id)).toEqual([]);
  });
  await onDevice(await initDevice('reader', cloud), async ({ host, storage }) => {
    await syncDevice(host, 'download');
    expect(host.ctx.vfsRepo.todos.getTodoList(storage.database('vfs'), list.id)?.title).toBe('offline edit');
  });
});

it.each(['data_governance_run_sync', 'data_governance_run_sync_with_progress'])(
  'keeps only the current journal pending across two failed manifests, restarts and a later edit (%s)', async command => {
    const cloud = new MemoryStorage('webdav');
    const writer = await initDevice('retry', cloud);
    const put = cloud.put.bind(cloud);
    const { id, log } = await onDevice(writer, async ({ host, storage }) => {
      const db = storage.database('vfs');
      const list = host.ctx.vfsRepo.todos.createTodoList(db, { title: 'before' });
      return { id: list.id, log: pending(db, list.id)[0]! };
    });
    cloud.put = async (key, bytes) => {
      if (key === deviceManifestKey(writer.deviceId)) throw new Error('HTTP 503 failed manifest');
      return put(key, bytes);
    };
    try {
      for (const attempt of [1, 2]) await onDevice(writer, async ({ host, storage }) => {
        const db = storage.database('vfs');
        expect(pending(db, id), 'before attempt ' + attempt).toEqual([log]);
        const upload = host.invoke<SyncResponse>(command, { direction: 'upload' });
        if (command === 'data_governance_run_sync') await expect(upload).rejects.toContain('503 failed manifest');
        else expect(await upload).toMatchObject({ success: false, error_message: expect.stringContaining('503 failed manifest') });
        expect(pending(db, id), 'after attempt ' + attempt).toEqual([log]);
        expect(await publications(writer)).toMatchObject([{ seq: 1n, log, data: { title: 'before' } }]);
      });
    } finally {
      cloud.put = put;
    }
    await onDevice(writer, async ({ host, storage }) => {
      const db = storage.database('vfs');
      expect(pending(db, id)).toEqual([log]);
      db.run("UPDATE todo_lists SET title='after',local_version=local_version+1 WHERE id=?", [id]);
      const ids = pending(db, id);
      expect(ids).toHaveLength(2);
      expect(await host.invoke<SyncResponse>(command, { direction: 'upload' })).toMatchObject({ success: true, changes_uploaded: 1 });
      expect(await publications(writer)).toMatchObject([
        { seq: 1n, log, data: { title: 'before' } },
        { seq: 2n, log: ids[1], data: { title: 'after' } },
      ]);
      expect(pending(db, id)).toEqual([]);
      expect(storage.database('sync_state').pluck("SELECT COUNT(*) FROM legacy_processed_key WHERE instance_id LIKE ' local-upload-v1/%'")).toBe(0);
    });
    await onDevice(await initDevice('new-reader', cloud), async ({ host, storage }) => {
      await syncDevice(host, 'download');
      expect(storage.database('vfs').pluck('SELECT title FROM todo_lists WHERE id=?', [id])).toBe('after');
    });
  }, 60_000,
);
