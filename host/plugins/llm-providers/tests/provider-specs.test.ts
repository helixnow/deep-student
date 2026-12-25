import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { checkModulesClosure } from '../../../../scripts/portability/lib/portability.mjs';
import {
  DEFAULT_PROVIDER_QUIRKS,
  DIALECT_CAPABILITIES,
  PROVIDER_SPECS,
  deepseekModelSupportsOpenaiResponses,
  detectResponsesDialect,
  doubaoModelSupportsOpenaiResponses,
  endpointSupportsStreamIncludeUsage,
  getDialectCapabilities,
  getProviderSpec,
  isAnthropicHost,
  isArkHost,
  isDashScopeHost,
  isMimoHost,
  isMiniMaxHost,
  isMoonshotHost,
  isOllamaUrl,
  isOpenCodeHost,
  matchProviderSpecByBaseUrl,
  matchProviderSpecByHost,
  matchesProviderOfficialHost,
  mistralModelSupportsOpenaiResponses,
  modelSupportsOpenaiResponsesForSpec,
  qwenModelSupportsOpenaiResponses,
  resolveChatCacheControlMode,
  rewriteOfficialBaseUrlForProtocol,
  type ResponsesDialect,
} from '../portable.ts';
import * as apiExports from '../api.ts';
import { OpenAIResponsesAdapter } from '../api.ts';
import * as portableExports from '../portable.ts';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

const ALL_DIALECTS: readonly ResponsesDialect[] = [
  'openai',
  'codex',
  'deepseek',
  'xai',
  'mistral',
  'dashscope',
  'ark',
  'qianfan',
  'zhipu',
  'moonshot',
  'minimax',
  'mimo',
  'ollama',
  'generic',
];

describe('declarative ProviderSpec & DialectCapabilities SSOT', () => {
  it('covers all 14 ResponsesDialect capabilities declaratively and consistently', () => {
    expect(Object.keys(DIALECT_CAPABILITIES).sort()).toEqual([...ALL_DIALECTS].sort());
    for (const dialect of ALL_DIALECTS) {
      expect(getDialectCapabilities(dialect).dialect).toBe(dialect);
    }

    // Developer role & reasoning summary are strictly OpenAI/Codex only.
    for (const dialect of ALL_DIALECTS) {
      const caps = getDialectCapabilities(dialect);
      const isOpenAiFamily = dialect === 'openai' || dialect === 'codex';
      expect(caps.supportsDeveloperRole, dialect).toBe(isOpenAiFamily);
      expect(caps.supportsReasoningSummary, dialect).toBe(isOpenAiFamily);
    }

    // Store policies per dialect.
    expect(getDialectCapabilities('deepseek').storePolicy).toBe('omit');
    expect(getDialectCapabilities('ark').storePolicy).toBe('stateful_caching_toggle');
    expect(getDialectCapabilities('ark').statefulCachingFields).toEqual([
      'caching', 'expire_at', 'previous_response_id',
    ]);
    expect(getDialectCapabilities('qianfan').storePolicy).toBe('default_false');
    expect(getDialectCapabilities('openai').storePolicy).toBe('default_false');

    // Thinking translation policies.
    expect(getDialectCapabilities('deepseek').thinkingTranslation).toBe('enabled_and_disabled');
    expect(getDialectCapabilities('mimo').thinkingTranslation).toBe('enabled_and_disabled');
    expect(getDialectCapabilities('zhipu').thinkingTranslation).toBe('disabled_fallback_only');
    expect(getDialectCapabilities('minimax').thinkingTranslation).toBe('disabled_fallback_only');
    expect(getDialectCapabilities('openai').thinkingTranslation).toBe('none');

    // Include policies.
    expect(getDialectCapabilities('openai').includePolicy).toBe('auto_encrypted_reasoning');
    expect(getDialectCapabilities('codex').includePolicy).toBe('auto_encrypted_reasoning');
    expect(getDialectCapabilities('xai').includePolicy).toBe('auto_encrypted_reasoning_unless_disabled');
    expect(getDialectCapabilities('generic').includePolicy).toBe('passthrough');
    for (const stripped of ['deepseek', 'mistral', 'dashscope', 'ark', 'qianfan', 'zhipu', 'moonshot', 'minimax', 'mimo', 'ollama'] as const) {
      expect(getDialectCapabilities(stripped).includePolicy, stripped).toBe('strip');
    }

    // Prompt cache key allowlist in Responses.
    for (const allowed of ['openai', 'codex', 'mistral', 'moonshot', 'generic'] as const) {
      expect(getDialectCapabilities(allowed).supportsPromptCacheKey, allowed).toBe(true);
    }
    for (const blocked of ['deepseek', 'xai', 'dashscope', 'ark', 'qianfan', 'zhipu', 'minimax', 'mimo', 'ollama'] as const) {
      expect(getDialectCapabilities(blocked).supportsPromptCacheKey, blocked).toBe(false);
    }

    // Reasoning extension fields on verified official hosts.
    expect(getDialectCapabilities('dashscope').reasoningExtensionFields).toEqual([
      'thinking', 'enable_thinking', 'thinking_budget', 'preserve_thinking',
    ]);
    expect(getDialectCapabilities('qianfan').reasoningExtensionFields).toEqual([
      'thinking', 'enable_thinking', 'thinking_budget', 'penalty_score',
    ]);
    expect(getDialectCapabilities('ark').reasoningExtensionFields).toEqual([
      'thinking', 'enable_thinking', 'thinking_budget',
    ]);
    expect(getDialectCapabilities('openai').reasoningExtensionFields).toEqual([]);

    // Mistral message typing & DeepSeek specific policies.
    expect(getDialectCapabilities('mistral').explicitMessageItemType).toBe(true);
    expect(getDialectCapabilities('mistral').replayReasoningContent).toBe('model_filtered');
    expect(getDialectCapabilities('deepseek').replayReasoningContent).toBe('always');
    expect(getDialectCapabilities('deepseek').supportsTopP).toBe(true);
    expect(getDialectCapabilities('deepseek').supportsParallelToolCalls).toBe(false);
    expect(getDialectCapabilities('deepseek').modelExtraFields?.['deepseek-flash']).toEqual(['safety_check', 'title']);
  });

  it('matches official hosts and aliases unambiguously and rejects spoofed or relay hosts', () => {
    // Disjointness invariant: every declared exact host resolves back to its owning ProviderSpec.
    for (const spec of PROVIDER_SPECS) {
      expect(getProviderSpec(spec.id)?.id).toBe(spec.id);
      for (const alias of spec.aliases) {
        expect(getProviderSpec(alias)?.id, `${spec.id}:${alias}`).toBe(spec.id);
      }
      for (const host of spec.officialHosts.exact ?? []) {
        expect(matchProviderSpecByHost(host)?.id, host).toBe(spec.id);
        expect(matchesProviderOfficialHost(spec.id, host.toUpperCase()), host).toBe(true);
      }
    }

    // Subdomain & regional host edge cases.
    expect(isDashScopeHost('dashscope.aliyuncs.com')).toBe(true);
    expect(isDashScopeHost('dashscope-intl.aliyuncs.com')).toBe(true);
    expect(isDashScopeHost('dashscope-us.aliyuncs.com')).toBe(true);
    expect(isDashScopeHost('cn-beijing.maas.aliyuncs.com')).toBe(true);
    expect(isDashScopeHost('qianwenaiapi.com')).toBe(true);
    expect(isDashScopeHost('sub.qianwenaiapi.com')).toBe(true);
    expect(isDashScopeHost('not-dashscope.aliyuncs.com')).toBe(false);
    expect(isDashScopeHost('evilqianwenaiapi.com')).toBe(false);

    expect(isArkHost('ark.cn-beijing.volces.com')).toBe(true);
    expect(isArkHost('ark.ap-southeast.bytepluses.com')).toBe(true);
    expect(isArkHost('foo.volces.com')).toBe(false);
    expect(isArkHost('api.bytepluses.com')).toBe(false);
    expect(isArkHost('ark.evil.com')).toBe(false);

    expect(isMimoHost('api.xiaomimimo.com')).toBe(true);
    expect(isMimoHost('token-plan-ams.xiaomimimo.com')).toBe(true);
    expect(isMimoHost('evil-xiaomimimo.com')).toBe(false);

    expect(isMoonshotHost('api.moonshot.cn')).toBe(true);
    expect(isMoonshotHost('api.moonshot.ai')).toBe(true);
    expect(isMoonshotHost('api.kimi.com')).toBe(true);
    expect(isMoonshotHost('moonshot.example.com')).toBe(false);

    expect(isMiniMaxHost('api.minimax.io')).toBe(true);
    expect(isMiniMaxHost('api.minimaxi.com')).toBe(true);
    expect(isMiniMaxHost('proxy.minimax.io')).toBe(false);

    expect(isAnthropicHost('api.anthropic.com')).toBe(true);
    expect(isAnthropicHost('proxy.anthropic.com')).toBe(false);

    // OpenCode Go official exact host vs broader dialect matcher.
    expect(isOpenCodeHost('opencode.ai')).toBe(true);
    expect(isOpenCodeHost('go.opencode.ai')).toBe(true);
    expect(matchesProviderOfficialHost('opencode_go', 'opencode.ai')).toBe(true);
    expect(matchesProviderOfficialHost('opencode_go', 'go.opencode.ai')).toBe(false);

    // Ollama URL matching (port 11434 anywhere, or loopback /v1).
    expect(isOllamaUrl(new URL('http://localhost:11434/v1'))).toBe(true);
    expect(isOllamaUrl(new URL('http://192.168.1.9:11434/api'))).toBe(true);
    expect(isOllamaUrl(new URL('http://[::1]:8080/v1'))).toBe(true);
    expect(isOllamaUrl(new URL('http://127.0.0.1:8080/v1/chat/completions'))).toBe(true);
    expect(isOllamaUrl(new URL('http://192.168.1.9:8080/v1'))).toBe(false);
    expect(matchProviderSpecByBaseUrl('http://localhost:11434/v1')?.id).toBe('ollama');
    expect(matchProviderSpecByHost('localhost')).toBeNull();
  });

  it('resolves Responses dialects from URLs, gateway models, and provider hints', () => {
    expect(detectResponsesDialect('https://opencode.ai/zen/go/v1', 'gpt-6-luna')).toBe('openai');
    expect(detectResponsesDialect('https://opencode.ai/zen/go/v1', 'gpt-6-chat')).toBe('openai');
    expect(detectResponsesDialect('https://opencode.ai/zen/go/v1', 'grok-4.7')).toBe('xai');
    expect(detectResponsesDialect('https://opencode.ai/zen/go/v1', 'claude-sonnet-5')).toBe('generic');
    expect(detectResponsesDialect('https://relay.example.com/v1', 'doubao-seed-2', 'volcengine')).toBe('ark');
    expect(detectResponsesDialect('https://relay.example.com/v1', 'glm-5', 'bigmodel')).toBe('zhipu');
    expect(detectResponsesDialect('https://relay.example.com/v1', 'ernie-5', 'qianfan')).toBe('qianfan');
    expect(detectResponsesDialect('https://relay.example.com/v1', 'kimi-k3', 'kimi')).toBe('moonshot');
    expect(detectResponsesDialect('https://relay.example.com/v1', 'qwen4-max', 'dashscope')).toBe('dashscope');
    expect(detectResponsesDialect('not a url')).toBe('generic');

    // Capability-driven post-5.5 developer instructions on OpenCode Go vs non-OpenAI provider hints.
    const openCodeChat = OpenAIResponsesAdapter.convertToResponsesFormatForEndpoint(
      'gpt-6-chat',
      { messages: [{ role: 'system', content: 'Sys' }, { role: 'user', content: 'Hi' }] },
      'https://opencode.ai/zen/go/v1',
    );
    expect(openCodeChat.instructions).toBeUndefined();
    expect(openCodeChat.input).toEqual([
      { role: 'developer', content: [{ type: 'input_text', text: 'Sys' }] },
      { role: 'user', content: [{ type: 'input_text', text: 'Hi' }] },
    ]);
    expect(openCodeChat.reasoning).toBeUndefined();
    expect(openCodeChat.include).toBeUndefined();

    for (const nonOpenAiHint of ['ollama', 'deepseek'] as const) {
      const hinted = OpenAIResponsesAdapter.convertToResponsesFormatForEndpoint(
        'gpt-6-luna',
        { messages: [{ role: 'system', content: 'Sys' }, { role: 'user', content: 'Hi' }] },
        'https://opencode.ai/zen/go/v1',
        nonOpenAiHint,
      );
      expect(hinted.instructions, nonOpenAiHint).toBe('Sys');
      expect((hinted.input as Array<{ role?: string }>).every(item => item.role !== 'developer'), nonOpenAiHint).toBe(true);
    }

    expect(OpenAIResponsesAdapter.endpointSupportsPromptCacheBreakpoint('https://api.openai.com/v1')).toBe(true);
    expect(OpenAIResponsesAdapter.endpointSupportsPromptCacheBreakpoint('https://relay.example.com/v1')).toBe(false);
  });

  it('enforces Responses model gates, base URL rewrites, stream include_usage, and chat cache modes', () => {
    expect(deepseekModelSupportsOpenaiResponses('deepseek-v4-flash')).toBe(true);
    expect(deepseekModelSupportsOpenaiResponses('deepseek-v3')).toBe(false);
    expect(doubaoModelSupportsOpenaiResponses('doubao-seed-2-0-pro')).toBe(true);
    expect(doubaoModelSupportsOpenaiResponses('doubao-1-5-pro-32k')).toBe(false);
    expect(qwenModelSupportsOpenaiResponses('qwen4-max')).toBe(true);
    expect(qwenModelSupportsOpenaiResponses('qwen-vl-max')).toBe(false);
    expect(mistralModelSupportsOpenaiResponses('mistral-medium-latest')).toBe(true);
    expect(mistralModelSupportsOpenaiResponses('magistral-medium-latest')).toBe(false);
    expect(modelSupportsOpenaiResponsesForSpec(getProviderSpec('openai')!, 'anything')).toBe(true);
    expect(modelSupportsOpenaiResponsesForSpec(getProviderSpec('mistral')!, 'magistral-small')).toBe(false);

    // Base URL protocol rewrites preserve api.kimi.com/coding, zhipu coding endpoint, and 3P relays.
    expect(rewriteOfficialBaseUrlForProtocol('moonshot', 'https://api.kimi.com/coding', 'anthropic_messages'))
      .toBe('https://api.kimi.com/coding');
    expect(rewriteOfficialBaseUrlForProtocol('moonshot', 'https://api.moonshot.cn/v1', 'anthropic_messages'))
      .toBe('https://api.moonshot.cn/anthropic');
    expect(rewriteOfficialBaseUrlForProtocol('zhipu', 'https://open.bigmodel.cn/api/coding/paas/v4', 'openai_chat_completions'))
      .toBe('https://open.bigmodel.cn/api/coding/paas/v4');
    expect(rewriteOfficialBaseUrlForProtocol('zhipu', 'https://open.bigmodel.cn/api/paas/v4', 'openai_responses'))
      .toBe('https://open.bigmodel.cn/api/v1');
    expect(rewriteOfficialBaseUrlForProtocol('mimo', 'https://token-plan-cn.xiaomimimo.com/v1', 'anthropic_messages'))
      .toBe('https://token-plan-cn.xiaomimimo.com/anthropic');
    expect(rewriteOfficialBaseUrlForProtocol('opencode_go', 'https://opencode.ai/zen/go/v1', 'google_generate_content'))
      .toBe('https://opencode.ai/inference/go/google/v1beta');
    expect(rewriteOfficialBaseUrlForProtocol('minimax', 'https://custom-relay.example.com/v1', 'anthropic_messages'))
      .toBe('https://custom-relay.example.com/v1');
    // Mismatched providerType does not rewrite another vendor's official URL.
    expect(rewriteOfficialBaseUrlForProtocol('deepseek', 'https://api.minimax.io/v1', 'anthropic_messages'))
      .toBe('https://api.minimax.io/v1');

    // Chat cache control modes.
    expect(resolveChatCacheControlMode('dashscope.aliyuncs.com', 'qwen3.7-plus')).toBe('qwen_2');
    expect(resolveChatCacheControlMode('dashscope.aliyuncs.com', 'qwen-vl-max')).toBe('none');
    expect(resolveChatCacheControlMode('openrouter.ai', 'anthropic/claude-sonnet-5')).toBe('anthropic_3');
    expect(resolveChatCacheControlMode('openrouter.ai', 'qwen/qwen4-max')).toBe('qwen_2');
    expect(resolveChatCacheControlMode('openrouter.ai', 'google/gemini-3-flash')).toBe('none');
    expect(resolveChatCacheControlMode('', 'qwen4-max', 'qwen')).toBe('qwen_2');
    expect(resolveChatCacheControlMode('relay.example.com', 'qwen4-max', 'qwen')).toBe('none');

    // Stream include_usage allowlist via ProviderSpec.
    expect(endpointSupportsStreamIncludeUsage('https://api.openai.com/v1')).toBe(true);
    expect(endpointSupportsStreamIncludeUsage('https://ark.cn-beijing.volces.com/api/v3')).toBe(true);
    expect(endpointSupportsStreamIncludeUsage('http://localhost:11434/v1')).toBe(true);
    expect(endpointSupportsStreamIncludeUsage('https://open.bigmodel.cn/api/paas/v4')).toBe(false);
    expect(endpointSupportsStreamIncludeUsage('https://api.mistral.ai/v1')).toBe(false);
    expect(endpointSupportsStreamIncludeUsage('https://api.deepseek.com/v1')).toBe(false);

    // Quirk spec defaults & overrides.
    expect(DEFAULT_PROVIDER_QUIRKS.maxTokensField).toBe('auto');
    expect(getProviderSpec('mimo')?.quirks.maxTokensField).toBe('max_completion_tokens');
    expect(getProviderSpec('mistral')?.quirks.maxTokensField).toBe('max_tokens');
    expect(getProviderSpec('qwen')?.quirks.stripToolChoiceOnToolResult).toBe(true);
  });

  it('publishes portable.ts with zero Node dependencies and identical re-exports in api.ts', () => {
    expect(checkModulesClosure(ROOT, ['host/plugins/llm-providers/portable.ts'])).toEqual([]);
    for (const [key, value] of Object.entries(portableExports)) {
      expect((apiExports as Record<string, unknown>)[key], `api.ts missing portable export ${key}`).toBe(value);
    }
  });
});
