import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';

const LOOPBACK_REMOTE_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function isTrustedProxyRequest(req: IncomingMessage, trustProxy = process.env.DS_WEB_TRUST_PROXY === '1'): boolean {
  if (trustProxy) return true;
  return LOOPBACK_REMOTE_ADDRESSES.has(req.socket?.remoteAddress ?? '');
}

function forwardedValue(value: string | string[] | undefined): string | undefined {
  return (Array.isArray(value) ? value[0] : value)?.split(',')[0]?.trim();
}

export function clientAddressForRequest(req: IncomingMessage, options: { trustProxy?: boolean } = {}): string {
  if (isTrustedProxyRequest(req, options.trustProxy)) {
    const address = forwardedValue(req.headers['x-forwarded-for']);
    if (address) return address;
  }
  return req.socket?.remoteAddress ?? 'unknown';
}

// Parse authorities only. URL also accepts credentials, paths and empty ports,
// none of which are valid in Host or in the trusted-host configuration.
function parseAuthority(authority: string, protocol: string): URL | null {
  if (!authority || /[\s/\\@?#%,*]|:$/.test(authority)) return null;
  try {
    const url = new URL(`${protocol}//${authority}`);
    if (url.port === '0') return null;
    const name = url.hostname;
    if (!name.startsWith('[') && (name.length > 253 ||
      name.split('.').some((label) => !/^(?!-)[a-z0-9-]{1,63}(?<!-)$/.test(label)))) return null;
    return url;
  } catch {
    return null;
  }
}

/** Bare names match all ports. An explicit port, even 80 or 443, pins the public port. */
export function parseTrustedHosts(value: string | undefined): ReadonlySet<string> {
  const hosts = new Set<string>();
  if (value === undefined) return hosts;
  for (const entry of value.split(',')) {
    const authority = entry.trim();
    const url = parseAuthority(authority, 'http:');
    if (!url) throw new Error('Invalid DS_WEB_TRUSTED_HOSTS: expected comma-separated hostnames or host:port pairs');
    const port = /:(\d+)$/.exec(authority)?.[1];
    hosts.add(port ? `${url.hostname}:${Number(port)}` : url.hostname);
  }
  return hosts;
}

export function originPort(url: URL): string {
  return url.port || (url.protocol === 'https:' ? '443' : '80');
}

interface TrustOptions {
  trustProxy?: boolean;
  trustedHosts?: ReadonlySet<string>;
}

/** The same canonical browser origin scopes the allowlist, CSRF check and signed cookie. */
export function requestOrigin(req: IncomingMessage, options: TrustOptions): URL | 400 | 403 {
  const { host, origin } = req.headers;
  if (!host || (req.headersDistinct?.host?.length ?? 1) !== 1) return 400;
  const trusted = isTrustedProxyRequest(req, options.trustProxy);
  const forwarded = trusted ? forwardedValue(req.headers['x-forwarded-host']) : undefined;
  const https = (req.socket as { encrypted?: boolean }).encrypted ||
    (trusted && forwardedValue(req.headers['x-forwarded-proto'])?.toLowerCase() === 'https');
  const protocol = https ? 'https:' : 'http:';
  const direct = parseAuthority(host, protocol);
  const target = forwarded === undefined ? direct : parseAuthority(forwarded, protocol);
  if (!direct || !target) return 400;

  // On wildcard listeners localAddress is the concrete interface that accepted this connection.
  const local = req.socket.localAddress?.replace(/^::ffff:(?=\d+\.)/, '');
  const listener = local && isIP(local) === 6 ? `[${local}]` : local;
  const allowed = (url: URL) => LOOPBACK_HOSTS.has(url.hostname) || url.hostname === listener ||
    options.trustedHosts?.has(url.hostname) || options.trustedHosts?.has(`${url.hostname}:${originPort(url)}`);
  if (!allowed(direct) || !allowed(target)) return 403;

  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && (typeof site !== 'string' || !/^(same-origin|same-site|none)$/i.test(site.trim()))) return 403;
  if (origin !== undefined && origin !== target.origin) return 403;
  return target;
}

export function isSameOriginRequest(req: IncomingMessage, options: TrustOptions = {}): boolean {
  return requestOrigin(req, options) instanceof URL;
}
