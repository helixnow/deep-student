import { InputRule } from '@milkdown/prose/inputrules';
import type { Node as ProseNode, Schema } from '@milkdown/prose/model';
import { TextSelection, type EditorState } from '@milkdown/prose/state';
import { liftListItem, sinkListItem } from '@milkdown/prose/schema-list';
import type { EditorView } from '@milkdown/prose/view';
import { isNotionEditing } from '../editingProfile';
import { BLOCK_ID_ATTR } from './blockIdentity/markdown';
import { createToggleNode } from './toggle/schema';

const installed = new WeakSet<InputRule[]>();
const literalIndent = '\u3000';
const tableCells = new Set(['table_cell', 'table_header']);

function validContext(state: EditorState) {
  const { $from, empty } = state.selection;
  if (!empty || !isNotionEditing() || $from.parent.type.name !== 'paragraph') return false;
  for (let depth = $from.depth - 1; depth > 0; depth--) {
    if (tableCells.has($from.node(depth).type.name)) return false;
  }
  return true;
}

/** Precede CommonMark's "> " rule. Keep using ProseMirror input rules for IME and undo. */
export function installNotionRules(rules: InputRule[], schema: Schema) {
  if (installed.has(rules)) return;
  const { bullet_list: list, list_item: item, blockquote, toggle } = schema.nodes;
  const prefixRules: InputRule[] = [];
  if (blockquote) {
    prefixRules.push(new InputRule(/^" $/, (state, _match, start, end) => {
      if (!validContext(state)) return null;
      const $pos = state.doc.resolve(start);
      if (!$pos.node(-1).canReplaceWith($pos.index(-1), $pos.index(-1) + 1, blockquote)) return null;
      const tr = state.tr.delete(start, end);
      const content = tr.doc.resolve(start).parent;
      const quote = blockquote.createChecked({ [BLOCK_ID_ATTR]: content.attrs[BLOCK_ID_ATTR] },
        content.type.create(null, content.content));
      const from = $pos.before();
      tr.replaceWith(from, from + content.nodeSize, quote);
      return tr.setSelection(TextSelection.create(tr.doc, from + 2));
    }));
  }
  if (toggle) {
    prefixRules.push(new InputRule(/^> $/, (state, _match, start, end) => {
      if (!validContext(state)) return null;
      const $pos = state.doc.resolve(start);
      const paragraph = $pos.parent;
      // A toggle title is plain text. Never coerce an existing rich suffix to text.
      if (end !== $pos.end() || !$pos.node(-1).canReplaceWith($pos.index(-1), $pos.index(-1) + 1, toggle)) return null;
      const node = createToggleNode(schema, '', undefined, { [BLOCK_ID_ATTR]: paragraph.attrs[BLOCK_ID_ATTR] });
      const tr = state.tr.replaceWith($pos.before(), $pos.after(), node);
      return tr.setSelection(TextSelection.create(tr.doc, $pos.before() + 2));
    }));
  }
  if (list && item && 'checked' in (item.spec.attrs ?? {})) {
    prefixRules.push(new InputRule(/^\[\] $/, (state, _match, start, end) => {
      if (!validContext(state)) return null;
      const $pos = state.doc.resolve(start);
      const tr = state.tr.delete(start, end);
      const parent = $pos.node(-1);
      if (parent.type === item && $pos.index(-1) === 0) {
        if (parent.attrs.checked != null) return null;
        return tr.setNodeMarkup($pos.before(-1), undefined, { ...parent.attrs, checked: false });
      }
      if (!parent.canReplaceWith($pos.index(-1), $pos.index(-1) + 1, list)) return null;
      const content = tr.doc.resolve(start).parent;
      const row = item.createChecked({ checked: false }, content.type.create(null, content.content));
      const next = list.createChecked({ [BLOCK_ID_ATTR]: content.attrs[BLOCK_ID_ATTR] }, row);
      const from = $pos.before();
      tr.replaceWith(from, from + content.nodeSize, next);
      return tr.setSelection(TextSelection.create(tr.doc, from + 3));
    }));
  }
  rules.unshift(...prefixRules);
  installed.add(rules);
}

// Ordinary Markdown paragraphs do not have a child list. Keep their indentation
// at the line boundary and portable, while real lists use structural nesting.
function paragraphIndent(state: EditorState, lift: boolean) {
  const { $from, $to, from, to } = state.selection;
  if (!$from.sameParent($to) || $from.parent.type.name !== 'paragraph') return null;
  const start = $from.start();
  const tr = state.tr;
  if (lift) {
    if (!$from.parent.textContent.startsWith(literalIndent)) return null;
    tr.delete(start, start + literalIndent.length);
  } else {
    tr.insert(start, state.schema.text(literalIndent));
  }
  const forward = state.selection.anchor === from;
  const a = tr.mapping.map(from);
  const b = tr.mapping.map(to);
  return tr.setSelection(TextSelection.create(tr.doc, forward ? a : b, forward ? b : a));
}

function ancestor(state: EditorState, name: string): { node: ProseNode; pos: number } | null {
  const { $from, $to } = state.selection;
  for (let d = $from.sharedDepth($to.pos); d > 0; d--) {
    if ($from.node(d).type.name === name) return { node: $from.node(d), pos: $from.before(d) };
  }
  return null;
}

export function handleNotionKeyDown(view: EditorView, event: KeyboardEvent): boolean {
  if (!isNotionEditing() || !view.editable || event.defaultPrevented || event.isComposing ||
      event.keyCode === 229 || view.composing || event.altKey) return false;
  const { state } = view;
  const { $from, $to } = state.selection;
  if (!(state.selection instanceof TextSelection) || $from.parent.type.spec.code ||
      !$from.sameParent($to)) return false;
  for (let d = $from.depth; d > 0; d--) {
    if (tableCells.has($from.node(d).type.name)) return false;
  }
  const mod = event.ctrlKey || event.metaKey;
  if (event.key === 'Enter' && mod && !event.shiftKey) {
    const task = ancestor(state, 'list_item');
    if (task?.node.attrs.checked == null) return false;
    view.dispatch(state.tr.setNodeMarkup(task.pos, undefined, {
      ...task.node.attrs, checked: !task.node.attrs.checked,
    }).scrollIntoView());
    return true;
  }
  if (event.key !== 'Tab' || mod) return false;
  const row = ancestor(state, 'list_item');
  if (row) {
    const move = event.shiftKey ? liftListItem : sinkListItem;
    move(row.node.type)(state, view.dispatch, view);
    return true; // Do not insert whitespace if the first row cannot sink.
  }
  const tr = paragraphIndent(state, event.shiftKey);
  if (!tr) return false;
  view.dispatch(tr.scrollIntoView());
  return true;
}
