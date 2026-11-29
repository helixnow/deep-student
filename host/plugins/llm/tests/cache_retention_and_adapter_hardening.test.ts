import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { JsonValue } from '../../../platform/errors/api.ts';
import type { SettingsStore, SettingRow } from '../../../platform/settings/api.ts';
import type { CryptoService } from '../../../platform/secrets/api.ts';
import type { VendorConfig } from '../api.ts';
import { buildModel2Request } from '../src/model2_request.ts';
import { preparePlainProviderRequest } from '../src/prepared_request.ts';
import { providerAdapterForConfig } from '../src/provider_adapter.ts';
import { ZhipuAdapter } from '../src/adapters/zhipu.ts';
import { AnthropicAdapter } from '../src/adapters/anthropic.ts';
import { MimoAdapter } from '../src/adapters/mimo.ts';
import { GrokAdapter } from '../src/adapters/grok.ts';
import { QwenAdapter } from '../src/adapters/qwen.ts';
import { MiniMaxAdapter } from '../src/adapters/minimax.ts';
import { MoonshotAdapter } from '../src/adapters/moonshot.ts';
import { GeminiAdapter } from '../src/adapters/gemini.ts';
import { GenericOpenAIAdapter } from '../src/adapters/generic_openai.ts';
import { applyReasoningConfig } from '../src/question_authoring.ts';
import {
  findReasoningLevelProfile,
  mapReasoningLevelForConfig,
  resolveAlwaysThinkingFallback,
} from '../src/reasoning_level_map.ts';
import { REASONING_LEVEL_PROFILES } from '../src/data/reasoning_level_registry.ts';
import { resolveQuirks } from '../src/provider_quirks.ts';
import { buildChatProbeBody } from '../src/connection_test.ts';
import { createRawPromptService } from '../src/raw_prompt_service.ts';
import {
  doubaoModelSupportsOpenaiResponses,
  effectiveApiProtocolForConfig,
  isOfficialHostForProvider,
  providerSupportsOpenaiResponses,
  rewriteVendorBaseUrlForProtocol,
} from '../src/protocol.ts';
import {
  normalizeProviderUsageWithCache,
  providerAcceptsPromptCacheKey,
  providerSupportsToolChoiceNone,
  resolveToolChoicePreservingCache,
} from '../src/prompt_cache.ts';
import { extractUsageTokens } from '../src/usage.ts';
import { LlmConfigStore } from '../src/config_store.ts';
import { vendorModelsEndpoint } from '../src/vendor_models.ts';
import { OpenAIAdapter } from '../../llm-providers/api.ts';
import { makeConfig, type Body } from './support.ts';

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

describe('Main chat cache_retention, Moonshot K3+, OpenRouter Qwen SSOT & MiMo tool_choice', () => {
  it('sets cache_retention:short for chat_v2/chat_v2_variant and cache_retention:none for pluginModel.stream()', async () => {
    const cfg = makeConfig({
      providerType: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.6',
      apiProtocol: 'openai_responses', supportsOpenaiResponses: true,
    });
    const makeInput = (taskContext: string | null) => ({
      context: {},
      chatHistory: [{ role: 'user', content: 'hi' }],
      subject: '',
      enableChainOfThought: false,
      enableThinking: false,
      taskContext,
      sink: { emit: () => {} },
      streamEvent: 'evt-1',
      disableTools: true,
    });

    const chatBody = await buildModel2Request(
      cfg, makeInput('chat_v2'), { get: () => null },
      { build: async () => [], preheat: async () => 0, clear: () => {} }, null,
    );
    expect(chatBody.cache_retention).toBe('short');

    const variantBody = await buildModel2Request(
      cfg, makeInput('chat_v2_variant'), { get: () => null },
      { build: async () => [], preheat: async () => 0, clear: () => {} }, null,
    );
    expect(variantBody.cache_retention).toBe('short');

    const pluginBody = await buildModel2Request(
      cfg, makeInput('plugin'), { get: () => null },
      { build: async () => [], preheat: async () => 0, clear: () => {} }, null,
    );
    expect(pluginBody.cache_retention).toBe('none');
  });

  it('emits Moonshot K3 prompt_cache_options on default/short retention, strips OpenRouter non-whitelisted qwen/*, propagates cache_retention, and coerces MiMo tool_choice', () => {
    // Moonshot K3 main chat (no explicit cache_retention -> effectiveRetention='short') gets 5m cache options!
    const moonshot = makeConfig({
      providerType: 'moonshot', baseUrl: 'https://api.moonshot.cn/v1',
      model: 'kimi-k3.1-pro', apiProtocol: 'openai_chat_completions',
    });
    let capturedBeforeBuild: Record<string, unknown> = {};
    const spyAdapter = {
      buildRequest: (baseUrl: string, _key: string, _model: string, body: JsonValue) => {
        capturedBeforeBuild = structuredClone(body) as Record<string, unknown>;
        return { url: `${baseUrl}/chat/completions`, headers: [] as [string, string][], body };
      },
      parseStream: () => [],
      finishStream: () => [],
      requiresExplicitStreamCompletion: () => true,
    };
    preparePlainProviderRequest(
      spyAdapter, moonshot,
      { model: 'kimi-k3.1-pro', messages: [{ role: 'user', content: 'hi' }] },
      'k', 'sess-1', 'test',
    );
    expect(capturedBeforeBuild.cache_retention).toBe('short');
    expect(capturedBeforeBuild.prompt_cache_options).toEqual({ mode: 'implicit', ttl: '5m' });

    // Moonshot K3 with cache_retention:'none' omits prompt_cache_options
    preparePlainProviderRequest(
      spyAdapter, moonshot,
      { model: 'kimi-k3.1-pro', messages: [{ role: 'user', content: 'hi' }], cache_retention: 'none' },
      'k', 'sess-1', 'test',
    );
    expect(capturedBeforeBuild.cache_retention).toBe('none');
    expect(capturedBeforeBuild.prompt_cache_options).toBeUndefined();

    // OpenRouter qwen/* whitelist gating via L01 SSOT
    const orBase = makeConfig({
      providerType: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1',
      apiProtocol: 'openai_chat_completions', model: 'qwen/qwen3.7-plus',
    });
    const seedBody: JsonValue = {
      model: 'placeholder',
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }] },
        { role: 'user', content: 'hello' },
      ],
    };
    const allowedOr = preparePlainProviderRequest(providerAdapterForConfig(orBase), orBase, seedBody, 'k', 's1', 'test');
    expect(JSON.stringify(allowedOr.body)).toContain('cache_control');

    for (const blocked of ['qwen/qwen2.5-vl', 'qwen/qwq-32b', 'qwen/qwen3-embedding-8b']) {
      const cfg = { ...orBase, model: blocked };
      const req = preparePlainProviderRequest(providerAdapterForConfig(cfg), cfg, seedBody, 'k', 's1', 'test');
      expect(JSON.stringify(req.body), blocked).not.toContain('cache_control');
    }

    // MiMo tool_choice coerced to 'auto' in prepared_request.ts even if attached after applyReasoningConfig!
    const mimo = makeConfig({
      providerType: 'mimo', baseUrl: 'https://api.xiaomimimo.com/v1',
      model: 'mimo-v2.6-pro', apiProtocol: 'openai_chat_completions',
    });
    const mimoReq = preparePlainProviderRequest(
      providerAdapterForConfig(mimo), mimo,
      {
        model: 'mimo-v2.6-pro',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: 'calc', parameters: { type: 'object', properties: {} } } }],
        tool_choice: 'required',
      },
      'k', 's1', 'test',
    );
    expect((mimoReq.body as Record<string, unknown>).tool_choice).toBe('auto');
  });

  it('preserves caller-provided OpenAI prompt_cache_options/prompt_cache_retention when cache_retention is omitted and honors explicit extraBody.cache_retention=none', async () => {
    const gpt62 = makeConfig({
      providerType: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.2',
      apiProtocol: 'openai_responses', supportsOpenaiResponses: true,
    });
    const gpt55Responses = makeConfig({
      providerType: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.5',
      apiProtocol: 'openai_responses', supportsOpenaiResponses: true,
    });
    const gpt55Chat = makeConfig({
      providerType: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.5',
      apiProtocol: 'openai_chat_completions', supportsOpenaiResponses: false,
    });

    // 1. Direct preparePlainProviderRequest preserves explicit prompt_cache_options on GPT-6.2 Responses
    const gpt62Req = preparePlainProviderRequest(
      providerAdapterForConfig(gpt62),
      gpt62,
      {
        model: 'gpt-6.2',
        messages: [{ role: 'user', content: 'hi' }],
        prompt_cache_options: { mode: 'automatic', retention: '12h' },
      },
      'k', 'sess-1', 'test',
    );
    expect((gpt62Req.body as Record<string, unknown>).prompt_cache_options).toEqual({
      mode: 'automatic',
      retention: '12h',
    });

    // 2. Direct preparePlainProviderRequest preserves explicit prompt_cache_retention on GPT-5.5 Responses & Chat
    const gpt55RespReq = preparePlainProviderRequest(
      providerAdapterForConfig(gpt55Responses),
      gpt55Responses,
      {
        model: 'gpt-5.5',
        messages: [{ role: 'user', content: 'hi' }],
        prompt_cache_retention: '24h',
      },
      'k', 'sess-1', 'test',
    );
    expect((gpt55RespReq.body as Record<string, unknown>).prompt_cache_retention).toBe('24h');

    const gpt55ChatReq = preparePlainProviderRequest(
      providerAdapterForConfig(gpt55Chat),
      gpt55Chat,
      {
        model: 'gpt-5.5',
        messages: [{ role: 'user', content: 'hi' }],
        prompt_cache_retention: '24h',
      },
      'k', 'sess-1', 'test',
    );
    expect((gpt55ChatReq.body as Record<string, unknown>).prompt_cache_retention).toBe('24h');

    // 3. Explicit cache_retention='none' still overrides/strips caller OpenAI cache params
    const gpt55DisabledReq = preparePlainProviderRequest(
      providerAdapterForConfig(gpt55Chat),
      gpt55Chat,
      {
        model: 'gpt-5.5',
        messages: [{ role: 'user', content: 'hi' }],
        cache_retention: 'none',
        prompt_cache_retention: '24h',
      },
      'k', 'sess-1', 'test',
    );
    expect((gpt55DisabledReq.body as Record<string, unknown>).prompt_cache_retention).toBeUndefined();
    expect((gpt55DisabledReq.body as Record<string, unknown>).prompt_cache_key).toBeUndefined();

    // 4. buildModel2Request honors explicit extraBody.cache_retention='none' on main chat
    const makeInput = (taskContext: string) => ({
      context: {},
      chatHistory: [{ role: 'user', content: 'hi' }],
      subject: '',
      enableChainOfThought: false,
      enableThinking: false,
      taskContext,
      sink: { emit: () => {} },
      streamEvent: 'evt-1',
      disableTools: true,
    });
    const noCacheCfg = makeConfig({
      providerType: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.2',
      apiProtocol: 'openai_responses', supportsOpenaiResponses: true,
      extraBody: { cache_retention: 'none' },
    });
    const noCacheBody = await buildModel2Request(
      noCacheCfg, makeInput('chat_v2'), { get: () => null },
      { build: async () => [], preheat: async () => 0, clear: () => {} }, null,
    );
    expect(noCacheBody.cache_retention).toBe('none');

    // 5. buildModel2Request + preparePlainProviderRequest end-to-end preserves extraBody.prompt_cache_options
    const customOptsCfg = makeConfig({
      providerType: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.2',
      apiProtocol: 'openai_responses', supportsOpenaiResponses: true,
      extraBody: { prompt_cache_options: { mode: 'automatic', retention: '12h' } },
    });
    const customOptsBody = await buildModel2Request(
      customOptsCfg, makeInput('chat_v2'), { get: () => null },
      { build: async () => [], preheat: async () => 0, clear: () => {} }, null,
    );
    expect(customOptsBody.cache_retention).toBeUndefined();
    const preparedCustomOpts = preparePlainProviderRequest(
      providerAdapterForConfig(customOptsCfg),
      customOptsCfg,
      customOptsBody,
      'k', 'sess-1', 'test',
    );
    expect((preparedCustomOpts.body as Record<string, unknown>).prompt_cache_options).toEqual({
      mode: 'automatic',
      retention: '12h',
    });
  });
});

describe('Adapters, Quirks, Registry, Connection Test & Raw Prompt Hardening', () => {
  it('Zhipu & Anthropic fall back to effectiveMaxTokens before validateBudgetTokens, and Zhipu Responses emits reasoning.effort=none when disabled', () => {
    const zhipu = new ZhipuAdapter();
    const zhipuAnthBody: Body = {};
    zhipu.applyReasoningConfig(zhipuAnthBody, makeConfig({
      providerType: 'zhipu', apiProtocol: 'anthropic_messages', model: 'glm-5.3',
      supportsReasoning: true, thinkingEnabled: true, thinkingBudget: 16384, maxOutputTokens: 4096,
    }), true);
    expect(zhipuAnthBody.thinking).toEqual({ type: 'enabled', budget_tokens: 4095 });

    const zhipuRespBody: Body = {};
    zhipu.applyReasoningConfig(zhipuRespBody, makeConfig({
      providerType: 'zhipu', apiProtocol: 'openai_responses', supportsOpenaiResponses: true,
      baseUrl: 'https://open.bigmodel.cn/api/v1', model: 'glm-5.2',
      supportsReasoning: true, enableThinking: false,
    }), false);
    expect(zhipuRespBody.reasoning).toEqual({ effort: 'none' });

    const anth = new AnthropicAdapter();
    const anthBody: Body = {};
    anth.applyReasoningConfig(anthBody, makeConfig({
      model: 'claude-sonnet-4', thinkingEnabled: true, thinkingBudget: 10240, maxOutputTokens: 8192,
    }), true);
    expect(anthBody.thinking).toEqual({ type: 'enabled', budget_tokens: 8191 });
  });

  it('MimoAdapter supports anthropic_messages budget_tokens and merges extraBody while stripping forbidden Responses keys', () => {
    const mimo = new MimoAdapter();
    const anthBody: Body = {};
    mimo.applyReasoningConfig(anthBody, makeConfig({
      providerType: 'mimo', apiProtocol: 'anthropic_messages', model: 'mimo-v2.6-pro',
      supportsReasoning: true, thinkingEnabled: true, thinkingBudget: 10000, maxOutputTokens: 4096,
      extraBody: { custom_mimo: 'yes' },
    }), true);
    expect(anthBody.thinking).toEqual({ type: 'enabled', budget_tokens: 4095 });
    expect(anthBody.custom_mimo).toBe('yes');

    const anthOffBody: Body = {};
    mimo.applyReasoningConfig(anthOffBody, makeConfig({
      providerType: 'mimo', apiProtocol: 'anthropic_messages', model: 'mimo-v2.6-pro',
      supportsReasoning: true, thinkingEnabled: false,
    }), false);
    expect(anthOffBody.thinking).toEqual({ type: 'disabled' });

    const respBody: Body = {};
    mimo.applyReasoningConfig(respBody, makeConfig({
      providerType: 'mimo', apiProtocol: 'openai_responses', supportsOpenaiResponses: true,
      model: 'mimo-v2.6-pro', supportsReasoning: true, thinkingEnabled: true, reasoningEffort: 'high',
      extraBody: { custom_keep: 1, previous_response_id: 'bad', background: true, thinking: { type: 'enabled' } },
    }), true);
    expect(respBody.custom_keep).toBe(1);
    expect(respBody.previous_response_id).toBeUndefined();
    expect(respBody.background).toBeUndefined();
    expect(respBody.thinking).toBeUndefined();
    expect(respBody.reasoning).toEqual({ effort: 'high' });
  });

  it('Grok parses dated snapshots correctly, Qwen guards extraBody json_object, MiniMax clamps M3.1-Flash & Responses off, Moonshot K2.6/K2.7 Anthropic omits keep, Gemini 3.1+ Pro allows medium', () => {
    // Grok dated snapshots
    expect(GrokAdapter.parseGrokVersion('grok-4-0709')).toEqual([4, 0]);
    expect(GrokAdapter.parseGrokVersion('grok-4-1212')).toEqual([4, 0]);
    expect(GrokAdapter.supportsReasoningEffort('grok-4-0709')).toBe(false);
    expect(GrokAdapter.parseGrokVersion('grok-4.20-0309-reasoning')).toEqual([4, 20]);

    // Qwen extraBody response_format={type:'json_object'} guard in applyCommonParams
    const qwen = new QwenAdapter();
    const qwenCfg = makeConfig({
      providerType: 'qwen', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen3.7-plus', supportsReasoning: true, thinkingEnabled: true, thinkingBudget: 4096,
      includeThoughts: true, extraBody: { response_format: { type: 'json_object' } },
    });
    const qwenBody: Body = {};
    qwen.applyReasoningConfig(qwenBody, qwenCfg, true);
    qwen.applyCommonParams(qwenBody, qwenCfg);
    expect(qwenBody.enable_thinking).toBe(false);
    expect(qwenBody.preserve_thinking).toBe(false);
    expect(qwenBody.thinking_budget).toBeUndefined();

    // MiniMax M3.1-Flash clamp on saved enableThinking:false + M3 Responses disabled
    const minimax = new MiniMaxAdapter();
    const mmFlashBody: Body = {};
    minimax.applyReasoningConfig(mmFlashBody, makeConfig({
      providerType: 'minimax', apiProtocol: 'anthropic_messages', model: 'MiniMax-M3.1-Flash',
      enableThinking: false, reasoningEffort: 'high',
    }), null);
    expect(mmFlashBody.effort).toBe('low');

    const mmRespOff: Body = {};
    minimax.applyReasoningConfig(mmRespOff, makeConfig({
      providerType: 'minimax', apiProtocol: 'openai_responses', supportsOpenaiResponses: true,
      model: 'MiniMax-M3', enableThinking: false,
    }), false);
    expect(mmRespOff.reasoning).toEqual({ effort: 'none' });

    // Moonshot K2.6 / K2.7 on anthropic_messages emits budget_tokens without keep:'all'
    const moonshot = new MoonshotAdapter();
    for (const model of ['kimi-k2.6', 'kimi-k2.7-code']) {
      const mBody: Body = {};
      moonshot.applyReasoningConfig(mBody, makeConfig({
        providerType: 'moonshot', apiProtocol: 'anthropic_messages', model,
        includeThoughts: true, thinkingBudget: 8192, maxOutputTokens: 4096,
      }), true);
      expect(mBody.thinking, model).toEqual({ type: 'enabled', budget_tokens: 4095 });
      expect((mBody.thinking as Body).keep, model).toBeUndefined();
    }

    // Gemini 3.1+ Pro allows medium while gemini-3-pro / gemini-3.0-pro upgrade to high
    const gemini = new GeminiAdapter();
    for (const [model, expected] of [
      ['gemini-3.1-pro-preview', 'medium'],
      ['gemini-3.5-pro', 'medium'],
      ['gemini-3-pro', 'high'],
      ['gemini-3.0-pro', 'high'],
    ] as const) {
      const gBody: Body = {};
      gemini.applyReasoningConfig(gBody, makeConfig({
        model, thinkingEnabled: true, reasoningEffort: 'medium',
      }), true);
      expect((gBody.thinkingConfig as Body).thinkingLevel, model).toBe(expected);
    }
  });

  it('fixes official-channel detection, custom->api.openai.com CC max cap, gpt-5.7+, NVIDIA none skip, registry mirror & always-thinking fallback wiring', () => {
    // custom -> api.openai.com CC caps max -> xhigh!
    const customOfficial = makeConfig({
      providerType: 'custom', baseUrl: 'https://api.openai.com/v1',
      apiProtocol: 'openai_chat_completions', model: 'gpt-5.7', reasoningEffort: 'max',
    });
    expect(mapReasoningLevelForConfig(customOfficial)?.reasoningEffort).toBe('xhigh');

    // official providerType -> 3P relay is NOT official channel (keeps max)
    const officialRelay = makeConfig({
      providerType: 'openai', baseUrl: 'https://relay.example.com/v1',
      apiProtocol: 'openai_chat_completions', model: 'gpt-5.7', reasoningEffort: 'max',
    });
    expect(mapReasoningLevelForConfig(officialRelay)).toBeNull();

    // GenericOpenAIAdapter: custom->api.openai.com is NOT relay host, gpt-5.7+ supports max, NVIDIA skips default none
    const generic = new GenericOpenAIAdapter();
    const customOfficialNonMaxBody: Body = {};
    generic.applyReasoningConfig(customOfficialNonMaxBody, makeConfig({
      providerType: 'custom', baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-5.5', reasoningEffort: 'max',
    }), null);
    expect(customOfficialNonMaxBody.reasoning_effort).toBe('xhigh');

    const gpt57Body: Body = {};
    generic.applyReasoningConfig(gpt57Body, makeConfig({
      providerType: 'openai', baseUrl: 'https://api.openai.com/v1',
      apiProtocol: 'openai_responses', model: 'gpt-5.7', reasoningEffort: 'max',
    }), null);
    expect(gpt57Body.reasoning_effort).toBe('max');

    const nvidiaBody: Body = {};
    generic.applyReasoningConfig(nvidiaBody, makeConfig({
      providerType: 'nvidia', baseUrl: 'https://integrate.api.nvidia.com/v1',
      model: 'deepseek-ai/deepseek-v4', supportsReasoning: true, enableThinking: false, reasoningEffort: null,
    }), false);
    expect(nvidiaBody.reasoning_effort).toBeUndefined();

    // provider_quirks generalizes gpt-5.7+
    expect(resolveQuirks(makeConfig({
      providerType: 'openai', apiProtocol: 'openai_responses', model: 'gpt-5.7',
    })).runtime_reasoning.disabled_effort).toBe('none');

    // Registry JSON/TS mirror + o3/o4 boundary + gpt-5.7 + gemini-4.x + mythos + opus-5-5
    const jsonPath = path.resolve(process.cwd(), 'resources/registries/reasoning-level-registry.json');
    const doc = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as {
      profiles: Array<{ id: string; model_contains: string[]; levels: string[]; can_disable: boolean }>;
    };
    expect(REASONING_LEVEL_PROFILES.map((p) => p.id)).toEqual(doc.profiles.map((p) => p.id));

    for (const model of ['o3', 'o3-mini', 'o3-pro', 'openai/o3', 'o4-mini']) {
      expect(findReasoningLevelProfile(makeConfig({ model })), model)?.toMatchObject({ canDisable: false });
    }
    expect(findReasoningLevelProfile(makeConfig({ model: 'foo3' }))).toBeNull();
    expect(findReasoningLevelProfile(makeConfig({ model: 'gpt-5.7' }))?.id).toBe('openai-gpt57');
    expect(findReasoningLevelProfile(makeConfig({ model: 'gemini-4.0-neon' }))?.id).toBe('gemini-4-neon');
    expect(findReasoningLevelProfile(makeConfig({ model: 'gemini-4.1-hydrogen' }))?.id).toBe('gemini-4-hydrogen');
    expect(findReasoningLevelProfile(makeConfig({ model: 'claude-mythos-5' }))).toMatchObject({
      id: 'anthropic-always-on-mythos', canDisable: false,
    });
    expect(findReasoningLevelProfile(makeConfig({ model: 'claude-opus-5-5' }))).toMatchObject({
      id: 'anthropic-always-on-opus-5-5', canDisable: false,
    });

    // resolveAlwaysThinkingFallback covers gpt-5.x-pro, gpt-6-pro, claude-mythos, claude-opus-5-5 & is wired into applyReasoningConfig
    expect(resolveAlwaysThinkingFallback(makeConfig({ model: 'gpt-5.6-pro', reasoningEffort: 'none' }))?.reasoningEffort).toBe('high');
    expect(resolveAlwaysThinkingFallback(makeConfig({ model: 'gpt-6-pro', reasoningEffort: 'none' }))?.reasoningEffort).toBe('high');
    expect(resolveAlwaysThinkingFallback(makeConfig({ model: 'claude-mythos-5', reasoningEffort: 'none' }))?.reasoningEffort).toBe('low');
    expect(resolveAlwaysThinkingFallback(makeConfig({ model: 'claude-opus-5-5', reasoningEffort: 'none' }))?.reasoningEffort).toBe('low');

    const o3Body: { [key: string]: JsonValue } = { temperature: 0.7 };
    applyReasoningConfig(o3Body, makeConfig({
      providerType: 'openai', baseUrl: 'https://api.openai.com/v1',
      model: 'o3', reasoningEffort: 'none', isReasoning: true, supportsReasoning: true,
    }), null);
    expect(o3Body.reasoning_effort).toBe('low');
    expect(o3Body.temperature).toBeUndefined();
  });

  it('connection_test buildChatProbeBody sets cache_retention:none and prevents invalid effort:none or budget_tokens >= max_tokens', () => {
    for (const cfg of [
      makeConfig({ providerType: 'openai_codex', authMode: 'openai_codex_oauth', apiProtocol: 'openai_responses', model: 'gpt-5', reasoningEffort: 'none', isReasoning: true, supportsReasoning: true }),
      makeConfig({ providerType: 'openai', baseUrl: 'https://api.openai.com/v1', apiProtocol: 'openai_responses', model: 'o3', reasoningEffort: 'none', isReasoning: true, supportsReasoning: true }),
      makeConfig({ providerType: 'openai', baseUrl: 'https://api.openai.com/v1', apiProtocol: 'openai_responses', model: 'o4-mini', reasoningEffort: 'none', isReasoning: true, supportsReasoning: true }),
      makeConfig({ providerType: 'openai', baseUrl: 'https://api.openai.com/v1', apiProtocol: 'openai_responses', model: 'gpt-5-pro', reasoningEffort: 'none', isReasoning: true, supportsReasoning: true }),
      makeConfig({ providerType: 'openai', baseUrl: 'https://api.openai.com/v1', apiProtocol: 'openai_responses', model: 'gpt-6-astra', reasoningEffort: 'none', isReasoning: true, supportsReasoning: true }),
    ]) {
      const body = buildChatProbeBody(cfg);
      expect(body.cache_retention, cfg.model).toBe('none');
      expect(body.reasoning_effort, cfg.model).not.toBe('none');
    }

    const zhipuProbe = buildChatProbeBody(makeConfig({
      providerType: 'zhipu', baseUrl: 'https://open.bigmodel.cn/api/anthropic',
      apiProtocol: 'anthropic_messages', model: 'glm-5.3', thinkingBudget: 8192,
    }));
    expect(zhipuProbe.cache_retention).toBe('none');
    const zhipuThinking = zhipuProbe.thinking as { type: string; budget_tokens: number };
    expect(zhipuThinking.type).toBe('enabled');
    expect(zhipuThinking.budget_tokens).toBeLessThan(zhipuProbe.max_tokens as number);
  });

  it('callAgentCompactionRawPrompt disables thinking', async () => {
    let capturedBody: Record<string, unknown> = {};
    const qwenReasoning = makeConfig({
      id: 'qwen-r', model: 'qwen3.7-plus', providerType: 'qwen', modelAdapter: 'qwen',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', enabled: true,
      apiProtocol: 'openai_chat_completions', supportsReasoning: true, thinkingEnabled: true, enableThinking: true,
    });
    const service = createRawPromptService({
      manager: {
        getModel2Config: async () => qwenReasoning,
        getApiConfigs: async () => [qwenReasoning],
        getFailoverPolicy: async () => ({
          enabled: false, autoDegradeChat: false, defaultFallbacks: [],
          taskFallbacks: {}, purposeModels: {}, keyCooldownSecs: 60, rateLimitBackoffMs: 0,
        }),
        getChatTitleModelConfig: async () => qwenReasoning,
        getMemoryDecisionModelConfig: async () => qwenReasoning,
      },
      candidateApiKeysFor: async () => ['sk-test'],
      adapters: { createAdapter: () => new OpenAIAdapter() },
      codex: undefined,
      fetch: vi.fn(async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'summary' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as unknown as typeof fetch,
      emit: () => {},
      debugPersistConfig: () => null,
      usage: () => undefined,
    });
    await service.callAgentCompactionRawPrompt('qwen-r', 'summarize conversation', 'sess-1');
    expect(capturedBody.enable_thinking).toBe(false);
  });
});

describe('Protocol, Cache, Usage, Migration & Catalog Listing Fixes', () => {
  it('locks siliconflow & nvidia strictly CC-only, aligns Doubao date lookahead & MiMo subdomains', () => {
    expect(providerSupportsOpenaiResponses('siliconflow', 'https://api.siliconflow.cn/v1', true)).toBe(false);
    expect(providerSupportsOpenaiResponses('nvidia', 'https://integrate.api.nvidia.com/v1', true)).toBe(false);
    expect(effectiveApiProtocolForConfig(makeConfig({
      providerType: 'siliconflow', baseUrl: 'https://api.siliconflow.cn/v1',
      apiProtocol: 'openai_responses', supportsOpenaiResponses: true, model: 'deepseek-ai/DeepSeek-V4',
    }))).toBe('openai_chat_completions');
    expect(effectiveApiProtocolForConfig(makeConfig({
      providerType: 'nvidia', baseUrl: 'https://integrate.api.nvidia.com/v1',
      apiProtocol: 'openai_responses', supportsOpenaiResponses: true, model: 'deepseek-ai/deepseek-v4',
    }))).toBe('openai_chat_completions');

    expect(doubaoModelSupportsOpenaiResponses('doubao-custom.250615')).toBe(true);
    expect(doubaoModelSupportsOpenaiResponses('doubao-custom-250101-250615')).toBe(true);
    expect(doubaoModelSupportsOpenaiResponses('doubao-custom.250101')).toBe(false);

    expect(isOfficialHostForProvider('mimo', 'https://token-plan-eu.xiaomimimo.com/v1')).toBe(true);
    expect(rewriteVendorBaseUrlForProtocol('mimo', 'https://token-plan-eu.xiaomimimo.com/v1', 'anthropic_messages'))
      .toBe('https://token-plan-eu.xiaomimimo.com/anthropic');
  });

  it('supports api.kimi.com, multi-dot GPT versions, top-level cache_creation_tokens, regional Ark migration & Zhipu coding /models path', async () => {
    // api.kimi.com in prompt_cache
    expect(providerAcceptsPromptCacheKey('custom', 'https://api.kimi.com/coding/v1', 'openai_chat_completions')).toBe(true);
    expect(providerSupportsToolChoiceNone('custom', 'https://api.kimi.com/coding/v1')).toBe(true);
    const tools = [{ type: 'function', function: { name: 'calc' } }];
    expect(resolveToolChoicePreservingCache(makeConfig({
      providerType: 'custom', baseUrl: 'https://api.kimi.com/coding/v1',
      model: 'kimi-for-coding', apiProtocol: 'openai_chat_completions',
    }), tools, false)).toEqual({ tools, tool_choice: 'none' });

    // Multi-dot GPT-5.6.1 / GPT-6.2.1
    for (const model of ['gpt-5.6.1', 'gpt-6.2.1-pro']) {
      expect(resolveToolChoicePreservingCache(makeConfig({
        providerType: 'openai', baseUrl: 'https://api.openai.com/v1',
        model, apiProtocol: 'openai_responses',
      }), tools, false), model).toEqual({ tools, tool_choice: 'none' });
    }

    // Top-level cache_creation_tokens fallback in usage.ts & prompt_cache.ts
    expect(extractUsageTokens({ prompt_tokens: 100, completion_tokens: 20, cache_creation_tokens: 45 }, 0, 0).cacheWriteTokens)
      .toBe(45);
    expect(normalizeProviderUsageWithCache('openai_chat_completions', {
      prompt_tokens: 100, completion_tokens: 20, cache_creation_tokens: 45,
    }).cacheCreationInputTokens).toBe(45);

    // Pre-snapshot builtin-doubao migration accepts any official Ark host with /api/v3 or empty path
    const settings = new MemorySettings();
    const store = new LlmConfigStore({
      settings,
      isEncryptedFormat: () => false,
      openCrypto: async () => ({ migratePlaintextKey: (v: string) => v } as unknown as CryptoService),
    });
    const regionalDoubao: VendorConfig = {
      id: 'builtin-doubao', name: 'Doubao', providerType: 'doubao', authMode: null,
      apiProtocol: 'openai_chat_completions', supportsOpenaiResponses: false,
      baseUrl: 'https://ark.cn-guangzhou.volces.com/api/v3', apiKey: '', apiKeys: [],
      headers: {}, rateLimitPerMinute: null, defaultTimeoutMs: null, notes: null,
      isBuiltin: true, isReadOnly: false, sortOrder: null, maxTokensLimit: null, websiteUrl: null,
    };
    settings.save('vendor_configs', JSON.stringify([regionalDoubao]));
    settings.save('model_profiles', '[]');
    await store.bootstrapVendorModelConfig();
    const migrated = await store.readUserVendorConfigs();
    expect(migrated.find((v) => v.id === 'builtin-doubao')).toMatchObject({
      apiProtocol: 'openai_responses',
      supportsOpenaiResponses: true,
    });

    // vendor_models: Zhipu coding endpoint -> /api/paas/v4/models, api.kimi.com -> kind:'openai'
    expect(vendorModelsEndpoint('https://open.bigmodel.cn/api/coding/paas/v4', 'zhipu', 'openai_chat_completions'))
      .toMatchObject({ kind: 'openai', url: expect.objectContaining({ href: 'https://open.bigmodel.cn/api/paas/v4/models' }) });
    expect(vendorModelsEndpoint('https://api.z.ai/api/coding/paas/v4', 'zhipu', 'openai_chat_completions'))
      .toMatchObject({ kind: 'openai', url: expect.objectContaining({ href: 'https://api.z.ai/api/paas/v4/models' }) });
    expect(vendorModelsEndpoint('https://api.kimi.com/coding/v1', 'moonshot', 'anthropic_messages'))
      .toMatchObject({ kind: 'openai', url: expect.objectContaining({ href: 'https://api.kimi.com/coding/v1/models' }) });
  });
});
