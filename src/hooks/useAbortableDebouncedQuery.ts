import { useEffect, useRef, useState } from 'react';

export type SearchFailure = 'files' | 'flashcards' | 'sessions' | 'messages' | 'history';
export type ReportSearchFailure = (source: SearchFailure) => void;

export interface DebouncedProviderState<T> {
  data: T;
  failures: SearchFailure[];
  loading: boolean;
  retry: () => void;
}

/** 查询切换立即撤回旧结果；同词重试保留上次成功的分组。 */
export function useAbortableDebouncedQuery<T>(
  query: string,
  enabled: boolean,
  fetcher: (query: string, signal: AbortSignal, reportFailure: ReportSearchFailure) => Promise<T>,
  options: { debounceMs: number; minChars: number; empty: T; source?: SearchFailure },
): DebouncedProviderState<T> {
  const { debounceMs, minChars, empty, source = 'history' } = options;
  const key = enabled && query.trim().length >= minChars ? query.trim() : null;
  const [result, setResult] = useState<{
    key: string;
    data: T;
    failures: SearchFailure[];
    attempt: number;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const emptyRef = useRef(empty);
  emptyRef.current = empty;

  useEffect(() => {
    setResult((previous) => previous?.key === key ? previous : null);
    if (key === null) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      const failures = new Set<SearchFailure>();
      try {
        const data = await fetcherRef.current(key, controller.signal, (cause) => failures.add(cause));
        if (!controller.signal.aborted) setResult({ key, data, failures: [...failures], attempt });
      } catch {
        if (!controller.signal.aborted) setResult({ key, data: emptyRef.current, failures: [source], attempt });
      }
    }, debounceMs);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [key, debounceMs, attempt, source]);

  // effect 清理之前的渲染也不能让上一条结果响应 Enter 或点击。
  const current = result?.key === key ? result : null;
  return {
    data: current ? current.data : empty,
    loading: key !== null && current?.attempt !== attempt,
    failures: current?.failures ?? [],
    retry: () => setAttempt((value) => value + 1),
  };
}
