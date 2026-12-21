/**
 * chat_v2_continue_message through the registered IPC command (send_message.rs:2010-2237).
 * The L06 TODO persistence/memory api is real (agent-orchestration/api.ts); only the L03
 * execute entry, the L02 model lookup and the VFS owners are provider doubles.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import plugin from '../index.ts';
import { databaseFixture } from './database-fixture.ts';
import { createSession } from '../repository/sessions.ts';
import { createMessage } from '../repository/messages.ts';
import { createBlock } from '../repository/blocks.ts';
import { newSession } from '../src/types.ts';
import { ChatV2Emitter, ChatV2Error, type BackendSendRequest, type ChatMessage, type ExecutionContext, type ToolExecutor } from '../api.ts';
import { getTodoList } from '../../agent-orchestration/api.ts';
import orchestration from '../../agent-orchestration/index.ts';

// L06's executor TODO store is process-global: every test uses its own session id.
let sequence = 0;
let SESSION = '';
const cmdError = (kind: 'Validation' | 'Other' | 'MessageNotFound', value: string) => new ChatV2Error(kind, value).toCommandError();
const PENDING = '[{"id":"step_1","description":"Review","status":"completed","createdAt":10},{"id":"step_2","description":"Write","status":"pending","createdAt":11}]';
const DONE = '[{"id":"step_1","description":"Review","status":"completed","createdAt":10}]';

describe('send_message.rs chat_v2_continue_message', () => {
  let f: ReturnType<typeof databaseFixture>;
  let host: Awaited<ReturnType<typeof createTestHost>>;
  let requests: { window: { window: string; webview: string }; request: BackendSendRequest; streaming: boolean }[];
  let logs: string[];
  let onExecute: (request: BackendSendRequest) => Promise<void>;
  beforeEach(async () => {
    f = databaseFixture(); requests = []; logs = []; SESSION = `sess_continue_${++sequence}`;
    onExecute = async () => {};
    host = await createTestHost({ plugins: [plugin], provide: {
      storage: f.storage,
      vfs: { version: 1, database: { getConnSafe: () => f.db } },
      chatPipeline: { execute: async (window: { window: string; webview: string }, request: BackendSendRequest) => {
        requests.push({ window: { window: window.window, webview: window.webview }, request,
          streaming: host.ctx.chatState.hasActiveStream(request.sessionId) });
        await onExecute(request);
        return request.assistantMessageId!;
      } },
      llm: {
        getApiConfigs: async () => [{ id: 'cfg_vision', model: 'vision', isMultimodal: true }],
        selectModelFor: async () => [{ isMultimodal: false }, false],
      },
      vfsRepo: { resources: { getByHash: () => null, getResource: () => null, incrementRef: () => 1, decrementRef: () => 0,
        decrementRefs: () => undefined } },
      agentVfsResolver: { resolveContextRefDataToBlocks: async () => [], resolveContextRefDataToContent: async () => ({ textContents: [], imageBase64List: [] }) },
    } });
    host.ctx.logger.exporter({ levels: { default: 4 }, export(message) { logs.push(String(message.args[0])); } });
    createSession(f.db, newSession(SESSION, 'chat'));
  });
  afterEach(async () => { await host.ctx.chatState.shutdownTasks(1000); await host.dispose(); f.dispose(); });

  function message(id: string, role: 'user' | 'assistant', timestamp: number, content?: string, extra: Partial<ChatMessage> = {}): void {
    const blockIds = content === undefined ? [] : [`blk_${id}`];
    createMessage(f.db, { id, sessionId: SESSION, role, blockIds, timestamp, ...extra });
    if (content !== undefined) createBlock(f.db, { id: `blk_${id}`, messageId: id, type: 'content', status: 'success', content, blockIndex: 0 });
  }
  function todo(messageId: string, variantId: string | null, steps = PENDING): void {
    f.db.run(`INSERT INTO chat_v2_todo_lists
      (session_id, message_id, variant_id, todo_list_id, title, steps_json, is_all_done, created_at, updated_at)
      VALUES (?1, ?2, ?3, 'todo_c', 'Continue task', ?4, 0, 10, 20)`, [SESSION, messageId, variantId, steps]);
  }
  function variant(id: string, status: string) {
    const value = host.ctx.chatSession.newVariant('vision', 'cfg_vision', id);
    return { ...value, status };
  }
  const invoke = (messageId: string, variantId: string | null = null, options: Record<string, unknown> | null = null) =>
    host.invoke<string>('chat_v2_continue_message', { sessionId: SESSION, messageId, variantId, options });

  it('limits Stop to the admitted continuation, including a delayed Stop for the same message', async () => {
    message('q', 'user', 1, 'question');
    message('reply', 'assistant', 2, 'prefix', { _meta: { stoppedByUser: true } });
    const args = { sessionId: SESSION, messageId: 'reply' };
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    onExecute = () => pending;
    const state = host.ctx.chatState;
    try {
      await host.invoke('chat_v2_continue_message', { ...args, streamRequestId: 'first' });
      const streamGeneration = Number(state.registrationGeneration(SESSION));
      expect(state.streamRequestId(SESSION, streamGeneration)).toBe('first');
      await expect(host.invoke('chat_v2_has_active_stream', { sessionId: SESSION })).resolves.toBe(true);
      await expect(host.invoke('chat_v2_has_active_stream', { sessionId: SESSION, includeDetails: true }))
        .resolves.toEqual({ streamGeneration, messageId: 'reply' });
      await expect(host.invoke('chat_v2_cancel_stream', { ...args, streamRequestId: 'rival' })).rejects.toBeDefined();
      expect(state.hasActiveStream(SESSION)).toBe(true);
      await host.invoke('chat_v2_cancel_stream', { ...args, streamGeneration });
      await host.invoke('chat_v2_continue_message', { ...args, streamRequestId: 'next' });
      await expect(host.invoke('chat_v2_cancel_stream', { ...args, streamGeneration })).rejects.toBeDefined();
      expect(state.hasActiveStream(SESSION)).toBe(true);
      await host.invoke('chat_v2_cancel_stream', { ...args, streamRequestId: 'next' });
      expect(state.hasActiveStream(SESSION)).toBe(false);
      await expect(host.invoke('chat_v2_has_active_stream', { sessionId: SESSION, includeDetails: true })).resolves.toBe(false);
    } finally { release(); }
  });

  it('does not start a cancelled continuation after model lookup resumes', async () => {
    message('q', 'user', 1, 'question');
    message('reply', 'assistant', 2, 'prefix', { _meta: { stoppedByUser: true } });
    const args = { sessionId: SESSION, messageId: 'reply', streamRequestId: 'preparing' };
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const lookup = new Promise<void>(resolve => { entered = resolve; });
    const select = host.ctx.llm.selectModelFor.bind(host.ctx.llm);
    host.ctx.llm.selectModelFor = async (...params) => {
      entered();
      await pending;
      return select(...params);
    };
    const result = host.invoke('chat_v2_continue_message', args);
    await lookup;
    await host.invoke('chat_v2_cancel_stream', args);
    const next = host.ctx.chatState.tryRegisterStreamOwned(SESSION)!;
    release();
    await expect(result).rejects.toBe(new ChatV2Error('Cancelled').toCommandError());
    expect(requests).toHaveLength(0);
    expect(host.ctx.chatState.registrationGeneration(SESSION)).toBe(next.generation);
  });

  it('continues the persisted message on the persisted variant with the preceding user content', async () => {
    message('msg_u1', 'user', 1, 'question ');
    message('msg_a1', 'assistant', 2, 'partial', { variants: [variant('var_p', 'interrupted')], activeVariantId: 'var_p' });
    todo('msg_a1', 'var_p');
    expect(await invoke('msg_a1', null, { modelId: 'cfg_vision', temperature: 0.3 })).toBe('msg_a1');
    expect(getTodoList(SESSION)?.id).toBe('todo_c');
    await host.ctx.chatState.shutdownTasks(1000);
    expect(requests).toHaveLength(1);
    const { request, streaming, window } = requests[0]!;
    expect(streaming).toBe(true);
    expect(window).toEqual({ window: 'main', webview: 'main' });
    expect(request).toMatchObject({ sessionId: SESSION, content: 'question ', assistantMessageId: 'msg_a1',
      userMessageId: 'msg_u1', pathMap: null, workspaceId: null });
    expect(request.options).toEqual({ modelId: 'cfg_vision', temperature: Math.fround(0.3), isContinue: true, continueVariantId: 'var_p',
      targetVariantId: 'var_p', skipUserMessageSave: true, skipAssistantMessageSave: true, parallelModelIds: null,
      streamGeneration: request.options!.streamGeneration });
    expect(typeof request.options!.streamGeneration).toBe('bigint');
    expect(host.ctx.chatState.hasActiveStream(SESSION)).toBe(false);
    expect(logs).toContain(`[ChatV2::handlers] chat_v2_continue_message: session_id=${SESSION}, message_id=msg_a1, variant_id=None`);
    expect(logs).toContain('[ChatV2::handlers] Found incomplete TODO list: id=todo_c, title=Continue task, progress=1/2');
    expect(logs).toContain('[ChatV2::handlers] Continue: model_id=Some("cfg_vision"), is_multimodal=true');
    expect(logs).toContain(`[ChatV2::handlers] Continue execution completed: session_id=${SESSION}, message_id=msg_a1`);
  });

  it('resumes a stopped turn with a completed tool receipt and completed todo list', async () => {
    message('msg_u1', 'user', 1, 'Choose a study plan');
    message('msg_a1', 'assistant', 2, 'I can adapt the plan.', { _meta: { stoppedByUser: true } });
    todo('msg_a1', null, DONE);
    createBlock(f.db, {
      id: 'blk_answer', messageId: 'msg_a1', type: 'ask_user', status: 'success',
      toolName: 'builtin-ask_user', toolOutput: { selected: ['Evening sessions'] }, blockIndex: 1,
    });
    expect(await invoke('msg_a1')).toBe('msg_a1');
    expect(requests[0]!.request).toMatchObject({
      userMessageId: 'msg_u1', assistantMessageId: 'msg_a1',
      options: { isContinue: true, skipUserMessageSave: true, skipAssistantMessageSave: true },
    });
  });

  it('continues the selected message and leaves another message’s unfinished list untouched', async () => {
    message('msg_u1', 'user', 1, 'first question');
    message('msg_a1', 'assistant', 2, 'first partial answer');
    todo('msg_a1', 'var_p');
    message('msg_u2', 'user', 3, 'second question');
    message('msg_a2', 'assistant', 4, 'second partial answer', { _meta: { stoppedByUser: true } });

    expect(await invoke('msg_a2')).toBe('msg_a2');
    await host.ctx.chatState.shutdownTasks(1000);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.request).toMatchObject({ assistantMessageId: 'msg_a2', content: 'second question',
      userMessageId: 'msg_u2', options: { isContinue: true, continueVariantId: null } });
    expect(getTodoList(SESSION)).toBeNull();

    expect(await invoke('msg_a1', 'var_p')).toBe('msg_a1');
    await host.ctx.chatState.shutdownTasks(1000);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.request).toMatchObject({ assistantMessageId: 'msg_a1', content: 'first question',
      options: { isContinue: true, continueVariantId: 'var_p' } });
    expect(getTodoList(SESSION)?.id).toBe('todo_c');
  });

  it('clears a no-TODO continuation target without exposing or rebinding another message’s list', async () => {
    const registered: ToolExecutor[] = [];
    host.ctx.provide('settings', { get: () => null, save: () => {} });
    host.ctx.provide('agentTools', { registerToolExecutors: (executors: readonly ToolExecutor[]) => {
      registered.push(...executors);
      return { dispose() {} };
    } });
    await host.install(orchestration);
    const service = host.ctx.agentTodo;
    const executor = registered.find(item => item.canHandle('todo_get'))!;
    const context = (messageId: string, variantId: string | null) => {
      const ctx = host.ctx.chatSession.createExecutionContext({ sessionId: SESSION, messageId, blockId: 'tool-block',
        services: host.ctx, emitter: ChatV2Emitter.newHeadless(SESSION),
        toolRegistry: { detectToolConflicts: async () => [], stripMcpNamespace: name => name,
          async callTool() { throw new Error('This test does not dispatch MCP tools'); } },
      });
      ctx.variant_id = variantId;
      return ctx;
    };
    const call = (name: string, args: unknown, ctx: ExecutionContext) =>
      executor.execute({ id: name, name, arguments: args }, ctx);

    message('msg_u1', 'user', 1, 'first question');
    message('msg_a1', 'assistant', 2, 'first partial answer');
    todo('msg_a1', null);
    const original = service.loadPersistedTodoList(SESSION)!;
    expect(service.restoreTodoListFromDb(SESSION)).toEqual(original.list);

    message('msg_u2', 'user', 3, 'second question');
    message('msg_a2', 'assistant', 4, 'second partial answer', {
      variants: [variant('var_b', 'interrupted')], activeVariantId: 'var_b',
    });
    const target = { messageId: 'msg_a2', variantId: 'var_b' };
    expect((await call('todo_init', { title: 'Stale B', steps: [{ description: 'stale' }] }, context('msg_a2', 'var_b'))).success).toBe(true);
    expect(service.getTodoList(SESSION, target)?.title).toBe('Stale B');

    const observations: unknown[] = [];
    onExecute = async request => {
      const ctx = context(request.assistantMessageId!, null);
      const result = await call('todo_get', {}, ctx);
      const list = service.getTodoList(request.sessionId);
      if (list !== null) service.persistTodoList(request.sessionId, ctx.message_id, null, list);
      observations.push(result, list);
    };
    expect(await invoke('msg_a2')).toBe('msg_a2');
    await host.ctx.chatState.shutdownTasks(1000);
    expect(requests[0]?.request.options?.continueVariantId).toBe('var_b');
    expect(observations).toEqual([expect.objectContaining({ success: false, output: null }), null]);
    expect(service.getTodoList(SESSION, target)).toBeNull();
    expect(service.getTodoList(SESSION, { messageId: 'msg_a1', variantId: null })).toEqual(original.list);
    expect(service.loadPersistedTodoList(SESSION)).toEqual(original);
  });

  it('rejects a removed selection before admitting a continuation on its stopped sibling', async () => {
    message('q', 'user', 1, 'question');
    message('reply', 'assistant', 2, 'partial', {
      variants: [variant('remaining', 'cancelled')], activeVariantId: 'remaining', _meta: { stoppedByUser: true },
    });
    await expect(invoke('reply', 'removed')).rejects.toBe(new ChatV2Error('VariantNotFound', 'removed').toCommandError());
    expect(host.ctx.chatState.hasActiveStream(SESSION)).toBe(false);
    expect(requests).toHaveLength(0);
  });

  it('continues an explicit interrupted variant without restoring another variant’s unfinished list', async () => {
    message('msg_u1', 'user', 1, 'question');
    message('msg_a1', 'assistant', 2, 'partial', {
      variants: [variant('var_p', 'interrupted'), variant('var_x', 'interrupted')], activeVariantId: 'var_p',
    });
    todo('msg_a1', 'var_p');

    expect(await invoke('msg_a1', 'var_x')).toBe('msg_a1');
    await host.ctx.chatState.shutdownTasks(1000);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.request).toMatchObject({ assistantMessageId: 'msg_a1',
      options: { isContinue: true, continueVariantId: 'var_x' } });
    expect(getTodoList(SESSION)).toBeNull();
  });

  it('restores a legacy list with no variant when the selected variant belongs to the same message', async () => {
    message('msg_u1', 'user', 1, 'question');
    message('msg_a1', 'assistant', 2, 'partial', { variants: [variant('var_x', 'interrupted')] });
    todo('msg_a1', '');

    expect(await invoke('msg_a1', 'var_x')).toBe('msg_a1');
    await host.ctx.chatState.shutdownTasks(1000);
    expect(requests[0]!.request.options).toMatchObject({ continueVariantId: 'var_x' });
    expect(getTodoList(SESSION, { messageId: 'msg_a1', variantId: 'var_x' })?.id).toBe('todo_c');
    expect(getTodoList(SESSION, { messageId: 'msg_a1', variantId: null })).toBeNull();
  });

  it('falls back to the active variant when neither explicit nor persisted variant exists', async () => {
    message('msg_u1', 'user', 1, 'q');
    message('msg_a1', 'assistant', 2, 'partial', { variants: [variant('var_active', 'interrupted')], activeVariantId: 'var_active' });
    todo('msg_a1', null);
    await invoke('msg_a1');
    await host.ctx.chatState.shutdownTasks(1000);
    expect(requests[0]!.request.options).toMatchObject({ continueVariantId: 'var_active' });
  });

  it('rejects without an unfinished list, or when every step is done, before registering a stream', async () => {
    message('msg_u1', 'user', 1, 'q');
    message('msg_a1', 'assistant', 2, 'partial');
    await expect(invoke('msg_a1')).rejects.toBe(cmdError('Validation', 'No incomplete TODO list found. Cannot continue execution.'));
    todo('msg_a1', null, DONE);
    await expect(invoke('msg_a1')).rejects.toBe(cmdError('Validation', 'TODO list is already complete. No need to continue.'));
    expect(getTodoList(SESSION)).toBeNull();
    expect(requests).toHaveLength(0);
  });

  it('an active stream rejects before the TODO list is restored into executor memory', async () => {
    message('msg_u1', 'user', 1, 'q');
    message('msg_a1', 'assistant', 2, 'partial');
    todo('msg_a1', null);
    const held = host.ctx.chatState.tryRegisterStreamOwned(SESSION)!;
    try {
      await expect(invoke('msg_a1')).rejects.toBe(cmdError('Other', 'Session has an active stream. Please wait for completion or cancel first.'));
      expect(getTodoList(SESSION)).toBeNull();
    } finally { host.ctx.chatState.removeStreamIfGeneration(SESSION, held.generation); }
  });

  it('a failure after registration releases the stream (StreamGuard drop) but keeps the restored list', async () => {
    message('msg_a1', 'assistant', 2, 'partial');
    todo('msg_a1', null);
    await expect(invoke('msg_a1')).rejects.toContain('No preceding user message');
    expect(host.ctx.chatState.hasActiveStream(SESSION)).toBe(false);
    expect(getTodoList(SESSION)?.id).toBe('todo_c');
    expect(requests).toHaveLength(0);
  });

  it('a corrupt steps_json surfaces the Rust double-wrapped load error', async () => {
    message('msg_a1', 'assistant', 2, 'partial');
    todo('msg_a1', null, 'not json');
    await expect(invoke('msg_a1')).rejects.toContain('Failed to load TodoList: Failed to deserialize steps: ');
    expect(host.ctx.chatState.hasActiveStream(SESSION)).toBe(false);
  });

  it('continues a user-stopped assistant message in-place without a TODO list or phantom user message', async () => {
    message('msg_u1', 'user', 1, 'explain quantum tunneling');
    message('msg_a1', 'assistant', 2, 'Quantum tunneling occurs when', {
      _meta: { stoppedByUser: true },
    });
    expect(await invoke('msg_a1', null, { modelId: 'cfg_vision' })).toBe('msg_a1');
    await host.ctx.chatState.shutdownTasks(1000);
    expect(getTodoList(SESSION)).toBeNull();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.request).toMatchObject({
      sessionId: SESSION,
      content: 'explain quantum tunneling',
      assistantMessageId: 'msg_a1',
      userMessageId: 'msg_u1',
    });
    expect(requests[0]!.request.options).toMatchObject({
      modelId: 'cfg_vision',
      isContinue: true,
      continueVariantId: null,
    });
  });

  it('continues an interrupted/cancelled variant or truncated assistant message in-place without a TODO list', async () => {
    message('msg_u1', 'user', 1, 'write a long guide');
    message('msg_a1', 'assistant', 2, 'Part 1...', {
      variants: [variant('var_c', 'cancelled')],
      activeVariantId: 'var_c',
    });
    expect(await invoke('msg_a1')).toBe('msg_a1');
    await host.ctx.chatState.shutdownTasks(1000);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.request).toMatchObject({
      sessionId: SESSION,
      assistantMessageId: 'msg_a1',
      userMessageId: 'msg_u1',
    });
    expect(requests[0]!.request.options).toMatchObject({
      isContinue: true,
      continueVariantId: 'var_c',
    });
  });

  it('continues a long heuristic-truncated assistant message in-place without a TODO list', async () => {
    message('msg_u1', 'user', 1, 'show python code');
    message('msg_a1', 'assistant', 2, `${'a'.repeat(210)}\n\`\`\`python\ndef foo():`);
    expect(await invoke('msg_a1')).toBe('msg_a1');
    await host.ctx.chatState.shutdownTasks(1000);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.request.assistantMessageId).toBe('msg_a1');
    expect(requests[0]!.request.userMessageId).toBe('msg_u1');
    expect(requests[0]!.request.options).toMatchObject({ isContinue: true });
  });

  it('persists _meta.terminalError across SQLite round-trip and allows in-place continue without a TODO list', async () => {
    message('msg_u1', 'user', 1, 'derive Maxwell equations');
    message('msg_a1', 'assistant', 2, 'Starting from Gauss law', {
      _meta: { terminalError: 'upstream TCP reset mid-stream' },
    });
    const reloaded = host.ctx.chatSession.getMessage('msg_a1');
    expect(reloaded?._meta?.terminalError).toBe('upstream TCP reset mid-stream');

    expect(await invoke('msg_a1', null, { modelId: 'cfg_vision' })).toBe('msg_a1');
    await host.ctx.chatState.shutdownTasks(1000);
    expect(getTodoList(SESSION)).toBeNull();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.request).toMatchObject({
      sessionId: SESSION,
      content: 'derive Maxwell equations',
      assistantMessageId: 'msg_a1',
      userMessageId: 'msg_u1',
    });
    expect(requests[0]!.request.options).toMatchObject({
      modelId: 'cfg_vision',
      isContinue: true,
      continueVariantId: null,
    });
  });

  it('still rejects nonexistent, non-assistant, or empty messages when no TODO list exists', async () => {
    message('msg_u1', 'user', 1, 'hello');
    message('msg_empty', 'assistant', 2, undefined, { _meta: { stoppedByUser: true } });
    await expect(invoke('msg_missing')).rejects.toBe(cmdError('Validation', 'No incomplete TODO list found. Cannot continue execution.'));
    await expect(invoke('msg_u1')).rejects.toBe(cmdError('Validation', 'No incomplete TODO list found. Cannot continue execution.'));
    await expect(invoke('msg_empty')).rejects.toBe(cmdError('Validation', 'No incomplete TODO list found. Cannot continue execution.'));
    expect(requests).toHaveLength(0);
  });
});
