// src/cmd/network.rs network_probe over reqwest 0.11 (async_impl/client.rs PendingRequest::poll):
// one `ClientBuilder::timeout` budget covers the whole redirect chain, and the default
// `redirect::Policy::limited(10)` errors once 10 URLs are in the chain (9 redirects followed).

import { checkCrossAddressSpaceAccess } from '../../../platform/net-policy/navigation.ts';
import {
  isCloudMetadataIp,
  isForbiddenLocalGrantHost,
  isInternalIp,
  isLoopbackHost,
  parseIp,
} from '../../../platform/net-policy/ip.ts';

const REDIRECT_LIMIT = 10;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface NetworkProbeOptions {
  /**
   * 桌面/WebUI Host 侧受控 URL + DNS 校验器（每一跳请求前执行）。
   * 校验全部 A/AAAA 记录并拒绝 `isInternalIp` 或 DNS 重绑定目标。
   */
  readonly isSafeUrl?: (url: string) => Promise<boolean>;
  /** 可选受控 DNS 地址解析器（返回全部 A/AAAA 地址字符串）。 */
  readonly resolveHost?: (hostname: string) => Promise<readonly string[]>;
}

function stripBrackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

function isMetadataTarget(target: URL): boolean {
  const rawHost = stripBrackets(target.hostname);
  const lowered = rawHost.replace(/\.+$/, '').toLowerCase();
  if (lowered === 'metadata.google.internal' || lowered === 'metadata.goog') return true;
  const parsed = parseIp(rawHost);
  return parsed !== null && isCloudMetadataIp(parsed);
}

function checkStaticTargetSafety(target: URL): string | null {
  if (target.username !== '' || target.password !== '') {
    return 'URL credentials are not allowed for network_probe';
  }
  const rawHost = stripBrackets(target.hostname);
  if (rawHost === '') {
    return 'empty target host is not allowed';
  }
  if (isMetadataTarget(target)) {
    return 'cloud metadata endpoint is blocked';
  }
  const lowered = rawHost.replace(/\.+$/, '').toLowerCase();
  if (
    isLoopbackHost(lowered)
    || isForbiddenLocalGrantHost(lowered)
    || lowered.endsWith('.local')
    || lowered.endsWith('.internal')
  ) {
    return `internal/local host '${rawHost}' is blocked for network_probe`;
  }
  const literal = parseIp(rawHost);
  if (literal !== null && isInternalIp(literal)) {
    return `private/internal IP literal '${rawHost}' is blocked for network_probe`;
  }
  return null;
}

function isStandardWebPort(target: URL): boolean {
  if (target.port === '') return true;
  return (target.protocol === 'http:' && target.port === '80')
    || (target.protocol === 'https:' && target.port === '443');
}

export interface NetworkProbeResult {
  ok: boolean;
  statusCode: number | null;
  rttMs: number;
  error: string | null;
}

/** reqwest `Error` Display: `<kind>[ for url (<url>)][: <source>]`. */
function reqwestError(kind: string, url: string | null, source: string | null): string {
  return `${kind}${url === null ? '' : ` for url (${url})`}${source === null ? '' : `: ${source}`}`;
}

function causeText(error: unknown): string {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  return cause instanceof Error ? cause.message : String(cause);
}

async function discardBody(response: Response): Promise<void> {
  // boundary-allow empty-catch: reqwest drops the intermediate redirect body without reading it
  try { await response.body?.cancel(); } catch { /* dropped like the hyper body */ }
}

async function verifyHopDnsSafety(
  target: URL,
  options: NetworkProbeOptions | undefined,
): Promise<string | null> {
  const rawHost = stripBrackets(target.hostname);
  const literal = parseIp(rawHost);
  if (literal !== null) {
    return isInternalIp(literal) ? `private/internal IP literal '${rawHost}' is blocked for network_probe` : null;
  }
  if (options?.resolveHost !== undefined) {
    let addresses: readonly string[];
    try {
      addresses = await options.resolveHost(rawHost);
    } catch (error) {
      return `DNS resolution failed for '${rawHost}': ${causeText(error)}`;
    }
    if (!Array.isArray(addresses) || addresses.length === 0) {
      return `DNS resolution returned no addresses for '${rawHost}'`;
    }
    for (const addr of addresses) {
      const cleaned = typeof addr === 'string' ? stripBrackets(addr.trim()) : '';
      const parsed = parseIp(cleaned);
      if (parsed === null) {
        return `DNS resolution returned invalid IP '${String(addr)}' for '${rawHost}'`;
      }
      if (isInternalIp(parsed)) {
        return `DNS resolved '${rawHost}' to private/internal address ${cleaned}`;
      }
    }
  }
  if (options?.isSafeUrl !== undefined) {
    let safe = false;
    try {
      safe = await options.isSafeUrl(target.href);
    } catch {
      safe = false;
    }
    if (!safe) {
      return `target '${target.hostname}' blocked by SSRF/DNS rebinding policy`;
    }
  }
  return null;
}

export async function networkProbe(
  url: string, method: string | null | undefined, timeoutMs: number | null | undefined,
  fetchImpl: typeof fetch = fetch,
  options?: NetworkProbeOptions,
): Promise<NetworkProbeResult> {
  const timeout = Math.min(Math.max(timeoutMs ?? 5000, 100), 30000);
  const useGet = typeof method === 'string' && method.toLowerCase() === 'get';
  const started = performance.now();
  const elapsed = (): number => Math.trunc(performance.now() - started);
  const fail = (error: string): NetworkProbeResult => ({ ok: false, statusCode: null, rttMs: elapsed(), error });

  let current: URL;
  try { current = new URL(url); }
  catch (error) { return fail(reqwestError('builder error', null, causeText(error))); }
  if (current.protocol !== 'http:' && current.protocol !== 'https:') {
    return fail(reqwestError('builder error', current.href, `unknown scheme '${current.protocol.replace(/:$/, '')}'`));
  }

  const normalizedMethod = typeof method === 'string' && method.trim() !== '' ? method.trim().toUpperCase() : 'HEAD';
  if (normalizedMethod !== 'GET' && normalizedMethod !== 'HEAD') {
    return fail(reqwestError('builder error', current.href, `method '${normalizedMethod}' is not allowed for network_probe`));
  }

  const hasControlledDns = options?.isSafeUrl !== undefined || options?.resolveHost !== undefined;
  const signal = AbortSignal.timeout(timeout);
  const chain: string[] = [];
  for (;;) {
    const errKind = chain.length === 0 ? 'builder error' : 'error following redirect';
    const staticDeny = checkStaticTargetSafety(current);
    if (staticDeny !== null) {
      return fail(reqwestError(errKind, current.href, staticDeny));
    }
    const dnsDeny = await verifyHopDnsSafety(current, options);
    if (dnsDeny !== null) {
      return fail(reqwestError(errKind, current.href, dnsDeny));
    }

    let response: Response;
    try {
      response = await fetchImpl(current.href, { method: useGet ? 'GET' : 'HEAD', redirect: 'manual', signal });
    } catch (error) {
      if (signal.aborted) return fail(reqwestError('error sending request', current.href, 'operation timed out'));
      return fail(reqwestError('error sending request', current.href, causeText(error)));
    }
    if (!REDIRECT_STATUSES.has(response.status)) {
      await discardBody(response);
      return { ok: true, statusCode: response.status, rttMs: elapsed(), error: null };
    }
    const location = response.headers.get('location');
    let next: URL | null = null;
    if (location !== null) {
      try { next = new URL(location, current); } catch { next = null; }
    }
    // A missing or unusable Location returns the 3xx response itself.
    if (next === null) {
      await discardBody(response);
      return { ok: true, statusCode: response.status, rttMs: elapsed(), error: null };
    }
    chain.push(current.href);
    await discardBody(response);
    if (chain.length >= REDIRECT_LIMIT) {
      return fail(reqwestError('error following redirect', current.href, 'too many redirects'));
    }
    if (next.protocol !== 'http:' && next.protocol !== 'https:') {
      return fail(reqwestError('builder error', next.href, 'URL scheme is not allowed'));
    }
    const nextStaticDeny = checkStaticTargetSafety(next);
    if (nextStaticDeny !== null) {
      return fail(reqwestError('error following redirect', next.href, nextStaticDeny));
    }
    const crossSpaceDeny = checkCrossAddressSpaceAccess({
      targetUrl: next.href,
      initiator: current.href,
      isMainFrame: true,
      isRedirect: true,
    });
    if (crossSpaceDeny !== null) {
      return fail(reqwestError('error following redirect', next.href, crossSpaceDeny));
    }
    // Mobile without a controlled DNS port restricts cross-origin redirects to standard HTTP(S) ports (80/443).
    if (!hasControlledDns && next.origin !== current.origin && !isStandardWebPort(next)) {
      return fail(
        reqwestError(
          'error following redirect',
          next.href,
          `cross-origin redirect to non-standard port '${next.port}' is blocked without DNS verification`,
        ),
      );
    }
    current = next;
  }
}
