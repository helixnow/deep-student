/**
 * 待办管理系统前端类型定义
 */

import { formatLocalDateKey } from '@/shared/utils/localDate';

// ============================================================================
// 核心数据类型
// ============================================================================

export interface TodoList {
  id: string;
  title: string;
  description?: string;
  icon?: string;
  color?: string;
  sortOrder: number;
  isDefault: boolean;
  isFavorite: boolean;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
}

export interface TodoItem {
  id: string;
  todoListId: string;
  title: string;
  description?: string;
  status: TodoStatus;
  priority: TodoPriority;
  dueDate?: string;
  dueTime?: string;
  reminder?: string;
  reminderOffsetMinutes?: number | null;
  tagsJson: string;
  sortOrder: number;
  parentId?: string;
  completedAt?: string;
  repeatJson?: string;
  attachmentsJson: string;
  estimatedPomodoros?: number;
  completedPomodoros?: number;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
}

export type TodoStatus = 'pending' | 'completed' | 'cancelled';
export type TodoPriority = 'none' | 'low' | 'medium' | 'high' | 'urgent';

/** 子任务从父任务进入时，返回到仍在当前视图中的父项。 */
export function detailBackTarget(items: readonly TodoItem[], selected?: TodoItem | null): string | null {
  const parentId = selected?.parentId;
  return parentId && items.some((item) => item.id === parentId) ? parentId : null;
}

export interface TodoActiveSummary {
  todayItems: TodoSummaryItem[];
  overdueItems: TodoSummaryItem[];
  upcomingHighPriority: TodoSummaryItem[];
  stats: TodoStats;
}

export interface TodoSummaryItem {
  id: string;
  title: string;
  priority: string;
  dueDate?: string;
  dueTime?: string;
  listTitle: string;
}

export interface TodoStats {
  totalPending: number;
  todayDue: number;
  overdueCount: number;
  todayCompleted: number;
}

// ============================================================================
// 输入参数
// ============================================================================

export interface CreateTodoListInput {
  title: string;
  description?: string;
  icon?: string;
  color?: string;
}

export interface UpdateTodoListInput {
  id: string;
  title?: string;
  description?: string;
  icon?: string;
  color?: string;
}

export interface CreateTodoItemInput {
  todoListId: string;
  title: string;
  description?: string;
  priority?: TodoPriority;
  dueDate?: string;
  dueTime?: string;
  /** 提醒时刻（YYYY-MM-DDTHH:MM，本地时间，与 UpdateTodoItemInput.reminder 一致） */
  reminder?: string;
  tags?: string[];
  parentId?: string;
  attachments?: string[];
  repeatJson?: string;
}

export interface UpdateTodoItemInput {
  id: string;
  title?: string;
  description?: string;
  status?: TodoStatus;
  priority?: TodoPriority;
  dueDate?: string;
  dueTime?: string;
  reminder?: string;
  tags?: string[];
  parentId?: string;
  attachments?: string[];
  repeatJson?: string;
  estimatedPomodoros?: number;
  /**
   * 可选乐观锁基线（后端 R1-04 契约：camelCase expectedUpdatedAt）。
   * 传入待办当前的 updatedAt；后端检测到并发修改时抛 TODO_CONFLICT。
   * 缺省不校验（兼容存量调用）。
   */
  expectedUpdatedAt?: string;
}

// ============================================================================
// 视图过滤
// ============================================================================

export type TodoViewFilter = 'all' | 'today' | 'upcoming' | 'overdue' | 'completed' | 'matrix';

/** 列表排序方式（manual = 后端 sort_order，仅 all 视图可拖拽） */
export type TodoSortBy = 'manual' | 'dueDate' | 'priority' | 'title';

export interface TodoFilterState {
  view: TodoViewFilter;
  search: string;
  priorityFilter: TodoPriority | null;
  showCompleted: boolean;
  sortBy: TodoSortBy;
}

const PRIORITY_RANK: Record<TodoPriority, number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
  none: 4,
};

/** title 排序的默认 collator locale（中文拼音；英文标题排序仍正确） */
const DEFAULT_TITLE_SORT_LOCALE = 'zh-Hans-CN-u-co-pinyin';

// Intl.Collator 构造开销大；按 locale 缓存（此前每次比较都走
// String.localeCompare(locale)，等价于每次比较新建一个 collator）
const collatorCache = new Map<string, Intl.Collator>();
function getCollator(locale: string): Intl.Collator {
  let collator = collatorCache.get(locale);
  if (!collator) {
    try {
      collator = new Intl.Collator(locale, { numeric: true });
    } catch {
      collator = new Intl.Collator(undefined, { numeric: true });
    }
    collatorCache.set(locale, collator);
  }
  return collator;
}

/**
 * 客户端排序（不改后端顺序，Array.sort 为稳定排序——比较键相同的条目
 * 保持后端返回的相对顺序）。manual 原样返回（后端已按 sort_order 排）。
 * dueDate：无到期日排最后，同日按截止时刻（未指定排后）、优先级；
 * priority：同级按到期日；title：本地化字典序。
 * `locale` 为兼容性新增参数：title 排序的 collator locale，
 * 缺省保持既有的中文拼音规则（en 用户可传 i18n.language）。
 */
export function sortTodoItems(
  items: TodoItem[],
  sortBy: TodoSortBy,
  locale: string = DEFAULT_TITLE_SORT_LOCALE,
): TodoItem[] {
  if (sortBy === 'manual') return items;
  const sorted = [...items];
  switch (sortBy) {
    case 'dueDate':
      sorted.sort((a, b) => {
        if ((a.dueDate || '') !== (b.dueDate || '')) {
          if (!a.dueDate) return 1;
          if (!b.dueDate) return -1;
          return a.dueDate < b.dueDate ? -1 : 1;
        }
        if (a.dueDate && (a.dueTime || '') !== (b.dueTime || '')) {
          if (!a.dueTime) return 1;
          if (!b.dueTime) return -1;
          return a.dueTime < b.dueTime ? -1 : 1;
        }
        return PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
      });
      break;
    case 'priority':
      sorted.sort((a, b) => {
        const d = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
        if (d !== 0) return d;
        if (a.dueDate !== b.dueDate) {
          if (!a.dueDate) return 1;
          if (!b.dueDate) return -1;
          return a.dueDate < b.dueDate ? -1 : 1;
        }
        return 0;
      });
      break;
    case 'title': {
      const collator = getCollator(locale);
      sorted.sort((a, b) => collator.compare(a.title, b.title));
      break;
    }
  }
  return sorted;
}

// ============================================================================
// 辅助函数
// ============================================================================

/** 仅保留字符串元素（脏数据/旧版本写入的非字符串条目静默丢弃） */
function toStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

export function parseTags(tagsJson: string): string[] {
  try {
    return toStringArray(JSON.parse(tagsJson));
  } catch {
    return [];
  }
}

/** 附件为文件路径/URL 字符串数组（与后端 attachments_json 契约一致） */
export function parseAttachments(attachmentsJson: string): string[] {
  try {
    return toStringArray(JSON.parse(attachmentsJson));
  } catch {
    return [];
  }
}

export const PRIORITY_CONFIG: Record<TodoPriority, { labelKey: string; color: string; icon: string }> = {
  none: { labelKey: 'todo:priority.none', color: 'text-[color:var(--text-muted)]', icon: 'Minus' },
  low: { labelKey: 'todo:priority.low', color: 'text-[color:hsl(var(--info))]', icon: 'ArrowDown' },
  medium: { labelKey: 'todo:priority.medium', color: 'text-[color:hsl(var(--warning))]', icon: 'ArrowRight' },
  high: { labelKey: 'todo:priority.high', color: 'text-[color:hsl(var(--brand-warm,var(--warning)))]', icon: 'ArrowUp' },
  urgent: { labelKey: 'todo:priority.urgent', color: 'text-[color:hsl(var(--destructive))]', icon: 'AlertTriangle' },
};

export const STATUS_CONFIG: Record<TodoStatus, { labelKey: string; color: string }> = {
  pending: { labelKey: 'todo:status.pending', color: 'text-[color:var(--text-muted)]' },
  completed: { labelKey: 'todo:status.completed', color: 'text-[color:hsl(var(--success))]' },
  cancelled: { labelKey: 'todo:status.cancelled', color: 'text-[color:var(--text-muted)]' },
};

// ============================================================================
// 重复规则（与后端 repeat_json 契约一致）
// ============================================================================

export type TodoRepeatFreq = 'daily' | 'weekly' | 'monthly' | 'yearly' | 'weekdays';

export interface TodoRepeatRule {
  freq: TodoRepeatFreq;
  /** 间隔（daily/weekly/monthly/yearly 生效，weekdays 忽略），1-999 */
  interval: number;
  /**
   * weekly 专用：多选星期（0=周日..6=周六，与 Date.getDay() 一致），
   * 如「每周一三五」= [1,3,5]。旧版本客户端忽略该字段降级为普通每周。
   */
  byWeekday?: number[];
  /**
   * monthly 专用：多选月内日（1-31），如「每月1号和15号」= [1,15]。
   * 与后端一致：同月继续匹配，跨月按 interval 推进；超出月末的日期收敛到月末。
   */
  byMonthDay?: number[];
  /**
   * 重复结束日期（YYYY-MM-DD，含当天），如「每天直到2026-09-30」。
   * 与后端一致：下次出现晚于此日期时结束重复。
   */
  until?: string;
}

const VALID_REPEAT_FREQS: TodoRepeatFreq[] = ['daily', 'weekly', 'monthly', 'yearly', 'weekdays'];

export function parseRepeatRule(repeatJson?: string | null): TodoRepeatRule | null {
  if (!repeatJson || !repeatJson.trim()) return null;
  try {
    const raw = JSON.parse(repeatJson) as {
      freq?: unknown;
      interval?: unknown;
      byWeekday?: unknown;
      byMonthDay?: unknown;
      until?: unknown;
    };
    if (typeof raw.freq !== 'string' || !VALID_REPEAT_FREQS.includes(raw.freq as TodoRepeatFreq)) {
      return null;
    }
    const interval =
      typeof raw.interval === 'number' && Number.isFinite(raw.interval)
        ? Math.min(999, Math.max(1, Math.round(raw.interval)))
        : 1;
    const rule: TodoRepeatRule = { freq: raw.freq as TodoRepeatFreq, interval };
    if (raw.freq === 'weekly' && Array.isArray(raw.byWeekday)) {
      const days = [...new Set(
        raw.byWeekday.filter(
          (d): d is number => typeof d === 'number' && Number.isInteger(d) && d >= 0 && d <= 6,
        ),
      )].sort((a, b) => a - b);
      if (days.length > 0) rule.byWeekday = days;
    }
    if (raw.freq === 'monthly' && Array.isArray(raw.byMonthDay)) {
      const days = [...new Set(
        raw.byMonthDay.filter(
          (d): d is number => typeof d === 'number' && Number.isInteger(d) && d >= 1 && d <= 31,
        ),
      )].sort((a, b) => a - b);
      if (days.length > 0) rule.byMonthDay = days;
    }
    if (typeof raw.until === 'string') {
      const parts = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw.until);
      if (parts) {
        const until = `${parts[1]}-${parts[2].padStart(2, '0')}-${parts[3].padStart(2, '0')}`;
        if (parseLocalDate(until)) rule.until = until;
      }
    }
    return rule;
  } catch {
    return null;
  }
}

export function serializeRepeatRule(rule: TodoRepeatRule): string {
  // 可选字段仅在有值时写入，旧客户端可自然降级。
  const out: Record<string, unknown> = { freq: rule.freq, interval: rule.interval };
  if (rule.freq === 'weekly' && rule.byWeekday && rule.byWeekday.length > 0) {
    out.byWeekday = rule.byWeekday;
  }
  if (rule.freq === 'monthly' && rule.byMonthDay && rule.byMonthDay.length > 0) {
    out.byMonthDay = rule.byMonthDay;
  }
  if (rule.until) {
    out.until = rule.until;
  }
  return JSON.stringify(out);
}

/** 重复频率选项（'none' 表示不重复，序列化为清空 repeatJson） */
export const REPEAT_OPTIONS: Array<{ value: TodoRepeatFreq | 'none'; labelKey: string }> = [
  { value: 'none', labelKey: 'todo:repeat.none' },
  { value: 'daily', labelKey: 'todo:repeat.daily' },
  { value: 'weekdays', labelKey: 'todo:repeat.weekdays' },
  { value: 'weekly', labelKey: 'todo:repeat.weekly' },
  { value: 'monthly', labelKey: 'todo:repeat.monthly' },
  { value: 'yearly', labelKey: 'todo:repeat.yearly' },
];

/** 重复规则的 i18n 描述（interval>1 时用 everyN* 键，携带 count 插值） */
export function repeatRuleI18n(rule: TodoRepeatRule): { key: string; count?: number } {
  if (rule.freq === 'weekdays') return { key: 'todo:repeat.weekdays' };
  if (rule.interval <= 1) return { key: `todo:repeat.${rule.freq}` };
  const everyKeys: Record<Exclude<TodoRepeatFreq, 'weekdays'>, string> = {
    daily: 'todo:repeat.everyNDays',
    weekly: 'todo:repeat.everyNWeeks',
    monthly: 'todo:repeat.everyNMonths',
    yearly: 'todo:repeat.everyNYears',
  };
  return { key: everyKeys[rule.freq], count: rule.interval };
}

/**
 * 重复规则的完整可读文案（含多选星期），统一供行内/详情/chip 使用。
 * `t` 为 react-i18next 的翻译函数。
 */
export function repeatRuleLabel(
  rule: TodoRepeatRule,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  let base: string;
  if (rule.freq === 'weekly' && rule.byWeekday && rule.byWeekday.length > 0) {
    const dayNames = rule.byWeekday
      .map((d) => t(`todo:repeat.weekdayShort.${d}`))
      .join(t('todo:repeat.weekdayJoin'));
    base =
      rule.interval <= 1
        ? t('todo:repeat.weeklyOn', { days: dayNames })
        : t('todo:repeat.everyNWeeksOn', { count: rule.interval, days: dayNames });
  } else if (rule.freq === 'monthly' && rule.byMonthDay && rule.byMonthDay.length > 0) {
    const dayList = rule.byMonthDay.join(t('todo:repeat.monthDayJoin'));
    base =
      rule.interval <= 1
        ? t('todo:repeat.monthlyOn', { days: dayList })
        : t('todo:repeat.everyNMonthsOn', { count: rule.interval, days: dayList });
  } else {
    const { key, count } = repeatRuleI18n(rule);
    base = count !== undefined ? t(key, { count }) : t(key);
  }
  return rule.until ? t('todo:repeat.withUntil', { label: base, date: rule.until }) : base;
}

// ============================================================================
// 四象限（Eisenhower Matrix）
// ============================================================================

export type EisenhowerQuadrant =
  | 'urgentImportant'
  | 'importantNotUrgent'
  | 'urgentNotImportant'
  | 'neither';

export const EISENHOWER_QUADRANTS: EisenhowerQuadrant[] = [
  'urgentImportant',
  'importantNotUrgent',
  'urgentNotImportant',
  'neither',
];

/**
 * 四象限归类：重要 = 优先级 high/urgent；紧急 = 今天到期或已逾期。
 * 使用优先级与时间两个维度归类。
 */
export function classifyEisenhower(item: TodoItem, today: string = localToday()): EisenhowerQuadrant {
  const important = item.priority === 'high' || item.priority === 'urgent';
  const urgent = Boolean(item.dueDate) && (item.dueDate as string) <= today;
  if (urgent && important) return 'urgentImportant';
  if (important) return 'importantNotUrgent';
  if (urgent) return 'urgentNotImportant';
  return 'neither';
}

// ============================================================================
// 时间段分组（upcoming 视图）
// ============================================================================

export type TodoDueBucket = 'overdue' | 'today' | 'tomorrow' | 'thisWeek' | 'later';

export interface TodoDueGroup {
  bucket: TodoDueBucket;
  items: TodoItem[];
}

/**
 * 按到期时间段分组（逾期/今天/明天/7 天内/以后），空组剔除。
 * 输入应已按需要排序；组内保持原有顺序。无到期日归入 later。
 */
export function groupItemsByDueBucket(items: TodoItem[], today = localToday()): TodoDueGroup[] {
  const base = parseLocalDate(today) ?? new Date();
  const tomorrow = formatLocalDate(addDays(base, 1));
  const weekEnd = formatLocalDate(addDays(base, 6));

  const buckets: Record<TodoDueBucket, TodoItem[]> = {
    overdue: [],
    today: [],
    tomorrow: [],
    thisWeek: [],
    later: [],
  };

  for (const item of items) {
    if (!item.dueDate) {
      buckets.later.push(item);
    } else if (item.dueDate < today) {
      buckets.overdue.push(item);
    } else if (item.dueDate === today) {
      buckets.today.push(item);
    } else if (item.dueDate === tomorrow) {
      buckets.tomorrow.push(item);
    } else if (item.dueDate <= weekEnd) {
      buckets.thisWeek.push(item);
    } else {
      buckets.later.push(item);
    }
  }

  return (Object.keys(buckets) as TodoDueBucket[])
    .filter((k) => buckets[k].length > 0)
    .map((bucket) => ({ bucket, items: buckets[bucket] }));
}

/** 本地时区的今天（YYYY-MM-DD）。注意不能用 toISOString()——那是 UTC 日期 */
export function localToday(): string {
  return formatLocalDateKey();
}

export function isOverdue(item: TodoItem): boolean {
  if (!item.dueDate || item.status !== 'pending') return false;
  return item.dueDate < localToday();
}

/**
 * 精确到分钟的逾期判断（isOverdue 的 dueTime 感知版，不改变 isOverdue 语义）：
 * 到期日早于今天 → 逾期；到期日为今天且设置了 dueTime 且已过该时刻 → 逾期。
 */
export function isOverdueAt(item: TodoItem, now: Date = new Date()): boolean {
  if (!item.dueDate || item.status !== 'pending') return false;
  const today = formatLocalDate(now);
  if (item.dueDate < today) return true;
  if (item.dueDate === today && item.dueTime) {
    const currentTime = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    return item.dueTime < currentTime;
  }
  return false;
}

export function isDueToday(item: TodoItem): boolean {
  if (!item.dueDate || item.status !== 'pending') return false;
  return item.dueDate === localToday();
}

// ============================================================================
// 重复规则：下次出现预览（与后端 step_due_date/compute_next_due_date 语义一致）
// ============================================================================

export function firstWorkday(date: string): string {
  const start = parseLocalDate(date);
  if (!start) return date;
  const day = start.getDay();
  return day === 0 || day === 6 ? formatLocalDate(addDays(start, day === 6 ? 2 : 1)) : date;
}

function parseLocalDate(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(d.getTime()) || formatLocalDate(d) !== s ? null : d;
}

export function formatLocalDate(d: Date): string {
  return formatLocalDateKey(d);
}

export function addDays(d: Date, n: number): Date {
  const next = new Date(d);
  next.setDate(next.getDate() + n);
  return next;
}

/** 加 N 个月，日期超过目标月天数时收敛到月末（与 chrono checked_add_months 一致） */
function addMonthsClamped(d: Date, n: number): Date {
  const targetMonth = d.getMonth() + n;
  const lastDay = new Date(d.getFullYear(), targetMonth + 1, 0).getDate();
  return new Date(d.getFullYear(), targetMonth, Math.min(d.getDate(), lastDay));
}

/** 周一为一周起点（与后端 step_weekly_by_weekday 一致） */
export function mondayWeekStart(d: Date): Date {
  const offset = (d.getDay() + 6) % 7;
  return addDays(d, -offset);
}

/** 单步推进一次重复（不含逾期跳过），无法推进返回 null */
function stepRepeatDate(from: Date, rule: TodoRepeatRule): Date | null {
  const interval = Math.max(1, rule.interval || 1);
  switch (rule.freq) {
    case 'daily':
      return addDays(from, interval);
    case 'weekly': {
      const days = rule.byWeekday?.filter((d) => d >= 0 && d <= 6) ?? [];
      if (days.length === 0) return addDays(from, 7 * interval);
      const fromWeek = mondayWeekStart(from).getTime();
      const scanLimit = interval * 7 + 7;
      let d = addDays(from, 1);
      for (let i = 0; i < scanLimit; i++) {
        if (days.includes(d.getDay())) {
          const weekDiff = Math.round((mondayWeekStart(d).getTime() - fromWeek) / 604800000);
          if (weekDiff % interval === 0) return d;
        }
        d = addDays(d, 1);
      }
      return null;
    }
    case 'monthly': {
      if (!rule.byMonthDay?.length) return addMonthsClamped(from, interval);
      const monthDays = (date: Date) => [...new Set(rule.byMonthDay!
        .map(day => Math.min(day, new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate())))];
      const laterDay = monthDays(from).find(day => day > from.getDate());
      if (laterDay !== undefined) return new Date(from.getFullYear(), from.getMonth(), laterDay);
      const nextMonth = addMonthsClamped(from, interval);
      return new Date(nextMonth.getFullYear(), nextMonth.getMonth(), monthDays(nextMonth)[0]!);
    }
    case 'yearly':
      return addMonthsClamped(from, 12 * interval);
    case 'weekdays': {
      let d = addDays(from, 1);
      while (d.getDay() === 0 || d.getDay() === 6) d = addDays(d, 1);
      return d;
    }
    default:
      return null;
  }
}

/**
 * 重复任务的下次出现日期（YYYY-MM-DD）。
 *
 * 从 fromDate（当前到期日）推进一步；若结果仍早于今天则继续推进
 * （与后端 compute_next_due_date 的「跳过已错过周期」行为一致）。
 */
export function nextRepeatOccurrence(
  rule: TodoRepeatRule,
  fromDate: string,
  today: string = localToday(),
): string | null {
  let from = parseLocalDate(fromDate);
  const current = parseLocalDate(today);
  if (!from || !current) return null;
  // 跳过今天之前的整周期，保留锚定星期与月内日。日期差按自然日算，不受夏令时影响。
  const interval = Math.max(1, rule.interval || 1);
  if (from < current && (rule.freq === 'monthly' || rule.freq === 'yearly')) {
    // 补齐时按原到期日锚定，跨过平年二月也不把闰日永久改为 28 日。
    const stride = rule.freq === 'yearly' ? interval * 12 : interval;
    if (rule.freq === 'yearly' || !rule.byMonthDay?.length) {
      rule = { ...rule, freq: 'monthly', interval: stride, byMonthDay: [from.getDate()] };
    }
    const months = (current.getFullYear() - from.getFullYear()) * 12 + current.getMonth() - from.getMonth();
    if (months > stride) from = addMonthsClamped(from, Math.floor((months - 1) / stride) * stride);
  } else if (from < current) {
    const stride = rule.freq === 'weekdays' ? 1 : rule.freq === 'weekly' ? interval * 7 : interval;
    const days = (Date.parse(today) - Date.parse(fromDate)) / 86_400_000;
    from = addDays(from, Math.floor((days - 1) / stride) * stride);
  }
  let next = stepRepeatDate(from, rule);
  while (next && next < current) {
    if (next <= from) return null;
    from = next;
    next = stepRepeatDate(from, rule);
  }
  if (next && next.getFullYear() > 9999) return null;
  if (next && rule.until && formatLocalDate(next) > rule.until) return null;
  return next ? formatLocalDate(next) : null;
}

// ============================================================================
// 展示态辅助类型（UI 层可选使用，纯新增，不影响既有契约）
// ============================================================================

/** 子任务完成进度聚合（供行内进度条/详情面板展示） */
export interface SubtaskProgress {
  /** 直接子任务总数（不含孙子级） */
  total: number;
  /** 已完成的直接子任务数 */
  completed: number;
  /** 0-100 整数百分比；total 为 0 时为 0 */
  percent: number;
}

/**
 * 计算某条待办的直接子任务完成进度。
 * `items` 为当前视图数据集；未加载子任务时返回 { total: 0, completed: 0, percent: 0 }。
 */
export function computeSubtaskProgress(items: TodoItem[], parentId: string): SubtaskProgress {
  let total = 0;
  let completed = 0;
  for (const item of items) {
    if (item.parentId !== parentId) continue;
    total += 1;
    if (item.status === 'completed') completed += 1;
  }
  return {
    total,
    completed,
    percent: total > 0 ? Math.round((completed / total) * 100) : 0,
  };
}

/** 回收站条目展示元数据（列表/清单通用） */
export interface TrashEntryMeta {
  /** 删除时刻（ISO 字符串，缺失表示脏数据） */
  deletedAt?: string;
  /** 已在回收站停留的整天数（不足一天为 0；deletedAt 非法时为 null） */
  daysInTrash: number | null;
}

/** 从回收站条目（TodoItem/TodoList 均可）提取展示元数据 */
export function getTrashEntryMeta(
  entry: Pick<TodoItem, 'deletedAt'> | Pick<TodoList, 'deletedAt'>,
  now: Date = new Date(),
): TrashEntryMeta {
  const deletedAt = entry.deletedAt;
  if (!deletedAt) return { deletedAt, daysInTrash: null };
  const ts = Date.parse(deletedAt);
  if (Number.isNaN(ts)) return { deletedAt, daysInTrash: null };
  const days = Math.floor((now.getTime() - ts) / 86_400_000);
  return { deletedAt, daysInTrash: Math.max(0, days) };
}
