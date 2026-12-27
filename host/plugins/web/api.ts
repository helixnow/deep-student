import type { HttpRequestInit } from '../../platform/http/api.ts';
import type { SettingsStore } from '../../platform/settings/api.ts';
import type { JsonValue, ToolConfig } from '../mcp/portable.ts';

export interface RagSourceInfo {
  documentId: string; fileName: string; chunkText: string; score: number; chunkIndex: number;
  sourceType?: string; subject?: string; stage?: string;
}
export interface SearchInput {
  query: string; top_k: number; engine: string | null; site: string | null;
  time_range: string | null; start: number | null; force_engine: string | null;
  /** Connectivity probes must neither read nor populate the search result cache. */
  cache?: 'no-store';
}
export interface SearchResult {
  name: string; ok: boolean; args?: SearchInput; result?: JsonValue; error?: JsonValue;
  error_details?: { code: 'CONFIG_MISSING' | 'HTTP_CLIENT_ERROR' | 'HTTP_SERVER_ERROR' | 'TIMEOUT'
    | 'RATE_LIMIT' | 'UNREACHABLE' | 'PARSE_ERROR' | 'UNKNOWN'; message: string; suggestion: string; trace_id?: string };
  citations?: RagSourceInfo[]; usage?: JsonValue; inject_text?: string;
}
export interface WebSearchService {
  doSearch(input: SearchInput, signal?: AbortSignal): Promise<SearchResult>;
}
export interface CancellableWebSearchPort {
  loadConfig(settings: SettingsStore | null, signal?: AbortSignal): Promise<ToolConfig>;
  doSearch(config: ToolConfig, input: SearchInput, signal: AbortSignal): Promise<SearchResult>;
  isAvailable?(engine: string, config: ToolConfig): boolean;
}

interface Provider {
  readonly id: string;
  /** Higher priority wins. Equal priorities are ordered by id. */
  readonly priority?: number;
  available?(): boolean;
}
export interface WebSearchRequest {
  readonly query: string;
  readonly maxResults?: number;
  readonly provider?: string;
  readonly site?: string;
  readonly timeRange?: string;
  readonly start?: number;
  readonly signal?: AbortSignal;
}
export interface WebSearchProvider extends Provider {
  search(request: WebSearchRequest): Promise<readonly { title: string; url: string; snippet: string }[]>;
}
export interface WebFetchOptions extends Pick<HttpRequestInit, 'headers' | 'signal'> {
  readonly provider?: string;
}
export interface WebFetchProvider extends Provider {
  /** A single public GET. Redirects are handled by the caller. */
  fetch(url: string, options: WebFetchOptions): Promise<Response>;
}
export interface WebFetchService {
  fetch(url: string, options?: WebFetchOptions): Promise<Response>;
}

export type WebErrorCode = 'INVALID_REQUEST' | 'DUPLICATE_PROVIDER' | 'NO_PROVIDER' | 'UNAVAILABLE' | 'PROVIDER_FAILED';
export class WebError extends Error {
  override name = 'WebError';
  readonly code: WebErrorCode;
  readonly provider?: string;
  constructor(code: WebErrorCode, message: string, provider?: string, cause?: unknown) {
    super(message, { cause });
    this.code = code;
    this.provider = provider;
  }
}

/** Stop waiting for a settings store or provider even if it ignores cancellation. */
export async function awaitWebOperation<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  if (!signal) return run();
  signal.throwIfAborted();
  const pending = run();
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
  try {
    // The race still observes any late rejection of pending.
    const value = await Promise.race([pending, cancelled]);
    signal.throwIfAborted();
    return value;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export interface WebService extends WebFetchService {
  registerSearch(provider: WebSearchProvider): () => void;
  registerFetch(provider: WebFetchProvider): () => void;
  search(request: WebSearchRequest): Promise<SearchResult>;
  /** The retrieval tool can bind the same configuration it inspected before emitting its start event. */
  runSearch(input: SearchInput, signal?: AbortSignal, snapshot?: ToolConfig): Promise<SearchResult>;
  isAvailable(engine: string, config: ToolConfig): boolean;
}

export const webService = { name: 'web', version: '1.0.0' } as const;
export const webSearchService = { name: 'webSearch', version: '1.0.0' } as const;
export const webFetchService = { name: 'webFetch', version: '1.0.0' } as const;

declare module '@deepseek-ai/cordis' {
  interface Context {
    web: WebService;
  }
}
