import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import zhPractice from '@/locales/zh-CN/practice.json';
import enPractice from '@/locales/en-US/practice.json';
import zhLearningHub from '@/locales/zh-CN/learningHub.json';
import enLearningHub from '@/locales/en-US/learningHub.json';

const mocks = vi.hoisted(() => ({
  showGlobalNotification: vi.fn(),
  invoke: vi.fn(async () => undefined),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: mocks.showGlobalNotification,
}));

vi.mock('@/components/custom-scroll-area', () => ({
  CustomScrollArea: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/features/anki/generateCardsFromText', () => ({
  generateCardsFromText: vi.fn(async () => ({ ok: true })),
}));

import { QuestionBankListView } from '../QuestionBankListView';
import { ReviewQuestionsView } from '../ReviewQuestionsView';
import type { Question } from '@/api/questionBankApi';

const sampleQuestion: Question = {
  id: 'q-reset-1',
  questionLabel: 'Q1',
  content: 'Synthetic question for reset consistency check',
  questionType: 'single_choice',
  options: [
    { key: 'A', content: 'Choice A' },
    { key: 'B', content: 'Choice B' },
  ],
  answer: 'A',
  userAnswer: 'B',
  isCorrect: false,
  attemptCount: 1,
  correctCount: 0,
  tags: ['algebra'],
  status: 'review',
  isFavorite: false,
};

describe('Question reset confirmation wording and single-toast consistency', () => {
  beforeEach(() => {
    mocks.showGlobalNotification.mockReset();
    mocks.invoke.mockReset();
  });

  it('shows full review-plan, mastery, and cross-device sync notice in QuestionBankListView inline reset confirmation and keeps zh-CN/en-US aligned', async () => {
    const onResetProgress = vi.fn(async (ids: string[]) => {
      mocks.showGlobalNotification(
        'success',
        zhLearningHub.exam.resetProgressSuccess.replace('{{count}}', String(ids.length)),
      );
    });

    render(
      <QuestionBankListView
        questions={[sampleQuestion]}
        examId="exam-reset-1"
        onResetProgress={onResetProgress}
      />,
    );

    // Enter batch edit mode, select the question, and arm inline batch reset.
    fireEvent.click(screen.getByRole('button', { name: '管理' }));
    fireEvent.click(screen.getByRole('button', { name: '全选' }));
    fireEvent.click(screen.getByRole('button', { name: '重置' }));

    const alertZh = screen.getByRole('alert');
    expect(alertZh).toHaveTextContent('已有复习计划和知识点掌握度会保留');
    expect(alertZh).toHaveTextContent('同步会影响其他设备');

    // Confirming reset emits only the host handler's single success toast (no duplicate).
    fireEvent.click(screen.getByRole('button', { name: '确认' }));
    await waitFor(() => expect(onResetProgress).toHaveBeenCalledWith(['q-reset-1']));
    const successCalls = mocks.showGlobalNotification.mock.calls.filter(([type]) => type === 'success');
    expect(successCalls).toHaveLength(1);

    // Verify both zh-CN and en-US locale bundles keep aligned reset confirmation copy.
    expect(zhPractice.questionBank.confirmResetDesc).toContain('已有复习计划和知识点掌握度会保留');
    expect(zhPractice.questionBank.confirmResetDesc).toContain('同步会影响其他设备');
    expect(enPractice.questionBank.confirmResetDesc).toMatch(/review plans and topic mastery are kept/i);
    expect(enPractice.questionBank.confirmResetDesc).toMatch(/other devices when they sync/i);
    expect(zhLearningHub.exam.library.confirmResetInline).toContain('已有复习计划和知识点掌握度会保留');
    expect(enLearningHub.exam.library.confirmResetInline).toMatch(/review plans and topic mastery are kept/i);
  });

  it('does not stack a second success toast when ReviewQuestionsView delegates reset to ExamContentView', async () => {
    const onResetProgress = vi.fn(async (ids: string[]) => {
      mocks.showGlobalNotification(
        'success',
        zhLearningHub.exam.resetProgressSuccess.replace('{{count}}', String(ids.length)),
      );
    });

    render(
      <ReviewQuestionsView
        questions={[sampleQuestion]}
        onResetProgress={onResetProgress}
      />,
    );

    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: '重置' }));
    fireEvent.click(screen.getByRole('button', { name: '确认重置 1 题' }));

    await waitFor(() => expect(onResetProgress).toHaveBeenCalledWith(['q-reset-1']));

    const successCalls = mocks.showGlobalNotification.mock.calls.filter(([type]) => type === 'success');
    expect(successCalls).toHaveLength(1);
    expect(successCalls[0][1]).toBe('已重置 1 道题目的学习进度');
  });

  it('avoids duplicate error toast when parent reset handler already marked error as notified', async () => {
    const notifiedError = Object.assign(new Error('backend busy'), { __notified: true });
    const onResetProgress = vi.fn(async () => {
      mocks.showGlobalNotification('error', notifiedError, 'Reset failed');
      throw notifiedError;
    });

    render(
      <ReviewQuestionsView
        questions={[sampleQuestion]}
        onResetProgress={onResetProgress}
      />,
    );

    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: '重置' }));
    fireEvent.click(screen.getByRole('button', { name: '确认重置 1 题' }));

    await waitFor(() => expect(onResetProgress).toHaveBeenCalledTimes(1));
    const errorCalls = mocks.showGlobalNotification.mock.calls.filter(([type]) => type === 'error');
    expect(errorCalls).toHaveLength(1);
  });
});
