/**
 * 闪卡应用主界面 — 今日 / 库 / 统计 三屏 + 复习会话
 *
 * 屏幕切换带轻量过渡（transform/opacity，尊重 reduced-motion）；
 * 今日 tab 显示到期数 badge。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Books, ChartBar, Lightning, SlidersHorizontal } from '@phosphor-icons/react';
import { useMobileHeader } from '@/components/layout/MobileHeaderContext';
import { useMobileLayoutSafe } from '@/components/layout/MobileLayoutContext';
import { MobileSlidingLayout } from '@/components/layout/MobileSlidingLayout';
import {
  mobileDrawerNavRowClassName,
  mobileDrawerRowIconWrapClassName,
  mobileDrawerRowTitleClassName,
  mobileDrawerSectionLabelClassName,
} from '@/components/layout/mobileDrawerStyles';
import { DsButton } from '@/components/ui/DsButton';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { isMobilePlatform } from '@/utils/platform';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { useDesktopHeader, useHasDesktopHeaderHost } from '@/components/layout/DesktopHeaderContext';
import {
  CardsHubDesktopNav,
  CARDS_HUB_SELECT_SCREEN_EVENT,
  consumePendingCardsHubScreen,
  type CardsHubReviewScreen,
} from '@/components/layout/CardsHubDesktopNav';
import { getAppKernel } from '@/ui-kernel/bootstrap';
import { BACK_PRIORITY, registerVisibilityGuardedBackHandler } from '@/app/navigation/androidBackCoordinator';
import { FlashcardsMobileChromeContext, type FlashcardsMobileChrome } from './useFlashcardsMobileChrome';
import {
  ImageOcclusionBuilderModal,
  type OpenImageOcclusionBuilderDetail,
} from './occlusion/ImageOcclusionBuilderModal';
import { TodayScreen } from './screens/TodayScreen';
import { LibraryScreen } from './screens/LibraryScreen';
import { ReviewSessionScreen } from './screens/ReviewSessionScreen';
import { StatisticsScreen } from './screens/StatisticsScreen';
import { SchedulerSettingsScreen } from './screens/SchedulerSettingsScreen';
import {
  useFsrsReviewStore,
  type FlashcardsScreen,
} from './store/fsrsReviewStore';
import { subscribeFlashcardsDueRefresh } from './events';
import { findLibraryCard } from './cardSource';
import { useLatestCardLookup } from './hooks/useLatestCardLookup';
import { toReviewContent } from './library/libraryView';
import { StudyPreview } from './review/StudyPreview';
import './flashcards.css';
import './flashcards-dashboard.css';

const TABS: Array<{
  id: Exclude<FlashcardsScreen, 'session'>;
  icon: React.ReactNode;
  labelKey: string;
}> = [
  { id: 'today', icon: <Lightning size={16} weight="duotone" />, labelKey: 'tabs.today' },
  { id: 'library', icon: <Books size={16} weight="duotone" />, labelKey: 'tabs.library' },
  { id: 'settings', icon: <ChartBar size={16} weight="duotone" />, labelKey: 'tabs.statistics' },
  { id: 'scheduler', icon: <SlidersHorizontal size={16} weight="duotone" />, labelKey: 'tabs.settings' },
];

export interface FlashcardsAppProps {
  launchPayload?: unknown;
  /** 工作台窗口/标签页是否处于前台；缺省保持独立宿主兼容。 */
  isActive?: boolean;
  /** 学习桌面窗口内嵌入态（不接管经典壳桌面顶栏与跨视图单层导航） */
  embedded?: boolean;
}

export const FlashcardsApp: React.FC<FlashcardsAppProps> = ({
  launchPayload,
  isActive = true,
  embedded = false,
}) => {
  const { t } = useTranslation(['flashcards', 'sidebar']);
  const { isSmallScreen } = useBreakpoint();
  const mobileLayout = useMobileLayoutSafe();
  // 在桌面学习桌面（viewport >= 768px）的窄窗/平板 768×1024 最大化窗内，MobileSlidingLayout 不会渲染
  // MobileInFlowHeader；此时必须沿用顶部 4 页签栏，而非按容器宽误切到无顶栏的移动端分支。
  const useMobileChrome = mobileLayout ? mobileLayout.isMobile : isSmallScreen;
  // Keep the same parent for the review editor and library composer when a
  // phone rotates into the wide shell. Only the drawer and header change.
  const keepSlidingLayout = useMobileChrome || (!embedded && isMobilePlatform());
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [mobileChrome, setMobileChrome] = useState<FlashcardsMobileChrome | null>(null);
  const [pendingComposerRequest, setPendingComposerRequest] = useState<{
    mode: 'basic' | 'cloze' | 'occlusion';
    detail?: OpenImageOcclusionBuilderDetail;
  } | null>(null);
  const [schedulerFocusField, setSchedulerFocusField] = useState<'newPerDay' | undefined>(undefined);
  const rootRef = useRef<HTMLDivElement>(null);
  const reviewOrigin = useRef<Exclude<FlashcardsScreen, 'session'>>('today');
  const toggleSidebar = useCallback(() => setSidebarOpen((open) => !open), []);
  const screen = useFsrsReviewStore((s) => s.screen);
  const [linkedCard, setLinkedCard] = useState<ReturnType<typeof toReviewContent> | null>(null);
  const beginCardLookup = useLatestCardLookup(screen);
  const setScreen = useFsrsReviewStore((s) => s.setScreen);
  const applyLaunchPayload = useFsrsReviewStore((s) => s.applyLaunchPayload);
  const dueTotal = useFsrsReviewStore((s) => s.dueTotal);
  const endSession = useFsrsReviewStore((s) => s.endSession);
  const openSchedulerSettings = useCallback((focusField?: 'newPerDay') => {
    setSchedulerFocusField(focusField === 'newPerDay' ? 'newPerDay' : undefined);
    if (screen === 'session') endSession();
    setScreen('scheduler');
  }, [endSession, screen, setScreen]);
  const consumeSchedulerFocusField = useCallback(() => {
    setSchedulerFocusField(undefined);
  }, []);
  const handleQuickNewCard = useCallback(() => {
    setPendingComposerRequest({ mode: 'basic' });
    setScreen('library');
  }, [setScreen]);
  const consumePendingOpenComposer = useCallback(() => {
    setPendingComposerRequest(null);
  }, []);
  const handleInlineOcclusionOpen = useCallback((detail: OpenImageOcclusionBuilderDetail) => {
    setPendingComposerRequest({ mode: 'occlusion', detail });
    if (screen === 'session') endSession();
    setScreen('library');
    return true;
  }, [endSession, screen, setScreen]);

  useEffect(() => {
    if (screen !== 'session') reviewOrigin.current = screen;
  }, [screen]);

  // 常驻监听到期队列刷新事件：停留在「库 / 统计 / 设置」新建或编辑卡片时，
  // 顶栏「今日」Tab 的到期角标也能实时同步（TodayScreen 自身已负责 today 屏同步）。
  useEffect(() => {
    let timer: number | null = null;
    const unsubscribe = subscribeFlashcardsDueRefresh(() => {
      if (timer != null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        const current = useFsrsReviewStore.getState();
        if (current.screen !== 'today' && current.screen !== 'session') {
          void current.loadDue();
        }
      }, 200);
    });
    return () => {
      unsubscribe();
      if (timer != null) window.clearTimeout(timer);
    };
  }, []);
  const exitReview = useCallback(() => {
    endSession();
    setScreen(reviewOrigin.current);
  }, [endSession, setScreen]);

  const hasDesktopHeaderHost = useHasDesktopHeaderHost();
  const useClassicDesktopHeader = !useMobileChrome && !embedded && hasDesktopHeaderHost;

  useEffect(() => {
    if (embedded) return;
    try {
      const raw = window.sessionStorage.getItem('flashcards.pendingLaunchPayload');
      if (raw) {
        window.sessionStorage.removeItem('flashcards.pendingLaunchPayload');
        applyLaunchPayload(JSON.parse(raw));
      }
    } catch {
      // ignore storage/parse errors
    }
    const pending = consumePendingCardsHubScreen();
    if (pending) {
      if (screen === 'session') endSession();
      if (pending === 'compose') handleQuickNewCard();
      else setScreen(pending);
    }
  }, [applyLaunchPayload, embedded, endSession, screen, setScreen, handleQuickNewCard]);

  useEventRegistry(
    !embedded
      ? [
          {
            target: 'window',
            type: 'flashcards:apply-launch-payload',
            listener: (event) => {
              const payload = (event as CustomEvent<unknown>).detail;
              if (payload && typeof payload === 'object') {
                try {
                  window.sessionStorage.removeItem('flashcards.pendingLaunchPayload');
                } catch {
                  // ignore
                }
                applyLaunchPayload(payload);
              }
            },
          },
          {
            target: 'window',
            type: CARDS_HUB_SELECT_SCREEN_EVENT,
            listener: (event) => {
              const targetScreen = (event as CustomEvent<{ screen?: CardsHubReviewScreen | 'compose' }>).detail?.screen;
              if (
                targetScreen === 'compose'
                || targetScreen === 'today'
                || targetScreen === 'library'
                || targetScreen === 'settings'
                || targetScreen === 'scheduler'
              ) {
                consumePendingCardsHubScreen();
                if (screen === 'session') endSession();
                if (targetScreen === 'compose') handleQuickNewCard();
                else setScreen(targetScreen);
              }
            },
          },
        ]
      : [],
    [embedded, screen, endSession, setScreen, handleQuickNewCard],
  );
  const screenTitle = screen === 'session'
    ? t('flashcards:session.title', { defaultValue: t('sidebar:navigation.cards_hub.review', { defaultValue: '复习' }) })
    : screen === 'scheduler'
      ? t('flashcards:tabs.settings')
      : t(`flashcards:tabs.${screen === 'settings' ? 'statistics' : screen}`);

  useDesktopHeader(
    'flashcards',
    {
      breadcrumbs: screen === 'session'
        ? [
            {
              id: 'fc-root',
              label: t('sidebar:navigation.flashcards', { defaultValue: '闪卡' }),
              onClick: exitReview,
            },
            { id: 'fc-session', label: screenTitle },
          ]
        : [
            {
              id: 'fc-root',
              label: t('sidebar:navigation.flashcards', { defaultValue: '闪卡' }),
            },
            { id: `fc-${screen}`, label: screenTitle },
          ],
    },
    [t, screen, screenTitle, exitReview],
    useClassicDesktopHeader && isActive,
  );

  const onBack = mobileChrome?.onBack;
  useMobileHeader('flashcards', {
    title: mobileChrome?.title ?? t(
      screen === 'settings'
        ? 'statistics.title'
        : screen === 'scheduler'
          ? 'settings.scheduler.title'
          : `${screen}.title`,
    ),
    subtitle: mobileChrome?.subtitle,
    rightActions: mobileChrome?.rightActions,
    showMenu: !onBack,
    showBackArrow: Boolean(onBack),
    onMenuClick: onBack ?? toggleSidebar,
  }, [t, screen, mobileChrome, onBack, toggleSidebar, isActive], isActive && useMobileChrome);

  useEffect(() => {
    if (!useMobileChrome || !isActive || !onBack) return;
    return registerVisibilityGuardedBackHandler(rootRef, () => {
      onBack();
      return true;
    }, BACK_PRIORITY.view);
  }, [useMobileChrome, isActive, onBack]);

  useEffect(() => {
    applyLaunchPayload(launchPayload);
  }, [applyLaunchPayload, launchPayload]);

  useEffect(() => {
    const kernel = getAppKernel();
    if (!kernel?.anchors) return;
    return kernel.anchors.registerAnchorRevealHandler('custom', {
      canHandle: (anchor) => {
        if (anchor.namespace !== 'flashcard' || !anchor.resourceId) return false;
        const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
        const isFocused = Boolean(activeEl && rootRef.current?.contains(activeEl));
        return isFocused || isActive ? 'exact-focused' : 'exact-mounted';
      },
      reveal: async (anchor, { signal }) => {
        const id = anchor.resourceId?.trim();
        if (anchor.namespace !== 'flashcard' || !id || signal?.aborted) return false;
        // Following a backlink must not enroll a card or discard a running review.
        const isCurrent = beginCardLookup();
        const card = await findLibraryCard(id).catch(() => null);
        if (!isCurrent() || signal?.aborted || card?.id !== id) return false;
        setLinkedCard(toReviewContent(card));
        return true;
      },
    });
  }, [beginCardLookup, isActive]);

  const content = screen === 'session' ? (
    <div key="session" className="wb-fcx-screen-anim flex min-h-0 flex-1 flex-col">
      <ReviewSessionScreen isActive={isActive && !linkedCard} onExit={useMobileChrome ? exitReview : undefined} />
    </div>
  ) : (
    <>
      {!useMobileChrome && (
        useClassicDesktopHeader ? (
          <CardsHubDesktopNav
            activeSection={screen}
            dueTotal={dueTotal}
            onSelectReviewScreen={setScreen}
          />
        ) : (
          <nav className="wb-fc-nav" aria-label={t('tabs.nav')}>
            {TABS.map((tab) => {
              const active = screen === tab.id;
              const showDueBadge = tab.id === 'today' && dueTotal > 0;
              return (
                <DsButton
                  key={tab.id}
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid={`fc-tab-${tab.id}`}
                  onClick={() => setScreen(tab.id)}
                  className="wb-fc-tab wb-fcx-tab !h-auto min-h-0 !rounded-b-none !border-x-0 !border-t-0 !bg-transparent hover:!bg-transparent"
                  data-active={active ? 'true' : undefined}
                  aria-current={active ? 'page' : undefined}
                >
                  {tab.icon}
                  {t(tab.labelKey)}
                  {showDueBadge ? (
                    <span className="wb-fcx-tab-badge" aria-hidden="true">
                      {dueTotal > 99 ? '99+' : dueTotal}
                    </span>
                  ) : null}
                </DsButton>
              );
            })}
          </nav>
        )
      )}
      <div className="wb-fc-body">
        <div key={screen} className="wb-fcx-screen-anim">
          {screen === 'today' ? (
            <TodayScreen
              onQuickNewCard={handleQuickNewCard}
              onOpenSchedulerSettings={openSchedulerSettings}
            />
          ) : null}
          {screen === 'library' ? (
            <LibraryScreen
              isActive={isActive && !linkedCard}
              autoOpenComposer={Boolean(pendingComposerRequest)}
              autoOpenComposerMode={pendingComposerRequest?.mode}
              autoOpenOcclusionDetail={pendingComposerRequest?.detail}
              onAutoOpenComposerConsumed={consumePendingOpenComposer}
            />
          ) : null}
          {screen === 'settings' ? (
            <StatisticsScreen onOpenSchedulerSettings={openSchedulerSettings} />
          ) : null}
          {screen === 'scheduler' ? (
            <SchedulerSettingsScreen
              initialFocusField={schedulerFocusField}
              onInitialFocusConsumed={consumeSchedulerFocusField}
            />
          ) : null}
        </div>
      </div>
    </>
  );

  const mobileSidebar = (
    <nav className="min-h-0 space-y-0.5 pb-1 pt-1 text-foreground" aria-label={t('tabs.nav')}>
      <span className={mobileDrawerSectionLabelClassName}>{t('sidebar:navigation.flashcards')}</span>
      {TABS.map((tab) => (
        <DsButton
          key={tab.id}
          variant="ghost"
          className={mobileDrawerNavRowClassName(screen === tab.id)}
          aria-current={screen === tab.id ? 'page' : undefined}
          onClick={() => {
            if (screen === 'session') endSession();
            setScreen(tab.id);
            setSidebarOpen(false);
          }}
        >
          <span className={mobileDrawerRowIconWrapClassName}>{tab.icon}</span>
          <span className={mobileDrawerRowTitleClassName}>{t(tab.labelKey)}</span>
          {tab.id === 'today' && dueTotal > 0 ? (
            <span className="text-xs text-muted-foreground" aria-hidden="true">
              {dueTotal > 99 ? '99+' : dueTotal}
            </span>
          ) : null}
        </DsButton>
      ))}
    </nav>
  );

  return (
    <div ref={rootRef} className="wb-fc-root flex flex-col overflow-hidden" data-flashcards-app>
      <FlashcardsMobileChromeContext.Provider value={useMobileChrome && isActive ? setMobileChrome : null}>
        {keepSlidingLayout ? (
          <MobileSlidingLayout
            sidebar={useMobileChrome ? (sidebarOpen ? mobileSidebar : <div aria-hidden="true" />) : null}
            sidebarWidth={useMobileChrome ? 'auto' : 0}
            sidebarOpen={useMobileChrome && sidebarOpen}
            onSidebarOpenChange={setSidebarOpen}
            // Subpages own back navigation; review cards own swipe-to-rate gestures.
            enableGesture={useMobileChrome && screen !== 'session' && !onBack}
            showSidebarAppNavigation
            showContentOverlay
            className="flex-1"
          >
            <div className="flex h-full min-h-0 flex-col">{content}</div>
          </MobileSlidingLayout>
        ) : content}
      </FlashcardsMobileChromeContext.Provider>
      {isActive && linkedCard && (
        <StudyPreview key={linkedCard.id} cards={[linkedCard]} onClose={() => setLinkedCard(null)} />
      )}
      <ImageOcclusionBuilderModal
        isActive={isActive}
        onInlineOpenRequest={handleInlineOcclusionOpen}
      />
    </div>
  );
};

export default FlashcardsApp;
