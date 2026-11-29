/** 阿里通义千问适配器（adapters/qwen.rs）。 */
import type { ApiConfig } from '../../api.ts';
import {
  getTrimmedEffort, resolveEnableThinking, type JsonObject, type PassbackPolicy,
} from './base.ts';
import { GenericOpenAIAdapter } from './generic_openai.ts';
import { removeKey } from '../json_map.ts';
import { baseUrlHost, isOfficialDashScopeHost } from '../protocol.ts';

const FORCED_QWEN37_MAX = [
  'qwen3.7-max-preview', 'qwen3-7-max-preview', 'qwen3.7-max-2026-05-17',
  'qwen3-7-max-2026-05-17', 'qwen3.7-max-20260517', 'qwen3-7-max-20260517',
];

function hasJsonObjectResponseFormat(body: JsonObject): boolean {
  const format = body.response_format;
  if (typeof format !== 'object' || format === null || Array.isArray(format)) return false;
  const typeValue = (format as JsonObject).type;
  return typeof typeValue === 'string' && typeValue.trim().toLowerCase() === 'json_object';
}

export class QwenAdapter extends GenericOpenAIAdapter {
  override readonly id: string = 'qwen';
  override get label(): string { return '通义千问'; }
  override get description(): string { return 'Qwen 系列，支持 enable_thinking/thinking_budget 参数'; }

  static isQwen4Model(model: string): boolean {
    const segment = model.trim().toLowerCase().split('/').at(-1) ?? '';
    return /^qwen-?4(?:\b|[-._])/.test(segment);
  }

  static isForcedThinkingModel(model: string): boolean {
    const lower = model.toLowerCase();
    if (lower.includes('qwq')) return true;
    if (FORCED_QWEN37_MAX.some((value) => lower.includes(value))) return true;
    return (lower.includes('qwen3') || QwenAdapter.isQwen4Model(model))
      && lower.split(/[-_/]/).some((token) => token === 'thinking');
  }

  static isSiliconflow(config: ApiConfig): boolean {
    const host = baseUrlHost(config.baseUrl);
    return config.providerType?.toLowerCase() === 'siliconflow'
      || host === 'siliconflow.cn' || host.endsWith('.siliconflow.cn')
      || host === 'siliconflow.com' || host.endsWith('.siliconflow.com');
  }

  static isDashscope(config: ApiConfig): boolean {
    return config.providerType?.toLowerCase() === 'qwen'
      || isOfficialDashScopeHost(baseUrlHost(config.baseUrl));
  }

  static supportsPreserveThinking(model: string): boolean {
    const lower = model.trim().toLowerCase();
    return lower.includes('qwen3.6')
      || lower.includes('qwen3.7')
      || lower.includes('qwen3.8')
      || QwenAdapter.isQwen4Model(model);
  }

  static isQwen38EffortModel(model: string): boolean {
    const segment = model.trim().toLowerCase().split('/').at(-1) ?? '';
    return segment.startsWith('qwen3.8');
  }

  static supportsQwenEffort(model: string): boolean {
    return QwenAdapter.isQwen38EffortModel(model) || QwenAdapter.isQwen4Model(model);
  }

  static isQwen38OmniModel(model: string): boolean {
    const lower = model.trim().toLowerCase();
    return (lower.includes('qwen3.8') || QwenAdapter.isQwen4Model(model)) && lower.includes('omni');
  }

  static normalizeQwen38Effort(effort: string | null, isOmni: boolean): string | null {
    const normalized = effort?.trim().toLowerCase();
    switch (normalized) {
      case undefined: case '': case 'unset': return null;
      case 'none': return isOmni ? 'none' : null;
      case 'minimal': case 'low': return 'low';
      case 'medium': return 'medium';
      case 'high': case 'xhigh': case 'max': case 'ultra': return 'xhigh';
      default: return null;
    }
  }

  override applyReasoningConfig(
    body: JsonObject, config: ApiConfig, enableThinking: boolean | null,
  ): boolean {
    const isSiliconflow = QwenAdapter.isSiliconflow(config);
    const isDashscope = QwenAdapter.isDashscope(config);
    if (isDashscope) removeKey(body, 'frequency_penalty');

    const jsonObjectConflict = hasJsonObjectResponseFormat(body);
    const forcedThinking = QwenAdapter.isForcedThinkingModel(config.model);
    const supportsEffort = QwenAdapter.supportsQwenEffort(config.model);
    const isOmni = supportsEffort && QwenAdapter.isQwen38OmniModel(config.model);
    let qwenEffort = supportsEffort
      ? QwenAdapter.normalizeQwen38Effort(getTrimmedEffort(config), isOmni) : null;
    let thinkingDisabled = !forcedThinking
      && (enableThinking === false || (enableThinking === null && config.enableThinking === false));

    if (config.supportsReasoning || forcedThinking) {
      // DashScope returns HTTP 400 when response_format={type:'json_object'} and enable_thinking=true are combined.
      const enableThinkingValue = jsonObjectConflict
        ? false
        : (forcedThinking || resolveEnableThinking(config, enableThinking));
      body.enable_thinking = enableThinkingValue;
      thinkingDisabled = !enableThinkingValue;
      if (supportsEffort && !enableThinkingValue) {
        qwenEffort = isOmni ? 'none' : null;
      }
      if (isDashscope && QwenAdapter.supportsPreserveThinking(config.model)) {
        body.preserve_thinking = enableThinkingValue && config.includeThoughts;
      }
      if (!jsonObjectConflict && enableThinkingValue && config.thinkingBudget !== null && config.thinkingBudget !== undefined
        && qwenEffort === null) {
        const sanitized = isSiliconflow
          ? Math.min(32768, Math.max(128, config.thinkingBudget))
          : Math.max(0, config.thinkingBudget);
        if (sanitized > 0) body.thinking_budget = sanitized;
      } else if (jsonObjectConflict || !enableThinkingValue) {
        removeKey(body, 'thinking_budget');
      }
    }

    if (isDashscope || isSiliconflow || thinkingDisabled) {
      removeKey(body, 'reasoning_effort');
    } else if (!jsonObjectConflict) {
      const effort = getTrimmedEffort(config);
      if (effort !== null && effort.toLowerCase() !== 'none' && effort.toLowerCase() !== 'unset') {
        body.reasoning_effort = effort.toLowerCase();
      }
    }

    if (supportsEffort) {
      if (jsonObjectConflict || thinkingDisabled) {
        if (isOmni) body.reasoning_effort = 'none';
        else removeKey(body, 'reasoning_effort');
        removeKey(body, 'thinking_budget');
      } else if (qwenEffort !== null) {
        body.reasoning_effort = qwenEffort;
        removeKey(body, 'thinking_budget');
      } else if (isOmni) {
        body.reasoning_effort = 'xhigh';
        removeKey(body, 'thinking_budget');
      }
    }
    return false;
  }

  override applyCommonParams(body: JsonObject, config: ApiConfig): void {
    super.applyCommonParams(body, config);
    if (hasJsonObjectResponseFormat(body)) {
      if (Object.prototype.hasOwnProperty.call(body, 'enable_thinking')) {
        body.enable_thinking = false;
      }
      if (Object.prototype.hasOwnProperty.call(body, 'preserve_thinking')) {
        body.preserve_thinking = false;
      }
      removeKey(body, 'thinking_budget');
      if (QwenAdapter.supportsQwenEffort(config.model) && QwenAdapter.isQwen38OmniModel(config.model)) {
        body.reasoning_effort = 'none';
      } else {
        removeKey(body, 'reasoning_effort');
      }
    }
  }

  override shouldRemoveSamplingParams(_config: ApiConfig): boolean {
    void _config;
    return false;
  }

  override getPassbackPolicy(config: ApiConfig): PassbackPolicy {
    return config.supportsReasoning || config.isReasoning ? 'deep_seek_style' : 'no_passback';
  }
}
