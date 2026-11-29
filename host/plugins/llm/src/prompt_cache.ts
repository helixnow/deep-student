/** 稳定 prompt_cache_key、粘性请求头与缓存能力策略。 */
import { clampPromptCacheKey, safeParseUrl } from '../../llm-providers/api.ts';
import type { ApiConfig } from '../api.ts';
import {
  baseUrlHost, effectiveApiProtocolForConfig, getProviderProtocolRecord,
  isOfficialArkHost, isOfficialDashScopeHost, isOfficialHostForProvider, isOfficialMoonshotHost,
  normalizeProviderValue, resolvesToOfficialOpenai,
} from './protocol.ts';
import { reasoningScopeHash } from './reasoning_state_scope.ts';

export const FALLBACK_PROMPT_CACHE_KEY = 'deep-student-background';

/** 同一输入永远得到同一 key；空白 session 归入后台键。 */
export function stablePromptCacheKey(sessionId: string | null | undefined): string {
  const trimmed = (sessionId ?? '').trim();
  return trimmed === '' ? FALLBACK_PROMPT_CACHE_KEY : trimmed;
}

/** Clamp/hash any prompt_cache_key deterministically to <= 64 characters. */
export function normalizePromptCacheKey(raw: string): string {
  return clampPromptCacheKey(raw.trim());
}

export interface PromptCacheKeyOptions {
  /** Tri-state override: true = force on, false = force off, undefined/null = auto. */
  enablePromptCacheKey?: boolean | null;
}

function acceptsPromptCacheKeyInternal(
  providerType: string | null | undefined,
  baseUrl: string,
  protocol: string,
  opts?: PromptCacheKeyOptions,
): boolean {
  const normalizedProto = normalizeProviderValue(protocol);
  if (normalizedProto !== 'openai_chat_completions' && normalizedProto !== 'openai_responses') {
    return false;
  }
  if (opts?.enablePromptCacheKey === false) return false;

  const provider = normalizeProviderValue(providerType);
  const host = baseUrlHost(baseUrl);

  if (opts?.enablePromptCacheKey === true) {
    // Explicit user opt-in enables channel affinity on custom/relay endpoints
    // (and any OpenAI-compatible provider unless explicitly disabled).
    return true;
  }

  // Auto allowlist — strictly excludes Ark/Doubao (HTTP 400!), DeepSeek, Zhipu,
  // MiniMax, MiMo, Ernie, Qwen, Grok, SiliconFlow, NVIDIA, Ollama, and unknown relays.
  if (resolvesToOfficialOpenai(providerType, baseUrl)) return true;
  if (provider === 'openai_codex' || host === 'chatgpt.com') {
    return normalizedProto === 'openai_responses';
  }
  if (provider === 'moonshot' || provider === 'kimi' || isOfficialMoonshotHost(host)) {
    return isOfficialHostForProvider('moonshot', baseUrl);
  }
  if (provider === 'mistral' || host === 'api.mistral.ai') {
    return isOfficialHostForProvider('mistral', baseUrl);
  }
  if (provider === 'openrouter' || host === 'openrouter.ai') {
    return host === '' || host === 'openrouter.ai';
  }
  if (provider === 'opencode_go' || host === 'opencode.ai') {
    return normalizedProto === 'openai_responses' && (host === '' || host === 'opencode.ai');
  }
  return false;
}

function isApiConfig(value: ApiConfig | string | null | undefined): value is ApiConfig {
  return typeof value === 'object' && value !== null;
}

/**
 * Strict allowlist determining whether `prompt_cache_key` may be emitted on the wire.
 * Accepts either a full `ApiConfig` or `(providerType, baseUrl, protocol, opts?)`.
 */
export function providerAcceptsPromptCacheKey(config: ApiConfig): boolean;
export function providerAcceptsPromptCacheKey(
  providerType: string | null | undefined,
  baseUrl: string,
  protocol: string,
  opts?: PromptCacheKeyOptions,
): boolean;
export function providerAcceptsPromptCacheKey(
  configOrProvider: ApiConfig | string | null | undefined,
  baseUrl?: string,
  protocol?: string,
  opts?: PromptCacheKeyOptions,
): boolean {
  if (isApiConfig(configOrProvider)) {
    return acceptsPromptCacheKeyInternal(
      configOrProvider.providerType,
      configOrProvider.baseUrl,
      effectiveApiProtocolForConfig(configOrProvider),
      { enablePromptCacheKey: configOrProvider.enablePromptCacheKey ?? null },
    );
  }
  return acceptsPromptCacheKeyInternal(
    configOrProvider,
    baseUrl ?? '',
    protocol ?? 'openai_chat_completions',
    opts,
  );
}

/** Account and session identifiers never travel to upstreams as plaintext (clamped <= 64 chars). */
export function scopedPromptCacheKey(sessionId: string | null | undefined, userOrAccountScope: string): string {
  return clampPromptCacheKey(
    `ds-cache-${reasoningScopeHash(JSON.stringify([userOrAccountScope.trim(), stablePromptCacheKey(sessionId)]))}`,
  );
}

/** Provider-specific sticky-routing HTTP header for prompt cache affinity. */
export function providerCacheAffinityHeader(
  providerType: string | null | undefined,
  baseUrl: string,
  sessionKey: string | null | undefined,
): Record<string, string> | null {
  const trimmed = (sessionKey ?? '').trim();
  if (trimmed === '') return null;
  const normalizedKey = normalizePromptCacheKey(trimmed);
  const provider = normalizeProviderValue(providerType);
  const host = baseUrlHost(baseUrl);

  if (host === 'api.x.ai' || ((provider === 'grok' || provider === 'xai') && isOfficialHostForProvider('grok', baseUrl))) {
    return { 'x-grok-conv-id': normalizedKey };
  }
  if (host === 'api.mistral.ai' || (provider === 'mistral' && isOfficialHostForProvider('mistral', baseUrl))) {
    return { 'x-affinity': normalizedKey };
  }
  if (host === 'openrouter.ai' || (provider === 'openrouter' && (host === '' || host === 'openrouter.ai'))) {
    return { 'x-session-id': normalizedKey };
  }
  if (host === 'opencode.ai' || (provider === 'opencode_go' && (host === '' || host === 'opencode.ai'))) {
    return { 'x-opencode-session': normalizedKey };
  }
  return null;
}

/** Whether the provider supports extended/long cache TTL retention (e.g. OpenAI, Anthropic, Moonshot). */
export function providerSupportsLongCacheRetention(providerType: string | null | undefined): boolean {
  return getProviderProtocolRecord(providerType)?.supports_long_cache_retention === true;
}

/**
 * Whether `tool_choice: 'none'` is safely supported alongside a `tools` array.
 * False for Zhipu, MiniMax, MiMo, SiliconFlow, NVIDIA, custom/general, and unknown relays.
 */
export function providerSupportsToolChoiceNone(config: ApiConfig): boolean;
export function providerSupportsToolChoiceNone(
  providerType: string | null | undefined,
  baseUrl?: string,
): boolean;
export function providerSupportsToolChoiceNone(
  configOrProvider: ApiConfig | string | null | undefined,
  baseUrl?: string,
): boolean {
  const provider = isApiConfig(configOrProvider)
    ? configOrProvider.providerType
    : configOrProvider;
  const url = isApiConfig(configOrProvider) ? configOrProvider.baseUrl : (baseUrl ?? '');
  const host = baseUrlHost(url);

  let effectiveProvider = normalizeProviderValue(provider);
  if (effectiveProvider === '' || effectiveProvider === 'custom' || effectiveProvider === 'general') {
    if (host === 'api.openai.com') effectiveProvider = 'openai';
    else if (host === 'api.anthropic.com') effectiveProvider = 'anthropic';
    else if (host === 'api.deepseek.com') effectiveProvider = 'deepseek';
    else if (host === 'api.x.ai') effectiveProvider = 'grok';
    else if (host === 'api.mistral.ai') effectiveProvider = 'mistral';
    else if (host === 'generativelanguage.googleapis.com') effectiveProvider = 'google';
    else if (host === 'qianfan.baidubce.com') effectiveProvider = 'ernie';
    else if (isOfficialMoonshotHost(host)) effectiveProvider = 'moonshot';
    else if (isOfficialDashScopeHost(host)) effectiveProvider = 'qwen';
    else if (isOfficialArkHost(host)) {
      effectiveProvider = 'doubao';
    } else {
      return false;
    }
  }

  const record = getProviderProtocolRecord(effectiveProvider);
  if (record?.supports_tool_choice_none !== true) return false;
  if (url.trim() !== '' && !isOfficialHostForProvider(effectiveProvider, url)) return false;
  return true;
}

function auditedCacheEndpoint(config: ApiConfig): boolean {
  const url = safeParseUrl(config.baseUrl);
  if (url === null || url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  const protocol = effectiveApiProtocolForConfig(config);
  const model = config.model.trim().toLowerCase();
  const modelLeaf = model.split('/').pop() ?? '';

  if (host === 'api.anthropic.com' && protocol === 'anthropic_messages') {
    return /^claude-(?:3[.-]|(?:sonnet|opus|haiku)-[45](?:[.-]|$)|(?:fable|mythos)-)/.test(model);
  }
  if (host === 'api.openai.com') {
    return ['openai_chat_completions', 'openai_responses'].includes(protocol)
      && /^(?:gpt-(?:4o|4\.1|5(?:\.\d+)*|6(?:\.\d+)*)(?:-|$)|o[134](?:-|$))/.test(modelLeaf);
  }
  if (!providerSupportsToolChoiceNone(config)) return false;
  if (host === 'api.deepseek.com') {
    return ['openai_chat_completions', 'openai_responses'].includes(protocol);
  }
  if (isOfficialDashScopeHost(host)) {
    return ['openai_chat_completions', 'openai_responses'].includes(protocol);
  }
  if (isOfficialMoonshotHost(host)) {
    return ['openai_chat_completions', 'openai_responses', 'anthropic_messages'].includes(protocol);
  }
  if (isOfficialArkHost(host)) {
    return ['openai_chat_completions', 'openai_responses'].includes(protocol);
  }
  if (host === 'api.x.ai' || host === 'api.mistral.ai' || host === 'qianfan.baidubce.com') {
    return ['openai_chat_completions', 'openai_responses'].includes(protocol);
  }
  if (host === 'generativelanguage.googleapis.com') {
    return protocol === 'google_generate_content';
  }
  return false;
}

/** Keep an audited tool prefix stable on the final no-tool round when `tool_choice: 'none'` is supported. */
export function resolveToolChoicePreservingCache<T>(
  config: ApiConfig, tools: readonly T[] | null | undefined, allowToolCalls: boolean,
): { tools?: readonly T[]; tool_choice?: 'auto' | 'none' } {
  if (!tools?.length) return {};
  if (allowToolCalls) return { tools, tool_choice: 'auto' };
  return auditedCacheEndpoint(config) ? { tools, tool_choice: 'none' } : {};
}

export interface ProviderUsageWithCache {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  cacheReadInputTokens: number | null;
  cacheCreationInputTokens: number | null;
  reasoningTokens: number | null;
  cacheHitRate: number | null;
}

/** OpenAI cached tokens are a subset; Anthropic cache reads/writes are additive (without double-counting).
 * Unknown measurements remain null (including the hit-rate denominator). */
export function normalizeProviderUsageWithCache(providerProtocol: string, rawUsage: unknown): ProviderUsageWithCache {
  const object = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const usage = object(rawUsage);
  const number = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
  const normalizedProtocol = normalizeProviderValue(providerProtocol);
  const anthropic = ['anthropic', 'anthropic_messages', 'anthropic-messages'].includes(normalizedProtocol);
  const inputDetails = object(usage.prompt_tokens_details ?? usage.input_tokens_details);
  const outputDetails = object(usage.completion_tokens_details ?? usage.output_tokens_details);
  const cacheCreationDetail = object(usage.cache_creation);
  const eph5m = number(cacheCreationDetail.ephemeral_5m_input_tokens);
  const eph1h = number(cacheCreationDetail.ephemeral_1h_input_tokens);
  const granularCacheCreation = eph5m !== null || eph1h !== null ? (eph5m ?? 0) + (eph1h ?? 0) : null;

  const cacheReadInputTokens = number(
    anthropic
      ? (usage.cache_read_input_tokens ?? usage.cached_tokens)
      : (inputDetails.cached_tokens ?? usage.prompt_cache_hit_tokens ?? usage.cachedContentTokenCount ?? usage.prompt_eval_cached_count ?? usage.cache_read_input_tokens ?? usage.cached_tokens),
  );
  const cacheCreationInputTokens = number(
    usage.cache_creation_input_tokens
    ?? inputDetails.cache_creation_input_tokens
    ?? inputDetails.cache_write_tokens
    ?? inputDetails.cache_creation_tokens
    ?? usage.cache_write_tokens
    ?? usage.cache_creation_tokens
    ?? granularCacheCreation,
  );
  const hasPromptTokens = number(usage.prompt_tokens) !== null;
  const baseInput = number(usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokenCount ?? usage.prompt_eval_count);
  // Avoid double-counting when llm-providers/anthropic.ts already summed prompt_tokens.
  const shouldAddAnthropicCache = anthropic && !hasPromptTokens;
  const inputTokens = baseInput === null ? null : baseInput
    + (shouldAddAnthropicCache ? (cacheReadInputTokens ?? 0) + (cacheCreationInputTokens ?? 0) : 0);
  const outputTokens = number(usage.completion_tokens ?? usage.output_tokens ?? usage.candidatesTokenCount ?? usage.eval_count);
  return {
    inputTokens, outputTokens,
    totalTokens: number(usage.total_tokens ?? usage.totalTokenCount) ?? (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null),
    cacheReadInputTokens, cacheCreationInputTokens,
    reasoningTokens: number(outputDetails.reasoning_tokens ?? usage.reasoning_tokens ?? usage.thoughtsTokenCount),
    cacheHitRate: inputTokens !== null && inputTokens > 0 && cacheReadInputTokens !== null ? cacheReadInputTokens / inputTokens : null,
  };
}
