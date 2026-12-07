/**
 * Agent 控制内置浏览器时的私网防护（外壳侧）。
 *
 * 对应 Rust：
 * - `crates/dstu-browser/src/browser/window.rs`：`navigation_allowed`、`NavigationPolicyHandle::
 *   validate_agent_target_for_agent`、`BoundedDnsResolver`（`AGENT_DNS_TIMEOUT` 2 s，单个 worker 卡住时 busy）
 * - `crates/dstu-core/src/net_policy.rs`：`ensure_resolved_addresses_are_public`
 *
 * 开关与 http 策略由 browser 插件经 `browser.setAgentNavigationPolicy` 推送；关闭时本模块不做任何事，
 * 用户自己浏览仍只受 web-security.ts 的 Tauri 规则约束。
 *
 * 判定点：
 * - `will-navigate` / `will-redirect`：同步部分（规范策略 + 地址字面量），命中即 `preventDefault`。
 * - `webRequest.onBeforeRequest`（主框架，每个重定向跳也会再触发）：完整判定，域名经该会话的 Chromium
 *   解析器解析，任一地址为私网/回环/链路本地、无结果或解析失败都取消请求。wry 的导航回调是同步的，
 *   Rust 在 UI 线程上阻塞解析；Electron 的导航事件不能等待异步结果，所以异步部分放在请求层，覆盖面相同。
 * - `webRequest.onHeadersReceived`：DNS 重绑定防护。解析判定与真实连接之间 DNS 可能变化，这里按
 *   Chromium 实际连接的服务器地址再判一次；经代理的请求连接的是代理地址，不判（与 Rust 一样，
 *   代理场景只靠解析判定）。
 */
import type { Event, Session, WebContents, WebContentsWillNavigateEventParams, WebContentsWillRedirectEventParams } from 'electron';
import { isInternalIp, isLoopbackIp, isUnspecifiedIp, parseIp } from '../../host/platform/net-policy/index.ts';
import {
  allowNavigationWithOptions,
  checkCrossAddressSpaceAccess,
  isBlockedForAgent,
  matchesLocalAccessGrant,
  navigationDenyMessage,
  validateLocalAccessGrant,
  type LocalAccessGrant,
  type LocalAccessScope,
} from '../../host/platform/net-policy/navigation.ts';

export type { LocalAccessGrant, LocalAccessScope } from '../../host/platform/net-policy/navigation.ts';

export const AGENT_DNS_TIMEOUT_MS = 2_000;
export const AGENT_DNS_CACHE_TTL_MS = 15_000;
const MAX_DNS_CACHE_ENTRIES = 512;
const NON_IDEMPOTENT_METHODS = new Set(['POST', 'PUT', 'DELETE', 'PATCH']);

export function isNonIdempotentMethod(method: string | undefined): boolean {
  return method !== undefined && NON_IDEMPOTENT_METHODS.has(method.trim().toUpperCase());
}

export interface AgentRequestCheckOptions {
  readonly method?: string;
  readonly bypassCache?: boolean;
  readonly initiator?: string | null;
  readonly isRedirect?: boolean;
}

export interface AgentNavigationPolicyState {
  agentPrivateNetworkGuard: boolean;
  agentAllowInsecureHttp: boolean;
}

export type AgentPrecheck =
  | { allow: true }
  | { block: string }
  | { resolve: { host: string; port: number } };

export type AgentHostAnswer = { addresses: string[] } | { error: string };

export type AgentNavigationBlocked = (url: string, reason: string, contents: WebContents | null) => void;

export interface AgentNavigationGuardOptions {
  /** 测试注入；缺省用最近安装的浏览器会话的 `resolveHost`。 */
  lookup?: (host: string) => Promise<string[]>;
  /** browser-content 会话尚未创建时（插件 preflight 先于建窗）使用的解析会话。 */
  fallbackSession?: Session;
  timeoutMs?: number;
  dnsCacheTtlMs?: number;
  now?: () => number;
  onBlocked?: AgentNavigationBlocked;
}

interface DnsCacheEntry {
  addresses: string[];
  expiresAt: number;
}

const LITERAL_BLOCKED = 'private/internal address literal is blocked for agent navigation';

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseAddress(raw: string) {
  return parseIp(raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw);
}

/** `ensure_resolved_addresses_are_public`，地址按解析器给出的原文报告。 */
export function resolvedAddressesVerdict(addresses: readonly string[]): string | null {
  if (addresses.length === 0) return 'DNS resolution returned no addresses';
  for (const raw of addresses) {
    const address = parseAddress(raw);
    if (address === null) return `DNS resolution failed: unexpected address ${JSON.stringify(raw)}`;
    if (isInternalIp(address)) return `DNS resolved to private/internal address ${raw}`;
  }
  return null;
}

function isLinkLocalOrMulticastIp(address: NonNullable<ReturnType<typeof parseAddress>>): boolean {
  if (address.version === 4) {
    const [a, b] = address.octets;
    return (a === 169 && b === 254) || (a >= 224 && a <= 239);
  }
  const [s0, s1, s2, s3, s4, s5, s6, s7] = address.segments;
  if ((s0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((s0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (s0 === 0 && s1 === 0 && s2 === 0 && s3 === 0 && s4 === 0 && s5 === 0xffff) {
    const a = (s6 >> 8) & 0xff;
    const b = s6 & 0xff;
    return (a === 169 && b === 254) || (a >= 224 && a <= 239);
  }
  return false;
}

/** 精确内网（`local`）授权域名的 DNS 判定：允许 RFC1918/ULA 等内网或公网，但硬拒未指定、回环、Link-Local（含云元数据）及组播地址（A2-C3）。 */
export function resolvedAddressesVerdictForLocalGrant(addresses: readonly string[]): string | null {
  if (addresses.length === 0) return 'DNS resolution returned no addresses';
  for (const raw of addresses) {
    const address = parseAddress(raw);
    if (address === null) return `DNS resolution failed: unexpected address ${JSON.stringify(raw)}`;
    if (isUnspecifiedIp(address) || isLoopbackIp(address) || isLinkLocalOrMulticastIp(address)) {
      return `DNS resolved to forbidden unspecified/loopback/link-local/multicast address ${raw} for local grant`;
    }
  }
  return null;
}

function isDirectProxyString(proxy: string): boolean {
  const directives = proxy
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  if (directives.length === 0) return true;
  return directives.some((part) => part.toUpperCase() === 'DIRECT');
}

function parseProxyHostLiteralsAndNames(proxy: string): { hasDirectFallback: boolean; hosts: string[] } {
  const directives = proxy
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  if (directives.length === 0) return { hasDirectFallback: true, hosts: [] };
  let hasDirectFallback = false;
  const hosts: string[] = [];
  for (const directive of directives) {
    const upper = directive.toUpperCase();
    if (upper === 'DIRECT') {
      hasDirectFallback = true;
      continue;
    }
    const match = /^(?:PROXY|HTTPS|HTTP|SOCKS5|SOCKS4|SOCKS)\s+(.+)$/i.exec(directive);
    if (!match) continue;
    const endpoint = match[1]!.trim();
    if (endpoint.startsWith('[')) {
      const closeIdx = endpoint.indexOf(']');
      if (closeIdx > 1) hosts.push(endpoint.slice(1, closeIdx).toLowerCase());
    } else {
      const lastColon = endpoint.lastIndexOf(':');
      const hostPart = lastColon > 0 ? endpoint.slice(0, lastColon) : endpoint;
      if (hostPart.trim() !== '') hosts.push(hostPart.trim().toLowerCase());
    }
  }
  return { hasDirectFallback, hosts };
}

function normalizeIpKey(raw: string): string {
  const parsed = parseAddress(raw.trim());
  if (parsed === null) return raw.trim().toLowerCase();
  if (parsed.version === 4) return parsed.octets.join('.');
  return parsed.segments.map((s) => s.toString(16)).join(':');
}

export class AgentNavigationGuard {
  /** 冷启动默认锁定态（fail-closed），待 Host/插件显式下发策略或握手就绪后再同步用户态（SEC-05）。 */
  private state: AgentNavigationPolicyState = { agentPrivateNetworkGuard: true, agentAllowInsecureHttp: false };
  private policyExplicitlySet = false;
  private readonly timeoutMs: number;
  private readonly dnsCacheTtlMs: number;
  private readonly now: () => number;
  private readonly injectedLookup: ((host: string) => Promise<string[]>) | null;
  private readonly onBlocked: AgentNavigationBlocked;
  private session: Session | null;
  private readonly sessions = new WeakSet<Session>();
  private readonly contents = new WeakSet<WebContents>();
  private readonly dnsCache = new Map<string, DnsCacheEntry>();
  private readonly localGrants = new Map<string, LocalAccessGrant>();
  /** 按 webContents.id 维护前一次已提交文档的权威 Origin，防 initiator 剥离/'null' 绕过跨地址空间校验（A2-C3）。 */
  private readonly committedOriginByContentsId = new Map<number, string>();
  /** 宿主 `startTabLoad` 主动发起顶层 `loadURL` 的一次性白名单令牌（避免公网标签页切往合法授权 localhost 顶层导航被误拦）。 */
  private readonly hostNavigationTokens = new Map<number, { targetKey: string; expiresAt: number }>();
  /** 按 hostname 隔离的超时未决计数，避免单慢域名 2s 超时阻塞全局解析（RT-B1）。 */
  private readonly stuckByHost = new Map<string, number>();

  constructor(options: AgentNavigationGuardOptions = {}) {
    this.injectedLookup = options.lookup ?? null;
    this.session = options.fallbackSession ?? null;
    this.timeoutMs = options.timeoutMs ?? AGENT_DNS_TIMEOUT_MS;
    this.dnsCacheTtlMs = options.dnsCacheTtlMs ?? AGENT_DNS_CACHE_TTL_MS;
    this.now = options.now ?? Date.now;
    this.onBlocked = options.onBlocked ?? (() => undefined);
  }

  get policy(): AgentNavigationPolicyState {
    return { ...this.state };
  }

  get enabled(): boolean {
    return this.state.agentPrivateNetworkGuard;
  }

  setPolicy(value: unknown): void {
    if (value === null || typeof value !== 'object') throw new Error('invalid agent navigation policy: expected an object');
    const record = value as Record<string, unknown>;
    for (const field of ['agentPrivateNetworkGuard', 'agentAllowInsecureHttp'] as const) {
      if (typeof record[field] !== 'boolean') throw new Error(`invalid agent navigation policy: ${field} must be a boolean`);
    }
    this.policyExplicitlySet = true;
    this.state = {
      agentPrivateNetworkGuard: record.agentPrivateNetworkGuard as boolean,
      agentAllowInsecureHttp: record.agentAllowInsecureHttp as boolean,
    };
    if (!this.state.agentPrivateNetworkGuard) {
      this.dnsCache.clear();
    }
  }

  /**
   * 授予端口级 Loopback（`localhost:<port>` / `127.0.0.1:<port>` / `[::1]:<port>`）或
   * 精确内网 `origin`（`scheme + host + port`）访问许可；非法/泛后缀/未指定地址抛错硬拒。
   */
  grantLocalAccess(origin: string, scope: LocalAccessScope): LocalAccessGrant {
    const validation = validateLocalAccessGrant(origin, scope);
    if (!validation.ok) {
      throw new Error(`invalid local access grant: ${validation.reason}`);
    }
    this.localGrants.set(validation.grant.origin, validation.grant);
    return validation.grant;
  }

  /** 撤销已授予的精确 `origin` 本地/内网访问许可。 */
  revokeLocalAccess(origin: string): boolean {
    const trimmed = origin.trim();
    if (this.localGrants.delete(trimmed)) return true;
    try {
      const parsed = new URL(trimmed);
      const rawScheme = parsed.protocol.slice(0, -1).toLowerCase();
      const host = parsed.hostname.replace(/\.+$/, '').toLowerCase();
      const port = parsed.port !== '' ? Number(parsed.port) : rawScheme === 'http' ? 80 : 443;
      const defaultPort = rawScheme === 'http' ? 80 : 443;
      const canonical = port === defaultPort ? `${rawScheme}://${host}` : `${rawScheme}://${host}:${port}`;
      return this.localGrants.delete(canonical);
    } catch {
      return false;
    }
  }

  /** 列出当前生效的全部本地/内网精确授权。 */
  listLocalAccessGrants(): LocalAccessGrant[] {
    return [...this.localGrants.values()];
  }

  private findGrant(url: string): LocalAccessGrant | null {
    if (this.localGrants.size === 0) return null;
    return matchesLocalAccessGrant(url, this.localGrants.values());
  }

  /**
   * Host 异常退出或重启时的默认锁定态（fail-closed）：
   * 强制开启私网防护、禁止明文 HTTP、清空 DNS 缓存与临时本地授权，避免崩溃窗口意外放开私网访问。
   */
  lockdown(): void {
    this.state = { agentPrivateNetworkGuard: true, agentAllowInsecureHttp: false };
    this.policyExplicitlySet = false;
    this.dnsCache.clear();
    this.localGrants.clear();
  }

  /**
   * Host 进程完成握手进入 ready 态时调用：
   * 若插件在启动期尚未显式推送 Agent 锁定策略，则对齐 Host `NavigationPolicyHandle` 的用户态初始默认值，
   * 确保用户首屏浏览不被冷启动锁误杀；而任何 Agent 会话均会在建窗/导航前显式调用 `setPolicy({ agentPrivateNetworkGuard: true })`。
   */
  unlockForHostReady(): void {
    if (this.policyExplicitlySet) return;
    this.state = { agentPrivateNetworkGuard: false, agentAllowInsecureHttp: false };
    this.dnsCache.clear();
  }

  /** 显式关闭 Agent 防护并清空缓存与临时授权。 */
  reset(): void {
    this.state = { agentPrivateNetworkGuard: false, agentAllowInsecureHttp: false };
    this.policyExplicitlySet = true;
    this.dnsCache.clear();
    this.localGrants.clear();
    this.hostNavigationTokens.clear();
  }

  private normalizeHostNavigationKey(rawUrl: string): string | null {
    const trimmed = rawUrl.trim();
    if (trimmed === '') return null;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.origin.toLowerCase();
      }
      return parsed.href;
    } catch {
      return trimmed;
    }
  }

  /** 为宿主 `startTabLoad` 主动 `loadURL` 注册短有效期一次性白名单令牌。 */
  allowHostInitiatedNavigation(contentsId: number, url: string, ttlMs = 15_000): void {
    if (!Number.isInteger(contentsId)) return;
    const targetKey = this.normalizeHostNavigationKey(url);
    if (targetKey === null) return;
    this.hostNavigationTokens.set(contentsId, {
      targetKey,
      expiresAt: this.now() + Math.max(500, ttlMs),
    });
  }

  private consumeHostInitiatedNavigation(contentsId: number | undefined, url: string): boolean {
    if (typeof contentsId !== 'number') return false;
    const entry = this.hostNavigationTokens.get(contentsId);
    if (entry === undefined) return false;
    if (this.now() > entry.expiresAt) {
      this.hostNavigationTokens.delete(contentsId);
      return false;
    }
    const reqKey = this.normalizeHostNavigationKey(url);
    if (reqKey !== null && reqKey === entry.targetKey) {
      this.hostNavigationTokens.delete(contentsId);
      return true;
    }
    return false;
  }

  /** 弹窗子窗口继承 opener 标签页当前已提交 Origin，防 `about:blank` 弹窗剥离来源跨站打 localhost。 */
  inheritCommittedOrigin(
    childContentsId: number,
    openerContentsId?: number | null,
    fallbackOpenerUrl?: string | null,
  ): void {
    if (!Number.isInteger(childContentsId)) return;
    if (typeof openerContentsId === 'number') {
      const inherited = this.committedOriginByContentsId.get(openerContentsId);
      if (inherited !== undefined) {
        this.committedOriginByContentsId.set(childContentsId, inherited);
        return;
      }
    }
    if (typeof fallbackOpenerUrl === 'string' && fallbackOpenerUrl.trim() !== '') {
      try {
        const parsed = new URL(fallbackOpenerUrl);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          this.committedOriginByContentsId.set(childContentsId, parsed.origin);
        }
      } catch (err) {
        void err;
      }
    }
  }

  private getCachedAddresses(host: string): string[] | null {
    if (this.dnsCacheTtlMs <= 0) return null;
    const key = host.trim().toLowerCase();
    const entry = this.dnsCache.get(key);
    if (!entry) return null;
    if (this.now() >= entry.expiresAt) {
      this.dnsCache.delete(key);
      return null;
    }
    return entry.addresses;
  }

  private setCachedAddresses(host: string, addresses: readonly string[]): void {
    if (this.dnsCacheTtlMs <= 0) return;
    const key = host.trim().toLowerCase();
    if (this.dnsCache.size >= MAX_DNS_CACHE_ENTRIES && !this.dnsCache.has(key)) {
      const oldestKey = this.dnsCache.keys().next().value;
      if (oldestKey !== undefined) this.dnsCache.delete(oldestKey);
    }
    this.dnsCache.set(key, {
      addresses: [...addresses],
      expiresAt: this.now() + this.dnsCacheTtlMs,
    });
  }

  /** `navigation_allowed` 不需要解析的部分。 */
  precheck(url: string): AgentPrecheck {
    if (!this.state.agentPrivateNetworkGuard) return { allow: true };
    const matchedGrant = this.findGrant(url);
    if (matchedGrant !== null) {
      if (matchedGrant.scope === 'loopback') return { allow: true };
      let parsedGranted: URL;
      try { parsedGranted = new URL(url); }
      catch { return { block: LITERAL_BLOCKED }; }
      if (parseAddress(parsedGranted.hostname) !== null) return { allow: true };
      return { resolve: { host: parsedGranted.hostname, port: matchedGrant.port } };
    }
    const denial = allowNavigationWithOptions(url, this.state.agentAllowInsecureHttp);
    if (denial !== null) return { block: navigationDenyMessage(denial) };
    if (isBlockedForAgent(url)) return { block: LITERAL_BLOCKED };
    let parsed: URL;
    try { parsed = new URL(url); }
    catch { return { block: LITERAL_BLOCKED }; }
    if (parseAddress(parsed.hostname) !== null) return { allow: true };
    const port = parsed.port !== ''
      ? Number(parsed.port)
      : parsed.protocol === 'http:' ? 80 : parsed.protocol === 'https:' ? 443 : null;
    if (port === null) return { block: 'missing port for agent navigation' };
    return { resolve: { host: parsed.hostname, port } };
  }

  /**
   * Subresource SSRF precheck (`xhr`, `fetch`, `script`, `image`, `stylesheet`, `subFrame`, `webSocket`, etc.).
   * Exempts ONLY `data:` and `blob:` schemes; NEVER exempts `ws:` or `wss:`.
   */
  precheckSubresource(url: string): AgentPrecheck {
    if (!this.state.agentPrivateNetworkGuard) return { allow: true };
    let parsed: URL;
    try { parsed = new URL(url); }
    catch { return { block: LITERAL_BLOCKED }; }
    const scheme = parsed.protocol.endsWith(':')
      ? parsed.protocol.slice(0, -1).toLowerCase()
      : parsed.protocol.toLowerCase();
    if (scheme === 'data' || scheme === 'blob') return { allow: true };
    if (scheme !== 'http' && scheme !== 'https' && scheme !== 'ws' && scheme !== 'wss') {
      return { block: `scheme '${scheme}' is not allowed for agent subresource request` };
    }
    const matchedGrant = this.findGrant(url);
    if (matchedGrant !== null) {
      if (matchedGrant.scope === 'loopback') return { allow: true };
      if (parseAddress(parsed.hostname) !== null) return { allow: true };
      return { resolve: { host: parsed.hostname, port: matchedGrant.port } };
    }
    if (isBlockedForAgent(url)) return { block: LITERAL_BLOCKED };
    if (parseAddress(parsed.hostname) !== null) return { allow: true };
    const port = parsed.port !== ''
      ? Number(parsed.port)
      : scheme === 'http' || scheme === 'ws' ? 80 : 443;
    if (!Number.isFinite(port)) return { block: 'missing port for agent subresource request' };
    return { resolve: { host: parsed.hostname, port } };
  }

  async check(url: string, options: AgentRequestCheckOptions = {}): Promise<string | null> {
    if (!this.state.agentPrivateNetworkGuard) return null;
    const matchedGrant = this.findGrant(url);
    if (matchedGrant !== null && options.initiator === 'null') {
      return `opaque 'null' initiator is not allowed to access granted ${matchedGrant.scope} origin '${matchedGrant.origin}'`;
    }
    if ((options.isRedirect || matchedGrant !== null) && options.initiator) {
      const crossSpace = checkCrossAddressSpaceAccess({
        targetUrl: url,
        targetAddressSpace: matchedGrant?.scope,
        initiator: options.initiator,
        isMainFrame: true,
        isRedirect: true,
        matchedGrant,
      });
      if (crossSpace !== null) return crossSpace;
    }
    const pre = this.precheck(url);
    if ('allow' in pre) return null;
    if ('block' in pre) return pre.block;
    const skipCache = options.bypassCache === true || isNonIdempotentMethod(options.method);
    const answer = await this.resolveHost(pre.resolve.host);
    if ('error' in answer) return answer.error;
    if (!skipCache) {
      this.setCachedAddresses(pre.resolve.host, answer.addresses);
    }
    return matchedGrant?.scope === 'local'
      ? resolvedAddressesVerdictForLocalGrant(answer.addresses)
      : resolvedAddressesVerdict(answer.addresses);
  }

  async checkSubresource(url: string, options: AgentRequestCheckOptions = {}): Promise<string | null> {
    if (!this.state.agentPrivateNetworkGuard) return null;
    const matchedGrant = this.findGrant(url);
    if (matchedGrant !== null) {
      const initiatorVerdict = checkCrossAddressSpaceAccess({
        targetUrl: url,
        targetAddressSpace: matchedGrant.scope,
        initiator: options.initiator ?? null,
        isMainFrame: false,
        matchedGrant,
      });
      if (initiatorVerdict !== null) return initiatorVerdict;
    }
    const pre = this.precheckSubresource(url);
    if ('allow' in pre) return null;
    if ('block' in pre) return pre.block;
    const skipCache = options.bypassCache === true || isNonIdempotentMethod(options.method);
    if (!skipCache) {
      const cached = this.getCachedAddresses(pre.resolve.host);
      if (cached !== null) {
        return matchedGrant?.scope === 'local'
          ? resolvedAddressesVerdictForLocalGrant(cached)
          : resolvedAddressesVerdict(cached);
      }
    }
    const answer = await this.resolveHost(pre.resolve.host);
    if ('error' in answer) return answer.error;
    if (!skipCache) {
      this.setCachedAddresses(pre.resolve.host, answer.addresses);
    }
    return matchedGrant?.scope === 'local'
      ? resolvedAddressesVerdictForLocalGrant(answer.addresses)
      : resolvedAddressesVerdict(answer.addresses);
  }

  /**
   * 按 `hostname` 隔离的 2 s 有界 DNS 解析：
   * 仅当同一 `hostname` 存在超时未决解析时返回 busy，不阻塞其他域名的并发解析（RT-B1）。
   */
  resolveHost(host: string): Promise<AgentHostAnswer> {
    const key = host.trim().toLowerCase();
    if ((this.stuckByHost.get(key) ?? 0) > 0) return Promise.resolve({ error: 'DNS resolver is busy' });
    let lookup: Promise<string[]>;
    try {
      lookup = this.lookup(host);
    } catch (error) {
      return Promise.resolve({ error: `DNS resolver unavailable: ${messageOf(error)}` });
    }
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled: Promise<AgentHostAnswer> = lookup.then(
      (addresses) => ({ addresses: [...addresses] }),
      (error: unknown) => ({ error: `DNS resolution failed: ${messageOf(error)}` }),
    );
    const timeout = new Promise<AgentHostAnswer>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        this.stuckByHost.set(key, (this.stuckByHost.get(key) ?? 0) + 1);
        resolve({ error: 'DNS resolution timed out' });
      }, this.timeoutMs);
    });
    void settled.then(() => {
      clearTimeout(timer);
      if (timedOut) {
        const next = (this.stuckByHost.get(key) ?? 1) - 1;
        if (next <= 0) this.stuckByHost.delete(key);
        else this.stuckByHost.set(key, next);
      }
    });
    return Promise.race([settled, timeout]);
  }

  /** 重绑定防护：Chromium 实际连接的服务器地址。没有套接字地址（缓存等）时无从判定。 */
  // RUST-FIX(RF-W06-agent-dns-rebinding-recheck): Rust 只判自己解析的地址，WebView 连接前再解析一次，TTL 0 的重绑定域名可借此连到内网。
  connectedAddressBlocked(ip: string | undefined): string | null {
    if (!this.state.agentPrivateNetworkGuard || ip === undefined || ip === '') return null;
    return resolvedAddressesVerdict([ip]);
  }

  /** 浏览器会话（`session.fromPath(profileDir)`）上的请求层判定；每个会话只装一次。 */
  installSession(ses: Session): void {
    this.session = ses;
    if (this.sessions.has(ses)) return;
    this.sessions.add(ses);
    ses.webRequest.onBeforeRequest((details, callback) => {
      if (!this.enabled) {
        callback({});
        return;
      }
      const proxyCheck = typeof ses.resolveProxy === 'function'
        ? ses.resolveProxy(details.url).then(isDirectProxyString, () => false)
        : Promise.resolve(true);

      void proxyCheck.then((isDirect) => {
        const bypassCache = !isDirect || isNonIdempotentMethod(details.method);
        const rawInitiator = (details as typeof details & { initiator?: string }).initiator ?? null;
        const contentsId = (details as typeof details & { webContentsId?: number }).webContentsId ?? details.webContents?.id;
        const isMainFrame = details.resourceType === 'mainFrame';
        const isHostInitiatedLoad = isMainFrame && this.consumeHostInitiatedNavigation(contentsId, details.url);
        let initiator: string | null;
        if (isHostInitiatedLoad) {
          initiator = null;
        } else if (rawInitiator === 'null') {
          // Preserve explicit opaque `'null'` initiator when no committed origin exists so `matchedGrant !== null` blocks it,
          // or attribute to the owning tab's committed origin when present.
          initiator = (typeof contentsId === 'number' ? this.committedOriginByContentsId.get(contentsId) : undefined) ?? 'null';
        } else if ((rawInitiator === null || rawInitiator === '') && typeof contentsId === 'number') {
          initiator = this.committedOriginByContentsId.get(contentsId) ?? rawInitiator;
        } else {
          initiator = rawInitiator;
        }
        const checkOptions: AgentRequestCheckOptions = {
          method: details.method,
          bypassCache,
          initiator,
        };
        return isMainFrame
          ? this.check(details.url, checkOptions)
          : this.checkSubresource(details.url, checkOptions);
      }).then((reason) => {
        if (reason !== null) this.onBlocked(details.url, reason, details.webContents ?? null);
        // RUST-FIX(RF-W06-agent-block-request-level-error-page): Rust 的同步拦截停在原页；请求层取消后 Chromium 在被拦 URL 上提交 ERR_BLOCKED_BY_CLIENT 错误页。
        callback(reason === null ? {} : { cancel: true });
      });
    });
    ses.webRequest.onHeadersReceived((details, callback) => {
      if (!this.enabled) {
        callback({});
        return;
      }
      // Electron 45 运行时带 `ip`（与 onResponseStarted 相同），类型声明里缺这一项。
      const { ip } = details as typeof details & { ip?: string };
      const matchedGrant = this.findGrant(details.url);
      if (matchedGrant?.scope === 'loopback') {
        callback({});
        return;
      }
      const reason = matchedGrant?.scope === 'local'
        ? (ip === undefined || ip === '' ? null : resolvedAddressesVerdictForLocalGrant([ip]))
        : this.connectedAddressBlocked(ip);
      if (reason === null) {
        callback({});
        return;
      }
      const resolveProxyPromise = typeof ses.resolveProxy === 'function'
        ? ses.resolveProxy(details.url).catch(() => 'DIRECT')
        : Promise.resolve('DIRECT');
      void resolveProxyPromise.then(async (proxyStr) => {
        const { hasDirectFallback, hosts } = parseProxyHostLiteralsAndNames(proxyStr);
        // 代理模式下仍保留远端连接 IP 校验：
        // - 若含 `; DIRECT` 回退，绝不允许私网/回环连接 IP 借代理由头放行；
        // - 若为纯代理（如本地 127.0.0.1:7890），仅当实际连接 IP 精确等于已配置代理服务器自身地址时才豁免，
        //   任何其他私网/内网/元数据远端连接 IP 一律拦截。
        if (!hasDirectFallback && hosts.length > 0 && ip !== undefined && ip !== '') {
          const connectedKey = normalizeIpKey(ip);
          for (const proxyHost of hosts) {
            if (parseAddress(proxyHost) !== null) {
              if (normalizeIpKey(proxyHost) === connectedKey) {
                callback({});
                return;
              }
            } else {
              const resolvedProxy = await this.resolveHost(proxyHost);
              if (
                'addresses' in resolvedProxy &&
                resolvedProxy.addresses.some((addr) => normalizeIpKey(addr) === connectedKey)
              ) {
                callback({});
                return;
              }
            }
          }
        }
        this.onBlocked(details.url, reason, details.webContents ?? null);
        callback({ cancel: true });
      });
    });
  }

  /** browser-content 的同步导航判定（与 web-security.ts 的 Tauri 规则叠加）。 */
  attachContents(contents: WebContents): void {
    if (this.contents.has(contents)) return;
    this.contents.add(contents);
    const recordCommittedOrigin = (rawUrl: string): void => {
      if (typeof contents.id !== 'number') return;
      try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          this.committedOriginByContentsId.set(contents.id, parsed.origin);
        } else {
          this.committedOriginByContentsId.delete(contents.id);
        }
      } catch {
        this.committedOriginByContentsId.delete(contents.id);
      }
    };
    if (typeof contents.getURL === 'function') {
      const initialUrl = contents.getURL();
      if (initialUrl) recordCommittedOrigin(initialUrl);
    }
    contents.on('did-navigate', (_event, url) => {
      recordCommittedOrigin(url || (typeof contents.getURL === 'function' ? contents.getURL() : ''));
    });
    contents.on('destroyed', () => {
      if (typeof contents.id === 'number') {
        this.committedOriginByContentsId.delete(contents.id);
      }
    });
    contents.on('will-navigate', (event: Event<WebContentsWillNavigateEventParams>) => {
      if (!event.isMainFrame || event.isSameDocument) return;
      const verdict = this.precheck(event.url);
      if (!('block' in verdict)) return;
      event.preventDefault();
      this.onBlocked(event.url, verdict.block, contents);
    });
    contents.on('will-redirect', (event: Event<WebContentsWillRedirectEventParams>) => {
      if (!event.isMainFrame || event.isSameDocument) return;
      const verdict = this.precheck(event.url);
      if ('block' in verdict) {
        event.preventDefault();
        this.onBlocked(event.url, verdict.block, contents);
        return;
      }
      if (!this.enabled) return;
      const matchedGrant = this.findGrant(event.url);
      const sourceUrl = typeof contents.getURL === 'function' ? contents.getURL() : '';
      const crossSpace = checkCrossAddressSpaceAccess({
        targetUrl: event.url,
        targetAddressSpace: matchedGrant?.scope,
        initiator: sourceUrl,
        isMainFrame: true,
        isRedirect: true,
        matchedGrant,
      });
      if (crossSpace !== null) {
        event.preventDefault();
        this.onBlocked(event.url, crossSpace, contents);
      }
    });
  }

  private lookup(host: string): Promise<string[]> {
    if (this.injectedLookup !== null) return this.injectedLookup(host);
    const ses = this.session;
    if (ses === null) throw new Error('no browser session to resolve with');
    return ses.resolveHost(host).then((result) => result.endpoints.map((endpoint) => endpoint.address));
  }
}
