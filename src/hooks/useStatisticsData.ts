import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { TauriAPI } from '../utils/tauriApi';

// 统计数据缓存配置
const CACHE_DURATION = 5 * 60 * 1000; // 5分钟缓存
const REFRESH_INTERVAL = 60 * 1000; // 1分钟自动刷新

interface CacheEntry<T> {
  data: T;
  timestamp: number;
}

// 跨组件共享缓存与请求去重，避免同一统计接口重复请求
const globalCache = new Map<string, CacheEntry<unknown>>();
const inflightRequests = new Map<string, Promise<unknown>>();

interface UseStatisticsDataOptions {
  autoRefresh?: boolean;
  refreshInterval?: number;
  onError?: (error: Error) => void;
}

// 通用的统计数据 Hook
export function useStatisticsData<T>(
  fetcher: () => Promise<T>,
  cacheKey: string,
  options: UseStatisticsDataOptions = {}
) {
  const {
    autoRefresh = true,
    refreshInterval = REFRESH_INTERVAL,
    onError
  } = options;

  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const intervalRef = useRef<NodeJS.Timeout>();

  // ★ R2: 保持 fetcher/onError 最新引用。具体 hook（如 useEnhancedStatistics）每次渲染传入新的
  // 箭头函数，若直接进 fetchData 依赖会导致 fetchData 及其 effect 每次渲染重建——自动刷新 interval
  // 被反复清除重建而永不触发、初始加载 effect 反复调度。用 ref 解耦即可稳定。
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  // 从缓存获取数据
  const getFromCache = useCallback(() => {
    const cached = globalCache.get(cacheKey) as CacheEntry<T> | undefined;
    if (cached && Date.now() - cached.timestamp < CACHE_DURATION) {
      return cached.data;
    }
    return null;
  }, [cacheKey]);

  // 保存到缓存
  const saveToCache = useCallback((data: T) => {
    globalCache.set(cacheKey, {
      data,
      timestamp: Date.now()
    });
  }, [cacheKey]);

  // 获取数据
  const fetchData = useCallback(async (isBackground = false) => {
    if (isBackground) {
      setIsRefreshing(true);
    } else {
      setLoading(true);
    }
    setError(null);

    let ownedRequest: Promise<T> | undefined;
    try {
      // 尝试从缓存获取
      const cached = getFromCache();
      if (cached && !isBackground && !inflightRequests.has(cacheKey)) {
        setData(cached);
        setLoading(false);
        return cached;
      }

      // 从API获取（同 key 并发去重）
      let request = inflightRequests.get(cacheKey) as Promise<T> | undefined;
      if (!request) {
        request = fetcherRef.current();
        ownedRequest = request;
        inflightRequests.set(cacheKey, request as Promise<unknown>);
      }
      const result = await request;
      setData(result);
      saveToCache(result);
      return result;
    } catch (err: unknown) {
      const error = err instanceof Error ? err : new Error('Unknown error');
      setError(error);
      onErrorRef.current?.(error);
      throw error;
    } finally {
      if (ownedRequest && inflightRequests.get(cacheKey) === ownedRequest) {
        inflightRequests.delete(cacheKey);
      }
      setLoading(false);
      setIsRefreshing(false);
    }
  }, [cacheKey, getFromCache, saveToCache]);

  // 手动刷新
  const refresh = useCallback(() => fetchData(true), [fetchData]);

  // 设置自动刷新
  const wasActive = useRef(autoRefresh);
  useEffect(() => {
    const resumed = !wasActive.current && autoRefresh;
    wasActive.current = autoRefresh;
    if (!autoRefresh) return;
    // 保活视图恢复时立即读取，避免继续展示切走前的统计直到下一次轮询。
    if (resumed) void fetchData(true).catch(() => {});
    // 避免重建多个 interval：先清理再设置
    if (intervalRef.current) clearInterval(intervalRef.current);
    intervalRef.current = setInterval(() => {
      fetchData(true).catch(() => {
        // 背景刷新失败时静默处理
      });
    }, refreshInterval);
    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current);
    };
  }, [autoRefresh, refreshInterval, fetchData]);

  // 初始加载 - 延迟执行避免阻塞 UI 首帧渲染
  useEffect(() => {
    let idleHandle: number | null = null;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const run = () => {
      fetchData().catch(() => {
        // 初始加载失败由 error state 处理
      });
    };
    if (typeof requestIdleCallback === 'function') {
      idleHandle = requestIdleCallback(run, { timeout: 100 });
    } else {
      timeoutHandle = setTimeout(run, 16); // 约一帧延迟
    }
    return () => {
      if (idleHandle !== null && typeof cancelIdleCallback === 'function') {
        cancelIdleCallback(idleHandle);
      }
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
      }
    };
  }, [fetchData]);

  return {
    data,
    loading,
    error,
    isRefreshing,
    refresh
  };
}

// 具体的统计数据 Hooks
export function useEnhancedStatistics(options?: UseStatisticsDataOptions) {
  return useStatisticsData(
    () => TauriAPI.getEnhancedStatistics(),
    'enhanced-statistics',
    options
  );
}

export function useReviewStatistics(options?: UseStatisticsDataOptions) {
  return useStatisticsData(
    () => TauriAPI.getEnhancedStatistics(),
    // 与 useEnhancedStatistics 共享缓存/请求，避免同接口双请求
    'enhanced-statistics',
    options
  );
}

// 组合所有统计数据
export function useAllStatistics(options?: UseStatisticsDataOptions) {
  // 两个导出字段均来自 get_enhanced_statistics，只安排一次初始加载和轮询。
  const { data, loading, error, isRefreshing, refresh: reload } = useEnhancedStatistics(options);
  const refresh = useCallback(async () => { await reload(); }, [reload]);
  const dataCombined = useMemo(() => data == null ? null : { enhanced: data, review: data }, [data]);

  return {
    data: dataCombined,
    loading,
    error,
    isRefreshing,
    refresh
  };
}
