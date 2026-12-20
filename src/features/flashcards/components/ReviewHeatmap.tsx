/**
 * GitHub 风格年度复习热力图（纯 CSS grid，无第三方图表库）。
 * 数据为「每张卡最近一次复习」的按日聚合近似，由调用方给出。
 */
import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { ScrollArea } from '@/components/ui/shad/ScrollArea';
import { formatLogicalDateKey } from '../store/localDate';
import { addDays, localDayKey } from '../hooks/useReviewActivity';

const WEEKS = 53;

interface HeatDay {
  key: string;
  date: Date;
  count: number;
  /** 0..4 强度档 */
  level: number;
  inRange: boolean;
}

export interface ReviewHeatmapProps {
  dayCounts: Map<string, number>;
  logicalTodayKey?: string;
}

function buildWeeks(dayCounts: Map<string, number>, logicalTodayKey: string): { weeks: HeatDay[][]; max: number } {
  const today = new Date(`${logicalTodayKey}T00:00:00`);
  // 周一为每列首行；末列为本周
  const mondayOffset = (today.getDay() + 6) % 7;
  const lastMonday = addDays(today, -mondayOffset);
  const firstMonday = addDays(lastMonday, -7 * (WEEKS - 1));

  let max = 0;
  const weeks: HeatDay[][] = [];
  for (let w = 0; w < WEEKS; w += 1) {
    const week: HeatDay[] = [];
    for (let d = 0; d < 7; d += 1) {
      const date = addDays(firstMonday, w * 7 + d);
      const key = localDayKey(date);
      const inRange = date.getTime() <= today.getTime();
      const count = inRange ? dayCounts.get(key) ?? 0 : 0;
      if (count > max) max = count;
      week.push({ key, date, count, level: 0, inRange });
    }
    weeks.push(week);
  }
  if (max > 0) {
    for (const week of weeks) {
      for (const day of week) {
        if (day.count > 0) {
          day.level = Math.max(1, Math.min(4, Math.ceil((day.count / max) * 4)));
        }
      }
    }
  }
  return { weeks, max };
}

export const ReviewHeatmap: React.FC<ReviewHeatmapProps> = ({ dayCounts, logicalTodayKey = formatLogicalDateKey() }) => {
  const { t, i18n } = useTranslation('flashcards');
  const [scrollViewport, setScrollViewport] = useState<HTMLDivElement | null>(null);
  const { weeks } = useMemo(() => buildWeeks(dayCounts, logicalTodayKey), [dayCounts, logicalTodayKey]);

  const monthFormat = useMemo(
    () => new Intl.DateTimeFormat(i18n.language, { month: 'short' }),
    [i18n.language],
  );
  const weekdayLabels = useMemo(() => {
    const fmt = new Intl.DateTimeFormat(i18n.language, { weekday: 'short' });
    const baseMonday = weeks[0]?.[0]?.date ?? new Date(2024, 0, 1);
    return Array.from({ length: 7 }, (_, idx) =>
      idx === 0 || idx === 2 || idx === 4 ? fmt.format(addDays(baseMonday, idx)) : '',
    );
  }, [i18n.language, weeks]);
  const dateFormat = useMemo(
    () => new Intl.DateTimeFormat(i18n.language, { year: 'numeric', month: 'long', day: 'numeric' }),
    [i18n.language],
  );

  // 首次渲染滚动到最右（当前周）
  useEffect(() => {
    if (scrollViewport) scrollViewport.scrollLeft = scrollViewport.scrollWidth;
  }, [scrollViewport]);

  const monthLabels = useMemo(() => {
    const labels: Array<{ week: number; label: string }> = [];
    weeks.forEach((week, index) => {
      const start = week.find((day) => day.inRange && day.date.getDate() === 1);
      if (start) labels.push({ week: index, label: monthFormat.format(start.date) });
    });
    return labels;
  }, [weeks, monthFormat]);

  const days = useMemo(() => weeks.flat().filter((day) => day.inRange), [weeks]);
  const [selected, setSelected] = useState<string>();
  const [hovered, setHovered] = useState<string>();
  const active = days.find((day) => day.key === selected) ?? days[days.length - 1];
  const detail = days.find((day) => day.key === hovered) ?? active;
  const label = (day: HeatDay) => t('stats.heatmap.cell', { date: dateFormat.format(day.date), count: day.count });
  const handleKeys = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const delta: Record<string, number> = { ArrowLeft: -7, ArrowRight: 7, ArrowUp: -1, ArrowDown: 1 };
    const offset = delta[event.key];
    if (!offset) return;
    event.preventDefault();
    const next = Math.max(0, Math.min(days.length - 1, days.indexOf(active) + offset));
    event.currentTarget.querySelector<HTMLButtonElement>(`[data-date="${days[next].key}"]`)?.focus();
  };

  return (
    <div className="wb-fcx-heatmap-shell">
      <div className="wb-fcx-heat-body">
        <div className="wb-fcx-heat-weekdays" aria-hidden="true">
          {weekdayLabels.map((text, idx) => (
            <span key={idx} className="wb-fcx-heat-weekday">{text}</span>
          ))}
        </div>
        <ScrollArea
          applyDefaultViewportClassName={false}
          className="wb-fcx-heatmap"
          viewportRef={setScrollViewport}
          orientation="horizontal"
        >
          <div className="wb-fcx-heatmap-inner">
            <div className="wb-fcx-heat-months" aria-hidden="true">
              {monthLabels.map((item) => (
                <span key={item.week} className="wb-fcx-heat-month" style={{ gridColumnStart: item.week + 1 }}>
                  {item.label}
                </span>
              ))}
            </div>
            <div className="wb-fcx-heat-grid" onKeyDown={handleKeys} onPointerLeave={() => setHovered(undefined)}>
              {weeks.map((week) => (
                <div key={week[0].key} className="wb-fcx-heat-week">
                  {week.map((day) => day.inRange ? (
                    <DsButton
                      type="button"
                      key={day.key}
                      className="wb-fcx-heat-cell"
                      data-level={day.level}
                      data-date={day.key}
                      tabIndex={day === active ? 0 : -1}
                      aria-label={label(day)}
                      aria-pressed={day.key === selected}
                      onPointerEnter={(event) => { if (event.pointerType === 'mouse') setHovered(day.key); }}
                      onFocus={() => { setHovered(undefined); setSelected(day.key); }}
                      onClick={() => setSelected(day.key)}
                    />
                  ) : <span key={day.key} className="wb-fcx-heat-cell" data-future="true" />)}
                </div>
              ))}
            </div>
          </div>
        </ScrollArea>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <span className="text-xs tabular-nums text-muted-foreground">{label(detail)}</span>
        <div className="wb-fcx-heat-legend" aria-hidden="true">
          <span>{t('stats.heatmap.legendLess')}</span>
          {[0, 1, 2, 3, 4].map((level) => (
            <span key={level} className="wb-fcx-heat-cell" data-level={level} />
          ))}
          <span>{t('stats.heatmap.legendMore')}</span>
        </div>
      </div>
    </div>
  );
};
