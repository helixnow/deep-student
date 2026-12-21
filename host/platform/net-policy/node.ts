/**
 * `net_policy` / `fetch.rs` 中需要 Host 能力（DNS 解析）的部分，仅桌面。
 *
 * 可移植入口是 `./index.ts`（纯 URL/IP 判定）；本文件保留 `isSafeRemoteUrl` 与
 * `fetchBinaryWithCache`。移动端没有 DNS 解析，http 策略层对 `destination: 'public'` 失败关闭。
 */
import { lookup } from 'node:dns/promises';
import {
  isBlockedInternalIp,
  isForbiddenLocalGrantHost,
  isInternalIp,
  isLoopbackHost,
  parseIp,
} from './ip.ts';

export interface SafeRemoteUrlOptions {
  /**
   * 是否放行回环地址（默认 `true` 以兼容 `fetch.rs::is_safe_remote_url` 本地桥接场景）。
   * 设为 `false` 时对全部 `isInternalIp`（含 `127.0.0.1`、`::1`、`::ffff:127.0.0.1`、`localhost`、
   * `169.254.169.254`、RFC1918、CGNAT、NAT64 `64:ff9b:1::/48`）及多记录 DNS 重绑定硬拦截。
   */
  readonly allowLoopback?: boolean;
  /** 可选受控 DNS 解析注入（返回 A/AAAA 地址列表），便于确定性单测与宿主受控解析。 */
  readonly lookup?: (hostname: string) => Promise<ReadonlyArray<{ readonly address: string } | string>>;
  /** DNS 解析超时毫秒数（默认 2000ms）。 */
  readonly timeoutMs?: number;
}

function isDisallowedLocalHostname(host: string): boolean {
  const lowered = host.replace(/\.+$/, '').toLowerCase();
  return isLoopbackHost(lowered)
    || isForbiddenLocalGrantHost(lowered)
    || lowered.endsWith('.local')
    || lowered.endsWith('.internal')
    || lowered === 'metadata.goog';
}

function isBlockedResolvedIp(rawAddress: string, allowLoopback: boolean): boolean {
  const trimmed = rawAddress.trim().replace(/^\[|\]$/g, '');
  const parsed = parseIp(trimmed);
  if (parsed === null) return true;
  return allowLoopback ? isBlockedInternalIp(parsed) : isInternalIp(parsed);
}

/**
 * `dstu-util/src/utils/fetch.rs::is_safe_remote_url`。
 *
 * 只允许 http/https；IPv4/IPv6 字面量直接按 `is_blocked_internal_ip`（或 `allowLoopback: false` 时 `is_internal_ip`）判定；
 * 域名先解析全部 A/AAAA 地址，任一地址被封锁或非法即失败关闭（DNS 失败/超时也返回 false）。
 */
export async function isSafeRemoteUrl(
  url: string,
  options?: SafeRemoteUrlOptions,
): Promise<boolean> {
  const allowLoopback = options?.allowLoopback ?? true;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (!allowLoopback && (parsed.username !== '' || parsed.password !== '')) return false;
  // url crate 对 IPv6 host 的序列化带方括号；Node `URL.hostname` 同样保留。
  let host = parsed.hostname;
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host === '') return false;

  if (!allowLoopback && isDisallowedLocalHostname(host)) {
    return false;
  }

  const literal = parseIp(host);
  if (literal !== null) {
    return allowLoopback ? !isBlockedInternalIp(literal) : !isInternalIp(literal);
  }

  const port = parsed.port === ''
    ? (parsed.protocol === 'https:' ? 443 : 80)
    : Number(parsed.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) return false;

  const dnsTimeoutMs = Math.max(100, Math.min(options?.timeoutMs ?? 2_000, 10_000));
  const runLookup = options?.lookup ?? ((hostname: string) => lookup(hostname, { all: true, verbatim: true }));
  let timer: ReturnType<typeof setTimeout> | null = null;
  let resolved: ReadonlyArray<{ readonly address: string } | string>;
  try {
    resolved = await Promise.race([
      runLookup(host),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('DNS lookup timed out')), dnsTimeoutMs);
        timer.unref?.();
      }),
    ]);
  } catch {
    return false;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
  if (!Array.isArray(resolved) || resolved.length === 0) return false;
  return resolved.every(entry => {
    const address = typeof entry === 'string' ? entry : entry?.address;
    return typeof address === 'string' && !isBlockedResolvedIp(address, allowLoopback);
  });
}

export interface CachedBinary {
  readonly bytes: Uint8Array;
  readonly mimeType: string | null;
}

const binaryCache = new Map<string, CachedBinary>();

/**
 * `dstu-util/src/utils/fetch.rs::fetch_binary_with_cache`。
 *
 * 先过 SSRF 判定；命中内存缓存直接返回。请求固定 10 秒超时、不跟随重定向，
 * 非 2xx、传输失败或超时都返回 null（Rust 的 `Option::None`）。
 */
export async function fetchBinaryWithCache(url: string, fetcher: typeof fetch = fetch): Promise<CachedBinary | null> {
  if (!(await isSafeRemoteUrl(url))) return null;
  const cached = binaryCache.get(url);
  if (cached !== undefined) return cached;
  try {
    const response = await fetcher(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    if (!response.ok) {
      // Unlike dropping Rust's Response, returning does not release a fetch body.
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    const result: CachedBinary = {
      bytes: new Uint8Array(await response.arrayBuffer()),
      mimeType: response.headers.get('content-type'),
    };
    binaryCache.set(url, result);
    return result;
  } catch {
    return null;
  }
}
