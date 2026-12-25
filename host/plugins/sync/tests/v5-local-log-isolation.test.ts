import './local-runtime-fixture.ts';
import { randomBytes } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { HEADER_SIZE, readPackEntryRange, type KeyringSecrets } from '../../sync-providers/api.ts';
import { parseSyncChange } from '../src/change-payload.ts';
import { createScopedPluginSyncStore, ensurePluginSyncRecordsTable } from '../src/plugin-sync-sandbox.ts';
import { runSyncV5 } from '../src/run-sync.ts';
import type { LocalSyncCommandPorts } from '../src/sync-command-needs.ts';
import {
  decodeV5Json, restoreRemoteV5Head, unsealV5IndexObject, V5_CDC_PARAMS, type RemoteHead, type V5RuntimeOperation,
} from '../src/sync/blob-sync.ts';
import { MemoryStorage, onDevice, useDeviceFixtures as setupDeviceFixtures, type DeviceHost } from './pending-convergence.support.ts';

const { initDevice } = setupDeviceFixtures();
const repoId = 'local-log-isolation';

function todo(db: SqlExecutor, id: string) {
  db.run(`INSERT INTO todo_lists(id, title, created_at, updated_at)
    VALUES (?1, ?1, '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z')`, [id]);
}

function localLogs(db: SqlExecutor) {
  return db.all("SELECT * FROM __change_log WHERE table_name IN ('__plugin_sync_records', 'study_time_daily') ORDER BY id");
}

function inspectOperation(payload: string) {
  expect(payload).not.toMatch(/__plugin_sync_records|private\.plugin|private-key|private-note|study_time_daily|2099-05-17/);
  const op = decodeV5Json<V5RuntimeOperation>(payload);
  const change = parseSyncChange(op.change);
  expect(change).toMatchObject({ database_name: 'vfs', table_name: 'todo_lists', operation: 'Insert' });
  return [op.deviceId, Number(op.seq), change.record_id];
}

async function publishedOperations(cloud: MemoryStorage, secrets: KeyringSecrets) {
  const packs = new Set<string>();
  const operations = [];
  for (const { key } of await cloud.list(`sync-v5/${repoId}/heads/`)) {
    const head = unsealV5IndexObject<RemoteHead>(cloud.bytes(key)!, repoId, secrets);
    const { refs } = await restoreRemoteV5Head(head, cloud, repoId, secrets);
    for (const ref of refs) {
      packs.add(ref.packKey);
      const bytes = cloud.bytes(ref.packKey)!;
      const plain = await readPackEntryRange(cloud, ref.packKey, bytes.subarray(0, HEADER_SIZE), bytes.length,
        ref.location, secrets.masterKeys.get(ref.context.contentEpoch)!, secrets.kCid, ref.context,
        { actual: V5_CDC_PARAMS, pinned: V5_CDC_PARAMS });
      operations.push(inspectOperation(new TextDecoder().decode(plain)));
    }
  }
  // Include any orphaned or repeated pack upload in the check.
  expect(cloud.putLog.filter(key => key.endsWith('.pack')).sort()).toEqual([...packs].sort());
  return operations;
}

it.each(['first write', 'edit', 'delete', 'backup only'])(
  'V5 keeps local logs out of the outbox and publishes consecutive todo operations (%s)',
  async kind => {
    const cloud = new MemoryStorage('webdav');
    const source = await initDevice('source', cloud), peer = await initDevice('peer', cloud);
    const kCid = randomBytes(32), key = randomBytes(32);
    const root = JSON.stringify({ repoId, kCid: kCid.toString('hex'), masterKeys: [[0, key.toString('hex')]], contentEpoch: 0 });
    const sync = async (host: DeviceHost, direction: 'upload' | 'download' | 'bidirectional', sent: number, received: number) => {
      const secret = vi.spyOn(host.ctx.settings, 'getSecret').mockImplementation(async name =>
        name === 'cloud_sync.v5_root' ? root : null);
      try {
        const ports = { tombstones: {}, workspaceCoordinator: null } as LocalSyncCommandPorts;
        expect(await runSyncV5(host.ctx, ports, direction)).toMatchObject({
          success: true, changes_uploaded: sent, changes_downloaded: received, skipped_changes: 0, conflicts_detected: 0,
        });
      } finally {
        secret.mockRestore();
      }
    };

    await onDevice(peer, async ({ host, storage }) => {
      todo(storage.database('vfs'), 'remote');
      await sync(host, 'upload', 1, 0);
    });
    const pending = await onDevice(source, async ({ host, storage }) => {
      const db = storage.database('vfs'), state = storage.database('sync_state');
      todo(db, 'before');
      await sync(host, 'upload', 1, 0);
      ensurePluginSyncRecordsTable(db);
      if (kind === 'backup only') {
        // Simulate a stale pending entry for a table without row-sync triggers.
        db.run("INSERT INTO study_time_daily VALUES ('2099-05-17', 2400, 1767225600000)");
        db.run(`INSERT INTO __change_log(table_name, record_id, operation, changed_at, sync_version)
          VALUES ('study_time_daily', '2099-05-17', 'UPDATE', '2026-01-01T00:00:00Z', 0)`);
      } else {
        const store = createScopedPluginSyncStore(db, { pluginId: 'private.plugin', pluginSchemaVersion: 2 },
          { deviceId: source.deviceId, nextHlc: () => String(Date.now()) });
        store.put('activity', 'private-key', { note: 'private-note' });
        if (kind === 'edit') store.put('activity', 'private-key', { note: 'private-note-edited' });
        if (kind === 'delete') store.put('activity', 'private-key', null, { deleted: true });
        expect(store.get('activity', 'private-key')).toEqual(kind === 'delete' ? undefined
          : { note: kind === 'edit' ? 'private-note-edited' : 'private-note' });
      }
      const logs = localLogs(db);
      expect(logs).toMatchObject([{ operation: kind === 'delete' ? 'DELETE' : 'UPDATE', sync_version: 0 }]);
      todo(db, 'during');
      await sync(host, 'download', 0, 1);
      expect(db.pluck("SELECT title FROM todo_lists WHERE id='remote'")).toBe('remote');
      expect(localLogs(db)).toEqual(logs);
      const outbox = () => state.all<{ payload: string }>('SELECT payload FROM __sync_v5_runtime_ops ORDER BY seq')
        .map(row => inspectOperation(row.payload));
      expect(outbox()).toEqual([['source', 1, 'before'], ['source', 2, 'during']]);
      await sync(host, 'upload', 1, 0);
      expect(localLogs(db)).toEqual(logs);
      todo(db, 'after');
      await sync(host, 'bidirectional', 1, 0);
      expect(outbox()).toEqual([['source', 1, 'before'], ['source', 2, 'during'], ['source', 3, 'after']]);
      expect(state.pluck('SELECT seq FROM __sync_v5_runtime_state')).toBe('3');
      expect(localLogs(db)).toEqual(logs);
      return logs;
    });
    await onDevice(source, async ({ host, storage }) => {
      await sync(host, 'bidirectional', 0, 0);
      expect(localLogs(storage.database('vfs'))).toEqual(pending);
      expect(storage.database('sync_state').pluck(`SELECT COUNT(*) FROM __sync_v5_change_log_bindings_v2
        WHERE table_name IN ('__plugin_sync_records', 'study_time_daily')`)).toBe(0);
    });
    await onDevice(peer, async ({ host, storage }) => {
      const db = storage.database('vfs');
      ensurePluginSyncRecordsTable(db);
      await sync(host, 'download', 0, 3);
      await sync(host, 'bidirectional', 0, 0);
      expect(db.all("SELECT title FROM todo_lists WHERE id IN ('before','during','after') ORDER BY title"))
        .toEqual([{ title: 'after' }, { title: 'before' }, { title: 'during' }]);
      expect(db.pluck('SELECT COUNT(*) FROM __plugin_sync_records')).toBe(0);
      expect(db.pluck("SELECT COUNT(*) FROM study_time_daily WHERE date='2099-05-17'")).toBe(0);
      expect(localLogs(db)).toEqual([]);
    });
    const operations = await publishedOperations(cloud, { kCid, masterKeys: new Map([[0, key]]) });
    expect(operations.sort()).toEqual([
      ['peer', 1, 'remote'], ['source', 1, 'before'], ['source', 2, 'during'], ['source', 3, 'after'],
    ]);
  },
);
