import type { EditorView } from '@milkdown/prose/view';
import { Selection } from '@milkdown/prose/state';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { resolveBlockTarget, type BlockTarget } from '../../blockTarget';
import { BlockRangeSelection } from './range';

/** Preserve the original sibling anchor when extending or reversing a range. */
export function extendToBlock(view: EditorView, head: BlockTarget, anchor?: BlockTarget) {
  if (!view.editable || view.composing || view.isDestroyed) return false;
  const { selection: old, doc } = view.state;
  const prior = old instanceof BlockRangeSelection ? old : null;
  const start = anchor ?? resolveBlockTarget(view, prior
    ? prior.backward ? prior.anchor - prior.$anchor.nodeBefore!.nodeSize : prior.anchor
    : old.anchor);
  if (!start || start.view !== view || head.view !== view || start.doc !== doc || head.doc !== doc ||
    start.parentPos !== head.parentPos || head.nodes.length !== 1 || start.nodes.length !== 1) return false;
  const caret = anchor ? Selection.near(doc.resolve(start.pos)).head : prior?.caret ?? old.anchor;
  const next = BlockRangeSelection.create(doc, Math.min(head.pos, start.pos), Math.max(start.to, head.to),
    caret, head.pos < start.pos);
  if (!old.eq(next)) view.dispatch(view.state.tr.setSelection(next).setMeta('pointer', true));
  return true;
}

function scrollParent(dom: HTMLElement) {
  for (let el = dom.parentElement; el; el = el.parentElement) {
    if (el.scrollHeight > el.clientHeight && /^(auto|scroll|overlay)$/.test(getComputedStyle(el).overflowY)) return el;
  }
  return document.scrollingElement;
}

/** A desktop sweep starts only in the outer page margin. Never steal native
 * text selection, mobile scrolling, horizontal drags or a block control. */
export function installGutterSelection(view: EditorView) {
  const shell = view.dom.closest<HTMLElement>('.notes-crepe-shell') ?? view.dom.closest<HTMLElement>('.crepe-editor-wrapper');
  if (!shell) return {};
  let release: (() => void) | undefined;

  function down(e: PointerEvent) {
    if (release || e.button || e.pointerType !== 'mouse' || e.altKey || e.ctrlKey || e.metaKey ||
      e.defaultPrevented || view.isDestroyed || !view.editable || view.composing) return;
    const el = e.target;
    if (!(el instanceof HTMLElement) || (!el.contains(view.dom) && el !== view.dom) ||
      el.closest('button, a, input, textarea, [role=menu], [role=dialog]')) return;
    const area = view.dom.getBoundingClientRect();
    const inset = getComputedStyle(view.dom);
    const left = area.left + parseFloat(inset.paddingLeft);
    const right = area.right - parseFloat(inset.paddingRight);
    if (e.clientY < area.top || e.clientY >= area.bottom ||
        (e.clientX >= left && e.clientX <= right) || e.clientX < left - 104 || e.clientX > right + 104) return;
    const x = e.clientX < left ? left + 6 : right - 6;
    const at = (top: number) => {
      const hit = view.posAtCoords({ left: x, top });
      if (!hit) return null;
      return resolveBlockTarget(view, hit.inside >= 0 ? hit.inside : hit.pos);
    };
    const first = at(e.clientY);
    if (!first) return;
    const before = view.state.selection;
    const id = e.pointerId;
    const scroller = scrollParent(view.dom);
    let y = e.clientY;
    let selecting = false;
    let frame = 0;
    let off = () => {};
    let current = before;
    function valid() {
      return !view.isDestroyed && view.editable && !view.composing && view.state.doc === first?.doc &&
        current.eq(view.state.selection);
    }
    function finish(restore: boolean) {
      if (!release) return;
      release = undefined;
      off();
      if (frame) cancelAnimationFrame(frame);
      delete shell!.dataset.sweeping;
      if (shell!.hasPointerCapture?.(id)) shell!.releasePointerCapture(id);
      if (selecting && restore && valid()) view.dispatch(view.state.tr.setSelection(before).setMeta('pointer', true));
    }
    function paint(scroll: boolean) {
      frame = 0;
      if (!valid()) { finish(false); return; }
      const rect = scroller && scroller !== document.scrollingElement ? scroller.getBoundingClientRect() : null;
      const top = Math.max(0, rect?.top ?? 0);
      const bottom = Math.min(innerHeight, rect?.bottom ?? innerHeight);
      const edge = y < top + 36 ? y - top - 36 : y > bottom - 36 ? y - bottom + 36 : 0;
      if (scroll && scroller && edge) {
        const prior = scroller.scrollTop;
        scroller.scrollTop += Math.sign(edge) * Math.ceil(Math.min(18, Math.abs(edge) * 0.45));
        if (prior !== scroller.scrollTop) frame = requestAnimationFrame(() => paint(true));
      }
      const head = at(Math.max(top + 2, Math.min(bottom - 2, y)));
      if (head && first && extendToBlock(view, head, first)) current = view.state.selection;
    }
    function move(event: PointerEvent) {
      if (event.pointerId !== id) return;
      y = event.clientY;
      if (!selecting) {
        if (Math.abs(y - e.clientY) < 5 || !valid()) return;
        selecting = true;
        shell!.dataset.sweeping = 'true';
        view.focus();
      }
      if (!frame) frame = requestAnimationFrame(() => paint(true));
    }
    function up(event: PointerEvent) {
      if (event.pointerId !== id) return;
      move(event);
      if (selecting) {
        if (frame) cancelAnimationFrame(frame);
        paint(false);
      } else if (valid() && first) {
        if (e.shiftKey) {
          if (extendToBlock(view, first)) view.focus();
        } else if (before instanceof BlockRangeSelection) {
          const caret = Selection.near(view.state.doc.resolve(first.pos));
          view.dispatch(view.state.tr.setSelection(caret).setMeta('pointer', true));
          view.focus();
        }
      }
      finish(false);
    }
    const cancel = (event: PointerEvent) => { if (event.pointerId === id) finish(true); };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        finish(true);
      } else finish(false);
    };
    try { shell!.setPointerCapture(id); } catch { return; }
    e.preventDefault();
    release = () => finish(false);
    off = registerEventEntries([
      { target: shell!, type: 'pointermove', listener: move as EventListener },
      { target: shell!, type: 'pointerup', listener: up as EventListener },
      { target: shell!, type: 'pointercancel', listener: cancel as EventListener },
      { target: shell!, type: 'lostpointercapture', listener: cancel as EventListener },
      { target: 'window', type: 'keydown', listener: key as EventListener, options: true },
      { target: 'window', type: 'blur', listener: () => finish(true) },
    ]);
  }
  shell.addEventListener('pointerdown', down);
  return { destroy() { release?.(); shell.removeEventListener('pointerdown', down); } };
}
