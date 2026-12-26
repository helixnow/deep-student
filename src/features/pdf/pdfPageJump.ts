/** 跨页程序化跳转稳定锁：防止深页跳页期间虚拟列表测高回弹把 currentPage 覆写漂移 */
export interface ProgrammaticJumpLock {
  token: number;
  targetPage: number;
  targetRow: number;
  expiresAt: number;
  lastAlignedScrollTop: number | null;
  stableFrames: number;
  attempts: number;
  alignedToMatch?: boolean;
  waitingForViewport?: boolean;
}

export const PROGRAMMATIC_JUMP_LOCK_TTL_MS = 900;

export function createProgrammaticJumpLock(
  token: number,
  targetPage: number,
  targetRow: number,
  now: number,
  ttlMs: number = PROGRAMMATIC_JUMP_LOCK_TTL_MS,
): ProgrammaticJumpLock {
  return {
    token,
    targetPage,
    targetRow,
    expiresAt: now + ttlMs,
    lastAlignedScrollTop: null,
    stableFrames: 0,
    attempts: 0,
  };
}

export function shouldSuppressScrollPageSync(
  lock: ProgrammaticJumpLock | null,
  now: number,
): boolean {
  return lock !== null && now < lock.expiresAt;
}

/** One page target per reader. Only measurements of that target may retry alignment. */
export function createPdfPageJump() {
  let current: ProgrammaticJumpLock | null = null;
  let token = 0;
  let frame: number | null = null;
  let timer: number | null = null;

  const stopAlignment = () => {
    if (frame !== null) cancelAnimationFrame(frame);
    if (timer !== null) window.clearTimeout(timer);
    frame = null;
    timer = null;
  };

  const release = () => {
    stopAlignment();
    current = null;
  };

  // Keep the page selected through late layout corrections, but never replace
  // a precise quote, search match or restored center with the top of its page.
  const markLocated = (page: number) => {
    if (current?.targetPage !== page) return;
    current.alignedToMatch = true;
    stopAlignment();
  };

  function start(
    page: number,
    row: number,
    viewport: () => HTMLElement | null,
    align: (row: number) => void,
  ) {
    const lock = current?.targetPage === page && current.targetRow === row
      ? current
      : createProgrammaticJumpLock(++token, page, row, performance.now());
    if (lock.alignedToMatch) return;
    stopAlignment();
    current = lock;
    lock.stableFrames = 0;
    align(row);
    lock.lastAlignedScrollTop = viewport()?.scrollTop ?? null;

    const settle = () => {
      frame = null;
      if (current !== lock || lock.alignedToMatch) return;
      const pane = viewport();
      if (!pane) return release();
      if (!pane.clientWidth || !pane.clientHeight) {
        lock.waitingForViewport = true;
        return;
      }
      if (!shouldSuppressScrollPageSync(lock, performance.now()) || lock.attempts >= 12) return;
      lock.attempts += 1;

      // Allow viewport padding and require two stable frames after a virtual row resize.
      const sheet = pane.querySelector(`[data-page-number="${page}"]`);
      const aligned = sheet && Math.abs(sheet.getBoundingClientRect().top - pane.getBoundingClientRect().top) <= 24
        && lock.lastAlignedScrollTop !== null && Math.abs(pane.scrollTop - lock.lastAlignedScrollTop) <= 2;
      lock.stableFrames = aligned ? lock.stableFrames + 1 : 0;
      if (lock.stableFrames >= 2) return;
      if (!aligned) align(row);
      lock.lastAlignedScrollTop = pane.scrollTop;
      timer = window.setTimeout(() => {
        timer = null;
        frame = requestAnimationFrame(settle);
      }, 50);
    };
    frame = requestAnimationFrame(settle);
  }

  return {
    get current(): Readonly<ProgrammaticJumpLock> | null { return current; },
    get pending(): Readonly<ProgrammaticJumpLock> | null { return current?.alignedToMatch ? null : current; },
    start,
    markLocated,
    release,
  };
}
