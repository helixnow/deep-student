/**
 * Shared pure helpers for prompt cache telemetry math across stats, chat UI,
 * and the AI dashboard.
 */

export interface PromptCacheMetrics {
  effectivePromptTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  hitRate: number;
  hitPercent: number;
}

/**
 * Return `value` when it is a finite non-negative token count (`>= 0`), otherwise `undefined`.
 */
export function sanitizeNonNegativeTokens(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Return `value` when it is a finite positive token count (`> 0`), otherwise `undefined`.
 */
export function sanitizePositiveTokens(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Compute clamped prompt cache reuse metrics with Anthropic additive fallback
 * when raw `promptTokens < cachedTokens`.
 *
 * Returns `null` when inputs are invalid or `effectivePromptTokens <= 0`.
 */
export function computePromptCacheMetrics(
  promptTokens: number,
  cachedTokens: number,
  cacheWriteTokens?: number | null,
): PromptCacheMetrics | null {
  const safePrompt = sanitizeNonNegativeTokens(promptTokens);
  const safeCached = sanitizeNonNegativeTokens(cachedTokens);
  if (safePrompt === undefined || safeCached === undefined) {
    return null;
  }

  const safeWrite = sanitizePositiveTokens(cacheWriteTokens) ?? 0;
  const effectivePromptTokens =
    safePrompt < safeCached ? safePrompt + safeCached + safeWrite : safePrompt;
  if (effectivePromptTokens <= 0) {
    return null;
  }

  const hitRate = Math.max(0, Math.min(1, safeCached / effectivePromptTokens));
  const hitPercent = Math.max(0, Math.min(100, hitRate * 100));
  return {
    effectivePromptTokens,
    cachedTokens: safeCached,
    cacheWriteTokens: safeWrite,
    hitRate,
    hitPercent,
  };
}

/**
 * Compute clamped prompt cache hit percentage in `[0, 100]` for UI display.
 */
export function computeCacheHitPercent(
  promptTokens: number,
  cachedTokens: number,
  cacheWriteTokens?: number | null,
): number | null {
  return computePromptCacheMetrics(promptTokens, cachedTokens, cacheWriteTokens)?.hitPercent ?? null;
}
