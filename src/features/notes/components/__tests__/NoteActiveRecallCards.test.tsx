import React from 'react';
import { Crepe, CrepeFeature } from '@milkdown/crepe';
import { editorViewCtx } from '@milkdown/kit/core';
import { history, redo, undo, undoDepth } from '@milkdown/prose/history';
import { Schema } from '@milkdown/prose/model';
import { EditorState } from '@milkdown/prose/state';
import { EditorView } from '@milkdown/prose/view';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { setupMilkdownTimers } from '@/components/crepe/__tests__/milkdownTimers';
import { handleAndroidBack } from '@/app/navigation/androidBackCoordinator';
import { applyCrepePlugins } from '@/components/crepe/plugins';
import { createHighlightProsePlugin } from '@/components/crepe/plugins/highlight';
import { createInlineCardsProsePlugin } from '@/components/crepe/plugins/inlineCards';
import { NoteActiveRecallBar } from '../NoteActiveRecallBar';

setupMilkdownTimers();

beforeAll(() => {
  // jsdom omits Range geometry used by PM selection scrolling and Crepe's virtual cursor.
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*', toDOM: () => ['p', 0] },
    text: { group: 'inline' },
  },
  marks: {
    inlineCode: { toDOM: () => ['code', 0] },
    strong: { toDOM: () => ['strong', 0] },
  },
});
const paragraph = (text: string) => schema.node('paragraph', null, schema.text(text));
const surfaces: EditorView[] = [];
function createSurface(...lines: string[]) {
  const host = document.body.appendChild(document.createElement('div'));
  const view = new EditorView(host, {
    state: EditorState.create({
      doc: schema.node('doc', null, lines.map(paragraph)),
      plugins: [history(), createInlineCardsProsePlugin({ noteId: 'note' }), createHighlightProsePlugin()],
    }),
  });
  surfaces.push(view);
  return { view, host };
}

function bar(host: HTMLElement, id = 'note') {
  return <NoteActiveRecallBar active containerRef={{ current: host }} noteId={id} onExit={vi.fn()} />;
}
function buttons(root: HTMLElement) {
  return Array.from(root.querySelectorAll<HTMLElement>('.ds-recall-masked[role="button"]'));
}
function maskedText(root: HTMLElement) {
  return Array.from(root.querySelectorAll('.ds-recall-masked')).map(el => el.textContent).join('');
}

afterEach(() => {
  cleanup();
  for (const view of surfaces.splice(0)) {
    const host = view.dom.parentElement;
    view.destroy();
    host?.remove();
  }
});

describe('inline cards in active recall', () => {
  it('uses Crepe answer ranges, keeps prompts/hints and serializes the same note after practice', async () => {
    const host = document.body.appendChild(document.createElement('div'));
    const crepe = new Crepe({
      root: host,
      defaultValue: [
        '==重点==',
        '这是{{c1::答案::提示}}，还有 {{答案}}。',
        '问题 >> 回答',
        '甲 >> **同名**\n乙 >> _同名_',
        '🧠 $x^2$ 和 `a >> b` >> **粗体**中 *斜体* 与 `代码`',
        '- 列表 {{c1::**嵌套**文字::提示}}\n- 问题 >> 回答',
        '> 引用 >> 非题目',
        '只读代码 `{{不可见标记}}` 与 $a>b$',
        '代码 {{c1::`std::vector` 和 **标签**::提示}}',
        '数学 {{c1::算式 $x::y$ 后文::提示}}',
        '问 >> [**嵌套**链接](https://example.invalid "嵌套链接")',
      ].join('\n\n'),
      features: {
        [CrepeFeature.BlockEdit]: false,
        [CrepeFeature.Toolbar]: false,
        [CrepeFeature.LinkTooltip]: false,
        [CrepeFeature.Placeholder]: false,
      },
    });
    applyCrepePlugins(crepe, { automd: false, inlineCards: { noteId: 'note' }, highlight: true });
    await crepe.create();
    const view = crepe.editor.ctx.get(editorViewCtx);
    const initial = view.state.doc;
    const markdown = crepe.getMarkdown();
    const depth = undoDepth(view.state);
    const { unmount } = render(bar(host));
    try {
      crepe.setReadonly(true);
      const paragraphs = Array.from(view.dom.querySelectorAll('p'));
      expect(paragraphs.map(maskedText)).toEqual([
        '重点', '答案答案', '回答', '同名同名', '粗体中 斜体 与 代码', '嵌套文字', '回答', '', '',
        'std::vector 和 标签', expect.stringMatching(/^算式 .* 后文$/), '嵌套链接',
      ]);
      expect(buttons(paragraphs[3])).toHaveLength(2);
      expect(buttons(paragraphs[4])).toHaveLength(1);
      expect(buttons(paragraphs[5])).toHaveLength(1);
      const controls = within(screen.getByTestId('note-active-recall-bar'));
      expect(controls.getByTestId('note-active-recall-progress')).toHaveTextContent('0 / 12');
      expect(paragraphs[10].querySelector('[data-type="math_inline"]')?.closest('.ds-recall-masked')).toBeTruthy();
      const link = paragraphs[11].querySelector('a')!;
      expect(link).not.toHaveAttribute('title');
      expect(link).toHaveAttribute('tabindex', '-1');
      fireEvent.click(paragraphs[5].querySelectorAll('.ds-recall-masked')[1]);
      expect(buttons(paragraphs[5])[0]).toHaveAccessibleName('嵌套文字');
      expect(paragraphs[5].querySelectorAll('.ds-recall-revealed')).toHaveLength(2);
      expect(controls.getByTestId('note-active-recall-progress')).toHaveTextContent('1 / 12');
      fireEvent.click(controls.getByRole('button', { name: '全部揭开' }));
      expect(controls.getByTestId('note-active-recall-progress')).toHaveTextContent('12 / 12');
      expect(buttons(paragraphs[10])[0]).toHaveAttribute('aria-label', '算式 x::y 后文');
      fireEvent.click(controls.getByRole('button', { name: '全部重置' }));
      expect(host.querySelector('.ds-recall-revealed')).toBeNull();
      expect(crepe.getMarkdown()).toBe(markdown);
      unmount();
      crepe.setReadonly(false);
      // Allow PM's delayed DOM observer flush after the readonly transition.
      await act(async () => { await vi.advanceTimersByTimeAsync(40); });
      expect(host.querySelector('a')).toHaveAttribute('title', '嵌套链接');
      expect(host.querySelector('a')).not.toHaveAttribute('tabindex');
      expect(host.querySelector('.ds-recall-masked, [data-recall-group]')).toBeNull();
      expect(view.state.doc.eq(initial)).toBe(true);
      expect(crepe.getMarkdown()).toBe(markdown);
      expect(undoDepth(view.state)).toBe(depth);

      // A second session can be closed immediately before the host is destroyed.
      const reopened = render(bar(host));
      crepe.setReadonly(true);
      expect(screen.getByTestId('note-active-recall-progress')).toHaveTextContent('0 / 12');
      fireEvent.click(buttons(host)[0]);
      reopened.unmount();
      crepe.setReadonly(false);
      expect(view.state.doc.eq(initial)).toBe(true);
      expect(undoDepth(view.state)).toBe(depth);
    } finally {
      unmount();
      await crepe.destroy();
      host.remove();
    }
  });

  it('keeps prompts, hints and delimiters out of nested highlight and cloze exercises', () => {
    const { host } = createSurface(
      '=={{c1::外层::提示}}== 和 {{==答案里==}}',
      '题 >> ==答==与==结论==',
      '==题 >> 高亮答==',
      '原样 \\{{忽略}} 与 {{  正文  }}',
      '熵 {{c2::  熵  ::熵}} 和 {{熵}}',
      'a >>> b',
      '链接 https://example.invalid/?x={{raw}}',
    );
    render(bar(host));
    const paragraphs = Array.from(host.querySelectorAll('p'));
    expect(paragraphs.map(maskedText)).toEqual(['外层答案里', '答与结论', '高亮答', '正文', '熵熵', '', '']);
    expect(buttons(host)).toHaveLength(7);
    fireEvent.click(buttons(paragraphs[1])[0]);
    expect(buttons(paragraphs[1])[0]).toHaveAccessibleName('答与结论');
  });

  it('navigates between exercises in this pane, skips collapsed content and respects IME and Back', async () => {
    const left = createSurface('甲 >> 一', '乙 >> 二', '丙 >> 三');
    const right = createSurface('甲 >> 一');
    const exitLeft = vi.fn();
    const exitRight = vi.fn();
    const collapsed = left.host.querySelectorAll('p')[1];
    collapsed.setAttribute('inert', '');
    const { unmount } = render(<>
      <NoteActiveRecallBar active noteId="a" containerRef={{ current: left.host }} onExit={exitLeft} />
      <NoteActiveRecallBar active noteId="b" containerRef={{ current: right.host }} onExit={exitRight} />
    </>);
    const bars = screen.getAllByTestId('note-active-recall-bar');
    for (const node of bars) {
      vi.spyOn(node, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList);
    }
    const [first, last] = buttons(left.host);
    expect(buttons(left.host)).toHaveLength(2);
    const scroll = vi.fn();
    last.scrollIntoView = scroll;
    fireEvent.click(within(bars[0]).getByRole('button', { name: '上一个' }));
    expect(last).toHaveFocus();
    expect(scroll).toHaveBeenCalledOnce();
    fireEvent.keyDown(last, { key: 'Enter', isComposing: true });
    expect(last).toHaveAttribute('aria-pressed', 'false');
    fireEvent.keyDown(last, { key: 'ArrowDown' });
    expect(first).toHaveFocus();
    expect(buttons(right.host)[0]).toHaveAttribute('aria-pressed', 'false');
    collapsed.removeAttribute('inert');
    await waitFor(() => expect(buttons(left.host)).toHaveLength(3));
    fireEvent.click(within(bars[0]).getByRole('button', { name: '下一个' }));
    expect(buttons(left.host)[1]).toHaveFocus();
    fireEvent.click(within(bars[0]).getByRole('button', { name: '显示 2/3' }));
    expect(buttons(left.host)[1]).toHaveAccessibleName('二');
    expect(left.host.querySelectorAll('.ds-recall-revealed')).toHaveLength(1);
    fireEvent.click(within(bars[0]).getByRole('button', { name: '隐藏 2/3' }));
    expect(buttons(left.host)[1]).toHaveAttribute('aria-pressed', 'false');
    expect(handleAndroidBack()).toBe(true);
    expect(exitLeft).toHaveBeenCalledOnce();
    expect(exitRight).not.toHaveBeenCalled();
    unmount();
    expect(left.view.editable).toBe(true);
  });

  it('attaches to a late editor and releases a replaced editor before the bar closes', async () => {
    const pane = document.body.appendChild(document.createElement('section'));
    const root = pane.appendChild(document.createElement('div'));
    const first = createSurface('问 >> 同名');
    const second = createSurface('问 >> 同名');
    first.view.setProps({ attributes: { role: 'textbox' } });
    const { unmount } = render(<React.StrictMode>{bar(root)}</React.StrictMode>);
    try {
      pane.hidden = true;
      root.append(first.host);
      await act(async () => { await Promise.resolve(); });
      pane.hidden = false;
      expect(buttons(root)).toHaveLength(1);
      fireEvent.click(buttons(root)[0]);
      root.replaceChildren(second.host);
      await act(async () => { await Promise.resolve(); });
      expect(first.view.editable).toBe(true);
      expect(first.view.dom).toHaveAttribute('role', 'textbox');
      expect(first.host.querySelector('[data-recall-group]')).toBeNull();
      expect(buttons(root)[0]).toHaveAttribute('aria-pressed', 'false');
      expect(second.view.editable).toBe(false);
    } finally {
      unmount();
      pane.remove();
    }
    expect(second.view.editable).toBe(true);
  });

  it('defers decoration changes until composition ends and restores the original readonly role', async () => {
    const { view, host } = createSurface('问题 >> 回答');
    view.setProps({ attributes: { role: 'textbox', 'aria-label': '正文' } });
    Object.defineProperty(view, 'composing', { value: true, configurable: true });
    const { unmount } = render(bar(host));
    expect(host.querySelector('[data-recall-group]')).toBeNull();
    view.dispatch(view.state.tr.insert(view.state.doc.content.size, paragraph('这是{{c1::答案}}')));
    Object.defineProperty(view, 'composing', { value: false, configurable: true });
    await act(async () => { view.dom.dispatchEvent(new CompositionEvent('compositionend')); });
    await waitFor(() => expect(buttons(host)).toHaveLength(2));
    expect(view.dom).toHaveAttribute('role', 'document');
    expect(view.editable).toBe(false);
    expect(host.querySelector<HTMLElement>('[data-card-kind]')?.title).not.toMatch(/已同步|synced/i);
    const saved = view.state.doc;
    unmount();
    expect(view.state.doc).toBe(saved);
    expect(view.dom).toHaveAttribute('role', 'textbox');
    expect(view.dom).toHaveAttribute('aria-label', '正文');
    expect(view.editable).toBe(true);
  });

  it('groups one ordinal and formatting fragments without coupling identical answers or panes', () => {
    const left = createSurface('{{c2::同名}} / {{同名}} / {{c2::同名}}', '题 >> 同名', '题 >> 同名');
    const right = createSurface('题 >> 同名');
    const { rerender } = render(<>{bar(left.host)}{bar(right.host)}</>);
    const targets = buttons(left.host);
    expect(targets).toHaveLength(4);
    expect(left.host.querySelectorAll('.ds-recall-masked')).toHaveLength(5);
    fireEvent.click(targets[0]);
    expect(left.host.querySelectorAll('.ds-recall-revealed')).toHaveLength(2);
    expect(targets[1]).toHaveAttribute('aria-pressed', 'false');
    expect(buttons(right.host)[0]).toHaveAttribute('aria-pressed', 'false');
    fireEvent.keyDown(targets[2], { key: 'Enter' });
    expect(targets[2]).toHaveAccessibleName('同名');
    expect(targets[3]).toHaveAttribute('aria-pressed', 'false');
    rerender(<>{bar(left.host, 'next')}{bar(right.host)}</>);
    expect(buttons(left.host)).toHaveLength(4);
    expect(left.host.querySelector('.ds-recall-revealed')).toBeNull();
  });

  it('updates moved, edited and removed answers through undo, redo and inline code changes', async () => {
    const { view, host } = createSurface('问 >> 原答', '前文 {{原答::原样}} 后文');
    const start = view.state.doc;
    const { unmount } = render(bar(host));
    expect(buttons(host).map(el => el.textContent)).toEqual(['原答', '原答::原样']);
    fireEvent.click(buttons(host)[0]);
    const pos = 1 + '问 >> '.length;
    act(() => view.dispatch(view.state.tr.insertText('新答', pos, pos + 2).insert(0, paragraph('问 >> 原答'))));
    await waitFor(() => expect(buttons(host).map(el => el.textContent)).toEqual(['原答', '新答', '原答::原样']));
    expect(host.querySelector('.ds-recall-revealed')).toBeNull();
    const changed = view.state.doc;
    act(() => { expect(undo(view.state, view.dispatch)).toBe(true); });
    await waitFor(() => expect(buttons(host)).toHaveLength(2));
    expect(view.state.doc.eq(start)).toBe(true);
    act(() => { expect(redo(view.state, view.dispatch)).toBe(true); });
    await waitFor(() => expect(buttons(host)).toHaveLength(3));
    expect(view.state.doc.eq(changed)).toBe(true);
    act(() => view.dispatch(view.state.tr.addMark(1, pos + 2, schema.mark('inlineCode'))));
    await waitFor(() => expect(buttons(host)).toHaveLength(2));
    expect(host.querySelectorAll('[data-card-kind]')).toHaveLength(2);
    act(() => { expect(undo(view.state, view.dispatch)).toBe(true); });
    await waitFor(() => expect(buttons(host)).toHaveLength(3));
    unmount();
    expect(view.state.doc.eq(changed)).toBe(true);
    expect(host.querySelector('.ds-recall-masked, [data-recall-group]')).toBeNull();
  });
});
