import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedResource, VfsContextRefData, VfsResourceRef } from '../../../../contracts/ipc/generated/L13-vfs-api.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import qbank from '../../qbank/index.ts';
import type { JsonValue } from '../../vfs-repos/api.ts';
import * as repo from '../repository/refs.ts';
import { resolveResourceRefs, type RefDeps } from '../src/refs.ts';
import { createVfsHost, type VfsHost } from './harness.ts';

let vfs: VfsHost;
let db: DatabaseHandle;
let deps: RefDeps;
beforeEach(async () => {
  vfs = await createVfsHost({ plugins: [qbank] });
  const { vfsDatabase, vfsRepo, logger } = vfs.host.ctx;
  db = vfs.storage.database('vfs');
  deps = { conn: () => db, blobsDir: () => vfsDatabase.blobsDir(), readBytes: readFile,
    repos: vfsRepo, log: logger };
}, 120_000);
afterEach(async () => { await vfs?.dispose(); });

const list = (sourceIds: string[]) => vfs.host.invoke('vfs_get_resource_refs',
  { params: { sourceIds } }) as Promise<VfsContextRefData>;
const resolve = (refs: VfsResourceRef[]) =>
  vfs.host.invoke('vfs_resolve_resource_refs', { refs }) as Promise<ResolvedResource[]>;
const note = (content: string) => vfs.host.invoke('vfs_create_note',
  { params: { title: '笔记', content } }) as Promise<{ id: string; resourceId: string; updatedAt: string }>;
const container = async (sourceId: string, refs: VfsResourceRef[], type = 'note') => {
  const data = JSON.stringify({ refs, totalCount: refs.length, truncated: false });
  const result = await vfs.host.invoke('vfs_create_or_reuse', { params: { sourceId, type, data } });
  return (result as { resourceId: string }).resourceId;
};
const hide = (id: string, deleted = true) =>
  db.run('UPDATE resources SET deleted_at=?1 WHERE id=?2', [deleted ? Date.now() : null, id]);

describe('live VFS references', () => {
  it('keeps mixed batches ordered, hides trashed resources and resolves the same refs after restore', async () => {
    const target = await note('private body');
    const tr = deps.repos.translations.createTranslation(db, { source: 'source text', translated: '译文', srcLang: 'en', tgtLang: 'zh' });
    const map = deps.repos.mindmaps.createMindmap(db, { title: '导图', content: '{"root":{"text":"map body"}}' });
    const kept = await note('keep me');
    const sorted = [target, kept, tr, map, target];
    const ids = sorted.map(item => item.id);
    const { refs } = await list(ids);
    expect(refs.map(r => r.sourceId)).toEqual(ids);
    const live = await resolve(refs);
    for (const [i, text] of ['private body', 'keep me', '译文', 'map body', 'private body'].entries()) {
      expect(live[i]?.content).toContain(text);
    }
    for (const item of [target, tr, map]) hide(item.resourceId);
    expect((await list(ids)).refs).toEqual([refs[1]]);
    expect(await resolve(refs)).toEqual(refs.map((ref, i) => i === 1 ? live[i] : { ...ref, path: '', found: false }));
    for (const item of [target, tr, map]) hide(item.resourceId, false);
    expect(await resolve(refs)).toEqual(live);
  });

  it('keeps an explicit retrieval snippet separate from a live lookup of the same source', async () => {
    const target = await note('not part of the quote');
    const ref = repo.getResourceRef(db, target.id)!;
    const quote = { ...ref, type: 'retrieval' as const, snippet: '  selected text  ' };
    const [selected] = await resolve([quote]);
    expect(selected?.content).toBe('selected text');
    expect(selected).not.toHaveProperty('warning');
    hide(target.resourceId);
    expect(await resolve([ref, quote])).toMatchObject([
      { found: false }, { found: true, content: 'selected text' },
    ]);
  });

  it('never turns an absent retrieval excerpt, a conflicting alias or a selection into a full source', async () => {
    const first = await note('private source');
    const second = await note('other source');
    const { refs: [a, b] } = await list([first.id, second.id]);
    const retrieval = { ...a!, type: 'retrieval' as const };
    const quote = { ...retrieval, snippet: ' selected text ' };
    const selection = await vfs.host.invoke('vfs_create_or_reuse', { params: { sourceId: first.id,
      type: 'retrieval', data: JSON.stringify({ text: 'selection', source: { sourceId: first.id } }) } });
    const invalid: VfsResourceRef[] = [
      retrieval, { ...retrieval, snippet: ' \n\t ' }, { ...retrieval, sourceId: first.resourceId, snippet: null },
      { ...retrieval, sourceId: 'legacy', resourceId: first.resourceId },
      { ...a!, type: 'essay' }, { ...a!, type: 'file', sourceId: first.resourceId },
      { ...a!, sourceId: first.resourceId, resourceId: second.resourceId },
      { ...a!, sourceId: (selection as { resourceId: string }).resourceId },
      { ...a!, sourceId: await container(first.id, [b!]) },
      { ...a!, sourceId: await container(first.id, [quote]) },
      { ...a!, sourceId: await container(first.id, [a!, b!]) },
    ];
    const truncated = await vfs.host.invoke<{ resourceId: string }>('vfs_create_or_reuse', { params: {
      type: 'note', sourceId: first.id, data: JSON.stringify({ refs: [a], totalCount: 2, truncated: true }),
    } });
    invalid.push({ ...a!, sourceId: truncated.resourceId });
    const valid = { ...a!, sourceId: await container(first.id, [a!]) };
    const rows = await resolve([quote, ...invalid, valid, a!]);
    expect(rows[0]).toMatchObject({ found: true, content: 'selected text' });
    expect(rows.slice(1, -2)).toEqual(invalid.map(ref => ({
      sourceId: ref.sourceId, resourceHash: ref.resourceHash, name: ref.name, type: ref.type, path: '', found: false,
    })));
    expect(rows.slice(-2).map(item => item.content)).toEqual(['private source', 'private source']);
  });

  it('filters essay rounds by resource and parent session, preserving a shared standalone copy', async () => {
    const { essays } = deps.repos;
    const session = essays.createSession(db, { title: 'Writing' });
    const first = essays.createEssay(db, { sessionId: session.id, content: 'first draft' });
    const last = essays.createEssay(db, { sessionId: session.id, roundNumber: 2, content: 'second draft' });
    const copy = essays.createEssay(db, { content: 'first draft' });
    expect(first.resourceId).toBe(copy.resourceId);
    const ids = [session.id, first.id, last.id, copy.id];
    const { refs } = await list(ids);
    const live = await resolve(refs);
    expect(live[0]?.content).toContain('second draft');
    hide(last.resourceId);
    expect((await list(ids)).refs[0]?.resourceHash).toBe(refs[1]?.resourceHash);
    const filtered = await resolve(refs);
    expect(filtered[0]?.content).toContain('first draft');
    expect(filtered[0]?.content).not.toContain('second draft');
    expect(filtered[2]?.found).toBe(false);
    hide(last.resourceId, false);
    essays.deleteSession(db, session.id);
    expect((await list(ids)).refs).toEqual([refs[3]]);
    expect((await resolve(refs)).map(row => row.found)).toEqual([false, false, false, true]);
    essays.restoreSession(db, session.id);
    expect(await resolve(refs)).toEqual(live);
  });

  it('hides expired and deleted files without loading their inline bytes as a legacy wrapper', async () => {
    const { attachments, files } = deps.repos;
    const bytes = Buffer.from('Complete lesson');
    const params = { name: 'lesson.txt', mimeType: 'text/plain', base64Content: bytes.toString('base64') };
    const { sourceId } = await attachments.uploadBytesWithConn(db, deps.blobsDir(), params, bytes);
    const resourceId = files.getFile(db, sourceId)!.resourceId!;
    const direct = repo.getResourceRef(db, sourceId)!;
    const refs = [direct, { ...direct, sourceId: resourceId }];
    const wrapper = { ...direct, sourceId: await container(sourceId, [direct], 'file') };
    const lookup = vi.spyOn(db, 'get');
    const reads = () => lookup.mock.results.map(call => call.value);
    try {
      expect(files.getContent(db, deps.blobsDir(), sourceId)).toBe(params.base64Content);
      expect(reads()).toContainEqual({ data: params.base64Content });
      const live = await resolve([...refs, wrapper]);
      expect(live.map(row => row.content)).toEqual(Array(3).fill(bytes.toString()));
      const checkHidden = async () => {
        lookup.mockClear();
        expect((await list([sourceId])).refs).toEqual([]);
        expect((await resolve([...refs, wrapper])).every(row => !row.found)).toBe(true);
        expect(repo.getExtractedText(db, sourceId)).toBeNull();
        expect(reads()).not.toContainEqual(expect.objectContaining({ data: params.base64Content }));
      };
      db.run("UPDATE files SET status='expired' WHERE id=?1", [sourceId]);
      await checkHidden();
      db.run("UPDATE files SET status='active' WHERE id=?1", [sourceId]);
      files.deleteFile(db, sourceId);
      await checkHidden();
      files.restoreFile(db, sourceId);
      expect(await resolve([...refs, wrapper])).toEqual(live);
    } finally { lookup.mockRestore(); }
  });

  it('chooses a live owner for a resource alias without redirecting an explicit deleted file', async () => {
    const { files } = deps.repos;
    const file = files.createFile(db, 'source-file', 'old.txt', 42, 'document', 'text/plain');
    db.run('UPDATE files SET extracted_text=?1, ocr_pages_json=?2 WHERE id=?3',
      ['original text', '["original OCR"]', file.id]);
    db.run(`INSERT INTO files (id,resource_id,sha256,file_name,size,created_at,updated_at,extracted_text)
      VALUES ('file_sibling',?1,'sha2','sibling.txt',42,'2026','2026','current text')`, [file.resourceId!]);
    const ref = repo.getResourceRef(db, file.id)!;
    const refs = [ref, { ...ref, sourceId: file.resourceId! }, { ...ref, sourceId: 'legacy', resourceId: file.resourceId! },
      { ...ref, sourceId: 'file_sibling' }];
    expect((await resolve(refs)).map(row => row.name)).toEqual(['old.txt', 'old.txt', 'old.txt', 'sibling.txt']);
    db.run("UPDATE files SET status='expired' WHERE id=?1", [file.id]);
    expect((await resolve(refs)).map(row => row.content)).toEqual([undefined, 'current text', 'current text', 'current text']);
    db.run("UPDATE files SET status='active' WHERE id=?1", [file.id]);
    files.deleteFile(db, file.id);
    const rows = await resolve(refs);
    expect(rows.map(row => row.sourceId)).toEqual(refs.map(r => r.sourceId));
    expect(rows.map(row => row.content)).toEqual([undefined, 'current text', 'current text', 'current text']);
    expect(repo.getOcrPagesText(db, file.id, deps.log)).toBeNull();
    expect(repo.getExtractedText(db, file.resourceId!)).toBe('current text');
    files.restoreFile(db, file.id);
    expect((await resolve([ref]))[0]?.content).toContain('original OCR');
    hide(file.resourceId!);
    expect((await resolve(refs)).every(row => !row.found)).toBe(true);
    expect(repo.getExtractedText(db, file.resourceId!)).toBeNull();
  });

  it('excludes cached PDF text, OCR and page blobs without blocking an independent copy', async () => {
    const { files, blobs } = deps.repos;
    const page = blobs.storeBlob(db, deps.blobsDir(), Buffer.from('page image'), 'image/png', 'png');
    const preview = JSON.stringify({ pages: [{ blobHash: page.hash }] });
    const file = files.createFileWithDocDataInFolder(db, 'source-pdf', 'draft.pdf', 1500, 'document',
      'application/pdf', null, null, null, preview, 'private text'.repeat(100), 1);
    db.run('UPDATE files SET ocr_pages_json=?1 WHERE id=?2', ['["scanned page"]', file.id]);
    const copy = files.copyFile(db, file.id, 'copy.pdf');
    const { refs } = await list([file.id, copy.id]);
    for (const ref of refs) ref.injectModes = { pdf: ['image', 'text', 'ocr'] };
    const live = await resolve(refs);
    expect(live[0]?.content).toContain('private text');
    expect(live[0]?.content).toContain('scanned page');
    expect(live[1]?.multimodalBlocks).toContainEqual({ type: 'image', mediaType: 'image/png',
      base64: Buffer.from('page image').toString('base64') });
    hide(file.resourceId!);
    const hidden = await resolve(refs);
    expect(hidden[0]).toMatchObject({ found: false, path: '' });
    expect(hidden[0]).not.toHaveProperty('content');
    expect(hidden[0]).not.toHaveProperty('multimodalBlocks');
    expect(hidden[1]).toEqual(live[1]);
    hide(file.resourceId!, false);
    expect(await resolve(refs)).toEqual(live);
  });

  it('keeps short native PDF text separate from longer OCR when modes are selected', async () => {
    const file = deps.repos.files.createFileWithDocDataInFolder(db, 'short-pdf', 'note.pdf', 512, 'document',
      'application/pdf', null, null, null, null, 'native', 1);
    db.run('UPDATE files SET ocr_pages_json=?1 WHERE id=?2', ['["longer scanned passage"]', file.id]);
    const ref = repo.getResourceRef(db, file.id)!;
    const [native, ocr, both] = await resolve([
      { ...ref, injectModes: { pdf: ['text'] } }, { ...ref, injectModes: { pdf: ['ocr'] } },
      { ...ref, injectModes: { pdf: ['text', 'ocr'] } },
    ]);
    expect(native?.content).toBe('native');
    expect(ocr?.content).toContain('longer scanned passage');
    expect(ocr?.content).not.toContain('native');
    expect(both?.content).toBe(`${ocr?.content}\n\nnative`);
  });

  it('uses the current question bank on registered IPC and never falls back to a deleted exam preview', async () => {
    const exam = deps.repos.exams.createExamSheet(db, { examName: 'Test', tempId: 'tmp',
      metadataJson: { question_document_version: 2 }, previewJson: { pages: [{ cards: [{ question_label: '1', ocr_text: 'old' }] }] } });
    db.run(`INSERT INTO questions (id,exam_id,question_label,content,created_at,updated_at)
      VALUES ('q_1',?1,'1','current','2026','2026')`, [exam.id]);
    const ref = repo.getResourceRef(db, exam.id)!;
    const [live] = await resolve([ref]);
    expect(live?.content).toContain('current');
    expect(live?.multimodalBlocks).toEqual([{ type: 'text', text: live?.content }]);
    hide(exam.resourceId!);
    expect(await resolve([ref])).toEqual([{ ...ref, path: '', found: false }]);
    hide(exam.resourceId!, false);
    db.run("UPDATE questions SET deleted_at='2026' WHERE id='q_1'");
    const [empty] = await resolve([ref]);
    expect(JSON.parse(empty!.content!)).toMatchObject({ questions: [] });
    expect(JSON.stringify(empty)).not.toContain('old');
    const failed = await resolveResourceRefs({ ...deps, qbank: { contextForRefs() { throw new Error('read failed'); } } }, [ref]);
    expect(failed[0]?.found).toBe(false);
  });

  it('checks the whole batch again when a late page read overlaps a deletion', async () => {
    const target = await note('early');
    const { files, blobs } = deps.repos;
    const page = blobs.storeBlob(db, deps.blobsDir(), Buffer.from('overlap'), 'image/png', 'png');
    const pdf = files.createFileWithDocDataInFolder(db, 'delayed', 'late.pdf', 10, 'document',
      'application/pdf', null, null, null, JSON.stringify({ pages: [{ blobHash: page.hash }] }), null, 1);
    const refs = [repo.getResourceRef(db, target.id)!, { ...repo.getResourceRef(db, pdf.id)!,
      injectModes: { pdf: ['image'] as ['image'] } }];
    let reads = 0;
    const result = await resolveResourceRefs({ ...deps, async readBytes(path) {
      reads++;
      hide(target.resourceId);
      files.deleteFile(db, pdf.id);
      return readFile(path);
    } }, refs);
    expect(reads).toBe(1);
    expect(result.map(row => row.found)).toEqual([false, false]);
  });
});

const storePage = (text: string) =>
  deps.repos.blobs.storeBlob(db, deps.blobsDir(), Buffer.from(text), 'image/png', 'png').hash;
const preview = (text: string) => ({
  pages: [{ blob_hash: storePage(text), cards: [{ question_label: '1', ocr_text: text }] }],
});
const createFolder = (title: string, parentId?: string) =>
  vfs.host.invoke<{ id: string }>('dstu_folder_create', { title, parentId });
const trash = (itemType: string, id: string) => vfs.host.invoke('dstu_soft_delete', { itemType, id });
const restore = (itemType: string, id: string) => vfs.host.invoke('dstu_trash_restore', { itemType, id });
const question = (examId: string, content: string) => vfs.host.invoke<{ id: string }>('qbank_create_question', {
  params: { exam_id: examId, content, images: [{ id: 'img_1', name: 'figure.png', hash: storePage(content), mime: 'image/png' }] },
});

// Interleave a real operation at the first async blob read. Assert its outcome
// separately because the reader deliberately tolerates unavailable images.
async function duringRead(refs: VfsResourceRef[], change: () => unknown): Promise<ResolvedResource[]> {
  const files = vfs.host.ctx.files;
  const read = files.readBytes.bind(files);
  let operation: Promise<unknown> | undefined;
  const spy = vi.spyOn(files, 'readBytes').mockImplementationOnce(async (path, options) => {
    operation = Promise.resolve().then(change);
    await operation;
    return read(path, options);
  });
  try {
    const results = await resolve(refs);
    expect(operation).toBeDefined();
    await operation;
    return results;
  } finally { spy.mockRestore(); }
}

describe('registered VFS references across asynchronous reads', () => {
  it('distinguishes an empty note from missing text and a damaged preview in the same batch', async () => {
    const empty = await note(''), absent = await note('unavailable');
    const jpeg = deps.repos.blobs.storeBlob(db, deps.blobsDir(), Buffer.from('old scan'), 'image/jpeg', 'jpg');
    const previewJson: JsonValue = { pages: [{ blob_hash: jpeg.hash, cards: [
      { ocr_text: 'no <label>' }, { question_label: 'A&B', text: 'body' }, { questionLabel: 'C', content: 'other' },
    ] }] };
    const sheet = deps.repos.exams.createExamSheet(db, { tempId: 'legacy', metadataJson: {}, previewJson });
    const { refs } = await list([absent.id, empty.id, sheet.id, empty.id]);
    db.run('UPDATE resources SET data=NULL WHERE id=?1', [absent.resourceId]);
    db.run("UPDATE exam_sheets SET preview_json='{broken' WHERE id=?1", [sheet.id]);
    const missing = await resolve(refs);
    expect(missing).toEqual(refs.map((ref, index) => index % 2
      ? { ...ref, path: empty.id, found: true, content: '' } : { ...ref, path: '', found: false }));
    deps.repos.exams.updatePreviewJson(db, sheet.id, previewJson);
    const [repaired] = await resolve([refs[2]!]);
    expect(repaired?.multimodalBlocks).toEqual([
      { type: 'image', mediaType: 'image/jpeg', base64: Buffer.from('old scan').toString('base64') },
      { type: 'text', text: '<question label="">no &lt;label&gt;</question>\n'
        + '<question label="A&amp;B">body</question>\n<question label="C">other</question>\n' },
    ]);
  });

  it('counts and expands the same readable folder members even with corrupt legacy metadata', async () => {
    const parent = await createFolder('Mixed');
    const n = await note('survivor');
    await vfs.host.invoke('dstu_move_to_folder', { resourceId: n.id, targetFolderId: parent.id });
    const broken = deps.repos.files.createFileInFolder(db, 'broken', 'legacy.bin', 1, 'document',
      'application/octet-stream', null, null, parent.id);
    db.run('UPDATE files SET mime_type=?1 WHERE id=?2', [Buffer.from([255, 200]), broken.id]);
    const { refs } = await list([n.id]);
    const read = () => vfs.host.invoke('vfs_get_resource_refs', { params: {
      sourceIds: [parent.id], includeFolderContents: true, maxItems: 1,
    } });
    expect(await read()).toEqual({ refs, truncated: false, totalCount: 1 });
    db.run("UPDATE files SET mime_type='application/octet-stream' WHERE id=?1", [broken.id]);
    expect(await read()).toMatchObject({ truncated: true, totalCount: 2 });
  });

  it('isolates malformed title and hash columns before validating the IPC response', async () => {
    const good = await note('live'), broken = await note('unreadable');
    const session = deps.repos.essays.createSession(db, { title: 'writing' });
    const ids = [good.id, broken.id, session.id, good.id];
    const { refs } = await list(ids);
    const original = await resolve(refs);
    const bytes = Buffer.from([255, 239]);
    db.run('UPDATE notes SET title=?1 WHERE id=?2', [bytes, broken.id]);
    db.run('UPDATE essay_sessions SET title=?1 WHERE id=?2', [bytes, session.id]);
    const expected = [original[0], { ...refs[1], path: '', found: false },
      { ...refs[2], path: '', found: false }, original[3]];
    expect(await resolve(refs)).toEqual(expected);
    db.run('UPDATE notes SET title=?1 WHERE id=?2', [refs[1]!.name, broken.id]);
    db.run('UPDATE resources SET hash=?1 WHERE id=?2', [bytes, broken.resourceId]);
    expect((await list(ids)).refs).toEqual([refs[0], refs[3]]);
    expect(await resolve(refs)).toEqual(expected);
    db.run('UPDATE resources SET hash=?1 WHERE id=?2', [refs[1]!.resourceHash, broken.resourceId]);
    db.run('UPDATE essay_sessions SET title=?1 WHERE id=?2', [refs[2]!.name, session.id]);
    expect(await resolve(refs)).toEqual(original);
  });

  it('drops outdated material and images when a question group changes during a read', async () => {
    const sheet = deps.repos.exams.createExamSheet(db, { tempId: 'groups',
      metadataJson: { question_document_version: 2 }, previewJson: preview('retired') });
    await question(sheet.id, 'shared figure');
    await question(sheet.id, 'other figure');
    const images = [{ id: 'img_shared', name: 'figure.png', hash: storePage('shared figure'), mime: 'image/png' }];
    db.run(`INSERT INTO qbank_materials(id,exam_id,content,images_json,created_at,updated_at)
      VALUES ('mat',?1,'passage',?2,'2026','2026')`, [sheet.id, JSON.stringify(images)]);
    db.run(`INSERT INTO qbank_groups(id,exam_id,label,created_at,updated_at)
      VALUES ('grp',?1,'reading','2026','2026')`, [sheet.id]);
    db.run(`INSERT INTO qbank_group_materials(id,exam_id,group_id,material_id,created_at,updated_at)
      VALUES ('lnk',?1,'grp','mat','2026','2026')`, [sheet.id]);
    db.run("UPDATE questions SET group_id='grp' WHERE exam_id=?1", [sheet.id]);
    const { refs } = await list([sheet.id]);
    const missing = [{ ...refs[0], found: false, path: '' }];
    const revised = await duringRead(refs, () => vfs.host.invoke('qbank_update_material', {
      materialId: 'mat', content: 'revised', expectedVersion: 1,
    }));
    expect(revised).toEqual(missing);
    const [live] = await resolve(refs);
    expect(live?.content).toContain('revised');
    expect(live?.multimodalBlocks?.map(b => b.type)).toEqual(['text', 'image', 'image']);
    expect(await duringRead(refs, () => vfs.host.invoke('qbank_delete_group', {
      groupId: 'grp', mode: 'delete_members', expectedVersion: 1,
    }))).toEqual(missing);
    const [empty] = await resolve(refs);
    expect(JSON.parse(empty!.content!)).toMatchObject({ groups: [], materials: [], questions: [] });
    expect(empty?.multimodalBlocks).toEqual([{ type: 'text', text: empty!.content }]);
  });

  it.each([false, true])('withdraws the last question without resurrecting legacy pages (v2=%s)', async canonical => {
    const exam = deps.repos.exams.createExamSheet(db, { examName: 'Sheet', tempId: 'exam',
      metadataJson: canonical ? { question_document_version: 2 } : {}, previewJson: preview('old scan') });
    const q = await question(exam.id, 'withdrawn');
    const { refs: [ref] } = await list([exam.id]);
    const [live] = await resolve([ref!]);
    expect(live?.content).toContain('withdrawn');
    expect(live?.multimodalBlocks?.[1]?.base64).toBe(Buffer.from('withdrawn').toString('base64'));
    const during = await duringRead([ref!], () => vfs.host.invoke('qbank_delete_question', { questionId: q.id }));
    expect(during).toEqual([{ ...ref, path: '', found: false }]);
    const [empty] = await resolve([ref!]);
    if (canonical) expect(JSON.parse(empty!.content!).questions).toEqual([]);
    else expect(empty).toEqual({ ...ref, path: '', found: false });
    expect(JSON.stringify(empty)).not.toContain('old scan');
    expect(JSON.stringify(empty)).not.toContain(Buffer.from('old scan').toString('base64'));
    await question(exam.id, 'new question');
    expect((await resolve([ref!]))[0]?.content).toContain('new question');
  });

  it('uses the selected sheet for text and images even when a sibling updates their shared resource', async () => {
    const initial = preview('own <scan>');
    const create = (name: string) => deps.repos.exams.createExamSheet(db, {
      examName: name, tempId: name, metadataJson: {}, previewJson: initial,
    });
    const a = create('First'), b = create('Second');
    expect(a.resourceId).toBe(b.resourceId);
    const { refs: [first, second] } = await list([a.id, b.id]);
    const alias = { ...first!, sourceId: a.resourceId! };
    const original = await resolve([first!, alias]);
    expect(original[0]?.content).toContain('own <scan>');
    expect(original[0]?.multimodalBlocks?.[1]?.text).toContain('own &lt;scan&gt;');
    deps.repos.exams.updatePreviewJson(db, b.id, preview('only second'));
    expect((await resolve([second!]))[0]?.content).toContain('only second');
    await trash('exam', b.id);
    expect(await resolve([first!, alias])).toEqual(original);
    const [flight, after] = await duringRead([first!, alias], () => question(a.id, 'first formal question'));
    expect(flight).toEqual({ ...first, path: '', found: false });
    expect(after?.content).toContain('first formal question');
    expect(JSON.stringify(after)).not.toContain('own &lt;scan&gt;');
  });

  it('refreshes earlier note and essay content and isolates failed exams without shifting adjacent rows', async () => {
    const n = await note('old note');
    const session = deps.repos.essays.createSession(db, { title: 'Drafts' });
    const child = deps.repos.essays.createEssay(db, { sessionId: session.id, content: 'removed draft' });
    const good = deps.repos.exams.createExamSheet(db, { tempId: 'ok', metadataJson: {}, previewJson: preview('valid') });
    const bad = deps.repos.exams.createExamSheet(db, { tempId: 'broken', metadataJson: {}, previewJson: preview('no fallback') });
    db.run("UPDATE exam_sheets SET metadata_json='{' WHERE id=?1", [bad.id]);
    const { refs: [direct, parent, round, invalid, page] } = await list([n.id, session.id, child.id, bad.id, good.id]);
    const wrapper = { ...direct!, sourceId: await container(n.id, [direct!]) };
    const alias = { ...direct!, sourceId: n.resourceId };
    const rows = [direct!, wrapper, alias, parent!, round!, invalid!, page!, direct!];
    const result = await duringRead(rows, async () => {
      await vfs.host.invoke('vfs_update_note', { id: n.id, params: { content: 'new note', expectedUpdatedAt: n.updatedAt } });
      await trash('essay', child.id);
    });
    expect(result.map(r => r.found)).toEqual([true, true, false, true, false, false, true, true]);
    expect(result.map(r => r.sourceId)).toEqual(rows.map(r => r.sourceId));
    expect(result[0]?.content).toBe('new note');
    expect(result[1]?.content).toBe('new note');
    expect(result[6]?.content).toContain('valid');
    expect(JSON.stringify(result)).not.toMatch(/old note|removed draft|no fallback/);
    await restore('essay', child.id);
    db.run("UPDATE exam_sheets SET metadata_json='{}' WHERE id=?1", [bad.id]);
    const retried = await resolve(rows);
    expect(retried[3]?.content).toContain('removed draft');
    expect(retried[5]?.content).toContain('no fallback');
  });

  it('follows a nested move and suppresses only unavailable paths, including an ancestor-only tombstone', async () => {
    const parent = await createFolder('Parent'), child = await createFolder('Child', parent.id);
    const target = await createFolder('Target');
    const sheet = deps.repos.exams.createExamSheet(db, { tempId: 'nested', folderId: child.id,
      metadataJson: {}, previewJson: preview('old preview') });
    await question(sheet.id, 'live question');
    const { refs: [ref] } = await list([sheet.id]);
    const containerRef = { ...ref!, sourceId: await container(sheet.id, [ref!], 'exam') };
    const rows = [ref!, containerRef];
    const moved = await duringRead(rows, () => vfs.host.invoke('dstu_move', { src: child.id, dst: target.id }));
    expect(moved.map(r => r.path)).toEqual(rows.map(() => `Target/Child/${sheet.id}`));
    const revoked = await duringRead([containerRef, ref!], () => hide(containerRef.sourceId));
    expect(revoked[0]?.found).toBe(false);
    expect(revoked[1]).toEqual(moved[0]);
    hide(containerRef.sourceId, false);
    db.run("UPDATE folders SET deleted_at='2026' WHERE id=?1", [target.id]);
    expect(await vfs.host.invoke('vfs_get_resource_refs', { params: {
      sourceIds: [child.id, sheet.id], includeFolderContents: true,
    } })).toEqual({ refs: [], totalCount: 0, truncated: false });
    const missing = rows.map(r => ({ ...r, path: '', found: false }));
    expect(await resolve(rows)).toEqual(missing);
    db.run('UPDATE folders SET deleted_at=NULL WHERE id=?1', [target.id]);
    expect(await duringRead(rows, () => trash('folder', target.id))).toEqual(missing);
    await restore('folder', target.id);
    expect(await resolve(rows)).toEqual(moved);
  });

  it('drops replaced document and PDF bytes, page OCR and warnings, then reads the current content on retry', async () => {
    const { files } = deps.repos;
    const doc = files.createFile(db, 'original-document', 'draft.txt', 10, 'document', 'text/plain');
    const edit = (text: string) => vfs.host.invoke('vfs_update_file_content', { params: {
      fileId: doc.id, base64Content: Buffer.from(text).toString('base64'), syncOriginalPath: false,
    } });
    await edit('old document');
    const pdf = files.createFileWithDocDataInFolder(db, 'original-pdf', 'sheet.pdf', 10, 'document', 'application/pdf',
      null, null, null, JSON.stringify({ pages: [{ blobHash: storePage('old image') }] }), null, 1);
    files.updatePdfOcrPages(db, pdf.id, '["old OCR"]');
    const { refs: [file, page] } = await list([doc.id, pdf.id]);
    page!.injectModes = { pdf: ['image', 'ocr'] };
    const rows = [file!, page!];
    const flight = await duringRead(rows, async () => {
      await edit('new document');
      files.updatePdfPreviewOnly(db, pdf.id, JSON.stringify({ pages: [{ compressedBlobHash: storePage('new image') }] }));
      files.updatePdfOcrPages(db, pdf.id, '["new OCR"]');
    });
    expect(flight).toEqual(rows.map(({ sourceId, type, resourceHash, name }) =>
      ({ sourceId, type, resourceHash, name, path: '', found: false })));
    const [current, updated] = await resolve(rows);
    expect(current?.content).toContain('new document');
    expect(updated?.content).toContain('new OCR');
    expect(updated?.multimodalBlocks?.[1]?.base64).toBe(Buffer.from('new image').toString('base64'));
  });

  it('preserves requested text during background rendering and uses the latest fallback warning', async () => {
    const { files, resources, exams } = deps.repos;
    const image = files.createFile(db, 'ocr', 'scan.png', 10, 'image', 'image/png');
    resources.saveOcrText(db, image.resourceId!, 'image text');
    const text = 'ready text'.repeat(120);
    const pdf = files.createFileWithDocDataInFolder(db, 'text', 'ready.pdf', 10, 'document', 'application/pdf',
      null, null, null, null, text, 3);
    const pending = files.createFileWithDocDataInFolder(db, 'pending', 'pending.pdf', 10, 'document', 'application/pdf',
      null, null, null, null, null, 1);
    const sheet = exams.createExamSheet(db, { tempId: 'late', metadataJson: {}, previewJson: preview('later') });
    const { refs } = await list([image.id, pdf.id, pending.id, sheet.id]);
    refs[0]!.injectModes = { image: ['ocr'] };
    refs[1]!.injectModes = { pdf: ['text'] };
    refs[2]!.injectModes = { pdf: ['image'] };
    const [scan, ready, failed] = await duringRead(refs, () => {
      files.updateCompressedBlobHash(db, image.id, storePage('compressed'));
      files.updatePdfPreviewOnly(db, pdf.id, JSON.stringify({ pages: [{ blobHash: storePage('new page') }] }));
      db.run("UPDATE files SET processing_status='completed_with_issues', page_count=4 WHERE id=?1", [pending.id]);
    });
    expect(scan?.content).toContain('image text');
    expect(ready?.content).toBe(text);
    expect(failed?.content).toBe('[文档: pending.pdf，共 4 页]');
    expect(failed?.warning).toContain('提取失败');
  });
});

describe('synced file references', () => {
  it('labels sparse images and OCR with their original page numbers and the same alias', async () => {
    const { files } = deps.repos;
    const page = { pageIndex: 2, blobHash: storePage('third'), width: 10, height: 10, mimeType: 'image/png' };
    const previewJson = JSON.stringify({ pages: [page], totalPages: 4, renderDpi: 72, renderedAt: '2026' });
    const file = files.createFileWithDocDataInFolder(db, 'sparse', 'scan.pdf', 10, 'document',
      'application/pdf', null, null, null, previewJson, null, 4);
    files.updatePdfOcrPages(db, file.id, JSON.stringify(['one', null, '<three>', 'four']));
    const { refs: [ref] } = await list([file.id]);
    const sourceId = file.resourceId!;
    const [result] = await resolve([{ ...ref!, sourceId, injectModes: { pdf: ['image', 'ocr'] } }]);
    expect(result?.multimodalBlocks).toEqual([
      { type: 'text', text: '<page number="1">one</page>' },
      { type: 'text', text: `<pdf_page name="scan.pdf" source_id="${sourceId}" page="3">[PDF@${sourceId}:3] scan.pdf 第3页</pdf_page>` },
      { type: 'image', mediaType: 'image/png', base64: Buffer.from('third').toString('base64') },
      { type: 'text', text: '<page number="3">&lt;three&gt;</page>' },
      { type: 'text', text: '<page number="4">four</page>' },
    ]);
  });

  it('retains original wire IDs and stops at local rows, including tombstones, on each alias hop', async () => {
    const { files } = deps.repos;
    const a = files.createFile(db, 'file-a', 'a.txt', 1, 'document', 'text/plain');
    const b = files.createFile(db, 'file-b', 'b.txt', 1, 'document', 'text/plain');
    files.setMediaExtractedTextWithConn(db, a.id, 'A');
    files.setMediaExtractedTextWithConn(db, b.id, 'B');
    db.exec(`CREATE TABLE IF NOT EXISTS __sync_id_aliases (
      table_name TEXT NOT NULL, remote_id TEXT NOT NULL, canonical_id TEXT NOT NULL,
      PRIMARY KEY(table_name, remote_id))`);
    const link = (table: string, old: string, current: string) => db.run(
      'INSERT INTO __sync_id_aliases(table_name,remote_id,canonical_id) VALUES (?1,?2,?3)', [table, old, current]);
    link('files', 'att_older', 'file_old');
    link('files', 'file_old', a.id);
    link('resources', 'res_old', a.resourceId!);
    // Left over from a previous merge. The user's local A now has its own identity.
    link('files', a.id, b.id);
    link('resources', a.resourceId!, b.resourceId!);
    link('files', 'file_x', 'file_y');
    link('files', 'file_y', 'file_x');
    const ids = ['att_older', 'file_old', a.id];
    const { refs } = await list(ids);
    expect(refs.map(r => r.sourceId)).toEqual(ids);
    db.run('UPDATE resources SET ref_count=7 WHERE id=?1', [a.resourceId!]);
    const count = () => vfs.host.invoke('vfs_get_resource_ref_count', { sourceId: 'att_older' });
    expect(await count()).toBe(7);
    const rows = [...refs, { ...refs[0]!, sourceId: 'res_old' },
      { ...refs[0]!, sourceId: 'legacy', resourceId: 'res_old' },
      { ...refs[0]!, sourceId: 'file_x', resourceId: b.resourceId },
      { ...refs[0]!, sourceId: 'file_missing', resourceId: b.resourceId }];
    const before = await resolve(rows);
    expect(before.map(r => r.content)).toEqual(['A', 'A', 'A', 'A', 'A', undefined, undefined]);
    expect(before.map(r => r.sourceId)).toEqual(rows.map(r => r.sourceId));
    await trash('file', a.id);
    expect(await count()).toBe(0);
    expect((await resolve(rows)).every(r => !r.found)).toBe(true);
    await restore('file', a.id);
    expect(await count()).toBe(7);
    expect(await resolve(rows)).toEqual(before);

    const saved = await container(a.id, [refs[2]!], 'file');
    const handles = [...rows, { ...refs[2]!, sourceId: saved }, { ...refs[2]!, sourceId: a.resourceId! }];
    expect((await resolve(handles)).slice(-2).map(row => row.content)).toEqual(['A', 'A']);
    files.deleteFile(db, a.id);
    files.purgeFileWithConn(db, a.id, deps.blobsDir());
    expect((await list(ids)).refs).toEqual([]);
    expect(await count()).toBe(0);
    expect((await resolve(handles)).every(row => !row.found && !row.content)).toBe(true);
    expect((await resolve((await list([b.id])).refs))[0]?.content).toBe('B');
  });
});
