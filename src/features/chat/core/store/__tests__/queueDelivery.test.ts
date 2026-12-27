import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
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

describe('explicit queue suspension', () => {
  const reference = { resourceId: 'res_queue12345', typeId: 'file', hash: 'a'.repeat(64) };
  const file = {
    id: 'queued', name: 'question.pdf', type: 'document' as const, status: 'ready' as const,
    mimeType: 'application/pdf', size: 128, resourceId: reference.resourceId,
  };

  async function stoppedQueue(sessionId: string) {
    const store = createChatStore(sessionId);
    const s = store.getState();
    onTestFinished(() => s.disposeRuntimeTimers?.());
    const send = vi.fn(s.sendMessageWithIds);
    s.setSendCallback(send);
    s.setAbortCallback(async () => {});
    await s.sendMessageWithIds('original', [], 'question', 'answer');
    const start = (variantId: string) => s.handleVariantStart({
      type: 'variant_start', messageId: 'answer', variantId, modelId: variantId,
    });
    start('a');
    start('b');
    s.handleVariantEnd({ type: 'variant_end', variantId: 'a', status: 'success' });
    s.enqueueMessage('follow-up', [file], [reference]);
    s.enqueueMessage('later', [], []);
    await s.stopAndPauseQueue();
    expect(s.getResumableQueueHead()?.content).toBe('follow-up');
    expect(send).not.toHaveBeenCalled();
    return { s, store, start, send };
  }

  describe.each(['single', 'batch'] as const)('%s variant retry', mode => {
    it.each(['preparation', 'refused', 'cancelled', 'write', 'conflict', 'unclassified'] as const)(
      'distinguishes a stopped preparation from a failed write (%s)', async result => {
        const { store, s, start, send } = await stoppedQueue('retry-' + mode + '-' + result);
        const head = s.getResumableQueueHead();
        let reject!: (error: unknown) => void;
        const wait = () => new Promise<void>((_, fail) => { reject = fail; });
        s.setRetryVariantCallback(wait);
        s.setRetryAllVariantsCallback(wait);
        if (result === 'refused') s.setAbortCallback(async () => false as const);
        const pending = mode === 'single' ? s.retryVariant('answer', 'b') : s.retryAllVariants('answer');
        const lock = store.getState().messageOperationLock;
        expect(lock?.operation).toBe('retry');
        if (result !== 'preparation' && result !== 'refused') {
          if (result !== 'conflict') start('b');
          s.createBlockWithId('answer', 'content', 'local');
          s.addBlockToVariant('answer', 'b', 'local');
          s.updateBlockContent('local', 'partial reply');
        }
        await s.stopAndPauseQueue();
        expect(store.getState().messageOperationLock).toBe(lock);
        const error = result === 'cancelled' ? { code: 'CANCELLED' }
          : result === 'conflict' ? JSON.stringify({ code: 'VALIDATION_ERROR', message: 'reply changed' })
          : result === 'unclassified' ? new Error('write failed')
          : JSON.stringify({ code: 'DATABASE_ERROR', message: 'database unavailable' });
        reject(error);
        if (result === 'preparation' || result === 'cancelled') await expect(pending).resolves.toBeUndefined();
        else await expect(pending).rejects.toBe(error);
        expect(store.getState().messageOperationLock).toBeNull();
        expect(send).not.toHaveBeenCalled();
        if (result !== 'refused') expect(s.getResumableQueueHead()).toBe(head);
        if (result !== 'preparation' && result !== 'refused') {
          expect(store.getState().blocks.get('local')?.content).toBe('partial reply');
        }
      },
    );

    it.each(['stopped', 'write', 'active'])('keeps a same-ID retry started on lock release (%s)', async result => {
      const { store, s, start, send } = await stoppedQueue('retry-reentry-' + mode + '-' + result);
      let reject!: (error: unknown) => void;
      const wait = () => new Promise<void>((_, fail) => { reject = fail; });
      s.setRetryVariantCallback(wait);
      s.setRetryAllVariantsCallback(wait);
      const first = mode === 'single' ? s.retryVariant('answer', 'b') : s.retryAllVariants('answer');
      const lock = store.getState().messageOperationLock;
      if (result === 'write') start('b');
      if (result !== 'active') await s.stopAndPauseQueue();
      let second!: Promise<void>;
      const off = store.subscribe((next, previous) => {
        if (next.messageOperationLock || previous.messageOperationLock !== lock) return;
        off();
        second = mode === 'single' ? s.retryAllVariants('answer') : s.retryVariant('answer', 'b');
      });
      reject(new Error('first failure'));
      if (result === 'stopped') await expect(first).resolves.toBeUndefined();
      else await expect(first).rejects.toThrow('first failure');
      expect(store.getState().messageOperationLock).not.toBe(lock);
      expect(store.getState()).toMatchObject({ sessionStatus: 'streaming', currentStreamingMessageId: 'answer' });
      reject(new Error('second failure'));
      await expect(second).rejects.toThrow('second failure');
      expect(store.getState().messageOperationLock).toBeNull();
      expect(send).not.toHaveBeenCalled();
    });
  });

  it.each(['single', 'batch'] as const)('keeps a %s variant retry separate from resuming the queue', async mode => {
    const sessionId = 'paused-variant-' + mode;
    const { store, s, start, send } = await stoppedQueue(sessionId);
    const head = s.getResumableQueueHead()!;
    const draft = {
      inputValue: 'still editing',
      attachments: [{ ...file, id: 'draft', name: 'draft.pdf', resourceId: 'res_draft12345' }],
      pendingContextRefs: [{ ...reference, resourceId: 'res_draft12345' }],
    };
    if (mode === 'single') store.setState(draft);
    const retry = async () => {
      start('b');
      s.handleVariantEnd({ type: 'variant_end', variantId: 'b', status: 'success' });
      expect(send).not.toHaveBeenCalled();
    };
    s.setRetryVariantCallback(retry);
    s.setRetryAllVariantsCallback(retry);
    if (mode === 'single') await s.retryVariant('answer', 'b');
    else await s.retryAllVariants('answer');
    expect(store.getState().lastStreamOutcome).toBe('success');
    if (mode === 'single') {
      expect(store.getState()).toMatchObject(draft);
      expect(s.getResumableQueueHead()).toBeUndefined();
      await s.maybeDequeue(head);
      store.setState({ inputValue: '', attachments: [], pendingContextRefs: [] });
    }
    await s.maybeDequeue();
    expect(send).not.toHaveBeenCalled();
    expect(readUnsentDrafts(sessionId)).toMatchObject([
      { content: 'follow-up', attachments: [file], contextRefs: [reference] }, { content: 'later' },
    ]);
    expect(s.getResumableQueueHead()).toBe(head);
    await s.maybeDequeue(head);
    expect(send).toHaveBeenCalledExactlyOnceWith('follow-up', [file], expect.any(String), expect.any(String), [reference]);
    expect(readUnsentDrafts(sessionId).map(item => item.content)).toEqual(['later']);
  });

  it('keeps the queue paused across a background turn and an empty inbox receipt', async () => {
    const { s, store, send } = await stoppedQueue('paused-background');
    s.setDeliverInboxCallback(async () => ({ status: 'empty' }));
    await s.deliverSuperInbox();
    expect(send).not.toHaveBeenCalled();
    s.setWakeSessionCallback(async () => {});
    await s.wakeSession('background check');
    s.completeStream('success');
    await s.deliverSuperInbox();
    expect(send).not.toHaveBeenCalled();
    expect(store.getState().queuedMessages.map(item => item.content)).toEqual(['follow-up', 'later']);
  });

  it.each(['during', 'after'])('accepts a new submission %s regeneration in queue order', async timing => {
    const { s, store, send } = await stoppedQueue('paused-history-' + timing);
    s.setRetryCallback(async messageId => ({ success: true, messageId }));
    await s.retryMessage('answer');
    if (timing === 'after') s.completeStream('success');
    expect(send).not.toHaveBeenCalled();
    s.enqueueMessage('new submission', [], []);
    if (timing === 'during') s.completeStream('success');
    else await s.maybeDequeue();
    expect(send.mock.calls.map(([text]) => text)).toEqual(['follow-up']);
    expect(store.getState().queuedMessages.map(item => item.content)).toEqual(['later', 'new submission']);
  });

  it('keeps reordered follow-ups when a stopped delivery rejects during a same-ID retry', async () => {
    vi.useFakeTimers();
    const id = 'paused-delivery-receipt';
    const { s, store, send } = await stoppedQueue(id);
    s.enqueueMessage('last', [], []);
    const [head, second, third] = store.getState().queuedMessages;
    let reject!: (error: Error) => void;
    const receipt = new Promise<void>((_, fail) => { reject = fail; });
    send.mockImplementationOnce(async (...args) => {
      await s.sendMessageWithIds(...args);
      return receipt;
    });
    const delivery = s.maybeDequeue(head);
    const reply = store.getState().currentStreamingMessageId!;
    await s.stopAndPauseQueue();
    s.promoteQueued(third.id);
    s.setRetryCallback(async messageId => ({ success: true, messageId }));
    await s.retryMessage(reply);
    reject(new Error('Stopped delivery rejected'));
    await delivery;
    await vi.advanceTimersByTimeAsync(350);
    expect(store.getState()).toMatchObject({
      currentStreamingMessageId: reply, sessionStatus: 'streaming',
      queuedMessages: [third, second], unsentDrafts: [],
    });
    await s.stopAndPauseQueue();
    expect(s.getResumableQueueHead()).toBe(third);
    await s.maybeDequeue(third);
    expect(send.mock.calls.map(([text]) => text)).toEqual(['follow-up', 'last']);
    expect(readUnsentDrafts(id).map(item => item.content)).toEqual(['later']);
  });

  it('resumes on an explicit queue retry after stopping another reply', async () => {
    const { s, send } = await stoppedQueue('paused-queue-retry');
    const head = s.getResumableQueueHead()!;
    send.mockRejectedValueOnce(new Error('offline'));
    await s.maybeDequeue(head);
    s.setRetryCallback(async messageId => ({ success: true, messageId }));
    await s.retryMessage('answer');
    await s.stopAndPauseQueue();
    expect(s.getResumableQueueHead()?.status).toBe('failed');
    s.retryFailed(head.id);
    await s.maybeDequeue();
    expect(send.mock.calls.map(([text]) => text)).toEqual(['follow-up', 'follow-up']);
  });

  it('retains both follow-ups for manual recall when regeneration fails', async () => {
    const { s, store, send } = await stoppedQueue('paused-retry-error');
    s.setRetryCallback(async () => { throw new Error('offline'); });
    await expect(s.retryMessage('answer')).rejects.toThrow('offline');
    expect(store.getState().unsentDrafts).toMatchObject([
      { status: 'draft', content: 'follow-up', attachments: [file], contextRefs: [reference] },
      { status: 'draft', content: 'later' },
    ]);
    expect(s.getResumableQueueHead()).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['clear', 'remove', 'recall'])('does not pause a new queue after %s', async action => {
    const { s, store, send } = await stoppedQueue('paused-' + action);
    const [first, second] = store.getState().queuedMessages;
    if (action === 'clear') s.clearQueue();
    else {
      s.removeQueued(first.id);
      await s.maybeDequeue();
      expect(send).not.toHaveBeenCalled();
      if (action === 'recall') s.recallToDraft(second.id);
      else s.removeQueued(second.id);
    }
    await s.sendMessageWithIds('new turn', [], 'next-question', 'next-answer');
    s.enqueueMessage('new follow-up', [], []);
    s.completeStream('success');
    expect(send.mock.calls.map(([text]) => text)).toEqual(['new follow-up']);
  });

  it('honors an explicit correction while a retry is streaming', async () => {
    const { s, store, send } = await stoppedQueue('paused-correction');
    s.setRetryCallback(async messageId => ({ success: true, messageId }));
    await s.retryMessage('answer');
    const correction = store.getState().queuedMessages[1];
    s.markSteered(correction.id);
    s.promoteQueued(correction.id);
    await s.abortStream();
    expect(send.mock.calls.map(([text]) => text)).toEqual(['later']);
    expect(store.getState().queuedMessages.map(item => item.content)).toEqual(['follow-up']);
  });

  it('stays paused across the delivery delay and a cleared approval, then resumes in order', async () => {
    vi.useFakeTimers();
    const store = createChatStore('pause-during-delay');
    const s = store.getState();
    const sent: string[] = [];
    s.setAbortCallback(async () => {});
    s.setSendCallback(async (...args) => {
      sent.push(args[0]);
      await s.sendMessageWithIds(...args);
    });
    try {
      for (const text of ['first', 'second', 'third']) s.enqueueMessage(text, [], []);
      await s.maybeDequeue();
      await s.stopAndPauseQueue();
      expect(s.getResumableQueueHead()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(350);
      store.setState({ pendingApprovalRequest: {
        toolCallId: 'confirm', toolName: 'test', arguments: {}, sensitivity: 'low',
      } });
      expect(s.getResumableQueueHead()).toBeUndefined();
      store.setState({ pendingApprovalRequest: null });
      expect(sent).toEqual(['first']);
      const head = s.getResumableQueueHead();
      expect(head?.content).toBe('second');
      await s.maybeDequeue(head);
      s.completeStream('success');
      await vi.advanceTimersByTimeAsync(350);
      expect(sent).toEqual(['first', 'second', 'third']);
    } finally {
      s.disposeRuntimeTimers?.();
      vi.useRealTimers();
    }
  });

  function parallelStop(sessionId: string) {
    const store = createChatStore(sessionId);
    const s = store.getState();
    onTestFinished(() => s.disposeRuntimeTimers?.());
    const replies: Array<(result: false | void) => void> = [];
    s.setAbortCallback(() => new Promise<false | void>(resolve => { replies.push(resolve); }));
    const send = vi.fn(async () => {});
    s.setSendCallback(send);
    const start = (variantId: string) => s.handleVariantStart({
      type: 'variant_start', messageId: 'answer', variantId, modelId: variantId,
    });
    const add = (variantId: string, id: string, type: 'thinking' | 'mcp_tool' = 'thinking') => {
      s.createBlockWithId('answer', type, id);
      s.addBlockToVariant('answer', variantId, id);
    };
    start('a');
    start('b');
    s.enqueueMessage('next', [], []);
    return { s, store, start, add, replies, send };
  }

  it('restores only live parallel blocks after a refused stop, including a promoted tool', async () => {
    const { s, store, start, add, replies, send } = parallelStop('parallel-refusal');
    add('a', 'original');
    add('b', 'prep', 'mcp_tool');
    s.updateBlock('prep', { isPreparing: true, toolCallId: 'call' });
    const stopped = s.stopAndPauseQueue();
    add('a', 'late');
    s.replaceBlockId('prep', 'run');
    s.updateBlock('run', { isPreparing: false });
    s.updateBlockStatus('run', 'running');
    s.addBlockToVariant('answer', 'b', 'run');
    start('settled');
    add('settled', 'finished');
    s.handleVariantEnd({ type: 'variant_end', variantId: 'settled', status: 'success' });
    expect(store.getState().activeBlockIds.size).toBe(0);
    replies[0](false);
    await stopped;
    expect(store.getState().sessionStatus).toBe('streaming');
    expect(store.getState().activeBlockIds).toEqual(new Set(['original', 'late', 'run']));
    expect(s.getQueueStopGeneration()).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([false, undefined] as const)('ignores a stale stop receipt on a same-ID retry (%s)', async oldReceipt => {
    const { s, store, start, add, replies, send } = parallelStop('parallel-retry-' + oldReceipt);
    const first = s.stopAndPauseQueue();
    s.completeStream('cancelled');
    store.setState({ sessionStatus: 'streaming', currentStreamingMessageId: 'answer' });
    start('retry');
    const second = s.stopAndPauseQueue();
    add('retry', 'new-block');
    replies[0](oldReceipt);
    await first;
    expect(store.getState().sessionStatus).toBe('aborting');
    expect(store.getState().activeBlockIds.size).toBe(0);
    replies[1](false);
    await second;
    expect(store.getState().activeBlockIds).toEqual(new Set(['new-block']));
    expect(s.getQueueStopGeneration()).toBe(1);
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps a confirmed parallel stop paused until one explicit resume', async () => {
    const { s, store, add, replies, send } = parallelStop('parallel-confirmed');
    const stopped = s.stopAndPauseQueue();
    add('b', 'late');
    replies[0]();
    await stopped;
    expect(store.getState().blocks.get('late')?.aborted).toBe(true);
    expect(store.getState().activeBlockIds.size).toBe(0);
    expect(s.getQueueStopGeneration()).toBe(1);
    await s.maybeDequeue();
    expect(send).not.toHaveBeenCalled();
    const head = s.getResumableQueueHead();
    expect(head?.content).toBe('next');
    await Promise.all([s.maybeDequeue(head), s.maybeDequeue(head)]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(['refused', 'success', 'cancelled', 'error'] as const)(
    'respects the reply outcome when stop is %s or races a terminal event', async outcome => {
      const store = createChatStore('receipt-' + outcome);
      const s = store.getState();
      await s.sendMessageWithIds('first', [], 'question', 'answer');
      s.enqueueMessage('next', [], []);
      const send = vi.fn(async () => {});
      s.setSendCallback(send);
      let finish!: (value: false | void) => void;
      s.setAbortCallback(() => new Promise(resolve => { finish = resolve; }));
      const stopped = s.stopAndPauseQueue();
      expect(store.getState().sessionStatus).toBe('aborting');
      if (outcome !== 'refused') s.completeStream(outcome);
      finish(false);
      await stopped;
      if (outcome === 'refused') {
        expect(store.getState().sessionStatus).toBe('streaming');
        s.completeStream('success');
      }
      if (outcome === 'error') {
        expect(s.getResumableQueueHead()).toBeUndefined();
        expect(store.getState().unsentDrafts.map(item => item.content)).toEqual(['next']);
      }
      if (outcome === 'cancelled') expect(s.getResumableQueueHead()?.content).toBe('next');
      expect(send).toHaveBeenCalledTimes(outcome === 'success' || outcome === 'refused' ? 1 : 0);
      s.disposeRuntimeTimers?.();
    },
  );

  it('never converts an external correction or sends through a detached adapter', async () => {
    const store = createChatStore('external-retry');
    const s = store.getState();
    const send = vi.fn(async () => {});
    s.setSendCallback(send);
    s.enqueueMessage('pending', [], []);
    const first = s.getResumableQueueHead()!;
    for (const status of ['steering', 'failed'] as const) {
      const item = { ...first, status, failedSteerThreadId: 'external' };
      store.setState({ queuedMessages: [item] });
      expect(s.getResumableQueueHead()).toBeUndefined();
      await s.maybeDequeue(item);
      expect(store.getState().queuedMessages[0]).toBe(item);
    }
    store.setState({ queuedMessages: [first] });
    s.setSendCallback(null);
    expect(s.getResumableQueueHead()).toBeUndefined();
    await s.maybeDequeue(first);
    expect(send).not.toHaveBeenCalled();
    expect(store.getState().queuedMessages[0]).toBe(first);
    s.disposeRuntimeTimers?.();
  });
});
