import { describe, expect, it, vi } from 'vitest';
import type { SettingsStore, SettingRow } from '../../../platform/settings/api.ts';
import type { CryptoService } from '../../../platform/secrets/api.ts';
import type { ApiConfig, LlmUsageRecorder, VendorConfig } from '../api.ts';
import {
  doubaoModelSupportsOpenaiResponses, effectiveApiProtocolForConfig,
  mistralModelSupportsOpenaiResponses, qwenModelSupportsOpenaiResponses,
  requestAdapterIdForConfig, resolvePreferredProtocolForProvider,
  rewriteVendorBaseUrlForProtocol,
} from '../src/protocol.ts';
import {
  normalizePromptCacheKey, normalizeProviderUsageWithCache,
  providerAcceptsPromptCacheKey, providerCacheAffinityHeader,
  providerSupportsLongCacheRetention, providerSupportsToolChoiceNone,
  resolveToolChoicePreservingCache, scopedPromptCacheKey,
} from '../src/prompt_cache.ts';
import { preparePlainProviderRequest } from '../src/prepared_request.ts';
import { providerAdapterForConfig } from '../src/provider_adapter.ts';
import { buildModel2Messages } from '../src/model2_messages.ts';
import { buildModel2Request } from '../src/model2_request.ts';
import { extractUsageTokens } from '../src/usage.ts';
import { parseCompleteBody, readSseBody } from '../src/single_shot_body.ts';
import { defaultSingleShotOptions } from '../src/single_shot_stream.ts';
import { normalizeNonstreamResponseToOpenaiForConfig } from '../src/mod_compat.ts';
import { buildProbeRequest, inspectProbeBuffer, judgeSsePayload } from '../src/connection_test.ts';
import { createLlmStreamingService } from '../src/streaming_service.ts';
import { LlmConfigStore } from '../src/config_store.ts';
import { vendorModelsEndpoint } from '../src/vendor_models.ts';
import { parseAndNormalizeExternalSources } from '../src/external_import_parser.ts';
import { OpenAIAdapter, OpenAIResponsesAdapter } from '../../llm-providers/api.ts';
import { makeConfig } from './support.ts';

const encoder = new TextEncoder();

class MemorySettings implements SettingsStore {
  readonly plain = new Map<string, string>();
  readonly secrets = new Map<string, string>();
  save(key: string, value: string): void { this.plain.set(key, value); }
  get(key: string): string | null { return this.plain.get(key) ?? null; }
  delete(key: string): boolean { return this.plain.delete(key); }
  listByPrefix(prefix: string): SettingRow[] {
    return [...this.plain.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ key, value, updatedAt: '2026-11-28T00:00:00Z' }));
  }
  deleteByPrefix(prefix: string): number {
    let removed = 0;
    for (const key of [...this.plain.keys()]) {
      if (key.startsWith(prefix)) { this.plain.delete(key); removed += 1; }
    }
    return removed;
  }
  async saveSecret(key: string, value: string): Promise<void> { this.secrets.set(key, value); }
  async getSecret(key: string): Promise<string | null> { return this.secrets.get(key) ?? null; }
  async deleteSecret(key: string): Promise<boolean> { return this.secrets.delete(key); }
}

describe('protocol routing, model gates, URL rewrite & native adapter resolution', () => {
  it('enforces Doubao, Qwen, and Mistral Responses model gates', () => {
    for (const model of ['doubao-seed-1-6-250615', 'doubao-seed-1.6-flash', 'doubao-seed-1-8-251228',
      'doubao-seed-2-1-pro-260628', 'doubao-seed-evolving', 'ep-20260101120000-abcde', 'doubao-custom-250615']) {
      expect(doubaoModelSupportsOpenaiResponses(model), model).toBe(true);
    }
    for (const model of ['doubao-1-5-pro-32k-250115', 'doubao-pro-128k', 'doubao-lite-32k', 'doubao-seed-1-5-250515']) {
      expect(doubaoModelSupportsOpenaiResponses(model), model).toBe(false);
    }

    for (const model of ['qwen3.5-plus', 'qwen3.6-flash', 'qwen3.7-max', 'qwen3.8-max', 'qwen4-turbo',
      'qwen-plus', 'qwen-max', 'qwen-turbo', 'qwen3-max', 'qwen3-coder-plus']) {
      expect(qwenModelSupportsOpenaiResponses(model), model).toBe(true);
    }
    for (const model of ['qwen-audio-turbo', 'qwen-asr-latest', 'qwq-32b', 'qwen-vl-max', 'qwen2.5-vl-72b', 'qwen-omni-turbo']) {
      expect(qwenModelSupportsOpenaiResponses(model), model).toBe(false);
    }

    expect(mistralModelSupportsOpenaiResponses('mistral-medium-latest')).toBe(true);
    expect(mistralModelSupportsOpenaiResponses('magistral-medium-latest')).toBe(false);

    const legacyDoubao = makeConfig({
      providerType: 'doubao', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      model: 'doubao-1-5-pro-32k-250115', modelAdapter: 'doubao',
    });
    expect(effectiveApiProtocolForConfig(legacyDoubao)).toBe('openai_chat_completions');

    const seedDoubao = { ...legacyDoubao, model: 'doubao-seed-2-1-pro-260628' };
    expect(effectiveApiProtocolForConfig(seedDoubao)).toBe('openai_responses');

    const magistral = makeConfig({
      providerType: 'mistral', baseUrl: 'https://api.mistral.ai/v1',
      model: 'magistral-medium-latest', modelAdapter: 'mistral',
    });
    expect(effectiveApiProtocolForConfig(magistral)).toBe('openai_chat_completions');

    const qwenAudio = makeConfig({
      providerType: 'qwen', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiProtocol: 'openai_responses', supportsOpenaiResponses: true,
      model: 'qwen-audio-turbo', modelAdapter: 'qwen',
    });
    expect(effectiveApiProtocolForConfig(qwenAudio)).toBe('openai_chat_completions');
  });

  it('rewrites official vendor base URLs per protocol and never touches third-party proxies', () => {
    expect(rewriteVendorBaseUrlForProtocol('zhipu', 'https://open.bigmodel.cn/api/paas/v4', 'openai_responses'))
      .toBe('https://open.bigmodel.cn/api/v1');
    expect(rewriteVendorBaseUrlForProtocol('zhipu', 'https://open.bigmodel.cn/api/v1', 'openai_chat_completions'))
      .toBe('https://open.bigmodel.cn/api/paas/v4');
    expect(rewriteVendorBaseUrlForProtocol('zhipu', 'https://open.bigmodel.cn/api/coding/paas/v4', 'openai_chat_completions'))
      .toBe('https://open.bigmodel.cn/api/coding/paas/v4');
    expect(rewriteVendorBaseUrlForProtocol('zhipu', 'https://api.z.ai/api/paas/v4', 'anthropic_messages'))
      .toBe('https://api.z.ai/api/anthropic');

    expect(rewriteVendorBaseUrlForProtocol('minimax', 'https://api.minimax.io/v1', 'anthropic_messages'))
      .toBe('https://api.minimax.io/anthropic');
    expect(rewriteVendorBaseUrlForProtocol('minimax', 'https://api.minimax.io/anthropic', 'openai_chat_completions'))
      .toBe('https://api.minimax.io/v1');
    expect(rewriteVendorBaseUrlForProtocol('minimax', 'https://api.minimaxi.com/anthropic', 'openai_responses'))
      .toBe('https://api.minimaxi.com/v1');

    expect(rewriteVendorBaseUrlForProtocol('moonshot', 'https://api.moonshot.cn/v1', 'anthropic_messages'))
      .toBe('https://api.moonshot.cn/anthropic');
    expect(rewriteVendorBaseUrlForProtocol('moonshot', 'https://api.moonshot.ai/anthropic', 'openai_responses'))
      .toBe('https://api.moonshot.ai/v1');

    expect(rewriteVendorBaseUrlForProtocol('mimo', 'https://token-plan-sgp.xiaomimimo.com/v1', 'anthropic_messages'))
      .toBe('https://token-plan-sgp.xiaomimimo.com/anthropic');
    expect(rewriteVendorBaseUrlForProtocol('mimo', 'https://api.xiaomimimo.com/anthropic', 'openai_chat_completions'))
      .toBe('https://api.xiaomimimo.com/v1');

    // Never rewrite third-party relay URLs.
    expect(rewriteVendorBaseUrlForProtocol('minimax', 'https://my-relay.example.com/v1', 'anthropic_messages'))
      .toBe('https://my-relay.example.com/v1');
    expect(rewriteVendorBaseUrlForProtocol('zhipu', 'https://my-relay.example.com/api/paas/v4', 'openai_responses'))
      .toBe('https://my-relay.example.com/api/paas/v4');
  });

  it('preserves dedicated vendor adapters on native transports and resolves custom native adapters', () => {
    expect(requestAdapterIdForConfig(makeConfig({
      providerType: 'minimax', modelAdapter: 'general',
      baseUrl: 'https://api.minimax.io/anthropic', apiProtocol: 'anthropic_messages', model: 'MiniMax-M3',
    }))).toBe('minimax');
    expect(requestAdapterIdForConfig(makeConfig({
      providerType: 'zhipu', modelAdapter: 'general',
      baseUrl: 'https://open.bigmodel.cn/api/anthropic', apiProtocol: 'anthropic_messages', model: 'glm-5.3',
    }))).toBe('zhipu');
    expect(requestAdapterIdForConfig(makeConfig({
      providerType: 'moonshot', modelAdapter: 'general',
      baseUrl: 'https://api.moonshot.cn/anthropic', apiProtocol: 'anthropic_messages', model: 'kimi-k3',
    }))).toBe('moonshot');
    expect(requestAdapterIdForConfig(makeConfig({
      providerType: 'mimo', modelAdapter: 'general',
      baseUrl: 'https://api.xiaomimimo.com/anthropic', apiProtocol: 'anthropic_messages', model: 'mimo-v2.6-pro',
    }))).toBe('mimo');
    expect(requestAdapterIdForConfig(makeConfig({
      providerType: 'custom', modelAdapter: 'general',
      baseUrl: 'https://relay.example.com/v1', apiProtocol: 'anthropic_messages', model: 'claude-sonnet-5',
    }))).toBe('anthropic');
    expect(requestAdapterIdForConfig(makeConfig({
      providerType: 'custom', modelAdapter: 'general',
      baseUrl: 'https://relay.example.com/v1', apiProtocol: 'google_generate_content', model: 'gemini-4-carbon',
    }))).toBe('google');
  });

  it('gates nativeProtocolForModelAdapter so openrouter/custom never silently switch away from Chat', () => {
    expect(resolvePreferredProtocolForProvider('openrouter', 'anthropic', 'https://openrouter.ai/api/v1', true))
      .toBe('openai_chat_completions');
    expect(resolvePreferredProtocolForProvider('custom', 'google', 'https://relay.example.com/v1', true))
      .toBe('openai_chat_completions');
  });
});

describe('prompt_cache allowlist, affinity headers, cache_control & tool_choice gating', () => {
  it('enforces strict prompt_cache_key allowlist, 64-char clamping, and tri-state override', () => {
    expect(providerAcceptsPromptCacheKey('openai', 'https://api.openai.com/v1', 'openai_responses')).toBe(true);
    expect(providerAcceptsPromptCacheKey('openai', 'https://api.openai.com/v1', 'openai_chat_completions')).toBe(true);
    expect(providerAcceptsPromptCacheKey('openai_codex', 'https://chatgpt.com/backend-api/codex', 'openai_responses')).toBe(true);
    expect(providerAcceptsPromptCacheKey('moonshot', 'https://api.moonshot.ai/v1', 'openai_chat_completions')).toBe(true);
    expect(providerAcceptsPromptCacheKey('mistral', 'https://api.mistral.ai/v1', 'openai_responses')).toBe(true);
    expect(providerAcceptsPromptCacheKey('openrouter', 'https://openrouter.ai/api/v1', 'openai_chat_completions')).toBe(true);
    expect(providerAcceptsPromptCacheKey('opencode_go', 'https://opencode.ai/inference/go/openai/v1', 'openai_responses')).toBe(true);

    for (const [provider, url, proto] of [
      ['doubao', 'https://ark.cn-beijing.volces.com/api/v3', 'openai_responses'],
      ['zhipu', 'https://open.bigmodel.cn/api/v1', 'openai_responses'],
      ['minimax', 'https://api.minimax.io/v1', 'openai_responses'],
      ['mimo', 'https://api.xiaomimimo.com/v1', 'openai_chat_completions'],
      ['deepseek', 'https://api.deepseek.com/v1', 'openai_responses'],
      ['ernie', 'https://qianfan.baidubce.com/v2', 'openai_responses'],
      ['qwen', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'openai_chat_completions'],
      ['grok', 'https://api.x.ai/v1', 'openai_responses'],
      ['siliconflow', 'https://api.siliconflow.cn/v1', 'openai_chat_completions'],
      ['nvidia', 'https://integrate.api.nvidia.com/v1', 'openai_chat_completions'],
      ['ollama', 'http://127.0.0.1:11434/v1', 'openai_chat_completions'],
      ['anthropic', 'https://api.anthropic.com/v1', 'anthropic_messages'],
      ['google', 'https://generativelanguage.googleapis.com', 'google_generate_content'],
      ['custom', 'https://relay.example.com/v1', 'openai_responses'],
    ] as const) {
      expect(providerAcceptsPromptCacheKey(provider, url, proto), `${provider}:${proto}`).toBe(false);
    }

    expect(providerAcceptsPromptCacheKey('custom', 'https://relay.example.com/v1', 'openai_responses', { enablePromptCacheKey: true })).toBe(true);
    expect(providerAcceptsPromptCacheKey('openai', 'https://api.openai.com/v1', 'openai_responses', { enablePromptCacheKey: false })).toBe(false);

    const longKey = 'session-' + 'x'.repeat(120);
    expect(normalizePromptCacheKey(longKey).length).toBeLessThanOrEqual(64);
    expect(scopedPromptCacheKey(longKey, 'user-1').length).toBeLessThanOrEqual(64);
  });

  it('emits provider cache affinity headers and long-retention / tool_choice_none capabilities', () => {
    expect(providerCacheAffinityHeader('grok', 'https://api.x.ai/v1', 'sess-1')).toEqual({ 'x-grok-conv-id': 'sess-1' });
    expect(providerCacheAffinityHeader('mistral', 'https://api.mistral.ai/v1', 'sess-1')).toEqual({ 'x-affinity': 'sess-1' });
    expect(providerCacheAffinityHeader('openrouter', 'https://openrouter.ai/api/v1', 'sess-1')).toEqual({ 'x-session-id': 'sess-1' });
    expect(providerCacheAffinityHeader('opencode_go', 'https://opencode.ai/inference/go/openai/v1', 'sess-1')).toEqual({ 'x-opencode-session': 'sess-1' });
    expect(providerCacheAffinityHeader('openai', 'https://api.openai.com/v1', 'sess-1')).toBeNull();

    expect(providerSupportsLongCacheRetention('openai')).toBe(true);
    expect(providerSupportsLongCacheRetention('anthropic')).toBe(true);
    expect(providerSupportsLongCacheRetention('moonshot')).toBe(true);
    expect(providerSupportsLongCacheRetention('grok')).toBe(false);
    expect(providerSupportsLongCacheRetention('openai_codex')).toBe(false);
    expect(providerSupportsLongCacheRetention('deepseek')).toBe(false);

    expect(providerSupportsToolChoiceNone('openai', 'https://api.openai.com/v1')).toBe(true);
    expect(providerSupportsToolChoiceNone('deepseek', 'https://api.deepseek.com/v1')).toBe(true);
    for (const [p, u] of [
      ['zhipu', 'https://open.bigmodel.cn/api/paas/v4'],
      ['minimax', 'https://api.minimax.io/v1'],
      ['mimo', 'https://api.xiaomimimo.com/v1'],
      ['siliconflow', 'https://api.siliconflow.cn/v1'],
      ['nvidia', 'https://integrate.api.nvidia.com/v1'],
      ['custom', 'https://relay.example.com/v1'],
    ] as const) {
      expect(providerSupportsToolChoiceNone(p, u), p).toBe(false);
    }

    const tools = [{ type: 'function', function: { name: 'lookup' } }];
    expect(resolveToolChoicePreservingCache(makeConfig({
      providerType: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-6-sol', apiProtocol: 'openai_responses',
    }), tools, false)).toEqual({ tools, tool_choice: 'none' });
    expect(resolveToolChoicePreservingCache(makeConfig({
      providerType: 'zhipu', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-5.3', apiProtocol: 'openai_chat_completions',
    }), tools, false)).toEqual({});
  });

  async function buildChatRequest(overrides: Partial<ApiConfig>, taskContext = 'chat_v2') {
    const cfg = makeConfig({
      providerType: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.2',
      apiProtocol: 'openai_responses', ...overrides,
    });
    const body = await buildModel2Request(cfg, {
      context: {}, chatHistory: [{ role: 'user', content: 'hello' }], subject: '',
      enableChainOfThought: false, enableThinking: false, taskContext, disableTools: true,
      sink: { emit: () => {} }, streamEvent: 'evt',
    }, { get: () => null }, { build: async () => [], preheat: async () => 0, clear: () => {} }, null);
    const wire = preparePlainProviderRequest(providerAdapterForConfig(cfg), cfg, body, 'k', 'sess', 'test').body;
    return { body, wire };
  }

  it.each(['openai_chat_completions', 'openai_responses'] as const)('defaults official GPT-5.2 to 24h on %s', async apiProtocol => {
    const { body, wire } = await buildChatRequest({ apiProtocol });
    expect(body.cache_retention).toBe('long');
    expect(wire).toHaveProperty('prompt_cache_retention', '24h');
    expect(wire).not.toHaveProperty('prompt_cache_options');
  });

  it('defaults official GPT-6.2 Responses to 30m short retention, upgrades to 12h on explicit long, and preserves caller-supplied options', async () => {
    const cfg = { model: 'gpt-6.2' };
    const { body, wire } = await buildChatRequest(cfg);
    expect(body.cache_retention).toBe('short');
    expect(wire).toHaveProperty('prompt_cache_options', { mode: 'automatic', retention: '30m' });
    expect(wire).not.toHaveProperty('prompt_cache_retention');
    const longOptIn = await buildChatRequest({ ...cfg, extraBody: { cache_retention: 'long' } });
    expect(longOptIn.body.cache_retention).toBe('long');
    expect(longOptIn.wire).toHaveProperty('prompt_cache_options', { mode: 'automatic', retention: '12h' });
    const options = { mode: 'explicit' };
    const explicit = await buildChatRequest({ ...cfg, extraBody: { prompt_cache_options: options } });
    expect(explicit.body).not.toHaveProperty('cache_retention');
    expect(explicit.wire).toHaveProperty('prompt_cache_options', options);
  });

  it.each(['short', 'none'])('honors explicit %s on official main chat', async retention => {
    const { body, wire } = await buildChatRequest({ extraBody: { cache_retention: retention, prompt_cache_retention: '24h' } });
    expect(body.cache_retention).toBe(retention);
    expect(wire).not.toHaveProperty('prompt_cache_retention');
  });

  it('keeps non-main requests uncached even with a long override', async () => {
    const { body, wire } = await buildChatRequest({ extraBody: { cache_retention: 'long' } }, 'plugin');
    expect(body.cache_retention).toBe('none');
    expect(wire).not.toHaveProperty('prompt_cache_retention');
  });

  it.each([
    ['anthropic', 'https://api.anthropic.com/v1', 'claude-sonnet-4-5', 'anthropic_messages'],
    ['openai', 'https://relay.example.com/v1', 'gpt-5.2', 'openai_chat_completions'],
  ] as const)('defaults %s at %s to short retention', async (providerType, baseUrl, model, apiProtocol) => {
    const { body, wire } = await buildChatRequest({ providerType, baseUrl, model, apiProtocol });
    expect(body.cache_retention).toBe('short');
    expect(wire).not.toHaveProperty('prompt_cache_retention');
    expect(wire).not.toHaveProperty('prompt_cache_options');
  });

  it('applies DashScope 2-breakpoint, OpenRouter family breakpoints, Ernie normalization, Moonshot cache options, and strips leaked cache_control', () => {
    const baseBody = {
      model: 'placeholder',
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }] },
        { role: 'user', content: 'hello' },
      ],
      tools: [{ type: 'function', function: { name: 'search', parameters: { type: 'object', properties: {} } } }],
      stream: true,
    };

    // DashScope whitelisted Qwen3.7 -> 2 breakpoints (system + last msg), NO tool breakpoint.
    const qwenConfig = makeConfig({
      providerType: 'qwen', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen3.7-plus', apiProtocol: 'openai_chat_completions',
    });
    const qwenReq = preparePlainProviderRequest(providerAdapterForConfig(qwenConfig), qwenConfig, baseBody, 'k', 's1', 'test');
    const qwenBody = qwenReq.body as { messages: Array<{ content: unknown }>; tools: Array<Record<string, unknown>> };
    expect(qwenBody.messages[0]!.content).toEqual([{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }]);
    expect(qwenBody.messages[1]!.content).toEqual([{ type: 'text', text: 'hello', cache_control: { type: 'ephemeral' } }]);
    expect(qwenBody.tools[0]!.cache_control).toBeUndefined();

    // DashScope VL / none -> stripped!
    const qwenVl = { ...qwenConfig, model: 'qwen-vl-max' };
    const qwenVlReq = preparePlainProviderRequest(providerAdapterForConfig(qwenVl), qwenVl, baseBody, 'k', 's1', 'test');
    expect(JSON.stringify(qwenVlReq.body)).not.toContain('cache_control');

    // OpenRouter anthropic/* -> 3 slots (tools + system + last msg) + x-session-id header.
    const orClaude = makeConfig({
      providerType: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1',
      model: 'anthropic/claude-sonnet-5', apiProtocol: 'openai_chat_completions',
    });
    const orClaudeReq = preparePlainProviderRequest(providerAdapterForConfig(orClaude), orClaude, baseBody, 'k', 'sess-or', 'test');
    expect(orClaudeReq.headers).toContainEqual(['x-session-id', 'sess-or']);
    expect(orClaudeReq.body).not.toHaveProperty('cache_control');
    const orClaudeBody = orClaudeReq.body as { tools: Array<Record<string, unknown>>; messages: Array<{ content: unknown }> };
    expect(orClaudeBody.tools[0]!.cache_control).toEqual({ type: 'ephemeral' });
    expect(orClaudeBody.messages[1]!.content).toEqual([{ type: 'text', text: 'hello', cache_control: { type: 'ephemeral' } }]);

    // OpenRouter google/* -> ZERO cache_control!
    const orGemini = { ...orClaude, model: 'google/gemini-4-carbon' };
    const orGeminiReq = preparePlainProviderRequest(providerAdapterForConfig(orGemini), orGemini, baseBody, 'k', 'sess-or', 'test');
    expect(JSON.stringify(orGeminiReq.body)).not.toContain('cache_control');

    // Ernie Chat -> flattens system & strips cache_control.
    const ernie = makeConfig({
      providerType: 'ernie', baseUrl: 'https://qianfan.baidubce.com/v2',
      model: 'ernie-5.5', apiProtocol: 'openai_chat_completions',
    });
    const ernieReq = preparePlainProviderRequest(providerAdapterForConfig(ernie), ernie, baseBody, 'k', 's1', 'test');
    expect((ernieReq.body as { messages: Array<{ content: unknown }> }).messages[0]!.content).toBe('sys');
    expect(JSON.stringify(ernieReq.body)).not.toContain('cache_control');

    // Moonshot K3 with explicit long retention -> prompt_cache_options.
    const moonshot = makeConfig({
      providerType: 'moonshot', baseUrl: 'https://api.moonshot.ai/v1',
      model: 'kimi-k3.1-pro', apiProtocol: 'openai_chat_completions',
    });
    const moonshotReq = preparePlainProviderRequest(
      providerAdapterForConfig(moonshot), moonshot, { ...baseBody, cache_retention: 'long' }, 'k', 's1', 'test',
    );
    expect((moonshotReq.body as { prompt_cache_options?: unknown }).prompt_cache_options).toEqual({ mode: 'implicit', ttl: '1h' });

    // Grok -> x-grok-conv-id header and NO prompt_cache_key.
    const grok = makeConfig({
      providerType: 'grok', baseUrl: 'https://api.x.ai/v1',
      model: 'grok-4.7', apiProtocol: 'openai_responses', supportsOpenaiResponses: true,
    });
    const grokReq = preparePlainProviderRequest(providerAdapterForConfig(grok), grok, baseBody, 'k', 'sess-grok', 'test');
    expect(grokReq.headers).toContainEqual(['x-grok-conv-id', 'sess-grok']);
    expect((grokReq.body as Record<string, unknown>).prompt_cache_key).toBeUndefined();
  });

  it('preserves thought_signature on plain assistant turns and wires resolveToolChoicePreservingCache in buildModel2Request', async () => {
    const config = makeConfig({
      providerType: 'anthropic', modelAdapter: 'anthropic', baseUrl: 'https://api.anthropic.com/v1',
      model: 'claude-sonnet-5', apiProtocol: 'anthropic_messages', supportsTools: true, isReasoning: true,
      thinkingEnabled: true, enableThinking: true,
    });
    const messages = buildModel2Messages(config, [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'done', thinking_content: 'chain', thought_signature: 'sig-plain-turn' },
    ], 'sys', false, []);
    const assistant = messages[2] as { thought_signature?: string; content: Array<{ type: string; signature?: string }> };
    expect(assistant.thought_signature).toBe('sig-plain-turn');
    expect(assistant.content[0]).toMatchObject({ type: 'thinking', signature: 'sig-plain-turn' });

    const zhipu = makeConfig({
      providerType: 'zhipu', modelAdapter: 'zhipu', baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      model: 'glm-5.3', apiProtocol: 'openai_chat_completions', supportsTools: true,
    });
    const tool = { type: 'function', function: { name: 'calc', parameters: { type: 'object', properties: {} } } };
    const noToolReq = await buildModel2Request(
      zhipu,
      {
        context: { custom_tools: [tool], allow_tool_calls: false },
        chatHistory: [{ role: 'user', content: 'hi' }],
        subject: '', enableChainOfThought: false, enableThinking: false,
        taskContext: 'chat_v2', sink: { emit: () => {} }, streamEvent: 'e1', disableTools: true,
      },
      { get: () => null },
      { build: async () => [], preheat: async () => 0, clear: () => {} },
      null,
    );
    // Zhipu does not support tool_choice: 'none' -> tools omitted cleanly.
    expect(noToolReq.tools).toBeUndefined();
    expect(noToolReq.tool_choice).toBeUndefined();
  });
});

describe('usage extraction across all providers without double-counting', () => {
  it('extracts cache read/write fields across OpenAI, DeepSeek, Qwen, Moonshot, MiniMax, Gemini, Ollama, and Anthropic', () => {
    expect(extractUsageTokens({
      prompt_tokens: 100, completion_tokens: 20,
      prompt_tokens_details: { cached_tokens: 40, cache_creation_input_tokens: 15 },
    }, 0, 0)).toMatchObject({ promptTokens: 100, cachedTokens: 40, cacheWriteTokens: 15 });

    expect(extractUsageTokens({
      prompt_tokens: 200, completion_tokens: 10,
      prompt_tokens_details: { cached_tokens: 80, cache_write_tokens: 50 },
    }, 0, 0)).toMatchObject({ cachedTokens: 80, cacheWriteTokens: 50 });

    expect(extractUsageTokens({
      prompt_tokens: 200, completion_tokens: 10,
      prompt_tokens_details: { cache_creation_tokens: 60 },
      prompt_cache_hit_tokens: 90,
    }, 0, 0)).toMatchObject({ cachedTokens: 90, cacheWriteTokens: 60 });

    expect(extractUsageTokens({
      promptTokenCount: 300, candidatesTokenCount: 25, cachedContentTokenCount: 250,
    }, 0, 0)).toMatchObject({ promptTokens: 300, completionTokens: 25, cachedTokens: 250 });

    expect(extractUsageTokens({
      prompt_tokens: 120, completion_tokens: 15, prompt_eval_cached_count: 100,
    }, 0, 0)).toMatchObject({ cachedTokens: 100 });

    // Raw Anthropic additive usage (input_tokens without prompt_tokens) -> sums input + read + write.
    expect(extractUsageTokens({
      input_tokens: 10, output_tokens: 5,
      cache_read_input_tokens: 60,
      cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 10 },
    }, 0, 0)).toMatchObject({ promptTokens: 100, cachedTokens: 60, cacheWriteTokens: 30 });

    // Already-normalized Anthropic usage from llm-providers/anthropic.ts (both input_tokens and prompt_tokens set) -> NO double-counting!
    expect(extractUsageTokens({
      input_tokens: 100, prompt_tokens: 100, output_tokens: 5,
      cache_read_input_tokens: 60, cache_creation_input_tokens: 30,
    }, 0, 0)).toMatchObject({ promptTokens: 100, cachedTokens: 60, cacheWriteTokens: 30 });

    expect(normalizeProviderUsageWithCache('anthropic_messages', {
      input_tokens: 100, prompt_tokens: 100, output_tokens: 5,
      cache_read_input_tokens: 60, cache_creation_input_tokens: 30,
    })).toMatchObject({ inputTokens: 100, cacheHitRate: 0.6 });
  });
});

describe('single_shot_body, connection_test, streaming_service, config_store 3-way migration, vendor_models & external_import', () => {
  it('normalizes non-streaming Responses bodies and treats max_output_tokens incomplete as length truncation', async () => {
    const config = makeConfig({
      providerType: 'openai', baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-5.5', apiProtocol: 'openai_responses', supportsOpenaiResponses: true,
    });
    const nonstreamPayload = JSON.stringify({
      id: 'resp_1',
      status: 'completed',
      output: [
        { type: 'reasoning', summary: [{ type: 'summary_text', text: 'hidden chain' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'visible answer' }] },
      ],
      usage: { input_tokens: 40, output_tokens: 12, input_tokens_details: { cached_tokens: 20 } },
    });
    const parsed = parseCompleteBody('test', nonstreamPayload, config, {
      status: 200, headers: {}, adapter: new OpenAIResponsesAdapter(), isCodex: false,
      body: { async *[Symbol.asyncIterator]() {} },
    }, undefined);
    expect(parsed.failure).toBeNull();
    expect(parsed.acc.content).toBe('visible answer');
    expect(parsed.acc.content).not.toContain('hidden chain');

    // Streaming incomplete(max_output_tokens) -> length truncation, not fatal error.
    const sse = 'data: {"type":"response.output_text.delta","delta":"partial"}\r\n\r\n'
      + 'data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}\r\n\r\n';
    const sseRes = await readSseBody({
      status: 200, headers: {}, adapter: new OpenAIResponsesAdapter(), isCodex: false,
      body: { async *[Symbol.asyncIterator]() { yield encoder.encode(sse); } },
    }, defaultSingleShotOptions('test'), Date.now() + 5000, undefined);
    expect(sseRes.failure).toBeNull();
    expect(sseRes.acc.content).toBe('partial');
    expect(sseRes.acc.finishReason).toBe('length');

    // mod_compat delegates to canonical normalizer cleanly.
    const compat = normalizeNonstreamResponseToOpenaiForConfig(config, JSON.parse(nonstreamPayload));
    expect((compat as { choices: Array<{ message: { content: string } }> }).choices[0]!.message.content)
      .toBe('visible answer');
  });

  it('connection_test uses SseEventBuffer (CRLF), waits past response.created, surfaces response.error, and merges config headers', () => {
    expect(judgeSsePayload('{"type":"response.created","response":{"id":"r1"}}')).toBeNull();
    expect(inspectProbeBuffer(encoder.encode('data: {"type":"response.created","response":{"id":"r1"}}\r\n\r\n'), false))
      .toEqual({ kind: 'pending' });
    const failed = inspectProbeBuffer(
      encoder.encode('data: {"type":"response.created","response":{"id":"r1"}}\r\n\r\ndata: {"type":"response.failed","response":{"error":{"message":"invalid model"}}}\r\n\r\n'),
      false,
    );
    expect(failed.kind).toBe('failure');
    if (failed.kind === 'failure') expect(failed.message).toContain('invalid model');

    const ok = inspectProbeBuffer(
      encoder.encode('data: {"type":"response.created","response":{"id":"r1"}}\r\n\r\ndata: {"type":"response.output_text.delta","delta":"hi"}\r\n\r\n'),
      false,
    );
    expect(ok).toEqual({ kind: 'success' });

    const probeReq = buildProbeRequest(makeConfig({
      providerType: 'zhipu', baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      apiProtocol: 'openai_responses', supportsOpenaiResponses: true,
      model: 'glm-5.3', apiKey: 'k', headers: { 'X-Custom-Probe': 'yes' },
    }), { model: 'glm-5.3', messages: [{ role: 'user', content: 'Hi' }], stream: true });
    expect(probeReq.url).toBe('https://open.bigmodel.cn/api/v1/responses');
    expect(probeReq.headers).toContainEqual(['x-custom-probe', 'yes']);
  });

  it('records centralized usage with cache fields in streaming_service.singleShotCompletion', async () => {
    const recorded: Parameters<LlmUsageRecorder['recordLlmUsageCacheExtWithIdentity']>[0][] = [];
    const fetchMock = vi.fn(async () => new Response(
      'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":12,"prompt_tokens_details":{"cached_tokens":60,"cache_write_tokens":20}}}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )) as unknown as typeof fetch;
    const service = createLlmStreamingService(
      { createAdapter: () => new OpenAIAdapter() },
      fetchMock,
      undefined,
      () => ({ cacheDebugEnabled: () => false, recordLlmUsageCacheExtWithIdentity: (entry) => recorded.push(entry) }),
    );
    const completion = await service.singleShotCompletion(
      makeConfig({ model: 'gpt-4o', baseUrl: 'https://api.openai.com/v1', apiProtocol: 'openai_chat_completions' }),
      { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] },
      'k', 'sess-ss', 'err',
      { ...defaultSingleShotOptions('anki-gen'), callerType: 'anki' },
    );
    expect(completion.content).toBe('ok');
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      callerType: 'anki', model: 'gpt-4o', promptTokens: 100, completionTokens: 12,
      cachedTokens: 60, cacheWriteTokens: 20, tokenSource: 'api', success: true,
    });
  });

  it('migrates untouched official Doubao/MiniMax DB rows safely while preserving custom relays and user overrides', async () => {
    const settings = new MemorySettings();
    const store = new LlmConfigStore({
      settings,
      isEncryptedFormat: () => false,
      openCrypto: async () => ({ migratePlaintextKey: (v: string) => v } as unknown as CryptoService),
    });

    const baseVendor = (overrides: Partial<VendorConfig>): VendorConfig => ({
      id: 'v', name: 'V', providerType: 'custom', authMode: null, apiProtocol: 'openai_chat_completions',
      supportsOpenaiResponses: false, baseUrl: '', apiKey: '', apiKeys: [], headers: {},
      rateLimitPerMinute: null, defaultTimeoutMs: null, notes: null, isBuiltin: true,
      isReadOnly: false, sortOrder: null, maxTokensLimit: null, websiteUrl: null, ...overrides,
    });

    const legacyVendors: VendorConfig[] = [
      baseVendor({ id: 'builtin-doubao', name: 'Doubao', providerType: 'doubao', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', apiProtocol: 'openai_chat_completions', supportsOpenaiResponses: true }),
      baseVendor({ id: 'builtin-minimax', name: 'MiniMax', providerType: 'minimax', baseUrl: 'https://api.minimaxi.com/v1', apiProtocol: 'openai_chat_completions', supportsOpenaiResponses: false }),
      baseVendor({ id: 'builtin-zhipu', name: 'Zhipu Relay', providerType: 'zhipu', baseUrl: 'https://my-relay.example.com/v1', apiProtocol: 'openai_chat_completions', supportsOpenaiResponses: false }),
    ];
    settings.save('vendor_configs', JSON.stringify(legacyVendors));
    settings.save('model_profiles', '[]');

    await store.bootstrapVendorModelConfig();

    const afterFirst = await store.readUserVendorConfigs();
    expect(afterFirst.find(v => v.id === 'builtin-doubao')?.apiProtocol).toBe('openai_responses');
    expect(afterFirst.find(v => v.id === 'builtin-minimax')).toMatchObject({
      apiProtocol: 'anthropic_messages',
      baseUrl: 'https://api.minimaxi.com/anthropic',
      supportsOpenaiResponses: true,
    });
    // Custom relay URL must never be touched!
    expect(afterFirst.find(v => v.id === 'builtin-zhipu')).toMatchObject({
      baseUrl: 'https://my-relay.example.com/v1',
      apiProtocol: 'openai_chat_completions',
    });
    expect(settings.get('builtin_vendors_snapshot')).not.toBeNull();

    // User explicitly switches Doubao back to Chat Completions; subsequent boot must preserve it!
    const userAdjusted = afterFirst.map(v => v.id === 'builtin-doubao' ? { ...v, apiProtocol: 'openai_chat_completions' } : v);
    await store.saveVendorConfigs(userAdjusted);
    await store.bootstrapVendorModelConfig();
    const afterSecond = await store.readUserVendorConfigs();
    expect(afterSecond.find(v => v.id === 'builtin-doubao')?.apiProtocol).toBe('openai_chat_completions');
  });

  it('resolves official OpenAI /models paths for MiniMax, Zhipu, Moonshot, and MiMo regardless of active protocol', () => {
    expect(vendorModelsEndpoint('https://api.minimax.io/anthropic', 'minimax', 'anthropic_messages'))
      .toMatchObject({ kind: 'openai', url: expect.objectContaining({ href: 'https://api.minimax.io/v1/models' }) });
    expect(vendorModelsEndpoint('https://open.bigmodel.cn/api/v1', 'zhipu', 'openai_responses'))
      .toMatchObject({ kind: 'openai', url: expect.objectContaining({ href: 'https://open.bigmodel.cn/api/paas/v4/models' }) });
    expect(vendorModelsEndpoint('https://api.moonshot.cn/anthropic', 'moonshot', 'anthropic_messages'))
      .toMatchObject({ kind: 'openai', url: expect.objectContaining({ href: 'https://api.moonshot.cn/v1/models' }) });
    expect(vendorModelsEndpoint('https://token-plan-cn.xiaomimimo.com/anthropic', 'mimo', 'anthropic_messages'))
      .toMatchObject({ kind: 'openai', url: expect.objectContaining({ href: 'https://token-plan-cn.xiaomimimo.com/v1/models' }) });
  });

  it('preserves dedicated vendor providerType when parsing MiniMax / MiMo Anthropic configs', () => {
    const parsed = parseAndNormalizeExternalSources([{
      source: 'paste',
      kind: 'auto',
      pathLabel: 'clipboard',
      text: JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'https://api.minimaxi.com/anthropic',
          ANTHROPIC_AUTH_TOKEN: 'sk-minimax-real-token-123456',
          ANTHROPIC_MODEL: 'MiniMax-M3',
        },
      }),
    }]);
    expect(parsed.candidates[0]?.providerType).toBe('minimax');
    expect(parsed.candidates[0]?.apiProtocol).toBe('anthropic_messages');
  });
});
