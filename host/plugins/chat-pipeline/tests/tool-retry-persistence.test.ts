/** Races at dispatch, provider response and the actual tool receipt writer.
 * Model turns are local SSE, with registered commands, executors and SQLite. */
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { ChatExecutionContext, ToolExecutorRegistry, type ChatMessage, type MessageBlock, type ToolResultInfo } from '../../chat/api.ts';
import { createPipelineHost } from './chat-host.ts';
import { PipelinePersistence } from '../src/incremental-persistence.ts';

let host: Awaited<ReturnType<typeof createPipelineHost>>;
const window = { window: 'main', webview: 'main' } as const;
const db = () => host.ctx.chatSession.database.getConnSafe();
const stamp = '2026-10-01T00:00:00Z';
const options = { modelId: 'cfg-tool', disableTools: false, enableThinking: false, memoryEnabled: false,
  autoMemoryExtraction: false, schemaToolIds: ['todo_get'], mcpToolSchemas: [
    { name: 'builtin-todo_get', description: 'list tasks', inputSchema: { type: 'object', properties: {} } },
  ] };
const done = { name: 'attempt_completion', args: { result: '完成' } };
const todo = { name: 'builtin-todo_get', args: {} };
const delta = (value: unknown, finish_reason: string | null = null) =>
  'data: ' + JSON.stringify({ choices: [{ delta: value, finish_reason }] }) + '\n\n';
const tools = (...calls: { name: string; args: unknown }[]) => delta({ tool_calls: calls.map(({ name, args }, index) =>
  ({ index, id: 'call_' + index, type: 'function', function: { name, arguments: JSON.stringify(args) } })) }) + delta({}, 'tool_calls');
const replies: string[] = [];
let onRequest: (() => void) | undefined;
const server = createServer(async (request, response) => {
  for await (const _chunk of request) { /* consume the local request */ }
  onRequest?.();
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end((replies.shift() ?? delta({ content: 'continued' }, 'stop')) + 'data: [DONE]\n\n');
});

beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  host = await createPipelineHost({ llm: true, diagnostics: true, provide: {
    llmUsage: { cacheDebugEnabled: () => false, recordLlmUsageCacheExt: vi.fn(), recordLlmUsageCacheExtWithIdentity: vi.fn() },
  } });
  const { default: skills } = await import('../../agent-skills/index.ts');
  const { default: orchestration } = await import('../../agent-orchestration/index.ts');
  const { default: media } = await import('../../media/index.ts');
  await host.install(skills, orchestration, media);
  await host.invoke('save_api_configurations', { configs: [{ id: 'cfg-tool', name: 'test', apiKey: '', authMode: 'none',
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, model: 'test-model',
    apiProtocol: 'openai_chat_completions', modelAdapter: 'general', enabled: true, supportsTools: true,
    isMultimodal: false, isReasoning: false, isEmbedding: false, isReranker: false }] });
}, 60_000);
afterEach(() => {
  vi.restoreAllMocks();
  onRequest = undefined;
  replies.length = 0;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await host?.dispose();
});

let sequence = 0;
function turn(mode: 'retry' | 'continue' | 'send' | 'replace' | 'edit' | 'wake' = 'retry') {
  const n = ++sequence;
  const sessionId = 'sess_tool_' + n, messageId = 'msg_answer_' + n, userId = 'msg_question_' + n;
  const question = 'blk_question_' + n, original = 'blk_original_' + n;
  const owner = host.ctx.chatSession;
  owner.createSession({ id: sessionId, mode: 'chat', persistStatus: 'active', titleLocked: true, createdAt: stamp, updatedAt: stamp });
  if (mode !== 'send') {
    owner.createMessage({ id: userId, sessionId, role: 'user', timestamp: 1, blockIds: [question] });
    owner.createBlockWithConn(db(), { id: question, messageId: userId, type: 'content', status: 'success', content: 'question' });
    owner.createMessage({ id: messageId, sessionId, role: 'assistant', timestamp: 2, blockIds: [original],
      ...(mode !== 'retry' ? { _meta: { stoppedByUser: true } } : { activeVariantId: 'var_old',
        variants: [{ id: 'var_old', modelId: 'original', status: 'success' as const, createdAt: 1, blockIds: [original] }] }) });
    owner.createBlockWithConn(db(), { id: original, messageId, type: 'content', status: 'success', content: 'original' });
  }
  const snapshot = () => ({
    message: db().get('SELECT * FROM chat_v2_messages WHERE id = ?', [messageId]),
    blocks: db().all('SELECT * FROM chat_v2_blocks WHERE message_id = ? ORDER BY id', [messageId]),
  });
  const run = async (...responses: string[]) => {
    replies.push(...responses);
    if (mode === 'send') {
      await host.invoke('chat_v2_send_message', { request: { sessionId, content: 'question', userMessageId: userId,
        assistantMessageId: messageId, options } }, window);
    } else if (mode === 'continue') {
      await host.invoke('chat_v2_continue_message', { sessionId, messageId, options }, window);
    } else if (mode === 'edit') {
      await host.invoke('chat_v2_edit_and_resend', { sessionId, messageId: userId, newContent: 'edit',
        options, expectedFollowingIds: [messageId] }, window);
    } else if (mode === 'wake') {
      await host.invoke('chat_v2_wake_session', { sessionId, content: 'tick', assistantMessageId: messageId + '_wake', options }, window);
    } else {
      await host.invoke('chat_v2_retry_message', { sessionId, messageId, options: { ...options, preserveVariant: mode === 'retry' },
        expectedFollowingIds: [] }, window);
    }
    await vi.waitFor(() => expect(host.ctx.chatState.trackedTaskCount()).toBe(0), { timeout: 5000 });
    return host.events.filter(e => e.event === 'chat_v2_session_' + sessionId)
      .map(e => (e.payload as { eventType: string }).eventType).filter(s => s?.startsWith('stream_'));
  };
  const reopen = () => host.invoke<{ messages: ChatMessage[]; blocks: MessageBlock[] }>('chat_v2_load_session', { sessionId }, window);
  return { sessionId, messageId, userId, question, original, snapshot, run, reopen };
}

function intercept(save: (ctx: ChatExecutionContext, result: ToolResultInfo, write: () => void) => void) {
  const original = ChatExecutionContext.prototype.saveToolBlock;
  return vi.spyOn(ChatExecutionContext.prototype, 'saveToolBlock').mockImplementation(function (this: ChatExecutionContext, result, phase) {
    save(this, result, () => original.call(this, result, phase));
  });
}

const answer = delta({ content: 'first answer' }, 'stop');
it('keeps the admitted prompt and its original timestamp after a one-round send', async () => {
  const t = turn('send');
  const prompt = () => db().get('SELECT id, timestamp, block_ids_json FROM chat_v2_messages WHERE id = ?', [t.userId]);
  let admitted: ReturnType<typeof prompt>;
  onRequest = () => { admitted = prompt(); };
  expect(await t.run(answer)).toEqual(['stream_start', 'stream_complete']);
  expect(admitted).toMatchObject({ id: t.userId });
  expect(prompt()).toEqual(admitted);
  const { messages, blocks } = await t.reopen();
  expect(messages.map(m => m.id)).toEqual([t.userId, t.messageId]);
  expect(blocks.filter(b => b.messageId === t.userId).map(b => b.content)).toEqual(['question']);
  expect(blocks.filter(b => b.messageId === t.messageId).map(b => b.content)).toEqual(['first answer']);
});

it.each(['question', 'block', 'tombstone', 'ignored-block', 'ignored-reply'] as const)(
  'rejects a conflicting or incomplete send before contacting the provider (%s)', async conflict => {
    const t = turn('send'), other = turn('send');
    const id = conflict === 'question' ? t.userId : conflict === 'tombstone' ? t.messageId : other.userId;
    const block = conflict === 'block' ? 'blk_ucontent_' + t.userId.slice(4) : other.question;
    host.ctx.chatSession.createMessage({ id, sessionId: other.sessionId, role: conflict === 'tombstone' ? 'assistant' : 'user',
      timestamp: 1, blockIds: [block] });
    host.ctx.chatSession.createBlockWithConn(db(), { messageId: id, id: block, type: 'content', status: 'success', content: 'peer' });
    if (conflict === 'tombstone') db().run('UPDATE chat_v2_messages SET deleted_at = ? WHERE id = ?', [stamp, id]);
    if (conflict === 'ignored-block') db().exec(`CREATE TRIGGER ignore_${t.userId} BEFORE INSERT ON chat_v2_blocks
      WHEN NEW.message_id='${t.userId}' BEGIN SELECT RAISE(IGNORE); END`);
    if (conflict === 'ignored-reply') db().exec(`CREATE TRIGGER ignore_${t.messageId} BEFORE INSERT ON chat_v2_messages
      WHEN NEW.id='${t.messageId}' BEGIN SELECT RAISE(IGNORE); END`);
    const rows = () => [
      db().all('SELECT * FROM chat_v2_messages WHERE session_id IN (?, ?) ORDER BY id', [t.sessionId, other.sessionId]),
      db().all('SELECT * FROM chat_v2_blocks WHERE message_id IN (?, ?, ?) ORDER BY id', [id, t.userId, t.messageId]),
    ];
    const before = rows();
    onRequest = vi.fn();
    expect(await t.run(answer)).toEqual(['stream_start', 'stream_error']);
    expect(onRequest).not.toHaveBeenCalled();
    expect(rows()).toEqual(before);
  });

it.each(['send', 'continue', 'retry'] as const)('refuses a stale prompt after compiling a %s', async mode => {
  const t = turn(mode);
  const original = PipelinePersistence.prototype.persistUserLlmContentEarly;
  vi.spyOn(PipelinePersistence.prototype, 'persistUserLlmContentEarly').mockImplementation(function (this: PipelinePersistence, ctx) {
    db().run("UPDATE chat_v2_blocks SET content = 'new question', llm_content = 'peer replay' WHERE message_id = ?", [t.userId]);
    original.call(this, ctx);
  });
  onRequest = vi.fn();
  expect(await t.run(answer)).toEqual(['stream_start', 'stream_error']);
  expect(onRequest).not.toHaveBeenCalled();
  expect(db().pluck('SELECT llm_content FROM chat_v2_blocks WHERE message_id = ?', [t.userId])).toBe('peer replay');
});

it.each(['send', 'edit', 'replace', 'wake'] as const)('cannot finalize a displaced %s after dispatch', async mode => {
  const t = turn(mode);
  const rows = () => [
    db().all('SELECT * FROM chat_v2_messages WHERE session_id = ? ORDER BY id', [t.sessionId]),
    db().all('SELECT * FROM chat_v2_blocks WHERE message_id IN (SELECT id FROM chat_v2_messages WHERE session_id = ?) ORDER BY id',
      [t.sessionId]),
  ];
  let before: ReturnType<typeof rows> | undefined;
  onRequest = () => {
    if (mode === 'wake') db().run('UPDATE chat_v2_messages SET deleted_at = ? WHERE id = ?', [stamp, t.messageId + '_wake']);
    else if (mode === 'edit') db().run("UPDATE chat_v2_blocks SET content = 'second edit' WHERE message_id = ?", [t.userId]);
    else db().run("UPDATE chat_v2_messages SET persistent_stable_id = 'replacement' WHERE id = ?", [t.userId]);
    before = rows();
  };
  expect(await t.run(answer)).toEqual(['stream_start', 'stream_error']);
  expect(before).toBeDefined();
  expect(rows()).toEqual(before);
});

it.each(['deleted', 'edited', 'receipt', 'same-id'] as const)('stops a new send when the second tool encounters %s', async change => {
  const t = turn('send');
  let writes = 0;
  let before: ReturnType<typeof t.snapshot> | undefined;
  intercept((_, result, write) => {
    if (++writes === 2) {
      if (change === 'deleted') db().run('UPDATE chat_v2_messages SET deleted_at = ? WHERE id = ?', [stamp, t.messageId]);
      if (change === 'edited') db().run("UPDATE chat_v2_blocks SET content = 'revised' WHERE message_id = ?", [t.userId]);
      if (change === 'receipt') db().run("UPDATE chat_v2_blocks SET llm_content = 'peer' WHERE message_id = ?", [t.messageId]);
      if (change === 'same-id') {
        const id = result.blockId!;
        host.ctx.chatSession.createBlockWithConn(db(), { id, messageId: t.messageId, type: 'mcp_tool', toolName: result.toolName,
          toolInput: result.input, toolOutput: { source: 'peer' }, status: 'success', blockIndex: 1 });
        host.ctx.chatSession.appendBlockIdToMessageWithConn(db(), t.messageId, id);
      }
      before = t.snapshot();
    }
    write();
  });
  expect(await t.run(tools(todo), tools(done))).toEqual(['stream_start', 'stream_error']);
  expect(writes).toBe(2);
  expect(t.snapshot()).toEqual(before);
  if (change === 'edited') expect(host.ctx.chatSession.getMessageBlocks(t.userId)[0]?.content).toBe('revised');
});

it('does not report completion when the tool pack cannot persist its child receipts', async () => {
  const t = turn('send');
  db().exec(`CREATE TRIGGER reject_child BEFORE INSERT ON chat_v2_blocks
    WHEN NEW.tool_name = 'builtin-todo_get' BEGIN SELECT RAISE(IGNORE); END`);
  try {
    expect(await t.run(tools({ name: 'builtin-tool_pack', args: { tools: [todo, todo] } })))
      .toEqual(['stream_start', 'stream_error']);
  } finally { db().exec('DROP TRIGGER reject_child'); }
});

it('retains a separate template preview saved between two tool rounds', async () => {
  const t = turn('send');
  let writes = 0;
  intercept((_, _result, write) => {
    if (++writes === 2) {
      const id = 'blk_template_preview';
      host.ctx.chatSession.createBlockWithConn(db(), { id, messageId: t.messageId, type: 'template_preview',
        status: 'success', toolName: 'template_preview', toolOutput: { preview: true }, blockIndex: 1 });
      host.ctx.chatSession.appendBlockIdToMessageWithConn(db(), t.messageId, id);
    }
    write();
  });
  expect(await t.run(tools(todo), tools(done))).toEqual(['stream_start', 'stream_complete']);
  const { messages, blocks } = await t.reopen();
  expect(messages[1]?.blockIds[1]).toBe('blk_template_preview');
  expect(blocks.find(b => b.id === 'blk_template_preview')?.toolOutput).toEqual({ preview: true });
});

it('can checkpoint an admitted workspace turn without allowing late callbacks to reopen it', async () => {
  const t = turn('send');
  db().run("UPDATE chat_v2_sessions SET mode = 'subagent' WHERE id = ?", [t.sessionId]);
  let late: (() => void) | undefined;
  intercept((_, _result, write) => { write(); late = write; });
  replies.push(tools(done));
  await host.ctx.chatPipeline.execute(window, { sessionId: t.sessionId, content: 'question', userMessageId: t.userId,
    assistantMessageId: t.messageId, options }, new AbortController().signal, null);
  const before = t.snapshot();
  expect(late).toBeDefined();
  expect(late).toThrow();
  expect(t.snapshot()).toEqual(before);
});

it.each(['deleted', 'tombstone', 'recreated', 'reservation', 'completed', 'session'] as const)(
  'leaves a %s target untouched when the tool has already run', async change => {
    const t = turn();
    let before: ReturnType<typeof t.snapshot> | undefined;
    const spy = intercept((_, _result, write) => {
      if (change === 'deleted' || change === 'recreated') {
        db().run('DELETE FROM chat_v2_messages WHERE id = ?', [t.messageId]);
        if (change === 'recreated') host.ctx.chatSession.createMessage({ id: t.messageId, sessionId: t.sessionId,
          role: 'assistant', timestamp: 3, blockIds: [] });
      } else if (change === 'tombstone') db().run('UPDATE chat_v2_messages SET deleted_at = ? WHERE id = ?', [stamp, t.messageId]);
      else if (change === 'session') db().run('UPDATE chat_v2_sessions SET deleted_at = ? WHERE id = ?', [stamp, t.sessionId]);
      else db().run(`UPDATE chat_v2_messages SET variants_json = json_set(variants_json,
        '$[1].createdAt', 900, '$[1].status', ?) WHERE id = ?`, [change === 'reservation' ? 'streaming' : 'success', t.messageId]);
      before = t.snapshot();
      write();
    });
    expect(await t.run(tools(done))).toEqual(['stream_start', 'stream_error']);
    expect(spy).toHaveBeenCalledOnce();
    expect(t.snapshot()).toEqual(before);
  });

it('also guards a re-admitted tool_pack child and its repeated failure receipt', async () => {
  const t = turn();
  const spy = intercept((_, _result, write) => {
    db().run("UPDATE chat_v2_blocks SET content = 'edited' WHERE id = ?", [t.question]);
    write();
  });
  expect(await t.run(tools({ name: 'builtin-tool_pack', args: { tools: [todo, todo] } }))).toEqual(['stream_start', 'stream_error']);
  expect(spy.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(host.ctx.chatSession.getMessageBlocks(t.messageId).map(b => b.id)).toEqual([t.original]);
});

it.each(['send', 'continue', 'retry'] as const)('keeps immediate receipts and their order on %s', async mode => {
  const t = turn(mode);
  const saved: string[] = [];
  intercept((_, result, write) => {
    write();
    if (host.ctx.chatSession.getMessage(t.messageId)?.blockIds.includes(result.blockId!)
      && host.ctx.chatSession.getBlock(result.blockId!)?.toolName === result.toolName) saved.push(result.blockId!);
  });
  expect(await t.run(tools(todo, todo), tools(done))).toEqual(['stream_start', 'stream_complete']);
  expect(saved).toHaveLength(3);
  const { messages, blocks } = await t.reopen();
  const answer = messages.find(message => message.id === t.messageId)!;
  const ids = mode === 'retry' ? answer.variants!.at(-1)!.blockIds : answer.blockIds;
  expect(ids).toEqual(mode === 'continue' ? [t.original, ...saved] : saved);
  expect(blocks.find(b => b.id === saved[2])?.toolOutput).toHaveProperty('finalization.verdict');
});

it.each(['unchanged', 'deleted', 'send', 'foreign', 'replaced'] as const)('checks the running coordinator_sleep block before waiting (%s)', async change => {
  const t = turn(change === 'send' || change === 'foreign' ? 'send' : 'retry');
  let foreignId: string | undefined;
  const coordinator = host.ctx.agentWorkspace;
  const workspace = coordinator.createWorkspace(t.sessionId, 'local sleep');
  const manager = coordinator.getSleepManager(workspace.id);
  const begin = manager.beginSleep.bind(manager);
  let running: MessageBlock | null | undefined;
  vi.spyOn(manager, 'beginSleep').mockImplementation(data => {
    running = host.ctx.chatSession.getBlock(data.blockId!);
    const receiver = begin(data);
    if (change === 'replaced') db().run(`UPDATE chat_v2_blocks SET status = 'success',
      tool_output_json = '{"source":"peer"}', ended_at = 10 WHERE id = ?`, [data.blockId!]);
    manager.manualWake(data.id, null);
    return receiver;
  });
  const start = ChatExecutionContext.prototype.emitToolCallStart;
  const spy = vi.spyOn(ChatExecutionContext.prototype, 'emitToolCallStart').mockImplementation(function (
    this: ChatExecutionContext, ...args
  ) {
    start.apply(this, args);
    if (change === 'deleted') db().run('DELETE FROM chat_v2_messages WHERE id = ?', [t.messageId]);
    if (change === 'foreign') {
      foreignId = this.block_id;
      host.ctx.chatSession.createBlockWithConn(db(), { id: foreignId, messageId: t.userId, type: 'content', status: 'success', content: 'kept' });
    }
  });
  const events = await t.run(tools({ name: 'coordinator_sleep', args: { workspace_id: workspace.id, timeout_ms: 1000 } }));
  expect(spy).toHaveBeenCalledOnce();
  if (change === 'deleted') {
    expect(events).toEqual(['stream_start', 'stream_error']);
    expect(t.snapshot()).toEqual({ message: undefined, blocks: [] });
    expect(running).toBeUndefined();
  } else if (change === 'replaced') {
    expect(events).toEqual(['stream_start', 'stream_error']);
    expect(host.ctx.chatSession.getBlock(running!.id)?.toolOutput).toEqual({ source: 'peer' });
  } else if (change === 'foreign') {
    expect(events).toEqual(['stream_start', 'stream_error']);
    expect(host.ctx.chatSession.getBlock(foreignId!)).toMatchObject({ messageId: t.userId, content: 'kept' });
  } else {
    expect(events).toEqual(['stream_start', 'stream_complete']);
    expect(running).toMatchObject({ status: 'running', toolName: 'coordinator_sleep' });
    expect(host.ctx.chatSession.getBlock(running!.id)).toMatchObject({ status: 'success', toolOutput: { reason: 'Manual' } });
  }
});

it('does not let a late callback overwrite the final receipt', async () => {
  const t = turn();
  let late: (() => void) | undefined;
  intercept((_, _result, write) => {
    write();
    late = write;
  });
  expect(await t.run(tools(done))).toEqual(['stream_start', 'stream_complete']);
  const before = t.snapshot();
  expect(late).toBeDefined();
  expect(late).toThrow();
  expect(t.snapshot()).toEqual(before);
});

it.each(['send', 'retry'] as const)('rejects a different message using the same tool ID on %s', async mode => {
  const t = turn(mode);
  let id: string | undefined;
  intercept((_, result, write) => {
    id = result.blockId!;
    host.ctx.chatSession.createBlockWithConn(db(), { id, messageId: t.userId, type: 'content', content: 'unrelated', status: 'success' });
    write();
  });
  expect(await t.run(tools(done))).toEqual(['stream_start', 'stream_error']);
  expect(host.ctx.chatSession.getBlock(id!)).toMatchObject({ messageId: t.userId, content: 'unrelated' });
  expect(host.ctx.chatSession.getMessage(t.messageId)?.blockIds ?? []).not.toContain(id);
});

it('keeps a later version selection when the tool returns', async () => {
  const t = turn();
  intercept((_, _result, write) => {
    db().run("UPDATE chat_v2_messages SET active_variant_id = 'var_old' WHERE id = ?", [t.messageId]);
    write();
  });
  expect(await t.run(delta({ content: 'before' }) + tools(done))).toEqual(['stream_start', 'stream_complete']);
  const { messages, blocks } = await t.reopen();
  const answer = messages[1]!;
  expect(answer.activeVariantId).toBe('var_old');
  expect(answer.variants![0]!.blockIds).toEqual([t.original]);
  expect(answer.variants![1]!.blockIds.map(id => blocks.find(b => b.id === id)?.toolName ?? 'text'))
    .toEqual(['text', 'attempt_completion']);
});

it('continues an unversioned answer through a nested tool pack', async () => {
  const t = turn('continue');
  expect(await t.run(tools({ name: 'builtin-tool_pack', args: { tools: [todo, todo] } }))).toEqual(['stream_start', 'stream_complete']);
  const { messages, blocks } = await t.reopen();
  expect(messages[1]!.blockIds[0]).toBe(t.original);
  expect(blocks.filter(b => b.toolName === todo.name)).toHaveLength(2);
  expect(blocks.some(b => b.content === 'continued')).toBe(true);
});

it('rolls back an ignored tool-ID append and lets the next checkpoint recover it', async () => {
  const t = turn();
  let leaked: MessageBlock | null | undefined;
  intercept((_, result, write) => {
    db().exec(`CREATE TEMP TRIGGER ignore_append BEFORE UPDATE OF block_ids_json ON chat_v2_messages
      WHEN NEW.id = '${t.messageId}' BEGIN SELECT RAISE(IGNORE); END`);
    try { write(); }
    finally {
      leaked = host.ctx.chatSession.getBlock(result.blockId!);
      db().exec('DROP TRIGGER ignore_append');
    }
  });
  expect(await t.run(tools(done))).toEqual(['stream_start', 'stream_complete']);
  expect(leaked).toBeNull();
  const { messages, blocks } = await t.reopen();
  const version = messages[1]!.variants!.at(-1)!;
  expect(blocks.find(b => b.id === version.blockIds[0])?.toolOutput).toHaveProperty('finalization.verdict');
});

it('keeps an immediate receipt in the reserved version before the next pipeline save', async () => {
  const t = turn();
  let first: ChatMessage | null | undefined;
  let block: string | undefined;
  intercept((_, result, write) => {
    write();
    first = host.ctx.chatSession.getMessage(t.messageId);
    block = result.blockId!;
  });
  expect(await t.run(tools(done))).toEqual(['stream_start', 'stream_complete']);
  expect(block).toBeDefined();
  expect(first!.variants![0]!.blockIds).toEqual([t.original]);
  expect(first!.variants![1]).toMatchObject({ status: 'streaming', blockIds: [block] });
});

it('keeps concurrent read-only receipts in call order when saved in reverse', async () => {
  const t = turn();
  const start = ChatExecutionContext.prototype.emitToolCallStart;
  const started: string[] = [];
  vi.spyOn(ChatExecutionContext.prototype, 'emitToolCallStart').mockImplementation(function (
    this: ChatExecutionContext, ...args
  ) {
    started.push(this.block_id);
    start.apply(this, args);
  });
  let first: (() => void) | undefined;
  let startedBeforeFirstWrite = 0;
  const saved: string[] = [];
  intercept((ctx, _result, write) => {
    const persist = () => { write(); saved.push(ctx.block_id); };
    if (ctx.block_id === started[0]) {
      startedBeforeFirstWrite = started.length;
      first = persist;
    }
    else { persist(); first?.(); }
  });
  const call = { name: 'builtin-role_pack_list', args: {} };
  expect(await t.run(tools(call, call))).toEqual(['stream_start', 'stream_complete']);
  expect(startedBeforeFirstWrite).toBe(2);
  expect(saved).toEqual([...started].reverse());
  const { messages } = await t.reopen();
  expect(messages[1]!.variants![1]!.blockIds.slice(0, 2)).toEqual(started);
});

it('accepts the retry annotation added after a read-only tool saves its result', async () => {
  const t = turn();
  const execute = vi.spyOn(ToolExecutorRegistry.prototype, 'execute').mockImplementationOnce(async (call, ctx) => {
    const failure = { toolName: call.name, toolCallId: call.id, blockId: ctx.block_id, input: call.arguments,
      output: null, success: false, error: 'connection timed out' };
    ctx.saveToolBlock(failure);
    return failure;
  });
  expect(await t.run(tools({ name: 'builtin-role_pack_list', args: {} }))).toEqual(['stream_start', 'stream_complete']);
  expect(execute).toHaveBeenCalledTimes(2);
  const { blocks } = await t.reopen();
  const receipts = blocks.filter(b => b.toolName === 'builtin-role_pack_list');
  expect(receipts).toHaveLength(1);
  expect(receipts[0]).toMatchObject({ status: 'success', toolOutput: { _auto_retry_attempts: 1 } });
});
