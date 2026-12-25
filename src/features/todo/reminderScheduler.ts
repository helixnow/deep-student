/**
 * 待办提醒调度器（应用级单例）
 *
 * 轮询后端「设置了提醒的待处理任务」，到点弹系统通知。
 * - reminder 为本地 datetime 字符串（YYYY-MM-DDTHH:MM），`new Date()` 按本地时区解析
 * - 已触发记录持久化到 localStorage，应用重启不重复提醒
 * - 宽限期（30 分钟）内的过期提醒逐条补发；超出宽限期的错过提醒聚合成一条
 *   「你错过了 N 条提醒」的汇总通知一次性补发（不再静默吞掉，也不轰炸）
 * - 30s 轮询之外，对最近的下一条提醒设置精确 setTimeout（clamp 30 分钟），提醒准点触发
 * - 通过 tick 时间跳变检测睡眠恢复 / 系统节流恢复，恢复后立即检查并重算精确定时器
 * - 每日 7 点后第一次检查时发送今日到期任务汇总
 * - 非 Tauri 环境 / 通知权限缺失时静默退化
 */

import i18n from '@/i18n';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { isAndroidMobileShell } from '@/utils/platform';
import { initNotificationRouting } from '@/utils/notificationRouting';
import { listReminderItems, listTodayItems } from './api';
import { wallClockReminderOffset } from './components/main/detail/quickOptions';
import type { TodoItem } from './types';

const CHECK_INTERVAL_MS = 30_000;
/** 到点提醒的即时窗口：此窗口内的过期提醒按普通到点提醒逐条发送 */
const GRACE_MS = 30 * 60 * 1000;
const FIRED_STORAGE_KEY = 'todo-reminders-fired-v1';
/** fired 记录按触发时间保留 30 天，过期清理；容量上限仅作兜底 */
const FIRED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const FIRED_CAP = 1000;
/** ★ 3.1 每日到期汇总：记录最近一次汇总的本地日期（YYYY-MM-DD） */
const DAILY_DIGEST_STORAGE_KEY = 'todo-daily-digest-date-v1';
/** 早间汇总从该小时起触发（避免凌晨打扰） */
const DAILY_DIGEST_FROM_HOUR = 7;
/** 学习到期早间汇总（卡片 / 错题 / 笔记三条复习线，与首页「今日学习」同口径） */
const LEARNING_DIGEST_STORAGE_KEY = 'learning-daily-digest-date-v1';
/** 精确定时器 clamp 上限：更远的提醒到点后重算（也天然覆盖睡眠期间的漂移） */
const EXACT_TIMER_MAX_MS = 30 * 60 * 1000;
/** 精确定时器附加缓冲：确保触发时提醒时间确实已过 */
const EXACT_TIMER_SLACK_MS = 500;
/** tick 间隔超过该阈值视为睡眠恢复 / 系统节流恢复 */
const WAKE_GAP_MS = CHECK_INTERVAL_MS * 2;
/** 汇总类通知正文最多列出的任务标题数 */
const DIGEST_TITLES_MAX = 3;

/** 数据变更触发的即时校准合并窗口 */
const DATA_CHANGED_DEBOUNCE_MS = 300;

let timer: ReturnType<typeof setInterval> | null = null;
let exactTimer: ReturnType<typeof setTimeout> | null = null;
let dataChangedTimer: ReturnType<typeof setTimeout> | null = null;
let reminderRevision = 0;
let checking = false;
/** 检查进行中又有触发请求（精确定时器到点/数据变更）：结束后立即补跑一次 */
let recheckRequested = false;
let lastTickAt = 0;
/** 非法 reminder 值只 warn 一次，避免每 30s 刷日志 */
const warnedInvalidReminders = new Set<string>();
// Retain acknowledged deliveries when the browser cannot persist them.
let unsavedDeliveries = new Map<string, number>();
// Android 每条在通知栏里可撤销的通知对应一组已送达任务，单条和摘要共用。
type AndroidDelivery = Array<[id: string, schedule: string]>;
let activeAndroidReminders: Map<string, AndroidDelivery> | undefined;

// ============================================================================
// 已触发记录（localStorage，键结构向后兼容）
// ============================================================================

/**
 * 已触发映射：`${itemId}@${reminder}` → 触发时间戳（ms）。
 * 同一任务改提醒时间后 key 变化，可再次触发。
 *
 * 存储格式 v2：`{ "v": 2, "entries": { key: firedAt } }`。
 * 兼容旧格式 v1（string[]）：读到数组时迁移，firedAt 记为迁移时刻。
 */
function loadFired(): Map<string, number> {
  const map = new Map(unsavedDeliveries);
  try {
    const raw = localStorage.getItem(FIRED_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (isAndroidMobileShell() && !activeAndroidReminders) {
      const groups = (parsed as { android?: unknown } | null)?.android;
      activeAndroidReminders = new Map();
      if (Array.isArray(groups)) {
        for (const group of groups) {
          if (!Array.isArray(group) || !group.length || !group.every((pair) =>
            Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && pair[0] &&
            typeof pair[1] === 'string'
          )) continue;
          activeAndroidReminders.set(androidTarget(group), group);
        }
      }
    }
    if (Array.isArray(parsed)) {
      // v1 迁移：旧记录已处理过，firedAt 记为当前时间，避免迁移后立即被过期清理再补发
      const migratedAt = Date.now();
      for (const entry of parsed) {
        if (typeof entry === 'string') map.set(entry, migratedAt);
      }
    } else if (parsed && typeof parsed === 'object') {
      const entries = (parsed as { entries?: unknown }).entries;
      if (entries && typeof entries === 'object') {
        for (const [key, at] of Object.entries(entries as Record<string, unknown>)) {
          if (typeof at === 'number' && Number.isFinite(at)) map.set(key, at);
        }
      }
    }
  } catch {
    // 解析失败时视为无记录（当次会话内存去重仍有效）
  }
  return map;
}

function saveFired(fired: Map<string, number>): void {
  const now = Date.now();
  let entries = [...fired].filter(([, at]) => now - at <= FIRED_RETENTION_MS);
  if (entries.length > FIRED_CAP) {
    entries.sort((a, b) => a[1] - b[1]);
    entries = entries.slice(-FIRED_CAP);
  }
  try {
    localStorage.setItem(
      FIRED_STORAGE_KEY,
      JSON.stringify({
        v: 2,
        entries: Object.fromEntries(entries),
        android: activeAndroidReminders?.size ? Array.from(activeAndroidReminders.values()) : undefined,
      }),
    );
    unsavedDeliveries.clear();
  } catch {
    unsavedDeliveries = new Map(entries);
  }
}

// ============================================================================
// 通知发送
// ============================================================================

let stopNotificationRouting: (() => void) | null = null;
let stopWakeListeners: (() => void) | null = null;

const TODO_TARGET_PREFIX = 'todo:';

/**
 * 点通知直达：到点提醒带 `todo:<id>` → 打开并选中那条待办；
 * 学习到期汇总带 `review:cards|mistakes|notes` → 直接进对应复习
 */
function openNotificationTarget(target: string): void {
  if (target.startsWith(TODO_TARGET_PREFIX)) {
    const itemId = target.slice(TODO_TARGET_PREFIX.length);
    if (itemId) void import('./openTodoItem').then(({ openTodoItem }) => openTodoItem(itemId));
    return;
  }
  const review = target.startsWith('review:') ? target.slice('review:'.length) : '';
  if (review !== 'cards' && review !== 'mistakes' && review !== 'notes') return;
  void import('@/features/learning-today/openTodayReview')
    .then(({ openTodayReviewTarget }) => openTodayReviewTarget(review));
}

// ★ 8.1 统一通知策略：到点提醒是用户主动设置的，force 绕过 background 前台拦截。
// 返回是否实际发出（策略拦截/权限缺失/非 Tauri 环境返回 false）
async function sendSystemNotification(title: string, body: string, target?: string): Promise<boolean> {
  const { sendSystemNotification: send } = await import('@/utils/systemNotification');
  return await send(title, body, target ? { force: true, target } : { force: true });
}

function reminderBody(item: TodoItem): string {
  if (item.dueDate) {
    const due = item.dueTime ? `${item.dueDate} ${item.dueTime}` : item.dueDate;
    return i18n.t('todo:reminder.notificationBodyWithDue', { due });
  }
  return i18n.t('todo:reminder.notificationBody');
}

/** 汇总通知正文：最多列 3 个标题，超出部分折叠为「另有 N 条」 */
function digestBody(items: TodoItem[], moreKey: string): string {
  const titles = items
    .slice(0, DIGEST_TITLES_MAX)
    .map((item) => item.title)
    .join(i18n.t('todo:reminder.titleJoin'));
  return items.length > DIGEST_TITLES_MAX
    ? i18n.t(moreKey, { titles, rest: items.length - DIGEST_TITLES_MAX })
    : titles;
}

/** 错过提醒聚合补发：启动/唤醒后一次性通知，避免逐条轰炸；只错过一条时点开直达它 */
async function sendMissedDigest(missed: TodoItem[]): Promise<boolean> {
  return await sendSystemNotification(
    i18n.t('todo:reminder.missedTitle', { count: missed.length }),
    digestBody(missed, 'todo:reminder.missedBodyMore'),
    missed.length === 1 ? `${TODO_TARGET_PREFIX}${missed[0].id}` :
      isAndroidMobileShell() ? TODO_TARGET_PREFIX : undefined,
  );
}

/**
 * reminder（YYYY-MM-DDTHH:MM[:SS]）→ 本地时间戳。
 * 不用 `new Date(string)`——无时区后缀的 ISO 字符串在不同引擎/格式下
 * 可能按 UTC 解析，手动拆字段构造本地 Date；溢出值（13 月、40 日等）判为非法。
 */
function parseLocalReminder(value: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!m) return NaN;
  const year = parseInt(m[1], 10);
  const month = parseInt(m[2], 10);
  const day = parseInt(m[3], 10);
  const hour = parseInt(m[4], 10);
  const minute = parseInt(m[5], 10);
  const second = m[6] ? parseInt(m[6], 10) : 0;
  if (month < 1 || month > 12 || day < 1 || day > new Date(year, month, 0).getDate() ||
      hour > 23 || minute > 59 || second > 59) return NaN;
  // 先验证日历字段，再按本地时区构造。春季跳过的 02:30 顺延至 03:30，
  // 保留原始提醒，这样下一期仍在 02:30 响起。
  return new Date(year, month - 1, day, hour, minute, second).getTime();
}

/**
 * 解析待办提醒的本地触发时间戳（ms）：
 * - reminderOffsetMinutes === null：显式固定时刻，严格按 parseLocalReminder(item.reminder) 解析，绝不按墙钟反推预设；
 * - 合法非负整数 reminderOffsetMinutes（含 0 与全天 09:00 锚点）：按 dueAt - offset * 60_000 计算；
 * - reminderOffsetMinutes === undefined：无列/旧行兼容路径，沿用 wallClockReminderOffset 推断预设；
 * - 负数/非整数等异常偏移：安全回退至 parseLocalReminder(item.reminder)。
 */
export function resolveReminderInstant(
  item: Pick<TodoItem, 'dueDate' | 'dueTime' | 'reminder' | 'reminderOffsetMinutes'>,
): number {
  if (!item.reminder) return NaN;
  const offset = item.reminderOffsetMinutes === undefined
    ? wallClockReminderOffset(item)
    : item.reminderOffsetMinutes;
  if (typeof offset === 'number' && Number.isInteger(offset) && offset >= 0 && item.dueDate) {
    const dueAt = parseLocalReminder(item.dueDate + 'T' + (item.dueTime || '09:00'));
    if (Number.isFinite(dueAt)) return dueAt - offset * 60_000;
  }
  return parseLocalReminder(item.reminder);
}

function androidSchedule(item: TodoItem): string {
  const at = resolveReminderInstant(item);
  const offset = item.reminderOffsetMinutes === undefined ? '' : String(item.reminderOffsetMinutes);
  return [item.reminder, item.dueDate, item.dueTime, offset, Number.isFinite(at) ? String(at) : ''].join('|');
}

// 空 ID 是 Android 多条摘要专用标签，点击只打开应用，不导航到某条任务。
function androidTarget(group: AndroidDelivery): string {
  return TODO_TARGET_PREFIX + (group.length === 1 ? group[0][0] : '');
}

function rememberAndroidDelivery(items: TodoItem[]): void {
  if (!isAndroidMobileShell()) return;
  const group: AndroidDelivery = items.map((item) => [item.id, androidSchedule(item)]);
  activeAndroidReminders ??= new Map();
  activeAndroidReminders.set(androidTarget(group), group);
}

async function reconcileAndroidReminders(items: TodoItem[]): Promise<boolean> {
  if (!isAndroidMobileShell() || !activeAndroidReminders?.size) return false;
  const current = new Map<string, string>();
  for (const item of items) {
    if (item.reminder) current.set(item.id, androidSchedule(item));
  }
  let changed = false;
  for (const [target, group] of activeAndroidReminders) {
    if (group.every(([id, schedule]) => current.get(id) === schedule)) continue;
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('plugin:notification|dismiss_todo', { target });
      activeAndroidReminders.delete(target);
      changed = true;
    } catch (error) {
      // 保留已投递的旧日程，下次校准再撤销；同标签新通知成功时会直接覆盖。
      console.warn('[TodoReminder] Cannot dismiss obsolete reminder', error);
    }
  }
  return changed;
}

function localDateString(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * ★ 3.1 每日到期早间汇总：每天 7 点后第一次检查时，如有今日到期任务发一条汇总通知。
 * 与到点提醒互补：没设提醒时间但有截止日期的任务也能被感知。
 */
async function checkDailyDueDigest(now: Date): Promise<void> {
  if (now.getHours() < DAILY_DIGEST_FROM_HOUR) return;

  const today = localDateString(now);
  try {
    if (localStorage.getItem(DAILY_DIGEST_STORAGE_KEY) === today) return;
  } catch {
    // localStorage 不可用时跳过（避免每 30s 轰炸）
    return;
  }

  try {
    // ★ 口径修复：todo_list_today 的 pending 含逾期（due_date <= today）。
    // 「今日到期汇总」只统计真正今天到期的任务——逾期任务有独立的
    // 启动时逾期汇总通知（useTodoStore.initialize），混入会重复且数目虚高
    const dueToday = (await listTodayItems(false)).filter((item) => item.dueDate === today);
    if (dueToday.length === 0) {
      // 无到期项也记录日期，当天不再查询
      localStorage.setItem(DAILY_DIGEST_STORAGE_KEY, today);
      return;
    }

    await sendSystemNotification(
      i18n.t('todo:dailyDigest.title', { count: dueToday.length }),
      digestBody(dueToday, 'todo:dailyDigest.bodyMore'),
    );
    // 发送尝试完成后才记录日期：查询/发送过程抛错时当天可在下个周期补发
    // （send 自身对权限缺失/策略禁止返回 false 不抛错，不会造成轰炸）
    localStorage.setItem(DAILY_DIGEST_STORAGE_KEY, today);
  } catch (e) {
    console.warn('[TodoReminder] Daily digest failed:', e);
  }
}

/**
 * 学习到期早间汇总：每天 7 点后第一次检查时，若有到期卡片 / 错题 / 笔记，发一条汇总。
 * 此前只有待办会提醒，FSRS 卡片、SM-2 错题与笔记复习日期到期都没人告诉学习者。
 */
export async function checkDailyLearningDigest(now: Date): Promise<void> {
  if (now.getHours() < DAILY_DIGEST_FROM_HOUR) return;
  const today = localDateString(now);
  try {
    if (localStorage.getItem(LEARNING_DIGEST_STORAGE_KEY) === today) return;
  } catch {
    return;
  }
  try {
    const { loadTodayLearning } = await import('@/features/learning-today/todayLearning');
    const due = await loadTodayLearning(now);
    const total = due.cards + due.mistakes + due.notes;
    if (total > 0) {
      // 非用户主动订阅的提醒：遵循全局通知策略（默认仅后台时通知；前台时首页「今日」已可见）
      const { sendSystemNotification: sendByPolicy } = await import('@/utils/systemNotification');
      await sendByPolicy(
        i18n.t('todo:learningDigest.title', { count: total, defaultValue: '今日有 {{count}} 项待复习' }),
        i18n.t('todo:learningDigest.body', {
          cards: due.cards,
          mistakes: due.mistakes,
          notes: due.notes,
          defaultValue: '卡片 {{cards}} 张、错题 {{mistakes}} 道、笔记 {{notes}} 篇',
        }),
        { target: `review:${due.cards > 0 ? 'cards' : due.mistakes > 0 ? 'mistakes' : 'notes'}` },
      );
    }
    localStorage.setItem(LEARNING_DIGEST_STORAGE_KEY, today);
  } catch (e) {
    console.warn('[TodoReminder] Learning digest failed:', e);
  }
}

// ============================================================================
// 核心检查与调度
// ============================================================================

/**
 * 精确定时器：对下一条最近的提醒设置 setTimeout，让提醒准点触发而不是最多晚 30s。
 * delay clamp 到 30 分钟上限——到点后 checkReminders 会重算下一次。
 */
function scheduleExactTimer(nextAt: number | null): void {
  if (exactTimer !== null) {
    clearTimeout(exactTimer);
    exactTimer = null;
  }
  // 调度器已停止或没有未来提醒时不设定时器
  if (timer === null || nextAt === null) return;
  const delay = Math.min(
    Math.max(nextAt - Date.now(), 0) + EXACT_TIMER_SLACK_MS,
    EXACT_TIMER_MAX_MS,
  );
  exactTimer = setTimeout(() => {
    exactTimer = null;
    void checkReminders();
  }, delay);
}

async function checkReminders(): Promise<void> {
  const owner = timer;
  if (owner === null) return;
  if (checking) {
    // 检查进行中到点的触发不能丢——本轮可能基于旧数据（如刚改完提醒时间），
    // 记录请求，当前轮结束后立即补跑，避免精确定时器的到点提醒被吞到下个 30s 周期
    recheckRequested = true;
    return;
  }
  checking = true;
  try {
    // ★ 3.1 每日到期早间汇总（独立于到点提醒，有自己的每日去重）
    await checkDailyDueDigest(new Date());
    if (timer !== owner) return;
    await checkDailyLearningDigest(new Date());
    if (timer !== owner) return;

    const revision = reminderRevision;
    const isCurrent = () => timer === owner && revision === reminderRevision;
    const items = await listReminderItems();
    // 查询在途时可能已改期、删除或完成。变更触发的下轮检查会读取最新计划。
    if (!isCurrent()) return;
    const fired = loadFired();
    let changed = await reconcileAndroidReminders(items);
    if (!isCurrent()) return;
    const now = Date.now();
    const dueNow: Array<{ item: TodoItem; key: string }> = [];
    const missed: Array<{ item: TodoItem; key: string }> = [];
    let nextAt: number | null = null;

    for (const item of items) {
      if (!item.reminder) continue;

      // 优先消费后端透传的三态提醒意图：null=固定时刻（绝不反推偏移）、number=相对分钟、undefined=兼容旧行反推。
      const legacyKey = `${item.id}@${item.reminder}`;
      const at = resolveReminderInstant(item);
      const key = item.reminderOffsetMinutes === undefined ? legacyKey : `${legacyKey}@${at}`;
      if (Number.isNaN(at)) {
        // 非法 reminder 值：跳过并 warn 一次（不写入 fired，修复后可正常触发）
        if (!warnedInvalidReminders.has(legacyKey)) {
          warnedInvalidReminders.add(legacyKey);
          console.warn('[TodoReminder] Invalid reminder value, skipped:', item.id, item.reminder);
        }
        continue;
      }

      if (fired.has(key) || (item.reminderOffsetMinutes === undefined && fired.has(legacyKey))) continue;

      if (at > now) {
        // 未到点：参与「下一条最近提醒」的精确定时
        if (nextAt === null || at < nextAt) nextAt = at;
        continue;
      }

      if (now - at <= GRACE_MS) {
        dueNow.push({ item, key });
      } else {
        // 超出宽限期的错过提醒：聚合补发，不再静默吞掉
        missed.push({ item, key });
      }
    }

    // Only a confirmed delivery counts. A denied permission may later be restored.
    for (const { item, key } of dueNow) {
      if (!isCurrent()) break;
      let sentOk = false;
      try {
        sentOk = await sendSystemNotification(
          i18n.t('todo:reminder.notificationTitle', { title: item.title }),
          reminderBody(item),
          `${TODO_TARGET_PREFIX}${item.id}`,
        );
      } catch {
        sentOk = false;
      }
      if (sentOk) {
        rememberAndroidDelivery([item]);
        fired.set(key, now);
        changed = true;
      }
    }

    if (isCurrent() && missed.length > 0) {
      const missedItems = missed.map((m) => m.item);
      let sentOk = false;
      try {
        sentOk = await sendMissedDigest(missedItems);
      } catch {
        sentOk = false;
      }
      if (sentOk) {
        rememberAndroidDelivery(missedItems);
        for (const { key } of missed) fired.set(key, now);
        changed = true;
      }
    }

    if (changed) saveFired(fired);
    if (isCurrent()) scheduleExactTimer(nextAt);
  } catch (e) {
    console.warn('[TodoReminder] Check failed:', e);
  } finally {
    checking = false;
    if (recheckRequested) {
      recheckRequested = false;
      // 调度器已停止则不补跑
      if (timer !== null) void checkReminders();
    }
  }
}

function onIntervalTick(): void {
  const now = Date.now();
  // 睡眠唤醒感知：tick 间隔明显超过周期视为睡眠/节流恢复，
  // 丢弃可能被冻结的精确定时器（本次 check 结束后按当前时间重算）
  if (lastTickAt > 0 && now - lastTickAt > WAKE_GAP_MS && exactTimer !== null) {
    clearTimeout(exactTimer);
    exactTimer = null;
  }
  lastTickAt = now;
  void checkReminders();
}

function onVisibilityChange(): void {
  if (document.visibilityState === 'visible') {
    void checkReminders();
  }
}

/**
 * 启动提醒调度器（幂等）。返回停止函数。
 * 在应用根组件挂载一次即可，覆盖全应用生命周期。
 */
export function initReminderScheduler(): () => void {
  if (timer !== null) {
    return stopReminderScheduler;
  }
  lastTickAt = Date.now();
  timer = setInterval(onIntervalTick, CHECK_INTERVAL_MS);
  stopWakeListeners = registerEventEntries([
    { target: 'document', type: 'visibilitychange', listener: onVisibilityChange },
    { target: 'window', type: 'focus', listener: onVisibilityChange },
  ]);
  stopNotificationRouting = initNotificationRouting(openNotificationTarget);
  // 启动即检查一次（错过的提醒在此聚合补发）
  void checkReminders();
  return stopReminderScheduler;
}

export function stopReminderScheduler(): void {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
  stopNotificationRouting?.();
  stopNotificationRouting = null;
  if (exactTimer !== null) {
    clearTimeout(exactTimer);
    exactTimer = null;
  }
  if (dataChangedTimer !== null) {
    clearTimeout(dataChangedTimer);
    dataChangedTimer = null;
  }
  stopWakeListeners?.();
  stopWakeListeners = null;
}

/**
 * 待办数据变更通知：立即触发一次提醒校准（短窗口合并连续变更）。
 * 供 store 在 create/update/toggle/delete 成功后调用；调度器未启动时为 no-op。
 */
export function notifyReminderDataChanged(): void {
  if (timer === null) return;
  reminderRevision += 1;
  if (dataChangedTimer !== null) clearTimeout(dataChangedTimer);
  dataChangedTimer = setTimeout(() => {
    dataChangedTimer = null;
    void checkReminders();
  }, DATA_CHANGED_DEBOUNCE_MS);
}
