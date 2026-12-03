import { describe, expect, it } from 'vitest';
import type { McpToolSchema } from '../../../../contracts/ipc/generated/L04-chat-session.ts';
import { BUILTIN_INVOKE_TOOL_NAME, isInvokeToolName, prepareExternalToolSchema } from '../src/canonical-tools.ts';
import {
  composeSkillBodyWithDeferredTools, decodeToolBlockReplay, decodeWireToolReplay, encodeToolBlockReplay, encodeWireToolReplay,
  formatDeferredToolContracts, formatSingleToolSignature, TOOL_ROUND_REPLAY_PREFIX, unwrapInvokeToolCall, WIRE_TOOL_REPLAY_PREFIX,
} from '../src/deferred-tool-contracts.ts';

const list: McpToolSchema = {
  name: 'builtin-list',
  description: 'List\n  records.',
  inputSchema: {
    properties: {
      status: { enum: ['active', 'archived'] }, count: { type: 'integer' },
      exact: { type: 'boolean' }, tags: { type: 'array', items: { type: 'string' } },
      ratio: { type: 'number' }, nested: { type: 'object', properties: { count: { type: 'integer' } } },
    },
    required: ['count'],
  },
};
const resolve = (name: string) => name === list.name ? list : null;
const wire = (input: unknown) => ({ id: 'call', name: BUILTIN_INVOKE_TOOL_NAME, arguments: input });

describe('deferred tool contracts', () => {
  it.each(['invoke_tool', 'builtin-invoke_tool', 'builtin:invoke_tool', 'mcp_invoke_tool'])(
    'separates trusted and external routes for %s', name => {
      expect(isInvokeToolName(name)).toBe(true);
      expect(prepareExternalToolSchema({ name }, true)?.apiName).toBe(BUILTIN_INVOKE_TOOL_NAME);
      expect(prepareExternalToolSchema({ name, serverId: 's' }, true)).toMatchObject({
        rawToolName: 'mcp_' + name, preferredServerId: 's',
      });
      expect(isInvokeToolName('mcp_' + BUILTIN_INVOKE_TOOL_NAME)).toBe(false);
    });

  it('prints compact sorted signatures and limits enums and Unicode descriptions', () => {
    expect(formatSingleToolSignature(list)).toBe('- builtin-list(count: integer, exact?: boolean, nested?: object, ratio?: number, status?: "active"|"archived", tags?: array<string>) — List records.');
    const text = formatSingleToolSignature({
      name: 'a', description: '𠮷'.repeat(141), serverId: 's',
      inputSchema: { properties: { n: { enum: [0, 1, 2, 3, 4, 5, 6, 7, 8] } } },
    });
    expect(text).toBe('- a(n?: 0|1|2|3|4|5|6|7|…) [server=s] — ' + '𠮷'.repeat(139) + '…');
  });

  it('filters static aliases and sorts unique server routes by UTF-8 independent of catalog order', () => {
    const catalog = [list, { name: 'local' }, { name: '𠮷' }, { name: '雨' },
      { name: 'find', serverId: 'b' }, { name: 'find', serverId: 'a' }, { name: 'find', serverId: 'b' }];
    const staticNames = new Set(['list', 'builtin-local']);
    const block = formatDeferredToolContracts(catalog, staticNames);
    expect(block).toBe(formatDeferredToolContracts([...catalog].reverse(), staticNames));
    expect(block.split('\n')).toEqual(['<skill_tools>', expect.stringMatching(/builtin-invoke_tool.*server_id/u),
      '- find() [server=a]', '- find() [server=b]', '- 雨()', '- 𠮷()', '</skill_tools>']);
    expect(composeSkillBodyWithDeferredTools('raw\n', catalog, staticNames)).toBe('raw\n\n\n' + block);
    expect(composeSkillBodyWithDeferredTools('raw\n', [list], staticNames)).toBe('raw\n');
    expect(composeSkillBodyWithDeferredTools('', null)).toBe('');
    expect(formatDeferredToolContracts([list])).not.toContain('server_id');
  });

  it('persists a trimmed round ID for both invoked and direct tools', () => {
    const wire = { wireToolName: 'invoke_tool', wireToolInput: { tool: list.name } };
    const toolRoundId = 'tool-round-1';
    expect(decodeToolBlockReplay(encodeToolBlockReplay(wire, ' tool-round-1 ')))
      .toEqual({ wire: { ...wire, toolRoundId }, toolRoundId });
    const direct = encodeToolBlockReplay(null, ' tool-round-1 ');
    expect(direct).toBe(TOOL_ROUND_REPLAY_PREFIX + toolRoundId);
    expect(decodeToolBlockReplay(direct)).toEqual({ wire: null, toolRoundId });
  });

  it('preserves the original wire bytes when the round ID is missing or blank', () => {
    const wire = { wireToolName: 'invoke_tool', wireToolInput: null };
    const raw = WIRE_TOOL_REPLAY_PREFIX + JSON.stringify(wire);
    for (const toolRoundId of [undefined, null, '', '  ']) {
      expect(encodeToolBlockReplay({ ...wire, toolRoundId })).toBe(raw);
      expect(encodeToolBlockReplay(undefined, toolRoundId)).toBeNull();
    }
    expect(decodeToolBlockReplay(raw)).toEqual({ wire, toolRoundId: null });
  });

  it('ignores absent or malformed tool block replay data', () => {
    for (const raw of [undefined, null, 'legacy text', TOOL_ROUND_REPLAY_PREFIX + ' ', WIRE_TOOL_REPLAY_PREFIX + '{']) {
      expect(decodeToolBlockReplay(raw)).toEqual({ wire: null, toolRoundId: null });
    }
  });

  it('round-trips wire numerals byte for byte and rejects malformed envelopes', () => {
    const raw = WIRE_TOOL_REPLAY_PREFIX + '{"wireToolName":"invoke_tool","wireToolInput":{"x":9007199254740993,"y":1.0}}';
    expect(encodeWireToolReplay(decodeWireToolReplay(raw)!)).toBe(raw);
    for (const invalid of ['{}', '{"wireToolName":" "}', '{"wireToolName":5}', '{"wireToolName":"x"}', '[', 'null']) {
      expect(decodeWireToolReplay(WIRE_TOOL_REPLAY_PREFIX + invalid)).toBeNull();
    }
    expect(decodeWireToolReplay('{}')).toBeNull();
    expect(decodeWireToolReplay(undefined)).toBeNull();
  });

  it('coerces declared top-level properties and preserves the original wire envelope', () => {
    const args = { count: ' 20 ', ratio: '1.250e-2', exact: 'false', nested: { count: '7' }, extra: '1' };
    const input = { tool: 'list', args };
    const result = unwrapInvokeToolCall(wire(input), resolve);
    expect(result).toMatchObject({ ok: true, call: { id: 'call', name: list.name,
      arguments: { count: 20, ratio: 0.0125, exact: false, nested: { count: '7' }, extra: '1' } } });
    expect(decodeWireToolReplay(encodeWireToolReplay(result.wireEnvelope))?.wireToolInput).toEqual(input);
    args.nested.count = 'changed';
    expect(result.wireEnvelope.wireToolInput).toMatchObject({ args: { count: ' 20 ', nested: { count: '7' } } });
  });

  it.each(['not a number', '', '0x11', '9007199254740993', '1e999', '1e-999', '0.1234567890123456789'])(
    'preserves numeric input %j when coercion would be unsafe', ratio => {
      expect(unwrapInvokeToolCall(wire({ tool: 'list', args: { count: '2.1', ratio } }), resolve)).toMatchObject({
        ok: true, call: { arguments: { count: '2.1', ratio } },
      });
    });

  it('accepts aliases, stringified objects, absent args and executor-only local names', () => {
    expect(unwrapInvokeToolCall(wire({ name: 'list', arguments: '{"count":"3"}' }), resolve)).toMatchObject({
      ok: true, call: { name: list.name, arguments: { count: 3 } },
    });
    expect(unwrapInvokeToolCall(wire({ tool: 'list' }), () => null, name => name === list.name)).toMatchObject({
      ok: true, call: { name: list.name, arguments: {} },
    });
    expect(unwrapInvokeToolCall(wire({ tool: 'custom' }), () => null)).toMatchObject({
      ok: true, call: { name: 'custom' },
    });
  });

  it('uses the specified external route and its schema even when a local name collides', () => {
    const external = (name: string, id?: string | null) => name === 'list' && id === 's' ? { ...list, name, serverId: id } : null;
    for (const tool of ['list', 'mcp_list', 'ds_tool_xyz']) {
      const result = unwrapInvokeToolCall(wire({ tool, serverId: ' s ', args: { count: '5', _serverId: 'other' } }),
        external, () => true);
      expect(result).toMatchObject({ ok: true, call: { name: tool === 'list' ? 'mcp_list' : tool,
        arguments: { _serverId: 's', count: tool === 'list' ? 5 : '5' } } });
    }
  });

  it('routes a builtin-looking name from an external catalog to that server', () => {
    const result = unwrapInvokeToolCall(wire({ tool: list.name, server_id: 's', args: { count: 1 } }),
      () => ({ ...list, serverId: 's' }));
    expect(result).toMatchObject({ ok: true, call: { name: 'mcp_builtin-list', arguments: { _serverId: 's' } } });
  });

  it('compares structured enums by JSON value and parses numeric literals without rounding IDs', () => {
    const result = unwrapInvokeToolCall(wire({ tool: 'x',
      args: '{"field":{"b":1.0,"a":[2e0]},"id":9007199254740993}' }), () => ({
      name: 'x', inputSchema: { properties: { field: { enum: [{ a: [2], b: 1 }] } } },
    }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.call.arguments).toMatchObject({ field: { a: [2], b: 1 } });
      expect(JSON.stringify(result.call.arguments)).toContain('"id":9007199254740993');
    }
  });

  it.each([{}, { tool: '   ', name: 'list' }, { tool: 'mcp_load_skills' }, { tool: 'builtin:invoke_tool' },
    ...['{', '[1]', true, 7, 'null', null, []].map(args => ({ tool: 'list', args }))])(
    'rejects invalid calls before resolution and retains their wire inputs', input => {
      const result = unwrapInvokeToolCall(wire(input), () => { throw new Error('unexpected schema lookup'); });
      expect(result).toMatchObject({ ok: false, error: expect.any(String), wireEnvelope: { wireToolInput: input } });
    });

  it('reports every missing and invalid field with the exact signature', () => {
    const call = wire({ tool: list.name, args: { count: undefined, status: 'typo' } });
    const result = unwrapInvokeToolCall(call, resolve);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('Missing required fields: count');
      expect(result.error).toContain('Invalid enum values: status');
      expect(result.error).toContain(formatSingleToolSignature(list));
      expect(result.wireEnvelope.wireToolInput).toEqual(call.arguments);
    }
    expect(unwrapInvokeToolCall(wire({ tool: 'x' }), () => ({
      name: 'x', inputSchema: { required: ['constructor'] },
    }))).toMatchObject({ ok: false, error: expect.stringContaining('constructor') });
  });
});
