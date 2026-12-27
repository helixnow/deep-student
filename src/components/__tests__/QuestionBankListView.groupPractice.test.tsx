import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Question, QuestionMaterial } from '@/api/questionBankApi';
import { QuestionBankListView } from '../QuestionBankListView';
import { QuestionBankManageView } from '../QuestionBankManageView';

afterEach(() => cleanup());

const material: QuestionMaterial = {
  id: 'qmat_1',
  content: '共享文章：并行训练把大批次拆到多卡。',
  images: [],
  source_refs: [{ source_id: 'src_1', page: 1 }],
  version: 1,
};

function question(id: string, groupPosition: number): Question {
  return {
    id,
    questionLabel: String(groupPosition + 1),
    content: `子题 ${groupPosition + 1}`,
    questionType: 'short_answer',
    options: [],
    answer: '答案',
    explanation: '',
    difficulty: 'easy',
    tags: [],
    status: 'new',
    attemptCount: 0,
    correctCount: 0,
    isFavorite: false,
    images: [],
    groupId: 'qgroup_1',
    groupPosition,
    groupLabel: '阅读理解一',
    materials: [material],
  };
}

describe('QuestionBankListView group materials', () => {
  it('practices the filtered set from the clicked row and preserves a separate full-group action', () => {
    const onStartGroupPractice = vi.fn();
    const onQuestionClick = vi.fn();
    const questions = [question('q_1', 0), question('q_2', 1), question('q_3', 2)];
    questions[0]!.difficulty = 'medium';
    render(<QuestionBankListView
      questions={questions}
      stats={{ total: 3, newCount: 3, inProgress: 0, mastered: 0, correctRate: 0, review: 0 }}
      onStartGroupPractice={onStartGroupPractice}
      onQuestionClick={onQuestionClick}
    />);
    fireEvent.click(screen.getByRole('button', { name: '简' }));
    fireEvent.click(screen.getByText('子题 3'));
    expect(onStartGroupPractice).toHaveBeenLastCalledWith(['q_2', 'q_3'], 'q_3');
    expect(onQuestionClick).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '练习筛选的 2 题' }));
    expect(onStartGroupPractice).toHaveBeenLastCalledWith(['q_2', 'q_3'], 'q_2');
    fireEvent.click(screen.getByRole('button', { name: /练习本组/ }));
    expect(onStartGroupPractice).toHaveBeenLastCalledWith(['q_1', 'q_2', 'q_3']);
  });

  it.each(['列表视图', '卡片视图'])('keeps answer browsing independent of row activation in %s', (layout) => {
    const onViewAnswer = vi.fn();
    const onQuestionClick = vi.fn();
    const onStartGroupPractice = vi.fn();
    const questions = [question('q_1', 0), question('q_2', 1), question('q_3', 2)];
    questions[0]!.difficulty = 'medium';
    render(<QuestionBankListView
      questions={questions}
      onViewAnswer={onViewAnswer}
      onQuestionClick={onQuestionClick}
      onStartGroupPractice={onStartGroupPractice}
    />);
    fireEvent.click(screen.getByRole('button', { name: layout }));
    const answer = screen.getAllByRole('button', { name: '查看答案' })[2]!;
    expect(answer.closest('[data-agent-entity]')).toBeNull();
    expect(screen.getByText(/点题干练习全部 3 题/)).toHaveTextContent('计时并保存进度');
    fireEvent.keyDown(answer, { key: 'Enter' });
    fireEvent.click(answer);
    expect(onViewAnswer).toHaveBeenCalledWith(2);
    expect(onQuestionClick).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '简' }));
    expect(screen.getByText(/点题干练习筛选的 2 题/)).toBeVisible();
    fireEvent.click(screen.getAllByRole('button', { name: '查看答案' })[1]!);
    expect(onViewAnswer).toHaveBeenNthCalledWith(2, 2);
    expect(onStartGroupPractice).not.toHaveBeenCalled();
    expect(onQuestionClick).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('子题 3'));
    expect(onStartGroupPractice).toHaveBeenCalledExactlyOnceWith(['q_2', 'q_3'], 'q_3');
    expect(onViewAnswer).toHaveBeenCalledTimes(2);
  });

  it('keeps keyboard practice and batch selection separate from browsing', () => {
    const onQuestionClick = vi.fn();
    const onViewAnswer = vi.fn();
    render(<QuestionBankListView
      questions={[question('q_1', 0), question('q_2', 1)]}
      onQuestionClick={onQuestionClick}
      onViewAnswer={onViewAnswer}
      onToggleFavorite={vi.fn()}
      onResetProgress={vi.fn()}
    />);
    fireEvent.click(screen.getByRole('button', { name: '卡片视图' }));
    const entry = screen.getByText('子题 2').closest('[data-agent-entity]')!;
    expect(entry).toHaveAccessibleDescription(/计时并保存进度/);
    fireEvent.keyDown(entry.querySelector('button')!, { key: 'Enter' });
    expect(onQuestionClick).not.toHaveBeenCalled();
    fireEvent.keyDown(entry, { key: ' ' });
    expect(onQuestionClick).toHaveBeenCalledExactlyOnceWith(1);
    fireEvent.click(screen.getByRole('button', { name: '管理' }));
    expect(screen.queryByRole('button', { name: '查看答案' })).toBeNull();
    expect(screen.queryByText(/计时并保存进度/)).toBeNull();
    fireEvent.click(screen.getByText('子题 1'));
    expect(onQuestionClick).toHaveBeenCalledTimes(1);
    expect(onViewAnswer).not.toHaveBeenCalled();
  });

  it('shows the current partial verdict rather than an incorrect or historical correct badge', () => {
    render(<QuestionBankListView questions={[{
      ...question('q_partial', 0), attemptCount: 2, correctCount: 1, isCorrect: false, lastPracticeStatus: 'partial',
    }]} />);
    expect(screen.getByText('部分正确')).toBeVisible();
    expect(screen.queryByLabelText('回答错误')).toBeNull();
    expect(screen.queryByLabelText('回答正确')).toBeNull();
  });

  it('renders shared material once per contiguous group and starts group practice with stable ids', () => {
    const onStartGroupPractice = vi.fn();
    const questions = [question('q_1', 0), question('q_2', 1)];

    render(
      <QuestionBankListView
        questions={questions}
        onStartGroupPractice={onStartGroupPractice}
      />,
    );

    expect(screen.getAllByText(/共享文章：并行训练/)).toHaveLength(1);
    expect(screen.getByText('阅读理解一')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /练习本组/ }));
    expect(onStartGroupPractice).toHaveBeenCalledWith(['q_1', 'q_2']);
  });

  it('keeps filter pills horizontally scrollable with scroll hint at 360px in list and manage views', () => {
    const questions = [question('q_1', 0), question('q_2', 1)];

    render(<QuestionBankListView questions={questions} />);

    const strip = screen.getByTestId('qbank-filter-pills-scroll');
    expect(strip.className).toContain('overflow-x-auto');
    expect(strip.className).toContain('overscroll-x-contain');
    expect(strip.className).toContain('max-w-full');

    Object.defineProperty(strip, 'clientWidth', { configurable: true, value: 300 });
    Object.defineProperty(strip, 'scrollWidth', { configurable: true, value: 520 });
    Object.defineProperty(strip, 'scrollLeft', { configurable: true, writable: true, value: 0 });
    fireEvent.scroll(strip);

    expect(screen.getByTestId('qbank-filter-scroll-hint')).toBeInTheDocument();
    expect(strip.style.maskImage).toContain('linear-gradient');

    strip.scrollLeft = 220;
    fireEvent.scroll(strip);
    expect(screen.queryByTestId('qbank-filter-scroll-hint')).not.toBeInTheDocument();

    cleanup();

    render(<QuestionBankManageView questions={questions} showCsvActions={false} />);
    fireEvent.click(screen.getByRole('button', { name: /筛选|filter/i }));
    const manageFilters = screen.getByTestId('qbank-manage-filters');
    expect(manageFilters.className).toContain('max-w-full');
    const pillRows = Array.from(manageFilters.children) as HTMLElement[];
    expect(pillRows.length).toBeGreaterThanOrEqual(3);
    for (const row of pillRows) {
      expect(row.className).toContain('overflow-x-auto');
      expect(row.className).toContain('max-w-full');
      expect(row.className).toContain('flex-nowrap');
    }
  });
});

it('marks question figures and source references without counting answer pictures', () => {
  const stem = { id: 'att_stem', name: 'stem.png', hash: '', mime: 'image/png' };
  const answer = { ...stem, id: 'att_answer', role: 'answer' as const };
  render(<QuestionBankListView questions={[
    { ...question('q1', 0), images: [stem, answer] },
    { ...question('q2', 1), images: [answer] },
    { ...question('q3', 2), sourceRefs: [{ source_id: 'src', page: 2 }] },
  ]} />);
  expect(screen.getByRole('img', { name: '配图 1 张' })).toBeVisible();
  expect(screen.getByRole('img', { name: '原题来源' })).toBeVisible();
  expect(screen.queryByAltText('stem.png')).toBeNull();
});
