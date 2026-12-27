import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeMock, dispatchMock, notifyMock, speakMock, stopTtsMock, replayAudioMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(async () => null as unknown),
  dispatchMock: vi.fn(),
  notifyMock: vi.fn(),
  speakMock: vi.fn(async () => undefined),
  stopTtsMock: vi.fn(async () => undefined),
  replayAudioMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('@/components/anki/AnkiTemplateCardFace', () => ({
  AnkiTemplateCardFace: ({ fallbackText }: { fallbackText?: string }) => (
    <div data-testid="card-face">{fallbackText}</div>
  ),
}));
vi.mock('@/components/anki/utils/cardMedia', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/anki/utils/cardMedia')>()),
  replayCardAudio: replayAudioMock,
}));
vi.mock('@/hooks/useAnkiTemplateLoader', () => ({
  useAnkiTemplateLoader: () => ({ template: null, loading: false }),
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notifyMock }));
vi.mock('@/utils/tts', () => ({
  speak: speakMock,
  stop: stopTtsMock,
}));
vi.mock('@/events', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/events')>()),
  dispatchAppEvent: dispatchMock,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (key === 'review.previousCardFeedback') return `上一张${opts?.feedback}`;
      if (key === 'review.undoNudgeRated') return `已评：${opts?.rating}`;
      if (key === 'session.deferredSiblings') return `下个学习日恢复常规复习 ${opts?.count} 张`;
      if (key === 'review.ratedRemaining') return `已评 ${opts?.rated} · 剩 ${opts?.left}`;
      if (key === 'review.queueBreakdown') return `已评 ${opts?.rated} 次 · 新卡 ${opts?.fresh} · 复习 ${opts?.review}`;
      if (key === 'review.learningStepHint') return `${opts?.time} 后到期`;
      const table: Record<string, string> = {
        'card.noBack': '无背面',
        'card.untitled': '无正面',
        'session.again': '重来',
        'session.hard': '困难',
        'session.good': '良好',
        'session.easy': '简单',
        'session.front': '正面',
        'session.back': '背面',
        'session.edit': '编辑卡片',
        'session.saveEdit': '保存',
        'session.cancelEdit': '取消',
        'session.undo': '撤销评分',
        'session.resume': '恢复学习',
        'session.leechSuspended': '该卡多次遗忘已自动暂停',
        'session.backToday': '返回今日',
        'today.goLibrary': '去卡片库',
        'session.done': '本轮复习完成',
      };
      if (key in table) return table[key];
      const raw = typeof opts?.defaultValue === 'string' ? opts.defaultValue : key;
      return raw.replace(/\{\{(\w+)\}\}/g, (_, k) => String(opts?.[k] ?? ''));
    },
  }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

import { ReviewSessionScreen } from '../screens/ReviewSessionScreen';
import { FlashcardsMobileChromeContext, type FlashcardsMobileChrome } from '../useFlashcardsMobileChrome';
import { SessionSummary } from '../review/SessionSummary';
import { UndoNudge } from '../review/UndoNudge';
import {
  FSRS_DUE_REFRESH_EVENT,
  useFsrsReviewStore,
  type ReviewCard,
} from '../store/fsrsReviewStore';

function seedSession(cards: ReviewCard[], extra: Partial<ReturnType<typeof useFsrsReviewStore.getState>> = {}): void {
  useFsrsReviewStore.setState({
    screen: 'session',
    sessionMode: 'due',
    dueCards: cards,
    dueTotal: cards.length,
    queue: cards,
    queueIndex: 0,
    flipped: false,
    loading: false,
    ratingBusy: false,
    error: null,
    errorKind: null,
    lastRated: null,
    lastReview: null,
    reviewHistory: [],
    lastSuspended: null,
    retryBatchRequest: null,
    sessionRatedCount: 0,
    sessionAgainCount: 0,
    sessionAgainCardIds: [],
    sessionRatingCounts: { 1: 0, 2: 0, 3: 0, 4: 0 },
    sessionStreak: 0,
    sessionBestStreak: 0,
    sessionStartedAtMs: Date.now(),
    remainingDueAfterSession: null,
    summaryNeedsRefresh: false,
    ratingPreviews: null,
    lastSchedule: null,
    ...extra,
  });
}

describe('ReviewSessionScreen TTS, audio replay, rescue flows, and mobile editing', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(null);
    dispatchMock.mockReset();
    notifyMock.mockReset();
    speakMock.mockReset();
    speakMock.mockResolvedValue(undefined);
    stopTtsMock.mockReset();
    stopTtsMock.mockResolvedValue(undefined);
    replayAudioMock.mockReset();
  });

  it('distinguishes ratings from unseen cards and lets a learner leave early steps unrated', () => {
    const now = Date.now();
    const exit = vi.fn();
    seedSession(Array.from({ length: 6 }, (_, i) => ({
      id: String(i), front: String(i), back: 'A', lastReviewMs: now, learningDueMs: now + 600_000,
    })), { sessionRatedCount: 6, sessionMode: 'batch' });
    render(<ReviewSessionScreen onExit={exit} />);
    expect(screen.getByText('已评 6 次 · 新卡 0 · 复习 6')).toBeVisible();
    expect(screen.getByText('10:00 后到期')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'review.returnWhenDue' }));
    expect(exit).toHaveBeenCalledOnce();
    expect(invokeMock).not.toHaveBeenCalledWith('fsrs_rate', expect.anything());
  });

  it.each([
    { front: '', back: 'Answer', text: 'Question' },
    { front: 'Question', back: '', text: 'Answer' },
  ])('reads only the visible face across a flip when text supplies the $text', async (card) => {
    seedSession([{ id: 'text-fallback', ...card }]);
    render(<ReviewSessionScreen />);

    expect(screen.getByTestId('card-face')).toHaveTextContent(/^Question$/);
    const speak = screen.getByTestId('fc-review-tts');
    expect(speak).toBeEnabled();
    fireEvent.click(speak);
    await waitFor(() => expect(speakMock.mock.calls).toEqual([['Question']]));

    fireEvent.click(screen.getByTestId('card-face'));
    expect(screen.getByTestId('card-face')).toHaveTextContent(/^Answer$/);
    expect(speak).toBeEnabled();
    fireEvent.click(speak);
    await waitFor(() => expect(speakMock.mock.calls).toEqual([['Question'], ['Answer']]));
  });

  it('can read a text-only card from the mobile review menu', async () => {
    const publish = vi.fn<(chrome: FlashcardsMobileChrome | null) => void>();
    seedSession([{ id: 'text-only', front: '', back: '', text: 'Bonjour' }]);
    render(
      <FlashcardsMobileChromeContext.Provider value={publish}>
        <ReviewSessionScreen />
      </FlashcardsMobileChromeContext.Provider>,
    );
    render(<>{publish.mock.lastCall?.[0]?.rightActions}</>);
    fireEvent.click(screen.getByRole('button', { name: 'common:more' }));
    const speak = await screen.findByRole('menuitem', { name: 'Read card aloud' });
    expect(speak).toBeEnabled();
    fireEvent.click(speak);
    await waitFor(() => expect(speakMock).toHaveBeenCalledWith('Bonjour'));
  });

  it('speaks the active card face via TTS and exposes clickable Replay Audio when card has APKG sound', async () => {
    seedSession([
      {
        id: 'state-audio',
        ankiCardId: 'anki-audio',
        front: 'Bonjour [sound:bonjour.mp3]',
        back: '你好',
      },
    ]);

    render(<ReviewSessionScreen />);

    const ttsBtn = screen.getByTestId('fc-review-tts');
    fireEvent.click(ttsBtn);
    await waitFor(() => expect(speakMock).toHaveBeenCalledWith('Bonjour'));

    const replayBtn = screen.getByTestId('fc-review-replay-audio');
    expect(replayBtn).toBeInTheDocument();
    fireEvent.click(replayBtn);
    expect(replayAudioMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    { saved: null, actual: 200, next: 'b', notice: 'session.ratedElsewhere' },
    { saved: 200, actual: null, next: 'a', notice: 'session.reviewRestored' },
  ])('shows the question and a localized $notice notice after a concurrent change', async ({ saved, actual, next, notice }) => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'fsrs_rate') throw {
        error_type: 'Conflict',
        details: { errorCode: 'fsrs_review_state_changed', cardStateId: 'a', lastReviewMs: actual },
      };
      return null;
    });
    seedSession([
      { id: 'a', ankiCardId: 'one', front: '同名题', back: '第一张', lastReviewMs: saved },
      { id: 'b', ankiCardId: 'two', front: '同名题', back: '第二张', lastReviewMs: null },
    ], { flipped: true, sessionMode: 'batch' });
    render(<ReviewSessionScreen />);
    fireEvent.click(screen.getByRole('button', { name: '良好' }));
    await waitFor(() => expect(notifyMock).toHaveBeenCalledWith('info', notice));
    const state = useFsrsReviewStore.getState();
    expect(state.queue[state.queueIndex].id).toBe(next);
    expect(state.flipped).toBe(false);
    expect(screen.queryByRole('button', { name: '良好' })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps a requeued card distinct from the previous card and never replays a restored rating', () => {
    const { rerender } = render(
      <UndoNudge receiptId="restored" currentCardId="b" ratedCardId="a" rating={4} />,
    );
    expect(screen.queryByTestId('fc-undo-nudge')).toBeNull();
    rerender(<UndoNudge receiptId="retry" currentCardId="b" ratedCardId="b" rating={1} />);
    expect(screen.getByTestId('fc-undo-nudge')).toHaveTextContent(/^已评：重来$/);
    rerender(<UndoNudge receiptId="retry" currentCardId="c" ratedCardId="b" rating={1} />);
    expect(screen.getByTestId('fc-undo-nudge')).toHaveTextContent('上一张已评：重来');
    rerender(<UndoNudge receiptId="retry" currentCardId="c" ratedCardId="b" rating={1} flipped />);
    expect(screen.queryByTestId('fc-undo-nudge')).toBeNull();
    rerender(<UndoNudge receiptId="restored" currentCardId="b" ratedCardId="a" rating={4} />);
    expect(screen.queryByTestId('fc-undo-nudge')).toBeNull();
  });

  it('explains only siblings removed from the pending queue and clears the notice on undo', async () => {
    const cards = ['past', 'c1', 'next', 'c2', 'manual', 'paused'].map((id) => ({
      id, ankiCardId: `anki-${id}`, front: id, back: id, suspended: id === 'paused', buried: id === 'manual',
    }));
    seedSession(cards, { sessionMode: 'batch', queueIndex: 1, flipped: true });
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'fsrs_rate') return {
        logId: args?.clientOpId, dueMs: Date.now() + 86_400_000, scheduledDays: 1,
        cardState: { id: args?.cardStateId, state: 2, suspended: false, lastReviewMs: Date.now() },
        buriedSiblings: args?.cardStateId === 'c1' ? ['past', 'c2', 'manual', 'paused', 'outside'] : [],
      };
      if (cmd === 'fsrs_undo_last_review') return {
        changed: true, undoneLogId: args?.expectedLogId, state: { id: args?.cardStateId, suspended: false, lastReviewMs: null },
      };
      if (cmd === 'fsrs_get_stats') return { due: 0 };
      return null;
    });
    render(<ReviewSessionScreen />);
    const state = useFsrsReviewStore.getState;
    const message = '下个学习日恢复常规复习 1 张';
    await act(async () => { await state().rate(4); });
    const nudge = screen.getByTestId('fc-undo-nudge');
    expect(nudge).toHaveAttribute('role', 'status');
    expect(nudge).toHaveTextContent('上一张已评：简单');
    expect(nudge).toHaveTextContent(message);
    expect(screen.getByText('已评 1 · 剩 1')).toBeInTheDocument();
    await act(async () => { state().flip(); await state().rate(4); });
    expect(screen.getByText('本轮复习完成')).toBeInTheDocument();
    expect(screen.getByText(message)).toHaveAttribute('role', 'status');
    await act(async () => { await state().undoLastReview(); await state().undoLastReview(); });
    expect(screen.queryByText(message)).not.toBeInTheDocument();
    const sibling = state().queue.find(c => c.id === 'c2');
    expect(sibling?.buried).toBe(false);
    expect(sibling?.deferredByLogId).toBeUndefined();
  });

  it.each([
    ['fc-summary-back-today', 'today'],
    ['fc-summary-open-library', 'library'],
  ])('goes to the explicit summary destination for %s instead of the previous screen', (button, destination) => {
    seedSession([{ id: 'rated', front: '问', back: '答' }], {
      sessionMode: 'batch', queueIndex: 1, sessionRatedCount: 1,
    });
    const onExit = vi.fn();
    render(<ReviewSessionScreen onExit={onExit} />);
    fireEvent.click(screen.getByTestId(button));
    expect(useFsrsReviewStore.getState().screen).toBe(destination);
    expect(onExit).not.toHaveBeenCalled();
  });

  it('keeps the next batch action without presenting an unconfirmed total as exact', () => {
    seedSession([{ id: 'reviewed', front: 'Q', back: 'A' }], {
      sessionMode: 'batch', queueIndex: 1, sessionRatedCount: 1,
      remainingDueAfterSession: 100, summaryNeedsRefresh: true,
    });
    render(<ReviewSessionScreen />);
    expect(screen.getByText('session.batchDoneUnconfirmed')).toBeVisible();
    expect(screen.getByRole('button', { name: 'session.continueReview' })).toBeEnabled();
    act(() => useFsrsReviewStore.setState({ remainingDueAfterSession: 104, summaryNeedsRefresh: false }));
    expect(screen.getByText('session.batchDoneRemaining')).toBeVisible();
    expect(screen.queryByText('session.batchDoneUnconfirmed')).not.toBeInTheDocument();
  });

  it('keeps the completed session count past the undo limit and clears it when a new batch opens', () => {
    const current = { id: 'reviewed', front: '已评分', back: '甲' };
    const deferred = { id: 'c2', front: '第二空', back: '乙', buried: true, deferredByLogId: 'older-log' };
    seedSession([current, deferred], {
      sessionMode: 'batch', queueIndex: 2, sessionRatedCount: 21,
      lastReview: { logId: 'recent-log', cardStateId: 'reviewed', queueIndex: 0 },
    });
    render(<ReviewSessionScreen />);
    expect(screen.getByText('下个学习日恢复常规复习 1 张')).toHaveAttribute('role', 'status');
    act(() => {
      useFsrsReviewStore.getState().endSession();
      seedSession([current], { sessionMode: 'batch' });
    });
    expect(screen.queryByText(/下个学习日/)).not.toBeInTheDocument();
  });

  it('does not announce a sibling delay when the scheduler leaves every card available', async () => {
    seedSession([
      { id: 'c1', front: '第一空', back: '甲' },
      { id: 'c2', front: '第二空', back: '乙' },
    ], { flipped: true, sessionMode: 'batch' });
    invokeMock.mockImplementation(async (cmd: string) => cmd === 'fsrs_rate' ? {
      logId: 'log-no-delay', dueMs: Date.now() + 86_400_000, scheduledDays: 1, buriedSiblings: [],
      cardState: { id: 'c1', state: 2, suspended: false, lastReviewMs: Date.now() },
    } : null);
    render(<ReviewSessionScreen />);
    await act(async () => { await useFsrsReviewStore.getState().rate(4); });
    expect(screen.getByTestId('fc-undo-nudge')).not.toHaveTextContent('下个学习日');
    expect(screen.getByText('已评 1 · 剩 1')).toBeInTheDocument();
  });

  it('records sessionAgainCardIds, dispatches FSRS_DUE_REFRESH_EVENT, and exposes Ask AI + Edit in UndoNudge', async () => {
    const refreshEvents: Event[] = [];
    const listener = (e: Event) => refreshEvents.push(e);
    window.addEventListener(FSRS_DUE_REFRESH_EVENT, listener);

    try {
      invokeMock.mockImplementation(async (cmd: string) => {
        if (cmd === 'fsrs_rate') {
          return {
            logId: 'log-again-1',
            dueMs: Date.now() + 60_000,
            scheduledDays: 0,
            cardState: { id: 'state-1', state: 1, suspended: false, lastReviewMs: Date.now() },
          };
        }
        return null;
      });

      seedSession(
        [
          { id: 'state-1', ankiCardId: 'anki-1', front: '难卡正面', back: '难卡背面', tags: ['高数'] },
          { id: 'state-2', ankiCardId: 'anki-2', front: '第二张卡', back: '第二张背面' },
        ],
        { flipped: true },
      );

      render(<ReviewSessionScreen />);

      await act(async () => {
        await useFsrsReviewStore.getState().rate(1, 2000);
      });

      expect(useFsrsReviewStore.getState().sessionAgainCardIds).toEqual(['state-1']);
      expect(refreshEvents.length).toBeGreaterThanOrEqual(1);

      const askAiBtn = await screen.findByTestId('fc-nudge-ask-ai');
      expect(screen.getAllByRole('button', { name: '撤销评分' })).toHaveLength(1);
      fireEvent.click(askAiBtn);
      const prefillCall = dispatchMock.mock.calls.find(([name]) => name === 'PREFILL_CHAT_INPUT');
      expect(prefillCall?.[1].content).toContain('难卡正面');

      const editBtn = screen.getByTestId('fc-nudge-edit-card');
      fireEvent.click(editBtn);
      expect(screen.getByLabelText('正面')).toHaveValue('难卡正面');
      expect(screen.getByTestId('fc-edit-tags')).toHaveValue('高数');

      // Insert cloze converts to Cloze mode and inserts {{c1::...}}
      fireEvent.click(screen.getByTestId('fc-edit-insert-cloze'));
      expect((screen.getByLabelText('正面') as HTMLTextAreaElement).value).toContain('{{c1::');
    } finally {
      window.removeEventListener(FSRS_DUE_REFRESH_EVENT, listener);
    }
  });

  it('keeps the previous card draft separate if a peer rates it while editing', async () => {
    seedSession([
      { id: 'missed', ankiCardId: 'anki-missed', front: '难卡正面', back: '难卡背面' },
      { id: 'next', ankiCardId: 'anki-next', front: '下一张', back: '下一张背面' },
    ], { sessionMode: 'batch', flipped: true });
    invokeMock.mockImplementation(async (cmd: string) => cmd === 'fsrs_rate' ? {
      logId: 'again', dueMs: Date.now() + 60_000, scheduledDays: 0,
      cardState: { id: 'missed', state: 1, lastReviewMs: Date.now() },
    } : null);
    render(<ReviewSessionScreen />);
    fireEvent.click(screen.getByRole('button', { name: '重来' }));
    fireEvent.click(await screen.findByTestId('fc-nudge-edit-card'));
    fireEvent.change(screen.getByLabelText('正面'), { target: { value: '难卡草稿' } });

    act(() => useFsrsReviewStore.getState().reconcileExternalRate(['missed'], { logIds: ['peer'] }));
    expect(screen.getByLabelText('正面')).toHaveValue('难卡草稿');
    const save = screen.getByRole('button', { name: '保存' });
    await act(async () => { fireEvent.click(save); });
    expect(invokeMock).not.toHaveBeenCalledWith('update_anki_card', expect.anything());
    expect(save).toBeDisabled();
    expect(screen.getByRole('alert')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(useFsrsReviewStore.getState().queue[0].front).toBe('下一张');
  });

  it('keeps a draft available to copy when the last question leaves the queue', () => {
    seedSession([{ id: 'last', ankiCardId: 'anki-last', front: '最后一张', back: '答案' }]);
    render(<ReviewSessionScreen />);
    fireEvent.keyDown(window, { key: 'e' });
    fireEvent.change(screen.getByLabelText('正面'), { target: { value: '未保存的内容' } });
    act(() => useFsrsReviewStore.getState().reconcileExternalRate(['last'], { logIds: ['peer'] }));
    expect(screen.getByLabelText('正面')).toHaveValue('未保存的内容');
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
    fireEvent.keyDown(screen.getByLabelText('正面'), { key: 'Escape' });
    expect(screen.getByText('session.emptyQueue')).toBeVisible();
  });

  it('exposes Ask AI and Edit shortcuts in the leech auto-suspend banner', () => {
    seedSession(
      [
        { id: 'state-leech', ankiCardId: 'anki-leech', front: '反复遗忘卡', back: '解析', suspended: true },
        { id: 'state-next', ankiCardId: 'anki-next', front: '下一张', back: '答案' },
      ],
      {
        queueIndex: 1,
        lastSuspended: { cardStateId: 'state-leech', queueIndex: 0, reason: 'leech' },
      },
    );

    render(<ReviewSessionScreen />);
    expect(screen.getByTestId('fc-leech-banner')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('fc-leech-ask-ai'));
    const prefillCall = dispatchMock.mock.calls.find(([name]) => name === 'PREFILL_CHAT_INPUT');
    expect(prefillCall?.[1].content).toContain('反复遗忘卡');

    fireEvent.click(screen.getByTestId('fc-leech-edit-card'));
    expect(screen.getByLabelText('正面')).toHaveValue('反复遗忘卡');
  });

  it('shows mobile bottom actions and Again-card rescue actions in SessionSummary', () => {
    const onRetryAgain = vi.fn();
    const onAskAiAgain = vi.fn();
    const onOpenLibrary = vi.fn();
    const onBack = vi.fn();

    render(
      <SessionSummary
        empty={false}
        headline="本轮复习完成"
        ratedCount={4}
        ratingCounts={{ 1: 2, 2: 0, 3: 2, 4: 0 }}
        bestStreak={2}
        elapsedMs={45_000}
        remainingDue={0}
        busy={false}
        canUndo={false}
        canResume={false}
        onUndo={vi.fn()}
        onResume={vi.fn()}
        onBack={onBack}
        onOpenLibrary={onOpenLibrary}
        againCount={2}
        canRetryAgain
        onRetryAgain={onRetryAgain}
        onAskAiAgain={onAskAiAgain}
        hideChromeActions
      />,
    );

    expect(screen.getByTestId('fc-summary-back-today')).toBeInTheDocument();
    expect(screen.getByTestId('fc-summary-open-library')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('fc-summary-retry-again'));
    expect(onRetryAgain).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByTestId('fc-summary-ask-ai'));
    expect(onAskAiAgain).toHaveBeenCalledOnce();
  });

  it('hydrates persisted undoable review on cold-start/reload and atomically undoes via fsrs_undo_last_review', async () => {
    const reviewedAtMs = Date.now() - 2 * 60 * 1000;
    const expectedTime = `${String(new Date(reviewedAtMs).getHours()).padStart(2, '0')}:${String(new Date(reviewedAtMs).getMinutes()).padStart(2, '0')}`;

    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'fsrs_get_last_undoable_review') {
        expect(args).toEqual({ windowMs: 30 * 60 * 1000 });
        return {
          reviewLogId: 'log-persisted-1',
          cardStateId: 'state-prev',
          ankiCardId: 'anki-prev',
          rating: 3,
          reviewedAtMs,
        };
      }
      if (cmd === 'fsrs_undo_last_review') {
        return {
          changed: true,
          undoneLogId: 'log-persisted-1',
          state: { id: 'state-prev', state: 0, suspended: false, lastReviewMs: null },
        };
      }
      if (cmd === 'fsrs_enqueue_cards') {
        return {
          reviewCards: [
            { id: 'state-prev', ankiCardId: 'anki-prev', front: '误评卡片正面', back: '误评卡片背面' },
          ],
        };
      }
      return null;
    });

    seedSession([
      { id: 'state-next', ankiCardId: 'anki-next', front: '当前卡片', back: '当前背面' },
    ]);

    render(<ReviewSessionScreen />);

    const banner = await screen.findByTestId('fc-persisted-undo-banner');
    expect(banner.textContent).toContain('良好');
    expect(banner.textContent).toContain(expectedTime);

    fireEvent.click(screen.getByTestId('fc-persisted-undo-btn'));

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('fsrs_undo_last_review', {
        expectedLogId: 'log-persisted-1',
        cardStateId: 'state-prev',
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId('fc-persisted-undo-banner')).not.toBeInTheDocument();
      const state = useFsrsReviewStore.getState();
      expect(state.lastReview).toBeNull();
      expect(state.queue[state.queueIndex]?.id).toBe('state-prev');
    });
  });

  it('expires a saved undo on visibility change after the tab slept through its deadline', async () => {
    const reviewedAtMs = Date.now();
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === 'fsrs_get_last_undoable_review'
        ? { reviewLogId: 'log-expiring', cardStateId: 'state-prev', ankiCardId: 'anki-prev', rating: 3, reviewedAtMs }
        : null,
    );
    seedSession([{ id: 'state-next', ankiCardId: 'anki-next', front: '当前卡片', back: '当前背面' }]);
    render(<ReviewSessionScreen />);
    expect(await screen.findByTestId('fc-persisted-undo-banner')).toBeVisible();

    const clock = vi.spyOn(Date, 'now').mockReturnValue(reviewedAtMs + 31 * 60 * 1000);
    try {
      fireEvent(document, new Event('visibilitychange'));
      expect(screen.queryByTestId('fc-persisted-undo-banner')).not.toBeInTheDocument();
      const state = useFsrsReviewStore.getState();
      expect(state.lastReview).toBeNull();
      expect(state.reviewHistory.some(entry => entry.logId === 'log-expiring')).toBe(false);
      expect(state.queue[state.queueIndex]?.id).toBe('state-next');
    } finally {
      clock.mockRestore();
    }
  });

  it('degrades gracefully without surfacing an error when fsrs_get_last_undoable_review fails', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'fsrs_get_last_undoable_review') {
        throw new Error('fsrs_get_last_undoable_review not allowed. Command not found');
      }
      return null;
    });

    seedSession([
      { id: 'state-1', ankiCardId: 'anki-1', front: '正面', back: '背面' },
    ]);

    render(<ReviewSessionScreen />);

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('fsrs_get_last_undoable_review', {
        windowMs: 30 * 60 * 1000,
      });
    });
    expect(screen.queryByTestId('fc-persisted-undo-banner')).not.toBeInTheDocument();
    expect(useFsrsReviewStore.getState().error).toBeNull();
  });
});
