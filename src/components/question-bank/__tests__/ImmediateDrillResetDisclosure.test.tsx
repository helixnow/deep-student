import React, { useMemo, useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Question, SubmitResult } from '@/api/questionBankApi';
import {
  useQuestionBankStore,
  type PracticeSessionOwner,
} from '@/stores/questionBankStore';
import { QuestionBankEditor } from '@/components/QuestionBankEditor';
import zhPractice from '@/locales/zh-CN/practice.json';
import enPractice from '@/locales/en-US/practice.json';

// Stable mock callbacks prevent QuestionBankEditor's useEffect([..., resetState])
// from re-triggering on every render in jsdom.
const aiGradingMock = vi.hoisted(() => ({
  state: {
    isGrading: false,
    feedback: '',
  },
  startGrading: vi.fn(async () => undefined),
  cancelGrading: vi.fn(async () => undefined),
  retryGrading: vi.fn(async () => undefined),
  resetState: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => undefined),
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}),
}));
vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));
vi.mock('@/hooks/useQbankAiGrading', () => ({
  useQbankAiGrading: () => aiGradingMock,
}));
vi.mock('@/components/ImageCropDialog', () => ({
  ImageCropDialog: () => null,
}));
vi.mock('@/components/practice/QuestionExplanation', () => ({
  QuestionExplanation: () => null,
}));

const OWNER: PracticeSessionOwner = {
  examId: 'exam-drill-reset',
  viewInstanceId: 'editor-test-1',
};

function makeChoiceQuestion(id: string, label: string, attemptCount: number): Question {
  return {
    id,
    questionLabel: label,
    content: `Synthetic question ${label}`,
    questionType: 'single_choice',
    options: [
      { key: 'A', content: 'Option A' },
      { key: 'B', content: 'Option B' },
    ],
    answer: 'A',
    explanation: 'A is correct',
    tags: [],
    status: attemptCount > 0 ? 'in_progress' : 'new',
    attemptCount,
    correctCount: 0,
    isFavorite: false,
  };
}

interface HarnessProps {
  initialQuestions: Question[];
  initialIndex: number;
  recorded: boolean;
  initialRoundAnswers?: Record<string, string>;
  onSubmitSpy?: ReturnType<typeof vi.fn>;
}

const DrillHarness: React.FC<HarnessProps> = ({
  initialQuestions,
  initialIndex,
  recorded,
  initialRoundAnswers,
  onSubmitSpy,
}) => {
  const [questions, setQuestions] = useState<Question[]>(initialQuestions);
  const [index, setIndex] = useState(initialIndex);
  const handleRestartDrill = useMemo(() => (recorded ? vi.fn() : undefined), [recorded]);

  const handleSubmit = async (questionId: string, answer: string): Promise<SubmitResult> => {
    onSubmitSpy?.(questionId, answer);
    const target = questions.find((q) => q.id === questionId);
    const isCorrect = answer === (target?.answer ?? 'A');
    setQuestions((prev) =>
      prev.map((q) =>
        q.id === questionId
          ? {
              ...q,
              attemptCount: (q.attemptCount ?? 0) + 1,
              correctCount: (q.correctCount ?? 0) + (isCorrect ? 1 : 0),
              userAnswer: answer,
              isCorrect,
              status: isCorrect ? 'in_progress' : 'review',
            }
          : q,
      ),
    );
    return {
      isCorrect,
      correctAnswer: target?.answer ?? 'A',
      explanation: target?.explanation ?? 'A is correct',
      questionStatus: isCorrect ? 'in_progress' : 'review',
      submissionId: `sub-${questionId}-${answer}`,
    };
  };

  return (
    <QuestionBankEditor
      sessionId={OWNER.examId}
      practiceSessionOwner={OWNER}
      questions={questions}
      currentIndex={index}
      onNavigate={setIndex}
      onSubmitAnswer={handleSubmit}
      onRestartDrill={handleRestartDrill}
      initialRoundAnswers={initialRoundAnswers}
    />
  );
};

describe('Immediate drill draft resume disclosure (B9-06 T1-T6)', () => {
  beforeEach(() => {
    useQuestionBankStore.getState().releasePracticeSession(OWNER);
  });

  function seedResumedRound(iq1Correct = true) {
    const store = useQuestionBankStore.getState();
    store.ensurePracticeSession(OWNER, ['iq1', 'iq2']);
    store.resetPracticeSession(OWNER, [{ question_id: 'iq1', is_correct: iq1Correct }]);
  }

  it('T1: finishing iq2 directly after iq1 was reset shows 2/100% completion card with explicit reset disclosure and no extra submit on iq1', async () => {
    seedResumedRound(true);
    const onSubmitSpy = vi.fn();

    render(
      <DrillHarness
        initialQuestions={[
          makeChoiceQuestion('iq1', 'Q1', 0),
          makeChoiceQuestion('iq2', 'Q2', 0),
        ]}
        initialIndex={1}
        recorded
        initialRoundAnswers={{ iq1: 'A' }}
        onSubmitSpy={onSubmitSpy}
      />,
    );

    fireEvent.click(screen.getByText('Option A'));
    fireEvent.click(screen.getByRole('button', { name: '提交答案' }));

    const disclosure = await screen.findByTestId('practice-completion-reset-disclosure');
    expect(disclosure).toHaveAttribute('role', 'status');
    expect(disclosure).toHaveTextContent('1');
    expect(disclosure).toHaveTextContent(zhPractice.batch.drillCompleteWithReset.replace('{{count}}', '1'));
    expect(screen.getByText('100%')).toBeInTheDocument();
    expect(screen.getByText('答题数').parentElement).toHaveTextContent('2');
    expect(onSubmitSpy).toHaveBeenCalledTimes(1);
    expect(onSubmitSpy).toHaveBeenCalledWith('iq2', 'A');
  });

  it('T2: navigating back to reset iq1 shows read-only reset banner with previous answer A without auto-selecting or mounting submit result card', async () => {
    seedResumedRound(true);

    render(
      <DrillHarness
        initialQuestions={[
          makeChoiceQuestion('iq1', 'Q1', 0),
          makeChoiceQuestion('iq2', 'Q2', 0),
        ]}
        initialIndex={1}
        recorded
        initialRoundAnswers={{ iq1: 'A' }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /上一题/ }));

    const banner = await screen.findByTestId('practice-round-previous-answer-banner');
    expect(banner).toHaveAttribute('role', 'status');
    expect(banner).toHaveTextContent(zhPractice.batch.drillPreviousAnswerReset);
    expect(banner).toHaveTextContent('A');
    const submitBtn = screen.getByRole('button', { name: '提交答案' });
    expect(submitBtn).toBeDisabled();
    expect(screen.queryByTestId('practice-completion-reset-disclosure')).toBeNull();
  });

  it('T3: re-answering reset iq1 with B clears banner and finishes iq2 with 50% and zero reset disclosure', async () => {
    seedResumedRound(true);

    render(
      <DrillHarness
        initialQuestions={[
          makeChoiceQuestion('iq1', 'Q1', 0),
          makeChoiceQuestion('iq2', 'Q2', 0),
        ]}
        initialIndex={1}
        recorded
        initialRoundAnswers={{ iq1: 'A' }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /上一题/ }));
    expect(await screen.findByTestId('practice-round-previous-answer-banner')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Option B'));
    fireEvent.click(screen.getByRole('button', { name: '提交答案' }));

    await waitFor(() => {
      expect(screen.queryByTestId('practice-round-previous-answer-banner')).toBeNull();
    });

    fireEvent.click(screen.getByRole('button', { name: /下一题/ }));
    fireEvent.click(screen.getByText('Option A'));
    fireEvent.click(screen.getByRole('button', { name: '提交答案' }));

    expect(await screen.findByText('50%')).toBeInTheDocument();
    expect(screen.getByText('答题数').parentElement).toHaveTextContent('2');
    expect(screen.queryByTestId('practice-completion-reset-disclosure')).toBeNull();
  });

  it('T4: normal resumed drill without reset shows kept-answer banner on iq1 and zero reset disclosure on completion', async () => {
    seedResumedRound(true);

    render(
      <DrillHarness
        initialQuestions={[
          makeChoiceQuestion('iq1', 'Q1', 1),
          makeChoiceQuestion('iq2', 'Q2', 0),
        ]}
        initialIndex={1}
        recorded
        initialRoundAnswers={{ iq1: 'A' }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /上一题/ }));
    const banner = await screen.findByTestId('practice-round-previous-answer-banner');
    expect(banner).toHaveTextContent(zhPractice.batch.drillPreviousAnswerKept);
    expect(banner).not.toHaveTextContent(zhPractice.batch.drillPreviousAnswerReset);

    fireEvent.click(screen.getByRole('button', { name: /下一题/ }));
    fireEvent.click(screen.getByText('Option A'));
    fireEvent.click(screen.getByRole('button', { name: '提交答案' }));

    expect(await screen.findByText('100%')).toBeInTheDocument();
    expect(screen.queryByTestId('practice-completion-reset-disclosure')).toBeNull();
  });

  it('T5: unrecorded free practice never renders draft reset banner or completion reset disclosure', async () => {
    seedResumedRound(true);

    render(
      <DrillHarness
        initialQuestions={[
          makeChoiceQuestion('iq1', 'Q1', 0),
          makeChoiceQuestion('iq2', 'Q2', 0),
        ]}
        initialIndex={1}
        recorded={false}
        initialRoundAnswers={{ iq1: 'A' }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /上一题/ }));
    expect(screen.queryByTestId('practice-round-previous-answer-banner')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /下一题/ }));
    fireEvent.click(screen.getByText('Option A'));
    fireEvent.click(screen.getByRole('button', { name: '提交答案' }));

    expect(await screen.findByText('100%')).toBeInTheDocument();
    expect(screen.queryByTestId('practice-completion-reset-disclosure')).toBeNull();
  });

  it('T6: bilingual practice.json keys exist in both zh-CN and en-US with matching placeholders', () => {
    expect(zhPractice.batch.drillCompleteWithReset).toContain('{{count}}');
    expect(enPractice.batch.drillCompleteWithReset).toContain('{{count}}');
    expect(zhPractice.batch.drillPreviousAnswerReset).toBeTruthy();
    expect(enPractice.batch.drillPreviousAnswerReset).toBeTruthy();
    expect(zhPractice.batch.drillPreviousAnswerKept).toBeTruthy();
    expect(enPractice.batch.drillPreviousAnswerKept).toBeTruthy();
    expect(zhPractice.batch.drillPreviousAnswerValue).toContain('{{answer}}');
    expect(enPractice.batch.drillPreviousAnswerValue).toContain('{{answer}}');
  });
});
