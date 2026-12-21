import type { EditorView } from '@milkdown/prose/view';
import { TextSelection, type EditorState } from '@milkdown/prose/state';

export interface SlashQuery {
  from: number;
  to: number;
  filter: string;
  turn: boolean;
  inList: boolean;
}

// The native + handle opens a slash menu in a new, empty paragraph without
// inserting '/'. Never infer a command from arbitrary existing paragraph text.
const addedParagraphs = new WeakMap<EditorView, number>();
export function markAddedParagraph(view: EditorView) {
  const { $from, empty } = view.state.selection;
  if (empty && $from.parent.type.name === 'paragraph' && !$from.parent.content.size) {
    addedParagraphs.set(view, $from.start());
  }
}
export function forgetAddedParagraph(view: EditorView) {
  addedParagraphs.delete(view);
}

/** Resolve a query at the current caret. Never delete prior text, atoms or soft breaks. */
export function readSlashQuery(state: EditorState, view?: EditorView): SlashQuery | null {
  const { selection } = state;
  if (!(selection instanceof TextSelection) || !selection.empty) return null;
  const { $from } = selection;
  const { parent, parentOffset } = $from;
  if (parent.type.name !== 'paragraph' && parent.type.name !== 'heading') return null;
  const added = view && parent.type.name === 'paragraph' && addedParagraphs.get(view) === $from.start();
  if (!parentOffset && !added) return null;

  // Bound work per keystroke even in a very long paragraph. A mid-line slash is
  // literal unless it is the explicit /turn command at the end of the block.
  const start = Math.max(0, parentOffset - 500);
  const before = parent.textBetween(start, parentOffset, undefined, '\ufffc');
  const slash = before.lastIndexOf('/');
  const bare = slash === -1;
  if (bare && (!added || start || parentOffset !== parent.content.size)) return null;
  const token = before.slice(slash + 1);
  if (/[\n\ufffc]/.test(token)) return null;
  const turn = /^turn(?:\s+(.*))?$/i.exec(token);
  const offset = bare ? 0 : start + slash;
  if (offset !== 0) {
    if (!turn || parentOffset !== parent.content.size || /(?:\w+:\/\/|www\.)\S*$/i.test(before.slice(0, slash))) return null;
  } else if (!turn && parentOffset !== parent.content.size) return null;
  let inList = false;
  for (let depth = $from.depth - 1; depth > 0; depth--) {
    if (['list_item', 'listItem'].includes($from.node(depth).type.name)) { inList = true; break; }
  }
  return {
    from: $from.start() + offset, to: $from.pos, turn: Boolean(turn), inList,
    filter: (turn ? turn[1] ?? '' : token).toLowerCase(),
  };
}
