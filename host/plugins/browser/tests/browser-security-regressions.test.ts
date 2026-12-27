import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { isSafeRemoteUrl } from '../../../platform/net-policy/node.ts';
import { parseIp } from '../../../platform/net-policy/ip.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import { networkProbe } from '../src/network-probe.ts';
import {
  REMOTE_ALLOWED_CDP_DOMAINS,
  RemoteCdpBrowserSurface,
  type RemoteCdpSurfaceOptions,
  type RemoteCdpWebSocketLike,
} from '../src/remote-cdp-surface.ts';
import { BrowserRuntimeService } from '../src/browser-service.ts';
import { BrowserDatabase } from '../src/database.ts';
import { BrowserSession } from '../src/session.ts';
import { BLOCKED_EXECUTABLE_EXTENSIONS } from '../src/download-runtime.ts';
import type { ExtendedSurfaceEventCallbacks } from '../src/surface-host.ts';
import type { BrowserSurfaceCreateOptions, BrowserSurfaceHost, SurfaceEventCallbacks } from '../api.ts';
import type { SettingsStore } from '../../../platform/settings/api.ts';
import type { JsonValue } from '../src/command-result.ts';
import { loadF3Flags } from './support/f3-feature-flags.ts';

class MemorySettings {
  private readonly values = new Map<string, string>();
  get(key: string): string | null { return this.values.get(key) ?? null; }
  save(key: string, value: string): void { this.values.set(key, value); }
  delete(key: string): boolean { return this.values.delete(key); }
  listByPrefix(prefix: string): Array<{ key: string; value: string; updatedAt: string }> {
    return [...this.values.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .map(([key, value]) => ({ key, value, updatedAt: '2026-12-06T00:00:00.000Z' }));
  }
  deleteByPrefix(prefix: string): number {
    let n = 0;
    for (const k of [...this.values.keys()]) {
      if (k.startsWith(prefix)) { this.values.delete(k); n += 1; }
    }
    return n;
  }
  async saveSecret(key: string, value: string): Promise<void> { this.save(key, value); }
  async getSecret(key: string): Promise<string | null> { return this.get(key); }
  async deleteSecret(key: string): Promise<boolean> { return this.delete(key); }
}

type CdpHandler = (
  method: string,
  params: Record<string, unknown>,
  sessionId?: string,
) => Record<string, unknown> | Promise<Record<string, unknown>> | undefined;

class InMemoryCdpSocket implements RemoteCdpWebSocketLike {
  readyState = 0;
  readonly sent: Array<{ id: number; method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  private readonly handler: CdpHandler;
  closed = false;

  constructor(handler: CdpHandler) {
    this.handler = handler;
    queueMicrotask(() => {
      if (this.closed) return;
      this.readyState = 1;
      this.emit('open', {});
    });
  }

  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: unknown) => void): void {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(listener);
    if (idx >= 0) list.splice(idx, 1);
  }

  emit(type: string, event: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }

  pushServerEvent(method: string, params: Record<string, unknown>, sessionId?: string): void {
    const payload = JSON.stringify({ method, params, ...(sessionId ? { sessionId } : {}) });
    this.emit('message', { data: payload });
  }

  send(raw: string): void {
    const msg = JSON.parse(raw) as {
      id: number;
      method: string;
      params?: Record<string, unknown>;
      sessionId?: string;
    };
    this.sent.push(msg);
    queueMicrotask(async () => {
      if (this.closed) return;
      try {
        const result = (await this.handler(msg.method, msg.params ?? {}, msg.sessionId)) ?? {};
        this.emit('message', { data: JSON.stringify({ id: msg.id, result }) });
      } catch (error) {
        this.emit('message', {
          data: JSON.stringify({
            id: msg.id,
            error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
          }),
        });
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit('close', {});
  }
}

function createCdpHarness(custom?: CdpHandler, extra?: Partial<RemoteCdpSurfaceOptions>) {
  let socket!: InMemoryCdpSocket;
  let tabSeq = 1;
  const tabs: Array<{ targetId: string; type: string; url: string; title: string }> = [];
  const blocked: Array<[string, string]> = [];
  const downloadsFinished: Array<{ url: string; path: string | null; success: boolean; state?: string }> = [];

  const handler: CdpHandler = async (method, params, sessionId) => {
    if (custom) {
      const out = await custom(method, params, sessionId);
      if (out !== undefined) return out;
    }
    if (method === 'Target.createTarget') {
      const targetId = `target-${tabSeq++}`;
      tabs.push({ targetId, type: 'page', url: String(params.url ?? 'about:blank'), title: 'Tab' });
      return { targetId };
    }
    if (method === 'Target.attachToTarget') {
      return { sessionId: `cdp-${String(params.targetId)}` };
    }
    if (method === 'Target.getTargets') {
      return { targetInfos: tabs.map((t) => ({ ...t })) };
    }
    if (method === 'Page.navigate') {
      const frameId = 'main-frame-1';
      const target = tabs.find((t) => `cdp-${t.targetId}` === sessionId);
      if (target) target.url = String(params.url ?? '');
      queueMicrotask(() => {
        socket.pushServerEvent(
          'Page.frameNavigated',
          { frame: { id: frameId, url: String(params.url ?? '') } },
          sessionId,
        );
      });
      return { frameId };
    }
    if (method === 'Runtime.evaluate') {
      return { result: { value: { sensitive: false } } };
    }
    return {};
  };

  const surface = new RemoteCdpBrowserSurface({
    endpoint: 'ws://127.0.0.1:9222/devtools/browser/test',
    quarantineDir: '/tmp/ds-browser-quarantine',
    resolveAgentHost: async (host) => {
      if (host === 'localhost') return [parseIp('127.0.0.1')!];
      return [parseIp('93.184.216.34')!];
    },
    webSocketFactory: () => {
      socket = new InMemoryCdpSocket(handler);
      return socket;
    },
    ...extra,
  });
  surface.subscribe({
    pageFinished: () => undefined,
    titleChanged: () => undefined,
    navigationBlocked: (url, reason) => blocked.push([url, reason]),
    downloadStarted: () => undefined,
    downloadFinished: (url, path, success, meta) => {
      downloadsFinished.push({ url, path, success, ...(meta?.state ? { state: meta.state } : {}) });
    },
  });

  return { surface, getSocket: () => socket, blocked, downloadsFinished, tabs };
}

describe('browser security regressions', () => {
  describe('networkProbe per-hop SSRF/DNS rebinding & mobile non-standard port protection', () => {
    it('validates every redirect hop with controlled DNS and blocks internal/rebinding A/AAAA records before fetch', async () => {
      const dnsTable: Record<string, string[]> = {
        'entry.example.com': ['93.184.216.34'],
        'rebind-loopback.example.com': ['93.184.216.34', '127.0.0.1'],
        'rebind-metadata.example.com': ['169.254.169.254'],
        'rebind-nat64.example.com': ['64:ff9b:1::a00:1'],
      };
      const fetchedUrls: string[] = [];
      const mockFetch: typeof fetch = async (input) => {
        const u = String(input);
        fetchedUrls.push(u);
        if (u === 'https://entry.example.com/start') {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://rebind-loopback.example.com/secret' },
          });
        }
        return new Response('should never be reached', { status: 200 });
      };

      const res = await networkProbe('https://entry.example.com/start', 'GET', 5000, mockFetch, {
        isSafeUrl: (targetUrl) =>
          isSafeRemoteUrl(targetUrl, {
            allowLoopback: false,
            lookup: async (host) => dnsTable[host] ?? ['93.184.216.34'],
          }),
      });
      expect(res.ok).toBe(false);
      expect(res.error).toContain('error following redirect');
      expect(fetchedUrls).toEqual(['https://entry.example.com/start']);

      for (const badInitial of [
        'https://rebind-metadata.example.com/meta',
        'https://rebind-nat64.example.com/v6',
        'http://127.0.0.1/local',
        'http://[::ffff:127.0.0.1]/mapped',
        'http://169.254.169.254/latest/meta-data/',
      ]) {
        const directRes = await networkProbe(badInitial, 'HEAD', 5000, mockFetch, {
          resolveHost: async (host) => dnsTable[host] ?? ['93.184.216.34'],
        });
        expect(directRes.ok, badInitial).toBe(false);
      }
    });

    it('mobile mode (without DNS resolver) hard-blocks internal IP literals and cross-origin non-standard port redirects', async () => {
      const fetched: string[] = [];
      const mobileFetch: typeof fetch = async (input) => {
        const u = String(input);
        fetched.push(u);
        if (u === 'https://public.example.com/hop-bad-port') {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://other.example.org:8443/internal-admin' },
          });
        }
        if (u === 'https://public.example.com/hop-std-port') {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://other.example.org/ok' },
          });
        }
        return new Response('ok', { status: 200 });
      };

      for (const literal of [
        'http://10.0.0.1/',
        'http://100.64.1.2/',
        'http://169.254.169.254/',
        'http://[::1]/',
        'http://[64:ff9b:1::10.0.0.1]/',
      ]) {
        const out = await networkProbe(literal, 'HEAD', 3000, mobileFetch);
        expect(out.ok, literal).toBe(false);
      }
      expect(fetched).toHaveLength(0);

      const nonStdRedirect = await networkProbe('https://public.example.com/hop-bad-port', 'GET', 3000, mobileFetch);
      expect(nonStdRedirect.ok).toBe(false);
      expect(nonStdRedirect.error).toContain('non-standard port');
      expect(fetched).toEqual(['https://public.example.com/hop-bad-port']);

      const stdRedirect = await networkProbe('https://public.example.com/hop-std-port', 'GET', 3000, mobileFetch);
      expect(stdRedirect.ok).toBe(true);
      expect(stdRedirect.statusCode).toBe(200);
    });
  });

  describe('RemoteCdpBrowserSurface LNA, Chromium Fetch/Network rebinding contract, discovery, popups & password/OTP guards', () => {
    it('opens about:blank first and enables Request+Response Fetch interception BEFORE navigating on createContentWindow and newTab', async () => {
      const { surface, getSocket } = createCdpHarness();
      await surface.setAgentNavigationPolicy({ agentPrivateNetworkGuard: true, agentAllowInsecureHttp: false });
      await surface.createContentWindow({
        url: 'https://example.com/course',
        title: 'Course',
        width: 1280,
        height: 720,
        focused: true,
        profileDir: '/tmp/profile',
        initializationScript: '',
      });

      const sock = getSocket();
      const createIdx = sock.sent.findIndex((m) => m.method === 'Target.createTarget');
      const fetchIdx = sock.sent.findIndex((m) => m.method === 'Fetch.enable' && m.sessionId === 'cdp-target-1');
      const navIdx = sock.sent.findIndex((m) => m.method === 'Page.navigate' && m.sessionId === 'cdp-target-1');

      expect(sock.sent[createIdx]?.params?.url).toBe('about:blank');
      expect(fetchIdx).toBeGreaterThan(createIdx);
      expect(navIdx).toBeGreaterThan(fetchIdx);
      expect(sock.sent[fetchIdx]?.params).toEqual({
        patterns: [
          { urlPattern: '*', requestStage: 'Request' },
          { urlPattern: '*', requestStage: 'Response' },
        ],
      });

      const beforeNewTabLen = sock.sent.length;
      await surface.newTab('https://example.org/module');
      const newTabCalls = sock.sent.slice(beforeNewTabLen);
      const ntCreate = newTabCalls.findIndex((m) => m.method === 'Target.createTarget');
      const ntFetch = newTabCalls.findIndex((m) => m.method === 'Fetch.enable' && m.sessionId === 'cdp-target-2');
      const ntNav = newTabCalls.findIndex((m) => m.method === 'Page.navigate' && m.sessionId === 'cdp-target-2');
      expect(newTabCalls[ntCreate]?.params?.url).toBe('about:blank');
      expect(ntFetch).toBeGreaterThan(ntCreate);
      expect(ntNav).toBeGreaterThan(ntFetch);
    });

    it('enforces committed-origin LNA on granted localhost in Request stage and calls Fetch.failRequest on Response-stage DNS rebinding', async () => {
      const { surface, getSocket, blocked } = createCdpHarness();
      await surface.setAgentNavigationPolicy({ agentPrivateNetworkGuard: true, agentAllowInsecureHttp: false });
      await surface.grantLocalAccess('http://localhost:5173', 'loopback');
      await surface.createContentWindow({
        url: 'https://public.example/lesson',
        title: 'Lesson',
        width: 1280,
        height: 720,
        focused: true,
        profileDir: '/tmp/profile',
        initializationScript: '',
      });
      await new Promise((r) => setTimeout(r, 10));
      const sock = getSocket();

      // 1. Public page (`https://public.example`) attempting XHR to granted `http://localhost:5173/api` MUST fail with BlockedByClient
      sock.pushServerEvent(
        'Fetch.requestPaused',
        {
          requestId: 'req-cross-lna',
          frameId: 'main-frame-1',
          resourceType: 'XHR',
          request: { url: 'http://localhost:5173/api/secret', headers: {} },
        },
        'cdp-target-1',
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(
        sock.sent.some(
          (m) =>
            m.method === 'Fetch.failRequest'
            && m.params?.requestId === 'req-cross-lna'
            && m.params?.errorReason === 'BlockedByClient',
        ),
      ).toBe(true);

      // 2. Host-initiated top-level navigation to granted `http://localhost:5173/app` succeeds and updates committed origin
      await surface.navigate('http://localhost:5173/app');
      sock.pushServerEvent(
        'Fetch.requestPaused',
        {
          requestId: 'req-host-top',
          frameId: 'main-frame-1',
          resourceType: 'Document',
          request: { url: 'http://localhost:5173/app', headers: {} },
        },
        'cdp-target-1',
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(
        sock.sent.some((m) => m.method === 'Fetch.continueRequest' && m.params?.requestId === 'req-host-top'),
      ).toBe(true);

      // Same-origin XHR from `http://localhost:5173` now succeeds
      sock.pushServerEvent(
        'Fetch.requestPaused',
        {
          requestId: 'req-same-origin-lna',
          frameId: 'main-frame-1',
          resourceType: 'XHR',
          request: { url: 'http://localhost:5173/api/ok', headers: {} },
        },
        'cdp-target-1',
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(
        sock.sent.some((m) => m.method === 'Fetch.continueRequest' && m.params?.requestId === 'req-same-origin-lna'),
      ).toBe(true);

      // 3. Real Chromium event order:
      //    (a) Request-stage Fetch.requestPaused checks host DNS (or passes initial lookup) -> Fetch.continueRequest
      //    (b) Response-stage Fetch.requestPaused arrives BEFORE Network.responseReceived (NO remoteIPAddress) -> MUST call Fetch.continueResponse
      //    (c) Network.responseReceived arrives AFTER Fetch.continueResponse with rebinding remoteIPAddress -> MUST unconditionally block & isolate!
      sock.pushServerEvent(
        'Fetch.requestPaused',
        {
          requestId: 'fetch-req-rebind-1',
          networkId: 'net-rebind-1',
          frameId: 'main-frame-1',
          resourceType: 'XHR',
          request: { url: 'https://rebind.example/data', headers: {} },
        },
        'cdp-target-1',
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(
        sock.sent.some((m) => m.method === 'Fetch.continueRequest' && m.params?.requestId === 'fetch-req-rebind-1'),
      ).toBe(true);

      sock.pushServerEvent(
        'Fetch.requestPaused',
        {
          requestId: 'fetch-resp-rebind-1',
          networkId: 'net-rebind-1',
          frameId: 'main-frame-1',
          resourceType: 'XHR',
          responseStatusCode: 200,
          responseHeaders: [{ name: 'content-type', value: 'application/json' }],
          request: { url: 'https://rebind.example/data', headers: {} },
        },
        'cdp-target-1',
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(
        sock.sent.some((m) => m.method === 'Fetch.continueResponse' && m.params?.requestId === 'fetch-resp-rebind-1'),
      ).toBe(true);
      expect(
        sock.sent.some((m) => m.method === 'Fetch.continueRequest' && m.params?.requestId === 'fetch-resp-rebind-1'),
      ).toBe(false);

      const sentBeforeResponseReceived = sock.sent.length;
      sock.pushServerEvent(
        'Network.responseReceived',
        {
          requestId: 'net-rebind-1',
          type: 'XHR',
          response: { status: 200, url: 'https://rebind.example/data', remoteIPAddress: '169.254.169.254' },
        },
        'cdp-target-1',
      );
      await new Promise((r) => setTimeout(r, 10));

      const isolationCalls = sock.sent.slice(sentBeforeResponseReceived);
      expect(
        isolationCalls.some((m) => m.method === 'Page.stopLoading' && m.sessionId === 'cdp-target-1'),
      ).toBe(true);
      expect(
        isolationCalls.some(
          (m) => m.method === 'Page.navigate' && m.sessionId === 'cdp-target-1' && m.params?.url === 'about:blank',
        ),
      ).toBe(true);
      expect(sock.sent.some((m) => m.method === 'Network.Interception.cancel')).toBe(false);
      expect(blocked.some(([u]) => u === 'https://rebind.example/data')).toBe(true);

      // 4. Request-stage DNS rebinding via host resolveAgentHost fails BEFORE socket connect with Fetch.failRequest,
      //    and local access grants reject unspecified (0.0.0.0) & multicast (224.0.0.1) addresses.
      const rebindDnsHost = 'dns-rebind-req.example';
      const { surface: surface2, getSocket: getSocket2, blocked: blocked2 } = createCdpHarness(undefined, {
        resolveAgentHost: async (host) => {
          if (host === rebindDnsHost) return [parseIp('127.0.0.1')!];
          if (host === 'intranet-zero.example') return [parseIp('0.0.0.0')!];
          if (host === 'intranet-mcast.example') return [parseIp('224.0.0.1')!];
          return [parseIp('93.184.216.34')!];
        },
      });
      await surface2.setAgentNavigationPolicy({ agentPrivateNetworkGuard: true, agentAllowInsecureHttp: false });
      await surface2.grantLocalAccess('https://intranet-zero.example', 'local');
      await surface2.grantLocalAccess('https://intranet-mcast.example', 'local');
      await surface2.createContentWindow({
        url: 'https://public.example/start',
        title: 'Start',
        width: 1280,
        height: 720,
        focused: true,
        profileDir: '/tmp/profile2',
        initializationScript: '',
      });
      await new Promise((r) => setTimeout(r, 10));
      const sock2 = getSocket2();
      sock2.pushServerEvent(
        'Fetch.requestPaused',
        {
          requestId: 'req-dns-rebind-block',
          frameId: 'main-frame-1',
          resourceType: 'Fetch',
          request: { url: `https://${rebindDnsHost}/steal`, headers: {} },
        },
        'cdp-target-1',
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(
        sock2.sent.some(
          (m) =>
            m.method === 'Fetch.failRequest'
            && m.params?.requestId === 'req-dns-rebind-block'
            && m.params?.errorReason === 'BlockedByClient',
        ),
      ).toBe(true);
      expect(blocked2.some(([u]) => u === `https://${rebindDnsHost}/steal`)).toBe(true);
      await expect(surface2.navigate('https://intranet-zero.example/')).rejects.toThrow(/navigation_blocked/);
      await expect(surface2.navigate('https://intranet-mcast.example/')).rejects.toThrow(/navigation_blocked/);
    });

    it('enforces redirect:"error" and loopback webSocketDebuggerUrl on HTTP CDP discovery', async () => {
      const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
      const badFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        fetchCalls.push({ url: String(input), ...(init ? { init } : {}) });
        return new Response(
          JSON.stringify({ webSocketDebuggerUrl: 'ws://192.168.1.99:9222/devtools/browser/evil' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const surface = new RemoteCdpBrowserSurface({
        endpoint: 'http://127.0.0.1:9222',
        fetchImpl: badFetch,
      });
      await expect(
        surface.createContentWindow({
          url: 'https://example.com',
          title: 'Test',
          width: 800,
          height: 600,
          focused: true,
          profileDir: '/tmp/p',
          initializationScript: '',
        }),
      ).rejects.toThrow(/loopback host/);
      expect(fetchCalls[0]?.init?.redirect).toBe('error');
    });

    it('caps popups at <= 4 per session, inherits opener origin on about:blank popups, and blocks password/OTP in clickAt & remoteInput', async () => {
      let sensitiveCoord = false;
      let activeSensitive = false;
      const { surface, getSocket } = createCdpHarness((method, params) => {
        if (method === 'Runtime.evaluate') {
          const expr = String(params.expression ?? '');
          if (expr.includes('elementFromPoint')) {
            return { result: { value: { sensitive: sensitiveCoord } } };
          }
          if (expr.includes('activeElement')) {
            return { result: { value: { sensitive: activeSensitive } } };
          }
          return { result: { value: { sensitive: false } } };
        }
        return undefined;
      });
      await surface.setAgentNavigationPolicy({ agentPrivateNetworkGuard: true, agentAllowInsecureHttp: false });
      await surface.grantLocalAccess('http://localhost:5173', 'loopback');
      await surface.createContentWindow({
        url: 'https://evil.example/landing',
        title: 'Landing',
        width: 1280,
        height: 720,
        focused: true,
        profileDir: '/tmp/profile',
        initializationScript: '',
      });
      await new Promise((r) => setTimeout(r, 10));
      const sock = getSocket();

      // Open 5 popups: first 4 adopted (and inherit `https://evil.example`), 5th closed via Target.closeTarget
      for (let i = 1; i <= 5; i += 1) {
        sock.pushServerEvent('Target.attachedToTarget', {
          sessionId: `popup-sess-${i}`,
          waitingForDebugger: true,
          targetInfo: {
            targetId: `popup-tab-${i}`,
            type: 'page',
            url: 'about:blank',
            title: `Popup ${i}`,
            openerId: 'target-1',
          },
        });
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(
        sock.sent.some((m) => m.method === 'Target.closeTarget' && m.params?.targetId === 'popup-tab-5'),
      ).toBe(true);

      // Adopted `about:blank` popup #1 inherited `https://evil.example` -> cannot access granted `http://localhost:5173`
      sock.pushServerEvent(
        'Fetch.requestPaused',
        {
          requestId: 'popup-lna-1',
          frameId: 'popup-frame-1',
          resourceType: 'XHR',
          request: { url: 'http://localhost:5173/api/steal', headers: {} },
        },
        'popup-sess-1',
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(
        sock.sent.some((m) => m.method === 'Fetch.failRequest' && m.params?.requestId === 'popup-lna-1'),
      ).toBe(true);

      // Password / OTP / label / split-OTP coordinate click & remoteInput blocking
      sensitiveCoord = true;
      await expect(surface.clickAt(120, 240)).rejects.toThrow(/password or OTP/i);
      await expect(
        surface.remoteInput({ kind: 'mouse', action: 'down', x: 120, y: 240, button: 'left' }),
      ).rejects.toThrow(/password or OTP/i);

      sensitiveCoord = false;
      activeSensitive = true;
      await expect(
        surface.remoteInput({ kind: 'key', action: 'text', text: '123456' }),
      ).rejects.toThrow(/password or OTP/i);
      await expect(
        surface.remoteInput({ type: 'insertText', text: 'secret' }),
      ).rejects.toThrow(/password or OTP/i);
    });

    it('rejects non-whitelisted CDP domains in RemoteCdpBrowserSurface.sendCdp without touching the WebSocket', async () => {
      const { surface, getSocket } = createCdpHarness();
      await surface.createContentWindow({
        url: 'https://example.com/security',
        title: 'Security',
        width: 1280,
        height: 720,
        focused: true,
        profileDir: '/tmp/profile',
        initializationScript: '',
      });
      const sock = getSocket();
      const countBefore = sock.sent.length;
      const sendCdp = (surface as unknown as { sendCdp: (method: string) => Promise<unknown> }).sendCdp.bind(surface);

      for (const dangerous of ['Storage.clearDataForOrigin', 'SystemInfo.getInfo', 'FileSystem.getDirectory', 'Security.disable']) {
        expect(REMOTE_ALLOWED_CDP_DOMAINS.has(dangerous.split('.')[0]!)).toBe(false);
        await expect(sendCdp(dangerous)).rejects.toThrow(/not whitelisted/);
      }
      expect(sock.sent).toHaveLength(countBefore);
    });
  });

  describe('BrowserRuntimeService lifecycle mutex, context-menu payload, cancelPendingHandoff & extension parity', () => {
    it('serializes concurrent open/close lifecycle transitions, preserves context-menu fields + browserSessionId, and cancels rejected downloads', async () => {
      const root = await mkdtemp(join(tmpdir(), 'ds-browser-svc-'));
      const storage = createStorageService({ baseDir: root, dataLocalDir: join(root, 'local') });
      try {
        await storage.migrations.runAll();
        const settings = new MemorySettings();
        settings.save('desktop.workbenchBrowserEnabled', 'true');

        let callbacks: (SurfaceEventCallbacks & {
          contextMenuLearningAction?: (payload: Record<string, unknown>) => void;
        }) | null = null;
        let windowPresent = false;
        const lifecycleOrder: string[] = [];
        const cancelledDownloads: Array<{ nativeDownloadId: string; url: string; filename: string; savePath: string | null }> = [];
        const events: Array<[string, unknown]> = [];

        const surface: BrowserSurfaceHost = {
          hostMode: () => 'embedded',
          hasContentWindow: () => windowPresent,
          createContentWindow: async (_opts: BrowserSurfaceCreateOptions) => {
            lifecycleOrder.push('create:start');
            await new Promise((r) => setTimeout(r, 25));
            windowPresent = true;
            lifecycleOrder.push('create:end');
          },
          destroyContentWindow: async () => {
            lifecycleOrder.push('destroy:start');
            await new Promise((r) => setTimeout(r, 10));
            windowPresent = false;
            lifecycleOrder.push('destroy:end');
            return true;
          },
          navigate: async () => undefined,
          goBack: async () => undefined,
          goForward: async () => undefined,
          reload: async () => undefined,
          focusContentWindow: async () => undefined,
          releaseContentFocus: async () => undefined,
          mainViewportSize: async () => ({ width: 1280, height: 720 }),
          setContentBounds: async () => undefined,
          setContentOcclusions: async () => undefined,
          setContentVisibility: async () => undefined,
          snapshot: async (): Promise<JsonValue> => ({ text: 'ok' }),
          click: async (): Promise<JsonValue> => ({ ok: true }),
          typeText: async (): Promise<JsonValue> => ({ ok: true }),
          setInputFiles: async (): Promise<JsonValue> => ({ ok: true }),
          scroll: async (): Promise<JsonValue> => ({ ok: true }),
          subscribe: (cb) => {
            callbacks = cb as typeof callbacks;
            return () => { callbacks = null; };
          },
        };

        const service = new BrowserRuntimeService({
          db: new BrowserDatabase(storage),
          settings: settings as unknown as SettingsStore,
          surface,
          platform: 'darwin',
          featureFlags: {
            isEnabled: (name) => loadF3Flags(settings, true).isFeatureEnabled(name),
          },
          emit: (event, payload) => events.push([event, payload]),
          resolver: async () => [parseIp('93.184.216.34')!],
          artifactRoot: async () => join(root, 'artifacts'),
          cancelDownload: async (info) => { cancelledDownloads.push(info); },
        });
        service.attachSurface(surface);

        // Concurrent open + close + reopen must serialize strictly without interleaving create/destroy
        const p1 = service.openSession({ url: 'https://example.com/1', chatSessionId: 'chat-1', fromAgent: true });
        const p2 = service.closeSession();
        const p3 = service.openSession({ url: 'https://example.com/2', chatSessionId: 'chat-1', fromAgent: true });
        const [, , finalState] = await Promise.all([p1, p2, p3]);
        expect(lifecycleOrder).toEqual([
          'create:start',
          'create:end',
          'destroy:start',
          'destroy:end',
          'create:start',
          'create:end',
        ]);
        expect(finalState.alive).toBe(true);

        // Context-menu learning action preserves selectionMarkdown, highlightUrl, pageUrl, pageTitle and uses `browserSessionId`
        const activeCallbacks = callbacks as (SurfaceEventCallbacks & {
          contextMenuLearningAction: (payload: Record<string, unknown>) => void;
        }) | null;
        if (activeCallbacks === null) throw new Error('expected surface subscriber');
        activeCallbacks.contextMenuLearningAction({
          action: 'save_to_note',
          selectionText: 'Eigenvalue definition',
          selectionMarkdown: '**Eigenvalue** definition',
          highlightUrl: 'https://example.com/2#:~:text=Eigenvalue',
          pageUrl: 'https://example.com/2',
          pageTitle: 'Linear Algebra 2',
        });
        const ctxEvt = events.find(([e]) => e === 'browser:context-menu-learning-action')?.[1] as Record<string, unknown>;
        expect(ctxEvt).toMatchObject({
          browserSessionId: finalState.id,
          action: 'save_to_note',
          selectionText: 'Eigenvalue definition',
          selectionMarkdown: '**Eigenvalue** definition',
          highlightUrl: 'https://example.com/2#:~:text=Eigenvalue',
          pageUrl: 'https://example.com/2',
          pageTitle: 'Linear Algebra 2',
        });
        expect(ctxEvt.sessionId).toBeUndefined();

        // A path alone can also identify an earlier download. Only cancel by native ID.
        const url = 'https://example.com/dropper.exe';
        const path = join(root, 'quarantine', 'dropper.exe');
        activeCallbacks.downloadStarted?.(url, 'dropper.exe', path);
        await new Promise<void>(resolve => { setImmediate(resolve); });
        expect(cancelledDownloads).toEqual([]);
        const native = activeCallbacks as ExtendedSurfaceEventCallbacks;
        native.downloadStarted?.(url, 'dropper.exe', path, { browserSessionId: finalState.id, guid: 'blocked' });
        await vi.waitFor(() => expect(cancelledDownloads).toEqual([
          { nativeDownloadId: 'blocked', url, filename: 'dropper.exe', savePath: path },
        ]));
      } finally {
        storage.dispose();
        await rm(root, { recursive: true, force: true });
      }
    });

    it('keeps manual takeover locked on BrowserSession.cancelPendingHandoff and enforces unified 79-extension executable denylist', () => {
      const session = new BrowserSession('bs_test_handoff', 'https://login.example.com', '/tmp/p', 'chat-1');
      session.controlMode = 'agent';
      const handoff = session.bindPendingHandoffContext({
        chatSessionId: 'chat-1',
        messageId: 'm1',
        toolCallId: 'tc1',
        reason: 'password_field',
      });
      expect(session.isBlockedByUserTakeover()).toBe(true);
      const cancelled = session.cancelPendingHandoff();
      expect(cancelled?.handoffId).toBe(handoff.handoffId);
      expect(session.pendingHandoff).toBeNull();
      expect(session.userTakeoverActive).toBe(true);
      expect(session.controlMode).toBe('user');
      expect(session.isBlockedByUserTakeover()).toBe(true);

      for (const ext of ['.exe', '.dmg', '.html', '.htm', '.svg', '.hta', '.lnk', '.iso', '.wasm', '.ps1', '.sh']) {
        expect(BLOCKED_EXECUTABLE_EXTENSIONS.has(ext), ext).toBe(true);
      }
      expect(BLOCKED_EXECUTABLE_EXTENSIONS.has('.bin')).toBe(false);
      expect(BLOCKED_EXECUTABLE_EXTENSIONS.size).toBe(81);
    });
  });
});
