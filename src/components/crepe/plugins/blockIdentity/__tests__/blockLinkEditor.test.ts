import { Crepe } from '@milkdown/crepe';
import { editorViewCtx } from '@milkdown/kit/core';
import { linkTooltipAPI } from '@milkdown/kit/component/link-tooltip';
import { TextSelection } from '@milkdown/prose/state';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { setupMilkdownTimers } from '../../../__tests__/milkdownTimers';
import { bindBlockLinkTooltip, blockIdentityPlugin, BLOCK_LINK_OPEN_EVENT, buildBlockLink } from '../index';
import { internalLinkSchema } from '../../internalLinkSchemes';
import { isSinglePasteUrl, pasteLinkPlugin } from '../../pasteLink';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { parseNoteLinks } from '@/shared/notes/wikilinkParser';

setupMilkdownTimers();
beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

const target = { noteId: 'note_example', blockId: 'blk_1-2' };
const href = buildBlockLink(target);

async function openEditor(defaultValue: string) {
  const root = document.createElement('div');
  document.body.append(root);
  const crepe = new Crepe({ root, defaultValue, features: {
    [Crepe.Feature.CodeMirror]: false, [Crepe.Feature.Latex]: false,
    [Crepe.Feature.Toolbar]: false, [Crepe.Feature.LinkTooltip]: true,
    [Crepe.Feature.ImageBlock]: false, [Crepe.Feature.BlockEdit]: false,
    [Crepe.Feature.Placeholder]: false,
  } });
  crepe.editor.use(internalLinkSchema).use(blockIdentityPlugin()).use(pasteLinkPlugin());
  await crepe.create();
  const view = crepe.editor.ctx.get(editorViewCtx);
  const unbind = bindBlockLinkTooltip(root, view);
  return { crepe, root, view, close: async () => { unbind(); await crepe.destroy(); root.remove(); } };
}

describe('note block links in Crepe', () => {
  it('pastes a clickable label, serializes it, and opens the same block in read mode after reload', async () => {
    const listener = vi.fn();
    const first = await openEditor('');
    let saved: string;
    const unlisten = registerEventEntries([{ target: 'window', type: BLOCK_LINK_OPEN_EVENT, listener }]);
    try {
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: { files: [], types: ['text/plain'],
        getData: (type: string) => type === 'text/plain' ? href : '' } });
      first.view.dom.dispatchEvent(event);
      const link = first.view.dom.querySelector('a');
      expect(link?.getAttribute('href')).toBe(href);
      expect(link?.textContent).toBeTruthy();
      expect(link?.textContent).not.toContain('ds-block:');
      link!.click();
      expect(listener).toHaveBeenCalledWith(expect.objectContaining({ detail: target }));
      saved = first.crepe.getMarkdown();
      expect(parseNoteLinks(saved)).toMatchObject([{ target: target.noteId, heading: '^' + target.blockId }]);
    } finally { unlisten(); await first.close(); }
    const second = await openEditor(saved);
    const unlistenAfterReload = registerEventEntries([{ target: 'window', type: BLOCK_LINK_OPEN_EVENT, listener }]);
    try {
      second.crepe.setReadonly(true);
      second.view.dom.querySelector('a')!.click();
      expect(listener).toHaveBeenCalledTimes(2);
      expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ detail: target }));
    } finally { unlistenAfterReload(); await second.close(); }
  });

  it.each(['Enter', 'button'])('preserves selected text when confirming with %s in the link tooltip', async (action) => {
    const env = await openEditor('段落证据');
    try {
      const { view, crepe, root } = env;
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 3, 5)));
      crepe.editor.ctx.get(linkTooltipAPI.key).addLink(3, 5);
      const input = root.querySelector<HTMLInputElement>('.milkdown-link-edit input')!;
      input.value = href;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
      if (action === 'Enter') input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      else root.querySelector<HTMLElement>('.milkdown-link-edit .confirm')!.click();
      expect(crepe.getMarkdown().trim()).toBe(`段落[证据](${href})`);
    } finally { await env.close(); }
  });

  it('ignores escaped, image, code and malformed destinations', () => {
    const invalid = ['ds-block://note/../../other#x', 'ds-block://note/%2e%2e%2fx#x',
      'ds-block://note/x%00#x', 'ds-block://note/%#x', 'ds-block://other/x#x',
      'ds-block://note/x#-bad', 'ds-block://note/x#x?open=file', 'javascript:alert(1)'];
    for (const url of invalid) expect(isSinglePasteUrl(url)).toBeNull();
    const link = `[src](${href})`;
    const markdown = ['!' + link, '\\' + link, '`' + link + '`', '```', link, '```',
      ...invalid.map(url => `[text](${url})`)].join('\n');
    expect(parseNoteLinks(markdown)).toEqual([]);
  });
});
