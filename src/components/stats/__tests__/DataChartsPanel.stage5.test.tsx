import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import enLlmUsage from '@/locales/en-US/llm_usage.json';

const mockGetSummary = vi.hoisted(() => vi.fn());
const mockGetTrends = vi.hoisted(() => vi.fn());
const mockGetByModel = vi.hoisted(() => vi.fn());
const mockGetByCaller = vi.hoisted(() => vi.fn());

vi.mock('@/api/llmUsageApi', () => ({
  LlmUsageApi: {
    getSummary: mockGetSummary,
    getTrends: mockGetTrends,
    getByModel: mockGetByModel,
    getByCaller: mockGetByCaller,
  },
}));

const stableChatStats = {
  error: null as string | null,
  loading: false,
  totalSessions: 4,
  activeSessions: 3,
  archivedSessions: 1,
  totalMessages: 20,
  userMessages: 10,
  assistantMessages: 10,
  recentSessions: 4,
  avgMessagesPerSession: 5,
  dailyActivity: [{ date: '2026-11-24', sessions: 2, messages: 8 }],
  refresh: vi.fn(),
};

vi.mock('@/hooks/useChatV2Stats', () => ({
  useChatV2Stats: () => stableChatStats,
}));

vi.mock('@/hooks/useRefreshOnReturn', () => ({
  useRefreshOnReturn: vi.fn(),
}));

vi.mock('@/components/LearningHeatmap', () => ({
  LearningHeatmap: () => <div data-testid="mock-learning-heatmap">Heatmap</div>,
}));

vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="mock-recharts-container">{children}</div>
  ),
  AreaChart: ({ children, data }: { children: React.ReactNode; data: unknown }) => (
    <div data-testid="trend-points" data-points={JSON.stringify(data)}>{children}</div>
  ),
  Area: () => null,
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
}));

const stableT = (key: string, opts?: Record<string, unknown>) => {
  if (key.startsWith('llm_usage:')) {
    const subKey = key.slice('llm_usage:'.length);
    const parts = subKey.split('.');
    let cur: unknown = enLlmUsage;
    for (const p of parts) {
      cur = cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[p] : undefined;
    }
    if (typeof cur === 'string') {
      return cur.replace(/\{\{(\w+)\}\}/g, (_, k) => String(opts?.[k] ?? ''));
    }
  }
  return key;
};
const stableI18n = { language: 'en-US', changeLanguage: () => Promise.resolve() };
const stableTranslationResult = { t: stableT, i18n: stableI18n };

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => stableTranslationResult,
}));

import { DataChartsPanel } from '@/components/stats/DataChartsPanel';

describe('DataChartsPanel Stage 5 regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stableChatStats.error = null;
    mockGetSummary.mockResolvedValue({
      totalRequests: 4,
      successRequests: 4,
      failedRequests: 0,
      totalTokens: 1200,
      avgDurationMs: 250,
    });
    mockGetTrends.mockResolvedValue([
      { timeLabel: new Date().toISOString(), totalTokens: 1200, requestCount: 4 },
    ]);
    mockGetByModel.mockResolvedValue([
      { modelId: 'gpt-4o-mini', displayName: 'GPT-4o mini', requestCount: 4, totalTokens: 1200 },
    ]);
    mockGetByCaller.mockResolvedValue([
      {
        callerType: 'embedding',
        displayName: '文本嵌入',
        requestCount: 4,
        totalTokens: 1200,
      },
    ]);
  });

  it('includes today exactly once in every usage range across the new year', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(2027, 0, 2, 0, 5));
      render(<DataChartsPanel />);
      await screen.findByText('4 / 4');
      for (const [days, start] of [[30, '2026-12-04'], [7, '2026-12-27'], [90, '2026-10-05']] as const) {
        if (days !== 30) fireEvent.click(screen.getAllByText(`data:charts_panel.range_${days}d`)[0]);
        await screen.findByText('4 / 4');
        for (const call of [mockGetSummary, mockGetByModel, mockGetByCaller]) {
          expect(call).toHaveBeenLastCalledWith(start, '2027-01-02');
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('aligns sessions and tokens by local day when usage is sparse or absent', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const previous = stableChatStats.dailyActivity;
    try {
      vi.setSystemTime(new Date(2027, 0, 2, 0, 5));
      stableChatStats.dailyActivity = ['2026-12-31', '2027-01-01', '2027-01-02'].map(
        date => ({ date, sessions: 1, messages: 0 }),
      );
      mockGetTrends.mockResolvedValueOnce([]).mockResolvedValueOnce([
        { timeLabel: '2026-12-26', totalTokens: 900 },
        { timeLabel: '2026-12-31', totalTokens: 100 },
        { timeLabel: '2027-01-02', totalTokens: 200 },
      ]);
      render(<DataChartsPanel />);
      const points = () => JSON.parse(screen.getByTestId('trend-points').getAttribute('data-points')!);
      await waitFor(() => expect(points()).toHaveLength(30));
      expect(points().slice(-3).map((p: { totalTokens: number }) => p.totalTokens)).toEqual([0, 0, 0]);
      fireEvent.click(screen.getAllByText('data:charts_panel.range_7d')[1]);
      await waitFor(() => expect(points()).toHaveLength(7));
      expect(points()[0].timeLabel).toBe('12-27');
      expect(points().slice(-3)).toEqual([
        { timeLabel: '12-31', totalTokens: 100, sessions: 1 },
        { timeLabel: '01-01', totalTokens: 0, sessions: 1 },
        { timeLabel: '01-02', totalTokens: 200, sessions: 1 },
      ]);
    } finally {
      stableChatStats.dailyActivity = previous;
      vi.useRealTimers();
    }
  });

  it('hides the last successful range on failure and retries only model usage', async () => {
    render(<DataChartsPanel />);
    await screen.findByText('4 / 4');
    mockGetSummary.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(screen.getAllByText('data:charts_panel.range_7d')[0]);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('data:charts_panel.usage_failed');
    expect(screen.queryByText('4 / 4')).toBeNull();
    expect(screen.getByText('data:charts_panel.sessions_group')).toBeTruthy();
    fireEvent.click(alert.querySelector('button')!);
    await screen.findByText('4 / 4');
    expect(mockGetTrends).toHaveBeenCalledTimes(1);
  });

  it('keeps model usage available when the trend and session sources fail', async () => {
    stableChatStats.error = 'offline';
    mockGetTrends.mockRejectedValueOnce(new Error('offline'));
    render(<DataChartsPanel />);
    await screen.findByText('4 / 4');
    const sessions = await screen.findByText('data:charts_panel.sessions_failed');
    fireEvent.click(sessions.parentElement!.querySelector('button')!);
    expect(stableChatStats.refresh).toHaveBeenCalledOnce();
    const trend = await screen.findByText('data:charts_panel.trend_failed');
    fireEvent.click(trend.parentElement!.querySelector('button')!);
    await waitFor(() => expect(screen.queryByText('data:charts_panel.trend_failed')).toBeNull());
    expect(mockGetSummary).toHaveBeenCalledTimes(1);
  });

  it('localizes caller display names in en-US instead of leaking Chinese 文本嵌入 and keeps whitespace between value and percent', async () => {
    render(<DataChartsPanel />);

    await waitFor(() => {
      expect(screen.getByText('Embedding')).toBeInTheDocument();
    });

    expect(screen.queryByText('文本嵌入')).not.toBeInTheDocument();
    // Row and BarList should have space separating numeric value and percentage
    expect(document.body.textContent).not.toContain('4100.0%');
    expect(document.body.textContent).not.toContain('100.0%4 / 4');
    expect(document.body.textContent).toContain('4 100.0%');
  });

  it('defers TrendChart and LearningHeatmap mount until requestAnimationFrame with skeleton fallback', async () => {
    let rafCallback: FrameRequestCallback | null = null;
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb: FrameRequestCallback) => {
        rafCallback = cb;
        return 1;
      });
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    try {
      render(<DataChartsPanel />);

      await waitFor(() => {
        expect(screen.getByTestId('trend-chart-skeleton')).toBeInTheDocument();
        expect(screen.getByTestId('heatmap-chart-skeleton')).toBeInTheDocument();
      });

      expect(screen.queryByTestId('mock-learning-heatmap')).not.toBeInTheDocument();

      await act(async () => {
        rafCallback?.(16);
      });

      await waitFor(() => {
        expect(screen.getByTestId('mock-learning-heatmap')).toBeInTheDocument();
        expect(screen.getByTestId('mock-recharts-container')).toBeInTheDocument();
      });
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });

  it('S4-11: renders an immediate structured non-blank skeleton on initial load before data resolves', () => {
    // Keep LLM promises unresolved to inspect exact frame-0 paint
    mockGetSummary.mockImplementation(() => new Promise(() => {}));
    mockGetTrends.mockImplementation(() => new Promise(() => {}));
    mockGetByModel.mockImplementation(() => new Promise(() => {}));
    mockGetByCaller.mockImplementation(() => new Promise(() => {}));

    render(<DataChartsPanel />);

    const skeleton = screen.getByTestId('stats-initial-skeleton');
    expect(skeleton).toBeInTheDocument();
    expect(skeleton).toHaveAttribute('aria-busy', 'true');
    // Structured labels & group headings are visible immediately (zero blank flash)
    expect(skeleton).toHaveTextContent('common:chat_stats.total_sessions');
    expect(skeleton).toHaveTextContent('data:charts_panel.sessions_group');
    expect(skeleton).toHaveTextContent('stats:heatmap.title');
    expect(screen.getByTestId('trend-chart-skeleton')).toBeInTheDocument();
    expect(screen.getByTestId('heatmap-chart-skeleton')).toBeInTheDocument();
  });

  it('displays prompt cache reuse summary with write tokens and per-model / per-caller inline cache rates', async () => {
    mockGetSummary.mockResolvedValue({
      totalRequests: 10,
      successRequests: 10,
      failedRequests: 0,
      totalPromptTokens: 2000,
      totalCompletionTokens: 500,
      totalTokens: 2500,
      totalCachedTokens: 1400,
      totalCacheWriteTokens: 300,
      avgDurationMs: 320,
    });
    mockGetByModel.mockResolvedValue([
      {
        modelId: 'anthropic/claude-sonnet-4',
        requestCount: 6,
        totalTokens: 1500,
        promptTokens: 1000,
        completionTokens: 500,
        cachedTokens: 680,
      },
      {
        modelId: 'openai/claude-sonnet-4',
        requestCount: 4,
        totalTokens: 1000,
        promptTokens: 1000,
        completionTokens: 0,
        cachedTokens: 680,
      },
    ]);
    mockGetByCaller.mockResolvedValue([
      {
        callerType: 'chat_v2',
        displayName: 'Chat System',
        requestCount: 10,
        totalTokens: 2500,
        promptTokens: 2000,
        cachedTokens: 1400,
      },
    ]);

    render(<DataChartsPanel />);

    await waitFor(() => {
      expect(screen.getByText('Prompt Cache Reuse')).toBeInTheDocument();
      expect(document.body.textContent).toContain('70%');
    });

    expect(document.body.textContent).toContain('Reused 1.4k / 2.0k · 300 written');
    expect(document.body.textContent).toContain('Cache 68%');
    expect(document.body.textContent).toContain('Cache 70%');
  });

  it('does not fabricate Cache 100% on callerItems when promptTokens is missing, and separates container root from gap query', async () => {
    mockGetByCaller.mockResolvedValue([
      {
        callerType: 'chat_v2',
        displayName: 'Chat System',
        requestCount: 5,
        totalTokens: 1200,
        cachedTokens: 600,
      },
    ]);

    const { container } = render(<DataChartsPanel />);

    await waitFor(() => {
      expect(screen.getByText('Chat System')).toBeInTheDocument();
    });

    expect(document.body.textContent).not.toContain('Cache 100%');

    const outerContainer = container.firstElementChild;
    expect(outerContainer?.className).toContain('[container-type:inline-size]');
    expect(outerContainer?.className).not.toContain('[@container_(min-width:560px)]:gap-6');
    const innerWrapper = outerContainer?.firstElementChild;
    expect(innerWrapper?.className).toContain('[@container_(min-width:560px)]:gap-6');
    const kpiGrid = container.querySelector('.grid.grid-cols-2');
    expect(kpiGrid?.className).toContain('[@container_(max-width:559.98px)]:[&>*:nth-child(n+3)]:border-t');
    expect(kpiGrid?.className).toContain('[@container_(min-width:560px)]:[&>*:not(:first-child)]:border-l');

    const rangeRadiogroup = screen.getByRole('radiogroup', { name: 'data:charts_panel.range_label' });
    expect(rangeRadiogroup.className).toContain('[@container_(max-width:559.98px)]:w-full');
    expect(rangeRadiogroup.className).toContain('[@container_(min-width:560px)]:w-auto');
  });

  it('renders 100% for legacy Anthropic (0, 800, 0) summary rows while keeping (0, 0, 0) as dash', async () => {
    mockGetSummary.mockResolvedValueOnce({
      totalRequests: 2,
      successRequests: 2,
      failedRequests: 0,
      totalPromptTokens: 0,
      totalCompletionTokens: 100,
      totalTokens: 900,
      totalCachedTokens: 800,
      totalCacheWriteTokens: 0,
      avgDurationMs: 180,
    });

    const { unmount } = render(<DataChartsPanel />);

    await waitFor(() => {
      expect(screen.getByText('Prompt Cache Reuse')).toBeInTheDocument();
      expect(document.body.textContent).toContain('100%');
      expect(document.body.textContent).toContain('Reused 800 / 800');
    });
    unmount();

    mockGetSummary.mockResolvedValueOnce({
      totalRequests: 0,
      successRequests: 0,
      failedRequests: 0,
      totalPromptTokens: 0,
      totalCompletionTokens: 0,
      totalTokens: 0,
      totalCachedTokens: 0,
      totalCacheWriteTokens: 0,
      avgDurationMs: 0,
    });

    render(<DataChartsPanel />);

    await waitFor(() => {
      const labelEl = screen.getByText('Prompt Cache Reuse');
      expect(labelEl.parentElement).toHaveTextContent('—');
      expect(labelEl.parentElement).not.toHaveTextContent('100%');
    });
  });
});
