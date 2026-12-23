/**
 * FocusHistorySection — 详情面板专注历史时间线
 *
 * - 头部：完成番茄数 + 总时长摘要，今日累计单独高亮；「开始专注」内联入口
 *   （调用 pomodoro store 公开 action，由父组件注入回调）
 * - 每条记录带时长条（以 25 分钟为满格基准，超出封顶），完成 success / 中断 destructive
 * - 日期显示为相对时间（今天/昨天/N 天前，7 天以外回退本地化日期）
 * - 超过 8 条内联展开全部（InlineReveal，不再是只读的「还有 N 条」死文案）
 */

import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CaretDown, CheckCircle, Play, X } from '@phosphor-icons/react';
import { cn } from '@/lib/utils';
import { DsButton } from '@/components/ui/DsButton';
import { formatLocalDateKey } from '@/shared/utils/localDate';
import type { PomodoroRecord } from '@/features/pomodoro';
import { InlineReveal } from './InlineReveal';

const DAY_MS = 86400000;
const VISIBLE_LIMIT = 8;
/** 时长条满格基准：一节标准番茄（25 分钟） */
const BAR_FULL_SECONDS = 25 * 60;

type TFunc = (key: string, options?: Record<string, unknown>) => string;

function relativeDayLabel(t: TFunc, date: Date, todayKey: string, locale: string): string {
  // 仅比较本地日期键，避免夏令时日长或设备回拨把次日误报成今天。
  const diffDays = (Date.parse(todayKey) - Date.parse(formatLocalDateKey(date))) / DAY_MS;
  if (diffDays === 0) return t('todo:dates.today');
  if (diffDays === 1) return t('todo:dates.yesterday');
  if (diffDays > 1 && diffDays < 7) return t('todo:detail.daysAgo', { count: diffDays });
  return date.toLocaleDateString(locale);
}

function formatDuration(t: TFunc, seconds: number): string {
  if (seconds < 60) return t('todo:pomodoro.stats.seconds', { value: Math.max(0, seconds) });
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60 ? ` ${t('todo:pomodoro.stats.seconds', { value: seconds % 60 })}` : '';
  if (minutes < 60) return t('todo:focusHistory.minutes', { count: minutes, seconds: remainder });
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const whole = rest === 0
    ? t('todo:detail.durationHours', { count: hours })
    : t('todo:detail.durationHoursMinutes', { hours, minutes: rest });
  return whole + remainder;
}

const RecordRow: React.FC<{ record: PomodoroRecord; t: TFunc; todayKey: string; locale: string }> = ({
  record, t, todayKey, locale,
}) => {
  const start = new Date(record.startTime);
  const completed = record.status === 'completed';
  const finishedEarly = completed && record.actualDuration < record.duration;
  const ratio = Math.min(1, Math.max(0.06, record.actualDuration / BAR_FULL_SECONDS));
  return (
    <div className="flex items-center gap-2 rounded-[var(--radius-shell-control)] px-1 py-1 text-sm text-muted-foreground transition-colors duration-150 hover:bg-[color:var(--interactive-hover)]">
      <span className="sr-only">{t(completed ? 'todo:status.completed' : 'todo:focusHistory.interrupted')}</span>
      {completed ? (
        <CheckCircle size={13} aria-hidden="true" className="flex-shrink-0 text-[color:hsl(var(--success))]" />
      ) : (
        <X size={13} aria-hidden="true" className="flex-shrink-0 text-[color:hsl(var(--destructive))]/70" />
      )}
      <time dateTime={record.startTime} className="min-w-0 basis-[7.5rem] text-xs [overflow-wrap:anywhere]">
        {relativeDayLabel(t, start, todayKey, locale)}
        <span className="ml-1.5 tabular-nums text-muted-foreground/70">
          {start.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}
        </span>
      </time>
      {/* 时长条：25 分钟满格封顶；中断节段用 destructive 淡色 */}
      <span
        className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-[color:var(--shell-workspace-border)]/60"
        role="presentation"
      >
        <span
          className={cn(
            'block h-full rounded-full transition-[width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
            completed
              ? 'bg-[color:hsl(var(--success))]/70'
              : 'bg-[color:hsl(var(--destructive))]/40',
          )}
          style={{ width: `${ratio * 100}%` }}
        />
      </span>
      <span className="min-w-0 text-right text-xs tabular-nums">
        {formatDuration(t, record.actualDuration)}
        {finishedEarly && (
          <span className="block text-muted-foreground">
            {t('todo:focusHistory.finishedEarly', { planned: formatDuration(t, record.duration) })}
          </span>
        )}
      </span>
    </div>
  );
};

export const FocusHistorySection: React.FC<{
  records: PomodoroRecord[];
  todayKey: string;
  /** 「开始专注」内联入口（父组件桥接 pomodoro store 的公开 start action） */
  onStartFocus?: () => void;
}> = ({ records, todayKey, onStartFocus }) => {
  const { t, i18n } = useTranslation(['todo']);
  const locale = i18n.language?.startsWith('zh') ? 'zh-CN' : 'en-US';
  const [expanded, setExpanded] = useState(false);

  const todaySeconds = useMemo(() => {
    // 与宿主 today_stats 按本地 created_at 归日一致，行内仍显示真实起始时刻。
    return records
      .filter((r) => formatLocalDateKey(new Date(r.createdAt || r.endTime || r.startTime)) === todayKey)
      .reduce((acc, r) => acc + r.actualDuration, 0);
  }, [records, todayKey]);

  if (records.length === 0) return null;

  const visible = records.slice(0, VISIBLE_LIMIT);
  const rest = records.slice(VISIBLE_LIMIT);

  return (
    <div className="space-y-1.5 min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-1.5 min-w-0">
        <span className="block min-w-0 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {t('todo:focusHistory.title')}
          <span className="ml-1.5 font-normal normal-case text-muted-foreground/70">
            {t('todo:focusHistory.summary', {
              count: records.filter((r) => r.status === 'completed').length,
              duration: formatDuration(t, records.reduce((acc, r) => acc + r.actualDuration, 0)),
            })}
          </span>
          {todaySeconds > 0 && (
            <span className="ml-1.5 font-normal normal-case text-[color:hsl(var(--success))]">
              {t('todo:focusHistory.todayTotal', { duration: formatDuration(t, todaySeconds) })}
            </span>
          )}
        </span>
        {onStartFocus && (
          <DsButton
            variant="ghost"
            size="sm"
            onClick={onStartFocus}
            title={t('todo:actions.startFocusSession')}
          >
            <Play size={12} />
            {t('todo:actions.startFocusSession')}
          </DsButton>
        )}
      </div>
      <div className="space-y-0.5">
        {visible.map((record) => (
          <RecordRow key={record.id} record={record} t={t} todayKey={todayKey} locale={locale} />
        ))}
        {rest.length > 0 && (
          <>
            <InlineReveal open={expanded}>
              <div className="space-y-0.5">
                {rest.map((record) => (
                  <RecordRow key={record.id} record={record} t={t} todayKey={todayKey} locale={locale} />
                ))}
              </div>
            </InlineReveal>
            <DsButton
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setExpanded((v) => !v)}
              aria-expanded={expanded}
              className="gap-1 text-xs text-muted-foreground"
            >
              <CaretDown
                size={11}
                className={cn(
                  'transition-transform duration-200 motion-reduce:transition-none',
                  expanded && 'rotate-180',
                )}
              />
              {expanded
                ? t('todo:focusHistory.showLess')
                : t('todo:focusHistory.more', { count: rest.length })}
            </DsButton>
          </>
        )}
      </div>
    </div>
  );
};

export default FocusHistorySection;
