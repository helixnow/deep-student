import type { TFunction } from 'i18next';
import { resolveSettingsStdioFraming } from '../constants';
import type { McpToolModalState } from './types';
import { environmentRows, environmentValues } from './McpEnvironmentEditor';

type Draft = McpToolModalState['draft'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function stringMap(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every(item => typeof item === 'string');
}

// Only switch editors when the whole configuration fits the form. Unsupported
// shapes must stay editable as JSON, including all user-supplied properties.
export function readToolForm(text: string, id: string): Draft | null {
  const json: unknown = JSON.parse(text);
  if (!isRecord(json)) return null;
  const wrapped = 'mcpServers' in json;
  if (wrapped && (Object.keys(json).length !== 1 || !isRecord(json.mcpServers)
    || Object.keys(json.mcpServers).length !== 1)) return null;
  const [name, server] = wrapped ? Object.entries(json.mcpServers as Record<string, unknown>)[0] : [json.name, json];
  if (typeof name !== 'string' || !isRecord(server)) return null;
  const transportType = server.type ?? server.transportType ?? (server.command != null ? 'stdio' : 'sse');
  if (transportType !== 'stdio' && transportType !== 'sse' &&
      transportType !== 'streamable_http' && transportType !== 'websocket') return null;
  const fields = ['type', 'transportType', 'namespace', 'env', 'apiKey', 'oauth', 'headers'];
  if (!wrapped) fields.push('name', 'id');
  if (transportType === 'stdio') fields.push('command', 'args', 'cwd', 'framing');
  else fields.push('url');
  if (Object.keys(server).some(key => !fields.includes(key))) return null;
  if (['id', 'namespace', 'apiKey', 'command', 'url', 'cwd'].some(key =>
    server[key] !== undefined && typeof server[key] !== 'string')) return null;
  if (server.env !== undefined && !stringMap(server.env)) return null;
  if (server.headers !== undefined && !stringMap(server.headers)) return null;
  if (server.oauth !== undefined && (!isRecord(server.oauth) || server.apiKey)) return null;
  if (server.args !== undefined && (!Array.isArray(server.args) ||
    !server.args.every(s => typeof s === 'string'))) return null;
  if (server.framing !== undefined && server.framing !== 'jsonl' && server.framing !== 'content_length') return null;
  const url = typeof server.url === 'string' ? server.url : '';
  const http = transportType === 'sse' || transportType === 'streamable_http';
  return {
    ...(server as Partial<Draft>), name, id: typeof server.id === 'string' ? server.id : id,
    transportType, url: transportType === 'websocket' ? url : undefined,
    endpoint: http ? url : undefined, fetch: http ? { type: transportType, url } : undefined,
  };
}

export function toolFormJson(draft: Draft, fallbackName: string) {
  const { name, transportType, namespace, apiKey, oauth, headers, env } = draft;
  const server = transportType === 'stdio' ? {
    command: draft.command ?? '',
    args: Array.isArray(draft.args) ? draft.args : (draft.args ?? '').split(',').map(s => s.trim()).filter(Boolean),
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
  if (mode === state.mode) return state;
  if (mode === 'json') {
    const env = environmentValues(state.envRows ?? environmentRows(state.draft.env));
    if (!env) return { ...state, error: t('settings:mcp_server_edit.env_invalid') };
    const draft = { ...state.draft, env };
    return { ...state, draft, mode, jsonInput: toolFormJson(draft, t('common:unnamed_mcp_tool')), error: null };
  }
  try {
    const draft = readToolForm(state.jsonInput, state.draft.id);
    if (!draft) return { ...state, error: t('settings:mcp_errors.form_unsupported') };
    return { ...state, mode: 'form', draft, envRows: environmentRows(draft.env), error: null };
  } catch {
    return { ...state, error: t('settings:mcp_errors.invalid_json_structure') };
  }
}
