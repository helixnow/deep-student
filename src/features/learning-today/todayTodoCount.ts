import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useEventRegistry } from '@/hooks/useEventRegistry';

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

export function useTodayTodoCount(
  externalCount?: number,
  reportFailure?: (failure: TodoCountFailure | null) => void,
): number {
  const [fetchedCount, setFetchedCount] = useState(0);
  const request = useRef(0);
  const usesExternal = typeof externalCount === 'number';

  const refresh = useCallback(async function refresh(): Promise<void> {
    if (usesExternal) return;
    const id = ++request.current;
    const count = await queryTodayTodoCount();
    if (id !== request.current) return;
    if (count !== null) setFetchedCount(count);
    reportFailure?.(count === null ? { retry: refresh } : null);
  }, [usesExternal, reportFailure]);

  useEffect(() => {
    if (usesExternal) {
      reportFailure?.(null);
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const scheduleMidnight = () => {
      const now = new Date();
      const midnight = new Date(now).setHours(24, 0, 0, 0);
      timer = setTimeout(() => {
        if (!document.hidden) void refresh();
        scheduleMidnight();
      }, midnight - now.getTime());
    };
    void refresh();
    scheduleMidnight();
    return () => {
      clearTimeout(timer);
      request.current += 1;
    };
  }, [usesExternal, refresh, reportFailure]);

  useEventRegistry(
    usesExternal
      ? []
      : [
          {
            target: 'document',
            type: 'visibilitychange',
            listener: () => {
              if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
                refresh();
              }
            },
          },
          {
            target: 'window',
            type: TODO_CHANGED_EVENT,
            listener: refresh,
          },
        ],
    [usesExternal, refresh],
  );

  return usesExternal ? Math.max(0, externalCount) : fetchedCount;
}
