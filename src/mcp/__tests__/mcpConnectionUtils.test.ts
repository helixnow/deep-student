import { describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import { createMcpHttpFetch, createPerRequestAbortFetch, formatMcpConnectionError } from '../mcpConnectionUtils';

describe('formatMcpConnectionError', () => {
  it('replaces live ZodError instances with a clean localized protocol error', () => {
    const spy = vi.spyOn(i18next, 't').mockImplementation((key: any) => {
      if (key === 'mcp:service.invalid_protocol_response') {
        return '服务器返回内容不符合 MCP 协议格式，请检查端点地址';
      }
      return String(key);
    });

    const zodErr = Object.assign(
      new Error('[\n  {\n    "code": "invalid_union",\n    "unionErrors": [],\n    "path": [],\n    "message": "Invalid input"\n  }\n]'),
      { name: 'ZodError', issues: [{ code: 'invalid_union', path: [], message: 'Invalid input' }] },
    );

    expect(formatMcpConnectionError(zodErr)).toBe('服务器返回内容不符合 MCP 协议格式，请检查端点地址');
    spy.mockRestore();
  });

  it('replaces serialized Zod issue arrays even when wrapped in a plain Error', () => {
    const spy = vi.spyOn(i18next, 't').mockImplementation((key: any) => {
      if (key === 'mcp:service.invalid_protocol_response') {
        return 'Server response is not a valid MCP protocol message. Please check the endpoint URL.';
      }
      return String(key);
    });

    const rawDump = JSON.stringify(
      [
        {
          code: 'invalid_union',
          unionErrors: [{ issues: [{ code: 'invalid_literal', expected: '2.0', path: ['jsonrpc'] }] }],
          path: [],
          message: 'Invalid input',
        },
      ],
      null,
      2,
    );

    expect(formatMcpConnectionError(new Error(rawDump))).toBe(
      'Server response is not a valid MCP protocol message. Please check the endpoint URL.',
    );
    expect(formatMcpConnectionError(rawDump)).toBe(
      'Server response is not a valid MCP protocol message. Please check the endpoint URL.',
    );
    expect(formatMcpConnectionError(new Error(`Failed to parse message: ${rawDump}`))).toBe(
      'Server response is not a valid MCP protocol message. Please check the endpoint URL.',
    );
    spy.mockRestore();
  });

  it('preserves non-Zod error messages verbatim', () => {
    expect(formatMcpConnectionError(new Error('HTTP 502 Bad Gateway'))).toBe('HTTP 502 Bad Gateway');
    expect(formatMcpConnectionError(new Error('Connection refused'))).toBe('Connection refused');
  });
});

describe('createPerRequestAbortFetch', () => {
  it('isolates per-request signals and detaches parent abort listener once body completes', async () => {
    const observedSignals: AbortSignal[] = [];
    const baseFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal) observedSignals.push(init.signal);
      return new Response('{"jsonrpc":"2.0","id":1,"result":{}}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const wrappedFetch = createPerRequestAbortFetch(baseFetch);
    const sharedController = new AbortController();

    const response = await wrappedFetch('https://example.com/mcp', {
      method: 'POST',
      signal: sharedController.signal,
    });
    expect(await response.json()).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
    expect(observedSignals).toHaveLength(1);
    expect(observedSignals[0]).not.toBe(sharedController.signal);
    expect(observedSignals[0]!.aborted).toBe(false);

    // Aborting the shared transport controller later must NOT fire abort on the already-finished request.
    sharedController.abort();
    expect(observedSignals[0]!.aborted).toBe(false);
  });

  it('forwards parent abort while a response stream is still open', async () => {
    let requestSignal: AbortSignal | undefined;
    const baseFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      requestSignal = init?.signal ?? undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () => {
            controller.error(new Error('Request cancelled'));
          });
        },
      });
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch;

    const wrappedFetch = createPerRequestAbortFetch(baseFetch);
    const sharedController = new AbortController();

    const response = await wrappedFetch('https://example.com/mcp', { signal: sharedController.signal });
    const reader = response.body!.getReader();
    const readPromise = reader.read();

    sharedController.abort();
    expect(requestSignal?.aborted).toBe(true);
    await expect(readPromise).rejects.toThrow('Request cancelled');
  });

  it('detaches parent abort listener when baseFetch rejects', async () => {
    let requestSignal: AbortSignal | undefined;
    const baseFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      requestSignal = init?.signal ?? undefined;
      throw new Error('network error');
    }) as unknown as typeof fetch;

    const wrappedFetch = createPerRequestAbortFetch(baseFetch);
    const sharedController = new AbortController();

    await expect(
      wrappedFetch('https://example.com/mcp', { signal: sharedController.signal }),
    ).rejects.toThrow('network error');

    sharedController.abort();
    expect(requestSignal?.aborted).toBe(false);
  });
});

describe('MCP HTTP transport', () => {
  it('passes loopback handling to the shell for both local and remote requests', async () => {
    const native = vi.fn(async () => new Response('ok'));
    const send = createMcpHttpFetch(native);
    for (const endpoint of ['http://127.0.0.1/mcp', 'https://mcp.invalid/']) {
      await send(endpoint, { method: 'GET' });
      expect(native).toHaveBeenLastCalledWith(endpoint, { method: 'GET', proxy: { bypassLoopback: true } });
    }
  });

  it('does not resend an operation outside the proxy when the native request fails', async () => {
    const error = new TypeError('fetch failed: connect EACCES 10.8.0.1');
    const browser = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected browser request'));
    try {
      const send = createMcpHttpFetch(vi.fn().mockRejectedValue(error));
      await expect(send('https://mcp.invalid/', { method: 'POST', body: 'action' })).rejects.toBe(error);
      expect(browser).not.toHaveBeenCalled();
    } finally { browser.mockRestore(); }
  });

  it('keeps the legacy stream channel compatibility path', async () => {
    const browser = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'));
    try {
      const send = createMcpHttpFetch(vi.fn().mockRejectedValue(new Error('fetch_read_body missing streamChannel')));
      expect(await (await send('https://mcp.invalid/')).text()).toBe('ok');
      expect(browser).toHaveBeenCalledTimes(1);
    } finally { browser.mockRestore(); }
  });
});
