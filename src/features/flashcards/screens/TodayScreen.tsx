/**
 * 今日屏 — 复习驾驶舱：进度环 + 队列计数 + streak + 到期预览。
 * 数据源：fsrs_get_due / fsrs_get_stats（真实后端聚合）+ 复习活动前端近似。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import {
  ArrowClockwise,
  Books,
  ChartBar,
  CheckCircle,
  Fire,
  Image as ImageIcon,
  ImageSquare,
  Lightning,
  Play,
  Plus,
  SpeakerHigh,
} from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { ExamReadinessHud } from '@/components/exam-sprint';
import { cn } from '@/utils/cn';
import { cardDisplayFront, getVisibleCardTags } from '../cardDisplay';
import { CardMathText, summarizeCardMedia } from '../cardMathPreview';
import { toReviewContent } from '../library/libraryView';
import { setLibraryReturnOrigin } from '../library/libraryViewState';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import type { AnkiLibraryDeckCount, AnkiLibraryListResponse, FsrsStats } from '@/types';
import { useFsrsReviewStore } from '../store/fsrsReviewStore';
import { DeckReviewPanel } from '../components/DeckReviewPanel';
import { subscribeFlashcardsDueRefresh } from '../events';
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
  const { t } = useTranslation('flashcards');
  const { isSmallScreen } = useBreakpoint();
  const dueCards = useFsrsReviewStore((s) => s.dueCards);
  const dueTotal = useFsrsReviewStore((s) => s.dueTotal);
  const loading = useFsrsReviewStore((s) => s.loading);
  const error = useFsrsReviewStore((s) => s.error);
  const loadDue = useFsrsReviewStore((s) => s.loadDue);
  const startDueSession = useFsrsReviewStore((s) => s.startDueSession);
  const startBatchSession = useFsrsReviewStore((s) => s.startBatchSession);
  const setScreen = useFsrsReviewStore((s) => s.setScreen);
  const dayRolloverHour = useFsrsReviewStore((s) => s.dayRolloverHour);

  const [stats, setStats] = useState<FsrsStats | null>(null);
  const [extraBusy, setExtraBusy] = useState(false);
  const statsRequestRef = useRef(0);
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

  // 新生成的卡默认停在卡片库「待入队」，不进复习统计：单独取卡片库总数，
  // 否则有卡却显示「卡片库还是空的」，学习者以为卡片丢了。同一请求顺带取牌组计数。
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
    return () => {
      statsRequestRef.current += 1;
      libraryRequestRef.current += 1;
    };
  }, [loadDue, loadStats, loadLibrarySnapshot]);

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
        reloadActivity(true);
      }, 200);
    });
    return () => {
      unsubscribe();
      if (timer != null) window.clearTimeout(timer);
    };
  }, [loadDue, loadStats, loadLibrarySnapshot, reloadActivity]);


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
  const pendingEnqueue = stats != null && effectiveLibraryTotal != null
    ? Math.max(0, effectiveLibraryTotal - stats.total)
    : 0;
  // 卡库为空：必须等卡片库计数真正落定且确认为 0，严禁在 libraryTotal === null 加载竞态期误判为空
  const libraryEmpty =
    stats != null &&
    stats.total === 0 &&
    effectiveLibraryTotal !== null &&
    effectiveLibraryTotal === 0 &&
    pendingEnqueue === 0;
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
          <ExamReadinessHud variant="mobile-banner" />
          <section className="wb-fcx-panel wb-fcx-hero">
            <div className="wb-fcx-hero-ring">
              <ProgressRing
                value={progress}
                size={isSmallScreen ? 64 : 104}
                strokeWidth={isSmallScreen ? 5 : 9}
                aria-label={t('today.ringDone', {
                  done: doneToday,
                  remaining: displayDueCount,
                })}
              >
                <span className="wb-fcx-ring-percent">{progressPercent}%</span>
                <span className="wb-fcx-ring-caption">{t('today.progressCaption')}</span>
              </ProgressRing>
            </div>
            <div className="wb-fcx-hero-main">
              <div className="wb-fcx-counts">
                <div className="wb-fcx-count" data-tone="due">
                  <div className="wb-fcx-count-label">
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
                <div className="wb-fcx-count" data-tone="new">
                  <div className="wb-fcx-count-label">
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
                <div className="wb-fcx-count" data-tone="learning">
                  <div className="wb-fcx-count-label">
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
              <div className="wb-fcx-hero-actions">
                <DsButton
                  type="button"
                  variant="primary"
                  disabled={loading || dueCards.length === 0}
                  onClick={() => { setLibraryReturnOrigin('today'); startDueSession(); }}
                  data-testid="fc-today-start-review"
                  className="wb-fcx-cta"
                >
                  <Play size={16} weight="fill" />
                  {t('today.startReview')}
                </DsButton>
                {streak > 0 ? (
                  <span className="wb-fcx-chip" title={t('today.streakHint')}>
                    <Fire size={13} weight="fill" />
                    {t('today.streak', { count: streak })}
                  </span>
                ) : null}
                {activity.status === 'ready' && activity.totalCards != null ? (
                  <span className="wb-fcx-chip" data-tone="muted">
                    <Books size={13} weight="duotone" />
                    {t('today.libSummary', { count: activity.totalCards })}
                  </span>
                ) : null}
              </div>
              {!loading && batchCapped ? (
                <p className="wb-fcx-panel-sub">
                  {t('today.batchCapHint', { n: dueCards.length })}
                </p>
              ) : null}
              {!loading && (backlogReview > 0 || backlogNew > 0 || learningWaiting > 0) ? (
                <p className="wb-fcx-panel-sub">
                  {[
                    backlogReview > 0 ? t('today.backlogHint', { count: backlogReview }) : null,
                    backlogNew > 0 ? t('today.newBacklogHint', { count: backlogNew }) : null,
                    learningWaiting > 0 ? t('today.learningWaitingHint', { count: learningWaiting }) : null,
                  ].filter(Boolean).join(' · ')}
                </p>
              ) : null}
              {!loading && extraNewCount > 0 ? (
                <div className="mt-2 flex flex-wrap items-center gap-2" data-testid="fc-today-learn-more">
                  <DsButton
                    type="button"
                    variant="default"
                    size="sm"
                    disabled={extraBusy}
                    onClick={() => void learnExtraNew()}
                    className="rounded-xl border-primary/35 bg-primary/12 px-3 font-medium text-primary hover:bg-primary/20"
                  >
                    <Play size={13} weight="fill" aria-hidden="true" />
                    {t('today.learnMore', { count: extraNewCount })}
                  </DsButton>
                  <DsButton
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => (
                      onOpenSchedulerSettings
                        ? onOpenSchedulerSettings('newPerDay')
                        : setScreen('scheduler')
                    )}
                    className="rounded-xl border-border/65 bg-background/50 px-3 text-muted-foreground hover:bg-muted/40 hover:text-foreground"
                  >
                    {t('today.adjustDailyLimit')}
                  </DsButton>
                </div>
              ) : null}
            </div>
          </section>

          {!loading ? <DeckReviewPanel decks={decks} /> : null}

          {loading ? (
            <div className="wb-fc-list">
              <div className="wb-fc-loading">
                {t('today.loading')}
              </div>
            </div>
          ) : dueCards.length === 0 ? (
            <div className="wb-fc-list wb-fcx-empty-section">
              <div className="wb-fc-empty gap-3" data-state={libraryEmpty ? 'library-empty' : pendingEnqueue > 0 && !showDoneState ? 'pending-enqueue' : showDoneState ? 'done' : 'idle'}>
                <div className="wb-fcx-empty-icon" data-tone={showDoneState ? 'done' : 'idle'}>
                  {showDoneState
                    ? <CheckCircle size={28} weight="duotone" />
                    : <Lightning size={28} weight="duotone" />}
                </div>
                <div className="space-y-1">
                  <p className="font-medium text-foreground">
                    {libraryEmpty
                      ? t('today.libraryEmpty')
                      : pendingEnqueue > 0 && !showDoneState
                        ? t('today.pendingEnqueue', {
                            count: pendingEnqueue,
                            defaultValue: '{{count}} new cards are not in review yet',
                          })
                        : showDoneState ? t('today.allDone') : t('today.empty')}
                  </p>
                  <p className="mx-auto max-w-md text-xs text-muted-foreground">
                    {libraryEmpty
                      ? t('today.libraryEmptyHint')
                      : pendingEnqueue > 0 && !showDoneState
                        ? t('today.pendingEnqueueHint', {
                            defaultValue: 'Newly generated cards wait in the library inbox. Add them to review to see them in your daily queue.',
                          })
                        : showDoneState
                          ? t('today.allDoneHint', {
                              count: doneToday,
                              defaultValue: t('today.emptyHint'),
                            })
                          : t('today.emptyHint')}
                  </p>
                </div>
                <div className="wb-fcx-empty-actions">
                  <DsButton
                    type="button"
                    variant={libraryEmpty || pendingEnqueue > 0 ? 'primary' : 'default'}
                    onClick={() => setScreen('library')}
                    className="wb-fcx-empty-cta text-sm"
                  >
                    <Books size={15} weight="duotone" />
                    {pendingEnqueue > 0 && !showDoneState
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
