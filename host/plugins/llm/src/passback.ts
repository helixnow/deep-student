/** 推理回传（model2_pipeline.rs attach_reasoning_passback_payload / V4 & Kimi K2.6/K2.7 自检）。 */
import type { ApiConfig } from '../api.ts';
import type { JsonValue } from '../../../platform/errors/api.ts';
import type { PassbackPolicy } from './adapters/base.ts';
import { isOfficialDeepseekV4 } from './adapters/deepseek.ts';
import { parseKVersion } from './adapters/moonshot.ts';
import { effectiveApiProtocolForConfig } from './protocol.ts';

type JsonObject = { [key: string]: JsonValue };

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonObject : null;
}

function isMistralConfig(config: ApiConfig): boolean {
  const provider = (config.providerType ?? '').toLowerCase();
  const scope = (config.providerScope ?? '').toLowerCase();
  const adapter = config.modelAdapter.toLowerCase();
  const baseUrl = config.baseUrl.toLowerCase();
  const model = config.model.toLowerCase();
  const slug = model.split('/').at(-1) ?? model;
  return provider === 'mistral'
    || scope === 'mistral'
    || adapter === 'mistral'
    || baseUrl.includes('mistral.ai')
    || slug.startsWith('mistral-')
    || slug.startsWith('magistral-');
}

function isKimiThinkingToolPassbackModel(config: ApiConfig): boolean {
  if (isMistralConfig(config)) return false;
  if (effectiveApiProtocolForConfig(config) === 'anthropic_messages') return false;
  const model = config.model.toLowerCase();
  if (!model.includes('kimi') && !model.includes('moonshot')) return false;
  const version = parseKVersion(config.model);
  return version !== null && version[0] === 2 && version[1] >= 6;
}

export function attachReasoningPassbackPayload(
  assistantMsg: Record<string, unknown>,
  policy: PassbackPolicy,
  thinking: string,
): void {
  if (policy === 'deep_seek_style') {
    assistantMsg.reasoning_content = thinking;
  } else if (policy === 'reasoning_details') {
    assistantMsg.reasoning_details = [{ type: 'thinking', text: thinking }];
  }
}

/**
 * 官方 DeepSeek V4 与 Kimi K2.6/K2.7 thinking + tools 必须全量回传 reasoning_content；
 * 缺失的 assistant(tool_calls) 补空串占位（空串是合法回传）。
 * 严格排除 Mistral/Magistral（避免 Mistral HTTP 422）。
 */
export function ensureOfficialDeepseekV4ReasoningPassback(
  body: Record<string, unknown>,
  config: ApiConfig,
): number {
  if (isMistralConfig(config)) return 0;
  if (!isOfficialDeepseekV4(config) && !isKimiThinkingToolPassbackModel(config)) return 0;
  const thinking = asObject(body.thinking);
  if (thinking?.type === 'disabled') return 0;
  const tools = body.tools;
  if (!Array.isArray(tools) || tools.length === 0) return 0;
  const messages = body.messages;
  if (!Array.isArray(messages)) return 0;
  let healed = 0;
  for (const message of messages) {
    const object = asObject(message);
    if (object === null) continue;
    const toolCalls = object.tool_calls;
    const isToolCallAssistant = object.role === 'assistant'
      && Array.isArray(toolCalls) && toolCalls.length > 0;
    if (!isToolCallAssistant) continue;
    if (typeof object.reasoning_content !== 'string') {
      object.reasoning_content = '';
      healed += 1;
    }
  }
  return healed;
}
