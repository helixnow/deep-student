/**
 * Monotonic sliding-window rate limiter with FIFO fairness, cooperative
 * AbortSignal cancellation, and optional timeout bounds.
 *
 * Matches the monotonic `performance.now()` 60-second window semantics of
 * `web_search` while avoiding raw promise-chain memory leaks on aborted waits.
 */
import { TimeoutError, throwIfAborted, validateTimeoutMs } from './errors.ts';
import type { AcquireOptions } from './lease.ts';
import { AsyncMutex } from './mutex.ts';
import { sleep } from './timeout.ts';

export interface RateLimiterOptions {
  /** Sliding window length in milliseconds. Defaults to 60_000 (per-minute). */
  readonly windowMs?: number;
  /** Monotonic clock source in milliseconds. Defaults to `performance.now()`. */
  readonly now?: () => number;
  /** Abortable sleep implementation (primarily for deterministic testing). */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const DEFAULT_WINDOW_MS = 60_000;

export class RateLimiter {
  readonly limit: number;
  readonly windowMs: number;
  private readonly now: () => number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly timestamps: number[] = [];
  private readonly gate = new AsyncMutex();

  constructor(limit: number, options: RateLimiterOptions = {}) {
    if (!Number.isInteger(limit) || limit < 0) {
      throw new RangeError(`RateLimiter limit must be a non-negative integer, got ${limit}`);
    }
    const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    if (!Number.isFinite(windowMs) || windowMs <= 0) {
      throw new RangeError(`RateLimiter windowMs must be a positive finite number, got ${windowMs}`);
    }
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = options.now ?? (() => performance.now());
    this.sleepFn = options.sleep ?? sleep;
  }

  /** Number of active timestamps currently inside the sliding window. */
  inWindow(): number {
    this.pruneExpired(this.now());
    return this.timestamps.length;
  }

  /**
   * Wait until a rate-limit slot is available in the sliding window and record it.
   * When `limit === 0`, rate limiting is disabled (still honors pre-aborted signals).
   */
  async acquire(options?: AcquireOptions): Promise<void> {
    const signal = options?.signal;
    const timeoutMs = options?.timeoutMs;
    throwIfAborted(signal);
    validateTimeoutMs(timeoutMs);
    if (this.limit === 0) return;

    const deadline = timeoutMs === undefined ? undefined : this.now() + timeoutMs;
    const lease = await this.gate.acquire(options);
    try {
      throwIfAborted(signal);
      await this.waitForSlot(signal, deadline, timeoutMs);
    } finally {
      lease.release();
    }
  }

  private pruneExpired(now: number): void {
    while (this.timestamps.length > 0 && now - this.timestamps[0]! >= this.windowMs) {
      this.timestamps.shift();
    }
  }

  private async waitForSlot(
    signal: AbortSignal | undefined,
    deadline: number | undefined,
    originalTimeoutMs: number | undefined,
  ): Promise<void> {
    for (;;) {
      throwIfAborted(signal);
      const now = this.now();
      this.pruneExpired(now);
      if (this.timestamps.length < this.limit) {
        this.timestamps.push(now);
        return;
      }
      const oldest = this.timestamps[0]!;
      const wait = this.windowMs - (now - oldest);
      if (wait <= 0) {
        this.timestamps.shift();
        continue;
      }
      if (deadline !== undefined) {
        const remaining = deadline - now;
        if (remaining <= 0) {
          throw new TimeoutError(originalTimeoutMs ?? 0);
        }
        if (remaining < wait) {
          await this.sleepFn(remaining, signal);
          throwIfAborted(signal);
          throw new TimeoutError(originalTimeoutMs ?? remaining);
        }
      }
      await this.sleepFn(wait, signal);
    }
  }
}
