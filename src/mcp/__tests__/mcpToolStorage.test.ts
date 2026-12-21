import { afterEach, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}), emit: vi.fn(async () => {}),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('does not register a stale browser server when native settings are empty or unreadable', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
  const { McpService, bootstrapMcpFromSettings } = await import('../mcpService');
  const connect = vi.spyOn(McpService, 'connectAll').mockResolvedValue(undefined);
  const server = { id: 'browser', transportType: 'sse', url: 'http://127.0.0.1:1/fixture' };
  const read = vi.spyOn(localStorage, 'getItem').mockImplementation(key =>
    key === 'mcp.tools.list' ? JSON.stringify([server]) : null);
  let tools: string | null | Error = null;
  invoke.mockImplementation(async (command, args) => {
    if (command === 'plugin:ui|manifest') return { safeMode: true };
    if (command === 'get_setting' && args.key === 'mcp.tools.list') {
      if (tools instanceof Error) throw tools;
      return tools;
    }
    return null;
  });
  try {
    for (tools of [null, new Error('secure store unavailable')]) {
      await bootstrapMcpFromSettings({ force: true });
      expect.soft((await McpService.status()).servers).toEqual([]);
    }
    tools = JSON.stringify([{ ...server, id: 'secure' }, { ...server, id: 'off', enabled: false }]);
    await bootstrapMcpFromSettings({ force: true });
    expect((await McpService.status()).servers).toMatchObject([{ id: 'secure', connected: false }]);
    expect(invoke).toHaveBeenCalledWith('get_setting', { key: 'mcp.tools.list' });
    expect(read).not.toHaveBeenCalledWith('mcp.tools.list');
    expect(connect).not.toHaveBeenCalled();
  } finally {
    McpService.dispose();
  }
});
