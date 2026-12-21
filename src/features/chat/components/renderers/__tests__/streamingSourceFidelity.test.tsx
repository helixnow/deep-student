import React from 'react';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import katex from 'katex';
import userEvent from '@testing-library/user-event';
import { StreamingBlockRenderer } from '../StreamingBlockRenderer';
import { StreamingMarkdownRenderer } from '../StreamingMarkdownRenderer';
import { sanitizeDanglingMarkdown } from '../sanitizeDanglingMarkdown';

const { copy, notify } = vi.hoisted(() => ({
  copy: vi.fn(async (_code: string) => true),
  notify: vi.fn(),
}));

vi.mock('@/utils/clipboardUtils', () => ({ copyTextToClipboard: copy }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('@/utils/lazyStyles', () => ({ ensureKatexStyles: vi.fn() }));
vi.mock('../lazyKatex', () => ({
  getLoadedKatex: () => katex,
  ensureKatexLoaded: async () => katex,
  scheduleKatexIdlePrefetch: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('streamed Markdown source fidelity', () => {
  it.each(['~~~', '````', '```'])('preserves %s content while streaming, stopped and complete', async (fence) => {
    const code = 'print("```")  \n1.\n\n\n\\(x\\) * arr[0';
    const draft = [fence + 'txt', code].join('\n');
    const { container, rerender } = render(<StreamingBlockRenderer content={draft} isStreaming />);
    const element = container.querySelector('pre code');
    expect(element?.textContent).toBe(code + '\n');
    const stopped = sanitizeDanglingMarkdown(draft, { preservePartialLinks: true }).text;
    rerender(<StreamingBlockRenderer content={stopped} isStreaming={false} />);
    expect(element?.textContent).toBe(code + '\n');
    const complete = draft + ']\n' + fence + '\n\n**尾声**';
    rerender(<StreamingBlockRenderer content={complete} isStreaming={false} />);
    expect(container.querySelector('pre code')).toBe(element);
    expect(element?.textContent).toBe(code + ']\n');
    expect(container.querySelector('strong')?.textContent).toBe('尾声');
    await act(async () => { fireEvent.click(container.querySelector('.code-block-copy')!); });
    expect(copy).toHaveBeenCalledWith(code + ']');
  });

  it.each([StreamingBlockRenderer, StreamingMarkdownRenderer])('keeps literal thinking tags inside code', (Renderer) => {
    const code = '<think>原样</think>';
    const content = ['```txt', code, '```', '', '<thinking>实际推理</thinking>', '答案'].join('\n');
    const { container } = render(<Renderer content={content} isStreaming />);
    expect(container.querySelector('pre code')?.textContent).toBe(code + '\n');
    expect(container.querySelector('.thinking-content')?.textContent).toBe('实际推理');
    expect(container.textContent).toContain('答案');
  });

  it.each([StreamingBlockRenderer, StreamingMarkdownRenderer])('keeps the last column of rows without outer pipes', async (Renderer) => {
    const header = '概念 | 公式 | Example\n--- | --- | ---\n';
    const row = '绝对值 | $|x|$ | 最后一列';
    const { container, rerender } = render(<Renderer content={header + row} isStreaming />);
    const scroll = container.querySelector<HTMLElement>('.table-scroll-area')!;
    expect(container.querySelector('td:last-child')?.textContent).toBe('最后一列');
    await waitFor(() => expect(container.querySelector('td .katex')).not.toBeNull());
    scroll.scrollLeft = 86;
    rerender(<Renderer content={header + row + '\n| 范数 | $||x||$ | end |'} isStreaming={false} />);
    expect(container.querySelector('.table-scroll-area')).toBe(scroll);
    expect(scroll.scrollLeft).toBe(86);
    expect(container.querySelector('tr:last-child td:last-child')?.textContent).toBe('end');
  });

  it('does not report the previous code as copied after an edit', async () => {
    let finish!: (success: boolean) => void;
    copy.mockReturnValueOnce(new Promise<boolean>((resolve) => { finish = resolve; }));
    const message = (code: string) => <StreamingBlockRenderer content={['```txt', code, '```'].join('\n')} isStreaming={false} />;
    const { container, rerender } = render(message('old'));
    const button = container.querySelector<HTMLButtonElement>('.code-block-copy')!;
    const label = button.textContent;
    fireEvent.click(button);
    rerender(message('new'));
    await act(async () => { finish(true); });
    expect(container.querySelector('.code-block-copy')?.textContent).toBe(label);
    expect(notify).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(container.querySelector('.code-block-copy')!); });
    expect(copy.mock.calls.map(([code]) => code)).toEqual(['old', 'new']);
    expect(notify).toHaveBeenCalledTimes(1);
  });
});

describe('large replies', () => {
  it('retains a very long unbroken number through an uneven stream and final edit', () => {
    const value = '0123456789'.repeat(8192);
    const { container, rerender } = render(<StreamingBlockRenderer content={value.slice(0, 7)} isStreaming />);
    const paragraph = container.querySelector('p');
    rerender(<StreamingBlockRenderer content={value} isStreaming />);
    expect(paragraph?.textContent).toBe(value);
    rerender(<StreamingBlockRenderer content={value.slice(0, -1) + '终'} isStreaming={false} />);
    expect(container.querySelector('p')).toBe(paragraph);
    expect(paragraph?.textContent).toBe(value.slice(0, -1) + '终');
  });
});

describe('reading streamed content in a narrow pane', () => {
  it.each([[360, 740], [430, 900], [740, 360], [480, 800]])(
    'keeps focus and horizontal position on the scrolling viewport in a %d × %d pane',
    async (width, height) => {
      const user = userEvent.setup({ writeToClipboard: false });
      const content = ['$$', 'x_1 + x_2 + x_3', '$$', '', '```txt', 'A'.repeat(512), '```'].join('\n');
      const tree = (done: boolean) => (
        <div className="chat-v2" style={{ width, height }}>
          <StreamingBlockRenderer content={content} isStreaming={!done} />
        </div>
      );
      const { container, getByRole, rerender } = render(tree(false));
      const math = container.querySelector<HTMLElement>('.math-scroll-area')!;
      expect(math).not.toHaveAttribute('tabindex');
      // jsdom has no layout. Feed the same geometry used by the shared overflow cue.
      Object.defineProperties(math, { clientWidth: { value: width }, scrollWidth: { value: 950 } });
      fireEvent.scroll(math);
      await waitFor(() => expect(math).toHaveAttribute('tabindex', '0'));
      expect(getByRole('group', { name: /公式|Math/ })).toBe(math);
      const source = getByRole('group', { name: /代码块|Code block/i });
      expect(source).toContainElement(container.querySelector('pre code'));
      expect(math).toHaveClass('math-scroll-area');
      await user.tab();
      expect(math).toHaveFocus();
      await user.tab();
      const copyButton = container.querySelector('.code-block-copy')!;
      expect(copyButton).toHaveFocus();
      await user.keyboard('{Enter}');
      expect(copy).toHaveBeenCalledWith('A'.repeat(512));
      await user.tab();
      expect(source).toHaveFocus();
      source.scrollLeft = 73;
      rerender(tree(true));
      expect(source).toHaveFocus();
      expect(source.scrollLeft).toBe(73);
      await user.pointer([{ keys: '[TouchA]', target: copyButton }]);
      expect(copy).toHaveBeenCalledTimes(2);
    },
  );

  it('keeps the last copy result when writes finish out of order and allows a retry after failure', async () => {
    let rejectOld!: (reason: Error) => void;
    copy.mockReturnValueOnce(new Promise<boolean>((_, reject) => { rejectOld = reject; }));
    const { container } = render(<StreamingBlockRenderer content={'```txt\ntext\n```'} isStreaming={false} />);
    const button = container.querySelector<HTMLButtonElement>('.code-block-copy')!;
    const label = button.textContent;
    fireEvent.click(button);
    await act(async () => { fireEvent.click(button); });
    await act(async () => { rejectOld(new Error('late failure')); });
    expect(button.textContent).not.toBe(label);
    expect(notify).toHaveBeenCalledTimes(1);
    copy.mockRejectedValueOnce(new Error('unavailable'));
    await act(async () => { fireEvent.click(button); });
    expect(button.textContent).toBe(label);
    expect(notify.mock.calls[1][0]).toBe('error');
    await act(async () => { fireEvent.click(button); });
    expect(notify.mock.calls[2][0]).toBe('success');
  });
});

describe('literal code in table cells', () => {
  it.each([StreamingBlockRenderer, StreamingMarkdownRenderer])('keeps pipes in inline code and escaped table cells while a row grows', (Renderer) => {
    const header = '| Command | Value | Notes |\n| --- | --- | --- |\n';
    const row = '| `a | b` | `c\\|d` | 尾列';
    const { container, rerender } = render(<Renderer content={header + row} isStreaming />);
    expect(Array.from(container.querySelectorAll('td'), cell => cell.textContent)).toEqual(['a | b', 'c|d', '尾列']);
    rerender(<Renderer content={header + row + '完成 |\n\n正文 `a|b`'} isStreaming={false} />);
    expect(Array.from(container.querySelectorAll('td'), cell => cell.textContent)).toEqual(['a | b', 'c|d', '尾列完成']);
    expect(container.querySelector('p code')?.textContent).toBe('a|b');
  });
});
