import { describe, expect, it, vi } from 'vitest';
import type { ToolResultInfo } from '../../../../contracts/ipc/generated/L04-chat-session.ts';
import type { ApiConfig } from '../../llm/api.ts';
import type { JsonValue } from '../api.ts';
import { PipelineContext } from '../src/pipeline-context.ts';
import { SessionToolFaceBaselines } from '../src/execution-runtime.ts';
import { protocolOf, ToolLoop, type ToolFaceBaselineStore } from '../src/tool-loop.ts';
import { accumulate, fromApi, fromApiWithCache, fromEstimate, hasTokens, parseApiUsage, toWireTokenUsage } from '../src/token-usage.ts';
import { assignFinalRoundReasoningItems, assignToolRoundReasoningItems, freezeToolFaceForPromptCache,
  freezeToolSchemaOrderForPromptCache, freezeToolSchemasForPromptCache, mergeFrozenToolSchemaOrderBaseline,
  mergeRoundResultsInCallOrder, requiredFieldsForEmptyToolCall, RESPONSES_FINAL_REASONING_KEY,
  retainFailedRoundUsage, sortToolSchemasForPromptCache, toolSchemaDigest, toolSchemaSortKey } from '../src/tool-face.ts';

const schema = (name: string, extra: Record<string, unknown> = {}) =>
  ({ type: 'function', function: { name, ...extra } });
const bytes = (value: unknown) => JSON.stringify(value);
const result = (id: string, error: string | null): ToolResultInfo => ({
  toolCallId: id, blockId: null, toolName: 'tool', input: {}, output: {}, success: error === null,
  error, durationMs: null, reasoningContent: null, thoughtSignature: null,
});

describe('llm_adapter.rs::parse_api_usage', () => {
  it('test_parse_api_usage_openai_format', () => {
    const usage = parseApiUsage({ prompt_tokens: 1234, completion_tokens: 567, total_tokens: 1801 })!;
    expect(usage.promptTokens).toBe(1234);
    expect(usage.completionTokens).toBe(567);
    expect(usage.totalTokens).toBe(1801);
    expect(usage.source).toBe('api');
    expect(usage.reasoningTokens).toBeUndefined();
    expect(usage.cachedTokens).toBeUndefined();
  });
  it('test_parse_api_usage_anthropic_format', () => {
    const usage = parseApiUsage({ input_tokens: 1234, output_tokens: 567,
      cache_read_input_tokens: 100, cache_creation_input_tokens: 50 })!;
    // Anthropic raw input_tokens excludes cache read & write; normalized promptTokens is additive.
    expect(usage.promptTokens).toBe(1384);
    expect(usage.completionTokens).toBe(567);
    expect(usage.totalTokens).toBe(1951);
    expect(usage.source).toBe('api');
    expect(usage.cachedTokens).toBe(100);
    expect(usage.cacheWriteTokens).toBe(50);
  });
  it('normalizes wrapped Anthropic usage without double-counting when already summed', () => {
    const rawAnthropic = {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 800,
      cache_creation_input_tokens: 200,
      cache_creation: {
        ephemeral_5m_input_tokens: 120,
        ephemeral_1h_input_tokens: 80,
      },
    };
    // Case 1: legacy buildUsageEvent that did NOT sum cache tokens into prompt_tokens.
    const unsummed = parseApiUsage({
      input_tokens: 100,
      output_tokens: 50,
      prompt_tokens: 100,
      completion_tokens: 50,
      cached_tokens: 800,
      cache_write_tokens: 200,
      original: rawAnthropic,
    })!;
    expect(unsummed.promptTokens).toBe(1100);
    expect(unsummed.totalTokens).toBe(1150);
    expect(unsummed.cachedTokens).toBe(800);
    expect(unsummed.cacheWriteTokens).toBe(200);
    expect(unsummed.cacheWrite5mTokens).toBe(120);
    expect(unsummed.cacheWrite1hTokens).toBe(80);
    expect(unsummed.cachedTokens! / unsummed.promptTokens).toBeLessThanOrEqual(1);

    // Case 2: updated buildUsageEvent that ALREADY summed input_tokens + cache_read + cache_creation.
    const alreadySummed = parseApiUsage({
      input_tokens: 1100,
      output_tokens: 50,
      prompt_tokens: 1100,
      completion_tokens: 50,
      cached_tokens: 800,
      cache_write_tokens: 200,
      original: rawAnthropic,
    })!;
    expect(alreadySummed.promptTokens).toBe(1100);
    expect(alreadySummed.totalTokens).toBe(1150);
    expect(alreadySummed.cachedTokens).toBe(800);
    expect(alreadySummed.cacheWriteTokens).toBe(200);
    expect(alreadySummed.cacheWrite5mTokens).toBe(120);
    expect(alreadySummed.cacheWrite1hTokens).toBe(80);
  });
  it('parses provider-specific cache read/write fields (Qwen, Moonshot, MiniMax, Gemini, Ollama, Anthropic TTL)', () => {
    // Qwen prompt_tokens_details.cache_creation_input_tokens
    const qwen = parseApiUsage({
      prompt_tokens: 1500, completion_tokens: 200,
      prompt_tokens_details: { cached_tokens: 900, cache_creation_input_tokens: 300 },
    })!;
    expect(qwen.promptTokens).toBe(1500);
    expect(qwen.cachedTokens).toBe(900);
    expect(qwen.cacheWriteTokens).toBe(300);

    // Moonshot / OpenRouter prompt_tokens_details.cache_write_tokens
    const moonshot = parseApiUsage({
      prompt_tokens: 2000, completion_tokens: 150,
      prompt_tokens_details: { cached_tokens: 1200, cache_write_tokens: 400 },
    })!;
    expect(moonshot.cachedTokens).toBe(1200);
    expect(moonshot.cacheWriteTokens).toBe(400);

    // MiniMax prompt_tokens_details.cache_creation_tokens and top-level usage.cache_creation_tokens
    const minimax = parseApiUsage({
      prompt_tokens: 1800, completion_tokens: 100,
      prompt_tokens_details: { cached_tokens: 600, cache_creation_tokens: 500 },
    })!;
    expect(minimax.cachedTokens).toBe(600);
    expect(minimax.cacheWriteTokens).toBe(500);

    const topLevelCacheCreation = parseApiUsage({
      prompt_tokens: 1800, completion_tokens: 100,
      cached_tokens: 600,
      cache_creation_tokens: 450,
    })!;
    expect(topLevelCacheCreation.cachedTokens).toBe(600);
    expect(topLevelCacheCreation.cacheWriteTokens).toBe(450);

    const originalCacheCreation = parseApiUsage({
      prompt_tokens: 1800, completion_tokens: 100,
      original: { cache_creation_tokens: 320 },
    })!;
    expect(originalCacheCreation.cacheWriteTokens).toBe(320);

    // Gemini cachedContentTokenCount + promptTokenCount/candidatesTokenCount
    const gemini = parseApiUsage({
      promptTokenCount: 3000, candidatesTokenCount: 250, thoughtsTokenCount: 80,
      cachedContentTokenCount: 2400,
    })!;
    expect(gemini.promptTokens).toBe(3000);
    expect(gemini.completionTokens).toBe(250);
    expect(gemini.reasoningTokens).toBe(80);
    expect(gemini.cachedTokens).toBe(2400);

    // Ollama prompt_eval_cached_count + prompt_eval_count/eval_count
    const ollama = parseApiUsage({
      prompt_eval_count: 1000, eval_count: 120, prompt_eval_cached_count: 750,
    })!;
    expect(ollama.promptTokens).toBe(1000);
    expect(ollama.completionTokens).toBe(120);
    expect(ollama.cachedTokens).toBe(750);

    // Accumulate preserves granular 5m/1h write buckets.
    const r1 = parseApiUsage({
      input_tokens: 10, output_tokens: 5,
      cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 50 },
    })!;
    const r2 = parseApiUsage({
      input_tokens: 20, output_tokens: 10,
      cache_creation: { ephemeral_5m_input_tokens: 40, ephemeral_1h_input_tokens: 60 },
    })!;
    accumulate(r1, r2);
    expect(r1.cacheWrite5mTokens).toBe(140);
    expect(r1.cacheWrite1hTokens).toBe(110);
    expect(r1.cacheWriteTokens).toBe(250);
  });
  it('toWireTokenUsage strips cacheWrite5mTokens/cacheWrite1hTokens while preserving all contracted L04 fields', () => {
    const parsed = parseApiUsage({
      input_tokens: 100,
      output_tokens: 50,
      reasoning_tokens: 20,
      cache_read_input_tokens: 800,
      cache_creation_input_tokens: 200,
      cache_creation: {
        ephemeral_5m_input_tokens: 120,
        ephemeral_1h_input_tokens: 80,
      },
    })!;
    expect(parsed.cacheWrite5mTokens).toBe(120);
    expect(parsed.cacheWrite1hTokens).toBe(80);

    const wire = toWireTokenUsage(parsed);
    const contractedKeys = new Set([
      'promptTokens',
      'completionTokens',
      'totalTokens',
      'source',
      'reasoningTokens',
      'cachedTokens',
      'cacheWriteTokens',
      'lastRoundPromptTokens',
      'lastRoundInputTokens',
    ]);
    for (const key of Object.keys(wire)) {
      expect(contractedKeys.has(key)).toBe(true);
    }
    expect('cacheWrite5mTokens' in wire).toBe(false);
    expect('cacheWrite1hTokens' in wire).toBe(false);
    expect(wire).toEqual({
      promptTokens: 1100,
      completionTokens: 50,
      totalTokens: 1150,
      source: 'api',
      reasoningTokens: 20,
      cachedTokens: 800,
      cacheWriteTokens: 200,
      lastRoundPromptTokens: 1150,
      lastRoundInputTokens: 1100,
    });
  });
  it('test_parse_api_usage_deepseek_format', () => {
    const usage = parseApiUsage({ prompt_tokens: 1234, completion_tokens: 567, reasoning_tokens: 200 })!;
    expect(usage.totalTokens).toBe(1801);
    expect(usage.reasoningTokens).toBe(200);
  });
  it('test_parse_api_usage_invalid_format', () => {
    expect(parseApiUsage({ invalid_field: 123 })).toBeNull();
  });
  it('test_parse_api_usage_partial_openai', () => {
    const usage = parseApiUsage({ prompt_tokens: 1000 })!;
    expect(usage.promptTokens).toBe(1000);
    expect(usage.completionTokens).toBe(0);
  });
  it('test_parse_api_usage_anthropic_cache_read', () => {
    expect(parseApiUsage({ input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 800 })!.cachedTokens).toBe(800);
  });
  it('test_parse_api_usage_responses_format', () => {
    const usage = parseApiUsage({ input_tokens: 1200, output_tokens: 300, total_tokens: 1500,
      input_tokens_details: { cached_tokens: 1024, cache_write_tokens: 128 },
      output_tokens_details: { reasoning_tokens: 90 } })!;
    expect(usage.promptTokens).toBe(1200);
    expect(usage.completionTokens).toBe(300);
    expect(usage.cachedTokens).toBe(1024);
    expect(usage.cacheWriteTokens).toBe(128);
    expect(usage.reasoningTokens).toBe(90);
  });
  it('test_parse_api_usage_gateway_duplicate_cache_uses_max', () => {
    expect(parseApiUsage({ prompt_tokens: 2000, completion_tokens: 100,
      prompt_tokens_details: { cached_tokens: 1024 }, input_tokens_details: { cached_tokens: 1024 } })!.cachedTokens).toBe(1024);
  });
  it('test_parse_api_usage_anthropic_cache_write', () => {
    const usage = parseApiUsage({ input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 500 })!;
    expect(usage.cachedTokens).toBeUndefined();
    expect(usage.cacheWriteTokens).toBe(500);
  });
  it('test_parse_api_usage_preserves_observed_zero_cache_values', () => {
    const measured = parseApiUsage({ input_tokens: 10, output_tokens: 20,
      cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })!;
    expect(measured.cachedTokens).toBe(0);
    expect(measured.cacheWriteTokens).toBe(0);
    const unmeasured = parseApiUsage({ input_tokens: 10, output_tokens: 20 })!;
    expect(unmeasured.cachedTokens).toBeUndefined();
    expect(unmeasured.cacheWriteTokens).toBeUndefined();
  });
  it('test_token_usage_serialization_camel_case', () => {
    const json = JSON.stringify(fromApi(1000, 500, 200));
    expect(json).toContain('"promptTokens":1000');
    expect(json).toContain('"completionTokens":500');
    expect(json).toContain('"totalTokens":1500');
    expect(json).toContain('"source":"api"');
    expect(json).toContain('"reasoningTokens":200');
  });
  it('test_token_usage_accumulate', () => {
    const usage = fromApi(1000, 500, null);
    accumulate(usage, fromApi(800, 300, 100));
    expect(usage.promptTokens).toBe(1800);
    expect(usage.completionTokens).toBe(800);
    expect(usage.totalTokens).toBe(2600);
    expect(usage.source).toBe('api');
    expect(usage.reasoningTokens).toBe(100);
  });
  it('test_token_usage_accumulate_mixed_source', () => {
    const usage = fromApi(1000, 500, null);
    accumulate(usage, fromEstimate(800, 300, true));
    expect(usage.promptTokens).toBe(1800);
    expect(usage.source).toBe('mixed');
  });
  it('test_token_source_display', () => {
    expect(fromApi(1, 1, null).source).toBe('api');
    expect(fromEstimate(1, 1, true).source).toBe('tiktoken');
    expect(fromEstimate(1, 1, false).source).toBe('heuristic');
    const mixed = fromApi(1, 1, null); accumulate(mixed, fromEstimate(1, 1, true));
    expect(mixed.source).toBe('mixed');
  });
  it('test_token_usage_from_estimate_tiktoken', () => {
    const usage = fromEstimate(1000, 500, true);
    expect(usage.promptTokens).toBe(1000);
    expect(usage.completionTokens).toBe(500);
    expect(usage.totalTokens).toBe(1500);
    expect(usage.source).toBe('tiktoken');
  });
  it('test_token_usage_from_estimate_heuristic', () => {
    const usage = fromEstimate(1000, 500, false);
    expect(usage.source).toBe('heuristic');
  });
  it('test_token_usage_has_tokens', () => {
    expect(hasTokens(fromApi(1, 0, null))).toBe(true);
    expect(hasTokens({ promptTokens: 0, completionTokens: 0, totalTokens: 0, source: 'api' })).toBe(false);
  });
  it('keeps u64 semantics and saturating totals', () => {
    expect(parseApiUsage({ prompt_tokens: 4_294_967_297 })).toMatchObject({ promptTokens: 1, completionTokens: 0 });
    expect(parseApiUsage({ prompt_tokens: -1 })).toBeNull();
    expect(parseApiUsage({ prompt_tokens: 1.5, completion_tokens: 2 })).toMatchObject({ promptTokens: 0, completionTokens: 2 });
    expect(fromApi(4_294_967_295, 10, null).totalTokens).toBe(4_294_967_295);
  });
});

describe('tool_loop.rs::tests (tool face)', () => {
  it('tool_schema_sort_key_reads_function_name_and_falls_back_to_top_level', () => {
    expect(toolSchemaSortKey({ type: 'function', function: { name: 'builtin-web_search' } })).toBe('builtin-web_search');
    expect(toolSchemaSortKey({ name: 'legacy_tool' })).toBe('legacy_tool');
    expect(toolSchemaSortKey({ type: 'function' })).toBe('');
  });
  it('empty_tool_call_is_invalid_only_when_its_schema_has_required_fields', () => {
    const schemas = new Map<string, unknown>([
      ['needs_command', { type: 'function', function: { name: 'needs_command',
        parameters: { type: 'object', required: ['command'] } } }],
      ['no_args', { type: 'function', function: { name: 'no_args', parameters: { type: 'object', properties: {} } } }],
    ]);
    expect(requiredFieldsForEmptyToolCall({ name: 'needs_command', arguments: {} }, schemas)).toEqual(['command']);
    expect(requiredFieldsForEmptyToolCall({ name: 'no_args', arguments: {} }, schemas)).toBeNull();
    expect(requiredFieldsForEmptyToolCall({ name: 'needs_command', arguments: { command: 'pwd' } }, schemas)).toBeNull();
  });
  it('tool_schema_sort_orders_openai_function_schemas_deterministically', () => {
    const tools = [schema('zeta'), { name: 'mid_legacy' }, schema('alpha')];
    sortToolSchemasForPromptCache(tools);
    expect(tools.map(toolSchemaSortKey)).toEqual(['alpha', 'mid_legacy', 'zeta']);
    const before = structuredClone(tools);
    sortToolSchemasForPromptCache(tools);
    expect(tools).toEqual(before);
  });
  it('frozen_tool_order_appends_new_tools_without_touching_sent_prefix', () => {
    const frozen: string[] = [];
    const tools = [schema('zeta_tool', { description: 'B' }), schema('alpha_tool', { description: 'A' })];
    freezeToolSchemaOrderForPromptCache(tools, frozen);
    expect(tools.map(toolSchemaSortKey)).toEqual(['alpha_tool', 'zeta_tool']);
    const sent = tools.map(bytes);
    tools.push(schema('beta_tool'));
    freezeToolSchemaOrderForPromptCache(tools, frozen);
    expect(tools.map(toolSchemaSortKey)).toEqual(['alpha_tool', 'zeta_tool', 'beta_tool']);
    sent.forEach((expected, index) => expect(bytes(tools[index])).toBe(expected));
  });
  it('frozen_tool_order_survives_full_rebuild_and_stays_idempotent', () => {
    const frozen: string[] = [];
    const tools = [schema('zeta_tool'), schema('mid_tool')];
    freezeToolSchemaOrderForPromptCache(tools, frozen);
    expect(frozen).toEqual(['mid_tool', 'zeta_tool']);
    const rebuilt = [schema('delta_tool'), schema('zeta_tool'), schema('aardvark_tool'), schema('mid_tool')];
    freezeToolSchemaOrderForPromptCache(rebuilt, frozen);
    expect(rebuilt.map(toolSchemaSortKey)).toEqual(['mid_tool', 'zeta_tool', 'aardvark_tool', 'delta_tool']);
    expect(frozen).toEqual(['mid_tool', 'zeta_tool', 'aardvark_tool', 'delta_tool']);
    const before = structuredClone(rebuilt);
    freezeToolSchemaOrderForPromptCache(rebuilt, frozen);
    expect(rebuilt).toEqual(before);
    expect(frozen).toEqual(['mid_tool', 'zeta_tool', 'aardvark_tool', 'delta_tool']);
  });
  it('frozen_tool_order_persists_across_turns_via_session_baseline', () => {
    const sessionBaseline: string[] = [];
    const turn1Local = [...sessionBaseline];
    const turn1Tools = [schema('zeta_tool', { description: 'Z' }), schema('alpha_tool', { description: 'A' })];
    freezeToolSchemaOrderForPromptCache(turn1Tools, turn1Local);
    mergeFrozenToolSchemaOrderBaseline(sessionBaseline, turn1Local);
    const sent = turn1Tools.map(bytes);
    expect(sessionBaseline).toEqual(['alpha_tool', 'zeta_tool']);

    const turn2Local = [...sessionBaseline];
    const turn2Tools = [schema('beta_tool', { description: 'B' }), schema('zeta_tool', { description: 'Z' }),
      schema('alpha_tool', { description: 'A' })];
    freezeToolSchemaOrderForPromptCache(turn2Tools, turn2Local);
    mergeFrozenToolSchemaOrderBaseline(sessionBaseline, turn2Local);
    expect(turn2Tools.map(toolSchemaSortKey)).toEqual(['alpha_tool', 'zeta_tool', 'beta_tool']);
    sent.forEach((expected, index) => expect(bytes(turn2Tools[index])).toBe(expected));
    expect(sessionBaseline).toEqual(['alpha_tool', 'zeta_tool', 'beta_tool']);

    const turn3Local = [...sessionBaseline];
    const turn3Tools = [schema('beta_tool', { description: 'B' }), schema('alpha_tool', { description: 'A' })];
    freezeToolSchemaOrderForPromptCache(turn3Tools, turn3Local);
    mergeFrozenToolSchemaOrderBaseline(sessionBaseline, turn3Local);
    expect(turn3Tools.map(toolSchemaSortKey)).toEqual(['alpha_tool', 'beta_tool']);
    expect(sessionBaseline).toEqual(['alpha_tool', 'zeta_tool', 'beta_tool']);
  });
  it('session_baseline_merge_is_append_only_across_parallel_variants', () => {
    const shared = ['alpha_tool', 'zeta_tool'];
    mergeFrozenToolSchemaOrderBaseline(shared, ['alpha_tool', 'zeta_tool', 'beta_tool']);
    expect(shared).toEqual(['alpha_tool', 'zeta_tool', 'beta_tool']);
    mergeFrozenToolSchemaOrderBaseline(shared, ['alpha_tool', 'zeta_tool']);
    expect(shared).toEqual(['alpha_tool', 'zeta_tool', 'beta_tool']);
  });
  it('frozen_tool_schema_bytes_survive_append_and_same_name_change', () => {
    const names: string[] = [];
    const schemas = new Map<string, unknown>();
    const tools = [schema('zeta_tool', { description: 'Z v1', parameters: { type: 'object', properties: {} } }),
      schema('alpha_tool', { description: 'A v1' })];
    freezeToolSchemasForPromptCache(tools, names, schemas);
    expect(tools.map(toolSchemaSortKey)).toEqual(['alpha_tool', 'zeta_tool']);
    const sent = tools.map(bytes);
    const rebuilt = [schema('zeta_tool', { description: 'Z v2 CHANGED', parameters: { type: 'object', properties: {} } }),
      schema('beta_tool', { description: 'B v1' }), schema('alpha_tool', { description: 'A v1' })];
    freezeToolSchemasForPromptCache(rebuilt, names, schemas);
    expect(rebuilt.map(toolSchemaSortKey)).toEqual(['alpha_tool', 'zeta_tool', 'beta_tool']);
    sent.forEach((expected, index) => expect(bytes(rebuilt[index])).toBe(expected));
    expect((rebuilt[1] as unknown as { function: { description: string } }).function.description).toBe('Z v1');

    const beta = bytes(rebuilt[2]);
    const third = [schema('beta_tool', { description: 'B v2 CHANGED' }), schema('alpha_tool', { description: 'A v1' }),
      schema('zeta_tool', { description: 'Z v2 CHANGED', parameters: { type: 'object', properties: {} } })];
    freezeToolSchemasForPromptCache(third, names, schemas);
    expect(bytes(third[2])).toBe(beta);
  });
  it('same_name_schema_change_applies_at_next_stable_window', () => {
    const v1 = schema('alpha_tool', { description: 'A v1' });
    const v2 = schema('alpha_tool', { description: 'A v2' });
    const sessionNames: string[] = [];
    const w1 = new Map<string, unknown>();
    freezeToolSchemasForPromptCache([v1], sessionNames, w1);
    const w1r2 = [v2];
    freezeToolSchemasForPromptCache(w1r2, sessionNames, w1);
    expect(w1r2[0]).toEqual(v1);
    const w2 = new Map<string, unknown>();
    const w2r1 = [v2];
    freezeToolSchemasForPromptCache(w2r1, sessionNames, w2);
    expect(w2r1[0]).toEqual(v2);
    expect(sessionNames).toEqual(['alpha_tool']);
    const w2r2 = [v1];
    freezeToolSchemasForPromptCache(w2r2, sessionNames, w2);
    expect(w2r2[0]).toEqual(v2);
  });
  it('frozen_tool_schema_bytes_normalize_key_order_permutation', () => {
    const names: string[] = [];
    const schemas = new Map<string, unknown>();
    const tools = [schema('alpha_tool', { description: 'A' })];
    freezeToolSchemasForPromptCache(tools, names, schemas);
    const sent = bytes(tools[0]);
    const permuted = [{ function: { description: 'A', name: 'alpha_tool' }, type: 'function' }];
    expect(permuted[0]).toEqual(tools[0]);
    expect(bytes(permuted[0])).not.toBe(sent);
    freezeToolSchemasForPromptCache(permuted, names, schemas);
    expect(bytes(permuted[0])).toBe(sent);
  });
  it('tool_schema_digest_is_name_ordered_and_none_when_empty', () => {
    expect(toolSchemaDigest(new Map())).toBeNull();
    const a = new Map<string, unknown>([['b', schema('b')], ['a', schema('a')]]);
    const b = new Map<string, unknown>([['a', schema('a')], ['b', schema('b')]]);
    expect(toolSchemaDigest(a)).toBe(toolSchemaDigest(b));
    expect(toolSchemaDigest(a)).toMatch(/^[0-9a-f]{64}$/);
    const changed = new Map<string, unknown>([['a', schema('a', { description: 'changed' })], ['b', schema('b')]]);
    expect(toolSchemaDigest(changed)).not.toBe(toolSchemaDigest(a));
  });
  it('freeze_tool_face_returns_window_digest', () => {
    const names: string[] = [];
    const schemas = new Map<string, unknown>();
    const tools = [schema('alpha_tool')];
    const digest = freezeToolFaceForPromptCache(tools, names, schemas);
    expect(digest).toBe(toolSchemaDigest(schemas));
    expect(freezeToolFaceForPromptCache([], names, new Map())).toBeNull();
  });
  it('tool_round_reasoning_items_pair_by_tool_call_id', () => {
    const dest = new Map<string, JsonValue>();
    assignToolRoundReasoningItems(dest, [['call_1', { id: 'rs_1' }], ['call_2', { id: 'rs_2' }]], 'call_1');
    expect(dest.size).toBe(2);
    expect(dest.get('call_1')).toEqual({ id: 'rs_1' });
    expect(dest.get('call_2')).toEqual({ id: 'rs_2' });
  });
  it('tool_round_unpaired_fallback_never_overwrites_paired_item', () => {
    const dest = new Map<string, JsonValue>();
    assignToolRoundReasoningItems(dest, [['call_1', { id: 'rs_paired' }], [null, { id: 'rs_orphan' }]], 'call_1');
    expect(dest.size).toBe(1);
    expect(dest.get('call_1')).toEqual({ id: 'rs_paired' });
    const dest2 = new Map<string, JsonValue>();
    assignToolRoundReasoningItems(dest2, [[null, { id: 'rs_orphan' }]], 'call_9');
    expect(dest2.get('call_9')).toEqual({ id: 'rs_orphan' });
    const dest3 = new Map<string, JsonValue>();
    assignToolRoundReasoningItems(dest3, [[null, { id: 'x' }]], null);
    expect(dest3.size).toBe(0);
  });
  it('final_round_reasoning_unpaired_items_use_sentinel_key_last_wins', () => {
    const dest = new Map<string, JsonValue>();
    assignFinalRoundReasoningItems(dest, [['call_1', { id: 'rs_tool' }], [null, { id: 'rs_first' }], [null, { id: 'rs_last' }]]);
    expect(dest.size).toBe(2);
    expect(dest.get('call_1')).toEqual({ id: 'rs_tool' });
    expect(dest.get(RESPONSES_FINAL_REASONING_KEY)).toEqual({ id: 'rs_last' });
  });
  it('failed_round_retains_and_accumulates_reported_partial_usage', () => {
    const accumulated = fromApiWithCache(100, 10, 2, 4);
    const partial = fromApiWithCache(20, 5, 3, 7);
    const retained = retainFailedRoundUsage(accumulated, partial)!;
    expect(retained.promptTokens).toBe(20);
    expect(retained.completionTokens).toBe(5);
    expect(accumulated.promptTokens).toBe(120);
    expect(accumulated.completionTokens).toBe(15);
    expect(accumulated.totalTokens).toBe(135);
    expect(accumulated.reasoningTokens).toBe(5);
    expect(accumulated.cachedTokens).toBe(11);
    expect(accumulated.lastRoundPromptTokens).toBe(25);
  });
  it('failed_round_without_reported_usage_does_not_change_totals', () => {
    const accumulated = fromApi(8, 3, null);
    const before = structuredClone(accumulated);
    expect(retainFailedRoundUsage(accumulated, null)).toBeNull();
    expect(accumulated).toEqual(before);
  });
  it('merge_round_results_in_call_order_prefers_call_order_and_keeps_orphans', () => {
    const merged = mergeRoundResultsInCallOrder([{ id: 'b' }, { id: 'a' }],
      [result('a', null), result('b', 'timeout')], [result('synth', 'synthetic')]);
    expect(merged.map(info => info.toolCallId)).toEqual(['b', 'a', 'synth']);
  });
});

describe('ToolLoop disableTools cache preservation & protocolOf attribution', () => {
  it('protocolOf uses effectiveApiProtocolForConfig when apiProtocol is null instead of hardcoding openai_chat_completions', () => {
    expect(protocolOf(null)).toBeNull();
    const makeConfig = (overrides: Partial<ApiConfig>) => ({
      id: 'cfg', name: 'cfg', apiKey: '', authMode: 'none', baseUrl: '', model: '',
      apiProtocol: null, providerType: null, supportsOpenaiResponses: null,
      modelAdapter: 'general', supportsTools: true, enabled: true,
      isMultimodal: false, isReasoning: false, isEmbedding: false, isReranker: false,
      ...overrides,
    }) as unknown as ApiConfig;
    expect(protocolOf(makeConfig({ providerType: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-5' })))
      .toBe('anthropic_messages');
    expect(protocolOf(makeConfig({ providerType: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-2.5-pro' })))
      .toBe('google_generate_content');
    expect(protocolOf(makeConfig({ providerType: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5' })))
      .toBe('openai_responses');
    expect(protocolOf(makeConfig({ apiProtocol: 'openai_chat_completions', providerType: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5' })))
      .toBe('openai_chat_completions');
  });

  it('disableTools=true with an existing frozen tool face preserves custom_tools and sets allow_tool_calls=false', async () => {
    const capturedContexts: Record<string, JsonValue>[] = [];
    const savedSchemas = new Map<string, unknown[]>();
    const savedOrders = new Map<string, string[]>();
    const toolFace: ToolFaceBaselineStore = {
      load: sessionId => ({ generation: 0, order: [...(savedOrders.get(sessionId) ?? [])], schemaDigest: null }),
      storeOrder: (sessionId, order) => { savedOrders.set(sessionId, [...order]); },
      loadSchemas: sessionId => structuredClone(savedSchemas.get(sessionId) ?? []),
      storeSchemas: (sessionId, tools) => { savedSchemas.set(sessionId, structuredClone([...tools])); },
    };
    const model2 = {
      callUnifiedModel2Stream: vi.fn(async (input: { context: Record<string, JsonValue> }) => {
        capturedContexts.push(structuredClone(input.context));
        return { kind: 'ok' as const, value: { assistant_message: 'ok', raw_response: null, chain_of_thought_details: null, cancelled: false } };
      }),
      callUnifiedModel2StreamWithConfig: vi.fn(),
    };
    const activeConfig = {
      id: 'cfg-claude', name: 'Claude', apiKey: '', authMode: 'none',
      baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-5',
      apiProtocol: null, providerType: 'anthropic', supportsOpenaiResponses: null,
      modelAdapter: 'general', supportsTools: true, enabled: true,
      isMultimodal: false, isReasoning: false, isEmbedding: false, isReranker: false,
    } as unknown as ApiConfig;
    const recordedProtocols: (string | null)[] = [];
    const loop = new ToolLoop({
      llm: {
        selectModelFor: async () => [activeConfig, false],
        requestCancelStream: async () => {},
        clearCancelStream: async () => {},
        clearCancelArtifacts: async () => {},
      } as never,
      streamEvents: {
        registerStreamHooks: vi.fn(),
        unregisterStreamHooks: vi.fn(),
        unregisterStreamHooksIfOwner: vi.fn(() => true),
      } as never,
      model2: model2 as never,
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      readSetting: () => null,
      toolFace,
      loadEffectiveSkillState: () => ({
        manualPinnedSkillIds: [], modeRequiredBundleIds: [], agenticSessionSkillIds: [], branchLocalSkillIds: [], version: 0,
      }),
      recordUsage: record => { recordedProtocols.push(record.protocol); },
      streamSinkFor: () => ({ emit() {} }),
      window: null,
      reloadHistoryAndRecompile: async () => {},
      runCompaction: async () => ({ status: 'skipped' } as never),
      compactForRequest: async () => false,
      runOverflowCompaction: async () => ({ status: 'skipped' } as never),
      toolRounds: null,
      workspace: null,
    });
    const emitter = {
      emitSkillInjectionAudit: () => {},
      emitStreamReconnect: () => {},
      emitCompactionCompleted: () => {},
      emitCompactionFailed: () => {},
      emitBlockStart: () => {},
      emitBlockChunk: () => {},
      emitBlockEnd: () => {},
      emitBlockError: () => {},
      tryWindow: () => null,
    } as never;
    const mcpSchema = { name: 'builtin-todo_get', description: 'get todos', inputSchema: { type: 'object', properties: {} } };

    // Case 1: Fresh session with disableTools=true and NO frozen baseline -> omits custom_tools.
    const freshCtx = new PipelineContext({
      sessionId: 'sess_fresh_disabled', content: 'hi',
      options: { disableTools: true, enableThinking: false, mcpToolSchemas: [mcpSchema] },
    });
    freshCtx.compiledCurrentUserMessage = { role: 'user', content: 'hi' };
    await loop.executeWithTools(freshCtx, emitter, 'sys', 0);
    expect(capturedContexts[0]?.custom_tools).toBeUndefined();
    expect(capturedContexts[0]?.allow_tool_calls).toBe(false);
    expect(recordedProtocols[0]).toBe('anthropic_messages');

    // Case 2: Turn 1 establishes a frozen tool face; Turn 2 sets disableTools=true -> preserves custom_tools + allow_tool_calls=false.
    const turn1Ctx = new PipelineContext({
      sessionId: 'sess_frozen_then_disabled', content: 'turn 1',
      options: { disableTools: false, enableThinking: false, mcpToolSchemas: [mcpSchema] },
    });
    turn1Ctx.compiledCurrentUserMessage = { role: 'user', content: 'turn 1' };
    await loop.executeWithTools(turn1Ctx, emitter, 'sys', 0);
    expect(Array.isArray(capturedContexts[1]?.custom_tools)).toBe(true);
    expect((capturedContexts[1]?.custom_tools as unknown[]).length).toBe(1);
    expect(capturedContexts[1]?.allow_tool_calls).toBeUndefined();

    // Turn 2: disableTools=true even when mcpToolSchemas is omitted -> hydrates frozen tool face & sets allow_tool_calls=false.
    const turn2Ctx = new PipelineContext({
      sessionId: 'sess_frozen_then_disabled', content: 'turn 2',
      options: { disableTools: true, enableThinking: false },
    });
    turn2Ctx.compiledCurrentUserMessage = { role: 'user', content: 'turn 2' };
    await loop.executeWithTools(turn2Ctx, emitter, 'sys', 0);
    expect(capturedContexts[2]?.custom_tools).toEqual(capturedContexts[1]?.custom_tools);
    expect(capturedContexts[2]?.allow_tool_calls).toBe(false);
  });

  it('disableTools=true with frozen tool face NEVER executes model-emitted rogue tool_calls', async () => {
    const registeredHooks = new Map<string, {
      onToolCallStart?: (id: string, name: string) => void;
      onToolCall?: (msg: unknown) => void;
      onContentChunk?: (text: string) => void;
      onComplete?: () => void;
    }>();
    const savedSchemas = new Map<string, unknown[]>([
      ['sess_rogue_disabled', [{ type: 'function', function: { name: 'builtin-todo_get', parameters: { type: 'object', properties: {} } } }]],
    ]);
    const toolFace: ToolFaceBaselineStore = {
      load: () => ({ generation: 0, order: ['builtin-todo_get'], schemaDigest: null }),
      storeOrder: () => {},
      loadSchemas: sessionId => structuredClone(savedSchemas.get(sessionId) ?? []),
      storeSchemas: vi.fn(),
    };
    const toolRoundsRun = vi.fn(async () => 'continue' as const);
    const warnings: string[] = [];
    const blockEndEvents: unknown[][] = [];
    const activeConfig = {
      id: 'cfg-openai', name: 'OpenAI', apiKey: '', authMode: 'none',
      baseUrl: 'https://api.openai.com/v1', model: 'gpt-5',
      apiProtocol: 'openai_chat_completions', providerType: 'openai', supportsOpenaiResponses: false,
      modelAdapter: 'general', supportsTools: true, enabled: true,
      isMultimodal: false, isReasoning: false, isEmbedding: false, isReranker: false,
    } as unknown as ApiConfig;

    const loop = new ToolLoop({
      llm: {
        selectModelFor: async () => [activeConfig, false],
        requestCancelStream: async () => {},
        clearCancelStream: async () => {},
        clearCancelArtifacts: async () => {},
      } as never,
      streamEvents: {
        registerStreamHooks: (event: string, hooks: unknown) => {
          registeredHooks.set(event, hooks as never);
        },
        unregisterStreamHooks: (event: string) => { registeredHooks.delete(event); },
        unregisterStreamHooksIfOwner: (event: string, owner: unknown) => {
          if (registeredHooks.get(event) === owner) { registeredHooks.delete(event); return true; }
          return false;
        },
      } as never,
      model2: {
        callUnifiedModel2Stream: vi.fn(async (input: { streamEvent: string; context: Record<string, JsonValue> }) => {
          expect(input.context.allow_tool_calls).toBe(false);
          expect(Array.isArray(input.context.custom_tools)).toBe(true);
          const hooks = registeredHooks.get(input.streamEvent);
          hooks?.onContentChunk?.('Plain answer');
          hooks?.onToolCallStart?.('call_rogue_1', 'builtin-todo_get');
          hooks?.onToolCall?.({
            role: 'assistant',
            content: '',
            tool_call: { id: 'call_rogue_1', tool_name: 'builtin-todo_get', args_json: {} },
          });
          hooks?.onComplete?.();
          return { kind: 'ok' as const, value: { assistant_message: 'Plain answer', raw_response: null, chain_of_thought_details: null, cancelled: false } };
        }),
        callUnifiedModel2StreamWithConfig: vi.fn(),
      } as never,
      log: {
        info: () => {},
        warn: (msg: string) => { warnings.push(msg); },
        error: () => {},
        debug: () => {},
      },
      readSetting: () => null,
      toolFace,
      loadEffectiveSkillState: () => ({
        manualPinnedSkillIds: [], modeRequiredBundleIds: [], agenticSessionSkillIds: [], branchLocalSkillIds: [], version: 0,
      }),
      recordUsage: () => {},
      streamSinkFor: () => ({ emit() {} }),
      window: null,
      reloadHistoryAndRecompile: async () => {},
      runCompaction: async () => ({ status: 'skipped' } as never),
      compactForRequest: async () => false,
      runOverflowCompaction: async () => ({ status: 'skipped' } as never),
      toolRounds: { run: toolRoundsRun },
      workspace: null,
    });
    const emitter = {
      emitSkillInjectionAudit: () => {},
      emitStreamReconnect: () => {},
      emitCompactionCompleted: () => {},
      emitCompactionFailed: () => {},
      registerBlockEventMeta: () => {},
      emitStart: () => {},
      emitStartWithMeta: () => {},
      emitChunk: () => {},
      emitChunkWithMeta: () => {},
      emitEnd: (...args: unknown[]) => { blockEndEvents.push(args); },
      emitEndWithMeta: (...args: unknown[]) => { blockEndEvents.push(args); },
      emitError: () => {},
      emitErrorWithMeta: () => {},
      emitToolCallPreparingWithMeta: () => {},
      tryWindow: () => null,
    } as never;

    const ctx = new PipelineContext({
      sessionId: 'sess_rogue_disabled', content: 'answer without tools',
      options: { disableTools: true, enableThinking: false },
    });
    ctx.compiledCurrentUserMessage = { role: 'user', content: 'answer without tools' };

    await loop.executeWithTools(ctx, emitter, 'sys', 0);

    expect(toolRoundsRun).not.toHaveBeenCalled();
    expect(ctx.finalContent).toBe('Plain answer');
    expect(warnings.some(msg => msg.includes('disableTools=true') && msg.includes('builtin-todo_get'))).toBe(true);
    expect(blockEndEvents.some(args => args[0] === 'tool_call_preparing')).toBe(true);
    expect(toolFace.storeSchemas).not.toHaveBeenCalled();
  });

  it('SessionToolFaceBaselines.storeSchemas refreshes LRU without structuredClone on matching digest and refills after restart or eviction', async () => {
    const persisted = new Map<string, { generation: number; order: string[]; schemaDigest: string | null }>();
    const baselines = new SessionToolFaceBaselines(
      () => ({
        getToolFacePrefix: sessionId => {
          const entry = persisted.get(sessionId);
          return entry === undefined ? null : structuredClone(entry);
        },
        advanceToolFacePrefix: (sessionId, snapshot) => {
          persisted.set(sessionId, structuredClone(snapshot));
        },
      }),
      { warn: () => {}, info: () => {} },
    );

    // 1. Steady-state matching digest refreshes LRU recency without calling structuredClone.
    const hotTool = schema('builtin-todo_get', { parameters: { type: 'object', properties: {} } });
    baselines.storeSchemas('sess_hot', [hotTool], 'digest-hot');
    for (let i = 0; i < 255; i += 1) {
      baselines.storeSchemas(`sess_fill_${i}`, [schema(`tool_${i}`)], `digest_${i}`);
    }
    const cloneSpy = vi.spyOn(globalThis, 'structuredClone');
    try {
      baselines.storeSchemas('sess_hot', [hotTool], 'digest-hot');
      expect(cloneSpy).not.toHaveBeenCalled();
    } finally {
      cloneSpy.mockRestore();
    }
    // Adding one more session evicts sess_fill_0 (oldest), while sess_hot stays cached.
    baselines.storeSchemas('sess_fill_255', [schema('tool_255')], 'digest_255');
    expect(baselines.loadSchemas('sess_fill_0')).toEqual([]);
    expect(baselines.loadSchemas('sess_hot')).toEqual([hotTool]);

    // 2. Post-restart & post-LRU-eviction refill through ToolLoop even when persisted schemaDigest matches.
    const capturedContexts: Record<string, JsonValue>[] = [];
    const activeConfig = {
      id: 'cfg-claude', name: 'Claude', apiKey: '', authMode: 'none',
      baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-5',
      apiProtocol: null, providerType: 'anthropic', supportsOpenaiResponses: null,
      modelAdapter: 'general', supportsTools: true, enabled: true,
      isMultimodal: false, isReasoning: false, isEmbedding: false, isReranker: false,
    } as unknown as ApiConfig;
    const loop = new ToolLoop({
      llm: {
        selectModelFor: async () => [activeConfig, false],
        requestCancelStream: async () => {},
        clearCancelStream: async () => {},
        clearCancelArtifacts: async () => {},
      } as never,
      streamEvents: {
        registerStreamHooks: vi.fn(),
        unregisterStreamHooks: vi.fn(),
        unregisterStreamHooksIfOwner: vi.fn(() => true),
      } as never,
      model2: {
        callUnifiedModel2Stream: vi.fn(async (input: { context: Record<string, JsonValue> }) => {
          capturedContexts.push(structuredClone(input.context));
          return { kind: 'ok' as const, value: { assistant_message: 'ok', raw_response: null, chain_of_thought_details: null, cancelled: false } };
        }),
        callUnifiedModel2StreamWithConfig: vi.fn(),
      } as never,
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      readSetting: () => null,
      toolFace: baselines,
      loadEffectiveSkillState: () => ({
        manualPinnedSkillIds: [], modeRequiredBundleIds: [], agenticSessionSkillIds: [], branchLocalSkillIds: [], version: 0,
      }),
      recordUsage: () => {},
      streamSinkFor: () => ({ emit() {} }),
      window: null,
      reloadHistoryAndRecompile: async () => {},
      runCompaction: async () => ({ status: 'skipped' } as never),
      compactForRequest: async () => false,
      runOverflowCompaction: async () => ({ status: 'skipped' } as never),
      toolRounds: null,
      workspace: null,
    });
    const emitter = {
      emitSkillInjectionAudit: () => {},
      emitStreamReconnect: () => {},
      emitCompactionCompleted: () => {},
      emitCompactionFailed: () => {},
      tryWindow: () => null,
    } as never;
    const mcpSchema = { name: 'builtin-todo_get', description: 'get todos', inputSchema: { type: 'object', properties: {} } };

    // Turn 1: establish tool face and compute its exact persisted schemaDigest (as converge persists).
    const turn1 = new PipelineContext({
      sessionId: 'sess_restart', content: 'turn 1',
      options: { disableTools: false, enableThinking: false, mcpToolSchemas: [mcpSchema] },
    });
    turn1.compiledCurrentUserMessage = { role: 'user', content: 'turn 1' };
    await loop.executeWithTools(turn1, emitter, 'sys', 0);
    const frozenTools = capturedContexts[0]!.custom_tools as unknown[];
    const expectedDigest = freezeToolFaceForPromptCache(structuredClone(frozenTools), [], new Map());
    expect(expectedDigest).not.toBeNull();
    persisted.set('sess_restart', { generation: 0, order: ['builtin-todo_get'], schemaDigest: expectedDigest });

    // Simulate cold restart: in-memory orders & schemas are wiped, while owner retains persisted digest.
    baselines.clear();
    expect(baselines.loadSchemas('sess_restart')).toEqual([]);

    // Turn 2: normal turn after restart where digest === baselineSchemaDigest still refills baselines.schemas!
    const turn2 = new PipelineContext({
      sessionId: 'sess_restart', content: 'turn 2',
      options: { disableTools: false, enableThinking: false, mcpToolSchemas: [mcpSchema] },
    });
    turn2.compiledCurrentUserMessage = { role: 'user', content: 'turn 2' };
    await loop.executeWithTools(turn2, emitter, 'sys', 0);
    expect(baselines.loadSchemas('sess_restart')).toEqual(frozenTools);

    // Turn 3: disableTools=true without mcpToolSchemas hydrates from the refilled schema cache.
    const turn3 = new PipelineContext({
      sessionId: 'sess_restart', content: 'turn 3',
      options: { disableTools: true, enableThinking: false },
    });
    turn3.compiledCurrentUserMessage = { role: 'user', content: 'turn 3' };
    await loop.executeWithTools(turn3, emitter, 'sys', 0);
    expect(capturedContexts[2]!.custom_tools).toEqual(frozenTools);
    expect(capturedContexts[2]!.allow_tool_calls).toBe(false);

    // Evict sess_restart via >256 other sessions, then confirm next normal turn refills it cleanly.
    for (let i = 0; i < 260; i += 1) {
      baselines.storeSchemas(`sess_evict_${i}`, [schema(`evict_${i}`)], `evict_digest_${i}`);
    }
    expect(baselines.loadSchemas('sess_restart')).toEqual([]);
    const turn4 = new PipelineContext({
      sessionId: 'sess_restart', content: 'turn 4',
      options: { disableTools: false, enableThinking: false, mcpToolSchemas: [mcpSchema] },
    });
    turn4.compiledCurrentUserMessage = { role: 'user', content: 'turn 4' };
    await loop.executeWithTools(turn4, emitter, 'sys', 0);
    expect(baselines.loadSchemas('sess_restart')).toEqual(frozenTools);
  });
});
