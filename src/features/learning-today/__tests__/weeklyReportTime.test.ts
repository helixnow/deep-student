import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useViewStore } from '@/stores/viewStore';
import {
  __studyTimeTestHooks, flushStudyTime, startStudyTracking, stopStudyTracking,
} from '@/features/study-time/studyTimeTracker';
import { loadWeeklyReportData } from '../weeklyReport';

const { invoke, notify } = vi.hoisted(() => ({ invoke: vi.fn(), notify: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('@/dstu', () => ({ dstu: { list: async () => ({ ok: true, value: [] }) } }));

const beforeMidnight = new Date(2026, 11, 31, 23, 59, 50).getTime();
const saved = new Map<string, number>();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(beforeMidnight);
  useViewStore.setState({ currentView: 'chat-v2', previousView: null });
  saved.clear();
  invoke.mockReset().mockImplementation(async (cmd: string) => {
    switch (cmd) {
      case 'study_time_range': return [...saved].map(([date, seconds]) => ({ date, seconds }));
      case 'fsrs_get_review_statistics': return { dailyReviews: [] };
      case 'pomodoro_stats_overview': return { daily: [] };
      case 'mastery_get_overview': return { weakest: [] };
      case 'fsrs_get_stats': return { due: 0, total: 0 };
      case 'review_plan_get_stats': return { due_today: 0, total_plans: 0 };
      case 'qbank_get_activity_heatmap': return [];
      default: throw new Error(cmd);
    }
  });
  notify.mockClear();
});

afterEach(async () => {
  stopStudyTracking();
  await flushStudyTime();
  __studyTimeTestHooks.reset();
  vi.useRealTimers();
});

function track() {
  const reporter = vi.fn(async ({ date, seconds }: { date: string; seconds: number }) => {
    saved.set(date, (saved.get(date) ?? 0) + seconds);
  });
  startStudyTracking({ reporter });
  __studyTimeTestHooks.reset(beforeMidnight);
  vi.setSystemTime(beforeMidnight + 15_000);
  return reporter;
}

describe('weekly report with the application study clock', () => {
  it('includes unflushed seconds once, split at local midnight even across two opens', async () => {
    const report = track();
    const first = await loadWeeklyReportData();
    expect(first.thisWeek.studySeconds).toBe(15);
    expect(first.activeDays).toBe(2);
    expect((await loadWeeklyReportData()).thisWeek.studySeconds).toBe(15);
    expect(report.mock.calls.map(([day]) => day)).toEqual([
      { date: '2026-12-31', seconds: 10 }, { date: '2027-01-01', seconds: 5 },
    ]);
  });

  it('flags an unacknowledged day, retries just the unpaid seconds and avoids backup notices', async () => {
    const report = track();
    report.mockImplementationOnce(async day => { saved.set(day.date, day.seconds); })
      .mockRejectedValueOnce(new Error('offline'));
    const partial = await loadWeeklyReportData();
    expect(partial.unavailable).toContain('studyTime');
    const next = await loadWeeklyReportData();
    expect(next.thisWeek.studySeconds).toBe(15);
    expect(next.unavailable).toBeUndefined();
    expect(report.mock.calls.map(([day]) => day.seconds)).toEqual([10, 5, 5]);
    expect(notify).not.toHaveBeenCalled();
  });
});

describe('weekly report date boundaries', () => {
  it('discards a read spanning New Year and reloads the whole comparison for the new date', async () => {
    vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 59, 900));
    const reply = invoke.getMockImplementation()!;
    let reviewReads = 0;
    let dueReads = 0;
    invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'fsrs_get_review_statistics') {
        if (++reviewReads === 1) {
          await new Promise(resolve => setTimeout(resolve, 200));
          return { dailyReviews: [{ date: '2026-12-31', total: 20, again: 10 }] };
        }
        return { dailyReviews: [
          { date: '2026-12-25', total: 2, again: 1 },
          { date: '2027-01-01', total: 3, again: 0 },
        ] };
      }
      if (cmd === 'qbank_get_activity_heatmap' && args.request.year === 2027) {
        return [{ date: '2027-01-01', count: 4, correct_count: 3 }];
      }
      if (cmd === 'fsrs_get_stats') return { due: ++dueReads, total: 2 };
      return reply(cmd, args);
    });

    const pending = loadWeeklyReportData();
    await vi.advanceTimersByTimeAsync(200);
    const report = await pending;
    expect(report).toMatchObject({
      start: '2026-12-26', end: '2027-01-01', activeDays: 1,
      thisWeek: { cardReviews: 3, cardAgain: 0, questions: 4, correct: 3 },
      lastWeek: { cardReviews: 2, cardAgain: 1 },
      due: { cards: 2 },
    });
    expect(report.unavailable).toBeUndefined();
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'study_time_range').map(([, args]) => args)).toEqual([
      { from: '2026-12-18', to: '2026-12-31' },
      { from: '2026-12-19', to: '2027-01-01' },
    ]);
    expect(reviewReads).toBe(2);
  });

  it('stops after one retry if the local date changes again', async () => {
    const reply = invoke.getMockImplementation()!;
    const dates = [new Date(2027, 0, 1), new Date(2027, 0, 2)];
    invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'fsrs_get_review_statistics' && dates.length) vi.setSystemTime(dates.shift()!);
      return reply(cmd, args);
    });
    await expect(loadWeeklyReportData()).rejects.toThrow();
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'fsrs_get_review_statistics')).toHaveLength(2);
  });

  it('reports a missing source on retry without reusing the previous day’s data', async () => {
    const reply = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'fsrs_get_review_statistics') {
        if (new Date().getFullYear() === 2027) throw new Error('offline');
        vi.setSystemTime(new Date(2027, 0, 1));
        return { dailyReviews: [{ date: '2026-12-31', total: 2, again: 1 }] };
      }
      return reply(cmd, args);
    });
    const report = await loadWeeklyReportData();
    expect(report.end).toBe('2027-01-01');
    expect(report.unavailable).toEqual(['reviews']);
    expect(report.thisWeek.cardReviews).toBe(0);
  });

  it('keeps an explicitly requested date independent of the wall clock', async () => {
    const report = await loadWeeklyReportData(new Date(2026, 11, 15));
    expect(report.end).toBe('2026-12-15');
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'fsrs_get_review_statistics')).toHaveLength(1);
  });
});

describe('weekly report while the flashcard quota resets', () => {
  it.each([4, 17, 0])('drops the previous quota when a reply spans the %i:00 cutoff', async hour => {
    const boundary = new Date(2028, 1, 29, hour).getTime();
    vi.setSystemTime(boundary - 1);
    const reply = invoke.getMockImplementation()!;
    let reads = 0;
    invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'fsrs_get_review_statistics') {
        const dayStartMs = Date.now() < boundary ? new Date(2028, 1, 28, hour).getTime() : boundary;
        return { dayStartMs, dailyReviews: [] };
      }
      if (cmd === 'fsrs_get_stats') {
        const due = Date.now() < boundary ? 2 : 3;
        if (++reads === 1) await new Promise(resolve => setTimeout(resolve, 1));
        return { due, total: 3 };
      }
      return reply(cmd, args);
    });

    const pending = loadWeeklyReportData();
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ end: '2028-02-29', due: { cards: 3 } });
    expect(reads).toBe(2);
  });

  it('keeps a single batch across 04:00 when the configured cutoff is 17:00', async () => {
    vi.setSystemTime(new Date(2028, 1, 29, 3, 59, 59, 999));
    const reply = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'fsrs_get_review_statistics') {
        vi.setSystemTime(new Date(2028, 1, 29, 4));
        return { dayStartMs: new Date(2028, 1, 28, 17).getTime(), dailyReviews: [] };
      }
      return reply(cmd, args);
    });
    await loadWeeklyReportData();
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'fsrs_get_stats')).toHaveLength(1);
  });
});

describe('weekly report with a different host time zone', () => {
  it.each([
    { hours: 24, cutoff: '2028-02-29T04:30Z', review: 'before' },
    { hours: 24, cutoff: '2028-02-29T04:30Z', review: 'after' },
    { hours: 23, cutoff: '2028-03-12T08:00Z', review: 'before' },
    { hours: 25, cutoff: '2028-11-05T09:00Z', review: 'before' },
    { hours: 24, cutoff: '2028-02-29T04:30Z', review: 'cached' },
  ])('refreshes across a $hours-hour host day ending at $cutoff (stats: $review)', async ({ hours, cutoff, review }) => {
    const boundary = Date.parse(cutoff);
    vi.setSystemTime(boundary - 1);
    const reply = invoke.getMockImplementation()!;
    let reviews = 0;
    let cards = 0;
    invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'fsrs_get_review_statistics') {
        reviews++;
        let generatedAtMs = Date.now();
        if (reviews === 1 && review === 'after') generatedAtMs = boundary;
        if (reviews === 2 && review === 'cached') generatedAtMs = boundary - 1;
        const dayStartMs = generatedAtMs < boundary ? boundary - hours * 3_600_000 : boundary;
        return { generatedAtMs, dayStartMs, dailyReviews: [] };
      }
      if (cmd === 'fsrs_get_stats') {
        const due = Date.now() < boundary ? 0 : 1;
        if (++cards === 1) vi.setSystemTime(boundary);
        return { due, total: 2 };
      }
      return reply(cmd, args);
    });
    expect((await loadWeeklyReportData()).due.cards).toBe(1);
    expect(cards).toBe(2);
  });

  it('checks the card count when the host rolls back to a previous study day', async () => {
    const change = Date.parse('2028-04-01T14:00Z');
    vi.setSystemTime(change - 1);
    const reply = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'fsrs_get_review_statistics') {
        return { dayStartMs: Date.parse('2028-03-31T13:15Z'), generatedAtMs: change, dailyReviews: [] };
      }
      if (cmd === 'fsrs_get_stats') {
        const due = Date.now() < change ? 1 : 0;
        vi.setSystemTime(change);
        return { due, total: 2 };
      }
      return reply(cmd, args);
    });
    expect((await loadWeeklyReportData()).due.cards).toBe(0);
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'study_time_range')).toHaveLength(2);
  });

  it('confirms an ordinary minute change without repeating the other sources', async () => {
    const minute = new Date(2028, 1, 29, 10, 31).getTime();
    vi.setSystemTime(minute - 1);
    const reply = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'fsrs_get_review_statistics') {
        return { dayStartMs: minute - 16 * 3_600_000, generatedAtMs: Date.now(), dailyReviews: [] };
      }
      if (cmd === 'fsrs_get_stats') vi.setSystemTime(minute);
      return reply(cmd, args);
    });
    await loadWeeklyReportData();
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'fsrs_get_review_statistics')).toHaveLength(2);
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'fsrs_get_stats')).toHaveLength(1);
  });

  it('detects an offset switch during the read even within the same minute', async () => {
    const offset = vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(0);
    const reply = invoke.getMockImplementation()!;
    let reads = 0;
    try {
      invoke.mockImplementation(async (cmd, args) => {
        if (cmd === 'fsrs_get_stats') {
          offset.mockReturnValue(-60);
          return { due: reads++, total: 2 };
        }
        return reply(cmd, args);
      });
      expect((await loadWeeklyReportData()).due.cards).toBe(1);
      expect(reads).toBe(2);
    } finally {
      offset.mockRestore();
    }
  });
});
