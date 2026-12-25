import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AsyncMutex,
  AsyncRwLock,
  AsyncSemaphore,
  RateLimiter,
  TimeoutError,
  sleep,
  withTimeout,
} from '../index.ts';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('AsyncSemaphore', () => {
  it('validates capacity and manages tryAcquire / available / pending accurately', async () => {
    expect(() => new AsyncSemaphore(0)).toThrow(RangeError);
    expect(() => new AsyncSemaphore(-2)).toThrow(RangeError);
    expect(() => new AsyncSemaphore(1.5)).toThrow(RangeError);

    const sem = new AsyncSemaphore(2);
    expect(sem.capacity).toBe(2);
    expect(sem.available()).toBe(2);
    expect(sem.pending()).toBe(0);

    const a = sem.tryAcquire();
    const b = sem.tryAcquire();
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(sem.available()).toBe(0);
    expect(sem.tryAcquire()).toBeNull();

    a!.release();
    expect(sem.available()).toBe(1);
    b!.release();
    expect(sem.available()).toBe(2);
  });

  it('enforces strict FIFO fairness and blocks same-tick barge-in during drain()', async () => {
    const sem = new AsyncSemaphore(1);
    const first = await sem.acquire();
    const order: string[] = [];

    const secondPromise = sem.acquire().then((lease) => {
      order.push('second');
      return lease;
    });

    // Release first: permit must transfer atomically to second BEFORE its microtask resumes.
    first.release();
    expect(sem.available()).toBe(0);
    expect(sem.tryAcquire()).toBeNull();

    // Same-tick caller must queue behind second instead of barging in.
    const thirdPromise = sem.acquire().then((lease) => {
      order.push('third');
      return lease;
    });
    expect(sem.pending()).toBe(1);

    const second = await secondPromise;
    expect(order).toEqual(['second']);
    second.release();

    const third = await thirdPromise;
    expect(order).toEqual(['second', 'third']);
    third.release();
    expect(sem.available()).toBe(1);
    expect(sem.pending()).toBe(0);
  });

  it('guarantees idempotent release() and Symbol.dispose (using) safety', async () => {
    const sem = new AsyncSemaphore(1);
    const lease = await sem.acquire();
    expect(lease.released).toBe(false);
    lease.release();
    lease.release();
    lease[Symbol.dispose]();
    expect(lease.released).toBe(true);
    expect(sem.available()).toBe(1);

    // Normal exit and throw unwinding via `using`.
    {
      using scoped = await sem.acquire();
      expect(sem.available()).toBe(0);
      expect(scoped.released).toBe(false);
    }
    expect(sem.available()).toBe(1);

    await expect((async () => {
      using _scoped = await sem.acquire();
      expect(sem.available()).toBe(0);
      throw new Error('boom');
    })()).rejects.toThrow('boom');
    expect(sem.available()).toBe(1);
  });

  it('handles mid-queue AbortSignal cancellation without leaking permits or breaking FIFO', async () => {
    const sem = new AsyncSemaphore(1);
    const holder = await sem.acquire();

    const acMiddle = new AbortController();
    const order: string[] = [];
    const first = sem.acquire().then((lease) => {
      order.push('first');
      return lease;
    });
    const middle = sem.acquire({ signal: acMiddle.signal });
    const last = sem.acquire().then((lease) => {
      order.push('last');
      return lease;
    });

    expect(sem.pending()).toBe(3);
    acMiddle.abort(new Error('cancelled-middle'));
    await expect(middle).rejects.toThrow('cancelled-middle');
    expect(sem.pending()).toBe(2);

    holder.release();
    const l1 = await first;
    l1.release();
    const l3 = await last;
    l3.release();

    expect(order).toEqual(['first', 'last']);
    expect(sem.available()).toBe(1);
    expect(sem.pending()).toBe(0);
  });

  it('rejects pre-aborted signals without consuming available permits', async () => {
    const sem = new AsyncSemaphore(2);
    const ac = new AbortController();
    ac.abort(new Error('already-aborted'));

    await expect(sem.acquire({ signal: ac.signal })).rejects.toThrow('already-aborted');
    expect(sem.available()).toBe(2);
  });

  it('does not leak permits if signal aborts in the same tick right after grant()', async () => {
    const sem = new AsyncSemaphore(1);
    const holder = await sem.acquire();
    const ac = new AbortController();
    const waiterPromise = sem.acquire({ signal: ac.signal });

    // Release grants the waiter synchronously and detaches its abort listener.
    holder.release();
    ac.abort(new Error('late-abort'));

    const lease = await waiterPromise;
    expect(sem.available()).toBe(0);
    lease.release();
    expect(sem.available()).toBe(1);
  });

  it('does not grant a permit to a waiter whose shared AbortSignal aborted before its listener ran', async () => {
    // Subcase A: earlier abort listener releases held lease while waiter sharing signal is queued.
    const sem = new AsyncSemaphore(1);
    const holder = await sem.acquire();
    const ac = new AbortController();
    ac.signal.addEventListener('abort', () => holder.release(), { once: true });

    const abortedWaiter = sem.acquire({ signal: ac.signal });
    ac.abort(new Error('shared-sem-abort'));

    await expect(abortedWaiter).rejects.toThrow('shared-sem-abort');
    expect(sem.available()).toBe(1);
    expect(sem.pending()).toBe(0);

    // Subcase B: permit skips the aborted waiter and transfers cleanly to the next live waiter.
    const holder2 = await sem.acquire();
    const ac2 = new AbortController();
    ac2.signal.addEventListener('abort', () => holder2.release(), { once: true });

    const skipped = sem.acquire({ signal: ac2.signal });
    const live = sem.acquire();
    ac2.abort(new Error('shared-sem-abort-2'));

    await expect(skipped).rejects.toThrow('shared-sem-abort-2');
    const liveLease = await live;
    expect(sem.available()).toBe(0);
    liveLease.release();
    expect(sem.available()).toBe(1);
    expect(sem.pending()).toBe(0);
  });

  it('enforces timeoutMs cleanly without leaking permits or timers', async () => {
    vi.useFakeTimers();
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    const sem = new AsyncSemaphore(1);
    const holder = await sem.acquire();

    // Immediate timeoutMs: 0 rejects immediately when contended.
    await expect(sem.acquire({ timeoutMs: 0 })).rejects.toBeInstanceOf(TimeoutError);
    expect(sem.pending()).toBe(0);

    const timedOut = sem.acquire({ timeoutMs: 50 });
    const succeeds = sem.acquire({ timeoutMs: 200 });
    expect(sem.pending()).toBe(2);

    vi.advanceTimersByTime(50);
    await expect(timedOut).rejects.toBeInstanceOf(TimeoutError);
    expect(sem.pending()).toBe(1);

    holder.release();
    const lease = await succeeds;
    expect(clearSpy).toHaveBeenCalled();
    lease.release();
    expect(sem.available()).toBe(1);
  });
});

describe('AsyncMutex', () => {
  it('enforces strict mutual exclusion under concurrent runExclusive contention', async () => {
    const mutex = new AsyncMutex();
    let active = 0;
    let maxActive = 0;
    let total = 0;

    await Promise.all(
      Array.from({ length: 40 }, () =>
        mutex.runExclusive(async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await Promise.resolve();
          total += 1;
          active -= 1;
        }),
      ),
    );

    expect(maxActive).toBe(1);
    expect(total).toBe(40);
    expect(mutex.isLocked()).toBe(false);
    expect(mutex.pending()).toBe(0);
  });

  it('supports using disposal, idempotent release, signal abort, and timeoutMs', async () => {
    const mutex = new AsyncMutex();
    const ac = new AbortController();

    {
      using guard = await mutex.acquire();
      expect(mutex.isLocked()).toBe(true);
      expect(mutex.tryAcquire()).toBeNull();

      const aborted = mutex.runExclusive(() => 'nope', { signal: ac.signal });
      ac.abort(new Error('mutex-abort'));
      await expect(aborted).rejects.toThrow('mutex-abort');

      await expect(mutex.acquire({ timeoutMs: 0 })).rejects.toBeInstanceOf(TimeoutError);
      guard.release();
      guard.release(); // idempotent before Symbol.dispose also runs
    }

    expect(mutex.isLocked()).toBe(false);
    expect(await mutex.runExclusive(() => 'ok')).toBe('ok');
  });

  it('skips queued mutex waiter when an earlier shared-signal abort listener releases the holder', async () => {
    const mutex = new AsyncMutex();
    const holder = await mutex.acquire();
    const ac = new AbortController();
    ac.signal.addEventListener('abort', () => holder.release(), { once: true });

    let ran = false;
    const aborted = mutex.runExclusive(() => {
      ran = true;
      return 'should-not-run';
    }, { signal: ac.signal });

    ac.abort(new Error('shared-mutex-abort'));
    await expect(aborted).rejects.toThrow('shared-mutex-abort');
    expect(ran).toBe(false);
    expect(mutex.isLocked()).toBe(false);
    expect(mutex.pending()).toBe(0);
  });
});

describe('AsyncRwLock', () => {
  it('allows concurrent readers while isolating writers and preferring queued writers', async () => {
    const lock = new AsyncRwLock();
    const r1 = await lock.acquireRead();
    const r2 = await lock.acquireRead();
    expect(lock.readerCount()).toBe(2);
    expect(lock.hasWriter()).toBe(false);

    const events: string[] = [];
    const w1Promise = lock.acquireWrite().then((lease) => {
      events.push('w1');
      return lease;
    });
    // R3 arrives while W1 is waiting: writer-preferring must queue R3 behind W1.
    const r3Promise = lock.acquireRead().then((lease) => {
      events.push('r3');
      return lease;
    });
    expect(lock.pendingWriters()).toBe(1);
    expect(lock.pendingReaders()).toBe(1);

    r1.release();
    expect(lock.readerCount()).toBe(1);
    expect(lock.hasWriter()).toBe(false);

    r2.release();
    // Atomic handoff: W1 immediately owns the write lock before microtasks resume.
    expect(lock.readerCount()).toBe(0);
    expect(lock.hasWriter()).toBe(true);

    const w1 = await w1Promise;
    expect(events).toEqual(['w1']);
    w1.release();

    const r3 = await r3Promise;
    expect(events).toEqual(['w1', 'r3']);
    r3.release();
    expect(lock.readerCount()).toBe(0);
    expect(lock.hasWriter()).toBe(false);
  });

  it('prevents F15-01 same-tick Writer->Writer and Writer->Reader barge-in races', async () => {
    const lock = new AsyncRwLock();
    const w1 = await lock.acquireWrite();
    const log: string[] = [];

    const w2Done = deferred();
    const w2Task = lock.write(async () => {
      log.push('w2:enter');
      await w2Done.promise;
      log.push('w2:exit');
    });

    // Release W1 -> W2 is woken synchronously in drain(), setting hasWriter() === true immediately.
    w1.release();
    expect(lock.hasWriter()).toBe(true);
    expect(lock.tryAcquireWrite()).toBeNull();
    expect(lock.tryAcquireRead()).toBeNull();

    // Same-tick barge-in attempts from W3 and R1 BEFORE W2's microtask has even started.
    const w3Task = lock.write(async () => {
      log.push('w3:enter');
      log.push('w3:exit');
    });
    const r1Task = lock.read(async () => {
      log.push('r1:enter');
      log.push('r1:exit');
    });

    // Yield microtasks so W2 enters; neither W3 nor R1 may enter yet.
    await Promise.resolve();
    await Promise.resolve();
    expect(log).toEqual(['w2:enter']);

    w2Done.resolve();
    await Promise.all([w2Task, w3Task, r1Task]);
    expect(log).toEqual(['w2:enter', 'w2:exit', 'w3:enter', 'w3:exit', 'r1:enter', 'r1:exit']);
  });

  it('prevents F15-01 same-tick Reader-cohort->Writer barge-in race', async () => {
    const lock = new AsyncRwLock();
    const w1 = await lock.acquireWrite();
    const log: string[] = [];
    const r1Gate = deferred();
    const r2Gate = deferred();

    const r1Task = lock.read(async () => {
      log.push('r1:enter');
      await r1Gate.promise;
      log.push('r1:exit');
    });
    const r2Task = lock.read(async () => {
      log.push('r2:enter');
      await r2Gate.promise;
      log.push('r2:exit');
    });

    // W1 releases -> both R1 and R2 receive atomic read ownership synchronously.
    w1.release();
    expect(lock.readerCount()).toBe(2);
    expect(lock.tryAcquireWrite()).toBeNull();

    // Same-tick W2 must wait until both R1 and R2 finish.
    const w2Task = lock.write(async () => {
      log.push('w2:enter');
      log.push('w2:exit');
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(log).toEqual(['r1:enter', 'r2:enter']);

    r1Gate.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(log).toEqual(['r1:enter', 'r2:enter', 'r1:exit']);

    r2Gate.resolve();
    await Promise.all([r1Task, r2Task, w2Task]);
    expect(log).toEqual(['r1:enter', 'r2:enter', 'r1:exit', 'r2:exit', 'w2:enter', 'w2:exit']);
  });

  it('unblocks queued readers immediately when a blocking queued writer aborts', async () => {
    const lock = new AsyncRwLock();
    const r1 = await lock.acquireRead();
    const ac = new AbortController();

    const w1 = lock.acquireWrite({ signal: ac.signal });
    const r2Promise = lock.acquireRead();
    expect(lock.pendingWriters()).toBe(1);
    expect(lock.pendingReaders()).toBe(1);

    ac.abort(new Error('writer-aborted'));
    await expect(w1).rejects.toThrow('writer-aborted');

    // R2 must be woken immediately even though R1 has not released yet.
    const r2 = await r2Promise;
    expect(lock.readerCount()).toBe(2);
    r1.release();
    r2.release();
    expect(lock.readerCount()).toBe(0);
  });

  it('does not grant a queued reader sharing an AbortSignal with an aborting queued writer', async () => {
    const lock = new AsyncRwLock();
    const r1 = await lock.acquireRead();
    const ac = new AbortController();

    const w1 = lock.acquireWrite({ signal: ac.signal });
    const r2 = lock.acquireRead({ signal: ac.signal });
    expect(lock.pendingWriters()).toBe(1);
    expect(lock.pendingReaders()).toBe(1);

    ac.abort(new Error('shared-rw-abort'));
    await expect(w1).rejects.toThrow('shared-rw-abort');
    await expect(r2).rejects.toThrow('shared-rw-abort');
    // Reader count must stay 1 (only r1) with no leaked read lease blocking future writers.
    expect(lock.readerCount()).toBe(1);
    expect(lock.pendingWriters()).toBe(0);
    expect(lock.pendingReaders()).toBe(0);

    // A subsequent non-aborted reader still wakes while r1 holds read access, and writers work once released.
    const ac2 = new AbortController();
    const w2 = lock.acquireWrite({ signal: ac2.signal });
    const r3Aborted = lock.acquireRead({ signal: ac2.signal });
    const r4Live = lock.acquireRead();

    ac2.abort(new Error('shared-rw-abort-2'));
    await expect(w2).rejects.toThrow('shared-rw-abort-2');
    await expect(r3Aborted).rejects.toThrow('shared-rw-abort-2');

    const r4 = await r4Live;
    expect(lock.readerCount()).toBe(2);
    r1.release();
    r4.release();
    expect(lock.readerCount()).toBe(0);

    // An earlier abort listener releasing the sole reader must also skip shared-signal writer & reader.
    const r5 = await lock.acquireRead();
    const ac3 = new AbortController();
    ac3.signal.addEventListener('abort', () => r5.release(), { once: true });
    const w3 = lock.acquireWrite({ signal: ac3.signal });
    const r6Aborted = lock.acquireRead({ signal: ac3.signal });
    const r7Live = lock.acquireRead();

    ac3.abort(new Error('shared-rw-abort-3'));
    await expect(w3).rejects.toThrow('shared-rw-abort-3');
    await expect(r6Aborted).rejects.toThrow('shared-rw-abort-3');
    expect(lock.hasWriter()).toBe(false);

    const r7 = await r7Live;
    expect(lock.readerCount()).toBe(1);
    r7.release();
    expect(lock.readerCount()).toBe(0);
  });

  it('is immune to double-release underflow and supports using disposal', async () => {
    const lock = new AsyncRwLock();
    const r1 = await lock.acquireRead();
    const r2 = await lock.acquireRead();
    r1.release();
    r1.release();
    r1[Symbol.dispose]();
    expect(lock.readerCount()).toBe(1);
    r2.release();
    expect(lock.readerCount()).toBe(0);

    const w1 = await lock.acquireWrite();
    const w2Promise = lock.acquireWrite();
    w1.release();
    const w2 = await w2Promise;
    // Stale double-release of w1 must not release w2's lock.
    w1.release();
    expect(lock.hasWriter()).toBe(true);
    w2.release();
    expect(lock.hasWriter()).toBe(false);

    {
      using _r = await lock.acquireRead();
      expect(lock.readerCount()).toBe(1);
    }
    {
      using _w = await lock.acquireWrite();
      expect(lock.hasWriter()).toBe(true);
    }
    expect(lock.readerCount()).toBe(0);
    expect(lock.hasWriter()).toBe(false);
  });

  it('preserves strict reader/writer mutual exclusion invariants under high contention stress', async () => {
    const lock = new AsyncRwLock();
    let activeReaders = 0;
    let activeWriters = 0;
    let maxReaders = 0;
    let violations = 0;
    let completed = 0;

    const checkInvariant = (): void => {
      if (activeWriters > 1) violations += 1;
      if (activeWriters > 0 && activeReaders > 0) violations += 1;
      if (activeReaders < 0 || activeWriters < 0) violations += 1;
    };

    const tasks: Promise<void>[] = [];
    for (let i = 0; i < 80; i += 1) {
      const isWrite = i % 4 === 0;
      const shouldCancel = i % 11 === 0;
      const ac = new AbortController();
      if (shouldCancel) {
        queueMicrotask(() => ac.abort(new Error('stress-cancel')));
      }
      const run = isWrite
        ? lock.write(async () => {
            activeWriters += 1;
            checkInvariant();
            await Promise.resolve();
            checkInvariant();
            activeWriters -= 1;
            completed += 1;
          }, shouldCancel ? { signal: ac.signal } : undefined)
        : lock.read(async () => {
            activeReaders += 1;
            maxReaders = Math.max(maxReaders, activeReaders);
            checkInvariant();
            await Promise.resolve();
            checkInvariant();
            activeReaders -= 1;
            completed += 1;
          }, shouldCancel ? { signal: ac.signal } : undefined);

      tasks.push(
        run.catch((error: unknown) => {
          if (!(error instanceof Error) || error.message !== 'stress-cancel') {
            throw error;
          }
        }),
      );
    }

    await Promise.all(tasks);
    expect(violations).toBe(0);
    expect(completed).toBeGreaterThan(60);
    expect(maxReaders).toBeGreaterThan(1);
    expect(lock.readerCount()).toBe(0);
    expect(lock.hasWriter()).toBe(false);
    expect(lock.pendingReaders()).toBe(0);
    expect(lock.pendingWriters()).toBe(0);
  });
});

describe('RateLimiter', () => {
  it('enforces monotonic sliding window limits and expires old timestamps', async () => {
    let clock = 1000;
    const sleeps: number[] = [];
    const limiter = new RateLimiter(2, {
      windowMs: 1000,
      now: () => clock,
      sleep: async (ms, signal) => {
        if (signal?.aborted) throw signal.reason;
        sleeps.push(ms);
        clock += ms;
      },
    });

    await limiter.acquire();
    clock += 200;
    await limiter.acquire();
    expect(limiter.inWindow()).toBe(2);
    expect(sleeps).toEqual([]);

    // 3rd call must sleep 800ms until the first timestamp (1000) expires at 2000.
    await limiter.acquire();
    expect(sleeps).toEqual([800]);
    expect(clock).toBe(2000);
    expect(limiter.inWindow()).toBe(2);
  });

  it('aborts promptly while sleeping for a slot without consuming window capacity', async () => {
    let clock = 0;
    const limiter = new RateLimiter(1, {
      windowMs: 60_000,
      now: () => clock,
    });

    await limiter.acquire();
    const ac = new AbortController();
    const started = performance.now();
    const waiting = limiter.acquire({ signal: ac.signal });
    setTimeout(() => ac.abort(new Error('rate-aborted')), 15);

    await expect(waiting).rejects.toThrow('rate-aborted');
    expect(performance.now() - started).toBeLessThan(2000);
    expect(limiter.inWindow()).toBe(1);

    // Once window advances, next caller acquires cleanly.
    clock += 60_000;
    await limiter.acquire();
    expect(limiter.inWindow()).toBe(1);
  });

  it('enforces timeoutMs and treats limit === 0 as unlimited (still honoring abort)', async () => {
    const unlimited = new RateLimiter(0);
    await unlimited.acquire();
    const ac = new AbortController();
    ac.abort(new Error('pre-aborted'));
    await expect(unlimited.acquire({ signal: ac.signal })).rejects.toThrow('pre-aborted');

    vi.useFakeTimers();
    let clock = 0;
    const limited = new RateLimiter(1, { windowMs: 10_000, now: () => clock });
    await limited.acquire();
    const timedOut = limited.acquire({ timeoutMs: 30 });
    const settled = expect(timedOut).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(30);
    await settled;
    expect(limited.inWindow()).toBe(1);
  });
});

describe('withTimeout and sleep', () => {
  it('clears timeout in finally and calls unref() when supported', async () => {
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    let unrefCalled = false;
    const originalSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...args: unknown[]) => void, ms?: number) => {
      const handle = originalSetTimeout(fn, ms);
      const originalUnref = handle.unref.bind(handle);
      handle.unref = () => {
        unrefCalled = true;
        return originalUnref();
      };
      return handle;
    }) as typeof setTimeout);

    const value = await withTimeout(Promise.resolve('done'), 5000);
    expect(value).toBe('done');
    expect(unrefCalled).toBe(true);
    expect(clearSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects with TimeoutError or custom errorFactory and prevents unhandled rejections', async () => {
    vi.useFakeTimers();
    const pending = deferred<string>();
    const raced = withTimeout(pending.promise, 40, () => new Error('custom-timeout'));
    const expectation = expect(raced).rejects.toThrow('custom-timeout');
    await vi.advanceTimersByTimeAsync(40);
    await expectation;

    // Late rejection of underlying promise must not trigger unhandledRejection.
    pending.reject(new Error('late-error'));
    await Promise.resolve();

    const defaultTimeout = withTimeout(new Promise<void>(() => undefined), 25);
    const defaultExpectation = expect(defaultTimeout).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(25);
    await defaultExpectation;
  });

  it('sleep rejects promptly on abort and clears its timer', async () => {
    vi.useFakeTimers();
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    const preAborted = new AbortController();
    preAborted.abort(new Error('pre-sleep-abort'));
    await expect(sleep(10_000, preAborted.signal)).rejects.toThrow('pre-sleep-abort');

    const ac = new AbortController();
    const sleeping = sleep(10_000, ac.signal);
    ac.abort(new Error('wake-now'));
    await expect(sleeping).rejects.toThrow('wake-now');
    expect(clearSpy).toHaveBeenCalled();
  });
});
