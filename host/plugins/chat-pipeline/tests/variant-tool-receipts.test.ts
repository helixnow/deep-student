/** Registered chat commands, migrated SQLite, real executors and a loopback provider.
 * Both models deliberately reuse the same tool call ID. Only the event block ID
 * and the reservation identify the receipt. */
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ChatMessage, MessageBlock, Variant } from '../../chat/api.ts';
import { resolveExecutionOwnerStore } from '../src/execution-runtime.ts';
import { createPipelineHost } from './chat-host.ts';

type History = { messages: ChatMessage[]; blocks: MessageBlock[] };
type Request = { model: string; messages: { role: string; content: unknown }[] };
let host: Awaited<ReturnType<typeof createPipelineHost>>;
const window = { window: 'main', webview: 'main' } as const;
const stamp = '2026-11-01T00:00:00Z';
const db = () => host.ctx.chatSession.database.getConnSafe();
const models = ['alpha', 'beta'];
const options = { modelId: 'cfg-alpha', memoryEnabled: false, enableThinking: false,
  disableTools: false, schemaToolIds: ['todo_get'], mcpToolSchemas: [
    { name: 'builtin-todo_get', description: 'Local tasks', inputSchema: { type: 'object', properties: {} } },
  ] };
const parallel = { ...options, parallelModelIds: models.map(model => 'cfg-' + model) };
const requests: Request[] = [];
const data = (delta: object, finish_reason: string | null = null) =>
  'data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\n';
function tool(response: ServerResponse, model: string, name = 'attempt_completion', args: object = { result: '收据-' + model }) {
  response.end(data({ content: '片段-' + model }) + data({ tool_calls: [{ index: 0, id: 'same_call',
    type: 'function', function: { name, arguments: JSON.stringify(args) } }] }) + data({}, 'tool_calls') + 'data: [DONE]\n\n');
}
function answer(response: ServerResponse) {
  response.end(data({ content: 'finished' }, 'stop') + 'data: [DONE]\n\n');
}
let respond: (response: ServerResponse, model: string) => void = tool;
const server = createServer(async (req, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const request = JSON.parse(Buffer.concat(chunks).toString()) as Request;
  requests.push(request);
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  respond(response, request.model);
});
const drain = () => vi.waitFor(() => expect(host.ctx.chatState.trackedTaskCount()).toBe(0), { timeout: 5000 });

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
  await host.invoke('save_api_configurations', { configs: models.map(model => ({
    id: 'cfg-' + model, name: model, apiKey: '', authMode: 'none', model,
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    apiProtocol: 'openai_chat_completions', modelAdapter: 'general', enabled: true,
    supportsTools: true, isMultimodal: false, isReasoning: false, isEmbedding: false, isReranker: false,
  })) });
}, 60_000);
afterEach(() => {
  requests.length = 0;
  respond = tool;
  vi.restoreAllMocks();
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await host?.dispose();
});

let sequence = 0;
function turn(fresh = false) {
  const n = ++sequence;
  const owner = host.ctx.chatSession;
  const sessionId = 'sess_tool_' + n, messageId = 'msg_tool_' + n, userId = 'msg_user_' + n;
  const question = 'blk_question_' + n, original = 'blk_old_' + n;
  owner.createSession({ id: sessionId, mode: 'chat', persistStatus: 'active', titleLocked: true, createdAt: stamp, updatedAt: stamp });
  if (!fresh) {
    owner.createMessage({ id: userId, sessionId, role: 'user', timestamp: 1, blockIds: [question] });
    owner.createBlockWithConn(db(), { id: question, messageId: userId, type: 'content', status: 'success', content: 'question', blockIndex: 0 });
    const variants: Variant[] = models.map((model, i) => ({ id: 'var_' + model, modelId: model, configId: 'cfg-' + model,
      createdAt: 2 + i, status: 'cancelled', blockIds: [] }));
    variants.unshift({ id: 'var_old', modelId: 'old', createdAt: 1, status: 'success', blockIds: [original] });
    owner.createMessage({ id: messageId, sessionId, role: 'assistant', timestamp: 2, blockIds: [original], variants, activeVariantId: 'var_old' });
    owner.createBlockWithConn(db(), { id: original, messageId, type: 'content', status: 'success', content: 'original', blockIndex: 0 });
  }
  const send = () => host.invoke('chat_v2_send_message', { request: { sessionId, content: 'question',
    userMessageId: userId, assistantMessageId: messageId, options: parallel } }, window);
  const retry = () => host.invoke('chat_v2_retry_message', { sessionId, messageId,
    options: { ...parallel, preserveVariant: true }, expectedFollowingIds: [] }, window);
  const one = () => host.invoke('chat_v2_retry_variant', { sessionId, messageId, variantId: 'var_alpha', options }, window);
  const batch = () => host.invoke('chat_v2_retry_variants', { sessionId, messageId, variantIds: ['var_alpha', 'var_beta'], options }, window);
  const select = (variantId: string) => host.invoke('chat_v2_switch_variant', { sessionId, messageId, variantId }, window);
  const remove = (variantId: string) => host.invoke('chat_v2_delete_variant', { sessionId, messageId, variantId }, window);
  const read = () => owner.getMessage(messageId)!;
  const reopen = async (page = false) => {
    const history = page ? await host.invoke<History>('chat_v2_load_messages_page', { sessionId, limit: 20 }, window)
      : await host.invoke<History>('chat_v2_load_session', { sessionId }, window);
    const message = history.messages.find(m => m.id === messageId)!;
    const blocks = history.blocks.filter(b => b.messageId === messageId);
    const forVersion = (v: Variant) => v.blockIds.map(id => blocks.find(b => b.id === id)!);
    return { message, blocks, forVersion };
  };
  const events = () => host.events.filter(e => e.event === 'chat_v2_session_' + sessionId)
    .map(e => (e.payload as { eventType: string }).eventType).filter(name => name.startsWith('stream_'));
  return { sessionId, messageId, question, original, send, retry, one, batch, select, remove, read, reopen, events };
}

it.each(['single', 'parallel'])('reopens the full UI receipt but replays the bounded %s output by block', async mode => {
  const t = turn(true);
  const source = (model: string) => model + 'x'.repeat(36_000) + '终';
  respond = (res, model) => tool(res, model, 'attempt_completion', { result: source(model) });
  if (mode === 'parallel') await t.send();
  else await host.invoke('chat_v2_send_message', { request: { sessionId: t.sessionId, content: 'question',
    userMessageId: 'user_' + t.messageId, assistantMessageId: t.messageId, options } }, window);
  await drain();

  const { message, blocks, forVersion } = await t.reopen();
  const loader = host.ctx.chatPipeline.createHistoryLoader(resolveExecutionOwnerStore(host.ctx.chatSession));
  const versions = mode === 'parallel' ? message.variants! : [null];
  expect(versions).toHaveLength(mode === 'parallel' ? 2 : 1);
  const paths = new Set<string>();
  for (const version of versions) {
    if (version) await t.select(version.id);
    const model = version?.configId?.slice(4) ?? 'alpha';
    const receipt = (version ? forVersion(version) : blocks).find(block => block.toolName === 'attempt_completion')!;
    expect(receipt.toolOutput).toMatchObject({ result: source(model) });
    const next = host.ctx.chatPipeline.createPipelineContext({ sessionId: t.sessionId, content: 'next' });
    await loader.loadChatHistory(next);
    const variant = await loader.loadVariantChatHistory(t.sessionId, null, false);
    const output = (messages: typeof next.chatHistory) => {
      const tools = messages.filter(m => m.tool_result);
      expect(tools).toHaveLength(1);
      const view = JSON.parse(tools[0]!.content);
      expect(view).toMatchObject({ truncated: true, result: expect.stringContaining(model), spill: { root_id: 'temp' } });
      expect(view.result).not.toContain('终');
      expect(tools[0]!.content.length).toBeLessThanOrEqual(30_000);
      return view;
    };
    const view = output(next.chatHistory);
    expect(output(variant)).toEqual(view);
    paths.add(view.spill.path);
    const read = await host.ctx.agentWorkspaceTools.createWorkspaceFs().execute({ name: 'builtin-workspace_file_read',
      id: 'read', arguments: { root_id: 'temp', path: view.spill.path } },
    { sessionId: t.sessionId, dataDir: host.ctx.app.dataDir, settings: host.ctx.settings });
    expect(read.success).toBe(true);
    expect((read.output as { content: string }).content).toContain(model);
  }
  expect(paths.size).toBe(versions.length);
});

it.each(['send', 'retry', 'one', 'batch'] as const)('keeps each tool in its own version after %s, switch and reopen', async kind => {
  const t = turn(kind === 'send');
  await t[kind]();
  await drain();
  const count = kind === 'one' ? 1 : 2;
  expect(requests).toHaveLength(count);
  const { message, blocks, forVersion } = await t.reopen();
  const completed = message.variants!.filter(v => v.status === 'success' && v.id !== 'var_old');
  expect(completed).toHaveLength(count);
  expect(blocks.filter(b => b.toolName)).toHaveLength(count);
  for (const v of completed) {
    const model = v.configId!.slice(4);
    expect(forVersion(v)).toMatchObject([{ content: '片段-' + model },
      { toolName: 'attempt_completion', status: 'success', toolOutput: { task_completed: true, result: '收据-' + model } }]);
    await t.select(v.id);
    const page = await t.reopen(true);
    expect(page.message.activeVariantId).toBe(v.id);
    expect(page.message.variants!.find(other => other.id === v.id)?.blockIds).toEqual(v.blockIds);
  }
  if (kind !== 'send') expect(message.variants![0]?.blockIds).toEqual([t.original]);
  expect(new Set(message.blockIds).size).toBe(blocks.length);
  await t.remove(completed[0]!.id);
  const remaining = await t.reopen();
  expect(remaining.blocks.filter(b => b.toolName)).toHaveLength(count - 1);
  expect(remaining.message.blockIds).toEqual(message.blockIds.filter(id => !completed[0]!.blockIds.includes(id)));
});

it.each(['removed', 'hidden', 'replaced', 'edited'] as const)('rejects a receipt after its turn was %s', async mutation => {
  const t = turn();
  let before: unknown;
  const row = () => db().get('SELECT * FROM chat_v2_messages WHERE id = ?', [t.messageId]);
  const off = host.ctx.backendEvents.listenWindow(window, 'chat_v2_event_' + t.sessionId, raw => {
    const event = raw as { type: string; phase: string };
    if (event.type !== 'tool_call' || event.phase !== 'end' || before) return;
    if (mutation === 'removed') db().run('DELETE FROM chat_v2_messages WHERE id = ?', [t.messageId]);
    if (mutation === 'hidden') db().run('UPDATE chat_v2_messages SET deleted_at = ? WHERE id = ?', [stamp, t.messageId]);
    if (mutation === 'replaced') db().run("UPDATE chat_v2_messages SET persistent_stable_id = 'new' WHERE id = ?", [t.messageId]);
    if (mutation === 'edited') db().run("UPDATE chat_v2_blocks SET content = 'new question' WHERE id = ?", [t.question]);
    before = { message: row() };
  });
  try { await t.retry(); await drain(); } finally { off(); }
  expect(before).toBeDefined();
  expect(t.events()).toEqual(['stream_start', 'stream_error']);
  if (mutation !== 'edited') expect({ message: row() }).toEqual(before);
  expect(db().all('SELECT id FROM chat_v2_blocks WHERE message_id = ? AND tool_name IS NOT NULL', [t.messageId])).toEqual([]);
});

it('checkpoints a finished tool while the sibling is still streaming and preserves a newer selection', async ({ signal }) => {
  const t = turn();
  let alpha: ServerResponse | undefined;
  let pending: ServerResponse | undefined;
  const responses = new Map<ServerResponse, string>();
  // Start the checkpoint assertion when both requests have reached the provider.
  const ready = new Promise<ServerResponse>((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    respond = (response, model) => {
      responses.set(response, model);
      if (model === 'alpha' && !alpha) alpha = response;
      else if (model === 'beta' && !pending) pending = response;
      else return reject(new Error('Unexpected parallel request: ' + model));
      if (alpha && pending) resolve(alpha);
    };
  });
  const update = vi.spyOn(host.ctx.chatSession, 'updateBlock');
  try {
    const [firstResponse] = await Promise.all([ready, t.retry()]);
    tool(firstResponse, 'alpha');
    await vi.waitFor(() => {
      expect(pending).toBeDefined();
      expect(host.ctx.chatSession.getMessageBlocks(t.messageId).some(b => b.toolName)).toBe(true);
    });
    const snapshot = await t.reopen();
    const [first, second] = snapshot.message.variants!.slice(-2);
    expect(snapshot.forVersion(first!)).toMatchObject([{ toolOutput: { result: '收据-alpha' } }]);
    expect(second!.blockIds).toEqual([]);
    await t.select('var_old');
  } finally {
    respond = tool;
    for (const [response, model] of responses) {
      if (!response.writableEnded && !response.destroyed) tool(response, model);
    }
    await drain();
  }
  expect([...responses.values()].sort()).toEqual(models);
  const history = await t.reopen();
  expect(t.events()).toEqual(['stream_start', 'stream_complete']);
  expect(history.message.activeVariantId).toBe('var_old');
  expect(history.blocks.filter(b => b.toolName)).toHaveLength(2);
  expect(update).not.toHaveBeenCalled();
});

it('replays only the selected receipt on the next request, including a switch back to the original answer', async () => {
  const t = turn();
  await t.retry();
  await drain();
  const [alpha, beta] = t.read().variants!.slice(-2);
  respond = answer;
  for (const [variantId, expected] of [[alpha!.id, 'alpha'], [beta!.id, 'beta'], ['var_old', null]] as const) {
    await t.select(variantId);
    requests.length = 0;
    await host.invoke('chat_v2_send_message', { request: { sessionId: t.sessionId,
      content: 'next question', options: parallel } }, window);
    await drain();
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      const replayed = request.messages.filter(m => m.role === 'tool');
      expect(replayed).toHaveLength(expected ? 1 : 0);
      if (expected) expect(JSON.stringify(replayed)).toContain('收据-' + expected);
    }
  }
});

it('preserves tool order across rounds and replaces only the selected retry receipts', async () => {
  const t = turn();
  respond = (response, model) => {
    if (requests.length === 1) tool(response, model, 'builtin-todo_get', {});
    else tool(response, model);
  };
  await t.one();
  const first = await t.reopen();
  const blocks = first.forVersion(first.message.variants![1]!);
  expect(blocks.map(b => b.toolName ?? b.type)).toEqual(['content', 'builtin-todo_get', 'content', 'attempt_completion']);
  expect(first.message.blockIds).toEqual([t.original, ...blocks.map(b => b.id)]);
  await t.batch();
  const retry = await t.reopen(true);
  expect(retry.blocks.some(b => blocks.some(old => old.id === b.id))).toBe(false);
  expect(retry.blocks.filter(b => b.toolName)).toHaveLength(2);
  expect(retry.message.variants![0]?.blockIds).toEqual([t.original]);
});

it.each(['next tool', 'answer'])('preserves a receipt edited by a peer before the %s', async next => {
  const t = turn();
  let receipt: string | undefined;
  respond = (response, model) => {
    if (requests.length === 1) return tool(response, model, 'builtin-todo_get', {});
    receipt = t.read().variants![1]!.blockIds[0];
    db().run(`UPDATE chat_v2_blocks SET citations_json = '["peer"]', block_index = 77 WHERE id = ?`, [receipt!]);
    if (next === 'next tool') tool(response, model);
    else answer(response);
  };
  await expect(t.one()).rejects.toContain('VALIDATION_ERROR');
  expect(receipt).toBeDefined();
  expect(t.read().variants![1]).toMatchObject({ status: 'error', blockIds: [receipt] });
  expect(db().get('SELECT citations_json, block_index FROM chat_v2_blocks WHERE id = ?', [receipt!]))
    .toEqual({ citations_json: '["peer"]', block_index: 77 });
  expect(t.read().activeVariantId).toBe('var_old');
});

it('retains the receipt after Stop between model rounds without affecting the sibling', async () => {
  const t = turn(true);
  let pending: ServerResponse | undefined;
  respond = (response, model) => {
    if (model === 'beta') tool(response, model);
    else if (requests.filter(r => r.model === model).length === 1) tool(response, model, 'builtin-todo_get', {});
    else pending = response;
  };
  try {
    await t.send();
    await vi.waitFor(() => expect(pending).toBeDefined(), { timeout: 5000 });
    await host.invoke('chat_v2_cancel_variant', { sessionId: t.sessionId, variantId: t.read().variants![0]!.id }, window);
    await drain();
  } finally { pending?.destroy(); }
  const snapshot = await t.reopen();
  const [stopped, done] = snapshot.message.variants!;
  expect(stopped!.status).toBe('cancelled');
  expect(snapshot.forVersion(stopped!)).toMatchObject([{ content: '片段-alpha' }, { toolName: 'builtin-todo_get' }]);
  expect(done!.status).toBe('success');
  expect(snapshot.forVersion(done!)).toMatchObject([{ content: '片段-beta' }, { toolOutput: { result: '收据-beta' } }]);
  expect(t.events()).toEqual(['stream_start', 'stream_complete']);
});

it('keeps receipts recoverable if the final answer transaction rolls back', async () => {
  const t = turn(true);
  db().run(`CREATE TRIGGER reject_final_tool_result BEFORE UPDATE OF variants_json ON chat_v2_messages
    WHEN NEW.id = '${t.messageId}' AND json_extract(NEW.variants_json, '$[0].status') = 'success'
    BEGIN SELECT RAISE(ABORT, 'result denied'); END`);
  await t.send();
  await drain();
  const snapshot = await t.reopen();
  expect(t.events()).toEqual(['stream_start', 'stream_error']);
  expect(snapshot.blocks).toHaveLength(2);
  for (const variant of snapshot.message.variants!) {
    expect(variant.status).toBe('error');
    expect(snapshot.forVersion(variant)).toMatchObject([{ toolOutput: { result: '收据-' + variant.modelId } }]);
  }
});

it('keeps call order for a rejected proxy call and an executor that checkpoints first', async () => {
  const t = turn();
  respond = (response, model) => {
    if (requests.length > 1) return tool(response, model);
    const tool_calls = ['builtin-invoke_tool', 'builtin-todo_get'].map((name, index) => ({
      id: 'tc_' + index, index, type: 'function', function: { name, arguments: '{}' },
    }));
    response.end(data({ tool_calls }) + data({}, 'tool_calls') + 'data: [DONE]\n\n');
  };
  await t.one();
  const history = await t.reopen();
  const saved = history.forVersion(history.message.variants![1]!);
  expect(saved.map(b => b.toolName ?? b.type)).toEqual(['builtin-invoke_tool', 'builtin-todo_get', 'content', 'attempt_completion']);
  const sent = requests[1]!.messages.filter(m => m.role === 'tool').map(m => m.content);
  expect(sent).toHaveLength(2);
  requests.length = 0;
  respond = answer;
  await host.invoke('chat_v2_send_message', { request: { sessionId: t.sessionId, content: 'next', options: parallel } }, window);
  await drain();
  expect(requests).toHaveLength(2);
  for (const request of requests) {
    expect(request.messages.filter(m => m.role === 'tool').map(m => m.content).slice(0, 2)).toEqual(sent);
  }
});

it('does not update a running tool after another writer finishes it', async () => {
  const t = turn();
  const coordinator = host.ctx.agentWorkspace;
  const workspace = coordinator.createWorkspace(t.sessionId, 'test workspace');
  const manager = coordinator.getSleepManager(workspace.id);
  const begin = manager.beginSleep.bind(manager);
  let receipt: string | undefined;
  vi.spyOn(manager, 'beginSleep').mockImplementation(data => {
    receipt = data.blockId!;
    const receiver = begin(data);
    db().run(`UPDATE chat_v2_blocks SET status = 'success', tool_output_json = '{"other":true}', ended_at = 10
      WHERE id = ?`, [receipt]);
    manager.manualWake(data.id, null);
    return receiver;
  });
  respond = (response, model) => {
    if (requests.length === 1) tool(response, model, 'builtin-coordinator_sleep', { workspace_id: workspace.id, timeout_ms: 1500 });
    else answer(response);
  };
  await expect(t.one()).rejects.toContain('VALIDATION_ERROR');
  expect(receipt).toBeDefined();
  expect(host.ctx.chatSession.getBlock(receipt!)).toMatchObject({ status: 'success', toolOutput: { other: true } });
  expect(t.read().variants![1]?.status).toBe('error');
});

it('retains the child and aggregate receipts of each tool pack exactly once', async () => {
  const t = turn();
  const todo = { name: 'builtin-todo_get', args: {} };
  respond = (response, model) => {
    if (requests.filter(r => r.model === model).length === 1) tool(response, model, 'builtin-tool_pack', { tools: [todo, todo] });
    else answer(response);
  };
  await t.batch();
  const history = await t.reopen();
  for (const version of history.message.variants!.slice(-2)) {
    const blocks = history.forVersion(version);
    expect(blocks.map(b => b.toolName ?? b.type)).toEqual(['content', todo.name, todo.name, 'builtin-tool_pack', 'content']);
    const aggregate = blocks[3]!;
    expect(new Set(blocks.slice(1, 3).map(b => b.id))).toEqual(new Set([aggregate.id + '-tool_pack-0', aggregate.id + '-tool_pack-1']));
  }
});

it.each(['canonicalContent', 'contextSnapshot'])('checks the original %s on fresh parallel sends', async field => {
  const t = turn(true);
  let edited = false;
  respond = (response, model) => {
    if (!edited) {
      const value = field === 'canonicalContent' ? [{ type: 'text', text: 'replacement' }] : { userRefs: [{ hash: 'replacement' }] };
      db().run(`UPDATE chat_v2_messages SET meta_json = json_set(meta_json, ?, json(?))
        WHERE session_id = ? AND role = 'user'`, ['$.' + field, JSON.stringify(value), t.sessionId]);
      edited = true;
    }
    tool(response, model);
  };
  await t.send();
  await drain();
  expect(edited).toBe(true);
  expect(t.events()).toEqual(['stream_start', 'stream_error']);
  expect(host.ctx.chatSession.getMessageBlocks(t.messageId)).toEqual([]);
});
