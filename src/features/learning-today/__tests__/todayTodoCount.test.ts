import React from 'react';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invoke, listen } = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen }));

import { notifyLearningSync } from '@/events/learningSync';
import { TODO_CHANGED_EVENT, toggleTodoItem } from '@/features/todo/api';
import { loadTodayTodoCount, useTodayTodoCount } from '../todayTodoCount';

function TodoCountProbe() {
  const count = useTodayTodoCount();
  return React.createElement('span', { 'data-testid': 'todo-count' }, String(count));
}

describe('loadTodayTodoCount', () => {
  beforeEach(() => {
    invoke.mockReset();
    listen.mockReset().mockResolvedValue(vi.fn());
  });

  it('queries todo_list_today with includeCompleted=false and excludes subtasks from pending count', async () => {
    invoke.mockResolvedValueOnce([{ id: 't1' }, { id: 't2' }, { id: 'sub1', parentId: 't1' }, { id: 't3' }]);
    expect(await loadTodayTodoCount()).toBe(3);
    expect(invoke).toHaveBeenCalledWith('todo_list_today', { includeCompleted: false });
  });

  it('degrades gracefully to 0 when IPC fails or returns non-array', async () => {
    invoke.mockRejectedValueOnce(new Error('offline'));
    expect(await loadTodayTodoCount()).toBe(0);

    invoke.mockResolvedValueOnce(null);
    expect(await loadTodayTodoCount()).toBe(0);
  });

  it('keeps the last successful count on failure and supports retrying the todo source alone', async () => {
    const report = vi.fn();
    invoke.mockResolvedValueOnce([{ id: 't' }]).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([]);
    const { result } = renderHook(() => useTodayTodoCount(undefined, report));
    await waitFor(() => expect(result.current).toBe(1));
    await act(async () => { window.dispatchEvent(new Event(TODO_CHANGED_EVENT)); });
    await waitFor(() => expect(report).toHaveBeenLastCalledWith({ retry: expect.any(Function) }));
    expect(result.current).toBe(1);
    await act(async () => { await report.mock.lastCall![0].retry(); });
    expect(report).toHaveBeenLastCalledWith(null);
    expect(result.current).toBe(0);
  });

  it('refreshes a mounted hint when the local date changes without an edit or focus event', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 59));
    invoke.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'tomorrow' }]);
    const view = renderHook(() => useTodayTodoCount());
    try {
      await act(async () => vi.advanceTimersByTimeAsync(1001));
      expect(view.result.current).toBe(1);
      expect(invoke).toHaveBeenCalledTimes(2);
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it('refreshes live when TODO_CHANGED_EVENT fires after mutating todo commands (BUG-18)', async () => {
    let todayItems = [{ id: 't1' }, { id: 't2' }];
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'todo_list_today') return todayItems;
      if (cmd === 'todo_toggle_item') {
        todayItems = [{ id: 't1' }];
        return { id: 't2', status: 'completed' };
      }
      return undefined;
    });

    render(React.createElement(TodoCountProbe));
    await waitFor(() => expect(screen.getByTestId('todo-count')).toHaveTextContent('2'));

    await act(async () => {
      await toggleTodoItem('t2');
    });

    await waitFor(() => expect(screen.getByTestId('todo-count')).toHaveTextContent('1'));
    expect(TODO_CHANGED_EVENT).toBe('todo:changed');
  });

  describe('live counts', () => {
    const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(1); });
    const hostChange = () => listen.mock.calls.find(([name]) => name === 'todo://changed')?.[1]({
      payload: { action: 'create', source: 'user' },
    });

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 11, 28, 12));
    });
    afterEach(() => { vi.useRealTimers(); });

    it('catches a first task written while the host listener was connecting', async () => {
      let connect!: (stop: () => void) => void;
      listen.mockReturnValueOnce(new Promise(resolve => { connect = resolve; }));
      invoke.mockResolvedValue([]);
      const view = renderHook(() => useTodayTodoCount());
      await settle();
      expect(invoke).toHaveBeenCalledTimes(1);
      invoke.mockResolvedValue([{ id: 'first' }]);
      connect(vi.fn());
      await settle();
      expect(view.result.current).toBe(1);
      expect(invoke).toHaveBeenCalledTimes(2);
    });

    it('shares one read for the hint and its availability across host, window and sync notifications', async () => {
      const stop = vi.fn();
      listen.mockResolvedValue(stop);
      invoke.mockResolvedValue([]);
      const hint = renderHook(() => useTodayTodoCount());
      const available = renderHook(() => useTodayTodoCount());
      await settle();
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(listen).toHaveBeenCalledTimes(1);
      invoke.mockResolvedValue([{ id: 'one' }]);
      hostChange();
      await settle();
      expect([hint.result.current, available.result.current]).toEqual([1, 1]);
      invoke.mockResolvedValue([]);
      window.dispatchEvent(new Event(TODO_CHANGED_EVENT));
      hostChange();
      await settle();
      expect(invoke).toHaveBeenCalledTimes(3);
      expect([hint.result.current, available.result.current]).toEqual([0, 0]);
      hint.unmount();
      expect(stop).not.toHaveBeenCalled();
      invoke.mockResolvedValue([{ id: 'synced' }]);
      notifyLearningSync('vfs');
      await settle();
      expect(available.result.current).toBe(1);
      available.unmount();
      expect(stop).toHaveBeenCalledTimes(1);
    });

    it('rechecks a changed local date on wake and schedules the new midnight', async () => {
      invoke.mockResolvedValueOnce([]).mockResolvedValueOnce([{}]).mockResolvedValue([{}, {}]);
      const view = renderHook(() => useTodayTodoCount());
      await settle();
      vi.setSystemTime(new Date(2026, 11, 29, 23, 59, 59));
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('pageshow'));
      await settle();
      expect(view.result.current).toBe(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(view.result.current).toBe(2);
      expect(invoke).toHaveBeenCalledTimes(3);
    });

    it('discards a previous day read even when its reply arrives before the wake event', async () => {
      let finish!: (items: unknown[]) => void;
      invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValue([{}]);
      const report = vi.fn();
      const view = renderHook(() => useTodayTodoCount(undefined, report));
      await settle();
      vi.setSystemTime(new Date(2026, 11, 29, 1));
      finish([{}, {}]);
      await settle();
      expect(view.result.current).toBe(1);
      expect(report).toHaveBeenCalledTimes(1);
      expect(invoke).toHaveBeenCalledTimes(2);
    });

    it('keeps the newer host count when a previous request resolves last', async () => {
      let finish!: (items: unknown[]) => void;
      invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValue([{}]);
      const view = renderHook(() => useTodayTodoCount());
      await settle();
      hostChange();
      await settle();
      expect(view.result.current).toBe(1);
      finish([]);
      await settle();
      expect(view.result.current).toBe(1);
    });

    it('ignores an older read and a late listener after the last subscriber leaves', async () => {
      let connect!: (stop: () => void) => void;
      let finish!: (items: unknown[]) => void;
      listen.mockReturnValueOnce(new Promise(resolve => { connect = resolve; }));
      invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValue([{}]);
      const stale = renderHook(() => useTodayTodoCount());
      await settle();
      stale.unmount();
      const current = renderHook(() => useTodayTodoCount());
      await settle();
      const stop = vi.fn();
      connect(stop);
      finish([{}, {}]);
      await settle();
      expect(stop).toHaveBeenCalledTimes(1);
      expect(current.result.current).toBe(1);
      expect(invoke).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['connected', 'rejects'],
      ['connected', 'throws'],
      ['late', 'rejects'],
      ['late', 'throws'],
    ])('can remount if a %s host listener %s on cleanup', async (timing, failure) => {
      // A mock function observes returned promises, hiding unhandled rejections.
      let stops = 0;
      const stop = () => {
        stops += 1;
        const error = new Error('bridge closed');
        if (failure === 'rejects') return Promise.reject(error);
        throw error;
      };
      let connect!: (stop: () => void) => void;
      listen.mockReturnValueOnce(new Promise(resolve => { connect = resolve; }));
      invoke.mockResolvedValueOnce([]).mockResolvedValue([{}]);
      const first = renderHook(() => useTodayTodoCount());
      if (timing === 'connected') connect(stop);
      await settle();
      first.unmount();
      const current = renderHook(() => useTodayTodoCount());
      if (timing === 'late') connect(stop);
      await settle();
      expect(stops).toBe(1);
      expect(listen).toHaveBeenCalledTimes(2);
      expect(current.result.current).toBe(1);
    });

    it('does not read or listen when the caller supplies a count', async () => {
      const view = renderHook(() => useTodayTodoCount(4));
      notifyLearningSync('vfs');
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event(TODO_CHANGED_EVENT));
      await settle();
      expect(view.result.current).toBe(4);
      expect(invoke).not.toHaveBeenCalled();
      expect(listen).not.toHaveBeenCalled();
    });

    it('drops a previous local value while the caller supplies the count', async () => {
      invoke.mockResolvedValueOnce([{}, {}]).mockResolvedValue([]);
      const view = renderHook((count: number | undefined) => useTodayTodoCount(count));
      await settle();
      expect(view.result.current).toBe(2);
      view.rerender(4);
      expect(view.result.current).toBe(4);
      view.rerender(undefined);
      expect(view.result.current).toBe(0);
      await settle();
      expect(view.result.current).toBe(0);
    });
  });
});
