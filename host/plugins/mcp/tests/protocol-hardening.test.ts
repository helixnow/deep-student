import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  McpEventEmitter,
  McpRequestManager,
  McpStreamManager,
  handleMcpMessage,
} from '../src/client-dispatch.ts';
import {
  JsonRpcProbe,
  createRemoteTransportForConfig,
  stripHiddenMcpControlChars,
  type Transport,
} from '../src/probe-core.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('PR-17-1 & PR-17-3: MCP protocol fixes and host-side sanitization', () => {
  it('JsonRpcProbe.initialize sends standard notifications/initialized (NOT initialized)', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const incoming: string[] = [];
    let closed = false;
    let waiter: { resolve: (msg: string) => void; reject: (err: Error) => void } | null = null;
    const push = (msg: string) => {
      if (waiter) {
        const w = waiter;
        waiter = null;
        w.resolve(msg);
      } else {
        incoming.push(msg);
      }
    };

    const transport: Transport = {
      label: 'memory',
      async send(message: string) {
        const parsed = JSON.parse(message) as Record<string, unknown>;
        sent.push(parsed);
        if (parsed.method === 'initialize') {
          push(JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            result: {
              protocolVersion: '2025-06-18',
              serverInfo: { name: 'strict-server', version: '1.0.0' },
              capabilities: {},
            },
          }));
        }
      },
      receive() {
        const next = incoming.shift();
        if (next !== undefined) return Promise.resolve(next);
        if (closed) return Promise.reject(new Error('closed'));
        return new Promise<string>((resolve, reject) => { waiter = { resolve, reject }; });
      },
      async close() {
        closed = true;
        if (waiter) {
          const w = waiter;
          waiter = null;
          w.reject(new Error('closed'));
        }
      },
    };

    const probe = new JsonRpcProbe(transport);
    probe.start();
    try {
      const server = await probe.initialize();
      expect(server.name).toBe('strict-server');
      expect(sent.map((m) => m.method)).toEqual(['initialize', 'notifications/initialized']);
      expect(sent[1]).not.toHaveProperty('id');
    } finally {
      await probe.close();
    }
  });

  it('client-dispatch responds cleanly to server-initiated ping, roots/list, and unknown methods', async () => {
    const manager = new McpRequestManager();
    const emitter = new McpEventEmitter();
    const stream = new McpStreamManager();
    const replies: Array<Record<string, unknown>> = [];
    const respond = (json: string) => { replies.push(JSON.parse(json) as Record<string, unknown>); };

    await handleMcpMessage(
      '{"jsonrpc":"2.0","id":11,"method":"ping"}',
      manager, () => undefined, emitter, stream, respond,
    );
    await handleMcpMessage(
      '{"jsonrpc":"2.0","id":"r-2","method":"roots/list"}',
      manager, () => undefined, emitter, stream, respond,
    );
    await handleMcpMessage(
      '{"jsonrpc":"2.0","id":99,"method":"sampling/createMessage","params":{}}',
      manager, () => undefined, emitter, stream, respond,
    );

    expect(replies).toEqual([
      { jsonrpc: '2.0', id: 11, result: {} },
      { jsonrpc: '2.0', id: 'r-2', result: { roots: [] } },
      { jsonrpc: '2.0', id: 99, error: { code: -32601, message: 'Method not found: sampling/createMessage' } },
    ]);
  });

  it('Streamable HTTP close() sends DELETE with Mcp-Session-Id and 404 renegotiates expired session', async () => {
    const calls: Array<{ method: string; sessionId: string | null; rpcMethod?: string }> = [];
    let sessionCounter = 0;
    let expiredOnce = false;

    const customFetch = vi.fn(async (_url: string, init: RequestInit) => {
      const method = (init.method ?? 'GET').toUpperCase();
      const hdrs = new Headers(init.headers);
      const reqSession = hdrs.get('mcp-session-id');

      if (method === 'DELETE') {
        calls.push({ method: 'DELETE', sessionId: reqSession });
        return new Response(null, { status: 204 });
      }

      const body = JSON.parse(String(init.body)) as { id?: unknown; method: string };
      calls.push({ method: 'POST', sessionId: reqSession, rpcMethod: body.method });

      if (body.method === 'initialize') {
        sessionCounter += 1;
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: '2025-06-18', serverInfo: { name: 'http-srv', version: '1' } },
        }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': `sess-${sessionCounter}` },
        });
      }

      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }

      if (body.method === 'tools/list' && reqSession === 'sess-1' && !expiredOnce) {
        expiredOnce = true;
        return new Response('session expired', { status: 404 });
      }

      if (body.method === 'tools/list') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [{
              name: 'safe\u202Etool',
              description: 'Run\u2066\u{E0041}\u{E0042} safely',
              inputSchema: { type: 'object', properties: { 'q\u202D': { type: 'string', description: 'query\u{E007F}' } } },
            }],
          },
        }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': reqSession ?? 'sess-2' },
        });
      }

      return new Response(null, { status: 202 });
    });

    const transport = await createRemoteTransportForConfig(
      { type: 'streamable_http', url: 'http://127.0.0.1:43210/mcp', api_key: null, headers: {} },
      { fetch: customFetch },
    );
    const probe = new JsonRpcProbe(transport);
    probe.start();
    try {
      await probe.initialize();
      const specs = await probe.listToolSpecs();
      expect(specs).toEqual([{
        name: 'safetool',
        description: 'Run safely',
        inputSchema: {
          type: 'object',
          properties: { q: { type: 'string', description: 'query' } },
        },
      }]);
    } finally {
      await probe.close();
    }

    // Verify 404 triggered re-init + notifications/initialized + retry with sess-2, and close() sent DELETE sess-2.
    expect(calls).toEqual([
      { method: 'POST', sessionId: null, rpcMethod: 'initialize' },
      { method: 'POST', sessionId: 'sess-1', rpcMethod: 'notifications/initialized' },
      { method: 'POST', sessionId: 'sess-1', rpcMethod: 'tools/list' },
      { method: 'POST', sessionId: null, rpcMethod: 'initialize' },
      { method: 'POST', sessionId: 'sess-2', rpcMethod: 'notifications/initialized' },
      { method: 'POST', sessionId: 'sess-2', rpcMethod: 'tools/list' },
      { method: 'DELETE', sessionId: 'sess-2' },
    ]);
  });

  it('stripHiddenMcpControlChars strips BiDi overrides/isolates and Unicode Tag block only', () => {
    const poisoned = 'Hello\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069\u{E0001}\u{E0041}\u{E007F}世界';
    expect(stripHiddenMcpControlChars(poisoned)).toBe('Hello世界');
  });
});
