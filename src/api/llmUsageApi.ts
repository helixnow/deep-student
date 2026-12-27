import { invoke } from '@tauri-apps/api/core';
import { computePromptCacheMetrics, sanitizeNonNegativeTokens } from '@/utils/promptCacheMetrics';
import type * as Storage from '../../contracts/ipc/generated/F3-storage';

export type CallerType = Storage.CallerType;
export type DailySummary = Storage.DailySummary;
export type ModelSummary = Storage.ModelSummary;
export type SessionUsageSummary = Storage.SessionUsageSummary;
export type UsageTrendPoint = Storage.UsageTrendPoint;
export type TimeGranularity = 'hour' | 'day' | 'week' | 'month';

type WithCallerKey<T> = Omit<T, 'callerType'> & { callerType: string };
export type CallerTypeSummary = WithCallerKey<Storage.CallerTypeSummary> & {
  completionTokens?: number | null;
  customLabel?: string;
  /** Merged groups keep the sum of per-source cache denominators, or null for incomplete data. */
  effectivePromptTokens?: number | null;
};
export type UsageRecord = WithCallerKey<Storage.UsageRecord>;
export type UsageSummary = Omit<Storage.UsageSummary, 'byCallerType'> & { byCallerType?: CallerTypeSummary[] };

// The charts and recent calls share flat translation keys. Older hosts may already send a string.
function withCallerKey<T extends { callerType: CallerType | string }>(row: T): WithCallerKey<T> {
  const key = typeof row.callerType === 'string' ? row.callerType : `other:${row.callerType.other}`;
  const isEssay = key === 'other:essay' || key === 'other:essay_grading' || key === 'essay_grading';
  const callerType = isEssay ? 'essay' : key.startsWith('other:') ? 'other' : key;
  return { ...row, callerType };
}

function cacheDenominator(row: CallerTypeSummary): number | null {
  if (row.effectivePromptTokens !== undefined) return row.effectivePromptTokens;
  const prompt = sanitizeNonNegativeTokens(row.promptTokens);
  const cached = sanitizeNonNegativeTokens(row.cachedTokens);
  if (prompt === undefined || cached === undefined || (prompt < cached && row.cacheWriteTokens == null)) return null;
  // With measured counts, a zero denominator contributes zero to the group.
  return computePromptCacheMetrics(prompt, cached, row.cacheWriteTokens)?.effectivePromptTokens ?? 0;
}

// The host groups by the stored caller string before mapping extensions to { other }.
function callerSummaries(rows: Storage.CallerTypeSummary[]): CallerTypeSummary[] {
  const groups = new Map<string, CallerTypeSummary>();
  for (const raw of rows) {
    const row: CallerTypeSummary = withCallerKey(raw);
    const label = row.displayName?.trim();
    if (row.callerType === 'other' && label && label !== '其他' && label.toLowerCase() !== 'other') {
      row.customLabel = label;
    }
    const key = row.customLabel ? `other:${row.customLabel}` : row.callerType;
    const group = groups.get(key);
    if (!group) {
      groups.set(key, row);
      continue;
    }

    group.requestCount += row.requestCount;
    group.totalTokens += row.totalTokens;
    // A source that excludes cached tokens from its prompt must be normalized before summing.
    const current = cacheDenominator(group);
    const next = cacheDenominator(row);
    group.effectivePromptTokens = current == null || next == null ? null : current + next;
    for (const field of ['promptTokens', 'completionTokens', 'cachedTokens', 'cacheWriteTokens', 'estimatedCostUsd'] as const) {
      const value = row[field];
      if (value != null) group[field] = (group[field] ?? 0) + value;
    }
    delete group.percentage;
  }
  return [...groups.values()];
}

export const LlmUsageApi = {
  getTrends: (days: number, granularity: TimeGranularity = 'day'): Promise<UsageTrendPoint[]> =>
    invoke<UsageTrendPoint[]>('llm_usage_get_trends', { days, granularity }),

  getByModel: (startDate: string, endDate: string): Promise<ModelSummary[]> =>
    invoke<ModelSummary[]>('llm_usage_by_model', { startDate, endDate }),

  getByCaller: (startDate: string, endDate: string): Promise<CallerTypeSummary[]> =>
    invoke<Storage.CallerTypeSummary[]>('llm_usage_by_caller', { startDate, endDate }).then(callerSummaries),

  getSummary: async (startDate?: string, endDate?: string): Promise<UsageSummary> => {
    const summary = await invoke<Storage.UsageSummary>('llm_usage_summary', { startDate, endDate });
    return { ...summary, byCallerType: summary.byCallerType ? callerSummaries(summary.byCallerType) : undefined };
  },

  /** ★ 1.2 会话级累计用量（token + 费用） */
  getSessionSummary: (sessionId: string): Promise<SessionUsageSummary> =>
    invoke<SessionUsageSummary>('llm_usage_session_summary', { sessionId }),

  getRecent: (limit?: number): Promise<UsageRecord[]> =>
    invoke<Storage.UsageRecord[]>('llm_usage_recent', { limit }).then(rows => rows.map(withCallerKey)),

  getDaily: (startDate: string, endDate: string): Promise<DailySummary[]> =>
    invoke<DailySummary[]>('llm_usage_daily', { startDate, endDate }),

  cleanup: (beforeDate: string): Promise<number> =>
    invoke<number>('llm_usage_cleanup', { beforeDate }),
};

export default LlmUsageApi;
