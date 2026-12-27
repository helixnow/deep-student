import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createTestHost, definePlugin, type TestPluginEntry } from '../../../kernel/testing.ts';
import { withTimeout } from '../../../platform/concurrency/index.ts';
import type { SettingsStore } from '../../../platform/settings/api.ts';
import browser from '../../browser/index.ts';
import mcp from '../../mcp/index.ts';
import { WebError, type SearchInput, type WebSearchRequest } from '../api.ts';
import web from '../index.ts';
import { HostWebService } from '../service.ts';

const query = 'water cycle';
const input: SearchInput = { query, top_k: 1, engine: null, force_engine: null, site: null, start: null, time_range: null };
const hit = (title: string) => ({ title, url: `https://example.org/${title}`, snippet: 'water' });
const registry = () => new HostWebService({
  get: () => null, getSecret: async () => 'private-setting',
} as unknown as SettingsStore, () => undefined, () => undefined);

describe('web provider routing', () => {
  it.each([['beta', 'alpha'], ['alpha', 'beta']])('selects by live availability, priority and id after %s then %s', async (a, b) => {
    const service = registry();
    let enabled = false;
    for (const id of [a, b]) service.registerSearch({ id, priority: 2, search: async () => [hit(id)] });
    service.registerSearch({ id: 'disabled', priority: 10, available: () => { throw new Error('locked'); }, search: async () => [] });
    const remove = service.registerSearch({ id: 'first', priority: 3, available: () => enabled, search: async () => [hit('first')] });
    expect((await service.search({ query })).citations?.[0]?.fileName).toBe('alpha');
    await expect(service.search({ query, provider: 'first' })).rejects.toMatchObject({ code: 'UNAVAILABLE', provider: 'first' });
    enabled = true;
    expect((await service.search({ query })).citations?.[0]?.fileName).toBe('first');
    expect((await service.search({ query, provider: b })).citations?.[0]?.fileName).toBe(b);
    expect(() => service.registerSearch({ id: 'first', search: async () => [] })).toThrow(WebError);
    remove();
    await expect(service.search({ query, provider: 'first' })).rejects.toMatchObject({ code: 'NO_PROVIDER' });
    service.registerSearch({ id: 'first', priority: 3, search: async () => [hit('replacement')] });
    remove();
    expect((await service.search({ query })).citations?.[0]?.fileName).toBe('replacement');
  });

  it('limits citations and injection after deduplication without exposing the settings snapshot', async () => {
    const service = registry();
    const search = vi.fn(async (_request: WebSearchRequest) => [hit('a'), hit('a'), hit('b'), hit('extra')]);
    service.registerSearch({ id: 'library', search });
    const result = await service.search({ query, provider: 'library', maxResults: 2 });
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ query, maxResults: 2 }));
    expect(JSON.stringify(search.mock.calls)).not.toContain('private-setting');
    expect(result.citations?.map(source => source.fileName)).toEqual(['a', 'b']);
    expect(result.inject_text).toContain('https://example.org/b');
    expect(JSON.stringify(result)).not.toContain('extra');
    expect((await service.search({ query, provider: 'library', maxResults: 0 })).citations).toEqual([]);
    for (const maxResults of [-1, 0.5, NaN, Infinity]) {
      await expect(service.search({ query, maxResults })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    }
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('preserves cancellation and does not forward internal provider failures as tool text', async () => {
    const service = registry();
    const controller = new AbortController();
    const search = vi.fn(async ({ signal }: WebSearchRequest) => {
      if (signal) {
        expect(signal).toBe(controller.signal);
        controller.abort(new Error('stop'));
        return [hit('late')];
      }
      throw new Error('sensitive provider message');
    });
    service.registerSearch({ id: 'offline', search });
    await expect(service.search({ query, provider: 'offline' })).rejects.toMatchObject({
      name: 'WebError', code: 'PROVIDER_FAILED', provider: 'offline', message: 'Web provider failed',
    });
    const pending = service.search({ query, provider: 'offline', signal: controller.signal });
    await expect(pending).rejects.toThrow('stop');
    await expect(service.search({ query, signal: controller.signal })).rejects.toBe(controller.signal.reason);
    expect(search).toHaveBeenCalledTimes(2);
    await expect(service.fetch('https://example.org')).rejects.toMatchObject({ code: 'NO_PROVIDER' });
  });
});

async function install(entries: TestPluginEntry[], settings: Map<string, string>, fetch: typeof globalThis.fetch) {
  const host = await createTestHost({
    plugins: entries,
    provide: {
      settings: {
        get: (key: string) => settings.get(key) ?? null, getSecret: async (key: string) => settings.get(key) ?? null,
      },
      storage: {}, featureFlags: {}, http: { fetch },
      secrets: { openStore: () => ({ getSecret: async () => null }) },
      log: { logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }) },
    },
  });
  onTestFinished(() => host.dispose());
  return host.ctx;
}

it('keeps tool identity across credential changes and partitions cached results by credentials', async () => {
  vi.stubEnv('TAVILY_API_KEY', '');
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const settings = new Map([['web_search.engine', 'tavily'], ['session.selected_search_engines', 'tavily']]);
  const request = vi.fn(async (_url: string | URL | Request, options?: RequestInit) => {
    const key = new Headers(options?.headers).get('authorization');
    return Response.json({ results: [hit(key === 'Bearer first' ? 'one' : 'two')] });
  });
  const ctx = await install([browser, mcp, web], settings, request);
  const port = ctx.webSearch, fetch = ctx.webFetch, registry = ctx.mcp.registry;
  const run = () => registry.callTool('web_search', { query, top_k: 1 }, {
    supports_tools: true, mcp_client: null, stream_event: null, stage: 'tool_call', memory_enabled: null,
  });
  expect((await run())[0]).toBe(false);
  settings.set('web_search.api_key.tavily', 'first');
  expect((await run())[4]?.[0]?.fileName).toBe('one');
  expect((await run())[4]?.[0]?.fileName).toBe('one');
  expect(request).toHaveBeenCalledTimes(1);
  settings.set('web_search.api_key.tavily', 'second');
  expect((await run())[4]?.[0]?.fileName).toBe('two');
  settings.delete('web_search.api_key.tavily');
  expect(await port.doSearch(input)).toMatchObject({ ok: false, error_details: { code: 'CONFIG_MISSING' } });
  expect(request).toHaveBeenCalledTimes(2);
  expect(ctx.webSearch).toBe(port);
  expect(ctx.webFetch).toBe(fetch);
  expect(ctx.mcp.registry).toBe(registry);
});

it('routes the same session through extensions from the tool registry and the model fallback', async () => {
  const settings = new Map([['session.selected_search_engines', 'library,archive'], ['web_search.reranker.top_k', '10']]);
  const request = vi.fn(async () => { throw new Error('unexpected transport'); });
  const ctx = await install([web, browser, mcp], settings, request);
  const remove = ctx.web.registerSearch({ id: 'library', search: async () => [hit('one')] });
  ctx.web.registerSearch({ id: 'archive', search: async () => [hit('two')] });
  const result = await ctx.mcp.registry.callTool('web_search', { query, top_k: 1 }, {
    supports_tools: true, mcp_client: null, stream_event: null, stage: 'tool_call', memory_enabled: null,
  });
  expect(result[1]).toMatchObject({ providers: { library: 1, archive: 1 }, total_unique_results: 1 });
  expect(result[4]).toHaveLength(1);
  remove();
  const fallback = await ctx.llmWebSearchFallback.call({
    window: null, streamEvent: 'chat', memoryEnabled: false, args: { query, top_k: 1 },
  });
  expect(fallback).toMatchObject({ ok: true, citations: [{ fileName: 'two' }] });
  expect(request).not.toHaveBeenCalled();
});

it.each(['callTool', 'callToolWithDetails'] as const)('cancels pending and pre-aborted searches through %s', async method => {
  const settings = new Map([['session.selected_search_engines', 'library']]);
  const ctx = await install([browser, web, mcp], settings, async () => { throw new Error('unexpected transport'); });
  const controller = new AbortController();
  let started!: (signal: AbortSignal) => void;
  const entered = new Promise<AbortSignal>(resolve => { started = resolve; });
  const search = vi.fn(async ({ signal }: WebSearchRequest) => {
    started(signal!);
    await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }));
    return [hit('late')];
  });
  ctx.web.registerSearch({ id: 'library', search });
  const run = () => ctx.mcp.registry[method]('web_search', { query }, {
    supports_tools: true, mcp_client: null, stream_event: null, stage: 'tool_call', memory_enabled: null, signal: controller.signal,
  });
  const result = run();
  const signal = await entered;
  controller.abort();
  expect((await result).slice(0, 3)).toEqual([false, null, 'MCP 调用已取消']);
  expect(signal.aborted).toBe(true);
  expect((await run())[0]).toBe(false);
  expect(search).toHaveBeenCalledTimes(1);
});

it('limits a community plugin with only service:web to the declared web operations', async () => {
  const host = await createTestHost({
    plugins: [web], provide: { settings: { get: () => null, getSecret: async () => 'protected' }, http: {} },
  });
  onTestFinished(() => host.dispose());
  const id = 'sample.reader';
  const plugin = definePlugin({
    meta: { id }, inject: ['web'],
    async apply(ctx) {
      expect(() => ctx.get('settings')).toThrow(/PERMISSION_UNDECLARED/);
      expect(() => ctx.get('http')).toThrow(/PERMISSION_UNDECLARED/);
      const service = ctx.get('web')!;
      for (const key of ['settings', 'http', 'searchers', 'fetchers', 'pinned', 'log']) {
        expect(Reflect.get(service, key)).toBeUndefined();
      }
      const remove = service.registerSearch({ id: 'local', search: async () => [hit('one')] });
      expect((await service.search({ query, provider: 'local' })).citations?.[0]?.fileName).toBe('one');
      remove();
    },
  });
  await host.runtime.installEntry({ plugin, packageRoot: host.app.dataDir, manifest: {
    id, packageName: 'deepstudent-plugin-sample-reader', version: '1.0.0', engines: '^0.11',
    platforms: ['desktop'], requires: {}, permissions: ['service:web'],
  } });
});

it('stops waiting for a search provider that ignores caller cancellation', async () => {
  const service = registry();
  let started!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const pending = new Promise<void>(resolve => { release = resolve; });
  service.registerSearch({ id: 'slow', search: async () => { started(); await pending; return [hit('late')]; } });
  const controller = new AbortController();
  const result = service.search({ query, provider: 'slow', signal: controller.signal });
  await withTimeout(entered, 2000);
  controller.abort(new Error('cancel search'));
  try { await expect(withTimeout(result, 1000)).rejects.toBe(controller.signal.reason); }
  finally { release(); }
});
