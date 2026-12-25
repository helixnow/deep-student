/**
 * Shared error types and portable timer/cancellation helpers for platform
 * concurrency primitives. Zero Node-specific imports or globals.
 */

export class TimeoutError extends Error {
  override readonly name = 'TimeoutError';
  readonly timeoutMs: number;

  constructor(timeoutMs: number, message?: string) {
    super(message ?? `Operation timed out after ${timeoutMs}ms`);
    this.timeoutMs = timeoutMs;
  }
}

/** Extract the cancellation reason from an aborted signal with a standard AbortError fallback. */
export function abortReasonOf(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('This operation was aborted', 'AbortError');
}

/** Synchronously throw the signal's abort reason if already aborted. */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal !== undefined && signal.aborted) {
    throw abortReasonOf(signal);
  }
}

/** Validate an optional timeout budget in milliseconds. */
export function validateTimeoutMs(timeoutMs: number | undefined): void {
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) {
    throw new RangeError(`timeoutMs must be a non-negative finite number, got ${timeoutMs}`);
  }
}

/**
 * Call `.unref()` on a timer handle when supported by the runtime (e.g. Node.js)
 * without referencing Node-only types or globals.
 */
export function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const handle: unknown = timer;
  if (typeof handle === 'object' && handle !== null && 'unref' in handle) {
    const unref = (handle as { unref?: unknown }).unref;
    if (typeof unref === 'function') {
      unref.call(handle);
    }
  }
}
