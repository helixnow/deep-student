/** Complete history-to-messages phase, model2_pipeline.rs:5350–5818/6109–6122. */
import type { ApiConfig, Model2HistoryMessage } from '../api.ts';
import { AppError, type JsonValue } from '../../../platform/errors/api.ts';
import { charCount, rustTrim, takeChars, utf8ByteLength } from '../../../platform/util/portable.ts';
import { LATEX_OUTPUT_BRIEF } from '../../llm-providers/api.ts';
import { requestAdapterForConfig } from './adapters/registry.ts';
import { resolveQuirks } from './provider_quirks.ts';
import { mergeConsecutiveToolCalls, type ToolCallMessage } from './tool_calls.ts';
import { attachReasoningPassbackPayload } from './passback.ts';
import { shouldPassbackPlainAssistantReasoningForRequest } from './reasoning_policy.ts';
import { attachResponseReasoningReplayItem, attachWebSearchReplayItems } from './replay.ts';
import { appendInjectionToCurrentUserMessage, mergeConsecutiveUserMessagesRespectingTransients, transientUserContentsForMerge } from './injection.ts';
import { logDebug, logInfo } from './logging.ts';
import { detectImageFormatFromBase64 as imageFormat } from './image_format.ts';
import { canReplayReasoningState, sanitizeHistoryReasoningForTarget } from './reasoning_state_scope.ts';
import { effectiveApiProtocolForConfig } from './protocol.ts';

type JsonObject = { [key: string]: JsonValue };

export const SCOPED_THOUGHT_SIGNATURE_PREFIX = '__ds_sig_v1__:';

/** Bind a raw thought_signature to a provider/endpoint/model/protocol stateScope. */
export function scopeThoughtSignature(signature: string, stateScope: string): string {
  if (signature === '' || signature.startsWith(SCOPED_THOUGHT_SIGNATURE_PREFIX)) return signature;
  return `${SCOPED_THOUGHT_SIGNATURE_PREFIX}${stateScope}\n${signature}`;
}

/**
 * Unwrap a scoped thought_signature ONLY when its stateScope matches the target config.
 * Returns null for cross-provider/cross-protocol signatures so Gemini <-> Claude switches
 * never forward foreign raw signatures. Unscoped legacy signatures pass through unchanged.
 */
export function unwrapThoughtSignatureForTarget(
  signature: string | null | undefined,
  config: ApiConfig,
): string | null {
  if (signature == null || signature === '') return null;
  if (!signature.startsWith(SCOPED_THOUGHT_SIGNATURE_PREFIX)) return signature;
  const newline = signature.indexOf('\n');
  if (newline < 0) return null;
  const savedScope = signature.slice(SCOPED_THOUGHT_SIGNATURE_PREFIX.length, newline);
  const raw = signature.slice(newline + 1);
  if (raw === '' || !canReplayReasoningState(savedScope, config)) return null;
  return raw;
}

function sanitizeReplayReasoningItemForTarget(
  item: unknown,
  config: ApiConfig,
): JsonValue | undefined {
  if (item === undefined || item === null || typeof item !== 'object' || Array.isArray(item)) {
    return item as JsonValue | undefined;
  }
  const record = item as Record<string, unknown>;
  if (record.stateScope !== undefined && !canReplayReasoningState(record.stateScope, config)) {
    return undefined;
  }
  if (record.type === 'redacted_thinking' && effectiveApiProtocolForConfig(config) !== 'anthropic_messages') {
    return undefined;
  }
  if (Object.prototype.hasOwnProperty.call(record, 'stateScope')) {
    const cleaned = structuredClone(record);
    delete cleaned.stateScope;
    return cleaned as JsonValue;
  }
  return structuredClone(item) as JsonValue;
}

/** mod.rs:8549; intentionally concatenates without inserting separators. */
function coalesce(texts: readonly string[]): string | null {
  let result = '', count = 0;
  for (const [index, text] of texts.entries()) {
    let chunk = rustTrim(text);
    if (chunk === '') continue;
    const originalLength = charCount(chunk);
    if (originalLength > 1600) {
      chunk = takeChars(chunk, 1600);
      logDebug(`  [${index}] 注入段超限，截断 ${originalLength} -> ${charCount(chunk)} 字符`);
    }
    const length = charCount(chunk);
    if (count + length > 20_000) {
      logDebug(`  [${index}] 注入总量已达上限，停止继续追加（当前 ${count} 字符）`); break;
    }
    logDebug(`  [${index}] 收录注入段，长度 ${length} 字符`);
    result += chunk; count += length;
  }
  if (result === '') return null;
  logDebug(`[Inject] 合并注入文本总长度: ${count} 字符`);
  logDebug(`[Inject] 注入预览: ${takeChars(result, 200)}`);
  return result;
}

function multimodalParts(parts: NonNullable<Model2HistoryMessage['multimodal_content']>): JsonValue[] {
  return parts.map((part): JsonValue => part.type === 'text' ? { type: 'text', text: part.text }
    : { type: 'image_url', image_url: { url: `data:${part.mediaType};base64,${part.base64}` } });
}

export function toolMessageContent(config: ApiConfig, message: Model2HistoryMessage): JsonValue {
  return config.isMultimodal && message.multimodal_content?.length
    ? multimodalParts(message.multimodal_content) : message.content;
}

/** Ordered replay parts replace the fallback text and images. Legacy documents are stored separately. */
export function userMessageContent(config: ApiConfig, message: Model2HistoryMessage): JsonValue {
  let documents = '';
  if (message.doc_attachments?.length) {
    documents = '--- 附件内容 ---';
    for (const doc of message.doc_attachments) {
      const text = doc.text_content;
      documents += `\n\n【文档: ${doc.name}】\n${text != null && rustTrim(text) !== '' ? text : '[文档内容不可用]'}`;
    }
  }
  if (config.isMultimodal && message.multimodal_content?.length) {
    const parts = multimodalParts(message.multimodal_content);
    if (documents) parts.push({ type: 'text', text: documents });
    logInfo(`[LLMManager] Using multimodal_content mode with ${parts.length} parts (interleaved text/image)`);
    return parts;
  }
  const content = documents ? `${message.content}\n\n${documents}` : message.content;
  if (!config.isMultimodal || !message.image_base64?.length) return content;
  return [{ type: 'text', text: content }, ...message.image_base64.map(image =>
    ({ type: 'image_url', image_url: { url: `data:image/${imageFormat(image)};base64,${image}` } }))];
}

export function buildModel2Messages(config: ApiConfig, history: readonly Model2HistoryMessage[],
  systemPrompt: string | null, requestHasTools: boolean, injectionTexts: readonly string[], deepseekFiles = false): JsonValue[] {
  const messages: JsonObject[] = [{ role: 'system', content: [{ type: 'text',
    text: systemPrompt ?? `你是一个教学专家。请仔细分析这道错题，提供详细的解题思路和知识点讲解。\n\n${LATEX_OUTPUT_BRIEF}` }] }];
  const originals = new Map<ToolCallMessage, Model2HistoryMessage>();
  const normalized = history.map(original => {
    // Legacy unscoped history keeps its existing replay policy. Scoped state may
    // only be replayed against the exact provider/endpoint/model/protocol target.
    let message = original;
    const metadataScope = original.metadata !== null && typeof original.metadata === 'object' && !Array.isArray(original.metadata)
      && typeof original.metadata.stateScope === 'string'
      ? original.metadata.stateScope
      : null;
    const effectiveScope = original.stateScope ?? metadataScope;
    if (effectiveScope != null) {
      const candidate = original.stateScope != null ? original : { ...original, stateScope: effectiveScope };
      const sanitized = sanitizeHistoryReasoningForTarget([candidate], config)[0]!;
      if (sanitized !== candidate) {
        message = sanitized;
        if (message.metadata?.openai_responses_reasoning_item !== undefined) {
          const metadata = { ...message.metadata };
          delete metadata.openai_responses_reasoning_item;
          message = { ...message, metadata };
        }
      }
    }
    const unwrappedSignature = unwrapThoughtSignatureForTarget(message.thought_signature, config);
    if (unwrappedSignature !== (message.thought_signature ?? null)) {
      message = { ...message, thought_signature: unwrappedSignature };
    }
    if (message.metadata?.openai_responses_reasoning_item !== undefined) {
      const sanitizedItem = sanitizeReplayReasoningItemForTarget(message.metadata.openai_responses_reasoning_item, config);
      const metadata = { ...message.metadata };
      if (sanitizedItem === undefined) delete metadata.openai_responses_reasoning_item;
      else metadata.openai_responses_reasoning_item = sanitizedItem;
      message = { ...message, metadata };
    }
    const value: ToolCallMessage = { role: message.role, content: message.content, metadata: message.metadata,
      thinkingContent: message.thinking_content, thoughtSignature: message.thought_signature,
      toolCall: message.tool_call == null ? null : { id: message.tool_call.id, toolName: message.tool_call.tool_name, argsJson: message.tool_call.args_json } };
    originals.set(value, message); return value;
  });
  const adapter = requestAdapterForConfig(config), policy = resolveQuirks(config).reasoning_passback;
  const policyName = { no_passback: 'NoPassback', deep_seek_style: 'DeepSeekStyle', reasoning_details: 'ReasoningDetails' }[policy];
  let deepseekFileCount = 0;
  for (const merged of mergeConsecutiveToolCalls(normalized)) {
    if (merged.kind === 'mergedToolCalls') {
      const calls = merged.toolCalls.map(call => ({ id: call.id, type: 'function', function: { name: call.toolName, arguments: JSON.stringify(call.argsJson) } }));
      let assistant: JsonObject = { role: 'assistant', content: merged.content, tool_calls: calls };
      const thinking = merged.thinkingContent;
      if (thinking !== null && thinking !== '') {
        const formatted = adapter.formatToolCallMessage(calls, thinking);
        if (formatted !== null) {
          assistant = { role: 'assistant', content: formatted as JsonValue };
          logDebug(`[LLMManager] Adapter ${adapter.id} format: ${calls.length} tool_calls with thinking block (len=${utf8ByteLength(thinking)})`);
        } else if (policy !== 'no_passback') {
          attachReasoningPassbackPayload(assistant, policy, thinking);
          logDebug(`[LLMManager] Reasoning model: ${calls.length} tool_calls with thinking (policy=${policyName})`);
        } else logDebug(`[LLMManager] Merged ${calls.length} tool_calls into single assistant message (no custom format)`);
      } else if (thinking !== null && policy !== 'no_passback') {
        attachReasoningPassbackPayload(assistant, policy, thinking);
        logDebug(`[LLMManager] Reasoning model: ${calls.length} tool_calls with empty/present thinking payload (policy=${policyName})`);
      } else logDebug(`[LLMManager] Merged ${calls.length} tool_calls into single assistant message`);
      if (merged.thoughtSignature !== null) assistant.thought_signature = merged.thoughtSignature;
      if (merged.responseReasoningItem !== null) assistant.response_reasoning_item = merged.responseReasoningItem;
      messages.push(assistant); continue;
    }
    const message = originals.get(merged.message)!;
    if (message.role === 'user') {
      messages.push({ role: 'user', content: userMessageContent(config, message) });
      if (deepseekFiles && Array.isArray(message.metadata?.canonicalContent)) {
        const ids = new Set(message.metadata.canonicalContent.flatMap(part => {
          if (part && typeof part === 'object' && !Array.isArray(part) && part.type === 'file_ref'
            && part.deepseek_config_id === config.id && typeof part.deepseek_file_id === 'string'
            && part.deepseek_file_id.startsWith('file-api-')) return [part.deepseek_file_id];
          return [];
        }));
        if (ids.size) {
          deepseekFileCount += ids.size;
          if (deepseekFileCount > 20) throw AppError.validation('DeepSeek supports at most 20 files per request, including chat history');
          const user = messages.at(-1)!;
          const parts = Array.isArray(user.content) ? user.content : [{ type: 'text', text: user.content ?? '' }];
          user.content = [...[...ids].map(file_id => ({ type: 'input_file', file_id })), ...parts];
        }
      }
    } else if (message.role === 'assistant') {
      const thinking = message.thinking_content;
      const signature = message.thought_signature != null && message.thought_signature !== ''
        ? message.thought_signature : null;
      let assistant: JsonObject = { role: 'assistant', content: message.content };
      if (thinking != null && thinking !== '' && adapter.requiresThinkingInHistory(config)) {
        const formatted = adapter.formatToolCallMessage([], thinking);
        const blocks: JsonValue[] = formatted === null
          ? [{ type: 'thinking', thinking, ...(signature === null ? {} : { signature }) }]
          : Array.isArray(formatted) ? structuredClone(formatted) as JsonValue[] : [formatted as JsonValue];
        if (signature !== null) {
          for (const block of blocks) {
            if (block !== null && typeof block === 'object' && !Array.isArray(block)
              && (block as JsonObject).type === 'thinking'
              && !Object.prototype.hasOwnProperty.call(block, 'signature')) {
              (block as JsonObject).signature = signature;
              break;
            }
          }
        }
        if (message.content !== '') blocks.push({ type: 'text', text: message.content });
        assistant = { role: 'assistant', content: blocks };
      } else if (thinking != null && thinking !== '' && shouldPassbackPlainAssistantReasoningForRequest(config, requestHasTools)) {
        if (policy === 'deep_seek_style') assistant.reasoning_content = thinking;
        else if (policy === 'reasoning_details') assistant.reasoning_details = [{ type: 'thinking', text: thinking,
          ...(signature === null ? {} : { signature }) }];
      }
      if (signature !== null) assistant.thought_signature = signature;
      attachWebSearchReplayItems(message.metadata, assistant);
      attachResponseReasoningReplayItem(message.metadata, assistant);
      if (assistant.response_reasoning_item === undefined && effectiveApiProtocolForConfig(config) === 'anthropic_messages') {
        const item = message.metadata?.openai_responses_reasoning_item;
        if (item !== null && item !== undefined && typeof item === 'object' && !Array.isArray(item)
          && (item as Record<string, unknown>).type === 'redacted_thinking'
          && typeof (item as Record<string, unknown>).data === 'string') {
          assistant.response_reasoning_item = structuredClone(item) as JsonValue;
        }
      }
      messages.push(assistant);
    } else if (message.role === 'tool') {
      messages.push(message.tool_result == null ? { role: 'assistant', content: message.content }
        : { role: 'tool', tool_call_id: message.tool_result.call_id, content: toolMessageContent(config, message) });
    }
  }
  const transient = transientUserContentsForMerge([...history]);
  mergeConsecutiveUserMessagesRespectingTransients(messages, transient);
  const injection = coalesce(injectionTexts);
  if (injection !== null) appendInjectionToCurrentUserMessage(messages, injection, transient);
  return messages;
}
