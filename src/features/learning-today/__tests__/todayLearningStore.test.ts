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
    const removeOld = vi.fn();
    const removeNew = vi.fn();
    listen.mockReset().mockResolvedValueOnce(removeOld).mockResolvedValue(removeNew);
    loadTodayLearning.mockResolvedValue({ cards: 1, mistakes: 0, notes: 0, dueNotes: [] });
    subscribeTodayLearning(() => {})();
    const unsubscribe = subscribeTodayLearning(() => {});
    try {
      await Promise.resolve();
      expect(removeOld).toHaveBeenCalledTimes(1);
      expect(removeNew).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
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
      expect(loadTodayLearning.mock.calls[2]?.[2]).toBe('mistakes');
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

  it('refreshes on TODAY_LEARNING_REFRESH_EVENT, DSTU_FOLDER_CHANGE_EVENT, and review-changed Tauri events (BUG-18)', async () => {
    const tauriHandlers = new Map<string, () => void>();
    listen.mockImplementation(async (eventName: string, handler: () => void) => {
      tauriHandlers.set(eventName, handler);
      return () => {
        if (tauriHandlers.get(eventName) === handler) tauriHandlers.delete(eventName);
      };
    });

    let call = 0;
    loadTodayLearning.mockImplementation(async () => {
      call += 1;
      return { cards: 0, mistakes: call, notes: call, dueNotes: [] };
    });

    const unsub = subscribeTodayLearning(() => {});
    try {
      await vi.waitFor(() => expect(getTodayLearningSnapshot().mistakes).toBe(1));

      window.dispatchEvent(new CustomEvent(TODAY_LEARNING_REFRESH_EVENT));
      await vi.waitFor(() => expect(getTodayLearningSnapshot().mistakes).toBe(2));

      window.dispatchEvent(new CustomEvent(DSTU_FOLDER_CHANGE_EVENT));
      await vi.waitFor(() => expect(getTodayLearningSnapshot().mistakes).toBe(3));

      await vi.waitFor(() => expect(tauriHandlers.has('review-changed')).toBe(true));
      expect(tauriHandlers.has('review://changed')).toBe(true);
      expect(tauriHandlers.has('fsrs://changed')).toBe(true);

      tauriHandlers.get('review-changed')!();
      await vi.waitFor(() => expect(getTodayLearningSnapshot().mistakes).toBe(4));

      tauriHandlers.get('review://changed')!();
      await vi.waitFor(() => expect(getTodayLearningSnapshot().mistakes).toBe(5));
    } finally {
      unsub();
    }
  });
});
