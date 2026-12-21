import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChatStore } from '../createChatStore';
import { readUnsentDrafts } from '../queueDraftStorage';

describe('queue delivery lifecycle', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['cleanup', 'read-only'])('keeps the next message when the adapter becomes unavailable during the delay (%s)', async reason => {
    vi.useFakeTimers();
    const id = 'queue-detach-' + reason;
    const store = createChatStore(id);
    store.setState({ isDataLoaded: true });
    const send = vi.fn(async (...args: Parameters<ReturnType<typeof store.getState>['sendMessageWithIds']>) => {
      await store.getState().sendMessageWithIds(...args);
      store.getState().completeStream('success');
    });
    store.getState().setSendCallback(send);
    store.getState().enqueueMessage('first', [], []);
    store.getState().enqueueMessage('recover me', [], []);
    await store.getState().maybeDequeue();
    if (reason === 'cleanup') store.getState().setSendCallback(null);
    else store.setState({ sessionMetadata: { is_subagent: true } });
    await vi.advanceTimersByTimeAsync(600);
    expect(readUnsentDrafts(id).map(item => item.content)).toEqual(['recover me']);
    expect(store.getState().messageOrder).toHaveLength(2);
    expect(store.getState().sessionStatus).toBe('idle');
    expect(send).toHaveBeenCalledTimes(1);
    const reopened = createChatStore(id);
    expect(reopened.getState().unsentDrafts).toMatchObject([{ status: 'draft', content: 'recover me' }]);
    expect(reopened.getState().queuedMessages).toEqual([]);
    store.getState().disposeRuntimeTimers?.();
    reopened.getState().disposeRuntimeTimers?.();
  });
});

describe('terminal events and the next queued turn', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['before receipt', 'in delay', 'after delay'])('keeps the tail manual when a committed request fails %s', async timing => {
    vi.useFakeTimers();
    const id = 'queue-terminal-error-' + timing;
    const store = createChatStore(id);
    const sent: string[] = [];
    let release!: () => void;
    const receipt = new Promise<void>(resolve => { release = resolve; });
    store.getState().setSendCallback(async (...args) => {
      sent.push(args[0]);
      await store.getState().sendMessageWithIds(...args);
      await receipt;
    });
    store.getState().enqueueMessage('rejected by model', [], []);
    store.getState().enqueueMessage('dependent', [], []);
    const first = store.getState().maybeDequeue();
    if (timing !== 'before receipt') {
      release();
      await first;
    }
    if (timing === 'after delay') await vi.advanceTimersByTimeAsync(301);
    expect(store.getState().sessionStatus).toBe('streaming');
    store.getState().completeStream('error', 'HTTP 400');
    release();
    await first;
    await vi.advanceTimersByTimeAsync(600);
    expect(sent).toEqual(['rejected by model']);
    expect(store.getState().messageOrder).toHaveLength(2);
    expect(store.getState().queuedMessages).toEqual([]);
    expect(store.getState().unsentDrafts).toMatchObject([{ status: 'draft', content: 'dependent' }]);
    expect(readUnsentDrafts(id).map(item => item.content)).toEqual(['dependent']);
    store.getState().disposeRuntimeTimers?.();
  });

  it('still sends a new explicit submission made after the error while the delay is running', async () => {
    vi.useFakeTimers();
    const store = createChatStore('queue-after-error');
    const sent: string[] = [];
    store.getState().setSendCallback(async (...args) => {
      sent.push(args[0]);
      await store.getState().sendMessageWithIds(...args);
    });
    store.getState().enqueueMessage('failed turn', [], []);
    store.getState().enqueueMessage('old tail', [], []);
    await store.getState().maybeDequeue();
    store.getState().completeStream('error', 'offline');
    store.getState().enqueueMessage('new submission', [], []);
    await store.getState().maybeDequeue();
    await vi.advanceTimersByTimeAsync(300);
    expect(sent).toEqual(['failed turn', 'new submission']);
    expect(store.getState().unsentDrafts.map(item => item.content)).toEqual(['old tail']);
    store.getState().disposeRuntimeTimers?.();
  });
});

describe('steered message identity', () => {
  it('marks only the committed queued turn if another user message arrives before the receipt', async () => {
    const store = createChatStore('queue-late-mark');
    const state = store.getState();
    state.setSendCallback(async (...args) => {
      await state.sendMessageWithIds(...args);
      state.completeStream('success');
      await state.sendMessageWithIds('newer', [], 'another-user', 'another-answer', []);
      state.completeStream('success');
    });
    state.enqueueMessage('priority', [], []);
    state.markSteered(store.getState().queuedMessages[0].id);
    await state.maybeDequeue();
    const users = state.getOrderedMessages().filter(message => message.role === 'user');
    expect(users.map(message => message._meta?.steered)).toEqual([true, undefined]);
    store.getState().disposeRuntimeTimers?.();
  });

  it('never relabels the previous turn when a callback did not commit a new message', async () => {
    const store = createChatStore('queue-mark-old');
    const state = store.getState();
    await state.sendMessageWithIds('same text', [], 'old', 'old-answer', []);
    state.completeStream('success');
    state.setSendCallback(vi.fn());
    state.enqueueMessage('same text', [], []);
    state.markSteered(store.getState().queuedMessages[0].id);
    await state.maybeDequeue();
    expect(state.getMessage('old')?._meta?.steered).toBeUndefined();
    store.getState().disposeRuntimeTimers?.();
  });
});

describe('session draft ownership', () => {
  it.each(['reject', 'resolve'])('retires the shared preparation slot before a new owner takes over (%s)', async outcome => {
    const id = 'queue-reopen-' + outcome;
    const original = createChatStore(id);
    let finish!: () => void;
    original.getState().setSendCallback(() => new Promise<void>((resolve, reject) => {
      finish = () => outcome === 'resolve' ? resolve() : reject(new Error('detached'));
    }));
    const pending = original.getState().sendMessage('original', []);
    original.getState().disposeRuntimeTimers?.();
    const fresh = createChatStore(id);
    const [recovered] = fresh.getState().unsentDrafts;
    expect(recovered).toMatchObject({ content: 'original', status: 'draft' });
    fresh.getState().removeQueued(recovered.id);
    fresh.getState().retainUnsentDraft('other', [], []);
    finish();
    if (outcome === 'reject') await expect(pending).rejects.toThrow('detached');
    else await pending;
    expect(readUnsentDrafts(id).map(item => item.content)).toEqual(['other']);
    // The old compositor can still attempt its catch-path manual recovery.
    original.getState().retainUnsentDraft('original', [], []);
    expect(readUnsentDrafts(id).map(item => item.content)).toEqual(['other']);
    fresh.getState().disposeRuntimeTimers?.();
  });
});

describe('swapping a queued item with the composer', () => {
  it.each(['', 'next'])('keeps sticky references in the composer and persists only the actual draft (%s)', text => {
    const id = 'queue-swap-' + text;
    const store = createChatStore(id);
    const pinned = { resourceId: 'res_fixed12345', hash: '1'.repeat(64), typeId: 'note', isSticky: true };
    const original = { resourceId: 'res_first12345', hash: '2'.repeat(64), typeId: 'note' };
    const other = { resourceId: 'res_other12345', hash: '3'.repeat(64), typeId: 'note' };
    store.getState().enqueueMessage('recall me', [], [original]);
    store.setState({
      inputValue: text, inputValueDirty: false, pendingContextRefsDirty: false,
      pendingContextRefs: text ? [pinned, other] : [pinned],
    });
    store.getState().swapQueueWithDraft(store.getState().queuedMessages[0].id);
    const expected = text ? [{ content: text, contextRefs: [other] }] : [];
    expect(store.getState().queuedMessages).toMatchObject(expected);
    expect(readUnsentDrafts(id)).toMatchObject(expected);
    expect(store.getState()).toMatchObject({
      inputValue: 'recall me', inputValueDirty: true,
      pendingContextRefs: [pinned, original], pendingContextRefsDirty: true,
    });
    store.getState().disposeRuntimeTimers?.();
  });
});

describe('late queued rejection after a terminal event', () => {
  it.each(['preparing', 'queued'])('cannot replace a newer %s submission', async phase => {
    const id = 'queue-next-' + phase;
    const store = createChatStore(id);
    let reject!: () => void;
    const oldReceipt = new Promise<void>((_, fail) => { reject = () => fail(new Error('late receipt')); });
    let release!: () => void;
    const nextReceipt = new Promise<void>(resolve => { release = resolve; });
    store.getState().setSendCallback(async (...args) => {
      if (args[0] === 'original') {
        await store.getState().sendMessageWithIds(...args);
        return oldReceipt;
      }
      return nextReceipt;
    });
    store.getState().enqueueMessage('original', [], []);
    const first = store.getState().maybeDequeue();
    expect(store.getState().sessionStatus).toBe('streaming');
    store.getState().completeStream('success');
    const next = phase === 'preparing'
      ? store.getState().sendMessage('next', [])
      : store.getState().enqueueMessage('next', [], []);
    expect(readUnsentDrafts(id).map(item => item.content)).toEqual(['next']);
    reject();
    await first;
    try {
      expect(readUnsentDrafts(id).map(item => item.content)).toEqual(['next']);
      expect(store.getState().preparingQueuedMessage?.content).toBe(phase === 'preparing' ? 'next' : undefined);
      expect(store.getState().queuedMessages.map(item => item.content)).toEqual(phase === 'queued' ? ['next'] : []);
      expect(store.getState().unsentDrafts).toEqual([]);
    } finally {
      release();
      await next;
      store.getState().disposeRuntimeTimers?.();
    }
  });
});
