import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPdfPageJump } from '../pdfPageJump';

function reader() {
  vi.useFakeTimers();
  const pane = document.createElement('div');
  Object.defineProperties(pane, { clientWidth: { value: 600 }, clientHeight: { value: 450 } });
  const jump = createPdfPageJump();
  const align = vi.fn();
  const start = (page: number) => jump.start(page, page - 1, () => pane, align);
  return { jump, align, start };
}

afterEach(() => vi.useRealTimers());

describe('PDF page alignment', () => {
  it('stops retrying a located passage but keeps the selected page until the next navigation', () => {
    const { jump, align, start } = reader();
    start(7);
    vi.advanceTimersByTime(20);
    expect(align).toHaveBeenCalledTimes(2);
    jump.markLocated(7);
    expect(jump.current?.targetPage).toBe(7);
    expect(jump.pending).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    start(7);
    expect(align).toHaveBeenCalledTimes(2);
    jump.release();
    start(7);
    expect(align).toHaveBeenCalledTimes(3);
    jump.release();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('only retries the latest page and cancels both pending frames and delayed retries', () => {
    const { jump, align, start } = reader();
    start(7);
    start(3);
    jump.markLocated(7);
    vi.advanceTimersByTime(20);
    expect(align.mock.calls).toEqual([[6], [2], [2]]);
    jump.release();
    expect(jump.current).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(align).toHaveBeenCalledTimes(3);
  });
});
