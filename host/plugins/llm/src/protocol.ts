/**
 * 供应商协议选择与归一化（移植 `dstu-llm/src/llm_manager/mod.rs` 3768–4175、
 * 4094–4175 与 `resources/registries/provider-protocol-registry.json`）。
 *
 * Rust 侧注册表缺失或解析失败时整体回退为空表（所有查询按"未登记"处理）；
 * 这里的数据模块编译期就固定，行为与解析成功一致。
 */
import { safeParseUrl } from '../../llm-providers/api.ts';
import { PROVIDER_PROTOCOL_REGISTRY_DOCUMENT } from './data/provider_protocol_registry.ts';
import type { ModelProfile, VendorConfig } from '../api.ts';

export const AUTH_MODE_NONE = 'none';
export const AUTH_MODE_OPENAI_CODEX_OAUTH = 'openai_codex_oauth';

export interface ProviderProtocolRecord {
  provider_type: string;
  allowed_protocols: readonly string[];
  default_protocol: string;
  official?: boolean;
  supports_openai_responses?: boolean;
  official_hosts?: readonly string[];
  supports_long_cache_retention?: boolean;
  cache_affinity_header?: string;
  supports_tool_choice_none?: boolean;
}

type Document = {
  providers: ProviderProtocolRecord[];
};

const REGISTRY: readonly ProviderProtocolRecord[] = (
  PROVIDER_PROTOCOL_REGISTRY_DOCUMENT as unknown as Document
).providers;

export function normalizeProviderValue(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

export function normalizeBaseUrlForRegistry(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '').toLowerCase();
}

export function getProviderProtocolRecord(providerType: string | null | undefined): ProviderProtocolRecord | null {
  const normalized = normalizeProviderValue(providerType);
  if (normalized === '') return null;
  return REGISTRY.find((record) => record.provider_type === normalized) ?? null;
}

export function providerAllowedProtocols(providerType: string | null | undefined): string[] {
  const record = getProviderProtocolRecord(providerType);
  if (record && record.allowed_protocols.length > 0) return [...record.allowed_protocols];
  return ['openai_chat_completions', 'openai_responses'];
}

/** 提取 base_url 的 host（去 scheme/path/query/port）。 */
export function baseUrlHost(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (trimmed === '' || /\s/.test(trimmed)) return '';
  if (!trimmed.includes('://')) {
    const parsed = safeParseUrl(`https://${trimmed}`);
    return parsed !== null ? parsed.hostname.toLowerCase() : '';
  }
  const parsed = safeParseUrl(trimmed);
  return parsed !== null ? parsed.hostname.toLowerCase() : '';
}

function modelLeafSegment(model: string): string {
  const normalized = model.trim().toLowerCase();
  return normalized.split('/').pop() ?? '';
}

export function isOfficialArkHost(host: string): boolean {
  return host.startsWith('ark.') && (host.endsWith('.volces.com') || host.endsWith('.bytepluses.com'));
}

export function isOfficialDashScopeHost(host: string): boolean {
  return host === 'dashscope.aliyuncs.com'
    || host === 'dashscope-intl.aliyuncs.com'
    || host === 'dashscope-us.aliyuncs.com'
    || host.endsWith('.maas.aliyuncs.com')
    || host === 'qianwenaiapi.com'
    || host.endsWith('.qianwenaiapi.com');
}

export function isOfficialMimoHost(host: string): boolean {
  return host === 'api.xiaomimimo.com' || host.endsWith('.xiaomimimo.com');
}

export function isOfficialMoonshotHost(host: string): boolean {
  return host === 'api.moonshot.cn' || host === 'api.moonshot.ai' || host === 'api.kimi.com';
}

/** Whether `baseUrl` points at an official host registered for `providerType`. */
export function isOfficialHostForProvider(
  providerType: string | null | undefined,
  baseUrl: string,
): boolean {
  const normalizedProvider = normalizeProviderValue(providerType);
  const record = getProviderProtocolRecord(normalizedProvider);
  const normalizedBaseUrl = normalizeBaseUrlForRegistry(baseUrl);
  if (normalizedBaseUrl === '') {
    return record?.official === true || (record?.official_hosts?.length ?? 0) > 0;
  }
  const host = baseUrlHost(baseUrl);
  if (host === '') return false;
  if (record?.official_hosts?.includes(host)) return true;
  if (normalizedProvider === 'doubao' && isOfficialArkHost(host)) return true;
  if (normalizedProvider === 'qwen' && isOfficialDashScopeHost(host)) return true;
  if (normalizedProvider === 'mimo' && isOfficialMimoHost(host)) return true;
  if (normalizedProvider === 'moonshot' && isOfficialMoonshotHost(host)) return true;
  return false;
}

export function isAnyOfficialProviderHost(baseUrl: string): boolean {
  if (normalizeBaseUrlForRegistry(baseUrl) === '') return false;
  return REGISTRY.some(
    (record) => record.official === true && isOfficialHostForProvider(record.provider_type, baseUrl),
  );
}

export function resolvesToOfficialOpenai(providerType: string | null | undefined, baseUrl: string): boolean {
  const normalizedProvider = normalizeProviderValue(providerType);
  const normalizedBaseUrl = normalizeBaseUrlForRegistry(baseUrl);
  if (normalizedProvider === 'openai' && normalizedBaseUrl === '') return true;
  return baseUrlHost(baseUrl) === 'api.openai.com';
}

export function providerSupportsOpenaiResponses(
  providerType: string | null | undefined,
  baseUrl: string,
  supportsOpenaiResponses: boolean | null | undefined,
): boolean {
  const record = getProviderProtocolRecord(providerType);
  if (record && !record.allowed_protocols.includes('openai_responses')) return false;
  if (supportsOpenaiResponses === true) return true;
  if (resolvesToOfficialOpenai(providerType, baseUrl)) return true;
  if (normalizeProviderValue(providerType) === 'openai') return false;
  return record?.supports_openai_responses === true;
}

export function nativeProtocolForModelAdapter(modelAdapter: string): string | null {
  switch (normalizeProviderValue(modelAdapter)) {
    case 'anthropic':
    case 'claude':
      return 'anthropic_messages';
    case 'google':
    case 'gemini':
      return 'google_generate_content';
    default:
      return null;
  }
}

export function resolvePreferredProtocolForProvider(
  providerType: string | null | undefined,
  adapter: string | null | undefined,
  baseUrl: string,
  _supportsOpenaiResponses: boolean | null | undefined,
): string {
  void _supportsOpenaiResponses;
  const allowed = providerAllowedProtocols(providerType);
  const record = getProviderProtocolRecord(providerType);
  const officialHost = isOfficialHostForProvider(providerType, baseUrl);
  const nativeProtocol = adapter ? nativeProtocolForModelAdapter(adapter) : null;

  // Gate nativeProtocolForModelAdapter to official === true so unlocking
  // anthropic_messages / google_generate_content on openrouter/custom never
  // silently switches existing configs away from openai_chat_completions.
  if (record?.official === true && nativeProtocol !== null && allowed.includes(nativeProtocol)) {
    if (officialHost || !allowed.includes('openai_chat_completions')) {
      return nativeProtocol;
    }
  }

  const host = baseUrlHost(baseUrl);
  if (resolvesToOfficialOpenai(providerType, baseUrl) && allowed.includes('openai_responses')) {
    return 'openai_responses';
  }
  if (host === 'api.anthropic.com' && allowed.includes('anthropic_messages')) {
    return 'anthropic_messages';
  }
  if (host === 'generativelanguage.googleapis.com' && allowed.includes('google_generate_content')) {
    return 'google_generate_content';
  }

  if (record !== null) {
    const defaultProtocol = allowed.includes(record.default_protocol)
      ? record.default_protocol
      : (allowed.find((protocol) => protocol === 'openai_chat_completions')
        ?? allowed[0]
        ?? 'openai_chat_completions');
    // When apiProtocol is unset/auto and baseUrl is not an official host (e.g. a
    // 3rd-party relay / proxy under an official vendor type), fall back cleanly
    // to openai_chat_completions if the vendor allows it.
    if (
      defaultProtocol !== 'openai_chat_completions'
      && allowed.includes('openai_chat_completions')
      && !officialHost
    ) {
      return 'openai_chat_completions';
    }
    return defaultProtocol;
  }

  return allowed.find((protocol) => protocol === 'openai_chat_completions') ?? allowed[0] ?? 'openai_chat_completions';
}

export function deepseekModelSupportsOpenaiResponses(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  if (normalized === '') return true;
  return (
    normalized.includes('deepseek-v4-flash') ||
    normalized.includes('deepseek-flash') ||
    normalized.includes('deepseek-v4-pro') ||
    normalized === 'deepseek-chat' ||
    normalized === 'deepseek-reasoner'
  );
}

/**
 * Volcengine Ark / Doubao Responses model gate:
 * true for Seed 1.6+, 1.8, 2.x, rolling evolving, ep-* endpoints, and date suffix >= 250615;
 * false for legacy doubao-1-5*, doubao-pro*, doubao-lite*, and dates < 250615.
 */
export function doubaoModelSupportsOpenaiResponses(model: string): boolean {
  const seg = modelLeafSegment(model);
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
 * true for qwen3.5–3.9 / qwen4+ / qwen-plus / qwen-max / qwen-turbo / qwen3-max / qwen3-coder;
 * false for audio, ASR, TTS, QwQ, VL, Omni, embed, rerank, CosyVoice, and Wanx models.
 */
export function qwenModelSupportsOpenaiResponses(model: string): boolean {
  const seg = modelLeafSegment(model);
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
  const seg = modelLeafSegment(model);
  if (seg === '') return true;
  return !seg.startsWith('magistral');
}

export function configClaimsDeepseekProvider(config: { providerType: string | null; providerScope?: string | null }): boolean {
  return (
    normalizeProviderValue(config.providerType) === 'deepseek' ||
    normalizeProviderValue(config.providerScope) === 'deepseek'
  );
}

export function isOfficialDeepseekConfig(config: { baseUrl: string; providerType: string | null; providerScope?: string | null }): boolean {
  const normalizedBaseUrl = normalizeBaseUrlForRegistry(config.baseUrl);
  if (normalizedBaseUrl === '') return configClaimsDeepseekProvider(config);
  return baseUrlHost(config.baseUrl) === 'api.deepseek.com';
}

export function isOfficialDoubaoConfig(config: { baseUrl: string; providerType: string | null; providerScope?: string | null }): boolean {
  const normalizedBaseUrl = normalizeBaseUrlForRegistry(config.baseUrl);
  if (normalizedBaseUrl === '') {
    return normalizeProviderValue(config.providerType) === 'doubao'
      || normalizeProviderValue(config.providerScope) === 'doubao';
  }
  return isOfficialArkHost(baseUrlHost(config.baseUrl));
}

export function isOfficialQwenConfig(config: { baseUrl: string; providerType: string | null; providerScope?: string | null }): boolean {
  const normalizedBaseUrl = normalizeBaseUrlForRegistry(config.baseUrl);
  if (normalizedBaseUrl === '') {
    return normalizeProviderValue(config.providerType) === 'qwen'
      || normalizeProviderValue(config.providerScope) === 'qwen';
  }
  return isOfficialDashScopeHost(baseUrlHost(config.baseUrl));
}

export function isOfficialMistralConfig(config: { baseUrl: string; providerType: string | null; providerScope?: string | null }): boolean {
  const normalizedBaseUrl = normalizeBaseUrlForRegistry(config.baseUrl);
  if (normalizedBaseUrl === '') {
    return normalizeProviderValue(config.providerType) === 'mistral'
      || normalizeProviderValue(config.providerScope) === 'mistral';
  }
  return baseUrlHost(config.baseUrl) === 'api.mistral.ai';
}

/**
 * Rewrite official vendor base URLs when switching between protocols.
 * Never rewrites third-party relays, custom proxies, or unrecognized hosts.
 */
export function rewriteVendorBaseUrlForProtocol(
  providerType: string | null | undefined,
  baseUrl: string,
  protocol: string,
): string {
  const parsed = safeParseUrl(baseUrl);
  if (parsed === null) return baseUrl;
  const host = parsed.hostname.toLowerCase();
  const provider = normalizeProviderValue(providerType);
  const proto = normalizeProviderValue(protocol);
  const path = parsed.pathname.replace(/\/+$/, '');
  const lowerPath = path.toLowerCase();

  // OpenCode Go official gateway
  if (host === 'opencode.ai' && (lowerPath.startsWith('/inference/go') || lowerPath.startsWith('/zen/go'))) {
    if (proto === 'anthropic_messages') return 'https://opencode.ai/inference/go/anthropic/v1';
    if (proto === 'google_generate_content') return 'https://opencode.ai/inference/go/google/v1beta';
    return 'https://opencode.ai/inference/go/openai/v1';
  }

  // Zhipu / Z.AI official endpoints
  if ((provider === '' || provider === 'zhipu' || provider === 'zai') && (host === 'open.bigmodel.cn' || host === 'api.z.ai')) {
    if (proto === 'openai_responses') {
      parsed.pathname = '/api/v1';
      return parsed.href.replace(/\/+$/, '');
    }
    if (proto === 'anthropic_messages') {
      parsed.pathname = '/api/anthropic';
      return parsed.href.replace(/\/+$/, '');
    }
    if (proto === 'openai_chat_completions') {
      if (lowerPath === '/api/coding/paas/v4') return baseUrl.trim().replace(/\/+$/, '');
      parsed.pathname = '/api/paas/v4';
      return parsed.href.replace(/\/+$/, '');
    }
    return baseUrl;
  }

  // Moonshot / Kimi official endpoints (preserve api.kimi.com/coding untouched)
  if ((provider === '' || provider === 'moonshot' || provider === 'kimi') && (host === 'api.moonshot.cn' || host === 'api.moonshot.ai')) {
    if (proto === 'anthropic_messages') {
      parsed.pathname = '/anthropic';
      return parsed.href.replace(/\/+$/, '');
    }
    if (proto === 'openai_chat_completions' || proto === 'openai_responses') {
      parsed.pathname = '/v1';
      return parsed.href.replace(/\/+$/, '');
    }
    return baseUrl;
  }

  // MiniMax official endpoints
  if ((provider === '' || provider === 'minimax') && (host === 'api.minimax.io' || host === 'api.minimaxi.com')) {
    if (proto === 'anthropic_messages') {
      parsed.pathname = '/anthropic';
      return parsed.href.replace(/\/+$/, '');
    }
    if (proto === 'openai_chat_completions' || proto === 'openai_responses') {
      parsed.pathname = '/v1';
      return parsed.href.replace(/\/+$/, '');
    }
    return baseUrl;
  }

  // Xiaomi MiMo official endpoints (standard + token-plan regional endpoints)
  if ((provider === '' || provider === 'mimo') && isOfficialMimoHost(host)) {
    if (proto === 'anthropic_messages') {
      parsed.pathname = '/anthropic';
      return parsed.href.replace(/\/+$/, '');
    }
    if (proto === 'openai_chat_completions' || proto === 'openai_responses') {
      parsed.pathname = '/v1';
      return parsed.href.replace(/\/+$/, '');
    }
    return baseUrl;
  }

  return baseUrl;
}

export interface ProtocolConfigLike {
  apiProtocol: string | null;
  providerType: string | null;
  providerScope?: string | null;
  supportsOpenaiResponses: boolean | null;
  modelAdapter: string;
  baseUrl: string;
  model: string;
}

function applyResponsesModelGates(config: ProtocolConfigLike): string {
  if (isOfficialDeepseekConfig(config) && !deepseekModelSupportsOpenaiResponses(config.model)) {
    return 'openai_chat_completions';
  }
  if (isOfficialDoubaoConfig(config) && !doubaoModelSupportsOpenaiResponses(config.model)) {
    return 'openai_chat_completions';
  }
  if (isOfficialQwenConfig(config) && !qwenModelSupportsOpenaiResponses(config.model)) {
    return 'openai_chat_completions';
  }
  if (isOfficialMistralConfig(config) && !mistralModelSupportsOpenaiResponses(config.model)) {
    return 'openai_chat_completions';
  }
  return 'openai_responses';
}

export function effectiveApiProtocolForConfig(config: ProtocolConfigLike): string {
  let explicitResponses: string | null = null;
  if (config.apiProtocol != null) {
    const normalized = normalizeProviderValue(config.apiProtocol);
    if (normalized === 'openai_responses') {
      const normalizedProvider = normalizeProviderValue(config.providerType);
      const allowsExplicitResponses = normalizedProvider === ''
        || normalizedProvider === 'custom'
        || normalizedProvider === 'general'
        || providerSupportsOpenaiResponses(config.providerType, config.baseUrl, config.supportsOpenaiResponses);
      if (allowsExplicitResponses) {
        explicitResponses = normalized;
      }
    } else if (
      normalized === 'openai_chat_completions' ||
      normalized === 'anthropic_messages' ||
      normalized === 'google_generate_content'
    ) {
      return normalized;
    }
  }

  if (explicitResponses !== null) {
    return applyResponsesModelGates(config);
  }

  const preferred = resolvePreferredProtocolForProvider(
    config.providerType,
    config.modelAdapter,
    config.baseUrl,
    config.supportsOpenaiResponses,
  );
  if (preferred === 'openai_responses') {
    return applyResponsesModelGates(config);
  }
  return preferred;
}

export function shouldUseOpenaiResponsesForConfig(config: ProtocolConfigLike): boolean {
  return effectiveApiProtocolForConfig(config) === 'openai_responses';
}

/** 就地归一化供应商协议；返回是否修改。 */
export function normalizeVendorProtocolConfig(vendor: VendorConfig): boolean {
  let changed = false;
  if (vendor.supportsOpenaiResponses === null || vendor.supportsOpenaiResponses === undefined) {
    vendor.supportsOpenaiResponses = providerSupportsOpenaiResponses(
      vendor.providerType,
      vendor.baseUrl,
      null,
    );
    changed = true;
  }
  if (vendor.apiProtocol != null) {
    const normalized = normalizeProviderValue(vendor.apiProtocol);
    if (
      normalized === 'openai_responses' &&
      !providerSupportsOpenaiResponses(vendor.providerType, vendor.baseUrl, vendor.supportsOpenaiResponses)
    ) {
      vendor.apiProtocol = resolvePreferredProtocolForProvider(
        vendor.providerType,
        'general',
        vendor.baseUrl,
        vendor.supportsOpenaiResponses,
      );
      changed = true;
    }
  }
  return changed;
}

/** 就地归一化模型条目的协议；返回是否修改。 */
export function normalizeModelProfileProtocolConfig(profile: ModelProfile, vendor: VendorConfig | undefined): boolean {
  if (profile.apiProtocol == null) return false;
  const normalized = normalizeProviderValue(profile.apiProtocol);
  if (normalized !== 'openai_responses') return false;

  const config: ProtocolConfigLike = {
    providerType: vendor?.providerType ?? null,
    baseUrl: vendor?.baseUrl ?? '',
    model: profile.model,
    modelAdapter: profile.modelAdapter,
    apiProtocol: 'openai_responses',
    supportsOpenaiResponses: vendor?.supportsOpenaiResponses ?? null,
  };
  if (shouldUseOpenaiResponsesForConfig(config)) return false;

  profile.apiProtocol = resolvePreferredProtocolForProvider(
    vendor?.providerType ?? null,
    profile.modelAdapter,
    vendor?.baseUrl ?? '',
    vendor?.supportsOpenaiResponses ?? null,
  );
  return true;
}

// ------------------------------------------------------------------ 适配器 id（仅用于 `resolvedAdapterId` 下发）

const AGGREGATOR_PLATFORMS = new Set([
  'siliconflow',
  'openrouter',
  'together',
  'fireworks',
  'groq',
  'custom',
  'general',
  'one-api',
  'one_api',
  'sub2api',
  'cpa',
]);

const ADAPTER_ID_BY_KEY: Readonly<Record<string, string>> = {
  openai: 'general',
  general: 'general',
  siliconflow: 'general',
  nvidia: 'general',
  mimo: 'mimo',
  minimax: 'minimax',
  deepseek: 'deepseek',
  qwen: 'qwen',
  zhipu: 'zhipu',
  doubao: 'doubao',
  moonshot: 'moonshot',
  kimi: 'moonshot',
  ernie: 'ernie',
  baidu: 'ernie',
  anthropic: 'anthropic',
  claude: 'anthropic',
  google: 'google',
  gemini: 'google',
  xai: 'grok',
  grok: 'grok',
  mistral: 'mistral',
};

function isAggregatorPlatform(providerType: string): boolean {
  return AGGREGATOR_PLATFORMS.has(providerType.toLowerCase());
}

function adapterIdFor(providerType: string | null, providerScope: string | null, modelAdapter: string): string {
  const siliconflowHost =
    (providerType !== null && providerType.toLowerCase() === 'siliconflow') ||
    (providerScope !== null && providerScope.toLowerCase() === 'siliconflow');
  if (siliconflowHost) {
    const family = modelAdapter.toLowerCase();
    if (family === 'deepseek') return 'deepseek';
    if (family === 'qwen') return 'qwen';
    return 'general';
  }

  const aggregatorHost =
    (providerType !== null && isAggregatorPlatform(providerType)) ||
    (providerScope !== null && isAggregatorPlatform(providerScope));
  if (aggregatorHost) return 'general';

  if (providerScope !== null && !isAggregatorPlatform(providerScope)) {
    const scopeAdapter = ADAPTER_ID_BY_KEY[providerScope.toLowerCase()];
    if (scopeAdapter !== undefined) return scopeAdapter;
  }
  if (providerType !== null && !isAggregatorPlatform(providerType)) {
    const providerAdapter = ADAPTER_ID_BY_KEY[providerType.toLowerCase()];
    if (providerAdapter !== undefined) return providerAdapter;
  }
  return ADAPTER_ID_BY_KEY[modelAdapter.toLowerCase()] ?? 'general';
}

export function requestAdapterIdForConfig(config: ProtocolConfigLike): string {
  const effectiveProtocol = effectiveApiProtocolForConfig(config);
  const usesOpenaiTransport =
    effectiveProtocol === 'openai_chat_completions' || effectiveProtocol === 'openai_responses';
  const nativeAdapterProtocol = nativeProtocolForModelAdapter(config.modelAdapter);
  const usesOpenaiDialect =
    usesOpenaiTransport && (usesGenericOpenaiGateway(config) || nativeAdapterProtocol !== null);
  const usesNativeTransport =
    effectiveProtocol === 'anthropic_messages' || effectiveProtocol === 'google_generate_content';

  if (usesOpenaiDialect) return 'general';
  if (usesNativeTransport) {
    const providerAdapter = adapterIdFor(config.providerType, config.providerScope ?? null, config.modelAdapter);
    if (providerAdapter !== 'general') return providerAdapter;
    const modelAdapter = adapterIdFor(null, null, config.modelAdapter);
    if (modelAdapter !== 'general') return modelAdapter;
    return effectiveProtocol === 'anthropic_messages' ? 'anthropic' : 'google';
  }
  return adapterIdFor(config.providerType, config.providerScope ?? null, config.modelAdapter);
}

export function usesGenericOpenaiGateway(config: ProtocolConfigLike): boolean {
  const hostType = config.providerType ?? config.providerScope ?? null;
  const normalized = normalizeProviderValue(hostType);
  // SiliconFlow 有自有的 OpenAI 兼容 reasoning 方言，由宿主感知适配器处理。
  if (normalized === 'siliconflow') return false;
  const record = getProviderProtocolRecord(hostType);
  return record ? record.official !== true : true;
}

export function providerIsOfficial(providerType: string): boolean {
  return getProviderProtocolRecord(providerType)?.official === true;
}

/** Codex OAuth transport 需要显式 auth_mode（LLMManager::is_openai_codex_oauth）。 */
export function isOpenaiCodexOAuth(config: { authMode?: string | null }): boolean {
  return config.authMode === AUTH_MODE_OPENAI_CODEX_OAUTH;
}
