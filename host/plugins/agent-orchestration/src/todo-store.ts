import type { TodoList } from './todo.ts';

export interface TodoTarget { messageId: string; variantId: string | null }
type TodoScope = TodoTarget & { sessionId: string };

const todoStore = new Map<string, Map<string, { target: TodoTarget; list: TodoList }>>();
const legacyReadScopes = new WeakMap<TodoList, TodoScope>();
const continuedVariants = new Map<string, TodoTarget>();

function targetKey(target: TodoTarget): string {
  return JSON.stringify([target.messageId, target.variantId]);
}

export function getTodoList(sessionId: string, target?: TodoTarget): TodoList | null {
  const lists = todoStore.get(sessionId);
  if (!lists) return null;
  // The older tool-round port only accepts a session. Carry the source scope to its
  // immediately following persistence call so it cannot rebind the list to another turn.
  const selected = target ?? continuedVariants.get(sessionId);
  let entry;
  if (selected) entry = lists.get(targetKey(selected));
  else for (const stored of lists.values()) entry = stored;
  if (!entry) return null;
  const list = structuredClone(entry.list);
  legacyReadScopes.set(list, { sessionId, ...entry.target });
  return list;
}

export function legacyTodoReadScope(list: TodoList): TodoScope | undefined {
  return legacyReadScopes.get(list);
}

export function setTodoList(sessionId: string, target: TodoTarget, list: TodoList): void {
  let lists = todoStore.get(sessionId);
  if (!lists) todoStore.set(sessionId, lists = new Map());
  const key = targetKey(target);
  lists.delete(key);
  lists.set(key, { target: { ...target }, list: structuredClone(list) });
}

export function clearTodoList(sessionId: string, target: TodoTarget): void {
  const lists = todoStore.get(sessionId);
  lists?.delete(targetKey(target));
  if (lists?.size === 0) todoStore.delete(sessionId);
}

/** Continue's single-turn tool context does not supply the selected variant. */
export function bindContinuedTodoVariant(sessionId: string, target: TodoTarget): () => void {
  continuedVariants.set(sessionId, target);
  return () => { if (continuedVariants.get(sessionId) === target) continuedVariants.delete(sessionId); };
}

export function effectiveTodoTarget(sessionId: string, target: TodoTarget): TodoTarget {
  const continued = continuedVariants.get(sessionId);
  if (target.variantId === null && continued?.messageId === target.messageId) return continued;
  return target;
}
