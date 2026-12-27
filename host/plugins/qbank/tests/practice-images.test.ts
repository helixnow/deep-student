import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
// boundary-allow cross-plugin-impl: exercise question commands and the attachment reader in one migrated host
import { createVfsHost, type VfsHost } from '../../vfs-handlers/tests/harness.ts';
// boundary-allow cross-plugin-impl: use the real attachment settings and mastery services
import memory from '../../memory/index.ts';
// boundary-allow cross-plugin-impl: practice submission records the graded answer through review
import review from '../../review/index.ts';
import type { GeneratedPaper, PracticeAttempt, PracticeDraft, Question, QuestionImage, QuestionListResult } from '../api.ts';
import qbank from '../index.ts';

const now = '2026-01-01T00:00:00Z';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const digest = createHash('sha256').update(Buffer.from(png, 'base64')).digest('hex');
let active: VfsHost | undefined;
async function closeHost() {
  await active?.dispose();
  active = undefined;
}
afterEach(closeHost);

async function fixture() {
  const quiet = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };
  const vfs = await createVfsHost({ plugins: [memory, review, qbank],
    provide: { log: { logger: (target: string) => ({ target, ...quiet }), write() {} } } });
  active = vfs;
  const db = vfs.storage.database('vfs');
  db.run(`INSERT INTO exam_sheets(id,exam_name,status,temp_id,metadata_json,preview_json,created_at,updated_at)
    VALUES ('exam_scan','练习','completed','scan','{}','{}',?1,?1)`, [now]);
  const invoke = <T>(name: string, args: Record<string, unknown>) => vfs.host.invoke(name, args) as Promise<T>;
  const create = (images: QuestionImage[]) => invoke<Question>('qbank_create_question', {
    params: { exam_id: 'exam_scan', content: '如图所示', source_type: 'manual', card_id: 'card_scan',
      question_type: 'single_choice', answer: 'A', options: [{ key: 'A', content: '是' }], images },
  });
  const open = (id: string, selection: { question_ids: string[] } | { paper_id: string }) =>
    invoke<PracticeDraft>('qbank_create_practice', {
      request: { id, scope_id: 'exam_scan', title: '练习', mode: 'sequential', ...selection },
    });
  const read = (image: QuestionImage) => invoke('vfs_get_attachment_content', {
    attachmentId: image.id, expectedImageHash: image.hash,
  });
  const upload = async (): Promise<QuestionImage> => {
    const { sourceId, resourceHash } = await invoke<{ sourceId: string; resourceHash: string }>('vfs_upload_attachment', {
      params: { name: '题图.png', mimeType: 'image/png', base64Content: png },
    });
    expect(resourceHash).toBe(digest);
    return { id: sourceId, name: '题图.png', mime: 'image/png', hash: resourceHash, role: 'question' };
  };
  return { db, invoke, create, open, read, upload, ctx: vfs.host.ctx, storage: vfs.storage };
}

async function groupedImageFixture() {
  const f = await fixture();
  const image = await f.upload();
  const created = await f.create([image]);
  const repo = f.ctx.vfsRepo.questions;
  const input = repo.getQuestion(f.db, created.id);
  if (!input?.images[0]) throw new Error('expected a readable image');
  input.images[0].hash = '';
  input.group_id = 'g';
  const owner = f.db.pluck<string>('SELECT resource_id FROM files WHERE id=?1', [image.id])!;
  f.db.run("INSERT INTO qbank_groups(id,exam_id,label,created_at,updated_at) VALUES ('g','exam_scan','阅读',?1,?1)", [now]);
  f.db.run("INSERT INTO qbank_materials(id,exam_id,content,created_at,updated_at) VALUES ('m','exam_scan','材料',?1,?1)", [now]);
  f.db.run(`INSERT INTO qbank_group_materials(id,exam_id,group_id,material_id,created_at,updated_at)
    VALUES ('link','exam_scan','g','m',?1,?1)`, [now]);
  f.db.run("UPDATE questions SET group_id='g', images_json=?1 WHERE id=?2", [JSON.stringify(input.images), input.id]);
  return { db: f.db, repo, input, owner, image };
}

describe('question images from bank to practice', { timeout: 120_000 }, () => {
  it('recovers a missing fingerprint only from the active space and keeps the original row untouched', async () => {
    const f = await fixture();
    const image = await f.upload();
    const question = await f.create([image]);
    await expect(f.read(question.images[0]!)).resolves.toEqual({ found: true, content: png });
    const raw = JSON.stringify([{ id: image.id, name: '扫描件\\题图.png', mime: image.mime, role: image.role }]);
    f.db.run('UPDATE questions SET images_json=?1 WHERE id=?2', [raw, question.id]);
    const page = await f.invoke<QuestionListResult>('qbank_list_questions', { request: { exam_id: 'exam_scan', page_size: 1 } });
    const detail = await f.invoke<Question>('qbank_get_question', { questionId: question.id });
    const byCard = await f.invoke<Question>('qbank_get_question_by_card_id', { examId: 'exam_scan', cardId: 'card_scan' });
    const draft = await f.open('practice_one', { question_ids: [question.id] });
    const resumed = await f.invoke<PracticeDraft>('qbank_get_practice', { id: draft.id, submitted: false });
    for (const q of [page.questions[0]!, detail, byCard, draft.questions[0]!, resumed.questions[0]!]) {
      expect(q.images).toEqual([image]);
      await expect(f.read(q.images[0]!)).resolves.toEqual({ found: true, content: png });
      expect(JSON.stringify(q)).not.toContain(png);
    }
    expect(f.db.pluck('SELECT images_json FROM questions WHERE id=?1', [question.id])).toBe(raw);
    // Switching spaces releases the process-wide deletion journal first.
    await closeHost();
    const other = await fixture();
    const foreign = await other.create([]);
    other.db.run('UPDATE questions SET images_json=?1 WHERE id=?2', [raw, foreign.id]);
    expect((await other.open('practice_other', { question_ids: [foreign.id] })).questions[0]!.images).toEqual([]);
    await expect(other.read(image)).resolves.toMatchObject({ found: false, content: null });
  });

  it('only recovers missing hashes from active files for questions, materials and new drafts', async () => {
    const f = await fixture();
    const image = await f.upload();
    const question = await f.create([image]);
    const selection = { question_ids: [question.id] };
    const resource = f.db.pluck<string>('SELECT resource_id FROM files WHERE id=?1', [image.id])!;
    const incomplete = JSON.stringify([{ id: image.id, mime: image.mime, role: image.role }]);
    const shared = JSON.stringify([{ id: resource, role: 'material' }]);
    f.db.run("INSERT INTO qbank_groups(id,exam_id,created_at,updated_at) VALUES ('g','exam_scan',?1,?1)", [now]);
    f.db.run(`INSERT INTO qbank_materials(id,exam_id,content,images_json,created_at,updated_at)
      VALUES ('m','exam_scan','材料',?1,?2,?2)`, [shared, now]);
    f.db.run(`INSERT INTO qbank_group_materials(id,exam_id,group_id,material_id,created_at,updated_at)
      VALUES ('link','exam_scan','g','m',?1,?1)`, [now]);
    f.db.run("UPDATE questions SET group_id='g',images_json=?1 WHERE id=?2", [incomplete, question.id]);
    const setState = (status: string, at: string | null) =>
      f.db.run('UPDATE files SET status=?1,deleted_at=?2 WHERE id=?3', [status, at, image.id]);
    setState('deleted', null);
    expect(f.ctx.vfsRepo.files.listDeletedFiles(f.db, 10, 0).map(file => file.id)).toContain(image.id);
    const first = await f.open('practice_deleted', selection);
    expect(first.questions[0]!.images).toEqual([]);
    expect(first.questions[0]!.materials[0]!.images).toEqual([]);
    setState('active', null);
    const restored = await f.open('practice_restored', selection);
    expect(restored.id).not.toBe(first.id);
    expect(restored.questions[0]!.images).toEqual([image]);
    expect(restored.questions[0]!.materials[0]!.images).toEqual([{ ...image, role: 'material' }]);
    await expect(f.read(restored.questions[0]!.images[0]!)).resolves.toEqual({ found: true, content: png });
    for (const [state, at] of [['deleted', null], ['active', now], ['deleted', now], ['archived', null], ['', null]] as const) {
      setState(state, at);
      const detail = await f.invoke<Question>('qbank_get_question', { questionId: question.id });
      const page = await f.invoke<QuestionListResult>('qbank_list_questions', { request: { exam_id: 'exam_scan' } });
      const draft = await f.open(`practice_again_${state || 'empty'}_${at ? 'dated' : 'undated'}`, selection);
      expect(draft.id).not.toBe(restored.id);
      for (const q of [detail, page.questions[0]!, draft.questions[0]!]) {
        expect(q.images).toEqual([]);
        expect(q.materials[0]!.images).toEqual([]);
      }
    }
    const old = await f.invoke<PracticeDraft>('qbank_get_practice', { id: restored.id, submitted: false });
    expect(old.questions[0]!.images).toEqual([image]);
    expect(f.db.pluck('SELECT images_json FROM questions WHERE id=?1', [question.id])).toBe(incomplete);
    expect(f.db.pluck("SELECT images_json FROM qbank_materials WHERE id='m'")).toBe(shared);
  });

  it('checks the owner of direct files and aliases without replacing saved image fingerprints', async () => {
    const f = await fixture();
    const image = await f.upload();
    const question = await f.create([image]);
    const resource = f.db.pluck<string>('SELECT resource_id FROM files WHERE id=?1', [image.id])!;
    f.db.exec('CREATE TABLE IF NOT EXISTS __sync_id_aliases (table_name TEXT, remote_id TEXT, canonical_id TEXT)');
    f.db.run("INSERT INTO __sync_id_aliases(table_name,remote_id,canonical_id) VALUES ('files','att_old',?1)", [image.id]);
    const raw = JSON.stringify([{ id: image.id, role: 'question' }, { id: 'att_old', role: 'question' }, image]);
    f.db.run('UPDATE questions SET images_json=?1 WHERE id=?2', [raw, question.id]);
    const selection = { question_ids: [question.id] };
    const original = await f.open('practice_with_owner', selection);
    expect(original.questions[0]!.images).toEqual([image, image, image]);
    f.db.run('UPDATE resources SET deleted_at=1 WHERE id=?1', [resource]);
    const detail = await f.invoke<Question>('qbank_get_question', { questionId: question.id });
    expect(detail.images).toEqual([image]);
    const draft = await f.open('practice_deleted_owner', selection);
    expect(draft.questions[0]!.images).toEqual([image]);
    const frozen = await f.invoke<PracticeDraft>('qbank_get_practice', { id: original.id, submitted: false });
    expect(frozen.questions[0]!.images).toEqual(original.questions[0]!.images);
    f.db.run('UPDATE resources SET deleted_at=NULL WHERE id=?1', [resource]);
    const restored = await f.open('practice_restored_owner', selection);
    expect(restored.questions[0]!.images).toEqual(original.questions[0]!.images);
    await expect(f.read(restored.questions[0]!.images[0]!)).resolves.toEqual({ found: true, content: png });
    expect(f.db.pluck('SELECT images_json FROM questions WHERE id=?1', [question.id])).toBe(raw);
  });

  it.each([false, true])('keeps image references, files and owners in one snapshot (async writer %s)', async busy => {
    const f = await fixture();
    const image = await f.upload();
    const q = await f.create([image]);
    const raw = JSON.stringify([{ id: image.id, role: image.role }]);
    const owner = f.db.pluck<string>('SELECT resource_id FROM files WHERE id=?1', [image.id])!;
    const peer = f.storage.openFile(f.db.path, { profile: 'vfs', mustExist: true });
    const update = (images: string, status: string, removed: number | null) => peer.transaction(tx => {
      tx.run('UPDATE questions SET images_json=?1 WHERE id=?2', [images, q.id]);
      tx.run('UPDATE files SET status=?1 WHERE id=?2', [status, image.id]);
      tx.run('UPDATE resources SET deleted_at=?1 WHERE id=?2', [removed, owner]);
    });
    let afterRead: (() => void) | undefined;
    let watchedId: string;
    const reader = new Proxy(f.db, {
      get(target, key, receiver) {
        if (key === 'iterate') return () => { throw new Error('nested queries cannot hold an open cursor'); };
        if (key === 'get' || key === 'all') return (...args: Parameters<typeof target.all>) => {
          const result = key === 'get' ? target.get(...args) : target.all(...args);
          const rows = Array.isArray(result) ? result : [result];
          if (afterRead && rows.some(row => row?.id === watchedId)) {
            const commit = afterRead;
            afterRead = undefined;
            commit();
          }
          return result;
        };
        return Reflect.get(target, key, receiver);
      },
    });
    const repo = f.ctx.vfsRepo.questions;
    const reads = [
      () => repo.getQuestion(reader, q.id),
      () => repo.getQuestionByCardId(reader, q.exam_id, 'card_scan'),
      () => repo.listQuestions(reader, q.exam_id, {}, 1, 1).questions[0],
      () => repo.randomQuestions(reader, q.exam_id, {}, [], 1)[0],
      () => repo.canonicalQuestions(reader, q.exam_id)[0],
    ];
    const writer = busy ? await f.db.begin({ behavior: 'deferred' }) : null;
    try {
      for (const read of reads) {
        for (watchedId of [q.id, image.id]) {
          // The image is unavailable both before and after the peer commits.
          update(raw, 'active', 1);
          afterRead = () => watchedId === q.id ? update('[]', 'active', null) : update(raw, 'deleted', null);
          expect(read()?.images).toEqual([]);
          expect(afterRead).toBeUndefined();
          expect(read()?.images).toEqual([]);
          update(raw, 'active', null);
          expect(read()?.images).toEqual([image]);
        }
      }
      const pending = repo.getQuestion(reader, q.id);
      if (!pending?.images[0]) throw new Error('expected a readable image');
      afterRead = () => { throw new Error('interrupted image read'); };
      watchedId = image.id;
      expect(reads[0]!).toThrow('interrupted image read');
      update(raw, 'active', 1);
      expect(reads[0]!()?.images).toEqual([]);
      if (busy) {
        pending.images[0].hash = '';
        let commits = 0;
        const change = () => {
          update(raw, 'active', ++commits % 2 ? null : 1);
          if (commits < 4) afterRead = change;
        };
        afterRead = change;
        expect(() => repo.hydrateQuestionContext(reader, [pending])).toThrow('active async transaction');
        expect(commits).toBe(2);
        expect(pending.images).toEqual([{ ...image, hash: '' }]);
        afterRead = () => update(raw, 'active', null);
        repo.hydrateQuestionContext(reader, [pending]);
        expect(pending.images).toEqual([image]);
        expect(afterRead).toBeUndefined();
      }
      expect(f.db.inTransaction).toBe(false);
    } finally {
      await writer?.rollback();
      f.storage.close(peer);
    }
  });

  it('leaves question images unchanged when a later material query fails inside or outside a transaction', async () => {
    const { db, repo, input, owner } = await groupedImageFixture();
    for (const transactional of [false, true]) {
      const pending = structuredClone(input);
      db.run('UPDATE resources SET deleted_at=?1 WHERE id=?2', [transactional ? 1 : null, owner]);
      const writer = transactional ? await db.begin() : null;
      try {
        const conn = writer ?? db;
        writer?.run('UPDATE resources SET deleted_at=NULL WHERE id=?1', [owner]);
        conn.exec('CREATE TEMP VIEW qbank_group_materials AS SELECT * FROM main.missing_material_source');
        try {
          expect(() => repo.hydrateQuestionContext(conn, [pending])).toThrow('missing_material_source');
        } finally { conn.exec('DROP VIEW temp.qbank_group_materials'); }
      } finally { await writer?.rollback(); }
      expect(pending).toEqual(input);
      if (!transactional) db.run('UPDATE resources SET deleted_at=1 WHERE id=?1', [owner]);
      repo.hydrateQuestionContext(db, [pending]);
      expect(pending.images).toEqual([]);
      expect(pending.group_label).toBe('阅读');
      expect(pending.materials.map(m => m.id)).toEqual(['m']);
    }
  });

  it('propagates schema lookup failures without dropping images or materials on retry', async () => {
    const { db, repo, input, image } = await groupedImageFixture();
    const writer = await db.begin({ behavior: 'deferred' });
    try {
      for (const table of ['files', 'resources', 'qbank_groups', 'qbank_materials', 'qbank_group_materials']) {
        const reader = new Proxy(db, {
          get(target, key, receiver) {
            if (key === 'pluck') return (...args: Parameters<typeof target.pluck>) => {
              if (Array.isArray(args[1]) && args[1][0] === table) return target.pluck('SELECT id FROM missing_lookup');
              return target.pluck(...args);
            };
            return Reflect.get(target, key, receiver);
          },
        });
        const pending = structuredClone(input);
        expect(() => repo.hydrateQuestionContext(reader, [pending])).toThrow('missing_lookup');
        expect(pending).toEqual(input);
        expect(() => repo.getQuestion(reader, input.id)).toThrow('missing_lookup');
        repo.hydrateQuestionContext(db, [pending]);
        expect(pending.images).toEqual([image]);
        expect(pending.materials.map(m => m.id)).toEqual(['m']);
      }
    } finally { await writer.rollback(); }
  });

  it('prefers active resource links without following aliases through a deleted file or resource', async () => {
    const f = await fixture();
    const other = await f.invoke<{ sourceId: string }>('vfs_upload_attachment', { params: {
      name: '旧图.png', mimeType: 'image/png',
      base64Content: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    } });
    const image = await f.upload();
    const question = await f.create([image]);
    const resource = f.db.pluck<string>('SELECT resource_id FROM files WHERE id=?1', [image.id])!;
    f.db.run("UPDATE files SET status='deleted',resource_id=?1 WHERE id=?2", [resource, other.sourceId]);
    f.db.run(`INSERT INTO resources(id,hash,type,source_id,created_at,updated_at,deleted_at) VALUES
      ('res_indirect','first','image',?1,1,1,NULL), ('res_removed','second','image',?2,1,1,1),
      ('res_source','third','image',?3,1,1,NULL)`, [resource, image.id, other.sourceId]);
    f.db.exec('CREATE TABLE IF NOT EXISTS __sync_id_aliases (table_name TEXT, remote_id TEXT, canonical_id TEXT)');
    f.db.run(`INSERT INTO __sync_id_aliases(table_name,remote_id,canonical_id) VALUES
      ('files',?1,?2), ('files','att_legacy',?1), ('resources','res_removed',?3),
      ('resources','res_alias',?3), ('resources','res_before','res_removed')`, [other.sourceId, image.id, resource]);
    const refs = [other.sourceId, 'att_legacy', 'res_removed', 'res_before', 'res_source',
      resource, 'res_alias', 'res_indirect'].map(id => ({ id, role: 'question' }));
    f.db.run('UPDATE questions SET images_json=?1 WHERE id=?2', [JSON.stringify([...refs, image]), question.id]);
    const detail = await f.invoke<Question>('qbank_get_question', { questionId: question.id });
    expect(detail.images).toEqual([image, image, image, image]);
    f.db.run("UPDATE files SET status='deleted' WHERE id=?1", [image.id]);
    const deleted = await f.invoke<Question>('qbank_get_question', { questionId: question.id });
    expect(deleted.images).toEqual([image]);
  });

  it('keeps valid peers, protected roles and shared material photos through paper generation', async () => {
    const f = await fixture();
    const image = await f.upload();
    const question = await f.create([image]);
    const blob = f.ctx.vfsRepo.blobs.storeBlob(f.db, f.ctx.vfsDatabase.blobsDir(), Buffer.from(png, 'base64'), 'image/png', 'png');
    const scan = { id: 'img_scan', name: '', mime: 'image/png', hash: blob.hash, role: 'source' };
    const figure = { id: 'img_figure', hash: blob.hash, role: 'material' };
    const resource = f.db.pluck<string>('SELECT resource_id FROM files WHERE id=?1', [image.id]);
    expect(resource).toMatch(/^res_/);
    f.db.exec('CREATE TABLE IF NOT EXISTS __sync_id_aliases (table_name TEXT, remote_id TEXT, canonical_id TEXT)');
    f.db.run(`INSERT INTO __sync_id_aliases(table_name,remote_id,canonical_id) VALUES
      ('files','att_remote','att_merged'),('files','att_merged',?1),
      ('files','att_loop','att_cycle'),('files','att_cycle','att_loop')`, [image.id]);
    f.db.run("INSERT INTO qbank_groups(id,exam_id,label,position,created_at,updated_at) VALUES ('g','exam_scan','图',0,?1,?1)", [now]);
    f.db.run(`INSERT INTO qbank_materials(id,exam_id,content,images_json,source_refs_json,local_version,created_at,updated_at)
      VALUES ('m','exam_scan','材料',?1,'[]',1,?2,?2)`, [JSON.stringify([null, { id: resource, role: 'material' }, { ...image, role: 'option' }, scan, figure]), now]);
    f.db.run(`INSERT INTO qbank_group_materials(id,exam_id,group_id,material_id,position,created_at,updated_at)
      VALUES ('link','exam_scan','g','m',0,?1,?1)`, [now]);
    const bad = { ...image, hash: '0'.repeat(64), role: 'Answer' };
    f.db.run(`INSERT INTO files(id,file_name,name,mime_type,type,size,sha256,content_hash,created_at,updated_at,deleted_at)
      VALUES ('att_retired','old.png','old.png','image/png','image',1,?1,?1,?2,?2,?2)`, ['b'.repeat(64), now]);
    f.db.run("INSERT INTO __sync_id_aliases(table_name,remote_id,canonical_id) VALUES ('files','att_retired',?1)", [image.id]);
    f.db.run("UPDATE questions SET group_id='g',images_json=?1 WHERE id=?2", [JSON.stringify([
      { id: 'att_remote', role: 'source' }, bad, null, { id: 'att_missing' }, { id: 'att_retired' },
      { id: 'att_remote', hash: bad.hash }, { id: 'att_loop' }, { id: 'img_forged' }, { ...image, id: 'att_bad/escape.png' },
      { ...image, role: 42 }, { ...image, name: 'scans/题图.png' }, scan, figure,
      { ...image, hash: 'x'.repeat(64) }, { ...figure, hash: bad.hash }, { id: 'img_unbound', mime: 'image/png' },
    ]), question.id]);
    const source = () => [
      f.db.pluck('SELECT images_json FROM questions WHERE id=?1', [question.id]),
      f.db.pluck("SELECT images_json FROM qbank_materials WHERE id='m'"),
    ];
    const before = source();
    const page = await f.invoke<QuestionListResult>('qbank_list_questions', { request: { exam_id: 'exam_scan' } });
    const detail = await f.invoke<Question>('qbank_get_question', { questionId: question.id });
    const paper = await f.invoke<GeneratedPaper>('qbank_generate_paper', { request: { exam_id: 'exam_scan', config: {
      title: '试卷', type_selection: {}, shuffle: false, include_answers: false, include_explanations: false, export_format: 'preview',
    } } });
    const draft = await f.open('practice_paper', { paper_id: paper.id });
    const saved = await f.invoke<PracticeDraft>('qbank_save_practice', { request: {
      id: draft.id, revision: draft.revision, answers: { [question.id]: 'A' }, marked_ids: [], current_index: 0, elapsed_seconds: 5,
    } });
    const attempt = await f.invoke<PracticeAttempt>('qbank_submit_practice', { id: draft.id, revision: saved.revision });
    const reopened = await f.invoke<PracticeAttempt>('qbank_get_practice', { id: draft.id, submitted: true });
    expect(attempt.results[0]).toMatchObject({ status: 'correct', source_available: true });
    const snapshot = f.db.one<{ question_snapshot_json: string; material_snapshot_json: string }>(
      'SELECT question_snapshot_json,material_snapshot_json FROM answer_submissions WHERE id=?1',
      [attempt.results[0]!.submission_id!]);
    expect(JSON.parse(snapshot.question_snapshot_json).images).toEqual(detail.images);
    expect(JSON.parse(snapshot.material_snapshot_json)).toEqual(detail.materials);
    expect(source()).toEqual(before);
    for (const q of [page.questions[0]!, detail, paper.questions[0]!, draft.questions[0]!, reopened.questions[0]!]) {
      const imported = [scan, { ...figure, name: '', mime: 'image/png' }];
      expect(q.images).toEqual([{ ...image, role: 'source' }, bad, image, ...imported]);
      expect(q.materials[0]!.images).toEqual([{ ...image, role: 'material' }, { ...image, role: 'option' }, ...imported]);
      await expect(f.read(q.images[0]!)).resolves.toEqual({ found: true, content: png });
      await expect(f.read(q.images[1]!)).resolves.toMatchObject({ found: false, content: null });
      await expect(f.read(q.materials[0]!.images[0]!)).resolves.toEqual({ found: true, content: png });
      await expect(f.read(q.images[3]!)).resolves.toEqual({ found: true, content: png });
      await expect(f.read(q.materials[0]!.images[3]!)).resolves.toEqual({ found: true, content: png });
    }
  });

  it('starts a fresh draft after a reference repair with identical bytes and leaves the old draft frozen', async () => {
    const f = await fixture();
    const image = await f.upload();
    const stale = { ...image, id: 'res_unlinked' };
    const question = await f.create([stale]);
    const selection = { question_ids: [question.id] };
    const first = await f.open('practice_before', selection);
    await expect(f.read(first.questions[0]!.images[0]!)).resolves.toMatchObject({ found: false });
    await f.invoke('qbank_update_question', { request: { question_id: question.id, params: { images: [image] } } });
    const fresh = await f.open('practice_after', selection);
    expect(fresh.id).not.toBe(first.id);
    expect(fresh.questions[0]!.images).toEqual([image]);
    await expect(f.read(fresh.questions[0]!.images[0]!)).resolves.toEqual({ found: true, content: png });
    expect((await f.open('practice_again', selection)).id).toBe(fresh.id);
    const old = await f.invoke<PracticeDraft>('qbank_get_practice', { id: first.id, submitted: false });
    expect(old.questions[0]!.images).toEqual([stale]);
  });
});
