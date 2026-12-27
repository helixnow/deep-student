import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import JSZip from 'jszip';
import { afterEach, describe, expect, it } from 'vitest';
import type { TestHost } from '../../../kernel/testing.ts';
import { Connection } from '../../../platform/storage/connection.ts';
import { DEFAULT_MIGRATIONS_DIR } from '../../../platform/storage/migration/definitions/index.ts';
import { loadSqlMigrations, Runner } from '../../../platform/storage/migration/refinery.ts';
import { rebuildSessionSearchCopy } from '../../chat/api.ts';
import { purgePortableTrash } from '../repository/portable-trash.ts';
import { createMigrationWorker } from '../../../platform/storage/node.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import { createBackup } from '../src/backup-manager.ts';
import { PROFILES } from '../../../platform/storage/profiles.ts';
import { loadManifest, saveManifest, updateCoverage } from '../src/manifest.ts';
import { exportBackupToZip } from '../src/zip.ts';
import {
  createBackupHost,
  createDatabaseFile,
  fullManifest,
  hostBackupRoot,
  sha256,
} from './helpers.ts';

const hosts: Array<{ host: TestHost; secrets: unknown }> = [];
afterEach(async () => {
  for (const entry of hosts.splice(0)) {
    await entry.host.dispose();
  }
});

async function setupWithRealVfsTrash() {
  const created = await createBackupHost({ secrets: true });
  hosts.push(created);
  const { host } = created;
  const manifest = fullManifest('backup-with-trash');
  const dir = join(hostBackupRoot(host), manifest.backup_id);
  mkdirSync(dir, { recursive: true });

  for (const file of manifest.files) {
    const dbPath = join(dir, file.path);
    if (file.database_id === 'vfs') {
      createDatabaseFile(
        dbPath,
        `
        CREATE TABLE resources (
          id TEXT PRIMARY KEY,
          data TEXT,
          deleted_at TEXT
        );
        CREATE TABLE notes (
          id TEXT PRIMARY KEY,
          title TEXT,
          resource_id TEXT,
          deleted_at TEXT
        );
        CREATE TABLE note_document_revisions (
          id TEXT PRIMARY KEY,
          note_id TEXT NOT NULL
        );
        CREATE TABLE note_editor_lease_notes (
          lease_id TEXT NOT NULL,
          note_id TEXT NOT NULL
        );
        INSERT INTO resources (id, data, deleted_at) VALUES
          ('res-active', 'Active visible body', NULL),
          ('res-trashed', 'Trashed confidential markdown secret', NULL),
          ('res-shared', 'Shared resource body', NULL);
        INSERT INTO notes (id, title, resource_id, deleted_at) VALUES
          ('note-active', 'Active Note', 'res-active', NULL),
          ('note-shared', 'Active Shared', 'res-shared', NULL),
          ('note-trashed', 'Trashed Confidential Note', 'res-trashed', '2026-11-24T00:00:00Z'),
          ('note-trashed-shared', 'Trashed Ref Shared', 'res-shared', '2026-11-24T00:00:00Z');
        INSERT INTO note_document_revisions (id, note_id) VALUES
          ('rev-active', 'note-active'),
          ('rev-trashed', 'note-trashed');
        INSERT INTO note_editor_lease_notes (lease_id, note_id) VALUES
          ('lease-1', 'note-trashed');
        `,
      );
    } else {
      createDatabaseFile(
        dbPath,
        `CREATE TABLE items (id TEXT PRIMARY KEY, content TEXT, deleted_at TEXT);
         INSERT INTO items VALUES ('ok', 'keep', NULL), ('trash', 'drop-item', '2026-11-24T00:00:00Z');`,
      );
    }
    const bytes = readFileSync(dbPath);
    file.size = bytes.length;
    file.sha256 = sha256(bytes);
    updateCoverage(manifest, `database:${file.database_id}`, 'complete', [file.path]);
  }
  saveManifest(join(dir, 'manifest.json'), manifest);
  return { host, dir, manifest };
}

describe('Unencrypted ZIP trash exclusion (S5-14)', () => {
  it.each([false, true])('strips credentials from a portable SQLite copy, preserving the local snapshot and study data (excludeTrash=%s)', async excludeTrash => {
    const { host, dir } = await setupWithRealVfsTrash();
    const source = join(dir, 'mistakes.db');
    const canary = 'FAKE-PORTABLE-PRIVATE-SETTING-TEST';
    const conn = new Connection(source, { label: 'seed-legacy-settings', profile: PROFILES.plain });
    try {
      conn.exec(`
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE __change_log (id INTEGER PRIMARY KEY, table_name TEXT, record_id TEXT, old_value TEXT);
        INSERT INTO settings VALUES ('theme', 'dark'), ('essay.draft.lesson', 'Keep my draft');
        INSERT INTO __change_log VALUES (1, 'items', 'ok', 'keep'), (2, 'settings', 'vendor_configs', '${canary}');
      `);
      for (const key of ['builtin-openai.api_key', 'cloud_storage_credentials', 'vendor_configs', 'api_configs',
        'internal.oauth.test', 'llm_providers', 'backup.config', 'webview.localstorage.backup', 'plugin.ilinkbot.credentials',
        'internal.sync.last_instance', 'desktop.lastExportDir', 'connectors.sample.settings', 'auth.account']) {
        conn.run('INSERT INTO settings VALUES (?, ?)', [key, canary]);
      }
    } finally {
      conn.close();
    }
    const before = readFileSync(source);
    expect(before.includes(canary)).toBe(true);
    const manifest = loadManifest(join(dir, 'manifest.json'));
    const file = manifest.files.find(file => file.path === 'mistakes.db')!;
    file.size = before.length;
    file.sha256 = sha256(before);
    updateCoverage(manifest, 'database:mistakes', 'complete', [file.path]);
    saveManifest(join(dir, 'manifest.json'), manifest);
    const result = await exportBackupToZip(host.ctx, dir, {
      compressionLevel: 6, outputPath: join(host.app.dataDir, 'portable.zip'), includeChecksums: true, excludeTrash,
    }, () => undefined, () => false);
    const zip = await JSZip.loadAsync(readFileSync(result.zipPath));
    const bytes = await zip.file('mistakes.db')!.async('nodebuffer');
    expect(bytes.includes(canary)).toBe(false);
    expect(readFileSync(source)).toEqual(before);
    const exported = JSON.parse(await zip.file('manifest.json')!.async('string'));
    expect(exported.files).toContainEqual(expect.objectContaining({ path: 'mistakes.db', size: bytes.length, sha256: sha256(bytes) }));
    expect(exported.coverage.domains['database:mistakes'].total_size).toBe(bytes.length);
    const inspect = join(host.app.dataDir, 'inspect-settings.db');
    writeFileSync(inspect, bytes);
    const db = new Connection(inspect, { label: 'inspect-portable-settings', profile: PROFILES.plain });
    try {
      expect(db.all('SELECT * FROM settings ORDER BY key')).toEqual([
        { key: 'essay.draft.lesson', value: 'Keep my draft' }, { key: 'theme', value: 'dark' },
      ]);
      expect(db.all('SELECT record_id FROM __change_log')).toEqual([{ record_id: 'ok' }]);
      expect(db.all('SELECT * FROM items')).toHaveLength(excludeTrash ? 1 : 2);
    } finally {
      db.close();
    }
  });

  it('keeps drafts while removing device grants from both portable WebView copies', async () => {
    const { host, dir } = await setupWithRealVfsTrash();
    const canary = 'SYNTHETIC-PRIVATE-WEBVIEW-SETTING';
    const safe = {
      'dstu-theme-mode': 'dark', essay_draft_device_a: 'keep my essay draft',
      'dstu-skill-defaults': '["reading"]', 'pdf-settings': JSON.stringify({ fontSize: 16 }),
    };
    const original = JSON.stringify({
      ...safe, 'deep-student.skill-trust-overrides': canary, 'dstu-skill-enable-overrides': canary,
      'dstu-auto-sync': canary, cloud_storage_config: canary, 'data_governance.pending_full_snapshot_push': canary,
      cookie: canary, arbitrary: canary, 'chat-v2:default-permission-preset': canary, 'dstu-default-permission-preset': canary,
      'pdf-settings': JSON.stringify({ fontSize: 16, deviceId: canary, filePath: canary, token: canary }),
    });
    const sourceDb = join(dir, 'mistakes.db');
    const conn = new Connection(sourceDb, { label: 'webview-settings', profile: PROFILES.plain });
    try {
      conn.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      conn.run('INSERT INTO settings VALUES (?, ?)', ['webview.localstorage.backup', original]);
    } finally { conn.close(); }
    const manifest = loadManifest(join(dir, 'manifest.json'));
    const file = manifest.files.find(file => file.path === 'mistakes.db')!;
    const dbBytes = readFileSync(sourceDb);
    file.size = dbBytes.length;
    file.sha256 = sha256(dbBytes);
    updateCoverage(manifest, 'database:mistakes', 'complete', [file.path]);
    const webview = 'persistent/webview_settings.json';
    mkdirSync(join(dir, 'persistent'), { recursive: true });
    writeFileSync(join(dir, webview), original);
    manifest.files.push({ path: webview, size: Buffer.byteLength(original), sha256: sha256(Buffer.from(original)) });
    updateCoverage(manifest, 'webview-settings', 'complete', [webview]);
    saveManifest(join(dir, 'manifest.json'), manifest);
    const zipPath = join(host.app.dataDir, 'webview.zip');
    await exportBackupToZip(host.ctx, dir, { compressionLevel: 6, outputPath: zipPath, includeChecksums: true },
      () => undefined, () => false);
    const zip = await JSZip.loadAsync(readFileSync(zipPath));
    const bytes = await zip.file('mistakes.db')!.async('nodebuffer');
    expect(bytes.includes(canary)).toBe(false);
    const inspect = join(host.app.dataDir, 'webview-inspect.db');
    writeFileSync(inspect, bytes);
    const copied = new Connection(inspect, { label: 'portable-webview', profile: PROFILES.plain });
    try {
      expect(JSON.parse(copied.pluck<string>('SELECT value FROM settings WHERE key = ?', ['webview.localstorage.backup'])!)).toEqual(safe);
    } finally { copied.close(); }
    const json = await zip.file(webview)!.async('nodebuffer');
    expect(JSON.parse(json.toString('utf8'))).toEqual(safe);
    const exported = JSON.parse(await zip.file('manifest.json')!.async('string'));
    expect(exported.files).toContainEqual(expect.objectContaining({ path: webview, sha256: sha256(json), size: json.length }));
    expect(exported.coverage.domains['webview-settings'].total_size).toBe(json.length);
    expect(readFileSync(sourceDb)).toEqual(dbBytes);
    expect(readFileSync(join(dir, webview), 'utf8')).toBe(original);
  });

  it('excludes soft-deleted notes, child revisions, orphaned resources, and VACUUMs database when excludeTrash is true', async () => {
    const { host, dir } = await setupWithRealVfsTrash();
    const outZip = join(host.app.dataDir, 'exports', 'clean-portable.zip');

    const result = await exportBackupToZip(
      host.ctx,
      dir,
      {
        compressionLevel: 6,
        outputPath: outZip,
        includeChecksums: true,
        excludeTrash: true,
      },
      () => undefined,
      () => false,
    );

    expect(existsSync(result.zipPath)).toBe(true);
    const zip = await JSZip.loadAsync(readFileSync(result.zipPath));
    const vfsBytes = await zip.file('vfs.db')!.async('nodebuffer');
    const tmpInspect = join(host.app.dataDir, 'inspect-vfs.db');
    writeFileSync(tmpInspect, vfsBytes);

    const conn = new Connection(tmpInspect, { label: 'inspect-vfs', profile: PROFILES.plain });
    try {
      const notes = conn.all<{ id: string }>('SELECT id FROM notes ORDER BY id');
      expect(notes.map((n) => n.id)).toEqual(['note-active', 'note-shared']);
      const resources = conn.all<{ id: string }>('SELECT id FROM resources ORDER BY id');
      expect(resources.map((r) => r.id)).toEqual(['res-active', 'res-shared']);
      const revisions = conn.all<{ id: string }>('SELECT id FROM note_document_revisions');
      expect(revisions.map((r) => r.id)).toEqual(['rev-active']);
      expect(conn.all('SELECT * FROM note_editor_lease_notes')).toEqual([]);
    } finally {
      conn.close();
    }

    // VACUUM ensures soft-deleted text does not remain in unallocated SQLite pages
    const rawVfsText = vfsBytes.toString('utf8');
    expect(rawVfsText).toContain('Active visible body');
    expect(rawVfsText).not.toContain('Trashed Confidential Note');
    expect(rawVfsText).not.toContain('Trashed confidential markdown secret');

    // Original staged backup on disk remains untouched and manifest/checksums match sanitized ZIP
    const exportedManifest = JSON.parse(await zip.file('manifest.json')!.async('string')) as ReturnType<typeof loadManifest>;
    const vfsEntry = exportedManifest.files.find((f) => f.path === 'vfs.db')!;
    expect(vfsEntry.size).toBe(vfsBytes.length);
    expect(vfsEntry.sha256).toBe(sha256(vfsBytes));
    const checksums = await zip.file('checksums.sha256')!.async('string');
    expect(checksums).toContain(`${sha256(vfsBytes)}  vfs.db`);

    const sourceConn = new Connection(join(dir, 'vfs.db'), { label: 'source-vfs', profile: PROFILES.plain });
    try {
      expect(sourceConn.all('SELECT id FROM notes')).toHaveLength(4);
    } finally {
      sourceConn.close();
    }
  });

  it('purges trashed versions, transfers, sync payloads and exclusive attachments but keeps shared files', async () => {
    const { host, dir } = await setupWithRealVfsTrash();
    const prefix = 'TRASH-ONLY-CONTENT-';
    const secret = (label: string) => prefix + label;
    const deleted = Buffer.from(secret('ATTACHMENT'));
    const preview = Buffer.from(secret('PREVIEW'));
    const shared = Buffer.from('attachment in both live and deleted files');
    const question = Buffer.from(secret('QUESTION'));
    const sharedInAnswers = Buffer.from('image retained by a practice answer');
    const rel = (bytes: Buffer) => `test/${sha256(bytes)}.bin`;
    const archive = (bytes: Buffer) => `assets/vfs_blobs/${rel(bytes)}`;
    const manifest = loadManifest(join(dir, 'manifest.json'));
    const source = join(dir, 'vfs.db');
    const conn = new Connection(source, { label: 'trash-linked-artifacts', profile: PROFILES.plain });
    try {
      conn.exec(`
        CREATE TABLE notes_versions (version_id TEXT PRIMARY KEY, note_id TEXT, resource_id TEXT, title TEXT);
        CREATE TABLE note_transfer_operations (operation_id TEXT PRIMARY KEY, source_note_id TEXT, target_note_id TEXT, source_before TEXT);
        CREATE TABLE note_state (note_id TEXT PRIMARY KEY, state_json TEXT);
        CREATE TABLE __sync_record_history (id INTEGER PRIMARY KEY, table_name TEXT, record_id TEXT, data_json TEXT);
        CREATE TABLE __change_log (id INTEGER PRIMARY KEY, table_name TEXT, record_id TEXT, old_data TEXT);
        CREATE TABLE files (id TEXT PRIMARY KEY, blob_hash TEXT, compressed_blob_hash TEXT, preview_json TEXT, deleted_at TEXT);
        CREATE TABLE questions (id TEXT PRIMARY KEY, images_json TEXT, deleted_at TEXT);
        CREATE TABLE qbank_practice_attempts (id TEXT PRIMARY KEY, document_json TEXT, deleted_at TEXT);
        INSERT INTO questions VALUES ('gone', '${JSON.stringify([{ hash: sha256(question) }, { hash: sha256(sharedInAnswers) }])}', '2026-11-24');
        INSERT INTO qbank_practice_attempts VALUES ('live', '${JSON.stringify({
          answers: { q1: JSON.stringify({ images: [{ hash: sha256(sharedInAnswers) }] }) },
        })}', NULL);
        CREATE TABLE blobs (hash TEXT PRIMARY KEY, relative_path TEXT, size INTEGER, ref_count INTEGER);
        INSERT INTO resources VALUES ('res-old', '${secret('VERSION-BODY')}', NULL);
        INSERT INTO notes_versions VALUES ('old', 'note-trashed', 'res-old', '${secret('VERSION')}'),
          ('live', 'note-active', 'res-active', 'Live version');
        INSERT INTO note_transfer_operations VALUES ('op1', 'note-trashed', 'note-active', '${secret('TRANSFER')}');
        INSERT INTO note_state VALUES ('note-trashed', '${secret('NOTE-STATE')}');
        INSERT INTO __sync_record_history VALUES (1, 'notes', 'note-trashed', '${secret('SYNC-HISTORY')}');
        INSERT INTO __change_log VALUES (1, 'notes', 'note-trashed', '${secret('CHANGE-LOG')}');
        INSERT INTO files VALUES ('file-live', '${sha256(shared)}', NULL, NULL, NULL),
          ('file-trash', '${sha256(deleted)}', '${sha256(shared)}',
            '${JSON.stringify({ pages: [{ blobHash: sha256(preview) }] })}', '2026-11-24');
      `);
      mkdirSync(join(dir, 'assets', 'vfs_blobs', 'test'), { recursive: true });
      for (const bytes of [deleted, preview, shared, question, sharedInAnswers]) {
        writeFileSync(join(dir, archive(bytes)), bytes);
        manifest.files.push({ path: archive(bytes), size: bytes.length, sha256: sha256(bytes) });
        conn.run('INSERT INTO blobs VALUES (?, ?, ?, ?)', [sha256(bytes), rel(bytes), bytes.length, 1]);
      }
    } finally { conn.close(); }
    const original = readFileSync(source);
    const vfs = manifest.files.find(file => file.path === 'vfs.db')!;
    vfs.size = original.length;
    vfs.sha256 = sha256(original);
    updateCoverage(manifest, 'database:vfs', 'complete', ['vfs.db']);
    updateCoverage(manifest, 'asset-root:vfs_blobs', 'complete', [deleted, preview, shared, question, sharedInAnswers].map(archive));
    saveManifest(join(dir, 'manifest.json'), manifest);
    const zipPath = join(host.app.dataDir, 'trash-attachments.zip');
    await exportBackupToZip(host.ctx, dir, {
      compressionLevel: 6, outputPath: zipPath, includeChecksums: true, excludeTrash: true,
    }, () => undefined, () => false);
    const zip = await JSZip.loadAsync(readFileSync(zipPath));
    const clean = await zip.file('vfs.db')!.async('nodebuffer');
    const leaked = ['VERSION-BODY', 'VERSION', 'TRANSFER', 'NOTE-STATE', 'SYNC-HISTORY', 'CHANGE-LOG']
      .filter(label => clean.includes(secret(label)));
    if (zip.file(archive(deleted))) leaked.push('ATTACHMENT');
    if (zip.file(archive(preview))) leaked.push('PREVIEW');
    if (zip.file(archive(question))) leaked.push('QUESTION');
    expect(leaked).toEqual([]);
    const inspect = join(host.app.dataDir, 'trash-attachments-inspect.db');
    writeFileSync(inspect, clean);
    const db = new Connection(inspect, { label: 'inspect-trash-attachments', profile: PROFILES.plain });
    try {
      expect(db.all('SELECT version_id FROM notes_versions')).toEqual([{ version_id: 'live' }]);
      expect(db.all('SELECT hash FROM blobs ORDER BY rowid')).toEqual([{ hash: sha256(shared) }, { hash: sha256(sharedInAnswers) }]);
    } finally { db.close(); }
    expect(await zip.file(archive(shared))!.async('nodebuffer')).toEqual(shared);
    expect(await zip.file(archive(sharedInAnswers))!.async('nodebuffer')).toEqual(sharedInAnswers);
    const exported = JSON.parse(await zip.file('manifest.json')!.async('string'));
    expect(exported.coverage.domains['asset-root:vfs_blobs']).toMatchObject({
      file_count: 2, total_size: shared.length + sharedInAnswers.length, paths: [archive(shared), archive(sharedInAnswers)],
    });
    expect(JSON.stringify(exported)).not.toContain(sha256(deleted));
    expect(await zip.file('checksums.sha256')!.async('string')).not.toContain(sha256(preview));
    expect(readFileSync(source)).toEqual(original);
    expect(readFileSync(join(dir, archive(preview)))).toEqual(preview);
  });

  it('retains trashed records when excludeTrash is false', async () => {
    const { host, dir } = await setupWithRealVfsTrash();
    const outZip = join(host.app.dataDir, 'exports', 'with-trash-portable.zip');

    await exportBackupToZip(
      host.ctx,
      dir,
      {
        compressionLevel: 6,
        outputPath: outZip,
        includeChecksums: true,
        excludeTrash: false,
      },
      () => undefined,
      () => false,
    );

    const zip = await JSZip.loadAsync(readFileSync(outZip));
    const vfsBytes = await zip.file('vfs.db')!.async('nodebuffer');
    const tmpInspect = join(host.app.dataDir, 'inspect-dirty-vfs.db');
    writeFileSync(tmpInspect, vfsBytes);
    const conn = new Connection(tmpInspect, { label: 'inspect-dirty', profile: PROFILES.plain });
    try {
      expect(conn.all('SELECT id FROM notes')).toHaveLength(4);
      expect(conn.all('SELECT id FROM resources')).toHaveLength(3);
    } finally {
      conn.close();
    }
  });

  it('S5-14: clears deleted canary tokens from contentless notes_fts shadow tables inside exported ZIP', async () => {
    const created = await createBackupHost({ secrets: true });
    hosts.push(created);
    const { host } = created;
    const manifest = fullManifest('backup-fts-canary');
    const dir = join(hostBackupRoot(host), manifest.backup_id);
    mkdirSync(dir, { recursive: true });

    const keepTitle = 'VISIBLE_FTS_NOTE_KEEP';
    const keepBody = 'Visible searchable body content for FTS';
    const canaryTitle = 'SECRET_FTS_CANARY_TITLE_Z99';
    const canaryBody = 'SECRET_FTS_CANARY_BODY_Z99';

    for (const file of manifest.files) {
      const dbPath = join(dir, file.path);
      if (file.database_id === 'vfs') {
        createDatabaseFile(
          dbPath,
          `
          CREATE TABLE resources (id TEXT PRIMARY KEY, data TEXT, deleted_at TEXT);
          CREATE TABLE notes (id TEXT PRIMARY KEY, title TEXT, resource_id TEXT, deleted_at TEXT);
          CREATE VIRTUAL TABLE notes_fts USING fts5(title, body, content='', contentless_delete=1, tokenize='trigram');
          CREATE TRIGGER trg_notes_fts_insert AFTER INSERT ON notes WHEN NEW.deleted_at IS NULL BEGIN
            INSERT INTO notes_fts(rowid, title, body)
            VALUES (NEW.rowid, NEW.title, COALESCE((SELECT r.data FROM resources r WHERE r.id = NEW.resource_id), ''));
          END;
          CREATE TRIGGER trg_notes_fts_update AFTER UPDATE ON notes BEGIN
            DELETE FROM notes_fts WHERE rowid = OLD.rowid AND OLD.deleted_at IS NULL;
            INSERT INTO notes_fts(rowid, title, body)
            SELECT NEW.rowid, NEW.title, COALESCE((SELECT r.data FROM resources r WHERE r.id = NEW.resource_id), '')
            WHERE NEW.deleted_at IS NULL;
          END;
          CREATE TRIGGER trg_notes_fts_delete AFTER DELETE ON notes BEGIN
            DELETE FROM notes_fts WHERE rowid = OLD.rowid AND OLD.deleted_at IS NULL;
          END;
          INSERT INTO resources VALUES
            ('r-keep', '${keepBody}', NULL),
            ('r-canary', '${canaryBody}', NULL);
          INSERT INTO notes VALUES
            ('n-keep', '${keepTitle}', 'r-keep', NULL),
            ('n-canary', '${canaryTitle}', 'r-canary', NULL);
          UPDATE notes SET deleted_at = '2026-11-24T00:00:00Z' WHERE id = 'n-canary';
          `,
        );
      } else {
        createDatabaseFile(dbPath, 'CREATE TABLE items (id TEXT PRIMARY KEY);');
      }
      const bytes = readFileSync(dbPath);
      file.size = bytes.length;
      file.sha256 = sha256(bytes);
      updateCoverage(manifest, `database:${file.database_id}`, 'complete', [file.path]);
    }
    saveManifest(join(dir, 'manifest.json'), manifest);

    const outZip = join(host.app.dataDir, 'exports', 'clean-fts.zip');
    await exportBackupToZip(
      host.ctx,
      dir,
      { compressionLevel: 6, outputPath: outZip, includeChecksums: true, excludeTrash: true },
      () => undefined,
      () => false,
    );

    const zip = await JSZip.loadAsync(readFileSync(outZip));
    const vfsBytes = await zip.file('vfs.db')!.async('nodebuffer');
    expect(vfsBytes.includes(Buffer.from(canaryTitle, 'utf8'))).toBe(false);
    expect(vfsBytes.includes(Buffer.from(canaryBody, 'utf8'))).toBe(false);

    const inspectPath = join(host.app.dataDir, 'inspect-fts-vfs.db');
    writeFileSync(inspectPath, vfsBytes);
    const conn = new Connection(inspectPath, { label: 'inspect-fts', profile: PROFILES.plain });
    try {
      expect(
        conn.all<{ id: string }>(
          "SELECT n.id FROM notes_fts JOIN notes n ON n.rowid = notes_fts.rowid WHERE notes_fts MATCH 'VISIBLE_FTS_NOTE_KEEP'",
        ),
      ).toEqual([{ id: 'n-keep' }]);
      expect(
        conn.all("SELECT rowid FROM notes_fts WHERE notes_fts MATCH 'SECRET_FTS_CANARY_TITLE_Z99'"),
      ).toEqual([]);
    } finally {
      conn.close();
    }
  });

  it('does not pollute __change_log when purging soft-deleted rows and orphan resources', async () => {
    const created = await createBackupHost({ secrets: true });
    hosts.push(created);
    const { host } = created;
    const manifest = fullManifest('backup-trash-changelog');
    const dir = join(hostBackupRoot(host), manifest.backup_id);
    mkdirSync(dir, { recursive: true });

    for (const file of manifest.files) {
      const dbPath = join(dir, file.path);
      if (file.database_id === 'vfs') {
        createDatabaseFile(
          dbPath,
          `
          CREATE TABLE __change_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            table_name TEXT NOT NULL,
            record_id TEXT NOT NULL,
            operation TEXT NOT NULL,
            changed_at TEXT NOT NULL DEFAULT (datetime('now')),
            sync_version INTEGER DEFAULT 0
          );
          CREATE TABLE resources (id TEXT PRIMARY KEY, data TEXT, deleted_at TEXT);
          CREATE TABLE notes (id TEXT PRIMARY KEY, title TEXT, resource_id TEXT, deleted_at TEXT);
          CREATE TRIGGER trg_notes_delete AFTER DELETE ON notes BEGIN
            INSERT INTO __change_log (table_name, record_id, operation) VALUES ('notes', OLD.id, 'DELETE');
          END;
          CREATE TRIGGER trg_resources_delete AFTER DELETE ON resources BEGIN
            INSERT INTO __change_log (table_name, record_id, operation) VALUES ('resources', OLD.id, 'DELETE');
          END;
          INSERT INTO resources VALUES
            ('res-keep', 'keep', NULL),
            ('res-orphan', 'orphan', NULL);
          INSERT INTO notes VALUES
            ('note-keep', 'Keep', 'res-keep', NULL),
            ('note-trash', 'Trash', 'res-orphan', '2026-11-24T00:00:00Z');
          INSERT INTO __change_log (table_name, record_id, operation, sync_version) VALUES
            ('notes', 'note-keep', 'INSERT', 1),
            ('notes', 'note-trash', 'UPDATE', 1);
          `,
        );
      } else {
        createDatabaseFile(dbPath, 'CREATE TABLE items (id TEXT PRIMARY KEY);');
      }
      const bytes = readFileSync(dbPath);
      file.size = bytes.length;
      file.sha256 = sha256(bytes);
      updateCoverage(manifest, `database:${file.database_id}`, 'complete', [file.path]);
    }
    saveManifest(join(dir, 'manifest.json'), manifest);

    const outZip = join(host.app.dataDir, 'exports', 'clean-no-changelog-pollution.zip');
    await exportBackupToZip(
      host.ctx,
      dir,
      { compressionLevel: 6, outputPath: outZip, includeChecksums: true, excludeTrash: true },
      () => undefined,
      () => false,
    );

    const zip = await JSZip.loadAsync(readFileSync(outZip));
    const vfsBytes = await zip.file('vfs.db')!.async('nodebuffer');
    const inspectPath = join(host.app.dataDir, 'inspect-changelog-vfs.db');
    writeFileSync(inspectPath, vfsBytes);
    const conn = new Connection(inspectPath, { label: 'inspect-changelog', profile: PROFILES.plain });
    try {
      expect(conn.all<{ id: string }>('SELECT id FROM notes')).toEqual([{ id: 'note-keep' }]);
      expect(conn.all<{ id: string }>('SELECT id FROM resources')).toEqual([{ id: 'res-keep' }]);
      expect(
        conn.all<{ id: number; table_name: string; record_id: string; operation: string }>(
          'SELECT id, table_name, record_id, operation FROM __change_log ORDER BY id ASC',
        ),
      ).toEqual([
        { id: 1, table_name: 'notes', record_id: 'note-keep', operation: 'INSERT' },
        { id: 2, table_name: 'notes', record_id: 'note-trash', operation: 'UPDATE' },
      ]);
    } finally {
      conn.close();
    }
  });
});

it('keeps live search results while purging deleted notes, insight revisions and owned files on the migrated schema', async () => {
  let storage!: ReturnType<typeof createStorageService>;
  const created = await createBackupHost({
    storageFactory: baseDir => (storage = createStorageService({ baseDir, dataLocalDir: baseDir })),
  });
  hosts.push(created);
  const { host } = created;
  const { activeDir } = storage.locations;
  const baseDir = host.app.dataDir;
  const worker = createMigrationWorker({ baseDir });
  try {
    const report = await worker.runAll({ appDataDir: activeDir, auditDbPath: null });
    expect(report.success, report.error ?? 'migration should succeed').toBe(true);
    const conn = new Connection(join(activeDir, 'databases/vfs.db'), { label: 'seed-migrated', profile: PROFILES.plain });
    try {
      conn.exec(`
        INSERT INTO resources (id, hash, type, storage_mode, data, ref_count, created_at, updated_at) VALUES
          ('rt', 'htt', 'note', 'inline', 'PrivateNoteText', 1, 1, 1),
          ('rk', 'hkk', 'note', 'inline', 'SurvivingNoteText', 1, 1, 1),
          ('ri', 'hii', 'note', 'inline', 'PrivateInsightResource', 1, 1, 1);
        INSERT INTO notes (id, resource_id, title, created_at, updated_at) VALUES
          ('trash', 'rt', 'DeletedTitle', '2026-01-01', '2026-01-01'),
          ('keep', 'rk', 'KeptTitle', '2026-01-01', '2026-01-01');
        UPDATE notes SET deleted_at = '2026-02-01' WHERE id = 'trash';
        INSERT INTO insights (id, title, created_at) VALUES
          ('it', 'GoneInsight', '2026-02-01'), ('ik', 'KeptInsight', '2026-02-01');
        INSERT INTO insight_revisions (id, insight_id, resource_id, rule, created_at) VALUES
          ('rit', 'it', 'ri', 'PrivateInsightRule', '2026-02-01'),
          ('rik', 'ik', NULL, 'SurvivingInsightRule', '2026-02-01');
        UPDATE insights SET current_revision_id = 'rit' WHERE id = 'it';
        UPDATE insights SET current_revision_id = 'rik' WHERE id = 'ik';
        UPDATE insights SET deleted_at = '2026-02-02' WHERE id = 'it';
        INSERT INTO exam_sheets (id,status,temp_id,metadata_json,preview_json,created_at,updated_at,deleted_at)
          VALUES ('et','completed','temp','{}','{}','2026-02-01','2026-02-01','2026-02-02'),
                 ('ek','completed','temp2','{}','{}','2026-02-01','2026-02-01',NULL);
        INSERT INTO questions (id,exam_id,content,created_at,updated_at)
          VALUES ('qt','et','PrivatePracticeQuestion','2026-02-01','2026-02-01'),
                 ('qk','ek','KeptPracticeQuestion','2026-02-01','2026-02-01');
        INSERT INTO question_bank_stats (exam_id, updated_at) VALUES ('et','2026-02-01');
        INSERT INTO qbank_materials (id,exam_id,content,created_at,updated_at)
          VALUES ('mt','et','PrivateQuestionMaterial','2026-02-01','2026-02-01');
        INSERT INTO resources (id, hash, type, source_table, source_id, storage_mode, data, created_at, updated_at) VALUES
          ('ra', 'aa1', 'file', 'files', 'fa', 'inline', 'DeletedFileBody', 1, 1),
          ('ra2', 'aa2', 'file', 'files', 'fa', 'inline', 'DeletedDuplicateAttachmentBody', 1, 1),
          ('rb', 'bb1', 'file', 'files', 'fb', 'inline', 'SharedFileBody', 1, 1),
          ('rb2', 'bb2', 'file', 'files', 'fb', 'inline', 'SharedDuplicateAttachmentBody', 1, 1);
        INSERT INTO files (id,resource_id,sha256,file_name,size,created_at,updated_at,deleted_at) VALUES
          ('fa','ra','fa-hash','DeletedFile.txt',5,'2026-02-01','2026-02-01','2026-02-02'),
          ('fb','rb','fb-hash','SharedFile.txt',6,'2026-02-01','2026-02-01','2026-02-02');
      `);
    } finally { conn.close(); }
    const chat = new Connection(join(activeDir, 'chat_v2.db'), { label: 'seed-chat', profile: PROFILES.plain });
    try {
      chat.exec(`
        INSERT INTO chat_v2_sessions (id,mode,persist_status,created_at,updated_at,deleted_at)
          VALUES ('st','general_chat','active','2026-02-01','2026-02-01','2026-02-02'),
                 ('sd','general_chat','deleted','2026-02-01','2026-02-01',NULL),
                 ('sk','general_chat','archived','2026-02-01','2026-02-01',NULL);
        INSERT INTO chat_v2_messages (id, session_id, role, timestamp)
          VALUES ('mt','st','user',1), ('mk','sk','user',2), ('md','sd','user',3);
        UPDATE chat_v2_messages SET meta_json='{"contextSnapshot":{"userRefs":[{"resourceId":"rb2"}]}}',
          attachments_json='[{"previewUrl":"notes_assets/_global/trash/shared.png"}]' WHERE id='mk';
        UPDATE chat_v2_messages SET attachments_json='[{"name":"PrivateChatAttachment"}]' WHERE id='md';
        INSERT INTO chat_v2_blocks (id, message_id, block_type, content)
          VALUES ('bt','mt','content','PrivateChatText'), ('bk','mk','content','ArchivedChatText 保留'),
                 ('bd','md','content','DeletedSessionBody 玉璧');
        INSERT INTO chat_v2_attachments (id,message_id,name,type,mime_type,size,created_at,storage_path) VALUES
          ('ad','md','PrivateImage.png','image','image/png',1,'2026-02-01','images/private.png'),
          ('as','md','Shared.png','image','image/png',1,'2026-02-01','images/shared.png'),
          ('ae','md','Task.png','image','image/png',1,'2026-02-01','images/exercise.png'),
          ('ak','mk','Shared.png','image','image/png',1,'2026-02-01','images/shared.png');
        INSERT INTO chat_v2_session_state (session_id, input_value, updated_at)
          VALUES ('sd','DeletedSessionDraft','2026-02-01');
        INSERT INTO chat_v2_goals (session_id,goal_id,objective,created_at_ms,updated_at_ms)
          VALUES ('sd','goal','DeletedSessionGoal',1,2);
        INSERT INTO chat_v2_compactions (id,session_id,summary_message_id,tail_start_message_id,tail_start_time_created,created_at)
          VALUES ('compact','sd','md','md',1,2);
        INSERT INTO chat_v2_compaction_memory_flushes (segment_id,compaction_id,session_id,segment_text,created_at,updated_at)
          VALUES ('seg','compact','sd','DeletedSessionMemory',1,2);
        CREATE TABLE IF NOT EXISTS __sync_conflicts(id INTEGER PRIMARY KEY, table_name TEXT, record_id TEXT, side TEXT, data_json TEXT);
        INSERT INTO __sync_conflicts(table_name,record_id,side,data_json) VALUES
          ('chat_v2_blocks','bd','local','DeletedBlockConflict'),
          ('chat_v2_messages','md','cloud','DeletedMessageConflict'),
          ('chat_v2_session_state','sd','cloud','DeletedDraftConflict'),
          ('chat_v2_messages','mk','local','ArchivedMessageConflict');
      `);
      chat.exec('BEGIN IMMEDIATE');
      rebuildSessionSearchCopy(chat);
      chat.exec('COMMIT');
      expect(chat.pluck("SELECT COUNT(*) FROM chat_v2_short_fts WHERE chat_v2_short_fts MATCH '玉璧'")).toBe(1);
      expect(chat.pluck("SELECT COUNT(*) FROM chat_v2_content_fts WHERE chat_v2_content_fts MATCH 'DeletedSessionBody'")).toBe(1);
    } finally { chat.close(); }
    const legacy = new Connection(join(activeDir, 'mistakes.db'), { label: 'seed-legacy-chat', profile: PROFILES.plain });
    try {
      legacy.exec(`
        INSERT INTO mistakes (id,created_at,question_images,analysis_images,user_question,ocr_text,tags,mistake_type,status,updated_at,last_accessed_at)
          VALUES ('exercise','2026-02-01','["images/exercise.png"]','[]','IndependentExercise','','[]','other','active','2026-02-01','2026-02-01');
        INSERT INTO chat_messages (id,mistake_id,role,content,timestamp,thinking_content,image_paths,image_base64,doc_attachments)
          VALUES (1,'exercise','user','DeletedLegacyBody','2026-02-01','DeletedLegacyThinking',
            '["images/legacy-only.png","images/legacy-shared.png"]','["DeletedLegacyInline"]','[{"name":"DeletedLegacyDoc"}]'),
                 (2,'exercise','user','LiveLegacyBody','2026-02-01','','["images/legacy-shared.png"]','[]','[]');
        CREATE TABLE IF NOT EXISTS legacy_chat_migration_map(legacy_id INTEGER PRIMARY KEY, session_id TEXT NOT NULL);
        INSERT INTO legacy_chat_migration_map (legacy_id,session_id) VALUES (1,'sd'),(2,'sk');
      `);
    } finally { legacy.close(); }
    for (const id of ['trash', 'keep']) {
      const path = join(activeDir, 'notes_assets', '_global', id);
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, '教材 图.png'), id);
    }
    writeFileSync(join(activeDir, 'notes_assets', '_global', 'trash', 'shared.png'), 'note shared with archived chat');
    mkdirSync(join(activeDir, 'images'), { recursive: true });
    writeFileSync(join(activeDir, 'images', 'private.png'), 'private');
    writeFileSync(join(activeDir, 'images', 'shared.png'), 'shared');
    for (const name of ['legacy-only.png', 'legacy-shared.png', 'exercise.png']) {
      writeFileSync(join(activeDir, 'images', name), name);
    }
    const backupRoot = hostBackupRoot(host);
    const snapshot = await createBackup({ ctx: host.ctx, backupRoot, activeDir, baseDir }, { includeAssets: true, requireFull: true });
    const dir = join(backupRoot, snapshot.backup_id);
    const original = readFileSync(join(dir, 'vfs.db'));
    expect(original.includes('PrivateInsightRule')).toBe(true);
    const originalChat = readFileSync(join(dir, 'chat_v2.db'));
    const zipPath = join(baseDir, 'migrated.zip');
    await exportBackupToZip(host.ctx, dir, {
      compressionLevel: 6, outputPath: zipPath, includeChecksums: true, excludeTrash: true,
    }, () => undefined, () => false);
    const zip = await JSZip.loadAsync(readFileSync(zipPath));
    expect(zip.file('assets/notes_assets/_global/trash/教材 图.png')).toBeNull();
    expect(await zip.file('assets/notes_assets/_global/trash/shared.png')!.async('string')).toBe('note shared with archived chat');
    expect(zip.file('assets/images/private.png')).toBeNull();
    expect(await zip.file('assets/images/shared.png')!.async('string')).toBe('shared');
    expect(zip.file('assets/images/legacy-only.png')).toBeNull();
    for (const name of ['legacy-shared.png', 'exercise.png']) {
      expect(await zip.file(`assets/images/${name}`)!.async('string')).toBe(name);
    }
    const legacyBytes = await zip.file('mistakes.db')!.async('nodebuffer');
    for (const marker of ['DeletedLegacyBody', 'DeletedLegacyThinking', 'DeletedLegacyInline', 'DeletedLegacyDoc']) {
      expect(legacyBytes.includes(marker), marker).toBe(false);
    }
    expect(legacyBytes.includes('IndependentExercise')).toBe(true);
    expect(legacyBytes.includes('LiveLegacyBody')).toBe(true);
    expect(readFileSync(join(dir, 'mistakes.db')).includes('DeletedLegacyBody')).toBe(true);
    expect(await zip.file('assets/notes_assets/_global/keep/教材 图.png')!.async('string')).toBe('keep');
    const bytes = await zip.file('vfs.db')!.async('nodebuffer');
    const inspect = join(baseDir, 'migrated-check.db');
    writeFileSync(inspect, bytes);
    const check = new Connection(inspect, { label: 'migrated-check', profile: PROFILES.plain });
    try {
      expect(check.all(`SELECT n.id FROM notes_fts JOIN notes n ON n.rowid=notes_fts.rowid
        WHERE notes_fts MATCH 'SurvivingNoteText'`)).toEqual([{ id: 'keep' }]);
      expect(check.all(`SELECT i.id FROM insight_fts JOIN insights i ON i.rowid=insight_fts.rowid
        WHERE insight_fts MATCH 'SurvivingInsightRule'`)).toEqual([{ id: 'ik' }]);
      expect(check.all("SELECT rowid FROM notes_fts WHERE notes_fts MATCH 'PrivateNoteText'")).toEqual([]);
      expect(check.all("SELECT rowid FROM insight_fts WHERE insight_fts MATCH 'PrivateInsightRule'")).toEqual([]);
      expect(check.all("SELECT rowid FROM questions_fts WHERE questions_fts MATCH 'KeptPracticeQuestion'")).toHaveLength(1);
      expect(check.all("SELECT rowid FROM questions_fts WHERE questions_fts MATCH 'PrivatePracticeQuestion'")).toEqual([]);
      const canaries = ['DeletedTitle', 'PrivateNoteText', 'GoneInsight', 'PrivateInsightResource', 'PrivateInsightRule',
        'PrivatePracticeQuestion', 'PrivateQuestionMaterial', 'DeletedFileBody', 'DeletedDuplicateAttachmentBody'];
      expect(canaries.filter(text => bytes.includes(text))).toEqual([]);
      expect(bytes.includes('SharedDuplicateAttachmentBody')).toBe(true);
      expect(check.all("SELECT id FROM files WHERE deleted_at IS NOT NULL")).toEqual([{ id: 'fb' }]);
      expect(check.all('PRAGMA foreign_key_check')).toEqual([]);
    } finally { check.close(); }
    const chatBytes = await zip.file('chat_v2.db')!.async('nodebuffer');
    for (const text of ['PrivateChatText', 'DeletedSessionBody', 'DeletedSessionMemory', 'DeletedSessionDraft',
      'DeletedSessionGoal', 'PrivateChatAttachment', 'PrivateImage.png', 'DeletedMessageConflict', 'DeletedDraftConflict',
      'DeletedBlockConflict']) expect(chatBytes.toString('latin1').toLowerCase(), text).not.toContain(text.toLowerCase());
    expect(chatBytes.includes('ArchivedChatText')).toBe(true);
    expect(chatBytes.includes('ArchivedMessageConflict')).toBe(true);
    const chatPath = join(baseDir, 'purged-chat.db');
    writeFileSync(chatPath, chatBytes);
    const cleaned = new Connection(chatPath, { label: 'chat-after-purge', profile: PROFILES.plain });
    try {
      expect(cleaned.all("SELECT rowid FROM chat_v2_content_fts WHERE chat_v2_content_fts MATCH 'DeletedSessionBody'")).toHaveLength(0);
      expect(cleaned.all("SELECT rowid FROM chat_v2_content_fts WHERE chat_v2_content_fts MATCH 'ArchivedChatText'")).toHaveLength(1);
      expect(cleaned.pluck("SELECT COUNT(*) FROM chat_v2_short_fts WHERE chat_v2_short_fts MATCH '玉璧'")).toBe(0);
      expect(cleaned.all(`SELECT b.content FROM chat_v2_short_fts f
        JOIN chat_v2_search_docs d ON f.rowid=d.docid JOIN chat_v2_blocks b ON b.id=d.block_id
        WHERE chat_v2_short_fts MATCH '保留'`)).toEqual([{ content: 'ArchivedChatText 保留' }]);
      expect(chatBytes.includes('玉璧')).toBe(false);
      expect(cleaned.all('PRAGMA foreign_key_check')).toEqual([]);
      expect(cleaned.pluck('PRAGMA freelist_count')).toBe(0);
    } finally { cleaned.close(); }
    expect(originalChat.includes('DeletedSessionBody')).toBe(true);
    expect(readFileSync(join(dir, 'chat_v2.db')).equals(originalChat), 'original chat snapshot is unchanged').toBe(true);
    expect(readFileSync(join(dir, 'vfs.db')).equals(original), 'original VFS snapshot is unchanged').toBe(true);
  } finally {
    await worker.close();
    storage.dispose();
  }
});

it('purges a portable chat copy that still uses the older stored-content index', () => {
  const legacy = new Connection(':memory:', { label: 'legacy-chat-copy', profile: PROFILES.plain });
  try {
    new Runner(loadSqlMigrations(join(DEFAULT_MIGRATIONS_DIR, 'chat_v2')),
      { target: { kind: 'Version', version: 20261202 } }).run(legacy);
    legacy.exec(`INSERT INTO chat_v2_sessions(id,mode,persist_status,created_at,updated_at) VALUES
      ('dead','chat','deleted','2026-02-01','2026-02-01'), ('keep','chat','active','2026-02-01','2026-02-01');
      INSERT INTO chat_v2_messages(id,session_id,role,timestamp) VALUES ('a','dead','user',1), ('b','keep','user',2);
      INSERT INTO chat_v2_blocks(id,message_id,block_type,content) VALUES
      ('del','a','content','LegacyDeletedTerm'), ('live','b','content','LegacyKeptTerm');`);
    expect(legacy.pluck('SELECT COUNT(*) FROM chat_v2_content_fts')).toBe(2);
    purgePortableTrash(legacy);
    expect(legacy.all("SELECT content FROM chat_v2_content_fts WHERE chat_v2_content_fts MATCH 'LegacyDeletedTerm'")).toEqual([]);
    expect(legacy.all("SELECT content FROM chat_v2_content_fts WHERE chat_v2_content_fts MATCH 'LegacyKeptTerm'"))
      .toEqual([{ content: 'LegacyKeptTerm' }]);
  } finally { legacy.close(); }
});
