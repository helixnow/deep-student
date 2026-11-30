import registryData from '../../resources/registries/provider-protocol-registry.json';
import type { ApiProtocol } from '@/types';

export interface ProviderProtocolRecord {
  provider_type: string;
  allowed_protocols: ApiProtocol[];
  default_protocol: ApiProtocol;
  official?: boolean;
  supports_openai_responses?: boolean;
  official_hosts?: string[];
  supports_long_cache_retention?: boolean;
  cache_affinity_header?: string;
  supports_tool_choice_none?: boolean;
  notes?: string;
}

interface ProviderProtocolRegistryDocument {
  schema_version: string;
  updated_at: string;
  purpose?: string;
  providers: ProviderProtocolRecord[];
}

const OPENAI_COMPATIBLE_PROTOCOLS: ApiProtocol[] = ['openai_chat_completions', 'openai_responses'];
const raw = registryData as ProviderProtocolRegistryDocument;
const providers = raw.providers ?? [];

const normalize = (value?: string | null) => (value ?? '').trim().toLowerCase();

export const normalizeBaseUrlForProtocolRegistry = (url?: string | null) =>
  (url ?? '').trim().replace(/\/+$/, '').toLowerCase();

export const getProviderProtocolRecord = (providerType?: string | null): ProviderProtocolRecord | undefined => {
  const normalized = normalize(providerType);
  if (!normalized) return undefined;
  return providers.find((record) => record.provider_type === normalized);
};

// 使用 URL host 精确匹配，避免 `https://myproxy.com/api.openai.com/v1` 这类中转地址被误判为官方端点。
export const resolveHostnameFromBaseUrl = (baseUrl?: string | null): string | null => {
  const normalizedBaseUrl = normalizeBaseUrlForProtocolRegistry(baseUrl);
  if (!normalizedBaseUrl) return null;
  const candidate = normalizedBaseUrl.includes('://') ? normalizedBaseUrl : `https://${normalizedBaseUrl}`;
  try {
    return new URL(candidate).hostname.toLowerCase();
  } catch {
    return null;
  }
};

const modelLeafSegment = (model?: string | null): string => {
  const normalized = normalize(model);
  if (!normalized) return '';
  return normalized.split('/').pop() ?? '';
};

const isOfficialArkHost = (host: string): boolean =>
  host.startsWith('ark.') && (host.endsWith('.volces.com') || host.endsWith('.bytepluses.com'));

const isOfficialDashScopeHost = (host: string): boolean =>
  host === 'dashscope.aliyuncs.com' ||
  host === 'dashscope-intl.aliyuncs.com' ||
  host === 'dashscope-us.aliyuncs.com' ||
  host.endsWith('.maas.aliyuncs.com') ||
  host === 'qianwenaiapi.com' ||
  host.endsWith('.qianwenaiapi.com');

const isOfficialMimoHost = (host: string): boolean =>
  host === 'api.xiaomimimo.com' || host.endsWith('.xiaomimimo.com');

const resolvesToOfficialOpenAi = (providerType?: string | null, baseUrl?: string | null): boolean => {
  const normalizedProvider = normalize(providerType);
  const normalizedBaseUrl = normalizeBaseUrlForProtocolRegistry(baseUrl);
  if (normalizedProvider === 'openai' && normalizedBaseUrl === '') return true;
  return resolveHostnameFromBaseUrl(baseUrl) === 'api.openai.com';
};

export const isOfficialHostForProvider = (
  providerType?: string | null,
  baseUrl?: string | null,
): boolean => {
  const normalizedProvider = normalize(providerType);
  const record = getProviderProtocolRecord(normalizedProvider);
  const normalizedBaseUrl = normalizeBaseUrlForProtocolRegistry(baseUrl);
  if (!normalizedBaseUrl) {
    return record?.official === true || (record?.official_hosts?.length ?? 0) > 0;
  }
  const hostname = resolveHostnameFromBaseUrl(normalizedBaseUrl);
  if (!hostname) return false;
  if (record?.official_hosts?.some((host) => host.toLowerCase() === hostname)) {
    return true;
  }
  if (normalizedProvider === 'doubao' && isOfficialArkHost(hostname)) return true;
  if (normalizedProvider === 'qwen' && isOfficialDashScopeHost(hostname)) return true;
  if (normalizedProvider === 'mimo' && isOfficialMimoHost(hostname)) return true;
  if (normalizedProvider === 'moonshot' && hostname === 'api.kimi.com') return true;
  return false;
};

// 官方原生协议主机：与 resolvesToOfficialOpenAi 同风格的 hostname 精确匹配，
// path 携带官方域名（myproxy.com/api.anthropic.com）或子域伪造
// （api.anthropic.com.evil.example）都不会命中。
const OFFICIAL_NATIVE_PROTOCOL_HOSTS: Readonly<Record<string, ApiProtocol>> = {
  'api.anthropic.com': 'anthropic_messages',
  'generativelanguage.googleapis.com': 'google_generate_content',
};

// 导出给 settings 层（modelConverters）复用：官方 host 的原生协议不受
// providerType allowed 列表约束，判定逻辑必须与 resolvePreferredProtocol 同源。
export const resolveOfficialNativeProtocol = (baseUrl?: string | null): ApiProtocol | undefined => {
  const hostname = resolveHostnameFromBaseUrl(baseUrl);
  return hostname ? OFFICIAL_NATIVE_PROTOCOL_HOSTS[hostname] : undefined;
};

/**
 * DeepSeek 官方 Responses 模型级门控（与后端 deepseekModelSupportsOpenaiResponses 对齐）：
 * - deepseek-v4-flash / deepseek-flash / deepseek-v4-pro / deepseek-chat / deepseek-reasoner 放行；
 * - V3.x 等未列名型号走 Responses 会 404，必须回落 chat_completions；
 * - 空模型名（供应商级上下文）视为可支持。
 */
export const deepseekModelSupportsOpenaiResponses = (model?: string | null): boolean => {
  const normalized = normalize(model);
  if (!normalized) return true;
  return (
    normalized.includes('deepseek-v4-flash') ||
    normalized.includes('deepseek-flash') ||
    normalized.includes('deepseek-v4-pro') ||
    normalized === 'deepseek-chat' ||
    normalized === 'deepseek-reasoner'
  );
};

/**
 * 火山方舟（Doubao）官方 Responses 模型级门控（与后端对齐）：
 * - Seed 1.6+/1.8/2.0/2.1/evolving、ep-* 自定义推理接入点、以及日期后缀 >= 250615 放行；
 * - 旧机型回落 chat_completions；空模型名（供应商级上下文）视为可支持。
 */
export const doubaoModelSupportsOpenaiResponses = (model?: string | null): boolean => {
  const seg = modelLeafSegment(model);
  if (!seg) return true;
  if (seg.startsWith('ep-')) return true;
  if (/^doubao-(?:1[.-]5|pro|lite)(?:$|[._-])/.test(seg)) return false;
  if (/^doubao-seed-(?:1[.-][6-9]|[2-9]|evolving)(?:$|[._-])/.test(seg)) {
    return true;
  }
  const dateMatches = [...seg.matchAll(/(?:^|[-_.])(\d{6})(?=$|[-_.])/g)];
  if (dateMatches.length > 0) {
    const lastDate = Number(dateMatches[dateMatches.length - 1]![1]);
    return Number.isFinite(lastDate) && lastDate >= 250615;
  }
  return false;
};

/**
 * 阿里云百炼（Qwen）官方 Responses 模型级门控（与后端对齐）：
 * - 排除 qwq/audio/asr/tts/vl/omni/embed/rerank/cosyvoice/wanx；
 * - 白名单覆盖 qwen3.5–9、qwen-4–9、qwen3-max、qwen3-coder、qwen-plus/max/turbo；
 * - 空模型名（供应商级上下文）视为可支持。
 */
export const qwenModelSupportsOpenaiResponses = (model?: string | null): boolean => {
  const seg = modelLeafSegment(model);
  if (!seg) return true;
  if (
    /(?:^|[-_.])(?:qwq|audio|asr|tts|vl|omni|embed|embedding|rerank|reranker|cosyvoice|wanx)(?:$|[-_.0-9])/.test(
      seg,
    )
  ) {
    return false;
  }
  return /^qwen(?:3[.-][5-9]|-?[4-9]|3-max|3-coder|-plus|-max|-turbo)(?:$|[._-])/.test(seg);
};

/**
 * Mistral 官方 Responses 模型级门控（与后端对齐）：
 * - `magistral*` 叶段路由至 Chat Completions，其余官方机型支持 Responses。
 */
export const mistralModelSupportsOpenaiResponses = (model?: string | null): boolean => {
  const seg = modelLeafSegment(model);
  if (!seg) return true;
  return !seg.startsWith('magistral');
};

export const modelSupportsOpenAiResponsesForProvider = (
  providerType?: string | null,
  model?: string | null,
  baseUrl?: string | null,
): boolean => {
  const normalizedProvider = normalize(providerType);
  const normalizedBaseUrl = normalizeBaseUrlForProtocolRegistry(baseUrl);
  const host = normalizedBaseUrl ? resolveHostnameFromBaseUrl(normalizedBaseUrl) : null;

  const isOfficialDeepseek = normalizedBaseUrl
    ? host === 'api.deepseek.com'
    : normalizedProvider === 'deepseek';
  if (isOfficialDeepseek) return deepseekModelSupportsOpenaiResponses(model);

  const isOfficialDoubao = normalizedBaseUrl
    ? host !== null && isOfficialArkHost(host)
    : normalizedProvider === 'doubao';
  if (isOfficialDoubao) return doubaoModelSupportsOpenaiResponses(model);

  const isOfficialQwen = normalizedBaseUrl
    ? host !== null && isOfficialDashScopeHost(host)
    : normalizedProvider === 'qwen';
  if (isOfficialQwen) return qwenModelSupportsOpenaiResponses(model);

  const isOfficialMistral = normalizedBaseUrl
    ? host === 'api.mistral.ai'
    : normalizedProvider === 'mistral';
  if (isOfficialMistral) return mistralModelSupportsOpenaiResponses(model);

  return true;
};

export const PROVIDER_DEFAULT_BASE_URL: Readonly<Record<string, string>> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  google: 'https://generativelanguage.googleapis.com',
  gemini: 'https://generativelanguage.googleapis.com',
  deepseek: 'https://api.deepseek.com/v1',
  grok: 'https://api.x.ai/v1',
  xai: 'https://api.x.ai/v1',
  mistral: 'https://api.mistral.ai/v1',
  qwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  zhipu: 'https://open.bigmodel.cn/api/paas/v4',
  doubao: 'https://ark.cn-beijing.volces.com/api/v3',
  minimax: 'https://api.minimax.io/anthropic',
  moonshot: 'https://api.moonshot.cn/v1',
  mimo: 'https://api.xiaomimimo.com/v1',
  ernie: 'https://qianfan.baidubce.com/v2',
  siliconflow: 'https://api.siliconflow.cn/v1',
  nvidia: 'https://integrate.api.nvidia.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  ollama: 'http://localhost:11434/v1',
};

const OFFICIAL_MULTI_PROTOCOL_PROVIDERS = new Set(['zhipu', 'moonshot', 'minimax', 'mimo']);

const matchesHostOrSubdomain = (hostname: string, domain: string): boolean =>
  hostname === domain || hostname.endsWith(`.${domain}`);

export const inferProviderTypeFromBaseUrl = (baseUrl?: string | null): string | undefined => {
  const normalized = (baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!normalized) return undefined;
  const candidate = normalized.includes('://') ? normalized : `https://${normalized}`;
  let hostname: string;
  let port: string;
  try {
    const parsed = new URL(candidate);
    hostname = parsed.hostname.toLowerCase();
    port = parsed.port;
    if (!hostname) return undefined;
  } catch {
    return undefined;
  }

  if (matchesHostOrSubdomain(hostname, 'siliconflow.cn') || matchesHostOrSubdomain(hostname, 'siliconflow.com')) {
    return 'siliconflow';
  }
  if (
    hostname === 'dashscope.aliyuncs.com' ||
    hostname === 'dashscope-intl.aliyuncs.com' ||
    hostname === 'dashscope-us.aliyuncs.com' ||
    hostname.endsWith('.maas.aliyuncs.com') ||
    matchesHostOrSubdomain(hostname, 'qianwenaiapi.com')
  ) {
    return 'qwen';
  }
  if (matchesHostOrSubdomain(hostname, 'openrouter.ai')) {
    return 'openrouter';
  }
  if (
    port === '11434' ||
    hostname === 'ollama' ||
    hostname === 'ollama.local' ||
    matchesHostOrSubdomain(hostname, 'ollama.com')
  ) {
    return 'ollama';
  }
  if (hostname === 'api.deepseek.com') {
    return 'deepseek';
  }
  if (hostname === 'open.bigmodel.cn' || hostname === 'api.z.ai') {
    return 'zhipu';
  }
  if (
    matchesHostOrSubdomain(hostname, 'volces.com') ||
    matchesHostOrSubdomain(hostname, 'volcengine.com') ||
    matchesHostOrSubdomain(hostname, 'bytepluses.com')
  ) {
    return 'doubao';
  }
  if (hostname === 'api.moonshot.cn' || hostname === 'api.moonshot.ai' || hostname === 'api.kimi.com') {
    return 'moonshot';
  }
  if (matchesHostOrSubdomain(hostname, 'opencode.ai')) {
    return 'opencode_go';
  }
  if (hostname === 'api.openai.com') {
    return 'openai';
  }
  if (hostname === 'generativelanguage.googleapis.com') {
    return 'gemini';
  }
  if (hostname === 'api.x.ai') {
    return 'grok';
  }
  if (hostname === 'api.anthropic.com') {
    return 'anthropic';
  }
  if (
    hostname === 'api.minimax.io' ||
    hostname === 'api.minimaxi.com' ||
    hostname === 'api.minimax.chat'
  ) {
    return 'minimax';
  }
  if (hostname === 'qianfan.baidubce.com') {
    return 'ernie';
  }
  if (hostname === 'api.mistral.ai') {
    return 'mistral';
  }
  if (hostname === 'integrate.api.nvidia.com') {
    return 'nvidia';
  }
  if (matchesHostOrSubdomain(hostname, 'xiaomimimo.com')) {
    return 'mimo';
  }

  return undefined;
};

export const isOfficialMultiProtocolHost = (
  providerType?: string | null,
  baseUrl?: string | null,
): boolean => {
  const normalizedProvider = normalize(providerType);
  if (!OFFICIAL_MULTI_PROTOCOL_PROVIDERS.has(normalizedProvider)) {
    return false;
  }
  return isOfficialHostForProvider(normalizedProvider, baseUrl);
};

/**
 * Resolve the OpenAI-compatible API root URL for `/models` and `/embeddings` calls.
 * Normalizes official multi-protocol vendor paths (`/anthropic`, `/api/anthropic`,
 * `/api/v1`, `/api/coding/paas/v4`) and bare Ollama `:11434` roots to each provider's
 * OpenAI-compatible root, while leaving third-party relays and custom gateways untouched
 * beyond stripping standard endpoint suffixes.
 */
export const resolveOpenAiCompatibleBaseUrl = (rawBaseUrl: string): string => {
  const url = new URL(rawBaseUrl.trim());
  const host = url.hostname.toLowerCase();
  const pathWithoutTrailingSlash = url.pathname.replace(/\/+$/u, '');
  const lowerPath = pathWithoutTrailingSlash.toLowerCase();
  const stripStandardSuffix = (pathname: string) =>
    pathname.replace(/\/(?:chat\/completions|responses|messages|models|embeddings)$/iu, '');

  let endpointRoot: string;
  if (host === 'open.bigmodel.cn' || host === 'api.z.ai') {
    endpointRoot =
      lowerPath === '' ||
      lowerPath === '/api/anthropic' ||
      lowerPath.startsWith('/api/anthropic/') ||
      lowerPath === '/api/v1' ||
      lowerPath.startsWith('/api/v1/') ||
      lowerPath === '/api/coding/paas/v4' ||
      lowerPath.startsWith('/api/coding/paas/v4/')
        ? '/api/paas/v4'
        : stripStandardSuffix(pathWithoutTrailingSlash);
  } else if (
    host === 'api.minimax.io' ||
    host === 'api.minimaxi.com' ||
    host === 'api.minimax.chat' ||
    host === 'api.moonshot.cn' ||
    host === 'api.moonshot.ai' ||
    isOfficialMimoHost(host)
  ) {
    endpointRoot =
      lowerPath === '' ||
      lowerPath === '/anthropic' ||
      lowerPath.startsWith('/anthropic/') ||
      lowerPath === '/api/anthropic' ||
      lowerPath.startsWith('/api/anthropic/') ||
      lowerPath === '/api/v1' ||
      lowerPath.startsWith('/api/v1/')
        ? '/v1'
        : stripStandardSuffix(pathWithoutTrailingSlash);
  } else if (host === 'api.kimi.com') {
    if (
      lowerPath === '' ||
      lowerPath === '/anthropic' ||
      lowerPath.startsWith('/anthropic/') ||
      lowerPath === '/api/anthropic' ||
      lowerPath.startsWith('/api/anthropic/') ||
      lowerPath === '/api/v1' ||
      lowerPath.startsWith('/api/v1/')
    ) {
      endpointRoot = '/v1';
    } else if (
      lowerPath === '/coding' ||
      lowerPath === '/coding/v1' ||
      lowerPath === '/coding/anthropic' ||
      lowerPath.startsWith('/coding/anthropic/')
    ) {
      endpointRoot = '/coding/v1';
    } else {
      endpointRoot = stripStandardSuffix(pathWithoutTrailingSlash);
    }
  } else if (url.port === '11434' && pathWithoutTrailingSlash === '' && !url.search) {
    endpointRoot = '/v1';
  } else {
    endpointRoot = stripStandardSuffix(pathWithoutTrailingSlash);
  }

  url.pathname = endpointRoot.replace(/\/+$/u, '') || '/';
  url.hash = '';
  return url.toString().replace(/\/+$/u, '');
};

/**
 * Build an OpenAI-compatible `/models` endpoint URL.
 */
export const buildOpenAiCompatibleModelsUrl = (baseUrl: string): string => {
  const url = new URL(resolveOpenAiCompatibleBaseUrl(baseUrl));
  const root = url.pathname.replace(/\/+$/u, '');
  url.pathname = `${root}/models`;
  url.hash = '';
  return url.toString();
};

export const providerSupportsOpenAiResponses = (args: {
  providerType?: string | null;
  baseUrl?: string | null;
  supportsOpenAIResponses?: boolean | null;
}): boolean => {
  const record = getProviderProtocolRecord(args.providerType);
  if (record && !record.allowed_protocols.includes('openai_responses')) {
    return false;
  }
  if (args.supportsOpenAIResponses === true) return true;
  if (resolvesToOfficialOpenAi(args.providerType, args.baseUrl)) return true;
  if (normalize(args.providerType) === 'openai') return false;
  return record?.supports_openai_responses === true;
};

export const getAllowedProtocolsForProviderType = (providerType?: string | null): ApiProtocol[] => {
  const record = getProviderProtocolRecord(providerType);
  return record?.allowed_protocols?.length ? record.allowed_protocols : OPENAI_COMPATIBLE_PROTOCOLS;
};

export const resolvePreferredProtocol = (args: {
  providerType?: string | null;
  adapter?: string | null;
  baseUrl?: string | null;
  supportsOpenAIResponses?: boolean | null;
  model?: string | null;
}): ApiProtocol => {
  // 官方 Anthropic / Gemini 端点只说原生协议：用户把 Base URL 填成官方主机、
  // 但 providerType 误配为 custom/openai 时，仍返回 native。
  const officialNativeProtocol = resolveOfficialNativeProtocol(args.baseUrl);
  if (officialNativeProtocol) {
    return officialNativeProtocol;
  }

  const normalizedProvider = normalize(args.providerType);
  const record = getProviderProtocolRecord(args.providerType);
  const allowed = getAllowedProtocolsForProviderType(args.providerType);

  // 非官方域名门控：当注册表声明了 official_hosts 且配置了非官方 baseUrl（代理/中转），
  // 默认回落 openai_chat_completions（与后端 protocol.ts 对齐），避免把第三方代理强切到 Responses 或专有原生端点。
  const hasExplicitBaseUrl = normalizeBaseUrlForProtocolRegistry(args.baseUrl) !== '';
  const hasOfficialHosts = Boolean(record?.official_hosts && record.official_hosts.length > 0);
  if (hasOfficialHosts && hasExplicitBaseUrl && !isOfficialHostForProvider(args.providerType, args.baseUrl)) {
    if (allowed.includes('openai_chat_completions')) {
      return 'openai_chat_completions';
    }
  }

  // nativeProtocolForModelAdapter 仅对 official === true 供应商生效：
  // 解锁 openrouter / custom / general 的 anthropic_messages 与 google_generate_content
  // 绝不得静默切走存量 openai_chat_completions 配置。
  if (record?.official === true) {
    const normalizedAdapter = normalize(args.adapter);
    const nativeProtocol =
      normalizedAdapter === 'anthropic' || normalizedAdapter === 'claude'
        ? 'anthropic_messages'
        : normalizedAdapter === 'google' || normalizedAdapter === 'gemini'
          ? 'google_generate_content'
          : undefined;
    if (nativeProtocol && allowed.includes(nativeProtocol)) {
      return nativeProtocol;
    }
  }

  // 官方 api.openai.com 端点默认优先 Responses（即便 providerType 为 custom/general）。
  if (resolvesToOfficialOpenAi(args.providerType, args.baseUrl) && allowed.includes('openai_responses')) {
    return 'openai_responses';
  }

  // supportsOpenAIResponses=true 仅表示支持/可选 Responses，绝不覆盖注册表 default_protocol。
  let resolved: ApiProtocol =
    record?.default_protocol && allowed.includes(record.default_protocol)
      ? record.default_protocol
      : (allowed.find((protocol) => protocol === 'openai_chat_completions') ?? allowed[0] ?? 'openai_chat_completions');

  // 模型级门控（DeepSeek V3.x / Doubao 旧机型 / Qwen 非白名单 / Mistral Magistral 回落 CC）。
  if (resolved === 'openai_responses' && args.model && allowed.includes('openai_chat_completions')) {
    if (!modelSupportsOpenAiResponsesForProvider(normalizedProvider, args.model, args.baseUrl)) {
      resolved = 'openai_chat_completions';
    }
  }

  return resolved;
};
