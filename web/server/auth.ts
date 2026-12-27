/**
 * Access-token authentication, HttpOnly session cookie exchange, and Same-Origin CSRF check for WebUI.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { resolveOsDirs } from '../../host/platform/paths/os-dirs.ts';
import { createSecretsService, type SecureStore } from '../../host/platform/secrets/index.ts';
import { originPort } from './request-trust.ts';

export { clientAddressForRequest, isSameOriginRequest, isTrustedProxyRequest } from './request-trust.ts';

const SESSION_SECRET = 'web-session-signing';
export const SESSION_COOKIE_MAX_AGE_SEC = 2_592_000;

const SESSION_TOKEN_VERSION = 'v2';
const MAX_REVOKED_SESSIONS = 4096;

interface SessionState {
  readonly secret: Buffer;
  readonly tokenBinding: string;
  readonly store?: SecureStore;
  pending?: Promise<void>;
  epoch: number;
  readonly revokedIds: Set<string>;
}

const sessionStates = new WeakMap<WebAuthConfig, SessionState>();

export interface WebAuthConfig {
  /** Required token; `null` disables token auth (`DS_WEB_NO_AUTH=1`). */
  readonly token: string | null;
}

function getSessionState(auth: WebAuthConfig): SessionState {
  const state = sessionStates.get(auth);
  if (!state) throw new Error('Web sessions are unavailable');
  return state;
}

// Revocations must live as long as the signing key. Persist snapshots in order.
async function saveSessions(state: SessionState): Promise<void> {
  const { store } = state;
  if (!store) return;
  const value = JSON.stringify({
    secret: state.secret.toString('hex'),
    tokenBinding: state.tokenBinding,
    epoch: state.epoch,
    revokedIds: [...state.revokedIds],
  });
  const write = () => store.saveSecret(SESSION_SECRET, value);
  state.pending = state.pending ? state.pending.then(write, write) : write();
  await state.pending;
}

// Only a change of configured token rotates the stored key. Random launch
// tokens are deliberately absent from the persistent record.
function tokenBinding(secret: Buffer, configuredToken: string): string {
  return createHmac('sha256', secret).update('configured-token\0').update(configuredToken).digest('hex');
}

function sessionMac(state: SessionState, scope: string, input: string): string {
  return createHmac('sha256', state.secret).update(scope).update('\0').update(input).digest('base64url');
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

interface WebAuthOptions {
  token?: string | null;
  disableAuth?: boolean;
}

export function createWebAuth(options: WebAuthOptions = {}): WebAuthConfig {
  if (options.disableAuth) return { token: null };
  const configuredToken = options.token?.trim() ?? '';
  const auth = { token: configuredToken || randomBytes(24).toString('hex') };
  const secret = randomBytes(32);
  sessionStates.set(auth, { secret, tokenBinding: tokenBinding(secret, configuredToken), epoch: 1, revokedIds: new Set() });
  return auth;
}

/** Called after the gateway has acquired the data directory lock and initialized storage. */
export async function openWebAuth(options: WebAuthOptions, appDataDir: string, log: (msg: string) => void): Promise<WebAuthConfig> {
  const auth = createWebAuth(options);
  if (auth.token === null) return auth;
  const platform = process.platform === 'win32' || process.platform === 'darwin' ? process.platform : 'linux';
  const store = createSecretsService({
    os: resolveOsDirs(platform, process.env),
    log: { target: 'web-sessions', warn: log, error: log, info: log, debug: log, trace: log },
  }).openStore(appDataDir);
  const raw = await store.getSecret(SESSION_SECRET);
  if (raw !== null) {
    let record;
    try {
      record = JSON.parse(raw);
    } catch {
      throw new Error('Invalid stored WebUI session data');
    }
    if (typeof record?.secret !== 'string' || !/^[a-f0-9]{64}$/.test(record.secret) ||
      typeof record.tokenBinding !== 'string' || !/^[a-f0-9]{64}$/.test(record.tokenBinding) ||
      !Number.isSafeInteger(record.epoch) || record.epoch < 1 ||
      !Array.isArray(record.revokedIds) || record.revokedIds.length > MAX_REVOKED_SESSIONS ||
      !record.revokedIds.every((id: unknown) => typeof id === 'string' && /^[A-Za-z0-9_-]{22}$/.test(id))) {
      throw new Error('Invalid stored WebUI session data');
    }
    const secret = Buffer.from(record.secret, 'hex');
    if (constantTimeEquals(record.tokenBinding, tokenBinding(secret, options.token?.trim() ?? ''))) {
      sessionStates.set(auth, {
        secret, tokenBinding: record.tokenBinding, store,
        epoch: record.epoch, revokedIds: new Set(record.revokedIds),
      });
      return auth;
    }
  }
  const state = { ...getSessionState(auth), store };
  await saveSessions(state);
  sessionStates.set(auth, state);
  return auth;
}

/**
 * 签发独立、可吊销的 HMAC 会话令牌：Cookie 中绝不直接存放根访问令牌原文。
 *
 * 格式：`v2.<epoch>.<sessionId>.<issuedAtSec>.<expiresAtSec>.<hmacSha256Base64Url>`
 */
export function createSessionToken(
  auth: WebAuthConfig,
  scope: string,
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
  const mac = sessionMac(state, scope, signingInput);
  return `${signingInput}.${mac}`;
}

export function verifySessionToken(cookieValue: string, auth: WebAuthConfig, scope: string, nowMs = Date.now()): boolean {
  if (auth.token === null) return false;
  const parsed = parseSessionToken(cookieValue);
  if (!parsed) return false;
  const state = getSessionState(auth);
  const expectedMac = sessionMac(state, scope, parsed.signingInput);
  if (!constantTimeEquals(parsed.mac, expectedMac)) return false;
  if (parsed.epoch !== state.epoch) return false;
  if (state.revokedIds.has(parsed.sessionId)) return false;
  const nowSec = Math.floor(nowMs / 1000);
  if (nowSec >= parsed.expiresAtSec) return false;
  return true;
}

/** 吊销单个会话令牌（例如登出或令牌泄露）；返回是否识别到属于当前实例的合法签名令牌。 */
export async function revokeSessionToken(cookieValue: string, auth: WebAuthConfig, scope: string): Promise<boolean> {
  if (auth.token === null) return false;
  const parsed = parseSessionToken(cookieValue);
  if (!parsed) return false;
  const state = getSessionState(auth);
  const expectedMac = sessionMac(state, scope, parsed.signingInput);
  if (!constantTimeEquals(parsed.mac, expectedMac)) return false;
  if (parsed.epoch !== state.epoch) return true;
  if (state.revokedIds.size >= MAX_REVOKED_SESSIONS) {
    // Evicting a still-valid revocation would make the session usable again.
    await revokeAllSessions(auth);
  } else {
    state.revokedIds.add(parsed.sessionId);
    await saveSessions(state);
  }
  return true;
}

/** 递增会话世代，立即作废此前签发的所有浏览器会话 Cookie（不影响根访问令牌）。 */
export async function revokeAllSessions(auth: WebAuthConfig): Promise<void> {
  const state = getSessionState(auth);
  state.epoch += 1;
  state.revokedIds.clear();
  await saveSessions(state);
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

// Cookies are host-only, but browsers share them across ports. Give each
// port its own name and also authenticate the full origin inside the MAC.
export function sessionCookieName(origin: URL): string {
  return `ds_web_session_${originPort(origin)}`;
}

export function isRequestAuthenticated(req: IncomingMessage, origin: URL, auth: WebAuthConfig): boolean {
  if (auth.token === null) return true;
  const bearer = extractBearerToken(req.headers.authorization);
  if (bearer && constantTimeEquals(bearer, auth.token)) return true;
  const cookie = parseCookies(req.headers.cookie)[sessionCookieName(origin)];
  return !!cookie && verifySessionToken(cookie, auth, origin.origin);
}

export function setSessionCookie(res: ServerResponse, origin: URL, auth: WebAuthConfig): void {
  const parts = [
    `${sessionCookieName(origin)}=${createSessionToken(auth, origin.origin)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${SESSION_COOKIE_MAX_AGE_SEC}`,
  ];
  if (origin.protocol === 'https:') parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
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
