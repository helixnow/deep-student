import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import JSZip from 'jszip';
import { PDFDocument } from 'pdf-lib';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import type { ResolvedResource, VfsContextRefData, VfsResourceRef } from '../../../../contracts/ipc/generated/L13-vfs-api.ts';
import { image as nativeImage } from '../../../platform/native/image/index.ts';
import { office } from '../../../platform/native/office/extract.ts';
import { createOfficeWriter } from '../../../platform/native/office/writer.ts';
import { pdfium } from '../../../platform/native/pdfium/index.ts';
import * as repo from '../repository/refs.ts';
import { extractFileText, resolveResourceRefs, type RefDeps } from '../src/refs.ts';
import { createVfsHost, type VfsHost } from './harness.ts';

let vfs: VfsHost;
let db: DatabaseHandle;
beforeEach(async () => {
  vfs = await createVfsHost({ provide: { nativePdfium: pdfium, memoryConfig: new Map<string, string>() } });
  db = vfs.storage.openFile(join(vfs.root, 'refs-fixture.db'));
  // Match Rust create_test_db exactly; coalesce fixtures deliberately permit NULL titles.
  db.exec(`CREATE TABLE files (id TEXT PRIMARY KEY, file_name TEXT NOT NULL,
    extracted_text TEXT, ocr_pages_json TEXT, resource_id TEXT);
    CREATE TABLE resources (id TEXT PRIMARY KEY, hash TEXT, deleted_at TEXT);
    CREATE TABLE exam_sheets (id TEXT PRIMARY KEY, exam_name TEXT, resource_id TEXT, deleted_at TEXT);
    CREATE TABLE translations (id TEXT PRIMARY KEY, title TEXT, resource_id TEXT, deleted_at TEXT);
    CREATE TABLE essays (id TEXT PRIMARY KEY, title TEXT, resource_id TEXT, deleted_at TEXT);`);
}, 120_000);
afterEach(async () => { await vfs?.dispose(); });

function file(id: string, extracted: string | null, ocr: string | null, resourceId: string | null = null) {
  db.run('INSERT INTO files VALUES (?1, ?2, ?3, ?4, ?5)', [id, 'test.pdf', extracted, ocr, resourceId]);
}
const extract = (id: string) => repo.extractFileTextWithStrategy(db, id, null, vfs.host.ctx.logger);
const invoke = <T>(name: string, args: Record<string, unknown> = {}) => vfs.host.invoke(name, args) as Promise<T>;

describe('ref_handlers.rs::tests', { timeout: 120_000 }, () => {
  it('test_extract_file_text_ocr_priority', () => {
    file('file_001', '短文本', JSON.stringify(['这是第一页的OCR文本，内容很长'.repeat(5), '这是第二页的OCR文本'.repeat(5)]));
    const text = extract('file_001');
    expect(text).toContain('--- 第 1 页 ---');
    expect(text).toContain('--- 第 2 页 ---');
    expect(text).toContain('这是第一页的OCR文本');
  });
  it('test_extract_file_text_extracted_fallback', () => {
    const text = '这是从文档中提取的文本内容，比较长，足够使用。包含很多字符以确保测试有效。';
    file('file_002', text, null);
    expect(extract('file_002')).toBe(text);
  });
  it('test_extract_file_text_empty_ocr', () => {
    file('file_003', '提取的文本内容', '[null,"",null]');
    expect(extract('file_003')).toBe('提取的文本内容');
  });
  it('test_extract_file_text_no_content', () => {
    file('file_004', null, null);
    expect(extract('file_004')).toBeNull();
  });
  it('test_extract_file_text_nonexistent_file', () => { expect(extract('file_nonexistent')).toBeNull(); });
  it('test_extract_file_text_by_resource_id', () => {
    file('file_010', 'resource id extracted text', '["resource id OCR text"]', 'res_010');
    expect(extract('res_010')).toContain('resource id');
  });
  it('test_extract_file_text_longer_wins', () => {
    file('file_005', '这是一段非常非常非常非常非常非常非常非常非常非常非常非常非常长的提取文本，远远超过OCR的长度', '["短OCR"]');
    expect(extract('file_005')).toContain('非常非常非常');
    expect(extract('file_005')).not.toContain('--- 第');
  });
  it('test_extract_file_text_whitespace_only_extracted', () => {
    file('file_006', '   \n\t  ', '["有效的OCR文本内容"]');
    expect(extract('file_006')).toContain('有效的OCR文本内容');
  });
  it('test_get_ocr_pages_text_valid', () => {
    file('file_ocr_1', null, '["第一页内容","第二页内容","第三页内容"]');
    const text = repo.getOcrPagesText(db, 'file_ocr_1', vfs.host.ctx.logger);
    for (const [i, word] of ['一', '二', '三'].entries()) {
      expect(text).toContain(`--- 第 ${i + 1} 页 ---`);
      expect(text).toContain(`第${word}页内容`);
    }
  });
  it('test_get_ocr_pages_text_with_nulls', () => {
    file('file_ocr_2', null, '["第一页",null,"第三页",null]');
    const text = repo.getOcrPagesText(db, 'file_ocr_2', vfs.host.ctx.logger);
    expect(text).toContain('--- 第 1 页 ---\n第一页');
    expect(text).toContain('--- 第 3 页 ---\n第三页');
    expect(text).not.toContain('--- 第 2 页 ---');
    expect(text).not.toContain('--- 第 4 页 ---');
  });
  it('test_get_ocr_pages_text_empty_array', () => {
    file('file_ocr_3', null, '[]');
    expect(repo.getOcrPagesText(db, 'file_ocr_3', vfs.host.ctx.logger)).toBeNull();
  });
  it('test_get_ocr_pages_text_all_empty', () => {
    file('file_ocr_4', null, '["","  ",null]');
    expect(repo.getOcrPagesText(db, 'file_ocr_4', vfs.host.ctx.logger)).toBeNull();
  });
  it('test_get_ocr_pages_text_invalid_json', () => {
    file('file_ocr_5', null, 'not a valid json');
    expect(repo.getOcrPagesText(db, 'file_ocr_5', vfs.host.ctx.logger)).toBeNull();
  });
  it('test_get_extracted_text_valid', () => {
    file('file_ext_1', '提取的文本内容', null);
    expect(repo.getExtractedText(db, 'file_ext_1')).toBe('提取的文本内容');
  });
  it('test_get_extracted_text_empty', () => {
    file('file_ext_2', '', null);
    expect(repo.getExtractedText(db, 'file_ext_2')).toBeNull();
  });
  it('test_get_extracted_text_whitespace_only', () => {
    file('file_ext_3', '   \n\t  ', null);
    expect(repo.getExtractedText(db, 'file_ext_3')).toBeNull();
  });
  it('test_get_extracted_text_none', () => {
    file('file_ext_4', null, null);
    expect(repo.getExtractedText(db, 'file_ext_4')).toBeNull();
  });
  it('test_get_source_id_type', () => {
    expect(repo.getSourceIdType('note_abc123')).toEqual({ type: 'note', table: 'notes', titleColumn: 'title' });
    expect(repo.getSourceIdType('tb_xyz789')).toEqual({ type: 'textbook', table: 'files', titleColumn: 'file_name' });
    expect(repo.getSourceIdType('exam_def456')).toMatchObject({ type: 'exam', table: 'exam_sheets' });
    expect(repo.getSourceIdType('tr_ghi789')).toEqual({ type: 'translation', table: 'translations', titleColumn: 'COALESCE(title, id)' });
    expect(repo.getSourceIdType('essay_jkl012')).toMatchObject({ type: 'essay', table: 'essays' });
    expect(repo.getSourceIdType('att_mno345')).toMatchObject({ type: 'file', table: 'files' });
    expect(repo.getSourceIdType('file_pqr678')).toMatchObject({ type: 'file', table: 'files' });
    expect(repo.getSourceIdType('mm_stu901')).toMatchObject({ type: 'mindmap', table: 'mindmaps' });
    for (const id of ['unknown_123', 'fld_abc', '']) expect(repo.getSourceIdType(id)).toBeNull();
  });
  it('test_get_source_id_type_essay_session_priority', () => {
    for (const id of ['essay_session_abc', 'essay_session_XyZ_123']) {
      expect(repo.getSourceIdType(id)).toEqual({ type: 'essay', table: 'essay_sessions', titleColumn: 'COALESCE(title, id)' });
    }
    expect(repo.getSourceIdType('essay_abc')).toMatchObject({ type: 'essay', table: 'essays' });
  });
  it('test_get_resource_ref_with_conn_exam_coalesce_title', () => {
    db.run("INSERT INTO resources VALUES ('res_exam_1','hash_exam_1',NULL)");
    db.run("INSERT INTO exam_sheets VALUES ('exam_test_1',NULL,'res_exam_1',NULL)");
    expect(repo.getResourceRef(db, 'exam_test_1')).toEqual({ sourceId: 'exam_test_1', name: 'exam_test_1', resourceHash: 'hash_exam_1', type: 'exam' });
  });
  it('test_get_resource_ref_with_conn_translation_coalesce_title', () => {
    db.run("INSERT INTO resources VALUES ('res_tr_1','hash_tr_1',NULL)");
    db.run("INSERT INTO translations VALUES ('tr_test_1',NULL,'res_tr_1',NULL)");
    expect(repo.getResourceRef(db, 'tr_test_1')).toEqual({ sourceId: 'tr_test_1', name: 'tr_test_1', resourceHash: 'hash_tr_1', type: 'translation' });
  });
  it('test_get_resource_ref_with_conn_essay_coalesce_title', () => {
    db.run("INSERT INTO resources VALUES ('res_essay_1','hash_essay_1',NULL)");
    db.run("INSERT INTO essays VALUES ('essay_test_1',NULL,'res_essay_1',NULL)");
    expect(repo.getResourceRef(db, 'essay_test_1')).toEqual({ sourceId: 'essay_test_1', name: 'essay_test_1', resourceHash: 'hash_essay_1', type: 'essay' });
  });
  it('test_vfs_context_ref_data_default', async () => {
    expect(await invoke('vfs_get_resource_refs', { params: { sourceIds: [] } })).toEqual({ refs: [], truncated: false, totalCount: 0 });
  });
  it('test_vfs_resource_ref_serialization', () => {
    db.exec('CREATE TABLE notes (id TEXT PRIMARY KEY,title TEXT,resource_id TEXT,deleted_at TEXT)');
    db.run("INSERT INTO resources VALUES ('res_note','sha256hash',NULL)");
    db.run("INSERT INTO notes VALUES ('note_abc123','Test Note','res_note',NULL)");
    const value = repo.getResourceRef(db, 'note_abc123');
    expect(JSON.stringify(value)).toBe('{"sourceId":"note_abc123","resourceHash":"sha256hash","type":"note","name":"Test Note"}');
  });
  it('test_resolved_resource_serialization', async () => {
    const note = await invoke<{ id: string }>('vfs_create_note', { params: { title: 'Test Note', content: 'note content' } });
    const refs = (await invoke<VfsContextRefData>('vfs_get_resource_refs', { params: { sourceIds: [note.id] } })).refs;
    const [value] = await invoke<ResolvedResource[]>('vfs_resolve_resource_refs', { refs });
    expect(JSON.stringify(value)).toContain(`"sourceId":"${note.id}"`);
    expect(JSON.stringify(value)).toContain(`"path":"${note.id}"`);
    expect(JSON.stringify(value)).toContain('"found":true');
    expect(value!.content).toBe('note content');
  });
  it('test_get_resource_refs_input_deserialization', async () => {
    const direct = await invoke<{ id: string }>('vfs_create_note', { params: { title: 'Direct', content: 'direct' } });
    const nested = await invoke<{ id: string }>('vfs_create_note', { params: { title: 'Nested', content: 'nested' } });
    const conn = vfs.storage.database('vfs');
    vfs.host.ctx.vfsRepo.folders.createFolder(conn, { id: 'fld_refs', title: 'Refs', isExpanded: true,
      isFavorite: false, sortOrder: 0, createdAt: 1, updatedAt: 1 });
    vfs.host.ctx.vfsRepo.folders.addItemToFolder(conn, { id: 'fi_refs', folderId: 'fld_refs', itemType: 'note', itemId: nested.id, sortOrder: 0, createdAt: 1 });
    const params = { sourceIds: ['fld_refs', ...Array<string>(31).fill(direct.id)], includeFolderContents: true, maxItems: 30 };
    const result = await invoke<VfsContextRefData>('vfs_get_resource_refs', { params });
    expect(result.refs).toHaveLength(30);
    expect(result.refs[0]!.sourceId).toBe(nested.id); // includeFolderContents was consumed.
    expect(result.refs.slice(1).every(ref => ref.sourceId === direct.id)).toBe(true);
    expect(result.truncated).toBe(true); // maxItems was consumed, not the default 50.
  });
  it('test_get_resource_refs_input_defaults', async () => {
    const note = await invoke<{ id: string }>('vfs_create_note', { params: { title: 'Test', content: 'body' } });
    const result = await invoke<VfsContextRefData>('vfs_get_resource_refs', { params: { sourceIds: Array(51).fill(note.id) } });
    expect(result.refs).toHaveLength(50);
    expect(result.truncated).toBe(true);
    expect(result.totalCount).toBe(50);
  });
});

describe('reference command integration', { timeout: 120_000 }, () => {
  it.each([
    ['blob', 'notes.zip', 'application/zip'],
    ['original', 'notes.ZIP', 'application/octet-stream'],
    ['original', 'notes', 'application/zip'],
    ['blob', 'notes.bin', 'Application/X-Zip-Compressed'],
  ] as const)('resolves ZIP manifests without reading the %s for %s, even on a miss', async (storage, name, mime) => {
    const { vfsRepo: repos, vfsDatabase } = vfs.host.ctx;
    const conn = vfsDatabase.getConnSafe();
    const dir = vfsDatabase.blobsDir();
    const bytes = await new JSZip().file('hello.txt', 'contents').generateAsync({ type: 'nodebuffer' });
    const manifest = repos.attachmentProcessing.buildZipManifest(name, bytes);
    expect(manifest).toMatch(/^\[#archive-manifest\]\n[\s\S]*hello\.txt/);
    const blob = storage === 'blob' ? repos.blobs.storeBlob(conn, dir, bytes, 'application/zip', 'zip') : null;
    const path = blob ? repos.blobs.getBlobPath(conn, dir, blob.hash)! : join(vfs.root, name);
    if (!blob) fs.writeFileSync(path, bytes);
    const file = repos.files.createFileWithDocDataInFolder(conn, repos.attachments.computeHash(bytes), name,
      bytes.length, 'document', mime, blob?.hash ?? null,
      blob ? null : path, null, null, manifest, null);
    if (blob) conn.run("UPDATE resources SET storage_mode='external', external_hash=?1, data=NULL WHERE id=?2",
      [blob.hash, file.resourceId!]);

    const reads = vi.spyOn(fs, 'readFileSync');
    syncBuiltinESMExports();
    onTestFinished(() => { reads.mockRestore(); syncBuiltinESMExports(); });
    const count = () => reads.mock.calls.filter(([target]) => target === path).length;
    // Verify that the repository can read the bytes and that the counter sees the read.
    expect(repos.files.getContent(conn, dir, file.id)).toBe(bytes.toString('base64'));
    expect(count()).toBe(1);

    const ref: VfsResourceRef = { sourceId: blob ? file.resourceId! : file.id, resourceHash: '',
      type: 'file', name: blob ? name : 'old.txt' };
    const resolve = async () => {
      reads.mockClear();
      const [result] = await invoke<ResolvedResource[]>('vfs_resolve_resource_refs', { refs: [ref] });
      expect(count()).toBe(0);
      return result;
    };
    expect(await resolve()).toMatchObject({ found: true, sourceId: ref.sourceId, name, content: manifest });
    const legacy = '[压缩包清单] hello.txt';
    conn.run('UPDATE files SET extracted_text=?1 WHERE id=?2', [legacy, file.id]);
    expect(await resolve()).toMatchObject({ found: true, content: legacy });
    conn.run('UPDATE files SET extracted_text=NULL WHERE id=?1', [file.id]);
    expect(await resolve()).toMatchObject({ found: true, content: `[文档: ${name}]`, warning: expect.any(String) });
    conn.run('UPDATE files SET extracted_text=?1 WHERE id=?2', [manifest, file.id]);
    conn.run('UPDATE resources SET deleted_at=1 WHERE id=?1', [file.resourceId!]);
    expect(await resolve()).toEqual({ ...ref, found: false, path: '' });
  });

  it.each([false, true])('skips a ZIP without a manifest even when labelled as PDF (legacy %s)', async legacy => {
    const { vfsRepo: repos, vfsDatabase } = vfs.host.ctx;
    const conn = vfsDatabase.getConnSafe();
    const bytes = await new JSZip().file('chapter.txt', 'contents').generateAsync({ type: 'nodebuffer' });
    const blob = repos.blobs.storeBlob(conn, vfsDatabase.blobsDir(), bytes, 'application/pdf', 'pdf');
    const file = repos.files.createFileWithDocDataInFolder(conn, blob.hash, 'chapter.zip', bytes.length,
      'document', 'application/pdf', blob.hash, null, null, null, null, null);
    if (legacy) conn.run('UPDATE resources SET metadata_json=NULL WHERE id=?1', [file.resourceId!]);
    const load = vi.spyOn(repos.files, 'getContent');
    onTestFinished(() => { load.mockRestore(); });
    const names = legacy ? ['chapter.zip'] : ['chapter.zip', 'chapter.txt', 'chapter.pdf'];
    for (const name of names) {
      if (name !== file.fileName) repos.files.updateFileName(conn, file.id, name);
      for (const sourceId of [file.id, file.resourceId!]) {
        const [result] = await invoke<ResolvedResource[]>('vfs_resolve_resource_refs', {
          refs: [{ sourceId, resourceHash: '', type: 'file', name: 'old.pdf' }],
        });
        expect(result).toMatchObject({ found: true, name, content: `[文档: ${name}]`, warning: expect.any(String) });
        expect(result?.multimodalBlocks).toBeUndefined();
        expect(load).not.toHaveBeenCalled();
      }
    }
  });

  it('keeps the ZIP manifest and OCR after a rename without fetching original or inline bytes', async () => {
    const { vfsRepo: repos, vfsDatabase } = vfs.host.ctx;
    const conn = vfsDatabase.getConnSafe();
    const bytes = await new JSZip().file('hello.txt', 'contents').generateAsync({ type: 'nodebuffer' });
    const manifest = repos.attachmentProcessing.buildZipManifest('notes.zip', bytes);
    expect(manifest).toContain('hello.txt');
    const path = join(vfs.root, 'notes.zip');
    fs.writeFileSync(path, bytes);
    const file = repos.files.createFileWithDocDataInFolder(conn, repos.attachments.computeHash(bytes), 'notes.zip',
      bytes.length, 'document', 'application/octet-stream', null, path, null, null, manifest, null);
    const load = vi.spyOn(repos.files, 'getContent');
    onTestFinished(() => { load.mockRestore(); });

    const resolve = async (name: string) => {
      repos.files.updateFileName(conn, file.id, name);
      const [result] = await invoke<ResolvedResource[]>('vfs_resolve_resource_refs', {
        refs: [{ sourceId: file.resourceId!, resourceHash: '', type: 'file', name: 'old.txt' }],
      });
      expect(result).toMatchObject({ found: true, name });
      expect(result?.warning).toBeUndefined();
      return result?.content;
    };
    expect(await resolve('notes.bin')).toBe(manifest);
    expect(await resolve('notes.txt')).toBe(manifest);
    expect(await resolve('notes.docx')).toBe(manifest);
    expect(await resolve('notes.epub')).toBe(manifest);
    expect(await resolve('notes.pdf')).toBe(manifest);
    expect(await resolve('notes.png')).toBe(manifest);
    expect(load).not.toHaveBeenCalled();

    const inline = bytes.toString('base64');
    conn.run('UPDATE resources SET data=?1 WHERE id=?2', [inline, file.resourceId!]);
    const lookup = vi.spyOn(conn, 'get');
    onTestFinished(() => { lookup.mockRestore(); });
    const rows = () => lookup.mock.results.map(call => call.value);
    expect(repos.files.getContent(conn, vfsDatabase.blobsDir(), file.id)).toBe(inline);
    expect(rows()).toContainEqual({ data: inline });
    lookup.mockClear();
    expect(await resolve('notes.txt')).toBe(manifest);
    const legacy = '[压缩包清单] hello.txt';
    conn.run('UPDATE files SET extracted_text=?1 WHERE id=?2', [legacy, file.id]);
    expect(await resolve('notes.md')).toBe(legacy);
    conn.run('UPDATE files SET ocr_pages_json=?1 WHERE id=?2', ['["甲",null,"乙"]', file.id]);
    expect(await resolve('notes.py')).toBe('--- 第 1 页 ---\n甲\n\n--- 第 3 页 ---\n乙');
    expect(rows()).not.toContainEqual(expect.objectContaining({ data: inline }));
  });

  it.each([
    ['notes.txt', 'text/plain', 'short'],
    ['lesson.txt', 'application/zip', null],
    ['chapter.md', 'application/x-zip-compressed', 'short'],
    ['notes.py', 'Application/ZIP; charset=utf-8', 'short'],
    ['Makefile', 'application/zip', '[#archive-manifest] note'],
  ] as const)('still parses a document named %s despite misleading archive metadata', async (name, mime, stored) => {
    const { vfsRepo: repos, vfsDatabase } = vfs.host.ctx;
    const conn = vfsDatabase.getConnSafe();
    const body = Buffer.from('full text from the document');
    const blob = repos.blobs.storeBlob(conn, vfsDatabase.blobsDir(), body, mime, 'txt');
    const file = repos.files.createFileWithDocDataInFolder(conn, blob.hash, name, body.length,
      'document', mime, blob.hash, null, null, null, stored, null);
    const [result] = await invoke<ResolvedResource[]>('vfs_resolve_resource_refs', {
      refs: [{ sourceId: file.id, resourceHash: '', type: 'file', name: 'old.zip' }],
    });
    expect(result).toMatchObject({ found: true, name: file.fileName, content: body.toString() });
    expect(result?.warning).toBeUndefined();
  });

  it('does not fetch document bytes once stored text reaches the UTF-8 threshold', async () => {
    const { vfsRepo: repos, vfsDatabase } = vfs.host.ctx;
    const conn = vfsDatabase.getConnSafe();
    const text = '课'.repeat(333);
    const body = Buffer.from(text + ' complete document');
    const blob = repos.blobs.storeBlob(conn, vfsDatabase.blobsDir(), body, 'text/plain', 'txt');
    const file = repos.files.createFileWithDocDataInFolder(conn, blob.hash, 'notes.txt', body.length,
      'document', 'text/plain', blob.hash, null, null, null, text + '!', null);
    const load = vi.spyOn(repos.files, 'getContent');
    onTestFinished(() => { load.mockRestore(); });
    const resolve = async () => (await invoke<ResolvedResource[]>('vfs_resolve_resource_refs', {
      refs: [{ sourceId: file.id, resourceHash: '', type: 'file', name: file.fileName }],
    }))[0];
    expect((await resolve())?.content).toBe(text + '!');
    expect(load).not.toHaveBeenCalled();
    conn.run('UPDATE files SET extracted_text=?1 WHERE id=?2', [text, file.id]);
    expect((await resolve())?.content).toBe(body.toString());
    expect(load).toHaveBeenCalledOnce();
  });

  async function makeDocument(ext: string, text: string) {
    if (ext === 'docx') {
      return createOfficeWriter(() => undefined).generateDocx({ blocks: [{ type: 'paragraph', text }] });
    }
    const zip = new JSZip();
    zip.file('mimetype', 'application/epub+zip');
    zip.file('META-INF/container.xml', '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>');
    zip.file('book.opf', '<package><manifest><item id="p" href="p.xhtml" media-type="application/xhtml+xml"/></manifest>'
      + '<spine><itemref idref="p"/></spine></package>');
    zip.file('p.xhtml', `<html><body><p>${text}</p></body></html>`);
    return zip.generateAsync({ type: 'nodebuffer' });
  }

  it.each(['docx', 'epub'])('recovers %s text after uploads with a misleading ZIP media type', async ext => {
    const { vfsRepo: repos, vfsDatabase } = vfs.host.ctx;
    const conn = vfsDatabase.getConnSafe();
    if (ext === 'docx') vfs.host.ctx.provide('nativeOffice', office);
    const correct = ext === 'epub' ? 'application/epub+zip'
      : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    for (const mimeType of ['application/zip', 'application/x-zip-compressed', correct]) {
      const inline = mimeType === 'application/x-zip-compressed';
      const name = (inline ? 'Lecture\rNotes.' : 'Lecture\nNotes.') + ext;
      const text = inline ? 'Chapter one' : 'The complete lesson. '.repeat(60) + mimeType;
      const bytes = await makeDocument(ext, text);
      const params = { name, mimeType, base64Content: Buffer.from(bytes).toString('base64') };
      const { sourceId } = inline
        ? await repos.attachments.uploadBytesWithConn(conn, vfsDatabase.blobsDir(), params, bytes)
        : await invoke<{ sourceId: string }>('vfs_upload_file', { params });
      const file = repos.files.getFile(conn, sourceId)!;
      if (mimeType === correct) expect(file.extractedText).toContain(text);
      else expect(file.extractedText).toMatch(/^\[#archive-manifest\]\n/);
      const read = async () => {
        const [row] = await invoke<ResolvedResource[]>('vfs_resolve_resource_refs', {
          refs: [{ sourceId: file.resourceId!, resourceHash: '', type: 'file', name: 'old.zip' }],
        });
        expect(row).toMatchObject({ found: true, content: expect.stringContaining(text) });
        expect(row?.warning).toBeUndefined();
      };
      await read();
      if (mimeType !== correct) {
        repos.files.updateFileName(conn, sourceId, 'New title.' + ext);
        await read();
        conn.run('UPDATE files SET extracted_text=NULL WHERE id=?1', [sourceId]);
        await read();
      }
    }
  });

  it.each(['docx', 'epub'])('keeps independent ZIP and %s imports distinct on the same blob', async ext => {
    const { vfsRepo: repos, vfsDatabase, docs } = vfs.host.ctx;
    const conn = vfsDatabase.getConnSafe();
    if (ext === 'docx') vfs.host.ctx.provide('nativeOffice', office);
    const text = 'Independent lesson';
    const bytes = await makeDocument(ext, text);
    const add = async (name: string, body: Uint8Array, duplicateMode: 'shared' | 'independent') => {
      const params = { name, mimeType: 'application/zip', base64Content: Buffer.from(body).toString('base64'), duplicateMode };
      const { sourceId } = await invoke<{ sourceId: string }>('vfs_upload_file', { params });
      const file = repos.files.getFile(conn, sourceId)!;
      expect(file.extractedText).toMatch(/^\[#archive-manifest\]\n/);
      return file;
    };
    const first = await add('Bundle.zip', bytes, 'shared');
    const second = await add('Lecture\nNotes.' + ext, bytes, 'independent');
    expect(second.id).not.toBe(first.id);
    expect(second.resourceId).not.toBe(first.resourceId);
    expect(second.blobHash).toBe(first.blobHash);
    const resolve = async (file: typeof first) => {
      const refs = [file.id, file.resourceId!].map(sourceId => ({ sourceId, type: 'file', resourceHash: '', name: 'old.zip' }));
      const rows = await invoke<ResolvedResource[]>('vfs_resolve_resource_refs', { refs });
      expect(rows).toHaveLength(2);
      return rows;
    };
    for (const legacy of [false, true]) {
      if (legacy) conn.run('UPDATE resources SET metadata_json=NULL WHERE id=?1', [second.resourceId!]);
      for (const row of await resolve(second)) {
        expect(row).toMatchObject({ found: true, content: text });
        expect(row.warning).toBeUndefined();
      }
    }

    const zip = await new JSZip().file('lesson.txt', text).generateAsync({ type: 'nodebuffer' });
    const original = await add('First.' + ext, zip, 'shared');
    const archive = await add('Notes.zip', zip, 'independent');
    expect(archive.blobHash).toBe(original.blobHash);
    repos.files.updateFileName(conn, archive.id, 'Notes.' + ext);
    const load = vi.spyOn(repos.files, 'getContent');
    const parse = vi.spyOn(docs, 'extractTextFromBase64');
    onTestFinished(() => { load.mockRestore(); parse.mockRestore(); });
    for (const metadata of ['stored', 'missing', 'invalid']) {
      if (metadata !== 'stored') conn.run('UPDATE resources SET metadata_json=?1 WHERE id=?2',
        [metadata === 'missing' ? null : '{', archive.resourceId!]);
      for (const row of await resolve(archive)) {
        expect(row).toMatchObject({ found: true, content: archive.extractedText });
        expect(row.warning).toBeUndefined();
      }
    }
    expect(load).not.toHaveBeenCalled();
    expect(parse).not.toHaveBeenCalled();
  });

  it.each([
    ['Work.docx：共 1 个条目\n- backup.zip', 'entry.txt', 'Work.docx'],
    ['Bundle.zip', 'Work.docx：共 1 个条目\n- entry.txt', 'Bundle.zip：共 1 个条目\n- Work.docx'],
  ])('warns without reading a legacy listing with ambiguous name boundaries (%s)', async (name, entry, title) => {
    const { vfsRepo: repos, vfsDatabase, docs } = vfs.host.ctx;
    const conn = vfsDatabase.getConnSafe();
    const bytes = await new JSZip().file(entry, 'Example').generateAsync({ type: 'nodebuffer' });
    const params = { name, mimeType: 'application/zip', base64Content: bytes.toString('base64') };
    const { sourceId } = await invoke<{ sourceId: string }>('vfs_upload_file', { params });
    const file = repos.files.updateFileName(conn, sourceId, title);
    expect(file.extractedText).toContain(title + '：共 1 个条目');
    conn.run('UPDATE resources SET metadata_json=NULL WHERE id=?1', [file.resourceId!]);
    const load = vi.spyOn(repos.files, 'getContent');
    const parse = vi.spyOn(docs, 'extractTextFromBase64');
    onTestFinished(() => { load.mockRestore(); parse.mockRestore(); });
    const refs = [sourceId, file.resourceId!].map(id => ({ sourceId: id, type: 'file', resourceHash: '', name: title }));
    const rows = await invoke<ResolvedResource[]>('vfs_resolve_resource_refs', { refs });
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({ found: true, content: file.extractedText });
      expect(row.warning).toContain('正文未能送入对话');
    }
    expect(load).not.toHaveBeenCalled();
    expect(parse).not.toHaveBeenCalled();
  });

  it.each([
    ['Lesson.mdx', '# Study notes'],
    ['Lesson.srt', '1\n00:00:01,000 --> 00:00:02,000\nStudy notes'],
    ['Lesson.vtt', 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nStudy notes'],
  ] as const)('parses uncached %s despite a PDF media type', async (name, body) => {
    const { vfsRepo: repos, vfsDatabase, docs, vfsIndex } = vfs.host.ctx;
    const conn = vfsDatabase.getConnSafe();
    const pipeline = vi.spyOn(vfsIndex.pdf, 'startPipeline').mockResolvedValue(undefined);
    onTestFinished(() => { pipeline.mockRestore(); });
    for (const mimeType of ['application/pdf; version=1.7', 'application/pdf']) {
      const bytes = Buffer.from(body + ' ' + mimeType);
      const params = { name, mimeType, base64Content: bytes.toString('base64') };
      const { sourceId } = mimeType === 'application/pdf'
        ? await invoke<{ sourceId: string }>('vfs_upload_file', { params })
        : await repos.attachments.uploadBytesWithConn(conn, vfsDatabase.blobsDir(), params, bytes);
      const file = repos.files.getFile(conn, sourceId)!;
      expect(file.mimeType).toBe(mimeType);
      expect(file.extractedText).toBeUndefined();
      expect(file.previewJson).toBeUndefined();
      const expected = await docs.extractTextFromBase64(name, params.base64Content);
      expect(expected).toContain('Study notes');
      const refs = [sourceId, file.resourceId!].flatMap(id => {
        const ref = { sourceId: id, type: 'file', resourceHash: '', name: 'old.pdf' };
        return [ref, { ...ref, injectModes: { pdf: ['text'] } }];
      });
      const rows = await invoke<ResolvedResource[]>('vfs_resolve_resource_refs', { refs });
      expect(rows).toHaveLength(4);
      for (const row of rows) {
        expect(row).toMatchObject({ found: true, name, content: expected });
        expect(row.warning).toBeUndefined();
      }
    }
  });

  it('keeps a renamed PDF attachment in PDF mode before the preview is ready', async () => {
    const { vfsRepo: repos, vfsDatabase } = vfs.host.ctx;
    const conn = vfsDatabase.getConnSafe();
    const pdf = await PDFDocument.create();
    pdf.addPage([220, 130]).drawText('Native text', { x: 10, y: 78, size: 11 });
    const bytes = await pdf.save();
    const params = { name: 'Lesson.pdf', mimeType: 'application/pdf; version=1.7',
      base64Content: Buffer.from(bytes).toString('base64') };
    const { sourceId } = await repos.attachments.uploadBytesWithConn(conn, vfsDatabase.blobsDir(), params, bytes);
    const file = repos.files.updateFileName(conn, sourceId, 'Lesson.mdx');
    expect(file.previewJson).toBeUndefined();
    const ref = repo.getResourceRef(conn, sourceId)!;
    const read = async () => {
      const [auto, text, ocr] = await invoke<ResolvedResource[]>('vfs_resolve_resource_refs', {
        refs: [ref, ...[['text'], ['ocr']].map(pdf => ({ ...ref, injectModes: { pdf } }))],
      });
      expect(auto?.content).toBe('Native text');
      expect(text?.content).toBe('Native text');
      expect(ocr?.content).toBe('[文档: Lesson.mdx]');
      expect(ocr?.warning).toBeDefined();
    };
    await read();
    conn.run('UPDATE resources SET metadata_json=NULL WHERE id=?1', [file.resourceId!]);
    await read();
    conn.run("UPDATE files SET mime_type='application/pdf' WHERE id=?1", [file.id]);
    await read();
  });

  it.each([
    ['blob', 'application/zip', 'Work.docx：共 1 个条目\nbackup.zip'],
    ['inline', 'application/zip', 'Work.docx：共 1 个条目\nbackup.zip'],
    ['blob', 'application/pdf; version=1.7', 'Reading.zip'],
    ['inline', 'application/pdf; version=1.7', 'Reading.zip'],
  ] as const)('keeps a ZIP listing despite conflicting names and MIME parameters (%s, %s)', async (storage, mimeType, name) => {
    const { vfsRepo: repos, vfsDatabase } = vfs.host.ctx;
    const conn = vfsDatabase.getConnSafe();
    const bytes = await new JSZip().file('Entry.epub：共 1 个条目\nnotes.txt', 'Example '.repeat(100))
      .generateAsync({ type: 'nodebuffer' });
    const params = { name, mimeType, base64Content: bytes.toString('base64') };
    const { sourceId } = storage === 'inline'
      ? await repos.attachments.uploadBytesWithConn(conn, vfsDatabase.blobsDir(), params, bytes)
      : await invoke<{ sourceId: string }>('vfs_upload_file', { params });
    const file = repos.files.getFile(conn, sourceId)!;
    expect(file.extractedText).toContain(name);
    expect(file.extractedText).toContain('Entry.epub');
    const lookup = vi.spyOn(conn, 'get');
    const load = vi.spyOn(repos.files, 'getContent');
    const path = vi.spyOn(repos.blobs, 'getBlobPath');
    onTestFinished(() => { path.mockRestore(); load.mockRestore(); lookup.mockRestore(); });
    for (const title of [name, 'Work.docx', 'Entry.epub', 'Reading.txt', 'Reading.pdf']) {
      if (title !== name) repos.files.updateFileName(conn, sourceId, title);
      const [row] = await invoke<ResolvedResource[]>('vfs_resolve_resource_refs', {
        refs: [{ sourceId: file.resourceId!, resourceHash: '', type: 'file', name: 'old.pdf' }],
      });
      expect(row).toMatchObject({ found: true, name: title, content: file.extractedText });
      expect(row?.warning).toBeUndefined();
    }
    expect(load).not.toHaveBeenCalled();
    expect(path).not.toHaveBeenCalled();
    expect(lookup.mock.results.map(call => call.value)).not.toContainEqual(expect.objectContaining({ data: params.base64Content }));
  });

  it.each([
    ['notes.pdf', 'application/pdf', 'notes.pdf'],
    ['Lecture\rNotes.pdf', 'application/pdf; version=1.7', 'Lecture\nNotes.txt'],
  ] as const)('respects explicit PDF modes even when the first line looks like an archive manifest (%s)', async (name, mimeType, title) => {
    vfs.host.ctx.provide('nativeImage', nativeImage);
    const { vfsRepo: repos, vfsDatabase, vfsIndex } = vfs.host.ctx;
    const conn = vfsDatabase.getConnSafe();
    const pipeline = vi.spyOn(vfsIndex.pdf, 'startPipeline').mockResolvedValue(undefined);
    onTestFinished(() => { pipeline.mockRestore(); });
    for (const heading of ['Lesson', '[#archive-manifest]']) {
      const pdf = await PDFDocument.create();
      const page = pdf.addPage([220, 130]);
      page.drawText(heading, { x: 10, y: 98, size: 11 });
      page.drawText('Lesson notes.', { x: 10, y: 78, size: 11 });
      const params = { name, mimeType, base64Content: await pdf.saveAsBase64() };
      const { sourceId } = await invoke<{ sourceId: string }>('vfs_upload_file', { params });
      const file = repos.files.getFile(conn, sourceId)!;
      const native = file.extractedText!;
      expect(native.split(/\r?\n/)).toEqual([heading, 'Lesson notes.']);
      expect(file.ocrPagesJson).toBeUndefined();
      if (title !== name) repos.files.updateFileName(conn, sourceId, title);
      const ref = repo.getResourceRef(conn, sourceId)!;
      const scan = 'Longer OCR text that belongs only to the selected OCR mode.';
      const wrapped = `<pdf_ocr name="${title}">--- 第 1 页 ---\n${scan}</pdf_ocr>`;
      for (const hasOcr of [false, true]) {
        if (hasOcr) conn.run('UPDATE files SET ocr_pages_json=?1 WHERE id=?2', [JSON.stringify([scan]), sourceId]);
        const [text, ocr, image, both] = await invoke<ResolvedResource[]>('vfs_resolve_resource_refs', {
          refs: [['text'], ['ocr'], ['image'], ['text', 'ocr']].map(pdf => ({ ...ref, injectModes: { pdf } })),
        });
        expect(text?.content).toBe(native);
        if (hasOcr) expect(ocr?.content).toBe(wrapped);
        else expect(ocr).toMatchObject({ content: `[文档: ${title}，共 1 页]`, warning: expect.any(String) });
        expect(image?.content).toBe(`[文档: ${title}]`);
        expect(image?.multimodalBlocks).toContainEqual(expect.objectContaining({ type: 'image' }));
        expect(both?.content).toBe(hasOcr ? `${wrapped}\n\n${native}` : native);
        for (const row of [text, ocr, both]) expect(row?.multimodalBlocks).toBeUndefined();
      }
    }
  });

  it('resolves OCR without image bytes and hides the text until its resource is restored', async () => {
    const conn = vfs.storage.database('vfs');
    const { blobs, files } = vfs.host.ctx.vfsRepo;
    const blob = blobs.storeBlob(conn, vfs.host.ctx.vfsDatabase.blobsDir(), Buffer.from('sample'), 'image/png', 'png');
    const image = files.createFile(conn, blob.hash, 'scan.png', 6, 'image', 'image/png', blob.hash);
    conn.run('UPDATE resources SET ocr_text=? WHERE id=?', ['A & B', image.resourceId!]);
    const refs = [{ sourceId: image.id, resourceHash: image.sha256, name: image.fileName,
      type: 'image', injectModes: { image: ['ocr'] } }];
    const read = async () => (await invoke<ResolvedResource[]>('vfs_resolve_resource_refs', { refs }))[0]!;
    const original = await read();
    expect(original.content).toBe('<image_ocr name="scan.png">A &amp; B</image_ocr>');
    expect(original.multimodalBlocks?.some(block => block.type === 'image')).toBeFalsy();
    conn.run('UPDATE resources SET deleted_at=1 WHERE id=?', [image.resourceId!]);
    expect(await read()).toMatchObject({ found: false });
    expect(repo.getImageOcrText(conn, image.id, vfs.host.ctx.logger)).toBeNull();
    conn.run('UPDATE resources SET deleted_at=NULL WHERE id=?', [image.resourceId!]);
    expect(await read()).toEqual(original);
    conn.run("UPDATE resources SET ocr_text=' __OCR_FAILED__ ' WHERE id=?", [image.resourceId!]);
    expect(repo.getImageOcrText(conn, image.id, vfs.host.ctx.logger)).toBeNull();
    expect(JSON.stringify(await read())).not.toContain('__OCR_FAILED__');
  });

  it('uses OCR only to fill aligned native page gaps in a mixed PDF by default', async () => {
    const conn = vfs.storage.database('vfs');
    const native = 'first\f\fthird';
    const file = vfs.host.ctx.vfsRepo.files.createFileWithDocDataInFolder(
      conn, 'refs-mixed', 'Mixed.pdf', 12, 'document', 'application/pdf', null, null, null, null, native, 3,
    );
    conn.run('UPDATE files SET ocr_pages_json=? WHERE id=?', ['["duplicate","scanned","duplicate"]', file.id]);
    const ref = repo.getResourceRef(conn, file.id)!;
    const read = () => invoke<ResolvedResource[]>('vfs_resolve_resource_refs', {
      refs: [ref, { ...ref, injectModes: { pdf: ['text'] } }, { ...ref, injectModes: { pdf: ['ocr'] } }],
    });
    const [auto, text, ocr] = await read();
    expect(auto!.content).toBe('first\fscanned\fthird');
    expect(text!.content).toBe(native);
    expect(ocr!.content).toContain('duplicate');
    expect(ocr!.content).not.toContain('third');
    conn.run('UPDATE files SET ocr_pages_json=? WHERE id=?', ['["first","scanned","third"]', file.id]);
    const [both] = await invoke<ResolvedResource[]>('vfs_resolve_resource_refs', {
      refs: [{ ...ref, injectModes: { pdf: ['text', 'ocr'] } }],
    });
    expect(both!.content?.match(/first/g)).toHaveLength(1);
    expect(both!.content).toContain('--- 第 2 页 ---\nscanned');
    expect(both!.content?.match(/third/g)).toHaveLength(1);
    expect(both!.content?.split('\f')).toEqual(['first', expect.stringContaining('scanned'), 'third']);
    conn.run('UPDATE files SET page_count=1, preview_json=? WHERE id=?', ['{"totalPages":3}', file.id]);
    expect((await read())[0]!.content).toBe('first\fscanned\fthird');
    conn.run('UPDATE files SET page_count=4 WHERE id=?', [file.id]);
    expect((await read())[0]!.content).toBe(native);
  });

  it('uses cached page OCR for default scans and respects explicit PDF modes and native text', async () => {
    const conn = vfs.storage.database('vfs');
    const file = vfs.host.ctx.vfsRepo.files.createFileWithDocDataInFolder(
      conn, 'refs-ocr', 'Scan.pdf', 12, 'document', 'application/pdf', null, null, null, null, null, 2,
    );
    conn.run('UPDATE files SET ocr_pages_json=? WHERE id=?', ['[null,"<scan>"]', file.id]);
    const ref = { sourceId: file.id, resourceHash: 'old', type: 'file', name: 'Scan.pdf' };
    const read = () => invoke<ResolvedResource[]>('vfs_resolve_resource_refs', {
      refs: [ref, { ...ref, injectModes: { pdf: ['text'] } }, { ...ref, injectModes: { pdf: ['ocr'] } }],
    });
    const [automatic, text, ocr] = await read();
    expect(automatic!.content).toContain('&lt;scan&gt;');
    expect(automatic!.content).toBe(ocr!.content);
    expect(automatic!.warning).toBeUndefined();
    expect(text!.content).not.toContain('pdf_ocr');
    conn.run('UPDATE files SET extracted_text=? WHERE id=?', ['native layer', file.id]);
    expect((await read())[0]!.content).toBe('native layer');
  });

  it('preserves PDF image-only content, compressed image preference and escaped OCR blocks', async () => {
    const conn = vfs.storage.database('vfs');
    const repos = vfs.host.ctx.vfsRepo;
    const blobsDir = vfs.host.ctx.vfsDatabase.blobsDir();
    const original = repos.blobs.storeBlob(conn, blobsDir, Buffer.from('original'), 'image/png', 'png');
    const compressed = repos.blobs.storeBlob(conn, blobsDir, Buffer.from('compressed'), 'image/jpeg', 'jpg');
    const file = repos.files.createFileWithDocDataInFolder(conn, 'refs-pdf', 'A&B.pdf', 10, 'document', 'application/pdf', null, null, null,
      JSON.stringify({ pages: [{ blobHash: original.hash, compressedBlobHash: compressed.hash }] }), null, 1);
    conn.run('UPDATE files SET ocr_pages_json=?1 WHERE id=?2', ['["<ocr>"]', file.id]);
    const ref = { sourceId: file.id, resourceHash: 'old', type: 'file', name: 'old', injectModes: { pdf: ['image'] } };
    const [resolved] = await invoke<ResolvedResource[]>('vfs_resolve_resource_refs', { refs: [ref] });
    expect(resolved).toMatchObject({ found: true, name: 'A&B.pdf', content: '[文档: A&B.pdf]' });
    expect(resolved).not.toHaveProperty('warning');
    expect(resolved!.multimodalBlocks).toEqual([
      { type: 'text', text: `<pdf_page name="A&amp;B.pdf" source_id="${file.id}" page="1">[PDF@${file.id}:1] A&amp;B.pdf 第1页</pdf_page>` },
      { type: 'image', mediaType: 'image/jpeg', base64: Buffer.from('compressed').toString('base64') },
      { type: 'text', text: '<page number="1">&lt;ocr&gt;</page>' },
    ]);
  });
  it('uses the pending canonical qbank interface without replacing its document with a text approximation', async () => {
    const conn = vfs.storage.database('vfs');
    const repos = vfs.host.ctx.vfsRepo;
    const exam = repos.exams.createExamSheet(conn, { examName: 'Exam', tempId: 'refs-exam', metadataJson: {}, previewJson: {} });
    const document = { schema_version: 2, exam_id: exam.id, materials: [], groups: [], questions: [{ id: 'q_1', content: 'question', images: [{ id: 'img_1', hash: 'missing', mime: 'image/png' }] }] };
    const calls: string[] = [];
    const deps: RefDeps = { conn: () => conn, repos, readBytes: readFile, blobsDir: () => vfs.host.ctx.vfsDatabase.blobsDir(), log: vfs.host.ctx.logger,
      qbank: { contextForRefs(id) { calls.push(id); return document; } } };
    const [result] = await resolveResourceRefs(deps, [{ sourceId: exam.id, resourceHash: 'h', type: 'exam', name: 'Exam' }]);
    expect(calls).toEqual([exam.id]);
    expect(result!.content).toBe(JSON.stringify(document));
    expect(result!.multimodalBlocks).toEqual([{ type: 'text', text: JSON.stringify(document) }, { type: 'text', text: '[REQUIRED_QUESTION_IMAGE_UNAVAILABLE: "img_1"]' }]);
  });
  it('resolves live notes and tracks ref counts; deleted notes resolve as missing', async () => {
    const note = await invoke<{ id: string; resourceId: string }>('vfs_create_note', { params: { title: 'Title', content: 'note content' } });
    const refs = (await invoke<VfsContextRefData>('vfs_get_resource_refs', { params: { sourceIds: [note.id] } })).refs;
    expect(refs).toHaveLength(1);
    expect(await invoke('vfs_resolve_resource_refs', { refs })).toEqual([{ ...refs[0], path: note.id, content: 'note content', found: true }]);
    const conn = vfs.storage.database('vfs');
    conn.run('UPDATE resources SET ref_count=7 WHERE id=?1', [note.resourceId]);
    expect(await invoke('vfs_get_resource_ref_count', { sourceId: note.id })).toBe(7);
    await invoke('vfs_delete_note', { id: note.id });
    expect(await invoke('vfs_resolve_resource_refs', { refs })).toEqual([{ ...refs[0], path: '', found: false }]);
  });
  it('enforces the resolve cap and supports retrieval snippet fallback', async () => {
    const ref = { sourceId: 'unresolved', resourceHash: 'h', type: 'retrieval', name: 'Title', snippet: '  snippet  ' };
    expect(await invoke('vfs_resolve_resource_refs', { refs: [ref] })).toEqual([{ sourceId: ref.sourceId, resourceHash: 'h', type: 'retrieval', name: 'Title', path: '', found: true, content: 'snippet', warning: 'retrieval snippet fallback' }]);
    await expect(invoke('vfs_resolve_resource_refs', { refs: Array(51).fill(ref) })).rejects.toBe('Too many refs to resolve: 51 (max: 50)');
  });
  it('uses sparse OCR indices, blocks and UTF-8 byte lengths', () => {
    expect(repo.parseOcrPagesJson('[" __OCR_FAILED__ ","valid"]', vfs.host.ctx.logger)).toEqual([null, 'valid']);
    expect(repo.parseOcrPagesJson(JSON.stringify({ pages: [
      { pageIndex: 1, text: 'hello', blocks: [{ text: '中文' }] }, null,
      { pageIndex: 1, text: '__OCR_FAILED__' },
    ] }), vfs.host.ctx.logger)).toEqual([null, '中文', null]);
    expect(repo.parseOcrPagesJson(JSON.stringify({
      total_pages: 4294967296, pages: [{ pageIndex: 4294967296, text: 'invalid' }, { page_index: 1, text: 'valid' }],
    }), vfs.host.ctx.logger)).toEqual([null, 'valid']);
    expect(repo.parseOcrPagesJson(JSON.stringify({ pages: [{ pageIndex: 2, text: 'a', blocks: [{ text: ' 中文 ' }] }] }), vfs.host.ctx.logger))
      .toEqual([null, null, '中文']);
    file('file_bytes', '中文'.repeat(20), '["abcdefghijklmnopqrstuvwxyz"]');
    expect(extract('file_bytes')).toBe('中文'.repeat(20));
  });
  it('calls the docs parser only below the Rust byte threshold and selects the longer text', async () => {
    file('file_parser', 'tiny', null);
    const calls: string[] = [];
    const deps: RefDeps = { conn: () => db, readBytes: readFile, blobsDir: () => '', repos: vfs.host.ctx.vfsRepo, log: vfs.host.ctx.logger,
      docs: { async extractTextFromBase64(name, data) { calls.push(`${name}:${data}`); return 'parsed document'; } } };
    expect(await extractFileText(deps, 'file_parser', 'test.pdf', 'AAAA')).toBe('parsed document');
    expect(calls).toEqual(['test.pdf:AAAA']);
    db.run('UPDATE files SET extracted_text=?1 WHERE id=?2', ['中'.repeat(334), 'file_parser']);
    expect(await extractFileText(deps, 'file_parser', 'test.pdf', 'AAAA')).toBe('中'.repeat(334));
    expect(calls).toHaveLength(1);
  });

  it.each(['current', 'legacy'])('resolves stored readable protected PDFs with the %s docs parser', async (parser) => {
    const { vfsRepo, vfsDatabase, docs } = vfs.host.ctx;
    const conn = vfsDatabase.getConnSafe();
    const bytes = await readFile(new URL('../../vfs-index/tests/support/empty-user-password-rc4.pdf', import.meta.url));
    const title = 'Owner-protected guideline.pdf';
    // A legacy parser may reject the marker before attempting to open the PDF.
    if (parser === 'legacy') {
      const legacy = vi.spyOn(docs, 'extractTextFromBase64').mockImplementation(async (name, data) => {
        docs.checkPdfEncryptionBytes(Buffer.from(data, 'base64'), name);
        return '';
      });
      onTestFinished(() => { legacy.mockRestore(); });
      await expect(docs.extractTextFromBase64(title, bytes.toString('base64'))).rejects.toThrow('加密');
    } else {
      expect(await docs.extractTextFromBase64(title, bytes.toString('base64'))).toContain('Page two of the encrypted reference.');
    }
    const blob = vfsRepo.blobs.storeBlob(conn, vfsDatabase.blobsDir(), bytes, 'application/pdf', 'pdf');
    const file = vfsRepo.files.createFileWithDocDataInFolder(conn, blob.hash, title, bytes.length,
      'document', 'application/pdf', blob.hash, null, null, null, '', 0);
    vfsRepo.files.applyProcessingStatus(conn, file.id, 'completed_with_issues', null, Date.now(), Date.now(), 'No text');

    const [resolved] = await invoke<ResolvedResource[]>('vfs_resolve_resource_refs', {
      refs: [repo.getResourceRef(conn, file.id)!],
    });

    expect(resolved).toMatchObject({ found: true, sourceId: file.id, name: title });
    expect(resolved?.content).toContain('Page one of the encrypted reference.');
    expect(resolved?.content).toContain('\fPage two of the encrypted reference.');
    expect(resolved?.warning).toBeUndefined();
  });

  it('returns stored PDF page metadata when the text and page images are unavailable', async () => {
    const { vfsRepo: repos, vfsDatabase, logger: log } = vfs.host.ctx;
    const conn = vfsDatabase.getConnSafe();
    const blobsDir = vfsDatabase.blobsDir();
    const title = 'Unreadable.pdf';
    const bytes = Buffer.from('%PDF-1.4 incomplete document');
    const blob = repos.blobs.storeBlob(conn, blobsDir, bytes, 'application/pdf', 'pdf');
    const file = repos.files.createFileWithDocDataInFolder(conn, blob.hash, title, bytes.length,
      'document', 'application/pdf', blob.hash, null, null, null, '', 3);
    repos.files.applyProcessingStatus(conn, file.id, 'completed_with_issues', null, Date.now(), Date.now(), 'No text');
    const ref = repo.getResourceRef(conn, file.id)!;
    const deps: RefDeps = { conn: () => conn, repos, blobsDir: () => blobsDir, log, pdfium,
      readBytes: async () => { throw new Error('PDF file unavailable'); } };

    const resolved = await resolveResourceRefs(deps, [ref, { ...ref, injectModes: { pdf: ['image'] } }]);

    expect(resolved).toHaveLength(2);
    for (const result of resolved) {
      expect(result).toMatchObject({ sourceId: file.id, found: true, content: `[文档: ${title}，共 3 页]`,
        warning: `「${title}」文本提取失败，该文档内容未能送入对话` });
      expect(result.multimodalBlocks).toBeUndefined();
    }
  });

  it.each(['jpeg', 'png'] as const)('resolves an original library %s as a bounded JPEG in both content and multimodal blocks', async (format) => {
    const conn = vfs.storage.database('vfs');
    const { vfsRepo: repos, vfsDatabase, logger: log } = vfs.host.ctx;
    const blobsDir = vfsDatabase.blobsDir();
    const width = 3000;
    const height = 1600;
    const rgba = new Uint8Array(width * height * 4);
    for (let i = 0, seed = 9; i < rgba.length; i += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      rgba[i] = seed >>> 24;
      rgba[i + 1] = seed >>> 16;
      rgba[i + 2] = seed >>> 8;
      rgba[i + 3] = 255;
    }
    const bytes = await nativeImage.encode({ width, height, rgba }, { format, quality: 100 });
    expect(bytes.byteLength).toBeGreaterThan(3_000_000);
    const ext = format === 'jpeg' ? 'jpg' : format;
    const blob = repos.blobs.storeBlob(conn, blobsDir, bytes, `image/${format}`, ext);
    const thumbnail = await nativeImage.encode({ width: 576, height: 768, rgba: new Uint8Array(576 * 768 * 4).fill(255) },
      { format: 'jpeg', quality: 80 });
    const thumbnailBlob = repos.blobs.storeBlob(conn, blobsDir, thumbnail, 'image/jpeg', 'jpg');
    const file = repos.files.createFileWithDocDataInFolder(conn, blob.hash, `Library Photo.${ext}`, bytes.length,
      'document', 'application/octet-stream', blob.hash, null, null, null, null, null);
    repos.files.updateCompressedBlobHash(conn, file.id, thumbnailBlob.hash);
    const ref = await invoke<VfsContextRefData>('vfs_get_resource_refs', { params: { sourceIds: [file.id] } });
    expect(ref.refs[0]).toMatchObject({ sourceId: file.id, type: 'image' });

    const deps: RefDeps = {
      conn: () => conn, repos, blobsDir: () => blobsDir, readBytes: readFile, log, image: nativeImage,
    };
    const [resolved] = await resolveResourceRefs(deps, [{ ...ref.refs[0]!, type: 'file' }]);
    expect(resolved).toMatchObject({ found: true, type: 'file' });
    expect(resolved?.warning).toBeUndefined();
    const block = resolved?.multimodalBlocks?.[0];
    expect(block).toMatchObject({ type: 'image', mediaType: 'image/jpeg' });
    if (block?.type !== 'image') throw new Error('Expected an image block');
    const payload = Buffer.from(block.base64!, 'base64');
    expect(payload.byteLength).toBeLessThanOrEqual(1_200_000);
    expect((await nativeImage.dimensions(payload)).width).toBe(2048);
    expect(resolved?.content).toBe(`data:image/jpeg;base64,${block.base64}`);

    const [withoutCodec] = await resolveResourceRefs({ ...deps, image: undefined }, ref.refs);
    expect(withoutCodec?.content).toBe(`data:image/jpeg;base64,${Buffer.from(thumbnail).toString('base64')}`);
    const originalPath = repos.blobs.getBlobPath(conn, blobsDir, blob.hash);
    const [unreadableOriginal] = await resolveResourceRefs({ ...deps, readBytes: async path => {
      if (path === originalPath) throw new Error('Original photo is unavailable');
      return readFile(path);
    } }, ref.refs);
    expect(unreadableOriginal?.multimodalBlocks).toEqual(withoutCodec?.multimodalBlocks);
  });

  it('passes through a supported small image when the codec cannot inspect it', async () => {
    const conn = vfs.storage.database('vfs');
    const { vfsRepo: repos, vfsDatabase, logger: log } = vfs.host.ctx;
    const blobsDir = vfsDatabase.blobsDir();
    const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    const bytes = Buffer.from(base64, 'base64');
    const blob = repos.blobs.storeBlob(conn, blobsDir, bytes, 'image/png', 'png');
    const file = repos.files.createFileWithDocDataInFolder(conn, blob.hash, 'Screenshot.png', bytes.length,
      'image', 'image/png', blob.hash, null, null, null, null, null);
    const [resolved] = await resolveResourceRefs({
      conn: () => conn, repos, blobsDir: () => blobsDir, readBytes: readFile, log,
      image: { ...nativeImage, async dimensions() { throw new Error('Codec unavailable'); } },
    }, [repo.getResourceRef(conn, file.id)!]);
    expect(resolved?.content).toBe(`data:image/png;base64,${base64}`);
    expect(resolved?.multimodalBlocks).toEqual([{ type: 'image', mediaType: 'image/png', base64 }]);
  });

  it('resolves image refs from blob bytes instead of short-circuiting on non-image JSON in resources.data (G20)', async () => {
    const conn = vfs.storage.database('vfs');
    const repos = vfs.host.ctx.vfsRepo;
    const blobsDir = vfs.host.ctx.vfsDatabase.blobsDir();
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);
    const expectedBase64 = pngBytes.toString('base64');
    const storedBlob = repos.blobs.storeBlob(conn, blobsDir, pngBytes, 'image/png', 'png');
    const metaResource = repos.resources.createOrReuse(
      conn,
      'image',
      JSON.stringify({ refs: [{ sourceId: 'att_img_json_meta', type: 'image', name: 'turn1.png' }], totalCount: 1, truncated: false }),
      'att_img_json_meta',
      'files',
      { name: 'turn1.png', mimeType: 'image/png', size: pngBytes.length },
    );
    const now = new Date().toISOString();
    conn.run(
      `INSERT INTO files (id, resource_id, blob_hash, type, name, mime_type, size, content_hash, sha256, file_name, status, created_at, updated_at)
       VALUES (?1, ?2, ?3, 'image', 'turn1.png', 'image/png', ?4, ?5, ?5, 'turn1.png', 'active', ?6, ?6)`,
      ['att_img_json_meta', metaResource.resourceId, storedBlob.hash, pngBytes.length, storedBlob.hash, now],
    );

    const raw = repo.getRawResourceContent(conn, blobsDir, repos.files, 'att_img_json_meta', 'image', vfs.host.ctx.logger);
    expect(raw).toBe(expectedBase64);

    const [resolved] = await invoke<ResolvedResource[]>('vfs_resolve_resource_refs', {
      refs: [{
        sourceId: 'att_img_json_meta',
        resourceHash: storedBlob.hash,
        type: 'image',
        name: 'turn1.png',
        injectModes: { image: ['image'] },
      }],
    });
    expect(resolved).toMatchObject({
      sourceId: 'att_img_json_meta',
      found: true,
      content: expectedBase64,
    });
  });

  it('prefers compressed image blob and preserves valid inline base64 while rejecting non-image metadata without blob', () => {
    const conn = vfs.storage.database('vfs');
    const repos = vfs.host.ctx.vfsRepo;
    const blobsDir = vfs.host.ctx.vfsDatabase.blobsDir();
    const compressedBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
    const compressedBlob = repos.blobs.storeBlob(conn, blobsDir, compressedBytes, 'image/jpeg', 'jpg');
    const jsonResource = repos.resources.createOrReuse(
      conn,
      'image',
      '{"refs":[{"sourceId":"att_img_compressed","type":"image"}]}',
      'att_img_compressed',
      'files',
      { name: 'compressed.png', mimeType: 'image/png' },
    );
    const now = new Date().toISOString();
    conn.run(
      `INSERT INTO files (id, resource_id, compressed_blob_hash, type, name, mime_type, size, content_hash, sha256, file_name, status, created_at, updated_at)
       VALUES (?1, ?2, ?3, 'image', 'compressed.png', 'image/png', ?4, ?5, ?5, 'compressed.png', 'active', ?6, ?6)`,
      ['att_img_compressed', jsonResource.resourceId, compressedBlob.hash, compressedBytes.length, compressedBlob.hash, now],
    );
    expect(repo.getRawResourceContent(conn, blobsDir, repos.files, 'att_img_compressed', 'image', vfs.host.ctx.logger))
      .toBe(compressedBytes.toString('base64'));

    const inlineBase64 = Buffer.from('tiny-inline-png-bytes').toString('base64');
    const inlineResource = repos.resources.createOrReuse(conn, 'image', inlineBase64, 'att_img_inline', 'files', null);
    conn.run(
      `INSERT INTO files (id, resource_id, type, name, mime_type, size, content_hash, sha256, file_name, status, created_at, updated_at)
       VALUES (?1, ?2, 'image', 'inline.png', 'image/png', 21, 'hash_inline', 'hash_inline', 'inline.png', 'active', ?3, ?3)`,
      ['att_img_inline', inlineResource.resourceId, now],
    );
    expect(repo.getRawResourceContent(conn, blobsDir, repos.files, 'att_img_inline', 'image', vfs.host.ctx.logger))
      .toBe(inlineBase64);

    const orphanJsonRes = repos.resources.createOrReuse(conn, 'image', '{"refs":[]}', 'att_img_bad_meta', 'files', null);
    conn.run(
      `INSERT INTO files (id, resource_id, type, name, mime_type, size, content_hash, sha256, file_name, status, created_at, updated_at)
       VALUES (?1, ?2, 'image', 'broken.png', 'image/png', 10, 'hash_broken', 'hash_broken', 'broken.png', 'active', ?3, ?3)`,
      ['att_img_bad_meta', orphanJsonRes.resourceId, now],
    );
    expect(repo.getRawResourceContent(conn, blobsDir, repos.files, 'att_img_bad_meta', 'image', vfs.host.ctx.logger))
      .toBeNull();
  });
});
