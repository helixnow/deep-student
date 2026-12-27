import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { definePlugin } from '../../../host/kernel/api.ts';
import { ContractSet } from '../../../host/kernel/contracts.ts';
import { serveImportedHost, type HostTransport } from '../../../host/kernel/serve.ts';
import { createWebHostGateway, type WebHostGateway } from '../gateway.ts';

const source = vi.hoisted(() => ({ pulls: 0, closed: 0 }));
const range = new Uint8Array([7, 8, 9]);
const admission = new EventEmitter();

// Exercise the real protocol service and Web bridge with a deterministic streaming producer.
vi.mock('../../../host/kernel/connection.ts', () => ({
  serveHost(transport: HostTransport) {
    const plugin = definePlugin({
      meta: { id: 'fixture.stream' },
      apply(ctx) {
        ctx.protocols.register('bilistream', async ({ signal }) => {
          admission.emit('started', signal);
          await once(signal!, 'abort');
          throw signal!.reason;
        });
        ctx.protocols.register('pdfstream', () => ({
          status: 206, headers: { 'Content-Length': String(range.length) }, body: range,
        }));
        ctx.protocols.register('filestream', () => ({
          status: 206,
          headers: { 'Content-Length': '3' },
          body: (async function* () {
            const buffer = new Uint8Array(1);
            try {
              for (let n = 1; n <= 3; n++) {
                source.pulls++;
                buffer[0] = n;
                yield buffer;
              }
            } finally {
              source.closed++;
            }
          })(),
        }));
      },
    });
    return serveImportedHost(transport, {
      contracts: () => new ContractSet([]),
      installs: async () => [{ plugin }],
    });
  },
}));

class SlowResponse extends Writable {
  readonly parts: Buffer[] = [];
  release?: () => void;
  status?: number;
  constructor() { super({ highWaterMark: 1 }); }
  writeHead(status: number) { this.status = status; }
  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: () => void) {
    this.parts.push(chunk);
    this.release = callback;
    this.emit('part');
  }
}

let gateway: WebHostGateway | undefined;
afterEach(async () => {
  if (!gateway) return;
  await gateway.shutdown();
  rmSync(gateway.appDataDir, { recursive: true, force: true });
  gateway = undefined;
});

async function openGateway() {
  source.pulls = source.closed = 0;
  gateway = createWebHostGateway({
    repoRoot: process.cwd(),
    appDataDir: mkdtempSync(join(tmpdir(), 'stream-flow-')),
    localOrigin: 'http://127.0.0.1:0',
    log: () => undefined,
  });
  await gateway.ready;
  return gateway;
}

function requestFor(method: string) {
  return Object.assign(new EventEmitter(), { method, headers: { range: 'bytes=0-2' } }) as IncomingMessage;
}

async function start() {
  const gateway = await openGateway();
  const request = requestFor('GET');
  const response = new SlowResponse();
  const first = once(response, 'part');
  const finished = gateway.handleProtocolHttp('filestream', 'sample.bin',
    request, response as unknown as ServerResponse);
  await first;
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(response.status).toBe(206);
  expect(source.pulls).toBe(1);
  expect(response.writableNeedDrain).toBe(true);
  return { request, response, finished };
}

it('pulls the next chunk only after drain and preserves the producer’s reused bytes', async () => {
  const { response, finished } = await start();
  for (const index of [2, 3]) {
    const next = once(response, 'part');
    response.release!();
    await next;
    expect(source.pulls).toBe(index);
  }
  response.release!();
  await finished;
  expect([...Buffer.concat(response.parts)]).toEqual([1, 2, 3]);
  expect(source.closed).toBe(1);
  expect(gateway?.pendingProtocolCount?.()).toBe(0);
  expect(response.listenerCount('drain')).toBe(0);
});

it.each(['close', 'aborted'])('releases the paused iterator on %s without another read', async event => {
  const { response, request, finished } = await start();
  if (event === 'close') response.destroy();
  else request.emit('aborted');
  await finished;
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(source).toEqual({ pulls: 1, closed: 1 });
  expect(gateway?.pendingProtocolCount?.()).toBe(0);
  expect(response.listenerCount('drain')).toBe(0);
  expect(request.listenerCount('aborted')).toBe(0);
});

it.each(['GET', 'HEAD'])('sends an owned %s range without another allocation or extra reads', async method => {
  const gateway = await openGateway();
  const response = new SlowResponse();
  const end = vi.spyOn(response, 'end');
  await gateway.handleProtocolHttp('pdfstream', 'sample.pdf', requestFor(method), response as unknown as ServerResponse);
  expect(response.status).toBe(206);
  expect(end).toHaveBeenCalledOnce();
  if (method === 'GET') expect(end.mock.calls[0]?.[0]).toBe(range);
  else expect(response.parts).toHaveLength(0);
  response.release?.();
  expect(gateway.pendingProtocolCount?.()).toBe(0);
});

it('aborts queued work on disconnect before a response or a first chunk exists', async () => {
  const gateway = await openGateway();
  const req = requestFor('GET');
  const res = new SlowResponse();
  const started = once(admission, 'started');
  const finished = gateway.handleProtocolHttp('bilistream', 'queued', req, res as unknown as ServerResponse);
  const [signal] = await started;
  req.emit('aborted');
  expect(signal.aborted).toBe(true);
  await finished;
  expect(res.status).toBeUndefined();
  expect(gateway.pendingProtocolCount?.()).toBe(0);
  expect(res.listenerCount('close')).toBe(0);
});
