import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { loadTodayLearning, listen } = vi.hoisted(() => ({
  loadTodayLearning: vi.fn(),
  listen: vi.fn(),
}));

vi.mock('../todayLearning', () => ({ loadTodayLearning }));
vi.mock('@tauri-apps/api/event', () => ({ listen }));

import { DSTU_FOLDER_CHANGE_EVENT } from '@/dstu/folderEvents';
import { requestFlashcardsDueRefresh } from '@/events/flashcards';
import {
  FSRS_DUE_REFRESH_EVENT,
  TODAY_LEARNING_REFRESH_EVENT,
  ensureTodayLearning,
  getTodayLearningSnapshot,
  refreshTodayLearning,
  subscribeTodayLearning,
} from '../todayLearningStore';

describe('todayLearningStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([false, true])('refreshes every source at local midnight (host plan alarm: %s)', async alarm => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 59));
    const today = { cards: 2, mistakes: 1, notes: 0, dueNotes: [] };
    loadTodayLearning.mockReset()
      .mockResolvedValueOnce({ ...today, planRefreshAt: alarm ? Date.now() + 1000 : undefined })
      .mockResolvedValueOnce({ ...today, notes: 4 });
    const unsubscribe = subscribeTodayLearning(() => {});
    try {
      await vi.advanceTimersByTimeAsync(1001);
      expect(loadTodayLearning).toHaveBeenCalledTimes(2);
      expect(loadTodayLearning.mock.calls[1][2]).toBe(false);
      expect(getTodayLearningSnapshot().notes).toBe(4);
    } finally {
      unsubscribe();
    }
  });

  it('discards yesterday’s late response and reads again before publishing', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 59));
    const zero = { cards: 0, mistakes: 0, notes: 0, dueNotes: [] };
    loadTodayLearning.mockReset()
      .mockImplementationOnce(async () => {
        vi.setSystemTime(new Date(2027, 0, 1, 0, 0, 2));
        return { ...zero, notes: 12 };
      })
      .mockResolvedValueOnce({ ...zero, notes: 13 });
    const observed: number[] = [];
    const unsubscribe = subscribeTodayLearning(() => observed.push(getTodayLearningSnapshot().notes));
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(observed).toEqual([13]);
    } finally {
      unsubscribe();
    }
  });

  it('defers midnight and polling while hidden, then rechecks all sources once when visible', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 59));
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const zero = { cards: 0, mistakes: 0, notes: 0, dueNotes: [] };
    loadTodayLearning.mockReset().mockResolvedValueOnce(zero).mockResolvedValueOnce({ ...zero, cards: 3 });
    const unsubscribe = subscribeTodayLearning(() => {});
    try {
      await vi.advanceTimersByTimeAsync(0);
      hidden.mockReturnValue(true);
      visibility.mockReturnValue('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      expect(loadTodayLearning).toHaveBeenCalledTimes(1);
      hidden.mockReturnValue(false);
      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
      expect(loadTodayLearning).toHaveBeenCalledTimes(2);
      expect(loadTodayLearning.mock.calls[1][2]).toBe(false);
      expect(getTodayLearningSnapshot().cards).toBe(3);
    } finally {
      unsubscribe();
    }
  });

  it('unregisters late event bridges even after a new subscriber has mounted', async () => {
    const events = ['fsrs://changed', 'review://changed', 'dstu:change'];
    const oldStops = events.map(() => vi.fn());
    const currentStops = events.map(() => vi.fn());
    listen.mockReset();
    for (const stop of [...oldStops, ...currentStops]) listen.mockResolvedValueOnce(stop);
    loadTodayLearning.mockResolvedValue({ cards: 1, mistakes: 0, notes: 0, dueNotes: [] });
    subscribeTodayLearning(() => {})();
    const oldHandlers = listen.mock.calls.map(([, receive]) => receive);
    const unsubscribe = subscribeTodayLearning(() => {});
    try {
      await ensureTodayLearning();
      subscribeTodayLearning(() => {})();
      expect(listen.mock.calls.map(([name]) => name)).toEqual([...events, ...events]);
      for (const stop of oldStops) expect(stop).toHaveBeenCalledTimes(1);
      for (const stop of currentStops) expect(stop).not.toHaveBeenCalled();

      loadTodayLearning.mockClear();
      for (const receive of oldHandlers) receive({ payload: null });
      await Promise.resolve();
      expect(loadTodayLearning).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
    for (const stop of currentStops) expect(stop).toHaveBeenCalledTimes(1);
  });

  it('refreshes immediately when FSRS_DUE_REFRESH_EVENT or requestFlashcardsDueRefresh fires', async () => {
    let call = 0;
    loadTodayLearning.mockImplementation(async () => {
      call += 1;
      if (call === 1) return { cards: 5, mistakes: 2, notes: 1, dueNotes: [] };
      if (call === 2) return { cards: 2, mistakes: 2, notes: 1, dueNotes: [] };
      return { cards: 0, mistakes: 0, notes: 1, dueNotes: [] };
    });

    const onChange = vi.fn();
    const unsub = subscribeTodayLearning(onChange);
    try {
      await vi.waitFor(() => {
        expect(getTodayLearningSnapshot()).toMatchObject({ cards: 5, mistakes: 2, notes: 1 });
      });

      window.dispatchEvent(new CustomEvent(FSRS_DUE_REFRESH_EVENT));
      await vi.waitFor(() => {
        expect(getTodayLearningSnapshot()).toMatchObject({ cards: 2, mistakes: 2, notes: 1 });
      });

      requestFlashcardsDueRefresh();
      await vi.waitFor(() => {
        expect(getTodayLearningSnapshot()).toMatchObject({ cards: 0, mistakes: 0, notes: 1 });
      });

      expect(onChange).toHaveBeenCalledTimes(3);
      expect(loadTodayLearning.mock.calls.map(call => call[2])).toEqual([false, ['cards'], ['cards']]);
    } finally {
      unsub();
    }
  });

  it('does not drop a sync during startup and replaces a timer even if the due count did not change', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 31, 12));
    const at = Date.now();
    const zero = { cards: 0, mistakes: 0, notes: 1, dueNotes: [] };
    loadTodayLearning.mockReset()
      .mockResolvedValueOnce({ ...zero, planRefreshAt: at + 10_000 })
      .mockResolvedValueOnce({ ...zero, planRefreshAt: at + 60_000 })
      .mockResolvedValueOnce({ ...zero, mistakes: 1, planRefreshAt: at + 90_000 });
    const unsubscribe = subscribeTodayLearning(() => {});
    try {
      window.dispatchEvent(new CustomEvent(TODAY_LEARNING_REFRESH_EVENT));
      await vi.advanceTimersByTimeAsync(59_999);
      expect(loadTodayLearning).toHaveBeenCalledTimes(2);
      expect(getTodayLearningSnapshot().mistakes).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(loadTodayLearning).toHaveBeenCalledTimes(3);
      expect(loadTodayLearning.mock.calls[2]?.[2]).toEqual(['mistakes']);
      expect(getTodayLearningSnapshot().mistakes).toBe(1);
    } finally {
      unsubscribe();
      await vi.advanceTimersByTimeAsync(30_000);
      vi.useRealTimers();
    }
    expect(loadTodayLearning).toHaveBeenCalledTimes(3);
  });

  it('coalesces a refresh triggered while another refresh is still in flight', async () => {
    let releaseFirst!: () => void;
    const firstPending = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let count = 0;
    loadTodayLearning.mockImplementation(async () => {
      count += 1;
      if (count === 1) {
        await firstPending;
        return { cards: 4, mistakes: 1, notes: 0, dueNotes: [] };
      }
      return { cards: 1, mistakes: 0, notes: 0, dueNotes: [] };
    });

    const p1 = refreshTodayLearning();
    const p2 = refreshTodayLearning();
    releaseFirst();
    await Promise.all([p1, p2]);

    expect(loadTodayLearning).toHaveBeenCalledTimes(2);
    expect(getTodayLearningSnapshot()).toMatchObject({ cards: 1, mistakes: 0, notes: 0 });
  });

  it('waits for fresh mistakes and due notes when a card read is already running', async () => {
    const initial = { cards: 2, mistakes: 0, notes: 0, dueNotes: [] };
    const dueNotes = [{ id: 'n1', name: 'Review', reviewDate: '2026-01-01' }];
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    loadTodayLearning.mockReset()
      .mockResolvedValueOnce(initial)
      .mockImplementationOnce(async () => {
        await blocked;
        return { ...initial, cards: 1 };
      })
      .mockResolvedValueOnce({ cards: 1, mistakes: 3, notes: 1, dueNotes });
    const unsubscribe = subscribeTodayLearning(() => {});
    try {
      await ensureTodayLearning();
      requestFlashcardsDueRefresh();
      await Promise.resolve();
      expect(loadTodayLearning).toHaveBeenLastCalledWith(expect.any(Date), initial, ['cards']);
      const fresh = ensureTodayLearning();
      expect(ensureTodayLearning()).toBe(fresh);
      release();
      await fresh;
      expect(loadTodayLearning.mock.calls.map(call => call[2])).toEqual([false, ['cards'], false]);
      expect(getTodayLearningSnapshot()).toMatchObject({ mistakes: 3, notes: 1, dueNotes });
    } finally {
      release();
      unsubscribe();
    }
  });

  it.each(['before unmount', 'while unsubscribed'] as const)(
    'replaces a full read started %s with one full read on remount',
    async timing => {
      const stale = { cards: 0, mistakes: 0, notes: 0, dueNotes: [] };
      let release!: () => void;
      const blocked = new Promise<void>(resolve => { release = resolve; });
      loadTodayLearning.mockReset()
        .mockImplementationOnce(async () => {
          await blocked;
          return stale;
        })
        .mockResolvedValueOnce({ ...stale, mistakes: 2, notes: 4 });
      if (timing === 'before unmount') subscribeTodayLearning(() => {})();
      else void refreshTodayLearning();
      const unsubscribe = subscribeTodayLearning(() => {});
      try {
        const fresh = ensureTodayLearning();
        release();
        await fresh;
        expect(loadTodayLearning.mock.calls.map(call => call[2])).toEqual([false, false]);
        expect(getTodayLearningSnapshot()).toMatchObject({ mistakes: 2, notes: 4 });
      } finally {
        release();
        unsubscribe();
      }
    },
  );

  it.each([
    { extra: [] as const, expected: ['mistakes'] },
    { extra: ['notes', 'mistakes'] as const, expected: ['mistakes', 'notes'] },
    { extra: ['notes', false, 'cards'] as const, expected: false },
  ])('drains invalidations arriving during a card read (extra: $extra)', async ({ extra, expected }) => {
    const initial = { cards: 3, mistakes: 2, notes: 1, dueNotes: [] };
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    loadTodayLearning.mockReset()
      .mockResolvedValueOnce(initial)
      .mockImplementationOnce(async () => {
        await blocked;
        return { ...initial, cards: 1 };
      })
      .mockResolvedValueOnce({ ...initial, cards: 1, mistakes: 0 });
    const unsubscribe = subscribeTodayLearning(() => {});
    try {
      await ensureTodayLearning();
      const draining = refreshTodayLearning(['cards']);
      await Promise.resolve();
      expect(loadTodayLearning).toHaveBeenLastCalledWith(expect.any(Date), initial, ['cards']);
      window.dispatchEvent(new CustomEvent(TODAY_LEARNING_REFRESH_EVENT, { detail: { sources: ['mistakes'] } }));
      for (const source of extra) void refreshTodayLearning(source === false ? false : [source]);
      release();
      await draining;
      expect(loadTodayLearning).toHaveBeenCalledTimes(3);
      expect(loadTodayLearning).toHaveBeenLastCalledWith(expect.any(Date), { ...initial, cards: 1 }, expected);
      expect(getTodayLearningSnapshot().mistakes).toBe(0);
    } finally {
      release();
      unsubscribe();
    }
  });

  it('refreshes notes for null and undefined DSTU payloads but skips typed files', async () => {
    vi.useFakeTimers();
    listen.mockReset().mockResolvedValue(() => {});
    loadTodayLearning.mockReset().mockResolvedValue({ cards: 0, mistakes: 0, notes: 0, dueNotes: [] });
    const unsubscribe = subscribeTodayLearning(() => {});
    try {
      await ensureTodayLearning();
      const onChange = listen.mock.calls.find(([name]) => name === 'dstu:change')![1];
      for (const payload of [null, undefined, { node: { type: 'file' } }]) {
        expect(() => onChange({ payload })).not.toThrow();
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(loadTodayLearning.mock.calls.map(call => call[2])).toEqual([false, ['notes'], ['notes']]);
    } finally {
      unsubscribe();
    }
  });

  it('routes generic, folder, metadata, FSRS and review notifications by source (BUG-18)', async () => {
    vi.useFakeTimers();
    const tauriHandlers = new Map<string, (event: { payload: unknown }) => void>();
    listen.mockImplementation(async (eventName, handler) => {
      tauriHandlers.set(eventName, handler);
      return () => tauriHandlers.delete(eventName);
    });
    loadTodayLearning.mockReset().mockResolvedValue({ cards: 0, mistakes: 0, notes: 0, dueNotes: [] });
    const unsubscribe = subscribeTodayLearning(() => {});
    try {
      await vi.advanceTimersByTimeAsync(0);
      window.dispatchEvent(new CustomEvent(TODAY_LEARNING_REFRESH_EVENT));
      await vi.advanceTimersByTimeAsync(0);
      window.dispatchEvent(new CustomEvent(DSTU_FOLDER_CHANGE_EVENT));
      await vi.advanceTimersByTimeAsync(0);
      tauriHandlers.get('dstu:change')!({ payload: { type: 'updated', node: { type: 'note' } } });
      await vi.advanceTimersByTimeAsync(0);
      tauriHandlers.get('dstu:change')!({ payload: { type: 'updated', node: { type: 'file' } } });
      tauriHandlers.get('fsrs://changed')!({ payload: {} });
      await vi.advanceTimersByTimeAsync(0);
      const onReview = tauriHandlers.get('review://changed')!;
      onReview({ payload: { action: 'submit', reason: 'sprint_settled' } });
      onReview({ payload: { action: 'submit', reason: 'sprint_settled' } });
      await vi.advanceTimersByTimeAsync(0);
      onReview({ payload: { action: 'schedule' } });
      await vi.advanceTimersByTimeAsync(0);
      expect(loadTodayLearning.mock.calls.map(call => call[2])).toEqual([
        false, false, ['notes'], ['notes'], ['cards'], ['mistakes'], ['mistakes'],
      ]);
    } finally {
      unsubscribe();
    }
  });

  it('promotes a same-turn queued partial batch to a full refresh for full-count commands while keeping selective waits intact', async () => {
    loadTodayLearning.mockReset()
      .mockResolvedValueOnce({ cards: 1, mistakes: 0, notes: 1, dueNotes: [{ id: 'n1', name: 'N1', reviewDate: '2026-01-01' }] })
      .mockResolvedValueOnce({ cards: 0, mistakes: 0, notes: 1, dueNotes: [{ id: 'n1', name: 'N1', reviewDate: '2026-01-01' }] })
      .mockResolvedValueOnce({ cards: 0, mistakes: 0, notes: 0, dueNotes: [] });
    const unsubscribe = subscribeTodayLearning(() => {});
    try {
      await ensureTodayLearning();
      // Default ensureTodayLearning joins a queued selective batch without scanning notes.
      void refreshTodayLearning(['cards']);
      await ensureTodayLearning();
      expect(loadTodayLearning.mock.calls[1]?.[2]).toEqual(['cards']);
      // Programmatic full-count commands pass forceFull=true to promote queued partial work.
      void refreshTodayLearning(['cards']);
      await ensureTodayLearning(true);
      expect(loadTodayLearning).toHaveBeenCalledTimes(3);
      expect(loadTodayLearning.mock.calls[2]?.[2]).toBe(false);
      expect(getTodayLearningSnapshot().notes).toBe(0);
    } finally {
      unsubscribe();
    }
  });
});
