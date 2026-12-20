/**
 * 数据图表面板 — macOS System Settings 风格
 *
 * 设置页「数据统计」标签页专用：
 * - 分组内嵌列表（grouped inset list）+ 组标题在容器外
 * - 顶部概览指标条 + 时间范围分段控件
 * - 活动趋势（面积图）/ 模型・模块分布（Screen Time 式横向条）
 * - 学习热力图并入分组容器
 */

import { useRefreshOnReturn } from '@/hooks/useRefreshOnReturn';
import { useSettingsShellStore, type StatsRange as RangeDays } from '@/stores/settingsShellStore';
import React, { startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from 'recharts';
import { ArrowsClockwise } from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import {
  computePromptCacheMetrics,
  sanitizeNonNegativeTokens,
  sanitizePositiveTokens,
} from '@/utils/promptCacheMetrics';
import { Skeleton } from '@/components/ui/shad/Skeleton';
import { DsButton } from '@/components/ui/DsButton';
import { SegmentedControl, type SegmentedControlOption } from '@/components/ui/SegmentedControl';
import { GroupTitle } from '@/components/settings/settingsTabPrimitives';
import { LearningHeatmap } from '@/components/LearningHeatmap';
import { useChatV2Stats, type DailyActivity } from '@/hooks/useChatV2Stats';
import {
  LlmUsageApi,
  type UsageSummary,
  type UsageTrendPoint,
  type ModelSummary,
  type CallerTypeSummary,
} from '@/api/llmUsageApi';

// ============================================================================
// 样式常量
// ============================================================================

/** 与设置本体一致的分组容器：无描边、圆角灰填充（bg-muted） */
const GROUP_BOX_CLASS =
  'overflow-hidden rounded-2xl bg-muted';

const KPI_GRID_CLASS = cn(
  'grid grid-cols-2 [@container_(min-width:560px)]:grid-cols-4',
  '[&>*]:border-border/50',
  '[@container_(max-width:559.98px)]:[&>*:nth-child(even)]:border-l [@container_(max-width:559.98px)]:[&>*:nth-child(n+3)]:border-t',
  '[@container_(min-width:560px)]:[&>*:not(:first-child)]:border-l',
);

const TOOLTIP_CONTENT_STYLE: React.CSSProperties = {
  background: 'hsl(var(--popover))',
  border: '1px solid hsl(var(--border) / 0.6)',
  borderRadius: '10px',
  fontSize: '12px',
  boxShadow: '0 8px 24px -6px hsl(var(--foreground) / 0.15)',
  padding: '8px 12px',
};

// ============================================================================
// 工具函数
// ============================================================================

const formatCompactNumber = (num: number): string => {
  if (!Number.isFinite(num)) return '0';
  if (num >= 1000000) return `${(num / 1000000).toFixed(1)}M`;
  if (num >= 1000) return `${(num / 1000).toFixed(1)}k`;
  return num.toString();
};

const formatPercentage = (numerator: number, denominator: number): string | null => {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) {
    return null;
  }
  const percentage = (numerator / denominator) * 100;
  if (percentage <= 0) return '0';
  if (percentage < 0.1) return '<0.1';
  return percentage.toFixed(1);
};

const formatModelName = (modelId: string, t: (key: string) => string): string => {
  if (!modelId) return t('unknown_model');
  if (modelId.startsWith('f_')) return t('custom_config');
  if (modelId.includes('/')) {
    const parts = modelId.split('/');
    return parts[parts.length - 1];
  }
  return modelId;
};

const getCallerDisplayName = (callerType: string, t: (key: string) => string): string => {
  const key = `callerTypes.${callerType}`;
  const translated = t(key);
  return translated !== key ? translated : callerType;
};

const formatDuration = (ms: number | undefined): string => {
  if (!ms) return '-';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
};

const formatLocalDateYmd = (date: Date): string => {
  const year = String(date.getFullYear()).padStart(4, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

/** 统一成 YYYY-MM-DD（本地时区），避免跨年时按「月-日」误合并或 UTC 零点偏移 */
const normalizeDateLabel = (value: string): string | null => {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return formatLocalDateYmd(parsed);
};

// ============================================================================
// 布局原子：分组容器 / 属性行 / 概览指标
// ============================================================================

const Group: React.FC<{
  title?: React.ReactNode;
  right?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  boxClassName?: string;
}> = ({ title, right, children, className, boxClassName }) => (
  <section className={cn('min-w-0', className)}>
    {(title || right) && (
      <GroupTitle title={title ?? ''} actions={right} />
    )}
    <div className={cn(GROUP_BOX_CLASS, boxClassName)}>{children}</div>
  </section>
);

const Row: React.FC<{
  label: React.ReactNode;
  value: React.ReactNode;
  sub?: React.ReactNode;
}> = ({ label, value, sub }) => (
  <div className="flex min-h-[38px] flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 px-4 py-2">
    <span className="min-w-0 text-sm text-foreground">{label}</span>
    <span className="ml-auto flex min-w-0 max-w-full flex-wrap items-baseline justify-end gap-x-1.5 gap-y-0.5 text-right text-sm tabular-nums text-muted-foreground">
      <span className="shrink-0">{value}</span>
      {sub != null && (
        <>
          {' '}
          <span className="break-words text-xs text-muted-foreground/60">{sub}</span>
        </>
      )}
    </span>
  </div>
);

const Metric: React.FC<{
  label: React.ReactNode;
  value: React.ReactNode;
  sub?: React.ReactNode;
}> = ({ label, value, sub }) => (
  <div className="min-w-0 px-4 py-3.5">
    <div className="truncate text-2xs font-medium text-muted-foreground">{label}</div>
    <div className="mt-1.5 text-xl font-semibold leading-none tracking-tight tabular-nums text-foreground">
      {value}
    </div>
    {sub != null && (
      <div className="mt-1.5 truncate text-2xs text-muted-foreground">{sub}</div>
    )}
  </div>
);

const LegendChip: React.FC<{ color: string; label: string }> = ({ color, label }) => (
  <span className="flex items-center gap-1.5 text-2xs text-muted-foreground">
    <span className="h-2 w-2 rounded-full" style={{ backgroundColor: color }} />
    {label}
  </span>
);

const EmptyState: React.FC<{ label: string; className?: string }> = ({ label, className }) => (
  <div className={cn('flex items-center justify-center text-xs text-muted-foreground', className)}>
    {label}
  </div>
);


// ============================================================================
// 活动趋势图
// ============================================================================

interface TrendChartProps {
  days: number;
  tokenData: UsageTrendPoint[] | null;
  sessionData: DailyActivity[];
  emptyLabel: string;
  tokensName: string;
  sessionsName: string;
}

const TrendChart: React.FC<TrendChartProps> = ({
  days,
  tokenData,
  sessionData,
  emptyLabel,
  tokensName,
  sessionsName,
}) => {
  const combinedData = useMemo(() => {
    const sessionMap = new Map<string, number>();
    for (const session of sessionData) {
      const normalized = normalizeDateLabel(session.date);
      if (normalized) sessionMap.set(normalized, session.sessions);
    }

    const tokensByDate = new Map<string, number>();
    for (const item of tokenData ?? []) {
      const date = normalizeDateLabel(item.timeLabel);
      if (date) tokensByDate.set(date, item.totalTokens);
    }

    // The API returns a rolling window. Use the same inclusive local dates as
    // the summary, including days with sessions but no model usage.
    const now = new Date();
    return Array.from({ length: days }, (_, i) => {
      const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1 + i);
      const key = formatLocalDateYmd(date);
      return {
        timeLabel: key.slice(5),
        totalTokens: tokenData === null ? null : tokensByDate.get(key) ?? 0,
        sessions: sessionMap.get(key) ?? null,
      };
    });
  }, [days, tokenData, sessionData]);

  if (!combinedData.some(point => point.totalTokens || point.sessions)) {
    return <EmptyState label={emptyLabel} className="h-[220px]" />;
  }

  return (
    <div className="h-[240px] w-full pb-2 pl-1 pr-4 pt-4">
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={combinedData} margin={{ top: 4, right: 0, left: -8, bottom: 0 }}>
          <defs>
            <linearGradient id="dcpTokenGradient" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="hsl(var(--primary))" stopOpacity={0.18} />
              <stop offset="100%" stopColor="hsl(var(--primary))" stopOpacity={0.01} />
            </linearGradient>
            <linearGradient id="dcpSessionGradient" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="hsl(var(--success))" stopOpacity={0.14} />
              <stop offset="100%" stopColor="hsl(var(--success))" stopOpacity={0.01} />
            </linearGradient>
          </defs>
          <CartesianGrid vertical={false} stroke="hsl(var(--border))" strokeOpacity={0.35} />
          <XAxis
            dataKey="timeLabel"
            tick={{ fill: 'hsl(var(--muted-foreground))', fontSize: 10, opacity: 0.75 }}
            axisLine={false}
            tickLine={false}
            dy={8}
            minTickGap={28}
          />
          <YAxis
            yAxisId="tokens"
            tick={{ fill: 'hsl(var(--muted-foreground))', fontSize: 10, opacity: 0.75 }}
            axisLine={false}
            tickLine={false}
            allowDecimals={false}
            tickFormatter={(v: number) => (v >= 1000 ? `${(v / 1000).toFixed(0)}k` : `${v}`)}
          />
          <YAxis
            yAxisId="sessions"
            orientation="right"
            width={32}
            tick={{ fill: 'hsl(var(--success))', fontSize: 10, opacity: 0.8 }}
            axisLine={false}
            tickLine={false}
            allowDecimals={false}
          />
          <Tooltip
            contentStyle={TOOLTIP_CONTENT_STYLE}
            labelStyle={{ color: 'hsl(var(--muted-foreground))', marginBottom: '4px', fontSize: '10px' }}
            itemStyle={{ fontWeight: 500 }}
            formatter={(value: number, name: string) => [value.toLocaleString(), name]}
            cursor={{ stroke: 'hsl(var(--muted-foreground))', strokeWidth: 1, strokeDasharray: '3 3', opacity: 0.3 }}
          />
          <Area
            yAxisId="tokens"
            type="monotone"
            dataKey="totalTokens"
            name={tokensName}
            stroke="hsl(var(--primary))"
            strokeWidth={1.5}
            fill="url(#dcpTokenGradient)"
            activeDot={{ r: 3.5, strokeWidth: 0, fill: 'hsl(var(--primary))' }}
            isAnimationActive={false}
          />
          <Area
            yAxisId="sessions"
            type="monotone"
            dataKey="sessions"
            name={sessionsName}
            stroke="hsl(var(--success))"
            strokeWidth={1.5}
            fill="url(#dcpSessionGradient)"
            connectNulls={false}
            activeDot={{ r: 3.5, strokeWidth: 0, fill: 'hsl(var(--success))' }}
            isAnimationActive={false}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
};

// ============================================================================
// 分布条形列表（Screen Time 风格）
// ============================================================================

interface BarListItem {
  name: string;
  value: number;
  percent: string | null;
  cacheHitPercent?: number | null;
}

const BarList: React.FC<{
  items: BarListItem[];
  emptyLabel: string;
  formatCacheRate?: (percent: number) => string;
}> = ({ items, emptyLabel, formatCacheRate }) => {
  if (items.length === 0) {
    return <EmptyState label={emptyLabel} className="h-[120px]" />;
  }

  const maxValue = Math.max(...items.map((item) => item.value), 1);

  return (
    <div className="py-1.5">
      {items.map((item) => (
        <div key={item.name} className="px-4 py-2" title={item.name}>
          <div className="mb-1.5 flex items-baseline justify-between gap-3">
            <span className="min-w-0 truncate text-sm text-foreground">{item.name}</span>
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
              {formatCompactNumber(item.value)}
              {item.percent != null && (
                <>
                  {' '}
                  <span className="ml-1.5 text-muted-foreground/60">{item.percent}%</span>
                </>
              )}
              {item.cacheHitPercent != null && formatCacheRate && (
                <>
                  {' '}
                  <span className="ml-1.5 text-muted-foreground/70">
                    {formatCacheRate(item.cacheHitPercent)}
                  </span>
                </>
              )}
            </span>
          </div>
          <div className="h-1 overflow-hidden rounded-full bg-background/60">
            <div
              className="h-full rounded-full bg-primary transition-[width] duration-500 ease-out"
              style={{ width: `${Math.max((item.value / maxValue) * 100, 2)}%` }}
            />
          </div>
        </div>
      ))}
    </div>
  );
};

// ============================================================================
// 主组件
// ============================================================================

export const DataChartsPanel: React.FC<{ className?: string; inSettings?: boolean }> = ({ className, inSettings }) => {
  // RUST-FIX(RF-W09-english-hardcoded-labels-localized): Rust 把活跃趋势图例的 “Tokens” 写死为英文，旁边的 “会话” 已本地化
  const { t } = useTranslation(['data', 'llm_usage', 'common', 'stats']);

  // 设置面板跨手机/桌面布局会重挂载。两个口径独立保留在设置会话中，
  // 数据总览单独打开时仍有自己的选择。
  const [localRange, setLocalRange] = useState<RangeDays>('30');
  const [localTrend, setLocalTrend] = useState<RangeDays>('30');
  const rangeDays = useSettingsShellStore(s => inSettings ? s.statsRange : localRange);
  const trendRange = useSettingsShellStore(s => inSettings ? s.statsTrendRange : localTrend);
  const setRangeDays = (value: RangeDays) => inSettings
    ? useSettingsShellStore.setState({ statsRange: value }) : setLocalRange(value);
  const setTrendRange = (value: RangeDays) => inSettings
    ? useSettingsShellStore.setState({ statsTrendRange: value }) : setLocalTrend(value);
  const [loading, setLoading] = useState(true);
  const [trendLoading, setTrendLoading] = useState(true);
  const [chartsReady, setChartsReady] = useState(false);
  const [loadedDays, setLoadedDays] = useState<number>();
  const [loadedTrendDays, setLoadedTrendDays] = useState<number>();
  const [usageFailed, setUsageFailed] = useState(false);
  const [trendFailed, setTrendFailed] = useState(false);
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [trends, setTrends] = useState<UsageTrendPoint[]>([]);
  const [byModel, setByModel] = useState<ModelSummary[]>([]);
  const [byCaller, setByCaller] = useState<CallerTypeSummary[]>([]);

  const days = Number(rangeDays);
  const trendDays = Number(trendRange);

  const llmReqSeqRef = useRef(0);
  const trendReqSeqRef = useRef(0);
  const hasMountedChartsRef = useRef(false);

  // 会话统计 + 与趋势范围等长的每日会话序列
  const chatStats = useChatV2Stats(false, 30000, trendDays);

  const loadLlmData = useCallback(async () => {
    const reqSeq = ++llmReqSeqRef.current;
    try {
      setLoading(true);
      setUsageFailed(false);

      const now = new Date();
      const today = formatLocalDateYmd(now);
      // Usage queries include both local calendar dates, including today.
      const startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1));
      const start = formatLocalDateYmd(startDate);

      const [summaryData, modelData, callerData] = await Promise.all([
        LlmUsageApi.getSummary(start, today),
        LlmUsageApi.getByModel(start, today),
        LlmUsageApi.getByCaller(start, today),
      ]);

      if (reqSeq !== llmReqSeqRef.current) return;
      setSummary(summaryData);
      setByModel(modelData);
      setByCaller(callerData);
      setLoadedDays(days);
    } catch (err) {
      if (reqSeq !== llmReqSeqRef.current) return;
      console.error('[DataChartsPanel] Load error:', err);
      setUsageFailed(true);
    } finally {
      if (reqSeq === llmReqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [days]);

  const loadTrends = useCallback(async () => {
    const reqSeq = ++trendReqSeqRef.current;
    try {
      setTrendLoading(true);
      setTrendFailed(false);
      const trendsData = await LlmUsageApi.getTrends(trendDays, 'day');
      if (reqSeq !== trendReqSeqRef.current) return;
      setTrends(trendsData);
      setLoadedTrendDays(trendDays);
    } catch (err) {
      if (reqSeq !== trendReqSeqRef.current) return;
      console.error('[DataChartsPanel] Trend load error:', err);
      setTrendFailed(true);
    } finally {
      if (reqSeq === trendReqSeqRef.current) {
        setTrendLoading(false);
      }
    }
  }, [trendDays]);

  useRefreshOnReturn(() => { void loadLlmData(); void loadTrends(); });

  useEffect(() => {
    void loadLlmData();
  }, [loadLlmData]);

  useEffect(() => {
    void loadTrends();
  }, [loadTrends]);

  // 首帧先绘制指标卡与骨架，延迟一帧在 transition 中挂载 Recharts / 365 天热力图，
  // 避免初次切换到统计页时主线程阻塞；挂载后切换时间区间不再反复卸载重建热力图。
  useEffect(() => {
    if (hasMountedChartsRef.current) return;
    if (loading) {
      setChartsReady(false);
      return;
    }
    const markReady = () => {
      hasMountedChartsRef.current = true;
      startTransition(() => {
        setChartsReady(true);
      });
    };
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      markReady();
      return;
    }
    const rafId = window.requestAnimationFrame(markReady);
    return () => window.cancelAnimationFrame(rafId);
  }, [loading]);

  const tLlm = useCallback((key: string) => t(`llm_usage:${key}`), [t]);

  const modelItems = useMemo<BarListItem[]>(() => {
    // 合并相同显示名称的模型（同步汇总调用数、prompt/cached/write token）
    const merged = new Map<
      string,
      {
        value: number;
        promptTokens: number;
        cachedTokens: number;
        cacheWriteTokens: number;
        hasPromptData: boolean;
        hasCacheData: boolean;
      }
    >();
    byModel.forEach((m) => {
      const displayName = formatModelName(m.modelId, tLlm);
      const prev = merged.get(displayName) ?? {
        value: 0,
        promptTokens: 0,
        cachedTokens: 0,
        cacheWriteTokens: 0,
        hasPromptData: false,
        hasCacheData: false,
      };
      const nextCached = sanitizeNonNegativeTokens(m.cachedTokens);
      const nextWrite = sanitizePositiveTokens(m.cacheWriteTokens) ?? 0;
      const nextPrompt = sanitizeNonNegativeTokens(m.promptTokens);
      merged.set(displayName, {
        value: prev.value + Number(m.requestCount),
        promptTokens: prev.promptTokens + (nextPrompt ?? 0),
        cachedTokens: prev.cachedTokens + (nextCached ?? 0),
        cacheWriteTokens: prev.cacheWriteTokens + nextWrite,
        hasPromptData: prev.hasPromptData || nextPrompt !== undefined,
        hasCacheData: prev.hasCacheData || nextCached !== undefined,
      });
    });
    const total = Array.from(merged.values()).reduce((sum, entry) => sum + entry.value, 0);
    return Array.from(merged.entries())
      .sort((a, b) => b[1].value - a[1].value)
      .slice(0, 6)
      .map(([name, entry]) => {
        const metrics =
          entry.hasPromptData && entry.hasCacheData && entry.cachedTokens > 0
            ? computePromptCacheMetrics(entry.promptTokens, entry.cachedTokens, entry.cacheWriteTokens)
            : null;
        return {
          name,
          value: entry.value,
          percent: formatPercentage(entry.value, total),
          cacheHitPercent: metrics ? metrics.hitPercent : null,
        };
      });
  }, [byModel, tLlm]);

  const callerItems = useMemo<BarListItem[]>(() => {
    const total = byCaller.reduce((sum, c) => sum + Number(c.requestCount), 0);
    return [...byCaller]
      .sort((a, b) => Number(b.requestCount) - Number(a.requestCount))
      .slice(0, 8)
      .map((c) => {
        const localized = c.callerType ? getCallerDisplayName(c.callerType, tLlm) : '';
        const hasLocalized =
          Boolean(c.callerType) &&
          Boolean(localized) &&
          localized !== c.callerType &&
          localized !== `callerTypes.${c.callerType}` &&
          localized !== `llm_usage:callerTypes.${c.callerType}`;
        const name = hasLocalized
          ? localized
          : c.displayName === '文本嵌入'
            ? getCallerDisplayName('embedding', tLlm)
            : c.displayName === '其他'
              ? getCallerDisplayName('other', tLlm)
              : c.displayName || localized;
        const cachedTokens = sanitizePositiveTokens(c.cachedTokens);
        const promptTokens = sanitizeNonNegativeTokens(c.promptTokens);
        const metrics =
          cachedTokens !== undefined && promptTokens !== undefined
            ? computePromptCacheMetrics(promptTokens, cachedTokens, c.cacheWriteTokens)
            : null;
        return {
          name,
          value: Number(c.requestCount),
          percent: formatPercentage(Number(c.requestCount), total),
          cacheHitPercent: metrics ? metrics.hitPercent : null,
        };
      });
  }, [byCaller, tLlm]);

  const formatCacheRate = useCallback(
    (percent: number) => t('llm_usage:summary.cacheRateInline', { percent: Math.round(percent) }),
    [t],
  );

  const summaryCacheMetrics = useMemo(() => {
    const rawPrompt = sanitizeNonNegativeTokens(summary?.totalPromptTokens);
    if (rawPrompt === undefined) {
      return null;
    }
    const safeCached = sanitizeNonNegativeTokens(summary?.totalCachedTokens) ?? 0;
    return computePromptCacheMetrics(rawPrompt, safeCached, summary?.totalCacheWriteTokens);
  }, [summary]);

  const successRate = formatPercentage(
    Number(summary?.successRequests || 0),
    Number(summary?.totalRequests || 0)
  );

  const rangeOptions = useMemo<Array<SegmentedControlOption<RangeDays>>>(
    () => [
      { value: '7', label: t('data:charts_panel.range_7d') },
      { value: '30', label: t('data:charts_panel.range_30d') },
      { value: '90', label: t('data:charts_panel.range_90d') },
    ],
    [t]
  );

  const initialLoading = loading && !summary;
  const showUsage = loadedDays === days && !usageFailed;
  const sessionActivity = chatStats.error ? [] : chatStats.dailyActivity;
  const failure = (message: string, retry: () => void) => (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm text-foreground">
      <span>{message}</span>
      <DsButton variant="outline" size="sm" onClick={retry} className="max-md:min-h-11">
        <ArrowsClockwise size={14} className="mr-1.5" />
        {t('llm_usage:actions.retry')}
      </DsButton>
    </div>
  );

  return (
    <div className={cn('w-full [container-type:inline-size]', className)}>
      <div className="flex w-full flex-col gap-4 [@container_(min-width:560px)]:gap-6">
        {/* 工具栏：说明 + 时间范围 */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 [@container_(min-width:560px)]:gap-3">
        <p className="text-sm text-muted-foreground">
          {t('data:statistics_section_subtitle')}
        </p>
        <div className="flex w-full items-center gap-1.5 [@container_(min-width:560px)]:w-auto">
          <SegmentedControl<RangeDays>
            ariaLabel={t('data:charts_panel.range_label')}
            value={rangeDays}
            onValueChange={setRangeDays}
            options={rangeOptions}
            className="w-full [@container_(max-width:559.98px)]:w-full [@container_(min-width:560px)]:w-auto"
            itemClassName="flex-1 justify-center [@container_(min-width:560px)]:flex-initial"
          />
        </div>
      </div>

      {initialLoading || chatStats.loading ? (
        <div
          className="flex flex-col gap-4 [@container_(min-width:560px)]:gap-6"
          data-testid="stats-initial-skeleton"
          role="status"
          aria-busy="true"
        >
          {/* 首帧即渲染结构化指标卡框架与标题，杜绝白屏空帧 */}
          <Group>
            <div className={KPI_GRID_CLASS}>
              {[
                t('common:chat_stats.total_sessions'),
                t('common:chat_stats.total_messages'),
                t('llm_usage:summary.totalCalls'),
                t('llm_usage:summary.totalTokens'),
              ].map((label) => (
                <div key={label} className="min-w-0 px-4 py-3.5">
                  <div className="truncate text-xs font-medium text-muted-foreground">{label}</div>
                  <Skeleton className="mt-2 h-6 w-20 rounded-md bg-foreground/10" />
                  <Skeleton className="mt-2 h-3 w-28 rounded bg-foreground/[0.07]" />
                </div>
              ))}
            </div>
          </Group>

          <div className="grid grid-cols-1 gap-6 [@container_(min-width:640px)]:grid-cols-2">
            {[t('data:charts_panel.sessions_group'), t('data:charts_panel.llm_group')].map((title) => (
              <Group key={title} title={title}>
                <div className="divide-y divide-border/40">
                  {[0, 1, 2, 3].map((idx) => (
                    <div key={idx} className="flex min-h-[38px] items-center justify-between gap-4 px-4 py-1.5">
                      <Skeleton className="h-3.5 w-24 rounded bg-foreground/10" />
                      <Skeleton className="h-3.5 w-16 rounded bg-foreground/[0.08]" />
                    </div>
                  ))}
                </div>
              </Group>
            ))}
          </div>

          <Group title={t('llm_usage:activity_trend')}>
            <div className="h-[240px] p-4" data-testid="trend-chart-skeleton">
              <Skeleton className="h-full w-full rounded-md bg-foreground/[0.08]" />
            </div>
          </Group>

          <Group title={t('stats:heatmap.title')}>
            <div className="h-[180px] px-4 pb-3 pt-4" data-testid="heatmap-chart-skeleton">
              <Skeleton className="h-full w-full rounded-md bg-foreground/[0.08]" />
            </div>
          </Group>
        </div>
      ) : (
        <>
          {/* 概览指标条 */}
          {(!chatStats.error || showUsage) && <Group>
            <div className={KPI_GRID_CLASS}>
              {!chatStats.error && (
                <>
                  <Metric
                    label={t('common:chat_stats.total_sessions')}
                    value={chatStats.totalSessions.toLocaleString()}
                    sub={t('data:charts_panel.sessions_sub', {
                      active: chatStats.activeSessions.toLocaleString(),
                      archived: chatStats.archivedSessions.toLocaleString(),
                    })}
                  />
                  <Metric
                    label={t('common:chat_stats.total_messages')}
                    value={formatCompactNumber(chatStats.totalMessages)}
                    sub={t('data:charts_panel.messages_sub', {
                      user: formatCompactNumber(chatStats.userMessages),
                      ai: formatCompactNumber(chatStats.assistantMessages),
                    })}
                  />
                </>
              )}
              {showUsage && (
                <>
                  <Metric
                    label={t('llm_usage:summary.totalCalls')}
                    value={formatCompactNumber(Number(summary?.totalRequests || 0))}
                    sub={t('data:charts_panel.in_range', { days })}
                  />
                  <Metric
                    label={t('llm_usage:summary.totalTokens')}
                    value={formatCompactNumber(Number(summary?.totalTokens || 0))}
                    sub={t('llm_usage:summary.tokenBreakdown', {
                      prompt: formatCompactNumber(Number(summary?.totalPromptTokens || 0)),
                      completion: formatCompactNumber(Number(summary?.totalCompletionTokens || 0)),
                    })}
                  />
                </>
              )}
            </div>
          </Group>}

          {/* 会话 / 模型调用 明细分组 */}
          <div className="grid grid-cols-1 gap-6 [@container_(min-width:640px)]:grid-cols-2">
            <Group title={t('data:charts_panel.sessions_group')}>
              {chatStats.error ? failure(t('data:charts_panel.sessions_failed'), chatStats.refresh) : (
                <div className="divide-y divide-border/40">
                  <Row
                    label={t('common:chat_stats.active_sessions')}
                    value={chatStats.activeSessions.toLocaleString()}
                  />
                  <Row
                    label={t('common:chat_stats.archived_sessions')}
                    value={chatStats.archivedSessions.toLocaleString()}
                  />
                  <Row
                    label={t('common:chat_stats.recent_sessions')}
                    value={chatStats.recentSessions.toLocaleString()}
                  />
                  <Row
                    label={t('common:chat_stats.avg_messages')}
                    value={chatStats.avgMessagesPerSession}
                    sub={t('common:chat_stats.avg_messages_desc')}
                  />
                </div>
              )}
            </Group>
            <Group title={t('data:charts_panel.llm_group')}>
              {usageFailed ? failure(t('data:charts_panel.usage_failed', { days }), loadLlmData) : !showUsage ? (
                <Skeleton className="m-4 h-36 rounded-md bg-foreground/[0.08]" />
              ) : (
                <div className="divide-y divide-border/40">
                  <Row
                    label={t('llm_usage:summary.successRate')}
                    value={successRate ? `${successRate}%` : '-'}
                    sub={`${summary?.successRequests || 0} / ${summary?.totalRequests || 0}`}
                  />
                  <Row
                    label={t('llm_usage:summary.avgDuration')}
                    value={formatDuration(summary?.avgDurationMs)}
                    sub={t('llm_usage:summary.perRequestAvg')}
                  />
                  <Row
                    label={t('llm_usage:summary.promptTokens')}
                    value={formatCompactNumber(Number(summary?.totalPromptTokens || 0))}
                  />
                  <Row
                    label={t('llm_usage:summary.completionTokens')}
                    value={formatCompactNumber(Number(summary?.totalCompletionTokens || 0))}
                  />
                  <Row
                    label={t('llm_usage:summary.cacheHitRate')}
                    value={summaryCacheMetrics ? `${Math.round(summaryCacheMetrics.hitPercent)}%` : '—'}
                    sub={
                      summaryCacheMetrics
                        ? summaryCacheMetrics.cacheWriteTokens > 0
                          ? t('llm_usage:summary.cacheReuseSubWithWrite', {
                              cached: formatCompactNumber(summaryCacheMetrics.cachedTokens),
                              prompt: formatCompactNumber(summaryCacheMetrics.effectivePromptTokens),
                              write: formatCompactNumber(summaryCacheMetrics.cacheWriteTokens),
                            })
                          : t('llm_usage:summary.cacheReuseSub', {
                              cached: formatCompactNumber(summaryCacheMetrics.cachedTokens),
                              prompt: formatCompactNumber(summaryCacheMetrics.effectivePromptTokens),
                            })
                        : undefined
                    }
                  />
                </div>
              )}
            </Group>
          </div>

          {/* 活动趋势 — 独立时间范围控件，与顶部面板级控件解耦 */}
          <Group
            title={t('llm_usage:activity_trend')}
            right={
              <div className="flex w-full flex-col gap-2 [@container_(min-width:560px)]:w-auto [@container_(min-width:560px)]:flex-row [@container_(min-width:560px)]:items-center [@container_(min-width:560px)]:gap-3">
                <div className="flex items-center gap-3">
                  <LegendChip color="hsl(var(--primary))" label={t('llm_usage:tokens')} />
                  {!chatStats.error && <LegendChip color="hsl(var(--success))" label={t('llm_usage:sessions')} />}
                </div>
                <SegmentedControl<RangeDays>
                  ariaLabel={t('data:charts_panel.trend_range_label')}
                  value={trendRange}
                  onValueChange={setTrendRange}
                  size="compact"
                  options={rangeOptions}
                  className="w-full [@container_(max-width:559.98px)]:w-full [@container_(min-width:560px)]:w-auto"
                  itemClassName="flex-1 justify-center [@container_(min-width:560px)]:flex-initial"
                />
              </div>
            }
          >
            {trendFailed && failure(t('data:charts_panel.trend_failed', { days: trendDays }), loadTrends)}
            {trendFailed && !sessionActivity.some(day => day.sessions) ? null
              : !chartsReady || (!trendFailed && loadedTrendDays !== trendDays) ? (
              <div className="h-[240px] p-4" data-testid="trend-chart-skeleton">
                <Skeleton className="h-full w-full rounded-md bg-foreground/[0.08]" />
              </div>
            ) : (
              <div className={cn('transition-opacity', trendLoading && 'opacity-50')}>
                <TrendChart
                  days={trendDays}
                  tokenData={trendFailed ? null : trends}
                  sessionData={sessionActivity}
                  emptyLabel={t('llm_usage:no_data')}
                  tokensName={t('llm_usage:tokens')}
                  sessionsName={t('llm_usage:sessions')}
                />
              </div>
            )}
          </Group>

          {/* 模型 / 模块分布 */}
          {showUsage ? (
            <div className="grid grid-cols-1 gap-6 [@container_(min-width:760px)]:grid-cols-2">
              <Group title={t('llm_usage:model_distribution')}>
                <BarList
                  items={modelItems}
                  emptyLabel={t('llm_usage:no_data')}
                  formatCacheRate={formatCacheRate}
                />
              </Group>
              <Group title={t('llm_usage:module_stats')}>
                <BarList
                  items={callerItems}
                  emptyLabel={t('llm_usage:no_data')}
                  formatCacheRate={formatCacheRate}
                />
              </Group>
            </div>
          ) : null}
          {/* 学习热力图 */}
          <Group title={t('stats:heatmap.title')}>
            <div className="px-4 pb-3 pt-4">
              {chartsReady ? (
                <LearningHeatmap months={12} hideTitle showStats={false} showLegend />
              ) : (
                <div className="h-[180px]" data-testid="heatmap-chart-skeleton">
                  <Skeleton className="h-full w-full rounded-md bg-foreground/[0.08]" />
                </div>
              )}
            </div>
          </Group>
        </>
      )}
      </div>
    </div>
  );
};

export default DataChartsPanel;
