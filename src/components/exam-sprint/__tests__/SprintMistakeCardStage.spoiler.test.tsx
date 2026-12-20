import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SprintMistakeCardStage } from '../cards/SprintMistakeCardStage';
import type { SprintCompoundMistakeItem } from '../sprintContracts';

vi.mock('@/components/questionImageLoader', () => ({
  QUESTION_IMAGE_LOAD_ERROR: '__error__',
  loadQuestionImageUrls: vi.fn(async (imgs: Array<{ id: string }>) =>
    Object.fromEntries(imgs.map((img) => [img.id, `blob:${img.id}`])),
  ),
}));

afterEach(() => {
  cleanup();
});

function makeMistakeItem(overrides: Partial<SprintCompoundMistakeItem> = {}): SprintCompoundMistakeItem {
  return {
    kind: 'mistake_question',
    sprintItemId: 'mistake:plan_1',
    planId: 'plan_1',
    examId: 'exam_1',
    examName: 'Signal Processing',
    questionId: 'q_var_1',
    originalQuestionId: 'q_orig_1',
    isVariant: true,
    variantBadgeReason: 'high_lapses',
    questionType: 'single_choice',
    content: 'What is the Nyquist rate of sin(200πt)?',
    options: [
      { key: 'A', content: '100 Hz' },
      { key: 'B', content: '200 Hz' },
    ],
    images: [
      { id: 'img_q', name: 'spectrum.png', mime: 'image/png', hash: 'hq', role: 'Question' as never },
      { id: 'img_a', name: 'nyquist_ans.png', mime: 'image/png', hash: 'ha', role: 'Answer' as never },
      { id: 'img_s', name: 'full_sheet.png', mime: 'image/png', hash: 'hs', role: 'Source' as never },
    ],
    materials: [
      {
        id: 'mat_1',
        content: 'Shared sampling theorem figure',
        version: 1,
        images: [
          { id: 'mat_ans', name: 'mat_ans.png', mime: 'image/png', hash: 'hma', role: 'Answer' as never },
        ],
      },
    ],
    answer: 'B',
    explanation: '2 * 100 Hz = 200 Hz.',
    structuredData: null,
    originalPromptPreview: 'Original mistake prompt text',
    originalAnswerPreview: 'B',
    lapsesCount: 3,
    repetitions: 1,
    intervalDays: 1,
    sourceAnchor: null,
    triage: {
      RetrievabilityNow: 0.6,
      retrievabilityAtExam: 0.4,
      examWeight: 1,
      difficultyFactor: 1,
      estimatedSeconds: 45,
      utilityScore: 2.5,
    } as never,
    ...overrides,
  };
}

describe('SprintMistakeCardStage anti-spoiler & card switch state reset', () => {
  it('displays a multi-blank reference in order without exposing stored JSON', () => {
    const item = makeMistakeItem({
      questionType: 'fill_blank', options: null, images: [], materials: [],
      answer: '["0.45","0.50"]', isVariant: false,
    });
    const { container } = render(
      <SprintMistakeCardStage
        item={item}
        revealed
        selectedOptionKeys={[]}
        scratchpadText=""
        onSelectOptionKey={vi.fn()}
        onScratchpadChange={vi.fn()}
        onReveal={vi.fn()}
      />,
    );
    expect(container).toHaveTextContent(/1\. 0\.45\s*2\. 0\.50/);
    expect(container.textContent).not.toContain(item.answer);
  });

  it('keeps a revealed selection legible and ungraded without an answer key', () => {
    const onSelectOptionKey = vi.fn();
    render(
      <SprintMistakeCardStage
        item={makeMistakeItem({ answer: '', images: [], materials: [] })}
        revealed
        selectedOptionKeys={['A']}
        scratchpadText=""
        onSelectOptionKey={onSelectOptionKey}
        onScratchpadChange={vi.fn()}
        onReveal={vi.fn()}
      />,
    );

    const choice = screen.getByTestId('sprint-option-A');
    expect(choice).toBeDisabled();
    expect(choice).toHaveClass('disabled:!opacity-100', 'border-primary/50');
    expect(screen.queryByTestId('sprint-mistake-feedback')).toBeNull();
    fireEvent.click(choice);
    expect(onSelectOptionKey).not.toHaveBeenCalled();
  });

  it('filters capitalized Answer/Source roles on front face, reveals answer images on back, and resets originalExpanded when item changes', async () => {
    const firstItem = makeMistakeItem();
    const { rerender } = render(
      <SprintMistakeCardStage
        item={firstItem}
        revealed={false}
        selectedOptionKeys={[]}
        scratchpadText=""
        onSelectOptionKey={vi.fn()}
        onScratchpadChange={vi.fn()}
        onReveal={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByAltText('spectrum.png')).toBeInTheDocument());
    expect(screen.queryByAltText('nyquist_ans.png')).toBeNull();
    expect(screen.queryByAltText('full_sheet.png')).toBeNull();
    expect(screen.queryByAltText('mat_ans.png')).toBeNull();

    // Reveal back face and expand original mistake comparison
    rerender(
      <SprintMistakeCardStage
        item={firstItem}
        revealed
        selectedOptionKeys={['B']}
        scratchpadText=""
        onSelectOptionKey={vi.fn()}
        onScratchpadChange={vi.fn()}
        onReveal={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByAltText('nyquist_ans.png')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByAltText('mat_ans.png')).toBeInTheDocument());
    expect(screen.queryByAltText('full_sheet.png')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /原始试卷图片/ }));
    expect(await screen.findByAltText('full_sheet.png')).toBeInTheDocument();

    const compareBtn = screen.getByTestId('sprint-compare-original');
    expect(compareBtn).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(compareBtn);
    expect(compareBtn).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Original mistake prompt text')).toBeInTheDocument();

    // Switch to next mistake item while component remains mounted
    const secondItem = makeMistakeItem({
      sprintItemId: 'mistake:plan_2',
      planId: 'plan_2',
      questionId: 'q_var_2',
      originalPromptPreview: 'Second original prompt preview',
    });
    rerender(
      <SprintMistakeCardStage
        item={secondItem}
        revealed
        selectedOptionKeys={[]}
        scratchpadText=""
        onSelectOptionKey={vi.fn()}
        onScratchpadChange={vi.fn()}
        onReveal={vi.fn()}
      />,
    );

    await waitFor(() =>
      expect(screen.getByTestId('sprint-compare-original')).toHaveAttribute('aria-expanded', 'false'),
    );
    expect(screen.queryByText('Second original prompt preview')).toBeNull();
  });
});
