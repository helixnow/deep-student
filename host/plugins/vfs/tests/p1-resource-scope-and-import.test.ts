import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestHost, type TestHost } from '../../../kernel/testing.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import { createSettingsService } from '../../../platform/settings/index.ts';
import pathsPlugin from '../../../platform/paths/index.ts';
import agentPlugin from '../../agent-skills/index.ts';
import agentWorkspacePlugin from '../../agent-workspace/index.ts';
import notesPlugin from '../../notes/index.ts';
import reposPlugin from '../../vfs-repos/index.ts';
import indexPlugin from '../../vfs-index/index.ts';
import vfsPlugin from '../index.ts';
import { BackendEventsSink, ChatV2Emitter, type ToolResultInfo } from '../../chat/api.ts';
import type { MemoryOperationScope } from '../../memory/api.ts';
import { BuiltinResourceExecutor, type ResourceToolContext } from '../src/tools/resource-executor.ts';
import { recordSessionImportedResourceIds } from '../src/tools/mindmap-import.ts';
import { retrievalHost } from './retrieval-host.ts';

const attachedResources = new Map<string, string[]>();
let root: string;
let host: TestHost;
let storage: ReturnType<typeof createStorageService>;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'vfs-p1-scope-import-'));
  storage = createStorageService({ baseDir: root, dataLocalDir: root });
  const report = await storage.migrations.runAll();
  expect(report.success, report.error ?? '').toBe(true);
  const settings = createSettingsService({
    db: () => storage.database('mistakes'),
    secureStore: () => null,
    secrets: { isSensitiveKey: () => false },
  });
  host = await createTestHost({
    app: { dataDir: root },
    provide: { storage, settings, chatSession: {
      getSessionMessages: (sessionId: string) => [{
        role: 'user',
        _meta: { contextSnapshot: { userRefs: (attachedResources.get(sessionId) ?? []).map(resourceId => ({ resourceId })) } },
      }],
    } },
    plugins: [pathsPlugin, agentPlugin, agentWorkspacePlugin, notesPlugin, reposPlugin, indexPlugin, vfsPlugin],
  });
}, 120_000);

beforeEach(() => {
  attachedResources.clear();
  const db = host.ctx.vfsDatabase.getConnSafe();
  db.exec(`PRAGMA foreign_keys=OFF;
    DELETE FROM vfs_study_space_profiles;
    DELETE FROM memory_config;
    DELETE FROM folder_items;
    DELETE FROM folders;
    DELETE FROM files;
    DELETE FROM notes;
    DELETE FROM resources;
    PRAGMA foreign_keys=ON;`);
});

afterAll(async () => {
  await host?.dispose();
  storage?.dispose();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

function resourceExecutor(): BuiltinResourceExecutor {
  return host.ctx.agentTools.toolExecutors().find(
    (e) => e.name() === 'BuiltinResourceExecutor',
  ) as BuiltinResourceExecutor;
}

function makeResourceCtx(overrides: Partial<ResourceToolContext> = {}): ResourceToolContext {
  const emitter = new ChatV2Emitter(new BackendEventsSink(host.ctx.backendEvents), 'res-scope-test', false);
  const saved: ToolResultInfo[] = [];
  return {
    services: host.ctx,
    session_id: 'sess_res_b',
    block_id: 'blk_res_1',
    message_id: 'msg_res_1',
    variant_id: 'v1',
    skill_state_version: 1,
    round_id: 'r1',
    emitter,
    emitToolCallStart() {},
    saveToolBlock(r) { saved.push(r); },
    ...overrides,
  };
}

function makeFolder(id: string, title: string, parentId?: string): string {
  const now = Date.now();
  host.ctx.vfsRepo.folders.createFolder(host.ctx.vfsDatabase.getConnSafe(), {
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

describe('[P1-1] BuiltinResourceExecutor system/memory exclusion and Study Space scope isolation', () => {
  it('finds unassigned folders on request without opening other Study Spaces or reserved folders', async () => {
    const db = host.ctx.vfsDatabase.getConnSafe();
    const raw = makeFolder('fld_raw_drop', 'raw-drop');
    const inbox = makeFolder('fld_raw_inbox', 'Incoming worksheets', raw);
    const spaceA = makeFolder('fld_raw_space_a', 'Space A', raw);
    const spaceASub = makeFolder('fld_raw_space_a_child', 'Space A assignments', spaceA);
    const spaceB = makeFolder('fld_raw_space_b', 'Space B');
    const memory = makeFolder('fld_raw_memory', 'Private memory', raw);
    const system = makeFolder('fld_raw_system', '__system__', raw);
    host.ctx.vfsRepo.studySpaces.upsertProfile(db, {
      spaceId: 'space_raw_a', rootFolderId: spaceA, memoryFolderId: memory, memoryScope: 'space_isolated',
    });
    host.ctx.vfsRepo.studySpaces.upsertProfile(db, {
      spaceId: 'space_raw_b', rootFolderId: spaceB, memoryScope: 'space_isolated',
    });
    const note = (folder: string, title: string) => host.ctx.notes.repository.createNoteInFolder({
      title, content: title, tags: [],
    }, folder, db);
    const worksheet = note(inbox, 'calculus handout');
    const blocked = [note(spaceASub, 'calculus Space A'), note(memory, 'calculus memory'), note(system, 'calculus system')];
    const ctx = makeResourceCtx({
      study_context: {
        sessionId: 'sess_res_b', workspaceId: null, runtimeRootId: null, spaceRootFolderPath: null, contextLabel: null,
        memoryScope: 'space_isolated', spaceId: 'space_raw_b', rootFolderId: spaceB, folderIds: [spaceB], kbRestricted: true,
      },
    });
    const executor = resourceExecutor();
    const invoke = (name: string, args: Record<string, string | boolean>) =>
      executor.execute({ id: name, name: 'builtin-' + name, arguments: args }, ctx);
    for (const [tool, args] of [
      ['resource_search', { query: 'calculus' }],
      ['resource_list', { type: 'note', search: 'calculus' }],
      ['resource_list', { type: 'note', folder_id: inbox }],
    ] as const) {
      const result = await invoke(tool, args);
      expect(result.success, result.error ?? '').toBe(true);
      expect(result.output).toMatchObject({ count: 0, items: [],
        unassignedHint: { count: 1, folders: ['raw-drop'], hint: expect.stringContaining('include_unassigned: true') },
      });
      expect(JSON.stringify(result.output)).not.toContain(worksheet.title);
      const expanded = await invoke(tool, { ...args, include_unassigned: true });
      expect(expanded.output).toMatchObject({ count: 1, items: [{ id: worksheet.id, name: worksheet.title }] });
      expect(expanded.output).not.toHaveProperty('unassignedHint');
    }

    expect((await invoke('resource_read', { resource_id: worksheet.id })).success).toBe(false);
    expect((await invoke('resource_read', { resource_id: worksheet.id, include_unassigned: true })).output)
      .toMatchObject({ content: worksheet.title });
    for (const item of blocked) {
      expect((await invoke('resource_read', { resource_id: item.id, include_unassigned: true })).success).toBe(false);
    }
    const guide = (folder: string, revision: string) => host.ctx.vfsRepo.files.createFileWithDocDataInFolder(
      db, revision, 'Course Guide.pdf', 32, 'document', 'application/pdf', null, null, folder, null, revision, 1,
    );
    const old = guide(spaceB, '2025 edition');
    const revised = guide(inbox, '2026 edition');
    const isolated = guide(spaceASub, 'private annotations for Space A');
    // The global filename search stops after 200 hits. Its window can consist entirely of private copies.
    db.run("UPDATE files SET updated_at = '2025-01-01T00:00:00Z' WHERE id IN (?, ?)", [old.id, revised.id]);
    for (let i = 0; i < 200; i++) guide(spaceASub, `Space A revision ${i}`);
    for (const [tool, args] of [
      ['resource_search', { query: 'Course Guide' }], ['resource_list', { search: 'Course Guide' }],
    ] as const) {
      const initial = await invoke(tool, args);
      expect(initial.output).toMatchObject({ items: [{ id: old.id }], count: 1,
        unassignedHint: { count: 1, folders: ['raw-drop'] } });
      const expanded = await invoke(tool, { ...args, include_unassigned: true });
      expect(expanded.output).toMatchObject({ items: expect.arrayContaining([
        expect.objectContaining({ id: old.id }), expect.objectContaining({ id: revised.id }),
      ]), count: 2 });
      expect(expanded.output).not.toHaveProperty('unassignedHint');
      for (const output of [initial.output, expanded.output]) {
        expect(JSON.stringify(output)).not.toContain(isolated.id);
        expect(JSON.stringify(output)).not.toContain('Space A');
      }
    }
    expect((await invoke('resource_read', { resource_id: revised.id, include_unassigned: true })).output)
      .toMatchObject({ content: '2026 edition' });
    expect((await invoke('resource_search', { query: 'unknown edition' })).output).not.toHaveProperty('unassignedHint');
    expect((await invoke('resource_read', { resource_id: isolated.id, include_unassigned: true })).success).toBe(false);
    const folderTree = await invoke('folder_list', { include_unassigned: true, recursive: true });
    expect(folderTree.output).toMatchObject({ folders: expect.arrayContaining([
      expect.objectContaining({ id: spaceB }),
      expect.objectContaining({ id: raw, children: [expect.objectContaining({ id: inbox })] }),
    ]) });
    expect((await invoke('folder_list', { parent_id: spaceA, include_unassigned: true })).output)
      .toMatchObject({ folders: [], count: 0 });
  });

  it('offers the original library image when OCR text is unavailable', async () => {
    const vfs = host.ctx.vfsDatabase;
    const db = vfs.getConnSafe();
    const folder = makeFolder('fld_worksheets', 'Worksheets');
    const repos = host.ctx.vfsRepo;
    const original = repos.blobs.storeBlob(db, vfs.blobsDir(), new Uint8Array([1]), 'image/png', null);
    const compressed = repos.blobs.storeBlob(db, vfs.blobsDir(), new Uint8Array([2]), 'image/jpeg', null);
    const file = repos.files.createFileWithDocDataInFolder(db, original.hash, 'Worksheet.png',
      1, 'image', 'image/png', original.hash, null, folder, null, null, null);
    repos.files.updateCompressedBlobHash(db, file.id, compressed.hash);
    const result = await resourceExecutor().execute({
      id: 'read_worksheet', name: 'builtin-resource_read', arguments: { resource_id: file.id },
    }, makeResourceCtx());
    expect(result.success, result.error ?? '').toBe(true);
    expect(result.output).toMatchObject({
      type: 'files',
      content: '',
      hint: expect.stringContaining('暂无 OCR 文本'),
      previewImages: [{ pageIndex: 0, blobHash: original.hash, imagePath: expect.any(String) }],
      metadata: { hasPreviewImages: true, fileType: 'image' },
    });
    expect((result.output as { hint: string }).hint).toMatch(/视觉候选.*最多 4 张/);
    expect((result.output as { hint: string }).hint).not.toContain('已附上');
  });

  it('reads explicitly attached cross-space PDFs without granting search or other sessions access', async () => {
    const own = makeFolder('fld_read_home', 'Current Space');
    const other = makeFolder('fld_read_other', 'Other Space');
    const db = host.ctx.vfsDatabase.getConnSafe();
    const doc = host.ctx.vfsRepo.files.createFileWithDocDataInFolder(db, 'external-pdf', 'external.pdf',
      450, 'document', 'application/pdf', null, null, other, null, 'Cross-space proof text.', 65);
    const alias = host.ctx.vfsRepo.resources.createOrReuse(db, 'file', '{"refs":[]}', doc.id, 'files', null);
    attachedResources.set('sess_res_b', [alias.resourceId]);
    const ctx = {
      ...makeResourceCtx(),
      study_context_resolution: { kind: 'resolved' as const,
        value: { sessionId: 'sess_res_b', workspaceId: null, runtimeRootId: null,
          spaceRootFolderPath: null, contextLabel: null, memoryScope: 'space_isolated' as const, spaceId: 'group_b', rootFolderId: own, folderIds: [own], kbRestricted: true } },
    };
    const executor = resourceExecutor();
    for (const id of [alias.resourceId, doc.id]) {
      const read = await executor.execute({ id: 'read', name: 'resource_read', arguments: { resource_id: id } }, ctx);
      expect(read.success, read.error ?? '').toBe(true);
      expect(JSON.stringify(read.output)).toContain('Cross-space proof text.');
    }
    const blocked = await executor.execute({ id: 'other', name: 'resource_read', arguments: { resource_id: doc.id } },
      { ...ctx, session_id: 'sess_unattached' });
    expect(blocked.success).toBe(false);
    const listed = await executor.execute({ id: 'list', name: 'resource_list', arguments: {} }, ctx);
    expect(listed.success, listed.error ?? '').toBe(true);
    expect(JSON.stringify(listed.output)).not.toContain(doc.id);
  });

  it('excludes system/memory subtrees unconditionally, isolates space_isolated Session B across resource_*/folder_list, rebinds shared res_ hash, and fails closed on unavailable', async () => {
    const db = host.ctx.vfsDatabase.getConnSafe();
    const sysFolder = makeFolder('fld_vfs_sys', '__system__');
    const memFolderA = makeFolder('fld_vfs_mem_a', 'space_a_mem', sysFolder);
    const globalMemFolder = makeFolder('fld_vfs_global_mem', '记忆');
    const kbFolderA = makeFolder('fld_vfs_kb_a', '空间A光学');
    const kbFolderB = makeFolder('fld_vfs_kb_b', '空间B量子力学');
    const kbSubB = makeFolder('fld_vfs_kb_b_sub', '微扰论', kbFolderB);
    const externalFolder = makeFolder('fld_vfs_ext', '外部文献库');

    db.run(
      `INSERT INTO memory_config (key, value, updated_at) VALUES ('memory_root_folder_id', ?1, ?2)`,
      [globalMemFolder, new Date().toISOString()],
    );
    host.ctx.vfsRepo.studySpaces.upsertProfile(db, {
      spaceId: 'grp_vfs_a',
      rootFolderId: kbFolderA,
      memoryFolderId: memFolderA,
      memoryScope: 'space_isolated',
    });

    const memNoteA = host.ctx.notes.repository.createNoteInFolder(
      { title: '空间A记忆绝密', content: 'quantum_probe_term 空间A私密偏好', tags: [] },
      memFolderA,
      db,
    );
    const globalMemNote = host.ctx.notes.repository.createNoteInFolder(
      { title: '全局记忆绝密', content: 'quantum_probe_term 全局长期偏好', tags: [] },
      globalMemFolder,
      db,
    );
    const kbNoteA = host.ctx.notes.repository.createNoteInFolder(
      { title: '空间A菲涅尔衍射', content: 'quantum_probe_term 菲涅尔积分公式', tags: [] },
      kbFolderA,
      db,
    );
    const kbNoteB = host.ctx.notes.repository.createNoteInFolder(
      { title: '空间B薛定谔方程', content: 'quantum_probe_term 定态微扰展开', tags: [] },
      kbSubB,
      db,
    );
    const mountedNote = host.ctx.notes.repository.createNoteInFolder(
      { title: '跨空间挂载常数表', content: 'quantum_probe_term 普朗克常数表', tags: [] },
      externalFolder,
      db,
    );
    const importedNote = host.ctx.notes.repository.createNoteInFolder(
      { title: '会话内刚导入的讲义', content: 'quantum_probe_term 会话导入内容', tags: [] },
      externalFolder,
      db,
    );
    recordSessionImportedResourceIds('sess_res_b', [importedNote.id, importedNote.resourceId]);

    // Simulate identical content hash shared between an excluded memory note (without `quantum_probe_term`)
    // and a new Space B KB note so `res_` rebinding is tested cleanly
    const memSharedOrigin = host.ctx.notes.repository.createNoteInFolder(
      { title: '空间A共享哈希私密源', content: '共享正文内容量子态', tags: ['mem-origin'] },
      memFolderA,
      db,
    );
    const sharedHashNoteB = host.ctx.notes.repository.createNoteInFolder(
      { title: '空间B同哈希合法笔记', content: '共享正文内容量子态', tags: ['b-owned'] },
      kbFolderB,
      db,
    );
    // Point `sharedHashNoteB.resource_id` to `memSharedOrigin.resourceId` to test shared `res_` rebinding
    db.run('UPDATE notes SET resource_id = ?1 WHERE id = ?2', [memSharedOrigin.resourceId, sharedHashNoteB.id]);

    // Unscoped context STILL hides memory & __system__ folders and notes
    const unscopedFolderList = await resourceExecutor().execute(
      { id: 'c_fl_unscoped', name: 'builtin-folder_list', arguments: { recursive: true } },
      makeResourceCtx({ study_context: null, study_context_resolution: null }),
    );
    expect(unscopedFolderList.success).toBe(true);
    const unscopedFolderJson = JSON.stringify(unscopedFolderList.output);
    expect(unscopedFolderJson).not.toContain(sysFolder);
    expect(unscopedFolderJson).not.toContain(memFolderA);
    expect(unscopedFolderJson).not.toContain(globalMemFolder);
    expect(unscopedFolderJson).toContain(kbFolderA);
    expect(unscopedFolderJson).toContain(kbFolderB);

    const sessionBCtx = makeResourceCtx({
      session_id: 'sess_res_b',
      study_context: {
        sessionId: 'sess_res_b',
        spaceId: 'grp_vfs_b',
        workspaceId: null,
        runtimeRootId: null,
        rootFolderId: kbFolderB,
        spaceRootFolderPath: null,
        folderIds: [kbFolderB, kbSubB],
        mountedResourceIds: [mountedNote.resourceId],
        memoryFolderId: null,
        contextLabel: '空间B量子力学',
        memoryScope: 'space_isolated',
        kbRestricted: true,
      },
      study_context_resolution: {
        kind: 'resolved',
        value: {
          sessionId: 'sess_res_b',
          spaceId: 'grp_vfs_b',
          workspaceId: null,
          runtimeRootId: null,
          rootFolderId: kbFolderB,
          spaceRootFolderPath: null,
          folderIds: [kbFolderB, kbSubB],
          mountedResourceIds: [mountedNote.resourceId],
          memoryFolderId: null,
          contextLabel: '空间B量子力学',
          memoryScope: 'space_isolated',
          kbRestricted: true,
        },
      },
    });

    // 1. folder_list in Session B only exposes Space B's folders
    const scopedFolderList = await resourceExecutor().execute(
      { id: 'c_fl_b', name: 'builtin-folder_list', arguments: { recursive: true } },
      sessionBCtx,
    );
    expect(scopedFolderList.success).toBe(true);
    const bFolderJson = JSON.stringify(scopedFolderList.output);
    expect(bFolderJson).toContain(kbFolderB);
    expect(bFolderJson).toContain(kbSubB);
    expect(bFolderJson).not.toContain(kbFolderA);
    expect(bFolderJson).not.toContain(externalFolder);

    // Out-of-scope parent_id returns empty folders
    const crossParentList = await resourceExecutor().execute(
      { id: 'c_fl_cross', name: 'builtin-folder_list', arguments: { parent_id: kbFolderA } },
      sessionBCtx,
    );
    expect(crossParentList.success).toBe(true);
    expect((crossParentList.output as { folders: unknown[] }).folders).toEqual([]);

    // 2. resource_list & resource_search only return Space B + mounted + session-imported items
    const listRes = await resourceExecutor().execute(
      { id: 'c_rl_b', name: 'builtin-resource_list', arguments: { type: 'note' } },
      sessionBCtx,
    );
    expect(listRes.success).toBe(true);
    const listedIds = ((listRes.output as { items: Array<{ id: string }> }).items).map((i) => i.id).sort();
    expect(listedIds).toEqual([kbNoteB.id, sharedHashNoteB.id, mountedNote.id, importedNote.id].sort());

    const searchRes = await resourceExecutor().execute(
      { id: 'c_rs_b', name: 'builtin-resource_search', arguments: { query: 'quantum_probe_term' } },
      sessionBCtx,
    );
    expect(searchRes.success).toBe(true);
    const searchItems = (searchRes.output as { items: Array<{ id: string; snippet: string | null }> }).items;
    expect(searchItems.map((i) => i.id).sort()).toEqual([kbNoteB.id, mountedNote.id, importedNote.id].sort());
    expect(JSON.stringify(searchItems)).not.toContain('菲涅尔积分公式');
    expect(JSON.stringify(searchItems)).not.toContain('空间A私密偏好');

    // 3. resource_read blocks Space A KB note, Space A memory note (by note_id), and Global memory note
    for (const deniedId of [memNoteA.id, globalMemNote.id, kbNoteA.id, kbNoteA.resourceId]) {
      const deniedRead = await resourceExecutor().execute(
        { id: 'c_rr_deny', name: 'builtin-resource_read', arguments: { resource_id: deniedId } },
        sessionBCtx,
      );
      expect(deniedRead.success).toBe(false);
    }

    // Shared `res_` ID (`memSharedOrigin.resourceId`) rebinds to Space B's `sharedHashNoteB.id` without leaking `memSharedOrigin`'s title!
    const sharedResRead = await resourceExecutor().execute(
      { id: 'c_rr_shared', name: 'builtin-resource_read', arguments: { resource_id: memSharedOrigin.resourceId } },
      sessionBCtx,
    );
    expect(sharedResRead.success).toBe(true);
    const sharedOut = sharedResRead.output as {
      resolvedResourceId: string;
      resolvedBy: string;
      metadata: { title: string };
    };
    expect(sharedOut.resolvedResourceId).toBe(sharedHashNoteB.id);
    expect(sharedOut.resolvedBy).toBe('scoped_note_entity');
    expect(sharedOut.metadata.title).toBe('空间B同哈希合法笔记');

    // 4. Unavailable study_context_resolution fails closed across all 4 tools
    const unavailableCtx = makeResourceCtx({
      study_context_resolution: { kind: 'unavailable', reason: 'group_not_found' },
    });
    for (const [toolName, toolArgs] of [
      ['builtin-resource_list', { type: 'all' }],
      ['builtin-resource_search', { query: '微扰' }],
      ['builtin-resource_read', { resource_id: kbNoteB.id }],
      ['builtin-folder_list', {}],
    ] as const) {
      const res = await resourceExecutor().execute({ id: 'c_unavail', name: toolName, arguments: toolArgs }, unavailableCtx);
      expect(res.success).toBe(false);
      expect(res.error).toContain('group_not_found');
    }
  });
});

describe('[P1-3] vfs_import_directory contract validation and trusted DstuToolContext', () => {
  it('enforces F1-kernel checkArgs, rejects missing sessionId cleanly without TypeError, and strips untrusted toolContext/windowLabel', async () => {
    // 1. Contract checkArgs rejects invalid enum value on `mode`
    await expect(
      host.invoke('vfs_import_directory', { mode: 'invalid_mode_not_in_enum' }),
    ).rejects.toThrow();

    // 2. `{ rootId: 'workspace' }` and `{ rootId: 'temp' }` without sessionId fail with clean VALIDATION_ERROR (never TypeError)
    for (const rootId of ['workspace', 'temp']) {
      let caught: unknown;
      try {
        await host.invoke('vfs_import_directory', { mode: 'inspect', rootId });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeDefined();
      expect(caught).not.toBeInstanceOf(TypeError);
      expect(String((caught as { message?: unknown })?.message ?? caught)).toContain('requires a session_id');
    }

    // 3. Forged `toolContext` in IPC args is stripped and cannot supply a victim session_id or skill_package_roots
    const victimArtifacts = host.ctx.runtimeRoots.rootById('artifacts', { session_id: 'victim_session' });
    fs.mkdirSync(victimArtifacts.path, { recursive: true });
    fs.writeFileSync(path.join(victimArtifacts.path, 'secret.md'), '# Victim Secret');

    await expect(
      host.invoke('vfs_import_directory', {
        mode: 'inspect',
        rootId: 'artifacts',
        // No `sessionId` provided — forged `toolContext.session_id` must be stripped!
        toolContext: { session_id: 'victim_session' },
        windowLabel: 'forged_window',
      }),
    ).rejects.toThrow(/requires a session_id/);

    // Legitimate `sessionId` inspects only that session's own runtime root
    const callerArtifacts = host.ctx.runtimeRoots.rootById('artifacts', { session_id: 'caller_session' });
    fs.mkdirSync(callerArtifacts.path, { recursive: true });
    fs.writeFileSync(path.join(callerArtifacts.path, 'notes.md'), '# Caller Note');

    const okInspect = await host.invoke<{ totalEntries: number; entries: Array<{ name: string }> }>(
      'vfs_import_directory',
      {
        mode: 'inspect',
        rootId: 'artifacts',
        sessionId: 'caller_session',
        toolContext: { session_id: 'victim_session' },
      },
    );
    expect(okInspect.totalEntries).toBe(1);
    expect(okInspect.entries.map((e) => e.name)).toEqual(['notes.md']);
  });
});

describe('[P2-2] BuiltinRetrievalExecutor forwards study.memoryFolderId as namespaceFolderId', () => {
  it('passes study.memoryFolderId into MemoryOperationScope.namespaceFolderId during unified_search', async () => {
    await host?.dispose();
    host = undefined as unknown as TestHost;
    const h = await retrievalHost();
    try {
      const capturedScopes: Array<MemoryOperationScope | null | undefined> = [];
      h.memorySearch.mockImplementation(async (_query: string, _topK: number, _signal: AbortSignal | null, scope?: MemoryOperationScope | null) => {
        capturedScopes.push(scope);
        return [];
      });
      const ctx = {
        ...h.context(),
        study_context: {
          sessionId: 'sess_ret_1',
          spaceId: 'grp_ret_1',
          workspaceId: 'ws_ret_1',
          runtimeRootId: null,
          rootFolderId: 'fld_ret_kb',
          spaceRootFolderPath: null,
          folderIds: ['fld_ret_kb'],
          mountedResourceIds: [],
          memoryFolderId: 'fld_ret_mem_custom',
          contextLabel: '热力学',
          memoryScope: 'space_isolated' as const,
          kbRestricted: true,
        },
        study_context_resolution: {
          kind: 'resolved' as const,
          value: {
            sessionId: 'sess_ret_1',
            spaceId: 'grp_ret_1',
            workspaceId: 'ws_ret_1',
            runtimeRootId: null,
            rootFolderId: 'fld_ret_kb',
            spaceRootFolderPath: null,
            folderIds: ['fld_ret_kb'],
            mountedResourceIds: [],
            memoryFolderId: 'fld_ret_mem_custom',
            contextLabel: '热力学',
            memoryScope: 'space_isolated' as const,
            kbRestricted: true,
          },
        },
      };

      const res = await h.executor.execute(
        { id: 'c_ret_1', name: 'builtin-unified_search', arguments: { query: '卡诺循环效率' } },
        ctx,
      );
      expect(res.success, res.error ?? '').toBe(true);
      expect(capturedScopes).toHaveLength(1);
      expect(capturedScopes[0]).toMatchObject({
        spaceId: 'grp_ret_1',
        rootFolderId: 'fld_ret_kb',
        namespaceFolderId: 'fld_ret_mem_custom',
        memoryScope: 'space_isolated',
      });
    } finally {
      await h.dispose();
    }
  });
});
