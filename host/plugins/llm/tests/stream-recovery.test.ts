import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LlmStreamTerminal, UnifiedModel2StreamInput } from '../api.ts';
import { OpenAIAdapter } from '../../llm-providers/api.ts';
import { createStreamEventsService } from '../src/model2_stream_events.ts';
import { establishModel2, readModel2, type Model2Prepared } from '../src/model2_transport.ts';
import { CooldownTable, keyFingerprint, parseRetryAfterMs, runStreamAttempts } from '../src/routing.ts';
import { defaultFailoverPolicy } from '../src/policy.ts';
import { makeConfig } from './support.ts';

const input: UnifiedModel2StreamInput = {
  context: {}, chatHistory: [], subject: '', enableChainOfThought: false, enableThinking: false,
  taskContext: 'chat_v2', sink: { emit() {} }, streamEvent: 'chat_v2_event_local',
};
const prepared: Model2Prepared = {
  request: { url: 'https://example.invalid', headers: [], body: {}, codex: false, opencodeGo: false },
  adapter: new OpenAIAdapter(), codexRequest: null, requiresExplicitStreamCompletion: true,
};

describe('stream retry budget', () => {
  afterEach(() => { vi.useRealTimers(); });

  it.each([429, 502])('waits until the HTTP date before repeating HTTP %i', async status => {
    vi.useFakeTimers({ now: Date.UTC(2026, 1, 1, 12, 0, 0, 250) });
    const date = new Date(Date.now() + 3000).toUTCString();
    const fetcher = vi.fn<typeof fetch>(async () => new Response('请稍后重试', { status, headers: { 'Retry-After': date } }));
    const onRetry = vi.fn();
    const result = runStreamAttempts({ maxRetries: 1, onRetry }, route =>
      establishModel2(prepared, makeConfig({}), input, route.requestId, { consumePendingCancel: async () => false },
        new AbortController().signal, fetcher, {} as never));
    await vi.advanceTimersByTimeAsync(2749);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(onRetry).toHaveBeenCalledWith(1, 1, 2750, expect.objectContaining({ status, providerRetryAfterMs: 2750 }));
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toMatchObject({ kind: 'error', error: { status } });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    new ReferenceError('missing fetch dependency'), new RangeError('invalid option'),
    new Error('invalid proxy configuration'), new TypeError('invalid endpoint', { cause: { code: 'ERR_INVALID_URL' } }),
    new TypeError('Cannot read properties of undefined'), new TypeError('fetch failed'),
  ])('propagates a local fetch failure without rotating credentials or retrying (%s)', async failure => {
    const primary = makeConfig({ id: 'main', enabled: true, vendorId: 'a' });
    const fetcher = vi.fn<typeof fetch>(async () => { throw failure; });
    const emit = vi.fn(), onRetry = vi.fn();
    const result = runStreamAttempts({ maxRetries: 3, baseDelayMs: 0, onRetry }, async route => {
      const config = await route.select({
        cooldowns: new CooldownTable(), emit, getApiConfigs: async () => [primary],
        getFailoverPolicy: async () => defaultFailoverPolicy(), candidateApiKeysFor: async () => ['first', 'second'],
      }, { task: 'default', scenario: 'ChatMain', userPinned: false, requiredIsMultimodal: false }, primary);
      return establishModel2(prepared, config, input, route.requestId, { consumePendingCancel: async () => false },
        new AbortController().signal, fetcher, {} as never);
    });
    await expect(result).rejects.toBe(failure);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('parses only whole seconds or HTTP dates, including past dates and delays exceeding a timer', () => {
    expect(parseRetryAfterMs(' 42 ')).toBe(42_000);
    expect(parseRetryAfterMs('999999999999999999999999')).toBeGreaterThan(0x7fff_ffff);
    expect(parseRetryAfterMs('Sun, 06 Nov 1994 08:49:37 GMT', Date.UTC(2020, 1))).toBe(0);
    for (const value of [null, '', '1.1', '-2', '+1', '1e2', 'nonsense']) expect(parseRetryAfterMs(value)).toBeUndefined();
  });

  it('shares one limit across key rotation and fallback and cools even the final failed key', async () => {
    vi.useFakeTimers();
    const primary = makeConfig({ id: 'main', vendorId: 'a', enabled: true, apiKey: 'first' });
    const backup = makeConfig({ id: 'backup', vendorId: 'b', enabled: true, apiKey: 'third' });
    const cooldowns = new CooldownTable();
    const emit = vi.fn();
    const seen: string[] = [];
    const result = runStreamAttempts({ maxRetries: 2 }, async route => {
      const config = await route.select({
        cooldowns, emit,
        getApiConfigs: async () => [primary, backup],
        getFailoverPolicy: async () => ({ ...defaultFailoverPolicy(), autoDegradeChat: true, defaultFallbacks: ['backup'] }),
        candidateApiKeysFor: async config => config.id === 'main' ? ['first', 'second'] : ['third', 'fourth'],
      }, { task: 'default', scenario: 'ChatMain', userPinned: false, requiredIsMultimodal: false }, primary);
      expect(JSON.stringify(route)).not.toContain(config.apiKey);
      seen.push(config.apiKey);
      return { kind: 'error', error: { code: 'RATE_LIMIT', status: 429, message: '请求过多', providerRetryAfterMs: 120_000 } };
    });
    await vi.advanceTimersByTimeAsync(500);
    await expect(result).resolves.toMatchObject({ kind: 'error', error: { code: 'RATE_LIMIT' } });
    expect(seen).toEqual(['first', 'second', 'third']);
    expect(emit.mock.calls.map(([, payload]) => payload.kind)).toEqual(['key_rotation', 'model_fallback']);
    expect(cooldowns.isCooling(keyFingerprint('a', 'first'))).toBe(true);
    expect(cooldowns.isCooling(keyFingerprint('a', 'second'))).toBe(true);
    expect(cooldowns.isCooling(keyFingerprint('b', 'third'))).toBe(true);
    expect(cooldowns.isCooling(keyFingerprint('b', 'fourth'))).toBe(false);
  });

  it('never falls back across models after an authentication error, including after rotating a key', async () => {
    vi.useFakeTimers();
    const primary = makeConfig({ id: 'main', vendorId: 'a', enabled: true });
    const backup = makeConfig({ id: 'backup', vendorId: 'b', enabled: true });
    const seen: string[] = [];
    const result = runStreamAttempts({ maxRetries: 5 }, async route => {
      const config = await route.select({
        cooldowns: new CooldownTable(), getApiConfigs: async () => [primary, backup],
        getFailoverPolicy: async () => ({ ...defaultFailoverPolicy(), autoDegradeChat: true, defaultFallbacks: ['backup'] }),
        candidateApiKeysFor: async config => config.id === 'main' ? ['first', 'second'] : ['third'],
      }, { task: 'default', scenario: 'ChatMain', userPinned: false, requiredIsMultimodal: false }, primary);
      seen.push(config.apiKey);
      return { kind: 'error', error: { code: 'AUTH_FAILED', status: 401, message: '认证失败' } };
    });
    await vi.advanceTimersByTimeAsync(500);
    await expect(result).resolves.toMatchObject({ kind: 'error', error: { status: 401 } });
    expect(seen).toEqual(['first', 'second']);
  });

  it('distinguishes malformed provider records from a syntax error thrown by a hook', async () => {
    const events = createStreamEventsService();
    const adapter = new OpenAIAdapter();
    const malformed = new SyntaxError('malformed data');
    const read = () => readModel2(new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'),
      { ...prepared, adapter }, input, 'attempt', { consumePendingCancel: async () => false },
      new AbortController().signal, events.create({
        streamEvent: input.streamEvent, requestId: 'attempt', sink: input.sink, requireTerminalSuccess: true, isCodex: false,
      }));
    vi.spyOn(adapter, 'parseStream').mockImplementationOnce(() => { throw malformed; });
    await expect(read()).resolves.toMatchObject({ error: { code: 'PROVIDER_ERROR', requestId: 'attempt' } });
    events.registerStreamHooks(input.streamEvent, { onContentChunk: () => { throw malformed; } });
    await expect(read()).rejects.toBe(malformed);
  });

  it('caps exponential jitter and never retries a local throw shaped like a provider failure', async () => {
    vi.useFakeTimers();
    const delays: number[] = [];
    const result = runStreamAttempts({ maxRetries: 3, baseDelayMs: 100, maxDelayMs: 250,
      onRetry: (_count, _max, delay) => delays.push(delay) },
    async (): Promise<LlmStreamTerminal> => ({ kind: 'error', error: { code: 'NETWORK', message: '网络异常' } }));
    await vi.advanceTimersByTimeAsync(550);
    await expect(result).resolves.toMatchObject({ kind: 'error' });
    expect(delays).toHaveLength(3);
    [100, 200, 250].forEach((limit, i) => {
      expect(delays[i]).toBeGreaterThanOrEqual(limit / 2);
      expect(delays[i]).toBeLessThanOrEqual(limit);
    });
    const cause = { code: 'NETWORK', message: 'database connection timeout', status: 502 };
    const local = vi.fn(async () => { throw cause; });
    await expect(runStreamAttempts({}, local)).rejects.toBe(cause);
    expect(local).toHaveBeenCalledTimes(1);
  });
});
