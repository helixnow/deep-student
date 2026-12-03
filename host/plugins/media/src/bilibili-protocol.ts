/**
 * `dstu-media/src/media/bilibili_stream.rs::handle` + `handle_inner` for the
 * Host-side `bilistream` protocol.
 *
 * `main` forwards `bilistream://localhost/{fileId}` here (Windows uses
 * `http://bilistream.localhost/...` and rewrites it).  The handler keeps the
 * Range semantics: 64 KiB for the first chunk, 512 KiB afterwards, a
 * stale-URL refresh, and CORS for the WebView origins.
 */
import type { ProtocolReply, ProtocolRequestInfo } from '../../../kernel/api.ts';
import {
  INITIAL_CHUNK_BYTES, STREAM_CHUNK_BYTES, PROTOCOL_TIMEOUT_MS,
  attemptCacheKey, canRetryPlayInfo, fetchCandidates, parseContentRange,
  parseStreamPath, parseStreamQuery, playbackQualities, queryU32, upstreamRange,
  type BiliAttemptLike, type PlaybackProbe, type PlayInfo, type Representation, type Upstream,
} from './bilibili-stream.ts';

const DEFAULT_CORS_ORIGIN = 'tauri://localhost';
const PROTOCOL_DEADLINE_MS = PROTOCOL_TIMEOUT_MS;
const TIMEOUT_MESSAGE = '视频加载超时，请重试或在 B 站打开';

function isAllowedOrigin(origin: string): boolean {
  return origin === 'tauri://localhost'
    || origin === 'http://tauri.localhost'
    || origin === 'https://tauri.localhost'
    || origin === 'http://localhost'
    || origin === 'https://localhost'
    || origin.startsWith('http://localhost:')
    || origin.startsWith('https://localhost:')
    || origin === 'http://127.0.0.1'
    || origin === 'https://127.0.0.1'
    || origin.startsWith('http://127.0.0.1:')
    || origin.startsWith('https://127.0.0.1:');
}

function header(request: ProtocolRequestInfo, name: string): string | null {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(request.headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return null;
}

function corsOrigin(request: ProtocolRequestInfo): string {
  const origin = header(request, 'origin');
  return origin !== null && isAllowedOrigin(origin) ? origin : DEFAULT_CORS_ORIGIN;
}

function response(
  request: ProtocolRequestInfo,
  status: number,
  headers: Readonly<Record<string, string>>,
  body: Uint8Array,
): ProtocolReply {
  return {
    status,
    headers: {
      'Access-Control-Allow-Origin': corsOrigin(request),
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Range',
      'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
      Vary: 'Origin',
      'Cache-Control': 'no-store',
      ...headers,
    },
    body,
  };
}

const encoder = new TextEncoder();

function textError(request: ProtocolRequestInfo, status: number, message: string): ProtocolReply {
  return response(request, status, { 'Content-Type': 'text/plain; charset=utf-8' }, encoder.encode(message));
}

function parsePath(url: string): string | null {
  try { return new URL(url).pathname; }
  catch { return null; }
}

function parseQuery(url: string): string {
  try { return new URL(url).search.replace(/^\?/, ''); }
  catch { return ''; }
}

/** Rust `suffix.parse::<u64>().ok().filter(|n| *n > 0)`. */
function positiveU64(raw: string): number | null {
  if (!/^\+?[0-9]+$/.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}

export interface BiliProtocolErrorPayload {
  fileId: string;
  qn: number;
  epoch: number;
  attempt: number;
  message: string;
}

/**
 * Everything the protocol needs from L18's playback owner.  `session` reuses the
 * same `(file, qn, epoch, attempt)` attempt as `media_bilibili_stream_quality`;
 * `playInfo` is `playInfoFor` bound to the VFS database and link repositories.
 */
export interface BiliStreamProtocolOperations {
  session(key: string): Promise<BiliAttemptLike>;
  playInfo(
    fileId: string,
    qn: number,
    epoch: number,
    attempt: number,
    fresh: boolean,
    probe: PlaybackProbe,
  ): Promise<PlayInfo>;
  remember(key: string, info: PlayInfo): void;
  emitError(payload: BiliProtocolErrorPayload): void;
  /** Test override; production uses the Rust 24 s protocol deadline. */
  timeoutMs?: number;
}

const gates = new Map<string, Promise<void>>();
const representations = new Map<string, Representation & { quality: number }>();

/** Test hook: clear the per-session gate/representation tables. */
export function resetBiliStreamProtocolState(): void {
  gates.clear();
  representations.clear();
}

async function withGate<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = gates.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const chained = previous.then(() => gate);
  gates.set(key, chained);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (gates.get(key) === chained) gates.delete(key);
  }
}

function rangeResponse(
  request: ProtocolRequestInfo,
  method: string,
  upstream: Extract<Upstream, { kind: 'ok' }>,
  total: number,
): ProtocolReply {
  const contentType = upstream.contentType;
  const headers: Record<string, string> = {
    'Accept-Ranges': 'bytes',
    'Content-Type': contentType?.startsWith('video/') || contentType?.startsWith('audio/')
      ? contentType : 'video/mp4',
  };
  if (method === 'HEAD') {
    headers['Content-Length'] = String(total);
    return response(request, 200, headers, new Uint8Array(0));
  }
  if (upstream.contentRange !== null) headers['Content-Range'] = upstream.contentRange;
  headers['Content-Length'] = String(upstream.body.length);
  return response(request, upstream.status, headers, upstream.body);
}

async function handleInner(
  request: ProtocolRequestInfo,
  operations: BiliStreamProtocolOperations,
  deadlineMs: number,
): Promise<ProtocolReply> {
  const method = request.method.toUpperCase();
  if (method === 'OPTIONS') return response(request, 204, {}, new Uint8Array(0));
  if (method !== 'GET' && method !== 'HEAD') {
    return textError(request, 405, 'Method Not Allowed');
  }

  const path = parsePath(request.url);
  const fileId = path === null ? null : parseStreamPath(path);
  if (fileId === null) return textError(request, 400, '无效的 B 站播放地址');

  const query = parseQuery(request.url);
  const [qn, epoch] = parseStreamQuery(query);
  const attempt = queryU32(query, 'a') ?? 0;
  const sessionKey = attemptCacheKey(fileId, qn, epoch, attempt);

  let session: BiliAttemptLike;
  try {
    session = await operations.session(sessionKey);
  } catch (error) {
    return textError(request, 502, error instanceof Error ? error.message : String(error));
  }

  return await withGate(sessionKey, async () => {
    const rangeHeader = header(request, 'range');
    const suffix = rangeHeader?.startsWith('bytes=-')
      ? positiveU64(rangeHeader.slice('bytes=-'.length)) : null;
    const requestedRange = upstreamRange(rangeHeader);
    if (suffix === null && requestedRange === null) return textError(request, 416, 'Range Not Satisfiable');

    const representation = representations.get(sessionKey) ?? null;
    // Once a range has been served, later ranges must come from the same rendition.
    const qualities = representation === null ? playbackQualities(qn) : [representation.quality];
    let refreshed = false;
    let fresh = false;
    let failure: string | null = null;
    const probe = { sessionQn: qn, deadlineMs };

    for (const quality of qualities) {
      while (Date.now() < deadlineMs) {
        let info: PlayInfo;
        try {
          info = await operations.playInfo(fileId, quality, epoch, attempt, fresh, probe);
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error);
          if (!canRetryPlayInfo(error)) return textError(request, 502, failure);
          break;
        }
        if (representation !== null && info.quality !== representation.quality) {
          return textError(request, 502, '视频清晰度已改变，请重新开始播放');
        }

        let range = requestedRange;
        if (suffix !== null) {
          const size = representation?.total ?? info.size;
          if (size === null || size <= 0) break;
          range = [size - Math.min(suffix, size, STREAM_CHUNK_BYTES), size - 1];
        }
        if (range === null) break;
        const start = range[0];
        let end = range[1];
        if (method === 'HEAD') end = start;
        else if (start === 0) end = Math.min(end, INITIAL_CHUNK_BYTES - 1);

        const [upstream, successfulUrl] = await fetchCandidates(
          session, info, start, end, deadlineMs, representation);
        if (Date.now() >= deadlineMs) return textError(request, 504, TIMEOUT_MESSAGE);
        if (upstream.kind === 'ok') {
          const total = parseContentRange(upstream.contentRange ?? '')?.[2] ?? upstream.body.length;
          const url = successfulUrl ?? info.url;
          if (representation === null) {
            representations.set(sessionKey, { url, etag: upstream.etag, total, quality: info.quality });
          }
          operations.remember(sessionKey, url === info.url ? info : {
            ...info, url, backup_urls: [...info.backup_urls.filter(backup => backup !== url), info.url],
          });
          return rangeResponse(request, method, upstream, total);
        }
        if (upstream.kind === 'unsatisfiable') {
          return response(request, 416, { 'Content-Range': upstream.range }, new Uint8Array(0));
        }
        if (upstream.kind === 'stale' && !refreshed) {
          refreshed = true;
          fresh = true;
          continue;
        }
        failure = upstream.kind === 'stale'
          ? `B 站视频服务器拒绝了请求（HTTP ${upstream.status}）` : upstream.message;
        break;
      }
      fresh = true;
    }
    if (Date.now() >= deadlineMs) return textError(request, 504, TIMEOUT_MESSAGE);
    if (failure === null) return textError(request, 416, 'Range Not Satisfiable');
    return textError(request, 502, representation === null
      ? `B 站所有可用清晰度均无法播放：${failure}` : failure);
  });
}

/**
 * Register outside the command layer, mirroring
 * `register_asynchronous_uri_scheme_protocol("bilistream", ...)`.
 */
export function createBiliStreamProtocolHandler(
  operations: BiliStreamProtocolOperations,
): (request: ProtocolRequestInfo) => Promise<ProtocolReply> {
  return async request => {
    const started = Date.now();
    const timeoutMs = operations.timeoutMs ?? PROTOCOL_DEADLINE_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let result: ProtocolReply;
    try {
      const timeout = new Promise<ProtocolReply>(resolve => {
        timer = setTimeout(() => resolve(textError(request, 504, TIMEOUT_MESSAGE)), timeoutMs);
      });
      result = await Promise.race([
        handleInner(request, operations, started + timeoutMs)
          .catch(error => textError(request, 502,
            error instanceof Error ? error.message : String(error))),
        timeout,
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    if (result.status >= 500) {
      const path = parsePath(request.url);
      const query = parseQuery(request.url);
      const [qn, epoch] = parseStreamQuery(query);
      const payload: BiliProtocolErrorPayload = {
        fileId: path === null ? '' : parseStreamPath(path) ?? '',
        qn,
        epoch,
        attempt: queryU32(query, 'a') ?? 0,
        message: new TextDecoder().decode(
          result.body instanceof Uint8Array ? result.body : new Uint8Array(0)),
      };
      try { operations.emitError(payload); }
      catch { /* boundary-allow empty-catch: error reporting must not change the protocol response */ }
    }
    return result;
  };
}
