import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchSelectionCounter, watchWorkbenchReadingAnchor } from '../workbenchReadingAnchor';

describe('workbench reading anchor', () => {
  let viewport: HTMLElement;
  let observer: () => void;
  let stop: () => void;
  let caretTop: number;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('innerWidth', 1440);
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { observer = callback; }
      observe() {}
      disconnect() { observer = () => {}; }
    });
    viewport = document.createElement('div');
    viewport.innerHTML = '<div class="ProseMirror" contenteditable="true" tabindex="0">reading</div>';
    document.body.append(viewport);
    const editor = viewport.firstElementChild as HTMLElement;
    editor.focus();
    window.getSelection()!.collapse(editor.firstChild!, 2);
    caretTop = 200;
    viewport.getBoundingClientRect = () => new DOMRect(0, 50, 500, 460);
    const nativeRange = document.createRange.bind(document);
    vi.spyOn(document, 'createRange').mockImplementation(() => {
      const range = nativeRange();
      range.getBoundingClientRect = () => new DOMRect(40, caretTop, 0, 22);
      return range;
    });
    stop = watchWorkbenchReadingAnchor(viewport);
  });

  afterEach(() => {
    stop();
    viewport.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function narrow() {
    vi.stubGlobal('innerWidth', 600);
    window.dispatchEvent(new Event('resize'));
    caretTop = 300;
  }

  it('adjusts scroll by the reflow delta without editing the selection', () => {
    narrow();
    observer();
    expect(viewport.scrollTop).toBe(100);
    expect(window.getSelection()?.focusOffset).toBe(2);
    vi.advanceTimersByTime(500);
    observer();
    expect(viewport.scrollTop).toBe(100);
  });

  it.each(['pointerdown', 'wheel', 'touchstart', 'keydown', 'compositionstart', 'focusout'])(
    'never overwrites a later %s action', (type) => {
      narrow();
      window.dispatchEvent(new Event(type));
      observer();
      expect(viewport.scrollTop).toBe(0);
    },
  );

  function backwards(height: number) {
    const selection = window.getSelection()!;
    const text = viewport.firstElementChild!.firstChild!;
    selection.setBaseAndExtent(text, 7, text, 0);
    selection.getRangeAt(0).getBoundingClientRect = () => new DOMRect(40, caretTop, 350, height);
  }

  it('fits the whole backwards selection while retaining the original offset for the next width', () => {
    backwards(126);
    caretTop = 460;
    narrow();
    caretTop = 540;
    observer();
    expect(viewport.scrollTop).toBe(164); // bottom 510 minus 8px margin minus 126px
    expect(window.getSelection()?.anchorOffset).toBe(7);
    expect(window.getSelection()?.focusOffset).toBe(0);
    vi.advanceTimersByTime(500);
    caretTop = 376;
    backwards(36);
    vi.stubGlobal('innerWidth', 1440);
    window.dispatchEvent(new Event('resize'));
    observer();
    expect(viewport.scrollTop).toBe(80); // scroll back by 84 to the original top
  });

  it('falls back to the moving caret when a selection is taller than the scroller', () => {
    backwards(2000);
    narrow();
    observer();
    expect(viewport.scrollTop).toBe(100);
  });

  it('respects the toolbar and cancels when the anchor changes without moving the focus end', () => {
    backwards(86);
    const bar = document.createElement('div');
    bar.className = 'mobile-editor-toolbar';
    Object.defineProperty(bar, 'offsetHeight', { value: 60 });
    bar.getBoundingClientRect = () => new DOMRect(0, 400, 500, 60);
    viewport.append(bar);
    caretTop = 355;
    narrow();
    caretTop = 420;
    observer();
    expect(viewport.scrollTop).toBe(114);
    const text = viewport.firstElementChild!.firstChild!;
    window.getSelection()!.setBaseAndExtent(text, 3, text, 0);
    observer();
    expect(viewport.scrollTop).toBe(114);
  });

  it('does not move the view during an existing IME composition', () => {
    stop();
    stop = watchWorkbenchReadingAnchor(viewport, { current: true });
    narrow();
    observer();
    expect(viewport.scrollTop).toBe(0);
  });

  it('leaves the scroller alone when the reader has scrolled away from the selection', () => {
    caretTop = 880;
    narrow();
    observer();
    expect(viewport.scrollTop).toBe(0);
  });

  it('suppresses a counter only when a selected line intersects it and restores it after scrolling', () => {
    backwards(72);
    const range = window.getSelection()!.getRangeAt(0);
    let lastWidth = 225;
    range.getClientRects = () => [
      new DOMRect(40, caretTop, 350, 24),
      new DOMRect(40, caretTop + 48, lastWidth, 24),
    ] as unknown as DOMRectList;
    const counter = document.createElement('div');
    counter.getBoundingClientRect = () => new DOMRect(155, 245, 80, 28);
    viewport.append(counter);
    const unwatch = watchSelectionCounter(viewport, counter);
    expect(counter).toHaveAttribute('data-selection-overlap');
    lastWidth = 55;
    document.dispatchEvent(new Event('selectionchange'));
    expect(counter).not.toHaveAttribute('data-selection-overlap');
    lastWidth = 225;
    observer();
    expect(counter).toHaveAttribute('data-selection-overlap');
    caretTop = 40;
    viewport.dispatchEvent(new Event('scroll'));
    expect(counter).not.toHaveAttribute('data-selection-overlap');
    caretTop = 200;
    unwatch();
    document.dispatchEvent(new Event('selectionchange'));
    expect(counter).not.toHaveAttribute('data-selection-overlap');
    expect(window.getSelection()?.anchorOffset).toBe(7);
    expect(window.getSelection()?.focusOffset).toBe(0);
  });

  it('does not chase a selection whose content was replaced', () => {
    narrow();
    viewport.firstElementChild!.textContent = 'new document';
    observer();
    expect(viewport.scrollTop).toBe(0);
  });
});
