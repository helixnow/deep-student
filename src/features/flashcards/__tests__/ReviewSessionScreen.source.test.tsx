import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeMock, dispatchMock, openTarget, notify } = vi.hoisted(() => ({
  invokeMock: vi.fn(async () => null as unknown),
  dispatchMock: vi.fn(),
  openTarget: vi.fn(),
  notify: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('@/components/anki/AnkiTemplateCardFace', () => ({
  AnkiTemplateCardFace: () => <div data-testid="card-face" />,
}));
vi.mock('@/hooks/useAnkiTemplateLoader', () => ({
  useAnkiTemplateLoader: () => ({ template: null, loading: false }),
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('@/events', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/events')>()),
  dispatchAppEvent: dispatchMock,
}));
vi.mock('../cardSource', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../cardSource')>()),
  openCardSourceTarget: openTarget,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { card?: string }) => ({
      'session.viewSource': '查看出处',
      'session.noSource': '没有出处',
      'session.sourceFailed': '暂时无法打开出处，请重试。',
      'session.askAi': '问 AI 这张卡',
      'session.front': '正面',
      'session.back': '背面',
      'session.askAiPrompt': `PROMPT\n${options?.card ?? ''}`,
    }[key] ?? key),
  }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

import { ReviewSessionScreen } from '../screens/ReviewSessionScreen';
import { useFsrsReviewStore, type ReviewCard } from '../store/fsrsReviewStore';
import { addTypedEventListener, dispatchTypedEvent } from '@/events/registry';

function seedCard(card: ReviewCard): void {
  useFsrsReviewStore.setState({
    screen: 'session',
    dueCards: [card],
    dueTotal: 1,
    queue: [card],
    queueIndex: 0,
    flipped: false,
    loading: false,
    ratingBusy: false,
    error: null,
    errorKind: null,
    lastRated: null,
    lastReview: null,
    lastSuspended: null,
    retryBatchRequest: null,
    sessionRatedCount: 0,
    sessionAgainCount: 0,
    remainingDueAfterSession: null,
    ratingPreviews: null,
    lastSchedule: null,
  });
}

describe('ReviewSessionScreen — back to the source while reviewing', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(null);
    dispatchMock.mockReset();
    openTarget.mockReset();
    notify.mockReset();
  });

  it('shows scroll actions only at the overflowing edges without flipping or rating the card', () => {
    seedCard({
      id: 's1', front: 'Q', back: 'A',
      extraFields: {
        _source_anchor: 'ds-anchor://v1/note/n?block=b1',
        _source_anchors_extra: JSON.stringify(['ds-anchor://v1/pdf/f?page=3', 'ds-anchor://v1/media/m?t=13000']),
      },
    });
    useFsrsReviewStore.setState({ flipped: true });
    render(<ReviewSessionScreen />);
    const row = screen.getByRole('group', { name: '查看出处' });
    const viewport = row.querySelector<HTMLElement>('.overflow-x-auto')!;
    const left = () => screen.queryByRole('button', { name: 'actions.scrollLeft' });
    const right = () => screen.queryByRole('button', { name: 'actions.scrollRight' });
    let width = 320;
    Object.defineProperties(viewport, {
      clientWidth: { get: () => width },
      scrollWidth: { value: 320 },
      scrollBy: { value: vi.fn() },
    });
    fireEvent.scroll(viewport);
    expect(left()).toBeNull();
    expect(right()).toBeNull();
    expect(viewport.style.maskImage).toBe('');
    width = 160;
    fireEvent.scroll(viewport);
    expect(left()).toBeNull();
    expect(viewport.style.maskImage).toContain('linear-gradient');
    fireEvent.click(right()!);
    expect(viewport.scrollBy).toHaveBeenCalledWith(expect.objectContaining({ left: 160 }));
    viewport.scrollLeft = 80;
    fireEvent.scroll(viewport);
    expect(left()).toBeTruthy();
    expect(right()).toBeTruthy();
    viewport.scrollLeft = 160;
    fireEvent.scroll(viewport);
    expect(right()).toBeNull();
    fireEvent.click(left()!);
    expect(viewport.scrollBy).toHaveBeenCalledWith(expect.objectContaining({ left: -160 }));
    width = 320;
    fireEvent.scroll(viewport);
    expect(viewport.style.maskImage).toBe('');
    expect(left()).toBeNull();
    expect(right()).toBeNull();
    expect(openTarget).not.toHaveBeenCalled();
    expect(useFsrsReviewStore.getState()).toMatchObject({ flipped: true, sessionRatedCount: 0 });
  });

  it('keeps a revealed card while reading sources, accepts note edits, and returns to the live queue', async () => {
    const extraFields = {
      _source_anchor: 'ds-anchor://v1/note/n?block=blk_1',
      _source_anchors_extra: JSON.stringify(['ds-anchor://v1/pdf/f?page=3']),
    };
    seedCard({ id: 's1', ankiCardId: 'a1', front: 'Q', back: 'A', extraFields });
    useFsrsReviewStore.setState({ flipped: true });
    const { rerender } = render(<ReviewSessionScreen />);
    expect(screen.getByRole('button', { name: '查看出处 session.backToNote' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '查看出处 p.3' }));
    expect(openTarget).toHaveBeenCalledWith({
      kind: 'anchor', anchorUri: 'ds-anchor://v1/pdf/f?page=3', locatorLabel: 'p.3',
    }, 'flashcards-review');
    rerender(<ReviewSessionScreen isActive={false} />);
    invokeMock.mockImplementation(async (name: string) => name === 'get_anki_library_card_content'
      ? { id: 'a1', stateId: 's1', front: 'Q', back: 'Edited', extra_fields: extraFields }
      : null);
    act(() => dispatchTypedEvent('fsrs:library-refresh', { reason: 'inline-note-sync', cardIds: ['a2'] }));
    expect(invokeMock).not.toHaveBeenCalledWith('get_anki_library_card_content', expect.anything());
    act(() => dispatchTypedEvent('fsrs:library-refresh', { reason: 'inline-note-sync', cardIds: ['a1'] }));
    await waitFor(() => expect(useFsrsReviewStore.getState().queue[0].back).toBe('Edited'));
    const navigate = vi.fn();
    const off = addTypedEventListener('NAVIGATE_TO_VIEW', navigate);
    try {
      fireEvent.click(screen.getByRole('button', { name: 'session.returnToCard' }));
      expect(navigate.mock.calls[0][0]).toEqual({ view: 'flashcards' });
      rerender(<ReviewSessionScreen />);
      expect(useFsrsReviewStore.getState()).toMatchObject({
        queue: [{ id: 's1', ankiCardId: 'a1', back: 'Edited' }], flipped: true, sessionRatedCount: 0,
      });
      expect(screen.queryByRole('button', { name: 'session.returnToCard' })).toBeNull();
    } finally {
      off();
    }
  });

  it('only offers the current review when a different card is now active', () => {
    seedCard({ id: 'one', front: 'Q', back: 'A', extraFields: { _source_anchor: 'ds-anchor://v1/pdf/f?page=3' } });
    useFsrsReviewStore.setState({ flipped: true });
    const { rerender } = render(<ReviewSessionScreen />);
    fireEvent.click(screen.getByRole('button', { name: '查看出处 p.3' }));
    rerender(<ReviewSessionScreen isActive={false} />);
    act(() => seedCard({ id: 'two', front: 'Q2', back: 'A2' }));
    expect(screen.queryByRole('button', { name: 'session.returnToCard' })).toBeNull();
    expect(screen.getByRole('button', { name: 'session.returnToReview' })).toBeTruthy();
    act(() => useFsrsReviewStore.setState(s => ({ sessionGeneration: s.sessionGeneration + 1 })));
    expect(screen.queryByRole('button', { name: 'session.returnToReview' })).toBeNull();
  });

  it('returns to the queue summary without rating a card suspended from its source note', async () => {
    seedCard({ id: 's1', ankiCardId: 'a1', front: 'Q', back: 'A',
      extraFields: { _source_anchor: 'ds-anchor://v1/note/n?block=b1' } });
    useFsrsReviewStore.setState({ flipped: true });
    const { rerender } = render(<ReviewSessionScreen />);
    fireEvent.click(screen.getByRole('button', { name: '查看出处 session.backToNote' }));
    rerender(<ReviewSessionScreen isActive={false} />);
    invokeMock.mockImplementation(async (name: string) => name === 'get_anki_library_card_content'
      ? { id: 'a1', stateId: 's1', suspended: true }
      : null);
    act(() => dispatchTypedEvent('fsrs:library-refresh', { reason: 'inline-note-sync', cardIds: ['a1'] }));
    await waitFor(() => expect(useFsrsReviewStore.getState().queue).toEqual([]));
    expect(useFsrsReviewStore.getState().sessionRatedCount).toBe(0);
    expect(screen.queryByRole('button', { name: 'session.returnToCard' })).toBeNull();
    expect(screen.getByRole('button', { name: 'session.returnToReview' })).toBeTruthy();
  });

  it('opens the task page from a revealed card, only resolving the source when clicked', async () => {
    const sourceRef = { kind: 'resource', id: 'file_bio', page: 17, quote: 'NADPH' };
    invokeMock.mockResolvedValue({ id: 'anki_1', sourceRef });
    seedCard({ id: 'state_1', ankiCardId: 'anki_1', front: 'Q', back: 'A', sourcePage: 17 });
    useFsrsReviewStore.setState({ flipped: true });
    render(<ReviewSessionScreen />);
    expect(invokeMock).not.toHaveBeenCalledWith('get_anki_library_card_content', expect.anything());
    fireEvent.click(screen.getByRole('button', { name: '查看出处 p.17' }));
    await waitFor(() => expect(openTarget).toHaveBeenCalledWith(
      { kind: 'ref', ref: sourceRef }, 'flashcards-review',
    ));
    expect(useFsrsReviewStore.getState()).toMatchObject({ queueIndex: 0, sessionRatedCount: 0, flipped: true });
  });

  it('looks up the card source only when the learner requests it', async () => {
    invokeMock.mockImplementation(async (cmd: string) => cmd === 'get_anki_library_card_content'
      ? { id: 'anki_1', front: '极限的定义', back: 'ε-δ', sourceRef: { kind: 'note', id: 'note_7', title: '高数笔记' } }
      : null);
    seedCard({ id: 'state_1', ankiCardId: 'anki_1', front: '极限的定义\n（课本 1.2）', back: 'ε-δ' });
    render(<ReviewSessionScreen />);
    expect(invokeMock).not.toHaveBeenCalledWith('get_anki_library_card_content', expect.anything());

    fireEvent.click(screen.getByTestId('fc-review-more-actions'));
    fireEvent.click(screen.getByTestId('fc-review-view-source'));
    await waitFor(() => expect(openTarget).toHaveBeenCalledWith(
      { kind: 'ref', ref: { kind: 'note', id: 'note_7', title: '高数笔记' } },
      'flashcards-review',
    ));
    expect(invokeMock).toHaveBeenCalledWith('get_anki_library_card_content', { cardId: 'anki_1' });
    expect(invokeMock).not.toHaveBeenCalledWith('list_anki_library_cards', expect.anything());
  });

  it('discards a delayed source lookup after skipping to another question', async () => {
    let resolveSource!: (value: unknown) => void;
    const lookup = new Promise(resolve => { resolveSource = resolve; });
    invokeMock.mockImplementation(async (cmd: string) => cmd === 'get_anki_library_card_content' ? lookup : null);
    seedCard({ id: 'one', ankiCardId: 'anki_1', front: 'Q', back: 'A', sourcePage: 17 });
    useFsrsReviewStore.getState().appendToQueue([{ id: 'two', ankiCardId: 'anki_2', front: 'Q2', back: 'A2' }]);
    useFsrsReviewStore.setState({ flipped: true });
    render(<ReviewSessionScreen />);
    fireEvent.click(screen.getByRole('button', { name: '查看出处 p.17' }));
    expect(invokeMock).toHaveBeenCalledWith('get_anki_library_card_content', { cardId: 'anki_1' });
    fireEvent.keyDown(window, { key: 's' });
    await act(async () => { resolveSource({ id: 'anki_1', sourceRef: { kind: 'note', id: 'note_1' } }); });
    expect(useFsrsReviewStore.getState().queue[0].id).toBe('two');
    expect(openTarget).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('does not attach a return action to another view during a pending source lookup', async () => {
    let resolveSource!: (value: unknown) => void;
    const lookup = new Promise(resolve => { resolveSource = resolve; });
    invokeMock.mockImplementation(async (cmd: string) => cmd === 'get_anki_library_card_content' ? lookup : null);
    seedCard({ id: 'one', ankiCardId: 'anki_1', front: 'Q', back: 'A', sourcePage: 17 });
    useFsrsReviewStore.setState({ flipped: true });
    const { rerender } = render(<ReviewSessionScreen />);
    fireEvent.click(screen.getByRole('button', { name: '查看出处 p.17' }));
    expect(invokeMock).toHaveBeenCalledWith('get_anki_library_card_content', { cardId: 'anki_1' });
    rerender(<ReviewSessionScreen isActive={false} />);
    await act(async () => { resolveSource({ id: 'anki_1', sourceRef: { kind: 'note', id: 'note_1' } }); });
    expect(openTarget).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'session.returnToCard' })).toBeNull();
    expect(notify).not.toHaveBeenCalled();
  });

  it('reports an unavailable PDF anchor and allows retry without changing the revealed card', async () => {
    const anchorUri = 'ds-anchor://v1/pdf/file_bio?page=17';
    seedCard({ id: 'one', ankiCardId: 'anki_1', front: 'Q', back: 'A',
      extraFields: { _origin_kind: 'pdf-quick-local', _source_anchor: anchorUri } });
    useFsrsReviewStore.setState({ flipped: true });
    openTarget.mockImplementationOnce(() => { throw new Error('viewer unavailable'); });
    render(<ReviewSessionScreen />);
    const source = screen.getByRole('button', { name: '查看出处 p.17' });
    fireEvent.click(source);
    await waitFor(() => expect(notify).toHaveBeenCalledWith('warning', '暂时无法打开出处，请重试。'));
    fireEvent.click(source);
    expect(openTarget).toHaveBeenLastCalledWith({ kind: 'anchor', anchorUri, locatorLabel: 'p.17' }, 'flashcards-review');
    expect(useFsrsReviewStore.getState()).toMatchObject({ flipped: true, sessionRatedCount: 0 });
  });

  it('keeps the same revealed card and supports retry after failing to read the library', async () => {
    const sourceRef = { kind: 'resource', id: 'file_bio', page: 17 };
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_anki_library_card_content') throw new Error('offline');
      return null;
    });
    const card = { id: 'state_1', ankiCardId: 'anki_1', front: 'Q', back: 'A' };
    seedCard(card);
    useFsrsReviewStore.setState({ flipped: true });
    render(<ReviewSessionScreen />);
    fireEvent.click(screen.getByTestId('fc-review-more-actions'));
    fireEvent.click(screen.getByTestId('fc-review-view-source'));
    await waitFor(() => expect(notify).toHaveBeenCalledWith('warning', '暂时无法打开出处，请重试。'));
    expect(openTarget).not.toHaveBeenCalled();
    invokeMock.mockResolvedValue({ id: 'anki_1', sourceRef });
    fireEvent.click(screen.getByTestId('fc-review-more-actions'));
    fireEvent.click(screen.getByTestId('fc-review-view-source'));
    await waitFor(() => expect(openTarget).toHaveBeenCalledWith(
      { kind: 'ref', ref: sourceRef }, 'flashcards-review',
    ));
    expect(useFsrsReviewStore.getState()).toMatchObject({
      queue: [card], queueIndex: 0, sessionRatedCount: 0, flipped: true,
    });
  });

  it('lets the menu handle keyboard activation without grading the answer', () => {
    seedCard({ id: 'state_1', ankiCardId: 'anki_1', front: 'Q', back: 'A' });
    useFsrsReviewStore.setState({ flipped: true });
    render(<ReviewSessionScreen />);
    fireEvent.keyDown(screen.getByTestId('fc-review-more-actions'), { key: 'Enter' });
    const action = screen.getByTestId('fc-review-view-source');
    expect(fireEvent.keyDown(action, { key: 'Enter' })).toBe(true);
    expect(fireEvent.keyDown(action, { key: ' ', code: 'Space' })).toBe(true);
    expect(useFsrsReviewStore.getState()).toMatchObject({ ratingBusy: false, sessionRatedCount: 0, flipped: true });
  });

  it('says so when the card has no recorded source', async () => {
    seedCard({ id: 'state_2', ankiCardId: 'anki_2', front: 'Q', back: 'A' });
    render(<ReviewSessionScreen />);
    fireEvent.click(screen.getByTestId('fc-review-more-actions'));
    fireEvent.click(screen.getByTestId('fc-review-view-source'));
    await waitFor(() => expect(notify).toHaveBeenCalledWith('info', '没有出处'));
    expect(openTarget).not.toHaveBeenCalled();
  });

  it('asks AI about the forgotten card in a fresh conversation', () => {
    seedCard({ id: 'state_3', ankiCardId: 'anki_3', front: '<b>导数</b>的定义', back: '极限 [PDF@file_x:3]' });
    render(<ReviewSessionScreen />);
    fireEvent.click(screen.getByTestId('fc-review-ask-ai'));
    const [eventName, detail] = dispatchMock.mock.calls.find(([name]) => name === 'PREFILL_CHAT_INPUT') ?? [];
    expect(eventName).toBe('PREFILL_CHAT_INPUT');
    expect(detail).toMatchObject({ autoSend: false, newSession: true });
    expect(detail.content).toContain('正面: 导数的定义');
    expect(detail.content).toContain('背面: 极限 第 3 页');
  });
});
