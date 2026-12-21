import type { Ctx } from '@milkdown/kit/ctx';
import { editorViewCtx } from '@milkdown/kit/core';
import { blockConfig, blockService, type BlockServiceMessage, type FilterNodes } from '@milkdown/kit/plugin/block';
import type { EditorView } from '@milkdown/prose/view';
import { resolveHandleX } from './blockDrop';
import { hoveredBlockTargets, resolveBlockTarget } from './blockTarget';

/** Resolve both axes, retaining Crepe's exclusions (e.g. a table cell targets
 * its table). A structural column itself is not an editable block. */
function hoveredBlock(view: EditorView, point: { left: number; top: number }, filter: FilterNodes) {
  const hit = view.posAtCoords(point);
  if (!hit) return null;
  const doc = view.state.doc;
  let pos = hit.inside >= 0 ? hit.inside : hit.pos;
  for (;;) {
    const $pos = doc.resolve(pos);
    const node = $pos.nodeAfter;
    if (node?.isBlock && filter($pos, node)) {
      const target = resolveBlockTarget(view, pos);
      if (target) return target;
    }
    if (!$pos.depth) return null;
    pos = $pos.before($pos.depth);
  }
}

/** Keep Crepe's BlockProvider (including its add button and floating placement)
 * in sync with the same target used by the menu and drag. Replace just the
 * centre-line lookup. 7.26's autoUpdate, refresh and pointer input all feed
 * the same two-axis lookup, including the resting pointer in a second column. */
export function configureCrepeBlockHandle(ctx: Ctx) {
  ctx.update(blockService.key, (createService) => () => {
    const service = createService();
    const { bind, unBind, addEvent, keydownCallback, dismiss } = service;
    let handle: HTMLElement | undefined;
    let notify: BlockServiceMessage | undefined;
    let viewport: HTMLElement | null = null;
    let editor: HTMLElement | null = null;
    let boundView: EditorView | undefined;
    let relocated = false;
    let revealTimer: number | undefined;
    const cancelReveal = () => {
      if (revealTimer !== undefined) window.clearTimeout(revealTimer);
      revealTimer = undefined;
    };
    let frame: number | null = null;
    let point: { left: number; top: number } | null = null;
    const cancelFrame = () => {
      cancelReveal();
      relocated = false;
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      point = null;
    };
    const clearHover = () => {
      cancelFrame();
      if (!handle) return;
      hoveredBlockTargets.delete(handle);
      // Floating UI resolves placement asynchronously. An earlier show() may
      // still set data-show after keydown/leave. Keep that stale handle inert.
      handle.inert = true;
    };
    const hide = () => {
      clearHover();
      notify?.({ type: 'hide' });
    };
    // ProseMirror receives no mousemove while the pointer tracks the
    // left margin. Keep capture local to the shell, and never steal a drag.
    const trackMargin = (event: PointerEvent) => {
      if (!boundView || event.buttons || event.pointerType !== 'mouse' || !(event.target instanceof Element) ||
        editor?.contains(event.target) || handle?.contains(event.target)) return;
      if (!event.target.contains(boundView.dom) || !boundView.editable || boundView.composing) {
        if (point) hide();
        return;
      }
      // An immediate press on an empty margin starts a sweep. Only reveal
      // a new handle after a short dwell. A visible grip tracks each frame.
      if (handle && hoveredBlockTargets.has(handle)) {
        point = { left: event.clientX, top: event.clientY };
        schedule(boundView);
      } else {
        cancelReveal();
        const next = { left: event.clientX, top: event.clientY };
        revealTimer = window.setTimeout(() => {
          revealTimer = undefined;
          if (!boundView) return;
          point = next;
          schedule(boundView);
        }, 100);
      }
    };
    service.bind = (context, send) => {
      bind(context, send);
      notify = send;
      boundView = context.get(editorViewCtx);
      editor = boundView.dom;
      viewport = editor.closest<HTMLElement>('.notes-crepe-shell') ?? editor.parentElement;
      viewport?.addEventListener('pointerleave', hide);
      viewport?.addEventListener('pointermove', trackMargin, true);
      viewport?.addEventListener('pointerdown', cancelFrame, true);
    };
    service.addEvent = (dom) => {
      handle = dom;
      addEvent(dom);
    };
    service.unBind = () => {
      hide();
      viewport?.removeEventListener('pointerleave', hide);
      viewport?.removeEventListener('pointermove', trackMargin, true);
      viewport?.removeEventListener('pointerdown', cancelFrame, true);
      boundView = undefined;
      editor = viewport = null;
      notify = undefined;
      handle = undefined;
      unBind();
    };
    service.keydownCallback = (view) => {
      clearHover();
      return keydownCallback(view);
    };
    function schedule(view: EditorView) {
      if (!point || !handle) return;
      if (frame === null) {
        frame = requestAnimationFrame(() => {
          frame = null;
          if (!handle || !point || view.isDestroyed || view.composing || !view.editable) return;
          const force = relocated;
          relocated = false;
          let sample = point;
          if (typeof view.root?.elementFromPoint === 'function') {
            const element = view.root.elementFromPoint(point.left, point.top);
            if (handle.contains(element)) return;
            const left = resolveHandleX(view, point.left, point.top, element);
            if (left === null) return hide();
            if (left !== point.left) {
              if (!view.dom.contains(view.root.elementFromPoint(left, point.top))) return hide();
              sample = { left, top: point.top };
            }
          }
          const target = hoveredBlock(view, sample, ctx.get(blockConfig.key).filterNodes);
          const previous = hoveredBlockTargets.get(handle);
          if (previous?.doc === view.state.doc && handle.dataset.show === 'true') {
            if (!force && previous.pos === target?.pos) return;
            // Crossing the gap to a right-column handle can hit the entire
            // column group. Keep the handle reachable from either placement.
            const button = handle.getBoundingClientRect();
            if (!force && point.top >= button.top && point.top <= button.bottom) {
              const block = (view.nodeDOM(previous.pos) as HTMLElement | null)?.getBoundingClientRect();
              if (block && point.left >= Math.min(button.left, block.right)
                && point.left <= Math.max(button.right, block.left)) return;
            }
          }
          if (!target) return hide();
          const el = view.nodeDOM(target.pos);
          if (!(el instanceof HTMLElement) || el.closest('[hidden], [inert]')) return hide();
          hoveredBlockTargets.set(handle, target);
          handle.inert = false;
          notify?.({ type: 'show', active: { node: target.nodes[0], $pos: target.doc.resolve(target.pos), el } });
        });
      }
    }
    // The provider calls these independently of mousemove in 7.26. Do not
    // let a second, centre-of-page lookup overwrite the visible column.
    service.relocate = () => {
      if (!boundView || !point) return;
      relocated = true;
      schedule(boundView);
    };
    service.syncActive = () => {
      if (!handle || !boundView) return;
      const previous = hoveredBlockTargets.get(handle);
      if (previous && (previous.doc !== boundView.state.doc || !boundView.editable || boundView.composing)) hide();
    };
    service.refresh = service.syncActive;
    service.dismiss = () => { clearHover(); dismiss(); };
    service.mousemoveCallback = (view, event) => {
      cancelReveal();
      if ((event as PointerEvent).pointerType === 'touch' || !view.editable || view.composing) {
        if (point || (handle && hoveredBlockTargets.has(handle))) hide();
        return false;
      }
      if (!event.buttons) {
        point = { left: event.clientX, top: event.clientY };
        schedule(view);
      }
      return false;
    };
    return service;
  });
}
