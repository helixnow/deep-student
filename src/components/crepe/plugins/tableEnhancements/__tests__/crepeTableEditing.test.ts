import { Crepe } from '@milkdown/crepe';
import { commandsCtx, editorViewCtx, parserCtx } from '@milkdown/core';
import { addColBeforeCommand, deleteSelectedCellsCommand } from '@milkdown/preset-gfm';
import { redo, undo, undoDepth } from '@milkdown/prose/history';
import { NodeSelection, TextSelection } from '@milkdown/prose/state';
import { CellSelection, TableMap } from '@milkdown/prose/tables';
import type { EditorView } from '@milkdown/prose/view';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import en from '@/locales/en-US/notes.json';
import zh from '@/locales/zh-CN/notes.json';
import type { CrepeEditorApi } from '../../../types';
import { buildMobileEditorCommands } from '@/features/notes/mobileEditorCommands';
import { setupMilkdownTimers } from '../../../__tests__/milkdownTimers';
import { applyCrepePlugins, type CrepePluginsOptions } from '../../index';

setupMilkdownTimers();
vi.mock('@/features/notes/generateCardsFromNote', () => ({ generateCardsFromNote: vi.fn() }));

const originalRects = Range.prototype.getClientRects;
const originalRect = Range.prototype.getBoundingClientRect;
const elementFromPoint = document.elementFromPoint;
beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  // The block service checks for a second hover target on pointermove.
  document.elementFromPoint ??= () => null;
});
afterAll(() => {
  Range.prototype.getClientRects = originalRects;
  Range.prototype.getBoundingClientRect = originalRect;
  document.elementFromPoint = elementFromPoint;
});

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (disposers.length) await disposers.pop()!();
});

async function mount(markdown: string, noteId?: string, options?: CrepePluginsOptions) {
  const root = document.createElement('section');
  document.body.appendChild(root);
  const crepe = new Crepe({ root, defaultValue: markdown });
  let cleanup = () => {};
  applyCrepePlugins(crepe, options, undefined, undefined, 'editor', {
    noteId,
    tableEnhancements: { storageKey: false },
    onCleanupReady: (dispose) => { cleanup = dispose; },
  });
  await crepe.create();
  const dispose = async () => {
    if (!root.isConnected) return;
    cleanup();
    await crepe.destroy();
    root.remove();
  };
  disposers.push(dispose);
  const view = crepe.editor.ctx.get(editorViewCtx);
  return { root, view, crepe, dispose, markdown: () => crepe.getMarkdown() };
}

function selectBodyRow(view: EditorView) {
  const table = view.state.doc.firstChild!;
  const map = TableMap.get(table);
  const cell = (column: number) => view.state.doc.resolve(1 + map.positionAt(1, column, table));
  view.dispatch(view.state.tr.setSelection(CellSelection.rowSelection(cell(map.width - 1), cell(0))));
}

const header = '| 章节 | **Criteria** |\n| :--- | ---: |';
const table = header + '\n| 原文 | 初值 |';

describe('Crepe table editing with the production plugin order', () => {
  it('keeps header-only GFM tables and the caret when editing outside the table', async () => {
    const { view, markdown } = await mount(header + '\n\nend');
    const heading = view.state.doc.firstChild!.firstChild!;
    const end = view.state.doc.content.size - 1;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, end)));
    view.dispatch(view.state.tr.insertText('!'));
    expect(view.state.doc.firstChild?.firstChild?.eq(heading)).toBe(true);
    expect(view.state.doc.firstChild?.lastChild?.childCount).toBe(2);
    expect(view.state.doc.firstChild?.lastChild?.lastChild?.attrs.alignment).toBe('right');
    expect(view.state.selection.head).toBe(view.state.doc.content.size - 1);
    expect(undo(view.state, view.dispatch)).toBe(true);
    expect(view.state.doc.lastChild?.textContent).toBe('end');
    expect(redo(view.state, view.dispatch)).toBe(true);
    const reopened = await mount(markdown());
    // Each mounted Crepe owns distinct NodeType instances.
    expect(reopened.view.state.doc.firstChild?.firstChild?.toJSON()).toEqual(heading.toJSON());
    expect(reopened.view.state.doc.lastChild?.textContent).toBe('end!');
  });

  it('does not let a stale row button delete the current selection in another table', async () => {
    const { view, root } = await mount(table + '\n\n' + table);
    selectBodyRow(view);
    const before = view.state;
    const buttons = root.querySelectorAll<HTMLButtonElement>('[data-role="row-drag-handle"] button');
    buttons[1].dispatchEvent(new MouseEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }));
    expect(view.state.doc.eq(before.doc)).toBe(true);
    expect(view.state.selection.eq(before.selection)).toBe(true);
    expect(undoDepth(view.state)).toBe(undoDepth(before));
  });

  it.each(['章节', '$x$', '![图](#local)'])('deletes the only body row from the live row handle under %s', async (label) => {
    const { view, root } = await mount(`| ${label} | |\n| --- | --- |\n| 原文 | 初值 |\n\n尾段`);
    selectBodyRow(view);
    const before = view.state.doc;
    const depth = undoDepth(view.state);
    const button = root.querySelector<HTMLButtonElement>('[data-role="row-drag-handle"] button')!;
    button.dispatchEvent(new MouseEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }));
    await new Promise(requestAnimationFrame);
    expect(view.state.doc.firstChild?.firstChild?.eq(before.firstChild!.firstChild!)).toBe(true);
    expect(view.state.doc.firstChild?.lastChild?.textContent).toBe('');
    expect(view.state.doc.lastChild?.textContent).toBe('尾段');
    expect(view.state.selection.$head.node(-1).type.name).toBe('table_cell');
    expect(view.hasFocus()).toBe(true);
    expect(undoDepth(view.state)).toBe(depth + 1);
    expect(undo(view.state, view.dispatch)).toBe(true);
    expect(view.state.doc.eq(before)).toBe(true);
  });

  it.each([{ isComposing: true, keyCode: 46 }, { keyCode: 229 }])('leaves IME Delete to the input method %j', async (init) => {
    const { view } = await mount(table);
    selectBodyRow(view);
    const before = view.state;
    const event = new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true, ...init });
    view.dom.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(view.state.doc.eq(before.doc)).toBe(true);
    expect(view.state.selection.eq(before.selection)).toBe(true);
    expect(undoDepth(view.state)).toBe(undoDepth(before));
  });
});

function paste(view: EditorView, text: string, html = '') {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: {
      types: html ? ['text/plain', 'text/html'] : ['text/plain'],
      files: [],
      getData: (key: string) => key === 'text/plain' ? text : key === 'text/html' ? html : '',
    },
  });
  view.dom.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
}

function putCaretInCell(view: EditorView, row: number, col: number) {
  const node = view.state.doc.firstChild!;
  const pos = 1 + TableMap.get(node).positionAt(row, col, node) + 2;
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
}

function cellAt(view: EditorView, row: number, col: number) {
  const table = view.state.doc.firstChild!;
  return view.state.doc.resolve(1 + TableMap.get(table).positionAt(row, col, table));
}

function values(view: EditorView) {
  view.state.doc.check();
  const table = view.state.doc.firstChild!;
  expect(table.type.name).toBe('table');
  expect(TableMap.get(table).problems).toBeNull();
  return table.content.content.map(row => row.content.content.map(cell => cell.textContent));
}

function copyCells(view: EditorView) {
  const data = new Map<string, string>();
  const event = new Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: {
      clearData: () => data.clear(),
      setData: (type: string, value: string) => data.set(type, value),
    },
  });
  view.dom.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(data.get('text/html')).toContain('data-pm-slice');
  return { text: data.get('text/plain')!, html: data.get('text/html')! };
}

function press(target: HTMLElement, key: string, options: KeyboardEventInit = {}) {
  const codes: Record<string, number> = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46 };
  const event = new KeyboardEvent('keydown', {
    key, keyCode: codes[key], bubbles: true, cancelable: true, ...options,
  });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

describe('Crepe table keyboard navigation', () => {
  it.each(['local', 'foreign', 'empty'])('only lets a local completion claim terminal Tab (%s)', async mode => {
    const source = await mount(header + '\n| 原文 | |', 'mention-source', {
      mention: { debounceMs: 0, searchNotes: async () => mode === 'empty' ? [] : [{ id: 'test-note', title: 'Quick' }] },
    });
    source.view.focus();
    putCaretInCell(source.view, 1, 1);
    source.view.dispatch(source.view.state.tr.insertText('@Qu'));
    await vi.waitFor(() => expect(document.querySelector('.crepe-mention-suggest:not(:empty)')).not.toBeNull());
    const original = source.view.state;
    const target = mode === 'foreign' ? await mount(table, 'mention-target') : source;
    if (mode === 'foreign') {
      putCaretInCell(target.view, 1, 1);
      target.view.focus();
    }
    const before = target.view.state;
    const handled = press(target.view.dom, 'Tab');
    await new Promise(requestAnimationFrame);
    expect(handled).toBe(mode === 'local');
    if (mode === 'local') {
      expect(values(source.view)).toEqual([['章节', 'Criteria'], ['原文', 'Quick']]);
      expect(source.markdown()).toContain('[Quick](note://test-note)');
    } else {
      expect(target.view.state.doc.eq(before.doc)).toBe(true);
      expect(target.view.state.selection.eq(before.selection)).toBe(true);
      expect(undoDepth(target.view.state)).toBe(undoDepth(before));
      expect(source.view.state.doc.eq(original.doc)).toBe(true);
    }
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])('keeps IME candidate keys local %j', async init => {
    const { view } = await mount(header + '\n| | 末格 |\n\n尾段');
    view.focus();
    for (const select of [
      () => putCaretInCell(view, 0, 0),
      () => putCaretInCell(view, 1, 0),
      () => putCaretInCell(view, 1, 1),
      () => selectBodyRow(view),
    ]) {
      select();
      const before = view.state;
      for (const key of ['Enter', 'Tab', 'Escape', 'Backspace', 'Delete']) {
        expect(press(view.dom, key, init)).toBe(false);
        expect(view.state.doc.eq(before.doc)).toBe(true);
        expect(view.state.selection.eq(before.selection)).toBe(true);
        expect(undoDepth(view.state)).toBe(undoDepth(before));
        expect(view.hasFocus()).toBe(true);
      }
    }
  });

  it.each([table, header, header + '\n| | |'])('leaves Tab at the outer edges to the browser without indenting %s', async input => {
    const { view } = await mount(input + '\n\n尾段');
    putCaretInCell(view, 0, 0);
    const before = view.state;
    expect(press(view.dom, 'Tab', { shiftKey: true })).toBe(false);
    const rows = before.doc.firstChild!.childCount;
    expect(rows).toBe(2);
    expect(before.doc.firstChild!.lastChild!.childCount).toBe(2);
    expect(undoDepth(before)).toBe(0);
    for (let index = 1; index < rows * 2; index++) {
      expect(press(view.dom, 'Tab')).toBe(true);
      expect(view.state.selection.from).toBe(cellAt(view, Math.floor(index / 2), index % 2).pos + 2);
    }
    const last = view.state.selection;
    expect(press(view.dom, 'Tab')).toBe(false);
    expect(view.state.selection.eq(last)).toBe(true);
    expect(press(view.dom, 'Tab', { shiftKey: true })).toBe(true);
    expect(view.state.selection.from).toBe(cellAt(view, rows - 1, 0).pos + 2);
    expect(view.state.doc.eq(before.doc)).toBe(true);
    expect(undoDepth(view.state)).toBe(undoDepth(before));
    expect(press(view.dom, 'Enter')).toBe(true);
    expect(view.state.doc.childCount).toBe(3);
    expect(view.state.doc.child(1).type.name).toBe('paragraph');
    expect(view.state.selection.$head.parent).toBe(view.state.doc.child(1));
    expect(view.state.doc.lastChild?.textContent).toBe('尾段');
    expect(undo(view.state, view.dispatch)).toBe(true);
    expect(view.state.doc.eq(before.doc)).toBe(true);
  });

  it('cancels a rectangle at the head cell before Escape enters block selection', async () => {
    const { view } = await mount(table + '\n\n结尾');
    view.focus();
    const head = cellAt(view, 0, 1);
    view.dispatch(view.state.tr.setSelection(new CellSelection(cellAt(view, 1, 0), head)));
    const before = view.state;
    expect(press(view.dom, 'Escape')).toBe(true);
    expect(view.state.selection.empty).toBe(true);
    expect(view.state.selection.from).toBe(head.pos + 2);
    expect(view.dom.hasAttribute('data-block-selected')).toBe(false);
    expect(view.hasFocus()).toBe(true);
    expect(view.state.doc.eq(before.doc)).toBe(true);
    expect(undoDepth(view.state)).toBe(undoDepth(before));
    expect(press(view.dom, 'Escape')).toBe(true);
    expect(view.dom.getAttribute('data-block-selected')).toBe('true');
  });
});

describe('Crepe clipboard transactions', () => {
  const html = '<table><tr><td><strong>A</strong></td><td></td></tr><tr><td>乙</td><td>C</td></tr></table>';
  it('preserves a long URL and mixed-language link when pasted beside a touch target', async () => {
    const { view, root, markdown } = await mount(table + '\n\n尾段');
    putCaretInCell(view, 1, 0);
    const before = view.state;
    const cell = root.querySelector<HTMLElement>('table.children td')!;
    cell.getBoundingClientRect = () => new DOMRect(0, 0, 140, 40);
    expect(pointer(cell, 'pointerdown', 140, 'touch')).toBe(false);
    expect(root.querySelector('.ds-table-resizing-active')).toBeNull();
    const url = 'https://example.invalid/' + 'chapter-'.repeat(64) + '?a=1&b=2#section';
    const name = '中文 English ｜ 第三行 ♥️';
    paste(view, name + '\t' + url, `<table><tr><td><a href="${url}">${name}</a></td><td>${url}</td></tr></table>`);
    const reopened = await mount(markdown());
    for (const editor of [view, reopened.view]) {
      expect(values(editor)).toEqual([['章节', 'Criteria'], [name, url]]);
      expect(editor.state.doc.firstChild!.child(1).child(0).firstChild!.firstChild!.marks[0].attrs.href).toBe(url);
      expect(editor.state.doc.lastChild?.textContent).toBe('尾段');
    }
    expect(undo(view.state, view.dispatch)).toBe(true);
    expect(view.state.doc.eq(before.doc)).toBe(true);
  });

  it.each([
    ['HTML', 'A\t\n乙\tC', html],
    ['TSV', 'A\t\r\n乙\tC\r\n', ''],
    ['GFM', '| **A** | |\n| --- | --- |\n| 乙 | C |', ''],
  ])('pastes %s at the edge of a table without splitting it or losing blank cells', async (kind, text, rich) => {
    const { view, markdown } = await mount(table + '\n\n尾段');
    putCaretInCell(view, 1, 1);
    const before = view.state;
    paste(view, text, rich);
    view.state.doc.check();
    const grid = view.state.doc.firstChild!;
    expect(view.state.doc.childCount).toBe(2);
    expect(grid.childCount).toBe(3);
    expect(grid.child(1).childCount).toBe(3);
    expect(grid.child(1).child(0).textContent).toBe('原文');
    expect(grid.child(1).child(1).textContent).toBe('A');
    expect(grid.child(1).child(2).textContent).toBe('');
    expect(grid.child(2).child(1).textContent).toBe('乙');
    expect(grid.child(2).child(2).textContent).toBe('C');
    if (kind !== 'TSV') expect(grid.child(1).child(1).firstChild?.firstChild?.marks[0].type.name).toBe('strong');
    const reopened = await mount(markdown());
    expect(reopened.view.state.doc.firstChild?.child(2).child(2).textContent).toBe('C');
    expect(undoDepth(view.state)).toBe(undoDepth(before) + 1);
    expect(undo(view.state, view.dispatch)).toBe(true);
    expect(view.state.doc.eq(before.doc)).toBe(true);
    expect(view.state.selection.eq(before.selection)).toBe(true);
  });

  it('fits HTML rows to the GFM header schema and preserves the next paragraph', async () => {
    const { view } = await mount(table + '\n\n尾段');
    putCaretInCell(view, 0, 0);
    paste(view, 'A\t\n乙\tC', html);
    view.state.doc.check();
    expect(view.state.doc.childCount).toBe(2);
    expect(view.state.doc.firstChild!.firstChild!.firstChild!.type.name).toBe('table_header');
    expect(view.state.doc.firstChild!.firstChild!.textContent).toBe('A');
    expect(view.state.doc.firstChild!.lastChild!.textContent).toBe('乙C');
    expect(view.state.doc.lastChild!.textContent).toBe('尾段');
  });

  it.each([
    ['| A | B |\n| --- | --- |', ''],
    ['A\tB', '<table><tr><td>A</td><td>B</td></tr></table>'],
  ])('does not paste a synthetic blank row with a single row %j', async (text, rich) => {
    const { view } = await mount(table);
    putCaretInCell(view, 1, 0);
    paste(view, text, rich);
    expect(view.state.doc.firstChild!.childCount).toBe(2);
    expect(view.state.doc.firstChild!.lastChild!.textContent).toBe('AB');
  });

  it('keeps explicit cell selections bounded and allows one undo for a long paste', async () => {
    const { view } = await mount(table);
    selectBodyRow(view);
    const selected = view.state;
    paste(view, 'A\tB\nC\tD');
    expect(view.state.doc.firstChild!.childCount).toBe(2);
    expect(view.state.doc.firstChild!.lastChild!.textContent).toBe('AB');
    expect(undo(view.state, view.dispatch)).toBe(true);
    expect(view.state.selection.eq(selected.selection)).toBe(true);
    putCaretInCell(view, 1, 0);
    const before = view.state;
    paste(view, Array.from({ length: 120 }, (_, i) => `第${i}行\t\tRow ${i}`).join('\r\n'));
    const grid = view.state.doc.firstChild!;
    expect(grid.childCount).toBe(121);
    expect(grid.child(1).firstChild!.textContent).toBe('第0行');
    expect(grid.child(120).child(1).textContent).toBe('');
    expect(grid.child(120).child(2).textContent).toBe('Row 119');
    expect(undoDepth(view.state)).toBe(undoDepth(before) + 1);
    expect(undo(view.state, view.dispatch)).toBe(true);
    expect(view.state.doc.eq(before.doc)).toBe(true);
  });

  it('keeps pasted multiline prose inside one GFM cell across reopen', async () => {
    const { view, markdown } = await mount(table);
    putCaretInCell(view, 1, 0);
    paste(view, '**重点**\nsecond\nthird');
    const reopened = await mount(markdown());
    const grid = reopened.view.state.doc.firstChild!;
    expect(grid.childCount).toBe(2);
    expect(grid.child(1).firstChild!.textContent).toBe('重点 second third原文');
    expect(grid.child(1).firstChild!.firstChild!.firstChild!.marks[0].type.name).toBe('strong');
    expect(grid.child(1).lastChild!.textContent).toBe('初值');
  });

  it.each([0, 1, 2])('copies a partial rectangle through row %i including the header across editors', async last => {
    const source = await mount('| 左 | **Right** | 外 |\n| --- | --- | --- |\n| A | | B |\n| 乙 | C | D |');
    const { view, markdown } = await mount(table + '\n\n尾段');
    source.view.dispatch(source.view.state.tr.setSelection(new CellSelection(
      cellAt(source.view, last, 1), cellAt(source.view, 0, 0),
    )));
    const original = source.view.state;
    const { text, html } = copyCells(source.view);
    putCaretInCell(view, 1, 1);
    const before = view.state;
    paste(view, text, html);
    const after = view.state;
    const expected = [
      ['章节', 'Criteria', ''],
      ['原文', '左', 'Right'],
      ['', 'A', ''],
      ['', '乙', 'C'],
    ].slice(0, last + 2);
    for (const editor of [view, (await mount(markdown())).view]) {
      expect(editor.state.doc.childCount).toBe(2);
      expect(editor.state.doc.lastChild?.textContent).toBe('尾段');
      expect(values(editor)).toEqual(expected);
      const row = editor.state.doc.firstChild!.child(1);
      expect(row.child(1).attrs.alignment).toBe('right');
      expect(row.child(2).firstChild!.firstChild!.marks[0].type.name).toBe('strong');
    }
    expect(source.view.state.doc.eq(original.doc)).toBe(true);
    expect(source.view.state.selection.eq(original.selection)).toBe(true);
    expect(undoDepth(after)).toBe(undoDepth(before) + 1);
    expect(undo(view.state, view.dispatch)).toBe(true);
    expect(view.state.doc.eq(before.doc)).toBe(true);
    expect(view.state.selection.eq(before.selection)).toBe(true);
    expect(redo(view.state, view.dispatch)).toBe(true);
    expect(view.state.doc.eq(after.doc)).toBe(true);
    expect(view.state.selection.eq(after.selection)).toBe(true);
  });

  it('pastes a grid into the paragraph selection produced by clicking another cell', async () => {
    const { view, root, markdown } = await mount(header + '\n| 原文 | |\n\n尾段');
    putCaretInCell(view, 0, 0);
    const pos = cellAt(view, 1, 1).pos;
    const coords = vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: pos + 2, inside: pos + 1 });
    const target = root.querySelector('table.children td:last-child p')!;
    target.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true, cancelable: true }));
    await new Promise(requestAnimationFrame);
    coords.mockRestore();
    const before = view.state;
    expect(before.selection).toBeInstanceOf(NodeSelection);
    expect(before.selection.from).toBe(pos + 1);
    paste(view, '中\tB\n\tD');
    const expected = [['章节', 'Criteria', ''], ['原文', '中', 'B'], ['', '', 'D']];
    expect(values(view)).toEqual(expected);
    const reopened = await mount(markdown());
    expect(values(reopened.view)).toEqual(expected);
    expect(reopened.view.state.doc.lastChild?.textContent).toBe('尾段');
    expect(undo(view.state, view.dispatch)).toBe(true);
    expect(view.state.doc.eq(before.doc)).toBe(true);
    expect(view.state.selection.eq(before.selection)).toBe(true);
  });

  it('keeps a single HTML heading row and joins paragraphs within one source cell', async () => {
    const { view, markdown } = await mount(table + '\n\n末尾');
    putCaretInCell(view, 0, 0);
    paste(view, '名\t列', '<table><thead><tr><th>名</th><th>列</th></tr></thead></table>');
    expect(values(view)).toEqual([['名', '列'], ['原文', '初值']]);
    putCaretInCell(view, 1, 0);
    paste(view, 'A 乙\tC', '<table><tr><td><p>A</p><p><b>乙</b></p></td><td>C</td></tr></table>');
    const reopened = await mount(markdown());
    expect(reopened.view.state.doc.childCount).toBe(2);
    expect(values(reopened.view)).toEqual([['名', '列'], ['A 乙', 'C']]);
    expect(reopened.view.state.doc.firstChild!.child(1).child(0).firstChild!.lastChild!.marks[0].type.name).toBe('strong');
  });

  it.each([
    ['**内容**', ''], ['内容', '<strong>内容</strong>'], ['内容', '<p><strong>内容</strong></p>'],
  ])('fills a reversed rectangle from one rich cell without changing column alignment %j %j', async (text, rich) => {
    const { view, markdown } = await mount('| 甲 | 乙 | 外 |\n| :--- | ---: | :---: |\n| A | B | C |');
    view.dispatch(view.state.tr.setSelection(new CellSelection(cellAt(view, 1, 1), cellAt(view, 0, 0))));
    const before = view.state;
    paste(view, text, rich);
    for (const editor of [view, (await mount(markdown())).view]) {
      expect(values(editor)).toEqual([['内容', '内容', '外'], ['内容', '内容', 'C']]);
      editor.state.doc.firstChild!.forEach(row => {
        expect(row.content.content.map(cell => cell.attrs.alignment)).toEqual(['left', 'right', 'center']);
        for (const col of [0, 1]) expect(row.child(col).firstChild!.firstChild!.marks[0].type.name).toBe('strong');
      });
    }
    expect(undo(view.state, view.dispatch)).toBe(true);
    expect(view.state.doc.eq(before.doc)).toBe(true);
    expect(view.state.selection.eq(before.selection)).toBe(true);
  });
});

function pointer(target: EventTarget, type: string, clientX: number, pointerType = 'mouse', pointerId = 1) {
  const event = new MouseEvent(type, { button: 0, clientX, bubbles: true, cancelable: true });
  Object.defineProperties(event, { pointerType: { value: pointerType }, pointerId: { value: pointerId } });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

function columnWidth(root: HTMLElement, column = 0, index = 0) {
  return root.querySelectorAll<HTMLElement>('table.children')[index].style.getPropertyValue(`--ds-table-col-${column}-width`);
}

describe('table width ownership in Crepe', () => {
  it('restores the cached width when undo brings back a deleted column after reopen', async () => {
    const noteId = 'reopen-delete-column';
    const first = await mount(table, noteId);
    press(first.root.querySelectorAll<HTMLElement>('.ds-table-col-resizer')[1], 'ArrowRight');
    const saved = first.markdown();
    await first.dispose();
    const { root, view, crepe } = await mount(saved, noteId);
    expect(columnWidth(root, 1)).toBe('156px');
    view.dispatch(view.state.tr.setSelection(new CellSelection(cellAt(view, 0, 1), cellAt(view, 1, 1))));
    const before = view.state;
    crepe.editor.ctx.get(commandsCtx).call(deleteSelectedCellsCommand.key);
    expect(values(view)).toEqual([['章节'], ['原文']]);
    expect(columnWidth(root, 0)).toBe('');
    expect(columnWidth(root, 1)).toBe('');
    expect(undo(view.state, view.dispatch)).toBe(true);
    expect(view.state.doc.eq(before.doc)).toBe(true);
    expect(view.state.selection.eq(before.selection)).toBe(true);
    expect(columnWidth(root, 1)).toBe('156px');
    expect(redo(view.state, view.dispatch)).toBe(true);
    expect(columnWidth(root, 0)).toBe('');
    expect(columnWidth(root, 1)).toBe('');
  });

  it('keeps a cached width when replacing a reopened header and appending columns in the same paste', async () => {
    const noteId = 'reopen-expand-header';
    const first = await mount(table, noteId);
    press(first.root.querySelectorAll<HTMLElement>('.ds-table-col-resizer')[1], 'ArrowRight');
    const saved = first.markdown();
    await first.dispose();
    const { root, view } = await mount(saved, noteId);
    putCaretInCell(view, 0, 0);
    const before = view.state;
    expect(before.doc.firstChild!.firstChild!.child(1).attrs.colwidth).toBeNull();
    expect(columnWidth(root, 1)).toBe('156px');
    paste(view, 'X\tY\tZ');
    expect(values(view)).toEqual([['X', 'Y', 'Z'], ['原文', '初值', '']]);
    expect(columnWidth(root, 1)).toBe('156px');
    expect(columnWidth(root, 2)).toBe('');
    expect(undo(view.state, view.dispatch)).toBe(true);
    expect(view.state.doc.eq(before.doc)).toBe(true);
    expect(columnWidth(root, 1)).toBe('156px');
    expect(redo(view.state, view.dispatch)).toBe(true);
    expect(columnWidth(root, 1)).toBe('156px');
  });

  it.each(['pointercancel', 'Escape', 'undo', 'readonly', 'switch', 'destroy', 'insert', 'replace'])(
    'discards the preview on %s and ignores the late pointerup', async action => {
      const noteId = 'resize-' + action;
      const { view, root, crepe, dispose } = await mount(table, noteId);
      putCaretInCell(view, 1, 0);
      view.focus();
      if (action === 'undo') view.dispatch(view.state.tr.insertText('编辑'));
      const grip = root.querySelector<HTMLElement>('.ds-table-col-resizer')!;
      press(grip, 'ArrowRight');
      const before = view.state;
      expect(columnWidth(root)).toBe('156px');
      const release = vi.fn();
      grip.releasePointerCapture = release;
      grip.hasPointerCapture = () => true;
      expect(pointer(grip, 'pointerdown', 156)).toBe(true);
      pointer(window, 'pointermove', 222);
      expect(columnWidth(root)).toBe('222px');
      expect(grip.getAttribute('aria-valuenow')).toBe('222');
      pointer(window, 'pointercancel', 0, 'mouse', 12);
      expect(grip.dataset.dragging).toBe('true');
      if (action === 'pointercancel') pointer(window, 'pointercancel', 0);
      if (action === 'Escape') expect(press(view.dom, 'Escape')).toBe(true);
      if (action === 'undo') expect(undo(view.state, view.dispatch)).toBe(true);
      if (action === 'readonly') crepe.setReadonly(true);
      if (action === 'destroy') await dispose();
      if (action === 'switch') {
        const other = await mount(table, 'other-note');
        other.view.focus();
        expect(columnWidth(other.root)).toBe('');
      }
      if (action === 'insert' || action === 'replace') {
        const fresh = crepe.editor.ctx.get(parserCtx)(table.replace('章节', '新表'))!.firstChild!;
        const end = action === 'replace' ? before.doc.firstChild!.nodeSize : 0;
        view.dispatch(view.state.tr.replaceWith(0, end, fresh));
      }
      expect(release).toHaveBeenCalledWith(1);
      expect(grip.dataset.dragging).toBeUndefined();
      pointer(window, 'pointermove', 334);
      pointer(window, 'pointerup', 350);
      if (action === 'destroy') {
        expect(columnWidth((await mount(table, noteId)).root)).toBe('156px');
      } else if (action === 'insert' || action === 'replace') {
        expect(columnWidth(root)).toBe('');
        expect(view.state.doc.firstChild!.firstChild!.firstChild!.attrs.colwidth).toBeNull();
        if (action === 'insert') expect(columnWidth(root, 0, 1)).toBe('156px');
      } else {
        expect(columnWidth(root)).toBe('156px');
        expect(view.state.doc.firstChild!.firstChild!.firstChild!.attrs.colwidth).toEqual([156]);
        if (action === 'undo') {
          expect(view.state.doc.textContent).not.toContain('编辑');
          expect(redo(view.state, view.dispatch)).toBe(true);
          expect(view.state.doc.eq(before.doc)).toBe(true);
        } else {
          expect(view.state.doc.eq(before.doc)).toBe(true);
          expect(view.state.selection.eq(before.selection)).toBe(true);
          expect(undoDepth(view.state)).toBe(undoDepth(before));
        }
      }
    },
  );

  it('keeps the column width and separator with its header during insert, delete and history', async () => {
    const { view, root, crepe } = await mount(table, 'width-structure');
    const commands = crepe.editor.ctx.get(commandsCtx);
    putCaretInCell(view, 1, 0);
    press(root.querySelectorAll<HTMLElement>('.ds-table-col-resizer')[1], 'ArrowRight');
    const check = (index: number) => {
      const header = view.state.doc.firstChild!.firstChild!;
      expect(header.child(index).textContent).toBe('Criteria');
      expect(header.child(index).attrs.colwidth).toEqual([156]);
      expect(columnWidth(root, index)).toBe('156px');
      const grips = root.querySelectorAll('.ds-table-col-resizer');
      expect(grips).toHaveLength(header.childCount);
      expect(grips[index].getAttribute('aria-valuenow')).toBe('156');
      for (let i = 0; i < header.childCount; i++) if (i !== index) expect(columnWidth(root, i)).toBe('');
    };
    check(1);
    commands.call(addColBeforeCommand.key);
    check(2);
    expect(undo(view.state, view.dispatch)).toBe(true);
    check(1);
    expect(redo(view.state, view.dispatch)).toBe(true);
    check(2);
    view.dispatch(view.state.tr.setSelection(new CellSelection(cellAt(view, 1, 0), cellAt(view, 0, 0))));
    commands.call(deleteSelectedCellsCommand.key);
    check(1);
    expect(undo(view.state, view.dispatch)).toBe(true);
    check(2);
  });

  it('keeps separator keys out of the document and announces regular and fine steps in both languages', async () => {
    const lang = i18next.language ?? 'zh-CN';
    await i18next.init({ lng: 'zh-CN', resources: { 'zh-CN': { notes: zh }, 'en-US': { notes: en } } });
    try {
      const { view, root, markdown } = await mount(table, 'bilingual-resize');
      putCaretInCell(view, 1, 1);
      const grip = root.querySelector<HTMLElement>('[role="separator"]')!;
      const before = view.state;
      const initial = markdown();
      grip.focus();
      expect(grip.getAttribute('aria-label')).toBe('第 1 列宽度');
      expect(grip.getAttribute('aria-orientation')).toBe('vertical');
      expect(press(grip, 'ArrowRight')).toBe(true);
      expect(grip.getAttribute('aria-valuetext')).toBe('156 像素');
      await i18next.changeLanguage('en-US');
      expect(grip.getAttribute('aria-label')).toBe('Column 1 width');
      for (const [key, shiftKey, width] of [
        ['ArrowLeft', true, 155], ['ArrowRight', true, 156], ['Home', false, 64],
        ['ArrowLeft', false, 64], ['End', false, 960], ['ArrowRight', true, 960],
      ] as const) {
        expect(press(grip, key, { shiftKey })).toBe(true);
        expect(grip.getAttribute('aria-valuenow')).toBe(String(width));
        expect(grip.getAttribute('aria-valuetext')).toBe(`${width} pixels`);
        expect(columnWidth(root)).toBe(`${width}px`);
        expect(document.activeElement).toBe(grip);
      }
      for (const key of ['Tab', 'Enter', 'Backspace', 'Delete']) expect(press(grip, key)).toBe(false);
      expect(press(grip, 'Escape')).toBe(true);
      expect(view.hasFocus()).toBe(true);
      expect(markdown()).toBe(initial);
      expect(view.state.selection.eq(before.selection)).toBe(true);
      expect(undoDepth(view.state)).toBe(undoDepth(before));
    } finally {
      await i18next.changeLanguage(lang);
    }
  });
});

describe('mobile table commands with real Crepe state', () => {
  const actions = (crepe: Crepe) => buildMobileEditorCommands({ getCrepe: () => crepe } as CrepeEditorApi);

  it.each(['header', 'rectangle', 'only column'])('guards %s in both command availability and the action', async mode => {
    const input = mode === 'only column' ? '| Heading |\n| --- |\n| 内容 |' : table + '\n| 保留 | End |';
    const { view, crepe, markdown } = await mount(input + '\n\n尾段');
    const commands = actions(crepe);
    if (mode === 'rectangle') {
      view.dispatch(view.state.tr.setSelection(new CellSelection(cellAt(view, 1, 0), cellAt(view, 0, 1))));
    } else putCaretInCell(view, mode === 'only column' ? 1 : 0, 0);
    const before = view.state;
    expect(commands.isInTable!()).toBe(true);
    expect(commands.canExecute!(mode === 'only column' ? 'table-del-col' : 'table-del-row')).toBe(false);
    if (mode === 'only column') commands.deleteTableColumn!();
    else commands.deleteTableRow!();
    expect(view.state.doc.eq(before.doc)).toBe(true);
    expect(view.state.selection.eq(before.selection)).toBe(true);
    expect(undoDepth(view.state)).toBe(undoDepth(before));
    expect(values((await mount(markdown())).view)).toEqual(values(view));
  });

  it.each([1, 2])('keeps focus in the table after deleting body row %i above a following paragraph', async row => {
    const { view, crepe, markdown } = await mount(table + (row === 2 ? '\n| 新 | Last |' : '') + '\n\n尾段');
    putCaretInCell(view, row, 1);
    const commands = actions(crepe);
    const before = view.state;
    expect(commands.canExecute!('table-del-row')).toBe(true);
    commands.deleteTableRow!();
    expect(view.hasFocus()).toBe(true);
    expect(view.state.selection.from).toBe(cellAt(view, 1, 1).pos + 2);
    expect(commands.isInTable!()).toBe(true);
    const expected = [['章节', 'Criteria'], row === 2 ? ['原文', '初值'] : ['', '']];
    expect(values(view)).toEqual(expected);
    const reopened = await mount(markdown());
    expect(values(reopened.view)).toEqual(expected);
    expect(reopened.view.state.doc.lastChild?.textContent).toBe('尾段');
    expect(undoDepth(view.state)).toBe(undoDepth(before) + 1);
    expect(undo(view.state, view.dispatch)).toBe(true);
    expect(view.state.doc.eq(before.doc)).toBe(true);
    expect(view.state.selection.eq(before.selection)).toBe(true);
    expect(redo(view.state, view.dispatch)).toBe(true);
    expect(values(view)).toEqual(expected);
  });
});

describe('Crepe row and column handles', () => {
  const larger = table + '\n| 保留 | End |';
  const rowButton = '[data-role="row-drag-handle"] button';
  const colButtons = '[data-role="col-drag-handle"] button';

  it.each(['row', 'column'])('adds a %s at the hovered edge and returns keyboard focus to the editor', async kind => {
    const { view, root, markdown } = await mount(larger + '\n\n尾段');
    const before = view.state;
    const col = kind === 'column';
    const pos = cellAt(view, 1, 0).pos;
    const target = root.querySelector<HTMLElement>('table.children td')!;
    target.getBoundingClientRect = () => new DOMRect(40, 80, 80, 40);
    const coords = vi.spyOn(view, 'posAtCoords').mockReturnValue({ inside: pos + 1, pos: pos + 2 });
    target.dispatchEvent(new MouseEvent('pointermove', {
      clientX: col ? 120 : 80, clientY: col ? 100 : 120, bubbles: true,
    }));
    await new Promise(requestAnimationFrame);
    coords.mockRestore();
    const add = root.querySelector<HTMLButtonElement>(`[data-role="${col ? 'y' : 'x'}-line-drag-handle"] button`)!;
    expect(add.parentElement!.dataset.show).toBe('true');
    add.focus();
    expect(press(add, 'Enter')).toBe(false);
    add.click();
    await new Promise(requestAnimationFrame);
    expect(view.hasFocus()).toBe(true);
    expect(view.state.selection).toBeInstanceOf(CellSelection);
    const expected = col
      ? [['章节', '', 'Criteria'], ['原文', '', '初值'], ['保留', '', 'End']]
      : [['章节', 'Criteria'], ['原文', '初值'], ['', ''], ['保留', 'End']];
    expect(values(view)).toEqual(expected);
    const reopened = await mount(markdown());
    expect(values(reopened.view)).toEqual(expected);
    expect(reopened.view.state.doc.lastChild?.textContent).toBe('尾段');
    expect(undoDepth(view.state)).toBe(undoDepth(before) + 1);
    expect(undo(view.state, view.dispatch)).toBe(true);
    expect(view.state.doc.eq(before.doc)).toBe(true);
    expect(redo(view.state, view.dispatch)).toBe(true);
    expect(values(view)).toEqual(expected);
  });

  it.each(['row', 'column', 'align'])('rejects stale %s actions from a second table', async action => {
    const { view, root } = await mount(larger + '\n\n' + larger);
    const row = action === 'row';
    view.dispatch(view.state.tr.setSelection(new CellSelection(
      cellAt(view, row ? 1 : 2, 1), cellAt(view, row ? 1 : 0, row ? 0 : 1),
    )));
    const before = view.state;
    const second = root.querySelectorAll('.milkdown-table-block')[1];
    const button = second.querySelectorAll<HTMLButtonElement>(row ? rowButton : colButtons)[action === 'column' ? 3 : 0];
    pointer(button, 'pointerdown', 0, 'touch');
    await new Promise(requestAnimationFrame);
    expect(view.state.doc.eq(before.doc)).toBe(true);
    expect(view.state.selection.eq(before.selection)).toBe(true);
    expect(undoDepth(view.state)).toBe(undoDepth(before));
  });

  it.each(['row', 'column', 'align'])('activates a named %s control once by keyboard without inserting a paragraph', async action => {
    const { view, root, markdown } = await mount(larger + '\n\n尾段');
    const row = action === 'row';
    view.dispatch(view.state.tr.setSelection(new CellSelection(
      cellAt(view, row ? 1 : 2, 1), cellAt(view, row ? 1 : 0, row ? 0 : 1),
    )));
    const before = view.state;
    const button = root.querySelectorAll<HTMLButtonElement>(row ? rowButton : colButtons)[action === 'column' ? 3 : 0];
    expect(button.getAttribute('aria-label')).toBeTruthy();
    button.focus();
    expect(press(button, 'Enter')).toBe(false);
    // jsdom leaves the browser's native keyboard click to the test.
    button.click();
    expect(view.hasFocus()).toBe(true);
    const reopened = await mount(markdown());
    for (const editor of [view, reopened.view]) {
      expect(editor.state.doc.childCount).toBe(2);
      expect(editor.state.doc.lastChild?.textContent).toBe('尾段');
      if (row) expect(values(editor)).toEqual([['章节', 'Criteria'], ['保留', 'End']]);
      else if (action === 'column') expect(values(editor)).toEqual([['章节'], ['原文'], ['保留']]);
      else {
        expect(values(editor)).toEqual([['章节', 'Criteria'], ['原文', '初值'], ['保留', 'End']]);
        editor.state.doc.firstChild!.forEach(r => expect(r.child(1).attrs.alignment).toBe('left'));
      }
    }
    expect(undoDepth(view.state)).toBe(undoDepth(before) + 1);
    expect(undo(view.state, view.dispatch)).toBe(true);
    expect(view.state.doc.eq(before.doc)).toBe(true);
    expect(view.state.selection.eq(before.selection)).toBe(true);
  });
});
