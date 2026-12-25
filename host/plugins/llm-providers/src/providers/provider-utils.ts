import { rustTrim } from '../../../../platform/util/portable.ts';
import { asciiLowercase, string } from '../json.ts';
import type { JsonValue } from '../../api.ts';
import { safeParseUrl } from './provider-specs.ts';

export {
  isArkHost,
  isDashScopeHost,
  isGpt56OrNewerModel,
  isMimoHost,
  isMiniMaxHost,
  isMoonshotHost,
  isMoonshotK3OrNewerModel,
  isOllamaUrl,
  isOpenCodeHost,
  isQwenCacheWhitelistedModel,
  modelSegment,
  safeParseUrl,
} from './provider-specs.ts';

export type CacheRetention = 'none' | 'short' | 'long';

export const PROMPT_CACHE_KEY_MAX_LENGTH = 64;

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
