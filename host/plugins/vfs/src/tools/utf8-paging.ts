/**
 * `resource_read` 的分页/预算纯函数（无 Node 依赖）。
 *
 * 与 `agent-workspace/src/utf8-paged-read.ts` 同语义、同文案：那一份在 `api.ts` 的运行时闭包里，
 * 移动端不能引入（它经 `runtime-paths.ts` 触达 `node:fs`），而 `portable.ts` 尚未发布这些导出。
 * 语义归属仍是 L05；等它发布到 `agent-workspace/portable.ts` 后本文件可直接替换为 re-export。
 */
import { rustTrim, encodeUtf8, decodeUtf8Lossy } from '../../../../platform/util/portable.ts';

export const DEFAULT_READ_MAX_BYTES = 64 * 1024;
export const MAX_READ_MAX_BYTES = 1024 * 1024;
// dstu-agent-api/src/budget.rs:15; shared outer-budget implementation belongs to F1.
const DEFAULT_TOOL_RESULT_CHAR_BUDGET = 30_000;

export interface Utf8Page {
  content: string; offset: number; returned_bytes: number; next_offset: number; eof: boolean; truncated: boolean;
}

export function isContinuationByte(byte: number): boolean { return (byte & 0xc0) === 0x80; }
function field(args: unknown, key: string): unknown { return (args as Record<string, unknown> | null)?.[key]; }
function isU64(value: unknown): value is number { return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 2 ** 64; }
export function asciiLower(value: string): string { return value.replace(/[A-Z]/g, ch => ch.toLowerCase()); }

export function parseOffset(args: unknown): number {
  const value = field(args, 'offset');
  if (value === null || value === undefined) return 0;
  if (!isU64(value)) throw new Error('offset must be a non-negative integer');
  return value;
}

export function parseMaxBytes(args: unknown): number {
  const value = field(args, 'max_bytes');
  if (value === undefined) return DEFAULT_READ_MAX_BYTES;
  if (!isU64(value)) throw new Error('max_bytes must be a positive integer');
  if (value < 1 || value > MAX_READ_MAX_BYTES) throw new Error(`max_bytes must be between 1 and ${MAX_READ_MAX_BYTES}`);
  return value;
}

export function optionalExpectedHash(args: unknown): string | null {
  const value = field(args, 'expected_hash');
  return typeof value === 'string' && rustTrim(value) ? asciiLower(rustTrim(value)) : null;
}

export function checkExpectedHash(expected: string, actual: string): void {
  if (asciiLower(expected) !== asciiLower(actual)) throw new Error(`expected_hash 不匹配：当前 sha256 为 ${actual}。内容可能已变化，请从 offset=0 重新读取。`);
}

export function pageUtf8Text(text: string, offset: number, maxBytes: number): Utf8Page {
  const bytes = encodeUtf8(text); const total = bytes.length;
  offset = Math.max(0, Math.min(offset, total));
  while (offset > 0 && offset < total && isContinuationByte(bytes[offset]!)) offset--;
  if (offset === total) return { content: '', offset, returned_bytes: 0, next_offset: offset, eof: true, truncated: false };
  let end = Math.min(offset + Math.max(maxBytes, 1), total);
  while (end > 0 && end < total && isContinuationByte(bytes[end]!)) end--;
  if (end <= offset) {
    end = offset + 1;
    while (end < total && isContinuationByte(bytes[end]!)) end++;
  }
  const content = decodeUtf8Lossy(bytes.subarray(offset, end));
  const eof = end >= total;
  return { content, offset, returned_bytes: end - offset, next_offset: end, eof, truncated: !eof };
}

export const PAGED_CONTENT_WRAPPER_SYMBOL: unique symbol = Symbol.for('dstu.vfs.pagedContentWrapper');

export interface PagedContentWrapperSpec {
  readonly rawContent: string;
  readonly wrap: (rawSlice: string) => string;
}

export function attachPagedContentWrapper(
  output: Record<string, unknown>,
  spec: PagedContentWrapperSpec,
): void {
  Object.defineProperty(output, PAGED_CONTENT_WRAPPER_SYMBOL, {
    value: spec,
    enumerable: false,
    configurable: true,
    writable: true,
  });
}

function readPagedContentWrapper(output: Record<string, unknown>): PagedContentWrapperSpec | null {
  const candidate = (output as Record<symbol, unknown>)[PAGED_CONTENT_WRAPPER_SYMBOL];
  if (candidate !== null && typeof candidate === 'object') {
    const rec = candidate as { rawContent?: unknown; wrap?: unknown };
    if (typeof rec.rawContent === 'string' && typeof rec.wrap === 'function') {
      return { rawContent: rec.rawContent, wrap: rec.wrap as (rawSlice: string) => string };
    }
  }
  return null;
}

export function serializedCharLen(value: unknown): number { return [...JSON.stringify(value)].length; }

export function applyPagingFields(
  output: Record<string, unknown>,
  contentKey: string,
  content: string,
  offset: number,
  totalBytes: number,
  wrap?: (rawSlice: string) => string,
): void {
  const returnedBytes = encodeUtf8(content).length;
  const nextOffset = offset + returnedBytes;
  const eof = nextOffset >= totalBytes;
  const exposedContent = wrap !== undefined ? wrap(content) : content;
  output[contentKey] = exposedContent;
  output.offset = offset;
  output.returned_bytes = returnedBytes;
  output.next_offset = nextOffset;
  output.eof = eof;
  output.truncated = !eof;
  if (Object.hasOwn(output, 'contentLength')) output.contentLength = encodeUtf8(exposedContent).length;
  if (Object.hasOwn(output, 'contentTruncated')) output.contentTruncated = !eof;
}

export function fitPagedContentToBudget(
  output: Record<string, unknown>,
  contentKey: string,
  offset: number,
  totalBytes: number,
  budget: number,
): boolean {
  const wrapper = readPagedContentWrapper(output);
  const originalRaw = wrapper !== null ? wrapper.rawContent : output[contentKey];
  const wrapFn = wrapper?.wrap;
  if (typeof originalRaw !== 'string') return serializedCharLen(output) <= budget;

  applyPagingFields(output, contentKey, originalRaw, offset, totalBytes, wrapFn);
  if (serializedCharLen(output) <= budget) return true;

  applyPagingFields(output, contentKey, '', offset, totalBytes, wrapFn);
  if (serializedCharLen(output) > budget) {
    applyPagingFields(output, contentKey, originalRaw, offset, totalBytes, wrapFn);
    return false;
  }

  const chars = [...originalRaw];
  let best = 0;
  let low = 0;
  let high = chars.length;
  while (low <= high) {
    const mid = low + Math.floor((high - low) / 2);
    applyPagingFields(output, contentKey, chars.slice(0, mid).join(''), offset, totalBytes, wrapFn);
    if (serializedCharLen(output) <= budget) {
      best = mid;
      if (mid === chars.length) break;
      low = mid + 1;
    } else if (mid === 0) {
      best = 0;
      break;
    } else {
      high = mid - 1;
    }
  }
  if (best === 0 && originalRaw !== '') {
    applyPagingFields(output, contentKey, originalRaw, offset, totalBytes, wrapFn);
    return false;
  }
  const finalRawSlice = chars.slice(0, best).join('');
  applyPagingFields(output, contentKey, finalRawSlice, offset, totalBytes, wrapFn);
  if (wrapper !== null) {
    attachPagedContentWrapper(output, { rawContent: finalRawSlice, wrap: wrapper.wrap });
  }
  return true;
}

export function fitPagedReadToDefaultBudget(
  output: Record<string, unknown>,
  contentKey: string,
  offset: number,
  totalBytes: number,
): boolean {
  return fitPagedContentToBudget(output, contentKey, offset, totalBytes, DEFAULT_TOOL_RESULT_CHAR_BUDGET - 400);
}
