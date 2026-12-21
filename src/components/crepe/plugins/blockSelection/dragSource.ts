import { Plugin, PluginKey } from '@milkdown/prose/state';
import { Decoration, DecorationSet, type EditorView } from '@milkdown/prose/view';
import type { BlockTarget } from '../../blockTarget';

const dragSource = new PluginKey<DecorationSet>('ds-drag-source');

// Direct opacity changes on contenteditable nodes are reverted by PM's DOM
// observer. Decorations survive a redraw and cannot leak into saved Markdown.
export const dragSourcePlugin = () => new Plugin<DecorationSet>({
  key: dragSource,
  state: {
    init: () => DecorationSet.empty,
    apply(tr, previous) {
      if (tr.docChanged) return DecorationSet.empty;
      return tr.getMeta(dragSource) ?? previous;
    },
  },
  props: {
    decorations: state => dragSource.getState(state) ?? null,
  },
});

export function setDragSource(view: EditorView, target: BlockTarget | null) {
  if (view.isDestroyed) return;
  const current = dragSource.getState(view.state);
  if (!current || (!target && current === DecorationSet.empty)) return;
  const decorations: Decoration[] = [];
  if (target) {
    if (view !== target.view || target.doc !== view.state.doc) return;
    let pos = target.pos;
    for (const node of target.nodes) {
      const end = pos + node.nodeSize;
      decorations.push(Decoration.node(pos, end, { class: 'ds-drag-source' }));
      pos = end;
    }
  }
  const next = target ? DecorationSet.create(view.state.doc, decorations) : DecorationSet.empty;
  view.dispatch(view.state.tr.setMeta(dragSource, next).setMeta('addToHistory', false));
}
