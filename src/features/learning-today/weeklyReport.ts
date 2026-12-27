/**
 * 确定性学习周报：近 7 天（含今天）对比前 7 天，全部来自本地已有统计，不经 LLM。
 *
 * - 做题：qbank_get_activity_heatmap（answer_submissions 口径）
 * - 卡片复习：fsrs_get_review_statistics.dailyReviews
 * - 番茄专注：pomodoro_stats_overview.daily
 * - 学习时长：study_time_range（应用可见且在操作的计时，不开番茄也有）
 * - 薄弱知识点：mastery_get_overview.weakest
 * - 待复习：loadTodayLearning（与首页「今日学习」同口径）
 *
 * 生成的 Markdown 可存为笔记，也可带进对话让 AI 做复盘。
 */
import { invoke } from '@tauri-apps/api/core';
import { localCalendarDate } from '@/features/notes/noteLearningProps';
import { checkpointStudyTime } from '@/shared/studyTimeSession';
import { loadTodayLearning, type LearningSource, type TodayLearning } from './todayLearning';

type WeeklySource = 'questions' | 'reviews' | 'focus' | 'studyTime' | 'mastery' | LearningSource;
const sourceLabels: Record<WeeklySource, string> = {
  questions: 'weekly_report.practice_source',
  reviews: 'weekly_report.reviews_source',
  focus: 'weekly_report.focus_source',
  studyTime: 'weekly_report.study_source',
  mastery: 'weekly_report.weak_title',
  cards: 'today_center.cards_available',
  mistakes: 'today_center.mistakes_due',
  notes: 'today_center.notes_due',
};

export interface DayTotals {
  questions: number;
  correct: number;
  cardReviews: number;
  cardAgain: number;
  focusSeconds: number;
  pomodoros: number;
  studySeconds: number;
}

export interface WeeklyReportData {
  /** 本周起止（本地日期，含） */
  start: string;
  end: string;
  thisWeek: DayTotals;
  lastWeek: DayTotals;
  /** 本周有任何学习记录的天数 */
  activeDays: number;
  weakest: Array<{ concept: string; score: number }>;
  due: Pick<TodayLearning, 'cards' | 'mistakes' | 'notes'>;
  /** A failed source's placeholders are never reported as real zeroes. */
  unavailable?: WeeklySource[];
}

export type Translate = (key: string, options?: Record<string, unknown>) => string;

const emptyTotals = (): DayTotals => ({
  questions: 0, correct: 0, cardReviews: 0, cardAgain: 0, focusSeconds: 0, pomodoros: 0, studySeconds: 0,
});

function shiftDate(date: Date, days: number): Date {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

/** 把逐日记录按日期落进「本周 / 上周」两个桶，同时统计本周活跃天数 */
export function bucketByWeek(
  now: Date,
  rows: Array<{ date: string } & Partial<DayTotals>>,
): Pick<WeeklyReportData, 'start' | 'end' | 'thisWeek' | 'lastWeek' | 'activeDays'> {
  const end = localCalendarDate(now);
  const start = localCalendarDate(shiftDate(now, -6));
  const lastStart = localCalendarDate(shiftDate(now, -13));
  const thisWeek = emptyTotals();
  const lastWeek = emptyTotals();
  const active = new Set<string>();
  for (const row of rows) {
    if (row.date < lastStart || row.date > end) continue;
    const bucket = row.date >= start ? thisWeek : lastWeek;
    let any = false;
    for (const key of Object.keys(bucket) as Array<keyof DayTotals>) {
      const value = row[key] ?? 0;
      if (value > 0) {
        bucket[key] += value;
        any = true;
      }
    }
    if (any && row.date >= start) active.add(row.date);
  }
  return { start, end, thisWeek, lastWeek, activeDays: active.size };
}

export async function loadWeeklyReportData(at?: Date): Promise<WeeklyReportData> {
  // Retry the entire read once if the calendar or the flashcard quota rolled over.
  const report = (await readWeeklyReport(at)) ?? (await readWeeklyReport());
  if (!report) throw new Error('Day boundary crossed during both weekly report reads');
  return report;
}

function readWeeklyReviews() {
  return invoke<{
    dayStartMs?: number;
    generatedAtMs?: number;
    dailyReviews?: Array<{ date: string; total: number; again: number }>;
  }>('fsrs_get_review_statistics', { days: 14 }).catch<null>(() => null);
}

const minuteOf = (ms: number) => Math.floor(ms / 60_000);

async function readWeeklyReport(at?: Date): Promise<WeeklyReportData | null> {
  // Read acknowledged daily totals only. Adding the live clock to an in-flight
  // database read could count the same heartbeat twice.
  const clockReady = await checkpointStudyTime('report').then(() => true, () => false);
  const now = at ?? new Date();
  const end = localCalendarDate(now);
  const offset = now.getTimezoneOffset();
  const years = Array.from(new Set([now.getFullYear(), shiftDate(now, -13).getFullYear()]));
  const [heatmaps, fsrs, pomodoro, studyTime, mastery, due] = await Promise.all([
    Promise.all(years.map((year) =>
      invoke<Array<{ date: string; count: number; correct_count: number }>>('qbank_get_activity_heatmap', {
        request: { exam_id: null, year },
      }).catch<null>(() => null),
    )),
    readWeeklyReviews(),
    invoke<{ daily?: Array<{ date: string; focusSeconds: number; completedCount: number }> }>('pomodoro_stats_overview', { days: 14 })
      .catch<null>(() => null),
    invoke<Array<{ date: string; seconds: number }>>('study_time_range', {
      from: localCalendarDate(shiftDate(now, -13)),
      to: end,
    }).catch<null>(() => null),
    invoke<{ weakest?: Array<{ conceptKey: string; score: number }> }>('mastery_get_overview', { limit: 5 })
      .catch<null>(() => null),
    loadTodayLearning(now),
  ]);

  if (!at) {
    const finished = new Date();
    if (finished < now || localCalendarDate(finished) !== end || finished.getTimezoneOffset() !== offset) return null;

    // The host can use a different time zone. Its hourly cutoff can fall
    // partway through a client hour, but always at a whole minute.
    const minute = minuteOf(finished.getTime());
    if (minute !== minuteOf(now.getTime())) {
      const start = fsrs?.dayStartMs;
      if (start == null || !Number.isFinite(start) || start > now.getTime()) return null;

      // Verify the earlier source. A clock rollback can put the host back
      // in a previous study day whose start predates the whole request.
      if (fsrs.generatedAtMs != null && minuteOf(fsrs.generatedAtMs) === minute) {
        const check = await loadTodayLearning(finished, undefined, ['cards']);
        if (check.failed?.length || check.cards !== due.cards) return null;
      } else {
        const check = await readWeeklyReviews();
        if (check?.dayStartMs !== start) return null;
        if (fsrs.generatedAtMs != null && (check.generatedAtMs == null || minuteOf(check.generatedAtMs) !== minute)) return null;
      }
      const checkedAt = new Date();
      if (checkedAt < finished || checkedAt.getTimezoneOffset() !== offset || minuteOf(checkedAt.getTime()) !== minute) return null;
    }
  }

  const unavailable: WeeklySource[] = [];
  const validCount = (n: number) => Number.isFinite(n) && n >= 0;
  function readRows<T>(source: WeeklySource, rows: T[] | null | undefined, valid: (row: T) => boolean): T[] {
    if (Array.isArray(rows) && rows.every(row => row && valid(row))) return rows;
    unavailable.push(source);
    return [];
  }

  // A cross-year comparison needs both calendar years. An unavailable page
  // must not turn the other year's partial total into a full week.
  const questions = readRows('questions',
    heatmaps.every(Array.isArray) ? heatmaps.flat() : null,
    p => !!p?.date && validCount(p.count) && validCount(p.correct_count));
  const reviews = readRows('reviews', fsrs?.dailyReviews,
    d => !!d.date && validCount(d.total) && validCount(d.again));
  const focus = readRows('focus', pomodoro?.daily,
    d => !!d.date && validCount(d.focusSeconds) && validCount(d.completedCount));
  const study = readRows('studyTime', clockReady ? studyTime : null,
    d => !!d.date && validCount(d.seconds));
  const weakest = readRows('mastery', mastery?.weakest,
    m => typeof m.conceptKey === 'string' && Number.isFinite(m.score));
  unavailable.push(...due.failed ?? []);
  if (unavailable.length === Object.keys(sourceLabels).length) throw new Error('No weekly report sources available');

  const rows: Array<{ date: string } & Partial<DayTotals>> = [
    ...questions.map(p => ({ date: p.date, questions: p.count, correct: p.correct_count })),
    ...reviews.map(d => ({ date: d.date, cardReviews: d.total, cardAgain: d.again })),
    ...focus.map(d => ({ date: d.date, focusSeconds: d.focusSeconds, pomodoros: d.completedCount })),
    ...study.map(d => ({ date: d.date, studySeconds: d.seconds })),
  ];

  return {
    ...bucketByWeek(now, rows),
    ...(unavailable.length ? { unavailable } : {}),
    weakest: weakest
      // item:<id> 是无标签题目的兜底键，对学习者没有可读含义
      .filter((m) => m.conceptKey && !m.conceptKey.startsWith('item:'))
      .map((m) => ({ concept: m.conceptKey, score: m.score })),
    due: { cards: due.cards, mistakes: due.mistakes, notes: due.notes },
  };
}

function formatDuration(seconds: number, t: Translate): string {
  if (seconds > 0 && seconds < 60) {
    return `${Math.max(1, Math.round(seconds))}s`;
  }
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return t('weekly_report.minutes', { count: minutes, defaultValue: '{{count}} 分钟' });
  return t('weekly_report.hours', { count: Math.round(minutes / 6) / 10, defaultValue: '{{count}} 小时' });
}

function delta(current: number, previous: number, t: Translate): string {
  if (previous === 0) return current > 0 ? t('weekly_report.delta_new', { defaultValue: '（上周无记录）' }) : '';
  const diff = current - previous;
  if (diff === 0) return t('weekly_report.delta_same', { defaultValue: '（与上周持平）' });
  const pct = Math.round((Math.abs(diff) / previous) * 100);
  return diff > 0
    ? t('weekly_report.delta_up', { pct, defaultValue: '（比上周 +{{pct}}%）' })
    : t('weekly_report.delta_down', { pct, defaultValue: '（比上周 −{{pct}}%）' });
}

const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : 0);

export function weeklyReportTitle(data: WeeklyReportData, t: Translate): string {
  return t('weekly_report.title', {
    start: data.start.slice(5).replace('-', '.'),
    end: data.end.slice(5).replace('-', '.'),
    defaultValue: '学习周报 {{start}}–{{end}}',
  });
}

export function buildWeeklyReportMarkdown(data: WeeklyReportData, t: Translate): string {
  const { thisWeek: w, lastWeek: l } = data;
  const failed = data.unavailable ?? [];
  const activityComplete = !failed.some(source => ['questions', 'reviews', 'focus', 'studyTime'].includes(source));
  const lines: string[] = [];
  const sum = (s: string) => lines.push(s);

  sum(`## ${t('weekly_report.overview', { defaultValue: '概览' })}`);
  sum('');
  if (failed.length) {
    const sources = failed.map(source => t(sourceLabels[source])).join(t('weekly_report.separator', { defaultValue: '、' }));
    sum(`- ${t('weekly_report.partial', { sources, defaultValue: '数据不完整，暂时无法读取{{sources}}。' })}`);
  }
  if (activityComplete) sum(`- ${t('weekly_report.active_days', { count: data.activeDays, defaultValue: '学习天数：{{count}} / 7' })}`);
  if (!failed.includes('questions')) sum(`- ${t('weekly_report.questions', { count: w.questions, rate: pct(w.correct, w.questions), defaultValue: '做题：{{count}} 道，答对过的占 {{rate}}%（同题每天只计一次）' })}${delta(w.questions, l.questions, t)}`);
  if (!failed.includes('reviews')) sum(`- ${t('weekly_report.cards', { count: w.cardReviews, again: w.cardAgain, defaultValue: '卡片复习：{{count}} 次，其中忘记 {{again}} 次' })}${delta(w.cardReviews, l.cardReviews, t)}`);
  // 不开番茄的人番茄专注恒为 0：在场计时单列，两种口径都给
  if (!failed.includes('studyTime') && (w.studySeconds > 0 || l.studySeconds > 0)) {
    sum(`- ${t('weekly_report.study_time', { duration: formatDuration(w.studySeconds, t), defaultValue: '学习时长：{{duration}}（应用在前台且在操作的时间）' })}${delta(w.studySeconds, l.studySeconds, t)}`);
  }
  if (!failed.includes('focus')) sum(`- ${t('weekly_report.focus', { duration: formatDuration(w.focusSeconds, t), count: w.pomodoros, defaultValue: '番茄专注：{{duration}}（完成 {{count}} 个番茄）' })}${delta(w.focusSeconds, l.focusSeconds, t)}`);
  sum('');

  sum(`## ${t('weekly_report.weak_title', { defaultValue: '薄弱知识点' })}`);
  sum('');
  if (failed.includes('mastery')) {
    sum(t('weekly_report.unavailable', { defaultValue: '数据暂时不可用' }));
  } else if (data.weakest.length === 0) {
    sum(t('weekly_report.weak_none', { defaultValue: '暂无足够的作答记录来判断薄弱点。' }));
  } else {
    for (const item of data.weakest) {
      sum(`- ${item.concept}：${t('weekly_report.mastery', { score: Math.round(item.score * 100), defaultValue: '掌握度 {{score}}%' })}`);
    }
  }
  sum('');

  sum(`## ${t('weekly_report.next_title', { defaultValue: '接下来' })}`);
  sum('');
  const count = (key: LearningSource) => failed.includes(key) ? '—' : data.due[key];
  sum(`- ${t('weekly_report.due', { cards: count('cards'), mistakes: count('mistakes'), notes: count('notes'), defaultValue: '当前可练闪卡 {{cards}} 张（含可提前复习的卡和限额内的新卡），待复习题目 {{mistakes}} 道、笔记 {{notes}} 篇' })}`);
  if (activityComplete && data.activeDays < 4) {
    sum(`- ${t('weekly_report.tip_consistency', { defaultValue: '本周学习天数偏少，试着每天固定一小段时间，哪怕只复习到期卡片。' })}`);
  }
  if (!failed.includes('questions') && w.questions >= 10 && pct(w.correct, w.questions) < 60) {
    sum(`- ${t('weekly_report.tip_accuracy', { defaultValue: '正确率偏低，建议先回看错题解析，再做同类题巩固。' })}`);
  }
  if (!failed.includes('reviews') && w.cardReviews >= 20 && pct(w.cardAgain, w.cardReviews) > 30) {
    sum(`- ${t('weekly_report.tip_forgetting', { defaultValue: '卡片忘记比例偏高，可以减少每日新卡、优先消化到期复习。' })}`);
  }
  return lines.join('\n');
}
