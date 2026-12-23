import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { expect, it, vi } from 'vitest';
import { useQuestionBankStore } from '@/stores/questionBankStore';
import { LearningTrendChart } from '../LearningTrendChart';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue([]) }));

it('requests exactly the displayed number of local days, including today', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(2026, 11, 23, 0, 5));
    render(<LearningTrendChart examId="exam" />);
    for (const [label, start] of [
      ['近7天', '2026-12-17'],
      ['今日', '2026-12-23'],
      ['近30天', '2026-11-24'],
      ['近90天', '2026-09-25'],
      ['近365天', '2025-12-24'],
    ]) {
      const button = await screen.findByRole('button', { name: label });
      if (button.getAttribute('aria-pressed') !== 'true') fireEvent.click(button);
      await waitFor(() => expect(invoke).toHaveBeenLastCalledWith('qbank_get_learning_trend', {
        request: { exam_id: 'exam', start_date: start, end_date: '2026-12-23' },
      }));
    }
  } finally {
    vi.useRealTimers();
  }
});

it('counts back from a supplied end date across leap day and honors an explicit start', async () => {
  const { setDateRange, loadLearningTrend } = useQuestionBankStore.getState();
  setDateRange('month');
  await loadLearningTrend('exam', undefined, '2024-03-01');
  expect(invoke).toHaveBeenLastCalledWith('qbank_get_learning_trend', {
    request: { exam_id: 'exam', start_date: '2024-02-01', end_date: '2024-03-01' },
  });
  await loadLearningTrend('exam', '2024-02-29', '2024-03-01');
  expect(invoke).toHaveBeenLastCalledWith('qbank_get_learning_trend', {
    request: { exam_id: 'exam', start_date: '2024-02-29', end_date: '2024-03-01' },
  });
});
