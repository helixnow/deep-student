import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { JsonValue } from '../../../platform/errors/api.ts';
import { GeminiAdapter, OpenAIAdapter } from '../../llm-providers/api.ts';
import type { VendorConfig } from '../api.ts';
import { GenericOpenAIAdapter } from '../src/adapters/generic_openai.ts';
import { normalizeMistralChatRequest } from '../src/adapters/mistral.ts';
import { QwenAdapter } from '../src/adapters/qwen.ts';
import {
  buildGatewayProtocolEndpointUrl,
  probeGatewayProtocolsHost,
} from '../src/connection_test.ts';
import type { LlmConfigStore } from '../src/config_store.ts';
import { applyGenerationParams } from '../src/generation.ts';
import { preparePlainProviderRequest } from '../src/prepared_request.ts';
import desktopLlmPlugin from '../index.ts';
import mobileLlmPlugin from '../mobile.ts';
import { resolveQuirks } from '../src/provider_quirks.ts';
import { readSseBody } from '../src/single_shot_body.ts';
import { defaultSingleShotOptions, type SingleShotResponse } from '../src/single_shot_stream.ts';
import { createTestHost } from './host.ts';
import { makeConfig, type Body } from './support.ts';

function makeVendor(overrides: Partial<VendorConfig> = {}): VendorConfig {
  return {
    id: 'v-relay',
    name: 'Custom Relay',
    providerType: 'custom',
    authMode: null,
    apiProtocol: 'openai_chat_completions',
    supportsOpenaiResponses: false,
    baseUrl: 'https://relay.example.com/v1',
    apiKey: 'sk-saved-secret',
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

describe('Forced-reasoning OpenAI models suppress sampling params in generation.ts', () => {
  const adapter = new GenericOpenAIAdapter();

  it('removes temperature and top_p on forced-reasoning OpenAI models even when thinking is disabled or reasoning flags are unset', () => {
    const cases = [
      makeConfig({
        providerType: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        model: 'o3',
        enableThinking: false,
        reasoningEffort: 'none',
        supportsReasoning: false,
        isReasoning: false,
        temperature: 0.7,
        topPOverride: 0.9,
      }),
      makeConfig({
        providerType: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        model: 'o4-mini',
        enableThinking: false,
        reasoningEffort: 'none',
        temperature: 0.7,
        topPOverride: 0.9,
      }),
      makeConfig({
        providerType: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-5',
        enableThinking: false,
        reasoningEffort: 'none',
        temperature: 0.7,
        topPOverride: 0.9,
      }),
      makeConfig({
        providerType: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-5.6-pro',
        enableThinking: false,
        reasoningEffort: 'none',
        temperature: 0.7,
        topPOverride: 0.9,
      }),
      makeConfig({
        providerType: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-6-astra',
        enableThinking: false,
        reasoningEffort: 'none',
        temperature: 0.7,
        topPOverride: 0.9,
      }),
      makeConfig({
        providerType: 'custom',
        baseUrl: 'https://relay.example.com/v1',
        model: 'openai/gpt-oss-120b',
        enableThinking: false,
        reasoningEffort: 'none',
        temperature: 0.7,
        topPOverride: 0.9,
      }),
      makeConfig({
        providerType: 'openai_codex',
        baseUrl: 'https://chatgpt.com/backend-api/codex',
        model: 'gpt-5.4-codex',
        enableThinking: false,
        reasoningEffort: 'none',
        temperature: 0.7,
        topPOverride: 0.9,
      }),
    ];

    for (const config of cases) {
      expect(adapter.shouldRemoveSamplingParams(config), config.model).toBe(true);
      const body: Body = {};
      applyGenerationParams(body, config, resolveQuirks(config));
      expect(body.temperature, config.model).toBeUndefined();
      expect(body.top_p, config.model).toBeUndefined();
    }
  });

  it('preserves sampling params on disableable OpenAI models and non-OpenAI forced models on custom relays', () => {
    const keepCases = [
      makeConfig({
        providerType: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-5.6-chat-latest',
        enableThinking: false,
        reasoningEffort: 'none',
        temperature: 0.7,
      }),
      makeConfig({
        providerType: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-5.6',
        enableThinking: false,
        reasoningEffort: 'none',
        temperature: 0.7,
      }),
      makeConfig({
        providerType: 'custom',
        baseUrl: 'https://relay.example.com/v1',
        model: 'zai/glm-5.4',
        enableThinking: false,
        reasoningEffort: 'none',
        temperature: 0.7,
      }),
      makeConfig({
        providerType: 'custom',
        baseUrl: 'https://relay.example.com/v1',
        model: 'x-ai/grok-4.7',
        enableThinking: false,
        reasoningEffort: 'none',
        temperature: 0.7,
      }),
      makeConfig({
        providerType: 'custom',
        baseUrl: 'https://relay.example.com/v1',
        model: 'google/gemini-3-pro',
        enableThinking: false,
        reasoningEffort: 'none',
        temperature: 0.7,
      }),
    ];

    for (const config of keepCases) {
      expect(adapter.shouldRemoveSamplingParams(config), config.model).toBe(false);
      const body: Body = {};
      applyGenerationParams(body, config, resolveQuirks(config));
      expect(body.temperature, config.model).toBe(0.7);
    }
  });
});

describe('Strict OpenAI & Mistral Chat Completions strip non-standard common params', () => {
  const adapter = new GenericOpenAIAdapter();

  it('omits min_p, top_k, repetition_penalty, and reasoning_split on official OpenAI while keeping verbosity and extraBody', () => {
    const config = makeConfig({
      providerType: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-5.6',
      minP: 0.05,
      topK: 40,
      repetitionPenalty: 1.1,
      reasoningSplit: true,
      verbosity: 'high',
      extraBody: { service_tier: 'priority' },
    });
    const body: Body = {};
    adapter.applyCommonParams(body, config);
    expect(body.min_p).toBeUndefined();
    expect(body.top_k).toBeUndefined();
    expect(body.repetition_penalty).toBeUndefined();
    expect(body.reasoning_split).toBeUndefined();
    expect(body.verbosity).toBe('high');
    expect(body.service_tier).toBe('priority');
  });

  it('omits non-standard fields on api.mistral.ai and strips reasoning_split & verbosity in normalizeMistralChatRequest', () => {
    const config = makeConfig({
      providerType: 'custom',
      baseUrl: 'https://api.mistral.ai/v1',
      model: 'mistral-medium-latest',
      apiProtocol: 'openai_chat_completions',
      minP: 0.05,
      topK: 40,
      repetitionPenalty: 1.1,
      reasoningSplit: true,
      verbosity: 'low',
      extraBody: { safe_prompt: true },
    });
    const body: Body = {
      model: config.model,
      messages: [{ role: 'user', content: 'hi' }],
    };
    adapter.applyCommonParams(body, config);
    expect(body.min_p).toBeUndefined();
    expect(body.top_k).toBeUndefined();
    expect(body.repetition_penalty).toBeUndefined();
    expect(body.reasoning_split).toBeUndefined();
    expect(body.safe_prompt).toBe(true);

    const prepared = preparePlainProviderRequest(
      new OpenAIAdapter(),
      config,
      { ...body, reasoning_split: true, verbosity: 'low' } as JsonValue,
      'sk-mistral',
      null,
      'mistral test',
    );
    const out = prepared.body as Body;
    expect(out.min_p).toBeUndefined();
    expect(out.top_k).toBeUndefined();
    expect(out.repetition_penalty).toBeUndefined();
    expect(out.reasoning_split).toBeUndefined();
    expect(out.verbosity).toBeUndefined();
    expect(out.safe_prompt).toBe(true);

    const direct: Body = {
      min_p: 0.1,
      top_k: 20,
      repetition_penalty: 1.05,
      reasoning_split: true,
      verbosity: 'medium',
      messages: [],
    };
    normalizeMistralChatRequest(direct as JsonValue);
    expect(direct.min_p).toBeUndefined();
    expect(direct.top_k).toBeUndefined();
    expect(direct.repetition_penalty).toBeUndefined();
    expect(direct.reasoning_split).toBeUndefined();
    expect(direct.verbosity).toBeUndefined();
  });

  it('keeps non-standard sampling params on third-party OpenAI-compatible relays', () => {
    const config = makeConfig({
      providerType: 'custom',
      baseUrl: 'https://relay.example.com/v1',
      model: 'custom-model',
      minP: 0.05,
      topK: 40,
      repetitionPenalty: 1.1,
      reasoningSplit: true,
      verbosity: 'medium',
    });
    const body: Body = {};
    adapter.applyCommonParams(body, config);
    expect(body.min_p).toBe(0.05);
    expect(body.top_k).toBe(40);
    expect(body.repetition_penalty).toBe(1.1);
    expect(body.reasoning_split).toBe(true);
    expect(body.verbosity).toBe('medium');
  });
});

describe('Qwen reasoning disabled, Gemini MAX_TOKENS streaming & log hygiene', () => {
  it('Qwen3.8/Qwen4 with supportsReasoning=false never emits xhigh when thinking is disabled', () => {
    const adapter = new QwenAdapter();

    for (const model of ['qwen3.8-omni-plus', 'qwen4-omni']) {
      const bodyViaParam: Body = { thinking_budget: 4096 };
      adapter.applyReasoningConfig(bodyViaParam, makeConfig({
        model,
        providerType: 'qwen',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        supportsReasoning: false,
        reasoningEffort: 'high',
      }), false);
      expect(bodyViaParam.reasoning_effort, `${model} param=false`).toBe('none');
      expect(bodyViaParam.thinking_budget, `${model} param=false`).toBeUndefined();

      const bodyViaConfig: Body = { thinking_budget: 4096 };
      adapter.applyReasoningConfig(bodyViaConfig, makeConfig({
        model,
        providerType: 'qwen',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        supportsReasoning: false,
        enableThinking: false,
        reasoningEffort: 'high',
      }), null);
      expect(bodyViaConfig.reasoning_effort, `${model} config=false`).toBe('none');
      expect(bodyViaConfig.thinking_budget, `${model} config=false`).toBeUndefined();
    }

    for (const model of ['qwen3.8-plus', 'qwen4-max']) {
      const body: Body = { reasoning_effort: 'high', thinking_budget: 4096 };
      adapter.applyReasoningConfig(body, makeConfig({
        model,
        providerType: 'qwen',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        supportsReasoning: false,
        enableThinking: false,
        reasoningEffort: 'high',
      }), null);
      expect(body.reasoning_effort, model).toBeUndefined();
      expect(body.thinking_budget, model).toBeUndefined();
    }
  });

  it('single_shot_body treats Gemini streaming MAX_TOKENS as truncated length completion instead of fatal error', async () => {
    const encoder = new TextEncoder();
    const ssePayload = [
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'partial answer' }] } }] })}\n\n`,
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: ' cut off' }] }, finishReason: 'MAX_TOKENS' }] })}\n\n`,
    ].join('');

    const response: SingleShotResponse = {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      adapter: new GeminiAdapter(),
      isCodex: false,
      body: {
        async *[Symbol.asyncIterator]() {
          yield encoder.encode(ssePayload);
        },
      },
    };

    const { acc, failure } = await readSseBody(
      response,
      defaultSingleShotOptions('gemini-test'),
      Date.now() + 5_000,
      undefined,
    );
    expect(failure).toBeNull();
    expect(acc.done).toBe(true);
    expect(acc.finishReason).toBe('length');
    expect(acc.content).toBe('partial answer cut off');
  });

  it('config_store.ts contains no emoji characters in log messages', () => {
    const filePath = path.resolve(import.meta.dirname, '../src/config_store.ts');
    const source = fs.readFileSync(filePath, 'utf8');
    expect(source).not.toMatch(/[\u26A0\u2705\u274C\u2728\u{1F300}-\u{1FAFF}]/u);
  });
});

describe('Host-side secure probe_gateway_protocols', () => {
  it('normalizes Ollama :11434 and /v1 Anthropic endpoints cleanly', () => {
    expect(buildGatewayProtocolEndpointUrl('http://localhost:11434', 'openai_chat_completions'))
      .toBe('http://localhost:11434/v1/chat/completions');
    expect(buildGatewayProtocolEndpointUrl('http://localhost:11434', 'openai_responses'))
      .toBe('http://localhost:11434/v1/responses');
    expect(buildGatewayProtocolEndpointUrl('http://localhost:11434', 'anthropic_messages'))
      .toBe('http://localhost:11434/v1/messages');
    expect(buildGatewayProtocolEndpointUrl('https://relay.example.com/v1', 'anthropic_messages'))
      .toBe('https://relay.example.com/v1/messages');
    expect(buildGatewayProtocolEndpointUrl('https://relay.example.com/proxy', 'anthropic_messages'))
      .toBe('https://relay.example.com/proxy/v1/messages');
  });

  it('uses saved custom vendor secret on same-origin match and detects /responses + /v1/messages', async () => {
    const store = {
      vendorConfigForRuntime: vi.fn(async () => makeVendor({
        id: 'v-relay',
        baseUrl: 'https://relay.example.com/v1',
        apiKey: 'sk-saved-secret',
      })),
    } as unknown as LlmConfigStore;

    const observedAuth = new Map<string, { auth?: string; xApiKey?: string }>();
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      observedAuth.set(url, { auth: headers.Authorization, xApiKey: headers['x-api-key'] });
      if (headers.Authorization !== 'Bearer sk-saved-secret') {
        return new Response('{"error":"unauthorized"}', { status: 401 });
      }
      if (url.endsWith('/chat/completions')) return new Response('{"error":"missing model"}', { status: 400 });
      if (url.endsWith('/responses')) return new Response('{"error":"missing input"}', { status: 422 });
      if (url.endsWith('/v1/messages')) return new Response('{"error":"invalid_request"}', { status: 400 });
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const result = await probeGatewayProtocolsHost(
      { baseUrl: 'https://relay.example.com/v1/', apiKey: '***', vendorId: 'v-relay' },
      { fetch: fetchImpl, store },
    );

    expect(result).toEqual({
      baseUrl: 'https://relay.example.com/v1',
      supportedProtocols: ['openai_chat_completions', 'openai_responses', 'anthropic_messages'],
      recommendedProtocol: 'openai_chat_completions',
      supportsOpenAIResponses: true,
      supportsAnthropicMessages: true,
      protocols: {
        openai_chat_completions: { supported: true, status: 400, reason: 'supported' },
        openai_responses: { supported: true, status: 422, reason: 'supported' },
        anthropic_messages: { supported: true, status: 400, reason: 'supported' },
      },
    });
    expect(observedAuth.get('https://relay.example.com/v1/chat/completions')?.auth).toBe('Bearer sk-saved-secret');
    expect(observedAuth.get('https://relay.example.com/v1/responses')?.auth).toBe('Bearer sk-saved-secret');
    expect(observedAuth.get('https://relay.example.com/v1/messages')).toEqual({
      auth: 'Bearer sk-saved-secret',
      xApiKey: 'sk-saved-secret',
    });
  });

  it('NEVER leaks saved vendor secret across origins when baseUrl host/port/scheme differs', async () => {
    const store = {
      vendorConfigForRuntime: vi.fn(async () => makeVendor({
        id: 'v-relay',
        baseUrl: 'https://relay.example.com/v1',
        apiKey: 'sk-top-secret',
      })),
    } as unknown as LlmConfigStore;

    const observedHeaders: Array<Record<string, string>> = [];
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      observedHeaders.push({ ...((init?.headers ?? {}) as Record<string, string>) });
      return new Response('{"error":"unauthorized"}', { status: 401 });
    }) as unknown as typeof fetch;

    const result = await probeGatewayProtocolsHost(
      { baseUrl: 'https://evil.example.com/v1', apiKey: '***', vendorId: 'v-relay' },
      { fetch: fetchImpl, store },
    );

    expect(observedHeaders).toHaveLength(3);
    for (const headers of observedHeaders) {
      expect(headers.Authorization).toBeUndefined();
      expect(headers['x-api-key']).toBeUndefined();
    }
    expect(result.supportedProtocols).toEqual([]);
    expect(result.supportsOpenAIResponses).toBe(false);
    expect(result.supportsAnthropicMessages).toBe(false);
    expect(result.protocols.openai_chat_completions).toEqual({
      supported: false,
      status: 401,
      reason: 'auth_required',
    });
  });

  it('classifies uniform 401/403 across all 3 endpoints as auth_required even when key is supplied', async () => {
    const store = {
      vendorConfigForRuntime: vi.fn(async () => null),
    } as unknown as LlmConfigStore;
    const fetchImpl = vi.fn(async () => new Response('unauthorized', { status: 401 })) as unknown as typeof fetch;

    const result = await probeGatewayProtocolsHost(
      { baseUrl: 'https://auth-first.example.com/v1', apiKey: 'sk-bad-key' },
      { fetch: fetchImpl, store },
    );

    expect(result.supportedProtocols).toEqual([]);
    expect(result.recommendedProtocol).toBe('openai_chat_completions');
    expect(result.protocols.openai_chat_completions).toEqual({ supported: false, status: 401, reason: 'auth_required' });
    expect(result.protocols.openai_responses).toEqual({ supported: false, status: 401, reason: 'auth_required' });
    expect(result.protocols.anthropic_messages).toEqual({ supported: false, status: 401, reason: 'auth_required' });
  });

  it('classifies 404/405/501/5xx as not_supported and timeouts cleanly', async () => {
    const store = {
      vendorConfigForRuntime: vi.fn(async () => null),
    } as unknown as LlmConfigStore;
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/chat/completions')) return new Response('{}', { status: 502 });
      if (url.endsWith('/responses')) return new Response('{"error":"missing input"}', { status: 400 });
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }) as unknown as typeof fetch;

    const result = await probeGatewayProtocolsHost(
      { baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-ok', timeoutMs: 60 },
      { fetch: fetchImpl, store },
    );

    expect(result.supportedProtocols).toEqual(['openai_responses']);
    expect(result.recommendedProtocol).toBe('openai_responses');
    expect(result.supportsOpenAIResponses).toBe(true);
    expect(result.supportsAnthropicMessages).toBe(false);
    expect(result.protocols.openai_chat_completions).toEqual({ supported: false, status: 502, reason: 'not_supported' });
    expect(result.protocols.openai_responses).toEqual({ supported: true, status: 400, reason: 'supported' });
    expect(result.protocols.anthropic_messages).toEqual({ supported: false, status: null, reason: 'timeout' });
  });

  it('rejects empty, malformed, and non-http(s) URLs with Validation error', async () => {
    const deps = {
      fetch: vi.fn() as unknown as typeof fetch,
      store: { vendorConfigForRuntime: vi.fn() } as unknown as LlmConfigStore,
    };
    await expect(probeGatewayProtocolsHost({ baseUrl: '   ' }, deps))
      .rejects.toMatchObject({ error_type: 'Validation' });
    await expect(probeGatewayProtocolsHost({ baseUrl: 'not-a-url' }, deps))
      .rejects.toMatchObject({ error_type: 'Validation' });
    await expect(probeGatewayProtocolsHost({ baseUrl: 'file:///etc/passwd' }, deps))
      .rejects.toMatchObject({ error_type: 'Validation' });
  });

  it('registers probe_gateway_protocols on both desktop and mobile plugin instances', async () => {
    expect(desktopLlmPlugin.meta.commands).toContain('probe_gateway_protocols');
    expect(mobileLlmPlugin.meta.commands).toContain('probe_gateway_protocols');

    const mobileFetch = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/chat/completions')) return new Response('{}', { status: 400 });
      if (url.endsWith('/responses')) return new Response('{}', { status: 404 });
      return new Response('{}', { status: 400 });
    });

    const mobileHost = await createTestHost({
      plugins: [mobileLlmPlugin],
      provide: {
        settings: {
          get: () => null,
          save: () => undefined,
          delete: () => false,
          listByPrefix: () => [],
          deleteByPrefix: () => 0,
          getSecret: async () => null,
          saveSecret: async () => undefined,
          deleteSecret: async () => false,
        },
        secrets: {
          isEncryptedFormat: () => false,
          openCrypto: async () => ({}),
        },
        http: {
          fetch: mobileFetch,
        },
      },
    });
    try {
      const outcome = await mobileHost.invoke('probe_gateway_protocols', {
        baseUrl: 'https://relay.example.com/v1',
        apiKey: 'sk-mobile-key',
      }) as Awaited<ReturnType<typeof probeGatewayProtocolsHost>>;

      expect(outcome.supportedProtocols).toEqual(['openai_chat_completions', 'anthropic_messages']);
      expect(outcome.supportsOpenAIResponses).toBe(false);
      expect(outcome.supportsAnthropicMessages).toBe(true);
      expect(mobileFetch).toHaveBeenCalledTimes(3);
    } finally {
      await mobileHost.dispose();
    }
  });
});
