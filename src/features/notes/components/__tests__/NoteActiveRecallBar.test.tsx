import React, { useRef, useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { NoteActiveRecallBar } from '../NoteActiveRecallBar';

const RecallHarness: React.FC<{
  initialActive?: boolean;
  noteId?: string;
  onExit?: () => void;
}> = ({ initialActive = true, noteId = 'n1', onExit }) => {
  const [active, setActive] = useState(initialActive);
  const containerRef = useRef<HTMLDivElement>(null);

  return (
    <div>
      <NoteActiveRecallBar
        active={active}
        noteId={noteId}
        containerRef={containerRef}
        onExit={() => {
          setActive(false);
          onExit?.();
        }}
      />
      <div ref={containerRef} data-testid="note-dom-surface">
        <p>
          热力学第一定律指出 <span className="crepe-highlight-mark">内能增量等于吸热减对外做功</span>。
        </p>
        <p>
          克劳修斯不等式：<span data-inline-card="cloze">熵增原理</span>
        </p>
        <p>
          关键公式：<span className="milkdown-latex-inline">dU = \delta Q - \delta W</span>
        </p>
      </div>
    </div>
  );
};

describe('NoteActiveRecallBar', () => {
  it('rebinds keyboard controls when switching notes replaces the editor surface', () => {
    const onExit = vi.fn();
    function ReplaceableSurface({ id }: { id: string }) {
      const ref = useRef<HTMLDivElement>(null);
      return <>
        <NoteActiveRecallBar active noteId={id} containerRef={ref} onExit={onExit} />
        <div ref={ref} key={id}><mark>{id}</mark></div>
      </>;
    }
    const { rerender } = render(<ReplaceableSurface id="甲" />);
    const old = screen.getByText('甲');
    rerender(<ReplaceableSurface id="乙" />);
    const next = screen.getByText('乙');
    expect(old).not.toHaveClass('ds-recall-masked');
    expect(next).toHaveClass('ds-recall-masked');
    fireEvent.keyDown(next, { key: ' ' });
    expect(next).toHaveAttribute('aria-pressed', 'true');
    fireEvent.keyDown(next, { key: 'Escape' });
    expect(onExit).toHaveBeenCalledOnce();
  });

  it('masks highlights and inline clozes non-destructively, supports click/keyboard toggle, reveal all, reset, and math toggle', () => {
    const onExit = vi.fn();
    render(<RecallHarness onExit={onExit} />);

    const surface = screen.getByTestId('note-dom-surface');
    const highlightEl = surface.querySelector('.crepe-highlight-mark') as HTMLElement;
    const clozeEl = surface.querySelector('[data-inline-card="cloze"]') as HTMLElement;
    const mathEl = surface.querySelector('.milkdown-latex-inline') as HTMLElement;

    expect(highlightEl).toHaveClass('ds-recall-masked');
    expect(clozeEl).toHaveClass('ds-recall-masked');
    expect(mathEl).not.toHaveClass('ds-recall-masked');
    expect(screen.getByTestId('note-active-recall-progress').textContent).toBe('已回忆 0 / 2 处');

    // Click single masked span to reveal
    fireEvent.click(highlightEl);
    expect(highlightEl).toHaveClass('ds-recall-revealed');
    expect(screen.getByTestId('note-active-recall-progress').textContent).toBe('已回忆 1 / 2 处');

    // Keyboard Space on focused second span reveals it
    clozeEl.focus();
    fireEvent.keyDown(clozeEl, { key: ' ' });
    expect(clozeEl).toHaveClass('ds-recall-revealed');
    expect(screen.getByTestId('note-active-recall-progress').textContent).toBe('已回忆 2 / 2 处');

    // Enable math formula occlusion while preserving already-revealed items
    fireEvent.click(screen.getByRole('button', { name: '遮挡公式' }));
    expect(mathEl).toHaveClass('ds-recall-masked');
    expect(mathEl).not.toHaveClass('ds-recall-revealed');
    expect(screen.getByTestId('note-active-recall-progress').textContent).toBe('已回忆 2 / 3 处');

    // Reveal all
    fireEvent.click(screen.getByRole('button', { name: '全部揭开' }));
    expect(mathEl).toHaveClass('ds-recall-revealed');
    expect(screen.getByTestId('note-active-recall-progress').textContent).toBe('已回忆 3 / 3 处');

    // Reset all
    fireEvent.click(screen.getByRole('button', { name: '全部重置' }));
    expect(highlightEl).not.toHaveClass('ds-recall-revealed');
    expect(clozeEl).not.toHaveClass('ds-recall-revealed');
    expect(mathEl).not.toHaveClass('ds-recall-revealed');
    expect(screen.getByTestId('note-active-recall-progress').textContent).toBe('已回忆 0 / 3 处');

    // Exit cleans up every temporary recall class & attribute without altering text content
    fireEvent.click(screen.getByRole('button', { name: /退出背诵|退出主动回忆/ }));
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(highlightEl).not.toHaveClass('ds-recall-masked', 'ds-recall-revealed');
    expect(highlightEl.hasAttribute('tabindex')).toBe(false);
    expect(highlightEl.textContent).toBe('内能增量等于吸热减对外做功');
  });

  it('keeps each pane independent, conceals the accessible answer and restores the original attributes', () => {
    function Pane({ noteId }: { noteId: string }) {
      const ref = useRef<HTMLDivElement>(null);
      const [active, setActive] = useState(true);
      return (
        <section>
          <NoteActiveRecallBar active={active} noteId={noteId} containerRef={ref} onExit={() => setActive(false)} />
          <div ref={ref}>
            <mark role="term" tabIndex={-1} aria-label={noteId + ' 的答案'}>{noteId}</mark>
            <mark>{noteId} 的第二题</mark>
          </div>
        </section>
      );
    }
    const panes = (id: string) => <><Pane noteId={id} /><Pane noteId="乙" /></>;
    const { rerender } = render(panes('甲'));
    const first = screen.getByText('甲');
    const second = screen.getByText('乙');
    const masked = first.getAttribute('aria-label');
    expect(masked).not.toContain('答案');
    expect(first).toHaveAttribute('role', 'button');
    expect(first).toHaveAttribute('tabindex', '0');
    fireEvent.keyDown(first, { key: 'Enter' });
    fireEvent.keyDown(first, { key: 'Enter', repeat: true });
    expect(first).toHaveAccessibleName('甲 的答案');
    expect(first).toHaveAttribute('aria-pressed', 'true');
    expect(second).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(screen.getAllByRole('button', { name: '全部揭开' })[0]);
    expect(screen.getByText('甲 的第二题')).toHaveAccessibleName('甲 的第二题');
    fireEvent.click(screen.getAllByRole('button', { name: '全部重置' })[0]);
    expect(first).toHaveAttribute('aria-label', masked);
    fireEvent.click(first);
    rerender(panes('丙'));
    expect(first).toHaveAttribute('aria-pressed', 'false');
    expect(first).toHaveAttribute('aria-label', masked);
    fireEvent.keyDown(first, { key: 'Escape' });
    expect(first).toHaveAttribute('role', 'term');
    expect(first).toHaveAttribute('tabindex', '-1');
    expect(first).toHaveAccessibleName('丙 的答案');
    expect(second).toHaveClass('ds-recall-masked');
  });
});
