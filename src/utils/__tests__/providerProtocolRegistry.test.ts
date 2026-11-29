import { describe, expect, it } from 'vitest';

import {
  buildOpenAiCompatibleModelsUrl,
  deepseekModelSupportsOpenaiResponses,
  doubaoModelSupportsOpenaiResponses,
  getAllowedProtocolsForProviderType,
  getProviderProtocolRecord,
  isOfficialHostForProvider,
  isOfficialMultiProtocolHost,
  mistralModelSupportsOpenaiResponses,
  modelSupportsOpenAiResponsesForProvider,
  PROVIDER_DEFAULT_BASE_URL,
  providerSupportsOpenAiResponses,
  qwenModelSupportsOpenaiResponses,
  resolveOpenAiCompatibleBaseUrl,
  resolvePreferredProtocol,
} from '../providerProtocolRegistry';

describe('providerProtocolRegistry', () => {
  it('marks official OpenAI as responses-first with official_hosts metadata', () => {
    const entry = getProviderProtocolRecord('openai');

    expect(entry?.provider_type).toBe('openai');
    expect(entry?.supports_openai_responses).toBe(true);
    expect(entry?.default_protocol).toBe('openai_responses');
    expect(entry?.official_hosts).toEqual(['api.openai.com']);
    expect(entry?.supports_long_cache_retention).toBe(true);
    expect(entry?.supports_tool_choice_none).toBe(true);
  });

  it('defaults official DeepSeek to Responses and falls back to CC on non-official relays or V3 models', () => {
    expect(getProviderProtocolRecord('deepseek')?.supports_openai_responses).toBe(true);
    expect(getProviderProtocolRecord('deepseek')?.default_protocol).toBe('openai_responses');
    expect(getAllowedProtocolsForProviderType('deepseek')).toContain('openai_responses');
    expect(
      resolvePreferredProtocol({
        providerType: 'deepseek',
        baseUrl: 'https://api.deepseek.com/v1',
        adapter: 'deepseek',
        model: 'deepseek-v4-pro',
      }),
    ).toBe('openai_responses');
    expect(
      resolvePreferredProtocol({
        providerType: 'deepseek',
        baseUrl: 'https://api.deepseek.com/v1',
        adapter: 'deepseek',
        model: 'deepseek-v3.2',
      }),
    ).toBe('openai_chat_completions');
    expect(
      resolvePreferredProtocol({
        providerType: 'deepseek',
        baseUrl: 'https://relay.example.com/v1',
        adapter: 'deepseek',
        model: 'deepseek-v4-pro',
      }),
    ).toBe('openai_chat_completions');
  });

  it('only blocks Responses on providers physically lacking /responses (siliconflow, nvidia)', () => {
    for (const provider of ['nvidia', 'siliconflow']) {
      expect(getAllowedProtocolsForProviderType(provider)).not.toContain('openai_responses');
      expect(getProviderProtocolRecord(provider)?.supports_openai_responses).toBe(false);
      expect(
        providerSupportsOpenAiResponses({
          providerType: provider,
          supportsOpenAIResponses: true,
        }),
        `${provider} must ignore stale supportsOpenAIResponses=true`,
      ).toBe(false);
    }

    for (const provider of ['zhipu', 'moonshot', 'minimax', 'mimo']) {
      const allowed = getAllowedProtocolsForProviderType(provider);
      expect(allowed, provider).toContain('openai_responses');
      expect(allowed, provider).toContain('anthropic_messages');
      expect(allowed, provider).toContain('openai_chat_completions');
      expect(getProviderProtocolRecord(provider)?.supports_openai_responses, provider).toBe(true);
    }
  });

  it('keeps responses selectable for aggregator/local/custom runtimes without changing default_protocol', () => {
    for (const provider of ['openrouter', 'ollama']) {
      expect(getAllowedProtocolsForProviderType(provider)).toContain('openai_responses');
      expect(getProviderProtocolRecord(provider)?.supports_openai_responses).toBe(true);
      expect(getProviderProtocolRecord(provider)?.default_protocol).toBe('openai_chat_completions');
    }
    for (const provider of ['custom', 'general']) {
      const allowed = getAllowedProtocolsForProviderType(provider);
      expect(allowed).toContain('openai_responses');
      expect(allowed).toContain('anthropic_messages');
      expect(allowed).toContain('google_generate_content');
      expect(getProviderProtocolRecord(provider)?.supports_openai_responses).toBe(false);
      expect(getProviderProtocolRecord(provider)?.default_protocol).toBe('openai_chat_completions');
    }
  });

  it('routes Doubao official Ark Seed 1.6+/2.x/ep-* to Responses and older models or proxies to CC', () => {
    expect(getProviderProtocolRecord('doubao')?.default_protocol).toBe('openai_responses');
    expect(
      resolvePreferredProtocol({
        providerType: 'doubao',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        adapter: 'doubao',
        model: 'doubao-seed-2-0-pro-260215',
      }),
    ).toBe('openai_responses');
    expect(
      resolvePreferredProtocol({
        providerType: 'doubao',
        baseUrl: 'https://ark.ap-southeast.bytepluses.com/api/v3',
        adapter: 'doubao',
        model: 'doubao-seed-evolving',
      }),
    ).toBe('openai_responses');
    expect(
      resolvePreferredProtocol({
        providerType: 'doubao',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        adapter: 'doubao',
        model: 'ep-20260601123456-abcde',
      }),
    ).toBe('openai_responses');
    expect(
      resolvePreferredProtocol({
        providerType: 'doubao',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        adapter: 'doubao',
        model: 'doubao-1-5-pro-32k',
      }),
    ).toBe('openai_chat_completions');
    expect(
      resolvePreferredProtocol({
        providerType: 'doubao',
        baseUrl: 'https://relay.example.com/v1',
        adapter: 'doubao',
        model: 'doubao-seed-2-0-pro-260215',
      }),
    ).toBe('openai_chat_completions');
  });

  it('defaults official MiniMax to anthropic_messages and falls back to CC on non-official relays', () => {
    expect(getProviderProtocolRecord('minimax')?.default_protocol).toBe('anthropic_messages');
    expect(
      resolvePreferredProtocol({
        providerType: 'minimax',
        baseUrl: 'https://api.minimaxi.com/v1',
        adapter: 'minimax',
      }),
    ).toBe('anthropic_messages');
    expect(
      resolvePreferredProtocol({
        providerType: 'minimax',
        baseUrl: 'https://api.minimax.io/v1',
        adapter: 'minimax',
      }),
    ).toBe('anthropic_messages');
    expect(
      resolvePreferredProtocol({
        providerType: 'minimax',
        baseUrl: 'https://proxy.example.com/v1',
        adapter: 'minimax',
      }),
    ).toBe('openai_chat_completions');
  });

  it('never lets supportsOpenAIResponses=true invert default_protocol on CC-default providers', () => {
    const ccDefaultProviders: Array<{ providerType: string; baseUrl: string; adapter: string }> = [
      { providerType: 'qwen', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', adapter: 'qwen' },
      { providerType: 'zhipu', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', adapter: 'zhipu' },
      { providerType: 'moonshot', baseUrl: 'https://api.moonshot.cn/v1', adapter: 'moonshot' },
      { providerType: 'mimo', baseUrl: 'https://api.xiaomimimo.com/v1', adapter: 'mimo' },
      { providerType: 'ernie', baseUrl: 'https://qianfan.baidubce.com/v2', adapter: 'ernie' },
      { providerType: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', adapter: 'general' },
      { providerType: 'ollama', baseUrl: 'http://localhost:11434/v1', adapter: 'general' },
      { providerType: 'custom', baseUrl: 'https://proxy.example.com/v1', adapter: 'general' },
    ];

    for (const item of ccDefaultProviders) {
      expect(
        resolvePreferredProtocol({
          ...item,
          supportsOpenAIResponses: true,
        }),
        `${item.providerType} must stay on chat_completions by default`,
      ).toBe('openai_chat_completions');
      expect(
        providerSupportsOpenAiResponses({
          providerType: item.providerType,
          baseUrl: item.baseUrl,
          supportsOpenAIResponses: true,
        }),
        `${item.providerType} still reports Responses as selectable`,
      ).toBe(true);
    }
  });

  it('registers Grok/xAI, ERNIE, and Mistral with affinity headers and Magistral CC routing', () => {
    expect(getProviderProtocolRecord('grok')).toMatchObject({
      default_protocol: 'openai_responses',
      cache_affinity_header: 'x-grok-conv-id',
      supports_long_cache_retention: false,
    });
    expect(getProviderProtocolRecord('xai')).toMatchObject({
      default_protocol: 'openai_responses',
      cache_affinity_header: 'x-grok-conv-id',
    });
    expect(getProviderProtocolRecord('mistral')).toMatchObject({
      default_protocol: 'openai_responses',
      cache_affinity_header: 'x-affinity',
    });
    expect(getProviderProtocolRecord('ernie')?.default_protocol).toBe('openai_chat_completions');

    expect(
      resolvePreferredProtocol({
        providerType: 'mistral',
        baseUrl: 'https://api.mistral.ai/v1',
        model: 'mistral-large-latest',
      }),
    ).toBe('openai_responses');
    expect(
      resolvePreferredProtocol({
        providerType: 'mistral',
        baseUrl: 'https://api.mistral.ai/v1',
        model: 'magistral-medium-latest',
      }),
    ).toBe('openai_chat_completions');
    expect(
      resolvePreferredProtocol({
        providerType: 'mistral',
        baseUrl: 'https://relay.example/api.mistral.ai/v1',
      }),
    ).toBe('openai_chat_completions');
    expect(
      resolvePreferredProtocol({
        providerType: 'grok',
        baseUrl: 'https://proxy.example.com/v1',
      }),
    ).toBe('openai_chat_completions');
  });

  it('gates nativeProtocolForModelAdapter to official === true so openrouter/custom never silently switch away from CC', () => {
    for (const adapter of ['anthropic', 'claude', 'google', 'gemini']) {
      expect(
        resolvePreferredProtocol({
          providerType: 'custom',
          baseUrl: 'https://one-api.example.com/v1',
          adapter,
        }),
        `custom + ${adapter}`,
      ).toBe('openai_chat_completions');
      expect(
        resolvePreferredProtocol({
          providerType: 'general',
          baseUrl: 'https://one-api.example.com/v1',
          adapter,
        }),
        `general + ${adapter}`,
      ).toBe('openai_chat_completions');
      expect(
        resolvePreferredProtocol({
          providerType: 'openrouter',
          baseUrl: 'https://openrouter.ai/api/v1',
          adapter,
          supportsOpenAIResponses: true,
        }),
        `openrouter + ${adapter}`,
      ).toBe('openai_chat_completions');
    }

    // Official OpenCode Go (official === true) still routes by native model adapter on official host
    expect(
      resolvePreferredProtocol({
        providerType: 'opencode_go',
        baseUrl: 'https://opencode.ai/zen/go/v1',
        adapter: 'anthropic',
      }),
    ).toBe('anthropic_messages');
    expect(
      resolvePreferredProtocol({
        providerType: 'opencode_go',
        baseUrl: 'https://opencode.ai/zen/go/v1',
        adapter: 'google',
      }),
    ).toBe('google_generate_content');
  });

  it('only treats exact official_hosts and backend wildcard official hosts as official endpoints', () => {
    expect(isOfficialHostForProvider('openai', 'https://api.openai.com/v1')).toBe(true);
    expect(isOfficialHostForProvider('openai', 'https://myproxy.com/api.openai.com/v1')).toBe(false);
    expect(isOfficialHostForProvider('openai', 'https://api.openai.com.evil.example/v1')).toBe(false);
    expect(isOfficialHostForProvider('doubao', 'https://ark.cn-beijing.volces.com/api/v3')).toBe(true);
    expect(isOfficialHostForProvider('doubao', 'https://ark.cn-guangzhou.volces.com/api/v3')).toBe(true);
    expect(isOfficialHostForProvider('doubao', 'https://ark.ap-southeast.bytepluses.com/api/v3')).toBe(true);
    expect(isOfficialHostForProvider('doubao', 'https://proxy.example.com/v1')).toBe(false);
    expect(isOfficialHostForProvider('qwen', 'https://ws-123.maas.aliyuncs.com/v1')).toBe(true);
    expect(isOfficialHostForProvider('qwen', 'https://api.qianwenaiapi.com/v1')).toBe(true);
    expect(isOfficialHostForProvider('moonshot', 'https://api.kimi.com/coding')).toBe(true);
    expect(isOfficialHostForProvider('mimo', 'https://api.xiaomimimo.com/v1')).toBe(true);
    expect(isOfficialHostForProvider('mimo', 'https://token-plan-eu.xiaomimimo.com/v1')).toBe(true);
    expect(isOfficialHostForProvider('mimo', 'https://xiaomimimo.com.evil.example/v1')).toBe(false);
    expect(isOfficialHostForProvider('zhipu', 'https://api.z.ai/api/paas/v4')).toBe(true);

    expect(
      providerSupportsOpenAiResponses({
        providerType: 'openai',
        baseUrl: '',
        supportsOpenAIResponses: false,
      }),
    ).toBe(true);
    expect(
      providerSupportsOpenAiResponses({
        providerType: 'openai',
        baseUrl: 'https://api.openai.com/v1',
      }),
    ).toBe(true);
    expect(
      providerSupportsOpenAiResponses({
        providerType: 'openai',
        baseUrl: 'https://myproxy.com/api.openai.com/v1',
      }),
    ).toBe(false);
    expect(
      resolvePreferredProtocol({
        providerType: 'openai',
        baseUrl: 'https://myproxy.com/api.openai.com/v1',
        adapter: 'general',
      }),
    ).toBe('openai_chat_completions');
  });

  it('provides model-specific Responses gating helpers aligned with backend', () => {
    expect(deepseekModelSupportsOpenaiResponses('deepseek-v4-flash')).toBe(true);
    expect(deepseekModelSupportsOpenaiResponses('deepseek-v4-pro')).toBe(true);
    expect(deepseekModelSupportsOpenaiResponses('deepseek-v3.2')).toBe(false);

    expect(doubaoModelSupportsOpenaiResponses('doubao-seed-1-6-thinking')).toBe(true);
    expect(doubaoModelSupportsOpenaiResponses('doubao-seed-1-7')).toBe(true);
    expect(doubaoModelSupportsOpenaiResponses('doubao-seed-1-8-251228')).toBe(true);
    expect(doubaoModelSupportsOpenaiResponses('doubao-seed-2-0-pro-260215')).toBe(true);
    expect(doubaoModelSupportsOpenaiResponses('doubao-seed-2-1-turbo-260628')).toBe(true);
    expect(doubaoModelSupportsOpenaiResponses('doubao-seed-evolving')).toBe(true);
    expect(doubaoModelSupportsOpenaiResponses('ep-20260215123456-xyz')).toBe(true);
    expect(doubaoModelSupportsOpenaiResponses('volcengine/ep-1')).toBe(true);
    expect(doubaoModelSupportsOpenaiResponses('doubao-1-5-pro-32k-250715')).toBe(false);
    expect(doubaoModelSupportsOpenaiResponses('doubao-1-5-pro-250615')).toBe(false);
    expect(doubaoModelSupportsOpenaiResponses('doubao-pro-32k-250715')).toBe(false);
    expect(doubaoModelSupportsOpenaiResponses('doubao-lite-4k-250715')).toBe(false);
    expect(doubaoModelSupportsOpenaiResponses('doubao-1-5-pro-32k')).toBe(false);
    expect(doubaoModelSupportsOpenaiResponses('doubao-1-5-lite-250115')).toBe(false);
    expect(doubaoModelSupportsOpenaiResponses('doubao-vision-250715-250101')).toBe(false);
    expect(doubaoModelSupportsOpenaiResponses('doubao-vision-250101-250715')).toBe(true);

    expect(qwenModelSupportsOpenaiResponses('qwen-plus')).toBe(true);
    expect(qwenModelSupportsOpenaiResponses('qwen-max')).toBe(true);
    expect(qwenModelSupportsOpenaiResponses('qwen-turbo')).toBe(true);
    expect(qwenModelSupportsOpenaiResponses('qwen3-max')).toBe(true);
    expect(qwenModelSupportsOpenaiResponses('qwen3-coder')).toBe(true);
    expect(qwenModelSupportsOpenaiResponses('qwen3.5-plus')).toBe(true);
    expect(qwenModelSupportsOpenaiResponses('qwen3.6-flash')).toBe(true);
    expect(qwenModelSupportsOpenaiResponses('qwen3.7-max')).toBe(true);
    expect(qwenModelSupportsOpenaiResponses('qwen4-max')).toBe(true);
    expect(qwenModelSupportsOpenaiResponses('qwen-4-plus')).toBe(true);
    expect(qwenModelSupportsOpenaiResponses('qwen3.5-vl-plus')).toBe(false);
    expect(qwenModelSupportsOpenaiResponses('qwen3.5-tts')).toBe(false);
    expect(qwenModelSupportsOpenaiResponses('qwen3.5-embedding')).toBe(false);
    expect(qwenModelSupportsOpenaiResponses('qwen-audio-turbo')).toBe(false);
    expect(qwenModelSupportsOpenaiResponses('qwen-omni-turbo')).toBe(false);
    expect(qwenModelSupportsOpenaiResponses('qwen3-asr-flash')).toBe(false);
    expect(qwenModelSupportsOpenaiResponses('qwq-32b')).toBe(false);
    expect(qwenModelSupportsOpenaiResponses('qwen2.5-72b-instruct')).toBe(false);

    expect(mistralModelSupportsOpenaiResponses('mistral-large-latest')).toBe(true);
    expect(mistralModelSupportsOpenaiResponses('org-magistral/mistral-large-latest')).toBe(true);
    expect(mistralModelSupportsOpenaiResponses('magistral-medium-latest')).toBe(false);
    expect(mistralModelSupportsOpenaiResponses('mistralai/magistral-small-2506')).toBe(false);

    // baseUrl-scoped model gates match backend applyResponsesModelGates
    expect(modelSupportsOpenAiResponsesForProvider('deepseek', 'deepseek-v3.2', 'https://api.deepseek.com/v1')).toBe(false);
    expect(modelSupportsOpenAiResponsesForProvider('deepseek', 'deepseek-v3.2', 'https://relay.example.com/v1')).toBe(true);
    expect(modelSupportsOpenAiResponsesForProvider('doubao', 'doubao-1-5-pro-32k-250715', 'https://ark.cn-guangzhou.volces.com/api/v3')).toBe(false);
    expect(modelSupportsOpenAiResponsesForProvider('doubao', 'doubao-1-5-pro-32k-250715', 'https://relay.example.com/v1')).toBe(true);
    expect(modelSupportsOpenAiResponsesForProvider('qwen', 'qwen3.5-vl-plus', 'https://dashscope.aliyuncs.com/compatible-mode/v1')).toBe(false);
    expect(modelSupportsOpenAiResponsesForProvider('qwen', 'qwen3.5-vl-plus', 'https://relay.example.com/v1')).toBe(true);
    expect(modelSupportsOpenAiResponsesForProvider('mistral', 'magistral-medium-latest', 'https://api.mistral.ai/v1')).toBe(false);
    expect(modelSupportsOpenAiResponsesForProvider('mistral', 'magistral-medium-latest', 'https://relay.example.com/v1')).toBe(true);
    expect(modelSupportsOpenAiResponsesForProvider('custom', 'deepseek-v3.2', 'https://api.deepseek.com/v1')).toBe(false);
  });

  it('routes official Anthropic/Gemini hosts to native protocols even under a mislabeled providerType', () => {
    for (const providerType of ['custom', 'openai', 'general']) {
      expect(
        resolvePreferredProtocol({
          providerType,
          baseUrl: 'https://api.anthropic.com',
          adapter: 'general',
        }),
      ).toBe('anthropic_messages');
      expect(
        resolvePreferredProtocol({
          providerType,
          baseUrl: 'https://generativelanguage.googleapis.com',
          adapter: 'general',
        }),
      ).toBe('google_generate_content');
    }

    expect(
      resolvePreferredProtocol({
        providerType: 'custom',
        baseUrl: 'https://myproxy.com/api.anthropic.com/v1',
        adapter: 'anthropic',
      }),
    ).toBe('openai_chat_completions');
    expect(
      resolvePreferredProtocol({
        providerType: 'custom',
        baseUrl: 'https://api.anthropic.com.evil.example/v1',
        adapter: 'anthropic',
      }),
    ).toBe('openai_chat_completions');
  });

  it('normalizes official multi-protocol hosts to OpenAI-compatible /models URLs and exposes default URLs', () => {
    expect(PROVIDER_DEFAULT_BASE_URL.minimax).toBe('https://api.minimax.io/anthropic');
    expect(PROVIDER_DEFAULT_BASE_URL.doubao).toBe('https://ark.cn-beijing.volces.com/api/v3');
    expect(PROVIDER_DEFAULT_BASE_URL.zhipu).toBe('https://open.bigmodel.cn/api/paas/v4');
    expect(PROVIDER_DEFAULT_BASE_URL.mimo).toBe('https://api.xiaomimimo.com/v1');

    expect(isOfficialMultiProtocolHost('zhipu', 'https://open.bigmodel.cn/api/paas/v4')).toBe(true);
    expect(isOfficialMultiProtocolHost('minimax', 'https://api.minimax.io/anthropic')).toBe(true);
    expect(isOfficialMultiProtocolHost('moonshot', 'https://api.moonshot.cn/v1')).toBe(true);
    expect(isOfficialMultiProtocolHost('mimo', 'https://token-plan-cn.xiaomimimo.com/v1')).toBe(true);
    expect(isOfficialMultiProtocolHost('minimax', 'https://relay.example.com/anthropic')).toBe(false);
    expect(isOfficialMultiProtocolHost('openai', 'https://api.openai.com/v1')).toBe(false);

    expect(buildOpenAiCompatibleModelsUrl('https://api.minimax.io/anthropic')).toBe('https://api.minimax.io/v1/models');
    expect(buildOpenAiCompatibleModelsUrl('https://api.minimaxi.com/anthropic/v1/messages')).toBe('https://api.minimaxi.com/v1/models');
    expect(buildOpenAiCompatibleModelsUrl('https://api.minimax.chat/anthropic')).toBe('https://api.minimax.chat/v1/models');
    expect(buildOpenAiCompatibleModelsUrl('http://localhost:11434')).toBe('http://localhost:11434/v1/models');
    expect(resolveOpenAiCompatibleBaseUrl('http://localhost:11434')).toBe('http://localhost:11434/v1');
    expect(resolveOpenAiCompatibleBaseUrl('https://api.minimax.chat/anthropic')).toBe('https://api.minimax.chat/v1');
    expect(buildOpenAiCompatibleModelsUrl('https://open.bigmodel.cn/api/anthropic')).toBe('https://open.bigmodel.cn/api/paas/v4/models');
    expect(buildOpenAiCompatibleModelsUrl('https://open.bigmodel.cn/api/v1')).toBe('https://open.bigmodel.cn/api/paas/v4/models');
    expect(buildOpenAiCompatibleModelsUrl('https://open.bigmodel.cn/api/coding/paas/v4')).toBe('https://open.bigmodel.cn/api/paas/v4/models');
    expect(buildOpenAiCompatibleModelsUrl('https://api.z.ai/api/anthropic')).toBe('https://api.z.ai/api/paas/v4/models');
    expect(buildOpenAiCompatibleModelsUrl('https://api.moonshot.cn/anthropic')).toBe('https://api.moonshot.cn/v1/models');
    expect(buildOpenAiCompatibleModelsUrl('https://api.moonshot.ai/anthropic')).toBe('https://api.moonshot.ai/v1/models');
    expect(buildOpenAiCompatibleModelsUrl('https://api.kimi.com/anthropic')).toBe('https://api.kimi.com/v1/models');
    expect(buildOpenAiCompatibleModelsUrl('https://api.kimi.com/coding')).toBe('https://api.kimi.com/coding/v1/models');
    expect(buildOpenAiCompatibleModelsUrl('https://api.xiaomimimo.com/anthropic')).toBe('https://api.xiaomimimo.com/v1/models');
    expect(buildOpenAiCompatibleModelsUrl('https://token-plan-cn.xiaomimimo.com/anthropic')).toBe('https://token-plan-cn.xiaomimimo.com/v1/models');
    expect(buildOpenAiCompatibleModelsUrl('https://proxy.example.com/anthropic')).toBe('https://proxy.example.com/anthropic/models');
  });
});
