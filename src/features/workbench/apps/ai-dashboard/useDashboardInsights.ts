import { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { LlmUsageApi } from '@/api/llmUsageApi';
import type { FsrsDailyReviewEntry, PomodoroDailyEntry } from '@/components/LearningHeatmap/studyTimeReconciliation';
import { subscribeFlashcardsStatsRefresh } from '@/events/flashcards';
import { getTodoStatsOverview } from '@/features/todo/api';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { formatLocalDateYmd, useLearningHeatmap } from '@/hooks/useLearningHeatmap';
import type { TodoAgendaSnapshot } from '../system/todoAgendaSource';

interface DashboardRange {
  days: number;
  startKey: string;
  endKey: string;
  visible: boolean;
}

function useDashboardRange(days: number, visible: boolean, refreshHeatmap: () => Promise<void>): DashboardRange {
  const [endKey, setEndKey] = useState(() => formatLocalDateYmd(new Date()));
  useEffect(() => {
    let timer: number;
    const sync = (event?: Event) => {
      const now = new Date();
      const nextKey = formatLocalDateYmd(now);
      // The heatmap already handles visibilitychange. Cover a window that
      // stays visible at midnight or wakes via focus without changing tabs.
      if (nextKey !== endKey && !document.hidden && event?.type !== 'visibilitychange') {
        void refreshHeatmap();
      }
      setEndKey(nextKey);
      const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      window.clearTimeout(timer);
      timer = window.setTimeout(sync, midnight.getTime() - now.getTime() + 50);
    };
    sync();
    const dispose = registerEventEntries([
      { target: 'window', type: 'focus', listener: sync },
      { target: 'document', type: 'visibilitychange', listener: sync },
    ]);
    return () => {
      window.clearTimeout(timer);
      dispose();
    };
  }, [endKey, refreshHeatmap]);

  return useMemo(() => {
    const start = new Date(`${endKey}T12:00:00`);
    start.setDate(start.getDate() - days + 1);
    return { days, startKey: formatLocalDateYmd(start), endKey, visible };
  }, [days, endKey, visible]);
}

// Each source settles independently. Associate results with the exact request
// range so the first paint after a switch cannot show the previous values.
function useMetric<T>(
  range: DashboardRange,
  read: (range: DashboardRange) => Promise<T>,
  { revision, subscribe }: {
    revision?: number;
    subscribe?: (refresh: () => void) => () => void;
  } = {},
) {
  const [result, setResult] = useState<{ range: DashboardRange; value: T | null }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!range.visible) return;
    let current: Promise<T> | undefined;
    const refresh = () => {
      const request = read(range);
      current = request;
      void request.catch(() => null).then((value) => {
        if (current === request) setResult({ range, value: value ?? null });
      });
    };
    refresh();
    const dispose = subscribe?.(refresh);
    return () => {
      current = undefined;
      dispose?.();
    };
  }, [range, read, revision, attempt, subscribe]);

  const value = result?.range === range ? result.value : undefined;
  return {
    value,
    failed: value === null,
    retry() {
      if (value !== null) return;
      setResult(undefined);
      setAttempt((n) => n + 1);
    },
  };
}

const readUsage = async ({ startKey, endKey }: DashboardRange) => LlmUsageApi.getSummary(startKey, endKey);
const readTodos = async ({ days }: DashboardRange) => getTodoStatsOverview(days);
async function readPomodoro({ days }: DashboardRange) {
  const result = await invoke<{ daily: PomodoroDailyEntry[] }>('pomodoro_stats_overview', { days });
  return Array.isArray(result?.daily) ? result.daily : null;
}
async function readReviews({ days }: DashboardRange) {
  const result = await invoke<{ dailyReviews: FsrsDailyReviewEntry[] }>('fsrs_get_review_statistics', { days });
  return Array.isArray(result?.dailyReviews) ? result.dailyReviews : null;
}

export function useDashboardInsights(days: number, visible: boolean, agenda: TodoAgendaSnapshot) {
  // Two months always cover the longest (30-day) range, including February.
  const heatmap = useLearningHeatmap(2);
  const range = useDashboardRange(days, visible, heatmap.refresh);
  const usage = useMetric(range, readUsage);
  const todos = useMetric(range, readTodos, { revision: agenda.updatedAt });
  const pomodoro = useMetric(range, readPomodoro);
  const reviews = useMetric(range, readReviews, { subscribe: subscribeFlashcardsStatsRefresh });
  return { range, heatmap, usage, todos, pomodoro, reviews };
}
