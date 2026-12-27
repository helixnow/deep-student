/** Execution runtime against the official desktop profile with a test model transport:
 * pipeline.rs session title (summary.rs:51), tool_loop.rs:1618 llm_usage_logs rows, prompt.rs:236 user profile,
 * prompt_builder.rs:1037 learner profile, prompt.rs:178 insight existence hints.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CapabilityAcl } from '../../../kernel/acl.ts';
import { loadStartupProfile, OFFICIAL_PROFILE_PATH } from '../../../kernel/profile.ts';
import { PluginAdmin } from '../../../kernel/plugin-admin.ts';
import { UserProfileStore } from '../../../kernel/profile-store.ts';
import { createTestHost, type TestHost } from '../../../kernel/testing.ts';
import { composeExecution, MissingCapabilityLog } from '../src/execution-runtime.ts';
import type { ExecutionDependencies } from '../src/execute.ts';
import { CanvasNoteInfo, type ProfilePromptInput } from '../src/prompt-builder.ts';
import type { PipelineContext } from '../src/pipeline-context.ts';
import type { PipelinePostCommitEffects } from '../src/persistence-port.ts';

vi.mock('@/utils/platform', () => ({ getPlatform: () => 'macos' }));

const titleRequests: Record<string, unknown>[] = [];
const chatRequests: { messages: { role: string; content: unknown }[] }[] = [];
const modelBaseUrl = 'http://127.0.0.1:8123/v1';
const modelFetch: typeof fetch = async (input, init) => {
  expect(String(input)).toBe(`${modelBaseUrl}/chat/completions`);
  const payload = JSON.parse(String(init?.body));
  if (payload.stream === true) {
    chatRequests.push(payload);
    const event = { choices: [{ delta: { content: 'Here is the explanation.' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } };
    return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    });
  }
  titleRequests.push(payload);
  return Response.json({ id: 'cmpl-title', model: 'title-model',
    choices: [{ index: 0, message: { role: 'assistant', content: '{"title":"线代复习计划","tags":["线性代数","复习"]}' },
      finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 } });
};

let root = '';
let host: TestHost | undefined;
const warn = vi.fn();
let deps: ExecutionDependencies;

beforeAll(async () => {
  vi.stubGlobal('fetch', modelFetch);
  root = await mkdtemp(join(tmpdir(), 'dstu-exec-prod-'));
  vi.stubEnv('XDG_DATA_HOME', join(root, 'data'));
  vi.stubEnv('XDG_CONFIG_HOME', join(root, 'config'));
  vi.stubEnv('XDG_CACHE_HOME', join(root, 'cache'));
  vi.stubEnv('DEEP_STUDENT_KEY_SEED_FILE_ONLY', '1');
  host = await createTestHost({ app: { dataDir: join(root, 'app'), platform: 'linux' }, acl: CapabilityAcl.fromDirectory('linux') });
  new PluginAdmin({ runtime: host.runtime, official: OFFICIAL_PROFILE_PATH,
    store: new UserProfileStore(join(host.app.dataDir, 'plugins/user.profile.json'), OFFICIAL_PROFILE_PATH) }).register();
  const loaded = await loadStartupProfile(host.runtime, { official: OFFICIAL_PROFILE_PATH });
  expect(loaded.degraded).toEqual([]);
  await host.ctx.llm.saveApiConfigurations([{ id: 'cfg-title', name: 'title', apiKey: '', authMode: 'none',
    baseUrl: modelBaseUrl, model: 'title-model',
    apiProtocol: 'openai_chat_completions', modelAdapter: 'general', enabled: true, isMultimodal: false,
    isReasoning: false, isEmbedding: false, isReranker: false }]);
  await host.ctx.llm.saveModelAssignments({ chat_title_model_config_id: 'cfg-title' });
  deps = composeExecution({ ctx: host.ctx, owner: {} as never, toolFace: {} as never,
    missing: new MissingCapabilityLog({ warn }), resolveCanonicalImages: async () => [],
    resolveSnapshots: (() => null) as never, compaction: null, memoryFlushRecovery: { scheduleRecovery() {} } as never });
}, 120_000);

afterAll(async () => {
  await host?.dispose();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (root) await rm(root, { recursive: true, force: true });
});

function session(id: string): string {
  host!.ctx.chatSession.createSession({ id, mode: 'chat', titleLocked: false, persistStatus: 'active',
    createdAt: '2026-11-07T00:00:00Z', updatedAt: '2026-11-07T00:00:00Z' });
  return id;
}
const execution = (sessionId: string, userContent: string) => ({ sessionId, userMessageId: `${sessionId}-user`,
  options: {}, userContent, finalContent: '', toolResults: [] }) as unknown as PipelineContext;
const notedMissing = (capability: string) => warn.mock.calls.some(([message]) => String(message).includes(capability));

describe('execution-runtime against the official desktop profile', () => {
  it('composes tool rounds and workspace injection from published owners', () => {
    expect(deps.toolRounds).not.toBeNull();
    expect(deps.workspace).not.toBeNull();
    expect(notedMissing('chatToolRuntime')).toBe(false);
  });

  it('limits prompt hints to executable, enabled builtins without changing cached system bytes', () => {
    const advertisement = deps.toolRounds!.advertisement;
    const build = (options: ProfilePromptInput['options']) => host!.ctx.chatPipeline.buildSystemPrompt({
      options, advertisement, sources: {}, canvasNote: new CanvasNoteInfo('id', 'Draft', '字'.repeat(3100)),
      userProfile: null, memoryKernel: 'Prefer hints', activeGoal: 'Review', insightHints: 'Methods',
    });
    const full = build({});
    for (const name of ['note_read', 'note_review', 'note_append', 'note_replace', 'note_set', 'goal_update',
      'memory_rule_upsert', 'learner_profile_update', 'insight_recall', 'ask_user', 'include_memory=true']) {
      expect(full.turnVolatile).toContain(name);
      expect(full.stableSystem).not.toContain(name);
    }
    const limited = build({ executionAllowedTools: ['note_read', 'builtin-note_replace', 'mcp_note_set', 'mcp_note_review'] });
    expect(limited.stableSystem).toBe(full.stableSystem);
    expect(limited.turnVolatile).toContain('note_read');
    expect(limited.turnVolatile).toContain('note_replace');
    expect(limited.turnVolatile).toContain('expected_updated_at');
    expect(limited.turnVolatile).not.toMatch(/note_append|note_set|note_review|goal_update|ask_user|insight_recall|memory_rule_upsert|learner_profile_update|include_memory/);
    for (const disabled of [build({ disableTools: true }), build({ executionAllowedTools: [] })]) {
      expect(disabled.stableSystem).toBe(full.stableSystem);
      expect(disabled.turnVolatile).not.toMatch(/<available_tools>|<tool_guidance>|note_read|note_review|goal_update|insight_recall/);
      expect(disabled.turnVolatile).toContain('Review');
    }
    expect(build({ memoryEnabled: false }).turnVolatile).not.toMatch(/include_memory|memory_rule_upsert|learner_profile_update|insight_recall/);
    expect(build({ ragEnabled: false }).turnVolatile).not.toContain('include_memory');
  });

  it('session title/tags are generated through llmRawPrompt and persisted on chat_v2_sessions', async () => {
    const id = session('prod-title');
    expect(deps.sessionMetadata).not.toBeNull();
    const user = '请帮我制定一个两周的线性代数复习计划，重点是矩阵和特征值';
    const assistant = '好的，下面是一个两周的线性代数复习计划，第一周复习矩阵运算与行列式。';
    expect(await deps.sessionMetadata!.shouldGenerate(id, user, assistant)).toBe(true);
    const emitSummaryUpdated = vi.fn();
    await deps.sessionMetadata!.generate(id, user, assistant, { emitSummaryUpdated } as never);
    expect(titleRequests.at(-1)?.model).toBe('title-model');
    expect(host!.ctx.chatSession.getSession(id)?.title).toBe('线代复习计划');
    expect(emitSummaryUpdated).toHaveBeenCalledWith('线代复习计划', '');
    expect(notedMissing('callAgentChatTitleRawPrompt')).toBe(false);
  });

  it('round usage lands in llm_usage_logs as a chat_v2 row (tool_loop.rs:1618 record_llm_usage_cache_ext)', async () => {
    deps.recordUsage({ model: 'usage-model', promptTokens: 11, completionTokens: 7, reasoningTokens: 3, cachedTokens: 2,
      cacheWriteTokens: null, sessionId: 'prod-usage', success: true, errorMessage: null,
      protocol: 'openai_chat_completions', tokenSource: 'api', durationMs: 420, firstTokenMs: 85 });
    expect(notedMissing('llmUsage')).toBe(false);
    const usageDb = host!.ctx.storage.database('llm_usage');
    const row = await vi.waitFor(() => {
      const found = usageDb.get<Record<string, unknown>>(
        `SELECT caller_type, session_id, model, adapter, prompt_tokens, completion_tokens, total_tokens,
          reasoning_tokens, cached_tokens, cache_write_tokens, token_source, duration_ms, status, error_message
         FROM llm_usage_logs WHERE session_id = ?`, ['prod-usage']);
      if (found === undefined) throw new Error('usage row not flushed yet');
      return found;
    }, { timeout: 15_000, interval: 250 });
    expect(row).toEqual({ caller_type: 'chat_v2', session_id: 'prod-usage', model: 'usage-model',
      adapter: 'openai_chat_completions', prompt_tokens: 11, completion_tokens: 7, total_tokens: 18, reasoning_tokens: 3,
      cached_tokens: 2, cache_write_tokens: null, token_source: 'api', duration_ms: 420, status: 'success',
      error_message: null });
  }, 20_000);

  // The memory owner's runtime object implements more than the additive `MemoryService` type publishes.
  interface MemoryOwnerSeed {
    getOrCreateRootFolder(): unknown;
    write(folder: string | null, title: string, content: string, mode: 'create'): unknown;
    refreshProfileSummary(): unknown;
    applyProfileUpdate(update: Record<string, unknown>, options: { source: string; reason: string; limitPolicy: 'reject' }): unknown;
    loadProfile(): { weak_points: { knowledge_point: string }[] } | null;
  }
  const memoryOwner = () => host!.ctx.memory as unknown as MemoryOwnerSeed;

  it('user profile (memory category/profile summary) reaches the prompt source', async () => {
    const memory = memoryOwner();
    memory.getOrCreateRootFolder();
    memory.write(null, '学习偏好', '用户偏好用图示理解线性代数中的矩阵变换', 'create');
    memory.refreshProfileSummary();
    const profile = await deps.prompt.userProfile(execution(session('prod-profile'), '讲讲矩阵变换'));
    expect(profile).toContain('用户偏好用图示理解线性代数中的矩阵变换');
    expect(notedMissing('memory category summaries / profile summary')).toBe(false);
  });

  it('seeds a non-empty learner profile through the memory owner', () => {
    memoryOwner().applyProfileUpdate({ weak_points_add: [{ subject: '线性代数', knowledge_point: '特征值分解',
      error_pattern: '常把特征向量方向弄反', evidence_count: 2 }], weak_points_remove: [], goals_add: [], goals_remove: [] },
    { source: 'test', reason: 'seed', limitPolicy: 'reject' });
    expect(memoryOwner().loadProfile()?.weak_points.map(point => point.knowledge_point)).toEqual(['特征值分解']);
  });

  it('learner profile (memory learner_profile) reaches the prompt source', () => {
    expect(deps.prompt.learnerProfile(execution(session('prod-learner'), '复习特征值'))).toContain('特征值分解');
  });

  it('injected category members get the memory owner _last_injected tag (prompt.rs:350 record_injection_presence)', async () => {
    const memory = memoryOwner();
    const rootId = memory.getOrCreateRootFolder() as string;
    const member = memory.write(null, '矩阵图示', '用几何图示理解矩阵乘法', 'create') as { noteId: string };
    const vfs = host!.ctx.storage.database('vfs');
    vfs.run(`INSERT INTO resources (id, hash, type, storage_mode, data, ref_count, created_at, updated_at)
      VALUES ('res_cat_prod', 'hash_cat_prod', 'note', 'inline', '偏好几何直观', 0, 1, 1)`);
    vfs.run(`INSERT INTO notes (id, resource_id, title, tags, is_favorite, created_at, updated_at)
      VALUES ('note_cat_prod', 'res_cat_prod', '__cat_学习偏好__', ?, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    [JSON.stringify(['_system', `_member:${member.noteId}`])]);
    vfs.run(`INSERT INTO folder_items (id, folder_id, item_type, item_id, sort_order, created_at)
      VALUES ('fi_cat_prod', ?, 'note', 'note_cat_prod', 0, 1)`, [rootId]);
    expect(await deps.prompt.userProfile(execution(session('prod-presence'), '讲讲矩阵乘法'))).toContain('### 学习偏好\n偏好几何直观');
    const tags = await vi.waitFor(() => {
      const parsed = JSON.parse(vfs.get<{ tags: string }>('SELECT tags FROM notes WHERE id = ?', [member.noteId])!.tags) as string[];
      if (!parsed.some(tag => tag.startsWith('_last_injected:'))) throw new Error('presence not recorded yet');
      return parsed;
    }, { timeout: 5_000, interval: 50 });
    expect(tags.filter(tag => /^_last_injected:\d+$/.test(tag))).toHaveLength(1);
  });

  it('cited [记忆-N] notes from a committed turn get the memory owner _used tag (persistence.rs:1606 record_used)', async () => {
    const memory = memoryOwner();
    memory.getOrCreateRootFolder();
    const written = memory.write(null, '求逆技巧', '先用行列式判断是否可逆再求逆矩阵', 'create') as { noteId: string };
    const effects = (deps.finalPersistence as unknown as { effects: PipelinePostCommitEffects }).effects;
    effects.triggerAutoMemoryExtraction({ ...execution(session('prod-used'), '矩阵求逆怎么做'),
      options: { memoryEnabled: true, autoMemoryExtraction: true },
      finalContent: '根据 [记忆-1]，先判断可逆性。',
      toolResults: [{ toolName: 'builtin-memory_search', input: {}, success: true,
        output: { sources: [{ citationTag: '[记忆-1]', noteId: written.noteId }] } }] } as unknown as PipelineContext);
    const tags = await vi.waitFor(() => {
      const row = host!.ctx.storage.database('vfs').get<{ tags: string }>('SELECT tags FROM notes WHERE id = ?', [written.noteId]);
      const parsed = JSON.parse(row!.tags) as string[];
      if (!parsed.some(tag => tag.startsWith('_used:'))) throw new Error('usage not recorded yet');
      return parsed;
    }, { timeout: 5_000, interval: 50 });
    expect(tags).toContain('_used:1');
    expect(notedMissing('memory citation usage (record_used)')).toBe(false);
  });

  it('insight existence hints come from the memory insightHints owner', async () => {
    const card = await host!.ctx.insight.createDraft({ title: '矩阵求逆前先检查行列式是否为零',
      situation: '做矩阵求逆练习时反复算错', stuck_point: '没注意到矩阵不可逆', turning_point: '先算行列式',
      rule: '求逆前先判定可逆性', validity_conditions: '方阵', ownership: 'self_reported' as never, evidence: [] });
    await host!.ctx.insight.confirm(card.id, null);
    const hints = deps.prompt.insightHints(execution('prod-insight', '矩阵求逆前先检查行列式'));
    expect(hints).toContain('矩阵求逆前先检查行列式是否为零');
    const events = host!.ctx.storage.database('vfs').all<{ event_type: string }>(
      'SELECT event_type FROM insight_events WHERE session_id = ?', ['prod-insight']);
    expect(events.map(event => event.event_type)).toContain('shown_existence');
  });

  it('memoryKernel freezes HardRules once per session and delivers mid-session edits via delta (RFC-001 M1)', async () => {
    const created = await host!.invoke('chat_v2_create_session', { title: 'M1 Freeze Test', mode: 'chat' }) as { id: string };
    host!.ctx.memoryProvider.mutateFromUser({
      kind: 'upsert_rule',
      input: { instruction: '每次回答结尾附 1 道变式自测题', scope: 'global', pinned: true },
    });

    const turn1 = await deps.prompt.memoryKernel!(execution(created.id, '讲讲特征值'));
    expect(turn1.handled).toBe(true);
    expect(turn1.kernel).toContain('每次回答结尾附 1 道变式自测题');
    expect(turn1.delta).toBeNull();

    // Mutate HardRules mid-session: frozen kernel stays byte-identical while delta carries the new rule
    host!.ctx.memoryProvider.mutateFromUser({
      kind: 'upsert_rule',
      input: { instruction: '先给思路提示，不直接给完整解答', scope: 'global', pinned: true },
    });

    const turn2 = await deps.prompt.memoryKernel!(execution(created.id, '那特征向量怎么求'));
    expect(turn2.handled).toBe(true);
    expect(turn2.kernel).toBe(turn1.kernel);
    expect(turn2.delta).toContain('先给思路提示，不直接给完整解答');
  });

  it('sends scoped rules on regular chat requests and suppresses frozen memory when privacy is enabled or unreadable', async () => {
    const activeHost = host!;
    const id = session('prod-memory-privacy');
    const saveRule = (instruction: string, scope: string) => activeHost.invoke('plugin:host|call', {
      caller: 'dstu.memory', service: 'memoryProvider', method: 'mutateFromUser',
      args: [{ kind: 'upsert_rule', input: { instruction, scope, pinned: true } }],
    });
    const turn = async (index: number, content: string) => {
      const assistantMessageId = `msg_privacy_assistant_${index}`;
      const before = chatRequests.length;
      expect(await activeHost.ctx.chatPipeline.execute({ window: 'main', webview: 'main' }, {
        sessionId: id, content, userMessageId: `msg_privacy_user_${index}`, assistantMessageId,
        options: { modelId: 'cfg-title', enableThinking: false, disableTools: true, autoMemoryExtraction: false },
      }, new AbortController().signal, null)).toBe(assistantMessageId);
      expect(chatRequests).toHaveLength(before + 1);
      return chatRequests.at(-1)!.messages;
    };
    const globalRule = '讲解概念时先给直观例子再给定义';
    const mathRule = '讲解数学时用数轴表示区间';
    const laterGlobalRule = '结尾附一句核心结论总结';
    const weakPoint = '区间端点的开闭';
    const insightTitle = '在数轴上先标出区间端点';
    const setPrivacy = (enabled: boolean) => activeHost.invoke('memory_set_privacy_mode', { enabled });
    memoryOwner().applyProfileUpdate({ weak_points_add: [{ subject: '数学', knowledge_point: weakPoint,
      error_pattern: '常混淆圆括号与方括号', evidence_count: 2 }], weak_points_remove: [], goals_add: [], goals_remove: [] },
    { source: 'test', reason: 'seed', limitPolicy: 'reject' });
    const card = await activeHost.ctx.insight.createDraft({ title: insightTitle,
      situation: '用数轴理解实数区间', stuck_point: '混淆区间端点的开闭', turning_point: '先找到两个端点',
      rule: insightTitle, validity_conditions: '实数区间', ownership: 'self_reported' as never, evidence: [] });
    await activeHost.ctx.insight.confirm(card.id, null);
    await saveRule(globalRule, 'global');
    await saveRule(mathRule, 'subject:math');

    const first = await turn(1, '怎样理解实数区间？');
    const firstSystem = first.find(message => message.role === 'system')?.content;
    const firstSystemText = JSON.stringify(firstSystem);
    expect(firstSystemText).toContain('<memory_kernel>');
    expect(firstSystemText).toContain(globalRule);
    // Unbound sessions must not leak unrelated subject-scoped rules.
    expect(firstSystemText).not.toContain(`[subject:math] ${mathRule}`);
    // A stored weak point is available on demand. It must not be
    // selected for an entire session by its opening question.
    expect(activeHost.ctx.memory.loadProfile()?.weak_points.map(w=>w.knowledge_point)).toContain(weakPoint);
    expect(firstSystemText).not.toContain(weakPoint);
    expect(deps.prompt.insightHints(execution(id, insightTitle))).toContain(insightTitle);
    await saveRule(laterGlobalRule, 'global');

    const expectPrivateRequest = (messages: unknown) => {
      const body = JSON.stringify(messages);
      for (const text of ['<memory_kernel>', '<memory_delta>', '<user_profile>', '<learner_profile>', '<insight_hints>',
        globalRule, mathRule, laterGlobalRule, weakPoint, insightTitle]) {
        expect(body).not.toContain(text);
      }
    };
    try {
      await setPrivacy(true);
      expect(await deps.prompt.memoryKernel!(execution(id, '什么是一般过去时？'))).toEqual({ kernel: null, delta: null, handled: true });
      expectPrivateRequest(await turn(2, '用数轴理解实数区间时，怎么处理两个端点？'));
    } finally {
      await setPrivacy(false);
    }

    const privacyRead = vi.spyOn(activeHost.ctx.memory, 'isPrivacyMode').mockImplementation(() => {
      throw new Error('Privacy setting is unreadable');
    });
    try {
      expect(await deps.prompt.memoryKernel!(execution(id, '什么是一般过去时？'))).toEqual({ kernel: null, delta: null, handled: true });
      expectPrivateRequest(await turn(3, '什么是一般过去时？'));
    } finally {
      privacyRead.mockRestore();
    }

    const restored = await turn(4, '怎么区分一般过去时和现在完成时？');
    expect(JSON.stringify(restored.find(message => message.role === 'system')?.content)).toBe(firstSystemText);
    expect(JSON.stringify(restored)).toContain('<memory_delta>');
    expect(JSON.stringify(restored)).toContain(laterGlobalRule);
  });

  it('memoryKernel and pluginExtensions resolve real session mode via chat_v2_sessions and safely fall back to null', async () => {
    const socraticId = 'prod-mode-socratic';
    host!.ctx.chatSession.createSession({
      id: socraticId, mode: 'socratic', titleLocked: false, persistStatus: 'active',
      createdAt: '2026-11-07T00:00:00Z', updatedAt: '2026-11-07T00:00:00Z',
    });
    const chatId = session('prod-mode-chat');
    host!.ctx.memoryProvider.mutateFromUser({
      kind: 'upsert_rule',
      input: { instruction: '苏格拉底模式下只提反问不直接给结论', scope: 'mode:socratic', pinned: true },
    });

    const socraticKernel = await deps.prompt.memoryKernel!(execution(socraticId, '请讲微积分'));
    const chatKernel = await deps.prompt.memoryKernel!(execution(chatId, '请讲微积分'));
    expect(socraticKernel.handled).toBe(true);
    expect(socraticKernel.kernel).toContain('苏格拉底模式下只提反问不直接给结论');
    expect(chatKernel.handled).toBe(true);
    expect(chatKernel.kernel ?? '').not.toContain('苏格拉底模式下只提反问不直接给结论');

    const seenModes: Array<{ sessionId: string; mode: string | null }> = [];
    const hooks = host!.ctx.get('chatPipelineHooks');
    expect(hooks).toBeDefined();
    const disposeHook = hooks!.register('test.mode-probe', {
      name: 'mode-probe',
      augmentSystemPrompt(input) {
        seenModes.push({ sessionId: input.sessionId, mode: input.mode });
        return `mode=${input.mode ?? 'null'}`;
      },
    });
    try {
      const socraticExt = await deps.prompt.pluginExtensions!(execution(socraticId, 'hello'));
      const missingExt = await deps.prompt.pluginExtensions!(execution('prod-mode-missing', 'hello'));
      expect(socraticExt).toContain('mode=socratic');
      expect(missingExt).toContain('mode=null');
      expect(seenModes).toEqual([
        { sessionId: socraticId, mode: 'socratic' },
        { sessionId: 'prod-mode-missing', mode: null },
      ]);
    } finally {
      disposeHook();
    }
  });

  it('no memory owner capability is reported missing after exercising every memory prompt/effect path', () => {
    expect(warn.mock.calls.map(([message]) => String(message))
      .filter(message => message.includes('owner capability unavailable: memory'))).toEqual([]);
  });

  it('resolves Note A -> Mindmap B -> Close into turnVolatile only, enforces TurnStudyContext space boundaries, and keeps provider system prefix byte-identical', async () => {
    const activeHost = host!;
    const vfsConn = activeHost.ctx.storage.database('vfs');
    const nowMs = Date.now();
    activeHost.ctx.vfsRepo.folders.createFolder(vfsConn, {
      id: 'fld_wp2_space_a', title: 'Space A Root', isExpanded: true, isFavorite: false,
      sortOrder: 0, createdAt: nowMs, updatedAt: nowMs,
    });
    activeHost.ctx.vfsRepo.folders.createFolder(vfsConn, {
      id: 'fld_wp2_space_b', title: 'Space B Root', isExpanded: true, isFavorite: false,
      sortOrder: 1, createdAt: nowMs, updatedAt: nowMs,
    });
    activeHost.ctx.vfsRepo.studySpaces.upsertProfile(vfsConn, {
      spaceId: 'grp_wp2_space_a',
      rootFolderId: 'fld_wp2_space_a',
      memoryScope: 'space_isolated',
    });
    activeHost.ctx.vfsRepo.studySpaces.upsertProfile(vfsConn, {
      spaceId: 'grp_wp2_space_b',
      rootFolderId: 'fld_wp2_space_b',
      memoryScope: 'space_isolated',
    });

    const noteA = activeHost.ctx.notes.repository.createNoteInFolder(
      { title: '牛顿力学笔记', content: '## 定律总结\n牛顿第二定律表明力与速度成正比 <draft>' },
      'fld_wp2_space_a',
      vfsConn,
    );
    const noteOtherSpace = activeHost.ctx.notes.repository.createNoteInFolder(
      { title: '他处机密笔记', content: '跨空间隔离测试内容' },
      'fld_wp2_space_b',
      vfsConn,
    );
    const mindmapB = activeHost.ctx.vfsRepo.mindmaps.createMindmapInFolder(
      vfsConn,
      {
        title: '细胞呼吸导图',
        content: JSON.stringify({
          version: '1.0',
          root: {
            id: 'root',
            text: '细胞呼吸',
            children: [
              {
                id: 'branch_1',
                text: '有氧呼吸三阶段',
                children: [
                  { id: 'node_wrong_atp', text: '全部 ATP 均在线粒体基质合成', children: [] },
                ],
              },
            ],
          },
        }),
      },
      'fld_wp2_space_a',
    );

    const sessionId = 'prod-wp2-companion';
    activeHost.ctx.chatSession.createSession({
      id: sessionId, mode: 'chat', groupId: 'grp_wp2_space_a', titleLocked: false, persistStatus: 'active',
      createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
    });

    // Cross-space note is rejected both via standalone fallback and via explicit TurnStudyContext
    const crossSpaceExec = {
      sessionId,
      userMessageId: 'u_cross',
      assistantMessageId: 'a_cross',
      options: {
        groupId: 'grp_wp2_space_a',
        canvasNoteId: noteOtherSpace.id,
        companion: { kind: 'note' as const, id: noteOtherSpace.id },
      },
      userContent: '帮我检查这篇笔记',
      userContextRefs: [],
      finalContent: '',
      toolResults: [],
    } as unknown as PipelineContext;
    expect(await deps.prompt.canvasNote(crossSpaceExec)).toBeNull();
    expect(crossSpaceExec.options.canvasNoteId).toBeUndefined();

    // Also verify WP-1 resolveTurnStudyContext ('unavailable' fails closed; 'resolved' admits in-space entities)
    const scopeSvc = activeHost.ctx.get('chatRetrievalScope');
    expect(scopeSvc).toBeDefined();
    const prevResolver = scopeSvc!.resolveTurnStudyContext;
    try {
      scopeSvc!.resolveTurnStudyContext = () => ({ kind: 'unavailable', reason: 'space_deleted' });
      const unavailExec = {
        sessionId,
        userMessageId: 'u_unavail',
        assistantMessageId: 'a_unavail',
        options: { companion: { kind: 'note' as const, id: noteA.id } },
        userContent: '检查',
        userContextRefs: [],
        finalContent: '',
        toolResults: [],
      } as unknown as PipelineContext;
      expect(await deps.prompt.canvasNote(unavailExec)).toBeNull();

      scopeSvc!.resolveTurnStudyContext = () => ({
        kind: 'resolved',
        value: {
          sessionId,
          spaceId: 'grp_wp2_space_a',
          workspaceId: null,
          runtimeRootId: null,
          rootFolderId: 'fld_wp2_space_a',
          folderIds: ['fld_wp2_space_a'],
          spaceRootFolderPath: '/Space A Root',
          contextLabel: 'Space A',
          memoryScope: 'space_isolated',
        },
      });

      const runCompanionTurn = async (turnIndex: number, text: string, companionOpt?: Record<string, unknown>) => {
        const assistantMessageId = `msg_wp2_asst_${turnIndex}`;
        const beforeCount = chatRequests.length;
        await activeHost.ctx.chatPipeline.execute(
          { window: 'main', webview: 'main' },
          {
            sessionId,
            content: text,
            userMessageId: `msg_wp2_user_${turnIndex}`,
            assistantMessageId,
            options: {
              modelId: 'cfg-title',
              groupId: 'grp_wp2_space_a',
              enableThinking: false,
              disableTools: true,
              autoMemoryExtraction: false,
              ...companionOpt,
            } as never,
          },
          new AbortController().signal,
          null,
        );
        expect(chatRequests).toHaveLength(beforeCount + 1);
        return chatRequests.at(-1)!.messages;
      };

      const turn1Messages = await runCompanionTurn(1, '请审阅我旁边的笔记', {
        canvasNoteId: noteA.id,
        companion: {
          kind: 'note',
          id: noteA.id,
          revision: noteA.updatedAt,
          dirty: true,
          selectionText: '力与速度成正比',
        },
      });
      const turn2Messages = await runCompanionTurn(2, '现在看看这张导图选中节点对不对', {
        companion: {
          kind: 'mindmap',
          id: mindmapB.id,
          selectedNodeId: 'node_wrong_atp',
          revision: mindmapB.updatedAt,
          dirty: false,
        },
      });
      const turn3Messages = await runCompanionTurn(3, '我已经关掉窗口了，总结一下刚才两个易错点', {});

      const sys1 = JSON.stringify(turn1Messages.find(m => m.role === 'system')?.content);
      const sys2 = JSON.stringify(turn2Messages.find(m => m.role === 'system')?.content);
      const sys3 = JSON.stringify(turn3Messages.find(m => m.role === 'system')?.content);
      expect(sys2).toBe(sys1);
      expect(sys3).toBe(sys1);
      expect(sys1).not.toContain('<canvas_note>');
      expect(sys1).not.toContain('<companion_mindmap>');

      const tail1 = JSON.stringify(turn1Messages.at(-1)?.content);
      expect(tail1).toContain('<canvas_note>');
      expect(tail1).not.toMatch(/note_review|note_read|note_set|<available_tools>/);
      expect(tail1).toContain(noteA.updatedAt);
      expect(tail1).toContain('dirty_draft status=\\"true\\"');
      expect(tail1).toContain('牛顿第二定律表明力与速度成正比 &lt;draft&gt;');

      const tail2 = JSON.stringify(turn2Messages.at(-1)?.content);
      expect(tail2).toContain('<companion_mindmap>');
      expect(tail2).not.toMatch(/note_review|<available_tools>/);
      expect(tail2).not.toContain('<canvas_note>');
      expect(tail2).toContain('<node_id>node_wrong_atp</node_id>');
      expect(tail2).toContain('[root] 细胞呼吸 -> [branch_1] 有氧呼吸三阶段');
      // Entire prior request prefix ([system, user_1]) stays 100% byte-identical; ONLY the current user-message tail changes
      expect(turn2Messages.slice(0, turn1Messages.length)).toEqual(turn1Messages);

      const tail3 = JSON.stringify(turn3Messages.at(-1)?.content);
      expect(tail3).not.toContain('<canvas_note>');
      expect(tail3).not.toContain('<companion_mindmap>');
      expect(turn3Messages.slice(0, turn2Messages.length)).toEqual(turn2Messages);
    } finally {
      scopeSvc!.resolveTurnStudyContext = prevResolver;
    }
  });
});
