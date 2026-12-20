/**
 * ★ 5.1 首页「今日指挥中心」行动区
 *
 * 仪表盘从纯回顾性统计升级为可行动入口：
 * - 今日到期复习 n（直达学习资源）
 * - 今日待办 m（直达待办页）
 * - 运行中制卡任务 k（直达任务页）
 *
 * 按来源保留上次有效读数，失败时允许单独重试。
 * 标题旁的入口（周报）、卡片行、行下方的条（薄弱知识点）都来自 `dashboard.widgets` 槽位，按 placement 分区；
 * 计数在这里统一加载后传给每个小部件。
 */
import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { TodayLoadFailure, type TodaySource } from '@/features/learning-today/TodayLoadFailure';
import {
  ensureTodayLearning, getTodayLearningSnapshot, refreshTodayLearning, subscribeTodayLearning,
} from '@/features/learning-today/todayLearningStore';
import '@/features/learning-today/dashboardWidgets';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { TodayCommandCenterSkeleton, TodayCommandCenterView } from '@/components/dashboard/TodayCommandCenter';
import { SlotOutlet } from '@/ui-kernel/outlet';
import { useOptionalUiKernel, useT } from '@/ui-kernel/react';
import type { SlotEntry } from '@/ui-kernel/slots';
import '@/components/dashboard/coreWidgets';
import { useUnattachedDashboardWidgets, type DashboardView, type DashboardWidget, type TodayCounts } from '@/ui-plugins/official/dashboard/api';

interface TodayCommandCenterProps {
  onNavigate?: (view: DashboardView) => void;
}

const REFRESH_INTERVAL_MS = 60_000;

type DashboardCounts = Pick<TodayCounts, 'todoDue' | 'activeJobs' | 'unavailable'>;

async function loadCounts(last: DashboardCounts | null, retryOnly: boolean): Promise<DashboardCounts> {
  const retry = (source: TodaySource) => !last || !retryOnly || last.unavailable?.includes(source);
  const [todoDue, activeJobs] = await Promise.all([
    retry('todos') ? import('@/features/todo/api')
      .then((m) => m.listTodayItems(false))
      .then((items) => items.length)
      .catch(() => null) : last!.todoDue,
    retry('jobs') ? invoke<Array<{ activeTasks?: number }>>('list_document_sessions', { limit: 100 })
      .then((sessions) => sessions.filter((s) => (s.activeTasks ?? 0) > 0).length)
      .catch(() => null) : last!.activeJobs,
    retryOnly ? refreshTodayLearning(true) : !last ? ensureTodayLearning() : undefined,
  ]);
  const unavailable: TodaySource[] = [];
  if (todoDue === null) unavailable.push('todos');
  if (activeJobs === null) unavailable.push('jobs');
  return {
    unavailable,
    todoDue: todoDue ?? last?.todoDue ?? 0, activeJobs: activeJobs ?? last?.activeJobs ?? 0,
  };
}

const FRAME_CLASS = {
  md: 'flex min-w-[280px] flex-[2_1_360px] flex-col gap-2',
  lg: 'flex basis-full flex-col gap-2',
} as const;

const WidgetTitle: React.FC<{ titleKey: string }> = ({ titleKey }) => {
  const t = useT();
  return <h3 className="text-ui font-medium text-muted-foreground">{t(titleKey)}</h3>;
};

/** `md` / `lg` widgets get a row frame (and their title when a kernel scope can translate it). */
function renderWidget(entry: SlotEntry<DashboardWidget>, props: React.ComponentProps<DashboardWidget['component']>, titled: boolean) {
  const { size, titleKey, component: Widget } = entry.value;
  if (size === 'sm') return <Widget {...props} />;
  return (
    <section className={FRAME_CLASS[size]} data-ds-widget={entry.id}>
      {titled && titleKey && <WidgetTitle titleKey={titleKey} />}
      <Widget {...props} />
    </section>
  );
}

export const TodayCommandCenter: React.FC<TodayCommandCenterProps> = ({ onNavigate }) => {
  const learning = useSyncExternalStore(subscribeTodayLearning, getTodayLearningSnapshot, getTodayLearningSnapshot);
  const [others, setCounts] = useState<DashboardCounts | null>(null);
  const counts: TodayCounts | null = others && {
    ...others, cardsDue: learning.cards, mistakesDue: learning.mistakes, notesDue: learning.notes,
    unavailable: [...learning.failed ?? [], ...others.unavailable ?? []],
  };
  const kernel = useOptionalUiKernel();
  const platform = kernel?.platform.kind;
  const unattached = useUnattachedDashboardWidgets();

  const last = useRef<DashboardCounts | null>(null);
  const activeRequest = useRef(0);
  const refresh = useCallback(async (retryOnly = false) => {
    const request = ++activeRequest.current;
    const next = await loadCounts(last.current, retryOnly);
    if (request === activeRequest.current) {
      last.current = next;
      setCounts(next);
    }
  }, []);

  useEffect(() => {
    refresh();
    const refreshIfVisible = () => {
      if (!document.hidden) refresh();
    };
    const timer = setInterval(refreshIfVisible, REFRESH_INTERVAL_MS);
    const unsubscribe = registerEventEntries([
      { target: 'document', type: 'visibilitychange', listener: refreshIfVisible },
    ]);
    return () => {
      activeRequest.current += 1;
      clearInterval(timer);
      unsubscribe();
    };
  }, [refresh]);

  if (!counts) return <TodayCommandCenterSkeleton />;

  const nothingToDo = !counts.unavailable?.length && counts.cardsDue === 0 && counts.mistakesDue === 0 && counts.notesDue === 0
    && counts.todoDue === 0 && counts.activeJobs === 0;

  const widgets = (placement: NonNullable<DashboardWidget['placement']>) => (
    <SlotOutlet
      name="dashboard.widgets"
      entries={unattached}
      filter={(entry) => (entry.value.placement ?? 'row') === placement
        && (!platform || !entry.value.platforms || entry.value.platforms.includes(platform))}
      render={(entry) => renderWidget(entry, { today: counts, onNavigate }, !!kernel)}
    />
  );

  return (
    <TodayCommandCenterView
      nothingToDo={nothingToDo}
      header={widgets('header')}
      notice={<TodayLoadFailure failed={counts.unavailable} retry={() => refresh(true)} />}
      row={widgets('row')}
      below={widgets('below')}
    />
  );
};
