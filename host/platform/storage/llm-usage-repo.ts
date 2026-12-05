/**
 * LLM usage 的查询与写入（`dstu-storage/src/llm_usage/repo.rs`，SQL 原样）与 `database.rs` 的统计辅助。
 */
import type { SqlExecutor, SqlParam } from './api.ts';
import { storageLog } from './logging.ts';
import { canonicalRfc3339Z, parseRfc3339Millis, rfc3339DateBoundary, rfc3339NowZ, rfc3339ZFromMillis } from './time.ts';
import {
  callerTypeDisplayName,
  callerTypeFromStr,
  callerTypeToString,
  computeUsageAverages,
  type CallerTypeSummary,
  type DailySummary,
  type ModelSummary,
  type SessionUsageSummary,
  type TimeGranularity,
  type UsageRecord,
  type UsageSummary,
  type UsageTrendPoint,
} from './llm-usage-models.ts';

const LOG_TARGET = 'dstu_storage::llm_usage';

/** Ratio of cached prompt tokens to total prompt tokens, clamped to [0, 1]. */
export function computeCacheHitRate(cachedTokens: number, promptTokens: number): number {
  if (!Number.isFinite(promptTokens) || promptTokens <= 0) return 0;
  if (!Number.isFinite(cachedTokens) || cachedTokens <= 0) return 0;
  return Math.max(0, Math.min(1, cachedTokens / promptTokens));
}

const U32_MAX = 0xffff_ffff;
const MAX_SQLITE_WINDOW_DAYS = 36_500;
/**
 * 按宿主本地时区将 RFC3339 `timestamp`（含 `Z` / `+00:00` / 偏移量）切分到自然日 `YYYY-MM-DD`。
 * 相比静态生成列 `date_key`（按 UTC 截断），可消除东八区 00:00–07:59「今日 0 次请求」的跨日错位；
 * 若遇到历史异常时间戳（SQLite `date()` 返回 NULL），回退至 `date_key` 保持健壮。
 */
const LOCAL_DATE_EXPR = "COALESCE(date(timestamp, 'localtime'), date_key)";
const YMD_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function formatLocalDateKeyFromMillis(millis: number): string {
  const d = new Date(millis);
  const year = String(d.getFullYear()).padStart(4, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function normalizeLocalDateFilter(raw: string): string {
  const trimmed = raw.trim();
  if (YMD_DATE_RE.test(trimmed)) return trimmed;
  const millis = parseRfc3339Millis(trimmed);
  if (millis !== null) return formatLocalDateKeyFromMillis(millis);
  return trimmed;
}

/**
 * 在精确本地自然日过滤前叠加可走 `idx_llm_usage_logs_date_*` B-tree 索引的 ±1 天粗粒度预过滤，
 * 既避免全表扫描，又完整覆盖跨 UTC/本地零点边界的记录。
 */
function localDateRangeFilter(
  startDate?: string | null,
  endDate?: string | null,
): { where: string; params: SqlParam[] } {
  const clauses: string[] = [];
  const params: SqlParam[] = [];
  if (startDate !== null && startDate !== undefined) {
    const start = normalizeLocalDateFilter(startDate);
    if (YMD_DATE_RE.test(start)) {
      clauses.push("date_key >= date(?, '-1 day')");
      params.push(start);
    }
    clauses.push(`${LOCAL_DATE_EXPR} >= ?`);
    params.push(start);
  }
  if (endDate !== null && endDate !== undefined) {
    const end = normalizeLocalDateFilter(endDate);
    if (YMD_DATE_RE.test(end)) {
      clauses.push("date_key <= date(?, '+1 day')");
      params.push(end);
    }
    clauses.push(`${LOCAL_DATE_EXPR} <= ?`);
    params.push(end);
  }
  return {
    where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
  };
}

function tableColumns(conn: SqlExecutor, table: string): Set<string> {
  try {
    const rows = conn.all<{ name?: unknown }>(`PRAGMA table_info(${table})`);
    const columns = new Set<string>();
    for (const row of rows) {
      if (typeof row.name === 'string') columns.add(row.name);
    }
    return columns;
  } catch {
    return new Set<string>();
  }
}

function cacheWriteSumSql(
  conn: SqlExecutor,
  alias: string,
  columns: ReadonlySet<string> = tableColumns(conn, 'llm_usage_logs'),
): string {
  return columns.has('cache_write_tokens')
    ? `COALESCE(SUM(cache_write_tokens), 0) AS ${alias}`
    : `0 AS ${alias}`;
}

function recentWindowFilter(days: number): { where: string; params: SqlParam[] } {
  const safeDays = Number.isFinite(days) ? Math.max(0, Math.trunc(days)) : 0;
  if (safeDays > MAX_SQLITE_WINDOW_DAYS) {
    return { where: '', params: [] };
  }
  if (safeDays === 0) {
    return {
      where: "WHERE timestamp >= strftime('%Y-%m-%dT%H:%M:%S', 'now', 'localtime', 'start of day', 'utc')",
      params: [],
    };
  }
  return {
    where: "WHERE timestamp >= strftime('%Y-%m-%dT%H:%M:%S', 'now', ?)",
    params: [`-${safeDays} days`],
  };
}

export interface UsageTrendPointWithCache extends UsageTrendPoint {
  cachedTokens: number;
  cacheWriteTokens: number;
  cacheHitRate: number;
}

export interface ModelSummaryWithCache extends ModelSummary {
  cachedTokens: number;
  cacheWriteTokens: number;
  cacheHitRate: number;
}

export interface CallerTypeSummaryWithCache extends CallerTypeSummary {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  cacheHitRate: number;
}

export interface SessionUsageSummaryWithCache extends SessionUsageSummary {
  cachedTokens: number;
  cacheWriteTokens: number;
  cacheHitRate: number;
}

export interface UsageSummaryWithCache extends UsageSummary {
  totalCacheWriteTokens: number;
  cacheHitRate: number;
}

export interface ProviderSummary {
  providerId: string;
  requestCount: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  cacheHitRate: number;
  estimatedCostUsd?: number | null;
}

/** Wire-shape projections for IPC commands locked to `contracts/ipc/F3-storage.json` (`additionalProperties: false`). */
export function toWireUsageTrendPoint(point: UsageTrendPoint | UsageTrendPointWithCache): UsageTrendPoint {
  return {
    timeLabel: point.timeLabel,
    timestamp: point.timestamp,
    totalTokens: point.totalTokens,
    promptTokens: point.promptTokens,
    completionTokens: point.completionTokens,
    requestCount: point.requestCount,
    ...(point.cachedTokens === undefined ? {} : { cachedTokens: point.cachedTokens }),
    ...(point.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: point.cacheWriteTokens }),
    ...(point.estimatedCostUsd === undefined ? {} : { estimatedCostUsd: point.estimatedCostUsd }),
    ...(point.successRate === undefined ? {} : { successRate: point.successRate }),
  };
}

export function toWireModelSummary(summary: ModelSummary | ModelSummaryWithCache): ModelSummary {
  return {
    modelId: summary.modelId,
    requestCount: summary.requestCount,
    promptTokens: summary.promptTokens,
    completionTokens: summary.completionTokens,
    totalTokens: summary.totalTokens,
    ...(summary.cachedTokens === undefined ? {} : { cachedTokens: summary.cachedTokens }),
    ...(summary.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: summary.cacheWriteTokens }),
    ...(summary.estimatedCostUsd === undefined ? {} : { estimatedCostUsd: summary.estimatedCostUsd }),
    ...(summary.percentage === undefined ? {} : { percentage: summary.percentage }),
    ...(summary.avgTokensPerRequest === undefined ? {} : { avgTokensPerRequest: summary.avgTokensPerRequest }),
  };
}

export function toWireCallerTypeSummary(summary: CallerTypeSummary | CallerTypeSummaryWithCache): CallerTypeSummary {
  return {
    callerType: summary.callerType,
    displayName: summary.displayName,
    requestCount: summary.requestCount,
    ...(summary.promptTokens === undefined ? {} : { promptTokens: summary.promptTokens }),
    totalTokens: summary.totalTokens,
    ...(summary.cachedTokens === undefined ? {} : { cachedTokens: summary.cachedTokens }),
    ...(summary.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: summary.cacheWriteTokens }),
    ...(summary.estimatedCostUsd === undefined ? {} : { estimatedCostUsd: summary.estimatedCostUsd }),
    ...(summary.percentage === undefined ? {} : { percentage: summary.percentage }),
  };
}

export function toWireUsageSummary(summary: UsageSummary | UsageSummaryWithCache): UsageSummary {
  return {
    startDate: summary.startDate,
    endDate: summary.endDate,
    totalRequests: summary.totalRequests,
    successRequests: summary.successRequests,
    errorRequests: summary.errorRequests,
    totalPromptTokens: summary.totalPromptTokens,
    totalCompletionTokens: summary.totalCompletionTokens,
    totalTokens: summary.totalTokens,
    ...(summary.totalReasoningTokens === undefined ? {} : { totalReasoningTokens: summary.totalReasoningTokens }),
    ...(summary.totalCachedTokens === undefined ? {} : { totalCachedTokens: summary.totalCachedTokens }),
    ...(summary.totalCacheWriteTokens === undefined ? {} : { totalCacheWriteTokens: summary.totalCacheWriteTokens }),
    ...(summary.totalEstimatedCostUsd === undefined ? {} : { totalEstimatedCostUsd: summary.totalEstimatedCostUsd }),
    ...(summary.avgTokensPerRequest === undefined ? {} : { avgTokensPerRequest: summary.avgTokensPerRequest }),
    ...(summary.avgDurationMs === undefined ? {} : { avgDurationMs: summary.avgDurationMs }),
    ...(summary.byCallerType === undefined
      ? {}
      : { byCallerType: summary.byCallerType === null ? null : summary.byCallerType.map(toWireCallerTypeSummary) }),
    ...(summary.byModel === undefined
      ? {}
      : { byModel: summary.byModel === null ? null : summary.byModel.map(toWireModelSummary) }),
    ...(summary.trendPoints === undefined
      ? {}
      : { trendPoints: summary.trendPoints === null ? null : summary.trendPoints.map(toWireUsageTrendPoint) }),
  };
}

export function toWireSessionUsageSummary(summary: SessionUsageSummary | SessionUsageSummaryWithCache): SessionUsageSummary {
  return {
    sessionId: summary.sessionId,
    requestCount: summary.requestCount,
    promptTokens: summary.promptTokens,
    completionTokens: summary.completionTokens,
    totalTokens: summary.totalTokens,
    ...(summary.cachedTokens === undefined ? {} : { cachedTokens: summary.cachedTokens }),
    ...(summary.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: summary.cacheWriteTokens }),
    ...(summary.estimatedCostUsd === undefined ? {} : { estimatedCostUsd: summary.estimatedCostUsd }),
  };
}

function optional<T>(value: T | null | undefined): T | null {
  return value === undefined ? null : value;
}

function num(value: unknown): number {
  return typeof value === 'bigint' ? Number(value) : (value as number);
}

function nonNegInt(value: unknown, max?: number): number {
  const raw = typeof value === 'bigint' ? Number(value) : typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(raw)) return 0;
  const clamped = Math.max(0, Math.trunc(raw));
  return max !== undefined && clamped > max ? max : clamped;
}

function text(value: unknown): string {
  return String(value);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `parse_rfc3339_utc` then serde's `DateTime<Utc>` (`Z`, AutoSi). */
function timestampOrNull(value: unknown): string | null {
  return typeof value === 'string' ? canonicalRfc3339Z(value) : null;
}

/** `LlmUsageRepo::infer_provider`（repo.rs:124）。 */
export function inferProvider(modelId: string): string {
  const model = modelId.toLowerCase();
  if (model.includes('gpt') || model.includes('o1') || model.includes('o3')) return 'openai';
  if (model.includes('claude')) return 'anthropic';
  if (model.includes('gemini') || model.includes('gemma')) return 'google';
  if (model.includes('deepseek')) return 'deepseek';
  if (model.includes('qwen') || model.includes('qwq')) return 'alibaba';
  if (model.includes('llama') || model.includes('mixtral') || model.includes('mistral')) return 'meta/mistral';
  if (model.includes('embedding') || model.includes('bge')) return 'embedding';
  if (model.includes('rerank')) return 'reranker';
  return 'unknown';
}

export function insertParams(record: UsageRecord, provider: string): SqlParam[] {
  return [
    record.id,
    record.createdAt,
    provider,
    record.modelId,
    optional(record.adapter),
    optional(record.configId),
    record.promptTokens,
    record.completionTokens,
    record.totalTokens,
    optional(record.reasoningTokens),
    optional(record.cachedTokens),
    optional(record.cacheWriteTokens),
    record.tokenSource ?? 'api',
    optional(record.durationMs),
    optional(record.firstTokenMs),
    callerTypeToString(record.callerType),
    optional(record.callerId),
    optional(record.variantId),
    optional(record.runId),
    record.success ? 'success' : 'error',
    optional(record.errorMessage),
    optional(record.estimatedCostUsd),
  ];
}

export const INSERT_USAGE_SQL = `
INSERT INTO llm_usage_logs (
    id, timestamp, provider, model, adapter, api_config_id,
    prompt_tokens, completion_tokens, total_tokens,
    reasoning_tokens, cached_tokens, cache_write_tokens, token_source,
    duration_ms, first_token_ms, caller_type, session_id, variant_id, run_id,
    status, error_message, cost_estimate
) VALUES (
    ?, ?, ?, ?, ?, ?,
    ?, ?, ?, ?, ?, ?, ?,
    ?, ?, ?, ?, ?, ?,
    ?, ?, ?
)`;

/** `LlmUsageRepo::insert_usage`（repo.rs:34）。 */
export function insertUsage(conn: SqlExecutor, record: UsageRecord): void {
  const provider = record.providerId ?? inferProvider(record.modelId);
  conn.run(INSERT_USAGE_SQL, insertParams(record, provider));
  logCacheDebugUsage(record);
}

/**
 * `LlmUsageRepo::insert_usage_batch`（repo.rs:162）：Rust counts per-record
 * successes and keeps the transaction alive on a failed insert (`is_ok()`),
 * committing whatever succeeded.
 */
export function insertUsageBatch(conn: SqlExecutor, records: readonly UsageRecord[]): number {
  if (records.length === 0) return 0;
  conn.run('BEGIN');
  let count = 0;
  try {
    for (const record of records) {
      try {
        const provider = record.providerId ?? inferProvider(record.modelId);
        conn.run(INSERT_USAGE_SQL, insertParams(record, provider));
        logCacheDebugUsage(record);
        count += 1;
      } catch (error) {
        storageLog(LOG_TARGET, 'debug', `[LlmUsageRepo] 批量插入记录 ${record.id} 失败（已跳过）: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    conn.run('COMMIT');
  } catch (error) {
    try { conn.run('ROLLBACK'); }
    catch (rollbackError) {
      storageLog(LOG_TARGET, 'warn', `[LlmUsageRepo] 回滚批量插入事务失败: ${String(rollbackError)}`);
    }
    throw error;
  }
  return count;
}

let cacheDebugSource: () => boolean = () => false;

/** Desktop wires `CHAT_V2_CACHE_DEBUG === '1'` here (storage plugin); platforms without an environment stay off. */
export function setCacheDebugSource(source: () => boolean): void {
  cacheDebugSource = source;
}

/** mod.rs:32 `cache_debug_enabled`: re-evaluated on every call, like Rust's `std::env::var`. */
export function cacheDebugEnabled(): boolean {
  return cacheDebugSource();
}

/** `LlmUsageRepo::cache_debug_usage_line`（repo.rs:96）。 */
export function cacheDebugUsageLine(record: UsageRecord): string {
  const cached = record.cachedTokens ?? 0;
  const hit = computeCacheHitRate(cached, record.promptTokens) * 100;
  return `[PromptCache] usage: scope=${record.callerId ?? '-'}::${record.variantId ?? '-'}, model=${record.modelId}, prompt=${record.promptTokens}, cached=${cached}, cache_write=${record.cacheWriteTokens ?? 0}, hit=${hit.toFixed(1)}%`;
}

export function logCacheDebugUsage(record: UsageRecord): void {
  if (cacheDebugEnabled()) storageLog(LOG_TARGET, 'info', cacheDebugUsageLine(record));
}

/** `LlmUsageRepo::get_usage_trends`（repo.rs:239）。 */
export function getUsageTrends(conn: SqlExecutor, days: number, granularity: TimeGranularity): UsageTrendPointWithCache[] {
  const format = granularity === 'hour' ? '%Y-%m-%d %H:00'
    : granularity === 'week' ? '%Y-W%W'
      : granularity === 'month' ? '%Y-%m' : '%Y-%m-%d';
  const cacheWriteSelect = cacheWriteSumSql(conn, 'cache_write_tokens');
  const { where, params } = recentWindowFilter(days);
  const rows = conn.all(
    `SELECT strftime('${format}', timestamp, 'localtime') AS time_key,
            COALESCE(SUM(total_tokens), 0) AS total_tokens,
            COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
            COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
            COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
            ${cacheWriteSelect},
            COUNT(*) AS call_count,
            MIN(timestamp) AS first_ts,
            SUM(cost_estimate) AS total_cost_estimate
       FROM llm_usage_logs
       ${where}
      GROUP BY time_key
     HAVING time_key IS NOT NULL
      ORDER BY time_key ASC`,
    params,
  );
  const points: UsageTrendPointWithCache[] = [];
  for (const row of rows) {
    if (row.time_key === null || row.time_key === undefined) continue;
    const first = row.first_ts === null || row.first_ts === undefined ? '' : text(row.first_ts);
    const parsed = parseRfc3339Millis(first);
    const promptTokens = nonNegInt(row.prompt_tokens);
    const cachedTokens = nonNegInt(row.cached_tokens);
    const cacheWriteTokens = nonNegInt(row.cache_write_tokens);
    points.push({
      timeLabel: text(row.time_key),
      timestamp: parsed === null ? 0 : Math.trunc(parsed),
      totalTokens: nonNegInt(row.total_tokens),
      promptTokens,
      completionTokens: nonNegInt(row.completion_tokens),
      cachedTokens,
      cacheWriteTokens,
      cacheHitRate: computeCacheHitRate(cachedTokens, promptTokens),
      requestCount: nonNegInt(row.call_count, U32_MAX),
      ...(row.total_cost_estimate === null || row.total_cost_estimate === undefined
        ? {}
        : { estimatedCostUsd: num(row.total_cost_estimate) }),
    });
  }
  return points;
}

/** `LlmUsageRepo::get_usage_by_model`（repo.rs:296）。 */
export function getUsageByModel(conn: SqlExecutor, startDate: string, endDate: string): ModelSummaryWithCache[] {
  const cacheWriteSelect = cacheWriteSumSql(conn, 'total_cache_write_tokens');
  const { where, params } = localDateRangeFilter(startDate, endDate);
  const rows = conn.all(
    `SELECT model, COUNT(*) AS call_count,
            COALESCE(SUM(prompt_tokens), 0) AS total_prompt_tokens,
            COALESCE(SUM(completion_tokens), 0) AS total_completion_tokens,
            COALESCE(SUM(total_tokens), 0) AS total_tokens,
            COALESCE(SUM(cached_tokens), 0) AS total_cached_tokens,
            ${cacheWriteSelect},
            SUM(cost_estimate) AS total_cost_estimate
       FROM llm_usage_logs
       ${where}
      GROUP BY model
      ORDER BY total_tokens DESC, model ASC`,
    params,
  );
  return rows.map((row) => {
    const promptTokens = nonNegInt(row.total_prompt_tokens);
    const cachedTokens = nonNegInt(row.total_cached_tokens);
    const cacheWriteTokens = nonNegInt(row.total_cache_write_tokens);
    return {
      modelId: text(row.model),
      requestCount: nonNegInt(row.call_count),
      promptTokens,
      completionTokens: nonNegInt(row.total_completion_tokens),
      totalTokens: nonNegInt(row.total_tokens),
      cachedTokens,
      cacheWriteTokens,
      cacheHitRate: computeCacheHitRate(cachedTokens, promptTokens),
      ...(row.total_cost_estimate === null || row.total_cost_estimate === undefined
        ? {}
        : { estimatedCostUsd: num(row.total_cost_estimate) }),
    };
  });
}

/** `LlmUsageRepo::get_usage_by_caller`（repo.rs:337）。 */
export function getUsageByCaller(conn: SqlExecutor, startDate: string, endDate: string): CallerTypeSummaryWithCache[] {
  const cacheWriteSelect = cacheWriteSumSql(conn, 'total_cache_write_tokens');
  const { where, params } = localDateRangeFilter(startDate, endDate);
  const rows = conn.all(
    `SELECT caller_type, COUNT(*) AS call_count,
            COALESCE(SUM(prompt_tokens), 0) AS total_prompt_tokens,
            COALESCE(SUM(completion_tokens), 0) AS total_completion_tokens,
            COALESCE(SUM(total_tokens), 0) AS total_tokens,
            COALESCE(SUM(cached_tokens), 0) AS total_cached_tokens,
            ${cacheWriteSelect},
            SUM(cost_estimate) AS total_cost_estimate
       FROM llm_usage_logs
       ${where}
      GROUP BY caller_type
      ORDER BY total_tokens DESC, caller_type ASC`,
    params,
  );
  return rows.map((row) => {
    const callerType = callerTypeFromStr(text(row.caller_type));
    const promptTokens = nonNegInt(row.total_prompt_tokens);
    const cachedTokens = nonNegInt(row.total_cached_tokens);
    const cacheWriteTokens = nonNegInt(row.total_cache_write_tokens);
    return {
      callerType,
      displayName: callerTypeDisplayName(callerType),
      requestCount: nonNegInt(row.call_count),
      promptTokens,
      completionTokens: nonNegInt(row.total_completion_tokens),
      totalTokens: nonNegInt(row.total_tokens),
      cachedTokens,
      cacheWriteTokens,
      cacheHitRate: computeCacheHitRate(cachedTokens, promptTokens),
      ...(row.total_cost_estimate === null || row.total_cost_estimate === undefined
        ? {}
        : { estimatedCostUsd: num(row.total_cost_estimate) }),
    };
  });
}

/** Group LLM usage and prompt cache read/write metrics by provider/vendor over `[startDate, endDate]`. */
export function getUsageByProvider(conn: SqlExecutor, startDate: string, endDate: string): ProviderSummary[] {
  const cacheWriteSelect = cacheWriteSumSql(conn, 'total_cache_write_tokens');
  const { where, params } = localDateRangeFilter(startDate, endDate);
  const rows = conn.all(
    `SELECT COALESCE(NULLIF(TRIM(provider), ''), 'unknown') AS provider_key,
            COUNT(*) AS call_count,
            COALESCE(SUM(prompt_tokens), 0) AS total_prompt_tokens,
            COALESCE(SUM(completion_tokens), 0) AS total_completion_tokens,
            COALESCE(SUM(total_tokens), 0) AS total_tokens,
            COALESCE(SUM(cached_tokens), 0) AS total_cached_tokens,
            ${cacheWriteSelect},
            SUM(cost_estimate) AS total_cost_estimate
       FROM llm_usage_logs
       ${where}
      GROUP BY provider_key
      ORDER BY total_tokens DESC, provider_key ASC`,
    params,
  );
  return rows.map((row) => {
    const promptTokens = nonNegInt(row.total_prompt_tokens);
    const cachedTokens = nonNegInt(row.total_cached_tokens);
    const cacheWriteTokens = nonNegInt(row.total_cache_write_tokens);
    return {
      providerId: text(row.provider_key),
      requestCount: nonNegInt(row.call_count),
      promptTokens,
      completionTokens: nonNegInt(row.total_completion_tokens),
      totalTokens: nonNegInt(row.total_tokens),
      cachedTokens,
      cacheWriteTokens,
      cacheHitRate: computeCacheHitRate(cachedTokens, promptTokens),
      ...(row.total_cost_estimate === null || row.total_cost_estimate === undefined
        ? {}
        : { estimatedCostUsd: num(row.total_cost_estimate) }),
    };
  });
}

function parseDateBoundary(value: string, endOfDay: boolean): string | null {
  return rfc3339DateBoundary(value, endOfDay);
}

/** `LlmUsageRepo::get_usage_summary`（repo.rs:378）。 */
export function getUsageSummary(conn: SqlExecutor, startDate?: string | null, endDate?: string | null): UsageSummaryWithCache {
  const { where, params } = localDateRangeFilter(startDate, endDate);

  const cacheWriteSelect = cacheWriteSumSql(conn, 'total_cache_write_tokens');
  const row = conn.one(
    `SELECT COUNT(*) AS total_calls,
            COALESCE(SUM(prompt_tokens), 0) AS total_prompt_tokens,
            COALESCE(SUM(completion_tokens), 0) AS total_completion_tokens,
            COALESCE(SUM(total_tokens), 0) AS total_tokens,
            COALESCE(SUM(reasoning_tokens), 0) AS total_reasoning_tokens,
            COALESCE(SUM(cached_tokens), 0) AS total_cached_tokens,
            ${cacheWriteSelect},
            COALESCE(SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END), 0) AS success_count,
            COALESCE(SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END), 0) AS error_count,
            SUM(cost_estimate) AS total_cost_estimate,
            AVG(duration_ms) AS avg_duration_ms,
            MIN(timestamp) AS first_timestamp,
            MAX(timestamp) AS last_timestamp
       FROM llm_usage_logs
       ${where}`,
    params,
  );

  const now = rfc3339NowZ();
  const first = timestampOrNull(row.first_timestamp);
  const last = timestampOrNull(row.last_timestamp);
  const requestedStart = startDate ? parseDateBoundary(startDate, false) : null;
  const requestedEnd = endDate ? parseDateBoundary(endDate, true) : null;
  const totalPromptTokens = nonNegInt(row.total_prompt_tokens);
  const totalCachedTokens = nonNegInt(row.total_cached_tokens);
  const totalCacheWriteTokens = nonNegInt(row.total_cache_write_tokens);
  const summary: UsageSummaryWithCache = {
    startDate: (requestedStart === null ? null : canonicalRfc3339Z(requestedStart)) ?? first ?? now,
    endDate: (requestedEnd === null ? null : canonicalRfc3339Z(requestedEnd)) ?? last ?? now,
    totalRequests: nonNegInt(row.total_calls),
    successRequests: nonNegInt(row.success_count),
    errorRequests: nonNegInt(row.error_count),
    totalPromptTokens,
    totalCompletionTokens: nonNegInt(row.total_completion_tokens),
    totalTokens: nonNegInt(row.total_tokens),
    totalReasoningTokens: nonNegInt(row.total_reasoning_tokens),
    totalCachedTokens,
    totalCacheWriteTokens,
    cacheHitRate: computeCacheHitRate(totalCachedTokens, totalPromptTokens),
    ...(row.total_cost_estimate === null || row.total_cost_estimate === undefined
      ? {}
      : { totalEstimatedCostUsd: num(row.total_cost_estimate) }),
    ...(row.avg_duration_ms === null || row.avg_duration_ms === undefined
      ? {}
      : { avgDurationMs: num(row.avg_duration_ms) }),
  };
  computeUsageAverages(summary);
  return summary;
}

/**
 * `LlmUsageRepo::get_session_usage`（repo.rs:450-480）。
 *
 * G1 有意偏离：Rust :464 写成 `WHERE caller_id = ?1`，但 llm_usage 迁移从未建 caller_id 列，
 * Rust 运行时同样报 `no such column: caller_id`。record.caller_id 实际写入 session_id 列
 * （repo.rs:49/73、collector.rs:299），读取时也从 session_id 映射回 caller_id（repo.rs:497/523），
 * 与 :450 注释“caller_id = session_id”一致，因此这里按 session_id 过滤；schema 不变。
 */
// RUST-FIX(RF-W07-llm-usage-session-caller-id): Rust queries a caller_id column no migration creates.
export function getSessionUsage(conn: SqlExecutor, sessionId: string): SessionUsageSummaryWithCache {
  const cacheWriteSelect = cacheWriteSumSql(conn, 'cache_write_tokens');
  const row = conn.one(
    `SELECT COUNT(*) AS request_count,
            COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
            COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
            COALESCE(SUM(total_tokens), 0) AS total_tokens,
            COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
            ${cacheWriteSelect},
            SUM(cost_estimate) AS cost_estimate
       FROM llm_usage_logs
      WHERE session_id = ?`,
    [sessionId],
  );
  const promptTokens = nonNegInt(row.prompt_tokens);
  const cachedTokens = nonNegInt(row.cached_tokens);
  const cacheWriteTokens = nonNegInt(row.cache_write_tokens);
  return {
    sessionId,
    requestCount: nonNegInt(row.request_count),
    promptTokens,
    completionTokens: nonNegInt(row.completion_tokens),
    totalTokens: nonNegInt(row.total_tokens),
    cachedTokens,
    cacheWriteTokens,
    cacheHitRate: computeCacheHitRate(cachedTokens, promptTokens),
    ...(row.cost_estimate === null || row.cost_estimate === undefined
      ? {}
      : { estimatedCostUsd: num(row.cost_estimate) }),
  };
}

/** `LlmUsageRepo::get_recent_usage_page`（repo.rs:516）。 */
export function getRecentUsagePage(conn: SqlExecutor, offset: number, limit: number): UsageRecord[] {
  const cols = tableColumns(conn, 'llm_usage_logs');
  const optionalCol = (name: string): string => (cols.has(name) ? name : `NULL AS ${name}`);
  const rows = conn.all(
    `SELECT id, timestamp, provider, model, api_config_id,
            prompt_tokens, completion_tokens, total_tokens,
            reasoning_tokens, cached_tokens,
            duration_ms, ${optionalCol('first_token_ms')}, caller_type, session_id, status, error_message, cost_estimate,
            ${optionalCol('adapter')}, ${optionalCol('token_source')},
            ${optionalCol('cache_write_tokens')}, ${optionalCol('variant_id')}, ${optionalCol('run_id')}
       FROM llm_usage_logs
      ORDER BY timestamp DESC, id DESC
      LIMIT ? OFFSET ?`,
    [limit, offset],
  );
  return rows.map((row) => {
    const rawTimestamp = text(row.timestamp);
    const parsed = parseRfc3339Millis(rawTimestamp);
    if (parsed === null) {
      storageLog(LOG_TARGET, 'warn', `[LlmUsageRepo] Failed to parse timestamp '${rawTimestamp}', using epoch fallback`);
    }
    const createdAt = parsed === null
      ? rfc3339ZFromMillis(0)
      : (canonicalRfc3339Z(rawTimestamp) ?? rfc3339ZFromMillis(parsed));
    return {
      id: text(row.id),
      callerType: callerTypeFromStr(text(row.caller_type)),
      ...(row.session_id === null || row.session_id === undefined ? {} : { callerId: text(row.session_id) }),
      ...(row.variant_id === null || row.variant_id === undefined ? {} : { variantId: text(row.variant_id) }),
      ...(row.run_id === null || row.run_id === undefined ? {} : { runId: text(row.run_id) }),
      modelId: text(row.model),
      ...(row.api_config_id === null || row.api_config_id === undefined ? {} : { configId: text(row.api_config_id) }),
      ...(row.provider === null || row.provider === undefined ? {} : { providerId: text(row.provider) }),
      ...(row.adapter === null || row.adapter === undefined ? {} : { adapter: text(row.adapter) }),
      ...(row.token_source === null || row.token_source === undefined ? {} : { tokenSource: text(row.token_source) }),
      promptTokens: nonNegInt(row.prompt_tokens, U32_MAX),
      completionTokens: nonNegInt(row.completion_tokens, U32_MAX),
      totalTokens: nonNegInt(row.total_tokens, U32_MAX),
      ...(row.reasoning_tokens === null || row.reasoning_tokens === undefined
        ? {}
        : { reasoningTokens: nonNegInt(row.reasoning_tokens, U32_MAX) }),
      ...(row.cached_tokens === null || row.cached_tokens === undefined
        ? {}
        : { cachedTokens: nonNegInt(row.cached_tokens, U32_MAX) }),
      ...(row.cache_write_tokens === null || row.cache_write_tokens === undefined
        ? {}
        : { cacheWriteTokens: nonNegInt(row.cache_write_tokens, U32_MAX) }),
      ...(row.cost_estimate === null || row.cost_estimate === undefined ? {} : { estimatedCostUsd: num(row.cost_estimate) }),
      ...(row.duration_ms === null || row.duration_ms === undefined ? {} : { durationMs: nonNegInt(row.duration_ms) }),
      ...(row.first_token_ms === null || row.first_token_ms === undefined ? {} : { firstTokenMs: nonNegInt(row.first_token_ms) }),
      success: text(row.status) === 'success',
      ...(row.error_message === null || row.error_message === undefined ? {} : { errorMessage: text(row.error_message) }),
      createdAt,
    };
  });
}

/** `LlmUsageRepo::get_recent_usage`（repo.rs:511）。 */
export function getRecentUsage(conn: SqlExecutor, limit: number): UsageRecord[] {
  return getRecentUsagePage(conn, 0, limit);
}

/** `LlmUsageRepo::delete_old_records`（repo.rs:545）。 */
export function deleteOldRecords(conn: SqlExecutor, beforeDate: string): number {
  const before = normalizeLocalDateFilter(beforeDate);
  const useIndexPrefilter = YMD_DATE_RE.test(before);
  const where = useIndexPrefilter
    ? `date_key <= date(?, '+1 day') AND ${LOCAL_DATE_EXPR} < ?`
    : `${LOCAL_DATE_EXPR} < ?`;
  const params = useIndexPrefilter ? [before, before] : [before];
  return nonNegInt(conn.run(`DELETE FROM llm_usage_logs WHERE ${where}`, params).changes);
}

/** `LlmUsageRepo::get_daily_summary`（repo.rs:564）。 */
export function getDailySummary(conn: SqlExecutor, startDate: string, endDate: string): DailySummary[] {
  const { where, params } = localDateRangeFilter(startDate, endDate);
  const rows = conn.all(
    `SELECT ${LOCAL_DATE_EXPR} AS local_date, COUNT(*) AS call_count,
            COALESCE(SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END), 0) AS success_count,
            COALESCE(SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END), 0) AS error_count,
            COALESCE(SUM(prompt_tokens), 0) AS total_prompt_tokens,
            COALESCE(SUM(completion_tokens), 0) AS total_completion_tokens,
            COALESCE(SUM(total_tokens), 0) AS total_tokens,
            COALESCE(SUM(cached_tokens), 0) AS total_cached_tokens,
            SUM(cost_estimate) AS total_cost_estimate
       FROM llm_usage_logs
       ${where}
      GROUP BY local_date
      ORDER BY local_date DESC`,
    params,
  );
  return rows.map((row) => ({
    date: text(row.local_date),
    requestCount: nonNegInt(row.call_count, U32_MAX),
    successCount: nonNegInt(row.success_count, U32_MAX),
    errorCount: nonNegInt(row.error_count, U32_MAX),
    totalPromptTokens: nonNegInt(row.total_prompt_tokens),
    totalCompletionTokens: nonNegInt(row.total_completion_tokens),
    totalTokens: nonNegInt(row.total_tokens),
    totalCachedTokens: nonNegInt(row.total_cached_tokens),
    ...(row.total_cost_estimate === null || row.total_cost_estimate === undefined
      ? {}
      : { totalEstimatedCostUsd: num(row.total_cost_estimate) }),
  }));
}

export interface PriceCoverageStat {
  key: string | null;
  totalRequests: number;
  pricedRequests: number;
  totalTokens: number;
  pricedTokens: number;
}

export type PriceCoverageDimension = 'overall' | 'model' | 'caller_type';

/** `LlmUsageRepo::get_price_coverage`（repo.rs:621）。 */
export function getPriceCoverage(
  conn: SqlExecutor,
  startDate: string,
  endDate: string,
  dimension: PriceCoverageDimension,
): PriceCoverageStat[] {
  const selectKey = dimension === 'overall' ? 'NULL' : dimension;
  const groupBy = dimension === 'overall' ? '' : `GROUP BY ${dimension} ORDER BY ${dimension}`;
  const { where, params } = localDateRangeFilter(startDate, endDate);
  const rows = conn.all(
    `SELECT ${selectKey} AS coverage_key,
            COUNT(*) AS total_requests,
            COUNT(cost_estimate) AS priced_requests,
            COALESCE(SUM(total_tokens), 0) AS total_tokens,
            COALESCE(SUM(CASE WHEN cost_estimate IS NOT NULL THEN total_tokens ELSE 0 END), 0) AS priced_tokens
       FROM llm_usage_logs
       ${where}
      ${groupBy}`,
    params,
  );
  return rows.map((row) => ({
    key: row.coverage_key === null ? null : text(row.coverage_key),
    totalRequests: nonNegInt(row.total_requests),
    pricedRequests: nonNegInt(row.priced_requests),
    totalTokens: nonNegInt(row.total_tokens),
    pricedTokens: nonNegInt(row.priced_tokens),
  }));
}

/** `LlmUsageRepo::get_recent_price_coverage`（repo.rs:668）。 */
export function getRecentPriceCoverage(conn: SqlExecutor, days: number): PriceCoverageStat {
  const { where, params } = recentWindowFilter(days);
  const row = conn.one(
    `SELECT COUNT(*) AS total_requests,
            COUNT(cost_estimate) AS priced_requests,
            COALESCE(SUM(total_tokens), 0) AS total_tokens,
            COALESCE(SUM(CASE WHEN cost_estimate IS NOT NULL THEN total_tokens ELSE 0 END), 0) AS priced_tokens
       FROM llm_usage_logs
       ${where}`,
    params,
  );
  return {
    key: null,
    totalRequests: nonNegInt(row.total_requests),
    pricedRequests: nonNegInt(row.priced_requests),
    totalTokens: nonNegInt(row.total_tokens),
    pricedTokens: nonNegInt(row.priced_tokens),
  };
}

// ------------------------------------------------------------------ database helpers

export const LLM_USAGE_SCHEMA_VERSION = 20260826;

export interface LlmUsageDatabaseStats {
  logCount: number;
  dailySummaryCount: number;
  totalTokens: number;
  totalCostEstimate: number;
  schemaVersion: number;
}

/** `LlmUsageDatabase::get_schema_version`（database.rs:283）。 */
export function getSchemaVersion(conn: SqlExecutor): number {
  return num(conn.pluck('SELECT COALESCE(MAX(version), 0) FROM refinery_schema_history') ?? 0);
}

/** `LlmUsageDatabase::is_foreign_keys_enabled`（database.rs:300）。 */
export function isForeignKeysEnabled(conn: SqlExecutor): boolean {
  return num(conn.pluck('PRAGMA foreign_keys') ?? 0) === 1;
}

/** `LlmUsageDatabase::get_statistics`（database.rs:511）。 */
export function getStatistics(conn: SqlExecutor): LlmUsageDatabaseStats {
  return {
    logCount: nonNegInt(conn.pluck('SELECT COUNT(*) FROM llm_usage_logs') ?? 0),
    dailySummaryCount: nonNegInt(conn.pluck('SELECT COUNT(*) FROM llm_usage_daily') ?? 0),
    totalTokens: nonNegInt(conn.pluck('SELECT COALESCE(SUM(total_tokens), 0) FROM llm_usage_logs') ?? 0),
    totalCostEstimate: Number(conn.pluck('SELECT COALESCE(SUM(cost_estimate), 0.0) FROM llm_usage_logs') ?? 0),
    schemaVersion: LLM_USAGE_SCHEMA_VERSION,
  };
}
