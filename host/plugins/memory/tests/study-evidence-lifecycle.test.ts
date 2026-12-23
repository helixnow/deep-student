import os from 'node:os';
import { win32 } from 'node:path';
import { it, expect, afterEach } from 'vitest';
import { createTestHost, type TestPluginEntry } from '../../../kernel/testing.ts';
import { createNodeFiles } from '../../../platform/files/index.ts';
import type { FilesService } from '../../../platform/files/api.ts';
import { createSettingsService } from '../../../platform/settings/index.ts';
import { tokenizer } from '../../../platform/native/tokenizer/index.ts';
import paths from '../../../platform/paths/index.ts';
import agent from '../../agent-skills/index.ts';
import workspace from '../../agent-workspace/index.ts';
import chat from '../../chat/index.ts';
import pipeline from '../../chat-pipeline/index.ts';
import {
  BackendEventsSink,
  ChatV2Emitter,
  createGroupWithConn,
  createSessionWithConn,
  updateSessionGroupWithConn,
  type ExecutionContext,
  type ToolExecutor,
} from '../../chat/api.ts';
import vfs from '../../vfs/index.ts';
import repos from '../../vfs-repos/index.ts';
import notes from '../../notes/index.ts';
import index from '../../vfs-index/index.ts';
import media from '../../media/index.ts';
import handlers from '../../vfs-handlers/index.ts';
import qbank from '../../qbank/index.ts';
import review from '../../review/index.ts';
import memory from '../index.ts';
import type { MemoryServiceImpl } from '../src/service.ts';
import { previewLabel, type StudyEvidence } from '../src/study-evidence.ts';
import { createLogDouble, createMemoryDecisionDouble } from './support.ts';
import { createMigratedMemoryStorage } from './fixtures/migrated-schema.ts';

function testFiles(storage: { readonly locations: { readonly baseDir: string } }): FilesService {
  return createNodeFiles({
    roots: [
      { name: 'appData', path: storage.locations.baseDir },
      { name: 'temp', path: os.tmpdir() },
    ],
  });
}

const sid = 'sess_kb';
type Model = Parameters<typeof createMemoryDecisionDouble>[0];
type Override = Partial<ExecutionContext>;
type Claim = { id: string; revision: number; status: string; replayed?: boolean };
type Source = { handle: string; content?: string; status?: string };
type Practice = Source & {
  event: { subject: string; conceptKey: string; submissionId: string; outcome: string };
};
let dispose: (() => Promise<void>) | undefined;
afterEach(async () => {
  await dispose?.();
  dispose = undefined;
});

async function setup(
  extra: TestPluginEntry[] = [],
  model: Model = () => {
    throw Error('unexpected model call');
  },
) {
  const { storage, dir, report } = await createMigratedMemoryStorage('memory-study-');
  dispose = async () => storage.dispose();
  expect(report.success).toBe(true);
  const host = await createTestHost({
    plugins: [
      paths,
      repos,
      notes,
      [index, { indexWorker: { enabled: false } }],
      vfs,
      media,
      handlers,
      memory,
      agent,
      workspace,
      chat,
      pipeline,
      ...extra,
    ],
    provide: {
      files: testFiles(storage),
      storage,
      log: createLogDouble([]),
      settings: createSettingsService({
        db: () => storage.database('mistakes'),
        secureStore: () => null,
        secrets: { isSensitiveKey: () => false },
      }),
      llmRawPrompt: createMemoryDecisionDouble(model),
      llm: { getApiConfigs: async () => [] },
      nativeTokenizer: tokenizer,
      llmReranker: {
        async getRerankerModelConfig() {
          return null;
        },
        async callRerankerApi() {
          throw Error('unexpected rerank');
        },
      },
    },
    app: { dataDir: dir },
  });
  dispose = async () => {
    try {
      await host.dispose();
    } finally {
      storage.dispose();
    }
  };
  const ctx = host.ctx,
    db = storage.database('vfs'),
    cdb = storage.database('chat_v2');
  const m = ctx.memory as unknown as MemoryServiceImpl;
  const provider = ctx.memoryProvider as Pick<
    StudyEvidence,
    'manageStudy' | 'verifyStudyDelivery' | 'verifyMemoryReadDelivery'
  >;
  const common = {
    persistStatus: 'active' as const,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  };
  for (const label of ['A', 'B']) {
    const id = 'fld_' + label;
    ctx.vfsRepo.folders.createFolder(db, {
      id,
      title: 'course ' + label,
      isExpanded: true,
      isFavorite: false,
      sortOrder: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    createGroupWithConn(cdb, {
      id: 'grp_' + label,
      name: 'course ' + label,
      rootFolderId: id,
      pinnedResourceIds: [id],
      defaultSkillIds: [],
      sortOrder: 0,
      ...common,
    });
    ctx.vfsRepo.studySpaces.upsertProfile(db, {
      spaceId: 'grp_' + label,
      rootFolderId: id,
      memoryScope: 'space_isolated',
    });
  }
  const session = (session_id: string) => {
    createSessionWithConn(cdb, {
      id: session_id,
      mode: 'chat',
      groupId: 'grp_A',
      titleLocked: false,
      ...common,
    });
    return {
      session_id,
      study_context_resolution: ctx.chatRetrievalScope.resolveTurnStudyContext!(
        ctx.chatSession.database,
        session_id,
      ),
    };
  };
  session(sid);
  const panel = (args: object = { action: 'list' }) => {
    const result = provider.manageStudy(sid, args);
    if (!result.items) throw new Error('Expected a study page');
    return { items: result.items };
  };
  const jump = (claim: Claim, sourceIndex = 0) => provider.manageStudy(sid, {
    action: 'open-source', id: claim.id, revision: claim.revision, sourceIndex,
  });
  const tools = ctx.agentTools.toolExecutors() as readonly ToolExecutor[];
  const add = (title: string, content: string, folder = 'A') =>
    ctx.notes.repository.createNoteInFolder({ title, content, tags: [] }, 'fld_' + folder, db);
  const mount = (n: { id: string }) =>
    ctx.vfsRepo.studySpaces.addMount(db, {
      spaceId: 'grp_A',
      targetFolderId: 'fld_A',
      itemType: 'note',
      itemId: n.id,
    });
  const remove = (link: { id: string }) => ctx.vfsRepo.studySpaces.removeMount(db, { mountId: link.id });
  let seq = 0;
  const op = async (tool: string, args: object, override: Override = {}) => {
    const id = 'call_' + ++seq;
    const exec = tools.find((t) => t.canHandle('builtin-' + tool));
    expect(exec, tool).toBeDefined();
    return exec!.execute({ id, name: 'builtin-' + tool, arguments: args }, {
      session_id: sid,
      message_id: 'msg_1',
      variant_id: null,
      block_id: 'blk_' + id,
      chat_v2_db: ctx.chatSession.database,
      services: ctx,
      emitter: new ChatV2Emitter(new BackendEventsSink(ctx.backendEvents), override.session_id ?? sid, false),
      emitToolCallStart() {},
      emitToolCallEnd() {},
      emitToolCallError() {},
      saveToolBlock() {},
      isCancelled: () => false,
      cancellation_token: null,
      rag_top_k: null,
      rag_enable_reranking: null,
      memory_enabled: true,
      rag_enabled: true,
      study_context_resolution: ctx.chatRetrievalScope.resolveTurnStudyContext!(ctx.chatSession.database, sid),
      ...override,
    } as ExecutionContext);
  };
  async function delivered<T>(tool: string, args: object, override: Override = {}) {
    const result = await op(tool, args, override);
    expect(result.success, JSON.stringify([args, result.error])).toBe(true);
    expect(provider.verifyStudyDelivery(override.session_id ?? sid, result.output)).toBe(true);
    return result.output as T;
  }
  const read = <T = { items: Claim[] }>(args: object, override?: Override) =>
    delivered<T>('study_evidence', args, override);
  const write = (args: object, override?: Override) => delivered<Claim>('study_publish', args, override);
  const create = (content: string, ...handles: string[]) =>
    write({ action: 'create', kind: 'plan', content, handles });
  const open = (id: string, override?: Override) => read<Source>({ action: 'open', id }, override);
  const material = (id: string) => read<Source>({ action: 'material', id });
  return {
    panel,
    jump,
    op,
    read,
    write,
    material,
    open,
    create,
    db,
    ctx,
    add,
    mount,
    remove,
    session,
    host,
    m,
    provider,
    tools,
  };
}

it('live grants, two goals, cross-session re-open and correction propagate only to dependents', async () => {
  const { ctx, db, add, mount, remove, read, material, open, create, write, op, session, provider } =
    await setup();
  const english = add('语法', '非谓语动词'),
    python = add('语法', '列表推导式', 'B');
  expect((await op('study_evidence', { action: 'material', id: python.id })).success).toBe(false);
  const link = mount(python);
  const e = await material(english.id),
    p = await material(python.id);
  expect(e.content).toBe('非谓语动词');
  const a = await create('英语十分钟', e.handle),
    b = await create('Python 二十分钟', p.handle);
  const ea = await open(a.id),
    pb = await open(b.id);
  const plan = await create('总计半小时', ea.handle, pb.handle);
  const reminder = await create('晚八点复习', (await open(plan.id)).handle);
  const check = async () => {
    const result = await read({ action: 'catalog' });
    const states = [a, b, plan, reminder].map((c) => result.items.find((x) => x.id === c.id)?.status);
    return states;
  };
  const active = ['active', 'active', 'active', 'active'],
    partial = ['active', 'review_required', 'review_required', 'review_required'];
  expect(await check()).toEqual(active);
  const alt = session('sess_alt');
  expect((await open(plan.id, alt)).content).toBe('总计半小时');
  expect(
    (await op('study_publish', { action: 'create', kind: 'goal', content: 'x', handles: [e.handle] }, alt))
      .success,
  ).toBe(false);
  remove(link);
  expect(await check()).toEqual(partial);
  expect(provider.verifyStudyDelivery(sid, p)).toBe(false);
  expect((await open(plan.id)).content).toBeUndefined();
  mount(python);
  expect(await check()).toEqual(active);
  ctx.notes.repository.updateNote(python.id, { content: '改学装饰器' }, db);
  expect(await check()).toEqual(partial);
  expect(
    (await op('study_publish', { action: 'create', kind: 'method', content: 'stale', handles: [p.handle] }))
      .success,
  ).toBe(false);
  const current = await material(python.id);
  const affected = await read({ action: 'affected', handle: current.handle });
  expect(affected.items.map((x) => x.id)).toEqual([b.id]);
  const edit = {
    action: 'replace',
    id: b.id,
    expected_revision: 1,
    content: '新计划',
    handles: [current.handle],
  };
  expect((await write(edit)).revision).toBe(2);
  expect((await op('study_publish', edit)).success).toBe(false);
  expect(await check()).toEqual(['active', 'active', 'review_required', 'review_required']);
  expect((await open(b.id)).content).toBe('新计划');
  await write({ action: 'withdraw', id: a.id, expected_revision: a.revision });
  expect((await op('study_evidence', { action: 'open', id: a.id })).success).toBe(false);
  expect(db.pluck('SELECT body FROM study_claims WHERE id=?', [a.id])).toBe('');
});
it('forgery, edited output, cross-turn handles, cycles, privacy and memory disable', async () => {
  const { provider, m, op, material, add, create, open } = await setup();
  const n = add('物理', '答疑上午九点'),
    source = await material(n.id);
  const args = { action: 'create', kind: 'goal', content: '九点去答疑', handles: [source.handle] };
  expect(provider.verifyStudyDelivery(sid, { ...source, content: '篡改' })).toBe(false);
  for (const patch of [
    { message_id: 'new' },
    { rag_enabled: false },
    { memory_enabled: false },
    { isCancelled: () => true },
  ]) {
    expect((await op('study_publish', args, patch)).success).toBe(false);
  }
  expect((await op('study_publish', { ...args, handles: ['forged'] })).success).toBe(false);
  const a = await create('a', source.handle),
    b = await create('b', (await open(a.id)).handle);
  expect(
    (
      await op('study_publish', {
        ...args,
        action: 'replace',
        kind: 'plan',
        id: a.id,
        expected_revision: 1,
        handles: [(await open(b.id)).handle],
      })
    ).success,
  ).toBe(false);
  expect((await open(a.id)).content).toBe('a');
  m.setPrivacyMode(true);
  expect(provider.verifyStudyDelivery(sid, source)).toBe(false);
  expect((await op('study_evidence', { action: 'catalog' })).success).toBe(false);
  m.setPrivacyMode(false);
  expect((await op('study_publish', args)).success).toBe(false);
});
it('VFS exam to actual answer to study plan to regrade', async () => {
  const { host, provider, ctx, db, op, read, create, open, panel, jump } = await setup([review, qbank]);
  const exam = (folder: string) =>
    ctx.vfsRepo.exams.createExamSheet(db, {
      examName: '期末',
      tempId: 't_' + folder,
      metadataJson: {},
      previewJson: { folder },
      status: 'completed',
      folderId: 'fld_' + folder,
    });
  const a = exam('A'),
    b = exam('B');
  expect((await op('study_evidence', { action: 'events', id: b.id })).success).toBe(false);
  const make = (subject: string) =>
    host.invoke<{ id: string }>('qbank_create_question', {
      params: {
        exam_id: a.id,
        card_id: null,
        question_label: null,
        content: subject + ' 语法案例',
        answer: 'A',
        options: [
          { key: 'A', content: 'a' },
          { key: 'B', content: 'b' },
        ],
        explanation: '解析',
        question_type: 'single_choice',
        difficulty: 'easy',
        tags: ['语法', 'subject:' + subject],
        source_type: 'manual',
        source_ref: null,
        images: null,
        parent_id: null,
      },
    });
  const submit = (q: { id: string }, correct: boolean, id: string) =>
    host.invoke('qbank_submit_answer', {
      request: {
        question_id: q.id,
        user_answer: correct ? 'A' : 'B',
        is_correct_override: correct,
        client_request_id: id,
      },
    });
  const en = await make('英语'),
    py = await make('Python');
  await submit(en, false, 'eng1');
  await submit(py, true, 'py1');
  const page = await read<{ items: Practice[] }>({ action: 'events', id: a.id });
  expect(page.items).toHaveLength(2);
  const e = page.items.find((r) => r.event.subject === '英语')!,
    p = page.items.find((r) => r.event.subject === 'Python')!;
  expect(e.event.conceptKey).not.toBe(p.event.conceptKey);
  const eng = await create('英语复核', e.handle),
    prog = await create('Python 进度', p.handle);
  const plan = await create('本周计划', (await open(eng.id)).handle, (await open(prog.id)).handle);
  expect(panel().items.find(i => i.id === eng.id)?.sources).toEqual([{
    kind: 'event', id: expect.any(String), title: '语法', sourceType: 'wrong',
    page: null, offset: null, canOpen: true,
  }]);
  expect(jump(eng)).toEqual({ ok: true, target: { kind: 'qbank', resourceId: a.id, questionId: en.id } });
  await host.invoke('qbank_submit_answer', {
    request: {
      question_id: en.id,
      user_answer: 'B',
      is_correct_override: true,
      regrade_submission_id: e.event.submissionId,
    },
  });
  expect(jump(eng)).toEqual({ ok: false, reason: 'stale' });
  expect(panel().items.find(i => i.id === eng.id)).toMatchObject({ content: null, sources: [] });
  expect(provider.verifyStudyDelivery(sid, page)).toBe(false);
  expect((await open(eng.id)).content).toBeUndefined();
  expect((await open(plan.id)).status).toBe('review_required');
  expect((await open(prog.id)).content).toBe('Python 进度');
  const live = await read<{ items: Practice[] }>({ action: 'events', id: a.id });
  expect(live.items.every((r) => r.event.outcome === 'correct')).toBe(true);
});
it('ordinary memory usage and correction do not conflate access statistics with revisions', async () => {
  const { op, ctx, read, open, create, m, db, provider, panel, jump } = await setup();
  const s = m.scoped({
    sessionId: sid,
    spaceId: 'grp_A',
    rootFolderId: 'fld_A',
    memoryScope: 'space_isolated',
  });
  const n = s.write(null, '英语', '我希望每天做十分钟英语练习。', 'create');
  const raw = await op('memory_read', { note_id: n.noteId });
  expect(raw.output).toMatchObject({ found: true });
  expect(provider.verifyMemoryReadDelivery(sid, raw.output)).toBe(true);
  const item = await read<Source>({ action: 'memory', id: n.noteId });
  const goal = await create('每天十分钟', item.handle);
  expect(panel().items[0]?.sources).toEqual([{
    kind: 'memory', id: n.noteId, title: '英语', sourceType: 'memory',
    page: null, offset: null, canOpen: false,
  }]);
  expect(jump(goal)).toEqual({ ok: false, reason: 'unavailable' });
  await op('memory_read', { note_id: n.noteId });
  expect((await open(goal.id)).content).toBe('每天十分钟');
  ctx.notes.repository.updateNote(n.noteId, { content: '以后只在周末练习。' }, db);
  expect(panel().items[0]).toMatchObject({ content: null, sources: [] });
  expect(jump(goal)).toEqual({ ok: false, reason: 'stale' });
  expect(provider.verifyMemoryReadDelivery(sid, raw.output)).toBe(false);
  expect((await open(goal.id)).status).toBe('review_required');
});
it.each([
  'keep',
  'skip',
  'revoked',
  'disabled',
  'corrected',
  'bad response',
  'expired parent',
  'expired draft',
])('asynchronous multi-session synthesis %s', async (mode) => {
  let release!: (value: string) => void,
    entered = false,
    calls = 0,
    prompt = '';
  const model: Model = async (input) => {
    calls++;
    prompt = input;
    entered = true;
    return new Promise<string>((r) => (release = r));
  };
  const { db, add, op, mount, remove, material, create, open, write, session, m, tools } = await setup(
    [],
    model,
  );
  const x = add('物理', '只用公式甲', 'B'),
    y = add('英语', '周六复习'),
    link = mount(x);
  const first = await create('物理目标分段', (await material(x.id)).handle);
  const second = await create('英语目标分段', (await material(y.id)).handle);
  const alt = session('sess_join');
  const args = {
    action: 'synthesize',
    kind: 'plan',
    handles: [(await open(first.id, alt)).handle, (await open(second.id, alt)).handle],
  };
  if (mode === 'disabled') {
    m.setAutoExtractFrequency('off');
    expect((await op('study_publish', args, alt)).success).toBe(false);
    expect(calls).toBe(0);
    return;
  }
  const draft = await write(args, alt);
  expect(draft.status).toBe('queued_for_review');
  await expect.poll(() => entered).toBe(true);
  expect(prompt).toContain('物理目标分段');
  expect(prompt).not.toContain('只用公式甲');
  if (mode === 'expired parent' || mode === 'expired draft') {
    db.run('UPDATE study_claims SET expires_at=? WHERE id=?', [
      Date.now() - 1,
      mode === 'expired parent' ? first.id : draft.id,
    ]);
  }
  if (mode === 'keep') {
    const retry = await write(args, alt);
    expect(retry.id).toBe(draft.id);
    expect(retry.replayed).toBe(true);
    expect(calls).toBe(1);
  }
  if (mode === 'revoked') remove(link);
  if (mode === 'corrected')
    await write(
      {
        action: 'replace',
        id: draft.id,
        expected_revision: 1,
        handles: [args.handles[1]],
        content: '学生修订',
      },
      alt,
    );
  release(
    mode === 'bad response'
      ? '['
      : JSON.stringify({ decision: mode === 'skip' ? 'skip' : 'keep', content: '合并后的计划' }),
  );
  const executor = tools.find((x) => x.name() === 'StudyEvidenceExecutor') as StudyEvidence;
  await expect.poll(() => executor['jobs'].size).toBe(0);
  const row = db.get<{ body: string; state: string }>('SELECT body,state FROM study_claims WHERE id=?', [
    draft.id,
  ])!;
  if (mode === 'keep') expect((await open(draft.id, alt)).content).toBe('合并后的计划');
  else if (mode === 'corrected') expect(row.body).toBe('学生修订');
  else expect(row.body).toBe('');
  if (mode === 'skip') expect(row.state).toBe('withdrawn');
});
it('memory panel edits are revision checked, invalidate downstream records and respect access', async () => {
  const { panel: ui, jump, m, create, material, add, open, mount, remove } = await setup();
  const n = add('物理', '公式集合', 'B'),
    grant = mount(n);
  const section = await create('每天看十题', (await material(n.id)).handle);
  const parent = await create('物理和数学', (await open(section.id)).handle);
  const before = ui({ action: 'list' });
  expect(before.items.find((i) => i.id === section.id)!.sources[0]!.id).toBe(n.id);
  expect(before.items.find(i => i.id === parent.id)?.sources).toEqual([{
    kind: 'claim', id: section.id, title: '每天看十题', sourceType: 'plan',
    page: null, offset: null, canOpen: false,
  }]);
  expect(jump(parent)).toEqual({ ok: false, reason: 'unavailable' });
  const edit = { action: 'edit', id: section.id, revision: 1, content: '每天看三题' };
  const after = ui(edit);
  expect(jump(section)).toEqual({ ok: false, reason: 'stale' });
  expect(jump(parent)).toEqual({ ok: false, reason: 'stale' });
  expect(() => ui(edit)).toThrow();
  expect(after.items.find((i) => i.id === parent.id)!.content).toBeNull();
  remove(grant);
  const blocked = ui({ action: 'list' }).items.find((i) => i.id === section.id)!;
  expect(blocked.content).toBeNull();
  expect(blocked.sources).toEqual([]);
  expect(() => ui({ ...edit, revision: 2 })).toThrow();
  ui({ action: 'withdraw', id: section.id, revision: 2 });
  expect(ui({ action: 'list' }).items.find((i) => i.id === section.id)).toBeUndefined();
  m.setPrivacyMode(true);
  expect(() => ui({ action: 'list' })).toThrow();
});

it('same-turn replay uses the same item, revalidates evidence and respects withdrawal', async () => {
  const { ctx, op, db, write, material, add } = await setup();
  const doc = add('英语', '今天背诵第三章');
  const original = await material(doc.id);
  const request = { action: 'create', kind: 'plan', content: '背诵安排', handles: [original.handle] };
  const first = await write(request);
  const replay = await write({ ...request, handles: [(await material(doc.id)).handle] });
  expect(replay).toMatchObject({ id: first.id, revision: 1, replayed: true });
  expect(db.pluck('SELECT COUNT(*) FROM study_claims')).toBe(1);
  const alt = await write({ ...request, content: '上午背诵安排' });
  expect(alt.id).not.toBe(first.id);
  await write({ action: 'withdraw', id: first.id, expected_revision: 1 });
  expect((await op('study_publish', request)).success).toBe(false);
  ctx.notes.repository.updateNote(doc.id, { content: '今天背诵第四章' }, db);
  expect((await op('study_publish', { ...request, content: '上午背诵安排' })).success).toBe(false);
  expect(db.pluck('SELECT COUNT(*) FROM study_claims')).toBe(2);
});

it('authorizes the entire current record again before revealing even a still-readable source', async () => {
  const { panel, jump, create, add, read, mount, remove, ctx, m } = await setup();
  const first = add('讲义', '甲乙丙丁');
  const shared = add('跨空间资料', '不可泄露的原文', 'B');
  const grant = mount(shared);
  const local = await read<Source>({ action: 'material', id: first.id, offset: 4, page_start: 42 });
  const remote = await read<Source>({ action: 'material', id: shared.id, offset: 0 });
  const plan = await create('复习', local.handle, remote.handle);
  expect(panel().items[0]?.sources).toEqual([
    { kind: 'vfs', id: first.id, title: '讲义', sourceType: 'notes', page: null, offset: 3, canOpen: true },
    { kind: 'vfs', id: shared.id, title: '跨空间资料', sourceType: 'notes', page: null, offset: 0, canOpen: true },
  ]);
  expect(jump(plan)).toEqual({ ok: true, target: { kind: 'note', resourceId: first.id } });
  expect(jump(plan, 1)).toEqual({ ok: true, target: { kind: 'note', resourceId: shared.id } });
  expect(jump(plan, 2)).toEqual({ ok: false, reason: 'unavailable' });
  const chat = ctx.chatSession.database.getConnSafe();
  updateSessionGroupWithConn(chat, sid, 'grp_B');
  expect(jump(plan, 1)).toEqual({ ok: false, reason: 'stale' });
  updateSessionGroupWithConn(chat, sid, 'grp_A');
  remove(grant);
  expect(jump(plan)).toEqual({ ok: false, reason: 'stale' });
  expect(jump(plan, 1)).toEqual({ ok: false, reason: 'stale' });
  expect(panel().items).toEqual([{
    id: plan.id, kind: 'plan', revision: 1, expiresAt: null, content: null, sources: [],
  }]);
  m.setPrivacyMode(true);
  expect(jump(plan)).toEqual({ ok: false, reason: 'unauthorized' });
});

// The notes writer rejects control characters before a title reaches the projection.
it('checks raw controls before folding ordinary whitespace in source metadata', () => {
  expect(previewLabel('first\tline\r\nsecond')).toBe('first line second');
  for (const title of ['foo\u0000bar', 'foo\u000bbar', 'foo\u000cbar', 'foo\u0085bar']) {
    expect(previewLabel(title)).toBeNull();
  }
});

it('keeps STEM notation in verified source titles', async () => {
  const { panel, create, material, add } = await setup();
  const titles = [
    '微积分 dy/dx', '速度 (m/s)', '不等式 x < y', 'a<b>c', 'Array<T>', 'TCP/IP', 'TCP/IP 协议',
    'std::vector', '12:30', '物理实验', 'Section 2.1', 'a.b',
  ];
  const handles = [];
  for (const title of titles) handles.push((await material(add(title, '讲义').id)).handle);
  await create('复习', ...handles);
  expect(panel().items[0]?.sources.map(s => s.title)).toEqual(titles);
});

it('withholds links and local paths from verified source titles', async () => {
  const { panel, create, material, add } = await setup();
  const titles = [
    'https://example.com', 'file:private.pdf', 'example.org?token=dummy', 'custom://host',
    'www.example', 'example.school/path', 'host.local', 'data:text/plain,secret', 'mailto:a@b',
    '/Users/alice/secret.pdf', 'notes ~/private', './private', 'see ../private', win32.join('C:\\', 'Users', 'secret'),
    '\\\\server\\share',
  ];
  const handles = [];
  for (const title of titles) handles.push((await material(add(title, '讲义').id)).handle);
  await create('复习', ...handles);
  expect(panel().items[0]?.sources.map(s => s.title)).toEqual(titles.map(() => null));
});

it('uses only a verified PDF page for navigation and excludes paths, links and raw metadata', async () => {
  const { ctx, db, panel, jump, read, create, material, add } = await setup();
  const pdf = ctx.vfsRepo.files.createFileWithDocDataInFolder(db, 'study-pdf', '课程.pdf', 450,
    'document', 'application/pdf', null, null, 'fld_A', null, '全文', 2);
  db.run('UPDATE files SET ocr_pages_json = ? WHERE id = ?', ['["第一页","第二页"]', pdf.id]);
  const paged = await read<Source>({ action: 'material', id: pdf.id, page_start: 2, offset: 1 });
  const whole = await read<Source>({ action: 'material', id: pdf.id, offset: 1 });
  const unsafe = await material(add('https://example.org/private', '不可显示').id);
  const plan = await create('复习', paged.handle, whole.handle, unsafe.handle);
  const sources = panel().items[0]?.sources;
  expect(sources?.[0]).toEqual({
    kind: 'vfs', id: pdf.id, title: '课程.pdf', sourceType: 'files', page: 2, offset: 1, canOpen: true,
  });
  expect(sources?.[1]).toMatchObject({ page: null, canOpen: false });
  expect(sources?.[2]?.title).toBeNull();
  expect(jump(plan)).toEqual({ ok: true, target: { kind: 'pdf', resourceId: pdf.id, page: 2 } });
  expect(jump(plan, 1)).toEqual({ ok: false, reason: 'unavailable' });
});
