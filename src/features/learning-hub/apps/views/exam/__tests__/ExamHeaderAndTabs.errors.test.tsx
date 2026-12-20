import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ExamHeaderAndTabs, type ExamHeaderAndTabsProps } from '../ExamHeaderAndTabs';

vi.mock('@/components/practice/QBankAgentDiffBar', () => ({ QBankAgentDiffBar: () => null }));
vi.mock('../ExamViewPrimitives', () => ({ StatsSummary: () => null }));

it('keeps the full path focusable and actions independent of the error disclosure', () => {
  const path = '/folder/' + 'abcdefgh'.repeat(45) + '-tail.pdf';
  const props: ExamHeaderAndTabsProps = {
    sessionId: 'exam', readOnly: false, isSmallScreen: true, isCompactContainer: true,
    isLoading: false, hasQuestions: true, questionsCount: 123, viewMode: 'list',
    gradingMode: 'on_submit', practiceMode: 'sequential', modeOptions: [], secondaryTabs: [],
    sm2DueCount: 0, isImportingSession: true, isResuming: false, resumeError: path, error: path,
    isAdvancedRuntimeTimer: false, advancedTimerRemaining: null, elapsedTime: 0, isTimerRunning: false,
    activeQuestionId: null, activeDragQuestion: null, activeDragQuestionIndex: null, activeDragQuestionMeta: null,
    pendingReviewExitView: null, pendingPracticeExitView: null, pendingDraftNavigation: null,
    activeGenerationTask: null, pendingAuthoringDrafts: [], confirmingDraftJobId: null,
    onToggleTimer: vi.fn(), onQuestionDragStart: vi.fn(), onRequestViewMode: vi.fn(), onSelectMode: vi.fn(),
    onResumeImport: vi.fn(), onRetryQuestions: vi.fn(), onOpenExport: vi.fn(), onCreateQuestionEntry: vi.fn(),
    onOpenAiGeneration: vi.fn(), onOpenUploadEntry: vi.fn(), onOpenCsvImport: vi.fn(), onOpenImportAudit: vi.fn(),
    onCancelReviewExit: vi.fn(), onConfirmReviewExit: vi.fn(), onCancelPracticeExit: vi.fn(),
    onConfirmPracticeExit: vi.fn(), onCancelDiscardDraft: vi.fn(), onConfirmDiscardDraft: vi.fn(),
    onOpenGenerationProgress: vi.fn(), onConfirmPendingDraft: vi.fn(), onReviewPendingDraft: vi.fn(),
    onRevertQuestions: vi.fn(), onFocusQuestionById: vi.fn(),
  };
  const { rerender } = render(<ExamHeaderAndTabs {...props} />);
  const collapseError = (title: string) => {
    const message = screen.getByRole('alert');
    expect(message).toHaveTextContent(path);
    expect(message).toHaveAttribute('tabindex', '0');
    expect(message).toHaveClass('overflow-y-auto', '[overflow-wrap:anywhere]');
    const summary = screen.getByText(title);
    expect(summary).toHaveTextContent('tail.pdf');
    fireEvent.click(summary);
    expect(message.closest('details')).not.toHaveAttribute('open');
  };

  collapseError('题目加载失败');
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(props.onRetryQuestions).toHaveBeenCalledOnce();
  expect(props.onResumeImport).not.toHaveBeenCalled();

  rerender(<ExamHeaderAndTabs {...props} error={null} />);
  expect(screen.getByText('导入中断，已保存 123 道题目')).toBeInTheDocument();
  collapseError('恢复导入失败');
  fireEvent.click(screen.getByRole('button', { name: '从中断处继续' }));
  expect(props.onResumeImport).toHaveBeenCalledOnce();
});
