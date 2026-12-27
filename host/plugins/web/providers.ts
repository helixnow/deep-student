import type { HttpService } from '../../platform/http/api.ts';
import {
  buildInjectText, citationOf, doSearch, hasValidKeys, hostAllowed, standardize, type ToolConfig,
} from '../mcp/portable.ts';
import { WebError, type SearchInput, type SearchResult, type WebFetchProvider, type WebSearchProvider } from './api.ts';

export const engines = {
  bing_rss: 'Bing RSS（免费）', google_cse: 'Google CSE', serpapi: 'SerpAPI', tavily: 'Tavily',
  brave: 'Brave', searxng: 'SearXNG', zhipu: '智谱 AI', bocha: '博查 AI', deepseek: 'DeepSeek 官方搜索',
};

export interface SearchSource {
  id: string;
  priority?: number;
  available(config: ToolConfig): boolean;
  search(config: ToolConfig, input: SearchInput, signal?: AbortSignal): Promise<SearchResult>;
}

export function engineSource(id: string, log: (message: string) => void, fetcher: typeof fetch): SearchSource {
  return {
    id, priority: id === 'bing_rss' ? 0 : -1,
    available: config => hasValidKeys(config.keys, id),
    search: (config, input, signal) => doSearch({ ...config, default_engine: id }, input, log, signal, fetcher),
  };
}

/** Only the built-in adapters can see credentials. Plugins return hits, never raw model injection text. */
export function pluginSource(provider: WebSearchProvider): SearchSource {
  const { id, priority } = provider;
  return {
    id, priority,
    available: () => provider.available?.() ?? true,
    async search(config, input, signal) {
      const hits = await provider.search({
        provider: id, query: input.query, maxResults: input.top_k, signal,
        site: input.site ?? undefined, timeRange: input.time_range ?? undefined, start: input.start ?? undefined,
      });
      const items = standardize(hits.filter(hit => hostAllowed(config, hit.url))
        .map((hit, index) => ({ ...hit, rank: index + 1, score_hint: null })), input.top_k);
      const result = { raw: {}, provider: id };
      return {
        name: 'web_search', ok: true, args: input, result, citations: items.map(citationOf),
        inject_text: buildInjectText(config, { ...result, items }),
      };
    },
  };
}

export function pinnedProvider(getHttp: () => HttpService | undefined): WebFetchProvider {
  return {
    id: 'public-pinned',
    available: () => typeof getHttp()?.fetch === 'function',
    async fetch(url, { headers, signal }) {
      const http = getHttp();
      if (!http) throw new WebError('UNAVAILABLE', 'Public web transport is unavailable');
      return http.fetch(url, { destination: 'public-pinned', allowLoopback: false, redirect: 'manual', headers, signal });
    },
  };
}
