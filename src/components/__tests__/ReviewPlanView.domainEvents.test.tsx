import React from 'react';
import { act, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  cleanup: vi.fn(),
  loadDueReviews: vi.fn(async () => undefined),
  loadStats: vi.fn(async () => undefined),
  refreshStats: vi.fn(async () => ({})),
  registerDomainListener: vi.fn(),
  startSession: vi.fn(),
  listener: undefined as undefined | (() => void),
}));

vi.mock('@/features/workbench/agent/domainEvents', () => ({
  registerDomainListener: mocks.registerDomainListener,
}));

vi.mock('@/stores/reviewPlanStore', () => ({
  useReviewViewStore: () => ({
    dueReviews: [{
      id: 'plan', question_id: 'q', exam_id: 'exam_with_ratings', status: 'reviewing',
      next_review_date: '2026-01-01', interval_days: 3, total_correct: 2, total_reviews: 4,
    }],
    stats: {
      exam_id: 'exam_with_ratings', total_plans: 1, graduated_count: 0, new_count: 0,
      learning_count: 0, reviewing_count: 1, avg_correct_rate: 0.5, total_reviews: 4,
    },
    isLoading: false,
    loadDueReviews: mocks.loadDueReviews,
    loadStats: mocks.loadStats,
    refreshStats: mocks.refreshStats,
  }),
  useReviewPlanStore: () => ({
    startSession: mocks.startSession,
    session: {
      isActive: false,
      examId: null,
      queue: [],
      currentIndex: 0,
      startTime: null,
      questionStartTime: null,
      results: [],
      completedCount: 0,
      correctCount: 0,
    },
  }),
}));

import { notifyLearningSync } from '@/events/learningSync';
import { ReviewPlanView } from '../ReviewPlanView';

describe('ReviewPlanView review domain refresh', () => {
  beforeEach(() => {
    mocks.cleanup.mockReset();
    mocks.loadDueReviews.mockClear();
    mocks.loadStats.mockClear();
    mocks.refreshStats.mockClear();
    mocks.startSession.mockClear();
    mocks.listener = undefined;
    mocks.registerDomainListener.mockReset();
    mocks.registerDomainListener.mockImplementation((_eventName, listener) => {
      mocks.listener = listener;
      return mocks.cleanup;
    });
  });

  it('labels each scheduled question by its review pass rate', () => {
    const view = render(<ReviewPlanView examId="exam_with_ratings" questionMap={new Map()} />);
    expect(view.getByText('复习通过率: 50%')).toBeInTheDocument();
  });

  it('subscribes while mounted, refreshes due reviews and stats, then cleans up', async () => {
    const view = render(<ReviewPlanView examId="exam_review_contract" questionMap={new Map()} />);

    expect(mocks.registerDomainListener).toHaveBeenCalledWith(
      'review://changed',
      expect.any(Function),
    );
    expect(mocks.loadDueReviews).toHaveBeenCalledWith('exam_review_contract');
    expect(mocks.loadStats).toHaveBeenCalledWith('exam_review_contract');

    mocks.loadDueReviews.mockClear();
    mocks.refreshStats.mockClear();

    await act(async () => {
      mocks.listener?.();
      await Promise.resolve();
    });

    expect(mocks.loadDueReviews).toHaveBeenCalledTimes(1);
    expect(mocks.loadDueReviews).toHaveBeenCalledWith('exam_review_contract', undefined, { refresh: true });
    expect(mocks.refreshStats).toHaveBeenCalledTimes(1);
    expect(mocks.refreshStats).toHaveBeenCalledWith('exam_review_contract');

    await act(async () => { notifyLearningSync('vfs'); });
    expect(mocks.loadDueReviews).toHaveBeenCalledTimes(2);
    expect(mocks.refreshStats).toHaveBeenCalledTimes(2);
    view.unmount();
    expect(mocks.cleanup).toHaveBeenCalledTimes(1);
    notifyLearningSync('vfs');
    expect(mocks.refreshStats).toHaveBeenCalledTimes(2);
  });
});
