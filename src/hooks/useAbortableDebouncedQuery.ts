import { useEffect, useMemo, useRef, useState } from 'react';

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
  options: { debounceMs: number; minChars: number; empty: T; source?: SearchFailure; scopeKey?: string | number },
): DebouncedProviderState<T> {
  const { debounceMs, minChars, empty, source = 'history', scopeKey } = options;
  const term = enabled && query.trim().length >= minChars ? query.trim() : null;
  // A → empty → A can commit before the passive reset runs. Only consecutive
  // reads of the same term and scope (including retry) share a result.
  const request = useMemo(() => term === null ? null : { term, scopeKey }, [term, scopeKey]);
  const [result, setResult] = useState<{
    request: NonNullable<typeof request>;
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
    setResult(previous => previous?.request === request ? previous : null);
    if (!request) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      const failures = new Set<SearchFailure>();
      try {
        const data = await fetcherRef.current(request.term, controller.signal, (cause) => failures.add(cause));
        if (!controller.signal.aborted) setResult({ request, data, failures: [...failures], attempt });
      } catch {
        if (!controller.signal.aborted) setResult({ request, data: emptyRef.current, failures: [source], attempt });
      }
    }, debounceMs);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [request, debounceMs, attempt, source]);

  // effect 清理之前的渲染也不能让上一条结果响应 Enter 或点击。
  const current = result?.request === request ? result : null;
  return {
    data: current ? current.data : empty,
    loading: request !== null && current?.attempt !== attempt,
    failures: current?.failures ?? [],
    retry: () => setAttempt((value) => value + 1),
  };
}
