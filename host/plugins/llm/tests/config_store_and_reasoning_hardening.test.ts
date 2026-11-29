import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { JsonValue } from '../../../platform/errors/api.ts';
import type { SettingsStore, SettingRow } from '../../../platform/settings/api.ts';
import type { CryptoService } from '../../../platform/secrets/api.ts';
import type { ModelProfile, VendorConfig } from '../api.ts';
import { LlmConfigStore } from '../src/config_store.ts';
import { loadAllBuiltins } from '../src/config_builtins.ts';
import { stringifyProfileArray } from '../src/config_profiles.ts';
import {
  apiConfigFromDe,
  deserializeVendorConfigs,
  vendorConfigFromDe,
} from '../src/config_values.ts';
import {
  baseUrlHost,
  effectiveApiProtocolForConfig,
  isOfficialArkHost,
  isOfficialDashScopeHost,
  isOfficialMimoHost,
  isOfficialMoonshotHost,
  normalizeModelProfileProtocolConfig,
} from '../src/protocol.ts';
import { createRawPromptService } from '../src/raw_prompt_service.ts';
import { MoonshotAdapter } from '../src/adapters/moonshot.ts';
import { GenericOpenAIAdapter } from '../src/adapters/generic_openai.ts';
import { AnthropicAdapter } from '../src/adapters/anthropic.ts';
import { QwenAdapter } from '../src/adapters/qwen.ts';
import { ZhipuAdapter } from '../src/adapters/zhipu.ts';
import { ErnieAdapter } from '../src/adapters/ernie.ts';
import { applyReasoningConfig } from '../src/question_authoring.ts';
import { applyGenerationParams } from '../src/generation.ts';
import { resolveQuirks } from '../src/provider_quirks.ts';
import { parseCompleteBody } from '../src/single_shot_body.ts';
import {
  findReasoningLevelProfile,
  resolveAlwaysThinkingFallback,
} from '../src/reasoning_level_map.ts';
import { REASONING_LEVEL_PROFILES } from '../src/data/reasoning_level_registry.ts';
import { vendorModelsEndpoint } from '../src/vendor_models.ts';
import { parseAndNormalizeExternalSources } from '../src/external_import_parser.ts';
import {
  normalizeProviderUsageWithCache,
  providerAcceptsPromptCacheKey,
} from '../src/prompt_cache.ts';
import { preparePlainProviderRequest } from '../src/prepared_request.ts';
import { buildModel2Request } from '../src/model2_request.ts';
import {
  AnthropicAdapter as L01AnthropicAdapter,
  GeminiAdapter as L01GeminiAdapter,
  OpenAIAdapter,
} from '../../llm-providers/api.ts';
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

function makeVendor(overrides: Partial<VendorConfig>): VendorConfig {
  return {
    id: 'v-custom',
    name: 'Custom Vendor',
    providerType: 'custom',
    authMode: null,
    apiProtocol: 'openai_chat_completions',
    supportsOpenaiResponses: false,
    baseUrl: 'https://relay.example.com/v1',
    apiKey: '',
    apiKeys: [],
    headers: {},
    rateLimitPerMinute: null,
    defaultTimeoutMs: null,
    notes: null,
    isBuiltin: false,
    isReadOnly: false,
    sortOrder: null,
    maxTokensLimit: null,
    websiteUrl: null,
    ...overrides,
  };
}

function makeProfile(overrides: Partial<ModelProfile>): ModelProfile {
  return {
    id: 'p-1',
    vendorId: 'v-custom',
    label: 'Custom Model',
    model: 'gpt-5.6',
    providerScope: null,
    apiProtocol: null,
    modelAdapter: 'general',
    isMultimodal: false,
    isReasoning: false,
    isEmbedding: false,
    isReranker: false,
    isImageGeneration: false,
    supportsTools: true,
    supportsReasoning: false,
    status: 'enabled',
    enabled: true,
    maxOutputTokens: 8192,
    temperature: 0.7,
    reasoningEffort: null,
    reasoningMode: null,
    thinkingEnabled: false,
    thinkingBudget: null,
    includeThoughts: false,
    enableThinking: null,
    minP: null,
    topK: null,
    geminiApiVersion: null,
    isBuiltin: false,
    repetitionPenalty: null,
    reasoningSplit: null,
    effort: null,
    verbosity: null,
    isFavorite: false,
    maxTokensLimit: null,
    contextWindow: null,
    extraBody: null,
    ...overrides,
  };
}

function createStore(settings: MemorySettings): LlmConfigStore {
  return new LlmConfigStore({
    settings,
    isEncryptedFormat: () => false,
    openCrypto: async () => ({
      migratePlaintextKey: (v: string) => v,
      decryptApiKey: () => '',
    } as unknown as CryptoService),
  });
}

describe('config_store built-in visibility & legacy migration survival', () => {
  it('NEVER hides built-in models when builtin_model_profiles_snapshot is populated and model_profiles is []', async () => {
    const settings = new MemorySettings();
    const store = createStore(settings);
    const builtins = loadAllBuiltins([], []);
    expect(builtins.profiles.length).toBeGreaterThan(20);

    // Pre-upgrade state: built-in model snapshot populated from earlier run,
    // user never customized models so model_profiles is [], and vendor_configs triggers migration!
    settings.save('builtin_model_profiles_snapshot', stringifyProfileArray(builtins.profiles));
    settings.save('model_profiles', '[]');
    settings.save('vendor_configs', JSON.stringify([
      makeVendor({
        id: 'builtin-doubao',
        name: 'Doubao',
        providerType: 'doubao',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        apiProtocol: 'openai_chat_completions',
        supportsOpenaiResponses: false,
        isBuiltin: true,
      }),
      makeVendor({
        id: 'builtin-zhipu',
        name: 'Zhipu',
        providerType: 'zhipu',
        baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
        apiProtocol: 'openai_chat_completions',
        supportsOpenaiResponses: false,
        isBuiltin: true,
      }),
      makeVendor({
        id: 'builtin-mimo',
        name: 'MiMo',
        providerType: 'mimo',
        baseUrl: 'https://token-plan-eu.xiaomimimo.com/v1',
        apiProtocol: 'openai_chat_completions',
        supportsOpenaiResponses: false,
        isBuiltin: true,
      }),
    ]));
    // Empty snapshot "[]" must cleanly fall back to legacy defaults!
    settings.save('builtin_vendors_snapshot', '[]');

    await store.bootstrapVendorModelConfig();

    // Critical check: ZERO entries added to hidden_builtin_model_profile_ids!
    expect(settings.get('hidden_builtin_model_profile_ids')).toBeNull();
    const visibleProfiles = await store.getModelProfiles();
    for (const builtin of builtins.profiles) {
      expect(visibleProfiles.some((p) => p.id === builtin.id), builtin.id).toBe(true);
    }

    // Legacy fallback also migrated builtin-doubao, builtin-zhipu (coding URL), and builtin-mimo (regional /v1)!
    const migratedVendors = await store.readUserVendorConfigs();
    expect(migratedVendors.find((v) => v.id === 'builtin-doubao')).toMatchObject({
      apiProtocol: 'openai_responses',
      supportsOpenaiResponses: true,
    });
    expect(migratedVendors.find((v) => v.id === 'builtin-zhipu')).toMatchObject({
      baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
      supportsOpenaiResponses: true,
    });
    expect(migratedVendors.find((v) => v.id === 'builtin-mimo')).toMatchObject({
      baseUrl: 'https://token-plan-eu.xiaomimimo.com/v1',
      supportsOpenaiResponses: true,
    });
  });
});

describe('wire alias deserialization & custom/general model-level Responses survival', () => {
  it('accepts supportsOpenAIResponses wire alias across vendorConfigFromDe, apiConfigFromDe, and deserializeVendorConfigs', () => {
    const vendorFromAlias = vendorConfigFromDe({
      ...makeVendor({ supportsOpenaiResponses: undefined as unknown as boolean | null }),
      supportsOpenAIResponses: true,
    } as Parameters<typeof vendorConfigFromDe>[0]);
    expect(vendorFromAlias.supportsOpenaiResponses).toBe(true);

    const apiFromAlias = apiConfigFromDe({
      id: 'a1',
      name: 'Alias',
      apiKey: '',
      baseUrl: 'https://relay.example.com/v1',
      model: 'gpt-5.6',
      isMultimodal: false,
      isReasoning: false,
      isEmbedding: false,
      isReranker: false,
      enabled: true,
      supportsOpenAIResponses: true,
    } as Parameters<typeof apiConfigFromDe>[0]);
    expect(apiFromAlias.supportsOpenaiResponses).toBe(true);

    const deserialized = deserializeVendorConfigs(JSON.stringify([{
      id: 'v-alias',
      name: 'Alias Vendor',
      providerType: 'custom',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: '',
      supportsOpenAIResponses: true,
    }]));
    expect(deserialized[0]!.supportsOpenaiResponses).toBe(true);
  });

  it('preserves per-model openai_responses override under Chat-default custom/general vendors', async () => {
    for (const providerType of ['custom', 'general', '']) {
      const cfg = makeConfig({
        providerType,
        baseUrl: 'https://relay.example.com/v1',
        apiProtocol: 'openai_responses',
        supportsOpenaiResponses: false,
        model: 'gpt-5.6',
      });
      expect(effectiveApiProtocolForConfig(cfg), providerType).toBe('openai_responses');

      const vendor = makeVendor({
        id: `v-${providerType || 'empty'}`,
        providerType,
        apiProtocol: 'openai_chat_completions',
        supportsOpenaiResponses: false,
      });
      const profile = makeProfile({
        id: `p-${providerType || 'empty'}`,
        vendorId: vendor.id,
        apiProtocol: 'openai_responses',
      });
      expect(normalizeModelProfileProtocolConfig(profile, vendor), providerType).toBe(false);
      expect(profile.apiProtocol, providerType).toBe('openai_responses');
    }

    // End-to-end saveModelProfiles persistence check
    const settings = new MemorySettings();
    const store = createStore(settings);
    const customVendor = makeVendor({
      id: 'v-custom-chat',
      providerType: 'custom',
      apiProtocol: 'openai_chat_completions',
      supportsOpenaiResponses: false,
    });
    const responsesModel = makeProfile({
      id: 'p-custom-responses',
      vendorId: customVendor.id,
      apiProtocol: 'openai_responses',
    });
    await store.saveVendorModelConfigs([customVendor], [responsesModel]);
    const loaded = await store.readUserModelProfiles();
    expect(loaded.find((p) => p.id === 'p-custom-responses')?.apiProtocol).toBe('openai_responses');
  });
});

describe('enableThinking=false & extraBody preservation across adapters and raw_prompt_service', () => {
  it('raw_prompt_service disables saved reasoningEffort on compaction/title/memory-decision calls without mutating caller config', async () => {
    let capturedBody: Record<string, unknown> = {};
    const gptSavedEffort = makeConfig({
      id: 'gpt-medium',
      model: 'gpt-5.6',
      providerType: 'openai',
      modelAdapter: 'general',
      baseUrl: 'https://api.openai.com/v1',
      enabled: true,
      apiProtocol: 'openai_chat_completions',
      supportsReasoning: true,
      isReasoning: true,
      enableThinking: true,
      reasoningEffort: 'medium',
    });
    const service = createRawPromptService({
      manager: {
        getModel2Config: async () => gptSavedEffort,
        getApiConfigs: async () => [gptSavedEffort],
        getFailoverPolicy: async () => ({
          enabled: false, autoDegradeChat: false, defaultFallbacks: [],
          taskFallbacks: {}, purposeModels: {}, keyCooldownSecs: 60, rateLimitBackoffMs: 0,
        }),
        getChatTitleModelConfig: async () => gptSavedEffort,
        getMemoryDecisionModelConfig: async () => gptSavedEffort,
      },
      candidateApiKeysFor: async () => ['sk-test'],
      adapters: { createAdapter: () => new OpenAIAdapter() },
      codex: undefined,
      fetch: vi.fn(async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(JSON.stringify({
          choices: [{ message: { content: '{"title":"ok"}' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as unknown as typeof fetch,
      emit: () => {},
      debugPersistConfig: () => null,
      usage: () => undefined,
    });

    await service.callAgentChatTitleRawPrompt('generate title', 'sess-1');
    expect(capturedBody.reasoning_effort).toBe('none');
    expect(gptSavedEffort.reasoningEffort).toBe('medium');
    expect(gptSavedEffort.enableThinking).toBe(true);
  });

  it('Moonshot K3/K3.1 clamps to low when enableThinking is false (override or saved)', () => {
    const moonshot = new MoonshotAdapter();
    const chatBody: Body = {};
    moonshot.applyReasoningConfig(chatBody, makeConfig({
      providerType: 'moonshot', model: 'kimi-k3.1-pro', reasoningEffort: 'max',
    }), false);
    expect(chatBody.reasoning_effort).toBe('low');

    const savedOffBody: Body = {};
    moonshot.applyReasoningConfig(savedOffBody, makeConfig({
      providerType: 'moonshot', model: 'kimi-k3.1-pro', apiProtocol: 'anthropic_messages',
      enableThinking: false, reasoningEffort: 'high',
    }), null);
    expect(savedOffBody.effort).toBe('low');
  });

  it('GenericOpenAI respects enableThinking=false with saved reasoningEffort and NEVER skips applyCommonParams/extraBody', () => {
    const body: { [key: string]: JsonValue } = { temperature: 0.7 };
    applyReasoningConfig(body, makeConfig({
      providerType: 'custom',
      baseUrl: 'https://relay.example.com/v1',
      model: 'gpt-5.4',
      supportsReasoning: true,
      reasoningEffort: 'high',
      minP: 0.05,
      topK: 40,
      repetitionPenalty: 1.1,
      reasoningSplit: true,
      extraBody: { custom_relay_flag: 'preserved' },
    }), false);
    expect(body.reasoning_effort).toBe('none');
    expect(body.temperature).toBe(0.7);
    expect(body.min_p).toBe(0.05);
    expect(body.top_k).toBe(40);
    expect(body.repetition_penalty).toBe(1.1);
    expect(body.reasoning_split).toBe(true);
    expect(body.custom_relay_flag).toBe('preserved');

    // unset / none must ALSO preserve extraBody & common params
    for (const effort of ['none', 'unset']) {
      const b: { [key: string]: JsonValue } = {};
      applyReasoningConfig(b, makeConfig({
        model: 'gpt-5.4',
        reasoningEffort: effort,
        extraBody: { keep_me: 123 },
      }), null);
      expect(b.keep_me, effort).toBe(123);
    }

    // Forced model (o3) does NOT emit 'none' on enableThinking=false
    const o3Body: Body = {};
    new GenericOpenAIAdapter().applyReasoningConfig(o3Body, makeConfig({
      model: 'o3', reasoningEffort: 'high', supportsReasoning: true, isReasoning: true,
    }), false);
    expect(o3Body.reasoning_effort).toBe('high');
  });

  it('Anthropic adaptive models preserve extraBody', () => {
    const body: { [key: string]: JsonValue } = {};
    applyReasoningConfig(body, makeConfig({
      providerType: 'anthropic',
      modelAdapter: 'anthropic',
      apiProtocol: 'anthropic_messages',
      model: 'claude-sonnet-5',
      supportsReasoning: true,
      thinkingEnabled: true,
      reasoningEffort: 'high',
      extraBody: { metadata: { user_id: 'u1' } },
    }), true);
    expect(body.thinking).toEqual({ type: 'adaptive' });
    expect(body.effort).toBe('high');
    expect(body.metadata).toEqual({ user_id: 'u1' });
  });

  it('Qwen clears reasoning_effort (or none for Omni) on enableThinking=false and parses DashScope hostname case-insensitively', () => {
    const qwen = new QwenAdapter();
    const maxOff: Body = {};
    qwen.applyReasoningConfig(maxOff, makeConfig({
      providerType: 'qwen',
      baseUrl: 'HTTPS://DASHSCOPE.ALIYUNCS.COM/compatible-mode/v1',
      model: 'qwen3.8-max',
      supportsReasoning: true,
      reasoningEffort: 'high',
      thinkingBudget: 8192,
    }), false);
    expect(maxOff.enable_thinking).toBe(false);
    expect(maxOff.reasoning_effort).toBeUndefined();
    expect(maxOff.thinking_budget).toBeUndefined();

    const omniOff: Body = {};
    qwen.applyReasoningConfig(omniOff, makeConfig({
      providerType: 'qwen',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen3.8-omni-flash',
      supportsReasoning: true,
      reasoningEffort: 'high',
    }), false);
    expect(omniOff.enable_thinking).toBe(false);
    expect(omniOff.reasoning_effort).toBe('none');

    // Hostname parsing rejects lookalike path injection and accepts uppercase DashScope host
    expect(QwenAdapter.isDashscope(makeConfig({
      providerType: 'custom', baseUrl: 'HTTPS://DASHSCOPE.ALIYUNCS.COM/compatible-mode/v1',
    }))).toBe(true);
    expect(QwenAdapter.isDashscope(makeConfig({
      providerType: 'custom', baseUrl: 'https://evil.example/dashscope.aliyuncs.com/v1',
    }))).toBe(false);
  });

  it('Zhipu omits reasoning_effort when non-forced model has thinking disabled and clamps forced GLM-5.3/5.4 to low', () => {
    const zhipu = new ZhipuAdapter();
    const glm52Off: Body = { reasoning_effort: 'high' };
    zhipu.applyReasoningConfig(glm52Off, makeConfig({
      providerType: 'zhipu', model: 'glm-5.2', supportsReasoning: true,
      enableThinking: false, reasoningEffort: 'high',
    }), false);
    expect(glm52Off.thinking).toEqual({ type: 'disabled' });
    expect(glm52Off.reasoning_effort).toBeUndefined();

    const glm54AnthOff: Body = {};
    zhipu.applyReasoningConfig(glm54AnthOff, makeConfig({
      providerType: 'zhipu', apiProtocol: 'anthropic_messages', model: 'glm-5.4',
      supportsReasoning: true, enableThinking: false, reasoningEffort: 'max',
    }), false);
    expect(glm54AnthOff.effort).toBe('low');
  });

  it('Ernie omits reasoning_effort when thinking is disabled on hosted DeepSeek', () => {
    const ernie = new ErnieAdapter();
    const offBody: Body = { reasoning_effort: 'high' };
    ernie.applyReasoningConfig(offBody, makeConfig({
      providerType: 'ernie', model: 'deepseek-v4-pro', supportsReasoning: true,
      thinkingEnabled: false, reasoningEffort: 'high',
    }), false);
    expect(offBody.thinking).toEqual({ type: 'disabled' });
    expect(offBody.reasoning_effort).toBeUndefined();

    const onBody: Body = {};
    ernie.applyReasoningConfig(onBody, makeConfig({
      providerType: 'ernie', model: 'deepseek-v4-pro', supportsReasoning: true,
      thinkingEnabled: true, reasoningEffort: 'high',
    }), true);
    expect(onBody.thinking).toEqual({ type: 'enabled' });
    expect(onBody.reasoning_effort).toBe('high');
  });
});

describe('single_shot_body, generation, question_authoring, registry, URLs & cache', () => {
  it('single_shot_body enforces Anthropic refusal and Gemini SAFETY / blockReason non-stream checks via mod_compat', () => {
    const anthCfg = makeConfig({
      providerType: 'anthropic', apiProtocol: 'anthropic_messages', model: 'claude-sonnet-5',
    });
    const anthRes = parseCompleteBody('test', JSON.stringify({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      stop_reason: 'refusal',
      stop_details: { category: 'cyber' },
      content: [],
    }), anthCfg, {
      status: 200, headers: {}, adapter: new L01AnthropicAdapter(), isCodex: false,
      body: { async *[Symbol.asyncIterator]() {} },
    }, undefined);
    expect(anthRes.failure?.kind).toBe('fatal');
    expect(anthRes.failure && 'error' in anthRes.failure ? anthRes.failure.error.message : '').toContain('拒绝');

    const geminiCfg = makeConfig({
      providerType: 'google', apiProtocol: 'google_generate_content', model: 'gemini-3-pro',
    });
    const geminiFakeResp = {
      status: 200, headers: {}, adapter: new L01GeminiAdapter(), isCodex: false,
      body: { async *[Symbol.asyncIterator]() {} },
    };
    const geminiSafety = parseCompleteBody('test', JSON.stringify({
      candidates: [{ finishReason: 'SAFETY', content: { parts: [] } }],
    }), geminiCfg, geminiFakeResp, undefined);
    expect(geminiSafety.failure?.kind).toBe('fatal');
    expect(geminiSafety.failure && 'error' in geminiSafety.failure ? geminiSafety.failure.error.message : '').toContain('Gemini安全阻断');

    const geminiBlock = parseCompleteBody('test', JSON.stringify({
      promptFeedback: { blockReason: 'PROHIBITED_CONTENT' },
      candidates: [],
    }), geminiCfg, geminiFakeResp, undefined);
    expect(geminiBlock.failure?.kind).toBe('fatal');
    expect(geminiBlock.failure && 'error' in geminiBlock.failure ? geminiBlock.failure.error.message : '').toContain('PROHIBITED_CONTENT');
  });

  it('generation.ts respects adapter.shouldRemoveSamplingParams and does not re-inject stripped penalties for Grok 4, Zhipu, or DashScope Qwen', () => {
    const claude5 = makeConfig({
      providerType: 'anthropic', modelAdapter: 'anthropic', apiProtocol: 'anthropic_messages',
      model: 'claude-sonnet-5', isReasoning: false, temperature: 0.7, topPOverride: 0.9,
    });
    const claudeBody: Body = {};
    applyGenerationParams(claudeBody, claude5, resolveQuirks(claude5));
    expect(claudeBody.temperature).toBeUndefined();
    expect(claudeBody.top_p).toBeUndefined();

    const grok4 = makeConfig({
      providerType: 'grok', modelAdapter: 'grok', model: 'grok-4.7',
      isReasoning: false, temperature: 0.7, frequencyPenaltyOverride: 0.5, presencePenaltyOverride: 0.5,
    });
    const grokBody: Body = {};
    applyGenerationParams(grokBody, grok4, resolveQuirks(grok4));
    expect(grokBody.temperature).toBe(0.7);
    expect(grokBody.frequency_penalty).toBeUndefined();
    expect(grokBody.presence_penalty).toBeUndefined();

    const zhipuCfg = makeConfig({
      providerType: 'zhipu', modelAdapter: 'zhipu', model: 'glm-5.2',
      isReasoning: false, temperature: 0.7, frequencyPenaltyOverride: 0.5, presencePenaltyOverride: 0.5,
    });
    const zhipuBody: Body = {};
    applyGenerationParams(zhipuBody, zhipuCfg, resolveQuirks(zhipuCfg));
    expect(zhipuBody.frequency_penalty).toBeUndefined();
    expect(zhipuBody.presence_penalty).toBeUndefined();

    const qwenDash = makeConfig({
      providerType: 'qwen', modelAdapter: 'qwen', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen3.7-plus', isReasoning: false, temperature: 0.7, frequencyPenaltyOverride: 0.5, presencePenaltyOverride: 0.4,
    });
    const qwenBody: Body = {};
    applyGenerationParams(qwenBody, qwenDash, resolveQuirks(qwenDash));
    expect(qwenBody.frequency_penalty).toBeUndefined();
    expect(qwenBody.presence_penalty).toBe(0.4);
  });

  it('question_authoring removes presence_penalty & frequency_penalty on OpenAI forced fallback', () => {
    const body: { [key: string]: JsonValue } = {
      temperature: 0.7, top_p: 0.9, presence_penalty: 0.2, frequency_penalty: 0.3,
    };
    applyReasoningConfig(body, makeConfig({
      providerType: 'openai', baseUrl: 'https://api.openai.com/v1',
      model: 'o3', reasoningEffort: 'none', supportsReasoning: true, isReasoning: true,
    }), null);
    expect(body.reasoning_effort).toBe('low');
    expect(body.temperature).toBeUndefined();
    expect(body.top_p).toBeUndefined();
    expect(body.presence_penalty).toBeUndefined();
    expect(body.frequency_penalty).toBeUndefined();
  });

  it('syncs glm-5.4 in reasoning-level-registry JSON & TS and fixes openai/gpt-5-chat false positive', () => {
    const jsonPath = path.resolve(process.cwd(), 'resources/registries/reasoning-level-registry.json');
    const doc = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as {
      profiles: Array<{ id: string; levels: string[]; can_disable: boolean }>;
    };
    expect(REASONING_LEVEL_PROFILES.map((p) => p.id)).toEqual(doc.profiles.map((p) => p.id));
    expect(findReasoningLevelProfile(makeConfig({ model: 'glm-5.4' }))).toMatchObject({
      id: 'glm-5.4',
      canDisable: false,
      levels: ['low', 'high', 'max'],
    });
    expect(resolveAlwaysThinkingFallback(makeConfig({ model: 'glm-5.4', reasoningEffort: 'none' }))?.reasoningEffort)
      .toBe('low');

    expect(resolveAlwaysThinkingFallback(makeConfig({ model: 'openai/gpt-5-chat', reasoningEffort: 'none' }))).toBeNull();
    expect(resolveAlwaysThinkingFallback(makeConfig({ model: 'gpt-5-chat-latest', reasoningEffort: 'none' }))).toBeNull();
    expect(resolveAlwaysThinkingFallback(makeConfig({ model: 'gpt-5', reasoningEffort: 'none' }))?.reasoningEffort)
      .toBe('minimal');
  });

  it('fixes baseUrlHost for IPv6/credentials/scheme-less/malformed inputs, unified host helpers, vendor_models & external_import IPv6 loopback', () => {
    expect(baseUrlHost('[::1]:11434/v1')).toBe('[::1]');
    expect(baseUrlHost('http://[::1]:11434/v1')).toBe('[::1]');
    expect(baseUrlHost('user:pass@api.openai.com/v1')).toBe('api.openai.com');
    expect(baseUrlHost('localhost:11434/v1')).toBe('localhost');
    expect(baseUrlHost('not a url')).toBe('');
    expect(baseUrlHost('https://bad url')).toBe('');

    expect(isOfficialArkHost('ark.cn-beijing.volces.com')).toBe(true);
    expect(isOfficialDashScopeHost('dashscope-intl.aliyuncs.com')).toBe(true);
    expect(isOfficialMimoHost('token-plan-ams.xiaomimimo.com')).toBe(true);
    expect(isOfficialMoonshotHost('api.kimi.com')).toBe(true);

    expect(vendorModelsEndpoint('https://api.kimi.com/coding', 'moonshot', 'openai_chat_completions').url.href)
      .toBe('https://api.kimi.com/coding/v1/models');
    expect(vendorModelsEndpoint('https://openrouter.ai/api', 'openrouter', 'openai_chat_completions').url.href)
      .toBe('https://openrouter.ai/api/v1/models');
    expect(vendorModelsEndpoint('https://generativelanguage.googleapis.com/V1BETA', 'google', 'google_generate_content').url.href)
      .toBe('https://generativelanguage.googleapis.com/V1BETA/models');
    expect(vendorModelsEndpoint('https://api.anthropic.com/V1', 'anthropic', 'anthropic_messages').url.href)
      .toBe('https://api.anthropic.com/V1/models');

    const parsedIpv6 = parseAndNormalizeExternalSources([{
      source: 'paste',
      kind: 'auto',
      pathLabel: 'clipboard',
      text: JSON.stringify([{
        id: 'local-ollama',
        baseAPI: 'openai',
        chat: 'http://[::1]:11434/v1',
        key: 'ollama-local-key-123456',
        models: ['qwen3:8b'],
      }]),
    }]);
    expect(parsedIpv6.candidates[0]?.providerType).toBe('ollama');
  });

  it('fixes prompt_cache opencode_go host check & usage normalization, prepared_request Moonshot relay gate, and model2_request long cache_retention', async () => {
    expect(providerAcceptsPromptCacheKey('opencode_go', 'https://opencode.ai/inference/go/openai/v1', 'openai_responses')).toBe(true);
    expect(providerAcceptsPromptCacheKey('opencode_go', '', 'openai_responses')).toBe(true);
    expect(providerAcceptsPromptCacheKey('opencode_go', 'https://relay.example.com/v1', 'openai_responses')).toBe(false);

    // Case-insensitive Anthropic protocol normalization
    expect(normalizeProviderUsageWithCache('ANTHROPIC_MESSAGES', {
      input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50,
    })).toMatchObject({ inputTokens: 150, cacheReadInputTokens: 50 });

    // Non-Anthropic cache_read_input_tokens fallback
    expect(normalizeProviderUsageWithCache('openai_chat_completions', {
      prompt_tokens: 200, completion_tokens: 40, cache_read_input_tokens: 80,
    })).toMatchObject({ inputTokens: 200, cacheReadInputTokens: 80 });

    // prepared_request skips Moonshot prompt_cache_options for 3P relay
    const moonshotRelay = makeConfig({
      providerType: 'moonshot',
      baseUrl: 'https://relay.example.com/v1',
      model: 'kimi-k3.1-pro',
      apiProtocol: 'openai_chat_completions',
    });
    let capturedBody: Record<string, unknown> = {};
    preparePlainProviderRequest(
      {
        buildRequest: (baseUrl, _k, _m, body) => {
          capturedBody = structuredClone(body) as Record<string, unknown>;
          return { url: `${baseUrl}/chat/completions`, headers: [], body };
        },
        parseStream: () => [],
        finishStream: () => [],
        requiresExplicitStreamCompletion: () => true,
      },
      moonshotRelay,
      { model: 'kimi-k3.1-pro', messages: [{ role: 'user', content: 'hi' }] },
      'k', 'sess-1', 'test',
    );
    expect(capturedBody.prompt_cache_options).toBeUndefined();

    // model2_request preserves extraBody.cache_retention === 'long' for long-capable providers on main chat only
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
    const longOpenai = makeConfig({
      providerType: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.6',
      apiProtocol: 'openai_responses', supportsOpenaiResponses: true,
      extraBody: { cache_retention: 'long' },
    });
    const chatLong = await buildModel2Request(
      longOpenai, makeInput('chat_v2'), { get: () => null },
      { build: async () => [], preheat: async () => 0, clear: () => {} }, null,
    );
    expect(chatLong.cache_retention).toBe('long');

    const pluginLong = await buildModel2Request(
      longOpenai, makeInput('plugin'), { get: () => null },
      { build: async () => [], preheat: async () => 0, clear: () => {} }, null,
    );
    expect(pluginLong.cache_retention).toBe('none');

    const longDeepseek = makeConfig({
      providerType: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-v4-pro',
      apiProtocol: 'openai_responses', supportsOpenaiResponses: true,
      extraBody: { cache_retention: 'long' },
    });
    const chatDeepseek = await buildModel2Request(
      longDeepseek, makeInput('chat_v2'), { get: () => null },
      { build: async () => [], preheat: async () => 0, clear: () => {} }, null,
    );
    expect(chatDeepseek.cache_retention).toBe('short');
  });
});
