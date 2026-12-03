import { afterEach, beforeEach, expect, it } from 'vitest';
import type { ProtocolRequestInfo } from '../../../kernel/api.ts';
import {
  createBiliStreamProtocolHandler, resetBiliStreamProtocolState,
  type BiliStreamProtocolOperations,
} from '../src/bilibili-protocol.ts';
import { BiliStreamClient, resolvePlayInfoAtQuality, type BiliAttemptLike, type PlayInfo } from '../src/bilibili-stream.ts';
import { startServer, type TestServer } from './helpers/http-fixture.ts';

const TOTAL = 200_000;
let server: TestServer | null = null;

beforeEach(() => {
  resetBiliStreamProtocolState();
});
afterEach(async () => {
  await server?.close();
  server = null;
});

function body(reply: { body: Uint8Array | AsyncIterable<Uint8Array> }): Uint8Array {
  if (!(reply.body instanceof Uint8Array)) throw new Error('test expected a one-shot protocol body');
  return reply.body;
}

function request(
  url = 'bilistream://localhost/file_abc?qn=80&e=0&a=0',
  method = 'GET',
  headers: Record<string, string> = {},
): ProtocolRequestInfo {
  return { url, method, headers };
}

function session(): BiliAttemptLike {
  return {
    async execute(input) {
      const response = await fetch(input.url, { headers: input.headers });
      return {
        status: response.status,
        header: name => response.headers.get(name),
        body: new Uint8Array(await response.arrayBuffer()),
      };
    },
  };
}

function info(url: string, size = TOTAL): PlayInfo {
  return { url, backup_urls: [], size, quality: 80, options: [] };
}

async function rangeServer(total = TOTAL): Promise<TestServer> {
  return await startServer((incoming, response) => {
    const match = /^bytes=(\d+)-(\d+)$/.exec(String(incoming.headers.range));
    if (match === null) {
      response.writeHead(400);
      response.end();
      return;
    }
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), total - 1);
    response.writeHead(206, {
      'content-type': 'video/mp4',
      'content-range': `bytes ${start}-${end}/${total}`,
      'content-length': String(end - start + 1),
      etag: '"v1"',
    });
    response.end(Buffer.alloc(end - start + 1, 7));
  });
}

function operations(
  overrides: Partial<BiliStreamProtocolOperations> = {},
): BiliStreamProtocolOperations {
  const stream = server!;
  return {
    session: async () => session(),
    playInfo: async () => info(`${stream.url}/video.mp4`),
    remember: () => {},
    emitError: () => {},
    timeoutMs: 2_000,
    ...overrides,
  };
}

it('OPTIONS returns 204 with the Rust CORS header set', async () => {
  const handler = createBiliStreamProtocolHandler(operations());
  const reply = await handler(request(undefined, 'OPTIONS', { origin: 'http://localhost:1422' }));
  expect(reply.status).toBe(204);
  expect(body(reply).length).toBe(0);
  expect(reply.headers).toMatchObject({
    'Access-Control-Allow-Origin': 'http://localhost:1422',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range',
    'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
    Vary: 'Origin',
    'Cache-Control': 'no-store',
  });
});

it('rejects non-GET/HEAD methods and invalid stream paths', async () => {
  const handler = createBiliStreamProtocolHandler(operations());
  const method = await handler(request(undefined, 'POST'));
  expect(method.status).toBe(405);
  expect(new TextDecoder().decode(body(method))).toBe('Method Not Allowed');

  const path = await handler(request('bilistream://localhost/res_abc'));
  expect(path.status).toBe(400);
  expect(new TextDecoder().decode(body(path))).toBe('无效的 B 站播放地址');
});

it('forwards the first range chunk and exposes the Rust response headers', async () => {
  server = await rangeServer();
  const handler = createBiliStreamProtocolHandler(operations());
  const reply = await handler(request(undefined, 'GET', {
    origin: 'http://localhost:1422', range: 'bytes=0-',
  }));
  expect(reply.status).toBe(206);
  expect(body(reply).length).toBe(65_536);
  expect(reply.headers).toMatchObject({
    'Accept-Ranges': 'bytes',
    'Content-Type': 'video/mp4',
    'Content-Range': `bytes 0-65535/${TOTAL}`,
    'Content-Length': '65536',
    'Access-Control-Allow-Origin': 'http://localhost:1422',
  });
});

it('resolves suffix ranges from the known total size', async () => {
  server = await rangeServer();
  const handler = createBiliStreamProtocolHandler(operations());
  const reply = await handler(request(undefined, 'GET', { range: 'bytes=-1024' }));
  expect(reply.status).toBe(206);
  expect(body(reply).length).toBe(1024);
  expect(reply.headers['Content-Range']).toBe(`bytes ${TOTAL - 1024}-${TOTAL - 1}/${TOTAL}`);
});

it('clamps a suffix larger than a short video to the file size', async () => {
  const size = 1024;
  server = await rangeServer(size);
  const handler = createBiliStreamProtocolHandler(operations({
    playInfo: async () => info(`${server!.url}/video.mp4`, size),
  }));
  const reply = await handler(request(undefined, 'GET', { range: 'bytes=-65536' }));
  expect(reply.status).toBe(206);
  expect(body(reply).length).toBe(size);
  expect(reply.headers['Content-Range']).toBe(`bytes 0-${size - 1}/${size}`);
});

it('refreshes a stale CDN URL once and then serves the range', async () => {
  let calls = 0;
  server = await startServer((incoming, response) => {
    calls += 1;
    if (calls === 1) {
      response.writeHead(403);
      response.end();
      return;
    }
    const match = /^bytes=(\d+)-(\d+)$/.exec(String(incoming.headers.range))!;
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), TOTAL - 1);
    response.writeHead(206, {
      'content-type': 'video/mp4',
      'content-range': `bytes ${start}-${end}/${TOTAL}`,
      'content-length': String(end - start + 1),
    });
    response.end(Buffer.alloc(end - start + 1, 1));
  });
  const fresh: boolean[] = [];
  const handler = createBiliStreamProtocolHandler(operations({
    playInfo: async (_fileId, _qn, _epoch, _attempt, isFresh) => {
      fresh.push(isFresh);
      return info(`${server!.url}/video.mp4`);
    },
  }));
  const reply = await handler(request(undefined, 'GET', { range: 'bytes=0-9' }));
  expect(reply.status).toBe(206);
  expect(fresh).toEqual([false, true]);
  expect(calls).toBe(2);
});

it('returns a clear 502 after the refreshed URL and other tiers are stale', async () => {
  server = await startServer((_incoming, response) => {
    response.writeHead(410);
    response.end();
  });
  const errors: unknown[] = [];
  const handler = createBiliStreamProtocolHandler(operations({
    emitError: payload => { errors.push(payload); },
  }));
  const reply = await handler(request(undefined, 'GET', { range: 'bytes=0-9' }));
  expect(reply.status).toBe(502);
  const message = 'B 站所有可用清晰度均无法播放：B 站视频服务器拒绝了请求（HTTP 410）';
  expect(new TextDecoder().decode(body(reply))).toBe(message);
  expect(errors).toEqual([{
    fileId: 'file_abc', qn: 80, epoch: 0, attempt: 0,
    message,
  }]);
});

it('keeps qn=80 when the backup CDN answers after a primary 502', async () => {
  server = await startServer((incoming, response) => {
    if (incoming.url === '/primary') {
      response.writeHead(502).end();
      return;
    }
    response.writeHead(206, { 'content-range': 'bytes 0-3/16' }).end('data');
  });
  const primary = info(server.url + '/primary', 16);
  const backup = server.url + '/backup';
  primary.backup_urls = [backup];
  const qualities: number[] = [];
  const remembered: PlayInfo[] = [];
  const handler = createBiliStreamProtocolHandler(operations({
    playInfo: async (_file, qn) => { qualities.push(qn); return primary; },
    remember: (_key, source) => { remembered.push(source); },
  }));

  const reply = await handler(request(undefined, 'GET', { range: 'bytes=0-3' }));
  expect(reply.status).toBe(206);
  expect(new TextDecoder().decode(body(reply))).toBe('data');
  expect(qualities).toEqual([80]);
  expect(server.requests.map(incoming => incoming.url)).toEqual(['/primary', '/backup']);
  expect(remembered).toEqual([{ ...primary, url: backup, backup_urls: [primary.url] }]);
});

it.each(['playurl', 'cdn'])('falls back to qn=64 after a qn=80 %s failure and pins subsequent ranges', async failure => {
  const calls: string[] = [];
  server = await startServer((incoming, response) => {
    const url = new URL(incoming.url, 'http://localhost');
    if (url.pathname === '/x/player/playurl') {
      const qn = url.searchParams.get('qn');
      calls.push('playurl:' + qn);
      if (qn === '80' && failure === 'playurl') {
        response.writeHead(502).end();
        return;
      }
      response.writeHead(200).end(JSON.stringify({
        code: 0, data: {
          quality: Number(qn),
          durl: [{
            url: 'https://a.bilivideo.com/' + qn, size: qn === '80' ? 32 : 16,
            backup_url: qn === '80' ? ['https://a.bilivideo.com/80-backup'] : [],
          }],
        },
      }));
      return;
    }
    calls.push(url.pathname);
    if (url.pathname === '/80') response.writeHead(502).end();
    else if (url.pathname === '/80-backup') response.writeHead(503).end();
    else if (incoming.headers.range === 'bytes=0-3') {
      response.writeHead(206, { 'content-range': 'bytes 0-3/16' }).end('abcd');
    } else {
      response.writeHead(206, { 'content-range': 'bytes 4-7/16' }).end('efgh');
    }
  });
  const client = new BiliStreamClient(server.url);
  const descriptor = { bvid: 'BV1Ss4y1W7KB', cid: 995381097 };
  const probes: number[] = [];
  let accepted: PlayInfo | undefined;
  const handler = createBiliStreamProtocolHandler(operations({
    session: async () => ({
      execute: input => client.execute({ ...input, url: server!.url + new URL(input.url).pathname }),
    }),
    playInfo: async (_file, qn, _epoch, _attempt, fresh, probe) => {
      probes.push(qn);
      expect(probe.sessionQn).toBe(80);
      if (!fresh && accepted !== undefined) return accepted;
      return await resolvePlayInfoAtQuality(client, descriptor, qn, probe.deadlineMs);
    },
    remember: (_key, source) => { accepted = source; },
  }));
  const first = await handler(request(undefined, 'GET', { range: 'bytes=0-3' }));
  const next = await handler(request(undefined, 'GET', { range: 'bytes=4-7' }));
  expect(first.status).toBe(206);
  expect(first.headers['Content-Range']).toBe('bytes 0-3/16');
  expect(new TextDecoder().decode(body(first))).toBe('abcd');
  expect(next.status).toBe(206);
  expect(new TextDecoder().decode(body(next))).toBe('efgh');
  expect(accepted?.quality).toBe(64);
  expect(probes).toEqual([80, 64, 64]);
  expect(calls).toEqual(failure === 'cdn'
    ? ['playurl:80', '/80', '/80-backup', 'playurl:64', '/64', '/64']
    : ['playurl:80', 'playurl:64', '/64', '/64']);
});

it('exhausts each tier once and returns 502 when every CDN node fails', async () => {
  server = await startServer((_incoming, response) => { response.writeHead(503).end(); });
  const errors: unknown[] = [];
  const handler = createBiliStreamProtocolHandler(operations({
    playInfo: async (_fileId, qn) => ({
      ...info(server!.url + '/' + qn), quality: qn, backup_urls: [server!.url + '/' + qn + '-backup'],
    }),
    remember: () => { throw new Error('Failed nodes cannot be cached'); },
    emitError: payload => { errors.push(payload); },
  }));

  const reply = await handler(request('bilistream://localhost/file_abc?qn=64'));
  expect(reply.status).toBe(502);
  const message = 'B 站所有可用清晰度均无法播放：B 站视频服务器返回 HTTP 503';
  expect(new TextDecoder().decode(body(reply))).toBe(message);
  expect(server.requests.map(incoming => incoming.url))
    .toEqual(['/64', '/64-backup', '/32', '/32-backup', '/16', '/16-backup']);
  expect(errors).toEqual([{ fileId: 'file_abc', qn: 64, epoch: 0, attempt: 0, message }]);
});

it('HEAD returns the total content length without a body', async () => {
  server = await rangeServer();
  const handler = createBiliStreamProtocolHandler(operations());
  const reply = await handler(request(undefined, 'HEAD'));
  expect(reply.status).toBe(200);
  expect(body(reply).length).toBe(0);
  expect(reply.headers['Content-Length']).toBe(String(TOTAL));
  expect(reply.headers['Content-Range']).toBeUndefined();
});

it('returns 504 when resolving the play URL exceeds the protocol deadline', async () => {
  const handler = createBiliStreamProtocolHandler(operations({
    playInfo: async () => await new Promise<PlayInfo>(() => {}),
    timeoutMs: 20,
  }));
  const reply = await handler(request());
  expect(reply.status).toBe(504);
  expect(new TextDecoder().decode(body(reply))).toBe('视频加载超时，请重试或在 B 站打开');
});
