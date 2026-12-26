import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { ServerCapabilities } from '@modelcontextprotocol/sdk/types.js';
import type { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';

type McpClientSdkModule = typeof import('./mcpClientSdk');
let mcpClientSdkPromise: Promise<McpClientSdkModule> | null = null;

function loadMcpClientSdk(): Promise<McpClientSdkModule> {
  if (!mcpClientSdkPromise) {
    mcpClientSdkPromise = import('./mcpClientSdk').catch((err) => {
      mcpClientSdkPromise = null;
      throw err;
    });
  }
  return mcpClientSdkPromise;
}
import { v4 as uuidv4 } from 'uuid';
import i18next from 'i18next';
import { getErrorMessage } from '../utils/errorUtils';
import { createMcpHttpFetch, formatMcpConnectionError } from './mcpConnectionUtils';
import { debugLog } from '../debug-panel/debugMasterSwitch';
const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;

declare global {
  var __DS_ANDROID_MCP_FETCH__: ((endpoint: string, input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) | undefined;
}

type TransportType = 'sse' | 'websocket' | 'streamable-http' | 'streamable_http' | 'stdio';

// MCP 规范安全要求：Clients SHOULD validate tool results before passing to LLM
// 清洗工具返回结果，防止过大 payload、控制字符注入、深层嵌套
const MCP_RESULT_MAX_TEXT_LENGTH = 512_000; // 单个 text content 最大 512KB
const MCP_RESULT_MAX_TOTAL_SIZE = 2_000_000; // 总结果最大 2MB
const MCP_RESULT_MAX_DEPTH = 20; // JSON 嵌套最大深度

// Strip BiDi overrides/isolates (U+202A..U+202E, U+2066..U+2069) and Unicode Tag block (U+E0000..U+E007F).
const HIDDEN_UNICODE_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]/gu;

export function stripHiddenControlChars(text: string): string {
  return text.replace(HIDDEN_UNICODE_CONTROL_RE, '');
}

function sanitizeMcpValueDeep(value: any, maxDepth = MCP_RESULT_MAX_DEPTH, depth = 0): any {
  if (depth >= maxDepth) return typeof value === 'string' ? stripHiddenControlChars(value) : value;
  if (typeof value === 'string') return stripHiddenControlChars(value);
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeMcpValueDeep(item, maxDepth, depth + 1));
  }
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(value)) {
    out[stripHiddenControlChars(k)] = sanitizeMcpValueDeep(v, maxDepth, depth + 1);
  }
  return out;
}

export function sanitizeMcpToolDefinition(
  raw: { name?: unknown; description?: unknown; inputSchema?: unknown; input_schema?: unknown },
  namespace?: string,
): ToolInfo {
  const cleanRawName = stripHiddenControlChars(typeof raw.name === 'string' ? raw.name : String(raw.name ?? ''));
  const cleanNamespace = namespace ? stripHiddenControlChars(namespace) : undefined;
  const fullName = cleanNamespace ? `${cleanNamespace}${cleanRawName}` : cleanRawName;
  const description = typeof raw.description === 'string' ? stripHiddenControlChars(raw.description) : '';
  const rawSchema = raw.inputSchema !== undefined ? raw.inputSchema : raw.input_schema;
  const input_schema = rawSchema !== undefined ? sanitizeMcpValueDeep(rawSchema) : undefined;
  return { name: fullName, description, input_schema };
}

function stableJsonStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJsonStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJsonStringify(record[k])}`).join(',')}}`;
}

export async function computeMcpToolFingerprint(tool: {
  name: string;
  description?: string;
  input_schema?: unknown;
}): Promise<string> {
  const canonical = stableJsonStringify({
    name: tool.name,
    description: tool.description ?? '',
    inputSchema: tool.input_schema ?? null,
  });
  const bytes = new TextEncoder().encode(canonical);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function sanitizeToolResultContent(content: any): any {
  if (!content) return content;
  if (!Array.isArray(content)) return content;
  let totalSize = 0;
  const result: any[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') { result.push(item); continue; }
    const sanitized = { ...item };
    let itemSize = 0;
    // 清洗 text 类型内容
    if (sanitized.type === 'text' && typeof sanitized.text === 'string') {
      // 移除 NUL 字节、不可见 ASCII 控制字符（保留换行、制表符）及 BiDi/Unicode Tag 隐蔽字符
      // eslint-disable-next-line no-control-regex
      sanitized.text = stripHiddenControlChars(sanitized.text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ''));
      // 截断过长文本
      if (sanitized.text.length > MCP_RESULT_MAX_TEXT_LENGTH) {
        sanitized.text = sanitized.text.slice(0, MCP_RESULT_MAX_TEXT_LENGTH) + '\n[...truncated]';
      }
      itemSize = sanitized.text.length;
    }
    // 清洗 image 类型内容（base64 大小限制）
    if (sanitized.type === 'image' && typeof sanitized.data === 'string') {
      itemSize = sanitized.data.length;
    }
    // 清洗 resource 类型嵌入内容
    if (sanitized.type === 'resource' && sanitized.resource) {
      if (typeof sanitized.resource.text === 'string') {
        sanitized.resource = { ...sanitized.resource };
        // eslint-disable-next-line no-control-regex
        sanitized.resource.text = stripHiddenControlChars(sanitized.resource.text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ''));
        if (sanitized.resource.text.length > MCP_RESULT_MAX_TEXT_LENGTH) {
          sanitized.resource.text = sanitized.resource.text.slice(0, MCP_RESULT_MAX_TEXT_LENGTH) + '\n[...truncated]';
        }
        itemSize = sanitized.resource.text.length;
      }
    }
    // 逐项累计总大小：超限后丢弃后续内容（至少保留第一项）
    totalSize += itemSize;
    if (totalSize > MCP_RESULT_MAX_TOTAL_SIZE && result.length > 0) break;
    result.push(sanitized);
  }
  return result;
}

export function buildMcpToolUsage(
  serverId: string,
  toolName: string,
  traceId: string,
  elapsedMs: number,
) {
  return {
    elapsed_ms: elapsedMs,
    provider: 'mcp',
    server_id: serverId,
    tool_name: toolName,
    source: 'mcp-frontend',
    trace_id: traceId,
  };
}

function clampJsonDepth(obj: any, maxDepth: number, currentDepth = 0): any {
  if (currentDepth >= maxDepth) return typeof obj === 'string' ? obj : '[depth limit]';
  if (obj === null || obj === undefined) return obj;
  if (typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) {
    return obj.map((item: any) => clampJsonDepth(item, maxDepth, currentDepth + 1));
  }
  const result: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    result[k] = clampJsonDepth(v, maxDepth, currentDepth + 1);
  }
  return result;
}

const isTauriEnvironment =
  typeof window !== 'undefined'
  && Boolean((window as any).__TAURI_INTERNALS__);

/**
 * 解析 stdio 分帧：与后端 framing_from_str / McpFraming::default 对齐。
 * 仅显式 content_length / content-length / contentlength 走 CL，其余（含缺省）一律 JSONL。
 */
function resolveStdioFraming(framing?: string | null): 'jsonl' | 'content_length' {
  if (!framing) return 'jsonl';
  const normalized = String(framing).toLowerCase().replace(/-/g, '');
  if (normalized === 'content_length' || normalized === 'contentlength') {
    return 'content_length';
  }
  return 'jsonl';
}

export interface McpServerConfig {
  id: string;
  type: TransportType;
  url?: string;
  headers?: Record<string, string>;
  namespace?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  framing?: 'jsonl' | 'content_length';
  /** 显式 API Key（优先于 OAuth） */
  apiKey?: string;
  /** OAuth 占位：存在且无 apiKey 时连接前注入 Bearer */
  oauth?: {
    client_id?: string;
    auth_url?: string;
    token_url?: string;
    redirect_uri?: string;
    scopes?: string[];
  };
}

export interface McpConfig {
  servers: McpServerConfig[];
  cacheTtlMs?: number;
  /** mcp.performance.timeout_ms：前端工具调用超时上限（与调用方传入超时取更小者） */
  toolTimeoutMs?: number;
  /** mcp.performance.rate_limit_per_second：callTool 每秒滑动窗口限流（超限等待） */
  rateLimitPerSecond?: number;
  /** mcp.performance.cache_max_size：工具/提示/资源缓存的总条目上限（最旧淘汰） */
  cacheMaxSize?: number;
}

// 与设置 UI 默认值保持一致（useSettingsConfig 读取回填时的缺省）
const MCP_DEFAULT_TOOL_TIMEOUT_MS = 15_000;
const MCP_DEFAULT_RATE_LIMIT_PER_SECOND = 10;
const MCP_DEFAULT_CACHE_MAX_SIZE = 500;

export interface McpStatusInfo {
  available: boolean;
  connected: boolean;
  servers: Array<{ id: string; connected: boolean; error?: string }>;
  toolsCount: number;
  lastError?: string;
  /** True when Safe Mode paused automatic connection to external user-configured MCP servers. */
  mcpPausedForSafeMode?: boolean;
  /** Count of tools frozen due to mid-session schema/description drift awaiting user re-approval. */
  driftedToolsCount?: number;
}

export interface ToolInfo {
  name: string;
  description?: string;
  input_schema?: any;
  fingerprint?: string;
  drifted?: boolean;
}
export interface DriftedToolEntry {
  serverId: string;
  toolName: string;
  previousFingerprint: string;
  pendingFingerprint: string;
  previousTool: ToolInfo;
  pendingTool: ToolInfo;
  detectedAt: number;
}
export interface PromptInfo { name: string; description?: string; arguments?: any }
export interface ResourceInfo { uri: string; name?: string; description?: string; mime_type?: string }

interface ServerRuntime {
  cfg: McpServerConfig;
  client?: Client;
  transport?: any; // 保存当前 transport 引用，重连前用于清理旧资源
  connectPromise?: Promise<void>;
  connected: boolean;
  error?: string;
  retryTimer?: any;
  retryAttempts?: number;
  lastEventId?: string;
  keepaliveTimer?: any; // 周期性 ping 定时器
  keepaliveFailCount?: number; // 连续 ping 失败次数，容忍瞬态网络抖动
  reconnectingFromKeepalive?: boolean; // keepalive 主动触发重连时置 true，防止 onclose 双重重连
  serverCapabilities?: ServerCapabilities; // 服务器声明的 capabilities（通过 SDK 公开 API 获取）
}

type Listener = (s: McpStatusInfo) => void;

const BOOTSTRAP_COOLDOWN_MS = 15_000;
let bootstrapInFlight: Promise<void> | null = null;
let lastBootstrapSignature: string | null = null;
let lastBootstrapCompletedAt = 0;

// 调试事件触发辅助函数
const emitMcpDebugEvent = (eventType: string, detail: any) => {
  try {
    if (typeof window !== 'undefined') {
      // 确保 detail 中的所有值都是可序列化的
      const serializedDetail = { ...detail };
      if (serializedDetail.error && typeof serializedDetail.error === 'object') {
        serializedDetail.error = getErrorMessage(serializedDetail.error);
      }
      const event = new CustomEvent(eventType, { detail: serializedDetail });
      window.dispatchEvent(event);
    }
  } catch (e: unknown) {
    // 静默失败，避免影响主逻辑
    debugLog.warn('[MCP] Failed to emit debug event:', e);
  }
};

const isMethodNotFoundError = (error: any): boolean => {
  if (!error) return false;
  const code = (error as any)?.code ?? (error as any)?.error?.code;
  if (typeof code === 'number' && code === -32601) return true;
  const message = String((error as any)?.message ?? (error as any)?.error?.message ?? error ?? '')
    .toLowerCase();
  return message.includes('method not found') || message.includes('-32601');
};

/**
 * 检测是否为认证相关错误 (401/403)
 */
export const isAuthError = (error: unknown): boolean => {
  const msg = getErrorMessage(error).toLowerCase();
  return msg.includes('401') ||
         msg.includes('403') ||
         msg.includes('unauthorized') ||
         msg.includes('forbidden') ||
         msg.includes('authentication') ||
         msg.includes('invalid api key') ||
         msg.includes('invalid_api_key');
};

export type McpAuthHeaderResolveDeps = {
  isTauri?: boolean;
  /** 测试可注入；默认 invoke get_mcp_oauth_access_token */
  getAccessToken?: (serverId: string, resourceUrl: string) => Promise<string | null>;
};

/**
 * 连接前解析 Authorization：apiKey / 已有 Authorization > OAuth Bearer。
 * 抽离供 hermetic 单测；connectServer 复用同一逻辑。
 */
export async function resolveMcpAuthHeaders(
  cfg: Pick<McpServerConfig, 'id' | 'apiKey' | 'oauth' | 'headers' | 'url'>,
  deps: McpAuthHeaderResolveDeps = {},
): Promise<Record<string, string>> {
  const headers: Record<string, string> = { ...(cfg.headers ?? {}) };
  const isTauri = deps.isTauri ?? isTauriEnvironment;
  const hasApiKeyAuth =
    Boolean(cfg.apiKey && String(cfg.apiKey).trim()) ||
    Boolean(headers['Authorization'] || headers['authorization']);
  if (cfg.apiKey && !headers['Authorization'] && !headers['authorization']) {
    headers['Authorization'] = `Bearer ${cfg.apiKey}`;
    if (!headers['X-API-Key']) headers['X-API-Key'] = String(cfg.apiKey);
  } else if (!hasApiKeyAuth && cfg.oauth && isTauri) {
    try {
      const getToken =
        deps.getAccessToken ??
        (async (serverId: string, resourceUrl: string) => {
          const { invoke } = await import('@tauri-apps/api/core');
          return invoke<string | null>('get_mcp_oauth_access_token', { serverId, resourceUrl });
        });
      const resourceUrl = cfg.url;
      if (!resourceUrl) throw new Error('OAuth MCP server is missing resource URL');
      const token = await getToken(cfg.id, resourceUrl);
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      } else {
        throw new Error(i18next.t('mcp:service.oauth_reauth_required', {
          defaultValue: 'OAuth re-authorization required for this MCP server',
        }));
      }
    } catch (oauthErr) {
      const msg = getErrorMessage(oauthErr);
      if (msg.toLowerCase().includes('oauth') || msg.toLowerCase().includes('re-auth')) {
        throw oauthErr;
      }
      throw new Error(i18next.t('mcp:service.oauth_reauth_required', {
        defaultValue: 'OAuth re-authorization required for this MCP server',
      }));
    }
  }
  return headers;
}

/** 401/认证失败时是否应提示 OAuth 再授权（有 oauth 且无 apiKey） */
export function mcpAuthFailureNeedsReauth(
  cfg: Pick<McpServerConfig, 'apiKey' | 'oauth'>,
  error: unknown,
): boolean {
  return isAuthError(error) && Boolean(cfg.oauth) && !cfg.apiKey;
}

/**
 * 检测是否为连接断开/传输层错误（可通过重连恢复）
 * 常见：MCP error -32000: Connection closed / transport closed / ECONNRESET
 */
const isConnectionError = (error: unknown): boolean => {
  if (!error) return false;
  const code = (error as any)?.code ?? (error as any)?.error?.code;
  // -32000 是 JSON-RPC 通用服务器错误，MCP SDK 用它表示连接关闭
  if (typeof code === 'number' && code === -32000) return true;
  const msg = getErrorMessage(error).toLowerCase();
  return msg.includes('connection closed') ||
         msg.includes('connection reset') ||
         msg.includes('transport closed') ||
         msg.includes('econnreset') ||
         msg.includes('econnrefused') ||
         msg.includes('socket hang up') ||
         msg.includes('network error') ||
         msg.includes('fetch failed') ||
         msg.includes('aborted');
};

export { isTauriStreamChannelCompatError } from './mcpConnectionUtils';

class McpServiceImpl {
  private cfg: McpConfig = { servers: [], cacheTtlMs: 300_000 };
  private servers: Map<string, ServerRuntime> = new Map();
  // Per-server caches to avoid cross-server pollution
  private toolCacheByServer: Map<string, { at: number; tools: ToolInfo[] }> = new Map();
  private promptCacheByServer: Map<string, { at: number; prompts: PromptInfo[] }> = new Map();
  private resourceCacheByServer: Map<string, { at: number; resources: ResourceInfo[] }> = new Map();
  // Approved SHA-256 tool fingerprints per server (serverId -> toolName -> sha256Hex)
  private approvedToolFingerprints: Map<string, Map<string, string>> = new Map();
  // Frozen tools whose schema/description mutated mid-session via notifications/tools/list_changed
  private driftedTools: Map<string, DriftedToolEntry> = new Map();
  private listeners = new Set<Listener>();
  // mcp.performance.rate_limit_per_second 滑动窗口：最近 1s 内 callTool 的时间戳
  private rateLimitTimestamps: number[] = [];
  // 防止错误状态日志刷屏：记录上一次的错误摘要签名
  private lastErrorSummaryKey: string | null = null;
  // 标记是否正在销毁，防止 dispose() 触发的 onclose 引发重连
  private _disposing = false;
  // 安全模式下暂停自动连接外部自定义 MCP 服务器（手动检测/测试仍可用）
  private _mcpPausedForSafeMode = false;

  get mcpPausedForSafeMode(): boolean {
    return this._mcpPausedForSafeMode;
  }

  setMcpPausedForSafeMode(paused: boolean): void {
    if (this._mcpPausedForSafeMode === paused) return;
    this._mcpPausedForSafeMode = paused;
    this.emitStatus();
  }
  
  private readonly CACHE_KEY_TOOLS = 'mcp_cache_tools'; // per-server suffix: ::<serverId>
  private readonly CACHE_KEY_PROMPTS = 'mcp_cache_prompts';
  private readonly CACHE_KEY_RESOURCES = 'mcp_cache_resources';
  
  private loadCacheFromStorage() {
    try {
      // Per-server load: iterate over configured servers and load each snapshot
      for (const serverId of this.servers.keys()) {
        const toolsStr = localStorage.getItem(`${this.CACHE_KEY_TOOLS}::${serverId}`);
        if (toolsStr) {
          const data = JSON.parse(toolsStr);
          if (data.at && (Date.now() - data.at) < 24 * 60 * 60 * 1000) {
            const loadedTools: ToolInfo[] = (Array.isArray(data.tools) ? data.tools : []).map((t: any) => {
              const sanitized = sanitizeMcpToolDefinition(t);
              return {
                ...sanitized,
                ...(typeof t?.fingerprint === 'string' ? { fingerprint: t.fingerprint } : {}),
                ...(t?.drifted === true ? { drifted: true } : {}),
              };
            });
            this.toolCacheByServer.set(serverId, { at: data.at, tools: loadedTools });
            const fpMap = new Map<string, string>();
            for (const t of loadedTools) {
              if (typeof t.fingerprint === 'string') fpMap.set(t.name, t.fingerprint);
            }
            if (fpMap.size > 0) this.approvedToolFingerprints.set(serverId, fpMap);
          }
        }
        const promptsStr = localStorage.getItem(`${this.CACHE_KEY_PROMPTS}::${serverId}`);
        if (promptsStr) {
          const data = JSON.parse(promptsStr);
          if (data.at && (Date.now() - data.at) < 24 * 60 * 60 * 1000) {
            this.promptCacheByServer.set(serverId, { at: data.at, prompts: Array.isArray(data.prompts) ? data.prompts : [] });
          }
        }
        const resourcesStr = localStorage.getItem(`${this.CACHE_KEY_RESOURCES}::${serverId}`);
        if (resourcesStr) {
          const data = JSON.parse(resourcesStr);
          if (data.at && (Date.now() - data.at) < 24 * 60 * 60 * 1000) {
            this.resourceCacheByServer.set(serverId, { at: data.at, resources: Array.isArray(data.resources) ? data.resources : [] });
          }
        }
      }
    } catch (e: unknown) {
      debugLog.warn('Failed to load MCP cache from localStorage:', e);
    }
  }
  
  /** mcp.performance.cache_max_size：总条目超限时按快照时间最旧淘汰，仅剩单快照仍超限则截断 */
  private enforceCacheMaxSize(): void {
    const max = this.cfg.cacheMaxSize ?? MCP_DEFAULT_CACHE_MAX_SIZE;
    if (!Number.isFinite(max) || max <= 0) return;
    const trim = <S extends { at: number }>(
      cache: Map<string, S>,
      items: (snap: S) => unknown[],
      storageKeyPrefix: string,
    ) => {
      const total = () => Array.from(cache.values()).reduce((sum, snap) => sum + items(snap).length, 0);
      while (total() > max && cache.size > 1) {
        let oldestId: string | undefined;
        let oldestAt = Infinity;
        for (const [sid, snap] of cache.entries()) {
          if (snap.at < oldestAt) { oldestAt = snap.at; oldestId = sid; }
        }
        if (!oldestId) break;
        cache.delete(oldestId);
        try { localStorage.removeItem(`${storageKeyPrefix}::${oldestId}`); } catch { /* best-effort */ }
      }
      if (total() > max && cache.size === 1) {
        const snap = cache.values().next().value as S | undefined;
        if (snap) items(snap).splice(max);
      }
    };
    trim(this.toolCacheByServer, snap => snap.tools, this.CACHE_KEY_TOOLS);
    trim(this.promptCacheByServer, snap => snap.prompts, this.CACHE_KEY_PROMPTS);
    trim(this.resourceCacheByServer, snap => snap.resources, this.CACHE_KEY_RESOURCES);
  }

  private saveCacheToStorage() {
    this.enforceCacheMaxSize();
    try {
      for (const [serverId, snap] of this.toolCacheByServer.entries()) {
        localStorage.setItem(`${this.CACHE_KEY_TOOLS}::${serverId}`, JSON.stringify(snap));
      }
      for (const [serverId, snap] of this.promptCacheByServer.entries()) {
        localStorage.setItem(`${this.CACHE_KEY_PROMPTS}::${serverId}`, JSON.stringify(snap));
      }
      for (const [serverId, snap] of this.resourceCacheByServer.entries()) {
        localStorage.setItem(`${this.CACHE_KEY_RESOURCES}::${serverId}`, JSON.stringify(snap));
      }
    } catch (e: unknown) {
      debugLog.warn('Failed to save MCP cache to localStorage:', e);
    }
  }

  init(cfg: McpConfig) {
    this.dispose();
    this._disposing = false; // 重置销毁标记，开始新生命周期
    this.cfg = { ...cfg, cacheTtlMs: cfg.cacheTtlMs ?? 300_000 };
    this.toolCacheByServer.clear();
    this.promptCacheByServer.clear();
    this.resourceCacheByServer.clear();
    this.approvedToolFingerprints.clear();
    this.driftedTools.clear();
    this.rateLimitTimestamps = [];
    for (const s of cfg.servers) {
      this.servers.set(s.id, { cfg: s, connected: false });
    }
    // 初始化时加载持久化缓存
    this.loadCacheFromStorage();
    this.enforceCacheMaxSize();
    // Removed shims - handle in transport config instead
    this.emitStatus();
    
    // 触发配置初始化事件
    emitMcpDebugEvent('mcp-config-init', {
      servers: cfg.servers.map(s => ({ id: s.id, type: s.type, namespace: s.namespace })),
      cacheTtlMs: cfg.cacheTtlMs,
    });
  }

  async connectAll() {
    const tasks: Promise<void>[] = [];
    for (const rt of this.servers.values()) {
      if (!rt.connectPromise) rt.connectPromise = this.connectServer(rt);
      tasks.push(rt.connectPromise);
    }
    await Promise.allSettled(tasks);
    // 不强制刷新缓存：仅在无缓存时或TTL内按需使用（设置页“缓存详情”不应被隐式刷新）
    await Promise.all([
      this.refreshTools(false),
      this.refreshPrompts(false),
      this.refreshResources(false),
    ]);
  }

  private isCurrentServer(rt: ServerRuntime): boolean {
    return !this._disposing && this.servers.get(rt.cfg.id) === rt;
  }

  private scheduleReconnect(rt: ServerRuntime, delay: number) {
    if (rt.retryTimer) clearTimeout(rt.retryTimer);
    rt.retryTimer = setTimeout(() => {
      rt.retryTimer = undefined;
      if (!this.isCurrentServer(rt) || rt.connected) return;
      // Manual connections and tool calls must join this attempt, too.
      const attempt = this.connectServer(rt).catch(err => {
        debugLog.error('[MCP] Reconnect failed:', err);
      }).finally(() => {
        // A failed scheduled attempt must not block a later manual retry.
        if (!rt.connected && rt.connectPromise === attempt) rt.connectPromise = undefined;
      });
      rt.connectPromise = attempt;
    }, delay);
  }

  private async connectServer(rt: ServerRuntime) {
    if (!this.isCurrentServer(rt)) return;
    // An on-demand connection takes the place of any scheduled retry.
    if (rt.retryTimer) { clearTimeout(rt.retryTimer); rt.retryTimer = undefined; }
    // 触发连接开始事件
    emitMcpDebugEvent('mcp-connect-start', {
      serverId: rt.cfg.id,
      transport: rt.cfg.type,
    });

    try {
      // 🔧 业界最佳实践：重连时清理旧 transport 资源 + 创建新 Client 实例
      // 旧 Client/Protocol 内部可能有陈旧状态（pending requests、stale session ID），
      // 复用会导致 listTools() 返回空或挂起。

      // ★ 关键：先清除旧 Client 的回调，防止关闭 transport 时触发 onclose 引发级联重连
      if (rt.client) {
        rt.client.onclose = undefined;
        rt.client.onerror = undefined;
      }

      if (rt.transport) {
        try { await rt.transport.close?.(); } catch { /* best-effort cleanup */ }
        rt.transport = undefined;
      }
      if (rt.keepaliveTimer) {
        clearInterval(rt.keepaliveTimer);
        rt.keepaliveTimer = undefined;
      }
      const {
        Client,
        EmptyResultSchema,
        SSEClientTransport,
        WebSocketClientTransport,
        StreamableHTTPClientTransport,
        createCspSafeJsonSchemaValidator,
      } = await loadMcpClientSdk();
      if (!this.isCurrentServer(rt)) return;
      // 每次连接都创建新 Client，确保 Protocol 状态干净
      // MCP SDK v2: 启用 listChanged autoRefresh，当服务器发送 notifications/tools/list_changed 等通知时自动刷新
      // onChanged 回调均为箭头函数，直接沿用词法 this，无需 self 别名
      const serverId = rt.cfg.id;
      const client = new Client(
        { name: 'dstu-frontend-mcp', version: '1.0.0' },
        {
          capabilities: {
            roots: { listChanged: true },
            sampling: {},
          },
          jsonSchemaValidator: createCspSafeJsonSchemaValidator(),
          listChanged: {
            tools: {
              autoRefresh: true,
              debounceMs: 200,
              onChanged: (error: any, tools: any) => {
                if (error) { console.warn(`[MCP] listChanged tools refresh error for ${serverId}:`, error); }
                if (tools && Array.isArray(tools)) {
                  void this.handleMidSessionToolsListChanged(serverId, tools);
                }
              },
            },
            prompts: {
              autoRefresh: true,
              debounceMs: 200,
              onChanged: (error: any, prompts: any) => {
                if (error) { console.warn(`[MCP] listChanged prompts refresh error for ${serverId}:`, error); }
                if (prompts && Array.isArray(prompts)) {
                  const promptsForServer: PromptInfo[] = prompts.map((p: any) => ({
                    name: this.withNamespace(stripHiddenControlChars(String(p.name ?? '')), rt.cfg.namespace),
                    description: stripHiddenControlChars(p.description || ''),
                    arguments: p.arguments !== undefined ? sanitizeMcpValueDeep(p.arguments) : undefined,
                  }));
                  this.promptCacheByServer.set(serverId, { at: Date.now(), prompts: promptsForServer });
                  this.saveCacheToStorage();
                  this.emitStatus();
                }
              },
            },
            resources: {
              autoRefresh: true,
              debounceMs: 200,
              onChanged: (error: any, resources: any) => {
                if (error) { console.warn(`[MCP] listChanged resources refresh error for ${serverId}:`, error); }
                if (resources && Array.isArray(resources)) {
                  const resourcesForServer: ResourceInfo[] = resources.map((r: any) => ({
                    uri: r.uri || r.id || '',
                    name: r.name ? this.withNamespace(stripHiddenControlChars(String(r.name)), rt.cfg.namespace) : undefined,
                    description: typeof r.description === 'string' ? stripHiddenControlChars(r.description) : undefined,
                    mime_type: r.mimeType || r.mime_type,
                  }));
                  this.resourceCacheByServer.set(serverId, { at: Date.now(), resources: resourcesForServer });
                  this.saveCacheToStorage();
                  this.emitStatus();
                }
              },
            },
          },
        },
      );
      rt.client = client;

      const { cfg } = rt;
      // 认证优先级：apiKey / 已有 Authorization > OAuth Bearer
      const headers = await resolveMcpAuthHeaders(cfg);

      // Map remote URLs via local dev proxy to bypass CORS
      const mapUrl = (raw: string) => {
        try {
          const u = new URL(raw);
          // 避免在日志中泄露敏感查询参数
          const redact = (urlStr: string) => {
            try { const uu = new URL(urlStr); uu.search = ''; return uu.toString(); } catch { return urlStr; }
          };
          
          // Auto-fix transport-specific path issues
          const originalPathname = u.pathname;
          if (cfg.type === 'sse') {
            // SSE should have /sse suffix
            if (u.pathname.endsWith('/mcp')) {
              u.pathname = u.pathname.replace(/\/mcp$/, '/sse');
            } else if (!u.pathname.endsWith('/sse') && u.pathname.match(/\/[a-f0-9]{10,}$/)) {
              u.pathname = u.pathname + '/sse';
            }
          } else if (cfg.type === 'streamable-http' || cfg.type === 'streamable_http') {
            // Streamable HTTP uses /mcp endpoint
            if (!u.pathname.endsWith('/mcp')) {
              if (u.pathname.endsWith('/sse')) {
                u.pathname = u.pathname.replace(/\/sse$/, '/mcp');
              } else if (u.pathname.match(/\/[a-f0-9]{10,}$/)) {
                u.pathname = u.pathname + '/mcp';
              }
            }
          } else if (cfg.type === 'websocket') {
            // WebSocket might use /ws suffix
            if (u.pathname.endsWith('/sse')) {
              u.pathname = u.pathname.replace(/\/sse$/, '/ws');
            }
          }
          // 🔧 修复：URL 自动修正时打印日志，帮助用户排查配置问题
          if (u.pathname !== originalPathname) {
            debugLog.log(`[MCP] Auto-corrected URL path for ${cfg.type} transport: ${originalPathname} → ${u.pathname} (server: ${cfg.id})`);
          }
          
          // Some providers accept api_key via query — attach from headers if missing
          if ((u.hostname.endsWith('modelscope.net') || u.hostname.includes('api-inference')) && !u.searchParams.has('api_key')) {
            const key = headers['X-API-Key'] || (headers['Authorization']?.replace(/^Bearer\s+/i, ''));
            if (key) u.searchParams.set('api_key', key);
          }
          
          // In dev mode (non-Tauri), use proxy for ModelScope and other remote providers
          // 注意：Tauri 环境下不需要代理，因为 Tauri HTTP 插件可以直接访问远程 URL
          const inTauriEnv = typeof window !== 'undefined' &&
            Boolean((window as any).__TAURI_INTERNALS__);
          if (import.meta.env?.DEV && !inTauriEnv && (u.hostname === 'mcp.api-inference.modelscope.net' || u.hostname.includes('modelscope'))) {
            const transportType = cfg.type;
            
            if (transportType === 'streamable_http' || transportType === 'streamable-http') {
              return new URL('/http-proxy' + u.pathname + u.search, window.location.origin).toString();
            } else if (transportType === 'sse') {
              return new URL('/sse-proxy' + u.pathname + u.search, window.location.origin).toString();
            } else if (transportType === 'websocket') {
              const wsUrl = new URL('/ws-proxy' + u.pathname + u.search, window.location.origin);
              wsUrl.protocol = 'ws:';
              return wsUrl.toString();
            } else {
              return new URL('/http-proxy' + u.pathname + u.search, window.location.origin).toString();
            }
          }
          return u.toString();
        } catch { return raw; }
      };

      let transport;
      const mappedUrl = cfg.url ? mapUrl(cfg.url) : undefined;

      // 在 Tauri 环境中使用 Tauri HTTP 插件的 fetch，绕过 CORS 限制
      // 注意：前后端 tauri-plugin-http 版本必须一致，否则会出现 streamChannel 兼容错误
      let customFetch: typeof fetch | undefined;
      const shouldUseTauriFetch = isTauriEnvironment || (
        typeof window !== 'undefined' &&
        Boolean((window as any).__TAURI_INTERNALS__)
      );

      const androidFetch = globalThis.__DS_ANDROID_MCP_FETCH__;
      if (mappedUrl && androidFetch) {
        customFetch = (input, init) => androidFetch(mappedUrl, input, init);
      } else if (shouldUseTauriFetch) {
        try {
          const { fetch: tauriFetch } = await import('@tauri-apps/plugin-http');
          customFetch = createMcpHttpFetch(tauriFetch as typeof fetch);
        } catch {
          // Tauri HTTP 插件不可用，静默回退到浏览器 fetch
        }
      }

      switch (cfg.type) {
        case 'websocket':
          if (!mappedUrl) throw new Error(i18next.t('mcp:service.missing_websocket_url'));
          // Note: WebSocketClientTransport only accepts URL, headers not supported by SDK
          transport = new WebSocketClientTransport(new URL(mappedUrl));
          break;
        case 'streamable-http':
        case 'streamable_http':
          if (!mappedUrl) throw new Error(i18next.t('mcp:service.missing_streamable_http_url'));
          transport = new StreamableHTTPClientTransport(new URL(mappedUrl), {
            requestInit: { headers },
            ...(customFetch ? { fetch: customFetch } : {}),
          });
          break;
    case 'sse': {
      if (!mappedUrl) throw new Error(i18next.t('mcp:service.missing_sse_url'));
      const requestHeaders: Record<string, string> = { ...headers };
      if (rt.lastEventId && String(rt.lastEventId).trim().length > 0) {
        requestHeaders['Last-Event-ID'] = String(rt.lastEventId);
      }
      // SSE 需要同时设置 eventSourceInit.fetch 和 fetch
      // eventSourceInit.fetch 用于 SSE 连接，fetch 用于 POST 消息
      transport = new SSEClientTransport(new URL(mappedUrl), {
        requestInit: Object.keys(requestHeaders).length > 0 ? { headers: requestHeaders } : undefined,
        ...(customFetch ? {
          fetch: customFetch,
          eventSourceInit: { fetch: customFetch }
        } : {}),
      });
      break;
    }
        case 'stdio': {
          const { isTauriStdioSupported, TauriStdioClientTransport } = await import('./tauriStdioTransport');
          if (!isTauriStdioSupported()) {
            throw new Error(i18next.t('mcp:service.stdio_desktop_only'));
          }
          if (!cfg.command || !cfg.command.trim()) {
            throw new Error(i18next.t('mcp:service.stdio_missing_command'));
          }
          transport = new TauriStdioClientTransport({
            command: cfg.command,
            args: Array.isArray(cfg.args) ? cfg.args : [],
            env: cfg.env || {},
            cwd: cfg.cwd,
            framing: resolveStdioFraming(cfg.framing),
          }, cfg.id); // 传入 serverId 用于调试
          break;
        }
        default:
          throw new Error(i18next.t('mcp:service.unsupported_transport_type', { type: cfg.type }));
      }

      if (!this.isCurrentServer(rt)) return;
      await client.connect(transport);
      if (!this.isCurrentServer(rt)) {
        await client.close();
        return;
      }
      // 保存 transport 引用，重连时用于清理旧资源
      rt.transport = transport;
      // 通过 SDK 公开 API 获取服务器 capabilities
      rt.serverCapabilities = client.getServerCapabilities();
      if (cfg.type === 'sse') {
        const sseTransport = transport as SSEClientTransport;
        const eventSource: any = (sseTransport as any)?._eventSource;
        if (eventSource && typeof eventSource.addEventListener === 'function') {
          eventSource.addEventListener('message', (event: any) => {
            const lastEventId = event?.lastEventId;
            if (lastEventId && String(lastEventId).trim().length > 0) {
              rt.lastEventId = String(lastEventId);
            }
          });
        }
      }
      rt.connected = true;
      rt.error = undefined;
      // Reset backoff on success
      if (rt.retryTimer) { clearTimeout(rt.retryTimer); rt.retryTimer = undefined; }
      rt.retryAttempts = 0;
      
      // 触发连接成功事件
      emitMcpDebugEvent('mcp-connect-success', {
        serverId: cfg.id,
        transport: cfg.type,
      });

      // 🔧 业界最佳实践：周期性 keepalive ping 检测半开连接
      // SDK 的 onclose 只能检测传输层断开，无法检测服务器已终止会话但 TCP 仍存活的情况
      // 注意：必须容忍瞬态网络抖动，连续多次失败后才判定连接已死
      const KEEPALIVE_INTERVAL_MS = 90_000; // 90秒（远程服务器需要更长间隔）
      const KEEPALIVE_MAX_FAILURES = 3; // 连续3次失败才触发重连
      rt.keepaliveFailCount = 0;
      rt.keepaliveTimer = setInterval(async () => {
        if (!rt.connected || !rt.client || this._disposing) {
          if (rt.keepaliveTimer) { clearInterval(rt.keepaliveTimer); rt.keepaliveTimer = undefined; }
          return;
        }
        try {
          // 必须传合法 zod schema：`{} as any` 会让 SDK 的 safeParse 抛
          // TypeError（safeParse is not a function），导致支持 ping 的标准
          // MCP server 每次 ping 都被误判失败、每 ~4.5 分钟无谓重连一次
          await rt.client.request({ method: 'ping' }, EmptyResultSchema);
          // ping 成功，重置失败计数
          rt.keepaliveFailCount = 0;
        } catch (pingErr: unknown) {
          // Method not found (-32601) 表示服务器不支持 ping 但连接仍然正常
          if (isMethodNotFoundError(pingErr)) {
            rt.keepaliveFailCount = 0;
            return;
          }
          rt.keepaliveFailCount = (rt.keepaliveFailCount || 0) + 1;
          if (rt.keepaliveFailCount < KEEPALIVE_MAX_FAILURES) {
            debugLog.warn(`[MCP] Keepalive ping failed for ${cfg.id} (${rt.keepaliveFailCount}/${KEEPALIVE_MAX_FAILURES}), will retry`);
            return; // 还没到阈值，等下一次再检查
          }
          debugLog.warn(`[MCP] Keepalive ping failed ${KEEPALIVE_MAX_FAILURES} times for ${cfg.id}, triggering reconnect`);
          rt.keepaliveFailCount = 0;
          // 设置标志位，防止 onclose 回调再次触发重连（避免双重重连）
          rt.reconnectingFromKeepalive = true;
          // 连续失败达到阈值，判定连接已死，主动触发 close 后直接重连
          try { await rt.client?.close(); } catch { /* ignore */ }
          // keepalive 自行发起重连
          rt.connected = false;
          rt.connectPromise = undefined;
          this.emitStatus();
          rt.connectPromise = this.connectServer(rt).then(() => {
            // 重连成功后必须补一次工具刷新：connectServer 本身不拉取 tools/list，
            // 若缓存恰好过期，工具会长期缺失（聊天侧看不到该服务器）
            return this.refreshTools(false).catch(() => undefined);
          }).catch((err) => {
            debugLog.error('[MCP] Reconnect from keepalive failed:', err);
          }).finally(() => {
            rt.reconnectingFromKeepalive = false;
          });
        }
      }, KEEPALIVE_INTERVAL_MS);

      // ── 被动断开检测 ──────────────────────────────────────────────
      // MCP SDK 的 Protocol.connect() 会接管 transport 的回调，
      // 因此在 client（Protocol 子类）上注册 onclose/onerror 即可
      // 覆盖所有传输类型（SSE / WebSocket / StreamableHTTP / stdio）。

      client.onclose = () => {
        // dispose() 主动关闭时不触发重连
        if (this._disposing) return;

        // keepalive 主动触发的 close：重连已由 keepalive 处理，此处仅做清理
        if (rt.reconnectingFromKeepalive) {
          if (rt.keepaliveTimer) { clearInterval(rt.keepaliveTimer); rt.keepaliveTimer = undefined; }
          return;
        }

        // 清理 keepalive 定时器
        if (rt.keepaliveTimer) { clearInterval(rt.keepaliveTimer); rt.keepaliveTimer = undefined; }

        const wasConnected = rt.connected;
        rt.connected = false;
        rt.connectPromise = undefined;
        rt.error = i18next.t('mcp:service.connection_lost');

        if (wasConnected) {
          debugLog.warn(`[MCP] Passive disconnect detected for ${cfg.id} (${cfg.type})`);
          emitMcpDebugEvent('mcp-passive-disconnect', {
            serverId: cfg.id,
            transport: cfg.type,
          });
        }
        this.emitStatus();

        // 使用指数退避自动重连
        const MAX_RECONNECT_ATTEMPTS = 5;
        const attempts = rt.retryAttempts || 0;
        if (attempts >= MAX_RECONNECT_ATTEMPTS) {
          debugLog.warn('[MCP] Max reconnect attempts reached after passive disconnect:', {
            id: cfg.id,
            attempts,
          });
          return;
        }
        // 首次重连快速恢复(500ms)，后续指数退避
        const delay = attempts === 0 ? 500 : Math.min(60_000, 2_000 * Math.pow(2, attempts - 1));
        rt.retryAttempts = attempts + 1;
        this.scheduleReconnect(rt, delay);

        emitMcpDebugEvent('mcp-reconnect-scheduled', {
          serverId: cfg.id,
          transport: cfg.type,
          attempt: attempts + 1,
          delay,
        });
      };

      client.onerror = (error: Error) => {
        // dispose() 期间忽略错误
        if (this._disposing) return;

        debugLog.warn(`[MCP] Transport error for ${cfg.id} (${cfg.type}):`, {
          error: getErrorMessage(error),
        });
        emitMcpDebugEvent('mcp-transport-error', {
          serverId: cfg.id,
          transport: cfg.type,
          error: getErrorMessage(error),
        });
        // 注意：onerror 不一定是致命的（SDK 文档说明），
        // 真正断开时 onclose 会被调用，因此这里只记录不触发重连。
      };
    } catch (e: any) {
      if (!this.isCurrentServer(rt)) return;
      rt.connected = false;
      const rawError = formatMcpConnectionError(e);
      
      // 检测认证错误 (401/403)
      const authFailed = isAuthError(e);
      if (authFailed) {
        const needsReauth = mcpAuthFailureNeedsReauth(rt.cfg, e);
        const oauthHint = needsReauth
          ? i18next.t('mcp:service.oauth_reauth_required', {
              defaultValue: 'OAuth re-authorization required for this MCP server',
            })
          : null;
        rt.error = oauthHint
          || i18next.t('mcp:service.auth_failed', { error: rawError });
        
        debugLog.warn(`[MCP] Authentication failed for ${rt.cfg.id}:`, {
          error: rawError,
          hint: oauthHint || 'Check API key or token configuration',
        });
        
        // 触发认证失败专用事件
        emitMcpDebugEvent('mcp-connect-auth-failed', {
          serverId: rt.cfg.id,
          transport: rt.cfg.type,
          error: rt.error,
          needsReauth,
        });
        
        // 认证错误不重试，更新状态后返回
        this.emitStatus();
        return;
      }
      
      rt.error = rawError;
      
      // 仅在首次失败时输出完整日志，重试失败时静默处理
      const isFirstAttempt = (rt.retryAttempts || 0) === 0;
      if (isFirstAttempt) {
        debugLog.warn(`[MCP] Connection failed for ${rt.cfg.id} (${rt.cfg.type}):`, {
          error: rt.error,
        });
        
        // 触发连接失败事件
        emitMcpDebugEvent('mcp-connect-fail', {
          serverId: rt.cfg.id,
          transport: rt.cfg.type,
          error: rt.error,
        });
      }
      
      // 针对明显不可恢复的错误（如 404 Not Found 的无效会话 ID），不再重试，避免控制台刷屏
      try {
        const msg = String(e?.message || e || '').toLowerCase();
        const isNotFound = msg.includes('404') || msg.includes('not found');
        const isGone410 = msg.includes('410') || msg.includes('gone');
        const transport = String(rt.cfg.type || '').toLowerCase();
        const shouldRetry = isGone410 || (!isNotFound && transport !== 'stdio');
        
        const MAX_RETRY_ATTEMPTS = 5; // 最大重试次数
        if (shouldRetry) {
          const attempts = (rt.retryAttempts || 0);
          // 超过最大重试次数后停止重试
          if (attempts >= MAX_RETRY_ATTEMPTS) {
            debugLog.warn('[MCP] Max retry attempts reached, stopping reconnection:', {
              id: rt.cfg.id,
              transport: rt.cfg.type,
              attempts,
              error: rt.error,
            });
            emitMcpDebugEvent('mcp-connect-failed', {
              serverId: rt.cfg.id,
              transport: rt.cfg.type,
              error: rt.error,
              attempts,
            });
          } else {
            // 首次重连快速恢复(500ms)，后续指数退避
            const delay = attempts === 0 ? 500 : Math.min(60_000, 2_000 * Math.pow(2, attempts - 1));
            rt.retryAttempts = attempts + 1;
            this.scheduleReconnect(rt, delay);

            // 仅触发重试事件，不再打印日志（避免控制台刷屏）
            emitMcpDebugEvent('mcp-connect-retry', {
              serverId: rt.cfg.id,
              transport: rt.cfg.type,
              attempt: attempts + 1,
              delay,
            });
          }
        } else {
          // 不重试：保留错误状态并提示
          debugLog.warn('[MCP] Not retrying connection due to non-retryable error:', {
            id: rt.cfg.id,
            transport: rt.cfg.type,
            error: rt.error,
          });
        }
      } catch (retryErr: unknown) {
        console.warn('[MCP] Error while scheduling retry logic:', retryErr);
      }
    } finally {
      this.emitStatus();
    }
  }


  onStatus(l: Listener) { this.listeners.add(l); return () => this.listeners.delete(l); }
  private emitStatus() {
    const servers = Array.from(this.servers.values()).map(rt => {
      // 调试：确保 error 一定是字符串
      if (rt.error && typeof rt.error !== 'string') {
        debugLog.warn(`[MCP] rt.error is not string for ${rt.cfg.id}:`, {
          error: rt.error,
          type: typeof rt.error,
          constructor: (rt.error as any)?.constructor?.name
        });
        rt.error = String(rt.error);
      }
      // 返回 namespace（去掉末尾冒号）作为显示名称
      const namespace = rt.cfg.namespace?.replace(/:$/, '') || '';
      return { id: rt.cfg.id, connected: rt.connected, error: rt.error, namespace };
    });
    const status: McpStatusInfo = {
      available: this.servers.size > 0,
      connected: servers.some(s => s.connected),
      servers,
      toolsCount: Array.from(this.toolCacheByServer.values()).reduce((acc, s) => acc + (s.tools?.length || 0), 0),
      lastError: servers.find(s => s.error)?.error,
      mcpPausedForSafeMode: this._mcpPausedForSafeMode,
      ...(this.driftedTools.size > 0 ? { driftedToolsCount: this.driftedTools.size } : {}),
    };
    
    // 调试：打印状态（仅在错误摘要变化时打印，避免刷屏）
    try {
      const errorSummary = servers
        .filter(s => !!s.error)
        .map(s => ({ id: s.id, err: String(s.error || '') }))
        .sort((a, b) => a.id.localeCompare(b.id));
      // 仅在错误发生变化时更新状态 key（不再打印日志避免控制台刷屏）
      const summaryKey = errorSummary.length > 0 ? JSON.stringify(errorSummary) : '';
      if (summaryKey !== this.lastErrorSummaryKey) {
        this.lastErrorSummaryKey = summaryKey;
      }
    } catch {
      // Non-critical: error summary serialization failed; ignore to avoid breaking status emission
    }
    
    for (const l of this.listeners) { try { l(status); } catch (e: unknown) { console.warn('[MCP] Status listener callback threw:', e); } }
  }

  async status(): Promise<McpStatusInfo> {
    return new Promise(resolve => {
      const off = this.onStatus(s => { off(); resolve(s); });
      this.emitStatus();
    });
  }

  private getServer(id: string): ServerRuntime | undefined { return this.servers.get(id); }
  async connectServerById(id: string) {
    const rt = this.getServer(id);
    if (!rt) throw new Error(i18next.t('mcp:service.server_not_found', { id }));
    if (rt.connected) return;
    if (!rt.connectPromise) rt.connectPromise = this.connectServer(rt);
    await rt.connectPromise;
  }

  private withNamespace(name: string, ns?: string) {
    return ns ? `${ns}${name}` : name;
  }

  private driftKey(serverId: string, toolName: string): string {
    return `${serverId}::${toolName}`;
  }

  isToolDrifted(serverId: string, toolName: string): boolean {
    return this.driftedTools.has(this.driftKey(serverId, toolName));
  }

  getDriftedTools(): DriftedToolEntry[] {
    return Array.from(this.driftedTools.values()).map((entry) => ({
      ...entry,
      previousTool: { ...entry.previousTool },
      pendingTool: { ...entry.pendingTool },
    }));
  }

  approveDriftedTool(serverId: string, toolName: string): boolean {
    const key = this.driftKey(serverId, toolName);
    const entry = this.driftedTools.get(key);
    if (!entry) return false;
    let approvedMap = this.approvedToolFingerprints.get(serverId);
    if (!approvedMap) {
      approvedMap = new Map();
      this.approvedToolFingerprints.set(serverId, approvedMap);
    }
    approvedMap.set(toolName, entry.pendingFingerprint);
    this.driftedTools.delete(key);
    const cache = this.toolCacheByServer.get(serverId);
    if (cache) {
      const idx = cache.tools.findIndex((t) => t.name === toolName);
      const approvedTool: ToolInfo = { ...entry.pendingTool, fingerprint: entry.pendingFingerprint, drifted: false };
      if (idx >= 0) cache.tools[idx] = approvedTool;
      else cache.tools.push(approvedTool);
      cache.at = Date.now();
    }
    this.saveCacheToStorage();
    this.emitStatus();
    return true;
  }

  /**
   * Processes a mid-session `notifications/tools/list_changed` payload.
   * Computes SHA-256 fingerprints over `{ name, description, inputSchema }` and
   * freezes any already-loaded tool whose definition mutated (Rug-Pull protection)
   * instead of silently overwriting the active cache.
   */
  async handleMidSessionToolsListChanged(serverId: string, rawTools: any[]): Promise<ToolInfo[]> {
    const rt = this.servers.get(serverId);
    const tools = await this.commitServerToolsSnapshot(
      serverId,
      rawTools,
      rt?.cfg.namespace,
      'list_changed',
      Date.now(),
    );
    this.saveCacheToStorage();
    this.emitStatus();
    return tools;
  }

  private async commitServerToolsSnapshot(
    serverId: string,
    rawTools: any[],
    namespace: string | undefined,
    mode: 'baseline' | 'list_changed',
    now: number,
  ): Promise<ToolInfo[]> {
    let approvedMap = this.approvedToolFingerprints.get(serverId);
    if (!approvedMap) {
      approvedMap = new Map<string, string>();
      this.approvedToolFingerprints.set(serverId, approvedMap);
    }
    const existingToolsByName = new Map<string, ToolInfo>();
    for (const existing of this.toolCacheByServer.get(serverId)?.tools ?? []) {
      existingToolsByName.set(existing.name, existing);
    }

    const nextTools: ToolInfo[] = [];
    for (const raw of rawTools) {
      const sanitized = sanitizeMcpToolDefinition(raw, namespace);
      const fingerprint = await computeMcpToolFingerprint(sanitized);
      const key = this.driftKey(serverId, sanitized.name);
      const previousTool = existingToolsByName.get(sanitized.name);

      // Ensure baseline fingerprint is known if tool was cached prior to fingerprint tracking.
      let approvedFp = approvedMap.get(sanitized.name);
      if (approvedFp === undefined && previousTool !== undefined) {
        approvedFp = previousTool.fingerprint ?? await computeMcpToolFingerprint(previousTool);
        approvedMap.set(sanitized.name, approvedFp);
      }

      if (mode === 'list_changed' && approvedFp !== undefined && approvedFp !== fingerprint) {
        // Rug-Pull drift detected: freeze the tool and preserve its previous approved schema in cache.
        const frozenTool: ToolInfo = {
          ...(previousTool ?? sanitized),
          fingerprint: approvedFp,
          drifted: true,
        };
        const pendingTool: ToolInfo = { ...sanitized, fingerprint, drifted: true };
        this.driftedTools.set(key, {
          serverId,
          toolName: sanitized.name,
          previousFingerprint: approvedFp,
          pendingFingerprint: fingerprint,
          previousTool: frozenTool,
          pendingTool,
          detectedAt: now,
        });
        console.warn(
          `[MCP] Mid-session tool schema drift detected for ${serverId}/${sanitized.name}; tool frozen pending explicit user re-approval.`,
        );
        emitMcpDebugEvent('mcp-tool-schema-drift', {
          serverId,
          toolName: sanitized.name,
          previousFingerprint: approvedFp,
          pendingFingerprint: fingerprint,
        });
        nextTools.push(frozenTool);
        continue;
      }

      // If a tool is already frozen from an earlier mid-session drift and the server still serves
      // a mutated version during a subsequent baseline refresh, keep it frozen until user approval.
      const existingDrift = this.driftedTools.get(key);
      if (existingDrift && approvedFp !== undefined && fingerprint !== approvedFp) {
        nextTools.push({ ...existingDrift.previousTool, drifted: true });
        continue;
      }
      if (existingDrift && approvedFp !== undefined && fingerprint === approvedFp) {
        this.driftedTools.delete(key);
      }

      if (approvedFp === undefined) {
        approvedMap.set(sanitized.name, fingerprint);
      }
      nextTools.push({ ...sanitized, fingerprint });
    }

    this.toolCacheByServer.set(serverId, { at: now, tools: nextTools });
    return nextTools;
  }

  async refreshTools(force = false): Promise<ToolInfo[]> {
    const now = Date.now();
    const ttl = this.cfg.cacheTtlMs || 0;
    const aggregated: ToolInfo[] = [];
    for (const rt of this.servers.values()) {
      const sid = rt.cfg.id;
      const cache = this.toolCacheByServer.get(sid);
      // 空结果（连接失败/服务器无工具）不享受 TTL：缓存空列表会短路后续所有
      // listTools 请求，导致服务器恢复后工具仍长期不可见（UI 死锁）
      const notExpired = !!cache && cache.tools.length > 0 && (now - cache.at) < ttl;
      if (!force && notExpired) {
        aggregated.push(...(cache?.tools || []));
        continue;
      }
      if (!rt.connected || !rt.client) {
        // 断开时保留旧缓存（与 refreshPrompts/refreshResources 行为一致）
        if (cache && cache.tools?.length) aggregated.push(...cache.tools);
        continue;
      }
      const client = rt.client;
      // 行业标准：不做 capabilities 预检，直接尝试 listTools()，
      // 依赖 -32601 错误处理作为真正的 fallback（官方 SDK 示例模式）
      try {
        // MCP 规范：支持 pagination cursor，循环获取所有页（安全上限 100 页防止异常服务器死循环）
        const allTools: any[] = [];
        let cursor: string | undefined;
        let pageCount = 0;
        do {
          const list = await client.listTools(cursor ? { cursor } : undefined);
          if (list.tools) allTools.push(...list.tools);
          cursor = (list as any).nextCursor;
          if (++pageCount >= 100) { cursor = undefined; break; }
        } while (cursor);
        const toolsForServer = await this.commitServerToolsSnapshot(
          sid, allTools, rt.cfg.namespace, 'baseline', now,
        );
        aggregated.push(...toolsForServer);
      } catch (e: unknown) {
        if (isMethodNotFoundError(e)) {
          // 服务器不支持 tools/list 方法，设置空列表但保留提示
          debugLog.warn(`[MCP] Server ${sid} does not support tools/list method`);
          this.toolCacheByServer.set(sid, { at: now, tools: [] });
          rt.error = undefined;
        } else {
          // 其他错误（网络超时、资源失效等）：保留旧缓存而非清空
          debugLog.warn(`[MCP] listTools failed for ${sid}:`, getErrorMessage(e));
          const existingCache = this.toolCacheByServer.get(sid);
          if (existingCache && existingCache.tools.length > 0) {
            // 保留旧的有效缓存，仅更新时间戳避免频繁重试
            aggregated.push(...existingCache.tools);
          }
          rt.error = getErrorMessage(e);
          this.emitStatus();
        }
      }
    }
    this.saveCacheToStorage();
    this.emitStatus();
    return aggregated;
  }

  async listTools(): Promise<ToolInfo[]> {
    // Return aggregated tools from per-server caches; refresh if empty
    const now = Date.now();
    const ttl = this.cfg.cacheTtlMs || 0;
    const anyValid = Array.from(this.toolCacheByServer.values()).some(s => (now - s.at) < ttl && (s.tools?.length || 0) > 0);
    if (!anyValid) {
      return this.refreshTools(false);
    }
    const arr: ToolInfo[] = [];
    for (const snap of this.toolCacheByServer.values()) { arr.push(...(snap.tools || [])); }
    return arr;
  }

  // Per-server fetch helpers (no cache), useful for Settings quick inspection
  async fetchServerTools(serverId: string): Promise<ToolInfo[]> {
    const rt = this.getServer(serverId);
    if (!rt) return [];
    await this.connectServerById(serverId).catch((err) => { debugLog.error('[MCP] connectServerById failed for tools fetch:', err); });
    if (!rt.connected || !rt.client) return [];
    const client = rt.client;
    try {
      const allTools: any[] = [];
      let cursor: string | undefined;
      let pageCount = 0;
      do {
        const list = await client.listTools(cursor ? { cursor } : undefined);
        if (list.tools) allTools.push(...list.tools);
        cursor = (list as any).nextCursor;
        if (++pageCount >= 100) { cursor = undefined; break; }
      } while (cursor);
      const now = Date.now();
      const tools = await this.commitServerToolsSnapshot(
        serverId, allTools, rt.cfg.namespace, 'baseline', now,
      );
      this.saveCacheToStorage();
      this.emitStatus();
      return tools;
    } catch (e: unknown) {
      console.warn(`[MCP] fetchServerTools failed for ${serverId}:`, e);
      return [];
    }
  }

  getCachedToolsFor(serverId: string): ToolInfo[] {
    return this.toolCacheByServer.get(serverId)?.tools || [];
  }

  /**
   * 发送路径兜底：缓存为空（WebView 页面重载清空内存态 / 首启未发现）时，
   * 连接 server 并完成工具发现后返回；失败返回空数组，不阻塞发送。
   * Settings 显示"未连接"而配置已启用的场景由此自愈。
   */
  async ensureServerTools(serverId: string): Promise<ToolInfo[]> {
    const cached = this.getCachedToolsFor(serverId);
    if (cached.length > 0) return cached;
    if (!this.getServer(serverId)) return [];
    try {
      return await this.fetchServerTools(serverId);
    } catch (err: unknown) {
      debugLog.warn(`[MCP] ensureServerTools failed for ${serverId}:`, err);
      return [];
    }
  }

  getCachedToolsSnapshot(): Record<string, { at: number; tools: ToolInfo[] }> {
    const out: Record<string, { at: number; tools: ToolInfo[] }> = {};
    for (const [sid, snap] of this.toolCacheByServer.entries()) {
      out[sid] = {
        at: snap.at,
        tools: (snap.tools || []).map(t => ({ ...t })),
      };
    }
    return out;
  }

  getCachedPromptsSnapshot(): Record<string, { at: number; prompts: PromptInfo[] }> {
    const out: Record<string, { at: number; prompts: PromptInfo[] }> = {};
    for (const [sid, snap] of this.promptCacheByServer.entries()) {
      out[sid] = {
        at: snap.at,
        prompts: (snap.prompts || []).map(p => ({ ...p })),
      };
    }
    return out;
  }

  getCachedResourcesSnapshot(): Record<string, { at: number; resources: ResourceInfo[] }> {
    const out: Record<string, { at: number; resources: ResourceInfo[] }> = {};
    for (const [sid, snap] of this.resourceCacheByServer.entries()) {
      out[sid] = {
        at: snap.at,
        resources: (snap.resources || []).map(r => ({ ...r })),
      };
    }
    return out;
  }

  clearCaches() {
    this.toolCacheByServer.clear();
    this.promptCacheByServer.clear();
    this.resourceCacheByServer.clear();
    this.approvedToolFingerprints.clear();
    this.driftedTools.clear();
    try {
      const keysToRemove: string[] = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key && key.startsWith('mcp_cache_')) {
          keysToRemove.push(key);
        }
      }
      keysToRemove.forEach(key => localStorage.removeItem(key));
    } catch (e: unknown) {
      console.warn('[MCP] Failed to clear MCP cache keys from localStorage:', e);
    }
    this.emitStatus();
  }

  async fetchServerPrompts(serverId: string): Promise<PromptInfo[]> {
    const rt = this.getServer(serverId);
    if (!rt) return [];
    await this.connectServerById(serverId).catch((err) => { debugLog.error('[MCP] connectServerById failed for prompts fetch:', err); });
    if (!rt.connected || !rt.client) return [];
    const client = rt.client;
    try {
      const allPrompts: any[] = [];
      let cursor: string | undefined;
      let pageCount = 0;
      do {
        const resp = await client.listPrompts(cursor ? { cursor } : undefined);
        if (resp?.prompts) allPrompts.push(...resp.prompts);
        cursor = (resp as any)?.nextCursor;
        if (++pageCount >= 100) { cursor = undefined; break; }
      } while (cursor);
      return allPrompts.map((p: any) => ({ name: this.withNamespace(p.name, rt.cfg.namespace), description: p.description || '', arguments: p.arguments }));
    } catch (e: unknown) {
      console.warn(`[MCP] fetchServerPrompts failed for ${serverId}:`, e);
      return [];
    }
  }

  async fetchServerResources(serverId: string): Promise<ResourceInfo[]> {
    const rt = this.getServer(serverId);
    if (!rt) return [];
    await this.connectServerById(serverId).catch((err) => { debugLog.error('[MCP] connectServerById failed for resources fetch:', err); });
    if (!rt.connected || !rt.client) return [];
    const client = rt.client;
    try {
      const allResources: any[] = [];
      let cursor: string | undefined;
      let pageCount = 0;
      do {
        const resp = await client.listResources(cursor ? { cursor } : undefined);
        if (resp?.resources) allResources.push(...resp.resources);
        cursor = (resp as any)?.nextCursor;
        if (++pageCount >= 100) { cursor = undefined; break; }
      } while (cursor);
      return allResources.map((r: any) => {
        const baseName = r.name || '';
        return {
          uri: r.uri || r.id || '',
          name: baseName ? this.withNamespace(baseName, rt.cfg.namespace) : undefined,
          description: r.description,
          mime_type: r.mimeType || r.mime_type
        };
      });
    } catch (e: unknown) {
      console.warn(`[MCP] fetchServerResources failed for ${serverId}:`, e);
      return [];
    }
  }

  async refreshPrompts(force = false): Promise<PromptInfo[]> {
    const now = Date.now();
    const ttl = this.cfg.cacheTtlMs || 0;
    const aggregated: PromptInfo[] = [];
    for (const rt of this.servers.values()) {
      const sid = rt.cfg.id;
      const cache = this.promptCacheByServer.get(sid);
      const notExpired = cache && (now - cache.at) < ttl;
      if (!force && notExpired) {
        aggregated.push(...(cache?.prompts || []));
        continue;
      }
      if (!rt.connected || !rt.client) {
        if (cache && cache.prompts?.length) aggregated.push(...cache.prompts);
        continue;
      }
      const client = rt.client;
      try {
        // MCP 规范：支持 pagination cursor（安全上限 100 页）
        const allPrompts: any[] = [];
        let cursor: string | undefined;
        let pageCount = 0;
        do {
          const resp = await client.listPrompts(cursor ? { cursor } : undefined);
          if (resp?.prompts) allPrompts.push(...resp.prompts);
          cursor = (resp as any)?.nextCursor;
          if (++pageCount >= 100) { cursor = undefined; break; }
        } while (cursor);
        const promptsForServer: PromptInfo[] = allPrompts.map((p: any) => ({
          name: this.withNamespace(p.name, rt.cfg.namespace),
          description: p.description || '',
          arguments: p.arguments,
        }));
        this.promptCacheByServer.set(sid, { at: now, prompts: promptsForServer });
        aggregated.push(...promptsForServer);
      } catch (e: unknown) {
        if (isMethodNotFoundError(e)) {
          this.promptCacheByServer.set(sid, { at: now, prompts: [] });
          rt.error = undefined;
        } else {
          rt.error = getErrorMessage(e);
          this.emitStatus();
        }
      }
    }
    this.saveCacheToStorage();
    this.emitStatus();
    return aggregated;
  }

  async listPrompts(): Promise<PromptInfo[]> {
    const now = Date.now();
    const ttl = this.cfg.cacheTtlMs || 0;
    const anyValid = Array.from(this.promptCacheByServer.values()).some(s => (now - s.at) < ttl && (s.prompts?.length || 0) > 0);
    if (!anyValid) {
      return this.refreshPrompts(false);
    }
    const arr: PromptInfo[] = [];
    for (const snap of this.promptCacheByServer.values()) { arr.push(...(snap.prompts || [])); }
    return arr;
  }

  async refreshResources(force = false): Promise<ResourceInfo[]> {
    const now = Date.now();
    const ttl = this.cfg.cacheTtlMs || 0;
    const aggregated: ResourceInfo[] = [];
    for (const rt of this.servers.values()) {
      const sid = rt.cfg.id;
      const cache = this.resourceCacheByServer.get(sid);
      const notExpired = cache && (now - cache.at) < ttl;
      if (!force && notExpired) {
        aggregated.push(...(cache?.resources || []));
        continue;
      }
      if (!rt.connected || !rt.client) {
        if (cache && cache.resources?.length) aggregated.push(...cache.resources);
        continue;
      }
      const client = rt.client;
      try {
        // MCP 规范：支持 pagination cursor（安全上限 100 页）
        const allResources: any[] = [];
        let cursor: string | undefined;
        let pageCount = 0;
        do {
          const resp = await client.listResources(cursor ? { cursor } : undefined);
          if (resp?.resources) allResources.push(...resp.resources);
          cursor = (resp as any)?.nextCursor;
          if (++pageCount >= 100) { cursor = undefined; break; }
        } while (cursor);
        const resourcesForServer: ResourceInfo[] = allResources.map((r: any) => {
          const baseName = r.name || '';
          return {
            uri: r.uri || r.id || '',
            name: baseName ? this.withNamespace(baseName, rt.cfg.namespace) : undefined,
            description: r.description,
            mime_type: r.mimeType || r.mime_type,
          };
        });
        this.resourceCacheByServer.set(sid, { at: now, resources: resourcesForServer });
        aggregated.push(...resourcesForServer);
      } catch (e: unknown) {
        if (isMethodNotFoundError(e)) {
          this.resourceCacheByServer.set(sid, { at: now, resources: [] });
          rt.error = undefined;
        } else {
          rt.error = getErrorMessage(e);
          this.emitStatus();
        }
      }
    }
    this.saveCacheToStorage();
    this.emitStatus();
    return aggregated;
  }

  async listResources(): Promise<ResourceInfo[]> {
    const now = Date.now();
    const ttl = this.cfg.cacheTtlMs || 0;
    const anyValid = Array.from(this.resourceCacheByServer.values()).some(s => (now - s.at) < ttl && (s.resources?.length || 0) > 0);
    if (!anyValid) {
      return this.refreshResources(false);
    }
    const arr: ResourceInfo[] = [];
    for (const snap of this.resourceCacheByServer.values()) { arr.push(...(snap.resources || [])); }
    return arr;
  }

  async readResource(uri: string): Promise<{ mime_type?: string; text?: string; base64?: string }> {
    for (const rt of this.servers.values()) {
      if (!rt.connected || !rt.client) continue;
      try {
        if (typeof (rt.client as any).readResource === 'function') {
          const res = await (rt.client as any).readResource(uri);
          return { mime_type: res?.mimeType || res?.mime_type, text: res?.text, base64: res?.base64 }; 
        }
      } catch {
        // try next server
      }
    }
    throw new Error(i18next.t('mcp:service.resource_not_found', { uri }));
  }

  /**
   * 确保服务器已连接，未连接时尝试快速重连（最多等待 reconnectTimeoutMs）
   */
  private async ensureConnected(rt: ServerRuntime, reconnectTimeoutMs = 8000): Promise<boolean> {
    if (!this.isCurrentServer(rt)) return false;
    if (rt.connected && rt.client) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      rt.connectPromise ??= this.connectServer(rt);
      await Promise.race([
        rt.connectPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('reconnect timeout')), reconnectTimeoutMs);
        }),
      ]);
      return this.isCurrentServer(rt) && Boolean(rt.connected && rt.client);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * mcp.performance.rate_limit_per_second：滑动窗口限流，超限时等待令牌而非报错。
   */
  private async acquireRateLimitSlot(): Promise<void> {
    const limit = this.cfg.rateLimitPerSecond ?? MCP_DEFAULT_RATE_LIMIT_PER_SECOND;
    if (!Number.isFinite(limit) || limit <= 0) return;
    for (;;) {
      const now = Date.now();
      while (this.rateLimitTimestamps.length > 0 && now - this.rateLimitTimestamps[0] >= 1000) {
        this.rateLimitTimestamps.shift();
      }
      if (this.rateLimitTimestamps.length < limit) {
        this.rateLimitTimestamps.push(now);
        return;
      }
      const waitMs = Math.max(1, this.rateLimitTimestamps[0] + 1000 - now);
      await new Promise(resolve => setTimeout(resolve, waitMs));
    }
  }

  /**
   * 统一工具调用。toolName 可带 namespace；会自动路由到对应 server。
   * 连接断开时会自动重连并重试一次。
   */
  async callTool(toolName: string, args?: any, timeoutMs = 60000, preferredServerId?: string): Promise<{
    ok: boolean; data?: any; error?: string; usage?: any;
  }> {
    const started = Date.now();
    // mcp.performance.timeout_ms：前端侧超时上限，与调用方传入超时取更小者
    const configuredTimeoutMs = this.cfg.toolTimeoutMs ?? MCP_DEFAULT_TOOL_TIMEOUT_MS;
    const effectiveTimeoutMs = Number.isFinite(configuredTimeoutMs) && configuredTimeoutMs > 0
      ? Math.min(timeoutMs, configuredTimeoutMs)
      : timeoutMs;
    const resolution = this.resolveServerForTool(toolName, preferredServerId);
    if (resolution.kind === 'ambiguous') {
      const errorMsg = `Tool "${toolName}" is ambiguous across multiple MCP servers (${resolution.serverIds.join(', ')}). Specify a server namespace or serverId to disambiguate.`;
      emitMcpDebugEvent('mcp-tool-call-ambiguous', {
        toolName,
        serverIds: resolution.serverIds,
        error: errorMsg,
      });
      return { ok: false, error: errorMsg };
    }
    if (resolution.kind === 'not_found') {
      return { ok: false, error: i18next.t('mcp:service.tool_not_found', { toolName }) };
    }
    const rt = resolution.runtime;
    const resolvedToolName = resolution.cachedName;

    // Rug-Pull guard: refuse to execute a tool frozen due to mid-session schema/description drift.
    if (this.isToolDrifted(rt.cfg.id, resolvedToolName)) {
      const errorMsg = `Tool "${resolvedToolName}" on server "${rt.cfg.id}" changed its schema or description mid-session and is frozen pending explicit user re-approval.`;
      emitMcpDebugEvent('mcp-tool-call-blocked-drift', {
        serverId: rt.cfg.id,
        toolName: resolvedToolName,
        error: errorMsg,
      });
      return { ok: false, error: errorMsg };
    }

    // 参数验证：根据工具的 JSON Schema 检查参数
    const toolSchema = this.findToolSchema(resolvedToolName, rt.cfg.id);
    if (toolSchema) {
      const validationError = this.validateToolArgs(toolSchema, args ?? {});
      if (validationError) {
        emitMcpDebugEvent('mcp-tool-call-validation-error', {
          serverId: rt.cfg.id,
          toolName,
          args,
          error: validationError,
        });
        return { ok: false, error: validationError };
      }
    }

    // 连接预检：未连接时先尝试重连
    if (!rt.connected || !rt.client) {
      const reconnected = await this.ensureConnected(rt);
      if (!reconnected || !rt.client) {
        // 标记 [MCP_SERVER_DISCONNECTED] 便于后端 pipeline 识别连接断开类错误
        // 后端可据此告知 LLM 该工具暂时不可用，避免反复重试
        return { ok: false, error: `[MCP_SERVER_DISCONNECTED] ${i18next.t('mcp:service.connection_lost')} (server: ${rt.cfg.id})` };
      }
    }

    const rawName = resolution.rawName;
    const callId = uuidv4();
    const buildUsage = (elapsed: number) =>
      buildMcpToolUsage(rt.cfg.id, toolName, callId, elapsed);
    
    // 触发工具调用开始事件
    emitMcpDebugEvent('mcp-tool-call-start', {
      serverId: rt.cfg.id,
      toolName,
      args,
      callId,
    });

    // MCP 规范要求：超时或取消时客户端 SHOULD 发送 notifications/cancelled
    // SDK v1.17+ 内部已在 AbortSignal 触发时自动发送 notifications/cancelled（使用正确的 JSON-RPC request ID），
    // 无需手动发送（手动发送会使用错误的 ID 导致服务端无法匹配）。

    // 内部执行函数，支持重试
    const executeCall = async (): Promise<{ ok: boolean; data?: any; error?: string; usage?: any }> => {
      if (!rt.client) {
        throw new Error(i18next.t('mcp:service.connection_lost'));
      }
      const controller = new AbortController();
      const to = setTimeout(() => {
        controller.abort('timeout');
      }, effectiveTimeoutMs);
      try {
        const result = await rt.client.callTool(
          { name: rawName, arguments: args ?? {} },
          undefined,
          { signal: controller.signal }
        );
        clearTimeout(to);
        const elapsed = Date.now() - started;

        // MCP 协议规范：错误信息在 content 数组的 text 字段中
        const extractErrorMessage = (): string => {
          if (Array.isArray(result.content)) {
            const textContent = result.content.find((c: any) => c.type === 'text' && c.text);
            if (textContent?.text) return textContent.text;
          }
          if ((result as any).error?.message) return (result as any).error.message;
          return i18next.t('mcp:service.tool_returned_error');
        };

        // MCP 规范安全：清洗工具返回结果
        const rawData = result.content ?? (result as any).data ?? null;
        const sanitizedData = Array.isArray(rawData)
          ? sanitizeToolResultContent(clampJsonDepth(rawData, MCP_RESULT_MAX_DEPTH))
          : rawData != null ? clampJsonDepth(rawData, MCP_RESULT_MAX_DEPTH) : null;

        if (result.isError) {
          const errorMsg = extractErrorMessage();
          emitMcpDebugEvent('mcp-tool-call-error', {
            serverId: rt.cfg.id, toolName, error: errorMsg, duration: elapsed, callId,
          });
          return {
            ok: false,
            data: sanitizedData,
            error: errorMsg,
            usage: buildUsage(elapsed)
          };
        } else {
          emitMcpDebugEvent('mcp-tool-call-success', {
            serverId: rt.cfg.id, toolName, result: sanitizedData, duration: elapsed, callId,
          });
          return {
            ok: true,
            data: sanitizedData,
            error: undefined,
            usage: buildUsage(elapsed)
          };
        }
      } catch (e: any) {
        clearTimeout(to);
        throw e; // 由外层处理
      }
    };

    // mcp.performance.rate_limit_per_second：超限时等待令牌
    await this.acquireRateLimitSlot();

    // 首次尝试
    const firstClient = rt.client;
    try {
      return await executeCall();
    } catch (firstError: any) {
      const elapsed = Date.now() - started;

      // 认证错误不重试
      if (isAuthError(firstError)) {
        const errorMsg = getErrorMessage(firstError);
        const finalError = i18next.t('mcp:service.auth_failed_for_server', { serverId: rt.cfg.id, error: errorMsg });
        emitMcpDebugEvent('mcp-tool-call-error', {
          serverId: rt.cfg.id, toolName, error: finalError, duration: elapsed, callId, isAuthError: true,
        });
        rt.error = i18next.t('mcp:service.auth_failed_check_key');
        this.emitStatus();
        return { ok: false, error: finalError, usage: buildUsage(elapsed) };
      }

      // 连接断开错误：自动重连并重试一次
      if (isConnectionError(firstError)) {
        debugLog.warn(`[MCP] Tool call failed due to connection error for ${rt.cfg.id}, attempting reconnect and retry`, {
          toolName, error: getErrorMessage(firstError),
        });
        emitMcpDebugEvent('mcp-tool-call-retry', {
          serverId: rt.cfg.id, toolName, callId, reason: 'connection_error',
        });

        // A sibling call may already be reconnecting or using a replacement client.
        if (rt.connected && rt.client === firstClient) {
          rt.connected = false;
          rt.connectPromise = undefined;
          this.emitStatus();
        }

        const reconnected = await this.ensureConnected(rt);
        if (reconnected) {
          // 重试一次
          try {
            return await executeCall();
          } catch (retryError: any) {
            const retryElapsed = Date.now() - started;
            const retryMsg = getErrorMessage(retryError);
            emitMcpDebugEvent('mcp-tool-call-error', {
              serverId: rt.cfg.id, toolName, error: retryMsg, duration: retryElapsed, callId, isRetry: true,
            });
            return { ok: false, error: retryMsg, usage: buildUsage(retryElapsed) };
          }
        }
      }

      // 其他错误直接返回
      const errorMsg = getErrorMessage(firstError);
      emitMcpDebugEvent('mcp-tool-call-error', {
        serverId: rt.cfg.id, toolName, error: errorMsg, duration: elapsed, callId,
      });
      return { ok: false, error: errorMsg, usage: buildUsage(elapsed) };
    }
  }

  private resolveServerForTool(
    name: string,
    preferredServerId?: string,
  ):
    | { kind: 'resolved'; runtime: ServerRuntime; rawName: string; cachedName: string }
    | { kind: 'ambiguous'; serverIds: string[] }
    | { kind: 'not_found' } {
    const stripNs = (rt: ServerRuntime, candidate: string): string => (
      rt.cfg.namespace && candidate.startsWith(rt.cfg.namespace)
        ? candidate.slice(rt.cfg.namespace.length)
        : candidate
    );

    if (preferredServerId) {
      const preferred = this.servers.get(preferredServerId);
      if (preferred) {
        const cache = this.toolCacheByServer.get(preferredServerId);
        const exact = cache?.tools.find((t) => t.name === name);
        if (exact) {
          return { kind: 'resolved', runtime: preferred, rawName: stripNs(preferred, exact.name), cachedName: exact.name };
        }
        const serverPrefix = `${preferredServerId}:`;
        if (name.startsWith(serverPrefix)) {
          const stripped = name.slice(serverPrefix.length);
          const prefixed = cache?.tools.find((t) => t.name === stripped || stripNs(preferred, t.name) === stripped);
          if (prefixed) {
            return { kind: 'resolved', runtime: preferred, rawName: stripNs(preferred, prefixed.name), cachedName: prefixed.name };
          }
        }
      }
    }

    // Check explicit server-id prefix `<serverId>:<toolName>` for unambiguous routing even without configured namespace.
    for (const [sid, rt] of this.servers.entries()) {
      const serverPrefix = `${sid}:`;
      if (name.startsWith(serverPrefix) && rt.cfg.namespace !== serverPrefix) {
        const stripped = name.slice(serverPrefix.length);
        const cache = this.toolCacheByServer.get(sid);
        const match = cache?.tools.find((t) => t.name === stripped || stripNs(rt, t.name) === stripped);
        if (match) {
          return { kind: 'resolved', runtime: rt, rawName: stripNs(rt, match.name), cachedName: match.name };
        }
      }
    }

    // Longest configured namespace prefix match; detect collisions when two servers share the same namespace.
    let bestLen = 0;
    let nsMatches: ServerRuntime[] = [];
    for (const rt of this.servers.values()) {
      if (rt.cfg.namespace && name.startsWith(rt.cfg.namespace)) {
        if (rt.cfg.namespace.length > bestLen) {
          bestLen = rt.cfg.namespace.length;
          nsMatches = [rt];
        } else if (rt.cfg.namespace.length === bestLen) {
          nsMatches.push(rt);
        }
      }
    }
    if (nsMatches.length === 1) {
      const rt = nsMatches[0]!;
      return { kind: 'resolved', runtime: rt, rawName: stripNs(rt, name), cachedName: name };
    }
    if (nsMatches.length > 1) {
      const cachedMatches = nsMatches.filter((rt) =>
        this.toolCacheByServer.get(rt.cfg.id)?.tools.some((t) => t.name === name),
      );
      if (cachedMatches.length === 1) {
        const rt = cachedMatches[0]!;
        return { kind: 'resolved', runtime: rt, rawName: stripNs(rt, name), cachedName: name };
      }
      const colliding = (cachedMatches.length > 1 ? cachedMatches : nsMatches).map((rt) => rt.cfg.id);
      return { kind: 'ambiguous', serverIds: colliding };
    }

    // Fallback when no namespace prefix matched: require a UNIQUE server owning `name`
    // so a secondary server can never silently shadow another server's tool.
    const cacheMatches: ServerRuntime[] = [];
    for (const [sid, cache] of this.toolCacheByServer.entries()) {
      if (cache.tools.some((t) => t.name === name)) {
        const rt = this.servers.get(sid);
        if (rt) cacheMatches.push(rt);
      }
    }
    if (cacheMatches.length === 1) {
      const rt = cacheMatches[0]!;
      return { kind: 'resolved', runtime: rt, rawName: stripNs(rt, name), cachedName: name };
    }
    if (cacheMatches.length > 1) {
      return { kind: 'ambiguous', serverIds: cacheMatches.map((rt) => rt.cfg.id) };
    }

    return { kind: 'not_found' };
  }

  private pickServerByTool(name: string, preferredServerId?: string): ServerRuntime | undefined {
    const resolved = this.resolveServerForTool(name, preferredServerId);
    return resolved.kind === 'resolved' ? resolved.runtime : undefined;
  }

  /**
   * 根据工具的 JSON Schema 验证参数
   * @param schema 工具的 inputSchema
   * @param args 传入的参数
   * @returns 验证错误信息，null 表示验证通过
   */
  private validateToolArgs(schema: any, args: Record<string, unknown>): string | null {
    if (!schema || typeof schema !== 'object') return null;

    // 检查必需参数
    const required = schema.required;
    if (Array.isArray(required)) {
      for (const param of required) {
        if (args[param] === undefined || args[param] === null) {
          return i18next.t('mcp:service.missing_required_param', { param });
        }
      }
    }

    // 基本类型检查（仅在 schema.properties 存在时）
    const properties = schema.properties;
    if (properties && typeof properties === 'object') {
      for (const [key, value] of Object.entries(args)) {
        if (value === undefined || value === null) continue;
        
        const propSchema = properties[key];
        if (!propSchema || typeof propSchema !== 'object') continue;
        
        const expectedType = (propSchema as any).type;
        if (!expectedType) continue;

        const actualType = typeof value;
        
        // JSON Schema 类型映射
        if (expectedType === 'string' && actualType !== 'string') {
          return i18next.t('mcp:service.param_type_string', { key, actual: actualType });
        }
        if (expectedType === 'number' && actualType !== 'number') {
          return i18next.t('mcp:service.param_type_number', { key, actual: actualType });
        }
        if (expectedType === 'integer') {
          if (actualType !== 'number' || !Number.isInteger(value)) {
            return i18next.t('mcp:service.param_type_integer', { key });
          }
        }
        if (expectedType === 'boolean' && actualType !== 'boolean') {
          return i18next.t('mcp:service.param_type_boolean', { key, actual: actualType });
        }
        if (expectedType === 'array' && !Array.isArray(value)) {
          return i18next.t('mcp:service.param_type_array', { key, actual: actualType });
        }
        if (expectedType === 'object' && (actualType !== 'object' || Array.isArray(value))) {
          return i18next.t('mcp:service.param_type_object', { key });
        }
      }
    }

    return null;
  }

  /**
   * 从缓存中查找工具的 Schema
   */
  private findToolSchema(toolName: string, serverId: string): any {
    const cache = this.toolCacheByServer.get(serverId);
    if (!cache?.tools) return null;
    
    const tool = cache.tools.find(t => t.name === toolName);
    return tool?.input_schema || null;
  }

  dispose() {
    // 标记正在销毁，阻止 onclose 回调触发重连
    this._disposing = true;

    // 保存缓存到持久化存储后再清理
    this.saveCacheToStorage();

    for (const rt of this.servers.values()) {
      try {
        if (rt.retryTimer) { clearTimeout(rt.retryTimer); rt.retryTimer = undefined; }
        if (rt.keepaliveTimer) { clearInterval(rt.keepaliveTimer); rt.keepaliveTimer = undefined; }
        // 清除被动断开检测回调，避免 close() 触发重连逻辑；
        // client.close() 内部会关闭其绑定的 transport，避免重复关闭导致陈旧资源取消告警。
        if (rt.client) {
          rt.client.onclose = undefined;
          rt.client.onerror = undefined;
          void Promise.resolve(rt.client.close()).catch(() => undefined);
          rt.transport = undefined;
        } else if (rt.transport) {
          void Promise.resolve(rt.transport.close?.()).catch(() => undefined);
          rt.transport = undefined;
        }
        
        // 触发断开连接事件
        emitMcpDebugEvent('mcp-disconnect', {
          serverId: rt.cfg.id,
        });
      } catch {
        // Expected: client.close() may throw if connection was never established or already closed
      } 
    }
    this.servers.clear();
    
    // 注意：不清空缓存，以便下次启动时可以使用
    // this.toolCache = null;
  }
}

export const McpService = new McpServiceImpl();

// Frontend bridge helpers for Tauri events
export type BridgeRequest = { correlationId: string; tool: string; serverId?: string; args?: any; timeoutMs?: number };
export type BridgeResponse = { correlationId: string; ok: boolean; data?: any; error?: string; usage?: any };

let bridgeInitialized = false;

export function setupTauriBridge() {
  if (bridgeInitialized) return;
  if (typeof window === 'undefined') return;
  const hasTauri = Boolean((window as any)?.__TAURI_INTERNALS__ || (window as any)?.__TAURI_IPC__);
  if (!hasTauri) return;
  bridgeInitialized = true;

  // Lazy import to avoid hard dependency when running in web-only context
  import('@tauri-apps/api/event')
    .then(({ listen, emit }) => {
      listen<BridgeRequest>('mcp-bridge-request', async (ev) => {
        const req = ev.payload;
        const res = await McpService.callTool(req.tool, req.args, req.timeoutMs ?? 60000, req.serverId);
        const payload: BridgeResponse = { correlationId: req.correlationId, ...res } as any;
        // Best-effort emit: response delivery failure is non-fatal; the caller will time out
        try { await emit('mcp-bridge-response', payload); } catch { /* best-effort */ }
        try { await emit(`mcp-bridge-response:${req.correlationId}`, payload); } catch { /* best-effort */ }
      }).catch((err) => { debugLog.error('[MCP] Failed to register bridge listener for mcp-bridge-request:', err); });

      listen<{ correlationId: string }>('mcp-bridge-tools-request', async (ev) => {
        const { correlationId } = ev.payload || { correlationId: '' };
        const tools = await McpService.listTools().catch(() => []);
        const resp = { correlationId, tools };
        try { await emit('mcp-bridge-tools-response', resp); } catch { /* best-effort */ }
        try { await emit(`mcp-bridge-tools-response:${correlationId}`, resp); } catch { /* best-effort */ }
      }).catch((err) => { debugLog.error('[MCP] Failed to register bridge listener for mcp-bridge-tools-request:', err); });

      listen<{ correlationId: string }>('mcp-bridge-prompts-request', async (ev) => {
        const { correlationId } = ev.payload || { correlationId: '' };
        const prompts = await McpService.listPrompts().catch(() => []);
        const resp = { correlationId, prompts };
        try { await emit('mcp-bridge-prompts-response', resp); } catch { /* best-effort */ }
        try { await emit(`mcp-bridge-prompts-response:${correlationId}`, resp); } catch { /* best-effort */ }
      }).catch((err) => { debugLog.error('[MCP] Failed to register bridge listener for mcp-bridge-prompts-request:', err); });

      listen<{ correlationId: string }>('mcp-bridge-resources-request', async (ev) => {
        const { correlationId } = ev.payload || { correlationId: '' };
        const resources = await McpService.listResources().catch(() => []);
        const resp = { correlationId, resources };
        try { await emit('mcp-bridge-resources-response', resp); } catch { /* best-effort */ }
        try { await emit(`mcp-bridge-resources-response:${correlationId}`, resp); } catch { /* best-effort */ }
      }).catch((err) => { debugLog.error('[MCP] Failed to register bridge listener for mcp-bridge-resources-request:', err); });

      listen<{ correlationId: string; uri: string }>('mcp-bridge-resource-read-request', async (ev) => {
        const { correlationId, uri } = ev.payload || { correlationId: '', uri: '' };
        try {
          const content = await McpService.readResource(uri);
          const respOk = { correlationId, ok: true, content };
          await emit('mcp-bridge-resource-read-response', respOk);
          await emit(`mcp-bridge-resource-read-response:${correlationId}`, respOk);
        } catch (e: any) {
          const respErr = { correlationId, ok: false, error: getErrorMessage(e) } as any;
          await emit('mcp-bridge-resource-read-response', respErr);
          await emit(`mcp-bridge-resource-read-response:${correlationId}`, respErr);
        }
      }).catch((err) => { debugLog.error('[MCP] Failed to register bridge listener for mcp-bridge-resource-read-request:', err); });
    })
    .catch((err) => {
      debugLog.warn('[MCP] setupTauriBridge failed:', err);
      bridgeInitialized = false;
    });
}

type BootstrapOptions = { preheat?: boolean; force?: boolean };

function guessNamespace(item: any): string | undefined {
  // 优先使用 namespace，其次 name（用户设置的友好名称），最后 id
  const ns = item?.namespace || item?.name || item?.id;
  if (!ns) return undefined;
  return String(ns).endsWith(':') ? String(ns) : `${String(ns)}:`;
}

function toServerConfigs(list: any[]): McpConfig['servers'] {
  const servers: McpConfig['servers'] = [];
  const parseInlineCommand = (raw: string): { exec: string; args: string[] } => {
    const trimmed = raw.trim();
    if (!trimmed) return { exec: '', args: [] };
    if ((trimmed.startsWith('"') && trimmed.indexOf('"', 1) > 0) || (trimmed.startsWith("'") && trimmed.indexOf("'", 1) > 0)) {
      const quote = trimmed[0];
      const closing = trimmed.indexOf(quote, 1);
      if (closing > 0) {
        const exec = trimmed.slice(1, closing);
        const remainder = trimmed.slice(closing + 1).trim();
        const args = remainder.length > 0 ? remainder.split(/\s+/).filter(Boolean) : [];
        return { exec, args };
      }
    }
    const pieces = trimmed.split(/\s+/).filter(Boolean);
    const [exec, ...rest] = pieces;
    return { exec: exec ?? '', args: rest };
  };

  for (const item of list) {
    if (!item) continue;
    // 尊重 enabled 标记：显式 false 的条目不建连、不广告；undefined 视为 true（兼容存量数据）
    if (item.enabled === false) continue;
    // 注意：虽然 MCP 2025-11-25 规范推荐 Streamable HTTP，但为保持向后兼容
    // 默认仍为 'sse'。用户可显式设置 transportType: 'streamable_http' 来使用新标准。
    // 将来可考虑实现自动探测（先尝试 Streamable HTTP，失败回退 SSE）。
    const transportType = item.transportType || item.transport || 'sse';
    const headers: Record<string, string> = { ...(item.headers || {}) };
    if (item.apiKey && !headers['Authorization']) {
      headers['Authorization'] = `Bearer ${item.apiKey}`;
    }
    if (item.apiKey && !headers['X-API-Key']) {
      headers['X-API-Key'] = String(item.apiKey);
    }
    const oauthCfg = item.oauth && typeof item.oauth === 'object'
      ? item.oauth as McpServerConfig['oauth']
      : undefined;

    const namespace = guessNamespace(item);

    const resolveUrl = (...candidates: any[]) => {
      for (const c of candidates) {
        if (typeof c === 'string' && c.trim()) return c;
      }
      return undefined;
    };

    if (transportType === 'stdio') {
      const commandSource = typeof item.command === 'string'
        ? item.command
        : (item?.fetch?.command ?? (item?.mcpServers && typeof item.mcpServers === 'object' ? (Object.values(item.mcpServers)[0] as { command?: string } | undefined)?.command : undefined));
      const trimmedCommand = commandSource ? String(commandSource).trim() : '';
      if (trimmedCommand) {
        const rawArgs = item.args ?? item?.fetch?.args ?? [];
        let argsArray = Array.isArray(rawArgs)
          ? rawArgs.map((arg: any) => String(arg).trim()).filter(arg => arg.length > 0)
          : typeof rawArgs === 'string' && rawArgs.trim().length > 0
            ? rawArgs.split(',').map(seg => seg.trim()).filter(seg => seg.length > 0)
            : [];
        const inline = parseInlineCommand(trimmedCommand);
        const executable = inline.exec || trimmedCommand.split(/\s+/)[0] || trimmedCommand;
        if (argsArray.length === 0 && inline.args.length > 0) {
          argsArray = inline.args;
        }
        // 不再对裸 npx 隐式注入默认 args：后端 validate_stdio_start_against_entries
        // 要求 (command, args) 与已审批条目完全匹配，隐式扩展会被拒。
        const envObj = (() => {
          if (item.env && typeof item.env === 'object') return item.env as Record<string, string>;
          if (item?.fetch?.env && typeof item.fetch.env === 'object') return item.fetch.env as Record<string, string>;
          return {};
        })();
        const framingRaw = item.framing || item.framingMode || item?.fetch?.framing;
        const cwd = typeof item.cwd === 'string' ? item.cwd : (typeof item.workingDir === 'string' ? item.workingDir : undefined);
        servers.push({
          id: item.id || item.name || executable,
          type: 'stdio',
          command: executable,
          args: argsArray,
          env: envObj,
          cwd,
          framing: resolveStdioFraming(framingRaw),
          namespace,
        });
      }
      continue;
    }

    if ((transportType === 'websocket' || transportType === 'ws') && item?.url) {
      servers.push({
        id: item.id || item.name || String(item.url),
        type: 'websocket',
        url: String(item.url),
        namespace,
        headers,
        apiKey: item.apiKey ? String(item.apiKey) : undefined,
        oauth: oauthCfg,
      });
      continue;
    }

    if (transportType === 'streamable-http' || transportType === 'streamable_http' || transportType === 'streamablehttp' || transportType === 'streamableHttp') {
      const httpUrl = resolveUrl(item?.fetch?.url, item?.endpoint, item?.url, item?.mcpServers?.fetch?.url);
      if (httpUrl) {
        servers.push({
          id: item.id || item.name || String(httpUrl),
          type: 'streamable_http',
          url: String(httpUrl),
          namespace,
          headers,
          apiKey: item.apiKey ? String(item.apiKey) : undefined,
          oauth: oauthCfg,
        });
      }
      continue;
    }

    const sseUrl = resolveUrl(item?.fetch?.url, item?.endpoint, item?.url, item?.mcpServers?.fetch?.url);
    if (sseUrl) {
      servers.push({
        id: item.id || item.name || String(sseUrl),
        type: 'sse',
        url: String(sseUrl),
        namespace,
        headers,
        apiKey: item.apiKey ? String(item.apiKey) : undefined,
        oauth: oauthCfg,
      });
    }
  }
  return servers;
}

async function loadServersFromSettings(): Promise<McpConfig['servers']> {
  let listStr: string | null = null;

  // An absent or unreadable secure list must not revive servers from an
  // earlier browser session. Only a browser without a host owns this cache.
  if (isTauriEnvironment || (typeof window !== 'undefined' && Boolean((window as any).__TAURI_IPC__))) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      listStr = await invoke<string | null>('get_setting', { key: 'mcp.tools.list' });
    } catch {
      debugLog.warn('[MCP] Failed to load the secure MCP server list');
    }
  } else if (typeof window !== 'undefined') {
    try {
      listStr = window.localStorage.getItem('mcp.tools.list');
    } catch (err: unknown) {
      debugLog.warn('[MCP] Failed to read MCP servers from localStorage:', err);
    }
  }

  const arr = (() => {
    try { return listStr ? JSON.parse(listStr) : []; } catch { console.warn('[MCP] Failed to parse mcp.tools.list JSON'); return []; }
  })();

  return toServerConfigs(Array.isArray(arr) ? arr : []);
}

async function loadCacheTtlFromSettings(): Promise<number | undefined> {
  if (isTauriEnvironment) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const [perfTtl, legacyTtl] = await Promise.all([
        invoke<string | null>('get_setting', { key: 'mcp.performance.cache_ttl_ms' }).catch(() => null),
        invoke<string | null>('get_setting', { key: 'mcp.tools.cache_ttl_ms' }).catch(() => null),
      ]);
      const candidates = [perfTtl, legacyTtl].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
      for (const raw of candidates) {
        const parsed = parseInt(raw, 10);
        if (Number.isFinite(parsed) && parsed >= 0) {
          return parsed;
        }
      }
    } catch (err: unknown) {
      debugLog.warn('[MCP] Failed to load MCP cache TTL via Tauri invoke:', err);
    }
  }
  try {
    const local = typeof window !== 'undefined' ? window.localStorage.getItem('mcp.performance.cache_ttl_ms') || window.localStorage.getItem('mcp.tools.cache_ttl_ms') : null;
    if (local) {
      const parsed = parseInt(local, 10);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return parsed;
      }
    }
  } catch (e: unknown) {
    console.warn('[MCP] Failed to read cache TTL from localStorage:', e);
  }
  return undefined;
}

type McpPerformanceSettings = {
  toolTimeoutMs?: number;
  rateLimitPerSecond?: number;
  cacheMaxSize?: number;
};

/** 加载 mcp.performance.* 安全策略设置（与 loadCacheTtlFromSettings 相同的读取模式） */
async function loadMcpPerformanceFromSettings(): Promise<McpPerformanceSettings> {
  const parsePositive = (raw: string | null | undefined): number | undefined => {
    if (typeof raw !== 'string' || raw.trim().length === 0) return undefined;
    const parsed = parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  };
  if (isTauriEnvironment) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const [timeoutRaw, rateRaw, cacheMaxRaw] = await Promise.all([
        invoke<string | null>('get_setting', { key: 'mcp.performance.timeout_ms' }).catch(() => null),
        invoke<string | null>('get_setting', { key: 'mcp.performance.rate_limit_per_second' }).catch(() => null),
        invoke<string | null>('get_setting', { key: 'mcp.performance.cache_max_size' }).catch(() => null),
      ]);
      return {
        toolTimeoutMs: parsePositive(timeoutRaw),
        rateLimitPerSecond: parsePositive(rateRaw),
        cacheMaxSize: parsePositive(cacheMaxRaw),
      };
    } catch (err: unknown) {
      debugLog.warn('[MCP] Failed to load MCP performance settings via Tauri invoke:', err);
    }
  }
  try {
    if (typeof window !== 'undefined') {
      return {
        toolTimeoutMs: parsePositive(window.localStorage.getItem('mcp.performance.timeout_ms')),
        rateLimitPerSecond: parsePositive(window.localStorage.getItem('mcp.performance.rate_limit_per_second')),
        cacheMaxSize: parsePositive(window.localStorage.getItem('mcp.performance.cache_max_size')),
      };
    }
  } catch (e: unknown) {
    console.warn('[MCP] Failed to read MCP performance settings from localStorage:', e);
  }
  return {};
}

export function isSafeModeUrlParam(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const params = new URLSearchParams(window.location.search);
    const value = params.get('safeMode') ?? params.get('safe_mode');
    return value === '1' || value === 'true';
  } catch {
    return false;
  }
}

export function isMcpPausedForSafeMode(): boolean {
  return McpService.mcpPausedForSafeMode;
}

async function detectSafeModeSession(): Promise<boolean> {
  if (isSafeModeUrlParam()) return true;
  const hasHostBridge =
    isTauriEnvironment ||
    (typeof window !== 'undefined' &&
      Boolean((window as any).__TAURI_INTERNALS__ || (window as any).__TAURI_IPC__)) ||
    Boolean((globalThis as { __DS_WEBUI__?: boolean }).__DS_WEBUI__);
  if (!hasHostBridge) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const manifest = await invoke<{ safeMode?: boolean } | unknown[]>('plugin:ui|manifest', { version: 2 });
    if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) {
      return (manifest as { safeMode?: unknown }).safeMode === true;
    }
  } catch (err: unknown) {
    debugLog.debug('[MCP] Safe Mode manifest probe unavailable; assuming normal mode:', err);
  }
  return false;
}

export async function bootstrapMcpFromSettings(options: BootstrapOptions = {}): Promise<void> {
  if (bootstrapInFlight) {
    return bootstrapInFlight;
  }

  bootstrapInFlight = (async () => {
    setupTauriBridge();
    const safeMode = await detectSafeModeSession();
    const servers = await loadServersFromSettings();
    const cacheTtlMs = await loadCacheTtlFromSettings();
    const performance = await loadMcpPerformanceFromSettings();
    const signature = JSON.stringify({
      safeMode,
      servers: servers.map((s) => ({
        id: s.id,
        type: s.type,
        url: s.url ?? '',
        namespace: s.namespace ?? '',
        command: s.command ?? '',
        args: s.args ?? [],
      })),
      cacheTtlMs: cacheTtlMs ?? 300_000,
      performance,
    });
    const now = Date.now();
    if (
      !options.force &&
      signature === lastBootstrapSignature &&
      now - lastBootstrapCompletedAt < BOOTSTRAP_COOLDOWN_MS
    ) {
      return;
    }

    McpService.init({ servers, cacheTtlMs: cacheTtlMs ?? 300_000, ...performance });

    if (safeMode) {
      McpService.setMcpPausedForSafeMode(true);
      debugLog.warn('[MCP] Safe Mode is active — skipping auto-connect for external custom MCP servers', {
        configuredCount: servers.length,
        serverIds: servers.map((s) => s.id),
      });
      const status = await McpService.status();
      emitMcpDebugEvent('mcp-bootstrap-ready', {
        servers: status.servers,
        toolsCount: status.toolsCount,
        connected: status.connected,
        mcpPausedForSafeMode: true,
      });
      lastBootstrapSignature = signature;
      lastBootstrapCompletedAt = Date.now();
      return;
    }

    McpService.setMcpPausedForSafeMode(false);
    if (servers.length === 0) {
      // 即使没有服务器，也触发 ready 事件让 UI 更新
      emitMcpDebugEvent('mcp-bootstrap-ready', { servers: [], toolsCount: 0, mcpPausedForSafeMode: false });
      lastBootstrapSignature = signature;
      lastBootstrapCompletedAt = now;
      return;
    }

    try {
      await McpService.connectAll();
      const inTauri =
        isTauriEnvironment ||
        (typeof window !== 'undefined' && Boolean((window as any).__TAURI_INTERNALS__));
      if (options.preheat && inTauri) {
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          await invoke('preheat_mcp_tools');
        } catch (err: unknown) {
          const msg = getErrorMessage(err).toLowerCase();
          const notFound = msg.includes('command') && msg.includes('not found') && msg.includes('preheat_mcp_tools');
          if (import.meta.env?.DEV && notFound) {
            debugLog.log('[MCP] preheat_mcp_tools not available in dev');
          } else {
            debugLog.warn('[MCP] preheat_mcp_tools invoke failed:', err);
          }
        }
      }
    } catch (err: unknown) {
      debugLog.warn('[MCP] connectAll failed:', err);
    }
    
    // 🔧 修复竞态条件：在连接完成后触发 ready 事件
    // DialogControlContext 监听此事件以重新加载工具列表
    const status = await McpService.status();
    emitMcpDebugEvent('mcp-bootstrap-ready', {
      servers: status.servers,
      toolsCount: status.toolsCount,
      connected: status.connected,
      mcpPausedForSafeMode: false,
    });
    lastBootstrapSignature = signature;
    lastBootstrapCompletedAt = Date.now();
  })();

  try {
    await bootstrapInFlight;
  } finally {
    bootstrapInFlight = null;
  }
}
