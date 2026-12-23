import type { ExamReadinessSnapshot, OpenDailySprintOptions } from './sprintContracts';

export interface TodayReviewCounts {
  cards: number;
  mistakes: number;
  notes: number;
  failed?: readonly string[];
}

interface TodaySprintState {
  isOpen: boolean;
  loadingReadiness: boolean;
  readinessError?: boolean;
  readiness: Pick<ExamReadinessSnapshot, 'selectedSprintCount' | 'estimatedSprintMinutes'> | null;
  resume: { options: OpenDailySprintOptions } | null;
  launchOptions?: OpenDailySprintOptions;
}

export type TodayReviewDecision =
  | { kind: 'resume-sprint'; options: OpenDailySprintOptions }
  | { kind: 'start-active-sprint' | 'start-global-sprint'; options: OpenDailySprintOptions; minutes: number }
  | { kind: 'review-notes' }
  | { kind: 'none'; reason: 'loading' | 'unavailable' | 'empty' | 'open' };

/** Category tiles intentionally bypass this decision. Failed sources may carry stale counts. */
export function decideTodayReview(
  counts: TodayReviewCounts,
  sprint: TodaySprintState,
): TodayReviewDecision {
  if (sprint.isOpen) return { kind: 'none', reason: 'open' };
  if (sprint.resume) return { kind: 'resume-sprint', options: sprint.resume.options };
  if (!sprint.readiness) return { kind: 'none', reason: sprint.readinessError ? 'unavailable' : 'loading' };
  if (sprint.loadingReadiness) return { kind: 'none', reason: 'loading' };
  if (sprint.readiness.selectedSprintCount > 0) {
    return {
      kind: 'start-active-sprint',
      options: sprint.launchOptions ?? {},
      minutes: Math.max(1, sprint.readiness.estimatedSprintMinutes),
    };
  }
  const cards = counts.failed?.includes('cards') ? 0 : counts.cards;
  const mistakes = counts.failed?.includes('mistakes') ? 0 : counts.mistakes;
  if (cards > 0 || mistakes > 0) {
    return {
      kind: 'start-global-sprint',
      options: { spaceId: null, rootFolderId: null, defaultDeckIdOverride: null },
      minutes: Math.max(1, Math.min(15, Math.ceil((cards * 15 + mistakes * 40) / 60))),
    };
  }
  if (counts.failed?.length) return { kind: 'none', reason: 'unavailable' };
  if (counts.notes > 0) return { kind: 'review-notes' };
  return { kind: 'none', reason: 'empty' };
}

// Keep the last known CTA and selection in place during a same-scope refresh.
// Only a saved round can actually launch before the refresh finishes.
export function presentTodayReview(counts: TodayReviewCounts, sprint: TodaySprintState) {
  const decision = decideTodayReview(counts, { ...sprint, loadingReadiness: false });
  const refreshing = sprint.loadingReadiness && !sprint.resume;
  return { decision, refreshing };
}
