/** Constrain Crepe's floating list to the uncovered part of the note.
 * The platform viewport alone does not account for our pinned toolbar.
 * Keep horizontal placement and the provider's top/left untouched. */
export function fitMobileSlash(
  root: HTMLElement, list: HTMLElement, editor: () => HTMLElement | undefined,
) {
  const toolbar = root.ownerDocument.querySelector<HTMLElement>('.mobile-editor-toolbar');
  if (!toolbar) return;
  // In landscape the slash list takes the toolbar's place, leaving room
  // for at least one complete touch target and the current editing line.
  toolbar.setAttribute('data-slash-open', '');
  const viewport = editor()?.closest<HTMLElement>('[data-overlayscrollbars-viewport], .scroll-area--native');
  const vv = window.visualViewport;
  let frame = 0;
  let shift = 0;
  const fit = () => {
    frame = 0;
    const dom = editor();
    if (!dom || !root.isConnected || !root.offsetHeight || !toolbar.isConnected) return;
    const selection = dom.ownerDocument.getSelection();
    if (!selection?.rangeCount || !dom.contains(selection.focusNode)) return;
    const caret = selection.getRangeAt(0).getBoundingClientRect();
    if (!caret.height) return;
    const box = viewport?.getBoundingClientRect();
    const top = Math.max(0, vv?.offsetTop ?? 0, box?.top ?? 0) + 4;
    const bottom = Math.min(
      vv ? vv.offsetTop + vv.height : window.innerHeight, box?.bottom ?? Infinity,
      toolbar.offsetHeight && !toolbar.hasAttribute('data-collapsed') ? toolbar.getBoundingClientRect().top : Infinity,
    ) - 4;
    const above = caret.top - top - 6;
    const below = bottom - caret.bottom - 6;
    const upward = below < Math.min(220, above);
    const room = Math.max(0, Math.floor(upward ? above : below) - 2);
    list.style.maxHeight = Math.min(280, room) + 'px';
    const rect = root.getBoundingClientRect();
    const target = upward ? caret.top - 6 - rect.height : caret.bottom + 6;
    const delta = Math.round(target - rect.top);
    if (delta) {
      shift += delta;
      root.style.translate = '0 ' + shift + 'px';
    }
    const active = list.querySelector<HTMLElement>('[aria-selected="true"]');
    if (active) {
      const bounds = list.getBoundingClientRect();
      const item = active.getBoundingClientRect();
      if (item.bottom > bounds.bottom) list.scrollTop += item.bottom - bounds.bottom;
      else if (item.top < bounds.top) list.scrollTop -= bounds.top - item.top;
    }
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(fit); };
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
  observer?.observe(toolbar);
  observer?.observe(root);
  vv?.addEventListener('resize', schedule);
  vv?.addEventListener('scroll', schedule);
  viewport?.addEventListener('scroll', schedule);
  schedule();
  return () => {
    toolbar.removeAttribute('data-slash-open');
    observer?.disconnect();
    vv?.removeEventListener('resize', schedule);
    vv?.removeEventListener('scroll', schedule);
    viewport?.removeEventListener('scroll', schedule);
    if (frame) cancelAnimationFrame(frame);
    root.style.removeProperty('translate');
    list.style.removeProperty('max-height');
  };
}
