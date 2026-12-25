/**
 * Disposable lease handles and race-free queued waiter registration shared by
 * AsyncSemaphore, AsyncMutex, and AsyncRwLock.
 */
import { TimeoutError, abortReasonOf, unrefTimer } from './errors.ts';

export interface AcquireOptions {
  /** Cooperative cancellation signal; aborting while queued rejects promptly without leaking permits. */
  readonly signal?: AbortSignal;
  /** Maximum time in milliseconds to wait for acquisition before rejecting with TimeoutError. */
  readonly timeoutMs?: number;
}

/**
 * Disposable ownership lease returned by concurrency primitives.
 * Both `release()` and `[Symbol.dispose]()` are strictly idempotent.
 */
export interface Lease {
  readonly released: boolean;
  release(): void;
  [Symbol.dispose](): void;
}

/** Create an idempotent lease handle supporting explicit release and `using` disposal. */
export function createLease(onRelease: () => void): Lease {
  let done = false;
  const release = (): void => {
    if (done) return;
    done = true;
    onRelease();
  };
  return {
    get released(): boolean {
      return done;
    },
    release,
    [Symbol.dispose](): void {
      release();
    },
  };
}

/** Internal queued waiter handle with synchronous grant and leak-free cancellation. */
export interface QueuedWaiter {
  readonly settled: boolean;
  /**
   * Synchronously reject the waiter if its AbortSignal is already aborted
   * (e.g. when an earlier listener on a shared AbortSignal triggered `drain()`
   * before this waiter's own `abort` listener ran). Does not invoke `onRemoved`.
   */
  abortIfSignaled(): boolean;
  grant(lease: Lease): void;
}

/**
 * Push a waiter onto `queue` with optional AbortSignal and timeoutMs guards.
 *
 * When granted synchronously inside `drain()`, listeners and timers are cleaned up
 * BEFORE resolving the waiter promise so a same-tick abort cannot leak the granted lease.
 * When cancelled or timed out before grant, the waiter is removed synchronously and
 * `onRemoved` is invoked so the lock can re-evaluate queued waiters (e.g. readers behind
 * a cancelled writer in AsyncRwLock).
 */
export function enqueueWaiter(
  queue: QueuedWaiter[],
  options: AcquireOptions | undefined,
  onRemoved?: () => void,
): Promise<Lease> {
  const signal = options?.signal;
  const timeoutMs = options?.timeoutMs;
  if (timeoutMs === 0) {
    return Promise.reject(new TimeoutError(0));
  }

  return new Promise<Lease>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (signal !== undefined) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const cancel = (reason: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      const index = queue.indexOf(waiter);
      if (index >= 0) queue.splice(index, 1);
      onRemoved?.();
      reject(reason);
    };

    const onAbort = (): void => {
      if (signal !== undefined) {
        cancel(abortReasonOf(signal));
      }
    };

    const waiter: QueuedWaiter = {
      get settled(): boolean {
        return settled;
      },
      abortIfSignaled(): boolean {
        if (settled || signal === undefined || !signal.aborted) {
          return false;
        }
        settled = true;
        cleanup();
        reject(abortReasonOf(signal));
        return true;
      },
      grant(lease: Lease): void {
        if (settled) {
          lease.release();
          return;
        }
        settled = true;
        cleanup();
        resolve(lease);
      },
    };

    queue.push(waiter);

    if (signal !== undefined) {
      if (signal.aborted) {
        cancel(abortReasonOf(signal));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        cancel(new TimeoutError(timeoutMs));
      }, timeoutMs);
      unrefTimer(timer);
    }
  });
}
