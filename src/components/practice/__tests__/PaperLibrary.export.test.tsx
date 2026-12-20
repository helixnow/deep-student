import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import PaperLibrary from '../PaperLibrary';

const { exportPaperToFile, studentPaper } = vi.hoisted(() => ({
  exportPaperToFile: vi.fn(),
  studentPaper: {
    id: 'student',
    title: '物理练习',
    created_at: '2026-12-20',
    questions: [],
    config: { include_answers: false, include_explanations: false, export_format: 'markdown' },
  },
}));
vi.mock('@/api/practiceApi', () => ({
  onPracticeSubmitted: () => () => {},
  practiceApi: { papers: async () => [studentPaper], list: async () => [] },
}));
vi.mock('@/features/chat/components/renderers', () => ({ MarkdownRenderer: () => null }));
vi.mock('../PracticeRecords', () => ({ default: () => null }));
vi.mock('../paperExport', () => ({ exportPaperToFile }));
vi.mock('../PaperGenerator', () => ({
  default: ({ onGenerate }: { onGenerate: (paper: typeof studentPaper) => void }) =>
    <button onClick={() => onGenerate(studentPaper)}>生成学生卷</button>,
}));

afterEach(cleanup);

it('uses each paper’s original visibility options on generation and reopen, including after a one-off export change', async () => {
  render(<PaperLibrary examId="exam" onStartPaper={vi.fn()} onOpenPractice={vi.fn()} />);
  fireEvent.click(await screen.findByText('生成试卷'));
  fireEvent.click(await screen.findByText('生成学生卷'));
  const answers = screen.getByRole('checkbox', { name: '包含答案' });
  expect(answers).not.toBeChecked();
  expect(screen.getByRole('checkbox', { name: '包含解析' })).not.toBeChecked();
  expect(screen.getByRole('combobox', { name: '导出格式' })).toHaveValue('markdown');
  fireEvent.click(screen.getByText('导出'));
  await waitFor(() => expect(exportPaperToFile).toHaveBeenCalledWith(studentPaper, {
    format: 'markdown', includeAnswers: false, includeExplanations: false,
  }));
  fireEvent.click(answers);
  expect(answers).toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  fireEvent.click(await screen.findByText('打开试卷'));
  expect(screen.getByRole('checkbox', { name: '包含答案' })).not.toBeChecked();
  expect(screen.getByRole('checkbox', { name: '包含解析' })).not.toBeChecked();
});
