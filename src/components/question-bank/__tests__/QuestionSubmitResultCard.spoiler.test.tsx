import React from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QuestionSubmitResultCard } from '../QuestionSubmitResultCard';
import type { Question, SubmitResult } from '@/api/questionBankApi';
import type { useQbankAiGrading } from '@/hooks/useQbankAiGrading';

vi.mock('@/features/chat/components/renderers', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
  StreamingMarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));

vi.mock('@/components/practice/QuestionFollowUpBar', () => ({
  QuestionFollowUpBar: () => <div data-testid="follow-up-bar" />,
}));

afterEach(() => {
  cleanup();
});

const subjectiveQuestion: Question = {
  id: 'q_subj_1',
  questionLabel: '1',
  content: '推导拉普拉斯变换',
  questionType: 'calculation',
  answer: 'F(s) = 1 / s',
  status: 'in_progress',
  images: [
    { id: 'img_q', name: 'crop_q.png', mime: 'image/png', hash: 'hq', role: 'question' },
    { id: 'img_ans', name: 'crop_ans.png', mime: 'image/png', hash: 'ha', role: 'Answer' as never },
  ],
};

function makeAiGrading(
  overrides: Partial<ReturnType<typeof useQbankAiGrading>['state']>,
): ReturnType<typeof useQbankAiGrading> {
  return {
    state: {
      isGrading: false,
      feedback: '',
      verdict: null,
      score: null,
      error: null,
      cancelled: false,
      diagnostics: null,
      ...overrides,
    },
    startGrading: vi.fn(),
    cancelGrading: vi.fn(),
    reset: vi.fn(),
  } as unknown as ReturnType<typeof useQbankAiGrading>;
}

describe('QuestionSubmitResultCard answer image anti-spoiler', () => {
  const manualSubmitResult: SubmitResult = {
    isCorrect: null,
    correctAnswer: 'F(s) = 1 / s',
    needsManualGrading: true,
    message: '',
    submissionId: 'sub_1',
  };

  it('hides QuestionAnswerImagesBlock while subjective AI grading is actively streaming', () => {
    render(
      <QuestionSubmitResultCard
        submitResult={manualSubmitResult}
        submittedImageAnswer={null}
        aiGrading={makeAiGrading({ isGrading: true, feedback: '正在分析第一步推导…' })}
        onRetryAiGrading={() => undefined}
        canManualGrade
        isManualGrading={false}
        onManualGrade={vi.fn()}
        structuredRevealsAnswer={false}
        onRetry={vi.fn()}
        currentQuestion={subjectiveQuestion}
        questionImageUrls={{ img_q: 'blob:q', img_ans: 'blob:ans' }}
        sessionId="exam_1"
        selectedAnswer="1/s"
      />,
    );

    expect(screen.getByText('正在分析第一步推导…')).toBeInTheDocument();
    expect(screen.queryByTestId('qbank-answer-images')).toBeNull();
    expect(screen.queryByAltText('crop_ans.png')).toBeNull();
  });

  it('renders QuestionAnswerImagesBlock inside the reference answer section once grading finishes or falls back', () => {
    render(
      <QuestionSubmitResultCard
        submitResult={manualSubmitResult}
        submittedImageAnswer={null}
        aiGrading={makeAiGrading({ isGrading: false, feedback: '推导完整' })}
        onRetryAiGrading={() => undefined}
        canManualGrade
        isManualGrading={false}
        onManualGrade={vi.fn()}
        structuredRevealsAnswer={false}
        onRetry={vi.fn()}
        currentQuestion={subjectiveQuestion}
        questionImageUrls={{ img_q: 'blob:q', img_ans: 'blob:ans' }}
        sessionId="exam_1"
        selectedAnswer="1/s"
      />,
    );

    const answerImages = screen.getByTestId('qbank-answer-images');
    expect(within(answerImages).getByAltText('crop_ans.png')).toBeInTheDocument();
    expect(answerImages.parentElement?.textContent).toContain('F(s) = 1 / s');

    const rightBtn = screen.getByRole('button', { name: /答对|got it right|iGotItRight/i });
    expect(rightBtn.className).toContain('h-auto');
    expect(rightBtn.className).toContain('whitespace-normal');
    expect(rightBtn.className).not.toContain('!h-8');
  });
});
