import React from 'react';
import { getLocalSprintDateKey, getSprintCheckpointStorageKey } from '@/components/exam-sprint/sprintCheckpointStorage';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { snapshot, openTodayReviewTarget, openDailySprint, todoState, sprintState } = vi.hoisted(() => ({
  snapshot: { cards: 0, mistakes: 0, notes: 0, dueNotes: [] as unknown[] },
  openTodayReviewTarget: vi.fn(),
  openDailySprint: vi.fn(),
  todoState: { count: 0 },
  sprintState: {
    readiness: null as { selectedSprintCount: number; estimatedSprintMinutes: number } | null,
  },
}));

vi.mock('../todayLearningStore', () => ({
  getTodayLearningSnapshot: () => snapshot,
  subscribeTodayLearning: () => () => {},
  refreshTodayLearning: async () => {},
}));
vi.mock('../openTodayReview', () => ({ openTodayReviewTarget }));
vi.mock('../todayTodoCount', () => ({
  useTodayTodoCount: (externalCount?: number) => (typeof externalCount === 'number' ? externalCount : todoState.count),
}));
vi.mock('@/components/exam-sprint/sprintLauncherStore', () => ({
  openDailySprint,
  refreshSprintReadiness: vi.fn(),
  useSprintLauncherSnapshot: () => ({ readiness: sprintState.readiness }),
}));

import { TodayStudySummaryCard } from '../TodayStudySummaryCard';

describe('TodayStudySummaryCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(snapshot, { cards: 0, mistakes: 0, notes: 0, dueNotes: [] });
    todoState.count = 0;
    sprintState.readiness = { selectedSprintCount: 0, estimatedSprintMinutes: 0 };
  });

  it('returns null when nothing is due', () => {
    const { container } = render(<TodayStudySummaryCard inTodayTodoView />);
    expect(container.firstChild).toBeNull();
  });

  it('aggregates available flashcards, mistake FSRS, review notes, and today todos with one-click navigation', () => {
    Object.assign(snapshot, { cards: 5, mistakes: 3, notes: 2 });
    sprintState.readiness = { selectedSprintCount: 8, estimatedSprintMinutes: 5 };
    const onOpenTodos = vi.fn();

    render(<TodayStudySummaryCard inTodayTodoView todoDueCount={4} onOpenTodos={onOpenTodos} />);

    const card = screen.getByTestId('today-study-summary-card');
    expect(card.textContent).toContain('14');
    expect(screen.getByTestId('today-summary-cards')).toHaveAccessibleName('可练闪卡 5');
    expect(screen.getByTestId('today-summary-cards')).toHaveAttribute('data-active', 'true');
    expect(screen.getByTestId('today-summary-mistakes')).toHaveAttribute('data-active', 'true');
    expect(screen.getByTestId('today-summary-notes')).toHaveAttribute('data-active', 'true');
    expect(screen.getByTestId('today-summary-todos')).toHaveAttribute('data-active', 'true');

    fireEvent.click(screen.getByTestId('today-summary-cards'));
    fireEvent.click(screen.getByTestId('today-summary-mistakes'));
    fireEvent.click(screen.getByTestId('today-summary-notes'));
    expect(openTodayReviewTarget.mock.calls).toEqual([['cards'], ['mistakes'], ['notes']]);

    fireEvent.click(screen.getByTestId('today-summary-todos'));
    expect(onOpenTodos).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('today-summary-sprint'));
    expect(openDailySprint).toHaveBeenCalledWith({ source: 'todo-today' });
  });

  it('launches explicit global sprint scope when active space has 0 items but global due items exist', () => {
    Object.assign(snapshot, { cards: 2, mistakes: 1, notes: 0 });
    sprintState.readiness = { selectedSprintCount: 0, estimatedSprintMinutes: 0 };

    render(<TodayStudySummaryCard inTodayTodoView todoDueCount={0} />);
    fireEvent.click(screen.getByTestId('today-summary-sprint'));

    expect(openDailySprint).toHaveBeenCalledWith({
      source: 'todo-today',
      spaceId: null,
      rootFolderId: null,
      defaultDeckIdOverride: null,
    });
  });

  it('falls back to openTodayReviewTarget("todos") when onOpenTodos is not provided', () => {
    Object.assign(snapshot, { cards: 1, mistakes: 0, notes: 0 });
    todoState.count = 2;

    render(<TodayStudySummaryCard />);
    fireEvent.click(screen.getByTestId('today-summary-todos'));
    expect(openTodayReviewTarget).toHaveBeenCalledWith('todos');
  });

  it('switches the primary CTA to due notes instead of daily sprint when only notes are due', () => {
    Object.assign(snapshot, { cards: 0, mistakes: 0, notes: 2 });

    render(<TodayStudySummaryCard inTodayTodoView todoDueCount={0} />);
    expect(screen.queryByTestId('today-summary-sprint')).toBeNull();
    const notesCta = screen.getByTestId('today-summary-review-notes');
    expect(notesCta.textContent).toContain('2');
    fireEvent.click(notesCta);
    expect(openTodayReviewTarget).toHaveBeenCalledWith('notes');
    expect(openDailySprint).not.toHaveBeenCalled();
  });

  it('S4-09: labels global today count distinctly when shown in empty Inbox/list view', () => {
    Object.assign(snapshot, { cards: 1, mistakes: 0, notes: 0 });
    render(<TodayStudySummaryCard inTodayTodoView={false} inEmptyListView todoDueCount={3} />);
    expect(screen.getByTestId('today-summary-todos')).toHaveTextContent('全局今日待办');
    expect(screen.getByTestId('today-summary-todos')).toHaveTextContent('3');
    // Zero-count categories are omitted to avoid visual clutter
    expect(screen.queryByTestId('today-summary-mistakes')).toBeNull();
    expect(screen.queryByTestId('today-summary-notes')).toBeNull();
  });

  it('shows a mindmap-only round without any category tiles', () => {
    Object.assign(snapshot, { cardsTotal: 0, plansTotal: 0 });
    sprintState.readiness = { selectedSprintCount: 2, estimatedSprintMinutes: 4 };

    render(<TodayStudySummaryCard />);
    fireEvent.click(screen.getByTestId('today-summary-sprint'));
    expect(openDailySprint).toHaveBeenCalledWith({ source: 'todo-today' });
  });

  it('keeps a pending round available even when readiness cannot load', () => {
    sprintState.readiness = null;
    const key = getSprintCheckpointStorageKey(null);
    localStorage.setItem(key, JSON.stringify({
      version: 1, dateKey: getLocalSprintDateKey(), planSessionId: 'saved',
      plan: { planSessionId: 'saved', items: [], config: { rootFolderId: 'old', defaultDeckId: 'deck' } },
      queue: [{}, {}], cursor: 1, completedRecords: [{}], settlementPending: true,
    }));
    try {
      render(<TodayStudySummaryCard />);
      const cta = screen.getByTestId('today-summary-sprint');
      expect(cta).toHaveTextContent('继续结算');
      fireEvent.click(cta);
      expect(openDailySprint).toHaveBeenCalledWith(expect.objectContaining({
        spaceId: null, rootFolderId: 'old', defaultDeckIdOverride: 'deck',
      }));
    } finally {
      localStorage.removeItem(key);
    }
  });
});
