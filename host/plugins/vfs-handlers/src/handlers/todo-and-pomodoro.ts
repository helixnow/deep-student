import type { Context } from '@deepseek-ai/cordis';
import { validateCommandArgs } from '../../../../platform/errors/api.ts';
import type { VfsDatabase } from '../../../vfs/api.ts';
import type { RawPromptLlm } from '../llm-needs.ts';
import * as pomodoro from '../pomodoro.ts';
import * as todo from '../todo.ts';

export const todoCommands = [
  'todo_ai_breakdown',
  'todo_batch_complete',
  'todo_batch_delete',
  'todo_batch_move',
  'todo_batch_purge',
  'todo_batch_reschedule',
  'todo_batch_restore',
  'todo_batch_set_priority',
  'todo_counts_snapshot',
  'todo_create_item',
  'todo_create_list',
  'todo_delete_item',
  'todo_delete_list',
  'todo_ensure_inbox',
  'todo_get_active_summary',
  'todo_get_item',
  'todo_get_list',
  'todo_list_all_pending',
  'todo_list_all_tags',
  'todo_list_completed',
  'todo_list_deleted_items',
  'todo_list_deleted_lists',
  'todo_list_items',
  'todo_list_items_with_stats',
  'todo_list_lists',
  'todo_list_overdue',
  'todo_list_reminders',
  'todo_list_today',
  'todo_list_upcoming',
  'todo_move_item',
  'todo_purge_deleted_items',
  'todo_purge_deleted_lists',
  'todo_purge_item',
  'todo_purge_list',
  'todo_reorder_items',
  'todo_reorder_lists',
  'todo_restore_item',
  'todo_restore_list',
  'todo_search',
  'todo_stats_overview',
  'todo_toggle_item',
  'todo_toggle_list_favorite',
  'todo_trash_counts',
  'todo_update_item',
  'todo_update_list',
] as const;

export const pomodoroCommands = [
  'pomodoro_create_record',
  'pomodoro_daily_stats',
  'pomodoro_delete_record',
  'pomodoro_get_record',
  'pomodoro_hourly_stats',
  'pomodoro_list_by_todo',
  'pomodoro_list_range',
  'pomodoro_list_today',
  'pomodoro_stats_by_todo',
  'pomodoro_stats_overview',
  'pomodoro_streak',
  'pomodoro_today_stats',
  'pomodoro_todo_focus_summary',
] as const;

export function registerTodoAndPomodoroHandlers(
  ctx: Context,
  database: VfsDatabase,
  resolveRawPromptLlm: () => RawPromptLlm | undefined,
): void {
  const repos = ctx.vfsRepo;
  const maintenance = ctx.vfsMaintenance;

  const deps: todo.TodoDeps = {
    get maintenance() { return maintenance; },
    conn: () => database.getConn(),
    repos: repos.todos,
    log: ctx.logger,
    emit: (event, payload) => ctx.backendEvents.emit(event, payload),
    get llm() { return resolveRawPromptLlm(); },
  };
  const pomodoroDeps: pomodoro.PomodoroDeps = {
    conn: deps.conn,
    repos: repos.pomodoros,
    log: deps.log,
    emit: deps.emit,
  };

  ctx.commands.register<{ input: todo.TodoListInput }>('todo_create_list', (args) => {
    const { input } = validateCommandArgs<{ input: todo.TodoListInput }>('todo_create_list', args, {
      input: { type: 'object' },
    });
    validateCommandArgs('todo_create_list.input', input, {
      title: { type: 'string' },
    });
    return todo.createList(deps, input);
  });
  ctx.commands.register<{ listId: string }>('todo_get_list', ({ listId }) => todo.getList(deps, listId));
  ctx.commands.register<Record<string, never>>('todo_list_lists', () => todo.listLists(deps));
  ctx.commands.register<{ input: todo.UpdateTodoListInput }>('todo_update_list', (args) => {
    const { input } = validateCommandArgs<{ input: todo.UpdateTodoListInput }>('todo_update_list', args, {
      input: { type: 'object' },
    });
    validateCommandArgs('todo_update_list.input', input, {
      id: { type: 'string' },
    });
    return todo.updateList(deps, input);
  });
  ctx.commands.register<{ listId: string }>('todo_delete_list', (args) => {
    const { listId } = validateCommandArgs<{ listId: string }>('todo_delete_list', args, {
      listId: { type: 'string' },
    });
    return todo.deleteList(deps, listId);
  });
  ctx.commands.register<{ listId: string }>('todo_toggle_list_favorite', (args) => {
    const { listId } = validateCommandArgs<{ listId: string }>('todo_toggle_list_favorite', args, {
      listId: { type: 'string' },
    });
    return todo.toggleListFavorite(deps, listId);
  });
  ctx.commands.register<{ title?: string | null }>('todo_ensure_inbox', ({ title }) =>
    todo.ensureInbox(deps, title ?? null));
  ctx.commands.register<{ input: todo.ReorderListsInput }>('todo_reorder_lists', (args) => {
    const { input } = validateCommandArgs<{ input: todo.ReorderListsInput }>('todo_reorder_lists', args, {
      input: { type: 'object' },
    });
    validateCommandArgs('todo_reorder_lists.input', input, {
      listIds: { type: 'string[]' },
    });
    return todo.reorderLists(deps, input);
  });
  ctx.commands.register<{ limit?: number | null; offset?: number | null }>(
    'todo_list_deleted_lists',
    ({ limit, offset }) => todo.listDeletedLists(deps, limit ?? null, offset ?? null),
  );
  ctx.commands.register<{ listId: string }>('todo_restore_list', (args) => {
    const { listId } = validateCommandArgs<{ listId: string }>('todo_restore_list', args, {
      listId: { type: 'string' },
    });
    return todo.restoreList(deps, listId);
  });
  ctx.commands.register<{ listId: string }>('todo_purge_list', (args) => {
    const { listId } = validateCommandArgs<{ listId: string }>('todo_purge_list', args, {
      listId: { type: 'string' },
    });
    return todo.purgeList(deps, listId);
  });
  ctx.commands.register<Record<string, never>>('todo_purge_deleted_lists', () => todo.purgeDeletedLists(deps));
  ctx.commands.register<{ itemId: string }>('todo_restore_item', (args) => {
    const { itemId } = validateCommandArgs<{ itemId: string }>('todo_restore_item', args, {
      itemId: { type: 'string' },
    });
    return todo.restoreItem(deps, itemId);
  });
  ctx.commands.register<{ limit?: number | null; offset?: number | null }>(
    'todo_list_deleted_items',
    ({ limit, offset }) => todo.listDeletedItems(deps, limit ?? null, offset ?? null),
  );
  ctx.commands.register<{ itemId: string }>('todo_purge_item', (args) => {
    const { itemId } = validateCommandArgs<{ itemId: string }>('todo_purge_item', args, {
      itemId: { type: 'string' },
    });
    return todo.purgeItem(deps, itemId);
  });
  ctx.commands.register<Record<string, never>>('todo_purge_deleted_items', () => todo.purgeDeletedItems(deps));
  ctx.commands.register<{ input: todo.CreateTodoItemInput }>('todo_create_item', (args) => {
    const { input } = validateCommandArgs<{ input: todo.CreateTodoItemInput }>('todo_create_item', args, {
      input: { type: 'object' },
    });
    validateCommandArgs('todo_create_item.input', input, {
      todoListId: { type: 'string' },
      title: { type: 'string' },
    });
    return todo.createItem(deps, input);
  });
  ctx.commands.register<{ itemId: string }>('todo_get_item', ({ itemId }) => todo.getItem(deps, itemId));
  ctx.commands.register<{ listId: string; includeCompleted: boolean; limit?: number | null; offset?: number | null }>(
    'todo_list_items',
    ({ listId, includeCompleted, limit, offset }) =>
      todo.listItems(deps, listId, includeCompleted, limit ?? null, offset ?? null),
  );
  ctx.commands.register<{ input: todo.UpdateTodoItemInput }>('todo_update_item', (args) => {
    const { input } = validateCommandArgs<{ input: todo.UpdateTodoItemInput }>('todo_update_item', args, {
      input: { type: 'object' },
    });
    validateCommandArgs('todo_update_item.input', input, {
      id: { type: 'string' },
    });
    return todo.updateItem(deps, input);
  });
  ctx.commands.register<{ itemId: string; expectedUpdatedAt?: string | null }>(
    'todo_toggle_item',
    (args) => {
      const { itemId, expectedUpdatedAt } = validateCommandArgs<{ itemId: string; expectedUpdatedAt?: string | null }>(
        'todo_toggle_item',
        args,
        {
          itemId: { type: 'string' },
          expectedUpdatedAt: { type: 'string', optional: true, nullable: true },
        },
      );
      return todo.toggleItem(deps, itemId, expectedUpdatedAt ?? null);
    },
  );
  ctx.commands.register<{ itemId: string }>('todo_delete_item', (args) => {
    const { itemId } = validateCommandArgs<{ itemId: string }>('todo_delete_item', args, {
      itemId: { type: 'string' },
    });
    return todo.deleteItem(deps, itemId);
  });
  ctx.commands.register<{ input: todo.ReorderItemsInput }>('todo_reorder_items', (args) => {
    const { input } = validateCommandArgs<{ input: todo.ReorderItemsInput }>('todo_reorder_items', args, {
      input: { type: 'object' },
    });
    validateCommandArgs('todo_reorder_items.input', input, {
      listId: { type: 'string' },
      itemIds: { type: 'string[]' },
    });
    return todo.reorderItems(deps, input);
  });
  ctx.commands.register<{ input: todo.MoveTodoItemInput }>('todo_move_item', (args) => {
    const { input } = validateCommandArgs<{ input: todo.MoveTodoItemInput }>('todo_move_item', args, {
      input: { type: 'object' },
    });
    validateCommandArgs('todo_move_item.input', input, {
      itemId: { type: 'string' },
      targetListId: { type: 'string' },
    });
    return todo.moveItem(deps, input);
  });
  ctx.commands.register<{ includeCompleted: boolean; limit?: number | null; offset?: number | null }>(
    'todo_list_today',
    ({ includeCompleted, limit, offset }) => todo.listToday(deps, includeCompleted, limit ?? null, offset ?? null),
  );
  ctx.commands.register<{ includeCompleted: boolean; limit?: number | null; offset?: number | null }>(
    'todo_list_overdue',
    ({ includeCompleted, limit, offset }) => todo.listOverdue(deps, includeCompleted, limit ?? null, offset ?? null),
  );
  ctx.commands.register<{ days: number; includeCompleted: boolean }>(
    'todo_list_upcoming',
    ({ days, includeCompleted }) => todo.listUpcoming(deps, days, includeCompleted),
  );
  ctx.commands.register<Record<string, never>>('todo_list_reminders', () => todo.listReminders(deps));
  ctx.commands.register<Record<string, never>>('todo_list_all_pending', () => todo.listAllPending(deps));
  ctx.commands.register<{ listId?: string | null }>('todo_list_completed', ({ listId }) =>
    todo.listCompleted(deps, listId ?? null));
  ctx.commands.register<{ query: string; limit?: number | null; offset?: number | null }>(
    'todo_search',
    ({ query, limit, offset }) => todo.search(deps, query, limit ?? null, offset ?? null),
  );
  ctx.commands.register<Record<string, never>>('todo_get_active_summary', () => todo.getActiveSummary(deps));
  ctx.commands.register<Record<string, never>>('todo_counts_snapshot', () => todo.countsSnapshot(deps));
  ctx.commands.register<{ itemIds: string[] }>('todo_batch_complete', (args) => {
    const { itemIds } = validateCommandArgs<{ itemIds: string[] }>('todo_batch_complete', args, {
      itemIds: { type: 'string[]' },
    });
    return todo.batchComplete(deps, itemIds);
  });
  ctx.commands.register<{ itemIds: string[]; dueDate?: string | null; dueTime?: string | null }>(
    'todo_batch_reschedule',
    (args) => {
      const { itemIds, dueDate, dueTime } = validateCommandArgs<{
        itemIds: string[]; dueDate?: string | null; dueTime?: string | null;
      }>('todo_batch_reschedule', args, {
        itemIds: { type: 'string[]' },
        dueDate: { type: 'string', optional: true, nullable: true },
        dueTime: { type: 'string', optional: true, nullable: true },
      });
      return todo.batchReschedule(deps, itemIds, dueDate ?? null, dueTime ?? null);
    },
  );
  ctx.commands.register<{ itemIds: string[]; priority: string }>(
    'todo_batch_set_priority',
    (args) => {
      const { itemIds, priority } = validateCommandArgs<{ itemIds: string[]; priority: string }>(
        'todo_batch_set_priority',
        args,
        {
          itemIds: { type: 'string[]' },
          priority: { type: 'string' },
        },
      );
      return todo.batchSetPriority(deps, itemIds, priority);
    },
  );
  ctx.commands.register<{ itemIds: string[]; targetListId: string }>(
    'todo_batch_move',
    (args) => {
      const { itemIds, targetListId } = validateCommandArgs<{ itemIds: string[]; targetListId: string }>(
        'todo_batch_move',
        args,
        {
          itemIds: { type: 'string[]' },
          targetListId: { type: 'string' },
        },
      );
      return todo.batchMove(deps, itemIds, targetListId);
    },
  );
  ctx.commands.register<{ itemIds: string[] }>('todo_batch_delete', (args) => {
    const { itemIds } = validateCommandArgs<{ itemIds: string[] }>('todo_batch_delete', args, {
      itemIds: { type: 'string[]' },
    });
    return todo.batchDelete(deps, itemIds);
  });
  ctx.commands.register<{ itemIds: string[] }>('todo_batch_restore', (args) => {
    const { itemIds } = validateCommandArgs<{ itemIds: string[] }>('todo_batch_restore', args, {
      itemIds: { type: 'string[]' },
    });
    return todo.batchRestore(deps, itemIds);
  });
  ctx.commands.register<{ itemIds: string[] }>('todo_batch_purge', (args) => {
    const { itemIds } = validateCommandArgs<{ itemIds: string[] }>('todo_batch_purge', args, {
      itemIds: { type: 'string[]' },
    });
    return todo.batchPurge(deps, itemIds);
  });
  ctx.commands.register<Record<string, never>>('todo_trash_counts', () => todo.trashCounts(deps));
  ctx.commands.register<{ days?: number | null }>('todo_stats_overview', ({ days }) =>
    todo.statsOverview(deps, days ?? null));
  ctx.commands.register<Record<string, never>>('todo_list_all_tags', () => todo.listAllTags(deps));
  ctx.commands.register<{ listId: string; includeCompleted: boolean; limit?: number | null; offset?: number | null }>(
    'todo_list_items_with_stats',
    ({ listId, includeCompleted, limit, offset }) =>
      todo.listItemsWithStats(deps, listId, includeCompleted, limit ?? null, offset ?? null),
  );
  ctx.commands.register<{ itemId: string }>('todo_ai_breakdown', (args) => {
    const { itemId } = validateCommandArgs<{ itemId: string }>('todo_ai_breakdown', args, {
      itemId: { type: 'string' },
    });
    return todo.aiBreakdown(deps, itemId);
  });

  ctx.commands.register<{ input: pomodoro.CreatePomodoroInput }>('pomodoro_create_record', (args) => {
    const { input } = validateCommandArgs<{ input: pomodoro.CreatePomodoroInput }>('pomodoro_create_record', args, {
      input: { type: 'object' },
    });
    return pomodoro.createRecord(pomodoroDeps, input);
  });
  ctx.commands.register<{ recordId: string }>('pomodoro_get_record', ({ recordId }) =>
    pomodoro.getRecord(pomodoroDeps, recordId));
  ctx.commands.register<{ todoItemId: string }>('pomodoro_list_by_todo', ({ todoItemId }) =>
    pomodoro.listByTodo(pomodoroDeps, todoItemId));
  ctx.commands.register<Record<string, never>>('pomodoro_today_stats', () => pomodoro.todayStats(pomodoroDeps));
  ctx.commands.register<Record<string, never>>('pomodoro_list_today', () => pomodoro.listToday(pomodoroDeps));
  ctx.commands.register<{ days?: number | null }>('pomodoro_daily_stats', ({ days }) =>
    pomodoro.dailyStats(pomodoroDeps, days ?? null));
  ctx.commands.register<{ recordId: string }>('pomodoro_delete_record', (args) => {
    const { recordId } = validateCommandArgs<{ recordId: string }>('pomodoro_delete_record', args, {
      recordId: { type: 'string' },
    });
    return pomodoro.deleteRecord(pomodoroDeps, recordId);
  });
  ctx.commands.register<{ startDate: string; endDate: string }>(
    'pomodoro_list_range',
    ({ startDate, endDate }) => pomodoro.listRange(pomodoroDeps, startDate, endDate),
  );
  ctx.commands.register<Record<string, never>>('pomodoro_streak', () => pomodoro.streak(pomodoroDeps));
  ctx.commands.register<{ days?: number | null }>('pomodoro_hourly_stats', ({ days }) =>
    pomodoro.hourlyStats(pomodoroDeps, days ?? null));
  ctx.commands.register<{ startDate?: string | null; endDate?: string | null; limit?: number | null }>(
    'pomodoro_stats_by_todo',
    ({ startDate, endDate, limit }) =>
      pomodoro.statsByTodo(pomodoroDeps, startDate ?? null, endDate ?? null, limit ?? null),
  );
  ctx.commands.register<{ days?: number | null }>('pomodoro_stats_overview', ({ days }) =>
    pomodoro.statsOverview(pomodoroDeps, days ?? null));
  ctx.commands.register<{ todoItemId: string }>(
    'pomodoro_todo_focus_summary',
    ({ todoItemId }) => pomodoro.todoFocusSummary(pomodoroDeps, todoItemId),
  );
}
