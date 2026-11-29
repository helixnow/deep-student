import { rustTrim } from '../../../../platform/util/portable.ts';
import { asciiLowercase, string } from '../json.ts';
import type { JsonValue } from '../../api.ts';

export type CacheRetention = 'none' | 'short' | 'long';

export const PROMPT_CACHE_KEY_MAX_LENGTH = 64;

/** Portable URL parser compatible with older WebViews and runtimes lacking URL.parse. */
export function safeParseUrl(raw: string): URL | null {
  const trimmed = rustTrim(raw);
  if (trimmed === '') return null;
  try {
    return new URL(trimmed);
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}

export function extractHost(baseUrl: string): string {
  const url = safeParseUrl(baseUrl);
  return url ? asciiLowercase(url.hostname) : '';
}

export function normalizeCacheRetention(value: JsonValue | undefined): CacheRetention | undefined {
  const raw = string(value);
  if (raw === undefined) return undefined;
  const lower = asciiLowercase(rustTrim(raw));
  if (lower === 'none' || lower === 'short' || lower === 'long') return lower;
  return undefined;
}

function fnv1a32(bytes: Uint8Array, seed: number): number {
  let hash = seed >>> 0;
  for (const byte of bytes) {
    hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  }
  return hash;
}

/** Deterministic 64-bit portable hex digest (0 Node runtime dependencies). */
function portableHash64Hex(value: string): string {
  const bytes = new TextEncoder().encode(value);
  const hi = fnv1a32(bytes, 0x811c9dc5);
  const lo = fnv1a32(bytes, 0x9e3779b1 ^ bytes.length);
  return hi.toString(16).padStart(8, '0') + lo.toString(16).padStart(8, '0');
}

/**
 * Clamp or deterministically hash a prompt_cache_key so it never exceeds maxLength (default 64).
 * Keys already <= maxLength are returned verbatim.
 */
export function clampPromptCacheKey(raw: string, maxLength = PROMPT_CACHE_KEY_MAX_LENGTH): string {
  if (maxLength <= 0) return '';
  if (raw.length <= maxLength) return raw;
  const hash = portableHash64Hex(raw);
  if (maxLength <= hash.length + 1) return hash.slice(0, maxLength);
  const prefixBudget = maxLength - hash.length - 1;
  const rawPrefix = raw.slice(0, prefixBudget).replace(/[^A-Za-z0-9_.-]/g, '_');
  const prefix = rawPrefix.length > 0 ? rawPrefix : 'ds';
  return `${prefix}-${hash}`;
}

/** True for DashScope / Alibaba Model Studio hosts (CN, Intl, US, MaaS workspaces, Qianwen). */
export function isDashScopeHost(host: string): boolean {
  return host === 'dashscope.aliyuncs.com'
    || host === 'dashscope-intl.aliyuncs.com'
    || host === 'dashscope-us.aliyuncs.com'
    || host.endsWith('.maas.aliyuncs.com')
    || host === 'qianwenaiapi.com'
    || host.endsWith('.qianwenaiapi.com');
}

/** True for Volcengine Ark / BytePlus hosts. */
export function isArkHost(host: string): boolean {
  return host.startsWith('ark.') && (host.endsWith('.volces.com') || host.endsWith('.bytepluses.com'));
}

/** True for OpenCode Go hosts. */
export function isOpenCodeHost(host: string): boolean {
  return host === 'opencode.ai' || host.endsWith('.opencode.ai');
}

/** True for Moonshot / Kimi hosts (`api.moonshot.cn`, `api.moonshot.ai`, `api.kimi.com`). */
export function isMoonshotHost(host: string): boolean {
  return host === 'api.moonshot.cn' || host === 'api.moonshot.ai' || host === 'api.kimi.com';
}

/** True for MiniMax hosts (`api.minimax.io`, `api.minimaxi.com`). */
export function isMiniMaxHost(host: string): boolean {
  return host === 'api.minimax.io' || host === 'api.minimaxi.com';
}

/** True for Xiaomi MiMo hosts (`api.xiaomimimo.com` and subdomains). */
export function isMimoHost(host: string): boolean {
  return host === 'api.xiaomimimo.com' || host.endsWith('.xiaomimimo.com');
}

/** True for Ollama endpoints (port 11434 on any host, or loopback `/v1` paths). */
export function isOllamaUrl(url: URL): boolean {
  const host = asciiLowercase(url.hostname);
  return url.port === '11434'
    || ((host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]')
      && (url.pathname === '/v1' || url.pathname.startsWith('/v1/')));
}

/**
 * True for Qwen models on the explicit prompt-cache whitelist
 * (`qwen3.5+`, `qwen3-5+`, `qwen4`/`qwen-4`/`qwen5+`/`qwen10+`).
 * Excludes QwQ, audio, ASR, TTS, VL, omni, embedding, reranker, CosyVoice, and Wanx models.
 */
export function isQwenCacheWhitelistedModel(model: string): boolean {
  const seg = modelSegment(model);
  if (/(?:^|[-_.])(?:qwq|audio|asr|tts|vl|omni|embed(?:ding)?|rerank(?:er)?|cosyvoice|wanx)(?:$|[-_.0-9])/.test(seg)) {
    return false;
  }
  return /^qwen(?:3[.-](?:[5-9]|[1-9]\d)|-?(?:[4-9]|[1-9]\d))(?:$|[._-])/.test(seg);
}

/** True for Moonshot Kimi K3+ models (`kimi-k3*` / `k3*`, excluding K2.x and `moonshot-v1-*`). */
export function isMoonshotK3OrNewerModel(model: string): boolean {
  const seg = modelSegment(model);
  return /^(?:kimi-)?k(?:[3-9]|[1-9]\d+)(?:$|[._-])/.test(seg);
}

/** Extract the final path segment of a model identifier in lowercase. */
export function modelSegment(model: string): string {
  const lower = asciiLowercase(rustTrim(model));
  return lower.split('/').pop() ?? '';
}

/** True for OpenAI GPT-5.6+ and GPT-6+ models (strict u32 version parse). */
export function isGpt56OrNewerModel(model: string): boolean {
  const segment = modelSegment(model);
  if (!segment.startsWith('gpt-')) return false;
  const rest = segment.slice(4);
  const majorDigits = /^\d*/.exec(rest)![0];
  if (majorDigits === '' || majorDigits.length > 10) return false;
  const major = Number(majorDigits);
  if (!Number.isInteger(major) || major > 0xffff_ffff) return false;
  const afterMajor = rest.slice(majorDigits.length);
  if (major > 5) {
    if (afterMajor === '' || afterMajor.startsWith('-') || afterMajor.startsWith('_')) return true;
    return afterMajor.startsWith('.') && /^\d/.test(afterMajor.slice(1));
  }
  if (major !== 5) return false;
  if (!afterMajor.startsWith('.')) return false;
  const minorPart = afterMajor.slice(1);
  const minorDigits = /^\d*/.exec(minorPart)![0];
  if (minorDigits === '' || minorDigits.length > 10) return false;
  const minor = Number(minorDigits);
  if (!Number.isInteger(minor) || minor > 0xffff_ffff) return false;
  const suffix = minorPart.slice(minorDigits.length);
  return minor >= 6 && (
    suffix === '' || suffix.startsWith('-') || suffix.startsWith('_')
    || (suffix.startsWith('.') && /^\d/.test(suffix.slice(1)))
  );
}
