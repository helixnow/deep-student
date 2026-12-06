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
});
