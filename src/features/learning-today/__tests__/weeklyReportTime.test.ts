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
