/**
 * Portable timeout and abortable sleep helpers that always clear timers cleanly.
 */
import { TimeoutError, abortReasonOf, throwIfAborted, unrefTimer } from './errors.ts';

/**
 * Race `promise` against a bounded timeout in milliseconds.
 * Always calls `clearTimeout` in `finally` and `.unref()` on the timer when supported.
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  errorFactory?: () => unknown,
): Promise<T> {
  if (!Number.isFinite(ms) || ms < 0) {
    throw new RangeError(`timeout ms must be a non-negative finite number, got ${ms}`);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      let reason: unknown;
      try {
        reason = errorFactory ? errorFactory() : new TimeoutError(ms);
      } catch (error) {
        reason = error;
      }
      reject(reason);
    }, ms);
    unrefTimer(timer);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Sleep for `ms` milliseconds, rejecting promptly with the signal's abort reason
 * if `signal` aborts. Always clears its timer and detaches the abort listener.
 */
export async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  if (!Number.isFinite(ms) || ms < 0) {
    throw new RangeError(`sleep ms must be a non-negative finite number, got ${ms}`);
  }
  if (ms === 0) return;
  if (signal === undefined) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    });
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortReasonOf(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
