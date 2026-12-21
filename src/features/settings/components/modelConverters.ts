/**
 * 模型配置转换函数
 * 从 Settings.tsx 提取
 */

import { ModelProfile, VendorConfig, ApiConfig, type ApiProtocol, type ModelAdapter } from '@/types';
import {
  deepseekModelSupportsOpenaiResponses,
  doubaoModelSupportsOpenaiResponses,
  getAllowedProtocolsForProviderType,
  inferProviderTypeFromBaseUrl,
  mistralModelSupportsOpenaiResponses,
  modelSupportsOpenAiResponsesForProvider,
  PROVIDER_DEFAULT_BASE_URL,
  providerSupportsOpenAiResponses,
  qwenModelSupportsOpenaiResponses,
  resolveOfficialNativeProtocol,
  resolvePreferredProtocol,
} from '@/utils/providerProtocolRegistry';

const OPENAI_COMPATIBLE_PROTOCOLS: ApiProtocol[] = ['openai_chat_completions', 'openai_responses'];
const ANTHROPIC_COMPATIBLE_ADAPTERS = new Set([
  '',
  'general',
  'openai',
  'anthropic',
  'claude',
  'minimax',
  'zhipu',
  'moonshot',
  'kimi',
  'mimo',
]);
const ANTHROPIC_NATIVE_PROVIDERS = new Set(['anthropic', 'minimax', 'zhipu', 'moonshot', 'mimo']);
const GOOGLE_COMPATIBLE_ADAPTERS = new Set(['', 'general', 'google', 'gemini']);

export {
  doubaoModelSupportsOpenaiResponses,
  inferProviderTypeFromBaseUrl,
  mistralModelSupportsOpenaiResponses,
  PROVIDER_DEFAULT_BASE_URL,
  qwenModelSupportsOpenaiResponses,
};

/**
 * DeepSeek 官方 Responses API 模型级门控（与后端 deepseekModelSupportsOpenaiResponses
 * 保持一致）：委托至 providerProtocolRegistry 单一事实源。
 */
export const deepseekModelSupportsResponses = (model?: string | null): boolean =>
  deepseekModelSupportsOpenaiResponses(model);

export const defaultOpenAiCompatibleProtocol = (args: {
  providerType?: string | null;
  adapter?: string | null;
  model?: string | null;
  baseUrl?: string | null;
  supportsOpenAIResponses?: boolean | null;
}): ApiProtocol =>
  resolvePreferredProtocol({
    providerType: args.providerType,
    adapter: args.adapter,
    baseUrl: args.baseUrl,
    supportsOpenAIResponses: args.supportsOpenAIResponses,
    model: args.model,
  });

export const getAllowedApiProtocolsForProviderType = (providerType?: string | null): ApiProtocol[] =>
  getAllowedProtocolsForProviderType(providerType);

export const defaultApiProtocolForProvider = (
  providerType?: string | null,
  options?: { model?: string | null; baseUrl?: string | null; adapter?: string | null; supportsOpenAIResponses?: boolean | null }
): ApiProtocol => {
  const allowed = getAllowedApiProtocolsForProviderType(providerType);
  const preferred = defaultOpenAiCompatibleProtocol({
    providerType,
    baseUrl: options?.baseUrl,
    model: options?.model,
    adapter: options?.adapter,
    supportsOpenAIResponses: options?.supportsOpenAIResponses,
  });
  if (allowed.includes(preferred)) {
    return preferred;
  }
  // 官方 Anthropic/Gemini host 只说原生协议：providerType 误配为 custom/openai 时
  // allowed 只含 OpenAI 兼容协议，不得据此把 resolvePreferredProtocol 已选出的官方
  // 原生协议钳回 allowed[0]（openai_chat_completions）。中转/代理 host 不会命中
  // resolveOfficialNativeProtocol，仍按 allowed 兜底。
  if (preferred === resolveOfficialNativeProtocol(options?.baseUrl)) {
    return preferred;
  }
  return allowed[0] ?? 'openai_chat_completions';
};

export const normalizeApiProtocolForProviderType = (
  explicitProtocol?: ApiProtocol | null,
  providerType?: string | null,
  options?: { model?: string | null; baseUrl?: string | null; adapter?: string | null; supportsOpenAIResponses?: boolean | null }
): ApiProtocol => {
  // 官方 Anthropic/Gemini host 无条件走原生协议（与 resolvePreferredProtocol 对齐）：
  // 显式协议可能是旧版钳制后持久化的 openai_chat_completions，按官方 host 纠正。
  const officialNativeProtocol = resolveOfficialNativeProtocol(options?.baseUrl);
  if (officialNativeProtocol) {
    return officialNativeProtocol;
  }
  const allowed = getAllowedApiProtocolsForProviderType(providerType);
  if (explicitProtocol && allowed.includes(explicitProtocol)) {
    return explicitProtocol;
  }
  return defaultApiProtocolForProvider(providerType, options);
};

export const getAllowedApiProtocolsForModelAdapter = (
  adapter?: string | null,
  options?: {
    providerType?: string | null;
    baseUrl?: string | null;
    supportsOpenAIResponses?: boolean | null;
    model?: string | null;
  }
): ApiProtocol[] => {
  const normalized = (adapter ?? '').trim().toLowerCase() as ModelAdapter | '';
  const nativeProtocol: ApiProtocol | undefined =
    normalized === 'anthropic'
      ? 'anthropic_messages'
      : normalized === 'google'
        ? 'google_generate_content'
        : undefined;

  // Without host context return the complete adapter capability list so the
  // settings UI can display unavailable protocols as disabled options.
  if (!options) {
    if (nativeProtocol) {
      return [nativeProtocol, ...OPENAI_COMPATIBLE_PROTOCOLS];
    }
    if (['minimax', 'zhipu', 'moonshot', 'mimo'].includes(normalized)) {
      return [...OPENAI_COMPATIBLE_PROTOCOLS, 'anthropic_messages'];
    }
    if (normalized === 'general' || normalized === '' || normalized === 'openai') {
      return [...OPENAI_COMPATIBLE_PROTOCOLS, 'anthropic_messages', 'google_generate_content'];
    }
    return OPENAI_COMPATIBLE_PROTOCOLS;
  }

  // 官方 Anthropic/Gemini host 只说原生协议：即使 providerType 误配为 custom/openai，
  // 可选项也只暴露原生协议，保证 normalize/default 不会把官方端点钳回 OpenAI 兼容路由。
  const officialNativeProtocol = resolveOfficialNativeProtocol(options.baseUrl);
  if (officialNativeProtocol) {
    return [officialNativeProtocol];
  }

  const normalizedProvider = (options.providerType ?? '').trim().toLowerCase();
  const providerProtocols = getAllowedApiProtocolsForProviderType(options.providerType);

  // 单原生协议官方供应商（如 anthropic、google/gemini）直接返回其唯一允许协议。
  if (providerProtocols.length === 1) {
    return [...providerProtocols];
  }

  const isCustomOrGeneralProvider =
    normalizedProvider === 'custom' || normalizedProvider === 'general' || normalizedProvider === '';
  const responsesSupported =
    (isCustomOrGeneralProvider ||
      providerSupportsOpenAiResponses({
        providerType: options.providerType,
        baseUrl: options.baseUrl,
        supportsOpenAIResponses: options.supportsOpenAIResponses,
      })) &&
    modelSupportsOpenAiResponsesForProvider(options.providerType, options.model, options.baseUrl);

  const filtered = providerProtocols.filter((protocol) => {
    if (protocol === 'openai_responses') {
      return responsesSupported;
    }
    if (protocol === 'anthropic_messages') {
      return (
        ANTHROPIC_NATIVE_PROVIDERS.has(normalizedProvider) ||
        ANTHROPIC_COMPATIBLE_ADAPTERS.has(normalized)
      );
    }
    if (protocol === 'google_generate_content') {
      return (
        normalizedProvider === 'google' ||
        normalizedProvider === 'gemini' ||
        GOOGLE_COMPATIBLE_ADAPTERS.has(normalized)
      );
    }
    return true;
  });

  return filtered.length > 0 ? filtered : ['openai_chat_completions'];
};

export const defaultApiProtocolForModelAdapter = (
  adapter?: string | null,
  options?: { providerType?: string | null; model?: string | null; baseUrl?: string | null; supportsOpenAIResponses?: boolean | null }
): ApiProtocol => {
  const allowed = getAllowedApiProtocolsForModelAdapter(adapter, options);
  const preferred = defaultOpenAiCompatibleProtocol({
    adapter,
    providerType: options?.providerType,
    model: options?.model,
    baseUrl: options?.baseUrl,
    supportsOpenAIResponses: options?.supportsOpenAIResponses,
  });
  if (allowed.includes(preferred)) {
    return preferred;
  }
  return allowed[0] ?? 'openai_chat_completions';
};

export const normalizeApiProtocolForModelAdapter = (
  explicitProtocol?: ApiProtocol | null,
  adapter?: string | null,
  providerType?: string | null,
  options?: { model?: string | null; baseUrl?: string | null; supportsOpenAIResponses?: boolean | null }
): ApiProtocol => {
  const allowed = getAllowedApiProtocolsForModelAdapter(adapter, {
    providerType,
    baseUrl: options?.baseUrl,
    supportsOpenAIResponses: options?.supportsOpenAIResponses,
    model: options?.model,
  });
  if (explicitProtocol && allowed.includes(explicitProtocol)) {
    return explicitProtocol;
  }
  const providerDefault = normalizeApiProtocolForProviderType(explicitProtocol, providerType, {
    model: options?.model,
    baseUrl: options?.baseUrl,
    adapter,
    supportsOpenAIResponses: options?.supportsOpenAIResponses,
  });
  if (allowed.includes(providerDefault)) {
    return providerDefault;
  }
  return defaultApiProtocolForModelAdapter(adapter, {
    providerType,
    model: options?.model,
    baseUrl: options?.baseUrl,
    supportsOpenAIResponses: options?.supportsOpenAIResponses,
  });
};

const resolveApiProtocol = (
  explicitProtocol?: ApiProtocol | null,
  providerType?: string | null,
  adapter?: string | null,
  options?: { model?: string | null; baseUrl?: string | null; supportsOpenAIResponses?: boolean | null }
): ApiProtocol => normalizeApiProtocolForModelAdapter(explicitProtocol, adapter, providerType, options);

const isLegacyOpenAiAdapter = (adapter?: string | null) => {
  const normalized = (adapter ?? '').toLowerCase();
  return normalized === '' || normalized === 'openai' || normalized === 'general';
};

const isDeepSeekFamilyModel = (
  model: string,
  providerScope?: string | null,
  providerType?: string | null
) => {
  const lowerModel = model.toLowerCase();
  const lowerScope = (providerScope ?? '').toLowerCase();
  const lowerProvider = (providerType ?? '').toLowerCase();
  if (lowerScope === 'nvidia' || lowerProvider === 'nvidia') {
    return false;
  }
  return lowerModel.includes('deepseek') || lowerScope === 'deepseek' || lowerProvider === 'deepseek';
};

const normalizeDeepSeekModelAdapter = (
  adapter: string | undefined,
  model: string,
  providerScope?: string | null,
  providerType?: string | null
) => {
  if (isLegacyOpenAiAdapter(adapter) && isDeepSeekFamilyModel(model, providerScope, providerType)) {
    return 'deepseek';
  }
  return adapter ?? 'openai';
};

// 旧档案可只含 status，宿主反序列化时会把缺省的 enabled 补为 true。
export const isModelProfileEnabled = (profile: ModelProfile) =>
  profile.enabled !== false && profile.status?.toLowerCase() !== 'disabled';

export const convertProfileToApiConfig = (profile: ModelProfile, vendor: VendorConfig): ApiConfig => {
  const providerScope = profile.providerScope ?? vendor.providerType;
  const maxTokensLimit =
    profile.maxTokensLimit != null && vendor.maxTokensLimit != null
      ? Math.min(profile.maxTokensLimit, vendor.maxTokensLimit)
      : profile.maxTokensLimit ?? vendor.maxTokensLimit;
  const modelAdapter = normalizeDeepSeekModelAdapter(
    profile.modelAdapter,
    profile.model,
    providerScope,
    vendor.providerType
  );

  return {
    id: profile.id,
    name: profile.label,
    vendorId: vendor.id,
    vendorName: vendor.name,
    providerType: vendor.providerType,
    authMode: vendor.authMode,
    providerScope,
    apiProtocol: resolveApiProtocol(profile.apiProtocol ?? vendor.apiProtocol, vendor.providerType, modelAdapter, {
      model: profile.model,
      baseUrl: vendor.baseUrl,
      supportsOpenAIResponses: vendor.supportsOpenAIResponses,
    }),
    supportsOpenAIResponses: vendor.supportsOpenAIResponses,
    enablePromptCacheKey: vendor.enablePromptCacheKey,
    apiKey: vendor.apiKey ?? '',
    baseUrl: vendor.baseUrl,
    model: profile.model,
    isMultimodal: profile.isMultimodal,
    isReasoning: profile.isReasoning,
    isEmbedding: profile.isEmbedding,
    isReranker: profile.isReranker,
    isImageGeneration: profile.isImageGeneration,
    enabled: isModelProfileEnabled(profile),
    modelAdapter,
    maxOutputTokens: profile.maxOutputTokens ?? 0,
    temperature: profile.temperature ?? 0.7,
    supportsTools: profile.supportsTools ?? false,
    geminiApiVersion: profile.geminiApiVersion ?? 'v1',
    isBuiltin: profile.isBuiltin ?? false,
    isReadOnly: vendor.isReadOnly ?? false,
    reasoningEffort: profile.reasoningEffort,
    thinkingEnabled: profile.thinkingEnabled ?? false,
    thinkingBudget: profile.thinkingBudget,
    includeThoughts: profile.includeThoughts ?? false,
    enableThinking: profile.enableThinking,
    minP: profile.minP,
    topK: profile.topK,
    supportsReasoning: profile.supportsReasoning ?? profile.isReasoning,
    isFavorite: profile.isFavorite,
    headers: vendor.headers,
    maxTokensLimit,
    modelMaxTokensLimit: profile.maxTokensLimit,
    initialEffectiveMaxTokensLimit: maxTokensLimit,
    contextWindow: profile.contextWindow,
    repetitionPenalty: profile.repetitionPenalty,
    reasoningSplit: profile.reasoningSplit,
    effort: profile.effort,
    verbosity: profile.verbosity,
    extraBody: profile.extraBody,
  };
};

export const convertApiConfigToProfile = (api: ApiConfig, vendorId: string): ModelProfile => {
  const providerScope = api.providerScope ?? api.providerType;
  const modelAdapter = normalizeDeepSeekModelAdapter(
    api.modelAdapter,
    api.model,
    providerScope,
    api.providerType
  );

  return {
    id: api.id,
    vendorId,
    label: api.name,
    model: api.model,
    providerScope,
    apiProtocol: api.apiProtocol == null ? undefined : resolveApiProtocol(api.apiProtocol, api.providerType, modelAdapter, {
      model: api.model,
      baseUrl: api.baseUrl,
      supportsOpenAIResponses: api.supportsOpenAIResponses,
    }),
    modelAdapter,
    isMultimodal: api.isMultimodal,
    isReasoning: api.isReasoning,
    isEmbedding: api.isEmbedding,
    isReranker: api.isReranker,
    isImageGeneration: api.isImageGeneration,
    supportsTools: api.supportsTools,
    supportsReasoning: api.supportsReasoning ?? api.isReasoning,
    isFavorite: api.isFavorite,
    status: api.enabled ? 'enabled' : 'disabled',
    enabled: api.enabled,
    maxOutputTokens: api.maxOutputTokens,
    temperature: api.temperature,
    reasoningEffort: api.reasoningEffort,
    thinkingEnabled: api.thinkingEnabled,
    thinkingBudget: api.thinkingBudget,
    includeThoughts: api.includeThoughts,
    enableThinking: api.enableThinking,
    minP: api.minP,
    topK: api.topK,
    geminiApiVersion: api.geminiApiVersion,
    isBuiltin: api.isBuiltin,
    isReadOnly: api.isReadOnly,
    maxTokensLimit:
      api.maxTokensLimit === api.initialEffectiveMaxTokensLimit
        ? api.modelMaxTokensLimit
        : api.maxTokensLimit,
    contextWindow: api.contextWindow,
    repetitionPenalty: api.repetitionPenalty,
    reasoningSplit: api.reasoningSplit,
    effort: api.effort,
    verbosity: api.verbosity,
    extraBody: api.extraBody,
  };
};

export const normalizeBaseUrl = (url: string) => url.trim().replace(/\/+$/, '');

export const providerTypeFromConfig = (providerType?: string | null, adapter?: string | null) => {
  if (providerType) return providerType;
  if (!adapter) return 'openai';
  if (adapter === 'qwen') return 'qwen';
  if (adapter === 'deepseek') return 'deepseek';
  if (adapter === 'zhipu') return 'zhipu';
  if (adapter === 'doubao') return 'doubao';
  if (adapter === 'moonshot') return 'moonshot';
  if (adapter === 'grok') return 'grok';
  if (adapter === 'google') return 'google';
  if (adapter === 'anthropic') return 'anthropic';
  if (adapter === 'minimax') return 'minimax';
  if (adapter === 'ernie') return 'ernie';
  if (adapter === 'mistral') return 'mistral';
  if (adapter === 'nvidia') return 'nvidia';
  if (adapter === 'mimo') return 'mimo';
  return 'openai';
};
