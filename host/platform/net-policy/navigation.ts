/**
 * 顶层导航策略（`crates/dstu-browser/src/browser/policy.rs`）与 Agent 私网硬拦截。
 *
 * 纯函数、无 I/O：browser 插件（`host/plugins/browser/src/policy.ts` 原样转出）与 Electron 外壳
 * （`electron/shell/browser-agent-guard.ts`）共用同一份判定，外壳不必依赖插件实现。
 */
import type { AddressSpace, IpAddress, Ipv6Address } from './api.ts';
import {
  classifyUrlAddressSpace,
  isForbiddenLocalGrantHost,
  isInternalIp,
  isLoopbackHost,
  isLoopbackIp,
  parseIp,
} from './ip.ts';

export type NavigationDenyReason =
  | { readonly type: 'InvalidUrl' }
  | { readonly type: 'ForbiddenScheme'; readonly scheme: string }
  | { readonly type: 'NonLoopbackHttp' }
  | { readonly type: 'MissingHost' }
  | { readonly type: 'AgentPrivateNetwork' };

export const FORBIDDEN_SCHEMES: readonly string[] = [
  'file', 'javascript', 'data', 'blob', 'tauri', 'asset', 'ipc',
];

/** Test/helper constructor for an IPv6 address with exactly eight groups. */
export function ipv6(segments: readonly number[]): Ipv6Address {
  if (segments.length !== 8) throw new Error(`IPv6 needs 8 segments, got ${segments.length}`);
  return { version: 6, segments: [...segments] as unknown as Ipv6Address['segments'] };
}

type ParsedHost =
  | { readonly kind: 'domain'; readonly value: string }
  | { readonly kind: 'ip'; readonly address: IpAddress };

function parsedHost(url: URL): ParsedHost | null {
  const hostname = url.hostname;
  if (hostname === '') return null;
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    const address = parseIp(hostname.slice(1, -1));
    return address === null ? { kind: 'domain', value: hostname } : { kind: 'ip', address };
  }
  const address = parseIp(hostname);
  if (address !== null) return { kind: 'ip', address };
  return { kind: 'domain', value: hostname };
}

function isLoopbackUrlHost(url: URL): boolean {
  const host = parsedHost(url);
  if (host === null) return false;
  if (host.kind === 'domain') return isLoopbackHost(host.value);
  return isLoopbackIp(host.address);
}

/** Agent-side hard block for private/internal targets. No DNS resolution. */
export function isBlockedForAgent(url: string): boolean {
  let parsed: URL;
  try { parsed = new URL(url); }
  catch { return true; }
  const host = parsedHost(parsed);
  if (host === null) return true;
  if (host.kind === 'domain') {
    const normalized = host.value.replace(/\.+$/, '').toLowerCase();
    return normalized === 'localhost' || normalized.endsWith('.localhost');
  }
  return isInternalIp(host.address);
}

export function allowNavigation(url: string): NavigationDenyReason | null {
  return allowNavigationWithOptions(url, false);
}

export function allowNavigationWithOptions(url: string, allowInsecureHttp: boolean): NavigationDenyReason | null {
  let parsed: URL;
  try { parsed = new URL(url); }
  catch { return { type: 'InvalidUrl' }; }
  const scheme = parsed.protocol.endsWith(':') ? parsed.protocol.slice(0, -1).toLowerCase() : parsed.protocol.toLowerCase();
  if (FORBIDDEN_SCHEMES.includes(scheme)) return { type: 'ForbiddenScheme', scheme };
  if (scheme === 'https') {
    if (parsed.hostname === '') return { type: 'MissingHost' };
    return null;
  }
  if (scheme === 'http') {
    if (parsed.hostname === '') return { type: 'MissingHost' };
    if (allowInsecureHttp || isLoopbackUrlHost(parsed)) return null;
    return { type: 'NonLoopbackHttp' };
  }
  return { type: 'ForbiddenScheme', scheme };
}

export function navigationDenyMessage(reason: NavigationDenyReason): string {
  switch (reason.type) {
    case 'InvalidUrl': return 'invalid URL';
    case 'ForbiddenScheme': return `scheme '${reason.scheme}' is not allowed for top-level navigation`;
    case 'NonLoopbackHttp': return 'http navigation is limited to loopback hosts';
    case 'MissingHost': return 'missing host';
    case 'AgentPrivateNetwork': return 'agent navigation to private/internal network is blocked';
  }
}

export type LocalAccessScope = 'loopback' | 'local';

export interface LocalAccessGrant {
  /** 规范化精确源（WHATWG URL.origin，绑定 scheme + host + port）。 */
  readonly origin: string;
  readonly scope: LocalAccessScope;
  readonly scheme: 'http' | 'https';
  readonly host: string;
  readonly port: number;
}

export type LocalAccessGrantValidation =
  | { readonly ok: true; readonly grant: LocalAccessGrant }
  | { readonly ok: false; readonly reason: string };

export interface CrossAddressSpaceCheckInput {
  readonly targetUrl: string;
  readonly targetAddressSpace?: AddressSpace;
  readonly initiator?: string | null;
  readonly initiatorAddressSpace?: AddressSpace;
  readonly isMainFrame: boolean;
  readonly isRedirect?: boolean;
  readonly matchedGrant?: LocalAccessGrant | null;
}

const ALLOWED_LOOPBACK_GRANT_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function hasExplicitPortInRawOrigin(rawOrigin: string): boolean {
  const withoutScheme = rawOrigin.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '');
  const authority = withoutScheme.split(/[/?#]/, 1)[0] ?? '';
  if (authority.startsWith('[')) {
    const closeBracket = authority.indexOf(']');
    if (closeBracket < 0) return false;
    return /^:\d+$/.test(authority.slice(closeBracket + 1));
  }
  const colonIndex = authority.lastIndexOf(':');
  if (colonIndex < 0) return false;
  return /^\d+$/.test(authority.slice(colonIndex + 1));
}

function normalizeHttpOrWsOrigin(urlOrOrigin: string): { scheme: 'http' | 'https'; host: string; port: number; origin: string } | null {
  let parsed: URL;
  try { parsed = new URL(urlOrOrigin); }
  catch { return null; }
  const rawScheme = parsed.protocol.endsWith(':')
    ? parsed.protocol.slice(0, -1).toLowerCase()
    : parsed.protocol.toLowerCase();
  const scheme: 'http' | 'https' | null = rawScheme === 'http' || rawScheme === 'ws'
    ? 'http'
    : rawScheme === 'https' || rawScheme === 'wss'
      ? 'https'
      : null;
  if (scheme === null || parsed.hostname === '') return null;
  const host = parsed.hostname.replace(/\.+$/, '').toLowerCase();
  const port = parsed.port !== '' ? Number(parsed.port) : scheme === 'http' ? 80 : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const defaultPort = scheme === 'http' ? 80 : 443;
  const origin = port === defaultPort ? `${scheme}://${host}` : `${scheme}://${host}:${port}`;
  return { scheme, host, port, origin };
}

/**
 * 校验并规范化本地回环端口授权（`loopback`）或校园内网精确源授权（`local`）。
 *
 * 硬性安全约束（RT-B1）：
 * - 严禁泛后缀或通配符（如 `*.edu.cn`、`https://*.edu.cn`、`http://localhost:*`）；
 * - 严禁 `0.0.0.0`（含 `0.0.0.0/8`）、`[::]`、`[::ffff:127.0.0.1]`、`[::ffff:0.0.0.0]`；
 * - 仅接受纯 `origin`（不允许 path/query/hash/userinfo）；
 * - `loopback` 必须显式指定端口且限定 `localhost:<port>` / `127.0.0.1:<port>` / `[::1]:<port>`；
 * - `local` 必须为非回环的精确 `scheme + host + port`。
 */
export function validateLocalAccessGrant(originInput: string, scope: LocalAccessScope): LocalAccessGrantValidation {
  if (typeof originInput !== 'string') {
    return { ok: false, reason: 'origin must be a non-empty string' };
  }
  const trimmed = originInput.trim();
  if (trimmed === '') {
    return { ok: false, reason: 'origin must be a non-empty string' };
  }
  if (trimmed.includes('*')) {
    return { ok: false, reason: 'wildcard origins are not allowed; specify an exact origin (scheme + host + port)' };
  }
  let parsed: URL;
  try { parsed = new URL(trimmed); }
  catch { return { ok: false, reason: 'invalid origin URL; expected exact scheme + host + port' }; }

  const rawScheme = parsed.protocol.endsWith(':')
    ? parsed.protocol.slice(0, -1).toLowerCase()
    : parsed.protocol.toLowerCase();
  if (rawScheme !== 'http' && rawScheme !== 'https') {
    return { ok: false, reason: `scheme '${rawScheme}' is not allowed for local access grant` };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, reason: 'credentials in origin are not allowed' };
  }
  if ((parsed.pathname !== '' && parsed.pathname !== '/') || parsed.search !== '' || parsed.hash !== '') {
    return { ok: false, reason: 'local access grant must be an exact origin without path, query, or hash' };
  }
  if (parsed.hostname === '') {
    return { ok: false, reason: 'missing host in origin' };
  }

  const host = parsed.hostname.replace(/\.+$/, '').toLowerCase();
  if (isForbiddenLocalGrantHost(host)) {
    return { ok: false, reason: `host '${host}' (unspecified or IPv4-mapped loopback) is hard-blocked for local access grant` };
  }

  const port = parsed.port !== '' ? Number(parsed.port) : rawScheme === 'http' ? 80 : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, reason: 'invalid port in origin' };
  }

  if (scope === 'loopback') {
    if (!ALLOWED_LOOPBACK_GRANT_HOSTS.has(host)) {
      return { ok: false, reason: `loopback grant host must be localhost, 127.0.0.1, or [::1], got '${host}'` };
    }
    if (!hasExplicitPortInRawOrigin(trimmed)) {
      return { ok: false, reason: 'loopback grant requires an explicit port (e.g. http://localhost:5173)' };
    }
  } else {
    if (isLoopbackUrlHost(parsed)) {
      return { ok: false, reason: 'loopback hosts must use scope "loopback" with an explicit port' };
    }
  }

  const defaultPort = rawScheme === 'http' ? 80 : 443;
  const origin = port === defaultPort ? `${rawScheme}://${host}` : `${rawScheme}://${host}:${port}`;
  return {
    ok: true,
    grant: {
      origin,
      scope,
      scheme: rawScheme,
      host,
      port,
    },
  };
}

/** 判定请求 URL 是否精确命中已授权的本地/内网 grant（兼容同源 `ws:`/`wss:` 映射到 `http:`/`https:`）。 */
export function matchesLocalAccessGrant(url: string, grants: Iterable<LocalAccessGrant>): LocalAccessGrant | null {
  const normalized = normalizeHttpOrWsOrigin(url);
  if (normalized === null) return null;
  if (isForbiddenLocalGrantHost(normalized.host)) return null;
  for (const grant of grants) {
    if (grant.scheme === normalized.scheme && grant.host === normalized.host && grant.port === normalized.port) {
      return grant;
    }
  }
  return null;
}

const ADDRESS_SPACE_RANK: Record<AddressSpace, number> = {
  public: 0,
  local: 1,
  loopback: 2,
};

/**
 * 跨地址空间跳转与非同源 `initiator` 借刀校验（RT-B1 / Chrome LNA）：
 * 1. 阻断低信任地址空间向更高私密空间（`public -> local/loopback`、`local -> loopback`）的重定向跳转；
 * 2. 对命中已授权 `localhost:<port>` 或精确内网 `origin` 的非主帧请求，强制校验 `initiator` 严格同源，
 *    防公网恶意页通过 `<form POST>`、`<img>`、`fetch`、WebSocket 借刀攻击。
 */
export function checkCrossAddressSpaceAccess(input: CrossAddressSpaceCheckInput): string | null {
  const targetNormalized = normalizeHttpOrWsOrigin(input.targetUrl);
  if (targetNormalized === null) return 'invalid target URL';
  if (isForbiddenLocalGrantHost(targetNormalized.host)) {
    return `target host '${targetNormalized.host}' is hard-blocked`;
  }

  const targetSpace = input.targetAddressSpace ?? classifyUrlAddressSpace(input.targetUrl);
  if (targetSpace === null) return 'invalid target URL';
  if (targetSpace === 'public') return null;

  const rawInitiator = input.initiator?.trim() ?? '';
  const isExplicitOpaqueNull = rawInitiator === 'null';
  const hasInitiator = rawInitiator !== '' && !isExplicitOpaqueNull;

  if (isExplicitOpaqueNull && input.matchedGrant) {
    return `opaque 'null' initiator is not allowed to access granted ${targetSpace} origin '${targetNormalized.origin}'`;
  }

  if (input.isRedirect) {
    if (isExplicitOpaqueNull) {
      return `cross-address-space redirect from opaque 'null' origin to ${targetSpace} target is blocked`;
    }
    if (!hasInitiator) return null;
    const initiatorNormalized = normalizeHttpOrWsOrigin(rawInitiator);
    if (initiatorNormalized !== null && initiatorNormalized.origin === targetNormalized.origin) {
      return null;
    }
    const sourceSpace = input.initiatorAddressSpace ?? classifyUrlAddressSpace(rawInitiator);
    if (sourceSpace !== null && ADDRESS_SPACE_RANK[sourceSpace] < ADDRESS_SPACE_RANK[targetSpace]) {
      return `cross-address-space redirect from ${sourceSpace} origin to ${targetSpace} target is blocked`;
    }
    return null;
  }

  if (!input.isMainFrame && input.matchedGrant) {
    if (!hasInitiator) {
      return 'non-main-frame request to granted local/loopback origin requires a matching same-origin initiator';
    }
    const initiatorNormalized = normalizeHttpOrWsOrigin(rawInitiator);
    if (initiatorNormalized === null || initiatorNormalized.origin !== targetNormalized.origin) {
      return `cross-origin initiator '${rawInitiator}' is not allowed to access granted ${targetSpace} origin '${targetNormalized.origin}'`;
    }
    return null;
  }

  if (!input.isMainFrame && hasInitiator) {
    const sourceSpace = input.initiatorAddressSpace ?? classifyUrlAddressSpace(rawInitiator);
    if (sourceSpace !== null && ADDRESS_SPACE_RANK[sourceSpace] < ADDRESS_SPACE_RANK[targetSpace]) {
      return `cross-address-space request from ${sourceSpace} initiator to ${targetSpace} target is blocked`;
    }
  }

  return null;
}
