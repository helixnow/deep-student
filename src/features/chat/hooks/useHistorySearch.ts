import { useCallback, useEffect, useState } from 'react';
import { useSearchInvalidation } from '@/hooks/useSearchInvalidation';

interface SearchResponse<T> {
  query: string;
  revision: number;
  results: T[];
  error: string | null;
}

const emptyResults: never[] = [];

/** 输入改变立即隐藏旧结果，只有发出 IPC 需要防抖。 */
export function useHistorySearch<T>(
  query: string,
  fetchResults: (query: string, signal: AbortSignal) => Promise<T[]>,
  debounceMs: number,
) {
  const { sessions: revision } = useSearchInvalidation({ sessions: Boolean(query) });
  const [response, setResponse] = useState<SearchResponse<T> | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const retry = useCallback(() => {
    setResponse(null);
    setRetryCount((prev) => prev + 1);
  }, []);

  useEffect(() => {
    setResponse(null);
    if (!query) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      if (controller.signal.aborted) return;
      try {
        const results = await fetchResults(query, controller.signal);
        if (!controller.signal.aborted) setResponse({ query, revision, results: results ?? [], error: null });
      } catch (error) {
        if (!controller.signal.aborted) setResponse({ query, revision, results: [], error: String(error) });
      }
    }, debounceMs);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [query, fetchResults, debounceMs, retryCount, revision]);

  const current = response?.query === query && response.revision === revision ? response : null;
  return {
    results: current?.results ?? emptyResults,
    loading: Boolean(query) && !current,
    error: current?.error ?? null,
    retry,
  };
}
