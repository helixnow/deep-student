import { expect, it } from 'vitest';
import {
  OpenAIAdapter, endpointSupportsStreamIncludeUsage, isMeaningfulOpenaiToolDelta,
  normalizeOllamaRootBaseUrl, normalizeOpenaiNonstreamResponse, openaiEndpointUrl, sanitizeOpenaiRequestBody,
} from '../src/providers/openai-chat.ts';
import type { JsonObject, JsonValue } from '../api.ts';
import { createRecordingLogger } from './recording-logger.ts';

const data = (value: JsonValue) => `data: ${JSON.stringify(value)}`;
const sanitize = (body: JsonObject) => sanitizeOpenaiRequestBody(body) as JsonObject;
const fn = (name: string, description = 'lookup', parameters: JsonValue = { type: 'object', properties: {} }) => ({ type: 'function', function: { name, description, parameters } });
it('ollama_root_base_url_routes_chat_under_v1', () => {
  expect(openaiEndpointUrl('http://localhost:11434', 'chat/completions')).toBe('http://localhost:11434/v1/chat/completions');
  expect(openaiEndpointUrl('http://127.0.0.1:11434/', 'chat/completions')).toBe('http://127.0.0.1:11434/v1/chat/completions');
  expect(openaiEndpointUrl('http://localhost:11434/v1', 'chat/completions')).toBe('http://localhost:11434/v1/chat/completions');
  expect(normalizeOllamaRootBaseUrl('https://proxy.example.com')).toBe('https://proxy.example.com');
  expect(normalizeOllamaRootBaseUrl('http://localhost:11434/api')).toBe('http://localhost:11434/api');
});
it('openai_tool_delta_filter_skips_empty_fragments', () => {
  expect(isMeaningfulOpenaiToolDelta({ index: 0, id: '', function: {} })).toBe(false);
  expect(isMeaningfulOpenaiToolDelta({ id: '', function: { name: '', arguments: null } })).toBe(false);
});
it('openai_adapter_parse_stream_keeps_argument_deltas_and_skips_empty_tool_fragments', () => {
  const adapter = new OpenAIAdapter();
  expect(adapter.parseStream(data({ choices: [{ delta: { tool_calls: [{ index: 0, id: '', function: {} }] } }] }))).toEqual([]);
  expect(adapter.parseStream(data({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{' } }] } }] }))[0]).toEqual({ type: 'ToolCall', value: { index: 0, function: { arguments: '{' } } });
});
it('openai_adapter_parse_stream_preserves_empty_reasoning_content', () => {
  expect(new OpenAIAdapter().parseStream(data({ choices: [{ delta: { reasoning_content: '' } }] }))[0]).toEqual({ type: 'ReasoningChunk', value: '' });
});
it('openai_adapter_parse_stream_accepts_data_prefix_without_space', () => {
  const adapter = new OpenAIAdapter();
  expect(adapter.parseStream('data:{"choices":[{"delta":{"content":"hi"}}]}')[0]).toEqual({ type: 'ContentChunk', value: 'hi' });
  expect(adapter.parseStream('data:[DONE]')[0]).toEqual({ type: 'Done' });
});
it('openai_adapter_parse_stream_accepts_bare_ndjson', () => {
  expect(new OpenAIAdapter().parseStream('{"choices":[{"delta":{"content":"ndjson"}}]}')[0]).toEqual({ type: 'ContentChunk', value: 'ndjson' });
});
it('openai_chat_adapter_accepts_event_and_data_sse_blocks', () => {
  const events = new OpenAIAdapter().parseStream('event: message\ndata: {"choices":[{"delta":{"content":"framed"}}]}');
  expect(events[0]).toEqual({ type: 'ContentChunk', value: 'framed' });
});
it('openai_adapter_emits_usage_before_done_for_official_chunk_sequence', () => {
  const adapter = new OpenAIAdapter();
  const tool = { index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } };
  const events = adapter.parseStream(data({ choices: [{ delta: { content: 'tail', reasoning_content: 'thought', tool_calls: [tool] }, finish_reason: 'tool_calls' }] }));
  expect(events.some(e => e.type === 'Done')).toBe(false);
  events.push(...adapter.parseStream(data({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })), ...adapter.parseStream('data: [DONE]'));
  expect(events).toEqual([
    { type: 'ContentChunk', value: 'tail' }, { type: 'ReasoningChunk', value: 'thought' }, { type: 'ToolCall', value: tool },
    { type: 'Usage', value: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }, { type: 'Done' },
  ]);
});
it('openai_adapter_bare_ndjson_finish_reason_completes_at_eof', () => {
  const adapter = new OpenAIAdapter();
  expect(adapter.parseStream('{"choices":[{"index":0,"delta":{"content":"ndjson tail"},"finish_reason":"stop"}]}')).toEqual([{ type: 'ContentChunk', value: 'ndjson tail' }]);
  expect(adapter.finishStream()[0]).toEqual({ type: 'Done' });
  expect(adapter.finishStream()).toEqual([]);
});
it('openai_adapter_finish_reason_ignores_empty_and_partial_multi_choice_completion', () => {
  for (const finish_reason of [null, '', '   ']) {
    expect(new OpenAIAdapter().parseStream(data({ choices: [{ index: 0, delta: { content: 'tail' }, finish_reason }] })).some(e => e.type === 'Done')).toBe(false);
  }
  expect(new OpenAIAdapter().parseStream('data: {"choices":[{"index":0,"delta":{"content":"first"},"finish_reason":"stop"},{"index":1,"delta":{"content":"second"},"finish_reason":null}]}').some(e => e.type === 'Done')).toBe(false);
  const adapter = new OpenAIAdapter();
  expect(adapter.parseStream('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"},{"index":1,"delta":{},"finish_reason":"length"}]}').some(e => e.type === 'Done')).toBe(false);
  expect(adapter.finishStream()[0]).toEqual({ type: 'Done' });
});
it('openai_adapter_choice_completion_keeps_event_sequence_until_done_marker', () => {
  const adapter = new OpenAIAdapter();
  const events = adapter.parseStream('data: {"choices":[{"index":0,"delta":{"content":"early"},"finish_reason":"stop"}]}');
  events.push(...adapter.parseStream('data: {"choices":[{"index":0,"delta":{"content":" late"}}]}'));
  const usage = { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18, prompt_tokens_details: { cached_tokens: 8 } };
  events.push(...adapter.parseStream(data({ choices: [], usage })));
  expect(events.some(e => e.type === 'Done')).toBe(false);
  events.push(...adapter.parseStream('data: [DONE]'));
  expect(events).toEqual([{ type: 'ContentChunk', value: 'early' }, { type: 'ContentChunk', value: ' late' }, { type: 'Usage', value: usage }, { type: 'Done' }]);
  expect(adapter.finishStream()).toEqual([]);
});
it('openai_adapter_parse_stream_handles_content_block_arrays', () => {
  const adapter = new OpenAIAdapter();
  expect(adapter.parseStream('data: {"choices":[{"delta":{"content":[{"type":"thinking","thinking":[{"type":"text","text":"let me think"}]},{"type":"text","text":"the answer"}]}}]}')).toEqual([{ type: 'ReasoningChunk', value: 'let me think' }, { type: 'ContentChunk', value: 'the answer' }]);
  expect(adapter.parseStream('data: {"choices":[{"delta":{"content":[{"type":"thinking","thinking":"raw thought"}]}}]}')[0]).toEqual({ type: 'ReasoningChunk', value: 'raw thought' });
});
it('openai_adapter_parse_stream_handles_reasoning_field_variants', () => {
  const adapter = new OpenAIAdapter();
  expect(adapter.parseStream('data: {"choices":[{"delta":{"reasoning":"thinking hard"}}]}')[0]).toEqual({ type: 'ReasoningChunk', value: 'thinking hard' });
  expect(adapter.parseStream('data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.text","text":"detail text","format":"anthropic-claude-v1"},{"type":"reasoning.encrypted","data":"opaque","format":"anthropic-claude-v1"}]}}]}')).toEqual([{ type: 'ReasoningChunk', value: 'detail text' }]);
  expect(adapter.parseStream('data: {"choices":[{"delta":{"reasoning_content":"same text","reasoning":"same text"}}]}')).toEqual([{ type: 'ReasoningChunk', value: 'same text' }]);
});
it('openai_adapter_parse_stream_reports_injected_error_objects', () => {
  const events = new OpenAIAdapter().parseStream('data: {"error":{"code":402,"message":"Insufficient credits"}}');
  expect(events[0]).toMatchObject({ type: 'SafetyBlocked', value: { type: 'provider_error', details: { message: 'Insufficient credits' } } });
  expect(events.at(-1)).toEqual({ type: 'Done' });
});
it('openai_adapter_build_request_keeps_nested_tool_choice_shape', () => {
  const body = { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }], tools: [fn('lookup_weather')], tool_choice: { type: 'function', function: { name: 'lookup_weather' } } };
  const request = new OpenAIAdapter().buildRequest('https://api.openai.com/v1', 'test-key', 'gpt-4o-mini', body);
  expect((request.body as JsonObject).tool_choice).toEqual({ type: 'function', function: { name: 'lookup_weather' } });
});
it('sanitize_openai_request_body_passes_through_non_function_tools', () => {
  const body = sanitize({ messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'web_search' }, fn('lookup_weather')] });
  expect(body.tools).toEqual([{ type: 'web_search' }, fn('lookup_weather')]);
});
it('sanitize_openai_request_body_filters_blank_and_duplicate_tool_names', () => {
  const body = sanitize({ messages: [{ role: 'user', content: 'hi' }], tools: [fn('  ', 'blank'), fn('lookup_weather', 'first'), fn('lookup_weather', 'duplicate')], tool_choice: { type: 'function', function: { name: 'lookup_weather' } } });
  expect(body.tools).toEqual([fn('lookup_weather', 'first')]);
  expect(body.tool_choice).toEqual({ type: 'function', function: { name: 'lookup_weather' } });
});
it('sanitize_openai_request_body_drops_tools_with_blank_flat_names', () => {
  const body = sanitize({ messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'web_search_preview', name: '' }, { ...fn('lookup_weather'), name: '   ' }, { type: 'web_search' }, fn('rag_search', 'search notes')] });
  expect(body.tools).toEqual([{ type: 'web_search' }, fn('rag_search', 'search notes')]);
  for (const tool of body.tools as JsonObject[]) {
    expect(typeof tool.name === 'string' && tool.name.trim() === '').toBe(false);
    const name = (tool.function as JsonObject | undefined)?.name;
    expect(typeof name === 'string' && name.trim() === '').toBe(false);
  }
});
it('sanitize_openai_request_body_drops_all_blank_tools_and_clears_tools_field', () => {
  const body = sanitize({ messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'custom_gateway_tool', name: '  ' }], tool_choice: 'auto' });
  expect(body).not.toHaveProperty('tools'); expect(body).not.toHaveProperty('tool_choice');
});
it('sanitize_openai_request_body_strips_internal_max_total_tokens_for_strict_providers', () => {
  const body = sanitize({ model: 'deepseek-v4-1-flash-1017', messages: [{ role: 'user', content: 'hi' }], max_tokens: 4096, max_total_tokens: 4096 });
  expect(body.max_tokens).toBe(4096);
  expect(body).not.toHaveProperty('max_total_tokens');
});
it('sanitize_openai_request_body_normalizes_missing_or_null_parameters', () => {
  expect(sanitize({ messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'lookup_weather', parameters: null } }] }).tools).toEqual([{ type: 'function', function: { name: 'lookup_weather', parameters: { type: 'object', properties: {} } } }]);
});
it('sanitize_openai_request_body_drops_invalid_tool_choice_when_tool_missing', () => {
  expect(sanitize({ messages: [{ role: 'user', content: 'hi' }], tools: [fn('lookup_weather')], tool_choice: { type: 'function', function: { name: '   ' } } })).not.toHaveProperty('tool_choice');
});
it('openai_adapter_build_request_sanitizes_invalid_tools', () => {
  const request = new OpenAIAdapter().buildRequest('https://api.openai.com/v1', 'test-key', 'gpt-4o-mini', { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }], tools: [fn('', 'blank'), fn('lookup_weather')], tool_choice: { type: 'function', function: { name: '' } } });
  expect((request.body as JsonObject).tools).toEqual([fn('lookup_weather')]);
  expect(request.body).not.toHaveProperty('tool_choice');
});
it('openai_adapter_gates_stream_options_include_usage_by_endpoint', () => {
  const adapter = new OpenAIAdapter();
  const body = { model: 'gpt-4o-mini', stream: true, messages: [{ role: 'user', content: 'hi' }] };
  expect(adapter.buildRequest('https://api.openai.com/v1', 'key', 'gpt-4o-mini', body).body).toHaveProperty('stream_options.include_usage', true);
  for (const base of ['https://gateway.example/v1', 'https://api.openai.com.evil.example/v1']) expect(adapter.buildRequest(base, 'key', 'gpt-4o-mini', body).body).not.toHaveProperty('stream_options');
  expect(adapter.buildRequest('https://api.openai.com/v1', 'key', 'gpt-4o-mini', { model: 'gpt-4o-mini', messages: body.messages }).body).not.toHaveProperty('stream_options');
  expect(adapter.buildRequest('https://api.openai.com/v1', 'key', 'gpt-4o-mini', { ...body, stream_options: { include_usage: false } }).body).toHaveProperty('stream_options.include_usage', false);
});
it('openai_adapter_stream_options_gate_pins_official_host_variants', () => {
  const adapter = new OpenAIAdapter();
  const body = { model: 'gpt-4o-mini', stream: true, messages: [{ role: 'user', content: 'hi' }] };
  for (const base of ['https://api.openai.com', 'https://api.openai.com/v1/', 'https://API.OPENAI.COM/v1', 'https://api.openai.com/v1?token=x#frag']) expect(adapter.buildRequest(base, 'key', 'gpt-4o-mini', body).body).toHaveProperty('stream_options.include_usage', true);
  for (const base of ['https://mirror.api.openai.com/v1', 'https://api-openai.com/v1', 'https://api.openai.com.evil.example/v1', 'api.openai.com/v1', '']) expect(adapter.buildRequest(base, 'key', 'gpt-4o-mini', body).body).not.toHaveProperty('stream_options');
});
it('openai_adapter_logs_stream_errors_through_the_plugin_logger', () => {
  const { logger, messages } = createRecordingLogger();
  const events = new OpenAIAdapter(logger).parseStream(data({ error: { message: 'upstream boom' } }));
  expect(events[0]).toEqual({
    type: 'SafetyBlocked',
    value: { type: 'provider_error', reason: 'stream_error', details: { message: 'upstream boom' } },
  });
  expect(messages).toEqual([{
    level: 'error',
    message: '[OpenAIAdapter] Stream error event: %s',
    args: ['{"message":"upstream boom"}'],
  }]);
});

it('sanitize_openai_request_body_strips_leaked_cache_fields_unless_opted_in', () => {
  const input: JsonObject = {
    model: 'deepseek-chat',
    cache_control: { type: 'ephemeral' },
    prompt_cache_breakpoint: { mode: 'explicit' },
    prompt_cache_options: { mode: 'implicit', ttl: '1h' },
    cache_retention: 'short',
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }] },
      { role: 'user', content: 'hi', cache_control: { type: 'ephemeral' } },
    ],
    tools: [{ type: 'function', cache_control: { type: 'ephemeral' }, function: { name: 't', parameters: { type: 'object', properties: {} } } }],
  };
  const stripped = sanitize(input);
  expect(stripped).not.toHaveProperty('cache_control');
  expect(stripped).not.toHaveProperty('prompt_cache_breakpoint');
  expect(stripped).not.toHaveProperty('prompt_cache_options');
  expect(stripped).not.toHaveProperty('cache_retention');
  expect(((stripped.messages as JsonObject[])[0]!.content as JsonObject[])[0]).not.toHaveProperty('cache_control');
  expect((stripped.messages as JsonObject[])[1]).not.toHaveProperty('cache_control');
  expect((stripped.tools as JsonObject[])[0]).not.toHaveProperty('cache_control');

  const preserved = sanitizeOpenaiRequestBody(input, { preserveBlockCacheControl: true }) as JsonObject;
  expect(preserved).not.toHaveProperty('cache_control');
  expect(((preserved.messages as JsonObject[])[0]!.content as JsonObject[])[0]).toHaveProperty('cache_control');
  expect((preserved.tools as JsonObject[])[0]).toHaveProperty('cache_control');
});

it('openai_adapter_preserves_block_cache_control_only_for_openrouter_anthropic_qwen_and_whitelisted_dashscope', () => {
  const adapter = new OpenAIAdapter();
  const body: JsonObject = {
    messages: [{ role: 'system', content: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }] }],
  };
  const orClaude = adapter.buildRequest('https://openrouter.ai/api/v1', 'k', 'anthropic/claude-sonnet-5', body).body as JsonObject;
  expect(((orClaude.messages as JsonObject[])[0]!.content as JsonObject[])[0]).toHaveProperty('cache_control');
  const orGemini = adapter.buildRequest('https://openrouter.ai/api/v1', 'k', 'google/gemini-4-argon', body).body as JsonObject;
  expect(((orGemini.messages as JsonObject[])[0]!.content as JsonObject[])[0]).not.toHaveProperty('cache_control');
  const qwen4 = adapter.buildRequest('https://dashscope.aliyuncs.com/compatible-mode/v1', 'k', 'qwen4-max', body).body as JsonObject;
  expect(((qwen4.messages as JsonObject[])[0]!.content as JsonObject[])[0]).toHaveProperty('cache_control');
  const qwenNone = adapter.buildRequest('https://dashscope.aliyuncs.com/compatible-mode/v1', 'k', 'qwen4-max', { ...body, cache_retention: 'none' }).body as JsonObject;
  expect(((qwenNone.messages as JsonObject[])[0]!.content as JsonObject[])[0]).not.toHaveProperty('cache_control');
  const qwq = adapter.buildRequest('https://dashscope.aliyuncs.com/compatible-mode/v1', 'k', 'qwq-32b', body).body as JsonObject;
  expect(((qwq.messages as JsonObject[])[0]!.content as JsonObject[])[0]).not.toHaveProperty('cache_control');
});

it('openai_adapter_stream_options_allowlist_covers_safe_providers_and_excludes_400_422_endpoints', () => {
  const adapter = new OpenAIAdapter();
  const body = { model: 'test', stream: true, messages: [{ role: 'user', content: 'hi' }] };
  const allowed = [
    'https://api.openai.com/v1',
    'https://dashscope.aliyuncs.com/compatible-mode/v1',
    'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    'https://qianwenaiapi.com/v1',
    'https://ark.cn-beijing.volces.com/api/v3',
    'https://qianfan.baidubce.com/v2',
    'https://api.moonshot.cn/v1',
    'https://api.moonshot.ai/v1',
    'https://api.minimaxi.com/v1',
    'https://api.minimax.io/v1',
    'https://api.xiaomimimo.com/v1',
    'http://localhost:11434/v1',
    'http://127.0.0.1:11434',
  ];
  for (const base of allowed) {
    expect(endpointSupportsStreamIncludeUsage(base), base).toBe(true);
    expect(adapter.buildRequest(base, 'k', 'm', body).body, base).toHaveProperty('stream_options.include_usage', true);
  }
  const excluded = [
    'https://open.bigmodel.cn/api/paas/v4',
    'https://api.z.ai/api/paas/v4',
    'https://api.mistral.ai/v1',
    'https://api.x.ai/v1',
    'https://openrouter.ai/api/v1',
    'https://api.siliconflow.cn/v1',
    'https://api.siliconflow.com/v1',
    'https://api.deepseek.com/v1',
    'https://integrate.api.nvidia.com/v1',
  ];
  for (const base of excluded) {
    expect(endpointSupportsStreamIncludeUsage(base), base).toBe(false);
    expect(adapter.buildRequest(base, 'k', 'm', body).body, base).not.toHaveProperty('stream_options');
  }
});

it('openai_adapter_parses_choice_usage_fallback_and_cache_write_fields', () => {
  const adapter = new OpenAIAdapter();
  const events = adapter.parseStream(data({
    choices: [{
      index: 0,
      delta: {},
      finish_reason: 'stop',
      usage: {
        prompt_tokens: 200,
        completion_tokens: 40,
        total_tokens: 240,
        prompt_cache_hit_tokens: 150,
        prompt_tokens_details: {
          cached_tokens: 150,
          cache_write_tokens: 30,
          cache_creation_tokens: 30,
          cache_creation_input_tokens: 30,
        },
      },
    }],
  }));
  const usageEvent = events.find((e): e is { type: 'Usage'; value: JsonValue } => e.type === 'Usage');
  expect(usageEvent).toBeDefined();
  expect(usageEvent!.value).toEqual({
    prompt_tokens: 200,
    completion_tokens: 40,
    total_tokens: 240,
    prompt_cache_hit_tokens: 150,
    prompt_tokens_details: {
      cached_tokens: 150,
      cache_write_tokens: 30,
      cache_creation_tokens: 30,
      cache_creation_input_tokens: 30,
    },
  });
});

it('openai_adapter_handles_pre56_prompt_cache_retention_and_never_leaks_to_gpt56_or_third_party', () => {
  const adapter = new OpenAIAdapter();
  const body = { messages: [{ role: 'user', content: 'hi' }], cache_retention: 'long', prompt_cache_key: 'x'.repeat(80) };
  const pre56 = adapter.buildRequest('https://api.openai.com/v1', 'k', 'gpt-5.4', body).body as JsonObject;
  expect(pre56.prompt_cache_retention).toBe('24h');
  expect(typeof pre56.prompt_cache_key === 'string' && pre56.prompt_cache_key.length <= 64).toBe(true);

  const gpt56 = adapter.buildRequest('https://api.openai.com/v1', 'k', 'gpt-5.6', body).body as JsonObject;
  expect(gpt56).not.toHaveProperty('prompt_cache_retention');

  const thirdParty = adapter.buildRequest('https://openrouter.ai/api/v1', 'k', 'gpt-5.4', body).body as JsonObject;
  expect(thirdParty).not.toHaveProperty('prompt_cache_retention');

  const gpt561 = adapter.buildRequest('https://api.openai.com/v1', 'k', 'gpt-5.6.1', body).body as JsonObject;
  expect(gpt561).not.toHaveProperty('prompt_cache_retention');
});

it('openai_chat_wave5_hardening_strict_false_moonshot_k3_ollama_port_trim_key_and_usage_fallback', () => {
  // R1 P2-1: strip strict: false while preserving strict: true.
  const sanitized = sanitize({
    messages: [{ role: 'user', content: 'hi' }],
    tools: [
      { type: 'function', function: { name: 'a', parameters: { type: 'object', properties: {} }, strict: false } },
      { type: 'function', function: { name: 'b', parameters: { type: 'object', properties: {} }, strict: true } },
    ],
  });
  const tools = sanitized.tools as JsonObject[];
  expect(Object.hasOwn(tools[0]!.function as JsonObject, 'strict')).toBe(false);
  expect((tools[1]!.function as JsonObject).strict).toBe(true);

  // R1 P2-3: Moonshot prompt_cache_options gated to K3+ models.
  const adapter = new OpenAIAdapter();
  const moonshotBody: JsonObject = {
    messages: [{ role: 'user', content: 'hi' }],
    prompt_cache_options: { mode: 'implicit', ttl: '1h' },
  };
  const k3Req = adapter.buildRequest('https://api.moonshot.cn/v1', 'k', 'kimi-k3.1-pro', moonshotBody).body as JsonObject;
  expect(k3Req.prompt_cache_options).toEqual({ mode: 'implicit', ttl: '1h' });
  const k2Req = adapter.buildRequest('https://api.moonshot.cn/v1', 'k', 'kimi-k2.5', moonshotBody).body as JsonObject;
  expect(k2Req).not.toHaveProperty('prompt_cache_options');
  const v1Req = adapter.buildRequest('https://api.moonshot.cn/v1', 'k', 'moonshot-v1-128k', moonshotBody).body as JsonObject;
  expect(v1Req).not.toHaveProperty('prompt_cache_options');

  // R1 P0-2: Qwen VL excluded from DashScope block cache_control, qwen-4 included.
  const blockCacheBody: JsonObject = {
    messages: [{ role: 'system', content: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }] }],
  };
  const qwenVl = adapter.buildRequest('https://dashscope.aliyuncs.com/compatible-mode/v1', 'k', 'qwen3.5-vl-max', blockCacheBody).body as JsonObject;
  expect(((qwenVl.messages as JsonObject[])[0]!.content as JsonObject[])[0]).not.toHaveProperty('cache_control');
  const qwenHyphen4 = adapter.buildRequest('https://dashscope.aliyuncs.com/compatible-mode/v1', 'k', 'qwen-4-max', blockCacheBody).body as JsonObject;
  expect(((qwenHyphen4.messages as JsonObject[])[0]!.content as JsonObject[])[0]).toHaveProperty('cache_control');

  // R1 Low-5: trim prompt_cache_key before clamping and omit if blank after trim.
  const trimmedKey = adapter.buildRequest('https://api.openai.com/v1', 'k', 'gpt-4.1', {
    messages: [{ role: 'user', content: 'hi' }],
    prompt_cache_key: '  ' + 'a'.repeat(64) + '  ',
  }).body as JsonObject;
  expect(trimmedKey.prompt_cache_key).toBe('a'.repeat(64));
  const blankKey = adapter.buildRequest('https://api.openai.com/v1', 'k', 'gpt-4.1', {
    messages: [{ role: 'user', content: 'hi' }],
    prompt_cache_key: '   ',
  }).body as JsonObject;
  expect(blankKey).not.toHaveProperty('prompt_cache_key');

  // R1 P2-5: LAN / Docker Ollama on :11434 supports stream_options.include_usage.
  expect(endpointSupportsStreamIncludeUsage('http://192.168.1.50:11434/v1')).toBe(true);
  expect(endpointSupportsStreamIncludeUsage('http://ollama:11434/v1')).toBe(true);

  // R4 P2-1 + L-4: stream empty {} top-level usage prefers populated choices[0].usage.
  const streamEvents = new OpenAIAdapter().parseStream(data({
    usage: {},
    choices: [{
      index: 0,
      delta: {},
      finish_reason: 'stop',
      usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, cached_tokens: 80 },
    }],
  }));
  const streamUsage = streamEvents.find((e): e is { type: 'Usage'; value: JsonValue } => e.type === 'Usage');
  expect(streamUsage?.value).toEqual({ prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, cached_tokens: 80 });

  // Non-stream Moonshot choices[0].usage promoted when top-level usage is absent or empty {}.
  const promotedAbsent = normalizeOpenaiNonstreamResponse({
    id: 'chatcmpl-1',
    choices: [{
      index: 0,
      message: { role: 'assistant', content: 'hello' },
      usage: { prompt_tokens: 200, completion_tokens: 40, total_tokens: 240, cached_tokens: 180 },
    }],
  }) as JsonObject;
  expect(promotedAbsent.usage).toEqual({ prompt_tokens: 200, completion_tokens: 40, total_tokens: 240, cached_tokens: 180 });

  const promotedEmpty = normalizeOpenaiNonstreamResponse({
    id: 'chatcmpl-2',
    usage: {},
    choices: [{
      index: 0,
      message: { role: 'assistant', content: 'hello' },
      usage: { prompt_tokens: 90, completion_tokens: 10, total_tokens: 100 },
    }],
  }) as JsonObject;
  expect(promotedEmpty.usage).toEqual({ prompt_tokens: 90, completion_tokens: 10, total_tokens: 100 });
});

it('openai_chat_wave6_hardening_openrouter_qwen_gate_kimi_com_and_ollama_developer_role', () => {
  const adapter = new OpenAIAdapter();

  // R2-A P1-1: OpenRouter qwen/* cache_control is gated by isQwenCacheWhitelistedModel.
  const cachedBody: JsonObject = {
    messages: [{ role: 'system', content: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }] }],
  };
  for (const allowed of ['qwen/qwen3.5-plus', 'qwen/qwen4-max', 'qwen/qwen-5-turbo']) {
    const req = adapter.buildRequest('https://openrouter.ai/api/v1', 'k', allowed, cachedBody).body as JsonObject;
    expect(((req.messages as JsonObject[])[0]!.content as JsonObject[])[0], allowed).toHaveProperty('cache_control');
  }
  for (const rejected of ['qwen/qwen2.5-vl-72b-instruct', 'qwen/qwq-32b', 'qwen/qwen3-embedding-8b', 'qwen/qwen3.5.vl']) {
    const req = adapter.buildRequest('https://openrouter.ai/api/v1', 'k', rejected, cachedBody).body as JsonObject;
    expect(((req.messages as JsonObject[])[0]!.content as JsonObject[])[0], rejected).not.toHaveProperty('cache_control');
  }

  // R2-B P1-1: api.kimi.com supports stream_options.include_usage and K3+ prompt_cache_options.
  expect(endpointSupportsStreamIncludeUsage('https://api.kimi.com/v1')).toBe(true);
  const kimiBody: JsonObject = {
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
    prompt_cache_options: { mode: 'implicit', ttl: '1h' },
  };
  const kimiK3 = adapter.buildRequest('https://api.kimi.com/v1', 'k', 'kimi-k3-pro', kimiBody).body as JsonObject;
  expect(kimiK3.stream_options).toEqual({ include_usage: true });
  expect(kimiK3.prompt_cache_options).toEqual({ mode: 'implicit', ttl: '1h' });
  const kimiK2 = adapter.buildRequest('https://api.kimi.com/v1', 'k', 'kimi-k2.5', kimiBody).body as JsonObject;
  expect(kimiK2.stream_options).toEqual({ include_usage: true });
  expect(kimiK2).not.toHaveProperty('prompt_cache_options');

  // R2-A Low-1: Ollama (loopback /v1 or :11434) rewrites developer role to system.
  const devBody: JsonObject = {
    messages: [
      { role: 'developer', content: 'Follow rules.' },
      { role: 'user', content: 'Hello' },
    ],
  };
  for (const ollamaUrl of ['http://localhost:11434', 'http://192.168.1.50:11434/v1', 'http://127.0.0.1:8080/v1']) {
    const req = adapter.buildRequest(ollamaUrl, '', 'llama3.3', devBody).body as JsonObject;
    expect((req.messages as JsonObject[])[0]!.role, ollamaUrl).toBe('system');
    expect((req.messages as JsonObject[])[1]!.role, ollamaUrl).toBe('user');
  }
  const openaiReq = adapter.buildRequest('https://api.openai.com/v1', 'k', 'gpt-5', devBody).body as JsonObject;
  expect((openaiReq.messages as JsonObject[])[0]!.role).toBe('developer');
});
