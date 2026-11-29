import { invoke } from '@tauri-apps/api/core';

export interface UsageTrendPoint {
  timeLabel: string;
  timestamp: number;
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  requestCount: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  estimatedCostUsd?: number;
  successRate?: number;
}

export interface ModelSummary {
  modelId: string;
  requestCount: number;
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  estimatedCostUsd?: number;
  percentage?: number;
  avgTokensPerRequest?: number;
}

export interface CallerTypeSummary {
  callerType: string;
  displayName: string;
  requestCount: number;
  promptTokens?: number;
  totalTokens: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  estimatedCostUsd?: number;
  percentage?: number;
}

export type CallerType =
  | 'chat_v2'
  | 'translation'
  | 'anki'
  | 'analysis'
  | 'exam_sheet'
  | 'memory'
  | 'vfs_indexing'
  | 'embedding'
  | 'reranker'
  | 'voice_input'
  | 'media_transcription'
  | { other: string };

export interface DailySummary {
  date: string;
  callerType?: CallerType | null;
  modelId?: string | null;
  requestCount: number;
  successCount: number;
  errorCount: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalTokens: number;
  totalReasoningTokens?: number | null;
  totalCachedTokens?: number | null;
  totalEstimatedCostUsd?: number | null;
  avgDurationMs?: number | null;
}

export interface UsageSummary {
  startDate: string;
  endDate: string;
  totalRequests: number;
  successRequests: number;
  errorRequests: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalTokens: number;
  totalReasoningTokens?: number;
  totalCachedTokens?: number;
  totalCacheWriteTokens?: number;
  totalEstimatedCostUsd?: number;
  avgTokensPerRequest?: number;
  avgDurationMs?: number;
  byCallerType?: CallerTypeSummary[];
  byModel?: ModelSummary[];
  trendPoints?: UsageTrendPoint[];
}

export interface UsageRecord {
  id: string;
  callerType: string;
  callerId?: string;
  variantId?: string;
  runId?: string;
  modelId: string;
  configId?: string;
  providerId?: string;
  adapter?: string;
  tokenSource?: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  reasoningTokens?: number;
  cachedTokens?: number;
  /** Omitted means unmeasured; an explicit 0 is a measured no-write result. */
  cacheWriteTokens?: number;
  estimatedCostUsd?: number;
  durationMs?: number;
  success: boolean;
  errorMessage?: string;
  createdAt: string;
}

export type TimeGranularity = 'hour' | 'day' | 'week' | 'month';

/** ★ 1.2 会话级用量汇总 */
export interface SessionUsageSummary {
  sessionId: string;
  requestCount: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  estimatedCostUsd?: number;
}

export const LlmUsageApi = {
  getTrends: (days: number, granularity: TimeGranularity = 'day'): Promise<UsageTrendPoint[]> =>
    invoke<UsageTrendPoint[]>('llm_usage_get_trends', { days, granularity }),

  getByModel: (startDate: string, endDate: string): Promise<ModelSummary[]> =>
    invoke<ModelSummary[]>('llm_usage_by_model', { startDate, endDate }),

  getByCaller: (startDate: string, endDate: string): Promise<CallerTypeSummary[]> =>
    invoke<CallerTypeSummary[]>('llm_usage_by_caller', { startDate, endDate }),

  getSummary: (startDate?: string, endDate?: string): Promise<UsageSummary> =>
    invoke<UsageSummary>('llm_usage_summary', { startDate, endDate }),

  /** ★ 1.2 会话级累计用量（token + 费用） */
  getSessionSummary: (sessionId: string): Promise<SessionUsageSummary> =>
    invoke<SessionUsageSummary>('llm_usage_session_summary', { sessionId }),

  getRecent: (limit?: number): Promise<UsageRecord[]> =>
    invoke<UsageRecord[]>('llm_usage_recent', { limit }),

  getDaily: (startDate: string, endDate: string): Promise<DailySummary[]> =>
    invoke<DailySummary[]>('llm_usage_daily', { startDate, endDate }),

  cleanup: (beforeDate: string): Promise<number> =>
    invoke<number>('llm_usage_cleanup', { beforeDate }),
};

export default LlmUsageApi;
