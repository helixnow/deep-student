import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand';
import { createCompactionSlice } from '../../core/store/slices/compactionSlice';
import { createInitialState, type GetState } from '../../core/store/types';
import type { Block, ChatStore } from '../../core/types';
import { MessageList } from '../MessageList';
import { getChatMessageListScrollHandle, whenChatMessageListReady } from '../messageListScrollRegistry';
import { StreamPreferencesProvider } from '../renderers/StreamPreferencesContext';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/lib/scroll-platform', () => ({
  detectScrollPlatform: () => ({ preferNativeScrollbars: true }),
}));
vi.mock('../MessageItem', () => ({
  MessageItem: ({ messageId }: { messageId: string }) => <span>{messageId}</span>,
}));
vi.mock('../../hooks/useMessageSearch', () => ({ useMessageSearch: () => [] }));

// Real MessageList, ScrollArea, TanStack virtualizer and store pagination action.
// jsdom supplies no layout or native scroll events. Give each viewport a clamped
// offset, then deliver pending scroll events before the next animation frame.
const ids = (start: number, count: number) => Array.from({ length: count }, (_, i) => 'm' + (start + i));
function session(sessionId: string, messageOrder: string[], extra: Partial<ChatStore> = {}) {
  return createStore<ChatStore>((set, get) => ({
    ...createInitialState(sessionId),
    ...createCompactionSlice((patch) => set(patch as Partial<ChatStore>), get as GetState),
    messageOrder,
    getMessage: () => undefined,
    isDataLoaded: true,
    ...extra,
  } as ChatStore));
}

const frames = new Map<number, FrameRequestCallback>();
const pendingScroll = new Set<HTMLElement>();
const observers = new Map<ResizeObserverCallback, Set<Element>>();
const sizes = new Map<string, number>();
let width = 360;
let height = 400;
let nextFrame = 0;
const rowHeight = (row: HTMLElement) => sizes.get(row.dataset.chatMessageId!) ?? 120;
const viewportOf = (node: HTMLElement) => node.closest<HTMLElement>('.scroll-area--native')!;
const bannerHeight = (viewport: HTMLElement) => viewport.querySelector('[data-testid="history-pagination-banner"]') ? 44 : 0;
const floor = (el: HTMLElement) => el.scrollHeight - el.clientHeight;
function resize(element: Element) {
  act(() => {
    for (const [callback, elements] of [...observers]) {
      if (elements.has(element)) callback([{ target: element } as ResizeObserverEntry], {} as ResizeObserver);
    }
  });
}
// TanStack removes its listener on unmount but leaves the trailing scroll
// callback scheduled. Track only timers created by these synthetic scrolls.
const scrollTimers = new Set<ReturnType<typeof window.setTimeout>>();

function dispatchScroll(viewport: HTMLElement) {
  const timers = vi.spyOn(viewport.ownerDocument.defaultView!, 'setTimeout');
  try {
    fireEvent.scroll(viewport);
  } finally {
    for (const result of timers.mock.results) {
      if (result.type === 'return') scrollTimers.add(result.value);
    }
    timers.mockRestore();
  }
}

async function advance(count = 1) {
  for (let i = 0; i < count; i++) {
    await act(async () => {
      for (const viewport of [...pendingScroll]) {
        pendingScroll.delete(viewport);
        if (viewport.isConnected) dispatchScroll(viewport);
      }
      for (const [id, callback] of [...frames]) {
        if (frames.delete(id)) callback(performance.now());
      }
    });
  }
}
function readAt(viewport: HTMLElement, top: number) {
  viewport.scrollTop = top;
  pendingScroll.delete(viewport);
  dispatchScroll(viewport);
}

function enableVirtualScroll() {
  const viewport = viewportOf(screen.getByRole('log'));
  viewport.scrollTo = (options: ScrollToOptions | number, top?: number) => {
    viewport.scrollTop = typeof options === 'number' ? top ?? 0 : options.top ?? 0;
  };
  return viewport;
}

beforeEach(() => {
  height = 400;
  width = 360;
  const offsets = new WeakMap<Element, number>();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  vi.stubGlobal('ResizeObserver', class {
    elements = new Set<Element>();
    constructor(public callback: ResizeObserverCallback) { observers.set(callback, this.elements); }
    observe(element: Element) { this.elements.add(element); }
    unobserve(element: Element) { this.elements.delete(element); }
    disconnect() { this.elements.clear(); }
  });
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(() => width);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    if (this.dataset.testid === 'history-pagination-banner') return 44;
    return this.dataset.chatMessageId ? rowHeight(this) : height;
  });
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(() => height);
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    const log = this.querySelector<HTMLElement>('[role="log"]');
    if (!log) return height;
    const content = parseFloat(log.style.height) || Array.from(log.children)
      .reduce((sum, row) => sum + rowHeight(row as HTMLElement), parseFloat(log.style.paddingBottom) || 0);
    return Math.max(height, bannerHeight(this) + content + 56);
  });
  vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) {
    return Math.min(offsets.get(this) ?? 0, floor(this));
  });
  vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, top: number) {
    const next = Math.max(0, Math.min(top, floor(this)));
    if (this.scrollTop !== next) pendingScroll.add(this);
    offsets.set(this, next);
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const viewport = viewportOf(this);
    if (!viewport || viewport === this) return new DOMRect(0, 0, width, height);
    let top = bannerHeight(viewport) - viewport.scrollTop;
    if (!this.dataset.chatMessageId) return new DOMRect(0, top, width, this.offsetHeight);
    if (this.dataset.index) top += parseFloat(this.style.top);
    else {
      for (const row of this.parentElement!.children) {
        if (row === this) break;
        top += rowHeight(row as HTMLElement);
      }
    }
    return new DOMRect(0, top, width, rowHeight(this));
  });
});

afterEach(() => {
  cleanup();
  for (const timer of scrollTimers) window.clearTimeout(timer);
  scrollTimers.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  frames.clear();
  observers.clear();
  pendingScroll.clear();
  sizes.clear();
});

describe('MessageList viewport lifecycle', () => {
  it('places virtual rows in layout coordinates so sticky actions stay in the viewport', async () => {
    const store = session('virtual-actions', ids(0, 67));
    render(<MessageList store={store} />);
    await advance(3);
    const log = screen.getByRole('log');
    const last = log.querySelector<HTMLElement>('[data-index="66"]')!;
    expect(parseFloat(last.style.top)).toBeGreaterThan(height);
    expect(last.style.transform).toBe('');
    expect(last.getBoundingClientRect().bottom).toBeLessThanOrEqual(height);
  });

  it('releases a short thread from the very long previous thread’s rendering threshold', async () => {
    const big = session('big', ids(1, 5), {
      blocks: new Map([['long', { content: '中A'.repeat(100_001) } as Block]]),
    });
    const small = session('small', ids(6, 5));
    const list = render(<MessageList store={big} />);
    await advance(3);
    expect(screen.getByRole('log').querySelector('[data-index]')).not.toBeNull();
    list.rerender(<MessageList store={small} />);
    await advance(3);
    expect(screen.getByRole('log').querySelector('[data-index]')).toBeNull();
  });

  it('ignores a pending source jump when the same viewport starts displaying another session', async () => {
    const old = session('old', ids(10, 7), { hasMoreHistory: true });
    const next = session('next', ids(1, 7));
    let release!: () => void;
    const page = new Promise<void>((resolve) => { release = resolve; });
    old.getState().setLoadEarlierMessagesCallback(async () => {
      await page;
      old.setState({ messageOrder: ids(1, 16), hasMoreHistory: false });
    });
    const list = render(<MessageList store={old} />);
    await advance(2);
    const handle = getChatMessageListScrollHandle('old')!;
    const lookup = handle.scrollToMessage('m1');
    list.rerender(<MessageList store={next} />);
    await advance(2);
    const viewport = viewportOf(screen.getByRole('log'));
    release();
    expect((await lookup).status).toBe('view_not_ready');
    expect(viewport.scrollTop).toEqual(floor(viewport));
    expect((await handle.scrollToMessage('m1')).status).toBe('view_not_ready');
  });

  it('does not take a cold-start request or a find shortcut in a suspended copy', async () => {
    const store = session('shared', ids(1, 8));
    const ready = vi.fn();
    const cancel = whenChatMessageListReady('shared', ready);
    render(
      <div data-wb-window-id="background">
        <StreamPreferencesProvider suspended><MessageList store={store} /></StreamPreferencesProvider>
      </div>,
    );
    expect(ready).not.toHaveBeenCalled();
    render(<div data-wb-window-id="front" data-focused="true"><MessageList store={store} /></div>);
    expect(ready.mock.calls[0][0].windowId).toBe('front');
    cancel();
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    expect(screen.getAllByRole('search')).toHaveLength(1);
  });

  it('respects a small upward motion while streaming and restores focus on keyboard jump', async () => {
    const store = session('stream', ids(1, 8), { sessionStatus: 'streaming' });
    render(<MessageList store={store} />);
    await advance(2);
    const log = screen.getByRole('log');
    const viewport = viewportOf(log);
    const reader = floor(viewport) - 22;
    fireEvent.wheel(viewport, { deltaY: -22 });
    readAt(viewport, reader);
    sizes.set('m8', 460);
    resize(log);
    expect(viewport.scrollTop).toBe(reader);
    const jump = screen.getByRole('button', { name: 'messageList.scrollToBottom' });
    jump.focus();
    await userEvent.keyboard('{Enter}');
    expect(viewport).toHaveFocus();
    expect(viewport.scrollTop).toBe(floor(viewport));
    expect(jump).toHaveAttribute('tabindex', '-1');
  });

  it('keeps the reader in a tall virtual row when more media appears below the fold', async () => {
    const store = session('media', ids(0, 100));
    sizes.set('m51', 900);
    render(<MessageList store={store} />);
    const viewport = enableVirtualScroll();
    await advance(3);
    const log = screen.getByRole('log');
    readAt(viewport, 51 * 120 + 110);
    const row = log.querySelector<HTMLElement>('[data-chat-message-id="m51"]')!;
    resize(row);
    readAt(viewport, 51 * 120 + 160);
    const before = viewport.scrollTop;
    sizes.set('m51', 1450);
    resize(row);
    expect(viewport.scrollTop).toBe(before);
  });

  it('counts the pagination banner when deciding whether a resizing row is entirely above the viewport', async () => {
    const store = session('bounds', ids(0, 100), { earlierHistoryExhausted: true });
    render(<MessageList store={store} />);
    const viewport = enableVirtualScroll();
    await advance(3);
    readAt(viewport, 6100);
    readAt(viewport, 6130);
    const row = viewport.querySelector<HTMLElement>('[data-chat-message-id="m50"]')!;
    expect(row.getBoundingClientRect().bottom).toBe(34);
    sizes.set('m50', 420);
    resize(row);
    expect(viewport.scrollTop).toBe(6130);
    const above = viewport.querySelector<HTMLElement>('[data-chat-message-id="m49"]')!;
    sizes.set('m49', 200);
    resize(above);
    expect(viewport.scrollTop).toBe(6210);
  });

  it('preserves a virtual anchor while adding a page above and a reply below it together', async () => {
    const store = session('pages', ids(80, 500));
    render(<MessageList store={store} />);
    const viewport = enableVirtualScroll();
    await advance(3);
    readAt(viewport, 123 * 120 + 25);
    const row = () => viewport.querySelector<HTMLElement>('[data-chat-message-id="m203"]');
    expect(row()?.getBoundingClientRect().top).toBe(-25);
    act(() => store.setState({ messageOrder: ids(0, 581) }));
    await advance(2);
    expect(row()?.getBoundingClientRect().top).toBe(-25);
    expect(document.querySelector('[data-slot="message-list-unseen-dot"]')).toBeInTheDocument();
  });

  it('honors a new selection before an older request completes, including when pages arrive late', async () => {
    const store = session('latest', ids(10, 7), { hasMoreHistory: true });
    let release!: () => void;
    const page = new Promise<void>((resolve) => { release = resolve; });
    store.getState().setLoadEarlierMessagesCallback(async () => {
      await page;
      // As in prependHistoryFromBackend, the final page keeps the banner's space.
      store.setState({ messageOrder: ids(7, 10), hasMoreHistory: false, earlierHistoryExhausted: true });
    });
    render(<MessageList store={store} />);
    await advance(3);
    const handle = getChatMessageListScrollHandle('latest')!;
    const slow = handle.scrollToMessage('m7');
    await advance();
    const recent = await handle.scrollToMessage('m12');
    await advance();
    await act(async () => { release(); });
    expect((await slow).status).toBe('view_not_ready');
    expect(recent.element?.getBoundingClientRect().top).toBe(0);
  });

  it('does not lose follow when the target already fits at the bottom and scroll fires no event', async () => {
    const store = session('fits', ids(0, 7));
    render(<MessageList store={store} />);
    await advance(3);
    const log = screen.getByRole('log');
    const viewport = viewportOf(log);
    const result = await getChatMessageListScrollHandle('fits')!.scrollToMessage('m6');
    expect(result.status).toBe('scrolled');
    sizes.set('m6', 220);
    resize(log);
    expect(viewport.scrollTop).toBe(floor(viewport));
  });

  it('accounts for a floating keyboard inset even if the log content box never resizes', async () => {
    const store = session('input', ids(0, 7));
    render(<div className="chat-v2">
      <MessageList store={store} />
      <div className="unified-input-docked" data-testid="composer" />
    </div>);
    const input = screen.getByTestId('composer');
    const bounds = vi.spyOn(input, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, height, width, 96));
    const log = screen.getByRole('log');
    const viewport = viewportOf(log);
    await advance(2);
    bounds.mockReturnValue(new DOMRect(0, height - 96, width, 96));
    resize(input);
    await advance(2);
    expect(log.style.paddingBottom).toBe('96px');
    const list = log.closest<HTMLElement>('[data-slot="message-list"]')!;
    expect(list.style.getPropertyValue('--chat-input-overlap')).toBe('96px');
    expect(viewport.scrollTop).toBe(floor(viewport));
    bounds.mockReturnValue(new DOMRect(0, height, width, 96));
    resize(input);
    await advance(2);
    expect(list.style.getPropertyValue('--chat-input-overlap')).toBe('0px');
  });

  it('routes find to one focused window even with multiple visible copies and ignores IME escape', () => {
    const store = session('find', ids(1, 7));
    render(<>
      <div data-wb-window-id="back"><MessageList store={store} /></div>
      <div data-wb-window-id="front" data-focused="true"><MessageList store={store} /></div>
    </>);
    fireEvent.keyDown(window, { key: 'f', metaKey: true });
    expect(screen.getAllByRole('search')).toHaveLength(1);
    fireEvent.keyDown(window, { key: 'Escape', isComposing: true });
    expect(screen.getByRole('search')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('search')).toBeNull();
  });

  it('reports unavailable for a linked message in a loaded empty thread', async () => {
    const store = session('empty', []);
    render(<MessageList store={store} searchTarget={{ messageId: 'gone', query: '词' }} />);
    await advance(2);
    expect(showGlobalNotification).toHaveBeenCalledTimes(1);
    expect(await getChatMessageListScrollHandle('empty')!.scrollToMessage('gone'))
      .toEqual({ status: 'message_not_found' });
  });

  it('locates the fourth message across 100 pages and keeps the rendered window bounded', async () => {
    const store = session('deep', ids(10000, 80), { hasMoreHistory: true });
    let start = 10000;
    const page = vi.fn(async () => {
      start -= 100;
      store.setState((state) => ({
        messageOrder: [...ids(start, 100), ...state.messageOrder],
        hasMoreHistory: start > 0,
        earlierHistoryExhausted: start === 0,
      }));
    });
    store.getState().setLoadEarlierMessagesCallback(page);
    render(<MessageList store={store} />);
    const viewport = enableVirtualScroll();
    await advance(3);
    const result = vi.fn();
    await act(async () => {
      void getChatMessageListScrollHandle('deep')!.scrollToMessage('m3').then(result);
    });
    await advance(6);
    expect(page).toHaveBeenCalledTimes(100);
    const row = viewport.querySelector<HTMLElement>('[data-chat-message-id="m3"]');
    expect(row?.getBoundingClientRect().top).toBe(0);
    expect(result).toHaveBeenCalledWith({ status: 'scrolled', element: row });
    expect(viewport.querySelectorAll('[data-chat-message-id]').length).toBeLessThan(20);
    const jump = screen.getByRole('button', { name: 'messageList.scrollToBottom' });
    fireEvent.pointerDown(jump, { pointerType: 'touch' });
    fireEvent.pointerUp(jump, { pointerType: 'touch' });
    fireEvent.click(jump, { detail: 1 });
    await advance(2);
    expect(viewport.scrollTop).toBe(floor(viewport));
    expect(viewport.querySelector('[data-chat-message-id="m10079"]')).toBeInTheDocument();
  });

  it('keeps the retry button focused after failure, prevents duplicates and restores keyboard scrolling', async () => {
    const store = session('retry', ids(10, 7), { hasMoreHistory: true });
    let reject!: (error: Error) => void;
    const page = vi.fn<() => Promise<void>>()
      .mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }))
      .mockImplementationOnce(async () => {
        store.setState({ messageOrder: ids(7, 10), hasMoreHistory: false, earlierHistoryExhausted: true });
      });
    store.getState().setLoadEarlierMessagesCallback(page);
    render(<MessageList store={store} />);
    await advance(2);
    const viewport = viewportOf(screen.getByRole('log'));
    const button = screen.getByRole('button', { name: 'history.loadEarlier' });
    button.focus();
    await userEvent.keyboard('{Enter}');
    expect(button).toHaveAttribute('aria-busy', 'true');
    fireEvent.click(button);
    readAt(viewport, 5);
    await act(async () => { reject(new Error('offline')); });
    expect(button).toHaveFocus();
    expect(button).toHaveAccessibleName('history.loadFailedRetry');
    expect(screen.getByRole('status')).toHaveTextContent('history.loadFailedRetry');
    readAt(viewport, 0);
    await advance(2);
    expect(page).toHaveBeenCalledTimes(1);
    await userEvent.keyboard(' ');
    await advance(2);
    expect(page).toHaveBeenCalledTimes(2);
    expect(screen.getByText('history.exhausted')).toBeInTheDocument();
    expect(viewport).toHaveFocus();
  });

  it('keeps an underfilled, empty history recoverable when the adapter is not yet bound', async () => {
    const store = session('recover', [], { hasMoreHistory: true });
    render(<MessageList store={store} />);
    await advance(2);
    const retry = screen.getByRole('button', { name: 'history.loadFailedRetry' });
    const callback = vi.fn(async () => {
      store.setState({ messageOrder: ids(0, 5), hasMoreHistory: false, earlierHistoryExhausted: true });
    });
    act(() => store.getState().setLoadEarlierMessagesCallback(callback));
    fireEvent.click(retry);
    await advance(2);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('log').children).toHaveLength(5);
    expect(screen.getByRole('status')).toHaveTextContent('messageList.srHistory');
  });

  it('stops an underfilled viewport at a repeated page and can load again on explicit retry', async () => {
    const store = session('repeat', ids(10, 1), { hasMoreHistory: true });
    const callback = vi.fn<() => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockImplementation(async () => {
        store.setState({ messageOrder: ids(1, 10), hasMoreHistory: false, earlierHistoryExhausted: true });
      });
    store.getState().setLoadEarlierMessagesCallback(callback);
    render(<MessageList store={store} />);
    await advance(3);
    expect(callback).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'history.loadFailedRetry' }));
    await advance(2);
    expect(callback).toHaveBeenCalledTimes(2);
    expect(screen.getByText('history.exhausted')).toBeInTheDocument();
  });

  it.each([[360, 640], [430, 780], [844, 360], [610, 480]])(
    'preserves a reader offset and keeps the last line visible through keyboard resizing at %dx%d',
    async (w, h) => {
      width = w;
      height = h;
      const store = session('size', ids(0, 8));
      render(<ContainerSizeProvider width={w} height={h}><MessageList store={store} /></ContainerSizeProvider>);
      const viewport = viewportOf(screen.getByRole('log'));
      await advance(2);
      expect(viewport).toHaveAccessibleName('common:searchFeedback.messages');
      height -= 180;
      resize(viewport);
      expect(viewport.scrollTop).toBe(floor(viewport));
      readAt(viewport, 140);
      height += 180;
      resize(viewport);
      expect(viewport.scrollTop).toBe(140);
    },
  );

  it('starts at the latest message after clearing and repopulating the same store', async () => {
    const store = session('again', ids(0, 8));
    render(<MessageList store={store} />);
    await advance(2);
    readAt(viewportOf(screen.getByRole('log')), 80);
    act(() => store.setState({ messageOrder: [] }));
    expect(screen.queryByRole('log')).toBeNull();
    act(() => store.setState({ messageOrder: ids(20, 9) }));
    await advance(2);
    const viewport = viewportOf(screen.getByRole('log'));
    expect(viewport.scrollTop).toBe(floor(viewport));
    expect(screen.queryByRole('button', { name: 'messageList.scrollToBottom' })).toBeNull();
  });

  it('does not overwrite an upward scroll when the media resize arrives before the scroll event', async () => {
    const store = session('race', ids(0, 9), { sessionStatus: 'streaming' });
    render(<MessageList store={store} />);
    await advance(2);
    const log = screen.getByRole('log');
    const viewport = viewportOf(log);
    const reader = floor(viewport) - 100;
    viewport.scrollTop = reader;
    sizes.set('m8', 900);
    resize(log);
    await advance();
    expect(viewport.scrollTop).toBe(reader);
    fireEvent.click(screen.getByRole('button', { name: 'messageList.scrollToBottom' }), { detail: 1 });
    expect(viewport.scrollTop).toBe(floor(viewport));
  });

  it('leaves a source request cancelled before the first page untouched and stops a second one on reader scroll', async () => {
    const store = session('cancel', ids(30, 8), { hasMoreHistory: true });
    let release!: () => void;
    const page = new Promise<void>((resolve) => { release = resolve; });
    const load = vi.fn(async () => {
      await page;
      store.setState({ messageOrder: ids(28, 10) });
    });
    store.getState().setLoadEarlierMessagesCallback(load);
    render(<MessageList store={store} />);
    await advance(2);
    const handle = getChatMessageListScrollHandle('cancel')!;
    const controller = new AbortController();
    controller.abort();
    expect(await handle.scrollToMessage('m0', controller.signal)).toEqual({ status: 'view_not_ready' });
    expect(load).not.toHaveBeenCalled();
    const result = handle.scrollToMessage('m0');
    await advance();
    const viewport = viewportOf(screen.getByRole('log'));
    readAt(viewport, 310);
    await act(async () => { release(); });
    expect(await result).toEqual({ status: 'view_not_ready' });
    expect(load).toHaveBeenCalledTimes(1);
    expect(viewport.scrollTop).toBe(550);
  });

  it('does not consume the only ready event before a suspended list becomes active', async () => {
    const store = session('resume', ids(0, 24));
    const renderView = (suspended: boolean) => (
      <StreamPreferencesProvider suspended={suspended}><MessageList store={store} /></StreamPreferencesProvider>
    );
    const view = render(renderView(true));
    const done = vi.fn();
    const cancel = whenChatMessageListReady('resume', (handle) => {
      void handle.scrollToMessage('m1').then(done);
    });
    expect(getChatMessageListScrollHandle('resume')).toBeNull();
    view.rerender(renderView(false));
    await advance(4);
    expect(done.mock.calls[0]?.[0].status).toBe('scrolled');
    expect(done.mock.calls[0][0].element.getBoundingClientRect().top).toBe(0);
    view.rerender(renderView(true));
    expect(getChatMessageListScrollHandle('resume')).toBeNull();
    cancel();
  });

  it('measures the current composer instead of another embedded thread’s dock', async () => {
    const store = session('outer', ids(1, 8));
    render(<div className="chat-v2">
      <div className="chat-v2"><div className="unified-input-docked" data-testid="embedded" /></div>
      <MessageList store={store} />
      <div className="unified-input-docked" data-testid="outer" />
    </div>);
    vi.spyOn(screen.getByTestId('embedded'), 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 90, width, 100));
    vi.spyOn(screen.getByTestId('outer'), 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 360, width, 100));
    await advance(2);
    expect(screen.getByRole('log')).toHaveStyle({ paddingBottom: '40px' });
  });

  it('returns focus to the viewport if a keyboard-focused jump is hidden by a pointer scroll', async () => {
    const store = session('focus', ids(1, 6));
    render(<MessageList store={store} />);
    await advance(2);
    const viewport = viewportOf(screen.getByRole('log'));
    readAt(viewport, 120);
    const button = screen.getByRole('button', { name: 'messageList.scrollToBottom' });
    button.focus();
    fireEvent.wheel(viewport, { deltaY: 500 });
    readAt(viewport, floor(viewport));
    expect(button).toHaveAttribute('tabindex', '-1');
    expect(viewport).toHaveFocus();
  });

  it('fills a viewport that has grown after closing the keyboard, stopping after the first full page', async () => {
    const store = session('grow', ids(8, 5), { hasMoreHistory: true });
    const load = vi.fn(async () => { store.setState({ messageOrder: ids(0, 13) }); });
    store.getState().setLoadEarlierMessagesCallback(load);
    render(<MessageList store={store} />);
    await advance(2);
    expect(load).not.toHaveBeenCalled();
    const viewport = viewportOf(screen.getByRole('log'));
    height = 780;
    resize(viewport);
    await advance(2);
    expect(load).toHaveBeenCalledTimes(1);
    expect(viewport.scrollTop).toBe(floor(viewport));
  });
});
