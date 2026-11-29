import { describe, expect, it } from 'vitest';
import { DoubaoAdapter } from '../src/adapters/doubao.ts';
import { makeConfig, type Body } from './support.ts';

const adapter = new DoubaoAdapter();
const typeOf = (body: Body) => (body.thinking as Body).type;

describe('adapters/doubao.rs', () => {
  it('test_thinking_type_enabled', () => {
    const body: Body = {};
    adapter.applyReasoningConfig(body, makeConfig({ supportsReasoning: true, thinkingEnabled: true, model: 'doubao-1-5-thinking-pro-250415' }), null);
    expect(typeOf(body)).toBe('enabled');
  });
  it('test_thinking_type_disabled', () => {
    const body: Body = {};
    adapter.applyReasoningConfig(body, makeConfig({ supportsReasoning: true, thinkingEnabled: false, model: 'doubao-1-5-thinking-pro-250415' }), null);
    expect(typeOf(body)).toBe('disabled');
  });
  it('test_seed_model_auto_mode', () => {
    const body: Body = {};
    adapter.applyReasoningConfig(body, makeConfig({ supportsReasoning: true, thinkingEnabled: true, reasoningEffort: 'auto', model: 'doubao-seed-1-6-thinking-250715' }), null);
    expect(typeOf(body)).toBe('auto');
  });
  it('test_seed_model_medium_effort', () => {
    const body: Body = {};
    adapter.applyReasoningConfig(body, makeConfig({ supportsReasoning: true, thinkingEnabled: true, reasoningEffort: 'medium', model: 'doubao-seed-1-6-vision-250715' }), null);
    expect(typeOf(body)).toBe('auto');
  });
  it('test_thinking_pro_m_supports_auto', () => {
    const body: Body = {};
    adapter.applyReasoningConfig(body, makeConfig({ supportsReasoning: true, thinkingEnabled: true, reasoningEffort: 'auto', model: 'doubao-1-5-thinking-pro-m-250428' }), null);
    expect(typeOf(body)).toBe('auto');
  });
  it('test_thinking_pro_non_m_no_auto', () => {
    const body: Body = {};
    adapter.applyReasoningConfig(body, makeConfig({ supportsReasoning: true, thinkingEnabled: true, reasoningEffort: 'auto', model: 'doubao-1-5-thinking-pro-250415' }), null);
    expect(typeOf(body)).toBe('enabled');
  });
  it('test_seed_model_default_enabled', () => {
    const body: Body = {};
    adapter.applyReasoningConfig(body, makeConfig({ supportsReasoning: true, thinkingEnabled: true, model: 'doubao-seed-1-6-thinking-250715' }), null);
    expect(typeOf(body)).toBe('enabled');
  });
  it('test_keep_temperature', () => {
    expect(adapter.shouldRemoveSamplingParams(makeConfig({ isReasoning: true }))).toBe(false);
  });
  it('test_passback_policy_deepseek_style', () => {
    expect(adapter.getPassbackPolicy(makeConfig({ supportsReasoning: true, model: 'doubao-seed-1-6-thinking-250715' }))).toBe('deep_seek_style');
  });
  it('test_passback_policy_no_passback', () => {
    expect(adapter.getPassbackPolicy(makeConfig({ model: 'doubao-1.5-pro-32k' }))).toBe('no_passback');
  });
  it('test_non_reasoning_model_no_thinking', () => {
    const body: Body = {};
    expect(adapter.applyReasoningConfig(body, makeConfig({ model: 'doubao-1.5-pro-32k' }), null)).toBe(false);
    expect(body.thinking).toBeUndefined();
  });

  it('test_seed_2x_responses_maps_7_levels_to_reasoning_effort', () => {
    const cases: Array<[string | null, boolean, string]> = [
      ['minimal', true, 'minimal'],
      ['low', true, 'low'],
      ['medium', true, 'medium'],
      ['high', true, 'high'],
      ['xhigh', true, 'xhigh'],
      ['max', true, 'max'],
      ['none', true, 'minimal'],
      ['high', false, 'minimal'],
      [null, true, 'high'],
    ];
    for (const [effort, enabled, expected] of cases) {
      const body: Body = { thinking: { type: 'enabled' }, reasoning_effort: 'old' };
      adapter.applyReasoningConfig(body, makeConfig({
        providerType: 'doubao',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        apiProtocol: 'openai_responses',
        supportsOpenaiResponses: true,
        supportsReasoning: true,
        thinkingEnabled: enabled,
        reasoningEffort: effort,
        model: 'doubao-seed-2-1-pro-260628',
      }), null);
      expect(body.reasoning, `effort=${effort} enabled=${enabled}`).toEqual({ effort: expected });
      expect(body.thinking).toBeUndefined();
      expect(body.reasoning_effort).toBeUndefined();
    }
  });

  it('test_seed_2x_chat_completions_shapes_thinking_and_reasoning_effort', () => {
    const body: Body = {};
    adapter.applyReasoningConfig(body, makeConfig({
      providerType: 'doubao',
      apiProtocol: 'openai_chat_completions',
      supportsReasoning: true,
      thinkingEnabled: true,
      reasoningEffort: 'xhigh',
      model: 'doubao-seed-2-0-pro-260215',
    }), null);
    expect(body.thinking).toEqual({ type: 'enabled' });
    expect(body.reasoning_effort).toBe('xhigh');
    expect(body.reasoning).toBeUndefined();

    const offBody: Body = { reasoning_effort: 'high' };
    adapter.applyReasoningConfig(offBody, makeConfig({
      providerType: 'doubao',
      apiProtocol: 'openai_chat_completions',
      supportsReasoning: true,
      thinkingEnabled: false,
      model: 'doubao-seed-evolving',
    }), null);
    expect(offBody.thinking).toEqual({ type: 'disabled' });
    expect(offBody.reasoning_effort).toBeUndefined();
  });
});
