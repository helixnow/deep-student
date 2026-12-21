import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const mocks = vi.hoisted(() => ({
  listMistakes: vi.fn(),
  openQuestionInExam: vi.fn(),
  openDueMistakesReview: vi.fn(),
  // 稳定引用：每次渲染换新 t 会让 load 重建、重复请求
  t: (key: string, options?: Record<string, unknown>) => {
    const map: Record<string, string> = {
      'learningHub:mistakeBook.summary': `${options?.count} 道错题 · 来自 ${options?.exams} 个题目集`,
      'learningHub:mistakeBook.summaryFiltered': `筛选出 ${options?.count} 道 · 共 ${options?.all} 道错题`,
      'learningHub:mistakeBook.reviewDue': '复习到期错题',
      'learningHub:mistakeBook.refresh': '刷新错题本',
      'learningHub:mistakeBook.examFilter': '按题目集筛选',
      'learningHub:mistakeBook.allExams': '全部题目集',
      'learningHub:mistakeBook.sortLabel': '错题排序',
      'learningHub:mistakeBook.sort.recent': '最近做错',
      'learningHub:mistakeBook.sort.errors': '错得最多',
      'learningHub:mistakeBook.wrongTimes': `错 ${options?.count} 次`,
      'learningHub:mistakeBook.myAnswer': '我的答案',
      'learningHub:mistakeBook.correctAnswer': '正确答案',
      'learningHub:mistakeBook.redo': '去题目集重做',
      'learningHub:mistakeBook.redoAll': `重做这 ${options?.count} 题`,
      'learningHub:mistakeBook.redoSelected': `重做所选 ${options?.count} 题`,
      'learningHub:mistakeBook.clearSelection': '取消选择',
      'learningHub:mistakeBook.empty': '还没有错题',
      'learningHub:mistakeBook.noMatches': '没有匹配的错题',
      'review:questionType.single_choice': '单选题',
      'review:questions.errorCause.neverCorrect': '从未答对',
    };
    return map[key] ?? key;
  },
}));

vi.mock('../mistakeBookApi', () => ({ listMistakes: mocks.listMistakes, MISTAKE_REDO_LIMIT: 100 }));
vi.mock('../mistakeBookNavigation', () => ({ openQuestionInExam: mocks.openQuestionInExam }));
vi.mock('../MistakeRedoOverlay', () => ({
  default: ({ questionIds, examNames, onClose }: {
    questionIds: string[];
    examNames: Record<string, string | null>;
    onClose: () => void;
  }) => (
    <div data-testid="redo-overlay" data-ids={questionIds.join(',')} data-exams={JSON.stringify(examNames)}>
      <button type="button" onClick={onClose}>关闭重做</button>
    </div>
  ),
}));
vi.mock('@/features/learning-today/dueMistakesReview', () => ({ openDueMistakesReview: mocks.openDueMistakesReview }));
vi.mock('@/components/practice/QuestionFollowUpBar', () => ({
  QuestionFollowUpBar: () => <div data-testid="follow-up" />,
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ i18n: { language: 'zh-CN' }, t: mocks.t }),
}));

import { MistakeBookView } from '../MistakeBookView';

const question = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  questionLabel: '',
  content: `题干 ${id}`,
  questionType: 'single_choice',
  answer: 'A',
  userAnswer: 'B',
  attemptCount: 2,
  correctCount: 0,
  lastAttemptAt: new Date().toISOString(),
  ...overrides,
});

const page = (items: Array<{ id: string; examId: string; examName: string }>, overrides: Record<string, unknown> = {}) => ({
  items: items.map(({ id, examId, examName }) => ({ question: question(id), examId, examName })),
  total: items.length,
  page: 1,
  hasMore: false,
  exams: [
    { examId: 'exam-a', examName: '高数', count: 2 },
    { examId: 'exam-b', examName: '英语', count: 1 },
  ],
  ...overrides,
});

describe('MistakeBookView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lists mistakes across question sets and opens one back in its set', async () => {
    mocks.listMistakes.mockResolvedValue(page([
      { id: 'q1', examId: 'exam-a', examName: '高数' },
      { id: 'q2', examId: 'exam-b', examName: '英语' },
    ], { total: 3 }));
    render(<MistakeBookView search="" />);

    expect(await screen.findByText('题干 q1')).toBeInTheDocument();
    expect(mocks.listMistakes).toHaveBeenCalledWith({ examId: null, search: '', sort: 'recent', page: 1 });
    expect(screen.getByText('3 道错题 · 来自 2 个题目集')).toBeInTheDocument();
    expect(screen.getByText(/高数 · 单选题 · 错 2 次/)).toBeInTheDocument();
    expect(screen.getAllByText('从未答对')).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: /题干 q1/ }));
    expect(screen.getByText('我的答案')).toBeInTheDocument();
    expect(screen.getByText('B')).toBeInTheDocument();
    expect(screen.getByTestId('follow-up')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '去题目集重做' }));
    expect(mocks.openQuestionInExam).toHaveBeenCalledWith('exam-a', 'q1');

    fireEvent.click(screen.getByRole('button', { name: '复习到期错题' }));
    expect(mocks.openDueMistakesReview).toHaveBeenCalled();
  });

  it('refetches with the chosen question set and sort', async () => {
    mocks.listMistakes.mockResolvedValue(page([{ id: 'q1', examId: 'exam-a', examName: '高数' }]));
    render(<MistakeBookView search="极限" />);
    await screen.findByText('题干 q1');

    fireEvent.change(screen.getByLabelText('按题目集筛选'), { target: { value: 'exam-b' } });
    await waitFor(() => expect(mocks.listMistakes).toHaveBeenLastCalledWith(
      { examId: 'exam-b', search: '极限', sort: 'recent', page: 1 },
    ));

    fireEvent.click(screen.getByRole('radio', { name: '错得最多' }));
    await waitFor(() => expect(mocks.listMistakes).toHaveBeenLastCalledWith(
      { examId: 'exam-b', search: '极限', sort: 'errors', page: 1 },
    ));
    expect(screen.getByText('筛选出 1 道 · 共 3 道错题')).toBeInTheDocument();
  });

  it('redoes the listed mistakes as one set, or only the ticked ones, then reloads', async () => {
    mocks.listMistakes.mockResolvedValue(page([
      { id: 'q1', examId: 'exam-a', examName: '高数' },
      { id: 'q2', examId: 'exam-b', examName: '英语' },
    ]));
    render(<MistakeBookView search="" />);
    await screen.findByText('题干 q1');

    fireEvent.click(screen.getByRole('button', { name: '重做这 2 题' }));
    const overlay = await screen.findByTestId('redo-overlay');
    expect(overlay).toHaveAttribute('data-ids', 'q1,q2');
    expect(JSON.parse(overlay.getAttribute('data-exams') ?? '{}')).toEqual({ 'exam-a': '高数', 'exam-b': '英语' });

    fireEvent.click(screen.getByRole('button', { name: '关闭重做' }));
    await waitFor(() => expect(screen.queryByTestId('redo-overlay')).toBeNull());
    await waitFor(() => expect(mocks.listMistakes).toHaveBeenCalledTimes(2));

    fireEvent.click(screen.getByRole('checkbox', { name: '题干 q2' }));
    expect(screen.getByRole('button', { name: '取消选择' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重做所选 1 题' }));
    expect(await screen.findByTestId('redo-overlay')).toHaveAttribute('data-ids', 'q2');
  });

  it('says so when there are no mistakes yet', async () => {
    mocks.listMistakes.mockResolvedValue({ items: [], total: 0, page: 1, hasMore: false, exams: [] });
    render(<MistakeBookView search="" />);
    expect(await screen.findByText('还没有错题')).toBeInTheDocument();
    expect(screen.queryByLabelText('按题目集筛选')).toBeNull();
    expect(screen.queryByRole('button', { name: /重做/ })).toBeNull();
  });

  it('does not redo stale results while a new filter is pending or failed', async () => {
    let reject!: (error: Error) => void;
    const pending = new Promise((_, fail) => { reject = fail; });
    mocks.listMistakes.mockResolvedValueOnce(page([{ id: 'old', examId: 'exam-a', examName: '高数' }]))
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(page([{ id: 'new', examId: 'exam-b', examName: '英语' }]));
    const view = render(<MistakeBookView search="" />);
    fireEvent.click(await screen.findByRole('checkbox', { name: '题干 old' }));
    view.rerender(<MistakeBookView search="new" />);
    expect(screen.queryByText('题干 old')).toBeNull();
    expect(screen.queryByRole('button', { name: /重做/ })).toBeNull();
    await act(async () => reject(new Error('offline')));
    expect(await screen.findByRole('alert')).toHaveTextContent('offline');
    expect(screen.queryByRole('button', { name: /重做/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'learningHub:mistakeBook.retry' }));
    expect(await screen.findByRole('checkbox', { name: '题干 new' })).not.toBeChecked();
  });

  it('keeps the second page, selection and keyboard focus when a cause is saved', async () => {
    const user = userEvent.setup();
    const first = page([{ id: 'first', examId: 'exam-a', examName: '高数' }], { hasMore: true, total: 2 });
    const second = page([{ id: 'second', examId: 'exam-b', examName: '英语' }], { page: 2, total: 2 });
    mocks.listMistakes.mockImplementation(async ({ page }) => page === 1 ? first : second);
    render(<MistakeBookView search="" />);
    await user.click(await screen.findByRole('button', { name: 'learningHub:mistakeBook.loadMore' }));
    const selected = await screen.findByRole('checkbox', { name: '题干 second' });
    selected.focus();
    await user.keyboard(' ');
    await user.tab();
    await user.keyboard('{Enter}');
    const row = screen.getByRole('button', { name: /题干 second/, expanded: true });
    expect(row).toHaveFocus();
    await act(async () => { window.dispatchEvent(new CustomEvent('qbank:refresh')); });
    expect(selected).toBeInTheDocument();
    expect(selected).toBeChecked();
    expect(row).toHaveFocus();
    expect(screen.getByRole('button', { name: '重做所选 1 题' })).toBeEnabled();
  });
});
