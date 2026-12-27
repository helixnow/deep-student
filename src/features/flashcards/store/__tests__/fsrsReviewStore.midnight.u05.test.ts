import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

vi.mock('../../events', () => ({
  requestFlashcardsDueRefresh: vi.fn(),
}));

import { invoke } from '@tauri-apps/api/core';
import { requestFlashcardsDueRefresh } from '../../events';
import {
  FSRS_DUE_REFRESH_EVENT,
  formatLocalDateKey,
  formatLogicalDateKey,
  msUntilNextDayBoundary,
  stopFsrsDayRolloverTimer,
  useFsrsReviewStore,
} from '../fsrsReviewStore';

const invokeMock = vi.mocked(invoke);
const refreshDueMock = vi.mocked(requestFlashcardsDueRefresh);

function resetFsrsStore() {
  stopFsrsDayRolloverTimer();
  useFsrsReviewStore.setState(useFsrsReviewStore.getInitialState(), true);
}

describe('U05 fsrsReviewStore midnight crossover & cross-timezone date boundaries', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    refreshDueMock.mockClear();
    resetFsrsStore();
  });

  afterEach(() => {
    stopFsrsDayRolloverTimer();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    resetFsrsStore();
  });

  it('computes local calendar & logical FSRS day keys with zero UTC off-by-one across UTC-5 and UTC+9', () => {
    // UTC-5 (America/New_York): local 2026-11-25 23:58 -> UTC 2026-11-26 04:58
    const ny2358 = new Date('2026-11-26T04:58:00.000Z');
    const ny0005 = new Date('2026-11-26T05:05:00.000Z');
    expect(ny2358.toISOString().slice(0, 10)).toBe('2026-11-26');
    expect(formatLocalDateKey(ny2358, -300)).toBe('2026-11-25');
    expect(formatLocalDateKey(ny0005, -300)).toBe('2026-11-26');
    expect(formatLogicalDateKey(ny2358, 0, -300)).toBe('2026-11-25');
    expect(formatLogicalDateKey(ny0005, 0, -300)).toBe('2026-11-26');
    // With rolloverHour=4, 00:05 is still logical 2026-11-25; 04:05 switches to 2026-11-26
    expect(formatLogicalDateKey(ny0005, 4, -300)).toBe('2026-11-25');
    expect(formatLogicalDateKey(new Date('2026-11-26T09:05:00.000Z'), 4, -300)).toBe('2026-11-26');

    // UTC+9 (Asia/Tokyo): local 2026-11-26 00:05 -> UTC 2026-11-25 15:05
    const tokyo2358 = new Date('2026-11-25T14:58:00.000Z');
    const tokyo0005 = new Date('2026-11-25T15:05:00.000Z');
    expect(tokyo0005.toISOString().slice(0, 10)).toBe('2026-11-25');
    expect(formatLocalDateKey(tokyo2358, 540)).toBe('2026-11-25');
    expect(formatLocalDateKey(tokyo0005, 540)).toBe('2026-11-26');
    expect(formatLogicalDateKey(tokyo2358, 0, 540)).toBe('2026-11-25');
    expect(formatLogicalDateKey(tokyo0005, 0, 540)).toBe('2026-11-26');
    expect(formatLogicalDateKey(tokyo0005, 4, 540)).toBe('2026-11-25');
    expect(formatLogicalDateKey(new Date('2026-11-25T19:05:00.000Z'), 4, 540)).toBe('2026-11-26');
  });

  it.each([
    { tz: 'America/New_York', at2358Iso: '2026-11-26T04:58:00.000Z' },
    { tz: 'Asia/Tokyo', at2358Iso: '2026-11-25T14:58:00.000Z' },
  ])('auto-refreshes due queue & Today count when virtual clock crosses 23:58 -> 00:05 in $tz', async ({
    tz,
    at2358Iso,
  }) => {
    vi.stubEnv('TZ', tz);
    vi.useFakeTimers();
    vi.setSystemTime(new Date(at2358Iso));

    const events: Event[] = [];
    const listener = (e: Event) => events.push(e);
    window.addEventListener(FSRS_DUE_REFRESH_EVENT, listener);

    try {
      let dayPhase: 'before' | 'after' = 'before';
      invokeMock.mockImplementation(async (cmd: string) => {
        if (cmd === 'fsrs_get_scheduler_config') {
          return { learnAheadMinutes: 15, maxAnswerSeconds: 60, dayRolloverHour: 0 };
        }
        if (cmd === 'fsrs_get_due') {
          return dayPhase === 'before'
            ? []
            : [
                { id: 'state-day2-1', ankiCardId: 'card-1', front: 'New Day Q1', back: 'A1' },
                { id: 'state-day2-2', ankiCardId: 'card-2', front: 'New Day Q2', back: 'A2' },
              ];
        }
        if (cmd === 'fsrs_get_stats') {
          return dayPhase === 'before' ? { due: 0 } : { due: 2 };
        }
        return null;
      });

      const ok = await useFsrsReviewStore.getState().loadDue();
      expect(ok).toBe(true);
      expect(useFsrsReviewStore.getState().dueDateKey).toBe('2026-11-25');
      expect(useFsrsReviewStore.getState().dueLogicalDayKey).toBe('2026-11-25');
      expect(useFsrsReviewStore.getState().dueTotal).toBe(0);
      expect(useFsrsReviewStore.getState().dueCards).toHaveLength(0);

      // Next boundary from 23:58 is ~2 minutes away
      const waitMs = msUntilNextDayBoundary(new Date(), 0);
      expect(waitMs).toBeGreaterThan(119_000);
      expect(waitMs).toBeLessThan(125_000);

      // Advance across midnight: 23:58 -> 00:05 (+7 minutes)
      dayPhase = 'after';
      await vi.advanceTimersByTimeAsync(7 * 60_000);

      const next = useFsrsReviewStore.getState();
      expect(next.dueDateKey).toBe('2026-11-26');
      expect(next.dueLogicalDayKey).toBe('2026-11-26');
      expect(next.dueTotal).toBe(2);
      expect(next.dueCards.map((c) => c.id)).toEqual(['state-day2-1', 'state-day2-2']);
      expect(refreshDueMock).toHaveBeenCalled();
      expect(events.length).toBeGreaterThanOrEqual(1);
    } finally {
      window.removeEventListener(FSRS_DUE_REFRESH_EVENT, listener);
    }
  });

  it('refreshes again across dayRolloverHour (03:58 -> 04:05) without clobbering an active session or zeroing on transient error', async () => {
    vi.stubEnv('TZ', 'Asia/Tokyo');
    vi.useFakeTimers();
    // 2026-11-26 03:58+09:00 (still logical day 2026-11-25 when dayRolloverHour = 4)
    vi.setSystemTime(new Date('2026-11-25T18:58:00.000Z'));

    let shouldFail = false;
    let rolledDueCount = 1;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (shouldFail) throw new Error('offline');
      if (cmd === 'fsrs_get_scheduler_config') {
        return { learnAheadMinutes: 15, maxAnswerSeconds: 60, dayRolloverHour: 4 };
      }
      if (cmd === 'fsrs_get_due') {
        return Array.from({ length: rolledDueCount }, (_, i) => ({
          id: `state-${i + 1}`,
          ankiCardId: `card-${i + 1}`,
          front: `Q${i + 1}`,
          back: `A${i + 1}`,
        }));
      }
      if (cmd === 'fsrs_get_stats') {
        return { due: rolledDueCount };
      }
      return null;
    });

    await useFsrsReviewStore.getState().loadDue();
    expect(useFsrsReviewStore.getState().dueDateKey).toBe('2026-11-26');
    expect(useFsrsReviewStore.getState().dueLogicalDayKey).toBe('2026-11-25');
    expect(useFsrsReviewStore.getState().dueTotal).toBe(1);

    // Start an active session before rollover
    useFsrsReviewStore.getState().startDueSession();
    expect(useFsrsReviewStore.getState().screen).toBe('session');
    expect(useFsrsReviewStore.getState().queue).toHaveLength(1);

    // First rollover attempt fails transiently -> must NOT zero out dueCards/dueTotal!
    shouldFail = true;
    await vi.advanceTimersByTimeAsync(7 * 60_000); // 04:05+09:00
    expect(useFsrsReviewStore.getState().dueTotal).toBe(1);
    expect(useFsrsReviewStore.getState().dueCards).toHaveLength(1);
    expect(useFsrsReviewStore.getState().queue).toHaveLength(1);
    expect(useFsrsReviewStore.getState().dueLogicalDayKey).toBe('2026-11-25');

    // Recover and call refreshIfDayRolledOver -> updates due bucket silently while keeping active queue intact
    shouldFail = false;
    rolledDueCount = 4;
    const refreshed = await useFsrsReviewStore.getState().refreshIfDayRolledOver();
    expect(refreshed).toBe(true);
    expect(useFsrsReviewStore.getState().dueLogicalDayKey).toBe('2026-11-26');
    expect(useFsrsReviewStore.getState().dueTotal).toBe(4);
    expect(useFsrsReviewStore.getState().screen).toBe('session');
    expect(useFsrsReviewStore.getState().queue).toHaveLength(1);
    expect(useFsrsReviewStore.getState().loading).toBe(false);
  });

  it.each([
    { tz: 'America/New_York', start: '2026-11-26T04:59:59Z', rollover: 0 },
    { tz: 'Asia/Tokyo', start: '2026-11-25T18:59:59Z', rollover: 4 },
  ])('keeps Continue usable when its due request crosses the boundary in $tz', async ({ tz, start, rollover }) => {
    vi.stubEnv('TZ', tz);
    vi.useFakeTimers();
    vi.setSystemTime(new Date(start));
    const get = useFsrsReviewStore.getState;
    const old = { id: 'yesterday', front: 'old', back: 'old' };
    const fresh = { id: 'today', front: 'new', back: 'new' };
    let finish!: (cards: unknown[]) => void;
    const delayed = new Promise<unknown[]>(resolve => { finish = resolve; });
    let reads = 0;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'fsrs_get_scheduler_config') return { dayRolloverHour: rollover };
      if (cmd === 'fsrs_get_due') {
        reads += 1;
        return reads === 1 ? [old] : reads === 2 ? delayed : [fresh];
      }
      if (cmd === 'fsrs_get_stats') return { due: 1 };
      return null;
    });
    await get().loadDue();
    get().startDueSession();
    useFsrsReviewStore.setState({ queueIndex: 1, remainingDueAfterSession: 1 });
    const continuing = get().loadDue();
    await vi.advanceTimersByTimeAsync(2000);
    finish([old]);
    const loaded = await continuing;
    expect(get().loading).toBe(false);
    expect(loaded).toBe(true);
    get().startDueSession();
    expect(get().queue[0].id).toBe('today');
    expect(get().dueLogicalDayKey).toBe('2026-11-26');
  });

  it('refreshes when the time zone changes but both day keys stay the same', async () => {
    vi.stubEnv('TZ', 'America/New_York');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-25T12:00:00Z'));
    const get = useFsrsReviewStore.getState;
    let due = 1;
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === 'fsrs_get_scheduler_config') return { dayRolloverHour: 4 };
      if (cmd === 'fsrs_get_stats') return { due };
      if (cmd === 'fsrs_get_due') return [{ id: 'q', front: 'Q', back: 'A' }];
      return null;
    });
    await get().loadDue();
    get().startDueSession();
    const initial = get();
    due = 2;
    vi.stubEnv('TZ', 'Asia/Tokyo');
    expect(await get().refreshIfDayRolledOver()).toBe(true);
    expect(get().dueDateKey).toBe(initial.dueDateKey);
    expect(get().dueLogicalDayKey).toBe(initial.dueLogicalDayKey);
    expect(get().dueTotal).toBe(2);
    expect(get().queue).toBe(initial.queue);
    expect(await get().refreshIfDayRolledOver()).toBe(false);
  });

  it.each(['rating', 'rollover'] as const)('ignores a late %s count when the last card crosses the study day', async late => {
    vi.useFakeTimers();
    const boundary = new Date(2026, 0, 2, 4).getTime();
    vi.setSystemTime(boundary - 250);
    const get = useFsrsReviewStore.getState;
    const card = { id: 'a', ankiCardId: 'card-a', front: 'Q', back: 'A' };
    let finish!: () => void;
    const delayed = new Promise<void>(resolve => { finish = resolve; });
    let rated = false;
    let reads = 0;
    invokeMock.mockImplementation(async cmd => {
      if (cmd === 'fsrs_get_scheduler_config') return { dayRolloverHour: 4 };
      if (cmd === 'fsrs_rate') {
        rated = true;
        return { logId: 'review', dueMs: Date.now() + 86_400_000, cardState: { state: 2 } };
      }
      const cards = !rated ? [card] : late === 'rating' && Date.now() >= boundary ? [{ ...card, id: 'b' }] : [];
      if (cmd === 'fsrs_get_due') return cards;
      if (cmd === 'fsrs_get_stats') {
        if (++reads === 2) await delayed;
        return { due: cards.length };
      }
      return null;
    });
    await get().loadDue();
    get().startDueSession();
    get().flip();
    if (late === 'rating') await get().rate(4);
    vi.setSystemTime(boundary + 100);
    const rollover = get().refreshIfDayRolledOver();
    if (late === 'rollover') await get().rate(4);
    await vi.advanceTimersByTimeAsync(0);
    finish();
    await rollover;
    await vi.advanceTimersByTimeAsync(0);
    expect(get().sessionRatedCount).toBe(1);
    expect(get().remainingDueAfterSession).toBe(late === 'rating' ? 1 : 0);
    expect(get().dueTotal).toBe(get().remainingDueAfterSession);
    expect(get().dueCards.map(item => item.id)).toEqual(late === 'rating' ? ['b'] : []);
    expect(await get().refreshIfDayRolledOver()).toBe(false);
  });

  it('re-reads a background batch when the time zone changes before it arrives', async () => {
    vi.stubEnv('TZ', 'Asia/Shanghai');
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 2, 3, 59));
    const get = useFsrsReviewStore.getState;
    let reads = 0;
    invokeMock.mockImplementation(async cmd => {
      if (cmd === 'fsrs_get_scheduler_config') return { dayRolloverHour: 4 };
      if (cmd === 'fsrs_get_due') {
        reads++;
        return reads === 2 ? [{ id: 'old-zone', front: 'Q', back: 'A' }] : [];
      }
      if (cmd === 'fsrs_get_stats') return { due: reads === 2 ? 1 : 0 };
      return null;
    });
    await get().loadDue();
    vi.setSystemTime(new Date(2026, 0, 2, 4, 1));
    const refresh = get().refreshIfDayRolledOver();
    vi.stubEnv('TZ', 'Asia/Tokyo');
    expect(await refresh).toBe(true);
    expect(get().dueCards).toEqual([]);
    expect(get().dueTotal).toBe(0);
    expect(get().dueTimezoneOffset).toBe(-540);
    expect(reads).toBe(3);
  });

  it.each(['previous', 'current'])('preserves a capped page when a late %s day count arrives', async day => {
    vi.useFakeTimers();
    const boundary = new Date(2026, 0, 2, 4).getTime();
    vi.setSystemTime(boundary - 250);
    const get = useFsrsReviewStore.getState;
    const cards = Array.from({ length: 50 }, (_, i) => ({ id: String(i), front: 'Q', back: 'A' }));
    let reads = 0;
    let release!: (stats: { due: number }) => void;
    const ratingStats = new Promise<{ due: number }>(resolve => { release = resolve; });
    invokeMock.mockImplementation(async cmd => {
      if (cmd === 'fsrs_get_scheduler_config') return { dayRolloverHour: 4 };
      if (cmd === 'fsrs_get_due') return cards;
      if (cmd === 'fsrs_rate') return { logId: 'rating', dueMs: boundary + 86_400_000, cardState: { state: 2 } };
      if (cmd === 'fsrs_get_stats') {
        if (++reads === 2) return ratingStats;
        if (reads === 3) throw new Error('offline');
        return { due: reads === 1 ? 56 : 55 };
      }
      return null;
    });
    await get().loadDue();
    get().startDueSession('0', 'single');
    get().flip();
    if (day === 'current') vi.setSystemTime(boundary + 100);
    await get().rate(4);
    vi.setSystemTime(boundary + 100);
    const previousDay = get().dueLogicalDayKey;
    await get().refreshIfDayRolledOver();
    release({ due: day === 'previous' ? 0 : 55 });
    await vi.advanceTimersByTimeAsync(0);
    expect(get().remainingDueAfterSession).toBe(55);
    expect(reads).toBe(day === 'previous' ? 4 : 3);
    expect(get().dueLogicalDayKey).toBe(previousDay);
    expect(await get().refreshIfDayRolledOver()).toBe(true);
    expect(get().dueLogicalDayKey).not.toBe(previousDay);
    expect(get().dueTotal).toBe(55);
  });

  it('discards a background page captured before a non-final rating without replacing the active queue', async () => {
    vi.useFakeTimers();
    const boundary = new Date(2026, 0, 2, 4).getTime();
    vi.setSystemTime(boundary - 250);
    const get = useFsrsReviewStore.getState;
    let cards = ['a', 'b'].map(id => ({ id, front: 'Q', back: 'A' }));
    let finish!: () => void;
    const delayed = new Promise<void>(resolve => { finish = resolve; });
    let reads = 0;
    invokeMock.mockImplementation(async cmd => {
      if (cmd === 'fsrs_get_scheduler_config') return { dayRolloverHour: 4 };
      if (cmd === 'fsrs_get_due') {
        const page = cards;
        if (++reads === 2) await delayed;
        return page;
      }
      if (cmd === 'fsrs_get_stats') return { due: cards.length };
      if (cmd === 'fsrs_rate') {
        cards = cards.slice(1);
        return { logId: 'rating', dueMs: boundary + 86_400_000, cardState: { state: 2 } };
      }
      return null;
    });
    await get().loadDue();
    get().startDueSession();
    vi.setSystemTime(boundary + 100);
    const refresh = get().refreshIfDayRolledOver();
    get().flip();
    await get().rate(4);
    get().flip();
    const active = get().queue;
    finish();
    expect(await refresh).toBe(true);
    expect(get().dueCards.map(item => item.id)).toEqual(['b']);
    expect(get().queue).toBe(active);
    expect(get().flipped).toBe(true);
    expect(get().dueTotal).toBe(1);
  });

  it('subtracts only ratings since the last refresh when the final count is unavailable', async () => {
    vi.useFakeTimers();
    const boundary = new Date(2026, 0, 2, 4).getTime();
    vi.setSystemTime(boundary - 250);
    const get = useFsrsReviewStore.getState;
    const cards = ['a', 'b', 'c'].map(id => ({ id, ankiCardId: id, front: 'Q', back: 'A' }));
    let rated = 0;
    invokeMock.mockImplementation(async cmd => {
      if (cmd === 'fsrs_get_scheduler_config') return { dayRolloverHour: 4 };
      if (cmd === 'fsrs_get_due') return cards.slice(rated);
      if (cmd === 'fsrs_enqueue_cards') return { enqueued: 2, skipped: 0, states: cards.slice(0, 2) };
      if (cmd === 'fsrs_get_stats') {
        if (rated === 2) throw new Error('offline');
        return { due: cards.length - rated };
      }
      if (cmd === 'fsrs_rate') {
        return { logId: 'review-' + ++rated, dueMs: boundary + 86_400_000, cardState: { state: 2 } };
      }
      return null;
    });
    await get().loadDue();
    expect(await get().startBatchSession(['a', 'b'])).toBe(true);
    vi.setSystemTime(boundary + 100);
    get().flip();
    await get().rate(4);
    expect(await get().refreshIfDayRolledOver()).toBe(true);
    expect(get().dueTotal).toBe(2);
    get().flip();
    await get().rate(4);
    await vi.advanceTimersByTimeAsync(0);
    expect(get().sessionRatedCount).toBe(2);
    expect(get().remainingDueAfterSession).toBe(1);
    expect(get().dueTotal).toBe(1);
  });

  it.each([
    { hour: 4, wake: 'timer' },
    { hour: 7, wake: 'timer' },
    { hour: 7, wake: 'focus' },
    { hour: 4, wake: 'timezone' },
  ])('tracks a direct batch at $hour when the first due load is superseded ($wake)', async ({ hour, wake }) => {
    vi.stubEnv('TZ', 'Asia/Shanghai');
    vi.useFakeTimers();
    const boundary = new Date(2026, 0, 2, hour).getTime();
    vi.setSystemTime(boundary - 250);
    const get = useFsrsReviewStore.getState;
    const initial = Promise.withResolvers<unknown[]>();
    const card = { id: 'state-a', ankiCardId: 'card-a', front: 'Q', back: 'A' };
    let reads = 0;
    let due = 0;
    invokeMock.mockImplementation(async cmd => {
      if (cmd === 'fsrs_get_scheduler_config') return { dayRolloverHour: hour };
      if (cmd === 'fsrs_get_due') return ++reads === 1 ? initial.promise : [{ ...card, id: 'next' }];
      if (cmd === 'fsrs_get_stats') return { due };
      if (cmd === 'fsrs_enqueue_cards') return { states: [card] };
      if (cmd === 'fsrs_rate') return { logId: 'rated', dueMs: boundary + 86_400_000, cardState: { state: 2 } };
      return null;
    });
    const firstLoad = get().loadDue();
    get().applyLaunchPayload({ screen: 'session', mode: 'batch', cardIds: [card.ankiCardId] });
    await vi.advanceTimersByTimeAsync(0);
    expect(get().queue).toHaveLength(1);
    get().flip();
    await get().rate(4);
    await vi.advanceTimersByTimeAsync(0);
    expect(get().remainingDueAfterSession).toBe(0);
    const queue = get().queue;
    due = 1;
    if (wake === 'timer') {
      await vi.advanceTimersByTimeAsync(2000);
    } else {
      if (wake === 'timezone') vi.stubEnv('TZ', 'Asia/Tokyo');
      else vi.setSystemTime(boundary + 100);
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(0);
    }
    initial.resolve([]);
    expect(await firstLoad).toBe(false);
    expect(get().remainingDueAfterSession).toBe(1);
    expect(get().dayRolloverHour).toBe(hour);
    expect(get().dueCards[0].id).toBe('next');
    expect(get().dueTimezoneOffset).toBe(new Date().getTimezoneOffset());
    expect(get().queue).toBe(queue);
    expect(get().queueIndex).toBe(1);
    expect(await get().refreshIfDayRolledOver()).toBe(false);
    expect(reads).toBe(2);
  });

  it.each([2, 56, 156])('counts %i cards after a committed undo is acknowledged in the new day', async size => {
    vi.useFakeTimers();
    const boundary = new Date(2026, 0, 2, 4).getTime();
    vi.setSystemTime(boundary - 500);
    const get = useFsrsReviewStore.getState;
    const cards = Array.from({ length: size }, (_, i) => ({
      id: 'state-' + i, ankiCardId: 'card-' + i, front: 'Q', back: 'A',
    }));
    const undo = Promise.withResolvers<void>();
    const previousStats = Promise.withResolvers<void>();
    let ratings = 0;
    let writes = 0;
    let statsAfterUndo = false;
    let lostReplies = 0;
    let readOnlyChecks = 0;
    invokeMock.mockImplementation(async (cmd, args) => {
      if (cmd === 'fsrs_get_scheduler_config') return { dayRolloverHour: 4 };
      if (cmd === 'fsrs_get_due') {
        const request = args as { limit: number; readOnly?: boolean };
        if (request.readOnly) readOnlyChecks++;
        return cards.slice(ratings, ratings + request.limit);
      }
      if (cmd === 'fsrs_enqueue_cards') return { enqueued: 2, skipped: 0, states: cards.slice(0, 2) };
      if (cmd === 'fsrs_get_stats') {
        const due = size - ratings;
        if (statsAfterUndo) {
          statsAfterUndo = false;
          await previousStats.promise;
        } else if (ratings === 2 && lostReplies < (size === 2 ? 1 : 2)) {
          lostReplies++;
          throw new Error('unavailable');
        }
        return { due };
      }
      if (cmd === 'fsrs_rate') {
        ratings++;
        return { logId: 'review-' + ++writes, dueMs: boundary + 86_400_000, cardState: { state: 2 } };
      }
      if (cmd === 'fsrs_undo_last_review') {
        ratings--;
        await undo.promise;
        statsAfterUndo = true;
        return { changed: true, undoneLogId: 'review-1', state: cards[0] };
      }
      return null;
    });
    const grade = async () => {
      get().flip();
      await get().rate(4);
    };
    await get().loadDue();
    expect(await get().startBatchSession(['card-0', 'card-1'])).toBe(true);
    await grade();
    const pending = get().undoLastReview();
    vi.setSystemTime(boundary + 100);
    expect(await get().refreshIfDayRolledOver()).toBe(true);
    expect(get().dueTotal).toBe(size);
    undo.resolve();
    expect(await pending).toBe(true);
    await grade();
    await grade();
    await vi.advanceTimersByTimeAsync(0);
    expect(lostReplies).toBe(size === 2 ? 1 : 2);
    expect(readOnlyChecks).toBe(size === 2 ? 0 : 1);
    previousStats.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(get().remainingDueAfterSession).toBe(size - 2);
    // The bounded fallback cannot confirm a full page. Recheck on wake.
    expect(await get().refreshIfDayRolledOver()).toBe(size === 156);
    expect(await get().refreshIfDayRolledOver()).toBe(false);
    expect(get().dueTotal).toBe(size - 2);
  });

  it.each([true, false])('keeps a next batch available after an incomplete count (immediate page: %s)', async available => {
    vi.useFakeTimers();
    const boundary = new Date(2026, 0, 2, 4).getTime();
    vi.setSystemTime(boundary - 500);
    const get = useFsrsReviewStore.getState;
    const cards = Array.from({ length: available ? 201 : 202 }, (_, i) => ({
      id: 'state-' + i, ankiCardId: 'card-' + i, front: 'Q', back: 'A',
    }));
    const batch = cards.slice(0, 101);
    let rated = 0;
    let offline = true;
    invokeMock.mockImplementation(async (cmd, args) => {
      if (cmd === 'fsrs_get_scheduler_config') return { dayRolloverHour: 4 };
      if (cmd === 'fsrs_get_due') {
        const { limit, readOnly } = args as { limit: number; readOnly?: boolean };
        if (readOnly && !available) throw new Error('busy');
        return cards.slice(rated, rated + limit);
      }
      if (cmd === 'fsrs_enqueue_cards') return { enqueued: batch.length, skipped: 0, states: batch };
      if (cmd === 'fsrs_get_stats') {
        if (offline && rated === batch.length) throw new Error('unavailable');
        return { due: cards.length - rated };
      }
      if (cmd === 'fsrs_rate') {
        return { logId: 'review-' + ++rated, dueMs: boundary + 86_400_000, cardState: { state: 2 } };
      }
      return null;
    });
    await get().loadDue();
    expect(await get().startBatchSession(batch.map(card => card.ankiCardId))).toBe(true);
    for (let i = 0; i < batch.length; i++) {
      if (i === 100) {
        vi.setSystemTime(boundary + 100);
        expect(await get().refreshIfDayRolledOver()).toBe(true);
      }
      get().flip();
      await get().rate(4);
    }
    await vi.advanceTimersByTimeAsync(0);
    if (available) expect(get().remainingDueAfterSession).toBeGreaterThanOrEqual(100);
    await get().refreshIfDayRolledOver();
    expect(get().remainingDueAfterSession).toBeGreaterThanOrEqual(available ? 100 : 50);
    expect(get().summaryNeedsRefresh).toBe(true);
    offline = false;
    expect(await get().refreshIfDayRolledOver()).toBe(true);
    expect(get().remainingDueAfterSession).toBe(available ? 100 : 101);
    expect(get().summaryNeedsRefresh).toBe(false);
  });

  it('does not carry yesterday previousDueTotal across midnight when stats call fails on a capped batch', async () => {
    vi.stubEnv('TZ', 'America/New_York');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-26T04:58:00.000Z')); // 23:58-05:00 (2026-11-25)

    const fiftyCards = Array.from({ length: 50 }, (_, i) => ({
      id: `s-${i}`,
      ankiCardId: `c-${i}`,
      front: `Q${i}`,
      back: `A${i}`,
    }));

    let failStats = false;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'fsrs_get_scheduler_config') {
        return { learnAheadMinutes: 15, maxAnswerSeconds: 60, dayRolloverHour: 0 };
      }
      if (cmd === 'fsrs_get_due') return fiftyCards;
      if (cmd === 'fsrs_get_stats') {
        if (failStats) throw new Error('stats unavailable');
        return { due: 120 };
      }
      return null;
    });

    await useFsrsReviewStore.getState().loadDue();
    expect(useFsrsReviewStore.getState().dueTotal).toBe(120);

    // Same day stats failure keeps honest 120
    failStats = true;
    await useFsrsReviewStore.getState().loadDue();
    expect(useFsrsReviewStore.getState().dueTotal).toBe(120);

    // Next day (00:05-05:00) stats failure must NOT carry stale 120 from yesterday
    vi.setSystemTime(new Date('2026-11-26T05:05:00.000Z'));
    await useFsrsReviewStore.getState().loadDue();
    expect(useFsrsReviewStore.getState().dueDateKey).toBe('2026-11-26');
    expect(useFsrsReviewStore.getState().dueTotal).toBe(50);
  });
});
