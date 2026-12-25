import { afterEach, describe, expect, it, vi } from 'vitest';
import { AttemptLock } from '../src/bilibili-attempt.ts';
import { BiliRequestError } from '../src/bilibili-policy.ts';
import { CancellationToken } from '../src/handout.ts';

afterEach(() => {
  vi.useRealTimers();
});

describe('AttemptLock', () => {
  it('enforces FIFO ordering under contention and idempotent release', async () => {
    const lock = new AttemptLock();
    const deadline = Date.now() + 5_000;
    const order: string[] = [];

    const release1 = await lock.acquire(deadline, new CancellationToken());
    const p2 = lock.acquire(deadline, new CancellationToken()).then((release) => {
      order.push('second');
      return release;
    });
    const p3 = lock.acquire(deadline, new CancellationToken()).then((release) => {
      order.push('third');
      return release;
    });

    // Double-releasing the first lease must be idempotent and never break second's ownership.
    release1();
    const release2 = await p2;
    release1();
    expect(order).toEqual(['second']);

    release2();
    const release3 = await p3;
    expect(order).toEqual(['second', 'third']);
    release3();
  });

  it('rejects pre-cancelled, mid-queue, and same-tick cancelled callers with bilibili-cancelled without leaking the lock', async () => {
    const lock = new AttemptLock();
    const deadline = Date.now() + 5_000;

    // Pre-cancelled caller must fail immediately even when the lock is free.
    const preCancelled = new CancellationToken();
    preCancelled.cancel();
    await expect(lock.acquire(deadline, preCancelled)).rejects.toMatchObject({
      message: '任务已取消',
      payload: { code: 'bilibili-cancelled' },
    });

    // Lock must still be free.
    const holder = await lock.acquire(deadline, new CancellationToken());

    // Mid-queue cancellation.
    const midToken = new CancellationToken();
    const midWaiter = lock.acquire(deadline, midToken);
    midToken.cancel();
    await expect(midWaiter).rejects.toMatchObject({
      message: '任务已取消',
      payload: { code: 'bilibili-cancelled' },
    });

    // Same-tick grant + cancellation must release the lock instead of leaking it.
    const sameTickToken = new CancellationToken();
    const sameTickWaiter = lock.acquire(deadline, sameTickToken);
    holder();
    sameTickToken.cancel();
    await expect(sameTickWaiter).rejects.toMatchObject({
      message: '任务已取消',
      payload: { code: 'bilibili-cancelled' },
    });

    // Lock must be cleanly available afterwards.
    const finalRelease = await lock.acquire(deadline, new CancellationToken());
    finalRelease();
  });

  it('maps queued timeout to bilibili-timeout without leaking the lock', async () => {
    vi.useFakeTimers();
    const lock = new AttemptLock();
    const holder = await lock.acquire(Date.now() + 10_000, new CancellationToken());

    const timedOut = lock.acquire(Date.now() + 50, new CancellationToken());
    const assertion = expect(timedOut).rejects.toSatisfy((error: unknown) => (
      error instanceof BiliRequestError
      && error.payload.code === 'bilibili-timeout'
      && error.message === '导入排队超时'
    ));
    await vi.advanceTimersByTimeAsync(50);
    await assertion;

    holder();
    const next = await lock.acquire(Date.now() + 1_000, new CancellationToken());
    next();
  });
});
