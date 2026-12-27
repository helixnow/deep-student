import type { McpToolSchema } from '../../../../contracts/ipc/generated/L04-chat-session.ts';
import { cloneAgentJson, DEFAULT_TOOL_RESULT_CHAR_BUDGET, isRawJsonAtom, serializedCharLen,
  type AgentJson, type AgentToolCall } from '../../../kernel/agent-api.ts';
import { compareUtf8 } from '../../../platform/util/portable.ts';
import type { DispatchToolCall } from './tool-round.ts';
import {
  BUILTIN_NAMESPACE, CANONICAL_TOOL_NAME_PREFIX, EXTERNAL_MCP_TOOL_PREFIX,
  isInvokeToolName, isLoadSkillsToolName,
} from './canonical-tools.ts';

export const DEFERRED_TOOLS_TAG = '<skill_tools>';
export const DEFERRED_TOOLS_END_TAG = '</skill_tools>';
export const WIRE_TOOL_REPLAY_PREFIX = '__ds_wire_tool_v1__:';
export const TOOL_OUTPUT_REPLAY_PREFIX = '__ds_tool_output_v1__:';
export const TOOL_ROUND_REPLAY_PREFIX = '__ds_tool_round_v1__:';

export interface WireToolReplayEnvelope {
  wireToolName: string;
  wireToolInput: unknown;
  toolRoundId?: string | null;
}

export function encodeWireToolReplay(envelope: WireToolReplayEnvelope): string {
  const { toolRoundId, ...wire } = envelope;
  return WIRE_TOOL_REPLAY_PREFIX + JSON.stringify(toolRoundId?.trim() ? envelope : wire);
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || isRawJsonAtom(value)) return;
  return value as Record<string, unknown>;
}

// Replay must retain the original spelling of numeric atoms, including large integer IDs.
function parseWireJson(text: string, preserveNumberSpelling: boolean): unknown {
  return JSON.parse(text, (_key, value: unknown, context?: { source?: string }) => {
    const source = context?.source;
    if (typeof value !== 'number' || source === undefined || JSON.stringify(value) === source) return value;
    if (!preserveNumberSpelling && Number.isFinite(value) && decimalKey(source) === decimalKey(String(value))) return value;
    return (JSON as typeof JSON & { rawJSON(text: string): unknown }).rawJSON(source);
  });
}

export function decodeWireToolReplay(raw: string | null | undefined): WireToolReplayEnvelope | null {
  if (!raw?.startsWith(WIRE_TOOL_REPLAY_PREFIX)) return null;
  try {
    const obj = record(parseWireJson(raw.slice(WIRE_TOOL_REPLAY_PREFIX.length), true));
    if (typeof obj?.wireToolName !== 'string' || !obj.wireToolName.trim() || !Object.hasOwn(obj, 'wireToolInput')) {
      return null;
    }
    const wire: WireToolReplayEnvelope = { wireToolName: obj.wireToolName, wireToolInput: obj.wireToolInput };
    if (typeof obj.toolRoundId === 'string' && obj.toolRoundId.trim() !== '') wire.toolRoundId = obj.toolRoundId;
    return wire;
  } catch {
    return null;
  }
}

export interface DecodedToolBlockReplay {
  wire: WireToolReplayEnvelope | null;
  toolRoundId: string | null;
  budgetedOutput?: unknown;
}

export function encodeToolBlockReplay(
  wire: WireToolReplayEnvelope | null | undefined,
  toolRoundId?: string | null, budgetedOutput?: unknown,
): string | null {
  const roundId = typeof toolRoundId === 'string' && toolRoundId.trim() !== '' ? toolRoundId.trim() : null;
  const replay = wire != null ? encodeWireToolReplay(roundId ? { ...wire, toolRoundId: roundId } : wire)
    : roundId === null ? null : TOOL_ROUND_REPLAY_PREFIX + roundId;
  return budgetedOutput === undefined ? replay
    : TOOL_OUTPUT_REPLAY_PREFIX + JSON.stringify({ replay, budgetedOutput });
}

export function decodeToolBlockReplay(raw: string | null | undefined): DecodedToolBlockReplay {
  if (raw?.startsWith(TOOL_OUTPUT_REPLAY_PREFIX)) {
    let call: DecodedToolBlockReplay = { wire: null, toolRoundId: null };
    // Losing a result must not change a verified call's arguments or round.
    const unreadable = () => ({ ...call, budgetedOutput: { requiresReread: true } });
    try {
      const value = record(parseWireJson(raw.slice(TOOL_OUTPUT_REPLAY_PREFIX.length), true));
      if (!value || (value.replay !== null && typeof value.replay !== 'string')) return unreadable();
      call = decodeToolCall(value.replay);
      if (value.replay !== null && !call.wire && !call.toolRoundId) return unreadable();
      if (!Object.hasOwn(value, 'budgetedOutput')) return unreadable();
      if (raw.length > DEFAULT_TOOL_RESULT_CHAR_BUDGET
        && serializedCharLen(value.budgetedOutput as AgentJson) > DEFAULT_TOOL_RESULT_CHAR_BUDGET) return unreadable();
      return { ...call, budgetedOutput: value.budgetedOutput };
    } catch { return unreadable(); }
  }
  return decodeToolCall(raw);
}

function decodeToolCall(raw: string | null | undefined): DecodedToolBlockReplay {
  if (raw?.startsWith(TOOL_ROUND_REPLAY_PREFIX)) {
    return { wire: null, toolRoundId: raw.slice(TOOL_ROUND_REPLAY_PREFIX.length).trim() || null };
  }
  const wire = decodeWireToolReplay(raw);
  return { wire, toolRoundId: wire?.toolRoundId ?? null };
}

// Schema objects can arrive with a different property insertion order on replay.
function literal(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (isRawJsonAtom(item)) {
      const number = Number(item.rawJSON);
      if (Number.isFinite(number) && decimalKey(item.rawJSON) === decimalKey(String(number))) return number;
    }
    const obj = record(item);
    return obj ? Object.fromEntries(Object.keys(obj).sort(compareUtf8).map(key => [key, obj[key]])) : item;
  });
}

function schemaType(value: unknown): string {
  const schema = record(value);
  if (!schema) return 'unknown';
  if (Array.isArray(schema.enum) && schema.enum.length) {
    const choices = schema.enum.slice(0, 8).map(literal);
    if (schema.enum.length > choices.length) choices.push('…');
    return choices.join('|');
  }
  if (schema.type === 'array') return `array<${schemaType(schema.items)}>`;
  if (Array.isArray(schema.type)) return schema.type.join('|');
  if (typeof schema.type === 'string') return schema.type;
  const variants = schema.anyOf ?? schema.oneOf;
  return Array.isArray(variants) ? variants.map(schemaType).join('|') : 'unknown';
}

function requiredFields(schema: Record<string, unknown> | undefined): string[] {
  return Array.isArray(schema?.required) ? schema.required.filter((k): k is string => typeof k === 'string') : [];
}

export function formatSingleToolSignature(tool: McpToolSchema): string {
  const schema = record(tool.inputSchema);
  const props = record(schema?.properties) ?? {};
  const required = new Set(requiredFields(schema));
  const names = [...new Set([...Object.keys(props), ...required])].sort(compareUtf8);
  const params = names.map(k => `${k}${required.has(k) ? '' : '?'}: ${schemaType(props[k])}`);
  const server = tool.serverId ? ` [server=${tool.serverId}]` : '';
  const chars = Array.from(tool.description?.trim().replace(/\s+/gu, ' ') ?? '');
  const description = chars.length > 140 ? chars.slice(0, 139).join('').trimEnd() + '…' : chars.join('');
  return `- ${tool.name}(${params.join(', ')})${server}${description ? ' — ' + description : ''}`;
}

export function formatDeferredToolContracts(tools: readonly McpToolSchema[],
  staticToolNames?: ReadonlySet<string> | null): string {
  const localNames = new Set<string>();
  for (const name of staticToolNames ?? []) localNames.add(name.replace(/^builtin[-:]/u, ''));
  const entries = new Map<string, { name: string; server: string; signature: string }>();
  for (const tool of tools) {
    if (staticToolNames?.has(tool.name)
      || (tool.serverId == null && localNames.has(tool.name.replace(/^builtin[-:]/u, '')))) continue;
    const server = tool.serverId ?? '';
    const key = JSON.stringify([tool.name, server]);
    const signature = formatSingleToolSignature(tool);
    const previous = entries.get(key);
    if (!previous || compareUtf8(signature, previous.signature) < 0) {
      entries.set(key, { name: tool.name, server, signature });
    }
  }
  if (!entries.size) return '';
  const rows = [...entries.values()].sort((a, b) => compareUtf8(a.name, b.name) || compareUtf8(a.server, b.server));
  let usage = '上述技能工具请通过 builtin-invoke_tool 调用：{"tool":"<工具名>","args":{...}}';
  if (rows.some(row => row.server)) usage += '。外部工具请同时传入 server_id，取值见 [server=…]。';
  return [DEFERRED_TOOLS_TAG, usage, ...rows.map(row => row.signature), DEFERRED_TOOLS_END_TAG].join('\n');
}

export function composeSkillBodyWithDeferredTools(skillBody: string,
  embeddedTools: readonly McpToolSchema[] | undefined | null, staticToolNames?: ReadonlySet<string> | null): string {
  const contracts = formatDeferredToolContracts(embeddedTools ?? [], staticToolNames);
  return contracts ? `${skillBody}\n\n${contracts}` : skillBody;
}

export type UnwrapInvokeResult =
  | { ok: true; call: DispatchToolCall; wireEnvelope: WireToolReplayEnvelope }
  | { ok: false; error: string; wireEnvelope: WireToolReplayEnvelope };

// Compare decimal values before and after Number conversion without expanding exponents.
function decimalKey(text: string): string | undefined {
  const parts = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/iu.exec(text);
  if (!parts || !(parts[2] || parts[3])) return;
  const fraction = parts[3] ?? '';
  const digits = (parts[2] + fraction).replace(/^0+/u, '');
  if (!digits) return '0';
  const significant = digits.replace(/0+$/u, '');
  const exponent = Number(parts[4] ?? 0) - fraction.length + digits.length - significant.length;
  return `${parts[1] === '-' ? '-' : ''}${significant}e${exponent}`;
}

function coercePrimitive(value: unknown, type: unknown): unknown {
  if (typeof value !== 'string') return value;
  if (type === 'boolean') return value === 'true' ? true : value === 'false' ? false : value;
  if (type !== 'integer' && type !== 'number') return value;
  const number = Number(value);
  if (!Number.isFinite(number) || (type === 'integer' && !Number.isInteger(number))
    || (Number.isInteger(number) && !Number.isSafeInteger(number))) return value;
  return decimalKey(value.trim()) === decimalKey(String(number)) ? number : value;
}

function validateArgs(args: Record<string, unknown>, schema: McpToolSchema): string | null {
  const input = record(schema.inputSchema);
  const missing = requiredFields(input).filter(k => !Object.hasOwn(args, k) || args[k] === undefined);
  const invalid: string[] = [];
  for (const [key, field] of Object.entries(record(input?.properties) ?? {})) {
    const prop = record(field);
    if (!prop || !Object.hasOwn(args, key)) continue;
    const value = coercePrimitive(args[key], prop.type);
    args[key] = value;
    if (Array.isArray(prop.enum)) {
      const actual = literal(value);
      if (!prop.enum.some(choice => literal(choice) === actual)) invalid.push(key);
    }
  }
  if (!missing.length && !invalid.length) return null;
  const errors = [];
  if (missing.length) errors.push('Missing required fields: ' + missing.join(', '));
  if (invalid.length) errors.push('Invalid enum values: ' + invalid.join(', '));
  return errors.join('. ') + '\n' + formatSingleToolSignature(schema);
}

export function unwrapInvokeToolCall(call: AgentToolCall,
  resolveSchema: (toolName: string, serverId?: string | null) => McpToolSchema | null,
  hasExecutor?: (toolName: string) => boolean): UnwrapInvokeResult {
  const wireEnvelope = { wireToolName: call.name, wireToolInput: cloneAgentJson(call.arguments) };
  const fail = (error: string): UnwrapInvokeResult => ({ ok: false, error, wireEnvelope });
  const input = record(call.arguments);
  const rawTool = input && (Object.hasOwn(input, 'tool') ? input.tool : input.name);
  if (typeof rawTool !== 'string' || !rawTool.trim()) return fail('invoke_tool requires a non-empty tool name.');
  const target = rawTool.trim();
  if (isInvokeToolName(target) || isLoadSkillsToolName(target)) return fail(`Cannot invoke ${target} through invoke_tool.`);

  let rawArgs = input && (Object.hasOwn(input, 'args') ? input.args : input.arguments);
  if (typeof rawArgs === 'string') {
    try {
      rawArgs = parseWireJson(rawArgs, false);
    } catch {
      return fail('args must contain valid JSON for an object.');
    }
  }
  const obj = record(rawArgs === undefined ? {} : rawArgs);
  if (!obj) return fail('args must be an object.');
  const args = { ...obj };
  const rawServer = input?.server_id ?? input?.serverId;
  if (rawServer != null && typeof rawServer !== 'string') return fail('server_id must be a string.');
  const serverId = rawServer?.trim() || undefined;
  let name = target;
  let schema: McpToolSchema | null = null;
  if (serverId) {
    if (!target.startsWith(EXTERNAL_MCP_TOOL_PREFIX) && !target.startsWith(BUILTIN_NAMESPACE)
      && !target.startsWith(CANONICAL_TOOL_NAME_PREFIX)) name = EXTERNAL_MCP_TOOL_PREFIX + target;
    schema = resolveSchema(name, serverId) ?? (name === target ? null : resolveSchema(target, serverId));
    // A raw external name may itself look like a builtin. Preserve its server namespace.
    if (target.startsWith(BUILTIN_NAMESPACE) && schema?.serverId?.trim() === serverId && schema.name === target) {
      name = EXTERNAL_MCP_TOOL_PREFIX + target;
    }
  } else {
    if (!target.startsWith(BUILTIN_NAMESPACE)) {
      const builtin = BUILTIN_NAMESPACE + target;
      schema = resolveSchema(builtin);
      if (schema || hasExecutor?.(builtin)) name = builtin;
    }
    schema ??= resolveSchema(name);
  }
  const error = schema && validateArgs(args, schema);
  if (error) return fail(error);
  if (serverId) args._serverId = serverId;
  return { ok: true, call: { id: call.id, name, arguments: args as DispatchToolCall['arguments'] }, wireEnvelope };
}
