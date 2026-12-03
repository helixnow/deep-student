import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isRetryableLlmError } from '../src/parallel-exec.ts';
import { imagePart, makeEmptyMessage, type LegacyChatMessage } from '../src/microcompact.ts';
import {
  loadStreamIdleConfig, needsExtendedFirstTokenWindow, runStreamWithWatchdog, StreamActivity, StreamTimeoutError,
} from '../src/stream-watchdog.ts';
import { createPipelineHost } from './chat-host.ts';
import { historyStorePort } from './history-store-port.ts';
import { persistenceStorePort } from './persistence-store-port.ts';

afterEach(() => { vi.useRealTimers(); });

function watch(idle = loadStreamIdleConfig(() => null), drains = true) {
  const activity = new StreamActivity();
  const reasoning = vi.fn();
  const hooks = activity.bind({ onReasoningChunk: reasoning });
  const cancelUpstream = vi.fn();
  let signal!: AbortSignal;
  let complete!: (value: string) => void;
  const result = runStreamWithWatchdog({
    start: abandoned => {
      signal = abandoned;
      return new Promise<string>(resolve => {
        complete = resolve;
        if (drains) abandoned.addEventListener('abort', () => resolve('cancelled'), { once: true });
      });
    },
    cancelUpstream, activity, idleLimitMs: idle.idleMs, firstTokenLimitMs: idle.firstTokenMs,
    totalLimitMs: 7_200_000, cancelOnIdle: idle.cancelOnIdle,
  });
  return { hooks, reasoning, cancelUpstream, signal, complete, result };
}

describe('stream watchdog resilience', () => {
  it('keeps a reasoning-only stream alive across several idle windows', async () => {
    vi.useFakeTimers();
    const stream = watch();
    for (const delta of ['first thought', 'second thought', 'third thought']) {
      await vi.advanceTimersByTimeAsync(80_000);
      stream.hooks.onReasoningChunk(delta);
      expect(stream.signal.aborted).toBe(false);
    }
    stream.complete('reasoning complete');
    expect(await stream.result).toMatchObject({ kind: 'completed', outcome: { value: 'reasoning complete' } });
    expect(stream.reasoning.mock.calls.flat()).toEqual(['first thought', 'second thought', 'third thought']);
  });

  it.each<[string, boolean, LegacyChatMessage]>([
    ['reasoning', true, makeEmptyMessage('user', 'Explain')],
    ['multimodal', false, {
      ...makeEmptyMessage('user', 'Explain this frame'),
      multimodal_content: [imagePart('image/png', 'aW1hZ2U=')],
    }],
  ])('waits 120 seconds for the first token of a %s turn', async (_mode, thinking, message) => {
    vi.useFakeTimers();
    const heavy = needsExtendedFirstTokenWindow(thinking, [message], null);
    const stream = watch(loadStreamIdleConfig(() => null, heavy));
    await vi.advanceTimersByTimeAsync(119_999);
    expect(stream.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await stream.result).toEqual({ kind: 'idleTimeout', phase: 'first-token', idleSecs: 120 });
  });

  it('uses the configured timeout for startup and mid-stream idle', async () => {
    vi.useFakeTimers();
    const idle = loadStreamIdleConfig(key => key === 'chat.stream.timeout_ms' ? '30000' : null, true);
    expect(idle).toMatchObject({ idleMs: 30_000, firstTokenMs: 30_000 });
    const stream = watch(idle);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await stream.result).toEqual({ kind: 'idleTimeout', phase: 'first-token', idleSecs: 30 });
  });

  it('refreshes idle on usage, empty chunks, tool starts and argument deltas', async () => {
    vi.useFakeTimers();
    const stream = watch(loadStreamIdleConfig(() => null, true));
    await vi.advanceTimersByTimeAsync(110_000);
    stream.hooks.onUsage({ prompt_tokens: 20 });
    await vi.advanceTimersByTimeAsync(110_000);
    stream.hooks.onContentChunk('');
    await vi.advanceTimersByTimeAsync(110_000);
    stream.hooks.onToolCallStart('call-1', 'example');
    await vi.advanceTimersByTimeAsync(80_000);
    stream.hooks.onToolCallArgsDelta('call-1', '{');
    await vi.advanceTimersByTimeAsync(89_999);
    expect(stream.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await stream.result).toEqual({ kind: 'idleTimeout', phase: 'mid-stream', idleSecs: 90 });
  });

  it('returns a structured timeout even if the abandoned provider never settles', async () => {
    vi.useFakeTimers();
    const stream = watch(undefined, false);
    stream.hooks.onReasoningChunk('partial');
    await vi.advanceTimersByTimeAsync(95_000);
    const result = await stream.result;
    expect(result).toEqual({ kind: 'idleTimeout', phase: 'mid-stream', idleSecs: 90, providerDrained: false });
    if (result.kind !== 'idleTimeout') throw new Error('Expected an idle timeout');
    const error = new StreamTimeoutError(result, true);
    expect(error.code()).toBe('TIMEOUT');
    expect(error.details).toEqual({ phase: 'mid-stream', timeoutSeconds: 90, retryable: true });
    expect(isRetryableLlmError(error)).toBe(false);
    expect(isRetryableLlmError(new StreamTimeoutError({ kind: 'idleTimeout', idleSecs: 90, phase: 'mid-stream' }, true))).toBe(true);
    expect(isRetryableLlmError(new StreamTimeoutError({ kind: 'totalTimeout', totalSecs: 7200 }, false))).toBe(false);
    expect(stream.cancelUpstream).toHaveBeenCalledTimes(1);
    stream.hooks.onReasoningChunk('late');
    expect(stream.reasoning.mock.calls.flat()).toEqual(['partial']);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('preserves partial blocks on a real stalled stream and continues in place', async () => {
  const data = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
  const requests: { messages: { role: string; content: string }[] }[] = [];
  let signalClosed!: () => void;
  const upstreamClosed = new Promise<void>(resolve => { signalClosed = resolve; });
  const server = createServer(async (request, response) => {
    request.setEncoding('utf8');
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    if (requests.length === 1) {
      response.once('close', signalClosed);
      response.write(data({ choices: [{ delta: { reasoning_content: 'partial reasoning' } }] }));
      response.write(data({ choices: [{ delta: { content: 'partial answer<' } }] }));
    } else {
      response.end(data({ choices: [{ delta: { content: 'continued answer' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 3 } }) + 'data: [DONE]\n\n');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let host: Awaited<ReturnType<typeof createPipelineHost>> | undefined;
  try {
    host = await createPipelineHost({ llm: true });
    const { chatSession, chatPipeline, backendEvents, llm, settings } = host.ctx;
    const store = persistenceStorePort();
    Object.assign(chatSession, store, historyStorePort(chatSession, store), {
      getMessageWithConn: (_conn: unknown, id: string) => chatSession.getMessage(id),
      updateMessageWithConn: (conn: { run(sql: string, params: unknown[]): void }, message: { id: string; blockIds: string[]; _meta?: unknown }) => {
        conn.run('UPDATE chat_v2_messages SET block_ids_json=?, meta_json=? WHERE id=?',
          [JSON.stringify(message.blockIds), JSON.stringify(message._meta ?? null), message.id]);
      },
      getToolFacePrefix: () => null,
      advanceToolFacePrefix: () => {},
    });
    await llm.saveApiConfigurations([{ id: 'stall-config', name: 'Stream test', apiKey: '', authMode: 'none',
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, model: 'stream-model',
      apiProtocol: 'openai_chat_completions', modelAdapter: 'general', supportsTools: false,
      enabled: true, isMultimodal: false, isReasoning: true, isEmbedding: false, isReranker: false }]);
    settings.save('chat.stream.timeout_ms', '1');
    const sessionId = 'watchdog-resilience', assistantMessageId = 'msg_watchdog_assistant';
    const timestamp = new Date().toISOString();
    chatSession.createSession({ id: sessionId, mode: 'chat', titleLocked: false, persistStatus: 'active',
      createdAt: timestamp, updatedAt: timestamp });
    const events: unknown[] = [];
    backendEvents.listen(`chat_v2_session_${sessionId}`, event => events.push(event));
    const window = { window: 'main', webview: 'main' } as const;
    const request = { sessionId, content: 'Explain the evidence', userMessageId: 'msg_watchdog_user', assistantMessageId,
      options: { modelId: 'stall-config', enableThinking: true, memoryEnabled: false, webSearchEnabled: false, disableTools: true } };
    await expect(chatPipeline.execute(window, request, new AbortController().signal, null))
      .rejects.toMatchObject({ kind: 'Timeout', details: { phase: 'mid-stream', retryable: true } });
    await upstreamClosed;
    expect(requests).toHaveLength(1);
    const partial = chatSession.getMessageBlocks(assistantMessageId);
    expect(partial.map(block => [block.type, block.content])).toEqual([
      ['thinking', 'partial reasoning'], ['content', 'partial answer<'],
    ]);
    expect(events).toContainEqual(expect.objectContaining({ eventType: 'stream_error',
      payload: { code: 'TIMEOUT', details: { phase: 'mid-stream', retryable: true, timeoutSeconds: expect.any(Number) } } }));

    await expect(chatPipeline.execute(window, { ...request, content: '',
      options: { ...request.options, isContinue: true, skipUserMessageSave: true } }, new AbortController().signal, null))
      .resolves.toBe(assistantMessageId);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.messages).toContainEqual(expect.objectContaining({ role: 'assistant', content: 'partial answer<' }));
    expect(chatSession.getSessionMessages(sessionId).map(message => message.role)).toEqual(['user', 'assistant']);
    expect(chatSession.getMessageBlocks(assistantMessageId).map(block => block.content))
      .toEqual(['partial reasoning', 'partial answer<', 'continued answer']);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await host?.dispose();
  }
}, 45_000);
