import React from 'react';
import { getLocalSprintDateKey, getSprintCheckpointStorageKey } from '@/components/exam-sprint/sprintCheckpointStorage';
import { fireEvent, render, renderHook, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { snapshot, openTodayReviewTarget, openResourceLibrary, weakState, todoState, openDailySprint, sprintState } = vi.hoisted(() => ({
  snapshot: { cards: 0, mistakes: 0, notes: 0, dueNotes: [] as unknown[] } as {
    cards: number; mistakes: number; notes: number; dueNotes: unknown[]; cardsTotal?: number; plansTotal?: number;
  },
  openTodayReviewTarget: vi.fn(),
  openResourceLibrary: vi.fn(),
  weakState: { value: [] as Array<{ conceptKey: string; score: number; total: number; wrongCount: number }> | null },
  todoState: { count: 0 },
  openDailySprint: vi.fn(),
  sprintState: {
    readiness: null as { selectedSprintCount: number; estimatedSprintMinutes: number } | null,
  },
}));
vi.mock('../todayLearningStore', () => ({
  getTodayLearningSnapshot: () => snapshot,
  subscribeTodayLearning: () => () => {},
  refreshTodayLearning: async () => {},
}));
vi.mock('../openTodayReview', () => ({ openTodayReviewTarget, openResourceLibrary }));
vi.mock('../todayTodoCount', () => ({ useTodayTodoCount: () => todoState.count }));
vi.mock('@/components/exam-sprint/sprintLauncherStore', () => ({
  openDailySprint,
  refreshSprintReadiness: vi.fn(),
  useSprintLauncherSnapshot: () => ({ readiness: sprintState.readiness }),
}));
vi.mock('@/components/dashboard/WeakConceptsStrip', () => ({
  useWeakConcepts: () => weakState.value,
  WeakConceptsStrip: ({ concepts }: { concepts?: Array<{ conceptKey: string }> | null }) =>
    concepts && concepts.length > 0 ? <div data-testid="weak-strip">{concepts.map((c) => c.conceptKey).join(',')}</div> : null,
}));
vi.mock('@/components/dashboard/WeeklyReportActions', () => ({
  WeeklyReportActions: ({ compact }: { compact?: boolean }) => <span data-testid="weekly-report" data-compact={String(compact)} />,
}));

import { TodayReviewHint, useTodayReviewHintAvailability } from '../TodayReviewHint';

describe('TodayReviewHint', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(snapshot, { cards: 0, mistakes: 0, notes: 0, cardsTotal: undefined, plansTotal: undefined, failed: undefined });
    weakState.value = [];
    todoState.count = 0;
    sprintState.readiness = { selectedSprintCount: 0, estimatedSprintMinutes: 0 };
    localStorage.removeItem('learningToday.starterDismissed');
  });

  it('keeps a failed source visible even when all other counts are zero', () => {
    Object.assign(snapshot, { cardsTotal: 0, plansTotal: 0, failed: ['cards'] });
    render(<TodayReviewHint />);
    expect(screen.getByTestId('today-review-hint')).toBeInTheDocument();
    expect(screen.queryByTestId('today-starter')).toBeNull();
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument();
  });

  it('walks a brand-new learner through the loop, and can be dismissed for good', () => {
    Object.assign(snapshot, { cardsTotal: 0, plansTotal: 0 });
    const view = render(<TodayReviewHint />);
    expect(screen.getByTestId('today-starter').textContent).toContain('导入资料');
    fireEvent.click(screen.getByRole('button', { name: /打开资源库/ }));
    expect(openResourceLibrary).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '不再显示' }));
    expect(screen.queryByTestId('today-starter')).toBeNull();
    view.unmount();
    render(<TodayReviewHint />);
    expect(screen.queryByTestId('today-starter')).toBeNull();
  });

  it('does not show the starter when the totals could not be read or the learner already has cards', () => {
    const view = render(<TodayReviewHint />);
    expect(screen.queryByTestId('today-starter')).toBeNull();
    view.unmount();
    Object.assign(snapshot, { cardsTotal: 12, plansTotal: 0 });
    render(<TodayReviewHint />);
    expect(screen.queryByTestId('today-starter')).toBeNull();
  });

  it('renders nothing for a learner with nothing due and no answer history', () => {
    const { container } = render(<TodayReviewHint />);
    expect(container.firstChild).toBeNull();
  });

  it('sends each due line to its own review instead of a generic page', () => {
    Object.assign(snapshot, { cards: 2, mistakes: 3, notes: 1 });
    todoState.count = 4;
    render(<TodayReviewHint />);
    fireEvent.click(screen.getByText('错题复习'));
    fireEvent.click(screen.getByText('到期卡片'));
    fireEvent.click(screen.getByText('待复习笔记'));
    fireEvent.click(screen.getByText('今日待办'));
    expect(openTodayReviewTarget.mock.calls).toEqual([['mistakes'], ['cards'], ['notes'], ['todos']]);
  });

  it('surfaces weak spots and the weekly report on the chat home even on a day with nothing due', () => {
    weakState.value = [{ conceptKey: '导数', score: 0.3, total: 5, wrongCount: 3 }];
    render(<TodayReviewHint />);
    expect(screen.getByTestId('weak-strip').textContent).toBe('导数');
    expect(screen.getByTestId('weekly-report').dataset.compact).toBe('true');
    expect(screen.queryByText('今日待复习')).toBeNull();
  });

  it('keeps the weekly report for a learner with history on a day with nothing due and no tagged weak spots', () => {
    Object.assign(snapshot, { cardsTotal: 0, plansTotal: 4 });
    render(<TodayReviewHint />);
    expect(screen.getByTestId('weekly-report')).toBeTruthy();
    expect(screen.queryByTestId('weak-strip')).toBeNull();
    expect(screen.queryByText('今日待复习')).toBeNull();
  });

  it('routes directly to due notes instead of starting an empty sprint when only notes are due', () => {
    Object.assign(snapshot, { cards: 0, mistakes: 0, notes: 3 });
    render(<TodayReviewHint />);
    expect(screen.queryByTestId('today-sprint-cta')).toBeNull();
    const notesCta = screen.getByTestId('today-review-notes-cta');
    expect(notesCta.className).toContain('min-h-9');
    expect(notesCta.textContent).toContain('3');
    fireEvent.click(notesCta);
    expect(openTodayReviewTarget).toHaveBeenCalledWith('notes');
  });

  it('ensures >=36px touch height on the sprint CTA when cards or mistakes are due and falls back to global scope when active space is empty', () => {
    Object.assign(snapshot, { cards: 2, mistakes: 0, notes: 1 });
    sprintState.readiness = { selectedSprintCount: 0, estimatedSprintMinutes: 0 };
    const view = render(<TodayReviewHint />);
    const sprintCta = screen.getByTestId('today-sprint-cta');
    expect(sprintCta.className).toContain('min-h-9');
    expect(screen.queryByTestId('today-review-notes-cta')).toBeNull();
    fireEvent.click(sprintCta);
    expect(openDailySprint).toHaveBeenCalledWith({
      source: 'today-hint',
      spaceId: null,
      rootFolderId: null,
      defaultDeckIdOverride: null,
    });
    view.unmount();

    openDailySprint.mockClear();
    sprintState.readiness = { selectedSprintCount: 3, estimatedSprintMinutes: 2 };
    render(<TodayReviewHint />);
    fireEvent.click(screen.getByTestId('today-sprint-cta'));
    expect(openDailySprint).toHaveBeenCalledWith({ source: 'today-hint' });
  });

  it('shows a mindmap-only round ahead of the starter and notes', () => {
    Object.assign(snapshot, { cardsTotal: 0, plansTotal: 0 });
    sprintState.readiness = { selectedSprintCount: 2, estimatedSprintMinutes: 4 };
    expect(renderHook(() => useTodayReviewHintAvailability()).result.current).toEqual({ hasContent: true, hasDueItems: true });
    render(<TodayReviewHint />);
    fireEvent.click(screen.getByTestId('today-sprint-cta'));
    expect(openDailySprint).toHaveBeenCalledWith({ source: 'today-hint' });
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
      expect(renderHook(() => useTodayReviewHintAvailability()).result.current).toEqual({ hasContent: true, hasDueItems: true });
      render(<TodayReviewHint />);
      const cta = screen.getByTestId('today-sprint-cta');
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
