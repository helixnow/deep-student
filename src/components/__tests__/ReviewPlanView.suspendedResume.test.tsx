import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReviewPlan, ReviewSessionQuestion } from '@/stores/reviewPlanStore';
import zhReview from '@/locales/zh-CN/review.json';
import enReview from '@/locales/en-US/review.json';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  showGlobalNotification: vi.fn(),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, listener: (event: { payload: unknown }) => void) => {
    mocks.listeners.set(name, listener);
    return () => {
      mocks.listeners.delete(name);
    };
  },
}));
vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: mocks.showGlobalNotification,
}));

import { ReviewPlanView } from '../ReviewPlanView';

function makePlan(id: string, questionId: string, status: ReviewPlan['status']): ReviewPlan {
  return {
    id,
    exam_id: 'exam-suspend-loop',
    question_id: questionId,
    ease_factor: 2.5,
    interval_days: 3,
    repetitions: 1,
    next_review_date: '2026-01-01',
    last_review_date: '2025-12-29',
    status,
    total_reviews: 2,
    total_correct: 1,
    consecutive_failures: 0,
    is_difficult: false,
    created_at: '2025-12-20T00:00:00Z',
    updated_at: '2025-12-29T00:00:00Z',
  };
}

describe('ReviewPlanView suspended plans and resume workflow', () => {
  const questionMap = new Map<string, ReviewSessionQuestion>([
    ['q-1', { id: 'q-1', content: 'Synthetic calculus limit question', question_type: 'single_choice', tags: [] }],
  ]);

  beforeEach(() => {
    mocks.invoke.mockReset();
    mocks.showGlobalNotification.mockReset();
    mocks.listeners.clear();
  });

  it('closes the suspend -> filter suspended -> resume loop and restores the plan to the due queue', async () => {
    let plan: ReviewPlan = makePlan('rp-1', 'q-1', 'reviewing');

    mocks.invoke.mockImplementation(async (command: string, args?: { planId?: string }) => {
      switch (command) {
        case 'review_plan_get_due': {
          const due = plan.status === 'suspended' ? [] : [plan];
          return { plans: due, total: due.length, has_more: false };
        }
        case 'review_plan_list_by_exam':
          return { plans: [plan], total: 1, has_more: false };
        case 'review_plan_get_stats':
        case 'review_plan_refresh_stats':
          return {
            exam_id: 'exam-suspend-loop',
            total_plans: 1,
            new_count: 0,
            learning_count: 0,
            reviewing_count: plan.status === 'suspended' ? 0 : 1,
            graduated_count: 0,
            suspended_count: plan.status === 'suspended' ? 1 : 0,
            due_today: plan.status === 'suspended' ? 0 : 1,
            overdue_count: plan.status === 'suspended' ? 0 : 1,
            difficult_count: 0,
            avg_correct_rate: 0.5,
            total_reviews: 2,
          };
        case 'review_plan_suspend':
          expect(args?.planId).toBe('rp-1');
          plan = { ...plan, status: 'suspended' };
          return plan;
        case 'review_plan_resume':
          expect(args?.planId).toBe('rp-1');
          plan = { ...plan, status: 'reviewing' };
          return plan;
        default:
          throw new Error(`Unexpected command: ${command}`);
      }
    });

    render(<ReviewPlanView examId="exam-suspend-loop" questionMap={questionMap} />);

    // Initially due and visible.
    expect(await screen.findByText('Synthetic calculus limit question')).toBeInTheDocument();

    // 1) Suspend the only due plan.
    fireEvent.click(screen.getByRole('button', { name: '暂停复习' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '已暂停（1）' })).toBeInTheDocument();
    });
    expect(screen.queryByText('Synthetic calculus limit question')).toBeNull();
    expect(screen.getByText('当前没有到期题目')).toBeInTheDocument();

    // 2) Switch to the suspended filter to inspect the suspended plan and resume it.
    fireEvent.click(screen.getByRole('button', { name: '已暂停（1）' }));
    expect(await screen.findByText('Synthetic calculus limit question')).toBeInTheDocument();
    const resumeButton = screen.getByRole('button', { name: '恢复复习' });
    expect(resumeButton).toBeEnabled();

    // 3) Click Resume Review -> invokes review_plan_resume, notifies success, and returns to due queue.
    fireEvent.click(resumeButton);
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('review_plan_resume', { planId: 'rp-1' });
    });
    expect(mocks.showGlobalNotification).toHaveBeenCalledWith('success', '复习计划已恢复');

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '开始复习' })).toBeInTheDocument();
      expect(screen.getByText('Synthetic calculus limit question')).toBeInTheDocument();
    });
    expect(screen.queryByRole('button', { name: '已暂停（1）' })).toBeNull();
  });

  it('recovers from suspended list load errors via retry and keeps zh-CN/en-US review resume copy complete', async () => {
    const suspendedPlan = makePlan('rp-err-1', 'q-1', 'suspended');
    let failAllPlans = true;

    mocks.invoke.mockImplementation(async (command: string) => {
      switch (command) {
        case 'review_plan_get_due':
          return { plans: [], total: 0, has_more: false };
        case 'review_plan_list_by_exam':
          if (failAllPlans) throw new Error('temporary read failure');
          return { plans: [suspendedPlan], total: 1, has_more: false };
        case 'review_plan_get_stats':
        case 'review_plan_refresh_stats':
          return {
            exam_id: 'exam-suspend-loop',
            total_plans: 1,
            new_count: 0,
            learning_count: 0,
            reviewing_count: 0,
            graduated_count: 0,
            suspended_count: 1,
            due_today: 0,
            overdue_count: 0,
            difficult_count: 0,
            avg_correct_rate: 0.5,
            total_reviews: 2,
          };
        default:
          throw new Error(`Unexpected command: ${command}`);
      }
    });

    render(<ReviewPlanView examId="exam-suspend-loop" questionMap={questionMap} />);

    fireEvent.click(await screen.findByRole('button', { name: '已暂停（1）' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('无法加载复习计划');

    failAllPlans = false;
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByRole('button', { name: '恢复复习' })).toBeInTheDocument();

    // Verify en-US and zh-CN locale completeness for suspended/resume UI copy.
    expect(zhReview.actions.resume).toBe('恢复复习');
    expect(enReview.actions.resume).toBe('Resume Review');
    expect(zhReview.toast.resumeSuccess).toBe('复习计划已恢复');
    expect(enReview.toast.resumeSuccess).toBe('Review plan resumed');
    expect(zhReview.queue.suspendedTab).toContain('{{count}}');
    expect(enReview.queue.suspendedTab).toContain('{{count}}');
    expect(zhReview.queue.dueTab).toContain('{{count}}');
    expect(enReview.queue.dueTab).toContain('{{count}}');
  });
});
