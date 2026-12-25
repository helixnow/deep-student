/**
 * Portable platform concurrency primitives (zero Node/Electron dependencies).
 * Shared by desktop and mobile host plugins and shell components.
 */
export {
  AsyncMutex,
  AsyncRwLock,
  AsyncSemaphore,
  RateLimiter,
  TimeoutError,
  abortReasonOf,
  createLease,
  sleep,
  throwIfAborted,
  unrefTimer,
  validateTimeoutMs,
  withTimeout,
  type AcquireOptions,
  type Lease,
  type RateLimiterOptions,
} from './api.ts';
