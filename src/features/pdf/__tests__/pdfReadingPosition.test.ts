import { describe, expect, it, vi } from 'vitest';
import {
  EMPTY_JUMP_HISTORY, navigateJumpBack, navigateJumpForward, recordReadingJump,
  type ReadingPosition,
} from '../pdfPaperNavigation';
import { alignReadingCenter, capturePdfPoint, captureReadingCenter, captureVisibleEvidence } from '../pdfReadingPosition';

const result = (index: number, ordinal: number, y: number): ReadingPosition => ({
  mode: 'custom', scale: 1.5, center: { x: 0.52, y }, match: { query: '28.4', index, ordinal },
});
const abstract = result(0, 0, 0.66);
const table = result(1, 0, 0.31);
const paragraph = result(2, 1, 0.54);
const select = (position: ReadingPosition) => ({ force: true, withinPage: true, position });
const first = recordReadingJump(EMPTY_JUMP_HISTORY, 1, 8, select(abstract));
const second = recordReadingJump(first, 8, 8, select(table));

describe('PDF evidence continuity', () => {
  it('restores each position and zoom when reading 1 → 8 → 8 and reversing twice', () => {
    const text = { ...paragraph, scale: 2.25 };
    const back = navigateJumpBack(second, 8, text);
    expect(back.target).toMatchObject({ page: 8, position: table });
    const earlier = navigateJumpBack(back.nextState, 8, table);
    expect(earlier.target).toMatchObject({ page: 1, position: abstract });
    const toTable = navigateJumpForward(earlier.nextState, 1, abstract);
    expect(toTable.target?.position).toEqual(table);
    const toText = navigateJumpForward(toTable.nextState, 8, table);
    expect(toText.target?.position).toEqual(text);
    expect(toText.nextState.forwardStack).toEqual([]);
  });

  it('separates two visible matches even with identical viewport coordinates', () => {
    const text = { ...paragraph, center: table.center };
    expect(navigateJumpBack(second, 8, text).target?.position).toEqual(table);
    expect(navigateJumpBack(second, 8, table).target?.position).toEqual(abstract);
  });

  it('ignores legacy same-page requests and truncates the forward branch after another explicit jump', () => {
    expect(recordReadingJump(first, 8, 8, { force: true })).toBe(first);
    expect(recordReadingJump(first, 8, 8, { force: true, position: table })).toBe(first);
    const undone = navigateJumpBack(second, 8, paragraph);
    const branch = recordReadingJump(undone.nextState, 8, 11, select(table));
    expect(branch.forwardStack).toHaveLength(0);
    expect(branch.backStack.map(item => item.page)).toEqual([1, 8]);
  });

  it('keeps at most thirty scalar positions through long same-page searches', () => {
    let state = EMPTY_JUMP_HISTORY;
    for (let i = 0; i < 150; i++) state = recordReadingJump(state, 8, 8, select(result(i, i, 0.5)));
    expect(state.backStack).toHaveLength(30);
    expect(state.backStack[0].position?.match?.ordinal).toBe(120);
  });

  it('keeps every visible fragment within the zoomed viewport without forcing an offscreen match back', () => {
    const host = document.createElement('div');
    host.getBoundingClientRect = () => new DOMRect(0, 0, 400, 600);
    host.scrollBy = vi.fn();
    host.innerHTML = `<div class="ds-pdf__page-wrapper" data-page-number="8">
      <mark class="ds-search-mark--current" data-match-page="8">41</mark>
      <mark class="ds-search-mark--current" data-match-page="8">.0</mark>
    </div>`;
    const page = host.firstElementChild!;
    page.getBoundingClientRect = () => new DOMRect(0, 0, 400, 600);
    const [a, b] = Array.from(page.children);
    a.getBoundingClientRect = () => new DOMRect(330, 480, 15, 12);
    b.getBoundingClientRect = () => new DOMRect(345, 480, 15, 12);
    const evidence = captureVisibleEvidence(host, 8);
    page.getBoundingClientRect = () => new DOMRect(-200, -300, 800, 1200);
    alignReadingCenter(host, 8, { x: 0.5, y: 0.5 }, evidence);
    expect(host.scrollBy).toHaveBeenCalledWith({ top: expect.closeTo(96, 6), left: 132, behavior: 'instant' });
    a.getBoundingClientRect = b.getBoundingClientRect = () => new DOMRect(420, 680, 15, 12);
    expect(captureVisibleEvidence(host, 8)).toBeUndefined();
    expect(alignReadingCenter(host, 8, { x: 0.5, y: 0.5 })).toBe('stable');
  });

  it('retains the vertical position when the spread gutter is at the viewport center', () => {
    const host = document.createElement('div');
    host.getBoundingClientRect = () => new DOMRect(0, 0, 1200, 600);
    for (const [page, left, x] of [[1, 8, 1], [2, 608, 0]]) {
      const sheet = document.createElement('div');
      sheet.className = 'ds-pdf__page-wrapper';
      sheet.dataset.pageNumber = String(page);
      sheet.getBoundingClientRect = () => new DOMRect(left, -400, 584, 1000);
      host.appendChild(sheet);
      expect(captureReadingCenter(host, page)).toEqual({ x, y: 0.7 });
    }
  });

  it('tracks the pointed sheet across mixed-height spread reflow and a moving pinch center', () => {
    const host = document.createElement('div');
    host.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 600);
    host.scrollBy = vi.fn();
    host.innerHTML = `<div class="ds-pdf__page-wrapper" data-page-number="8"></div>
      <div class="ds-pdf__page-wrapper" data-page-number="9"></div>`;
    const [left, right] = Array.from(host.children);
    left.getBoundingClientRect = () => new DOMRect(0, -50, 480, 1000);
    right.getBoundingClientRect = () => new DOMRect(520, -50, 480, 400);
    const point = capturePdfPoint(host, 640, 250)!;
    expect(point).toEqual({ page: 9, center: { x: 0.25, y: 0.75 } });
    right.getBoundingClientRect = () => new DOMRect(720, 60, 720, 600);
    alignReadingCenter(host, point.page, point.center, undefined, undefined, { x: 670, y: 272 });
    expect(host.scrollBy).toHaveBeenCalledWith({ left: 230, top: 238, behavior: 'instant' });
  });

  it('remeasures a sheet after virtual remount and reflow without relying on absolute scroll offsets', () => {
    const host = document.createElement('div');
    host.getBoundingClientRect = () => new DOMRect(10, 20, 600, 400);
    host.scrollBy = vi.fn();
    expect(captureReadingCenter(host, 8)).toBeUndefined();
    const page = document.createElement('div');
    page.className = 'ds-pdf__page-wrapper';
    page.dataset.pageNumber = '8';
    page.getBoundingClientRect = () => new DOMRect(-90, -80, 800, 1200);
    host.appendChild(page);
    const center = captureReadingCenter(host, 8)!;
    expect(center).toEqual({ x: 0.5, y: 0.25 });
    expect(alignReadingCenter(host, 8, center)).toBe('stable');
    page.getBoundingClientRect = () => new DOMRect(10, 20, 1000, 1500);
    expect(alignReadingCenter(host, 8, center)).toBe('adjusted');
    expect(host.scrollBy).toHaveBeenCalledWith({ left: 200, top: 175, behavior: 'instant' });
    page.remove();
    expect(alignReadingCenter(host, 8, center)).toBe('unmounted');
    expect(host.scrollBy).toHaveBeenCalledTimes(1);
  });
});
