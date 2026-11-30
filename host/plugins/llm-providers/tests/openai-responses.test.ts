import { describe, expect, it } from 'vitest';
import type { JsonValue, StreamEvent } from '../api.ts';
import { SseEventBuffer } from '../../../platform/util/api.ts';
import { OpenAIAdapter } from '../src/providers/openai-chat.ts';
import {
  OpenAIResponsesAdapter, detectResponsesDialect, normalizeResponsesNonstreamToOpenai,
} from '../src/providers/openai-responses.ts';
import { createRecordingLogger } from './recording-logger.ts';

/**
 * Test-only deep view of the adapter's wire JSON. Production signatures stay
 * JsonValue/JsonObject; every assertion below still compares real runtime values.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Wire = any;

const wire = (value: JsonValue): Wire => value as Wire;
const convert = (model: string, body: unknown): Wire =>
  wire(OpenAIResponsesAdapter.convertToResponsesFormat(model, body as JsonValue));
const convertForEndpoint = (model: string, body: unknown, baseUrl: string): Wire =>
  wire(OpenAIResponsesAdapter.convertToResponsesFormatForEndpoint(model, body as JsonValue, baseUrl));
const wireValue = (event: StreamEvent): Wire => wire((event as { value?: JsonValue }).value ?? null);

const messages = (...items: JsonValue[]): JsonValue => ({ messages: items });

describe('openai responses adapter', () => {
  it('uses typed history and stateless tool replay on the official Mistral Responses endpoint', () => {
    const reasoning = { type: 'reasoning', id: 'rs_mistral', summary: [],
      content: [{ type: 'reasoning_text', text: 'Look up the task list.' }] };
    const request = new OpenAIResponsesAdapter().buildRequest(
      'https://api.mistral.ai/v1', 'test-key', 'deepseek-v4-1-flash-1017', {
        stream: true, reasoning_effort: 'max', max_tokens: 2048,
        messages: [
          { role: 'user', content: 'Look up the task list.' },
          { role: 'assistant', content: 'I will look.', response_reasoning_item: reasoning,
            tool_calls: [{ id: 'call_lookup', type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: 'call_lookup', content: 'The list has one task.' },
        ],
      },
    );
    expect(request.url).toBe('https://api.mistral.ai/v1/responses');
    expect(request.body).toEqual({
      model: 'deepseek-v4-1-flash-1017', stream: true, store: false,
      reasoning: { effort: 'max' }, max_output_tokens: 2048,
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Look up the task list.' }] },
        reasoning,
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'I will look.' }] },
        { type: 'function_call', call_id: 'call_lookup', name: 'lookup', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_lookup', output: 'The list has one task.' },
      ],
    });
  });

  it('openai_responses_adapter_converts_messages_and_reasoning', () => {
    const body = {
      messages: [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: [
          { type: 'text', text: 'hi' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,abc', detail: 'high' } },
        ] },
      ],
      max_tokens: 256, temperature: 0.2, response_format: { type: 'json_object' },
    };
    const payload = convertForEndpoint('gpt-5.2', body, 'https://api.openai.com/v1');
    expect(payload.stream).toBe(true);
    expect(payload.instructions).toBe('You are helpful.');
    expect(payload.reasoning.summary).toBe('auto');
    expect(payload.max_output_tokens).toBe(256);
    expect(payload.temperature).toBe(0.2);
    expect(payload.text.format.type).toBe('json_object');
    const input = payload.input;
    expect(input).toHaveLength(1);
    expect(input[0].role).toBe('user');
    expect(input[0].content[0].type).toBe('input_text');
    expect(input[0].content[1]).toEqual({ type: 'input_image', image_url: 'data:image/png;base64,abc', detail: 'high' });
  });

  it('openai_responses_adapter_maps_reasoning_effort_and_verbosity', () => {
    const payload = convertForEndpoint('gpt-5', { messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high', verbosity: 'low' }, 'https://api.openai.com/v1');
    expect(payload.reasoning).toEqual({ effort: 'high', summary: 'auto' });
    expect(payload.text).toEqual({ verbosity: 'low' });
  });

  it('openai_responses_adapter_maps_runtime_off_to_reasoning_none', () => {
    const payload = convertForEndpoint('gpt-5', { messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'none' }, 'https://api.openai.com/v1');
    expect(payload.reasoning).toEqual({ effort: 'none', summary: 'auto' });
  });

  it('openai_responses_adapter_preserves_known_provider_thinking_extensions', () => {
    for (const [model, baseUrl, extension] of [
      ['qwen3.7-plus', 'https://dashscope.aliyuncs.com/compatible-mode/v1', { enable_thinking: true, thinking_budget: 8192 }],
      ['doubao-seed-1-6-thinking', 'https://ark.cn-beijing.volces.com/api/v3', { thinking: { type: 'enabled' } }],
      ['ernie-5.0-thinking', 'https://qianfan.baidubce.com/v2', { thinking: { type: 'enabled' } }],
    ] as const) {
      const payload = convertForEndpoint(model, { messages: [{ role: 'user', content: 'hi' }], ...extension }, baseUrl);
      for (const key of ['thinking', 'enable_thinking', 'thinking_budget'] as const) expect(payload[key], `model=${model}, key=${key}`).toEqual((extension as Record<string, JsonValue>)[key]);
    }
  });

  it('openai_responses_adapter_drops_provider_thinking_extensions_for_openai', () => {
    const body = { messages: [{ role: 'user', content: 'hi' }], thinking: { type: 'enabled' }, enable_thinking: true, thinking_budget: 8192 };
    const payload = convert('gpt-5.2', body);
    const alias = convertForEndpoint('ep-openai-alias', body, 'https://api.openai.com/v1');
    for (const key of ['thinking', 'enable_thinking', 'thinking_budget']) {
      expect(Object.hasOwn(payload, key)).toBe(false);
      expect(Object.hasOwn(alias, key)).toBe(false);
    }
  });

  it('openai_responses_adapter_preserves_extensions_for_provider_deployment_alias', () => {
    const payload = convertForEndpoint('ep-20260714-abcd',
      { messages: [{ role: 'user', content: 'hi' }], thinking: { type: 'enabled' }, thinking_budget: 8192 },
      'https://ark.cn-beijing.volces.com/api/v3');
    expect(payload.thinking).toEqual({ type: 'enabled' });
    expect(payload.thinking_budget).toBe(8192);
  });

  it('openai_responses_adapter_preserves_extensions_for_dashscope_intl', () => {
    const payload = convertForEndpoint('deployment-alias',
      { messages: [{ role: 'user', content: 'hi' }], enable_thinking: true, thinking_budget: 8192 },
      'https://dashscope-intl.aliyuncs.com/compatible-mode/v1');
    expect(payload.enable_thinking).toBe(true);
    expect(payload.thinking_budget).toBe(8192);
  });

  it('openai_responses_adapter_preserves_extensions_for_qwen_workspace_maas', () => {
    const body = { messages: [{ role: 'user', content: 'hi' }], enable_thinking: true, thinking_budget: 8192 };
    for (const baseUrl of ['https://workspace-id.cn-beijing.maas.aliyuncs.com/v1', 'https://workspace-id.ap-southeast-1.maas.aliyuncs.com/v1']) {
      const payload = convertForEndpoint('deployment-alias', body, baseUrl);
      expect(payload.enable_thinking).toBe(true);
      expect(payload.thinking_budget).toBe(8192);
    }
  });

  it('openai_responses_adapter_drops_extensions_for_openrouter_qwen', () => {
    const payload = convertForEndpoint('qwen/qwen3.7-plus',
      { messages: [{ role: 'user', content: 'hi' }], enable_thinking: true, thinking_budget: 8192 },
      'https://openrouter.ai/api/v1');
    expect(Object.hasOwn(payload, 'enable_thinking')).toBe(false);
    expect(Object.hasOwn(payload, 'thinking_budget')).toBe(false);
  });

  it('openai_responses_adapter_respects_stream_and_store_from_body', () => {
    const payload = convert('gpt-5.2', { messages: [{ role: 'user', content: 'hi' }], stream: false, store: true });
    expect(payload.stream).toBe(false);
    expect(payload.store).toBe(true);
    const defaults = convert('gpt-5.2', { messages: [{ role: 'user', content: 'hi' }] });
    expect(defaults.stream).toBe(true);
    expect(defaults.store).toBe(false);
  });

  it('openai_responses_adapter_flattens_json_schema_response_format', () => {
    const payload = convert('gpt-5.2', {
      messages: [{ role: 'user', content: 'hi' }],
      response_format: { type: 'json_schema', json_schema: { name: 'weather', schema: { type: 'object', properties: {}, additionalProperties: false }, strict: true } },
    });
    const format = payload.text.format;
    expect(format.type).toBe('json_schema');
    expect(format.name).toBe('weather');
    expect(format.schema.type).toBe('object');
    expect(format.strict).toBe(true);
    expect(format.json_schema).toBeUndefined();
    const jsonObject = convert('gpt-5.2', { messages: [{ role: 'user', content: 'hi' }], response_format: { type: 'json_object' } });
    expect(jsonObject.text.format.type).toBe('json_object');
  });

  it('openai_responses_adapter_converts_tools_and_tool_choice', () => {
    const payload = convert('gpt-5.2', {
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'lookup_weather', description: 'lookup', parameters: { type: 'object', properties: {} } } }],
      tool_choice: { type: 'function', function: { name: 'lookup_weather' } },
      parallel_tool_calls: false,
    });
    const tools = payload.tools;
    expect(tools[0].type).toBe('function');
    expect(tools[0]!.name).toBe('lookup_weather');
    expect(tools[0].description).toBe('lookup');
    expect(tools[0].parameters.type).toBe('object');
    expect(tools[0].strict).toBeUndefined();
    expect(tools[0].function).toBeUndefined();
    expect(payload.tool_choice).toEqual({ type: 'function', name: 'lookup_weather' });
    expect(payload.parallel_tool_calls).toBe(false);
  });

  it('openai_responses_adapter_passes_through_strict_and_non_function_tools', () => {
    const payload = convert('gpt-5.2', {
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        { type: 'function', function: { name: 'lookup_weather', description: 'lookup', parameters: { type: 'object', properties: {} }, strict: true } },
        { type: 'web_search' },
      ],
    });
    const tools = payload.tools;
    expect(tools).toHaveLength(2);
    expect(tools[0].strict).toBe(true);
    expect(tools[1]).toEqual({ type: 'web_search' });
  });

  it('openai_responses_adapter_build_request_sanitizes_invalid_tools', () => {
    const request = new OpenAIResponsesAdapter().buildRequest('https://api.openai.com/v1', 'test-key', 'gpt-5', {
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        { type: 'function', function: { name: '   ', description: 'blank', parameters: { type: 'object', properties: {} } } },
        { type: 'web_search_preview', name: '' },
        { type: 'function', function: { name: 'lookup_weather', description: 'lookup', parameters: { type: 'object', properties: {} } } },
      ],
      tool_choice: { type: 'function', function: { name: '   ' } },
    });
    const requestBody = wire(request.body);
    const tools = requestBody.tools as JsonValue[];
    expect(tools).toHaveLength(1);
    expect((tools[0] as { [key: string]: JsonValue }).name).toBe('lookup_weather');
    expect(requestBody.tool_choice).toBeUndefined();
  });

  it('openai_responses_adapter_parses_stream_events', () => {
    const adapter = new OpenAIResponsesAdapter();
    const content = adapter.parseStream('data: {"type":"response.output_text.delta","delta":"hello"}');
    expect(content[0]).toEqual({ type: 'ContentChunk', value: 'hello' });
    const reasoning = adapter.parseStream('data: {"type":"response.reasoning_summary_text.delta","delta":"thinking"}');
    expect(reasoning[0]).toEqual({ type: 'ReasoningChunk', value: 'thinking' });
    const completed = adapter.parseStream('data: {"type":"response.completed","response":{"usage":{"input_tokens":1}}}');
    expect(completed[0]!.type).toBe('Usage');
    expect(completed.at(-1)).toEqual({ type: 'Done' });
    const toolItem = adapter.parseStream('data: {"type":"response.output_item.done","output_index":2,"item":{"type":"function_call","call_id":"call_1","name":"lookup_weather","arguments":"{\\"city\\":\\"Paris\\"}"}}');
    expect(toolItem[0]).toEqual({ type: 'ToolCall', value: { index: 2, id: 'call_1', type: 'function', function: { name: 'lookup_weather', arguments: '{"city":"Paris"}' } } });
  });

  it('openai_responses_adapter_accepts_bare_ndjson', () => {
    const events = new OpenAIResponsesAdapter().parseStream('{"type":"response.output_text.delta","delta":"ndjson"}');
    expect(events[0]).toEqual({ type: 'ContentChunk', value: 'ndjson' });
  });

  it('openai_responses_adapter_parses_event_and_data_sse_blocks', () => {
    const events = new OpenAIResponsesAdapter().parseStream('event: response.output_text.delta\ndata: {"delta":"framed"}');
    expect(events[0]).toEqual({ type: 'ContentChunk', value: 'framed' });
  });

  it('openai_responses_adapter_parses_buffered_event_only_type', () => {
    const buffer = new SseEventBuffer();
    expect(buffer.processBytes(new TextEncoder().encode('event: response.output_text.delta\nda'))).toEqual([]);
    const blocks = buffer.processBytes(new TextEncoder().encode('ta: {"delta":"buffered"}\n'));
    expect(blocks).toHaveLength(1);
    const events = new OpenAIResponsesAdapter().parseStream(blocks[0]!);
    expect(events[0]).toEqual({ type: 'ContentChunk', value: 'buffered' });
  });

  it('openai_responses_adapter_falls_back_to_terminal_tool_calls_without_duplicates', () => {
    const adapter = new OpenAIResponsesAdapter();
    const first = adapter.parseStream('data: {"type":"response.output_item.done","output_index":0,"item":{"type":"function_call","call_id":"call_1","name":"first_tool","arguments":"{}"}}');
    expect(first[0]).toEqual({ type: 'ToolCall', value: { index: 0, id: 'call_1', type: 'function', function: { name: 'first_tool', arguments: '{}' } } });
    const terminal = adapter.parseStream('data: {"type":"response.done","response":{"output":[{"type":"function_call","call_id":"call_1","name":"first_tool","arguments":"{}"},{"type":"function_call","call_id":"call_2","name":"second_tool","arguments":"{\\"value\\":2}"}]}}');
    const toolCalls = terminal.filter(event => event.type === 'ToolCall').map(wireValue);
    expect(toolCalls).toEqual([{ index: 1, id: 'call_2', type: 'function', function: { name: 'second_tool', arguments: '{"value":2}' } }]);
    expect(terminal.at(-1)).toEqual({ type: 'Done' });
  });

  it('openai_responses_adapter_streams_added_and_argument_deltas', () => {
    const adapter = new OpenAIResponsesAdapter();
    const added = adapter.parseStream('data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"lookup_weather","arguments":""}}');
    expect(added).toEqual([{ type: 'ToolCall', value: { index: 0, id: 'call_1', type: 'function', function: { name: 'lookup_weather', arguments: '' } } }]);
    const firstDelta = adapter.parseStream('data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","output_index":0,"delta":"{\\"city\\":"}');
    expect(firstDelta).toEqual([{ type: 'ToolCall', value: { index: 0, type: 'function', function: { arguments: '{"city":' } } }]);
    const secondDelta = adapter.parseStream('data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","output_index":0,"delta":"\\"Paris\\"}"}');
    expect(secondDelta).toEqual([{ type: 'ToolCall', value: { index: 0, type: 'function', function: { arguments: '"Paris"}' } } }]);
    const done = adapter.parseStream('data: {"type":"response.function_call_arguments.done","item_id":"fc_1","output_index":0,"arguments":"{\\"city\\":\\"Paris\\"}"}');
    expect(done).toEqual([{ type: 'ToolCall', value: { index: 0, id: 'call_1', type: 'function', function: { name: 'lookup_weather', arguments: '{"city":"Paris"}' } } }]);
    expect(adapter.parseStream('data: {"type":"response.output_item.done","output_index":0,"item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"lookup_weather","arguments":"{\\"city\\":\\"Paris\\"}"}}')).toEqual([]);
    const terminal = adapter.parseStream('data: {"type":"response.completed","response":{"output":[{"type":"function_call","call_id":"call_1","name":"lookup_weather","arguments":"{\\"city\\":\\"Paris\\"}"}]}}');
    expect(terminal.some(event => event.type === 'ToolCall')).toBe(false);
    expect(terminal.at(-1)).toEqual({ type: 'Done' });
  });

  it('openai_responses_adapter_output_item_done_uses_accumulated_argument_deltas', () => {
    const adapter = new OpenAIResponsesAdapter();
    adapter.parseStream('data: {"type":"response.output_item.added","output_index":2,"item":{"type":"function_call","id":"fc_9","call_id":"call_9","name":"lookup","arguments":""}}');
    adapter.parseStream('data: {"type":"response.function_call_arguments.delta","item_id":"fc_9","output_index":2,"delta":"{\\"q\\":\\"rust\\"}"}');
    const done = adapter.parseStream('data: {"type":"response.output_item.done","output_index":2,"item":{"type":"function_call","id":"fc_9","call_id":"call_9","name":"lookup"}}');
    expect(done).toEqual([{ type: 'ToolCall', value: { index: 2, id: 'call_9', type: 'function', function: { name: 'lookup', arguments: '{"q":"rust"}' } } }]);
  });

  it('openai_responses_adapter_emits_server_side_web_search_progress_events', () => {
    const adapter = new OpenAIResponsesAdapter();
    const events = adapter.parseStream('data: {"type":"response.web_search_call.searching","call_id":"ws_1"}');
    expect(events).toEqual([{ type: 'WebSearchCall', value: { id: 'ws_1', stage: 'searching' } }]);
    const completed = adapter.parseStream('data: {"type":"response.web_search_call.completed","item":{"id":"ws_1","status":"completed","search_results":[{"url":"https://example.com/a","title":"Alpha"},{"url":"https://example.com/b","title":"Beta","text":"beta snippet"}]}}');
    const payload = wireValue(completed[0]!);
    expect(payload.id).toBe('ws_1');
    expect(payload.stage).toBe('completed');
    expect(payload.sources[0].title).toBe('Alpha');
    expect(payload.sources[1].snippet).toBe('beta snippet');
  });

  it('openai_responses_adapter_web_search_in_progress_stage_is_not_searching', () => {
    const adapter = new OpenAIResponsesAdapter();
    const inProgress = adapter.parseStream('data: {"type":"response.web_search_call.in_progress","call_id":"ws_ip"}');
    expect(inProgress).toEqual([{ type: 'WebSearchCall', value: { id: 'ws_ip', stage: 'in_progress' } }]);
    const searching = adapter.parseStream('data: {"type":"response.web_search_call.searching","call_id":"ws_ip"}');
    expect((wireValue(searching[0]!)).stage).toBe('searching');
    const added = adapter.parseStream('data: {"type":"response.output_item.added","output_index":0,"item":{"type":"web_search_call","id":"ws_add","status":"in_progress"}}');
    expect(added).toEqual([{ type: 'WebSearchCall', value: { id: 'ws_add', stage: 'in_progress', item: { type: 'web_search_call', id: 'ws_add', status: 'in_progress' } } }]);
  });

  it('openai_responses_adapter_attaches_full_web_search_item_for_replay', () => {
    const adapter = new OpenAIResponsesAdapter();
    const completed = adapter.parseStream('data: {"type":"response.web_search_call.completed","item":{"id":"ws_full","status":"completed","action":{"type":"search","query":"rust"},"search_results":[{"url":"https://example.com/r","title":"R"}]}}');
    const payload = wireValue(completed[0]!);
    expect(payload.item.type).toBe('web_search_call');
    expect(payload.item.id).toBe('ws_full');
    expect(payload.item.status).toBe('completed');
    expect(payload.item.action.query).toBe('rust');
    expect(payload.item.search_results[0].url).toBe('https://example.com/r');

    const done = new OpenAIResponsesAdapter().parseStream('data: {"type":"response.output_item.done","output_index":1,"item":{"type":"web_search_call","id":"ws_typed","status":"completed","search_results":[{"url":"https://example.com/t","title":"T"}]}}');
    expect(wireValue(done[0]!).item.type).toBe('web_search_call');
    expect(wireValue(done[0]!).item.id).toBe('ws_typed');

    const terminal = new OpenAIResponsesAdapter().parseStream('data: {"type":"response.completed","response":{"id":"r1","output":[{"type":"message","content":[{"type":"output_text","text":"answer","annotations":[{"type":"url_citation","url":"https://example.com/a","title":"A"}]}]}]}}');
    const synthetic = wireValue(terminal.find(event => event.type === 'WebSearchCall')!);
    expect(synthetic.item).toBeUndefined();
  });

  it('openai_responses_adapter_replays_web_search_items_from_assistant_meta', () => {
    const webSearchItem = { type: 'web_search_call', id: 'ws_hist', status: 'completed', action: { type: 'search', query: 'rust' }, search_results: [{ url: 'https://example.com/r', title: 'R' }] };
    const payload = convert('deepseek-v4-flash', {
      messages: [
        { role: 'user', content: 'search something' },
        { role: 'assistant', content: 'Here is what I found.', response_web_search_items: [webSearchItem, { type: 'message', id: 'not_a_search' }] },
        { role: 'user', content: 'follow up' },
      ],
    });
    const input = payload.input;
    const replayIndex = input.findIndex((item: Wire) => item.type === 'web_search_call');
    expect(replayIndex).toBeGreaterThanOrEqual(0);
    expect(input[replayIndex]).toEqual(webSearchItem);
    const assistantIndex = input.findIndex((item: Wire) => item.role === 'assistant');
    expect(replayIndex).toBeLessThan(assistantIndex);
    expect(input.some((item: Wire) => item.id === 'not_a_search')).toBe(false);
  });

  it('openai_responses_prompt_cache_breakpoint_wire_bodies_are_capability_gated', () => {
    const body = { messages: [{ role: 'system', content: 'You are helpful.' }, { role: 'user', content: 'hi' }] };
    const official = convertForEndpoint('gpt-5.6', body, 'https://api.openai.com/v1');
    expect(official).toEqual({
      model: 'gpt-5.6',
      input: [
        { role: 'developer', content: [{ type: 'input_text', text: 'You are helpful.', prompt_cache_breakpoint: { mode: 'explicit' } }] },
        { role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
      ],
      stream: true, store: false, reasoning: { summary: 'auto' }, include: ['reasoning.encrypted_content'],
      prompt_cache_options: { mode: 'automatic', retention: '30m' },
    });
    const thirdParty = convertForEndpoint('gpt-5.6', body, 'https://gateway.example/v1');
    expect(thirdParty).toEqual({
      model: 'gpt-5.6',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
      stream: true, store: false, instructions: 'You are helpful.',
    });
    const accidental = convertForEndpoint('deployment-not-gpt-6-preview', body, 'https://api.openai.com/v1');
    expect(accidental).toEqual({
      model: 'deployment-not-gpt-6-preview',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
      stream: true, store: false, instructions: 'You are helpful.',
    });
  });

  it('openai_responses_prompt_cache_breakpoint_gate_covers_endpoint_variants', () => {
    const body = { messages: [{ role: 'system', content: 'You are helpful.' }, { role: 'user', content: 'hi' }] };
    const officialVariant = convertForEndpoint('gpt-5.6', body, 'https://api.openai.com/v1/?token=x#frag');
    expect(officialVariant.input[0].content[0].prompt_cache_breakpoint).toEqual({ mode: 'explicit' });
    const endpointless = convert('gpt-5.6', body);
    expect(endpointless.instructions).toBe('You are helpful.');
    for (const item of endpointless.input as JsonValue[]) for (const block of wire(item).content as JsonValue[]) expect(wire(block).prompt_cache_breakpoint).toBeUndefined();
  });

  it('model_supports_prompt_cache_breakpoint_parses_gpt_versions', () => {
    for (const model of ['gpt-5.6', 'gpt-5.6-sol', 'GPT-5.7', 'gpt-5.10', 'gpt-6', 'openai/gpt-6.1']) expect(OpenAIResponsesAdapter.modelSupportsPromptCacheBreakpoint(model), model).toBe(true);
    for (const model of ['gpt-5', 'gpt-5.5', 'gpt-4o', 'deployment-not-gpt-6-preview', 'not-gpt-5.6', 'deepseek-v4-flash', 'qwen3.7-plus']) expect(OpenAIResponsesAdapter.modelSupportsPromptCacheBreakpoint(model), model).toBe(false);
  });

  it('openai_responses_adapter_extracts_web_search_from_output_item_done', () => {
    const events = new OpenAIResponsesAdapter().parseStream('data: {"type":"response.output_item.done","output_index":1,"item":{"type":"web_search_call","id":"ws_2","status":"completed","search_results":[{"url":"https://example.com/2","title":"Second"}]}}');
    const payload = wireValue(events[0]!);
    expect(payload.id).toBe('ws_2');
    expect(payload.stage).toBe('completed');
    expect(payload.sources[0].url).toBe('https://example.com/2');
  });

  it('openai_responses_adapter_terminal_fallback_extracts_annotations_without_duplicating', () => {
    const adapter = new OpenAIResponsesAdapter();
    const streamed = adapter.parseStream('data: {"type":"response.web_search_call.completed","item":{"id":"ws_3","status":"completed","search_results":[{"url":"https://example.com/1","title":"One"}]}}');
    expect(streamed.filter(event => event.type === 'WebSearchCall')).toHaveLength(1);
    const terminal = adapter.parseStream('data: {"type":"response.completed","response":{"id":"r1","output":[{"type":"web_search_call","id":"ws_3","status":"completed","search_results":[{"url":"https://example.com/1","title":"One"}]},{"type":"message","content":[{"type":"output_text","text":"answer","annotations":[{"type":"url_citation","url":"https://example.com/1","title":"One"}]}]}]}}');
    expect(terminal.some(event => event.type === 'WebSearchCall')).toBe(false);
    expect(terminal.at(-1)).toEqual({ type: 'Done' });
    const onlyAnnotations = adapter.parseStream('data: {"type":"response.completed","response":{"id":"r2","output":[{"type":"message","content":[{"type":"output_text","text":"answer","annotations":[{"type":"url_citation","url":"https://example.com/9","title":"Nine"}]}]}]}}');
    const payload = wireValue(onlyAnnotations[0]!);
    expect(payload.stage).toBe('completed');
    expect(payload.sources[0].url).toBe('https://example.com/9');
  });

  it('deepseek_responses_uses_reasoning_instead_of_chat_thinking_extensions', () => {
    for (const baseUrl of ['https://api.deepseek.com/v1', 'https://siliconflow.cn/v1', 'https://api.openai.com/v1']) expect(OpenAIResponsesAdapter.preservesProviderReasoningExtensions(baseUrl)).toBe(false);
  });

  it('openai_responses_adapter_accepts_deepseek_web_search_sources_shape', () => {
    const adapter = new OpenAIResponsesAdapter();
    const events = adapter.parseStream('data: {"type":"response.output_item.done","output_index":0,"item":{"type":"web_search_call","id":"ws_ds","status":"in_progress","web_search_sources":[{"url":"https://example.com/ds","title":"DeepSeek Source"}]}}');
    const payload = wireValue(events[0]!);
    expect(payload.id).toBe('ws_ds');
    expect(payload.stage).toBe('in_progress');
    expect(payload.sources).toBeUndefined();
    const completed = adapter.parseStream('data: {"type":"response.web_search_call.completed","item":{"id":"ws_ds","status":"completed","web_search_sources":[{"url":"https://example.com/ds","title":"DeepSeek Source","text":"desc"}]}}');
    const completedPayload = wireValue(completed[0]!);
    expect(completedPayload.stage).toBe('completed');
    expect(completedPayload.sources[0].title).toBe('DeepSeek Source');
    expect(completedPayload.sources[0].snippet).toBe('desc');
  });

  it('holds DeepSeek output until review completes, and preserves signed read-link items', () => {
    const searchTool = { type: 'deepseek_web_search' };
    const readTool = { type: 'deepseek_read_url' };
    const start = () => {
      const adapter = new OpenAIResponsesAdapter();
      const request = adapter.buildRequest('https://api.deepseek.com/v1', 'test-key', 'deepseek-flash', {
        messages: [{ role: 'user', content: 'Summarize https://example.com/lesson' }],
        tools: [searchTool, readTool], safety_check: { level: 'high' },
      });
      expect(request.body).toMatchObject({ tools: [searchTool, readTool], safety_check: { level: 'high' } });
      return adapter;
    };
    const output = { type: 'message', content: [{ type: 'output_text', text: 'Unreviewed text' }] };
    const item = { type: 'web_search_call', id: 'ws_deepseek', status: 'completed',
      action: { type: 'open_page', url: 'https://example.com/lesson' },
      page: { url: 'https://example.com/lesson', title: 'Lesson' }, signature: 'signed-item' };
    const rejected = start();
    expect(rejected.parseStream('data: {"type":"response.output_text.delta","delta":"Unreviewed text"}')).toEqual([]);
    expect(start().parseStream('data: [DONE]')).toMatchObject([{ type: 'SafetyBlocked', value: { reason: 'missing_terminal' } }]);
    const failure = rejected.parseStream('data: ' + JSON.stringify({ type: 'response.incomplete',
      response: { incomplete_details: { reason: 'content_filter' }, output: [output, item] } }));
    expect(failure).toMatchObject([{ type: 'SafetyBlocked', value: { reason: 'content_filter' } }]);

    const approved = start();
    expect(approved.parseStream('data: {"type":"response.output_text.done","text":"Unreviewed text"}')).toEqual([]);
    const success = approved.parseStream('data: ' + JSON.stringify({ type: 'response.completed',
      response: { output: [item, output] } }));
    expect(success).toContainEqual({ type: 'ContentChunk', value: 'Unreviewed text' });
    expect(success.find(event => event.type === 'WebSearchCall')).toMatchObject({
      value: { item, sources: [{ url: 'https://example.com/lesson', title: 'Lesson' }] },
    });
    expect(success.at(-1)).toEqual({ type: 'Done' });
    const replay = convertForEndpoint('deepseek-flash', { messages: [
      { role: 'assistant', content: 'Unreviewed text', response_web_search_items: [item] },
    ] }, 'https://api.deepseek.com/v1');
    expect(replay.input).toContainEqual(item);
  });

  it('uses the final DeepSeek annotations as Unicode offsets and does not release calls before moderation', () => {
    const adapter = new OpenAIResponsesAdapter();
    adapter.buildRequest('https://api.deepseek.com', 'key', 'deepseek-flash', {
      messages: [{ role: 'user', content: '带来源回答' }], tools: [{ type: 'deepseek_web_search' }],
    });
    const sse = (event: unknown) => adapter.parseStream('data: ' + JSON.stringify(event));
    const functionItem = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{}' };
    expect(sse({ type: 'response.output_item.done', item: functionItem })).toEqual([]);
    const output = [{ type: 'message', content: [{ type: 'output_text', text: '🌱结论。', annotations: [
      { type: 'url_citation', url: 'https://example.com/a_(b)', start_index: 0, end_index: 3 },
      { type: 'url_citation', url: 'javascript:alert(1)', start_index: 0, end_index: 4 },
    ] }] }, functionItem];
    const events = sse({ type: 'response.completed', response: { status: 'completed', output } });
    expect(events).toContainEqual({ type: 'ContentChunk', value: '🌱结论 [1](<https://example.com/a_(b)>)。' });
    expect(events.filter(event => event.type === 'ToolCall')).toHaveLength(1);
  });

  it('converts a DeepSeek file reference to a Responses input_file part', () => {
    const payload = convertForEndpoint('deepseek-flash', { messages: [{ role: 'user', content: [
      { type: 'input_file', file_id: 'file-api-demo' }, { type: 'text', text: '总结' },
    ] }] }, 'https://api.deepseek.com/v1');
    expect(payload.input).toEqual([{ role: 'user', content: [
      { type: 'input_file', file_id: 'file-api-demo' }, { type: 'input_text', text: '总结' },
    ] }]);
  });

  it('openai_responses_adapter_reports_untyped_error_objects', () => {
    const events = new OpenAIResponsesAdapter().parseStream('data: {"error":{"code":402,"message":"Insufficient credits"}}');
    expect(events).toEqual([{ type: 'SafetyBlocked', value: { type: 'provider_error', reason: 'stream_error', details: { code: 402, message: 'Insufficient credits' } } }]);
  });

  it('openai_responses_adapter_preserves_incomplete_output_without_marking_done', () => {
    const events = new OpenAIResponsesAdapter().parseStream('data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"output":[{"type":"message","content":[{"type":"output_text","text":"partial answer"}]}],"usage":{"output_tokens":128}}}');
    expect(events[0]).toEqual({ type: 'ContentChunk', value: 'partial answer' });
    expect(events.some(event => event.type === 'Usage' && wireValue(event).output_tokens === 128)).toBe(true);
    expect(events.some(event => event.type === 'SafetyBlocked' && wireValue(event).reason === 'response.incomplete' && wireValue(event).details.reason === 'max_output_tokens')).toBe(true);
    expect(events.some(event => event.type === 'Done')).toBe(false);
  });

  it('openai_responses_adapter_uses_output_text_fallbacks_without_duplication', () => {
    const doneOnly = new OpenAIResponsesAdapter();
    expect(doneOnly.parseStream('data: {"type":"response.output_text.done","text":"complete text"}')[0]).toEqual({ type: 'ContentChunk', value: 'complete text' });
    expect(doneOnly.parseStream('data: {"type":"response.completed","response":{"output_text":"complete text"}}').some(event => event.type === 'ContentChunk')).toBe(false);

    const deltaFirst = new OpenAIResponsesAdapter();
    expect(deltaFirst.parseStream('data: {"type":"response.output_text.delta","delta":"streamed"}')[0]).toEqual({ type: 'ContentChunk', value: 'streamed' });
    expect(deltaFirst.parseStream('data: {"type":"response.output_text.done","text":"streamed"}')).toEqual([]);
    expect(deltaFirst.parseStream('data: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"streamed"}]}]}}').some(event => event.type === 'ContentChunk')).toBe(false);

    const completedEvents = new OpenAIResponsesAdapter().parseStream('data: {"type":"response.completed","response":{"output_text":"duplicate convenience value","output":[{"type":"message","content":[{"type":"output_text","text":"first"},{"type":"output_text","text":" second"}]}]}}');
    expect(completedEvents.filter(event => event.type === 'ContentChunk').map(wireValue)).toEqual(['first second']);
    expect(completedEvents.at(-1)).toEqual({ type: 'Done' });
  });

  it('openai_responses_adapter_extracts_reasoning_from_completed_event', () => {
    const adapter = new OpenAIResponsesAdapter();
    const events = adapter.parseStream('data: {"type":"response.completed","response":{"output":[{"type":"reasoning","summary":[{"type":"summary_text","text":"first"},{"type":"summary_text","text":"second"}]}],"usage":{"input_tokens":1}}}');
    expect(events[0]).toEqual({ type: 'ReasoningChunk', value: 'first\n\nsecond' });
    expect(events[1]!.type).toBe('Usage');
    expect(events.at(-1)).toEqual({ type: 'Done' });
    const duplicate = adapter.parseStream('data: {"type":"response.done","response":{"output":[{"type":"reasoning","summary":[{"type":"summary_text","text":"first"},{"type":"summary_text","text":"second"}]}]}}');
    expect(duplicate.some(event => event.type === 'ReasoningChunk')).toBe(false);
  });

  it('openai_responses_adapter_does_not_duplicate_reasoning_after_deltas', () => {
    const adapter = new OpenAIResponsesAdapter();
    expect(adapter.parseStream('data: {"type":"response.reasoning_summary_text.delta","delta":"step one"}')[0]).toEqual({ type: 'ReasoningChunk', value: 'step one' });
    expect(adapter.parseStream('data: {"type":"response.reasoning_summary_text.done","text":"step one and two"}')).toEqual([]);
    const completed = adapter.parseStream('data: {"type":"response.completed","response":{"output":[{"type":"reasoning","summary":[{"type":"summary_text","text":"step one and two"}]}],"usage":{"input_tokens":1}}}');
    expect(completed.some(event => event.type === 'ReasoningChunk')).toBe(false);
    expect(completed[0]!.type).toBe('Usage');
    expect(completed.at(-1)).toEqual({ type: 'Done' });
  });

  it('openai_responses_adapter_uses_done_event_as_fallback_without_deltas', () => {
    const adapter = new OpenAIResponsesAdapter();
    expect(adapter.parseStream('data: {"type":"response.reasoning_text.done","text":"full reasoning"}')[0]).toEqual({ type: 'ReasoningChunk', value: 'full reasoning' });
    const completed = adapter.parseStream('data: {"type":"response.completed","response":{"output":[{"type":"reasoning","summary":[{"type":"summary_text","text":"full reasoning"}]}],"usage":{"input_tokens":1}}}');
    expect(completed.some(event => event.type === 'ReasoningChunk')).toBe(false);
  });

  it('openai_responses_adapter_encodes_tool_history', () => {
    const payload = convert('gpt-5.2', {
      messages: [
        { role: 'assistant', content: 'Calling tool', response_reasoning_item: { type: 'reasoning', id: 'reasoning_1', encrypted_content: 'encrypted-state' }, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup_weather', arguments: '{"city":"Paris"}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: 'Sunny' },
      ],
    });
    const input = payload.input;
    const reasoningIndex = input.findIndex((item: Wire) => item.type === 'reasoning');
    const functionCallIndex = input.findIndex((item: Wire) => item.type === 'function_call');
    expect(reasoningIndex).toBeLessThan(functionCallIndex);
    expect(input[reasoningIndex].encrypted_content).toBe('encrypted-state');
    expect(input.some((item: Wire) => item.type === 'function_call')).toBe(true);
    expect(input.some((item: Wire) => item.type === 'function_call_output')).toBe(true);
  });

  it('openai_responses_completed_fallback_interleaves_reasoning_and_tool_calls', () => {
    const adapter = new OpenAIResponsesAdapter();
    const events = adapter.parseStream('data: {"type":"response.completed","response":{"output":[{"type":"reasoning","id":"rs_1","encrypted_content":"enc-1"},{"type":"function_call","id":"fc_1","call_id":"call_1","name":"tool_a","arguments":"{}"},{"type":"reasoning","id":"rs_2","encrypted_content":"enc-2"},{"type":"function_call","id":"fc_2","call_id":"call_2","name":"tool_b","arguments":"{}"}]}}');
    const sequence = events.filter(event => event.type === 'ResponseReasoningItem' || event.type === 'ToolCall')
      .map(event => `${event.type === 'ResponseReasoningItem' ? 'reasoning' : 'tool'}:${wireValue(event).id}`);
    expect(sequence).toEqual(['reasoning:rs_1', 'tool:call_1', 'reasoning:rs_2', 'tool:call_2']);
  });

  it('openai_responses_completed_dedupes_streamed_reasoning_items_by_id', () => {
    const adapter = new OpenAIResponsesAdapter();
    const streamed = adapter.parseStream('data: {"type":"response.output_item.done","output_index":0,"item":{"type":"reasoning","id":"rs_1","encrypted_content":"enc-1"}}');
    expect(streamed.filter(event => event.type === 'ResponseReasoningItem')).toHaveLength(1);
    const completed = adapter.parseStream('data: {"type":"response.completed","response":{"output":[{"type":"reasoning","id":"rs_1","encrypted_content":"enc-1"},{"type":"function_call","id":"fc_1","call_id":"call_1","name":"tool_a","arguments":"{}"},{"type":"reasoning","id":"rs_2","encrypted_content":"enc-2"}]}}');
    expect(completed.filter(event => event.type === 'ResponseReasoningItem').map(event => wireValue(event).id)).toEqual(['rs_2']);
  });

  it('openai_responses_adapter_replays_reasoning_item_before_plain_assistant_message', () => {
    const payload = convert('gpt-5.2', {
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'Hello there!', response_reasoning_item: { type: 'reasoning', id: 'rs_final', encrypted_content: 'enc-final' } },
        { role: 'user', content: 'and again' },
      ],
    });
    const input = payload.input;
    const reasoningIndex = input.findIndex((item: Wire) => item.type === 'reasoning');
    expect(input[reasoningIndex].encrypted_content).toBe('enc-final');
    const assistantIndex = input.findIndex((item: Wire) => item.role === 'assistant' && item.content[0].text === 'Hello there!');
    expect(reasoningIndex).toBeLessThan(assistantIndex);
  });

  it('openai_responses_adapter_encodes_assistant_history_as_output_text', () => {
    const payload = convert('gpt-5.2', messages(
      { role: 'user', content: 'knock knock' },
      { role: 'assistant', content: "Who's there?" },
      { role: 'user', content: 'Orange' },
    ));
    const input = payload.input;
    expect(input[1].role).toBe('assistant');
    expect(input[1].content[0].type).toBe('output_text');
    expect(input[1].content[0].text).toBe("Who's there?");
  });

  it('openai_responses_adapter_preserves_assistant_output_parts', () => {
    const payload = convert('gpt-5.2', {
      messages: [{ role: 'assistant', content: [{ type: 'output_text', text: 'First answer' }, { type: 'refusal', refusal: "Can't help with that." }] }],
    });
    const input = payload.input;
    expect(input[0].role).toBe('assistant');
    expect(input[0].content[0]).toEqual({ type: 'output_text', text: 'First answer' });
    expect(input[0].content[1]).toEqual({ type: 'refusal', refusal: "Can't help with that." });
  });

  it('openai_adapters_do_not_duplicate_complete_endpoint_paths', () => {
    const chat = new OpenAIAdapter().buildRequest('https://proxy.example.com/v1/chat/completions/', 'test-key', 'gpt-test', { messages: [] });
    expect(chat.url).toBe('https://proxy.example.com/v1/chat/completions');
    const responses = new OpenAIResponsesAdapter().buildRequest('https://proxy.example.com/v1/responses/', 'test-key', 'gpt-test', { messages: [] });
    expect(responses.url).toBe('https://proxy.example.com/v1/responses');
    const root = new OpenAIResponsesAdapter().buildRequest('https://proxy.example.com/v1', 'test-key', 'gpt-test', { messages: [] });
    expect(root.url).toBe('https://proxy.example.com/v1/responses');
  });

  it('openai_adapters_insert_endpoint_before_query_and_fragment', () => {
    const chat = new OpenAIAdapter().buildRequest('https://proxy.example.com/v1/?token=signed#tenant-a', 'test-key', 'gpt-test', { messages: [] });
    expect(chat.url).toBe('https://proxy.example.com/v1/chat/completions?token=signed#tenant-a');
    const responses = new OpenAIResponsesAdapter().buildRequest('https://proxy.example.com/v1/responses/?token=signed#tenant-a', 'test-key', 'gpt-test', { messages: [] });
    expect(responses.url).toBe('https://proxy.example.com/v1/responses?token=signed#tenant-a');
  });

  it('openai_adapters_replace_cross_protocol_endpoints_and_preserve_url_tail', () => {
    const chat = new OpenAIAdapter().buildRequest('https://proxy.example.com/v1/responses/?token=signed#tenant-a', 'test-key', 'gpt-test', { messages: [] });
    expect(chat.url).toBe('https://proxy.example.com/v1/chat/completions?token=signed#tenant-a');
    const responses = new OpenAIResponsesAdapter().buildRequest('https://proxy.example.com/v1/chat/completions/?token=signed#tenant-a', 'test-key', 'gpt-test', { messages: [] });
    expect(responses.url).toBe('https://proxy.example.com/v1/responses?token=signed#tenant-a');
  });
});

describe('prompt cache breakpoint model gate', () => {
  it('model_supports_prompt_cache_breakpoint_parses_versions_as_u32', () => {
    expect(OpenAIResponsesAdapter.modelSupportsPromptCacheBreakpoint('gpt-5.6')).toBe(true);
    expect(OpenAIResponsesAdapter.modelSupportsPromptCacheBreakpoint('gpt-5.6.1')).toBe(true);
    expect(OpenAIResponsesAdapter.modelSupportsPromptCacheBreakpoint('gpt-5.6.1-preview')).toBe(true);
    expect(OpenAIResponsesAdapter.modelSupportsPromptCacheBreakpoint('gpt-6')).toBe(true);
    expect(OpenAIResponsesAdapter.modelSupportsPromptCacheBreakpoint('deploy/gpt-6-preview')).toBe(true);
    expect(OpenAIResponsesAdapter.modelSupportsPromptCacheBreakpoint('gpt-99999999999999999999')).toBe(false);
    expect(OpenAIResponsesAdapter.modelSupportsPromptCacheBreakpoint('gpt-5.99999999999999999999')).toBe(false);
    expect(OpenAIResponsesAdapter.modelSupportsPromptCacheBreakpoint('gpt-5.5')).toBe(false);
    expect(OpenAIResponsesAdapter.modelSupportsPromptCacheBreakpoint('gpt-5.5.1')).toBe(false);
  });
});

it('openai_responses_adapter_logs_untyped_and_failed_stream_errors', () => {
  const { logger, messages } = createRecordingLogger();
  const adapter = new OpenAIResponsesAdapter(logger);
  const untyped = adapter.parseStream('data: {"error":{"message":"untyped boom"}}');
  expect(untyped).toEqual([{
    type: 'SafetyBlocked',
    value: { type: 'provider_error', reason: 'stream_error', details: { message: 'untyped boom' } },
  }]);
  const failed = adapter.parseStream('event: response.failed\ndata: {"response":{"error":{"message":"failed boom"}}}');
  expect(failed.at(-1)).toMatchObject({ type: 'SafetyBlocked', value: { reason: 'response.failed' } });
  expect(messages.map(entry => [entry.level, entry.message])).toEqual([
    ['error', '[OpenAIResponsesAdapter] Untyped stream error: %s'],
    ['error', '[OpenAIResponsesAdapter] Stream failed event: %s'],
  ]);
});

describe('responses dialects, caching guards, state reset, and nonstream normalizer', () => {
  it('detects all 14 Responses dialects accurately', () => {
    expect(detectResponsesDialect('https://api.openai.com/v1')).toBe('openai');
    expect(detectResponsesDialect('https://chatgpt.com/backend-api/codex/responses')).toBe('codex');
    expect(detectResponsesDialect('https://api.deepseek.com/v1')).toBe('deepseek');
    expect(detectResponsesDialect('https://api.x.ai/v1')).toBe('xai');
    expect(detectResponsesDialect('https://api.mistral.ai/v1')).toBe('mistral');
    expect(detectResponsesDialect('https://dashscope.aliyuncs.com/compatible-mode/v1')).toBe('dashscope');
    expect(detectResponsesDialect('https://qianwenaiapi.com/v1')).toBe('dashscope');
    expect(detectResponsesDialect('https://ark.cn-beijing.volces.com/api/v3')).toBe('ark');
    expect(detectResponsesDialect('https://ark.ap-southeast.bytepluses.com/api/v3')).toBe('ark');
    expect(detectResponsesDialect('https://qianfan.baidubce.com/v2')).toBe('qianfan');
    expect(detectResponsesDialect('https://open.bigmodel.cn/api/v1')).toBe('zhipu');
    expect(detectResponsesDialect('https://api.z.ai/api/v1')).toBe('zhipu');
    expect(detectResponsesDialect('https://api.moonshot.cn/v1')).toBe('moonshot');
    expect(detectResponsesDialect('https://api.moonshot.ai/v1')).toBe('moonshot');
    expect(detectResponsesDialect('https://api.minimaxi.com/v1')).toBe('minimax');
    expect(detectResponsesDialect('https://api.minimax.io/v1')).toBe('minimax');
    expect(detectResponsesDialect('https://api.xiaomimimo.com/v1')).toBe('mimo');
    expect(detectResponsesDialect('http://localhost:11434/v1')).toBe('ollama');
    expect(detectResponsesDialect('http://192.168.1.50:11434/v1')).toBe('ollama');
    expect(detectResponsesDialect('http://ollama:11434/v1')).toBe('ollama');
    expect(detectResponsesDialect('https://proxy.example.com/v1')).toBe('generic');
    expect(detectResponsesDialect('https://proxy.example.com/v1', 'doubao', 'ark')).toBe('ark');
  });

  it('resets all mutable per-request stream state in buildRequest across retries', () => {
    const adapter = new OpenAIResponsesAdapter();
    adapter.buildRequest('https://api.openai.com/v1', 'k', 'gpt-5', { messages: [{ role: 'user', content: 'turn 1' }] });
    adapter.parseStream('data: {"type":"response.output_text.delta","delta":"partial"}');
    adapter.parseStream('data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"tool_a","arguments":""}}');
    adapter.parseStream('data: {"type":"response.output_item.done","output_index":0,"item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"tool_a","arguments":"{}"}}');
    adapter.parseStream('data: {"type":"response.output_item.done","output_index":1,"item":{"type":"reasoning","id":"rs_1","encrypted_content":"enc"}}');

    // Reusing the same adapter instance on retry must start completely clean.
    adapter.buildRequest('https://api.openai.com/v1', 'k', 'gpt-5', { messages: [{ role: 'user', content: 'retry' }] });
    const retryEvents = adapter.parseStream('data: {"type":"response.completed","response":{"output":[{"type":"reasoning","id":"rs_1","encrypted_content":"enc"},{"type":"function_call","call_id":"call_1","name":"tool_a","arguments":"{}"},{"type":"message","content":[{"type":"output_text","text":"fresh"}]}]}}');
    expect(retryEvents).toContainEqual({ type: 'ContentChunk', value: 'fresh' });
    expect(retryEvents.some(e => e.type === 'ToolCall' && wireValue(e).id === 'call_1')).toBe(true);
    expect(retryEvents.some(e => e.type === 'ResponseReasoningItem' && wireValue(e).id === 'rs_1')).toBe(true);
  });

  it('enforces GPT-5.5 vs GPT-5.6+/GPT-6.2+ bidirectional 400 cache guards and developer input placement', () => {
    const baseBody = {
      messages: [
        { role: 'system', content: 'System prompt' },
        { role: 'user', content: 'Hello' },
      ],
      prompt_cache_key: 'k'.repeat(90),
    };

    // GPT-5.5 on official OpenAI: never prompt_cache_options; prompt_cache_retention: '24h' only on long.
    const pre56Long = convertForEndpoint('gpt-5.5', { ...baseBody, cache_retention: 'long', prompt_cache_options: { mode: 'automatic' } }, 'https://api.openai.com/v1');
    expect(pre56Long.prompt_cache_retention).toBe('24h');
    expect(pre56Long.prompt_cache_options).toBeUndefined();
    expect(pre56Long.instructions).toBe('System prompt');
    expect(pre56Long.prompt_cache_key.length).toBeLessThanOrEqual(64);

    const pre56Short = convertForEndpoint('gpt-5.5', { ...baseBody, cache_retention: 'short', prompt_cache_retention: '24h' }, 'https://api.openai.com/v1');
    expect(pre56Short.prompt_cache_retention).toBeUndefined();
    expect(pre56Short.prompt_cache_options).toBeUndefined();

    // GPT-6.2 on official OpenAI: never prompt_cache_retention; developer in input.
    const gpt62None = convertForEndpoint('gpt-6.2', { ...baseBody, cache_retention: 'none', prompt_cache_retention: '24h' }, 'https://api.openai.com/v1');
    expect(gpt62None.prompt_cache_retention).toBeUndefined();
    expect(gpt62None.prompt_cache_key).toBeUndefined();
    expect(gpt62None.prompt_cache_options).toEqual({ mode: 'explicit' });
    expect(gpt62None.instructions).toBeUndefined();
    expect(gpt62None.input[0]).toEqual({ role: 'developer', content: [{ type: 'input_text', text: 'System prompt' }] });
    expect(gpt62None.include).toEqual(['reasoning.encrypted_content']);
    expect(gpt62None.reasoning).toEqual({ summary: 'auto' });

    const gpt62Short = convertForEndpoint('gpt-6.2', { ...baseBody, cache_retention: 'short' }, 'https://api.openai.com/v1');
    expect(gpt62Short.prompt_cache_options).toEqual({ mode: 'automatic', retention: '30m' });
    expect(gpt62Short.input[0].content[0].prompt_cache_breakpoint).toEqual({ mode: 'explicit' });

    const gpt62Long = convertForEndpoint('gpt-6.2', { ...baseBody, cache_retention: 'long' }, 'https://api.openai.com/v1');
    expect(gpt62Long.prompt_cache_options).toEqual({ mode: 'automatic', retention: '12h' });

    // OpenCode Go hosting gpt-6-luna / gpt-5.6-luna: developer in input, no top-level instructions.
    const luna = convertForEndpoint('gpt-6-luna', baseBody, 'https://opencode.ai/zen/go/v1');
    expect(luna.instructions).toBeUndefined();
    expect(luna.input[0]).toEqual({ role: 'developer', content: [{ type: 'input_text', text: 'System prompt' }] });
    expect(luna.include).toEqual(['reasoning.encrypted_content']);

    // Ollama must NEVER emit developer role.
    const ollama = convertForEndpoint('gpt-6.2', {
      messages: [{ role: 'developer', content: 'Dev prompt' }, { role: 'user', content: 'Hi' }],
      prompt_cache_key: 'sess-1',
    }, 'http://localhost:11434/v1');
    expect(ollama.instructions).toBe('Dev prompt');
    expect(ollama.input.every((item: Wire) => item.role !== 'developer')).toBe(true);
    expect(ollama.prompt_cache_key).toBeUndefined();
    expect(ollama.reasoning).toBeUndefined();
  });

  it('handles xAI Grok encrypted_content and strips OpenAI-only summary/retention/prompt_cache_key', () => {
    const grok4 = convertForEndpoint('grok-4', {
      messages: [{ role: 'user', content: 'reason' }],
      reasoning_effort: 'high',
      prompt_cache_key: 'conv-1',
      prompt_cache_retention: '24h',
    }, 'https://api.x.ai/v1');
    expect(grok4.include).toEqual(['reasoning.encrypted_content']);
    expect(grok4.reasoning).toEqual({ effort: 'high' });
    expect(grok4.prompt_cache_key).toBeUndefined();
    expect(grok4.prompt_cache_retention).toBeUndefined();

    const grok4NonReasoning = convertForEndpoint('grok-4-fast-non-reasoning', {
      messages: [{ role: 'user', content: 'fast' }],
    }, 'https://api.x.ai/v1');
    expect(grok4NonReasoning.include).toBeUndefined();

    const grok4Off = convertForEndpoint('grok-4', {
      messages: [{ role: 'user', content: 'no reason' }],
      reasoning_effort: 'none',
    }, 'https://api.x.ai/v1');
    expect(grok4Off.include).toBeUndefined();
  });

  it('handles Volcengine Ark stateless vs opt-in stateful caching and strips rejected fields', () => {
    const common = {
      messages: [{ role: 'system', content: 'Ark sys' }, { role: 'user', content: 'Hi' }],
      prompt_cache_key: 'bad-for-ark',
      prompt_cache_retention: '24h',
      prompt_cache_options: { mode: 'automatic' },
      include: ['reasoning.encrypted_content'],
      metadata: { trace: '1' },
      reasoning: { effort: 'high', summary: 'auto' },
      tools: [{ type: 'function', function: { name: 'calc', parameters: { type: 'object', properties: {} } } }],
    };

    const stateless = convertForEndpoint('doubao-seed-2-0-pro', { ...common, expire_at: 12345, previous_response_id: 'resp_prev' }, 'https://ark.cn-beijing.volces.com/api/v3');
    expect(stateless.store).toBe(false);
    expect(stateless.instructions).toBe('Ark sys');
    expect(stateless.caching).toBeUndefined();
    expect(stateless.expire_at).toBeUndefined();
    expect(stateless.previous_response_id).toBeUndefined();
    expect(stateless.prompt_cache_key).toBeUndefined();
    expect(stateless.prompt_cache_retention).toBeUndefined();
    expect(stateless.prompt_cache_options).toBeUndefined();
    expect(stateless.include).toBeUndefined();
    expect(stateless.metadata).toBeUndefined();
    expect(stateless.reasoning).toEqual({ effort: 'high' });
    expect(stateless.tools[0].strict).toBeUndefined();

    const stateful = convertForEndpoint('doubao-seed-2-0-pro', {
      ...common,
      caching: { type: 'enabled' },
      expire_at: 1799999999,
      previous_response_id: 'resp_prev',
    }, 'https://ark.cn-beijing.volces.com/api/v3');
    expect(stateful.store).toBe(true);
    expect(stateful.instructions).toBeUndefined();
    expect(stateful.input[0]).toEqual({ role: 'system', content: [{ type: 'input_text', text: 'Ark sys' }] });
    expect(stateful.caching).toEqual({ type: 'enabled' });
    expect(stateful.expire_at).toBe(1799999999);
    expect(stateful.previous_response_id).toBe('resp_prev');
  });

  it('handles DashScope preserve_thinking, qianwenaiapi.com, and Qwen explicit breakpoints', () => {
    const qwen4 = convertForEndpoint('qwen4-max', {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'cached', prompt_cache_breakpoint: { mode: 'explicit' } }] }],
      preserve_thinking: true,
      enable_thinking: true,
      prompt_cache_key: 'strip-me',
      reasoning: { effort: 'high', summary: 'auto' },
    }, 'https://qianwenaiapi.com/v1');
    expect(qwen4.preserve_thinking).toBe(true);
    expect(qwen4.enable_thinking).toBe(true);
    expect(qwen4.prompt_cache_key).toBeUndefined();
    expect(qwen4.reasoning).toEqual({ effort: 'high' });
    expect(qwen4.input[0].content[0].prompt_cache_breakpoint).toEqual({ mode: 'explicit' });

    const nonWhitelisted = convertForEndpoint('qwq-32b', {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', prompt_cache_breakpoint: { mode: 'explicit' } }] }],
    }, 'https://dashscope.aliyuncs.com/compatible-mode/v1');
    expect(nonWhitelisted.input[0].content[0].prompt_cache_breakpoint).toBeUndefined();

    const qwenVl = convertForEndpoint('qwen3.5-vl-max', {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'img', prompt_cache_breakpoint: { mode: 'explicit' } }] }],
    }, 'https://dashscope.aliyuncs.com/compatible-mode/v1');
    expect(qwenVl.input[0].content[0].prompt_cache_breakpoint).toBeUndefined();

    const hyphenQwen4 = convertForEndpoint('qwen-4-max', {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'cached', prompt_cache_breakpoint: { mode: 'explicit' } }] }],
    }, 'https://dashscope.aliyuncs.com/compatible-mode/v1');
    expect(hyphenQwen4.input[0].content[0].prompt_cache_breakpoint).toEqual({ mode: 'explicit' });
  });

  it('handles DeepSeek store/parallel_tool_calls omission, Mistral reasoning_content replay, and Zhipu/Moonshot/MiniMax/MiMo', () => {
    const deepseek = convertForEndpoint('deepseek-v4-flash', {
      messages: [{ role: 'user', content: 'hi' }],
      store: false,
      parallel_tool_calls: true,
      prompt_cache_key: 'nope',
    }, 'https://api.deepseek.com/v1');
    expect(Object.hasOwn(deepseek, 'store')).toBe(false);
    expect(Object.hasOwn(deepseek, 'parallel_tool_calls')).toBe(false);
    expect(deepseek.prompt_cache_key).toBeUndefined();

    const mistral = convertForEndpoint('zai-glm-5-3', {
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'a', reasoning_content: 'glm thought' },
      ],
      tools: [{ type: 'function', function: { name: 't', parameters: { type: 'object', properties: {} } } }],
    }, 'https://api.mistral.ai/v1');
    expect(mistral.input[1]).toEqual({ type: 'reasoning', content: [{ type: 'reasoning_text', text: 'glm thought' }] });
    expect(mistral.tools[0].strict).toBeUndefined();

    const zhipu = convertForEndpoint('glm-5.4', {
      messages: [{ role: 'user', content: 'hi' }],
      tool_stream: true,
      prompt_cache_key: 'zhipu-k',
      prompt_cache_retention: '24h',
      reasoning: { effort: 'high', summary: 'auto' },
    }, 'https://open.bigmodel.cn/api/v1');
    expect(zhipu.tool_stream).toBeUndefined();
    expect(zhipu.prompt_cache_key).toBeUndefined();
    expect(zhipu.prompt_cache_retention).toBeUndefined();
    expect(zhipu.reasoning).toEqual({ effort: 'high' });

    const moonshot = convertForEndpoint('kimi-k3.1-pro', {
      messages: [{ role: 'user', content: 'hi' }],
      prompt_cache_key: 'kimi-k',
      prompt_cache_options: { mode: 'implicit', ttl: '1h' },
    }, 'https://api.moonshot.cn/v1');
    expect(moonshot.prompt_cache_key).toBe('kimi-k');
    expect(moonshot.prompt_cache_options).toEqual({ mode: 'implicit', ttl: '1h' });

    const moonshotK2 = convertForEndpoint('kimi-k2.5', {
      messages: [{ role: 'user', content: 'hi' }],
      prompt_cache_key: 'kimi-k2',
      prompt_cache_options: { mode: 'implicit', ttl: '1h' },
    }, 'https://api.moonshot.cn/v1');
    expect(moonshotK2.prompt_cache_key).toBe('kimi-k2');
    expect(moonshotK2.prompt_cache_options).toBeUndefined();

    const moonshotV1 = convertForEndpoint('moonshot-v1-128k', {
      messages: [{ role: 'user', content: 'hi' }],
      prompt_cache_options: { mode: 'implicit', ttl: '1h' },
    }, 'https://api.moonshot.cn/v1');
    expect(moonshotV1.prompt_cache_options).toBeUndefined();

    const mimo = convertForEndpoint('mimo-v2.6-pro', {
      messages: [{ role: 'user', content: 'hi' }],
      thinking: { type: 'enabled' },
      previous_response_id: 'drop-me',
      background: true,
    }, 'https://api.xiaomimimo.com/v1');
    expect(mimo.reasoning).toEqual({ effort: 'high' });
    expect(mimo.previous_response_id).toBeUndefined();
    expect(mimo.background).toBeUndefined();
  });

  it('guards usage: null, handles refusal/content_part.done, and deduplicates tool call starts', () => {
    const adapter = new OpenAIResponsesAdapter();
    const completedWithNullUsage = adapter.parseStream('data: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"ok"}]}],"usage":null}}');
    expect(completedWithNullUsage.some(e => e.type === 'Usage')).toBe(false);
    expect(completedWithNullUsage.at(-1)).toEqual({ type: 'Done' });

    const incompleteWithNullUsage = new OpenAIResponsesAdapter().parseStream('data: {"type":"response.incomplete","response":{"incomplete_details":{"reason":"max_output_tokens"},"usage":null}}');
    expect(incompleteWithNullUsage.some(e => e.type === 'Usage')).toBe(false);

    const refusalAdapter = new OpenAIResponsesAdapter();
    expect(refusalAdapter.parseStream('data: {"type":"response.refusal.delta","delta":"Cannot "}')).toEqual([]);
    const refusalDone = refusalAdapter.parseStream('data: {"type":"response.refusal.done","refusal":"Cannot comply"}');
    expect(refusalDone).toEqual([{ type: 'SafetyBlocked', value: { type: 'content_blocked', reason: 'refusal', details: 'Cannot comply' } }]);

    const partDoneAdapter = new OpenAIResponsesAdapter();
    expect(partDoneAdapter.parseStream('data: {"type":"response.content_part.done","part":{"type":"output_text","text":"fallback part"}}')).toEqual([
      { type: 'ContentChunk', value: 'fallback part' },
    ]);

    const dupStartAdapter = new OpenAIResponsesAdapter();
    const firstStart = dupStartAdapter.parseStream('data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_1","call_id":"call_dup","name":"search","arguments":""}}');
    const secondStart = dupStartAdapter.parseStream('data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_1","call_id":"call_dup","name":"search","arguments":""}}');
    expect(firstStart).toHaveLength(1);
    expect(secondStart).toEqual([]);
  });

  it('normalizeResponsesNonstreamToOpenai handles messages, tools, reasoning isolation, refusal, incomplete, error, and usage', () => {
    const full = wire(normalizeResponsesNonstreamToOpenai({
      id: 'resp_1',
      model: 'gpt-6.2',
      status: 'completed',
      output: [
        { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'internal thought' }] },
        { type: 'message', content: [{ type: 'output_text', text: 'final answer' }] },
        { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":"test"}' },
      ],
      usage: {
        input_tokens: 100,
        output_tokens: 25,
        total_tokens: 125,
        input_tokens_details: { cached_tokens: 80 },
        output_tokens_details: { reasoning_tokens: 10 },
      },
    }));
    expect(full.choices[0].message.content).toBe('final answer');
    expect(full.choices[0].message.reasoning_content).toBe('internal thought');
    expect(full.choices[0].message.tool_calls).toEqual([
      { index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"test"}' } },
    ]);
    expect(full.choices[0].finish_reason).toBe('tool_calls');
    expect(full.usage.prompt_tokens).toBe(100);
    expect(full.usage.completion_tokens).toBe(25);
    expect(full.usage.prompt_tokens_details.cached_tokens).toBe(80);

    const incomplete = wire(normalizeResponsesNonstreamToOpenai({
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      output_text: 'cut off',
    }));
    expect(incomplete.choices[0].message.content).toBe('cut off');
    expect(incomplete.choices[0].finish_reason).toBe('length');

    const refused = wire(normalizeResponsesNonstreamToOpenai({
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'Not allowed' }] }],
    }));
    expect(refused.choices[0].message.refusal).toBe('Not allowed');
    expect(refused.choices[0].finish_reason).toBe('content_filter');

    const errored = wire(normalizeResponsesNonstreamToOpenai({
      status: 'failed',
      error: { code: 'server_error', message: 'boom' },
    }));
    expect(errored.error).toEqual({ code: 'server_error', message: 'boom' });

    const refusalTextFallback = wire(normalizeResponsesNonstreamToOpenai({
      status: 'completed',
      output: [
        { type: 'message', content: [{ type: 'refusal', text: 'Policy text refusal' }] },
        { type: 'message', content: [{ type: 'refusal', refusal: '', text: 'Empty refusal fallback' }] },
      ],
      usage: {
        input_tokens: 120,
        output_tokens: 15,
        prompt_cache_hit_tokens: 90,
        prompt_cache_miss_tokens: 30,
        cache_write_tokens: 20,
        cache_creation_tokens: 20,
        cached_tokens: 90,
        reasoning_tokens: 5,
      },
    }));
    expect(refusalTextFallback.choices[0].message.refusal).toBe('Policy text refusalEmpty refusal fallback');
    expect(refusalTextFallback.choices[0].finish_reason).toBe('content_filter');
    expect(refusalTextFallback.usage.prompt_cache_hit_tokens).toBe(90);
    expect(refusalTextFallback.usage.prompt_cache_miss_tokens).toBe(30);
    expect(refusalTextFallback.usage.cache_write_tokens).toBe(20);
    expect(refusalTextFallback.usage.cache_creation_tokens).toBe(20);
    expect(refusalTextFallback.usage.cached_tokens).toBe(90);
    expect(refusalTextFallback.usage.reasoning_tokens).toBe(5);
  });

  it('strips strict: false from already-flat Responses function tools while preserving strict: true', () => {
    const payload = convertForEndpoint('gpt-5.6.1', {
      messages: [{ role: 'user', content: 'call tools' }],
      tools: [
        { type: 'function', name: 'flat_non_strict', parameters: { type: 'object', properties: {} }, strict: false },
        { type: 'function', name: 'flat_strict', parameters: { type: 'object', properties: {} }, strict: true },
      ],
      tool_choice: { type: 'function', name: 'flat_non_strict' },
    }, 'https://api.openai.com/v1');
    expect(payload.tools).toHaveLength(2);
    expect(payload.tools[0].name).toBe('flat_non_strict');
    expect(Object.hasOwn(payload.tools[0], 'strict')).toBe(false);
    expect(payload.tools[1].name).toBe('flat_strict');
    expect(payload.tools[1].strict).toBe(true);
    expect(payload.tool_choice).toEqual({ type: 'function', name: 'flat_non_strict' });
  });

  it('wave6 hardening: default short cache retention, deepseek [DONE]/flash trim, gpt-*-chat, opencode xai, zhipu/minimax thinking off, and ollama usage fallbacks', () => {
    // R2-C P0-1: GPT-5.6+/6* defaults cacheRetention to 'short' -> automatic 30m + developer breakpoint.
    const defaultGpt6 = convertForEndpoint('gpt-6.2', {
      messages: [{ role: 'system', content: 'Sys' }, { role: 'user', content: 'Hi' }],
    }, 'https://api.openai.com/v1');
    expect(defaultGpt6.prompt_cache_options).toEqual({ mode: 'automatic', retention: '30m' });
    expect(defaultGpt6.input[0].content[0].prompt_cache_breakpoint).toEqual({ mode: 'explicit' });

    // Explicit caller prompt_cache_options without cache_retention is preserved.
    const explicitOpts = convertForEndpoint('gpt-6.2', {
      messages: [{ role: 'user', content: 'Hi' }],
      prompt_cache_options: { mode: 'automatic', retention: '12h' },
    }, 'https://api.openai.com/v1');
    expect(explicitOpts.prompt_cache_options).toEqual({ mode: 'automatic', retention: '12h' });

    // R2-B P1-5: DeepSeek normalized model matching + trimmed [DONE] check during moderation.
    const dsAdapter = new OpenAIResponsesAdapter();
    const dsReq = dsAdapter.buildRequest('https://api.deepseek.com/v1', 'k', '  DeepSeek-Flash  ', {
      messages: [{ role: 'user', content: 'hi' }],
      safety_check: { level: 'high' },
      title: 'Lesson',
    });
    expect(wire(dsReq.body).safety_check).toEqual({ level: 'high' });
    expect(wire(dsReq.body).title).toBe('Lesson');
    expect(dsAdapter.parseStream('data:   [DONE]   \n')).toMatchObject([
      { type: 'SafetyBlocked', value: { reason: 'missing_terminal' } },
    ]);

    // R2-A P2-5: Exclude -chat models from OpenAI reasoning defaults/encrypted_content.
    for (const chatModel of ['gpt-5-chat-latest', 'gpt-6-chat']) {
      const chatPayload = convertForEndpoint(chatModel, {
        messages: [{ role: 'user', content: 'hi' }],
      }, 'https://api.openai.com/v1');
      expect(chatPayload.reasoning, chatModel).toBeUndefined();
      expect(chatPayload.include, chatModel).toBeUndefined();
    }

    // R2-A P2-5: OpenCode Go hosting Grok 4.7 detects xai dialect and emits encrypted_content.
    expect(detectResponsesDialect('https://opencode.ai/zen/go/v1', 'grok-4.7')).toBe('xai');
    const opencodeGrok = convertForEndpoint('grok-4.7', {
      messages: [{ role: 'user', content: 'reason' }],
    }, 'https://opencode.ai/zen/go/v1');
    expect(opencodeGrok.include).toEqual(['reasoning.encrypted_content']);

    // R2-B P2-4: Zhipu and MiniMax translate thinking.type === 'disabled' to reasoning.effort = 'none'.
    for (const [baseUrl, model] of [
      ['https://open.bigmodel.cn/api/v1', 'glm-5.4'],
      ['https://api.minimaxi.com/v1', 'minimax-m2.5'],
    ] as const) {
      const disabled = convertForEndpoint(model, {
        messages: [{ role: 'user', content: 'hi' }],
        thinking: { type: 'disabled' },
      }, baseUrl);
      expect(disabled.reasoning, baseUrl).toEqual({ effort: 'none' });

      const explicitReasoning = convertForEndpoint(model, {
        messages: [{ role: 'user', content: 'hi' }],
        thinking: { type: 'disabled' },
        reasoning: { effort: 'medium' },
      }, baseUrl);
      expect(explicitReasoning.reasoning, baseUrl).toEqual({ effort: 'medium' });
    }

    // R2-A Low-2: normalizeResponsesNonstreamToOpenai reads Ollama prompt_eval_count / eval_count / prompt_eval_cached_count.
    const ollamaNorm = wire(normalizeResponsesNonstreamToOpenai({
      id: 'resp_ollama',
      model: 'llama3.3',
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
      usage: {
        prompt_eval_count: 140,
        eval_count: 35,
        prompt_eval_cached_count: 96,
      },
    }));
    expect(ollamaNorm.usage).toEqual({
      prompt_tokens: 140,
      completion_tokens: 35,
      total_tokens: 175,
      input_tokens: 140,
      output_tokens: 35,
      prompt_eval_cached_count: 96,
    });
  });

  it('wave7 hardening: reasoning leak guard, object tool args, empty reasoning guard, plural replay, refusal flush, empty usage, gpt-04, and ark host tightening', () => {
    // P1-3: reasoning_summary / reasoning_text items never leak into message.content.
    const noLeak = wire(normalizeResponsesNonstreamToOpenai({
      id: 'resp_noleak',
      status: 'completed',
      output: [
        { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'thought A' }] },
        { type: 'reasoning_summary', content: [{ type: 'text', text: 'leaked summary' }] },
        { type: 'reasoning_text', text: 'thought B' },
        { type: 'message', content: [{ type: 'output_text', text: 'clean answer' }] },
      ],
    }));
    expect(noLeak.choices[0].message.content).toBe('clean answer');
    expect(noLeak.choices[0].message.reasoning_content).toContain('thought A');
    expect(noLeak.choices[0].message.reasoning_content).toContain('thought B');
    expect(noLeak.choices[0].message.response_reasoning_items).toHaveLength(1);
    expect(noLeak.choices[0].message.response_reasoning_item).toEqual(noLeak.choices[0].message.response_reasoning_items[0]);

    // P1-4: convertResponseToolCall serializes non-string JSON object arguments/input instead of '{}'.
    const objArgsNorm = wire(normalizeResponsesNonstreamToOpenai({
      id: 'resp_objargs',
      status: 'completed',
      output: [
        { type: 'function_call', call_id: 'call_obj', name: 'search', arguments: { query: 'optics', limit: 3 } },
        { type: 'function_call', call_id: 'call_inp', name: 'lookup', input: { city: 'Paris' } },
      ],
    }));
    expect(objArgsNorm.choices[0].message.tool_calls[0].function.arguments).toBe('{"query":"optics","limit":3}');
    expect(objArgsNorm.choices[0].message.tool_calls[1].function.arguments).toBe('{"city":"Paris"}');

    const streamObjArgs = new OpenAIResponsesAdapter().parseStream(
      'data: {"type":"response.output_item.done","output_index":0,"item":{"type":"function_call","call_id":"call_s","name":"search","arguments":{"q":"wave"}}}',
    );
    expect(streamObjArgs).toEqual([
      { type: 'ToolCall', value: { index: 0, id: 'call_s', type: 'function', function: { name: 'search', arguments: '{"q":"wave"}' } } },
    ]);

    // P1-5: Stripping summary: 'auto' on non-OpenAI dialects never emits empty reasoning: {} and allows Zhipu/MiniMax thinking disabled fallback.
    const zhipuDisabled = convertForEndpoint('glm-5.4', {
      messages: [{ role: 'user', content: 'hi' }],
      reasoning: { summary: 'auto' },
      thinking: { type: 'disabled' },
    }, 'https://open.bigmodel.cn/api/v1');
    expect(zhipuDisabled.reasoning).toEqual({ effort: 'none' });

    const dashscopeSummaryOnly = convertForEndpoint('qwen4-max', {
      messages: [{ role: 'user', content: 'hi' }],
      reasoning: { summary: 'auto' },
    }, 'https://dashscope.aliyuncs.com/compatible-mode/v1');
    expect(dashscopeSummaryOnly.reasoning).toBeUndefined();

    // P2-1: convertToResponsesFormatForEndpoint replays response_reasoning_items when singular response_reasoning_item is absent.
    const r1 = { type: 'reasoning', id: 'rs_p1', encrypted_content: 'enc1' };
    const r2 = { type: 'reasoning', id: 'rs_p2', encrypted_content: 'enc2' };
    const pluralReplay = convert('gpt-5.2', {
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'a', response_reasoning_items: [r1, { type: 'other' }, r2] },
        { role: 'user', content: 'next' },
      ],
    });
    expect(pluralReplay.input.filter((item: Wire) => item.type === 'reasoning')).toEqual([r1, r2]);

    // P2-2: response.completed flushes buffered refusal delta or output refusal part when refusal.done was never received.
    const bufRefusalAdapter = new OpenAIResponsesAdapter();
    expect(bufRefusalAdapter.parseStream('data: {"type":"response.refusal.delta","delta":"Policy refused."}')).toEqual([]);
    const bufDone = bufRefusalAdapter.parseStream('data: {"type":"response.completed","response":{"output":[]}}');
    expect(bufDone).toContainEqual({
      type: 'SafetyBlocked',
      value: { type: 'content_blocked', reason: 'refusal', details: 'Policy refused.' },
    });

    const outputRefusalAdapter = new OpenAIResponsesAdapter();
    const outDone = outputRefusalAdapter.parseStream(
      'data: {"type":"response.done","response":{"output":[{"type":"message","content":[{"type":"refusal","refusal":"Blocked by safety"}]}]}}',
    );
    expect(outDone).toContainEqual({
      type: 'SafetyBlocked',
      value: { type: 'content_blocked', reason: 'refusal', details: 'Blocked by safety' },
    });

    // P2-8: Empty usage: {} in nonstream response does not fabricate zeroed usage.
    const emptyUsage = wire(normalizeResponsesNonstreamToOpenai({
      id: 'resp_empty_usage',
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
      usage: {},
    }));
    expect(emptyUsage.usage).toBeUndefined();

    // P2-9: Zero-prefixed gpt-04 does not match GPT-5/6+ reasoning defaults, while gpt-10 does.
    const gpt04 = convertForEndpoint('gpt-04', { messages: [{ role: 'user', content: 'hi' }] }, 'https://api.openai.com/v1');
    expect(gpt04.reasoning).toBeUndefined();
    expect(gpt04.include).toBeUndefined();
    const gpt10 = convertForEndpoint('gpt-10', { messages: [{ role: 'user', content: 'hi' }] }, 'https://api.openai.com/v1');
    expect(gpt10.reasoning).toEqual({ summary: 'auto' });
    expect(gpt10.include).toEqual(['reasoning.encrypted_content']);

    // OPT-4: Tightened isArkHost requires ark.* subdomain.
    expect(detectResponsesDialect('https://foo.volces.com/api/v3')).toBe('generic');
    expect(detectResponsesDialect('https://api.bytepluses.com/api/v3')).toBe('generic');
    expect(detectResponsesDialect('https://ark.cn-beijing.volces.com/api/v3')).toBe('ark');
  });

  it('hardens multi-item reasoning replay, max_total_tokens, empty tool arguments fallback, reasoning: null, and empty stream usage (RT4-A)', () => {
    // P2-1: Prefer non-empty response_reasoning_items over singular response_reasoning_item.
    const r0 = { type: 'reasoning', id: 'rs_0', encrypted_content: 'enc_0', summary: [{ type: 'summary_text', text: 'step 1' }] };
    const r1 = { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc_1', summary: [{ type: 'summary_text', text: 'step 2' }] };
    const replayed = convertForEndpoint('gpt-5.4', {
      messages: [
        { role: 'user', content: 'solve' },
        {
          role: 'assistant',
          content: 'done',
          response_reasoning_item: r0,
          response_reasoning_items: [r0, r1],
        },
        { role: 'user', content: 'next' },
      ],
    }, 'https://api.openai.com/v1');
    const replayedReasoning = (replayed.input as Wire[]).filter(item => item.type === 'reasoning');
    expect(replayedReasoning).toEqual([r0, r1]);

    // P2-2: max_total_tokens maps to max_output_tokens even though sanitizeOpenaiRequestBody strips it.
    const withTotal = convertForEndpoint('gpt-5.4', {
      messages: [{ role: 'user', content: 'hi' }],
      max_total_tokens: 2048,
    }, 'https://api.openai.com/v1');
    expect(withTotal.max_output_tokens).toBe(2048);

    // P2-3: convertResponseToolCall falls back from arguments: "" to input, then '{}'.
    const emptyArgsFallback = wire(normalizeResponsesNonstreamToOpenai({
      id: 'resp_empty_args',
      status: 'completed',
      output: [
        { type: 'function_call', call_id: 'call_obj_in', name: 'search', arguments: '', input: { query: 'laser' } },
        { type: 'function_call', call_id: 'call_str_in', name: 'fetch', arguments: '', input: '{"url":"https://example.com"}' },
        { type: 'function_call', call_id: 'call_none', name: 'ping', arguments: '' },
      ],
    }));
    expect(emptyArgsFallback.choices[0].message.tool_calls[0].function.arguments).toBe('{"query":"laser"}');
    expect(emptyArgsFallback.choices[0].message.tool_calls[1].function.arguments).toBe('{"url":"https://example.com"}');
    expect(emptyArgsFallback.choices[0].message.tool_calls[2].function.arguments).toBe('{}');

    // Low-3: explicit reasoning: null does not emit payload.reasoning = null or block Zhipu/MiniMax thinking disabled fallback.
    const zhipuNullReasoning = convertForEndpoint('glm-5.4', {
      messages: [{ role: 'user', content: 'hi' }],
      reasoning: null,
      thinking: { type: 'disabled' },
    }, 'https://open.bigmodel.cn/api/v1');
    expect(zhipuNullReasoning.reasoning).toEqual({ effort: 'none' });

    const genericNullReasoning = convertForEndpoint('gpt-4.1', {
      messages: [{ role: 'user', content: 'hi' }],
      reasoning: null,
    }, 'https://api.openai.com/v1');
    expect(genericNullReasoning.reasoning).toBeUndefined();

    // Low-3: empty usage: {} in streaming terminal events does not emit a Usage event.
    for (const line of [
      'data: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[],"usage":{}}}',
      'data: {"type":"response.incomplete","response":{"id":"r2","status":"incomplete","output":[],"usage":{}}}',
      'data: {"type":"response.failed","response":{"id":"r3","status":"failed","error":{"message":"err"},"usage":{}}}',
    ]) {
      const adapter = new OpenAIResponsesAdapter();
      const events = adapter.parseStream(line);
      expect(events.some(event => event.type === 'Usage'), line).toBe(false);
    }

    const dsAdapter = new OpenAIResponsesAdapter();
    dsAdapter.buildRequest('https://api.deepseek.com/v1', 'k', 'deepseek-flash', {
      messages: [{ role: 'user', content: 'hi' }],
      safety_check: { level: 'high' },
    });
    const dsEvents = dsAdapter.parseStream(
      'data: {"type":"response.completed","response":{"id":"r4","incomplete_details":{"reason":"content_filter"},"output":[],"usage":{}}}',
    );
    expect(dsEvents.some(event => event.type === 'Usage')).toBe(false);
    expect(dsEvents.some(event => event.type === 'SafetyBlocked')).toBe(true);
  });

  it('PR-15-2: assigns stable distinct slots to parallel tool calls when output_index is omitted', () => {
    const adapter = new OpenAIResponsesAdapter();
    const startA = adapter.parseStream(
      'data: {"type":"response.output_item.added","item":{"type":"function_call","id":"fc_a","call_id":"call_a","name":"search_notes","arguments":""}}',
    );
    const startB = adapter.parseStream(
      'data: {"type":"response.output_item.added","item":{"type":"function_call","id":"fc_b","call_id":"call_b","name":"read_file","arguments":""}}',
    );
    const deltaA1 = adapter.parseStream(
      'data: {"type":"response.function_call_arguments.delta","item_id":"fc_a","delta":"{\\"q\\":"}',
    );
    const deltaB1 = adapter.parseStream(
      'data: {"type":"response.function_call_arguments.delta","item_id":"fc_b","delta":"{\\"path\\":"}',
    );
    const deltaA2 = adapter.parseStream(
      'data: {"type":"response.function_call_arguments.delta","item_id":"fc_a","delta":"\\"calculus\\"}"}',
    );
    const deltaB2 = adapter.parseStream(
      'data: {"type":"response.function_call_arguments.delta","call_id":"call_b","delta":"\\"a.md\\"}"}',
    );
    const doneB = adapter.parseStream(
      'data: {"type":"response.function_call_arguments.done","item_id":"fc_b","arguments":"{\\"path\\":\\"a.md\\"}"}',
    );
    const doneA = adapter.parseStream(
      'data: {"type":"response.output_item.done","item":{"type":"function_call","id":"fc_a","call_id":"call_a","name":"search_notes"}}',
    );

    expect(startA).toEqual([
      { type: 'ToolCall', value: { index: 0, id: 'call_a', type: 'function', function: { name: 'search_notes', arguments: '' } } },
    ]);
    expect(startB).toEqual([
      { type: 'ToolCall', value: { index: 1, id: 'call_b', type: 'function', function: { name: 'read_file', arguments: '' } } },
    ]);
    expect(deltaA1).toEqual([
      { type: 'ToolCall', value: { index: 0, type: 'function', function: { arguments: '{"q":' } } },
    ]);
    expect(deltaB1).toEqual([
      { type: 'ToolCall', value: { index: 1, type: 'function', function: { arguments: '{"path":' } } },
    ]);
    expect(deltaA2).toEqual([
      { type: 'ToolCall', value: { index: 0, type: 'function', function: { arguments: '"calculus"}' } } },
    ]);
    expect(deltaB2).toEqual([
      { type: 'ToolCall', value: { index: 1, type: 'function', function: { arguments: '"a.md"}' } } },
    ]);
    expect(doneB).toEqual([
      { type: 'ToolCall', value: { index: 1, id: 'call_b', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.md"}' } } },
    ]);
    expect(doneA).toEqual([
      { type: 'ToolCall', value: { index: 0, id: 'call_a', type: 'function', function: { name: 'search_notes', arguments: '{"q":"calculus"}' } } },
    ]);
  });
});
