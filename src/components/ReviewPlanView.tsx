/**
 * 复习计划主视图
 *
 * 简洁风格 UI（与题目集管理页 QuestionBankManageView 同一设计语言），包含：
 * - 今日复习卡片：醒目但不焦虑的到期数量呈现 + 开始复习引导
 * - 复习队列列表：显示待复习题目，按到期时间排序
 * - 复习进度条
 * - 空状态：今日无复习时的纯 CSS 完成态插画
 *
 * 2026-01 新增；2026-07 复习体验改造；2026-07 美术对齐管理页
 */

import React, { useEffect, useState, useCallback, useMemo } from 'react';
import { onLearningSync } from '@/events/learningSync';
import { useReviewDeadline } from '@/hooks/useReviewDeadline';
import { cn } from '@/lib/utils';
import { DsButton } from '@/components/ui/DsButton';
import { Progress } from '@/components/ui/shad/Progress';
import { Skeleton } from '@/components/ui/shad/Skeleton';
import { CustomScrollArea } from './custom-scroll-area';
import {
  Play,
  Clock,
  CheckCircle,
  Calendar,
  Target,
  TrendUp as TrendingUp,
  CaretRight as CaretRight,
  Fire as Flame,
  Trophy as Award,
  ArrowsClockwise as ArrowClockwise,
  WarningCircle,
  Info,
  Pause,
  ListPlus,
} from '@phosphor-icons/react';
import { getReviewQuestionTypeMeta } from '@/components/review/reviewQuestionTypeMeta';
import { ReviewStatTile } from '@/components/review/ReviewStatTile';
import { useTranslation } from 'react-i18next';
import {
  useReviewPlanStore,
  useReviewViewStore,
  type ReviewSessionQuestion,
  type ReviewPlan,
  type ReviewItemWithQuestion,
} from '@/stores/reviewPlanStore';
import { useShallow } from 'zustand/react/shallow';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { registerDomainListener } from '@/features/workbench/agent/domainEvents';
import { CardMathText } from '@/features/flashcards/cardMathPreview';
import { getErrorMessage } from '@/utils/errorUtils';

const MATH_TOKEN_RE = /\$\$[\s\S]+?\$\$|\$[^$\n]+?\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)/g;

/** 安全截断预览文本：绝不从 $...$ / $$...$$ / \(...\) / \[...\] 公式内部劈开 */
export function truncatePreservingMath(raw: string, maxChars = 120): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;

  let result = '';
  let lastIndex = 0;
  MATH_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null = MATH_TOKEN_RE.exec(collapsed);

  while (match !== null) {
    const plainBefore = collapsed.slice(lastIndex, match.index);
    if (plainBefore) {
      const remaining = maxChars - result.length;
      if (plainBefore.length >= remaining) {
        result += plainBefore.slice(0, Math.max(0, remaining)).trimEnd();
        return `${result}…`;
      }
      result += plainBefore;
    }

    const formula = match[0];
    // 尽量保留完整公式，绝不劈开定界符；若开篇即超长公式也完整保留首条
    if (result.length + formula.length > maxChars && result.length > 0) {
      return `${result.trimEnd()}…`;
    }
    result += formula;
    lastIndex = match.index + formula.length;
    if (result.length >= maxChars) {
      return lastIndex < collapsed.length ? `${result.trimEnd()}…` : result;
    }
    match = MATH_TOKEN_RE.exec(collapsed);
  }

  const tail = collapsed.slice(lastIndex);
  if (tail) {
    const remaining = maxChars - result.length;
    if (tail.length > remaining) {
      result += tail.slice(0, Math.max(0, remaining)).trimEnd();
      return `${result}…`;
    }
    result += tail;
  }
  return result;
}

// ============================================================================
// 类型定义
// ============================================================================

// ★ P1 修复：改用本地日期。之前 toISOString()（UTC）在 UTC+8 本地 00:00-08:00
// 会得到前一天，导致"今日到期/已逾期"判断整天级错位。
const formatLocalDate = (d: Date): string => {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
};

/** 列表进入 stagger：延迟随索引递增，封顶避免长列表尾部等待过久（与管理页同节奏） */
const staggerStyle = (index: number): React.CSSProperties => ({
  animationDelay: `${Math.min(index, 16) * 20}ms`,
});

interface ReviewPlanViewProps {
  examId?: string;
  questionMap: ReadonlyMap<string, ReviewSessionQuestion>;
  className?: string;
  onStartReview?: (items: ReviewItemWithQuestion[]) => void;
  onViewCalendar?: () => void;
  onReviewItemClick?: (item: ReviewItemWithQuestion) => void;
}

// ============================================================================
// 复习队列项组件
// ============================================================================

interface ReviewQueueItemProps {
  plan: ReviewPlan;
  question?: ReviewSessionQuestion;
  isOverdue: boolean;
  /** 逾期天数（isOverdue 时 > 0），用于"逾期 N 天"高亮标签 */
  overdueDays?: number;
  onClick?: () => void;
  /** 暂停该计划（可选；提供时行尾显示暂停按钮） */
  onSuspend?: () => void;
  suspendDisabled?: boolean;
  /** 恢复已暂停计划（可选；提供时行尾显示恢复复习按钮） */
  onResume?: () => void;
  resumeDisabled?: boolean;
  /** 列表入场 stagger 索引 */
  index?: number;
}

const ReviewQueueItem: React.FC<ReviewQueueItemProps> = ({
  plan,
  question,
  isOverdue,
  overdueDays = 0,
  onClick,
  onSuspend,
  suspendDisabled,
  onResume,
  resumeDisabled,
  index = 0,
}) => {
  const { t } = useTranslation(['review']);
  const typeMeta = getReviewQuestionTypeMeta(question?.question_type);
  const TypeIcon = typeMeta.Icon;

  const statusTone = useMemo(() => {
    if (plan.status === 'suspended') return { text: 'text-muted-foreground', bar: 'bg-muted-foreground/50' };
    if (isOverdue) return { text: 'text-destructive', bar: 'bg-destructive' };
    if (plan.is_difficult) return { text: 'text-warning', bar: 'bg-warning' };
    switch (plan.status) {
      case 'new':
        return { text: 'text-primary', bar: 'bg-primary' };
      case 'learning':
        return { text: 'text-warning', bar: 'bg-warning' };
      case 'reviewing':
        return { text: 'text-success', bar: 'bg-success' };
      case 'graduated':
      default:
        return { text: 'text-muted-foreground', bar: 'bg-muted-foreground/50' };
    }
  }, [plan.status, plan.is_difficult, isOverdue]);

  const statusLabel = useMemo(() => {
    if (plan.status === 'suspended') return t('review:status.suspended');
    if (isOverdue) return t('review:status.overdue');
    if (plan.is_difficult) return t('review:status.difficult');
    switch (plan.status) {
      case 'new':
        return t('review:status.new');
      case 'learning':
        return t('review:status.learning');
      case 'reviewing':
        return t('review:status.reviewing');
      case 'graduated':
        return t('review:status.graduated');
      default:
        return plan.status;
    }
  }, [plan.status, plan.is_difficult, isOverdue, t]);

  return (
    <div
      style={staggerStyle(index)}
      className={cn(
        'ui-rise-in group flex w-full items-center gap-1 rounded-md border-b border-border/35',
        'transition-[background-color,border-color] duration-150 ease-standard motion-reduce:transition-none',
        isOverdue
          ? 'bg-destructive/[0.04] hover:bg-destructive/[0.08]'
          : 'hover:bg-[var(--interactive-hover)]'
      )}
    >
      <button
        type="button"
        onClick={onClick}
        disabled={!onClick}
        className={cn(
          'flex min-w-0 flex-1 items-center gap-3 rounded-md px-2.5 py-2 text-left',
          'cursor-pointer disabled:cursor-default',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
        )}
      >
        {/* 6px 状态语义圆点 */}
        <div className={cn('h-1.5 w-1.5 flex-shrink-0 rounded-full', statusTone.bar)} />

        {/* 题目信息 */}
        <div className="min-w-0 flex-1">
          <p className="line-clamp-1 text-sm leading-snug text-foreground">
            {question?.content ? (
              <CardMathText text={truncatePreservingMath(question.content, 120)} inline />
            ) : (
              t('review:unknownQuestion')
            )}
          </p>
          <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs">
            <span className={cn('font-medium', statusTone.text)}>{statusLabel}</span>
            {question && (
              <span className="inline-flex items-center gap-1 text-muted-foreground">
                <TypeIcon size={12} className="opacity-70" />
                {t(typeMeta.labelKey)}
              </span>
            )}
            {/* 逾期高亮：显示逾期天数 */}
            {isOverdue && overdueDays > 0 && (
              <span className="font-mono font-medium tabular-nums text-destructive">
                {t('review:queue.overdueDays', { count: overdueDays })}
              </span>
            )}
            <span className="font-mono tabular-nums text-muted-foreground/80">
              {t('review:interval')}: {plan.interval_days}
              {t('review:days')}
            </span>
            {plan.total_reviews > 0 && (
              <span className="hidden font-mono tabular-nums text-muted-foreground/80 sm:inline">
                {t('review:stats.accuracy')}:{' '}
                {Math.round((plan.total_reviews > 0 ? plan.total_correct / plan.total_reviews : 0) * 100)}%
              </span>
            )}
          </div>
        </div>

        {/* 箭头（可点击复习时显示） */}
        {onClick && (
          <CaretRight
            size={14}
            className="flex-shrink-0 text-muted-foreground/50 transition-[color,transform] duration-200 ease-standard group-hover:translate-x-0.5 group-hover:text-foreground motion-reduce:transition-none"
          />
        )}
      </button>

      {/* 暂停计划（内联操作，暂停可随时恢复，无需二次确认） */}
      {onSuspend && (
        <DsButton
          variant="ghost"
          iconOnly
          size="sm"
          onClick={onSuspend}
          disabled={suspendDisabled}
          aria-label={t('review:actions.suspend')}
          title={t('review:actions.suspend')}
          className="mr-1.5 h-9 w-9 shrink-0 text-muted-foreground opacity-60 hover:bg-[var(--interactive-hover)] hover:text-foreground hover:opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100 [@media(pointer:coarse)]:opacity-60 [@media(pointer:coarse)]:!min-h-11 [@media(pointer:coarse)]:!min-w-11"
        >
          <Pause size={14} />
        </DsButton>
      )}

      {/* 恢复已暂停计划 */}
      {onResume && (
        <DsButton
          variant="outline"
          size="sm"
          onClick={onResume}
          disabled={resumeDisabled}
          className="mr-1.5 shrink-0 gap-1 text-xs"
        >
          <Play size={12} weight="fill" />
          {t('review:actions.resume')}
        </DsButton>
      )}
    </div>
  );
};

// ============================================================================
// 完成态空状态（纯 CSS / 图标插画，不引图片资源）
// ============================================================================

const AllDoneState: React.FC<{
  masteredCount: number;
}> = ({ masteredCount }) => {
  const { t } = useTranslation(['review']);

  return (
    <div className="ui-rise-in flex flex-col items-center justify-center rounded-lg border border-border/50 bg-muted/10 px-6 py-14 text-center">
      <CheckCircle size={28} className="mb-3 text-success/80" aria-hidden="true" />

      <h3 className="mb-1.5 text-base font-semibold text-foreground">
        {t('review:empty.title')}
      </h3>
      <p className="max-w-sm text-sm text-muted-foreground">
        {t('review:empty.description')}
      </p>

      {masteredCount > 0 && (
        <div className="mt-4 flex items-center justify-center">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-success/20 bg-success/10 px-3 py-1 text-xs font-medium text-success">
            <Award size={13} weight="fill" />
            {t('review:empty.masteredChip', { count: masteredCount })}
          </span>
        </div>
      )}
    </div>
  );
};

// ============================================================================
// 主组件
// ============================================================================

export const ReviewPlanView: React.FC<ReviewPlanViewProps> = ({
  examId,
  questionMap,
  className,
  onStartReview,
  onViewCalendar,
  onReviewItemClick,
}) => {
  const { t } = useTranslation(['review', 'common']);

  const { startSession, session } = useReviewPlanStore(
    useShallow(state => ({ startSession: state.startSession, session: state.session }))
  );
  const {
    dueReviews: rawDueReviews,
    allPlans: rawAllPlans = [],
    stats: rawStats,
    isLoading,
    error,
    isProcessing,
    loadDueReviews,
    loadAllPlans,
    loadStats,
    refreshStats,
    suspendPlan,
    resumePlan,
    createPlansForExam,
  } = useReviewViewStore(examId);

  const dueReviews = useMemo(
    () => (examId ? rawDueReviews.filter((p) => p.exam_id === examId) : rawDueReviews),
    [rawDueReviews, examId]
  );

  const suspendedPlans = useMemo(
    () => rawAllPlans.filter((p) => p.status === 'suspended' && (!examId || p.exam_id === examId)),
    [rawAllPlans, examId]
  );

  const stats =
    examId && rawStats?.exam_id && rawStats.exam_id !== examId ? null : rawStats;
  const [queueFilter, setQueueFilter] = useState<'due' | 'suspended'>('due');
  const [allPlansLoaded, setAllPlansLoaded] = useState(false);
  const suspendedCount = queueFilter === 'suspended' && allPlansLoaded
    ? suspendedPlans.length
    : (stats?.suspended_count ?? suspendedPlans.length);
  useEffect(() => {
    setQueueFilter('due');
    setAllPlansLoaded(false);
  }, [examId]);

  // ★ 多窗口隔离：另一题目集的复习会话进行中，在此开始复习会替换并结束该会话，
  // 用内联提示告知（不阻断操作：已提交的评分已持久化，仅丢失其本地队列进度）。
  const otherExamSessionActive =
    !!examId &&
    session.isActive &&
    !!session.examId &&
    session.examId !== examId &&
    session.currentIndex < session.queue.length;

  const loadPlan = useCallback(() => {
    void loadDueReviews(examId);
    void loadStats(examId);
  }, [examId, loadDueReviews, loadStats]);
  useEffect(loadPlan, [loadPlan]);
  useReviewDeadline(stats, loadPlan);

  const refreshPlan = useCallback(() => {
    void Promise.all([
      loadDueReviews(examId, undefined, { refresh: true }),
      refreshStats(examId),
    ]);
  }, [examId, loadDueReviews, refreshStats]);
  useEffect(() => registerDomainListener('review://changed', refreshPlan), [refreshPlan]);
  useEffect(() => onLearningSync(refreshPlan), [refreshPlan]);

  useEffect(() => {
    if (queueFilter !== 'suspended' || !examId || !loadAllPlans) return;
    let active = true;
    const reloadSuspended = () => {
      setAllPlansLoaded(false);
      void Promise.resolve(loadAllPlans(examId)).then(() => {
        if (active) setAllPlansLoaded(true);
      });
    };
    reloadSuspended();
    const offReview = registerDomainListener('review://changed', reloadSuspended);
    const offSync = onLearningSync(reloadSuspended);
    return () => {
      active = false;
      offReview();
      offSync();
    };
  }, [queueFilter, examId, loadAllPlans]);

  useEffect(() => {
    if (queueFilter === 'suspended' && allPlansLoaded && !isLoading && !error && suspendedCount === 0) {
      setQueueFilter('due');
    }
  }, [queueFilter, allPlansLoaded, isLoading, error, suspendedCount]);

  const handleRetryLoad = useCallback(() => {
    if (queueFilter === 'suspended' && examId && loadAllPlans) {
      setAllPlansLoaded(false);
    }
    loadPlan();
    if (queueFilter === 'suspended' && examId && loadAllPlans) {
      void Promise.resolve(loadAllPlans(examId)).then(() => {
        setAllPlansLoaded(true);
      });
    }
  }, [loadPlan, queueFilter, examId, loadAllPlans]);

  // 计算统计数据
  const today = formatLocalDate(new Date());

  const overdueCount = useMemo(
    () => dueReviews.filter((p) => p.next_review_date < today).length,
    [dueReviews, today]
  );

  const todayCount = useMemo(
    () => dueReviews.filter((p) => p.next_review_date === today).length,
    [dueReviews, today]
  );

  const difficultCount = useMemo(
    () => dueReviews.filter((p) => p.is_difficult).length,
    [dueReviews]
  );

  // 计算进度
  const progressPercent = useMemo(() => {
    if (!stats || stats.total_plans === 0) return 0;
    return Math.round((stats.graduated_count / stats.total_plans) * 100);
  }, [stats]);

  const createReviewItem = useCallback((plan: ReviewPlan): ReviewItemWithQuestion | null => {
    const question = questionMap.get(plan.question_id);
    if (!question) return null;
    return { plan, question };
  }, [questionMap]);

  // 题目尚未载入或已被移除时，按可进入本次复习的队列估时。
  const reviewItems = useMemo(
    () => dueReviews.map(createReviewItem).filter((item): item is ReviewItemWithQuestion => item !== null),
    [dueReviews, createReviewItem],
  );
  const estimatedMinutes = Math.ceil(reviewItems.length * 0.5);

  const handleStartReview = useCallback(() => {
    if (reviewItems.length === 0) {
      showGlobalNotification(
        'warning',
        t('review:queue.questionUnavailable'),
      );
      return;
    }

    if (onStartReview) {
      onStartReview(reviewItems);
    } else {
      startSession(reviewItems, examId);
    }
  }, [reviewItems, examId, onStartReview, startSession, t]);

  // 暂停单个计划（暂停可随时恢复，直接执行 + 通知，无需确认）
  const handleSuspendPlan = useCallback(async (planId: string) => {
    try {
      await suspendPlan(planId);
      showGlobalNotification('success', t('review:toast.suspendSuccess'));
    } catch (err: unknown) {
      showGlobalNotification(
        'error',
        getErrorMessage(err),
      );
    }
  }, [suspendPlan, t]);

  // 恢复已暂停计划
  const handleResumePlan = useCallback(async (planId: string) => {
    if (!resumePlan) return;
    try {
      await resumePlan(planId);
      showGlobalNotification('success', t('review:toast.resumeSuccess'));
    } catch (err: unknown) {
      showGlobalNotification('error', getErrorMessage(err));
    }
  }, [resumePlan, t]);

  // 一键为本题目集创建复习计划（无计划时的内联引导入口）
  const [isCreatingPlans, setIsCreatingPlans] = useState(false);
  const handleCreatePlansForExam = useCallback(async () => {
    if (!examId || isCreatingPlans) return;
    setIsCreatingPlans(true);
    try {
      const result = await createPlansForExam(examId);
      showGlobalNotification(
        'success',
        t('review:toast.createSuccess', { count: result.created }),
      );
      await loadDueReviews(examId, undefined, { refresh: true });
    } catch (err: unknown) {
      showGlobalNotification(
        'error',
        `${t('review:toast.createFailed')}: ${getErrorMessage(err)}`,
      );
    } finally {
      setIsCreatingPlans(false);
    }
  }, [examId, isCreatingPlans, createPlansForExam, loadDueReviews, t]);

  // 逾期天数（本地日界，用于队列行"逾期 N 天"标签）
  const overdueDaysOf = useCallback((plan: ReviewPlan): number => {
    if (plan.next_review_date >= today) return 0;
    const [y1, m1, d1] = plan.next_review_date.split('-').map(Number);
    const [y2, m2, d2] = today.split('-').map(Number);
    const due = new Date(y1, (m1 || 1) - 1, d1 || 1).getTime();
    const now = new Date(y2, (m2 || 1) - 1, d2 || 1).getTime();
    return Math.max(0, Math.round((now - due) / 86400000));
  }, [today]);

  const handleReviewItemClick = useCallback((plan: ReviewPlan) => {
    const item = createReviewItem(plan);
    if (!item) {
      showGlobalNotification(
        'warning',
        t('review:queue.questionUnavailable'),
      );
      return;
    }
    if (onReviewItemClick) {
      onReviewItemClick(item);
    } else {
      startSession([item], examId);
    }
  }, [createReviewItem, examId, onReviewItemClick, startSession, t]);

  // 加载状态：骨架模拟真实布局（统计卡 / 今日卡 / 队列行），避免整屏转圈闪切
  if (error) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 p-4 text-sm">
        {t('review:loadFailed')}
        <DsButton size="sm" variant="outline" onClick={handleRetryLoad}>{t('common:retry')}</DsButton>
      </div>
    );
  }
  if (!stats || (isLoading && dueReviews.length === 0 && queueFilter !== 'suspended')) {
    return (
      <div className={cn('space-y-5 p-4', className)} role="status" aria-busy>
        <div className="flex items-center justify-between">
          <div className="space-y-1.5">
            <Skeleton className="h-5 w-28" />
            <Skeleton className="h-3.5 w-44" />
          </div>
          <Skeleton className="h-8 w-24 rounded-md" />
        </div>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          {[...Array(4)].map((_, i) => (
            <Skeleton key={i} className="h-[86px] rounded-lg" />
          ))}
        </div>
        <Skeleton className="h-32 rounded-lg" />
        <div className="space-y-2">
          {[...Array(3)].map((_, i) => (
            <Skeleton key={i} className="h-[68px] rounded-lg" />
          ))}
        </div>
      </div>
    );
  }

  const hasDue = dueReviews.length > 0;

  return (
    <div className={cn('space-y-3 p-4', className)}>
      {/* 头部标题 + 内联动作 */}
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-foreground">
            {t('review:title')}
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t('review:subtitle')}
          </p>
        </div>
        {onViewCalendar && (
          <div className="flex shrink-0 items-center gap-1">
            <DsButton
              variant="ghost"
              size="sm"
              onClick={onViewCalendar}
              className="gap-1.5 text-xs text-muted-foreground hover:bg-[var(--interactive-hover)] hover:text-foreground"
            >
              <Calendar size={14} />
              {t('review:calendar.title')}
            </DsButton>
          </div>
        )}
      </div>

      {/* 紧凑微指标条 */}
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
        <ReviewStatTile
          className="ui-rise-in"
          style={staggerStyle(0)}
          icon={<Clock size={14} />}
          label={t('review:stats.dueToday')}
          value={todayCount}
          description={
            overdueCount > 0
              ? t('review:stats.overdueHint', {
                  count: overdueCount,
                })
              : undefined
          }
          color={overdueCount > 0 ? 'text-destructive' : 'text-primary'}
        />
        <ReviewStatTile
          className="ui-rise-in"
          style={staggerStyle(1)}
          icon={<Flame size={14} />}
          label={t('review:stats.totalDue')}
          value={dueReviews.length}
          description={
            difficultCount > 0
              ? t('review:stats.difficultHint', {
                  count: difficultCount,
                })
              : undefined
          }
          color="text-warning"
        />
        <ReviewStatTile
          className="ui-rise-in"
          style={staggerStyle(2)}
          icon={<Award size={14} />}
          label={t('review:stats.mastered')}
          value={stats?.graduated_count || 0}
          description={`${progressPercent}% ${t('review:stats.ofTotal')}`}
          color="text-success"
        />
        <ReviewStatTile
          className="ui-rise-in"
          style={staggerStyle(3)}
          icon={<TrendingUp size={14} />}
          label={t('review:stats.accuracy')}
          value={`${Math.round((stats?.avg_correct_rate || 0) * 100)}%`}
          description={`${stats?.total_reviews || 0} ${t(
            'review:stats.totalReviews'
          )}`}
          color="text-primary"
        />
      </div>

      {/* 今日复习主操作条（扁平减层，去除多余图标盒与背景光晕） */}
      <div
        className={cn(
          'ui-rise-in rounded-lg border px-3.5 py-3',
          hasDue
            ? 'border-primary/20 bg-primary/[0.04]'
            : 'border-border/35 bg-muted/15'
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            {hasDue ? (
              <Target size={18} className="shrink-0 text-primary" />
            ) : (
              <CheckCircle size={18} weight="fill" className="shrink-0 text-success" />
            )}
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <h3 className="text-sm font-semibold text-foreground">
                {t('review:todayReview.title')}
              </h3>
              {hasDue ? (
                <p className="text-xs text-muted-foreground">
                  <span className="mr-1 font-mono text-lg font-semibold tabular-nums text-primary">
                    {dueReviews.length}
                  </span>
                  {t('review:todayReview.itemsUnit')}
                  {reviewItems.length !== dueReviews.length && (
                    <span className="ml-1.5 tabular-nums">
                      {t('review:todayReview.available', { count: reviewItems.length })}
                    </span>
                  )}
                  {estimatedMinutes > 0 && (
                    <>
                      <span className="mx-1.5 text-border">·</span>
                      <span className="font-mono tabular-nums">
                        {t('review:todayReview.estimatedTime', { count: estimatedMinutes })}
                      </span>
                    </>
                  )}
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {t('review:todayReview.noDue')}
                </p>
              )}
            </div>
          </div>

          {hasDue && (
            <DsButton
              variant="primary"
              size="sm"
              disabled={isLoading || isProcessing}
              aria-busy={isLoading || isProcessing}
              onClick={handleStartReview}
              className="gap-1.5 px-3.5"
            >
              <Play size={14} weight="fill" />
              {t('review:startReview')}
              <CaretRight size={13} className="opacity-70" />
            </DsButton>
          )}
        </div>

        {/* ★ 多窗口隔离：另一题目集的会话进行中，开始复习会替换它（内联提示，无弹窗） */}
        {otherExamSessionActive && hasDue && (
          <div className="ui-rise-in mt-2.5 flex items-start gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-1.5">
            <WarningCircle size={14} className="mt-0.5 shrink-0 text-warning" />
            <p className="text-xs text-warning">
              {t('review:queue.otherSessionNotice')}
            </p>
          </div>
        )}

        {/* 进度条 + SM-2 状态分布 */}
        {stats && stats.total_plans > 0 && (
          <div className="mt-2.5 space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="text-muted-foreground">
                {t('review:progress.label')}
              </span>
              <span className="font-mono font-medium tabular-nums text-foreground">
                {stats.graduated_count}
                <span className="text-muted-foreground/70"> / {stats.total_plans}</span>
              </span>
            </div>
            <Progress value={progressPercent} className="h-1" />
            <p className="text-xs text-muted-foreground">{t('review:progress.explanation')}</p>
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-2xs text-muted-foreground">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="flex items-center gap-1">
                  {t('review:status.new')}
                  <span className="font-mono tabular-nums text-foreground/80">{stats.new_count}</span>
                </span>
                <span className="flex items-center gap-1">
                  {t('review:status.learning')}
                  <span className="font-mono tabular-nums text-foreground/80">{stats.learning_count}</span>
                </span>
                <span className="flex items-center gap-1">
                  {t('review:status.reviewing')}
                  <span className="font-mono tabular-nums text-foreground/80">{stats.reviewing_count}</span>
                </span>
                {suspendedCount > 0 && (
                  <span className="flex items-center gap-1">
                    {t('review:status.suspended')}
                    <span className="font-mono tabular-nums text-foreground/80">{suspendedCount}</span>
                  </span>
                )}
              </div>
              <span className="flex items-center gap-1">
                {t('review:status.graduated')}
                <span className="font-mono tabular-nums text-foreground/80">{stats.graduated_count}</span>
              </span>
            </div>
          </div>
        )}
      </div>

      {/* 队列视图筛选（有已暂停计划时提供切换入口，形成暂停/恢复闭环） */}
      {(suspendedCount > 0 || queueFilter === 'suspended') && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
          <div role="group" aria-label={t('review:queue.title')} className="inline-flex items-center gap-1 rounded-md border border-border/50 bg-muted/20 p-0.5">
            <DsButton
              variant={queueFilter === 'due' ? 'default' : 'ghost'}
              size="sm"
              aria-pressed={queueFilter === 'due'}
              onClick={() => setQueueFilter('due')}
              className="!h-7 !px-2.5 text-xs"
            >
              {t('review:queue.dueTab', { count: dueReviews.length })}
            </DsButton>
            <DsButton
              variant={queueFilter === 'suspended' ? 'default' : 'ghost'}
              size="sm"
              aria-pressed={queueFilter === 'suspended'}
              onClick={() => setQueueFilter('suspended')}
              className="!h-7 !px-2.5 text-xs"
            >
              {t('review:queue.suspendedTab', { count: suspendedCount })}
            </DsButton>
          </div>
          {queueFilter === 'suspended' && (
            <span className="text-2xs text-muted-foreground/80">
              {t('review:queue.suspendedHint')}
            </span>
          )}
        </div>
      )}

      {/* 已暂停复习计划列表 */}
      {queueFilter === 'suspended' && (
        <div className="space-y-2.5">
          {!allPlansLoaded && isLoading ? (
            <div className="space-y-2" role="status" aria-busy>
              {[...Array(Math.min(Math.max(suspendedCount, 1), 3))].map((_, i) => (
                <Skeleton key={i} className="h-[60px] rounded-lg" />
              ))}
            </div>
          ) : suspendedPlans.length === 0 ? (
            <div className="rounded-lg border border-border/50 bg-muted/10 px-4 py-8 text-center text-xs text-muted-foreground">
              {t('review:queue.suspendedEmpty')}
            </div>
          ) : (
            <CustomScrollArea
              className="max-h-[400px]"
              viewportClassName="space-y-2 pr-1"
              fullHeight={false}
            >
              {suspendedPlans.map((plan, index) => (
                <ReviewQueueItem
                  key={plan.id}
                  plan={plan}
                  question={questionMap.get(plan.question_id)}
                  isOverdue={false}
                  onResume={resumePlan ? () => void handleResumePlan(plan.id) : undefined}
                  resumeDisabled={isProcessing}
                  index={index}
                />
              ))}
            </CustomScrollArea>
          )}
        </div>
      )}

      {/* 复习队列 */}
      {queueFilter === 'due' && hasDue && (
        <div className="space-y-2.5">
          <div className="flex items-center justify-between px-0.5">
            <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {t('review:queue.title')}
            </h3>
            <span className="text-2xs text-muted-foreground/70">
              {t('review:queue.sortedByDue')}
            </span>
          </div>

          <CustomScrollArea
            className="max-h-[400px]"
            viewportClassName="space-y-2 pr-1"
            fullHeight={false}
          >
            {/* 视觉分组：逾期在前（列表本身按到期日排序，逾期天然靠前） */}
            {overdueCount > 0 && (
              <p className="flex items-center gap-1.5 px-1 pt-1 text-xs font-medium text-destructive">
                <WarningCircle size={13} />
                {t('review:queue.overdueGroup', { count: overdueCount })}
              </p>
            )}
            {dueReviews.slice(0, 20).map((plan, index) => {
              const isOverdue = plan.next_review_date < today;
              const prevPlan = index > 0 ? dueReviews[index - 1] : null;
              const isFirstDueToday =
                !isOverdue && (!prevPlan || prevPlan.next_review_date < today);
              return (
                <React.Fragment key={plan.id}>
                  {/* 分组标题：逾期段之后的今日到期段 */}
                  {isFirstDueToday && overdueCount > 0 && (
                    <p className="flex items-center gap-1.5 px-1 pt-2 text-xs font-medium text-muted-foreground">
                      <Clock size={13} />
                      {t('review:queue.todayGroup')}
                    </p>
                  )}
                  <ReviewQueueItem
                    plan={plan}
                    question={questionMap.get(plan.question_id)}
                    isOverdue={isOverdue}
                    overdueDays={overdueDaysOf(plan)}
                    onClick={isLoading || isProcessing ? undefined : () => handleReviewItemClick(plan)}
                    onSuspend={() => void handleSuspendPlan(plan.id)}
                    suspendDisabled={isProcessing}
                    index={index}
                  />
                </React.Fragment>
              );
            })}
            {dueReviews.length > 20 && (
              <div className="py-2 text-center">
                <span className="text-xs text-muted-foreground/70">
                  {t('review:queue.andMore', {
                    count: dueReviews.length - 20,
                  })}
                </span>
              </div>
            )}
          </CustomScrollArea>
        </div>
      )}

      {/* 空状态：无任何计划时显示内联创建引导（而非误导性的"全部完成"），
          否则显示今日无复习的完成态 */}
      {queueFilter === 'due' && !hasDue && !isLoading && (
        examId && stats && stats.total_plans === 0 ? (
          <div className="ui-rise-in flex flex-col items-center gap-3 rounded-lg border border-dashed border-border/60 bg-muted/10 p-8 text-center">
            <ListPlus size={22} className="text-muted-foreground" aria-hidden="true" />
            <div>
              <h3 className="text-sm font-semibold text-foreground">
                {t('review:setup.title')}
              </h3>
              <p className="mt-1 max-w-sm text-xs text-muted-foreground">
                {t('review:setup.description')}
              </p>
            </div>
            <DsButton
              variant="primary"
              size="sm"
              onClick={() => void handleCreatePlansForExam()}
              disabled={isCreatingPlans}
              className="gap-2"
            >
              <ArrowClockwise
                size={14}
                className={cn(isCreatingPlans ? 'animate-spin motion-reduce:animate-none' : 'hidden')}
              />
              {!isCreatingPlans && <Play size={14} weight="fill" />}
              {t('review:setup.createAll')}
            </DsButton>
          </div>
        ) : (
          <AllDoneState
            masteredCount={stats?.graduated_count || 0}
          />
        )
      )}

      {/* 间隔重复原理说明：安静单行脚注，去除蓝底边框盒 */}
      <div className="flex items-center gap-1.5 pt-1 text-xs text-muted-foreground/80">
        <Info size={13} className="shrink-0 text-info/80" />
        <span>
          <span className="font-medium text-foreground/80">{t('review:tips.sm2Title')}</span>{' '}
          {t('review:tips.sm2Desc')}
        </span>
      </div>
    </div>
  );
};

export default ReviewPlanView;
