import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpService } from '../mcpService';

const sdk = vi.hoisted(() => ({
  clients: [] as { onclose?: () => void }[],
  connect: vi.fn<() => Promise<void>>(),
  ping: vi.fn<() => Promise<void>>(),
  listTools: vi.fn<() => Promise<{ tools: [] }>>(),
  callTool: vi.fn<() => Promise<{ content: { type: string; text: string }[] }>>(),
}));

vi.mock('../mcpClientSdk', () => ({
  Client: class {
    onclose?: () => void;
    constructor() { sdk.clients.push(this); }
    connect = sdk.connect;
    request = sdk.ping;
    listTools = sdk.listTools;
    callTool = sdk.callTool;
    getServerCapabilities() { return {}; }
    async close() { this.onclose?.(); }
  },
  WebSocketClientTransport: class { async close() {} },
  createCspSafeJsonSchemaValidator: () => ({}),
  EmptyResultSchema: {},
  SSEClientTransport: class {},
  StreamableHTTPClientTransport: class {},
}));

function pauseConnection() {
  let resume!: () => void;
  const ready = new Promise<void>(resolve => { resume = resolve; });
  sdk.connect.mockReturnValueOnce(ready);
  return resume;
}

describe('MCP reconnect lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sdk.clients.length = 0;
    sdk.connect.mockReset().mockResolvedValue(undefined);
    sdk.ping.mockReset().mockResolvedValue(undefined);
    sdk.listTools.mockReset().mockResolvedValue({ tools: [] });
    sdk.callTool.mockReset().mockResolvedValue({ content: [{ type: 'text', text: 'ready' }] });
    McpService.init({
      servers: [{ id: 'notes', type: 'websocket', namespace: 'notes:', url: 'wss://example.invalid' }],
    });
  });

  afterEach(() => {
    McpService.dispose();
    vi.useRealTimers();
  });

  it.each([false, true])('rechecks a rate-limited tool target before dispatch (removed = %s)', async remove => {
    McpService.init({
      servers: [{ id: 'notes', type: 'websocket', namespace: 'notes:', url: 'wss://example.invalid' }],
      rateLimitPerSecond: 1,
    });
    await McpService.connectServerById('notes');
    await expect(McpService.callTool('notes:read')).resolves.toMatchObject({ ok: true });
    const waiting = McpService.callTool('notes:list');
    await vi.advanceTimersByTimeAsync(999);
    expect(sdk.callTool).toHaveBeenCalledOnce();
    if (remove) McpService.init({ servers: [] });

    await vi.advanceTimersByTimeAsync(1);
    expect(sdk.callTool).toHaveBeenCalledTimes(remove ? 1 : 2);
    if (remove) {
      await expect(waiting).resolves.toMatchObject({ ok: false, error: expect.stringContaining('[MCP_SERVER_DISCONNECTED]') });
    } else {
      await expect(waiting).resolves.toMatchObject({ ok: true, data: [{ text: 'ready' }] });
      expect(sdk.callTool).toHaveBeenLastCalledWith({ name: 'list', arguments: {} }, undefined, expect.anything());
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sdk.callTool).toHaveBeenCalledTimes(remove ? 1 : 2);
    expect(sdk.connect).toHaveBeenCalledOnce();
  });

  it.each(['passive close', 'initial failure'])('shares a scheduled reconnect after %s with a tool call', async reason => {
    if (reason === 'initial failure') sdk.connect.mockRejectedValueOnce(new Error('network error'));
    await McpService.connectServerById('notes');
    if (reason === 'passive close') sdk.clients[0]!.onclose!();
    const resume = pauseConnection();
    await vi.advanceTimersByTimeAsync(500);
    expect(sdk.connect).toHaveBeenCalledTimes(2);

    const result = McpService.callTool('notes:read');
    await vi.advanceTimersByTimeAsync(0);
    expect(sdk.callTool).not.toHaveBeenCalled();
    expect(sdk.connect).toHaveBeenCalledTimes(2);
    resume();
    await expect(result).resolves.toMatchObject({ ok: true, data: [{ text: 'ready' }] });
    expect(sdk.callTool).toHaveBeenCalledOnce();
    McpService.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps one connection when an on-demand reconnect crosses the backoff deadline', async () => {
    await McpService.connectServerById('notes');
    sdk.clients[0]!.onclose!();
    const resume = pauseConnection();
    const result = McpService.callTool('notes:read');
    await vi.advanceTimersByTimeAsync(600);
    expect(sdk.connect).toHaveBeenCalledTimes(2);
    resume();
    await expect(result).resolves.toMatchObject({ ok: true });
    expect(vi.getTimerCount()).toBe(1); // Only the connected client's keepalive.
  });

  it('joins a keepalive reconnect and ignores a late close from the previous client', async () => {
    await McpService.connectServerById('notes');
    const oldClose = sdk.clients[0]!.onclose!;
    sdk.ping.mockRejectedValue(new Error('network error'));
    const resume = pauseConnection();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(sdk.connect).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(sdk.connect).toHaveBeenCalledTimes(2);
    const pending = McpService.callTool('notes:read');
    expect(sdk.callTool).not.toHaveBeenCalled();
    resume();
    await expect(pending).resolves.toMatchObject({ ok: true });
    oldClose();
    await vi.advanceTimersByTimeAsync(500);
    expect(sdk.listTools).toHaveBeenCalledOnce();
    expect(sdk.connect).toHaveBeenCalledTimes(2);
    expect(sdk.callTool).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(1);
  });

  it('releases the reconnect deadline after two calls recover from the same disconnect', async () => {
    await McpService.connectServerById('notes');
    sdk.callTool.mockRejectedValueOnce(new Error('connection closed'))
      .mockRejectedValueOnce(new Error('connection closed'));
    const results = await Promise.all([McpService.callTool('notes:read'), McpService.callTool('notes:list')]);
    expect(results.map(result => result.ok)).toEqual([true, true]);
    expect(sdk.connect).toHaveBeenCalledTimes(2);
    expect(sdk.callTool).toHaveBeenCalledTimes(4);
    McpService.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears the waiting tool deadline as soon as a quick reconnect completes', async () => {
    await McpService.connectServerById('notes');
    sdk.clients[0]!.onclose!();
    await expect(McpService.callTool('notes:read')).resolves.toMatchObject({ ok: true });
    McpService.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not start keepalive or dispatch a waiting tool after the server is removed', async () => {
    await McpService.connectServerById('notes');
    sdk.clients[0]!.onclose!();
    const resume = pauseConnection();
    const pending = McpService.callTool('notes:read');
    await vi.advanceTimersByTimeAsync(0);
    expect(sdk.connect).toHaveBeenCalledTimes(2);
    McpService.init({ servers: [] });
    resume();
    await expect(pending).resolves.toMatchObject({ ok: false });
    expect(sdk.callTool).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops waiting after eight seconds without losing a later successful connection', async () => {
    await McpService.connectServerById('notes');
    sdk.clients[0]!.onclose!();
    const resume = pauseConnection();
    const pending = McpService.callTool('notes:read');
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(pending).resolves.toMatchObject({ ok: false, error: expect.stringContaining('[MCP_SERVER_DISCONNECTED]') });
    expect(sdk.callTool).not.toHaveBeenCalled();
    resume();
    await McpService.connectServerById('notes');
    await expect(McpService.callTool('notes:read')).resolves.toMatchObject({ ok: true });
    expect(sdk.connect).toHaveBeenCalledTimes(2);
    expect(sdk.callTool).toHaveBeenCalledOnce();
  });
});
