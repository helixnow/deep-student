/** 百度文心 ERNIE / 千帆 v2 适配器（adapters/ernie.rs）。 */
import type { ApiConfig } from '../../api.ts';
import {
  getTrimmedEffort, mergeExtraBody, resolveEnableThinking,
  type JsonObject, type PassbackPolicy,
} from './base.ts';
import { GenericOpenAIAdapter } from './generic_openai.ts';
import { matchesProviderOfficialHost } from '../../../llm-providers/portable.ts';
import { removeKey } from '../json_map.ts';
import { baseUrlHost, effectiveApiProtocolForConfig } from '../protocol.ts';

function isErnieConfig(config: ApiConfig): boolean {
  const adapter = config.modelAdapter.toLowerCase();
  if (adapter === 'ernie' || adapter === 'baidu') return true;
  const provider = config.providerType?.toLowerCase();
  if (provider === 'ernie' || provider === 'baidu') return true;
  return matchesProviderOfficialHost('ernie', baseUrlHost(config.baseUrl));
}

/** 千帆 v2 Chat Completions 规范化：剥离不兼容字段与 cache_control，压平 system 文本块。 */
export function normalizeErnieChatRequest(body: unknown, config: ApiConfig): void {
  if (!isErnieConfig(config) || effectiveApiProtocolForConfig(config) !== 'openai_chat_completions') return;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return;
  const map = body as JsonObject;
  for (const key of [
    'cache_control',
    'prompt_cache_key',
    'prompt_cache_retention',
    'prompt_cache_options',
    'enable_thinking',
    'reasoning_split',
  ]) {
    removeKey(map, key);
  }
  const messages = map.messages;
  if (!Array.isArray(messages)) return;
  for (const value of messages) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
    const message = value as JsonObject;
    removeKey(message, 'cache_control');
    if (!Array.isArray(message.content)) continue;
    const parts = message.content;
    for (const part of parts) {
      if (typeof part === 'object' && part !== null && !Array.isArray(part)) {
        removeKey(part as JsonObject, 'cache_control');
      }
    }
    if (message.role !== 'system') continue;
    const texts: string[] = [];
    let allText = true;
    for (const part of parts) {
      if (typeof part === 'string') {
        texts.push(part);
      } else if (
        typeof part === 'object' && part !== null && !Array.isArray(part)
        && (part as JsonObject).type === 'text'
        && typeof (part as JsonObject).text === 'string'
      ) {
        texts.push((part as JsonObject).text as string);
      } else {
        allText = false;
        break;
      }
    }
    if (allText && texts.length === parts.length) {
      message.content = texts.join('\n');
    }
  }
}

export class ErnieAdapter extends GenericOpenAIAdapter {
  override readonly id: string = 'ernie';
  override get label(): string { return '百度文心'; }
  override get description(): string {
    return 'ERNIE/千帆 v2 系列，支持 thinking.type/reasoning_effort/penalty_score 参数';
  }

  static isThinkingModel(model: string): boolean {
    const lower = model.toLowerCase();
    return lower.includes('ernie-5.0-thinking') || lower.includes('ernie-5-thinking')
      || lower.includes('ernie5-thinking') || lower.includes('ernie-5.1-thinking')
      || lower.includes('ernie-5.5') || lower.includes('ernie5.5')
      || lower.includes('ernie-light-dt') || lower.includes('ernie-x1')
      || lower.includes('ernie_x1');
  }

  static supportsThinkingBudget(model: string): boolean {
    return model.toLowerCase().includes('deepseek');
  }

  static isHostedDeepseek(model: string): boolean {
    return model.toLowerCase().includes('deepseek');
  }

  override applyReasoningConfig(
    body: JsonObject, config: ApiConfig, enableThinking: boolean | null,
  ): boolean {
    const canThink = ErnieAdapter.isThinkingModel(config.model)
      || config.supportsReasoning || config.isReasoning;
    const thinkingEnabled = canThink
      ? resolveEnableThinking(config, enableThinking)
      : !(enableThinking === false || config.enableThinking === false);
    if (canThink) {
      body.thinking = { type: thinkingEnabled ? 'enabled' : 'disabled' };
      removeKey(body, 'enable_thinking');
    }

    if (ErnieAdapter.isHostedDeepseek(config.model)) {
      if (thinkingEnabled) {
        const effort = getTrimmedEffort(config);
        if (effort !== null) {
          const lower = effort.toLowerCase();
          if (lower === 'low' || lower === 'medium' || lower === 'high' || lower === 'max') {
            body.reasoning_effort = lower;
          } else if (lower === 'xhigh') {
            body.reasoning_effort = 'max';
          }
        }
      } else {
        removeKey(body, 'reasoning_effort');
      }
    } else if (getTrimmedEffort(config) !== null) {
      removeKey(body, 'reasoning_effort');
    }

    if (!ErnieAdapter.supportsThinkingBudget(config.model)) removeKey(body, 'thinking_budget');
    return false;
  }

  override shouldRemoveSamplingParams(config: ApiConfig): boolean {
    return ErnieAdapter.isThinkingModel(config.model)
      || config.isReasoning || config.supportsReasoning;
  }

  override getPassbackPolicy(config: ApiConfig): PassbackPolicy {
    return ErnieAdapter.isThinkingModel(config.model)
      || config.supportsReasoning || config.isReasoning
      ? 'deep_seek_style' : 'no_passback';
  }

  override applyCommonParams(body: JsonObject, config: ApiConfig): void {
    if (config.minP !== null && config.minP !== undefined) body.min_p = config.minP;
    if (config.topK !== null && config.topK !== undefined) body.top_k = config.topK;
    if (config.repetitionPenalty !== null && config.repetitionPenalty !== undefined) {
      body.penalty_score = config.repetitionPenalty;
    }
    mergeExtraBody(body, config);
  }
}
