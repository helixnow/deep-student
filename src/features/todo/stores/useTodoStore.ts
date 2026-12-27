/**
 * 待办管理 Zustand Store
 */

import { create } from 'zustand';
import { cancelPendingTodoToday } from '@/events/todoNavigation';
import i18n from '@/i18n';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import type {
  TodoList,
  TodoItem,
  TodoFilterState,
  CreateTodoItemInput,
  UpdateTodoItemInput,
  TodoPriority,
  TodoViewFilter,
  TodoSortBy,
} from '../types';
import { localToday, formatLocalDate, addDays, sortTodoItems } from '../types';
import * as api from '../api';
import { REMINDER_QUICK_OFFSETS, reminderFromDue, wallClockReminderOffset } from '../components/main/detail/quickOptions';
import type {
  TodoCountsSnapshot,
  TodoTrashCounts,
  TodoStatsOverview,
  TodoBatchItemsResult,
  TodoBatchIdsResult,
} from '../api';

// ★ I6 修复：搜索防抖定时器（模块级，store 为单例）
let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
const SEARCH_DEBOUNCE_MS = 300;

function cancelPendingSearch(): void {
  if (searchDebounceTimer !== null) {
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
  }
}

/** 回收站分页大小（与后端 todo_list_deleted_* 命令的 limit 对应） */
const TRASH_PAGE_SIZE = 100;

// 每次应用启动只发一次逾期系统通知（模块级，store 为单例）
let overdueNotifiedThisLaunch = false;

/**
 * 刚请求聚焦的待办：待办页 / 窗口此时才挂载的话，initialize() 会把清单重置到收件箱、
 * 清掉选中；窗口期内的 initialize 改为重新聚焦这一条。
 */
let pendingFocus: { itemId: string; at: number } | null = null;
const FOCUS_SURVIVES_INIT_MS = 10_000;

// ★ 8.1 统一通知策略：经全局三档管线发送（仅后台/总是/从不）
// 逾期汇总属于用户主动关心的提醒，force 绕过 background 前台拦截
async function sendSystemNotification(title: string, body: string): Promise<void> {
  const { sendSystemNotification: send } = await import('@/utils/systemNotification');
  await send(title, body, { force: true });
}

function isTodoConflictError(e: unknown): boolean {
  if (e instanceof api.TodoApiError) return e.code === 'conflict';
  const raw = e instanceof Error ? e.message : String(e);
  return api.classifyTodoError(raw) === 'conflict';
}

/** 操作失败时统一弹全局错误通知（store 不在 React 上下文，直接用 i18n 实例） */
function notifyError(e: unknown): string {
  const rawMessage = e instanceof Error ? e.message : String(e);
  const todoError = e instanceof api.TodoApiError ? e : null;
  const message =
    todoError && todoError.code !== 'unknown'
      ? i18n.t(`todo:apiErrors.${todoError.code}`, { defaultValue: rawMessage })
      : rawMessage;
  const canRefresh = todoError?.code === 'conflict' || todoError?.code === 'notFound';
  showGlobalNotification(
    'error',
    message,
    i18n.t('todo:notifications.operationFailed'),
    canRefresh
      ? {
          action: {
            label: i18n.t('common:actions.refresh'),
            onClick: () => {
              void useTodoStore.getState().reloadCurrentView();
            },
          },
        }
      : undefined,
  );
  return message;
}

// 数据变更后轻推提醒调度器立即校准一次（动态 import 打破 store ↔ scheduler 环形依赖）
function pokeReminderScheduler(): void {
  void import('../reminderScheduler')
    .then((m) => m.notifyReminderDataChanged())
    .catch(() => {
      // 调度器加载失败不影响主流程
    });
}

// 用户设置提醒的当下（前台、有明确意图）就把系统通知权限要下来：
// 若等首个提醒在后台触发时才请求，权限框不会被看到，提醒会被系统静默丢弃。
// 每次启动最多请求一次（已授予时 ensure 内部直接短路，不弹框）。
let reminderPermissionRequestedThisLaunch = false;
function requestReminderNotificationPermission(): void {
  if (reminderPermissionRequestedThisLaunch) return;
  reminderPermissionRequestedThisLaunch = true;
  void import('@/utils/systemNotification')
    .then((m) => m.ensureSystemNotificationPermission())
    .then(async () => {
      const { refreshReminderAvailability } = await import('../reminderAvailability');
      await refreshReminderAvailability();
      pokeReminderScheduler();
    })
    .catch(() => {
      // 权限请求失败不影响主流程（发送时还有兜底请求）
    });
}

const SORT_BY_STORAGE_KEY = 'todo-sort-by';
const VALID_SORT_BY: TodoSortBy[] = ['manual', 'dueDate', 'priority', 'title'];

// 保持乐观更新与宿主改期一致。手选的独立提醒在改期时不强制移动。
function moveQuickReminder(previous: TodoItem, next: TodoItem): void {
  if (!previous.dueDate || !previous.reminder) return;
  if (previous.reminderOffsetMinutes === null) return;
  if (typeof previous.reminderOffsetMinutes === 'number') {
    next.reminder = next.dueDate
      ? reminderFromDue(next.dueDate, next.dueTime, previous.reminderOffsetMinutes)
      : undefined;
    return;
  }
  const wallOffset = wallClockReminderOffset(previous);
  for (const { minutes } of REMINDER_QUICK_OFFSETS) {
    if (minutes !== wallOffset && previous.reminder !== reminderFromDue(previous.dueDate, previous.dueTime, minutes)) continue;
    next.reminder = next.dueDate ? reminderFromDue(next.dueDate, next.dueTime, minutes) : undefined;
    return;
  }
}

/** 把 UpdateTodoItemInput 的字段乐观合并到本地 item（tags/attachments 序列化为 *Json） */
function mergeItemInput(
  item: TodoItem,
  input: UpdateTodoItemInput,
  options?: { moveReminder?: boolean },
): TodoItem {
  const merged: TodoItem = { ...item };
  if (input.title !== undefined) merged.title = input.title;
  if (input.description !== undefined) merged.description = input.description;
  if (input.status !== undefined) merged.status = input.status;
  if (input.priority !== undefined) merged.priority = input.priority;
  if (input.dueDate !== undefined) {
    merged.dueDate = input.dueDate.trim() ? input.dueDate : undefined;
    if (!merged.dueDate && input.dueTime === undefined) {
      merged.dueTime = undefined;
    }
  }
  if (input.dueTime !== undefined) {
    merged.dueTime = input.dueTime.trim() ? input.dueTime : undefined;
  }
  if (input.reminder !== undefined) merged.reminder = input.reminder || undefined;
  else if (options?.moveReminder && (input.dueDate !== undefined || input.dueTime !== undefined)) moveQuickReminder(item, merged);
  if (input.tags !== undefined) merged.tagsJson = JSON.stringify(input.tags);
  if (input.parentId !== undefined) merged.parentId = input.parentId.trim() ? input.parentId : undefined;
  if (input.attachments !== undefined) merged.attachmentsJson = JSON.stringify(input.attachments);
  if (input.repeatJson !== undefined) merged.repeatJson = input.repeatJson;
  if (input.estimatedPomodoros !== undefined) merged.estimatedPomodoros = input.estimatedPomodoros;
  // 状态翻转时同步 completedAt（与 toggleItem 的乐观口径一致；后端返回值随后覆盖）
  if (input.status !== undefined && input.status !== item.status) {
    merged.completedAt = input.status === 'completed' ? new Date().toISOString() : undefined;
  }
  return merged;
}

/** 仅统计顶层未完成任务（子任务不计入顶层列表徽标/计数） */
function countTopLevelPending(items: TodoItem[]): number {
  return items.filter((item) => !item.parentId && item.status === 'pending').length;
}

/** 仅统计顶层已逾期未完成任务 */
function countTopLevelOverdue(items: TodoItem[], today: string = localToday()): number {
  return items.filter(
    (item) =>
      !item.parentId &&
      item.status === 'pending' &&
      Boolean(item.dueDate) &&
      (item.dueDate as string) < today,
  ).length;
}

/** 将已加载视图的顶层未完成计数回写到 counts/overdueCount，保证侧栏徽标与主列表同口径 */
function reconcileCountsPatch(
  state: Pick<TodoState, 'counts' | 'lists'>,
  view: TodoViewFilter,
  listId: string | null,
  loadedItems: TodoItem[],
): Partial<Pick<TodoState, 'counts' | 'overdueCount'>> {
  const topPending = countTopLevelPending(loadedItems);
  const patch: Partial<Pick<TodoState, 'counts' | 'overdueCount'>> = {};
  if (view === 'today') {
    patch.overdueCount = countTopLevelOverdue(loadedItems);
    if (state.counts) {
      patch.counts = { ...state.counts, todayCount: topPending };
    }
  } else if (view === 'overdue') {
    patch.overdueCount = topPending;
  } else if (view === 'upcoming') {
    if (state.counts) {
      patch.counts = { ...state.counts, upcomingCount: topPending };
    }
  } else if (view === 'all' && listId && state.counts) {
    const defaultListId = (state.lists.find((l) => l.isDefault) || state.lists[0])?.id ?? null;
    const prevPerList = Array.isArray(state.counts.perList) ? state.counts.perList : [];
    const hasEntry = prevPerList.some((entry) => entry.listId === listId);
    const nextPerList = hasEntry
      ? prevPerList.map((entry) =>
          entry.listId === listId ? { ...entry, pendingCount: topPending } : entry,
        )
      : [...prevPerList, { listId, pendingCount: topPending }];
    patch.counts = {
      ...state.counts,
      perList: nextPerList,
      ...(listId === defaultListId ? { inboxCount: topPending } : {}),
    };
  }
  return patch;
}

/** 批量入参清洗：去空白、去重（保持首现顺序），与后端 sanitize 口径一致 */
function sanitizeIds(itemIds: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of itemIds) {
    const id = raw.trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * 加载清单条目并在隐藏已完成顶层项时保留「未完成父任务」下的已完成子任务：
 * 这样详情面板的子任务清单能继续展示/取消勾选已完成子任务，父行徽标也能真实显示 `1/2` 而非退化为 `0/1`。
 */
async function fetchListItemsRetainingActiveSubtasks(
  listId: string,
  includeCompleted: boolean,
): Promise<TodoItem[]> {
  if (includeCompleted) {
    return api.listTodoItems(listId, true);
  }
  const allItems = await api.listTodoItems(listId, true);
  const activeParentIds = new Set(
    allItems.filter((item) => item.status !== 'completed' && !item.parentId).map((item) => item.id),
  );
  return allItems.filter(
    (item) =>
      item.status !== 'completed' ||
      (Boolean(item.parentId) && activeParentIds.has(item.parentId as string)),
  );
}

async function appendSubtasksOfParents(
  baseItems: TodoItem[],
  includeCompleted: boolean,
): Promise<TodoItem[]> {
  if (baseItems.length === 0) return baseItems;
  const parentIds = new Set(baseItems.filter((item) => !item.parentId).map((item) => item.id));
  if (parentIds.size === 0) return baseItems;
  const activeParentIds = new Set(
    baseItems.filter((item) => !item.parentId && item.status !== 'completed').map((item) => item.id),
  );
  const existingIds = new Set(baseItems.map((item) => item.id));
  const listIds = [...new Set(baseItems.map((item) => item.todoListId).filter(Boolean))];
  try {
    const perList = await Promise.all(
      listIds.map((listId) => api.listTodoItems(listId, true).catch(() => [] as TodoItem[])),
    );
    const extras: TodoItem[] = [];
    for (const listItems of perList) {
      if (!Array.isArray(listItems)) continue;
      for (const candidate of listItems) {
        if (!candidate.parentId || !parentIds.has(candidate.parentId)) continue;
        if (existingIds.has(candidate.id)) continue;
        if (
          includeCompleted ||
          candidate.status !== 'completed' ||
          activeParentIds.has(candidate.parentId)
        ) {
          existingIds.add(candidate.id);
          extras.push(candidate);
        }
      }
    }
    return extras.length > 0 ? [...baseItems, ...extras] : baseItems;
  } catch {
    return baseItems;
  }
}

/** 新建/移动的 item 是否（大致）属于当前视图；拿不准的场景返回 false，交给后台静默校准 */
function itemBelongsToCurrentView(
  item: TodoItem,
  state: Pick<TodoState, 'filter' | 'activeListId' | 'items' | 'lists'>,
): boolean {
  const { view, showCompleted, search } = state.filter;
  if (search.trim()) return false;
  if (item.parentId && state.items.some((parent) => parent.id === item.parentId)) {
    const parentActive = state.items.some(
      (parent) => parent.id === item.parentId && parent.status !== 'completed',
    );
    return item.status !== 'completed' || showCompleted || parentActive;
  }
  if (item.status === 'completed' && view !== 'completed' && !showCompleted) return false;
  const today = localToday();
  const effectiveListId =
    state.activeListId ?? (state.lists.find((l) => l.isDefault) || state.lists[0])?.id ?? null;
  switch (view) {
    case 'all':
      return effectiveListId !== null && item.todoListId === effectiveListId;
    case 'today':
      // 后端 todo_list_today 口径：pending 含逾期（due_date <= today），
      // completed 仅当天（due_date = today）。此前只认 === today，
      // 导致新建/改期出的逾期项不做乐观插入（要等静默校准才出现）
      if (!item.dueDate) return false;
      return item.status === 'completed' ? item.dueDate === today : item.dueDate <= today;
    case 'upcoming':
      // 必须 pending 且落在未来 7 天窗口内（与 listUpcomingItems(7) 口径一致），
      // 否则 showCompleted 时可能误插已完成项 / 插入窗口之外的条目
      return (
        item.status === 'pending' &&
        Boolean(item.dueDate) &&
        (item.dueDate as string) > today &&
        (item.dueDate as string) <= formatLocalDate(addDays(new Date(), 7))
      );
    case 'overdue':
      return item.status === 'pending' && Boolean(item.dueDate) && (item.dueDate as string) < today;
    case 'matrix':
      return item.status === 'pending';
    case 'completed':
      return item.status === 'completed';
    default:
      return false;
  }
}

/** rootId 及其（多级）子任务的 id 集合，用于级联乐观移除 */
function collectDescendantIds(items: TodoItem[], rootId: string): Set<string> {
  const ids = new Set<string>([rootId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const item of items) {
      if (item.parentId && ids.has(item.parentId) && !ids.has(item.id)) {
        ids.add(item.id);
        changed = true;
      }
    }
  }
  return ids;
}

/** 拖拽只交换参与排序的条目，保留筛选隐藏的任务、已完成项和其他子任务的原位。 */
function reorderSubset(items: TodoItem[], orderedIds: string[]): TodoItem[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const subset = new Set(orderedIds);
  const queue = [...subset].map((id) => byId.get(id)).filter((item): item is TodoItem => !!item);
  let cursor = 0;
  return items.map((item) => (subset.has(item.id) ? queue[cursor++] : item));
}

function loadPersistedSortBy(): TodoSortBy {
  try {
    const raw = localStorage.getItem(SORT_BY_STORAGE_KEY);
    return VALID_SORT_BY.includes(raw as TodoSortBy) ? (raw as TodoSortBy) : 'manual';
  } catch {
    return 'manual';
  }
}

export interface TodoSubmission {
  input: CreateTodoItemInput;
  estimatedPomodoros?: number;
}

export interface TodoInputState {
  title: string;
  /** 用户取消番茄预估后，保留在本条标题中的原始时长。 */
  literalDuration?: string;
  priority: TodoPriority;
  dueDate: string;
  suppressDefaultDue: boolean;
  failed: TodoSubmission[];
  isSubmitting: boolean;
}

type TextEdit = Pick<UpdateTodoItemInput, 'title' | 'description'> & {
  /** 写回命中 TODO_CONFLICT 并发冲突时为 true，保留未保存草稿并阻止后续自动保存静默覆盖 */
  conflict?: boolean;
  /** 触发失败/冲突时的基准版本（updatedAt），用于重开详情面板后继续锚定冲突态 */
  baseUpdatedAt?: string;
};

interface TodoState {
  workspaceView: 'todos' | 'automations';
  // 数据
  lists: TodoList[];
  activeListId: string | null;
  items: TodoItem[];
  selectedItemId: string | null;
  /** 单项和批量软删除可能重叠，清单与桌面日程都要暂时隐藏这些 ID。 */
  pendingDeletions?: ReadonlyMap<string, number>;
  quickAddPreset: { dueDate?: string; requestId: number } | null;
  /** Session-only drafts, scoped by the target list or parent task. */
  inputDrafts: Record<string, TodoInputState>;
  /** A failed blur/unmount save must remain recoverable when the detail is reopened. */
  failedTextEdits: Record<string, TextEdit>;
  discardTextEdit: (id: string, fields?: TextEdit) => void;
  /** 冲突期间同步更新本机暂存草稿（不写宿主、不推进冻结基准版本），避免卸载/切项重开丢字 */
  updateFailedTextEdit: (id: string, patch: Pick<UpdateTodoItemInput, 'title' | 'description'>) => void;
  /** 从后端回读单条权威待办并原地刷新 store.items（冲突提示与显式刷新/重采使用） */
  refreshItem: (itemId: string) => Promise<TodoItem | null>;

  // 逾期未完成数（侧栏角标）
  overdueCount: number;

  // 今日已完成数（当「今天」视图 hide completed 时用于维持「今日任务全部完成」暖空态）
  todayCompletedCount: number;

  // 侧栏计数快照（与后端 todo_counts_snapshot / F9 契约；后端未落地时保持 null）
  counts: TodoCountsSnapshot | null;

  // 回收站
  trashLists: TodoList[];
  trashItems: TodoItem[];
  isLoadingTrash: boolean;
  /** 上次拉取返回了整页数据，可能还有更早的删除记录 */
  trashHasMore: boolean;
  /** 回收站计数（todo_trash_counts；未拉取/后端未落地时为 null） */
  trashCounts: TodoTrashCounts | null;

  /** 统计总览快照（todo_stats_overview；未拉取时为 null） */
  statsOverview: TodoStatsOverview | null;

  // 过滤
  filter: TodoFilterState;
  /** 用户在当前会话是否已显式点击切换过视图/清单（区分冷启动默认收件箱与用户主动点收件箱） */
  hasUserSelectedView?: boolean;

  // 加载状态
  isLoadingLists: boolean;
  isLoadingItems: boolean;
  itemsLoadFailed: boolean;
  itemsRequestVersion: number;
  error: string | null;

  // 列表操作
  setWorkspaceView: (view: 'todos' | 'automations') => void;
  loadLists: () => Promise<void>;
  setActiveList: (listId: string | null) => void;
  createList: (title: string, description?: string) => Promise<TodoList>;
  /**
   * 更新清单。第 4 参为兼容性扩展：{ icon?, color? }，
   * 三态语义与后端一致——undefined 不变、'' 清空、非空字符串设值。
   */
  updateList: (
    id: string,
    title?: string,
    description?: string,
    extra?: { icon?: string; color?: string },
  ) => Promise<void>;
  deleteList: (id: string) => Promise<void>;
  toggleListFavorite: (id: string) => Promise<void>;

  // 待办项操作
  loadItems: (listId: string, includeCompleted?: boolean) => Promise<void>;
  createItem: (input: CreateTodoItemInput) => Promise<TodoItem>;
  /** Returns false after reporting and rolling back a failed write. */
  updateItem: (input: UpdateTodoItemInput) => Promise<boolean>;
  toggleItem: (itemId: string) => Promise<void>;
  deleteItem: (itemId: string, options?: { undoCreation?: boolean }) => Promise<void>;
  reorderItems: (orderedIds: string[]) => Promise<void>;
  /**
   * 子任务拖拽重排（详情面板用）：orderedIds 为某父任务直接子任务的新顺序。
   * 内部拉全清单 id 序列做精确覆盖（后端 todo_reorder_items 契约），
   * 本地乐观重排 + 失败回滚 + 静默校准。
   */
  reorderSubtasks: (parentId: string, orderedIds: string[]) => Promise<void>;
  moveItemToList: (itemId: string, targetListId: string) => Promise<void>;
  reorderLists: (listIds: string[]) => Promise<void>;
  selectItem: (itemId: string | null) => void;
  /**
   * 打开并选中某条待办（通知直达、桌面议程、agent focusItem 共用）：
   * 不在当前视图时切到它所在清单的 all 视图再选中。
   * 'deferred' = 这次加载被别的加载顶掉（如页面刚挂载的 initialize，它会接着聚焦）。
   */
  focusItem: (itemId: string) => Promise<'focused' | 'missing' | 'deferred'>;
  requestQuickAdd: (dueDate?: string) => void;
  clearQuickAddPreset: (requestId: number) => void;

  // 视图查询
  loadTodayItems: () => Promise<void>;
  loadOverdueItems: () => Promise<void>;
  loadUpcomingItems: (days?: number) => Promise<void>;
  loadAllPendingItems: () => Promise<void>;
  loadCompletedItems: () => Promise<void>;
  searchItems: (query: string) => Promise<void>;
  reloadCurrentView: (options?: { background?: boolean }) => Promise<void>;
  /** 详情面板兜底加载某父任务的全部直接子任务（用于矩阵/已完成/搜索等不含子任务的视图） */
  ensureSubtasksLoaded: (parentId: string, todoListId: string) => Promise<void>;

  // 过滤操作
  /** 从今日待办总数进入完整队列。仅在本次读取成功且仍是当前视图时返回 true。 */
  openTodayQueue: () => Promise<boolean>;
  setViewFilter: (view: TodoViewFilter) => void;
  setSearch: (search: string) => void;
  setPriorityFilter: (priority: TodoPriority | null) => void;
  setShowCompleted: (show: boolean) => void;
  setSortBy: (sortBy: TodoSortBy) => void;

  // 逾期角标
  refreshOverdueCount: () => Promise<void>;

  // 侧栏计数快照（失败静默）
  refreshCounts: () => Promise<void>;

  // ========================================================================
  // 批量操作（供 BulkActionBar 切换；单事务后端命令，乐观更新 + 失败回滚）
  // 返回后端结果（含 skippedIds），失败时返回 null 并弹错误通知
  // ========================================================================
  bulkCompleteItems: (itemIds: string[]) => Promise<TodoBatchItemsResult | null>;
  /** dueDate: null/'' 清空到期日（联动清空时间）；dueTime: undefined 保留、'' 清空、'HH:MM' 设值 */
  bulkRescheduleItems: (
    itemIds: string[],
    dueDate?: string | null,
    dueTime?: string | null,
  ) => Promise<TodoBatchItemsResult | null>;
  /** 批量设置优先级（乐观更新 + 定向回滚 + 静默校准，模式同 bulkRescheduleItems） */
  bulkSetPriorityItems: (
    itemIds: string[],
    priority: TodoPriority,
  ) => Promise<TodoBatchItemsResult | null>;
  bulkMoveItems: (itemIds: string[], targetListId: string) => Promise<TodoBatchItemsResult | null>;
  bulkDeleteItems: (itemIds: string[]) => Promise<TodoBatchIdsResult | null>;
  /** 回收站批量恢复（作用于 trashItems） */
  bulkRestoreItems: (itemIds: string[]) => Promise<TodoBatchItemsResult | null>;
  /** 回收站批量彻底删除（作用于 trashItems，不可恢复） */
  bulkPurgeItems: (itemIds: string[]) => Promise<TodoBatchIdsResult | null>;

  /** 回收站计数（失败静默，保留旧值） */
  refreshTrashCounts: () => Promise<void>;
  /** 统计总览（days 默认 30）；成功后写入 statsOverview 并返回，失败返回 null（静默） */
  refreshStatsOverview: (days?: number) => Promise<TodoStatsOverview | null>;

  // 回收站
  loadTrash: () => Promise<void>;
  loadMoreTrash: () => Promise<void>;
  restoreListFromTrash: (listId: string) => Promise<void>;
  restoreItemFromTrash: (itemId: string) => Promise<void>;
  purgeListFromTrash: (listId: string) => Promise<void>;
  purgeItemFromTrash: (itemId: string) => Promise<void>;
  emptyTrash: () => Promise<void>;

  // 初始化
  initialize: (options?: { skipAutoToday?: boolean }) => Promise<void>;
}

export const useTodoStore = create<TodoState>((set, get) => {
  // 并发 initialize 去重（防止 React StrictMode 双挂载/多宿主同时挂载竞态打断今日视图加载）
  let activeInitializePromise: Promise<void> | null = null;

  // 重选同一视图或清单也是较新的选择，不能仅凭筛选值是否变化判断。
  const cancelPendingNavigation = () => {
    pendingFocus = null;
    cancelPendingTodoToday();
  };

  // U03 弱网双击幂等守卫：同 payload 的在途创建/更新复用同一个 Promise，
  // 防止快速双击「添加」/「新建清单」/「保存」在弱网延迟下并发发出重复 IPC 写入。
  const inFlightCreateItems = new Map<string, Promise<TodoItem>>();
  const inFlightCreateLists = new Map<string, Promise<TodoList>>();
  const changeDeletionCount = (ids: Set<string>, delta: 1 | -1) => {
    const pending = new Map(get().pendingDeletions);
    for (const id of ids) {
      const next = (pending.get(id) ?? 0) + delta;
      if (next > 0) pending.set(id, next);
      else pending.delete(id);
    }
    return pending.size ? pending : undefined;
  };
  const inFlightUpdateItems = new Map<string, {
    sig: string;
    input: UpdateTodoItemInput;
    confirmedText?: Pick<TodoItem, 'title' | 'description'>;
    saved?: TodoItem;
    promise: Promise<boolean>;
  }>();
  // 按 item.id 严格串行排队执行带 expectedUpdatedAt 的乐观锁写入，并追踪本端连续成功写入的
  // 版本演进链（ancestors -> current）：仅续接本端已确认的连续版本，绝不跳过任何外部/远端写入。
  const itemOccQueue = new Map<string, Promise<void>>();
  const ownVersionChain = new Map<string, { ancestors: Set<string>; current: string }>();
  const recordOwnVersionTransition = (
    id: string,
    fromVersion: string | undefined,
    toVersion: string | undefined,
  ) => {
    if (!fromVersion || !toVersion) return;
    const existing = ownVersionChain.get(id);
    if (existing && (existing.current === fromVersion || existing.ancestors.has(fromVersion))) {
      existing.ancestors.add(fromVersion);
      existing.current = toVersion;
    } else {
      ownVersionChain.set(id, { ancestors: new Set([fromVersion]), current: toVersion });
    }
  };

  const buildCreateItemSignature = (input: CreateTodoItemInput): string =>
    JSON.stringify({
      todoListId: input.todoListId,
      title: input.title.trim(),
      description: input.description ?? '',
      priority: input.priority ?? 'none',
      dueDate: input.dueDate ?? '',
      dueTime: input.dueTime ?? '',
      reminder: input.reminder ?? '',
      tags: input.tags ? [...input.tags] : [],
      parentId: input.parentId ?? '',
      repeatJson: input.repeatJson ?? '',
    });

  const buildCreateListSignature = (title: string, description?: string): string =>
    JSON.stringify({ title: title.trim(), description: description ?? '' });

  const buildUpdateItemSignature = (input: UpdateTodoItemInput): string =>
    JSON.stringify(input);
  // 静默校准的世代号：两次静默校准并发时，旧响应不得覆盖新响应。
  // 独立于 itemsRequestVersion（那是显式加载的语义，不混用）。
  let silentReloadSeq = 0;

  const beginItemsLoad = (): number => {
    const requestVersion = get().itemsRequestVersion + 1;
    set({ isLoadingItems: true, itemsLoadFailed: false, itemsRequestVersion: requestVersion, error: null });
    return requestVersion;
  };
  const failItemsLoad = (requestVersion: number, cause: unknown): void => {
    if (get().itemsRequestVersion !== requestVersion) return;
    // 切换视图时暂留的上一页不能变成新视图的结果。原地刷新失败则保护打开的详情。
    const error = notifyError(cause);
    set((s) => ({
      ...(!s.selectedItemId ? { items: [] } : {}),
      error,
      itemsLoadFailed: true,
      isLoadingItems: false,
    }));
  };

  // ★ 竞态防护 1：同一条目的快速连续写（如详情面板连续 blur 保存、快速双击勾选）。
  // 每次写操作领取该 item 的最新序号；响应返回时只有仍持有最新序号的操作
  // 才允许应用权威结果 / 执行回滚，旧响应直接丢弃（最终一致由静默校准兜底）。
  // 序号取自全局单调计数器：map 条目被清理后再领取不会回到 1，
  // 否则仍在途的旧响应（恰好也持有序号 1）会被误判为最新而覆盖新请求的乐观状态。
  let itemOpCounter = 0;
  const itemOpSeq = new Map<string, number>();
  const acquireItemOp = (itemId: string): number => {
    const seq = ++itemOpCounter;
    itemOpSeq.set(itemId, seq);
    return seq;
  };
  const isLatestItemOp = (itemId: string, seq: number): boolean => itemOpSeq.get(itemId) === seq;
  const releaseItemOp = (itemId: string, seq: number): void => {
    // 只有最新持有者离场时清理，保持 Map 只含在途条目
    if (itemOpSeq.get(itemId) === seq) itemOpSeq.delete(itemId);
  };

  // ★ 竞态防护 2：写操作在途时不应用静默校准结果——
  // 否则先完成的写触发的整表替换会抹掉后启动写操作的乐观状态。
  // 被推迟的校准在全部写操作结束后补跑一次。
  let pendingWrites = 0;
  let reloadDeferred = false;
  // 记录在途的 updateItem 字段补丁：若并发的显式视图加载（loadItems/loadTodayItems 等）
  // 在写请求落库前读到旧快照，合并在途补丁防止刚保存的描述/属性被旧响应抹掉。
  const applyInFlightPatches = (items: TodoItem[]): TodoItem[] => {
    const pending = get().pendingDeletions;
    if (pending) {
      items = items.filter(item => !pending.has(item.id) && !(item.parentId && pending.has(item.parentId)));
    }
    if (inFlightUpdateItems.size === 0) return items;
    reloadDeferred = true;
    return items.map((item) => {
      const patch = inFlightUpdateItems.get(item.id)?.input;
      return patch ? mergeItemInput(item, patch, { moveReminder: false }) : item;
    });
  };
  const beginWrite = (): void => {
    pendingWrites += 1;
  };
  const endWrite = (): void => {
    pendingWrites = Math.max(0, pendingWrites - 1);
    if (pendingWrites === 0 && reloadDeferred) {
      reloadDeferred = false;
      void silentReloadCurrentView();
    }
  };

  /**
   * 只恢复本次写入影响的条目。已移除的补回原位，其余位置使用当前顺序，
   * 避免旧快照撤销同时成功的拖拽排序。
   */
  const restoreItemsSnapshot = (
    snapshot: Pick<TodoState, 'items' | 'itemsRequestVersion'>,
    affectedIds: Set<string>,
  ): void => {
    set((s) => {
      // 旧快照只属于发起写入的视图，切换清单、搜索或重新加载后交由新查询决定归属。
      if (s.itemsRequestVersion !== snapshot.itemsRequestVersion) return s;
      const originals = new Map(snapshot.items.filter((item) => affectedIds.has(item.id))
        .map((item) => [item.id, item]));
      const currentIds = new Set(s.items.map((item) => item.id));
      const current = s.items.map((item) => originals.get(item.id) ?? item);
      const restored: TodoItem[] = [];
      let cursor = 0;
      for (const item of snapshot.items) {
        if (currentIds.has(item.id)) {
          restored.push(current[cursor++]);
        } else if (affectedIds.has(item.id)) {
          restored.push(item);
        }
      }
      return { items: restored.concat(current.slice(cursor)) };
    });
  };

  /**
   * 重排失败只还原本次拖拽涉及的顺序，保留并发增删和编辑。
   */
  const restoreItemsOrder = (
    snapshot: Pick<TodoState, 'items' | 'itemsRequestVersion'>,
    orderedIds: string[],
  ): void => {
    const current = get();
    if (current.itemsRequestVersion !== snapshot.itemsRequestVersion) return;
    if (reorderSubset(current.items, orderedIds).some((item, index) => item !== current.items[index])) {
      // 已有更新的拖拽，旧请求失败不能覆盖新顺序。全部写入收敛后重新校准。
      reloadDeferred = true;
      return;
    }
    const subset = new Set(orderedIds);
    const previousOrder = snapshot.items.filter((item) => subset.has(item.id)).map((item) => item.id);
    set((s) => ({ items: reorderSubset(s.items, previousOrder) }));
  };

  // The reorder endpoint needs the exact list membership. Keep the read and
  // reorder together relative to additions, even if the detail view was closed.
  const listWrites = new Map<string, Promise<unknown>>();
  function writeList<T>(listId: string, write: () => Promise<T>): Promise<T> {
    const previous = listWrites.get(listId);
    const next = previous ? previous.then(write, write) : write();
    listWrites.set(listId, next);
    const release = () => {
      if (listWrites.get(listId) === next) listWrites.delete(listId);
    };
    void next.then(release, release);
    return next;
  }

  /**
   * 子集精确覆盖重排：后端 todo_reorder_items 要求 id 列表精确等于清单内
   * 全部未删除条目。先拉全量序列（含已完成/子任务），把 orderedIds 子集
   * 按新顺序嵌回其原有位置（其余条目位置不动）后整体提交。
   * orderedIds 中已不存在于清单的 id（并发删除）自动剔除。
   *
   * 注意：todo_list_items(includeCompleted=true) 返回的是「按状态分组
   * （pending→completed→cancelled）再按 sort_order」的展示序，直接按返回
   * 顺序提交会把已完成项的 sort_order 全部重写到清单末尾——之后取消完成时
   * 条目会跳到末位。这里按 sortOrder（同序按 createdAt，与后端排序键一致）
   * 重建真实的 sort_order 序列后再嵌入子集。
   */
  const reorderSubsetExact = async (listId: string, orderedIds: string[]): Promise<void> => {
    const fullItems = await api.listTodoItems(listId, true);
    fullItems.sort((a, b) =>
      a.sortOrder !== b.sortOrder
        ? a.sortOrder - b.sortOrder
        : a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0,
    );
    const subset = new Set(orderedIds);
    if (!fullItems.some((item) => subset.has(item.id))) return;
    const nextIds = reorderSubset(fullItems, orderedIds).map((item) => item.id);
    await api.reorderTodoItems(listId, nextIds);
  };

  // 计数快照刷新节流：写操作密集时合并为一次后端查询
  let countsRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  const COUNTS_REFRESH_DEBOUNCE_MS = 300;
  const scheduleCountsRefresh = (): void => {
    if (countsRefreshTimer !== null) clearTimeout(countsRefreshTimer);
    countsRefreshTimer = setTimeout(() => {
      countsRefreshTimer = null;
      void get().refreshCounts();
      // 软删除/恢复/撤销等路径统一经此防抖口刷新回收站徽标，
      // 避免单条 deleteItem/deleteList 后侧栏计数陈旧
      void get().refreshTrashCounts();
    }, COUNTS_REFRESH_DEBOUNCE_MS);
  };

  /**
   * 静默校准当前视图：后台重新拉取当前视图数据，成功后整体替换 items，
   * 但不清空旧列表、不置 isLoadingItems（写路径乐观更新后的最终一致性兜底）。
   * 若期间有显式加载启动（版本变化）或有更新的静默校准启动（世代号变化），
   * 丢弃本次静默结果。只有校准成功时才取代仍未返回的更早查询。
   */
  const silentReloadCurrentView = async (): Promise<void> => {
    const state = get();
    void state.refreshOverdueCount();

    const requestVersion = state.itemsRequestVersion;
    const seq = ++silentReloadSeq;

    try {
      let items: TodoItem[] | null = null;
      if (state.filter.search.trim()) {
        items = await api.searchTodoItems(state.filter.search);
      } else {
        switch (state.filter.view) {
          case 'today':
            items = await appendSubtasksOfParents(
              await api.listTodayItems(state.filter.showCompleted),
              state.filter.showCompleted,
            );
            break;
          case 'overdue':
            items = await appendSubtasksOfParents(
              await api.listOverdueItems(state.filter.showCompleted),
              state.filter.showCompleted,
            );
            break;
          case 'upcoming':
            items = await appendSubtasksOfParents(
              await api.listUpcomingItems(7, state.filter.showCompleted),
              state.filter.showCompleted,
            );
            break;
          case 'matrix':
            items = (await api.listAllPendingItems()).filter((item) => !item.parentId);
            break;
          case 'completed':
            items = (await api.listCompletedItems(state.activeListId ?? undefined)).filter(
              (item) => !item.parentId,
            );
            break;
          case 'all':
          default: {
            const listId =
              state.activeListId ??
              (state.lists.find((l) => l.isDefault) || state.lists[0])?.id ??
              null;
            if (listId) {
              items = await fetchListItemsRetainingActiveSubtasks(
                listId,
                state.filter.showCompleted,
              );
            }
            break;
          }
        }
      }
      if (!Array.isArray(items)) return;
      if (get().itemsRequestVersion !== requestVersion) return;
      if (seq !== silentReloadSeq) return; // 已有更新的静默校准在途/完成，丢弃旧响应
      if (pendingWrites > 0) {
        // 有写操作在途：整表替换会抹掉其乐观状态，推迟到全部写结束后补跑
        reloadDeferred = true;
        return;
      }
      const selectedItemId = get().selectedItemId;
      const isTodayView = state.filter.view === 'today';
      const activeListId =
        state.filter.view === 'all'
          ? state.activeListId ??
            (state.lists.find((l) => l.isDefault) || state.lists[0])?.id ??
            null
          : null;
      set((s) => ({
        items,
        itemsLoadFailed: false,
        // 详情可在列表刷新时继续改期。写后新快照已到，不能再让写前的旧结果或错误覆盖它。
        ...(s.isLoadingItems ? { isLoadingItems: false, itemsRequestVersion: requestVersion + 1 } : {}),
        ...(!state.filter.search.trim()
          ? reconcileCountsPatch(s, state.filter.view, activeListId, items)
          : {}),
        ...(isTodayView && state.filter.showCompleted
          ? {
              todayCompletedCount: items.filter(
                (item) => !item.parentId && item.status === 'completed',
              ).length,
            }
          : {}),
        selectedItemId: selectedItemId && items.some((item) => item.id === selectedItemId)
          ? selectedItemId
          : null,
      }));
      if (isTodayView && !state.filter.showCompleted && countTopLevelPending(items) === 0) {
        void syncTodayCompletedFromOverview();
      }
      scheduleCountsRefresh();
    } catch {
      // 静默校准失败不打扰用户（乐观状态已经可用，下次显式刷新会纠正）
    }
  };

  // 宿主可能已经提交但丢失回执。保留错误反馈和定向回滚，并在同批写入
  // 收敛后从当前视图读一次权威日程，避免旧提醒或已删除的任务一直留在本地。
  const finishScheduleWrite = (): void => {
    reloadDeferred = true;
    endWrite();
    scheduleCountsRefresh();
    pokeReminderScheduler();
  };

  const syncTodayCompletedFromOverview = async (): Promise<void> => {
    try {
      const overview = await api.getTodoStatsOverview(1);
      if (typeof overview?.completedToday === 'number' && Number.isFinite(overview.completedToday)) {
        set({ todayCompletedCount: overview.completedToday });
      }
    } catch {
      // 统计接口不可用或失败时静默保留本地乐观计数
    }
  };

  return {
  workspaceView: 'todos',
  lists: [],
  activeListId: null,
  items: [],
  selectedItemId: null,
  quickAddPreset: null,
  inputDrafts: {},
  failedTextEdits: {},
  discardTextEdit: (id, fields) => set((s) => {
    if (!s.failedTextEdits[id]) return s;
    const failedTextEdits = { ...s.failedTextEdits };
    const remaining = { ...failedTextEdits[id] };
    if (!fields || fields.title !== undefined) delete remaining.title;
    if (!fields || fields.description !== undefined) delete remaining.description;
    if (remaining.title === undefined && remaining.description === undefined) delete failedTextEdits[id];
    else failedTextEdits[id] = remaining;
    return { failedTextEdits };
  }),
  updateFailedTextEdit: (id, patch) => set((s) => {
    const current = s.failedTextEdits[id];
    if (!current) return s;
    return {
      failedTextEdits: {
        ...s.failedTextEdits,
        [id]: {
          ...current,
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...(patch.description !== undefined ? { description: patch.description } : {}),
        },
      },
    };
  }),
  refreshItem: async (itemId) => {
    try {
      const latest = await api.getTodoItem(itemId);
      if (!latest) return null;
      const chain = ownVersionChain.get(latest.id);
      if (chain && chain.current !== latest.updatedAt) {
        ownVersionChain.delete(latest.id);
      }
      set((s) => ({
        items: s.items.some((i) => i.id === latest.id)
          ? s.items.map((i) => (i.id === latest.id ? latest : i))
          : s.items,
      }));
      return latest;
    } catch {
      return null;
    }
  },

  overdueCount: 0,
  todayCompletedCount: 0,
  counts: null,

  trashLists: [],
  trashItems: [],
  isLoadingTrash: false,
  trashHasMore: false,
  trashCounts: null,

  statsOverview: null,

  filter: {
    view: 'all',
    search: '',
    priorityFilter: null,
    showCompleted: false,
    sortBy: loadPersistedSortBy(),
  },
  hasUserSelectedView: false,

  isLoadingLists: false,
  isLoadingItems: false,
  itemsLoadFailed: false,
  itemsRequestVersion: 0,
  error: null,

  setWorkspaceView: (workspaceView) => {
    cancelPendingTodoToday();
    if (workspaceView !== 'todos') pendingFocus = null;
    set({ workspaceView, selectedItemId: null });
  },

  // ========================================================================
  // 列表操作
  // ========================================================================

  loadLists: async () => {
    set({ isLoadingLists: true, error: null });
    try {
      const lists = await api.listTodoLists();
      set({ lists, isLoadingLists: false });
    } catch (e) {
      set({ error: notifyError(e), isLoadingLists: false });
    }
  },

  setActiveList: (listId) => {
    cancelPendingNavigation();
    set((s) => ({
      activeListId: listId,
      hasUserSelectedView: listId !== null || s.hasUserSelectedView,
      selectedItemId: null,
      items: [],
      itemsLoadFailed: false,
      isLoadingItems: false,
      itemsRequestVersion: s.itemsRequestVersion + 1,
    }));
    if (get().filter.view === 'all' && listId) {
      void get().reloadCurrentView();
    }
  },

  createList: async (title, description) => {
    const sig = buildCreateListSignature(title, description);
    const existing = inFlightCreateLists.get(sig);
    if (existing) {
      return existing;
    }
    const promise = (async () => {
      try {
        const list = await api.createTodoList({ title, description });
        set((s) => (s.lists.some((l) => l.id === list.id) ? s : { lists: [...s.lists, list] }));
        return list;
      } catch (e) {
        set({ error: notifyError(e) });
        throw e;
      } finally {
        if (inFlightCreateLists.get(sig) === promise) {
          inFlightCreateLists.delete(sig);
        }
      }
    })();
    inFlightCreateLists.set(sig, promise);
    return promise;
  },

  updateList: async (id, title, description, extra) => {
    try {
      const updated = await api.updateTodoList({
        id,
        title,
        description,
        icon: extra?.icon,
        color: extra?.color,
      });
      set((s) => ({
        lists: s.lists.map((l) => (l.id === id ? updated : l)),
      }));
    } catch (e) {
      set({ error: notifyError(e) });
    }
  },

  // 删除清单：软删除 + 撤销 toast；当前清单被删时回退到默认/首个清单
  deleteList: async (id) => {
    const deleted = get().lists.find((l) => l.id === id);
    try {
      await api.deleteTodoList(id);
      const wasOpen = get().activeListId === id && get().filter.view === 'all' && !get().filter.search.trim();
      set((s) => {
        const lists = s.lists.filter((l) => l.id !== id);
        // 智能视图和搜索结果跨清单，只移除被级联删除的任务。
        const items = s.items.filter((item) => item.todoListId !== id);
        return {
          lists,
          activeListId: s.activeListId === id ? null : s.activeListId,
          items,
          selectedItemId: items.some((item) => item.id === s.selectedItemId) ? s.selectedItemId : null,
        };
      });
      // 回退选中：优先默认清单，其次第一个
      if (get().activeListId === null && get().filter.view === 'all') {
        const lists = get().lists;
        const fallback = lists.find((l) => l.isDefault) || lists[0];
        if (fallback) get().setActiveList(fallback.id);
      }
      // 仅在删除导致自动回退，且用户此后未切换视图或打开任务时，撤销才返回原清单。
      const fallbackVersion = wasOpen ? get().itemsRequestVersion : null;
      // 级联软删除会改变逾期角标与各类计数
      void get().refreshOverdueCount();
      scheduleCountsRefresh();
      showGlobalNotification(
        'success',
        i18n.t('todo:notifications.listDeleted', { title: deleted?.title ?? '' }),
        undefined,
        {
          action: {
            label: i18n.t('todo:notifications.undo'),
            onClick: () => {
              void (async () => {
                try {
                  const restored = await api.restoreTodoList(id);
                  set((s) => ({
                    lists: s.lists.some((l) => l.id === id) ? s.lists : [...s.lists, restored],
                    trashLists: s.trashLists.filter((l) => l.id !== id),
                  }));
                  await get().loadLists();
                  const current = get();
                  if (current.itemsRequestVersion === fallbackVersion && !current.selectedItemId &&
                      current.workspaceView === 'todos') {
                    current.setActiveList(restored.id);
                  } else {
                    await silentReloadCurrentView();
                  }
                  scheduleCountsRefresh();
                  pokeReminderScheduler();
                } catch (e) {
                  notifyError(e);
                }
              })();
            },
          },
        },
      );
    } catch (e) {
      set({ error: notifyError(e) });
    }
  },

  toggleListFavorite: async (id) => {
    try {
      const updated = await api.toggleTodoListFavorite(id);
      set((s) => ({
        lists: s.lists.map((l) => (l.id === id ? updated : l)),
      }));
    } catch (e) {
      set({ error: notifyError(e) });
    }
  },

  // ========================================================================
  // 待办项操作
  // ========================================================================

  loadItems: async (listId, includeCompleted = false) => {
    const requestVersion = beginItemsLoad();
    try {
      const rawItems = await fetchListItemsRetainingActiveSubtasks(listId, includeCompleted);
      if (get().itemsRequestVersion !== requestVersion) return;
      const items = applyInFlightPatches(Array.isArray(rawItems) ? rawItems : []);
      const selectedItemId = get().selectedItemId;
      set((s) => ({
        items,
        ...reconcileCountsPatch(s, 'all', listId, items),
        isLoadingItems: false,
        selectedItemId: selectedItemId && items.some((item) => item.id === selectedItemId)
          ? selectedItemId
          : null,
      }));
    } catch (e) {
      failItemsLoad(requestVersion, e);
    }
  },

  // ★ 乐观写路径：用后端返回值就地追加，不再 await 整表 reload（消除新建闪烁）；
  // 视图归属拿不准/排序需要校准时由后台静默 reload 兜底
  createItem: async (input) => {
    const sig = buildCreateItemSignature(input);
    const existing = inFlightCreateItems.get(sig);
    if (existing) {
      return existing;
    }
    if (input.reminder) requestReminderNotificationPermission();
    const promise = (async () => {
      try {
        const item = await writeList(input.todoListId, () => api.createTodoItem(input));
        if (itemBelongsToCurrentView(item, get())) {
          set((s) => (s.items.some((i) => i.id === item.id) ? s : { items: [...s.items, item] }));
        }
        void silentReloadCurrentView();
        scheduleCountsRefresh();
        pokeReminderScheduler();
        return item;
      } catch (e) {
        set({ error: notifyError(e) });
        throw e;
      } finally {
        if (inFlightCreateItems.get(sig) === promise) {
          inFlightCreateItems.delete(sig);
        }
      }
    })();
    inFlightCreateItems.set(sig, promise);
    return promise;
  },

  // ★ 乐观更新：先本地合并输入字段，成功后用后端完整 item 就地替换，失败回滚；
  // 不再整表 reload（修复详情 blur 保存时列表闪烁）。若更新后不再属于当前视图
  // （如改到期日移出「今天」），由后台静默 reload 校准，不清空列表
  updateItem: async (input) => {
    if (input.reminder) requestReminderNotificationPermission();
    // 定向快照：只记录本条 item 的修改前状态。失败时定向回滚该条，
    // 不做全表快照回滚——否则会覆盖并发请求对其他条目的成功结果
    const prevItem = get().items.find((i) => i.id === input.id);
    // 合并同条目的在途补丁（如先改 dueDate 再改 dueTime），保证并发部分保存以完整原子载荷提交，
    // 避免后发请求覆盖或回滚尚未落库的先发字段。
    const existingUpdate = inFlightUpdateItems.get(input.id);
    const existingPatch = existingUpdate?.input;
    const effectiveInput: UpdateTodoItemInput = existingPatch
      ? { ...existingPatch, ...input }
      : { ...input };
    const mergedExpectedUpdatedAt = input.expectedUpdatedAt ?? existingPatch?.expectedUpdatedAt;
    if (mergedExpectedUpdatedAt !== undefined) {
      effectiveInput.expectedUpdatedAt = mergedExpectedUpdatedAt;
    }
    if (input.dueDate !== undefined && !input.dueDate.trim() && input.dueTime === undefined) {
      effectiveInput.dueTime = '';
    }
    // 仅编辑时间（dueTime）时，若未显式改日期则保留原 dueDate（含逾期日期），仅在无日期且设非空时间时默认今天
    if (effectiveInput.dueTime !== undefined && effectiveInput.dueDate === undefined) {
      const existingDate = prevItem?.dueDate?.trim();
      if (existingDate) {
        effectiveInput.dueDate = existingDate;
      } else if (effectiveInput.dueTime.trim()) {
        effectiveInput.dueDate = localToday();
      }
    }
    // 在途提醒或跨夏令时改期时显式提交新时刻，其余改期仍让宿主随动。
    if (prevItem && (prevItem.reminder || existingPatch?.reminder) && input.reminder === undefined &&
        (input.dueDate !== undefined || input.dueTime !== undefined)) {
      const next = mergeItemInput(prevItem, input, { moveReminder: true });
      if (existingPatch?.reminder || (prevItem.reminder !== next.reminder &&
          wallClockReminderOffset(prevItem) !== wallClockReminderOffset(next))) {
        effectiveInput.reminder = next.reminder ?? '';
      }
    }
    const updateSig = buildUpdateItemSignature(effectiveInput);
    if (existingUpdate && existingUpdate.sig === updateSig) {
      return existingUpdate.promise;
    }
    // 同一批交错写共享已确认的文本。第二次写的 prevItem 可能已经含有第一次尚未保存的标题。
    const confirmedText = existingUpdate?.confirmedText ?? (prevItem
      ? { title: prevItem.title, description: prevItem.description }
      : undefined);
    // 领取本条目的最新写序号：同一条目快速连续保存时，
    // 旧请求的迟到响应（成功或失败）都不得覆盖新请求的乐观状态
    const opSeq = acquireItemOp(effectiveInput.id);
    if (prevItem) {
      set((s) => ({
        items: s.items.map((i) => (i.id === effectiveInput.id ? mergeItemInput(i, effectiveInput, { moveReminder: false }) : i)),
        error: null,
      }));
    }
    beginWrite();
    const entry: {
      sig: string;
      input: UpdateTodoItemInput;
      confirmedText?: Pick<TodoItem, 'title' | 'description'>;
      saved?: TodoItem;
      promise: Promise<boolean>;
    } = {
      sig: updateSig,
      input: effectiveInput,
      confirmedText,
      promise: Promise.resolve(false),
    };
    const prevOccQueue = effectiveInput.expectedUpdatedAt
      ? itemOccQueue.get(effectiveInput.id)
      : undefined;
    let releaseOccQueue: (() => void) | null = null;
    let occTailPromise: Promise<void> | undefined;
    if (effectiveInput.expectedUpdatedAt) {
      occTailPromise = new Promise<void>((resolve) => {
        releaseOccQueue = resolve;
      });
      itemOccQueue.set(effectiveInput.id, occTailPromise);
    }
    const runUpdate = (async () => {
      // 单纯文本保存失败时保持编辑器和重试草稿，避免一次无关的回读让编辑器消失。
      let reconcile = effectiveInput.dueDate !== undefined || effectiveInput.dueTime !== undefined ||
        effectiveInput.reminder !== undefined || effectiveInput.repeatJson !== undefined || effectiveInput.status !== undefined;
      try {
        // 按 item.id 严格串行排队执行带 expectedUpdatedAt 的写入：
        // 连续 3+ 笔同时在途（如标题→正文→优先级→时间）依次落库并自动续接本端最近确认版本，
        // 彻底消除误报冲突与乱序旧写回滚；真实外部更新因不在 ownVersionChain 中仍必触发 TODO_CONFLICT。
        if (prevOccQueue) {
          await prevOccQueue;
        }
        const chain = ownVersionChain.get(effectiveInput.id);
        const resolvedExpectedUpdatedAt =
          effectiveInput.expectedUpdatedAt &&
          chain &&
          chain.ancestors.has(effectiveInput.expectedUpdatedAt)
            ? chain.current
            : effectiveInput.expectedUpdatedAt;
        const requestInput: UpdateTodoItemInput =
          resolvedExpectedUpdatedAt !== undefined
            ? { ...effectiveInput, expectedUpdatedAt: resolvedExpectedUpdatedAt }
            : effectiveInput;
        const updated = await api.updateTodoItem(requestInput);
        reconcile = true;
        entry.saved = updated;
        recordOwnVersionTransition(effectiveInput.id, resolvedExpectedUpdatedAt, updated.updatedAt);
        const pending = inFlightUpdateItems.get(input.id);
        if (confirmedText) {
          if (effectiveInput.title !== undefined) confirmedText.title = updated.title;
          if (effectiveInput.description !== undefined) confirmedText.description = updated.description;
        }
        if (pending?.promise === runUpdate &&
            (effectiveInput.title !== undefined || effectiveInput.description !== undefined)) {
          get().discardTextEdit(input.id, effectiveInput);
        }
        if (isLatestItemOp(effectiveInput.id, opSeq)) {
          set((s) => {
            if (!s.items.some((i) => i.id === updated.id)) return s;
            const { view, showCompleted } = s.filter;
            const isSubtaskOfActiveParent = Boolean(
              updated.parentId &&
                s.items.some(
                  (candidate) => candidate.id === updated.parentId && candidate.status !== 'completed',
                ),
            );
            const stillVisible =
              view === 'completed'
                ? updated.status === 'completed'
                : updated.status !== 'completed' || showCompleted || isSubtaskOfActiveParent;
            return {
              items: stillVisible
                ? s.items.map((i) => (i.id === updated.id ? updated : i))
                : s.items.filter((i) => i.id !== updated.id),
              selectedItemId:
                !stillVisible && s.selectedItemId === updated.id ? null : s.selectedItemId,
            };
          });
        }
        return true;
      } catch (e) {
        const conflict = isTodoConflictError(e);
        if (conflict) {
          ownVersionChain.delete(effectiveInput.id);
        }
        const isLatest = isLatestItemOp(effectiveInput.id, opSeq);
        if (!isLatest) {
          // 已被同条目的后发写入接管（如乱序晚归旧写）：不弹误导性错误 toast，也不覆盖更新态
          return false;
        }
        const title = effectiveInput.title !== confirmedText?.title ? effectiveInput.title : undefined;
        const description = !confirmedText || effectiveInput.description !== (confirmedText.description ?? '')
          ? effectiveInput.description
          : undefined;
        const retainedTitle = conflict && effectiveInput.title !== undefined ? effectiveInput.title : title;
        const retainedDescription =
          conflict && effectiveInput.description !== undefined ? effectiveInput.description : description;
        const keepText = inFlightUpdateItems.get(input.id)?.promise === runUpdate &&
          (retainedTitle !== undefined || retainedDescription !== undefined);
        set((s) => ({
          ...(keepText ? {
            failedTextEdits: {
              ...s.failedTextEdits,
              [input.id]: {
                ...s.failedTextEdits[input.id],
                ...(retainedTitle !== undefined ? { title: retainedTitle } : {}),
                ...(retainedDescription !== undefined ? { description: retainedDescription } : {}),
                ...(conflict ? { conflict: true } : {}),
                ...(effectiveInput.expectedUpdatedAt ? { baseUpdatedAt: effectiveInput.expectedUpdatedAt } : {}),
              },
            },
          } : {}),
          // item 已被其他并发操作移除时不强行塞回
          items: prevItem
            ? s.items.map((i) => (i.id === effectiveInput.id ? { ...prevItem, ...confirmedText } : i))
            : s.items,
          error: notifyError(e),
        }));
        if (conflict) {
          void get().refreshItem(effectiveInput.id);
        }
        return false;
      } finally {
        if (occTailPromise && itemOccQueue.get(effectiveInput.id) === occTailPromise) {
          itemOccQueue.delete(effectiveInput.id);
        }
        releaseOccQueue?.();
        // 即使 toggle 已接管条目的写序号，保存结束也必须释放自己的字段补丁。
        if (inFlightUpdateItems.get(effectiveInput.id)?.promise === runUpdate) {
          inFlightUpdateItems.delete(effectiveInput.id);
        }
        releaseItemOp(effectiveInput.id, opSeq);
        if (reconcile) finishScheduleWrite();
        else endWrite();
      }
    })();
    entry.promise = runUpdate;
    inFlightUpdateItems.set(effectiveInput.id, entry);
    return runUpdate;
  },

  // ★ I6 修复：乐观勾选——立即翻转本地状态，成功后用后端返回值就地替换，
  // 失败定向回滚；不再整表 reload，消除勾选时的列表闪烁与延迟
  toggleItem: async (itemId) => {
    const target = get().items.find((i) => i.id === itemId);
    if (!target) {
      // ★ 审查轮修复（review-todo-list.md §2）：完成动画延迟提交期间切视图/
      // 整表替换后条目已不在当前 items——此前静默 no-op 直接丢操作。
      // 延迟提交只可能是完成，不能因为别处已完成而翻回未完成。
      // 仍领取写序号：让同条目在途的旧响应（若有）失效，避免迟到覆盖。
      const opSeq = acquireItemOp(itemId);
      beginWrite();
      try {
        await api.batchCompleteTodoItems([itemId]);
      } catch (e) {
        set({ error: notifyError(e) });
      } finally {
        releaseItemOp(itemId, opSeq);
        finishScheduleWrite();
      }
      return;
    }

    const completing = target.status !== 'completed';
    const precedingEdit = inFlightUpdateItems.get(itemId);
    const remainingChildren = completing && !target.parentId
      ? get().items.filter((item) => item.parentId === itemId && item.status === 'pending').length
      : 0;
    const affectsTodayCompleted =
      !target.parentId &&
      (get().filter.view === 'today' || (Boolean(target.dueDate) && (target.dueDate as string) <= localToday()));
    // 与 updateItem 共用同一条目写序号：快速连翻/翻转+保存交错时旧响应不覆盖新状态
    const opSeq = acquireItemOp(itemId);
    set((s) => ({
      items: s.items.map((i) =>
        i.id === itemId
          ? {
              ...i,
              status: completing ? 'completed' : 'pending',
              // 乐观翻转时同步 completedAt（后端返回值随后覆盖为权威值）
              completedAt: completing ? new Date().toISOString() : undefined,
            }
          : i
      ),
      ...(affectsTodayCompleted
        ? { todayCompletedCount: Math.max(0, s.todayCompletedCount + (completing ? 1 : -1)) }
        : {}),
      error: null,
    }));

    beginWrite();
    try {
      const updated = await api.toggleTodoItem(itemId, target.updatedAt).catch(async error => {
        // 勾选触发的 blur 可能刚刚写入同一条目。只允许沿用自己收到的那一版，
        // 不能用回读的任意新版本再次翻转其他窗口已经完成的任务。
        if (precedingEdit && error instanceof api.TodoApiError && error.code === 'conflict' &&
            await precedingEdit.promise && isLatestItemOp(itemId, opSeq) &&
            precedingEdit.saved?.status === target.status && precedingEdit.saved.updatedAt) {
          return api.toggleTodoItem(itemId, precedingEdit.saved.updatedAt);
        }
        throw error;
      });
      if (isLatestItemOp(itemId, opSeq)) {
        if (completing && !updated.parentId && updated.status === 'completed' && updated.updatedAt) {
          // 只撤销本次已落库的状态变更。重复任务重开当期，保留已有后继任务。
          const message = remainingChildren
            ? i18n.t('todo:notifications.completedWithChildren', { title: updated.title, count: remainingChildren })
            : i18n.t('todo:notifications.itemCompleted', { title: updated.title });
          showGlobalNotification('success', message, undefined, {
            action: {
              label: i18n.t(updated.repeatJson ? 'todo:notifications.reopenOccurrence' : 'todo:notifications.undo'),
              onClick: () => get().updateItem({
                id: updated.id,
                status: target.status,
                expectedUpdatedAt: updated.updatedAt,
              }),
            },
          });
        }
        set((s) => {
          const { view, showCompleted } = s.filter;
          // 勾选后是否仍属于当前视图（completed 视图只留已完成；其他视图按 showCompleted；
          // 但隶属未完成父任务的已完成子任务需留在 items 中，保证详情页可见可撤且父行进度为 1/2 而非 0/1）
          const isSubtaskOfActiveParent = Boolean(
            updated.parentId &&
              s.items.some((candidate) => candidate.id === updated.parentId && candidate.status !== 'completed'),
          );
          const stillVisible =
            view === 'completed'
              ? updated.status === 'completed'
              : updated.status !== 'completed' || showCompleted || isSubtaskOfActiveParent;
          return {
            items: stillVisible
              ? s.items.map((i) => (i.id === itemId ? updated : i))
              : s.items.filter((i) => i.id !== itemId),
            selectedItemId:
              !stillVisible && s.selectedItemId === itemId ? null : s.selectedItemId,
          };
        });
      }
    } catch (e) {
      // 定向回滚：只还原本条 item（已被并发操作移除、或已有更新写在途时不塞回）
      set((s) => ({
        items: isLatestItemOp(itemId, opSeq)
          ? s.items.map((i) => (i.id === itemId ? target : i))
          : s.items,
        ...(affectsTodayCompleted && isLatestItemOp(itemId, opSeq)
          ? { todayCompletedCount: Math.max(0, s.todayCompletedCount + (completing ? -1 : 1)) }
          : {}),
        error: notifyError(e),
      }));
    } finally {
      releaseItemOp(itemId, opSeq);
      finishScheduleWrite();
    }
  },

  // 删除待办：乐观移除（含本地可见的子任务级联）+ 撤销 toast（软删除，可恢复）。
  // 不再删除后整表 reload——后台静默校准即可，避免列表二次闪烁
  deleteItem: async (itemId, options) => {
    const snapshot = get();
    const prevItems = snapshot.items;
    const target = prevItems.find((i) => i.id === itemId);
    const removedIds = collectDescendantIds(prevItems, itemId);
    if (pendingFocus && removedIds.has(pendingFocus.itemId)) pendingFocus = null;
    set((s) => ({
      pendingDeletions: changeDeletionCount(removedIds, 1),
      items: s.items.filter((i) => !removedIds.has(i.id)),
      selectedItemId:
        s.selectedItemId && removedIds.has(s.selectedItemId) ? null : s.selectedItemId,
    }));
    beginWrite();
    try {
      await api.deleteTodoItem(itemId);
      // 快速添加的撤销在输入栏原位反馈，勿再弹出「撤销删除」。
      if (!options?.undoCreation) showGlobalNotification(
        'success',
        i18n.t('todo:notifications.itemDeleted', { title: target?.title ?? '' }),
        undefined,
        {
          action: {
            label: i18n.t('todo:notifications.undo'),
            onClick: () => {
              void (async () => {
                try {
                  await api.restoreTodoItem(itemId);
                  set((s) => ({ trashItems: s.trashItems.filter((item) => item.id !== itemId) }));
                  await silentReloadCurrentView();
                  scheduleCountsRefresh();
                  pokeReminderScheduler();
                } catch (e) {
                  notifyError(e);
                }
              })();
            },
          },
        },
      );
    } catch (e) {
      // 定向回滚：只把被乐观移除的条目按原相对顺序插回，
      // 已被并发操作更新/新增的其他条目保持现状
      restoreItemsSnapshot(snapshot, removedIds);
      set({ error: notifyError(e) });
      if (options?.undoCreation) throw e;
    } finally {
      set({ pendingDeletions: changeDeletionCount(removedIds, -1) });
      finishScheduleWrite();
    }
  },

  // 拖拽排序：乐观重排本地顺序，失败回滚（仅 'all' 视图的手动排序）。
  // ★ 修复：后端 todo_reorder_items 要求 id 列表精确覆盖清单内全部未删除条目
  // （含子任务与已完成项），而 UI 只传可见顶层子集——此前只要清单里存在
  // 子任务/隐藏的已完成项，拖拽排序必然被后端拒绝回滚。
  // 现在先拉全量 id 序列，把子集的新顺序嵌回原位置后做精确覆盖提交。
  reorderItems: async (orderedIds) => {
    const snapshot = get();
    const listId = snapshot.activeListId;
    if (!listId) return;
    set({ items: reorderSubset(snapshot.items, orderedIds) });
    beginWrite();
    try {
      await writeList(listId, () => reorderSubsetExact(listId, orderedIds));
    } catch (e) {
      // 只回滚顺序：整表 set(prevItems) 会连带覆盖并发写的乐观状态、
      // 丢掉快照后新建的条目
      restoreItemsOrder(snapshot, orderedIds);
      set({ error: notifyError(e) });
    } finally {
      endWrite();
    }
  },

  // 子任务拖拽重排：orderedIds 为某父任务直接子任务的新顺序；
  // 其余条目（顶层/其他父的子任务/已完成项）位置不变
  reorderSubtasks: async (parentId, orderedIds) => {
    const snapshot = get();
    const parent =
      snapshot.items.find((i) => i.id === parentId) ?? (await api.getTodoItem(parentId));
    if (!parent) return;
    const listId = parent.todoListId;

    // 乐观重排：本地可见的这些子任务按新顺序占据原有位置
    if (get().itemsRequestVersion === snapshot.itemsRequestVersion) {
      set((s) => ({ items: reorderSubset(s.items, orderedIds) }));
    }
    beginWrite();
    try {
      await writeList(listId, () => reorderSubsetExact(listId, orderedIds));
      void silentReloadCurrentView();
    } catch (e) {
      // 重排只动顺序，回滚也只还原顺序（不回退条目内容，
      // 避免覆盖并发 update/toggle 的乐观状态）
      restoreItemsOrder(snapshot, orderedIds);
      set({ error: notifyError(e) });
    } finally {
      endWrite();
    }
  },

  // 移动到其他清单：乐观更新本地 todoListId（'all' 视图移出当前清单则本地移除），
  // 成功后用后端返回 item 替换，失败定向回滚。
  // ★ 修复：后端移动的是整棵子树——本地级联同步（此前只动父项，
  // 移出当前清单时可见的子任务会悬挂残留到静默校准）
  moveItemToList: async (itemId, targetListId) => {
    const state = get();
    const { selectedItemId: prevSelectedItemId, items: prevItems } = state;
    const target = prevItems.find((i) => i.id === itemId);
    const leavesCurrentView =
      state.filter.view === 'all' &&
      state.activeListId !== null &&
      targetListId !== state.activeListId;
    const movedIds = target ? collectDescendantIds(prevItems, itemId) : new Set<string>();

    if (target) {
      set((s) => ({
        items: leavesCurrentView
          ? s.items.filter((i) => !movedIds.has(i.id))
          : s.items.map((i) => (movedIds.has(i.id) ? { ...i, todoListId: targetListId } : i)),
        selectedItemId:
          leavesCurrentView && s.selectedItemId && movedIds.has(s.selectedItemId)
            ? null
            : s.selectedItemId,
        error: null,
      }));
    }

    beginWrite();
    try {
      const updated = await api.moveTodoItem(itemId, targetListId);
      if (target && !leavesCurrentView) {
        set((s) => ({
          items: s.items.map((i) => (i.id === itemId ? updated : i)),
        }));
      }
      void silentReloadCurrentView();
      scheduleCountsRefresh();
    } catch (e) {
      // 定向回滚：只还原被移动的子树（乐观移除则按原相对顺序插回，仍在场则就地还原）
      if (target) restoreItemsSnapshot(state, movedIds);
      set((s) => ({
        selectedItemId:
          s.itemsRequestVersion === state.itemsRequestVersion && leavesCurrentView &&
          s.selectedItemId === null && prevSelectedItemId !== null &&
          movedIds.has(prevSelectedItemId)
            ? prevSelectedItemId
            : s.selectedItemId,
        error: notifyError(e),
      }));
    } finally {
      endWrite();
    }
  },

  // 清单拖拽排序：乐观重排本地 lists，失败回滚
  reorderLists: async (listIds) => {
    const prevLists = get().lists;
    const byId = new Map(prevLists.map((l) => [l.id, l]));
    const reordered = listIds
      .map((id) => byId.get(id))
      .filter((l): l is TodoList => Boolean(l));
    const rest = prevLists.filter((l) => !listIds.includes(l.id));
    set({ lists: [...reordered, ...rest], error: null });
    try {
      await api.reorderTodoLists(listIds);
    } catch (e) {
      set({ lists: prevLists, error: notifyError(e) });
    }
  },

  selectItem: (itemId) => {
    cancelPendingNavigation();
    set({ selectedItemId: itemId });
  },

  focusItem: async (itemId) => {
    cancelPendingTodoToday();
    if (get().pendingDeletions?.has(itemId)) return 'missing';
    const request = { itemId, at: Date.now() };
    pendingFocus = request;
    const item = get().items.find((candidate) => candidate.id === itemId)
      ?? await api.getTodoItem(itemId).catch(() => null);
    // 另一条直达、用户主动选择或关闭详情均优先于迟到的查找和清单读取。
    if (pendingFocus !== request) return 'deferred';
    if (!item || (item.parentId && get().pendingDeletions?.has(item.parentId))) {
      pendingFocus = null;
      return 'missing';
    }
    set((s) => ({
      workspaceView: 'todos',
      filter: { ...s.filter, search: '', view: 'all' },
      activeListId: item.todoListId,
      selectedItemId: null,
      items: [],
      itemsLoadFailed: false,
      isLoadingItems: false,
      itemsRequestVersion: s.itemsRequestVersion + 1,
    }));
    await get().loadItems(item.todoListId, item.status === 'completed');
    if (pendingFocus !== request || !get().items.some((candidate) => candidate.id === itemId)) return 'deferred';
    set({ selectedItemId: itemId });
    return 'focused';
  },

  requestQuickAdd: (dueDate) => set((state) => ({
    quickAddPreset: {
      dueDate,
      requestId: (state.quickAddPreset?.requestId ?? 0) + 1,
    },
  })),

  clearQuickAddPreset: (requestId) => set((state) => (
    state.quickAddPreset?.requestId === requestId ? { quickAddPreset: null } : state
  )),

  // ========================================================================
  // 视图查询
  // ========================================================================

  loadTodayItems: async () => {
    const requestVersion = beginItemsLoad();
    try {
      const showCompleted = get().filter.showCompleted;
      const fetchedToday = await api.listTodayItems(showCompleted);
      const rawItems = await appendSubtasksOfParents(
        Array.isArray(fetchedToday) ? fetchedToday : [],
        showCompleted,
      );
      if (get().itemsRequestVersion !== requestVersion) return;
      const items = applyInFlightPatches(rawItems);
      const selectedItemId = get().selectedItemId;
      set((s) => ({
        items,
        ...reconcileCountsPatch(s, 'today', null, items),
        ...(showCompleted
          ? { todayCompletedCount: items.filter((item) => !item.parentId && item.status === 'completed').length }
          : {}),
        isLoadingItems: false,
        selectedItemId: selectedItemId && items.some((item) => item.id === selectedItemId)
          ? selectedItemId
          : null,
      }));
      if (!showCompleted && countTopLevelPending(items) === 0) {
        void syncTodayCompletedFromOverview();
      }
    } catch (e) {
      failItemsLoad(requestVersion, e);
    }
  },

  loadOverdueItems: async () => {
    const requestVersion = beginItemsLoad();
    try {
      const showCompleted = get().filter.showCompleted;
      const fetchedOverdue = await api.listOverdueItems(showCompleted);
      const rawItems = await appendSubtasksOfParents(
        Array.isArray(fetchedOverdue) ? fetchedOverdue : [],
        showCompleted,
      );
      if (get().itemsRequestVersion !== requestVersion) return;
      const items = applyInFlightPatches(rawItems);
      const selectedItemId = get().selectedItemId;
      set((s) => ({
        items,
        ...reconcileCountsPatch(s, 'overdue', null, items),
        isLoadingItems: false,
        selectedItemId: selectedItemId && items.some((item) => item.id === selectedItemId)
          ? selectedItemId
          : null,
      }));
    } catch (e) {
      failItemsLoad(requestVersion, e);
    }
  },

  loadUpcomingItems: async (days = 7) => {
    const requestVersion = beginItemsLoad();
    try {
      const showCompleted = get().filter.showCompleted;
      const fetchedUpcoming = await api.listUpcomingItems(days, showCompleted);
      const rawItems = await appendSubtasksOfParents(
        Array.isArray(fetchedUpcoming) ? fetchedUpcoming : [],
        showCompleted,
      );
      if (get().itemsRequestVersion !== requestVersion) return;
      const items = applyInFlightPatches(rawItems);
      const selectedItemId = get().selectedItemId;
      set((s) => ({
        items,
        ...reconcileCountsPatch(s, 'upcoming', null, items),
        isLoadingItems: false,
        selectedItemId: selectedItemId && items.some((item) => item.id === selectedItemId)
          ? selectedItemId
          : null,
      }));
    } catch (e) {
      failItemsLoad(requestVersion, e);
    }
  },

  loadAllPendingItems: async () => {
    const requestVersion = beginItemsLoad();
    try {
      const rawItems = (await api.listAllPendingItems()).filter((item) => !item.parentId);
      if (get().itemsRequestVersion !== requestVersion) return;
      const items = applyInFlightPatches(rawItems);
      const selectedItemId = get().selectedItemId;
      set({
        items,
        isLoadingItems: false,
        selectedItemId: selectedItemId && items.some((item) => item.id === selectedItemId)
          ? selectedItemId
          : null,
      });
    } catch (e) {
      failItemsLoad(requestVersion, e);
    }
  },

  loadCompletedItems: async () => {
    const requestVersion = beginItemsLoad();
    try {
      const rawItems = (await api.listCompletedItems(get().activeListId ?? undefined)).filter(
        (item) => !item.parentId,
      );
      if (get().itemsRequestVersion !== requestVersion) return;
      const items = applyInFlightPatches(rawItems);
      const selectedItemId = get().selectedItemId;
      set({
        items,
        isLoadingItems: false,
        selectedItemId: selectedItemId && items.some((item) => item.id === selectedItemId)
          ? selectedItemId
          : null,
      });
    } catch (e) {
      failItemsLoad(requestVersion, e);
    }
  },

  searchItems: async (query) => {
    const requestVersion = beginItemsLoad();
    try {
      const rawItems = await api.searchTodoItems(query);
      if (get().itemsRequestVersion !== requestVersion) return;
      const items = applyInFlightPatches(Array.isArray(rawItems) ? rawItems : []);
      const selectedItemId = get().selectedItemId;
      set({
        items,
        isLoadingItems: false,
        selectedItemId: selectedItemId && items.some((item) => item.id === selectedItemId)
          ? selectedItemId
          : null,
      });
    } catch (e) {
      failItemsLoad(requestVersion, e);
    }
  },

  reloadCurrentView: async (options) => {
    const state = get();
    // 本地编辑同样会触发 todo://changed。已有列表就地校准，保留行 DOM、
    // 键盘焦点和滚动位置；初次加载、切换视图仍显示原来的加载/错误反馈。
    if (options?.background && state.items.length > 0 && !state.isLoadingItems) {
      return silentReloadCurrentView();
    }
    // 数据变更后顺带刷新逾期角标（fire-and-forget，不阻塞视图加载）
    void get().refreshOverdueCount();

    if (state.filter.search.trim()) {
      await state.searchItems(state.filter.search);
      return;
    }

    switch (state.filter.view) {
      case 'today':
        await state.loadTodayItems();
        return;
      case 'overdue':
        await state.loadOverdueItems();
        return;
      case 'upcoming':
        await state.loadUpcomingItems();
        return;
      case 'matrix':
        await state.loadAllPendingItems();
        return;
      case 'completed':
        await state.loadCompletedItems();
        return;
      case 'all':
      default: {
        const listId =
          state.activeListId ??
          (state.lists.find((l) => l.isDefault) || state.lists[0])?.id ??
          null;
        if (listId) {
          await state.loadItems(listId, state.filter.showCompleted);
          return;
        }
        set({ items: [], isLoadingItems: false, itemsLoadFailed: false });
      }
    }
  },

  ensureSubtasksLoaded: async (parentId, todoListId) => {
    if (!parentId || !todoListId || typeof api.listTodoItems !== 'function') return;
    try {
      // 兜底只补查询前后都缺少的子项。旧清单不能覆盖新编辑或复活刚删除的子项。
      const known = new Set(get().items.map(item => item.id));
      get().pendingDeletions?.forEach((_, id) => known.add(id));
      const listItems = await api.listTodoItems(todoListId, true);
      if (!Array.isArray(listItems)) return;
      const children = listItems.filter(item =>
        item.parentId === parentId && !known.has(item.id) && !get().pendingDeletions?.has(item.id),
      );
      if (children.length === 0) return;
      set((s) => {
        if (!s.items.some((candidate) => candidate.id === parentId)) return s;
        const current = new Set(s.items.map(item => item.id));
        const missing = children.filter(item => !current.has(item.id));
        return missing.length ? { items: [...s.items, ...missing] } : s;
      });
    } catch {
      // 兜底拉取子任务失败静默降级，不打断详情面板展示
    }
  },

  // ========================================================================
  // 过滤操作
  // ========================================================================

  openTodayQueue: async () => {
    cancelPendingNavigation();
    cancelPendingSearch();
    // 总数对应整个今日队列。一起切换视图与筛选，避免清搜索时重新读取旧清单。
    set((s) => ({
      workspaceView: 'todos',
      activeListId: null,
      hasUserSelectedView: true,
      selectedItemId: null,
      filter: { ...s.filter, view: 'today', search: '', priorityFilter: null },
      itemsRequestVersion: s.itemsRequestVersion + 1,
    }));
    const loading = get().reloadCurrentView();
    const version = get().itemsRequestVersion;
    await loading;
    const current = get();
    return current.itemsRequestVersion === version && !current.itemsLoadFailed &&
      current.workspaceView === 'todos' && current.filter.view === 'today' &&
      !current.filter.search && current.filter.priorityFilter === null;
  },

  // ★ 修复闪白：切视图不再瞬间清空 items——保留旧列表，
  // reloadCurrentView 会置 isLoadingItems 并 bump version，加载完成后整体替换
  setViewFilter: (view) => {
    cancelPendingNavigation();
    set((s) => ({
      filter: { ...s.filter, view },
      hasUserSelectedView: true,
      selectedItemId: null,
      itemsRequestVersion: s.itemsRequestVersion + 1,
    }));
    void get().reloadCurrentView();
  },

  // ★ I6 修复：搜索防抖——每次按键不再立即整表查询；
  // 输入期间保留旧结果（bump version 使在途请求失效），300ms 静默后才发起查询；
  // 清空搜索时立即恢复当前视图
  setSearch: (search) => {
    cancelPendingNavigation();
    set((s) => ({
      filter: { ...s.filter, search },
      selectedItemId: null,
      itemsRequestVersion: s.itemsRequestVersion + 1,
    }));

    cancelPendingSearch();

    if (!search.trim()) {
      void get().reloadCurrentView();
      return;
    }

    searchDebounceTimer = setTimeout(() => {
      searchDebounceTimer = null;
      void get().reloadCurrentView();
    }, SEARCH_DEBOUNCE_MS);
  },

  setPriorityFilter: (priority) => {
    cancelPendingTodoToday();
    set((s) => ({ filter: { ...s.filter, priorityFilter: priority } }));
  },

  // 排序为纯客户端行为，不触发重新加载；选择持久化到 localStorage
  setSortBy: (sortBy) => {
    cancelPendingTodoToday();
    set((s) => ({ filter: { ...s.filter, sortBy } }));
    try {
      localStorage.setItem(SORT_BY_STORAGE_KEY, sortBy);
    } catch {
      // 持久化失败不影响本次会话
    }
  },

  // 同 setViewFilter：保留旧列表直至新数据到达，避免闪白
  setShowCompleted: (show) => {
    cancelPendingNavigation();
    set((s) => ({
      filter: { ...s.filter, showCompleted: show },
      selectedItemId: null,
      itemsRequestVersion: s.itemsRequestVersion + 1,
    }));
    void get().reloadCurrentView();
  },

  // ========================================================================
  // 逾期角标
  // ========================================================================

  refreshOverdueCount: async () => {
    // 优先走聚合统计（todo_get_active_summary 单次查询），失败再回退全量逾期列表
    try {
      const summary = await api.getActiveTodoSummary();
      const count = summary?.stats?.overdueCount;
      if (typeof count === 'number' && Number.isFinite(count)) {
        set({ overdueCount: count });
        return;
      }
    } catch {
      // 回退旧方案
    }
    try {
      const items = await api.listOverdueItems(false);
      if (Array.isArray(items)) set({ overdueCount: items.filter((item) => !item.parentId).length });
    } catch {
      // 角标属增强信息，失败静默（避免打断主流程的错误提示）
    }
  },

  // ========================================================================
  // 侧栏计数快照
  // ========================================================================

  refreshCounts: async () => {
    try {
      if (typeof api.getTodoCountsSnapshot !== 'function') return;
      const counts = await api.getTodoCountsSnapshot();
      if (!counts) return;
      set((s) => {
        // 当前活跃视图已完成加载且无搜索/优先级过滤时，保留当前视图顶层未完成口径，
        // 避免后端含子任务的快照反向覆盖侧栏「今日」等计数造成徽标与主列表矛盾。
        if (!s.isLoadingItems && !s.filter.search.trim() && !s.filter.priorityFilter) {
          const listId =
            s.filter.view === 'all'
              ? s.activeListId ?? (s.lists.find((l) => l.isDefault) || s.lists[0])?.id ?? null
              : null;
          const reconciled = reconcileCountsPatch(
            { counts, lists: s.lists },
            s.filter.view,
            listId,
            s.items,
          );
          return {
            counts: reconciled.counts ?? counts,
            ...(reconciled.overdueCount !== undefined ? { overdueCount: reconciled.overdueCount } : {}),
          };
        }
        return { counts };
      });
    } catch {
      // 后端 todo_counts_snapshot 可能尚未落地/查询失败：静默容错，保留旧快照
    }
  },

  // ========================================================================
  // 批量操作（2026-07-20 新增；单事务后端命令 + 乐观更新 + 定向回滚）
  // ========================================================================

  bulkCompleteItems: async (itemIds) => {
    const ids = sanitizeIds(itemIds);
    if (ids.length === 0) return { items: [], skippedIds: [] };
    const snapshot = get();
    const affected = new Set(ids);
    const nowIso = new Date().toISOString();
    const { view, showCompleted } = snapshot.filter;
    const keepCompleted = view === 'completed' || showCompleted;
    const today = localToday();
    const newlyCompletedTodayCount = snapshot.items.filter(
      (i) =>
        !i.parentId &&
        affected.has(i.id) &&
        i.status !== 'completed' &&
        (view === 'today' || (Boolean(i.dueDate) && (i.dueDate as string) <= today)),
    ).length;
    set((s) => ({
      items: keepCompleted
        ? s.items.map((i) =>
            affected.has(i.id) && i.status !== 'completed'
              ? { ...i, status: 'completed' as const, completedAt: nowIso }
              : i,
          )
        : s.items.filter((i) => !affected.has(i.id)),
      ...(newlyCompletedTodayCount > 0
        ? { todayCompletedCount: s.todayCompletedCount + newlyCompletedTodayCount }
        : {}),
      selectedItemId:
        !keepCompleted && s.selectedItemId && affected.has(s.selectedItemId)
          ? null
          : s.selectedItemId,
      error: null,
    }));
    beginWrite();
    try {
      const result = await api.batchCompleteTodoItems(ids);
      // 仍可见的条目就地替换为权威状态；重复任务派生的下一实例由静默校准带入
      const byId = new Map(result.items.map((i) => [i.id, i]));
      set((s) => ({ items: s.items.map((i) => byId.get(i.id) ?? i) }));
      return result;
    } catch (e) {
      restoreItemsSnapshot(snapshot, affected);
      set((s) => ({
        ...(s.itemsRequestVersion === snapshot.itemsRequestVersion && newlyCompletedTodayCount > 0
          ? { todayCompletedCount: Math.max(0, s.todayCompletedCount - newlyCompletedTodayCount) }
          : {}),
        error: notifyError(e),
      }));
      return null;
    } finally {
      finishScheduleWrite();
    }
  },

  bulkRescheduleItems: async (itemIds, dueDate, dueTime) => {
    const ids = sanitizeIds(itemIds);
    if (ids.length === 0) return { items: [], skippedIds: [] };
    const snapshot = get();
    const affected = new Set(ids);
    const clearsDate =
      dueDate === null || dueDate === '' || (dueDate === undefined && dueTime === undefined);
    set((s) => ({
      items: s.items.map((i) => {
        if (!affected.has(i.id)) return i;
        const next = { ...i };
        if (clearsDate) {
          next.dueDate = undefined;
          next.dueTime = undefined;
        } else {
          if (typeof dueDate === 'string' && dueDate.trim()) {
            next.dueDate = dueDate;
          }
          if (dueTime === '') next.dueTime = undefined;
          else if (dueTime !== undefined && dueTime !== null) next.dueTime = dueTime;
        }
        moveQuickReminder(i, next);
        return next;
      }),
      error: null,
    }));
    beginWrite();
    try {
      const result = await api.batchRescheduleTodoItems(ids, dueDate, dueTime);
      const byId = new Map(result.items.map((i) => [i.id, i]));
      // 改期可能移出当前视图（今天/即将到期等），保留在场并就地替换，
      // 视图归属交给静默校准收敛（避免整片闪没）
      set((s) => ({ items: s.items.map((i) => byId.get(i.id) ?? i) }));
      return result;
    } catch (e) {
      restoreItemsSnapshot(snapshot, affected);
      set({ error: notifyError(e) });
      return null;
    } finally {
      finishScheduleWrite();
    }
  },

  // 批量设置优先级（2026-07-20 遗留补齐轮）：乐观更新/定向回滚/静默校准
  // 与 bulkRescheduleItems 同模式。计数快照与回收站徽标均不依赖优先级
  // （counts 只统计 pending 数、trash 只看软删除），故不接
  // scheduleCountsRefresh/refreshTrashCounts；提醒调度只看 reminder 时刻，
  // 也不需要 pokeReminderScheduler。
  bulkSetPriorityItems: async (itemIds, priority) => {
    const ids = sanitizeIds(itemIds);
    if (ids.length === 0) return { items: [], skippedIds: [] };
    const snapshot = get();
    const affected = new Set(ids);
    set((s) => ({
      items: s.items.map((i) => (affected.has(i.id) ? { ...i, priority } : i)),
      error: null,
    }));
    beginWrite();
    try {
      const result = await api.batchSetPriorityTodoItems(ids, priority);
      const byId = new Map(result.items.map((i) => [i.id, i]));
      // 优先级过滤/矩阵象限归属可能变化，保留在场并就地替换，
      // 视图归属交给静默校准收敛（与 bulkRescheduleItems 口径一致）
      set((s) => ({ items: s.items.map((i) => byId.get(i.id) ?? i) }));
      void silentReloadCurrentView();
      return result;
    } catch (e) {
      restoreItemsSnapshot(snapshot, affected);
      set({ error: notifyError(e) });
      return null;
    } finally {
      endWrite();
    }
  },

  bulkMoveItems: async (itemIds, targetListId) => {
    const ids = sanitizeIds(itemIds);
    if (ids.length === 0) return { items: [], skippedIds: [] };
    const state = get();
    const leavesCurrentView =
      state.filter.view === 'all' &&
      state.activeListId !== null &&
      targetListId !== state.activeListId;
    // 后端连同子树迁移：本地级联（多个根的子树并集）
    const movedIds = new Set<string>();
    for (const id of ids) {
      for (const sub of collectDescendantIds(state.items, id)) movedIds.add(sub);
    }
    set((s) => ({
      items: leavesCurrentView
        ? s.items.filter((i) => !movedIds.has(i.id))
        : s.items.map((i) => (movedIds.has(i.id) ? { ...i, todoListId: targetListId } : i)),
      selectedItemId:
        leavesCurrentView && s.selectedItemId && movedIds.has(s.selectedItemId)
          ? null
          : s.selectedItemId,
      error: null,
    }));
    beginWrite();
    try {
      const result = await api.batchMoveTodoItems(ids, targetListId);
      if (!leavesCurrentView) {
        const byId = new Map(result.items.map((i) => [i.id, i]));
        set((s) => ({ items: s.items.map((i) => byId.get(i.id) ?? i) }));
      }
      void silentReloadCurrentView();
      scheduleCountsRefresh();
      return result;
    } catch (e) {
      restoreItemsSnapshot(state, movedIds);
      set({ error: notifyError(e) });
      return null;
    } finally {
      endWrite();
    }
  },

  bulkDeleteItems: async (itemIds) => {
    const ids = sanitizeIds(itemIds);
    if (ids.length === 0) return { affectedIds: [], skippedIds: [] };
    const snapshot = get();
    const removedIds = new Set<string>();
    for (const id of ids) {
      for (const sub of collectDescendantIds(snapshot.items, id)) removedIds.add(sub);
    }
    if (pendingFocus && removedIds.has(pendingFocus.itemId)) pendingFocus = null;
    set((s) => ({
      pendingDeletions: changeDeletionCount(removedIds, 1),
      items: s.items.filter((i) => !removedIds.has(i.id)),
      selectedItemId:
        s.selectedItemId && removedIds.has(s.selectedItemId) ? null : s.selectedItemId,
      error: null,
    }));
    beginWrite();
    try {
      const result = await api.batchDeleteTodoItems(ids);
      void get().refreshTrashCounts();
      return result;
    } catch (e) {
      restoreItemsSnapshot(snapshot, removedIds);
      set({ error: notifyError(e) });
      return null;
    } finally {
      set({ pendingDeletions: changeDeletionCount(removedIds, -1) });
      finishScheduleWrite();
    }
  },

  bulkRestoreItems: async (itemIds) => {
    const ids = sanitizeIds(itemIds);
    if (ids.length === 0) return { items: [], skippedIds: [] };
    try {
      const result = await api.batchRestoreTodoItems(ids);
      // 只移除真正被恢复的条目；skipped（如所属清单已删除）留在回收站
      const restoredIds = new Set(result.items.map((i) => i.id));
      set((s) => ({ trashItems: s.trashItems.filter((i) => !restoredIds.has(i.id)) }));
      await silentReloadCurrentView();
      scheduleCountsRefresh();
      void get().refreshTrashCounts();
      pokeReminderScheduler();
      return result;
    } catch (e) {
      set({ error: notifyError(e) });
      return null;
    }
  },

  bulkPurgeItems: async (itemIds) => {
    const ids = sanitizeIds(itemIds);
    if (ids.length === 0) return { affectedIds: [], skippedIds: [] };
    try {
      const result = await api.batchPurgeTodoItems(ids);
      const purgedIds = new Set(result.affectedIds);
      set((s) => ({ trashItems: s.trashItems.filter((i) => !purgedIds.has(i.id)) }));
      void get().refreshTrashCounts();
      return result;
    } catch (e) {
      set({ error: notifyError(e) });
      return null;
    }
  },

  refreshTrashCounts: async () => {
    try {
      const trashCounts = await api.getTodoTrashCounts();
      if (trashCounts) set({ trashCounts });
    } catch {
      // 增强信息：失败静默，保留旧值
    }
  },

  refreshStatsOverview: async (days = 30) => {
    try {
      const statsOverview = await api.getTodoStatsOverview(days);
      set({
        statsOverview,
        ...(typeof statsOverview?.completedToday === 'number' && Number.isFinite(statsOverview.completedToday)
          ? { todayCompletedCount: statsOverview.completedToday }
          : {}),
      });
      return statsOverview;
    } catch {
      // 统计视图属增强信息：失败静默，调用方按 null 降级
      return null;
    }
  },

  // ========================================================================
  // 回收站
  // ========================================================================

  loadTrash: async () => {
    set({ isLoadingTrash: true });
    try {
      const [trashLists, trashItems] = await Promise.all([
        api.listDeletedTodoLists(TRASH_PAGE_SIZE, 0),
        api.listDeletedTodoItems(TRASH_PAGE_SIZE, 0),
      ]);
      set({
        trashLists,
        trashItems,
        isLoadingTrash: false,
        trashHasMore:
          trashLists.length >= TRASH_PAGE_SIZE || trashItems.length >= TRASH_PAGE_SIZE,
      });
      void get().refreshTrashCounts();
    } catch (e) {
      set({ isLoadingTrash: false, error: notifyError(e) });
    }
  },

  // ★ 2026-06-12（第二轮审阅）：回收站超过一页时支持继续加载，
  // 否则用户看不到更早的删除记录（而"清空回收站"清的是全部，口径不一致）。
  loadMoreTrash: async () => {
    const { trashLists, trashItems, isLoadingTrash } = get();
    if (isLoadingTrash) return;
    set({ isLoadingTrash: true });
    try {
      const [moreLists, moreItems] = await Promise.all([
        api.listDeletedTodoLists(TRASH_PAGE_SIZE, trashLists.length),
        api.listDeletedTodoItems(TRASH_PAGE_SIZE, trashItems.length),
      ]);
      set((s) => {
        const seenLists = new Set(s.trashLists.map((l) => l.id));
        const seenItems = new Set(s.trashItems.map((i) => i.id));
        return {
          trashLists: [...s.trashLists, ...moreLists.filter((l) => !seenLists.has(l.id))],
          trashItems: [...s.trashItems, ...moreItems.filter((i) => !seenItems.has(i.id))],
          isLoadingTrash: false,
          trashHasMore:
            moreLists.length >= TRASH_PAGE_SIZE || moreItems.length >= TRASH_PAGE_SIZE,
        };
      });
    } catch (e) {
      set({ isLoadingTrash: false, error: notifyError(e) });
    }
  },

  restoreListFromTrash: async (listId) => {
    try {
      const restored = await api.restoreTodoList(listId);
      set((s) => ({ trashLists: s.trashLists.filter((l) => l.id !== listId) }));
      await get().loadLists();
      await get().reloadCurrentView();
      scheduleCountsRefresh();
      void get().refreshTrashCounts();
      pokeReminderScheduler();
      showGlobalNotification(
        'success',
        i18n.t('todo:trash.restored', { title: restored.title }),
      );
    } catch (e) {
      notifyError(e);
    }
  },

  restoreItemFromTrash: async (itemId) => {
    try {
      const restored = await api.restoreTodoItem(itemId);
      set((s) => ({ trashItems: s.trashItems.filter((i) => i.id !== itemId) }));
      await get().reloadCurrentView();
      scheduleCountsRefresh();
      void get().refreshTrashCounts();
      pokeReminderScheduler();
      showGlobalNotification(
        'success',
        i18n.t('todo:trash.restored', { title: restored.title }),
      );
    } catch (e) {
      notifyError(e);
    }
  },

  purgeListFromTrash: async (listId) => {
    try {
      await api.purgeTodoList(listId);
      set((s) => ({ trashLists: s.trashLists.filter((l) => l.id !== listId) }));
      void get().refreshTrashCounts();
    } catch (e) {
      notifyError(e);
    }
  },

  purgeItemFromTrash: async (itemId) => {
    try {
      await api.purgeTodoItem(itemId);
      set((s) => ({ trashItems: s.trashItems.filter((i) => i.id !== itemId) }));
      void get().refreshTrashCounts();
    } catch (e) {
      notifyError(e);
    }
  },

  emptyTrash: async () => {
    try {
      await api.purgeDeletedTodoItems();
      await api.purgeDeletedTodoLists();
      set({
        trashLists: [],
        trashItems: [],
        trashHasMore: false,
        trashCounts: { deletedItems: 0, deletedLists: 0 },
      });
      showGlobalNotification('success', i18n.t('todo:trash.emptied'));
    } catch (e) {
      notifyError(e);
    }
  },

  // ========================================================================
  // 初始化
  // ========================================================================

  initialize: async (options) => {
    if (activeInitializePromise) {
      return activeInitializePromise;
    }
    const run = (async () => {
    try {
      const initialItemsVersion = get().itemsRequestVersion;
      // 传入本地化标题，避免新库默认建出英文 "Inbox"
      await api.ensureInbox(i18n.t('todo:views.inbox'));
      await get().loadLists();
      const lists = get().lists;
      // 初始化期间工作台启动参数或侧栏点击都可能已选定视图，以最新选择为准。
      const hadPriorUserSelection = Boolean(get().hasUserSelectedView);
      const focus = pendingFocus && Date.now() - pendingFocus.at <= FOCUS_SURVIVES_INIT_MS
        ? pendingFocus.itemId
        : null;
      pendingFocus = null;
      let defaultInboxId: string | null = null;
      if (focus) {
        const restoring = get().focusItem(focus);
        const request = pendingFocus;
        await restoring;
        if (pendingFocus === request) pendingFocus = null;
      } else if (lists.length > 0) {
        const defaultList = lists.find((l) => l.isDefault) || lists[0];
        defaultInboxId = defaultList.id;
        if (!hadPriorUserSelection) {
          set((s) => ({
            activeListId: defaultList.id,
            hasUserSelectedView: false,
            selectedItemId: null,
            items: [],
            isLoadingItems: false,
            filter: { ...s.filter, view: 'all' },
            itemsRequestVersion: s.itemsRequestVersion + 1,
          }));
          await get().loadItems(defaultList.id, get().filter.showCompleted);
        } else if (get().filter.view === 'all') {
          const currentActiveId = get().activeListId;
          const targetListId =
            currentActiveId && lists.some((l) => l.id === currentActiveId)
              ? currentActiveId
              : defaultList.id;
          set({ activeListId: targetListId });
          await get().loadItems(targetListId, get().filter.showCompleted);
        } else if (get().itemsRequestVersion === initialItemsVersion) {
          // 挂载期间新选的智能视图已自行读取，不能让初始化重复发起查询并顶掉它的结果。
          await get().reloadCurrentView();
        }
      }
      await Promise.all([
        get().refreshOverdueCount(),
        get().refreshCounts(),
      ]);

      // S4-09：首屏 / 页面重载默认进入收件箱时，若收件箱无待办但「今日 / 已过期」存在待处理任务
      // （且用户未主动点击收件箱、未指定 todoListId），自动切到「今日」视图，避免侧栏「今日 3」旁显示空态。
      if (
        !focus &&
        !hadPriorUserSelection &&
        !options?.skipAutoToday &&
        !get().hasUserSelectedView &&
        defaultInboxId !== null &&
        get().filter.view === 'all' &&
        get().activeListId === defaultInboxId &&
        !get().selectedItemId
      ) {
        const inboxPending = get().items.filter((i) => !i.parentId && i.status === 'pending').length;
        if (inboxPending === 0) {
          let activeTodayOrOverdue = Math.max(get().counts?.todayCount ?? 0, get().overdueCount);
          if (activeTodayOrOverdue === 0 && get().counts === null && typeof api.listTodayItems === 'function') {
            const todayProbe = await api.listTodayItems(false).catch(() => [] as TodoItem[]);
            if (Array.isArray(todayProbe)) {
              activeTodayOrOverdue = todayProbe.filter((i) => !i.parentId && i.status === 'pending').length;
            }
          }
          if (
            activeTodayOrOverdue > 0 &&
            !get().hasUserSelectedView &&
            get().filter.view === 'all' &&
            get().activeListId === defaultInboxId
          ) {
            set((s) => ({
              activeListId: null,
              selectedItemId: null,
              filter: { ...s.filter, view: 'today' },
              itemsRequestVersion: s.itemsRequestVersion + 1,
            }));
            await get().loadTodayItems();
          }
        }
      }

      // 启动后首次进入待办时，如有逾期任务发一次系统通知提醒
      const overdue = get().overdueCount;
      if (overdue > 0 && !overdueNotifiedThisLaunch) {
        overdueNotifiedThisLaunch = true;
        void sendSystemNotification(
          i18n.t('todo:overdue.notificationTitle'),
          i18n.t('todo:overdue.notificationBody', { count: overdue }),
        );
      }
    } catch (e) {
      set({ error: notifyError(e) });
    }
    })();
    activeInitializePromise = run;
    try {
      await run;
    } finally {
      if (activeInitializePromise === run) {
        activeInitializePromise = null;
      }
    }
  },
  };
});

// ============================================================================
// 记忆化 selector（2026-07-20 新增，纯增量导出）
//
// Zustand 的 selector 每次 store 变化都会重跑；直接在组件里
// `useTodoStore((s) => sortTodoItems(s.items, s.filter.sortBy))` 会每次返回
// 新数组引用导致必然重渲染。以下 selector 按输入引用做单槽缓存，
// items/sortBy/priorityFilter 未变时返回同一引用，可安全用于 useTodoStore(selector)。
// ============================================================================

type SortedSelectorInput = Pick<TodoState, 'items' | 'filter'>;

let sortedCache: {
  items: TodoItem[];
  sortBy: TodoSortBy;
  result: TodoItem[];
} | null = null;

/** 当前视图条目按 filter.sortBy 排序（记忆化；manual 直接返回原引用） */
export function selectSortedItems(state: SortedSelectorInput): TodoItem[] {
  const { items } = state;
  const { sortBy } = state.filter;
  if (sortBy === 'manual') return items;
  if (sortedCache && sortedCache.items === items && sortedCache.sortBy === sortBy) {
    return sortedCache.result;
  }
  const result = sortTodoItems(items, sortBy);
  sortedCache = { items, sortBy, result };
  return result;
}

let visibleCache: {
  items: TodoItem[];
  sortBy: TodoSortBy;
  priorityFilter: TodoPriority | null;
  result: TodoItem[];
} | null = null;

/** 排序 + 优先级过滤后的可见条目（记忆化；无过滤时与 selectSortedItems 同引用） */
export function selectVisibleItems(state: SortedSelectorInput): TodoItem[] {
  const sorted = selectSortedItems(state);
  const { priorityFilter } = state.filter;
  if (!priorityFilter) return sorted;
  const { items } = state;
  const { sortBy } = state.filter;
  if (
    visibleCache &&
    visibleCache.items === items &&
    visibleCache.sortBy === sortBy &&
    visibleCache.priorityFilter === priorityFilter
  ) {
    return visibleCache.result;
  }
  const result = sorted.filter((i) => i.priority === priorityFilter);
  visibleCache = { items, sortBy, priorityFilter, result };
  return result;
}
