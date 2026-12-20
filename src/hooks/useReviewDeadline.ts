import { useEffect } from 'react';
import type { ReviewStats } from '@/stores/reviewPlanStore';
import { useRefreshOnReturn } from './useRefreshOnReturn';

/** Recheck once at the next learning step or host-local day boundary. */
export function useReviewDeadline(
  stats: Pick<ReviewStats, 'next_refresh_in_ms'> | null | undefined,
  refresh: () => void,
  enabled = true,
): void {
  useRefreshOnReturn(refresh, enabled);
  useEffect(() => {
    const delay = stats?.next_refresh_in_ms;
    if (!enabled || !delay || !Number.isFinite(delay) || delay < 0) return;
    const timer = window.setTimeout(refresh, delay);
    return () => window.clearTimeout(timer);
  }, [stats, refresh, enabled]);
}
