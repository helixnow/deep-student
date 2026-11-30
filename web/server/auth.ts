/**
 * Access-token authentication, HttpOnly session cookie exchange, and Same-Origin CSRF check for WebUI.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

export const SESSION_COOKIE_NAME = 'ds_web_session';
export const SESSION_COOKIE_MAX_AGE_SEC = 2_592_000;

const SESSION_TOKEN_VERSION = 'v1';
const MAX_REVOKED_SESSIONS = 4096;

interface SessionState {
  readonly secret: Buffer;
  epoch: number;
  readonly revokedIds: Set<string>;
}

const sessionStates = new WeakMap<WebAuthConfig, SessionState>();

export interface WebAuthConfig {
  /** Required token; `null` disables token auth (`DS_WEB_NO_AUTH=1`). */
  token: string | null;
}

function getSessionState(auth: WebAuthConfig): SessionState {
  let state = sessionStates.get(auth);
  if (!state) {
    state = {
      secret: randomBytes(32),
      epoch: 1,
      revokedIds: new Set<string>(),
    };
    sessionStates.set(auth, state);
  }
  return state;
}

function deriveSessionSigningKey(rootToken: string, state: SessionState): Buffer {
  return createHmac('sha256', state.secret).update(rootToken, 'utf8').digest();
}

interface ParsedSessionToken {
  readonly epoch: number;
  readonly sessionId: string;
  readonly issuedAtSec: number;
  readonly expiresAtSec: number;
  readonly signingInput: string;
  readonly mac: string;
}

function parseSessionToken(raw: string): ParsedSessionToken | null {
  const parts = raw.split('.');
  if (parts.length !== 6) return null;
  const [version, epochStr, sessionId, issuedAtStr, expiresAtStr, mac] = parts as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  if (version !== SESSION_TOKEN_VERSION) return null;
  if (!/^\d+$/.test(epochStr) || !/^\d+$/.test(issuedAtStr) || !/^\d+$/.test(expiresAtStr)) return null;
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(sessionId)) return null;
  if (!/^[A-Za-z0-9_-]{43}$/.test(mac)) return null;
  const epoch = Number(epochStr);
  const issuedAtSec = Number(issuedAtStr);
  const expiresAtSec = Number(expiresAtStr);
  if (!Number.isSafeInteger(epoch) || epoch < 1) return null;
  if (!Number.isSafeInteger(issuedAtSec) || !Number.isSafeInteger(expiresAtSec) || expiresAtSec < issuedAtSec) {
    return null;
  }
  return {
    epoch,
    sessionId,
    issuedAtSec,
    expiresAtSec,
    signingInput: `${version}.${epochStr}.${sessionId}.${issuedAtStr}.${expiresAtStr}`,
    mac,
  };
}

export function createWebAuth(options: { token?: string | null; disableAuth?: boolean } = {}): WebAuthConfig {
  if (options.disableAuth) {
    return { token: null };
  }
  const configured = options.token?.trim();
  const auth: WebAuthConfig =
    configured && configured.length > 0
      ? { token: configured }
      : { token: randomBytes(24).toString('hex') };
  getSessionState(auth);
  return auth;
}

/**
 * 签发独立、可吊销的 HMAC 会话令牌：Cookie 中绝不直接存放根访问令牌原文。
 *
 * 格式：`v1.<epoch>.<sessionId>.<issuedAtSec>.<expiresAtSec>.<hmacSha256Base64Url>`
 */
export function createSessionToken(
  auth: WebAuthConfig,
  options: { ttlSec?: number; nowMs?: number } = {},
): string {
  if (auth.token === null) {
    throw new Error('Cannot issue a session token when authentication is disabled');
  }
  const state = getSessionState(auth);
  const sessionId = randomBytes(16).toString('base64url');
  const issuedAtSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const ttlSec = Math.max(1, Math.floor(options.ttlSec ?? SESSION_COOKIE_MAX_AGE_SEC));
  const expiresAtSec = issuedAtSec + ttlSec;
  const signingInput = `${SESSION_TOKEN_VERSION}.${state.epoch}.${sessionId}.${issuedAtSec}.${expiresAtSec}`;
  const signingKey = deriveSessionSigningKey(auth.token, state);
  const mac = createHmac('sha256', signingKey).update(signingInput, 'utf8').digest('base64url');
  return `${signingInput}.${mac}`;
}

export function verifySessionToken(cookieValue: string, auth: WebAuthConfig, nowMs = Date.now()): boolean {
  if (auth.token === null) return false;
  const parsed = parseSessionToken(cookieValue);
  if (!parsed) return false;
  const state = getSessionState(auth);
  const signingKey = deriveSessionSigningKey(auth.token, state);
  const expectedMac = createHmac('sha256', signingKey).update(parsed.signingInput, 'utf8').digest('base64url');
  if (!constantTimeEquals(parsed.mac, expectedMac)) return false;
  if (parsed.epoch !== state.epoch) return false;
  if (state.revokedIds.has(parsed.sessionId)) return false;
  const nowSec = Math.floor(nowMs / 1000);
  if (nowSec > parsed.expiresAtSec) return false;
  return true;
}

/** 吊销单个会话令牌（例如登出或令牌泄露）；返回是否识别到属于当前实例的合法签名令牌。 */
export function revokeSessionToken(cookieValue: string, auth: WebAuthConfig): boolean {
  if (auth.token === null) return false;
  const parsed = parseSessionToken(cookieValue);
  if (!parsed) return false;
  const state = getSessionState(auth);
  const signingKey = deriveSessionSigningKey(auth.token, state);
  const expectedMac = createHmac('sha256', signingKey).update(parsed.signingInput, 'utf8').digest('base64url');
  if (!constantTimeEquals(parsed.mac, expectedMac)) return false;
  if (parsed.epoch !== state.epoch) return true;
  while (state.revokedIds.size >= MAX_REVOKED_SESSIONS) {
    const oldest = state.revokedIds.values().next().value;
    if (oldest === undefined) break;
    state.revokedIds.delete(oldest);
  }
  state.revokedIds.add(parsed.sessionId);
  return true;
}

/** 递增会话世代，立即作废此前签发的所有浏览器会话 Cookie（不影响根访问令牌）。 */
export function revokeAllSessions(auth: WebAuthConfig): void {
  const state = getSessionState(auth);
  state.epoch += 1;
  state.revokedIds.clear();
}

/**
 * 定长常量时间比较：先各自哈希成 32 字节再比。
 *
 * 直接比较原文时 `timingSafeEqual` 会按长度提前返回，令牌字节长度就从耗时里泄露出去了；
 * 哈希后两侧长度恒为 32，比较不会因为原文字节长度不同而提前返回（哈希本身仍需读取输入）。
 */
export function constantTimeEquals(a: string, b: string): boolean {
  const hashA = createHash('sha256').update(a, 'utf8').digest();
  const hashB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(hashA, hashB);
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  if (!cookieHeader) return {};
  const cookies: Record<string, string> = {};
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const rawValue = part.slice(eq + 1).trim();
    try {
      cookies[key] = decodeURIComponent(rawValue);
    } catch (error) {
      void error;
      cookies[key] = rawValue;
    }
  }
  return cookies;
}

export function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  return match ? match[1]!.trim() : null;
}

export function isRequestAuthenticated(req: IncomingMessage, url: URL, auth: WebAuthConfig): {
  authenticated: boolean;
  viaQueryToken: boolean;
} {
  if (auth.token === null) {
    return { authenticated: true, viaQueryToken: false };
  }
  const queryToken = url.searchParams.get('token');
  if (queryToken && constantTimeEquals(queryToken, auth.token)) {
    return { authenticated: true, viaQueryToken: true };
  }
  const bearer = extractBearerToken(req.headers.authorization);
  if (bearer && constantTimeEquals(bearer, auth.token)) {
    return { authenticated: true, viaQueryToken: false };
  }
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[SESSION_COOKIE_NAME];
  if (cookieToken && verifySessionToken(cookieToken, auth)) {
    return { authenticated: true, viaQueryToken: false };
  }
  return { authenticated: false, viaQueryToken: false };
}

export function setSessionCookie(res: ServerResponse, sessionToken: string, isSecure = false): void {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionToken)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${SESSION_COOKIE_MAX_AGE_SEC}`,
  ];
  if (isSecure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

const LOOPBACK_REMOTE_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/**
 * 是否值得信任请求里由代理写入的头（`X-Forwarded-Host` / `X-Forwarded-Proto` / `X-Forwarded-For`）。
 *
 * 只在两种情况下信任：显式开启（`DS_WEB_TRUST_PROXY=1` 或调用方传入 `trustProxy`），
 * 或请求本身就来自本机回环（Nginx / Caddy 反代到 `127.0.0.1:1428` 的典型部署）。
 * 公网直连的请求携带这些头一律无视，避免客户端伪造 `X-Forwarded-Proto: https` 之类。
 */
export function isTrustedProxyRequest(req: IncomingMessage, trustProxy = false): boolean {
  if (trustProxy || process.env.DS_WEB_TRUST_PROXY === '1') return true;
  const remote = req.socket?.remoteAddress ?? '';
  return LOOPBACK_REMOTE_ADDRESSES.has(remote);
}

function parseHttpOrigin(raw: string): URL | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * 反代场景下 `Host` 是 `127.0.0.1:1428`，浏览器 `Origin` 却是 `https://study.example.com`：
 * 只比 `Host` 会把所有登录/上传都判成跨站。来自受信代理时再接受 `X-Forwarded-Host` 的第一个值。
 *
 * Chromium 在部分同源表单提交 / 401→303 重定向 / 隐私策略场景下可能发送 `Origin: null`：
 * 此时结合浏览器不可伪造的 Fetch Metadata（`Sec-Fetch-Site: same-origin`）与同源 `Referer` 兜底核验，
 * 跨站页面、sandboxed iframe（`Sec-Fetch-Site: cross-site`）与裸 `Origin: null` 仍一律拒绝。
 */
export function isSameOriginRequest(req: IncomingMessage, options: { trustProxy?: boolean } = {}): boolean {
  const rawOrigin = req.headers.origin;
  const origin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
  if (!origin) return true;

  const trusted = isTrustedProxyRequest(req, options.trustProxy);
  const forwardedProto = trusted ? req.headers['x-forwarded-proto'] : undefined;
  const rawProto = Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto;
  const protocol = (req.socket as { encrypted?: boolean }).encrypted === true ||
    rawProto?.split(',')[0]?.trim().toLowerCase() === 'https' ? 'https:' : 'http:';

  const matchesTargetOrigin = (candidate: URL): boolean => {
    if (candidate.protocol !== protocol) return false;
    const candidateHost = candidate.host.toLowerCase();
    const matchesHost = (value: string): boolean => {
      try {
        return new URL(`${protocol}//${value}`).host.toLowerCase() === candidateHost;
      } catch {
        return false;
      }
    };
    const host = req.headers.host;
    if (typeof host === 'string' && matchesHost(host)) return true;
    if (!trusted) return false;
    const forwardedHost = req.headers['x-forwarded-host'];
    const rawForwarded = Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost;
    const firstForwarded = rawForwarded?.split(',')[0]?.trim().toLowerCase();
    return firstForwarded !== undefined && firstForwarded !== '' && matchesHost(firstForwarded);
  };

  if (origin.trim().toLowerCase() === 'null') {
    const rawSecFetchSite = req.headers['sec-fetch-site'];
    const secFetchSite = (Array.isArray(rawSecFetchSite) ? rawSecFetchSite[0] : rawSecFetchSite)?.trim().toLowerCase();
    const rawReferer = req.headers.referer;
    const referer = (Array.isArray(rawReferer) ? rawReferer[0] : rawReferer)?.trim();
    const parsedReferer = referer ? parseHttpOrigin(referer) : null;
    if (referer && (!parsedReferer || !matchesTargetOrigin(parsedReferer))) {
      return false;
    }
    if (secFetchSite !== undefined && secFetchSite !== '') {
      return secFetchSite === 'same-origin';
    }
    return parsedReferer !== null && matchesTargetOrigin(parsedReferer);
  }

  const parsedOrigin = parseHttpOrigin(origin);
  if (!parsedOrigin) return false;
  return matchesTargetOrigin(parsedOrigin);
}

/** 限流用的客户端标识：只有受信代理给出的 `X-Forwarded-For` 才采信，否则一律用 socket 地址。 */
export function clientAddressForRequest(req: IncomingMessage, options: { trustProxy?: boolean } = {}): string {
  if (isTrustedProxyRequest(req, options.trustProxy)) {
    const forwardedFor = req.headers['x-forwarded-for'];
    const rawForwarded = Array.isArray(forwardedFor) ? forwardedFor[0] : forwardedFor;
    const firstForwarded = rawForwarded?.split(',')[0]?.trim();
    if (firstForwarded) return firstForwarded;
  }
  return req.socket?.remoteAddress ?? 'unknown';
}

export interface AuthRateLimitStatus {
  blocked: boolean;
  /** `Retry-After` 秒数（未封禁时为 0）。 */
  retryAfterSec: number;
}

/**
 * 令牌爆破限流：滑动窗口内失败次数达到上限后封禁该客户端，直到最早一次失败滑出窗口。
 *
 * 内存有界（默认最多 2048 个客户端 key，每个 key 最多 maxFailures 个时间戳）。
 * 成功认证后由调用方 reset 清除该客户端的失败记录。
 */
export class AuthRateLimiter {
  private readonly failures = new Map<string, number[]>();
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;

  constructor(options: { maxFailures?: number; windowMs?: number; maxKeys?: number } = {}) {
    this.maxFailures = Math.max(1, options.maxFailures ?? 10);
    this.windowMs = Math.max(1, options.windowMs ?? 60_000);
    this.maxKeys = Math.max(1, options.maxKeys ?? 2048);
  }

  isBlocked(client: string): AuthRateLimitStatus {
    const entry = this.failures.get(client);
    if (!entry) return { blocked: false, retryAfterSec: 0 };
    const now = Date.now();
    while (entry.length > 0 && now - entry[0]! >= this.windowMs) entry.shift();
    if (entry.length === 0) {
      this.failures.delete(client);
      return { blocked: false, retryAfterSec: 0 };
    }
    if (entry.length < this.maxFailures) return { blocked: false, retryAfterSec: 0 };
    return { blocked: true, retryAfterSec: Math.max(1, Math.ceil((entry[0]! + this.windowMs - now) / 1000)) };
  }

  recordFailure(client: string): void {
    const now = Date.now();
    this.isBlocked(client);
    const entry = this.failures.get(client);
    if (!entry) {
      this.evictIfNeeded();
      this.failures.set(client, [now]);
      return;
    }
    if (entry.length < this.maxFailures) entry.push(now);
  }

  reset(client: string): void {
    this.failures.delete(client);
  }

  private evictIfNeeded(): void {
    while (this.failures.size >= this.maxKeys) {
      const oldest = this.failures.keys().next().value;
      if (oldest === undefined) return;
      this.failures.delete(oldest);
    }
  }
}
