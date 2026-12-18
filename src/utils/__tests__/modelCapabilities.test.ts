import { describe, expect, it } from 'vitest';
import {
  getModelDefaultParameters,
  inferCapabilities,
  inferInputContextBudget,
  inferModelContextWindow,
} from '../modelCapabilities';
import { inferApiCapabilities } from '../apiCapabilityEngine';
import { resolveReasoningControl } from '../reasoning/registry';

describe('GPT-6.3 Astra', () => {
  it('keeps the provider-specific windows, API input cap and reasoning controls on import', () => {
    for (const [providerScope, contextWindow] of [['openai', 1_050_000], ['openai_codex', 272_000]] as const) {
      const id = 'gpt-6.3-astra';
      expect(inferApiCapabilities({ id, providerScope })).toMatchObject({
        contextWindow, contextWindowSource: 'registry', maxOutputTokens: 128_000,
        vision: true, functionCalling: true, webSearch: true, reasoning: true, supportsReasoningEffort: true,
      });
      expect(getModelDefaultParameters(id, { providerScope })).toMatchObject({
        reasoningEffort: 'medium', maxOutputTokens: 128_000, enableThinking: true,
      });
      const control = resolveReasoningControl({ model: id, adapterId: 'general' });
      expect(control.canDisable).toBe(false);
      expect(control.options.map(item => item.value)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    }
    const modelLike = 'openai/gpt-6.3-astra';
    expect(inferInputContextBudget({ modelLike, maxOutputTokens: 8192 })).toBe(922_000);
    expect(inferInputContextBudget({ modelLike, userContextLimit: 64_000 })).toBe(64_000);
  });
});

describe('modelCapabilities DeepSeek version defaults', () => {
  it('uses DeepSeek Flash as the shared multimodal DeepSeek adapter family', () => {
    const caps = inferCapabilities({ id: 'deepseek-flash', providerScope: 'deepseek' });

    expect(caps.isMultimodal).toBe(true);
    expect(caps.isReasoning).toBe(true);
    expect(caps.supportsReasoning).toBe(true);
    expect(caps.supportsTools).toBe(true);
    expect(getModelDefaultParameters('deepseek-flash', { providerScope: 'deepseek' })).toMatchObject({
      enableThinking: true,
      reasoningEffort: 'high',
      maxOutputTokens: 65_536,
    });
  });

  it('detects DeepSeek V4 as the shared DeepSeek adapter family', () => {
    const caps = inferCapabilities({ id: 'deepseek-v4-pro', providerScope: 'deepseek' });

    expect(caps.modelAdapter).toBe('deepseek');
    expect(caps.supportsReasoning).toBe(true);
    expect(caps.supportsTools).toBe(true);
  });

  it('uses official DeepSeek V4 defaults with reasoning effort and 64K request default', () => {
    const defaults = getModelDefaultParameters('deepseek-v4-pro', { providerScope: 'deepseek' });

    expect(defaults).toMatchObject({
      enableThinking: true,
      includeThoughts: true,
      reasoningEffort: 'high',
      maxOutputTokens: 65_536,
      temperature: 0.6,
    });
    expect(defaults).not.toHaveProperty('thinkingBudget');
    expect(defaults.maxOutputTokens).toBe(65_536);
  });

  it('keeps SiliconFlow DeepSeek V3.2 defaults unchanged', () => {
    expect(getModelDefaultParameters('deepseek-ai/DeepSeek-V3.2', { providerScope: 'siliconflow' })).toEqual({
      enableThinking: true,
      reasoningEffort: 'medium',
      thinkingBudget: 8192,
      includeThoughts: true,
      temperature: 0.6,
    });
  });

  it('uses high/max effort defaults for SiliconFlow V4-shaped ids', () => {
    const defaults = getModelDefaultParameters('deepseek-ai/DeepSeek-V4-Pro', { providerScope: 'siliconflow' });

    expect(defaults).toMatchObject({
      enableThinking: true,
      includeThoughts: true,
      reasoningEffort: 'high',
      maxOutputTokens: 32_768,
      temperature: 0.6,
    });
    expect(defaults).not.toHaveProperty('thinkingBudget');
  });

  it('distinguishes DeepSeek V4 and V3.2 context windows', () => {
    expect(inferModelContextWindow({ id: 'deepseek-v4-pro', providerScope: 'deepseek' })).toBe(1_000_000);
    expect(inferModelContextWindow({ id: 'deepseek-ai/DeepSeek-V3.2', providerScope: 'siliconflow' })).toBe(128_000);
  });
});

describe('inferModelContextWindow registry small-context passthrough', () => {
  it('keeps registry-confirmed qwen3.5-32b at 32768 instead of lifting to >=100K', () => {
    const descriptor = { id: 'qwen3.5-32b', providerScope: 'siliconflow' };

    expect(inferModelContextWindow(descriptor)).toBe(32_768);
    // P0 回归：命中注册表后不得再走 maxOutputTokens 启发式（旧逻辑会抬到 >=100K）
    expect(inferModelContextWindow(descriptor, 8_192)).toBe(32_768);
    expect(inferModelContextWindow(descriptor, 65_536)).toBe(32_768);
  });

  it('keeps SiliconFlow provider-prefixed Qwen3.5-32B ids at 32768', () => {
    expect(
      inferModelContextWindow({ id: 'Qwen/Qwen3.5-32B', providerScope: 'siliconflow' }, 8_192)
    ).toBe(32_768);
  });

  it('keeps registry-confirmed glm-4.5v at 64000 instead of lifting to >=100K', () => {
    expect(inferModelContextWindow('glm-4.5v')).toBe(64_000);
    expect(inferModelContextWindow('glm-4.5v', 8_192)).toBe(64_000);
    expect(inferModelContextWindow({ id: 'glm-4.5v' }, 96_000)).toBe(64_000);
  });

  it('keeps rule hits above the fallback unchanged', () => {
    expect(inferModelContextWindow('claude-fable-5', 8_192)).toBe(1_000_000);
    expect(inferModelContextWindow('gemini-2.5-pro')).toBe(1_000_000);
  });

  it('still applies the maxOutputTokens heuristic only for unmatched models', () => {
    // 未命中且无 maxOutputTokens：返回 DEFAULT_FALLBACK_CONTEXT_WINDOW (100_000)
    expect(inferModelContextWindow('mystery-model-x')).toBe(100_000);
    // 未命中 + maxOutputTokens：max(100_000, 4 * maxOutputTokens)
    expect(inferModelContextWindow('mystery-model-x', 8_192)).toBe(100_000);
    expect(inferModelContextWindow('mystery-model-x', 50_000)).toBe(200_000);
  });
});

describe('modelCapabilities OpenAI GPT-5 defaults', () => {
  it('uses OpenAI GPT-5.5 defaults with reasoning effort and verbosity', () => {
    expect(getModelDefaultParameters('gpt-5.5', { providerScope: 'openai' })).toMatchObject({
      enableThinking: true,
      includeThoughts: true,
      reasoningEffort: 'medium',
      verbosity: 'medium',
      maxOutputTokens: 128_000,
      temperature: 1.0,
    });
  });

  it('uses stronger defaults for OpenAI GPT-5.5 Pro and GPT-5 Pro', () => {
    expect(getModelDefaultParameters('gpt-5.5-pro', { providerScope: 'openai' })).toMatchObject({
      reasoningEffort: 'high',
      verbosity: 'medium',
    });

    expect(getModelDefaultParameters('gpt-5-pro', { providerScope: 'openai' })).toMatchObject({
      reasoningEffort: 'high',
      verbosity: 'medium',
    });
  });

  it('uses lower-cost defaults for GPT-5.4 mini and nano variants', () => {
    expect(getModelDefaultParameters('gpt-5.4-mini', { providerScope: 'openai' })).toMatchObject({
      reasoningEffort: 'medium',
      verbosity: 'medium',
    });

    expect(getModelDefaultParameters('gpt-5.4-nano', { providerScope: 'openai' })).toMatchObject({
      reasoningEffort: 'low',
      verbosity: 'low',
    });
  });
});

describe('modelCapabilities NVIDIA provider defaults', () => {
  it('keeps NVIDIA-hosted vendor/model ids on the generic adapter path', () => {
    const deepseekCaps = inferCapabilities({
      id: 'deepseek-ai/deepseek-v4-flash',
      providerScope: 'nvidia',
    });
    const qwenCaps = inferCapabilities({
      id: 'qwen/qwen3.5-122b-a10b',
      providerScope: 'nvidia',
    });

    expect(deepseekCaps.modelAdapter).toBe('general');
    expect(qwenCaps.modelAdapter).toBe('general');
    expect(deepseekCaps.supportsReasoning).toBe(true);
  });

  it('does not inject thinking parameters by default for NVIDIA-hosted reasoning models', () => {
    const defaults = getModelDefaultParameters('deepseek-ai/deepseek-v4-flash', {
      providerScope: 'nvidia',
    });

    expect(defaults).not.toHaveProperty('enableThinking');
    expect(defaults).not.toHaveProperty('reasoningEffort');
    expect(defaults).not.toHaveProperty('thinkingBudget');
    expect(defaults).not.toHaveProperty('includeThoughts');
  });
});

describe('modelCapabilities Xiaomi MiMo provider defaults', () => {
  it('keeps MiMo hosted models on the MiMo adapter path', () => {
    const proCaps = inferCapabilities({
      id: 'mimo-v2.5-pro',
      providerScope: 'mimo',
    });
    const omniCaps = inferCapabilities({
      id: 'mimo-v2.5',
      providerScope: 'mimo',
    });

    expect(proCaps.modelAdapter).toBe('mimo');
    expect(proCaps.supportsReasoning).toBe(true);
    expect(proCaps.supportsTools).toBe(true);
    expect(omniCaps.modelAdapter).toBe('mimo');
    expect(omniCaps.isMultimodal).toBe(true);
  });

  it('uses MiMo model-specific token and sampling defaults', () => {
    expect(getModelDefaultParameters('mimo-v2.5-pro', { providerScope: 'mimo' })).toMatchObject({
      enableThinking: true,
      includeThoughts: true,
      maxOutputTokens: 131_072,
      temperature: 1.0,
    });

    expect(getModelDefaultParameters('mimo-v2-flash', { providerScope: 'mimo' })).toMatchObject({
      enableThinking: false,
      includeThoughts: false,
      maxOutputTokens: 65_536,
      temperature: 0.3,
    });
  });
});

// 2B 内置 Qwen 模型补默认参数
describe('modelCapabilities Qwen builtin defaults (2B)', () => {
  it.each([
    'qwen3.7-max',
    'qwen3.7-plus',
    'qwen3.6-flash',
    'qwen3-max',
    'qwen3.5-plus',
    'qwen3.5-flash',
    'qwen-plus',
    'qwen-turbo',
    'qwen-flash',
    'qwen3.5-397b-a17b',
    'qwen3.5-122b-a10b',
  ])('gives %s enableThinking=true + medium effort + 4096 budget', (model) => {
    const defaults = getModelDefaultParameters(model, { providerScope: 'qwen' });
    expect(defaults).toMatchObject({
      enableThinking: true,
      reasoningEffort: 'medium',
      thinkingBudget: 4096,
      includeThoughts: true,
      temperature: 0.7,
    });
  });

  it('qwq-plus keeps thinking (forced) default', () => {
    const defaults = getModelDefaultParameters('qwq-plus', { providerScope: 'qwen' });
    expect(defaults.enableThinking).toBe(true);
    expect(defaults.thinkingBudget).toBe(4096);
  });

  it('qwen3-coder-plus does NOT get thinking defaults (coder excluded)', () => {
    const defaults = getModelDefaultParameters('qwen3-coder-plus', { providerScope: 'qwen' });
    expect(defaults.enableThinking).not.toBe(true);
  });

  it('qwen3-vl-thinking does NOT get hybrid defaults (forced thinking path)', () => {
    const defaults = getModelDefaultParameters('qwen3-vl-thinking', { providerScope: 'qwen' });
    // forced-thinking 模型走 qwq fallback（4096 budget），不走 medium effort 默认
    expect(defaults.reasoningEffort).not.toBe('medium');
  });

  it('qwen3.8 series uses registry-aligned defaults (xhigh effort, no budget)', () => {
    const defaults = getModelDefaultParameters('qwen3.8-plus', { providerScope: 'qwen' });
    expect(defaults).toMatchObject({
      enableThinking: true,
      reasoningEffort: 'xhigh',
      includeThoughts: true,
      temperature: 0.7,
    });
    expect(defaults.thinkingBudget).toBeUndefined();
  });

  it('qwen3.8 defaults apply behind a gateway prefix too (dual-candidate lookup)', () => {
    const defaults = getModelDefaultParameters('embed-gateway_qwen3.8-max', { providerScope: 'custom' });
    expect(defaults).toMatchObject({
      enableThinking: true,
      reasoningEffort: 'xhigh',
      includeThoughts: true,
      temperature: 0.7,
    });
    expect(defaults.thinkingBudget).toBeUndefined();
  });

  it('unknown qwen3 variant still falls through to heuristic default', () => {
    const defaults = getModelDefaultParameters('qwen3.9-plus', { providerScope: 'qwen' });
    expect(defaults).toMatchObject({
      enableThinking: true,
      reasoningEffort: 'medium',
      thinkingBudget: 4096,
      includeThoughts: true,
      temperature: 0.7,
    });
  });
});
