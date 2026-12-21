import { Plugin, PluginKey } from '@milkdown/prose/state';
import { Decoration, DecorationSet, type EditorView } from '@milkdown/prose/view';

// A class mutation inside contenteditable can cause the DOM observer to
// reparse an entire paragraph. Map a view-only highlight through edits instead.
const key = new PluginKey<DecorationSet>('ds-locate-block');
const timers = new WeakMap<EditorView, number>();

function clearTimer(view: EditorView) {
  const timer = timers.get(view);
  if (timer !== undefined) window.clearTimeout(timer);
  timers.delete(view);
}

export const locatePlugin = () => new Plugin<DecorationSet>({
  key,
  state: {
    init: () => DecorationSet.empty,
    apply(tr, before) {
      return tr.getMeta(key) ?? (tr.docChanged ? before.map(tr.mapping, tr.doc) : before);
    },
  },
  props: { decorations: state => key.getState(state) ?? null },
  view: view => ({ destroy: () => clearTimer(view) }),
});

export function flashNoteBlock(view: EditorView, pos: number) {
  if (view.isDestroyed || !key.getState(view.state) || pos < 0 || pos >= view.state.doc.content.size) return;
  const { doc } = view.state;
  const node = doc.nodeAt(pos);
  if (!node?.isBlock) return;
  clearTimer(view);
  const set = (value: DecorationSet) => view.dispatch(view.state.tr.setMeta(key, value).setMeta('addToHistory', false));
  const decoration = Decoration.node(pos, pos + node.nodeSize, { class: 'crepe-heading-locate-flash' });
  set(DecorationSet.create(doc, [decoration]));
  // Restart an existing pulse without a forced synchronous layout.
  const element = view.nodeDOM(pos);
  if (element instanceof HTMLElement) {
    element.getAnimations?.().forEach(animation => {
      if ('animationName' in animation && animation.animationName === 'crepe-heading-locate-fade') animation.currentTime = 0;
    });
  }
  timers.set(view, window.setTimeout(() => {
    timers.delete(view);
    if (!view.isDestroyed && key.getState(view.state)) set(DecorationSet.empty);
  }, 1300));
}
