/**
 * 复习计划 Store
 *
 * 提供复习计划的统一状态管理，支持：
 * - 获取到期复习
 * - 处理复习结果（SM-2 算法）
 * - 复习统计
 * - 复习历史
 *
 * 🆕 2026-01 新增
 */

import { useMemo } from 'react';
import { create } from 'zustand';
import { devtools, subscribeWithSelector } from 'zustand/middleware';
import { invoke } from '@tauri-apps/api/core';
import { dispatchTypedEvent } from '@/events';
import { debugLog } from '../debug-panel/debugMasterSwitch';
import type { QuestionImage, QuestionMaterial } from '@/api/questionBankApi';

/** 与 features/learning-today/todayLearningStore.ts 的 TODAY_LEARNING_REFRESH_EVENT 同名（避免 stores → feature 反向依赖）。 */
const TODAY_LEARNING_REFRESH_EVENT = 'learning-today:refresh';

function dispatchTodayLearningRefresh(): void {
  dispatchTypedEvent(TODAY_LEARNING_REFRESH_EVENT);
}

// ============================================================================
// 类型定义
// ============================================================================

/** 复习计划状态 */
export type ReviewPlanStatus =
  | 'new'
  | 'learning'
  | 'reviewing'
  | 'graduated'
  | 'suspended';

/** 复习计划实体 */
export interface ReviewPlan {
  id: string;
  question_id: string;
  exam_id: string;
  ease_factor: number;
  interval_days: number;
  repetitions: number;
  next_review_date: string;
  last_review_date: string | null;
  status: ReviewPlanStatus;
  total_reviews: number;
  total_correct: number;
  consecutive_failures: number;
  is_difficult: boolean;
  created_at: string;
  updated_at: string;
  /** 四档评分的 FSRS 间隔预演（读取类命令附上；D2 起题目集复习走 FSRS） */
  rating_previews?: ReviewPlanRatingPreviews;
}

export interface ReviewPlanRatingPreview {
  interval_minutes: number;
  next_review_date: string;
}

export interface ReviewPlanRatingPreviews {
  again: ReviewPlanRatingPreview;
  hard: ReviewPlanRatingPreview;
  good: ReviewPlanRatingPreview;
  easy: ReviewPlanRatingPreview;
}

/** 复习历史记录 */
export interface ReviewHistory {
  id: string;
  plan_id: string;
  question_id: string;
  quality: number;
  passed: boolean;
  ease_factor_before: number;
  ease_factor_after: number;
  interval_before: number;
  interval_after: number;
  repetitions_before: number;
  repetitions_after: number;
  reviewed_at: string;
  user_answer: string | null;
  time_spent_seconds: number | null;
}

/** 到期复习筛选参数 */
export interface DueReviewsFilter {
  exam_id?: string;
  until_date?: string;
  status?: ReviewPlanStatus[];
  difficult_only?: boolean;
  limit?: number;
  offset?: number;
}

/** 到期复习列表结果 */
export interface DueReviewsResult {
  plans: ReviewPlan[];
  total: number;
  has_more: boolean;
}

/** 复习统计 */
export interface ReviewStats {
  /** Relative to the host's clock. Older hosts omit this field. */
  next_refresh_in_ms?: number;
  exam_id: string | null;
  total_plans: number;
  new_count: number;
  learning_count: number;
  reviewing_count: number;
  graduated_count: number;
  suspended_count: number;
  due_today: number;
  overdue_count: number;
  difficult_count: number;
  total_reviews: number;
  total_correct: number;
  avg_correct_rate: number;
  avg_ease_factor: number;
  updated_at: string;
}

/** 处理复习结果 */
export interface ProcessReviewResult {
  plan: ReviewPlan;
  /** 本次评分同时更新题目状态时返回，用于本轮重练。 */
  question_updated_at?: string;
  passed: boolean;
  new_interval: number;
  next_review_date: string;
  history: ReviewHistory;
}

/** 批量创建复习计划结果 */
export interface BatchCreateResult {
  created: number;
  skipped: number;
  failed: number;
  plans: ReviewPlan[];
}

/** 复习质量评分 */
export type ReviewQuality = 0 | 1 | 2 | 3 | 4 | 5;

/**
 * 复习卡片渲染所需的题目字段。
 *
 * 是 questionBankStore.Question 的结构子集（snake_case 字段同名同型），
 * 视图层可直接把 store 的 Question 赋给它，无需 as 断言桥接。
 * 注意与 api/questionBankApi.Question（camelCase）不是同一形状，请勿混用。
 */
export interface ReviewSessionQuestion {
  id: string;
  updated_at?: string;
  content: string;
  answer?: string;
  explanation?: string;
  question_type: string;
  difficulty?: string;
  tags: string[];
  /** 选择题选项（题干里不一定写了选项；复习时不显示就只剩题干和一个「B」） */
  options?: Array<{ key: string; content: string }> | null;
  /**
   * 🆕 2026-07 题型扩展：matching/ordering/numeric 等结构化题型的数据
   * （对象或 JSON 字符串）。可选字段，旧数据/旧调用方不受影响。
   */
  structured_data?: unknown;
  /** 题目配图（题干图 / 选项图等） */
  images?: QuestionImage[] | null;
  /** 共享阅读材料 / 共用题干 */
  materials?: QuestionMaterial[] | null;
}

/** 带题目信息的复习项 */
export interface ReviewItemWithQuestion {
  plan: ReviewPlan;
  question?: ReviewSessionQuestion;
}

// ============================================================================
// 复习会话状态
// ============================================================================

export interface ReviewSessionState {
  /** 是否正在进行复习会话 */
  isActive: boolean;
  /** 会话所属题目集，防止切换资源后在另一题目集中恢复错误队列 */
  examId: string | null;
  /** 当前复习队列 */
  queue: ReviewItemWithQuestion[];
  /** 当前复习索引 */
  currentIndex: number;
  /** 本次复习开始时间 */
  startTime: number | null;
  /** 本次题目开始时间 */
  questionStartTime: number | null;
  /** 复习结果记录 */
  results: {
    planId: string;
    quality: ReviewQuality;
    passed: boolean;
    timeSpent: number;
  }[];
  /** 已完成数量 */
  completedCount: number;
  /** 正确数量 */
  correctCount: number;
  /** 本轮内各计划因评 Again 重入队列的次数（防止死循环） */
  requeueCounts: Record<string, number>;
}

// ============================================================================
// 日历热力图数据
// ============================================================================

export interface CalendarHeatmapData {
  date: string;
  count: number;
  passed: number;
  failed: number;
}

// ============================================================================
// Store 状态
// ============================================================================

interface ReviewPlanState {
  // 数据
  dueReviews: ReviewPlan[];
  allPlans: ReviewPlan[];
  stats: ReviewStats | null;
  currentExamId: string | null;

  // 复习会话
  session: ReviewSessionState;

  // 日历数据
  calendarData: CalendarHeatmapData[];
  calendarLoading: boolean;

  // 加载状态
  isLoading: boolean;
  isProcessing: boolean;
  error: string | null;

  // Actions - 数据获取
  setCurrentExam: (examId: string | null) => void;
  loadDueReviews: (examId?: string, untilDate?: string, options?: { refresh: boolean }) => Promise<void>;
  loadDueReviewsWithFilter: (filter: DueReviewsFilter) => Promise<DueReviewsResult>;
  loadStats: (examId?: string) => Promise<void>;
  refreshStats: (examId?: string) => Promise<ReviewStats>;
  loadAllPlans: (examId: string) => Promise<void>;

  // Actions - 复习计划管理
  createPlan: (questionId: string, examId: string) => Promise<ReviewPlan>;
  batchCreatePlans: (questionIds: string[], examId: string) => Promise<BatchCreateResult>;
  createPlansForExam: (examId: string) => Promise<BatchCreateResult>;
  deletePlan: (planId: string) => Promise<void>;
  suspendPlan: (planId: string) => Promise<ReviewPlan>;
  resumePlan: (planId: string) => Promise<ReviewPlan>;
  getOrCreatePlan: (questionId: string, examId: string) => Promise<ReviewPlan>;
  getPlanByQuestion: (questionId: string) => Promise<ReviewPlan | null>;

  // Actions - 复习处理
  processReview: (
    planId: string,
    quality: ReviewQuality,
    userAnswer?: string,
    timeSpentSeconds?: number,
    expectedUpdatedAt?: string,
    expectedQuestionUpdatedAt?: string,
  ) => Promise<ProcessReviewResult>;
  getReviewHistory: (planId: string, limit?: number) => Promise<ReviewHistory[]>;

  // Actions - 复习会话
  startSession: (items: ReviewItemWithQuestion[], examId?: string) => void;
  endSession: () => void;
  submitReview: (quality: ReviewQuality, userAnswer?: string) => Promise<void>;
  reloadCurrentReview: () => Promise<boolean>;
  skipCurrentQuestion: () => void;
  getCurrentItem: () => ReviewItemWithQuestion | null;
  getSessionProgress: () => { current: number; total: number };
  getSessionStats: () => { completed: number; correct: number; accuracy: number };

  // Actions - 日历数据
  loadCalendarData: (startDate: string, endDate: string, examId?: string) => Promise<void>;

  // Selectors
  getDueCount: () => number;
  getOverdueCount: () => number;
  getTodayDueCount: () => number;
}

/** 单轮复习会话中同一题评 Again 最多重排进队次数（防死循环） */
const MAX_AGAIN_REQUEUES = 2;
/** 评 Again 后延后插入的题数间隔 */
const AGAIN_REQUEUE_GAP = 3;

// ★ 本地日期（与视图层 formatLocalDate 一致）。
// toISOString() 是 UTC 日期，UTC+8 用户在本地 00:00-08:00 会得到前一天，
// 导致"今日到期/已逾期"的 selector 与视图判断整天级错位。
const formatLocalDate = (d: Date): string => {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
};

// ============================================================================
// Store 实现
// ============================================================================

// 只在整批读取成功后更新视图，避免把加载中的第一页当成完整的复习队列。
async function readPlanPages(
  fetchPage: (offset: number) => Promise<DueReviewsResult>,
  isCurrent: () => boolean,
): Promise<ReviewPlan[]> {
  const plans: ReviewPlan[] = [];
  while (isCurrent()) {
    const page = await fetchPage(plans.length);
    plans.push(...page.plans);
    if (!page.has_more || !page.plans.length || plans.length >= page.total) break;
  }
  return plans;
}

async function refreshAfterPlanChange(state: ReviewPlanState) {
  const examId = state.currentExamId ?? undefined;
  await Promise.all([
    state.loadDueReviews(examId, undefined, { refresh: true }),
    state.refreshStats(examId),
  ]);
}

async function readReviewItem(item: ReviewItemWithQuestion): Promise<ReviewItemWithQuestion | null> {
  const [plan, question] = await Promise.all([
    invoke<ReviewPlan | null>('review_plan_get', { planId: item.plan.id }),
    invoke<ReviewSessionQuestion | null>('qbank_get_question', { questionId: item.plan.question_id }),
  ]);
  if (!plan || !question || plan.status === 'suspended' ||
    plan.exam_id !== item.plan.exam_id || plan.question_id !== question.id) return null;
  return { plan, question };
}

function createReviewPlanStore(examId?: string) {
  // 版本和并发去重都只在同一个实例内生效，避免保活标签互相取消请求。
  let dueReviewsRequestSeq = 0;
  let allPlansRequestSeq = 0;
  let statsRequestSeq = 0;
  let calendarRequestSeq = 0;
  const inFlightStatsRequests = new Map<string, Promise<void>>();
  const inFlightDueReviewsRequests = new Map<string, Promise<void>>();
  let submitInFlight = false;

  return create<ReviewPlanState>()(devtools(
    subscribeWithSelector((set, get) => ({
      // 初始状态
      dueReviews: [],
      allPlans: [],
      stats: null,
      currentExamId: examId ?? null,
      session: {
        isActive: false,
        examId: null,
        queue: [],
        currentIndex: 0,
        startTime: null,
        questionStartTime: null,
        results: [],
        completedCount: 0,
        correctCount: 0,
        requeueCounts: {},
      },
      calendarData: [],
      calendarLoading: Boolean(examId),
      isLoading: Boolean(examId),
      isProcessing: false,
      error: null,

      // 基本 Setters
      setCurrentExam: (examId) => {
        // 切换考试上下文时，失效旧请求，避免跨考试回写
        dueReviewsRequestSeq += 1;
        allPlansRequestSeq += 1;
        statsRequestSeq += 1;
        calendarRequestSeq += 1;
        inFlightStatsRequests.clear();
        inFlightDueReviewsRequests.clear();
        set({ currentExamId: examId });
      },

      // 数据获取
      loadDueReviews: async (examId, untilDate, options) => {
        const dedupeKey = `${examId || '__all__'}::${untilDate || ''}`;
        const existing = inFlightDueReviewsRequests.get(dedupeKey);
        // 暂停、恢复或后台修改会改变后续页的偏移量，必须从第一页重新读取。
        if (existing && !options?.refresh) return existing;

        const requestId = ++dueReviewsRequestSeq;
        set({ isLoading: true, error: null });

        const task = (async () => {
          try {
            // 普通接口固定取前 500 条，仅筛选接口支持指定偏移。
            const plans = await readPlanPages(
              offset => offset === 0
                ? invoke<DueReviewsResult>('review_plan_get_due', {
                    examId: examId || null,
                    untilDate: untilDate || null,
                  })
                : invoke<DueReviewsResult>('review_plan_get_due_with_filter', {
                    filter: { exam_id: examId || null, until_date: untilDate || null, limit: 500, offset },
                  }),
              () => requestId === dueReviewsRequestSeq,
            );

            if (requestId !== dueReviewsRequestSeq) {
              return;
            }

            set({
              dueReviews: plans,
              isLoading: false,
            });
          } catch (err: unknown) {
            if (requestId !== dueReviewsRequestSeq) {
              return;
            }
            debugLog.error('[ReviewPlanStore] loadDueReviews failed:', err);
            set({ error: String(err), isLoading: false });
          }
        })().finally(() => {
          if (inFlightDueReviewsRequests.get(dedupeKey) === task) {
            inFlightDueReviewsRequests.delete(dedupeKey);
          }
        });
        inFlightDueReviewsRequests.set(dedupeKey, task);
        return task;
      },

      loadDueReviewsWithFilter: async (filter) => {
        const requestId = ++dueReviewsRequestSeq;
        set({ isLoading: true, error: null });

        try {
          const result = await invoke<DueReviewsResult>('review_plan_get_due_with_filter', {
            filter,
          });

          if (requestId !== dueReviewsRequestSeq) {
            return result;
          }

          set({
            dueReviews: result.plans,
            isLoading: false,
          });

          return result;
        } catch (err: unknown) {
          if (requestId !== dueReviewsRequestSeq) {
            throw err;
          }
          debugLog.error('[ReviewPlanStore] loadDueReviewsWithFilter failed:', err);
          set({ error: String(err), isLoading: false });
          throw err;
        }
      },

      loadStats: async (examId) => {
        const dedupeKey = examId || '__all__';
        const existing = inFlightStatsRequests.get(dedupeKey);
        if (existing) return existing;

        // ★ 竞态修复：快速切换题目集时，旧请求的统计不允许回写覆盖新请求
        const requestId = ++statsRequestSeq;
        const task = (async () => {
          try {
            const stats = await invoke<ReviewStats>('review_plan_get_stats', {
              examId: examId || null,
            });
            if (requestId !== statsRequestSeq) return;
            set({ stats });
          } catch (err: unknown) {
            debugLog.error('[ReviewPlanStore] loadStats failed:', err);
            if (requestId === statsRequestSeq) set({ error: String(err) });
          }
        })().finally(() => {
          if (inFlightStatsRequests.get(dedupeKey) === task) {
            inFlightStatsRequests.delete(dedupeKey);
          }
        });
        inFlightStatsRequests.set(dedupeKey, task);
        return task;
      },

      refreshStats: async (examId) => {
        // 🔒 审计修复: 添加 try-catch（原代码是 store 中唯一缺少错误处理的 API 方法）
        const requestId = ++statsRequestSeq;
        inFlightStatsRequests.delete(examId || '__all__');
        try {
          const stats = await invoke<ReviewStats>('review_plan_refresh_stats', {
            examId: examId ?? null,
          });
          if (requestId === statsRequestSeq) {
            set({ stats });
          }
          return stats;
        } catch (err: unknown) {
          debugLog.error('[ReviewPlanStore] refreshStats failed:', err);
          if (requestId === statsRequestSeq) {
            set({ error: String(err) });
          }
          return get().stats;
        }
      },

      loadAllPlans: async (examId) => {
        const requestId = ++allPlansRequestSeq;
        set({ isLoading: true, error: null });

        try {
          const plans = await readPlanPages(
            offset => invoke<DueReviewsResult>('review_plan_list_by_exam', { examId, limit: 1000, offset }),
            () => requestId === allPlansRequestSeq,
          );

          if (requestId !== allPlansRequestSeq) {
            return;
          }

          set({
            allPlans: plans,
            currentExamId: examId,
            isLoading: false,
          });
        } catch (err: unknown) {
          if (requestId !== allPlansRequestSeq) {
            return;
          }
          debugLog.error('[ReviewPlanStore] loadAllPlans failed:', err);
          set({ error: String(err), isLoading: false });
        }
      },

      // 复习计划管理
      createPlan: async (questionId, examId) => {
        set({ isProcessing: true });

        try {
          const plan = await invoke<ReviewPlan>('review_plan_create', {
            questionId,
            examId,
          });

          set((state) => ({
            allPlans: [...state.allPlans, plan],
            isProcessing: false,
          }));
          dispatchTodayLearningRefresh();

          return plan;
        } catch (err: unknown) {
          debugLog.error('[ReviewPlanStore] createPlan failed:', err);
          set({ isProcessing: false });
          throw err;
        }
      },

      batchCreatePlans: async (questionIds, examId) => {
        set({ isProcessing: true });

        try {
          const result = await invoke<BatchCreateResult>('review_plan_batch_create', {
            questionIds,
            examId,
          });

          // 刷新所有计划
          await get().loadAllPlans(examId);

          set({ isProcessing: false });
          dispatchTodayLearningRefresh();
          return result;
        } catch (err: unknown) {
          debugLog.error('[ReviewPlanStore] batchCreatePlans failed:', err);
          set({ isProcessing: false });
          throw err;
        }
      },

      createPlansForExam: async (examId) => {
        set({ isProcessing: true });

        try {
          const result = await invoke<BatchCreateResult>('review_plan_create_for_exam', {
            examId,
          });

          // 并行刷新计划列表与统计，避免串行 IPC 瀑布
          await Promise.all([
            get().loadAllPlans(examId),
            get().refreshStats(examId),
          ]);

          set({ isProcessing: false });
          dispatchTodayLearningRefresh();
          return result;
        } catch (err: unknown) {
          debugLog.error('[ReviewPlanStore] createPlansForExam failed:', err);
          set({ isProcessing: false });
          throw err;
        }
      },

      deletePlan: async (planId) => {
        try {
          await invoke('review_plan_delete', { planId });

          set((state) => ({
            dueReviews: state.dueReviews.filter((p) => p.id !== planId),
            allPlans: state.allPlans.filter((p) => p.id !== planId),
          }));
          dispatchTodayLearningRefresh();
        } catch (err: unknown) {
          debugLog.error('[ReviewPlanStore] deletePlan failed:', err);
          throw err;
        }
      },

      suspendPlan: async (planId) => {
        set({ isProcessing: true });
        try {
          const plan = await invoke<ReviewPlan>('review_plan_suspend', { planId });

          set((state) => ({
            dueReviews: state.dueReviews.filter((p) => p.id !== planId),
            allPlans: state.allPlans.map((p) => (p.id === planId ? plan : p)),
          }));
          dispatchTodayLearningRefresh();
          await refreshAfterPlanChange(get());
          return plan;
        } catch (err: unknown) {
          debugLog.error('[ReviewPlanStore] suspendPlan failed:', err);
          throw err;
        } finally {
          set({ isProcessing: false });
        }
      },

      resumePlan: async (planId) => {
        set({ isProcessing: true });
        try {
          const plan = await invoke<ReviewPlan>('review_plan_resume', { planId });

          set((state) => ({
            allPlans: state.allPlans.map((p) => (p.id === planId ? plan : p)),
          }));

          dispatchTodayLearningRefresh();
          await refreshAfterPlanChange(get());
          return plan;
        } catch (err: unknown) {
          debugLog.error('[ReviewPlanStore] resumePlan failed:', err);
          throw err;
        } finally {
          set({ isProcessing: false });
        }
      },

      getOrCreatePlan: async (questionId, examId) => {
        try {
          const plan = await invoke<ReviewPlan>('review_plan_get_or_create', {
            questionId,
            examId,
          });
          dispatchTodayLearningRefresh();
          return plan;
        } catch (err: unknown) {
          debugLog.error('[ReviewPlanStore] getOrCreatePlan failed:', err);
          throw err;
        }
      },

      getPlanByQuestion: async (questionId) => {
        try {
          const plan = await invoke<ReviewPlan | null>('review_plan_get_by_question', {
            questionId,
          });
          return plan;
        } catch (err: unknown) {
          debugLog.error('[ReviewPlanStore] getPlanByQuestion failed:', err);
          return null;
        }
      },

      // 复习处理
      processReview: async (planId, quality, userAnswer, timeSpentSeconds, expectedUpdatedAt, expectedQuestionUpdatedAt) => {
        set({ isProcessing: true });

        try {
          // 🔒 审计修复: 使用 nullish coalescing(??) 替代 || null
          // 原代码将 timeSpentSeconds=0（瞬间作答）和 userAnswer=""（空答案）错误替换为 null
          const result = await invoke<ProcessReviewResult>('review_plan_process', {
            planId,
            quality,
            userAnswer: userAnswer ?? null,
            timeSpentSeconds: timeSpentSeconds ?? null,
            ...(expectedUpdatedAt != null ? { expectedUpdatedAt } : {}),
            ...(expectedQuestionUpdatedAt != null ? { expectedQuestionUpdatedAt } : {}),
          });

          // 更新本地状态
          set((state) => ({
            dueReviews: state.dueReviews.filter((p) => p.id !== planId),
            allPlans: state.allPlans.map((p) => (p.id === planId ? result.plan : p)),
            isProcessing: false,
          }));
          dispatchTodayLearningRefresh();

          return result;
        } catch (err: unknown) {
          debugLog.error('[ReviewPlanStore] processReview failed:', err);
          set({ isProcessing: false });
          throw err;
        }
      },

      getReviewHistory: async (planId, limit) => {
        try {
          const history = await invoke<ReviewHistory[]>('review_plan_get_history', {
            planId,
            limit: limit || 50,
          });
          return history;
        } catch (err: unknown) {
          debugLog.error('[ReviewPlanStore] getReviewHistory failed:', err);
          return [];
        }
      },

      // 复习会话
      startSession: (items, examId) => {
        // 空队列不进入会话态，避免出现"进行中但无题可复习"的残留状态
        if (items.length === 0) return;
        set({
          session: {
            isActive: true,
            examId: examId ?? items[0]?.plan.exam_id ?? null,
            queue: items,
            currentIndex: 0,
            startTime: Date.now(),
            questionStartTime: Date.now(),
            results: [],
            completedCount: 0,
            correctCount: 0,
            requeueCounts: {},
          },
        });
      },

      endSession: () => {
        set({
          session: {
            isActive: false,
            examId: null,
            queue: [],
            currentIndex: 0,
            startTime: null,
            questionStartTime: null,
            results: [],
            completedCount: 0,
            correctCount: 0,
            requeueCounts: {},
          },
        });
      },

      reloadCurrentReview: async () => {
        const { session } = get();
        const index = session.currentIndex;
        const item = session.queue[index];
        if (!session.isActive || !item || submitInFlight) return false;
        const fresh = await readReviewItem(item);
        const current = get().session;
        if (!fresh || !current.isActive || current.startTime !== session.startTime ||
          current.currentIndex !== index || current.queue[index] !== item) return false;
        const queue = [...current.queue];
        queue[index] = fresh;
        set({ session: { ...current, queue, questionStartTime: Date.now() } });
        return true;
      },

      submitReview: async (quality, userAnswer) => {
        const { session, processReview } = get();
        if (!session.isActive || session.currentIndex >= session.queue.length) return;
        // ★ 竞态修复：评分请求在途时忽略后续提交（键盘 1-4 连击会对同一题重复提交）
        if (submitInFlight) return;

        const currentItem = session.queue[session.currentIndex];
        // 记录会话标识：请求返回时若会话已结束/被替换，不再回写会话进度
        const sessionStartTime = session.startTime;
        const timeSpent = session.questionStartTime
          ? Math.floor((Date.now() - session.questionStartTime) / 1000)
          : 0;

        submitInFlight = true;
        try {
          const result = await processReview(
            currentItem.plan.id,
            quality,
            userAnswer,
            timeSpent,
            currentItem.plan.updated_at,
            currentItem.question?.updated_at,
          );

          // Reuse the committed revisions for both Again and the completion
          // screen's "Review again". Never reuse the pre-rating plan.
          const savedItem: ReviewItemWithQuestion = { ...currentItem, plan: result.plan };
          if (currentItem.question && result.question_updated_at != null) {
            savedItem.question = { ...currentItem.question, updated_at: result.question_updated_at };
          }

          set((state) => {
            // ★ 状态残留修复：请求在途时会话被 endSession/startSession 替换，
            // 不能把上一个会话的结果写进新会话（会污染进度与统计）
            if (
              !state.session.isActive ||
              state.session.startTime !== sessionStartTime ||
              state.session.currentIndex !== session.currentIndex ||
              state.session.queue[session.currentIndex] !== currentItem
            ) {
              return {};
            }
            const newResults = [
              ...state.session.results,
              {
                planId: currentItem.plan.id,
                quality,
                passed: result.passed,
                timeSpent,
              },
            ];

            // 评 Again（quality === 0）时重排到当前队列靠后位置，让本轮真正巩固一次（带防死循环上限）
            const prevRequeues = state.session.requeueCounts?.[currentItem.plan.id] ?? 0;
            const nextQueue = [...state.session.queue];
            nextQueue[session.currentIndex] = savedItem;
            let nextRequeueCounts = state.session.requeueCounts ?? {};
            if (quality === 0 && prevRequeues < MAX_AGAIN_REQUEUES) {
              const insertAt = Math.min(
                state.session.queue.length,
                state.session.currentIndex + 1 + AGAIN_REQUEUE_GAP,
              );
              nextQueue.splice(insertAt, 0, savedItem);
              nextRequeueCounts = {
                ...nextRequeueCounts,
                [currentItem.plan.id]: prevRequeues + 1,
              };
            }

            const newIndex = state.session.currentIndex + 1;
            const isComplete = newIndex >= nextQueue.length;

            return {
              session: {
                ...state.session,
                queue: nextQueue,
                currentIndex: newIndex,
                questionStartTime: isComplete ? null : Date.now(),
                results: newResults,
                completedCount: state.session.completedCount + 1,
                correctCount: result.passed
                  ? state.session.correctCount + 1
                  : state.session.correctCount,
                requeueCounts: nextRequeueCounts,
              },
            };
          });
        } catch (err: unknown) {
          debugLog.error('[ReviewPlanStore] submitReview failed:', err);
          throw err;
        } finally {
          submitInFlight = false;
        }
      },

      skipCurrentQuestion: () => {
        // ★ 状态机边界修复：评分请求在途时忽略跳过。
        // 否则"按 3 评分 → 立刻按 → 跳过"会让索引先行越过在途题，
        // 请求返回后 currentIndex 对不上被判为会话已替换，completedCount 漏计。
        if (submitInFlight) return;
        set((state) => {
          // 无活动会话或已到队尾时为空操作，避免残留状态被误推进
          if (
            !state.session.isActive ||
            state.session.currentIndex >= state.session.queue.length
          ) {
            return {};
          }
          const newIndex = state.session.currentIndex + 1;
          const isComplete = newIndex >= state.session.queue.length;

          return {
            session: {
              ...state.session,
              currentIndex: newIndex,
              questionStartTime: isComplete ? null : Date.now(),
            },
          };
        });
      },

      getCurrentItem: () => {
        const { session } = get();
        if (!session.isActive || session.currentIndex >= session.queue.length) {
          return null;
        }
        return session.queue[session.currentIndex];
      },

      getSessionProgress: () => {
        const { session } = get();
        // ★ 边界修复：会话完成瞬间 currentIndex === queue.length，
        // 未夹取时进度会短暂显示 "11 / 10"
        return {
          current: Math.min(session.currentIndex + 1, session.queue.length),
          total: session.queue.length,
        };
      },

      getSessionStats: () => {
        const { session } = get();
        const accuracy =
          session.completedCount > 0
            ? Math.round((session.correctCount / session.completedCount) * 100)
            : 0;
        return {
          completed: session.completedCount,
          correct: session.correctCount,
          accuracy,
        };
      },

      // 日历数据
      loadCalendarData: async (startDate, endDate, examId) => {
        // ★ 竞态修复：快速翻月/切换题目集时只允许最新请求回写
        const requestId = ++calendarRequestSeq;
        set({ calendarLoading: true, error: null });
        try {
          const data = await invoke<CalendarHeatmapData[]>(
            'review_plan_get_calendar_data',
            {
              startDate: startDate || null,
              endDate: endDate || null,
              examId: examId || null,
              timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            },
          );
          if (requestId !== calendarRequestSeq) return;
          set({ calendarData: data, calendarLoading: false });
        } catch (err: unknown) {
          if (requestId !== calendarRequestSeq) return;
          debugLog.error('[ReviewPlanStore] loadCalendarData failed:', err);
          set({ calendarLoading: false, error: String(err) });
        }
      },

      // Selectors
      getDueCount: () => {
        return get().dueReviews.length;
      },

      getOverdueCount: () => {
        const today = formatLocalDate(new Date());
        return get().dueReviews.filter((p) => p.next_review_date < today).length;
      },

      getTodayDueCount: () => {
        const today = formatLocalDate(new Date());
        return get().dueReviews.filter((p) => p.next_review_date === today).length;
      },
    })),
    { name: 'ReviewPlanStore', enabled: import.meta.env.DEV && !examId }
  ));
}

// 评分与退出保护共享会话；计划页和日历按挂载实例持有读数据，关闭时随视图释放。
export const useReviewPlanStore = createReviewPlanStore();

export function useReviewViewStore(examId?: string) {
  const useViewStore = useMemo(() => createReviewPlanStore(examId), [examId]);
  return useViewStore();
}

// ============================================================================
// Hooks
// ============================================================================

export const useReviewStats = () => useReviewPlanStore((state) => state.stats);
export const useReviewDueCount = () => useReviewPlanStore((state) => state.getDueCount());
export const useReviewSession = () => useReviewPlanStore((state) => state.session);
export const useReviewLoading = () => useReviewPlanStore((state) => state.isLoading);
export const useReviewError = () => useReviewPlanStore((state) => state.error);
