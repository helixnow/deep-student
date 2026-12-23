/**
 * 今日屏 — 复习驾驶舱：进度环 + 队列计数 + streak + 到期预览。
 * 数据源：fsrs_get_due / fsrs_get_stats（含连续学习天数）。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import {
  ArrowClockwise,
  ArrowCounterClockwise,
  Books,
  CaretDown,
  CaretRight,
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
import { registerEventEntries } from '@/hooks/useEventRegistry';
import type { AnkiLibraryDeckCount, AnkiLibraryListResponse } from '@/types';
import { DUE_BATCH_LIMIT, PERSISTED_UNDO_WINDOW_MS, useFsrsReviewStore } from '../store/fsrsReviewStore';
import { DeckReviewPanel } from '../components/DeckReviewPanel';
import { requestFlashcardsDueRefresh, subscribeFlashcardsDueRefresh } from '../events';
import { parseSchedulerConfig } from '../schedulerConfig';
import { useReviewActivity, computeCurrentStreak } from '../hooks/useReviewActivity';
import { usePersistedUndoExpiry } from '../hooks/usePersistedUndoExpiry';
import { useLatestCardLookup } from '../hooks/useLatestCardLookup';
import { ProgressRing } from '../components/ProgressRing';
import { openImageOcclusionBuilder } from '../occlusion/ImageOcclusionBuilderModal';
import { useFlashcardsMobileChrome } from '../useFlashcardsMobileChrome';

/** 「今天多学几张」一次额外引入的新卡数（不改每日上限，只是这一批） */
const EXTRA_NEW_BATCH = 10;
/** 今日进度区快捷调整每日新卡上限的常用档位 */
const DAILY_NEW_LIMIT_PRESETS = [5, 10, 20, 30, 50, 100] as const;

function stepTime(dueMs: number): string {
  return new Date(dueMs).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

const CountValue: React.FC<{ value: number | null }> = ({ value }) => {
  return <>{value ?? '—'}</>;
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
  const dueLoading = useFsrsReviewStore((s) => s.loading);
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

  const stats = useFsrsReviewStore((s) => s.dueStats);
  const [extraBusy, setExtraBusy] = useState(false);
  const beginExtraLookup = useLatestCardLookup();
  const dailyNewLimit = useFsrsReviewStore((s) => s.dailyNewLimit);
  const [limitUpdating, setLimitUpdating] = useState(false);
  const [dismissedUndoLogId, setDismissedUndoLogId] = useState<string | null>(null);
  // 移动端所有数据库请求共用一个 Worker。先取可复习卡片，再挂载冲刺分析；
  // 只有旧版接口未返回连续学习天数时才需要读取整年活动。
  const [dueLoaded, setDueLoaded] = useState(false);
  const loading = !dueLoaded || dueLoading;
  usePersistedUndoExpiry(lastReview);
  const needsActivity = dueLoaded && stats?.currentStreak == null;
  const activity = useReviewActivity({ dayRolloverHour, enabled: needsActivity });

  const displayDueCount = stats?.due ?? (dueTotal > 0 ? dueTotal : dueCards.length);
  const batchCapped = stats != null && displayDueCount > dueCards.length && dueCards.length > 0;
  // F08：due 可能已扣额度；backlog 是额度外的已到期积压，learningWaiting 是等待学习步
  const backlog = stats?.backlog ?? 0;
  // 拆分口径：到期复习超额是真积压（顺延）；新卡超额只是还没学，按每日上限逐日引入。
  // 旧后端没有拆分字段时整体按积压显示（与此前一致）
  const hasBacklogSplit = stats?.backlogReview != null && stats?.backlogNew != null;
  const backlogReview = hasBacklogSplit ? stats!.backlogReview! : backlog;
  const backlogNew = hasBacklogSplit ? stats!.backlogNew! : 0;
  const learningWaiting = stats?.learningWaiting ?? 0;
  // The due queue also includes steps in the learn-ahead window. Deck
  // counts only change once a step is actually due.
  const earlySteps = useMemo(() => dueCards.flatMap((card) =>
    card.learningDueMs != null ? [card.learningDueMs] : [],
  ), [dueCards]);
  const nextStep = earlySteps.length ? Math.min(...earlySteps) : null;
  // 卡片库的第一页也包含正常额度内的新卡，先用完额度再提供额外批次。
  const extraNewCount = stats && (stats.dueNew ?? stats.due) === 0
    ? Math.min(backlogNew, EXTRA_NEW_BATCH)
    : 0;

  // 考前想多学：按创建顺序取一批待学新卡做一次集中复习（评分计入正式记录），每日上限不变
  const learnExtraNew = useCallback(async () => {
    if (extraBusy || extraNewCount <= 0) return;
    const isCurrent = beginExtraLookup();
    setExtraBusy(true);
    let notify: typeof import('@/components/UnifiedNotification').showGlobalNotification | undefined;
    try {
      notify = (await import('@/components/UnifiedNotification')).showGlobalNotification;
      if (!isCurrent()) return;
      const response = await invoke<AnkiLibraryListResponse>('list_anki_library_cards', {
        request: { status: 'new', page: 1, pageSize: extraNewCount, sort: 'created' },
      });
      if (!isCurrent()) return;
      const cards = response.items ?? [];
      if (cards.length === 0) {
        notify('info', t('today.learnMoreEmpty'));
        return;
      }
      setLibraryReturnOrigin('today');
      await startBatchSession(
        cards.map((card) => card.id),
        cards.map(toReviewContent),
      );
    } catch {
      if (isCurrent()) notify?.('error', t('today.learnMoreFailed'));
    } finally {
      setExtraBusy(false);
    }
  }, [beginExtraLookup, extraBusy, extraNewCount, startBatchSession, t]);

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
      useFsrsReviewStore.setState({ dailyNewLimit: parsed.newPerDay });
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
    let active = true;
    void loadDue().then(() => {
      if (active) setDueLoaded(true);
    });
    void loadLibrarySnapshot();
    void hydrateLastUndoableReview(PERSISTED_UNDO_WINDOW_MS);
    return () => {
      active = false;
      libraryRequestRef.current += 1;
    };
  }, [loadDue, loadLibrarySnapshot, hydrateLastUndoableReview]);

  // A short learning step can mature within the same study day. The regular
  // rollover timer only covers day boundaries. Refresh only while steps wait.
  useEffect(() => {
    if (!dueLoaded || (!learningWaiting && nextStep == null)) return;
    const refreshWaiting = () => {
      const live = useFsrsReviewStore.getState();
      if (!document.hidden && live.screen === 'today' && !live.loading && !live.ratingBusy) {
        const snapshotId = libraryRequestRef.current;
        void loadDue({ silent: true }).then((loaded) => {
          const waiting = useFsrsReviewStore.getState().dueStats?.learningWaiting;
          const matured = nextStep != null && nextStep <= Date.now();
          if (loaded && snapshotId === libraryRequestRef.current && (matured || (waiting != null && waiting < learningWaiting))) {
            void loadLibrarySnapshot();
          }
        });
      }
    };
    const timer = learningWaiting ? window.setInterval(refreshWaiting, 60_000) : null;
    const stepTimer = nextStep != null
      ? window.setTimeout(refreshWaiting, Math.max(0, nextStep - Date.now()))
      : null;
    const unlisten = registerEventEntries([
      { target: 'document', type: 'visibilitychange', listener: refreshWaiting },
    ]);
    return () => {
      if (timer != null) window.clearInterval(timer);
      if (stepTimer != null) window.clearTimeout(stepTimer);
      unlisten();
    };
  }, [dueLoaded, learningWaiting, nextStep, loadDue, loadLibrarySnapshot]);

  const handleTodayUndo = useCallback(async () => {
    const { showGlobalNotification } = await import('@/components/UnifiedNotification');
    const undone = await undoLastReview();
    if (undone !== false) {
      showGlobalNotification('info', t('session.undone', { defaultValue: 'Undid last rating' }));
      requestFlashcardsDueRefresh();
    } else {
      const live = useFsrsReviewStore.getState();
      if (live.errorKind === 'undo' && live.error) {
        showGlobalNotification('error', live.error);
      }
    }
  }, [undoLastReview, t]);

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
        void loadLibrarySnapshot();
        reloadActivity(true);
      }, 200);
    });
    return () => {
      unsubscribe();
      if (timer != null) window.clearTimeout(timer);
    };
  }, [loadDue, loadLibrarySnapshot, reloadActivity]);


  const streak = useMemo(
    () => stats?.currentStreak ?? (needsActivity && activity.status === 'ready'
      ? computeCurrentStreak(new Set(activity.dayCounts.keys()), (stats?.reviewsToday ?? 0) > 0, { dayRolloverHour })
      : 0),
    [stats?.currentStreak, needsActivity, activity.status, activity.dayCounts, stats?.reviewsToday, dayRolloverHour],
  );

  const doneToday = stats?.reviewsToday ?? 0;
  const todayTarget = doneToday + displayDueCount;
  // 无到期且今日未复习时没有可完成的目标，进度按 0 呈现——
  // 旧实现在 stats 存在时回落到 1，空卡库会显示「100%」这种伪完成态。
  const progress = todayTarget > 0 ? doneToday / todayTarget : 0;
  const progressPercent = Math.round(progress * 100);
  // 一张卡可以多次评分。总数包含所有当前待学卡，按钮只启动已加载的这一批。
  const queueSummary = stats
    ? t('today.queueSummary', { count: doneToday, remaining: displayDueCount })
    : dueCards.length >= DUE_BATCH_LIMIT
      ? t('today.batchCapHint', { count: dueCards.length })
      : t('today.queueOnly', { count: dueCards.length });
  // 旧接口的库存数包含额度外、等待中和暂缓卡，不能用来推算当前待学分类。
  const dueCategory = (count?: number) =>
    loading || !stats ? null : (count ?? (stats.due === 0 ? 0 : null));
  const dueNewCount = dueCategory(stats?.dueNew);
  const dueLearningCount = dueCategory(stats?.dueLearning);
  const dueReviewCount = dueCategory(stats?.dueReview);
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
    needsActivity ? activity.totalCards ?? 0 : 0,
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
  // Hosts without a quick-create action keep the progress overview and library entry.
  const showFirstCard = !loading && libraryEmpty && Boolean(onQuickNewCard);
  const showDoneState = doneToday > 0 && !libraryEmpty && learningWaiting === 0;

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
          {!showFirstCard && <section
            className={cn(
              'wb-fcx-panel wb-fcx-hero',
              isSmallScreen && '!grid !grid-cols-1 !gap-y-3',
            )}
          >
            {!isSmallScreen && !loading && stats && (
              <div className="wb-fcx-hero-ring">
                <ProgressRing
                  value={progress}
                  size={104}
                  strokeWidth={9}
                  aria-label={`${t('today.progressCaption')} ${progressPercent}%`}
                >
                  <span className="wb-fcx-ring-percent">{progressPercent}%</span>
                  <span className="wb-fcx-ring-caption">{t('today.progressCaption')}</span>
                </ProgressRing>
              </div>
            )}
            <div className={cn('wb-fcx-hero-main', isSmallScreen && '!contents')}>
              {!loading && !libraryEmpty && (
                <p className="text-sm font-medium tabular-nums text-foreground">{queueSummary}</p>
              )}
              <div className={cn('wb-fcx-counts', isSmallScreen && '!col-span-full !gap-0')}>
                <div className={cn('wb-fcx-count', isSmallScreen && '!px-2 !py-0.5')} data-tone="due">
                  <div className="wb-fcx-count-label !whitespace-normal [overflow-wrap:anywhere]">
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
                  <div className="wb-fcx-count-label !whitespace-normal [overflow-wrap:anywhere]">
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
                  <div className="wb-fcx-count-label !whitespace-normal [overflow-wrap:anywhere]">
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
              {(loading || dueCards.length > 0) && <div className={cn('wb-fcx-hero-actions', isSmallScreen && 'col-span-full')}>
                <DsButton
                  type="button"
                  variant="primary"
                  disabled={loading || dueCards.length === 0}
                  onClick={() => { setLibraryReturnOrigin('today'); startDueSession(); }}
                  data-testid="fc-today-start-review"
                  className={cn('wb-fcx-cta wb-fcx-cta-primary', compactContainer && '!w-full justify-center')}
                >
                  <Play size={16} weight="fill" />
                  {loading
                    ? t('today.startReview')
                    : t(doneToday > 0 ? 'today.continueStudy' : 'today.startStudy', { count: dueCards.length })}
                </DsButton>
              </div>}
              <div className={cn('wb-fcx-hero-meta', isSmallScreen && 'col-span-full')}>
                {!loading && streak > 0 ? (
                  <span className="wb-fcx-chip" title={t('today.streakHint')}>
                    <Fire size={13} weight="fill" />
                    {t('today.streak', { count: streak })}
                  </span>
                ) : null}
                {loading ? null : knownTotalCards > 0 && (dueCards.length > 0 || (unscheduledOnlyCount > 0 && !showDoneState)) ? (
                  <DsButton
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setScreen('library')}
                    data-testid="fc-today-open-library"
                    aria-label={t('today.goLibrary')}
                    title={t('today.goLibrary')}
                    className="!h-11 lg:!h-7 gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground"
                  >
                    <Books size={13} weight="duotone" aria-hidden="true" />
                    {t('today.libSummary', { count: knownTotalCards })}
                    <CaretRight size={11} className="opacity-60" aria-hidden="true" />
                  </DsButton>
                ) : knownTotalCards > 0 ? (
                  <span className="wb-fcx-chip">
                    <Books size={13} aria-hidden="true" />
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
                  {t('today.batchCapHint', { count: dueCards.length })}
                </p>
              ) : null}
              {!loading && nextStep != null ? (
                <p className={cn('wb-fcx-panel-sub tabular-nums', isSmallScreen && 'col-span-full')}>
                  {t('today.learningAheadHint', {
                    count: earlySteps.length,
                    time: stepTime(nextStep),
                  })}
                </p>
              ) : null}
              {!loading && (backlogReview > 0 || backlogNew > 0 || (learningWaiting > 0 && dueCards.length > 0)) ? (
                <p className={cn('wb-fcx-panel-sub', isSmallScreen && 'col-span-full')}>
                  {[
                    backlogReview > 0 ? t('today.backlogHint', { count: backlogReview }) : null,
                    backlogNew > 0 ? t('today.newBacklogHint', { count: backlogNew }) : null,
                    learningWaiting > 0 && dueCards.length > 0 ? t('today.learningWaitingHint', { count: learningWaiting }) : null,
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
          </section>}

          {dueLoaded && <ExamReadinessHud variant="mobile-banner" />}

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
                        : learningWaiting > 0 ? t('today.learningWaitingHint', { count: learningWaiting })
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
                        : learningWaiting > 0 ? t('today.waitingRefresh')
                        : showDoneState
                          ? t('today.allDoneHint')
                          : knownTotalCards > 0
                            ? t('learningHub:flashcardsToday.hasCardsNoneDueHint', {
                                count: knownTotalCards,
                                defaultValue: 'You have {{count}} cards in your library with nothing due today. Browse your library or adjust your daily new-card limit anytime.',
                              })
                            : t('today.emptyHint')}
                  </p>
                </div>
                <div className="wb-fcx-empty-actions">
                  {showFirstCard ? (
                    <DsButton
                      type="button"
                      variant="primary"
                      className="wb-fcx-empty-cta wb-fcx-cta-primary text-sm"
                      data-testid="fc-today-first-card"
                      onClick={onQuickNewCard}
                    >
                      <Plus size={16} />
                      {t('library.create.new')}
                    </DsButton>
                  ) : null}
                  <DsButton
                    type="button"
                    variant={unscheduledOnlyCount > 0 || (libraryEmpty && !showFirstCard) ? 'primary' : 'default'}
                    onClick={() => setScreen('library')}
                    className={cn(
                      'wb-fcx-empty-cta text-sm',
                      (unscheduledOnlyCount > 0 || (libraryEmpty && !showFirstCard)) && 'wb-fcx-cta-primary',
                    )}
                  >
                    <Books size={15} weight="duotone" />
                    {unscheduledOnlyCount > 0 && !showDoneState
                      ? t('today.goEnqueue', { defaultValue: 'Add to review' })
                      : t('today.goLibrary')}
                  </DsButton>
                  {!libraryEmpty && <DsButton
                    type="button"
                    variant="ghost"
                    onClick={() => setScreen('settings')}
                    className="wb-fcx-empty-cta text-sm"
                  >
                    <ChartBar size={15} weight="duotone" />
                    {t('today.goStats')}
                  </DsButton>}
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
                      className="wb-fc-row flex items-center !p-0 transition-colors duration-150 hover:bg-foreground/[0.025] motion-reduce:transition-none"
                      data-agent-entity={`flashcards:${card.id}`}
                    >
                      <DsButton
                        type="button"
                        variant="ghost"
                        onClick={() => { setLibraryReturnOrigin('today'); startDueSession(card.id); }}
                        data-testid={`fc-today-upnext-card-${card.id}`}
                        className="!h-auto min-h-[44px] min-w-0 flex-1 rounded-none border-0 px-3 py-2.5 text-left font-normal sm:px-3.5"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="wb-fc-row-front flex items-center gap-2">
                            <span className="min-w-0 truncate">
                              {cardDisplayFront(card)
                                ? <CardMathText text={cardDisplayFront(card)} inline allowBasicHtml />
                                : t('card.untitled')}
                            </span>
                          </div>
                          {(card.learningDueMs != null || cardMedia.imageCount > 0 || cardMedia.audioCount > 0 || visibleTags.length > 0) ? (
                            <div className="wb-fc-tags">
                              {card.learningDueMs != null ? (
                                <span className="wb-fc-tag tabular-nums">
                                  {t('today.earlyAt', { time: stepTime(card.learningDueMs) })}
                                </span>
                              ) : null}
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
                      </DsButton>
                      <DsButton
                        type="button"
                        variant="ghost"
                        onClick={() => { setLibraryReturnOrigin('today'); startDueSession(card.id, 'single'); }}
                        aria-label={t('today.onlyThisAria', { front: cardDisplayFront(card) || t('card.untitled') })}
                        className="min-h-[44px] shrink-0 gap-1 px-2 text-xs font-normal text-muted-foreground hover:text-primary"
                      >
                        <Play size={13} weight="fill" aria-hidden="true" />
                        {t('today.onlyThis')}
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
