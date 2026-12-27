import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { MessageChannelMain, utilityProcess, type Session } from 'electron';
import { definePlugin, type ProtocolReply } from '../../host/kernel/api.ts';
import { ContractSet } from '../../host/kernel/contracts.ts';
import { serveImportedHost } from '../../host/kernel/serve.ts';
import { messagePortTransport } from '../../host/kernel/transports.ts';
import { HostSupervisor } from '../shell/host.ts';
import { installProtocols, type ProtocolDeps } from '../shell/protocols.ts';

// Keep the real message queue, structured cloning and port close events.
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  const { MessageChannel } = await import('node:worker_threads');
  return {
    utilityProcess: { fork: vi.fn(() => Object.assign(new EventEmitter(), { postMessage: vi.fn(), kill: vi.fn() })) },
    MessageChannelMain: vi.fn(function () {
      const { port1, port2 } = new MessageChannel();
      const client = Object.assign(new EventEmitter(), {
        postMessage: vi.fn((data: unknown) => port1.postMessage(data)),
        start: () => port1.start(),
        close: () => port1.close(),
      });
      port1.on('message', data => client.emit('message', { data }));
      port1.on('close', () => client.emit('close'));
      return { port1: client, port2 };
    }),
  };
});

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await cleanup?.();
  cleanup = undefined;
  vi.clearAllMocks();
});

function setup(boot?: Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-stream-'));
  const events = new EventEmitter();
  let pulls = 0;
  let released = 0;
  const signals: AbortSignal[] = [];
  const plugin = definePlugin({
    meta: { id: 'fixture.reader' },
    apply(ctx) {
      ctx.protocols.register('filestream', async (req): Promise<ProtocolReply> => {
        const signal = req.signal!;
        signals.push(signal);
        events.emit('started');
        if (req.url.endsWith('/queued')) {
          await once(signal, 'abort');
          throw signal.reason;
        }
        if (req.url.endsWith('/whole')) {
          return { status: 200, headers: {}, body: Uint8Array.of(7) };
        }
        return {
          status: 206, headers: { 'content-range': 'bytes 0-2/3' },
          body: (async function* () {
            const bytes = new Uint8Array(1);
            try {
              if (req.url.endsWith('/reading')) {
                events.emit('reading');
                await once(signal, 'abort');
                signal.throwIfAborted();
              }
              for (let i = 1; i <= 3; i++) {
                pulls++;
                bytes[0] = i;
                yield bytes;
                if (req.url.endsWith('/error')) throw new Error('read failed');
              }
            } finally {
              released++;
              events.emit('released');
            }
          })(),
        };
      });
    },
  });
  const host = new HostSupervisor({
    entry: 'host.ts', args: [],
    handshake: { appDataDir: dir, appVersion: '1', platform: 'linux', debug: true },
    onEvent: vi.fn(), onShellRequest: async () => null, onUnavailable: vi.fn(), log: vi.fn(),
    onUnexpectedExit: () => false,
  });
  host.start();
  const child = vi.mocked(utilityProcess.fork).mock.results.at(-1)!.value;
  const { port1, port2 } = vi.mocked(MessageChannelMain).mock.results.at(-1)!.value;
  const server = serveImportedHost(messagePortTransport(port2), {
    contracts: () => new ContractSet([]),
    installs: async () => { await boot; return [{ plugin }]; },
    exit: code => child.emit('exit', code),
  });
  cleanup = async () => {
    await server.shutdown();
    port1.close();
    rmSync(dir, { recursive: true, force: true });
  };
  const handlers = new Map<string, (request: Request) => Promise<Response>>();
  const session = { protocol: { handle: (scheme: string, handler: (request: Request) => Promise<Response>) => handlers.set(scheme, handler) } };
  installProtocols(session as unknown as Session, { host, platform: 'linux' } as ProtocolDeps);
  const get = (name: string, options: RequestInit = {}) => handlers.get('filestream')!(
    new Request('filestream://localhost/' + name, { headers: { range: 'bytes=0-' }, ...options }),
  );
  const post: ReturnType<typeof vi.fn> = port1.postMessage;
  return {
    get, events, signals, host, server, port: port1,
    counts: () => ({ pulls, released }),
    posted: () => post.mock.calls.map(([frame]) => (frame as { kind: string }).kind),
  };
}

it('keeps only one unconsumed chunk in flight and preserves legacy whole-body replies', async () => {
  const { get, counts, posted } = setup();
  const response = await get('video');
  expect(response.status).toBe(206);
  expect(response.headers.get('content-range')).toBe('bytes 0-2/3');
  // Receiving a second response proves that both event loops progressed.
  expect(new Uint8Array(await (await get('whole')).arrayBuffer())).toEqual(Uint8Array.of(7));
  expect(counts()).toEqual({ pulls: 1, released: 0 });
  expect(posted()).not.toContain('protocol-ready');
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(Uint8Array.of(1, 2, 3));
  expect(counts()).toEqual({ pulls: 3, released: 1 });
  expect(posted().filter(k => k === 'protocol-ready')).toHaveLength(3);
});

it('drops a request cancelled during startup instead of replaying it after ready', async () => {
  let resume!: () => void;
  const { get, posted, signals } = setup(new Promise<void>(resolve => { resume = resolve; }));
  const abort = new AbortController();
  const pending = get('video', { signal: abort.signal });
  abort.abort();
  resume();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  await get('whole');
  expect(posted()).toEqual(['handshake', 'protocol']);
  expect(signals).toHaveLength(1);
});

it('cancels pending admission before headers and a blocked first read after headers', async () => {
  const { get, events, signals, counts } = setup();
  const beforeHead = new AbortController();
  const started = once(events, 'started');
  const pending = get('queued', { signal: beforeHead.signal });
  await started;
  const stopped = once(signals[0]!, 'abort');
  beforeHead.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  await stopped;
  const reading = once(events, 'reading');
  const page = new AbortController();
  const response = await get('reading', { signal: page.signal });
  await reading;
  const released = once(events, 'released');
  page.abort();
  await expect(response.arrayBuffer()).rejects.toMatchObject({ name: 'AbortError' });
  await released;
  expect(counts()).toEqual({ pulls: 0, released: 1 });
});

it('releases 50 abandoned seeks without advancing or cancelling a sibling request', async () => {
  const { get, counts, signals, posted } = setup();
  const playing = await get('video');
  const requests = Array.from({ length: 50 }, () => new AbortController());
  const responses = await Promise.all(requests.map(({ signal }) => get('video', { signal })));
  const cancelled = signals.slice(1).map(signal => once(signal, 'abort'));
  await Promise.all(responses.map(async (response, i) => {
    if (i % 2) await response.body!.cancel();
    requests[i]!.abort();
  }));
  await Promise.all(cancelled);
  expect(counts()).toEqual({ pulls: 51, released: 50 });
  expect(posted().filter(k => k === 'protocol-cancel')).toHaveLength(50);
  expect(signals[0]!.aborted).toBe(false);
  expect(new Uint8Array(await playing.arrayBuffer())).toEqual(Uint8Array.of(1, 2, 3));
  expect(counts()).toEqual({ pulls: 53, released: 51 });
});

it.each(['disconnect', 'shutdown'])('interrupts an unread stream on %s', async mode => {
  const { get, port, host, events, counts } = setup();
  const response = await get('video');
  const released = once(events, 'released');
  if (mode === 'disconnect') port.close();
  else await host.shutdown();
  await released;
  await expect(response.arrayBuffer()).rejects.toThrow(/disconnected|exited/);
  expect(counts()).toEqual({ pulls: 1, released: 1 });
});

it('bounds abandoned streams even without explicit cancellation', async () => {
  const { get, server, counts, events } = setup();
  await server.ready;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const response = await get('video');
  const released = once(events, 'released');
  vi.advanceTimersByTime(5 * 60_000);
  await released;
  vi.useRealTimers();
  await expect(response.arrayBuffer()).rejects.toThrow('Protocol consumer timed out');
  expect(counts()).toEqual({ pulls: 1, released: 1 });
});

it('propagates a truncated read as an error and stops a header-only response', async () => {
  const { get, events, signals } = setup();
  await expect((await get('error')).arrayBuffer()).rejects.toThrow('read failed');
  const released = once(events, 'released');
  expect((await get('video', { method: 'HEAD' })).body).toBeNull();
  await released;
  expect(signals.at(-1)?.aborted).toBe(true);
});
