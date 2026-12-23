import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => invokeMock(...args) }));
vi.mock('@/features/chat/components/renderers', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <span>{content}</span>,
}));

import { ReviewSession } from '../ReviewSession';
import { useReviewPlanStore, type ReviewItemWithQuestion } from '@/stores/reviewPlanStore';

const plan = {
  id: 'p1', question_id: 'q1', exam_id: 'e1', ease_factor: 2.5, interval_days: 1, repetitions: 1,
  next_review_date: '2026-10-05', last_review_date: null, status: 'learning', total_reviews: 1,
  total_correct: 0, consecutive_failures: 1, is_difficult: false, created_at: '', updated_at: '',
} as ReviewItemWithQuestion['plan'];

const submitReview = vi.fn(async () => undefined);

function start(question: NonNullable<ReviewItemWithQuestion['question']>) {
  useReviewPlanStore.setState({ submitReview });
  useReviewPlanStore.getState().startSession([{ plan, question }], 'e1');
}

const reveal = () => fireEvent.click(screen.getByRole('button', { name: /显示答案|核对答案/ }));
const option = (text: string) => screen.getByRole('button', { name: new RegExp(text) });

const singleChoice = {
  id: 'q1', content: '下列哪个是质数？', answer: 'B', question_type: 'single_choice', tags: [],
  options: [{ key: 'A', content: '4' }, { key: 'B', content: '7' }, { key: 'C', content: '9' }],
};

describe('ReviewSession — answer before revealing', () => {
  beforeEach(() => {
    submitReview.mockClear();
    useReviewPlanStore.getState().endSession();
  });

  it('lists the options with the stem and marks the correct one only after revealing', () => {
    start(singleChoice);
    render(<ReviewSession examId="e1" />);
    const list = screen.getByTestId('review-options');
    expect(list.textContent).toContain('A.4');
    expect(list.querySelector('[data-correct]')).toBeNull();
    reveal();
    const correct = list.querySelectorAll('[data-correct]');
    expect(correct).toHaveLength(1);
    expect(correct[0].textContent).toContain('7');
    expect(screen.queryByTestId('review-verdict')).toBeNull();
  });

  it('judges a picked option, suggests the rating and records the answer with it', async () => {
    start(singleChoice);
    render(<ReviewSession examId="e1" />);
    fireEvent.click(option('A\\.\\s*4'));
    expect(screen.getByRole('button', { name: /核对答案/ })).toBeInTheDocument();
    reveal();
    expect(screen.getByTestId('review-verdict').textContent).toContain('你选了 A，正确是 B');
    const wrong = screen.getByTestId('review-options').querySelector('[data-wrong]');
    expect(wrong?.textContent).toContain('4');
    expect(wrong).toBeDisabled();
    expect(wrong).toHaveClass('disabled:!opacity-100');
    expect(screen.getByRole('button', { name: /重来/ })).toHaveAttribute('data-suggested', 'true');
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
    });
    expect(submitReview).toHaveBeenCalledWith(0, 'A');
  });

  it('shows the original mistake and correction after reveal, keeping recall ratings separate', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'qbank_get_history') return [];
      if (cmd === 'qbank_get_submissions') return [
        { id: 's3', question_id: 'q1', user_answer: '', grading_method: 'manual', is_correct: false, submitted_at: '2026-11-04T12:00:00Z' },
        { id: 's2', question_id: 'q1', user_answer: 'B', grading_method: 'auto', is_correct: true, submitted_at: '2026-11-02T12:00:00Z' },
        { id: 's1', question_id: 'q1', user_answer: 'A', grading_method: 'auto', is_correct: false, submitted_at: '2026-11-01T12:00:00Z' },
      ];
      if (cmd === 'review_plan_get_by_question') return plan;
      if (cmd === 'review_plan_get_history') return [
        { id: 'r1', question_id: 'q1', user_answer: 'C', quality: 0, passed: false, reviewed_at: '2026-11-03T12:00:00Z' },
      ];
    });
    start(singleChoice);
    render(<ReviewSession examId="e1" />);
    expect(screen.queryByText('查看以往作答与评分')).toBeNull();
    fireEvent.click(option('B\\.\\s*7'));
    reveal();
    fireEvent.click(screen.getByRole('button', { name: '查看以往作答与评分' }));
    expect(await screen.findByText('A')).toBeInTheDocument();
    expect(screen.getByText('B')).toBeInTheDocument();
    expect(screen.getByText('只记录了评分，没有具体答案。')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /答题记录.*2/ }));
    expect(screen.getByText('正确')).toBeInTheDocument();
    expect(screen.getByText('错误')).toBeInTheDocument();
    expect(screen.queryByText('间隔复习')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /仅错题.*1/ }));
    expect(screen.getByText('A')).toBeInTheDocument();
    expect(screen.queryByText('B')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /复习记录.*2/ }));
    expect(screen.getByText('C')).toBeInTheDocument();
    expect(screen.getByText('重来')).toBeInTheDocument();
    expect(screen.queryByText('错误')).toBeNull();
    fireEvent.keyDown(window, { key: '3' });
    expect(submitReview).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByTestId('review-verdict')).toHaveTextContent('答对了');
    fireEvent.click(screen.getByRole('button', { name: /良好/ }));
    expect(submitReview).toHaveBeenCalledWith(4, 'B');
  });

  it('keeps submissions readable when interval history fails and retries the same question', async () => {
    let offline = true;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'qbank_get_history') return [];
      if (cmd === 'qbank_get_submissions') return [
        { id: 's1', question_id: 'q1', user_answer: 'A', grading_method: 'auto', is_correct: false, submitted_at: '2026-11-01T12:00:00Z' },
      ];
      if (cmd === 'review_plan_get_by_question') return plan;
      if (cmd === 'review_plan_get_history' && offline) throw new Error('offline');
      return [];
    });
    start(singleChoice);
    render(<ReviewSession examId="e1" />);
    reveal();
    fireEvent.click(screen.getByRole('button', { name: '查看以往作答与评分' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('部分记录加载失败');
    expect(screen.getByText('A')).toBeInTheDocument();
    offline = false;
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.getByText('A')).toBeInTheDocument();
  });

  it('accepts letter keys and multi-choice picks, and calls an exact match correct', async () => {
    start({ ...singleChoice, answer: 'A、C', question_type: 'multiple_choice' });
    render(<ReviewSession examId="e1" />);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c' }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
    });
    reveal();
    expect(screen.getByTestId('review-verdict').textContent).toContain('答对了');
    expect(screen.getByRole('button', { name: /良好/ })).toHaveAttribute('data-suggested', 'true');
    fireEvent.click(screen.getByRole('button', { name: /良好/ }));
    expect(submitReview).toHaveBeenCalledWith(4, 'AC');
  });

  it('lets other question types jot an answer first and shows it next to the reference answer', () => {
    start({ id: 'q1', content: '简述牛顿第一定律', answer: '惯性定律……', question_type: 'short_answer', tags: [] });
    render(<ReviewSession examId="e1" />);
    fireEvent.change(screen.getByRole('textbox', { name: '你的答案' }), { target: { value: '物体保持静止或匀速直线运动' } });
    reveal();
    expect(screen.getByTestId('review-your-answer').textContent).toContain('物体保持静止或匀速直线运动');
    fireEvent.click(screen.getByRole('button', { name: /困难/ }));
    expect(submitReview).toHaveBeenCalledWith(3, '物体保持静止或匀速直线运动');
  });

  it('never judges sentence-style answers against option keys', () => {
    start({
      id: 'q1', content: '简答', answer: 'A cell membrane controls transport', question_type: 'short_answer', tags: [],
      options: [{ key: 'A', content: 'x' }, { key: 'C', content: 'z' }],
    });
    render(<ReviewSession examId="e1" />);
    fireEvent.click(option('A\\.\\s*x'));
    reveal();
    expect(screen.getByTestId('review-options').querySelectorAll('[data-correct]')).toHaveLength(0);
    expect(screen.getByTestId('review-options').querySelector('[data-wrong]')).toBeNull();
    expect(screen.queryByTestId('review-verdict')).toBeNull();
  });

  it('renders question images and shared reading materials during FSRS review', async () => {
    invokeMock.mockReset().mockResolvedValue({ found: true, content: 'aGVsbG8=' });
    start({
      id: 'q-media',
      content: '根据材料回答问题',
      answer: 'A',
      question_type: 'short_answer',
      tags: [],
      materials: [{ id: 'm1', content: '共享阅读材料正文', images: [], source_refs: [], version: 1 }],
      images: [
        { id: 'img1', name: '几何示意图.png', mime: 'image/png', hash: 'h1' },
        { id: 'img-src', name: '原卷截图.png', mime: 'image/png', hash: 'h2', role: 'source' },
      ],
    });
    render(<ReviewSession examId="e1" />);
    expect(screen.getByText('共享阅读材料正文')).toBeInTheDocument();
    await waitFor(() => {
      const img = screen.getByRole('img', { name: '几何示意图.png' });
      expect(img).toHaveAttribute('src', 'data:image/png;base64,aGVsbG8=');
    });
    expect(screen.queryByRole('img', { name: '原卷截图.png' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /原始试卷图片/ }));
    expect(await screen.findByAltText('原卷截图.png')).toBeInTheDocument();
  });

  it('requeues Again (quality=0) items later in the current session with a loop cap', async () => {
    const storeSubmit = useReviewPlanStore.getState();
    const realSubmit = useReviewPlanStore.getInitialState().submitReview;
    const processReviewMock = vi.fn(async (planId: string, quality: number) => ({
      plan: { ...plan, id: planId, total_reviews: plan.total_reviews + 1 },
      passed: quality >= 3,
      new_interval: quality === 0 ? 0 : 1,
      next_review_date: '2026-10-05',
      history: {
        id: 'h1', plan_id: planId, question_id: 'q1', quality, passed: quality >= 3,
        ease_factor_before: 2.5, ease_factor_after: 2.5, interval_before: 1, interval_after: 0,
        repetitions_before: 1, repetitions_after: 0, reviewed_at: '', user_answer: null, time_spent_seconds: 1,
      },
    }));
    useReviewPlanStore.setState({ submitReview: realSubmit, processReview: processReviewMock });
    storeSubmit.startSession([
      { plan: { ...plan, id: 'p1' }, question: singleChoice },
      { plan: { ...plan, id: 'p2', question_id: 'q2' }, question: { ...singleChoice, id: 'q2' } },
    ], 'e1');

    // Rate p1 Again -> requeued after p2 (queue length becomes 3)
    await useReviewPlanStore.getState().submitReview(0);
    expect(useReviewPlanStore.getState().session.queue.map((i) => i.plan.id)).toEqual(['p1', 'p2', 'p1']);
    expect(useReviewPlanStore.getState().session.currentIndex).toBe(1);

    // Rate p2 Good -> advance to requeued p1
    await useReviewPlanStore.getState().submitReview(4);
    expect(useReviewPlanStore.getState().getCurrentItem()?.plan.id).toBe('p1');

    // Rate p1 Again a 2nd time -> requeued once more (2nd requeue, hits cap of 2)
    await useReviewPlanStore.getState().submitReview(0);
    expect(useReviewPlanStore.getState().session.queue.map((i) => i.plan.id)).toEqual(['p1', 'p2', 'p1', 'p1']);

    // Rate p1 Again a 3rd time -> capped, does NOT requeue infinitely
    await useReviewPlanStore.getState().submitReview(0);
    expect(useReviewPlanStore.getState().session.queue).toHaveLength(4);
    expect(useReviewPlanStore.getState().session.currentIndex).toBe(4);
  });
});
