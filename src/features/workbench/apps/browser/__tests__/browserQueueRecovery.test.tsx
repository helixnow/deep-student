import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotificationContainer } from '@/components/NotificationContainer';
import { queueSavedFlashcard, queueSavedFlashcards } from '@/components/anki/utils/queueSavedFlashcard';
import { BrowserRegionPickerOverlay } from '../BrowserRegionPickerOverlay';
import { RemoteExcerptMenu } from '../RemoteExcerptMenu';

const { enqueue, createCard, readSelection } = vi.hoisted(() => ({
  enqueue: vi.fn(),
  createCard: vi.fn(),
  readSelection: vi.fn(),
}));

vi.mock('@/utils/chatApi', () => ({ enqueueAnkiLibraryCard: enqueue }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
}));
vi.mock('../browserStudyActions', () => ({
  createBrowserFlashcardAndEnqueue: createCard,
  saveBrowserExcerptAsNote: vi.fn(),
}));
vi.mock('@/features/browser', () => ({
  browserApi: { readVisibleSelection: readSelection },
  useBrowserSessionStore: {
    getState: () => ({
      sessionId: 'session', currentUrl: 'https://example.edu/', activeTabId: 'tab',
      documentRevision: 1, controlMode: 'user', loading: false,
    }),
  },
}));

const pageUrl = 'https://example.edu/';
const retryButton = () => screen.getByRole('button', { name: 'common:retry' });
const unconfirmed = 'flashcards:library.create.queueUnconfirmed';
const confirmed = 'flashcards:library.create.queueConfirmed';

beforeEach(() => {
  vi.stubGlobal('matchMedia', (media: string) => ({
    media, matches: media.includes('prefers-reduced-motion'),
    addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
  enqueue.mockReset().mockResolvedValue({ enqueued: 0 });
  createCard.mockReset();
  readSelection.mockReset().mockResolvedValue({
    documentToken: 'document', pageUrl, pageTitle: 'Example', selectionText: 'A selection',
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('saved flashcard recovery notifications', () => {
  it('replaces the single-card warning with confirmation and leaves custom feedback to the caller', async () => {
    render(<NotificationContainer />);
    enqueue.mockRejectedValueOnce(new Error('busy'));
    await act(async () => { await queueSavedFlashcard('one'); });
    expect(screen.getByText(unconfirmed)).toBeVisible();
    await act(async () => { fireEvent.click(retryButton()); });
    expect(screen.queryByText(unconfirmed)).toBeNull();
    expect(screen.getByText(confirmed)).toBeVisible();

    const custom = vi.fn(async () => { await queueSavedFlashcard('two', custom); });
    enqueue.mockRejectedValueOnce(new Error('busy'));
    await act(async () => { await queueSavedFlashcard('two', custom); });
    await act(async () => { fireEvent.click(retryButton()); });
    expect(custom).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls.flat()).toEqual(['one', 'one', 'two', 'two']);
    expect(screen.getAllByText(confirmed)).toHaveLength(1);
    expect(screen.queryByText('x2')).toBeNull();
  });

  it('keeps the latest batch retry usable after an older retry succeeds late', async () => {
    render(<NotificationContainer />);
    const busy = new Error('busy');
    let confirm!: () => void;
    enqueue.mockRejectedValueOnce(busy).mockResolvedValueOnce({ enqueued: 0 });
    await act(async () => { await queueSavedFlashcards([' c1 ', 'c2', 'c1']); });
    // A single-card operation must not invalidate the original batch, even with only c1 pending.
    await act(async () => { await queueSavedFlashcard('c1'); });
    enqueue.mockImplementationOnce(() => new Promise<void>(resolve => { confirm = resolve; }));
    fireEvent.click(retryButton());
    expect(enqueue).toHaveBeenLastCalledWith('c1');

    enqueue.mockRejectedValueOnce(busy);
    await act(async () => { await queueSavedFlashcards(['c2', 'c1']); });
    await act(async () => { confirm(); });
    expect(screen.queryByText(confirmed)).toBeNull();
    expect(retryButton()).toBeEnabled();
    await act(async () => { fireEvent.click(retryButton()); });
    expect(enqueue.mock.calls.flat()).toEqual(['c1', 'c2', 'c1', 'c1', 'c2', 'c1', 'c2']);
    expect(screen.queryByText(unconfirmed)).toBeNull();
    expect(screen.getByText(confirmed)).toBeVisible();
  });

  it('keeps one retry target while the unconfirmed batch shrinks and replaces it on success', async () => {
    render(<NotificationContainer />);
    const busy = new Error('busy');
    enqueue.mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
    await act(async () => { await queueSavedFlashcards(['z', '', 'a', 'z', ' ']); });
    enqueue.mockResolvedValueOnce({ enqueued: 0 }).mockRejectedValueOnce(busy);
    await act(async () => { fireEvent.click(retryButton()); });
    expect(screen.getAllByText(unconfirmed)).toHaveLength(1);
    await act(async () => { fireEvent.click(retryButton()); });
    expect(enqueue.mock.calls.flat()).toEqual(['z', 'a', 'z', 'a', 'a']);
    expect(screen.queryByText(unconfirmed)).toBeNull();
    expect(screen.getByText(confirmed)).toBeVisible();
  });

  it('prevents a superseded single-card retry from publishing success over a newer warning', async () => {
    render(<NotificationContainer />);
    const busy = new Error('busy');
    let resolveStale!: () => void;
    const staleSuccess = vi.fn();
    const freshSuccess = vi.fn();

    enqueue.mockRejectedValueOnce(busy);
    const staleRetry = async () => {
      if (await queueSavedFlashcard('word-1', staleRetry)) staleSuccess();
    };
    await act(staleRetry);

    enqueue.mockImplementationOnce(() => new Promise<void>(resolve => { resolveStale = resolve; }));
    fireEvent.click(retryButton());

    enqueue.mockRejectedValueOnce(busy);
    const freshRetry = async () => {
      if (await queueSavedFlashcard('word-1', freshRetry)) freshSuccess();
    };
    await act(freshRetry);

    await act(async () => { resolveStale(); });
    expect(staleSuccess).not.toHaveBeenCalled();
    expect(screen.getByText(unconfirmed)).toBeVisible();

    enqueue.mockResolvedValueOnce({ enqueued: 1 });
    await act(async () => { fireEvent.click(retryButton()); });
    expect(freshSuccess).toHaveBeenCalledTimes(1);
  });

  it('evicts oldest unconfirmed batch owners so abandoned failures do not grow unboundedly', async () => {
    const busy = new Error('busy');
    let resolveOldest!: () => void;
    enqueue.mockImplementationOnce(() => new Promise<void>(resolve => { resolveOldest = resolve; }));
    const oldestPromise = queueSavedFlashcard('evicted-0');
    for (let i = 1; i <= 140; i += 1) {
      enqueue.mockRejectedValueOnce(busy);
      await queueSavedFlashcard(`evicted-${i}`);
    }
    resolveOldest();
    expect(await oldestPromise).toBe(false);
  });
});

describe('browser capture lifecycle', () => {
  beforeEach(() => {
    createCard.mockResolvedValueOnce({ ok: false, persisted: false, queued: false })
      .mockResolvedValueOnce({ ok: false, persisted: true, queued: false });
  });

  it('keeps a failed excerpt editable, then closes it as soon as persistence is confirmed', async () => {
    render(<RemoteExcerptMenu sessionId="session" pageUrl={pageUrl} />);
    fireEvent.click(screen.getByTestId('wb-browser-excerpt'));
    fireEvent.click(await screen.findByText('browser.excerptCard'));
    expect(await screen.findByText('browser.excerptState.failed')).toBeVisible();
    expect(screen.getByText('A selection')).toBeInTheDocument();
    fireEvent.click(screen.getByText('browser.excerptCard'));
    await waitFor(() => expect(screen.queryByText('browser.excerptCard')).toBeNull());
    expect(createCard).toHaveBeenCalledTimes(2);
  });

  it('retains the same region after save failure and dismisses it on pending enqueue', async () => {
    vi.stubGlobal('PointerEvent', MouseEvent);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const close = vi.fn();
    render(<BrowserRegionPickerOverlay open imageDataUrl="data:image/png;base64,QUFCQg=="
      viewportWidth={320} viewportHeight={240} pageUrl={pageUrl} pageTitle="Example"
      onCancel={close} onConfirm={vi.fn()} onCreateFlashcard={createCard} />);
    const canvas = screen.getByTestId('wb-browser-region-picker-canvas');
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 240));
    fireEvent.pointerDown(canvas, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(canvas, { clientX: 90, clientY: 50 });
    const save = screen.getByTestId('wb-browser-picker-make-flashcard');
    await act(async () => { fireEvent.click(save); });
    expect(close).not.toHaveBeenCalled();
    expect(save).toBeEnabled();
    await act(async () => { fireEvent.click(save); });
    expect(close).toHaveBeenCalledTimes(1);
    expect(createCard.mock.calls.map(([payload]) => payload.rect)).toEqual([
      { x: 10, y: 10, width: 80, height: 40 },
      { x: 10, y: 10, width: 80, height: 40 },
    ]);
  });
});
