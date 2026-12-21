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
