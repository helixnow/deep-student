import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import paths from '../../../platform/paths/index.ts';
import { createSettingsStore } from '../../../platform/settings/index.ts';
import type { SettingsStore } from '../../../platform/settings/api.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import vfsRepos from '../../vfs-repos/index.ts';
import { importNotes, type ImportProgress } from '../repository/import-archive.ts';
import { noteRepository } from '../repository/notes.ts';
import { configureNoteResourceRepos } from '../repository/resource-deps.ts';
import { setNotesLocalRuntime, type NotesLocalRuntime } from '../src/local-runtime.ts';
import { nodeNotesLocalRuntime } from '../src/local-runtime.node.ts';
import { buildZip } from './zip-fixture.ts';

type Host = Awaited<ReturnType<typeof createTestHost>>;
type Storage = ReturnType<typeof createStorageService>;

let host: Host;
let ownerStorage: Storage;

beforeAll(async () => {
  host = await createTestHost();
  ownerStorage = createStorageService({ baseDir: host.app.dataDir, dataLocalDir: host.app.dataDir });
  await ownerStorage.migrations.runAll();
  host.ctx.provide('storage', ownerStorage);
  await host.install(paths, vfsRepos);
  configureNoteResourceRepos(host.ctx.vfsRepo);
}, 120_000);

afterAll(async () => {
  setNotesLocalRuntime(null);
  configureNoteResourceRepos(null);
  await host.dispose();
  ownerStorage.dispose();
});

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function createDeferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => { resolve = res; });
  return { promise, resolve };
}

interface PersistGate {
  enter: Deferred;
  release: Deferred;
}

interface SyntheticFixture {
  storage: Storage;
  conn: SqlExecutor;
  settings: SettingsStore;
  files: Map<string, Uint8Array>;
  dirs: Set<string>;
  filePath: string;
  baseDir: string;
  setArchive(bytes: Uint8Array): void;
  setPersistGate(gate: PersistGate | null): void;
  dispose(): void;
}

const zipEntry = (name: string, value: string | Record<string, unknown>) => ({
  name,
  bytes: Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)),
});

async function createSyntheticFixture(): Promise<SyntheticFixture> {
  const root = mkdtempSync(join(host.app.dataDir, 'notes-import-integrity-'));
  const storage = createStorageService({ baseDir: root, dataLocalDir: root });
  await storage.migrations.runAll();
  const conn = storage.database('vfs');
  const settings = createSettingsStore({
    db: () => storage.database('mistakes'),
    secureStore: () => null,
    isSensitiveKey: () => false,
  });

  const baseDir = '/synthetic';
  const filePath = '/synthetic/archive.zip';
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>();
  let archiveBytes: Uint8Array = new Uint8Array(0);
  let persistGate: PersistGate | null = null;

  const syntheticRuntime: NotesLocalRuntime = {
    ...nodeNotesLocalRuntime,
    exists: (p) => p === filePath || files.has(p) || dirs.has(p),
    stat: (p) => {
      if (p === filePath) return { kind: 'file', size: archiveBytes.length };
      const data = files.get(p);
      if (data !== undefined) return { kind: 'file', size: data.length };
      if (dirs.has(p)) return { kind: 'directory', size: 0 };
      throw new Error(`ENOENT: ${p}`);
    },
    readBytes: (p) => {
      if (p === filePath) return archiveBytes;
      const data = files.get(p);
      if (data !== undefined) return data;
      throw new Error(`ENOENT: ${p}`);
    },
    mkdirp(p) {
      const normalized = p.replace(/\/+$/, '');
      const segments = normalized.split('/').filter(Boolean);
      let cursor = '';
      for (const seg of segments) {
        cursor = `${cursor}/${seg}`;
        dirs.add(cursor);
      }
    },
    writeBytes(p, data, opts) {
      if (opts?.exclusive && files.has(p)) throw new Error(`EEXIST: ${p}`);
      files.set(p, new Uint8Array(data));
    },
    unlink(p) {
      files.delete(p);
    },
    readDirNames: (dir) => {
      const prefix = `${dir.replace(/\/+$/, '')}/`;
      const children = new Set<string>();
      for (const file of files.keys()) {
        if (file.startsWith(prefix)) children.add(file.slice(prefix.length).split('/')[0]!);
      }
      for (const sub of dirs) {
        if (sub.startsWith(prefix)) children.add(sub.slice(prefix.length).split('/')[0]!);
      }
      return [...children];
    },
    rmdir(p) {
      dirs.delete(p.replace(/\/+$/, ''));
    },
    realpath: (p) => p,
    async ensureAssetPersisted() {
      if (persistGate !== null) {
        persistGate.enter.resolve();
        await persistGate.release.promise;
      }
    },
  };
  setNotesLocalRuntime(syntheticRuntime);

  return {
    storage,
    conn,
    settings,
    files,
    dirs,
    filePath,
    baseDir,
    setArchive(bytes: Uint8Array) {
      archiveBytes = bytes;
    },
    setPersistGate(gate) {
      persistGate = gate;
    },
    dispose() {
      storage.dispose();
    },
  };
}

let activeFixture: SyntheticFixture | null = null;

beforeEach(async () => {
  activeFixture = await createSyntheticFixture();
});

afterEach(() => {
  activeFixture?.dispose();
  activeFixture = null;
  setNotesLocalRuntime(nodeNotesLocalRuntime);
});

describe('notes archive import transaction boundary and preference integrity', () => {
  it('legacy: stages attachments outside SQLite transaction so rollback never clobbers independent concurrent writes', async () => {
    const f = activeFixture!;
    noteRepository.createNoteWithConn(f.conn, { title: 'note_match', content: 'local note_match' }, 'note_match');
    noteRepository.createNoteWithConn(f.conn, { title: 'note_other', content: 'local note_other' }, 'note_other');

    f.setArchive(buildZip([
      zipEntry('new.md', '---\nid: note_new\ntitle: Incoming\n---\n![a](assets/a.png) ![b](assets/b.png)'),
      zipEntry('assets/a.png', 'a'),
      zipEntry('assets/b.png', 'bb'),
    ]));

    // cap = 1: assets/a.png persists, independent caller commits setFavorite('note_other', true),
    // then assets/b.png exceeds attachmentLimits.entryBytes.
    const gateCap1: PersistGate = { enter: createDeferred(), release: createDeferred() };
    f.setPersistGate(gateCap1);

    const beforeFav = noteRepository.getNote('note_other', f.conn)!.isFavorite;
    expect(beforeFav).toBe(false);

    const failingOp = importNotes({
      conn: f.conn,
      settings: f.settings,
      baseDir: f.baseDir,
      filePath: f.filePath,
      conflictStrategy: 'skip',
      attachmentLimits: { entryBytes: 1, totalBytes: 8 },
    }).catch((error: unknown) => error);

    await Promise.race([
      gateCap1.enter.promise,
      failingOp.then((res) => { throw new Error(`No persistence wait: ${String(res)}`); }),
    ]);

    // No SQLite transaction may be open while awaiting ensureAssetPersisted!
    expect(f.conn.inTransaction).toBe(false);

    // Independent caller commits outside the importer while attachment persistence yields.
    noteRepository.setFavorite('note_other', true, f.conn);
    expect(noteRepository.getNote('note_other', f.conn)!.isFavorite).toBe(true);

    gateCap1.release.resolve();
    const err = await failingOp;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('Archive attachment exceeds size limit: assets/b.png');

    // Independent caller's committed write SURVIVES; failed import left zero notes and zero staged files.
    expect(noteRepository.getNote('note_other', f.conn)!.isFavorite).toBe(true);
    expect(noteRepository.getNote('note_new', f.conn)).toBeNull();
    expect(f.files.size).toBe(0);
    expect(f.conn.inTransaction).toBe(false);

    // cap = 2: succeeds cleanly while also keeping conn.inTransaction === false across persistence.
    noteRepository.setFavorite('note_other', false, f.conn);
    const gateCap2: PersistGate = { enter: createDeferred(), release: createDeferred() };
    f.setPersistGate(gateCap2);

    const succeedingOp = importNotes({
      conn: f.conn,
      settings: f.settings,
      baseDir: f.baseDir,
      filePath: f.filePath,
      conflictStrategy: 'skip',
      attachmentLimits: { entryBytes: 2, totalBytes: 8 },
    });

    await Promise.race([
      gateCap2.enter.promise,
      succeedingOp.then((res) => { throw new Error(`No persistence wait: ${JSON.stringify(res)}`); }),
    ]);

    expect(f.conn.inTransaction).toBe(false);
    noteRepository.setFavorite('note_other', true, f.conn);
    gateCap2.release.resolve();

    const summary = await succeedingOp;
    expect(summary.note_count).toBe(1);
    expect(summary.attachment_count).toBe(2);
    expect(noteRepository.getNote('note_other', f.conn)!.isFavorite).toBe(true);
    expect(noteRepository.getNote('note_new', f.conn)).not.toBeNull();
    expect(f.files.size).toBe(2);
    expect(f.conn.inTransaction).toBe(false);
  });

  it('legacy: cleans up staged attachments when a concurrent caller creates the same note id before commit', async () => {
    const f = activeFixture!;
    f.setArchive(buildZip([
      zipEntry('new.md', '---\nid: note_race\ntitle: Incoming\n---\n![a](assets/a.png)'),
      zipEntry('assets/a.png', 'a'),
    ]));

    const gate: PersistGate = { enter: createDeferred(), release: createDeferred() };
    f.setPersistGate(gate);

    const op = importNotes({
      conn: f.conn,
      settings: f.settings,
      baseDir: f.baseDir,
      filePath: f.filePath,
      conflictStrategy: 'skip',
    });
    await gate.enter.promise;

    expect(f.conn.inTransaction).toBe(false);
    noteRepository.createNoteWithConn(f.conn, { title: 'Concurrent Local', content: 'local wins' }, 'note_race');
    gate.release.resolve();

    const summary = await op;
    expect(summary.note_count).toBe(0);
    expect(summary.skipped_count).toBe(1);
    expect(summary.attachment_count).toBe(0);
    expect(noteRepository.getNoteContent('note_race', f.conn)).toBe('local wins');
    expect(f.files.size).toBe(0);
    expect(f.conn.inTransaction).toBe(false);
  });

  it('schema3-skip: never clobbers local notes.pref.notes_folders when all archive notes are skipped', async () => {
    const f = activeFixture!;
    const key = 'notes.pref.notes_folders';
    const local = {
      folders: { local_folder: { title: 'Local', children: ['note_other'] } },
      rootChildren: ['local_folder', 'note_match'],
    };
    const incoming = {
      folders: { archive_folder: { title: 'Archive', children: ['note_match'] } },
      rootChildren: ['archive_folder'],
    };

    noteRepository.createNoteWithConn(f.conn, { title: 'note_match', content: 'local note_match' }, 'note_match');
    noteRepository.createNoteWithConn(f.conn, { title: 'note_other', content: 'local note_other' }, 'note_other');
    const nowMs = Date.now();
    host.ctx.vfsRepo.folders.createFolder(f.conn, {
      id: 'local_folder',
      title: 'Local',
      isExpanded: true,
      isFavorite: false,
      sortOrder: 0,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    host.ctx.vfsRepo.folders.moveItemToFolder(f.conn, 'note', 'note_other', 'local_folder');

    const time = '2025-01-01T00:00:00Z';
    const archivedNote = {
      id: 'note_match',
      title: 'Archive',
      content_md: 'archived',
      created_at: time,
      updated_at: time,
      tags: [],
      format: null,
    };

    for (const includePref of [false, true]) {
      f.settings.save(key, JSON.stringify(local));
      f.setArchive(buildZip([
        zipEntry('manifest.json', {
          schema_version: 3,
          note_count: 1,
          version_count: 0,
          attachment_count: 0,
          preferences: includePref ? [{ key: 'notes_folders', file: '_preferences/folders.json' }] : [],
        }),
        zipEntry('_versions/documents.json', {
          notes: [archivedNote],
          revisions: [],
          note_files: [],
          revision_files: [],
        }),
        ...(includePref ? [zipEntry('_preferences/folders.json', incoming)] : []),
      ]));

      const result = await importNotes({
        conn: f.conn,
        settings: f.settings,
        baseDir: f.baseDir,
        filePath: f.filePath,
        conflictStrategy: 'skip',
      });

      expect(result.note_count).toBe(0);
      expect(result.skipped_count).toBe(1);
      expect(result.overwritten_count).toBe(0);
      expect(JSON.parse(f.settings.get(key) ?? '{}')).toEqual(local);
      expect(noteRepository.getNoteContent('note_match', f.conn)).toBe('local note_match');
      expect(noteRepository.getNoteContent('note_other', f.conn)).toBe('local note_other');
      const mounts = f.conn.all<{ folder_id: string }>('SELECT folder_id FROM folder_items WHERE item_id=?1', ['note_other']);
      expect(mounts[0]?.folder_id).toBe('local_folder');
    }
  });

  it('schema3 partial import and overwrite merge notes_folders safely without wiping local folders', async () => {
    const f = activeFixture!;
    const key = 'notes.pref.notes_folders';
    const local = {
      folders: { local_folder: { title: 'Local', children: ['note_other'] } },
      rootChildren: ['local_folder', 'note_match'],
    };
    const incoming = {
      folders: { archive_folder: { title: 'Archive', children: ['note_match', 'note_new_src'] } },
      rootChildren: ['archive_folder'],
    };

    noteRepository.createNoteWithConn(f.conn, { title: 'note_match', content: 'local note_match' }, 'note_match');
    noteRepository.createNoteWithConn(f.conn, { title: 'note_other', content: 'local note_other' }, 'note_other');
    f.settings.save(key, JSON.stringify(local));

    const time = '2025-01-01T00:00:00Z';
    f.setArchive(buildZip([
      zipEntry('manifest.json', {
        schema_version: 3,
        note_count: 2,
        version_count: 0,
        attachment_count: 0,
        preferences: [{ key: 'notes_folders', file: '_preferences/folders.json' }],
      }),
      zipEntry('_versions/documents.json', {
        notes: [
          { id: 'note_match', title: 'Archive Match', content_md: 'archived match', created_at: time, updated_at: time, tags: [], format: null },
          { id: 'note_new_src', title: 'Archive New', content_md: 'archived new', created_at: time, updated_at: time, tags: [], format: null },
        ],
        revisions: [],
        note_files: [],
        revision_files: [],
      }),
      zipEntry('_preferences/folders.json', incoming),
    ]));

    // Partial import with conflictStrategy='skip': note_match skipped, note_new_src imported.
    const partial = await importNotes({
      conn: f.conn,
      settings: f.settings,
      baseDir: f.baseDir,
      filePath: f.filePath,
      conflictStrategy: 'skip',
    });
    expect(partial.note_count).toBe(1);
    expect(partial.skipped_count).toBe(1);

    const newNote = noteRepository.listNotes(null, 20, 0, f.conn).find((n) => n.title === 'Archive New')!;
    expect(newNote).toBeDefined();

    const mergedAfterSkip = JSON.parse(f.settings.get(key) ?? '{}') as {
      folders: Record<string, { title: string; children: string[] }>;
      rootChildren: string[];
    };
    // Existing local folder and skipped root note are preserved untouched!
    expect(mergedAfterSkip.folders.local_folder).toEqual({ title: 'Local', children: ['note_other'] });
    expect(mergedAfterSkip.rootChildren).toContain('local_folder');
    expect(mergedAfterSkip.rootChildren).toContain('note_match');
    const archiveFolder = Object.values(mergedAfterSkip.folders).find((folder) => folder.title === 'Archive');
    expect(archiveFolder?.children).toEqual([newNote.id]);

    // Overwrite import alongside existing local folder still preserves local_folder!
    const overwrite = await importNotes({
      conn: f.conn,
      settings: f.settings,
      baseDir: f.baseDir,
      filePath: f.filePath,
      conflictStrategy: 'overwrite',
    });
    expect(overwrite.note_count).toBe(2);
    expect(overwrite.overwritten_count).toBe(1);

    const mergedAfterOverwrite = JSON.parse(f.settings.get(key) ?? '{}') as {
      folders: Record<string, { title: string; children: string[] }>;
      rootChildren: string[];
    };
    expect(mergedAfterOverwrite.folders.local_folder).toEqual({ title: 'Local', children: ['note_other'] });
    expect(mergedAfterOverwrite.rootChildren).toContain('local_folder');
  });

  it('schema3 clean import into fresh workspace restores archive notes_folders with remapped IDs', async () => {
    const f = activeFixture!;
    const key = 'notes.pref.notes_folders';
    const time = '2025-01-01T00:00:00Z';
    const incoming = {
      folders: {
        archive_folder: { title: 'Archive', children: ['src_note_1'] },
        empty_folder: { title: 'Empty', children: [] },
      },
      rootChildren: ['archive_folder', 'empty_folder'],
    };

    f.setArchive(buildZip([
      zipEntry('manifest.json', {
        schema_version: 3,
        note_count: 1,
        version_count: 0,
        attachment_count: 0,
        preferences: [{ key: 'notes_folders', file: '_preferences/folders.json' }],
      }),
      zipEntry('_versions/documents.json', {
        notes: [
          { id: 'src_note_1', title: 'Fresh Note', content_md: 'hello', created_at: time, updated_at: time, tags: [], format: null },
        ],
        revisions: [],
        note_files: [],
        revision_files: [],
      }),
      zipEntry('_preferences/folders.json', incoming),
    ]));

    const result = await importNotes({
      conn: f.conn,
      settings: f.settings,
      baseDir: f.baseDir,
      filePath: f.filePath,
      conflictStrategy: 'skip',
    });
    expect(result.note_count).toBe(1);
    expect(result.skipped_count).toBe(0);

    const imported = noteRepository.listNotes(null, 10, 0, f.conn)[0]!;
    expect(JSON.parse(f.settings.get(key) ?? '{}')).toEqual({
      folders: {
        archive_folder: { title: 'Archive', children: [imported.id] },
        empty_folder: { title: 'Empty', children: [] },
      },
      rootChildren: ['archive_folder', 'empty_folder'],
    });
  });

  it('legacy: cleans up staged attachments without issuing ROLLBACK if SAVEPOINT creation throws', async () => {
    const f = activeFixture!;
    f.setArchive(buildZip([
      zipEntry('new.md', '---\nid: note_sp_fail\ntitle: Incoming\n---\n![a](assets/a.png)'),
      zipEntry('assets/a.png', 'payload'),
    ]));

    const executedSql: string[] = [];
    const guardedConn: SqlExecutor = new Proxy(f.conn, {
      get(target, prop, receiver) {
        if (prop === 'exec') {
          return (sql: string) => {
            executedSql.push(sql);
            if (sql.startsWith('SAVEPOINT import_unified_zip')) {
              throw new Error('SQLITE_BUSY: database is locked');
            }
            return target.exec(sql);
          };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    await expect(importNotes({
      conn: guardedConn,
      settings: f.settings,
      baseDir: f.baseDir,
      filePath: f.filePath,
      conflictStrategy: 'skip',
    })).rejects.toThrow('SQLITE_BUSY: database is locked');

    expect(executedSql).toContain('SAVEPOINT import_unified_zip');
    expect(executedSql.some((sql) => sql.includes('ROLLBACK TO import_unified_zip'))).toBe(false);
    expect(f.files.size).toBe(0);
    expect([...f.dirs].filter((dir) => dir.includes('/import_'))).toEqual([]);
    expect(noteRepository.getNote('note_sp_fail', f.conn)).toBeNull();
  });

  it('legacy: schema-2 zero-note import creates zero ghost VFS folders and reports monotonic progress on real import', async () => {
    const f = activeFixture!;
    noteRepository.createNoteWithConn(f.conn, { title: 'Existing', content: 'local body' }, 'note_match');

    f.setArchive(buildZip([
      zipEntry('manifest.json', {
        schema_version: 2,
        exported_at: '2025-01-01T00:00:00Z',
        app_version: '1.0.0',
        note_count: 1,
        attachment_count: 1,
        version_count: 0,
        preferences: [],
        subjects: [],
        folders: ['GhostLegacyFolder', 'GhostLegacyFolder/Nested'],
      }),
      zipEntry('notes/note_match.md', '---\nid: note_match\ntitle: Archived\nupdated_at: 2020-01-01T00:00:00Z\n---\n![a](assets/a.png)'),
      zipEntry('assets/a.png', 'bytes'),
    ]));

    for (const strategy of ['skip', 'merge_keep_newer'] as const) {
      const summary = await importNotes({
        conn: f.conn,
        settings: f.settings,
        baseDir: f.baseDir,
        filePath: f.filePath,
        conflictStrategy: strategy,
      });
      expect(summary.note_count).toBe(0);
      expect(summary.skipped_count).toBe(1);
      expect(summary.attachment_count).toBe(0);
      const liveFolders = f.conn.all<{ title: string }>('SELECT title FROM folders WHERE deleted_at IS NULL');
      expect(liveFolders).toEqual([]);
      expect(f.files.size).toBe(0);
    }

    // Real import with attachments must report monotonic progress percentages and create manifest folders.
    f.setArchive(buildZip([
      zipEntry('manifest.json', {
        schema_version: 2,
        exported_at: '2025-01-01T00:00:00Z',
        app_version: '1.0.0',
        note_count: 2,
        attachment_count: 2,
        version_count: 0,
        preferences: [],
        subjects: [],
        folders: ['ImportedLegacyFolder'],
      }),
      zipEntry('notes/n1.md', '---\nid: note_new_1\ntitle: One\n---\n![a](assets/a.png)'),
      zipEntry('notes/n2.md', '---\nid: note_new_2\ntitle: Two\n---\n![b](assets/b.png)'),
      zipEntry('assets/a.png', 'a'),
      zipEntry('assets/b.png', 'b'),
    ]));
    const events: ImportProgress[] = [];
    const imported = await importNotes({
      conn: f.conn,
      settings: f.settings,
      baseDir: f.baseDir,
      filePath: f.filePath,
      conflictStrategy: 'skip',
      onProgress: (ev) => events.push(ev),
    });
    expect(imported.note_count).toBe(2);
    expect(imported.attachment_count).toBe(2);
    for (let i = 1; i < events.length; i += 1) {
      expect(events[i]!.progress).toBeGreaterThanOrEqual(events[i - 1]!.progress);
    }
    expect(events.at(-1)?.stage).toBe('done');
    expect(events.at(-1)?.progress).toBe(100);
    const liveFolders = f.conn.all<{ title: string }>('SELECT title FROM folders WHERE deleted_at IS NULL');
    expect(liveFolders.map((row) => row.title)).toContain('ImportedLegacyFolder');
  });

  it('schema3: merge_keep_newer all-older and concurrent-skip zero-note imports leave zero ghost folders and zero orphan attachments', async () => {
    const f = activeFixture!;
    noteRepository.createNoteWithConn(f.conn, { title: 'Newer Local', content: 'local newer' }, 'note_older');

    // Case 1: merge_keep_newer where archive note is older than local note.
    f.setArchive(buildZip([
      zipEntry('manifest.json', {
        schema_version: 3,
        note_count: 1,
        version_count: 0,
        attachment_count: 1,
        preferences: [],
        folders: ['GhostS3Folder', 'GhostS3Folder/Child'],
      }),
      zipEntry('_versions/documents.json', {
        notes: [{
          id: 'note_older',
          title: 'Archive Older',
          content_md: '![pic](notes_assets/orphan.png)',
          created_at: '2020-01-01T00:00:00Z',
          updated_at: '2020-01-01T00:00:00Z',
          tags: [],
          format: null,
        }],
        revisions: [],
        note_files: [],
        revision_files: [],
      }),
      zipEntry('assets/orphan.png', 'orphan-bytes'),
    ]));

    const olderResult = await importNotes({
      conn: f.conn,
      settings: f.settings,
      baseDir: f.baseDir,
      filePath: f.filePath,
      conflictStrategy: 'merge_keep_newer',
    });
    expect(olderResult.note_count).toBe(0);
    expect(olderResult.skipped_count).toBe(1);
    expect(olderResult.attachment_count).toBe(0);
    expect(f.conn.all<{ title: string }>('SELECT title FROM folders WHERE deleted_at IS NULL')).toEqual([]);
    expect(f.files.size).toBe(0);
    expect([...f.dirs].filter((dir) => dir.includes('/import_'))).toEqual([]);

    // Case 2: conflictStrategy='skip' where note is concurrently created while assets are being persisted.
    f.setArchive(buildZip([
      zipEntry('manifest.json', {
        schema_version: 3,
        note_count: 1,
        version_count: 0,
        attachment_count: 1,
        preferences: [],
        folders: ['GhostConcurrentS3Folder'],
      }),
      zipEntry('_versions/documents.json', {
        notes: [{
          id: 'note_s3_race',
          title: 'Archive Race',
          content_md: '![pic](notes_assets/race.png)',
          created_at: '2025-01-01T00:00:00Z',
          updated_at: '2025-01-01T00:00:00Z',
          tags: [],
          format: null,
        }],
        revisions: [],
        note_files: [],
        revision_files: [],
      }),
      zipEntry('assets/race.png', 'race-bytes'),
    ]));

    const gate: PersistGate = { enter: createDeferred(), release: createDeferred() };
    f.setPersistGate(gate);

    const raceOp = importNotes({
      conn: f.conn,
      settings: f.settings,
      baseDir: f.baseDir,
      filePath: f.filePath,
      conflictStrategy: 'skip',
    });
    await gate.enter.promise;

    noteRepository.createNoteWithConn(f.conn, { title: 'Concurrent Winner', content: 'local wins' }, 'note_s3_race');
    gate.release.resolve();

    const raceResult = await raceOp;
    expect(raceResult.note_count).toBe(0);
    expect(raceResult.skipped_count).toBe(1);
    expect(raceResult.attachment_count).toBe(0);
    expect(f.conn.all<{ title: string }>('SELECT title FROM folders WHERE deleted_at IS NULL')).toEqual([]);
    expect(f.files.size).toBe(0);
    expect([...f.dirs].filter((dir) => dir.includes('/import_'))).toEqual([]);
  });
});
