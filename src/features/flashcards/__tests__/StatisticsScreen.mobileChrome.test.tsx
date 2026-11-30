import React, { useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const statsMocks = vi.hoisted(() => ({
  getFsrsStats: vi.fn(async () => ({
    total: 12,
    due: 3,
    newCount: 4,
    learning: 2,
    review: 6,
    relearning: 0,
    suspended: 0,
    reviewsToday: 5,
  })),
  invoke: vi.fn(async (cmd: string) => {
    if (cmd === 'fsrs_get_due') return [];
    if (cmd === 'fsrs_get_stats') {
      return {
        total: 12,
        due: 3,
        newCount: 4,
        learning: 2,
        review: 6,
        relearning: 0,
        suspended: 0,
        reviewsToday: 5,
      };
    }
    if (cmd === 'list_anki_library_cards') return { items: [], total: 0, decks: [] };
    return null;
  }),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: statsMocks.invoke }));
vi.mock('@/utils/chatApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/chatApi')>();
  return {
    ...actual,
    getFsrsStats: statsMocks.getFsrsStats,
  };
});
vi.mock('@/hooks/useBreakpoint', () => ({
  useBreakpoint: () => ({ isSmallScreen: true }),
  usePhoneLandscape: () => false,
}));
vi.mock('@/hooks/useEventRegistry', () => ({ useEventRegistry: vi.fn() }));
vi.mock('@/ui-kernel/bootstrap', () => ({ getAppKernel: () => null }));
vi.mock('@/app/navigation/androidBackCoordinator', () => ({
  BACK_PRIORITY: { view: 1, overlay: 2 },
  registerVisibilityGuardedBackHandler: () => () => undefined,
}));
vi.mock('@/components/exam-sprint', () => ({ ExamReadinessHud: () => null }));
vi.mock('@/components/custom-scroll-area', () => ({
  CustomScrollArea: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}));
vi.mock('@/components/layout/MobileSlidingLayout', async () => {
  const { MobileInFlowHeader } = await import('@/components/layout/UnifiedMobileHeader');
  return {
    MobileSlidingLayout: ({ children }: { children: React.ReactNode }) => (
      <div data-testid="mobile-sliding-layout">
        <MobileInFlowHeader />
        {children}
      </div>
    ),
  };
});
vi.mock('../hooks/useReviewActivity', () => ({
  useReviewActivity: () => ({
    status: 'ready',
    source: 'stats',
    dayCounts: new Map(),
    ratingCounts: { 1: 0, 2: 0, 3: 0, 4: 0 },
    ratedTotal: 0,
    totalCards: 12,
    sampledCards: 12,
    truncated: false,
    scheduledForecast: null,
    reload: vi.fn(),
  }),
  computeCurrentStreak: () => 0,
  computeBestStreak: () => 0,
}));
vi.mock('../components/MemoryCurvePanel', () => ({
  MemoryCurvePanel: () => <div data-testid="memory-curve-stub" />,
}));
vi.mock('../components/RetentionInsightsPanel', () => ({
  RetentionInsightsPanel: () => <div data-testid="retention-insights-stub" />,
}));
vi.mock('../components/ReviewHeatmap', () => ({
  ReviewHeatmap: () => <div data-testid="review-heatmap-stub" />,
}));
vi.mock('../components/SchedulerSettingsSection', () => ({
  SchedulerSettingsSection: ({ initialFocusField }: { initialFocusField?: unknown }) => (
    <div
      data-testid="scheduler-settings-stub"
      data-initial-focus={initialFocusField === undefined ? 'none' : String(initialFocusField)}
    />
  ),
}));
vi.mock('../occlusion/ImageOcclusionBuilderModal', () => ({
  ImageOcclusionBuilderModal: () => null,
  openImageOcclusionBuilder: vi.fn(),
}));
vi.mock('react-i18next', () => {
  const table: Record<string, string> = {
    'sidebar:navigation.flashcards': 'Flashcards',
    'tabs.nav': 'Flashcards navigation',
    'tabs.today': 'Today',
    'tabs.library': 'Library',
    'tabs.statistics': 'Statistics',
    'tabs.settings': 'Settings',
    'today.title': 'Today',
    'statistics.title': 'Statistics',
    'statistics.overview': 'Overview',
    'statistics.loading': 'Loading...',
    'statistics.reviewsToday': 'Reviews today',
    'statistics.availableToday': 'Due',
    'statistics.new': 'New',
    'statistics.learning': 'Learning',
    'statistics.review': 'Review',
    'statistics.relearning': 'Relearning',
    'statistics.suspended': 'Suspended',
    'statistics.total': 'Total',
    'settings.scheduler.title': 'Scheduler Settings',
    'common:mobile_header.open_sidebar': 'Open sidebar',
    'common:mobile_header.back': 'Back',
    'common:navigation_label': 'Navigation',
  };
  const mockT = (key: string, opts?: Record<string, unknown> | string) => {
    if (table[key]) return table[key];
    if (typeof opts === 'string') return opts;
    if (opts && typeof opts.defaultValue === 'string') return opts.defaultValue;
    return key;
  };
  const mockI18n = { language: 'en-US' };
  const result = { t: mockT, i18n: mockI18n };
  return {
    useTranslation: () => result,
    initReactI18next: { type: '3rdParty', init: () => undefined },
  };
});

import {
  MobileHeaderActiveViewSync,
  MobileHeaderProvider,
} from '@/components/layout/MobileHeaderContext';
import { FlashcardsApp } from '../FlashcardsApp';
import { StatisticsScreen } from '../screens/StatisticsScreen';
import { useFsrsReviewStore } from '../store/fsrsReviewStore';
import {
  FlashcardsMobileChromeContext,
  type FlashcardsMobileChrome,
} from '../useFlashcardsMobileChrome';

describe('StatisticsScreen mobile chrome stability (React #185 regression)', () => {
  beforeEach(() => {
    statsMocks.getFsrsStats.mockClear();
    statsMocks.invoke.mockClear();
    useFsrsReviewStore.setState({
      screen: 'today',
      dueCards: [],
      dueTotal: 0,
      queue: [],
      queueIndex: 0,
      loading: false,
      error: null,
      errorKind: null,
    });
  });

  it('switches from Today to Statistics in mobile FlashcardsApp without infinite re-renders and opens scheduler cleanly', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      render(
        <MobileHeaderProvider>
          <MobileHeaderActiveViewSync activeView="flashcards" />
          <FlashcardsApp isActive />
        </MobileHeaderProvider>,
      );

      act(() => {
        useFsrsReviewStore.getState().setScreen('settings');
      });

      await waitFor(() => {
        expect(screen.getByTestId('fsrs-statistics')).toBeInTheDocument();
      });
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Statistics');

      const schedulerBtn = screen.getByRole('button', { name: 'Scheduler Settings' });
      fireEvent.click(schedulerBtn);

      await waitFor(() => {
        expect(useFsrsReviewStore.getState().screen).toBe('scheduler');
        expect(screen.getByTestId('scheduler-settings-stub')).toHaveAttribute('data-initial-focus', 'none');
      });

      const loggedErrors = consoleErrorSpy.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(loggedErrors).not.toMatch(/Maximum update depth exceeded|Minified React error #185/i);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('never loops even when a host passes an inline onOpenSchedulerSettings callback and re-renders on publish', async () => {
    const onOpenSpy = vi.fn();
    let publishCount = 0;

    const HostWithInlineCallback: React.FC = () => {
      const [chrome, setChrome] = useState<FlashcardsMobileChrome | null>(null);
      const handlePublish = React.useCallback((next: FlashcardsMobileChrome | null) => {
        publishCount += 1;
        setChrome(next);
      }, []);

      return (
        <FlashcardsMobileChromeContext.Provider value={handlePublish}>
          <div data-testid="host-right-actions">{chrome?.rightActions}</div>
          <StatisticsScreen onOpenSchedulerSettings={() => onOpenSpy()} />
        </FlashcardsMobileChromeContext.Provider>
      );
    };

    render(<HostWithInlineCallback />);

    await waitFor(() => {
      expect(screen.getByTestId('fsrs-statistics')).toBeInTheDocument();
    });

    expect(publishCount).toBeLessThanOrEqual(2);

    const actionButton = screen.getByRole('button', { name: 'Scheduler Settings' });
    fireEvent.click(actionButton);
    expect(onOpenSpy).toHaveBeenCalledTimes(1);
  });
});
