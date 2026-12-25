/**
 * 供应商协议选择与归一化（移植 `dstu-llm/src/llm_manager/mod.rs` 3768–4175、
 * 4094–4175 与 `resources/registries/provider-protocol-registry.json`）。
 *
 * Rust 侧注册表缺失或解析失败时整体回退为空表（所有查询按"未登记"处理）；
 * 这里的数据模块编译期就固定，行为与解析成功一致。
 */
import {
  PROVIDER_SPECS,
  deepseekModelSupportsOpenaiResponses,
  doubaoModelSupportsOpenaiResponses,
  isArkHost as isOfficialArkHost,
  isDashScopeHost as isOfficialDashScopeHost,
  isMimoHost as isOfficialMimoHost,
  isMoonshotHost as isOfficialMoonshotHost,
  matchProviderSpecByHost,
  matchesProviderOfficialHost,
  mistralModelSupportsOpenaiResponses,
  qwenModelSupportsOpenaiResponses,
  rewriteOfficialBaseUrlForProtocol,
  safeParseUrl,
  type ProviderSpec,
  type ProviderVendorId,
} from '../../llm-providers/portable.ts';
import { PROVIDER_PROTOCOL_REGISTRY_DOCUMENT } from './data/provider_protocol_registry.ts';
import type { ModelProfile, VendorConfig } from '../api.ts';

export {
  deepseekModelSupportsOpenaiResponses,
  doubaoModelSupportsOpenaiResponses,
  isOfficialArkHost,
  isOfficialDashScopeHost,
  isOfficialMimoHost,
  isOfficialMoonshotHost,
  mistralModelSupportsOpenaiResponses,
  qwenModelSupportsOpenaiResponses,
};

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
  return record !== null && matchesProviderOfficialHost(record.provider_type, host);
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
  return matchesProviderOfficialHost('openai', baseUrlHost(baseUrl));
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
  const hostNativeProtocol = matchProviderSpecByHost(host)?.nativeProtocol;
  if (hostNativeProtocol !== undefined && allowed.includes(hostNativeProtocol)) {
    return hostNativeProtocol;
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

export function configClaimsDeepseekProvider(config: { providerType: string | null; providerScope?: string | null }): boolean {
  return (
    normalizeProviderValue(config.providerType) === 'deepseek' ||
    normalizeProviderValue(config.providerScope) === 'deepseek'
  );
}

export function isOfficialProviderConfig(
  providerId: ProviderVendorId,
  config: { baseUrl: string; providerType: string | null; providerScope?: string | null },
): boolean {
  const normalizedBaseUrl = normalizeBaseUrlForRegistry(config.baseUrl);
  if (normalizedBaseUrl === '') {
    return normalizeProviderValue(config.providerType) === providerId
      || normalizeProviderValue(config.providerScope) === providerId;
  }
  return matchesProviderOfficialHost(providerId, baseUrlHost(config.baseUrl));
}

export function isOfficialDeepseekConfig(config: { baseUrl: string; providerType: string | null; providerScope?: string | null }): boolean {
  return isOfficialProviderConfig('deepseek', config);
}

export function isOfficialDoubaoConfig(config: { baseUrl: string; providerType: string | null; providerScope?: string | null }): boolean {
  return isOfficialProviderConfig('doubao', config);
}

export function isOfficialQwenConfig(config: { baseUrl: string; providerType: string | null; providerScope?: string | null }): boolean {
  return isOfficialProviderConfig('qwen', config);
}

export function isOfficialMistralConfig(config: { baseUrl: string; providerType: string | null; providerScope?: string | null }): boolean {
  return isOfficialProviderConfig('mistral', config);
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
  return rewriteOfficialBaseUrlForProtocol(providerType, baseUrl, protocol);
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

const RESPONSES_GATED_SPECS: readonly (ProviderSpec & { readonly supportsOpenaiResponsesModel: (model: string) => boolean })[] =
  PROVIDER_SPECS.filter(
    (spec): spec is ProviderSpec & { readonly supportsOpenaiResponsesModel: (model: string) => boolean } =>
      spec.supportsOpenaiResponsesModel !== undefined,
  );

function applyResponsesModelGates(config: ProtocolConfigLike): string {
  for (const spec of RESPONSES_GATED_SPECS) {
    if (isOfficialProviderConfig(spec.id, config) && !spec.supportsOpenaiResponsesModel(config.model)) {
      return 'openai_chat_completions';
    }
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
