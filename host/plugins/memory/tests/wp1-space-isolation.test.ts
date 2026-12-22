import { afterEach, describe, expect, it } from 'vitest';
import { globalToolContext, setupMemoryHost, toolResolver, type MemoryHost } from './support.ts';
import type { MemoryServiceImpl } from '../src/service.ts';
import { MemoryToolExecutor } from '../src/memory-tool-executor.ts';
import type {
  ExecutionContext,
  InspectedSpaceGroup,
  StudyContextResolution,
  TurnStudyContext,
} from '../../chat/api.ts';
import {
  createBlockWithConn,
  createGroupWithConn,
  createMessageWithConn,
  createSessionWithConn,
  freezeMemoryKernelSnapshotWithConn,
  getMemoryKernelSnapshotWithConn,
  getMessageWithConn,
  getSessionInferenceBoundaryWithConn,
  reconcileSessionInferenceBoundaryWithConn,
  resolveTurnStudyContext,
  updateGroupWithConn,
  updateSessionGroupWithConn,
} from '../../chat/api.ts';
import type {
  MemoryOperationScope,
  MemoryProvider,
} from '../api.ts';
import type { FusedRetrievalHit } from '../../vfs-index/api.ts';

let current: MemoryHost | undefined;
afterEach(async () => {
  await current?.dispose();
  current = undefined;
});

function serviceOf(h: MemoryHost): MemoryServiceImpl {
  return h.host.ctx.memory as unknown as MemoryServiceImpl;
}

function providerOf(h: MemoryHost): MemoryProvider {
  return h.host.ctx.memoryProvider;
}

function insertLexicalUnit(h: MemoryHost, resourceId: string, text: string): void {
  const now = Date.now();
  h.db.run(
    `INSERT INTO vfs_index_units
       (id, resource_id, unit_index, text_content, text_source, text_required, text_state,
        mm_required, mm_state, created_at, updated_at)
     VALUES (?1, ?2, 0, ?3, 'native', 1, 'pending', 0, 'disabled', ?4, ?4)`,
    [`unit_${Math.random().toString(36).slice(2, 12)}`, resourceId, text, now],
  );
}

function makeFolder(h: MemoryHost, id: string, title: string, parentId?: string): string {
  const now = Date.now();
  h.repos.folders.createFolder(h.db, {
    id,
    parentId,
    title,
    isExpanded: true,
    isFavorite: false,
    sortOrder: 0,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

function makeToolCtx(
  h: MemoryHost,
  sessionId: string,
  studyContext: TurnStudyContext | null,
  resolution?: StudyContextResolution | null,
): ExecutionContext {
  return {
    session_id: sessionId,
    message_id: `msg_${sessionId}`,
    block_id: 'blk_1',
    variant_id: null,
    skill_state_version: null,
    round_id: null,
    tool_call_id: 'tc_1',
    emitter: {} as never,
    services: toolResolver(() => studyContext
      ? { kind: 'resolved', value: studyContext }
      : { kind: 'unavailable', reason: 'session_not_found' }),
    canvas_note_id: null,
    tauri_window: null,
    chat_v2_db: { getConnSafe: () => h.storage.database('chat_v2') } as never,
    skill_contents: null,
    skill_embedded_tools: null,
    skill_admission_errors: null,
    skill_package_roots: null,
    execution_allowed_tools: null,
    cancellation_token: null,
    shell_guard_approved: false,
    shell_authority_admission: null,
    admitted_tool_dispatcher: null,
    rag_top_k: null,
    rag_enable_reranking: null,
    memory_enabled: true,
    rag_enabled: true,
    web_search_enabled: false,
    question_authoring_config: null,
    study_context: studyContext,
    study_context_resolution: resolution ?? (studyContext ? { kind: 'resolved', value: studyContext } : null),
    hasFrontend: () => false,
    tryWindow: () => null,
    windowRef: () => { throw new Error('no window'); },
    runId: () => 'run_1',
    isCancelled: () => false,
    questionAuthoringRoute: () => null,
    saveToolBlock: () => {},
    emitToolCallStart: () => {},
    emitToolCallEnd: () => {},
    emitToolCallError: () => {},
    emitToolProgress: () => {},
    emitToolProgressPayload: () => {},
  };
}

describe('WP-1: Physical Study Space Memory Isolation, Dynamic Bindings, & Context Boundaries', () => {
  it('restricts agent tools to the resolved pool and fails closed without scope or in privacy mode', async () => {
    const h = current = await setupMemoryHost();
    const svc = serviceOf(h);
    const executor = new MemoryToolExecutor({
      service: () => svc, llmAvailable: () => true, emit() {},
      log: { debug() {}, info() {}, warn() {} },
    });
    const global = globalToolContext('inbox').study_context;
    const contexts = [global, ...['a', 'b'].map(spaceId => {
      const rootFolderId = makeFolder(h, 'fld_' + spaceId, spaceId);
      h.repos.studySpaces.upsertProfile(h.db, { spaceId, rootFolderId, memoryScope: 'space_isolated' });
      return { ...global, sessionId: spaceId, spaceId, rootFolderId, memoryScope: 'space_isolated' as const };
    })].map(study => makeToolCtx(h, study.sessionId, study));
    const run = (ctx: ExecutionContext, name: string, args = {}) => executor.execute({
      id: 'tool', name, arguments: { ...args, admin_all_spaces: true, scope: 'admin_all_spaces' },
    }, ctx);
    const ids: string[] = [];
    for (const ctx of contexts) {
      const title = 'secret-' + ctx.session_id;
      const result = await run(ctx, 'memory_write', { title, content: title });
      expect(result.success).toBe(true);
      const id = (result.output as { note_id: string }).note_id;
      ids.push(id);
      insertLexicalUnit(h, h.notes.repository.getNote(id, h.db)!.resourceId, title);
    }
    for (const [i, ctx] of contexts.entries()) {
      expect((await run(ctx, 'memory_list')).output).toMatchObject({ count: 1, items: [{ id: ids[i] }] });
      for (const [j, note_id] of ids.entries()) {
        if (i === j) continue;
        expect((await run(ctx, 'memory_read', { note_id })).output).toMatchObject({ found: false });
        expect((await run(ctx, 'memory_update_by_id', { note_id, content: 'bad' })).success).toBe(false);
        expect((await run(ctx, 'memory_delete', { note_id })).success).toBe(false);
        const search = await run(ctx, 'memory_search', { query: 'secret-' + contexts[j]!.session_id });
        expect(search.success).toBe(true);
        expect(JSON.stringify(search.output)).not.toContain(note_id);
      }
    }
    const denied = async (ctx: ExecutionContext) => {
      for (const name of ['memory_list', 'memory_export_all', 'memory_search', 'memory_read',
        'memory_write', 'memory_update_by_id', 'memory_delete']) {
        const result = await run(ctx, name, { note_id: ids[0], query: 'secret', title: 'bad', content: 'bad' });
        expect(result, name).toMatchObject({ success: false, output: null, error: expect.stringMatching(/unavailable/) });
      }
    };
    const missing = makeToolCtx(h, 'missing', null);
    await denied(missing);
    const inbox = contexts[0]!;
    await denied({ ...inbox, chat_v2_db: null });
    await denied({ ...inbox, services: h.host.ctx });
    await denied({ ...inbox, services: toolResolver(() => ({ kind: 'unavailable', reason: 'session_deleted' })) });
    await denied({ ...inbox, services: toolResolver(() => ({ kind: 'unavailable', reason: 'session_read_failed' })) });
    for (const name of ['learner_profile_get', 'learner_profile_update', 'memory_write']) {
      expect(await run({ ...inbox, memory_enabled: false }, name)).toMatchObject({
        success: false, output: null, error: 'Memory unavailable: disabled',
      });
    }
    await denied(makeToolCtx(h, 'inbox', global, { kind: 'unavailable', reason: 'session_not_found' }));
    await denied(makeToolCtx(h, 'wrong', global));
    await denied(makeToolCtx(h, '', global));
    svc.setPrivacyMode(true);
    for (const ctx of contexts) await denied(ctx);
    for (const name of ['learner_profile_get', 'learner_profile_update']) {
      expect(await run(inbox, name)).toMatchObject({
        success: false, output: null, error: 'Memory unavailable: privacy mode',
      });
    }
    for (const [i, noteId] of ids.entries()) {
      expect(await h.host.invoke('memory_read', { noteId })).toMatchObject({ content: 'secret-' + contexts[i]!.session_id });
    }
  });

  it('accepts first binding but rejects a changed namespace mid-turn using live session data', async () => {
    let target = '';
    const h = current = await setupMemoryHost({ memoryDecision: () => {
      updateSessionGroupWithConn(db, 's', 'b');
      return JSON.stringify({ event: 'UPDATE', target_note_id: target, confidence: 0.95, reason: 'changed preference' });
    } });
    const svc = serviceOf(h);
    const executor = new MemoryToolExecutor({
      service: () => svc, llmAvailable: () => true, emit() {},
      log: { debug() {}, info() {}, warn() {} },
    });
    const db = h.storage.database('chat_v2');
    const now = new Date().toISOString();
    for (const id of ['a', 'b']) {
      const rootFolderId = makeFolder(h, 'fld_' + id, id);
      h.repos.studySpaces.upsertProfile(h.db, { spaceId: id, rootFolderId, memoryScope: 'space_isolated' });
      createGroupWithConn(db, { id, name: id, defaultSkillIds: [], sortOrder: 0, persistStatus: 'active',
        createdAt: now, updatedAt: now, pinnedResourceIds: [rootFolderId], rootFolderId });
    }
    createSessionWithConn(db, { id: 's', groupId: 'a', mode: 'chat', titleLocked: false,
      persistStatus: 'active', createdAt: now, updatedAt: now });
    const live = () => resolveTurnStudyContext({ getConnSafe: () => db } as never, 's', {
      vfsDatabase: () => ({ getConnSafe: () => h.db }), folders: () => h.repos.folders,
      studySpaces: () => h.repos.studySpaces,
    });
    const initial = live();
    if (initial.kind !== 'resolved') throw new Error(initial.reason);
    expect(initial.value.memoryFolderId).toBeNull();
    const ctx = { ...makeToolCtx(h, 's', initial.value), services: toolResolver(live) };
    const run = (context: ExecutionContext, name = 'memory_list') => executor.execute({
      id: 'tool', name, arguments: { title: 'preference', content: 'concise' },
    }, context);
    const changed = (patch: Partial<TurnStudyContext>) => toolResolver(() => ({
      kind: 'resolved', value: { ...initial.value, ...patch },
    }));
    for (const patch of [{ memoryFolderId: 'fld_b' }, { memoryScope: 'global_only' as const }, { rootFolderId: 'fld_b' }]) {
      expect(await run({ ...ctx, services: changed(patch) })).toMatchObject({ success: false, output: null });
    }
    const write = await run(ctx, 'memory_write');
    expect(write.success).toBe(true);
    target = (write.output as { note_id: string }).note_id;
    const bound = live();
    if (bound.kind !== 'resolved') throw new Error(bound.reason);
    expect(bound.value.memoryFolderId).toBeTruthy();
    expect((await run(ctx)).output).toMatchObject({ count: 1 });
    expect(await run({ ...ctx, study_context_resolution: bound, services: changed({ memoryFolderId: 'fld_b' }) }))
      .toMatchObject({ success: false, output: null });
    const smart = await executor.execute({ id: 'smart', name: 'memory_write_smart',
      arguments: { title: 'preference', content: 'more detail', idempotency_key: 'change-preference' } }, ctx);
    expect(smart).toMatchObject({ success: false, output: null, error: expect.stringMatching(/study context changed/) });
    expect(svc.read(target)?.content).toBe('concise');
    expect(live()).toMatchObject({ kind: 'resolved', value: { spaceId: 'b' } });
    for (const name of ['memory_list', 'memory_write']) {
      expect(await run(ctx, name)).toMatchObject({ success: false, output: null, error: expect.stringMatching(/changed/) });
    }
    expect(svc.getSpaceMemoryFolderId('b')).toBeNull();
  });

  it('creates zero folders on empty namespace reads, binds distinct physical memory_folder_id for identically named spaces, and survives folder + space renames', async () => {
    const groups = new Map<string, InspectedSpaceGroup>();
    current = await setupMemoryHost({
      services: {
        chatRetrievalScope: {
          loadSessionRagScope: () => null,
          inspectSpaceGroup: (spaceId: string) => groups.get(spaceId) ?? null,
        },
      },
    });
    const h = current;
    const svc = serviceOf(h);
    const provider = providerOf(h);

    const kbRootA = makeFolder(h, 'fld_kb_a', '考研数学');
    const kbRootB = makeFolder(h, 'fld_kb_b', '考研数学');
    groups.set('grp_A', { id: 'grp_A', name: '考研数学', rootFolderId: kbRootA, isNameUnique: false });
    groups.set('grp_B', { id: 'grp_B', name: '考研数学', rootFolderId: kbRootB, isNameUnique: false });

    h.repos.studySpaces.upsertProfile(h.db, { spaceId: 'grp_A', rootFolderId: kbRootA, memoryScope: 'space_isolated' });
    h.repos.studySpaces.upsertProfile(h.db, { spaceId: 'grp_B', rootFolderId: kbRootB, memoryScope: 'space_isolated' });

    const countFolders = (): number => h.repos.folders.countAllFolders(h.db);
    expect(countFolders()).toBe(2);

    const scopeA: MemoryOperationScope = {
      sessionId: 'sess_a',
      spaceId: 'grp_A',
      rootFolderId: kbRootA,
      contextLabel: '考研数学',
      memoryScope: 'space_isolated',
    };
    const scopeB: MemoryOperationScope = {
      sessionId: 'sess_b',
      spaceId: 'grp_B',
      rootFolderId: kbRootB,
      contextLabel: '考研数学',
      memoryScope: 'space_isolated',
    };

    // Reads on an empty namespace MUST create zero folders and leave memory_folder_id null.
    expect(await svc.search('本周错因', 5, null, scopeA)).toEqual([]);
    expect(svc.scoped(scopeA).list(null, 20, 0)).toEqual([]);
    expect(svc.scoped(scopeA).getTree()).toBeNull();
    expect(svc.loadProfile(scopeA)).toBeNull();
    expect(svc.scoped(scopeA).loadHardRules().rules).toEqual([]);
    expect(provider.inspect({ spaceId: 'grp_A', memoryScope: 'space_isolated' }).hardRules.rules).toEqual([]);
    expect(countFolders()).toBe(2);
    expect(h.repos.studySpaces.getProfile(h.db, 'grp_A')?.memoryFolderId ?? null).toBeNull();

    // Concurrent first writes in Space A create and bind exactly 1 space memory folder (+ global container).
    const [writeA1, writeA2] = await Promise.all([
      Promise.resolve().then(() => svc.scoped(scopeA).write(null, '本周错因', '空间A：泰勒展开余项漏阶', 'create')),
      Promise.resolve().then(() => svc.scoped(scopeA).write(null, '定积分易错', '空间A：换元未同步上下限', 'create')),
    ]);
    expect(writeA1.noteId).not.toBe(writeA2.noteId);
    const memFolderA = h.repos.studySpaces.getProfile(h.db, 'grp_A')?.memoryFolderId ?? null;
    expect(memFolderA).toBeTruthy();

    // Space B with the exact same display name gets its own distinct physical memory_folder_id!
    const writeB1 = svc.scoped(scopeB).write(null, '本周错因', '空间B：矩阵乘法交换律误用', 'create');
    const memFolderB = h.repos.studySpaces.getProfile(h.db, 'grp_B')?.memoryFolderId ?? null;
    expect(memFolderB).toBeTruthy();
    expect(memFolderB).not.toBe(memFolderA);
    expect(writeB1.noteId).not.toBe(writeA1.noteId);

    // Unique index / owner check prevents binding another space to Space A's memory folder.
    expect(() => h.repos.studySpaces.upsertProfile(h.db, {
      spaceId: 'grp_B',
      rootFolderId: kbRootB,
      memoryFolderId: memFolderA!,
    })).toThrow();
    expect(() => h.repos.studySpaces.bindMemoryFolder(h.db, {
      spaceId: 'grp_C',
      rootFolderId: kbRootB,
      memoryFolderId: memFolderA!,
    })).toThrow();

    // Updating Study Space profile preserves memoryFolderId when omitted.
    const updatedProfileA = h.repos.studySpaces.upsertProfile(h.db, {
      spaceId: 'grp_A',
      rootFolderId: kbRootA,
      memoryScope: 'space_isolated',
      dailyBudgetMinutes: 90,
    });
    expect(updatedProfileA.memoryFolderId).toBe(memFolderA);

    // Renaming the physical VFS memory folder AND renaming the Study Space preserve binding & reads/writes!
    const folderRowA = h.repos.folders.getFolder(h.db, memFolderA!)!;
    h.repos.folders.updateFolder(h.db, { ...folderRowA, title: '重命名后的高数专属记忆库', updatedAt: Date.now() });
    groups.set('grp_A', { id: 'grp_A', name: '数学一冲刺（重命名）', rootFolderId: kbRootA, isNameUnique: true });

    const foldersBeforePostRenameWrite = countFolders();
    const afterRenameList = svc.scoped({ ...scopeA, contextLabel: '数学一冲刺（重命名）' }).list(null, 20, 0);
    expect(afterRenameList.map(n => n.title).sort()).toEqual(['定积分易错', '本周错因']);
    svc.scoped({ ...scopeA, contextLabel: '数学一冲刺（重命名）' }).write(null, '第三条记忆', '重命名后继续写入原绑定目录', 'create');
    expect(countFolders()).toBe(foldersBeforePostRenameWrite);
    expect(h.repos.studySpaces.getProfile(h.db, 'grp_A')?.memoryFolderId).toBe(memFolderA);
  });

  it('enforces space_isolated pre-topK filtering, stale-index re-verification, KB mount non-leak, global pin isolation, and isolated maintenance', async () => {
    const groups = new Map<string, InspectedSpaceGroup>();
    current = await setupMemoryHost({
      memoryDecision: () => JSON.stringify({ action: 'ADD', confidence: 0.95, reason: 'distinct' }),
      services: {
        chatRetrievalScope: {
          loadSessionRagScope: () => null,
          inspectSpaceGroup: (spaceId: string) => groups.get(spaceId) ?? null,
        },
      },
    });
    const h = current;
    const svc = serviceOf(h);

    const kbRootA = makeFolder(h, 'fld_space_a', '物理竞赛');
    const kbSharedMount = makeFolder(h, 'fld_shared_formula', '公共常数表', kbRootA);
    const kbRootB = makeFolder(h, 'fld_space_b', '物理竞赛');
    groups.set('grp_A', { id: 'grp_A', name: '物理竞赛', rootFolderId: kbRootA, isNameUnique: false });
    groups.set('grp_B', { id: 'grp_B', name: '物理竞赛', rootFolderId: kbRootB, isNameUnique: false });

    h.repos.studySpaces.upsertProfile(h.db, { spaceId: 'grp_A', rootFolderId: kbRootA, memoryScope: 'space_isolated' });
    h.repos.studySpaces.upsertProfile(h.db, { spaceId: 'grp_B', rootFolderId: kbRootB, memoryScope: 'space_isolated' });

    // Mount Space A's KB subfolder into Space B: KB scope includes mounted folder, but Space A's private memory must NEVER leak.
    h.repos.studySpaces.addMount(h.db, {
      spaceId: 'grp_B',
      targetFolderId: kbRootB,
      itemType: 'folder',
      itemId: kbSharedMount,
    });
    const mountResolution = h.repos.studySpaces.resolveMountScopeForFolders(h.db, [kbRootB]);
    expect(mountResolution.effectiveFolderIds).toContain(kbSharedMount);

    // Seed Global: 1 explicit pin (pinned), 1 auto-important (_important + _auto_important), 1 unpinned fact.
    const globalExplicitPin = svc.write('偏好', '右手系约定', '全局显式置顶：所有电磁学推导统一采用右手螺旋系', 'create');
    svc.updateTags(globalExplicitPin.noteId, ['pinned']);
    insertLexicalUnit(h, globalExplicitPin.resourceId, '推导约定 本周错因 右手螺旋系');

    const globalAutoImp = svc.write('偏好', '自动高频项', '自动重要标记但非用户显式置顶', 'create');
    h.notes.repository.rewriteTagsWithoutTouchingUpdatedAtWithConn!(
      h.db,
      globalAutoImp.noteId,
      JSON.stringify(['_important', '_auto_important']),
    );
    insertLexicalUnit(h, globalAutoImp.resourceId, '推导约定 本周错因 自动重要标记');

    const globalUnpinned = svc.write('经历', '全局未置顶事实', '全局普通事实不应进入隔离空间', 'create');
    insertLexicalUnit(h, globalUnpinned.resourceId, '推导约定 本周错因 全局普通事实');

    const scopeA: MemoryOperationScope = { sessionId: 'sA', spaceId: 'grp_A', rootFolderId: kbRootA, memoryScope: 'space_isolated' };
    const scopeB: MemoryOperationScope = { sessionId: 'sB', spaceId: 'grp_B', rootFolderId: kbRootB, memoryScope: 'space_isolated' };
    const scopeBAndGlobal: MemoryOperationScope = { sessionId: 'sBG', spaceId: 'grp_B', rootFolderId: kbRootB, memoryScope: 'space_and_global' };

    // Seed 10 noisy matching notes in Space A so without pre-top-K filtering they would crowd out Space B at topK=1!
    const spaceANotes: Array<{ noteId: string; resourceId: string }> = [];
    for (let i = 0; i < 10; i += 1) {
      const w = svc.scoped(scopeA).write('经历', `空间A错因_${i}`, `推导约定 本周错因 空间A私有记录_${i}`, 'create');
      insertLexicalUnit(h, w.resourceId, `推导约定 本周错因 空间A私有记录_${i}`);
      spaceANotes.push(w);
    }

    const spaceBNote = svc.scoped(scopeB).write('经历', '本周错因', '推导约定 本周错因 空间B洛伦兹力方向判错', 'create');
    insertLexicalUnit(h, spaceBNote.resourceId, '推导约定 本周错因 空间B洛伦兹力方向判错');

    // Isolated retrieval only sends Space B resource IDs to the index.
    h.retrieval.requests.length = 0;
    const isolatedHits = await svc.search('推导约定', 2, null, scopeB);
    const hitIds = isolatedHits.map(item => item.noteId);
    expect(hitIds).toContain(spaceBNote.noteId);
    expect(hitIds).not.toContain(globalExplicitPin.noteId);
    expect(hitIds).not.toContain(globalAutoImp.noteId);
    expect(hitIds).not.toContain(globalUnpinned.noteId);
    for (const a of spaceANotes) expect(hitIds).not.toContain(a.noteId);

    const lastSearchReq = h.retrieval.requests.at(-1)!;
    expect(lastSearchReq.resourceIds).toEqual(
      [spaceBNote.resourceId],
    );
    expect(lastSearchReq.resourceIds).not.toContain(spaceANotes[0]!.resourceId);
    expect(lastSearchReq.resourceIds).not.toContain(globalUnpinned.resourceId);

    // space_and_global in Space B includes unpinned Global facts while STILL excluding Space A's private memories!
    const spaceAndGlobalHits = await svc.search('推导约定', 10, null, scopeBAndGlobal);
    const sgIds = spaceAndGlobalHits.map(item => item.noteId);
    expect(sgIds).toContain(spaceBNote.noteId);
    expect(sgIds).toContain(globalUnpinned.noteId);
    expect(sgIds).not.toContain(spaceANotes[0]!.noteId);

    // Stale index re-verification: if vector/FTS index returns a stale Space A resourceId, search drops it!
    h.retrieval.responder = async () => ({
      capabilitySnapshot: {} as never,
      plan: { queryModality: 'text', topK: 5, routes: [], imageFallbackChain: [] },
      queryDerivations: [],
      result: {
        failures: [],
        hits: [
          {
            hit: {
              identity: { resourceId: spaceANotes[0]!.resourceId, chunkIndex: 0, pageIndex: null, timeRange: null },
              embeddingId: '', text: '推导约定 空间A残留索引', title: null, resourceType: 'note', sourceId: null,
              folderId: null, blobHash: null, imageUrl: null, rawScore: null, metadata: null,
            },
            rrfScore: 0.99, normalizedScore: 0.99, rerankScore: null, provenance: [],
          } satisfies FusedRetrievalHit,
          {
            hit: {
              identity: { resourceId: spaceBNote.resourceId, chunkIndex: 0, pageIndex: null, timeRange: null },
              embeddingId: '', text: '推导约定 空间B洛伦兹力', title: null, resourceType: 'note', sourceId: null,
              folderId: null, blobHash: null, imageUrl: null, rawScore: null, metadata: null,
            },
            rrfScore: 0.5, normalizedScore: 0.5, rerankScore: null, provenance: [],
          } satisfies FusedRetrievalHit,
        ],
      },
    });
    const reverified = await svc.search('推导约定', 5, null, scopeB);
    expect(reverified.map(item => item.noteId)).toEqual([spaceBNote.noteId]);
    h.retrieval.responder = null;

    // Explicit global pins are outside the isolated tool namespace.
    const toolExec = new MemoryToolExecutor({
      service: () => svc,
      llmAvailable: () => true,
      emit: () => {},
      log: { debug: () => {}, info: () => {}, warn: () => {} },
    });
    const turnCtxB: TurnStudyContext = {
      sessionId: 'sB',
      spaceId: 'grp_B',
      workspaceId: null,
      runtimeRootId: null,
      rootFolderId: kbRootB,
      folderIds: [kbRootB, kbSharedMount],
      spaceRootFolderPath: '/物理竞赛',
      contextLabel: '物理竞赛',
      memoryScope: 'space_isolated',
      memoryFolderId: h.repos.studySpaces.getProfile(h.db, 'grp_B')?.memoryFolderId ?? null,
    };
    const execCtxB = makeToolCtx(h, 'sB', turnCtxB);

    const readGlobalPin = await toolExec.execute(
      { id: 'c1', name: 'builtin-memory_read', arguments: { note_id: globalExplicitPin.noteId } },
      execCtxB,
    );
    expect(readGlobalPin.success).toBe(true);
    expect(readGlobalPin.output).toEqual({ found: false, note_id: globalExplicitPin.noteId });
    const pinUpdatedAt = svc.read(globalExplicitPin.noteId)?.updatedAt;

    const readSpaceASecret = await toolExec.execute(
      { id: 'c2', name: 'builtin-memory_read', arguments: { note_id: spaceANotes[0]!.noteId } },
      execCtxB,
    );
    expect(readSpaceASecret.success).toBe(true);
    expect(readSpaceASecret.output).toEqual({ found: false, note_id: spaceANotes[0]!.noteId });

    const overwritePin = await toolExec.execute(
      { id: 'c3', name: 'builtin-memory_update_by_id', arguments: { note_id: globalExplicitPin.noteId, content: '篡改全局置顶' } },
      execCtxB,
    );
    expect(overwritePin.success).toBe(false);
    expect(svc.read(globalExplicitPin.noteId)?.content).toContain('右手螺旋系');

    const deletePin = await toolExec.execute(
      { id: 'c4', name: 'builtin-memory_delete', arguments: { note_id: globalExplicitPin.noteId } },
      execCtxB,
    );
    expect(deletePin.success).toBe(false);
    expect(svc.read(globalExplicitPin.noteId)).not.toBeNull();

    const movePin = await toolExec.execute(
      {
        id: 'c5',
        name: 'builtin-memory_batch_move',
        arguments: {
          note_ids: [globalExplicitPin.noteId],
          target_folder_path: '偷移目录',
          expected_updated_at_by_id: { [globalExplicitPin.noteId]: pinUpdatedAt },
        },
      },
      execCtxB,
    );
    expect((movePin.output as { succeeded: number; failed: number }).succeeded).toBe(0);
    expect((movePin.output as { succeeded: number; failed: number }).failed).toBe(1);

    // Daily logs & post-write maintenance stay isolated per namespace.
    const dailyA = svc.scoped(scopeA).appendDailyLog('2026-12-01', '空间A完成场论练习');
    const dailyB = svc.scoped(scopeB).appendDailyLog('2026-12-01', '空间B完成光学实验');
    expect(dailyA.noteId).not.toBe(dailyB.noteId);
    await svc.scoped(scopeA).spawnPostWriteMaintenance();
    await svc.scoped(scopeB).spawnPostWriteMaintenance();
    const readDailyB = svc.scoped(scopeB).read(dailyB.noteId);
    expect(readDailyB?.content).toContain('空间B完成光学实验');
    expect(readDailyB?.content).not.toContain('空间A');
    expect(svc.scoped(scopeB).read(dailyA.noteId)).toBeNull();
  });

  it('threads turn provenance into delayed auto-extraction and replays/skips compaction memory flushes safely', async () => {
    const groups = new Map<string, InspectedSpaceGroup>();
    let resolveDecisionGate!: () => void;
    const decisionGate = new Promise<void>(resolve => { resolveDecisionGate = resolve; });
    let gateExtractionOnce = true;

    current = await setupMemoryHost({
      memoryDecision: async (prompt) => {
        if (gateExtractionOnce && prompt.includes('## facts 分类指引')) {
          gateExtractionOnce = false;
          await decisionGate;
          return JSON.stringify({
            facts: [{ title: '空间A提取偏好', content: '电磁学题先画高斯面示意图', folder: '偏好',
              decision:'retain', evidence:['以后讲电动力学题都先画高斯面示意图'] }],
            activities: [{content:'完成了高斯定理推导训练', decision:'retain', evidence:['完成了高斯定理推导训练']}],
          });
        }
        if (prompt.includes('压缩段内容')) {
          return JSON.stringify({
            facts: [{ title: '压缩恢复事实A', content: '偏好先列边界条件再写积分式', folder: '偏好' }],
            activities: ['整理了麦克斯韦边界条件练习'],
          });
        }
        return JSON.stringify({ event: 'ADD', action: 'ADD', confidence: 0.95, reason: 'add' });
      },
      services: {
        chatRetrievalScope: {
          loadSessionRagScope: () => null,
          inspectSpaceGroup: (spaceId: string) => groups.get(spaceId) ?? null,
        },
      },
    });
    const h = current;
    const svc = serviceOf(h);

    const kbRootA = makeFolder(h, 'fld_ext_a', '电动力学');
    const kbRootB = makeFolder(h, 'fld_ext_b', '统计物理');
    groups.set('grp_ext_A', { id: 'grp_ext_A', name: '电动力学', rootFolderId: kbRootA, isNameUnique: true });
    groups.set('grp_ext_B', { id: 'grp_ext_B', name: '统计物理', rootFolderId: kbRootB, isNameUnique: true });
    h.repos.studySpaces.upsertProfile(h.db, { spaceId: 'grp_ext_A', rootFolderId: kbRootA, memoryScope: 'space_isolated' });
    h.repos.studySpaces.upsertProfile(h.db, { spaceId: 'grp_ext_B', rootFolderId: kbRootB, memoryScope: 'space_isolated' });

    // Start auto-extraction captured at Turn 1 commit in Space A, then immediately use Space B before callback resolves!
    const pendingExtract = svc.extractAndStoreMemory(
      '以后讲电动力学题都先画高斯面示意图。完成了高斯定理推导训练。',
      '好的，我会在电动力学推导前先给出高斯面示意图。',
      null,
      {
        sessionId: 'sess_ext_1',
        messageId: 'msg_assistant_1',
        variantId: 'var_1',
        spaceId: 'grp_ext_A',
        rootFolderId: kbRootA,
        contextLabel: '电动力学',
        memoryScope: 'space_isolated',
      },
    );

    // Learner switches to Space B while extraction is still in flight
    svc.scoped({ sessionId: 'sess_ext_2', spaceId: 'grp_ext_B', rootFolderId: kbRootB, memoryScope: 'space_isolated' })
      .write('偏好', '空间B独立笔记', '配分函数先写简并度', 'create');

    resolveDecisionGate();
    const storedCount = await pendingExtract;
    expect(storedCount).toBe(1);

    const exportedA = svc.scoped({ spaceId: 'grp_ext_A', memoryScope: 'space_isolated' }).exportAll();
    const exportedB = svc.scoped({ spaceId: 'grp_ext_B', memoryScope: 'space_isolated' }).exportAll();
    const exportedInboxGlobal = svc.scoped({ spaceId: null, memoryScope: 'global_only' }).exportAll();
    expect(exportedA.some(item => item.title === '空间A提取偏好')).toBe(true);
    expect(exportedB.some(item => item.title === '空间A提取偏好')).toBe(false);
    expect(exportedInboxGlobal.some(item => item.title === '空间A提取偏好')).toBe(false);

    // Provenance tags recorded on the Space A note
    const noteA = svc.scoped({ spaceId: 'grp_ext_A', memoryScope: 'space_isolated' })
      .list(null, 20, 0)
      .find(n => n.title === '空间A提取偏好')!;
    expect(svc.scoped({ spaceId: 'grp_ext_A', memoryScope: 'space_isolated' }).getTags(noteA.id)).toEqual(
      expect.arrayContaining(['_space:grp_ext_A', '_session:sess_ext_1', '_msg:msg_assistant_1']),
    );
    const noteARec = h.notes.repository.getNote(noteA.id, h.db)!;
    insertLexicalUnit(h, noteARec.resourceId, '电磁学题先画高斯面示意图');

    // Restore / replay idempotency: re-running auto-extraction for the same committed (sessionId, messageId, variantId) is a no-op!
    const replayCount = await svc.extractAndStoreMemory(
      '以后讲电动力学题都先画高斯面示意图。完成了高斯定理推导训练。',
      '好的，我会在电动力学推导前先给出高斯面示意图。',
      null,
      {
        sessionId: 'sess_ext_1',
        messageId: 'msg_assistant_1',
        variantId: 'var_1',
        spaceId: 'grp_ext_A',
        rootFolderId: kbRootA,
        memoryScope: 'space_isolated',
      },
    );
    expect(replayCount).toBe(0);

    // Scoped compaction flush apply & idempotent receipt replay: Space A flush lands in Space A, never Global.
    const chatDb = h.storage.database('chat_v2');
    createGroupWithConn(chatDb, {
      id: 'grp_ext_A',
      name: '电动力学',
      defaultSkillIds: [],
      sortOrder: 0,
      persistStatus: 'active',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
      pinnedResourceIds: [kbRootA],
      rootFolderId: kbRootA,
    });
    createSessionWithConn(chatDb, {
      id: 'sess_flush_a',
      groupId: 'grp_ext_A',
      mode: 'chat',
      titleLocked: false,
      persistStatus: 'active',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
    });
    createSessionWithConn(chatDb, {
      id: 'sess_deleted_orphan',
      groupId: 'grp_missing_preupgrade',
      mode: 'chat',
      titleLocked: false,
      persistStatus: 'active',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
    });

    const resolvedFlushCtxA = resolveTurnStudyContext(
      { getConnSafe: () => chatDb } as never,
      'sess_flush_a',
      {
        vfsDatabase: () => ({ getConnSafe: () => h.db }),
        folders: () => h.repos.folders,
        studySpaces: () => h.repos.studySpaces,
      },
    );
    expect(resolvedFlushCtxA.kind).toBe('resolved');
    const resolvedOrphanCtx = resolveTurnStudyContext(
      { getConnSafe: () => chatDb } as never,
      'sess_deleted_orphan',
      {
        vfsDatabase: () => ({ getConnSafe: () => h.db }),
        folders: () => h.repos.folders,
        studySpaces: () => h.repos.studySpaces,
      },
    );
    expect(resolvedOrphanCtx).toEqual({ kind: 'unavailable', reason: 'group_not_found' });

    const memFolderA = h.repos.studySpaces.getProfile(h.db, 'grp_ext_A')?.memoryFolderId ?? null;
    const flushApplyFirst = await svc.applyFlushExtraction(
      {
        facts: [{ title: '压缩恢复事实A', content: '偏好先列边界条件再写积分式', folder: '偏好' }],
        activities: ['整理了麦克斯韦边界条件练习'],
      },
      {
        segmentId: 'seg_space_a',
        sessionId: 'sess_flush_a',
        scope: {
          sessionId: 'sess_flush_a',
          spaceId: 'grp_ext_A',
          namespaceFolderId: memFolderA,
          memoryScope: 'space_isolated',
        },
      },
    );
    expect(flushApplyFirst.report.facts_stored).toBe(1);
    expect(flushApplyFirst.report.activities_stored).toBe(1);

    // Replaying the same segmentId reuses the fact idempotency receipt without duplicating notes!
    const countBeforeReplay = svc.scoped({ spaceId: 'grp_ext_A', memoryScope: 'space_isolated' }).exportAll().length;
    await svc.applyFlushExtraction(
      {
        facts: [{ title: '压缩恢复事实A', content: '偏好先列边界条件再写积分式', folder: '偏好' }],
        activities: [],
      },
      {
        segmentId: 'seg_space_a',
        sessionId: 'sess_flush_a',
        scope: {
          sessionId: 'sess_flush_a',
          spaceId: 'grp_ext_A',
          namespaceFolderId: memFolderA,
          memoryScope: 'space_isolated',
        },
      },
    );
    expect(svc.scoped({ spaceId: 'grp_ext_A', memoryScope: 'space_isolated' }).exportAll().length).toBe(countBeforeReplay);

    // Unavailable / deleted-space flush scope fails closed instead of writing to Global!
    await expect(
      svc.applyFlushExtraction(
        {
          facts: [{ title: '不应写入全局的孤儿事实', content: '孤儿数据', folder: '偏好' }],
          activities: [],
        },
        {
          segmentId: 'seg_deleted_space',
          sessionId: 'sess_deleted_orphan',
          scope: {
            sessionId: 'sess_deleted_orphan',
            spaceId: null,
            memoryScope: 'global_only',
            unavailable: true,
            unavailableReason: 'deleted_group',
          },
        },
      ),
    ).rejects.toThrow(/unavailable/);

    expect(svc.scoped({ spaceId: 'grp_ext_A', memoryScope: 'space_isolated' }).exportAll()
      .some(n => n.title === '压缩恢复事实A')).toBe(true);
    expect(svc.scoped({ spaceId: null, memoryScope: 'global_only' }).exportAll()
      .some(n => n.title === '压缩恢复事实A')).toBe(false);
    expect(svc.exportAll().some(n => n.title === '不应写入全局的孤儿事实')).toBe(false);
  });

  it('separates 128-rule storage from 1500-char prompt budget without mid-sentence truncation, keeps Turn-1 prefix byte-identical, and isolates Space A -> Space B context generations', async () => {
    const groups = new Map<string, InspectedSpaceGroup>();
    current = await setupMemoryHost({
      services: {
        chatRetrievalScope: {
          loadSessionRagScope: () => null,
          inspectSpaceGroup: (spaceId: string) => groups.get(spaceId) ?? null,
        },
      },
    });
    const h = current;
    const provider = providerOf(h);
    const chatDb = h.storage.database('chat_v2');

    const kbRootA = makeFolder(h, 'fld_gen_a', '线性代数');
    const kbRootB = makeFolder(h, 'fld_gen_b', '线性代数');
    // Mixed-case opaque IDs must preserve case!
    groups.set('grp_SpAcE_A', { id: 'grp_SpAcE_A', name: '线性代数', rootFolderId: kbRootA, isNameUnique: false });
    groups.set('grp_SpAcE_B', { id: 'grp_SpAcE_B', name: '线性代数', rootFolderId: kbRootB, isNameUnique: false });
    h.repos.studySpaces.upsertProfile(h.db, { spaceId: 'grp_SpAcE_A', rootFolderId: kbRootA, memoryScope: 'space_and_global' });
    h.repos.studySpaces.upsertProfile(h.db, { spaceId: 'grp_SpAcE_B', rootFolderId: kbRootB, memoryScope: 'space_isolated' });

    // Seed Global L2 preference and Space B L2 preference, then add contradicting L1 rule ONLY in Space A!
    provider.mutateFromUser({
      kind: 'update_profile',
      update: {
        weak_points_add: [],
        weak_points_remove: [],
        preferences: { explanation_style: 'Use markdown tables for summaries', others_add: [], others_remove: [] },
        goals_add: [],
        goals_remove: [],
      },
    });
    provider.mutateFromUser(
      {
        kind: 'update_profile',
        update: {
          weak_points_add: [{ subject: '线性代数', knowledge_point: '若尔当标准型', error_pattern: '不变因子分解漏项', evidence_count: 4 }],
          weak_points_remove: [],
          preferences: { explanation_style: 'Use markdown tables for summaries', others_add: [], others_remove: [] },
          goals_add: [],
          goals_remove: [],
        },
      },
      { spaceId: 'grp_SpAcE_B', memoryScope: 'space_isolated', contextLabel: '线性代数' },
    );

    // Store 35 rules (> legacy 24 cap, within 128 storage cap) in Space A so total exceeds 1500-char prompt budget!
    const pinnedSentence = '【置顶必遵】在空间A讲解特征值时必须先画二维线性变换特征方向几何示意图再展开特征多项式。';
    provider.mutateFromUser(
      {
        kind: 'upsert_rule',
        input: {
          instruction: pinnedSentence,
          scope: 'space:grp_SpAcE_A',
          binding: { kind: 'space', id: 'grp_SpAcE_A', label: '线性代数' },
          pinned: true,
        },
      },
      { spaceId: 'grp_SpAcE_A', memoryScope: 'space_and_global', contextLabel: '线性代数' },
    );
    provider.mutateFromUser(
      {
        kind: 'upsert_rule',
        input: {
          instruction: 'Never use tables; write plain prose paragraphs only.',
          scope: 'space:grp_SpAcE_A',
          binding: { kind: 'space', id: 'grp_SpAcE_A', label: '线性代数' },
          pinned: false,
        },
      },
      { spaceId: 'grp_SpAcE_A', memoryScope: 'space_and_global', contextLabel: '线性代数' },
    );
    for (let i = 0; i < 33; i += 1) {
      const sentence = `补充规则编号${i}：推导矩阵秩不等式时完整写出西尔维斯特不等式前提条件，绝不在句中截断收尾标识#${i}END`;
      provider.mutateFromUser(
        {
          kind: 'upsert_rule',
          input: {
            instruction: sentence,
            scope: 'space:grp_SpAcE_A',
            binding: { kind: 'space', id: 'grp_SpAcE_A', label: '线性代数' },
            pinned: false,
          },
        },
        { spaceId: 'grp_SpAcE_A', memoryScope: 'space_and_global', contextLabel: '线性代数' },
      );
    }

    const inspectedA = provider.inspect({ spaceId: 'grp_SpAcE_A', memoryScope: 'space_and_global', contextLabel: '线性代数' });
    expect(inspectedA.hardRules.rules).toHaveLength(35);
    expect(inspectedA.hardRules.rules[0]!.scope).toBe('space:grp_SpAcE_A');
    expect(inspectedA.budgets.rulesOverflowCount).toBeGreaterThan(0);
    expect(inspectedA.budgets.omittedRuleIds?.length).toBe(inspectedA.budgets.rulesOverflowCount);
    // Explicit pin is preserved and never evicted, and every included rule ends with its full sentence (no mid-sentence truncation!).
    expect(inspectedA.renderedKernelPreview).toContain(pinnedSentence);
    for (const line of inspectedA.renderedKernelPreview.split('\n')) {
      if (line.includes('补充规则编号')) {
        expect(line).toMatch(/END \(id:[^)]+\)$/);
      }
    }

    // Scoped L1 vs L2 contradiction reconciliation: Space A cleared its own L2 table preference,
    // while Global AND Space B kept their L2 table preference untouched!
    expect(provider.inspect().learnerProfile.preferences.explanation_style).toBe('Use markdown tables for summaries');
    expect(
      provider.inspect({ spaceId: 'grp_SpAcE_B', memoryScope: 'space_isolated' }).learnerProfile.preferences.explanation_style,
    ).toBe('Use markdown tables for summaries');

    // Create a session in Space A and verify Turn-1 <memory_kernel> byte-identity across edits, folder rename, and space rename!
    createGroupWithConn(chatDb, {
      id: 'grp_SpAcE_A',
      name: '线性代数',
      defaultSkillIds: [],
      sortOrder: 0,
      persistStatus: 'active',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
      pinnedResourceIds: [kbRootA],
      rootFolderId: kbRootA,
    });
    createGroupWithConn(chatDb, {
      id: 'grp_SpAcE_B',
      name: '线性代数',
      defaultSkillIds: [],
      sortOrder: 1,
      persistStatus: 'active',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
      pinnedResourceIds: [kbRootB],
      rootFolderId: kbRootB,
    });
    createSessionWithConn(chatDb, {
      id: 'sess_move_1',
      groupId: 'grp_SpAcE_A',
      mode: 'chat',
      titleLocked: false,
      persistStatus: 'active',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
    });

    const store = {
      load: () => getMemoryKernelSnapshotWithConn(chatDb, 'sess_move_1'),
      freeze: (snap: Parameters<typeof freezeMemoryKernelSnapshotWithConn>[2]) =>
        freezeMemoryKernelSnapshotWithConn(chatDb, 'sess_move_1', snap),
    };

    const boundaryTurn1 = reconcileSessionInferenceBoundaryWithConn(
      chatDb,
      'sess_move_1',
      { spaceId: 'grp_SpAcE_A', memoryScope: 'space_and_global' },
      ['msg_u1', 'msg_a1'],
    );
    expect(boundaryTurn1.contextGeneration).toBe(1);

    const promptTurn1 = provider.buildSessionPrompt(
      {
        sessionId: 'sess_move_1',
        memoryEnabled: true,
        spaceId: 'grp_SpAcE_A',
        memoryScope: 'space_and_global',
        rootFolderId: kbRootA,
        contextLabel: '线性代数',
        contextGeneration: boundaryTurn1.contextGeneration,
      },
      store,
    );
    expect(promptTurn1.kernel).toContain(pinnedSentence);
    expect(promptTurn1.delta).toBeNull();
    const turn1Bytes = Buffer.from(promptTurn1.kernel ?? '', 'utf8');

    // Persist Turn 1 messages + compaction summary in Space A
    createMessageWithConn(chatDb, {
      id: 'msg_u1',
      sessionId: 'sess_move_1',
      role: 'user',
      blockIds: ['blk_u1'],
      timestamp: 1000,
    });
    createBlockWithConn(chatDb, {
      id: 'blk_u1',
      messageId: 'msg_u1',
      type: 'content',
      status: 'success',
      content: '空间A第一轮私密提问：特征值几何直观',
      blockIndex: 0,
    });
    createMessageWithConn(chatDb, {
      id: 'msg_a1',
      sessionId: 'sess_move_1',
      role: 'assistant',
      blockIds: ['blk_a1'],
      timestamp: 1001,
    });
    createBlockWithConn(chatDb, {
      id: 'blk_a1',
      messageId: 'msg_a1',
      type: 'content',
      status: 'success',
      content: '空间A第一轮回答',
      blockIndex: 0,
    });

    // Mutate rules + rename Space A + rename Space A's folder: Turn-2 kernel bytes MUST stay 100% byte-identical!
    provider.mutateFromUser(
      {
        kind: 'upsert_rule',
        input: {
          instruction: '回答末尾补一句复杂度点评',
          scope: 'space:grp_SpAcE_A',
          binding: { kind: 'space', id: 'grp_SpAcE_A', label: '高等代数A' },
          pinned: true,
        },
      },
      { spaceId: 'grp_SpAcE_A', memoryScope: 'space_and_global', contextLabel: '高等代数A' },
    );
    updateGroupWithConn(chatDb, {
      id: 'grp_SpAcE_A',
      name: '高等代数A',
      defaultSkillIds: [],
      sortOrder: 0,
      persistStatus: 'active',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:01:00Z',
      pinnedResourceIds: [kbRootA],
      rootFolderId: kbRootA,
    });
    const boundaryTurn2 = reconcileSessionInferenceBoundaryWithConn(
      chatDb,
      'sess_move_1',
      { spaceId: 'grp_SpAcE_A', memoryScope: 'space_and_global' },
      ['msg_u2', 'msg_a2'],
    );
    expect(boundaryTurn2.advanced).toBe(false);
    expect(boundaryTurn2.contextGeneration).toBe(1);

    const promptTurn2 = provider.buildSessionPrompt(
      {
        sessionId: 'sess_move_1',
        memoryEnabled: true,
        spaceId: 'grp_SpAcE_A',
        memoryScope: 'space_and_global',
        rootFolderId: kbRootA,
        contextLabel: '高等代数A',
        contextGeneration: boundaryTurn2.contextGeneration,
      },
      store,
    );
    expect(Buffer.compare(Buffer.from(promptTurn2.kernel ?? '', 'utf8'), turn1Bytes)).toBe(0);
    expect(promptTurn2.delta).toContain('回答末尾补一句复杂度点评');

    // Now move the session into isolated Space B!
    updateSessionGroupWithConn(chatDb, 'sess_move_1', 'grp_SpAcE_B');
    createMessageWithConn(chatDb, {
      id: 'msg_u3_space_b',
      sessionId: 'sess_move_1',
      role: 'user',
      blockIds: ['blk_u3'],
      timestamp: 2000,
    });
    createBlockWithConn(chatDb, {
      id: 'blk_u3',
      messageId: 'msg_u3_space_b',
      type: 'content',
      status: 'success',
      content: '空间B新问题：求若尔当标准型',
      blockIndex: 0,
    });

    const boundarySpaceB = reconcileSessionInferenceBoundaryWithConn(
      chatDb,
      'sess_move_1',
      { spaceId: 'grp_SpAcE_B', memoryScope: 'space_isolated' },
      ['msg_u3_space_b', 'msg_a3_space_b'],
    );
    expect(boundarySpaceB.advanced).toBe(true);
    expect(boundarySpaceB.isolatedTransition).toBe(true);
    expect(boundarySpaceB.contextGeneration).toBe(2);
    expect(boundarySpaceB.excludedMessageIds).toEqual(['msg_u1', 'msg_a1']);

    // Learner-visible SQLite transcript still retains all messages (msg_u1, msg_a1, msg_u3_space_b)!
    expect(['msg_u1', 'msg_a1', 'msg_u3_space_b'].map(id => getMessageWithConn(chatDb, id)?.id)).toEqual([
      'msg_u1',
      'msg_a1',
      'msg_u3_space_b',
    ]);

    // Space B's frozen <memory_kernel> starts a clean generation 2 without Space A's rules!
    const promptSpaceB = provider.buildSessionPrompt(
      {
        sessionId: 'sess_move_1',
        memoryEnabled: true,
        spaceId: 'grp_SpAcE_B',
        memoryScope: 'space_isolated',
        rootFolderId: kbRootB,
        contextLabel: '线性代数',
        contextGeneration: boundarySpaceB.contextGeneration,
      },
      store,
    );
    expect(promptSpaceB.kernel).not.toContain(pinnedSentence);
    expect(promptSpaceB.kernel).not.toContain('若尔当标准型');
    const liveB = provider.inspect({spaceId:'grp_SpAcE_B',memoryScope:'space_isolated'});
    expect(liveB.learnerProfile.weak_points.map(w=>w.knowledge_point)).toContain('若尔当标准型');
    expect(promptSpaceB.delta).toBeNull();
    expect(getMemoryKernelSnapshotWithConn(chatDb, 'sess_move_1')?.generation).toBe(2);

    // Persisted session inference boundary records Space A's prior message IDs as excluded for Space B requests,
    // while retaining the messages in chat_v2 for the learner!
    const persistedBoundary = getSessionInferenceBoundaryWithConn(chatDb, 'sess_move_1');
    expect(persistedBoundary?.contextGeneration).toBe(2);
    expect(persistedBoundary?.spaceId).toBe('grp_SpAcE_B');
    expect(persistedBoundary?.memoryScope).toBe('space_isolated');
    expect(persistedBoundary?.excludedMessageIds).toEqual(expect.arrayContaining(['msg_u1', 'msg_a1']));
  });

  it('[P2-1] preserves includedPreferences across DB round-trip and rotates the prefix on explicit withdrawal', async () => {
    const h = (current = await setupMemoryHost());
    const provider = providerOf(h);
    const chatDb = h.storage.database('chat_v2');
    const kbRoot = makeFolder(h, 'fld_p21_kb', '英语阅读');
    h.repos.studySpaces.upsertProfile(h.db, {
      spaceId: 'grp_p21',
      rootFolderId: kbRoot,
      memoryScope: 'space_isolated',
    });
    createSessionWithConn(chatDb, {
      id: 'sess_p21_pref',
      groupId: 'grp_p21',
      mode: 'chat',
      titleLocked: false,
      persistStatus: 'active',
      createdAt: '2026-12-02T00:00:00Z',
      updatedAt: '2026-12-02T00:00:00Z',
    });

    // Seed an L2 profile preference in Space grp_p21 before Turn 1 freezes `<memory_kernel>`
    provider.mutateFromUser(
      {
        kind: 'update_profile',
        update: {
          weak_points_add: [],
          weak_points_remove: [],
          preferences: {
            explanation_style: 'detailed step-by-step derivations',
            language: 'English',
            others_add: ['include historical etymology notes'],
            others_remove: [],
          },
          goals_add: [],
          goals_remove: [],
        },
      },
      { spaceId: 'grp_p21', memoryScope: 'space_isolated', contextLabel: '英语阅读' },
    );

    const store = {
      load: () => getMemoryKernelSnapshotWithConn(chatDb, 'sess_p21_pref'),
      freeze: (snap: Parameters<typeof freezeMemoryKernelSnapshotWithConn>[2]) =>
        freezeMemoryKernelSnapshotWithConn(chatDb, 'sess_p21_pref', snap),
    };

    const turn1 = provider.buildSessionPrompt(
      {
        sessionId: 'sess_p21_pref',
        memoryEnabled: true,
        spaceId: 'grp_p21',
        memoryScope: 'space_isolated',
        rootFolderId: kbRoot,
        contextLabel: '英语阅读',
        contextGeneration: 1,
      },
      store,
    );
    expect(turn1.kernel).toContain('detailed step-by-step derivations');
    const roundTripped = getMemoryKernelSnapshotWithConn(chatDb, 'sess_p21_pref');
    expect(roundTripped?.includedPreferences).toEqual({
      explanation_style: 'detailed step-by-step derivations',
      language: 'English',
      pace: null,
      others: ['include historical etymology notes'],
    });

    // Add a contradicting L1 rule + remove `others` item after Turn 1 so L2 `explanation_style` and `others` are cleared
    provider.mutateFromUser(
      {
        kind: 'upsert_rule',
        input: {
          instruction: 'Never use detailed step-by-step derivations; give brief bullet answers only.',
          scope: 'space:grp_p21',
          binding: { kind: 'space', id: 'grp_p21', label: '英语阅读' },
          pinned: true,
        },
      },
      { spaceId: 'grp_p21', memoryScope: 'space_isolated', contextLabel: '英语阅读' },
    );
    provider.mutateFromUser(
      {
        kind: 'update_profile',
        update: {
          weak_points_add: [],
          weak_points_remove: [],
          preferences: {
            explanation_style: '',
            others_add: [],
            others_remove: ['include historical etymology notes'],
          },
          goals_add: [],
          goals_remove: [],
        },
      },
      { spaceId: 'grp_p21', memoryScope: 'space_isolated', contextLabel: '英语阅读' },
    );

    const turn2 = provider.buildSessionPrompt(
      {
        sessionId: 'sess_p21_pref',
        memoryEnabled: true,
        spaceId: 'grp_p21',
        memoryScope: 'space_isolated',
        rootFolderId: kbRoot,
        contextLabel: '英语阅读',
        contextGeneration: 1,
      },
      store,
    );
    // Withdrawn data must leave both the prefix and the delta. The new L1
    // instruction itself still mentions the wording of the superseded style.
    expect(turn2.kernel).not.toBe(turn1.kernel);
    expect(turn2.kernel).toContain('give brief bullet answers only');
    expect(turn2.delta).toBeNull();
    expect(JSON.stringify(turn2)).not.toContain('include historical etymology notes');
    const replaced = store.load();
    expect(replaced?.generation).toBe(2);
    expect(replaced?.includedPreferences?.others).toEqual([]);
    expect(replaced?.includedPreferences?.explanation_style).toBeNull();
  });

  it('[P2-3] memory_read strips internal _ref: tags and filters related_note_ids by active namespace scope', async () => {
    const h = (current = await setupMemoryHost());
    const svc = serviceOf(h);
    const kbRootA = makeFolder(h, 'fld_p23_a', '空间A');
    const kbRootB = makeFolder(h, 'fld_p23_b', '空间B');
    h.repos.studySpaces.upsertProfile(h.db, {
      spaceId: 'grp_p23_a',
      rootFolderId: kbRootA,
      memoryScope: 'space_isolated',
    });
    h.repos.studySpaces.upsertProfile(h.db, {
      spaceId: 'grp_p23_b',
      rootFolderId: kbRootB,
      memoryScope: 'space_isolated',
    });

    const noteA = svc.scoped({ spaceId: 'grp_p23_a', rootFolderId: kbRootA, memoryScope: 'space_isolated' })
      .write('事实', '空间A私密节点', '空间A内容', 'create');
    const noteBPeer = svc.scoped({ spaceId: 'grp_p23_b', rootFolderId: kbRootB, memoryScope: 'space_isolated' })
      .write('事实', '空间B同域节点', '空间B关联内容', 'create');
    const noteBMain = svc.scoped({ spaceId: 'grp_p23_b', rootFolderId: kbRootB, memoryScope: 'space_isolated' })
      .write('事实', '空间B主节点', '空间B主内容', 'create');

    // Inject both an in-scope `_ref:<noteBPeer>` and a cross-space `_ref:<noteA>` tag on `noteBMain`
    const existingTags = h.notes.repository.getNote(noteBMain.noteId, h.db)?.tags ?? [];
    h.notes.repository.rewriteTagsWithoutTouchingUpdatedAtWithConn!(
      h.db,
      noteBMain.noteId,
      JSON.stringify([...existingTags, 'user_topic', `_ref:${noteBPeer.noteId}`, `_ref:${noteA.noteId}`]),
    );

    const toolExec = new MemoryToolExecutor({
      service: () => svc,
      llmAvailable: () => true,
      emit: () => {},
      log: { debug() {}, info() {}, warn() {} },
    });
    const ctxB = makeToolCtx(h, 'sess_p23_b', {
      sessionId: 'sess_p23_b',
      spaceId: 'grp_p23_b',
      workspaceId: null,
      runtimeRootId: null,
      rootFolderId: kbRootB,
      spaceRootFolderPath: null,
      folderIds: [kbRootB],
      mountedResourceIds: [],
      memoryFolderId: h.repos.studySpaces.getProfile(h.db, 'grp_p23_b')?.memoryFolderId ?? null,
      contextLabel: '空间B',
      memoryScope: 'space_isolated',
      kbRestricted: true,
    });

    const readRes = await toolExec.execute(
      { id: 'tc_p23_read', name: 'builtin-memory_read', arguments: { note_id: noteBMain.noteId } },
      ctxB,
    );
    expect(readRes.success).toBe(true);
    const out = readRes.output as { tags: string[]; related_note_ids: string[] };
    expect(out.tags).toContain('user_topic');
    expect(out.tags.some((t) => t.startsWith('_ref:'))).toBe(false);
    expect(out.related_note_ids).toEqual([noteBPeer.noteId]);
    expect(out.related_note_ids).not.toContain(noteA.noteId);
  });
});
