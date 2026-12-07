import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HOST_PROTOCOL_VERSION, type MainToHostMessage } from '../../../host/kernel/protocol.ts';
import type { HostTransport } from '../../../host/kernel/serve.ts';
import { SESSION_COOKIE_NAME } from '../auth.ts';

const hostCapture = vi.hoisted(() => ({
  messages: [] as MainToHostMessage[],
}));

vi.mock('../../../host/kernel/connection.ts', () => ({
  serveHost(transport: HostTransport) {
    transport.onMessage((raw: unknown) => {
      const msg = raw as MainToHostMessage;
      hostCapture.messages.push(msg);
      if (msg.kind === 'handshake') {
        queueMicrotask(() => {
          transport.send({ kind: 'ready', protocol: HOST_PROTOCOL_VERSION });
        });
        return;
      }
      if (msg.kind === 'invoke') {
        transport.send({ kind: 'result', id: msg.id, ok: true, value: null });
        return;
      }
      // Deliberately keep `kind === 'protocol'` pending to simulate an in-flight large stream
    });
    return {
      ready: Promise.resolve(true),
      shutdown: vi.fn(async () => {}),
    };
  },
}));

import { createWebHostGateway } from '../gateway.ts';
import { startWebServer } from '../main.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  hostCapture.messages.length = 0;
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

describe('WebUI query-token 303 redirect and streaming protocol abort cleanup', () => {
  it('redirects HTML GET ?token= requests via 303 after setting HttpOnly session cookie and strips token from URL', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'dstu-web-token-redirect-'));
    const distDir = join(tempRoot, 'dist');
    const appDataDir = join(tempRoot, 'appdata');
    mkdirSync(distDir, { recursive: true });
    mkdirSync(appDataDir, { recursive: true });
    writeFileSync(join(distDir, 'index.html'), '<!doctype html><html><body>READY_SPA</body></html>');

    const secretToken = 'redirect-secret-token-2026';
    const running = await startWebServer({
      host: '127.0.0.1',
      port: 0,
      prod: true,
      distDir,
      appDataDir,
      token: secretToken,
      safeMode: true,
      log: () => undefined,
    });
    cleanups.push(async () => {
      await running.close();
      rmSync(tempRoot, { recursive: true, force: true });
    });

    const baseOrigin = `http://127.0.0.1:${running.port}`;
    const exchangeRes = await fetch(
      `${baseOrigin}/?token=${encodeURIComponent(secretToken)}&shortcut=review`,
      {
        headers: { Accept: 'text/html' },
        redirect: 'manual',
      },
    );
    expect(exchangeRes.status).toBe(303);
    expect(exchangeRes.headers.get('location')).toBe('/?shortcut=review');
    expect(exchangeRes.headers.get('cache-control')).toBe('private, no-store');
    expect(exchangeRes.headers.get('vary')).toBe('Cookie');
    const setCookie = exchangeRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(setCookie).toContain('HttpOnly');

    const cookiePair = setCookie.split(';')[0]!;
    const cleanFollowUp = await fetch(`${baseOrigin}${exchangeRes.headers.get('location')}`, {
      headers: { Accept: 'text/html', Cookie: cookiePair },
      redirect: 'manual',
    });
    expect(cleanFollowUp.status).toBe(200);
    expect(await cleanFollowUp.text()).toContain('READY_SPA');

    // Double-slash and encoded slash/backslash paths must never produce protocol-relative open redirects
    for (const hostilePath of ['//evil-host/', '/%2fevil-host/', '/%5cevil-host/']) {
      const hostileRes = await fetch(
        `${baseOrigin}${hostilePath}?token=${encodeURIComponent(secretToken)}`,
        { redirect: 'manual' },
      );
      expect(hostileRes.status).toBe(303);
      const loc = hostileRes.headers.get('location') ?? '';
      expect(loc.startsWith('/')).toBe(true);
      expect(loc.startsWith('//')).toBe(false);
      expect(loc.startsWith('/\\')).toBe(false);
      expect(loc).not.toContain(secretToken);
    }

    // API endpoints still exchange query token in-place with 200
    const apiExchange = await fetch(`${baseOrigin}/api/health?token=${encodeURIComponent(secretToken)}`, {
      redirect: 'manual',
    });
    expect(apiExchange.status).toBe(200);
  });

  it('cleans up pendingProtocols and sends abandon when client aborts a streaming protocol request mid-flight', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'dstu-web-proto-abort-'));
    const gateway = createWebHostGateway({
      repoRoot: process.cwd(),
      appDataDir: tempRoot,
      localOrigin: 'http://127.0.0.1:0',
      safeMode: true,
      log: () => undefined,
    });
    cleanups.push(async () => {
      await gateway.shutdown();
      rmSync(tempRoot, { recursive: true, force: true });
    });
    await gateway.ready;

    const reqEmitter = new EventEmitter() as IncomingMessage & { aborted: boolean };
    reqEmitter.method = 'GET';
    reqEmitter.headers = { range: 'bytes=0-1023' };
    reqEmitter.aborted = false;

    const resEmitter = new EventEmitter() as ServerResponse & {
      destroyed: boolean;
      writableEnded: boolean;
      headersSent: boolean;
    };
    resEmitter.destroyed = false;
    resEmitter.writableEnded = false;
    resEmitter.headersSent = false;
    resEmitter.writeHead = vi.fn(() => resEmitter) as unknown as ServerResponse['writeHead'];
    resEmitter.write = vi.fn(() => true) as unknown as ServerResponse['write'];
    resEmitter.end = vi.fn(() => resEmitter) as unknown as ServerResponse['end'];
    resEmitter.destroy = vi.fn(() => resEmitter) as unknown as ServerResponse['destroy'];

    const inFlight = gateway.handleProtocolHttp('pdfstream', 'localhost/doc.pdf', reqEmitter, resEmitter);
    await new Promise((resolve) => setTimeout(resolve, 10));

    const protoMsg = hostCapture.messages.find((m) => m.kind === 'protocol');
    expect(protoMsg).toBeDefined();
    expect(gateway.pendingProtocolCount?.()).toBe(1);

    reqEmitter.aborted = true;
    reqEmitter.emit('aborted');
    await inFlight;

    expect(gateway.pendingProtocolCount?.()).toBe(0);
    const abandonMsg = hostCapture.messages.find((m) => m.kind === 'abandon');
    expect(abandonMsg).toEqual({
      kind: 'abandon',
      id: (protoMsg as { id: string }).id,
      reason: 'window-closed',
    });
  });
});
