import { createHostFetch, type HttpService } from '../../platform/http/api.ts';
import type { SettingsStore } from '../../platform/settings/api.ts';
import { readSettingOrNone } from '../../platform/settings/public-commands.ts';
import { loadToolConfig, type ToolConfig } from '../mcp/portable.ts';
import {
  awaitWebOperation, WebError, type SearchInput, type SearchResult, type WebFetchOptions, type WebFetchProvider,
  type WebSearchProvider, type WebSearchRequest, type WebService,
} from './api.ts';
import { engines, engineSource, pinnedProvider, pluginSource, type SearchSource } from './providers.ts';

class Providers<T extends { id: string; priority?: number }> {
  private readonly entries = new Map<string, T>();

  register(provider: T): () => void {
    const { id, priority = 0 } = provider;
    if (!id.trim() || id.trim() !== id || !Number.isFinite(priority)) {
      throw new WebError('INVALID_REQUEST', 'Invalid web provider id or priority', id);
    }
    if (this.entries.has(id)) throw new WebError('DUPLICATE_PROVIDER', 'Duplicate web provider', id);
    this.entries.set(id, provider);
    return () => {
      if (this.entries.get(id) === provider) this.entries.delete(id);
    };
  }

  isAvailable(id: string, available: (provider: T) => boolean): boolean {
    const provider = this.entries.get(id);
    if (!provider) return false;
    try { return available(provider); }
    catch { return false; }
  }

  select(id: string | undefined, available: (provider: T) => boolean): T {
    if (id !== undefined) {
      const provider = this.entries.get(id);
      if (!provider) throw new WebError('NO_PROVIDER', 'Unknown web provider', id);
      if (!this.isAvailable(id, available)) throw new WebError('UNAVAILABLE', 'Web provider is not configured', id);
      return provider;
    }
    const candidates = [...this.entries.values()].sort((a, b) =>
      (b.priority ?? 0) - (a.priority ?? 0) || (a.id < b.id ? -1 : 1));
    const provider = candidates.find(candidate => this.isAvailable(candidate.id, available));
    if (!provider) throw new WebError('NO_PROVIDER', 'No web provider is available');
    return provider;
  }
}

async function invoke<T>(provider: string, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  try {
    return await awaitWebOperation(signal, run);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof WebError) throw error;
    throw new WebError('PROVIDER_FAILED', 'Web provider failed', provider, error);
  }
}

/** One registry per host. Always resolve against the current configuration at invocation time. */
export class HostWebService implements WebService {
  readonly #searchers = new Providers<SearchSource>();
  readonly #fetchers = new Providers<WebFetchProvider>();
  readonly #settings: SettingsStore;
  readonly #log: (message: string) => void;
  readonly #http: () => HttpService | undefined;
  readonly #pinned: WebFetchProvider;

  constructor(settings: SettingsStore, http: () => HttpService | undefined, log: (message: string) => void) {
    this.#settings = settings;
    this.#log = log;
    this.#http = http;
    const fetcher = createHostFetch(http);
    for (const id of Object.keys(engines)) this.#searchers.register(engineSource(id, log, fetcher));
    this.#pinned = pinnedProvider(http);
    this.#fetchers.register(this.#pinned);
  }

  registerSearch(provider: WebSearchProvider) { return this.#searchers.register(pluginSource(provider)); }
  registerFetch(provider: WebFetchProvider) {
    return this.#fetchers.register({
      id: provider.id, priority: provider.priority,
      available: () => provider.available?.() ?? true,
      fetch: (url, options) => provider.fetch(url, options),
    });
  }

  isAvailable(engine: string, config: ToolConfig): boolean {
    return this.#searchers.isAvailable(engine, provider => provider.available(config));
  }

  async search(request: WebSearchRequest): Promise<SearchResult> {
    const { query, maxResults = 5, provider, site, timeRange, start, signal } = request;
    signal?.throwIfAborted();
    if (!query.trim()) throw new WebError('INVALID_REQUEST', 'Empty search query');
    const input = { query, top_k: maxResults, engine: provider ?? null, force_engine: null,
      site: site ?? null, time_range: timeRange ?? null, start: start ?? null };
    const result = await this.runSearch(input, signal);
    if (!result.ok) {
      throw new WebError('PROVIDER_FAILED', result.error_details?.message ?? 'Web search failed', provider);
    }
    return result;
  }

  async runSearch(input: SearchInput, signal?: AbortSignal, snapshot?: ToolConfig): Promise<SearchResult> {
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(input.top_k) || input.top_k < 0) {
      throw new WebError('INVALID_REQUEST', 'Invalid search result limit');
    }
    if (input.top_k === 0) {
      return { name: 'web_search', ok: true, args: input, result: { raw: {}, provider: 'none' }, citations: [],
        usage: { elapsed_ms: 0, retries: 0, provider_latency_ms: 0, provider: 'none' } };
    }
    const config = snapshot ?? await loadToolConfig(this.#settings, this.#log, signal);
    signal?.throwIfAborted();
    const preferred = input.force_engine ?? input.engine ?? snapshot?.default_engine
      ?? (readSettingOrNone(this.#settings, 'web_search.engine')?.trim() || undefined);
    const provider = this.#searchers.select(preferred, source => source.available(config));
    return invoke(provider.id, signal, () => provider.search(config, input, signal));
  }

  async fetch(url: string, options: WebFetchOptions = {}): Promise<Response> {
    const { signal, headers } = options;
    signal?.throwIfAborted();
    const provider = this.#fetchers.select(options.provider, source => source.available?.() ?? true);
    return invoke(provider.id, signal, async () => {
      // A remote reader must never see a private URL. The native transport pins its own lookup.
      if (provider !== this.#pinned) {
        const http = this.#http();
        if (!http) throw new WebError('UNAVAILABLE', 'Public URL checks are unavailable', provider.id);
        await http.checkPublicPinned(url, { allowLoopback: false });
        signal?.throwIfAborted();
      }
      const response = await provider.fetch(url, { signal, headers });
      if (signal?.aborted) void response.body?.cancel().catch(() => undefined);
      return response;
    });
  }
}
