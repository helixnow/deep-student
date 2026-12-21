/** WP-025: registered L04 send → L03 execute/compiler → L02/L01 HTTP → L04 WithConn.
 * No replacement command, pipeline, compiler or repository. Only the remote provider is scripted.
 * Source: send_message.rs:462–710; pipeline.rs:705–1057,1062–1217.
 */
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createPipelineHost } from './chat-host.ts';

let host: Awaited<ReturnType<typeof createPipelineHost>>;
let respond: (response: ServerResponse) => void;
const requests: { model: string; stream: boolean; messages: { role: string; content: string }[]; tools?: unknown }[] = [];
const earlyUsers: (string | null | undefined)[][] = [];
let currentUserId = '';
const server = createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  requests.push(JSON.parse(Buffer.concat(chunks).toString()));
  earlyUsers.push(host.ctx.chatSession.getMessageBlocks(currentUserId).map(block => block.content));
  respond(response);
});
const data = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const window = { window: 'main', webview: 'main' } as const;
const content = '请回答：单轮真实发送\n保留中文与换行';

beforeAll(async () => {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  // Real F4 backgroundTasks is required by L04's production send registration.
  host = await createPipelineHost({ llm: true, diagnostics: true, provide: {
    llmUsage: { cacheDebugEnabled: () => false, recordLlmUsageCacheExt: vi.fn(), recordLlmUsageCacheExtWithIdentity: vi.fn() },
  } });
  await host.invoke('save_api_configurations', { configs: [{ id: 'wp025-config', name: 'WP025',
    apiKey: '', authMode: 'none', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    model: 'wp025-model', apiProtocol: 'openai_chat_completions', modelAdapter: 'general',
    enabled: true, supportsTools: true, isMultimodal: false, isReasoning: false, isEmbedding: false, isReranker: false }] });
}, 60_000);
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  await host?.dispose();
});

it.each(['success', 'http-error', 'cancel'] as const)('WP-025 registered send single round: %s', async outcome => {
  const sessionId = `sess_wp025_${outcome}`, userId = `user_wp025_${outcome}`, assistantId = `msg_wp025_${outcome}`;
  host.ctx.chatSession.createSession({ id: sessionId, mode: 'chat', titleLocked: true, persistStatus: 'active',
    createdAt: '2026-11-06T00:00:00Z', updatedAt: '2026-11-06T00:00:00Z' });
  requests.length = 0; earlyUsers.length = 0; host.events.length = 0; currentUserId = userId;
  const owner = host.ctx.chatSession;
  // Passive spies retain each real method and expose the D1 transaction identity.
  const messages = vi.spyOn(owner, 'createMessageWithConn');
  const blocks = vi.spyOn(owner, 'createBlockWithConn');
  const sidecars = vi.spyOn(owner, 'updateBlockReplayWithConn');
  const stream = vi.spyOn(host.ctx.llmModel2Streaming, 'callUnifiedModel2Stream');
  const hooks = vi.spyOn(host.ctx.llmStreamEvents, 'registerStreamHooks');
  let closed!: () => void;
  const transportClosed = new Promise<void>(resolve => { closed = resolve; });
  let writableEnded: boolean | undefined;
  respond = response => {
    response.on('close', () => { writableEnded = response.writableEnded; closed(); });
    if (outcome === 'http-error') {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'WP025 business rejection', type: 'invalid_request_error' } }));
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    if (outcome === 'cancel') {
      response.write(data({ choices: [{ delta: { content: 'partial before cancel' } }] }));
      return; // The real cancellation must close this still-open HTTP stream.
    }
    response.end(data({ choices: [{ delta: { content: '单轮回答' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 } }) + 'data: [DONE]\n\n');
  };
  type Terminal = { eventType: string; messageId: string; error?: string; streamGeneration?: number };
  const terminalPayloads: Terminal[] = [];
  const persistedAtTerminal: { roles: string[]; user: (string | null | undefined)[]; assistant: (string | null | undefined)[] }[] = [];
  let finish!: () => void;
  const terminal = new Promise<void>(resolve => { finish = resolve; });
  const offSession = host.ctx.backendEvents.listenWindow(window, `chat_v2_session_${sessionId}`, raw => {
    const event = raw as Terminal;
    if (!['stream_complete', 'stream_error', 'stream_cancelled'].includes(event.eventType)) return;
    terminalPayloads.push(event);
    // Public reads use the primary connection: only committed transaction data is visible here.
    persistedAtTerminal.push({ roles: owner.getSessionMessages(sessionId).map(message => message.role),
      user: owner.getMessageBlocks(userId).map(block => block.content),
      assistant: owner.getMessageBlocks(assistantId).map(block => block.content) });
    finish();
  });
  let finishCancel!: (result: unknown) => void;
  const cancelCommand = new Promise<unknown>(resolve => { finishCancel = resolve; });
  let cancelRequested = false;
  const offBlock = host.ctx.backendEvents.listenWindow(window, `chat_v2_event_${sessionId}`, raw => {
    const event = raw as { type: string; phase: string };
    if (outcome === 'cancel' && event.type === 'content' && event.phase === 'chunk' && !cancelRequested) {
      cancelRequested = true;
      finishCancel(host.invoke('chat_v2_cancel_stream', { sessionId, messageId: assistantId }));
    }
  });
  try {
    // send returns admission ID, not the asynchronous provider result.
    await expect(host.invoke('chat_v2_send_message', { request: { sessionId, content,
      userMessageId: userId, assistantMessageId: assistantId,
      options: { modelId: 'wp025-config', disableTools: true, enableThinking: false,
        memoryEnabled: false, ragEnabled: false, webSearchEnabled: false, autoMemoryExtraction: false } } }, window))
      .resolves.toBe(assistantId);
    const generation = host.ctx.chatState.registrationGeneration(sessionId);
    expect(generation).not.toBeNull();
    if (outcome === 'cancel') await expect(cancelCommand).resolves.toBeNull();
    await terminal;
    await transportClosed;
    // Terminal alone precedes the L04 StreamGuard/task finally: wait for the actual owner barrier.
    await vi.waitFor(() => expect(host.ctx.chatState.trackedTaskCount()).toBe(0));
    expect(await host.invoke('chat_v2_has_active_stream', { sessionId })).toBe(false);
    expect(requests).toHaveLength(1);
    expect(earlyUsers).toEqual([[content]]);
    expect(requests[0]).toMatchObject({ model: 'wp025-model', stream: true });
    expect(requests[0]).not.toHaveProperty('tools');
    expect(requests[0]!.messages.map(message => message.role)).toEqual(['system', 'user']);
    const compiled = requests[0]!.messages[1]!.content;
    expect(compiled).toContain(`<user_query>\n${content}\n</user_query>`);
    expect(compiled).toContain('<injected_context>');
    expect(compiled).toContain('<runtime_facts>');
    expect(requests[0]!.messages[0]!.content).not.toContain('<runtime_facts>');
    expect(stream).toHaveBeenCalledTimes(1);
    expect(stream.mock.calls[0]![0]).toMatchObject({ disableTools: true, modelOverrideId: 'wp025-config' });
    const userBlocks = owner.getMessageBlocks(userId);
    expect(userBlocks).toHaveLength(1);
    const replay = owner.getBlockReplayMapWithConn(owner.database.getConnSafe(), userId);
    expect(replay.get(userBlocks[0]!.id)?.llmContent).toBe(compiled);
    expect(owner.getMessage(assistantId)?._meta?.executionSnapshot).toMatchObject({
      resolvedModelId: 'wp025-config', resolvedModelIsMultimodal: false, executionRoute: 'text_model_direct',
    });
    const finalTx = messages.mock.calls.find(([, message]) => message.id === assistantId)![0];
    expect(finalTx).not.toBe(owner.database.getConnSafe());
    expect(messages.mock.calls.some(([conn, message]) => conn === finalTx && message.id === userId)).toBe(true);
    expect(blocks.mock.calls.some(([conn, block]) => conn === finalTx && block.messageId === userId)).toBe(true);
    expect(sidecars.mock.calls.some(([conn, id]) => conn === finalTx && id === userBlocks[0]!.id)).toBe(true);
    const expectedContent = outcome === 'success' ? ['单轮回答'] : outcome === 'cancel' ? ['partial before cancel'] : [];
    expect(persistedAtTerminal).toEqual([{ roles: ['user', 'assistant'], user: [content], assistant: expectedContent }]);
    const terminalType = outcome === 'success' ? 'stream_complete' : outcome === 'cancel' ? 'stream_cancelled' : 'stream_error';
    expect(terminalPayloads).toHaveLength(1);
    expect(terminalPayloads[0]).toMatchObject({ eventType: terminalType, messageId: assistantId, streamGeneration: Number(generation) });
    if (outcome === 'http-error') expect(terminalPayloads[0]!.error).toContain('WP025 business rejection');
    if (outcome === 'success') expect(owner.getMessage(assistantId)?._meta?.usage)
      .toMatchObject({ promptTokens: 11, completionTokens: 3, totalTokens: 14 });
    for (const block of owner.getMessageBlocks(assistantId)) {
      expect(block).toMatchObject({ type: 'content', status: 'success' });
      expect(blocks.mock.calls.some(([conn, saved]) => conn === finalTx && saved.id === block.id)).toBe(true);
    }
    const streamEvent = stream.mock.calls[0]![0].streamEvent;
    const hookOwner = hooks.mock.calls.find(([key]) => key === streamEvent)![1];
    expect(host.ctx.llmStreamEvents.unregisterStreamHooksIfOwner(streamEvent, hookOwner)).toBe(false);
    expect(await host.ctx.llm.consumePendingCancel(streamEvent)).toBe(false);
    if (outcome === 'cancel') {
      expect(writableEnded).toBe(false);
      const labels = host.events.map(event => {
        const payload = event.payload as { eventType?: string; type?: string; phase?: string };
        return [event.event.replace(streamEvent, 'scoped'), payload.eventType ?? `${payload.type}:${payload.phase}`];
      });
      expect(labels).toEqual([
        ['chat_v2_request_audit', 'undefined:undefined'],
        [`chat_v2_session_${sessionId}`, 'stream_start'],
        [`chat_v2_event_${sessionId}`, 'skill_injection_audit:end'],
        ['chat_v2_llm_request_body', 'undefined:undefined'],
        ['scoped_start', 'undefined:undefined'], ['scoped_id', 'undefined:undefined'],
        [`chat_v2_event_${sessionId}`, 'content:start'],
        [`chat_v2_event_${sessionId}`, 'content:chunk'],
        [`chat_v2_session_${sessionId}`, 'stream_cancelled'],
      ]);
      // Provider settled, transport closed and tracked task drained: no pending loser can emit later.
      expect(host.events.at(-1)?.event).toBe(`chat_v2_session_${sessionId}`);
    }
  } finally { offBlock(); offSession(); }
});

it.each(['stop-both', 'stop-one', 'both-failed', 'setup-failed'] as const)(
  'registered parallel send reports the actual outcome and releases child streams: %s', async outcome => {
    const sessionId = `sess_parallel_${outcome}`, assistantId = `msg_parallel_${outcome}`;
    const owner = host.ctx.chatSession;
    owner.createSession({ id: sessionId, mode: 'chat', titleLocked: true, persistStatus: 'active',
      createdAt: '2026-11-06T00:00:00Z', updatedAt: '2026-11-06T00:00:00Z' });
    currentUserId = `user_parallel_${outcome}`;
    const hooks = vi.spyOn(host.ctx.llmStreamEvents, 'registerStreamHooks');
    host.events.length = 0;
    const streams: ServerResponse[] = [];
    respond = response => {
      if (outcome === 'both-failed') {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'parallel rejection' } }));
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      streams.push(response);
      response.write(data({ choices: [{ delta: { content: `片段 ${streams.length}` } }] }));
    };
    const chunks: string[] = [];
    const off = host.ctx.backendEvents.listenWindow(window, `chat_v2_event_${sessionId}`, raw => {
      const event = raw as { type: string; phase: string; variantId: string };
      if (event.type === 'content' && event.phase === 'chunk') chunks.push(event.variantId);
    });
    try {
      const parallelModelIds = ['wp025-config', outcome === 'setup-failed' ? 'cfg-missing' : 'wp025-config'];
      await host.invoke('chat_v2_send_message', { request: { sessionId, content, userMessageId: currentUserId,
        assistantMessageId: assistantId, options: { parallelModelIds, strictModelId: true, disableTools: true,
          enableThinking: false, memoryEnabled: false, autoMemoryExtraction: false } } }, window);
      if (outcome === 'stop-both' || outcome === 'stop-one') {
        await vi.waitFor(() => expect(chunks.length === 2 || host.ctx.chatState.trackedTaskCount() === 0).toBe(true), { timeout: 5000 });
        expect(chunks, JSON.stringify(owner.getMessage(assistantId)?.variants?.map(v => v.error))).toHaveLength(2);
        if (outcome === 'stop-both') {
          await host.invoke('chat_v2_cancel_stream', { sessionId, messageId: assistantId });
        } else {
          await host.invoke('chat_v2_cancel_variant', { sessionId, variantId: chunks[0] });
          for (const response of streams) {
            response.end(data({ choices: [{ delta: { content: ' finished' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n');
          }
        }
      }
      await vi.waitFor(() => expect(host.ctx.chatState.trackedTaskCount()).toBe(0), { timeout: 5000 });
      if (outcome === 'stop-both') {
        // A transport can still hold the callbacks even after they are unregistered.
        expect(hooks.mock.calls).toHaveLength(2);
        for (const [, stale] of hooks.mock.calls) {
          stale.onContentChunk?.('late text');
          stale.onComplete?.('late text', null);
        }
      }
      const events = host.events.filter(e => e.event === `chat_v2_session_${sessionId}` || e.event === `chat_v2_event_${sessionId}`)
        .map(e => e.payload as { eventType?: string; type?: string });
      const terminal = outcome === 'stop-both' ? 'stream_cancelled' : outcome === 'stop-one' ? 'stream_complete' : 'stream_error';
      expect(events.filter(e => e.eventType).map(e => e.eventType)).toEqual(['stream_start', terminal]);
      expect(events.at(-1)?.eventType).toBe(terminal);
      expect(host.ctx.chatState.activeStreamCount()).toBe(0);
      if (outcome === 'setup-failed') return;
      expect(events.filter(e => e.type === 'variant_end')).toHaveLength(2);
      const versions = owner.getMessage(assistantId)!.variants!;
      const statuses = outcome === 'stop-both' ? ['cancelled', 'cancelled']
        : outcome === 'stop-one' ? ['cancelled', 'success'] : ['error', 'error'];
      expect(versions.map(v => v.status).sort()).toEqual(statuses);
      if (outcome !== 'both-failed') {
        const saved = owner.getMessageBlocks(assistantId);
        expect(saved).toHaveLength(2);
        expect(saved.every(block => block.status === 'success')).toBe(true);
        const stopped = versions.find(v => v.id === chunks[0])!;
        expect(saved.find(block => stopped.blockIds.includes(block.id))?.content).toMatch(/^片段 [12]$/);
      }
    } finally {
      off();
      for (const response of streams) response.destroy();
    }
  });

it('cancels both parallel variants while they wait for a tool response', async () => {
  const { default: skills } = await import('../../agent-skills/index.ts');
  const { default: orchestration } = await import('../../agent-orchestration/index.ts');
  const { default: media } = await import('../../media/index.ts');
  await host.install(skills, orchestration, media);
  const sessionId = 'sess_parallel_tools', assistantId = 'msg_parallel_tools';
  const owner = host.ctx.chatSession;
  owner.createSession({ id: sessionId, mode: 'chat', titleLocked: true, persistStatus: 'active',
    createdAt: '2026-11-06T00:00:00Z', updatedAt: '2026-11-06T00:00:00Z' });
  currentUserId = 'user_parallel_tools';
  let calls = 0;
  respond = response => {
    const id = `ask_${++calls}`;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(data({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function',
      function: { name: 'builtin-ask_user', arguments: JSON.stringify({ question: '选哪项？', options: ['甲', '乙'] }) } }] } }] })
      + data({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }) + 'data: [DONE]\n\n');
  };
  const events: { type?: string; phase?: string; eventType?: string }[] = [];
  for (const channel of ['event', 'session']) {
    host.ctx.backendEvents.listenWindow(window, `chat_v2_${channel}_${sessionId}`, raw => events.push(raw as typeof events[number]));
  }
  await host.invoke('chat_v2_send_message', { request: { sessionId, content, userMessageId: currentUserId,
    assistantMessageId: assistantId, options: { parallelModelIds: ['wp025-config', 'wp025-config'], enableThinking: false,
      memoryEnabled: false, mcpToolSchemas: [{ name: 'builtin-ask_user', description: 'ask for a choice',
        inputSchema: { type: 'object', properties: { question: { type: 'string' }, options: { type: 'array' } },
          required: ['question'] } }] } } }, window);
  try {
    await vi.waitFor(() => expect(events.filter(e => e.type === 'tool_call' && e.phase === 'start')).toHaveLength(2),
      { timeout: 5000 });
  } finally {
    if (host.ctx.chatState.hasActiveStream(sessionId)) await host.invoke('chat_v2_cancel_stream', { sessionId, messageId: assistantId });
  }
  await vi.waitFor(() => expect(host.ctx.chatState.trackedTaskCount()).toBe(0), { timeout: 5000 });
  expect(calls).toBe(2);
  expect(events.filter(e => e.type === 'variant_end')).toHaveLength(2);
  expect(events.at(-1)?.eventType).toBe('stream_cancelled');
  expect(owner.getMessage(assistantId)?.variants?.map(v => v.status)).toEqual(['cancelled', 'cancelled']);
  expect(host.ctx.chatState.activeStreamCount()).toBe(0);
});

it('keeps a disconnected long turn and lets the user stop a new sibling during parallel regeneration', async () => {
  const sessionId = 'sess_parallel_regenerate', assistantId = 'msg_parallel_regenerate';
  const owner = host.ctx.chatSession;
  owner.createSession({ id: sessionId, mode: 'chat', titleLocked: true, persistStatus: 'active',
    createdAt: '2026-11-06T00:00:00Z', updatedAt: '2026-11-06T00:00:00Z' });
  owner.database.getConnSafe().transaction(tx => {
    for (let i = 0; i < 160; i++) {
      const id = `msg_history_${i}`, blockId = `blk_history_${i}`;
      owner.createMessageWithConn(tx, { id, sessionId, role: i % 2 === 0 ? 'user' : 'assistant',
        timestamp: i + 1, blockIds: [blockId] });
      owner.createBlockWithConn(tx, { id: blockId, messageId: id, type: 'content', status: 'success',
        content: `历史消息 ${i}`, blockIndex: 0 });
    }
  });
  currentUserId = 'user_parallel_regenerate';
  const streams: ServerResponse[] = [];
  const partial = '连接中断前的正文 Partial reply<';
  respond = response => {
    streams.push(response);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(data({ choices: [{ delta: { content: streams.length === 1 ? partial : '新回答' } }] }));
  };
  const options = { modelId: 'wp025-config', enableThinking: false, disableTools: true, memoryEnabled: false };
  const chunks: string[] = [];
  const off = host.ctx.backendEvents.listenWindow(window, `chat_v2_event_${sessionId}`, raw => {
    const event = raw as { type: string; phase: string; variantId?: string };
    if (event.type !== 'content' || event.phase !== 'chunk') return;
    if (event.variantId) chunks.push(event.variantId);
    else streams[0]?.destroy(); // connection loss without finish_reason or [DONE]
  });
  const drain = () => vi.waitFor(() => expect(host.ctx.chatState.trackedTaskCount()).toBe(0), { timeout: 5000 });
  try {
    await host.invoke('chat_v2_send_message', { request: { sessionId, content, userMessageId: currentUserId,
      assistantMessageId: assistantId, options } }, window);
    await drain();
    expect(streams).toHaveLength(1);
    expect(owner.getMessage(assistantId)?._meta?.terminalError).toBeTruthy();
    expect(owner.getMessageBlocks(assistantId).map(block => block.content)).toEqual([partial]);
    const retry = await host.invoke<{ new_variant_id: string }>('chat_v2_retry_message', { sessionId, messageId: assistantId,
      options: { ...options, preserveVariant: true, parallelModelIds: ['wp025-config', 'wp025-config'] } }, window);
    await vi.waitFor(() => expect(chunks).toHaveLength(2), { timeout: 5000 });
    const sibling = chunks.find(id => id !== retry.new_variant_id)!;
    await host.invoke('chat_v2_cancel_variant', { sessionId, variantId: sibling });
    for (const response of streams.slice(1)) {
      response.end(data({ choices: [{ delta: { content: ' complete' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n');
    }
    await drain();
    const loaded = await host.invoke<{ messages: ReturnType<typeof owner.getSessionMessages>;
      blocks: ReturnType<typeof owner.getMessageBlocks> }>('chat_v2_load_session', { sessionId, tailLimit: 50 }, window);
    const versions = loaded.messages.at(-1)!.variants!;
    expect(versions.map(v => v.status)).toEqual(['error', 'success', 'cancelled']);
    expect(versions[2]!.id).toBe(sibling);
    expect(loaded.blocks.find(block => block.id === versions[0]!.blockIds[0])?.content).toBe(partial);
    const page = await host.invoke<typeof loaded>('chat_v2_load_messages_page', { sessionId, offset: 112, limit: 50 }, window);
    expect(page.messages.find(m => m.id === assistantId)?.variants).toEqual(versions);
    expect(versions[1]?.meta).not.toHaveProperty('roundTimings');
    expect(owner.database.getConnSafe().pluck<number>(
      "SELECT json_array_length(variants_json, '$[1].meta.roundTimings') FROM chat_v2_messages WHERE id = ?1",
      [assistantId])).toBe(1);
    expect(owner.getSessionMessages(sessionId)).toHaveLength(162);
  } finally {
    off();
    if (host.ctx.chatState.hasActiveStream(sessionId)) await host.invoke('chat_v2_cancel_stream', { sessionId, messageId: assistantId });
    for (const response of streams) response.destroy();
    await drain();
  }
});
