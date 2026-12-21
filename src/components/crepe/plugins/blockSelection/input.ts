import { closeHistory } from '@milkdown/prose/history';
import { Plugin, PluginKey } from '@milkdown/prose/state';
import { Decoration, DecorationSet, type EditorView } from '@milkdown/prose/view';
import { BlockRangeSelection } from './range';
import { CREPE_BLOCK_GESTURE } from './events';

const key = new PluginKey<HTMLElement | null>('ds-block-preedit');

function commit(view: EditorView, text: string) {
  if (!view.editable || !(view.state.selection instanceof BlockRangeSelection)) return;
  const tr = closeHistory(view.state.tr).insertText(text);
  view.dispatch(tr.setMeta(key, null).setMeta(CREPE_BLOCK_GESTURE, true).scrollIntoView());
}

/** Native ranges over whole blocks include structural boundaries. Browsers
 * can join the following paragraph or a hidden child into a composition.
 * Let the IME own a temporary widget instead. Only the committed string
 * reaches the document, so cancellation needs no inverse document write. */
export const blockInputPlugin = () => new Plugin<HTMLElement | null>({
  key,
  state: {
    init: () => null,
    apply(tr, active) {
      const next = tr.getMeta(key);
      if (next !== undefined) return next;
      return tr.docChanged || tr.selectionSet ? null : active;
    },
  },
  props: {
    decorations(state) {
      const node = key.getState(state);
      if (!node) return null;
      const sel = state.selection;
      // The toggle button is not editable. Chromium can skip the preedit
      // span when immediately followed by it, so anchor inside the label.
      const at = sel instanceof BlockRangeSelection && sel.$from.nodeAfter?.type.name === 'toggle'
        ? sel.from + 2 : sel.from;
      return DecorationSet.create(state.doc, [Decoration.widget(at, node,
        { raw: true, ignoreSelection: true, side: -1 })]);
    },
    handleDOMEvents: {
      beforeinput(view, event) {
        if (!view.editable || !(view.state.selection instanceof BlockRangeSelection) ||
          event.defaultPrevented || event.isComposing || key.getState(view.state)) return false;
        if (!event.cancelable || !['insertText', 'insertReplacementText'].includes(event.inputType)) return false;
        event.preventDefault();
        if (event.data) commit(view, event.data);
        return true;
      },
      compositionstart(view, event) {
        if (!view.editable || !(view.state.selection instanceof BlockRangeSelection) ||
            event.target !== view.dom || event.defaultPrevented) return false;
        const node = view.dom.ownerDocument.createElement('span');
        node.className = 'ds-block-preedit';
        node.textContent = '\u200b';
        view.dispatch(view.state.tr.setMeta(key, node).setMeta('addToHistory', false));
        if (!node.isConnected) return false;
        view.dom.ownerDocument.getSelection()?.collapse(node.firstChild, 1);
        return true;
      },
      compositionupdate(view) { return !!key.getState(view.state); },
      compositionend(view, event) {
        if (!key.getState(view.state)) return false;
        if (event.data && view.editable) commit(view, event.data);
        else view.dispatch(view.state.tr.setMeta(key, null).setMeta('addToHistory', false));
        return true;
      },
      blur(view) {
        if (key.getState(view.state)) view.dispatch(view.state.tr.setMeta(key, null).setMeta('addToHistory', false));
        return false;
      },
    },
  },
});
