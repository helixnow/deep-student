import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { registerDomainListener } from '@/features/workbench/agent/domainEvents';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { useReviewDeadline } from '@/hooks/useReviewDeadline';
import { useReviewPlanStore, type ReviewStats } from '@/stores/reviewPlanStore';

/**
 * 本题目集今天到期（含逾期）的错题复习数，给「更多 › 复习计划」挂角标。
 * 复习会话推进 / 结束、练习提交或 Agent 改动复习计划后重新读取。
 */
export function useExamDueReviewCount(examId: string | null | undefined): number {
  const [result, setResult] = useState<{ exam: string; stats: ReviewStats | null }>();
  const generation = useRef(0);
  const sessionMarker = useReviewPlanStore((state) => `${state.session.isActive}:${state.session.completedCount}`);

  const refreshDueCount = useCallback(async () => {
    if (!examId) return;
    const request = ++generation.current;
    try {
      const stats = await invoke<ReviewStats | null>('review_plan_get_stats', { examId });
      if (generation.current === request) setResult({ exam: examId, stats });
    } catch {
      // Keep the last count for this exam during a transient read failure.
    }
  }, [examId]);

  useEffect(() => {
    if (!examId) return;
    void refreshDueCount();
    const unlisten = registerDomainListener('review://changed', refreshDueCount);
    return () => {
      generation.current += 1;
      unlisten();
    };
  }, [examId, sessionMarker, refreshDueCount]);

  const stats = result && result.exam === examId ? result.stats : null;
  useReviewDeadline(stats, refreshDueCount, !!examId);
  useEventRegistry(
    examId
      ? [
          { target: 'window', type: 'qbank:mistakes-changed', listener: refreshDueCount },
          { target: 'window', type: 'learning-today:refresh', listener: refreshDueCount },
        ]
      : [],
    [examId, refreshDueCount],
  );

  return stats?.due_today ?? 0;
}
