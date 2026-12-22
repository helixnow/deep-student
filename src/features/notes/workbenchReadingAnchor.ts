import { registerEventEntries } from '@/hooks/useEventRegistry';

/** Keep the active end of an editing selection in place during desktop reflow.
 * Only move this editor's scroller. Never write to the selection or focus. */
export function watchWorkbenchReadingAnchor(
  viewport: HTMLElement,
  composing?: { readonly current: boolean },
): () => void {
  if (typeof ResizeObserver === 'undefined') return () => {};
  let width = window.innerWidth;
  let stop = () => {};
  let origin: { node: Node; offset: number; y: number } | undefined;
  const cancel = () => {
    origin = undefined;
    stop();
  };

  function capture() {
    if (width === window.innerWidth) return;
    width = window.innerWidth;
    stop();
    const editor = document.activeElement;
    if (composing?.current || !(editor instanceof HTMLElement) || !viewport.contains(editor) ||
        !editor.matches('.ProseMirror[contenteditable="true"]')) return;
    const selection = window.getSelection();
    const node = selection?.focusNode;
    if (!node || !selection?.rangeCount || !editor.contains(node) ||
        !editor.contains(selection.anchorNode)) return;
    const { focusOffset: offset, anchorNode, anchorOffset } = selection;
    const caret = document.createRange();
    caret.setStart(node, offset);
    caret.collapse(true);
    const start = caret.getBoundingClientRect();
    const visible = viewport.getBoundingClientRect();
    // Keep the initial offset across several widths, even if it had to be
    // clamped at a narrower stop. Never chase a caret scrolled out of view.
    if (origin?.node !== node || origin.offset !== offset) {
      if (!start.height || start.bottom < visible.top || start.top > visible.bottom) return;
      origin = { node, offset, y: start.top - visible.top };
    }
    const y = origin.y;
    const observer = new ResizeObserver(() => {
      if (composing?.current || document.activeElement !== editor || !viewport.contains(editor) ||
          !editor.contains(node) || selection.focusNode !== node || selection.focusOffset !== offset ||
          selection.anchorNode !== anchorNode || selection.anchorOffset !== anchorOffset) {
        cancel();
        return;
      }
      const box = viewport.getBoundingClientRect();
      const rect = caret.getBoundingClientRect();
      const toolbar = document.querySelector<HTMLElement>('.mobile-editor-toolbar:not([data-collapsed="true"])');
      const top = Math.max(0, box.top);
      const bottom = Math.min(box.bottom, window.innerHeight,
        toolbar?.offsetHeight ? toolbar.getBoundingClientRect().top : Infinity);
      if (!rect.height || rect.height > bottom - top) return;

      // For a backwards selection the focus caret is on the first line.
      // Leave room for every selected line if it fits, otherwise show the caret.
      const range = selection.isCollapsed ? rect : selection.getRangeAt(0).getBoundingClientRect();
      const bounds = range.height && range.height <= bottom - top ? range : rect;
      const margin = Math.min(8, (bottom - top - bounds.height) / 2);
      const target = Math.max(top + margin + rect.top - bounds.top,
        Math.min(box.top + y, bottom - margin + rect.top - bounds.bottom));
      const delta = rect.top - target;
      if (Math.abs(delta) >= 1) viewport.scrollTop += delta;
    });
    // Cover the shell's trailing 160 ms resize pass and sidebar reflow.
    const timer = window.setTimeout(() => stop(), 400);
    stop = () => {
      observer.disconnect();
      window.clearTimeout(timer);
      stop = () => {};
    };
    observer.observe(viewport);
    observer.observe(editor);
  }

  const unbind = registerEventEntries([
    { target: 'window', type: 'resize', listener: capture },
    ...['pointerdown', 'wheel', 'touchstart', 'keydown', 'compositionstart', 'focusout'].map((type) => ({
      target: 'window' as const, type, listener: cancel, options: { capture: true, passive: true },
    })),
  ]);
  return () => { stop(); unbind(); };
}

/** A passive count must never obscure the end of the highlighted sentence.
 * Keep the live region mounted and only suppress its paint during overlap. */
export function watchSelectionCounter(viewport: HTMLElement, counter: HTMLElement): () => void {
  const check = () => {
    const selection = window.getSelection();
    const range = selection?.rangeCount && !selection.isCollapsed && viewport.contains(selection.focusNode)
      ? selection.getRangeAt(0) : null;
    const badge = counter.getBoundingClientRect();
    const overlaps = (box: DOMRect) => box.bottom > badge.top && box.top < badge.bottom &&
      box.right > badge.left && box.left < badge.right;
    const covered = range && overlaps(range.getBoundingClientRect()) &&
      Array.from(range.getClientRects()).some(overlaps);
    counter.toggleAttribute('data-selection-overlap', !!covered);
  };
  check();
  const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(check) : null;
  observer?.observe(viewport);
  observer?.observe(counter);
  const unbind = registerEventEntries([
    { target: 'document', type: 'selectionchange', listener: check },
    { target: viewport, type: 'scroll', listener: check, options: { passive: true } },
  ]);
  return () => {
    unbind();
    observer?.disconnect();
    counter.removeAttribute('data-selection-overlap');
  };
}
