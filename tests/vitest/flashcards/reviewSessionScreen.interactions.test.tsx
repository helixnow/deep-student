import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { templateLoaderMock } = vi.hoisted(() => ({
  templateLoaderMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

vi.mock('@/features/flashcards/events', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/flashcards/events')>()),
  requestFlashcardsDueRefresh: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => ({
      'card.noBack': '无背面',
      'card.untitled': '无正面',
      'session.again': '重来',
      'session.back': '背面',
      'session.backToday': '返回今日',
      'session.cancelEdit': '取消',
      'session.done': '本轮复习已完成',
      'session.emptyQueue': '当前没有可复习的卡片',
      'session.easy': '简单',
      'session.edit': '编辑卡片',
      'session.exit': '退出',
      'session.front': '正面',
      'session.good': '良好',
      'session.hard': '困难',
      'session.progress': '复习进度',
      'session.resume': '恢复卡片',
      'session.retry': '重试',
      'session.saveEdit': '保存',
      'session.showBack': '显示背面',
      'session.showFront': '显示正面',
      'session.suspend': '暂停卡片',
      'session.tapToFlip': '点击翻面',
      'session.undo': '撤销评分',
    }[key] ?? key),
  }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

vi.mock('@/hooks/useAnkiTemplateLoader', () => ({
  useAnkiTemplateLoader: (templateId?: string | null) => templateLoaderMock(templateId),
}));

vi.mock('@/components/anki/AnkiTemplateCardFace', () => ({
  AnkiTemplateCardFace: ({
    side,
    template,
    fallbackText,
    emptyText,
  }: {
    side: string;
    template?: { id?: string } | null;
    fallbackText?: string;
    emptyText?: string;
  }) => (
    <div
      data-testid="anki-card-face"
      data-side={side}
      data-template-id={template?.id ?? ''}
    >
      {fallbackText || emptyText}
    </div>
  ),
}));

import { invoke } from '@tauri-apps/api/core';
import { ReviewSessionScreen } from '@/features/flashcards/screens/ReviewSessionScreen';
import { useFsrsReviewStore } from '@/features/flashcards/store/fsrsReviewStore';

const invokeMock = vi.mocked(invoke);

function touchCard(target: Element, distance: number, pointerId = 1) {
  for (const [type, x] of [['pointerdown', 120], ['pointermove', 120 + distance], ['pointerup', 120 + distance]] as const) {
    const event = new MouseEvent(type, { clientX: x, bubbles: true });
    fireEvent(target, Object.assign(event, { pointerId, pointerType: 'touch' }));
  }
}

describe('ReviewSessionScreen interactions', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    templateLoaderMock.mockReset();
    templateLoaderMock.mockReturnValue({ template: null, loading: false });
    useFsrsReviewStore.setState({
      screen: 'session',
      dueCards: [],
      dueTotal: 0,
      queue: [],
      queueIndex: 0,
      flipped: false,
      loading: false,
      ratingBusy: false,
      error: null,
      errorKind: null,
      lastRated: null,
      pendingRateOp: null,
      lastReview: null,
      lastSuspended: null,
      retryBatchRequest: null,
      sessionRatedCount: 0,
      sessionAgainCount: 0,
      remainingDueAfterSession: null,
      ratingPreviews: null,
      lastSchedule: null,
    });
  });

  afterEach(() => cleanup());

  it.each([false, true])('moves keyboard focus away from the card or grade when help opens (revealed: %s)', (flipped) => {
    useFsrsReviewStore.setState({
      queue: [{ id: 'state-1', ankiCardId: 'anki-1', front: 'Q1', back: 'A1' }],
      flipped,
    });
    render(<ReviewSessionScreen />);
    const action = screen.getByRole('button', { name: flipped ? '重来' : '显示背面' });
    action.focus();
    fireEvent.keyDown(action, { key: '?', code: 'Slash', shiftKey: true });
    const close = screen.getByTestId('fc-review-shortcuts-close');
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: '?', code: 'Slash', shiftKey: true });
    expect(screen.getByTestId('fc-review-shortcuts-trigger')).toHaveFocus();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(useFsrsReviewStore.getState().flipped).toBe(flipped);
    expect(invokeMock).not.toHaveBeenCalledWith('fsrs_rate', expect.anything());
  });

  it.each([true, false])('accepts the first tap after swiping to the next question (synthetic click: %s)', async (syntheticClick) => {
    invokeMock.mockImplementation(async (cmd) => cmd === 'fsrs_rate'
      ? { logId: 'first-log', dueMs: Date.now() + 86_400_000, scheduledDays: 1 }
      : null);
    useFsrsReviewStore.setState({
      queue: [{ id: 'first', front: 'Q1', back: 'A1' }, { id: 'next', front: 'Q2', back: 'A2' }],
      flipped: true,
    });
    render(<ReviewSessionScreen />);
    touchCard(screen.getByTestId('anki-card-face'), 100);
    const next = await screen.findByRole('button', { name: '显示背面' });
    expect(next).toHaveTextContent('Q2');
    if (syntheticClick) {
      fireEvent.click(next);
      expect(useFsrsReviewStore.getState().flipped).toBe(false);
    }
    touchCard(next, 0, 2);
    fireEvent.click(next);
    expect(screen.getByTestId('anki-card-face')).toHaveTextContent('A2');
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'fsrs_rate')).toHaveLength(1);
  });

  it('returns the answer after every rejected swipe, including a repeated change of grade', async () => {
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === 'fsrs_rate') throw new Error('Reply lost');
      return null;
    });
    useFsrsReviewStore.setState({
      queue: [{ id: 'state-1', ankiCardId: 'anki-1', front: 'Q1', back: 'A1' }],
      flipped: true,
    });
    const { container } = render(<ReviewSessionScreen />);
    const stage = container.querySelector('.wb-fc-card-stage')!;
    const card = container.querySelector<HTMLElement>('.wb-fc-swipe-card')!;
    touchCard(stage, 100);
    expect(await screen.findByRole('alert')).toHaveTextContent('Reply lost');
    expect(card.style.opacity).toBe('');
    for (let attempt = 0; attempt < 2; attempt++) {
      touchCard(stage, -100);
      expect(card.style.opacity).toBe('');
      expect(screen.getByRole('button', { name: '重试' })).toBeEnabled();
    }
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'fsrs_rate')).toHaveLength(1);
    expect(useFsrsReviewStore.getState()).toMatchObject({ flipped: true, lastRated: 3 });
  });

  it('drives the shared template face with controlled side and no nested buttons', () => {
    templateLoaderMock.mockReturnValue({
      template: { id: 'design-redaction' },
      loading: false,
    });
    useFsrsReviewStore.setState({
      queue: [{
        id: 'state-1',
        ankiCardId: 'anki-1',
        front: '',
        back: '',
        text: 'Capital: {{c1::Paris::city}}',
        templateId: 'design-redaction',
        extraFields: { Text: 'Capital: {{c1::Paris::city}}' },
      }],
    });

    render(<ReviewSessionScreen />);

    expect(templateLoaderMock).toHaveBeenCalledWith('design-redaction');
    const surface = screen.getByRole('button', { name: '显示背面' });
    expect(within(surface).queryByRole('button')).toBeNull();
    expect(screen.getByTestId('anki-card-face')).toHaveAttribute('data-side', 'front');
    expect(screen.getByTestId('anki-card-face')).toHaveAttribute(
      'data-template-id',
      'design-redaction',
    );
    expect(screen.getByTestId('anki-card-face')).toHaveTextContent('Capital: [city]');

    fireEvent.click(surface);

    expect(screen.getByRole('button', { name: '显示正面' })).toBeTruthy();
    expect(screen.getByTestId('anki-card-face')).toHaveAttribute('data-side', 'back');
    expect(screen.getByTestId('anki-card-face')).toHaveTextContent('Capital: Paris');
  });

  it('falls back to plain Cloze text when the template cannot be loaded', () => {
    useFsrsReviewStore.setState({
      queue: [{
        id: 'state-1',
        ankiCardId: 'anki-1',
        front: '',
        back: '',
        text: '{{c1::Alpha}} and {{c2::Beta}}',
        templateId: 'missing-template',
      }],
    });

    render(<ReviewSessionScreen />);

    expect(screen.getByTestId('anki-card-face')).toHaveTextContent('[...] and [...]');
    fireEvent.click(screen.getByRole('button', { name: '显示背面' }));
    expect(screen.getByTestId('anki-card-face')).toHaveTextContent('Alpha and Beta');
  });

  it('lets IME confirmation and modified keys pass through a focused card', () => {
    useFsrsReviewStore.setState({ queue: [{ id: 'one', front: '题目', back: '答案' }] });
    render(<ReviewSessionScreen />);
    const card = screen.getByRole('button', { name: '显示背面' });
    card.focus();
    for (const key of [
      { key: 'Enter', keyCode: 229 },
      { key: ' ', isComposing: true },
      { key: 'Enter', ctrlKey: true },
      { key: ' ', shiftKey: true },
    ]) {
      expect(fireEvent.keyDown(card, key)).toBe(true);
      expect(useFsrsReviewStore.getState().flipped).toBe(false);
    }
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(useFsrsReviewStore.getState().flipped).toBe(true);
  });

  it('does not turn punctuation or numpad navigation into a rating or bury action', () => {
    useFsrsReviewStore.setState({ queue: [{ id: 'one', front: 'Q', back: 'A' }], flipped: true });
    render(<ReviewSessionScreen />);
    for (const key of [
      { key: '!', code: 'Digit1', shiftKey: true },
      { key: 'End', code: 'Numpad1' },
      { key: 'ArrowDown', code: 'Numpad2' },
      { key: '_', code: 'Minus', shiftKey: true },
    ]) {
      expect(fireEvent.keyDown(window, key)).toBe(true);
    }
    expect(invokeMock.mock.calls.map(([cmd]) => cmd)).not.toContain('fsrs_rate');
    expect(invokeMock.mock.calls.map(([cmd]) => cmd)).not.toContain('fsrs_bury_card');
    expect(useFsrsReviewStore.getState().flipped).toBe(true);
  });

  it('locks all draft fields while saving, then keeps the revealed card after retry', async () => {
    useFsrsReviewStore.setState({
      queue: [{ id: 'one', ankiCardId: 'anki-one', front: '题目', back: '答案' }], flipped: true,
    });
    let failSave!: () => void;
    const pending = new Promise((_, reject) => { failSave = () => reject(new Error('offline')); });
    invokeMock.mockImplementation(async (cmd: string) => cmd === 'update_anki_card' ? pending : null);
    render(<ReviewSessionScreen />);
    fireEvent.keyDown(window, { key: 'e' });
    const front = screen.getByLabelText('正面');
    fireEvent.change(front, { target: { value: '修订题目' } });
    fireEvent.keyDown(front, { key: 'Enter', ctrlKey: true, keyCode: 229 });
    fireEvent.keyDown(front, { key: 'Escape', isComposing: true });
    expect(useFsrsReviewStore.getState().ratingBusy).toBe(false);
    expect(front).toHaveFocus();
    fireEvent.keyDown(front, { key: 'Enter', ctrlKey: true });
    expect(front).toBeDisabled();
    expect(screen.getByLabelText('背面')).toBeDisabled();
    expect(screen.getByTestId('fc-edit-tags')).toBeDisabled();
    expect(screen.getByTestId('fc-edit-insert-cloze')).toBeDisabled();
    await act(async () => { failSave(); });
    expect(screen.getByRole('alert')).toHaveTextContent('offline');
    expect(front).toBeEnabled();
    expect(front).toHaveValue('修订题目');
    invokeMock.mockResolvedValue(null);
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByTestId('anki-card-face')).toHaveAttribute('data-side', 'back');
    expect(useFsrsReviewStore.getState().queue[0].front).toBe('修订题目');
  });

  it('restores the failed field and its selection for a keyboard retry, then returns to the revealed card', async () => {
    useFsrsReviewStore.setState({
      queue: [{ id: 'edit', ankiCardId: 'anki-edit', front: '题目', back: '编辑后的答案' }], flipped: true,
    });
    let rejectSave!: (error: Error) => void;
    const save = new Promise((_, reject) => { rejectSave = reject; });
    invokeMock.mockImplementation(async (cmd) => cmd === 'update_anki_card' ? save : null);
    render(<ReviewSessionScreen />);
    const card = screen.getByRole('button', { name: '显示正面' });
    card.focus();
    fireEvent.keyDown(card, { key: 'e' });
    const back = screen.getByLabelText<HTMLTextAreaElement>('背面');
    back.focus();
    back.setSelectionRange(2, 5);
    fireEvent.keyDown(back, { key: 'Enter', ctrlKey: true });
    // Chromium blurs the active control when its fieldset becomes disabled.
    back.blur();
    await act(async () => { rejectSave(new Error('unavailable')); });
    expect(back).toHaveFocus();
    expect([back.selectionStart, back.selectionEnd]).toEqual([2, 5]);
    invokeMock.mockResolvedValue(null);
    fireEvent.keyDown(back, { key: 'Enter', ctrlKey: true });
    expect(await screen.findByRole('button', { name: '显示正面' })).toHaveFocus();
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'update_anki_card')).toHaveLength(2);
  });

  it.each(['save', 'cancel failed edit'])('keeps the original rating retry after %s on the last answer', async (action) => {
    useFsrsReviewStore.setState({
      queue: [{ id: 'last', ankiCardId: 'anki-last', front: '题目', back: '答案' }], flipped: true,
    });
    let first = true;
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === 'fsrs_rate') {
        if (first) {
          first = false;
          throw new Error('Lost reply');
        }
        return { logId: 'retry-result', dueMs: Date.now() + 86400000 };
      }
      if (cmd === 'update_anki_card' && action !== 'save') throw new Error('Save failed');
      return null;
    });
    render(<ReviewSessionScreen />);
    fireEvent.keyDown(window, { key: '4' });
    expect(await screen.findByRole('alert')).toHaveTextContent('Lost reply');
    fireEvent.keyDown(window, { key: 'e' });
    fireEvent.change(screen.getByLabelText('背面'), { target: { value: '新答案' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    if (action !== 'save') {
      expect(await screen.findByRole('alert')).toHaveTextContent('Save failed');
      fireEvent.click(screen.getByRole('button', { name: '取消' }));
    }
    expect(await screen.findByTestId('anki-card-face')).toHaveTextContent(action === 'save' ? '新答案' : '答案');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('本轮复习已完成')).toBeInTheDocument();
    const requests = invokeMock.mock.calls.filter(([cmd]) => cmd === 'fsrs_rate');
    expect(requests).toHaveLength(2);
    expect(requests[1][1]).toEqual(requests[0][1]);
  });

  it.each(['skip', 'grade'])('keeps an unconfirmed rating tied to its question after %s on the next card', async (action) => {
    useFsrsReviewStore.setState({
      queue: [
        { id: 'one', ankiCardId: 'anki-one', front: '第一题', back: '甲', lastReviewMs: null },
        { id: 'two', ankiCardId: 'anki-two', front: '第二题', back: '乙', lastReviewMs: null },
      ],
      flipped: true,
    });
    const submissions: unknown[] = [];
    invokeMock.mockImplementation(async (cmd, payload) => {
      if (cmd !== 'fsrs_rate') return null;
      submissions.push(payload);
      if (submissions.length === 1) throw new Error('lost reply');
      return { logId: 'log-' + submissions.length, dueMs: Date.now() + 86_400_000, scheduledDays: 1 };
    });
    render(<ReviewSessionScreen />);
    fireEvent.keyDown(window, { key: '3' });
    expect(await screen.findByRole('alert')).toHaveTextContent('lost reply');
    fireEvent.keyDown(window, { key: 's' });
    expect(screen.getByTestId('anki-card-face')).toHaveTextContent('第二题');
    expect.soft(screen.queryByRole('alert')).toBeNull();
    if (action === 'grade') {
      fireEvent.keyDown(window, { key: ' ' });
      fireEvent.keyDown(window, { key: '4' });
    } else {
      fireEvent.keyDown(window, { key: 's' });
    }
    await waitFor(() => expect(screen.getByTestId('anki-card-face')).toHaveTextContent('第一题'));
    fireEvent.keyDown(window, { key: ' ' });
    fireEvent.keyDown(window, { key: '4' });
    expect(submissions).toHaveLength(action === 'grade' ? 2 : 1);
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(useFsrsReviewStore.getState().ratingBusy).toBe(false));
    expect(submissions).toHaveLength(action === 'grade' ? 3 : 2);
    expect(submissions.at(-1)).toEqual(submissions[0]);
    expect(useFsrsReviewStore.getState().pendingRateOp).toBeNull();
  });

  it('does not carry a cancelled save error into the next editor', async () => {
    useFsrsReviewStore.setState({
      queue: [
        { id: 'one', ankiCardId: 'anki-one', front: '第一题', back: '甲' },
        { id: 'two', ankiCardId: 'anki-two', front: '第二题', back: '乙' },
      ],
    });
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === 'update_anki_card') throw new Error('save failed on one');
      return null;
    });
    render(<ReviewSessionScreen />);
    fireEvent.keyDown(window, { key: 'e' });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('save failed on one');
    fireEvent.keyDown(screen.getByLabelText('正面'), { key: 'Escape' });
    fireEvent.keyDown(window, { key: 's' });
    fireEvent.keyDown(window, { key: 'e' });
    expect(screen.getByLabelText('正面')).toHaveValue('第二题');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('Space flips first, then rates Good when already flipped', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'fsrs_preview_intervals') {
        return {
          previews: {
            3: { dueMs: Date.now() + 86_400_000, scheduledDays: 1, intervalMs: 86_400_000 },
          },
        };
      }
      if (command === 'fsrs_rate') {
        return {
          logId: 'log-good',
          dueMs: Date.now() + 3 * 24 * 60 * 60 * 1000,
          scheduledDays: 3,
        };
      }
      return null;
    });
    useFsrsReviewStore.setState({
      queue: [
        { id: 'state-1', ankiCardId: 'anki-1', front: 'Q1', back: 'A1' },
        { id: 'state-2', ankiCardId: 'anki-2', front: 'Q2', back: 'A2' },
      ],
      queueIndex: 0,
      flipped: false,
    });

    render(<ReviewSessionScreen />);
    fireEvent.keyDown(window, { key: ' ', code: 'Space' });
    expect(useFsrsReviewStore.getState().flipped).toBe(true);

    fireEvent.keyDown(window, { key: ' ', code: 'Space' });
    await waitFor(() => expect(useFsrsReviewStore.getState().queueIndex).toBe(1));
    expect(invokeMock).toHaveBeenCalledWith('fsrs_rate', expect.objectContaining({
      cardStateId: 'state-1',
      rating: 3,
      clientOpId: expect.any(String),
    }));
  });

  it('only handles global review shortcuts while its desktop window is active', () => {
    useFsrsReviewStore.setState({
      queue: [
        { id: 'state-1', ankiCardId: 'anki-1', front: 'Q1', back: 'A1' },
      ],
      queueIndex: 0,
      flipped: false,
    });

    const view = render(<ReviewSessionScreen isActive={false} />);
    fireEvent.keyDown(window, { key: ' ', code: 'Space' });
    expect(useFsrsReviewStore.getState().flipped).toBe(false);

    view.rerender(<ReviewSessionScreen isActive />);
    fireEvent.keyDown(window, { key: ' ', code: 'Space' });
    expect(useFsrsReviewStore.getState().flipped).toBe(true);
  });

  it('shows emptyQueue copy when the session has no cards', () => {
    useFsrsReviewStore.setState({
      queue: [],
      queueIndex: 0,
      loading: false,
    });

    render(<ReviewSessionScreen />);
    expect(screen.getByText('当前没有可复习的卡片')).toBeTruthy();
  });

  it('offers continue review from the completion summary when cards are still due', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'fsrs_get_due') {
        return [{ id: 'state-next', ankiCardId: 'anki-next', front: 'Q2', back: 'A2' }];
      }
      if (command === 'fsrs_get_stats') return { due: 3 };
      return null;
    });
    useFsrsReviewStore.setState({
      queue: [{ id: 'state-1', ankiCardId: 'anki-1', front: 'Q', back: 'A' }],
      queueIndex: 1,
      sessionRatedCount: 1,
      sessionRatingCounts: { 1: 0, 2: 0, 3: 1, 4: 0 },
      remainingDueAfterSession: 3,
    });

    render(<ReviewSessionScreen />);
    fireEvent.click(screen.getByRole('button', { name: 'session.continueReview' }));

    await waitFor(() => {
      const state = useFsrsReviewStore.getState();
      expect(state.screen).toBe('session');
      expect(state.queue.map((card) => card.id)).toEqual(['state-next']);
      expect(state.queueIndex).toBe(0);
    });
  });

  it('disables Undo rating button and ignores Z on the completion page', () => {
    useFsrsReviewStore.setState({
      queue: [{ id: 'state-1', ankiCardId: 'anki-1', front: 'Q', back: 'A' }],
      queueIndex: 1,
      sessionRatedCount: 1,
      lastReview: { logId: 'log-1', cardStateId: 'state-1', queueIndex: 0 },
    });

    render(<ReviewSessionScreen />);
    expect(screen.queryByRole('button', { name: '撤销评分' })).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'z', code: 'KeyZ' });
    fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', ctrlKey: true });

    expect(invokeMock).not.toHaveBeenCalledWith('fsrs_undo_last_review', expect.anything());
    expect(useFsrsReviewStore.getState().queueIndex).toBe(1);
  });

  it('does not run the Z shortcut from an input, during IME, or while busy', async () => {
    useFsrsReviewStore.setState({
      queue: [{ id: 'state-1', ankiCardId: 'anki-1', front: 'Q', back: 'A' }],
      lastReview: { logId: 'log-0', cardStateId: 'state-0', queueIndex: 0 },
    });

    render(<ReviewSessionScreen />);
    fireEvent.click(screen.getByTestId('fc-review-more-actions'));
    fireEvent.click(await screen.findByTestId('fc-review-edit'));
    fireEvent.keyDown(screen.getAllByRole('textbox')[0], { key: 'z', code: 'KeyZ' });
    expect(invokeMock).not.toHaveBeenCalled();

    act(() => useFsrsReviewStore.setState({ ratingBusy: true }));
    fireEvent.keyDown(window, { key: 'z', code: 'KeyZ' });
    expect(invokeMock).not.toHaveBeenCalled();

    act(() => useFsrsReviewStore.setState({ ratingBusy: false }));
    const composing = new KeyboardEvent('keydown', {
      key: 'z',
      code: 'KeyZ',
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    window.dispatchEvent(composing);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('keeps rating controls usable after a suspend failure', async () => {
    invokeMock.mockRejectedValueOnce(new Error('suspend unavailable'));
    useFsrsReviewStore.setState({
      queue: [{ id: 'state-1', ankiCardId: 'anki-1', front: 'Q', back: 'A' }],
      flipped: true,
    });

    render(<ReviewSessionScreen />);
    fireEvent.click(screen.getByTestId('fc-review-more-actions'));
    fireEvent.click(await screen.findByRole('menuitem', { name: '暂停卡片' }));

    await screen.findByRole('alert');
    expect(screen.getByRole('button', { name: '良好' })).toBeEnabled();
    expect(useFsrsReviewStore.getState().queueIndex).toBe(0);
  });

  it('surfaces desktop shortcut hints, Good default rhythm cue, and completion recall/library guidance', () => {
    useFsrsReviewStore.setState({
      queue: [{ id: 'state-1', ankiCardId: 'anki-1', front: 'Q1', back: 'A1' }],
      queueIndex: 0,
      flipped: false,
      lastReview: { logId: 'log-prev', cardStateId: 'state-0', queueIndex: 0 },
    });

    const view = render(<ReviewSessionScreen />);
    const preFlipHint = screen.getByTestId('fc-review-shortcut-hint');
    expect(preFlipHint).toHaveTextContent('Space');
    expect(preFlipHint).toHaveTextContent('review.shortcutFlip');
    expect(preFlipHint).toHaveTextContent('Z');

    fireEvent.keyDown(window, { key: ' ', code: 'Space' });
    const postFlipHint = screen.getByTestId('fc-review-shortcut-hint');
    expect(postFlipHint).toHaveTextContent('1–4');
    expect(postFlipHint).toHaveTextContent('review.shortcutGood');

    const goodBtn = screen.getByRole('button', { name: '良好' });
    expect(goodBtn).toHaveAttribute('data-default-rhythm', 'true');
    expect(goodBtn).toHaveAttribute('aria-keyshortcuts', '3 Space');
    expect(goodBtn.className).toContain('motion-reduce:transition-none');

    // Transition to completed summary with 0 remaining due -> shows recall rate, encouragement, and library CTA
    act(() => {
      useFsrsReviewStore.setState({
        queueIndex: 1,
        sessionRatedCount: 4,
        sessionRatingCounts: { 1: 1, 2: 0, 3: 2, 4: 1 },
        remainingDueAfterSession: 0,
      });
    });
    view.rerender(<ReviewSessionScreen />);

    expect(screen.getByTestId('fc-session-recall-rate')).toHaveTextContent('75%');
    expect(screen.getByTestId('fc-session-encourage')).toHaveTextContent(
      'review.summaryEncourageSteady',
    );
    fireEvent.click(screen.getByTestId('fc-summary-open-library'));
    expect(useFsrsReviewStore.getState().screen).toBe('library');
  });
});
