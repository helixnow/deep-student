import type { JsonObject, JsonValue, PluginLogger, ProviderAdapter, ProviderRequest, StreamEvent } from '../../api.ts';
import { rustTrim } from '../../../../platform/util/portable.ts';
import { extractStreamDataPayload } from '../../../../platform/util/portable.ts';
import { array, asciiLowercase, object, string, field, i64At, parseJson } from '../json.ts';
import { cloneProviderToolCall } from '../tool-call-values.ts';
import { removeKey } from '../json_map.ts';
import {
  clampPromptCacheKey, isArkHost, isDashScopeHost, isGpt56OrNewerModel,
  isMimoHost, isMiniMaxHost, isMoonshotHost, isMoonshotK3OrNewerModel, isOllamaUrl,
  isQwenCacheWhitelistedModel, normalizeCacheRetention, safeParseUrl,
} from './provider-utils.ts';

export interface SanitizeOpenaiRequestOptions {
  /** Preserve the automatic breakpoint on OpenRouter Anthropic requests. */
  preserveTopLevelCacheControl?: boolean;
  /** Preserve block-level `cache_control` on messages/tools (OpenRouter anthropic/qwen, whitelisted Qwen CC). */
  preserveBlockCacheControl?: boolean;
  /** Preserve top-level `prompt_cache_options` (Moonshot CC, OpenAI Responses). */
  preservePromptCacheOptions?: boolean;
  /** Preserve `prompt_cache_breakpoint` on message parts (whitelisted DashScope/OpenAI Responses). */
  preservePromptCacheBreakpoint?: boolean;
  /** Preserve already-flat Responses function tools (`{ type: 'function', name, parameters }`). */
  allowFlatFunctionTools?: boolean;
}

function normalizeOllamaRootBaseUrlFromParsed(baseUrl: string, parsedUrl: URL | null): string {
  if (!parsedUrl) return baseUrl;
  if (parsedUrl.port === '11434' && (parsedUrl.pathname === '' || parsedUrl.pathname === '/') && !parsedUrl.href.includes('?')) {
    const prevPath = parsedUrl.pathname;
    parsedUrl.pathname = '/v1';
    const normalized = parsedUrl.href.replace(/\/+$/, '');
    parsedUrl.pathname = prevPath;
    return normalized;
  }
  return baseUrl;
}

export function normalizeOllamaRootBaseUrl(baseUrl: string): string {
  return normalizeOllamaRootBaseUrlFromParsed(baseUrl, safeParseUrl(baseUrl));
}

function formatOpenaiEndpointUrl(baseUrl: string, endpoint: string, parsedUrl: URL | null): string {
  const base = normalizeOllamaRootBaseUrlFromParsed(baseUrl, parsedUrl);
  const tailStart = base.search(/[?#]/);
  const path = (tailStart < 0 ? base : base.slice(0, tailStart)).replace(/\/+$/, '');
  const tail = tailStart < 0 ? '' : base.slice(tailStart);
  const suffix = `/${endpoint.replace(/^\/+|\/+$/g, '')}`;
  const lower = asciiLowercase(path);
  if (lower.endsWith(asciiLowercase(suffix))) return path + tail;
  const existing = ['/chat/completions', '/responses'].find(candidate => lower.endsWith(candidate));
  return (existing ? path.slice(0, -existing.length) : path) + suffix + tail;
}

export function openaiEndpointUrl(baseUrl: string, endpoint: string): string {
  return formatOpenaiEndpointUrl(baseUrl, endpoint, safeParseUrl(baseUrl));
}

export function isOfficialEndpoint(baseUrl: string, host: string): boolean {
  const url = safeParseUrl(baseUrl);
  return url !== null && asciiLowercase(url.hostname) === host;
}

function urlSupportsStreamIncludeUsage(url: URL, host: string): boolean {
  if (host === 'api.openai.com') return true;
  if (isDashScopeHost(host)) return true;
  if (isArkHost(host)) return true;
  if (host === 'qianfan.baidubce.com') return true;
  if (isMoonshotHost(host)) return true;
  if (isMiniMaxHost(host)) return true;
  if (isMimoHost(host)) return true;
  if (isOllamaUrl(url)) return true;
  return false;
}

/**
 * Verified allowlist of Chat Completions endpoints where `stream_options: { include_usage: true }`
 * is both supported and safe. Explicitly excludes Zhipu (HTTP 400 / Error 1210), Mistral
 * (HTTP 422 extra_forbidden), xAI Grok, OpenRouter, SiliconFlow, DeepSeek, and NVIDIA NIM.
 */
export function endpointSupportsStreamIncludeUsage(baseUrl: string): boolean {
  const url = safeParseUrl(baseUrl);
  if (!url) return false;
  return urlSupportsStreamIncludeUsage(url, asciiLowercase(url.hostname));
}

function hostAllowsBlockCacheControl(host: string, model: string): boolean {
  const lowerModel = asciiLowercase(rustTrim(model));
  if (host === 'openrouter.ai') {
    return lowerModel.startsWith('anthropic/')
      || (lowerModel.startsWith('qwen/') && isQwenCacheWhitelistedModel(model));
  }
  if (isDashScopeHost(host)) {
    return isQwenCacheWhitelistedModel(model);
  }
  return false;
}

export function isMeaningfulOpenaiToolDelta(value: JsonValue): boolean {
  const obj = object(value);
  if (!obj) return false;
  const fn = object(obj.function);
  const args = fn?.arguments;
  return i64At(obj, 'index') !== undefined && (
    rustTrim(string(obj.id) ?? '') !== '' || rustTrim(string(fn?.name) ?? '') !== ''
    || (args !== undefined && args !== null && (typeof args !== 'string' || args !== ''))
  );
}

function declaresBlankName(tool: JsonValue): boolean {
  const flat = string(field(tool, 'name'));
  const nested = string(field(field(tool, 'function'), 'name'));
  return (flat !== undefined && rustTrim(flat) === '') || (nested !== undefined && rustTrim(nested) === '');
}

function stripCacheFieldsFromMessages(
  messages: JsonValue[],
  preserveBlockCacheControl: boolean,
  preservePromptCacheBreakpoint: boolean,
): void {
  for (const message of messages) {
    const msgObj = object(message);
    if (!msgObj) continue;
    if (!preserveBlockCacheControl) removeKey(msgObj, 'cache_control');
    if (!preservePromptCacheBreakpoint) removeKey(msgObj, 'prompt_cache_breakpoint');
    const content = array(msgObj.content);
    if (!content) continue;
    for (const part of content) {
      const partObj = object(part);
      if (!partObj) continue;
      if (!preserveBlockCacheControl) removeKey(partObj, 'cache_control');
      if (!preservePromptCacheBreakpoint) removeKey(partObj, 'prompt_cache_breakpoint');
    }
  }
}

export function sanitizeOpenaiRequestBody(body: JsonValue, options: SanitizeOpenaiRequestOptions = {}): JsonValue {
  const sanitized = structuredClone(body);
  const obj = object(sanitized);
  if (!obj) return sanitized;
  const preserveBlockCacheControl = options.preserveBlockCacheControl === true;
  const preservePromptCacheOptions = options.preservePromptCacheOptions === true;
  const preservePromptCacheBreakpoint = options.preservePromptCacheBreakpoint === true;

  // max_total_tokens and cache_retention are internal cross-provider hints;
  // strict OpenAI-compatible endpoints (e.g. Mistral) reject unknown top-level fields with HTTP 422.
  removeKey(obj, 'max_total_tokens');
  removeKey(obj, 'cache_retention');
  removeKey(obj, 'cacheRetention');
  if (!options.preserveTopLevelCacheControl) removeKey(obj, 'cache_control');
  if (!preservePromptCacheBreakpoint) removeKey(obj, 'prompt_cache_breakpoint');
  if (!preservePromptCacheOptions) removeKey(obj, 'prompt_cache_options');

  const messages = array(obj.messages);
  if (messages && (!preserveBlockCacheControl || !preservePromptCacheBreakpoint)) {
    stripCacheFieldsFromMessages(messages, preserveBlockCacheControl, preservePromptCacheBreakpoint);
  }

  const seenNames = new Set<string>();
  const tools = array(obj.tools);
  let validNames = new Set<string>();
  if (tools) {
    const cleaned: JsonValue[] = [];
    for (const tool of tools) {
      if (declaresBlankName(tool)) continue;
      const toolObj = object(tool);
      if (toolObj) {
        if (!preserveBlockCacheControl) removeKey(toolObj, 'cache_control');
        if (!preservePromptCacheBreakpoint) removeKey(toolObj, 'prompt_cache_breakpoint');
      }
      if ((string(field(tool, 'type')) ?? 'function') !== 'function') { cleaned.push(tool); continue; }
      const fn = object(field(tool, 'function'));
      if (!fn && options.allowFlatFunctionTools === true && toolObj) {
        const flatName = rustTrim(string(toolObj.name) ?? '');
        if (!flatName || seenNames.has(flatName)) continue;
        seenNames.add(flatName);
        toolObj.name = flatName;
        if (Object.hasOwn(toolObj, 'strict') && toolObj.strict !== true) removeKey(toolObj, 'strict');
        cleaned.push(tool);
        continue;
      }
      const name = rustTrim(string(fn?.name) ?? '');
      if (!fn || !name || seenNames.has(name)) continue;
      seenNames.add(name);
      fn.name = name;
      if (Object.hasOwn(fn, 'strict') && fn.strict !== true) removeKey(fn, 'strict');
      if (!preserveBlockCacheControl) removeKey(fn, 'cache_control');
      const parameters = object(fn.parameters);
      fn.parameters = parameters ?? { type: 'object', properties: {} };
      if (parameters) {
        if (!Object.hasOwn(parameters, 'type')) parameters.type = 'object';
        if (!Object.hasOwn(parameters, 'properties')) parameters.properties = {};
      }
      cleaned.push(tool);
    }
    // Rust derives the valid-name set from every surviving tool declaration.
    validNames = new Set(cleaned
      .map(tool => string(field(field(tool, 'function'), 'name'))
        ?? (options.allowFlatFunctionTools === true ? string(field(tool, 'name')) : undefined))
      .filter((name): name is string => name !== undefined));
    if (!cleaned.length) { removeKey(obj, 'tools'); removeKey(obj, 'tool_choice'); }
    else obj.tools = cleaned;
  }
  if (Object.hasOwn(obj, 'tool_choice')) {
    const choice = obj.tool_choice!;
    if (typeof choice === 'string' && ['auto', 'none', 'required'].includes(choice)) obj.tool_choice = choice;
    else {
      const type = string(field(choice, 'type')) ?? '';
      const name = rustTrim(string(field(choice, 'name')) ?? string(field(field(choice, 'function'), 'name')) ?? '');
      if (!['function', 'tool'].includes(type) || !validNames.has(name)) removeKey(obj, 'tool_choice');
      else obj.tool_choice = { type: 'function', function: { name } };
    }
  }
  return sanitized;
}

function pushContentPartEvents(events: StreamEvent[], parts: JsonValue[]): void {
  for (const part of parts) {
    if (typeof part === 'string') { if (part) events.push({ type: 'ContentChunk', value: part }); continue; }
    const type = string(field(part, 'type')) ?? 'text';
    if (['thinking', 'think', 'reasoning'].includes(type)) {
      const obj = object(part);
      const thinking = obj && Object.hasOwn(obj, 'thinking') ? obj.thinking : field(part, 'text');
      if (typeof thinking === 'string' && thinking !== '') events.push({ type: 'ReasoningChunk', value: thinking });
      else if (Array.isArray(thinking)) for (const chunk of thinking) {
        const text = string(chunk) ?? string(field(chunk, 'text'));
        if (text) events.push({ type: 'ReasoningChunk', value: text });
      }
    } else {
      const text = string(field(part, 'text'));
      if (text) events.push({ type: 'ContentChunk', value: text });
    }
  }
}

/** providers/mod.rs:82–718. A finish_reason is not a transport terminator. */
export class OpenAIAdapter implements ProviderAdapter {
  _logger?: PluginLogger;
  _sawFinishReason = false;
  _deepseekOfficial = false;
  _pendingDeepseekFailure: JsonValue | undefined;

  constructor(logger?: PluginLogger) { this._logger = logger; }
  requiresExplicitStreamCompletion(): boolean { return true; }
  buildRequest(baseUrl: string, apiKey: string, model: string, body: JsonValue): ProviderRequest {
    const parsedUrl = safeParseUrl(baseUrl);
    const host = parsedUrl ? asciiLowercase(parsedUrl.hostname) : '';
    const isOllama = parsedUrl !== null && isOllamaUrl(parsedUrl);
    const url = formatOpenaiEndpointUrl(baseUrl, 'chat/completions', parsedUrl);
    const key = rustTrim(apiKey);
    const cacheRetention = normalizeCacheRetention(field(body, 'cache_retention') ?? field(body, 'cacheRetention'));
    const preserveBlockCacheControl = cacheRetention !== 'none' && hostAllowsBlockCacheControl(host, model);
    const preserveTopLevelCacheControl = cacheRetention !== 'none'
      && host === 'openrouter.ai'
      && asciiLowercase(rustTrim(model)).startsWith('anthropic/');
    const preservePromptCacheOptions = cacheRetention !== 'none'
      && isMoonshotHost(host)
      && isMoonshotK3OrNewerModel(model);
    const sanitized = sanitizeOpenaiRequestBody(body, {
      preserveTopLevelCacheControl,
      preserveBlockCacheControl,
      preservePromptCacheOptions,
    });
    this._sawFinishReason = false;
    this._deepseekOfficial = host === 'api.deepseek.com';
    this._pendingDeepseekFailure = undefined;
    const obj = object(sanitized);
    if (obj) {
      if (isOllama) {
        for (const message of array(obj.messages) ?? []) {
          const msgObj = object(message);
          if (msgObj && msgObj.role === 'developer') msgObj.role = 'system';
        }
      }
      if (obj.stream === true && parsedUrl !== null && urlSupportsStreamIncludeUsage(parsedUrl, host) && !Object.hasOwn(obj, 'stream_options')) {
        obj.stream_options = { include_usage: true };
      }
      const isOpenAiOfficial = host === 'api.openai.com';
      const isPost55 = isGpt56OrNewerModel(model);
      if (isOpenAiOfficial && !isPost55) {
        if (cacheRetention === 'long') {
          obj.prompt_cache_retention = '24h';
        } else if (cacheRetention === 'none' || cacheRetention === 'short') {
          removeKey(obj, 'prompt_cache_retention');
        }
      } else {
        removeKey(obj, 'prompt_cache_retention');
      }
      if (typeof obj.prompt_cache_key === 'string') {
        const trimmedKey = rustTrim(obj.prompt_cache_key);
        if (cacheRetention === 'none' || trimmedKey === '') removeKey(obj, 'prompt_cache_key');
        else obj.prompt_cache_key = clampPromptCacheKey(trimmedKey);
      }
    }
    const headers: [string, string][] = [['Content-Type', 'application/json']];
    if (key) headers.unshift(['Authorization', `Bearer ${key}`]);
    return { url, headers, body: sanitized };
  }
  parseStream(line: string): StreamEvent[] {
    const events: StreamEvent[] = [];
    const data = extractStreamDataPayload(line);
    if (data === null) return events;
    if (rustTrim(data) === '[DONE]') {
      this._sawFinishReason = false;
      const failure = this._pendingDeepseekFailure;
      this._pendingDeepseekFailure = undefined;
      return failure !== undefined ? [{ type: 'SafetyBlocked', value: failure }] : [{ type: 'Done' }];
    }
    const json = parseJson(data);
    if (json === undefined) return events;
    const error = field(json, 'error');
    if (error !== undefined && error !== null) {
      this._logger?.error('[OpenAIAdapter] Stream error event: %s', JSON.stringify(error));
      this._sawFinishReason = false;
      return [{ type: 'SafetyBlocked', value: { type: 'provider_error', reason: 'stream_error', details: structuredClone(error) } }, { type: 'Done' }];
    }
    const choices = array(field(json, 'choices'));
    let choiceUsage: JsonObject | undefined;
    if (choices) for (const choice of choices) {
      const delta = object(field(choice, 'delta'));
      if (delta) {
        if (typeof delta.content === 'string') events.push({ type: 'ContentChunk', value: delta.content });
        else if (Array.isArray(delta.content)) pushContentPartEvents(events, delta.content);
        let reasoningSeen = false;
        if (typeof delta.reasoning_content === 'string') {
          events.push({ type: 'ReasoningChunk', value: delta.reasoning_content }); reasoningSeen = true;
        }
        if (!reasoningSeen && typeof delta.reasoning === 'string' && delta.reasoning !== '') {
          events.push({ type: 'ReasoningChunk', value: delta.reasoning }); reasoningSeen = true;
        }
        if (!reasoningSeen) for (const detail of array(delta.reasoning_details) ?? []) {
          const text = string(field(detail, 'text')) ?? string(field(detail, 'summary'));
          if (text) events.push({ type: 'ReasoningChunk', value: text });
        }
        for (const tc of array(delta.tool_calls) ?? []) if (isMeaningfulOpenaiToolDelta(tc)) events.push({ type: 'ToolCall', value: cloneProviderToolCall(tc) });
      }
      const fallbackUsage = object(field(choice, 'usage'));
      if (fallbackUsage && Object.keys(fallbackUsage).length > 0) choiceUsage = fallbackUsage;
      const reason = string(field(choice, 'finish_reason'));
      if (this._deepseekOfficial && reason !== undefined && rustTrim(reason) !== '' && !['stop', 'tool_calls', 'function_call'].includes(reason)) {
        this._pendingDeepseekFailure ??= { type: 'provider_error', reason, details: { message: reason === 'length' ? 'DeepSeek output token budget exhausted (length)' : `DeepSeek stopped: ${reason}` } };
      }
    }
    const rawTopUsage = object(field(json, 'usage'));
    const topUsage = rawTopUsage && Object.keys(rawTopUsage).length > 0 ? rawTopUsage : undefined;
    const usage = topUsage ?? choiceUsage ?? rawTopUsage;
    if (usage) events.push({ type: 'Usage', value: structuredClone(usage) });
    if (choices && choices.length > 0 && choices.every(choice => rustTrim(string(field(choice, 'finish_reason')) ?? '') !== '')) this._sawFinishReason = true;
    return events;
  }
  finishStream(): StreamEvent[] {
    if (this._pendingDeepseekFailure !== undefined) {
      const failure = this._pendingDeepseekFailure;
      this._pendingDeepseekFailure = undefined; this._sawFinishReason = false;
      return [{ type: 'SafetyBlocked', value: failure }];
    }
    const finished = this._sawFinishReason;
    this._sawFinishReason = false;
    return finished ? [{ type: 'Done' }] : [];
  }
}

export function normalizeOpenaiNonstreamResponse(response: JsonValue): JsonValue {
  const normalized = structuredClone(response);
  const normalizedObj = object(normalized);
  const firstChoice = array(field(normalized, 'choices'))?.[0];
  if (normalizedObj && firstChoice !== undefined) {
    const topUsage = object(normalizedObj.usage);
    const choiceUsage = object(field(firstChoice, 'usage'));
    if ((!topUsage || Object.keys(topUsage).length === 0) && choiceUsage && Object.keys(choiceUsage).length > 0) {
      normalizedObj.usage = structuredClone(choiceUsage);
    }
  }
  const message = object(field(firstChoice, 'message'));
  const parts = array(message?.content);
  if (!message || !parts) return normalized;
  const text: string[] = [], reasoning: string[] = [];
  for (const part of parts) {
    if (typeof part === 'string') { if (part) text.push(part); continue; }
    const target = ['thinking', 'think', 'reasoning'].includes(string(field(part, 'type')) ?? 'text') ? reasoning : text;
    const obj = object(part);
    const content = obj && Object.hasOwn(obj, 'thinking') ? obj.thinking : field(part, 'text');
    if (typeof content === 'string' && content !== '') target.push(content);
    else if (Array.isArray(content)) for (const chunk of content) {
      const value = string(chunk) ?? string(field(chunk, 'text'));
      if (value) target.push(value);
    }
  }
  message.content = text.join('');
  if (reasoning.length) message.reasoning_content = reasoning.join('');
  return normalized;
}
