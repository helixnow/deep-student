/**
 * 今日屏 — 复习驾驶舱：进度环 + 队列计数 + streak + 到期预览。
 * 数据源：fsrs_get_due / fsrs_get_stats（真实后端聚合）+ 复习活动前端近似。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import {
  ArrowClockwise,
  ArrowCounterClockwise,
  Books,
  CaretDown,
  ChartBar,
  CheckCircle,
  Fire,
  GearSix,
  Image as ImageIcon,
  ImageSquare,
  Lightning,
  Play,
  Plus,
  SlidersHorizontal,
  SpeakerHigh,
  X,
} from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import {
  AppMenu,
  AppMenuContent,
  AppMenuItem,
  AppMenuSeparator,
  AppMenuTrigger,
} from '@/components/ui/app-menu';
import { ExamReadinessHud } from '@/components/exam-sprint';
import { cn } from '@/utils/cn';
import { getErrorMessage } from '@/utils/errorUtils';
import { cardDisplayFront, getVisibleCardTags } from '../cardDisplay';
import { CardMathText, summarizeCardMedia } from '../cardMathPreview';
import { toReviewContent } from '../library/libraryView';
import { setLibraryReturnOrigin } from '../library/libraryViewState';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import type { AnkiLibraryDeckCount, AnkiLibraryListResponse, FsrsStats } from '@/types';
import { PERSISTED_UNDO_WINDOW_MS, useFsrsReviewStore } from '../store/fsrsReviewStore';
import { DeckReviewPanel } from '../components/DeckReviewPanel';
import { requestFlashcardsDueRefresh, subscribeFlashcardsDueRefresh } from '../events';
import { parseSchedulerConfig } from '../schedulerConfig';
import { useReviewActivity, computeCurrentStreak } from '../hooks/useReviewActivity';
import { useCountUp } from '../hooks/useCountUp';
import { ProgressRing } from '../components/ProgressRing';
import { openImageOcclusionBuilder } from '../occlusion/ImageOcclusionBuilderModal';
import { useFlashcardsMobileChrome } from '../useFlashcardsMobileChrome';

function readCount(row: Record<string, unknown>, camelKey: string, snakeKey: string): number | null {
  const raw = row[camelKey] !== undefined ? row[camelKey] : row[snakeKey];
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return Math.floor(raw);
  return null;
}

function parseFsrsStats(raw: unknown): FsrsStats | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const total = readCount(row, 'total', 'total');
  const due = readCount(row, 'due', 'due');
  const dueReview = readCount(row, 'dueReview', 'due_review');
  const dueLearning = readCount(row, 'dueLearning', 'due_learning');
  const dueNew = readCount(row, 'dueNew', 'due_new');
  const newCount = readCount(row, 'newCount', 'new_count');
  const learning = readCount(row, 'learning', 'learning');
  const review = readCount(row, 'review', 'review');
  const relearning = readCount(row, 'relearning', 'relearning');
  const suspended = readCount(row, 'suspended', 'suspended');
  const reviewsToday = readCount(row, 'reviewsToday', 'reviews_today');
  const backlog = readCount(row, 'backlog', 'backlog');
  const backlogReview = readCount(row, 'backlogReview', 'backlog_review');
  const backlogNew = readCount(row, 'backlogNew', 'backlog_new');
  const learningWaiting = readCount(row, 'learningWaiting', 'learning_waiting');
  if (
    total == null || due == null || newCount == null || learning == null
    || review == null || relearning == null || suspended == null || reviewsToday == null
  ) {
    return null;
  }
  return {
    total,
    due,
    ...(dueReview != null ? { dueReview } : {}),
    ...(dueLearning != null ? { dueLearning } : {}),
    ...(dueNew != null ? { dueNew } : {}),
    newCount,
    learning,
    review,
    relearning,
    suspended,
    reviewsToday,
    ...(backlog != null ? { backlog } : {}),
    ...(backlogReview != null ? { backlogReview } : {}),
    ...(backlogNew != null ? { backlogNew } : {}),
    ...(learningWaiting != null ? { learningWaiting } : {}),
  };
}

/** 「今天多学几张」一次额外引入的新卡数（不改每日上限，只是这一批） */
const EXTRA_NEW_BATCH = 10;
/** 今日进度区快捷调整每日新卡上限的常用档位 */
const DAILY_NEW_LIMIT_PRESETS = [5, 10, 20, 30, 50, 100] as const;

const CountValue: React.FC<{ value: number | null }> = ({ value }) => {
  const display = useCountUp(value ?? 0);
  return <>{value == null ? '—' : display}</>;
};

export interface TodayScreenProps {
  /** 从移动顶栏点击「+ 新建卡片」时的回调；缺省切到卡片库 */
  onQuickNewCard?: () => void;
  /** 打开调度设置弹窗（可指定聚焦字段）；缺省回退切换到统计/设置屏 */
  onOpenSchedulerSettings?: (focusField?: 'newPerDay') => void;
}

export const TodayScreen: React.FC<TodayScreenProps> = ({
  onQuickNewCard,
  onOpenSchedulerSettings,
}) => {
  const { t } = useTranslation(['flashcards', 'learningHub']);
  const { isSmallScreen, isCompact } = useBreakpoint();
  const compactContainer = Boolean(isCompact ?? isSmallScreen);
  const dueCards = useFsrsReviewStore((s) => s.dueCards);
  const dueTotal = useFsrsReviewStore((s) => s.dueTotal);
  const loading = useFsrsReviewStore((s) => s.loading);
  const error = useFsrsReviewStore((s) => s.error);
  const loadDue = useFsrsReviewStore((s) => s.loadDue);
  const startDueSession = useFsrsReviewStore((s) => s.startDueSession);
  const startBatchSession = useFsrsReviewStore((s) => s.startBatchSession);
  const setScreen = useFsrsReviewStore((s) => s.setScreen);
  const dayRolloverHour = useFsrsReviewStore((s) => s.dayRolloverHour);
  const lastReview = useFsrsReviewStore((s) => s.lastReview);
  const ratingBusy = useFsrsReviewStore((s) => s.ratingBusy);
  const hydrateLastUndoableReview = useFsrsReviewStore((s) => s.hydrateLastUndoableReview);
  const undoLastReview = useFsrsReviewStore((s) => s.undoLastReview);

  const [stats, setStats] = useState<FsrsStats | null>(null);
  const [extraBusy, setExtraBusy] = useState(false);
  const [dailyNewLimit, setDailyNewLimit] = useState<number | null>(null);
  const [limitUpdating, setLimitUpdating] = useState(false);
  const [dismissedUndoLogId, setDismissedUndoLogId] = useState<string | null>(null);
  const statsRequestRef = useRef(0);
  const limitRequestRef = useRef(0);
  const activity = useReviewActivity({ dayRolloverHour });

  const displayDueCount = stats?.due ?? (dueTotal > 0 ? dueTotal : dueCards.length);
  const batchCapped = dueTotal > dueCards.length && dueCards.length > 0;
  // F08：due 可能已扣额度；backlog 是额度外的已到期积压，learningWaiting 是等待学习步
  const backlog = stats?.backlog ?? 0;
  // 拆分口径：到期复习超额是真积压（顺延）；新卡超额只是还没学，按每日上限逐日引入。
  // 旧后端没有拆分字段时整体按积压显示（与此前一致）
  const hasBacklogSplit = stats?.backlogReview != null && stats?.backlogNew != null;
  const backlogReview = hasBacklogSplit ? stats!.backlogReview! : backlog;
  const backlogNew = hasBacklogSplit ? stats!.backlogNew! : 0;
  const learningWaiting = stats?.learningWaiting ?? 0;
  const extraNewCount = Math.min(backlogNew, EXTRA_NEW_BATCH);

  // 考前想多学：按创建顺序取一批待学新卡做一次集中复习（评分计入正式记录），每日上限不变
  const learnExtraNew = useCallback(async () => {
    if (extraBusy || extraNewCount <= 0) return;
    setExtraBusy(true);
    const { showGlobalNotification } = await import('@/components/UnifiedNotification');
    try {
      const response = await invoke<AnkiLibraryListResponse>('list_anki_library_cards', {
        request: { status: 'new', page: 1, pageSize: extraNewCount, sort: 'created' },
      });
      const cards = response.items ?? [];
      if (cards.length === 0) {
        showGlobalNotification('info', t('today.learnMoreEmpty'));
        return;
      }
      setLibraryReturnOrigin('today');
      await startBatchSession(
        cards.map((card) => card.id),
        cards.map(toReviewContent),
      );
    } catch {
      showGlobalNotification('error', t('today.learnMoreFailed'));
    } finally {
      setExtraBusy(false);
    }
  }, [extraBusy, extraNewCount, startBatchSession, t]);

  const loadStats = useCallback(async () => {
    const requestId = ++statsRequestRef.current;
    try {
      const raw = await invoke<unknown>('fsrs_get_stats');
      if (requestId !== statsRequestRef.current) return;
      setStats(parseFsrsStats(raw));
    } catch {
      if (requestId !== statsRequestRef.current) return;
      setStats(null);
    }
  }, []);

  const loadDailyNewLimit = useCallback(async () => {
    const requestId = ++limitRequestRef.current;
    try {
      const parsed = parseSchedulerConfig(await invoke<unknown>('fsrs_get_scheduler_config'));
      if (requestId !== limitRequestRef.current) return;
      setDailyNewLimit(parsed ? parsed.newPerDay : null);
    } catch {
      if (requestId !== limitRequestRef.current) return;
    }
  }, []);

  const handleOpenScheduler = useCallback(() => {
    if (onOpenSchedulerSettings) {
      onOpenSchedulerSettings('newPerDay');
    } else {
      setScreen('scheduler');
    }
  }, [onOpenSchedulerSettings, setScreen]);

  const handleQuickDailyNewLimit = useCallback(async (nextLimit: number) => {
    if (limitUpdating || dailyNewLimit === nextLimit) return;
    setLimitUpdating(true);
    const { showGlobalNotification } = await import('@/components/UnifiedNotification');
    try {
      const parsed = parseSchedulerConfig(
        await invoke<unknown>('fsrs_update_scheduler_config', {
          update: { newPerDay: nextLimit },
        }),
      );
      if (!parsed) {
        throw new Error(
          t('learningHub:flashcardsToday.dailyNewLimitFailed', {
            defaultValue: 'Failed to update daily new-card limit',
          }),
        );
      }
      setDailyNewLimit(parsed.newPerDay);
      requestFlashcardsDueRefresh();
      showGlobalNotification(
        'success',
        t('learningHub:flashcardsToday.dailyNewLimitUpdated', {
          count: parsed.newPerDay,
          defaultValue: 'Daily new-card limit updated to {{count}}',
        }),
      );
    } catch (err) {
      showGlobalNotification(
        'error',
        getErrorMessage(err) ||
          t('learningHub:flashcardsToday.dailyNewLimitFailed', {
            defaultValue: 'Failed to update daily new-card limit',
          }),
      );
    } finally {
      setLimitUpdating(false);
    }
  }, [dailyNewLimit, limitUpdating, t]);

  // 同步卡片库总数与牌组计数，用于准确区分「真的 0 张卡」与「卡库有卡、今日暂无待复习」。
  const [libraryTotal, setLibraryTotal] = useState<number | null>(null);
  const [decks, setDecks] = useState<AnkiLibraryDeckCount[] | null>(null);
  const libraryRequestRef = useRef(0);

  const loadLibrarySnapshot = useCallback(async () => {
    const requestId = ++libraryRequestRef.current;
    try {
      const res = await invoke<{ total?: number; decks?: AnkiLibraryDeckCount[] }>('list_anki_library_cards', {
        request: { page: 1, pageSize: 1, includeDecks: true },
      });
      if (requestId !== libraryRequestRef.current) return;
      setLibraryTotal(typeof res?.total === 'number' ? res.total : null);
      setDecks(Array.isArray(res?.decks) ? res.decks : null);
    } catch {
      if (requestId !== libraryRequestRef.current) return;
      // 请求异常时保留已有有效计数，避免瞬时错误把有卡库误判为空
    }
  }, []);

  useEffect(() => {
    void loadDue();
    void loadStats();
    void loadLibrarySnapshot();
    void loadDailyNewLimit();
    void hydrateLastUndoableReview(PERSISTED_UNDO_WINDOW_MS);
    return () => {
      statsRequestRef.current += 1;
      libraryRequestRef.current += 1;
      limitRequestRef.current += 1;
    };
  }, [loadDue, loadStats, loadLibrarySnapshot, loadDailyNewLimit, hydrateLastUndoableReview]);

  const handleTodayUndo = useCallback(async () => {
    const { showGlobalNotification } = await import('@/components/UnifiedNotification');
    const undone = await undoLastReview();
    if (undone !== false) {
      showGlobalNotification('info', t('session.undone', { defaultValue: 'Undid last rating' }));
      requestFlashcardsDueRefresh();
      void loadDue();
      void loadStats();
      void loadLibrarySnapshot();
    } else {
      const live = useFsrsReviewStore.getState();
      if (live.errorKind === 'undo' && live.error) {
        showGlobalNotification('error', live.error);
      }
    }
  }, [undoLastReview, t, loadDue, loadStats, loadLibrarySnapshot]);

  const persistedUndoText = useMemo(() => {
    if (!lastReview?.persisted || dismissedUndoLogId === lastReview.logId) return null;
    const ratingKeys = {
      1: 'review.again',
      2: 'review.hard',
      3: 'review.good',
      4: 'review.easy',
    } as const;
    const ratingText = lastReview.rating != null
      ? t('review.undoNudgeRated', {
          defaultValue: 'Rated {{rating}}',
          rating: t(ratingKeys[lastReview.rating]),
        })
      : t('review.undoNudgeGeneric', { defaultValue: 'Review recorded' });
    if (typeof lastReview.reviewedAtMs === 'number' && Number.isFinite(lastReview.reviewedAtMs)) {
      const dt = new Date(lastReview.reviewedAtMs);
      const hh = String(dt.getHours()).padStart(2, '0');
      const mm = String(dt.getMinutes()).padStart(2, '0');
      return `${ratingText} · ${hh}:${mm}`;
    }
    return ratingText;
  }, [lastReview, dismissedUndoLogId, t]);

  // 他窗评分 / 库操作后保持计数新鲜（去抖合并连发事件）
  const reloadActivity = activity.reload;
  useEffect(() => {
    let timer: number | null = null;
    const unsubscribe = subscribeFlashcardsDueRefresh(() => {
      if (timer != null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        void loadDue();
        void loadStats();
        void loadLibrarySnapshot();
        void loadDailyNewLimit();
        reloadActivity(true);
      }, 200);
    });
    return () => {
      unsubscribe();
      if (timer != null) window.clearTimeout(timer);
    };
  }, [loadDue, loadStats, loadLibrarySnapshot, loadDailyNewLimit, reloadActivity]);


  const activeDays = useMemo(
    () => new Set(activity.dayCounts.keys()),
    [activity.dayCounts],
  );
  const streak = useMemo(
    () => (activity.status === 'ready'
      ? computeCurrentStreak(activeDays, (stats?.reviewsToday ?? 0) > 0, { dayRolloverHour })
      : 0),
    [activity.status, activeDays, stats?.reviewsToday, dayRolloverHour],
  );

  const doneToday = stats?.reviewsToday ?? 0;
  const todayTarget = doneToday + displayDueCount;
  // 无到期且今日未复习时没有可完成的目标，进度按 0 呈现——
  // 旧实现在 stats 存在时回落到 1，空卡库会显示「100%」这种伪完成态。
  const progress = todayTarget > 0 ? doneToday / todayTarget : 0;
  const progressPercent = Math.round(progress * 100);
  const dueNewCount = stats == null ? null : (stats.dueNew ?? stats.newCount);
  const dueLearningCount = stats == null ? null : (stats.dueLearning ?? (stats.learning + stats.relearning));
  const dueReviewCount = loading
    ? null
    : stats == null
      ? displayDueCount
      : (stats.dueReview ?? Math.max(0, displayDueCount - (dueNewCount ?? 0) - (dueLearningCount ?? 0)));
  // 每次评分 / 统计变更后重取卡片库与牌组计数，保持顶部汇总与空态判断一致
  useEffect(() => {
    if (stats == null) return;
    void loadLibrarySnapshot();
  }, [stats, loadLibrarySnapshot]);

  const decksTotalCards = useMemo(
    () => (decks ? decks.reduce((sum, deck) => sum + (deck.all ?? 0), 0) : null),
    [decks],
  );
  const effectiveLibraryTotal = libraryTotal ?? decksTotalCards;
  // 聚合所有数据源中的已知总卡数：只要任一来源大于 0，绝不误报「卡片库还是空的」
  const knownTotalCards = Math.max(
    stats?.total ?? 0,
    effectiveLibraryTotal ?? 0,
    decksTotalCards ?? 0,
    activity.totalCards ?? 0,
    dueTotal,
    dueCards.length,
  );
  // 卡片库已有卡片，但尚未有任何一张加入每日复习计划
  const unscheduledOnlyCount =
    stats != null && stats.total === 0 && knownTotalCards > 0 ? knownTotalCards : 0;
  // 卡库真的为 0 张卡：必须等卡片库计数真正落定且全源均为 0，严禁在加载期误判为空
  const libraryEmpty =
    stats != null &&
    effectiveLibraryTotal !== null &&
    knownTotalCards === 0 &&
    doneToday === 0;
  const showDoneState = doneToday > 0 && !libraryEmpty;

  const handleMobileNewCard = useCallback(() => {
    if (onQuickNewCard) {
      onQuickNewCard();
      return;
    }
    setScreen('library');
  }, [onQuickNewCard, setScreen]);

  const handleMobileNewOcclusion = useCallback(() => {
    openImageOcclusionBuilder();
  }, []);

  useFlashcardsMobileChrome({
    title: t('sidebar:navigation.flashcards', { defaultValue: t('today.title') }),
    rightActions: <>
      <DsButton
        variant="ghost"
        size="icon"
        className="min-h-[var(--touch-target-size)] min-w-[var(--touch-target-size)]"
        data-testid="fc-today-new-card-mobile"
        aria-label={t('library.create.new')}
        title={t('library.create.new')}
        onClick={handleMobileNewCard}
      >
        <Plus size={20} />
      </DsButton>
      <DsButton
        variant="ghost"
        size="icon"
        className="min-h-[var(--touch-target-size)] min-w-[var(--touch-target-size)]"
        data-testid="fc-today-new-occlusion-mobile"
        aria-label={t('occlusion.newCardButton')}
        title={t('occlusion.newCardButton')}
        onClick={handleMobileNewOcclusion}
      >
        <ImageSquare size={20} />
      </DsButton>
    </>,
  }, [t, handleMobileNewCard, handleMobileNewOcclusion]);

  return (
    <div className="wb-fc-screen wb-fc-today">
      {error ? (
        <div className="wb-fc-list">
          <div role="alert" className="wb-fc-empty gap-3 px-5 text-center">
            <Lightning size={28} className="text-destructive/70" weight="duotone" />
            <div className="space-y-1">
              <p className="font-medium text-foreground">
                {t('today.loadFailed')}
              </p>
              <p className="max-w-md break-words text-xs text-destructive/90">{error}</p>
            </div>
            <DsButton
              type="button"
              variant="default"
              onClick={() => void loadDue()}
              className="text-sm"
            >
              <ArrowClockwise size={16} />
              {t('today.retry')}
            </DsButton>
          </div>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto">
          <div className="wb-fcx-scroll">
          <section
            className={cn(
              'wb-fcx-panel wb-fcx-hero',
              isSmallScreen && '!grid !grid-cols-[68px_minmax(0,1fr)] !items-center !gap-x-3.5 !gap-y-3',
            )}
          >
            <div className={cn('wb-fcx-hero-ring', isSmallScreen && 'col-start-1')}>
              <ProgressRing
                value={progress}
                size={isSmallScreen ? 64 : 104}
                strokeWidth={isSmallScreen ? 5 : 9}
                aria-label={t('today.ringDone', {
                  done: doneToday,
                  remaining: displayDueCount,
                })}
              >
                <span className={cn('wb-fcx-ring-percent', isSmallScreen && '!text-base')}>
                  {progressPercent}%
                </span>
                {!isSmallScreen && (
                  <span className="wb-fcx-ring-caption">{t('today.progressCaption')}</span>
                )}
              </ProgressRing>
            </div>
            <div className={cn('wb-fcx-hero-main', isSmallScreen && '!contents')}>
              <div className={cn('wb-fcx-counts', isSmallScreen && 'col-start-2 !gap-0')}>
                <div className={cn('wb-fcx-count', isSmallScreen && '!px-2 !py-0.5')} data-tone="due">
                  <div className="wb-fcx-count-label truncate">
                    <span>{t('today.statDue')}</span>
                  </div>
                  <div
                    className={cn(
                      'wb-fcx-count-value font-mono tabular-nums',
                      (dueReviewCount ?? 0) > 0 && 'text-success',
                    )}
                  >
                    <CountValue value={dueReviewCount} />
                  </div>
                </div>
                <div className={cn('wb-fcx-count', isSmallScreen && '!px-2 !py-0.5')} data-tone="new">
                  <div className="wb-fcx-count-label truncate">
                    <span>{t('today.statNew')}</span>
                  </div>
                  <div
                    className={cn(
                      'wb-fcx-count-value font-mono tabular-nums',
                      (dueNewCount ?? 0) > 0 && 'text-primary',
                    )}
                  >
                    <CountValue value={dueNewCount} />
                  </div>
                </div>
                <div className={cn('wb-fcx-count', isSmallScreen && '!px-2 !py-0.5')} data-tone="learning">
                  <div className="wb-fcx-count-label truncate">
                    <span>{t('today.statLearning')}</span>
                  </div>
                  <div
                    className={cn(
                      'wb-fcx-count-value font-mono tabular-nums',
                      (dueLearningCount ?? 0) > 0 && 'text-warning',
                    )}
                  >
                    <CountValue value={dueLearningCount} />
                  </div>
                </div>
              </div>
              <div className={cn('wb-fcx-hero-actions', isSmallScreen && 'col-span-full')}>
                <DsButton
                  type="button"
                  variant="primary"
                  disabled={loading || dueCards.length === 0}
                  onClick={() => { setLibraryReturnOrigin('today'); startDueSession(); }}
                  data-testid="fc-today-start-review"
                  className={cn('wb-fcx-cta wb-fcx-cta-primary', compactContainer && '!w-full justify-center')}
                >
                  <Play size={16} weight="fill" />
                  {t('today.startReview')}
                </DsButton>
              </div>
              <div className={cn('wb-fcx-hero-meta', isSmallScreen && 'col-span-full')}>
                {streak > 0 ? (
                  <span className="wb-fcx-chip" title={t('today.streakHint')}>
                    <Fire size={13} weight="fill" />
                    {t('today.streak', { count: streak })}
                  </span>
                ) : null}
                {knownTotalCards > 0 ? (
                  <span className="wb-fcx-chip" data-tone="muted">
                    <Books size={13} weight="duotone" />
                    {t('today.libSummary', { count: knownTotalCards })}
                  </span>
                ) : null}
                <AppMenu>
                  <AppMenuTrigger asChild>
                    <DsButton
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={limitUpdating}
                      data-testid="fc-today-daily-limit-trigger"
                      aria-label={t('today.adjustDailyLimit')}
                      title={t('today.adjustDailyLimit')}
                      className="lg:!h-7 gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground"
                    >
                      <SlidersHorizontal size={13} aria-hidden="true" />
                      <span className="tabular-nums">
                        {dailyNewLimit !== null
                          ? t('learningHub:flashcardsToday.dailyNewLimitBadge', {
                              count: dailyNewLimit,
                              defaultValue: 'New/day: {{count}}',
                            })
                          : t('today.adjustDailyLimit')}
                      </span>
                      <CaretDown size={11} className="opacity-60" aria-hidden="true" />
                    </DsButton>
                  </AppMenuTrigger>
                  <AppMenuContent align="start" width={200}>
                    {DAILY_NEW_LIMIT_PRESETS.map((preset) => (
                      <AppMenuItem
                        key={preset}
                        checked={dailyNewLimit === preset}
                        disabled={limitUpdating}
                        onClick={() => void handleQuickDailyNewLimit(preset)}
                      >
                        {t('learningHub:flashcardsToday.dailyNewLimitOption', {
                          count: preset,
                          defaultValue: '{{count}} new cards / day',
                        })}
                      </AppMenuItem>
                    ))}
                    <AppMenuSeparator />
                    <AppMenuItem
                      icon={<GearSix size={15} aria-hidden="true" />}
                      onClick={handleOpenScheduler}
                    >
                      {t('learningHub:flashcardsToday.dailyNewLimitMore', {
                        defaultValue: 'More scheduling settings…',
                      })}
                    </AppMenuItem>
                  </AppMenuContent>
                </AppMenu>
              </div>
              {!loading && batchCapped ? (
                <p className={cn('wb-fcx-panel-sub', isSmallScreen && 'col-span-full')}>
                  {t('today.batchCapHint', { n: dueCards.length })}
                </p>
              ) : null}
              {!loading && (backlogReview > 0 || backlogNew > 0 || learningWaiting > 0) ? (
                <p className={cn('wb-fcx-panel-sub', isSmallScreen && 'col-span-full')}>
                  {[
                    backlogReview > 0 ? t('today.backlogHint', { count: backlogReview }) : null,
                    backlogNew > 0 ? t('today.newBacklogHint', { count: backlogNew }) : null,
                    learningWaiting > 0 ? t('today.learningWaitingHint', { count: learningWaiting }) : null,
                  ].filter(Boolean).join(' · ')}
                </p>
              ) : null}
              {!loading && extraNewCount > 0 ? (
                <div
                  className={cn('mt-2 flex flex-wrap items-center gap-2', isSmallScreen && 'col-span-full')}
                  data-testid="fc-today-learn-more"
                >
                  <DsButton
                    type="button"
                    variant="default"
                    size="sm"
                    disabled={extraBusy}
                    onClick={() => void learnExtraNew()}
                    className="rounded-lg border-border/65 bg-card/70 px-3 font-medium text-foreground hover:bg-muted/50"
                  >
                    <Play size={13} weight="fill" aria-hidden="true" />
                    {t('today.learnMore', { count: extraNewCount })}
                  </DsButton>
                </div>
              ) : null}
            </div>
          </section>

          <ExamReadinessHud variant="mobile-banner" />

          {persistedUndoText && lastReview ? (
            <div
              role="status"
              data-testid="fc-today-persisted-undo"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/40 px-3 py-2 text-xs text-foreground"
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <ArrowCounterClockwise size={14} aria-hidden="true" className="shrink-0 text-muted-foreground" />
                <span className="truncate tabular-nums">{persistedUndoText}</span>
              </span>
              <div className="flex shrink-0 items-center gap-1">
                <DsButton
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={ratingBusy}
                  data-testid="fc-today-persisted-undo-btn"
                  onClick={() => void handleTodayUndo()}
                  className="text-xs text-primary"
                >
                  {t('session.undo', { defaultValue: 'Undo last review' })}
                </DsButton>
                <DsButton
                  type="button"
                  variant="ghost"
                  size="sm"
                  iconOnly
                  aria-label={t('library.dismiss', { defaultValue: 'Dismiss' })}
                  onClick={() => setDismissedUndoLogId(lastReview.logId)}
                >
                  <X size={13} aria-hidden="true" />
                </DsButton>
              </div>
            </div>
          ) : null}

          {!loading ? <DeckReviewPanel decks={decks} /> : null}

          {loading ? (
            <div className="wb-fc-list">
              <div className="wb-fc-loading">
                {t('today.loading')}
              </div>
            </div>
          ) : dueCards.length === 0 ? (
            <div className="wb-fc-list wb-fcx-empty-section">
              <div
                className="wb-fc-empty gap-3"
                data-state={
                  libraryEmpty
                    ? 'library-empty'
                    : unscheduledOnlyCount > 0 && !showDoneState
                      ? 'cards-ready'
                      : showDoneState
                        ? 'done'
                        : 'idle'
                }
              >
                <div className="wb-fcx-empty-icon" data-tone={showDoneState ? 'done' : 'idle'}>
                  {showDoneState
                    ? <CheckCircle size={28} weight="duotone" />
                    : <Lightning size={28} weight="duotone" />}
                </div>
                <div className="max-w-md space-y-1 md:mx-auto">
                  <p className="font-medium text-foreground">
                    {libraryEmpty
                      ? t('today.libraryEmpty')
                      : unscheduledOnlyCount > 0 && !showDoneState
                        ? t('today.pendingEnqueue', {
                            count: unscheduledOnlyCount,
                            defaultValue: '{{count}} new cards are not in review yet',
                          })
                        : showDoneState ? t('today.allDone') : t('today.empty')}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {libraryEmpty
                      ? t('today.libraryEmptyHint')
                      : unscheduledOnlyCount > 0 && !showDoneState
                        ? t('learningHub:flashcardsToday.unscheduledHint', {
                            count: unscheduledOnlyCount,
                            defaultValue: 'You have {{count}} cards ready in your library. Add them to your daily review plan to schedule them automatically.',
                          })
                        : showDoneState
                          ? t('today.allDoneHint', {
                              count: doneToday,
                              defaultValue: t('today.emptyHint'),
                            })
                          : knownTotalCards > 0
                            ? t('learningHub:flashcardsToday.hasCardsNoneDueHint', {
                                count: knownTotalCards,
                                defaultValue: 'You have {{count}} cards in your library with nothing due today. Browse your library or adjust your daily new-card limit anytime.',
                              })
                            : t('today.emptyHint')}
                  </p>
                </div>
                <div className="wb-fcx-empty-actions">
                  <DsButton
                    type="button"
                    variant={libraryEmpty || unscheduledOnlyCount > 0 ? 'primary' : 'default'}
                    onClick={() => setScreen('library')}
                    className={cn(
                      'wb-fcx-empty-cta text-sm',
                      (libraryEmpty || unscheduledOnlyCount > 0) && 'wb-fcx-cta-primary',
                    )}
                  >
                    <Books size={15} weight="duotone" />
                    {unscheduledOnlyCount > 0 && !showDoneState
                      ? t('today.goEnqueue', { defaultValue: 'Add to review' })
                      : t('today.goLibrary')}
                  </DsButton>
                  <DsButton
                    type="button"
                    variant="ghost"
                    onClick={() => setScreen('settings')}
                    className="wb-fcx-empty-cta text-sm"
                  >
                    <ChartBar size={15} weight="duotone" />
                    {t('today.goStats')}
                  </DsButton>
                </div>
              </div>
            </div>
          ) : (
            <section className="wb-fcx-panel">
              <div className="wb-fcx-panel-head">
                <h3 className="wb-fcx-panel-title">
                  <Lightning size={14} weight="duotone" />
                  {t('today.upNext')}
                </h3>
                <p className="wb-fcx-panel-sub">
                  {t('today.upNextCount', { count: dueCards.length })}
                </p>
              </div>
              <div className="wb-fcx-panel-list">
                <ul className="wb-fc-list-ul">
                  {dueCards.map((card) => {
                    const cardMedia = summarizeCardMedia(card);
                    const visibleTags = getVisibleCardTags(card.tags);
                    return (
                    <li
                      key={card.id}
                      className="wb-fc-row group !p-0 transition-colors duration-150 hover:bg-foreground/[0.025] motion-reduce:transition-none"
                      data-agent-entity={`flashcards:${card.id}`}
                    >
                      <DsButton
                        type="button"
                        variant="ghost"
                        onClick={() => { setLibraryReturnOrigin('today'); startDueSession(card.id); }}
                        data-testid={`fc-today-upnext-card-${card.id}`}
                        className="!h-auto min-h-[44px] w-full justify-between gap-2 rounded-none border-0 px-3 py-2.5 text-left font-normal sm:px-3.5"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="wb-fc-row-front flex items-center gap-2">
                            <span className="min-w-0 truncate">
                              {cardDisplayFront(card)
                                ? <CardMathText text={cardDisplayFront(card)} inline allowBasicHtml />
                                : t('card.untitled')}
                            </span>
                          </div>
                          {(cardMedia.imageCount > 0 || cardMedia.audioCount > 0 || visibleTags.length > 0) ? (
                            <div className="wb-fc-tags">
                              {cardMedia.imageCount > 0 ? (
                                <span className="wb-fc-tag inline-flex items-center gap-0.5 tabular-nums">
                                  <ImageIcon size={11} aria-hidden="true" />
                                  {cardMedia.imageCount}
                                </span>
                              ) : null}
                              {cardMedia.audioCount > 0 ? (
                                <span className="wb-fc-tag inline-flex items-center gap-0.5 tabular-nums">
                                  <SpeakerHigh size={11} aria-hidden="true" />
                                  {cardMedia.audioCount}
                                </span>
                              ) : null}
                              {visibleTags.slice(0, 4).map((tag, index) => (
                                <span key={`${tag}-${index}`} className="wb-fc-tag">{tag}</span>
                              ))}
                            </div>
                          ) : null}
                        </div>
                        <Play
                          size={13}
                          weight="fill"
                          aria-hidden="true"
                          className="shrink-0 text-muted-foreground/55 transition-colors group-hover:text-primary motion-reduce:transition-none"
                        />
                      </DsButton>
                    </li>
                    );
                  })}
                </ul>
              </div>
            </section>
          )}
          </div>
        </div>
      )}
    </div>
  );
};
