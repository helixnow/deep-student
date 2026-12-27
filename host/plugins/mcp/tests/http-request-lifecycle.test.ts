import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTransportForConfig, JsonRpcProbe, type Transport } from '../src/probe.ts';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('MCP request lifecycle', () => {
  it.each([
    { timeoutMs: 100, deadline: 100, reason: 'Timeout error: Request expired during periodic cleanup' },
    { timeoutMs: 60_000, deadline: 30_000, reason: 'Timeout error: Request timeout' },
  ])('aborts only the expired HTTP tool call at $deadline ms', async ({ timeoutMs, deadline, reason }) => {
    vi.useFakeTimers();
    const sends: AbortSignal[] = [];
    const transport = await createTransportForConfig({
      type: 'streamable_http', url: 'https://example.invalid/mcp', api_key: null, headers: {},
    }, undefined, {
      fetch: async (_url, init) => {
        sends.push(init.signal!);
        if (sends.length === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
        const { id } = JSON.parse(String(init.body));
        return Response.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'second' }] } });
      },
    });
    const log = vi.fn();
    const rpc = new JsonRpcProbe(transport, { timeoutMs, log });
    rpc.start();
    try {
      const expired = expect(rpc.callTool('lookup', { n: 1 })).rejects.toThrow(reason);
      await vi.advanceTimersByTimeAsync(deadline - 1);
      expect(sends[0]!.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expired;
      expect(sends[0]!.aborted).toBe(true);
      expect(log).toHaveBeenCalledTimes(deadline === 30_000 ? 1 : 0);
      expect(rpc.isConnected()).toBe(true);
      await expect(rpc.callTool('lookup', { n: 2 })).resolves.toMatchObject({ content: [{ text: 'second' }] });
      expect(sends).toHaveLength(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally { await rpc.close(); }
  });

  it('never posts a timed out tool when the SSE endpoint arrives late', async () => {
    vi.useFakeTimers();
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const posted: number[] = [];
    const emit = (text: string) => source.enqueue(new TextEncoder().encode(text + '\n\n'));
    const transport = await createTransportForConfig({
      type: 'sse', endpoint: 'https://example.invalid/sse', api_key: null, headers: {},
    }, undefined, {
      fetch: async (_url, init) => {
        if (init.method === 'POST') {
          const { id } = JSON.parse(String(init.body));
          posted.push(id);
          emit('data: ' + JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'ready' }] } }));
          return new Response(null, { status: 202 });
        }
        return new Response(new ReadableStream<Uint8Array>({ start(controller) { source = controller; } }));
      },
    });
    const rpc = new JsonRpcProbe(transport, { timeoutMs: 100 });
    rpc.start();
    try {
      const expired = expect(rpc.callTool('lookup', null)).rejects.toThrow('Timeout error:');
      await vi.advanceTimersByTimeAsync(60);
      const oneWaiter = vi.getTimerCount();
      const valid = rpc.callTool('lookup', { n: 2 });
      await vi.advanceTimersByTimeAsync(40);
      await expired;
      const afterTimeout = vi.getTimerCount();
      emit('event: endpoint\ndata: /messages');
      await vi.advanceTimersByTimeAsync(0);
      await expect(valid).resolves.toMatchObject({ content: [{ text: 'ready' }] });
      expect(posted).toEqual([2]);
      expect(afterTimeout).toBe(oneWaiter);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      source.close();
      await rpc.close();
    }
  });

  it('releases the endpoint wait when the SSE stream ends before readiness', async () => {
    vi.useFakeTimers();
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const fetch = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { source = controller; },
    })));
    const transport = await createTransportForConfig({
      type: 'sse', endpoint: 'https://example.invalid/sse', api_key: null, headers: {},
    }, undefined, { fetch });
    const rpc = new JsonRpcProbe(transport);
    rpc.start();
    try {
      const waiting = expect(rpc.callTool('lookup', null)).rejects.toThrow('SSE endpoint event not received');
      source.close();
      await waiting;
      expect(fetch).toHaveBeenCalledOnce();
      expect(rpc.isConnected()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally { await rpc.close(); }
  });

  it('discards an expired WebSocket send before the socket opens', async () => {
    vi.useFakeTimers();
    const send = vi.fn();
    let open!: () => void;
    vi.stubGlobal('WebSocket', class extends EventTarget {
      static OPEN = 1;
      readyState = 0;
      send = send;
      constructor() {
        super();
        open = () => { this.readyState = 1; this.dispatchEvent(new Event('open')); };
      }
      close() { this.dispatchEvent(new Event('close')); }
    });
    const transport = await createTransportForConfig({ type: 'websocket', url: 'wss://example.invalid', env: {} });
    const rpc = new JsonRpcProbe(transport, { timeoutMs: 100 });
    rpc.start();
    try {
      const expired = expect(rpc.callTool('lookup', null)).rejects.toThrow('Timeout error:');
      await vi.advanceTimersByTimeAsync(100);
      await expired;
      const timersAfterExpiry = vi.getTimerCount();
      open();
      await vi.advanceTimersByTimeAsync(20);
      expect(send).not.toHaveBeenCalled();
      expect(timersAfterExpiry).toBe(0);
      await transport.send('{"jsonrpc":"2.0","method":"notifications/initialized"}');
      expect(send).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally { await rpc.close(); }
  });

  it('applies the request deadline while transport.send is still pending', async () => {
    vi.useFakeTimers();
    const transport: Transport = {
      label: 'slow-send', send: () => new Promise(() => {}),
      receive: () => new Promise(() => {}), close: async () => {},
    };
    const rpc = new JsonRpcProbe(transport);
    const result = expect(rpc.initialize()).rejects.toThrow('Timeout error: Request timeout');
    await vi.advanceTimersByTimeAsync(30_000);
    await result;
    await rpc.close();
  });

  it('settles an in-flight request on close even if send has not returned', async () => {
    const rpc = new JsonRpcProbe({
      label: 'slow-send', send: () => new Promise(() => {}),
      receive: () => new Promise(() => {}), close: async () => {},
    });
    const result = expect(rpc.initialize()).rejects.toThrow('MCP client closed');
    await rpc.close();
    await result;
  });

  it('records the negotiated HTTP protocol before the receive loop consumes initialize', async () => {
    const requests: RequestInit[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url, init: RequestInit) => {
      requests.push(init);
      const payload = JSON.parse(init.body as string);
      if (payload.method === 'initialize') return Response.json({
        jsonrpc: '2.0', id: payload.id,
        result: { protocolVersion: '2025-06-18', serverInfo: { name: 'test', version: '1' } },
      });
      return new Response(null, { status: 202 });
    }));
    const transport = await createTransportForConfig({
      type: 'http', url: 'http://localhost:12345/mcp', api_key: null, headers: {},
    });
    const rpc = new JsonRpcProbe(transport);
    rpc.start();
    try {
      await rpc.initialize();
      expect(new Headers(requests[1]!.headers).get('mcp-protocol-version')).toBe('2025-06-18');
    } finally { await rpc.close(); }
  });

  it('aborts HTTP sends when the transport closes', async () => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn((_url, init: RequestInit) => {
      signal = init.signal!;
      return new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }));
    const transport = await createTransportForConfig({
      type: 'http', url: 'http://localhost:12345/mcp', api_key: null, headers: {},
    });
    const sent = expect(transport.send('{"jsonrpc":"2.0","id":1,"method":"initialize"}')).rejects.toThrow('aborted');
    await transport.close();
    await sent;
    expect(signal?.aborted).toBe(true);
  });

  it('returns an SSE response without waiting for the HTTP stream to end', async () => {
    let stream: ReadableStream<Uint8Array> | undefined;
    vi.stubGlobal('fetch', vi.fn(async (_url, init: RequestInit) => {
      const payload = JSON.parse(init.body as string);
      if (payload.method !== 'initialize') return new Response(null, { status: 202 });
      stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ jsonrpc: '2.0', id: payload.id,
            result: { protocolVersion: '2025-06-18', serverInfo: { name: 'open-stream', version: '1' } } })}\n\n`));
          init.signal!.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true });
        },
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    }));
    const rpc = new JsonRpcProbe(await createTransportForConfig({
      type: 'http', url: 'http://localhost:12345/mcp', api_key: null, headers: {},
    }));
    rpc.start();
    try { expect((await rpc.initialize()).name).toBe('open-stream'); }
    finally { await rpc.close(); }
    await expect.poll(() => stream?.locked).toBe(false);
  }, 2_000);
});
