// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { answerDeviceProbe } from './device-probe-fixture.ts';
import type { MainToRenderer } from '../../electron/shell/bridge-messages.ts';
import { bootstrapWebClient } from '../client/bootstrap.ts';

class FakeSocket extends EventTarget {
  static readonly OPEN = 1;
  static readonly CONNECTING = 0;
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: Array<string | ArrayBuffer> = [];
  constructor(_url: string) {
    super();
    FakeSocket.instances.push(this);
  }
  send(data: string | ArrayBuffer) {
    if (!answerDeviceProbe(this, data)) this.sent.push(data);
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event('open'));
  }
  message(message: MainToRenderer) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
  }
  reply(callbackId: number, otherId: number, value: unknown) {
    this.message({
      type: 'result',
      callbackId,
      otherId,
      body: { kind: 'json', data: JSON.stringify(value) },
    });
  }
  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
}

const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

describe('WebUI bootstrap recovery reload & diagnostic export side effects', () => {
  let frame: HTMLIFrameElement;
  let fetchMock: ReturnType<typeof vi.fn>;
  let reloadMock: ReturnType<typeof vi.fn>;
  let proxyWindow: Window;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    frame = document.createElement('iframe');
    document.body.appendChild(frame);
    reloadMock = vi.fn();
    const rawWin = frame.contentWindow!;
    const fakeLocation = {
      protocol: 'http:',
      host: '127.0.0.1:4173',
      href: 'http://127.0.0.1:4173/',
      origin: 'http://127.0.0.1:4173',
      pathname: '/',
      search: '',
      hash: '',
      reload: reloadMock,
    };
    const overrides = new Map<PropertyKey, unknown>();
    proxyWindow = new Proxy(rawWin, {
      get(target, prop) {
        if (prop === 'location') return fakeLocation;
        if (overrides.has(prop)) return overrides.get(prop);
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
      set(target, prop, value) {
        overrides.set(prop, value);
        return Reflect.set(target, prop, value);
      },
      defineProperty(target, prop, descriptor) {
        if ('value' in descriptor) overrides.set(prop, descriptor.value);
        return Reflect.defineProperty(target, prop, descriptor);
      },
    });
    vi.stubGlobal('window', proxyWindow);
    vi.stubGlobal('document', frame.contentDocument!);
    FakeSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeSocket);
    fetchMock = vi.fn().mockResolvedValue({ status: 200, ok: true });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    frame.remove();
  });

  it('registers a top-level host://webui-reload listener without UiKernel and reloads the page', async () => {
    const client = bootstrapWebClient();
    await flush();
    expect(FakeSocket.instances).toHaveLength(1);
    const socket = FakeSocket.instances[0]!;
    socket.open();
    await client.connected;
    await flush();

    // Bootstrap itself must have sent plugin:event|listen for host://webui-reload
    const listenFrame = socket.sent
      .filter((entry): entry is string => typeof entry === 'string')
      .map((raw) => JSON.parse(raw) as { cmd?: string; callback?: number; error?: number; payload?: { data?: string } })
      .find((msg) => msg.cmd === 'plugin:event|listen' && msg.payload?.data?.includes('host://webui-reload'));

    expect(listenFrame).toBeDefined();
    const args = JSON.parse(listenFrame!.payload!.data!) as { event: string; handler: number };
    expect(args.event).toBe('host://webui-reload');

    socket.message({
      type: 'listen-js',
      event: 'host://webui-reload',
      eventId: 77,
      target: { kind: 'Any' },
      handlerId: args.handler,
    });
    socket.reply(listenFrame!.callback!, listenFrame!.error!, 77);
    await flush();

    socket.message({
      type: 'emit-js',
      event: 'host://webui-reload',
      payload: JSON.stringify({ reason: 'process-restart' }),
      ids: [77],
    });
    await flush();

    expect(reloadMock).toHaveBeenCalledTimes(1);
  });

  it('triggers browser download for export_startup_recovery_report and export_startup_recovery_incident via args.destination', async () => {
    const client = bootstrapWebClient();
    await flush();
    const socket = FakeSocket.instances[0]!;
    socket.open();
    await client.connected;
    await flush();

    const clickedHrefs: Array<{ href: string; download: string }> = [];
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tagName: string, options?: ElementCreationOptions) => {
      const el = origCreateElement(tagName, options);
      if (tagName.toLowerCase() === 'a') {
        vi.spyOn(el as HTMLAnchorElement, 'click').mockImplementation(() => {
          clickedHrefs.push({
            href: el.getAttribute('href') ?? '',
            download: (el as HTMLAnchorElement).download,
          });
        });
      }
      return el;
    }) as typeof document.createElement);

    const internals = (window as unknown as {
      __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
    }).__TAURI_INTERNALS__;

    for (const [cmd, exportId, fileName, extraArgs] of [
      ['export_startup_recovery_report', 'exp-report-1', 'deep-student-recovery-diagnostic.json', {}],
      ['export_startup_recovery_incident', 'exp-incident-2', 'deep-student-recovery-inc1.zip', { incidentId: 'inc1' }],
    ] as const) {
      const stagedPath = `/tmp/web-exports/${fileName}`;
      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ path: stagedPath, exportId, fileName }),
      });

      const preparedPath = await internals.invoke('plugin:dialog|save', {
        options: { defaultPath: fileName },
      });
      expect(preparedPath).toBe(stagedPath);

      const exportPromise = internals.invoke(cmd, {
        ...extraArgs,
        destination: stagedPath,
      });
      await flush();

      const sentMsg = socket.sent
        .filter((entry): entry is string => typeof entry === 'string')
        .map((raw) => JSON.parse(raw) as { cmd?: string; callback?: number; error?: number })
        .reverse()
        .find((msg) => msg.cmd === cmd);
      expect(sentMsg).toBeDefined();

      socket.reply(sentMsg!.callback!, sentMsg!.error!, stagedPath);
      await expect(exportPromise).resolves.toBe(stagedPath);
    }

    expect(clickedHrefs).toEqual([
      {
        href: '/api/files/export?exportId=exp-report-1',
        download: 'deep-student-recovery-diagnostic.json',
      },
      {
        href: '/api/files/export?exportId=exp-incident-2',
        download: 'deep-student-recovery-inc1.zip',
      },
    ]);
  });
});
