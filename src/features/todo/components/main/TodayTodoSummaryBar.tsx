/**
 * TodayTodoSummaryBar — 待办「今日」视图紧凑学习汇总与冲刺入口条
 *
 * 设计目标：
 * - 自然学习任务语言（零 FSRS 等工程缩写）
 * - 窄屏上下紧凑双行、宽容器单行左指标右动作：
 *   第一行单行不折行并列展示到期指标（如「闪卡 5 · 题目 1 · 待办 3」），
 *   紧跟 h-9（36px）干练冲刺主按钮，消除三行松散换行与左下角大块死白。
 */
import React, { useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Brain, Cards, ListChecks, Notebook, Play, WarningDiamond } from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { DsButton } from '@/components/ui/DsButton';
import { coarseHitClassFor28, coarseHitClassFor36 } from '@/components/ui/coarseHit';
import { SprintSelection } from '@/components/exam-sprint/SprintSelection';
import { useSprintPreview } from '@/components/exam-sprint/useSprintPreview';
import { openDailySprint, useSprintLauncherSnapshot } from '@/components/exam-sprint';
import {
  getTodayLearningSnapshot,
  openTodayReviewTarget,
  refreshTodayLearning,
  subscribeTodayLearning,
  TodayLoadFailure,
  useTodayFailures,
  useTodayTodoCount,
  type TodayLearning,
} from '@/features/learning-today';

export interface TodayTodoSummaryBarProps {
  /** 外部已知的今日未完成待办数（如 TodoMainPanel 当前视图计数）；未传时自动通过 IPC 获取 */
  todoDueCount?: number;
  /** 当前是否已处于待办「今日」视图（为 true 时只要存在任一到期复习或今日待办即展示） */
  inTodayTodoView?: boolean;
  /** 当前处于空的收件箱/清单视图 */
  inEmptyListView?: boolean;
  /** 点击「待办」入口时的回调；未传时默认调用 openTodayReviewTarget('todos') */
  onOpenTodos?: () => void;
  className?: string;
}

const EMPTY_TODAY_LEARNING: TodayLearning = {
  cards: 0,
  mistakes: 0,
  notes: 0,
  dueNotes: [],
};

const noopUnsubscribe = () => {};
const fallbackSubscribe = () => noopUnsubscribe;

const safeSubscribeTodayLearning: typeof subscribeTodayLearning =
  typeof subscribeTodayLearning === 'function' ? subscribeTodayLearning : fallbackSubscribe;

const safeGetTodayLearningSnapshot: typeof getTodayLearningSnapshot =
  typeof getTodayLearningSnapshot === 'function'
    ? getTodayLearningSnapshot
    : () => EMPTY_TODAY_LEARNING;

const useResolvedTodayTodoCount: typeof useTodayTodoCount =
  typeof useTodayTodoCount === 'function' ? useTodayTodoCount : (external) => external ?? 0;

export const TodayTodoSummaryBar: React.FC<TodayTodoSummaryBarProps> = ({
  todoDueCount,
  inTodayTodoView = false,
  inEmptyListView = false,
  onOpenTodos,
  className,
}) => {
  const { t } = useTranslation(['learningHub', 'review']);
  const today = useSyncExternalStore(
    safeSubscribeTodayLearning,
    safeGetTodayLearningSnapshot,
    safeGetTodayLearningSnapshot,
  );
  const { failed, retry, reportTodoFailure } = useTodayFailures(today.failed, refreshTodayLearning);
  const resolvedTodoDue = useResolvedTodayTodoCount(todoDueCount, reportTodoFailure);

  const plan = useSprintPreview(useSprintLauncherSnapshot(), inTodayTodoView);
  const hasSprintTargets = Boolean(plan.resumeLabel || today.cards > 0 || today.mistakes > 0);
  const canPlan = inTodayTodoView && hasSprintTargets;
  const { readiness: sprintReadiness } = plan;
  const onlyNotesDue = !hasSprintTargets && today.notes > 0;
  const reviewDueTotal = today.cards + today.mistakes + today.notes;
  const totalDue = reviewDueTotal + resolvedTodoDue;

  if (!plan.resumeLabel && !failed.length && (inTodayTodoView ? totalDue <= 0 : reviewDueTotal <= 0)) {
    return null;
  }

  const activeSpaceHasSprintItems = Boolean(
    sprintReadiness && sprintReadiness.selectedSprintCount > 0,
  );
  const estimatedSprintMinutes =
    activeSpaceHasSprintItems && sprintReadiness && sprintReadiness.estimatedSprintMinutes > 0
      ? sprintReadiness.estimatedSprintMinutes
      : Math.max(
          1,
          Math.min(15, Math.ceil((today.cards * 15 + today.mistakes * 40) / 60)),
        );

  const handleStartSprint = () => {
    if (plan.resumeLabel || activeSpaceHasSprintItems) {
      openDailySprint({ source: 'todo-today', ...plan.launchOptions });
    } else {
      openDailySprint({
        source: 'todo-today',
        spaceId: null,
        rootFolderId: null,
        defaultDeckIdOverride: null,
      });
    }
  };

  const handleOpenTodos = () => {
    if (onOpenTodos) {
      onOpenTodos();
      return;
    }
    openTodayReviewTarget('todos');
  };

  const categories = [
    {
      key: 'cards',
      testId: 'today-summary-cards',
      icon: <Cards size={14} aria-hidden="true" />,
      shortLabel: t('learningHub:todaySummary.cardsShort', { defaultValue: '闪卡' }),
      fullLabel: t('learningHub:todaySummary.cardsFull', { defaultValue: '待复习闪卡' }),
      count: today.cards,
      onClick: () => openTodayReviewTarget('cards'),
    },
    {
      key: 'mistakes',
      testId: 'today-summary-mistakes',
      icon: <WarningDiamond size={14} aria-hidden="true" />,
      shortLabel: t('learningHub:todaySummary.mistakesShort', { defaultValue: '题目' }),
      fullLabel: t('learningHub:todaySummary.mistakesFull', { defaultValue: '待复习题目' }),
      count: today.mistakes,
      onClick: () => openTodayReviewTarget('mistakes'),
    },
    {
      key: 'notes',
      testId: 'today-summary-notes',
      icon: <Notebook size={14} aria-hidden="true" />,
      shortLabel: t('learningHub:todaySummary.notesShort', { defaultValue: '笔记' }),
      fullLabel: t('learningHub:todaySummary.notesFull', { defaultValue: '待复习笔记' }),
      count: today.notes,
      onClick: () => openTodayReviewTarget('notes'),
    },
    {
      key: 'todos',
      testId: 'today-summary-todos',
      icon: <ListChecks size={14} aria-hidden="true" />,
      shortLabel: t('learningHub:todaySummary.todosShort', { defaultValue: '待办' }),
      fullLabel: inEmptyListView
        ? t('learningHub:todaySummary.todosGlobalFull', { defaultValue: '全局今日待办' })
        : t('learningHub:todaySummary.todosFull', { defaultValue: '今日待办' }),
      count: resolvedTodoDue,
      onClick: handleOpenTodos,
    },
  ];

  const activeCategories = categories.filter((cat) => cat.count > 0);
  const hasPrimaryAction = hasSprintTargets || onlyNotesDue;

  return (
    <section
      data-testid="today-study-summary-card"
      aria-label={t('learningHub:todaySummary.ariaLabel', { defaultValue: '今日学习汇总' })}
      className={cn(
        '@container/today-summary border-b border-border/25 px-3.5 py-2 sm:px-5',
        className,
      )}
    >
      <TodayLoadFailure failed={failed} retry={retry} />
      <div className="flex flex-col gap-1.5 @[520px]/today-summary:flex-row @[520px]/today-summary:flex-wrap @[520px]/today-summary:items-center @[520px]/today-summary:justify-between @[520px]/today-summary:gap-x-3">
        <div
          data-testid="today-summary-metrics-row"
          className="flex min-w-0 flex-nowrap items-center gap-1 overflow-x-auto scrollbar-none"
        >
          <span className="hidden shrink-0 items-center gap-1.5 pr-1 text-xs font-medium text-muted-foreground @[640px]/today-summary:inline-flex">
            <Brain size={14} weight="duotone" className="shrink-0 text-primary" aria-hidden="true" />
            <span>{t('learningHub:todaySummary.title', { defaultValue: '今日学习' })}</span>
            <span className="h-3 w-px bg-border/50" aria-hidden="true" />
          </span>

          {activeCategories.map((cat, index) => (
            <React.Fragment key={cat.key}>
              {index > 0 && (
                <span className="hidden shrink-0 select-none text-xs text-muted-foreground/45 @[360px]/today-summary:inline" aria-hidden="true">
                  ·
                </span>
              )}
              <DsButton
                type="button"
                variant="ghost"
                size="sm"
                data-testid={cat.testId}
                data-active="true"
                onClick={cat.onClick}
                title={cat.fullLabel}
                aria-label={`${cat.fullLabel} ${cat.count}`}
                className={cn(
                  coarseHitClassFor28,
                  'h-7 [@media(pointer:coarse)]:!min-h-0 shrink-0 gap-1 rounded-md border-transparent px-1 text-xs @[360px]/today-summary:px-1.5 @[360px]/today-summary:text-sm font-normal text-muted-foreground hover:bg-[var(--interactive-hover)] hover:text-foreground',
                )}
              >
                <span className="hidden shrink-0 text-primary/80 @[360px]/today-summary:inline-flex">{cat.icon}</span>
                <span>{cat.shortLabel}</span>
                <span className="font-mono font-semibold tabular-nums text-foreground">
                  {cat.count}
                </span>
              </DsButton>
            </React.Fragment>
          ))}
        </div>

        {hasPrimaryAction && (
          <div className="flex shrink-0 items-center @[520px]/today-summary:ml-auto">
            {hasSprintTargets ? (
              <DsButton
                type="button"
                variant="ghost"
                size="sm"
                data-testid="today-summary-sprint"
                disabled={plan.loading}
                onClick={handleStartSprint}
                className={cn(
                  coarseHitClassFor36,
                  'h-9 [@media(pointer:coarse)]:!min-h-0 w-full justify-center gap-1.5 rounded-lg border border-primary/30 bg-primary/10 px-3 text-sm font-medium tabular-nums text-primary hover:bg-primary/15 @[520px]/today-summary:w-auto',
                )}
              >
                <Play size={12} weight="fill" aria-hidden="true" />
                <span>
                  {plan.resumeLabel ?? t('learningHub:todaySummary.startSprint', {
                    minutes: estimatedSprintMinutes,
                    defaultValue: '开始今日冲刺 · 预计 {{minutes}} 分钟',
                  })}
                </span>
              </DsButton>
            ) : (
              <DsButton
                type="button"
                variant="ghost"
                size="sm"
                data-testid="today-summary-review-notes"
                onClick={() => openTodayReviewTarget('notes')}
                className={cn(
                  coarseHitClassFor36,
                  'h-9 [@media(pointer:coarse)]:!min-h-0 w-full justify-center gap-1.5 rounded-lg border border-primary/30 bg-primary/10 px-3 text-sm font-medium tabular-nums text-primary hover:bg-primary/15 @[520px]/today-summary:w-auto',
                )}
              >
                <Notebook size={13} aria-hidden="true" />
                <span>
                  {t('learningHub:todaySummary.reviewNotes', {
                    count: today.notes,
                    defaultValue: '复习待看笔记 ({{count}})',
                  })}
                </span>
              </DsButton>
            )}
          </div>
        )}
      </div>
      {canPlan && plan.canReserve && (
        <details className="mt-1 text-xs text-muted-foreground">
          <summary className="w-fit cursor-pointer py-1.5 text-primary tabular-nums">
            {plan.failed ? <span role="alert">{t('review:examSprint.hud.previewError')}</span>
              : resolvedTodoDue === 0 ? t('review:examSprint.hud.roundOnly')
              : t(plan.reserved ? 'review:examSprint.hud.timeReserved' : 'review:examSprint.hud.allocate',
                { saved: plan.reserveMinutes })}
          </summary>
          <div className="max-w-xl pb-1">
            <SprintSelection plan={plan} errorInSummary />
          </div>
        </details>
      )}
    </section>
  );
};

export default TodayTodoSummaryBar;
