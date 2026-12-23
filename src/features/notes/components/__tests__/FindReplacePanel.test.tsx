import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Schema } from '@milkdown/prose/model';
import { EditorState, type Transaction } from '@milkdown/prose/state';
import type { CrepeEditorApi } from '@/components/crepe/types';
import { BACK_PRIORITY, handleAndroidBack, registerBackHandler } from '@/app/navigation/androidBackCoordinator';

import { FindReplacePanel } from '../FindReplacePanel';
import { bindSearchQuery, searchLocations } from '@/dstu/searchLocations';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, defaultValue?: string | { defaultValue?: string }) => {
      const table: Record<string, string> = {
        'notes:findReplace.panelLabel': '查找和替换',
        'notes:findReplace.findLabel': '查找',
        'notes:findReplace.replaceLabel': '替换为',
        'notes:findReplace.showReplace': '展开替换',
        'notes:findReplace.hideReplace': '收起替换',
        'notes:findReplace.prev': '上一个 (Shift+Enter)',
        'notes:findReplace.next': '下一个 (Enter)',
        'notes:findReplace.noMatch': '无匹配结果',
        'common:close': '关闭',
      };
      if (table[key]) return table[key];
      if (typeof defaultValue === 'string') return defaultValue;
      if (defaultValue && typeof defaultValue === 'object' && defaultValue.defaultValue) {
        return defaultValue.defaultValue;
      }
      return key;
    },
  }),
}));

function createEditor(windowed = false) {
  const schema = new Schema({
    nodes: {
      doc: { content: 'paragraph+' },
      paragraph: { content: 'text*' },
      text: {},
    },
  });
  const view = {
    state: EditorState.create({
      schema,
      doc: schema.node('doc', null, [schema.node('paragraph', null, schema.text('cat cat'))]),
    }),
    dispatch: vi.fn((tr: Transaction) => { view.state = view.state.apply(tr); }),
    updateState: vi.fn((state: EditorState) => { view.state = state; }),
    domAtPos: () => ({ node: document.createElement('p'), offset: 0 }),
  };
  const api = {
    getCrepe: () => ({ editor: { action: (run: (ctx: unknown) => void) => run({ get: () => view }) } }),
    isDocumentWindowed: () => windowed,
    getFullDocument: () => ({ noteId: 'test', revision: 1, markdown: view.state.doc.textContent }),
    materializeFullDocument: async () => { windowed = false; },
    applyFullDocumentTransaction: async (tr: Transaction) => { view.dispatch(tr); },
  } as unknown as CrepeEditorApi;
  return { api, view };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
});

describe('FindReplacePanel accessibility', () => {
  it('reveals the active match in the editor on input and navigation without waiting for a resize', () => {
    const { api, view } = createEditor();
    const dom = document.createElement('div');
    Object.assign(view, { dom });
    const hit = dom.appendChild(document.createElement('span'));
    hit.className = 'notes-search-match--active';
    const reveal = vi.fn(() => true);
    render(<FindReplacePanel editorApi={api} onClose={vi.fn()} onRevealMatch={reveal} />);
    const field = screen.getByLabelText('查找');
    field.focus();
    fireEvent.change(field, { target: { value: 'cat' } });
    expect(screen.getByText('1/2')).toBeVisible();
    expect(reveal).toHaveBeenCalledWith(hit);
    expect(field).toHaveFocus();
    reveal.mockClear();
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(screen.getByText('2/2')).toBeVisible();
    expect(reveal).toHaveBeenCalledWith(hit);
    expect(field).toHaveFocus();
  });

  it('withdraws the replacement undo action when the document acquires newer edits', async () => {
    const { api, view } = createEditor();
    const dom = document.createElement('div');
    Object.assign(view, { dom });
    render(<FindReplacePanel editorApi={api} initialQuery="cat" onClose={vi.fn()} />);
    await act(async () => { await vi.runAllTimersAsync(); });
    fireEvent.click(screen.getByRole('button', { name: '展开替换' }));
    fireEvent.change(screen.getByLabelText('替换为'), { target: { value: 'dog' } });
    await act(async () => { fireEvent.click(screen.getByText('notes:findReplace.replaceAll')); });
    expect(view.state.doc.textContent).toBe('dog dog');
    expect(screen.getByText('notes:findReplace.undoReplace')).toBeVisible();
    expect(screen.getByRole('button', { name: 'notes:findReplace.undoReplace' })).toBeEnabled();
    expect(screen.getByText('0/0')).toBeVisible();
    expect(screen.getByLabelText('查找')).toHaveValue('cat');
    act(() => {
      view.dispatch(view.state.tr.insertText('New ', 1));
      dom.dispatchEvent(new CustomEvent('notes-search-document-changed'));
    });
    expect(screen.queryByText('notes:findReplace.undoReplace')).toBeNull();
    expect(view.state.doc.textContent).toBe('New dog dog');
  });

  it('leaves undo and redo in the find field to the browser', () => {
    const { api } = createEditor();
    render(<FindReplacePanel editorApi={api} onClose={vi.fn()} />);
    const field = screen.getByLabelText('查找');
    field.focus();
    fireEvent.change(field, { target: { value: 'abc' } });
    expect(fireEvent.keyDown(field, { key: 'z', metaKey: true })).toBe(true);
    expect(fireEvent.keyDown(field, { key: 'y', ctrlKey: true })).toBe(true);
  });

  it('resolves a preview by its context after an extra match was added in the draft', async () => {
    const { api } = createEditor();
    const { rerender } = render(<FindReplacePanel editorApi={api} initialQuery="cat" readFirst
      initialMatch={{ index: 0, before: 'cat ', after: '' }} onClose={vi.fn()} />);
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(screen.getByText('2/2')).toBeVisible();
    expect(screen.getByRole('textbox', { name: '查找' })).not.toHaveFocus();
    rerender(<FindReplacePanel editorApi={api} initialQuery="cat" readFirst
      initialMatch={{ index: 0, before: '', after: ' cat' }} onClose={vi.fn()} />);
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(screen.getByText('1/2')).toBeVisible();
  });

  it.each([
    ['信息熵', '## 第 12 章：信息熵', '第 12 章：信息熵'],
    ['Entropy', '这里用 **Entropy** 表示信息熵。', '这里用 Entropy 表示信息熵。'],
    ['Entropy', '- 复习 Entropy 练习。', '复习 Entropy 练习。'],
    ['Entropy', '行内代码 `Entropy` 函数。', '行内代码 Entropy 函数。'],
    ['Entropy', '计算 2 * Entropy * 3。', '计算 2 * Entropy * 3。'],
    ['Entropy', '保留 \\*Entropy\\* 符号。', '保留 *Entropy* 符号。'],
  ])('resolves %s at the second rendered passage of %s', async (query, source, rendered) => {
    const { api, view } = createEditor();
    const schema = view.state.schema;
    const paragraph = (text: string) => schema.node('paragraph', null, schema.text(text));
    view.state = EditorState.create({ schema, doc: schema.node('doc', null, [paragraph('first ' + query), paragraph(rendered)]) });
    const [before, after] = source.split(query);
    render(<FindReplacePanel editorApi={api} initialQuery={query}
      initialMatch={{ index: 1, before, after }} onClose={vi.fn()} />);
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(screen.getByText('2/2')).toBeVisible();
    expect(screen.queryByText('notes:findReplace.previewChanged')).toBeNull();
  });

  it.each([
    ['second *Tracepoint* here', ['first Tracepoint here', 'second Tracepoint here'], '2/2', false],
    ['> second Tracepoint here', ['first Tracepoint here', 'second Tracepoint here'], '2/2', false],
    ['## Tracepoint', ['wholly different Tracepoint section'], '1/1', true],
    ['## Tracepoint', ['second Tracepoint here', 'Tracepoint'], '2/2', false],
    ['## Tracepoint', ['Tracepoint', 'Tracepoint'], '1/2', true],
    ['keep \\*Tracepoint\\* here', ['keep Tracepoint here', 'keep *Tracepoint* here'], '2/2', false],
    ['keep \\*\\*Tracepoint\\*\\* here', ['keep Tracepoint here', 'keep **Tracepoint** here'], '2/2', false],
    ['2*Tracepoint*3', ['2Tracepoint3', '2*Tracepoint*3'], '2/2', false],
  ] as const)('checks the library excerpt %s against the rendered draft %j', async (source, draft, count, warning) => {
    const query = 'Tracepoint';
    const [before, after] = source.split(query);
    const node = bindSearchQuery({
      type: 'note', id: 'n', name: 'n', sourceId: 'n', path: '/n', createdAt: 1, updatedAt: 1,
      metadata: { snippet: source, searchLocations: [
        { snippet: 'first Tracepoint here', offset: 6, before: 'first ', after: ' here' },
        { snippet: source, offset: before.length, before, after },
      ] },
    }, query);
    const location = searchLocations(node)[1];
    if (location?.kind !== 'note') throw new Error('Missing note location');
    const { api, view } = createEditor();
    const schema = view.state.schema;
    const body = draft.map(text => schema.node('paragraph', null, schema.text(text)));
    view.state = EditorState.create({ schema, doc: schema.node('doc', null, body) });
    render(<FindReplacePanel editorApi={api} initialQuery={query}
      initialMatch={location.match} onClose={vi.fn()} />);
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(screen.getByText(count)).toBeVisible();
    expect(Boolean(screen.queryByText('notes:findReplace.previewChanged'))).toBe(warning);
  });

  it.each([
    ['normal_reading_answers.pdf', 'normal_reading_answers.pdf'],
    [String.raw`normal\_reading\_answers.pdf`, 'normal_reading_answers.pdf'],
    [String.raw`C:\docs\a\_file`, String.raw`C:\docs\a\_file`],
  ])('opens the rendered library hit for %s with the same query and position', async (query, visible) => {
    const snippet = 'Check ' + visible;
    const node = bindSearchQuery({
      type: 'note', id: 'n', name: 'n', sourceId: 'n', path: '/n', createdAt: 1, updatedAt: 1,
      metadata: { snippet, searchLocations: [{ snippet, offset: 6, before: 'Check ', after: '' }] },
    }, query);
    const location = searchLocations(node)[0];
    if (location?.kind !== 'note') throw new Error('Missing note location');
    expect(location.query).toBe(visible);
    expect(location.snippet).toBe(snippet);
    const { api, view } = createEditor();
    const schema = view.state.schema;
    view.state = EditorState.create({ schema, doc: schema.node('doc', null, [
      schema.node('paragraph', null, schema.text(snippet)),
    ]) });
    render(<FindReplacePanel editorApi={api} initialQuery={location.query}
      initialMatch={location.match} onClose={vi.fn()} />);
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(screen.getByText('1/1')).toBeVisible();
    expect(screen.queryByText('notes:findReplace.previewChanged')).toBeNull();
  });

  it('does not claim to identify a saved occurrence when two contexts match', async () => {
    const { api, view } = createEditor();
    const schema = view.state.schema;
    const repeated = schema.node('paragraph', null, schema.text('a cat.'));
    view.state = EditorState.create({ schema, doc: schema.node('doc', null, [repeated, repeated]) });
    render(<FindReplacePanel editorApi={api} initialQuery="cat"
      initialMatch={{ index: 1, before: 'a ', after: '.' }} onClose={vi.fn()} />);
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(screen.getByText('1/2')).toBeVisible();
    expect(screen.getByText('notes:findReplace.previewChanged')).toBeVisible();
  });

  it('treats different Markdown whitespace as the same preview context', async () => {
    const { api } = createEditor();
    render(<FindReplacePanel editorApi={api} initialQuery="cat" readFirst
      initialMatch={{ index: 0, before: 'cat   ', after: '' }} onClose={vi.fn()} />);
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(screen.getByText('2/2')).toBeVisible();
    expect(screen.queryByText('notes:findReplace.previewChanged')).toBeNull();
  });

  it('announces a context mismatch instead of jumping to an unverified ordinal', async () => {
    const { api } = createEditor();
    render(<FindReplacePanel editorApi={api} initialQuery="cat" readFirst
      initialMatch={{ index: 1, before: 'removed ', after: '' }} onClose={vi.fn()} />);
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(screen.getByText('1/2')).toBeVisible();
    expect(screen.getByText('notes:findReplace.previewChanged')).toBeVisible();
  });

  it('opens a library hit without stealing focus or losing the match on close', async () => {
    const { api, view } = createEditor();
    const parent = document.createElement('div');
    Object.defineProperty(parent, 'scrollHeight', { value: 1200 });
    const dom = parent.appendChild(document.createElement('div'));
    Object.assign(view, { dom });
    const { unmount } = render(<FindReplacePanel editorApi={api} initialQuery="cat" readFirst onClose={vi.fn()} />);
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(screen.getByRole('textbox', { name: '查找' })).not.toHaveFocus();
    expect(screen.getByText('1/2')).toBeVisible();
    parent.scrollTop = 750;
    unmount();
    expect(parent.scrollTop).toBe(750);
  });

  it('collapses replace along with the narrow search options, preserving the query', () => {
    render(<FindReplacePanel editorApi={null} initialQuery="cat" onClose={vi.fn()} />);
    const options = screen.getByRole('button', { name: '查找选项' });
    fireEvent.click(options);
    fireEvent.click(screen.getByRole('button', { name: '展开替换' }));
    fireEvent.click(options);
    expect(options).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('textbox', { name: '替换为' })).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: '查找' })).toHaveValue('cat');
  });

  it('provides names for the search region, inputs, and icon-only controls', () => {
    const onClose = vi.fn();
    render(<FindReplacePanel editorApi={null} onClose={onClose} />);

    expect(screen.getByRole('search', { name: '查找和替换' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: '查找' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '上一个 (Shift+Enter)' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '下一个 (Enter)' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: '展开替换' }));
    expect(screen.getByRole('textbox', { name: '替换为' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '收起替换' })).toHaveAttribute('aria-expanded', 'true');

    // 关闭走退场动画：先标记 closing，延时后回调 onClose
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(screen.getByRole('search', { name: '查找和替换' })).toHaveAttribute('data-state', 'closing');
    act(() => {
      vi.runAllTimers();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders as an inline top bar (not a floating corner card)', () => {
    render(<FindReplacePanel editorApi={null} onClose={vi.fn()} />);
    const panel = screen.getByRole('search', { name: '查找和替换' });
    // Inline under the editor chrome (border-b), not a floating absolute card.
    expect(panel.className).toContain('relative');
    expect(panel.className).toContain('border-b');
    expect(panel.className).toContain('ui-drop-in');
  });
});

describe('FindReplacePanel empty state', () => {
  it('shows 0/0 for empty results (not a stale 1/1)', () => {
    render(<FindReplacePanel editorApi={null} onClose={vi.fn()} />);
    const input = screen.getByRole('textbox', { name: '查找' });
    fireEvent.change(input, { target: { value: 'nothing' } });
    expect(screen.getByText('0/0')).toBeInTheDocument();
    expect(screen.getByTitle('无匹配结果')).toBeInTheDocument();
    expect(input).toHaveAttribute('aria-invalid', 'false');
  });
});

describe('FindReplacePanel regex mode', () => {
  it('exposes a regex toggle with pressed state', () => {
    render(<FindReplacePanel editorApi={null} onClose={vi.fn()} />);
    const toggle = screen.getByRole('button', { name: '使用正则表达式' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows invalid-regex feedback for broken patterns', () => {
    render(<FindReplacePanel editorApi={null} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '使用正则表达式' }));
    const input = screen.getByRole('textbox', { name: '查找' });
    fireEvent.change(input, { target: { value: '([' } });
    expect(screen.getByText('无效正则表达式')).toBeInTheDocument();
    expect(input).toHaveAttribute('aria-invalid', 'true');

    // 合法正则后恢复为常规无匹配提示（editorApi 为 null 时恒为 0 匹配）
    fireEvent.change(input, { target: { value: 'a+' } });
    expect(screen.queryByText('无效正则表达式')).not.toBeInTheDocument();
    expect(screen.getByText('0/0')).toBeInTheDocument();
    expect(input).toHaveAttribute('aria-invalid', 'false');
  });
});

describe('FindReplacePanel search scope', () => {
  it('materializes the document before describing whole draft matches', async () => {
    const { api } = createEditor(true);
    render(<FindReplacePanel editorApi={api} onClose={vi.fn()} initialQuery="cat" />);
    await act(async () => {});
    expect(screen.getByText('1/2')).toBeInTheDocument();
    const scope = '范围：当前笔记完整草稿；不跨段落或内嵌对象匹配。';
    expect(screen.getByText(scope)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: '查找' })).toHaveAccessibleDescription(scope);
    fireEvent.click(screen.getByRole('button', { name: '展开替换' }));
    expect(screen.getByRole('textbox', { name: '替换为' })).toHaveAccessibleDescription(scope);

    fireEvent.change(screen.getByRole('textbox', { name: '查找' }), { target: { value: 'missing' } });
    expect(screen.getByTitle('无匹配结果')).toBeInTheDocument();
  });

  it('describes the full draft search contract', () => {
    render(<FindReplacePanel editorApi={null} onClose={vi.fn()} />);
    expect(screen.getByRole('textbox', { name: '查找' })).toHaveAccessibleDescription(
      '范围：当前笔记完整草稿；不跨段落或内嵌对象匹配。',
    );
  });
});

describe('FindReplacePanel focusSignal', () => {
  it('re-focuses and selects the find input when focusSignal changes', () => {
    const { rerender } = render(
      <FindReplacePanel editorApi={null} onClose={vi.fn()} focusSignal={0} />,
    );
    const input = screen.getByRole('textbox', { name: '查找' }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'abc' } });
    input.blur();
    expect(document.activeElement).not.toBe(input);

    rerender(<FindReplacePanel editorApi={null} onClose={vi.fn()} focusSignal={1} />);
    expect(document.activeElement).toBe(input);
  });
});

describe('FindReplacePanel keyboard', () => {
  it.each([
    { isComposing: true },
    { isComposing: false, keyCode: 229 },
  ])('does not navigate, replace, close or consume editor shortcuts during composition (%j)', async (composition) => {
    const { api, view } = createEditor();
    const onClose = vi.fn();
    render(<FindReplacePanel editorApi={api} onClose={onClose} initialQuery="cat" />);
    fireEvent.click(screen.getByRole('button', { name: '展开替换' }));
    const find = screen.getByRole('textbox', { name: '查找' });
    const replace = screen.getByRole('textbox', { name: '替换为' });
    fireEvent.change(replace, { target: { value: 'dog' } });
    view.dispatch.mockClear();

    for (const input of [find, replace]) {
      for (const key of ['ArrowDown', 'ArrowUp', 'Enter', 'Escape', 'F3']) {
        expect(fireEvent.keyDown(input, { key, ...composition })).toBe(true);
      }
      for (const key of ['Enter', 'f', 'z', 'y']) {
        expect(fireEvent.keyDown(input, { key, ctrlKey: true, ...composition })).toBe(true);
      }
    }
    expect(screen.getByRole('search')).toHaveAttribute('data-state', 'open');
    expect(screen.getByText('1/2')).toBeInTheDocument();
    expect(view.dispatch).not.toHaveBeenCalled();
    expect(view.state.doc.textContent).toBe('cat cat');
    act(() => { vi.runAllTimers(); });
    expect(onClose).not.toHaveBeenCalled();

    // Normal keys remain actionable once composition has ended.
    fireEvent.keyDown(find, { key: 'Enter' });
    expect(screen.getByText('2/2')).toBeInTheDocument();
    fireEvent.keyDown(find, { key: 'Enter', shiftKey: true });
    expect(screen.getByText('1/2')).toBeInTheDocument();
    await act(async () => { fireEvent.keyDown(replace, { key: 'Enter' }); });
    expect(view.state.doc.textContent).toBe('dog cat');
    await act(async () => { fireEvent.keyDown(replace, { key: 'Enter', ctrlKey: true }); });
    expect(view.state.doc.textContent).toBe('dog dog');
    fireEvent.keyDown(replace, { key: 'Escape' });
    act(() => { vi.runAllTimers(); });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes with exit transition on Escape from the find input', () => {
    const onClose = vi.fn();
    render(<FindReplacePanel editorApi={null} onClose={onClose} />);
    fireEvent.keyDown(screen.getByRole('textbox', { name: '查找' }), { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    act(() => {
      vi.runAllTimers();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('intercepts F3 / Shift+F3 at document level without throwing when editor is absent', () => {
    render(<FindReplacePanel editorApi={null} onClose={vi.fn()} />);
    expect(() => {
      fireEvent.keyDown(document, { key: 'F3' });
      fireEvent.keyDown(document, { key: 'F3', shiftKey: true });
    }).not.toThrow();
  });

  it('consumes Android hardware back at overlay priority before note view back handler', () => {
    const onClose = vi.fn();
    const viewBack = vi.fn(() => true);
    const unregisterView = registerBackHandler(viewBack, BACK_PRIORITY.view);

    try {
      render(<FindReplacePanel editorApi={null} onClose={onClose} />);
      act(() => {
        expect(handleAndroidBack()).toBe(true);
      });
      expect(viewBack).not.toHaveBeenCalled();
      expect(screen.getByRole('search', { name: '查找和替换' })).toHaveAttribute('data-state', 'closing');

      act(() => {
        vi.runAllTimers();
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      unregisterView();
    }
  });
});

describe('live search and replacement ownership', () => {
  function showReplacement(api: CrepeEditorApi, replacement = 'dog') {
    const panel = render(<FindReplacePanel editorApi={api} initialQuery="cat" onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '展开替换' }));
    const input = screen.getByLabelText('替换为');
    fireEvent.change(input, { target: { value: replacement } });
    return { ...panel, input };
  }

  it('advances past the inserted text when the replacement includes the query', async () => {
    const { api, view } = createEditor();
    const { input } = showReplacement(api, 'cats');
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    expect(screen.getByText('2/2')).toBeVisible();
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    expect(view.state.doc.textContent).toBe('cats cats');
  });

  it('does not replace while an IME is open even when Enter lacks the composing flag', async () => {
    const { api, view } = createEditor();
    const { input } = showReplacement(api);
    fireEvent.compositionStart(input);
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    expect(view.state.doc.textContent).toBe('cat cat');
    fireEvent.compositionEnd(input);
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    expect(view.state.doc.textContent).toBe('dog cat');
  });

  it('does not execute keyboard replacement after cancelling a pending search', async () => {
    const { api, view } = createEditor(true);
    Object.assign(api, { materializeFullDocument: () => new Promise<void>(() => {}) });
    const { input } = showReplacement(api);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.getByText('notes:findReplace.replaceAll')).toBeDisabled();
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true }); });
    expect(view.state.doc.textContent).toBe('cat cat');
    expect(screen.getByRole('search')).toHaveAttribute('aria-busy', 'false');
  });

  it('leaves an inactive pane and its shortcuts alone', () => {
    const { api } = createEditor();
    render(<><input aria-label="active" autoFocus /><div data-notes-pane data-focused="false">
      <FindReplacePanel editorApi={api} initialQuery="cat" onClose={vi.fn()} />
    </div></>);
    const active = screen.getByLabelText('active');
    expect(active).toHaveFocus();
    expect(fireEvent.keyDown(active, { key: 'F3' })).toBe(true);
  });

  it('never displays the prior editor’s delayed undo or completion in a new editor', async () => {
    const first = createEditor();
    const second = createEditor();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    Object.assign(first.api, { applyFullDocumentTransaction: async (tr: Transaction) => {
      first.view.dispatch(tr);
      await pending;
    } });
    const { input, rerender } = showReplacement(first.api);
    fireEvent.keyDown(input, { key: 'Enter' });
    rerender(<FindReplacePanel editorApi={second.api} initialQuery="cat" onClose={vi.fn()} />);
    await act(async () => { finish(); await pending; });
    expect(screen.queryByRole('button', { name: 'notes:findReplace.undoReplace' })).toBeNull();
    expect(second.view.state.doc.textContent).toBe('cat cat');
    expect(screen.getByText('1/2')).toBeVisible();
  });
});
