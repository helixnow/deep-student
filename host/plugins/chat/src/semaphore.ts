/** `tokio::sync::Semaphore` subset: FIFO waiters, never closed; `acquire` resolves to an idempotent release. */
export class Semaphore {
  private readonly waiters: (() => void)[] = [];
  private permits: number;
  constructor(permits: number) { this.permits = permits; }

  async acquire(signal?: AbortSignal | null): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.permits > 0) this.permits--;
    else await new Promise<void>((resolve, reject) => {
      const grant = () => {
        signal?.removeEventListener('abort', cancel);
        resolve();
      };
      const cancel = () => {
        const index = this.waiters.indexOf(grant);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(signal!.reason);
      };
      this.waiters.push(grant);
      signal?.addEventListener('abort', cancel, { once: true });
    });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next !== undefined) next();
      else this.permits++;
    };
  }

  availablePermits(): number { return this.permits; }
}
