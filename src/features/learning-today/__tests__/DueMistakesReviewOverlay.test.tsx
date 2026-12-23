import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { loadDueMistakeItems, refreshTodayLearning } = vi.hoisted(() => ({
  loadDueMistakeItems: vi.fn(),
  refreshTodayLearning: vi.fn(async () => {}),
}));

vi.mock('../dueMistakesReview', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../dueMistakesReview')>()),
  loadDueMistakeItems,
}));
vi.mock('../todayLearningStore', () => ({ refreshTodayLearning }));
vi.mock('@/components/ReviewSession', () => ({
  ReviewSession: ({ examId, onClose }: { examId?: string; onClose?: () => void }) => (
    <div data-testid="review-session" data-exam-id={examId}>
      <button type="button" onClick={onClose}>finish</button>
    </div>
  ),
}));

import { DueMistakesReviewOverlay } from '../DueMistakesReviewOverlay';
import { DUE_MISTAKES_SESSION_KEY, isDueMistakesReviewOpen, openDueMistakesReview } from '../dueMistakesReview';
import { useReviewPlanStore } from '@/stores/reviewPlanStore';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';

const item = (id: string, examId: string) => ({
  plan: { id, question_id: `q-${id}`, exam_id: examId } as never,
  question: { id: `q-${id}`, content: id, question_type: 'short_answer', tags: [] },
});

describe('DueMistakesReviewOverlay', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useReviewPlanStore.getState().endSession();
    openDueMistakesReview();
  });

  it('starts one review session over due questions from several question sets', async () => {
    loadDueMistakeItems.mockResolvedValue({ items: [item('a', 'exam-1'), item('b', 'exam-2')], missing: 0 });
    render(<DueMistakesReviewOverlay />);

    const session = await screen.findByTestId('review-session');
    expect(session.dataset.examId).toBe(DUE_MISTAKES_SESSION_KEY);
    const state = useReviewPlanStore.getState().session;
    expect(state.examId).toBe(DUE_MISTAKES_SESSION_KEY);
    expect(state.queue.map((entry) => entry.plan.id)).toEqual(['a', 'b']);

    fireEvent.click(screen.getByText('finish'));
    expect(isDueMistakesReviewOpen()).toBe(false);
    expect(useReviewPlanStore.getState().session.isActive).toBe(false);
    expect(refreshTodayLearning).toHaveBeenCalled();
  });

  it('says so when nothing is due and closes on Escape', async () => {
    loadDueMistakeItems.mockResolvedValue({ items: [], missing: 0 });
    render(<DueMistakesReviewOverlay />);

    await screen.findByText('今天没有到期的题目');
    expect(useReviewPlanStore.getState().session.isActive).toBe(false);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(isDueMistakesReviewOpen()).toBe(false);
  });

  it('shows the load error instead of an endless spinner', async () => {
    loadDueMistakeItems.mockRejectedValue(new Error('db locked'));
    render(<DueMistakesReviewOverlay />);
    await waitFor(() => expect(screen.getByText('db locked')).toBeInTheDocument());
    expect(screen.getByText('加载到期题目失败')).toBeInTheDocument();
  });

  it('retries a failed load in place and confirms Escape on a desktop review', async () => {
    loadDueMistakeItems.mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ items: [item('a', 'exam-1')], missing: 1, failed: 1 });
    render(<ContainerSizeProvider width={960}><DueMistakesReviewOverlay /></ContainerSizeProvider>);
    expect(await screen.findByRole('alert')).toHaveTextContent('加载到期题目失败');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByTestId('review-session');
    expect(screen.getByText(/暂时无法读取/)).toBeInTheDocument();
    expect(loadDueMistakeItems).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByTestId('due-mistakes-exit-confirm')).toBeInTheDocument();
    expect(isDueMistakesReviewOpen()).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(isDueMistakesReviewOpen()).toBe(false);
    expect(refreshTodayLearning).toHaveBeenCalledTimes(1);
  });

  it('does not replace another set’s active review when due items arrive', async () => {
    loadDueMistakeItems.mockResolvedValueOnce({ items: [item('a', 'exam-1')], missing: 0 });
    useReviewPlanStore.getState().startSession([item('b', 'exam-2')], 'exam-2');
    const original = useReviewPlanStore.getState().session;
    render(<DueMistakesReviewOverlay />);
    await screen.findByText(/另一个题目集/);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(useReviewPlanStore.getState().session).toBe(original);
    expect(refreshTodayLearning).toHaveBeenCalledTimes(1);
  });

  it('does not start a stale queue after closing mid-load', async () => {
    let finish!: (value: unknown) => void;
    loadDueMistakeItems.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = render(<DueMistakesReviewOverlay />);
    expect(screen.getByRole('status')).toHaveTextContent('正在准备');
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    view.unmount();
    expect(loadDueMistakeItems.mock.calls[0][0].aborted).toBe(true);
    await act(async () => finish({ items: [item('a', 'exam-1')], missing: 0 }));
    expect(useReviewPlanStore.getState().session.isActive).toBe(false);
  });

  it('requires confirmation before exiting via mobile header back button during an active review session', async () => {
    loadDueMistakeItems.mockResolvedValue({ items: [item('a', 'exam-1'), item('b', 'exam-2')], missing: 0 });
    render(<DueMistakesReviewOverlay />);
    await screen.findByTestId('review-session');

    const headerBackButton = document.querySelector('header button');
    expect(headerBackButton).toBeTruthy();

    // First tap arms inline confirmation instead of discarding the active queue
    fireEvent.click(headerBackButton!);
    expect(screen.getByTestId('due-mistakes-exit-confirm')).toBeInTheDocument();
    expect(isDueMistakesReviewOpen()).toBe(true);

    // Clicking "继续复习" cancels confirmation
    fireEvent.click(screen.getByText('继续复习'));
    expect(screen.queryByTestId('due-mistakes-exit-confirm')).toBeNull();
    expect(isDueMistakesReviewOpen()).toBe(true);

    // Arm again and confirm via second back tap
    fireEvent.click(headerBackButton!);
    expect(screen.getByTestId('due-mistakes-exit-confirm')).toBeInTheDocument();
    fireEvent.click(headerBackButton!);
    expect(isDueMistakesReviewOpen()).toBe(false);
    expect(refreshTodayLearning).toHaveBeenCalled();
  });
});
