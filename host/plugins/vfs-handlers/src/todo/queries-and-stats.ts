import type {
  TodoItem,
  TodoItemWithChildStats,
  TodoRepository,
} from '../../../vfs-repos/api.ts';
import { failTodo, type TodoDeps } from './types.ts';

export function listToday(
  deps: TodoDeps,
  includeCompleted: boolean,
  limit: number | null,
  offset: number | null,
): TodoItem[] {
  try {
    return deps.repos
      .listTodayItems(deps.conn(), includeCompleted, limit, offset)
      .filter((item) => item.parentId == null);
  } catch (error) {
    return failTodo(deps, 'todo_list_today', error);
  }
}

export function listOverdue(
  deps: TodoDeps,
  includeCompleted: boolean,
  limit: number | null,
  offset: number | null,
): TodoItem[] {
  try {
    return deps.repos
      .listOverdueItems(deps.conn(), includeCompleted, limit, offset)
      .filter((item) => item.parentId == null);
  } catch (error) {
    return failTodo(deps, 'todo_list_overdue', error);
  }
}

export function listUpcoming(deps: TodoDeps, days: number, includeCompleted: boolean): TodoItem[] {
  try {
    return deps.repos
      .listUpcomingItems(deps.conn(), days, includeCompleted)
      .filter((item) => item.parentId == null);
  } catch (error) {
    return failTodo(deps, 'todo_list_upcoming', error);
  }
}

export function listReminders(deps: TodoDeps): TodoItem[] {
  try {
    return deps.repos.listReminderItems(deps.conn());
  } catch (error) {
    return failTodo(deps, 'todo_list_reminders', error);
  }
}

export function listAllPending(deps: TodoDeps): TodoItem[] {
  try {
    return deps.repos
      .listAllPendingItems(deps.conn())
      .filter((item) => item.parentId == null);
  } catch (error) {
    return failTodo(deps, 'todo_list_all_pending', error);
  }
}

export function listCompleted(deps: TodoDeps, listId: string | null): TodoItem[] {
  try {
    return deps.repos
      .listCompletedItems(deps.conn(), listId)
      .filter((item) => item.parentId == null);
  } catch (error) {
    return failTodo(deps, 'todo_list_completed', error);
  }
}

export function search(deps: TodoDeps, query: string, limit: number | null, offset: number | null): TodoItem[] {
  try {
    const [items] = deps.repos.searchItemsPaginated(deps.conn(), query, limit ?? 50, offset ?? 0);
    return items;
  } catch (error) {
    return failTodo(deps, 'todo_search', error);
  }
}

export function getActiveSummary(deps: TodoDeps): ReturnType<TodoRepository['getActiveTodoSummary']> {
  try {
    const conn = deps.conn();
    const summary = deps.repos.getActiveTodoSummary(conn);
    if (!summary) return null;
    const allPendingTop = deps.repos.listAllPendingItems(conn).filter((item) => item.parentId == null);
    const overdueTop = deps.repos.listOverdueItems(conn, false).filter((item) => item.parentId == null);
    const todayAllTop = deps.repos.listTodayItems(conn, false).filter((item) => item.parentId == null);
    const topById = new Set(allPendingTop.map((item) => item.id));
    const overdueById = new Set(overdueTop.map((item) => item.id));
    return {
      todayItems: summary.todayItems.filter((item) => topById.has(item.id)),
      overdueItems: summary.overdueItems.filter((item) => overdueById.has(item.id)),
      upcomingHighPriority: summary.upcomingHighPriority.filter((item) => topById.has(item.id)),
      stats: {
        ...summary.stats,
        totalPending: allPendingTop.length,
        overdueCount: overdueTop.length,
        todayDue: Math.max(0, todayAllTop.length - overdueTop.length),
      },
    };
  } catch (error) {
    return failTodo(deps, 'todo_get_active_summary', error);
  }
}

export function countsSnapshot(deps: TodoDeps): ReturnType<TodoRepository['countsSnapshot']> {
  try {
    const conn = deps.conn();
    const base = deps.repos.countsSnapshot(conn);
    const lists = deps.repos.listTodoLists(conn);
    const defaultListIds = new Set(lists.filter((list) => list.isDefault).map((list) => list.id));
    const allPendingTop = deps.repos.listAllPendingItems(conn).filter((item) => item.parentId == null);
    const todayTopCount = deps.repos.listTodayItems(conn, false).filter((item) => item.parentId == null).length;
    const upcomingTopCount = deps.repos.listUpcomingItems(conn, 7, false).filter((item) => item.parentId == null).length;
    const pendingByList = new Map<string, number>();
    let inboxCount = 0;
    for (const item of allPendingTop) {
      pendingByList.set(item.todoListId, (pendingByList.get(item.todoListId) ?? 0) + 1);
      if (defaultListIds.has(item.todoListId)) inboxCount += 1;
    }
    return {
      todayCount: todayTopCount,
      upcomingCount: upcomingTopCount,
      inboxCount,
      allPendingCount: allPendingTop.length,
      perList: base.perList.map((entry) => ({
        listId: entry.listId,
        pendingCount: pendingByList.get(entry.listId) ?? 0,
      })),
    };
  } catch (error) {
    return failTodo(deps, 'todo_counts_snapshot', error);
  }
}

export function trashCounts(deps: TodoDeps): ReturnType<TodoRepository['trashCounts']> {
  try {
    return deps.repos.trashCounts(deps.conn());
  } catch (error) {
    return failTodo(deps, 'todo_trash_counts', error);
  }
}

export function statsOverview(deps: TodoDeps, days: number | null): ReturnType<TodoRepository['statsOverview']> {
  try {
    return deps.repos.statsOverview(deps.conn(), days ?? 30);
  } catch (error) {
    return failTodo(deps, 'todo_stats_overview', error);
  }
}

export function listAllTags(deps: TodoDeps): ReturnType<TodoRepository['listAllTags']> {
  try {
    return deps.repos.listAllTags(deps.conn());
  } catch (error) {
    return failTodo(deps, 'todo_list_all_tags', error);
  }
}

export function listItemsWithStats(
  deps: TodoDeps,
  listId: string,
  includeCompleted: boolean,
  limit: number | null,
  offset: number | null,
): TodoItemWithChildStats[] {
  try {
    return deps.repos.listItemsWithChildStats(deps.conn(), listId, includeCompleted, limit, offset);
  } catch (error) {
    return failTodo(deps, 'todo_list_items_with_stats', error);
  }
}
