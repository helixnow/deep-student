import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockGenerateCardsFromText = vi.hoisted(() => vi.fn(async () => ({ ok: true })));

vi.mock('@/components/custom-scroll-area', () => ({
  CustomScrollArea: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

vi.mock('@/features/anki/generateCardsFromText', () => ({
  generateCardsFromText: mockGenerateCardsFromText,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string | Record<string, unknown>) => (
      typeof fallback === 'string' ? fallback : key
    ),
  }),
  Trans: () => null,
  // ReviewQuestionsView 的传递依赖图会加载 i18n 初始化模块（其 import 需要该导出）
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

import { ReviewQuestionsView } from '../ReviewQuestionsView';

const reviewQuestion = {
  id: 'question-1',
  questionLabel: 'Q1',
  content: 'Question content',
  questionType: 'single_choice' as const,
  tags: [],
  status: 'review' as const,
};

describe('ReviewQuestionsView destructive actions (inline confirmation)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('waits for inline confirmation before deleting selected review questions', async () => {
    const onDelete = vi.fn().mockResolvedValue(undefined);

    render(<ReviewQuestionsView questions={[reviewQuestion]} onDelete={onDelete} />);

    fireEvent.click(screen.getByRole('checkbox'));

    // 第一次点击仅进入待确认态（按钮文案切换为确认文案），不执行删除
    fireEvent.click(screen.getByRole('button', { name: 'review:questions.delete' }));
    expect(onDelete).not.toHaveBeenCalled();

    const confirmButton = screen.getByRole('button', { name: 'review:questions.confirmDelete' });
    expect(confirmButton).toBeInTheDocument();

    // 第二次点击真正执行
    fireEvent.click(confirmButton);
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith(['question-1']));
  });

  it('waits for inline confirmation before resetting selected review questions', async () => {
    const onResetProgress = vi.fn().mockResolvedValue(undefined);

    render(<ReviewQuestionsView questions={[reviewQuestion]} onResetProgress={onResetProgress} />);

    fireEvent.click(screen.getByRole('checkbox'));

    fireEvent.click(screen.getByRole('button', { name: 'review:questions.reset' }));
    expect(onResetProgress).not.toHaveBeenCalled();

    const confirmButton = screen.getByRole('button', { name: 'review:questions.confirmReset' });
    expect(confirmButton).toBeInTheDocument();

    fireEvent.click(confirmButton);
    await waitFor(() => expect(onResetProgress).toHaveBeenCalledWith(['question-1']));
  });

  it.each(['delete', 'reset'])('shows the impact and ignores repeated taps on the original %s action', action => {
    const onAction = vi.fn().mockResolvedValue(undefined);
    render(<ReviewQuestionsView questions={[reviewQuestion]} onDelete={onAction} onResetProgress={onAction} />);
    fireEvent.click(screen.getByRole('checkbox'));
    const first = screen.getByRole('button', { name: 'review:questions.' + action });
    fireEvent.click(first);
    fireEvent.click(first);
    expect(onAction).not.toHaveBeenCalled();
    const impact = action === 'reset' ? 'practice:questionBank.confirmResetDescDetail' : 'practice:questionBank.confirmDeleteDesc';
    expect(screen.getByText(impact)).toBeVisible();
    const confirm = screen.getByRole('button', { name: action === 'reset' ? 'review:questions.confirmReset' : 'review:questions.confirmDelete' });
    expect(confirm).toHaveAccessibleDescription(impact);
    fireEvent.click(screen.getByRole('button', { name: 'common:actions.cancel' }));
    expect(screen.queryByText(impact)).not.toBeInTheDocument();
    expect(onAction).not.toHaveBeenCalled();
  });

  it('disarms the pending confirmation when selection changes', () => {
    const onDelete = vi.fn().mockResolvedValue(undefined);

    render(<ReviewQuestionsView questions={[reviewQuestion]} onDelete={onDelete} />);

    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'review:questions.delete' }));
    expect(screen.getByRole('button', { name: 'review:questions.confirmDelete' })).toBeInTheDocument();

    // 变更选择集：待确认态应回退，避免确认数量与实际不一致
    fireEvent.click(screen.getByRole('checkbox'));
    expect(screen.queryByRole('button', { name: 'review:questions.confirmDelete' })).not.toBeInTheDocument();
    expect(onDelete).not.toHaveBeenCalled();
  });

  it('routes selected mistakes through the shared CardAgent generation entry', async () => {
    render(<ReviewQuestionsView questions={[reviewQuestion]} />);

    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'review:questions.generateCards' }));

    await waitFor(() => expect(mockGenerateCardsFromText).toHaveBeenCalledTimes(1));
    expect(mockGenerateCardsFromText).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining('Question content'),
      deckName: 'review:questions.cardSource.deckName',
      maxCards: 5,
    }));
  });

  it('renders mastery stats at text-sm without traffic-light colored dots and pairs startReview inline', () => {
    const onStartReview = vi.fn();
    const { container } = render(
      <ReviewQuestionsView
        questions={[{ ...reviewQuestion, difficulty: 'medium' }]}
        onStartReview={onStartReview}
      />,
    );

    expect(container.querySelectorAll('span.rounded-full.bg-warning, span.rounded-full.bg-success')).toHaveLength(0);
    const startBtn = screen.getByRole('button', { name: 'review:questions.startReview' });
    expect(startBtn).toBeInTheDocument();
    fireEvent.click(startBtn);
    expect(onStartReview).toHaveBeenCalledTimes(1);
  });
});

it('distinguishes an empty review queue from mastering every question', () => {
  const onQuestionClick = vi.fn();
  const mastered = { ...reviewQuestion, status: 'mastered' as const };
  const pending = { ...reviewQuestion, id: 'q2', status: 'in_progress' as const, attemptCount: 4 };
  const view = render(<ReviewQuestionsView questions={[mastered, pending]} onQuestionClick={onQuestionClick} />);
  expect(screen.getByRole('heading')).toHaveTextContent('practice:reviewView.caughtUpTitle');
  expect(screen.queryByText('review:questions.emptyTitle')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'practice:reviewView.continuePractice' }));
  expect(onQuestionClick).toHaveBeenCalledWith(1);
  view.rerender(<ReviewQuestionsView questions={[mastered]} />);
  expect(screen.getByRole('heading')).toHaveTextContent('review:questions.emptyTitle');
  view.rerender(<ReviewQuestionsView questions={[{ ...pending, status: 'new', attemptCount: 0 }]} />);
  expect(screen.getByRole('heading')).toHaveTextContent('practice:reviewView.noPracticeYetTitle');
});
