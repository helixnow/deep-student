/**
 * 复习活动聚合
 *
 * 首选后端真实聚合命令 `fsrs_get_review_statistics`（完整 fsrs_review_logs
 * 统计：热力图 / 每日复习数 / 评分分布均为真值，source='stats'）。
 * 该命令不可用时回退到历史近似：用 `list_anki_library_cards` 返回的
 * 每张卡「最近一次复习」(latestReview) 做前端聚合（source='approx'）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { FsrsRating } from '../store/fsrsReviewStore';
import {
  DEFAULT_FSRS_DAY_ROLLOVER_HOUR,
  formatLogicalDateKey,
  shiftLocalDateKey,
} from '../store/localDate';

const PAGE_SIZE = 200;
const MAX_PAGES = 5;
const CACHE_TTL_MS = 30_000;
const STATS_WINDOW_DAYS = 366;

export type ReviewActivityStatus = 'loading' | 'ready' | 'unavailable';

export type ReviewActivitySource = 'stats' | 'approx';

export interface ReviewActivityData {
  /** 本地日期 key（YYYY-MM-DD）→ 当天复习数（stats=真实日志计数；approx=近似） */
  dayCounts: Map<string, number>;
  /** 各评分档计数（stats=窗口内全部评分；approx=每卡最近一次评分） */
  ratingCounts: Record<FsrsRating, number>;
  /** 未来 7 个学习日各卡已经排定的下一次学习或复习；近似模式没有该数据。 */
  scheduledForecast: Array<{ date: string; count: number }> | null;
  /** 参与评分分布统计的复习/卡片数 */
  ratedTotal: number;
  /** 卡片库总数（仅 approx 路径的后端分页 total） */
  totalCards: number | null;
  /** 实际扫描的卡片数（仅 approx 路径；超出扫描上限时 < totalCards） */
  sampledCards: number;
  /** 是否因扫描上限而截断（仅 approx 路径） */
  truncated: boolean;
  /** 数据来源：后端真实统计 / 前端近似聚合 */
  source: ReviewActivitySource;
}

export interface ReviewActivityState extends ReviewActivityData {
  status: ReviewActivityStatus;
  reload: (force?: boolean) => void;
}

export function localDayKey(date: Date): string {
  const y = date.getFullYear();
  const m = `${date.getMonth() + 1}`.padStart(2, '0');
  const d = `${date.getDate()}`.padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function addDays(date: Date, delta: number): Date {
  const next = new Date(date);
  next.setDate(next.getDate() + delta);
  return next;
}

/**
 * 当前连续学习天数：按 FSRS 逻辑学习日（默认凌晨 4 点日切）从当前学习日
 * （或当前学习日尚无记录时从前一个学习日）向前数连续活跃日。
 * `todayActive` 允许调用方用 `fsrs_get_stats.reviewsToday > 0` 补足
 * 「当前学习日复习过但尚未刷新日志聚合」的情况。
 */
export function computeCurrentStreak(
  activeDays: Set<string>,
  todayActive: boolean,
  options?: { dayRolloverHour?: number; now?: Date },
): number {
  const rolloverHour = options?.dayRolloverHour ?? DEFAULT_FSRS_DAY_ROLLOVER_HOUR;
  const logicalToday = formatLogicalDateKey(options?.now ?? new Date(), rolloverHour);
  const days = todayActive ? new Set(activeDays).add(logicalToday) : activeDays;
  let cursorKey = days.has(logicalToday) ? logicalToday : shiftLocalDateKey(logicalToday, -1);
  let streak = 0;
  while (days.has(cursorKey)) {
    streak += 1;
    cursorKey = shiftLocalDateKey(cursorKey, -1);
  }
  return streak;
}

/** 历史最长连续活跃天数（同样是基于近似活跃日集合）。 */
export function computeBestStreak(activeDays: Set<string>): number {
  if (activeDays.size === 0) return 0;
  const times = Array.from(activeDays)
    .map((key) => new Date(`${key}T00:00:00`).getTime())
    .filter((time) => Number.isFinite(time))
    .sort((a, b) => a - b);
  const dayMs = 24 * 60 * 60 * 1000;
  let best = 0;
  let run = 0;
  let previous: number | null = null;
  for (const time of times) {
    // 用日历差而非精确毫秒差，避免夏令时导致 23/25 小时的间隔误判
    const gapDays = previous == null ? null : Math.round((time - previous) / dayMs);
    run = gapDays === 1 ? run + 1 : 1;
    if (run > best) best = run;
    previous = time;
  }
  return best;
}

function emptyRatingCounts(): Record<FsrsRating, number> {
  return { 1: 0, 2: 0, 3: 0, 4: 0 };
}

function emptyData(): ReviewActivityData {
  return {
    dayCounts: new Map(),
    scheduledForecast: null,
    ratingCounts: emptyRatingCounts(),
    ratedTotal: 0,
    totalCards: null,
    sampledCards: 0,
    truncated: false,
    source: 'approx',
  };
}

function readFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

function normalizeRolloverHour(dayRolloverHour?: number): number {
  if (typeof dayRolloverHour === 'number' && Number.isFinite(dayRolloverHour)) {
    return Math.min(23, Math.max(0, Math.floor(dayRolloverHour)));
  }
  return DEFAULT_FSRS_DAY_ROLLOVER_HOUR;
}

function ingestItem(
  item: unknown,
  data: ReviewActivityData,
  dayRolloverHour: number = DEFAULT_FSRS_DAY_ROLLOVER_HOUR,
): void {
  if (!item || typeof item !== 'object') return;
  const latest = (item as Record<string, unknown>).latestReview;
  if (!latest || typeof latest !== 'object') return;
  const row = latest as Record<string, unknown>;
  if (typeof row.reviewedAt === 'string' && row.reviewedAt.trim()) {
    const reviewedAt = new Date(row.reviewedAt);
    if (!Number.isNaN(reviewedAt.getTime())) {
      const key = formatLogicalDateKey(reviewedAt, dayRolloverHour);
      data.dayCounts.set(key, (data.dayCounts.get(key) ?? 0) + 1);
    }
  }
  const rating = readFiniteNumber(row.rating);
  if (rating === 1 || rating === 2 || rating === 3 || rating === 4) {
    data.ratingCounts[rating] += 1;
    data.ratedTotal += 1;
  }
}

/** 解析 fsrs_get_review_statistics 响应；结构不符合预期时返回 null（走近似回退）。 */
function parseRealStatistics(raw: unknown): ReviewActivityData | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const root = raw as Record<string, unknown>;
  const dailyReviews = root.dailyReviews ?? root.daily_reviews;
  const distribution = root.ratingDistribution ?? root.rating_distribution;
  if (!Array.isArray(dailyReviews)) return null;
  if (!distribution || typeof distribution !== 'object') return null;

  const data = emptyData();
  data.source = 'stats';
  data.truncated = false;
  for (const item of dailyReviews) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const date = typeof row.date === 'string' ? row.date : null;
    const total = readFiniteNumber(row.total);
    if (!date || total == null || total <= 0) continue;
    data.dayCounts.set(date, Math.floor(total));
  }
  if (Array.isArray(root.scheduledForecast)) {
    const rows = root.scheduledForecast.flatMap((item) => {
      const count = readFiniteNumber(item?.count);
      const date = item?.date;
      return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && count != null && count >= 0
        ? [{ date, count }]
        : [];
    });
    if (rows.length === 7) data.scheduledForecast = rows;
  }
  const dist = distribution as Record<string, unknown>;
  const readCount = (key: string): number => {
    const value = readFiniteNumber(dist[key]);
    return value != null && value > 0 ? Math.floor(value) : 0;
  };
  data.ratingCounts = {
    1: readCount('again'),
    2: readCount('hard'),
    3: readCount('good'),
    4: readCount('easy'),
  };
  const total = readFiniteNumber(dist.total);
  data.ratedTotal = total != null && total > 0
    ? Math.floor(total)
    : data.ratingCounts[1] + data.ratingCounts[2] + data.ratingCounts[3] + data.ratingCounts[4];
  return data;
}

async function fetchRealStatistics(): Promise<ReviewActivityData | null> {
  try {
    const raw = await invoke<unknown>('fsrs_get_review_statistics', {
      days: STATS_WINDOW_DAYS,
    });
    return parseRealStatistics(raw);
  } catch {
    return null;
  }
}

async function fetchActivity(dayRolloverHour: number): Promise<ReviewActivityData | null> {
  // 首选后端真实聚合；命令不可用（旧后端 / 失败）时回退近似路径
  const real = await fetchRealStatistics();
  if (real) return real;

  const data = emptyData();
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    let raw: unknown;
    try {
      raw = await invoke<unknown>('list_anki_library_cards', {
        request: { page, pageSize: PAGE_SIZE },
      });
    } catch {
      // 首页失败 → 数据源不可用；后续页失败 → 保留已有近似结果
      return page === 1 ? null : { ...data, truncated: true };
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return page === 1 ? null : { ...data, truncated: true };
    }
    const response = raw as Record<string, unknown>;
    const items = Array.isArray(response.items) ? response.items : null;
    if (!items) return page === 1 ? null : { ...data, truncated: true };
    const total = readFiniteNumber(response.total);
    if (total != null && total >= 0) data.totalCards = Math.floor(total);
    for (const item of items) ingestItem(item, data, dayRolloverHour);
    data.sampledCards += items.length;
    if (items.length < PAGE_SIZE) return data;
    if (data.totalCards != null && data.sampledCards >= data.totalCards) return data;
  }
  data.truncated = data.totalCards == null || data.sampledCards < data.totalCards;
  return data;
}

interface ActivityCache {
  data: ReviewActivityData | null;
  fetchedAt: number;
  dayRolloverHour: number;
}

let cache: ActivityCache | null = null;
let inFlight: { promise: Promise<ReviewActivityData | null>; dayRolloverHour: number } | null = null;

async function loadActivity(force: boolean, dayRolloverHour: number): Promise<ReviewActivityData | null> {
  if (
    !force
    && cache
    && cache.dayRolloverHour === dayRolloverHour
    && Date.now() - cache.fetchedAt < CACHE_TTL_MS
  ) {
    return cache.data;
  }
  if (!inFlight || inFlight.dayRolloverHour !== dayRolloverHour) {
    const promise = fetchActivity(dayRolloverHour)
      .then((data) => {
        cache = { data, fetchedAt: Date.now(), dayRolloverHour };
        return data;
      })
      .finally(() => {
        if (inFlight?.promise === promise) {
          inFlight = null;
        }
      });
    inFlight = { promise, dayRolloverHour };
  }
  return inFlight.promise;
}

/** 聚合复习活动；Today / Statistics 屏共享（模块级缓存 + 请求去重）。 */
export function useReviewActivity(
  dayRolloverHourOrOptions?: number | { dayRolloverHour?: number },
): ReviewActivityState {
  const dayRolloverHour = normalizeRolloverHour(
    typeof dayRolloverHourOrOptions === 'number'
      ? dayRolloverHourOrOptions
      : dayRolloverHourOrOptions?.dayRolloverHour,
  );
  const [status, setStatus] = useState<ReviewActivityStatus>('loading');
  const [data, setData] = useState<ReviewActivityData>(emptyData);
  const requestIdRef = useRef(0);
  const mountedRef = useRef(true);

  const reload = useCallback((force = false) => {
    const requestId = ++requestIdRef.current;
    setStatus((previous) => (previous === 'ready' ? 'ready' : 'loading'));
    void loadActivity(force, dayRolloverHour)
      .then((result) => {
        if (!mountedRef.current || requestId !== requestIdRef.current) return;
        if (result == null) {
          setStatus('unavailable');
          setData(emptyData());
        } else {
          setStatus('ready');
          setData(result);
        }
      })
      .catch(() => {
        if (!mountedRef.current || requestId !== requestIdRef.current) return;
        setStatus('unavailable');
        setData(emptyData());
      });
  }, [dayRolloverHour]);

  useEffect(() => {
    mountedRef.current = true;
    reload();
    return () => {
      mountedRef.current = false;
      requestIdRef.current += 1;
    };
  }, [reload]);

  return { status, reload, ...data };
}
