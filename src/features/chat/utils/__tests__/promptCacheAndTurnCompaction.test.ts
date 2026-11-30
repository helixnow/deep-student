import { describe, expect, it } from 'vitest';
import {
  computeCacheHitPercent,
  computePromptCacheHitRate,
  extractPromptCacheUsage,
} from '../promptCacheAndTurnCompaction';

describe('promptCacheAndTurnCompaction usage extraction & hit rate guards', () => {
  it('extracts cache read and write fields across DeepSeek, OpenAI, Anthropic, Gemini, Ollama, Qwen, Moonshot, MiniMax, and OpenRouter', () => {
    expect(
      extractPromptCacheUsage({ prompt_tokens: 1000, prompt_cache_hit_tokens: 800 }),
    ).toEqual({ inputTokens: 1000, cacheReadTokens: 800, cacheWriteTokens: null });

    expect(
      extractPromptCacheUsage({ prompt_tokens: 1000, cached_tokens: 600, cache_write_tokens: 120 }),
    ).toEqual({ inputTokens: 1000, cacheReadTokens: 600, cacheWriteTokens: 120 });

    expect(
      extractPromptCacheUsage({
        prompt_tokens: 1000,
        prompt_tokens_details: { cached_tokens: 500, cache_creation_tokens: 200 },
      }),
    ).toEqual({ inputTokens: 1000, cacheReadTokens: 500, cacheWriteTokens: 200 });

    expect(
      extractPromptCacheUsage({
        input_tokens: 100,
        cache_read_input_tokens: 600,
        cache_creation_input_tokens: 300,
      }),
    ).toEqual({ inputTokens: 1000, cacheReadTokens: 600, cacheWriteTokens: 300 });

    expect(
      extractPromptCacheUsage({
        input_tokens: 100,
        cache_read_input_tokens: 500,
        cache_creation: { ephemeral_5m_input_tokens: 150, ephemeral_1h_input_tokens: 250 },
      }),
    ).toEqual({ inputTokens: 1000, cacheReadTokens: 500, cacheWriteTokens: 400 });

    expect(
      extractPromptCacheUsage({ promptTokenCount: 2000, cachedContentTokenCount: 1500 }),
    ).toEqual({ inputTokens: 2000, cacheReadTokens: 1500, cacheWriteTokens: null });

    expect(
      extractPromptCacheUsage({ prompt_eval_count: 800, prompt_eval_cached_count: 600 }),
    ).toEqual({ inputTokens: 800, cacheReadTokens: 600, cacheWriteTokens: null });

    expect(
      extractPromptCacheUsage({ promptTokens: 1000, cachedTokens: 700, cacheWriteTokens: 150 }),
    ).toEqual({ inputTokens: 1000, cacheReadTokens: 700, cacheWriteTokens: 150 });
  });

  it('does not double-count AnthropicAdapter.buildUsageEvent payloads that carry both prompt_tokens and input_tokens + cache fields', () => {
    // Mirrors host/plugins/llm-providers/src/providers/anthropic.ts buildUsageEvent():
    // raw Anthropic input_tokens=100, cache_read_input_tokens=600, cache_creation_input_tokens=300
    // is already normalized to canonicalInputTokens=1000 in both input_tokens and prompt_tokens.
    const anthropicNormalizedEvent = {
      input_tokens: 1000,
      prompt_tokens: 1000,
      cached_tokens: 600,
      cache_write_tokens: 300,
      cache_read_input_tokens: 600,
      cache_creation_input_tokens: 300,
      cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 100 },
    };

    expect(extractPromptCacheUsage(anthropicNormalizedEvent)).toEqual({
      inputTokens: 1000,
      cacheReadTokens: 600,
      cacheWriteTokens: 300,
    });
    expect(computePromptCacheHitRate([anthropicNormalizedEvent])).toBeCloseTo(0.6, 5);
  });

  it('computes hit rate across all provider shapes and never exceeds 100%', () => {
    expect(computePromptCacheHitRate([{ prompt_tokens: 1000, prompt_cache_hit_tokens: 800 }])).toBe(0.8);
    expect(computePromptCacheHitRate([{ prompt_tokens: 500, cached_tokens: 250 }])).toBe(0.5);
    expect(computePromptCacheHitRate([{ promptTokenCount: 400, cachedContentTokenCount: 300 }])).toBe(0.75);
    expect(computePromptCacheHitRate([{ prompt_eval_count: 200, prompt_eval_cached_count: 100 }])).toBe(0.5);

    // Anthropic additive fallback when raw promptTokens < cachedTokens
    const rawFallbackRate = computePromptCacheHitRate([
      { promptTokens: 100, cachedTokens: 800, cacheWriteTokens: 100 },
    ]);
    expect(rawFallbackRate).toBeCloseTo(0.8, 5);
    expect(rawFallbackRate).toBeLessThanOrEqual(1);

    // Hard clamp when normalized inputTokens < cacheReadInputTokens
    expect(computePromptCacheHitRate([{ inputTokens: 50, cacheReadInputTokens: 200 }])).toBe(1);
  });

  it('clamps computeCacheHitPercent cleanly to [0, 100] and applies Anthropic additive fallback', () => {
    expect(computeCacheHitPercent(1000, 750)).toBe(75);
    expect(computeCacheHitPercent(1000, 1000)).toBe(100);
    expect(computeCacheHitPercent(1000, 0)).toBe(0);
    // Raw Anthropic fallback: promptTokens=100, cached=800, write=100 -> 800 / 1000 = 80%
    expect(computeCacheHitPercent(100, 800, 100)).toBe(80);
    // Zero promptTokens with cachedTokens > 0 -> 100% (never NaN or > 100%)
    expect(computeCacheHitPercent(0, 500, 0)).toBe(100);
    expect(computeCacheHitPercent(0, 0)).toBeNull();
    expect(computeCacheHitPercent(NaN, 100)).toBeNull();
  });
});
