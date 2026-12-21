import { useCallback, useEffect, useState } from 'react';
import { addTypedEventListener } from '@/events';

interface SearchResponse<T> {
  query: string;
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
    // Also invalidate results outside the loaded window after a rename,
    // deletion, archive or restore. The query itself may not have changed.
    const invalidate = () => {
      controller.abort();
      retry();
    };
    const stopSessions = addTypedEventListener('chat-v2:sessions-updated', invalidate);
    const stopGroups = addTypedEventListener('chat-v2:groups-updated', invalidate);
    const timer = setTimeout(async () => {
      if (controller.signal.aborted) return;
      try {
        const results = await fetchResults(query, controller.signal);
        if (!controller.signal.aborted) setResponse({ query, results: results ?? [], error: null });
      } catch (error) {
        if (!controller.signal.aborted) setResponse({ query, results: [], error: String(error) });
      }
    }, debounceMs);
    return () => {
      controller.abort();
      clearTimeout(timer);
      stopSessions();
      stopGroups();
    };
  }, [query, fetchResults, debounceMs, retryCount, retry]);

  const current = response?.query === query ? response : null;
  return {
    results: current?.results ?? emptyResults,
    loading: Boolean(query) && !current,
    error: current?.error ?? null,
    retry,
  };
}
