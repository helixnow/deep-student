import { existsSync, mkdtempSync, promises as fs } from 'node:fs';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MainToRenderer } from '../../electron/shell/bridge-messages.ts';
import { ShellRuntime } from '../../electron/shell/runtime.ts';
import { FsScope } from '../../electron/shell/scope.ts';
import {
  STAGED_UPLOAD_MAX_BYTES,
  STAGED_UPLOAD_MEDIA_MAX_BYTES,
  takeStagedUpload,
} from '../../host/platform/storage/staged-upload.ts';
import type { WebSocketConnection } from '../server/ws.ts';
import { decodeMainMessage, encodeRendererMessage } from '../shared/wire.ts';

const observed = vi.hoisted(() => ({
  hostMessages: [] as Array<{ kind: string; id?: string; args?: unknown; argsJson?: string }>,
  send: (_message: unknown) => {},
}));
// Keep the real gateway, ShellRuntime and file IO, without booting databases or background jobs.
vi.mock('../../host/kernel/connection.ts', () => ({
  serveHost: (transport: { onMessage: (fn: (msg: { kind: string }) => void) => void; send: (msg: unknown) => void }) => {
    observed.send = transport.send;
    transport.onMessage((msg) => {
      observed.hostMessages.push(msg);
      if (msg.kind === 'handshake') transport.send({ kind: 'ready' });
    });
    return { ready: Promise.resolve({}), shutdown: async () => undefined };
  },
}));

import { createWebHostGateway, type WebHostGateway } from '../server/gateway.ts';

class ResponseSink extends Writable {
  headersSent = false;
  statusCode = 0;
  body = '';
  disposition?: string;
  writeHead(status: number, headers: Record<string, string> = {}) {
    this.statusCode = status;
    this.headersSent = true;
    this.disposition = headers['Content-Disposition'];
    return this;
  }
  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    this.body += chunk.toString();
    callback();
  }
  response() { return this as unknown as ServerResponse; }
}

class TabSocket implements WebSocketConnection {
  open = true;
  readonly messages: MainToRenderer[] = [];
  private messageListener?: (data: string | Uint8Array) => void;
  private closeListener?: () => void;
  send(data: string | Uint8Array) { this.messages.push(decodeMainMessage(data)); }
  close() { this.open = false; this.closeListener?.(); }
  onMessage(listener: (data: string | Uint8Array) => void) { this.messageListener = listener; }
  onClose(listener: () => void) { this.closeListener = listener; }
  invoke(cmd: string, args: unknown, callback = 1, headers: Record<string, string> = {}) {
    this.messageListener?.(encodeRendererMessage({
      type: 'invoke', cmd, callback, error: callback + 1, headers,
      payload: { contentType: 'application/json', data: JSON.stringify(args) },
    }));
  }
  async result(callback = 1) {
    await vi.waitFor(() => expect(this.messages.some((msg) => msg.type === 'result' && (msg.callbackId === callback || msg.callbackId === callback + 1))).toBe(true));
    const result = this.messages.find((msg) => msg.type === 'result' && (msg.callbackId === callback || msg.callbackId === callback + 1));
    if (result?.type !== 'result' || result.body.kind !== 'json') throw new Error('missing JSON result');
    return { ok: result.callbackId === callback, value: JSON.parse(result.body.data) as unknown };
  }
}

describe('gateway temporary IO lifecycle', () => {
  let gateway: WebHostGateway | undefined;
  let root: string | undefined;
  const env = { ...process.env };

  afterEach(async () => {
    await gateway?.shutdown();
    gateway = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (root) await rm(root, { recursive: true, force: true });
    root = undefined;
    observed.hostMessages.length = 0;
    process.env = { ...env };
  });

  async function start(maxStageUploadBytes?: number) {
    root = mkdtempSync(join(tmpdir(), 'b03-gateway-'));
    gateway = createWebHostGateway({ repoRoot: process.cwd(), appDataDir: join(root, 'data'), localOrigin: 'http://localhost', maxStageUploadBytes, log: () => undefined });
    await gateway.ready;
    return gateway;
  }

  async function stage(gw: WebHostGateway, name: string, chunks = [Buffer.from('notes')]) {
    const res = new ResponseSink();
    const req = Readable.from(chunks) as unknown as IncomingMessage;
    await gw.handleStageUpload(name, req, res.response());
    expect(res.statusCode).toBe(200);
    const result = JSON.parse(res.body) as { stagedUploadId: string };
    expect(result).toEqual({ stagedUploadId: expect.stringMatching(/^[a-f0-9]{32}$/) });
    return result.stagedUploadId;
  }

  it.each([
    ['course\\Aux.notes.pdf', '_Aux.notes.pdf'],
    ['COM¹.csv', '_COM¹.csv'],
    ['course/COM10.csv', 'COM10.csv'],
    ['笔记'.repeat(40) + '.pdf', '笔记'.repeat(32) + '笔.pdf'],
    ['a'.repeat(199) + ' notes', 'a'.repeat(199)],
  ])('uses the same portable name for staged and exported files (case %#)', async (name, expected) => {
    const gw = await start();
    const prepared = new ResponseSink();
    await gw.handlePrepareSave(JSON.stringify({ defaultPath: name }), prepared.response());
    expect(prepared.statusCode).toBe(200);
    const target = JSON.parse(prepared.body) as { path: string; fileName: string };
    expect(target.fileName).toBe(expected);
    expect(basename(target.path)).toBe(expected);

    const upload = takeStagedUpload(await stage(gw, name));
    try {
      expect(upload.name()).toBe(expected);
      expect(basename(upload.path())).toBe(expected);
      expect(await readFile(upload.path(), 'utf8')).toBe('notes');
    } finally { upload.dispose(); }
    expect(existsSync(dirname(upload.path()))).toBe(false);
  });

  it('keeps a portable ASCII download fallback when a translated title leaves a device name', async () => {
    const gw = await start();
    const name = '课程AUX.pdf';
    const prepared = new ResponseSink();
    await gw.handlePrepareSave(JSON.stringify({ defaultPath: name }), prepared.response());
    const target = JSON.parse(prepared.body) as { path: string; exportId: string };
    await writeFile(target.path, 'course');
    const download = new ResponseSink();
    await gw.handleDownloadExport(target.exportId, download.response());
    expect(download.statusCode).toBe(200);
    expect(download.disposition).toBe(
      `attachment; filename="deep-student-export.pdf"; filename*=UTF-8''${encodeURIComponent(name)}`,
    );
    expect(download.body).toBe('course');
  });

  it('streams a multi-chunk upload without expanding file or asset permissions', async () => {
    const gw = await start();
    const allowFile = vi.spyOn(FsScope.prototype, 'allowFile');
    const allowDirectory = vi.spyOn(FsScope.prototype, 'allowDirectory');
    const chunk = Buffer.alloc(256 * 1024, 7);
    const id = await stage(gw, 'test.bin', Array.from({ length: 24 }, () => chunk));
    const file = takeStagedUpload(id);
    try {
      expect(file.path()).not.toContain(id);
      expect(file.size()).toBe(24 * chunk.length);
      expect((await readFile(file.path())).equals(Buffer.alloc(file.size(), 7))).toBe(true);
      expect(allowFile).not.toHaveBeenCalled();
      expect(allowDirectory).not.toHaveBeenCalled();
    } finally { file.dispose(); }
  });

  function uploadRequest(chunks: Iterable<Uint8Array>, type?: string, length?: number): IncomingMessage {
    const source = Readable.from(chunks) as unknown as IncomingMessage;
    source.headers = {};
    if (type) source.headers['content-type'] = type;
    if (length !== undefined) source.headers['content-length'] = String(length);
    return source;
  }

  it('replays a media header split across chunks exactly once', async () => {
    const gw = await start();
    const bytes = Buffer.alloc(4096, 17);
    bytes.write('\x00\x00\x00\x20ftypisom', 'latin1');
    const req = uploadRequest([bytes.subarray(0, 6), bytes.subarray(6, 9), bytes.subarray(9)], 'video/mp4');
    const res = new ResponseSink();
    await gw.handleStageUpload('holiday.MP4', req, res.response());
    expect(res.statusCode).toBe(200);
    const file = takeStagedUpload(JSON.parse(res.body).stagedUploadId);
    try { expect(await readFile(file.path())).toEqual(bytes); }
    finally { file.dispose(); }
  });

  it.each([
    ['lecture.mp4', 'video/mp4; codecs=avc1', '\x00\x00\x00\x20ftypisom'],
    ['audio.wav', 'application/octet-stream', 'RIFF\x00\x00\x00\x00WAVE'],
    ['audio.mka', 'audio/x-matroska', '\x1a\x45\xdf\xa3'],
    ['lecture.OGV', 'video/ogg', 'OggS'],
    ['video.mpg', 'video/mpeg', '\x00\x00\x01\xba'],
    ['video.mpeg', undefined, '\x00\x00\x01\xb3'],
  ])('streams %s beyond 200 MiB without buffering the complete body', async (name, type, signature) => {
    const gw = await start();
    // Count writes instead of reserving a multi-GiB test file. Detect a read-ahead
    // regression at the third chunk, before it could allocate the entire payload.
    const chunk = Buffer.alloc(4 * 1024 * 1024);
    chunk.write(signature, 'latin1');
    let written = 0;
    const sink = {
      async writeFile(bytes: Uint8Array) { written += bytes.length; },
      async sync() {},
      async close() {},
    };
    vi.spyOn(fs, 'open').mockResolvedValue(sink as unknown as Awaited<ReturnType<typeof fs.open>>);
    function* body(size: number) {
      for (let offset = 0; offset < size; offset += chunk.length) {
        if (offset - written > chunk.length * 2) throw new Error('Upload read ahead of disk writes');
        yield chunk.subarray(0, Math.min(chunk.length, size - offset));
      }
    }
    const total = name.endsWith('.mp4') ? STAGED_UPLOAD_MEDIA_MAX_BYTES : 224 * 1024 * 1024;
    const response = new ResponseSink();
    await gw.handleStageUpload(name, uploadRequest(body(total), type), response.response());
    expect(response.statusCode).toBe(200);
    expect(written).toBe(total);
    const receipt = JSON.parse(response.body);
    expect(receipt).toEqual({ stagedUploadId: expect.stringMatching(/^[a-f0-9]{32}$/) });
    const file = takeStagedUpload(receipt.stagedUploadId);
    const dir = dirname(dirname(file.path()));
    try { expect(file.size()).toBe(total); }
    finally { file.dispose(); }
    if (total === STAGED_UPLOAD_MEDIA_MAX_BYTES) {
      written = 0;
      const overflow = new ResponseSink();
      await gw.handleStageUpload(name, uploadRequest(body(total + 1), type), overflow.response());
      expect(overflow.statusCode).toBe(413);
      expect(written).toBe(total);
      expect(await readdir(dir)).toEqual([]);
    }
  });

  it.each([
    ['paper.pdf', 'video/mp4', '\x00\x00\x00\x20ftypisom'],
    ['image.png', 'application/octet-stream', '\x00\x00\x00\x20ftypisom'],
    ['image.mp4', 'image/jpeg', '\x00\x00\x00\x20ftypisom'],
    ['scan.mp4', 'video/mp4', '\x89PNG\r\n\x1a\n'],
    ['cover.mp4', 'application/octet-stream', '\x00\x00\x00\x20ftypavif'],
    ['report.mpg', 'video/mpeg', '%PDF-1.7'],
    ['archive.ogv', 'video/ogg', 'PK\x03\x04'],
  ])('keeps the document limit for %s with %s metadata', async (name, type, signature) => {
    const gw = await start();
    const prefix = Buffer.alloc(512);
    prefix.write(signature, 'latin1');
    const res = new ResponseSink();
    const open = vi.spyOn(fs, 'open');
    await gw.handleStageUpload(name, uploadRequest([prefix], type, STAGED_UPLOAD_MAX_BYTES + 1), res.response());
    expect(res.statusCode).toBe(413);
    expect(res.body).toContain(String(STAGED_UPLOAD_MAX_BYTES));
    expect(open).not.toHaveBeenCalled();
  });

  it('keeps a configured upload cap even on chunked video requests', async () => {
    const gw = await start(16);
    const req = uploadRequest([Buffer.from('\x00\x00\x00\x20ftypisom', 'latin1'), Buffer.alloc(5)], 'video/mp4');
    const res = new ResponseSink();
    await gw.handleStageUpload('clip.mp4', req, res.response());
    expect(res.statusCode).toBe(413);
    expect(res.body).toContain('16 bytes');
  });

  it('sweeps idle receipts without further requests and releases the timer and pending files on shutdown', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setInterval', 'clearInterval'] });
    const timers = vi.getTimerCount();
    const gw = await start();
    const first = await stage(gw, 'old.zip');
    const held = takeStagedUpload(await stage(gw, 'held.zip'));
    const dir = dirname(dirname(held.path()));
    const orphan = join(dir, 'f'.repeat(32) + '.part');
    await fs.mkdir(orphan);
    await writeFile(join(orphan, 'interrupted.zip'), 'partial');
    await fs.utimes(orphan, new Date(0), new Date(0));
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(existsSync(orphan)).toBe(false);
    const fresh = await stage(gw, 'fresh.zip');
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect((await readdir(dir)).length).toBe(2);
    expect(existsSync(held.path())).toBe(true);
    expect(() => takeStagedUpload(first)).toThrow(/expired/);
    held.dispose();
    await gw.shutdown();
    gateway = undefined;
    expect(vi.getTimerCount()).toBe(timers);
    expect(() => takeStagedUpload(fresh)).toThrow(/expired/);
    expect(await readdir(dir)).toEqual([]);
  });

  it.each([
    ['plugin:manager|install', 'study.dspack'], ['import_apkg_to_library', '复习.apkg'],
  ])('resolves one private file through %s and releases it when the command settles', async (cmd, name) => {
    const gw = await start();
    const id = await stage(gw, name);
    const tab = new TabSocket();
    gw.attachWebSocket(tab);
    tab.invoke(cmd, { path: `dstu-staged:${id}` });
    const invoke = observed.hostMessages.at(-1)!;
    const { path } = invoke.args as { path: string };
    expect(JSON.parse(invoke.argsJson!)).toEqual({ path });
    expect(basename(path)).toBe(name);
    expect(await readFile(path, 'utf8')).toBe('notes');
    expect(() => takeStagedUpload(id)).toThrow(/expired/);
    observed.send({ kind: 'result', id: invoke.id, ok: false, error: `Cannot open ${path}` });
    const result = await tab.result();
    expect(result.ok).toBe(false);
    expect(String(result.value)).not.toContain(root);
    expect(String(result.value)).not.toContain(basename(dirname(path)));
    expect(existsSync(path)).toBe(false);
  });

  it('releases a consumed upload when its tab disconnects before a result', async () => {
    const gw = await start();
    const id = await stage(gw, 'deck.apkg');
    const tab = new TabSocket();
    gw.attachWebSocket(tab);
    tab.invoke('import_apkg_to_library', { path: `dstu-staged:${id}` });
    const { path } = observed.hostMessages.at(-1)!.args as { path: string };
    expect(existsSync(path)).toBe(true);
    tab.close();
    expect(existsSync(path)).toBe(false);
    expect(() => takeStagedUpload(id)).toThrow(/expired/);
  });

  it('releases a ZIP even if a terminal event precedes the queued reply', async () => {
    const gw = await start();
    const id = await stage(gw, 'backup.zip');
    const tab = new TabSocket();
    gw.attachWebSocket(tab);
    tab.invoke('data_governance_import_zip', { zipPath: `dstu-staged:${id}` });
    const invoke = observed.hostMessages.at(-1)!;
    const { zipPath } = invoke.args as { zipPath: string };
    const job_id = 'early';
    observed.send({ kind: 'event', event: 'backup-job-progress', target: { kind: 'Any' }, payload: { job_id, status: 'completed' } });
    observed.send({ kind: 'result', id: invoke.id, ok: true, value: { job_id, status: 'queued' } });
    expect((await tab.result()).ok).toBe(true);
    expect(existsSync(zipPath)).toBe(false);
  });

  it('holds the backup ZIP through asynchronous processing and permits a password retry', async () => {
    const gw = await start();
    const id = await stage(gw, 'backup.zip');
    const tab = new TabSocket();
    gw.attachWebSocket(tab);
    for (const [callback, status] of [[1, 'failed'], [3, 'completed']] as const) {
      tab.invoke('data_governance_import_zip', { zipPath: `dstu-staged:${id}/backup.zip` }, callback);
      const invoke = observed.hostMessages.at(-1)!;
      const { zipPath } = invoke.args as { zipPath: string };
      const job_id = `job-${callback}`;
      observed.send({ kind: 'result', id: invoke.id, ok: true, value: { job_id, status: 'queued' } });
      expect((await tab.result(callback)).ok).toBe(true);
      expect(await readFile(zipPath, 'utf8')).toBe('notes');
      observed.send({ kind: 'event', event: 'backup-job-progress', target: { kind: 'Any' }, payload: { job_id, status } });
      expect(existsSync(zipPath)).toBe(status === 'failed');
    }
    expect(() => takeStagedUpload(id)).toThrow(/expired/);
  });

  it('reports a full disk without exposing the private slot or retaining an empty directory', async () => {
    const gw = await start();
    const file = takeStagedUpload(await stage(gw, 'complete.txt'));
    const dir = dirname(dirname(file.path()));
    file.dispose();
    vi.spyOn(fs, 'open').mockRejectedValueOnce(Object.assign(new Error(dir), { code: 'ENOSPC' }));
    const response = new ResponseSink();
    await gw.handleStageUpload('retry.zip', Readable.from([Buffer.from('test')]) as unknown as IncomingMessage, response.response());
    expect(response.statusCode).toBe(500);
    expect(JSON.parse(response.body)).toEqual({ error: 'No space left on device' });
    expect(await readdir(dir)).toEqual([]);
  });

  it('keeps reader failures private and removes partial uploads', async () => {
    const gw = await start();
    const file = takeStagedUpload(await stage(gw, 'complete.txt'));
    const dir = dirname(dirname(file.path()));
    file.dispose();
    const request = Readable.from((async function* () {
      yield Buffer.from('partial');
      throw new Error(`Cannot write ${dir}`);
    })()) as unknown as IncomingMessage;
    const response = new ResponseSink();
    await gw.handleStageUpload('interrupted.txt', request, response.response());
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain(dir);
    expect(await readdir(dir)).toEqual([]);
  });

  it('removes expired export files while preserving unexpired exports', async () => {
    const gw = await start();
    vi.useFakeTimers({ toFake: ['Date'] });
    const first = new ResponseSink();
    await gw.handlePrepareSave('{"defaultPath":"first.txt"}', first.response());
    const expired = JSON.parse(first.body) as { path: string; exportId: string };
    await writeFile(expired.path, 'expired contents');
    await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
    const second = new ResponseSink();
    await gw.handlePrepareSave('{"defaultPath":"second.txt"}', second.response());
    const fresh = JSON.parse(second.body) as { path: string };
    await writeFile(fresh.path, 'fresh contents');
    await vi.advanceTimersByTimeAsync(11 * 60 * 1000);
    // Existing request-triggered GC must also remove the generated slot, not just its token.
    const download = new ResponseSink();
    await gw.handleDownloadExport(expired.exportId, download.response());
    expect(download.statusCode).toBe(404);
    await expect(readFile(expired.path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(fresh.path, 'utf8')).toBe('fresh contents');
  });

  it('routes identical callback ids to their invoking tabs instead of overwriting ownership', async () => {
    const gw = await start();
    const first = new TabSocket();
    const second = new TabSocket();
    gw.attachWebSocket(first);
    gw.attachWebSocket(second);
    first.invoke('plugin:app|version', {});
    second.invoke('plugin:app|name', {});
    expect(await first.result()).toEqual({ ok: true, value: gw.config.version });
    expect(await second.result()).toEqual({ ok: true, value: gw.config.productName });
    expect(first.messages).toHaveLength(1);
    expect(second.messages).toHaveLength(1);
  });

  it('restricts native Office to local sockets and assigns the session owner at the gateway', async () => {
    const gw = await start();
    const remote = new TabSocket();
    const first = new TabSocket();
    const second = new TabSocket();
    const request = { request: { op: 'capabilities' } };
    const headers = { 'x-dstu-office-client': 'web-998877' };
    gw.attachWebSocket(remote);
    remote.invoke('office_document', request, 1, headers);
    expect(await remote.result()).toMatchObject({ ok: false });
    expect(observed.hostMessages.some(msg => msg.kind === 'invoke')).toBe(false);

    gw.attachWebSocket(first, true);
    gw.attachWebSocket(second, true);
    for (const tab of [first, second]) tab.invoke('office_document', request, 1, headers);
    const owners = observed.hostMessages.filter(msg => msg.kind === 'invoke')
      .map(msg => (msg as { headers?: Record<string, string> }).headers?.['x-dstu-office-client']);
    expect(owners).toEqual([expect.stringMatching(/^web-\d+$/), expect.stringMatching(/^web-\d+$/)]);
    expect(new Set(owners).size).toBe(2);
    expect(owners).not.toContain(headers['x-dstu-office-client']);
    first.close();
    expect(observed.hostMessages.filter(msg => msg.kind === 'window')).toContainEqual({
      kind: 'window', state: 'destroyed', ref: { window: owners[0], webview: owners[0] },
    });
  });

  it('isolates resource ids and closes only the disconnected tab resources', async () => {
    const gw = await start();
    const add = vi.spyOn(ShellRuntime.prototype, 'addResource');
    const first = new TabSocket();
    const second = new TabSocket();
    gw.attachWebSocket(first);
    gw.attachWebSocket(second);
    const args = { clientConfig: { method: 'GET', url: 'data:text/plain,hello' } };
    first.invoke('plugin:http|fetch', args);
    const rid = (await first.result()).value;
    second.invoke('plugin:http|fetch', args, 3);
    expect((await second.result(3)).ok).toBe(true);
    const closeFirst = vi.spyOn(add.mock.calls[0]![1], 'close');
    const closeSecond = vi.spyOn(add.mock.calls[1]![1], 'close');
    second.invoke('plugin:http|fetch_send', { rid }, 5);
    expect(await second.result(5)).toEqual({ ok: false, value: `The resource id ${rid} is invalid.` });
    first.close();
    expect(closeFirst).toHaveBeenCalledOnce();
    expect(closeSecond).not.toHaveBeenCalled();
    second.close();
    expect(closeSecond).toHaveBeenCalledOnce();
  });

  it('abandons only pending Host requests belonging to the disconnected tab', async () => {
    const gw = await start();
    const first = new TabSocket();
    const second = new TabSocket();
    gw.attachWebSocket(first);
    gw.attachWebSocket(second);
    first.invoke('get_setting', { key: 'first' });
    second.invoke('get_setting', { key: 'second' }, 3);
    const invokes = observed.hostMessages.filter((msg) => msg.kind === 'invoke');
    expect(invokes).toHaveLength(2);
    first.close();
    expect(observed.hostMessages.filter((msg) => msg.kind === 'abandon')).toEqual([
      { kind: 'abandon', id: invokes[0]!.id, reason: 'window-closed' },
    ]);
    second.close();
    expect(observed.hostMessages.filter((msg) => msg.kind === 'abandon')).toHaveLength(2);
  });

  it('fans out streaming events only to subscribed tabs, and removes closed listeners', async () => {
    const gw = await start();
    const first = new TabSocket();
    const second = new TabSocket();
    const idle = new TabSocket();
    gw.attachWebSocket(first);
    gw.attachWebSocket(second);
    gw.attachWebSocket(idle);
    const args = { event: 'chat:stream', target: { kind: 'Any' }, handler: 77 };
    first.invoke('plugin:event|listen', args);
    second.invoke('plugin:event|listen', args);
    expect((await first.result()).ok).toBe(true);
    expect((await second.result()).ok).toBe(true);
    first.messages.length = 0;
    second.messages.length = 0;
    second.invoke('plugin:event|emit', { event: 'chat:stream', payload: { delta: 'a' } }, 3);
    expect((await second.result(3)).ok).toBe(true);
    expect(first.messages.filter((msg) => msg.type === 'emit-js')).toHaveLength(1);
    expect(second.messages.filter((msg) => msg.type === 'emit-js')).toHaveLength(1);
    expect(idle.messages).toHaveLength(0);
    first.close();
    second.messages.length = 0;
    second.invoke('plugin:event|emit', { event: 'chat:stream', payload: { delta: 'b' } }, 5);
    await second.result(5);
    expect(first.messages.filter((msg) => msg.type === 'emit-js')).toHaveLength(1);
    expect(second.messages.filter((msg) => msg.type === 'emit-js')).toHaveLength(1);
  });
});
