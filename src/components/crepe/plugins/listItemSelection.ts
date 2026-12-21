import { listItemBlockConfig } from '@milkdown/kit/component/list-item-block';
import { nodeViewCtx } from '@milkdown/kit/core';
import type { Ctx } from '@milkdown/kit/ctx';
import type { EditorView, NodeViewConstructor } from '@milkdown/prose/view';

/**
 * List items render labels and edit checkboxes. Selection belongs to the editor.
 * Milkdown 7.22.1's list renderer also dispatches the selection it saw at mount
 * on the next frame, even after a jump, typing or selection in a different block.
 * Give just that renderer a view with document edit access. Other NodeViews,
 * commands and the editor itself keep their normal dispatch.
 */
export function configureListItemSelection(ctx: Ctx): void {
  // The exported renderer is shared across concurrently starting editors.
  // Read the registration for this editor from its own Milkdown context.
  if (!ctx.isInjected(nodeViewCtx) || !ctx.isInjected(listItemBlockConfig.key)) return;
  ctx.update(nodeViewCtx, (views) => views.map(([name, render]): [string, NodeViewConstructor] => {
    if (name !== 'list_item') return [name, render];
    const create: NodeViewConstructor = (node, view, ...args) => {
      const itemView: EditorView = Object.create(view);
      itemView.focus = () => view.focus();
      itemView.dispatch = (tr) => {
        if (!tr.selectionSet || tr.docChanged) view.dispatch(tr);
      };
      return render(node, itemView, ...args);
    };
    return [name, create];
  }));
}
