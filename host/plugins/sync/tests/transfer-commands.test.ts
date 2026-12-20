import './local-runtime-fixture.ts';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CoordinatedDatabaseName, StorageService } from '../../../platform/storage/api.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import type { PathsService } from '../../../platform/paths/api.ts';
import { exportSyncData, importSyncData, readSyncImportData, writeSyncExportData } from '../src/transfer-commands.ts';
import { createManifest } from '../src/merge.ts';
import { fs } from '../src/local-runtime.ts';
import { parseSyncChange, serializeSyncChange } from '../src/change-payload.ts';
import { sourceSeqForQuarantine } from '../repository/apply-quarantine.ts';
import { JsonFloat } from '../../../platform/util/lossless-json.ts';
import { sha256HexSync } from '../../../platform/crypto/sync.ts';
import { checkOfflineAttachments } from '../repository/transfer-attachments.ts';
import { openTestDatabase, type TestDatabase } from './test-db.ts';

const suite = describe;

const paths = {
  deviceId: async () => 'device-local',
} as unknown as PathsService;

interface Fixture {
  dir: string;
  db: TestDatabase;
  dbPath: string;
  storage: StorageService;
}

const fixtures: Fixture[] = [];

function createFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'sync-transfer-'));
  const dbPath = join(dir, 'vfs.db');
  const db = openTestDatabase(dbPath);
  db.exec(`
    CREATE TABLE __change_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        table_name TEXT NOT NULL,
        record_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        changed_at TEXT NOT NULL DEFAULT (datetime('now')),
        sync_version INTEGER DEFAULT 0
    );
    CREATE TABLE notes (
        id TEXT PRIMARY KEY,
        title TEXT,
        content TEXT,
        updated_at TEXT,
        device_id TEXT,
        local_version INTEGER DEFAULT 0,
        sync_version INTEGER DEFAULT 0,
        deleted_at TEXT
    );
  `);
  const storage = {
    pathOf: (name: CoordinatedDatabaseName) => (name === 'vfs' ? dbPath : join(dir, `${name}.db`)),
    openFile: () => db,
    close: () => undefined,
    locations: { activeDir: dir },
  } as unknown as StorageService;
  const fixture = { dir, db, dbPath, storage };
  fixtures.push(fixture);
  return fixture;
}

afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

function importPayload(notes: Record<string, unknown>): string {
  return JSON.stringify({
    manifest: {
      sync_transaction_id: 'tx',
      databases: {},
      status: 'Complete',
      created_at: '2026-01-01T00:00:00+00:00',
      device_id: 'remote-device',
      format_version: 4,
      published_max_seq: 0,
      cursors: {},
      snapshot_seen: {},
    },
    pending_changes: [{
      table_name: 'notes',
      record_id: 'note-1',
      operation: 'Update',
      data: { id: 'note-1', title: 'imported', updated_at: '2026-01-02T00:00:00Z', ...notes },
      changed_at: '2026-01-02T00:00:00Z',
      database_name: 'vfs',
      suppress_change_log: true,
    }],
    exported_at: '2026-01-02T00:00:00+00:00',
  });
}

suite('sync transfer commands', () => {
  const original = Buffer.from('synthetic image');
  const hash = sha256HexSync(original);
  const relative = hash.slice(0, 2) + '/' + hash + '.png';
  function mediaFixture() {
    const f = createFixture();
    f.db.exec(`
      CREATE TABLE blobs(hash TEXT PRIMARY KEY, relative_path TEXT NOT NULL, size INTEGER, ref_count INTEGER);
      CREATE TABLE resources(id TEXT PRIMARY KEY, storage_mode TEXT, external_hash TEXT, data TEXT, ref_count INTEGER);
      CREATE TABLE files(id TEXT PRIMARY KEY, blob_hash TEXT, content_hash TEXT, resource_id TEXT, size INTEGER, deleted_at TEXT);
      CREATE TABLE questions(id TEXT PRIMARY KEY, user_answer TEXT, updated_at TEXT, exam_id TEXT);
    `);
    const answer = JSON.stringify({ type: 'image_answer', images: [{ id: 'att', hash }] });
    const json = JSON.parse(importPayload({}));
    json.pending_changes.push({ ...json.pending_changes[0], table_name: 'questions', record_id: 'q',
      data: { id: 'q', user_answer: answer, updated_at: json.exported_at } });
    const input = join(f.dir, 'older.json');
    const raw = JSON.stringify(json);
    writeFileSync(input, raw);
    return { ...f, input, raw, answer };
  }

  it('refuses a standalone export with an external image without overwriting the last usable file', async () => {
    const { db, input, storage, raw, answer } = mediaFixture();
    db.run("INSERT INTO questions VALUES ('q',?1,'2026-01-01T00:00:00Z','exam')", [answer]);
    db.run("INSERT INTO __change_log(table_name,record_id,operation) VALUES ('questions','q','INSERT')");
    await expect(exportSyncData(storage, paths, input)).rejects.toThrow('E_SYNC_OFFLINE_ATTACHMENTS_REQUIRED');
    expect(readFileSync(input, 'utf8')).toBe(raw);
    expect(db.pluck('SELECT count(*) FROM __change_log WHERE sync_version=0')).toBe(1);
  });

  it.each(['missing', 'tampered', 'symlink', 'outside', 'wrong size'])(
    'checks the original before any rows of a legacy offline transfer are written (%s)', async mode => {
      const { dir, db, input, storage, raw } = mediaFixture();
      const root = join(dir, 'vfs_blobs');
      mkdirSync(join(root, hash.slice(0, 2)), { recursive: true });
      db.run('INSERT INTO blobs VALUES (?1,?2,?3,1)',
        [hash, mode === 'outside' ? '../older.json' : relative, original.length + Number(mode === 'wrong size')]);
      if (mode === 'tampered') writeFileSync(join(root, relative), Buffer.alloc(original.length));
      if (mode === 'wrong size') writeFileSync(join(root, relative), original);
      if (mode === 'symlink') {
        writeFileSync(join(dir, 'unrelated.png'), original);
        symlinkSync(join(dir, 'unrelated.png'), join(root, relative));
      }
      await expect(importSyncData(storage, paths, input, 'use_cloud')).rejects.toThrow('E_SYNC_OFFLINE_ATTACHMENTS_REQUIRED');
      expect(readFileSync(input, 'utf8')).toBe(raw);
      expect(db.pluck('SELECT count(*) FROM notes')).toBe(0);
      expect(db.pluck('SELECT count(*) FROM questions')).toBe(0);
    });

  it.each(['existing inline', 'existing external'])('accepts a verified local original with a legacy answer (%s)', async mode => {
    const { dir, db, input, storage, answer } = mediaFixture();
    if (mode === 'existing inline') {
      db.run("INSERT INTO resources VALUES ('res','inline',NULL,?1,1)", [original.toString('base64')]);
      db.run("INSERT INTO files VALUES ('att',NULL,?1,'res',?2,NULL)", [hash, original.length]);
    } else {
      db.run('INSERT INTO blobs VALUES (?1,?2,?3,1)', [hash, relative, original.length]);
      db.run("INSERT INTO files VALUES ('att',?1,?1,NULL,?2,NULL)", [hash, original.length]);
      const root = join(dir, 'vfs_blobs');
      mkdirSync(join(root, hash.slice(0, 2)), { recursive: true });
      writeFileSync(join(root, relative), original);
    }
    expect((await importSyncData(storage, paths, input, 'use_cloud')).success).toBe(true);
    expect(db.pluck("SELECT user_answer FROM questions WHERE id='q'")).toBe(answer);
  });

  it('requires original exam pages but accepts missing compression and generated PDF previews', async () => {
    const { dir, db } = mediaFixture();
    const root = join(dir, 'vfs_blobs');
    const missing = 'a'.repeat(64);
    mkdirSync(join(root, hash.slice(0, 2)), { recursive: true });
    writeFileSync(join(root, relative), original);
    db.run('INSERT INTO blobs VALUES (?1,?2,?3,1)', [hash, relative, original.length]);
    const local = { db, blobsDir: root };
    const base = { operation: 'Insert', database_name: 'vfs', changed_at: '2026-01-02T00:00:00Z' } as const;
    const page = (blobHash: string) => JSON.stringify({ pages: [{ blobHash, compressedBlobHash: missing }] });
    const exam = { ...base, table_name: 'exam_sheets', record_id: 'exam', data: { preview_json: page(hash) } };
    await expect(checkOfflineAttachments([
      { ...base, table_name: 'files', record_id: 'image', data: {
        blob_hash: hash, compressed_blob_hash: missing, preview_json: page(missing),
      } }, exam,
    ], local)).resolves.toBeUndefined();
    await expect(checkOfflineAttachments([{ ...exam, data: { preview_json: page(missing) } }], local))
      .rejects.toThrow('E_SYNC_OFFLINE_ATTACHMENTS_REQUIRED');
  });

  it('checks inline image bytes in the package and ignores a hash in an ordinary free-text answer', async () => {
    const { answer } = mediaFixture();
    const row = { operation: 'Insert', database_name: 'vfs', changed_at: '2026-01-02T00:00:00Z' } as const;
    const question = { ...row, table_name: 'answer_submissions', record_id: 'a', data: { user_answer: answer } };
    const file = { ...row, table_name: 'files', record_id: 'att', data: {
      content_hash: hash, blob_hash: null, size: original.length, resource_id: 'res',
    } };
    const resource = { ...row, table_name: 'resources', record_id: 'res', data: {
      storage_mode: 'inline', external_hash: null, data: original.toString('base64'),
    } };
    await expect(checkOfflineAttachments([question, file, resource])).resolves.toBeUndefined();
    resource.data.data = Buffer.alloc(original.length).toString('base64');
    await expect(checkOfflineAttachments([question, file, resource])).rejects.toThrow('E_SYNC_OFFLINE_ATTACHMENTS_REQUIRED');
    await expect(checkOfflineAttachments([{ ...question, data: { user_answer: JSON.stringify({ hash }) } }]))
      .resolves.toBeUndefined();
  });
  const row = (table_name: string, data: Record<string, string | number>) => ({
    operation: 'Insert' as const, table_name, changed_at: '2026-01-02T00:00:00Z', record_id: 'item', data,
  });
  it.each([
    [row('resources', { type: 'note', data: '![推导](notes_assets/旧%20图.png)' }), 'notes_assets/旧 图.png'],
    [row('note_document_revisions', { asset_refs_json: '[{"kind":"notes_asset","value":"notes_assets/page.png"}]' }), 'notes_assets/page.png'],
    [row('note_transfer_operations', { target_before: '![图](notes_assets/item.png)' }), 'notes_assets/item.png'],
    [row('notes', { props: '{"illustration":"notes_assets/p.png"}' }), 'notes_assets/p.png'],
    [row('anki_cards', { images_json: JSON.stringify(['C:\\old\\slots\\slotB\\anki_media\\学习.wav']) }), 'anki_media/学习.wav'],
    [row('anki_cards', { images_json: '["anki-media://呼吸 光.png","呼吸 光.png"]' }), 'anki_media/呼吸 光.png'],
    [row('mistakes', { analysis_images: '["active/images/题目.png"]' }), 'images/题目.png'],
    [row('chat_v2_messages', { attachments_json: '[{"storagePath":"active/documents/习题.pdf"}]' }), 'documents/习题.pdf'],
    [row('chat_v2_attachments', { storage_path: '/old/slots/slotA/images/解答.png', content_hash: hash, size: original.length }), 'images/解答.png'],
  ] as const)('requires the declared local media for a legacy %s transfer', async (change, path) => {
    const { dir, db, storage } = createFixture(), local = { db, storage, blobsDir: join(dir, 'vfs_blobs') };
    const target = join(dir, path);
    await expect(checkOfflineAttachments([change])).rejects.toThrow('E_SYNC_OFFLINE_ATTACHMENTS_REQUIRED');
    await expect(checkOfflineAttachments([change], local)).rejects.toThrow('E_SYNC_OFFLINE_ATTACHMENTS_REQUIRED');
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, original);
    await expect(checkOfflineAttachments([change], local)).resolves.toBeUndefined();
    if (change.table_name === 'chat_v2_attachments') {
      writeFileSync(target, Buffer.alloc(original.length));
      await expect(checkOfflineAttachments([change], local)).rejects.toThrow('E_SYNC_OFFLINE_ATTACHMENTS_REQUIRED');
    }
  });

  it('never follows another slot or a symlink to provide an original, and ignores unrelated text, inline and remote images', async () => {
    const { dir, db, storage } = createFixture(), local = { db, storage, blobsDir: join(dir, 'vfs_blobs') };
    const source = join(dir, 'sender/slots/slotB/anki_media');
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, 'sound.wav'), original);
    const change = row('anki_cards', { images_json: JSON.stringify([join(source, 'sound.wav')]) });
    await expect(checkOfflineAttachments([change], local)).rejects.toThrow('E_SYNC_OFFLINE_ATTACHMENTS_REQUIRED');
    symlinkSync(source, join(dir, 'anki_media'), 'junction');
    await expect(checkOfflineAttachments([change], local)).rejects.toThrow('E_SYNC_OFFLINE_ATTACHMENTS_REQUIRED');
    await expect(checkOfflineAttachments([
      row('resources', { type: 'file', data: 'notes_assets/test.png' }),
      row('resources', { type: 'note', data: '![图](https://example.org/notes_assets/a.png)' }),
      row('anki_cards', { images_json: '["data:image/png;base64,AAAA","https://example.org/images/a.png"]' }),
      row('chat_v2_messages', { attachments_json: '[{"name":"images/a.png"}]' }),
      { ...change, operation: 'Delete' },
      row('workspace_index', { workspace_id: 'lesson', deleted_at: '2026-01-02' }),
    ])).resolves.toBeUndefined();
  });

  it('only accepts a legacy workspace index if the original is present with its own ID', async () => {
    const { dir, db } = createFixture();
    const storage = createStorageService({ baseDir: dir, dataLocalDir: dir });
    const local = { db, storage, blobsDir: join(storage.locations.activeDir, 'vfs_blobs') };
    const change = row('workspace_index', { workspace_id: 'ws_lab' });
    await expect(checkOfflineAttachments([change])).rejects.toThrow('E_SYNC_OFFLINE_ATTACHMENTS_REQUIRED');
    await expect(checkOfflineAttachments([change], local)).rejects.toThrow('E_SYNC_OFFLINE_ATTACHMENTS_REQUIRED');
    const root = join(storage.locations.activeDir, 'workspaces');
    mkdirSync(root, { recursive: true });
    const workspace = storage.openFile(join(root, 'ws_ws_lab.db'));
    try {
      workspace.exec("CREATE TABLE workspace(id TEXT PRIMARY KEY); INSERT INTO workspace VALUES ('another')");
      await expect(checkOfflineAttachments([change], local)).rejects.toThrow('E_SYNC_OFFLINE_ATTACHMENTS_REQUIRED');
      workspace.run("UPDATE workspace SET id='ws_lab'");
      await expect(checkOfflineAttachments([change], local)).resolves.toBeUndefined();
    } finally { storage.close(workspace); }
  });

  it('preflights the last database in an old package before committing the first database', async () => {
    const { dir, db, storage } = createFixture();
    const json = JSON.parse(importPayload({}));
    json.pending_changes.push({ ...row('anki_cards', { images_json: '["declared.wav"]' }), database_name: 'mistakes' });
    const input = join(dir, 'old-cross.json'), raw = JSON.stringify(json);
    writeFileSync(input, raw);
    writeFileSync(join(dir, 'mistakes.db'), '');
    await expect(importSyncData(storage, paths, input, 'use_cloud')).rejects.toThrow('E_SYNC_OFFLINE_ATTACHMENTS_REQUIRED');
    expect(db.pluck('SELECT count(*) FROM notes')).toBe(0);
    expect(readFileSync(input, 'utf8')).toBe(raw);
  });
  it('preserves full-width change metadata and uses the Rust i64 quarantine fallback', () => {
    const change = parseSyncChange('{"table_name":"notes","record_id":"n1","operation":"Update","data":null,"changed_at":"2026-01-01T00:00:00Z","change_log_id":9007199254740993,"source_seq":18446744073709551615}');
    expect(change.source_seq).toBe(18446744073709551615n);
    expect(change.change_log_id).toBe(9007199254740993n);
    expect(serializeSyncChange(change)).toContain('"source_seq":18446744073709551615');
    expect(sourceSeqForQuarantine(change)).toBe(9007199254740993n);
    expect(sourceSeqForQuarantine({ ...change, source_seq: 9007199254740995n })).toBe(9007199254740995n);
    expect(sourceSeqForQuarantine({ ...change, change_log_id: null })).toBe(0);
    expect(() => parseSyncChange(serializeSyncChange(change).replace('18446744073709551615', '18446744073709551616'))).toThrow();
  });
  it('manual_sync_json_buffered_roundtrip_preserves_record_data', () => {
    const fixture = createFixture();
    const path = join(fixture.dir, 'sync.json');
    const record = { id: 'record-1', content: '多语言正文\n'.repeat(4096),
      exact: 9007199254740993n, real: new JsonFloat(1), unicode: '👩‍💻\\"\n'.repeat(4096) };
    const data = {
      manifest: createManifest('test-device', {}),
      pending_changes: [{
        table_name: 'messages', record_id: 'record-1', operation: 'Update' as const,
        data: record, changed_at: '2026-09-27T00:00:00Z', change_log_id: 1,
        database_name: 'chat_v2', suppress_change_log: null, source_device_id: null, source_seq: null,
      }],
      exported_at: '2026-09-27T00:00:00Z',
    };
    writeSyncExportData(path, data);
    const restored = readSyncImportData(path);
    expect(restored.manifest.device_id).toBe(data.manifest.device_id);
    expect(restored.exported_at).toBe(data.exported_at);
    expect(restored.pending_changes).toHaveLength(1);
    expect(restored.pending_changes[0]!.data).toEqual(record);
    expect(restored.pending_changes[0]!.database_name).toBe('chat_v2');
    const written = readFileSync(path, 'utf8');
    expect(written).toContain('"exact": 9007199254740993');
    expect(written).toContain('"real": 1.0');
  });

  it('manual_sync_json_retains_read_parse_and_write_error_categories', () => {
    const fixture = createFixture();
    const path = join(fixture.dir, 'sync.json');
    expect(() => readSyncImportData(path)).toThrow(/^读取文件失败:/);
    writeFileSync(path, '{broken');
    expect(() => readSyncImportData(path)).toThrow(/^解析导入数据失败:/);
    expect(() => writeSyncExportData(fixture.dir, {
      manifest: createManifest('test-device', {}), pending_changes: [], exported_at: '2026-09-27T00:00:00Z',
    })).toThrow(/^写入文件失败:/);
  });
  it.each(['open', 'zero write', 'close'] as const)('preserves the last usable export on a failed %s', async failure => {
    const { dir, storage } = createFixture();
    const output = join(dir, 'prior.json');
    writeFileSync(output, 'previous export');
    if (failure === 'open') vi.spyOn(storage, 'openFile').mockImplementationOnce(() => { throw new Error('read failure'); });
    if (failure === 'zero write') vi.spyOn(fs, 'writeSync').mockReturnValueOnce(0);
    if (failure === 'close') {
      const close = fs.closeSync;
      vi.spyOn(fs, 'closeSync').mockImplementationOnce(fd => { close(fd); throw new Error('cannot flush'); });
    }
    try {
      await expect(exportSyncData(storage, paths, output)).rejects.toThrow(/打开数据库 vfs 失败|写入文件失败/);
      expect(readFileSync(output, 'utf8')).toBe('previous export');
    } finally { vi.restoreAllMocks(); }
  });

  it('rejects incompatible database versions before any import writes', async () => {
    const { dir, storage, db } = createFixture();
    db.exec('CREATE TABLE refinery_schema_history (version INTEGER); INSERT INTO refinery_schema_history VALUES (20261202)');
    const input = join(dir, 'import.json');
    const payload = JSON.parse(importPayload({}));
    payload.manifest.databases.vfs = { schema_version: 20991231, data_version: 1, checksum: 'future' };
    writeFileSync(input, JSON.stringify(payload));
    const importing = importSyncData(storage, paths, input, 'use_cloud');
    await expect(importing).rejects.toThrow('数据库版本不兼容');
    await expect(importing).rejects.toThrow('[E_SYNC_SCHEMA_LOCAL_OLDER]');
    await expect(importing).rejects.toThrow('vfs (local=20261202, cloud=20991231)');
    await expect(importing).rejects.not.toThrow('已阻止上传');
    expect(db.pluck('SELECT COUNT(*) FROM notes')).toBe(0);
  });

  it('export_sync_data_writes_pending_changes_with_full_record_data', async () => {
    const fixture = createFixture();
    fixture.db.run(
      "INSERT INTO notes (id, title, content) VALUES ('note-1', 'hello', 'body')",
    );
    fixture.db.run(
      "INSERT INTO __change_log (table_name, record_id, operation, changed_at, sync_version) VALUES ('notes', 'note-1', 'UPDATE', '2026-01-01T00:00:00Z', 0)",
    );
    const output = join(fixture.dir, 'export', 'sync_data.json');

    const response = await exportSyncData(fixture.storage, paths, output);

    expect(response.success).toBe(true);
    expect(response.output_path).toBe(output);
    expect(response.pending_changes_count).toBe(1);
    expect(existsSync(output)).toBe(true);
    const parsed = JSON.parse(readFileSync(output, 'utf8')) as {
      pending_changes: Array<{ table_name: string; database_name: string; data: { title: string } }>;
      exported_at: string;
    };
    expect(parsed.pending_changes[0]?.table_name).toBe('notes');
    expect(parsed.pending_changes[0]?.database_name).toBe('vfs');
    expect(parsed.pending_changes[0]?.data.title).toBe('hello');
    expect(parsed.exported_at).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
  });

  it('export_sync_data_defaults_to_active_directory', async () => {
    const fixture = createFixture();
    const response = await exportSyncData(fixture.storage, paths, null);
    expect(response.output_path).toBe(join(fixture.dir, 'sync_export.json'));
    expect(existsSync(response.output_path)).toBe(true);
  });

  it('export_sync_data_rejects_virtual_uri', async () => {
    const fixture = createFixture();
    await expect(exportSyncData(fixture.storage, paths, 'content://docs/sync.json'))
      .rejects.toThrow(/不支持虚拟路径/);
  });

  it('import_sync_data_applies_changes_with_full_record_data', async () => {
    const fixture = createFixture();
    const input = join(fixture.dir, 'import.json');
    writeFileSync(input, importPayload({}), 'utf8');

    const response = await importSyncData(fixture.storage, paths, input, 'keep_latest');

    expect(response.success).toBe(true);
    expect(response.imported_changes).toBe(1);
    expect(response.error_message).toBeNull();
    expect(fixture.db.pluck<string>('SELECT title FROM notes WHERE id = ?1', ['note-1'])).toBe('imported');
  });

  it('import_sync_data_rejects_invalid_strategy', async () => {
    const fixture = createFixture();
    const input = join(fixture.dir, 'import.json');
    writeFileSync(input, importPayload({}), 'utf8');
    await expect(importSyncData(fixture.storage, paths, input, 'nope'))
      .rejects.toThrow('无效的合并策略: nope。可选值: keep_local, use_cloud, keep_latest, manual');
  });

  it('import_sync_data_reports_missing_file_and_malformed_json', async () => {
    const fixture = createFixture();
    await expect(importSyncData(fixture.storage, paths, join(fixture.dir, 'missing.json'), null))
      .rejects.toThrow(/读取文件失败/);
    const broken = join(fixture.dir, 'broken.json');
    writeFileSync(broken, '{"manifest":', 'utf8');
    await expect(importSyncData(fixture.storage, paths, broken, null))
      .rejects.toThrow(/解析导入数据失败/);
  });

  it('import_sync_data_keep_local_skips_cloud_when_no_unsynced_local_change', async () => {
    const fixture = createFixture();
    fixture.db.run(
      "INSERT INTO notes (id, title, updated_at) VALUES ('note-1', 'local', '2026-02-01T00:00:00Z')",
    );
    const input = join(fixture.dir, 'import.json');
    writeFileSync(input, importPayload({}), 'utf8');

    const response = await importSyncData(fixture.storage, paths, input, 'keep_local');

    expect(response.success).toBe(true);
    expect(response.imported_changes).toBe(0);
    expect(fixture.db.pluck<string>('SELECT title FROM notes WHERE id = ?1', ['note-1'])).toBe('local');
  });

  it('import_sync_data_preserves_integer_above_2^53', async () => {
    const fixture = createFixture();
    const input = join(fixture.dir, 'import.json');
    const payload = importPayload({ local_version_marker: 'BIG' })
      .replace('"local_version_marker":"BIG"', '"local_version":9007199254740993');
    writeFileSync(input, payload, 'utf8');
    await importSyncData(fixture.storage, paths, input, 'keep_latest');
    expect(fixture.db.pluck<string>('SELECT CAST(local_version AS TEXT) FROM notes WHERE id = ?1', ['note-1']))
      .toBe('9007199254740993');
  });
});
