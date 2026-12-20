import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import zhGenerativeUi from '@/locales/zh-CN/generativeUi.json';
import zhStats from '@/locales/zh-CN/stats.json';
import zhWorkbench from '@/locales/zh-CN/workbench.json';

function lookupLocale(root: unknown, pathStr: string, opts?: Record<string, unknown>): string | null {
  const path = pathStr.split('.');
  let cur: unknown = root;
  for (const seg of path) {
    cur = cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[seg] : undefined;
  }
  if (typeof cur === 'string') {
    return cur.replace(/\{\{(\w+)\}\}/g, (_, k) => String(opts?.[k] ?? ''));
  }
  return null;
}

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (key.startsWith('generativeUi:')) {
        const found = lookupLocale(zhGenerativeUi, key.slice('generativeUi:'.length), opts);
        if (found !== null) return found;
      }
      if (key.startsWith('stats:')) {
        const found = lookupLocale(zhStats, key.slice('stats:'.length), opts);
        if (found !== null) return found;
      }
      if (key.startsWith('workbench:')) {
        const found = lookupLocale(zhWorkbench, key.slice('workbench:'.length), opts);
        if (found !== null) return found;
      }
      return key;
    },
    i18n: { language: 'zh-CN', changeLanguage: vi.fn() },
  }),
}));

const {
  getUsageSummaryMock,
  getTodoStatsOverviewMock,
  invokeMock,
  launchMock,
  setPendingSettingsRouteMock,
  todayStr,
  heatmapDataRef,
} = vi.hoisted(() => {
  const now = new Date();
  const y = String(now.getFullYear()).padStart(4, '0');
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return {
    getUsageSummaryMock: vi.fn(),
    getTodoStatsOverviewMock: vi.fn(),
    invokeMock: vi.fn(async () => null),
    launchMock: vi.fn(),
    setPendingSettingsRouteMock: vi.fn(),
    todayStr: `${y}-${m}-${d}`,
    heatmapDataRef: {
      current: null as Array<{
        date: string;
        count: number;
        studySeconds: number;
        details: Record<string, number>;
      }> | null,
    },
  };
});

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

vi.mock('@/hooks/useLearningHeatmap', () => ({
  formatLocalDateYmd: (date: Date) => {
    const y = String(date.getFullYear()).padStart(4, '0');
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  },
  useLearningHeatmap: () => ({
    data: heatmapDataRef.current ?? [
      {
        date: todayStr,
        count: 4,
        studySeconds: 2700,
        details: {
          chatSessions: 1,
          chatMessages: 4,
          notesEdited: 1,
          textbooksOpened: 0,
          examsCreated: 0,
          translationsCreated: 0,
          essaysCreated: 0,
          ankiCardsCreated: 0,
          questionsAnswered: 0,
        },
      },
    ],
    heatmapData: [],
    loading: false,
    error: null,
    totalActivities: 4,
    activeDays: 1,
    maxCount: 4,
    totalStudySeconds: 2700,
    studyDays: 1,
    maxStudySeconds: 2700,
    refresh: vi.fn(),
  }),
}));

vi.mock('@/api/llmUsageApi', () => ({
  LlmUsageApi: {
    getSummary: getUsageSummaryMock,
  },
}));

vi.mock('@/features/todo/api', () => ({
  getTodoStatsOverview: getTodoStatsOverviewMock,
}));

vi.mock('@/utils/pendingSettingsTab', () => ({
  setPendingSettingsRoute: setPendingSettingsRouteMock,
}));

vi.mock('../../../core/workbenchBus', () => ({
  workbenchBus: {
    launch: launchMock,
    activateDetailed: vi.fn(),
  },
}));

vi.mock('../../system/flashcardsDueSource', () => ({
  getFlashcardsDueCount: () => 3,
  subscribeFlashcardsDueCount: () => () => {},
}));

const agendaSnapshot = { isLoading: false, items: [] };
vi.mock('../../system/todoAgendaSource', () => ({
  getTodoAgendaSnapshot: () => agendaSnapshot,
  subscribeTodoAgenda: () => () => {},
}));

vi.mock('../../system/ankiTaskSource', () => ({
  getActiveAnkiTaskCount: () => 0,
  subscribeAnkiTaskCount: () => () => {},
}));

const todayLearningSnapshot = { cards: 3, mistakes: 0, notes: 0 };
vi.mock('@/features/learning-today/todayLearningStore', () => ({
  getTodayLearningSnapshot: () => todayLearningSnapshot,
  subscribeTodayLearning: () => () => {},
}));

import AiDashboardAppWindow from '../AiDashboardAppWindow';

describe('AiDashboardAppWindow insights and navigation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    heatmapDataRef.current = null;
    getUsageSummaryMock.mockResolvedValue({
      startDate: todayStr,
      endDate: todayStr,
      totalRequests: 4,
      successRequests: 4,
      errorRequests: 0,
      totalPromptTokens: 700,
      totalCompletionTokens: 369,
      totalTokens: 1069,
    });
    getTodoStatsOverviewMock.mockResolvedValue({
      totalPending: 2,
      totalCompleted: 2,
      completedToday: 1,
      overdueCount: 0,
      completionTrend: [],
      byList: [],
      byPriority: [],
      byTag: [],
    });
  });

  it('renders study time, todo completion rate, AI usage insights and omits static AI badge', async () => {
    const onTitleChange = vi.fn();
    const { container } = render(
      <AiDashboardAppWindow
        windowId="win-dashboard"
        instanceKey=""
        typeId="aiDashboard"
        payload={undefined}
        isFocused
        onTitleChange={onTitleChange}
      />,
    );

    expect(container.querySelector('[data-generative-ui-chrome]')).toBeNull();
    const insights = await screen.findByTestId('wb-ai-dashboard-insights');
    await waitFor(() => {
      expect(insights).toHaveTextContent('50%');
      expect(insights).toHaveTextContent('1.1k');
    });

    fireEvent.click(screen.getByTestId('wb-ai-dashboard-stats-button'));
    expect(setPendingSettingsRouteMock).toHaveBeenCalledWith({ tab: 'statistics' });
    expect(launchMock).toHaveBeenCalledWith({ typeId: 'settings', reason: 'api' });
  });

  it('S4-11: switches Today / 7d / 30d cleanly, deduplicates active days, recomputes todo completion from completionTrend, and labels stats CTA clearly', async () => {
    const now = new Date();
    const ymdOffset = (deltaDays: number) => {
      const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate() + deltaDays);
      return `${String(dt.getFullYear()).padStart(4, '0')}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
    };
    const threeDaysAgo = ymdOffset(-3);
    const twentyDaysAgo = ymdOffset(-20);
    const tomorrow = ymdOffset(1);

    heatmapDataRef.current = [
      { date: todayStr, count: 2, studySeconds: 600, details: {} },
      { date: todayStr, count: 1, studySeconds: 600, details: {} },
      { date: tomorrow, count: 5, studySeconds: 9999, details: {} },
      { date: threeDaysAgo, count: 3, studySeconds: 1800, details: {} },
      { date: twentyDaysAgo, count: 4, studySeconds: 3600, details: {} },
    ];

    getTodoStatsOverviewMock.mockImplementation(async (days: number) => ({
      totalPending: 2,
      totalCompleted: 50,
      completedToday: 1,
      overdueCount: 0,
      completionTrend:
        days === 30
          ? [
              { date: todayStr, completedCount: 1, createdCount: 1 },
              { date: threeDaysAgo, completedCount: 2, createdCount: 2 },
              { date: twentyDaysAgo, completedCount: 5, createdCount: 5 },
            ]
          : [
              { date: todayStr, completedCount: 1, createdCount: 1 },
              { date: threeDaysAgo, completedCount: 2, createdCount: 2 },
            ],
      byList: [],
      byPriority: [],
      byTag: [],
    }));
    getUsageSummaryMock.mockImplementation(async (startDate: string) => ({
      startDate,
      endDate: todayStr,
      totalRequests: startDate === todayStr ? 2 : startDate === ymdOffset(-6) ? 7 : 30,
      successRequests: 2,
      errorRequests: 0,
      totalPromptTokens: 100,
      totalCompletionTokens: 100,
      totalTokens: startDate === todayStr ? 200 : startDate === ymdOffset(-6) ? 700 : 3000,
    }));

    render(
      <AiDashboardAppWindow
        windowId="win-dashboard"
        instanceKey=""
        typeId="aiDashboard"
        payload={undefined}
        isFocused
        onTitleChange={vi.fn()}
      />,
    );

    expect(screen.getByTestId('wb-ai-dashboard-stats-button')).toHaveTextContent('查看 AI 用量与热力图');
    const insights = await screen.findByTestId('wb-ai-dashboard-insights');
    // 默认 7 天：today(20m) + 3d ago(30m) = 活跃 2 天，完成 3 / 5 = 60%
    await waitFor(() => {
      expect(insights).toHaveTextContent('活跃 2 天');
      expect(insights).toHaveTextContent('60%');
      expect(insights).toHaveTextContent('700');
    });
    expect(screen.getByTestId('wb-ai-dashboard-range-caption')).toHaveTextContent('7 天');

    // 切到「今日」：重复的今日条目与未来日期绝不导致「活跃 2 天」
    fireEvent.click(screen.getByRole('radio', { name: '今日' }));
    await waitFor(() => {
      expect(insights).toHaveTextContent('活跃 1 天');
      expect(insights).toHaveTextContent('33%');
      expect(insights).toHaveTextContent('200');
    });
    expect(screen.getByTestId('wb-ai-dashboard-range-caption')).toHaveTextContent('今日');

    // 切到「30 天」：纳入 20 天前的数据（8 / 10 = 80%，3k tokens）
    fireEvent.click(screen.getByRole('radio', { name: '30 天' }));
    await waitFor(() => {
      expect(insights).toHaveTextContent('活跃 3 天');
      expect(insights).toHaveTextContent('80%');
      expect(insights).toHaveTextContent('3.0k');
    });
  });

  it('S4-11: avoids contradicting "学习时长 不到 1 分钟" alongside "活跃 2 天" when active days come from non-timed study activities', async () => {
    const now = new Date();
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const yesterdayStr = `${String(yesterday.getFullYear()).padStart(4, '0')}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}`;

    heatmapDataRef.current = [
      { date: yesterdayStr, count: 8, studySeconds: 15, details: {} },
      { date: todayStr, count: 6, studySeconds: 15, details: {} },
    ];
    invokeMock.mockResolvedValue(null);

    render(
      <AiDashboardAppWindow
        windowId="win-dashboard"
        instanceKey=""
        typeId="aiDashboard"
        payload={undefined}
        isFocused
        onTitleChange={vi.fn()}
      />,
    );

    const studyCard = await screen.findByTestId('wb-ai-dashboard-study-card');
    expect(studyCard).toHaveAttribute('data-study-mode', 'activity');
    expect(studyCard).toHaveTextContent('学习活跃度');
    expect(studyCard).toHaveTextContent('14 次活动');
    expect(studyCard).toHaveTextContent('活跃 2 天');
    expect(studyCard).toHaveTextContent('30s');
    expect(studyCard).not.toHaveTextContent('不到 1 分钟');
  });

  it('S4-11: reconciles Pomodoro focusSeconds and FSRS review studyMs when presence study_time_daily is 0', async () => {
    const now = new Date();
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const yesterdayStr = `${String(yesterday.getFullYear()).padStart(4, '0')}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}`;

    heatmapDataRef.current = [
      { date: yesterdayStr, count: 4, studySeconds: 0, details: {} },
      { date: todayStr, count: 5, studySeconds: 0, details: {} },
    ];
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'pomodoro_stats_overview') {
        return { daily: [{ date: yesterdayStr, focusSeconds: 1500, completedCount: 1 }] };
      }
      if (cmd === 'fsrs_get_review_statistics') {
        return { dailyReviews: [{ date: todayStr, total: 10, studyMs: 600_000 }] };
      }
      return null;
    });

    render(
      <AiDashboardAppWindow
        windowId="win-dashboard"
        instanceKey=""
        typeId="aiDashboard"
        payload={undefined}
        isFocused
        onTitleChange={vi.fn()}
      />,
    );

    const studyCard = await screen.findByTestId('wb-ai-dashboard-study-card');
    await waitFor(() => {
      expect(studyCard).toHaveAttribute('data-study-mode', 'duration');
      // 1500s (25m Pomodoro) + 600s (10m FSRS) = 35 分钟
      expect(studyCard).toHaveTextContent('35 分钟');
      expect(studyCard).toHaveTextContent('活跃 2 天');
    });
  });

  it('S4-11: renders header and KPI insight cards on frame 0 while deferring GenerativeUIPanel until rAF', async () => {
    let rafCallback: FrameRequestCallback | null = null;
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb: FrameRequestCallback) => {
        rafCallback = cb;
        return 1;
      });
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    try {
      render(
        <AiDashboardAppWindow
          windowId="win-dashboard"
          instanceKey=""
          typeId="aiDashboard"
          payload={undefined}
          isFocused
          onTitleChange={vi.fn()}
        />,
      );

      // Frame 0: header + 3 KPI cards are immediately non-blank while heavy panel waits for rAF
      expect(screen.getByTestId('wb-ai-dashboard-insights')).toBeInTheDocument();
      expect(screen.getByTestId('wb-ai-dashboard-panel-skeleton')).toBeInTheDocument();
      expect(document.querySelector('[data-layout-mode]')).not.toBeInTheDocument();

      await act(async () => {
        rafCallback?.(16);
      });

      // The rAF placeholder can give way to Suspense before the lazy panel resolves.
      await act(async () => {
        await vi.dynamicImportSettled();
      });
      expect(screen.queryByTestId('wb-ai-dashboard-panel-skeleton')).not.toBeInTheDocument();

      const layoutGrid = document.querySelector('[data-layout-mode]');
      expect(layoutGrid).toHaveAttribute('data-layout-mode', 'grid');
      expect(layoutGrid).toHaveAttribute('data-layout-columns', '3');
      expect(
        Array.from(document.querySelectorAll('[data-block-type="stat-card"]')).map((el) =>
          el.getAttribute('data-block-id'),
        ),
      ).toEqual([
        'dashboard-due-flashcards',
        'dashboard-due-mistakes',
        'dashboard-due-notes',
        'dashboard-anki-tasks',
        'dashboard-todos',
      ]);
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });

  it('renders real prompt cache hit rate and reused token savings from usage summary', async () => {
    getUsageSummaryMock.mockResolvedValue({
      startDate: todayStr,
      endDate: todayStr,
      totalRequests: 6,
      successRequests: 6,
      errorRequests: 0,
      totalPromptTokens: 1000,
      totalCompletionTokens: 400,
      totalTokens: 1400,
      totalCachedTokens: 650,
    });

    render(
      <AiDashboardAppWindow
        windowId="win-dashboard"
        instanceKey=""
        typeId="aiDashboard"
        payload={undefined}
        isFocused
        onTitleChange={vi.fn()}
      />,
    );

    const cacheSummary = await screen.findByTestId('wb-ai-dashboard-cache-summary');
    await waitFor(() => {
      expect(cacheSummary).toHaveAttribute('data-has-prompt-usage', 'true');
      expect(screen.getByTestId('wb-ai-dashboard-cache-hit-rate')).toHaveTextContent('65%');
      expect(screen.getByTestId('wb-ai-dashboard-cache-tokens')).toHaveTextContent('已复用 650 / 1.0k 输入 token');
    });
  });

  it('shows a clean dash when there are zero prompt tokens and applies truthful Anthropic fallback when raw promptTokens < cachedTokens', async () => {
    getUsageSummaryMock.mockResolvedValueOnce({
      startDate: todayStr,
      endDate: todayStr,
      totalRequests: 0,
      successRequests: 0,
      errorRequests: 0,
      totalPromptTokens: 0,
      totalCompletionTokens: 0,
      totalTokens: 0,
      totalCachedTokens: 0,
    });

    const { unmount } = render(
      <AiDashboardAppWindow
        windowId="win-dashboard-empty"
        instanceKey=""
        typeId="aiDashboard"
        payload={undefined}
        isFocused
        onTitleChange={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('wb-ai-dashboard-cache-summary')).toHaveAttribute('data-has-prompt-usage', 'false');
      expect(screen.getByTestId('wb-ai-dashboard-cache-hit-rate')).toHaveTextContent('—');
      expect(screen.getByTestId('wb-ai-dashboard-cache-tokens')).toHaveTextContent('当前周期暂无输入记录');
    });
    unmount();

    getUsageSummaryMock.mockResolvedValueOnce({
      startDate: todayStr,
      endDate: todayStr,
      totalRequests: 2,
      successRequests: 2,
      errorRequests: 0,
      totalPromptTokens: 500,
      totalCompletionTokens: 100,
      totalTokens: 600,
      totalCachedTokens: 800,
    });

    const { unmount: unmountFallback } = render(
      <AiDashboardAppWindow
        windowId="win-dashboard-fallback"
        instanceKey=""
        typeId="aiDashboard"
        payload={undefined}
        isFocused
        onTitleChange={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('wb-ai-dashboard-cache-hit-rate')).toHaveTextContent('62%');
      expect(screen.getByTestId('wb-ai-dashboard-cache-tokens')).toHaveTextContent('已复用 800 / 1.3k 输入 token');
    });
    unmountFallback();

    getUsageSummaryMock.mockResolvedValueOnce({
      startDate: todayStr,
      endDate: todayStr,
      totalRequests: 3,
      successRequests: 3,
      errorRequests: 0,
      totalPromptTokens: 2000,
      totalCompletionTokens: 300,
      totalTokens: 2300,
      totalCachedTokens: 1200,
      totalCacheWriteTokens: 450,
    });

    render(
      <AiDashboardAppWindow
        windowId="win-dashboard-write"
        instanceKey=""
        typeId="aiDashboard"
        payload={undefined}
        isFocused
        onTitleChange={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('wb-ai-dashboard-cache-hit-rate')).toHaveTextContent('60%');
      const cacheTokensEl = screen.getByTestId('wb-ai-dashboard-cache-tokens');
      expect(cacheTokensEl).toHaveTextContent(
        '已复用 1.2k / 2.0k 输入 token · 写入 450',
      );
      expect(cacheTokensEl).toHaveAttribute(
        'title',
        '已复用 1.2k / 2.0k 输入 token · 写入 450',
      );
    });
  });

  it('renders 100% for legacy Anthropic (0, 800, 0) summary while keeping (0, 0, 200) as dash', async () => {
    getUsageSummaryMock.mockResolvedValueOnce({
      startDate: todayStr,
      endDate: todayStr,
      totalRequests: 2,
      successRequests: 2,
      errorRequests: 0,
      totalPromptTokens: 0,
      totalCompletionTokens: 120,
      totalTokens: 920,
      totalCachedTokens: 800,
      totalCacheWriteTokens: 0,
    });

    const { unmount } = render(
      <AiDashboardAppWindow
        windowId="win-dashboard-legacy-zero-prompt"
        instanceKey=""
        typeId="aiDashboard"
        payload={undefined}
        isFocused
        onTitleChange={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('wb-ai-dashboard-cache-summary')).toHaveAttribute('data-has-prompt-usage', 'true');
      expect(screen.getByTestId('wb-ai-dashboard-cache-hit-rate')).toHaveTextContent('100%');
      expect(screen.getByTestId('wb-ai-dashboard-cache-tokens')).toHaveTextContent('已复用 800 / 800 输入 token');
    });
    unmount();

    getUsageSummaryMock.mockResolvedValueOnce({
      startDate: todayStr,
      endDate: todayStr,
      totalRequests: 1,
      successRequests: 1,
      errorRequests: 0,
      totalPromptTokens: 0,
      totalCompletionTokens: 50,
      totalTokens: 250,
      totalCachedTokens: 0,
      totalCacheWriteTokens: 200,
    });

    render(
      <AiDashboardAppWindow
        windowId="win-dashboard-zero-prompt-write-only"
        instanceKey=""
        typeId="aiDashboard"
        payload={undefined}
        isFocused
        onTitleChange={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('wb-ai-dashboard-cache-summary')).toHaveAttribute('data-has-prompt-usage', 'false');
      expect(screen.getByTestId('wb-ai-dashboard-cache-hit-rate')).toHaveTextContent('—');
    });
  });
});
