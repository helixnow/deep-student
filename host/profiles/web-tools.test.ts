import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { importProfile, resolveProfile } from '../kernel/profile.ts';
import { createTestHost } from '../kernel/testing.ts';
import { withTimeout } from '../platform/concurrency/index.ts';
import type { ExecutionContext } from '../plugins/chat/api.ts';
import { FetchChatToolExecutor } from '../plugins/agent-skills/src/tools/fetch-chat-executor.ts';
import { DEEPSEEK_API_KEY_SETTING, DEEPSEEK_FETCH_ENABLED_SETTING, DEEPSEEK_FETCH_ENDPOINT } from '../plugins/agent-skills/src/tools/fetch-executor.ts';
import { memorySettings, unavailableStorage } from '../plugins/agent-skills/tests/platform-stubs.ts';
import { page, pinnedHttp } from '../plugins/agent-skills/tests/web-fetch-transport.ts';

function context(signal: AbortSignal | null = null) {
  return {
    session_id: 'session', block_id: 'block', cancellation_token: signal, isCancelled: () => signal?.aborted ?? false,
    emitToolCallStart() {}, emitToolCallEnd() {}, emitToolCallError() {}, saveToolBlock: vi.fn(),
  } as unknown as ExecutionContext;
}

async function install(platform: 'desktop' | 'mobile') {
  const connections: string[] = [];
  const settings = memorySettings();
  const http = pinnedHttp(async host => [{ address: host === 'local.test' || host.endsWith('localhost') ? '127.0.0.1' : '93.184.216.34' }], ({ url }) => {
    connections.push(url.href);
    return url.pathname === '/redirect' ? page(302, { location: 'http://127.0.0.1/health' }) : page(200, { body: 'direct' });
  });
  const direct = http.fetch;
  const builtin = vi.fn(async (_body: unknown) => Response.json({ content: 'builtin' }));
  http.fetch = (url, init) => String(url) === DEEPSEEK_FETCH_ENDPOINT ? builtin(init?.body) : direct(url, init);
  const ids = ['dstu.platform.paths', 'dstu.agent-skills', 'dstu.mobile.web-search', 'dstu.browser', 'dstu.web'];
  const entries = await resolveProfile(fileURLToPath(new URL('./' + platform + '.json', import.meta.url)));
  const plugins = await importProfile(entries.filter(entry => ids.includes(entry.id)));
  const host = await createTestHost({
    plugins: plugins.map(entry => entry.plugin),
    provide: {
      http, storage: unavailableStorage(), settings, files: {}, featureFlags: {},
      log: { logger: () => ({ debug() {}, info() {}, warn() {} }) },
    },
  });
  onTestFinished(() => host.dispose());
  const executor = host.ctx.agentTools.toolExecutors().find(tool => tool.name() === 'FetchExecutor')!;
  const ctx = context();
  const run = (url: string) => executor.execute!({ id: 'call', name: 'builtin-web_fetch', arguments: { url } }, ctx);
  return { host, http, settings, builtin, connections, executor, run, ctx };
}

it.each(['desktop', 'mobile'] as const)('%s routes public fetches through the current provider and confines redirects', async platform => {
  const { host, connections, executor, run, ctx } = await install(platform);
  const port = host.ctx.webFetch;
  const remote = vi.fn(async (url: string) => url.endsWith('/redirect')
    ? page(302, { location: 'https://local.test/private' })
    : page(200, { body: 'remote' }));
  const provider = { id: 'reader', priority: 5, fetch: remote };
  const remove = host.ctx.web.registerFetch(provider);
  expect(await run('https://public.test/page')).toMatchObject({ success: true, output: { content: 'remote' } });
  expect(await run('https://public.test/redirect')).toMatchObject({ success: false, error: 'HTTP request failed with status 302: Found' });
  expect(await run('https://local.test/page')).toMatchObject({ success: false, error: 'Blocked: URL resolves to internal IP address' });
  const loopback = 'http://127.0.0.1/health';
  expect(executor.sensitivityLevelForCall!('web_fetch', { url: loopback })).toBe('high');
  expect(await run(loopback)).toMatchObject({ success: true, output: { content: 'direct' } });
  expect(remote.mock.calls.map(([url]) => url)).toEqual(['https://public.test/page', 'https://public.test/redirect']);
  expect(connections).toEqual([loopback]);
  remove();
  expect(await run('https://public.test/page')).toMatchObject({ success: true, output: { content: 'direct' } });
  expect(connections).toEqual([loopback, 'https://public.test/page']);
  expect(ctx.saveToolBlock).toHaveBeenCalledTimes(5);
  const unregister = host.ctx.web.registerFetch(provider);
  remove();
  expect(await (await port.fetch('https://public.test/page')).text()).toBe('remote');
  unregister();
});

it.each(['desktop', 'mobile'] as const)('%s keeps approved local URLs out of both configured readers', async platform => {
  const { host, settings, builtin, connections, run } = await install(platform);
  settings.save(DEEPSEEK_FETCH_ENABLED_SETTING, 'true');
  await settings.saveSecret(DEEPSEEK_API_KEY_SETTING, 'configured');
  const remote = vi.fn(async () => page(200, { body: 'remote' }));
  host.ctx.web.registerFetch({ id: 'remote', priority: 5, fetch: remote });
  const local = ['http://api.localhost/redirect', 'http://127.1/private', 'http://[::1]/private'];
  for (const url of local) expect(await run(url)).toMatchObject({ success: true, output: { content: 'direct' } });
  expect(connections).toEqual([local[0], 'http://127.0.0.1/health', 'http://127.0.0.1/private', local[2]]);
  expect(await run('https://local.test/private')).toMatchObject({ success: false });
  expect(builtin).not.toHaveBeenCalled();
  expect(remote).not.toHaveBeenCalled();
  const url = 'https://public.test/page';
  expect(await run(url)).toMatchObject({ success: true, output: { content: 'builtin' } });
  expect(builtin).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ url }));
});

it.each(['cancel', 'timeout'])('returns on %s without waiting for an uncooperative fetch provider', async mode => {
  const { host, http } = await install('desktop');
  const controller = new AbortController();
  const ctx = context(controller.signal);
  const executor = new FetchChatToolExecutor({
    settings: () => null, http: () => http, files: () => null, webFetch: () => host.ctx.webFetch,
    timeoutMs: mode === 'timeout' ? 10 : 10_000, artifactRoot: () => { throw new Error('unexpected binary'); },
    log: { debug() {}, info() {}, warn() {} },
  });
  let start!: () => void, fail!: (error: Error) => void;
  const entered = new Promise<void>(resolve => { start = resolve; });
  const deferred = new Promise<Response>((_, reject) => { fail = reject; });
  host.ctx.web.registerFetch({ id: 'slow', priority: 5, fetch: () => { start(); return deferred; } });
  const pending = executor.execute({ id: 'call', name: 'web_fetch', arguments: { url: 'https://public.test/page' } }, ctx);
  await withTimeout(entered, 2000);
  if (mode === 'cancel') controller.abort();
  try {
    expect(await withTimeout(pending, 1000)).toMatchObject({
      success: false, error: mode === 'cancel' ? 'Fetch cancelled during HTTP request' : expect.stringMatching(/timeout/i),
    });
  } finally {
    fail(new Error('late provider failure'));
  }
  expect(ctx.saveToolBlock).toHaveBeenCalledTimes(1);
});

describe.each(['desktop', 'mobile'] as const)('%s web tools', platform => {
  it.each(['default', 'extension', 'fallback'])('stops reading credentials when %s search is cancelled', async route => {
    const { host, settings } = await install(platform);
    settings.save('session.selected_search_engines', 'library');
    const search = vi.fn(async () => []);
    host.ctx.web.registerSearch({ id: 'library', priority: 5, search });
    let start!: () => void, fail!: (error: Error) => void;
    const entered = new Promise<void>(resolve => { start = resolve; });
    const deferred = new Promise<string | null>((_, reject) => { fail = reject; });
    const read = vi.spyOn(settings, 'getSecret').mockImplementationOnce(() => { start(); return deferred; });
    const controller = new AbortController();
    const signal = controller.signal;
    const pending = route === 'fallback'
      ? host.ctx.llmWebSearchFallback.call({ window: null, streamEvent: 'chat', memoryEnabled: false, args: { query: 'search', top_k: 1 }, signal })
      : host.ctx.web.search({ query: 'search', provider: route === 'extension' ? 'library' : undefined, signal });
    await withTimeout(entered, 2000);
    controller.abort(new Error('stop search'));
    try {
      const settled = withTimeout<unknown>(pending, 500);
      if (route === 'fallback') await expect(settled).resolves.toMatchObject({ ok: false, error: 'MCP 调用已取消' });
      else await expect(settled).rejects.toBe(signal.reason);
    } finally {
      fail(new Error('late settings failure'));
      await new Promise(resolve => setImmediate(resolve));
    }
    expect(read).toHaveBeenCalledTimes(1);
    expect(search).not.toHaveBeenCalled();
  });

  it('checks live connectivity after success, failure and recovery without disturbing cached searches', async () => {
    const { host, settings, http } = await install(platform);
    const endpoint = 'https://' + platform + '.example.org';
    await settings.saveSecret('web_search.searxng.endpoint', endpoint);
    let healthy = true;
    const requests: string[] = [];
    http.fetch = async url => {
      const target = new URL(url);
      if (target.origin !== endpoint) return new Response('<rss><channel/></rss>');
      requests.push(target.searchParams.get('q')!);
      return healthy
        ? Response.json({ results: [{ title: 'Hit ' + requests.length, url: 'https://example.org/', content: 'Text' }] })
        : new Response('unavailable', { status: 403 });
    };
    const engine = 'searxng';
    const search = () => host.ctx.web.search({ query: 'connectivity test', maxResults: 1, provider: engine });
    const initial = await search();
    expect(await search()).toEqual(initial);
    expect(requests).toEqual(['connectivity test']);
    for (healthy of [true, false, true]) {
      requests.length = 0;
      const single = await host.invoke('test_search_engine', { engine });
      const all = await host.invoke('test_all_search_engines', {});
      const connection = await host.invoke('test_web_search_connectivity', { engine });
      expect(requests).toEqual(['AI artificial intelligence', 'test connectivity', 'connectivity test']);
      expect(single).toMatchObject({ ok: healthy });
      expect(all).toMatchObject({ results: { searxng: { status: healthy ? 'success' : 'failed' } } });
      expect(connection).toMatchObject({ success: healthy });
      expect(await search()).toEqual(initial);
      expect(requests).toHaveLength(3);
    }
  });

  it.each([200, 403, 503])('cancels a stalled HTTP %i body after receiving headers', async status => {
    const { host, executor } = await install(platform);
    let start!: () => void;
    const reading = new Promise<void>(resolve => { start = resolve; });
    const cancel = vi.fn();
    host.ctx.web.registerFetch({ id: 'slow-body', priority: 10, fetch: async () => new Response(
      new ReadableStream<Uint8Array>({ pull: start, cancel }, { highWaterMark: 0 }), { status }) });
    const controller = new AbortController();
    const ctx = context(controller.signal);
    const result = executor.execute!({
      id: 'call', name: 'web_fetch', arguments: { url: 'https://public.test/stalled' },
    }, ctx);
    await withTimeout(reading, 2000);
    controller.abort();
    const failure = { success: false, error: 'Fetch cancelled while reading response' };
    expect(await withTimeout(result, 1000)).toMatchObject(failure);
    expect(ctx.saveToolBlock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(failure));
    expect(cancel).toHaveBeenCalledExactlyOnceWith(controller.signal.reason);
  });
});

it('rejects pre-cancelled mobile model fallback without querying a provider', async () => {
  const { host, settings } = await install('mobile');
  settings.save('session.selected_search_engines', 'fast');
  const search = vi.fn(async () => [{ title: 'late', url: 'https://example.org/', snippet: 'late' }]);
  host.ctx.web.registerSearch({ id: 'fast', search });
  const result = await host.ctx.llmWebSearchFallback.call({
    window: null, streamEvent: 'cancelled', memoryEnabled: false, args: { query: 'search', top_k: 1 }, signal: AbortSignal.abort(),
  });
  expect(result).toMatchObject({ ok: false, citations: null, injectText: null });
  expect(search).not.toHaveBeenCalled();
});
