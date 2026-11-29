import { describe, expect, it } from 'vitest';
import {
  convertApiConfigToProfile,
  convertProfileToApiConfig,
  defaultApiProtocolForProvider,
  getAllowedApiProtocolsForModelAdapter,
  inferProviderTypeFromBaseUrl,
  normalizeApiProtocolForModelAdapter,
  normalizeApiProtocolForProviderType,
} from '../modelConverters';
import type { ApiConfig, ModelProfile, VendorConfig } from '@/types';

const baseVendor: VendorConfig = {
  id: 'vendor-1',
  name: 'DeepSeek',
  providerType: 'deepseek',
  baseUrl: 'https://api.deepseek.com/v1',
  apiKey: '',
};

const baseProfile: ModelProfile = {
  id: 'profile-1',
  vendorId: 'vendor-1',
  label: 'DeepSeek V4 Pro',
  model: 'deepseek-v4-pro',
  providerScope: 'deepseek',
  modelAdapter: 'openai',
  status: 'enabled',
  enabled: true,
  isMultimodal: false,
  isReasoning: true,
  isEmbedding: false,
  isReranker: false,
  supportsTools: true,
  supportsReasoning: true,
  maxOutputTokens: 8192,
  temperature: 0.6,
  reasoningEffort: 'high',
  thinkingEnabled: true,
  includeThoughts: true,
};

describe('settings modelConverters DeepSeek adapter normalization', () => {
  it('inherits the Mistral vendor choice without saving it as a model override', () => {
    const vendor = { ...baseVendor, providerType: 'mistral', baseUrl: 'https://api.mistral.ai/v1',
      apiProtocol: 'openai_chat_completions' as const };
    const model = { ...baseProfile, model: 'zai-glm-5-3', modelAdapter: 'mistral', providerScope: 'mistral' };
    expect(convertProfileToApiConfig(model, vendor).apiProtocol).toBe('openai_chat_completions');
    const draft = { ...convertProfileToApiConfig(model, vendor), apiProtocol: undefined };
    expect(convertApiConfigToProfile(draft, vendor.id).apiProtocol).toBeUndefined();
    expect(convertProfileToApiConfig({ ...model, apiProtocol: 'openai_responses' }, vendor).apiProtocol).toBe('openai_responses');
  });
  it('normalizes legacy official DeepSeek profiles from openai adapter to deepseek', () => {
    const api = convertProfileToApiConfig(baseProfile, baseVendor);

    expect(api.modelAdapter).toBe('deepseek');
    // v4-pro 已被官方 Responses 文档列名，默认协议为 responses
    expect(api.apiProtocol).toBe('openai_responses');
    expect(api.providerScope).toBe('deepseek');
    expect(api.reasoningEffort).toBe('high');
    expect(api.supportsReasoning).toBe(true);
  });

  it('normalizes SiliconFlow-hosted DeepSeek models to the shared DeepSeek adapter', () => {
    const siliconFlowVendor: VendorConfig = {
      ...baseVendor,
      name: 'SiliconFlow',
      providerType: 'siliconflow',
      baseUrl: 'https://api.siliconflow.cn/v1',
    };
    const profile: ModelProfile = {
      ...baseProfile,
      model: 'deepseek-ai/DeepSeek-V3.2',
      providerScope: 'siliconflow',
      modelAdapter: 'general',
      reasoningEffort: undefined,
      thinkingBudget: 8192,
    };

    const api = convertProfileToApiConfig(profile, siliconFlowVendor);

    expect(api.providerType).toBe('siliconflow');
    expect(api.providerScope).toBe('siliconflow');
    expect(api.modelAdapter).toBe('deepseek');
    expect(api.thinkingBudget).toBe(8192);
    expect(api.reasoningEffort).toBeUndefined();
  });

  it('keeps DeepSeek V3 semantics while rejecting an unsupported responses protocol', () => {
    const api: ApiConfig = {
      ...convertProfileToApiConfig({ ...baseProfile, model: 'deepseek-v3.2' }, baseVendor),
      modelAdapter: 'openai',
      apiProtocol: 'openai_responses',
    };

    const profile = convertApiConfigToProfile(api, baseVendor.id);

    expect(profile.modelAdapter).toBe('deepseek');
    expect(profile.apiProtocol).toBe('openai_chat_completions');
    expect(profile.providerScope).toBe('deepseek');
    expect(profile.reasoningEffort).toBe('high');
    expect(profile.supportsReasoning).toBe(true);
  });

  it('inherits explicit vendor api protocol into runtime api config', () => {
    const responsesVendor: VendorConfig = {
      ...baseVendor,
      providerType: 'openai',
      apiProtocol: 'openai_responses',
      baseUrl: 'https://api.openai.com/v1',
    };
    const profile: ModelProfile = {
      ...baseProfile,
      vendorId: responsesVendor.id,
      model: 'gpt-5.2',
      modelAdapter: 'general',
      providerScope: 'openai',
      apiProtocol: undefined,
    };

    const api = convertProfileToApiConfig(profile, responsesVendor);

    expect(api.apiProtocol).toBe('openai_responses');
  });

  it('defaults official OpenAI vendors to responses when protocol is absent', () => {
    const openAiVendor: VendorConfig = {
      ...baseVendor,
      providerType: 'openai',
      apiProtocol: undefined,
      baseUrl: 'https://api.openai.com/v1',
    };
    const profile: ModelProfile = {
      ...baseProfile,
      vendorId: openAiVendor.id,
      model: 'gpt-4o-mini',
      modelAdapter: 'general',
      providerScope: 'openai',
      apiProtocol: undefined,
    };

    const api = convertProfileToApiConfig(profile, openAiVendor);

    expect(api.apiProtocol).toBe('openai_responses');
  });

  it('does not invert third-party custom vendor default protocol when supportsOpenAIResponses is true', () => {
    const proxyVendor: VendorConfig = {
      ...baseVendor,
      id: 'vendor-proxy',
      name: 'ProxyAI',
      providerType: 'custom',
      apiProtocol: undefined,
      supportsOpenAIResponses: true,
      baseUrl: 'https://proxy.example.com/v1',
    };
    const profile: ModelProfile = {
      ...baseProfile,
      vendorId: proxyVendor.id,
      model: 'gpt-4o-mini',
      modelAdapter: 'general',
      providerScope: 'custom',
      apiProtocol: undefined,
    };

    const api = convertProfileToApiConfig(profile, proxyVendor);

    expect(api.apiProtocol).toBe('openai_chat_completions');
    expect(
      getAllowedApiProtocolsForModelAdapter('general', {
        providerType: 'custom',
        baseUrl: 'https://proxy.example.com/v1',
        supportsOpenAIResponses: true,
      }),
    ).toContain('openai_responses');
  });

  it('defaults official openai-compatible configs to responses when protocol is absent', () => {
    const openAiVendor: VendorConfig = {
      ...baseVendor,
      providerType: 'openai',
      apiProtocol: undefined,
      baseUrl: 'https://api.openai.com/v1',
    };
    const profile: ModelProfile = {
      ...baseProfile,
      vendorId: openAiVendor.id,
      model: 'gpt-4o-mini',
      modelAdapter: 'general',
      providerScope: 'openai',
      apiProtocol: undefined,
    };

    const api = convertProfileToApiConfig(profile, openAiVendor);

    expect(api.apiProtocol).toBe('openai_responses');
  });

  it('keeps generic third-party openai-compatible vendors on chat completions by default without responses support', () => {
    const proxyVendor: VendorConfig = {
      ...baseVendor,
      id: 'vendor-generic-proxy',
      name: 'Generic Proxy',
      providerType: 'custom',
      apiProtocol: undefined,
      baseUrl: 'https://proxy.example.com/v1',
    };
    const profile: ModelProfile = {
      ...baseProfile,
      vendorId: proxyVendor.id,
      model: 'gpt-4o-mini',
      modelAdapter: 'general',
      providerScope: 'custom',
      apiProtocol: undefined,
    };

    const api = convertProfileToApiConfig(profile, proxyVendor);

    expect(api.apiProtocol).toBe('openai_chat_completions');
  });

  it('allows per-model responses opt-in on custom/general relays while keeping chat completions as default', () => {
    const relayOptions = {
      providerType: 'custom',
      baseUrl: 'https://proxy.example.com/v1',
      supportsOpenAIResponses: false,
    };

    expect(getAllowedApiProtocolsForModelAdapter('general', relayOptions)).toContain(
      'openai_responses',
    );
    expect(getAllowedApiProtocolsForModelAdapter('general', relayOptions)).toContain(
      'openai_chat_completions',
    );
    expect(
      normalizeApiProtocolForModelAdapter(
        'openai_responses',
        'general',
        relayOptions.providerType,
        relayOptions
      )
    ).toBe('openai_responses');
    expect(
      normalizeApiProtocolForModelAdapter(
        undefined,
        'general',
        relayOptions.providerType,
        relayOptions
      )
    ).toBe('openai_chat_completions');

    // Official CC-only providers (siliconflow / nvidia) remain strictly gated
    for (const providerType of ['siliconflow', 'nvidia']) {
      expect(
        getAllowedApiProtocolsForModelAdapter('general', {
          providerType,
          baseUrl: providerType === 'siliconflow' ? 'https://api.siliconflow.cn/v1' : 'https://integrate.api.nvidia.com/v1',
          supportsOpenAIResponses: true,
        }),
      ).not.toContain('openai_responses');
    }

    // Forwarding enablePromptCacheKey from vendor to ApiConfig
    const cacheVendor: VendorConfig = {
      ...baseVendor,
      id: 'vendor-cache-flag',
      providerType: 'custom',
      baseUrl: 'https://proxy.example.com/v1',
      enablePromptCacheKey: false,
    };
    expect(convertProfileToApiConfig({ ...baseProfile, vendorId: cacheVendor.id }, cacheVendor).enablePromptCacheKey).toBe(false);
  });

  it('makes native adapter protocols provider-aware without breaking Chat Completions defaults', () => {
    expect(
      getAllowedApiProtocolsForModelAdapter('anthropic', {
        providerType: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
      })
    ).toEqual(['anthropic_messages']);
    expect(
      getAllowedApiProtocolsForModelAdapter('google', {
        providerType: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com',
      })
    ).toEqual(['google_generate_content']);

    // Custom gateways unlock native and Responses protocols as opt-in while keeping Chat Completions available
    expect(
      getAllowedApiProtocolsForModelAdapter('anthropic', {
        providerType: 'custom',
        baseUrl: 'https://one-api.example.com/v1',
      })
    ).toEqual(['openai_chat_completions', 'openai_responses', 'anthropic_messages']);
    expect(
      getAllowedApiProtocolsForModelAdapter('google', {
        providerType: 'custom',
        baseUrl: 'https://one-api.example.com/v1',
      })
    ).toEqual(['openai_chat_completions', 'openai_responses', 'google_generate_content']);

    // OpenRouter unlocks Responses and Anthropic Messages for Claude, while Google models use CC/Responses
    expect(
      getAllowedApiProtocolsForModelAdapter('anthropic', {
        providerType: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        supportsOpenAIResponses: true,
      })
    ).toEqual(['openai_chat_completions', 'openai_responses', 'anthropic_messages']);
    expect(
      getAllowedApiProtocolsForModelAdapter('google', {
        providerType: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        supportsOpenAIResponses: true,
      })
    ).toEqual(['openai_chat_completions', 'openai_responses']);
  });

  it('round-trips proxied Claude and Gemini profiles through OpenAI protocols', () => {
    const cases = [
      {
        providerType: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        adapter: 'anthropic' as const,
        model: 'anthropic/claude-sonnet-4.6',
      },
      {
        providerType: 'custom',
        baseUrl: 'https://one-api.example.com/v1',
        adapter: 'google' as const,
        model: 'google/gemini-3.1-pro-preview',
      },
    ];

    for (const item of cases) {
      const vendor: VendorConfig = {
        ...baseVendor,
        id: `vendor-${item.providerType}-${item.adapter}`,
        providerType: item.providerType,
        baseUrl: item.baseUrl,
        apiProtocol: undefined,
      };
      const profile: ModelProfile = {
        ...baseProfile,
        id: `profile-${item.adapter}`,
        vendorId: vendor.id,
        model: item.model,
        providerScope: item.providerType,
        modelAdapter: item.adapter,
        apiProtocol: undefined,
      };

      const api = convertProfileToApiConfig(profile, vendor);
      expect(api.apiProtocol).toBe('openai_chat_completions');
      expect(api.modelAdapter).toBe(item.adapter);

      const roundTripped = convertApiConfigToProfile(api, vendor.id);
      expect(roundTripped.apiProtocol).toBe('openai_chat_completions');
      expect(roundTripped.modelAdapter).toBe(item.adapter);
    }
  });

  it('preserves explicitly supported Responses for proxied native model families', () => {
    for (const adapter of ['anthropic', 'google'] as const) {
      const vendor: VendorConfig = {
        ...baseVendor,
        id: `vendor-responses-${adapter}`,
        providerType: 'custom',
        baseUrl: 'https://sub2api.example.com/v1',
        supportsOpenAIResponses: true,
      };
      const profile: ModelProfile = {
        ...baseProfile,
        vendorId: vendor.id,
        model: adapter === 'anthropic' ? 'claude-sonnet-4-6' : 'gemini-3.1-pro-preview',
        providerScope: 'custom',
        modelAdapter: adapter,
        apiProtocol: 'openai_responses',
      };

      const api = convertProfileToApiConfig(profile, vendor);
      expect(api.apiProtocol).toBe('openai_responses');
      expect(convertApiConfigToProfile(api, vendor.id).apiProtocol).toBe('openai_responses');
    }
  });

  it('round-trips DeepSeek context window metadata through model profile conversion', () => {
    const profileWithContext = {
      ...baseProfile,
      contextWindow: 1_000_000,
    } as ModelProfile & { contextWindow?: number };

    const api = convertProfileToApiConfig(profileWithContext, baseVendor);
    expect(api.contextWindow).toBe(1_000_000);

    const profile = convertApiConfigToProfile(api, baseVendor.id) as ModelProfile & { contextWindow?: number };
    expect(profile.contextWindow).toBe(1_000_000);
  });

  it('defaults official DeepSeek documented models to Responses (2026-08-23 docs: flash/pro/vision-exp)', () => {
    for (const model of [
      'deepseek-flash',
      'deepseek-v4-flash',
      'deepseek-v4-pro',
      'deepseek-v4-flash-vision-exp',
      'deepseek-chat',
      'deepseek-reasoner',
    ]) {
      const profile: ModelProfile = { ...baseProfile, model };

      const api = convertProfileToApiConfig(profile, baseVendor);

      expect(api.apiProtocol, model).toBe('openai_responses');
    }

    // 列名型号显式 responses 也能保留
    for (const model of ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-pro']) {
      const profile: ModelProfile = {
        ...baseProfile,
        model,
        apiProtocol: 'openai_responses',
      };
      const api = convertProfileToApiConfig(profile, baseVendor);
      expect(api.apiProtocol, model).toBe('openai_responses');
    }
  });

  it('keeps official DeepSeek V3.x on chat completions even when responses is requested', () => {
    for (const model of ['deepseek-v3.2', 'deepseek-v3.1']) {
      const profile: ModelProfile = {
        ...baseProfile,
        model,
        apiProtocol: 'openai_responses',
      };

      const api = convertProfileToApiConfig(profile, baseVendor);
      expect(api.apiProtocol, model).toBe('openai_chat_completions');

      const roundTripped = convertApiConfigToProfile(api, baseVendor.id);
      expect(roundTripped.apiProtocol, model).toBe('openai_chat_completions');
    }

    // 协议可选项：flash/pro 解锁 responses，V3.x 不可选
    for (const model of ['deepseek-v4-flash', 'deepseek-v4-pro']) {
      const allowed = getAllowedApiProtocolsForModelAdapter('deepseek', {
        providerType: 'deepseek',
        baseUrl: 'https://api.deepseek.com/v1',
        model,
      });
      expect(allowed, model).toContain('openai_responses');
    }

    const v3Allowed = getAllowedApiProtocolsForModelAdapter('deepseek', {
      providerType: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-v3.2',
    });
    expect(v3Allowed).not.toContain('openai_responses');
    expect(v3Allowed).toContain('openai_chat_completions');

    // 空模型（供应商级上下文）不降级
    const vendorLevel = getAllowedApiProtocolsForModelAdapter('deepseek', {
      providerType: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
    });
    expect(vendorLevel).toContain('openai_responses');
  });
});

describe('settings modelConverters official native-host protocol override', () => {
  const officialHosts = [
    { baseUrl: 'https://api.anthropic.com', native: 'anthropic_messages' as const, adapter: 'anthropic' as const },
    {
      baseUrl: 'https://generativelanguage.googleapis.com',
      native: 'google_generate_content' as const,
      adapter: 'google' as const,
    },
  ];

  it('keeps official Anthropic/Gemini hosts on native protocols despite mislabeled providerType', () => {
    // providerType 误配为 custom/openai 时 allowed 只含 OpenAI 兼容协议，
    // 不得把 resolvePreferredProtocol 选出的官方原生协议钳回 openai_chat_completions。
    for (const { baseUrl, native } of officialHosts) {
      for (const providerType of ['custom', 'openai']) {
        expect(
          defaultApiProtocolForProvider(providerType, { baseUrl }),
          `default ${providerType} + ${baseUrl}`,
        ).toBe(native);
        expect(
          normalizeApiProtocolForProviderType(undefined, providerType, { baseUrl }),
          `normalize ${providerType} + ${baseUrl}`,
        ).toBe(native);
        // 旧版被钳制后持久化的显式 openai_chat_completions 也按官方 host 纠正。
        expect(
          normalizeApiProtocolForProviderType('openai_chat_completions', providerType, { baseUrl }),
          `normalize explicit ${providerType} + ${baseUrl}`,
        ).toBe(native);
      }
    }
  });

  it('exposes only the native protocol option for official hosts under a mislabeled providerType', () => {
    for (const { baseUrl, native, adapter } of officialHosts) {
      expect(getAllowedApiProtocolsForModelAdapter(adapter, { providerType: 'custom', baseUrl })).toEqual([native]);
      expect(
        normalizeApiProtocolForModelAdapter('openai_chat_completions', adapter, 'custom', { baseUrl }),
      ).toBe(native);
    }
  });

  it('round-trips official-host profiles to native protocols despite providerType=custom', () => {
    for (const { baseUrl, native, adapter } of officialHosts) {
      const vendor: VendorConfig = {
        ...baseVendor,
        id: `vendor-official-${adapter}`,
        providerType: 'custom',
        baseUrl,
        apiProtocol: undefined,
      };
      const profile: ModelProfile = {
        ...baseProfile,
        vendorId: vendor.id,
        model: adapter === 'anthropic' ? 'claude-sonnet-4-6' : 'gemini-3.1-pro-preview',
        providerScope: 'custom',
        modelAdapter: adapter,
        apiProtocol: undefined,
      };

      const api = convertProfileToApiConfig(profile, vendor);
      expect(api.apiProtocol, baseUrl).toBe(native);
      expect(convertApiConfigToProfile(api, vendor.id).apiProtocol, baseUrl).toBe(native);
    }
  });

  it('keeps non-official and relay hosts on OpenAI-compatible protocols', () => {
    const relayBaseUrls = [
      'https://proxy.example.com/v1',
      // path 携带官方域名与子域伪造都不得命中官方 host 特例。
      'https://myproxy.com/api.anthropic.com/v1',
      'https://api.anthropic.com.evil.example/v1',
      'https://myproxy.com/generativelanguage.googleapis.com/v1beta',
      'https://generativelanguage.googleapis.com.evil.example/v1beta',
    ];
    for (const baseUrl of relayBaseUrls) {
      expect(defaultApiProtocolForProvider('custom', { baseUrl }), baseUrl).toBe('openai_chat_completions');
      expect(
        normalizeApiProtocolForProviderType('openai_chat_completions', 'custom', { baseUrl }),
        baseUrl,
      ).toBe('openai_chat_completions');
      expect(
        normalizeApiProtocolForModelAdapter(undefined, 'anthropic', 'custom', { baseUrl }),
        `default anthropic on relay ${baseUrl}`,
      ).toBe('openai_chat_completions');
      expect(
        normalizeApiProtocolForModelAdapter(undefined, 'google', 'custom', { baseUrl }),
        `default google on relay ${baseUrl}`,
      ).toBe('openai_chat_completions');
      expect(
        getAllowedApiProtocolsForModelAdapter('anthropic', { providerType: 'custom', baseUrl }),
        baseUrl,
      ).toContain('openai_chat_completions');
      expect(
        getAllowedApiProtocolsForModelAdapter('google', { providerType: 'custom', baseUrl }),
        baseUrl,
      ).toContain('openai_chat_completions');
    }
  });
});

describe('settings modelConverters Qwen provider support', () => {
  it('detects DashScope and Alibaba Cloud Model Studio workspace hosts', () => {
    expect(inferProviderTypeFromBaseUrl('https://dashscope.aliyuncs.com/compatible-mode/v1')).toBe('qwen');
    expect(inferProviderTypeFromBaseUrl('https://dashscope-intl.aliyuncs.com/compatible-mode/v1')).toBe('qwen');
    expect(inferProviderTypeFromBaseUrl('https://workspace-id.maas.aliyuncs.com/v1')).toBe('qwen');
  });
});

describe('settings modelConverters NVIDIA provider support', () => {
  it('detects NVIDIA integrate API hosts as the nvidia provider type', () => {
    expect(inferProviderTypeFromBaseUrl('https://integrate.api.nvidia.com')).toBe('nvidia');
    expect(inferProviderTypeFromBaseUrl('https://integrate.api.nvidia.com/v1')).toBe('nvidia');
  });

  it('keeps NVIDIA-hosted DeepSeek models on the generic OpenAI-compatible adapter', () => {
    const nvidiaVendor: VendorConfig = {
      ...baseVendor,
      id: 'builtin-nvidia',
      name: 'NVIDIA',
      providerType: 'nvidia',
      baseUrl: 'https://integrate.api.nvidia.com/v1',
    };
    const profile: ModelProfile = {
      ...baseProfile,
      vendorId: 'builtin-nvidia',
      label: 'NVIDIA - DeepSeek V4 Flash',
      model: 'deepseek-ai/deepseek-v4-flash',
      providerScope: 'nvidia',
      modelAdapter: 'general',
      reasoningEffort: undefined,
      thinkingBudget: undefined,
      enableThinking: false,
      thinkingEnabled: false,
      includeThoughts: false,
    };

    const api = convertProfileToApiConfig(profile, nvidiaVendor);

    expect(api.providerType).toBe('nvidia');
    expect(api.providerScope).toBe('nvidia');
    expect(api.modelAdapter).toBe('general');
    expect(api.reasoningEffort).toBeUndefined();
    expect(api.thinkingBudget).toBeUndefined();
  });
});

describe('settings modelConverters Xiaomi MiMo provider support', () => {
  it('detects Xiaomi MiMo API hosts as the mimo provider type', () => {
    expect(inferProviderTypeFromBaseUrl('https://api.xiaomimimo.com/v1')).toBe('mimo');
    expect(inferProviderTypeFromBaseUrl('https://token-plan-cn.xiaomimimo.com/v1')).toBe('mimo');
    expect(inferProviderTypeFromBaseUrl('https://token-plan-sgp.xiaomimimo.com/v1')).toBe('mimo');
    expect(inferProviderTypeFromBaseUrl('https://token-plan-ams.xiaomimimo.com/v1')).toBe('mimo');
  });

  it('round-trips MiMo models through the dedicated adapter path', () => {
    const mimoVendor: VendorConfig = {
      ...baseVendor,
      id: 'builtin-mimo',
      name: 'Xiaomi MiMo',
      providerType: 'mimo',
      baseUrl: 'https://api.xiaomimimo.com/v1',
    };
    const profile: ModelProfile = {
      ...baseProfile,
      vendorId: 'builtin-mimo',
      label: 'MiMo V2.5 Pro',
      model: 'mimo-v2.5-pro',
      providerScope: 'mimo',
      modelAdapter: 'mimo' as ModelProfile['modelAdapter'],
      reasoningEffort: undefined,
      thinkingBudget: undefined,
      enableThinking: true,
      thinkingEnabled: true,
      includeThoughts: true,
    };

    const api = convertProfileToApiConfig(profile, mimoVendor);
    expect(api.providerType).toBe('mimo');
    expect(api.providerScope).toBe('mimo');
    expect(api.modelAdapter).toBe('mimo');
    expect(api.enableThinking).toBe(true);

    const roundTripped = convertApiConfigToProfile(api, mimoVendor.id);
    expect(roundTripped.modelAdapter).toBe('mimo');
    expect(roundTripped.providerScope).toBe('mimo');
    expect(roundTripped.includeThoughts).toBe(true);
  });
});

describe('settings modelConverters 2026-11 Responses-first & model gating', () => {
  it('routes official Doubao Seed 2.x to Responses and legacy Doubao 1.5 to CC', () => {
    const arkVendor: VendorConfig = {
      ...baseVendor,
      id: 'builtin-doubao',
      name: 'Doubao',
      providerType: 'doubao',
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    };

    expect(
      convertProfileToApiConfig(
        { ...baseProfile, model: 'doubao-seed-2-0-pro-260215', modelAdapter: 'doubao', providerScope: 'doubao' },
        arkVendor,
      ).apiProtocol,
    ).toBe('openai_responses');

    expect(
      convertProfileToApiConfig(
        { ...baseProfile, model: 'doubao-1-5-pro-32k', modelAdapter: 'doubao', providerScope: 'doubao' },
        arkVendor,
      ).apiProtocol,
    ).toBe('openai_chat_completions');

    expect(
      getAllowedApiProtocolsForModelAdapter('doubao', {
        providerType: 'doubao',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        model: 'doubao-1-5-pro-32k',
      }),
    ).not.toContain('openai_responses');
  });

  it('defaults official MiniMax to anthropic_messages and routes proxy MiniMax to CC', () => {
    const officialMiniMax: VendorConfig = {
      ...baseVendor,
      id: 'builtin-minimax',
      name: 'MiniMax',
      providerType: 'minimax',
      baseUrl: 'https://api.minimaxi.com/v1',
    };
    const profile: ModelProfile = {
      ...baseProfile,
      model: 'MiniMax-M2.7',
      modelAdapter: 'minimax',
      providerScope: 'minimax',
    };

    expect(convertProfileToApiConfig(profile, officialMiniMax).apiProtocol).toBe('anthropic_messages');
    expect(
      convertProfileToApiConfig(profile, { ...officialMiniMax, baseUrl: 'https://relay.example.com/v1' }).apiProtocol,
    ).toBe('openai_chat_completions');
  });

  it('gates Qwen audio/qwq and Mistral Magistral out of Responses', () => {
    expect(
      getAllowedApiProtocolsForModelAdapter('qwen', {
        providerType: 'qwen',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        model: 'qwen3.5-plus',
      }),
    ).toContain('openai_responses');
    expect(
      getAllowedApiProtocolsForModelAdapter('qwen', {
        providerType: 'qwen',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        model: 'qwen-audio-turbo',
      }),
    ).not.toContain('openai_responses');

    const mistralVendor: VendorConfig = {
      ...baseVendor,
      id: 'builtin-mistral',
      name: 'Mistral',
      providerType: 'mistral',
      baseUrl: 'https://api.mistral.ai/v1',
    };
    expect(
      convertProfileToApiConfig(
        { ...baseProfile, model: 'magistral-medium-latest', modelAdapter: 'mistral', providerScope: 'mistral' },
        mistralVendor,
      ).apiProtocol,
    ).toBe('openai_chat_completions');
    expect(
      convertProfileToApiConfig(
        { ...baseProfile, model: 'mistral-large-latest', modelAdapter: 'mistral', providerScope: 'mistral' },
        mistralVendor,
      ).apiProtocol,
    ).toBe('openai_responses');
  });

  it('infers newly added official hosts for Qwen, Zhipu, Doubao, Moonshot, and OpenCode Go', () => {
    expect(inferProviderTypeFromBaseUrl('https://dashscope-us.aliyuncs.com/compatible-mode/v1')).toBe('qwen');
    expect(inferProviderTypeFromBaseUrl('https://qianwenaiapi.com/v1')).toBe('qwen');
    expect(inferProviderTypeFromBaseUrl('https://api.z.ai/api/paas/v4')).toBe('zhipu');
    expect(inferProviderTypeFromBaseUrl('https://ark.ap-southeast.bytepluses.com/api/v3')).toBe('doubao');
    expect(inferProviderTypeFromBaseUrl('https://api.moonshot.ai/v1')).toBe('moonshot');
    expect(inferProviderTypeFromBaseUrl('https://api.kimi.com/coding')).toBe('moonshot');
    expect(inferProviderTypeFromBaseUrl('https://opencode.ai/zen/go/v1')).toBe('opencode_go');
    expect(inferProviderTypeFromBaseUrl('http://localhost:11434')).toBe('ollama');
    expect(inferProviderTypeFromBaseUrl('http://127.0.0.1:11434/v1')).toBe('ollama');
  });

  it('parses URL hostname in inferProviderTypeFromBaseUrl so proxy paths and lookalike hosts stay custom', () => {
    expect(inferProviderTypeFromBaseUrl('https://my-proxy.example.com/api.anthropic.com/v1')).toBeUndefined();
    expect(inferProviderTypeFromBaseUrl('https://api.anthropic.com.evil.example/v1')).toBeUndefined();
    expect(inferProviderTypeFromBaseUrl('https://ollama-gateway.example.com/v1')).toBeUndefined();
    expect(inferProviderTypeFromBaseUrl('https://my-proxy.example.com/api.openai.com/v1')).toBeUndefined();
    expect(inferProviderTypeFromBaseUrl('https://my-proxy.example.com/dashscope.aliyuncs.com/v1')).toBeUndefined();
  });

  it('scopes vendor-specific Responses model gates to official hosts only', () => {
    // Official DeepSeek host gates out deepseek-v3.2
    expect(
      getAllowedApiProtocolsForModelAdapter('deepseek', {
        providerType: 'deepseek',
        baseUrl: 'https://api.deepseek.com/v1',
        supportsOpenAIResponses: true,
        model: 'deepseek-v3.2',
      }),
    ).not.toContain('openai_responses');

    // Third-party relay with supportsOpenAIResponses=true is NOT blocked by official DeepSeek/Doubao/Qwen/Mistral gates
    expect(
      getAllowedApiProtocolsForModelAdapter('deepseek', {
        providerType: 'deepseek',
        baseUrl: 'https://relay.example.com/v1',
        supportsOpenAIResponses: true,
        model: 'deepseek-v3.2',
      }),
    ).toContain('openai_responses');
    expect(
      getAllowedApiProtocolsForModelAdapter('qwen', {
        providerType: 'qwen',
        baseUrl: 'https://relay.example.com/v1',
        supportsOpenAIResponses: true,
        model: 'qwen3.5-vl-plus',
      }),
    ).toContain('openai_responses');
  });
});
