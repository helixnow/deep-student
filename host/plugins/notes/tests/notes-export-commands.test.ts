import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import JSZip from 'jszip';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import {
  append as appendStagedUpload,
  beginIn as beginStagedUpload,
  STAGED_UPLOAD_MAX_BYTES,
} from '../../../platform/storage/staged-upload.ts';
import { createSettingsStore } from '../../../platform/settings/index.ts';
import notes from '../index.ts';
import { configureNotesRepository, noteRepository } from '../repository/notes.ts';
import paths from '../../../platform/paths/index.ts';
import vfsRepos from '../../vfs-repos/index.ts';
import { buildZip } from './zip-fixture.ts';

type Host = Awaited<ReturnType<typeof createTestHost>>;
type Storage = ReturnType<typeof createStorageService>;
let host: Host;
let storage: Storage;

beforeAll(async () => {
  host = await createTestHost();
  const root = mkdtempSync(join(host.app.dataDir, 'notes-export-commands-'));
  storage = createStorageService({ baseDir: root, dataLocalDir: root });
  await storage.migrations.runAll();
  host.ctx.provide('storage', storage);
  host.ctx.provide('settings', createSettingsStore({
    db: () => storage.database('mistakes'),
    secureStore: () => null,
    isSensitiveKey: () => false,
  }));
  await host.install(paths, vfsRepos, notes);
}, 120000);

afterAll(async () => {
  configureNotesRepository(null);
  await host.dispose();
  storage.dispose();
});

interface ExportResponse {
  output_path: string;
  note_count: number;
  attachment_count: number;
}

interface ImportResponse {
  subject_count: number;
  note_count: number;
  attachment_count: number;
  skipped_count: number;
  overwritten_count: number;
}

describe('notes export/import commands', () => {
  it('exports all notes and imports them back through the registered commands', async () => {
    const created = noteRepository.createNote(
      { title: '命令导出', content: '正文', tags: ['标签'] }, storage.database('vfs'));
    const output = join(storage.locations.activeDir, 'command-export.zip');
    const exported = await host.invoke<ExportResponse>('notes_export', {
      request: { output_path: output, include_versions: true },
    });
    expect(exported).toMatchObject({ output_path: output, note_count: 1, attachment_count: 0 });

    const single = await host.invoke<ExportResponse>('notes_export_single', {
      request: { note_id: created.id, output_path: join(storage.locations.activeDir, 'single.zip') },
    });
    expect(single.note_count).toBe(1);

    noteRepository.purgeNote(created.id, storage.database('vfs'));
    expect(noteRepository.listNotes(null, 10, 0, storage.database('vfs'))).toHaveLength(0);
    const imported = await host.invoke<ImportResponse>('notes_import', {
      request: { file_path: output, conflict_strategy: 'skip' },
    });
    expect(imported).toMatchObject({ note_count: 1, skipped_count: 0, overwritten_count: 0 });
    const restored = noteRepository.listNotes(null, 10, 0, storage.database('vfs'));
    expect(restored).toHaveLength(1);
    expect(restored[0]!.title).toBe('命令导出');
    expect(noteRepository.getNoteContent(restored[0]!.id, storage.database('vfs'))).toBe('正文');
  }, 120000);

  it('reports validation errors for a missing single note and import file', async () => {
    await expect(host.invoke('notes_export_single', {
      request: { note_id: 'note_missing' },
    })).rejects.toMatchObject({ error_type: 'Validation', message: '未找到要导出的笔记' });
    const missing = join(storage.locations.activeDir, 'missing.zip');
    await expect(host.invoke('notes_import', {
      request: { file_path: missing },
    })).rejects.toMatchObject({ error_type: 'FileSystem', message: `文件不存在: ${missing}` });
  }, 120000);

  it('imports an exported ZIP through a dstu-staged:<uploadId> handle and cleans up the staged file', async () => {
    const db = storage.database('vfs');
    for (const existing of noteRepository.listNotes(null, 50, 0, db)) {
      noteRepository.purgeNote(existing.id, db);
    }

    const created = noteRepository.createNote(
      { title: '暂存导入测试', content: '包含 [[双向链接]] 的正文', tags: ['zip-reimport'] },
      db,
    );
    const exportPath = join(storage.locations.activeDir, 'staged-reimport.zip');
    const exported = await host.invoke<ExportResponse>('notes_export', {
      request: { output_path: exportPath, include_versions: true },
    });
    expect(exported.note_count).toBe(1);

    const zipBytes = readFileSync(exportPath);
    noteRepository.purgeNote(created.id, db);
    expect(noteRepository.listNotes(null, 10, 0, db)).toHaveLength(0);

    const stagingDir = join(storage.locations.activeDir, 'staged_uploads');
    const uploadId = beginStagedUpload(stagingDir, 'staged-reimport.zip', zipBytes.length, STAGED_UPLOAD_MAX_BYTES);
    appendStagedUpload(uploadId, 0, zipBytes);
    const partPath = join(stagingDir, `${uploadId}.part`);
    expect(existsSync(partPath)).toBe(true);

    const imported = await host.invoke<ImportResponse>('notes_import', {
      request: { file_path: `dstu-staged:${uploadId}`, conflict_strategy: 'overwrite' },
    });
    expect(imported).toMatchObject({ note_count: 1, skipped_count: 0 });

    const restored = noteRepository.listNotes(null, 10, 0, db);
    expect(restored).toHaveLength(1);
    expect(restored[0]!.title).toBe('暂存导入测试');
    expect(noteRepository.getNoteContent(restored[0]!.id, db)).toBe('包含 [[双向链接]] 的正文');

    // Staged temp part file must be disposed once the archive bytes are read
    await Promise.resolve();
    expect(existsSync(partPath)).toBe(false);
  }, 120000);

  it('rejects empty or unknown dstu-staged handles with actionable Validation/FileSystem errors', async () => {
    await expect(host.invoke('notes_import', {
      request: { file_path: 'dstu-staged:' },
    })).rejects.toMatchObject({ error_type: 'Validation', message: '无效的暂存上传 ID' });

    await expect(host.invoke('notes_import', {
      request: { file_path: 'dstu-staged:nonexistent_upload_id' },
    })).rejects.toMatchObject({
      error_type: 'FileSystem',
      message: expect.stringContaining('读取暂存上传文件失败'),
    });
  }, 120000);

  it('exports VFS nested folders as SSOT and restores folder hierarchy on re-import', async () => {
    const db = storage.database('vfs');
    for (const existing of noteRepository.listNotes(null, 100, 0, db)) {
      noteRepository.purgeNote(existing.id, db);
    }
    db.exec('DELETE FROM folder_items; DELETE FROM folders;');

    const now = Date.now();
    host.ctx.vfsRepo.folders.createFolder(db, {
      id: 'fld_course',
      title: '课程笔记',
      sortOrder: 0,
      isExpanded: true,
      isFavorite: false,
      createdAt: now,
      updatedAt: now,
    });
    host.ctx.vfsRepo.folders.createFolder(db, {
      id: 'fld_la',
      parentId: 'fld_course',
      title: '线性代数',
      sortOrder: 0,
      isExpanded: true,
      isFavorite: false,
      createdAt: now,
      updatedAt: now,
    });
    host.ctx.vfsRepo.folders.createFolder(db, {
      id: 'fld_empty',
      title: '待整理空目录',
      sortOrder: 1,
      isExpanded: false,
      isFavorite: false,
      createdAt: now,
      updatedAt: now,
    });

    const created = noteRepository.createNoteInFolder(
      { title: '行列式展开', content: '拉普拉斯展开定理', tags: ['线代'], props: { course: '线性代数' } },
      'fld_la',
      db,
    );

    const exportPath = join(storage.locations.activeDir, 'vfs-folder-ssot.zip');
    const exported = await host.invoke<ExportResponse>('notes_export', {
      request: { output_path: exportPath, include_versions: true },
    });
    expect(exported.note_count).toBe(1);

    const zip = await JSZip.loadAsync(readFileSync(exportPath));
    const manifest = JSON.parse(await zip.file('manifest.json')!.async('string')) as {
      folders?: string[];
    };
    expect(manifest.folders).toEqual(expect.arrayContaining(['课程笔记', '课程笔记/线性代数', '待整理空目录']));
    const mdEntry = zip.file(`notes/课程笔记/线性代数/行列式展开_${created.id}.md`);
    expect(mdEntry).not.toBeNull();
    expect(await mdEntry!.async('string')).toContain('folder: 课程笔记/线性代数');
    const docJson = JSON.parse(await zip.file('_versions/notes/0.json')!.async('string')) as {
      id: string;
      folder_path?: string | null;
    };
    expect(docJson.id).toBe(created.id);
    expect(docJson.folder_path).toBe('课程笔记/线性代数');

    noteRepository.purgeNote(created.id, db);
    db.exec('DELETE FROM folder_items; DELETE FROM folders;');

    const imported = await host.invoke<ImportResponse>('notes_import', {
      request: { file_path: exportPath, conflict_strategy: 'overwrite' },
    });
    expect(imported.note_count).toBe(1);

    const restored = noteRepository.listNotes(null, 10, 0, db);
    expect(restored).toHaveLength(1);
    expect(restored[0]!.title).toBe('行列式展开');
    expect(restored[0]!.props).toEqual({ course: '线性代数' });
    const loc = noteRepository.getNoteLocation(restored[0]!.id, db);
    expect(loc?.folderPath).toBe('课程笔记/线性代数');
    const emptyFolderRow = db.get<{ title: string }>(
      "SELECT title FROM folders WHERE title='待整理空目录' AND deleted_at IS NULL",
    );
    expect(emptyFolderRow?.title).toBe('待整理空目录');
  }, 120000);

  it('imports external Obsidian Vault ZIP with root notes, Notion hex filenames, relative images, and ![[wikilink]] embeds', async () => {
    const db = storage.database('vfs');
    for (const existing of noteRepository.listNotes(null, 100, 0, db)) {
      noteRepository.purgeNote(existing.id, db);
    }
    db.exec('DELETE FROM folder_items; DELETE FROM folders;');

    const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const enc = (text: string) => new TextEncoder().encode(text);
    const vaultZip = buildZip([
      { name: '.obsidian/workspace.json', bytes: enc('{"main":{}}') },
      { name: '__MACOSX/._Index.md', bytes: enc('appledouble') },
      {
        name: 'Index.md',
        bytes: enc([
          '---',
          'tags: [moc, vault]',
          'course: CS101',
          '---',
          '总览入口 ![[Pasted image 2026.png|420]]，行内代码 `![[Pasted image 2026.png]]` 保持不变。',
        ].join('\n')),
      },
      {
        name: 'Notes/图论基础 a1b2c3d4e5f678901234567890abcdef.md',
        bytes: enc('# 图论基础\n\n见示意图 ![最短路](../assets/graph%20demo.png)\n'),
      },
      { name: 'Attachments/Pasted image 2026.png', bytes: pngBytes },
      { name: 'assets/graph demo.png', bytes: pngBytes },
    ]);

    const zipPath = join(storage.locations.activeDir, 'obsidian-vault.zip');
    writeFileSync(zipPath, vaultZip);

    const imported = await host.invoke<ImportResponse>('notes_import', {
      request: { file_path: zipPath, conflict_strategy: 'skip' },
    });
    expect(imported.note_count).toBe(2);
    expect(imported.attachment_count).toBe(2);

    const allNotes = noteRepository.listNotes(null, 20, 0, db);
    const indexNote = allNotes.find((n) => n.title === 'Index');
    const graphNote = allNotes.find((n) => n.title === '图论基础');
    expect(indexNote).toBeDefined();
    expect(graphNote).toBeDefined();

    expect(indexNote!.tags).toEqual(['moc', 'vault']);
    expect(indexNote!.props).toEqual({ course: 'CS101' });
    const indexBody = noteRepository.getNoteContent(indexNote!.id, db) ?? '';
    const embedMatch = indexBody.match(/!\[Pasted image 2026\]\((notes_assets\/[^)\r\n]+)\)/);
    expect(embedMatch).not.toBeNull();
    expect(indexBody).toContain('`![[Pasted image 2026.png]]`');
    expect(existsSync(join(storage.locations.activeDir, decodeURI(embedMatch![1]!)))).toBe(true);

    expect(noteRepository.getNoteLocation(graphNote!.id, db)?.folderPath).toBe('Notes');
    const graphBody = noteRepository.getNoteContent(graphNote!.id, db) ?? '';
    const relMatch = graphBody.match(/!\[最短路\]\((notes_assets\/[^)\r\n]+)\)/);
    expect(relMatch).not.toBeNull();
    expect(existsSync(join(storage.locations.activeDir, decodeURI(relMatch![1]!)))).toBe(true);
  }, 120000);
});
