/** Usage token 提取（model2_pipeline.rs LLMManager::extract_usage_tokens）。 */
import type { JsonValue } from '../../../platform/errors/api.ts';

type JsonObject = { [key: string]: JsonValue };

export interface UsageTokens {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number | null;
  cachedTokens: number | null;
  cacheWriteTokens: number | null;
}

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonObject : null;
}

function get(value: unknown, ...path: string[]): unknown {
  let current: unknown = value;
  for (const key of path) {
    const object = asObject(current);
    if (object === null) return undefined;
    current = object[key];
  }
  return current;
}

function asU32(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (!Number.isInteger(value) || value < 0) return null;
  return Math.min(value, 0xffff_ffff);
}

function maxDefined(values: Array<number | null>): number | null {
  const present = values.filter((value): value is number => value !== null);
  return present.length === 0 ? null : Math.max(...present);
}

/** 从多种供应商 usage 形状提取计费 token；显式 0 是真实测量值。 */
export function extractUsageTokens(
  usage: JsonValue | null | undefined,
  fallbackCompletionTokens: number,
  fallbackPromptTokens: number,
): UsageTokens {
  if (usage === null || usage === undefined) {
    return {
      promptTokens: fallbackPromptTokens,
      completionTokens: fallbackCompletionTokens,
      reasoningTokens: null,
      cachedTokens: null,
      cacheWriteTokens: null,
    };
  }

  const promptTokensField = asU32(get(usage, 'prompt_tokens'));
  const inputTokensField = asU32(get(usage, 'input_tokens'));
  const rawPrompt = promptTokensField
    ?? inputTokensField
    ?? asU32(get(usage, 'promptTokenCount'))
    ?? asU32(get(usage, 'prompt_eval_count'))
    ?? 0;
  const completionTokens = asU32(get(usage, 'completion_tokens'))
    ?? asU32(get(usage, 'output_tokens'))
    ?? asU32(get(usage, 'candidatesTokenCount'))
    ?? asU32(get(usage, 'eval_count'))
    ?? fallbackCompletionTokens;

  const reasoningTokens = asU32(get(usage, 'reasoning_tokens'))
    ?? asU32(get(usage, 'thoughtsTokenCount'))
    ?? asU32(get(usage, 'completion_tokens_details', 'reasoning_tokens'))
    ?? asU32(get(usage, 'output_tokens_details', 'reasoning_tokens'));

  const anthropicCacheRead = asU32(get(usage, 'cache_read_input_tokens'));
  const cachedTokens = maxDefined([
    anthropicCacheRead,
    asU32(get(usage, 'prompt_tokens_details', 'cached_tokens')),
    asU32(get(usage, 'input_tokens_details', 'cached_tokens')),
    asU32(get(usage, 'prompt_cache_hit_tokens')),
    asU32(get(usage, 'cachedContentTokenCount')),
    asU32(get(usage, 'prompt_eval_cached_count')),
    asU32(get(usage, 'cached_tokens')),
  ]);

  const eph5m = asU32(get(usage, 'cache_creation', 'ephemeral_5m_input_tokens'));
  const eph1h = asU32(get(usage, 'cache_creation', 'ephemeral_1h_input_tokens'));
  const granularCacheCreation = eph5m !== null || eph1h !== null
    ? Math.min((eph5m ?? 0) + (eph1h ?? 0), 0xffff_ffff)
    : null;
  const anthropicCacheCreation = asU32(get(usage, 'cache_creation_input_tokens')) ?? granularCacheCreation;

  const cacheWriteTokens = maxDefined([
    anthropicCacheCreation,
    asU32(get(usage, 'prompt_tokens_details', 'cache_creation_input_tokens')),
    asU32(get(usage, 'prompt_tokens_details', 'cache_write_tokens')),
    asU32(get(usage, 'prompt_tokens_details', 'cache_creation_tokens')),
    asU32(get(usage, 'input_tokens_details', 'cache_write_tokens')),
    asU32(get(usage, 'input_tokens_details', 'cache_creation_tokens')),
    asU32(get(usage, 'cache_write_tokens')),
    asU32(get(usage, 'cache_creation_tokens')),
  ]);

  // Anthropic raw usage reports input_tokens exclusive of cache_read and cache_creation.
  // When llm-providers/anthropic.ts already normalized usage, prompt_tokens is populated
  // with the summed total, so only add when input_tokens is present without prompt_tokens.
  const isRawAnthropicAdditive = promptTokensField === null
    && inputTokensField !== null
    && get(usage, 'input_tokens_details') === undefined
    && (anthropicCacheRead !== null || anthropicCacheCreation !== null);

  let promptTokens = isRawAnthropicAdditive
    ? Math.min(rawPrompt + (anthropicCacheRead ?? 0) + (anthropicCacheCreation ?? 0), 0xffff_ffff)
    : rawPrompt;

  if (promptTokens === 0) {
    const total = asU32(get(usage, 'total_tokens'))
      ?? asU32(get(usage, 'totalTokenCount'))
      ?? 0;
    promptTokens = total > completionTokens ? total - completionTokens : fallbackPromptTokens;
  }

  return {
    promptTokens,
    completionTokens,
    reasoningTokens,
    cachedTokens,
    cacheWriteTokens,
  };
}
