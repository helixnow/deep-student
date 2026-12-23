import React from 'react';
import { createInstance } from 'i18next';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import zh from '@/locales/zh-CN/flashcards.json';
import en from '@/locales/en-US/flashcards.json';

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
  useTranslation: () => ({ t: i18n.t, i18n }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

import { TodayScreen } from '../screens/TodayScreen';
import { PERSISTED_UNDO_WINDOW_MS, useFsrsReviewStore, type ReviewCard } from '../store/fsrsReviewStore';

const i18n = createInstance();
void i18n.init({
  initAsync: false,
  lng: 'zh-CN',
  resources: { 'zh-CN': { translation: zh }, 'en-US': { translation: en } },
});

const CARDS: ReviewCard[] = [
  { id: 'state-a', ankiCardId: 'anki-a', front: '卡片 A', back: '答案 A' },
  { id: 'state-b', ankiCardId: 'anki-b', front: '卡片 B', back: '答案 B' },
];

describe('TodayScreen mobile one-handed review entry', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN');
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
      dueStats: null,
      queue: [],
      queueIndex: 0,
      loading: false,
      error: null,
      errorKind: null,
    });
  });

  it('retires a restored undo receipt when its 30-minute window closes on screen', async () => {
    vi.useFakeTimers();
    try {
      const receipt = {
        logId: 'last-log', cardStateId: 'state-a', queueIndex: 0, persisted: true,
        reviewedAtMs: Date.now() - PERSISTED_UNDO_WINDOW_MS + 1_000,
      };
      useFsrsReviewStore.setState({ lastReview: receipt, reviewHistory: [receipt] });
      await act(async () => { render(<TodayScreen />); });
      expect(screen.getByTestId('fc-today-persisted-undo')).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(screen.queryByTestId('fc-today-persisted-undo')).toBeNull();
      expect(useFsrsReviewStore.getState().lastReview).toBeNull();
      expect(useFsrsReviewStore.getState().reviewHistory).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reopens a same-day learning step without leaving Today', async () => {
    vi.useFakeTimers();
    try {
      const startsAt = Date.now();
      invokeMock.mockImplementation(async (cmd) => {
        const due = Date.now() - startsAt >= 60_000 ? 1 : 0;
        if (cmd === 'fsrs_get_due') return CARDS.slice(0, due);
        if (cmd === 'fsrs_get_stats') return {
          total: 1, due, learningWaiting: 1 - due, dueLearning: due,
          newCount: 0, learning: 1, review: 0, relearning: 0, suspended: 0, currentStreak: 1, reviewsToday: 1,
        };
        if (cmd === 'list_anki_library_cards') return { total: 2, decks: [
          { name: 'A', all: 1, due, new: 0, notEnqueued: 0 },
          { name: 'B', all: 1, due: 0, new: 0, notEnqueued: 1 },
        ] };
        return null;
      });
      await act(async () => { render(<TodayScreen />); });
      expect(screen.queryByTestId('fc-today-start-review')).toBeNull();
      expect(screen.getByText('今天已评 1 次，当前待学 0 张')).toBeVisible();
      expect(screen.getByText('1 张学习卡等待下一步')).toBeVisible();
      expect(document.querySelector('[data-state="done"]')).toBeNull();
      expect(screen.queryByTestId('fc-today-decks')).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(screen.getByRole('button', { name: '复习「A」的 1 张到期卡' })).toBeEnabled();
      expect(screen.getByRole('button', { name: '继续学习 1 张' })).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('distinguishes available early steps from deck due counts until the real deadline', async () => {
    vi.useFakeTimers();
    try {
      const dueMs = Date.now() + 330_000;
      invokeMock.mockImplementation(async (cmd) => {
        if (cmd === 'fsrs_get_due') return [
          { ...CARDS[0], state: 0, lastReviewMs: null, dueMs: 1 },
          { ...CARDS[1], state: 1, lastReviewMs: 1, dueMs },
        ];
        if (cmd === 'fsrs_get_stats') return {
          total: 2, due: 2, dueNew: 1, dueReview: 0, dueLearning: 1, learningWaiting: 0,
          newCount: 1, learning: 1, review: 0, relearning: 0, suspended: 0, currentStreak: 1, reviewsToday: 1,
        };
        if (cmd === 'list_anki_library_cards') return { total: 2, decks: [
          { name: 'Stats', all: 1, due: 0, new: 1, notEnqueued: 0 },
          { name: 'English', all: 1, due: Number(Date.now() >= dueMs), new: 0, notEnqueued: 0 },
        ] };
        return null;
      });
      await act(async () => { render(<TodayScreen />); });
      expect(screen.getByText(/本批含 1 张可提前复习的卡/)).toHaveTextContent(
        new Date(dueMs).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      );
      expect(screen.getByTestId('fc-today-upnext-card-state-b')).toHaveTextContent(/可提前练.*到期/);
      expect(screen.getByText('当前没有到期卡')).toBeVisible();
      expect(screen.getByRole('button', { name: '继续学习 2 张' })).toBeEnabled();
      await act(async () => { await vi.advanceTimersByTimeAsync(330_000); });
      expect(screen.queryByText(/提前复习的卡/)).toBeNull();
      expect(screen.getByTestId('fc-today-upnext-card-state-b')).not.toHaveTextContent('可提前练');
      expect(screen.getByRole('button', { name: '复习「English」的 1 张到期卡' })).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('offers the first card directly once the library is confirmed empty', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'fsrs_get_due') return [];
      if (cmd === 'fsrs_get_stats') return {
        total: 0, due: 0, reviewsToday: 0, currentStreak: 0,
        newCount: 0, learning: 0, review: 0, relearning: 0, suspended: 0,
      };
      if (cmd === 'list_anki_library_cards') return { total: 0, decks: [] };
      return null;
    });
    const create = vi.fn();
    render(<TodayScreen onQuickNewCard={create} />);
    fireEvent.click(await screen.findByTestId('fc-today-first-card'));
    expect(create).toHaveBeenCalledOnce();
    expect(screen.queryByText('复习卡')).toBeNull();
    expect(screen.queryByText(/当前待学/)).toBeNull();
    expect(screen.queryByTestId('fc-today-start-review')).toBeNull();
    expect(screen.getByRole('button', { name: '打开卡片库' })).toBeEnabled();
  });

  it('shows ratings separately from the two learning cards still in the queue', async () => {
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === 'fsrs_get_due') return CARDS;
      if (cmd === 'fsrs_get_stats') return {
        total: 2, due: 2, dueReview: 0, dueLearning: 2, dueNew: 0,
        newCount: 0, learning: 1, review: 0, relearning: 1, suspended: 0, currentStreak: 1, reviewsToday: 2,
      };
      return null;
    });
    render(<TodayScreen />);

    expect(await screen.findByText('今天已评 2 次，当前待学 2 张')).toBeVisible();
    expect(screen.queryByText('50%')).toBeNull();
    expect(screen.getByText('复习卡').closest('.wb-fcx-count')).toHaveTextContent('复习卡0');
    expect(screen.getByText('学习中').closest('.wb-fcx-count')).toHaveTextContent('学习中2');
    fireEvent.click(screen.getByRole('button', { name: '继续学习 2 张' }));
    expect(useFsrsReviewStore.getState().queue).toHaveLength(2);
  });

  it('distinguishes the total due from the smaller playable batch in English', async () => {
    await i18n.changeLanguage('en-US');
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === 'fsrs_get_due') return CARDS.slice(0, 1);
      if (cmd === 'fsrs_get_stats') return {
        total: 7, due: 5, dueReview: 2, dueLearning: 1, dueNew: 2,
        newCount: 4, learning: 1, review: 2, relearning: 0, suspended: 0, currentStreak: 1, reviewsToday: 1,
      };
      return null;
    });
    render(<TodayScreen />);

    expect(await screen.findByText('1 rating today · 5 available')).toBeVisible();
    expect(screen.getByText('New').closest('.wb-fcx-count')).toHaveTextContent('New2');
    expect(screen.getByText('This round includes 1 card')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Continue with 1 card' })).toBeEnabled();
  });

  it('does not report zero ratings or infer the review category when stats are unavailable', async () => {
    invokeMock.mockImplementation(async (cmd) => cmd === 'fsrs_get_due' ? CARDS : null);
    render(<TodayScreen />);
    expect(await screen.findByText('当前待学 2 张')).toBeVisible();
    expect(screen.queryByText(/今天已评/)).toBeNull();
    expect(screen.getByText('复习卡').closest('.wb-fcx-count')).toHaveTextContent('复习卡—');
    expect(screen.getByRole('button', { name: '开始学习 2 张' })).toBeEnabled();
  });

  it('shows only the loaded batch when returning from review with unavailable stats', async () => {
    const first = render(<TodayScreen />);
    fireEvent.click(await screen.findByRole('button', { name: '开始学习 2 张' }));
    first.unmount();
    useFsrsReviewStore.getState().endSession();
    const batch = Array.from({ length: 50 }, (_, index) => ({
      ...CARDS[0], id: 'state-' + index, ankiCardId: 'anki-' + index,
    }));
    useFsrsReviewStore.setState({ dueTotal: 80 });
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === 'fsrs_get_due') return batch;
      if (cmd === 'fsrs_get_stats') throw new Error('unavailable');
      return null;
    });
    render(<TodayScreen />);
    expect(screen.getByTestId('fc-today-start-review')).toBeDisabled();
    expect(screen.queryByText(/当前待学/)).toBeNull();
    expect(await screen.findByText('本轮先练前 50 张')).toBeVisible();
    expect(screen.queryByText(/当前待学/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '开始学习 50 张' }));
    expect(useFsrsReviewStore.getState().queue.map(card => card.id)).toEqual(batch.map(card => card.id));
  });

  it('does not offer extra new cards while the regular queue still includes new cards', async () => {
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === 'fsrs_get_due') return CARDS;
      if (cmd === 'fsrs_get_stats') return {
        total: 12, due: 2, dueNew: 2, dueReview: 0, dueLearning: 0, backlogNew: 10, backlogReview: 0,
        newCount: 12, learning: 0, review: 0, relearning: 0, suspended: 0, currentStreak: 0, reviewsToday: 0,
      };
      return null;
    });
    render(<TodayScreen />);
    expect(await screen.findByRole('button', { name: '开始学习 2 张' })).toBeEnabled();
    expect(screen.queryByTestId('fc-today-learn-more')).toBeNull();
  });

  it('keeps the primary study CTA visible on mobile chrome and starts due session', async () => {
    const startDueSpy = vi.spyOn(useFsrsReviewStore.getState(), 'startDueSession');
    render(<TodayScreen />);

    const cta = screen.getByTestId('fc-today-start-review');
    expect(cta).toBeInTheDocument();
    await waitFor(() => expect(cta).toBeEnabled());
    expect(cta).toHaveTextContent('开始学习 2 张');
    expect(screen.getByText('今天已评 0 次，当前待学 2 张')).toBeVisible();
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
    expect(screen.getByTestId('fc-today-start-review')).toBeDisabled();
    expect(screen.getByTestId('fc-today-start-review')).not.toHaveTextContent('2 张');
    expect(screen.queryByText(/当前待学/)).toBeNull();
    expect(invokeMock).toHaveBeenCalledWith('fsrs_get_stats', { includeStreak: true });
    release(CARDS);
    await screen.findByTestId('sprint-summary');
    expect(screen.getByTestId('fc-today-start-review')).toBeEnabled();
    expect(useFsrsReviewStore.getState().dueStats?.currentStreak).toBe(days);
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === 'fsrs_get_review_statistics')).toBe(false);
    expect(Boolean(screen.queryByText(/连续学习/))).toBe(days > 0);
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

  it('offers single-card practice separately from starting the whole Up Next queue', async () => {
    render(<TodayScreen />);
    await screen.findByRole('button', { name: '开始学习 2 张' });
    expect(screen.getByText('点卡片，从该张开始练习本批 2 张')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '只练这张 · 卡片 B' }));
    const state = useFsrsReviewStore.getState();
    expect(state.screen).toBe('session');
    expect(state.queue.map((c) => c.id)).toEqual(['state-b']);
    expect(state.dueCards.map((c) => c.id)).toEqual(['state-a', 'state-b']);
    expect(invokeMock).not.toHaveBeenCalledWith('fsrs_enqueue_cards', expect.anything());
  });
});
