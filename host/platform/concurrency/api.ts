/**
 * Public type and runtime surface of `host/platform/concurrency` — portable
 * structured-concurrency primitives shared across desktop and mobile hosts.
 */
export {
  TimeoutError,
  abortReasonOf,
  throwIfAborted,
  unrefTimer,
  validateTimeoutMs,
} from './errors.ts';
export { createLease, type AcquireOptions, type Lease } from './lease.ts';
export { sleep, withTimeout } from './timeout.ts';
export { AsyncSemaphore } from './semaphore.ts';
export { AsyncMutex } from './mutex.ts';
export { AsyncRwLock } from './rwlock.ts';
export { RateLimiter, type RateLimiterOptions } from './rate-limiter.ts';
