/**
 * Desktop agenda data source.
 *
 * Keeps calendar queries separate from Todo's active view state so the desktop
 * widget never changes the list/filter currently open in the Todo window.
 */
import * as todoApi from '@/features/todo/api';
import { useTodoStore } from '@/features/todo/stores/useTodoStore';
import type { TodoItem, TodoList } from '@/features/todo/types';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { registerDomainListener } from '../../agent/domainEvents';

const POLL_INTERVAL_MS = 60_000;
const STORE_REFRESH_DEBOUNCE_MS = 120;

export interface TodoAgendaSnapshot {
  items: readonly TodoItem[];
  lists: readonly TodoList[];
  isLoading: boolean;
  error: string | null;
  updatedAt: number;
}

const INITIAL_SNAPSHOT: TodoAgendaSnapshot = Object.freeze({
  items: Object.freeze([]),
  lists: Object.freeze([]),
  isLoading: false,
  error: null,
  updatedAt: 0,
});

let snapshot = INITIAL_SNAPSHOT;
let refreshPromise: Promise<void> | null = null;
let refreshAgain = false;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let storeRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let stopVisibilityListener: (() => void) | null = null;
let stopDomainListener: (() => void) | null = null;
let stopTodoStoreListener: (() => void) | null = null;
const listeners = new Set<() => void>();
const togglingIds = new Set<string>();
// Keep the last read separate from the rows temporarily hidden by pending writes.
let confirmedItems: readonly TodoItem[] = [];
let mutationEpoch = 0;

function normalizeTodoId(itemId: string): string {
  const trimmed = itemId.trim();
  return trimmed.startsWith('todo:') ? trimmed.slice('todo:'.length) : trimmed;
}

function publish(next: TodoAgendaSnapshot): void {
  snapshot = next;
  for (const listener of Array.from(listeners)) listener();
}

function visibleItems(items = confirmedItems): readonly TodoItem[] {
  const pending = useTodoStore.getState().pendingDeletions;
  if (!togglingIds.size && !pending) return items;
  return items.filter(item => !togglingIds.has(item.id) && !pending?.has(item.id) &&
    !(item.parentId && pending?.has(item.parentId)));
}

function normalizePendingItems(value: unknown): TodoItem[] {
  if (!Array.isArray(value)) throw new Error('Invalid todo_list_all_pending response');
  return value
    .filter((item): item is TodoItem => Boolean(
      item && typeof item === 'object' &&
      typeof (item as TodoItem).id === 'string' &&
      (item as TodoItem).status === 'pending',
    ))
    .sort((a, b) => {
      if (a.dueDate !== b.dueDate) {
        if (!a.dueDate) return 1;
        if (!b.dueDate) return -1;
        return a.dueDate.localeCompare(b.dueDate);
      }
      if (a.dueTime !== b.dueTime) {
        if (!a.dueTime) return 1;
        if (!b.dueTime) return -1;
        return a.dueTime.localeCompare(b.dueTime);
      }
      return a.sortOrder - b.sortOrder;
    });
}

function schedulePoll(): void {
  if (listeners.size === 0) return;
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = setTimeout(() => {
    pollTimer = null;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      schedulePoll();
      return;
    }
    void refreshTodoAgenda().finally(schedulePoll);
  }, POLL_INTERVAL_MS);
}

function scheduleStoreRefresh(): void {
  if (storeRefreshTimer) clearTimeout(storeRefreshTimer);
  storeRefreshTimer = setTimeout(() => {
    storeRefreshTimer = null;
    void refreshTodoAgenda();
  }, STORE_REFRESH_DEBOUNCE_MS);
}

function startWatcher(): void {
  if (stopDomainListener) return;
  stopDomainListener = registerDomainListener('todo://changed', () => {
    void refreshTodoAgenda();
  });
  stopTodoStoreListener = useTodoStore.subscribe((state, previous) => {
    // 软删除提交前，旧日程也能再次打开这个任务。立即隐藏，事务结束后再校准。
    if (state.pendingDeletions !== previous.pendingDeletions) {
      mutationEpoch += 1;
      const items = visibleItems(snapshot.items);
      if (items.length !== snapshot.items.length) publish({ ...snapshot, items });
      scheduleStoreRefresh();
      return;
    }
    if (
      state.items !== previous.items ||
      state.lists !== previous.lists ||
      state.trashItems !== previous.trashItems ||
      state.trashLists !== previous.trashLists
    ) {
      scheduleStoreRefresh();
    }
  });
  stopVisibilityListener = registerEventEntries([{
    target: 'document',
    type: 'visibilitychange',
    listener: () => {
      if (document.visibilityState === 'visible') void refreshTodoAgenda();
    },
  }]);
  void refreshTodoAgenda();
  schedulePoll();
}

function stopWatcher(): void {
  stopDomainListener?.();
  stopDomainListener = null;
  stopTodoStoreListener?.();
  stopTodoStoreListener = null;
  if (pollTimer) clearTimeout(pollTimer);
  if (storeRefreshTimer) clearTimeout(storeRefreshTimer);
  pollTimer = null;
  storeRefreshTimer = null;
  stopVisibilityListener?.();
  stopVisibilityListener = null;
}

export function getTodoAgendaSnapshot(): TodoAgendaSnapshot {
  return snapshot;
}

/** showList 与 focusItem 之间，待办窗口可能已经收到更新的导航。 */
export function captureTodoAgendaTarget(listId: string): () => boolean {
  const { view, search } = useTodoStore.getState().filter;
  return () => {
    const current = useTodoStore.getState();
    // 首次启动时清单参数会清空搜索并切至 all。
    return current.workspaceView === 'todos' && current.activeListId === listId &&
      current.selectedItemId === null &&
      (current.filter.view === view || current.filter.view === 'all') &&
      (current.filter.search === search || current.filter.search === '');
  };
}

export function subscribeTodoAgenda(listener: () => void): () => void {
  listeners.add(listener);
  startWatcher();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) stopWatcher();
  };
}

/** Coalesced backend refresh. Failed refreshes keep the last useful data. */
export function refreshTodoAgenda(): Promise<void> {
  if (refreshPromise) {
    refreshAgain = true;
    return refreshPromise;
  }
  publish({ ...snapshot, isLoading: snapshot.updatedAt === 0 || snapshot.error !== null });
  refreshPromise = (async () => {
    do {
      refreshAgain = false;
      const epochAtStart = mutationEpoch;
      try {
        const [lists, items] = await Promise.all([
          todoApi.listTodoLists(),
          todoApi.listAllPendingItems(),
        ]);
        // If a completion/mutation happened while this fetch was in flight, do not
        // overwrite the fresher optimistic snapshot with stale pre-write data; loop once more.
        if (mutationEpoch !== epochAtStart) {
          refreshAgain = true;
          continue;
        }
        if (!Array.isArray(lists)) throw new Error('Invalid todo_list_lists response');
        confirmedItems = normalizePendingItems(items);
        publish({
          lists,
          items: visibleItems(),
          isLoading: false,
          error: null,
          updatedAt: Date.now(),
        });
      } catch (error) {
        if (mutationEpoch !== epochAtStart) {
          refreshAgain = true;
          continue;
        }
        publish({
          ...snapshot,
          isLoading: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    } while (refreshAgain);
  })().finally(() => {
    refreshPromise = null;
  });
  return refreshPromise;
}

/** Optimistic, idempotent completion used by the desktop widget. */
export async function completeTodoAgendaItem(itemId: string): Promise<void> {
  const normalizedId = normalizeTodoId(itemId);
  if (!normalizedId || togglingIds.has(normalizedId)) return;
  const item = snapshot.items.find((candidate) => candidate.id === normalizedId);
  if (!item) return;
  togglingIds.add(normalizedId);
  mutationEpoch += 1;
  publish({ ...snapshot, items: visibleItems() });
  try {
    await todoApi.updateTodoItem({
      id: normalizedId,
      status: 'completed',
      ...(item.updatedAt ? { expectedUpdatedAt: item.updatedAt } : {}),
    });
  } catch (error) {
    togglingIds.delete(normalizedId);
    mutationEpoch += 1;
    // A parallel completion may already have generated its next occurrence.
    // Reveal only this row against the latest read, then reconcile conflicts.
    publish({ ...snapshot, items: visibleItems() });
    await refreshTodoAgenda();
    throw error;
  }
  confirmedItems = confirmedItems.filter(candidate => candidate.id !== normalizedId);
  togglingIds.delete(normalizedId);
  mutationEpoch += 1;
  const todoStore = useTodoStore.getState();
  void todoStore.reloadCurrentView?.();
  void todoStore.refreshCounts?.();
  await refreshTodoAgenda();
}

/** Test-only reset; intentionally not re-exported from the Workbench public API. */
export function resetTodoAgendaSourceForTests(): void {
  listeners.clear();
  stopWatcher();
  refreshPromise = null;
  refreshAgain = false;
  togglingIds.clear();
  confirmedItems = [];
  mutationEpoch = 0;
  snapshot = INITIAL_SNAPSHOT;
}
