import type { Node as ProseNode, ResolvedPos } from '@milkdown/prose/model';
import { Selection, TextSelection, type Transaction } from '@milkdown/prose/state';
import type { Mappable } from '@milkdown/prose/transform';
import { isListItem } from '../../blockKind';

function isTextEdge(node: ProseNode | null) {
  return node && (node.isTextblock || (isListItem(node) && node.childCount === 1 && node.firstChild?.isTextblock));
}

/**
 * An exact, directed sibling range. The endpoints are *outside* the blocks.
 * Searching for the nearest text on both sides of an image/divider, for
 * example, would silently select text in its neighbours. The original caret
 * travels with this transient selection, never in a module-global variable.
 */
export class BlockRangeSelection extends Selection {
  constructor($anchor: ResolvedPos, $head: ResolvedPos, readonly caret: number) {
    super($anchor, $head);
  }

  static create(doc: ProseNode, from: number, to: number, caret: number, backward = false) {
    const $from = doc.resolve(from);
    const $to = doc.resolve(to);
    return backward ? new BlockRangeSelection($to, $from, caret) : new BlockRangeSelection($from, $to, caret);
  }

  get backward() { return this.anchor > this.head; }

  get indices() {
    const first = this.$from.index();
    const last = this.$to.index() - 1;
    return this.backward ? { anchor: last, head: first } : { anchor: first, head: last };
  }

  eq(other: Selection) {
    return other instanceof BlockRangeSelection
      && this.head === other.head && this.anchor === other.anchor && this.caret === other.caret;
  }

  // Never let a stale structural selection silently migrate to a different
  // container after an edit. Undo and restored sessions resume at the caret.
  map(doc: ProseNode, mapping: Mappable) {
    return Selection.near(doc.resolve(mapping.map(this.caret)));
  }

  restore() { return Selection.near(this.$from.doc.resolve(this.caret)); }
  getBookmark() { return this.restore().getBookmark(); }
  toJSON() { return this.restore().toJSON(); }

  /** Switch to native replacement for ordinary typing, inside the selected
   * text only. An atom never borrows an endpoint from a neighbouring block. */
  asTextSelection(): TextSelection | null {
    // Typing over a parent edits its label without discarding folded notes
    // or nested tasks. Explicit Delete still acts on the whole selected tree.
    const node = this.$from.nodeAfter;
    if (node && this.to === this.from + node.nodeSize && node.firstChild?.isTextblock &&
        (isListItem(node) || node.type.name === 'toggle')) {
      const start = this.from + 2;
      return TextSelection.create(this.$from.doc, start, start + node.firstChild.content.size);
    }
    if (!isTextEdge(this.$from.nodeAfter) || !isTextEdge(this.$to.nodeBefore)) return null;
    const start = Selection.findFrom(this.$from, 1, true);
    const end = Selection.findFrom(this.$to, -1, true);
    if (!start || !end || start.from >= this.to || end.to <= this.from) return null;
    return TextSelection.create(this.$from.doc, start.from, end.to);
  }

  // Input from IME, accessibility or editor commands can bypass keydown.
  // Keep heading levels, task state and block identity on inline replacement.
  replaceWith(tr: Transaction, node: ProseNode) {
    const text = node.isInline && this.asTextSelection();
    if (text) text.replaceWith(tr, node);
    else super.replaceWith(tr, node);
  }
}
