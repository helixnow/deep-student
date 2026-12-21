import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Crepe } from '@milkdown/crepe';
import { editorViewCtx, parserCtx } from '@milkdown/kit/core';
import { TextSelection } from '@milkdown/prose/state';
import { undo } from '@milkdown/prose/history';
import { applyCrepePlugins } from '../plugins';
import { isNotionEditing, setEditingProfile, subscribeEditingProfile } from '../editingProfile';
import { setupMilkdownTimers } from './milkdownTimers';

setupMilkdownTimers();
beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});
afterEach(() => setEditingProfile('markdown'));

async function fixture(markdown = '') {
  const root = document.createElement('div');
  document.body.append(root);
  const crepe = new Crepe({ root, defaultValue: markdown });
  applyCrepePlugins(crepe);
  await crepe.create();
  const view = crepe.editor.ctx.get(editorViewCtx);
  const select = (from: number, to = from) =>
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
  const input = (str: string) => {
    for (const c of str) {
      const { from, to } = view.state.selection;
      const insert = () => view.state.tr.insertText(c, from, to);
      if (!view.someProp('handleTextInput', fn => fn(view, from, to, c, insert))) view.dispatch(insert());
    }
  };
  const key = (name: string, options?: KeyboardEventInit) =>
    view.someProp('handleKeyDown', fn => fn(view, new KeyboardEvent('keydown', { key: name, ...options })));
  const roundtrip = () => crepe.editor.ctx.get(parserCtx)(crepe.getMarkdown());
  const destroy = async () => {
    await crepe.destroy();
    root.remove();
    await vi.runOnlyPendingTimersAsync();
  };
  return { view, input, key, select, roundtrip, destroy };
}

describe('editing profile, real Milkdown input rules', () => {
  it('only notifies subscribers on changes', () => {
    setEditingProfile('markdown');
    const listener = vi.fn();
    const off = subscribeEditingProfile(listener);
    try {
      setEditingProfile('notion');
      setEditingProfile('notion');
      expect(listener).toHaveBeenCalledTimes(1);
      expect(isNotionEditing()).toBe(true);
    } finally { off(); }
  });

  it.each([['> ', 'toggle'], ['" ', 'blockquote'], ['[] ', 'bullet_list']])(
    'switches %s on an existing instance and round-trips content',
    async (prefix, kind) => {
      const f = await fixture();
      try {
        setEditingProfile('notion');
        f.input(prefix);
        expect(f.view.state.doc.firstChild?.type.name).toBe(kind);
        f.input('微分');
        const doc = f.roundtrip();
        expect(doc.firstChild?.type.name).toBe(kind);
        expect(doc.textContent).toBe('微分');
        if (prefix === '[] ') {
          expect(doc.firstChild?.firstChild?.attrs.checked).toBe(false);
          f.key('Enter', { ctrlKey: true });
          expect(f.view.state.doc.firstChild?.firstChild?.attrs.checked).toBe(true);
        }
      } finally { await f.destroy(); }
    },
  );

  it('keeps Markdown > as a quote, including after switching back', async () => {
    const f = await fixture();
    try {
      setEditingProfile('notion');
      setEditingProfile('markdown');
      f.input('> ');
      expect(f.view.state.doc.firstChild?.type.name).toBe('blockquote');
    } finally { await f.destroy(); }
  });

  it('indents the whole paragraph at its boundary and restores a backward selection', async () => {
    const f = await fixture('before\n\ntwo\n\nend');
    try {
      setEditingProfile('notion');
      f.select(12, 10);
      f.key('Tab');
      expect(f.view.state.doc.child(1).textContent).toBe('\u3000two');
      expect(f.roundtrip().child(1).textContent).toBe('\u3000two');
      expect(f.view.state.selection.anchor).toBe(13);
      f.key('Tab', { shiftKey: true });
      expect(f.view.state.doc.child(1).textContent).toBe('two');
      expect(f.view.state.selection.head).toBe(10);
    } finally { await f.destroy(); }
  });

  it('nests a list item, keeps siblings intact and undoes as one step', async () => {
    const f = await fixture('- A\n- B\n- C\n\nend');
    try {
      setEditingProfile('notion');
      const doc = f.view.state.doc;
      f.select(8);
      f.key('Tab');
      expect(f.view.state.doc.firstChild?.firstChild?.childCount).toBe(2);
      expect(f.roundtrip().textContent).toBe('ABCend');
      undo(f.view.state, f.view.dispatch);
      expect(f.view.state.doc.toString()).toBe(doc.toString());
      expect(f.roundtrip().firstChild?.childCount).toBe(3);
    } finally { await f.destroy(); }
  });
});
