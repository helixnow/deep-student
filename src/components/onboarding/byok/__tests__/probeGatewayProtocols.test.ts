import { afterEach, describe, expect, it, vi } from 'vitest';

const { invokeMock, tauriFetchMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  tauriFetchMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

vi.mock('@tauri-apps/plugin-http', () => ({
  fetch: tauriFetchMock,
}));

import { ByokProbeError, probeGatewayProtocols } from '../endpointProber';

function statusResponse(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('probeGatewayProtocols', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('probes /chat/completions, /responses, and /messages with zero-token empty payloads and distinguishes 400/422/401/200 from 404/405/501', async () => {
    const recorded: Array<{ url: string; method?: string; body?: BodyInit | null; headers?: Record<string, string> }> = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      recorded.push({
        url,
        method: init?.method,
        body: init?.body,
        headers: init?.headers as Record<string, string>,
      });
      if (url.endsWith('/chat/completions')) {
        return statusResponse(400, { error: 'missing model' });
      }
      if (url.endsWith('/responses')) {
        return statusResponse(422, { error: 'input is required' });
      }
      if (url.endsWith('/messages')) {
        return statusResponse(404, { error: 'not found' });
      }
      return statusResponse(404);
    }) as unknown as typeof fetch;

    const result = await probeGatewayProtocols('https://relay.example.com/v1/chat/completions/', 'sk-test-key', {
      fetcher,
    });

    expect(recorded).toHaveLength(3);
    expect(recorded.map((item) => item.url)).toEqual([
      'https://relay.example.com/v1/chat/completions',
      'https://relay.example.com/v1/responses',
      'https://relay.example.com/v1/messages',
    ]);
    for (const call of recorded) {
      expect(call.method).toBe('POST');
      expect(call.body).toBe('{}');
    }
    expect(recorded[0]?.headers?.Authorization).toBe('Bearer sk-test-key');
    expect(recorded[2]?.headers?.['anthropic-version']).toBe('2023-06-01');
    expect(recorded[2]?.headers?.['x-api-key']).toBe('sk-test-key');

    expect(result.supportsOpenAIChatCompletions).toBe(true);
    expect(result.supportsOpenAIResponses).toBe(true);
    expect(result.supportsAnthropicMessages).toBe(false);
    expect(result.supportedProtocols).toEqual(['openai_chat_completions', 'openai_responses']);
    expect(result.recommendedProtocol).toBe('openai_chat_completions');
    expect(result.protocols.openai_chat_completions).toMatchObject({
      supported: true,
      httpStatus: 400,
      reason: 'supported',
    });
    expect(result.protocols.openai_responses).toMatchObject({
      supported: true,
      httpStatus: 422,
      reason: 'supported',
    });
    expect(result.protocols.anthropic_messages).toMatchObject({
      supported: false,
      httpStatus: 404,
      reason: 'not_supported',
    });
  });

  it('recognizes differentiated per-route 401/200 with a non-empty key and marks 405/501/500 as unsupported', async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/chat/completions')) return statusResponse(501);
      if (url.endsWith('/responses')) return statusResponse(405);
      if (url.endsWith('/messages')) return statusResponse(401);
      return statusResponse(500);
    }) as unknown as typeof fetch;

    const result = await probeGatewayProtocols('https://claude-relay.example.com/v1', 'sk-ant-test', { fetcher });

    expect(result.supportsOpenAIChatCompletions).toBe(false);
    expect(result.supportsOpenAIResponses).toBe(false);
    expect(result.supportsAnthropicMessages).toBe(true);
    expect(result.supportedProtocols).toEqual(['anthropic_messages']);
    expect(result.recommendedProtocol).toBe('anthropic_messages');
  });

  it('appends /v1/messages for Anthropic root and /anthropic bases when /v1 is absent', async () => {
    for (const baseUrl of [
      'https://api.anthropic.com',
      'https://api.minimax.io/anthropic',
      'https://open.bigmodel.cn/api/anthropic',
    ]) {
      const urls: string[] = [];
      const fetcher = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        urls.push(url);
        if (url.endsWith('/v1/messages')) return statusResponse(400);
        return statusResponse(404);
      }) as unknown as typeof fetch;

      const result = await probeGatewayProtocols(baseUrl, 'sk-test', { fetcher });
      const expectedAnthropicUrl = `${baseUrl.replace(/\/+$/u, '')}/v1/messages`;
      expect(urls).toContain(expectedAnthropicUrl);
      expect(result.protocols.anthropic_messages.url).toBe(expectedAnthropicUrl);
      expect(result.supportsAnthropicMessages).toBe(true);
    }
  });

  it('normalizes Ollama root URLs (:11434) to /v1 before appending OpenAI and Anthropic paths', async () => {
    const urls: string[] = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith('/v1/chat/completions') || url.endsWith('/v1/responses')) {
        return statusResponse(400);
      }
      return statusResponse(404);
    }) as unknown as typeof fetch;

    const result = await probeGatewayProtocols('http://localhost:11434', '', { fetcher });

    expect(urls).toEqual([
      'http://localhost:11434/v1/chat/completions',
      'http://localhost:11434/v1/responses',
      'http://localhost:11434/v1/messages',
    ]);
    expect(result.supportsOpenAIChatCompletions).toBe(true);
    expect(result.supportsOpenAIResponses).toBe(true);
    expect(result.supportsAnthropicMessages).toBe(false);
  });

  it('never marks Responses or Anthropic supported on uniform 401/403 auth-first gateways or blank API keys', async () => {
    const authFirstFetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/messages')) return statusResponse(403, { error: 'unauthorized' });
      return statusResponse(401, { error: 'invalid api key' });
    }) as unknown as typeof fetch;

    // Auth-first gateway with bad key returns 401/403 across all 3 endpoints
    const uniformResult = await probeGatewayProtocols('https://api.siliconflow.cn/v1', 'sk-bad-key', {
      fetcher: authFirstFetcher,
    });
    expect(uniformResult.supportsOpenAIChatCompletions).toBe(false);
    expect(uniformResult.supportsOpenAIResponses).toBe(false);
    expect(uniformResult.supportsAnthropicMessages).toBe(false);
    expect(uniformResult.supportedProtocols).toEqual([]);
    expect(uniformResult.recommendedProtocol).toBe('openai_chat_completions');
    expect(uniformResult.protocols.openai_chat_completions).toMatchObject({
      supported: false,
      httpStatus: 401,
      reason: 'auth_required',
    });
    expect(uniformResult.protocols.openai_responses).toMatchObject({
      supported: false,
      httpStatus: 401,
      reason: 'auth_required',
    });
    expect(uniformResult.protocols.anthropic_messages).toMatchObject({
      supported: false,
      httpStatus: 403,
      reason: 'auth_required',
    });

    // Blank API key with partial 401 still refuses to mark 401 routes as supported
    const partialAuthFetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/chat/completions')) return statusResponse(400);
      if (url.endsWith('/responses')) return statusResponse(401);
      return statusResponse(403);
    }) as unknown as typeof fetch;
    const blankKeyResult = await probeGatewayProtocols('https://relay.example.com/v1', '   ', {
      fetcher: partialAuthFetcher,
    });
    expect(blankKeyResult.supportsOpenAIChatCompletions).toBe(true);
    expect(blankKeyResult.supportsOpenAIResponses).toBe(false);
    expect(blankKeyResult.supportsAnthropicMessages).toBe(false);
    expect(blankKeyResult.protocols.openai_responses.reason).toBe('auth_required');
    expect(blankKeyResult.protocols.anthropic_messages.reason).toBe('auth_required');
  });

  it('isolates per-endpoint timeouts and network errors without blocking other protocols', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/chat/completions')) {
        return Promise.resolve(statusResponse(400));
      }
      if (url.endsWith('/responses')) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        });
      }
      return Promise.reject(new Error('ECONNRESET'));
    }) as unknown as typeof fetch;

    const promise = probeGatewayProtocols('https://mixed.example.com/v1', 'sk-key', {
      fetcher,
      timeoutMs: 1000,
    });
    await vi.advanceTimersByTimeAsync(1000);
    const result = await promise;

    expect(result.protocols.openai_chat_completions).toMatchObject({ supported: true, reason: 'supported' });
    expect(result.protocols.openai_responses).toMatchObject({ supported: false, reason: 'timeout' });
    expect(result.protocols.anthropic_messages).toMatchObject({ supported: false, reason: 'network_error' });
    expect(result.supportedProtocols).toEqual(['openai_chat_completions']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('accepts an AbortSignal directly as the third argument and rejects cleanly on abort', async () => {
    const controller = new AbortController();
    const fetcher = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    }) as unknown as typeof fetch;

    vi.stubGlobal('fetch', fetcher);
    const promise = probeGatewayProtocols('https://slow.example.com/v1', 'sk-key', controller.signal);
    controller.abort(new DOMException('Cancelled', 'AbortError'));
    await expect(promise).rejects.toThrow();

    // Already-aborted signal rejects immediately without calling fetch
    const preAborted = new AbortController();
    preAborted.abort();
    const neverCalled = vi.fn();
    await expect(
      probeGatewayProtocols('https://slow.example.com/v1', 'sk-key', {
        signal: preAborted.signal,
        fetcher: neverCalled as unknown as typeof fetch,
      }),
    ).rejects.toThrow();
    expect(neverCalled).not.toHaveBeenCalled();
  });

  it('rejects empty, invalid, or non-http(s) base URLs with ByokProbeError', async () => {
    await expect(probeGatewayProtocols('', 'sk-key')).rejects.toBeInstanceOf(ByokProbeError);
    await expect(probeGatewayProtocols('not-a-valid-url', 'sk-key')).rejects.toBeInstanceOf(ByokProbeError);
    await expect(probeGatewayProtocols('file:///etc/passwd', 'sk-key')).rejects.toBeInstanceOf(ByokProbeError);
    await expect(probeGatewayProtocols('ftp://relay.example.com/v1', 'sk-key')).rejects.toBeInstanceOf(ByokProbeError);
    await expect(probeGatewayProtocols('javascript:alert(1)', 'sk-key')).rejects.toBeInstanceOf(ByokProbeError);
  });

  it('delegates to host probe_gateway_protocols IPC when apiKey is empty and vendorId is provided under Tauri runtime, with clean fallback', async () => {
    const win = window as unknown as { __TAURI_INTERNALS__?: unknown };
    const prevInternals = win.__TAURI_INTERNALS__;
    win.__TAURI_INTERNALS__ = {};
    invokeMock.mockReset();

    const hostResult = {
      baseUrl: 'https://relay.example.com/v1',
      supportedProtocols: ['openai_chat_completions', 'openai_responses'] as const,
      recommendedProtocol: 'openai_chat_completions' as const,
      protocols: {
        openai_chat_completions: {
          protocol: 'openai_chat_completions' as const,
          url: 'https://relay.example.com/v1/chat/completions',
          supported: true,
          httpStatus: 400,
          reason: 'supported' as const,
        },
        openai_responses: {
          protocol: 'openai_responses' as const,
          url: 'https://relay.example.com/v1/responses',
          supported: true,
          httpStatus: 422,
          reason: 'supported' as const,
        },
        anthropic_messages: {
          protocol: 'anthropic_messages' as const,
          url: 'https://relay.example.com/v1/messages',
          supported: false,
          httpStatus: 404,
          reason: 'not_supported' as const,
        },
      },
      supportsOpenAIChatCompletions: true,
      supportsOpenAIResponses: true,
      supportsAnthropicMessages: false,
      latencyMs: 11,
    };

    try {
      invokeMock.mockResolvedValueOnce(hostResult);
      const res = await probeGatewayProtocols('https://relay.example.com/v1/', '', {
        vendorId: 'vendor-saved-1',
      });
      expect(invokeMock).toHaveBeenCalledWith('probe_gateway_protocols', {
        baseUrl: 'https://relay.example.com/v1',
        apiKey: null,
        vendorId: 'vendor-saved-1',
        timeoutMs: 4000,
      });
      expect(res).toEqual(hostResult);

      // Normalizes raw Host IPC shape (L02-llm-manager: `status` instead of `httpStatus`,
      // without `protocol`, `url`, `supportsOpenAIChatCompletions`, or `latencyMs`) and forwards custom timeoutMs.
      invokeMock.mockResolvedValueOnce({
        baseUrl: 'https://relay.example.com/v1',
        supportedProtocols: ['openai_chat_completions', 'anthropic_messages'],
        recommendedProtocol: 'openai_chat_completions',
        supportsOpenAIResponses: false,
        supportsAnthropicMessages: true,
        protocols: {
          openai_chat_completions: { supported: true, status: 400, reason: 'supported' },
          openai_responses: { supported: false, status: null, reason: 'timeout' },
          anthropic_messages: { supported: true, status: 422, reason: 'supported' },
        },
      });
      const normalizedRes = await probeGatewayProtocols('https://relay.example.com/v1/', '', {
        vendorId: 'vendor-saved-1',
        timeoutMs: 1800,
      });
      expect(invokeMock).toHaveBeenLastCalledWith('probe_gateway_protocols', {
        baseUrl: 'https://relay.example.com/v1',
        apiKey: null,
        vendorId: 'vendor-saved-1',
        timeoutMs: 1800,
      });
      expect(normalizedRes).toEqual({
        baseUrl: 'https://relay.example.com/v1',
        supportedProtocols: ['openai_chat_completions', 'anthropic_messages'],
        recommendedProtocol: 'openai_chat_completions',
        supportsOpenAIChatCompletions: true,
        supportsOpenAIResponses: false,
        supportsAnthropicMessages: true,
        latencyMs: expect.any(Number),
        protocols: {
          openai_chat_completions: {
            protocol: 'openai_chat_completions',
            url: 'https://relay.example.com/v1/chat/completions',
            supported: true,
            httpStatus: 400,
            reason: 'supported',
          },
          openai_responses: {
            protocol: 'openai_responses',
            url: 'https://relay.example.com/v1/responses',
            supported: false,
            reason: 'timeout',
          },
          anthropic_messages: {
            protocol: 'anthropic_messages',
            url: 'https://relay.example.com/v1/messages',
            supported: true,
            httpStatus: 422,
            reason: 'supported',
          },
        },
      });
      expect(normalizedRes.latencyMs).toBeGreaterThanOrEqual(1);
      expect('httpStatus' in normalizedRes.protocols.openai_responses).toBe(false);

      // Falls back cleanly to direct fetch when host command is unavailable
      invokeMock.mockRejectedValueOnce(new Error('Command probe_gateway_protocols not found'));
      tauriFetchMock.mockReset();
      tauriFetchMock.mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/chat/completions')) return statusResponse(400);
        return statusResponse(404);
      });
      const fallbackResult = await probeGatewayProtocols('https://relay.example.com/v1', '', {
        vendorId: 'vendor-saved-1',
      });
      expect(tauriFetchMock).toHaveBeenCalledTimes(3);
      expect(fallbackResult.supportedProtocols).toEqual(['openai_chat_completions']);

      // Pending host IPC still honors AbortSignal
      const abortController = new AbortController();
      invokeMock.mockImplementationOnce(
        () =>
          new Promise((_resolve) => {
            // Never resolves; abort should reject cleanly
          }),
      );
      const abortedPromise = probeGatewayProtocols('https://relay.example.com/v1', '', {
        vendorId: 'vendor-saved-1',
        signal: abortController.signal,
      });
      abortController.abort(new DOMException('Cancelled', 'AbortError'));
      await expect(abortedPromise).rejects.toThrow();
    } finally {
      if (prevInternals === undefined) {
        delete win.__TAURI_INTERNALS__;
      } else {
        win.__TAURI_INTERNALS__ = prevInternals;
      }
      vi.unstubAllGlobals();
    }
  });
});
