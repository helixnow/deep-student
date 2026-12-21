/**
 * 代理环境变量解析与 HTTP 代理请求（llm_manager/mod.rs
 * create_http_client_with_fallback 的代理语义）。
 *
 * 不依赖 Node 全局 fetch 是否启用环境代理。需要显式代理时，这里的绝对形式
 * 请求行与 Rust reqwest 的默认行为一致。环境变量全空时按 reqwest 0.11 读取
 * 系统代理（见 system-proxy.ts）。
 *
 * 由 llm 插件下沉至此（W14）：`plugins/llm/src/http_proxy.ts` 保留原名 re-export，并把创建日志接回 llm 日志出口。
 */
import { isLoopbackHost, parseIp, type IpAddress } from '../net-policy/index.ts';
import { Agent, Pool, ProxyAgent, type Dispatcher } from 'undici';
import {
  createPlatformProxyReader, resolveSystemProxy, systemProxyBypassed, type PlatformProxyReader, type SystemProxy,
} from './system-proxy.ts';

export const PROXY_ENV_KEYS = [
  'HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy',
] as const;

export type ProxyEnvironment = Record<string, string | undefined>;

function normalizeHost(host: string): string {
  return host.trim().toLowerCase();
}

function targetParts(targetUrl: string): URL {
  try {
    return new URL(targetUrl);
  } catch (error) {
    if (error instanceof TypeError) throw new Error(`invalid URL: ${targetUrl}`);
    throw error;
  }
}

function portOf(url: URL): string {
  if (url.port !== '') return url.port;
  return url.protocol === 'https:' ? '443' : '80';
}

/** Same host, IP subnet and optional port rules for the shell and Host. */
export function bypassProxy(host: string, rules: string | undefined, port?: string): boolean {
  if (!rules) return false;
  const bare = normalizeHost(host).replace(/^\[|\]$/g, '');
  const address = parseIp(bare);
  for (const raw of rules.split(',')) {
    let entry = normalizeHost(raw);
    if (!entry) continue;
    // A bare IPv6 address (or IPv6 CIDR) has no port suffix.
    const withPort = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(entry);
    if (withPort) {
      if (withPort[2] !== port) continue;
      entry = withPort[1]!;
    }
    entry = entry.replace(/^\[|\]$/g, '');
    if (entry === '*' || bare === entry) return true;
    if (!address) {
      const suffix = entry.replace(/^\./, '');
      if (bare === suffix || bare.endsWith(`.${suffix}`)) return true;
      continue;
    }
    const [network, prefix, extra] = entry.split('/');
    const rule = parseIp(network!);
    if (!rule || rule.version !== address.version || extra !== undefined) continue;
    const bits = address.version === 4 ? 32 : 128;
    if (prefix !== undefined && !/^\d+$/.test(prefix)) continue;
    const length = prefix === undefined ? bits : Number(prefix);
    if (length > bits) continue;
    const shift = BigInt(bits - length);
    if ((ipValue(address) >> shift) === (ipValue(rule) >> shift)) return true;
  }
  return false;
}

function ipValue(ip: IpAddress): bigint {
  return ip.version === 4
    ? ip.octets.reduce((n, octet) => (n << 8n) | BigInt(octet), 0n)
    : ip.segments.reduce((n, part) => (n << 16n) | BigInt(part), 0n);
}

export function bypassEnvironmentProxy(target: URL, env: ProxyEnvironment): boolean {
  return bypassProxy(target.hostname, env.NO_PROXY, portOf(target))
    || bypassProxy(target.hostname, env.no_proxy, portOf(target));
}

/** reqwest get_sys_proxies: the platform proxy is consulted only when no proxy variable is set at all. */
export function environmentDefinesProxy(env: ProxyEnvironment): boolean {
  return PROXY_ENV_KEYS.some(key => (env[key] ?? '').trim() !== '');
}

/** 目标 URL 是否应经代理；NO_PROXY 命中时返回 null。环境变量为空时使用系统代理（含系统例外列表）。 */
export function proxyUrlFor(targetUrl: string, env: ProxyEnvironment, system: SystemProxy | null = null): string | null {
  const target = targetParts(targetUrl);
  if (bypassEnvironmentProxy(target, env)) return null;
  const candidates = target.protocol === 'https:'
    ? [env.HTTPS_PROXY, env.https_proxy, env.ALL_PROXY, env.all_proxy]
    : [env.HTTP_PROXY, env.http_proxy, env.ALL_PROXY, env.all_proxy];
  for (const candidate of candidates) {
    const trimmed = (candidate ?? '').trim();
    if (trimmed !== '') return trimmed.includes('://') ? trimmed : `http://${trimmed}`;
  }
  if (system === null || environmentDefinesProxy(env)) return null;
  const proxy = target.protocol === 'https:' ? system.https : system.http;
  return proxy === null || systemProxyBypassed(target.hostname, system.bypass) ? null : proxy;
}

/** Share the Host's lazy platform lookup with shells that have no Chromium PAC resolver. */
export function createAutomaticProxyResolver(env: ProxyEnvironment, readPlatformProxy = createPlatformProxyReader()) {
  let systemProxy: Promise<SystemProxy | null> | undefined;
  return async (url: string): Promise<string | null> => {
    if (environmentDefinesProxy(env)) return proxyUrlFor(url, env);
    systemProxy ??= readPlatformProxy().then(settings => settings === null ? null : resolveSystemProxy(settings), () => null);
    return proxyUrlFor(url, env, await systemProxy);
  };
}

/**
 * reqwest only has the whole-request `.timeout()` (enforced here through the request signal) and no header or body
 * read timeout, so undici's 300 s `headersTimeout` / `bodyTimeout` defaults are switched off on every dispatcher.
 */
export const NO_READ_TIMEOUTS = { headersTimeout: 0, bodyTimeout: 0 } as const;
const poolWithoutReadTimeouts = (origin: string | URL, options: object): Dispatcher =>
  new Pool(origin, { ...options, ...NO_READ_TIMEOUTS });

export interface ProxyHttpClient { fetch: typeof fetch; close(): Promise<void> }
/**
 * reqwest RequestBuilder::timeout overrides the manager's default timeout. `null` sends without a total timeout, like a
 * reqwest client built without `.timeout()`; the caller's `signal` (e.g. an idle watchdog) still applies.
 */
export interface ProxyRequestInit extends RequestInit {
  requestTimeoutMs?: number | null;
  bypassLoopback?: boolean;
}
export interface ProxyClientLogger { info(message: string): void; warn(message: string): void }
export interface ProxyHttpClientOptions {
  /** Platform proxy lookup used when the environment defines no proxy (Windows registry / macOS scutil). */
  platformProxy?: PlatformProxyReader;
  /** Client-construction diagnostics (reqwest builder fallbacks). Defaults to stderr. */
  logger?: ProxyClientLogger;
}

const STDERR_LOGGER: ProxyClientLogger = {
  info: (message) => { process.stderr.write(`[INFO][dstu_http] ${message}\n`); },
  warn: (message) => { process.stderr.write(`[WARN][dstu_http] ${message}\n`); },
};

/** mod.rs:5549. Each manager owns its pool; no global dispatcher mutation. */
export function createProxyHttpClient(environment: ProxyEnvironment = process.env,
  clientOptions: ProxyHttpClientOptions = {}): ProxyHttpClient {
  const log = clientOptions.logger ?? STDERR_LOGGER;
  const env = { ...environment };
  const resolveProxy = createAutomaticProxyResolver(env, clientOptions.platformProxy);
  let direct: Agent | undefined;
  let timeoutMs: number | undefined;
  let identity = true;
  const proxies = new Map<string, ProxyAgent>();
  const attempts = [
    { timeout: 300_000, connect: 30_000, message: '完整配置（超时120s，连接15s，rustls TLS）' },
    { timeout: 300_000, connect: 30_000, message: '简化TLS配置（超时120s，连接15s，系统TLS）' },
    { timeout: 300_000, connect: undefined, message: '仅超时配置（超时120s）' },
    { timeout: 180_000, connect: undefined, message: '最小配置（超时60s）' },
  ];
  let connectTimeout: number | undefined;
  for (const attempt of attempts) {
    try {
      direct = new Agent({ ...NO_READ_TIMEOUTS, connect: { timeout: attempt.connect, rejectUnauthorized: true } });
      timeoutMs = attempt.timeout;
      connectTimeout = attempt.connect;
      log.info(`HTTP客户端创建成功: ${attempt.message}`);
      break;
    } catch { // boundary-allow empty-catch: mod.rs:5561–5596 deliberately ignores build errors until final warnings
    }
  }
  if (direct === undefined) {
    log.warn('所有配置均失败，使用默认HTTP客户端（无超时配置）');
    log.warn('这可能导致网络请求挂起，建议检查系统网络和TLS配置');
    direct = new Agent(NO_READ_TIMEOUTS);
    identity = false;
  }
  const defaultAgent = direct;
  const isLoopbackProxy = (proxyUrl: string): boolean => {
    try {
      const host = normalizeHost(new URL(proxyUrl).hostname).replace(/^\[|\]$/g, '');
      return host === 'localhost' || host === '127.0.0.1' || host === '::1';
    } catch {
      return false;
    }
  };
  const isUnreachableProxyError = (error: unknown): boolean => {
    const queue: unknown[] = [error];
    const seen = new Set<unknown>();
    while (queue.length > 0) {
      const current = queue.shift();
      if (!current || typeof current !== 'object' || seen.has(current)) continue;
      seen.add(current);
      const code = (current as { code?: unknown }).code;
      if (code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return true;
      const cause = (current as { cause?: unknown }).cause;
      if (cause) queue.push(cause);
      const errors = (current as { errors?: unknown }).errors;
      if (Array.isArray(errors)) queue.push(...errors);
    }
    return false;
  };
  const warnedDeadProxies = new Set<string>();
  async function resolveDispatcher(url: string, bypassLoopback?: boolean): Promise<{ agent: Dispatcher; proxy: string | null }> {
    if (bypassLoopback && isLoopbackHost(new URL(url).hostname)) return { agent: defaultAgent, proxy: null };
    const proxy = await resolveProxy(url);
    if (proxy === null) return { agent: defaultAgent, proxy: null };
    let agent = proxies.get(proxy);
    if (agent === undefined) {
      // `factory` also builds the plain-HTTP forwarding client and `clientFactory` the CONNECT client; undici hands
      // neither of them the agent's own options.
      agent = new ProxyAgent({ uri: proxy, proxyTunnel: false, ...NO_READ_TIMEOUTS,
        factory: poolWithoutReadTimeouts, clientFactory: poolWithoutReadTimeouts,
        connect: { timeout: connectTimeout },
        requestTls: { rejectUnauthorized: true }, proxyTls: { rejectUnauthorized: true } });
      proxies.set(proxy, agent);
    }
    return { agent, proxy };
  }
  return {
    async fetch(input, init) {
      let url = input instanceof Request ? input.url : String(input);
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (identity && !headers.has('accept-encoding')) headers.set('accept-encoding', 'identity');
      const suppliedSignal = init?.signal ?? (input instanceof Request ? input.signal : null);
      const override = (init as ProxyRequestInit | undefined)?.requestTimeoutMs;
      const requestTimeout = override === null ? undefined : override ?? timeoutMs;
      const signal = requestTimeout === undefined ? suppliedSignal : AbortSignal.any([
        ...(suppliedSignal ? [suppliedSignal] : []), AbortSignal.timeout(requestTimeout),
      ]);
      let method = init?.method ?? (input instanceof Request ? input.method : 'GET');
      let body = init?.body ?? (input instanceof Request ? input.body : undefined);
      const redirect = init?.redirect ?? (input instanceof Request ? input.redirect : 'follow');
      for (let redirects = 0; ; redirects++) {
        const resolved = await resolveDispatcher(url, (init as ProxyRequestInit | undefined)?.bypassLoopback);
        const options: RequestInit & { dispatcher: Dispatcher; duplex?: 'half' } = {
          ...init, method, body, headers, signal, redirect: 'manual', dispatcher: resolved.agent,
          ...(body instanceof ReadableStream ? { duplex: 'half' as const } : {}),
        };
        let response: Response;
        try {
          response = await globalThis.fetch(url, options);
        } catch (error) {
          const canRetryBody = !(body instanceof ReadableStream && body.locked);
          if (resolved.proxy !== null && isLoopbackProxy(resolved.proxy) && isUnreachableProxyError(error) && canRetryBody) {
            if (!warnedDeadProxies.has(resolved.proxy)) {
              warnedDeadProxies.add(resolved.proxy);
              log.warn(`本地代理 ${new URL(resolved.proxy).origin} 不可达（连接被拒），已自动降级直连`);
            }
            const directOptions: RequestInit & { dispatcher: Dispatcher; duplex?: 'half' } = {
              ...options,
              dispatcher: defaultAgent,
            };
            response = await globalThis.fetch(url, directOptions);
          } else {
            throw error;
          }
        }
        if (![301, 302, 303, 307, 308].includes(response.status) || redirect === 'manual') return response;
        const location = response.headers.get('location');
        if (location === null) return response;
        let next: URL;
        try { next = new URL(location, url); }
        catch { return response; } // reqwest returns the response for an invalid Location
        await response.body?.cancel();
        if (redirect === 'error') throw new TypeError('unexpected redirect');
        // reqwest Policy::limited(10) counts the initial URL in previous().
        if (redirects + 1 >= 10) throw new TypeError('too many redirects');
        if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new TypeError('URL scheme is not allowed');
        const previous = new URL(url);
        if (previous.hostname !== next.hostname || portOf(previous) !== portOf(next)) {
          for (const name of ['authorization', 'cookie', 'cookie2', 'proxy-authorization', 'www-authenticate']) headers.delete(name);
        }
        if ((response.status === 301 || response.status === 302) && method.toUpperCase() === 'POST'
          || response.status === 303 && method.toUpperCase() !== 'HEAD') {
          method = 'GET'; body = undefined;
          for (const name of ['content-length', 'content-type', 'content-encoding', 'transfer-encoding']) headers.delete(name);
        }
        if (!(previous.protocol === 'https:' && next.protocol === 'http:')) {
          previous.username = ''; previous.password = ''; previous.hash = '';
          headers.set('referer', previous.href);
        } else headers.delete('referer');
        url = next.href;
      }
    },
    async close() { await Promise.all([defaultAgent, ...proxies.values()].map(agent => agent.destroy())); },
  };
}
