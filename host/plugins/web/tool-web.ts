import type { Context } from '../../kernel/core.ts';
import { HttpError } from '../../platform/http/api.ts';
import { toRfc3339 } from '../../platform/time/index.ts';
import { rustTrim } from '../../platform/util/portable.ts';
import type { WebSearchFallback } from '../llm/api.ts';
import { createWebSearchToolRegistry, loadToolConfig, toolConfigFromEnv, type ToolConfig, type WebSearchToolLog } from '../mcp/portable.ts';
import {
  WebError, type CancellableWebSearchPort, type SearchInput, type SearchResult,
  type WebSearchService, type WebService, type WebFetchService,
} from './api.ts';
import { engines } from './providers.ts';
import { registerSearchSettings } from './settings.ts';

type SearchPort = WebSearchService & CancellableWebSearchPort;

export function createSearchPort(web: () => WebService, log: WebSearchToolLog): SearchPort {
  return {
    loadConfig: async (settings, signal) => settings === null
      ? toolConfigFromEnv() : loadToolConfig(settings, message => log('warn', message), signal),
    isAvailable: (engine, config) => web().isAvailable(engine, config),
    async doSearch(first: SearchInput | ToolConfig, second?: SearchInput | AbortSignal, signal?: AbortSignal) {
      const input = second === undefined || 'aborted' in second ? first as SearchInput : second;
      const cancel = second && 'aborted' in second ? second : signal;
      try {
        return await web().runSearch(input, cancel, 'keys' in first ? first : undefined);
      } catch (error) {
        if (!(error instanceof WebError) || cancel?.aborted) throw error;
        const code = error.code === 'UNAVAILABLE' || error.code === 'NO_PROVIDER' ? 'CONFIG_MISSING' : 'UNKNOWN';
        return { name: 'web_search', ok: false, args: input, error: { message: error.message },
          error_details: { code, message: error.message, suggestion: 'Check the search provider in Settings' },
          usage: { elapsed_ms: 0 } } satisfies SearchResult;
      }
    },
  };
}

export function createWebSearchFallback(ctx: Context, log: WebSearchToolLog, service: SearchPort): WebSearchFallback {
  const registry = createWebSearchToolRegistry(service, {
    db: { settings: ctx.settings, port: service }, log,
    emitEvent: (event, payload) => ctx.get('backendEvents')?.emit(event, payload),
  });
  return {
    async call({ window, streamEvent, memoryEnabled, args, signal }) {
      const [ok, , error, , citations, injectText] = await registry.callTool('web_search', args, {
        supports_tools: false, mcp_client: null, stream_event: streamEvent, stage: 'fallback',
        memory_enabled: memoryEnabled, window: window ?? null, signal,
      });
      return { ok, error, citations, injectText };
    },
  };
}

const probeInput = (query: string, engine: string | null): SearchInput => ({
  query, top_k: 1, engine, site: null, time_range: null, start: null, force_engine: null, cache: 'no-store',
});

/** Publish once. Key changes and provider disposal affect dispatch, never tool registration. */
export function createWebTools(ctx: Context, web: () => WebService, log: WebSearchToolLog) {
  const service = createSearchPort(web, log);
  const webFetch: WebFetchService = {
    async fetch(url, options) {
      try { return await web().fetch(url, options); }
      catch (error) {
        // The existing executor distinguishes a refused redirect from a transport failure.
        if (error instanceof WebError && error.cause instanceof HttpError) throw error.cause;
        throw error;
      }
    },
  };
  registerSearchSettings(ctx, () => log('info', 'Provider策略配置已保存'));

  const registry = createWebSearchToolRegistry({
    doSearch: (input, signal) => service.doSearch({ ...input, cache: 'no-store' }, signal),
  });
  const testSearchEngine = async (engine: string) => {
    const started = performance.now();
    const query = 'AI artificial intelligence';
    const [ok, , error] = await registry.callTool('web_search', { query, force_engine: engine }, {
      supports_tools: true, mcp_client: null, stream_event: null, stage: 'test', memory_enabled: null,
    });
    const base = { response_time: Math.trunc(performance.now() - started), test_query: query };
    if (ok) return { ...base, ok: true, message: `${engine}搜索引擎连接正常` };
    const message = error ?? '未知错误';
    return { ...base, ok: false, message: `${engine}搜索引擎测试失败: ${message}`, error_details: message };
  };
  ctx.commands.register<{ engine: string }>('test_search_engine', ({ engine }) => testSearchEngine(engine));
  ctx.commands.register<{ engine?: string | null }>('test_web_search_connectivity', async ({ engine }) => {
    const config = await service.loadConfig(ctx.settings);
    if (engine != null && rustTrim(engine) !== '') config.default_engine = engine;
    const result = await service.doSearch(config, probeInput('connectivity test', null), new AbortController().signal);
    return result.ok ? { success: true, usage: result.usage ?? null } : { success: false, detail: result };
  });
  ctx.commands.register('test_all_search_engines', async () => {
    const config = await service.loadConfig(ctx.settings);
    const entries = await Promise.all(Object.entries(engines).map(async ([id, name]) => {
      if (!web().isAvailable(id, config)) {
        return [id, { name, status: 'not_configured', message: '缺少API密钥或端点配置', elapsed_ms: 0 }] as const;
      }
      const started = performance.now();
      const result = await service.doSearch(config, probeInput('test connectivity', id), new AbortController().signal);
      const elapsed_ms = Math.trunc(performance.now() - started);
      return [id, result.ok
        ? { name, status: 'success', message: '连接成功', elapsed_ms, results_count: result.citations?.length ?? 0 }
        : { name, status: 'failed', message: typeof result.error === 'string' ? result.error : '未知错误', elapsed_ms }] as const;
    }));
    const success = entries.filter(([, entry]) => entry.status === 'success').length;
    const configured = entries.filter(([, entry]) => entry.status !== 'not_configured').length;
    return {
      results: Object.fromEntries(entries),
      summary: { total: entries.length, configured, success, failed: configured - success },
      timestamp: toRfc3339(BigInt(Date.now()) * 1_000_000n),
    };
  });
  return { testSearchEngine, service, webFetch };
}
