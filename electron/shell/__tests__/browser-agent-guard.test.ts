import { describe, expect, it } from 'vitest';
import { AgentNavigationGuard, isNonIdempotentMethod } from '../browser-agent-guard.ts';

type Hook = (details: Record<string, unknown>, callback: (response: { cancel?: boolean }) => void) => void;

function fakeSession(proxy = 'DIRECT') {
  const hooks: { beforeRequest?: Hook; headersReceived?: Hook } = {};
  const session = {
    webRequest: {
      onBeforeRequest: (hook: Hook) => { hooks.beforeRequest = hook; },
      onHeadersReceived: (hook: Hook) => { hooks.headersReceived = hook; },
    },
    resolveProxy: async () => proxy,
  };
  const call = (hook: Hook | undefined, details: Record<string, unknown>) =>
    new Promise<{ cancel?: boolean }>((resolve) => hook!(details, resolve));
  return { session: session as unknown as Parameters<AgentNavigationGuard['installSession']>[0], hooks, call };
}

describe('AgentNavigationGuard RT-B1 P0 hardening', () => {
  it('isolates DNS timeout semaphore per hostname', async () => {
    let releaseSlow: (value: string[]) => void = () => undefined;
    let slowPending = true;
    const lookups: string[] = [];
    const g = new AgentNavigationGuard({
      lookup: async (host) => {
        lookups.push(host);
        if (host === 'slow.test' && slowPending) return new Promise((resolve) => { releaseSlow = resolve; });
        return ['93.184.216.34'];
      },
      timeoutMs: 40,
    });
    g.setPolicy({ agentPrivateNetworkGuard: true, agentAllowInsecureHttp: false });

    expect(await g.check('https://slow.test/')).toBe('DNS resolution timed out');
    expect(await g.check('https://slow.test/again')).toBe('DNS resolver is busy');
    expect(await g.check('https://public.test/')).toBeNull();
    expect(lookups).toEqual(['slow.test', 'public.test']);

    slowPending = false;
    releaseSlow(['93.184.216.34']);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await g.check('https://slow.test/after')).toBeNull();
  });

  it('disables 15s DNS cache for write methods and non-DIRECT proxy', async () => {
    expect(isNonIdempotentMethod('POST')).toBe(true);
    expect(isNonIdempotentMethod('PUT')).toBe(true);
    expect(isNonIdempotentMethod('DELETE')).toBe(true);
    expect(isNonIdempotentMethod('PATCH')).toBe(true);
    expect(isNonIdempotentMethod('GET')).toBe(false);

    let ip = '93.184.216.34';
    const lookups: string[] = [];
    const g = new AgentNavigationGuard({
      lookup: async (host) => { lookups.push(host); return [ip]; },
      dnsCacheTtlMs: 15_000,
      now: () => 1_000,
    });
    const { session, hooks, call } = fakeSession('DIRECT');
    g.installSession(session);
    g.setPolicy({ agentPrivateNetworkGuard: true, agentAllowInsecureHttp: false });

    expect(await call(hooks.beforeRequest, { url: 'https://public.test/a', resourceType: 'xhr', method: 'GET' })).toEqual({});
    expect(await call(hooks.beforeRequest, { url: 'https://public.test/a', resourceType: 'xhr', method: 'GET' })).toEqual({});
    expect(lookups).toHaveLength(1);

    ip = '127.0.0.1';
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      expect(await call(hooks.beforeRequest, { url: 'https://public.test/a', resourceType: 'xhr', method })).toEqual({ cancel: true });
    }
    expect(lookups).toHaveLength(5);

    const proxiedLookups: string[] = [];
    let proxiedIp = '93.184.216.34';
    const pg = new AgentNavigationGuard({
      lookup: async (host) => { proxiedLookups.push(host); return [proxiedIp]; },
      dnsCacheTtlMs: 15_000,
      now: () => 1_000,
    });
    const proxied = fakeSession('PROXY 127.0.0.1:7890');
    pg.installSession(proxied.session);
    pg.setPolicy({ agentPrivateNetworkGuard: true, agentAllowInsecureHttp: false });

    expect(await proxied.call(proxied.hooks.beforeRequest, { url: 'https://public.test/a', resourceType: 'xhr', method: 'GET' })).toEqual({});
    proxiedIp = '10.0.0.8';
    expect(await proxied.call(proxied.hooks.beforeRequest, { url: 'https://public.test/b', resourceType: 'xhr', method: 'GET' })).toEqual({ cancel: true });
    expect(proxiedLookups).toHaveLength(2);
  });

  it('supports grantLocalAccess, revokeLocalAccess, initiator check, and lockdown()', async () => {
    const g = new AgentNavigationGuard({
      lookup: async (host) => (host === 'intranet.test' ? ['10.20.30.40'] : ['93.184.216.34']),
    });
    const { session, hooks, call } = fakeSession('DIRECT');
    g.installSession(session);
    g.setPolicy({ agentPrivateNetworkGuard: true, agentAllowInsecureHttp: false });

    expect(() => g.grantLocalAccess('http://' + '0.0.0.0:5173', 'loopback')).toThrow();
    expect(() => g.grantLocalAccess('http://' + '[::]:5173', 'loopback')).toThrow();
    expect(() => g.grantLocalAccess('http://' + '[::ffff:127.0.0.1]:5173', 'loopback')).toThrow();
    expect(() => g.grantLocalAccess('*' + '.edu.cn', 'local')).toThrow();

    g.grantLocalAccess('http://localhost:5173', 'loopback');
    g.grantLocalAccess('https://intranet.test', 'local');
    expect(g.listLocalAccessGrants()).toHaveLength(2);

    expect(await call(hooks.beforeRequest, { url: 'http://localhost:5173/', resourceType: 'mainFrame', method: 'GET' })).toEqual({});
    expect(await call(hooks.beforeRequest, { url: 'https://intranet.test/', resourceType: 'mainFrame', method: 'GET' })).toEqual({});
    expect(await call(hooks.beforeRequest, { url: 'http://localhost:5174/', resourceType: 'mainFrame', method: 'GET' })).toEqual({ cancel: true });

    expect(await call(hooks.beforeRequest, {
      url: 'http://localhost:5173/data',
      resourceType: 'xhr',
      method: 'POST',
      initiator: 'http://localhost:5173',
    })).toEqual({});

    expect(await call(hooks.beforeRequest, {
      url: 'http://localhost:5173/data',
      resourceType: 'xhr',
      method: 'POST',
      initiator: 'https://public.test',
    })).toEqual({ cancel: true });

    expect(await call(hooks.beforeRequest, {
      url: 'https://intranet.test/data',
      resourceType: 'xhr',
      method: 'POST',
    })).toEqual({ cancel: true });

    expect(g.revokeLocalAccess('http://localhost:5173')).toBe(true);
    expect(await call(hooks.beforeRequest, { url: 'http://localhost:5173/', resourceType: 'mainFrame', method: 'GET' })).toEqual({ cancel: true });

    g.setPolicy({ agentPrivateNetworkGuard: false, agentAllowInsecureHttp: true });
    g.grantLocalAccess('http://localhost:5173', 'loopback');
    g.lockdown();
    expect(g.policy).toEqual({ agentPrivateNetworkGuard: true, agentAllowInsecureHttp: false });
    expect(g.listLocalAccessGrants()).toEqual([]);
  });

  it('blocks cross-address-space will-redirect from public page to granted loopback origin', () => {
    const g = new AgentNavigationGuard({ lookup: async () => ['93.184.216.34'] });
    g.setPolicy({ agentPrivateNetworkGuard: true, agentAllowInsecureHttp: false });
    g.grantLocalAccess('http://localhost:5173', 'loopback');

    const listeners = new Map<string, Array<(event: Record<string, unknown>) => void>>();
    let currentUrl = 'https://public.test/start';
    const contents = {
      getURL: () => currentUrl,
      on: (name: string, fn: (event: Record<string, unknown>) => void) => {
        const list = listeners.get(name) ?? [];
        list.push(fn);
        listeners.set(name, list);
      },
    } as unknown as Parameters<AgentNavigationGuard['attachContents']>[0];
    g.attachContents(contents);

    const emitRedirect = (targetUrl: string) => {
      let prevented = false;
      const event = { url: targetUrl, isMainFrame: true, isSameDocument: false, preventDefault: () => { prevented = true; } };
      for (const fn of listeners.get('will-redirect') ?? []) fn(event);
      return prevented;
    };

    expect(emitRedirect('http://localhost:5173/target')).toBe(true);
    currentUrl = 'http://localhost:5173/a';
    expect(emitRedirect('http://localhost:5173/b')).toBe(false);
  });

  it('SEC-05: starts fail-closed on cold boot and blocks public-initiator mainFrame navigation to granted localhost', async () => {
    const g = new AgentNavigationGuard({ lookup: async () => ['93.184.216.34'] });
    expect(g.policy).toEqual({ agentPrivateNetworkGuard: true, agentAllowInsecureHttp: false });

    const { session, hooks, call } = fakeSession('DIRECT');
    g.installSession(session);
    g.grantLocalAccess('http://localhost:5173', 'loopback');

    // Direct navigation (no initiator) is allowed
    expect(await call(hooks.beforeRequest, {
      url: 'http://localhost:5173/app',
      resourceType: 'mainFrame',
      method: 'GET',
    })).toEqual({});

    // JS location.href / Meta Refresh from public origin to granted localhost is BLOCKED
    expect(await call(hooks.beforeRequest, {
      url: 'http://localhost:5173/app',
      resourceType: 'mainFrame',
      method: 'GET',
      initiator: 'https://public.test',
    })).toEqual({ cancel: true });

    // Same-origin mainFrame navigation is ALLOWED
    expect(await call(hooks.beforeRequest, {
      url: 'http://localhost:5173/next',
      resourceType: 'mainFrame',
      method: 'GET',
      initiator: 'http://localhost:5173',
    })).toEqual({});
  });

  it('A2-C3: rejects link-local/multicast DNS for local grants and blocks stripped/null initiator via committed document origin', async () => {
    const g = new AgentNavigationGuard({
      lookup: async (host) => (host === 'meta.test' ? ['169.254.169.254'] : host === 'mcast.test' ? ['224.0.0.1'] : ['10.1.2.3']),
    });
    const { session, hooks, call } = fakeSession('DIRECT');
    g.installSession(session);
    g.grantLocalAccess('https://meta.test', 'local');
    g.grantLocalAccess('https://mcast.test', 'local');
    g.grantLocalAccess('http://localhost:5173', 'loopback');

    expect(await call(hooks.beforeRequest, { url: 'https://meta.test/', resourceType: 'mainFrame', method: 'GET' })).toEqual({ cancel: true });
    expect(await call(hooks.beforeRequest, { url: 'https://mcast.test/', resourceType: 'mainFrame', method: 'GET' })).toEqual({ cancel: true });

    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const contents = {
      id: 42,
      getURL: () => 'https://public.test/page',
      on: (name: string, fn: (...args: unknown[]) => void) => {
        const list = listeners.get(name) ?? [];
        list.push(fn);
        listeners.set(name, list);
      },
    } as unknown as Parameters<AgentNavigationGuard['attachContents']>[0];
    g.attachContents(contents);

    // Stripped / 'null' initiator from committed public document (webContentsId=42) is BLOCKED
    expect(await call(hooks.beforeRequest, {
      url: 'http://localhost:5173/app',
      resourceType: 'mainFrame',
      method: 'GET',
      initiator: 'null',
      webContentsId: 42,
    })).toEqual({ cancel: true });

    // Once webContents is destroyed, committed origin is cleaned up
    for (const fn of listeners.get('destroyed') ?? []) fn();
    expect(await call(hooks.beforeRequest, {
      url: 'http://localhost:5173/app',
      resourceType: 'mainFrame',
      method: 'GET',
      webContentsId: 42,
    })).toEqual({});
  });

  it('F3-1: unlocks default user policy on Host ready unless explicitly locked, and enforces onHeadersReceived IP check under proxy failover/mismatch', async () => {
    const g = new AgentNavigationGuard({ lookup: async () => ['93.184.216.34'] });
    expect(g.policy.agentPrivateNetworkGuard).toBe(true);
    g.unlockForHostReady();
    expect(g.policy).toEqual({ agentPrivateNetworkGuard: false, agentAllowInsecureHttp: false });

    g.lockdown();
    expect(g.policy).toEqual({ agentPrivateNetworkGuard: true, agentAllowInsecureHttp: false });
    g.setPolicy({ agentPrivateNetworkGuard: true, agentAllowInsecureHttp: true });
    g.unlockForHostReady();
    expect(g.policy).toEqual({ agentPrivateNetworkGuard: true, agentAllowInsecureHttp: true });

    const pureProxy = fakeSession('PROXY 127.0.0.1:7890');
    const pg = new AgentNavigationGuard({ lookup: async () => ['93.184.216.34'] });
    pg.installSession(pureProxy.session);
    pg.setPolicy({ agentPrivateNetworkGuard: true, agentAllowInsecureHttp: true });
    expect(await pureProxy.call(pureProxy.hooks.headersReceived, { url: 'http://public.test/ok', ip: '127.0.0.1' })).toEqual({});
    expect(await pureProxy.call(pureProxy.hooks.headersReceived, { url: 'http://public.test/rebind', ip: '10.0.0.8' })).toEqual({ cancel: true });

    const failoverProxy = fakeSession('PROXY 127.0.0.1:7890; DIRECT');
    const fg = new AgentNavigationGuard({ lookup: async () => ['93.184.216.34'] });
    fg.installSession(failoverProxy.session);
    fg.setPolicy({ agentPrivateNetworkGuard: true, agentAllowInsecureHttp: true });
    expect(await failoverProxy.call(failoverProxy.hooks.headersReceived, { url: 'http://public.test/failover', ip: '127.0.0.1' })).toEqual({ cancel: true });
  });
});
