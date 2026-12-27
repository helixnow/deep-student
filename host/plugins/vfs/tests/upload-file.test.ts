import fs from 'node:fs';
import cfb from 'cfb';
// boundary-allow cross-plugin-impl: exercise the desktop document parsing port with the real parser
import { DocumentParser } from '../../media/src/document-parser.ts';
// boundary-allow cross-plugin-impl: verify the media-side transcript write behind the document port
import { bindImportedSubtitle } from '../../media/src/media-commands.ts';
// boundary-allow cross-plugin-impl: exercise the shared media transcript command against real VFS imports
import { registerPortableMediaCommands } from '../../media/src/register-media-portable.ts';
import type { TranscriptView } from '../../media/api.ts';
import os from 'node:os';
import path from 'node:path';
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher, type Dispatcher } from 'undici';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestHost, type TestHost } from '../../../kernel/testing.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import { append, beginIn, STAGED_UPLOAD_MAX_BYTES, stagingDir } from '../../../platform/storage/staged-upload.ts';
import { createHttpService } from '../../../platform/http/index.ts';
import { createNodeFiles } from '../../../platform/files/index.ts';
import * as vfsReposApi from '../../vfs-repos/api.ts';
import plugin from '../index.ts';
import indexPlugin from '../../vfs-index/index.ts';
import pathsPlugin from '../../../platform/paths/index.ts';
// boundary-allow cross-plugin-impl: install real L10 notes plugin required by vfs
import notesPlugin from '../../notes/index.ts';
// boundary-allow cross-plugin-impl: install real L11 vfs-repos plugin; files/blobs are written only through it
import reposPlugin from '../../vfs-repos/index.ts';

interface FileResult {
  sourceId: string; resourceHash: string; isNew: boolean;
  file: { id: string; fileName: string; size: number; fileType: string; extractedText?: string };
  ocrStatus?: { performed: boolean; skipReason?: string; totalPages: number; allSuccess: boolean; message: string };
  indexStatus?: { queued: boolean; unitsCreated: number; message: string };
}
interface PaperResult {
  success: boolean; fileId: string | null; fileName: string | null; sizeBytes: number | null;
  pageCount: number | null; error: string | null;
}

// L11 0a3d703ad publishes attachmentProcessing together with mediaKind; both commands need it.
const ownerPublished = typeof (vfsReposApi as unknown as { mediaKind?: unknown }).mediaKind === 'function';
// 1x1 transparent PNG
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

describe.skipIf(!ownerPublished)('vfs_upload_file / vfs_download_paper (production entry)', { timeout: 60_000 }, () => {
  let root: string;
  let storage: ReturnType<typeof createStorageService>;
  let host: TestHost;
  const config = new Map<string, string>();
  const settings = new Map<string, string>();
  let previousDispatcher: Dispatcher;
  let mock: MockAgent;
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vfs-upload-file-'));
    storage = createStorageService({ baseDir: root, dataLocalDir: root });
    const report = await storage.migrations.runAll();
    expect(report.success, report.error ?? '').toBe(true);
    host = await createTestHost({ plugins: [pathsPlugin, notesPlugin, reposPlugin, indexPlugin, plugin], provide: {
      storage,
      files: createNodeFiles({ roots: [{ name: 'appData', path: root }] }),
      memoryConfig: { get: (key: string) => config.get(key) ?? null, set: (key: string, value: string) => { config.set(key, value); } },
      settings: { get: (key: string) => settings.get(key) ?? null },
      docs: {
        isPlainTextCodeExtension: (ext: string) => ['ts', 'py', 'rs'].includes(ext),
        extractTextFromBytes: (name: string, bytes: Uint8Array) => new DocumentParser().extractTextFromBytes(name, bytes),
        bindImportedSubtitle: (id: string, name: string, bytes: Uint8Array) => bindImportedSubtitle(host.ctx, id, name, bytes),
      },
      // 下载走 ctx.http；传输层用全局 fetch，undici MockAgent 才能拦截
      http: createHttpService({
        transport: (url, init) => fetch(url, {
          method: init.method,
          headers: init.headers,
          redirect: init.redirect,
          ...(init.signal ? { signal: init.signal } : {}),
        }),
      }),
    }, app: { dataDir: root } });
    registerPortableMediaCommands(host.ctx, {
      vfsDatabase: () => host.ctx.vfsDatabase,
      vfsRepo: () => host.ctx.vfsRepo,
      pdfService: () => host.ctx.vfsIndex.pdf,
    });
    previousDispatcher = getGlobalDispatcher();
    mock = new MockAgent();
    mock.disableNetConnect();
    setGlobalDispatcher(mock);
  }, 120_000);
  afterEach(() => { settings.clear(); });
  afterAll(async () => {
    setGlobalDispatcher(previousDispatcher);
    await mock?.close();
    await host?.dispose(); storage?.dispose(); fs.rmSync(root, { recursive: true, force: true });
  });
  const upload = (params: Record<string, unknown>) => host.invoke<FileResult>('vfs_upload_file', { params });
  const paper = (params: Record<string, unknown>) => host.invoke<PaperResult>('vfs_download_paper', { params });

  describe('external file synchronization', () => {
    const linkOriginal = async (body: string) => {
      const dir = fs.mkdtempSync(path.join(root, 'source-'));
      const file = path.join(dir, 'chapter.txt');
      fs.writeFileSync(file, body);
      const { sourceId: id } = await upload({
        name: 'chapter.txt', mimeType: 'text/plain', base64Content: Buffer.from(body).toString('base64'),
      });
      const db = host.ctx.vfsDatabase.getConnSafe();
      db.run('UPDATE files SET original_path = ?1 WHERE id = ?2', [file, id]);
      const save = (text: string, syncOriginalPath = true) =>
        host.invoke('vfs_update_file_content', { params: {
          fileId: id, base64Content: Buffer.from(text).toString('base64'), syncOriginalPath,
        } });
      return { id, dir, file, save, read: () => host.ctx.vfsRepo.files.getFile(db, id)?.extractedText };
    };

    it('atomically replaces an unchanged original only when requested', async () => {
      const { file, save, dir } = await linkOriginal('source chapter');
      const before = fs.statSync(file);
      await expect(save('saved chapter')).resolves.toMatchObject({ originalPathSynced: true });
      expect(fs.readFileSync(file, 'utf8')).toBe('saved chapter');
      expect(fs.statSync(file).ino).not.toBe(before.ino);
      await expect(save('private chapter', false)).resolves.toMatchObject({ originalPathSynced: false });
      expect(fs.readFileSync(file, 'utf8')).toBe('saved chapter');
      expect(fs.readdirSync(dir)).toEqual(['chapter.txt']);
    });

    it('preserves a same-size external edit made before the save, even with restored mtime', async () => {
      const { file, save, dir, read } = await linkOriginal('draft one');
      const before = fs.statSync(file);
      fs.writeFileSync(file, 'draft two');
      fs.utimesSync(file, before.atime, before.mtime);
      await expect(save('VFS draft')).resolves.toMatchObject({
        originalPathSynced: false, originalPathError: 'CONFLICT(vfs.file.original_changed)',
      });
      expect(read()).toBe('VFS draft');
      expect(fs.readFileSync(file, 'utf8')).toBe('draft two');
      expect(fs.readdirSync(dir)).toEqual(['chapter.txt']);
    });

    it.each(['external', 'VFS'])('rechecks the %s version after the temporary file is durable', async source => {
      const body = 'before ' + source;
      const { id, file, save, dir } = await linkOriginal(body);
      const open = fs.promises.open;
      let flushed = false;
      const hook = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
        const handle = await open(...args);
        if (path.dirname(String(args[0])) === dir && args[1] === 'wx') {
          const sync = handle.sync.bind(handle);
          vi.spyOn(handle, 'sync').mockImplementationOnce(async () => {
            await sync();
            flushed = true;
            if (source === 'external') fs.writeFileSync(file, 'another revision');
            else host.ctx.vfsDatabase.getConnSafe().run('UPDATE files SET original_path = NULL WHERE id = ?1', [id]);
          });
        }
        return handle;
      });
      try {
        await expect(save('after ' + source)).resolves.toMatchObject({
          originalPathSynced: false,
          originalPathError: source === 'external' ? 'CONFLICT(vfs.file.original_changed)' : 'CONFLICT(vfs.file.version)',
        });
        expect(flushed).toBe(true);
        expect(fs.readFileSync(file, 'utf8')).toBe(source === 'external' ? 'another revision' : body);
        expect(fs.readdirSync(dir)).toEqual(['chapter.txt']);
      } finally {
        hook.mockRestore();
      }
    });

    it.each(['replace', 'delete', 'edit'])('detects a concurrent %s during blob persistence', async action => {
      const body = 'local ' + action;
      const { file, dir, read, save } = await linkOriginal(body);
      const { blobs } = host.ctx.vfsRepo;
      const persist = blobs.persistBlob.bind(blobs);
      const hook = vi.spyOn(blobs, 'persistBlob').mockImplementationOnce(async (...args) => {
        const result = await persist(...args);
        if (action === 'delete') fs.unlinkSync(file);
        if (action === 'edit') fs.writeFileSync(file, 'other ' + action);
        if (action === 'replace') {
          fs.writeFileSync(file + '.new', body);
          fs.renameSync(file + '.new', file);
        }
        return result;
      });
      try {
        await expect(save('internal ' + action)).resolves.toMatchObject({
          originalPathSynced: false, originalPathError: 'CONFLICT(vfs.file.original_changed)',
        });
        expect(hook).toHaveBeenCalledOnce();
        expect(read()).toBe('internal ' + action);
        expect(fs.readdirSync(dir)).toEqual(action === 'delete' ? [] : ['chapter.txt']);
        if (action !== 'delete') expect(fs.readFileSync(file, 'utf8')).toBe(action === 'edit' ? 'other edit' : body);
      } finally {
        hook.mockRestore();
      }
    });
  });

  describe('shared updates and independent imports', () => {
    const folder = async (title: string, parentId?: string) =>
      (await host.invoke<{ id: string }>('dstu_folder_create', { title, parentId })).id;
    const text = (body: string, folderId?: string) => ({
      name: 'course.txt', folderId, mimeType: 'text/plain', base64Content: Buffer.from(body).toString('base64'),
    });
    const save = (fileId: string, body: string, sharedUpdateConfirmation?: string) =>
      host.invoke('vfs_update_file_content', { params: {
        fileId, base64Content: Buffer.from(body).toString('base64'), syncOriginalPath: false, ...(sharedUpdateConfirmation ? { sharedUpdateConfirmation } : {}),
      } });
    const challenge = async (id: string, body: string) => {
      const error = await save(id, body).then(() => 'unexpected update', String);
      expect(error).toMatch(/^VFS_SHARED_UPDATE_REQUIRED:[a-f0-9]{64}$/);
      return error.split(':')[1]!;
    };
    it('binds consent to the proposed bytes, file version and all current mounts', async () => {
      const a = await folder('shared A');
      const b = await folder('shared B');
      const c = await folder('shared C');
      const db = host.ctx.vfsDatabase.getConnSafe();
      const { files, folders } = host.ctx.vfsRepo;
      const { sourceId: id } = await upload(text('shared original', a));
      expect(await upload({ ...text('shared original', b), name: 'copy.txt' })).toMatchObject({ isNew: false, sourceId: id });
      const old = await challenge(id, 'revised');
      expect(files.getFile(db, id)?.extractedText).toBe('shared original');
      expect(folders.getFolderItemByItemId(db, 'file', id)?.folderId).toBe(a);
      await expect(save(id, 'changed request', old)).rejects.toContain('shared_update_changed');
      await upload(text('shared original', c));
      await expect(save(id, 'revised', old)).rejects.toContain('shared_update_changed');
      const token = await challenge(id, 'revised');
      await save(id, 'revised', token);
      expect(files.getFile(db, id)?.extractedText).toBe('revised');
      await expect(save(id, 'revised', token)).rejects.toContain('shared_update_changed');
    });
    it('asks before updating a descendant of a mounted folder', async () => {
      const root = await folder('shared folder');
      const a = await folder('nested', root);
      const b = await folder('mounted here');
      const db = host.ctx.vfsDatabase.getConnSafe();
      host.ctx.vfsRepo.studySpaces.addMount(db, {
        spaceId: 'folder:' + b, targetFolderId: b, itemId: root, itemType: 'folder',
      });
      const { sourceId: id } = await upload(text('shared via ancestor', a));
      await challenge(id, 'new chapter');
      expect(host.ctx.vfsRepo.files.getFile(db, id)?.extractedText).toBe('shared via ancestor');
    });
    it('rolls back an in-flight update if the file is shared during blob persistence', async () => {
      const a = await folder('race A');
      const b = await folder('race B');
      const { sourceId: id } = await upload(text('race original', a));
      const db = host.ctx.vfsDatabase.getConnSafe();
      const { files, blobs, studySpaces } = host.ctx.vfsRepo;
      const original = files.getFile(db, id)!;
      const persist = blobs.persistBlob.bind(blobs);
      const hook = vi.spyOn(blobs, 'persistBlob').mockImplementationOnce(async (...args) => {
        const path = await persist(...args);
        studySpaces.addMount(db, { spaceId: 'folder:' + b, targetFolderId: b, itemId: id, itemType: 'file' });
        return path;
      });
      try {
        await challenge(id, 'race replacement');
        expect(hook).toHaveBeenCalledOnce();
        expect(files.getFile(db, id)).toEqual(original);
        expect(db.pluck('SELECT ref_count FROM blobs WHERE hash = ?1', [original.blobHash!])).toBe(1);
      } finally {
        hook.mockRestore();
      }
    });
    it('uses separate file, resource and index identities while counting a single backing blob twice', async () => {
      const a = await folder('independent A');
      const b = await folder('independent B');
      const db = host.ctx.vfsDatabase.getConnSafe();
      const { files, studySpaces } = host.ctx.vfsRepo;
      const original = await upload(text('independent chapter', a));
      const copy = await upload({ ...text('independent chapter', b), name: 'student.txt', duplicateMode: 'independent' });
      expect(copy.isNew).toBe(true);
      expect(copy.sourceId).not.toBe(original.sourceId);
      expect(copy.file.fileName).toBe('student.txt');
      const src = files.getFile(db, original.sourceId)!;
      const dst = files.getFile(db, copy.sourceId)!;
      expect(dst.resourceId).not.toBe(src.resourceId);
      expect(db.pluck('SELECT COUNT(DISTINCT resource_id) FROM vfs_index_units WHERE resource_id IN (?1, ?2)',
        [src.resourceId!, dst.resourceId!])).toBe(2);
      expect(dst.originalPath).toBeUndefined();
      expect(dst.blobHash).toBe(src.blobHash);
      expect(dst.sha256).toBe(copy.resourceHash);
      const refs = () => db.pluck('SELECT ref_count FROM blobs WHERE hash = ?1', [src.blobHash!]);
      expect(refs()).toBe(2);
      expect(studySpaces.listMounts(db, { targetFolderId: b })).toHaveLength(0);
      await save(dst.id, 'student changes');
      expect(refs()).toBe(1);
      expect(files.getFile(db, src.id)?.extractedText).toBe('independent chapter');
      expect(files.getFile(db, dst.id)?.extractedText).toBe('student changes');
      expect((await upload(text('student changes', a))).sourceId).not.toBe(dst.id);
      await save(src.id, 'teacher changes');
      expect(files.getFile(db, dst.id)?.extractedText).toBe('student changes');
    });
    it('uses the same import modes in Finder, including renamed files and staged data', async () => {
      const a = await folder('Finder A');
      const b = await folder('Finder B');
      const db = host.ctx.vfsDatabase.getConnSafe();
      const data = Buffer.from('finder course');
      const create = (folderId: string, mode?: string) => {
        const stagedUploadId = beginIn(stagingDir(root), 'finder.txt', data.length, STAGED_UPLOAD_MAX_BYTES);
        append(stagedUploadId, 0, data);
        return host.invoke<{ id: string; metadata: Record<string, unknown> }>('dstu_create', { path: '/', options: {
          type: 'file', name: folderId + '.txt', stagedUploadId,
          metadata: { mimeType: 'text/plain', folderId, duplicateMode: mode },
        } });
      };
      const { id } = await create(a);
      const result = await create(b);
      expect(result.id).toBe(id);
      expect(result.metadata.sharedImport).toBe(true);
      expect(host.ctx.vfsRepo.folders.getFolderItemByItemId(db, 'file', id)?.folderId).toBe(a);
      expect(host.ctx.vfsRepo.studySpaces.listMounts(db, { targetFolderId: b, itemId: id })).toHaveLength(1);
      const independent = await create(b, 'independent');
      expect(independent.id).not.toBe(id);
      await expect(create(b, 'unknown')).rejects.toContain('duplicateMode');
      await challenge(id, 'finder shared');
      await save(independent.id, 'finder independent');
    });
  });

  it('rejects bad base64 and unsupported types with the Rust messages (handlers.rs:2151-2170)', async () => {
    await expect(upload({ name: 'a.txt', mimeType: 'text/plain', base64Content: '***' }))
      .rejects.toContain('Base64 decode failed');
    await expect(upload({ name: 'a.exe', mimeType: 'application/x-msdownload', base64Content: 'AAAA' }))
      .rejects.toBe("Invalid argument 'mime_type': UNSUPPORTED_FILE_TYPE: 不支持的文件类型 .exe (文件: a.exe, MIME: application/x-msdownload)");
  });

  it('extracts timestamped SRT and binds it when a matching sibling MP3 is uploaded', async () => {
    const { id: folderId } = await host.invoke<{ id: string }>('dstu_folder_create', { title: 'Lecture files' });
    const subtitle = await upload({ folderId, name: 'Oxford_同步字幕.srt', mimeType: 'text/plain',
      base64Content: Buffer.from('1\n00:00:03,000 --> 00:00:05,000\nReview the proof.\n').toString('base64') });
    expect(subtitle.file.extractedText).toBe('[00:03] Review the proof.');
    const audio = await upload({ folderId, name: 'Oxford_真人口语.mp3', mimeType: 'audio/mpeg',
      base64Content: Buffer.from('ID3 recording for subtitle matching').toString('base64') });
    const segments = host.ctx.vfsRepo.mediaTranscripts.listSegments(host.ctx.vfsDatabase.getConnSafe(), audio.sourceId);
    expect(segments).toEqual([expect.objectContaining({
      startMs: 3000, endMs: 5000, text: 'Review the proof.', source: 'import',
    })]);
    expect(host.ctx.vfsRepo.files.getFile(host.ctx.vfsDatabase.getConnSafe(), audio.sourceId)?.extractedText)
      .toBe('[00:03] Review the proof.');
  });

  it('backfills and binds a same-hash SRT imported before a sibling audio file', async () => {
    const { id: oldFolder } = await host.invoke<{ id: string }>('dstu_folder_create', { title: 'Old lessons' });
    const { id: folderId } = await host.invoke<{ id: string }>('dstu_folder_create', { title: 'Current lessons' });
    const params = { name: 'foo_同步字幕.srt', mimeType: 'text/plain',
      base64Content: Buffer.from('1\n00:00:12,000 --> 00:00:14,000\nDiscuss the example.\n').toString('base64') };
    const fresh = await upload({ ...params, folderId: oldFolder });
    expect(fresh.file.extractedText).toBe('[00:12] Discuss the example.');
    const db = host.ctx.vfsDatabase.getConnSafe();
    db.run('UPDATE files SET extracted_text = NULL WHERE id = ?1', [fresh.sourceId]);
    const audio = await upload({ folderId, name: 'foo_真人口语.mp3', mimeType: 'audio/mpeg',
      base64Content: Buffer.from('ID3 second lecture for subtitle matching').toString('base64') });
    const reused = await upload({ ...params, folderId });
    expect(reused).toMatchObject({ isNew: false, sourceId: fresh.sourceId,
      file: { extractedText: '[00:12] Discuss the example.' } });
    expect(host.ctx.vfsRepo.mediaTranscripts.listSegments(db, audio.sourceId)).toEqual([
      expect.objectContaining({ startMs: 12000, endMs: 14000, text: 'Discuss the example.', source: 'import' }),
    ]);
  });

  it.each(['canonical folder', 'destination mount'])('binds a re-imported subtitle to media in its %s', async (location) => {
    const { id: canonical } = await host.invoke<{ id: string }>('dstu_folder_create', { title: `Subtitles for ${location}` });
    const { id: destination } = await host.invoke<{ id: string }>('dstu_folder_create', { title: `Shared ${location}` });
    const { id: recordings } = await host.invoke<{ id: string }>('dstu_folder_create', { title: `Recordings for ${location}` });
    const subtitleParams = { name: 'Lecture_同步字幕.srt', mimeType: 'text/plain',
      base64Content: Buffer.from(`1\n00:00:07,000 --> 00:00:09,000\nTiming from ${location}.\n`).toString('base64') };
    const mediaParams = { name: 'Lecture_真人口语.mp3', mimeType: 'audio/mpeg',
      base64Content: Buffer.from(`ID3 audio for ${location}`).toString('base64') };
    const subtitle = await upload({ ...subtitleParams, folderId: canonical });
    const audio = await upload({ ...mediaParams, folderId: recordings });
    const db = host.ctx.vfsDatabase.getConnSafe();
    const { folders, studySpaces, mediaTranscripts } = host.ctx.vfsRepo;
    if (location === 'canonical folder') {
      folders.moveItemToFolder(db, 'file', audio.sourceId, canonical);
    } else {
      expect(await upload({ ...mediaParams, folderId: destination })).toMatchObject({ isNew: false, sourceId: audio.sourceId });
      expect(studySpaces.listMounts(db, { itemId: audio.sourceId, targetFolderId: destination })).toHaveLength(1);
    }
    expect(mediaTranscripts.listSegments(db, audio.sourceId)).toEqual([]);
    expect(await upload({ ...subtitleParams, folderId: destination })).toMatchObject({ isNew: false, sourceId: subtitle.sourceId });
    expect(studySpaces.listMounts(db, { itemId: subtitle.sourceId, targetFolderId: destination })).toHaveLength(1);
    expect(mediaTranscripts.listSegments(db, audio.sourceId)).toEqual([expect.objectContaining({
      startMs: 7000, endMs: 9000, text: `Timing from ${location}.`, source: 'import',
    })]);
  });

  it('binds a previously imported VTT on media open when both files share a mount folder', async () => {
    const { id: recordings } = await host.invoke<{ id: string }>('dstu_folder_create', { title: 'Legacy recordings' });
    const { id: captions } = await host.invoke<{ id: string }>('dstu_folder_create', { title: 'Legacy captions' });
    const { id: shared } = await host.invoke<{ id: string }>('dstu_folder_create', { title: 'Legacy shared files' });
    const audio = await upload({ folderId: recordings, name: 'Legacy.mp4', mimeType: 'video/mp4',
      base64Content: Buffer.from('Previously imported video').toString('base64') });
    const subtitle = await upload({ folderId: captions, name: 'Legacy.vtt', mimeType: 'text/vtt',
      base64Content: Buffer.from('WEBVTT\n\n00:00:02.000 --> 00:00:04.500\nA caption for the video.\n').toString('base64') });
    const db = host.ctx.vfsDatabase.getConnSafe();
    const { studySpaces, mediaTranscripts } = host.ctx.vfsRepo;
    for (const itemId of [audio.sourceId, subtitle.sourceId]) {
      studySpaces.addMount(db, { spaceId: `folder:${shared}`, targetFolderId: shared, itemType: 'file', itemId });
    }
    expect(mediaTranscripts.listSegments(db, audio.sourceId)).toEqual([]);
    const open = () => host.invoke<TranscriptView>('media_transcript_get', { resourceId: audio.sourceId });
    const [view, concurrent] = await Promise.all([open(), open()]);
    expect(view).toMatchObject({ status: 'completed', segments: [expect.objectContaining({
      startMs: 2000, endMs: 4500, text: 'A caption for the video.',
    })] });
    expect(concurrent).toEqual(view);
    expect(await open()).toEqual(view);
    expect(mediaTranscripts.listSegments(db, audio.sourceId)).toHaveLength(1);
  });

  it('extracts a legacy Word document through vfs_upload_file', async () => {
    const word = Buffer.alloc(1024);
    word.writeUInt16LE(0xa5ec, 0);
    word.writeUInt16LE(0x00c1, 2);
    word.writeUInt16LE(14, 32);
    word.writeUInt16LE(22, 62);
    word.writeUInt32LE(5, 76);
    word.writeUInt16LE(93, 152);
    word.writeUInt32LE(21, 422);
    word.write('Proof', 900, 'latin1');
    const table = Buffer.alloc(21);
    table[0] = 2;
    table.writeUInt32LE(16, 1);
    table.writeUInt32LE(5, 9);
    table.writeUInt32LE(0x40000000 + 900 * 2, 15);
    const compound = cfb.utils.cfb_new();
    cfb.utils.cfb_add(compound, 'WordDocument', word);
    cfb.utils.cfb_add(compound, '0Table', table);
    const content = Buffer.from(cfb.write(compound, { type: 'array' }) as Uint8Array).toString('base64');
    const result = await upload({ name: 'proof.doc', mimeType: 'application/msword', base64Content: content });
    expect(result.file.extractedText).toBe('Proof');
  });

  it('accepts .xmind and .vtt uploads and stores blobs with their real extensions', async () => {
    const conn = host.ctx.vfsDatabase.getConnSafe();

    const xmindBytes = Buffer.from('PK\x03\x04minimal-xmind-workbook-bytes', 'latin1');
    const xmind = await upload({
      name: 'mindmap-multisheet.xmind',
      mimeType: 'application/vnd.xmind.workbook',
      base64Content: xmindBytes.toString('base64'),
    });
    expect(xmind.isNew).toBe(true);
    expect(xmind.file.fileName).toBe('mindmap-multisheet.xmind');
    expect(xmind.file.fileType).toBe('document');
    const xmindRel = conn.pluck<string | null>('SELECT relative_path FROM blobs WHERE hash = ?1', [xmind.resourceHash]);
    expect(xmindRel?.endsWith('.xmind')).toBe(true);

    const xmindOctetBytes = Buffer.from('PK\x03\x04xmind-octet-stream-bytes', 'latin1');
    const xmindOctet = await upload({
      name: 'outline.xmind',
      mimeType: 'application/octet-stream',
      base64Content: xmindOctetBytes.toString('base64'),
    });
    expect(xmindOctet.isNew).toBe(true);
    expect(xmindOctet.file.fileName).toBe('outline.xmind');

    const vttBody = 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nWelcome to deep study.\n';
    const vtt = await upload({
      name: 'lecture-subtitles.vtt',
      mimeType: 'text/vtt',
      base64Content: Buffer.from(vttBody, 'utf8').toString('base64'),
    });
    expect(vtt.isNew).toBe(true);
    expect(vtt.file.fileName).toBe('lecture-subtitles.vtt');
    expect(vtt.file.fileType).toBe('document');
    const vttRel = conn.pluck<string | null>('SELECT relative_path FROM blobs WHERE hash = ?1', [vtt.resourceHash]);
    expect(vttRel?.endsWith('.vtt')).toBe(true);
    expect(fs.readFileSync(path.join(host.ctx.vfsDatabase.blobsDir(), vttRel!)).toString('utf8')).toBe(vttBody);
  });

  it('creates a file with index status, then reuses it by sha256 without statuses (handlers.rs:2197-2252)', async () => {
    const base64Content = Buffer.from('vfs upload file body').toString('base64');
    const first = await upload({ name: 'n.txt', mimeType: 'text/plain', base64Content });
    expect(first.isNew).toBe(true);
    expect(first.sourceId).toBe(first.file.id);
    expect(first.file.fileType).toBe('document');
    expect(first.ocrStatus).toBeUndefined();
    expect(first.indexStatus?.message).toMatch(/^(已加入索引队列|索引失败，已加入后台重试队列: )/);
    expect(config.get('attachment_root_folder_id')).toBeTruthy();
    // Small non-image uploads keep their bytes: a real blob row/path now backs
    // the file (previously an empty inline row dropped the payload).
    const conn = host.ctx.vfsDatabase.getConnSafe();
    const blobHash = conn.pluck<string | null>('SELECT blob_hash FROM files WHERE id = ?1', [first.sourceId]);
    expect(blobHash).toBe(first.resourceHash);
    const relativePath = conn.pluck<string | null>('SELECT relative_path FROM blobs WHERE hash = ?1', [blobHash!]);
    expect(relativePath).toBeTruthy();
    expect(relativePath!.endsWith('.txt')).toBe(true);
    expect(fs.readFileSync(path.join(host.ctx.vfsDatabase.blobsDir(), relativePath!)).toString('utf8'))
      .toBe('vfs upload file body');
    const second = await upload({ name: 'n.txt', mimeType: 'text/plain', base64Content });
    expect(second).toMatchObject({ isNew: false, sourceId: first.sourceId });
    expect(second.ocrStatus).toBeUndefined();
    expect(second.indexStatus).toBeUndefined();
  });

  it('schedules image OCR for library files with a generic binary type', async () => {
    const result = await upload({
      name: 'scan.PNG', mimeType: 'binary/octet-stream',
      base64Content: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    });
    expect(result.file).toMatchObject({ fileType: 'image', mimeType: 'image/png' });
    expect(result.ocrStatus?.performed).toBe(false);
  });

  it.each(['vfs_upload_file', 'vfs_upload_attachment'])(
    'repairs the original generic PNG row on %s and leaves cancelled OCR paused', async command => {
      const db = host.ctx.vfsDatabase.getConnSafe();
      const params = {
        name: 'legacy.PNG', mimeType: 'application/octet-stream',
        base64Content: Buffer.concat([Buffer.from(PNG, 'base64'), Buffer.from(command)]).toString('base64'),
      };
      const invoke = () => command === 'vfs_upload_file' ? upload(params)
        : host.invoke('vfs_upload_attachment', { params: { ...params, attachmentType: 'image' } });
      const start = vi.spyOn(host.ctx.vfsIndex.pdf, 'startPipeline').mockResolvedValue(undefined);
      try {
        const original = await upload({ ...params, mimeType: 'text/plain' });
        // A specific stored MIME takes precedence over a later filename hint.
        expect((await upload(params)).file).toMatchObject({ fileType: 'document', mimeType: 'text/plain' });
        expect(start).not.toHaveBeenCalled();
        db.run("UPDATE files SET mime_type = 'application/octet-stream' WHERE id = ?1", [original.sourceId]);
        const result = await invoke();
        expect(result).toMatchObject({
          isNew: false, sourceId: original.sourceId,
          ...(command === 'vfs_upload_file'
            ? { file: { fileType: 'image', mimeType: 'image/png' } }
            : { attachment: { type: 'image', mimeType: 'image/png' } }),
        });
        expect(host.ctx.vfsRepo.files.getFile(db, original.sourceId)).toMatchObject({
          fileType: 'image', mimeType: 'image/png', sha256: original.resourceHash,
        });
        expect(start).toHaveBeenCalledExactlyOnceWith(original.sourceId, 'image_compression');
        start.mockClear();
        db.run("UPDATE files SET processing_status = 'cancelled', processing_progress = ?1 WHERE id = ?2",
          [JSON.stringify({ stage: 'image_compression', percent: 5, readyModes: [] }), original.sourceId]);
        await invoke();
        expect(start).not.toHaveBeenCalled();
        expect(host.ctx.vfsIndex.pdf.getStatus(original.sourceId)?.stage).toBe('cancelled');
      } finally {
        start.mockRestore();
      }
    },
  );

  it('keeps indexed OCR on reattachment and on restoration of a paused mixed PDF', async () => {
    const params = {
      name: 'restored-scan.pdf', mimeType: 'application/pdf',
      base64Content: Buffer.from('%PDF-1.4\nrestored-scan').toString('base64'),
    };
    const processing = host.ctx.vfsRepo.attachmentProcessing!;
    const check = vi.spyOn(processing, 'checkPdfEncryption').mockImplementation(() => {});
    const render = vi.spyOn(processing, 'renderPdf').mockResolvedValue({
      pageCount: 3, extractedText: '\fmiddle\f', previewJson: null,
    });
    const start = vi.spyOn(host.ctx.vfsIndex.pdf, 'startPipeline').mockResolvedValue(undefined);
    try {
      const { sourceId } = await upload(params);
      const db = host.ctx.vfsDatabase.getConnSafe();
      const { files, embeddingUnits } = host.ctx.vfsRepo;
      const resourceId = files.getFile(db, sourceId)!.resourceId!;
      db.run("UPDATE files SET ocr_pages_json = ?1, processing_status = 'cancelled', processing_progress = ?2 WHERE id = ?3",
        [JSON.stringify(['cover', null, 'back']), JSON.stringify({ stage: 'cancelled', percent: 80, readyModes: ['text', 'ocr'] }), sourceId]);
      await host.ctx.vfsUnitBuilder.syncResourceUnitsForResourceAsync!(resourceId);
      const pages = () => embeddingUnits.getByResource(db, resourceId).map(unit => unit.textContent);
      expect(pages()).toEqual(['cover', 'middle', 'back']);
      start.mockClear();
      await expect(host.invoke('vfs_upload_attachment', { params })).resolves.toMatchObject({ sourceId, isNew: false });
      expect(pages()).toEqual(['cover', 'middle', 'back']);
      files.deleteFile(db, sourceId);
      await expect(upload(params)).resolves.toMatchObject({ sourceId, isNew: false });
      expect(pages()).toEqual(['cover', 'middle', 'back']);
      expect(start).not.toHaveBeenCalled();
    } finally {
      start.mockRestore();
      render.mockRestore();
      check.mockRestore();
    }
  });

  it.each(['vfs_upload_file', 'vfs_upload_attachment'])(
    'repairs missing mixed PDF units through %s without resuming paused tasks or rebuilding a complete index',
    async command => {
      const params = {
        name: command + '.pdf', mimeType: 'application/pdf',
        base64Content: Buffer.from('%PDF-1.4\n' + command).toString('base64'),
      };
      const processing = host.ctx.vfsRepo.attachmentProcessing!;
      const check = vi.spyOn(processing, 'checkPdfEncryption').mockImplementation(() => {});
      const render = vi.spyOn(processing, 'renderPdf').mockResolvedValue({
        pageCount: 3, extractedText: 'first\f\flast', previewJson: null,
      });
      const start = vi.spyOn(host.ctx.vfsIndex.pdf, 'startPipeline').mockResolvedValue(undefined);
      const builder = host.ctx.vfsUnitBuilder as Required<typeof host.ctx.vfsUnitBuilder>;
      const sync = vi.spyOn(builder, 'syncResourceUnitsForResourceAsync');
      try {
        const { sourceId } = await upload(params);
        const db = host.ctx.vfsDatabase.getConnSafe();
        const { files, embeddingUnits, indexStates } = host.ctx.vfsRepo;
        const id = files.getFile(db, sourceId)!.resourceId!;
        db.run("UPDATE files SET ocr_pages_json = ?1, processing_status = 'cancelled', processing_progress = ?2 WHERE id = ?3",
          [JSON.stringify([null, 'middle', null]), JSON.stringify({ stage: 'cancelled', percent: 80, readyModes: ['text', 'ocr'] }), sourceId]);
        const moveUnits = (from: number, through: number) => {
          const other = id + '_' + from + '_' + through;
          db.run("INSERT INTO resources (id, hash, type, storage_mode, created_at, updated_at) VALUES (?1, ?1, 'file', 'external', 1, 1)", [other]);
          db.run('UPDATE vfs_index_units SET resource_id=?1 WHERE resource_id=?2 AND unit_index BETWEEN ?3 AND ?4',
            [other, id, from, through]);
        };
        const reuse = () => host.invoke(command, { params: { ...params, name: 'copy.pdf' } });
        const pages = () => embeddingUnits.getByResource(db, id).map(unit => unit.textContent);
        start.mockClear();
        sync.mockClear();
        moveUnits(1, 1);
        expect(pages()).toEqual(['first', 'last']);
        db.run('UPDATE files SET page_count = 1, preview_json = ?1 WHERE id = ?2',
          [JSON.stringify({ totalPages: 3, pages: [] }), sourceId]);
        await expect(reuse()).resolves.toMatchObject({ sourceId, isNew: false });
        expect(pages()).toEqual(['first', 'middle', 'last']);
        await reuse();
        expect(sync).toHaveBeenCalledOnce();
        moveUnits(0, 2);
        await reuse();
        expect(pages()).toEqual(['first', 'middle', 'last']);
        expect(sync).toHaveBeenCalledTimes(2);
        db.run("UPDATE files SET extracted_text = 'whole document', ocr_pages_json = NULL WHERE id = ?1", [sourceId]);
        moveUnits(1, 2);
        await reuse();
        expect(sync).toHaveBeenCalledTimes(2);
        files.deleteFile(db, sourceId);
        indexStates.markDisabled(db, id);
        await reuse();
        expect(indexStates.getIndexState(db, id)?.state).toBe('disabled');
        expect(sync).toHaveBeenCalledTimes(2);
        expect(start).not.toHaveBeenCalled();
      } finally {
        sync.mockRestore();
        start.mockRestore();
        render.mockRestore();
        check.mockRestore();
      }
    },
  );

  it('normalizes explicit image MIME casing and whitespace before scheduling OCR', async () => {
    const start = vi.spyOn(host.ctx.vfsIndex.pdf, 'startPipeline').mockResolvedValueOnce(undefined);
    try {
      const result = await upload({
        name: 'mixed.PNG', mimeType: ' IMAGE/PNG ',
        base64Content: Buffer.concat([Buffer.from(PNG, 'base64'), Buffer.from('mixed')]).toString('base64'),
      });
      expect(result.file).toMatchObject({ fileType: 'image', mimeType: 'image/png' });
      expect(start).toHaveBeenCalledExactlyOnceWith(result.sourceId, 'image_compression');
    } finally {
      start.mockRestore();
    }
  });

  it('reports pending image OCR per ocr.* settings (handlers.rs:2546-2646)', async () => {
    const image = await upload({ name: 'p.png', mimeType: 'image/png', base64Content: PNG });
    expect(image.file.fileType).toBe('image');
    expect(image.ocrStatus).toEqual({ performed: false, successCount: 0, failedCount: 0, blobMissingCount: 0,
      totalPages: 0, allSuccess: false, message: '图片 OCR 将由 Pipeline 处理' });
    settings.set('ocr.images', 'FALSE');
    const other = Buffer.from(PNG, 'base64');
    other.writeUInt8(other.readUInt8(other.length - 1) ^ 1, other.length - 1); // different sha256, same type
    const noOcr = await upload({ name: 'q.png', mimeType: 'image/png', base64Content: other.toString('base64') });
    expect(noOcr.ocrStatus).toBeUndefined();
  });

  it.each([
    { name: 'han', text: '汉字'.repeat(20), pending: true },
    { name: 'mixed', text: 'Ab汉'.repeat(33), pending: true },
    { name: 'at-limit', text: 'Ab汉'.repeat(33) + 'Z', pending: false },
    { name: 'astral', text: '𠀀'.repeat(50), pending: true },
    { name: 'separators', text: 'A'.repeat(49) + '\f\f' + 'B'.repeat(49), pending: true },
    { name: 'trim', text: '  hello  ', threshold: '6', pending: true },
    { name: 'zero', text: null, threshold: '0', pending: false },
    { name: 'u64', text: 'A'.repeat(109), threshold: '18446744073709551615', pending: true },
    { name: 'overflow', text: 'A'.repeat(109), threshold: '18446744073709551616', pending: false },
    { name: 'empty', text: null, pending: false },
    { name: 'broken', text: null, pending: false },
  ])('reports initial PDF OCR work for $name using the pipeline text threshold', async ({ name, text, threshold, pending }) => {
    if (threshold) settings.set('ocr.pdf_text_threshold', threshold);
    const pages = name === 'empty' ? [] : [
      { pageIndex: 0, width: 100, height: 100, blobHash: 'page', mimeType: 'image/png' },
    ];
    const render = vi.spyOn(host.ctx.vfsRepo.attachmentProcessing!, 'renderPdf').mockResolvedValueOnce({
      pageCount: pages.length,
      extractedText: text,
      previewJson: name === 'broken' ? null : {
        pages, totalPages: pages.length, renderDpi: 150, renderedAt: '2026-01-01T00:00:00Z',
      },
    });
    const start = vi.spyOn(host.ctx.vfsIndex.pdf, 'startPipeline').mockResolvedValueOnce(undefined);
    try {
      const result = await upload({ name: name + '.pdf', mimeType: 'application/pdf',
        base64Content: Buffer.from('%PDF-1.4\n' + name).toString('base64') });
      expect(start).toHaveBeenCalledExactlyOnceWith(result.sourceId, 'ocr_processing');
      expect(Boolean(result.ocrStatus)).toBe(pending);
      if (pending) expect(result.ocrStatus).toMatchObject({ performed: false, totalPages: 1 });
    } finally {
      start.mockRestore();
      render.mockRestore();
    }
  });

  it('enforces https, HTTP status and the %PDF signature (handlers.rs:7353-7401)', async () => {
    await expect(paper({ url: 'http://example.org/a.pdf', title: 't' })).rejects.toBe('Only HTTPS URLs are allowed');
    const pool = mock.get('https://papers.test');
    pool.intercept({ path: '/missing.pdf', method: 'GET' }).reply(404, 'nope');
    await expect(paper({ url: 'https://papers.test/missing.pdf', title: 't' })).rejects.toBe('HTTP 404');
    pool.intercept({ path: '/html', method: 'GET' }).reply(200, '<html>');
    await expect(paper({ url: 'https://papers.test/html', title: 't' }))
      .rejects.toBe('Downloaded file is not a valid PDF');
  });

  it('downloads through redirects, sanitizes the title and dedupes by sha256 (handlers.rs:7403-7586)', async () => {
    const pdf = Buffer.from('%PDF-1.4\n% minimal body for signature check\n%%EOF\n');
    const pool = mock.get('https://papers.test');
    pool.intercept({ path: '/r', method: 'GET', headers: { 'user-agent': 'DeepStudent/1.0 (Academic Paper Save)' } })
      .reply(302, '', { headers: { location: 'https://papers.test/p.pdf' } });
    pool.intercept({ path: '/p.pdf', method: 'GET' }).reply(200, pdf);
    const saved = await paper({ url: 'https://papers.test/r', title: 'A/B: c?' });
    expect(saved).toMatchObject({ success: true, fileName: 'A_B_ c_.pdf', sizeBytes: pdf.length, error: null });
    expect(saved.fileId).toMatch(/^file_/);
    pool.intercept({ path: '/p.pdf', method: 'GET' }).reply(200, pdf);
    const again = await paper({ url: 'https://papers.test/p.pdf', title: 'x.PDF' });
    // reuse branch: fileName None, page_count from the existing row
    expect(again).toMatchObject({ success: true, fileId: saved.fileId, fileName: null, sizeBytes: pdf.length, error: null });
  });

  it('PR-18-2: vfs_upload_file accepts stagedUploadId for documents and streaming media uploads', async () => {
    const dir = stagingDir(path.join(root, 'cache'));
    const txtBytes = Buffer.from('staged document upload content');
    const txtUploadId = beginIn(dir, 'staged-doc.txt', txtBytes.length, STAGED_UPLOAD_MAX_BYTES);
    append(txtUploadId, 0, new Uint8Array(txtBytes));

    const txtRes = await upload({
      name: 'staged-doc.txt',
      mimeType: 'text/plain',
      base64Content: '',
      stagedUploadId: txtUploadId,
    });
    expect(txtRes.isNew).toBe(true);
    expect(txtRes.file.size).toBe(txtBytes.length);

    const videoBytes = Buffer.from('00000018ftypmp4200000000mp42isom-staged-video-payload');
    const videoUploadId = beginIn(dir, 'lecture.mp4', videoBytes.length, STAGED_UPLOAD_MAX_BYTES);
    append(videoUploadId, 0, new Uint8Array(videoBytes));

    const videoRes = await upload({
      name: 'lecture.mp4',
      mimeType: 'video/mp4',
      base64Content: '',
      stagedUploadId: videoUploadId,
    });
    expect(videoRes.isNew).toBe(true);
    expect(videoRes.file.fileType).toBe('video');
    expect(videoRes.file.size).toBe(videoBytes.length);

    // Consumed staged upload must be disposed.
    await expect(upload({
      name: 'lecture.mp4',
      mimeType: 'video/mp4',
      base64Content: '',
      stagedUploadId: videoUploadId,
    })).rejects.toBeTruthy();
  });
});
