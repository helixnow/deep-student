import { rustTrim } from '../../../../platform/util/portable.ts';
import { CommandError } from '../../../../kernel/api.ts';
import { requireMaintenance } from '../maintenance-needs.ts';
import { envelopeCommandError } from '../errors.ts';
import type {
  TodoBatchIdsResult,
  TodoBatchItemsResult,
  TodoItem,
} from '../../../vfs-repos/api.ts';
import { emitTodoChanged, failTodo, failTodoCustom, type TodoDeps } from './types.ts';

export function batchComplete(deps: TodoDeps, itemIds: readonly string[]): TodoBatchItemsResult {
  try {
    const [result, eventIds] = deps.repos.batchCompleteItems(deps.conn(), itemIds);
    if (eventIds.length > 0) emitTodoChanged(deps, 'batch_complete', eventIds);
    return result;
  } catch (error) {
    return failTodo(deps, 'todo_batch_complete', error);
  }
}

export function batchReschedule(
  deps: TodoDeps,
  itemIds: readonly string[],
  dueDate: string | null,
  dueTime: string | null,
): TodoBatchItemsResult {
  try {
    const result = deps.repos.batchRescheduleItems(deps.conn(), itemIds, dueDate, dueTime);
    if (result.items.length > 0) emitTodoChanged(deps, 'batch_reschedule', result.items.map(item => item.id));
    return result;
  } catch (error) {
    return failTodo(deps, 'todo_batch_reschedule', error);
  }
}

export function batchSetPriority(
  deps: TodoDeps,
  itemIds: readonly string[],
  priority: string,
): TodoBatchItemsResult {
  try {
    const result = deps.repos.batchSetPriorityItems(deps.conn(), itemIds, priority);
    if (result.items.length > 0) emitTodoChanged(deps, 'batch_set_priority', result.items.map(item => item.id));
    return result;
  } catch (error) {
    return failTodo(deps, 'todo_batch_set_priority', error);
  }
}

export function batchMove(
  deps: TodoDeps,
  itemIds: readonly string[],
  targetListId: string,
): TodoBatchItemsResult {
  try {
    const result = deps.repos.batchMoveItems(deps.conn(), itemIds, targetListId);
    if (result.items.length > 0) emitTodoChanged(deps, 'batch_move', result.items.map(item => item.id));
    return result;
  } catch (error) {
    return failTodo(deps, 'todo_batch_move', error);
  }
}

export function batchDelete(deps: TodoDeps, itemIds: readonly string[]): TodoBatchIdsResult {
  try {
    const result = deps.repos.batchDeleteItems(deps.conn(), itemIds);
    if (result.affectedIds.length > 0) emitTodoChanged(deps, 'batch_delete', result.affectedIds);
    return result;
  } catch (error) {
    return failTodo(deps, 'todo_batch_delete', error);
  }
}

export function batchRestore(deps: TodoDeps, itemIds: readonly string[]): TodoBatchItemsResult {
  try {
    const result = deps.repos.batchRestoreItems(deps.conn(), itemIds);
    if (result.items.length > 0) emitTodoChanged(deps, 'batch_restore', result.items.map(item => item.id));
    return result;
  } catch (error) {
    return failTodo(deps, 'todo_batch_restore', error);
  }
}

export function batchPurge(deps: TodoDeps, itemIds: readonly string[]): TodoBatchIdsResult {
  try {
    const result = deps.repos.batchPurgeItems(deps.conn(), itemIds);
    if (result.affectedIds.length > 0) emitTodoChanged(deps, 'batch_purge', result.affectedIds);
    return result;
  } catch (error) {
    return failTodo(deps, 'todo_batch_purge', error);
  }
}

function isJsonParseable(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** todo_handlers::parse_breakdown_titles */
export function parseBreakdownTitles(raw: string): string[] {
  const trimmed = rustTrim(raw);
  let cleaned = trimmed;
  if (trimmed.startsWith('```')) {
    let value = trimmed;
    for (const prefix of ['```json', '```JSON', '```']) {
      while (value.startsWith(prefix)) value = value.slice(prefix.length);
    }
    while (value.endsWith('```')) value = value.slice(0, -3);
    cleaned = rustTrim(value);
  }

  let candidate = cleaned;
  if (!isJsonParseable(cleaned)) {
    const start = cleaned.indexOf('[');
    const end = cleaned.lastIndexOf(']');
    if (start < 0 || end <= start) return [];
    candidate = cleaned.slice(start, end + 1);
  }

  let value: unknown;
  try {
    value = JSON.parse(candidate);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];

  const titles: string[] = [];
  for (const entry of value) {
    let text: string | undefined;
    if (typeof entry === 'string') text = entry;
    else if (typeof entry === 'object' && entry !== null && 'title' in entry) {
      const title = (entry as { title?: unknown }).title;
      if (typeof title === 'string') text = title;
    }
    if (text === undefined) continue;
    const title = rustTrim(text);
    if (title === '') continue;
    const chars = Array.from(title);
    titles.push(chars.length > 60 ? chars.slice(0, 60).join('') : title);
    if (titles.length === 8) break;
  }
  return titles;
}

function extractBreakdownErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  if (typeof error === 'string' && error.trim()) return error;
  if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>;
    if (typeof rec.message === 'string' && rec.message.trim()) return rec.message;
    if (typeof rec.detail === 'string' && rec.detail.trim()) return rec.detail;
  }
  return 'AI 拆解请求失败，请检查模型配置后重试';
}

export async function aiBreakdown(deps: TodoDeps, itemId: string): Promise<TodoItem[]> {
  let item: TodoItem | null;
  let existing: string[];
  try {
    item = deps.repos.getTodoItem(deps.conn(), itemId);
    if (item === null) {
      throw new CommandError(envelopeCommandError(deps.log, 'todo_ai_breakdown', {
        code: 'VFS_NOT_FOUND',
        message: `ITEM_NOT_FOUND: todo:${itemId}`,
        data: { resourceType: 'todo', id: itemId },
      }));
    }
    if (item.parentId != null) {
      return failTodoCustom(deps, 'todo_ai_breakdown', 'VFS_INVALID_OPERATION', '子任务不支持再次拆解');
    }
    const siblings = deps.repos.listItemsByList(deps.conn(), item.todoListId, false);
    existing = siblings
      .filter(candidate => candidate.parentId === itemId)
      .map(candidate => candidate.title);
  } catch (error) {
    if (error instanceof CommandError) throw error;
    return failTodo(deps, 'todo_ai_breakdown', error);
  }

  const prompt: string[] = [
    '你是任务规划助手。把下面的任务拆解为 3-6 个具体、可独立执行的子任务。\n' +
    '输出要求：只输出一个 JSON 字符串数组，例如 ["子任务一","子任务二"]。' +
    '不要 markdown 代码块，不要编号，不要任何解释文字。\n' +
    '每条不超过 30 字，语言与任务标题保持一致，按执行顺序排列。\n\n',
    `任务标题：${item.title}\n`,
  ];
  if (item.description != null && rustTrim(item.description) !== '') {
    prompt.push(`任务备注：${Array.from(item.description).slice(0, 500).join('')}\n`);
  }
  if (item.dueDate != null) prompt.push(`截止日期：${item.dueDate}\n`);
  if (existing.length > 0) prompt.push(`已有子任务（不要重复生成）：${existing.join('、')}\n`);

  if (deps.llm === undefined) {
    return failTodoCustom(
      deps,
      'todo_ai_breakdown',
      'INTERNAL_ERROR',
      '当前未配置可用的 AI 模型服务，请先在设置中配置模型后再使用 AI 拆解',
    );
  }
  let output: string;
  try {
    const result = await deps.llm.callModel2RawPrompt(prompt.join(''), null, { other: 'todo_breakdown' });
    output = result.assistant_message;
  } catch (error) {
    return failTodoCustom(deps, 'todo_ai_breakdown', 'INTERNAL_ERROR', extractBreakdownErrorMessage(error));
  }

  const titles = parseBreakdownTitles(output);
  if (titles.length === 0) {
    return failTodoCustom(deps, 'todo_ai_breakdown', 'AI_EMPTY_RESULT', 'AI 未能生成有效的子任务，请重试');
  }

  try {
    const created = requireMaintenance(deps.maintenance).createTodoSubtasks(item.todoListId, itemId, titles);
    emitTodoChanged(deps, 'create', created.map(entry => entry.id));
    return created;
  } catch (error) {
    return failTodo(deps, 'todo_ai_breakdown', error);
  }
}
