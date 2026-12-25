/**
 * Declarative Single Source of Truth (SSOT) for LLM vendor specifications,
 * official host matching rules, OpenAI Responses dialect capabilities, and
 * cross-protocol cache/quirk/transport policies.
 *
 * Strictly zero Node runtime dependencies so both Desktop and Mobile hosts
 * (and `llm-providers/portable.ts`) can import it directly.
 */
import { rustTrim } from '../../../../platform/util/portable.ts';
import { asciiLowercase } from '../json.ts';

export type ResponsesDialect =
  | 'openai'
  | 'codex'
  | 'deepseek'
  | 'xai'
  | 'mistral'
  | 'dashscope'
  | 'ark'
  | 'qianfan'
  | 'zhipu'
  | 'moonshot'
  | 'minimax'
  | 'mimo'
  | 'ollama'
  | 'generic';

export type ProviderVendorId =
  | 'openai'
  | 'openai_codex'
  | 'anthropic'
  | 'google'
  | 'deepseek'
  | 'grok'
  | 'mistral'
  | 'qwen'
  | 'doubao'
  | 'ernie'
  | 'zhipu'
  | 'moonshot'
  | 'minimax'
  | 'mimo'
  | 'openrouter'
  | 'opencode_go'
  | 'ollama'
  | 'siliconflow'
  | 'nvidia';

export type KnownApiProtocol =
  | 'openai_chat_completions'
  | 'openai_responses'
  | 'anthropic_messages'
  | 'google_generate_content';

export type MaxTokensFieldPolicy = 'auto' | 'max_tokens' | 'max_completion_tokens';
export type SamplingParamPolicy = 'non_reasoning_only' | 'always';
export type TransportHeaderPolicy = 'browser_compat' | 'api_client' | 'minimal';
export type ChatCacheControlMode = 'none' | 'qwen_2' | 'anthropic_3';
export type ModelsEndpointStyle = 'protocol_default' | 'openai_official' | 'zhipu_paas_v4';

export type DialectStorePolicy = 'default_false' | 'omit' | 'stateful_caching_toggle';
export type DialectReasoningContentReplayPolicy = 'never' | 'always' | 'model_filtered';
export type DialectThinkingTranslationPolicy = 'none' | 'enabled_and_disabled' | 'disabled_fallback_only';
export type DialectIncludePolicy =
  | 'strip'
  | 'passthrough'
  | 'auto_encrypted_reasoning'
  | 'auto_encrypted_reasoning_unless_disabled';
export type DialectPromptCacheOptionsPolicy = 'none' | 'openai_official' | 'moonshot_k3_passthrough';

export interface HostPrefixSuffixRule {
  readonly prefix: string;
  readonly suffixes: readonly string[];
}

export interface HostMatchRule {
  /** Exact lowercase hostnames (e.g. `api.openai.com`). */
  readonly exact?: readonly string[];
  /** Dot-prefixed domain suffixes matching subdomains (e.g. `.xiaomimimo.com`). */
  readonly suffixes?: readonly string[];
  /** Prefix + suffix rules for regional hostnames (e.g. `ark.*.volces.com`). */
  readonly prefixSuffixes?: readonly HostPrefixSuffixRule[];
  /** Optional URL-level predicate (e.g. Ollama port 11434 or loopback `/v1`). */
  readonly matchUrl?: (url: URL, host: string) => boolean;
}

export interface DialectCapabilities {
  readonly dialect: ResponsesDialect;
  /** Whether the dialect accepts `role: 'developer'`; when false, `'developer'` is normalized to `'system'`. */
  readonly supportsDeveloperRole: boolean;
  /** Whether GPT-5.6+/GPT-6* system instructions move into a leading `developer` input item on official endpoints. */
  readonly supportsPost55DeveloperInstructions: boolean;
  /** Models that accept mid-history `system` messages inline in `input[]` (e.g. DeepSeek Flash). */
  readonly inHistorySystemModels?: readonly string[];
  /** Whether to emit explicit `{ type: 'message', role, content }` on input message items (Mistral). */
  readonly explicitMessageItemType: boolean;
  /** Whether assistant `reasoning_content` is replayed as a `reasoning` input item when structured reasoning items are absent. */
  readonly replayReasoningContent: DialectReasoningContentReplayPolicy;
  readonly shouldReplayReasoningContent?: (model: string) => boolean;
  /** How `store` is serialized on the Responses payload. */
  readonly storePolicy: DialectStorePolicy;
  /** Opt-in stateful caching fields forwarded ONLY when `caching.type === 'enabled'` (Ark). */
  readonly statefulCachingFields?: readonly string[];
  /** Whether `reasoning.summary` (default `'auto'`) is supported; when false, `summary` is stripped. */
  readonly supportsReasoningSummary: boolean;
  /** Models for which a default `{ summary: 'auto' }` reasoning block is injected when reasoning is omitted. */
  readonly autoReasoningModel?: (model: string) => boolean;
  /** How legacy Chat `thinking.type` translates into Responses `reasoning.effort`. */
  readonly thinkingTranslation: DialectThinkingTranslationPolicy;
  /** Policy governing `include` (and automatic `['reasoning.encrypted_content']`). */
  readonly includePolicy: DialectIncludePolicy;
  /** Model predicate for automatic `include: ['reasoning.encrypted_content']`. */
  readonly autoEncryptedReasoningModel?: (model: string) => boolean;
  /** Whether `top_p` is forwarded on Responses requests (DeepSeek). */
  readonly supportsTopP: boolean;
  /** Whether `parallel_tool_calls` is forwarded on Responses requests. */
  readonly supportsParallelToolCalls: boolean;
  /** Model-specific extra top-level fields forwarded verbatim (e.g. DeepSeek Flash `safety_check`, `title`). */
  readonly modelExtraFields?: Readonly<Record<string, readonly string[]>>;
  /** Whether `prompt_cache_key` is permitted on Responses requests. */
  readonly supportsPromptCacheKey: boolean;
  /** Dialect policy for `prompt_cache_options` / `prompt_cache_retention`. */
  readonly promptCacheOptionsPolicy: DialectPromptCacheOptionsPolicy;
  /** Provider-specific reasoning extension fields preserved verbatim on official endpoints (DashScope, Qianfan, Ark). */
  readonly reasoningExtensionFields: readonly string[];
  /** Optional predicate allowing `prompt_cache_breakpoint` on message parts and top-level payload (DashScope whitelisted Qwen). */
  readonly supportsMessagePromptCacheBreakpoint?: (model: string) => boolean;
}

export interface ProtocolUrlRewriteRule {
  /** Provider types permitted when rewriting (empty `providerType` always matches when host matches). */
  readonly providerKeys?: readonly string[];
  /** Optional host matcher narrower than `officialHosts` (e.g. Moonshot excludes `api.kimi.com/coding`). */
  readonly rewriteHosts?: HostMatchRule;
  /** Optional lowercase path prefix guard (e.g. OpenCode Go `/inference/go` or `/zen/go`). */
  readonly pathPrefixes?: readonly string[];
  /** Rewrite a matched official URL for the target normalized protocol; return null to keep unchanged. */
  readonly rewrite: (parsed: URL, lowerPath: string, protocol: string, rawBaseUrl: string) => string | null;
}

export interface ProviderChatCapabilities {
  /** Verified allowlist of Chat Completions endpoints where `stream_options: { include_usage: true }` is safe. */
  readonly supportsStreamIncludeUsage: boolean;
  /** Whether Chat Completions rewrites `role: 'developer'` to `'system'` (Ollama). */
  readonly normalizeDeveloperToSystem?: boolean;
  /** Chat Completions `cache_control` breakpoint strategy for a given model. */
  readonly chatCacheControlMode?: (model: string) => ChatCacheControlMode;
  /** Whether Chat Completions preserves top-level `cache_control` for a given model (OpenRouter Anthropic). */
  readonly preserveTopLevelCacheControl?: (model: string) => boolean;
  /** Whether Chat Completions preserves `prompt_cache_options` for a given model (Moonshot K3+). */
  readonly preservePromptCacheOptions?: (model: string) => boolean;
}

export interface ProviderAnthropicCapabilities {
  /** Whether Anthropic Messages supports 1h (`long`) cache TTL on this host. */
  readonly supportsLongCacheTtl: boolean;
  /** Whether Anthropic Messages attaches `anthropic-beta` headers on this host. */
  readonly supportsBetaHeaders?: boolean;
  /** Whether Anthropic Messages strips block-level `cache_control` (Moonshot). */
  readonly stripBlockCacheControl?: boolean;
}

export interface ProviderPromptCacheSpec {
  /** OpenAI-family protocols that accept `prompt_cache_key` automatically on official endpoints. */
  readonly promptCacheKeyProtocols: readonly ('openai_chat_completions' | 'openai_responses')[];
  /** True when `providerType` alone unlocks `prompt_cache_key` without requiring an official host (Codex OAuth). */
  readonly promptCacheKeyMatchesProviderWithoutHost?: boolean;
  /** Sticky-routing HTTP header for prompt cache affinity, if any. */
  readonly affinityHeader?: string;
  /** Protocols eligible for `tool_choice: 'none'` prefix-preserving cache on HTTPS official endpoints. */
  readonly auditedCacheProtocols?: readonly KnownApiProtocol[];
  /** Optional model filter for `auditedCacheProtocols` (receives lowercased full model and leaf segment). */
  readonly auditedCacheModelFilter?: (lowerModel: string, modelLeaf: string) => boolean;
  /** True when `auditedCacheEndpoint` gates directly on host/protocol/model without an extra tool-choice check. */
  readonly auditedCacheSkipsToolChoiceCheck?: boolean;
}

export interface ProviderQuirkSpec {
  readonly maxTokensField: MaxTokensFieldPolicy;
  readonly legacyMaxTokensField: 'max_tokens' | 'max_completion_tokens';
  readonly preserveExistingMaxTokensOnReasoning: boolean;
  readonly samplingParamPolicy: SamplingParamPolicy;
  readonly stripToolChoiceOnToolResult: boolean;
  readonly useMimoTestPayload?: boolean;
}

export interface ProviderSpec {
  readonly id: ProviderVendorId;
  /** Additional lookup keys accepted by `getProviderSpec` and dialect hint resolution. */
  readonly aliases: readonly string[];
  /** Target OpenAI Responses API dialect for this provider. */
  readonly responsesDialect: ResponsesDialect;
  /** Official host/URL matcher for protocol, cache, and adapter gating. */
  readonly officialHosts: HostMatchRule;
  /** Optional broader host matcher used for Responses dialect detection (e.g. `*.opencode.ai`). */
  readonly dialectHosts?: HostMatchRule;
  /** Optional model-dependent dialect resolver for multi-vendor gateways (e.g. OpenCode Go). */
  readonly gatewayDialectForModel?: (model: string) => ResponsesDialect;
  /** Native wire protocol implied when an official host is matched directly. */
  readonly nativeProtocol?: KnownApiProtocol;
  /** Optional model-level gate restricting which models support `openai_responses` on official endpoints. */
  readonly supportsOpenaiResponsesModel?: (model: string) => boolean;
  /** Optional base URL rewrite rule when switching protocols on official endpoints. */
  readonly protocolUrlRewrite?: ProtocolUrlRewriteRule;
  /** Chat Completions wire capabilities. */
  readonly chat: ProviderChatCapabilities;
  /** Anthropic Messages wire capabilities. */
  readonly anthropic?: ProviderAnthropicCapabilities;
  /** Prompt cache key, affinity header, and audited cache endpoint capabilities. */
  readonly promptCache: ProviderPromptCacheSpec;
  /** Request-level quirk policy consumed by `provider_quirks.ts`. */
  readonly quirks: ProviderQuirkSpec;
  /** Transport HTTP header profile for streaming requests (`model2_transport.ts`). */
  readonly transportHeaderPolicy: TransportHeaderPolicy;
  /** Models listing endpoint resolution style (`vendor_models.ts`). */
  readonly modelsEndpointStyle: ModelsEndpointStyle;
}

// ---------------------------------------------------------------------------
// Portable URL & Model Predicates (Layer-0 leaf helpers)
// ---------------------------------------------------------------------------

/** Portable URL parser compatible with older WebViews and runtimes lacking URL.parse. */
export function safeParseUrl(raw: string): URL | null {
  const trimmed = rustTrim(raw);
  if (trimmed === '') return null;
  try {
    return new URL(trimmed);
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}

/** Extract the final path segment of a model identifier in lowercase. */
export function modelSegment(model: string): string {
  const lower = asciiLowercase(rustTrim(model));
  return lower.split('/').pop() ?? '';
}

/** True for OpenAI GPT-5.6+ and GPT-6+ models (strict u32 version parse). */
export function isGpt56OrNewerModel(model: string): boolean {
  const segment = modelSegment(model);
  if (!segment.startsWith('gpt-')) return false;
  const rest = segment.slice(4);
  const majorDigits = /^\d*/.exec(rest)![0];
  if (majorDigits === '' || majorDigits.length > 10) return false;
  const major = Number(majorDigits);
  if (!Number.isInteger(major) || major > 0xffff_ffff) return false;
  const afterMajor = rest.slice(majorDigits.length);
  if (major > 5) {
    if (afterMajor === '' || afterMajor.startsWith('-') || afterMajor.startsWith('_')) return true;
    return afterMajor.startsWith('.') && /^\d/.test(afterMajor.slice(1));
  }
  if (major !== 5) return false;
  if (!afterMajor.startsWith('.')) return false;
  const minorPart = afterMajor.slice(1);
  const minorDigits = /^\d*/.exec(minorPart)![0];
  if (minorDigits === '' || minorDigits.length > 10) return false;
  const minor = Number(minorDigits);
  if (!Number.isInteger(minor) || minor > 0xffff_ffff) return false;
  const suffix = minorPart.slice(minorDigits.length);
  return minor >= 6 && (
    suffix === '' || suffix.startsWith('-') || suffix.startsWith('_')
    || (suffix.startsWith('.') && /^\d/.test(suffix.slice(1)))
  );
}

export function isGpt5Or6Model(model: string): boolean {
  const seg = modelSegment(model);
  if (seg.includes('-chat')) return false;
  return /^gpt-[56](?:$|[._-])/.test(seg) || /^gpt-[1-9]\d+(?:$|[._-])/.test(seg);
}

export function isOpenAiReasoningModel(model: string): boolean {
  const seg = modelSegment(model);
  return isGpt5Or6Model(model)
    || /^o[134](?:$|[._-])/.test(seg)
    || seg.includes('codex');
}

export function isXaiReasoningModel(model: string): boolean {
  const seg = modelSegment(model);
  if (seg.includes('non-reasoning')) return false;
  return /^grok-4(?:$|[._-])/.test(seg) || /^grok-3-mini(?:$|[._-])/.test(seg);
}

export function isMistralReasoningContentModel(model: string): boolean {
  const seg = modelSegment(model);
  return seg === 'deepseek-v4-1-flash-1017'
    || seg === 'zai-glm-5-3'
    || seg.startsWith('deepseek-')
    || seg.startsWith('zai-glm-');
}

/**
 * True for Qwen models on the explicit prompt-cache whitelist
 * (`qwen3.5+`, `qwen3-5+`, `qwen4`/`qwen-4`/`qwen5+`/`qwen10+`).
 * Excludes QwQ, audio, ASR, TTS, VL, omni, embedding, reranker, CosyVoice, and Wanx models.
 */
export function isQwenCacheWhitelistedModel(model: string): boolean {
  const seg = modelSegment(model);
  if (/(?:^|[-_.])(?:qwq|audio|asr|tts|vl|omni|embed(?:ding)?|rerank(?:er)?|cosyvoice|wanx)(?:$|[-_.0-9])/.test(seg)) {
    return false;
  }
  return /^qwen(?:3[.-](?:[5-9]|[1-9]\d)|-?(?:[4-9]|[1-9]\d))(?:$|[._-])/.test(seg);
}

/** True for Moonshot Kimi K3+ models (`kimi-k3*` / `k3*`, excluding K2.x and `moonshot-v1-*`). */
export function isMoonshotK3OrNewerModel(model: string): boolean {
  const seg = modelSegment(model);
  return /^(?:kimi-)?k(?:[3-9]|[1-9]\d+)(?:$|[._-])/.test(seg);
}

/** DeepSeek official Responses model gate. */
export function deepseekModelSupportsOpenaiResponses(model: string): boolean {
  const normalized = asciiLowercase(rustTrim(model));
  if (normalized === '') return true;
  return (
    normalized.includes('deepseek-v4-flash')
    || normalized.includes('deepseek-flash')
    || normalized.includes('deepseek-v4-pro')
    || normalized === 'deepseek-chat'
    || normalized === 'deepseek-reasoner'
  );
}

/**
 * Volcengine Ark / Doubao Responses model gate:
 * true for Seed 1.6+, 1.8, 2.x, rolling evolving, ep-* endpoints, and date suffix >= 250615;
 * false for legacy doubao-1-5*, doubao-pro*, doubao-lite*, and dates < 250615.
 */
export function doubaoModelSupportsOpenaiResponses(model: string): boolean {
  const seg = modelSegment(model);
  if (seg === '') return true;
  if (/^doubao-(?:1[.-]5|pro|lite)(?:$|[._-])/.test(seg)) return false;
  if (seg.startsWith('ep-')) return true;
  if (/^doubao-seed-(?:1[.-][6-9]|[2-9]|evolving)(?:$|[._-])/.test(seg)) return true;
  const dateMatches = [...seg.matchAll(/(?:^|[-_.])(\d{6})(?=$|[-_.])/g)];
  if (dateMatches.length > 0) {
    const lastDate = Number(dateMatches[dateMatches.length - 1]![1]);
    return lastDate >= 250615;
  }
  return false;
}

/**
 * Alibaba DashScope / Qwen Responses model gate:
 * true for qwen3.5-3.9 / qwen4+ / qwen-plus / qwen-max / qwen-turbo / qwen3-max / qwen3-coder;
 * false for audio, ASR, TTS, QwQ, VL, Omni, embed, rerank, CosyVoice, and Wanx models.
 */
export function qwenModelSupportsOpenaiResponses(model: string): boolean {
  const seg = modelSegment(model);
  if (seg === '') return true;
  if (
    seg.startsWith('qwq')
    || seg.startsWith('cosyvoice')
    || seg.startsWith('wanx')
    || /(?:^|[-_.])(?:qwq|audio|asr|tts|vl|omni|embed(?:ding)?|rerank(?:er)?|cosyvoice|wanx)(?:$|[-_.0-9])/.test(seg)
  ) {
    return false;
  }
  return /^qwen(?:3[.-][5-9]|-?[4-9]|3-max|3-coder|-plus|-max|-turbo)(?:$|[._-])/.test(seg);
}

/** Mistral Responses model gate: route legacy Magistral reasoning models to Chat Completions. */
export function mistralModelSupportsOpenaiResponses(model: string): boolean {
  const seg = modelSegment(model);
  if (seg === '') return true;
  return !seg.startsWith('magistral');
}

// ---------------------------------------------------------------------------
// Declarative Dialect Capabilities Table (14 Responses Dialects)
// ---------------------------------------------------------------------------

const BASE_DIALECT_CAPABILITIES: Omit<DialectCapabilities, 'dialect'> = {
  supportsDeveloperRole: false,
  supportsPost55DeveloperInstructions: false,
  explicitMessageItemType: false,
  replayReasoningContent: 'never',
  storePolicy: 'default_false',
  supportsReasoningSummary: false,
  thinkingTranslation: 'none',
  includePolicy: 'strip',
  supportsTopP: false,
  supportsParallelToolCalls: true,
  supportsPromptCacheKey: false,
  promptCacheOptionsPolicy: 'none',
  reasoningExtensionFields: [],
};

function defineDialect(
  dialect: ResponsesDialect,
  overrides: Partial<Omit<DialectCapabilities, 'dialect'>> = {},
): DialectCapabilities {
  return { ...BASE_DIALECT_CAPABILITIES, ...overrides, dialect };
}

export const DIALECT_CAPABILITIES: Readonly<Record<ResponsesDialect, DialectCapabilities>> = {
  openai: defineDialect('openai', {
    supportsDeveloperRole: true,
    supportsPost55DeveloperInstructions: true,
    supportsReasoningSummary: true,
    autoReasoningModel: isOpenAiReasoningModel,
    includePolicy: 'auto_encrypted_reasoning',
    autoEncryptedReasoningModel: isOpenAiReasoningModel,
    supportsPromptCacheKey: true,
    promptCacheOptionsPolicy: 'openai_official',
  }),
  codex: defineDialect('codex', {
    supportsDeveloperRole: true,
    supportsReasoningSummary: true,
    autoReasoningModel: isOpenAiReasoningModel,
    includePolicy: 'auto_encrypted_reasoning',
    autoEncryptedReasoningModel: isOpenAiReasoningModel,
    supportsPromptCacheKey: true,
  }),
  deepseek: defineDialect('deepseek', {
    inHistorySystemModels: ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'],
    replayReasoningContent: 'always',
    storePolicy: 'omit',
    thinkingTranslation: 'enabled_and_disabled',
    supportsTopP: true,
    supportsParallelToolCalls: false,
    modelExtraFields: { 'deepseek-flash': ['safety_check', 'title'] },
  }),
  xai: defineDialect('xai', {
    includePolicy: 'auto_encrypted_reasoning_unless_disabled',
    autoEncryptedReasoningModel: isXaiReasoningModel,
  }),
  mistral: defineDialect('mistral', {
    explicitMessageItemType: true,
    replayReasoningContent: 'model_filtered',
    shouldReplayReasoningContent: isMistralReasoningContentModel,
    supportsPromptCacheKey: true,
  }),
  dashscope: defineDialect('dashscope', {
    reasoningExtensionFields: ['thinking', 'enable_thinking', 'thinking_budget', 'preserve_thinking'],
    supportsMessagePromptCacheBreakpoint: isQwenCacheWhitelistedModel,
  }),
  ark: defineDialect('ark', {
    storePolicy: 'stateful_caching_toggle',
    statefulCachingFields: ['caching', 'expire_at', 'previous_response_id'],
    reasoningExtensionFields: ['thinking', 'enable_thinking', 'thinking_budget'],
  }),
  qianfan: defineDialect('qianfan', {
    reasoningExtensionFields: ['thinking', 'enable_thinking', 'thinking_budget', 'penalty_score'],
  }),
  zhipu: defineDialect('zhipu', {
    thinkingTranslation: 'disabled_fallback_only',
  }),
  moonshot: defineDialect('moonshot', {
    supportsPromptCacheKey: true,
    promptCacheOptionsPolicy: 'moonshot_k3_passthrough',
  }),
  minimax: defineDialect('minimax', {
    thinkingTranslation: 'disabled_fallback_only',
  }),
  mimo: defineDialect('mimo', {
    thinkingTranslation: 'enabled_and_disabled',
  }),
  ollama: defineDialect('ollama'),
  generic: defineDialect('generic', {
    includePolicy: 'passthrough',
    supportsPromptCacheKey: true,
  }),
};

export function getDialectCapabilities(dialect: ResponsesDialect): DialectCapabilities {
  return DIALECT_CAPABILITIES[dialect];
}

// ---------------------------------------------------------------------------
// Declarative Provider Specifications Table
// ---------------------------------------------------------------------------

export const DEFAULT_PROVIDER_QUIRKS: ProviderQuirkSpec = {
  maxTokensField: 'auto',
  legacyMaxTokensField: 'max_tokens',
  preserveExistingMaxTokensOnReasoning: true,
  samplingParamPolicy: 'non_reasoning_only',
  stripToolChoiceOnToolResult: false,
};

const OPENAI_PROTOCOLS: readonly ('openai_chat_completions' | 'openai_responses')[] = [
  'openai_chat_completions',
  'openai_responses',
];

const NO_PROMPT_CACHE_KEY: readonly ('openai_chat_completions' | 'openai_responses')[] = [];

function standardAnthropicV1Rewrite(parsed: URL, _lowerPath: string, protocol: string): string | null {
  if (protocol === 'anthropic_messages') {
    parsed.pathname = '/anthropic';
    return parsed.href.replace(/\/+$/, '');
  }
  if (protocol === 'openai_chat_completions' || protocol === 'openai_responses') {
    parsed.pathname = '/v1';
    return parsed.href.replace(/\/+$/, '');
  }
  return null;
}

function matchOllamaUrl(url: URL, host: string): boolean {
  return url.port === '11434'
    || ((host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]')
      && (url.pathname === '/v1' || url.pathname.startsWith('/v1/')));
}

export const PROVIDER_SPECS: readonly ProviderSpec[] = [
  {
    id: 'openai',
    aliases: [],
    responsesDialect: 'openai',
    officialHosts: { exact: ['api.openai.com'] },
    chat: { supportsStreamIncludeUsage: true },
    promptCache: {
      promptCacheKeyProtocols: OPENAI_PROTOCOLS,
      auditedCacheProtocols: OPENAI_PROTOCOLS,
      auditedCacheModelFilter: (_lowerModel, modelLeaf) =>
        /^(?:gpt-(?:4o|4\.1|5(?:\.\d+)*|6(?:\.\d+)*)(?:-|$)|o[134](?:-|$))/.test(modelLeaf),
      auditedCacheSkipsToolChoiceCheck: true,
    },
    quirks: DEFAULT_PROVIDER_QUIRKS,
    transportHeaderPolicy: 'browser_compat',
    modelsEndpointStyle: 'protocol_default',
  },
  {
    id: 'openai_codex',
    aliases: ['codex'],
    responsesDialect: 'codex',
    officialHosts: { exact: ['chatgpt.com'] },
    chat: { supportsStreamIncludeUsage: false },
    promptCache: {
      promptCacheKeyProtocols: ['openai_responses'],
      promptCacheKeyMatchesProviderWithoutHost: true,
    },
    quirks: DEFAULT_PROVIDER_QUIRKS,
    transportHeaderPolicy: 'minimal',
    modelsEndpointStyle: 'protocol_default',
  },
  {
    id: 'anthropic',
    aliases: ['claude'],
    responsesDialect: 'generic',
    officialHosts: { exact: ['api.anthropic.com'] },
    nativeProtocol: 'anthropic_messages',
    chat: { supportsStreamIncludeUsage: false },
    anthropic: { supportsLongCacheTtl: true, supportsBetaHeaders: true },
    promptCache: {
      promptCacheKeyProtocols: NO_PROMPT_CACHE_KEY,
      auditedCacheProtocols: ['anthropic_messages'],
      auditedCacheModelFilter: (lowerModel) =>
        /^claude-(?:3[.-]|(?:sonnet|opus|haiku)-[45](?:[.-]|$)|(?:fable|mythos)-)/.test(lowerModel),
      auditedCacheSkipsToolChoiceCheck: true,
    },
    quirks: DEFAULT_PROVIDER_QUIRKS,
    transportHeaderPolicy: 'browser_compat',
    modelsEndpointStyle: 'protocol_default',
  },
  {
    id: 'google',
    aliases: ['gemini'],
    responsesDialect: 'generic',
    officialHosts: { exact: ['generativelanguage.googleapis.com'] },
    nativeProtocol: 'google_generate_content',
    chat: { supportsStreamIncludeUsage: false },
    promptCache: {
      promptCacheKeyProtocols: NO_PROMPT_CACHE_KEY,
      auditedCacheProtocols: ['google_generate_content'],
    },
    quirks: DEFAULT_PROVIDER_QUIRKS,
    transportHeaderPolicy: 'browser_compat',
    modelsEndpointStyle: 'protocol_default',
  },
  {
    id: 'deepseek',
    aliases: [],
    responsesDialect: 'deepseek',
    officialHosts: { exact: ['api.deepseek.com'] },
    supportsOpenaiResponsesModel: deepseekModelSupportsOpenaiResponses,
    chat: { supportsStreamIncludeUsage: false },
    promptCache: {
      promptCacheKeyProtocols: NO_PROMPT_CACHE_KEY,
      auditedCacheProtocols: OPENAI_PROTOCOLS,
    },
    quirks: DEFAULT_PROVIDER_QUIRKS,
    transportHeaderPolicy: 'browser_compat',
    modelsEndpointStyle: 'protocol_default',
  },
  {
    id: 'grok',
    aliases: ['xai'],
    responsesDialect: 'xai',
    officialHosts: { exact: ['api.x.ai'] },
    chat: { supportsStreamIncludeUsage: false },
    promptCache: {
      promptCacheKeyProtocols: NO_PROMPT_CACHE_KEY,
      affinityHeader: 'x-grok-conv-id',
      auditedCacheProtocols: OPENAI_PROTOCOLS,
    },
    quirks: DEFAULT_PROVIDER_QUIRKS,
    transportHeaderPolicy: 'browser_compat',
    modelsEndpointStyle: 'protocol_default',
  },
  {
    id: 'mistral',
    aliases: [],
    responsesDialect: 'mistral',
    officialHosts: { exact: ['api.mistral.ai'] },
    supportsOpenaiResponsesModel: mistralModelSupportsOpenaiResponses,
    chat: { supportsStreamIncludeUsage: false },
    promptCache: {
      promptCacheKeyProtocols: OPENAI_PROTOCOLS,
      affinityHeader: 'x-affinity',
      auditedCacheProtocols: OPENAI_PROTOCOLS,
    },
    quirks: {
      ...DEFAULT_PROVIDER_QUIRKS,
      maxTokensField: 'max_tokens',
      preserveExistingMaxTokensOnReasoning: false,
    },
    transportHeaderPolicy: 'browser_compat',
    modelsEndpointStyle: 'protocol_default',
  },
  {
    id: 'qwen',
    aliases: ['dashscope'],
    responsesDialect: 'dashscope',
    officialHosts: {
      exact: [
        'dashscope.aliyuncs.com',
        'dashscope-intl.aliyuncs.com',
        'dashscope-us.aliyuncs.com',
        'qianwenaiapi.com',
      ],
      suffixes: ['.maas.aliyuncs.com', '.qianwenaiapi.com'],
    },
    supportsOpenaiResponsesModel: qwenModelSupportsOpenaiResponses,
    chat: {
      supportsStreamIncludeUsage: true,
      chatCacheControlMode: (model) => (isQwenCacheWhitelistedModel(model) ? 'qwen_2' : 'none'),
    },
    promptCache: {
      promptCacheKeyProtocols: NO_PROMPT_CACHE_KEY,
      auditedCacheProtocols: OPENAI_PROTOCOLS,
    },
    quirks: {
      ...DEFAULT_PROVIDER_QUIRKS,
      stripToolChoiceOnToolResult: true,
    },
    transportHeaderPolicy: 'browser_compat',
    modelsEndpointStyle: 'protocol_default',
  },
  {
    id: 'doubao',
    aliases: ['ark', 'volcengine'],
    responsesDialect: 'ark',
    officialHosts: {
      prefixSuffixes: [{ prefix: 'ark.', suffixes: ['.volces.com', '.bytepluses.com'] }],
    },
    supportsOpenaiResponsesModel: doubaoModelSupportsOpenaiResponses,
    chat: { supportsStreamIncludeUsage: true },
    promptCache: {
      promptCacheKeyProtocols: NO_PROMPT_CACHE_KEY,
      auditedCacheProtocols: OPENAI_PROTOCOLS,
    },
    quirks: DEFAULT_PROVIDER_QUIRKS,
    transportHeaderPolicy: 'browser_compat',
    modelsEndpointStyle: 'protocol_default',
  },
  {
    id: 'ernie',
    aliases: ['qianfan', 'baidu'],
    responsesDialect: 'qianfan',
    officialHosts: { exact: ['qianfan.baidubce.com'] },
    chat: { supportsStreamIncludeUsage: true },
    promptCache: {
      promptCacheKeyProtocols: NO_PROMPT_CACHE_KEY,
      auditedCacheProtocols: OPENAI_PROTOCOLS,
    },
    quirks: DEFAULT_PROVIDER_QUIRKS,
    transportHeaderPolicy: 'browser_compat',
    modelsEndpointStyle: 'protocol_default',
  },
  {
    id: 'zhipu',
    aliases: ['bigmodel', 'zai'],
    responsesDialect: 'zhipu',
    officialHosts: { exact: ['open.bigmodel.cn', 'api.z.ai'] },
    protocolUrlRewrite: {
      providerKeys: ['zhipu', 'zai'],
      rewrite: (parsed, lowerPath, protocol, rawBaseUrl) => {
        if (protocol === 'openai_responses') {
          parsed.pathname = '/api/v1';
          return parsed.href.replace(/\/+$/, '');
        }
        if (protocol === 'anthropic_messages') {
          parsed.pathname = '/api/anthropic';
          return parsed.href.replace(/\/+$/, '');
        }
        if (protocol === 'openai_chat_completions') {
          if (lowerPath === '/api/coding/paas/v4') return rawBaseUrl.trim().replace(/\/+$/, '');
          parsed.pathname = '/api/paas/v4';
          return parsed.href.replace(/\/+$/, '');
        }
        return null;
      },
    },
    chat: { supportsStreamIncludeUsage: false },
    promptCache: { promptCacheKeyProtocols: NO_PROMPT_CACHE_KEY },
    quirks: DEFAULT_PROVIDER_QUIRKS,
    transportHeaderPolicy: 'browser_compat',
    modelsEndpointStyle: 'zhipu_paas_v4',
  },
  {
    id: 'moonshot',
    aliases: ['kimi'],
    responsesDialect: 'moonshot',
    officialHosts: { exact: ['api.moonshot.cn', 'api.moonshot.ai', 'api.kimi.com'] },
    protocolUrlRewrite: {
      providerKeys: ['moonshot', 'kimi'],
      // Preserve api.kimi.com/coding untouched while rewriting api.moonshot.{cn,ai}.
      rewriteHosts: { exact: ['api.moonshot.cn', 'api.moonshot.ai'] },
      rewrite: standardAnthropicV1Rewrite,
    },
    chat: {
      supportsStreamIncludeUsage: true,
      preservePromptCacheOptions: isMoonshotK3OrNewerModel,
    },
    anthropic: { supportsLongCacheTtl: false, stripBlockCacheControl: true },
    promptCache: {
      promptCacheKeyProtocols: OPENAI_PROTOCOLS,
      auditedCacheProtocols: ['openai_chat_completions', 'openai_responses', 'anthropic_messages'],
    },
    quirks: DEFAULT_PROVIDER_QUIRKS,
    transportHeaderPolicy: 'browser_compat',
    modelsEndpointStyle: 'openai_official',
  },
  {
    id: 'minimax',
    aliases: [],
    responsesDialect: 'minimax',
    officialHosts: { exact: ['api.minimax.io', 'api.minimaxi.com'] },
    protocolUrlRewrite: {
      providerKeys: ['minimax'],
      rewrite: standardAnthropicV1Rewrite,
    },
    chat: { supportsStreamIncludeUsage: true },
    promptCache: { promptCacheKeyProtocols: NO_PROMPT_CACHE_KEY },
    quirks: DEFAULT_PROVIDER_QUIRKS,
    transportHeaderPolicy: 'browser_compat',
    modelsEndpointStyle: 'openai_official',
  },
  {
    id: 'mimo',
    aliases: [],
    responsesDialect: 'mimo',
    officialHosts: {
      exact: ['api.xiaomimimo.com'],
      suffixes: ['.xiaomimimo.com'],
    },
    protocolUrlRewrite: {
      providerKeys: ['mimo'],
      rewrite: standardAnthropicV1Rewrite,
    },
    chat: { supportsStreamIncludeUsage: true },
    promptCache: { promptCacheKeyProtocols: NO_PROMPT_CACHE_KEY },
    quirks: {
      ...DEFAULT_PROVIDER_QUIRKS,
      maxTokensField: 'max_completion_tokens',
      legacyMaxTokensField: 'max_completion_tokens',
      preserveExistingMaxTokensOnReasoning: false,
      samplingParamPolicy: 'always',
      useMimoTestPayload: true,
    },
    transportHeaderPolicy: 'browser_compat',
    modelsEndpointStyle: 'openai_official',
  },
  {
    id: 'openrouter',
    aliases: [],
    responsesDialect: 'generic',
    officialHosts: { exact: ['openrouter.ai'] },
    chat: {
      supportsStreamIncludeUsage: false,
      chatCacheControlMode: (model) => {
        const lower = asciiLowercase(rustTrim(model));
        if (lower.startsWith('anthropic/')) return 'anthropic_3';
        if (lower.startsWith('qwen/') && isQwenCacheWhitelistedModel(model)) return 'qwen_2';
        return 'none';
      },
      preserveTopLevelCacheControl: (model) => asciiLowercase(rustTrim(model)).startsWith('anthropic/'),
    },
    anthropic: { supportsLongCacheTtl: true },
    promptCache: {
      promptCacheKeyProtocols: OPENAI_PROTOCOLS,
      affinityHeader: 'x-session-id',
    },
    quirks: DEFAULT_PROVIDER_QUIRKS,
    transportHeaderPolicy: 'browser_compat',
    modelsEndpointStyle: 'openai_official',
  },
  {
    id: 'opencode_go',
    aliases: ['opencode'],
    responsesDialect: 'generic',
    officialHosts: { exact: ['opencode.ai'] },
    dialectHosts: { exact: ['opencode.ai'], suffixes: ['.opencode.ai'] },
    gatewayDialectForModel: (model) => {
      if (isOpenAiReasoningModel(model) || isGpt56OrNewerModel(model)) return 'openai';
      if (isXaiReasoningModel(model)) return 'xai';
      return 'generic';
    },
    protocolUrlRewrite: {
      pathPrefixes: ['/inference/go', '/zen/go'],
      rewrite: (_parsed, _lowerPath, protocol) => {
        if (protocol === 'anthropic_messages') return 'https://opencode.ai/inference/go/anthropic/v1';
        if (protocol === 'google_generate_content') return 'https://opencode.ai/inference/go/google/v1beta';
        return 'https://opencode.ai/inference/go/openai/v1';
      },
    },
    chat: { supportsStreamIncludeUsage: false },
    promptCache: {
      promptCacheKeyProtocols: ['openai_responses'],
      affinityHeader: 'x-opencode-session',
    },
    quirks: DEFAULT_PROVIDER_QUIRKS,
    transportHeaderPolicy: 'api_client',
    modelsEndpointStyle: 'protocol_default',
  },
  {
    id: 'ollama',
    aliases: [],
    responsesDialect: 'ollama',
    officialHosts: { matchUrl: matchOllamaUrl },
    chat: {
      supportsStreamIncludeUsage: true,
      normalizeDeveloperToSystem: true,
    },
    promptCache: { promptCacheKeyProtocols: NO_PROMPT_CACHE_KEY },
    quirks: DEFAULT_PROVIDER_QUIRKS,
    transportHeaderPolicy: 'browser_compat',
    modelsEndpointStyle: 'protocol_default',
  },
  {
    id: 'siliconflow',
    aliases: [],
    responsesDialect: 'generic',
    officialHosts: { exact: ['api.siliconflow.cn', 'api.siliconflow.com'] },
    chat: { supportsStreamIncludeUsage: false },
    promptCache: { promptCacheKeyProtocols: NO_PROMPT_CACHE_KEY },
    quirks: DEFAULT_PROVIDER_QUIRKS,
    transportHeaderPolicy: 'browser_compat',
    modelsEndpointStyle: 'protocol_default',
  },
  {
    id: 'nvidia',
    aliases: [],
    responsesDialect: 'generic',
    officialHosts: { exact: ['integrate.api.nvidia.com'] },
    chat: { supportsStreamIncludeUsage: false },
    promptCache: { promptCacheKeyProtocols: NO_PROMPT_CACHE_KEY },
    quirks: DEFAULT_PROVIDER_QUIRKS,
    transportHeaderPolicy: 'browser_compat',
    modelsEndpointStyle: 'protocol_default',
  },
];

// ---------------------------------------------------------------------------
// Prebuilt Indexes & Declarative Lookups
// ---------------------------------------------------------------------------

const SPEC_BY_KEY = new Map<string, ProviderSpec>();
const DIALECT_BY_HINT = new Map<string, ResponsesDialect>();

for (const spec of PROVIDER_SPECS) {
  SPEC_BY_KEY.set(spec.id, spec);
  for (const alias of spec.aliases) SPEC_BY_KEY.set(alias, spec);
  if (spec.responsesDialect !== 'generic') {
    DIALECT_BY_HINT.set(spec.id, spec.responsesDialect);
    DIALECT_BY_HINT.set(spec.responsesDialect, spec.responsesDialect);
    for (const alias of spec.aliases) DIALECT_BY_HINT.set(alias, spec.responsesDialect);
  }
}

export function getProviderSpec(idOrAlias: string | null | undefined): ProviderSpec | null {
  if (!idOrAlias) return null;
  const key = asciiLowercase(rustTrim(idOrAlias));
  return key === '' ? null : (SPEC_BY_KEY.get(key) ?? null);
}

export function matchesHostRule(rule: HostMatchRule | undefined, host: string, url?: URL | null): boolean {
  if (!rule) return false;
  const lower = asciiLowercase(rustTrim(host));
  if (lower !== '') {
    if (rule.exact?.includes(lower)) return true;
    if (rule.suffixes?.some(suffix => lower.endsWith(suffix))) return true;
    if (rule.prefixSuffixes?.some(
      ({ prefix, suffixes }) => lower.startsWith(prefix) && suffixes.some(suffix => lower.endsWith(suffix)),
    )) return true;
  }
  if (rule.matchUrl && url) return rule.matchUrl(url, lower);
  return false;
}

export function matchesProviderOfficialHost(
  idOrAlias: string | null | undefined,
  host: string,
  url?: URL | null,
): boolean {
  const spec = getProviderSpec(idOrAlias);
  return spec !== null && matchesHostRule(spec.officialHosts, host, url);
}

export function matchProviderSpecByHost(host: string): ProviderSpec | null {
  const lower = asciiLowercase(rustTrim(host));
  if (lower === '') return null;
  for (const spec of PROVIDER_SPECS) {
    if (matchesHostRule(spec.officialHosts, lower)) return spec;
  }
  return null;
}

export function matchProviderSpecByUrl(url: URL | null): ProviderSpec | null {
  if (!url) return null;
  const host = asciiLowercase(url.hostname);
  for (const spec of PROVIDER_SPECS) {
    if (matchesHostRule(spec.officialHosts, host, url)) return spec;
  }
  return null;
}

export function matchProviderSpecByBaseUrl(baseUrl: string): ProviderSpec | null {
  return matchProviderSpecByUrl(safeParseUrl(baseUrl));
}

/** Detect the target Responses API dialect from endpoint URL, optional model, and optional provider hint. */
export function detectResponsesDialect(
  baseUrl: string,
  model?: string,
  providerHint?: string,
): ResponsesDialect {
  if (providerHint) {
    const mapped = DIALECT_BY_HINT.get(asciiLowercase(rustTrim(providerHint)));
    if (mapped) return mapped;
  }
  const url = safeParseUrl(baseUrl);
  if (!url) return 'generic';
  const host = asciiLowercase(url.hostname);
  for (const spec of PROVIDER_SPECS) {
    const rule = spec.dialectHosts ?? spec.officialHosts;
    if (!matchesHostRule(rule, host, url)) continue;
    if (spec.responsesDialect !== 'generic') return spec.responsesDialect;
    if (spec.gatewayDialectForModel && model) return spec.gatewayDialectForModel(model);
  }
  return 'generic';
}

/** Determine Chat Completions `cache_control` mode from host/provider and model. */
export function resolveChatCacheControlMode(
  host: string,
  model: string,
  providerType?: string | null,
): ChatCacheControlMode {
  const normalizedHost = asciiLowercase(rustTrim(host));
  const spec = normalizedHost !== ''
    ? matchProviderSpecByHost(normalizedHost)
    : getProviderSpec(providerType);
  return spec?.chat.chatCacheControlMode?.(model) ?? 'none';
}

/**
 * Rewrite official vendor base URLs when switching between protocols.
 * Never rewrites third-party relays, custom proxies, or unrecognized hosts.
 */
export function rewriteOfficialBaseUrlForProtocol(
  providerType: string | null | undefined,
  baseUrl: string,
  protocol: string,
): string {
  const parsed = safeParseUrl(baseUrl);
  if (parsed === null) return baseUrl;
  const host = asciiLowercase(parsed.hostname);
  const provider = asciiLowercase(rustTrim(providerType ?? ''));
  const proto = asciiLowercase(rustTrim(protocol));
  const lowerPath = asciiLowercase(parsed.pathname.replace(/\/+$/, ''));

  for (const spec of PROVIDER_SPECS) {
    const rule = spec.protocolUrlRewrite;
    if (!rule) continue;
    if (!matchesHostRule(rule.rewriteHosts ?? spec.officialHosts, host, parsed)) continue;
    if (rule.providerKeys && provider !== '' && !rule.providerKeys.includes(provider)) continue;
    if (rule.pathPrefixes && !rule.pathPrefixes.some(prefix => lowerPath.startsWith(prefix))) continue;
    const rewritten = rule.rewrite(parsed, lowerPath, proto, baseUrl);
    return rewritten ?? baseUrl;
  }
  return baseUrl;
}

/** Check whether a model is supported on `openai_responses` for a given provider spec. */
export function modelSupportsOpenaiResponsesForSpec(spec: ProviderSpec, model: string): boolean {
  return spec.supportsOpenaiResponsesModel ? spec.supportsOpenaiResponsesModel(model) : true;
}

// ---------------------------------------------------------------------------
// Named Official Host Matchers (Single Authoritative Implementation)
// ---------------------------------------------------------------------------

const DASHSCOPE_HOSTS = SPEC_BY_KEY.get('qwen')!.officialHosts;
const ARK_HOSTS = SPEC_BY_KEY.get('doubao')!.officialHosts;
const OPENCODE_DIALECT_HOSTS = SPEC_BY_KEY.get('opencode_go')!.dialectHosts!;
const MOONSHOT_HOSTS = SPEC_BY_KEY.get('moonshot')!.officialHosts;
const MINIMAX_HOSTS = SPEC_BY_KEY.get('minimax')!.officialHosts;
const MIMO_HOSTS = SPEC_BY_KEY.get('mimo')!.officialHosts;
const ANTHROPIC_HOSTS = SPEC_BY_KEY.get('anthropic')!.officialHosts;

/** True for DashScope / Alibaba Model Studio hosts (CN, Intl, US, MaaS workspaces, Qianwen). */
export function isDashScopeHost(host: string): boolean {
  return matchesHostRule(DASHSCOPE_HOSTS, host);
}

/** True for Volcengine Ark / BytePlus hosts. */
export function isArkHost(host: string): boolean {
  return matchesHostRule(ARK_HOSTS, host);
}

/** True for OpenCode Go hosts (`opencode.ai` and subdomains). */
export function isOpenCodeHost(host: string): boolean {
  return matchesHostRule(OPENCODE_DIALECT_HOSTS, host);
}

/** True for Moonshot / Kimi hosts (`api.moonshot.cn`, `api.moonshot.ai`, `api.kimi.com`). */
export function isMoonshotHost(host: string): boolean {
  return matchesHostRule(MOONSHOT_HOSTS, host);
}

/** True for MiniMax hosts (`api.minimax.io`, `api.minimaxi.com`). */
export function isMiniMaxHost(host: string): boolean {
  return matchesHostRule(MINIMAX_HOSTS, host);
}

/** True for Xiaomi MiMo hosts (`api.xiaomimimo.com` and subdomains). */
export function isMimoHost(host: string): boolean {
  return matchesHostRule(MIMO_HOSTS, host);
}

/** True for official Anthropic hosts (`api.anthropic.com`). */
export function isAnthropicHost(host: string): boolean {
  return matchesHostRule(ANTHROPIC_HOSTS, host);
}

/** True for Ollama endpoints (port 11434 on any host, or loopback `/v1` paths). */
export function isOllamaUrl(url: URL): boolean {
  return matchOllamaUrl(url, asciiLowercase(url.hostname));
}
