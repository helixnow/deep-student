import { describe, expect, it } from 'vitest';
import { createTestHost } from './host.ts';
import plugin from '../index.ts';
import type { LlmStreamHooks } from '../api.ts';
import { OpenAIResponsesAdapter } from '../../llm-providers/api.ts';
import { driveParser, parserForAdapterId } from './streaming-harness-support.ts';

describe('model2 stream event production service', () => {
  it('applies the final Responses snapshot once without starting the call again', async () => {
    const host = await createTestHost({ plugins: [plugin], provide: { settings: {}, secrets: {} } });
    try {
      const service = host.ctx.llmStreamEvents;
      const starts: string[] = [];
      const calls: unknown[] = [];
      service.registerStreamHooks('response', {
        onToolCallStart: id => starts.push(id),
        onToolCall: message => calls.push(message.tool_call),
      });
      const collector = service.create({ streamEvent: 'response', requestId: 'r', sink: { emit() {} },
        requireTerminalSuccess: true, isCodex: false });
      const item = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'search', arguments: '' };
      const stream = [
        { type: 'response.output_item.added', output_index: 0, item },
        { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: '{"q":' },
        { type: 'response.output_item.done', output_index: 0, item: { ...item, arguments: '{"q":"full"}' } },
        { type: 'response.completed', response: { status: 'completed', output: [] } },
      ].map(event => `data: ${JSON.stringify(event)}`).join('\n\n');
      collector.dispatch(driveParser(new OpenAIResponsesAdapter(), stream));
      collector.complete(false, false);
      expect(calls).toEqual([{ id: 'call_1', tool_name: 'search', args_json: { q: 'full' } }]);
      expect(starts).toEqual(['call_1']);
    } finally { await host.dispose(); }
  });

  it.each([true, false])('reassembles parallel chat argument deltas with repeated ids (indexed = %s)', async indexed => {
    const host = await createTestHost({ plugins: [plugin], provide: { settings: {}, secrets: {} } });
    try {
      const service = host.ctx.llmStreamEvents;
      const starts: string[] = [];
      const deltas: [string, string][] = [];
      const calls: unknown[] = [];
      service.registerStreamHooks('parallel', {
        onToolCallStart: id => starts.push(id),
        onToolCallArgsDelta: (id, delta) => deltas.push([id, delta]),
        onToolCall: message => calls.push(message.tool_call),
      });
      const collector = service.create({ streamEvent: 'parallel', requestId: 'r', sink: { emit() {} },
        requireTerminalSuccess: true, isCodex: false });
      const data = (parts: { index: number; id?: string; function: { name?: string; arguments: string } }[]) => {
        const tool_calls = indexed ? parts : parts.map(({ index: _index, ...part }) => part);
        return `data: ${JSON.stringify({ choices: [{ delta: { tool_calls } }] })}`;
      };
      const stream = [
        data([{ index: 0, id: 'a', function: { name: 'search', arguments: '{"q":"' } },
          { index: 1, id: 'b', function: { name: 'lookup', arguments: '{"id":' } }]),
        'data: {"choices":[{"delta":{"tool_calls":[{"index":"invalid","id":"a","function":{"arguments":"ignored"}}]}}]}',
        data([{ index: 1, id: 'b', function: { arguments: '42}' } }]),
        data([{ index: 0, id: 'a', function: { arguments: 'alpha' } }]),
        data([{ index: 0, function: { arguments: '"}' } }]),
        'data: [DONE]',
      ].join('\n\n');
      collector.dispatch(driveParser(parserForAdapterId('general'), stream));
      collector.complete(false, false);
      expect(calls).toEqual([
        { id: 'a', tool_name: 'search', args_json: { q: 'alpha' } },
        { id: 'b', tool_name: 'lookup', args_json: { id: 42 } },
      ]);
      expect(starts).toEqual(['a', 'b']);
      expect(deltas).toEqual([['b', '42}'], ['a', 'alpha'], ['a', '"}']]);
    } finally { await host.dispose(); }
  });

  it('uses replacement hooks for actual deltas and preserves tool starts, argument deltas and completion parsing', async () => {
    const host = await createTestHost({ plugins: [plugin], provide: { settings: {}, secrets: {} } });
    try {
      const received: unknown[] = [];
      const old: LlmStreamHooks = { onContentChunk: text => received.push(['old', text]) };
      const replacement: LlmStreamHooks = { onContentChunk: text => received.push(['new', text]),
        onToolCallStart: (id, name) => received.push(['start', id, name]),
        onToolCallArgsDelta: (id, delta) => received.push(['args', id, delta]) };
      const service = host.ctx.llmStreamEvents;
      service.registerStreamHooks('s', old);
      const collector = service.create({ streamEvent: 's', requestId: 'r', sink: { emit: (name, payload) => received.push([name, payload]) }, requireTerminalSuccess: false, isCodex: false });
      collector.dispatch([{ type: 'ContentChunk', value: 'one' }]);
      service.registerStreamHooks('s', replacement);
      expect(service.unregisterStreamHooksIfOwner('s', old)).toBe(false);
      collector.dispatch([{ type: 'ContentChunk', value: 'two' },
        { type: 'ToolCall', value: { index: 0, id: 'call', function: { name: 'lookup', arguments: '' } } },
        { type: 'ToolCall', value: { index: 0, function: { arguments: '  ' } } }, { type: 'Done' }]);
      expect(received).toEqual([['old', 'one'], ['new', 'two'], ['start', 'call', 'lookup'], ['args', 'call', '  ']]);
      expect(collector.snapshot()).toMatchObject({ content: 'onetwo', terminalSuccess: true,
        toolCalls: [{ id: 'call', tool_name: 'lookup', args_json: {} }] });
      expect(service.unregisterStreamHooksIfOwner('s', replacement)).toBe(true);
    } finally { await host.dispose(); }
  });

  it('keeps malformed authoring arguments as truncation markers and emits legacy usage/search/safety events', async () => {
    const host = await createTestHost({ plugins: [plugin], provide: { settings: {}, secrets: {} } });
    try {
      const events: unknown[] = [];
      const collector = host.ctx.llmStreamEvents.create({ streamEvent: 'events', requestId: 'r', sink: { emit: (name, value) => events.push([name, value]) }, requireTerminalSuccess: true, isCodex: false });
      collector.dispatch([{ type: 'ReasoningChunk', value: 'think' }, { type: 'ContentChunk', value: 'text' },
        { type: 'ToolCall', value: { index: 3, function: { name: 'qbank_batch_import', arguments: '{"questions":[' } } },
        { type: 'ToolCall', value: { index: 4, function: { name: 'lookup', arguments: '{"q":"complete"' } } },
        { type: 'Usage', value: { prompt_tokens: 10 } },
        { type: 'WebSearchCall', value: { stage: 'completed', sources: [] } },
        { type: 'SafetyBlocked', value: { type: 'provider_error', message: 'quota' } }]);
      collector.finishPending();
      expect(collector.snapshot()).toMatchObject({ ended: true, usage: { prompt_tokens: 10 },
        toolCalls: [{ id: 'stream_call_3', tool_name: 'qbank_batch_import', args_json: { _truncation_error: true } },
          { id: 'stream_call_4', tool_name: 'lookup', args_json: { q: 'complete' } }] });
      expect(events).toContainEqual(['events_reasoning', { content: 'think', is_complete: false, chunk_id: 'r_reasoning_chunk_0' }]);
      expect(events).toContainEqual(['events', { content: 'text', is_complete: false, chunk_id: 'r_chunk_1' }]);
      expect(events).toContainEqual(['events_web_search', { sources: [], stage: 'completed', tool_name: 'web_search' }]);
      expect(events).toContainEqual(['events_error', { type: 'provider_error', message: 'LLM provider reported a stream failure', details: { type: 'provider_error', message: 'quota' } }]);
    } finally { await host.dispose(); }
  });

  it('PR-15-2: infers tool slots when OpenAI Chat tool_call deltas omit index and preserves parallel calls', async () => {
    const host = await createTestHost({ plugins: [plugin], provide: { settings: {}, secrets: {} } });
    try {
      const collector = host.ctx.llmStreamEvents.create({
        streamEvent: 'no_index',
        requestId: 'r',
        sink: { emit: () => undefined },
        requireTerminalSuccess: false,
        isCodex: false,
      });
      collector.dispatch([
        { type: 'ToolCall', value: { id: 'call_first', type: 'function', function: { name: 'search', arguments: '{"q":' } } },
        { type: 'ToolCall', value: { type: 'function', function: { arguments: '"alpha"}' } } },
        { type: 'ToolCall', value: { id: 'call_second', type: 'function', function: { name: 'lookup', arguments: '{"id":' } } },
        { type: 'ToolCall', value: { id: 'call_second', type: 'function', function: { arguments: '42}' } } },
        { type: 'Done' },
      ]);
      expect(collector.snapshot().toolCalls).toEqual([
        { id: 'call_first', tool_name: 'search', args_json: { q: 'alpha' } },
        { id: 'call_second', tool_name: 'lookup', args_json: { id: 42 } },
      ]);
    } finally { await host.dispose(); }
  });

  it('PR-15-2: raw truncated Anthropic authoring tool JSON triggers _truncation_error instead of executing {}', async () => {
    const host = await createTestHost({ plugins: [plugin], provide: { settings: {}, secrets: {} } });
    try {
      const collector = host.ctx.llmStreamEvents.create({
        streamEvent: 'anthropic_trunc',
        requestId: 'r',
        sink: { emit: () => undefined },
        requireTerminalSuccess: false,
        isCodex: false,
      });
      collector.dispatch([
        {
          type: 'ToolCall',
          value: {
            index: 0,
            id: 'toolu_trunc',
            type: 'function',
            function: { name: 'qbank_batch_import', arguments: '{"questions":[{"stem":"half-written' },
          },
        },
        { type: 'Done' },
      ]);
      expect(collector.snapshot().toolCalls).toMatchObject([
        { id: 'toolu_trunc', tool_name: 'qbank_batch_import', args_json: { _truncation_error: true } },
      ]);
    } finally { await host.dispose(); }
  });
});
