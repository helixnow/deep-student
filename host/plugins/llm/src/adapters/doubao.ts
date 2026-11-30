/** 字节豆包适配器（adapters/doubao.rs）。 */
import type { ApiConfig } from '../../api.ts';
import {
  getTrimmedEffort, resolveEnableThinking, type JsonObject, type PassbackPolicy,
} from './base.ts';
import { GenericOpenAIAdapter } from './generic_openai.ts';
import { removeKey } from '../json_map.ts';
import { shouldUseOpenaiResponsesForConfig } from '../protocol.ts';

function parseSeedVersion(model: string): [number, number] | null {
  const lower = model.toLowerCase();
  const idx = lower.indexOf('seed');
  if (idx === -1) return null;
  let rest = lower.slice(idx + 4);
  if (rest.startsWith('-') || rest.startsWith('_')) rest = rest.slice(1);
  const majorMatch = /^\d+/.exec(rest);
  if (majorMatch === null) return null;
  const major = Number.parseInt(majorMatch[0], 10);
  const afterMajor = rest.slice(majorMatch[0].length);
  let minor = 0;
  if (afterMajor.startsWith('-') || afterMajor.startsWith('.') || afterMajor.startsWith('_')) {
    const minorMatch = /^\d{1,2}/.exec(afterMajor.slice(1));
    if (minorMatch !== null) minor = Number.parseInt(minorMatch[0], 10);
  }
  return [major, minor];
}

export class DoubaoAdapter extends GenericOpenAIAdapter {
  override readonly id: string = 'doubao';
  override get label(): string { return '字节豆包'; }
  override get description(): string {
    return '豆包 Seed/Thinking 系列，支持 Seed 2.x 7 档 reasoning_effort 与 thinking.type';
  }

  static supportsAutoMode(model: string): boolean {
    const lower = model.toLowerCase();
    return lower.includes('seed') || lower.includes('thinking-pro-m');
  }

  static isThinkingModel(model: string): boolean {
    const lower = model.toLowerCase();
    return lower.includes('thinking') || lower.includes('seed');
  }

  static isSeed2OrLater(model: string): boolean {
    const lower = model.toLowerCase();
    if (lower.includes('seed-evolving') || lower.includes('seed_evolving')) return true;
    const version = parseSeedVersion(lower);
    return version !== null && version[0] >= 2;
  }

  static isSeed21OrLater(model: string): boolean {
    const version = parseSeedVersion(model.toLowerCase());
    return version !== null && (version[0] > 2 || (version[0] === 2 && version[1] >= 1));
  }

  static normalizeSeed2Effort(effort: string | null): string | null {
    switch (effort?.trim().toLowerCase()) {
      case undefined: case '': case 'unset': return null;
      case 'none': case 'disabled': case 'off': case 'minimal': return 'minimal';
      case 'low': return 'low';
      case 'medium': case 'auto': return 'medium';
      case 'high': return 'high';
      case 'xhigh': return 'xhigh';
      case 'max': case 'ultra': return 'max';
      default: return null;
    }
  }

  override applyReasoningConfig(
    body: JsonObject, config: ApiConfig, enableThinking: boolean | null,
  ): boolean {
    if (!config.supportsReasoning && !config.isReasoning && !DoubaoAdapter.isSeed2OrLater(config.model)) {
      return false;
    }
    const enableThinkingValue = resolveEnableThinking(config, enableThinking);

    if (DoubaoAdapter.isSeed2OrLater(config.model)) {
      const rawEffort = getTrimmedEffort(config);
      const rawLower = rawEffort?.toLowerCase() ?? null;
      const isExplicitDisable = rawLower === 'none' || rawLower === 'disabled' || rawLower === 'off';
      const normalized = DoubaoAdapter.normalizeSeed2Effort(rawEffort);

      if (shouldUseOpenaiResponsesForConfig(config)) {
        removeKey(body, 'thinking');
        removeKey(body, 'reasoning_effort');
        const defaultEffort = DoubaoAdapter.isSeed21OrLater(config.model) ? 'high' : 'medium';
        const effectiveEffort = !enableThinkingValue || isExplicitDisable
          ? 'minimal'
          : (normalized ?? defaultEffort);
        body.reasoning = { effort: effectiveEffort };
        return false;
      }

      removeKey(body, 'reasoning');
      if (!enableThinkingValue || isExplicitDisable) {
        body.thinking = { type: 'disabled' };
        removeKey(body, 'reasoning_effort');
      } else {
        body.thinking = { type: rawLower === 'auto' ? 'auto' : 'enabled' };
        if (normalized !== null) {
          body.reasoning_effort = normalized;
        } else {
          removeKey(body, 'reasoning_effort');
        }
      }
      return false;
    }

    let thinkingType: string;
    if (enableThinkingValue) {
      if (DoubaoAdapter.supportsAutoMode(config.model)) {
        const effort = config.reasoningEffort?.toLowerCase();
        thinkingType = effort === 'auto' || effort === 'medium' ? 'auto' : 'enabled';
      } else {
        thinkingType = 'enabled';
      }
    } else {
      thinkingType = 'disabled';
    }
    body.thinking = { type: thinkingType };
    return false;
  }

  override shouldRemoveSamplingParams(_config: ApiConfig): boolean {
    void _config;
    return false;
  }

  override getPassbackPolicy(config: ApiConfig): PassbackPolicy {
    return config.isReasoning || config.supportsReasoning || DoubaoAdapter.isThinkingModel(config.model)
      ? 'deep_seek_style' : 'no_passback';
  }
}
