import React from 'react';
import { getLocalSprintDateKey, getSprintCheckpointStorageKey } from '@/components/exam-sprint/sprintCheckpointStorage';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { snapshot, openTodayReviewTarget, openResourceLibrary, weakState, todoState, openDailySprint } = vi.hoisted(() => ({
  snapshot: { cards: 0, mistakes: 0, notes: 0, dueNotes: [] as unknown[] } as {
    cards: number; mistakes: number; notes: number; dueNotes: unknown[]; cardsTotal?: number; plansTotal?: number;
  },
  openTodayReviewTarget: vi.fn(),
  openResourceLibrary: vi.fn(),
  weakState: { value: [] as Array<{ conceptKey: string; score: number; total: number; wrongCount: number }> | null },
  todoState: { read: vi.fn(), listen: vi.fn() },
  openDailySprint: vi.fn(),
}));
vi.mock('../todayLearningStore', () => ({
  getTodayLearningSnapshot: () => snapshot,
  subscribeTodayLearning: () => () => {},
  refreshTodayLearning: async () => {},
}));
vi.mock('../openTodayReview', () => ({ openTodayReviewTarget, openResourceLibrary }));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (command: string) => command === 'todo_list_today' ? todoState.read() : Promise.resolve(),
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, handler: () => void) => name === 'todo://changed' ? todoState.listen(handler) : () => {},
}));
vi.mock('@/components/exam-sprint/sprintLauncherStore', async (original) => ({
  ...await original<typeof import('@/components/exam-sprint/sprintLauncherStore')>(),
  openDailySprint,
}));
vi.mock('@/components/exam-sprint/sprintBridge', async (original) => ({
  ...await original<typeof import('@/components/exam-sprint/sprintBridge')>(),
  fetchExamReadiness: vi.fn(),
  fetchExamHorizonConfig: async () => null,
}));
vi.mock('@/components/dashboard/WeakConceptsStrip', () => ({
  useWeakConcepts: () => weakState.value,
  WeakConceptsStrip: ({ concepts }: { concepts?: Array<{ conceptKey: string }> | null }) =>
    concepts && concepts.length > 0 ? <div data-testid="weak-strip">{concepts.map((c) => c.conceptKey).join(',')}</div> : null,
}));
vi.mock('@/components/dashboard/WeeklyReportActions', () => ({
  WeeklyReportActions: ({ compact }: { compact?: boolean }) => <span data-testid="weekly-report" data-compact={String(compact)} />,
}));

import { createEmptyExamReadiness, fetchExamReadiness } from '@/components/exam-sprint/sprintBridge';
import {
  getSprintLauncherSnapshot, refreshSprintReadiness, resetSprintLauncherStoreForTest, setSprintReadinessForTest,
} from '@/components/exam-sprint/sprintLauncherStore';
import { TodayStudySummaryCard } from '../TodayStudySummaryCard';
import { TodayReviewHint, useTodayReviewHintAvailability } from '../TodayReviewHint';
import { notifyLearningSync } from '@/events/learningSync';

describe('TodayReviewHint', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(snapshot, { cards: 0, mistakes: 0, notes: 0, cardsTotal: undefined, plansTotal: undefined, failed: undefined });
    weakState.value = [];
    todoState.read.mockResolvedValue([]);
    todoState.listen.mockReturnValue(vi.fn());
    setSprintReadinessForTest({ ...createEmptyExamReadiness(null), selectedSprintCount: 0, estimatedSprintMinutes: 0 });
    localStorage.removeItem('learningToday.starterDismissed');
  });

  it('only watches todos while the empty chat hint is enabled or another reader needs it', async () => {
    vi.useFakeTimers();
    const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(1); });
    const stop = vi.fn();
    todoState.listen.mockReturnValue(stop);
    const availability = renderHook((enabled: boolean) => useTodayReviewHintAvailability(enabled), { initialProps: false });
    try {
      await settle();
      todoState.listen.mock.calls.at(-1)?.[0]();
      await settle();
      notifyLearningSync('vfs');
      await settle();
      window.dispatchEvent(new Event('focus'));
      await settle();
      expect(availability.result.current).toEqual({ hasContent: false, hasDueItems: false });
      expect(todoState.read).not.toHaveBeenCalled();
      expect(todoState.listen).not.toHaveBeenCalled();

      todoState.read.mockResolvedValue([{}]);
      availability.rerender(true);
      await settle();
      expect(availability.result.current.hasDueItems).toBe(true);
      expect(todoState.read).toHaveBeenCalledTimes(1);
      availability.rerender(false);
      expect(stop).toHaveBeenCalledTimes(1);
      window.dispatchEvent(new Event('focus'));
      await settle();
      expect(todoState.read).toHaveBeenCalledTimes(1);

      todoState.read.mockResolvedValue([]);
      availability.rerender(true);
      const hint = render(<TodayReviewHint />);
      await settle();
      expect(availability.result.current.hasDueItems).toBe(false);
      expect(todoState.read).toHaveBeenCalledTimes(2);
      expect(todoState.listen).toHaveBeenCalledTimes(2);
      availability.rerender(false);
      expect(stop).toHaveBeenCalledTimes(1);
      todoState.read.mockResolvedValue([{}]);
      todoState.listen.mock.calls.at(-1)![0]();
      await settle();
      expect(todoState.read).toHaveBeenCalledTimes(3);
      expect(screen.getByText('今日待办')).toBeInTheDocument();
      expect(availability.result.current.hasDueItems).toBe(false);
      hint.unmount();
      expect(stop).toHaveBeenCalledTimes(2);
    } finally {
      availability.unmount();
      vi.useRealTimers();
    }
  });

  it('discovers a hidden mindmap round, preserves both CTAs on refresh and retries a same-space failure', async () => {
    resetSprintLauncherStoreForTest();
    const ready = { ...createEmptyExamReadiness(null), selectedSprintCount: 1, estimatedSprintMinutes: 2 };
    let finish!: (value: typeof ready) => void;
    vi.mocked(fetchExamReadiness).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const availability = renderHook(() => useTodayReviewHintAvailability());
    expect(availability.result.current.hasContent).toBe(false);
    const view = render(<><TodayReviewHint /><TodayStudySummaryCard /></>);
    expect(view.container.firstChild).toBeNull();
    await act(async () => { finish(ready); });
    expect(availability.result.current.hasDueItems).toBe(true);
    const hint = screen.getByTestId('today-sprint-cta');
    const summary = screen.getByTestId('today-summary-sprint');
    let reject!: (error: Error) => void;
    vi.mocked(fetchExamReadiness).mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    act(() => { void refreshSprintReadiness(); });
    expect(hint).toBeDisabled();
    expect(summary).toBeDisabled();
    expect(availability.result.current.hasContent).toBe(true);
    await act(async () => { reject(new Error('offline')); });
    expect(getSprintLauncherSnapshot()).toMatchObject({ readiness: null, readinessError: true });
    expect(screen.queryByTestId('today-sprint-cta')).toBeNull();
    expect(screen.queryByTestId('today-summary-sprint')).toBeNull();
    expect(openDailySprint).not.toHaveBeenCalled();
    const retries = screen.getAllByRole('button', { name: '无法读取冲刺计划，重试' });
    expect(retries).toHaveLength(2);
    vi.mocked(fetchExamReadiness).mockResolvedValueOnce(ready);
    await act(async () => { fireEvent.click(retries[0]); });
    expect(getSprintLauncherSnapshot().readinessError).toBe(false);
    expect(screen.getByTestId('today-sprint-cta')).toBeEnabled();
    expect(screen.getByTestId('today-summary-sprint')).toBeEnabled();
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

  it('shows the available card count and opens the corresponding review for each item', async () => {
    Object.assign(snapshot, { cards: 2, mistakes: 3, notes: 1 });
    todoState.read.mockResolvedValue([{}, {}, {}, {}]);
    render(<TodayReviewHint />);
    fireEvent.click(screen.getByText('题库复习'));
    fireEvent.click(screen.getByRole('button', { name: '2 可练闪卡' }));
    fireEvent.click(screen.getByText('待复习笔记'));
    fireEvent.click(await screen.findByText('今日待办'));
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
    setSprintReadinessForTest({ ...createEmptyExamReadiness(null), selectedSprintCount: 0, estimatedSprintMinutes: 0 });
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
    setSprintReadinessForTest({ ...createEmptyExamReadiness(null), selectedSprintCount: 3, estimatedSprintMinutes: 2 });
    render(<TodayReviewHint />);
    fireEvent.click(screen.getByTestId('today-sprint-cta'));
    expect(openDailySprint).toHaveBeenCalledWith({ source: 'today-hint' });
  });

  it('shows a mindmap-only round ahead of the starter and notes', () => {
    Object.assign(snapshot, { cardsTotal: 0, plansTotal: 0 });
    setSprintReadinessForTest({ ...createEmptyExamReadiness(null), selectedSprintCount: 2, estimatedSprintMinutes: 4 });
    expect(renderHook(() => useTodayReviewHintAvailability()).result.current).toEqual({ hasContent: true, hasDueItems: true });
    render(<TodayReviewHint />);
    fireEvent.click(screen.getByTestId('today-sprint-cta'));
    expect(openDailySprint).toHaveBeenCalledWith({ source: 'today-hint' });
  });

  it('keeps a pending round available even when readiness cannot load', () => {
    setSprintReadinessForTest(null);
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
