import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Question } from '@/api/questionBankApi';
import { handleAndroidBack } from '@/app/navigation/androidBackCoordinator';
import { QuestionBankManageView } from '../../QuestionBankManageView';
import PaperLibrary from '../PaperLibrary';
import PracticeRecords from '../PracticeRecords';

const { updatePaper, remove } = vi.hoisted(() => ({ updatePaper: vi.fn(), remove: vi.fn() }));
vi.mock('@/api/practiceApi', () => ({
  onPracticeSubmitted: () => () => {},
  practiceApi: {
    papers: async () => [{ id: 'paper', title: '物理练习', created_at: '2026-12-20', questions: [], config: {} }],
    list: async (_scope: string, submitted: boolean) => submitted ? [] : [{
      id: 'record', paper_id: 'paper', title: '统计学草稿', status: 'draft',
      updated_at: '2026-12-20', answered_count: 1, question_count: 5,
    }],
    updatePaper,
    remove,
  },
}));
vi.mock('@/features/chat/components/renderers', () => ({ MarkdownRenderer: () => null }));

const question: Question = {
  id: 'q1', questionLabel: '1', content: '计算总体通过率', questionType: 'short_answer',
  options: [], answer: '', explanation: '', tags: [], status: 'new', images: [],
  attemptCount: 0, correctCount: 0, isFavorite: false,
};

describe('mobile practice row menus', () => {
  beforeEach(() => vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'android' }));
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('keeps question selection and opening separate from the context actions', async () => {
    const open = vi.fn();
    const select = vi.fn();
    const history = vi.fn();
    render(<QuestionBankManageView questions={[question]} onViewDetail={open} onSelect={select} onViewHistory={history} />);
    expect(screen.queryByRole('button', { name: '更多' })).toBeNull();
    fireEvent.click(screen.getAllByRole('checkbox')[1]);
    expect(select).toHaveBeenCalledWith(['q1']);
    expect(open).not.toHaveBeenCalled();
    const row = screen.getByRole('button', { name: /计算总体通过率/ });
    fireEvent.keyDown(row, { key: 'F10', shiftKey: true });
    fireEvent.click(await screen.findByRole('menuitem', { name: '历史记录' }));
    expect(history).toHaveBeenCalledWith('q1');
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(row);
    expect(open).toHaveBeenCalledWith(question);
  });

  it('drops an old single-question confirmation when the user selects another question', async () => {
    const deleteQuestions = vi.fn();
    render(<QuestionBankManageView
      questions={[question, { ...question, id: 'q2', content: '计算分层通过率' }]}
      onDelete={deleteQuestions}
    />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /计算总体通过率/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除' }));
    const pending = screen.getByRole('button', { name: '取消' });
    expect(pending).toBeVisible();
    fireEvent.click(screen.getAllByRole('checkbox')[2]);
    // The selection toolbar has its own Cancel button, separate from the confirmation.
    await waitFor(() => expect(pending).not.toBeInTheDocument());
    expect(screen.queryByText('确认删除')).toBeNull();
    expect(screen.getByRole('button', { name: '取消' })).toBeVisible();
    expect(deleteQuestions).not.toHaveBeenCalled();
  });

  it('opens a paper by tap and requires confirmation before deleting it via its menu', async () => {
    render(<PaperLibrary examId="exam" onStartPaper={vi.fn()} onOpenPractice={vi.fn()} />);
    const row = await screen.findByRole('button', { name: '物理练习' });
    expect(screen.queryByText('打开试卷')).toBeNull();
    expect(screen.queryByRole('button', { name: '删除' })).toBeNull();
    fireEvent.contextMenu(row, { clientX: 138, clientY: 110 });
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除' }));
    expect(updatePaper).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    fireEvent.click(screen.getByRole('button', { name: '物理练习' }));
    expect(screen.getByRole('button', { name: '返回' })).toBeVisible();
    expect(updatePaper).not.toHaveBeenCalled();
  });

  it('does not offer mutation actions on read-only papers', async () => {
    render(<PaperLibrary examId="exam" readOnly onStartPaper={vi.fn()} onOpenPractice={vi.fn()} />);
    fireEvent.contextMenu(await screen.findByRole('button', { name: '物理练习' }));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('keeps the rename form visible on keyboard resize and closes it first on back', async () => {
    const { container } = render(<PaperLibrary examId="exam" onStartPaper={vi.fn()} onOpenPractice={vi.fn()} />);
    const root = container.firstElementChild!;
    Object.defineProperty(root, 'getClientRects', { value: () => [root.getBoundingClientRect()] });
    fireEvent.contextMenu(await screen.findByRole('button', { name: '物理练习' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '重命名' }));
    const form = screen.getByRole('textbox').closest('form')!;
    form.scrollIntoView = vi.fn();
    fireEvent(window.visualViewport ?? window, new Event('resize'));
    expect(form.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
    act(() => { expect(handleAndroidBack()).toBe(true); });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(updatePaper).not.toHaveBeenCalled();
  });

  it('keeps record deletion behind confirmation and the resume action separate', async () => {
    const onOpen = vi.fn();
    render(<PracticeRecords scopeId="exam" onOpen={onOpen} />);
    fireEvent.contextMenu(await screen.findByText('统计学草稿'));
    expect(remove).not.toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    fireEvent.contextMenu(screen.getByText('统计学草稿'));
    fireEvent.click(screen.getByRole('button', { name: '继续练习' }));
    expect(onOpen).toHaveBeenCalledWith('record', false);
    expect(screen.queryByRole('button', { name: '取消' })).toBeNull();
    expect(remove).not.toHaveBeenCalled();
  });
});
