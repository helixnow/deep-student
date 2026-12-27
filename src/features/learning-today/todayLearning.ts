/**
 * 统一「今日学习」：一处汇总可练闪卡和到期的题目、笔记，所有「今日」入口共用同一口径。
 * 此前首页 / 待办卡只算题库复习，工作台 AI 仪表盘只算 FSRS 卡片，数字互相对不上，
 * 笔记的复习日期则只是装饰。
 *
 * - cards：FSRS 可练闪卡（fsrs_get_stats.due），含前瞻窗内的学习步和每日限额内的新卡、复习卡
 * - mistakes：FSRS 题库复习（含整套题的复习计划），统计取 review_plan_get_stats.due_today，包含已到期的分钟级学习步和逾期计划
 * - notes：study_review_date ≤ 今天 的笔记
 */
import { invoke } from '@tauri-apps/api/core';
import { dstu, type DstuNode } from '@/dstu';
import { APP_EVENTS, dispatchAppEvent } from '@/events';
import { learningPropsFromMetadata, localCalendarDate, readNoteLearningProps } from '@/features/notes/noteLearningProps';
import { requestLearningHubQuickAccess } from '@/features/learning-hub/navigation/quickAccessRequest';

export type LearningSource = 'cards' | 'mistakes' | 'notes';

/** false refreshes all sources, true retries failures. Keep 'mistakes' for existing alarm callers. */
export type TodayLearningRefresh = boolean | 'mistakes' | readonly LearningSource[];

export interface TodayLearning {
  /** Affected counts are last known values, or unavailable on first load. */
  failed?: LearningSource[];
  cards: number;
  mistakes: number;
  notes: number;
  dueNotes: Array<{ id: string; name: string; reviewDate: string }>;
  /** 卡片 / 题目复习计划 / 笔记总数；读取失败时缺省（不能据此判断「新用户」） */
  cardsTotal?: number;
  plansTotal?: number;
  /** Browser-local wake-up for the host's next learning step or midnight. */
  planRefreshAt?: number;
  notesTotal?: number;
}

async function countNotesStatus(now: Date): Promise<{
  dueNotes: TodayLearning['dueNotes'];
  notesTotal?: number;
}> {
  const today = localCalendarDate(now);
  const due: TodayLearning['dueNotes'] = [];
  let total = 0;
  const pageSize = 500;
  for (let offset = 0; ; offset += pageSize) {
    const page = await dstu.list('/', { typeFilter: 'note', offset, limit: pageSize });
    if (!page.ok) throw new Error('Unable to read notes');
    total += page.value.length;
    for (const node of page.value as DstuNode[]) {
      const { reviewDate } = readNoteLearningProps(learningPropsFromMetadata(node.metadata));
      if (reviewDate && reviewDate <= today) due.push({ id: node.id, name: node.name, reviewDate });
    }
    if (page.value.length < pageSize) {
      return { dueNotes: due.sort((a, b) => a.reviewDate.localeCompare(b.reviewDate)), notesTotal: total };
    }
  }
}

export async function loadTodayLearning(
  now = new Date(),
  previous?: TodayLearning,
  request: TodayLearningRefresh = false,
): Promise<TodayLearning> {
  const next: TodayLearning = previous ? { ...previous } : { cards: 0, mistakes: 0, notes: 0, dueNotes: [] };
  const sources: readonly LearningSource[] = request === 'mistakes' ? ['mistakes']
    : typeof request !== 'boolean' ? [...new Set(request)]
    : request && previous ? previous.failed ?? [] : ['cards', 'mistakes', 'notes'];
  const results = await Promise.allSettled(sources.map(async (source) => {
    if (source === 'cards') {
      const stats = await invoke<{ due?: number; total?: number }>('fsrs_get_stats');
      if (typeof stats.due !== 'number') throw new Error('Missing card count');
      next.cards = stats.due;
      next.cardsTotal = stats.total;
    } else if (source === 'mistakes') {
      delete next.planRefreshAt;
      const stats = await invoke<{ due_today?: number; total_plans?: number; next_refresh_in_ms?: number }>(
        'review_plan_get_stats', { examId: null },
      );
      if (typeof stats.due_today !== 'number') throw new Error('Missing plan count');
      next.mistakes = stats.due_today;
      next.plansTotal = stats.total_plans;
      const delay = stats.next_refresh_in_ms;
      if (delay && delay > 0 && Number.isFinite(delay)) next.planRefreshAt = Date.now() + delay;
    } else if (source === 'notes') {
      const notes = await countNotesStatus(now);
      next.notes = notes.dueNotes.length;
      next.dueNotes = notes.dueNotes;
      next.notesTotal = notes.notesTotal;
    }
  }));
  const failed = (previous?.failed ?? []).filter(source => !sources.includes(source));
  failed.push(...sources.filter((_, index) => results[index].status === 'rejected'));
  if (failed.length) next.failed = failed;
  else delete next.failed;
  return next;
}

/**
 * 打开「待复习笔记」：学习中心 › 笔记 › 近期复习视图。
 * `openLearningHub` 供工作台传入自己的启动方式（默认走经典壳的视图导航）。
 */
export function openDueNotesReview(openLearningHub?: () => void): void {
  try { localStorage.setItem('learningHub.notesLearningView', 'review'); } catch { /* 偏好写入失败不影响跳转 */ }
  // 学习中心已挂载时视图标签不会重读偏好：显式通知切到「近期复习」
  dispatchAppEvent(APP_EVENTS.LEARNING_HUB_NOTES_LEARNING_VIEW, { view: 'review' });
  // 访达按宿主分桶，改 default 桶在经典壳里不生效：交给挂载着的全屏访达在自己的桶里跳
  requestLearningHubQuickAccess('notes', { dueNotesOnly: true });
  if (openLearningHub) openLearningHub();
  else dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'learning-hub' });
}
