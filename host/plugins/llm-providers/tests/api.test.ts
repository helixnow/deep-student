import { expect, expectTypeOf, it } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import {
  clampPromptCacheKey, isQwenCacheWhitelistedModel, llmAdaptersService, llmCodexAuthService,
  llmMultimodalService, llmOcrService,
  type LlmAdapterService, type LlmCodexAuthService, type LlmMultimodalService, type LlmOcrService,
  type ProviderAdapter, type StreamEvent,
} from '../api.ts';
import { isArkHost, isMoonshotK3OrNewerModel } from '../src/providers/provider-utils.ts';

it('publishes the StreamEvent/ProviderAdapter Cordis boundary', () => {
  expectTypeOf<Context['llmAdapters']>().toEqualTypeOf<LlmAdapterService>();
  expectTypeOf<Context['llmOcr']>().toEqualTypeOf<LlmOcrService>();
  expectTypeOf<Context['llmMultimodal']>().toEqualTypeOf<LlmMultimodalService>();
  expectTypeOf<Context['llmCodexAuth']>().toEqualTypeOf<LlmCodexAuthService>();
  expectTypeOf<ReturnType<ProviderAdapter['parseStream']>>().toEqualTypeOf<StreamEvent[]>();
  expectTypeOf<{ type: 'Done' }>().toExtend<StreamEvent>();
  expectTypeOf<{ type: 'ReasoningChunk'; value: string }>().toExtend<StreamEvent>();
});

it('exports lowerCamelCase service descriptors', () => {
  expect(llmAdaptersService).toEqual({ name: 'llmAdapters', version: '1.0.0' });
  expect(llmOcrService).toEqual({ name: 'llmOcr', version: '1.0.0' });
  expect(llmMultimodalService).toEqual({ name: 'llmMultimodal', version: '1.0.0' });
  expect(llmCodexAuthService).toEqual({ name: 'llmCodexAuth', version: '1.0.0' });
});

it('re-exports isQwenCacheWhitelistedModel with VL/TTS/embed/rerank/cosyvoice/wanx exclusions and qwen3.5+/4/5+ support', () => {
  for (const allowed of [
    'qwen3.5-plus',
    'qwen3-5-plus',
    'qwen3.8-turbo',
    'qwen3.9-max',
    'qwen3-9-turbo',
    'qwen4-max',
    'qwen-4-max',
    'qwen/qwen-4',
    'qwen5-plus',
    'qwen-5',
    'qwen3.10-max',
    'qwen3-10-plus',
    'qwen10-max',
    'qwen-10',
  ]) {
    expect(isQwenCacheWhitelistedModel(allowed), allowed).toBe(true);
  }
  for (const rejected of [
    'qwen3.5.vl',
    'qwen3.5-vl-max',
    'qwen2.5-vl',
    'qwen2.5-vl-72b-instruct',
    'qwen3-32b',
    'qwen3-2025-04-29',
    'qwen-2025-04-29',
    'qwen3-235b-a22b',
    'qwen3.05-plus',
    'qwen04-max',
    'qwen4-vl-plus',
    'qwen-4-vl72b',
    'qwen3.5-tts',
    'qwen3.5-audio',
    'qwen3.5-asr',
    'qwen4-embed',
    'qwen3-embedding-8b',
    'qwen3.5-embedding',
    'qwen4-rerank',
    'qwen4-reranker',
    'qwen4-cosyvoice',
    'qwen4-wanx',
    'qwen3.5-omni',
    'qwq-32b',
  ]) {
    expect(isQwenCacheWhitelistedModel(rejected), rejected).toBe(false);
  }
});

it('clamps prompt_cache_key safely across boundary maxLengths and tightens model/host matchers (P2-7, P2-9, OPT-4)', () => {
  expect(clampPromptCacheKey('abc', 0)).toBe('');
  expect(clampPromptCacheKey('abc', -1)).toBe('');
  expect(clampPromptCacheKey('', -5)).toBe('');
  const longKey = 'session-' + 'x'.repeat(100);
  expect(clampPromptCacheKey(longKey, 16).length).toBeLessThanOrEqual(16);
  expect(clampPromptCacheKey(longKey, 17).length).toBeLessThanOrEqual(17);
  expect(clampPromptCacheKey(longKey, 18).length).toBeLessThanOrEqual(18);
  expect(clampPromptCacheKey(longKey, 64).length).toBeLessThanOrEqual(64);

  expect(isMoonshotK3OrNewerModel('kimi-k3')).toBe(true);
  expect(isMoonshotK3OrNewerModel('kimi-k10-pro')).toBe(true);
  expect(isMoonshotK3OrNewerModel('kimi-k02')).toBe(false);
  expect(isMoonshotK3OrNewerModel('k00')).toBe(false);

  expect(isArkHost('ark.cn-beijing.volces.com')).toBe(true);
  expect(isArkHost('ark.ap-southeast.bytepluses.com')).toBe(true);
  expect(isArkHost('other.volces.com')).toBe(false);
  expect(isArkHost('api.bytepluses.com')).toBe(false);
});
