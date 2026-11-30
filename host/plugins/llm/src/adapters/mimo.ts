/** Xiaomi MiMo 适配器（adapters/mimo.rs）。 */
import type { ApiConfig } from '../../api.ts';
import {
  BaseAdapter, effectiveMaxTokens, getTrimmedEffort, mergeExtraBody, resolveEnableThinking,
  type JsonObject, type PassbackPolicy,
} from './base.ts';
import { AnthropicAdapter } from './anthropic.ts';
import { removeKey } from '../json_map.ts';
import { effectiveApiProtocolForConfig } from '../protocol.ts';

function normalizeMimoResponsesEffort(effort: string | null): string {
  switch (effort?.trim().toLowerCase()) {
    case 'none': case 'disabled': case 'off': return 'none';
    case 'minimal': case 'low': return 'low';
    case 'high': case 'xhigh': case 'max': case 'ultra': return 'high';
    default: return 'medium';
  }
}

export class MimoAdapter extends BaseAdapter {
  override readonly id: string = 'mimo';
  override get label(): string { return 'Xiaomi MiMo'; }
  override get description(): string { return 'MiMo 系列，支持 thinking.type 与 reasoning_content'; }

  static supportsThinking(config: ApiConfig): boolean {
    const model = config.model.toLowerCase();
    return !model.includes('tts') && (config.supportsReasoning || config.isReasoning);
  }

  override applyReasoningConfig(
    body: JsonObject, config: ApiConfig, enableThinking: boolean | null,
  ): boolean {
    removeKey(body, 'enable_thinking');
    removeKey(body, 'thinking_budget');
    removeKey(body, 'include_thoughts');
    removeKey(body, 'reasoning_effort');

    const protocol = effectiveApiProtocolForConfig(config);
    const isResponses = protocol === 'openai_responses';
    if (isResponses) {
      removeKey(body, 'thinking');
      removeKey(body, 'previous_response_id');
      removeKey(body, 'background');
      if (MimoAdapter.supportsThinking(config)) {
        const thinkingEnabled = resolveEnableThinking(config, enableThinking);
        const effort = thinkingEnabled
          ? normalizeMimoResponsesEffort(getTrimmedEffort(config))
          : 'none';
        body.reasoning = { effort };
      } else {
        removeKey(body, 'reasoning');
      }
    } else if (protocol === 'anthropic_messages') {
      removeKey(body, 'reasoning');
      if (MimoAdapter.supportsThinking(config)) {
        const thinkingEnabled = resolveEnableThinking(config, enableThinking);
        if (thinkingEnabled) {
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
      } else {
        removeKey(body, 'thinking');
      }
    } else if (MimoAdapter.supportsThinking(config)) {
      const thinkingEnabled = resolveEnableThinking(config, enableThinking);
      body.thinking = { type: thinkingEnabled ? 'enabled' : 'disabled' };
    } else {
      removeKey(body, 'thinking');
    }

    mergeExtraBody(body, config);
    if (isResponses) {
      removeKey(body, 'previous_response_id');
      removeKey(body, 'background');
      removeKey(body, 'thinking');
    }

    if (Object.prototype.hasOwnProperty.call(body, 'tool_choice') && body.tool_choice !== undefined) {
      if (typeof body.tool_choice !== 'string' || body.tool_choice !== 'auto') {
        body.tool_choice = 'auto';
      }
    }

    return true;
  }

  override shouldRemoveSamplingParams(_config: ApiConfig): boolean {
    void _config;
    return false;
  }

  override getPassbackPolicy(config: ApiConfig): PassbackPolicy {
    return MimoAdapter.supportsThinking(config) ? 'deep_seek_style' : 'no_passback';
  }
}
