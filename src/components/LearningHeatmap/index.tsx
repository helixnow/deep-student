/**
 * 学习热力图组件 — 完全自绘实现（不依赖 @uiw/react-heat-map）
 *
 * 2026-07 重做：对齐 macOS 原生质感
 * - CSS Grid 自绘单元格，颜色直接走 hsl(var(--primary) / alpha)，主题切换零 JS
 * - 单例毛玻璃 tooltip（事件委托），替代逐格包裹的 CommonTooltip
 * - 细腻的 hover 缩放 / 今日光环 / 骨架屏
 */

import React, { useMemo, useState, useRef, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { DsButton } from '@/components/ui/DsButton';
import { useTranslation } from 'react-i18next';
import { useLearningHeatmap, type LearningActivity } from '../../hooks/useLearningHeatmap';
import { ArrowsClockwise, TrendUp, Calendar, Lightning, Pulse } from '@phosphor-icons/react';
import { cn } from '../../lib/utils';
import { CustomScrollArea } from '../custom-scroll-area';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { studyHeatLevel } from '@/features/study-time/studyLog';
import {
  computeHeatLevel,
  computeStudyTimeStats,
  formatLocalDateKey,
} from '@/utils/studyTimeTrackerAndHeatmap';
import { formatStudyDuration } from './formatStudyDuration';
import './LearningHeatmap.css';

export { formatStudyDuration };

// ============================================================================
// 类型定义
// ============================================================================

export interface LearningHeatmapProps {
  months?: number;
  className?: string;
  showLegend?: boolean;
  showStats?: boolean;
  /** 隐藏内部标题（由外层分组容器提供标题时使用） */
  hideTitle?: boolean;
}

/** 热力图口径：活动次数 / 学习时长 */
export type LearningHeatmapMetric = 'activity' | 'duration';

// ============================================================================
// 布局常量
// ============================================================================

const CELL = 11;
const GAP = 3;
/** 触屏：11px 格子无法点准，coarse 指针下放大格子/间距 */
const CELL_COARSE = 15;
const GAP_COARSE = 4;
/** 月份标签行高度 */
const MONTH_ROW_H = 18;
/** tooltip 半宽，用于水平方向 clamp（防止贴视口边缘被裁） */
const TOOLTIP_HALF_W = 110;

// ============================================================================
// 日期工具（全部本地时区，避免 ISO 字符串按 UTC 解析漂移一天）
// ============================================================================

function toDateKey(d: Date): string {
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

/** 后端返回 "YYYY-MM-DD"；宽容处理斜杠、时间后缀与不补零的变体 */
function normalizeDateKey(raw: string): string {
  const trimmed = raw.trim();
  const datePart = trimmed.split(/[T\s]/)[0] ?? trimmed;
  const parts = datePart.split(/[-/]/).map(Number);
  if (parts.length < 3 || parts.some(p => !Number.isFinite(p) || p <= 0)) return trimmed;
  const [y, m, d] = parts;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

const dateFormatterCache = new Map<string, Intl.DateTimeFormat>();
const formattedDateCache = new Map<string, string>();
const MAX_FORMATTED_DATE_CACHE = 1024;

function getDateFormatter(locale: string): Intl.DateTimeFormat {
  const normalizedLocale = locale || 'en-US';
  let formatter = dateFormatterCache.get(normalizedLocale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(normalizedLocale, {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      weekday: 'short',
    });
    dateFormatterCache.set(normalizedLocale, formatter);
  }
  return formatter;
}

function formatDate(dateKey: string, locale: string): string {
  const normalizedLocale = locale || 'en-US';
  const cacheKey = `${normalizedLocale}\u0000${dateKey}`;
  const cached = formattedDateCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const date = new Date(`${dateKey}T00:00:00`);
  if (Number.isNaN(date.getTime())) return dateKey;
  const formatted = getDateFormatter(normalizedLocale).format(date);
  if (formattedDateCache.size >= MAX_FORMATTED_DATE_CACHE) {
    formattedDateCache.clear();
  }
  formattedDateCache.set(cacheKey, formatted);
  return formatted;
}

// ============================================================================
// 网格模型：周日为每列首行（与 GitHub 一致），列 = 周
// ============================================================================

interface GridModel {
  /** weeks[weekIndex][dayOfWeek] */
  weeks: Date[][];
  /** 每月第一天所在的周列索引 */
  monthMarks: Array<{ weekIndex: number; month: number }>;
  today: Date;
}

function buildGrid(months: number, todayKey: string): GridModel {
  const today = new Date(`${todayKey}T00:00:00`);

  const start = new Date(today);
  start.setMonth(start.getMonth() - months);
  start.setDate(start.getDate() - start.getDay()); // 回退到周日对齐

  const weeks: Date[][] = [];
  const monthMarks: Array<{ weekIndex: number; month: number }> = [];
  const cursor = new Date(start);

  while (cursor <= today) {
    const week: Date[] = [];
    for (let i = 0; i < 7; i++) {
      week.push(new Date(cursor));
      if (cursor.getDate() === 1 && cursor <= today) {
        monthMarks.push({ weekIndex: weeks.length, month: cursor.getMonth() });
      }
      cursor.setDate(cursor.getDate() + 1);
    }
    weeks.push(week);
  }

  return { weeks, monthMarks, today };
}

// ============================================================================
// Tooltip
// ============================================================================

interface HoverState {
  dateKey: string;
  activity: LearningActivity | null;
  /** 视口坐标（tooltip 走 portal + fixed，避免被滚动容器裁剪） */
  left: number;
  top: number;
  placement: 'above' | 'below';
}

const DETAIL_KEYS = [
  'chatSessions',
  'chatMessages',
  'notesEdited',
  'textbooksOpened',
  'examsCreated',
  'translationsCreated',
  'essaysCreated',
  'ankiCardsCreated',
  'questionsAnswered',
] as const;

function HeatmapTooltip({ hover, metric }: { hover: HoverState; metric: LearningHeatmapMetric }) {
  const { t, i18n } = useTranslation('stats');
  const { activity, dateKey } = hover;
  const count = activity?.count ?? 0;
  const studySeconds = activity?.studySeconds ?? 0;

  if (metric === 'duration') {
    return createPortal(
      <div
        className={cn('lh-tooltip', hover.placement === 'below' && 'lh-tooltip-below')}
        style={{ left: hover.left, top: hover.top }}
        role="tooltip"
      >
        <div className="lh-tooltip-header">
          <span className="lh-tooltip-date">{formatDate(dateKey, i18n.language)}</span>
          {studySeconds > 0 && (
            <span className="lh-tooltip-badge">{formatStudyDuration(studySeconds, t)}</span>
          )}
        </div>
        {studySeconds > 0 ? (
          <div className="lh-tooltip-details">
            <div className="lh-tooltip-row">
              <span>{t('heatmap.duration.label')}</span>
              <span className="lh-tooltip-value">{formatStudyDuration(studySeconds, t)}</span>
            </div>
            {count > 0 && (
              <div className="lh-tooltip-row">
                <span>{t('heatmap.stats.totalActivities')}</span>
                <span className="lh-tooltip-value">{t('heatmap.tooltip.activitiesCount', { count })}</span>
              </div>
            )}
          </div>
        ) : (
          <div className="lh-tooltip-empty">{t('heatmap.duration.noRecord')}</div>
        )}
      </div>,
      document.body
    );
  }

  return createPortal(
    <div
      className={cn('lh-tooltip', hover.placement === 'below' && 'lh-tooltip-below')}
      style={{ left: hover.left, top: hover.top }}
      role="tooltip"
    >
      <div className="lh-tooltip-header">
        <span className="lh-tooltip-date">{formatDate(dateKey, i18n.language)}</span>
        {count > 0 && (
          <span className="lh-tooltip-badge">
            {t('heatmap.tooltip.activitiesCount', { count })}
          </span>
        )}
      </div>
      {count > 0 && activity ? (
        <div className="lh-tooltip-details">
          {DETAIL_KEYS.map(key =>
            activity.details[key] > 0 ? (
              <div key={key} className="lh-tooltip-row">
                <span>{t(`heatmap.details.${key}`)}</span>
                <span className="lh-tooltip-value">{activity.details[key]}</span>
              </div>
            ) : null
          )}
          {studySeconds > 0 && (
            <div className="lh-tooltip-row">
              <span>{t('heatmap.duration.label')}</span>
              <span className="lh-tooltip-value">{formatStudyDuration(studySeconds, t)}</span>
            </div>
          )}
        </div>
      ) : (
        <div className="lh-tooltip-empty">{t('heatmap.noActivity')}</div>
      )}
    </div>,
    document.body
  );
}

// ============================================================================
// 统计卡片
// ============================================================================

interface StatsCardProps {
  icon: React.ReactNode;
  label: string;
  value: number | string;
}

function StatsCard({ icon, label, value }: StatsCardProps) {
  return (
    <div className="flex flex-col gap-1 p-3 rounded-md hover:bg-[var(--interactive-hover)] transition-colors">
      <div className="flex items-center gap-2 text-muted-foreground">
        <span className="opacity-70">{icon}</span>
        <span className="text-xs font-medium">{label}</span>
      </div>
      <div className="text-2xl font-semibold tracking-tight text-foreground font-mono tabular-nums">
        {typeof value === 'number' ? value.toLocaleString() : value}
      </div>
    </div>
  );
}

// ============================================================================
// 骨架屏 — 用同规格网格做呼吸占位，避免加载完成后布局跳动
// ============================================================================

function HeatmapSkeleton({ weeksCount, cell, gap }: { weeksCount: number; cell: number; gap: number }) {
  return (
    <div className="lh-skeleton" style={{ paddingTop: MONTH_ROW_H }}>
      <div
        className="lh-grid"
        style={{
          gridTemplateRows: `repeat(7, ${cell}px)`,
          gridAutoColumns: `${cell}px`,
          gap,
        }}
      >
        {Array.from({ length: weeksCount * 7 }, (_, i) => (
          <div key={i} className="lh-cell lh-cell-skeleton" style={{ animationDelay: `${(i % 28) * 30}ms` }} />
        ))}
      </div>
    </div>
  );
}

// ============================================================================
// 主组件
// ============================================================================

export function LearningHeatmap({
  months = 12,
  className = '',
  showLegend = true,
  showStats = true,
  hideTitle = false,
}: LearningHeatmapProps) {
  const { t, i18n } = useTranslation('stats');
  const {
    data,
    loading,
    error,
    totalActivities,
    activeDays,
    maxCount,
    totalStudySeconds,
    studyDays,
    maxStudySeconds,
    refresh,
  } = useLearningHeatmap(months);
  const [metric, setMetric] = useState<LearningHeatmapMetric>('activity');

  const scrollRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<HoverState | null>(null);

  // 触屏：格子/间距放大便于点按；tooltip 改为点击显示（无 hover）
  const isCoarse = useMediaQuery('(pointer: coarse)');
  const cell = isCoarse ? CELL_COARSE : CELL;
  const gap = isCoarse ? GAP_COARSE : GAP;
  const step = cell + gap;

  const todayKey = toDateKey(new Date());
  const grid = useMemo(() => buildGrid(months, todayKey), [months, todayKey]);
  const orderedDateKeys = useMemo(
    () =>
      grid.weeks.flatMap((week) =>
        week.filter((day) => day <= grid.today).map((day) => toDateKey(day)),
      ),
    [grid],
  );
  const orderedDateIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    for (let i = 0; i < orderedDateKeys.length; i += 1) {
      map.set(orderedDateKeys[i], i);
    }
    return map;
  }, [orderedDateKeys]);
  const [focusedDateKey, setFocusedDateKey] = useState<string>(() => todayKey);
  const activeFocusDateKey = orderedDateIndexMap.has(focusedDateKey) ? focusedDateKey : todayKey;

  // 日期 → 活动索引
  const byDate = useMemo(() => {
    const map = new Map<string, LearningActivity>();
    for (const item of data) map.set(normalizeDateKey(item.date), item);
    return map;
  }, [data]);

  const durationSummary = useMemo(() => {
    const rows = data.map((item) => ({
      date: normalizeDateKey(item.date),
      seconds: item.studySeconds ?? 0,
    }));
    return computeStudyTimeStats(rows, formatLocalDateKey(grid.today));
  }, [data, grid.today]);

  /**
   * 色阶：0 = 空，1-4。活动口径按当日活动量相对峰值分档；
   * 时长口径用绝对刻度（15 / 45 / 90 分钟），避免每天 5 分钟也染成满格。
   */
  const levelOf = useCallback(
    (activity: LearningActivity | undefined) => {
      if (metric === 'duration') {
        const seconds = activity?.studySeconds ?? 0;
        if (!(seconds > 0)) return 0;
        return Math.max(1, computeHeatLevel(seconds) || studyHeatLevel(seconds));
      }
      const count = activity?.count ?? 0;
      if (count <= 0 || maxCount <= 0) return 0;
      return Math.min(4, Math.max(1, Math.ceil((count / maxCount) * 4)));
    },
    [maxCount, metric]
  );

  // 右侧额外留白，确保末月标签（如「11月」）及今日单元格外光环不被横向滚动容器裁切
  const contentWidth = grid.weeks.length * step - gap + 28;

  // 初始滚动到最新日期：放到 rAF 内执行，避免提交阶段读 scrollWidth 触发同步强制回流
  useEffect(() => {
    if (loading) return;
    const scrollToLatest = () => {
      const el = scrollRef.current;
      if (el) el.scrollLeft = el.scrollWidth;
    };
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      scrollToLatest();
      return;
    }
    const rafId = window.requestAnimationFrame(scrollToLatest);
    return () => window.cancelAnimationFrame(rafId);
  }, [loading, contentWidth]);

  /** 按单元格定位单例 tooltip（视口坐标 + portal，不受滚动容器裁剪） */
  const showTooltipFor = useCallback(
    (target: HTMLElement, dateKey: string) => {
      const rect = target.getBoundingClientRect();
      const rawLeft = rect.left + rect.width / 2;
      const left = Math.min(
        Math.max(rawLeft, TOOLTIP_HALF_W + 8),
        window.innerWidth - TOOLTIP_HALF_W - 8
      );
      // 贴近视口顶部时翻转到下方
      const placement: HoverState['placement'] = rect.top < 180 ? 'below' : 'above';
      setHover({
        dateKey,
        activity: byDate.get(dateKey) ?? null,
        left,
        top: placement === 'above' ? rect.top - 8 : rect.bottom + 8,
        placement,
      });
    },
    [byDate]
  );

  // 事件委托：hover 单元格显示 tooltip（触屏无 hover，改走下方 click 切换，避免 tap 合成 mouseover 与 click 互相打架）
  const handleGridOver = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (isCoarse) return;
      const target = e.target as HTMLElement;
      const dateKey = target.dataset?.date;
      if (!dateKey) return;
      showTooltipFor(target, dateKey);
    },
    [isCoarse, showTooltipFor]
  );

  const clearHover = useCallback(() => setHover(null), []);

  const cellAriaLabel = useCallback(
    (dateKey: string) => {
      const formattedDate = formatDate(dateKey, i18n.language);
      const act = byDate.get(dateKey);
      if (metric === 'duration') {
        const secs = act?.studySeconds ?? 0;
        return secs > 0
          ? t('heatmap.tooltip.cellAriaDuration', {
              date: formattedDate,
              duration: formatStudyDuration(secs, t),
            })
          : t('heatmap.tooltip.cellAriaDurationEmpty', { date: formattedDate });
      }
      const cnt = act?.count ?? 0;
      return cnt > 0
        ? t('heatmap.tooltip.cellAriaActivity', { date: formattedDate, count: cnt })
        : t('heatmap.tooltip.cellAriaActivityEmpty', { date: formattedDate });
    },
    [byDate, i18n.language, metric, t],
  );

  // 键盘聚焦漫游：Roving tabIndex + 方向键按天/按周移动，聚焦即显示精确日期与读数
  const handleGridFocus = useCallback(
    (e: React.FocusEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement;
      const dateKey = target.dataset?.date;
      if (!dateKey) return;
      setFocusedDateKey(dateKey);
      showTooltipFor(target, dateKey);
    },
    [showTooltipFor],
  );

  const handleGridBlur = useCallback(
    (e: React.FocusEvent<HTMLDivElement>) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
        clearHover();
      }
    },
    [clearHover],
  );

  const handleGridKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === 'Escape') {
        if (hover) {
          e.preventDefault();
          clearHover();
        }
        return;
      }
      const deltaMap: Record<string, number> = {
        ArrowLeft: -7,
        ArrowRight: 7,
        ArrowUp: -1,
        ArrowDown: 1,
      };
      const delta = deltaMap[e.key];
      if (delta === undefined || orderedDateKeys.length === 0) return;
      const curIdx = orderedDateIndexMap.get(activeFocusDateKey) ?? -1;
      const baseIdx = curIdx >= 0 ? curIdx : orderedDateKeys.length - 1;
      const nextIdx = Math.min(orderedDateKeys.length - 1, Math.max(0, baseIdx + delta));
      const nextKey = orderedDateKeys[nextIdx];
      if (!nextKey) return;
      e.preventDefault();
      setFocusedDateKey(nextKey);
      gridRef.current?.querySelector<HTMLElement>(`[data-date="${nextKey}"]`)?.focus();
    },
    [activeFocusDateKey, clearHover, hover, orderedDateIndexMap, orderedDateKeys],
  );

  // 缓存 365+ 单元格节点：hover 移动更新 tooltip 时绝不重绘整张热力图网格
  const gridCells = useMemo(
    () =>
      grid.weeks.map((week) =>
        week.map((day) => {
          if (day > grid.today) {
            return <div key={day.getTime()} className="lh-cell lh-cell-future" />;
          }
          const dateKey = toDateKey(day);
          return (
            <div
              key={dateKey}
              tabIndex={dateKey === activeFocusDateKey ? 0 : -1}
              aria-label={cellAriaLabel(dateKey)}
              className={cn(
                'lh-cell outline-none focus-visible:z-10 focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-1 motion-reduce:transition-none',
                dateKey === todayKey && 'is-today',
              )}
              data-level={levelOf(byDate.get(dateKey))}
              data-date={dateKey}
            />
          );
        }),
      ),
    [activeFocusDateKey, byDate, cellAriaLabel, grid, levelOf, todayKey],
  );

  // 触屏：点格子显示 tooltip，再点同格或空白处关闭
  const handleGridClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!isCoarse) return;
      const target = e.target as HTMLElement;
      const dateKey = target.dataset?.date;
      if (!dateKey || hover?.dateKey === dateKey) {
        setHover(null);
        return;
      }
      showTooltipFor(target, dateKey);
    },
    [isCoarse, hover?.dateKey, showTooltipFor]
  );

  // 触屏下点击网格外任意处关闭 tooltip
  useEffect(() => {
    if (!hover || !isCoarse) return;
    const onDocPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('.lh-grid') || target?.closest?.('.lh-tooltip')) return;
      setHover(null);
    };
    document.addEventListener('pointerdown', onDocPointerDown);
    return () => document.removeEventListener('pointerdown', onDocPointerDown);
  }, [hover, isCoarse]);

  const weekLabels: Array<string | null> = [
    null, t('calendar.weekMon'), null, t('calendar.weekWed'), null, t('calendar.weekFri'), null,
  ];

  if (error) {
    return (
      <div className={cn('py-8 flex flex-col items-center justify-center text-muted-foreground/50', className)}>
        <span className="text-xs mb-3">{t('heatmap.error', { error })}</span>
        <DsButton
          variant="ghost"
          size="sm"
          onClick={refresh}
          className="!px-3 !py-1.5 !h-auto text-xs font-medium hover:bg-[var(--interactive-hover)]"
        >
          <ArrowsClockwise size={12} />
          {t('heatmap.retry')}
        </DsButton>
      </div>
    );
  }

  const currentActiveDays = metric === 'duration' ? studyDays : activeDays;

  return (
    <div className={cn('flex flex-col', className)}>
      {/* 标题 + 口径切换（活动 / 时长） */}
      <div className={cn('flex items-center gap-2 mb-4 pl-1', hideTitle ? 'justify-end' : 'justify-between')}>
        {!hideTitle && (
          <div className="flex items-center gap-2 min-w-0">
            <Pulse size={16} className="text-muted-foreground/70" />
            <h3 className="font-medium text-sm text-foreground/80">{t('heatmap.title')}</h3>
          </div>
        )}
        <SegmentedControl<LearningHeatmapMetric>
          size="compact"
          ariaLabel={t('heatmap.metric.label')}
          value={metric}
          itemClassName="min-h-8 sm:min-h-0"
          onValueChange={(next) => {
            setMetric(next);
            setHover(null);
          }}
          options={[
            { value: 'activity', label: t('heatmap.metric.activity') },
            { value: 'duration', label: t('heatmap.metric.duration') },
          ]}
        />
      </div>

      {/* 统计卡片 */}
      {showStats && !loading && (
        metric === 'duration' ? (
          <div className="mb-6 space-y-2">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <StatsCard icon={<TrendUp size={16} />} label={t('heatmap.duration.total')} value={formatStudyDuration(totalStudySeconds, t)} />
              <StatsCard icon={<Calendar size={16} />} label={t('heatmap.stats.activeDays')} value={studyDays} />
              <StatsCard icon={<Lightning size={16} />} label={t('heatmap.stats.maxDaily')} value={formatStudyDuration(maxStudySeconds, t)} />
            </div>
            <div
              data-testid="study-duration-extended-stats"
              data-current-streak={durationSummary.currentStreak}
              data-longest-streak={durationSummary.longestStreak}
              data-last7-active={durationSummary.last7DaysActiveDays}
              className="flex flex-wrap items-center gap-3 px-1 text-2xs font-mono tabular-nums text-muted-foreground"
            >
              <span className="font-mono tabular-nums">
                {t('heatmap.duration.currentStreak', {
                  count: durationSummary.currentStreak,
                })}
              </span>
              <span className="h-2.5 w-px bg-border/35" />
              <span className="font-mono tabular-nums">
                {t('heatmap.duration.longestStreak', {
                  count: durationSummary.longestStreak,
                })}
              </span>
              <span className="h-2.5 w-px bg-border/35" />
              <span className="font-mono tabular-nums">
                {t('heatmap.duration.last7Active', {
                  count: durationSummary.last7DaysActiveDays,
                })}
              </span>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mb-6">
            <StatsCard icon={<TrendUp size={16} />} label={t('heatmap.stats.totalActivities')} value={totalActivities} />
            <StatsCard icon={<Calendar size={16} />} label={t('heatmap.stats.activeDays')} value={activeDays} />
            <StatsCard icon={<Lightning size={16} />} label={t('heatmap.stats.maxDaily')} value={maxCount} />
          </div>
        )
      )}

      {/* 新用户初期 0 天 / 1–3 天正向鼓励条 */}
      {!loading && currentActiveDays === 0 && (
        <div
          data-testid="heatmap-onboarding-banner"
          className="ui-rise-in motion-reduce:animate-none mb-4 flex flex-col gap-0.5 rounded-lg border border-primary/15 bg-primary/[0.04] px-3.5 py-2.5"
        >
          <span className="text-xs font-medium text-foreground">
            {t('heatmap.onboarding.zeroTitle')}
          </span>
          <span className="text-xs text-muted-foreground">
            {metric === 'duration'
              ? t('heatmap.onboarding.zeroDurationHint')
              : t('heatmap.onboarding.zeroActivityHint')}
          </span>
        </div>
      )}
      {!loading && currentActiveDays > 0 && currentActiveDays <= 3 && (
        <div
          data-testid="heatmap-onboarding-banner"
          className="ui-rise-in motion-reduce:animate-none mb-4 flex items-center gap-2 rounded-lg border border-[color:hsl(var(--success))]/20 bg-[color:hsl(var(--success))]/[0.05] px-3 py-2 text-xs text-muted-foreground"
        >
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[color:hsl(var(--success))]" aria-hidden="true" />
          <span>{t('heatmap.onboarding.earlyStreakHint', { count: currentActiveDays })}</span>
        </div>
      )}

      {/* 热力图主体：左侧固定星期标签 + 右侧可横滚网格 */}
      <div className="flex items-start gap-2 min-w-0">
        {/* 星期标签（不随内容滚动） */}
        <div
          className="lh-week-labels shrink-0 flex flex-col"
          style={{ paddingTop: MONTH_ROW_H, gap }}
          aria-hidden="true"
        >
          {weekLabels.map((label, i) => (
            <div key={i} style={{ height: cell, lineHeight: `${cell}px` }}>
              {label ?? ''}
            </div>
          ))}
        </div>

        <CustomScrollArea
          viewportRef={scrollRef}
          viewportProps={{ onScroll: clearHover }}
          className="lh-scroll min-w-0 flex-1"
          viewportClassName="px-1 pb-2"
          orientation="horizontal"
        >
          {loading ? (
            <HeatmapSkeleton weeksCount={grid.weeks.length} cell={cell} gap={gap} />
          ) : (
            <div className="lh-content relative w-max" style={{ width: contentWidth }}>
              {/* 月份标签 */}
              <div className="lh-month-labels" style={{ height: MONTH_ROW_H }} aria-hidden="true">
                {grid.monthMarks.map(({ weekIndex, month }) => (
                  <span key={`${weekIndex}-${month}`} style={{ left: weekIndex * step }}>
                    {t(`calendar.month${month + 1}`)}
                  </span>
                ))}
              </div>

              {/* 网格 */}
              <div
                ref={gridRef}
                className="lh-grid"
                style={{
                  gridTemplateRows: `repeat(7, ${cell}px)`,
                  gridAutoColumns: `${cell}px`,
                  gap,
                }}
                onMouseOver={handleGridOver}
                onMouseLeave={clearHover}
                onClick={handleGridClick}
                onFocus={handleGridFocus}
                onBlur={handleGridBlur}
                onKeyDown={handleGridKeyDown}
                role="group"
                aria-label={
                  metric === 'duration'
                    ? t('heatmap.duration.totalAria', { duration: formatStudyDuration(totalStudySeconds, t) })
                    : t('heatmap.totalActivities', { count: totalActivities })
                }
              >
                {gridCells}
              </div>

              {/* 单例 tooltip */}
              {hover && <HeatmapTooltip hover={hover} metric={metric} />}
            </div>
          )}
        </CustomScrollArea>
      </div>

      {/* 图例 + 分档刻度说明 */}
      {!loading && metric === 'duration' && (
        <div
          data-testid="study-duration-summary"
          className="mt-2 px-1 text-xs font-medium text-foreground/80"
        >
          {t('heatmap.duration.totalAria', {
            duration: formatStudyDuration(totalStudySeconds, t),
          })}
          <p className="mt-1 font-normal text-muted-foreground">{t('heatmap.duration.scope')}</p>
        </div>
      )}
      {showLegend && !loading && (
        <div
          className="mt-3 flex flex-wrap items-center justify-between gap-2 px-1"
          title={metric === 'duration' ? t('heatmap.duration.legendHint') : undefined}
        >
          <span
            data-testid="heatmap-legend-caption"
            className="text-2xs font-mono tabular-nums text-muted-foreground/70"
          >
            {metric === 'duration'
              ? t('heatmap.legend.durationScale')
              : maxCount > 0
                ? t('heatmap.legend.activityScalePeak', { peak: maxCount })
                : t('heatmap.legend.activityScale')}
          </span>
          <div className="ml-auto flex items-center gap-2">
            <span className="lh-legend-label">{t('heatmap.legend.less')}</span>
            <div className="flex" style={{ gap }}>
              {[0, 1, 2, 3, 4].map(level => {
                const levelLabel = t(
                  metric === 'duration'
                    ? `heatmap.legend.durationLevel${level}`
                    : `heatmap.legend.activityLevel${level}`,
                );
                return (
                  <div
                    key={level}
                    className="lh-cell"
                    data-level={level}
                    title={levelLabel}
                    aria-label={levelLabel}
                  />
                );
              })}
            </div>
            <span className="lh-legend-label">{t('heatmap.legend.more')}</span>
          </div>
        </div>
      )}
    </div>
  );
}

export default LearningHeatmap;
