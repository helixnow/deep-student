/**
 * Writer-preferring async read-write lock with atomic state handoff inside
 * `drain()` BEFORE resolving waiter promises.
 *
 * Because `activeWriter` and `activeReaders` are updated synchronously before
 * `resolve(lease)` schedules microtasks, same-tick callers cannot barge into the
 * critical section ahead of a newly woken writer or reader cohort.
 */
import { throwIfAborted, validateTimeoutMs } from './errors.ts';
import {
  createLease,
  enqueueWaiter,
  type AcquireOptions,
  type Lease,
  type QueuedWaiter,
} from './lease.ts';

export class AsyncRwLock {
  private activeReaders = 0;
  private activeWriter = false;
  private readonly writerQueue: QueuedWaiter[] = [];
  private readonly readerQueue: QueuedWaiter[] = [];

  /** Number of active shared readers. */
  readerCount(): number {
    return this.activeReaders;
  }

  /** Whether an exclusive writer currently holds (or has been atomically handed) the lock. */
  hasWriter(): boolean {
    return this.activeWriter;
  }

  /** Number of readers queued behind an active or waiting writer. */
  pendingReaders(): number {
    return this.readerQueue.length;
  }

  /** Number of writers queued waiting for exclusive access. */
  pendingWriters(): number {
    return this.writerQueue.length;
  }

  /** Attempt to acquire a shared read lease without waiting. */
  tryAcquireRead(): Lease | null {
    if (this.activeWriter || this.writerQueue.length > 0 || this.readerQueue.length > 0) {
      return null;
    }
    this.activeReaders += 1;
    return this.issueReaderLease();
  }

  /** Attempt to acquire an exclusive write lease without waiting. */
  tryAcquireWrite(): Lease | null {
    if (
      this.activeWriter
      || this.activeReaders > 0
      || this.writerQueue.length > 0
      || this.readerQueue.length > 0
    ) {
      return null;
    }
    this.activeWriter = true;
    return this.issueWriterLease();
  }

  /** Acquire a shared read lease (blocks behind active or pending writers). */
  async acquireRead(options?: AcquireOptions): Promise<Lease> {
    throwIfAborted(options?.signal);
    validateTimeoutMs(options?.timeoutMs);

    const immediate = this.tryAcquireRead();
    if (immediate !== null) {
      return immediate;
    }
    return await enqueueWaiter(this.readerQueue, options);
  }

  /** Acquire an exclusive write lease (writer-preferring to prevent writer starvation). */
  async acquireWrite(options?: AcquireOptions): Promise<Lease> {
    throwIfAborted(options?.signal);
    validateTimeoutMs(options?.timeoutMs);

    const immediate = this.tryAcquireWrite();
    if (immediate !== null) {
      return immediate;
    }
    // If a queued writer cancels or times out, re-drain so readers queued behind it can proceed.
    return await enqueueWaiter(this.writerQueue, options, () => this.drain());
  }

  /** Run `fn` under a shared read lease and release in `finally`. */
  async read<T>(fn: () => Promise<T> | T, options?: AcquireOptions): Promise<T> {
    const lease = await this.acquireRead(options);
    try {
      return await fn();
    } finally {
      lease.release();
    }
  }

  /** Run `fn` under an exclusive write lease and release in `finally`. */
  async write<T>(fn: () => Promise<T> | T, options?: AcquireOptions): Promise<T> {
    const lease = await this.acquireWrite(options);
    try {
      return await fn();
    } finally {
      lease.release();
    }
  }

  private issueReaderLease(): Lease {
    return createLease(() => {
      this.activeReaders -= 1;
      this.drain();
    });
  }

  private issueWriterLease(): Lease {
    return createLease(() => {
      this.activeWriter = false;
      this.drain();
    });
  }

  /**
   * Atomically transfer lock ownership BEFORE resolving any waiter promise.
   * Writers take precedence over queued readers once active readers reach 0.
   */
  private drain(): void {
    if (this.activeWriter) return;

    while (this.writerQueue.length > 0) {
      const nextWriter = this.writerQueue[0]!;
      if (nextWriter.settled || nextWriter.abortIfSignaled()) {
        this.writerQueue.shift();
        continue;
      }
      if (this.activeReaders > 0) return;
      this.writerQueue.shift();
      this.activeWriter = true;
      nextWriter.grant(this.issueWriterLease());
      return;
    }

    while (this.readerQueue.length > 0) {
      const nextReader = this.readerQueue.shift()!;
      if (nextReader.settled || nextReader.abortIfSignaled()) continue;
      this.activeReaders += 1;
      nextReader.grant(this.issueReaderLease());
    }
  }
}
