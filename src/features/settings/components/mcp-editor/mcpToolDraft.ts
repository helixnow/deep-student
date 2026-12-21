import type { TFunction } from 'i18next';
import { BUILTIN_SERVER_ID } from '@/mcp/searchEngineAvailability';
import { resolveSettingsStdioFraming } from '../constants';
import type { McpToolConfig } from '../hookDepsTypes';
import type { McpFormFieldErrors, McpToolModalState } from './types';
import { environmentRows, environmentValues } from './McpEnvironmentEditor';

type Draft = McpToolModalState['draft'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function stringMap(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every(item => typeof item === 'string');
}

// JSON.parse accepts duplicate properties and keeps only the last value. Scan
// *valid* JSON tokens, decoding property names so "KEY" and "K\u0045Y" collide.
function hasDuplicateKeys(text: string) {
  const objects: Set<string>[] = [];
  for (const [token, property] of text.matchAll(/"(?:\\.|[^"\\])*"(\s*:)?|[{}]/g)) {
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (property) {
      const key: string = JSON.parse(token.slice(0, -property.length));
      const keys = objects[objects.length - 1];
      if (keys.has(key)) return true;
      keys.add(key);
    }
  }
  return false;
}

function parseToolJson(text: string, id: string, allowExtensions = false) {
  const json: unknown = JSON.parse(text);
  if (!isRecord(json) || hasDuplicateKeys(text)) return null;
  const wrapped = 'mcpServers' in json;
  if (wrapped && (Object.keys(json).length !== 1 || !isRecord(json.mcpServers)
    || Object.keys(json.mcpServers).length !== 1)) return null;
  const [name, server] = wrapped ? Object.entries(json.mcpServers as Record<string, unknown>)[0] : [json.name, json];
  if (typeof name !== 'string' || !isRecord(server) || 'mcpServers' in server) return null;
  const fetch = isRecord(server.fetch) ? server.fetch : undefined;
  if (server.fetch !== undefined && typeof fetch?.url !== 'string') return null;
  const transport = server.type ?? server.transportType ?? fetch?.type ?? server.transport
    ?? (server.command != null ? 'stdio' : /^wss?:/i.test(String(server.url)) ? 'websocket' : 'sse');
  if (typeof transport !== 'string' || (server.enabled !== undefined && typeof server.enabled !== 'boolean')) return null;
  const transportType = transport === 'ws' ? 'websocket'
    : ['http', 'streamable-http', 'streamablehttp', 'streamableHttp'].includes(transport)
      ? 'streamable_http' : transport;
  if (transportType !== 'stdio' && transportType !== 'sse' &&
      transportType !== 'streamable_http' && transportType !== 'websocket') return null;
  if (server.type !== undefined && server.transportType !== undefined && server.type !== server.transportType) return null;
  const fields = ['type', 'transportType', 'namespace', 'env', 'apiKey', 'oauth', 'headers'];
  if (!wrapped) fields.push('name', 'id');
  if (transportType === 'stdio') fields.push('command', 'args', 'cwd', 'framing');
  else fields.push('url');
  const extended = Object.keys(server).some(key => !fields.includes(key));
  if (extended && !allowExtensions) return null;
  if (['id', 'namespace', 'apiKey', 'command', 'url', 'endpoint', 'cwd'].some(key =>
    server[key] !== undefined && typeof server[key] !== 'string')) return null;
  if (server.env !== undefined && !stringMap(server.env)) return null;
  if (server.headers !== undefined && !stringMap(server.headers)) return null;
  if (server.oauth !== undefined && (!isRecord(server.oauth) || (!allowExtensions && server.apiKey))) return null;
  if (server.args !== undefined && (!Array.isArray(server.args) ||
    !server.args.every(s => typeof s === 'string'))) return null;
  if (server.framing !== undefined && server.framing !== 'jsonl' && server.framing !== 'content_length') return null;
  const url = (server.url ?? server.endpoint ?? fetch?.url ?? '') as string;
  const http = transportType === 'sse' || transportType === 'streamable_http';
  const draft: Draft = {
    ...(server as Partial<Draft>), name, id: typeof server.id === 'string' ? server.id : id,
    transportType, url: transportType === 'websocket' ? url : undefined,
    endpoint: http ? url : undefined, fetch: http ? { type: transportType, url } : undefined,
  };
  // Keep extended imports editable as a complete server on the next open.
  // A flat import's name and ID belong to the enclosing settings entry.
  const editorConfig = extended
    ? wrapped ? server : Object.fromEntries(Object.entries(server).filter(([key]) => key !== 'name' && key !== 'id'))
    : undefined;
  return { draft, server, editorConfig };
}

// A single extended configuration can still be saved from JSON, but a form
// round trip must never discard fields it cannot represent.
export function readToolForm(text: string, id: string): Draft | null {
  return parseToolJson(text, id)?.draft ?? null;
}

function argsList(args: Draft['args']) {
  return Array.isArray(args) ? args : (args ?? '').split(',').map(s => s.trim()).filter(Boolean);
}

export function toolFormJson(draft: Draft, fallbackName: string) {
  const { name, transportType, namespace, apiKey, oauth, headers, env } = draft;
  const server = transportType === 'stdio' ? {
    command: draft.command ?? '',
    args: argsList(draft.args),
    framing: resolveSettingsStdioFraming(draft.framing), cwd: draft.cwd,
  } : {
    type: transportType,
    url: transportType === 'websocket' ? draft.url ?? '' : draft.endpoint ?? draft.fetch?.url ?? '',
  };
  return JSON.stringify({ mcpServers: { [name || fallbackName]: {
    ...server, namespace, apiKey, oauth: apiKey ? undefined : oauth, headers,
    env: env && Object.keys(env).length ? env : undefined,
  } } }, null, 2);
}

export function switchToolMode(state: McpToolModalState, mode: string, t: TFunction): McpToolModalState {
  if (mode === state.mode || state.saving) return state;
  if (mode === 'json') {
    const env = environmentValues(state.envRows ?? environmentRows(state.draft.env));
    if (!env) return { ...state, error: t('settings:mcp_server_edit.env_invalid') };
    const draft = { ...state.draft, env };
    return { ...state, draft, mode, jsonInput: toolFormJson(draft, t('common:unnamed_mcp_tool')), error: null };
  }
  try {
    const draft = readToolForm(state.jsonInput, state.draft.id);
    if (!draft) return { ...state, error: t('settings:mcp_errors.form_unsupported') };
    const unchanged = state.envRows && state.jsonInput === toolFormJson(state.draft, t('common:unnamed_mcp_tool'));
    return {
      ...state, mode: 'form', draft, error: null,
      envRows: unchanged ? state.envRows : environmentRows(draft.env),
      removedEnv: unchanged ? state.removedEnv : undefined,
    };
  } catch {
    return { ...state, error: t('settings:mcp_errors.invalid_json_structure') };
  }
}

function validUrl(raw: string, protocols: string[]) {
  try {
    return protocols.includes(new URL(raw).protocol);
  } catch {
    return false;
  }
}

function isMask(value?: string) {
  return value != null && /^(?:<redacted>|\[redacted\]|\*{3,}|•{3,})$/i.test(value.trim());
}

export function prepareToolSave(
  state: McpToolModalState, list: McpToolConfig[], t: TFunction,
): { original?: McpToolConfig; updated: McpToolConfig } | { error: string; fields?: McpFormFieldErrors } {
  const original = state.original;
  const index = state.index == null ? -1 : list.findIndex(item => item.id === (original?.id ?? state.draft.id));
  const existing = list[index];
  if (state.index != null && !existing) return { error: t('settings:mcp_descriptions.server_not_found') };
  if (original && original !== existing && JSON.stringify(original) !== JSON.stringify(existing)) {
    return { error: t('settings:mcp_errors.server_changed') };
  }

  let draft = state.draft;
  let parsed: ReturnType<typeof parseToolJson> = null;
  if (state.mode === 'json') {
    try {
      parsed = parseToolJson(state.jsonInput, draft.id, true);
    } catch {
      return { error: t('settings:mcp_errors.invalid_json_structure') };
    }
    if (!parsed) return { error: t('settings:mcp_errors.invalid_json_structure') };
    draft = parsed.draft;
  }
  const fields: McpFormFieldErrors = {};
  const { transportType, apiKey, headers } = draft;
  const id = String(draft.id ?? '').trim() || existing?.id || `mcp_${Date.now()}`;
  const http = transportType === 'sse' || transportType === 'streamable_http';
  const endpoint = (draft.endpoint ?? draft.fetch?.url ?? '').trim();
  const env = environmentValues(!parsed && state.envRows ? state.envRows : environmentRows(draft.env));
  if (!draft.name.trim()) fields.name = t('settings:validations.enter_tool_name');
  if (id === BUILTIN_SERVER_ID || list.some((item, i) => i !== index && item.id === id)) {
    fields.id = t('settings:mcp_errors.duplicate_id');
  }
  if (transportType === 'websocket' && !validUrl(draft.url ?? '', ['ws:', 'wss:'])) {
    fields.url = t('settings:validations.invalid_ws_url');
  }
  if (http && !validUrl(endpoint, ['http:', 'https:'])) fields.endpoint = t('settings:validations.invalid_http_url');
  if (transportType === 'stdio' && !draft.command?.trim()) fields.command = t('settings:validations.enter_command');
  const maskedHeader = Object.entries(headers ?? {}).some(([key, value]) => isMask(
    /^(?:proxy-)?authorization$/i.test(key) ? value.replace(/^(?:Bearer|Basic)\s+/i, '') : value,
  ));
  if (maskedHeader || (!http && isMask(apiKey))) {
    return { error: t('settings:mcp_errors.masked_value') };
  }
  if (isMask(apiKey)) {
    fields.apiKey = t('settings:mcp_errors.masked_value');
  }
  if (!env) fields.env = t('settings:mcp_server_edit.env_invalid');
  else if (Object.entries(env).some(([key, value]) => isMask(value) && Object.hasOwn(existing?.env ?? {}, key) && existing.env[key] !== value)) {
    fields.env = t('settings:mcp_errors.masked_value');
  }
  const first = Object.values(fields)[0];
  if (first || !env) return { error: first, fields: parsed ? undefined : fields };

  // The runtime reads the top-level fields. Keep unrelated settings and nested
  // HTTP options, but explicitly clear removed or transport-specific fields.
  const raw = parsed?.server;
  const name = draft.name.trim();
  const previous = { ...existing };
  const wrapped = Object.values(existing?.mcpServers ?? {})[0];
  if (isRecord(wrapped)) {
    // Remove only mirrored properties deleted in JSON. Root-only metadata
    // (including a server's enabled state) is not owned by the JSON editor.
    for (const [key, value] of Object.entries(wrapped)) {
      if (key !== 'enabled' && !Object.hasOwn(raw ?? {}, key) && JSON.stringify(previous[key]) === JSON.stringify(value)) {
        delete previous[key];
      }
    }
  }
  const updated: McpToolConfig = {
    ...previous, ...raw, id, name, transportType,
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : existing?.enabled ?? true,
    url: http ? endpoint : transportType === 'websocket' ? draft.url?.trim() : undefined,
    endpoint: http ? endpoint : undefined,
    fetch: http ? { ...existing?.fetch, ...(isRecord(raw?.fetch) ? raw.fetch : {}), type: transportType, url: endpoint } : undefined,
    command: transportType === 'stdio' ? draft.command?.trim() : undefined,
    args: transportType === 'stdio' ? argsList(draft.args) : undefined,
    cwd: transportType === 'stdio' ? draft.cwd : undefined,
    framing: transportType === 'stdio' ? resolveSettingsStdioFraming(draft.framing) : undefined,
    env, headers, apiKey, oauth: !parsed && apiKey ? undefined : draft.oauth, namespace: draft.namespace,
    mcpServers: parsed?.editorConfig ? { [name]: parsed.editorConfig } : undefined,
  };
  if ('type' in updated) updated.type = transportType;
  return { original: existing, updated };
}
