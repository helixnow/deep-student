import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import paths from '../../../platform/paths/index.ts';
import { createSettingsStore } from '../../../platform/settings/index.ts';
import vfsRepos from '../../vfs-repos/index.ts';
import notes from '../index.ts';
import { configureNotesRepository, noteRepository } from '../repository/notes.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { ExecutionContext } from '../../../kernel/agent-api.ts';
import { CanvasToolExecutor } from '../src/canvas-tool.ts';

type Host = Awaited<ReturnType<typeof createTestHost>>;
type Storage = ReturnType<typeof createStorageService>;
let host: Host;
let storage: Storage;

beforeAll(async () => {
  host = await createTestHost();
  const root = mkdtempSync(join(host.app.dataDir, 'notes-p1-scope-'));
  storage = createStorageService({ baseDir: root, dataLocalDir: root });
  await storage.migrations.runAll();
  host.ctx.provide('storage', storage);
  host.ctx.provide('settings', createSettingsStore({
    db: () => storage.database('mistakes'), secureStore: () => null, isSensitiveKey: () => false,
  }));
  await host.install(paths, vfsRepos, notes);
}, 120000);

afterAll(async () => {
  configureNotesRepository(null);
  await host.dispose();
  storage.dispose();
});

beforeEach(() => {
  const database = storage.database('vfs');
  database.exec(`PRAGMA foreign_keys=OFF;
    DELETE FROM vfs_study_space_profiles;
    DELETE FROM memory_config;
    DELETE FROM mindmap_versions;
    DELETE FROM mindmaps;
    DELETE FROM folder_items;
    DELETE FROM folders;
    DELETE FROM notes;
    DELETE FROM __change_log;
    DELETE FROM resources;
    PRAGMA foreign_keys=ON;`);
}, 30000);

function db(): SqlExecutor {
  return storage.database('vfs');
}

function executor(): CanvasToolExecutor {
  return new CanvasToolExecutor({ conn: db });
}

function call(name: string, args: Record<string, unknown>) {
  return { id: 'call-scope-1', name, arguments: args };
}

function makeCtx(overrides: Record<string, unknown> = {}): ExecutionContext {
  return {
    ids: {
      sessionId: 'sess-b',
      messageId: 'msg-b',
      blockId: 'blk-b',
      toolCallId: 'call-scope-1',
      round: 0,
    },
    request: {},
    host: { emit: () => undefined },
    services: host.ctx,
    cancel: new AbortController().signal,
    isCancelled: () => false,
    ...overrides,
  } as unknown as ExecutionContext;
}

function createFolder(id: string, title: string, parentId?: string): string {
  const now = Date.now();
  host.ctx.vfsRepo.folders.createFolder(db(), {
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

describe('[P1-1] CanvasToolExecutor system/memory subtree exclusion and TurnStudyContext isolation', () => {
  it('unconditionally excludes Global memory, Study Space private memory, and __system__ subtrees even when kbRestricted is false', async () => {
    const sysRoot = createFolder('fld_sys_root', '__system__');
    const spaceMemRoot = createFolder('fld_space_a_mem', 'space_a_memory', sysRoot);
    const spaceMemSub = createFolder('fld_space_a_mem_pref', '偏好', spaceMemRoot);
    const globalMemRoot = createFolder('fld_global_mem', '记忆');
    const globalMemSub = createFolder('fld_global_mem_fact', '事实', globalMemRoot);
    const kbFolder = createFolder('fld_public_kb', '公开学习资料');

    db().run(
      `INSERT INTO memory_config (key, value, updated_at) VALUES ('memory_root_folder_id', ?1, ?2)`,
      [globalMemRoot, new Date().toISOString()],
    );
    host.ctx.vfsRepo.studySpaces.upsertProfile(db(), {
      spaceId: 'grp_space_a',
      rootFolderId: kbFolder,
      memoryFolderId: spaceMemRoot,
      memoryScope: 'space_isolated',
    });

    const spaceMemNote = noteRepository.createNoteInFolder(
      { title: '空间A私密记忆', content: '高斯面推导偏好 secret_token_alpha', tags: ['mem'] },
      spaceMemSub,
      db(),
    );
    const globalMemNote = noteRepository.createNoteInFolder(
      { title: '全局记忆条目', content: '全局微积分薄弱点 secret_token_global', tags: ['mem'] },
      globalMemSub,
      db(),
    );
    const sysNote = noteRepository.createNoteInFolder(
      { title: '系统内部记录', content: '系统内部 secret_token_sys', tags: [] },
      sysRoot,
      db(),
    );
    const hiddenNote = noteRepository.createNoteInFolder(
      { title: '__user_profile__', content: '隐藏系统笔记 secret_token_hidden', tags: [] },
      kbFolder,
      db(),
    );
    const kbNote = noteRepository.createNoteInFolder(
      { title: '傅里叶变换讲义', content: '公开讲义正文 secret_token_public', tags: ['math'] },
      kbFolder,
      db(),
    );

    const unscopedCtx = makeCtx({
      study_context: {
        spaceId: null,
        rootFolderId: null,
        folderIds: [],
        kbRestricted: false,
        mountedResourceIds: [],
      },
    });

    // 1. note_list hides all memory/system/hidden notes and returns empty on memory/system folder_id
    const listAll = await executor().execute(call('note_list', {}), unscopedCtx);
    expect(listAll.success).toBe(true);
    const listedIds = ((listAll.output as { notes: Array<{ id: string }> }).notes).map((n) => n.id);
    expect(listedIds).toEqual([kbNote.id]);

    const listMemFolder = await executor().execute(
      call('note_list', { folder_id: spaceMemSub }),
      unscopedCtx,
    );
    expect(listMemFolder.success).toBe(true);
    expect((listMemFolder.output as { notes: unknown[] }).notes).toEqual([]);

    // 2. note_search never leaks memory/system/hidden notes
    const searchRes = await executor().execute(
      call('note_search', { query: 'secret_token' }),
      unscopedCtx,
    );
    expect(searchRes.success).toBe(true);
    const searchIds = ((searchRes.output as { results: Array<{ id: string }> }).results).map((r) => r.id);
    expect(searchIds).toEqual([kbNote.id]);

    // 3. note_read & note_review deny memory/system/hidden notes even if forged as companion canvas_note_id
    for (const protectedNote of [spaceMemNote, globalMemNote, sysNote, hiddenNote]) {
      const readRes = await executor().execute(
        call('note_read', { note_id: protectedNote.id }),
        makeCtx({ canvas_note_id: protectedNote.id }),
      );
      expect(readRes.success).toBe(false);
      expect(readRes.error).not.toContain(protectedNote.title);

      const reviewRes = await executor().execute(
        call('note_review', {
          note_id: protectedNote.id,
          findings: [{ explanation: '尝试审阅记忆笔记', quoted_text: 'secret_token' }],
        }),
        makeCtx({ canvas_note_id: protectedNote.id }),
      );
      expect(reviewRes.success).toBe(false);

      // Mutations are denied before OCC conflict check so updatedAt is never leaked
      for (const [toolName, extraArgs] of [
        ['note_append', { content: '篡改追加', expected_updated_at: '2020-01-01T00:00:00.000Z' }],
        ['note_replace', { search: 'secret', replace: 'pwn', expected_updated_at: '2020-01-01T00:00:00.000Z' }],
        ['note_set', { content: '覆盖记忆', expected_updated_at: '2020-01-01T00:00:00.000Z' }],
        ['note_update_tags', { tags: ['hacked'], expected_updated_at: '2020-01-01T00:00:00.000Z' }],
        ['note_delete', { expected_updated_at: '2020-01-01T00:00:00.000Z' }],
      ] as const) {
        const mutRes = await executor().execute(
          call(toolName, { note_id: protectedNote.id, ...extraArgs }),
          unscopedCtx,
        );
        expect(mutRes.success).toBe(false);
        expect(mutRes.error).not.toContain(protectedNote.updatedAt);
      }
    }

    // 4. note_create blocks creating inside memory/system folders or with __*__ reserved title
    for (const forbiddenFolder of [sysRoot, spaceMemSub, globalMemSub]) {
      const createInMem = await executor().execute(
        call('note_create', { title: '注入记忆', content: 'x', folder_id: forbiddenFolder }),
        unscopedCtx,
      );
      expect(createInMem.success).toBe(false);
    }
    const createHiddenTitle = await executor().execute(
      call('note_create', { title: '__cat_injected__', content: 'x', folder_id: kbFolder }),
      unscopedCtx,
    );
    expect(createHiddenTitle.success).toBe(false);

    // Original memory notes remain untouched
    expect(noteRepository.getNoteContent(spaceMemNote.id, db())).toContain('secret_token_alpha');
    expect(noteRepository.getNoteContent(globalMemNote.id, db())).toContain('secret_token_global');
  });

  it('isolates space_isolated Session B across note_*, defaults note_create to rootFolderId, and fails closed when unavailable', async () => {
    const sysRoot = createFolder('fld_sys_iso', '__system__');
    const memA = createFolder('fld_mem_iso_a', 'mem_a', sysRoot);
    const kbRootA = createFolder('fld_kb_a', '空间A电动力学');
    const kbRootB = createFolder('fld_kb_b', '空间B统计物理');
    const kbSubB = createFolder('fld_kb_b_sub', '系综理论', kbRootB);
    const sharedVault = createFolder('fld_shared_vault', '外部参考库');

    host.ctx.vfsRepo.studySpaces.upsertProfile(db(), {
      spaceId: 'grp_iso_a',
      rootFolderId: kbRootA,
      memoryFolderId: memA,
      memoryScope: 'space_isolated',
    });

    const noteMemA = noteRepository.createNoteInFolder(
      { title: '空间A记忆绝密', content: 'cross_leak_keyword 电动力学私密偏好', tags: ['a'] },
      memA,
      db(),
    );
    const noteKbA = noteRepository.createNoteInFolder(
      { title: '空间A麦克斯韦讲义', content: 'cross_leak_keyword 麦克斯韦应力张量', tags: ['a'] },
      kbRootA,
      db(),
    );
    const noteKbB = noteRepository.createNoteInFolder(
      { title: '空间B配分函数笔记', content: 'cross_leak_keyword 正则系综配分函数', tags: ['b'] },
      kbSubB,
      db(),
    );
    const mountedSharedNote = noteRepository.createNoteInFolder(
      { title: '挂载的数学手册', content: 'cross_leak_keyword 高斯积分公式', tags: ['mounted'] },
      sharedVault,
      db(),
    );
    const companionExternalNote = noteRepository.createNoteInFolder(
      { title: '当前打开的伴随草稿', content: '伴随编辑正文', tags: ['companion'] },
      sharedVault,
      db(),
    );

    const mindmapA = host.ctx.vfsRepo.mindmaps.createMindmap(db(), {
      title: '空间A导图',
      content: JSON.stringify({ root: { data: { id: 'n_a', text: '节点A' }, children: [] } }),
    });
    host.ctx.vfsRepo.folders.addItemToFolder(db(), {
      id: 'fi_mm_a',
      folderId: kbRootA,
      itemType: 'mindmap',
      itemId: mindmapA.id,
      sortOrder: 0,
      createdAt: Date.now(),
    });
    const mindmapB = host.ctx.vfsRepo.mindmaps.createMindmap(db(), {
      title: '空间B导图',
      content: JSON.stringify({ root: { data: { id: 'n_b', text: '节点B' }, children: [] } }),
    });
    host.ctx.vfsRepo.folders.addItemToFolder(db(), {
      id: 'fi_mm_b',
      folderId: kbRootB,
      itemType: 'mindmap',
      itemId: mindmapB.id,
      sortOrder: 0,
      createdAt: Date.now(),
    });

    const sessionBCtx = makeCtx({
      session_id: 'sess_space_b',
      canvas_note_id: companionExternalNote.id,
      study_context: {
        spaceId: 'grp_iso_b',
        rootFolderId: kbRootB,
        folderIds: [kbRootB, kbSubB],
        kbRestricted: true,
        mountedResourceIds: [mountedSharedNote.resourceId],
      },
      study_context_resolution: {
        kind: 'resolved',
        value: {
          spaceId: 'grp_iso_b',
          rootFolderId: kbRootB,
          folderIds: [kbRootB, kbSubB],
          kbRestricted: true,
          mountedResourceIds: [mountedSharedNote.resourceId],
        },
      },
    });

    // 1. note_list & note_search only return Space B's folder items + mountedResourceIds (never Space A KB or Memory A)
    const listB = await executor().execute(call('note_list', {}), sessionBCtx);
    expect(listB.success).toBe(true);
    const listedIds = ((listB.output as { notes: Array<{ id: string }> }).notes).map((n) => n.id).sort();
    expect(listedIds).toEqual([noteKbB.id, mountedSharedNote.id].sort());

    const listCrossFolder = await executor().execute(
      call('note_list', { folder_id: kbRootA }),
      sessionBCtx,
    );
    expect(listCrossFolder.success).toBe(true);
    expect((listCrossFolder.output as { notes: unknown[] }).notes).toEqual([]);

    const searchB = await executor().execute(
      call('note_search', { query: 'cross_leak_keyword' }),
      sessionBCtx,
    );
    expect(searchB.success).toBe(true);
    const searchedIds = ((searchB.output as { results: Array<{ id: string }> }).results).map((r) => r.id).sort();
    expect(searchedIds).toEqual([noteKbB.id, mountedSharedNote.id].sort());

    // 2. Cross-space read/review/mutate/delete on Space A's KB note and Memory A note are all rejected
    for (const forbidden of [noteMemA, noteKbA]) {
      const readRes = await executor().execute(call('note_read', { note_id: forbidden.id }), sessionBCtx);
      expect(readRes.success).toBe(false);
      expect(readRes.error).not.toContain(forbidden.title);

      const reviewRes = await executor().execute(
        call('note_review', {
          note_id: forbidden.id,
          findings: [{ explanation: '越权审阅', quoted_text: 'cross_leak_keyword' }],
        }),
        sessionBCtx,
      );
      expect(reviewRes.success).toBe(false);

      const overwriteRes = await executor().execute(
        call('note_set', {
          note_id: forbidden.id,
          content: '越权覆盖',
          expected_updated_at: forbidden.updatedAt,
        }),
        sessionBCtx,
      );
      expect(overwriteRes.success).toBe(false);

      const deleteRes = await executor().execute(
        call('note_delete', {
          note_id: forbidden.id,
          expected_updated_at: forbidden.updatedAt,
        }),
        sessionBCtx,
      );
      expect(deleteRes.success).toBe(false);
    }

    // Cross-space mindmap review is also rejected while in-scope mindmapB succeeds
    const crossMapReview = await executor().execute(
      call('note_review', {
        target_kind: 'mindmap',
        mindmap_id: mindmapA.id,
        findings: [{ node_id: 'n_a', explanation: '越权导图审阅' }],
      }),
      sessionBCtx,
    );
    expect(crossMapReview.success).toBe(false);

    const allowedMapReview = await executor().execute(
      call('note_review', {
        target_kind: 'mindmap',
        mindmap_id: mindmapB.id,
        findings: [{ node_id: 'n_b', explanation: '合法导图审阅' }],
      }),
      sessionBCtx,
    );
    expect(allowedMapReview.success).toBe(true);

    // Active companion note (`canvas_note_id`) can be read and appended when not a system/memory note
    const companionRead = await executor().execute(call('note_read', {}), sessionBCtx);
    expect(companionRead.success).toBe(true);
    expect((companionRead.output as { noteId: string }).noteId).toBe(companionExternalNote.id);

    // 3. note_create without explicit folder_id lands inside Space B's rootFolderId (`kbRootB`)!
    const createdInB = await executor().execute(
      call('note_create', { title: '空间B新建课堂总结', content: '巨正则系综推导' }),
      sessionBCtx,
    );
    expect(createdInB.success).toBe(true);
    const createdId = (createdInB.output as { noteId: string }).noteId;
    const createdPlacement = db().get<{ folder_id: string | null }>(
      "SELECT folder_id FROM folder_items WHERE item_type = 'note' AND item_id = ?1 AND deleted_at IS NULL",
      [createdId],
    );
    expect(createdPlacement?.folder_id).toBe(kbRootB);

    // Explicit out-of-scope folder_id or 'root' is rejected in kbRestricted mode
    const createInA = await executor().execute(
      call('note_create', { title: '越权创建到A', content: 'x', folder_id: kbRootA }),
      sessionBCtx,
    );
    expect(createInA.success).toBe(false);
    const createInGlobalRoot = await executor().execute(
      call('note_create', { title: '越权创建到全局根', content: 'x', folder_id: 'root' }),
      sessionBCtx,
    );
    expect(createInGlobalRoot.success).toBe(false);

    // Omitting folder_id when spaceId !== null and rootFolderId === null is rejected cleanly
    const rootlessSpaceCtx = makeCtx({
      study_context_resolution: {
        kind: 'resolved',
        value: {
          spaceId: 'grp_rootless',
          rootFolderId: null,
          folderIds: [kbSubB],
          kbRestricted: true,
          mountedResourceIds: [],
        },
      },
    });
    const rootlessCreate = await executor().execute(
      call('note_create', { title: '无根空间未指定目录', content: 'x' }),
      rootlessSpaceCtx,
    );
    expect(rootlessCreate.success).toBe(false);

    // 4. Fail-closed when study_context_resolution is unavailable
    const unavailableCtx = makeCtx({
      study_context_resolution: { kind: 'unavailable', reason: 'group_not_found' },
    });
    for (const [toolName, toolArgs] of [
      ['note_list', {}],
      ['note_search', { query: '配分函数' }],
      ['note_read', { note_id: noteKbB.id }],
      ['note_create', { title: '孤儿会话创建', content: 'x' }],
    ] as const) {
      const res = await executor().execute(call(toolName, toolArgs), unavailableCtx);
      expect(res.success).toBe(false);
      expect(res.error).toContain('group_not_found');
    }
  });
});
