/**
 * Fair FIFO mutual exclusion lock built on AsyncSemaphore(1), supporting
 * AbortSignal, timeoutMs, `runExclusive`, idempotent `release()`, and `using`.
 */
import type { AcquireOptions, Lease } from './lease.ts';
import { AsyncSemaphore } from './semaphore.ts';

export class AsyncMutex {
  private readonly semaphore = new AsyncSemaphore(1);

  /** Whether the mutex is currently held. */
  isLocked(): boolean {
    return this.semaphore.available() === 0;
  }

  /** Number of callers currently queued waiting for exclusive ownership. */
  pending(): number {
    return this.semaphore.pending();
  }

  /** Attempt to acquire the mutex immediately without waiting. */
  tryAcquire(): Lease | null {
    return this.semaphore.tryAcquire();
  }

  /** Acquire exclusive ownership in FIFO order. */
  acquire(options?: AcquireOptions): Promise<Lease> {
    return this.semaphore.acquire(options);
  }

  /** Acquire exclusive ownership, execute `fn`, and release in `finally`. */
  runExclusive<T>(fn: () => Promise<T> | T, options?: AcquireOptions): Promise<T> {
    return this.semaphore.run(fn, options);
  }
}
