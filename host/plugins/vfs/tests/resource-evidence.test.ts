import { describe, expect, it } from 'vitest';
import { createGroupWithConn, createSessionWithConn, updateSessionGroupWithConn } from '../../chat/api.ts';
import type { BuiltinResourceExecutor } from '../src/tools/resource-executor.ts';
import { hit, response, retrievalHost } from './retrieval-host.ts';

type Host = Awaited<ReturnType<typeof retrievalHost>>;
const a = 'fld_course_a', b = 'fld_course_b';

function fixture(h: Host) {
  const { ctx } = h.host;
  const sid = h.context().session_id;
  const db = ctx.vfsDatabase.getConnSafe(), chat = ctx.chatSession.database.getConnSafe();
  const common = { persistStatus: 'active' as const, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' };
  for (const [id, folderId] of [['course_a', a], ['course_b', b]] as const) {
    ctx.vfsRepo.folders.createFolder(db, { id: folderId, title: id, isExpanded: true, isFavorite: false,
      sortOrder: 0, createdAt: Date.now(), updatedAt: Date.now() });
    createGroupWithConn(chat, { id, name: id, rootFolderId: folderId, defaultSkillIds: [],
      pinnedResourceIds: [folderId], sortOrder: 0, ...common });
    ctx.vfsRepo.studySpaces.upsertProfile(db, { spaceId: id, rootFolderId: folderId, memoryScope: 'space_isolated' });
  }
  createSessionWithConn(chat, { id: sid, mode: 'chat', groupId: 'course_a', titleLocked: false, ...common });
  const resolve = () => ctx.chatRetrievalScope.resolveTurnStudyContext!(ctx.chatSession.database, sid);
  const executor = ctx.agentTools.toolExecutors().find(e => e.name() === 'BuiltinResourceExecutor'
    && e.canHandle('resource_read')) as BuiltinResourceExecutor;
  const run = (name: string, args: Record<string, unknown>, initial = resolve()) => {
    const context = { ...h.context(), study_context_resolution: initial,
      round_id: 'round', skill_state_version: 1, emitToolCallStart() {}, saveToolBlock() {} };
    const call = { id: name, name, arguments: args };
    return name === 'rag_search' ? h.executor.execute(call, context) : executor.execute(call, context);
  };
  const add = (title: string, folderId: string) => {
    const content = 'cobalt body ' + title;
    const note = ctx.notes.repository.createNoteInFolder({ title: 'cobalt ' + title, content }, folderId, db);
    const result = hit(note.resourceId);
    Object.assign(result.hit, { sourceId: note.id, title: note.title, text: content, folderId });
    return { ...note, result, content };
  };
  const local = add('local', a), shared = add('shared', b), hidden = add('hidden', b);
  h.search.mockResolvedValue(response([local.result, shared.result, hidden.result]));
  const mount = (itemId: string, itemType: 'folder' | 'note' | 'file') => ctx.vfsRepo.studySpaces.addMount(db,
    { spaceId: 'course_a', targetFolderId: a, itemType, itemId });
  const revoke = (id: string) => expect(ctx.vfsRepo.studySpaces.removeMount(db, { mountId: id })).toBe(true);
  const read = (resource_id: string, initial = resolve()) => run('resource_read', { resource_id }, initial);
  return { ctx, sid, db, resolve, run, local, shared, hidden, mount, revoke, read, evidence: ctx.vfs.evidence!,
    move: () => updateSessionGroupWithConn(chat, sid, 'course_b') };
}

describe('Live VFS authority and source versions', () => {
  it('intersects resources, not grant paths, across catalogs, reads, evidence checks and ranked sources', async () => {
    const h = await retrievalHost();
    try {
      const { run, read, resolve, local, shared, hidden, mount, revoke, evidence, sid } = fixture(h);
      async function check(initial: ReturnType<typeof resolve>, withItem: boolean, withFolder: boolean) {
        const expected = [local, ...(withItem ? [shared] : []), ...(withFolder ? [hidden] : [])];
        for (const name of ['resource_list', 'resource_search', 'rag_search']) {
          const result = await run(name, { query: 'cobalt', top_k: 8, enable_reranking: false }, initial);
          expect(result.success, result.error ?? '').toBe(true);
          type Row = { evidence?: { resourceId: string } };
          const output = result.output as { items?: Row[]; sources?: Row[] };
          const rows = output.items ?? output.sources ?? [];
          expect(rows.flatMap(r => r.evidence ? [r.evidence.resourceId] : []).sort(), name)
            .toEqual(expected.map(n => n.resourceId).sort());
          for (const row of rows.filter(r => r.evidence)) {
            expect(evidence.verifyPayload(JSON.parse(JSON.stringify(row)))).toBe(true);
            expect(evidence.verifyPayload({ ...row, snippet: 'foreign snippet' })).toBe(false);
          }
          if (!withFolder) expect(JSON.stringify(output)).not.toContain(hidden.title);
          if (!withItem) expect(JSON.stringify(output)).not.toContain(shared.title);
        }
        const folders = await run('folder_list', { recursive: true }, initial);
        expect(folders.success).toBe(true);
        expect(JSON.stringify(folders.output).includes(b)).toBe(withFolder);
        for (const note of [local, shared, hidden]) {
          const allowed = expected.includes(note);
          for (const id of [note.id, note.resourceId]) {
            const result = await read(id, initial);
            expect(result.success, id).toBe(allowed);
            expect(!!evidence.current(sid, id, initial)).toBe(allowed);
            expect(!!evidence.read(sid, id, initial)).toBe(allowed);
          }
        }
      }
      const before = resolve();
      const item = mount(shared.id, 'note');
      const single = resolve();
      await check(before, false, false);
      await check(single, true, false);
      const folder = mount(b, 'folder');
      revoke(item.id);
      await check(single, true, false);
      const full = resolve();
      await check(full, true, true);
      const again = mount(shared.id, 'note');
      revoke(folder.id);
      await check(full, true, false);
      revoke(again.id);
      await check(full, false, false);
      await check(single, false, false);
    } finally { await h.dispose(); }
  });

  it('reports a changed, pending, indexed, stale or disabled revision without promising a search hit', async () => {
    const h = await retrievalHost();
    try {
      const { ctx, read, resolve, local, db, evidence, sid, move } = fixture(h);
      const initial = resolve();
      const old = evidence.current(sid, local.id, initial);
      expect(old).toMatchObject({ resourceId: local.resourceId, sourceId: local.id, resourceType: 'notes' });
      expect(evidence.current('unknown', local.id)).toBeNull();
      expect(evidence.current(sid, local.resourceId, initial)).toEqual(old);
      const original = evidence.read(sid, local.id, initial)!;
      expect(evidence.verifyPayload(original)).toBe(true);
      expect(evidence.verifyPayload({ ...original, content: 'unrelated content' })).toBe(false);
      expect(evidence.verifyPayload({ ...original, evidence: {} })).toBe(false);
      const info = () => evidence.read(sid, local.id, initial)?.evidence;
      expect(info()).toMatchObject({ textCoverage: 'missing', vectorCoverage: 'missing', revision: old!.revision });
      const content = 'revised cobalt note';
      const edited = ctx.notes.repository.updateNote(local.id, { content }, db);
      expect(evidence.current(sid, local.resourceId, initial)).toBeNull();
      expect((await read(local.resourceId, initial)).success).toBe(false);
      const now = evidence.current(sid, local.id, initial);
      expect(now?.revision).not.toBe(old!.revision);
      expect(info()).toMatchObject({ textCoverage: 'missing', revision: now!.revision });
      ctx.vfsRepo.embeddingUnits.create(db, { resourceId: edited.resourceId, unitIndex: 0,
        textContent: content, textSource: 'native', imageBlobHash: null, imageMimeType: null });
      expect(info()).toMatchObject({ textCoverage: 'available', vectorCoverage: 'unverified' });
      db.run("UPDATE vfs_index_units SET text_content = 'outdated' WHERE resource_id = ?", [edited.resourceId]);
      expect(info()).toMatchObject({ textCoverage: 'stale', vectorCoverage: 'stale' });
      ctx.vfsRepo.indexStates.markDisabledWithReason(db, edited.resourceId, 'withdrawn');
      expect(info()).toMatchObject({ textCoverage: 'disabled', vectorCoverage: 'disabled' });
      move();
      expect(evidence.current(sid, local.id, initial)).toBeNull();
      expect(evidence.read(sid, local.id, initial)).toBeNull();
      expect((await read(local.id, initial)).success).toBe(false);
    } finally { await h.dispose(); }
  });

  it('authorizes the exact live exam and file entity and refuses unknown and out-of-scope ids', async () => {
    const h = await retrievalHost();
    try {
      const { ctx, db, evidence, sid, resolve, mount, revoke } = fixture(h);
      const makeExam = (folderId: string) => ctx.vfsRepo.exams.createExamSheet(db, { examName: 'assessment',
        tempId: 'temp_' + folderId, metadataJson: {}, previewJson: { folderId }, status: 'completed', folderId });
      const authorized = makeExam(a), hidden = makeExam(b);
      const exam = evidence.current(sid, authorized.id);
      expect(exam).toMatchObject({ sourceId: authorized.id, resourceType: 'exams' });
      expect(evidence.current(sid, exam!.resourceId)).toEqual(exam);
      expect(evidence.current(sid, hidden.id)).toBeNull();
      expect(evidence.current(sid, 'exam_unknown')).toBeNull();
      const file = ctx.vfsRepo.files.createFileWithDocDataInFolder(db, 'test-pdf', 'cobalt.pdf', 450, 'document',
        'application/pdf', null, null, b, null, 'cobalt PDF evidence', 65);
      expect(evidence.current(sid, file.id)).toBeNull();
      const link = mount(file.id, 'file');
      const initial = resolve();
      const bound = evidence.current(sid, file.id, initial);
      expect(bound).toMatchObject({ sourceId: file.id, resourceType: 'files' });
      expect(evidence.current(sid, bound!.resourceId, initial)).toEqual(bound);
      expect(JSON.stringify(evidence.read(sid, file.id, initial))).toContain('cobalt PDF evidence');
      revoke(link.id);
      expect(evidence.current(sid, file.id, initial)).toBeNull();
      expect(evidence.read(sid, bound!.resourceId, initial)).toBeNull();
    } finally { await h.dispose(); }
  });

  it('drops a file moved before ranking and an overwritten file before delivery', async () => {
    const h = await retrievalHost();
    try {
      const { ctx, db, run, local } = fixture(h);
      const makeFile = (name: string) => {
        const file = ctx.vfsRepo.files.createFileWithDocDataInFolder(db, name, name + '.pdf', 450, 'document',
          'application/pdf', null, null, a, null, name, 1);
        const match = hit(file.resourceId!);
        Object.assign(match.hit, { sourceId: file.id, resourceType: 'file', title: file.fileName, text: name, folderId: a });
        return { file, match };
      };
      const moved = makeFile('moved'), changed = makeFile('changed'), current = makeFile('current');
      h.search.mockResolvedValue(response([moved.match, changed.match, current.match, local.result]));
      const sent: string[] = [];
      const reranker = h.executor.deps!.reranker;
      reranker.getRerankerModelConfig = async () => {
        db.run('UPDATE folder_items SET folder_id = ? WHERE item_id = ?', [b, moved.file.id]);
        return { id: 'r', enabled: true, isReranker: true, isMultimodal: false };
      };
      reranker.callRerankerApi = async (_query, chunks) => {
        sent.push(...chunks.map(c => c.chunk.text));
        db.run("UPDATE resources SET hash = 'new' WHERE id = ?", [changed.file.resourceId!]);
        return chunks;
      };
      const result = await run('rag_search', { query: 'cobalt', top_k: 8, enable_reranking: true });
      expect(result.success).toBe(true);
      expect(sent).toEqual(['changed', 'current', local.content]);
      const rows = (result.output as { sources: { snippet: string }[] }).sources;
      expect(rows.map(row => row.snippet)).toEqual(['current', local.content]);
    } finally { await h.dispose(); }
  });
});
