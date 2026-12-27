import { decodeUtf8Lossy } from './utf8.ts';

// A small slice kept in a message must not pin the entire original string.
// Copy UTF-16 code units verbatim, including any unpaired surrogate.
export function detachRetainedText(value: string): string {
  const { Buffer } = globalThis;
  return Buffer ? Buffer.from(value, 'utf16le').toString('utf16le') : structuredClone(value);
}

export type RetentionMode = 'head' | 'tail' | 'headTail';
export interface RetainedText {
  head: string;
  tail: string;
  omittedBytes: number;
  totalBytes: number;
}

export function formatRetentionNotice(omitted: number, unit: 'bytes' | 'items' = 'bytes'): string {
  return omitted > 0 ? `[… ${omitted} ${unit} omitted …]` : '';
}

function headCapacity(cap: number, mode: RetentionMode): number {
  if (!Number.isSafeInteger(cap) || cap < 0) throw new RangeError('Invalid retention capacity');
  return mode === 'head' ? cap : mode === 'tail' ? 0 : Math.floor(cap / 2);
}

/** The prefix stays fixed. Once full, overwrite the oldest suffix item in place. */
export class ItemRetainer<T> {
  private readonly head: number;
  private readonly items: T[] = [];
  private next: number;
  private count = 0;
  private readonly cap: number;
  constructor(cap: number, mode: RetentionMode = 'headTail') {
    this.cap = cap;
    this.head = this.next = headCapacity(cap, mode);
  }
  append(item: T): void {
    this.count++;
    if (this.items.length < this.cap) this.items.push(item);
    else if (this.head < this.cap) {
      this.items[this.next] = item;
      if (++this.next === this.cap) this.next = this.head;
    }
  }
  finish(): { items: T[]; omitted: number } {
    const items = this.items.slice(0, this.head).concat(this.items.slice(this.next), this.items.slice(this.head, this.next));
    return { items, omitted: this.count - items.length };
  }
}

const encoder = new TextEncoder();
const continuation = (value: number) => (value & 0xc0) === 0x80;

/** Only trim an incomplete final sequence, never scan the kept prefix. */
export function completeUtf8End(bytes: Uint8Array): number {
  let start = bytes.length - 1;
  while (start >= 0 && start >= bytes.length - 4 && continuation(bytes[start]!)) start--;
  if (start < 0 || start < bytes.length - 4) return bytes.length;
  const first = bytes[start]!;
  const width = first < 0xc2 || first > 0xf4 ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4;
  return start + width > bytes.length ? start : bytes.length;
}

/** Byte-bounded streaming retention. No references to input buffers survive append. */
export class TextRetainer {
  private readonly head: number;
  private next: number;
  private total = 0;
  private buffer = new Uint8Array(0);
  private high = '';
  private readonly cap: number;
  constructor(cap: number, mode: RetentionMode = 'headTail') {
    this.cap = cap;
    this.head = this.next = headCapacity(cap, mode);
  }

  append(chunk: Uint8Array | string): void {
    if (typeof chunk !== 'string') {
      this.flushHigh();
      this.pushBytes(chunk);
      return;
    }
    // Encode in bounded slices, holding a split UTF-16 pair across calls.
    for (let start = 0; start < chunk.length; start += 16_384) {
      const part = this.high + chunk.slice(start, start + 16_384);
      const last = part.charCodeAt(part.length - 1);
      this.high = last >= 0xd800 && last <= 0xdbff ? String.fromCharCode(last) : '';
      this.pushBytes(encoder.encode(this.high ? part.slice(0, -1) : part));
    }
  }

  private flushHigh(): void {
    if (this.high) this.pushBytes(encoder.encode(this.high));
    this.high = '';
  }

  private pushBytes(chunk: Uint8Array): void {
    const used = Math.min(this.total, this.cap);
    this.total += chunk.length;
    const length = Math.min(this.total, this.cap);
    if (length > this.buffer.length) {
      const grown = new Uint8Array(Math.min(this.cap, Math.max(length, this.buffer.length * 4)));
      grown.set(this.buffer);
      this.buffer = grown;
    }
    const take = length - used;
    this.buffer.set(chunk.subarray(0, take), used);
    const extra = chunk.length - take;
    if (!extra || this.cap === this.head) return;
    const tail = this.cap - this.head;
    if (extra >= tail) {
      this.buffer.set(chunk.subarray(chunk.length - tail), this.head);
      this.next = this.head;
    } else {
      const first = Math.min(extra, this.cap - this.next);
      this.buffer.set(chunk.subarray(take, take + first), this.next);
      this.buffer.set(chunk.subarray(take + first), this.head);
      this.next = this.head + (this.next - this.head + extra) % tail;
    }
  }

  /** Views are valid until the next append. An untruncated prefix retains every raw byte. */
  finishBytes() {
    this.flushHigh();
    if (this.total <= this.cap) {
      return { head: this.buffer.subarray(0, this.total), tail: this.buffer.subarray(0, 0), omittedBytes: 0, totalBytes: this.total };
    }
    const prefix = this.buffer.subarray(0, this.head);
    const head = prefix.subarray(0, completeUtf8End(prefix));
    let tail = this.buffer.subarray(this.head);
    if (this.next !== this.head) {
      // Rotate in place. Only the smaller side of the ring needs scratch space.
      const offset = this.next - this.head;
      if (offset < tail.length - offset) {
        const beginning = tail.slice(0, offset);
        tail.copyWithin(0, offset);
        tail.set(beginning, tail.length - offset);
      } else {
        const end = tail.slice(offset);
        tail.copyWithin(end.length, 0, offset);
        tail.set(end);
      }
      this.next = this.head;
    }
    let first = 0;
    while (first < Math.min(3, tail.length) && continuation(tail[first]!)) first++;
    tail = tail.subarray(first);
    return { head, tail, omittedBytes: this.total - head.length - tail.length, totalBytes: this.total };
  }

  finish(): RetainedText {
    const { head, tail, ...counts } = this.finishBytes();
    const decode = (part: Uint8Array) => {
      const value = decodeUtf8Lossy(part);
      return counts.omittedBytes && value ? detachRetainedText(value) : value;
    };
    return { head: decode(head), tail: decode(tail), ...counts };
  }
}

export function retainText(value: string, maxBytes: number, mode: RetentionMode = 'headTail'): RetainedText {
  const output = new TextRetainer(maxBytes, mode);
  output.append(value);
  return output.finish();
}
