import { Crepe, CrepeFeature } from '@milkdown/crepe';
import { editorViewCtx } from '@milkdown/kit/core';
import { TextSelection } from '@milkdown/prose/state';
import { undo } from '@milkdown/prose/history';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { applyCrepePlugins } from '../plugins';
import { subscribeCrepeCommandState } from '../commandRegistry';
import { officialSlashMenuEntries } from '../commandMenus';
import { attachSlashMenuSearchAliases, createSlashInput } from '../slashInput';
import { readSlashQuery } from '../slashQuery';
import type { MentionNoteCandidate, MentionSearchNotes } from '../plugins/mention';
import { setupMilkdownTimers } from './milkdownTimers';

setupMilkdownTimers();

beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

async function mount(markdown = '', searchNotes?: MentionSearchNotes) {
  const root = document.createElement('div');
  document.body.append(root);
  const input = createSlashInput(root, () => false);
  const crepe = new Crepe({ root, defaultValue: markdown, featureConfigs: {
    [CrepeFeature.BlockEdit]: {
      renderMenu: input.renderMenu,
      buildMenu(builder) {
        for (const entry of officialSlashMenuEntries) entry.value.build(builder, { options: {} });
        attachSlashMenuSearchAliases(builder, input);
      },
    },
  } });
  applyCrepePlugins(crepe, { mention: { searchNotes }, automd: true });
  await crepe.create();
  const view = crepe.editor.ctx.get(editorViewCtx);
  vi.spyOn(view, 'hasFocus').mockReturnValue(true);
  input.bind(view, crepe.editor.ctx);
  const unsubscribe = subscribeCrepeCommandState(view, input.update);
  const type = (value: string) => view.dispatch(view.state.tr.insertText(value));
  const place = (pos: number) => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
  const press = (key: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key, cancelable: true, bubbles: true, ...init });
    view.dom.dispatchEvent(event);
    return event;
  };
  const waitMenu = async () => {
    await vi.waitFor(() => expect(root.querySelector('.milkdown-slash-menu[data-show="true"]')).toBeTruthy(), { interval: 10 });
  };
  const destroy = async () => {
    // Wait for Milkdown's pending inline-sync frame before its context is removed.
    await new Promise(requestAnimationFrame);
    unsubscribe();
    input.destroy();
    await crepe.destroy();
    root.remove();
    await vi.runOnlyPendingTimersAsync();
  };
  // Reproduce BlockHandle.onAdd's synchronous paragraph + show sequence.
  const addParagraph = () => {
    const handle = document.createElement('div');
    handle.className = 'milkdown-block-handle';
    const button = document.createElement('div');
    button.className = 'operation-item';
    handle.append(button);
    root.append(handle);
    button.addEventListener('pointerup', () => {
      const pos = view.state.doc.firstChild!.nodeSize;
      const tr = view.state.tr.insert(pos, view.state.schema.nodes.paragraph.create());
      tr.setSelection(TextSelection.near(tr.doc.resolve(pos)));
      view.dispatch(tr);
      crepe.editor.ctx.get<{ show: (position: number) => void }>('menuAPICtx').show(tr.selection.from);
    });
    button.dispatchEvent(new Event('pointerup', { bubbles: true }));
    handle.remove();
  };
  return { view, root, type, place, press, waitMenu, addParagraph, destroy };
}

describe('live slash commands', () => {
  it.each([
    ['/ta', 'b', 'table'], ['/h', '2', 'heading'], ['/u', 'l', 'bullet_list'],
  ])('commits %s%s even before the old menu refreshes', async (prefix, lastKey, type) => {
    const f = await mount();
    try {
      f.type(prefix);
      await f.waitMenu();
      f.type(lastKey);
      expect(f.press('Enter').defaultPrevented).toBe(true);
      const result = f.view.state.doc.firstChild!;
      expect(result.type.name).toBe(type);
      if (type === 'heading') expect(result.attrs.level).toBe(2);
    } finally { await f.destroy(); }
  });

  it.each([
    ['', '/ul', 'bullet_list'], ['# /h', '1', 'heading'], ['', '/#', 'heading'],
    ['', '/todo', 'bullet_list'], ['', '/text', 'paragraph'],
  ])('resolves an exact alias in %s with %s', async (initial, text, expected) => {
    const f = await mount(initial);
    try {
      f.place(f.view.state.doc.firstChild!.content.size + 1);
      f.type(text);
      await f.waitMenu();
      f.press('Enter');
      expect(f.view.state.doc.firstChild!.type.name).toBe(expected);
      expect(f.view.state.doc.textContent).toBe('');
    } finally { await f.destroy(); }
  });

  it('uses the current catalog even if Enter precedes the initial menu paint', async () => {
    const f = await mount();
    try {
      f.type('/h3');
      f.press('Enter');
      expect(f.view.state.doc.firstChild?.attrs.level).toBe(3);
    } finally { await f.destroy(); }
  });

  it.each([false, true])('keeps rapid navigation in the menu across paint (wait for paint %s)', async wait => {
    const f = await mount('Before\n\nAfter');
    try {
      f.place(1);
      f.view.dispatch(f.view.state.tr.insert(0, f.view.state.schema.nodes.paragraph.create()));
      f.place(1);
      f.type('/');
      expect(f.press('ArrowDown').defaultPrevented).toBe(true);
      expect(f.press('ArrowDown').defaultPrevented).toBe(true);
      if (wait) await f.waitMenu();
      expect(f.press('Enter').defaultPrevented).toBe(true);
      expect(f.view.state.doc.firstChild?.attrs.level).toBe(2);
      expect(f.view.state.doc.textContent).toBe('BeforeAfter');
    } finally { await f.destroy(); }
  });

  it('cancels an unpainted menu without falling through to block selection or reopening', async () => {
    const f = await mount();
    try {
      f.type('/h2');
      expect(f.press('Escape').defaultPrevented).toBe(true);
      await vi.advanceTimersByTimeAsync(80);
      expect(f.view.state.selection.empty).toBe(true);
      expect(f.root.querySelector('.milkdown-slash-menu[data-show="true"]')).toBeNull();
      f.press('Enter');
      expect(f.view.state.doc.firstChild?.type.name).toBe('paragraph');
      expect(f.view.state.doc.firstChild?.textContent).toBe('/h2');
    } finally { await f.destroy(); }
  });

  it('resets a provisional row when its filter changes before the first paint', async () => {
    const f = await mount();
    try {
      f.type('/h');
      f.press('ArrowDown');
      f.type('3');
      f.press('Enter');
      expect(f.view.state.doc.firstChild?.attrs.level).toBe(3);
    } finally { await f.destroy(); }
  });

  it.each([{ shiftKey: true }, { ctrlKey: true }, { metaKey: true }, { altKey: true }])(
    'does not commit the active /turn command on modified Enter %j', async modifiers => {
      const f = await mount();
      try {
        f.type('Alpha/turn h2');
        expect(document.querySelector('.crepe-turn-suggest [role=option]')).toBeTruthy();
        f.press('Enter', modifiers);
        expect(f.view.state.doc.firstChild?.type.name).toBe('paragraph');
        expect(f.view.state.doc.textContent).toContain('Alpha/turn h2');
      } finally { await f.destroy(); }
    },
  );

  it('keeps a manually chosen row when the visible query is up to date', async () => {
    const f = await mount();
    try {
      f.type('/h');
      await f.waitMenu();
      f.press('ArrowDown');
      f.press('Enter');
      expect(f.view.state.doc.firstChild?.attrs.level).toBe(2);
    } finally { await f.destroy(); }
  });

  it('converts an individual list item and preserves its neighbors', async () => {
    const f = await mount('- one\n- two\n- three');
    try {
      let end = 0;
      f.view.state.doc.descendants((node, pos) => {
        if (node.text === 'two') end = pos + node.nodeSize;
      });
      f.place(end);
      f.type('/turn h2');
      f.press('Enter');
      expect(f.view.state.doc.textContent).toBe('onetwothree');
      expect(f.view.state.doc.child(1).attrs.level).toBe(2);
      expect(f.view.state.doc.child(1).textContent).toBe('two');
    } finally { await f.destroy(); }
  });

  it.each([['/ul', 'bullet_list'], ['/todo', 'bullet_list']])('accepts %s in a list', async (query, type) => {
    const f = await mount('- ');
    try {
      f.type(query);
      f.press('Enter');
      expect(f.view.state.doc.firstChild?.type.name).toBe(type);
      expect(f.view.state.doc.firstChild?.firstChild?.attrs.checked).toBe(query === '/todo' ? false : null);
      expect(f.view.state.doc.textContent).toBe('');
    } finally { await f.destroy(); }
  });

  it('accepts a bare query only in the empty paragraph just inserted by +', async () => {
    const f = await mount('prior');
    try {
      f.addParagraph();
      f.type('h2');
      await f.waitMenu();
      f.press('Enter');
      expect(f.view.state.doc.child(1).attrs.level).toBe(2);
      expect(f.view.state.doc.textContent).toBe('prior');
      f.place(6);
      f.type('h2');
      expect(readSlashQuery(f.view.state, f.view)).toBeNull();
    } finally { await f.destroy(); }
  });

  it('does not apply a stale row on pointerup', async () => {
    const f = await mount();
    try {
      f.type('/ta');
      await f.waitMenu();
      const row = f.root.querySelector('[data-index="0"]')!;
      f.type('b');
      row.dispatchEvent(new Event('pointerup', { bubbles: true }));
      expect(f.view.state.doc.textContent).toBe('/tab');
    } finally { await f.destroy(); }
  });

  it('keeps contextual rows mounted while moving the selection, with an accessible active row', async () => {
    const f = await mount();
    try {
      f.type('复习/turn');
      const first = document.querySelector('.crepe-turn-suggest [role=option]')!;
      f.press('ArrowDown');
      expect(first.isConnected).toBe(true);
      expect(first.getAttribute('aria-selected')).toBe('false');
      expect(first.nextElementSibling?.getAttribute('aria-selected')).toBe('true');
      f.press('Enter');
      expect(f.view.state.doc.firstChild?.attrs.level).toBe(1);
      expect(f.view.state.doc.textContent).toBe('复习');
    } finally { await f.destroy(); }
  });

  it('inserts an inline formula for /equation', async () => {
    const f = await mount();
    try {
      f.type('/equation');
      await f.waitMenu();
      f.press('Enter');
      expect(f.view.state.doc.firstChild?.firstChild?.type.name).toBe('math_inline');
    } finally { await f.destroy(); }
  });

  it.each([1, 5])('converts existing text from either end at %i and undoes in one step', async pos => {
    const f = await mount('复习**高数**');
    try {
      f.place(pos);
      f.type('/turn h2');
      const before = f.view.state.doc;
      expect(document.querySelector('.crepe-turn-suggest__item--active')).toBeTruthy();
      f.press('Enter');
      const heading = f.view.state.doc.firstChild!;
      expect(heading.attrs.level).toBe(2);
      expect(heading.textContent).toBe('复习高数');
      expect(heading.lastChild?.marks.some(mark => mark.type.name === 'strong')).toBe(true);
      expect(undo(f.view.state, f.view.dispatch)).toBe(true);
      expect(f.view.state.doc.eq(before)).toBe(true);
    } finally { await f.destroy(); }
  });

  it('does not treat a real URL ending with /turn as a command', async () => {
    const f = await mount();
    try {
      f.type('https://example.org/turn');
      expect(readSlashQuery(f.view.state)).toBeNull();
    } finally { await f.destroy(); }
  });

  it('does not submit an IME confirmation or run a dismissed contextual command', async () => {
    const f = await mount();
    try {
      f.type('复习/turn h1');
      f.press('Enter', { isComposing: true, keyCode: 229 });
      expect(f.view.state.doc.textContent).toBe('复习/turn h1');
      f.press('Escape');
      expect(document.querySelector('.crepe-turn-suggest__item')).toBeNull();
      expect(f.view.state.doc.textContent).toBe('复习/turn h1');
    } finally { await f.destroy(); }
  });
});

describe('mention request ownership', () => {
  it('invalidates a request when the same query moves to a different anchor', async () => {
    let resolveOld!: (notes: MentionNoteCandidate[]) => void;
    const f = await mount('', () => new Promise(resolve => { resolveOld = resolve; }));
    try {
      f.type('复习＠高数');
      await vi.advanceTimersByTimeAsync(151);
      f.type(' 和＠高数');
      resolveOld([{ id: 'old', title: '过期候选' }]);
      await Promise.resolve();
      expect(document.querySelector('.crepe-mention-suggest__item')).toBeNull();
      f.press('Escape');
      expect(f.view.state.doc.textContent).toBe('复习＠高数 和＠高数');
      expect(document.querySelector('.crepe-mention-suggest__status')).toBeNull();
    } finally { await f.destroy(); }
  });

  it('rejects a previous response during the next query debounce window', async () => {
    const results: Array<(notes: MentionNoteCandidate[]) => void> = [];
    const search = vi.fn((_: string) => new Promise<MentionNoteCandidate[]>(resolve => results.push(resolve)));
    const f = await mount('', search);
    try {
      f.type('复习@高');
      await vi.advanceTimersByTimeAsync(151);
      expect(search).toHaveBeenCalledWith('高');
      f.type('数');
      results[0]([{ id: 'physics', title: '高中物理' }]);
      await Promise.resolve();
      expect(document.querySelector('.crepe-mention-suggest__item')).toBeNull();
      await vi.advanceTimersByTimeAsync(151);
      expect(search).toHaveBeenCalledWith('高数');
      results[1]([{ id: 'math', title: '高数笔记' }]);
      await Promise.resolve();
      f.press('Enter');
      expect(f.view.state.doc.textContent).toBe('复习高数笔记');
      expect(f.view.state.doc.firstChild!.lastChild!.marks[0].attrs.href).toBe('note://math');
    } finally { await f.destroy(); }
    expect(document.querySelector('.crepe-mention-suggest')).toBeNull();
  });
});
