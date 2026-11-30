/**
 * 统一「今日学习」：一处汇总三条复习线的到期量，所有「今日」入口共用同一口径。
 * 此前首页 / 待办卡只算错题复习，工作台 AI 仪表盘只算 FSRS 卡片，数字互相对不上，
 * 笔记的复习日期则只是装饰。
 *
 * - cards：FSRS 到期卡片（fsrs_get_stats.due）
 * - mistakes：FSRS 错题复习（review_plan_get_stats.due_today，包含已到期的分钟级学习步和逾期计划）
 * - notes：study_review_date ≤ 今天 的笔记
 */
import { invoke } from '@tauri-apps/api/core';
import { dstu, type DstuNode } from '@/dstu';
import { APP_EVENTS, dispatchAppEvent } from '@/events';
import { learningPropsFromMetadata, localCalendarDate, readNoteLearningProps } from '@/features/notes/noteLearningProps';
import { requestLearningHubQuickAccess } from '@/features/learning-hub/navigation/quickAccessRequest';

export interface TodayLearning {
  cards: number;
  mistakes: number;
  notes: number;
  dueNotes: Array<{ id: string; name: string; reviewDate: string }>;
  /** 卡片 / 错题复习计划 / 笔记总数；读取失败时缺省（不能据此判断「新用户」） */
  cardsTotal?: number;
  plansTotal?: number;
  notesTotal?: number;
}

async function countNotesStatus(now: Date): Promise<{
  dueNotes: TodayLearning['dueNotes'];
  notesTotal?: number;
}> {
  const today = localCalendarDate(now);
  const due: TodayLearning['dueNotes'] = [];
  let total = 0;
  let listedAnyPage = false;
  for (let offset = 0; offset < 10_000; offset += 500) {
    const page = await dstu.list('/', { typeFilter: 'note', offset, limit: 500 });
    if (!page.ok) break;
    listedAnyPage = true;
    total += page.value.length;
    for (const node of page.value as DstuNode[]) {
      const { reviewDate } = readNoteLearningProps(learningPropsFromMetadata(node.metadata));
      if (reviewDate && reviewDate <= today) due.push({ id: node.id, name: node.name, reviewDate });
    }
    if (page.value.length < 500) break;
  }
  return {
    dueNotes: due.sort((a, b) => a.reviewDate.localeCompare(b.reviewDate)),
    ...(listedAnyPage ? { notesTotal: total } : {}),
  };
}

export async function loadTodayLearning(now = new Date()): Promise<TodayLearning> {
  const [cardStats, planStats, notesStatus] = await Promise.all([
    invoke<{ due?: number; total?: number }>('fsrs_get_stats').catch(() => null),
    invoke<{ due_today?: number; total_plans?: number }>('review_plan_get_stats', { examId: null }).catch(() => null),
    countNotesStatus(now).catch(() => ({ dueNotes: [] as TodayLearning['dueNotes'] })),
  ]);
  return {
    cards: cardStats?.due ?? 0,
    mistakes: planStats?.due_today ?? 0,
    notes: notesStatus.dueNotes.length,
    dueNotes: notesStatus.dueNotes,
    ...(typeof cardStats?.total === 'number' ? { cardsTotal: cardStats.total } : {}),
    ...(typeof planStats?.total_plans === 'number' ? { plansTotal: planStats.total_plans } : {}),
    ...('notesTotal' in notesStatus && typeof notesStatus.notesTotal === 'number'
      ? { notesTotal: notesStatus.notesTotal }
      : {}),
  };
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
  requestLearningHubQuickAccess('notes');
  if (openLearningHub) openLearningHub();
  else dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'learning-hub' });
}
