import { useCallback, useEffect, useState } from 'react';

interface SearchResponse<T> {
  query: string;
  results: T[];
  error: string | null;
}

const emptyResults: never[] = [];

/** 输入改变立即隐藏旧结果，只有发出 IPC 需要防抖。 */
export function useHistorySearch<T>(
  query: string,
  fetchResults: (query: string) => Promise<T[]>,
  debounceMs: number,
) {
  const [response, setResponse] = useState<SearchResponse<T> | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const retry = useCallback(() => setRetryCount((prev) => prev + 1), []);

  useEffect(() => {
    setResponse(null);
    if (!query) return;
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const results = await fetchResults(query);
        if (active) setResponse({ query, results: results ?? [], error: null });
      } catch (error) {
        if (active) setResponse({ query, results: [], error: String(error) });
      }
    }, debounceMs);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query, fetchResults, debounceMs, retryCount]);

  const current = response?.query === query ? response : null;
  return {
    results: current?.results ?? emptyResults,
    loading: Boolean(query) && !current,
    error: current?.error ?? null,
    retry,
  };
}
