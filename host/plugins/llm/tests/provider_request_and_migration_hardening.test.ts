import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { JsonValue } from '../../../platform/errors/api.ts';
import type { SettingsStore, SettingRow } from '../../../platform/settings/api.ts';
import type { CryptoService } from '../../../platform/secrets/api.ts';
import type { LlmUsageRecorder, VendorConfig } from '../api.ts';
import { LlmConfigStore } from '../src/config_store.ts';
import { ExternalLlmImportService } from '../src/external_import_service.ts';
import { parseAndNormalizeExternalSources } from '../src/external_import_parser.ts';
import { preparePlainProviderRequest } from '../src/prepared_request.ts';
import { providerAdapterForConfig } from '../src/provider_adapter.ts';
import {
  doubaoModelSupportsOpenaiResponses,
  effectiveApiProtocolForConfig,
  qwenModelSupportsOpenaiResponses,
  resolvePreferredProtocolForProvider,
  rewriteVendorBaseUrlForProtocol,
} from '../src/protocol.ts';
import { vendorModelsEndpoint } from '../src/vendor_models.ts';
import { ZhipuAdapter } from '../src/adapters/zhipu.ts';
import { GeminiAdapter } from '../src/adapters/gemini.ts';
import { normalizeMistralChatRequest } from '../src/adapters/mistral.ts';
import { claudeThinkingAlwaysOn, AnthropicAdapter } from '../src/adapters/anthropic.ts';
import { REASONING_LEVEL_PROFILES } from '../src/data/reasoning_level_registry.ts';
import { findReasoningLevelProfile, mapReasoningLevelForConfig } from '../src/reasoning_level_map.ts';
import {
  normalizeProviderUsageWithCache,
  providerSupportsToolChoiceNone,
  resolveToolChoicePreservingCache,
} from '../src/prompt_cache.ts';
import { extractUsageTokens } from '../src/usage.ts';
import { createLlmStreamingService } from '../src/streaming_service.ts';
import { defaultSingleShotOptions } from '../src/single_shot_stream.ts';
import { parseCompleteBody } from '../src/single_shot_body.ts';
import { normalizeNonstreamResponseToOpenaiForConfig, questionParsingRequestBody } from '../src/mod_compat.ts';
import { applyReasoningConfig, runQuestionJson } from '../src/question_authoring.ts';
import { buildOcrRequestBody, runSingleOcrRequest } from '../src/exam_engine.ts';
import { gradingRequestBody } from '../src/essay_grading/transport.ts';
import { inspectProbeBuffer, testApiConnection } from '../src/connection_test.ts';
import {
  AnthropicAdapter as L01AnthropicAdapter,
  OpenAIAdapter,
  OpenAIResponsesAdapter,
  type LlmCodexAuthService,
} from '../../llm-providers/api.ts';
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

function makeVendor(overrides: Partial<VendorConfig>): VendorConfig {
  return {
    id: 'v', name: 'V', providerType: 'custom', authMode: null, apiProtocol: 'openai_chat_completions',
    supportsOpenaiResponses: false, baseUrl: '', apiKey: '', apiKeys: [], headers: {},
    rateLimitPerMinute: null, defaultTimeoutMs: null, notes: null, isBuiltin: true,
    isReadOnly: false, sortOrder: null, maxTokensLimit: null, websiteUrl: null, ...overrides,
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

describe('Built-in API key preservation & 3-way migration edge cases', () => {
  it('preserves builtin-doubao and builtin-openai secrets across bootstrap migration AND external import', async () => {
    const settings = new MemorySettings();
    const store = createStore(settings);

    await settings.saveSecret('builtin-doubao.api_key', 'sk-doubao-secret-keep');
    await settings.saveSecret('builtin-openai.api_key', 'sk-openai-secret-keep');

    const legacyVendors: VendorConfig[] = [
      makeVendor({
        id: 'builtin-doubao', name: 'Doubao', providerType: 'doubao',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        apiProtocol: 'openai_chat_completions', supportsOpenaiResponses: false, apiKey: '',
      }),
      makeVendor({
        id: 'builtin-openai', name: 'OpenAI', providerType: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiProtocol: 'openai_responses', supportsOpenaiResponses: true, apiKey: '',
      }),
      makeVendor({
        id: 'builtin-mimo', name: 'MiMo', providerType: 'mimo',
        baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1',
        apiProtocol: 'openai_chat_completions', supportsOpenaiResponses: false, apiKey: '',
      }),
    ];
    settings.save('vendor_configs', JSON.stringify(legacyVendors));
    settings.save('model_profiles', '[]');

    await store.bootstrapVendorModelConfig();

    // Built-in secrets MUST survive migration!
    expect(await settings.getSecret('builtin-doubao.api_key')).toBe('sk-doubao-secret-keep');
    expect(await settings.getSecret('builtin-openai.api_key')).toBe('sk-openai-secret-keep');

    // Legacy Doubao pre-snapshot migration also flips supportsOpenaiResponses from false -> true!
    const migrated = await store.readUserVendorConfigs();
    expect(migrated.find((v) => v.id === 'builtin-doubao')).toMatchObject({
      apiProtocol: 'openai_responses',
      supportsOpenaiResponses: true,
    });
    // Legacy MiMo regional token-plan endpoint migrates supportsOpenaiResponses -> true!
    expect(migrated.find((v) => v.id === 'builtin-mimo')).toMatchObject({
      baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1',
      supportsOpenaiResponses: true,
    });

    // Now run external import for an unrelated 3rd-party vendor; built-in keys MUST survive!
    const importService = new ExternalLlmImportService({
      store,
      settings,
      externalConfigs: () => undefined,
      fetch: vi.fn(async () => ({
        status: 200, statusText: 'OK', text: async () => '{}', json: async () => ({ data: [] }),
      })),
      emit: () => {},
    });
    const scan = await importService.scan({
      textInput: JSON.stringify([{
        id: 'third-party-relay',
        name: 'Third Party Relay',
        baseAPI: 'openai',
        chat: 'https://relay.example.com/v1',
        key: 'sk-relay-new-999999',
        models: ['gpt-5.4'],
      }]),
    });
    expect(scan.candidates).toHaveLength(1);
    await importService.importSelections({
      sessionId: scan.sessionId,
      selections: [{ candidateId: scan.candidates[0]!.candidateId, selectedModelIds: ['gpt-5.4'] }],
      autoFetchMissingModels: false,
      autoAssignEmptySlots: false,
    });

    expect(await settings.getSecret('builtin-doubao.api_key')).toBe('sk-doubao-secret-keep');
    expect(await settings.getSecret('builtin-openai.api_key')).toBe('sk-openai-secret-keep');
  });

  it('post-snapshot migration preserves baseUrl on explicit user protocol override and guards supportsOpenaiResponses on officialHost', async () => {
    const settings = new MemorySettings();
    const store = createStore(settings);

    // Previous snapshot had MiniMax on CC (/v1) with supportsOpenaiResponses: false
    settings.save('builtin_vendors_snapshot', JSON.stringify([
      {
        id: 'builtin-minimax',
        providerType: 'minimax',
        apiProtocol: 'openai_chat_completions',
        supportsOpenaiResponses: false,
        baseUrl: 'https://api.minimax.io/v1',
      },
      {
        id: 'builtin-zhipu',
        providerType: 'zhipu',
        apiProtocol: 'openai_chat_completions',
        supportsOpenaiResponses: false,
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      },
    ]));

    // User explicitly overrode MiniMax protocol to openai_responses (keeping /v1),
    // and pointed Zhipu at a custom relay host.
    settings.save('vendor_configs', JSON.stringify([
      makeVendor({
        id: 'builtin-minimax', name: 'MiniMax', providerType: 'minimax',
        baseUrl: 'https://api.minimax.io/v1',
        apiProtocol: 'openai_responses', supportsOpenaiResponses: true,
      }),
      makeVendor({
        id: 'builtin-zhipu', name: 'Zhipu Relay', providerType: 'zhipu',
        baseUrl: 'https://my-relay.example.com/v1',
        apiProtocol: 'openai_chat_completions', supportsOpenaiResponses: false,
      }),
    ]));
    settings.save('model_profiles', '[]');

    await store.bootstrapVendorModelConfig();
    const after = await store.readUserVendorConfigs();

    // MiniMax user protocol override MUST NOT get baseUrl clobbered to /anthropic!
    expect(after.find((v) => v.id === 'builtin-minimax')).toMatchObject({
      apiProtocol: 'openai_responses',
      baseUrl: 'https://api.minimax.io/v1',
    });
    // Non-official Zhipu relay MUST NOT flip supportsOpenaiResponses to true!
    expect(after.find((v) => v.id === 'builtin-zhipu')).toMatchObject({
      baseUrl: 'https://my-relay.example.com/v1',
      supportsOpenaiResponses: false,
    });
  });
});

describe('prepared_request hardening (DashScope tool-loop, prompt_cache_key, affinity, Moonshot)', () => {
  it.each([
    ['qwen', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen3.7-plus'],
    ['openrouter', 'https://openrouter.ai/api/v1', 'qwen/qwen3.7-plus'],
    ['openrouter', 'https://openrouter.ai/api/v1', 'anthropic/claude-sonnet-4-5'],
  ])('preserves tool strings and marks the preceding conversation for %s %s %s', (providerType, baseUrl, model) => {
    const config = makeConfig({ providerType, baseUrl, model, apiProtocol: 'openai_chat_completions' });
    const body: JsonValue = {
      model,
      tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
      messages: [
        { role: 'system', content: 'sys prompt' },
        { role: 'user', content: 'search 42' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'c1', content: '{"result":42}' },
      ],
      stream: true,
    };
    const req = preparePlainProviderRequest(providerAdapterForConfig(config), config, body, 'k', 's1', 'test');
    if (model.startsWith('anthropic/')) {
      expect(req.body).toHaveProperty('cache_control', { type: 'ephemeral' });
      expect(req.body).toHaveProperty('tools.0.cache_control', { type: 'ephemeral' });
    } else {
      expect(req.body).not.toHaveProperty('cache_control');
      expect(req.body).not.toHaveProperty('tools.0.cache_control');
    }
    const msgs = (req.body as { messages: Array<{ role: string; content: unknown }> }).messages;
    expect(msgs[0]!.content).toEqual([{ type: 'text', text: 'sys prompt', cache_control: { type: 'ephemeral' } }]);
    expect(msgs[1]!.content).toEqual([{ type: 'text', text: 'search 42', cache_control: { type: 'ephemeral' } }]);
    expect(msgs[2]!.content).toBe('');
    // Critical: role: 'tool' MUST stay a plain string!
    expect(msgs[3]!.content).toBe('{"result":42}');
  });

  it.each([
    ['https://api.mistral.ai/v1', 'mistral-large-latest', 'short'],
    ['https://api.deepseek.com/v1', 'deepseek-chat', 'short'],
    ['https://api.openai.com/v1', 'gpt-5.2', 'short'],
    ['https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen3.7-plus', 'short'],
    ['https://qianfan.baidubce.com/v2', 'ernie-5.5', 'short'],
    ['https://openrouter.ai/api/v1', 'qwen/qwen3.7-plus', 'short'],
    ['https://openrouter.ai/api/v1', 'anthropic/claude-sonnet-4-5', 'none'],
    ['https://relay.example.com/v1', 'anthropic/claude-sonnet-4-5', 'short'],
  ])('strips leaked top-level cache_control at %s for %s with %s retention', (baseUrl, model, retention) => {
    const result = { role: 'tool', tool_call_id: 'c1', content: '42' };
    const { body } = new OpenAIAdapter().buildRequest(baseUrl, 'k', model, {
      messages: [result], cache_retention: retention, cache_control: { type: 'ephemeral' },
    });
    expect(body).not.toHaveProperty('cache_control');
    expect(body).toHaveProperty('messages', [result]);
  });

  it('keeps Mistral tool results as strings through final request normalization', () => {
    const cfg = makeConfig({ providerType: 'mistral', baseUrl: 'https://api.mistral.ai/v1',
      model: 'mistral-large-latest', apiProtocol: 'openai_chat_completions' });
    const result = { role: 'tool', tool_call_id: 'a12345678', content: '42' };
    const { body } = preparePlainProviderRequest(providerAdapterForConfig(cfg), cfg, {
      model: cfg.model, messages: [result], cache_control: { type: 'ephemeral' },
    }, 'k', 'sess', 'test');
    expect(body).not.toHaveProperty('cache_control');
    expect(body).toHaveProperty('messages.0.content', '42');
  });

  it('strips prompt_cache_key on disallowed providers and enablePromptCacheKey:false, skips affinity on none, and supports kimi host', () => {
    const arkCc = makeConfig({
      providerType: 'doubao', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      model: 'doubao-1-5-pro-32k-250115', apiProtocol: 'openai_chat_completions',
    });
    const arkReq = preparePlainProviderRequest(
      providerAdapterForConfig(arkCc), arkCc,
      { model: arkCc.model, messages: [{ role: 'user', content: 'hi' }], prompt_cache_key: 'leaked-key' },
      'k', 's1', 'test',
    );
    expect((arkReq.body as Record<string, unknown>).prompt_cache_key).toBeUndefined();

    const openaiDisabled = makeConfig({
      providerType: 'openai', baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-5.4', apiProtocol: 'openai_responses', supportsOpenaiResponses: true,
      enablePromptCacheKey: false,
    });
    const openaiReq = preparePlainProviderRequest(
      providerAdapterForConfig(openaiDisabled), openaiDisabled,
      { model: 'gpt-5.4', messages: [{ role: 'user', content: 'hi' }], prompt_cache_key: 'leaked-key' },
      'k', 's1', 'test',
    );
    expect((openaiReq.body as Record<string, unknown>).prompt_cache_key).toBeUndefined();

    // Affinity header skipped when cache_retention === 'none'
    const grok = makeConfig({
      providerType: 'grok', baseUrl: 'https://api.x.ai/v1',
      model: 'grok-4.7', apiProtocol: 'openai_responses', supportsOpenaiResponses: true,
    });
    const grokNone = preparePlainProviderRequest(
      providerAdapterForConfig(grok), grok,
      { model: 'grok-4.7', messages: [{ role: 'user', content: 'hi' }], cache_retention: 'none' },
      'k', 'sess-grok', 'test',
    );
    expect(grokNone.headers.some(([name]) => name.toLowerCase() === 'x-grok-conv-id')).toBe(false);

    // Moonshot prompt_cache_options on provider='kimi' and host='api.kimi.com'
    const kimiProviderCfg = makeConfig({
      providerType: 'kimi', baseUrl: 'https://api.moonshot.cn/v1',
      model: 'kimi-k3.1-pro', apiProtocol: 'openai_chat_completions',
    });
    const kimiProviderReq = preparePlainProviderRequest(
      providerAdapterForConfig(kimiProviderCfg), kimiProviderCfg,
      { model: 'kimi-k3.1-pro', messages: [{ role: 'user', content: 'hi' }], cache_retention: 'long' },
      'k', 's1', 'test',
    );
    expect((kimiProviderReq.body as Record<string, unknown>).prompt_cache_options).toEqual({ mode: 'implicit', ttl: '1h' });

    const kimiHostCfg = makeConfig({
      providerType: 'custom', baseUrl: 'https://api.kimi.com/coding/v1',
      model: 'kimi-k3.1-pro', apiProtocol: 'openai_chat_completions',
    });
    let capturedKimiBody: unknown = null;
    preparePlainProviderRequest(
      {
        buildRequest: (baseUrl, _key, _model, body) => {
          capturedKimiBody = body;
          return { url: `${baseUrl}/chat/completions`, headers: [], body };
        },
        parseStream: () => [],
        finishStream: () => [],
        requiresExplicitStreamCompletion: () => true,
      },
      kimiHostCfg,
      { model: 'kimi-k3.1-pro', messages: [{ role: 'user', content: 'hi' }], cache_retention: 'long' },
      'k', 's1', 'test',
    );
    expect((capturedKimiBody as Record<string, unknown>).prompt_cache_options).toEqual({ mode: 'implicit', ttl: '1h' });

    // Qwen-4 chat cache whitelist & TTS/embed/VL exclusion
    const qwen4 = makeConfig({
      providerType: 'qwen', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen-4-plus', apiProtocol: 'openai_chat_completions',
    });
    const qwen4Req = preparePlainProviderRequest(
      providerAdapterForConfig(qwen4), qwen4,
      { model: 'qwen-4-plus', messages: [{ role: 'user', content: 'hi' }] },
      'k', 's1', 'test',
    );
    expect(JSON.stringify(qwen4Req.body)).toContain('cache_control');

    for (const blockedModel of ['qwen3.5-vl-plus', 'qwen3.5-tts', 'qwen3.5-embed', 'qwen3-reranker']) {
      const cfg = { ...qwen4, model: blockedModel };
      const req = preparePlainProviderRequest(
        providerAdapterForConfig(cfg), cfg,
        { model: blockedModel, messages: [{ role: 'user', content: 'hi' }] },
        'k', 's1', 'test',
      );
      expect(JSON.stringify(req.body), blockedModel).not.toContain('cache_control');
    }
  });
});

describe('Adapters & reasoning-level-registry hardening', () => {
  it('ZhipuAdapter emits Anthropic-compatible thinking/effort and strips clear_thinking/tool_stream/reasoning_effort on anthropic_messages', () => {
    const cfg = makeConfig({
      providerType: 'zhipu', modelAdapter: 'zhipu', apiProtocol: 'anthropic_messages',
      baseUrl: 'https://open.bigmodel.cn/api/anthropic', model: 'glm-5.3',
      thinkingEnabled: true, includeThoughts: true, reasoningEffort: 'medium',
      thinkingBudget: 8192, maxOutputTokens: 16384,
      extraBody: { custom_flag: true },
    });
    const body: { [key: string]: JsonValue } = {
      tools: [{ type: 'function' }],
      tool_stream: true,
      reasoning_effort: 'high',
      max_tokens: 16384,
    };
    applyReasoningConfig(body, cfg, true);
    expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 8192 });
    expect((body.thinking as Record<string, unknown>).clear_thinking).toBeUndefined();
    expect(body.effort).toBe('high');
    expect(body.reasoning_effort).toBeUndefined();
    expect(body.tool_stream).toBeUndefined();
    expect(body.custom_flag).toBe(true);

    // Also verify disabled on glm-5.2 Anthropic
    const zhipu = new ZhipuAdapter();
    const disabledBody: Record<string, unknown> = { thinking: { type: 'enabled', clear_thinking: false }, reasoning_effort: 'high' };
    zhipu.applyReasoningConfig(disabledBody, makeConfig({
      providerType: 'zhipu', apiProtocol: 'anthropic_messages', model: 'glm-5.2',
      supportsReasoning: true, enableThinking: false,
    }), false);
    expect(disabledBody.thinking).toEqual({ type: 'disabled' });
    expect(disabledBody.effort).toBeUndefined();
    expect(disabledBody.reasoning_effort).toBeUndefined();
  });

  it('GeminiAdapter excludes gemini-3.7-flash from minimal, and reasoning-level-registry JSON/TS stay in sync with Gemini 4 profiles', () => {
    const gemini = new GeminiAdapter();
    for (const model of ['gemini-3.7-flash', 'gemini-3.8-flash']) {
      const minBody: Record<string, unknown> = {};
      gemini.applyReasoningConfig(minBody, makeConfig({ model, thinkingEnabled: true, reasoningEffort: 'minimal' }), null);
      expect((minBody.thinkingConfig as Record<string, unknown>).thinkingLevel).toBe('low');

      const offBody: Record<string, unknown> = {};
      gemini.applyReasoningConfig(offBody, makeConfig({ model, thinkingEnabled: false }), null);
      expect((offBody.thinkingConfig as Record<string, unknown>).thinkingLevel).toBe('low');
    }

    const jsonPath = path.resolve(process.cwd(), 'resources/registries/reasoning-level-registry.json');
    const doc = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as {
      profiles: Array<{ id: string; levels: string[]; default?: string | null; can_disable: boolean }>;
    };
    expect(REASONING_LEVEL_PROFILES.map((p) => p.id)).toEqual(doc.profiles.map((p) => p.id));

    for (const [model, expectedXhigh] of [
      ['gemini-4-carbon', 'high'],
      ['gemini-4-argon', 'high'],
      ['gemini-4-neon', null],
      ['gemini-4-hydrogen', null],
    ] as const) {
      const cfg = makeConfig({
        providerType: 'google', modelAdapter: 'google',
        baseUrl: 'https://generativelanguage.googleapis.com', model, reasoningEffort: 'xhigh',
      });
      expect(findReasoningLevelProfile(cfg)?.id).toBe(model);
      const mapped = mapReasoningLevelForConfig(cfg);
      expect(mapped?.reasoningEffort ?? null, model).toBe(expectedXhigh);
    }
  });

  it('Mistral strips fn.strict === false, MiniMax & Moonshot preserve extraBody through applyReasoningConfig, and Anthropic includes opus-5.5 in always-on', () => {
    const mistralBody = {
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        { type: 'function', function: { name: 'a', strict: false, parameters: {} } },
        { type: 'function', function: { name: 'b', strict: true, parameters: {} } },
      ],
    };
    normalizeMistralChatRequest(mistralBody);
    expect((mistralBody.tools[0]!.function as Record<string, unknown>).strict).toBeUndefined();
    expect(mistralBody.tools[1]!.function.strict).toBe(true);

    // MiniMax extraBody is NOT skipped as dead code!
    const minimaxBody: { [key: string]: JsonValue } = { model: 'MiniMax-M3', messages: [] };
    applyReasoningConfig(minimaxBody, makeConfig({
      providerType: 'minimax', modelAdapter: 'minimax', apiProtocol: 'openai_chat_completions',
      model: 'MiniMax-M3', isReasoning: true, supportsReasoning: true,
      extraBody: { custom_mm: 42 },
    }), true);
    expect(minimaxBody.custom_mm).toBe(42);
    expect(minimaxBody.thinking).toEqual({ type: 'adaptive' });

    // Moonshot K3 extraBody (including prompt_cache_options) is NOT skipped on Chat, and stripped on Anthropic!
    const moonshotChatBody: { [key: string]: JsonValue } = { model: 'kimi-k3.1-pro', messages: [] };
    applyReasoningConfig(moonshotChatBody, makeConfig({
      providerType: 'moonshot', modelAdapter: 'moonshot', apiProtocol: 'openai_chat_completions',
      model: 'kimi-k3.1-pro', isReasoning: true, supportsReasoning: true,
      extraBody: { prompt_cache_options: { mode: 'implicit', ttl: '1h' }, custom_kimi: 'ok' },
    }), true);
    expect(moonshotChatBody.custom_kimi).toBe('ok');
    expect(moonshotChatBody.prompt_cache_options).toEqual({ mode: 'implicit', ttl: '1h' });

    const moonshotAnthBody: { [key: string]: JsonValue } = { model: 'kimi-k3.1-pro', messages: [] };
    applyReasoningConfig(moonshotAnthBody, makeConfig({
      providerType: 'moonshot', modelAdapter: 'moonshot', apiProtocol: 'anthropic_messages',
      model: 'kimi-k3.1-pro', isReasoning: true, supportsReasoning: true,
      extraBody: { prompt_cache_options: { mode: 'implicit', ttl: '1h' }, custom_kimi: 'ok' },
    }), true);
    expect(moonshotAnthBody.custom_kimi).toBe('ok');
    expect(moonshotAnthBody.prompt_cache_options).toBeUndefined();

    // Anthropic opus-5.5 always-on thinking
    expect(claudeThinkingAlwaysOn('claude-opus-5.5')).toBe(true);
    expect(claudeThinkingAlwaysOn('claude-opus-5-5-20260901')).toBe(true);
    const opus55Body: Record<string, unknown> = {};
    new AnthropicAdapter().applyReasoningConfig(opus55Body, makeConfig({
      model: 'claude-opus-5.5', thinkingEnabled: false,
    }), false);
    expect(opus55Body.thinking).toBeUndefined();
  });
});

describe('prompt_cache, usage, single_shot_body, mod_compat, streaming_service, connection_test & protocol', () => {
  it('supports *.maas.aliyuncs.com, OpenAI 5.x leaf matching, Ollama usage fields, and hybrid gateway anti-double-count', () => {
    expect(providerSupportsToolChoiceNone('custom', 'https://cn-beijing.maas.aliyuncs.com/compatible-mode/v1')).toBe(true);
    const tools = [{ type: 'function', function: { name: 'calc' } }];
    expect(resolveToolChoicePreservingCache(makeConfig({
      providerType: 'qwen', baseUrl: 'https://cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      model: 'qwen3.7-plus', apiProtocol: 'openai_chat_completions',
    }), tools, false)).toEqual({ tools, tool_choice: 'none' });
    expect(resolveToolChoicePreservingCache(makeConfig({
      providerType: 'openai', baseUrl: 'https://api.openai.com/v1',
      model: 'openai/gpt-5.8-pro', apiProtocol: 'openai_responses',
    }), tools, false)).toEqual({ tools, tool_choice: 'none' });

    expect(extractUsageTokens({ prompt_eval_count: 140, eval_count: 35, prompt_eval_cached_count: 80 }, 0, 0))
      .toMatchObject({ promptTokens: 140, completionTokens: 35, cachedTokens: 80 });
    expect(normalizeProviderUsageWithCache('openai_chat_completions', {
      prompt_eval_count: 140, eval_count: 35, prompt_eval_cached_count: 80,
    })).toMatchObject({ inputTokens: 140, outputTokens: 35, cacheReadInputTokens: 80 });

    // Hybrid gateway payload with BOTH input_tokens_details and cache_read_input_tokens must NOT double-count!
    expect(extractUsageTokens({
      input_tokens: 100, output_tokens: 20,
      input_tokens_details: { cached_tokens: 60 },
      cache_read_input_tokens: 60,
    }, 0, 0)).toMatchObject({ promptTokens: 100, completionTokens: 20, cachedTokens: 60 });
  });

  it('eliminates 1.25x throwaway cache writes, guards empty usage tokenSource, and wires OCR hedge usage telemetry', async () => {
    const cfg = makeConfig({
      providerType: 'anthropic', baseUrl: 'https://api.anthropic.com/v1',
      apiProtocol: 'anthropic_messages', model: 'claude-sonnet-5',
    });
    let capturedBody: Record<string, unknown> = {};
    const recorded: Parameters<LlmUsageRecorder['recordLlmUsageCacheExtWithIdentity']>[0][] = [];
    const fetchMock = vi.fn(async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{}}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as unknown as typeof fetch;

    const streaming = createLlmStreamingService(
      { createAdapter: (kind) => kind === 'anthropic' ? new L01AnthropicAdapter() : new OpenAIAdapter() },
      fetchMock,
      undefined,
      () => ({ cacheDebugEnabled: () => false, recordLlmUsageCacheExtWithIdentity: (entry) => recorded.push(entry) }),
    );
    await streaming.singleShotCompletion(
      cfg,
      { model: cfg.model, messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }] },
      'k', null, 'err',
      { ...defaultSingleShotOptions('throwaway') },
    );
    // sessionId == null -> cache_retention defaulted to 'none' -> NO cache_control written on Anthropic!
    expect(JSON.stringify(capturedBody)).not.toContain('cache_control');

    // Empty `{}` usage MUST be recorded as 'heuristic', not 'api'!
    const openaiStreaming = createLlmStreamingService(
      { createAdapter: () => new OpenAIAdapter() },
      fetchMock,
      undefined,
      () => ({ cacheDebugEnabled: () => false, recordLlmUsageCacheExtWithIdentity: (entry) => recorded.push(entry) }),
    );
    recorded.length = 0;
    await openaiStreaming.singleShotCompletion(
      makeConfig({ model: 'gpt-4o', baseUrl: 'https://api.openai.com/v1', apiProtocol: 'openai_chat_completions' }),
      { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] },
      'k', null, 'err',
      { ...defaultSingleShotOptions('empty-usage') },
    );
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.tokenSource).toBe('heuristic');

    // Throwaway request builders explicitly set cache_retention: 'none'
    const baseCfg = makeConfig({ model: 'gpt-4o' });
    expect(buildOcrRequestBody(baseCfg, [], 0).cache_retention).toBe('none');
    expect(questionParsingRequestBody(baseCfg, 'q').cache_retention).toBe('none');
    expect(gradingRequestBody({
      config: baseCfg, apiKey: 'k', systemPrompt: 's', userPrompt: 'u',
      streamEvent: 'e1', essayImages: [], topicImages: [], signal: new AbortController().signal,
    }).cache_retention).toBe('none');
    // Verify question_authoring.runQuestionJson passes cache_retention:'none' to streaming
    let qaCapturedBody: Record<string, unknown> = {};
    const qaResult = await runQuestionJson({
      decryptApiKey: async (k) => k,
      streaming: {
        singleShotCompletion: async (_cfg, body) => {
          qaCapturedBody = body as Record<string, unknown>;
          return {
            content: '{"ok":true}', reasoningBytes: 0, finishReason: 'stop',
            usage: null, mode: 'stream', attempts: 1, interrupted: null, aborted: false,
          };
        },
      },
    }, baseCfg, 'sys', 'user');
    expect(qaResult.content).toBe('{"ok":true}');
    expect(qaCapturedBody.cache_retention).toBe('none');

    // exam_engine forwards transport.usage recorder
    const ocrRecorded: Parameters<LlmUsageRecorder['recordLlmUsageCacheExtWithIdentity']>[0][] = [];
    const ocrFetch = vi.fn(async () => new Response(
      'data: {"choices":[{"delta":{"content":"ocr text"},"finish_reason":"stop"}],"usage":{"prompt_tokens":50,"completion_tokens":10}}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )) as unknown as typeof fetch;
    const text = await runSingleOcrRequest(
      {
        fetch: ocrFetch,
        adapters: { createAdapter: () => new OpenAIAdapter() },
        usage: () => ({ cacheDebugEnabled: () => false, recordLlmUsageCacheExtWithIdentity: (e) => ocrRecorded.push(e) }),
      },
      {
        idx: 0, engineName: 'vlm', modelName: 'gpt-4o',
        config: makeConfig({ model: 'gpt-4o', baseUrl: 'https://api.openai.com/v1', apiProtocol: 'openai_chat_completions' }),
        apiKey: 'k', requestBody: buildOcrRequestBody(baseCfg, [{ role: 'user', content: 'img' }], 0), isCodex: false,
      },
    );
    expect(text).toBe('ocr text');
    expect(ocrRecorded).toHaveLength(1);
    expect(ocrRecorded[0]!.promptTokens).toBe(50);
  });

  it('hardens single_shot_body & mod_compat on content_filter, incomplete, refusal, and choices[0].usage promotion', () => {
    const respCfg = makeConfig({
      providerType: 'openai', baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-5.5', apiProtocol: 'openai_responses', supportsOpenaiResponses: true,
    });
    const fakeResponse = {
      status: 200, headers: {}, adapter: new OpenAIResponsesAdapter(), isCodex: false,
      body: { async *[Symbol.asyncIterator]() {} },
    };

    // content_filter even with partial text -> fatal error!
    const filtered = parseCompleteBody('test', JSON.stringify({
      status: 'incomplete',
      incomplete_details: { reason: 'content_filter' },
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'partial' }] }],
    }), respCfg, fakeResponse, undefined);
    expect(filtered.failure?.kind).toBe('fatal');
    expect(() => normalizeNonstreamResponseToOpenaiForConfig(respCfg, {
      status: 'incomplete',
      incomplete_details: { reason: 'content_filter' },
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'partial' }] }],
    })).toThrow(/安全策略/);

    // Any non-empty refusal (even with non-empty content) -> fatal error!
    const refusalRes = parseCompleteBody('test', JSON.stringify({
      status: 'completed',
      output: [{
        type: 'message', role: 'assistant',
        content: [
          { type: 'output_text', text: 'prefix' },
          { type: 'refusal', refusal: 'Cannot comply' },
        ],
      }],
    }), respCfg, fakeResponse, undefined);
    expect(refusalRes.failure?.kind).toBe('fatal');

    // status === 'incomplete' && reason !== 'max_output_tokens' && empty content -> fatal error!
    const incompleteEmpty = parseCompleteBody('test', JSON.stringify({
      status: 'incomplete',
      incomplete_details: { reason: 'other_reason' },
      output: [],
    }), respCfg, fakeResponse, undefined);
    expect(incompleteEmpty.failure?.kind).toBe('fatal');

    // Promotes choices[0].usage when top-level usage is absent or `{}`!
    const chatCfg = makeConfig({ apiProtocol: 'openai_chat_completions', model: 'gpt-4o' });
    const promoted = parseCompleteBody('test', JSON.stringify({
      usage: {},
      choices: [{ message: { content: 'hi' }, finish_reason: 'stop', usage: { prompt_tokens: 11, completion_tokens: 7 } }],
    }), chatCfg, { ...fakeResponse, adapter: new OpenAIAdapter() }, undefined);
    expect(promoted.failure).toBeNull();
    expect(promoted.acc.usage).toEqual({ prompt_tokens: 11, completion_tokens: 7 });

    const compatPromoted = normalizeNonstreamResponseToOpenaiForConfig(chatCfg, {
      usage: {},
      choices: [{ message: { content: 'hi' }, finish_reason: 'stop', usage: { prompt_tokens: 11, completion_tokens: 7 } }],
    }) as { usage?: unknown };
    expect(compatPromoted.usage).toEqual({ prompt_tokens: 11, completion_tokens: 7 });
  });

  it('connection_test fails on JSON status=failed/cancelled even with error:null and checks Codex OAuth 200 JSON body', async () => {
    for (const status of ['failed', 'cancelled', 'canceled']) {
      const verdict = inspectProbeBuffer(encoder.encode(JSON.stringify({ status, error: null })), true);
      expect(verdict.kind, status).toBe('failure');
    }

    const settings = new MemorySettings();
    const store = createStore(settings);
    const codexMock = {
      prepareRequest: vi.fn(async () => ({
        url: 'https://chatgpt.com/backend-api/codex/responses',
        headers: [['authorization', 'Bearer tok']] as [string, string][],
        body: { model: 'gpt-5', input: [] },
        codex: { generation: 1, sessionId: 's1' },
      })),
      sendWithSingleRefresh: vi.fn(async () => new Response(
        JSON.stringify({ status: 'failed', error: null }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )),
    } as unknown as LlmCodexAuthService;

    const outcome = await testApiConnection({
      apiKey: '',
      apiBase: 'https://chatgpt.com/backend-api/codex',
      model: 'gpt-5',
      providerType: 'openai_codex',
      authMode: 'openai_codex_oauth',
    }, {
      store,
      fetch: vi.fn(),
      now: () => 1000,
      getSecret: async () => null,
      codex: codexMock,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.category).toBe('provider_error');
  });

  it('enforces updated Qwen/Doubao model gates, official native hosts on custom, zai alias, vendor_models & external_import fixes', () => {
    for (const m of ['qwen3.5-plus', 'qwen4-max', 'qwen-4-plus', 'qwen-plus', 'qwen3-max', 'qwen3-coder-plus']) {
      expect(qwenModelSupportsOpenaiResponses(m), m).toBe(true);
    }
    for (const m of [
      'qwen3.5-vl-plus', 'qwen3.5-tts', 'qwen3.5-embedding', 'qwq-32b',
      'qwen-omni-turbo', 'qwen-audio-turbo', 'cosyvoice-v2', 'wanx-v1',
    ]) {
      expect(qwenModelSupportsOpenaiResponses(m), m).toBe(false);
    }

    // Legacy Doubao blocked FIRST even with newer date
    expect(doubaoModelSupportsOpenaiResponses('doubao-1-5-pro-250701')).toBe(false);
    expect(doubaoModelSupportsOpenaiResponses('doubao-seed-1-7-250901')).toBe(true);
    expect(doubaoModelSupportsOpenaiResponses('doubao-seed-3-0-pro')).toBe(true);

    // Official native hosts recognized on custom/general
    expect(resolvePreferredProtocolForProvider('custom', 'general', 'https://api.openai.com/v1', null)).toBe('openai_responses');
    expect(resolvePreferredProtocolForProvider('custom', 'general', 'https://api.anthropic.com/v1', null)).toBe('anthropic_messages');
    expect(resolvePreferredProtocolForProvider('general', 'general', 'https://generativelanguage.googleapis.com', null)).toBe('google_generate_content');

    // zai alias rewrite
    expect(rewriteVendorBaseUrlForProtocol('zai', 'https://api.z.ai/api/paas/v4', 'anthropic_messages'))
      .toBe('https://api.z.ai/api/anthropic');

    // vendor_models: custom/anthropic typed official hosts rewrite cleanly, OpenRouter -> openai /models
    expect(vendorModelsEndpoint('https://api.minimax.io/anthropic', 'custom', 'anthropic_messages').url.href)
      .toBe('https://api.minimax.io/v1/models');
    expect(vendorModelsEndpoint('https://open.bigmodel.cn/api/anthropic', 'anthropic', 'anthropic_messages').url.href)
      .toBe('https://open.bigmodel.cn/api/paas/v4/models');
    expect(vendorModelsEndpoint('https://openrouter.ai/api/v1', 'openrouter', 'anthropic_messages'))
      .toMatchObject({ kind: 'openai', url: expect.objectContaining({ href: 'https://openrouter.ai/api/v1/models' }) });

    // external_import_parser: regional & non-default-protocol endpoints keep dedicated providerType + null matchedBuiltinVendorId
    const parsedRegional = parseAndNormalizeExternalSources([{
      source: 'paste', kind: 'auto', pathLabel: 'clipboard',
      text: JSON.stringify([
        { id: 'mm-cn', baseAPI: 'openai', chat: 'https://api.minimaxi.com/v1', key: 'sk-mm-cn-11111111', models: ['MiniMax-M3'] },
        { id: 'zai-intl', baseAPI: 'openai', chat: 'https://api.z.ai/api/paas/v4', key: 'sk-zai-22222222', models: ['glm-5.3'] },
        { id: 'zhipu-anth', baseAPI: 'anthropic', anthropic: 'https://open.bigmodel.cn/api/anthropic', key: 'sk-zp-33333333', models: ['glm-5.3'] },
        { id: 'openai', baseAPI: 'openai', chat: 'https://my-relay.example.com/v1', key: 'sk-relay-44444444', models: ['gpt-5.4'] },
      ]),
    }]);
    const mmCn = parsedRegional.candidates.find((c) => c.baseUrl === 'https://api.minimaxi.com/v1')!;
    expect(mmCn.providerType).toBe('minimax');
    expect(mmCn.matchedBuiltinVendorId).toBeNull();

    const zaiIntl = parsedRegional.candidates.find((c) => c.baseUrl === 'https://api.z.ai/api/paas/v4')!;
    expect(zaiIntl.providerType).toBe('zhipu');
    expect(zaiIntl.matchedBuiltinVendorId).toBeNull();

    const zhipuAnth = parsedRegional.candidates.find((c) => c.baseUrl === 'https://open.bigmodel.cn/api/anthropic')!;
    expect(zhipuAnth.providerType).toBe('zhipu');
    expect(zhipuAnth.apiProtocol).toBe('anthropic_messages');
    expect(zhipuAnth.matchedBuiltinVendorId).toBeNull();

    // Magpie id='openai' pointing at a 3rd-party relay must NOT force openai_responses!
    const relayOpenai = parsedRegional.candidates.find((c) => c.baseUrl === 'https://my-relay.example.com/v1')!;
    expect(relayOpenai.apiProtocol).toBe('openai_chat_completions');
    expect(effectiveApiProtocolForConfig(makeConfig({
      providerType: 'custom', baseUrl: 'https://api.openai.com/v1', apiProtocol: null, model: 'gpt-5.4',
    }))).toBe('openai_responses');
  });
});
