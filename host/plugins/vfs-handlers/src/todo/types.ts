import type { Context } from '@deepseek-ai/cordis';
import type { DatabaseHandle } from '../../../../platform/storage/api.ts';
import type { VfsMaintenanceService } from '../maintenance-needs.ts';
import { CommandError } from '../../../../kernel/api.ts';
import { customCommandError, todoCommandError, type CommandErrorEnvelope } from '../errors.ts';
import type { RawPromptLlm } from '../llm-needs.ts';
import type { TodoRepository } from '../../../vfs-repos/api.ts';

export type { CommandErrorEnvelope };

export interface TodoListInput {
  title: string;
  description?: string | null;
  icon?: string | null;
  color?: string | null;
}

export interface UpdateTodoListInput extends TodoListInput {
  id: string;
}

export interface CreateTodoItemInput {
  todoListId: string;
  title: string;
  description?: string | null;
  priority?: string;
  dueDate?: string | null;
  dueTime?: string | null;
  reminder?: string | null;
  tags?: string[] | null;
  parentId?: string | null;
  attachments?: string[] | null;
  repeatJson?: string | null;
}

export interface UpdateTodoItemInput {
  id: string;
  title?: string | null;
  description?: string | null;
  status?: string | null;
  priority?: string | null;
  dueDate?: string | null;
  dueTime?: string | null;
  reminder?: string | null;
  tags?: string[] | null;
  parentId?: string | null;
  attachments?: string[] | null;
  repeatJson?: string | null;
  estimatedPomodoros?: number | null;
  completedPomodoros?: number | null;
  expectedUpdatedAt?: string | null;
}

export interface ReorderItemsInput {
  listId: string;
  itemIds: string[];
  expectedUpdatedAt?: string | null;
}

export interface ReorderListsInput {
  listIds: string[];
}

export interface MoveTodoItemInput {
  itemId: string;
  targetListId: string;
}

export interface TodoEventDeps {
  readonly log: Context['logger'];
  readonly emit: (event: string, payload: unknown) => void;
}

export interface TodoDeps extends TodoEventDeps {
  readonly maintenance?: VfsMaintenanceService;
  readonly conn: () => DatabaseHandle;
  readonly repos: TodoRepository;
  /** Optional until L02 publishes callModel2RawPrompt on llm@1. */
  readonly llm: RawPromptLlm | undefined;
}

/** todo_handlers::emit_todo_changed（source 固定 "user"，失败只记 debug 日志）。 */
export function emitTodoChanged(deps: TodoEventDeps, action: string, entityIds: readonly string[]): void {
  try {
    deps.emit('todo://changed', { source: 'user', action, entityIds: [...entityIds] });
  } catch (error) {
    deps.log.debug('[todo_handlers] Failed to emit todo://changed: %s', error);
  }
}

export function failTodo(deps: TodoDeps, command: string, error: unknown): never {
  throw new CommandError(todoCommandError(deps.log, command, error));
}

export function failTodoCustom(deps: TodoDeps, command: string, code: string, message: string): never {
  throw new CommandError(customCommandError(deps.log, command, code, message));
}
