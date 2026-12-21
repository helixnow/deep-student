import type { Node as ProseNode } from '@milkdown/prose/model';
import type { EditorView } from '@milkdown/prose/view';
import { isListItem, resolveBlockTarget, type BlockTarget } from './blockTarget';
import { prepareCrepeBlockMove } from './blockMenuCommands';

export interface CrepeBlockDrop {
  kind: 'before' | 'after' | 'inside';
  pos: number;
  containerPos: number;
  rect: DOMRect;
  valid: boolean;
  reason?: 'self' | 'schema';
}

/** The grip is outside the text rectangle. Reuse the same horizontal
 * projection for hover and drop. Never project through an overlay or into
 * an adjacent editor. A right-hand column's grip overlaps its divider. */
export function resolveHandleX(
  view: EditorView, x: number, y: number, surface: Element | null, source?: BlockTarget,
): number | null {
  if (!surface) return null;
  if (!view.dom.contains(surface)) {
    const shell = view.dom.closest('.notes-crepe-shell') ?? view.dom.parentElement;
    if (!shell?.contains(surface) || !surface.contains(view.dom)) return null;
    const bounds = view.dom.getBoundingClientRect();
    // Two 26px controls, a 4px gap and an 8px offset.
    if (y < bounds.top || y > bounds.bottom || x >= bounds.left || x < bounds.left - 64) return null;
    return bounds.left + 6;
  }
  const columns = surface.closest('.ds-note-columns');
  if (columns && !surface.closest('button, a, input, textarea, [role="menu"], [role="dialog"]')) {
    const right = columns.lastElementChild;
    if (right?.classList.contains('ds-note-column')) {
      const rect = right.getBoundingClientRect();
      if (y >= rect.top && y <= rect.bottom && x >= rect.left - 34 && x < rect.left &&
        (surface === columns || (source && right.contains(view.nodeDOM(source.pos))))) {
        return rect.left + 6;
      }
    }
  }
  return x;
}

/** Hit-test both axes (two columns can have the same Y). Structural wrappers may
 * receive drops into their content, but never become the dragged block itself. */
export function resolveCrepeBlockDrop(
  view: EditorView, source: BlockTarget, point: { x: number; y: number }, previous?: CrepeBlockDrop | null,
): CrepeBlockDrop | null {
  let hit: { pos: number; depth: number; rect: DOMRect; distance: number; structural: boolean } | null = null;
  let sampleX = point.x;
  let localGap = false;
  const consider = (node: ProseNode, pos: number) => {
    if (!node.isBlock) return;
    const structural = node.type.name === 'ds_column' || node.type.name === 'toggleBody';
    if (!structural && node.type.name !== 'toggleTitle' && !node.type.spec.group?.split(' ').includes('block')
      && !['list_item', 'listItem'].includes(node.type.name)) return;
    const dom = view.nodeDOM(pos);
    if (!(dom instanceof HTMLElement) || dom.closest('[hidden], [inert]')) return false;
    const rect = dom.getBoundingClientRect();
    if (!rect.height || !rect.width) return false;
    const dx = Math.max(rect.left - sampleX, sampleX - rect.right, 0);
    const dy = Math.max(rect.top - point.y, point.y - rect.bottom, 0);
    const distance = dx + dy * 2;
    const depth = view.state.doc.resolve(pos).depth + 1;
    if (!hit || distance < hit.distance || (distance === hit.distance && depth > hit.depth)) hit = { pos, depth, rect, distance, structural };
    return rect;
  };
  // The pointer normally sits inside a content block. Ask the browser/PM for
  // that block directly rather than measuring every node of a long document.
  // In gutters, gaps, nested wrappers or headless DOMs retain nearest-edge
  // behaviour, including the tie break for containers sharing a Y coordinate.
  if (typeof view.root?.elementFromPoint === 'function') {
    const bounds = view.dom.getBoundingClientRect();
    if (bounds.width > 2 && bounds.height > 0) {
      if (point.x > bounds.right || point.y < bounds.top || point.y > bounds.bottom) return null;
      // Pointer capture keeps delivering events over sidebars and other panes.
      // A real drop must belong to this view, never the surface behind a popup.
      const surface = view.root.elementFromPoint(point.x, point.y);
      const projected = resolveHandleX(view, point.x, point.y, surface, source);
      if (projected === null) return null;
      sampleX = Math.max(bounds.left + 1, Math.min(projected, bounds.right - 1));
      if (sampleX !== point.x && !view.dom.contains(view.root.elementFromPoint(sampleX, point.y))) return null;
    }
    const coords = view.posAtCoords({ left: sampleX, top: point.y });
    if (coords && coords.inside >= 0) {
      const node = view.state.doc.nodeAt(coords.inside);
      // In Crepe, the gap after a paragraph and its bullet/checkbox are
      // part of the list item. A single textblock child promotes to that
      // exact same target. Retain deep hit-testing for nested containers.
      if (node && (node.isTextblock || node.isLeaf ||
        (isListItem(node) && node.childCount === 1 && node.firstChild?.isTextblock))) {
        consider(node, coords.inside);
      }
    }
    if (coords && (!hit || hit.distance !== 0)) {
      // Paragraph gaps are the common landing point, including long documents.
      // Prove the gap is bracketed by adjacent root text blocks before taking
      // this fast path. Complex layouts keep the full two-axis resolver.
      const $point = view.state.doc.resolve(coords.pos);
      const index = $point.index(0);
      const root = view.state.doc;
      const pivot = $point.depth ? $point.before(1) : coords.pos;
      let pos = pivot - (index > 0 ? root.child(index - 1).nodeSize : 0);
      let above = false;
      for (let i = Math.max(0, index - 1); i <= Math.min(index + 1, root.childCount - 1); i++) {
        const child = root.child(i);
        if (!child.isTextblock) above = false;
        else {
          const rect = consider(child, pos);
          if (rect && sampleX >= rect.left && sampleX <= rect.right) {
            if (above && rect.top >= point.y) localGap = true;
            above = rect.bottom <= point.y;
          } else above = false;
        }
        pos += child.nodeSize;
      }
    }
  }
  if (!localGap && (!hit || hit.distance !== 0)) {
    view.state.doc.descendants((node, pos) => { if (consider(node, pos) === false) return false; });
  }
  if (!hit) return null;
  const chosen = hit as { pos: number; depth: number; rect: DOMRect; structural: boolean };
  const target = chosen.structural ? null : resolveBlockTarget(view, chosen.pos);
  const nodePos = target?.pos ?? chosen.pos;
  const node = view.state.doc.nodeAt(nodePos)!;
  let containerPos = nodePos;
  let contentStart = nodePos + 1;
  let contentEnd = contentStart + node.content.size;
  const relativeY = (point.y - chosen.rect.top) / chosen.rect.height;
  const parentElement = nodePos !== chosen.pos || node.type.name === 'toggle' ? view.nodeDOM(nodePos) : null;
  const collapsed = parentElement instanceof HTMLElement && parentElement.dataset.viewOpen === 'false';
  const inside = !collapsed && (chosen.structural || (!node.isTextblock && !node.isLeaf
    && relativeY > 0.25 && relativeY < 0.75 && point.x >= chosen.rect.left + 12));
  if (node.type.name === 'toggle') {
    containerPos = nodePos + 1 + node.child(0).nodeSize;
    contentStart = containerPos + 1;
    contentEnd = contentStart + node.child(1).content.size;
  }
  const kind = inside ? 'inside' : relativeY < 0.5 ? 'before' : 'after';
  const pos = inside ? contentEnd : kind === 'before' ? nodePos : nodePos + node.nodeSize;
  const self = nodePos >= source.pos && nodePos < source.to;
  // Caller retains this only for one drag and an unchanged source snapshot.
  const valid = !self && (previous?.pos === pos && previous.reason !== 'self' ? previous.valid : Boolean(prepareCrepeBlockMove(view, source, pos)));
  return { kind, pos, containerPos: inside ? containerPos : view.state.doc.resolve(pos).depth
    ? view.state.doc.resolve(pos).before(view.state.doc.resolve(pos).depth) : -1,
    // Hit-test the title row, but show the actual boundary of the entire
    // promoted list item/toggle, including any visible descendants.
    rect: parentElement instanceof HTMLElement ? parentElement.getBoundingClientRect() : chosen.rect, valid, reason: valid ? undefined : self ? 'self' : 'schema' };
}
