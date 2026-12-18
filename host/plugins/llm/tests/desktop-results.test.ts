import { describe, expect, it } from 'vitest';
import { OpenAIAdapter, OpenAIResponsesAdapter, prepareCodexResponsesBody } from '../../llm-providers/api.ts';
import { loadBuiltinModels, loadBuiltinVendors } from '../src/config_builtins.ts';
import { mergeVendorProfile } from '../src/config_resolution.ts';
import { buildModel2Messages } from '../src/model2_messages.ts';
import { buildModel2Request } from '../src/model2_request.ts';
import type { LlmMcpTools, ApiConfig, Model2HistoryMessage } from '../api.ts';

const history: Model2HistoryMessage[] = [
  { role: 'user', content: 'Inspect the test window.' },
  { role: 'assistant', content: '', thinking_content: 'Check current state.', tool_call: {
    id: 'read', tool_name: 'builtin-desktop_observe', args_json: { target: 'w1' } } },
  { role: 'tool', content: 'summary', tool_result: { call_id: 'read' }, multimodal_content: [
    { type: 'text', text: 'current controls' }, { type: 'image_url', mediaType: 'image/jpeg', base64: '/9j/AA==' },
  ] },
];

function profile(provider: string, model: string) {
  const vendor = loadBuiltinVendors([]).find(v => v.providerType === provider)!;
  const entry = loadBuiltinModels([]).find(m => m.vendorId === vendor.id && m.model === model)!;
  return mergeVendorProfile({ ...vendor, apiKey: 'fixture' }, entry, true, value => value).runtime;
}

function build(cfg: ApiConfig) {
  return buildModel2Request(cfg, {
    chatHistory: history, taskContext: 'chat_v2', subject: '', streamEvent: 'chat_v2_event_screen',
    context: { custom_tools: [{ type: 'function', function: { name: 'builtin-desktop_observe',
      description: 'Inspect a shared window', parameters: { type: 'object', properties: { target: { type: 'string' } } } } }] },
    enableThinking: true, enableChainOfThought: true, disableTools: true, sink: { emit() {} },
  }, { get: () => null }, {} as LlmMcpTools, null);
}

describe('Desktop image tool results on the production provider adapters', () => {
  it('sends the official Flash alias, reasoning history and a single paired image in Chat', async () => {
    const cfg = { ...profile('deepseek', 'deepseek-flash'), apiProtocol: 'openai_chat_completions' as const };
    const req = new OpenAIAdapter().buildRequest(cfg.baseUrl, 'fixture', cfg.model, await build(cfg));
    expect(req.body).toMatchObject({ model: 'deepseek-flash', messages: [
      { role: 'system' }, { role: 'user' }, { role: 'assistant', reasoning_content: 'Check current state.', tool_calls: [{ id: 'read' }] },
      { role: 'tool', tool_call_id: 'read', content: [
        { type: 'text', text: 'current controls' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/AA==' } },
      ] },
    ] });
  });
  it.each([['deepseek', 'deepseek-flash'], ['openai', 'gpt-6.3-astra'], ['openai_codex', 'gpt-6.3-astra']])(
    'pairs the screenshot with its original call on %s Responses', async (provider, model) => {
      const cfg = { ...profile(provider, model), apiProtocol: 'openai_responses' as const };
      const request = new OpenAIResponsesAdapter().buildRequest(cfg.baseUrl, 'fixture', model, await build(cfg));
      const body = provider === 'openai_codex' ? prepareCodexResponsesBody(request.body) : request.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Expected response request object');
      const items = body.input as Array<{ type: string }>;
      expect(items.filter(item => item.type === 'function_call')).toMatchObject([{ call_id: 'read', name: 'builtin-desktop_observe' }]);
      expect(items.filter(item => item.type === 'function_call_output')).toMatchObject([{ call_id: 'read', output: [
        { type: 'input_text', text: 'current controls' }, { type: 'input_image', image_url: 'data:image/jpeg;base64,/9j/AA==' },
      ] }]);
    });
  it('preserves plain results when no image is supplied and omits pixels for text-only configuration', () => {
    const cfg = profile('deepseek', 'deepseek-flash');
    const plain = history.map(({ multimodal_content: _ignored, ...rest }) => rest);
    for (const messages of [buildModel2Messages({ ...cfg, isMultimodal: false }, history, null, true, []),
      buildModel2Messages(cfg, plain, null, true, [])]) {
      expect(messages.at(-1)).toEqual({ role: 'tool', tool_call_id: 'read', content: 'summary' });
    }
  });
});
