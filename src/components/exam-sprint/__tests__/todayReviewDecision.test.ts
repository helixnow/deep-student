import { describe, expect, it } from 'vitest';
import { decideTodayReview } from '../todayReviewDecision';

const empty = { cards: 0, mistakes: 0, notes: 0 };
const idle = {
  isOpen: false, loadingReadiness: false, resume: null,
  readiness: { selectedSprintCount: 0, estimatedSprintMinutes: 0 },
};

describe('Today review priority', () => {
  it('prefers recorded scope even while loading or with new items selected', () => {
    const options = { spaceId: 's', rootFolderId: 'saved', defaultDeckIdOverride: 'old' };
    expect(decideTodayReview({ ...empty, cards: 1 }, {
      ...idle, loadingReadiness: true, readiness: { selectedSprintCount: 2, estimatedSprintMinutes: 3 },
      resume: { options },
    })).toEqual({ kind: 'resume-sprint', options });
  });

  it('uses the active preview without requiring global card or mistake counts', () => {
    const options = { sprintBudgetMinutesOverride: 10 };
    expect(decideTodayReview({ ...empty, notes: 1 }, {
      ...idle, launchOptions: options, readiness: { selectedSprintCount: 1, estimatedSprintMinutes: 2 },
    })).toEqual({ kind: 'start-active-sprint', options, minutes: 2 });
  });

  it('uses global scope only for verified due work after an empty active queue', () => {
    const due = { ...empty, mistakes: 3, notes: 1 };
    expect(decideTodayReview(due, idle)).toMatchObject({
      kind: 'start-global-sprint', options: { spaceId: null, rootFolderId: null, defaultDeckIdOverride: null },
    });
    expect(decideTodayReview({ ...due, failed: ['mistakes'] }, idle)).toEqual({ kind: 'none', reason: 'unavailable' });
    expect(decideTodayReview(due, { ...idle, readiness: null })).toEqual({ kind: 'none', reason: 'loading' });
    expect(decideTodayReview(due, { ...idle, readiness: null, readinessError: true }))
      .toEqual({ kind: 'none', reason: 'unavailable' });
    expect(decideTodayReview(due, { ...idle, loadingReadiness: true })).toEqual({ kind: 'none', reason: 'loading' });
    expect(decideTodayReview({ ...empty, notes: 1 }, idle)).toEqual({ kind: 'review-notes' });
    expect(decideTodayReview(empty, idle)).toEqual({ kind: 'none', reason: 'empty' });
  });
});
