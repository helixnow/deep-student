import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAIAdapter, type LlmAdapterService } from '../../llm-providers/api.ts';
import { defaultSingleShotOptions } from '../src/single_shot_stream.ts';
import { createLlmStreamingService } from '../src/streaming_service.ts';
import { makeConfig } from './support.ts';

function complete(fetcher: typeof fetch, prepareRemoteImages: LlmAdapterService['prepareRemoteImages'], cancel?: AbortSignal) {
  const service = createLlmStreamingService({ createAdapter: () => new OpenAIAdapter(), prepareRemoteImages }, fetcher);
  return service.singleShotCompletion(
    makeConfig({ id: 'lifetime', baseUrl: 'https://example.invalid/v1', apiProtocol: 'openai_chat_completions' }),
    { messages: [{ role: 'user', content: 'hello' }] }, null, null, 'build',
    { ...defaultSingleShotOptions('lifetime'), headerTimeoutMs: 100, maxRetries: 1, backoffBaseMs: 10, cancel },
  );
}

function success(): Response {
  return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
}

describe('single-shot attempt lifetime', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('never sends a stale request when its preparation finishes after a successful retry', async () => {
    let resume!: () => void;
    let preparations = 0, sends = 0;
    const completion = complete(async () => { sends++; return success(); }, async body => {
      if (++preparations === 1) await new Promise<void>(resolve => { resume = resolve; });
      return body;
    });

    await vi.advanceTimersByTimeAsync(110);
    expect(await completion).toMatchObject({ attempts: 2, content: 'ok' });
    resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(preparations).toBe(2);
    expect(sends).toBe(1);
  });

  it('aborts the in-flight fetch at the original header deadline including preparation time', async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    const completion = complete(async (_url, init) => {
      signals.push(init?.signal);
      if (signals.length === 1) return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
      return success();
    }, async body => {
      if (signals.length === 0) await new Promise(resolve => setTimeout(resolve, 50));
      return body;
    });

    await vi.advanceTimersByTimeAsync(100);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(await completion).toMatchObject({ attempts: 2, content: 'ok' });
  });

  it('cancels and unlocks a response arriving after cancellation even if the transport ignores abort', async () => {
    const controller = new AbortController();
    let respond!: (response: Response) => void;
    const completion = complete(() => new Promise(resolve => { respond = resolve; }), undefined, controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await expect(completion).rejects.toMatchObject({ message: expect.stringContaining('请求已取消') });

    let cancelled = 0;
    const response = new Response(new ReadableStream({ cancel() { cancelled++; } }));
    respond(response);
    await vi.advanceTimersByTimeAsync(0);
    expect(cancelled).toBe(1);
    expect(response.body?.locked).toBe(false);
  });
});
