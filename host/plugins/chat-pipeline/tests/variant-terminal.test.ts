/** Observe registered commands synchronously from a second SQLite connection.
 * Reading back only after the IPC resolves would miss a premature variant_end. */
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import { BackendEventsSink, ChatV2Emitter, type BackendEvent, type ChatMessage, type MessageBlock,
  type SessionEvent, type Variant } from '../../chat/api.ts';
import { createPipelineHost } from './chat-host.ts';

type History = { messages: ChatMessage[]; blocks: MessageBlock[] };
let host: Awaited<ReturnType<typeof createPipelineHost>>;
let reader: DatabaseHandle;
const window = { window: 'main', webview: 'main' } as const;
const models = ['alpha', 'beta'];
const options = { memoryEnabled: false, enableThinking: false, disableTools: true };
const parallel = { ...options, parallelModelIds: models.map(name => 'cfg-' + name) };
const db = () => host.ctx.chatSession.database.getConnSafe();
const requests: string[] = [];
const data = (content: string, done: boolean) => 'data: ' + JSON.stringify({
  choices: [{ delta: { content }, finish_reason: done ? 'stop' : null }],
  ...(done && { usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }),
}) + '\n\n';
function answer(response: ServerResponse, model: string) {
  response.end(data('答复-' + model, true) + 'data: [DONE]\n\n');
}
let respond = answer;
const server = createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const { model } = JSON.parse(Buffer.concat(chunks).toString()) as { model: string };
  requests.push(model);
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  respond(response, model);
});
const drain = () => vi.waitFor(() => expect(host.ctx.chatState.trackedTaskCount()).toBe(0), { timeout: 5000 });
const unsubscribe: (() => void)[] = [];

beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  host = await createPipelineHost({ llm: true, diagnostics: true, provide: {
    llmUsage: { cacheDebugEnabled: () => false, recordLlmUsageCacheExt: vi.fn(), recordLlmUsageCacheExtWithIdentity: vi.fn() },
  } });
  reader = host.ctx.storage.openFile(db().path, { profile: { readonly: true }, mustExist: true });
  await host.invoke('save_api_configurations', { configs: models.map(model => ({
    id: 'cfg-' + model, name: model, apiKey: '', authMode: 'none', model,
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    apiProtocol: 'openai_chat_completions', modelAdapter: 'general', enabled: true,
    supportsTools: false, isMultimodal: false, isReasoning: false, isEmbedding: false, isReranker: false,
  })) });
}, 60_000);
afterEach(() => {
  for (const off of unsubscribe.splice(0)) off();
  requests.length = 0;
  respond = answer;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  if (reader) host.ctx.storage.close(reader);
  await host?.dispose();
});

let sequence = 0;
function turn(fresh = false) {
  const n = ++sequence, sessionId = 'sess_terminal_' + n, messageId = 'msg_reply_' + n;
  const userMessageId = 'msg_question_' + n, question = 'blk_question_' + n;
  const owner = host.ctx.chatSession;
  const stamp = '2026-11-01T00:00:00Z';
  owner.createSession({ id: sessionId, mode: 'chat', persistStatus: 'active', titleLocked: true, createdAt: stamp, updatedAt: stamp });
  if (!fresh) {
    owner.createMessage({ id: userMessageId, sessionId, role: 'user', timestamp: 1, blockIds: [question] });
    owner.createBlockWithConn(db(), { id: question, messageId: userMessageId, type: 'content', status: 'success',
      content: 'question', blockIndex: 0 });
    const variants = models.map((model, index) => ({ id: 'var_' + model, modelId: model, configId: 'cfg-' + model,
      createdAt: 2 + index, status: 'cancelled', blockIds: [] }));
    owner.createMessage({ id: messageId, sessionId, role: 'assistant', timestamp: 2,
      blockIds: [], variants, activeVariantId: 'var_alpha' });
  }
  const read = () => owner.getMessageWithConn(reader, messageId)!;
  const trace: string[] = [];
  const ends: { event: BackendEvent; saved: Variant; contents: (string | null | undefined)[] }[] = [];
  unsubscribe.push(host.ctx.backendEvents.listenWindow(window, 'chat_v2_event_' + sessionId, value => {
    const event = value as BackendEvent;
    if (event.type === 'content') trace.push(event.phase + ':' + (event.chunk ?? event.variantId));
    if (event.type !== 'variant_end') return;
    const saved = read().variants!.find(v => v.id === event.variantId)!;
    const blocks = owner.getMessageBlocksWithConn(reader, messageId);
    ends.push({ event, saved, contents: saved.blockIds.map(id => blocks.find(b => b.id === id)?.content) });
    trace.push('terminal:' + event.variantId);
  }));
  unsubscribe.push(host.ctx.backendEvents.listenWindow(window, 'chat_v2_session_' + sessionId, value => {
    const type = (value as SessionEvent).eventType;
    if (type.startsWith('stream_')) trace.push(type);
  }));
  const send = () => host.invoke('chat_v2_send_message', { request: { sessionId, content: 'question',
    userMessageId, assistantMessageId: messageId, options: parallel } }, window);
  const retry = () => host.invoke('chat_v2_retry_message', { sessionId, messageId,
    options: { ...parallel, preserveVariant: true }, expectedFollowingIds: [] }, window);
  const one = () => host.invoke('chat_v2_retry_variant', { sessionId, messageId, variantId: 'var_alpha', options }, window);
  const batch = () => host.invoke('chat_v2_retry_variants', { sessionId, messageId, variantIds: ['var_alpha', 'var_beta'], options }, window);
  const stop = (variantId: string) => host.invoke('chat_v2_cancel_variant', { sessionId, variantId }, window);
  async function checkHistory(count: number) {
    expect(ends).toHaveLength(count);
    expect(new Set(ends.map(e => e.event.variantId)).size).toBe(count);
    const full = await host.invoke<History>('chat_v2_load_session', { sessionId }, window);
    const page = await host.invoke<History>('chat_v2_load_messages_page', { sessionId, limit: 20 }, window);
    for (const { event, saved, contents } of ends) {
      expect(saved.status).toBe(event.status);
      expect(saved.error ?? null).toBe(event.error ?? null);
      for (const history of [full, page]) {
        const reply = history.messages.find(m => m.id === messageId)!;
        const version = reply.variants!.find(v => v.id === event.variantId)!;
        expect(version.status).toBe(event.status);
        expect(version.error ?? null).toBe(event.error ?? null);
        expect(version.blockIds).toEqual(saved.blockIds);
        expect(version.blockIds.every(id => reply.blockIds.includes(id))).toBe(true);
        expect(version.blockIds.map(id => history.blocks.find(b => b.id === id)?.content)).toEqual(contents);
      }
    }
    expect(host.ctx.chatState.activeStreamCount()).toBe(0);
  }
  return { sessionId, messageId, read, trace, ends, send, retry, one, batch, stop, checkHistory };
}

async function whileAlphaStreams(t: ReturnType<typeof turn>, kind: 'send' | 'retry' | 'batch', check: () => Promise<void>) {
  let held: ServerResponse | undefined;
  respond = (res, model) => {
    if (model === 'beta') return answer(res, model);
    held = res;
    res.write(data('等待-', false));
  };
  const run = t[kind]();
  try {
    await vi.waitFor(() => {
      expect(t.trace).toContain('chunk:等待-');
      expect(t.trace).toContain('end:' + t.read().variants!.at(-1)!.id);
    }, { timeout: 5000 });
    expect(t.ends).toEqual([]);
    expect(t.trace).not.toContain('stream_complete');
    await check();
  } finally {
    if (held) answer(held, 'alpha');
    await run;
    await drain();
  }
}

it('keeps standalone contexts synchronous and terminal without a reservation', () => {
  const sessionId = 'sess_terminal_standalone';
  const emitter = ChatV2Emitter.withSinkAndBatching(new BackendEventsSink(host.ctx.backendEvents), sessionId, false);
  const ctx = host.ctx.chatSession.createVariantExecutionContext('var_solo', 'solo', 'msg_solo', {}, emitter,
    new AbortController().signal);
  const events = () => host.events.filter(e => e.event === 'chat_v2_event_' + sessionId).map(e => e.payload);
  ctx.complete();
  expect(events()).toMatchObject([{ type: 'variant_end', variantId: 'var_solo', status: 'success' }]);
  ctx.cancel();
  ctx.fail('too late');
  expect(ctx.status()).toBe('success');
  expect(events()).toHaveLength(1);
  emitter.dispose();
});

it.each(['send', 'retry', 'batch'] as const)('streams while waiting and publishes in completion order for %s', async kind => {
  const t = turn(kind === 'send');
  await whileAlphaStreams(t, kind, async () => {
    await expect(t.batch()).rejects.toContain('while session is streaming');
  });
  expect(requests.sort()).toEqual(models);
  const [alpha, beta] = t.read().variants!.slice(-2);
  expect(t.ends.map(e => e.event.variantId)).toEqual([beta!.id, alpha!.id]);
  expect(t.ends.map(e => e.event.status)).toEqual(['success', 'success']);
  expect(t.ends.map(e => e.event.usage?.totalTokens)).toEqual([5, 5]);
  expect(t.ends.map(e => e.contents)).toEqual([['答复-beta'], ['等待-答复-alpha']]);
  if (kind === 'batch') expect(t.read().activeVariantId).toBe(beta!.id);
  else expect(t.trace.at(-1)).toBe('stream_complete');
  await t.checkHistory(2);
});

it.each(['alpha', 'beta'])('retains the committed batch sibling when %s cannot save its text', async denied => {
  const t = turn();
  db().run(`CREATE TRIGGER deny_text_${sequence} BEFORE INSERT ON chat_v2_blocks
    WHEN NEW.message_id = '${t.messageId}' AND NEW.content = '答复-${denied}' BEGIN SELECT RAISE(IGNORE); END`);
  await expect(t.batch()).rejects.toContain('Could not save the reply content');
  const other = denied === 'alpha' ? 'beta' : 'alpha';
  expect(t.ends.find(e => e.event.variantId === 'var_' + denied)).toMatchObject({
    event: { status: 'error', error: expect.stringContaining('Could not save the reply content') }, contents: [],
  });
  expect(t.ends.find(e => e.event.variantId === 'var_' + other)).toMatchObject({
    event: { status: 'success' }, contents: ['答复-' + other],
  });
  expect(t.read().activeVariantId).toBe('var_' + other);
  await t.checkHistory(2);
});

it('waits for SQLite COMMIT even after the text and version statements both succeeded', async () => {
  const t = turn();
  db().exec(`CREATE TABLE terminal_deferred (id TEXT REFERENCES chat_v2_messages(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER deferred_failure AFTER INSERT ON chat_v2_blocks
    WHEN NEW.message_id = '${t.messageId}' AND NEW.content = '答复-beta'
    BEGIN INSERT INTO terminal_deferred(id) VALUES('missing_message'); END`);
  await expect(t.batch()).rejects.toContain('FOREIGN KEY constraint failed');
  expect(t.read().variants!.map(v => v.status)).toEqual(['success', 'error']);
  expect(t.ends.find(e => e.event.variantId === 'var_alpha')?.contents).toEqual(['答复-alpha']);
  expect(t.ends.find(e => e.event.variantId === 'var_beta')?.contents).toEqual([]);
  await t.checkHistory(2);
});

it.each(['send', 'retry'] as const)('publishes one error per rolled-back %s before stream_error', async kind => {
  const t = turn(kind === 'send');
  db().run(`CREATE TRIGGER deny_text_${sequence} BEFORE INSERT ON chat_v2_blocks
    WHEN NEW.message_id = '${t.messageId}' AND NEW.content = '答复-beta' BEGIN SELECT RAISE(ABORT, 'second block denied'); END`);
  await t[kind]();
  await drain();
  expect(t.trace.filter(e => e.startsWith('stream_'))).toEqual(['stream_start', 'stream_error']);
  expect(t.trace.at(-1)).toBe('stream_error');
  expect(t.ends.map(e => e.event.status)).toEqual(['error', 'error']);
  for (const end of t.ends) expect(end.event.error).toContain('second block denied');
  expect(host.ctx.chatSession.getMessageBlocks(t.messageId)).toEqual([]);
  await t.checkHistory(2);
});

it('allows another retry after a silently ignored update without a stale success or duplicate end', async () => {
  const t = turn();
  db().run(`CREATE TRIGGER deny_update_${sequence} BEFORE UPDATE OF variants_json ON chat_v2_messages
    WHEN NEW.id = '${t.messageId}' AND json_extract(NEW.variants_json, '$[0].status') = 'success'
    AND NEW.active_variant_id = 'var_alpha' BEGIN SELECT RAISE(IGNORE); END`);
  await expect(t.one()).rejects.toBeDefined();
  expect(t.ends.map(e => e.event.status)).toEqual(['error']);
  await t.checkHistory(1);
  db().run(`DROP TRIGGER deny_update_${sequence}`);
  t.ends.length = 0;
  await t.one();
  expect(t.ends.map(e => e.event.status)).toEqual(['success']);
  expect(t.ends[0]?.contents).toEqual(['答复-alpha']);
  await t.checkHistory(1);
});

it('preserves a stopped branch and its partial text without cancelling the successful sibling', async () => {
  const t = turn(true);
  let held: ServerResponse | undefined;
  respond = (res, model) => {
    if (model === 'beta') return answer(res, model);
    held = res;
    res.write(data('保留部分', false));
  };
  try {
    await t.send();
    await vi.waitFor(() => expect(t.trace).toContain('chunk:保留部分'), { timeout: 5000 });
    await t.stop(t.read().variants![0]!.id);
    await drain();
  } finally { held?.destroy(); }
  expect(t.trace.at(-1)).toBe('stream_complete');
  expect(t.ends.find(e => e.event.status === 'cancelled')?.contents).toEqual(['保留部分']);
  expect(t.ends.find(e => e.event.status === 'success')?.contents).toEqual(['答复-beta']);
  await t.checkHistory(2);
});

it.each(['send', 'batch'] as const)('honours Stop after a model finishes while its %s is still pending', async kind => {
  const t = turn(kind === 'send');
  await whileAlphaStreams(t, kind, async () => {
    await t.stop(t.read().variants![1]!.id);
  });
  expect(t.ends.map(e => [e.event.status, e.contents])).toEqual([
    ['cancelled', ['答复-beta']], ['success', ['等待-答复-alpha']],
  ]);
  expect(t.read().activeVariantId).toBe(t.read().variants![0]!.id);
  await t.checkHistory(2);
});

it('keeps each batch write error with its own model', async () => {
  const t = turn();
  for (const model of models) {
    db().run(`CREATE TRIGGER refuse_${model}_${sequence} BEFORE INSERT ON chat_v2_blocks
      WHEN NEW.message_id = '${t.messageId}' AND NEW.content = '答复-${model}'
      BEGIN SELECT RAISE(ABORT, '${model} blocked'); END`);
  }
  await expect(t.batch()).rejects.toContain('alpha blocked');
  for (const model of models) {
    expect(t.ends.find(e => e.event.variantId === 'var_' + model)?.event).toMatchObject({
      status: 'error', error: expect.stringContaining(model + ' blocked'),
    });
  }
  await t.checkHistory(2);
});
