import './local-runtime-fixture.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createStorageService } from '../../../platform/storage/service.ts';
import type { CloudStorage } from '../../sync-providers/api.ts';
import { drainDeletionQueue } from '../src/deletion-queues.ts';
import { createPayloadCodec } from '../src/payload.ts';
import type { AsyncTombstoneWriter } from '../src/tombstone-needs.ts';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
it('leaves blocked releases pending and cancels a reused answer image without publishing it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sync-queue-reused-')); roots.push(root);
  const storage = createStorageService({ baseDir: root, dataLocalDir: root });
  const db = storage.database('vfs');
  const hash = 'a'.repeat(64);
  db.exec(`CREATE TABLE __blob_deletion_queue (hash TEXT PRIMARY KEY, relative_path TEXT, size INTEGER, deleted_at TEXT, retry_count INTEGER);
    CREATE TABLE __file_deletion_journal (entity_key TEXT, state TEXT, target_kind TEXT, cancelled_at TEXT, last_error TEXT);
    CREATE TABLE blobs(hash TEXT PRIMARY KEY, ref_count INTEGER);
    CREATE TABLE review_history(id TEXT, user_answer TEXT);
    CREATE TRIGGER published AFTER DELETE ON __blob_deletion_queue BEGIN
      UPDATE __file_deletion_journal SET state='published' WHERE entity_key=OLD.hash AND state='ready';
    END;`);
  db.run("INSERT INTO __blob_deletion_queue VALUES (?, NULL, 42,'2026-01-01T09:00:00Z',0)", [hash]);
  db.run("INSERT INTO __file_deletion_journal VALUES (?, 'ready','blob',NULL,NULL)", [hash]);
  const codec = await createPayloadCodec(undefined, null);
  const cloud = {} as CloudStorage;
  const options = { deviceId: 'device', codec, tombstones: {} as AsyncTombstoneWriter,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } };
  try {
    await expect(drainDeletionQueue(storage, cloud, 'blob', {
      ...options, beforePublish: async () => { throw new Error('peer has unpublished changes'); },
    })).rejects.toThrow('peer has unpublished changes');
    expect(db.pluck('SELECT retry_count FROM __blob_deletion_queue')).toBe(0);
    expect(db.pluck('SELECT state FROM __file_deletion_journal')).toBe('ready');
    db.run("INSERT INTO review_history VALUES ('r', ?)", [JSON.stringify({ type: 'image_answer', images: [{ hash }] })]);
    await expect(drainDeletionQueue(storage, cloud, 'blob', options)).resolves.toBe(0);
    expect(db.pluck('SELECT state FROM __file_deletion_journal')).toBe('cancelled');
    expect(db.all('SELECT * FROM __blob_deletion_queue')).toEqual([]);
  } finally { codec.dispose(); storage.dispose(); }
});
it.each(['acknowledged', 'lost reply', 'retained revision'])('only acknowledges the asset deletion actually sent: %s', async scenario => {
  const root = mkdtempSync(join(tmpdir(), 'sync-queue-recreated-')); roots.push(root);
  const storage = createStorageService({ baseDir: root, dataLocalDir: root });
  const db = storage.database('vfs');
  const key = 'active/notes_assets/_global/week/插图.png';
  const first = '2026-01-01T02:14:03.012Z', next = '2026-01-01T02:14:03.045Z';
  db.exec(`CREATE TABLE __asset_deletion_queue (key TEXT PRIMARY KEY, size INTEGER, deleted_at TEXT, retry_count INTEGER);
    CREATE TABLE __file_deletion_journal (entity_key TEXT, state TEXT, target_kind TEXT, cancelled_at TEXT, last_error TEXT);
    CREATE TRIGGER published AFTER DELETE ON __asset_deletion_queue BEGIN
      UPDATE __file_deletion_journal SET state='published' WHERE entity_key=OLD.key AND state='ready';
    END;`);
  db.run("INSERT INTO __asset_deletion_queue VALUES (?, 12, ?, 0)", [key, first]);
  db.run("INSERT INTO __file_deletion_journal VALUES (?, 'ready', 'asset', NULL, NULL)", [key]);
  const publish = vi.fn(async () => {
    db.run('UPDATE __asset_deletion_queue SET deleted_at=? WHERE key=?', [next, key]);
    if (scenario === 'lost reply') throw new Error('reply lost');
  });
  const cloud = { get: async () => Buffer.from('{"format_version":4,"min_client":4}'), listOutcome: async () => ({ files: [], truncated: false }) } as unknown as CloudStorage;
  const codec = await createPayloadCodec(undefined, null);
  try {
    const result = drainDeletionQueue(storage, cloud, 'asset', {
      deviceId: 'device', codec, logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      retainedNoteAssets: () => new Set(scenario === 'retained revision' ? [key] : []),
      tombstones: {
        downloadAssetTombstonesForDevice: async () => ({ entries: {}, updated_at: '' }),
        uploadAssetTombstones: publish, pruneTombstones: () => 0,
      } as unknown as AsyncTombstoneWriter,
    });
    if (scenario === 'retained revision') {
      await expect(result).resolves.toBe(0);
      expect(publish).not.toHaveBeenCalled();
      expect(db.pluck('SELECT count(*) FROM __asset_deletion_queue')).toBe(0);
      expect(db.pluck('SELECT state FROM __file_deletion_journal')).toBe('cancelled');
    } else {
      if (scenario === 'lost reply') await expect(result).rejects.toThrow('reply lost');
      else await expect(result).resolves.toBe(1);
      expect(db.all('SELECT deleted_at, retry_count FROM __asset_deletion_queue')).toEqual([{ deleted_at: next, retry_count: 0 }]);
      expect(db.pluck('SELECT state FROM __file_deletion_journal')).toBe('ready');
    }
  } finally { codec.dispose(); storage.dispose(); }
});
it.each(['disabled', 'obsolete'])('can publish the 501st deletion past a full batch of %s plugin files', async scenario => {
  const root = mkdtempSync(join(tmpdir(), 'sync-queue-disabled-')); roots.push(root);
  const storage = createStorageService({ baseDir: root, dataLocalDir: root });
  const db = storage.database('vfs');
  const codec = await createPayloadCodec(undefined, null);
  const cloud = { get: async () => Buffer.from('{"format_version":4,"min_client":4}'),
    listOutcome: async () => ({ files: [], truncated: false }) } as unknown as CloudStorage;
  const publish = vi.fn();
  const options = {
    deviceId: 'a', codec, includePlugins: false, logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    tombstones: {
      downloadAssetTombstonesForDevice: async () => ({ entries: {}, updated_at: '' }),
      uploadAssetTombstones: publish, pruneTombstones: () => 0,
    } as unknown as AsyncTombstoneWriter,
  };
  try {
    db.exec(`CREATE TABLE __asset_deletion_queue (key TEXT PRIMARY KEY, size INTEGER, deleted_at TEXT, retry_count INTEGER);
      WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<500)
      INSERT INTO __asset_deletion_queue SELECT 'app_data/plugins/${scenario === 'disabled' ? 'demo' : 'example.reader'}/lesson' || n || '.md', 12, '2026-01-01T00:00:00Z', 0 FROM ids;
      INSERT INTO __asset_deletion_queue VALUES ('active/images/gone.png', 42, '2026-01-02T00:00:00Z', 0);`);
    expect(await drainDeletionQueue(storage, cloud, 'asset', options)).toBe(1);
    expect(Object.keys(publish.mock.calls[0]![3].entries)).toEqual(['active/images/gone.png']);
    expect(await drainDeletionQueue(storage, cloud, 'asset', options)).toBe(0);
    expect(publish).toHaveBeenCalledTimes(1);
    if (scenario === 'obsolete') {
      expect(db.pluck('SELECT count(*) FROM __asset_deletion_queue')).toBe(0);
      return;
    }
    expect(db.pluck('SELECT count(*) FROM __asset_deletion_queue WHERE retry_count=0')).toBe(500);
    expect(await drainDeletionQueue(storage, cloud, 'asset', { ...options, includePlugins: true })).toBe(500);
    const keys = Object.keys(publish.mock.calls[1]![3].entries);
    expect(keys).toEqual([...keys].sort());
  } finally { codec.dispose(); storage.dispose(); }
});
it.each(['blob', 'asset', 'workspace'] as const)('deletion_queues_never_permanently_abandon_failed_entries: %s', async kind => {
  const root = mkdtempSync(join(tmpdir(), 'sync-queue-')); roots.push(root);
  const storage = createStorageService({ baseDir: root, dataLocalDir: root });
  const db = storage.database(kind === 'workspace' ? 'chat_v2' : 'vfs');
  const idColumn = kind === 'blob' ? 'hash' : kind === 'asset' ? 'key' : 'workspace_id';
  const table = `__${kind}_deletion_queue`;
  if (kind === 'blob') db.exec('CREATE TABLE blobs(hash TEXT PRIMARY KEY, ref_count INTEGER)');
  db.exec(`CREATE TABLE ${table} (${idColumn} TEXT PRIMARY KEY, relative_path TEXT, size INTEGER, deleted_at TEXT, retry_count INTEGER)`);
  db.run(`INSERT INTO ${table} VALUES (?, NULL, -1, '2026-01-01T00:00:00Z', 999)`, [kind === 'asset' ? 'active/images/item' : 'item']);
  const publish = vi.fn(async () => { throw new Error('offline'); });
  const writer = {
    DEFAULT_TOMBSTONE_RETENTION_DAYS: 90, pruneTombstones: () => 0,
    downloadBlobTombstonesForDevice: async () => ({ entries: {}, updated_at: '' }),
    downloadAssetTombstonesForDevice: async () => ({ entries: {}, updated_at: '' }),
    downloadWorkspaceTombstonesForDevice: async () => ({ entries: {}, updated_at: '' }),
    uploadBlobTombstones: publish, uploadAssetTombstones: publish, uploadWorkspaceTombstones: publish,
  } as unknown as AsyncTombstoneWriter;
  const cloud = { get: async () => Buffer.from('{"format_version":4,"min_client":4}'), listOutcome: async () => ({ files: [], truncated: false }) } as unknown as CloudStorage;
  const codec = await createPayloadCodec(undefined, null);
  const options = { deviceId: 'device', codec, tombstones: writer, logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } };
  try {
    await expect(drainDeletionQueue(storage, cloud, kind, options)).rejects.toThrow(`批量传播 ${kind} 删除失败（将重试 1 条）`);
    expect(db.pluck(`SELECT retry_count FROM ${table}`)).toBe(1000);
    expect(publish).toHaveBeenCalledTimes(1);
    publish.mockImplementation(async () => undefined as never);
    expect(await drainDeletionQueue(storage, cloud, kind, options)).toBe(1);
    expect(db.pluck(`SELECT COUNT(*) FROM ${table}`)).toBe(0);
    expect(publish).toHaveBeenCalledTimes(2);
  } finally { codec.dispose(); storage.dispose(); }
});
