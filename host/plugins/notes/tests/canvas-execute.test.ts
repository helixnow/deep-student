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
import { noteReviewRepository } from '../repository/review.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { ExecutionContext } from '../../../kernel/agent-api.ts';
import type { BridgeEventBus, WorkbenchGateEnvironment } from '../../agent-skills/api.ts';
import {
  CanvasToolExecutor, buildCanvasAIEditRequest, type CanvasToolExecutorPorts,
} from '../src/canvas-tool.ts';

type Host = Awaited<ReturnType<typeof createTestHost>>;
type Storage = ReturnType<typeof createStorageService>;
let host: Host;
let storage: Storage;

beforeAll(async () => {
  host = await createTestHost();
  const root = mkdtempSync(join(host.app.dataDir, 'notes-canvas-execute-'));
  storage = createStorageService({ baseDir: root, dataLocalDir: root });
  await storage.migrations.runAll();
  host.ctx.provide('storage', storage);
  host.ctx.provide('settings', createSettingsStore({
    db: () => storage.database('mistakes'), secureStore: () => null, isSensitiveKey: () => false,
  }));
  // R5 N4: real L11 vfsRepo wired by the production notes plugin, not a test copy of L11 SQL.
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
    DELETE FROM note_review_save_receipts;
    DELETE FROM note_review_save_operations;
    DELETE FROM note_document_revisions;
    DELETE FROM note_document_formats;
    DELETE FROM note_learning_relations;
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

function context(overrides: Partial<ExecutionContext> = {}): ExecutionContext {
  return {
    ids: {
      sessionId: 'session-1', messageId: 'message-1',
      blockId: 'block-1', toolCallId: 'call-1', round: 0,
    },
    request: {},
    host: { emit: () => undefined },
    cancel: new AbortController().signal,
    isCancelled: () => false,
    ...overrides,
  } as unknown as ExecutionContext;
}

function call(name: string, args: Record<string, unknown>): { id: string; name: string; arguments: unknown } {
  return { id: 'call-1', name, arguments: args };
}

function executor(acr?: CanvasToolExecutorPorts['acr']): CanvasToolExecutor {
  return new CanvasToolExecutor({
    conn: db,
    ...(acr === undefined ? {} : { acr }),
  });
}

const enabledGate = (): WorkbenchGateEnvironment => ({
  featureFlagEnabled: () => true,
  settings: { get: () => null },
});

interface FakeBus extends BridgeEventBus {
  emitted: Array<{ event: string; payload: unknown }>;
  fire(event: string, payload: unknown): void;
}

function fakeBus(respond: (request: Record<string, unknown>, bus: FakeBus) => void): FakeBus {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const bus: FakeBus = {
    emitted: [],
    emit(event, payload) {
      bus.emitted.push({ event, payload });
      for (const handler of listeners.get(event) ?? []) handler(payload);
      if (event === 'acr:bridge-request') {
        respond(payload as Record<string, unknown>, bus);
      }
    },
    listen(event, handler) {
      let set = listeners.get(event);
      if (set === undefined) listeners.set(event, (set = new Set()));
      set.add(handler);
      return () => { listeners.get(event)?.delete(handler); };
    },
    fire(event, payload) {
      for (const handler of listeners.get(event) ?? []) handler(payload);
    },
  };
  return bus;
}

function respondWith(bus: FakeBus, request: Record<string, unknown>, data: unknown, ok = true): void {
  queueMicrotask(() => bus.fire(`acr:bridge-response:${String(request.correlationId)}`, {
    correlationId: request.correlationId,
    bridgeToken: request.bridgeToken,
    ok,
    ...(ok ? { data } : { error: data }),
  }));
}

const applyReceipt = {
  status: 'completed', mode: 'frontend', applied: 1, totalOps: 1,
  entityIds: ['note-1'], done: ['append'], undone: [],
};

describe('canvas executor backend branches', () => {
  it('read_returns_full_content_and_sections_with_revision', async () => {
    const note = noteRepository.createNote({ title: 'Read', content: '# A\nalpha\n## B\nbeta' }, db());
    const full = await executor().execute(call('builtin-note_read', { noteId: note.id }), context());
    expect(full.success).toBe(true);
    expect(full.output).toMatchObject({
      noteId: note.id,
      title: 'Read',
      isUntitled: false,
      content: '# A\nalpha\n## B\nbeta',
      wordCount: 19,
      truncated: false,
      isSection: false,
      updatedAt: note.updatedAt,
      updated_at: note.updatedAt,
    });

    const untitled = noteRepository.createNote({ title: '无标题笔记', content: 'Draft' }, db());
    const untitledRead = await executor().execute(call('builtin-note_read', { noteId: untitled.id }), context());
    expect(untitledRead.success).toBe(true);
    expect(untitledRead.output).toMatchObject({
      noteId: untitled.id,
      title: '无标题笔记',
      isUntitled: true,
    });

    const section = await executor().execute(
      call('note_read', { note_id: note.id, section: 'B' }), context());
    expect(section.output).toMatchObject({ content: 'beta', isSection: true });
    const missing = await executor().execute(
      call('note_read', { noteId: note.id, section: 'Missing' }), context());
    expect(missing.success).toBe(false);
    expect(missing.error).toBe("章节 'Missing' 未找到");
  });

  it('list_filters_tags_favorites_and_folder_with_pagination', async () => {
    const first = noteRepository.createNote({ title: 'One', content: '', tags: ['math', 'exam'] }, db());
    noteRepository.setFavorite(first.id, true, db());
    noteRepository.createNote({ title: 'Two', content: '', tags: ['math'] }, db());
    const tags = await executor().execute(
      call('note_list', { tags: ['math'], favoritesOnly: true }), context());
    expect(tags.output).toMatchObject({ total: 1, page: 1, pageSize: 20, hasMore: false });
    expect((tags.output as { notes: unknown[] }).notes).toEqual([{
      id: first.id, title: 'One', tags: ['math', 'exam'], isFavorite: true,
      updatedAt: noteRepository.getNote(first.id, db())!.updatedAt,
      path: `/${first.id}`, folderId: null,
    }]);

    const folder = noteRepository.createNoteInFolder(
      { title: 'Filed', content: '', tags: [] }, null, db());
    const filed = await executor().execute(
      call('note_list', { folder_id: 'root', page_size: 1 }), context());
    expect(filed.output).toMatchObject({ total: 1, page: 1, pageSize: 1, hasMore: false });
    expect((filed.output as { notes: Array<{ id: string }> }).notes[0]!.id).toBe(folder.id);
  });

  it('create_records_origin_and_delete_and_update_tags_use_occ', async () => {
    const created = await executor().execute(call('note_create', {
      title: 'Agent note', content: 'body', tags: ['ai'],
    }), context());
    expect(created.success).toBe(true);
    const noteId = (created.output as { noteId: string }).noteId;
    const note = noteRepository.getNote(noteId, db())!;
    expect(note.props).toMatchObject({
      _origin: JSON.stringify({
        kind: 'chat', sessionId: 'session-1', messageId: 'message-1',
      }),
    });

    const noOcc = await executor().execute(
      call('note_update_tags', { noteId, tags: ['x'] }), context());
    expect(noOcc.success).toBe(false);
    expect(JSON.parse(noOcc.error!) as Record<string, unknown>).toMatchObject({
      code: 'NOTE_OCC_REQUIRED',
    });

    const updated = await executor().execute(call('note_update_tags', {
      noteId, tags: ['x', 'y'], expected_updated_at: note.updatedAt,
    }), context());
    expect(updated.output).toMatchObject({
      success: true, noteId, tags: ['x', 'y'], previousTags: ['ai'], reversible: true,
    });
    const afterTags = noteRepository.getNote(noteId, db())!;

    const deleted = await executor().execute(call('note_delete', {
      noteId, expected_updated_at: afterTags.updatedAt,
    }), context());
    expect(deleted.output).toMatchObject({
      success: true, noteId, path: `/${noteId}`, softDeleted: true,
      reversible: true, restoreWith: 'builtin-dstu_restore',
    });
    expect(noteRepository.getNote(noteId, db())).toBeNull();
  });

  it('write_backend_append_set_replace_require_matching_revision', async () => {
    const note = noteRepository.createNote({ title: 'Write', content: 'Hello world' }, db());
    const missing = await executor().execute(call('note_append', {
      noteId: note.id, content: 'x',
    }), context());
    expect(JSON.parse(missing.error!) as Record<string, unknown>).toMatchObject({
      code: 'NOTE_OCC_REQUIRED',
    });

    const conflict = await executor().execute(call('note_set', {
      noteId: note.id, content: 'x', expected_updated_at: 'stale',
    }), context());
    expect(JSON.parse(conflict.error!) as Record<string, unknown>).toMatchObject({
      code: 'NOTE_CONFLICT',
    });

    let current = noteRepository.getNote(note.id, db())!;
    const appended = await executor().execute(call('note_append', {
      noteId: note.id, content: '\n\nadded', expected_updated_at: current.updatedAt,
    }), context());
    expect(appended.output).toMatchObject({
      success: true, backendExecuted: true, affectedCount: 7, mode: 'backend',
      message: '笔记未打开/桌面未就绪，已直接写入数据',
    });
    expect(noteRepository.getNoteContent(note.id, db())).toBe('Hello world\n\n\n\nadded');

    current = noteRepository.getNote(note.id, db())!;
    const replaced = await executor().execute(call('note_replace', {
      noteId: note.id, search: 'added', replace: 'done',
      expected_updated_at: current.updatedAt,
    }), context());
    expect(replaced.output).toMatchObject({ success: true, replaceCount: 1, backendExecuted: true });
    expect(noteRepository.getNoteContent(note.id, db())).toContain('done');
  });

  it('missing_note_id_is_reported_before_branch_selection', async () => {
    const result = await executor().execute(call('note_read', {}), context());
    expect(result.success).toBe(false);
    expect(result.error).toBe(
      'Canvas 工具缺少必需参数: noteId（请确保已选择笔记或在工具参数中指定）');
  });
});

describe('canvas executor ACR port', () => {
  it('delegates_to_frontend_when_probe_is_clean_and_never_double_writes', async () => {
    const note = noteRepository.createNote({ title: 'ACR', content: 'base' }, db());
    const commands: string[] = [];
    const bus = fakeBus((request, current) => {
      commands.push(String(request.command));
      if (request.command === 'probe') {
        respondWith(current, request, { state: 'clean', windowId: 'win-1' });
      } else {
        respondWith(current, request, applyReceipt);
      }
    });
    const result = await executor({ events: bus, gates: enabledGate }).execute(call('note_append', {
      noteId: note.id, content: '\nappended', expected_updated_at: note.updatedAt,
    }), context());
    expect(result.success).toBe(true);
    expect(result.output).toMatchObject({
      ...applyReceipt,
      noteId: note.id,
      frontendDelegated: true,
      probeState: 'clean',
      message: '已在前端实时应用',
    });
    expect(commands).toEqual(['probe', 'apply_ops']);
    const apply = bus.emitted.find((entry) =>
      entry.event === 'acr:bridge-request'
      && (entry.payload as { command?: string }).command === 'apply_ops');
    expect((apply!.payload as { args: unknown }).args).toMatchObject({
      target: { typeId: 'note', resourceId: note.id, windowId: 'win-1' },
      ops: [{ kind: 'note_insert', anchor: { position: 'end' }, payload: { content: '\nappended' } }],
      pacing: 'normal',
      destructive: false,
    });
    // The backend must not duplicate a frontend-committed write.
    expect(noteRepository.getNoteContent(note.id, db())).toBe('base');
  });

  it('falls_back_to_backend_only_for_closed_or_disabled_probe_states', async () => {
    const note = noteRepository.createNote({ title: 'ACR closed', content: 'base' }, db());
    const commands: string[] = [];
    const bus = fakeBus((request, current) => {
      commands.push(String(request.command));
      respondWith(current, request, { state: 'closed', windowId: null });
    });
    const result = await executor({ events: bus, gates: enabledGate }).execute(call('note_set', {
      noteId: note.id, content: 'backend', expected_updated_at: note.updatedAt,
    }), context());
    expect(result.success).toBe(true);
    expect(result.output).toMatchObject({ success: true, mode: 'backend', backendExecuted: true });
    expect(commands).toEqual(['probe']);
    expect(noteRepository.getNoteContent(note.id, db())).toBe('backend');
  });

  it('frozen_probe_fails_closed_without_backend_write', async () => {
    const note = noteRepository.createNote({ title: 'ACR frozen', content: 'base' }, db());
    const bus = fakeBus((request, current) => {
      respondWith(current, request, { state: 'frozen', windowId: 'win-1' });
    });
    const result = await executor({ events: bus, gates: enabledGate }).execute(call('note_set', {
      noteId: note.id, content: 'nope', expected_updated_at: note.updatedAt,
    }), context());
    expect(result.success).toBe(false);
    expect(JSON.parse(result.error!) as Record<string, unknown>).toMatchObject({
      code: 'WORKBENCH_UNAVAILABLE', retryable: false,
    });
    expect(noteRepository.getNoteContent(note.id, db())).toBe('base');
  });

  it('apply_error_returns_result_unknown_receipt_without_backend_write', async () => {
    const note = noteRepository.createNote({ title: 'ACR error', content: 'base' }, db());
    const bus = fakeBus((request, current) => {
      if (request.command === 'probe') {
        respondWith(current, request, { state: 'dirty', windowId: 'win-1' });
      } else {
        respondWith(current, request, 'transport lost', false);
      }
    });
    const result = await executor({ events: bus, gates: enabledGate }).execute(call('note_append', {
      noteId: note.id, content: '\nx', expected_updated_at: note.updatedAt,
    }), context());
    expect(result.success).toBe(true);
    expect(result.output).toMatchObject({
      status: 'partial', mode: 'frontend', applied: null, totalOps: 1,
      code: 'RESULT_UNKNOWN', resultUnknown: true, retryable: false,
      message: '前端委托已提交，但桥响应失败；已请求停止。结果可能已部分应用，请先重新读取目标，勿回落后端或原样重试。',
      error: 'transport lost',
    });
    expect(noteRepository.getNoteContent(note.id, db())).toBe('base');
  });

  it('gate_unavailable_fails_closed_before_probe', async () => {
    const note = noteRepository.createNote({ title: 'Gate', content: 'base' }, db());
    const bus = fakeBus(() => undefined);
    const result = await executor({ events: bus, gates: () => null }).execute(call('note_append', {
      noteId: note.id, content: '\nx', expected_updated_at: note.updatedAt,
    }), context());
    expect(result.success).toBe(false);
    expect(JSON.parse(result.error!) as Record<string, unknown>).toMatchObject({
      code: 'WORKBENCH_UNAVAILABLE',
    });
    expect(bus.emitted).toEqual([]);
  });
});

describe('canvas ai edit request payload', () => {
  it('matches_the_contract_fields_and_omits_absent_options', () => {
    expect(buildCanvasAIEditRequest('builtin-note_append', 'req-1', 'note-1', {
      content: 'x', section: 'Intro',
    })).toEqual({
      requestId: 'req-1', noteId: 'note-1', operation: 'append', content: 'x', section: 'Intro',
    });
    expect(buildCanvasAIEditRequest('note_replace', 'req-2', 'note-1', {
      search: 'a', replace: 'b', is_regex: true,
    })).toEqual({
      requestId: 'req-2', noteId: 'note-1', operation: 'replace',
      search: 'a', replace: 'b', isRegex: true,
    });
    expect(buildCanvasAIEditRequest('note_set', 'req-3', 'note-1', { content: '' })).toEqual({
      requestId: 'req-3', noteId: 'note-1', operation: 'set', content: '',
    });
    expect(() => buildCanvasAIEditRequest('note_read', 'req', 'note-1', {}))
      .toThrow('未知的 Canvas 写入工具: note_read');
  });
});

describe('non-destructive companion review and save-as copy placement (WP-2)', () => {
  it('reviews an intentionally wrong note sentence and a wrong mindmap node without mutating source bytes or revisions', async () => {
    const wrongSentence = '牛顿第二定律指出合外力与速度 v 成正比（F = mv）。';
    const originalNoteMarkdown = `## 运动定律整理\n\n${wrongSentence}\n\n请重点理解加速度的定义。`;
    const note = noteRepository.createNote({
      title: '牛顿定律错题笔记',
      content: originalNoteMarkdown,
    }, db());

    const noteReview = await executor().execute(
      call('builtin-note_review', {
        expected_updated_at: note.updatedAt,
        summary: '发现 1 处核心物理公式记忆偏差，原句已保留供对照。',
        findings: [
          {
            id: 'f_newton_1',
            severity: 'error',
            section: '运动定律整理',
            quoted_text: wrongSentence,
            explanation: '合外力与加速度 a 成正比，而不是速度 v；mv 是动量 p。',
            suggested_replacement: '牛顿第二定律指出合外力与加速度 a 成正比（F = ma）。',
          },
        ],
      }),
      context({ request: { canvasNoteId: note.id } as never }),
    );

    expect(noteReview.success).toBe(true);
    expect(noteReview.output).toMatchObject({
      success: true,
      nonDestructive: true,
      sourcePreserved: true,
      targetKind: 'note',
      targetId: note.id,
      noteId: note.id,
      baselineRevision: note.updatedAt,
      currentRevision: note.updatedAt,
      baselineOutdated: false,
      findingCount: 1,
      findings: [
        {
          id: 'f_newton_1',
          severity: 'error',
          section: '运动定律整理',
          quotedText: wrongSentence,
          anchorMatched: true,
          canApplySuggestion: true,
          suggestedReplacement: '牛顿第二定律指出合外力与加速度 a 成正比（F = ma）。',
        },
      ],
    });
    expect((noteReview.output as { candidateMarkdown?: string }).candidateMarkdown)
      .toContain('F = ma');
    // Original learner note bytes and revision remain 100% intact
    const [afterNote, afterNoteBody] = noteRepository.getNoteWithContent(note.id, db())!;
    expect(afterNoteBody).toBe(originalNoteMarkdown);
    expect(afterNote.updatedAt).toBe(note.updatedAt);

    // Mindmap review: create mindmap via vfsRepo, review wrong node, verify bytes + node ID untouched
    const originalMapJson = JSON.stringify({
      version: '1.0',
      root: {
        id: 'root',
        text: '光合作用',
        children: [
          {
            id: 'node_light',
            text: '光反应阶段',
            children: [
              { id: 'node_wrong_dark', text: '光反应在叶绿体基质中固定 CO2', children: [] },
            ],
          },
        ],
      },
    });
    const mindmap = host.ctx.vfsRepo.mindmaps.createMindmap(db(), {
      title: '光合作用导图',
      content: originalMapJson,
    });
    const storedMapBefore = host.ctx.vfsRepo.mindmaps.getMindmapContent(db(), mindmap.id)!;

    const mapReview = await executor().execute(
      call('note_review', {
        target_kind: 'mindmap',
        target_id: mindmap.id,
        expected_updated_at: mindmap.updatedAt,
        findings: [
          {
            id: 'f_map_1',
            severity: 'error',
            node_id: 'node_wrong_dark',
            quoted_text: '光反应在叶绿体基质中固定 CO2',
            explanation: '固定 CO2 属于暗反应（卡尔文循环），发生在叶绿体基质；光反应发生在类囊体薄膜。',
            suggested_replacement: '光反应在类囊体薄膜上进行水的光解与 ATP 合成',
          },
        ],
      }),
      context(),
    );

    expect(mapReview.success).toBe(true);
    expect(mapReview.output).toMatchObject({
      success: true,
      nonDestructive: true,
      sourcePreserved: true,
      targetKind: 'mindmap',
      targetId: mindmap.id,
      mindmapId: mindmap.id,
      baselineRevision: mindmap.updatedAt,
      currentRevision: mindmap.updatedAt,
      baselineOutdated: false,
      findings: [
        {
          id: 'f_map_1',
          nodeId: 'node_wrong_dark',
          nodeFound: true,
          originalNodeText: '光反应在叶绿体基质中固定 CO2',
          canApplySuggestion: true,
        },
      ],
    });
    expect(host.ctx.vfsRepo.mindmaps.getMindmapContent(db(), mindmap.id)).toBe(storedMapBefore);
    expect(host.ctx.vfsRepo.mindmaps.getMindmap(db(), mindmap.id)?.updatedAt).toBe(mindmap.updatedAt);
  });

  it('rejects inferred companion as default target of note_set/note_replace and preserves critique on outdated baseline', async () => {
    const note = noteRepository.createNote({
      title: '伴随只读保护测试',
      content: '原句：熵增定律适用于一切开放系统而不受热量交换影响。',
    }, db());

    // Implicit co-vision (ctx.request.canvasNoteId without explicit noteId arg) must NOT allow note_set or note_replace
    const implicitSet = await executor().execute(
      call('note_set', {
        content: '试图偷偷覆盖整篇笔记',
        expected_updated_at: note.updatedAt,
      }),
      context({ request: { canvasNoteId: note.id } as never }),
    );
    expect(implicitSet.success).toBe(false);
    expect(JSON.parse(implicitSet.error!) as Record<string, unknown>).toMatchObject({
      code: 'COMPANION_READ_ONLY',
      tool: 'note_set',
      inferredNoteId: note.id,
    });

    const implicitReplace = await executor().execute(
      call('note_replace', {
        search: '开放系统',
        replace: '孤立系统',
        expected_updated_at: note.updatedAt,
      }),
      context({ request: { canvasNoteId: note.id } as never }),
    );
    expect(implicitReplace.success).toBe(false);
    expect(JSON.parse(implicitReplace.error!) as Record<string, unknown>).toMatchObject({
      code: 'COMPANION_READ_ONLY',
      tool: 'note_replace',
      inferredNoteId: note.id,
    });
    expect(noteRepository.getNoteContent(note.id, db())).toBe('原句：熵增定律适用于一切开放系统而不受热量交换影响。');

    // Outdated baseline on note_review keeps critique visible and offers reread while disabling direct suggestion apply
    const staleReview = await executor().execute(
      call('note_review', {
        note_id: note.id,
        expected_updated_at: '2020-01-01T00:00:00.000Z',
        findings: [
          {
            quoted_text: '开放系统',
            explanation: '热力学第二定律的孤立系统条件不可省略。',
            suggested_replacement: '孤立系统',
          },
        ],
      }),
      context(),
    );
    expect(staleReview.success).toBe(true);
    expect(staleReview.output).toMatchObject({
      baselineOutdated: true,
      rereadRecommended: true,
      findings: [
        {
          quotedText: '开放系统',
          explanation: '热力学第二定律的孤立系统条件不可省略。',
          canApplySuggestion: false,
        },
      ],
    });
    expect((staleReview.output as Record<string, unknown>).candidateMarkdown).toBeUndefined();
  });

  it('places saved review copies in the source note authorized folder with retry idempotency and source/copy revision checks', () => {
    const nowMs = Date.now();
    host.ctx.vfsRepo.folders.createFolder(db(), {
      id: 'fld_physics_authorized',
      title: '大学物理课题',
      isExpanded: true,
      isFavorite: false,
      sortOrder: 0,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    const source = noteRepository.createNoteInFolder(
      { title: '热力学笔记', content: '错误句：孤立系统熵减。', tags: ['physics'] },
      'fld_physics_authorized',
      db(),
    );

    // Stale source revision is rejected cleanly without creating a copy
    expect(() =>
      noteReviewRepository.saveAs(db(), {
        operationId: 'op_folder_copy_stale_src',
        sourceNoteId: source.id,
        markdown: '审阅修正版：孤立系统熵永不减少。',
        expectedUpdatedAt: null,
        expectedSourceUpdatedAt: '2020-01-01T00:00:00.000Z',
        capabilities: [],
      }),
    ).toThrow(/Stored revision changed/);

    const createReq = {
      operationId: 'op_folder_copy_1',
      sourceNoteId: source.id,
      markdown: '审阅修正版：孤立系统熵永不减少。',
      expectedUpdatedAt: null,
      expectedSourceUpdatedAt: source.updatedAt,
      capabilities: [] as readonly string[],
    };
    const first = noteReviewRepository.saveAs(db(), createReq);
    const retried = noteReviewRepository.saveAs(db(), createReq);
    expect(retried).toEqual(first);

    // Exactly one copy created (source + 1 copy = 2 notes) and placed in source's authorized folder
    expect(Number(db().get<{ count: number }>('SELECT COUNT(*) AS count FROM notes')?.count ?? 0)).toBe(2);
    expect(noteRepository.getNoteLocation(first.noteId, db())?.folderId).toBe('fld_physics_authorized');
    expect(noteRepository.getNoteContent(source.id, db())).toBe('错误句：孤立系统熵减。');

    // Subsequent update uses the COPY's updatedAt, while rejecting source's updatedAt as expectedUpdatedAt
    expect(() =>
      noteReviewRepository.saveAs(db(), {
        operationId: 'op_folder_copy_1',
        sourceNoteId: source.id,
        markdown: '第二次更新',
        expectedUpdatedAt: source.updatedAt,
        capabilities: [],
      }),
    ).toThrow();

    const updatedCopy = noteReviewRepository.saveAs(db(), {
      operationId: 'op_folder_copy_1',
      sourceNoteId: source.id,
      markdown: '审阅修正版（第二轮）：孤立系统的熵不减少。',
      expectedUpdatedAt: first.updatedAt,
      expectedSourceUpdatedAt: source.updatedAt,
      capabilities: [],
    });
    expect(updatedCopy.noteId).toBe(first.noteId);
    expect(updatedCopy.revision).toBe(2);
    expect(noteRepository.getNoteLocation(updatedCopy.noteId, db())?.folderId).toBe('fld_physics_authorized');
  });
});

describe('W1-3 SOTA upgrades: paginated note_read, truncated-set guard, targeted append/replace, and note_links', () => {
  it('supports 12k default / 30k paginated note_read with fenced-code-safe headings and blocks blind note_set on partially read long notes', async () => {
    const longBody = [
      '## 第一章 导论',
      '```python',
      '# 代码注释不是标题',
      '```',
      'A'.repeat(13_000),
      '## 第二章 进阶推导',
      'B'.repeat(4_000),
    ].join('\n');
    const note = noteRepository.createNote({ title: '长篇量子力学讲义', content: longBody }, db());
    const exec = executor();

    // First default read returns first 12,000 chars + full outline headings + hasMore=true
    const page1 = await exec.execute(call('builtin-note_read', { note_id: note.id }), context());
    expect(page1.success).toBe(true);
    const out1 = page1.output as Record<string, unknown>;
    expect(out1.returnedChars).toBe(12_000);
    expect(out1.hasMore).toBe(true);
    expect(out1.truncated).toBe(true);
    expect(out1.nextOffset).toBe(12_000);
    expect(out1.headings).toEqual([
      expect.objectContaining({ level: 2, text: '第一章 导论', line: 1 }),
      expect.objectContaining({ level: 2, text: '第二章 进阶推导' }),
    ]);

    // Blind note_set before reading tail is rejected with NOTE_TRUNCATED_READ_GUARD
    const blindSet = await exec.execute(
      call('builtin-note_set', {
        note_id: note.id,
        content: '截断覆盖风险稿',
        expected_updated_at: note.updatedAt,
      }),
      context(),
    );
    expect(blindSet.success).toBe(false);
    expect(JSON.parse(blindSet.error!) as Record<string, unknown>).toMatchObject({
      code: 'NOTE_TRUNCATED_READ_GUARD',
      noteId: note.id,
    });
    expect(noteRepository.getNoteContent(note.id, db())).toBe(longBody);

    // Read remaining tail via offset + max_chars -> note_set now succeeds
    const page2 = await exec.execute(
      call('builtin-note_read', {
        note_id: note.id,
        offset: 12_000,
        max_chars: 30_000,
      }),
      context(),
    );
    expect(page2.success).toBe(true);
    expect((page2.output as Record<string, unknown>).hasMore).toBe(false);

    const fullSet = await exec.execute(
      call('builtin-note_set', {
        note_id: note.id,
        content: '完整阅读后安全重写正文',
        expected_updated_at: note.updatedAt,
      }),
      context(),
    );
    expect(fullSet.success).toBe(true);
    expect(noteRepository.getNoteContent(note.id, db())).toBe('完整阅读后安全重写正文');
  });

  it('supports position=section_end/after_heading on note_append and section + replace_all=false uniqueness guard on note_replace', async () => {
    const initial = [
      '## 概念定义',
      '核心结论：待补充',
      '## 典型例题',
      '核心结论：待补充',
      '解析步骤一',
    ].join('\n');
    const note = noteRepository.createNote({ title: '电磁学笔记', content: initial }, db());
    const exec = executor();

    // replace_all=false across whole document with 2 occurrences fails closed instead of clobbering both
    const ambiguous = await exec.execute(
      call('builtin-note_replace', {
        note_id: note.id,
        search: '核心结论：待补充',
        replace: '核心结论：法拉第电磁感应定律',
        replace_all: false,
        expected_updated_at: note.updatedAt,
      }),
      context(),
    );
    expect(ambiguous.success).toBe(false);
    expect(ambiguous.error).toContain('2 处匹配项');

    // Scoped by section='概念定义' + replace_all=false mutates ONLY that section!
    const scopedReplace = await exec.execute(
      call('builtin-note_replace', {
        note_id: note.id,
        section: '概念定义',
        search: '核心结论：待补充',
        replace: '核心结论：法拉第电磁感应定律',
        replace_all: false,
        expected_updated_at: note.updatedAt,
      }),
      context(),
    );
    expect(scopedReplace.success).toBe(true);
    const afterReplace = noteRepository.getNote(note.id, db())!;
    expect(noteRepository.getNoteContent(note.id, db())).toBe([
      '## 概念定义',
      '核心结论：法拉第电磁感应定律',
      '## 典型例题',
      '核心结论：待补充',
      '解析步骤一',
    ].join('\n'));

    // note_append with position='after_heading' inserts immediately below heading
    const afterHeadingAppend = await exec.execute(
      call('builtin-note_append', {
        note_id: note.id,
        section: '典型例题',
        position: 'after_heading',
        content: '> 审题提示：注意磁通量方向',
        expected_updated_at: afterReplace.updatedAt,
      }),
      context(),
    );
    expect(afterHeadingAppend.success).toBe(true);
    expect(noteRepository.getNoteContent(note.id, db())).toBe([
      '## 概念定义',
      '核心结论：法拉第电磁感应定律',
      '## 典型例题',
      '',
      '> 审题提示：注意磁通量方向',
      '核心结论：待补充',
      '解析步骤一',
    ].join('\n'));
  });

  it('exposes outgoingLinks, backlinks, unlinkedMentions, and unresolvedLinks via builtin-note_links and note_read(include_links) while respecting scope isolation', async () => {
    const target = noteRepository.createNote({
      title: '拉格朗日中值定理',
      content: '参见 [[罗尔定理]] 与未建笔记 [[柯西中值定理]]。',
    }, db());
    const rols = noteRepository.createNote({
      title: '罗尔定理',
      content: '它是微积分中值定理的基础。',
    }, db());
    const linkedPeer = noteRepository.createNote({
      title: '导数应用总结',
      content: '证明单调性常用 [[拉格朗日中值定理#几何意义|中值定理]]。',
    }, db());
    const unlinkedPeer = noteRepository.createNote({
      title: '高数错题复盘',
      content: '本题漏用了拉格朗日中值定理导致放缩失败。',
    }, db());
    noteRepository.createNote({
      title: '__memory_secret__',
      content: '隐藏系统笔记提及拉格朗日中值定理与 [[拉格朗日中值定理]]',
    }, db());

    const exec = executor();
    const linksRes = await exec.execute(
      call('builtin-note_links', {
        note_id: target.id,
        include_unresolved: true,
      }),
      context(),
    );
    expect(linksRes.success).toBe(true);
    const linksOut = linksRes.output as {
      outgoingLinks: Array<{ targetId: string | null; targetTitle: string; resolved: boolean }>;
      backlinks: Array<{ sourceId: string; sourceTitle: string }>;
      unlinkedMentions: Array<{ id: string; title: string }>;
      unresolvedLinks: Array<{ sourceId: string; targetTitle: string }>;
    };

    expect(linksOut.outgoingLinks).toEqual([
      expect.objectContaining({ targetId: rols.id, targetTitle: '罗尔定理', resolved: true }),
      expect.objectContaining({ targetId: null, targetTitle: '柯西中值定理', resolved: false }),
    ]);
    expect(linksOut.backlinks.map((b) => b.sourceId)).toEqual([linkedPeer.id]);
    expect(linksOut.unlinkedMentions.map((m) => m.id)).toEqual([unlinkedPeer.id]);
    expect(linksOut.unresolvedLinks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceId: target.id, targetTitle: '柯西中值定理' }),
      ]),
    );

    // Single-RTT include_links on builtin-note_read
    const readWithLinks = await exec.execute(
      call('builtin-note_read', { note_id: target.id, include_links: true }),
      context(),
    );
    expect(readWithLinks.success).toBe(true);
    expect((readWithLinks.output as { backlinks: Array<{ sourceId: string }> }).backlinks.map((b) => b.sourceId))
      .toEqual([linkedPeer.id]);
  });
});


describe('W1-3 SOTA upgrades: paginated note_read, truncated-set guard, targeted append/replace, and note_links', () => {
  it('supports 12k default / 30k paginated note_read with fenced-code-safe headings and blocks blind note_set on partially read long notes', async () => {
    const longBody = [
      '## 第一章 导论',
      '```python',
      '# 代码注释不是标题',
      '```',
      'A'.repeat(13_000),
      '## 第二章 进阶推导',
      'B'.repeat(4_000),
    ].join('\n');
    const note = noteRepository.createNote({ title: '长篇量子力学讲义', content: longBody }, db());
    const exec = executor();

    // First default read returns first 12,000 chars + full outline headings + hasMore=true
    const page1 = await exec.execute(call('builtin-note_read', { note_id: note.id }), context());
    expect(page1.success).toBe(true);
    const out1 = page1.output as Record<string, unknown>;
    expect(out1.returnedChars).toBe(12_000);
    expect(out1.hasMore).toBe(true);
    expect(out1.truncated).toBe(true);
    expect(out1.nextOffset).toBe(12_000);
    expect(out1.headings).toEqual([
      expect.objectContaining({ level: 2, text: '第一章 导论', line: 1 }),
      expect.objectContaining({ level: 2, text: '第二章 进阶推导' }),
    ]);

    // Blind note_set before reading tail is rejected with NOTE_TRUNCATED_READ_GUARD
    const blindSet = await exec.execute(
      call('builtin-note_set', {
        note_id: note.id,
        content: '截断覆盖风险稿',
        expected_updated_at: note.updatedAt,
      }),
      context(),
    );
    expect(blindSet.success).toBe(false);
    expect(JSON.parse(blindSet.error!) as Record<string, unknown>).toMatchObject({
      code: 'NOTE_TRUNCATED_READ_GUARD',
      noteId: note.id,
    });
    expect(noteRepository.getNoteContent(note.id, db())).toBe(longBody);

    // Read remaining tail via offset + max_chars -> note_set now succeeds
    const page2 = await exec.execute(
      call('builtin-note_read', {
        note_id: note.id,
        offset: 12_000,
        max_chars: 30_000,
      }),
      context(),
    );
    expect(page2.success).toBe(true);
    expect((page2.output as Record<string, unknown>).hasMore).toBe(false);

    const fullSet = await exec.execute(
      call('builtin-note_set', {
        note_id: note.id,
        content: '完整阅读后安全重写正文',
        expected_updated_at: note.updatedAt,
      }),
      context(),
    );
    expect(fullSet.success).toBe(true);
    expect(noteRepository.getNoteContent(note.id, db())).toBe('完整阅读后安全重写正文');
  });

  it('supports position=section_end/after_heading on note_append and section + replace_all=false uniqueness guard on note_replace', async () => {
    const initial = [
      '## 概念定义',
      '核心结论：待补充',
      '## 典型例题',
      '核心结论：待补充',
      '解析步骤一',
    ].join('\n');
    const note = noteRepository.createNote({ title: '电磁学笔记', content: initial }, db());
    const exec = executor();

    // replace_all=false across whole document with 2 occurrences fails closed instead of clobbering both
    const ambiguous = await exec.execute(
      call('builtin-note_replace', {
        note_id: note.id,
        search: '核心结论：待补充',
        replace: '核心结论：法拉第电磁感应定律',
        replace_all: false,
        expected_updated_at: note.updatedAt,
      }),
      context(),
    );
    expect(ambiguous.success).toBe(false);
    expect(ambiguous.error).toContain('2 处匹配项');

    // Scoped by section='概念定义' + replace_all=false mutates ONLY that section!
    const scopedReplace = await exec.execute(
      call('builtin-note_replace', {
        note_id: note.id,
        section: '概念定义',
        search: '核心结论：待补充',
        replace: '核心结论：法拉第电磁感应定律',
        replace_all: false,
        expected_updated_at: note.updatedAt,
      }),
      context(),
    );
    expect(scopedReplace.success).toBe(true);
    const afterReplace = noteRepository.getNote(note.id, db())!;
    expect(noteRepository.getNoteContent(note.id, db())).toBe([
      '## 概念定义',
      '核心结论：法拉第电磁感应定律',
      '## 典型例题',
      '核心结论：待补充',
      '解析步骤一',
    ].join('\n'));

    // note_append with position='after_heading' inserts immediately below heading
    const afterHeadingAppend = await exec.execute(
      call('builtin-note_append', {
        note_id: note.id,
        section: '典型例题',
        position: 'after_heading',
        content: '> 审题提示：注意磁通量方向',
        expected_updated_at: afterReplace.updatedAt,
      }),
      context(),
    );
    expect(afterHeadingAppend.success).toBe(true);
    expect(noteRepository.getNoteContent(note.id, db())).toBe([
      '## 概念定义',
      '核心结论：法拉第电磁感应定律',
      '## 典型例题',
      '',
      '> 审题提示：注意磁通量方向',
      '核心结论：待补充',
      '解析步骤一',
    ].join('\n'));
  });

  it('exposes outgoingLinks, backlinks, unlinkedMentions, and unresolvedLinks via builtin-note_links and note_read(include_links) while respecting scope isolation', async () => {
    const target = noteRepository.createNote({
      title: '拉格朗日中值定理',
      content: '参见 [[罗尔定理]] 与未建笔记 [[柯西中值定理]]。',
    }, db());
    const rols = noteRepository.createNote({
      title: '罗尔定理',
      content: '它是微积分中值定理的基础。',
    }, db());
    const linkedPeer = noteRepository.createNote({
      title: '导数应用总结',
      content: '证明单调性常用 [[拉格朗日中值定理#几何意义|中值定理]]。',
    }, db());
    const unlinkedPeer = noteRepository.createNote({
      title: '高数错题复盘',
      content: '本题漏用了拉格朗日中值定理导致放缩失败。',
    }, db());
    noteRepository.createNote({
      title: '__memory_secret__',
      content: '隐藏系统笔记提及拉格朗日中值定理与 [[拉格朗日中值定理]]',
    }, db());

    const exec = executor();
    const linksRes = await exec.execute(
      call('builtin-note_links', {
        note_id: target.id,
        include_unresolved: true,
      }),
      context(),
    );
    expect(linksRes.success).toBe(true);
    const linksOut = linksRes.output as {
      outgoingLinks: Array<{ targetId: string | null; targetTitle: string; resolved: boolean }>;
      backlinks: Array<{ sourceId: string; sourceTitle: string }>;
      unlinkedMentions: Array<{ id: string; title: string }>;
      unresolvedLinks: Array<{ sourceId: string; targetTitle: string }>;
    };

    expect(linksOut.outgoingLinks).toEqual([
      expect.objectContaining({ targetId: rols.id, targetTitle: '罗尔定理', resolved: true }),
      expect.objectContaining({ targetId: null, targetTitle: '柯西中值定理', resolved: false }),
    ]);
    expect(linksOut.backlinks.map((b) => b.sourceId)).toEqual([linkedPeer.id]);
    expect(linksOut.unlinkedMentions.map((m) => m.id)).toEqual([unlinkedPeer.id]);
    expect(linksOut.unresolvedLinks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceId: target.id, targetTitle: '柯西中值定理' }),
      ]),
    );

    // Single-RTT include_links on builtin-note_read
    const readWithLinks = await exec.execute(
      call('builtin-note_read', { note_id: target.id, include_links: true }),
      context(),
    );
    expect(readWithLinks.success).toBe(true);
    expect((readWithLinks.output as { backlinks: Array<{ sourceId: string }> }).backlinks.map((b) => b.sourceId))
      .toEqual([linkedPeer.id]);
  });
});
