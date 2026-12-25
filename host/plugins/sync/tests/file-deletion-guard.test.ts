import './local-runtime-fixture.ts';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import { createNodeFiles } from '../../../platform/files/index.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import { compression } from '../../../platform/native/compression/index.ts';
import { createSettingsStore } from '../../../platform/settings/index.ts';
import * as syncPass from '../repository/sync-pass.ts';
import { createManifest } from '../src/merge.ts';
import * as preferences from '../src/preferences-sync.ts';
import { executePlainSync } from '../src/record-plain.ts';
import * as uploads from '../src/upload-changes.ts';
import syncSupport from '../../sync-support/index.ts';
import { sanitizeAssetKey } from '../src/asset-filenames.ts';
import { publishFileDeletionsWithOutcome, runFileLevelSync, type FileLevelSyncOptions } from '../src/file-level-sync.ts';
import * as transfers from '../src/file-tombstone-sync.ts';
import { createPayloadCodec } from '../src/payload.ts';
import { MemoryStorage } from './pending-convergence.support.ts';

const root = mkdtempSync(join(tmpdir(), 'sync-deletion-guard-'));
const template = join(root, 'empty');
const open = (dir: string) => createStorageService({ baseDir: dir, dataLocalDir: dir, auditDbPath: null });
const cleanup: Array<() => Promise<void>> = [];
const kept = 'active/notes_assets/live/keep.txt';
const removed = 'active/notes_assets/removed/x?.txt';
const obsolete = 'active/old_area/obsolete.txt';
const hash = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const blobPath = (bytes: string) => `${hash(bytes).slice(0, 2)}/${hash(bytes)}.bin`;

// Copy a closed, migrated database so every case starts with empty queues and real journal triggers.
beforeAll(async () => {
  const storage = open(template);
  try { await storage.migrations.runAll(); } finally { storage.dispose(); }
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dispose of cleanup.splice(0)) await dispose();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function device(cloud = new MemoryStorage('webdav'), deviceId = 'reader') {
  const dir = mkdtempSync(join(root, deviceId));
  cpSync(template, dir, { recursive: true });
  const storage = open(dir);
  const files = createNodeFiles({ roots: [{ name: 'appData', path: dir }] });
  const host = await createTestHost({
    app: { dataDir: dir }, plugins: [syncSupport], provide: { storage, files, vfsRepo: {}, notes: {} },
  });
  const codec = await createPayloadCodec(undefined, null);
  cleanup.push(async () => {
    codec.dispose();
    await host.dispose();
    storage.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  const { tombstones, state } = host.ctx.syncSupport;
  const options: FileLevelSyncOptions = {
    deviceId, codec, localStorage: storage, tombstones, openState: () => state,
    isCancelled: () => false, retainedNoteAssets: () => new Set([kept]),
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
  const barrier = { enterMaintenanceMode: vi.fn(async () => {}), exitMaintenanceMode: vi.fn(() => {}) };
  const vfs = storage.database('vfs'), chat = storage.database('chat_v2');
  const active = storage.locations.activeDir, now = new Date().toISOString();
  function enqueue(kind: 'blob' | 'asset' | 'workspace', id: string) {
    const db = kind === 'workspace' ? chat : vfs;
    const field = { blob: 'hash', asset: 'key', workspace: 'workspace_id' }[kind];
    db.run(`INSERT INTO __${kind}_deletion_queue(${field},deleted_at) VALUES(?,?)`, [id, now]);
    db.run(`INSERT INTO __file_deletion_journal(operation_id,target_kind,entity_key,local_path,state,prepared_at,ready_at)
      VALUES(?,?,?,?,'ready',?,?)`, [id, kind, id, id, now, now]);
  }
  const snapshot = () => [
    vfs.all('SELECT * FROM __blob_deletion_queue ORDER BY hash'),
    vfs.all('SELECT * FROM __asset_deletion_queue ORDER BY key'),
    chat.all('SELECT * FROM __workspace_deletion_queue ORDER BY workspace_id'),
    ...[vfs, chat].map(db => db.all('SELECT * FROM __file_deletion_journal ORDER BY operation_id')),
  ];
  const retainBlob = () => vfs.run('INSERT INTO blobs(hash,relative_path,size,ref_count,created_at) VALUES(?,?,?,1,?)',
    [hash('live'), blobPath('live'), 4, Date.now()]);
  const indexWorkspace = (id: string) => chat.run(
    'INSERT INTO workspace_index(workspace_id,creator_session_id,created_at,updated_at) VALUES(?,?,?,?)',
    [id, 'local-session', now, now]);
  const publish = (skipped = 0) => publishFileDeletionsWithOutcome(cloud, options, barrier, 'Bidirectional', skipped);
  const transfer = (direction: 'Upload' | 'Download' | 'Bidirectional') => runFileLevelSync(cloud, active, direction, options, barrier);
  return { cloud, options, storage, active, barrier, vfs, chat, enqueue, snapshot, retainBlob, indexWorkspace, publish, transfer };
}

it('completes a retained deletion locally without publishing a tombstone', async () => {
  const f = await device();
  f.enqueue('asset', kept);
  await expect(f.publish()).resolves.toEqual({ status: 'completed', warning: null });
  expect(f.vfs.pluck('SELECT state FROM __file_deletion_journal')).toBe('cancelled');
  expect(f.vfs.pluck('SELECT count(*) FROM __asset_deletion_queue')).toBe(0);
  expect(f.cloud.putLog).toEqual([]);
});

it.each(['retained blob', 'retained asset', 'obsolete and eligible assets'])(
  'preflights every queue before any local or remote write with %s', async scenario => {
    const f = await device();
    if (scenario === 'obsolete and eligible assets') {
      f.enqueue('asset', obsolete);
      f.enqueue('asset', removed);
    } else {
      if (scenario === 'retained blob') { f.enqueue('blob', hash('live')); f.retainBlob(); }
      else f.enqueue('asset', kept);
      f.enqueue('workspace', 'retired');
      f.indexWorkspace('unpublished');
    }
    const before = f.snapshot();
    // A rollback could hide an attempted cancellation from a final snapshot.
    for (const [db, kinds] of [[f.vfs, ['blob', 'asset']], [f.chat, ['workspace']]] as const) {
      for (const table of ['__file_deletion_journal', ...kinds.map(kind => `__${kind}_deletion_queue`)]) {
        for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
          db.exec(`CREATE TRIGGER forbid_${op}_${table} BEFORE ${op} ON ${table}
            BEGIN SELECT RAISE(ABORT, 'unexpected queue write'); END`);
        }
      }
    }
    const result = await f.publish(scenario === 'obsolete and eligible assets' ? 1 : 0);
    expect(result).toEqual({ status: 'deferred_before_write', warning: expect.stringContaining('请处理') });
    expect(f.snapshot()).toEqual(before);
    expect(f.cloud.putLog).toEqual([]);
    expect(f.barrier.enterMaintenanceMode).not.toHaveBeenCalled();
    expect(f.barrier.exitMaintenanceMode).not.toHaveBeenCalled();
  },
);

it('fails a late workspace guard after cancelling a retained asset locally', async () => {
  const f = await device();
  f.enqueue('asset', kept);
  f.enqueue('workspace', 'retired');
  f.options.retainedNoteAssets = () => {
    f.indexWorkspace('unpublished');
    return new Set([kept]);
  };
  expect(await f.publish()).toEqual({ status: 'failed', warning: expect.stringContaining('请处理') });
  expect(f.vfs.pluck('SELECT state FROM __file_deletion_journal')).toBe('cancelled');
  expect(f.chat.pluck('SELECT state FROM __file_deletion_journal')).toBe('ready');
  expect(f.cloud.putLog).toEqual([]);
});

it('fails a new asset conflict after a blob PUT and preserves the pending asset', async () => {
  const f = await device();
  f.enqueue('blob', hash('deleted'));
  f.enqueue('asset', removed);
  const put = f.cloud.put.bind(f.cloud);
  f.cloud.put = async (key, data) => {
    await put(key, data);
    if (key.includes('tombstone-events/blobs/')) {
      f.vfs.run("INSERT INTO __sync_conflicts(table_name,record_id,side,data_json) VALUES('notes','new','cloud','{}')");
    }
  };
  expect(await f.publish()).toEqual({ status: 'failed', warning: expect.stringContaining('请处理') });
  expect(f.cloud.putLog).toContainEqual(expect.stringContaining('tombstone-events/blobs/'));
  expect(f.vfs.pluck('SELECT count(*) FROM __blob_deletion_queue')).toBe(0);
  expect(f.vfs.pluck('SELECT key FROM __asset_deletion_queue')).toBe(removed);
});

it('reports a rate limit as a failure and records a retry', async () => {
  const f = await device();
  f.enqueue('blob', hash('deleted'));
  f.cloud.put = async () => { throw new Error('HTTP 429'); };
  expect(await f.publish()).toEqual({ status: 'failed', warning: expect.stringContaining('429') });
  expect(f.vfs.pluck('SELECT retry_count FROM __blob_deletion_queue')).toBe(1);
});

it('fails when a note starts referencing a missing asset during publication', async () => {
  const f = await device();
  f.enqueue('asset', kept);
  f.options.retainedNoteAssets = () => new Set(f.cloud.putLog.some(k => k.includes('tombstone-events/assets/')) ? [kept] : []);
  expect(await f.publish()).toEqual({ status: 'failed', warning: expect.stringContaining('均缺少原件') });
});

it('fails an unreadable queue even before the first write', async () => {
  const f = await device();
  f.vfs.exec('ALTER TABLE __blob_deletion_queue RENAME COLUMN hash TO invalid_fixture');
  expect(await f.publish()).toEqual({ status: 'failed', warning: expect.stringContaining('读取 blob 删除队列失败') });
  expect(f.cloud.putLog).toEqual([]);
});

it('honors cancellation already signalled at the record receipt', async () => {
  const f = await device();
  f.enqueue('asset', removed);
  const before = f.snapshot();
  f.options.isCancelled = () => true;
  await expect(f.publish()).rejects.toThrow('同步已取消');
  expect(f.snapshot()).toEqual(before);
  expect(f.cloud.putLog).toEqual([]);
});

it('honors a cancellation flag set by a successful blob PUT before sending assets', async () => {
  const f = await device();
  f.enqueue('blob', hash('deleted'));
  f.enqueue('asset', removed);
  f.options.isCancelled = () => f.cloud.putLog.some(k => k.includes('tombstone-events/blobs/'));
  await expect(f.publish()).rejects.toThrow('同步已取消');
  expect(f.cloud.putLog).toContainEqual(expect.stringContaining('tombstone-events/blobs/'));
  expect(f.cloud.putLog).not.toContainEqual(expect.stringContaining('tombstone-events/assets/'));
  expect(f.vfs.pluck('SELECT key FROM __asset_deletion_queue')).toBe(removed);
});

it('propagates cancellation set on a successful final asset return', async () => {
  const f = await device();
  const syncAssets = transfers.syncAssetsWithTombstones;
  let cancelled = false;
  f.options.isCancelled = () => cancelled;
  vi.spyOn(transfers, 'syncAssetsWithTombstones').mockImplementation(async (...args) => {
    const result = await syncAssets(...args);
    cancelled = true;
    return result;
  });
  await expect(f.transfer('Download')).rejects.toThrow('同步已取消');
  expect(cancelled).toBe(true);
});

function settingsFor(f: Awaited<ReturnType<typeof device>>) {
  const settings = createSettingsStore({
    db: () => f.storage.database('mistakes'), secureStore: () => null, isSensitiveKey: () => false,
  });
  f.options.settings = settings;
  return settings;
}

it('reports the workspace exit failure but downloads independent files and preferences', async () => {
  const sender = await device(new MemoryStorage('webdav'), 'sender');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const image = join('notes_assets', 'lesson', 'figure.png');
  const blob = join('vfs_blobs', blobPath('live'));
  for (const key of [image, blob]) mkdirSync(dirname(join(sender.active, key)), { recursive: true });
  writeFileSync(join(sender.active, image), png);
  writeFileSync(join(sender.active, blob), 'live');
  settingsFor(sender).save('theme_custom_color', 'blue', new Date().toISOString());
  expect(await sender.transfer('Upload')).toEqual({ failed: false, warning: null });

  const f = await device(sender.cloud);
  const settings = settingsFor(f);
  const blobs = vi.spyOn(transfers, 'syncBlobsWithTombstones');
  const prefs = vi.spyOn(preferences, 'syncPreferences');
  const assets = vi.spyOn(transfers, 'syncAssetsWithTombstones');
  f.barrier.exitMaintenanceMode.mockImplementation(() => { throw new Error('still read-only'); });
  await expect(f.transfer('Download')).resolves.toEqual({ failed: true, warning: 'still read-only' });
  expect(f.barrier.exitMaintenanceMode).toHaveBeenCalledTimes(3);
  expect(blobs).toHaveBeenCalledTimes(1);
  expect(prefs).toHaveBeenCalledTimes(1);
  expect(assets).toHaveBeenCalledTimes(1);
  expect(readFileSync(join(f.active, blob), 'utf8')).toBe('live');
  expect(readFileSync(join(f.active, image))).toEqual(png);
  expect(settings.get('theme_custom_color')).toBe('blue');
});

it('stops uploads, record publication and archiving after three unsuccessful exits', async () => {
  const f = await device();
  settingsFor(f).save('theme_custom_color', 'blue', new Date().toISOString());
  const blobs = vi.spyOn(transfers, 'syncBlobsWithTombstones');
  const prefs = vi.spyOn(preferences, 'syncPreferences');
  const assets = vi.spyOn(transfers, 'syncAssetsWithTombstones');
  const send = vi.spyOn(uploads, 'uploadEnrichedChanges');
  const mark = vi.spyOn(syncPass, 'markUploadedChanges');
  const archive = vi.spyOn(syncPass, 'archiveSyncedChangeLogs');
  f.barrier.exitMaintenanceMode.mockImplementation(() => { throw new Error('still read-only'); });
  const [result] = await executePlainSync(f.cloud, [{
    table_name: 'notes', record_id: 'lesson', operation: 'Insert', data: { id: 'lesson' }, changed_at: new Date().toISOString(),
  }], createManifest(f.options.deviceId, {}), 'Upload', 'KeepLatest', {
    ...f.options, compression, application: { apply: () => { throw new Error('unexpected download'); } },
  }, f.barrier, performance.now());
  expect(result).toMatchObject({ success: false, changes_uploaded: 0, error_message: 'still read-only' });
  expect(f.barrier.exitMaintenanceMode).toHaveBeenCalledTimes(3);
  for (const operation of [blobs, prefs, assets, send, mark, archive]) expect(operation).not.toHaveBeenCalled();
});

it('retains both the workspace deletion application and maintenance exit errors', async () => {
  const f = await device();
  f.enqueue('workspace', 'retired');
  vi.spyOn(f.options.tombstones, 'downloadWorkspaceTombstonesAfter').mockRejectedValue(new Error('cannot apply'));
  f.barrier.exitMaintenanceMode.mockImplementation(() => { throw new Error('cannot reopen'); });
  expect(await f.publish()).toEqual({ status: 'failed', warning: expect.stringContaining('cannot apply；cannot reopen') });
  expect(f.barrier.exitMaintenanceMode).toHaveBeenCalledTimes(3);
});

for (const direction of ['Download', 'Bidirectional'] as const) {
  it(`filters pending deletions but restores live files during ${direction}`, async () => {
    const sender = await device(new MemoryStorage('webdav'), 'sender');
    const portable = sanitizeAssetKey(removed)!;
    expect(portable).not.toBe(removed);
    const asset = (root: string, key: string) => join(root, key.slice('active/'.length));
    const blob = (root: string, content: string) => join(root, 'vfs_blobs', blobPath(content));
    const workspace = (root: string, id: string) => join(root, 'workspaces', `ws_${id}.db`);
    const write = (path: string, content: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    };
    write(asset(sender.active, kept), 'notes');
    write(asset(sender.active, portable), 'removed');
    for (const text of ['live', 'deleted']) write(blob(sender.active, text), text);
    mkdirSync(join(sender.active, 'workspaces'), { recursive: true });
    for (const id of ['ws_live', 'ws_retired']) {
      const db = sender.storage.openFile(workspace(sender.active, id));
      try {
        db.exec('CREATE TABLE workspace(id TEXT PRIMARY KEY)');
        db.run('INSERT INTO workspace VALUES (?)', [id]);
      } finally { sender.storage.close(db); }
    }
    expect(await sender.transfer('Upload')).toEqual({ failed: false, warning: null });
    // Prove that a receiver without pending deletes really can fetch all three objects.
    const control = await device(sender.cloud, 'control');
    expect(await control.transfer('Download')).toEqual({ failed: false, warning: null });
    const folder = dirname(asset(control.active, portable));
    const names = readdirSync(folder);
    expect(names).toHaveLength(1);
    expect(readFileSync(join(folder, names[0]!), 'utf8')).toBe('removed');
    expect(readFileSync(blob(control.active, 'deleted'), 'utf8')).toBe('deleted');
    expect(existsSync(workspace(control.active, 'ws_retired'))).toBe(true);

    const f = await device(sender.cloud);
    f.retainBlob();
    f.indexWorkspace('ws_live');
    f.vfs.transaction(() => {
      // The download filter must cover keys beyond the first publication batch.
      for (let i = 0; i < 500; i++) f.enqueue('asset', `active/notes_assets/first/${i}.txt`);
      for (const key of [removed, kept]) f.enqueue('asset', key);
      for (const text of ['live', 'deleted']) f.enqueue('blob', hash(text));
    });
    for (const id of ['ws_live', 'ws_retired']) f.enqueue('workspace', id);
    const before = f.snapshot();
    expect(await f.transfer(direction)).toEqual({ failed: false, warning: null });
    expect(f.snapshot()).toEqual(before);
    expect(existsSync(asset(f.active, removed))).toBe(false);
    expect(existsSync(asset(f.active, portable))).toBe(false);
    expect(existsSync(blob(f.active, 'deleted'))).toBe(false);
    expect(existsSync(workspace(f.active, 'ws_retired'))).toBe(false);
    expect(readFileSync(asset(f.active, kept), 'utf8')).toBe('notes');
    expect(readFileSync(blob(f.active, 'live'), 'utf8')).toBe('live');
    const db = f.storage.openFile(workspace(f.active, 'ws_live'), { profile: { readonly: true }, mustExist: true });
    try { expect(db.pluck('SELECT id FROM workspace')).toBe('ws_live'); }
    finally { f.storage.close(db); }
  });
}
