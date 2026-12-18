import type { JsonObject, JsonValue, PluginLogger, ProviderAdapter, ProviderRequest, StreamEvent } from '../../api.ts';
import { rustTrim } from '../../../../platform/util/portable.ts';
import { extractStreamDataPayload } from '../../../../platform/util/portable.ts';
import { array, asciiLowercase, field, i64At, object, parseJson, string } from '../json.ts';
import { isOfficialEndpoint, openaiEndpointUrl, sanitizeOpenaiRequestBody } from './openai-chat.ts';
import {
  clampPromptCacheKey, extractHost, isArkHost, isDashScopeHost, isGpt56OrNewerModel,
  isMimoHost, isMiniMaxHost, isMoonshotHost, isMoonshotK3OrNewerModel, isOllamaUrl,
  isOpenCodeHost, isQwenCacheWhitelistedModel, modelSegment, normalizeCacheRetention, safeParseUrl,
} from './provider-utils.ts';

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

interface PendingFunctionCall { callId: string; name: string; outputIndex: number; arguments: string }

const PROVIDER_HINT_DIALECT: Record<string, ResponsesDialect> = {
  openai: 'openai',
  openai_codex: 'codex',
  codex: 'codex',
  deepseek: 'deepseek',
  xai: 'xai',
  grok: 'xai',
  mistral: 'mistral',
  dashscope: 'dashscope',
  qwen: 'dashscope',
  ark: 'ark',
  doubao: 'ark',
  volcengine: 'ark',
  qianfan: 'qianfan',
  ernie: 'qianfan',
  zhipu: 'zhipu',
  bigmodel: 'zhipu',
  moonshot: 'moonshot',
  kimi: 'moonshot',
  minimax: 'minimax',
  mimo: 'mimo',
  ollama: 'ollama',
};

function isGpt5Or6Model(model: string): boolean {
  const seg = modelSegment(model);
  if (seg.includes('-chat')) return false;
  return /^gpt-[56](?:$|[._-])/.test(seg) || /^gpt-[1-9]\d+(?:$|[._-])/.test(seg);
}

function isOpenAiReasoningModel(model: string): boolean {
  const seg = modelSegment(model);
  return isGpt5Or6Model(model)
    || /^o[134](?:$|[._-])/.test(seg)
    || seg.includes('codex');
}

function isXaiReasoningModel(model: string): boolean {
  const seg = modelSegment(model);
  if (seg.includes('non-reasoning')) return false;
  return /^grok-4(?:$|[._-])/.test(seg) || /^grok-3-mini(?:$|[._-])/.test(seg);
}

function isMistralReasoningContentModel(model: string): boolean {
  const seg = modelSegment(model);
  return seg === 'deepseek-v4-1-flash-1017'
    || seg === 'zai-glm-5-3'
    || seg.startsWith('deepseek-')
    || seg.startsWith('zai-glm-');
}

/** Detect the target Responses API dialect from endpoint URL, optional model, and optional provider hint. */
export function detectResponsesDialect(
  baseUrl: string,
  model?: string,
  providerHint?: string,
): ResponsesDialect {
  if (providerHint) {
    const mapped = PROVIDER_HINT_DIALECT[asciiLowercase(rustTrim(providerHint))];
    if (mapped) return mapped;
  }
  const url = safeParseUrl(baseUrl);
  if (!url) return 'generic';
  const host = asciiLowercase(url.hostname);
  if (host === 'api.openai.com') return 'openai';
  if (host === 'chatgpt.com') return 'codex';
  if (host === 'api.deepseek.com') return 'deepseek';
  if (host === 'api.x.ai') return 'xai';
  if (host === 'api.mistral.ai') return 'mistral';
  if (isDashScopeHost(host)) return 'dashscope';
  if (isArkHost(host)) return 'ark';
  if (host === 'qianfan.baidubce.com') return 'qianfan';
  if (host === 'open.bigmodel.cn' || host === 'api.z.ai') return 'zhipu';
  if (isMoonshotHost(host)) return 'moonshot';
  if (isMiniMaxHost(host)) return 'minimax';
  if (isMimoHost(host)) return 'mimo';
  if (isOllamaUrl(url)) return 'ollama';
  if (isOpenCodeHost(host) && model) {
    if (isOpenAiReasoningModel(model)) return 'openai';
    if (isXaiReasoningModel(model)) return 'xai';
  }
  return 'generic';
}

function isReasoningItem(item: JsonValue): boolean { return field(item, 'type') === 'reasoning'; }
function outputTextItem(role: string, text: string): JsonValue {
  return { type: role === 'assistant' ? 'output_text' : 'input_text', text };
}

/** providers/mod.rs:914 `push_message_parts`. */
function pushMessageParts(
  parts: JsonValue[],
  role: string,
  content: JsonValue,
  allowPromptCacheBreakpoint = false,
): void {
  if (typeof content === 'string') {
    if (rustTrim(content) !== '') parts.push(outputTextItem(role, content));
    return;
  }
  const items = array(content);
  if (!items) return;
  for (const part of items) {
    const type = string(field(part, 'type')) ?? '';
    const breakpoint = allowPromptCacheBreakpoint ? field(part, 'prompt_cache_breakpoint') : undefined;
    const withBreakpoint = (item: JsonObject): JsonObject =>
      breakpoint !== undefined ? { ...item, prompt_cache_breakpoint: structuredClone(breakpoint) } : item;

    if (type === 'input_text' && role !== 'assistant') {
      const text = string(field(part, 'text'));
      if (text !== undefined && text !== '') parts.push(withBreakpoint({ type: 'input_text', text }));
    } else if (type === 'text' || type === 'output_text') {
      const text = string(field(part, 'text'));
      if (text !== undefined && text !== '') {
        parts.push(withBreakpoint(outputTextItem(role, text) as JsonObject));
      }
    } else if ((type === 'image_url' || type === 'input_image') && role !== 'assistant') {
      const imageUrl = type === 'input_image' ? string(field(part, 'image_url')) : string(field(field(part, 'image_url'), 'url'));
      if (imageUrl !== undefined) {
        const detail = field(part, 'detail') ?? (type === 'image_url' ? field(field(part, 'image_url'), 'detail') : undefined);
        const imagePart: JsonObject = detail !== undefined && detail !== null
          ? { type: 'input_image', image_url: imageUrl, detail: structuredClone(detail) }
          : { type: 'input_image', image_url: imageUrl };
        parts.push(withBreakpoint(imagePart));
      }
    } else if (type === 'input_file' && role === 'user') {
      const fileId = string(field(part, 'file_id'));
      if (fileId) parts.push({ type: 'input_file', file_id: fileId });
    } else if (type === 'refusal' && role === 'assistant') {
      const refusal = string(field(part, 'refusal'));
      if (refusal !== undefined && refusal !== '') parts.push({ type: 'refusal', refusal });
    } else {
      const text = string(field(part, 'text'));
      if (text !== undefined && text !== '') parts.push(withBreakpoint(outputTextItem(role, text) as JsonObject));
    }
  }
}

/** providers/mod.rs:995 `assistant_tool_call_items`. */
function assistantToolCallItems(message: JsonValue): JsonValue[] {
  const items: JsonValue[] = [];
  for (const toolCall of array(field(message, 'tool_calls')) ?? []) {
    const id = string(field(toolCall, 'id')) ?? 'call_unknown';
    const fn = object(field(toolCall, 'function'));
    const name = string(fn?.name) ?? 'unknown_function';
    const args = string(fn?.arguments) ?? '{}';
    items.push({ type: 'function_call', call_id: id, name, arguments: args });
  }
  return items;
}

/** providers/mod.rs:1024 `tool_result_item`. */
function toolResultItem(message: JsonValue): JsonValue | undefined {
  const callId = string(field(message, 'tool_call_id'));
  if (callId === undefined) return undefined;
  const content = field(message, 'content');
  let output: JsonValue = '';
  if (typeof content === 'string') output = content;
  else if (Array.isArray(content)) {
    const parts: JsonValue[] = [];
    pushMessageParts(parts, 'tool', content);
    output = parts.some(part => field(part, 'type') === 'input_image')
      ? parts
      : content.map(part => string(field(part, 'text'))).filter((text): text is string => text !== undefined).join('\n');
  }
  return { type: 'function_call_output', call_id: callId, output };
}

/** providers/mod.rs:1043 `convert_tool_call_to_response_tool_choice`. */
function convertToolChoice(value: JsonValue): JsonValue | undefined {
  if (typeof value === 'string') return ['auto', 'none', 'required'].includes(value) ? value : undefined;
  const obj = object(value);
  if (!obj) return undefined;
  const type = string(obj.type) ?? '';
  if (type === 'function' || type === 'tool') {
    const name = string(obj.name) ?? string(field(obj.function, 'name'));
    return name === undefined ? undefined : { type: 'function', name };
  }
  return undefined;
}

/** providers/mod.rs:1074 `convert_tool_definition_to_responses`. */
function convertToolDefinition(tool: JsonValue): JsonValue {
  const type = string(field(tool, 'type')) ?? 'function';
  if (type !== 'function') return structuredClone(tool);
  const fn = object(field(tool, 'function'));
  if (!fn) {
    const cloned = structuredClone(tool);
    const clonedObj = object(cloned);
    if (clonedObj && Object.hasOwn(clonedObj, 'strict') && clonedObj.strict !== true) delete clonedObj.strict;
    return cloned;
  }
  const flat: JsonObject = { type: 'function' };
  for (const key of ['name', 'description', 'parameters']) if (fn[key] !== undefined) flat[key] = structuredClone(fn[key]);
  // Only emit strict: true when explicitly requested; never emit strict: false by default.
  if (fn.strict === true) flat.strict = true;
  return flat;
}

/** providers/mod.rs:1108 `convert_response_format_to_text_format`. */
function convertResponseFormat(responseFormat: JsonValue): JsonValue {
  if (string(field(responseFormat, 'type')) === 'json_schema') {
    const nested = object(field(responseFormat, 'json_schema'));
    if (nested) {
      const flat: JsonObject = { type: 'json_schema' };
      for (const [key, value] of Object.entries(nested)) if (key !== 'type') flat[key] = structuredClone(value);
      return flat;
    }
  }
  return structuredClone(responseFormat);
}

/** providers/mod.rs:1131 `convert_response_tool_call`. */
function convertResponseToolCall(item: JsonValue, outputIndex: number): JsonValue | undefined {
  if (string(field(item, 'type')) !== 'function_call') return undefined;
  const name = string(field(item, 'name'));
  if (name === undefined) return undefined;
  const rawArguments = field(item, 'arguments');
  const rawInput = field(item, 'input');
  const rawArgs = (rawArguments !== undefined && rawArguments !== null && rawArguments !== '')
    ? rawArguments
    : rawInput;
  const args = typeof rawArgs === 'string'
    ? (rawArgs !== '' ? rawArgs : '{}')
    : rawArgs !== undefined && rawArgs !== null
      ? JSON.stringify(rawArgs)
      : '{}';
  const id = string(field(item, 'call_id')) ?? string(field(item, 'id')) ?? `resp_call_${crypto.randomUUID()}`;
  return { index: outputIndex, id, type: 'function', function: { name, arguments: args } };
}

/** providers/mod.rs:1309 `extract_web_search_sources`. */
function extractWebSearchSources(item: JsonValue): JsonValue[] {
  const sources: JsonValue[] = [];
  const page = field(item, 'page');
  const results = array(field(item, 'search_results')) ?? array(field(item, 'web_search_sources'))
    ?? array(field(field(item, 'action'), 'sources')) ?? (page === undefined ? [] : [page]);
  for (const result of results ?? []) {
    const url = string(field(result, 'url')) ?? '';
    if (url === '') continue;
    const title = string(field(result, 'title')) ?? '';
    const snippet = string(field(result, 'text')) ?? string(field(result, 'snippet')) ?? string(field(result, 'description')) ?? '';
    sources.push({ title, url, snippet });
  }
  for (const part of array(field(item, 'content')) ?? []) {
    for (const annotation of array(field(part, 'annotations')) ?? []) {
      if (string(field(annotation, 'type')) !== 'url_citation') continue;
      const url = string(field(annotation, 'url')) ?? '';
      if (url === '') continue;
      if (sources.some(existing => field(existing, 'url') === url)) continue;
      const title = string(field(annotation, 'title')) ?? '';
      const snippet = string(field(annotation, 'title')) ?? string(field(annotation, 'snippet')) ?? '';
      sources.push({ title, url, snippet });
    }
  }
  return sources;
}

/** providers/mod.rs:1393 `full_web_search_item_for_replay`. */
function fullWebSearchItem(item: JsonValue): JsonValue | undefined {
  const type = string(field(item, 'type'));
  if (type !== undefined) return type === 'web_search_call' ? structuredClone(item) : undefined;
  const obj = object(item);
  if (obj && typeof obj.id === 'string' && obj.status !== undefined) return { ...structuredClone(obj), type: 'web_search_call' };
  return undefined;
}

function firstPresentOf(...values: (JsonValue | undefined)[]): JsonValue | undefined {
  return values.find(value => value !== undefined);
}

/** providers/mod.rs:1811 `extract_reasoning_text`. */
function extractReasoningText(response: JsonValue): string | undefined {
  const segments: string[] = [];
  for (const item of array(field(response, 'output')) ?? []) {
    const itemType = string(field(item, 'type')) ?? '';
    if (itemType === 'reasoning') {
      for (const entry of array(field(item, 'summary')) ?? []) {
        const text = string(field(entry, 'text'));
        if (text !== undefined && text !== '') segments.push(text);
      }
    }
    const content = array(field(item, 'content'));
    if (content) {
      for (const entry of content) {
        if ((string(field(entry, 'type')) ?? '').includes('reasoning')) {
          const text = string(field(entry, 'text'));
          if (text !== undefined && text !== '') segments.push(text);
        }
      }
    } else if (itemType.includes('reasoning')) {
      const text = string(field(item, 'text'));
      if (text !== undefined && text !== '') segments.push(text);
    }
  }
  return segments.length ? segments.join('\n\n') : undefined;
}

function collectOutputText(content: JsonValue, segments: string[]): void {
  if (typeof content === 'string') { if (content !== '') segments.push(content); return; }
  for (const part of array(content) ?? []) {
    const type = string(field(part, 'type')) ?? '';
    if (['output_text', 'text', ''].includes(type)) {
      const text = string(field(part, 'text'));
      if (text !== undefined && text !== '') segments.push(text);
    }
  }
}

/** providers/mod.rs:1877 `extract_output_text`. */
function extractOutputText(response: JsonValue): string | undefined {
  const segments: string[] = [];
  const output = field(response, 'output');
  if (typeof output === 'string') { if (output !== '') segments.push(output); }
  else if (Array.isArray(output)) {
    for (const item of output) {
      const itemType = string(field(item, 'type')) ?? '';
      if (itemType === 'reasoning' || itemType.includes('reasoning')) continue;
      const content = field(item, 'content');
      if (content !== undefined) collectOutputText(content, segments);
      else if (['output_text', 'text'].includes(itemType)) {
        const text = string(field(item, 'text'));
        if (text !== undefined && text !== '') segments.push(text);
      }
    }
  }
  if (!segments.length) { const content = field(response, 'content'); if (content !== undefined) collectOutputText(content, segments); }
  if (!segments.length) { const text = string(field(response, 'output_text')); if (text !== undefined && text !== '') segments.push(text); }
  return segments.length ? segments.join('') : undefined;
}

function extractRefusalText(response: JsonValue): string | undefined {
  const segments: string[] = [];
  for (const item of array(field(response, 'output')) ?? []) {
    for (const part of array(field(item, 'content')) ?? []) {
      if (string(field(part, 'type')) !== 'refusal') continue;
      const rawRefusal = string(field(part, 'refusal'));
      const refusal = (rawRefusal !== undefined && rawRefusal !== '')
        ? rawRefusal
        : string(field(part, 'text'));
      if (refusal !== undefined && refusal !== '') segments.push(refusal);
    }
  }
  return segments.length ? segments.join('') : undefined;
}

function deepseekRefusal(response: JsonValue): string | undefined {
  for (const item of array(field(response, 'output')) ?? []) {
    for (const part of array(field(item, 'content')) ?? []) {
      if (field(part, 'type') === 'refusal') {
        return string(field(part, 'refusal')) || 'DeepSeek blocked this response.';
      }
    }
  }
  return undefined;
}

/** Render DeepSeek's Unicode offsets without changing the quoted text or trusting link schemes. */
function deepseekCitedText(response: JsonValue): string | undefined {
  const segments: string[] = [];
  const numbers = new Map<string, number>();
  for (const item of array(field(response, 'output')) ?? []) {
    if (field(item, 'type') !== 'message') continue;
    for (const part of array(field(item, 'content')) ?? []) {
      const text = string(field(part, 'text'));
      if (field(part, 'type') !== 'output_text' || !text) continue;
      const chars = Array.from(text);
      const links = new Map<number, Set<string>>();
      for (const annotation of array(field(part, 'annotations')) ?? []) {
        if (field(annotation, 'type') !== 'url_citation') continue;
        const start = i64At(annotation, 'start_index');
        const end = i64At(annotation, 'end_index');
        if (start === undefined || end === undefined || start < 0 || start >= end || end > chars.length) continue;
        const url = safeParseUrl(string(field(annotation, 'url')) ?? '');
        if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) continue;
        if (!numbers.has(url.href)) numbers.set(url.href, numbers.size + 1);
        const at = links.get(end) ?? new Set<string>();
        at.add(url.href);
        links.set(end, at);
      }
      segments.push(chars.map((char, index) => char + [...(links.get(index + 1) ?? [])]
        .map(url => ` [${numbers.get(url)}](<${url.replaceAll('<', '%3C').replaceAll('>', '%3E')}>)`).join('')).join(''));
    }
  }
  return segments.length ? segments.join('') : extractOutputText(response);
}

/**
 * Canonical non-streaming OpenAI Responses JSON normalizer to OpenAI Chat Completions shape.
 * Handles output[] message/function_call/reasoning/refusal items, output_text fallback,
 * incomplete status mapping, error surfacing, and usage mapping (including cached_tokens)
 * without leaking reasoning text into message.content.
 */
export function normalizeResponsesNonstreamToOpenai(payload: unknown, fallbackModel?: string): JsonObject {
  const created = Math.floor(Date.now() / 1000);
  const obj = object(payload as JsonValue | undefined);
  if (!obj) {
    return {
      id: '',
      object: 'chat.completion',
      created,
      model: fallbackModel ?? '',
      choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }],
    };
  }
  // Pass through payloads already normalized to Chat Completions shape.
  if (Array.isArray(obj.choices) && obj.output === undefined && obj.output_text === undefined) {
    return structuredClone(obj);
  }

  const status = string(obj.status);
  const textSegments: string[] = [];
  const refusalSegments: string[] = [];
  const toolCalls: JsonValue[] = [];
  const reasoningItems: JsonValue[] = [];

  for (const item of array(obj.output) ?? []) {
    const itemType = string(field(item, 'type')) ?? '';
    if (itemType === 'reasoning' || itemType.includes('reasoning')) {
      if (itemType === 'reasoning') reasoningItems.push(structuredClone(item));
      continue;
    }
    if (itemType === 'function_call') {
      const converted = convertResponseToolCall(item, toolCalls.length);
      if (converted !== undefined) toolCalls.push(converted);
      continue;
    }
    if (itemType === 'output_text' || itemType === 'text') {
      const text = string(field(item, 'text'));
      if (text !== undefined && text !== '') textSegments.push(text);
      continue;
    }
    if (itemType === 'message' || field(item, 'content') !== undefined) {
      const content = field(item, 'content');
      if (typeof content === 'string') {
        if (content !== '') textSegments.push(content);
      } else {
        for (const part of array(content) ?? []) {
          const partType = string(field(part, 'type')) ?? '';
          if (partType === 'refusal') {
            const rawRefusal = string(field(part, 'refusal'));
            const refusal = (rawRefusal !== undefined && rawRefusal !== '')
              ? rawRefusal
              : string(field(part, 'text'));
            if (refusal !== undefined && refusal !== '') refusalSegments.push(refusal);
          } else if (partType === 'output_text' || partType === 'text' || partType === '') {
            const text = string(field(part, 'text'));
            if (text !== undefined && text !== '') textSegments.push(text);
          }
        }
      }
    }
  }

  if (textSegments.length === 0) {
    const fallbackText = string(obj.output_text);
    if (fallbackText !== undefined && fallbackText !== '') textSegments.push(fallbackText);
  }

  const reasoningText = extractReasoningText(obj);
  const message: JsonObject = {
    role: 'assistant',
    content: textSegments.join(''),
  };
  if (reasoningText !== undefined && reasoningText !== '') message.reasoning_content = reasoningText;
  if (reasoningItems.length > 0) {
    message.response_reasoning_item = structuredClone(reasoningItems[0]!);
    message.response_reasoning_items = reasoningItems;
  }
  if (refusalSegments.length > 0) message.refusal = refusalSegments.join('');
  if (toolCalls.length > 0) message.tool_calls = toolCalls;

  let finishReason = 'stop';
  if (status === 'incomplete') {
    const incompleteReason = string(field(obj.incomplete_details, 'reason'));
    if (incompleteReason === 'max_output_tokens') finishReason = 'length';
    else if (incompleteReason === 'content_filter') finishReason = 'content_filter';
    else finishReason = 'length';
  } else if (refusalSegments.length > 0) {
    finishReason = 'content_filter';
  } else if (toolCalls.length > 0) {
    finishReason = 'tool_calls';
  }

  let usageValue: JsonObject | undefined;
  const rawUsage = object(obj.usage);
  if (rawUsage && Object.keys(rawUsage).length > 0) {
    const promptTokens = i64At(rawUsage, 'input_tokens')
      ?? i64At(rawUsage, 'prompt_tokens')
      ?? i64At(rawUsage, 'prompt_eval_count')
      ?? 0;
    const completionTokens = i64At(rawUsage, 'output_tokens')
      ?? i64At(rawUsage, 'completion_tokens')
      ?? i64At(rawUsage, 'eval_count')
      ?? 0;
    const totalTokens = i64At(rawUsage, 'total_tokens') ?? (promptTokens + completionTokens);
    usageValue = {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: totalTokens,
      input_tokens: promptTokens,
      output_tokens: completionTokens,
    };
    const inputDetails = object(rawUsage.input_tokens_details) ?? object(rawUsage.prompt_tokens_details);
    if (inputDetails) {
      usageValue.prompt_tokens_details = structuredClone(inputDetails);
      usageValue.input_tokens_details = structuredClone(inputDetails);
    }
    const outputDetails = object(rawUsage.output_tokens_details) ?? object(rawUsage.completion_tokens_details);
    if (outputDetails) {
      usageValue.completion_tokens_details = structuredClone(outputDetails);
      usageValue.output_tokens_details = structuredClone(outputDetails);
    }
    for (const key of [
      'prompt_cache_hit_tokens',
      'prompt_cache_miss_tokens',
      'cache_write_tokens',
      'cache_creation_tokens',
      'cached_tokens',
      'prompt_eval_cached_count',
      'reasoning_tokens',
    ]) {
      const value = i64At(rawUsage, key);
      if (value !== undefined) usageValue[key] = value;
    }
  }

  let errorValue: JsonValue | undefined;
  if (obj.error !== undefined && obj.error !== null) {
    errorValue = structuredClone(obj.error);
  } else if (status === 'failed' || status === 'cancelled' || status === 'canceled') {
    errorValue = { code: status, message: `Response ${status}`, type: 'response_error' };
  }

  const result: JsonObject = {
    id: string(obj.id) ?? '',
    object: 'chat.completion',
    created: i64At(obj, 'created_at') ?? i64At(obj, 'created') ?? created,
    model: string(obj.model) ?? fallbackModel ?? '',
    choices: [{ index: 0, message, finish_reason: finishReason }],
  };
  if (usageValue !== undefined) result.usage = usageValue;
  if (errorValue !== undefined) result.error = errorValue;
  return result;
}

/** providers/mod.rs:772–2303. */
export class OpenAIResponsesAdapter implements ProviderAdapter {
  private deepseekModerated = false;
  private deepseekWebTools = false;
  _logger?: PluginLogger;
  _sawContentDelta = false;
  _emittedContent = false;
  _sawReasoningDelta = false;
  _emittedReasoning = false;
  _sawReasoningItem = false;
  _emittedRefusal = false;
  _refusalBuffer = '';
  _emittedToolCallIds = new Set<string>();
  _emittedToolCallStartIds = new Set<string>();
  _emittedWebSearchIds = new Set<string>();
  _emittedWebSearchWithSourcesIds = new Set<string>();
  _pendingFunctionCalls = new Map<string, PendingFunctionCall>();
  _toolCallSlotByKey = new Map<string, number>();
  _usedToolCallSlots = new Set<number>();
  _emittedReasoningItemIds = new Set<string>();

  constructor(logger?: PluginLogger) { this._logger = logger; }

  requiresExplicitStreamCompletion(): boolean { return true; }

  _resetStreamState(): void {
    this.deepseekModerated = false;
    this.deepseekWebTools = false;
    this._sawContentDelta = false;
    this._emittedContent = false;
    this._sawReasoningDelta = false;
    this._emittedReasoning = false;
    this._sawReasoningItem = false;
    this._emittedRefusal = false;
    this._refusalBuffer = '';
    this._emittedToolCallIds.clear();
    this._emittedToolCallStartIds.clear();
    this._emittedWebSearchIds.clear();
    this._emittedWebSearchWithSourcesIds.clear();
    this._pendingFunctionCalls.clear();
    this._toolCallSlotByKey.clear();
    this._usedToolCallSlots.clear();
    this._emittedReasoningItemIds.clear();
  }

  static preservesProviderReasoningExtensions(baseUrl: string): boolean {
    const host = extractHost(baseUrl);
    if (host === '') return false;
    return isDashScopeHost(host) || host === 'qianfan.baidubce.com' || isArkHost(host);
  }

  static modelSupportsPromptCacheBreakpoint(model: string): boolean {
    return isGpt56OrNewerModel(model);
  }

  static endpointSupportsPromptCacheBreakpoint(baseUrl: string): boolean {
    return isOfficialEndpoint(baseUrl, 'api.openai.com');
  }

  /** providers/mod.rs:1515 `convert_to_responses_format` (endpointless gate is always false). */
  static convertToResponsesFormat(model: string, body: JsonValue): JsonObject {
    return OpenAIResponsesAdapter.convertToResponsesFormatForEndpoint(model, body, '');
  }

  /** providers/mod.rs:1519 `convert_to_responses_format_for_endpoint`. */
  static convertToResponsesFormatForEndpoint(
    model: string,
    body: JsonValue,
    baseUrl: string,
    providerHint?: string,
  ): JsonObject {
    const host = extractHost(baseUrl);
    const dialect = detectResponsesDialect(baseUrl, model, providerHint);
    const isOpenAiOfficial = host === 'api.openai.com';
    const isOpenCode = isOpenCodeHost(host);
    const deepseekOfficial = dialect === 'deepseek';
    const mistralOfficial = dialect === 'mistral';
    const arkDialect = dialect === 'ark';
    const dashscopeDialect = dialect === 'dashscope';
    const qianfanDialect = dialect === 'qianfan';
    const moonshotDialect = dialect === 'moonshot';
    const mimoDialect = dialect === 'mimo';
    const xaiDialect = dialect === 'xai';
    const ollamaDialect = dialect === 'ollama';

    const explicitCacheRetention = normalizeCacheRetention(field(body, 'cache_retention') ?? field(body, 'cacheRetention'));
    const cacheRetention = explicitCacheRetention ?? 'short';
    const rawPromptCacheKey = string(field(body, 'prompt_cache_key'));
    const rawPromptCacheRetention = field(body, 'prompt_cache_retention');
    const rawPromptCacheOptions = field(body, 'prompt_cache_options');
    const rawCaching = field(body, 'caching');
    const arkStatefulCaching = arkDialect && string(field(rawCaching, 'type')) === 'enabled';
    const allowQwenBreakpoints = dashscopeDialect
      && cacheRetention !== 'none'
      && isQwenCacheWhitelistedModel(model);
    const isPost55 = isGpt56OrNewerModel(model);

    const bodyObj = object(body);
    const messages = array(bodyObj?.messages) ?? [];
    const source = bodyObj
      ? sanitizeOpenaiRequestBody(
        { ...bodyObj, messages: [] },
        {
          preservePromptCacheOptions: true,
          preservePromptCacheBreakpoint: allowQwenBreakpoints,
          allowFlatFunctionTools: true,
        },
      )
      : body;
    const inputBlocks: JsonValue[] = [];
    const instructions: string[] = [];
    const deepseekInHistorySystem = deepseekOfficial
      && ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'].includes(asciiLowercase(rustTrim(model)));
    const allowDeveloperRole = dialect === 'openai' || dialect === 'codex';
    const replayReasoningContent = deepseekOfficial || (mistralOfficial && isMistralReasoningContentModel(model));

    for (const message of messages) {
      const rawRole = string(field(message, 'role')) ?? 'user';
      const role = rawRole === 'developer' && !allowDeveloperRole ? 'system' : rawRole;
      if (role === 'system') {
        const content = field(message, 'content');
        if (deepseekInHistorySystem && (instructions.length > 0 || inputBlocks.length > 0)) {
          const parts: JsonValue[] = [];
          if (content !== undefined) pushMessageParts(parts, role, content, false);
          inputBlocks.push({ role: 'system', content: parts });
          continue;
        }
        if (content !== undefined) {
          if (typeof content === 'string') { if (rustTrim(content) !== '') instructions.push(content); }
          else for (const part of array(content) ?? []) {
            const text = string(field(part, 'text'));
            if (text !== undefined && rustTrim(text) !== '') instructions.push(text);
          }
        }
        continue;
      }
      if (role === 'tool') {
        const item = toolResultItem(message);
        if (item !== undefined) inputBlocks.push(item);
        continue;
      }
      if (role === 'assistant') {
        const reasoningItems = array(field(message, 'response_reasoning_items'))?.filter(isReasoningItem) ?? [];
        const reasoningItem = field(message, 'response_reasoning_item');
        if (reasoningItems.length > 0) {
          for (const item of reasoningItems) inputBlocks.push(structuredClone(item));
        } else if (reasoningItem !== undefined && isReasoningItem(reasoningItem)) {
          inputBlocks.push(structuredClone(reasoningItem));
        } else if (replayReasoningContent) {
          const text = string(field(message, 'reasoning_content'));
          if (text !== undefined && text !== '') inputBlocks.push({ type: 'reasoning', content: [{ type: 'reasoning_text', text }] });
        }
        for (const item of array(field(message, 'response_web_search_items')) ?? []) {
          if (field(item, 'type') === 'web_search_call'
            && (deepseekInHistorySystem || field(item, 'kind') === undefined)) inputBlocks.push(structuredClone(item));
        }
      }
      const parts: JsonValue[] = [];
      const content = field(message, 'content');
      if (content !== undefined) pushMessageParts(parts, role, content, allowQwenBreakpoints);
      if (parts.length) inputBlocks.push(mistralOfficial ? { type: 'message', role, content: parts } : { role, content: parts });
      if (role === 'assistant') for (const item of assistantToolCallItems(message)) inputBlocks.push(item);
    }

    if (!inputBlocks.length) {
      inputBlocks.push({
        ...(mistralOfficial ? { type: 'message' } : {}),
        role: 'user',
        content: [{ type: 'input_text', text: '' }],
      });
    }

    // GPT-5.6+ / GPT-6* (including gpt-6.2*, gpt-6-luna, gpt-5.6-luna) on api.openai.com or opencode.ai:
    // place system instructions as leading developer message inside input (GPT-6.2+ never caches top-level instructions).
    // Never emit developer role on Ollama or non-OpenAI dialects.
    const instructionsAsDeveloper = instructions.length > 0
      && isPost55
      && (isOpenAiOfficial || isOpenCode)
      && !ollamaDialect;
    const instructionsInArkInput = instructions.length > 0 && arkStatefulCaching;
    if (instructionsAsDeveloper) {
      const part: JsonObject = { type: 'input_text', text: instructions.join('\n\n') };
      // When cacheRetention === 'none', emit 0 breakpoints so explicit mode avoids 1.25x cache-write tax.
      if (isOpenAiOfficial && cacheRetention !== 'none') {
        part.prompt_cache_breakpoint = { mode: 'explicit' };
      }
      inputBlocks.unshift({ role: 'developer', content: [part] });
    } else if (instructionsInArkInput) {
      inputBlocks.unshift({ role: 'system', content: [{ type: 'input_text', text: instructions.join('\n\n') }] });
    }

    const streamEnabled = typeof field(source, 'stream') === 'boolean' ? field(source, 'stream') as boolean : true;
    const payload: JsonObject = { model, input: inputBlocks, stream: streamEnabled };

    // store policy per dialect:
    // - deepseek: omit store
    // - ark: store: true when opt-in caching enabled, otherwise store: false
    // - qianfan: explicit store: false by default (server otherwise stores for 3 days)
    // - others: default store: false (or caller-provided store)
    if (!deepseekOfficial) {
      if (arkDialect) {
        payload.store = arkStatefulCaching;
      } else {
        const store = field(source, 'store');
        payload.store = store === undefined ? false : structuredClone(store);
      }
    }

    if (instructions.length && !instructionsAsDeveloper && !instructionsInArkInput) {
      payload.instructions = instructions.join('\n\n');
    }

    // Reasoning configuration: reasoning.summary: 'auto' ONLY for openai / codex.
    const allowReasoningSummary = dialect === 'openai' || dialect === 'codex';
    const reasoning = field(source, 'reasoning');
    if (reasoning !== undefined && reasoning !== null) {
      const reasoningConfig = structuredClone(reasoning);
      const reasoningObject = object(reasoningConfig);
      if (reasoningObject) {
        if (!Object.hasOwn(reasoningObject, 'effort')) {
          const effort = field(source, 'reasoning_effort');
          if (effort !== undefined) reasoningObject.effort = structuredClone(effort);
        }
        if (allowReasoningSummary) {
          if (!Object.hasOwn(reasoningObject, 'summary')) reasoningObject.summary = 'auto';
        } else {
          delete reasoningObject.summary;
        }
      }
      if (!reasoningObject || Object.keys(reasoningObject).length > 0) {
        payload.reasoning = reasoningConfig;
      }
    } else {
      const effort = field(source, 'reasoning_effort');
      const autoOpenAiReasoning = allowReasoningSummary && isOpenAiReasoningModel(model);
      if (autoOpenAiReasoning || effort !== undefined) {
        const reasoningConfig: JsonObject = allowReasoningSummary ? { summary: 'auto' } : {};
        if (effort !== undefined) reasoningConfig.effort = structuredClone(effort);
        if (Object.keys(reasoningConfig).length > 0) payload.reasoning = reasoningConfig;
      }
    }

    if (deepseekOfficial || mimoDialect) {
      const thinking = string(field(field(source, 'thinking'), 'type'));
      if (thinking === 'disabled') {
        payload.reasoning = { effort: 'none' };
      } else if (thinking === 'enabled') {
        const effortOption = firstPresentOf(
          field(source, 'reasoning_effort'),
          field(field(source, 'reasoning'), 'effort'),
        );
        const effort = effortOption === undefined ? 'high' : effortOption;
        payload.reasoning = { effort: structuredClone(effort) };
      }
    } else if (dialect === 'zhipu' || dialect === 'minimax') {
      const thinking = string(field(field(source, 'thinking'), 'type'));
      if (thinking === 'disabled' && payload.reasoning === undefined) {
        payload.reasoning = { effort: 'none' };
      }
    }

    // include: ['reasoning.encrypted_content'] ONLY for OpenAI/Codex reasoning models and xAI reasoning models.
    const include = field(source, 'include');
    const allowInclude = dialect === 'openai' || dialect === 'codex' || xaiDialect || dialect === 'generic';
    if (allowInclude) {
      if (include !== undefined) {
        payload.include = structuredClone(include);
      } else if ((dialect === 'openai' || dialect === 'codex') && isOpenAiReasoningModel(model)) {
        payload.include = ['reasoning.encrypted_content'];
      } else if (xaiDialect && isXaiReasoningModel(model)) {
        const effort = string(field(payload.reasoning, 'effort')) ?? string(field(source, 'reasoning_effort'));
        const thinkingType = string(field(field(source, 'thinking'), 'type'));
        if (effort !== 'none' && thinkingType !== 'disabled') {
          payload.include = ['reasoning.encrypted_content'];
        }
      }
    }

    const maxTokens = firstPresentOf(
      field(source, 'max_completion_tokens'),
      field(body, 'max_total_tokens'),
      field(source, 'max_tokens'),
    );
    if (maxTokens !== undefined) payload.max_output_tokens = structuredClone(maxTokens);
    const temperature = field(source, 'temperature');
    if (temperature !== undefined) payload.temperature = structuredClone(temperature);
    if (deepseekOfficial) {
      const topP = field(source, 'top_p');
      if (topP !== undefined) payload.top_p = structuredClone(topP);
      if (asciiLowercase(rustTrim(model)) === 'deepseek-flash') for (const key of ['safety_check', 'title']) {
        const value = field(source, key);
        if (value !== undefined) payload[key] = structuredClone(value);
      }
    }

    const responseFormat = field(source, 'response_format');
    if (responseFormat !== undefined) payload.text = { format: convertResponseFormat(responseFormat) };
    const verbosity = field(source, 'verbosity');
    if (verbosity !== undefined) {
      const textConfig = object(payload.text) ?? {};
      payload.text = { ...textConfig, verbosity: structuredClone(verbosity) };
    }
    const tools = array(field(source, 'tools'));
    if (tools && tools.length) payload.tools = tools.map(convertToolDefinition);
    const toolChoice = field(source, 'tool_choice');
    if (toolChoice !== undefined) {
      const converted = convertToolChoice(toolChoice);
      if (converted !== undefined) payload.tool_choice = converted;
    }
    const parallel = field(source, 'parallel_tool_calls');
    if (parallel !== undefined && !deepseekOfficial) payload.parallel_tool_calls = structuredClone(parallel);

    // Dialect-specific prompt caching options & bidirectional 400 guards:
    const allowsPromptCacheKey = dialect === 'openai' || dialect === 'codex'
      || mistralOfficial || moonshotDialect || dialect === 'generic';
    if (allowsPromptCacheKey && rawPromptCacheKey !== undefined && rustTrim(rawPromptCacheKey) !== '' && cacheRetention !== 'none') {
      payload.prompt_cache_key = clampPromptCacheKey(rustTrim(rawPromptCacheKey));
    }

    if (isOpenAiOfficial) {
      if (isPost55) {
        // >= gpt-5.6 / gpt-6*: NEVER emit prompt_cache_retention; use prompt_cache_options.
        if (explicitCacheRetention === undefined && rawPromptCacheOptions !== undefined) {
          payload.prompt_cache_options = structuredClone(rawPromptCacheOptions);
        } else if (cacheRetention === 'none') {
          payload.prompt_cache_options = { mode: 'explicit' };
        } else if (modelSegment(model) === 'gpt-6.3-astra') {
          payload.prompt_cache_options = { mode: 'implicit', ttl: cacheRetention === 'long' ? '12h' : '30m' };
        } else if (cacheRetention === 'short') {
          payload.prompt_cache_options = { mode: 'automatic', retention: '30m' };
        } else if (cacheRetention === 'long') {
          payload.prompt_cache_options = { mode: 'automatic', retention: '12h' };
        }
      } else {
        // <= gpt-5.5: NEVER emit prompt_cache_options; emit prompt_cache_retention: '24h' only on 'long'.
        if (cacheRetention === 'long') {
          payload.prompt_cache_retention = '24h';
        } else if (explicitCacheRetention === undefined && rawPromptCacheRetention !== undefined) {
          payload.prompt_cache_retention = structuredClone(rawPromptCacheRetention);
        }
      }
    } else if (moonshotDialect && cacheRetention !== 'none' && isMoonshotK3OrNewerModel(model) && rawPromptCacheOptions !== undefined) {
      payload.prompt_cache_options = structuredClone(rawPromptCacheOptions);
    }

    // Ark opt-in stateful caching fields (strictly omitted in stateless mode).
    if (arkStatefulCaching) {
      payload.caching = structuredClone(rawCaching!);
      const expireAt = field(source, 'expire_at');
      if (expireAt !== undefined) payload.expire_at = structuredClone(expireAt);
      const prevId = field(source, 'previous_response_id');
      if (prevId !== undefined) payload.previous_response_id = structuredClone(prevId);
    }

    // Provider-specific reasoning extensions:
    if (OpenAIResponsesAdapter.preservesProviderReasoningExtensions(baseUrl)) {
      const extensionKeys = dashscopeDialect
        ? ['thinking', 'enable_thinking', 'thinking_budget', 'preserve_thinking']
        : qianfanDialect
          ? ['thinking', 'enable_thinking', 'thinking_budget', 'penalty_score']
          : ['thinking', 'enable_thinking', 'thinking_budget'];
      for (const key of extensionKeys) {
        const value = field(source, key);
        if (value !== undefined) payload[key] = structuredClone(value);
      }
    }

    if (allowQwenBreakpoints) {
      const topBreakpoint = field(body, 'prompt_cache_breakpoint');
      if (topBreakpoint !== undefined) payload.prompt_cache_breakpoint = structuredClone(topBreakpoint);
    }

    return payload;
  }

  buildRequest(baseUrl: string, apiKey: string, model: string, body: JsonValue): ProviderRequest {
    this._resetStreamState();
    const url = openaiEndpointUrl(baseUrl, 'responses');
    const key = rustTrim(apiKey);
    const headers: [string, string][] = [['Content-Type', 'application/json']];
    if (key) headers.unshift(['Authorization', `Bearer ${key}`]);
    const payload = OpenAIResponsesAdapter.convertToResponsesFormatForEndpoint(model, body, baseUrl);
    const deepseekFlash = safeParseUrl(baseUrl)?.origin === 'https://api.deepseek.com'
      && asciiLowercase(rustTrim(model)) === 'deepseek-flash';
    this.deepseekWebTools = deepseekFlash && (array(payload.tools) ?? []).some(tool =>
      ['deepseek_web_search', 'deepseek_read_url'].includes(string(field(tool, 'type')) ?? ''));
    this.deepseekModerated = this.deepseekWebTools || (deepseekFlash && field(payload.safety_check, 'level') === 'high');
    return { url, headers, body: payload };
  }

  _tryEmitReasoningItem(item: JsonValue, allowUnidentified: boolean, events: StreamEvent[]): boolean {
    if (!isReasoningItem(item)) return false;
    const id = string(field(item, 'id'));
    if (id !== undefined) {
      if (this._emittedReasoningItemIds.has(id)) return false;
      this._emittedReasoningItemIds.add(id);
    } else if (!allowUnidentified) return false;
    this._sawReasoningItem = true;
    events.push({ type: 'ResponseReasoningItem', value: structuredClone(item) });
    return true;
  }

  _emitReasoningItemsFromResponse(response: JsonValue, events: StreamEvent[]): void {
    const allow = !this._sawReasoningItem;
    for (const item of array(field(response, 'output')) ?? []) this._tryEmitReasoningItem(item, allow, events);
  }

  _emitReasoningAndToolCallsFromResponse(response: JsonValue, events: StreamEvent[]): void {
    const allow = !this._sawReasoningItem;
    (array(field(response, 'output')) ?? []).forEach((item, index) => {
      this._tryEmitReasoningItem(item, allow, events);
      this._emitResponseToolCall(item, index, events);
    });
  }

  _emitResponseToolCall(item: JsonValue, outputIndex: number, events: StreamEvent[]): void {
    const toolCall = convertResponseToolCall(item, outputIndex);
    if (toolCall === undefined) return;
    const id = string(field(toolCall, 'id'));
    if (id === undefined) return;
    if (!this._emittedToolCallIds.has(id)) {
      this._emittedToolCallIds.add(id);
      this._emittedToolCallStartIds.add(id);
      events.push({ type: 'ToolCall', value: toolCall });
    }
  }

  private _resolveToolCallSlot(explicitIndex: number | undefined, ...keys: (string | undefined)[]): number {
    const validKeys = keys.filter((key): key is string => key !== undefined && key !== '');
    if (explicitIndex !== undefined) {
      this._usedToolCallSlots.add(explicitIndex);
      for (const key of validKeys) this._toolCallSlotByKey.set(key, explicitIndex);
      return explicitIndex;
    }
    for (const key of validKeys) {
      const mapped = this._toolCallSlotByKey.get(key);
      if (mapped !== undefined) {
        for (const alias of validKeys) this._toolCallSlotByKey.set(alias, mapped);
        return mapped;
      }
    }
    let nextSlot = 0;
    while (this._usedToolCallSlots.has(nextSlot)) nextSlot += 1;
    this._usedToolCallSlots.add(nextSlot);
    for (const key of validKeys) this._toolCallSlotByKey.set(key, nextSlot);
    return nextSlot;
  }

  _beginStreamingFunctionCall(item: JsonValue, outputIndex: number, events: StreamEvent[]): void {
    const itemId = string(field(item, 'id'));
    if (itemId === undefined) return;
    const callId = string(field(item, 'call_id')) ?? itemId;
    const name = string(field(item, 'name')) ?? '';
    const initialArguments = string(field(item, 'arguments')) ?? '';
    const existing = this._pendingFunctionCalls.get(itemId);
    const mergedArgs = existing && existing.arguments !== '' && initialArguments === ''
      ? existing.arguments
      : initialArguments;
    this._pendingFunctionCalls.set(itemId, { callId, name, outputIndex, arguments: mergedArgs });
    if (!this._emittedToolCallStartIds.has(callId) && !this._emittedToolCallIds.has(callId) && name !== '') {
      this._emittedToolCallStartIds.add(callId);
      events.push({ type: 'ToolCall', value: { index: outputIndex, id: callId, type: 'function', function: { name, arguments: mergedArgs } } });
    }
  }

  _appendFunctionCallArgumentsDelta(parsed: JsonValue, events: StreamEvent[]): void {
    const delta = string(field(parsed, 'delta'));
    if (delta === undefined || delta === '') return;
    const itemId = string(field(parsed, 'item_id'));
    const callId = string(field(parsed, 'call_id'));
    const lookupKey = itemId ?? callId;
    if (lookupKey === undefined) return;
    const existing = this._pendingFunctionCalls.get(lookupKey)
      ?? (callId !== undefined ? Array.from(this._pendingFunctionCalls.values()).find(pending => pending.callId === callId) : undefined);
    const outputIndex = this._resolveToolCallSlot(
      i64At(parsed, 'output_index') ?? existing?.outputIndex,
      itemId,
      callId,
      existing?.callId,
    );
    if (!existing) {
      this._pendingFunctionCalls.set(lookupKey, { callId: callId ?? '', name: '', outputIndex, arguments: delta });
      return;
    }
    existing.outputIndex = outputIndex;
    existing.arguments += delta;
    events.push({ type: 'ToolCall', value: { index: outputIndex, type: 'function', function: { arguments: delta } } });
  }

  _emitWebSearchItem(item: JsonValue, stage: string, events: StreamEvent[]): void {
    const id = string(field(item, 'id')) ?? string(field(item, 'call_id')) ?? '';
    const sources = array(field(item, 'sources')) ?? extractWebSearchSources(item);
    const hasSources = sources.length > 0;
    if (stage === 'completed') {
      const alreadyEmitted = this._emittedWebSearchIds.has(id);
      this._emittedWebSearchIds.add(id);
      if (alreadyEmitted && this._emittedWebSearchWithSourcesIds.has(id)) return;
      if (hasSources) this._emittedWebSearchWithSourcesIds.add(id);
    } else this._emittedWebSearchIds.add(id);
    const payload: JsonObject = { id, stage };
    if (stage === 'completed') payload.sources = structuredClone(sources);
    const fullItem = fullWebSearchItem(item);
    if (fullItem !== undefined && (!this.deepseekWebTools || stage === 'completed' || stage === 'failed')) payload.item = fullItem;
    events.push({ type: 'WebSearchCall', value: payload });
  }

  _emitWebSearchFromResponse(response: JsonValue, events: StreamEvent[]): void {
    let fallbackSources: JsonValue[] = [];
    for (const item of array(field(response, 'output')) ?? []) {
      if (field(item, 'type') === 'web_search_call') {
        const stage = string(field(item, 'status')) ?? 'completed';
        this._emitWebSearchItem(item, stage, events);
        fallbackSources = fallbackSources.concat(extractWebSearchSources(item));
      }
    }
    if (!fallbackSources.length || this.deepseekWebTools) {
      for (const item of array(field(response, 'output')) ?? []) {
        if (field(item, 'type') === 'message') fallbackSources = fallbackSources.concat(extractWebSearchSources(item));
      }
      if (fallbackSources.length) this._emitWebSearchItem({ id: 'resp_web_search', sources: fallbackSources }, 'completed', events);
    }
  }

  private _emitRefusalOnce(refusal: string, events: StreamEvent[]): void {
    if (this._emittedRefusal || refusal === '') return;
    this._emittedRefusal = true;
    events.push({ type: 'SafetyBlocked', value: { type: 'content_blocked', reason: 'refusal', details: refusal } });
  }

  parseStream(line: string): StreamEvent[] {
    const events: StreamEvent[] = [];
    let eventName: string | undefined;
    for (const rawLine of line.split('\n')) {
      const trimmed = rawLine.replace(/\r+$/, '');
      if (trimmed.startsWith('event:')) eventName = rustTrim(trimmed.slice(6));
    }
    const data = extractStreamDataPayload(line);
    if (data === null) return events;
    if (rustTrim(data) === '[DONE]') {
      events.push(this.deepseekModerated
        ? { type: 'SafetyBlocked', value: { type: 'provider_error', reason: 'missing_terminal', details: 'DeepSeek ended before the final response' } }
        : { type: 'Done' });
      return events;
    }
    const parsed = parseJson(data);
    if (parsed === undefined) return events;
    const parsedObject = object(parsed);
    if (parsedObject && !Object.hasOwn(parsedObject, 'type') && eventName !== undefined) parsedObject.type = eventName;
    const eventType = string(field(parsed, 'type')) ?? '';
    if (eventType === '') {
      const error = field(parsed, 'error');
      if (error !== undefined && error !== null) {
        this._logger?.error('[OpenAIResponsesAdapter] Untyped stream error: %s', JSON.stringify(error));
        events.push({ type: 'SafetyBlocked', value: { type: 'provider_error', reason: 'stream_error', details: structuredClone(error) } });
        return events;
      }
    }
    switch (eventType) {
      case 'response.output_text.delta': {
        if (this.deepseekModerated) break;
        const delta = string(field(parsed, 'delta'));
        if (delta !== undefined && delta !== '') { this._sawContentDelta = true; this._emittedContent = true; events.push({ type: 'ContentChunk', value: delta }); }
        break;
      }
      case 'response.output_text.done': {
        if (this.deepseekModerated) break;
        if (!this._sawContentDelta && !this._emittedContent) {
          const text = string(field(parsed, 'text')) ?? string(field(parsed, 'delta'));
          if (text !== undefined && text !== '') { this._emittedContent = true; events.push({ type: 'ContentChunk', value: text }); }
        }
        break;
      }
      case 'response.refusal.delta': {
        const delta = string(field(parsed, 'delta'));
        if (delta !== undefined && delta !== '') this._refusalBuffer += delta;
        break;
      }
      case 'response.refusal.done': {
        if (this.deepseekModerated) break;
        const refusal = string(field(parsed, 'refusal')) || string(field(parsed, 'text')) || this._refusalBuffer;
        if (refusal) this._emitRefusalOnce(refusal, events);
        break;
      }
      case 'response.content_part.done': {
        if (this.deepseekModerated) break;
        const part = field(parsed, 'part');
        const partType = string(field(part, 'type')) ?? '';
        if (partType === 'refusal') {
          const refusal = string(field(part, 'refusal')) || string(field(part, 'text')) || this._refusalBuffer;
          if (refusal) this._emitRefusalOnce(refusal, events);
        } else if ((partType === 'output_text' || partType === 'text') && !this._sawContentDelta && !this._emittedContent) {
          const text = string(field(part, 'text'));
          if (text !== undefined && text !== '') { this._emittedContent = true; events.push({ type: 'ContentChunk', value: text }); }
        }
        break;
      }
      case 'response.reasoning_text.delta':
      case 'response.reasoning_summary_text.delta': {
        if (this.deepseekModerated) break;
        const text = string(field(parsed, 'delta')) ?? string(field(parsed, 'text'));
        if (text !== undefined && text !== '') { this._sawReasoningDelta = true; this._emittedReasoning = true; events.push({ type: 'ReasoningChunk', value: text }); }
        break;
      }
      case 'response.reasoning_text.done':
      case 'response.reasoning_summary_text.done': {
        if (this.deepseekModerated) break;
        if (!this._sawReasoningDelta) {
          const text = string(field(parsed, 'text')) ?? string(field(parsed, 'delta'));
          if (text !== undefined && text !== '') { this._emittedReasoning = true; events.push({ type: 'ReasoningChunk', value: text }); }
        }
        break;
      }
      case 'response.output_item.added': {
        const item = field(parsed, 'item');
        if (item !== undefined) {
          const explicitIndex = i64At(parsed, 'output_index') ?? i64At(item, 'index');
          if (!this.deepseekModerated && field(item, 'type') === 'function_call') {
            const outputIndex = this._resolveToolCallSlot(explicitIndex, string(field(item, 'id')), string(field(item, 'call_id')));
            this._beginStreamingFunctionCall(item, outputIndex, events);
          }
          if (field(item, 'type') === 'web_search_call') this._emitWebSearchItem(item, string(field(item, 'status')) ?? 'in_progress', events);
        }
        break;
      }
      case 'response.output_item.done': {
        const item = field(parsed, 'item');
        if (item !== undefined) {
          if (!this.deepseekModerated) this._tryEmitReasoningItem(item, true, events);
          const explicitIndex = i64At(parsed, 'output_index') ?? i64At(item, 'index');
          const itemId = string(field(item, 'id'));
          const callId = string(field(item, 'call_id'));
          const pending = itemId === undefined ? undefined : this._pendingFunctionCalls.get(itemId);
          if (itemId !== undefined) this._pendingFunctionCalls.delete(itemId);
          const outputIndex = field(item, 'type') === 'function_call'
            ? this._resolveToolCallSlot(explicitIndex ?? pending?.outputIndex, itemId, callId, pending?.callId)
            : (explicitIndex ?? 0);
          const rawItemArgs = field(item, 'arguments');
          const hasArguments = (typeof rawItemArgs === 'string' && rawItemArgs !== '')
            || (rawItemArgs !== undefined && rawItemArgs !== null && typeof rawItemArgs !== 'string');
          if (this.deepseekModerated) {
            // Function calls, like text, are committed only by the final response.
          } else if (field(item, 'type') === 'function_call' && !hasArguments) {
            if (pending && pending.arguments !== '') this._emitResponseToolCall({ ...object(structuredClone(item))!, arguments: pending.arguments }, outputIndex, events);
            else this._emitResponseToolCall(item, outputIndex, events);
          } else this._emitResponseToolCall(item, outputIndex, events);
          if (field(item, 'type') === 'web_search_call') this._emitWebSearchItem(item, string(field(item, 'status')) ?? 'completed', events);
        }
        break;
      }
      case 'response.web_search_call.in_progress':
      case 'response.web_search_call.searching': {
        const defaultStage = eventType.endsWith('.in_progress') ? 'in_progress' : 'searching';
        const stage = string(field(parsed, 'stage')) ?? defaultStage;
        const id = string(field(parsed, 'call_id')) ?? string(field(parsed, 'item_id')) ?? '';
        events.push({ type: 'WebSearchCall', value: { id, stage } });
        break;
      }
      case 'response.web_search_call.completed': {
        const item = field(parsed, 'item');
        this._emitWebSearchItem(item === undefined ? parsed : item, 'completed', events);
        break;
      }
      case 'response.function_call_arguments.delta':
      case 'response.function_call.arguments.delta':
        if (!this.deepseekModerated) this._appendFunctionCallArgumentsDelta(parsed, events);
        break;
      case 'response.function_call_arguments.done':
      case 'response.function_call.arguments.done': {
        if (this.deepseekModerated) break;
        const itemId = string(field(parsed, 'item_id'));
        const pending = itemId === undefined ? undefined : this._pendingFunctionCalls.get(itemId);
        if (itemId !== undefined) this._pendingFunctionCalls.delete(itemId);
        const name = string(field(parsed, 'name')) ?? (pending && pending.name !== '' ? pending.name : undefined);
        const argumentsValue = string(field(parsed, 'arguments')) ?? (pending && pending.arguments !== '' ? pending.arguments : undefined);
        const callId = string(field(parsed, 'call_id')) ?? (pending && pending.callId !== '' ? pending.callId : undefined) ?? itemId;
        if (name !== undefined && callId !== undefined) {
          const item = { type: 'function_call', call_id: callId, name, arguments: argumentsValue ?? '{}' };
          const outputIndex = this._resolveToolCallSlot(
            i64At(parsed, 'output_index') ?? pending?.outputIndex,
            itemId,
            callId,
            pending?.callId,
          );
          this._emitResponseToolCall(item, outputIndex, events);
        }
        break;
      }
      case 'response.completed':
      case 'response.done': {
        const responseOption = field(parsed, 'response');
        const response = responseOption === undefined ? parsed : responseOption;
        if (this.deepseekModerated && this._deepseekBlocked(response, events)) break;
        if (!this._emittedRefusal) {
          const refusal = extractRefusalText(response) || this._refusalBuffer;
          if (refusal) this._emitRefusalOnce(refusal, events);
        }
        if (!this._emittedContent) {
          const content = this.deepseekWebTools ? deepseekCitedText(response) : extractOutputText(response);
          if (content !== undefined) { this._emittedContent = true; events.push({ type: 'ContentChunk', value: content }); }
        }
        if (!this._emittedReasoning) {
          const reasoningText = extractReasoningText(response);
          if (reasoningText !== undefined && reasoningText !== '') { this._emittedReasoning = true; events.push({ type: 'ReasoningChunk', value: reasoningText }); }
        }
        const usage = object(field(response, 'usage'));
        if (usage !== undefined && Object.keys(usage).length > 0) events.push({ type: 'Usage', value: structuredClone(usage) });
        this._emitReasoningAndToolCallsFromResponse(response, events);
        this._emitWebSearchFromResponse(response, events);
        events.push({ type: 'Done' });
        break;
      }
      case 'response.incomplete':
      case 'response.cancelled':
      case 'response.canceled': {
        const response = field(parsed, 'response');
        if (response !== undefined) {
          if (this.deepseekModerated && this._deepseekBlocked(response, events)) break;
          const truncated = field(field(response, 'incomplete_details'), 'reason') === 'max_output_tokens';
          if ((!this.deepseekModerated || truncated) && !this._emittedContent) {
            const content = this.deepseekWebTools ? deepseekCitedText(response) : extractOutputText(response);
            if (content !== undefined) { this._emittedContent = true; events.push({ type: 'ContentChunk', value: content }); }
          }
          if (!this.deepseekModerated) this._emitReasoningItemsFromResponse(response, events);
          this._emitWebSearchFromResponse(response, events);
          const usage = object(field(response, 'usage'));
          if (usage !== undefined && Object.keys(usage).length > 0) events.push({ type: 'Usage', value: structuredClone(usage) });
        }
        const incomplete = field(field(parsed, 'response'), 'incomplete_details');
        const details = incomplete === undefined ? structuredClone(parsed) : incomplete;
        events.push({ type: 'SafetyBlocked', value: { type: 'provider_error', reason: eventType, details } });
        break;
      }
      case 'response.failed':
      case 'error': {
        const errorOption = firstPresentOf(
          field(field(parsed, 'response'), 'error'),
          field(parsed, 'error'),
        );
        const errorDetail = errorOption === undefined ? structuredClone(parsed) : errorOption;
        this._logger?.error('[OpenAIResponsesAdapter] Stream failed event: %s', JSON.stringify(errorDetail));
        const usage = object(field(field(parsed, 'response'), 'usage'));
        if (usage !== undefined && Object.keys(usage).length > 0) events.push({ type: 'Usage', value: structuredClone(usage) });
        events.push({ type: 'SafetyBlocked', value: { type: 'provider_error', reason: eventType, details: errorDetail } });
        break;
      }
      default: break;
    }
    return events;
  }

  private _deepseekBlocked(response: JsonValue, events: StreamEvent[]): boolean {
    const refusal = deepseekRefusal(response);
    if (!refusal && field(field(response, 'incomplete_details'), 'reason') !== 'content_filter') return false;
    const usage = object(field(response, 'usage'));
    if (usage !== undefined && Object.keys(usage).length > 0) events.push({ type: 'Usage', value: structuredClone(usage) });
    events.push({ type: 'SafetyBlocked', value: { type: 'safety_error', reason: 'content_filter', details: refusal ?? null } });
    return true;
  }

  finishStream(): StreamEvent[] { return []; }
}
