import type { AgentJson } from '../../../kernel/api.ts';
import { ulid } from './ulid.ts';

const MAX_OUTPUT_BYTES = 16 * 1024;
const MAX_FINISHED_JOBS = 128;
// A background command outlives its serial tool slot. Keep its process count bounded per session.
const MAX_BACKGROUND_SHELLS = 4;
type JobKind = 'shell' | 'subagent';
type TerminalStatus = 'completed' | 'failed' | 'cancelled';
type Delivery = (consumed: boolean) => void;

/** Absolute UTF-8 byte offsets. Observers keep their own cursors, even after the model reads. */
class OutputRing {
  private readonly bytes: Uint8Array;
  private end = 0;

  constructor(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError('Invalid job output capacity');
    this.bytes = new Uint8Array(Math.min(MAX_OUTPUT_BYTES, capacity));
  }

  append(text: string): void {
    const data = new TextEncoder().encode(text);
    const size = this.bytes.length;
    this.end += data.length;
    const tail = data.subarray(Math.max(0, data.length - size));
    const offset = (this.end - tail.length) % size;
    this.bytes.set(tail.subarray(0, size - offset), offset);
    this.bytes.set(tail.subarray(size - offset));
  }

  readAt(cursor: number) {
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > this.end) throw new RangeError('Invalid job cursor');
    const size = this.bytes.length;
    let start = Math.max(cursor, this.end - size);
    // The oldest byte (or a user-supplied offset) can be inside a multibyte character.
    while (start < this.end && (this.bytes[start % size]! & 0xc0) === 0x80) start++;
    const data = new Uint8Array(this.end - start);
    const offset = start % size;
    const first = Math.min(size - offset, data.length);
    data.set(this.bytes.subarray(offset, offset + first));
    data.set(this.bytes.subarray(0, data.length - first), first);
    return { output: new TextDecoder('utf-8', { ignoreBOM: true }).decode(data), cursor: this.end, dropped: start - cursor };
  }
}

/** Production and delivery are separate. A waiter can detach after completion but before consuming it. */
export class Job {
  readonly id = `job_${ulid()}`;
  private readonly output: OutputRing;
  private readonly cancellation = new AbortController();
  private readonly completion = new AbortController();
  private cursor = 0;
  private delivery?: Delivery;
  private terminal?: TerminalStatus;
  private details?: Record<string, AgentJson>;
  private waiting: boolean;
  private readonly retire: () => void;
  readonly kind: JobKind;
  readonly sessionId: string;

  constructor(sessionId: string, kind: JobKind, awaited: boolean, capacity: number, retire: () => void) {
    this.sessionId = sessionId;
    this.kind = kind;
    this.output = new OutputRing(capacity);
    this.waiting = awaited;
    this.retire = retire;
  }

  get signal(): AbortSignal { return this.cancellation.signal; }
  get finished(): AbortSignal { return this.completion.signal; }
  get status(): TerminalStatus | 'running' { return this.terminal ?? 'running'; }
  get result() { return this.details; }
  get awaited(): boolean { return this.waiting; }

  append(text: string): void { if (!this.terminal && text) this.output.append(text); }
  readAt(cursor: number) { return { ...this.output.readAt(cursor), status: this.status }; }
  /** Leave any suffix that would be cut by the model's JSON budget for the next read. */
  read(maxJsonChars = Infinity) {
    if (!(maxJsonChars >= 6)) throw new RangeError('Job page must fit an escaped character');
    const page = this.readAt(this.cursor);
    if (Number.isFinite(maxJsonChars) && JSON.stringify(page.output).length - 2 > maxJsonChars) {
      let length = 0;
      for (const char of page.output) {
        maxJsonChars -= JSON.stringify(char).length - 2;
        if (maxJsonChars < 0) break;
        length += char.length;
      }
      const output = page.output.slice(0, length);
      this.cursor += page.dropped + new TextEncoder().encode(output).length;
      return { ...page, output, cursor: this.cursor, has_more: true };
    }
    this.cursor = page.cursor;
    return page;
  }

  /** Cancellation requests shutdown. Only the producer can confirm that cleanup finished. */
  cancel(): void { if (!this.terminal) this.cancellation.abort(); }

  settle(status: TerminalStatus, deliver?: Delivery, details?: Record<string, AgentJson>): void {
    if (this.terminal) return;
    this.terminal = status;
    this.details = details;
    this.delivery = deliver;
    try { if (!this.waiting) this.publish(false); }
    finally { this.completion.abort(); }
  }

  /** Release on timeout, backgrounding or a failed wait. A consumed result never enters the inbox. */
  finishWait(consumed: boolean): void {
    if (!this.waiting) return;
    this.waiting = false;
    if (this.terminal) this.publish(consumed);
  }

  private publish(consumed: boolean): void {
    const deliver = this.delivery;
    this.delivery = undefined;
    this.retire();
    deliver?.(consumed);
  }
}

export interface SessionJobs {
  readonly sessionId: string;
  start(kind: JobKind, options?: { awaited?: boolean; capacity?: number }): Job;
  get(id: string): Job | undefined;
}

/** Owned by one chat host. Only a bound session view is handed to tools. */
export class JobRegistry {
  private readonly active = new Map<string, Job>();
  private readonly finished = new Map<string, Job>();

  forSession(sessionId: string): SessionJobs {
    return {
      sessionId,
      start: (kind, options) => {
        if (kind === 'shell') {
          let count = 0;
          for (const active of this.active.values()) {
            if (active.sessionId === sessionId && active.kind === kind && ++count >= MAX_BACKGROUND_SHELLS) {
              throw new Error('Too many background shell jobs in this session');
            }
          }
        }
        const job = new Job(sessionId, kind, options?.awaited ?? false, options?.capacity ?? MAX_OUTPUT_BYTES, () => {
          this.active.delete(job.id);
          this.finished.set(job.id, job);
          if (this.finished.size > MAX_FINISHED_JOBS) this.finished.delete(this.finished.keys().next().value!);
        });
        this.active.set(job.id, job);
        return job;
      },
      get: id => {
        const job = this.active.get(id) ?? this.finished.get(id);
        return job?.sessionId === sessionId ? job : undefined;
      },
    };
  }

  cancelAll(): void { for (const job of this.active.values()) job.cancel(); }
}
