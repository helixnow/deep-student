/**
 * 对话首页（空会话）输入框旁的「今日待复习」：学习者打开应用落在这里，
 * 不必绕到统计页 / 闪卡页才知道今天该复习什么。三条复习线与首页「今日学习」同口径；
 * 有作答记录后第二行给出薄弱知识点（一键讲练）与本周周报。
 * 还没有任何卡片、错题和作答记录的新用户，显示一行「三步走通」引导（可关）。
 */
import React, { useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Books, Cards, ListChecks, Notebook, Play, WarningDiamond, X } from '@phosphor-icons/react';
import { TodayLoadFailure, useTodayFailures } from '@/features/learning-today/TodayLoadFailure';
import { DsButton } from '@/components/ui/DsButton';
import { cn } from '@/lib/utils';
import { SprintSelection } from '@/components/exam-sprint/SprintSelection';
import { useSprintPreview } from '@/components/exam-sprint/useSprintPreview';
import { decideTodayReview } from '@/components/exam-sprint/todayReviewDecision';
import { openDailySprint, refreshSprintReadiness, useSprintLauncherSnapshot } from '@/components/exam-sprint/sprintLauncherStore';
import { WeakConceptsStrip, useWeakConcepts } from '@/components/dashboard/WeakConceptsStrip';
import { WeeklyReportActions } from '@/components/dashboard/WeeklyReportActions';
import { getTodayLearningSnapshot, refreshTodayLearning, subscribeTodayLearning } from './todayLearningStore';
import { openResourceLibrary, openTodayReviewTarget } from './openTodayReview';
import { useTodayTodoCount } from './todayTodoCount';

const WEAK_CONCEPTS_ON_HOME = 3;
const STARTER_DISMISSED_KEY = 'learningToday.starterDismissed';
const starterDismissedListeners = new Set<() => void>();

function readStarterDismissed(): boolean {
  try {
    return localStorage.getItem(STARTER_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

function subscribeStarterDismissed(listener: () => void): () => void {
  starterDismissedListeners.add(listener);
  return () => {
    starterDismissedListeners.delete(listener);
  };
}

function dismissStarterGlobally(): void {
  try {
    localStorage.setItem(STARTER_DISMISSED_KEY, '1');
  } catch {
    /* 偏好写入失败只影响下次是否再显示 */
  }
  for (const listener of starterDismissedListeners) {
    listener();
  }
}

const skipSubscription = () => () => {};

export interface TodayReviewHintAvailability {
  /** 是否存在可展示的今日待复习 / 薄弱点 / 周报 / 新手三步内容 */
  hasContent: boolean;
  /** 是否存在今天到期的卡片、错题、笔记或待办 */
  hasDueItems: boolean;
}

/**
 * 订阅 TodayReviewHint 是否有可展示内容，供移动端空态 Logo 徽标与切换入口判断使用。
 */
export function useTodayReviewHintAvailability(enabled = true): TodayReviewHintAvailability {
  const today = useSyncExternalStore(enabled ? subscribeTodayLearning : skipSubscription,
    getTodayLearningSnapshot, getTodayLearningSnapshot);
  const { failed, reportTodoFailure } = useTodayFailures(today.failed, refreshTodayLearning);
  const todoDueCount = useTodayTodoCount(undefined, reportTodoFailure);
  const weak = useWeakConcepts(WEAK_CONCEPTS_ON_HOME);
  const starterDismissed = useSyncExternalStore(subscribeStarterDismissed, readStarterDismissed, () => false);

  const plan = useSprintPreview(useSprintLauncherSnapshot({ readiness: enabled }), enabled);
  const decision = decideTodayReview(today, plan);
  if (!enabled) {
    return { hasContent: false, hasDueItems: false };
  }

  const hasSprint = 'options' in decision || (plan.loadingReadiness && !!plan.readiness?.selectedSprintCount);
  const unavailable = decision.kind === 'none' && decision.reason === 'unavailable';
  const dueCount = today.cards + today.mistakes + today.notes + todoDueCount;
  const hasWeak = Boolean(weak && weak.length > 0);
  const isNewLearner =
    today.cardsTotal === 0 && today.plansTotal === 0 && dueCount === 0 && weak !== null && !hasWeak;
  const showStarter = !failed.length && isNewLearner && !starterDismissed;
  const hasHistory = (today.cardsTotal ?? 0) > 0 || (today.plansTotal ?? 0) > 0;

  return {
    hasContent: hasSprint || plan.loadingReadiness || unavailable || Boolean(failed.length) || showStarter || dueCount > 0 || hasWeak || hasHistory,
    hasDueItems: hasSprint || dueCount > 0,
  };
}

export interface TodayReviewHintProps {
  /** 嵌入到空态切换容器中时移除顶部外边距 */
  embedded?: boolean;
}

export const TodayReviewHint: React.FC<TodayReviewHintProps> = ({ embedded = false }) => {
  const { t } = useTranslation('data');
  const today = useSyncExternalStore(subscribeTodayLearning, getTodayLearningSnapshot, getTodayLearningSnapshot);
  const { failed, retry, reportTodoFailure } = useTodayFailures(today.failed, refreshTodayLearning);
  const todoDueCount = useTodayTodoCount(undefined, reportTodoFailure);
  const plan = useSprintPreview(useSprintLauncherSnapshot());
  const { readiness: sprintReadiness } = plan;
  const decision = decideTodayReview(today, plan);
  const sprintUnavailable = decision.kind === 'none' && decision.reason === 'unavailable' && !sprintReadiness;
  const weak = useWeakConcepts(WEAK_CONCEPTS_ON_HOME);
  const starterDismissed = useSyncExternalStore(subscribeStarterDismissed, readStarterDismissed, () => false);

  const items = [
    { key: 'cards', count: today.cards, icon: <Cards size={14} aria-hidden="true" />, label: t('today_center.cards_due', { defaultValue: '到期卡片' }), onClick: () => openTodayReviewTarget('cards') },
    { key: 'mistakes', count: today.mistakes, icon: <WarningDiamond size={14} aria-hidden="true" />, label: t('today_center.mistakes_due', { defaultValue: '错题复习' }), onClick: () => openTodayReviewTarget('mistakes') },
    { key: 'notes', count: today.notes, icon: <Notebook size={14} aria-hidden="true" />, label: t('today_center.notes_due', { defaultValue: '待复习笔记' }), onClick: () => openTodayReviewTarget('notes') },
    { key: 'todos', count: todoDueCount, icon: <ListChecks size={14} aria-hidden="true" />, label: t('today_center.todo_due', { defaultValue: '今日待办' }), onClick: () => openTodayReviewTarget('todos') },
  ].filter((item) => item.count > 0);
  const hasWeak = Boolean(weak && weak.length > 0);
  // 只有两项总数都确实读到且为 0 才算新用户：读取失败（缺省）时不打扰
  const isNewLearner = today.cardsTotal === 0 && today.plansTotal === 0 && items.length === 0 && weak !== null && !hasWeak;
  const showStarter = !failed.length && isNewLearner && !starterDismissed;

  if (showStarter && decision.kind === 'none' && decision.reason === 'empty') {
    const dismiss = () => {
      dismissStarterGlobally();
    };
    return (
      <div
        className={cn(
          !embedded && 'mt-3',
          'flex flex-wrap items-center justify-center gap-x-1 gap-y-1 text-xs text-muted-foreground'
        )}
        data-testid="today-starter"
      >
        <span className="font-medium text-foreground">{t('today_center.starter_title', { defaultValue: '第一次用？三步走通' })}</span>
        <span>{t('today_center.starter_steps', { defaultValue: '导入资料 → 在资料菜单里选「用这份资料制卡」→ 每天回这里复习' })}</span>
        <DsButton
          type="button"
          variant="ghost"
          size="sm"
          onClick={openResourceLibrary}
          className="lg:h-7 gap-1 rounded-pill border-transparent px-2 py-0.5 text-xs font-normal text-foreground hover:bg-[var(--interactive-hover)]"
        >
          <Books size={14} aria-hidden="true" />
          {t('today_center.starter_action', { defaultValue: '打开资源库' })}
        </DsButton>
        <DsButton
          type="button"
          variant="ghost"
          size="sm"
          iconOnly
          onClick={dismiss}
          aria-label={t('today_center.starter_dismiss', { defaultValue: '不再显示' })}
          title={t('today_center.starter_dismiss', { defaultValue: '不再显示' })}
          className="lg:h-6 lg:w-6 lg:min-h-6 lg:min-w-6 rounded-pill border-transparent p-1 text-muted-foreground hover:bg-[var(--interactive-hover)] hover:text-foreground"
        >
          <X size={12} aria-hidden="true" />
        </DsButton>
      </div>
    );
  }

  // 有卡片或复习计划（做过题）就留着周报入口：没到期、薄弱点又只有无标签题时也能看本周周报
  const hasHistory = (today.cardsTotal ?? 0) > 0 || (today.plansTotal ?? 0) > 0;
  if (decision.kind === 'none' && !sprintUnavailable && !plan.loadingReadiness
    && !failed.length && items.length === 0 && !hasWeak && !hasHistory) return null;

  // The card may live in a narrow desktop pane. Give long counters their
  // own room instead of truncating digits or shrinking the touch targets.
  const metricsGridClassName = items.some(item => item.count >= 100_000_000)
    ? 'grid-cols-[repeat(auto-fit,minmax(min(100%,11rem),1fr))]'
    : items.length === 1
      ? 'grid-cols-1'
      : items.length === 2
        ? 'grid-cols-2'
        : items.length === 3
          ? 'grid-cols-3'
          : 'grid-cols-2 @lg:grid-cols-4';

  return (
    <div
      className={cn(
        !embedded && 'mt-3',
        '@container w-full max-w-[680px] mx-auto overflow-hidden rounded-2xl border border-border/55 bg-[color:var(--surface-elevated)]/85'
      )}
      data-testid="today-review-hint"
    >
      <TodayLoadFailure failed={failed} retry={retry} />
      {/* 顶行：主冲刺行动按钮（仅剩待复习笔记时直达笔记列表，不诱发空冲刺） + 右侧本周周报 */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
        <div className="flex min-w-0 max-w-full items-center gap-2">
          {'options' in decision ? (
            <DsButton
              type="button"
              variant="ghost"
              size="sm"
              data-testid="today-sprint-cta"
              disabled={plan.loading}
              onClick={() => openDailySprint({ source: 'today-hint', ...decision.options })}
              className="max-w-full lg:min-h-9 gap-1.5 rounded-lg border border-transparent bg-primary px-3 py-1.5 text-xs font-medium tabular-nums text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground active:opacity-80"
            >
              <Play size={12} weight="fill" aria-hidden="true" />
              <span className="truncate">{decision.kind === 'resume-sprint' ? plan.resumeLabel : t('review:examSprint.hud.startCta', { minutes: decision.minutes })}</span>
            </DsButton>
          ) : sprintUnavailable ? (
            <DsButton type="button" variant="ghost" size="sm" onClick={() => void refreshSprintReadiness()}>
              {t('review:examSprint.hud.retryReadiness')}
            </DsButton>
          ) : decision.kind === 'none' && decision.reason === 'loading' ? (
            <span role="status" className="text-xs text-muted-foreground">{t('review:examSprint.hud.checking')}</span>
          ) : decision.kind === 'review-notes' ? (
            <DsButton
              type="button"
              variant="ghost"
              size="sm"
              data-testid="today-review-notes-cta"
              onClick={() => openTodayReviewTarget('notes')}
              className="max-w-full lg:min-h-9 gap-1.5 rounded-pill border border-primary/35 bg-primary/[0.12] px-3 py-1.5 font-mono text-xs font-medium tabular-nums text-primary hover:bg-primary/[0.18] hover:text-primary active:opacity-80"
            >
              <Notebook size={13} aria-hidden="true" />
              <span className="min-w-0 whitespace-normal">
                {t('today_center.review_notes_cta', {
                  count: today.notes,
                  defaultValue: '复习待看笔记 ({{count}})',
                })}
              </span>
            </DsButton>
          ) : items.length > 0 ? (
            <span className="text-xs font-medium text-foreground">
              {t('today_center.hint_title', { defaultValue: '今日待复习' })}
            </span>
          ) : (
            <span className="text-xs font-medium text-muted-foreground">
              {t('today_center.overview_title', { defaultValue: '学习概览' })}
            </span>
          )}
        </div>
        <div className="ml-auto shrink-0 lg:[&_button]:min-h-9">
          <WeeklyReportActions compact />
        </div>
      </div>

      {decision.kind === 'start-active-sprint' && sprintReadiness?.breakdown && (
        <div className="border-t border-border/40 bg-primary/[0.035] px-3 py-2">
          <SprintSelection plan={plan} hasTodo={todoDueCount > 0} />
          {sprintReadiness.newIntakeFrozen && (
            <p className="mt-1.5 text-xs text-foreground">{t('review:examSprint.hud.frozenIntake')}</p>
          )}
        </div>
      )}

      {/* 中段：等宽 KPI 宫格 */}
      {items.length > 0 && (
        <div className={cn('grid divide-x divide-border/40 border-t border-border/40', metricsGridClassName)}>
          {items.map((item) => (
            <DsButton
              key={item.key}
              type="button"
              variant="ghost"
              onClick={item.onClick}
              className="group/metric !h-auto flex min-h-[54px] w-full min-w-0 flex-col items-center justify-center gap-0.5 !rounded-none border-0 px-2 py-2 text-center hover:bg-[var(--interactive-hover)]"
            >
              <span className="font-mono text-lg font-semibold leading-tight tabular-nums text-foreground">
                {item.count}
              </span>
              <span className="inline-flex max-w-full items-center gap-1 text-xs leading-tight text-muted-foreground transition-colors group-hover/metric:text-foreground">
                <span className="shrink-0 opacity-80">{item.icon}</span>
                <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">{item.label}</span>
              </span>
            </DsButton>
          ))}
        </div>
      )}

      {/* 底条：薄弱知识点一键讲练（有数据时显示） */}
      {hasWeak && (
        <div className="border-t border-border/40 bg-background/30 px-3 py-2">
          <WeakConceptsStrip
            concepts={weak}
            limit={WEAK_CONCEPTS_ON_HOME}
            className="mt-0 justify-start [&_button]:min-h-9 [&_button>span:first-child]:max-w-[min(16em,calc(100vw-8.5rem))] sm:[&_button>span:first-child]:max-w-[14em]"
          />
        </div>
      )}
    </div>
  );
};
