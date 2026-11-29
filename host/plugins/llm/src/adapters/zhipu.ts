/** 智谱 GLM 适配器（adapters/zhipu.rs）。 */
import type { ApiConfig } from '../../api.ts';
import {
  effectiveMaxTokens, getTrimmedEffort, mergeExtraBody, resolveEnableThinking, type JsonObject,
} from './base.ts';
import { AnthropicAdapter } from './anthropic.ts';
import { GenericOpenAIAdapter } from './generic_openai.ts';
import { removeKey } from '../json_map.ts';
import { effectiveApiProtocolForConfig, shouldUseOpenaiResponsesForConfig } from '../protocol.ts';

export class ZhipuAdapter extends GenericOpenAIAdapter {
  override readonly id: string = 'zhipu';
  override get label(): string { return '智谱 GLM'; }
  override get description(): string { return 'GLM 系列，支持 thinking.type/clear_thinking 参数'; }

  static supportsThinkingStatic(model: string): boolean {
    return ZhipuAdapter.supportsThinking(model);
  }

  static supportsThinking(model: string): boolean {
    if (ZhipuAdapter.isGlm53OrLater(model)) return true;
    const lower = model.toLowerCase();
    if (lower.includes('-flash') || lower.includes('4.1v')) return false;
    return ['glm-4.5', 'glm-4.6', 'glm-4.7', 'glm4.5', 'glm4.6', 'glm4.7', 'glm-5', 'glm5']
      .some((fragment) => lower.includes(fragment));
  }

  static supportsToolStream(model: string): boolean {
    const lower = model.toLowerCase();
    return ['glm-4.6', 'glm-4.7', 'glm4.6', 'glm4.7', 'glm-5', 'glm5']
      .some((fragment) => lower.includes(fragment));
  }

  static parseGlmVersion(model: string): [number, number] | null {
    const lower = model.toLowerCase();
    const index = lower.indexOf('glm');
    if (index === -1) return null;
    let rest = lower.slice(index + 3);
    if (rest.startsWith('-')) rest = rest.slice(1);
    const majorMatch = /^\d+/.exec(rest);
    if (majorMatch === null) return null;
    const major = Number.parseInt(majorMatch[0], 10);
    const afterMajor = rest.slice(majorMatch[0].length);
    let minor = 0;
    if (afterMajor.startsWith('.') || afterMajor.startsWith('-')) {
      const minorMatch = /^\d{1,2}/.exec(afterMajor.slice(1));
      if (minorMatch !== null) minor = Number.parseInt(minorMatch[0], 10);
    }
    return [major, minor];
  }

  static supportsReasoningEffort(model: string): boolean {
    const version = ZhipuAdapter.parseGlmVersion(model);
    if (version === null) return false;
    return version[0] > 5 || (version[0] === 5 && version[1] >= 2);
  }

  static isGlm53(model: string): boolean {
    const segment = model.trim().toLowerCase().split('/').at(-1) ?? '';
    return segment.startsWith('glm-5.3') || segment.startsWith('glm5.3');
  }

  static isGlm53OrLater(model: string): boolean {
    const version = ZhipuAdapter.parseGlmVersion(model);
    if (version === null) return false;
    return version[0] > 5 || (version[0] === 5 && version[1] >= 3);
  }

  override applyReasoningConfig(
    body: JsonObject, config: ApiConfig, enableThinking: boolean | null,
  ): boolean {
    removeKey(body, 'frequency_penalty');
    removeKey(body, 'presence_penalty');

    const protocol = effectiveApiProtocolForConfig(config);
    const canThink = ZhipuAdapter.supportsThinking(config.model);
    const isForcedEffortGen = ZhipuAdapter.isGlm53OrLater(config.model);
    const thinkingDisabled = enableThinking === false
      || (enableThinking === null && config.enableThinking === false);

    if (protocol === 'anthropic_messages') {
      removeKey(body, 'tool_stream');
      removeKey(body, 'reasoning_effort');
      const existingThinking = body.thinking;
      if (existingThinking !== null && typeof existingThinking === 'object' && !Array.isArray(existingThinking)) {
        removeKey(existingThinking as JsonObject, 'clear_thinking');
      }

      let enableThinkingValue = false;
      if ((canThink && !isForcedEffortGen) || config.supportsReasoning || isForcedEffortGen) {
        enableThinkingValue = isForcedEffortGen || resolveEnableThinking(config, enableThinking);
        if (enableThinkingValue) {
          const maxTokensRaw = body.max_tokens ?? body.max_completion_tokens;
          const maxTokens = typeof maxTokensRaw === 'number' && Number.isFinite(maxTokensRaw)
            ? Math.trunc(maxTokensRaw)
            : effectiveMaxTokens(config.maxOutputTokens, config.maxTokensLimit);
          const budgetTokens = AnthropicAdapter.validateBudgetTokens(
            config.thinkingBudget, maxTokens, 32_768,
          );
          body.thinking = { type: 'enabled', budget_tokens: budgetTokens };
        } else {
          body.thinking = { type: 'disabled' };
        }
      }

      if (enableThinkingValue && ZhipuAdapter.supportsReasoningEffort(config.model)) {
        if (isForcedEffortGen && thinkingDisabled) {
          body.effort = 'low';
        } else {
          const effort = getTrimmedEffort(config) ?? (config.effort?.trim() || null);
          if (effort !== null) {
            const lower = effort.toLowerCase();
            if (isForcedEffortGen) {
              let normalized: string;
              switch (lower) {
                case 'minimal': case 'low': normalized = 'low'; break;
                case 'medium': case 'high': case 'xhigh': normalized = 'high'; break;
                case 'none': case 'unset': case 'off': case 'disabled': normalized = 'low'; break;
                default: normalized = 'max';
              }
              body.effort = normalized;
            } else if (['low', 'medium', 'high', 'xhigh', 'max'].includes(lower)) {
              body.effort = lower;
            } else if (lower === 'minimal') {
              body.effort = 'low';
            }
          }
        }
      } else {
        removeKey(body, 'effort');
      }
      return false;
    }

    const thinking: JsonObject = {};
    let thinkingExplicitlyDisabled = false;
    if ((canThink && !isForcedEffortGen) || config.supportsReasoning || isForcedEffortGen) {
      const enableThinkingValue = isForcedEffortGen || resolveEnableThinking(config, enableThinking);
      thinking.type = enableThinkingValue ? 'enabled' : 'disabled';
      thinkingExplicitlyDisabled = !enableThinkingValue;
      if (config.includeThoughts) thinking.clear_thinking = false;
    }
    if (Object.keys(thinking).length > 0) body.thinking = thinking;

    if (ZhipuAdapter.supportsReasoningEffort(config.model)) {
      if (isForcedEffortGen) {
        if (thinkingDisabled) {
          body.reasoning_effort = 'low';
        } else {
          const effort = getTrimmedEffort(config);
          if (effort !== null) {
            const lower = effort.toLowerCase();
            let normalized: string;
            switch (lower) {
              case 'minimal': case 'low': normalized = 'low'; break;
              case 'medium': case 'high': case 'xhigh': normalized = 'high'; break;
              case 'none': case 'unset': case 'off': case 'disabled': normalized = 'low'; break;
              default: normalized = 'max';
            }
            body.reasoning_effort = normalized;
          }
        }
      } else if (thinkingExplicitlyDisabled) {
        removeKey(body, 'reasoning_effort');
      } else {
        const effort = getTrimmedEffort(config);
        if (effort !== null) {
          const lower = effort.toLowerCase();
          if (['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(lower)) {
            body.reasoning_effort = lower;
          }
        }
      }
    }

    if (shouldUseOpenaiResponsesForConfig(config)) {
      removeKey(body, 'tool_stream');
      if (thinkingExplicitlyDisabled) {
        body.reasoning = { effort: 'none' };
      }
    } else if (ZhipuAdapter.supportsToolStream(config.model)
      && Object.prototype.hasOwnProperty.call(body, 'tools')) {
      body.tool_stream = true;
    }
    return false;
  }

  override applyCommonParams(body: JsonObject, config: ApiConfig): void {
    if (effectiveApiProtocolForConfig(config) === 'anthropic_messages') {
      if (config.topK !== null && config.topK !== undefined) body.top_k = config.topK;
      mergeExtraBody(body, config);
      removeKey(body, 'tool_stream');
      removeKey(body, 'reasoning_effort');
      const thinking = body.thinking;
      if (thinking !== null && typeof thinking === 'object' && !Array.isArray(thinking)) {
        removeKey(thinking as JsonObject, 'clear_thinking');
      }
      return;
    }
    super.applyCommonParams(body, config);
  }

  override shouldRemoveSamplingParams(_config: ApiConfig): boolean {
    void _config;
    return false;
  }
}
