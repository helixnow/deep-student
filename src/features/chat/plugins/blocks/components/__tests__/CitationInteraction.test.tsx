import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CitationSourceContext } from '../../../../utils/citationSourceContext';
import { openUrl } from '@/utils/urlOpener';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';
import { CitationBadgeWithPopover, CitationPopover, extractCitationLocator } from '../CitationPopover';
import { SourceList } from '../SourceList';
import type { RetrievalSource } from '../types';

vi.mock('@/utils/urlOpener', () => ({ openUrl: vi.fn() }));

const source: RetrievalSource = {
  id: 'b1-source-0', type: 'rag', title: '同名讲义', snippet: '第一章',
  metadata: { sourceId: 'file_one', pageIndex: 2 },
};
const later = { ...source, snippet: '第二章', metadata: { sourceId: 'file_two', pageIndex: 9 } };
function citation(item: RetrievalSource | null, onNavigate = vi.fn()) {
  return (
    <CitationSourceContext.Provider value={() => item}>
      <CitationBadgeWithPopover citationIndex={1} citationType="rag" onNavigate={onNavigate} />
    </CitationSourceContext.Provider>
  );
}
function advance(ms: number) {
  act(() => vi.advanceTimersByTime(ms));
}
function popover() {
  return document.querySelector<HTMLElement>('[data-citation-popover][data-state="open"]');
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('inline citation preview', () => {
  it('never retains evidence from a previous resolver, before or after the hover delay', () => {
    const view = render(citation(source));
    const anchor = view.container.querySelector('[data-citation-anchor]')!;
    fireEvent.mouseEnter(anchor);
    view.rerender(citation(later));
    advance(200);
    expect(screen.queryByText('第一章')).toBeNull();
    fireEvent.mouseEnter(anchor);
    advance(200);
    expect(popover()).toHaveTextContent('第二章');
    view.rerender(citation({ ...later, snippet: '第二章续' }));
    expect(popover()).toHaveTextContent('第二章续');
    view.rerender(citation(null));
    expect(popover()).toBeNull();
    view.rerender(citation(source));
    expect(popover()).toBeNull();
    expect(screen.getByRole('button')).toHaveAccessibleName(/知识库.*1.*同名讲义.*3/);
  });

  it('lets keyboard users enter the portal, keep focus and escape back without reopening', () => {
    const navigate = vi.fn();
    const { container } = render(citation(source, navigate));
    const badge = screen.getByRole('button');
    badge.focus();
    fireEvent.keyDown(badge, { key: 'ArrowDown' });
    const jump = document.querySelector<HTMLButtonElement>('[data-citation-jump-cta]')!;
    expect(jump).toHaveFocus();
    expect(jump).toHaveAccessibleDescription('第一章');
    expect(badge).toHaveAttribute('aria-controls', popover()!.id);
    fireEvent.mouseLeave(container.querySelector('[data-citation-anchor]')!);
    advance(300);
    expect(jump).toHaveFocus();
    fireEvent.keyDown(jump, { key: 'Escape' });
    expect(badge).toHaveFocus();
    expect(badge).toHaveAttribute('aria-expanded', 'false');
    advance(400);
    expect(popover()).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('closes on window scroll while keeping internal scrolling usable', () => {
    render(citation(source));
    fireEvent.focus(screen.getByRole('button'));
    advance(200);
    fireEvent.scroll(popover()!);
    expect(popover()).not.toBeNull();
    fireEvent.scroll(window);
    expect(popover()).toBeNull();
  });

  it.each([[360, 740], [430, 850], [740, 270], [300, 500]])(
    'keeps a long preview inside a %i × %i viewport and recalculates when resized',
    (width, height) => {
      vi.stubGlobal('innerWidth', width);
      vi.stubGlobal('innerHeight', height);
      const anchor = document.createElement('span');
      vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue({
        left: width - 20, width: 20, top: height - 55, bottom: height - 35,
      } as DOMRect);
      vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(300);
      render(<CitationPopover source={{ ...source, title: '讲义'.repeat(90) + 'x'.repeat(220) }}
        anchorEl={anchor} onClose={vi.fn()} onLocate={vi.fn()} />);
      const pop = popover()!;
      const position = () => ['left', 'width', 'top', 'maxHeight'].map(
        key => parseFloat(pop.style.getPropertyValue(key === 'maxHeight' ? 'max-height' : key)),
      );
      const [left, w, top, maxHeight] = position();
      expect(left + w).toBeLessThanOrEqual(width - 8);
      expect(top + Math.min(maxHeight, 300)).toBeLessThanOrEqual(height - 8);
      vi.stubGlobal('innerWidth', 260);
      fireEvent.resize(window);
      const [newLeft, newWidth] = position();
      expect(newLeft + newWidth).toBeLessThanOrEqual(252);
    },
  );
});

describe('source action identity', () => {
  it('keeps long web titles readable when a desktop chat is narrowed', () => {
    const title = '超长题名 ' + 'x'.repeat(240);
    const sources = [{ ...source, title, url: 'https://example.org/one' }];
    const list = (width: number) => <ContainerSizeProvider width={width}><SourceList sources={sources} /></ContainerSizeProvider>;
    const view = render(list(1024));
    const card = screen.getByRole('button', { name: /超长题名/ });
    card.focus();
    view.rerender(list(360));
    expect(card).toHaveFocus();
    expect(card).toHaveClass('[overflow-wrap:anywhere]');
    expect(screen.getByText(title)).toHaveClass('whitespace-normal');
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(openUrl).toHaveBeenCalledWith(sources[0]!.url);
  });

  it.each(['note_1', 'mm_1'])('does not claim page 1 for %s with a chunk pageIndex of 0', sourceId => {
    const loc = extractCitationLocator({ ...source, metadata: { sourceId, pageIndex: 0 } });
    expect(loc.kind).toBe(sourceId.startsWith('note') ? 'note' : 'mindmap');
  });

  it('does not offer an external action for local paths, invalid schemes or empty links', () => {
    const urls = ['/folder/本地资料.pdf', 'file:///private/lecture', 'data:text/plain,hello', '   '];
    const { container } = render(<SourceList maxVisible={4}
      sources={urls.map((url, i) => ({ ...source, id: String(i), metadata: {}, url }))} />);
    expect(container.querySelectorAll('[role="button"]')).toHaveLength(0);
    render(<CitationPopover source={{ ...source, url: urls[0] }} anchorEl={container}
      onClose={vi.fn()} onLocate={vi.fn()} />);
    expect(popover()!.querySelectorAll('button')).toHaveLength(1);
    expect(openUrl).not.toHaveBeenCalled();
  });

  it('opens exactly the intended web source after expanding identical titles and restores inert on collapse', () => {
    const sources = ['one', 'two'].map(id => ({
      ...source, type: 'web_search' as const, id, metadata: {}, url: 'https://example.org/' + id,
    }));
    const { container } = render(<SourceList title={'x'.repeat(280)} sources={sources} maxVisible={1} />);
    const more = container.querySelector<HTMLButtonElement>('[aria-expanded]')!;
    const hidden = document.getElementById(more.getAttribute('aria-controls')!)!;
    expect(hidden).toHaveAttribute('inert');
    fireEvent.click(more);
    expect(hidden).not.toHaveAttribute('inert');
    fireEvent.keyDown(hidden.querySelector('[role="button"]')!, { key: 'Enter' });
    expect(openUrl).toHaveBeenCalledOnce();
    expect(openUrl).toHaveBeenCalledWith('https://example.org/two');
    fireEvent.click(more);
    expect(hidden).toHaveAttribute('inert');
  });
});
