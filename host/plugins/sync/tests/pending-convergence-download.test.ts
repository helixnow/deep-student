import './local-runtime-fixture.ts';
import {
  MemoryStorage,
  useDeviceFixtures,
  type SyncResponse,
  onDevice,
  type DeviceHost,
  syncDevice,
  resolveDeviceRecord,
} from './pending-convergence.support.ts';
import { describe, expect, it, vi } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStorageService } from '../../../platform/storage/service.ts';
import type { CloudStorage } from '../../sync-providers/api.ts';
import { collectSyncChanges } from '../src/collect-sync-changes.ts';
import { setLocalRuntime } from '../src/local-runtime.ts';
import { nodeLocalRuntime } from '../src/local-runtime.node.ts';
import { captureDownloadPendingWatermarks, markDownloadSupersededKeys, partitionUploadCandidatesAfterDownload } from '../src/record-progress.ts';
import { getPendingBreakdown, pendingRowCount } from '../src/status.ts';
import { hasUnappliedRemoteChanges, readRemoteInstanceId } from '../src/change-availability.ts';
import { listAllChangeKeys } from '../src/change-keys.ts';
import { createPayloadCodec } from '../src/payload.ts';
import { deviceManifestKey, parseSyncManifest } from '../src/remote-manifest.ts';
import { getRecordData, recordsSemanticallyEqualForSync } from '../repository/record-data.ts';
import { replaceStoredUnknownFields } from '../repository/unknown-fields.ts';
import { applyDownloadedChangesToDatabases } from '../repository/apply-databases.ts';
import { quarantineChange } from '../repository/apply-quarantine.ts';
import { markUploadedChanges } from '../repository/sync-pass.ts';
import { parseSyncChange, type EngineChange } from '../src/change-payload.ts';
import { isJsonObject } from '../../../platform/util/lossless-json.ts';

const { initDevice, dirs } = useDeviceFixtures();

it.each(['data_governance_run_sync_with_progress', 'data_governance_run_sync'].flatMap(command =>
  ['download', 'bidirectional'].map(direction => ({ command, direction }))))(
  'retries a failed download manifest after restart without stranding the superseded edit ($command $direction)', async ({ command, direction }) => {
    const cloud = new MemoryStorage('webdav');
    const writer = await initDevice('writer', cloud);
    const reader = await initDevice('reader', cloud);
    const key = deviceManifestKey(reader.deviceId);
    await onDevice(writer, async ({ host, storage }) => {
      storage.database('vfs').run(`INSERT INTO todo_lists(id,title,created_at,updated_at)
        VALUES ('shared','cloud','2026-01-01T00:00:00Z','2026-01-03T00:00:00Z')`);
      await syncDevice(host, 'upload');
    });
    const instance = (await readRemoteInstanceId(cloud))!;
    const put = cloud.put.bind(cloud);
    cloud.put = async (path, data) => {
      if (path === key) throw new Error('WebDAV PUT HTTP 503');
      return put(path, data);
    };
    const args = { direction: 'download', strategy: 'use_cloud' };
    await onDevice(reader, async ({ host, storage }) => {
      const db = storage.database('vfs');
      db.run(`INSERT INTO todo_lists(id,title,created_at,updated_at)
        VALUES ('shared','local','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z')`);
      const failed = host.invoke<SyncResponse>(command, { ...args, direction });
      if (command.endsWith('_with_progress')) {
        expect(await failed).toMatchObject({ success: false, error_message: expect.stringContaining('HTTP 503') });
      } else await expect(failed).rejects.toContain('HTTP 503');
      expect(db.pluck("SELECT title FROM todo_lists WHERE id='shared'")).toBe('cloud');
      expect(cloud.text(key)).toBeNull();
      db.run(`INSERT INTO todo_lists(id,title,created_at,updated_at)
        VALUES ('other','离线新增','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z')`);
    });
    cloud.put = put;
    await onDevice(reader, async ({ host, storage }) => {
      expect(await host.invoke(command, args)).toMatchObject({ success: true, changes_downloaded: 0 });
      expect(host.ctx.syncSupport.state.getCursor(instance, writer.deviceId)).toBe(1n);
      expect(parseSyncManifest(cloud.text(key)!).cursors.writer).toBe(1);
      expect(storage.database('vfs').all('SELECT record_id FROM __change_log WHERE sync_version=0'))
        .toEqual([{ record_id: 'other' }]);
      const puts = cloud.putLog.filter(path => path === key).length;
      expect(await host.invoke(command, args)).toMatchObject({ success: true, changes_downloaded: 0 });
      expect(cloud.putLog.filter(path => path === key)).toHaveLength(puts);
      expect(await syncDevice(host, 'bidirectional')).toMatchObject({ changes_uploaded: 1, changes_downloaded: 0 });
      expect(pendingRowCount(storage.database('vfs'), 'vfs')).toBe(0);
      expect(await syncDevice(host, 'bidirectional')).toMatchObject({ changes_uploaded: 0, changes_downloaded: 0 });
    });
  },
);

it('republishes a missing download manifest for legacy-only history without replaying the row', async () => {
  const cloud = new MemoryStorage('webdav');
  const reader = await initDevice('legacy-reader', cloud);
  const key = deviceManifestKey(reader.deviceId);
  const legacy = 'data_governance/changes/legacy-device/1700000000.json';
  await cloud.put(legacy, Buffer.from(JSON.stringify({
    device_id: 'legacy-device', total_count: 1,
    changes: [{ database_name: 'vfs', table_name: 'todo_lists', record_id: 'shared', operation: 'Insert',
      changed_at: '2026-01-03T00:00:00Z',
      data: { id: 'shared', title: 'legacy', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-03T00:00:00Z' } }],
  })));
  const put = cloud.put.bind(cloud);
  cloud.put = async (path, data) => {
    if (path === key) throw new Error('WebDAV PUT HTTP 503');
    return put(path, data);
  };
  await onDevice(reader, async ({ host, storage }) => {
    expect(await host.invoke('data_governance_run_sync_with_progress', { direction: 'download' }))
      .toMatchObject({ success: false, error_message: expect.stringContaining('HTTP 503') });
    expect(storage.database('vfs').pluck("SELECT title FROM todo_lists WHERE id='shared'")).toBe('legacy');
    expect(host.ctx.syncSupport.state.isLegacyProcessed((await readRemoteInstanceId(cloud))!, legacy)).toBe(true);
  });
  cloud.put = put;
  await onDevice(reader, async ({ host }) => {
    expect(await syncDevice(host, 'download')).toMatchObject({ changes_downloaded: 0 });
    expect(await syncDevice(host, 'download')).toMatchObject({ changes_downloaded: 0 });
    expect(cloud.putLog.filter(path => path === key)).toHaveLength(1);
  });
});

it('keeps an empty list in trash and a second restored list intact on late first download', async () => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('lists-source', cloud), b = await initDevice('lists-peer', cloud);
  const file = join(a.dir, 'lists.json');
  const { empty, filled, item } = await onDevice(a, async ({ host, storage }) => {
    const db = storage.database('vfs'), repo = host.ctx.vfsRepo.todos;
    const empty = repo.createTodoList(db, { title: 'empty' }).id;
    const filled = repo.createTodoList(db, { title: 'saved' }).id;
    const item = repo.createTodoItem(db, { todoListId: filled, title: 'child' }).id;
    await syncDevice(host, 'upload');
    return { empty, filled, item };
  });
  await onDevice(b, async ({ host }) => { await syncDevice(host, 'download'); });
  for (const device of [a, b]) await onDevice(device, async ({ host, storage }) => {
    const db = storage.database('vfs'), repo = host.ctx.vfsRepo.todos;
    for (const id of [empty, filled]) repo.deleteTodoList(db, id);
    repo.purgeTodoList(db, device === a ? empty : filled);
    if (device === a) {
      await host.invoke('data_governance_export_sync_data', { outputPath: file });
      await syncDevice(host, 'upload');
      return;
    }
    await expect(host.invoke('data_governance_import_sync_data', { inputPath: file, strategy: 'use_cloud' }))
      .rejects.toContain('E_SYNC_IMPORT_DELETE_CONFLICT');
    await expect(host.invoke('data_governance_run_sync', { direction: 'upload' })).rejects.toContain('E_SYNC_UPLOAD_DELETE_CONFLICT');
    expect((await syncDevice(host, 'bidirectional')).conflicts_detected).toBe(4);
    await resolveDeviceRecord(host, 'vfs', 'todo_lists', empty, 'keep_local');
    await resolveDeviceRecord(host, 'vfs', 'todo_lists', filled, 'keep_cloud');
    await syncDevice(host, 'upload');
    repo.restoreTodoList(db, filled);
    await syncDevice(host, 'upload');
  });
  for (const device of [a, await initDevice('lists-new', cloud)]) await onDevice(device, async ({ host, storage }) => {
    expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0);
    const db = storage.database('vfs');
    expect(db.pluck('SELECT deleted_at FROM todo_lists WHERE id=?1', [empty])).toEqual(expect.any(String));
    expect(db.pluck('SELECT deleted_at FROM todo_lists WHERE id=?1', [filled])).toBeNull();
    expect(db.get('SELECT todo_list_id,deleted_at FROM todo_items WHERE id=?1', [item]))
      .toEqual({ todo_list_id: filled, deleted_at: null });
  });
}, 60_000);

it.each(['trash', 'active', 'purge'])('resolves item purges without touching the containing list (%s)', async choice => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('task-source', cloud), b = await initDevice('task-peer', cloud);
  const file = join(a.dir, 'tasks.json');
  const { list, ancestor, subtree, child, old, single, other } = await onDevice(a, async ({ host, storage }) => {
    const db = storage.database('vfs'), repo = host.ctx.vfsRepo.todos;
    const list = repo.createTodoList(db, { title: 'independent list' }).id;
    const add = (title: string, parentId?: string) => repo.createTodoItem(db, { todoListId: list, title, parentId }).id;
    const ancestor = add('ancestor'), subtree = add('root', ancestor), child = add('child', subtree);
    const old = add('pre-existing trash', subtree), single = add('leaf'), other = add('sibling', ancestor);
    await syncDevice(host, 'upload');
    repo.deleteTodoItem(db, old);
    if (choice === 'active') repo.deleteTodoList(db, list);
    await syncDevice(host, 'upload');
    return { list, ancestor, subtree, child, old, single, other };
  });
  await onDevice(b, async ({ host }) => { await syncDevice(host, 'download'); });
  for (const device of [a, b]) await onDevice(device, async ({ host, storage }) => {
    const db = storage.database('vfs'), repo = host.ctx.vfsRepo.todos;
    if (choice === 'active') {
      if (device === a) repo.restoreTodoList(db, list);
      else repo.purgeTodoItem(db, subtree);
    } else {
      repo.deleteTodoItem(db, subtree);
      repo.deleteTodoItem(db, single);
      repo.purgeTodoItem(db, device === a ? subtree : single);
    }
    if (device === a) {
      await host.invoke('data_governance_export_sync_data', { outputPath: file });
      await syncDevice(host, 'upload');
      return;
    }
    await expect(host.invoke('data_governance_import_sync_data', { inputPath: file, strategy: 'use_cloud' }))
      .rejects.toContain('E_SYNC_IMPORT_DELETE_CONFLICT');
    await expect(host.invoke('data_governance_run_sync', { direction: 'upload' })).rejects.toContain('E_SYNC_UPLOAD_DELETE_CONFLICT');
    expect((await syncDevice(host, 'bidirectional', 'use_cloud')).conflicts_detected).toBe(choice === 'active' ? 2 : 4);
    const conflicts = () => host.invoke<{ record_id: string; side: string; data_json: string }[]>('data_governance_list_record_conflicts', {});
    const rows = await conflicts();
    const marker = rows.find(row => row.record_id === subtree && row.side === (choice === 'active' ? 'cloud' : 'local'))!;
    expect(JSON.parse(marker.data_json).__sync_cascade_delete.tables).toEqual([{ table_name: 'todo_items', count: 3 }]);
    await syncDevice(host, 'bidirectional');
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(0);
    expect(await conflicts()).toEqual(rows);
    if (choice !== 'active') {
      await resolveDeviceRecord(host, 'vfs', 'todo_items', single, choice === 'trash' ? 'keep_cloud' : 'keep_local');
      expect((await conflicts()).map(row => row.record_id)).toEqual([subtree, subtree]);
    }
    await resolveDeviceRecord(host, 'vfs', 'todo_items', subtree, choice === 'trash' ? 'keep_local' : 'keep_cloud');
    await syncDevice(host, 'bidirectional');
    if (choice === 'trash') {
      repo.restoreTodoItem(db, subtree);
      repo.restoreTodoItem(db, single);
      await syncDevice(host, 'bidirectional');
    }
  });
  for (const device of [a, b, await initDevice('task-newcomer', cloud)]) await onDevice(device, async ({ host, storage }) => {
    expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0);
    const db = storage.database('vfs');
    expect(db.pluck('SELECT deleted_at FROM todo_lists WHERE id=?1', [list])).toBeNull();
    const item = (id: string) => db.get('SELECT parent_id,deleted_at FROM todo_items WHERE id=?1', [id]);
    expect(item(ancestor)).toEqual({ parent_id: null, deleted_at: null });
    expect(item(other)).toEqual({ parent_id: ancestor, deleted_at: null });
    expect(item(subtree)).toEqual(choice === 'purge' ? undefined : { parent_id: ancestor, deleted_at: null });
    expect(item(child)).toEqual(choice === 'purge' ? undefined : { parent_id: subtree, deleted_at: null });
    expect(item(old)).toEqual(choice === 'purge' ? undefined : { parent_id: subtree, deleted_at: expect.any(String) });
    expect(item(single)).toEqual(choice === 'purge' ? undefined : { parent_id: null, deleted_at: null });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
}, 60_000);

it.each([
  { local: true, purge: true }, { local: false, purge: true },
  { local: true, purge: false }, { local: false, purge: false },
])('holds an unseen grandchild with the exact removed subtree (local deletion $local, hard $purge)', async ({ local, purge }) => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('task-a', cloud), b = await initDevice('task-b', cloud);
  const file = join(a.dir, 'new-child.json');
  const { list, root, parent, old, sibling } = await onDevice(a, async ({ host, storage }) => {
    const db = storage.database('vfs'), repo = host.ctx.vfsRepo.todos;
    const list = repo.createTodoList(db, { title: 'task list' }).id;
    const add = (title: string, parentId?: string) => repo.createTodoItem(db, { todoListId: list, title, parentId }).id;
    const root = add('root'), parent = add('parent', root), old = add('old', root), sibling = add('unrelated');
    await syncDevice(host, 'upload');
    repo.deleteTodoItem(db, old);
    await syncDevice(host, 'upload');
    return { list, root, parent, old, sibling };
  });
  await onDevice(b, async ({ host }) => { await syncDevice(host, 'download'); });
  let added = '';
  for (const device of [a, b]) await onDevice(device, async ({ host, storage }) => {
    const db = storage.database('vfs'), repo = host.ctx.vfsRepo.todos;
    if ((device === b) === local) {
      repo.deleteTodoItem(db, root);
      if (purge) repo.purgeTodoItem(db, root);
    } else {
      added = repo.createTodoItem(db, { todoListId: list, title: 'new', parentId: parent }).id;
    }
    if (device === a) {
      await host.invoke('data_governance_export_sync_data', { outputPath: file });
      await syncDevice(host, 'upload');
      return;
    }
    await expect(host.invoke('data_governance_import_sync_data', { inputPath: file, strategy: 'use_cloud' }))
      .rejects.toContain('E_SYNC_IMPORT_DELETE_CONFLICT');
    await expect(host.invoke('data_governance_run_sync', { direction: 'upload' })).rejects.toContain('E_SYNC_UPLOAD_DELETE_CONFLICT');
    expect((await syncDevice(host, 'bidirectional', 'manual')).conflicts_detected).toBe(2);
    const rows = await host.invoke<{ record_id: string; side: string; data_json: string }[]>('data_governance_list_record_conflicts', {});
    expect(rows.map(row => row.record_id)).toEqual([root, root]);
    const body = rows.find(row => row.side === (local ? 'cloud' : 'local'))!;
    expect(JSON.parse(body.data_json).__sync_cascade_delete.tables)
      .toEqual([{ table_name: 'todo_items', count: purge ? 4 : 3 }]);
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(0);
    await resolveDeviceRecord(host, 'vfs', 'todo_items', root, local === purge ? 'keep_cloud' : 'keep_local');
    await syncDevice(host, 'bidirectional');
  });
  const c = await initDevice('task-c', cloud);
  for (const restored of purge ? [true] : [false, true]) {
    if (restored && !purge) await onDevice(b, async ({ host, storage }) => {
      host.ctx.vfsRepo.todos.restoreTodoItem(storage.database('vfs'), root);
      await syncDevice(host, 'bidirectional');
    });
    for (const device of [a, b, c]) await onDevice(device, async ({ host, storage }) => {
      expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0);
      const db = storage.database('vfs');
      const batch = db.pluck('SELECT deleted_at FROM todo_items WHERE id=?1', [root]);
      expect(batch).toEqual(restored ? null : expect.any(String));
      const state = (id: string) => db.get('SELECT parent_id,deleted_at FROM todo_items WHERE id=?1', [id]);
      expect(state(parent)).toEqual({ parent_id: root, deleted_at: batch });
      expect(state(added)).toEqual({ parent_id: parent, deleted_at: batch });
      expect(state(old)).toEqual({ parent_id: root, deleted_at: expect.any(String) });
      expect(state(sibling)).toEqual({ parent_id: null, deleted_at: null });
      expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    });
  }
}, 60_000);

it.each([true, false])('preserves a changed child title through undoing a conflicting parent trash (local deletion %s)', async local => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('title-a', cloud), b = await initDevice('title-b', cloud);
  const { root, child } = await onDevice(a, async ({ host, storage }) => {
    const db = storage.database('vfs'), repo = host.ctx.vfsRepo.todos;
    const todoListId = repo.createTodoList(db, { title: 'list' }).id;
    const root = repo.createTodoItem(db, { todoListId, title: 'parent' }).id;
    const child = repo.createTodoItem(db, { todoListId, parentId: root, title: 'before' }).id;
    await syncDevice(host, 'upload');
    return { root, child };
  });
  await onDevice(b, async ({ host }) => { await syncDevice(host, 'download'); });
  for (const device of [a, b]) await onDevice(device, async ({ host, storage }) => {
    const db = storage.database('vfs'), repo = host.ctx.vfsRepo.todos;
    if ((device === b) === local) repo.deleteTodoItem(db, root);
    else repo.updateTodoItem(db, child, { title: 'after' });
    if (device === a) return void await syncDevice(host, 'upload');
    const result = await host.invoke<SyncResponse>('data_governance_run_sync_with_progress', {
      direction: 'bidirectional', strategy: 'manual',
    });
    expect(result).toMatchObject({ success: false, changes_uploaded: 0, error_message: expect.stringContaining('E_SYNC_CASCADE_DELETE_CONFLICT') });
    expect(db.pluck('SELECT title FROM todo_items WHERE id=?1', [child])).toBe(local ? 'before' : 'after');
  });
  await onDevice(local ? b : a, async ({ host, storage }) => {
    host.ctx.vfsRepo.todos.restoreTodoItem(storage.database('vfs'), root);
    if (!local) await syncDevice(host, 'upload');
  });
  await onDevice(b, async ({ host }) => {
    expect((await syncDevice(host, 'bidirectional', 'manual')).conflicts_detected).toBe(2);
    await resolveDeviceRecord(host, 'vfs', 'todo_items', child, local ? 'keep_cloud' : 'keep_local');
    await syncDevice(host, 'bidirectional');
  });
  for (const device of [a, await initDevice('title-late', cloud)]) await onDevice(device, async ({ host, storage }) => {
    expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0);
    expect(storage.database('vfs').get('SELECT title,parent_id,deleted_at FROM todo_items WHERE id=?1', [child]))
      .toEqual({ title: 'after', parent_id: root, deleted_at: null });
  });
}, 60_000);

it('keeps independent item tombstones out of either list trash decision and its later restore', async () => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('list-source', cloud), b = await initDevice('list-peer', cloud);
  const lists = await onDevice(a, async ({ host, storage }) => {
    const db = storage.database('vfs'), repo = host.ctx.vfsRepo.todos;
    const result = ['forward', 'reverse'].map(title => {
      const list = repo.createTodoList(db, { title });
      repo.createTodoItem(db, { todoListId: list.id, title: 'original' });
      const old = repo.createTodoItem(db, { todoListId: list.id, title: 'independent' });
      return { id: list.id, old: old.id };
    });
    await syncDevice(host, 'upload');
    for (const { old } of result) repo.deleteTodoItem(db, old);
    await syncDevice(host, 'upload');
    return result;
  });
  await onDevice(b, async ({ host }) => { await syncDevice(host, 'download'); });
  for (const device of [a, b]) await onDevice(device, async ({ host, storage }) => {
    const db = storage.database('vfs'), repo = host.ctx.vfsRepo.todos;
    repo.deleteTodoList(db, lists[device === a ? 0 : 1]!.id);
    repo.createTodoItem(db, { todoListId: lists[device === a ? 1 : 0]!.id, title: 'new' });
    if (device === a) return void await syncDevice(host, 'upload');
    expect((await syncDevice(host, 'bidirectional', 'manual')).conflicts_detected).toBe(4);
    const rows = await host.invoke<{ record_id: string; side: string; data_json: string }[]>('data_governance_list_record_conflicts', {});
    for (const [i, list] of lists.entries()) {
      const active = rows.find(row => row.record_id === list.id && row.side === (i ? 'cloud' : 'local'))!;
      expect(JSON.parse(active.data_json).__sync_cascade_delete.tables).toContainEqual({ table_name: 'todo_items', count: 2 });
      await resolveDeviceRecord(host, 'vfs', 'todo_lists', list.id, i ? 'keep_local' : 'keep_cloud');
    }
    await syncDevice(host, 'bidirectional');
  });
  const c = await initDevice('list-newcomer', cloud);
  for (const restored of [false, true]) {
    if (restored) await onDevice(b, async ({ host, storage }) => {
      for (const { id } of lists) host.ctx.vfsRepo.todos.restoreTodoList(storage.database('vfs'), id);
      await syncDevice(host, 'bidirectional');
    });
    for (const device of [a, c]) await onDevice(device, async ({ host, storage }) => {
      expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0);
      const db = storage.database('vfs');
      for (const { id, old } of lists) {
        const trash = db.pluck<string | null>('SELECT deleted_at FROM todo_lists WHERE id=?1', [id]);
        expect(trash).toEqual(restored ? null : expect.any(String));
        const independent = db.pluck('SELECT deleted_at FROM todo_items WHERE id=?1', [old]);
        expect(independent).toEqual(expect.any(String));
        expect(independent).not.toBe(trash);
        expect(db.all('SELECT title,deleted_at FROM todo_items WHERE todo_list_id=?1 AND id<>?2 ORDER BY title', [id, old]))
          .toEqual([{ title: 'new', deleted_at: trash }, { title: 'original', deleted_at: trash }]);
      }
      expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    });
  }
}, 60_000);

it.each([false, true])('refuses upload-only across an unseen edit/deletion boundary without touching either side (local deletion: %s)', async localDelete => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('note-source', cloud);
  const b = await initDevice('note-offline', cloud);
  const id = await onDevice(a, async ({ host }) => {
    const note = await host.invoke<{ id: string }>('notes_create', { note: { title: 'base', content_md: 'original' } });
    await syncDevice(host, 'upload');
    return note.id;
  });
  const instance = (await readRemoteInstanceId(cloud))!;
  await onDevice(b, async ({ host }) => { await syncDevice(host, 'download'); });
  const edit = (host: DeviceHost, remove: boolean) => remove
    ? host.invoke('notes_delete', { id })
    : host.invoke('notes_update', { note: { id, title: 'offline edit' } });
  await onDevice(a, async ({ host }) => {
    await edit(host, !localDelete);
    await syncDevice(host, 'upload');
  });
  // A rejected upload must not even negotiate a format upgrade.
  if (localDelete) await cloud.put('data_governance/format.json', Buffer.from('{"format_version":3,"min_reader_version":3}'));
  await onDevice(b, async ({ host, storage }) => {
    await edit(host, localDelete);
    const rows = storage.database('vfs');
    const before = () => ({ note: rows.all('SELECT id,title,deleted_at FROM notes'),
      pending: pendingRowCount(rows, 'vfs'), cursors: host.ctx.syncSupport.state.cursors(instance) });
    const local = before();
    const remote = async () => (await cloud.list('data_governance/')).map(file => [file.key, cloud.bytes(file.key)]);
    const original = await remote();
    const command = localDelete ? 'data_governance_run_sync' : 'data_governance_run_sync_with_progress';
    expect(local.pending).toBeGreaterThan(0);
    await expect(host.invoke(command, { direction: 'upload' })).rejects.toContain('E_SYNC_UPLOAD_DELETE_CONFLICT');
    expect(before()).toEqual(local);
    expect(await remote()).toEqual(original);
    const merged = await syncDevice(host, 'bidirectional');
    expect(merged.conflicts_detected).toBeGreaterThan(0);
    expect(merged.changes_uploaded).toBe(0);
    await resolveDeviceRecord(host, 'vfs', 'notes', id, localDelete ? 'keep_cloud' : 'keep_local');
    await syncDevice(host, 'bidirectional');
  });
  for (const peer of [a, await initDevice('note-new', cloud)]) await onDevice(peer, async ({ host, storage }) => {
    expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0);
    expect(storage.database('vfs').all('SELECT title,deleted_at FROM notes')).toEqual([{ title: 'offline edit', deleted_at: null }]);
  });
}, 60_000);

it.each([
  { resolution: 'keep_local', columns: false, unsupported: false },
  { resolution: 'keep_cloud', columns: false, unsupported: false },
  { resolution: 'keep_cloud', columns: true, unsupported: false },
  { resolution: 'keep_cloud', columns: true, unsupported: true },
])('defers an unsent hard deletion and publishes only the explicit choice ($resolution, columns=$columns, unsupported=$unsupported)', async ({
  resolution, columns, unsupported,
}) => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('published-notes', cloud);
  const b = await initDevice('offline-purge', cloud);
  const id = await onDevice(a, async ({ host }) => {
    const note = await host.invoke<{ id: string }>('notes_create', { note: { title: 'base', content_md: 'original' } });
    await syncDevice(host, 'upload');
    return note.id;
  });
  await onDevice(b, async ({ host }) => { await syncDevice(host, 'download'); });
  const baseline = await onDevice(a, async ({ host, storage }) => {
    await host.invoke('notes_update', { note: { id, title: 'changed' } });
    const db = storage.database('vfs');
    if (columns) {
      await host.invoke('notes_enable_columns', { noteId: id, lease: null,
        expectedUpdatedAt: db.pluck<string>('SELECT updated_at FROM notes WHERE id=?1', [id]) });
    }
    const pinned = db.pluck<string>('SELECT baseline_version_id FROM note_document_formats WHERE note_id=?1', [id]);
    if (columns) {
      expect(pinned).toBeTruthy();
      replaceStoredUnknownFields(db, 'note_document_revisions', pinned!, { future_annotation: 'retained' });
    }
    await syncDevice(host, 'upload');
    return pinned;
  });
  await onDevice(b, async ({ host, storage }) => {
    await host.invoke('notes_delete', { id });
    await host.invoke('notes_hard_delete', { id });
    const result = await syncDevice(host, 'bidirectional', 'manual');
    expect(result.changes_uploaded).toBe(0);
    expect(result.conflicts_detected).toBeGreaterThan(0);
    expect(result.error_message).toBeFalsy();
    const db = storage.database('vfs');
    expect(db.all('SELECT id FROM notes')).toEqual([]);
    expect(db.pluck('SELECT COUNT(*) FROM note_document_revisions')).toBe(0);
    expect(db.pluck("SELECT COUNT(*) FROM __sync_quarantine WHERE table_name='note_document_revisions'")).toBeGreaterThan(0);
    if (unsupported) {
      // An older embedded version may use a format the current client cannot open.
      const row = db.get<{ payload_json: string; error: string }>(
        "SELECT payload_json,error FROM __sync_quarantine WHERE json_extract(payload_json,'$.data.source')='created' LIMIT 1")!;
      const revision = parseSyncChange(row.payload_json);
      assert(isJsonObject(revision.data));
      revision.data.serializer_version = 'unsupported-future-v2';
      quarantineChange(db, revision, row.error);
    }
    await resolveDeviceRecord(host, 'vfs', 'notes', id, resolution);
    const remaining = await host.invoke<Array<{ table_name: string }>>('data_governance_list_record_conflicts', {});
    expect(remaining.map(row => row.table_name)).toEqual(columns ? ['note_document_formats', 'note_document_formats'] : []);
    if (columns) {
      await resolveDeviceRecord(host, 'vfs', 'note_document_formats', id, resolution);
      expect(getRecordData(db, 'note_document_revisions', baseline!, 'version_id')).toMatchObject({
        note_id: id, pinned: 1, future_annotation: 'retained',
      });
      expect(await host.invoke('notes_get_format', { noteId: id })).toMatchObject({
        baseline_version_id: baseline, required_capabilities: ['ds-columns-v1'],
      });
    }
    expect(db.pluck('SELECT COUNT(*) FROM __sync_quarantine')).toBe(unsupported ? 1 : 0);
    expect(db.pluck('SELECT COUNT(*) FROM note_document_formats')).toBe(resolution === 'keep_cloud' ? 1 : 0);
    expect(await host.invoke('data_governance_list_record_conflicts', {})).toEqual([]);
    const next = await syncDevice(host, 'bidirectional');
    if (unsupported) expect(next.error_message).toContain('1 条变更应用失败');
    else expect(next.error_message).toBeFalsy();
    expect(pendingRowCount(db, 'vfs')).toBe(0);
  });
  for (const peer of [a, await initDevice('fresh-reader', cloud)]) await onDevice(peer, async ({ host, storage }) => {
    expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0);
    const db = storage.database('vfs');
    expect(db.all('SELECT n.title,n.deleted_at,r.data FROM notes n LEFT JOIN resources r ON r.id=n.resource_id'))
      .toEqual(resolution === 'keep_cloud' ? [{ title: 'changed', deleted_at: null, data: 'original' }] : []);
    if (columns) expect(getRecordData(db, 'note_document_revisions', baseline!, 'version_id')).toMatchObject({
      note_id: id, pinned: 1, future_annotation: 'retained',
    });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
}, 60_000);

it.each([3, 4])('v%s upload alone cannot acknowledge peer shards, unpublished objects, legacy or duplicate sequences', async version => {
  const cloud = new MemoryStorage('webdav');
  await cloud.put('data_governance/format.json', Buffer.from(JSON.stringify({ format_version: version, min_client: version })));
  const source = await initDevice('cursor-owner', cloud);
  const reader = await initDevice('cursor-reader', cloud);
  const publish = (number: number) => onDevice(source, async ({ host, storage }) => {
    storage.database('vfs').run(`INSERT INTO todo_lists(id,title,created_at,updated_at)
      VALUES (?1,'peer','2025-01-01','2025-01-02')`, [`peer-${number}`]);
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(1);
  });
  await publish(1);
  const instance = (await readRemoteInstanceId(cloud, true))!;
  const [first] = await listAllChangeKeys(cloud);
  const manifest = deviceManifestKey(source.deviceId);
  await onDevice(reader, async ({ host }) => { await syncDevice(host, 'download'); });
  for (const n of [2, 3]) {
    const previous = cloud.bytes(manifest)!;
    await publish(n);
    // A shard may be durable even when updating the author's manifest fails.
    if (n === 3) await cloud.put(manifest, previous);
    await onDevice(reader, async ({ host, storage }) => {
      const codec = await createPayloadCodec(undefined, null);
      const state = host.ctx.syncSupport.state;
      const behind = () => hasUnappliedRemoteChanges(cloud, { deviceId: reader.deviceId, codec }, state);
      const db = storage.database('vfs');
      try {
        const before = state.cursors(instance);
        db.run(`INSERT INTO todo_lists(id,title,created_at,updated_at)
          VALUES (?1,'local','2025-01-01','2025-01-02')`, [`reader-${n}`]);
        expect(pendingRowCount(db, 'vfs')).toBe(1);
        expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(1);
        expect(pendingRowCount(db, 'vfs')).toBe(0);
        expect(state.cursors(instance)).toEqual(before);
        expect(await behind()).toBe(true);
        expect((await syncDevice(host, 'download')).changes_downloaded).toBe(1);
        expect(await behind()).toBe(false);
        if (n === 3) {
          await cloud.put(`${first}.tmp`, new Uint8Array());
          expect(await behind()).toBe(false);
          const legacy = 'data_governance/changes/cursor-owner/1700000000.json';
          await cloud.put(legacy, Buffer.from('[]'));
          expect(await behind()).toBe(true);
          state.markLegacyProcessed(instance, legacy);
          expect(await behind()).toBe(false);
          await cloud.put(first!.replace('.json.zst', '-duplicate.json.zst'), cloud.bytes(first!)!);
          expect(await behind()).toBe(true);
        }
      } finally { codec.dispose(); }
    });
  }
}, 60_000);

it('never acknowledges pending resources in the other database when their IDs coincide', async () => {
  const device = await initDevice('separate-resources', new MemoryStorage());
  await onDevice(device, async ({ storage }) => {
    for (const [database, id] of [['vfs', 'one'], ['chat_v2', 'two']] as const) {
      storage.database(database).run(`INSERT INTO resources(id,hash,type,data,created_at,updated_at)
        VALUES (?1,?2,'note','local',1,1)`, [id, 'hash-' + id]);
    }
    const resources = async () => (await collectSyncChanges(storage, null)).filter(c => c.table_name === 'resources');
    const pending = await resources();
    expect(pending).toHaveLength(2);
    const incoming = pending.map(c => ({
      ...c, source_device_id: 'remote', database_name: c.database_name === 'chat_v2' ? 'vfs' : 'chat_v2',
      data: { id: c.record_id, hash: 'hash-' + c.record_id, type: 'note', data: 'remote', created_at: 1, updated_at: 1 },
    }));
    const watermarks = captureDownloadPendingWatermarks(storage);
    const applied = applyDownloadedChangesToDatabases(storage, incoming, 'KeepLatest', device.deviceId);
    expect(applied.total_success).toBe(2);
    const partition = partitionUploadCandidatesAfterDownload(pending, applied.applied_keys, new Set(), incoming, storage);
    expect(partition.toUpload).toEqual(pending);
    expect(markDownloadSupersededKeys(storage, watermarks, applied.applied_keys, new Set(), incoming).size).toBe(0);
    expect(await resources()).toEqual(pending);
    const open = storage.openFile.bind(storage);
    const failure = vi.spyOn(storage, 'openFile').mockImplementation((path, options) => {
      if (path === storage.pathOf('chat_v2')) throw new Error('second database inaccessible');
      return open(path, options);
    });
    try {
      expect(() => markUploadedChanges(storage, pending)).toThrow('second database inaccessible');
      expect(() => markDownloadSupersededKeys(storage, watermarks, new Set(['resources\u001fone']), new Set()))
        .toThrow('second database inaccessible');
    } finally { failure.mockRestore(); }
    expect(await resources()).toEqual(pending);
  });
});

it.each(['data_governance_run_sync', 'data_governance_run_sync_with_progress'])(
  '%s keeps pending owners and direct relations when the pull first defers their resource', async command => {
    const cloud = new MemoryStorage();
    const sender = await initDevice('same-round-resource-sender', cloud);
    const receiver = await initDevice('same-round-resource-receiver', cloud);
    const { id, resourceId } = await onDevice(sender, async ({ host, storage }) => {
      const { id } = await host.invoke<{ id: string }>('notes_create', { note: { title: 'Original', content_md: 'Original' } });
      expect(await host.invoke<SyncResponse>(command, { direction: 'upload', strategy: 'keep_latest' })).toMatchObject({ success: true });
      return { id, resourceId: storage.database('vfs').pluck<string>('SELECT resource_id FROM notes WHERE id=?1', [id])! };
    });
    let independentId: string;
    await onDevice(receiver, async ({ host, storage }) => {
      expect(await host.invoke<SyncResponse>(command, { direction: 'download', strategy: 'keep_latest' })).toMatchObject({ success: true });
      await host.invoke('notes_update', { note: { id, title: 'Pending' } });
      independentId = (await host.invoke<{ id: string }>('notes_create', { note: { title: 'Independent', content_md: 'Independent' } })).id;
      storage.database('vfs').run(`INSERT INTO note_learning_relations
        (id, note_id, relation_type, resource_id, locator_json, created_at, updated_at)
        VALUES ('direct-relation', ?1, 'source', ?2, '{}', datetime('now'), datetime('now'))`, [independentId, resourceId]);
    });
    await onDevice(sender, async ({ host, storage }) => {
      storage.database('vfs').run("UPDATE resources SET data='Cloud', updated_at=updated_at+1000 WHERE id=?1", [resourceId]);
      expect(await host.invoke<SyncResponse>(command, { direction: 'upload', strategy: 'keep_latest' })).toMatchObject({ success: true });
    });
    await onDevice(receiver, async ({ host, storage }) => {
      const vfs = storage.database('vfs');
      const held = [['notes', id], ['note_learning_relations', 'direct-relation']] as const;
      const pending = await collectSyncChanges(storage, null);
      for (const [table, record] of held) {
        expect(pending).toContainEqual(expect.objectContaining({ table_name: table, record_id: record }));
      }
      const response = await host.invoke<SyncResponse>(command, { direction: 'bidirectional', strategy: 'keep_latest' });
      expect(response).toMatchObject({ success: true, conflicts_detected: 2 });
      expect(vfs.all('SELECT DISTINCT table_name, record_id FROM __sync_conflicts WHERE resolved_at IS NULL'))
        .toEqual([{ table_name: 'resources', record_id: resourceId }]);
      for (const [table, record] of held) {
        expect(vfs.pluck(`SELECT sync_version FROM __change_log
          WHERE table_name=?1 AND record_id=?2 ORDER BY id DESC LIMIT 1`, [table, record])).toBe(0);
      }
    });
    await onDevice(sender, async ({ host, storage }) => {
      expect(await host.invoke<SyncResponse>(command, { direction: 'download', strategy: 'keep_latest' })).toMatchObject({ success: true });
      const vfs = storage.database('vfs');
      expect(vfs.pluck('SELECT title FROM notes WHERE id=?1', [id])).toBe('Original');
      expect(vfs.pluck('SELECT title FROM notes WHERE id=?1', [independentId])).toBe('Independent');
      expect(vfs.pluck("SELECT COUNT(*) FROM note_learning_relations WHERE id='direct-relation'")).toBe(0);
    });
  },
);

describe('G30 download-superseded and non-RowSync pending count convergence to 0', () => {
  it('partitions download-superseded changes separately from deferred conflicts without marking deferred conflict rows', () => {
    const mkChange = (
      id: number,
      table_name: string,
      record_id: string,
      data: EngineChange['data'] = { id: record_id },
    ): EngineChange => ({
      table_name,
      record_id,
      operation: 'Update',
      data,
      changed_at: '2026-11-25T10:00:00Z',
      change_log_id: id,
      database_name: 'vfs',
      suppress_change_log: null,
      source_device_id: null,
      source_seq: null,
    });

    const enriched: EngineChange[] = [
      mkChange(1, 'notes', 'note-overwritten', { id: 'note-overwritten', resource_id: 'res-overwritten' }),
      mkChange(2, 'resources', 'res-overwritten'),
      mkChange(3, 'notes', 'note-conflict', { id: 'note-conflict', resource_id: 'res-conflict' }),
      mkChange(4, 'resources', 'res-conflict'),
      mkChange(5, 'note_document_formats', 'note-conflict'),
      mkChange(6, 'notes', 'note-local-only', { id: 'note-local-only', resource_id: 'res-local-only' }),
      mkChange(7, 'chat_v2_session_mistakes', 's:chapter-2'),
      mkChange(8, 'chat_v2_session_mistakes', '["s","chapter-3"]'),
      mkChange(6, 'note_learning_relations', 'direct-relation', { note_id: 'note-local-only', resource_id: 'res-held' }),
    ];
    const appliedKeys = new Set(['notes\u001fnote-overwritten', 'resources\u001fres-overwritten', 'resources\u001fres-conflict',
      'chat_v2_session_mistakes\u001f["s","chapter-2"]']);
    const deferredConflictKeys = new Set(['notes\u001fnote-conflict', 'chat_v2_session_mistakes\u001fs:chapter-3', 'resources\u001fres-held']);

    const { toUpload, supersededByDownload, toMark } = partitionUploadCandidatesAfterDownload(
      enriched,
      appliedKeys,
      deferredConflictKeys,
    );
    expect(toUpload.map(c => c.change_log_id)).toEqual([6]);
    expect(supersededByDownload.map(c => c.change_log_id)).toEqual([1, 2, 7]);
    expect(toMark.map(c => c.change_log_id)).toEqual([1, 2, 7]);
  });

  it('converges pending changes to 0 across bidirectional progress sync, plain sync, and download sync when remote overwrites local pending rows (even when filtered.length === 0)', async () => {
    for (const command of ['data_governance_run_sync_with_progress', 'data_governance_run_sync'] as const) {
      const cloud = new MemoryStorage('webdav');
      const devA = await initDevice(`dev-a-${command}`, cloud);
      const devB = await initDevice(`dev-b-${command}`, cloud);

      const noteId = await onDevice(devA, async ({ host }) => {
        const created = await host.invoke<{ id: string }>('notes_create', {
          note: { title: 'Converge Note', content_md: 'v1' },
        });
        const push = await host.invoke<SyncResponse>(command, {
          direction: 'bidirectional',
          strategy: 'keep_latest',
        });
        expect(push).toMatchObject({ success: true, error_message: null });
        return created.id;
      });

      await onDevice(devB, async ({ host }) => {
        const pull = await host.invoke<SyncResponse>(command, {
          direction: 'bidirectional',
          strategy: 'keep_latest',
        });
        expect(pull).toMatchObject({ success: true, error_message: null });
      });

      // Device B makes local edits (creating pending RowSync __change_log rows) AND has stale non-RowSync rows
      await onDevice(devB, async ({ host, storage }) => {
        await host.invoke('notes_update', {
          note: { id: noteId, content_md: 'B_LOCAL_SUPERSEDED' },
        });
        const vfs = storage.database('vfs');
        vfs.run(
          "INSERT INTO __change_log (table_name, record_id, operation, sync_version) VALUES ('note_tags', 'n1:tag', 'INSERT', 0), ('qbank_practice_drafts', 'd1', 'UPDATE', 0)",
        );
        const mistakes = storage.database('mistakes');
        mistakes.run(
          "INSERT INTO __change_log (table_name, record_id, operation, sync_version) VALUES ('settings', 'theme', 'UPDATE', 0)",
        );
        const beforeStatus = await host.invoke<{ total_pending_changes: number }>('data_governance_get_sync_status', {});
        expect(beforeStatus.total_pending_changes).toBeGreaterThan(0);
      });

      await new Promise(resolve => setTimeout(resolve, 15));

      // Device A updates the exact same note and pushes to cloud
      await onDevice(devA, async ({ host }) => {
        await host.invoke('notes_update', {
          note: { id: noteId, content_md: 'A_CLOUD_AUTHORITATIVE' },
        });
        const push = await host.invoke<SyncResponse>(command, {
          direction: 'bidirectional',
          strategy: 'keep_latest',
        });
        expect(push).toMatchObject({ success: true, error_message: null });
      });

      // Device B syncs with use_cloud: remote overwrites local note+resource -> filtered.length === 0!
      // All download-superseded local __change_log rows AND stale non-RowSync rows MUST converge to 0!
      await onDevice(devB, async ({ host, storage }) => {
        const sync1 = await host.invoke<SyncResponse>(command, {
          direction: 'bidirectional',
          strategy: 'use_cloud',
        });
        expect(sync1).toMatchObject({
          success: true,
          error_message: null,
        });
        expect(sync1.changes_downloaded).toBeGreaterThan(0);

        const status1 = await host.invoke<{ total_pending_changes: number; has_pending_changes: boolean }>(
          'data_governance_get_sync_status',
          {},
        );
        expect(status1.total_pending_changes).toBe(0);
        expect(status1.has_pending_changes).toBe(false);
        expect(getPendingBreakdown(storage).total_pending_changes).toBe(0);

        // Even raw __change_log must have 0 stuck sync_version=0 rows
        expect(storage.database('vfs').pluck<number>('SELECT COUNT(*) FROM __change_log WHERE sync_version = 0')).toBe(0);
        expect(storage.database('mistakes').pluck<number>('SELECT COUNT(*) FROM __change_log WHERE sync_version = 0')).toBe(0);

        // Second sync stays converged at 0 with 0 uploads
        const sync2 = await host.invoke<SyncResponse>(command, {
          direction: 'bidirectional',
          strategy: 'use_cloud',
        });
        expect(sync2).toMatchObject({ success: true, changes_uploaded: 0, error_message: null });
        const status2 = await host.invoke<{ total_pending_changes: number }>('data_governance_get_sync_status', {});
        expect(status2.total_pending_changes).toBe(0);

        const noteB = await host.invoke<{ content_md: string }>('notes_get', { id: noteId });
        expect(noteB.content_md).toBe('A_CLOUD_AUTHORITATIVE');
      });
    }
  }, 120000);

  it('rolls back marked download-superseded __change_log rows if final manifest upload fails', async () => {
    const cloud = new MemoryStorage('webdav');
    const devA = await initDevice('dev-a-rollback', cloud);
    const devB = await initDevice('dev-b-rollback', cloud);

    const noteId = await onDevice(devA, async ({ host }) => {
      const created = await host.invoke<{ id: string }>('notes_create', {
        note: { title: 'Rollback Note', content_md: 'v1' },
      });
      await host.invoke('data_governance_run_sync_with_progress', { direction: 'bidirectional', strategy: 'keep_latest' });
      return created.id;
    });

    await onDevice(devB, async ({ host }) => {
      await host.invoke('data_governance_run_sync_with_progress', { direction: 'bidirectional', strategy: 'keep_latest' });
      await host.invoke('notes_update', { note: { id: noteId, content_md: 'B_PENDING' } });
    });

    await new Promise(resolve => setTimeout(resolve, 15));

    await onDevice(devA, async ({ host }) => {
      await host.invoke('notes_update', { note: { id: noteId, content_md: 'A_REMOTE' } });
      await host.invoke('data_governance_run_sync_with_progress', { direction: 'bidirectional', strategy: 'keep_latest' });
    });

    // Fail the 2nd device manifest upload (the refreshed manifest upload after markUploadedChanges)
    let devBManifestPuts = 0;
    const flakyStorage = new Proxy(cloud, {
      get(target, prop, receiver) {
        if (prop === 'put') {
          return async (key: string, data: Uint8Array) => {
            if (key.includes('manifests/')) {
              devBManifestPuts += 1;
              if (devBManifestPuts >= 2) {
                throw new Error('WebDAV PUT manifest 失败: HTTP 503 Service Unavailable');
              }
            }
            return target.put(key, data);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as unknown as CloudStorage;

    await onDevice(
      devB,
      async ({ host, storage }) => {
        const failed = await host.invoke<SyncResponse>('data_governance_run_sync_with_progress', {
          direction: 'bidirectional',
          strategy: 'use_cloud',
        });
        expect(failed.success).toBe(false);
        expect(failed.error_message ?? '').toContain('上传刷新清单失败');

        // Rollback must restore sync_version = 0 for the superseded rows because manifest upload failed
        const remaining = storage.database('vfs').pluck<number>(
          "SELECT COUNT(*) FROM __change_log WHERE sync_version = 0 AND table_name IN ('notes', 'resources')",
        );
        expect(remaining).toBeGreaterThan(0);
      },
      { createStorage: async () => flakyStorage },
    );
  }, 120000);

  it('collectSyncChanges retires stale non-RowSync pending rows while preserving __plugin_sync_records', async () => {
    // Prior onDevice() calls dispose dstu.sync, which resets localRuntime to null; restore desktop FS port.
    setLocalRuntime(nodeLocalRuntime);
    const dir = mkdtempSync(join(tmpdir(), 'sync-retire-nonrowsync-'));
    dirs.push(dir);
    const storage = createStorageService({ baseDir: dir, dataLocalDir: dir });
    try {
      await storage.migrations.runAll();
      const vfs = storage.database('vfs');
      vfs.run('DELETE FROM __change_log');
      vfs.run(
        `INSERT INTO __change_log (table_name, record_id, operation, sync_version) VALUES
          ('note_tags', 'n1:t1', 'INSERT', 0),
          ('qbank_practice_drafts', 'draft-1', 'UPDATE', 0),
          ('__plugin_sync_records', '["p1","ns","r1"]', 'UPDATE', 0)`,
      );
      const mistakes = storage.database('mistakes');
      mistakes.run('DELETE FROM __change_log');
      mistakes.run(
        `INSERT INTO __change_log (table_name, record_id, operation, sync_version) VALUES
          ('settings', 'lang', 'UPDATE', 0),
          ('search_logs', 's1', 'INSERT', 0)`,
      );

      // Even before collection, status/breakdown ignores non-RowSync rows
      expect(getPendingBreakdown(storage).total_pending_changes).toBe(0);

      const collected = await collectSyncChanges(storage, null);
      expect(collected).toEqual([]);

      // Non-RowSync rows are retired from __change_log; __plugin_sync_records is preserved
      const remainingVfs = vfs.all<{ table_name: string }>(
        'SELECT table_name FROM __change_log WHERE sync_version = 0',
      );
      expect(remainingVfs.map(r => r.table_name)).toEqual(['__plugin_sync_records']);
      expect(mistakes.pluck<number>('SELECT COUNT(*) FROM __change_log WHERE sync_version = 0')).toBe(0);
    } finally {
      storage.dispose();
    }
  });

  it.each(['data_governance_run_sync', 'data_governance_run_sync_with_progress'])(
    '%s retires pre-download edits and keeps a newer edit to the same note pending', async (command) => {
    const cloud = new MemoryStorage('webdav');
    const devA = await initDevice('dev-a-download-only', cloud);
    const devB = await initDevice('dev-b-download-only', cloud);

    const noteId = await onDevice(devA, async ({ host }) => {
      const created = await host.invoke<{ id: string }>('notes_create', {
        note: { title: 'Download Converge', content_md: 'v1' },
      });
      await host.invoke('data_governance_run_sync_with_progress', { direction: 'bidirectional', strategy: 'keep_latest' });
      return created.id;
    });

    await onDevice(devB, async ({ host, storage }) => {
      await host.invoke('data_governance_run_sync_with_progress', { direction: 'bidirectional', strategy: 'keep_latest' });
      // Simulate local pending edits directly on notes + resources (no extra local-only revision rows)
      const vfs = storage.database('vfs');
      const noteRow = vfs.get<{ resource_id: string }>('SELECT resource_id FROM notes WHERE id = ?1', [noteId])!;
      vfs.run("UPDATE notes SET title = 'B_LOCAL_TITLE' WHERE id = ?1", [noteId]);
      vfs.run("UPDATE resources SET data = 'B_LOCAL_BODY' WHERE id = ?1", [noteRow.resource_id]);
      const before = await host.invoke<{ total_pending_changes: number }>('data_governance_get_sync_status', {});
      expect(before.total_pending_changes).toBeGreaterThanOrEqual(2);
    });

    await new Promise(resolve => setTimeout(resolve, 15));

    await onDevice(devA, async ({ host }) => {
      await host.invoke('notes_update', { note: { id: noteId, title: 'A_CLOUD_TITLE', content_md: 'A_CLOUD_NEW' } });
      await host.invoke('data_governance_run_sync_with_progress', { direction: 'bidirectional', strategy: 'keep_latest' });
    });

    await onDevice(devB, async ({ host, storage }) => {
      const db = storage.database('vfs');
      const apply = host.ctx.sync.applyDownloadedChangesToDatabases.bind(host.ctx.sync);
      let editId: number | bigint | undefined;
      vi.spyOn(host.ctx.sync, 'applyDownloadedChangesToDatabases').mockImplementation(async (...args) => {
        const applied = await apply(...args);
        expect(applied.applied_keys).toContain(`notes\u001f${noteId}`);
        db.run("UPDATE notes SET title = 'B_EDIT_DURING_DOWNLOAD' WHERE id = ?1", [noteId]);
        editId = db.pluck<number | bigint>(
          "SELECT max(id) FROM __change_log WHERE table_name = 'notes' AND record_id = ?1", [noteId],
        );
        return applied;
      });
      const dl = await host.invoke<SyncResponse>(command, {
        direction: 'download',
        strategy: 'use_cloud',
      });
      expect(dl).toMatchObject({ success: true, error_message: null });
      const status = await host.invoke<{ total_pending_changes: number }>('data_governance_get_sync_status', {});
      expect(editId).toBeDefined();
      expect(status.total_pending_changes).toBe(1);
      expect(db.all(
        "SELECT id, sync_version FROM __change_log WHERE sync_version = 0 AND table_name IN ('notes', 'resources')",
      )).toEqual([{ id: editId, sync_version: 0 }]);
      const noteB = await host.invoke<{ title: string; content_md: string }>('notes_get', { id: noteId });
      expect(noteB.title).toBe('B_EDIT_DURING_DOWNLOAD');
      expect(noteB.content_md).toBe('A_CLOUD_NEW');
    });
  }, 120000);

  it('BUG-T4A: ignores memory_state_version inside anki_decks.config_json so freshly paired devices converge with 0 conflicts and pending = 0', async () => {
    // 1) Semantic comparison strips memory_state_version recursively while preserving real edits
    const baseDeck = {
      id: 'deck_default',
      name: 'Default',
      config_json: '{"desired_retention":0.9}',
      updated_at: '2026-11-24T03:00:41Z',
    };
    const stampedDeck = {
      id: 'deck_default',
      name: 'Default',
      config_json: '{"desired_retention":0.9,"memory_state_version":"fsrs-rs-6.6"}',
      updated_at: '2026-11-25T21:01:25Z',
    };
    const editedRetentionDeck = {
      id: 'deck_default',
      name: 'Default',
      config_json: '{"desired_retention":0.85,"memory_state_version":"fsrs-rs-6.6"}',
      updated_at: '2026-11-25T21:01:25Z',
    };
    const editedParamsDeck = {
      id: 'deck_default',
      name: 'Default',
      config_json: '{"desired_retention":0.9,"fsrs_params":[0.4,0.6],"memory_state_version":"fsrs-rs-6.6"}',
      updated_at: '2026-11-25T21:01:25Z',
    };
    const renamedDeck = {
      ...stampedDeck,
      name: 'My Custom Deck',
    };

    expect(recordsSemanticallyEqualForSync(stampedDeck, baseDeck)).toBe(true);
    expect(recordsSemanticallyEqualForSync(baseDeck, stampedDeck)).toBe(true);
    expect(recordsSemanticallyEqualForSync(editedRetentionDeck, baseDeck)).toBe(false);
    expect(recordsSemanticallyEqualForSync(editedParamsDeck, baseDeck)).toBe(false);
    expect(recordsSemanticallyEqualForSync(renamedDeck, baseDeck)).toBe(false);

    // 2) Full 2-device sync repro: Device A uploads fresh deck_default without memory_state_version;
    // freshly paired Device B already has memory_state_version stamped into config_json -> 0 conflicts, pending = 0!
    const cloud = new MemoryStorage('webdav');
    const devA = await initDevice('dev-a-t4a-deck', cloud);
    const devB = await initDevice('dev-b-t4a-deck', cloud);

    await onDevice(devA, async ({ host, storage }) => {
      const mistakesA = storage.database('mistakes');
      mistakesA.run(
        `UPDATE anki_decks SET config_json = '{"desired_retention":0.9}', updated_at = '2026-11-24T03:00:41.000Z'
         WHERE id = 'deck_default'`,
      );
      const pushA = await host.invoke<SyncResponse>('data_governance_run_sync_with_progress', {
        direction: 'bidirectional',
        strategy: 'keep_latest',
      });
      expect(pushA).toMatchObject({ success: true, conflicts_detected: 0, error_message: null });
    });

    await onDevice(devB, async ({ host, storage }) => {
      const mistakesB = storage.database('mistakes');
      // Simulate ensureMemoryStatesCurrent stamping memory_state_version before first sync (leaves INSERT + UPDATE pending)
      mistakesB.run(
        `UPDATE anki_decks SET config_json = '{"desired_retention":0.9,"memory_state_version":"fsrs-rs-6.6"}',
         updated_at = '2026-11-25T21:01:25.000Z' WHERE id = 'deck_default'`,
      );
      const syncB = await host.invoke<SyncResponse>('data_governance_run_sync_with_progress', {
        direction: 'bidirectional',
        strategy: 'keep_latest',
      });
      expect(syncB).toMatchObject({ success: true, conflicts_detected: 0, error_message: null });

      const statusB = await host.invoke<{ total_pending_changes: number }>('data_governance_get_sync_status', {});
      expect(statusB.total_pending_changes).toBe(0);
      expect(mistakesB.pluck<number>('SELECT COUNT(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(0);
      expect(mistakesB.pluck<number>('SELECT COUNT(*) FROM __change_log WHERE sync_version = 0')).toBe(0);
    });
  }, 120000);
});

it.each(['data_governance_run_sync', 'data_governance_run_sync_with_progress'] as const)(
  '%s leaves pending changes in the original account until they can be acknowledged there',
  async command => {
    const original = new MemoryStorage('webdav');
    const other = new MemoryStorage('webdav');
    const source = await initDevice('switch-account-source', original);
    const marker = 'internal.sync.last_instance';
    let oldId: string | null = null;
    await onDevice(source, async ({ host, settings }) => {
      const saved = await host.invoke<{ id: string }>('notes_create', { note: { title: '旧目录', content_md: '正文' } });
      await syncDevice(host, 'upload');
      oldId = await readRemoteInstanceId(original);
      expect(oldId).toBeTruthy();
      expect(settings.get(marker)).toBe(oldId);
      await host.invoke('notes_delete', { id: saved.id });
      await host.invoke('notes_create', { note: { title: '离线记录', content_md: '仅原账号可见' } });
      if (command === 'data_governance_run_sync') settings.delete(marker); // pre-upgrade device
    });
    source.cloud = other;
    await onDevice(source, async ({ host, settings, storage }) => {
      const before = getPendingBreakdown(storage);
      expect(before.total_pending_changes).toBeGreaterThan(0);
      const saved = settings.get(marker);
      await host.invoke('data_governance_list_unsynced_items', { cloudConfig: {} });
      for (const direction of ['upload', 'download', 'bidirectional', 'initialize_empty']) {
        await expect(host.invoke(command, { direction })).rejects.toContain('E_SYNC_PENDING_OTHER_ROOT');
      }
      expect(getPendingBreakdown(storage)).toEqual(before);
      expect(settings.get(marker)).toBe(saved);
      expect(other.keys().filter(key => !key.includes('/locks/'))).toEqual([]);
    });
    source.cloud = original;
    await onDevice(source, async ({ host, storage, settings }) => {
      expect((await syncDevice(host, 'upload')).changes_uploaded).toBeGreaterThan(0);
      expect(getPendingBreakdown(storage).total_pending_changes).toBe(0);
      expect(settings.get(marker)).toBe(oldId);
    });
    source.cloud = other;
    await onDevice(source, async ({ host, settings }) => {
      await syncDevice(host, 'initialize_empty');
      expect(settings.get(marker)).toBe(await readRemoteInstanceId(other));
      expect(settings.get(marker)).not.toBe(oldId);
    });
  },
);

it.each(['asset', 'blob', 'workspace'] as const)('blocks cross-account publication of an isolated %s deletion queue', async kind => {
  const device = await initDevice('queue-source', new MemoryStorage('webdav'));
  await onDevice(device, async ({ host, storage }) => {
    await host.invoke('notes_create', { note: { title: '保留', content_md: '正文' } });
    await syncDevice(host, 'upload');
    const db = storage.database(kind === 'workspace' ? 'chat_v2' : 'vfs');
    if (kind === 'asset') db.run("INSERT INTO __asset_deletion_queue(key) VALUES ('active/notes_assets/a.png')");
    if (kind === 'blob') db.run('INSERT INTO __blob_deletion_queue(hash) VALUES (?)', ['a'.repeat(64)]);
    if (kind === 'workspace') db.run("INSERT INTO __workspace_deletion_queue(workspace_id) VALUES ('ws_test')");
    expect(getPendingBreakdown(storage).total_pending_changes).toBe(0);
  });
  device.cloud = new MemoryStorage('webdav');
  await onDevice(device, async ({ host, storage }) => {
    await expect(host.invoke('data_governance_run_sync_with_progress', { direction: 'bidirectional' }))
      .rejects.toContain('E_SYNC_PENDING_OTHER_ROOT');
    const db = storage.database(kind === 'workspace' ? 'chat_v2' : 'vfs');
    expect(db.pluck(`SELECT COUNT(*) FROM __${kind}_deletion_queue`)).toBe(1);
    expect(device.cloud.keys().filter(key => !key.includes('/locks/'))).toEqual([]);
  });
});
