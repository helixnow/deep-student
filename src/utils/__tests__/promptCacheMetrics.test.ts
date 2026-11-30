import { describe, expect, it } from 'vitest';
import {
  computeCacheHitPercent,
  computePromptCacheMetrics,
  sanitizeNonNegativeTokens,
  sanitizePositiveTokens,
} from '../promptCacheMetrics';

describe('promptCacheMetrics', () => {
  it('sanitizes non-negative and positive token counts strictly', () => {
    expect(sanitizeNonNegativeTokens(0)).toBe(0);
    expect(sanitizeNonNegativeTokens(42)).toBe(42);
    expect(sanitizeNonNegativeTokens(-1)).toBeUndefined();
    expect(sanitizeNonNegativeTokens(NaN)).toBeUndefined();
    expect(sanitizeNonNegativeTokens(Infinity)).toBeUndefined();
    expect(sanitizeNonNegativeTokens('100')).toBeUndefined();
    expect(sanitizeNonNegativeTokens(undefined)).toBeUndefined();
    expect(sanitizeNonNegativeTokens(null)).toBeUndefined();

    expect(sanitizePositiveTokens(0)).toBeUndefined();
    expect(sanitizePositiveTokens(1)).toBe(1);
    expect(sanitizePositiveTokens(-5)).toBeUndefined();
    expect(sanitizePositiveTokens(NaN)).toBeUndefined();
    expect(sanitizePositiveTokens(Infinity)).toBeUndefined();
    expect(sanitizePositiveTokens(null)).toBeUndefined();
  });

  it('computes inclusive prompt cache metrics accurately', () => {
    expect(computePromptCacheMetrics(1000, 750, 200)).toEqual({
      effectivePromptTokens: 1000,
      cachedTokens: 750,
      cacheWriteTokens: 200,
      hitRate: 0.75,
      hitPercent: 75,
    });

    expect(computePromptCacheMetrics(1000, 0)).toEqual({
      effectivePromptTokens: 1000,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      hitRate: 0,
      hitPercent: 0,
    });

    expect(computePromptCacheMetrics(1000, 1000, -50)).toEqual({
      effectivePromptTokens: 1000,
      cachedTokens: 1000,
      cacheWriteTokens: 0,
      hitRate: 1,
      hitPercent: 100,
    });
  });

  it('applies Anthropic additive fallback when raw promptTokens < cachedTokens and clamps cleanly', () => {
    expect(computePromptCacheMetrics(100, 800, 100)).toEqual({
      effectivePromptTokens: 1000,
      cachedTokens: 800,
      cacheWriteTokens: 100,
      hitRate: 0.8,
      hitPercent: 80,
    });

    expect(computePromptCacheMetrics(0, 500, 0)).toEqual({
      effectivePromptTokens: 500,
      cachedTokens: 500,
      cacheWriteTokens: 0,
      hitRate: 1,
      hitPercent: 100,
    });

    expect(computeCacheHitPercent(100, 800, 100)).toBe(80);
    expect(computeCacheHitPercent(0, 500, null)).toBe(100);
  });

  it('returns null for invalid, negative, or zero-denominator inputs', () => {
    expect(computePromptCacheMetrics(0, 0)).toBeNull();
    expect(computePromptCacheMetrics(0, 0, 200)).toBeNull();
    expect(computePromptCacheMetrics(-10, 50)).toBeNull();
    expect(computePromptCacheMetrics(100, -5)).toBeNull();
    expect(computePromptCacheMetrics(NaN, 100)).toBeNull();
    expect(computePromptCacheMetrics(Infinity, 100)).toBeNull();
    expect(computeCacheHitPercent(0, 0)).toBeNull();
    expect(computeCacheHitPercent(NaN, 100)).toBeNull();
  });
});
