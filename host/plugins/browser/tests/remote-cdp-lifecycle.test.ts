import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createStorageService } from '../../../platform/storage/service.ts';
import { getActive, listHistory } from '../repository/index.ts';
import { BrowserRuntimeService } from '../src/browser-service.ts';
import { BrowserDatabase } from '../src/database.ts';
import { RemoteCdpBrowserSurface } from '../src/remote-cdp-surface.ts';
import { InMemoryCdpSocket } from './support/remote-cdp-socket.ts';

const createOptions = {
  url: 'https://example.com/', title: 'Example', width: 1280, height: 720,
  focused: true, profileDir: '', initializationScript: '',
};

function remoteBrowser(
  targetId = (round: number) => `page-${round}`,
  onCommand?: (socket: InMemoryCdpSocket, method: string, round: number) => void,
) {
  const sockets: InMemoryCdpSocket[] = [];
  const disconnected = vi.fn();
  const surface = new RemoteCdpBrowserSurface({
    endpoint: 'ws://127.0.0.1/devtools/browser/mock',
    onDisconnected: disconnected,
    webSocketFactory: () => {
      const round = sockets.length + 1;
      const page = { type: 'page', targetId: targetId(round), url: createOptions.url };
      const socket: InMemoryCdpSocket = new InMemoryCdpSocket(method => {
        onCommand?.(socket, method, round);
        switch (method) {
          case 'Target.createTarget': return { targetId: page.targetId };
          case 'Target.attachToTarget': return { sessionId: `session-${round}` };
          case 'Target.getTargets': return { targetInfos: [page] };
          default: return {};
        }
      });
      sockets.push(socket);
      return socket;
    },
  });
  return { surface, sockets, disconnected };
}

function emitActivity(socket: InMemoryCdpSocket): void {
  socket.pushServerEvent('Runtime.consoleAPICalled', { type: 'log', args: [{ value: 'first page' }] });
  socket.pushServerEvent('Network.requestWillBeSent', { requestId: '1', request: { url: createOptions.url } });
}

describe('remote browser session recovery', () => {
  it('drops lost targets and settles pending commands on each peer disconnect', async () => {
    const { surface, sockets, disconnected } = remoteBrowser();
    for (let round = 1; round <= 4; round++) {
      await surface.createContentWindow(createOptions);
      const socket = sockets.at(-1)!;
      expect((await surface.listTabs()).map(tab => tab.tabId)).toEqual([`page-${round}`]);
      const pending = surface.listTabs();
      socket.close();
      await expect(pending).rejects.toThrow('CDP connection closed');
      expect(surface.hasContentWindow()).toBe(false);
      expect(socket.listenerCount).toBe(0);
      expect(disconnected).toHaveBeenCalledTimes(round);
    }
  });

  it('attaches a fresh CDP session when the restarted browser reuses a target id', async () => {
    const { surface, sockets } = remoteBrowser(() => 'reused');
    await surface.createContentWindow(createOptions);
    sockets[0]!.close();
    await surface.createContentWindow(createOptions);
    expect(sockets[1]!.sent.find(command => command.method === 'Page.navigate')?.sessionId).toBe('session-2');
    await surface.destroyContentWindow();
  });

  it('does not mark a window ready when the replacement connection drops during viewport setup', async () => {
    const { surface, sockets } = remoteBrowser(undefined, (socket, method, round) => {
      if (round === 2 && method === 'Emulation.setDeviceMetricsOverride') socket.close();
    });
    await surface.createContentWindow(createOptions);
    sockets[0]!.close();
    const blank = { ...createOptions, url: 'about:blank' };
    await expect(surface.createContentWindow(blank)).rejects.toThrow('CDP connection closed');
    expect(surface.hasContentWindow()).toBe(false);
    await surface.createContentWindow(blank);
    expect(surface.hasContentWindow()).toBe(true);
    expect((await surface.listTabs()).map(tab => tab.tabId)).toEqual(['page-3']);
    await surface.destroyContentWindow();
  });

  it('retires the old frame consumer and accepts a new one after disconnect', async () => {
    const { surface, sockets } = remoteBrowser();
    const previous = vi.fn();
    const current = vi.fn();
    await surface.createContentWindow(createOptions);
    await surface.startScreencast(previous);
    const frame = { sessionId: 1, data: 'AAA=' };
    sockets[0]!.pushServerEvent('Page.screencastFrame', frame);
    expect(previous).toHaveBeenCalledOnce();
    sockets[0]!.close();
    await surface.createContentWindow(createOptions);
    sockets[1]!.pushServerEvent('Page.screencastFrame', frame);
    await surface.startScreencast(current);
    sockets[1]!.pushServerEvent('Page.screencastFrame', frame);
    expect(previous).toHaveBeenCalledOnce();
    expect(current).toHaveBeenCalledOnce();
    await surface.destroyContentWindow();
  });

  it('clears observations on explicit close without notifying the disconnect handler', async () => {
    const { surface, sockets, disconnected } = remoteBrowser();
    await surface.createContentWindow(createOptions);
    emitActivity(sockets[0]!);
    expect(await surface.consoleLogs()).toHaveLength(1);
    expect(await surface.networkLogs()).toHaveLength(1);
    await surface.destroyContentWindow();
    await surface.destroyContentWindow();
    expect(disconnected).not.toHaveBeenCalled();
    expect(sockets[0]!.listenerCount).toBe(0);
    expect([await surface.consoleLogs(), await surface.networkLogs()]).toEqual([[], []]);
  });

  it('reconnects the runtime with one fresh session and no observations from the lost page', async () => {
    const root = await mkdtemp(join(tmpdir(), 'browser-reconnect-'));
    const storage = createStorageService({ baseDir: root, dataLocalDir: root });
    const db = new BrowserDatabase(storage);
    const values = new Map([['desktop.workbenchBrowserEnabled', 'true']]);
    const settings = {
      get: (key: string) => values.get(key) ?? null,
      save: (key: string, value: string) => { values.set(key, value); },
      delete: (key: string) => values.delete(key),
      listByPrefix: () => [],
      deleteByPrefix: () => 0,
      getSecret: async () => null,
      saveSecret: async () => undefined,
      deleteSecret: async () => false,
    };
    const { surface, sockets } = remoteBrowser();
    const events: string[] = [];
    const service = new BrowserRuntimeService({
      surface, settings, db, platform: 'linux', featureFlags: { isEnabled: () => true },
      emit: event => { events.push(event); },
    });
    try {
      const first = await service.openSession({ url: createOptions.url });
      expect(first).toMatchObject({ activeTabId: 'page-1', chatSessionId: null });
      emitActivity(sockets[0]!);
      expect(await service.consoleLogs(first.id)).toHaveLength(1);
      expect(await service.networkLogs(first.id)).toHaveLength(1);
      sockets[0]!.close();
      const next = await service.reconnectRemote(first.id);
      expect(next.id).not.toBe(first.id);
      expect(next).toMatchObject({ url: first.url, activeTabId: 'page-2', chatSessionId: null, alive: true });
      expect(getActive(db)?.id).toBe(next.id);
      expect(listHistory(db, next.id, null)).toHaveLength(1);
      expect(events.filter(event => event === 'browser:closed')).toHaveLength(1);
      expect((await service.reconnectRemote(next.id)).id).toBe(next.id);
      expect(sockets).toHaveLength(2);
      expect([await service.consoleLogs(next.id), await service.networkLogs(next.id)]).toEqual([[], []]);
      emitActivity(sockets[1]!);
      expect(await service.consoleLogs(next.id)).toHaveLength(1);
      expect(await service.networkLogs(next.id)).toHaveLength(1);
      await service.closeSession();
      expect(getActive(db)).toBeUndefined();
    } finally {
      service.dispose();
      storage.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
});
