import { saveSettings } from '@/utils/settingsApi';
import { resolveSettingsStdioFraming } from '../constants';
import type { McpToolConfig } from '../hookDepsTypes';
import type { McpTestResult } from './types';
import type { SystemConfig } from '../types';

export function mcpPolicySettings(config: Pick<SystemConfig,
  | 'mcpAdvertiseAll' | 'mcpWhitelist' | 'mcpBlacklist' | 'mcpTimeoutMs'
  | 'mcpRateLimit' | 'mcpCacheMax' | 'mcpCacheTtlMs'
>) {
  const values = {
    'mcp.tools.advertise_all_tools': String(config.mcpAdvertiseAll),
    'mcp.tools.whitelist': config.mcpWhitelist,
    'mcp.tools.blacklist': config.mcpBlacklist,
    'mcp.performance.timeout_ms': String(config.mcpTimeoutMs ?? 15000),
    'mcp.performance.rate_limit_per_second': String(config.mcpRateLimit ?? 10),
    'mcp.performance.cache_max_size': String(config.mcpCacheMax ?? 500),
    'mcp.performance.cache_ttl_ms': String(config.mcpCacheTtlMs ?? 300000),
  };
  return { values, save: () => saveSettings(values) };
}

export const normalizeFrontendResult = (r: Record<string, unknown> | null | undefined): McpTestResult => ({ success: !!r?.success, tools_count: typeof r?.tools_count === 'number' ? r.tools_count : (Array.isArray(r?.tools) ? r.tools.length : undefined), tools: Array.isArray(r?.tools) ? r.tools as McpTestResult['tools'] : undefined });

export const resolveServerId = (tool: McpToolConfig, idx: number): string => {
  const transport = (tool?.transportType || 'sse') as string;
  const directId = tool?.id || tool?.name;
  if (directId) return String(directId);
  const fromServers = tool?.mcpServers ? Object.values(tool.mcpServers).find((srv) => srv && typeof srv === 'object' && 'url' in (srv as Record<string, unknown>)) as Record<string, unknown> | undefined : undefined;
  if (transport === 'websocket') {
    if (tool?.url) return String(tool.url);
  } else if (transport === 'streamable_http') {
    const httpUrl = tool?.fetch?.url || tool?.endpoint || tool?.url || (fromServers ? fromServers.url : undefined);
    if (httpUrl) return String(httpUrl);
  } else if (transport === 'sse') {
    const sseUrl = tool?.fetch?.url || tool?.endpoint || (fromServers ? fromServers.url : undefined) || tool?.url;
    if (sseUrl) return String(sseUrl);
  }
  if (tool?.command) {
    const args = Array.isArray(tool.args) ? tool.args.join(',') : (tool.args || '');
    return `${tool.command}:${args}`;
  }
  return `mcp_${idx}`;
};

export const buildToolJson = (tool: McpToolConfig) => {
  const wrapped = Object.entries(tool.mcpServers ?? {});
  const [legacyName, legacy] = wrapped[0] ?? [];
  if (tool.mcpServers && (wrapped.length !== 1 || !legacy || typeof legacy !== 'object' || Array.isArray(legacy))) {
    // Opening an unsupported import must not silently reduce it to one server.
    return JSON.stringify({ mcpServers: tool.mcpServers }, null, 2);
  }
  const name = tool.name || legacyName || tool.id || 'mcp_server';
  // Older editors sometimes kept a second, stale copy in mcpServers. Match
  // the fields consumed by the runtime while retaining JSON-only extensions.
  const server: Record<string, unknown> = { ...(legacy as Record<string, unknown>) };
  const transport = tool.transportType ?? tool.transport ?? tool.fetch?.type ?? server.type ?? server.transportType;
  if (transport === 'stdio' || (!transport && (tool.command || server.command))) {
    const args = tool.args ?? server.args;
    server.command = tool.command ?? server.command;
    server.args = typeof args === 'string' ? args.split(',').map(arg => arg.trim()).filter(Boolean) : args ?? [];
    server.cwd = tool.cwd ?? tool.workingDir ?? server.cwd;
    const framing = tool.framing ?? tool.framingMode ?? server.framing;
    if (typeof framing === 'string') server.framing = resolveSettingsStdioFraming(framing);
  } else {
    const url = tool.fetch?.url || tool.endpoint || tool.url || server.url;
    server.type = transport ?? (typeof url === 'string' && /^wss?:/i.test(url) ? 'websocket' : 'sse');
    server.url = url;
  }
  for (const key of ['apiKey', 'headers', 'oauth', 'namespace', 'env']) {
    if (tool[key] !== undefined) server[key] = tool[key];
  }
  return JSON.stringify({ mcpServers: { [name]: server } }, null, 2);
};
