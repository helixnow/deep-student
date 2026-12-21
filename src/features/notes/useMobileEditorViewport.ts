import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';

export interface ToolbarScrollState {
  top: number;
  travel: number;
}

/** Compare physical travel, not the size of one scroll event (which depends on refresh rate). */
export function advanceToolbarScroll(
  state: ToolbarScrollState,
  viewport: Pick<HTMLElement, 'scrollTop' | 'clientHeight' | 'scrollHeight'>,
): boolean | undefined {
  const top = Math.max(0, viewport.scrollTop);
  const delta = top - state.top;
  state.top = top;
  if (top < 24 || top + viewport.clientHeight >= viewport.scrollHeight - 24) {
    state.travel = 0;
    return false;
  }
  if (delta * state.travel < 0) state.travel = 0;
  state.travel += delta;
  if (state.travel < 32 && state.travel > -16) return undefined;
  const hide = state.travel > 0;
  state.travel = 0;
  return hide;
}

function focusedField(viewport: HTMLElement): HTMLElement | null {
  const field = document.activeElement;
  return field instanceof HTMLElement && viewport.contains(field) &&
    field.matches('.notes-document-title, [contenteditable]:not([contenteditable="false"])') ? field : null;
}

/** Measure the moving end, including backwards selections taller than the available viewport. */
export function revealMobileSelection(viewport: HTMLElement, toolbar: HTMLElement | null) {
  const field = focusedField(viewport);
  if (!field) return;
  let caret: DOMRect;
  if (field.matches('.notes-document-title')) {
    caret = field.getBoundingClientRect();
  } else {
    const selection = window.getSelection();
    if (!selection?.rangeCount || !selection.focusNode || !field.contains(selection.focusNode)) return;
    const end = document.createRange();
    end.setStart(selection.focusNode, selection.focusOffset);
    end.collapse(true);
    if (!end.getBoundingClientRect) return;
    caret = end.getBoundingClientRect();
    // WebKit can return a zero-size caret at a block boundary.
    if (!caret.height) {
      const rects = selection.getRangeAt(0).getClientRects();
      if (rects.length) {
        const range = selection.getRangeAt(0);
        const backwards = selection.focusNode === range.startContainer && selection.focusOffset === range.startOffset;
        caret = rects[backwards ? 0 : rects.length - 1];
      } else {
        // Empty lines ending in a ProseMirror trailing BR have no native
        // selection rect. Opening a keyboard tray still needs to reveal them.
        const node = selection.focusNode;
        const line = node instanceof HTMLElement ? node : node.parentElement;
        if (!selection.isCollapsed || !line?.matches('p, h1, h2, h3, h4, h5, h6')) return;
        caret = line.getBoundingClientRect();
      }
    }
  }
  if (!caret.height) return;
  const box = viewport.getBoundingClientRect();
  const vv = window.visualViewport;
  const top = Math.max(box.top, vv?.offsetTop ?? 0, 0);
  const bottom = Math.min(
    box.bottom, vv ? vv.offsetTop + vv.height : box.bottom,
    toolbar?.offsetHeight && !toolbar.hasAttribute('data-collapsed') ? toolbar.getBoundingClientRect().top : box.bottom,
  );
  if (bottom - top < caret.height) return;
  if (caret.bottom > bottom) viewport.scrollTop += caret.bottom - bottom + 4;
  else if (caret.top < top) viewport.scrollTop -= top - caret.top + 4;
}

export function useMobileEditorViewport(
  viewportRef: RefObject<HTMLDivElement | null>,
  visible: boolean,
  noteId: string | null | undefined,
  restoring: RefObject<boolean>,
  updating: RefObject<boolean>,
  hasSelection: boolean,
) {
  const [collapsed, setCollapsed] = useState(false);
  const scroll = useRef<ToolbarScrollState>({ top: 0, travel: 0 });
  const reading = useRef(false);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    setCollapsed(false);
    if (!viewport || !visible) return;
    const toolbar = document.querySelector<HTMLElement>('.mobile-editor-toolbar');
    const vv = window.visualViewport;
    let frame: number | null = null;
    const reset = () => {
      scroll.current = { top: viewport.scrollTop, travel: 0 };
      reading.current = false;
    };
    const startReading = () => {
      if (reading.current) return;
      if (scroll.current.top !== viewport.scrollTop) reset();
      reading.current = true;
    };
    // Discrete wheel ticks may each emit scrollend. Retain the physical travel.
    const endReading = () => { reading.current = false; };
    // A resized WebView and an overlaid soft keyboard report different layout
    // heights. Reserve an editable line above the pinned controls in both cases.
    const measurePanelRoom = () => {
      if (!toolbar) return;
      const box = viewport.getBoundingClientRect();
      const top = Math.max(0, box.top, vv?.offsetTop ?? 0);
      const bottom = Math.min(box.bottom, vv ? vv.height + vv.offsetTop : window.innerHeight);
      const space = Math.floor(bottom - top);
      toolbar.style.setProperty('--notes-panel-room', Math.max(44, space - 106) + 'px');
      toolbar.toggleAttribute('data-short-viewport', space < 170);
    };
    const scheduleReveal = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        measurePanelRoom();
        if (focusedField(viewport)) {
          setCollapsed(false);
          revealMobileSelection(viewport, toolbar);
          reset();
        }
      });
    };
    const focus = () => {
      if (!focusedField(viewport)) return;
      setCollapsed(false);
      scheduleReveal();
    };
    reset();
    measurePanelRoom();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleReveal) : null;
    observer?.observe(viewport);
    if (toolbar) observer?.observe(toolbar);
    viewport.addEventListener('focusin', focus);
    viewport.addEventListener('touchmove', startReading, { passive: true });
    viewport.addEventListener('wheel', startReading, { passive: true });
    viewport.addEventListener('scrollend', endReading);
    vv?.addEventListener('resize', scheduleReveal);
    vv?.addEventListener('scroll', scheduleReveal);
    focus();
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      observer?.disconnect();
      toolbar?.style.removeProperty('--notes-panel-room');
      toolbar?.removeAttribute('data-short-viewport');
      viewport.removeEventListener('focusin', focus);
      viewport.removeEventListener('touchmove', startReading);
      viewport.removeEventListener('wheel', startReading);
      viewport.removeEventListener('scrollend', endReading);
      vv?.removeEventListener('resize', scheduleReveal);
      vv?.removeEventListener('scroll', scheduleReveal);
    };
  }, [viewportRef, visible, noteId]);

  const handleMobileToolbarScroll = useCallback(() => {
    const viewport = viewportRef.current;
    if (!visible || !viewport) return;
    if (!reading.current || restoring.current || updating.current || focusedField(viewport) || hasSelection) {
      scroll.current = { top: viewport.scrollTop, travel: 0 };
      return;
    }
    const next = advanceToolbarScroll(scroll.current, viewport);
    if (next !== undefined) setCollapsed(next);
  }, [visible, viewportRef, restoring, updating, hasSelection]);

  return { mobileToolbarCollapsed: collapsed && !hasSelection, handleMobileToolbarScroll };
}
