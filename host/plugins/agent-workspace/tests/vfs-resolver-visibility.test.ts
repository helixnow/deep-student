import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import {
  resolveContextRefDataToContent, resolveQuestionImageBlob, resolveVfsRefToBlocks,
  silentVfsResolverLogger, type VfsResolverServices, type VfsResourceRef,
} from '../src/vfs-resolver.ts';
import { createWorkspaceHost } from './host-support.ts';
import { inMemoryVfsDb } from './vfs-support.ts';

let core: Awaited<ReturnType<typeof createWorkspaceHost>>;
let db: SqlExecutor;
const getContent = vi.fn(() => 'Ym9keQ==');
const parse = vi.fn(async () => 'parsed body');
const services = {
  vfsRepo: { files: { getContent, getFile: () => null } },
  docs: { extractTextFromBase64: parse },
} as unknown as VfsResolverServices;
const ref = (type: VfsResourceRef['type'], sourceId: string, name = 'title'): VfsResourceRef =>
  ({ type, sourceId, name, resourceHash: 'version' });
const read = (input: VfsResourceRef, conn = db) =>
  resolveVfsRefToBlocks(conn, '.', input, true, silentVfsResolverLogger, services);

beforeAll(async () => {
  core = await createWorkspaceHost();
  const migration = await core.storage.migrations.migrateSingle('vfs');
  expect(migration.success, migration.error ?? undefined).toBe(true);
  db = core.storage.database('vfs');
}, 30_000);
afterAll(async () => {
  core?.storage.dispose();
  await core?.host.dispose();
});

it('keeps physical page numbers and fills only empty native pages in automatic PDF mode', async () => {
  const native = '\fsecond native\f\fend';
  const ocr = JSON.stringify(['scanned cover', 'second duplicate', 'scanned third', 'end duplicate']);
  db.run(`INSERT INTO files (id,sha256,file_name,size,created_at,updated_at,page_count,extracted_text,ocr_pages_json)
    VALUES ('file_mixed','mixed','mixed.pdf',4,'now','now',4,?,?)`, [native, ocr]);
  const content = async (source: VfsResourceRef) => (await read(source))
    .map(block => block.type === 'text' ? block.text : '').join('');
  for (const type of ['file', 'textbook'] as const) {
    const input = ref(type, 'file_mixed', 'mixed.pdf');
    const auto = await content(input);
    expect(auto).toContain('[PDF@file_mixed:1] mixed.pdf 第1页\nscanned cover');
    expect(auto).toContain('[PDF@file_mixed:2] mixed.pdf 第2页\nsecond native');
    expect(auto).toContain('[PDF@file_mixed:3] mixed.pdf 第3页\nscanned third');
    expect(auto).toContain('[PDF@file_mixed:4] mixed.pdf 第4页\nend');
    expect(auto).not.toContain('duplicate');
    const explicit = await content({ ...input, injectModes: { pdf: ['text'] } });
    expect(explicit).not.toContain('scanned');
    expect(explicit).toContain('[PDF@file_mixed:4] mixed.pdf 第4页\nend');
  }
  db.run("UPDATE files SET ocr_pages_json = ? WHERE id='file_mixed'",
    [JSON.stringify(['end', ' second native ', 'scanned third', 'end'])]);
  const both = await content({ ...ref('file', 'file_mixed', 'mixed.pdf'), injectModes: { pdf: ['text', 'ocr'] } });
  expect(both.match(/second native/g)).toHaveLength(1);
  expect(both).toContain('第1页\nend');
  expect(both).toContain('第3页\nscanned third');
  expect(both).toContain('第4页\nend');
  db.run("UPDATE files SET extracted_text = NULL, ocr_pages_json = ? WHERE id='file_mixed'",
    [JSON.stringify([null, null, 'scanned third', null])]);
  parse.mockResolvedValueOnce(native);
  const fallback = await content(ref('file', 'file_mixed', 'mixed.pdf'));
  expect(fallback).toContain('[PDF@file_mixed:3] mixed.pdf 第3页\nscanned third');
  expect(fallback).toContain('[PDF@file_mixed:4] mixed.pdf 第4页\nend');
});

it('interleaves both sources in page order and rejects mismatched automatic alignment', async () => {
  const ocr = JSON.stringify({ pages: [
    { pageIndex: 1, blocks: [{ text: '中文' }], text: 'hello' }, null,
    { pageIndex: 2, text: 'last' }, { pageIndex: 0, text: 'extra' },
    { pageIndex: 1, text: ' __OCR_FAILED__ ' },
  ] });
  db.run("INSERT INTO files (id,sha256,file_name,size,created_at,updated_at,page_count,extracted_text,ocr_pages_json) VALUES ('file_dual','dual','dual.pdf',4,'now','now',3,?,?)",
    ['first\f\flast', ocr]);
  for (const type of ['file', 'textbook'] as const) {
    const input = ref(type, 'file_dual', 'dual.pdf');
    const both = (await read({ ...input, injectModes: { pdf: ['text', 'ocr'] } }))
      .map(block => block.type === 'text' ? block.text : '').join('');
    expect(both.match(/第\d页\n\S+(?=<\/pdf_page>)/g)).toEqual([
      '第1页\nextra', '第1页\nfirst', '第2页\n中文', '第3页\nlast',
    ]);
    expect(both).not.toContain('__OCR_FAILED__');
  }
  db.exec("UPDATE files SET page_count=5 WHERE id='file_dual'");
  const auto = JSON.stringify(await read(ref('textbook', 'file_dual', 'dual.pdf')));
  expect(auto).not.toContain('中文');
});

it('uses existing OCR only as a default fallback for scanned files and textbooks', async () => {
  db.exec(`INSERT INTO files (id,sha256,file_name,size,created_at,updated_at,ocr_pages_json)
    VALUES ('file_scan','scan','scan.pdf',4,'now','now','[null,"second page"]')`);
  const before = parse.mock.calls.length;
  for (const type of ['file', 'textbook'] as const) {
    const scan = ref(type, 'file_scan', 'scan.pdf');
    const automatic = JSON.stringify(await read(scan));
    expect(automatic).toContain('[PDF@file_scan:2]');
    expect(automatic).toContain('second page');
  }
  expect(parse.mock.calls.length).toBe(before);
  const scan = ref('file', 'file_scan', 'scan.pdf');
  const text = JSON.stringify(await read({ ...scan, injectModes: { pdf: ['text'] } }));
  expect(text).toContain('parsed body');
  expect(text).not.toContain('second page');
  db.exec("UPDATE files SET page_count=3 WHERE id='file_scan'");
  expect(JSON.stringify(await read(scan))).toContain('parsed body');
  parse.mockRejectedValueOnce(new Error('unreadable binary'));
  expect(JSON.stringify(await read(scan))).toContain('second page');
  db.exec("UPDATE files SET extracted_text='native body' WHERE id='file_scan'");
  const native = JSON.stringify(await read(scan));
  expect(native).toContain('native body');
  expect(native).not.toContain('second page');
});

it('filters the referenced note, not its shared body or an explicit historical excerpt', async () => {
  db.exec(`
    INSERT INTO resources (id,hash,type,data,created_at,updated_at)
      VALUES ('shared','n','note','current body',1,1);
    INSERT INTO notes (id,resource_id,title,created_at,updated_at,deleted_at)
      VALUES ('first','shared','removed','now','now','now'),('second','shared','active','now','now',NULL);
  `);
  const first = ref('note', 'first');
  const refs = [first, ref('note', 'second'), { ...ref('retrieval', 'first'), snippet: 'original quote' }];
  const history = async () => (await resolveContextRefDataToContent(
    db, '.', { refs }, false, silentVfsResolverLogger, services)).textContents.join('');
  const mixed = await history();
  expect(mixed).not.toContain('removed');
  expect(mixed).toContain('active');
  expect(mixed.match(/current body/g)).toHaveLength(1);
  db.exec("UPDATE resources SET deleted_at=1 WHERE id='shared'");
  const excerpt = await history();
  expect(excerpt).toContain('original quote');
  expect(excerpt).not.toContain('current body');
  db.exec("UPDATE resources SET deleted_at=NULL WHERE id='shared'; UPDATE notes SET deleted_at=NULL WHERE id='first'");
  expect(await read(first)).toEqual([{ type: 'text', text: '<note title="removed">current body</note>' }]);
});

it('checks each essay, its session and its resource and never returns just a session header', async () => {
  db.exec(`
    INSERT INTO resources (id,hash,type,data,created_at,updated_at,deleted_at)
      VALUES ('a','a','essay','first round',1,1,1),('b','b','essay','second round',1,1,NULL);
    INSERT INTO essay_sessions (id,title,created_at,updated_at) VALUES ('essay_session_s','title','now','now');
    INSERT INTO essays (id,resource_id,session_id,round_number,created_at,updated_at)
      VALUES ('one','a','essay_session_s',1,'now','now'),('two','b','essay_session_s',2,'now','now');
  `);
  const session = ref('essay', 'essay_session_s');
  const body = JSON.stringify(await read(session));
  expect(body).toContain('second round');
  expect(body).not.toContain('first round');
  expect(await read(ref('essay', 'one'))).toEqual([]);
  db.exec("UPDATE essay_sessions SET deleted_at='now' WHERE id='essay_session_s'");
  expect(await read(ref('essay', 'two'))).toEqual([]);
  db.exec("UPDATE essay_sessions SET deleted_at=NULL WHERE id='essay_session_s'; UPDATE essays SET deleted_at='now' WHERE id='two'");
  expect(await read(session)).toEqual([]);
  expect(await read(ref('essay', 'two'))).toEqual([]);
});

it('selects only a live sibling for a resource alias and guards both cached and binary paths', async () => {
  db.exec(`
    INSERT INTO resources (id,hash,type,ocr_text,created_at,updated_at)
      VALUES ('res_file','f','file','private OCR',1,1);
    INSERT INTO files (id,resource_id,sha256,file_name,size,created_at,updated_at,extracted_text,deleted_at)
      VALUES ('file_a','res_file','a','old',4,'now','now','trashed extract','now'),
             ('file_b','res_file','b','copy',4,'now','now','live extract',NULL);
    UPDATE files SET compressed_blob_hash='preview' WHERE id='file_b';
  `);
  const alias = ref('file', 'res_file');
  expect(JSON.stringify(await read(alias))).toContain('live extract');
  expect(resolveQuestionImageBlob(db, { id: 'res_file' })).toEqual(['preview', 'image/png']);
  getContent.mockClear();
  expect(await read(ref('file', 'file_a'))).toEqual([]);
  db.exec("UPDATE resources SET deleted_at=1 WHERE id='res_file'");
  expect(await read(alias)).toEqual([]);
  expect(await read(ref('file', 'file_b', 'doc.pdf'))).toEqual([]);
  expect(await read(ref('textbook', 'file_b'))).toEqual([{ type: 'text', text: '[教材未找到: title]' }]);
  expect(await read({ ...ref('image', 'file_b'), injectModes: { image: ['image', 'ocr'] } }))
    .toEqual([{ type: 'text', text: '[图片加载失败: title]' }]);
  expect(resolveQuestionImageBlob(db, { id: 'file_b' })).toBeNull();
  expect(resolveQuestionImageBlob(db, { hash: 'fixed' })).toEqual(['fixed', 'image/png']);
  expect(getContent).not.toHaveBeenCalled();
  db.exec("UPDATE resources SET deleted_at=NULL WHERE id='res_file'");
  expect(await read(ref('image', 'file_b'))).toEqual([{ type: 'image', mediaType: 'image/png', base64: 'Ym9keQ==' }]);
});

it('drops the parsed result and pending PDF OCR when a file is trashed during extraction', async () => {
  db.exec(`INSERT INTO files (id,sha256,file_name,size,created_at,updated_at,ocr_pages_json)
    VALUES ('standalone','pdf','book.pdf',4,'now','now','["page text"]')`);
  const pdf: VfsResourceRef = { ...ref('file', 'standalone', 'book.pdf'), injectModes: { pdf: ['ocr', 'text'] } };
  const pending = read(pdf);
  expect(parse).toHaveBeenCalledWith('book.pdf', 'Ym9keQ==');
  db.exec("UPDATE files SET deleted_at='now' WHERE id='standalone'");
  expect(await pending).toEqual([]);
  db.exec("UPDATE files SET deleted_at=NULL WHERE id='standalone'");
  const restored = JSON.stringify(await read(pdf));
  expect(restored).toContain('parsed body');
  expect(restored).toContain('page text');
});

it('does not reconstruct removed questions from a stale preview, keeping unrelated legacy cards', async () => {
  db.exec(`
    INSERT INTO exam_sheets (id,status,temp_id,metadata_json,preview_json,created_at,updated_at)
      VALUES ('exam','completed','t','{}','{"pages":[{"cards":[{"id":"c","ocrText":"removed"},{"id":"other","ocrText":"old card"}]}]}','now','now');
    INSERT INTO questions (id,exam_id,card_id,content,created_at,updated_at,deleted_at)
      VALUES ('q','exam','c','formal','now','now','now');
  `);
  const exam = ref('exam', 'exam');
  const legacy = JSON.stringify(await read(exam));
  expect(legacy).not.toContain('removed');
  expect(legacy).toContain('old card');
  db.exec(`UPDATE exam_sheets SET metadata_json='{"question_document_version":2}' WHERE id='exam'`);
  expect(await read(exam)).toEqual([]);
  db.exec("UPDATE questions SET deleted_at=NULL WHERE id='q'");
  expect(JSON.stringify(await read(exam))).toContain('formal');
  db.exec("UPDATE exam_sheets SET deleted_at='now' WHERE id='exam'");
  expect(JSON.stringify(await read(exam))).not.toContain('formal');
});

it('applies deletion columns independently as a legacy database is migrated', async () => {
  const legacy = inMemoryVfsDb();
  try {
    legacy.db.exec(`
      CREATE TABLE resources(id TEXT PRIMARY KEY, data TEXT);
      CREATE TABLE translations(id TEXT PRIMARY KEY, resource_id TEXT, title TEXT);
      INSERT INTO resources VALUES ('tr','{"translated":"visible"}');
      INSERT INTO translations VALUES ('t','tr','translation');
    `);
    const translation = () => read(ref('translation', 't'), legacy.executor);
    expect(JSON.stringify(await translation())).toContain('visible');
    legacy.db.exec("ALTER TABLE translations ADD COLUMN deleted_at TEXT; UPDATE translations SET deleted_at='now'");
    expect(await translation()).toEqual([]);
    legacy.db.exec('UPDATE translations SET deleted_at=NULL; ALTER TABLE resources ADD COLUMN deleted_at INTEGER; UPDATE resources SET deleted_at=1');
    expect(await translation()).toEqual([]);
    legacy.db.exec('UPDATE resources SET deleted_at=NULL');
    expect(JSON.stringify(await translation())).toContain('visible');
  } finally { legacy.close(); }
});

it('rechecks a parsed PDF binding even if the second writer keeps its file id', async () => {
  db.exec(`
    INSERT INTO blobs (hash,relative_path,size,mime_type,ref_count,created_at)
      VALUES ('new-blob','new.pdf',4,'application/pdf',1,1);
    INSERT INTO resources (id,hash,type,data,created_at,updated_at)
      VALUES ('res_rebound','rebound','file',NULL,1,1);
    INSERT INTO files (id,sha256,file_name,size,created_at,updated_at,ocr_pages_json)
    VALUES ('file_parser','old-sha','handout.pdf',4,'now','now','["stored OCR"]')`);
  const pdf: VfsResourceRef = { ...ref('file', 'file_parser', 'handout.pdf'), injectModes: { pdf: ['text', 'ocr'] } };
  const writer = core.storage.openFile(core.storage.database('vfs').path, { profile: 'vfs', mustExist: true });
  try {
    for (const [field, value] of [['sha256', 'new-sha'], ['blob_hash', 'new-blob'], ['resource_id', 'res_rebound']] as const) {
      const before = writer.pluck<string | null>(`SELECT ${field} FROM files WHERE id='file_parser'`);
      const pending = read(pdf);
      writer.run(`UPDATE files SET ${field}=? WHERE id='file_parser'`, [value]);
      expect(await pending).toEqual([]);
      writer.run(`UPDATE files SET ${field}=? WHERE id='file_parser'`, [before ?? null]);
      const restored = JSON.stringify(await read(pdf));
      expect(restored).toContain('parsed body');
      expect(restored).toContain('stored OCR');
    }
  } finally { core.storage.close(writer); }
});

it('finishes a mixed batch using the surviving rounds, questions and live folder locations in their original order', async () => {
  db.exec(`
    INSERT INTO resources (id,hash,type,data,created_at,updated_at)
      VALUES ('res_r1','r1','essay','withdrawn round',1,1),('res_r2','r2','essay','intact round',1,1),
             ('res_note','nested','note','nested body',1,1);
    INSERT INTO folders (id,parent_id,title,created_at,updated_at)
      VALUES ('fld_top',NULL,'parent','now','now'),('fld_nested','fld_top','child','now','now');
    INSERT INTO notes (id,resource_id,title,created_at,updated_at)
      VALUES ('note_nested','res_note','nested','now','now');
    INSERT INTO folder_items(id,folder_id,item_type,item_id,sort_order,created_at)
      VALUES ('fi_note','fld_nested','note','note_nested',0,'now');
    INSERT INTO essay_sessions (id,title,created_at,updated_at) VALUES ('essay_session_batch','rounds','now','now');
    INSERT INTO essays (id,resource_id,session_id,round_number,created_at,updated_at)
      VALUES ('r1','res_r1','essay_session_batch',1,'now','now'),('r2','res_r2','essay_session_batch',2,'now','now');
    INSERT INTO exam_sheets (id,status,temp_id,metadata_json,preview_json,created_at,updated_at)
      VALUES ('exam_batch','completed','t2','{}','{}','now','now');
    INSERT INTO questions (id,exam_id,question_label,content,created_at,updated_at)
      VALUES ('q1','exam_batch','1','old question','now','now');
    INSERT INTO files (id,sha256,file_name,size,created_at,updated_at) VALUES ('file_wait','wait','wait.txt',4,'now','now');
  `);
  const refs = [ref('note', 'res_note'), ref('essay', 'essay_session_batch'), ref('exam', 'exam_batch'),
    { ...ref('retrieval', 'note_nested'), snippet: 'saved excerpt' }, ref('file', 'file_wait', 'wait.txt')];
  const collect = async () => (await resolveContextRefDataToContent(
    db, '.', { refs }, false, silentVfsResolverLogger, services)).textContents;
  const before = await collect();
  expect(before[0]).toContain('nested body');
  const writer = core.storage.openFile(core.storage.database('vfs').path, { profile: 'vfs', mustExist: true });
  try {
    parse.mockImplementationOnce(async () => {
      writer.exec(`UPDATE folders SET deleted_at='now' WHERE id='fld_top';
        UPDATE essays SET deleted_at='now' WHERE id='r1';
        UPDATE questions SET content='updated question' WHERE id='q1'`);
      return 'parsed body';
    });
    const result = await collect();
    expect(result).toEqual(['intact round', 'updated question', 'saved excerpt', 'parsed body']
      .map(value => expect.stringContaining(value)));
    expect(result.join('')).not.toMatch(/withdrawn round|nested body|old question/);
    writer.exec(`UPDATE folders SET deleted_at=NULL WHERE id='fld_top';
      UPDATE essays SET deleted_at=NULL WHERE id='r1';
      UPDATE questions SET content='old question' WHERE id='q1'`);
    expect(await collect()).toEqual(before);
  } finally { core.storage.close(writer); }
});

it('skips damaged preview and OCR entries without shifting valid page numbers or losing the next file', async () => {
  db.exec(`
    INSERT INTO exam_sheets (id,status,temp_id,metadata_json,preview_json,created_at,updated_at)
      VALUES ('exam_old','completed','t3','{}','{"pages":[null,{"cards":[null,{"ocrText":"valid question"}]}]}','now','now');
    INSERT INTO files (id,sha256,file_name,size,created_at,updated_at,ocr_pages_json)
      VALUES ('file_old','old','old.pdf',4,'now','now','{"totalPages":4294967296,"pages":[null,{"blocks":[null,{"text":"valid OCR"}]}]}');
  `);
  const pdf = { ...ref('file', 'file_old', 'old.pdf'), injectModes: { pdf: ['ocr' as const] } };
  const result = await resolveContextRefDataToContent(db, '.', { refs: [ref('exam', 'exam_old'), pdf,
    { ...ref('retrieval', 'saved'), snippet: 'last file' }] }, true, silentVfsResolverLogger, services);
  expect(result.textContents.join('')).toMatch(/valid question[\s\S]*\[PDF@file_old:2\][\s\S]*valid OCR[\s\S]*last file/);
});
