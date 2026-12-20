import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

vi.mock('@/features/flashcards/events', () => ({
  requestFlashcardsDueRefresh: vi.fn(),
}));

import { invoke } from '@tauri-apps/api/core';
import i18n from '@/i18n';
import { useFsrsReviewStore } from '@/features/flashcards/store/fsrsReviewStore';

const invokeMock = vi.mocked(invoke);

const cards = [
  { id: 'state-a', ankiCardId: 'anki-a', front: 'A', back: 'a' },
  { id: 'state-b', ankiCardId: 'anki-b', front: 'B', back: 'b' },
  { id: 'state-c', ankiCardId: 'anki-c', front: 'C', back: 'c' },
];

function stateRow(id: string, extra: Record<string, unknown> = {}) {
  return { id, anki_card_id: `anki-${id.slice(-1)}`, state: 2, last_review_ms: 1, ...extra };
}

describe('fsrsReviewStore burying', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en-US');
    invokeMock.mockReset();
    useFsrsReviewStore.setState({
      screen: 'session',
      sessionMode: 'batch',
      queue: cards.map((card) => ({ ...card })),
      queueIndex: 0,
      flipped: true,
      flippedAtMs: null,
      loading: false,
      ratingBusy: false,
      error: null,
      errorKind: null,
      lastReview: null,
      reviewHistory: [],
      lastSuspended: null,
      pendingRateOp: null,
      pendingExternalRateIds: [],
      sessionRatedCount: 0,
      sessionAgainCount: 0,
    });
  });

  it('hides siblings that the backend buried while rating', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'fsrs_rate') {
        return {
          logId: 'log-a',
          dueMs: Date.now() + 5 * 86_400_000,
          scheduledDays: 5,
          cardState: stateRow('state-a', { last_review_ms: Date.now() }),
          buriedSiblings: ['state-b'],
        };
      }
      if (command === 'fsrs_get_stats') return { due: 0 };
      throw new Error(`unexpected invoke: ${command}`);
    });

    await useFsrsReviewStore.getState().rate(3);

    const state = useFsrsReviewStore.getState();
    expect(state.queue.find((card) => card.id === 'state-b')?.buried).toBe(true);
    expect(state.queue[state.queueIndex]?.id).toBe('state-c');
  });

  it('keeps the next question when an external suspension advances the queue during a rating', async () => {
    let finish!: (value: unknown) => void;
    invokeMock.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const rating = useFsrsReviewStore.getState().rate(3);
    useFsrsReviewStore.getState().reconcileAgentReviewChange('set_suspended', [
      { cardStateId: 'state-a', ankiCardId: 'anki-a', suspended: true },
    ]);
    finish({ logId: 'log-a', cardState: stateRow('state-a') });
    await rating;
    const state = useFsrsReviewStore.getState();
    expect(state.queue[state.queueIndex]?.id).toBe('state-b');
    expect(state.sessionRatedCount).toBe(1);
    expect(state.queue[0]?.suspended).toBe(true);
    expect(state.lastSuspended?.cardStateId).toBe('state-a');
    expect(state.lastReview).toBeNull();
  });

  it('does not rewind onto a different question if the card being resumed leaves the queue', async () => {
    useFsrsReviewStore.setState({ queueIndex: 2, sessionRatedCount: 2 });
    invokeMock.mockResolvedValueOnce({ state: stateRow('state-c'), changed: true });
    await useFsrsReviewStore.getState().suspendCurrent();
    let finish!: (value: unknown) => void;
    invokeMock.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const resume = useFsrsReviewStore.getState().resumeLastSuspended();
    useFsrsReviewStore.getState().reconcileExternalRate(['state-c']);
    finish({ state: stateRow('state-c'), changed: true });
    await resume;
    const state = useFsrsReviewStore.getState();
    expect(state.queueIndex).toBe(state.queue.length);
    expect(state.lastSuspended).toBeNull();
  });

  it('reopens only the suspended card and does not ask completed intervening questions twice', async () => {
    const change = { cardStateId: 'state-a', ankiCardId: 'anki-a' };
    const { reconcileAgentReviewChange, rate } = useFsrsReviewStore.getState();
    reconcileAgentReviewChange('set_suspended', [{ ...change, suspended: true }]);
    invokeMock.mockResolvedValueOnce({ logId: 'log-b', cardState: stateRow('state-b') });
    useFsrsReviewStore.setState({ flipped: true });
    await rate(3);
    reconcileAgentReviewChange('set_suspended', [{ ...change, suspended: false, dueMs: 0 }]);
    const reopened = useFsrsReviewStore.getState();
    expect(reopened.queue[reopened.queueIndex].id).toBe('state-a');
    invokeMock.mockResolvedValueOnce({ logId: 'log-a', cardState: stateRow('state-a') });
    useFsrsReviewStore.setState({ flipped: true });
    await rate(3);
    const state = useFsrsReviewStore.getState();
    expect(state.queue[state.queueIndex].id).toBe('state-c');
    expect(state.sessionRatedCount).toBe(2);
  });

  it('keeps a newly reopened question pending while its successor finishes rating', async () => {
    const change = { cardStateId: 'state-a', ankiCardId: 'anki-a' };
    const { reconcileAgentReviewChange, rate } = useFsrsReviewStore.getState();
    reconcileAgentReviewChange('set_suspended', [{ ...change, suspended: true }]);
    let finish!: (value: unknown) => void;
    invokeMock.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    useFsrsReviewStore.setState({ flipped: true });
    const pending = rate(3);
    reconcileAgentReviewChange('set_suspended', [{ ...change, suspended: false, dueMs: 0 }]);
    finish({ logId: 'log-b', cardState: stateRow('state-b') });
    await pending;
    const state = useFsrsReviewStore.getState();
    expect(state.queue.slice(state.queueIndex).map(card => card.id)).toEqual(['state-a', 'state-c']);
    invokeMock.mockResolvedValueOnce({ changed: true, undoneLogId: 'log-b', state: stateRow('state-b') });
    expect(await state.undoLastReview()).toBe(true);
    const undone = useFsrsReviewStore.getState();
    expect(undone.queue.slice(undone.queueIndex).map(card => card.id)).toEqual(['state-b', 'state-a', 'state-c']);
  });

  it('buries the current card and unburies it through the resume action', async () => {
    invokeMock.mockImplementation(async (command: string, args?: unknown) => {
      const cardStateId = (args as { cardStateId?: string } | undefined)?.cardStateId;
      if (command === 'fsrs_bury_card' || command === 'fsrs_unbury_card') {
        return { state: stateRow(cardStateId ?? ''), changed: true };
      }
      throw new Error(`unexpected invoke: ${command}`);
    });

    await expect(useFsrsReviewStore.getState().buryCurrent()).resolves.toBe(true);
    let state = useFsrsReviewStore.getState();
    expect(invokeMock).toHaveBeenCalledWith('fsrs_bury_card', { cardStateId: 'state-a' });
    expect(state.queue[0]?.buried).toBe(true);
    expect(state.queue[state.queueIndex]?.id).toBe('state-b');
    expect(state.lastSuspended).toMatchObject({ cardStateId: 'state-a', reason: 'bury' });

    await expect(useFsrsReviewStore.getState().resumeLastSuspended()).resolves.toBe(true);
    state = useFsrsReviewStore.getState();
    expect(invokeMock).toHaveBeenLastCalledWith('fsrs_unbury_card', { cardStateId: 'state-a' });
    expect(state.queue[0]?.buried).toBe(false);
    expect(state.queue[state.queueIndex]?.id).toBe('state-a');
    expect(state.lastSuspended).toBeNull();
  });
});
