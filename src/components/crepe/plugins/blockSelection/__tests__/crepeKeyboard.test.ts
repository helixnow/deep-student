import { Crepe } from '@milkdown/crepe';
import { editorViewCtx } from '@milkdown/kit/core';
import { undo, undoDepth, redo } from '@milkdown/prose/history';
import { AllSelection, NodeSelection, TextSelection } from '@milkdown/prose/state';
import type { EditorView } from '@milkdown/prose/view';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { applyCrepePlugins } from '../../index';
import { setupMilkdownTimers } from '../../../__tests__/milkdownTimers';
import { resolveBlockSelection } from '../../../blockTarget';
import { setEditingProfile } from '../../../editingProfile';
import { CREPE_OPEN_BLOCK_MENU_EVENT } from '../events';
import { blockSelectionKey, reconcileTextCaret } from '../index';

setupMilkdownTimers();
beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

const list = 'before\n\n- one\n- two\n- three\n\nend';
const columns = [
  ':::ds-columns{version=1 layout=equal}', ':::column', 'Left **bold**', ':::end-column',
  ':::column', 'Right', ':::end-column', ':::end-ds-columns', 'end',
].join('\n\n');
const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
const mod = { ctrlKey: true };
const shift = { shiftKey: true };
const move = { ...mod, ...shift };
const editors: Array<{ root: HTMLElement; crepe: Crepe }> = [];

afterEach(async () => {
  setEditingProfile('markdown');
  for (const { root, crepe } of editors.splice(0)) {
    await crepe.destroy();
    root.remove();
  }
  await vi.runOnlyPendingTimersAsync();
});

function pos(view: EditorView, word: string) {
  let result = -1;
  view.state.doc.descendants((node, at) => {
    if (node.isText && node.text === word) result = at;
  });
  if (result === -1) throw new Error('Missing text: ' + word);
  return result;
}

async function mount(markdown: string, word: string, canWrite = true) {
  const root = document.createElement('div');
  document.body.append(root);
  const crepe = new Crepe({ root, defaultValue: markdown });
  applyCrepePlugins(crepe, { automd: true, columns: { canWrite: () => canWrite } });
  await crepe.create();
  editors.push({ root, crepe });
  const view = crepe.editor.ctx.get(editorViewCtx);
  // Let earlier list NodeViews finish their initial caret restoration first.
  await nextFrame();
  const initial = pos(view, word) + 1;
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, initial)));
  const press = (key: string, options: KeyboardEventInit = {}) =>
    !!view.someProp('handleKeyDown', handler => handler(view, new KeyboardEvent('keydown', { key, ...options })));
  const words = () => view.state.doc.textBetween(0, view.state.doc.content.size, '|');
  const selected = () => view.state.doc.textBetween(view.state.selection.from, view.state.selection.to, '|');
  return { view, press, initial, selected, words, crepe };
}

describe('block shortcuts in the assembled editor', () => {
  it('uses the clicked caret if Escape precedes selectionchange, without overwriting a range', async () => {
    const { view, press, selected } = await mount('first\n\nnext', 'first');
    view.focus();
    const text = view.dom.querySelectorAll('p')[1].firstChild!;
    document.getSelection()!.collapse(text, 2);
    reconcileTextCaret(view);
    expect(view.state.selection.head).toBe(pos(view, 'next') + 2);
    press('Escape');
    expect(selected()).toBe('next');
    document.getSelection()!.collapse(view.dom.querySelector('p')!.firstChild!, 1);
    reconcileTextCaret(view);
    expect(selected()).toBe('next');
  });

  it.each([
    'before\n\n- Parent\n  - Child\n- other\n\nafter',
    'before\n\n> [!toggle] Parent\n>\n> Child\n\nafter',
  ])('keeps the descendants intact on first select-all and replacement in %s', async markdown => {
    setEditingProfile('notion');
    const { view, press, selected, words } = await mount(markdown, 'Parent');
    press('a', mod);
    expect(view.state.selection).toBeInstanceOf(TextSelection);
    expect(selected()).toBe('Parent');
    view.dispatch(view.state.tr.insertText('Renamed'));
    expect(words()).toContain('Renamed|Child');
    expect(words()).toContain('after');
  });

  it.each(['Enter', 'ArrowRight'])('lands on the visible label after %s from a folded range', async key => {
    const { view, press, words } = await mount('before\n\n> [!toggle]- Parent\n> Child\n\nafter', 'before');
    press('Escape');
    press('ArrowDown', shift);
    expect(press(key)).toBe(true);
    const pos = view.state.selection.$head;
    expect(pos.parent.type.name).toBe('toggleTitle');
    expect(pos.parentOffset).toBe(pos.parent.content.size);
    view.dispatch(view.state.tr.insertText('新'));
    expect(words()).toBe('before|Parent新|Child|after');
  });

  it.each([
    'before\n\n- Parent\n  - Child\n- other\n\nafter',
    'before\n\n> [!toggle]- Parent\n> Child\n\nafter',
  ])('bounds text insertion without keydown to a parent label in %s', async markdown => {
    const { view, press, words } = await mount(markdown, 'Parent');
    const base = view.state.doc;
    press('Escape');
    const input = new InputEvent('beforeinput', {
      inputType: 'insertText', data: '摘录', cancelable: true, bubbles: true,
    });
    view.dom.dispatchEvent(input);
    expect(input.defaultPrevented).toBe(true);
    expect(words()).toContain('before|摘录|Child');
    expect(words().endsWith('after')).toBe(true);
    expect(undo(view.state, view.dispatch)).toBe(true);
    expect(view.state.doc.eq(base)).toBe(true);
  });

  it('keeps cancelled preedit out of notes and history and commits once', async () => {
    const { view, press, words } = await mount('Alpha\n\nBravo\n\nCharlie\n\nDelta', 'Bravo');
    press('Escape');
    press('ArrowDown', shift);
    const commands = (type: string, data: string) => {
      view.dom.dispatchEvent(new CompositionEvent(type, { bubbles: true, data }));
    };
    commands('compositionstart', '');
    commands('compositionupdate', 'zhong');
    expect(view.dom.querySelector('.ds-block-preedit')).not.toBeNull();
    commands('compositionend', '');
    expect(words()).toBe('Alpha|Bravo|Charlie|Delta');
    expect(undoDepth(view.state)).toBe(0);
    commands('compositionstart', '');
    commands('compositionend', '中');
    expect(view.dom.querySelector('.ds-block-preedit')).toBeNull();
    expect(words()).toBe('Alpha|中|Delta');
    expect(undo(view.state, view.dispatch)).toBe(true);
    expect(words()).toBe('Alpha|Bravo|Charlie|Delta');
  });

  it('transfers the caret on a plain arrow and isolates the next edit from move undo', async () => {
    const { view, press, words } = await mount('Alpha\n\nBravo\n\nCharlie\n\nDelta', 'Bravo');
    press('Escape');
    press('ArrowDown');
    press('ArrowDown', move);
    press('Escape');
    view.dispatch(view.state.tr.insertText('X'));
    expect(words()).toBe('Alpha|Bravo|Delta|CXharlie');
    undo(view.state, view.dispatch);
    expect(words()).toBe('Alpha|Bravo|Delta|Charlie');
    undo(view.state, view.dispatch);
    expect(words()).toBe('Alpha|Bravo|Charlie|Delta');
  });

  it('restores the exact caret after Esc twice, even after extending the range', async () => {
    const { view, press, initial, selected, words } = await mount(list, 'two');
    expect(press('Escape')).toBe(true);
    expect(selected()).toBe('two');
    expect(view.dom.querySelectorAll('.milkdown-list-item-block.ds-block-selected')).toHaveLength(1);
    expect(press('ArrowUp', shift)).toBe(true);
    expect(selected()).toBe('one|two');
    expect(press('Escape')).toBe(true);
    expect(view.state.selection.empty).toBe(true);
    expect(view.state.selection.from).toBe(initial);
    view.dispatch(view.state.tr.insertText('X'));
    expect(words()).toBe('before|one|tXwo|three|end');
  });

  it('selects the current item, sibling list, then document on repeated Notion Mod-A', async () => {
    setEditingProfile('notion');
    const { view, press, initial, selected, words } = await mount(list, 'two');
    expect(press('a', mod)).toBe(true);
    expect(selected()).toBe('two');
    expect(press('a', { metaKey: true })).toBe(true);
    expect(selected()).toBe('one|two|three');
    expect(press('a', mod)).toBe(true);
    expect(selected()).toBe(words());
    press('Escape');
    expect(view.state.selection.from).toBe(initial);
    expect(view.state.selection.empty).toBe(true);
    setEditingProfile('markdown');
    expect(press('a', mod)).toBe(true);
    expect(view.state.selection).toBeInstanceOf(AllSelection);
  });

  it('replaces one item with direct text input, preserving its two neighbours', async () => {
    setEditingProfile('notion');
    const { view, press, words } = await mount(list, 'two');
    press('a', mod);
    view.dispatch(view.state.tr.insertText('X'));
    expect(words()).toBe('before|one|X|three|end');
    expect(view.state.doc.child(1).childCount).toBe(3);
    expect(blockSelectionKey.getState(view.state)).toBeNull();
  });

  it('keeps task checkmarks and heading levels on replacement without a printable keydown', async () => {
    setEditingProfile('notion');
    const { view, press, words } = await mount('# Title\n\n- [x] two\n- [ ] other\n\nend', 'two');
    press('a', mod);
    view.dispatch(view.state.tr.insertText('已复习'));
    expect(view.state.doc.child(1).firstChild?.attrs.checked).toBe(true);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos(view, 'Title'))));
    press('a', mod);
    view.dispatch(view.state.tr.insertText('课程'));
    expect(words()).toBe('课程|已复习|other|end');
    expect(view.state.doc.firstChild?.type.name).toBe('heading');
  });

  it('duplicates, selects and deletes only the requested list item, with independent undo steps', async () => {
    const { view, press, selected, words, initial } = await mount(list, 'two');
    press('Escape');
    expect(press('d', mod)).toBe(true);
    expect(words()).toBe('before|one|two|two|three|end');
    expect(selected()).toBe('two');
    expect(resolveBlockSelection(view)?.fromIndex).toBe(2);
    expect(press('Delete')).toBe(true);
    expect(words()).toBe('before|one|two|three|end');
    expect(undoDepth(view.state)).toBe(2);
    expect(undo(view.state, view.dispatch)).toBe(true);
    expect(words()).toBe('before|one|two|two|three|end');
    expect(undo(view.state, view.dispatch)).toBe(true);
    expect(view.state.selection.from).toBe(initial);
    expect(view.state.selection.empty).toBe(true);
    expect(redo(view.state, view.dispatch)).toBe(true);
    expect(words()).toBe('before|one|two|two|three|end');
  });

  it('keeps an item selected across the list NodeView mount frame for consecutive actions', async () => {
    const { view, press, selected, words } = await mount(list, 'two');
    press('Escape');
    press('d', mod);
    await nextFrame();
    expect(blockSelectionKey.getState(view.state)).toEqual({ anchor: 2, head: 2 });
    press('ArrowDown', move);
    await nextFrame();
    expect(words()).toBe('before|one|two|three|two|end');
    expect(blockSelectionKey.getState(view.state)).toEqual({ anchor: 3, head: 3 });
    press('ArrowUp', move);
    await nextFrame();
    expect(selected()).toBe('two');
    expect(blockSelectionKey.getState(view.state)).toEqual({ anchor: 2, head: 2 });
    expect(press('x')).toBe(false);
    expect(view.state.selection).toBeInstanceOf(TextSelection);
  });

  it('does not leak movement into another parent and preserves a reversed range', async () => {
    const { view, press, selected, words } = await mount(list, 'two');
    press('Escape');
    press('ArrowUp', shift);
    expect(press('ArrowUp', move)).toBe(true);
    expect(undoDepth(view.state)).toBe(0);
    expect(press('ArrowDown', move)).toBe(true);
    expect(words()).toBe('before|three|one|two|end');
    expect(selected()).toBe('one|two');
    expect(blockSelectionKey.getState(view.state)).toEqual({ anchor: 2, head: 1 });
    press('ArrowDown', shift);
    expect(selected()).toBe('two');
    press('Enter');
    expect(view.state.selection.from).toBe(pos(view, 'two') + 3);
    expect(undo(view.state, view.dispatch)).toBe(true);
    expect(words()).toBe('before|one|two|three|end');
  });

  it('keeps descendants with their parent and only removes an empty nested list', async () => {
    const { view, press, words } = await mount('before\n\n- outer\n  - inner\n- other\n\nend', 'inner');
    press('Escape');
    expect(press('ArrowDown', move)).toBe(true);
    expect(undoDepth(view.state)).toBe(0);
    press('Delete');
    expect(words()).toBe('before|outer|other|end');
    expect(undo(view.state, view.dispatch)).toBe(true);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos(view, 'outer'))));
    press('Escape');
    expect(resolveBlockSelection(view)?.nodes[0].type.name).toBe('list_item');
    press('Delete');
    expect(words()).toBe('before|other|end');
  });

  it('selects and duplicates a single column paragraph without copying the layout', async () => {
    const { view, press, selected, words } = await mount(columns, 'Right');
    press('Escape');
    expect(selected()).toBe('Right');
    expect(press('d', mod)).toBe(true);
    expect(words()).toBe('Left bold|Right|Right|end');
    expect(view.state.doc.child(0).child(1).childCount).toBe(2);
    press('ArrowUp', shift);
    press('Backspace');
    expect(view.state.doc.child(0).child(0).textContent).toBe('Left bold');
    expect(view.state.doc.child(0).child(1).firstChild?.type.name).toBe('paragraph');
    expect(view.state.doc.child(0).child(1).textContent).toBe('');
  });

  it('respects write guards and never dispatches a follow-up selection into a rejected edit', async () => {
    const { view, press, selected } = await mount(columns, 'Right', false);
    const doc = view.state.doc;
    press('Escape');
    press('d', mod);
    expect(view.state.doc).toBe(doc);
    expect(selected()).toBe('Right');
    view.setProps({ editable: () => false });
    expect(press('d', mod)).toBe(false);
    expect(view.state.doc).toBe(doc);
  });

  it('keeps explicit block IDs unique on duplicate, and attached on move', async () => {
    const { view, crepe, press } = await mount('<!-- ds:block-id=aaa -->\n\nAlpha\n\n<!-- ds:block-id=bbb -->\n\nBeta', 'Alpha');
    press('Escape');
    press('d', mod);
    const id = view.state.doc.child(1).attrs.dsBlockId;
    expect(id).toMatch(/^blk_/);
    press('ArrowDown', move);
    expect(view.state.doc.child(2).attrs.dsBlockId).toBe(id);
    expect(view.state.doc.child(0).attrs.dsBlockId).toBe('aaa');
    expect(() => crepe.getMarkdown()).not.toThrow();
  });

  it('does not include adjacent text when a horizontal rule is selected', async () => {
    const { view, press, selected, words } = await mount('before\n\n---\n\nend', 'before');
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, view.state.doc.child(0).nodeSize)));
    expect(press('Escape')).toBe(true);
    expect(selected()).toBe('');
    expect(view.state.selection.to - view.state.selection.from).toBe(1);
    expect(press('Delete')).toBe(true);
    expect(words()).toBe('before|end');
  });

  it('allows an open mention picker to claim Tab and Esc but ignores a hidden one', async () => {
    setEditingProfile('notion');
    const { view, press, words } = await mount('before\n\ntwo\n\nend', 'two');
    const menu = document.createElement('div');
    menu.className = 'crepe-mention-suggest';
    document.body.append(menu);
    try {
      const plugin = blockSelectionKey.get(view.state)!;
      const send = (key: string) => plugin.props.handleKeyDown?.call(plugin, view, new KeyboardEvent('keydown', { key }));
      expect(send('Tab')).toBe(false);
      expect(send('Escape')).toBe(false);
      expect(words()).toBe('before|two|end');
      menu.style.display = 'none';
      expect(press('Escape')).toBe(true);
      expect(blockSelectionKey.getState(view.state)).toEqual({ anchor: 1, head: 1 });
    } finally {
      menu.remove();
    }
  });

  it('offers Mod-/ to the local block menu without dropping selection, ignoring IME', async () => {
    const { view, press, selected } = await mount(list, 'two');
    expect(press('Escape', { isComposing: true })).toBe(false);
    press('Escape');
    expect(press('/', mod)).toBe(false);
    const show = vi.fn((event: Event) => event.preventDefault());
    view.dom.addEventListener(CREPE_OPEN_BLOCK_MENU_EVENT, show);
    expect(press('/', { ...mod, isComposing: true })).toBe(false);
    expect(press('/', { ...mod, keyCode: 229 })).toBe(false);
    expect(show).not.toHaveBeenCalled();
    expect(press('/', mod)).toBe(true);
    expect(show).toHaveBeenCalledTimes(1);
    const request = show.mock.calls[0][0];
    expect(request.target).toBe(view.dom);
    expect(request).toMatchObject({ detail: null, bubbles: true, cancelable: true, defaultPrevented: true });
    expect(selected()).toBe('two');
  });
});
