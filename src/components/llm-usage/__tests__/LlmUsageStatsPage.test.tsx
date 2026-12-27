import React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetCtInvokeHandlers, setCtInvokeHandlers } from '../../../../tests/ct/mocks/tauri-core-mock';
import en from '../../../locales/en-US/llm_usage.json';
import zh from '../../../locales/zh-CN/llm_usage.json';
import { LlmUsageApi } from '../../../api/llmUsageApi';

import { DataChartsPanel } from '../../stats/DataChartsPanel';
import { LlmUsageStatsPage } from '../LlmUsageStatsPage';

const {
  getSummaryMock,
  getTrendsMock,
  getByModelMock,
  getByCallerMock,
  getRecentMock,
  translateMock,
} = vi.hoisted(() => ({
  getSummaryMock: vi.fn(),
  getTrendsMock: vi.fn(),
  getByModelMock: vi.fn(),
  getByCallerMock: vi.fn(),
  getRecentMock: vi.fn(),
  translateMock: vi.fn((key: string, _options?: { percent?: number }) => {
    const dictionary: Record<string, string> = {
      title: 'LLM Usage',
      description: 'Usage analytics',
      'actions.refresh': 'Refresh',
      'summary.totalCalls': 'Total Calls',
      'summary.totalTokens': 'Total Tokens',
      'summary.promptTokens': 'Prompt Tokens',
      'summary.completionTokens': 'Completion Tokens',
      'summary.successRate': 'Success Rate',
      'summary.avgDuration': 'Avg Duration',
      'trends.title': 'Usage Trends',
      'byModel.title': 'By Model',
      'byModel.calls': 'Calls',
      'byCaller.title': 'By Caller',
      'byCaller.calls': 'Calls',
      'recent.title': 'Recent Calls',
      'recent.model': 'Model',
      'recent.provider': 'Provider',
      'recent.caller': 'Caller',
      'recent.tokens': 'Tokens',
      'recent.duration': 'Duration',
      'recent.status': 'Status',
      'recent.unknownProvider': 'Unknown',
      'empty.description': 'No data',
      'callerTypes.voice_input': 'Voice Input',
      'callerTypes.essay': 'Essay Grading',
      'callerTypes.other': 'Other',
    };
    return dictionary[key] ?? key;
  }),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: translateMock,
  }),
}));

vi.mock('@/components/LearningHeatmap', () => ({ LearningHeatmap: () => null }));
vi.mock('@/hooks/useChatV2Stats', () => ({
  useChatV2Stats: () => ({ loading: false, error: 'unavailable', refresh: vi.fn() }),
}));

vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AreaChart: ({ children }: { children: React.ReactNode }) => <svg>{children}</svg>,
  Area: () => null,
  PieChart: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Pie: ({
    data,
  }: {
    data: Array<{ name: string; value: number }>;
  }) => <div data-testid="pie-data">{JSON.stringify(data)}</div>,
  Cell: () => null,
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
  Legend: () => null,
}));

describe('LlmUsageStatsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setCtInvokeHandlers({
      llm_usage_summary: getSummaryMock,
      llm_usage_get_trends: getTrendsMock,
      llm_usage_by_model: getByModelMock,
      llm_usage_by_caller: getByCallerMock,
      llm_usage_recent: getRecentMock,
    });
  });
  afterEach(resetCtInvokeHandlers);

  it.each(['essay', 'essay_grading'])('shows %s callers in recent calls, charts and summaries', async (source) => {
    const essay = { callerType: { other: source }, displayName: '其他', requestCount: 2, totalTokens: 80 };
    getSummaryMock.mockResolvedValue({
      totalRequests: 3, successRequests: 3, totalTokens: 120, byCallerType: [essay],
    });
    getTrendsMock.mockResolvedValue([]);
    getByModelMock.mockResolvedValue([]);
    getByCallerMock.mockResolvedValue([essay]);
    getRecentMock.mockResolvedValue([essay.callerType, `other:${source}`, { other: 'custom' }].map((callerType, id) => ({
      id: String(id), callerType, modelId: 'model', totalTokens: 40, success: true,
    })));

    render(<LlmUsageStatsPage embedded />);

    expect(await screen.findAllByText('Essay Grading')).toHaveLength(2);
    expect(screen.getByText('Other')).toBeInTheDocument();
    expect(screen.getByTestId('pie-data')).toHaveTextContent('"name":"Essay Grading"');
    expect((await LlmUsageApi.getSummary()).byCallerType?.[0].callerType).toBe('essay');
  });

  it.each([en, zh])('combines grading aliases and unnamed extensions in $callerTypes.essay charts', async ({ callerTypes, summary }) => {
    const other = { displayName: '其他', requestCount: 1, totalTokens: 72 };
    const rows = [
      {
        ...other, callerType: { other: 'essay' }, requestCount: 2, totalTokens: 52,
        promptTokens: 41, cachedTokens: 16, cacheWriteTokens: 10,
      },
      { ...other, callerType: { other: '题目解析(test-model)' }, promptTokens: 67, cachedTokens: 0 },
      {
        ...other, callerType: { other: 'essay_grading' }, requestCount: 3, totalTokens: 36,
        promptTokens: 34, cachedTokens: 0, cacheWriteTokens: 0,
      },
      { ...other, callerType: 'other:custom', cachedTokens: 10 },
      {
        ...other, callerType: 'other:reader', displayName: 'Reader', totalTokens: 105,
        promptTokens: 100, cachedTokens: 800, cacheWriteTokens: 100,
      },
      {
        ...other, callerType: 'other:reader_alt', displayName: 'Reader', totalTokens: 1005,
        promptTokens: 1000, cachedTokens: 0, cacheWriteTokens: 0,
      },
    ];
    getSummaryMock.mockResolvedValue({ totalRequests: 9, successRequests: 9, totalTokens: 1342, byCallerType: rows });
    getTrendsMock.mockResolvedValue([]);
    getByModelMock.mockResolvedValue([]);
    getByCallerMock.mockResolvedValue(rows);
    getRecentMock.mockResolvedValue(rows.slice(0, 4).map(({ callerType }, id) => ({
      id: String(id), callerType, modelId: 'model', totalTokens: 12, success: true,
    })));

    const previous = translateMock.getMockImplementation()!;
    translateMock.mockImplementation((key, options) => {
      if (key === 'llm_usage:summary.cacheRateInline') {
        return summary.cacheRateInline.replace('{{percent}}', String(options?.percent));
      }
      if (key.endsWith('callerTypes.essay')) return callerTypes.essay;
      if (key.endsWith('callerTypes.other')) return callerTypes.other;
      return previous(key);
    });
    try {
      render(<DataChartsPanel inSettings />);
      const grading = await screen.findByTitle(callerTypes.essay);
      expect(grading).toHaveTextContent('55.6%');
      expect(grading).toHaveTextContent(summary.cacheRateInline.replace('{{percent}}', '21'));
      const unnamed = screen.getByTitle(callerTypes.other);
      expect(unnamed).toHaveTextContent('22.2%');
      expect(unnamed).not.toHaveTextContent(summary.cacheRateInline.split(' ')[0]);
      // The first reader reports prompt tokens exclusive of cache reads and writes.
      expect(screen.getByTitle('Reader')).toHaveTextContent(summary.cacheRateInline.replace('{{percent}}', '40'));

      const page = render(<LlmUsageStatsPage embedded />);
      const pie = await screen.findByTestId('pie-data');
      expect(JSON.parse(pie.textContent ?? '[]')).toEqual([
        expect.objectContaining({ name: callerTypes.essay, value: 5 }),
        expect.objectContaining({ name: callerTypes.other, value: 2 }),
        expect.objectContaining({ name: 'Reader', value: 2 }),
      ]);
      expect(within(page.container).getAllByText(callerTypes.essay)).toHaveLength(2);
      expect(within(page.container).getAllByText(callerTypes.other)).toHaveLength(2);
    } finally {
      translateMock.mockImplementation(previous);
    }

    const byCaller = await LlmUsageApi.getByCaller('2026-05-01', '2026-05-08');
    expect(byCaller[0]).toMatchObject({
      callerType: 'essay', requestCount: 5, totalTokens: 88, promptTokens: 75, cachedTokens: 16, cacheWriteTokens: 10,
    });
    expect(byCaller[0].estimatedCostUsd).toBeUndefined();
    expect(byCaller[0].completionTokens).toBeUndefined();
    expect(byCaller[1]).toMatchObject({ promptTokens: 67, cachedTokens: 10 });
    expect(byCaller[2]).toMatchObject({ promptTokens: 1100, cachedTokens: 800, cacheWriteTokens: 100 });
    expect((await LlmUsageApi.getSummary()).byCallerType).toEqual(byCaller);
    expect((await LlmUsageApi.getRecent()).map(row => row.id)).toEqual(['0', '1', '2', '3']);
  });

  it('sums reported usage without inventing missing counts or carrying over a percentage', async () => {
    const row = { displayName: '其他', requestCount: 1, totalTokens: 7, cachedTokens: null, cacheWriteTokens: 0 };
    getByCallerMock.mockResolvedValue([
      { ...row, callerType: 'essay_grading', completionTokens: 2, estimatedCostUsd: 0.25, percentage: 40 },
      { ...row, callerType: 'other:essay', completionTokens: 1, estimatedCostUsd: 0.5 },
      { ...row, callerType: 'other:x', promptTokens: 0, estimatedCostUsd: 0 },
      { ...row, callerType: 'other:y', estimatedCostUsd: null },
    ]);
    const [essay, other] = await LlmUsageApi.getByCaller('2026-05-01', '2026-05-08');
    expect(essay).toMatchObject({ completionTokens: 3, estimatedCostUsd: 0.75, cacheWriteTokens: 0 });
    expect(essay.promptTokens).toBeUndefined();
    expect(essay.cachedTokens).toBeNull();
    expect(essay.percentage).toBeUndefined();
    expect(other).toMatchObject({ callerType: 'other', promptTokens: 0, estimatedCostUsd: 0, requestCount: 2 });
  });

  it('uses request counts for voice-capable distribution charts and shows duration in recent calls', async () => {
    getSummaryMock.mockResolvedValue({
      startDate: '2026-05-01',
      endDate: '2026-05-08',
      totalRequests: 2,
      successRequests: 2,
      errorRequests: 0,
      totalPromptTokens: 0,
      totalCompletionTokens: 0,
      totalTokens: 0,
      avgDurationMs: 1350,
    });
    getTrendsMock.mockResolvedValue([
      {
        timeLabel: '05-08',
        timestamp: 1,
        totalTokens: 0,
        promptTokens: 0,
        completionTokens: 0,
        requestCount: 2,
      },
    ]);
    getByModelMock.mockResolvedValue([
      {
        modelId: 'TeleAI/TeleSpeechASR',
        requestCount: 2,
        totalTokens: 0,
        promptTokens: 0,
        completionTokens: 0,
      },
    ]);
    getByCallerMock.mockResolvedValue([
      {
        callerType: 'voice_input',
        displayName: 'Voice Input',
        requestCount: 2,
        totalTokens: 0,
      },
    ]);
    getRecentMock.mockResolvedValue([
      {
        id: 'voice-1',
        callerType: 'voice_input',
        modelId: 'TeleAI/TeleSpeechASR',
        providerId: 'siliconflow',
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        durationMs: 1350,
        success: true,
        createdAt: '2026-05-08T10:00:00.000Z',
      },
    ]);

    render(<LlmUsageStatsPage embedded />);

    await waitFor(() => {
      expect(getRecentMock).toHaveBeenCalled();
    });

    await waitFor(() => {
      expect(screen.getAllByText('1.4s').length).toBeGreaterThanOrEqual(2);
    });

    const piePayloads = screen.getAllByTestId('pie-data').map((node) => node.textContent ?? '');
    expect(piePayloads.some((payload) => payload.includes('"value":2'))).toBe(true);
  });

  it('shows a dash for success rate when there are no requests yet', async () => {
    getSummaryMock.mockResolvedValue({
      startDate: '2026-05-01',
      endDate: '2026-05-08',
      totalRequests: 0,
      successRequests: 0,
      errorRequests: 0,
      totalPromptTokens: 0,
      totalCompletionTokens: 0,
      totalTokens: 0,
      avgDurationMs: undefined,
    });
    getTrendsMock.mockResolvedValue([]);
    getByModelMock.mockResolvedValue([]);
    getByCallerMock.mockResolvedValue([]);
    getRecentMock.mockResolvedValue([]);

    render(<LlmUsageStatsPage embedded />);

    await waitFor(() => {
      expect(getSummaryMock).toHaveBeenCalled();
    });

    expect(screen.getByText('Success Rate')).toBeInTheDocument();
    expect(screen.getAllByText('-').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('0 / 0')).toBeInTheDocument();
    expect(screen.queryByText('0.0%')).not.toBeInTheDocument();
  });

  it('shows 0% instead of 0.0% when the ratio is a real zero', async () => {
    getSummaryMock.mockResolvedValue({
      startDate: '2026-05-01',
      endDate: '2026-05-08',
      totalRequests: 2,
      successRequests: 0,
      errorRequests: 2,
      totalPromptTokens: 0,
      totalCompletionTokens: 0,
      totalTokens: 0,
      avgDurationMs: 800,
    });
    getTrendsMock.mockResolvedValue([]);
    getByModelMock.mockResolvedValue([]);
    getByCallerMock.mockResolvedValue([]);
    getRecentMock.mockResolvedValue([]);

    render(<LlmUsageStatsPage embedded />);

    await waitFor(() => {
      expect(getSummaryMock).toHaveBeenCalled();
    });

    expect(screen.getByText('Success Rate')).toBeInTheDocument();
    expect(screen.getByText('0%')).toBeInTheDocument();
    expect(screen.getByText('0 / 2')).toBeInTheDocument();
    expect(screen.queryByText('0.0%')).not.toBeInTheDocument();
  });
});
