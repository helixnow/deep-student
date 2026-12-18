import { describe, expect, it } from 'vitest';
import { OpenAIAdapter, OpenAIResponsesAdapter, prepareCodexResponsesBody } from '../../llm-providers/api.ts';
import type { ApiConfig, LlmMcpTools, UnifiedModel2StreamInput } from '../api.ts';
import { loadBuiltinModels, loadBuiltinVendors } from '../src/config_builtins.ts';
import { mergeVendorProfile } from '../src/config_resolution.ts';
import { effectiveRequestInputLimit } from '../src/input_guard.ts';
import { buildModel2Request } from '../src/model2_request.ts';
import { createProviderRequests } from '../src/provider_requests_service.ts';
import { applyRuntimeReasoningOverrides } from '../src/runtime_reasoning.ts';

const model = 'gpt-6.3-astra';
function config(codex = false, authenticated = true) {
  const vendor = loadBuiltinVendors([]).find(item => item.providerType === (codex ? 'openai_codex' : 'openai'))!;
  const profile = loadBuiltinModels([]).find(item => item.model === model && item.vendorId === vendor.id)!;
  return mergeVendorProfile({ ...vendor, apiKey: !codex && authenticated ? 'test-key' : '' }, profile,
    codex && authenticated, value => value).runtime;
}

const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+gVFpAAAAAElFTkSuQmCC';
async function request(cfg: ApiConfig, effort: string | null, enabled = true) {
  const runtime = { ...cfg, reasoningEffort: effort };
  applyRuntimeReasoningOverrides(runtime, enabled, effort, null);
  const input: UnifiedModel2StreamInput = {
    taskContext: 'chat_v2', subject: '', streamEvent: 'test_astra',
    systemPromptOverride: 'Instruction', enableThinking: enabled, enableChainOfThought: false,
    sink: { emit() {} }, disableTools: true,
    context: { custom_tools: [{ type: 'function', function: {
      name: 'get_time', description: 'Current time', parameters: { type: 'object', properties: {} },
    } }] },
    chatHistory: [{ role: 'user', content: 'What time is it?', image_base64: [image] }],
  };
  const body = await buildModel2Request(runtime, input, { get: () => null }, {} as LlmMcpTools, null);
  if (cfg.providerType === 'openai_codex') {
    const req = new OpenAIResponsesAdapter().buildRequest(cfg.baseUrl, '', cfg.model, body);
    return prepareCodexResponsesBody(req.body);
  }
  const providers = createProviderRequests({ createAdapter: kind =>
    kind === 'openai_responses' ? new OpenAIResponsesAdapter() : new OpenAIAdapter() });
  return (await providers.prepareModel2Async(runtime, body, input.streamEvent, null, false)).request.body;
}

describe('GPT-6.3 Astra', () => {
  it('keeps API key and subscription access separate, with different context sizes', () => {
    for (const codex of [false, true]) {
      expect(config(codex, false).enabled).toBe(false);
      expect(config(codex)).toMatchObject({
        enabled: true, model, isMultimodal: true, supportsTools: true, supportsReasoning: true,
        apiProtocol: 'openai_responses', maxOutputTokens: 128_000, contextWindow: codex ? 272_000 : 1_050_000,
      });
    }
    expect(effectiveRequestInputLimit(config())).toBe(922_000);
    const smallerOutput = { ...config(), model: 'openai/' + model, maxOutputTokens: 8192 };
    expect(effectiveRequestInputLimit(smallerOutput)).toBe(922_000);
    expect(effectiveRequestInputLimit(smallerOutput, 64_000)).toBe(64_000);
    expect(effectiveRequestInputLimit(config(true))).toBe(144_000);
  });

  it('preserves all five efforts in Responses and Chat and drops sampling fields', async () => {
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
      const responses = await request(config(), effort);
      expect(responses).toMatchObject({
        model, reasoning: { effort }, max_output_tokens: 128_000,
        prompt_cache_options: { mode: 'implicit', ttl: '30m' },
        input: [{ role: 'developer' }, { role: 'user', content: [
          { type: 'input_text' }, { type: 'input_image', image_url: 'data:image/png;base64,' + image },
        ] }], tools: [{ type: 'function', name: 'get_time' }],
      });
      const chat = await request({ ...config(), apiProtocol: 'openai_chat_completions' }, effort);
      expect(chat).toMatchObject({ model, reasoning_effort: effort, max_completion_tokens: 128_000 });
      expect(chat).not.toHaveProperty('prompt_cache_options');
      for (const payload of [responses, chat]) {
        expect(payload).not.toHaveProperty('max_tokens');
        expect(payload).not.toHaveProperty('temperature');
        expect(payload).not.toHaveProperty('top_p');
      }
    }
  });

  it('caps oversized per-turn output requests while respecting smaller overrides', async () => {
    for (const [requested, expected] of [[256_000, 128_000], [8192, 8192]] as const) {
      const cfg = { ...config(), maxOutputTokens: requested };
      expect(await request(cfg, 'medium')).toMatchObject({ max_output_tokens: expected });
      expect(await request({ ...cfg, apiProtocol: 'openai_chat_completions' }, 'medium'))
        .toMatchObject({ max_completion_tokens: expected });
    }
  });

  it('uses low for legacy disabled settings and keeps Codex requests stateless', async () => {
    for (const cfg of [config(), config(true)]) {
      for (const effort of ['none', 'minimal', 'off', null]) {
        const body = await request({ ...cfg, thinkingBudget: 0, thinkingEnabled: false }, effort, false);
        expect(body).toMatchObject({ reasoning: { effort: 'low' } });
      }
    }
    const codex = await request(config(true), 'max');
    expect(codex).toMatchObject({ model, instructions: 'Instruction', store: false, reasoning: { effort: 'max' },
      tools: [{ type: 'function', name: 'get_time' }] });
    expect(codex).not.toHaveProperty('max_output_tokens');
    expect(codex).not.toHaveProperty('prompt_cache_options');
  });

  it('uses the selected TTL and omits breakpoints with caching disabled', async () => {
    const long = await request({ ...config(), extraBody: { cache_retention: 'long' } }, 'high');
    expect(long).toMatchObject({ prompt_cache_options: { mode: 'implicit', ttl: '12h' } });
    const off = await request({ ...config(), extraBody: { cache_retention: 'none' } }, 'high');
    expect(off).toMatchObject({ prompt_cache_options: { mode: 'explicit' } });
    expect(JSON.stringify(off)).not.toContain('prompt_cache_breakpoint');
  });
});
