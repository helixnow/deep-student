/**
 * 跨题目集的「到期错题复习」：首页 / 待办 / 学习桌面里点「错题复习 N」直接开始复习，
 * 不必先去资源库逐个题目集找「更多 › 复习计划」。
 *
 * 复用 FSRS 错题复习会话（reviewPlanStore + ReviewSession）；会话 examId 用固定键标记为跨题目集，
 * 各题目集窗口里的复习面板据此识别「不是本题目集的会话」而不去接管。
 */
import { invoke } from '@tauri-apps/api/core';
import type { DueReviewsResult, ReviewItemWithQuestion, ReviewPlan, ReviewSessionQuestion } from '@/stores/reviewPlanStore';

export const DUE_MISTAKES_SESSION_KEY = '__due_mistakes__';

const QUESTION_FETCH_BATCH = 8;

let open = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of Array.from(listeners)) fn();
}

export function isDueMistakesReviewOpen(): boolean {
  return open;
}

export function subscribeDueMistakesReview(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function openDueMistakesReview(): void {
  if (open) return;
  open = true;
  notify();
}

export function closeDueMistakesReview(): void {
  if (!open) return;
  open = false;
  notify();
}

export interface DueMistakeItems {
  items: ReviewItemWithQuestion[];
  /** 无法配对的题目总数，包括已删除和读取失败。 */
  missing: number;
  failed?: number;
}

/** 今天到期（含逾期）的全部错题复习计划，按后端顺序配上题目内容。 */
export async function loadDueMistakeItems(signal?: AbortSignal): Promise<DueMistakeItems> {
  const plans: ReviewPlan[] = [];
  const seen = new Set<string>();
  let page = await invoke<DueReviewsResult>('review_plan_get_due', { examId: null, untilDate: null });
  for (let offset = 0; ; ) {
    signal?.throwIfAborted();
    if (!Array.isArray(page?.plans)) throw new Error('Missing review plans');
    const previousSize = plans.length;
    for (const plan of page.plans) {
      if (!plan?.id || !plan.question_id) throw new Error('Invalid review plan');
      if (seen.has(plan.id)) continue;
      seen.add(plan.id);
      plans.push(plan);
    }
    if (!page.has_more) break;
    if (plans.length === previousSize) throw new Error('Review plan pagination stalled');
    offset += page.plans.length;
    page = await invoke<DueReviewsResult>('review_plan_get_due_with_filter', { filter: { limit: 500, offset } });
  }
  const items: ReviewItemWithQuestion[] = [];
  let failed = 0;
  for (let start = 0; start < plans.length; start += QUESTION_FETCH_BATCH) {
    const batch = plans.slice(start, start + QUESTION_FETCH_BATCH);
    const questions = await Promise.allSettled(
      batch.map((plan) =>
        invoke<ReviewSessionQuestion | null>('qbank_get_question', { questionId: plan.question_id }),
      ),
    );
    signal?.throwIfAborted();
    questions.forEach((result, offset) => {
      if (result.status === 'rejected') failed++;
      else if (result.value !== null) {
        if (result.value?.id && typeof result.value.content === 'string') {
          items.push({ plan: batch[offset], question: result.value });
        } else failed++;
      }
    });
  }
  if (failed && !items.length) throw new Error('Unable to read due questions');
  return { items, missing: plans.length - items.length, ...(failed ? { failed } : {}) };
}
