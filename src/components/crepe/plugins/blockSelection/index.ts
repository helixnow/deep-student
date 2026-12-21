import { blockInputPlugin } from './input';
import { locatePlugin } from './locate';
import { installGutterSelection } from './gutter';
/** Keyboard block selection uses the same sibling targets as the handle menu. */
import { SchemaReady, inputRulesCtx, schemaCtx, prosePluginsCtx } from '@milkdown/kit/core';
import type { MilkdownPlugin } from '@milkdown/kit/ctx';
import { closeHistory } from '@milkdown/prose/history';
import { Fragment, type Node as ProseNode } from '@milkdown/prose/model';
import { NodeSelection, Plugin, PluginKey, Selection, TextSelection, type Transaction } from '@milkdown/prose/state';
import { Decoration, DecorationSet, type EditorView } from '@milkdown/prose/view';
import { deleteCrepeBlock } from '../../blockMenuCommands';
import { resolveBlockSelection } from '../../blockTarget';
import { isNotionEditing } from '../../editingProfile';
import { copyBlockWithFreshIdentity } from '../blockIdentity';
import { handleNotionKeyDown, installNotionRules } from '../notionEditing';
import { CREPE_BLOCK_GESTURE, CREPE_OPEN_BLOCK_MENU_EVENT } from './events';
import { BlockRangeSelection } from './range';
import { dragSourcePlugin } from './dragSource';

export type BlockSelectionState = { anchor: number; head: number } | null;
export const blockSelectionKey = new PluginKey<BlockSelectionState>('ds-block-selection');

function enter(view: EditorView): BlockRangeSelection | null {
  const { selection, doc } = view.state;
  // Let table cell selections, gap cursors and other specialised surfaces
  // retain their own keys. Never widen a cross-container text selection.
  if (!(selection instanceof TextSelection || selection instanceof NodeSelection)) return null;
  const target = resolveBlockSelection(view);
  if (!target) return null;
  const caret = selection instanceof NodeSelection ? selection.from : selection.head;
  return BlockRangeSelection.create(doc, target.pos, target.to, caret, selection.anchor > selection.head);
}

function dispatchSelection(view: EditorView, selection: Selection, tr: Transaction = view.state.tr) {
  view.dispatch(tr.setSelection(selection).scrollIntoView());
}

function expand(view: EditorView, sel: BlockRangeSelection) {
  const { doc } = view.state;
  const { $from } = sel;
  // First expand to the siblings in this list/column, then the entire document.
  // Never select structural wrappers such as one column or a toggle body.
  const allSiblings = sel.from === $from.start() && sel.to === $from.end();
  const from = allSiblings ? 0 : $from.start();
  const to = allSiblings ? doc.content.size : $from.end();
  if (from !== sel.from || to !== sel.to) {
    dispatchSelection(view, BlockRangeSelection.create(doc, from, to, sel.caret));
  }
}

function step(view: EditorView, sel: BlockRangeSelection, dir: -1 | 1, extend: boolean) {
  const { doc } = view.state;
  const { $head, $anchor } = sel;
  const { head, anchor } = sel.indices;
  const next = head + dir;
  if (next < 0 || next >= $head.parent.childCount) return;
  const current = $head.parent.child(head);
  const currentStart = sel.backward ? sel.head : sel.head - current.nodeSize;
  const nextSize = $head.parent.child(next).nodeSize;
  const start = dir < 0 ? currentStart - nextSize : currentStart + current.nodeSize;
  const end = start + nextSize;
  if (!extend || next === anchor) {
    // Shift+arrows retain the entry caret. A plain arrow transfers it to
    // the new block so Esc, duplicate and move cannot resume in its neighbour.
    let caret = sel.caret;
    if (!extend) {
      const first = Selection.findFrom(doc.resolve(start), 1, true);
      caret = start;
      if (first && first.from < end) {
        const previous = doc.resolve(sel.caret);
        const offset = previous.parent.inlineContent && previous.parentOffset === previous.parent.content.size
          ? first.$from.parent.content.size : previous.parentOffset;
        caret = Math.min(first.from + offset, first.$from.end());
      }
    }
    dispatchSelection(view, BlockRangeSelection.create(doc, start, end, caret));
    return;
  }
  // $anchor is on the far side when reversing direction from a single block.
  const anchorStart = sel.backward ? sel.anchor - $anchor.parent.child(anchor).nodeSize : sel.anchor;
  const anchorEnd = anchorStart + $anchor.parent.child(anchor).nodeSize;
  dispatchSelection(view, BlockRangeSelection.create(doc, Math.min(start, anchorStart),
    Math.max(end, anchorEnd), sel.caret, next < anchor));
}

/** Only replace the selected siblings and the one neighbour being crossed.
 * Replacing the whole parent would invalidate unrelated position bookmarks. */
function move(view: EditorView, sel: BlockRangeSelection, dir: -1 | 1) {
  const { doc } = view.state;
  const next = dir < 0 ? sel.$from.nodeBefore : sel.$to.nodeAfter;
  if (!next) return;
  const from = dir < 0 ? sel.from - next.nodeSize : sel.from;
  const to = dir < 0 ? sel.to : sel.to + next.nodeSize;
  const picked = doc.slice(sel.from, sel.to).content;
  const other = Fragment.from(next);
  const replacement = dir < 0 ? picked.append(other) : other.append(picked);
  if (!sel.$from.parent.canReplace(doc.resolve(from).index(), doc.resolve(to).index(), replacement)) return;
  const tr = closeHistory(view.state.tr).replaceWith(from, to, replacement);
  const offset = dir * next.nodeSize;
  const caret = sel.caret >= sel.from && sel.caret <= sel.to
    ? sel.caret + offset : tr.mapping.map(sel.caret);
  dispatchSelection(view, BlockRangeSelection.create(tr.doc, sel.from + offset, sel.to + offset,
    caret, sel.backward), tr.setMeta(CREPE_BLOCK_GESTURE, true));
}

/** The touch rail shares the same directed selection and local history
 * boundaries as Escape / Shift+Arrow / Mod+Shift+Arrow on desktop. */
export type TouchBlockAction = 'start' | 'previous' | 'next' | 'up' | 'down' | 'finish';

export function touchBlockState(view: EditorView) {
  if (view.isDestroyed || !view.editable || view.composing) return null;
  const sel = view.state.selection;
  if (!(sel instanceof BlockRangeSelection)) {
    if (!sel.empty && !(sel instanceof NodeSelection)) return null;
    return enter(view) ? { count: 0 } : null;
  }
  const { anchor, head } = sel.indices;
  return {
    count: Math.abs(head - anchor) + 1,
    previous: head > 0,
    next: head < sel.$head.parent.childCount - 1,
    up: Boolean(sel.$from.nodeBefore),
    down: Boolean(sel.$to.nodeAfter),
  };
}

export function touchBlockAction(view: EditorView, action: TouchBlockAction) {
  const state = touchBlockState(view);
  if (!state) return;
  const sel = view.state.selection;
  if (action === 'start') {
    if (sel instanceof BlockRangeSelection) return;
    const range = enter(view);
    if (!range) return;
    dispatchSelection(view, range);
  } else if (sel instanceof BlockRangeSelection) {
    if (action === 'finish') dispatchSelection(view, sel.restore());
    else if (action === 'previous' || action === 'next') step(view, sel, action === 'previous' ? -1 : 1, true);
    else move(view, sel, action === 'up' ? -1 : 1);
  }
  if (!view.isDestroyed && !view.hasFocus()) view.focus();
}

function duplicate(view: EditorView, sel: BlockRangeSelection) {
  const { doc } = view.state;
  const copies: ProseNode[] = [];
  const { parent, depth } = sel.$from;
  for (let i = sel.$from.index(); i < sel.$to.index(); i++) {
    copies.push(copyBlockWithFreshIdentity(parent.child(i), depth === 0));
  }
  const content = Fragment.fromArray(copies);
  const index = sel.$to.index();
  if (!parent.canReplace(index, index, content)) return;
  const tr = closeHistory(view.state.tr).insert(sel.to, content);
  const caret = sel.caret >= sel.from && sel.caret < sel.to ? sel.caret + content.size : sel.to + 1;
  dispatchSelection(view, BlockRangeSelection.create(tr.doc, sel.to, sel.to + content.size,
    caret, sel.backward), tr.setMeta(CREPE_BLOCK_GESTURE, true));
}

function menuOwnsKeys(view: EditorView): boolean {
  const root = view.dom.closest('.milkdown') ?? view.dom.ownerDocument;
  if (root.querySelector('.milkdown-slash-menu[data-show="true"], .milkdown-link-edit[data-show="true"]')) return true;
  const overlays = view.dom.ownerDocument.querySelectorAll<HTMLElement>(
    '.crepe-block-menu, [role="dialog"][data-state="open"], .crepe-wikilink-suggest, .crepe-mention-suggest, .crepe-wikilink-candidates, .crepe-wikilink-create-confirm',
  );
  return Array.from(overlays).some(node => !node.hidden && node.style.display !== 'none');
}

/**
 * A click or End can move the browser caret before selectionchange reaches
 * ProseMirror. If Enter/Esc arrives in that frame, it must target the text the
 * user sees. Only read a real, collapsed text caret in this editable root.
 * Never reinterpret block ranges, user text selections, or embedded editors.
 */
export function reconcileTextCaret(view: EditorView) {
  const { selection, doc } = view.state;
  if (!selection.empty || !(selection instanceof TextSelection) || !view.hasFocus()) return;
  const dom = view.dom.ownerDocument.getSelection();
  const node = dom?.focusNode;
  if (!dom?.isCollapsed || !node || node.nodeType !== Node.TEXT_NODE ||
      node.parentElement?.closest('[contenteditable]') !== view.dom) return;
  const pos = view.posAtDOM(node, dom.focusOffset, 1);
  if (pos < 1 || pos === selection.head || pos >= doc.content.size) return;
  const target = doc.resolve(pos);
  if (!target.parent.inlineContent || target.parent.type.spec.code) return;
  view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, pos)).setMeta('addToHistory', false));
}

function keyDown(view: EditorView, event: KeyboardEvent) {
  if (!view.editable || view.dom.inert || view.composing || event.isComposing || event.keyCode === 229
    || event.defaultPrevented || event.altKey) return false;
  const mod = event.metaKey || event.ctrlKey;
  const key = event.key.toLowerCase();
  if (event.isTrusted && (key === 'enter' || key === 'escape' || key === 'tab' ||
      (mod && (key === 'a' || key === '/')))) reconcileTextCaret(view);
  const { selection } = view.state;
  const sel = selection instanceof BlockRangeSelection ? selection : null;
  if (mod && !event.shiftKey && (key === '/' || event.code === 'Slash')) {
    // A host which does not expose a block menu leaves the shortcut untouched.
    return !view.dom.dispatchEvent(new CustomEvent(CREPE_OPEN_BLOCK_MENU_EVENT, { bubbles: true, cancelable: true }));
  }
  if (!mod && !event.shiftKey && key === 'escape') {
    const shell = view.dom.closest('.notes-crepe-shell');
    if (shell?.getAttribute('data-focus-mode') === 'true' || shell?.querySelector('.notes-ai-diff-inline') || menuOwnsKeys(view)) return false;
    const next = sel ? sel.restore() : enter(view);
    if (!next) return false;
    dispatchSelection(view, next);
    return true;
  }
  if (mod && !event.shiftKey && key === 'a' && isNotionEditing()) {
    if (sel) expand(view, sel);
    else {
      if (selection instanceof TextSelection && selection.$from.sameParent(selection.$to)) {
        const { $from, from, to } = selection;
        const structural = resolveBlockSelection(view);
        // A parent item or a toggle title may have invisible descendants.
        // First Mod-A is confined to the editable line, even when it is empty.
        if (structural &&
          !structural.nodes[0].isTextblock &&
          (structural.nodes[0].childCount > 1 || structural.type === 'toggle')) {
          if (!$from.parent.content.size) return true;
          if (from !== $from.start() || to !== $from.end()) {
            dispatchSelection(view, TextSelection.create(view.state.doc, $from.start(), $from.end()));
            return true;
          }
        }
      }
      const next = enter(view);
      if (!next) return false;
      dispatchSelection(view, next);
    }
    return true;
  }
  if (!sel) {
    if (event.key !== 'Tab' && !(mod && event.key === 'Enter')) return false;
    return !menuOwnsKeys(view) && handleNotionKeyDown(view, event);
  }
  if (mod && !event.shiftKey && key === 'd') {
    duplicate(view, sel);
    return true;
  }
  if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    const dir = event.key === 'ArrowUp' ? -1 : 1;
    if (mod && event.shiftKey) move(view, sel, dir);
    else if (!mod) step(view, sel, dir, event.shiftKey);
    else return false;
    return true;
  }
  if (!mod && event.key.length === 1) {
    const text = sel.asTextSelection();
    if (text) dispatchSelection(view, text);
    return false;
  }
  if (mod || event.shiftKey) return false;
  if (key === 'enter' || key === 'arrowright') {
    const last = sel.$to.nodeBefore;
    if (last?.type.name === 'toggle' && last.firstChild?.type.name === 'toggleTitle') {
      const end = sel.to - last.nodeSize + last.firstChild.nodeSize;
      dispatchSelection(view, TextSelection.create(view.state.doc, end));
      return true;
    }
  }
  if (key === 'arrowleft' || key === 'arrowright') {
    const left = key === 'arrowleft';
    dispatchSelection(view, Selection.near(left ? sel.$from : sel.$to, left ? 1 : -1));
    return true;
  }
  if (key === 'enter') {
    const caret = Selection.findFrom(sel.$to, -1, true);
    dispatchSelection(view, caret && caret.from > sel.from ? caret : Selection.near(sel.$to));
    return true;
  }
  if (key === 'backspace' || key === 'delete') {
    const target = resolveBlockSelection(view);
    if (target && target.pos === sel.from && target.to === sel.to) deleteCrepeBlock(view, target);
    // Even an invalid target must never fall through to a wider native deletion.
    return true;
  }
  return false;
}

export const blockSelectionProsePlugin = () => new Plugin<BlockSelectionState>({
  key: blockSelectionKey,
  view: installGutterSelection,
  state: {
    init: () => null,
    apply(tr, value) {
      if (!tr.docChanged && !tr.selectionSet) return value;
      return tr.selection instanceof BlockRangeSelection ? tr.selection.indices : null;
    },
  },
  // Mark an undo boundary after a successful gesture, inside the same
  // dispatch. Rejected writes never generate a follow-up transaction.
  appendTransaction(transactions, _previous, state) {
    return transactions.some(tr => tr.docChanged && tr.getMeta(CREPE_BLOCK_GESTURE))
      ? closeHistory(state.tr) : null;
  },
  filterTransaction(tr, state) {
    // Milkdown's list NodeView schedules a selection-only RAF on mount. It
    // projects the block boundaries back into TextSelection.between, stealing
    // the next repeat key. Reject only that exact echo, never edits, scrolling
    // keyboard commands, pointer selection, IME or history transactions.
    const sel = state.selection;
    if (!(sel instanceof BlockRangeSelection) || tr.docChanged || !tr.selectionSet || tr.scrolledIntoView
      || !tr.isGeneric || !(tr.selection instanceof TextSelection)) return true;
    return !tr.selection.eq(TextSelection.between(sel.$anchor, sel.$head));
  },
  props: {
    attributes(state): Record<string, string> {
      return blockSelectionKey.getState(state)
        ? { 'data-block-selected': 'true', class: 'ds-block-selecting' } : {};
    },
    decorations(state) {
      const sel = state.selection;
      if (!(sel instanceof BlockRangeSelection)) return null;
      const decorations: Decoration[] = [];
      let pos = sel.from;
      for (let i = sel.$from.index(); i < sel.$to.index(); i++) {
        const end = pos + sel.$from.parent.child(i).nodeSize;
        decorations.push(Decoration.node(pos, end, { class: 'ds-block-selected' }));
        pos = end;
      }
      return DecorationSet.create(state.doc, decorations);
    },
    handleKeyDown: keyDown,
    handleDOMEvents: {
      mousedown(view) {
        const sel = view.state.selection;
        if (sel instanceof BlockRangeSelection) {
          view.dispatch(view.state.tr.setSelection(sel.restore()).setMeta('pointer', true));
        }
        return false;
      },
    },
  },
});

// Milkdown's default Mod-A and Backspace/Delete keymaps would otherwise run
// before the block shortcuts. Pass unrelated keys through without dispatch.
export const blockSelectionPlugin = (): MilkdownPlugin => ctx => async () => {
  await ctx.wait(SchemaReady);
  installNotionRules(ctx.get(inputRulesCtx), ctx.get(schemaCtx));
  const plugin = blockSelectionProsePlugin();
  const input = blockInputPlugin();
  const drag = dragSourcePlugin();
  const locate = locatePlugin();
  ctx.update(prosePluginsCtx, plugins => [plugin, input, drag, locate, ...plugins]);
  return () => { ctx.update(prosePluginsCtx, plugins => plugins.filter(entry => entry !== plugin && entry !== input && entry !== drag && entry !== locate)); };
};
