/**
 * 供应商请求准备（model2_pipeline.rs PreparedProviderRequest /
 * merge_configured_provider_headers / prepare_plain_provider_request_scoped）。
 */
import {
  clampPromptCacheKey, isQwenCacheWhitelistedModel, prepareRemoteImages,
  type CacheRetention, type LlmAdapterService, type LlmCodexAuthService,
  type ProviderAdapter, type ProviderRequest,
  type PreparedProviderRequest as CodexPreparedRequest,
} from '../../llm-providers/api.ts';
import type { ApiConfig } from '../api.ts';
import { AppError } from '../../../platform/errors/api.ts';
import type { JsonValue } from '../../../platform/errors/api.ts';
import { normalizeDeepseekChatRequest } from './adapters/deepseek.ts';
import { normalizeErnieChatRequest } from './adapters/ernie.ts';
import { isMistralChatDialectConfig, normalizeMistralChatRequest } from './adapters/mistral.ts';
import { buildMoonshotPromptCacheOptions } from './adapters/moonshot.ts';
import {
  VENDOR_ID, PROVIDER_TYPE, TASK_SESSION_ID, identityHeaders, isOpencodeGoConfig,
  sessionHeaderValue, userAgent,
} from './opencode_go.ts';
import {
  providerAcceptsPromptCacheKey, providerCacheAffinityHeader, stablePromptCacheKey,
} from './prompt_cache.ts';
import {
  baseUrlHost, effectiveApiProtocolForConfig, isOfficialDashScopeHost,
  isOfficialHostForProvider, isOfficialMimoHost, isOfficialMoonshotHost,
  isOpenaiCodexOAuth, normalizeProviderValue, rewriteVendorBaseUrlForProtocol,
} from './protocol.ts';
import { removeKey } from './json_map.ts';

type JsonObject = { [key: string]: JsonValue };

/** 与 package.json 对齐的 DeepStudent 版本（身份头前缀）。 */
export const APP_VERSION = '0.11.0';

export interface PreparedProviderRequest {
  url: string;
  headers: [string, string][];
  body: JsonValue;
  codex: boolean;
  opencodeGo: boolean;
}

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonObject : null;
}

function readCacheRetention(body: JsonValue): CacheRetention | undefined {
  const obj = asObject(body);
  const raw = obj?.cache_retention ?? obj?.cacheRetention;
  if (typeof raw !== 'string') return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === 'none' || lower === 'short' || lower === 'long') return lower;
  return undefined;
}

function stripChatCacheControl(body: JsonObject): void {
  removeKey(body, 'cache_control');
  const messages = body.messages;
  if (Array.isArray(messages)) {
    for (const msg of messages) {
      const msgObj = asObject(msg);
      if (!msgObj) continue;
      removeKey(msgObj, 'cache_control');
      if (Array.isArray(msgObj.content)) {
        for (const part of msgObj.content) {
          const partObj = asObject(part);
          if (partObj) removeKey(partObj, 'cache_control');
        }
      }
    }
  }
  const tools = body.tools;
  if (Array.isArray(tools)) {
    for (const tool of tools) {
      const toolObj = asObject(tool);
      if (!toolObj) continue;
      removeKey(toolObj, 'cache_control');
      const fn = asObject(toolObj.function);
      if (fn) removeKey(fn, 'cache_control');
    }
  }
}

function hasCacheableMessageContent(message: JsonObject): boolean {
  if (typeof message.content === 'string') return message.content !== '';
  if (!Array.isArray(message.content) || message.content.length === 0) return false;
  for (let i = message.content.length - 1; i >= 0; i -= 1) {
    const part = asObject(message.content[i]);
    if (!part) continue;
    const partType = typeof part.type === 'string' ? part.type : '';
    if (partType === 'thinking' || partType === 'redacted_thinking') continue;
    return true;
  }
  return false;
}

function markMessageCacheControl(message: JsonObject, marker: JsonObject): void {
  if (typeof message.content === 'string') {
    if (message.content === '') return;
    message.content = [{ type: 'text', text: message.content, cache_control: structuredClone(marker) }];
    return;
  }
  if (!Array.isArray(message.content) || message.content.length === 0) return;
  for (let i = message.content.length - 1; i >= 0; i -= 1) {
    const part = asObject(message.content[i]);
    if (!part) continue;
    const partType = typeof part.type === 'string' ? part.type : '';
    if (partType === 'thinking' || partType === 'redacted_thinking') continue;
    part.cache_control = structuredClone(marker);
    return;
  }
}

function applyChatCacheControlPolicy(
  body: JsonObject,
  config: ApiConfig,
  effectiveBaseUrl: string,
  cacheRetention: CacheRetention,
): boolean {
  stripChatCacheControl(body);
  if (cacheRetention === 'none') return false;

  const host = baseUrlHost(effectiveBaseUrl);
  const provider = normalizeProviderValue(config.providerType);
  const modelLower = config.model.trim().toLowerCase();
  const isDashScope = isOfficialDashScopeHost(host) || (provider === 'qwen' && host === '');
  const isOpenRouter = host === 'openrouter.ai' || (provider === 'openrouter' && host === '');

  let mode: 'none' | 'qwen_2' | 'anthropic_3' = 'none';
  if (isDashScope && isQwenCacheWhitelistedModel(config.model)) {
    mode = 'qwen_2';
  } else if (isOpenRouter) {
    if (modelLower.startsWith('anthropic/')) mode = 'anthropic_3';
    else if (modelLower.startsWith('qwen/') && isQwenCacheWhitelistedModel(config.model)) mode = 'qwen_2';
  }
  if (mode === 'none') return false;

  const marker: JsonObject = mode === 'anthropic_3' && cacheRetention === 'long'
    ? { type: 'ephemeral', ttl: '1h' }
    : { type: 'ephemeral' };

  if (mode === 'anthropic_3' && Array.isArray(body.tools) && body.tools.length > 0) {
    const lastTool = asObject(body.tools[body.tools.length - 1]);
    if (lastTool) lastTool.cache_control = structuredClone(marker);
  }

  if (Array.isArray(body.messages) && body.messages.length > 0) {
    let lastSystem: JsonObject | null = null;
    for (let i = body.messages.length - 1; i >= 0; i -= 1) {
      const msg = asObject(body.messages[i]);
      if (!msg) continue;
      if ((msg.role === 'system' || msg.role === 'developer') && hasCacheableMessageContent(msg)) {
        lastSystem = msg;
        break;
      }
    }
    let lastConversationMsg: JsonObject | null = null;
    for (let i = body.messages.length - 1; i >= 0; i -= 1) {
      const msg = asObject(body.messages[i]);
      if (!msg) continue;
      if ((msg.role === 'user' || msg.role === 'assistant') && hasCacheableMessageContent(msg)) {
        lastConversationMsg = msg;
        break;
      }
    }
    if (lastSystem !== null) markMessageCacheControl(lastSystem, marker);
    if (lastConversationMsg !== null) markMessageCacheControl(lastConversationMsg, marker);
    if (mode === 'anthropic_3' && asObject(body.messages.at(-1))?.role === 'tool') {
      body.cache_control = structuredClone(marker);
    }
  }
  return true;
}

/** Async manager boundary: remote images and OAuth belong to the shared L01 runtime. */
export async function prepareProviderRequest(
  adapters: Pick<LlmAdapterService, 'prepareRemoteImages'>, codex: LlmCodexAuthService | undefined, adapter: ProviderAdapter,
  config: ApiConfig, body: JsonValue, apiKey: string | null, sessionId: string | null,
  buildErrorContext: string, agentSessionId: string | null = null,
): Promise<{ request: PreparedProviderRequest; codexRequest: CodexPreparedRequest | null }> {
  if (isOpenaiCodexOAuth(config) && codex !== undefined) {
    const request = await codex.prepareRequest(adapter,
      { ...config, effectiveApiProtocol: effectiveApiProtocolForConfig(config) }, body,
      { apiKeyOverride: apiKey, sessionId, buildErrorContext });
    return { request: { ...request, codex: true, opencodeGo: false }, codexRequest: request };
  }
  const preparedBody = await (adapters.prepareRemoteImages ?? prepareRemoteImages)(body);
  return { request: preparePlainProviderRequest(adapter, config, preparedBody, apiKey, sessionId,
    buildErrorContext, agentSessionId), codexRequest: null };
}

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export function preparedFromProvider(request: ProviderRequest): PreparedProviderRequest {
  return {
    url: request.url,
    headers: request.headers.map(([name, value]) => [name, value]),
    body: request.body,
    codex: false,
    opencodeGo: false,
  };
}

/** 追加供应商自定义头；同名（大小写不敏感）由传输层胜出。 */
export function appendProviderHeaderIfAbsent(
  headers: [string, string][],
  name: string,
  value: string,
): void {
  if (!HEADER_NAME.test(name)) return;
  if (/[\r\n\0]/.test(value)) return;
  const lower = name.toLowerCase();
  if (headers.some(([existing]) => existing.toLowerCase() === lower)) return;
  headers.push([lower, value]);
}

export function mergeConfiguredProviderHeaders(
  request: PreparedProviderRequest,
  configuredHeaders: Record<string, string> | null | undefined,
): void {
  if (configuredHeaders === null || configuredHeaders === undefined) return;
  for (const [name, value] of Object.entries(configuredHeaders)) {
    appendProviderHeaderIfAbsent(request.headers, name, value);
  }
}

/**
 * 非 Codex-OAuth 配置的同步请求准备。OpenCode Go 只允许 Agent 对话使用，
 * 非 Agent 调用照常放行但使用任务会话标识。
 */
export function preparePlainProviderRequest(
  adapter: ProviderAdapter,
  config: ApiConfig,
  requestBody: JsonValue,
  apiKeyOverride: string | null,
  sessionId: string | null,
  buildErrorContext: string,
  agentSessionId: string | null = null,
): PreparedProviderRequest {
  void buildErrorContext;
  if (isOpenaiCodexOAuth(config)) {
    throw AppError.configuration('OpenAI Codex OAuth 请求必须经由 LLMManager 准备');
  }
  const effectiveProtocol = effectiveApiProtocolForConfig(config);
  const effectiveBaseUrl = rewriteVendorBaseUrlForProtocol(config.providerType, config.baseUrl, effectiveProtocol);
  const effectiveConfig = effectiveBaseUrl === config.baseUrl ? config : { ...config, baseUrl: effectiveBaseUrl };

  const opencodeGoSession = isOpencodeGoConfig(effectiveConfig)
    ? (agentSessionId === null ? null : sessionHeaderValue(agentSessionId))
      ?? (sessionId === null ? null : sessionHeaderValue(sessionId))
      ?? TASK_SESSION_ID
    : null;

  const explicitRetention = readCacheRetention(requestBody);
  const effectiveRetention: CacheRetention = explicitRetention ?? 'short';
  const shapedBody = structuredClone(requestBody);
  const shapedObj = asObject(shapedBody);
  let allowChatCacheControl = false;

  if (shapedObj !== null) {
    const hasCallerExplicitOpenAiCacheParam =
      (shapedObj.prompt_cache_retention !== undefined && shapedObj.prompt_cache_retention !== null)
      || (shapedObj.prompt_cache_options !== undefined && shapedObj.prompt_cache_options !== null);
    // Moonshot K3/K3.1 prompt_cache_options (Chat + Responses) whenever caching is active on official hosts.
    const host = baseUrlHost(effectiveBaseUrl);
    const provider = normalizeProviderValue(effectiveConfig.providerType);
    const isOfficialMoonshot = (provider === 'moonshot' || provider === 'kimi' || isOfficialMoonshotHost(host))
      && isOfficialHostForProvider('moonshot', effectiveBaseUrl);
    if (
      isOfficialMoonshot
      && (effectiveProtocol === 'openai_chat_completions' || effectiveProtocol === 'openai_responses')
      && effectiveRetention !== 'none'
      && !Object.prototype.hasOwnProperty.call(shapedObj, 'prompt_cache_options')
    ) {
      const moonshotCacheOpts = buildMoonshotPromptCacheOptions(effectiveConfig.model, effectiveRetention);
      if (moonshotCacheOpts !== null) shapedObj.prompt_cache_options = moonshotCacheOpts as JsonValue;
    }

    const isMimo = provider === 'mimo'
      || normalizeProviderValue(effectiveConfig.providerScope) === 'mimo'
      || normalizeProviderValue(effectiveConfig.modelAdapter) === 'mimo'
      || isOfficialMimoHost(host)
      || effectiveConfig.model.trim().toLowerCase().startsWith('mimo-v');
    if (
      isMimo
      && Object.prototype.hasOwnProperty.call(shapedObj, 'tool_choice')
      && shapedObj.tool_choice !== undefined
      && shapedObj.tool_choice !== 'auto'
    ) {
      shapedObj.tool_choice = 'auto';
    }

    if (effectiveProtocol === 'openai_chat_completions') {
      allowChatCacheControl = applyChatCacheControlPolicy(
        shapedObj,
        effectiveConfig,
        effectiveBaseUrl,
        effectiveRetention,
      );
    }
    if (explicitRetention !== undefined || !hasCallerExplicitOpenAiCacheParam) {
      shapedObj.cache_retention = effectiveRetention;
    }
  }

  const apiKey = apiKeyOverride ?? effectiveConfig.apiKey;
  const providerRequest = adapter.buildRequest(effectiveBaseUrl, apiKey, effectiveConfig.model, shapedBody);
  const prepared = preparedFromProvider(providerRequest);

  normalizeDeepseekChatRequest(prepared.body, effectiveConfig);
  normalizeErnieChatRequest(prepared.body, effectiveConfig);
  if (effectiveProtocol === 'openai_chat_completions'
    && isMistralChatDialectConfig(effectiveConfig, effectiveBaseUrl)) {
    normalizeMistralChatRequest(prepared.body);
  }
  if (effectiveProtocol === 'openai_chat_completions' && !allowChatCacheControl) {
    const outObj = asObject(prepared.body);
    if (outObj !== null) stripChatCacheControl(outObj);
  }

  if (opencodeGoSession !== null) {
    for (const [name, value] of identityHeaders(opencodeGoSession, APP_VERSION)) {
      appendProviderHeaderIfAbsent(prepared.headers, name, value);
    }
    prepared.opencodeGo = true;
  } else if (effectiveRetention !== 'none') {
    const affinityHeader = providerCacheAffinityHeader(
      effectiveConfig.providerType,
      effectiveBaseUrl,
      agentSessionId ?? sessionId,
    );
    if (affinityHeader !== null) {
      for (const [name, value] of Object.entries(affinityHeader)) {
        appendProviderHeaderIfAbsent(prepared.headers, name, value);
      }
    }
  }
  mergeConfiguredProviderHeaders(prepared, effectiveConfig.headers);

  const outBody = asObject(prepared.body);
  if (outBody !== null) {
    if (effectiveRetention === 'none') {
      removeKey(outBody, 'prompt_cache_key');
    } else if (providerAcceptsPromptCacheKey(effectiveConfig)) {
      if (!Object.prototype.hasOwnProperty.call(outBody, 'prompt_cache_key')) {
        outBody.prompt_cache_key = clampPromptCacheKey(stablePromptCacheKey(sessionId));
      } else if (typeof outBody.prompt_cache_key === 'string') {
        outBody.prompt_cache_key = clampPromptCacheKey(outBody.prompt_cache_key);
      }
    } else {
      removeKey(outBody, 'prompt_cache_key');
    }
  }
  return prepared;
}

/** OpenCode Go identity 常量在测试/调用方共享。 */
export { VENDOR_ID, PROVIDER_TYPE, userAgent };
