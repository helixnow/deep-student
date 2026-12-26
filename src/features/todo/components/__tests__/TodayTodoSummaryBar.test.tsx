import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const { mockSnapshot, openTodayReviewTargetMock, openDailySprintMock } = vi.hoisted(() => ({
  mockSnapshot: { cards: 5, mistakes: 1, notes: 0, total: 6 },
  openTodayReviewTargetMock: vi.fn(),
  openDailySprintMock: vi.fn(),
}));

vi.mock('@/features/learning-today', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/features/learning-today')>(),
  subscribeTodayLearning: () => () => {},
  getTodayLearningSnapshot: () => mockSnapshot,
  refreshTodayLearning: vi.fn(async () => mockSnapshot),
  openTodayReviewTarget: openTodayReviewTargetMock,
  useTodayTodoCount: (external?: number) => external ?? 0,
}));

vi.mock('@/components/exam-sprint', () => ({
  openDailySprint: openDailySprintMock,
  useSprintLauncherSnapshot: () => ({
    readiness: {
      selectedSprintCount: 6,
      estimatedSprintMinutes: 2,
    },
  }),
}));

import { TodayTodoSummaryBar } from '../main/TodayTodoSummaryBar';

describe('TodayTodoSummaryBar (compact narrow layout & learner language)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSnapshot.cards = 5;
    mockSnapshot.mistakes = 1;
    mockSnapshot.notes = 0;
    mockSnapshot.total = 6;
  });

  it('renders inline non-wrapping metrics without FSRS jargon and a compact h-9 sprint button', () => {
    const onOpenTodos = vi.fn();
    render(
      <TodayTodoSummaryBar
        inTodayTodoView
        todoDueCount={3}
        onOpenTodos={onOpenTodos}
      />,
    );

    const card = screen.getByTestId('today-study-summary-card');
    expect(card.textContent).not.toContain('FSRS');

    const metricsRow = screen.getByTestId('today-summary-metrics-row');
    expect(metricsRow.className).toContain('flex-nowrap');
    expect(metricsRow.className).not.toContain('flex-wrap');

    const cardsBtn = screen.getByTestId('today-summary-cards');
    const mistakesBtn = screen.getByTestId('today-summary-mistakes');
    const todosBtn = screen.getByTestId('today-summary-todos');
    expect(cardsBtn).toHaveTextContent('5');
    expect(cardsBtn).toHaveAccessibleName('可练闪卡 5');
    expect(mistakesBtn).toHaveTextContent('题目');
    expect(mistakesBtn).toHaveTextContent('1');
    expect(todosBtn).toHaveTextContent('3');

    const sprintBtn = screen.getByTestId('today-summary-sprint');
    expect(sprintBtn.className).toContain('h-9');
    expect(sprintBtn.className).toContain('w-full');

    fireEvent.click(mistakesBtn);
    expect(openTodayReviewTargetMock).toHaveBeenCalledWith('mistakes');

    fireEvent.click(todosBtn);
    expect(onOpenTodos).toHaveBeenCalledTimes(1);

    fireEvent.click(sprintBtn);
    expect(openDailySprintMock).toHaveBeenCalledWith({ source: 'todo-today' });
  });
});
