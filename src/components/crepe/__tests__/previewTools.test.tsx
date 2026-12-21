import React, { useRef } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { handleAndroidBack } from '@/app/navigation/androidBackCoordinator';
import { usePreviewTools } from '../hooks/usePreviewTools';

vi.mock('@/hooks/useMediaQuery', () => ({ useMediaQuery: () => true }));

function Editor({ id }: { id: string }) {
  const ref = useRef<HTMLDivElement>(null);
  usePreviewTools(ref, id);
  return (
    <div ref={ref}>
      {['a', 'b'].map((name) => (
        <div key={name} className="milkdown-code-block">
          <div className="tools"><button className="preview-toggle-button">edit</button></div>
          <div className="codemirror-host hidden" />
          <div className="preview-panel">{name}</div>
        </div>
      ))}
    </div>
  );
}

describe('touch preview actions', () => {
  it('does not open on scroll, and only arms the tapped preview until an outside tap', () => {
    render(<Editor id="n1" />);
    const target = screen.getByText('a');
    const preview = target.parentElement!;
    fireEvent.pointerDown(target);
    fireEvent.pointerCancel(target);
    expect(preview).not.toHaveAttribute('data-preview-tools');
    fireEvent.click(target);
    expect(preview).toHaveAttribute('data-preview-tools');
    const second = screen.getByText('b');
    fireEvent.click(second);
    expect(preview).not.toHaveAttribute('data-preview-tools');
    expect(second.parentElement).toHaveAttribute('data-preview-tools');
    fireEvent.pointerDown(document.body);
    expect(second.parentElement).not.toHaveAttribute('data-preview-tools');
  });

  it('closes on a visible Android back or page scroll, but allows formula panning', () => {
    render(<Editor id="n1" />);
    const target = screen.getByText('a');
    const preview = target.parentElement!;
    vi.spyOn(preview, 'getClientRects').mockReturnValue([new DOMRect(0, 20, 220, 54)] as unknown as DOMRectList);
    fireEvent.click(target);
    fireEvent.scroll(target);
    expect(preview).toHaveAttribute('data-preview-tools');
    expect(handleAndroidBack()).toBe(true);
    expect(preview).not.toHaveAttribute('data-preview-tools');
    fireEvent.click(target);
    fireEvent.scroll(document);
    expect(preview).not.toHaveAttribute('data-preview-tools');
  });

  it('dismisses on Escape, source toggle and note switch', () => {
    const { rerender } = render(<Editor id="n1" />);
    const target = screen.getByText('a');
    fireEvent.click(target);
    expect(fireEvent.keyDown(document, { key: 'Escape' })).toBe(false);
    expect(target.parentElement).not.toHaveAttribute('data-preview-tools');
    fireEvent.click(target);
    fireEvent.click(screen.getAllByRole('button')[0]);
    expect(target.parentElement).not.toHaveAttribute('data-preview-tools');
    fireEvent.click(target);
    rerender(<Editor id="n2" />);
    expect(target.parentElement).not.toHaveAttribute('data-preview-tools');
  });
});
