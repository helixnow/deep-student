import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSessionToken, openWebAuth, revokeAllSessions, revokeSessionToken, verifySessionToken } from '../auth.ts';
import { startWebServer, type RunningWebServer, type StartWebServerOptions } from '../main.ts';
import { isSameOriginRequest, parseTrustedHosts } from '../request-trust.ts';

// Exercise HTTP, WebSocket upgrades and encrypted session storage without a database.
const routes = vi.hoisted(() => ({
  handleProtocolHttp: vi.fn(),
  handleDownloadExport: vi.fn(),
  handleStageUpload: vi.fn(),
  handlePrepareSave: vi.fn(),
  setSafeMode: vi.fn(),
  shutdown: vi.fn(),
}));
vi.mock('../gateway.ts', () => ({
  createWebHostGateway: ({ appDataDir }: { appDataDir: string }) => ({
    ...routes,
    appDataDir,
    ready: Promise.resolve(),
    isReady: () => true,
    isSafeMode: () => true,
    config: { version: 'test' },
  }),
}));

function status(port: number, path: string, headers: Record<string, string>, method = 'GET'): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, headers, method, agent: false }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    });
    req.on('upgrade', (_res, socket) => { socket.destroy(); resolve(101); });
    req.on('error', reject);
    req.end();
  });
}

const upgrade = {
  Connection: 'Upgrade',
  Upgrade: 'websocket',
  'Sec-WebSocket-Version': '13',
  'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
};

describe('WebUI request origin', () => {
  it.each(['', ',example.test', 'ok.test,', '*.example.test', 'name@host', 'https://study.test', 'a/b', 'a?b',
    'bad name', 'host:', 'host:0', 'host:65536', '[::1', 'a..b', 'host#fragment', 'bad\\name'])(
    'fails startup for invalid DS_WEB_TRUSTED_HOSTS %j', async (value) => {
      vi.stubEnv('DS_WEB_TRUSTED_HOSTS', value);
      try {
        await expect(startWebServer({ prod: true, port: 0 })).rejects.toThrow('DS_WEB_TRUSTED_HOSTS');
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('compares canonical authorities, including concrete bind addresses and explicitly pinned default ports', () => {
    const trustedHosts = parseTrustedHosts('STUDY.test:80, bücher.test:8443');
    const allowed = (host: string, origin?: string) => isSameOriginRequest({
      headers: { host, origin }, socket: { localAddress: '192.0.2.10', remoteAddress: '192.0.2.11' },
    } as IncomingMessage, { trustedHosts });
    expect(allowed('LOCALHOST:80', 'http://localhost')).toBe(true);
    expect(allowed('[0:0:0:0:0:0:0:1]:1428', 'http://[::1]:1428')).toBe(true);
    expect(allowed('127.1:1428', 'http://127.0.0.1:1428')).toBe(true);
    expect(allowed('192.0.2.10')).toBe(true);
    expect(allowed('192.0.2.11')).toBe(false);
    expect(allowed('0.0.0.0')).toBe(false);
    expect(allowed('xn--bcher-kva.test:8443')).toBe(true);
    expect(allowed('study.test')).toBe(true);
    expect(allowed('study.test:81')).toBe(false);
    expect(allowed('study.test.evil.test')).toBe(false);
    expect(allowed('localhost', 'http://localhost/')).toBe(false);
    expect(allowed('localhost', 'http://u@localhost')).toBe(false);
    expect(allowed('localhost:80', 'https://localhost')).toBe(false);
    expect(allowed('localhost:80', 'http://localhost:8080')).toBe(false);
  });
});

describe('WebUI transport policy', () => {
  let appDataDir: string;
  let server: RunningWebServer | undefined;
  const log = () => {};
  const start = async (options: StartWebServerOptions = {}) => {
    server = await startWebServer({ host: '127.0.0.1', port: 0, prod: true, appDataDir, log, ...options });
    return server;
  };
  beforeEach(async () => {
    vi.clearAllMocks();
    appDataDir = await mkdtemp(join(tmpdir(), 'web-session-'));
  });
  afterEach(async () => {
    await server?.close();
    server = undefined;
    await rm(appDataDir, { recursive: true, force: true });
  });

  it.each([true, false])('applies the same host fence to HTTP and upgrades with disableAuth=%s', async (disableAuth) => {
    const { port, token } = await start({ disableAuth });
    const headers = { Authorization: token ? `Bearer ${token}` : '' };
    expect(await status(port, '/api/health', headers)).toBe(200);
    const cases: Record<string, string>[] = [
      { Host: 'evil.example:1428', Origin: 'http://evil.example:1428' },
      { Host: 'evil.example:1428' },
      { Host: 'evil.example:1428', 'X-Forwarded-Host': 'localhost' },
      { 'X-Forwarded-Host': 'unlisted.example', Origin: 'http://unlisted.example' },
      { Origin: 'null', 'Sec-Fetch-Site': 'same-origin' },
      { 'Sec-Fetch-Site': 'cross-site' },
      { 'Sec-Fetch-Site': 'cross-site', Origin: `http://127.0.0.1:${port}` },
    ];
    for (const invalid of cases) {
      for (const path of ['/api/health', '/api/files/export', '/api/protocol/pdfstream?path=book', '/api/new']) {
        expect(await status(port, path, { ...headers, ...invalid }), path).toBe(403);
      }
      expect(await status(port, '/api/ws', { ...headers, ...upgrade, ...invalid })).toBe(403);
      expect(await status(port, '/api/files/stage', { ...headers, ...invalid }, 'POST')).toBe(403);
      expect(await status(port, '/?token=launch', { ...headers, ...invalid })).toBe(403);
    }
    expect(routes.handleProtocolHttp).not.toHaveBeenCalled();
    expect(routes.handleDownloadExport).not.toHaveBeenCalled();
    expect(routes.handleStageUpload).not.toHaveBeenCalled();
    expect(await status(port, `/api/ws?token=${token}`, { ...headers, ...upgrade })).toBe(401);
  });

  it('rejects simple POST types before reading JSON or changing state, preserving empty safe-mode actions', async () => {
    const { port, token } = await start();
    const headers = { Authorization: `Bearer ${token}` };
    for (const path of ['/api/auth/session', '/api/files/prepare-save', '/api/safe-mode/enter', '/api/safe-mode/exit']) {
      for (const type of ['text/plain', 'text/plain; x=application/json', 'application/jsonp', 'multipart/form-data']) {
        expect(await status(port, path, { ...headers, 'Content-Type': type }, 'POST'), path).toBe(415);
      }
    }
    expect(await status(port, '/api/files/prepare-save', headers, 'POST')).toBe(415);
    expect(routes.handlePrepareSave).not.toHaveBeenCalled();
    expect(routes.setSafeMode).not.toHaveBeenCalled();
    expect(await status(port, '/api/safe-mode/enter', headers, 'POST')).toBe(200);
    expect(routes.setSafeMode).toHaveBeenCalledWith(true);
  });

  it('retains cookies across normal restarts, rotates launch tokens and isolates host and port even after renaming a cookie', async () => {
    const first = await start({ token: '' });
    const exchange = await fetch(first.url, { redirect: 'manual' });
    const cookie = exchange.headers.get('set-cookie')!.split(';')[0]!;
    expect(cookie).toMatch(new RegExp(`^ds_web_session_${first.port}=`));
    const value = cookie.split('=')[1]!;
    await first.close();
    server = undefined;

    const second = await start({ port: first.port, token: '' });
    expect(second.token).not.toBe(first.token);
    expect(await status(second.port, '/api/health', { Cookie: cookie })).toBe(200);
    expect(await status(second.port, '/api/health', { Authorization: `Bearer ${first.token}` })).toBe(401);
    expect(await status(second.port, '/api/health', { Cookie: cookie, Host: `localhost:${second.port}` })).toBe(401);
    // Hold the first port until the OS allocates a distinct one.
    const third = await start({ token: '' }).finally(() => second.close());
    expect(third.port).not.toBe(second.port);
    const renamed = `ds_web_session_${third.port}=${value}`;
    expect(await status(third.port, '/api/health', { Cookie: cookie })).toBe(401);
    expect(await status(third.port, '/api/health', { Cookie: renamed })).toBe(401);
    const own = (await fetch(third.url, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]!;
    expect(await status(third.port, '/api/health', { Cookie: `${cookie}; ${own}` })).toBe(200);
  });

  it('rotates the signing key when switching to a fixed token and does not revive old sessions on rollback', async () => {
    const origin = 'http://localhost:1428';
    const auth = await openWebAuth({}, appDataDir, log);
    const original = createSessionToken(auth, origin);
    const fixed = await openWebAuth({ token: 'fixed-token' }, appDataDir, log);
    expect(verifySessionToken(original, fixed, origin)).toBe(false);
    const rolledBack = await openWebAuth({}, appDataDir, log);
    expect(verifySessionToken(original, rolledBack, origin)).toBe(false);
  });

  it('keeps individual and global revocations when reopening encrypted sessions', async () => {
    const origin = 'http://localhost:1428';
    const auth = await openWebAuth({}, appDataDir, log);
    const revoked = createSessionToken(auth, origin);
    const valid = createSessionToken(auth, origin);
    expect(await revokeSessionToken(revoked, auth, origin)).toBe(true);
    const next = await openWebAuth({}, appDataDir, log);
    expect(verifySessionToken(revoked, next, origin)).toBe(false);
    expect(verifySessionToken(valid, next, origin)).toBe(true);
    await revokeAllSessions(next);
    expect(verifySessionToken(valid, await openWebAuth({}, appDataDir, log), origin)).toBe(false);
  });

  it('fails closed and releases startup resources when SecureStore cannot read the signing key', async () => {
    const first = await start();
    await first.close();
    server = undefined;
    const file = join(appDataDir, '.secure', 'web-session-signing.enc');
    const original = await readFile(file);
    await writeFile(file, 'invalid');
    await expect(start({ port: first.port })).rejects.toThrow();
    expect(await readFile(file, 'utf8')).toBe('invalid');
    expect(routes.shutdown).toHaveBeenCalledTimes(2);
    await writeFile(file, original);
    await start({ port: first.port });
  });
});
