/** MiniMax 专用适配器（adapters/minimax.rs）。 */
import type { ApiConfig } from '../../api.ts';
import { getTrimmedEffort, mergeExtraBody, type JsonObject, type PassbackPolicy } from './base.ts';
import { GenericOpenAIAdapter } from './generic_openai.ts';
import { removeKey } from '../json_map.ts';
import { effectiveApiProtocolForConfig } from '../protocol.ts';

export function parseMiniMaxVersion(model: string): [number, number] | null {
  const lower = model.toLowerCase();
  const bytes = new TextEncoder().encode(lower);
  let index = lower.indexOf('m');
  while (index !== -1) {
    const previous = index > 0 ? String.fromCharCode(bytes[index - 1]!) : '';
    if (index === 0 || !/^[a-z0-9]$/i.test(previous)) {
      const rest = lower.slice(index + 1);
      const majorMatch = /^\d+/.exec(rest);
      if (majorMatch !== null) {
        const major = Number.parseInt(majorMatch[0], 10);
        const afterMajor = rest.slice(majorMatch[0].length);
        let minor = 0;
        if (afterMajor.startsWith('.') || afterMajor.startsWith('-')) {
          // Rust 只接受 1~2 位 minor（`(1..=2).contains(&minor_str.len())`），
          // 更长的数字串按无 minor 处理。
          const minorMatch = /^\d+/.exec(afterMajor.slice(1));
          if (minorMatch !== null && minorMatch[0].length <= 2) {
            minor = Number.parseInt(minorMatch[0], 10);
          }
        }
        return [major, minor];
      }
    }
    index = lower.indexOf('m', index + 1);
  }
  return null;
}

function isM31OrLater(version: [number, number] | null): boolean {
  return version !== null && (version[0] > 3 || (version[0] === 3 && version[1] >= 1));
}

function normalizeMiniMaxEffort(effort: string | null, alwaysThink: boolean): string | null {
  switch (effort?.trim().toLowerCase()) {
    case undefined: case '': case 'unset': return null;
    case 'none': case 'disabled': case 'off': return alwaysThink ? 'low' : null;
    case 'minimal': case 'low': return 'low';
    case 'medium': return 'medium';
    case 'high': return 'high';
    case 'xhigh': return 'xhigh';
    case 'max': case 'ultra': return 'max';
    default: return null;
  }
}

export class MiniMaxAdapter extends GenericOpenAIAdapter {
  override readonly id: string = 'minimax';
  override get label(): string { return 'MiniMax'; }
  override get description(): string {
    return 'MiniMax 系列，M3/M3.1 支持 thinking:{adaptive/disabled} 与 effort 映射，Chat 端支持 reasoning_split';
  }

  override applyReasoningConfig(
    body: JsonObject, config: ApiConfig, enableThinking: boolean | null,
  ): boolean {
    removeKey(body, 'enable_thinking');
    removeKey(body, 'thinking_budget');
    removeKey(body, 'include_thoughts');

    const protocol = effectiveApiProtocolForConfig(config);
    const version = parseMiniMaxVersion(config.model);
    const supportsSwitch = version !== null && version[0] >= 3;
    const alwaysThink = isM31OrLater(version);

    if (supportsSwitch) {
      const existing = body.thinking;
      const bodyThinkingType =
        typeof existing === 'object' && existing !== null && !Array.isArray(existing)
          ? (existing as JsonObject).type : undefined;
      let thinkingOn: boolean;
      if (alwaysThink) {
        thinkingOn = true;
      } else {
        switch (bodyThinkingType) {
          case 'disabled': thinkingOn = false; break;
          case 'adaptive': case 'enabled': thinkingOn = true; break;
          default:
            thinkingOn = enableThinking ?? config.enableThinking ?? (config.thinkingEnabled || config.isReasoning);
        }
      }
      body.thinking = { type: thinkingOn ? 'adaptive' : 'disabled' };

      const thinkingDisabled = enableThinking === false
        || (enableThinking === null && config.enableThinking === false);
      const rawEffort = getTrimmedEffort(config) ?? (config.effort?.trim() || null);
      const mappedEffort = alwaysThink && thinkingDisabled
        ? 'low'
        : normalizeMiniMaxEffort(rawEffort, alwaysThink);
      if (thinkingOn && mappedEffort !== null) {
        if (protocol === 'anthropic_messages') {
          body.effort = mappedEffort;
          removeKey(body, 'reasoning_effort');
        } else {
          body.reasoning_effort = mappedEffort;
          removeKey(body, 'effort');
        }
      } else {
        removeKey(body, 'effort');
        removeKey(body, 'reasoning_effort');
        if (protocol === 'openai_responses' && !thinkingOn) {
          body.reasoning = { effort: 'none' };
        }
      }
    } else {
      removeKey(body, 'thinking');
      removeKey(body, 'effort');
      removeKey(body, 'reasoning_effort');
    }

    if (protocol === 'openai_chat_completions') {
      if (config.reasoningSplit !== null && config.reasoningSplit !== undefined) {
        body.reasoning_split = config.reasoningSplit;
      }
    } else {
      removeKey(body, 'reasoning_split');
    }
    return false;
  }

  override shouldRemoveSamplingParams(_config: ApiConfig): boolean {
    void _config;
    return false;
  }

  override applyCommonParams(body: JsonObject, config: ApiConfig): void {
    const protocol = effectiveApiProtocolForConfig(config);
    if (protocol === 'openai_chat_completions') {
      if (config.reasoningSplit !== null && config.reasoningSplit !== undefined) {
        body.reasoning_split = config.reasoningSplit;
      }
    }
    if (config.minP !== null && config.minP !== undefined) body.min_p = config.minP;
    if (config.topK !== null && config.topK !== undefined) body.top_k = config.topK;
    if (config.repetitionPenalty !== null && config.repetitionPenalty !== undefined) {
      body.repetition_penalty = config.repetitionPenalty;
    }
    mergeExtraBody(body, config);
    if (protocol !== 'openai_chat_completions') {
      removeKey(body, 'reasoning_split');
    }
  }

  override getPassbackPolicy(config: ApiConfig): PassbackPolicy {
    return config.isReasoning ? 'reasoning_details' : 'no_passback';
  }
}
