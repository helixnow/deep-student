import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { getPdfPageImageDataUrl } from '@/api/vfsRagApi';
import { ContentBlock } from '../../content';
import { SourcePanelV2 } from '../../../../components/panels/SourcePanelV2';
import { createChatStore } from '../../../../core/store/createChatStore';
import type { Block } from '../../../../core/types/block';
import { CitationSourceContext } from '../../../../utils/citationSourceContext';
import { openUrl } from '@/utils/urlOpener';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';
import { CitationBadgeWithPopover, CitationHoverGroup, CitationPopover, extractCitationLocator } from '../CitationPopover';
import { SourceList } from '../SourceList';
import type { RetrievalSource } from '../types';

vi.mock('@/utils/lazyStyles', () => ({ ensureKatexStyles: vi.fn() }));
vi.mock('@/api/vfsRagApi', () => ({ getPdfPageImageDataUrl: vi.fn() }));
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

function move(x: number, y: number, target: Element = document.body) {
  // jsdom may lack PointerEvent, but the document listener still needs client coordinates.
  fireEvent(target, new MouseEvent('pointermove', { bubbles: true, clientX: x, clientY: y }));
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
  it('waits 700ms, keeps the card across a diagonal gap and grants a full 300ms on leave', () => {
    const { container } = render(citation(source));
    const anchor = container.querySelector('[data-citation-anchor]')!;
    fireEvent.mouseEnter(anchor);
    advance(699);
    expect(popover()).toBeNull();
    advance(1);
    const card = popover()!;
    expect(card).toHaveTextContent('第一章');
    fireEvent.mouseLeave(anchor);
    advance(299);
    fireEvent.mouseEnter(anchor);
    advance(300);
    expect(popover()).toBe(card);
    vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 200, 20, 20));
    vi.spyOn(card, 'getBoundingClientRect').mockReturnValue(new DOMRect(16, 240, 320, 150));
    fireEvent.mouseLeave(anchor);
    move(130, 224);
    advance(200);
    move(260, 236);
    advance(500);
    expect(popover()).toBe(card);
    move(300, 245, card);
    fireEvent.mouseEnter(card);
    advance(500);
    expect(popover()).toBe(card);
    fireEvent.mouseLeave(card);
    advance(299);
    expect(popover()).toBe(card);
    advance(1);
    expect(popover()).toBeNull();
    expect(openUrl).not.toHaveBeenCalled();
  });

  it('leaves the button under the gap clickable and dismisses on its pointerdown', () => {
    const click = vi.fn();
    const { container } = render(<>{citation(source)}
      <button style={{ position: 'fixed', left: 320, top: 232 }} onClick={click}>Under gap</button>
    </>);
    const anchor = container.querySelector('[data-citation-anchor]')!;
    vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(220, 210, 20, 20));
    fireEvent.mouseEnter(anchor);
    advance(700);
    expect(popover()).not.toBeNull();
    const button = screen.getByText('Under gap');
    // jsdom has no hit testing. Any interactive bridge here would intercept the real click.
    const bridge = document.querySelector('[data-citation-bridge]');
    expect(bridge && getComputedStyle(bridge).pointerEvents !== 'none').toBeFalsy();
    fireEvent.pointerDown(button);
    fireEvent.click(button);
    expect(click).toHaveBeenCalledOnce();
    expect(popover()).toBeNull();
  });

  it('tracks the flipped gap and starts just one 300ms countdown when moving outside it', () => {
    const { container } = render(citation(source));
    const anchor = container.querySelector('[data-citation-anchor]')!;
    vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(400, 200, 20, 20));
    fireEvent.mouseEnter(anchor);
    advance(700);
    const card = popover()!;
    const bounds = vi.spyOn(card, 'getBoundingClientRect').mockReturnValue(new DOMRect(440, 140, 320, 160));
    fireEvent.mouseLeave(anchor);
    move(435, 260);
    advance(350);
    expect(popover()).toBe(card);
    bounds.mockReturnValue(new DOMRect(60, 140, 320, 160));
    fireEvent.resize(window);
    move(385, 160);
    advance(350);
    expect(popover()).toBe(card);
    move(398, 150); // inside the gap's bounding box but outside the trapezoid
    advance(150);
    move(405, 100);
    advance(149);
    move(430, 80);
    expect(popover()).toBe(card);
    advance(1);
    expect(popover()).toBeNull();
  });

  it('skips passing triggers and swaps a single mounted card within a message', () => {
    const navigate = vi.fn();
    const { container } = render(
      <CitationSourceContext.Provider value={(_, i) => i === 1 ? source : later}>
        <CitationHoverGroup>
          {[1, 2].map(i => <CitationBadgeWithPopover key={i} citationType="rag"
            citationIndex={i} onNavigate={() => navigate(i)} />)}
        </CitationHoverGroup>
      </CitationSourceContext.Provider>,
    );
    const [a, b] = container.querySelectorAll('[data-citation-anchor]');
    fireEvent.mouseEnter(b);
    advance(150);
    fireEvent.mouseLeave(b);
    advance(700);
    expect(popover()).toBeNull();
    fireEvent.mouseEnter(a);
    advance(700);
    const card = popover()!;
    fireEvent.mouseLeave(a);
    fireEvent.mouseEnter(b);
    advance(40);
    fireEvent.mouseLeave(b);
    advance(150);
    expect(card).toHaveTextContent('第一章');
    vi.spyOn(a, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 200, 20, 20));
    vi.spyOn(card, 'getBoundingClientRect').mockReturnValue(new DOMRect(16, 40, 320, 140));
    move(150, 190);
    fireEvent.mouseEnter(b);
    move(150, 190, b);
    advance(50);
    move(160, 190);
    advance(50);
    expect(document.querySelectorAll('[data-citation-popover]')).toHaveLength(1);
    expect(popover()).toBe(card);
    expect(card).toHaveTextContent('第二章');
    expect(a.querySelector('button')).toHaveAttribute('aria-expanded', 'false');
    expect(b.querySelector('button')).toHaveAttribute('aria-controls', card.id);
    expect(navigate).not.toHaveBeenCalled();
    fireEvent.click(card.querySelector('[data-citation-jump-cta]')!);
    expect(navigate).toHaveBeenCalledExactlyOnceWith(2);
  });

  it('uses the latest resolver both during the delay and while the card is open', () => {
    const view = render(citation(source));
    const anchor = view.container.querySelector('[data-citation-anchor]')!;
    fireEvent.mouseEnter(anchor);
    advance(200);
    view.rerender(citation({ ...later, url: 'https://old.example/doc' }));
    advance(500);
    const card = popover()!;
    expect(card).toHaveTextContent('第二章');
    expect(card).toHaveTextContent('P.10');
    expect(card).toHaveTextContent('old.example');
    view.rerender(citation({ ...source, title: '新标题', url: 'https://new.example/doc' }));
    expect(popover()).toBe(card);
    expect(card).toHaveTextContent('新标题');
    expect(card).toHaveTextContent('第一章');
    expect(card).toHaveTextContent('P.3');
    expect(card).not.toHaveTextContent(/同名讲义|第二章|P\.10|old\.example/);
    expect(openUrl).not.toHaveBeenCalled();
    fireEvent.click(card.querySelector('button:not([data-citation-jump-cta])')!);
    expect(openUrl).toHaveBeenCalledExactlyOnceWith('https://new.example/doc');
    fireEvent.mouseEnter(anchor);
    advance(700);
    view.rerender(citation(null));
    expect(popover()).toBeNull();
    expect(view.container.querySelector('[data-citation-orphan]')).toHaveTextContent('1');
    expect(screen.queryByRole('button')).toBeNull();
    view.rerender(citation(source));
    expect(popover()).toBeNull();
    expect(screen.getByRole('button')).toHaveAccessibleName(/知识库.*1.*同名讲义.*3/);
  });

  it('cancels delayed opens on blur, Escape and unmount, and cancels pending close on unmount', () => {
    const view = render(citation(source));
    const button = screen.getByRole('button');
    fireEvent.focus(button);
    fireEvent.blur(button);
    advance(700);
    expect(popover()).toBeNull();
    fireEvent.mouseEnter(button);
    fireEvent.keyDown(window, { key: 'Escape' });
    advance(700);
    expect(popover()).toBeNull();
    fireEvent.mouseEnter(button);
    fireEvent.blur(window);
    advance(700);
    expect(popover()).toBeNull();
    fireEvent.mouseEnter(button);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
    const second = render(citation(source));
    fireEvent.mouseEnter(screen.getByRole('button'));
    advance(700);
    fireEvent.mouseLeave(popover()!);
    second.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('previews touch taps, restores focus on dismissal and preserves desktop direct navigation', () => {
    const navigate = vi.fn();
    render(citation(source, navigate));
    const badge = screen.getByRole('button');
    const tap = () => {
      const down = new Event('pointerdown', { bubbles: true });
      Object.defineProperty(down, 'pointerType', { value: 'touch' });
      fireEvent(badge, down);
      fireEvent.click(badge);
    };
    tap();
    expect(popover()).toHaveTextContent('第一章');
    expect(navigate).not.toHaveBeenCalled();
    tap();
    advance(700);
    expect(popover()).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
    tap();
    expect(document.querySelector('[data-citation-bridge]')).toBeNull();
    fireEvent.pointerDown(document.body);
    expect(popover()).toBeNull();
    expect(badge).toHaveFocus();
    tap();
    fireEvent.click(popover()!.querySelector('[data-citation-jump-cta]')!);
    expect(navigate).toHaveBeenCalledOnce();
    fireEvent.click(badge);
    expect(navigate).toHaveBeenCalledTimes(2);
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('hover: none') }));
    fireEvent.click(badge);
    expect(navigate).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(badge).toHaveFocus();
    expect(popover()).toBeNull();
  });

  it('only dispatches the PDF locator and expands the source panel after tapping the preview action', async () => {
    vi.useRealTimers();
    const user = userEvent.setup();
    const store = createChatStore('citation-touch');
    const rag: Block = {
      id: 'rag', messageId: 'm', type: 'rag', status: 'success',
      toolOutput: { sources: [{ ...source, sourceId: 'file_one', pageIndex: 2, typeIndex: 1 }] },
    };
    const body: Block = { id: 'body', messageId: 'm', type: 'content', status: 'success', content: '阅读 [知识库-1]' };
    store.setState({
      blocks: new Map([[rag.id, rag], [body.id, body]]),
      messageMap: new Map([['m', { id: 'm', role: 'assistant', timestamp: 1, blockIds: [rag.id, body.id] }]]),
    });
    const pdf = vi.fn();
    document.addEventListener('pdf-ref:open', pdf);
    try {
      const { container } = render(<div data-window-id="reader">
        <ContentBlock store={store} block={body} />
        <SourcePanelV2 store={store} messageId="m" />
      </div>);
      const panel = container.querySelector('.usp-collapse-wrapper');
      const badge = container.querySelector('[data-citation-anchor] button')!;
      await user.pointer({ keys: '[TouchA]', target: badge });
      expect(popover()).toHaveTextContent('第一章');
      expect(panel).toHaveAttribute('inert');
      expect(pdf).not.toHaveBeenCalled();
      expect(getPdfPageImageDataUrl).not.toHaveBeenCalled();
      await user.pointer({ keys: '[TouchA]', target: popover()!.querySelector('[data-citation-jump-cta]')! });
      expect(panel).not.toHaveAttribute('inert');
      expect(pdf).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        detail: { sourceId: 'file_one', pageNumber: 3, quote: '第一章', sourceWindowId: 'reader' },
      }));
    } finally {
      document.removeEventListener('pdf-ref:open', pdf);
      store.getState().disposeRuntimeTimers();
    }
  });

  it.each(['ArrowDown', 'Enter'])('enters with %s and escapes back without reopening', key => {
    const navigate = vi.fn();
    const { container } = render(citation(source, navigate));
    const badge = screen.getByRole('button');
    badge.focus();
    fireEvent.keyDown(badge, { key });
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
    advance(800);
    expect(popover()).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('closes on window scroll while keeping internal scrolling usable', () => {
    render(citation(source));
    fireEvent.focus(screen.getByRole('button'));
    advance(700);
    fireEvent.scroll(popover()!);
    expect(popover()).not.toBeNull();
    fireEvent.scroll(window);
    expect(popover()).toBeNull();
  });

  it('ignores other windows and hidden bars while respecting the active chat and global bars', () => {
    vi.stubGlobal('innerWidth', 800);
    vi.stubGlobal('innerHeight', 620);
    const bars = <><div data-slot="chat-session-header" /><div data-slot="composer-body" /></>;
    const { container } = render(<>
      <header style={{ position: 'fixed' }} />
      <div data-wb-window="front">
        <div data-wb-chat-session="one">
          {citation(source)}
          <div style={{ visibility: 'hidden' }}>{bars}</div>
          <div data-minimized="true">{bars}</div>
          <div data-occluded="true">{bars}</div>
          <div hidden>{bars}</div>
          <div inert="">{bars}</div>
          <div style={{ display: 'none' }}>{bars}</div>
          <div data-slot="composer-body" data-testid="active-composer" />
        </div>
        <div data-wb-chat-session="two">{bars}</div>
      </div>
      <div data-wb-window="back">{bars}</div>
    </>);
    for (const bar of container.querySelectorAll('[data-slot]')) {
      const top = bar.matches('[data-slot="composer-body"]') ? 395 : 320;
      vi.spyOn(bar, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, top, 800, 44));
    }
    vi.spyOn(screen.getByTestId('active-composer'), 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 560, 800, 60));
    vi.spyOn(screen.getByRole('banner'), 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 50));
    const anchor = container.querySelector('[data-citation-anchor]')!;
    vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(220, 210, 20, 20));
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(450);
    fireEvent.mouseEnter(anchor);
    advance(700);
    expect(popover()!.style.maxHeight).toBe('478px');
    expect(popover()!.style.top).toBe('66px');
  });

  it('preserves a usable scroll area between fixed bars on a cramped screen', () => {
    vi.stubGlobal('innerWidth', 360);
    vi.stubGlobal('innerHeight', 180);
    const anchor = document.createElement('span');
    vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(170, 80, 20, 20));
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(250);
    render(<><header style={{ position: 'fixed' }} /><footer style={{ position: 'fixed' }} />
      <CitationPopover source={source} anchorEl={anchor} onClose={vi.fn()} /></>);
    vi.spyOn(screen.getByRole('banner'), 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 50));
    vi.spyOn(screen.getByRole('contentinfo'), 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 130, 360, 50));
    fireEvent.resize(window);
    const { top, maxHeight } = popover()!.style;
    expect(parseFloat(maxHeight)).toBeGreaterThanOrEqual(64);
    expect(parseFloat(top)).toBeGreaterThanOrEqual(50);
    expect(parseFloat(top) + parseFloat(maxHeight)).toBeLessThanOrEqual(130);
  });

  it('flips the origin with the final edge and keeps the scroll area clear of fixed bars', () => {
    vi.stubGlobal('innerWidth', 360);
    vi.stubGlobal('innerHeight', 500);
    const anchor = document.createElement('span');
    const bounds = vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 80, 20, 20));
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(450);
    render(<><header style={{ position: 'fixed' }} /><footer style={{ position: 'fixed' }} />
      <CitationPopover source={source} anchorEl={anchor} onClose={vi.fn()} /></>);
    vi.spyOn(screen.getByRole('banner'), 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 50));
    vi.spyOn(screen.getByRole('contentinfo'), 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 450, 360, 50));
    fireEvent.resize(window);
    const card = popover()!;
    expect(card.style.top).toBe('108px');
    expect(card.style.maxHeight).toBe('326px');
    expect(card.style.transformOrigin).toContain('top');
    bounds.mockReturnValue(new DOMRect(20, 400, 20, 20));
    fireEvent.resize(window);
    expect(card.style.top).toBe('66px');
    expect(card.style.maxHeight).toBe('326px');
    expect(card.style.transformOrigin).toContain('bottom');
    vi.stubGlobal('innerWidth', 900);
    fireEvent.resize(window);
    expect(card.style.left).toBe('48px');
    expect(card.style.transformOrigin).toContain('left');
    bounds.mockReturnValue(new DOMRect(840, 230, 20, 20));
    fireEvent.resize(window);
    expect(card.style.left).toBe('512px');
    expect(card.style.transformOrigin).toContain('right');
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
      expect(left).toBeGreaterThanOrEqual(16);
      expect(top).toBeGreaterThanOrEqual(16);
      expect(left + w).toBeLessThanOrEqual(width - 16);
      expect(top + Math.min(maxHeight, 300)).toBeLessThanOrEqual(height - 16);
      vi.stubGlobal('innerWidth', 260);
      fireEvent.resize(window);
      const [newLeft, newWidth] = position();
      expect(newLeft + newWidth).toBeLessThanOrEqual(244);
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
