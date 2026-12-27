import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { onLearningSync } from '@/events/learningSync';
import { registerEventEntries } from '@/hooks/useEventRegistry';

/** 与 features/todo/api.ts 的 TODO_CHANGED_EVENT 同名（避免新增跨 feature import）。 */
const TODO_CHANGED_EVENT = 'todo:changed';

/**
 * 读取今日待完成待办数量（与 TodayCommandCenter 同一 IPC 口径：todo_list_today(includeCompleted=false)）。
 * 独立成轻量辅助模块，不侵入 loadTodayLearning 的契约形状，也不新增跨 feature import。
 */
async function queryTodayTodoCount(): Promise<number | null> {
  try {
    const items = await invoke<unknown>('todo_list_today', { includeCompleted: false });
    if (!Array.isArray(items)) return null;
    return items.filter((item) => {
      if (!item || typeof item !== 'object') return true;
      return (item as { parentId?: string | null }).parentId == null;
    }).length;
  } catch {
    return null;
  }
}

// 兼容直接读取数量的调用者，汇总视图单独处理不可用状态。
export async function loadTodayTodoCount(): Promise<number> {
  return (await queryTodayTodoCount()) ?? 0;
}

export type TodoCountFailure = { retry: () => Promise<void> };

type CountListener = (count: number | null, retry: () => Promise<void>) => void;

async function disposeHostListener(stop: () => void | Promise<void>) {
  try {
    // The bridge can return an asynchronous acknowledgement even for a void callback.
    await stop();
  } catch {
    // The host may already be disconnected during teardown.
  }
}

// The home hint and its availability check read the same global queue.
// Only share live subscriptions. No count is cached across mounts.
let subscribe: ((listener: CountListener) => () => void) | undefined;

function watchTodayTodos() {
  const listeners = new Set<CountListener>();
  let revision = 0;
  let pending: ReturnType<typeof setTimeout> | undefined;
  let midnight: ReturnType<typeof setTimeout>;
  let stopHost: (() => void) | undefined;

  async function refresh(): Promise<void> {
    clearTimeout(pending);
    pending = undefined;
    if (!listeners.size) return;
    const id = ++revision;
    const day = new Date().toDateString();
    const count = await queryTodayTodoCount();
    if (id !== revision) return;
    if (new Date().toDateString() !== day) {
      wake();
      return;
    }
    listeners.forEach(update => update(count, refresh));
  }

  function invalidate() {
    if (!listeners.size || pending !== undefined) return;
    // Invalidate immediately, then combine the host and window echoes of a write.
    revision += 1;
    pending = setTimeout(() => void refresh(), 0);
  }

  function scheduleMidnight() {
    clearTimeout(midnight);
    const now = new Date();
    midnight = setTimeout(() => {
      if (!document.hidden) void refresh();
      scheduleMidnight();
    }, new Date(now).setHours(24, 0, 0, 0) - now.getTime());
  }

  function wake() {
    if (document.hidden) return;
    scheduleMidnight();
    invalidate();
  }

  const stopEvents = registerEventEntries([
    { target: 'window', type: TODO_CHANGED_EVENT, listener: invalidate },
    { target: 'window', type: 'focus', listener: wake },
    { target: 'window', type: 'pageshow', listener: wake },
    { target: 'document', type: 'visibilitychange', listener: wake },
  ]);
  const stopSync = onLearningSync(invalidate);
  scheduleMidnight();

  // Start reading even if the bridge is slow. Once connected, reconcile any
  // writes made before registration and cancel a still-queued first read.
  async function connect() {
    try {
      const stop = await listen('todo://changed', invalidate);
      if (!listeners.size) {
        await disposeHostListener(stop);
        return;
      }
      stopHost = stop;
      void refresh();
    } catch {
      // Window events and the initial read still work without the host bridge.
    }
  }
  void connect();

  return (listener: CountListener) => {
    listeners.add(listener);
    invalidate();
    return () => {
      listeners.delete(listener);
      if (listeners.size) return;
      subscribe = undefined;
      revision += 1;
      clearTimeout(pending);
      clearTimeout(midnight);
      stopEvents();
      stopSync();
      if (stopHost) void disposeHostListener(stopHost);
    };
  };
}

export function useTodayTodoCount(
  externalCount?: number,
  reportFailure?: (failure: TodoCountFailure | null) => void,
): number {
  const [fetchedCount, setFetchedCount] = useState(0);
  const usesExternal = typeof externalCount === 'number';

  useEffect(() => {
    if (usesExternal) {
      setFetchedCount(0);
      reportFailure?.(null);
      return;
    }
    subscribe ??= watchTodayTodos();
    return subscribe((count, retry) => {
      if (count !== null) setFetchedCount(count);
      reportFailure?.(count === null ? { retry } : null);
    });
  }, [usesExternal, reportFailure]);

  return usesExternal ? Math.max(0, externalCount) : fetchedCount;
}
