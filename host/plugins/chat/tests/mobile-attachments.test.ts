import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutoStageContextAttachmentsResult } from '../../../../contracts/ipc/generated/L04-chat-session.ts';
import { createTestHost, type TestHost } from '../../../kernel/testing.ts';
import { MobileLocalRuntime, mobileLocalRuntime, resetMobileLocalRuntime } from '../../../platform/files/mobile-local-runtime.ts';
import { createOpfsFiles, mobileRoots } from '../../../platform/files/opfs.ts';
import { createFakeOpfs } from '../../../platform/files/tests/__fixtures__/fake-opfs.ts';
import { writeZip } from '../../../platform/util/node.ts';
import { createMobileSessionRoots, safeSessionDir, sha256Hex } from '../../agent-workspace/portable.ts';
import mobileChat from '../mobile.ts';
import { extractZipIntoTempRoot, stageAndInspectAttachment } from '../src/attachment-stage.ts';
import { chatWorkspaceRuntime } from '../src/runtime-roots.ts';
import { createMobileVfsResolver } from '../src/mobile-vfs-resolver.ts';
import { newSession } from '../src/types.ts';
import { databaseFixture } from './database-fixture.ts';

const dataDir = '/deep-student';
const blob = dataDir + '/slots/slotA/blobs/lecture';
const original = new Uint8Array(2 * 65536 + 11);
original.set([11, 12, 13], 65535);
original[original.length - 1] = 37;

describe('mobile chat attachment staging', () => {
  let host: TestHost;
  let db: ReturnType<typeof databaseFixture>;
  let files: ReturnType<typeof createOpfsFiles>;
  let limits: { quotaBytes?: number };
  const sources = new Map<string, { name: string; mimeType: string; data?: string }>();
  const imageContent = vi.fn(() => '/9j/2Q==');
  const stage = (sessionId: string, ...ids: string[]) =>
    host.invoke<AutoStageContextAttachmentsResult>('chat_v2_stage_context_attachments', {
      sessionId, items: ids.map(sourceId => ({ resourceId: 'res_' + sourceId, sourceId, displayName: '' })),
    });

  beforeEach(async () => {
    db = databaseFixture();
    limits = {};
    files = createOpfsFiles({ root: createFakeOpfs(limits), roots: mobileRoots(dataDir) });
    await files.writeBytes(blob, original, { createParents: true });
    sources.set('lecture', { name: '讲义.pdf', mimeType: 'application/pdf' });
    sources.set('image', { name: '照片.png', mimeType: 'image/png', data: 'AQID' });
    imageContent.mockClear();
    const attachments = {
      getById: (_conn: unknown, id: string) => sources.has(id) ? { id, ...sources.get(id) } : null,
      getContentSource: (_conn: unknown, _dir: string, id: string) => {
        const data = sources.get(id)?.data;
        return data ? { kind: 'base64', data } : { kind: 'file', path: blob };
      },
      getInlineDataWithConn: () => null,
    };
    host = await createTestHost({
      app: { dataDir }, plugins: [mobileChat],
      provide: { storage: db.storage, files, vfsRepo: { attachments,
        files: { getContent: imageContent, getFile: () => ({ blobHash: 'png', compressedBlobHash: 'jpeg' }) },
        blobs: { getBlobPath: () => blob } },
        vfs: { version: 1, database: { getConnSafe: () => db.db, blobsDir: () => dataDir + '/slots/slotA/blobs' } } },
    });
  });

  afterEach(async () => {
    try {
      if (host) {
        await mobileLocalRuntime(host.ctx).flushPending();
        await host.dispose();
      }
    } finally {
      resetMobileLocalRuntime();
      sources.clear();
      db.dispose();
    }
  });

  it('stages an image and a cold-start OPFS file before any workspace is configured', async () => {
    const session = 'lecture/A';
    const result = await stage(session, 'image', 'lecture');
    expect(result.failures).toEqual([]);
    expect(result.attachments).toMatchObject([
      { rootId: 'temp', relativePath: 'attachments/照片.png', sizeBytes: 3, reused: false },
      { rootId: 'temp', relativePath: 'attachments/讲义.pdf', sizeBytes: original.length, reused: false },
    ]);
    const root = dataDir + '/chat_v2_temp/' + safeSessionDir(session);
    expect(await files.readBytes(root + '/attachments/照片.png')).toEqual(Uint8Array.of(1, 2, 3));
    expect(await files.readBytes(root + '/attachments/讲义.pdf')).toEqual(original);
    expect((await stage(session, 'lecture')).attachments[0]?.reused).toBe(true);
    expect((await stage('lecture_A', 'lecture')).attachments[0]?.reused).toBe(false);
  });

  it('uses OCR for text models on retry and the compressed JPEG MIME for multimodal models', async () => {
    db.db.exec(`CREATE TEMP TABLE resources (id TEXT, ocr_text TEXT);
      CREATE TEMP TABLE files (id TEXT, resource_id TEXT);
      INSERT INTO resources VALUES ('res_image', '识别文字');
      INSERT INTO files VALUES ('image', 'res_image');`);
    const resolver = createMobileVfsResolver(host.ctx);
    const ref = { type: 'image' as const, name: '照片.png', sourceId: 'image', resourceHash: 'hash' };
    const text = await resolver.resolveContextRefDataToContent({ refs: [ref] }, false);
    expect(text.textContents.join('')).toContain('识别文字');
    expect(text.imageBase64List).toEqual([]);
    const ocrOnly = await resolver.resolveVfsRefToContent({ ...ref, injectModes: { image: ['ocr'] } }, true);
    expect(ocrOnly.imageBase64List).toEqual([]);
    expect(imageContent).not.toHaveBeenCalled();
    expect(await resolver.resolveContextRefDataToBlocks({ refs: [ref] }, true)).toEqual([
      { type: 'image', mediaType: 'image/jpeg', base64: '/9j/2Q==' },
    ]);
  });

  it('does not inject cached file text when the linked resource is in the trash', async () => {
    db.db.exec(`CREATE TEMP TABLE resources (id TEXT, deleted_at TEXT);
      CREATE TEMP TABLE files (id TEXT, resource_id TEXT, extracted_text TEXT, deleted_at TEXT);
      INSERT INTO resources VALUES ('res_lecture', 'now');
      INSERT INTO files VALUES ('lecture', 'res_lecture', 'lecture text', NULL);`);
    const cached = { name: '讲义.pdf', mimeType: 'application/pdf', extractedText: 'lecture text' };
    sources.set('lecture', cached);
    const resolver = createMobileVfsResolver(host.ctx);
    const ref = { type: 'file' as const, name: cached.name, sourceId: 'lecture', resourceHash: 'hash' };
    const content = async () => (await resolver.resolveVfsRefToContent(ref, false)).textContents.join('');
    expect(await content()).toContain('[文件文本在移动端不可注入]');
    db.db.exec('UPDATE resources SET deleted_at=NULL');
    expect(await content()).toContain('lecture text');
  });

  it('hydrates once before reading earlier notes in a mixed image batch', async () => {
    db.db.exec(`CREATE TEMP TABLE notes (id TEXT, resource_id TEXT, title TEXT, deleted_at TEXT);
      CREATE TEMP TABLE resources (id TEXT, data TEXT, deleted_at TEXT);
      INSERT INTO notes VALUES ('note_a', 'res_a', '笔记', NULL);
      INSERT INTO resources VALUES ('res_a', '撤回的正文', NULL)`);
    const resolver = createMobileVfsResolver(host.ctx);
    const note = { type: 'note' as const, name: '笔记', sourceId: 'note_a', resourceHash: '' };
    const image = { type: 'image' as const, name: '照片.png', sourceId: 'image', resourceHash: '' };
    const excerpt = { ...note, type: 'retrieval' as const, snippet: '原有摘录' };
    const fs = mobileLocalRuntime(host.ctx).chat;
    const ready = fs.readyForAttachments!;
    const hydrate = vi.fn(async () => {
      await ready();
      db.db.exec("UPDATE notes SET deleted_at='now'");
    });
    fs.readyForAttachments = hydrate;
    try {
      const groups = await resolver.resolveContextRefDataToMembers({ refs: [note, image, excerpt, image] }, true);
      expect(hydrate).toHaveBeenCalledOnce();
      expect(groups).toMatchObject([[], [{ type: 'image' }], [{ text: expect.stringContaining('原有摘录') }], [{ type: 'image' }]]);
      db.db.exec('UPDATE notes SET deleted_at=NULL');
      expect((await resolver.resolveVfsRefToContent(note, false)).textContents.join('')).toContain('撤回的正文');
    } finally { fs.readyForAttachments = ready; }
  });

  it('rechecks earlier files after the last OPFS write and keeps independent failures in order', async () => {
    db.db.exec(`CREATE TEMP TABLE files (id TEXT, status TEXT);
      INSERT INTO files VALUES ('image', 'ready'), ('lecture', 'ready')`);
    const fs = mobileLocalRuntime(host.ctx).chat;
    const wait = fs.waitForWrite!;
    fs.waitForWrite = async path => {
      await wait(path);
      if (path.endsWith('讲义.pdf')) db.db.exec("UPDATE files SET status='deleted' WHERE id='image'");
    };
    try {
      const result = await stage('race', 'image', 'missing', 'lecture');
      expect(result.attachments).toMatchObject([{ sourceId: 'lecture' }]);
      expect(result.failures).toMatchObject([
        { sourceId: 'image', error: 'Attachment source not found in VFS: image' },
        { sourceId: 'missing', error: 'Attachment source not found in VFS: missing' },
      ]);
      expect(result.observedItems).toBe(3);
      expect(JSON.stringify(result)).not.toContain('照片.png');
    } finally { fs.waitForWrite = wait; }
    db.db.exec("UPDATE files SET status='ready'");
    expect((await stage('race', 'image', 'lecture')).attachments).toMatchObject([{ sourceId: 'image' }, { sourceId: 'lecture' }]);
  });

  it('keeps the original missing-source feedback if revalidation throws a private path', async () => {
    const fs = mobileLocalRuntime(host.ctx).chat;
    const wait = fs.waitForWrite!;
    const repo = host.ctx.vfsRepo.attachments;
    const lookup = repo.getById.bind(repo);
    let rechecking = false;
    const read = vi.spyOn(repo, 'getById').mockImplementation((conn, id, options) => {
      if (rechecking && id === 'image') throw new Error('/private/synthetic/db.sqlite');
      return lookup(conn, id, options);
    });
    fs.waitForWrite = async path => { await wait(path); rechecking = true; };
    try {
      const result = await stage('error', 'image', 'lecture');
      expect(result.failures).toMatchObject([{ sourceId: 'image', error: 'Attachment source not found in VFS: image' }]);
      expect(result.attachments).toMatchObject([{ sourceId: 'lecture' }]);
      expect(JSON.stringify(result)).not.toContain('/private/');
    } finally {
      fs.waitForWrite = wait;
      read.mockRestore();
    }
    expect((await stage('error', 'image')).failures).toEqual([]);
  });

  it('keeps cold-start errors private and permits a fresh attempt', async () => {
    const fs = mobileLocalRuntime(host.ctx).chat;
    const ready = fs.readyForAttachments;
    fs.readyForAttachments = async () => { throw new Error('/private/synthetic/index'); };
    try {
      await expect(stage('startup', 'image')).rejects.toBe('Could not prepare the attachment. Please retry.');
    } finally { fs.readyForAttachments = ready; }
    expect((await stage('startup', 'image')).failures).toEqual([]);
  });

  it('rebuilds the persisted manifest if an item disappears during its OPFS write', async () => {
    const ids = Array.from({ length: 64 }, (_, i) => `document_${i}`);
    ids.forEach((id, i) => sources.set(id, { name: id + '.txt', mimeType: 'text/plain', data: btoa(String(i)) }));
    const fs = mobileLocalRuntime(host.ctx).chat;
    const write = fs.writeText;
    const paths = new Set<string>();
    fs.writeText = async (path, text) => {
      paths.add(path);
      await write(path, text);
      sources.delete('image');
    };
    try {
      const result = await stage('manifest', 'image', ...ids);
      expect(result.failures).toMatchObject([{ sourceId: 'image', error: 'Attachment source not found in VFS: image' }]);
      expect(result.attachments.map(item => item.sourceId)).toEqual(ids);
      expect(result.corpusManifest?.manifest.totalCount).toBe(ids.length);
      expect(paths.size).toBe(1);
      const stored = await files.readText([...paths][0]!);
      expect(stored).not.toContain('照片.png');
      expect(JSON.parse(stored)).toEqual(result.corpusManifest?.manifest);
    } finally { fs.writeText = write; }
  });

  it('keeps import and cleanup scoped to one session, including read-only lookups', async () => {
    const runtime = mobileLocalRuntime(host.ctx);
    const roots = createMobileSessionRoots(runtime.chat);
    const temp = roots.sessionRoot(dataDir, 'one', 'temp', false);
    expect(runtime.chat.exists(temp.path)).toBe(false);
    const artifacts = chatWorkspaceRuntime().sessionRoot(dataDir, 'one', 'artifact', true);
    expect(artifacts.id).toBe('artifacts');
    expect(artifacts.path).toBe(dataDir + '/chat_v2_artifacts/' + safeSessionDir('one'));
    sources.set('chat', { name: 'chat.json', mimeType: 'application/json', data: 'e30=' });
    const first = await stage('one', 'chat');
    const second = await stage('two', 'chat');
    expect(first.failures).toEqual([]);
    expect(second.failures).toEqual([]);
    const relative = first.attachments[0]!.relativePath;
    const file = roots.resolveStagedFileInTempRoot(temp.path, relative);
    expect(file.size()).toBe(2);
    expect(new TextDecoder().decode(file.read())).toBe('{}');
    for (const path of ['../other', '..\\other', '/deep-student/other', 'attachments']) {
      expect(() => roots.resolveStagedFileInTempRoot(temp.path, path)).toThrow();
    }
    await chatWorkspaceRuntime().cleanupSessionRuntimeRoots(dataDir, 'one');
    expect(await files.exists(temp.path)).toBe(false);
    expect(await files.exists(artifacts.path)).toBe(false);
    expect(await files.exists(roots.sessionRoot(dataDir, 'two', 'temp', false).path + '/' + relative)).toBe(true);
  });

  it('reports failed OPFS writes per item and stages the failed source afresh on retry', async () => {
    limits.quotaBytes = 3;
    const result = await stage('quota', 'lecture', 'image');
    const temp = chatWorkspaceRuntime().sessionRoot(dataDir, 'quota', 'temp', false);
    const target = temp.path + '/attachments/讲义.pdf';
    expect(result.failures).toMatchObject([{ sourceId: 'lecture' }]);
    expect(JSON.parse(result.failures[0]!.error)).toMatchObject({ code: 'CAPACITY_EXCEEDED' });
    expect(result.attachments).toMatchObject([{ sourceId: 'image' }]);
    expect(await files.readBytes(temp.path + '/attachments/照片.png')).toEqual(Uint8Array.of(1, 2, 3));
    expect(await files.exists(target)).toBe(false);
    expect(mobileLocalRuntime(host.ctx).chat.exists(target)).toBe(false);
    limits.quotaBytes = undefined;
    expect((await stage('quota', 'lecture')).attachments).toMatchObject([{ reused: false, relativePath: 'attachments/讲义.pdf' }]);
    expect(await files.readBytes(target)).toEqual(original);
  });

  it('does not report a concurrent reuse as successful if the first write fails', async () => {
    const fs = mobileLocalRuntime(host.ctx).chat;
    await fs.readyForAttachments!();
    const temp = chatWorkspaceRuntime().sessionRoot(dataDir, 'same', 'temp', true);
    limits.quotaBytes = 1;
    const send = () => stageAndInspectAttachment(temp.path, 'same.txt', {
      name: 'same.txt', mimeType: 'text/plain', payload: { kind: 'bytes', data: Uint8Array.of(1, 2) },
    });
    const attempts = await Promise.allSettled([send(), send()]);
    expect(attempts).toMatchObject([
      { status: 'rejected', reason: { kind: 'StorageFull' } },
      { status: 'rejected', reason: { kind: 'StorageFull' } },
    ]);
    expect(fs.exists(temp.path + '/attachments/same.txt')).toBe(false);
  });

  it('can create new attachments without OPFS move and never truncates an existing target on that path', async () => {
    const storage = createOpfsFiles({ root: createFakeOpfs({ withoutFileMove: true }), roots: mobileRoots(dataDir) });
    const tree = new MobileLocalRuntime(dataDir, () => storage);
    const { vfsRepos, chat } = tree.views();
    const bytes = new Uint8Array(1024 * 1024 + 1);
    bytes[bytes.length - 1] = 9;
    await vfsRepos.writeDurableFile!(blob, bytes, sha256Hex(bytes));
    expect((await storage.stat(blob)).size).toBe(bytes.length);
    expect(tree.readBytes(blob).at(-1)).toBe(9);
    await expect(chat.writeText(blob, 'replacement')).rejects.toMatchObject({ kind: 'UnsupportedOnPlatform' });
    expect((await storage.readBytes(blob)).at(-1)).toBe(9);
    expect(tree.fileLen(blob)).toBe(bytes.length);
  });

  it('does not reinsert a stale snapshot when a session is removed during cold startup', async () => {
    const storage = createOpfsFiles({ root: createFakeOpfs(), roots: mobileRoots(dataDir) });
    const tree = new MobileLocalRuntime(dataDir, () => storage);
    const roots = createMobileSessionRoots(tree.views().chat);
    const temp = roots.sessionRoot(dataDir, 'loading', 'temp', false).path;
    const target = temp + '/attachments/old.txt';
    await storage.writeText(target, 'old', { createParents: true });
    storage.openLocalSnapshot = async path => {
      const bytes = await storage.readBytes(path);
      await roots.cleanupSessionRuntimeRoots(dataDir, 'loading');
      return { size: bytes.length, modifiedMs: 1, read: (start, end) => bytes.slice(start, end) };
    };
    await tree.startHydration();
    expect(await storage.exists(temp)).toBe(false);
    expect(tree.exists(temp)).toBe(false);
    expect(tree.exists(target)).toBe(false);
  });

  it('keeps the database session on failed cleanup and reports export errors before returning a summary', async () => {
    const sessionId = 'sess_io';
    host.ctx.chatSession.createSession(newSession(sessionId, 'general_chat'));
    const targetPath = dataDir + '/local/transcript.jsonl';
    await files.writeText(targetPath, 'old', { createParents: true });
    limits.quotaBytes = 3;
    await expect(host.invoke('chat_v2_export_session_jsonl', { sessionId, targetPath })).rejects.toContain('"code":"IO_ERROR"');
    expect(await files.readText(targetPath)).toBe('old');
    limits.quotaBytes = undefined;
    expect((await stage(sessionId, 'image')).failures).toEqual([]);
    const remove = files.rm;
    files.rm = async () => { throw new Error('OPFS unavailable'); };
    await expect(host.invoke('chat_v2_delete_session', { sessionId })).rejects.toContain('"code":"IO_ERROR"');
    expect(host.ctx.chatSession.getSession(sessionId)).not.toBeNull();
    files.rm = remove;
    expect((await stage(sessionId, 'image')).attachments[0]?.reused).toBe(true);
    await expect(host.invoke('chat_v2_delete_session', { sessionId })).resolves.toBeNull();
    expect(host.ctx.chatSession.getSession(sessionId)).toBeNull();
  });

  it('inspects and reads a ZIP without a desktop file service and preserves per-item failures', async () => {
    const zip = (name: string) => writeZip([{ name, data: 'review' }]).toString('base64');
    sources.set('safe', { name: 'lecture.zip', mimeType: 'application/zip', data: zip('notes/one.txt') });
    sources.set('bad', { name: 'invalid.zip', mimeType: 'application/zip', data: zip('..\\outside') });
    const result = await stage('zips', 'safe', 'bad', 'missing');
    expect(result.attachments).toHaveLength(1);
    expect(result.failures).toMatchObject([
      { sourceId: 'bad', error: expect.stringContaining('unsafe path') },
      { sourceId: 'missing', error: expect.stringContaining('not found in VFS') },
    ]);
    const temp = chatWorkspaceRuntime().sessionRoot(dataDir, 'zips', 'temp', false);
    const output = await extractZipIntoTempRoot(temp.path, result.attachments[0]!.relativePath, 'lesson');
    expect(output).toMatchObject({ fileCount: 1, totalUncompressedBytes: 6 });
    expect(await files.readText(temp.path + '/' + output.extract_dir + '/notes/one.txt')).toBe('review');
    expect(await files.exists(temp.path + '/attachments/invalid.zip')).toBe(false);
  });

  it('rejects a file used as a ZIP directory and waits for cleanup of the incomplete extraction', async () => {
    const data = writeZip([{ name: 'notes', data: 'file' }, { name: 'notes/one.txt', data: 'other' }]).toString('base64');
    sources.set('conflict', { name: 'conflict.zip', mimeType: 'application/zip', data });
    const result = await stage('zips', 'conflict');
    const temp = chatWorkspaceRuntime().sessionRoot(dataDir, 'zips', 'temp', false);
    await expect(extractZipIntoTempRoot(temp.path, result.attachments[0]!.relativePath, 'conflict'))
      .rejects.toThrow('Failed to create parent dir');
    expect(await files.exists(temp.path + '/extracted/conflict')).toBe(false);
    expect(mobileLocalRuntime(host.ctx).chat.exists(temp.path + '/extracted/conflict')).toBe(false);
  });

  it('propagates a write failure beyond the 200 entries shown in the ZIP manifest', async () => {
    const entries = Array.from({ length: 201 }, (_, i) => ({ name: i + '.txt', data: i === 200 ? 'xx' : 'x' }));
    sources.set('many', { name: 'many.zip', mimeType: 'application/zip', data: writeZip(entries).toString('base64') });
    const result = await stage('zips', 'many');
    const temp = chatWorkspaceRuntime().sessionRoot(dataDir, 'zips', 'temp', false);
    limits.quotaBytes = 1;
    await expect(extractZipIntoTempRoot(temp.path, result.attachments[0]!.relativePath, 'many'))
      .rejects.toMatchObject({ kind: 'StorageFull' });
    expect(await files.exists(temp.path + '/extracted/many')).toBe(false);
  });
});
