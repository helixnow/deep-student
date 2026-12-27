/**
 * useTextSelection 回归测试
 *
 * 1. isToolbarInteraction 残留：右键点击工具栏也会武装该标记，若 mouseup
 *    只在左键分支消费它，标记残留会吞掉下一次正常划词的 mouseup，
 *    导致工具栏整次不弹出。
 * 2. 正常路径：左键划词 → 工具栏出现；点击工具栏按钮不触发重评估。
 */

import React, { useRef } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MOBILE_LAYOUT } from '@/config/mobileLayout';
import { registerMarkdownReader } from '../selectionMarkdown';
import { useTextSelection } from '../useTextSelection';

// jsdom 未实现 Range.getBoundingClientRect，补一个固定矩形
(Range.prototype as any).getBoundingClientRect = () => ({
  top: 10,
  left: 10,
  width: 100,
  height: 16,
  bottom: 26,
  right: 110,
  x: 10,
  y: 10,
  toJSON: () => ({}),
});

function Harness({ children }: { children?: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const sel = useTextSelection(ref);
  return (
    <div ref={ref}>
      {children ?? <p data-testid="content">some selectable text here</p>}
      {sel.isVisible && (
        <div data-selection-toolbar data-testid="toolbar">
          <button type="button">copy</button>
        </div>
      )}
      <span data-testid="state">{sel.isVisible ? 'visible' : 'hidden'}</span>
    </div>
  );
}

/** 在容器文本节点上建立真实选区（jsdom Selection API） */
function selectContentText() {
  const p = screen.getByTestId('content');
  const textNode = p.firstChild as Text;
  const range = document.createRange();
  range.setStart(textNode, 2);
  range.setEnd(textNode, 14);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

/** mouseup 后 hook 用 rAF 延迟一帧评估选区，等两帧确保跑完 */
async function flushEvaluation() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

describe('useTextSelection', () => {
  beforeEach(() => {
    window.getSelection()?.removeAllRanges();
  });
  afterEach(() => {
    window.getSelection()?.removeAllRanges();
  });

  it('左键划词后弹出工具栏', async () => {
    render(<Harness />);
    selectContentText();
    fireEvent.mouseUp(document, { button: 0 });
    await flushEvaluation();
    expect(screen.getByTestId('state').textContent).toBe('visible');
  });

  it.each([0, 1])('clears hidden math with %i preceding spaces selected', async (spaces) => {
    render(
      <Harness>
        <p className="markdown-content" data-testid="content">
          some selectable text <span><span hidden>xy</span><span data-testid="glyph">y</span></span>
        </p>
      </Harness>,
    );
    const content = screen.getByTestId('content');
    selectContentText();
    fireEvent.mouseUp(document, { button: 0 });
    await flushEvaluation();
    expect(screen.getByTestId('toolbar')).toBeVisible();

    const read = vi.fn(() => '');
    registerMarkdownReader(content, read);
    const before = content.firstChild as Text;
    const range = document.createRange();
    range.setStart(before, before.length - spaces);
    range.setEnd(screen.getByTestId('glyph').firstChild!, 0);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(selection.toString().trim()).toBe('xy');
    fireEvent.mouseUp(document, { button: 0 });
    await flushEvaluation();
    expect(read).toHaveBeenCalledWith(range);
    expect(screen.queryByTestId('toolbar')).toBeNull();
  });

  it('keeps a full equation when the selected range covers only one glyph', async () => {
    const readEquation = (_range: Range, raw: string) => ({ text: 'x^' + raw, source: 'equation' });
    function Equation() {
      const ref = useRef<HTMLDivElement>(null);
      const selection = useTextSelection(ref, readEquation);
      return <div ref={ref}>x<sup data-testid="power">2</sup>
        {selection.isVisible && <output>{selection.details?.source} {selection.selectedText}</output>}
      </div>;
    }
    render(<Equation />);
    const range = document.createRange();
    range.selectNodeContents(screen.getByTestId('power'));
    window.getSelection()!.addRange(range);
    fireEvent.mouseUp(document, { button: 0 });
    await flushEvaluation();
    expect(screen.getByText('equation x^2')).toBeVisible();
  });

  it('rechecks only the active selection when a split pane reflows without a window resize', () => {
    vi.useFakeTimers();
    let resize!: () => void;
    const observe = vi.fn();
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resize = callback; }
      observe = observe;
      disconnect() {}
    });
    try {
      render(<Harness />);
      expect(observe).not.toHaveBeenCalled();
      const pane = screen.getByTestId('content').parentElement!;
      const width = vi.spyOn(pane, 'clientWidth', 'get').mockReturnValue(600);
      pane.getBoundingClientRect = () => new DOMRect(0, 0, pane.clientWidth, 300);
      selectContentText();
      const range = window.getSelection()!.getRangeAt(0);
      range.getBoundingClientRect = () => new DOMRect(10, pane.clientWidth < 300 ? 350 : 120, 40, 20);
      fireEvent.mouseUp(document, { button: 0 });
      act(() => { vi.advanceTimersByTime(MOBILE_LAYOUT.SELECTION_RELEASE_DELAY_MS); });
      expect(observe).toHaveBeenCalledWith(pane);
      const resizePane = (value: number) => act(() => {
        width.mockReturnValue(value);
        resize();
        vi.advanceTimersByTime(MOBILE_LAYOUT.SELECTION_SETTLE_DELAY_MS);
      });
      resizePane(220);
      expect(screen.queryByTestId('toolbar')).toBeNull();
      resizePane(440);
      expect(screen.getByTestId('toolbar')).toBeVisible();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('表格或代码块内部滚动时，等停稳后依据内部可视区域隐藏或恢复划词工具栏', () => {
    vi.useFakeTimers();
    try {
      render(
        <Harness>
          <div data-testid="scroller" style={{ overflow: 'auto' }}>
            <pre data-testid="content">some selectable text here</pre>
          </div>
        </Harness>
      );
      const scroller = screen.getByTestId('scroller');
      const bounds = vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(new DOMRect(75, 90, 300, 65));
      scroller.parentElement!.getBoundingClientRect = () => new DOMRect(10, 10, 450, 300);
      selectContentText();
      const range = window.getSelection()!.getRangeAt(0);
      range.getBoundingClientRect = () => new DOMRect(100 - scroller.scrollLeft, 110 - scroller.scrollTop, 22, 18);
      fireEvent.mouseUp(document, { button: 0 });
      act(() => { vi.advanceTimersByTime(MOBILE_LAYOUT.SELECTION_RELEASE_DELAY_MS); });
      expect(screen.getByTestId('toolbar')).toBeVisible();

      function scroll(left: number, top: number) {
        bounds.mockClear();
        scroller.scrollLeft = left;
        scroller.scrollTop = top;
        fireEvent.scroll(scroller);
        fireEvent.scroll(scroller);
        expect(bounds).not.toHaveBeenCalled();
        act(() => { vi.advanceTimersByTime(MOBILE_LAYOUT.SELECTION_SETTLE_DELAY_MS); });
        expect(bounds).toHaveBeenCalledOnce();
      }
      scroll(58, 0);
      expect(screen.queryByTestId('toolbar')).toBeNull();
      scroll(30, 0);
      expect(screen.getByTestId('toolbar')).toBeVisible();
      scroll(0, 40);
      expect(screen.queryByTestId('toolbar')).toBeNull();
      scroll(0, 0);
      expect(screen.getByTestId('toolbar')).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it('仅框选图片时无需测量选区', async () => {
    render(<Harness><img data-testid="image" alt="photo" /></Harness>);
    const range = document.createRange();
    range.selectNode(screen.getByTestId('image'));
    const measure = vi.spyOn(range, 'getBoundingClientRect');
    window.getSelection()!.addRange(range);
    fireEvent.mouseUp(document, { button: 0 });
    await flushEvaluation();
    expect(measure).not.toHaveBeenCalled();
    expect(screen.queryByTestId('toolbar')).toBeNull();
  });

  it('多条消息共享文档事件时，只有选区所属消息读取一次文本', () => {
    vi.useFakeTimers();
    const selection = window.getSelection()!;
    const read = vi.spyOn(selection, 'toString');
    try {
      render(<><Harness /><Harness /><Harness /></>);
      const messages = screen.getAllByTestId('content');
      const range = document.createRange();
      range.selectNodeContents(messages[1]!);
      selection.addRange(range);
      for (const event of ['scroll', 'scroll', 'resize']) {
        read.mockClear();
        if (event === 'scroll') fireEvent.scroll(messages[1]!);
        else fireEvent.resize(window);
        expect(read).toHaveBeenCalledOnce();
      }
      read.mockClear();
      act(() => { vi.advanceTimersByTime(MOBILE_LAYOUT.SELECTION_SETTLE_DELAY_MS); });
      expect(read).toHaveBeenCalledOnce();
      expect(screen.getAllByTestId('state').map(el => el.textContent)).toEqual(['hidden', 'visible', 'hidden']);

      read.mockClear();
      fireEvent.mouseUp(document, { button: 0 });
      act(() => { vi.advanceTimersByTime(MOBILE_LAYOUT.SELECTION_RELEASE_DELAY_MS); });
      expect(read).toHaveBeenCalledOnce();

      read.mockClear();
      range.setEnd(messages[2]!.firstChild!, 5);
      fireEvent.scroll(messages[1]!);
      expect(read).not.toHaveBeenCalled();
      expect(screen.queryByTestId('toolbar')).toBeNull();
    } finally {
      read.mockRestore();
      vi.useRealTimers();
    }
  });

  it('右键点击工具栏后，下一次左键划词仍能弹出工具栏（标记不残留）', async () => {
    render(<Harness />);

    // 第一次正常划词 → 工具栏出现
    selectContentText();
    fireEvent.mouseUp(document, { button: 0 });
    await flushEvaluation();
    expect(screen.getByTestId('state').textContent).toBe('visible');

    // 右键点击工具栏：mousedown(button 2) 武装标记 + contextmenu 清除工具栏，
    // mouseup(button 2) 不触发评估
    const toolbar = screen.getByTestId('toolbar');
    fireEvent.mouseDown(toolbar, { button: 2 });
    fireEvent.contextMenu(toolbar);
    fireEvent.mouseUp(document, { button: 2 });
    await flushEvaluation();
    expect(screen.getByTestId('state').textContent).toBe('hidden');

    // 第二次正常划词：若标记残留，这次 mouseup 会被吞掉，工具栏不出现
    selectContentText();
    fireEvent.mouseUp(document, { button: 0 });
    await flushEvaluation();
    expect(screen.getByTestId('state').textContent).toBe('visible');
  });

  it('左键点击工具栏不触发重评估（标记正常消费）', async () => {
    render(<Harness />);
    selectContentText();
    fireEvent.mouseUp(document, { button: 0 });
    await flushEvaluation();
    expect(screen.getByTestId('state').textContent).toBe('visible');

    // 左键点工具栏按钮：mousedown 武装标记，mouseup 消费并跳过评估——
    // 选区仍在但不应因这次点击改变可见性语义（保持 visible，由按钮动作自行 clear）
    const toolbar = screen.getByTestId('toolbar');
    fireEvent.mouseDown(toolbar, { button: 0 });
    fireEvent.mouseUp(document, { button: 0 });
    await flushEvaluation();
    expect(screen.getByTestId('state').textContent).toBe('visible');
  });
});
