import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('@/hooks/useBreakpoint', () => ({
  useBreakpoint: () => ({ isSmallScreen: true }),
}));
vi.mock('../useFlashcardsMobileChrome', () => ({
  useFlashcardsMobileChrome: () => true,
}));
vi.mock('@/components/exam-sprint', () => ({
  ExamReadinessHud: () => <div data-testid="sprint-summary" />,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) => ({
      'today.startReview': '开始复习',
      'today.goLibrary': '打开卡片库',
      'today.upNext': '即将复习',
      'today.statDue': '待复习',
      'today.statNew': '新卡',
      'today.statLearning': '学习中',
      'today.progressCaption': '今日进度',
    }[key] ?? opts?.defaultValue ?? key),
    i18n: { language: 'zh-CN' },
  }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

import { TodayScreen } from '../screens/TodayScreen';
import { useFsrsReviewStore, type ReviewCard } from '../store/fsrsReviewStore';

const CARDS: ReviewCard[] = [
  { id: 'state-a', ankiCardId: 'anki-a', front: '卡片 A', back: '答案 A' },
  { id: 'state-b', ankiCardId: 'anki-b', front: '卡片 B', back: '答案 B' },
];

describe('TodayScreen mobile one-handed review entry', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'fsrs_get_due') return CARDS;
      if (cmd === 'fsrs_get_review_statistics') {
        return { dailyReviews: [], ratingDistribution: { total: 0, again: 0, hard: 0, good: 0, easy: 0 } };
      }
      if (cmd === 'fsrs_get_stats') {
        return {
          total: 2,
          due: 2,
          newCount: 1,
          learning: 0,
          review: 1,
          relearning: 0,
          suspended: 0,
          reviewsToday: 0,
        };
      }
      if (cmd === 'list_anki_library_cards') return { total: 2, decks: [] };
      return null;
    });

    useFsrsReviewStore.setState({
      screen: 'today',
      dueCards: CARDS,
      dueTotal: 2,
      queue: [],
      queueIndex: 0,
      loading: false,
      error: null,
      errorKind: null,
    });
  });

  it('keeps the primary Start Review CTA visible on mobile chrome and starts due session', async () => {
    const startDueSpy = vi.spyOn(useFsrsReviewStore.getState(), 'startDueSession');
    render(<TodayScreen />);

    const cta = screen.getByTestId('fc-today-start-review');
    expect(cta).toBeInTheDocument();
    await waitFor(() => expect(cta).toBeEnabled());
    fireEvent.click(cta);
    expect(startDueSpy).toHaveBeenCalledWith();
    expect(useFsrsReviewStore.getState().screen).toBe('session');
    expect(useFsrsReviewStore.getState().queue.map((c) => c.id)).toEqual(['state-a', 'state-b']);
  });

  it('opens the card library from the summary while reviews are due', async () => {
    render(<TodayScreen />);

    const entry = await screen.findByRole('button', { name: '打开卡片库' });
    await waitFor(() => expect(screen.getByTestId('fc-today-start-review')).toBeEnabled());
    expect(useFsrsReviewStore.getState().dueStats?.review).toBe(1);
    for (const command of ['fsrs_get_stats', 'fsrs_get_scheduler_config', 'list_anki_library_cards']) {
      expect(invokeMock.mock.calls.filter((args: unknown[]) => args[0] === command)).toHaveLength(1);
    }
    fireEvent.click(entry);

    expect(useFsrsReviewStore.getState().screen).toBe('library');
    expect(useFsrsReviewStore.getState().queue).toEqual([]);
  });

  it.each([0, 7])('loads the review queue before sprint analysis and skips annual stats for a %i day streak', async (days) => {
    let release!: (rows: ReviewCard[]) => void;
    const pending = new Promise<ReviewCard[]>((resolve) => { release = resolve; });
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === 'fsrs_get_due') return pending;
      if (cmd === 'fsrs_get_stats') {
        return {
          total: 2, due: 2, newCount: 1, learning: 0, review: 1, relearning: 0,
          suspended: 0, reviewsToday: 0, currentStreak: days,
        };
      }
      if (cmd === 'list_anki_library_cards') return { total: 2, decks: [] };
      return null;
    });
    render(<TodayScreen />);
    expect(screen.queryByTestId('sprint-summary')).toBeNull();
    expect(invokeMock).toHaveBeenCalledWith('fsrs_get_stats', { includeStreak: true });
    release(CARDS);
    await screen.findByTestId('sprint-summary');
    expect(screen.getByTestId('fc-today-start-review')).toBeEnabled();
    expect(useFsrsReviewStore.getState().dueStats?.currentStreak).toBe(days);
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === 'fsrs_get_review_statistics')).toBe(false);
    expect(Boolean(screen.queryByText('today.streak'))).toBe(days > 0);
  });

  it('falls back to review activity only after an older host omits the streak', async () => {
    render(<TodayScreen />);
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('fsrs_get_review_statistics', { days: 366 }));
    const calls = invokeMock.mock.calls.map(([cmd]) => cmd);
    expect(calls.indexOf('fsrs_get_due')).toBeLessThan(calls.indexOf('fsrs_get_review_statistics'));
  });

  it('starts reviewing from the clicked Up Next card directly', async () => {
    render(<TodayScreen />);

    const secondCardBtn = await screen.findByTestId('fc-today-upnext-card-state-b');
    fireEvent.click(secondCardBtn);

    const state = useFsrsReviewStore.getState();
    expect(state.screen).toBe('session');
    expect(state.queue.map((c) => c.id)).toEqual(['state-b', 'state-a']);
    expect(state.queueIndex).toBe(0);
  });
});
