import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { ReviewPlanView } from '../ReviewPlanView';
import { ReviewCalendarView } from '../ReviewCalendarView';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
const events = vi.hoisted(() => new Map<string, () => void>());
vi.mock('@/features/workbench/agent/domainEvents', () => ({
  registerDomainListener: (name: string, listener: () => void) => {
    events.set(name, listener);
    return () => { events.delete(name); };
  },
}));

// The shared test translator returns strings only. Calendar headings use arrays.
vi.mock('react-i18next', async (importOriginal) => {
  const original = await importOriginal<typeof import('react-i18next')>();
  const { default: review } = await import('@/locales/zh-CN/review.json');
  return {
    ...original,
    useTranslation: () => {
      const api = original.useTranslation();
      return {
        ...api,
        t: (key: string, options?: Record<string, unknown>) => {
          if (key === 'review:calendar.weekdaysShort') return review.calendar.weekdaysShort;
          if (key === 'review:calendar.monthsFull') return review.calendar.monthsFull;
          return api.t(key, options);
        },
      };
    },
  };
});

const plans = Array.from({ length: 1001 }, (_, i) => ({
  id: 'p' + i, exam_id: 'A', question_id: 'q' + i,
  status: 'reviewing', next_review_date: '2020-01-01', interval_days: 2,
}));
const questions = new Map(plans.map(({ question_id: id }) => [
  id, { id, content: '题干 ' + id, question_type: 'single_choice', tags: [] },
]));

beforeEach(() => {
  invoke.mockReset().mockImplementation(async (command, args) => {
    switch (command) {
      case 'review_plan_get_stats':
        return { exam_id: args.examId, total_plans: 501, graduated_count: 0 };
      case 'review_plan_get_due':
        return { plans: plans.slice(0, 500), total: 501, has_more: true };
      case 'review_plan_get_due_with_filter':
        return { plans: plans.slice(args.filter.offset, 501), total: 501, has_more: false };
      case 'review_plan_get_calendar_data':
        return [];
      case 'review_plan_list_by_exam':
        return {
          plans: plans.slice(args.offset, args.offset + args.limit)
            .map(p => p.id === 'p1000' ? p : { ...p, status: 'suspended' }),
          total: 1001, has_more: args.offset + args.limit < 1001,
        };
      default:
        throw new Error(command);
    }
  });
});

it('starts all 501 due reviews and distinguishes unavailable questions from the total', async () => {
  const onStartReview = vi.fn();
  const { rerender } = render(<ReviewPlanView examId="A" questionMap={questions} onStartReview={onStartReview} />);
  fireEvent.click(await screen.findByRole('button', { name: '开始复习' }));
  expect(invoke).toHaveBeenCalledWith('review_plan_get_due_with_filter', {
    filter: { exam_id: 'A', until_date: null, limit: 500, offset: 500 },
  });
  expect(onStartReview.mock.calls[0][0]).toHaveLength(501);
  expect(onStartReview.mock.calls[0][0][500].question.id).toBe('q500');

  const missing = new Map(questions);
  missing.delete('q0');
  rerender(<ReviewPlanView examId="A" questionMap={missing} onStartReview={onStartReview} />);
  const count = screen.getByText('本次可复习 500 题');
  expect(count.parentElement).toHaveTextContent('501个题目待复习');
  fireEvent.click(screen.getByRole('button', { name: '开始复习' }));
  expect(onStartReview.mock.calls[1][0]).toHaveLength(500);
});

it('blocks both entry points while replacing a stale queue after sprint settlement', async () => {
  let finishRefresh!: () => void;
  let settled = false;
  invoke.mockImplementation(async (command) => {
    if (command === 'review_plan_get_due') {
      if (!settled) return { plans: [plans[0]], total: 1, has_more: false };
      await new Promise<void>(resolve => { finishRefresh = resolve; });
      return { plans: [], total: 0, has_more: false };
    }
    return { exam_id: 'A', total_plans: 1, graduated_count: 0, total_reviews: settled ? 7 : 1 };
  });
  const start = vi.fn();
  render(<ReviewPlanView examId="A" questionMap={questions} onStartReview={start} onReviewItemClick={start} />);
  const all = await screen.findByRole('button', { name: '开始复习' });
  const single = screen.getByRole('button', { name: /题干 q0/ });
  expect(single).toBeEnabled();
  settled = true;
  await act(async () => { events.get('review://changed')!(); });
  expect(all).toBeDisabled();
  expect(single).toBeDisabled();
  fireEvent.click(all);
  fireEvent.click(single);
  expect(start).not.toHaveBeenCalled();
  await act(async () => { finishRefresh(); });
  expect(screen.queryByRole('button', { name: '开始复习' })).toBeNull();
  expect(screen.queryByRole('button', { name: /题干 q0/ })).toBeNull();
  expect(screen.getByText('7 次复习')).toBeInTheDocument();
});

it('opens the only active plan after 1000 suspended calendar entries', async () => {
  render(<ReviewCalendarView examId="A" questionMap={questions} />);
  const cells = await screen.findAllByRole('button', { pressed: false });
  const due = cells.filter(cell => within(cell).queryAllByText('1').some(el => el.children.length > 0));
  expect(due).toHaveLength(1);
  fireEvent.click(due[0]);
  expect(await screen.findByText('当日到期队列（1）')).toBeInTheDocument();
  expect(screen.getByText('题干 q1000')).toBeInTheDocument();
});
