import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import JSZip from 'jszip';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import type { ExecutionContext } from '../../../kernel/agent-api.ts';
import { createSettingsStore } from '../../../platform/settings/index.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import {
  append as appendStagedUpload,
  beginIn as beginStagedUpload,
  STAGED_UPLOAD_MAX_BYTES,
} from '../../../platform/storage/staged-upload.ts';
import paths from '../../../platform/paths/index.ts';
import vfsRepos from '../../vfs-repos/index.ts';
import notes from '../index.ts';
import {
  configureNotesRepository, MAX_NOTE_CONTENT_BYTES, noteRepository,
} from '../repository/notes.ts';
import {
  exportNotes, importNotes, isUnsafeArchiveRelative, NotesExporterError,
} from '../repository/exporter.ts';
import { CanvasToolExecutor } from '../src/canvas-tool.ts';
import { buildZip } from './zip-fixture.ts';

type Host = Awaited<ReturnType<typeof createTestHost>>;
type Storage = ReturnType<typeof createStorageService>;
type Settings = ReturnType<typeof createSettingsStore>;

let host: Host;
let storage: Storage;
let settings: Settings;

beforeAll(async () => {
  host = await createTestHost();
  const root = mkdtempSync(join(host.app.dataDir, 'notes-archive-occ-hardening-'));
  storage = createStorageService({ baseDir: root, dataLocalDir: root });
  await storage.migrations.runAll();
  settings = createSettingsStore({
    db: () => storage.database('mistakes'),
    secureStore: () => null,
    isSensitiveKey: () => false,
  });
  host.ctx.provide('storage', storage);
  host.ctx.provide('settings', settings);
  host.ctx.provide('governance', {
    tryAcquireOperationGuard() {
      return { release() {} };
    },
  });
  await host.install(paths, vfsRepos, notes);
}, 120_000);

afterAll(async () => {
  configureNotesRepository(null);
  await host.dispose();
  storage.dispose();
});

beforeEach(() => {
  const conn = storage.database('vfs');
  conn.exec(`PRAGMA foreign_keys=OFF;
    DELETE FROM vfs_study_space_profiles;
    DELETE FROM memory_config;
    DELETE FROM note_learning_relations;
    DELETE FROM note_document_revisions;
    DELETE FROM note_document_formats;
    DELETE FROM note_links;
    DELETE FROM note_tags;
    DELETE FROM folder_items;
    DELETE FROM folders;
    DELETE FROM files;
    DELETE FROM blobs;
    DELETE FROM notes;
    DELETE FROM __change_log;
    DELETE FROM resources;
    PRAGMA foreign_keys=ON;`);
  storage.database('mistakes').exec("DELETE FROM settings WHERE key LIKE 'notes.pref.%'");
}, 30_000);

function db(): SqlExecutor {
  return storage.database('vfs');
}

function makeExecCtx(overrides: Record<string, unknown> = {}): ExecutionContext {
  return {
    ids: {
      sessionId: 'sess-hardening',
      messageId: 'msg-hardening',
      blockId: 'blk-hardening',
      toolCallId: 'call-hardening-1',
      round: 0,
    },
    request: {},
    host: { emit: () => undefined },
    services: host.ctx,
    cancel: new AbortController().signal,
    isCancelled: () => false,
    ...overrides,
  } as unknown as ExecutionContext;
}

describe('Notes Host Security, Consistency & Archive Regression Suite', () => {
  it('[P0-2] notes_import_markdown_batch materializes dstu-staged handles once and disposes all staged files', async () => {
    const stagingDir = join(storage.locations.activeDir, 'staged_uploads_batch');
    const md1 = new TextEncoder().encode('# 第一篇暂存笔记\n\n内容 A\n');
    const md2 = new TextEncoder().encode('---\ntitle: 第二篇暂存笔记\ntags: [staged]\n---\n内容 B\n');

    const id1 = beginStagedUpload(stagingDir, 'first.md', md1.byteLength, STAGED_UPLOAD_MAX_BYTES);
    appendStagedUpload(id1, 0, md1);
    const id2 = beginStagedUpload(stagingDir, 'second.md', md2.byteLength, STAGED_UPLOAD_MAX_BYTES);
    appendStagedUpload(id2, 0, md2);

    const part1 = join(stagingDir, `${id1}.part`);
    const part2 = join(stagingDir, `${id2}.part`);
    expect(existsSync(part1)).toBe(true);
    expect(existsSync(part2)).toBe(true);

    const batchResult = await host.invoke<{
      imported: Array<{ id: string; name: string }>;
      failed: Array<{ file_path: string; message: string }>;
    }>('notes_import_markdown_batch', {
      request: {
        folderId: null,
        items: [
          { filePath: `dstu-staged:${id1}`, titleHint: 'first.md' },
          { filePath: `dstu-staged:${id2}`, titleHint: 'second.md' },
        ],
      },
    });

    expect(batchResult.failed).toEqual([]);
    expect(batchResult.imported).toHaveLength(2);
    expect(batchResult.imported.map((n) => n.name)).toEqual(['第一篇暂存笔记', '第二篇暂存笔记']);
    expect(existsSync(part1)).toBe(false);
    expect(existsSync(part2)).toBe(false);

    // Pre-validation failure on item #2 must still dispose item #1's staged upload
    const id3 = beginStagedUpload(stagingDir, 'third.md', md1.byteLength, STAGED_UPLOAD_MAX_BYTES);
    appendStagedUpload(id3, 0, md1);
    const part3 = join(stagingDir, `${id3}.part`);
    expect(existsSync(part3)).toBe(true);

    await expect(host.invoke('notes_import_markdown_batch', {
      request: {
        folderId: null,
        items: [
          { filePath: `dstu-staged:${id3}`, titleHint: 'third.md' },
          { filePath: join(stagingDir, 'missing-second.md'), titleHint: 'missing.md' },
        ],
      },
    })).rejects.toMatchObject({ error_type: 'FileSystem' });
    expect(existsSync(part3)).toBe(false);
  });

  it('[P1-1] importUnifiedZip rolls back SQLite notes and unlinks partial attachments when mid-import budget fails', async () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    const smallPng = new Uint8Array(64).fill(0x41);
    const oversizePng = new Uint8Array(4096).fill(0x42);

    const zipPath = join(storage.locations.activeDir, 'atomic-rollback.zip');
    writeFileSync(zipPath, buildZip([
      { name: 'NoteA.md', bytes: enc('# Note A\n\n![ok](assets/small.png)\n') },
      { name: 'NoteB.md', bytes: enc('# Note B\n\n![big](assets/oversize.png)\n') },
      { name: 'assets/small.png', bytes: smallPng },
      { name: 'assets/oversize.png', bytes: oversizePng },
    ]));

    const globalAssetsDir = join(storage.locations.activeDir, 'notes_assets', '_global');
    const beforeDirs = existsSync(globalAssetsDir)
      ? readdirSync(globalAssetsDir).filter((name) => name.startsWith('import_'))
      : [];

    await expect(importNotes({
      conn: db(),
      settings,
      baseDir: storage.locations.activeDir,
      filePath: zipPath,
      conflictStrategy: 'overwrite',
      attachmentLimits: { entryBytes: 512, totalBytes: 1024 },
    })).rejects.toThrow(/exceeds size limit|exceed total size limit/);

    expect(noteRepository.listNotes(null, 20, 0, db())).toHaveLength(0);
    const afterDirs = existsSync(globalAssetsDir)
      ? readdirSync(globalAssetsDir).filter((name) => name.startsWith('import_'))
      : [];
    expect(afterDirs).toEqual(beforeDirs);
  });

  it('[P1-1] importUnifiedZip skips attachment writes when noteCount === 0 and incrementally merges notes_folders pref', async () => {
    settings.save('notes.pref.notes_folders', JSON.stringify({
      folders: {
        fld_existing: { title: '高等数学', children: ['note_existing_1'] },
      },
      rootChildren: ['fld_existing', 'note_root_keep'],
    }));

    const existing = noteRepository.createNoteWithConn(
      db(),
      { title: '已有笔记', content: '原始正文' },
      'note_skip_fixed',
    );
    expect(existing.id).toBe('note_skip_fixed');

    const enc = (s: string) => new TextEncoder().encode(s);
    const skipZipPath = join(storage.locations.activeDir, 'all-skipped.zip');
    writeFileSync(skipZipPath, buildZip([
      {
        name: 'notes/Skipped.md',
        bytes: enc('---\nid: note_skip_fixed\ntitle: 被跳过\n---\n新正文'),
      },
      { name: 'assets/unused.png', bytes: Uint8Array.from([1, 2, 3, 4]) },
    ]));

    const globalAssetsDir = join(storage.locations.activeDir, 'notes_assets', '_global');
    const beforeImports = existsSync(globalAssetsDir)
      ? readdirSync(globalAssetsDir).filter((d) => d.startsWith('import_'))
      : [];

    const skipSummary = await importNotes({
      conn: db(),
      settings,
      baseDir: storage.locations.activeDir,
      filePath: skipZipPath,
      conflictStrategy: 'skip',
    });
    expect(skipSummary.note_count).toBe(0);
    expect(skipSummary.attachment_count).toBe(0);
    expect(skipSummary.skipped_count).toBe(1);

    const afterSkipImports = existsSync(globalAssetsDir)
      ? readdirSync(globalAssetsDir).filter((d) => d.startsWith('import_'))
      : [];
    expect(afterSkipImports).toEqual(beforeImports);

    // Now import 2 new notes: one in existing folder '高等数学', one in new folder '线性代数'
    const mergeZipPath = join(storage.locations.activeDir, 'pref-merge.zip');
    writeFileSync(mergeZipPath, buildZip([
      {
        name: '高等数学/多元微分.md',
        bytes: enc('---\nid: note_calc_new\ntitle: 多元微分\n---\n偏导数'),
      },
      {
        name: '线性代数/矩阵论.md',
        bytes: enc('---\nid: note_la_new\ntitle: 矩阵论\n---\nJordan 标准形'),
      },
    ]));

    const mergeSummary = await importNotes({
      conn: db(),
      settings,
      baseDir: storage.locations.activeDir,
      filePath: mergeZipPath,
      conflictStrategy: 'skip',
    });
    expect(mergeSummary.note_count).toBe(2);

    const mergedPref = JSON.parse(settings.get('notes.pref.notes_folders') ?? '{}') as {
      folders: Record<string, { title: string; children: string[] }>;
      rootChildren: string[];
    };
    expect(mergedPref.rootChildren).toContain('note_root_keep');
    expect(mergedPref.rootChildren).toContain('fld_existing');
    expect(mergedPref.folders.fld_existing?.children).toEqual(['note_existing_1', 'note_calc_new']);
    const laFolder = Object.values(mergedPref.folders).find((f) => f.title === '线性代数');
    expect(laFolder?.children).toEqual(['note_la_new']);
  });

  it('[P1-1] hardDelete and emptyTrash clean up unreferenced imported attachments while preserving shared ones', async () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    const zipPath = join(storage.locations.activeDir, 'shared-import-assets.zip');
    writeFileSync(zipPath, buildZip([
      {
        name: 'NoteOne.md',
        bytes: enc('---\nid: note_imp_one\ntitle: Note One\n---\n![s](assets/shared.png)\n![e](assets/exclusive_one.png)'),
      },
      {
        name: 'NoteTwo.md',
        bytes: enc('---\nid: note_imp_two\ntitle: Note Two\n---\n![s](assets/shared.png)'),
      },
      { name: 'assets/shared.png', bytes: Uint8Array.from([10, 20, 30]) },
      { name: 'assets/exclusive_one.png', bytes: Uint8Array.from([40, 50, 60]) },
    ]));

    const summary = await importNotes({
      conn: db(),
      settings,
      baseDir: storage.locations.activeDir,
      filePath: zipPath,
      conflictStrategy: 'overwrite',
    });
    expect(summary.note_count).toBe(2);
    expect(summary.attachment_count).toBe(2);

    const bodyOne = noteRepository.getNoteContent('note_imp_one', db()) ?? '';
    const sharedRel = /!\[s\]\((notes_assets\/[^)]+)\)/.exec(bodyOne)?.[1];
    const exclusiveRel = /!\[e\]\((notes_assets\/[^)]+)\)/.exec(bodyOne)?.[1];
    expect(sharedRel).toBeDefined();
    expect(exclusiveRel).toBeDefined();

    const sharedAbs = join(storage.locations.activeDir, sharedRel!);
    const exclusiveAbs = join(storage.locations.activeDir, exclusiveRel!);
    expect(existsSync(sharedAbs)).toBe(true);
    expect(existsSync(exclusiveAbs)).toBe(true);

    // Soft-delete + hard-delete note_imp_one -> exclusive_one.png deleted, shared.png retained!
    await host.invoke('notes_delete', { id: 'note_imp_one' });
    const hardDeleted = await host.invoke<boolean>('notes_hard_delete', { id: 'note_imp_one', subject: null });
    expect(hardDeleted).toBe(true);
    expect(existsSync(exclusiveAbs)).toBe(false);
    expect(existsSync(sharedAbs)).toBe(true);

    // Soft-delete note_imp_two + empty trash -> shared.png and empty import_<id> dir deleted!
    await host.invoke('notes_delete', { id: 'note_imp_two' });
    const emptied = await host.invoke<number>('notes_empty_trash', {});
    expect(emptied).toBe(1);
    expect(existsSync(sharedAbs)).toBe(false);

    const importDirSeg = sharedRel!.split('/')[2]!;
    expect(existsSync(join(storage.locations.activeDir, 'notes_assets', '_global', importDirSeg))).toBe(false);
  });

  it('[P1-2] enforces ZIP file size cap, entry count cap, UNIX symlink rejection, and cumulative text budget', async () => {
    const enc = (s: string) => new TextEncoder().encode(s);

    // 1. Physical file size cap
    const oversizeZipPath = join(storage.locations.activeDir, 'oversize-archive.zip');
    writeFileSync(oversizeZipPath, buildZip([{ name: 'a.md', bytes: enc('# A\nhello') }]));
    await expect(importNotes({
      conn: db(),
      settings,
      baseDir: storage.locations.activeDir,
      filePath: oversizeZipPath,
      conflictStrategy: 'skip',
      maxArchiveFileBytes: 16,
    })).rejects.toThrow('导入归档文件超过最大体积上限');

    // 2. Entry count cap
    const manyEntriesPath = join(storage.locations.activeDir, 'too-many-entries.zip');
    writeFileSync(manyEntriesPath, buildZip([
      { name: '1.md', bytes: enc('# 1') },
      { name: '2.md', bytes: enc('# 2') },
      { name: '3.md', bytes: enc('# 3') },
    ]));
    await expect(importNotes({
      conn: db(),
      settings,
      baseDir: storage.locations.activeDir,
      filePath: manyEntriesPath,
      conflictStrategy: 'skip',
      maxArchiveEntries: 2,
    })).rejects.toThrow('Archive exceeds maximum entry count limit');

    // 3. Symbolic link ZIP entry rejection
    const symlinkZip = new JSZip();
    symlinkZip.file('normal.md', '# Normal');
    symlinkZip.file('assets/leak.png', '/etc/passwd', { unixPermissions: 0o120777 });
    const symlinkBytes = await symlinkZip.generateAsync({ type: 'uint8array', platform: 'UNIX' });
    const symlinkPath = join(storage.locations.activeDir, 'symlink-entry.zip');
    writeFileSync(symlinkPath, symlinkBytes);
    await expect(importNotes({
      conn: db(),
      settings,
      baseDir: storage.locations.activeDir,
      filePath: symlinkPath,
      conflictStrategy: 'skip',
    })).rejects.toThrow('Archive contains symbolic link entry');

    // 4. Cumulative `.md` text inflation budget
    const textBombPath = join(storage.locations.activeDir, 'text-budget.zip');
    writeFileSync(textBombPath, buildZip([
      { name: 'part1.md', bytes: enc('# Part 1\n' + 'x'.repeat(2048)) },
      { name: 'part2.md', bytes: enc('# Part 2\n' + 'y'.repeat(2048)) },
    ]));
    await expect(importNotes({
      conn: db(),
      settings,
      baseDir: storage.locations.activeDir,
      filePath: textBombPath,
      conflictStrategy: 'skip',
      maxTotalTextBytes: 3000,
    })).rejects.toThrow('Archive text entries exceed total size limit');
  });

  it('[P1-2] fixes 2-segment assets/notes_assets/<file> remapping, rejects NUL/unsafe IDs, and compares merge_keep_newer as UTC epoch', async () => {
    expect(isUnsafeArchiveRelative('a/\u0000/b.png')).toBe(true);
    expect(isUnsafeArchiveRelative('a/./b.png')).toBe(true);

    const enc = (s: string) => new TextEncoder().encode(s);
    const zipPath = join(storage.locations.activeDir, 'two-seg-and-id.zip');
    writeFileSync(zipPath, buildZip([
      {
        name: 'notes/ValidId.md',
        bytes: enc([
          '---',
          'id: note_valid_custom_id',
          'title: Valid ID Note',
          'updated: 2026-12-07T05:00:00.000Z',
          '---',
          '![pic](notes_assets/diagram.png)',
        ].join('\n')),
      },
      {
        name: 'notes/UnsafeId.md',
        bytes: enc([
          '---',
          'id: "../../etc/passwd"',
          'title: Unsafe ID Sanitized',
          '---',
          'Safe body',
        ].join('\n')),
      },
      {
        name: 'assets/notes_assets/diagram.png',
        bytes: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]),
      },
    ]));

    const firstImport = await importNotes({
      conn: db(),
      settings,
      baseDir: storage.locations.activeDir,
      filePath: zipPath,
      conflictStrategy: 'overwrite',
    });
    expect(firstImport.note_count).toBe(2);
    expect(firstImport.attachment_count).toBe(1);

    const validNote = noteRepository.getNote('note_valid_custom_id', db());
    expect(validNote).not.toBeNull();
    const mappedBody = noteRepository.getNoteContent('note_valid_custom_id', db()) ?? '';
    const match = /!\[pic\]\((notes_assets\/[^)]+)\)/.exec(mappedBody);
    expect(match).not.toBeNull();
    expect(existsSync(join(storage.locations.activeDir, match![1]!))).toBe(true);

    const allNotes = noteRepository.listNotes(null, 10, 0, db());
    const sanitizedNote = allNotes.find((n) => n.title === 'Unsafe ID Sanitized');
    expect(sanitizedNote).toBeDefined();
    expect(sanitizedNote!.id).not.toContain('..');
    expect(sanitizedNote!.id).not.toContain('/');

    // Set existing note updatedAt to 2026-12-07T05:00:00.000Z explicitly
    db().run("UPDATE notes SET updated_at = '2026-12-07T05:00:00.000Z' WHERE id = 'note_valid_custom_id'");

    // Incoming timestamp 2026-12-07T10:00:00+08:00 == 02:00:00Z (3h OLDER, though lexicographically '10' > '05'!)
    const olderTzZipPath = join(storage.locations.activeDir, 'older-tz.zip');
    writeFileSync(olderTzZipPath, buildZip([
      {
        name: 'notes/ValidId.md',
        bytes: enc([
          '---',
          'id: note_valid_custom_id',
          'title: Should Not Overwrite',
          'updated: 2026-12-07T10:00:00+08:00',
          '---',
          'Stale content',
        ].join('\n')),
      },
    ]));
    const olderRes = await importNotes({
      conn: db(),
      settings,
      baseDir: storage.locations.activeDir,
      filePath: olderTzZipPath,
      conflictStrategy: 'merge_keep_newer',
    });
    expect(olderRes.note_count).toBe(0);
    expect(olderRes.skipped_count).toBe(1);
    expect(noteRepository.getNote('note_valid_custom_id', db())?.title).toBe('Valid ID Note');

    // Incoming timestamp 2026-12-07T14:00:00+08:00 == 06:00:00Z (1h NEWER) -> overwrites!
    const newerTzZipPath = join(storage.locations.activeDir, 'newer-tz.zip');
    writeFileSync(newerTzZipPath, buildZip([
      {
        name: 'notes/ValidId.md',
        bytes: enc([
          '---',
          'id: note_valid_custom_id',
          'title: Newer Timezone Title',
          'updated: 2026-12-07T14:00:00+08:00',
          '---',
          'Fresh content',
        ].join('\n')),
      },
    ]));
    const newerRes = await importNotes({
      conn: db(),
      settings,
      baseDir: storage.locations.activeDir,
      filePath: newerTzZipPath,
      conflictStrategy: 'merge_keep_newer',
    });
    expect(newerRes.note_count).toBe(1);
    expect(newerRes.overwritten_count).toBe(1);
    expect(noteRepository.getNote('note_valid_custom_id', db())?.title).toBe('Newer Timezone Title');
  });

  it('[P1-2 & P0-1] schema-3 archive export packages vfs://<fileId> images and importDocumentArchive leaves zero phantom history __change_log rows', async () => {
    const blobsDir = join(storage.locations.activeDir, 'vfs_blobs', 'ab');
    mkdirSync(blobsDir, { recursive: true });
    const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]);
    const hash = 'ab0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd';
    writeFileSync(join(blobsDir, `${hash}.png`), pngBytes);

    db().run(
      `INSERT INTO blobs (hash, relative_path, size, mime_type, ref_count, created_at)
       VALUES (?1, ?2, ?3, 'image/png', 1, ?4)`,
      [hash, `ab/${hash}.png`, pngBytes.byteLength, Date.now()],
    );
    db().run(
      `INSERT INTO files (id, sha256, blob_hash, file_name, original_path, size, "type", mime_type, tags_json, is_favorite, status, created_at, updated_at)
       VALUES ('file_shot_01', ?1, ?1, 'shot.png', '', ?2, 'image', 'image/png', '[]', 0, 'active', '2026-12-07T00:00:00Z', '2026-12-07T00:00:00Z')`,
      [hash, pngBytes.byteLength],
    );
    db().run(
      `INSERT INTO files (id, sha256, blob_hash, file_name, original_path, size, "type", mime_type, tags_json, is_favorite, status, created_at, updated_at)
       VALUES ('file_doc_pdf', 'deadbeef00000000000000000000000000000000000000000000000000000000', NULL, 'paper.pdf', '', 100, 'pdf', 'application/pdf', '[]', 0, 'active', '2026-12-07T00:00:00Z', '2026-12-07T00:00:00Z')`,
      [],
    );

    const created = noteRepository.createNote(
      {
        title: '浏览器摘录截图笔记',
        content: '截图如下：\n\n![摘录](vfs://file_shot_01)\n\n参考课件：[PDF](vfs://file_doc_pdf)',
      },
      db(),
    );

    const outZip = join(storage.locations.activeDir, 'vfs-image-export.zip');
    const expSummary = await exportNotes({
      conn: db(),
      settings,
      baseDir: storage.locations.activeDir,
      appVersion: '0.20.22',
      includeVersions: true,
      outputPath: outZip,
    });
    expect(expSummary.note_count).toBe(1);
    expect(expSummary.attachment_count).toBe(1);

    const archive = await JSZip.loadAsync(readFileSync(outZip));
    const bundled = archive.file('assets/_global/vfs_export/file_shot_01.png');
    expect(bundled).not.toBeNull();
    expect(new Uint8Array(await bundled!.async('uint8array'))).toEqual(pngBytes);

    // Clear notes + __change_log, re-import schema-3 archive, verify zero dangling history logs
    noteRepository.purgeNote(created.id, db());
    db().exec('DELETE FROM __change_log;');

    const impSummary = await importNotes({
      conn: db(),
      settings,
      baseDir: storage.locations.activeDir,
      filePath: outZip,
      conflictStrategy: 'overwrite',
    });
    expect(impSummary.note_count).toBe(1);
    expect(impSummary.attachment_count).toBe(1);

    const phantomLogs = db().all<{ record_id: string }>(
      `SELECT record_id FROM __change_log
        WHERE table_name = 'note_document_revisions'
          AND operation IN ('INSERT', 'UPDATE')
          AND NOT EXISTS (SELECT 1 FROM note_document_revisions r WHERE r.version_id = __change_log.record_id)`,
    );
    expect(phantomLogs).toEqual([]);

    const restoredList = noteRepository.listNotes(null, 10, 0, db());
    expect(restoredList).toHaveLength(1);
    const restoredContent = noteRepository.getNoteContent(restoredList[0]!.id, db()) ?? '';
    expect(restoredContent).toContain('notes_assets/_global/import_');
    expect(restoredContent).toContain('[PDF](vfs://file_doc_pdf)');
  });

  it('[P1-3] guarantees strictly monotonic nextUpdatedAt across setFavorite, deleteNote, restoreNoteWithConn, deleteNoteWithFolderItem and enforces 64 MB content cap', () => {
    const created = noteRepository.createNote({ title: '单调时钟测试', content: 'v1' }, db());
    const futureBaseMs = Date.now() + 120_000;
    const futureBaseIso = new Date(futureBaseMs).toISOString();
    db().run('UPDATE notes SET updated_at = ?1 WHERE id = ?2', [futureBaseIso, created.id]);

    noteRepository.setFavorite(created.id, true, db());
    const afterFav = noteRepository.getNote(created.id, db())!;
    expect(Date.parse(afterFav.updatedAt)).toBe(futureBaseMs + 1);

    noteRepository.deleteNote(created.id, db());
    const afterDelete = noteRepository.getNoteIncludingDeleted(created.id, db())!;
    expect(Date.parse(afterDelete.updatedAt)).toBe(futureBaseMs + 2);
    expect(afterDelete.deletedAt).toBe(afterDelete.updatedAt);

    noteRepository.restoreNoteWithConn(db(), created.id);
    const afterRestore = noteRepository.getNote(created.id, db())!;
    expect(Date.parse(afterRestore.updatedAt)).toBe(futureBaseMs + 3);

    noteRepository.deleteNoteWithFolderItem(created.id, db());
    const afterFolderDelete = noteRepository.getNoteIncludingDeleted(created.id, db())!;
    expect(Date.parse(afterFolderDelete.updatedAt)).toBe(futureBaseMs + 4);

    // Content size cap (> 64 MiB rejected)
    const huge = 'a'.repeat(MAX_NOTE_CONTENT_BYTES + 1);
    expect(() => noteRepository.createNote({ title: '超大正文', content: huge }, db()))
      .toThrow('笔记正文超出最大体积限制');
  });

  it('[P1-4] note_review preserves $$...$$ and $& replacement tokens and scopes replacements to finding.section', async () => {
    const note = noteRepository.createNote({
      title: '公式审阅测试',
      content: [
        '## 第一章 导论',
        '',
        '待修正公式：E = mc2',
        '',
        '## 第二章 相对论',
        '',
        '待修正公式：E = mc2',
      ].join('\n'),
    }, db());

    const exec = new CanvasToolExecutor({ conn: db });
    const res = await exec.execute(
      {
        id: 'call-review-latex',
        name: 'note_review',
        arguments: {
          target_kind: 'note',
          note_id: note.id,
          findings: [
            {
              severity: 'warning',
              section: '第二章 相对论',
              quoted_text: '待修正公式：E = mc2',
              explanation: '应改为标准行间公式',
              suggested_replacement: '修正后：$$E = mc^2$$（保留 $& 字面量）',
            },
          ],
        },
      },
      makeExecCtx(),
    );

    expect(res.success).toBe(true);
    const payload = res.output as {
      candidateMarkdown?: string;
      findings: Array<{ offset?: number; canApplySuggestion: boolean }>;
    };
    expect(payload.findings[0]?.canApplySuggestion).toBe(true);
    // Offset points to section 2, NOT section 1!
    expect(payload.findings[0]?.offset).toBeGreaterThan(note.title.length);
    expect(payload.candidateMarkdown).toBe([
      '## 第一章 导论',
      '',
      '待修正公式：E = mc2',
      '',
      '## 第二章 相对论',
      '',
      '修正后：$$E = mc^2$$（保留 $& 字面量）',
    ].join('\n'));
  });

  it('[P2-2] legacy canvas_note_* commands isolate __*__ system titles and system/memory folders', async () => {
    const now = Date.now();
    host.ctx.vfsRepo.folders.createFolder(db(), {
      id: 'fld_sys_root',
      title: '__system__',
      sortOrder: 0,
      isExpanded: false,
      isFavorite: false,
      createdAt: now,
      updatedAt: now,
    });
    host.ctx.vfsRepo.folders.createFolder(db(), {
      id: 'fld_mem_root',
      title: 'Agent Memory',
      sortOrder: 1,
      isExpanded: false,
      isFavorite: false,
      createdAt: now,
      updatedAt: now,
    });
    db().run("INSERT INTO memory_config (key, value) VALUES ('memory_root_folder_id', 'fld_mem_root')");

    const hiddenTitleNote = noteRepository.createNote({ title: '__soul__', content: 'system soul' }, db());
    const sysFolderNote = noteRepository.createNoteInFolder(
      { title: 'Normal Title In System', content: 'secret sys' },
      'fld_sys_root',
      db(),
    );
    const memFolderNote = noteRepository.createNoteInFolder(
      { title: 'User Memory Note', content: 'private memory' },
      'fld_mem_root',
      db(),
    );

    for (const protectedId of [hiddenTitleNote.id, sysFolderNote.id, memFolderNote.id]) {
      await expect(host.invoke('canvas_note_read', { noteId: protectedId, section: null }))
        .rejects.toMatchObject({ error_type: 'NotFound', message: '笔记不存在或已被删除' });
      await expect(host.invoke('canvas_note_append', { noteId: protectedId, content: 'hack', section: null }))
        .rejects.toMatchObject({ error_type: 'NotFound', message: '笔记不存在或已被删除' });
      await expect(host.invoke('canvas_note_replace', { noteId: protectedId, search: 'a', replace: 'b', isRegex: false }))
        .rejects.toMatchObject({ error_type: 'NotFound', message: '笔记不存在或已被删除' });
      await expect(host.invoke('canvas_note_set', { noteId: protectedId, content: 'overwrite' }))
        .rejects.toMatchObject({ error_type: 'NotFound', message: '笔记不存在或已被删除' });
    }
  });

  it('[§5 P1] no-op updateNote, updateNoteMetadata, and setFavorite preserve updatedAt and emit zero __change_log or revision writes', () => {
    const conn = db();
    const created = noteRepository.createNote(
      {
        title: 'Sync Causality Guard',
        content: '# Theorem\n\nInitial proof body.',
        tags: ['math', 'analysis'],
        props: { status: 'review', priority: 2 },
      },
      conn,
    );

    const countNoteChangeLogs = () => Number(
      conn.pluck<number>(
        "SELECT COUNT(*) FROM __change_log WHERE table_name = 'notes' AND record_id = ?1",
        [created.id],
      ) ?? 0,
    );
    const countRevisions = () => Number(
      conn.pluck<number>(
        'SELECT COUNT(*) FROM note_document_revisions WHERE note_id = ?1',
        [created.id],
      ) ?? 0,
    );

    const baseLogs = countNoteChangeLogs();
    const baseRevs = countRevisions();

    // 1. No-op updateNote (same content, title, tags)
    const afterNoopContent = noteRepository.updateNote(
      created.id,
      {
        title: 'Sync Causality Guard',
        content: '# Theorem\n\nInitial proof body.',
        tags: ['math', 'analysis'],
        expectedUpdatedAt: created.updatedAt,
      },
      conn,
    );
    expect(afterNoopContent.updatedAt).toBe(created.updatedAt);
    expect(countNoteChangeLogs()).toBe(baseLogs);
    expect(countRevisions()).toBe(baseRevs);

    // 2. No-op updateNoteMetadata (same title, tags, isFavorite, and reordered-key props)
    const afterNoopMeta = noteRepository.updateNoteMetadata(
      created.id,
      {
        title: 'Sync Causality Guard',
        tags: ['math', 'analysis'],
        isFavorite: false,
        props: { priority: 2, status: 'review' },
        expectedUpdatedAt: created.updatedAt,
      },
      conn,
    );
    expect(afterNoopMeta.updatedAt).toBe(created.updatedAt);
    expect(countNoteChangeLogs()).toBe(baseLogs);
    expect(countRevisions()).toBe(baseRevs);

    // OCC mismatch must still reject even if payload fields match
    expect(() =>
      noteRepository.updateNote(
        created.id,
        { content: '# Theorem\n\nInitial proof body.', expectedUpdatedAt: '1999-01-01T00:00:00.000Z' },
        conn,
      ),
    ).toThrow();

    // 3. No-op setFavorite(false) -> 0 writes; real toggle -> +1 write; repeated setFavorite(true) -> 0 writes
    noteRepository.setFavorite(created.id, false, conn);
    expect(countNoteChangeLogs()).toBe(baseLogs);
    noteRepository.setFavorite(created.id, true, conn);
    const logsAfterFav = countNoteChangeLogs();
    expect(logsAfterFav).toBe(baseLogs + 1);
    noteRepository.setFavorite(created.id, true, conn);
    expect(countNoteChangeLogs()).toBe(logsAfterFav);
  });
});
