/**
 * 移动端 `dstu.media`（`mobile.ts`）装配与命令行为：
 * - 插件能装配（不触达 Node 专有模块，`original_path` / blob 路径无关）；
 * - 媒体库列表 / 进度 / 字幕视图走 `ctx.storage` + L11 仓储，与桌面同一实现；
 * - 链接条目封面在没有磁盘 blob 时是 `null`（不崩、不读文件）；
 * - 桌面独占命令返回 `UNSUPPORTED_ON_PLATFORM`，而不是 kernel 的 `not allowed by ACL`。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, assert, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { pdfium } from '../../../platform/native/pdfium/index.ts';
import { webPdf } from '../../../platform/native/pdfium/web.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import { createTestHost, type TestHost } from '../../../kernel/testing.ts';
import { UNSUPPORTED_ON_PLATFORM_PREFIX } from '../../../platform/errors/unsupported-on-platform.ts';
import type { VfsDatabase } from '../../vfs/api.ts';
import type { VfsReposService } from '../../vfs-repos/api.ts';
// boundary-allow cross-plugin-impl: install the VFS repository plugin from the real mobile profile in this integration test.
import mobileVfsRepos from '../../vfs-repos/mobile.ts';
import mobileCrypto from '../../../platform/crypto/mobile.ts';
import files from '../../../platform/files/index.ts';
import paths from '../../../platform/paths/index.ts';
import { appendMobileStagedUpload, beginMobileStagedUpload, resetMobileLocalRuntime } from '../../../platform/files/mobile-local-runtime.ts';
import type { Textbook } from '../../../../contracts/ipc/generated/L18-media-docs.ts';
import mobileMedia from '../mobile.ts';
import { epubFixture } from './helpers/epub-fixture.ts';

let template: string;
let root: string;
let storage: ReturnType<typeof createStorageService>;
let conn: DatabaseHandle;
let database: VfsDatabase;
let repos: VfsReposService;
let host: TestHost;

function settings(values = new Map<string, string>()) {
  return {
    get: (key: string) => values.get(key) ?? null,
    save: (key: string, value: string) => { values.set(key, value); },
  };
}

beforeAll(async () => {
  template = fs.mkdtempSync(path.join(os.tmpdir(), 'media-mobile-schema-'));
  const source = createStorageService({ baseDir: template, dataLocalDir: template });
  try {
    const report = await source.migrations.runAll();
    expect(report.success, report.error ?? '').toBe(true);
  } finally { source.dispose(); }
}, 120_000);
afterAll(() => fs.rmSync(template, { recursive: true, force: true }), 120_000);
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'media-mobile-'));
  fs.cpSync(template, root, { recursive: true });
  storage = createStorageService({ baseDir: root, dataLocalDir: root });
  conn = storage.database('vfs');
  database = {
    getConnSafe: () => conn,
    blobsDir: () => path.join(root, 'vfs_blobs'),
  } as unknown as VfsDatabase;
  host = await createTestHost({
    // Sibling plugins enforce the same service injection checks as the mobile host.
    plugins: [paths, files, mobileCrypto, mobileVfsRepos, mobileMedia],
    // 与发布版移动端一致（握手 `debug: false`）：占位命令抛的是字符串，各命令契约的 error schema
    // 既有 `string` 也有 `AppError`，debug 模式的结果校验会把它们改写成 contract violation。
    app: { debug: false, dataDir: root },
    provide: {
      storage,
      settings: settings(),
      vfsDatabase: database,
      secrets: { openStore: () => ({ getSecret: async () => null }) },
      notes: { repository: { getNoteContent: () => null } },
    },
  });
  repos = host.ctx.vfsRepo;
}, 60_000);
afterEach(async () => {
  await host?.dispose();
  resetMobileLocalRuntime();
  storage?.dispose();
  fs.rmSync(root, { recursive: true, force: true });
}, 60_000);

function insertMediaFile(id: string, name: string, mime: string, fileType = 'audio'): void {
  conn.run(
    `INSERT INTO files (id, sha256, file_name, size, mime_type, type, status, created_at, updated_at)
     VALUES (?1, ?2, ?3, 1000, ?4, ?5, 'active', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    [id, `sha_${id}`, name, mime, fileType],
  );
}

it('installs the mobile media plugin with its declared commands', async () => {
  const declared = new Set(mobileMedia.meta.commands ?? []);
  expect(mobileMedia.meta.platforms).toEqual(['mobile']);
  expect(declared.has('media_library_list')).toBe(true);
  expect(declared.has('media_bilibili_create')).toBe(true);
  expect(declared.has('office_document')).toBe(true);
  await expect(host.invoke('office_document', { request: { op: 'capabilities' } }))
    .resolves.toEqual({ native: false, convert: false });
  expect(mobileMedia.meta.provides).toContain('mediaTranscriber');
});

it('exposes the document service used for uploads and Bilibili guest status', async () => {
  const docs = host.ctx.get('docs');
  expect(docs).toBeDefined();
  if (!docs) throw new Error('Missing docs service');
  expect(docs.isPlainTextCodeExtension('py')).toBe(true);
  expect(docs.isPlainTextCodeExtension('wav')).toBe(false);
  await expect(docs.extractTextFromBytes('example.py', new TextEncoder().encode('print(42)'))).resolves.toBe('print(42)');
  await expect(host.invoke('media_bilibili_auth_status', {})).resolves.toMatchObject({ loggedIn: false });
});

it('checks protected, missing and damaged chapters on mobile before publishing EPUB text', async () => {
  const docs = host.ctx.get('docs')!;
  const parse = (bytes: Buffer) => docs.extractTextFromBytes('book.epub', bytes);
  await expect(parse(epubFixture({ protectedUri: '/OPS/text/Ch%202.xhtml' }))).rejects.toThrow(/加密/);
  await expect(parse(epubFixture({ chapter: null }))).rejects.toThrow(/Ch 2.xhtml/);
  const damaged = epubFixture();
  damaged[damaged.indexOf('Second chapter')] = 0x58;
  await expect(parse(damaged)).rejects.toThrow(/checksum/);
  await expect(parse(epubFixture({ protectedUri: 'OPS/font.otf', chapter: Buffer.from('\uFEFF<p>正文</p>', 'utf16le') })))
    .resolves.toBe('# Study guide\n\n正文');
});

it('lists the media library through the portable data path', async () => {
  await expect(host.invoke('media_library_list', {})).resolves.toEqual([]);
  insertMediaFile('file_a', 'talk.mp3', 'audio/mpeg');
  insertMediaFile('file_v', 'lecture.mp4', 'video/mp4', 'video');
  insertMediaFile('file_pdf', 'book.pdf', 'application/pdf', 'document');
  const items = await host.invoke('media_library_list', {}) as { id: string; kind: string; coverUrl: string | null }[];
  expect(items.map(item => item.id).sort()).toEqual(['file_a', 'file_v']);
  expect(items.every(item => item.coverUrl === null)).toBe(true);
});

it('persists playback progress and reads the transcript view', async () => {
  insertMediaFile('file_a', 'talk.mp3', 'audio/mpeg');
  const saved = await host.invoke('media_progress_set', {
    resourceId: 'file_a', positionMs: 12_000, durationMs: 60_000, watchedDeltaMs: 5_000, finished: false,
  }) as { lastPositionMs: number; watchedMs: number };
  expect(saved.lastPositionMs).toBe(12_000);
  await expect(host.invoke('media_progress_get', { resourceId: 'file_a' }))
    .resolves.toMatchObject({ lastPositionMs: 12_000 });
  const view = await host.invoke('media_transcript_get', { resourceId: 'file_a' }) as { segments: unknown[] };
  expect(Array.isArray(view.segments)).toBe(true);
});

it('serves OCR settings from ctx.settings', async () => {
  await expect(host.invoke('get_ocr_engine_type', {})).resolves.toBe('paddle_ocr_vl');
  await expect(host.invoke('set_ocr_thinking_enabled', { enabled: true })).resolves.toBe(true);
  await expect(host.invoke('get_ocr_thinking_enabled', {})).resolves.toBe(true);
  const engines = await host.invoke('get_ocr_engines', {}) as unknown[];
  expect(Array.isArray(engines)).toBe(true);
});

async function storeMediaBlob() {
  const bytes = Uint8Array.of(1, 2, 3);
  const dir = database.blobsDir();
  const persisted = await repos.blobs.persistBlob(conn, dir, bytes, 'bin');
  const blob = repos.blobs.storeBlob(conn, dir, bytes, 'video/mp4', 'bin', persisted);
  const file = repos.files.createFile(conn, blob.hash, 'lecture.mp4', bytes.length, 'video', 'video/mp4', blob.hash);
  return { file, blob, expected: path.join(dir, blob.relativePath) };
}

const resolveMobileBlob = (id: string) => host.invoke('vfs_get_file_blob_path', { id });

it('resolves active audio and video blobs by file or resource ID without reading their bytes', async () => {
  await repos.attachments.readyForRead?.();
  const { file: media, expected } = await storeMediaBlob();
  const read = vi.spyOn(host.ctx.files, 'readBytes');
  await expect(resolveMobileBlob(media.id)).resolves.toBe(expected);
  await expect(resolveMobileBlob(media.resourceId!)).resolves.toBe(expected);
  conn.run("UPDATE files SET file_name = 'lecture.mp3', mime_type = 'audio/mpeg' WHERE id = ?1", [media.id]);
  await expect(resolveMobileBlob(media.id)).resolves.toBe(expected);
  expect(read).not.toHaveBeenCalled();

  conn.run("UPDATE files SET deleted_at = '2026-01-01' WHERE id = ?1", [media.id]);
  await expect(resolveMobileBlob(media.resourceId!)).resolves.toBeNull();
  conn.run('UPDATE files SET deleted_at = NULL WHERE id = ?1', [media.id]);
  fs.unlinkSync(expected);
  await expect(resolveMobileBlob(media.id)).resolves.toBeNull();
});

it('never interprets a resolved file key as another upload when its owner is removed', async () => {
  await repos.attachments.readyForRead?.();
  const neighbor = await storeMediaBlob();
  const id = neighbor.file.resourceId!;
  const bytes = Uint8Array.of(4, 5, 6);
  const dir = database.blobsDir();
  const persisted = await repos.blobs.persistBlob(conn, dir, bytes, 'bin');
  const blob = repos.blobs.storeBlob(conn, dir, bytes, 'audio/mpeg', 'bin', persisted);
  const file = repos.files.createFile(conn, blob.hash, 'audio.mp3', bytes.length, 'audio', 'audio/mpeg', blob.hash);
  conn.run('UPDATE files SET id = ?1 WHERE id = ?2', [id, file.id]);
  conn.exec('CREATE TABLE IF NOT EXISTS __sync_id_aliases (table_name TEXT, remote_id TEXT, canonical_id TEXT)');
  conn.run(`INSERT INTO __sync_id_aliases (table_name, remote_id, canonical_id)
    VALUES ('files', 'file_old', 'att_previous'), ('files', 'att_previous', ?1)`, [id]);
  const check = async (live: boolean) => {
    const before = conn.pluck('SELECT total_changes()');
    for (const key of [id, 'file_old', 'att_previous']) {
      await expect(resolveMobileBlob(key)).resolves.toBe(live ? path.join(dir, blob.relativePath) : null);
      const view = host.invoke('media_transcript_get', { resourceId: key });
      if (live) await expect(view).resolves.toMatchObject({ resourceId: id, mediaType: 'audio' });
      else await expect(view).rejects.toContain('not-found');
    }
    expect(conn.pluck('SELECT total_changes()')).toBe(before);
  };
  await check(true);
  conn.run('UPDATE resources SET deleted_at = 1 WHERE id = ?1', [id]);
  await check(true);
  conn.run('UPDATE resources SET deleted_at = NULL WHERE id = ?1', [id]);
  conn.run("UPDATE files SET deleted_at = 'removed' WHERE id = ?1", [id]);
  await check(false);
  conn.run('UPDATE files SET deleted_at = NULL WHERE id = ?1', [id]);
  await check(true);
  conn.run('UPDATE resources SET deleted_at = 1 WHERE id = ?1', [file.resourceId!]);
  await check(false);
  expect(fs.readFileSync(neighbor.expected)).toEqual(Buffer.from([1, 2, 3]));
});

it('keeps inline, non-media and out-of-store files off the mobile playback path', async () => {
  const { file, blob, expected } = await storeMediaBlob();
  await expect(resolveMobileBlob(expected)).resolves.toBeNull();
  conn.run("UPDATE files SET file_name = 'book.pdf', mime_type = 'application/pdf' WHERE id = ?1", [file.id]);
  await expect(resolveMobileBlob(file.id)).resolves.toBeNull();
  conn.run("UPDATE files SET file_name = 'source.ts', mime_type = 'text/typescript' WHERE id = ?1", [file.id]);
  await expect(resolveMobileBlob(file.id)).resolves.toBeNull();
  insertMediaFile('file_inline', 'lecture.mp4', 'video/mp4', 'video');
  await expect(resolveMobileBlob('file_inline')).resolves.toBeNull();
  conn.run("UPDATE files SET file_name = 'link.bilibili', mime_type = 'video/x-bilibili' WHERE id = ?1", [file.id]);
  await expect(resolveMobileBlob(file.id)).resolves.toBeNull();

  const outside = path.join(root, 'outside.bin');
  fs.writeFileSync(outside, 'outside');
  conn.run("UPDATE files SET file_name = 'talk.mp4', mime_type = 'video/mp4', original_path = ?1 WHERE id = ?2",
    [outside, file.id]);
  for (const invalid of ['../outside.bin', outside]) {
    conn.run('UPDATE blobs SET relative_path = ?1 WHERE hash = ?2', [invalid, blob.hash]);
    await expect(resolveMobileBlob(file.id)).resolves.toBeNull();
  }
});

it('lets the reader open a readable protected PDF for mobile text and textbook imports', async () => {
  const bytes = fs.readFileSync(new URL('../../vfs-index/tests/support/empty-user-password-rc4.pdf', import.meta.url));
  // The Node test host has no browser PDF worker. Keep the mobile import and page extraction paths.
  const open = vi.spyOn(webPdf, 'open').mockImplementation(data => pdfium.open(data));
  try {
    const docs = host.ctx.get('docs');
    assert(docs);
    const name = 'reference.pdf';
    expect(await docs.extractTextFromBytes(name, bytes)).toContain('Page two of the encrypted reference.');
    const id = beginMobileStagedUpload(name, bytes.length);
    appendMobileStagedUpload(id, 0, bytes);
    const result = await host.invoke('textbooks_add', { sources: ['dstu-staged:' + id] }) as Textbook[];
    expect(result).toMatchObject([{ file_name: name, page_count: 2 }]);
  } finally {
    open.mockRestore();
  }
});

it('keeps mobile PDF page numbers across gaps and propagates a complete read failure', async () => {
  const failure = new Error('broken page');
  const close = vi.fn(async () => {});
  const page = async (index: number) => {
    if (index === 2) throw failure;
    return {
      width: 1, height: 1,
      text: async () => [' ', 'first\fline', '', ' last ', ''][index]!,
      render: async () => { throw new Error('not used'); },
    };
  };
  const open = vi.spyOn(webPdf, 'open')
    .mockResolvedValueOnce({ pageCount: 5, page, close })
    .mockResolvedValueOnce({ pageCount: 2, page: async () => { throw failure; }, close });
  try {
    const docs = host.ctx.get('docs');
    assert(docs);
    const bytes = Buffer.from('%PDF-1.7');
    await expect(docs.extractTextFromBytes('partial.pdf', bytes)).resolves.toBe('\ffirst\nline\f\flast\f');
    await expect(docs.extractTextFromBytes('broken.pdf', bytes)).rejects.toBe(failure);
    expect(close).toHaveBeenCalledTimes(2);
  } finally {
    open.mockRestore();
  }
});

it('uses mobile reader errors for password and worker failures', async () => {
  const password = Object.assign(new Error('password required'), { name: 'PasswordException' });
  const unavailable = new Error('worker unavailable');
  const open = vi.spyOn(webPdf, 'open').mockRejectedValueOnce(password).mockRejectedValueOnce(unavailable);
  try {
    const docs = host.ctx.get('docs');
    assert(docs);
    await expect(docs.extractTextFromBytes('locked.pdf', Buffer.from('%PDF-1.7')))
      .rejects.toMatchObject({ kind: 'EncryptedDocument' });
    await expect(docs.extractTextFromBytes('readable.pdf', Buffer.from('%PDF-1.7\ntrailer << /Encrypt 2 0 R >>')))
      .rejects.toBe(unavailable);
  } finally {
    open.mockRestore();
  }
});

it('imports actual DOCX bytes, preserves its identity and refuses unrelated bytes during relink', async () => {
  const name = 'Android acceptance 文档.docx';
  const bytes = new Uint8Array(fs.readFileSync(new URL('../equivalence/fixtures/tiny.docx', import.meta.url)));
  const stage = (content = bytes, fileName = name) => {
    const id = beginMobileStagedUpload(fileName, content.length);
    appendMobileStagedUpload(id, 0, content);
    return 'dstu-staged:' + id;
  };
  const [textbook] = await host.invoke('textbooks_add', { sources: [stage()] }) as Textbook[];
  assert(textbook !== undefined);
  expect(textbook).toMatchObject({ file_name: name, file_path: '', size: bytes.length });
  expect(conn.get('SELECT extracted_text, blob_hash FROM files WHERE id = ?1', [textbook.id]))
    .toMatchObject({ extracted_text: expect.stringMatching(/\w/), blob_hash: textbook.sha256 });
  const stored = repos.blobs.getBlobPath(conn, database.blobsDir(), textbook.sha256);
  expect(stored).not.toBeNull();
  expect(new Uint8Array(fs.readFileSync(stored!))).toEqual(bytes);
  // Include a document whose extracted text happens to be a valid base64 string.
  conn.run("UPDATE files SET extracted_text = 'QUJD' WHERE id = ?1", [textbook.id]);
  conn.run("UPDATE resources SET data = 'QUJD' WHERE source_id = ?1", [textbook.id]);
  expect(repos.attachments.getContent(conn, database.blobsDir(), textbook.id))
    .toBe(Buffer.from(bytes).toString('base64'));

  await host.invoke('textbooks_update_bookmarks', { id: textbook.id, bookmarks: [{ page: 1 }] });
  fs.renameSync(stored!, path.join(root, 'original-backup.docx'));
  const wrong = bytes.slice();
  wrong[3] = wrong[3]! ^ 1;
  const rejected = await host.invoke('textbooks_relink', { id: textbook.id, newPath: stage(wrong) })
    .catch((error: unknown) => error);
  expect(JSON.stringify(rejected)).toContain('所选文件与原文件内容不一致');
  expect(fs.existsSync(stored!)).toBe(false);
  expect(repos.blobs.getBlob(conn, textbook.sha256)?.refCount).toBe(1);
  const restored = await host.invoke('textbooks_relink', { id: textbook.id, newPath: stage(bytes, 'renamed.docx') }) as Textbook;
  expect(restored).toMatchObject({ id: textbook.id, file_name: name, bookmarks_json: '[{"page":1}]' });
  expect(new Uint8Array(fs.readFileSync(stored!))).toEqual(bytes);
  expect(repos.blobs.getBlob(conn, textbook.sha256)?.refCount).toBe(1);
});

it('answers UNSUPPORTED_ON_PLATFORM for desktop-only commands instead of an ACL error', async () => {
  for (const [name, args] of [
    ['media_bilibili_bridge_pair', {}],
    ['tts_speak', { text: 'hello' }],
  ] as const) {
    const error = await host.invoke(name, args).catch((thrown: unknown) => thrown);
    expect(String(error)).toContain(UNSUPPORTED_ON_PLATFORM_PREFIX);
    expect(String(error)).toContain('is not available on mobile');
    expect(String(error)).not.toContain('not allowed by ACL');
  }
});

it('opens and renames a local exam through the mobile examSheetSession provider', async () => {
  const sheet = repos.exams.createExamSheet(conn, {
    examName: '移动端题目集', tempId: 'tmp_mobile', status: 'empty', metadataJson: {},
    previewJson: { temp_id: 'tmp_mobile', pages: [] },
  });
  const provider = host.ctx.examSheetSession;
  const detail = await provider.getExamSheetSessionDetail(sheet.id);
  expect(detail.summary).toMatchObject({ id: sheet.id, exam_name: '移动端题目集' });
  expect(detail.preview.session_id).toBe(sheet.id);
  const renamed = await provider.updateExamSheetCards({ session_id: sheet.id, exam_name: '原卷练习' });
  expect(renamed.detail.summary.exam_name).toBe('原卷练习');
  expect(repos.exams.getExamSheet(conn, sheet.id)?.examName).toBe('原卷练习');
});

it('keeps the mobile OCR page, its exam archive and the image command in the same active slot', async () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  host.ctx.provide('llmOcrModels', {
    getOcrEngineType: async () => 'paddle_ocr_vl',
    getOcrModelConfig: async () => ({ id: 'test', model: 'test' }),
  });
  host.ctx.provide('llmOcrPages', { callOcrPageWithFallback: async () => [] });
  const { temp_id } = await host.invoke<{ temp_id: string }>('process_pdf_ocr', { request: {
    pdf_base64: btoa('%PDF-1.4'), pages: [{ page_index: 0, image_base64: png, width: 1, height: 1 }],
  } });
  const original = `images/pdfocr_${temp_id}_p0.png`;
  const sheet = repos.exams.createExamSheet(conn, {
    examName: '移动试卷', tempId: temp_id, status: 'completed', metadataJson: {},
    previewJson: { temp_id, pages: [{ page_index: 0, original_image_path: original, width: 1, height: 1, cards: [] }] },
  });
  const archive = `images/exam_sheet_archive/${sheet.id}/pdfocr_${temp_id}_p0.png`;
  const sessions = host.ctx.examSheetSession;
  const changes = conn.pluck('SELECT total_changes()');
  const detail = await sessions.getExamSheetSessionDetail(sheet.id);
  expect(detail.preview.pages[0]?.original_image_path).toBe(original);
  expect(conn.pluck('SELECT total_changes()')).toBe(changes);
  expect(fs.existsSync(path.join(storage.locations.activeDir, archive))).toBe(false);
  const edited = await sessions.updateExamSheetCards({ session_id: sheet.id, exam_name: '移动试卷修订' });
  expect(edited.detail.preview.pages[0]?.original_image_path).toBe(archive);
  for (const relativePath of [original, archive]) {
    expect(fs.readFileSync(path.join(storage.locations.activeDir, relativePath))).toEqual(Buffer.from(png, 'base64'));
    expect(await host.invoke('get_image_as_base64', { relativePath })).toBe(`data:image/png;base64,${png}`);
    expect(fs.existsSync(path.join(root, relativePath))).toBe(false);
  }
});

it('preserves Word fractions and powers instead of concatenating their operands on mobile', async () => {
  const docs = host.ctx.get('docs');
  if (!docs) throw new Error('Missing docs service');
  const { zipSync, strToU8 } = await import('fflate');
  const xml = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
    + ' xmlns:math="http://schemas.openxmlformats.org/officeDocument/2006/math"><w:body><w:p>'
    + '<w:r><w:t>q=</w:t></w:r><math:oMath><math:f><math:num><math:sSup>'
    + '<math:e><math:r><math:t>x</math:t></math:r></math:e><math:sup><math:r><math:t>2</math:t></math:r></math:sup>'
    + '</math:sSup></math:num><math:den><math:r><math:t>3</math:t></math:r></math:den></math:f></math:oMath>'
    + '</w:p></w:body></w:document>';
  const bytes = zipSync({ 'word/document.xml': strToU8(xml) });
  await expect(docs.extractTextFromBytes('lesson.docx', bytes)).resolves.toBe('q=$\\frac{x^{2}}{3}$');
});

it('treats equations separated by deleted text as adjacent in mobile paragraphs and cells', async () => {
  const docs = host.ctx.get('docs');
  if (!docs) throw new Error('Missing docs service');
  const { zipSync, strToU8 } = await import('fflate');
  const eq = (value: string) => '<m:oMath><m:r><m:t>' + value + '</m:t></m:r></m:oMath>';
  const deleted = '<w:del w:id="1" w:author="Editor"><w:r><w:delText>价格 $5</w:delText></w:r></w:del>';
  const lines = [deleted, ''].flatMap(gap => [
    '<w:p>' + eq('a') + gap + eq('b') + '</w:p>',
    '<w:p>' + eq('x') + gap + '<w:r><w:t>7</w:t></w:r></w:p>',
  ]);
  const cells = lines.map(line => '<w:tc>' + line + '</w:tc>').join('');
  const xml = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
    + ' xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><w:body>'
    + lines.join('') + '<w:tbl><w:tr>' + cells + '</w:tr></w:tbl></w:body></w:document>';
  const bytes = zipSync({ 'word/document.xml': strToU8(xml) });
  const pair = ['$a$ $b$', '$x$ 7'];
  expect((await docs.extractTextFromBytes('lesson.docx', bytes)).split('\n')).toEqual([...pair, ...pair, ...pair, ...pair]);
});
