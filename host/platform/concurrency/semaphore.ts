/**
 * Fair FIFO counting semaphore with atomic permit handoff in `drain()`,
 * cooperative cancellation (`AbortSignal`), bounded wait timeouts, and
 * idempotent disposable leases (`Symbol.dispose`).
 */
import { throwIfAborted, validateTimeoutMs } from './errors.ts';
import {
  createLease,
  enqueueWaiter,
  type AcquireOptions,
  type Lease,
  type QueuedWaiter,
} from './lease.ts';

export class AsyncSemaphore {
  readonly capacity: number;
  private availablePermits: number;
  private readonly waiters: QueuedWaiter[] = [];

  constructor(permits: number) {
    if (!Number.isInteger(permits) || permits < 1) {
      throw new RangeError(`AsyncSemaphore permits must be a positive integer, got ${permits}`);
    }
    this.capacity = permits;
    this.availablePermits = permits;
  }

  /** Number of immediately available permits. */
  available(): number {
    return this.availablePermits;
  }

  /** Number of waiters currently queued for a permit. */
  pending(): number {
    return this.waiters.length;
  }

  /** Attempt to acquire a permit without waiting; returns null if none are free. */
  tryAcquire(): Lease | null {
    if (this.availablePermits <= 0 || this.waiters.length > 0) return null;
    this.availablePermits -= 1;
    return this.issueLease();
  }

  /** Acquire a permit in FIFO order, supporting AbortSignal and timeoutMs. */
  async acquire(options?: AcquireOptions): Promise<Lease> {
    throwIfAborted(options?.signal);
    validateTimeoutMs(options?.timeoutMs);

    const immediate = this.tryAcquire();
    if (immediate !== null) {
      return immediate;
    }
    return await enqueueWaiter(this.waiters, options);
  }

  /** Acquire a permit, execute `fn`, and release the permit in `finally`. */
  async run<T>(fn: () => Promise<T> | T, options?: AcquireOptions): Promise<T> {
    const lease = await this.acquire(options);
    try {
      return await fn();
    } finally {
      lease.release();
    }
  }

  private issueLease(): Lease {
    return createLease(() => {
      this.availablePermits += 1;
      this.drain();
    });
  }

  /**
   * Synchronously transfer available permits to queued FIFO waiters BEFORE
   * resolving their promises, eliminating any microtask barge-in gap.
   */
  private drain(): void {
    while (this.availablePermits > 0 && this.waiters.length > 0) {
      const next = this.waiters.shift()!;
      if (next.settled || next.abortIfSignaled()) continue;
      this.availablePermits -= 1;
      next.grant(this.issueLease());
    }
  }
}
