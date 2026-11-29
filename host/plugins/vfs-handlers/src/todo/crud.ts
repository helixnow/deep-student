import type {
  CreateTodoItemParams,
  CreateTodoListParams,
  TodoItem,
  TodoList,
  UpdateTodoItemParams,
  UpdateTodoListParams,
} from '../../../vfs-repos/api.ts';
import {
  emitTodoChanged,
  failTodo,
  failTodoCustom,
  type CreateTodoItemInput,
  type MoveTodoItemInput,
  type ReorderItemsInput,
  type ReorderListsInput,
  type TodoDeps,
  type TodoListInput,
  type UpdateTodoItemInput,
  type UpdateTodoListInput,
} from './types.ts';

export function createList(deps: TodoDeps, input: TodoListInput): TodoList {
  const params: CreateTodoListParams = {
    title: input.title,
    description: input.description ?? null,
    icon: input.icon ?? null,
    color: input.color ?? null,
    isDefault: false,
  };
  try {
    const list = deps.repos.createTodoList(deps.conn(), params);
    emitTodoChanged(deps, 'create_list', [list.id]);
    return list;
  } catch (error) {
    return failTodo(deps, 'todo_create_list', error);
  }
}

export function getList(deps: TodoDeps, listId: string): TodoList | null {
  try {
    return deps.repos.getTodoList(deps.conn(), listId);
  } catch (error) {
    return failTodo(deps, 'todo_get_list', error);
  }
}

export function listLists(deps: TodoDeps): TodoList[] {
  try {
    return deps.repos.listTodoLists(deps.conn());
  } catch (error) {
    return failTodo(deps, 'todo_list_lists', error);
  }
}

export function updateList(deps: TodoDeps, input: UpdateTodoListInput): TodoList {
  const params: UpdateTodoListParams = {
    title: input.title ?? null,
    description: input.description ?? null,
    icon: input.icon ?? null,
    color: input.color ?? null,
  };
  try {
    const list = deps.repos.updateTodoList(deps.conn(), input.id, params);
    emitTodoChanged(deps, 'update_list', [list.id]);
    return list;
  } catch (error) {
    return failTodo(deps, 'todo_update_list', error);
  }
}

export function deleteList(deps: TodoDeps, listId: string): null {
  try {
    deps.repos.deleteTodoList(deps.conn(), listId);
    emitTodoChanged(deps, 'delete_list', [listId]);
    return null;
  } catch (error) {
    return failTodo(deps, 'todo_delete_list', error);
  }
}

export function toggleListFavorite(deps: TodoDeps, listId: string): TodoList {
  try {
    const list = deps.repos.toggleTodoListFavorite(deps.conn(), listId);
    emitTodoChanged(deps, 'update_list', [list.id]);
    return list;
  } catch (error) {
    return failTodo(deps, 'todo_toggle_list_favorite', error);
  }
}

export function ensureInbox(deps: TodoDeps, title: string | null): TodoList {
  try {
    return deps.repos.ensureDefaultInbox(deps.conn(), title);
  } catch (error) {
    return failTodo(deps, 'todo_ensure_inbox', error);
  }
}

export function reorderLists(deps: TodoDeps, input: ReorderListsInput): null {
  try {
    deps.repos.reorderTodoLists(deps.conn(), input.listIds);
    emitTodoChanged(deps, 'reorder_lists', input.listIds);
    return null;
  } catch (error) {
    return failTodo(deps, 'todo_reorder_lists', error);
  }
}

export function listDeletedLists(deps: TodoDeps, limit: number | null, offset: number | null): TodoList[] {
  try {
    return deps.repos.listDeletedTodoLists(deps.conn(), limit ?? 100, offset ?? 0);
  } catch (error) {
    return failTodo(deps, 'todo_list_deleted_lists', error);
  }
}

export function restoreList(deps: TodoDeps, listId: string): TodoList {
  try {
    const list = deps.repos.restoreTodoList(deps.conn(), listId);
    emitTodoChanged(deps, 'restore_list', [list.id]);
    return list;
  } catch (error) {
    return failTodo(deps, 'todo_restore_list', error);
  }
}

export function purgeList(deps: TodoDeps, listId: string): null {
  try {
    deps.repos.purgeTodoList(deps.conn(), listId);
    emitTodoChanged(deps, 'purge_list', [listId]);
    return null;
  } catch (error) {
    return failTodo(deps, 'todo_purge_list', error);
  }
}

export function purgeDeletedLists(deps: TodoDeps): number {
  try {
    const purged = deps.repos.purgeDeletedTodoLists(deps.conn());
    if (purged > 0) emitTodoChanged(deps, 'purge_deleted_lists', []);
    return purged;
  } catch (error) {
    return failTodo(deps, 'todo_purge_deleted_lists', error);
  }
}

export function restoreItem(deps: TodoDeps, itemId: string): TodoItem {
  try {
    const item = deps.repos.restoreTodoItem(deps.conn(), itemId);
    emitTodoChanged(deps, 'restore', [item.id]);
    return item;
  } catch (error) {
    return failTodo(deps, 'todo_restore_item', error);
  }
}

export function listDeletedItems(deps: TodoDeps, limit: number | null, offset: number | null): TodoItem[] {
  try {
    return deps.repos.listDeletedTodoItems(deps.conn(), limit ?? 100, offset ?? 0);
  } catch (error) {
    return failTodo(deps, 'todo_list_deleted_items', error);
  }
}

export function purgeItem(deps: TodoDeps, itemId: string): null {
  try {
    deps.repos.purgeTodoItem(deps.conn(), itemId);
    emitTodoChanged(deps, 'purge_item', [itemId]);
    return null;
  } catch (error) {
    return failTodo(deps, 'todo_purge_item', error);
  }
}

export function purgeDeletedItems(deps: TodoDeps): number {
  try {
    const purged = deps.repos.purgeDeletedTodoItems(deps.conn());
    if (purged > 0) emitTodoChanged(deps, 'purge_deleted_items', []);
    return purged;
  } catch (error) {
    return failTodo(deps, 'todo_purge_deleted_items', error);
  }
}

export function createItem(deps: TodoDeps, input: CreateTodoItemInput): TodoItem {
  const params: CreateTodoItemParams = {
    todoListId: input.todoListId,
    title: input.title,
    description: input.description ?? null,
    priority: input.priority ?? 'none',
    dueDate: input.dueDate ?? null,
    dueTime: input.dueTime ?? null,
    reminder: input.reminder ?? null,
    tags: input.tags ?? null,
    parentId: input.parentId ?? null,
    attachments: input.attachments ?? null,
    repeatJson: input.repeatJson ?? null,
  };
  try {
    const item = deps.repos.createTodoItem(deps.conn(), params);
    emitTodoChanged(deps, 'create', [item.id]);
    return item;
  } catch (error) {
    return failTodo(deps, 'todo_create_item', error);
  }
}

export function getItem(deps: TodoDeps, itemId: string): TodoItem | null {
  try {
    return deps.repos.getTodoItem(deps.conn(), itemId);
  } catch (error) {
    return failTodo(deps, 'todo_get_item', error);
  }
}

export function listItems(
  deps: TodoDeps,
  listId: string,
  includeCompleted: boolean,
  limit: number | null,
  offset: number | null,
): TodoItem[] {
  try {
    return deps.repos.listItemsByList(deps.conn(), listId, includeCompleted, limit, offset);
  } catch (error) {
    return failTodo(deps, 'todo_list_items', error);
  }
}

export function updateItem(deps: TodoDeps, input: UpdateTodoItemInput): TodoItem {
  if (input.completedPomodoros != null) {
    return failTodoCustom(
      deps,
      'todo_update_item',
      'VFS_INVALID_ARGUMENT',
      'completedPomodoros is derived from pomodoro records and cannot be updated directly',
    );
  }
  const params: UpdateTodoItemParams = {
    title: input.title ?? null,
    description: input.description ?? null,
    status: input.status ?? null,
    priority: input.priority ?? null,
    dueDate: input.dueDate ?? null,
    dueTime: input.dueTime ?? null,
    reminder: input.reminder ?? null,
    tags: input.tags ?? null,
    parentId: input.parentId ?? null,
    attachments: input.attachments ?? null,
    repeatJson: input.repeatJson ?? null,
    estimatedPomodoros: input.estimatedPomodoros ?? null,
    expectedUpdatedAt: input.expectedUpdatedAt ?? null,
  };
  try {
    const item = deps.repos.updateTodoItem(deps.conn(), input.id, params);
    emitTodoChanged(deps, 'update', [item.id]);
    return item;
  } catch (error) {
    return failTodo(deps, 'todo_update_item', error);
  }
}

export function toggleItem(deps: TodoDeps, itemId: string, expectedUpdatedAt: string | null): TodoItem {
  try {
    const item = deps.repos.toggleTodoItem(deps.conn(), itemId, expectedUpdatedAt);
    emitTodoChanged(deps, 'toggle', [item.id]);
    return item;
  } catch (error) {
    return failTodo(deps, 'todo_toggle_item', error);
  }
}

export function deleteItem(deps: TodoDeps, itemId: string): null {
  try {
    deps.repos.deleteTodoItem(deps.conn(), itemId);
    emitTodoChanged(deps, 'delete', [itemId]);
    return null;
  } catch (error) {
    return failTodo(deps, 'todo_delete_item', error);
  }
}

export function reorderItems(deps: TodoDeps, input: ReorderItemsInput): null {
  try {
    deps.repos.reorderItems(deps.conn(), input.listId, input.itemIds, input.expectedUpdatedAt ?? null);
    emitTodoChanged(deps, 'reorder', [input.listId]);
    return null;
  } catch (error) {
    return failTodo(deps, 'todo_reorder_items', error);
  }
}

export function moveItem(deps: TodoDeps, input: MoveTodoItemInput): TodoItem {
  try {
    const item = deps.repos.moveTodoItem(deps.conn(), input.itemId, input.targetListId);
    emitTodoChanged(deps, 'move', [item.id]);
    return item;
  } catch (error) {
    return failTodo(deps, 'todo_move_item', error);
  }
}
