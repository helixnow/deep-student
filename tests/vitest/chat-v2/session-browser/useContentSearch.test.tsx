import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { useContentSearch } from '@/features/chat/hooks/useContentSearch';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const search = vi.mocked(invoke);

describe('会话正文搜索', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    search.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('允许单个汉字，换词立即隐藏旧结果，回到首词也会重新查询', async () => {
    search.mockResolvedValueOnce([{ sessionId: 's1' }]).mockResolvedValueOnce([{ sessionId: 's2' }]);
    const { result, rerender } = renderHook((query: string) => useContentSearch(query), {
      initialProps: ' 稀 ',
    });
    expect(result.current.loading).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(search).toHaveBeenCalledWith('chat_v2_search_content', { query: '稀', limit: 50 });
    expect(result.current.results[0].sessionId).toBe('s1');
    rerender('向量');
    expect(result.current.results).toEqual([]);
    expect(result.current.loading).toBe(true);
    rerender('稀');
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(search).toHaveBeenCalledTimes(2);
    expect(result.current.results[0].sessionId).toBe('s2');
    expect(result.current.loading).toBe(false);
  });

  it('前词在新词防抖期间返回时不能回填，离开内容模式取消未发出的请求', async () => {
    let finish!: (value: unknown) => void;
    search.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const { result, rerender } = renderHook((query: string) => useContentSearch(query), {
      initialProps: '稀疏',
    });
    await act(() => vi.advanceTimersByTimeAsync(300));
    rerender('向量');
    await act(async () => { finish([{ sessionId: 'old' }]); });
    expect(result.current.results).toEqual([]);
    expect(result.current.loading).toBe(true);
    rerender('');
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(search).toHaveBeenCalledTimes(1);
    expect(result.current.loading).toBe(false);
  });

  it('失败后可以重试当前词，重试开始即清除旧错误', async () => {
    search.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([{ sessionId: 's3' }]);
    const { result } = renderHook(() => useContentSearch('向量'));
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(result.current.error).toContain('offline');
    act(() => result.current.retry());
    expect(result.current.error).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(result.current.results[0].sessionId).toBe('s3');
  });

  it('切换关键词后迟到的正文结果不会继续查询跨页会话', async () => {
    let finish!: (value: unknown) => void;
    search.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const sessions: [] = [];
    const { result, rerender } = renderHook((query: string) => useContentSearch(query, 300, sessions), {
      initialProps: 'history',
    });
    await act(() => vi.advanceTimersByTimeAsync(300));
    rerender('next');
    await act(async () => { finish([{ sessionId: 'older' }]); });
    expect(search).toHaveBeenCalledTimes(1);
    expect(result.current.results).toEqual([]);
  });
});
