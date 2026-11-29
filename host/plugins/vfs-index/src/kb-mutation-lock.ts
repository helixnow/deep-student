/**
 * Process-wide KB mutation gate.
 *
 * Mirrors `KB_MUTATION_LOCK` in `crates/dstu-vfs/src/lance_vector_store.rs`
 * (tokio `RwLock`, writer-preferring). Chat embedding deletes and the legacy KB
 * wide-table add/clear paths share this single lock, so a destructive clear
 * cannot interleave with an append/delete.
 */
interface Waiter {
  readonly exclusive: boolean;
  readonly grant: () => void;
}

export class KbMutationLock {
  private readers = 0;
  private writer = false;
  private waiting: Waiter[] = [];

  private acquire(exclusive: boolean): Promise<() => void> {
    if (exclusive) {
      if (!this.writer && this.readers === 0 && this.waiting.length === 0) {
        this.writer = true;
        return Promise.resolve(this.createRelease(true));
      }
      return new Promise<() => void>((resolve) => {
        this.waiting.push({
          exclusive: true,
          grant: () => {
            this.writer = true;
            resolve(this.createRelease(true));
          },
        });
      });
    }

    // Shared reader: enter immediately only if no writer is active and no waiter is queued
    // ahead (writer-preferring while preventing reader-behind-reader deadlocks).
    if (!this.writer && this.waiting.length === 0) {
      this.readers += 1;
      return Promise.resolve(this.createRelease(false));
    }
    return new Promise<() => void>((resolve) => {
      this.waiting.push({
        exclusive: false,
        grant: () => {
          this.readers += 1;
          resolve(this.createRelease(false));
        },
      });
    });
  }

  private createRelease(exclusive: boolean): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (exclusive) this.writer = false;
      else this.readers -= 1;
      this.drainQueue();
    };
  }

  private drainQueue(): void {
    if (this.writer || this.waiting.length === 0) return;

    const head = this.waiting[0]!;
    if (head.exclusive) {
      if (this.readers === 0) {
        this.waiting.shift();
        head.grant();
      }
      return;
    }

    // Drain ALL consecutive leading readers so woken readers run concurrently
    // instead of blocking each other behind a non-empty queue.
    while (this.waiting.length > 0 && !this.waiting[0]!.exclusive) {
      const reader = this.waiting.shift()!;
      reader.grant();
    }
  }

  read<T>(fn: () => Promise<T>): Promise<T> {
    return this.acquire(false).then(async (release) => {
      try {
        return await fn();
      } finally {
        release();
      }
    });
  }

  write<T>(fn: () => Promise<T>): Promise<T> {
    return this.acquire(true).then(async (release) => {
      try {
        return await fn();
      } finally {
        release();
      }
    });
  }
}

export const KB_MUTATION_LOCK = new KbMutationLock();
