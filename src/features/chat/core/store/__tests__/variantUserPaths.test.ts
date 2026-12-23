import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  flushPendingBackendEvents, handleBackendEvents, handleBackendEventWithSequence, hasPendingBackendWork,
  isBlockSequenceComplete, resetBridgeState, type BackendEvent,
} from '../../middleware/eventBridge';
import { chunkBuffer } from '../../middleware/chunkBuffer';
import '../../../plugins/events/content';
import { createChatStore } from '../createChatStore';
import type { Variant, VariantStatus, Message } from '../../types/message';
import type { Block } from '../../types/block';
import { clearAllVariantDebounceTimers } from '../variantActions';

vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

const messageId = 'msg_parallel';
function setup(statuses: VariantStatus[] = ['success', 'cancelled', 'success'], activeVariantId = 'c') {
  const store = createChatStore('sess_variants');
  const variants: Variant[] = statuses.map((status, index) => {
    const id = 'abc'[index]!;
    return { id, modelId: 'model-' + id, blockIds: [id], status, createdAt: index + 1,
      usage: { source: 'api', totalTokens: 10, promptTokens: 5, completionTokens: 5 } };
  });
  const message: Message = {
    id: messageId, role: 'assistant', timestamp: 1, variants, activeVariantId,
    blockIds: variants.map(v => v.id),
  };
  const blocks = new Map<string, Block>(variants.map(({ id, status }) => [id, {
    id, type: 'content', status: status === 'streaming' ? 'running' : 'success',
    content: 'answer ' + id, messageId,
  }]));
  const live = variants.filter(v => v.status === 'streaming' || v.status === 'pending').map(v => v.id);
  store.setState({
    messageMap: new Map([[messageId, message]]), messageOrder: [messageId], blocks,
    currentStreamingMessageId: live.length ? messageId : null,
    sessionStatus: live.length ? 'streaming' : 'idle',
    streamingVariantIds: new Set(live), activeBlockIds: new Set(live),
  });
  const state = store.getState;
  const start = (id: string) => state().handleVariantStart({ type: 'variant_start', messageId, variantId: id, modelId: 'model-' + id });
  const end = (id: string, status: VariantStatus) =>
    state().handleVariantEnd({ type: 'variant_end', variantId: id, status });
  const variant = (id: string) => state().getVariants(messageId).find(v => v.id === id);
  const active = () => state().getActiveVariant(messageId)?.id;
  return { state, store, variant, start, end, active };
}

afterEach(() => {
  clearAllVariantDebounceTimers();
  vi.useRealTimers();
});

describe('variant actions on the session store', () => {
  it('keeps the selected answer when deleting a different card (IPC returns null for unchanged active)', async () => {
    const { state, active } = setup();
    state().setDeleteVariantCallback(async () => ({ variantDeleted: true, newActiveId: undefined }));
    await state().deleteVariant(messageId, 'b');
    expect(active()).toBe('c');
    expect(state().getDisplayBlockIds(messageId)).toEqual(['c']);
    expect(state().blocks.has('b')).toBe(false);
  });

  it('does not let a slow delete acknowledgement replace a newer selection', async () => {
    const { state, active } = setup();
    state().setDeleteVariantCallback(async () => ({ variantDeleted: true, newActiveId: 'a' }));
    const deleted = state().deleteVariant(messageId, 'c');
    await state().switchVariant(messageId, 'b');
    await deleted;
    expect(active()).toBe('b');
    expect(state().messageOperationLock).toBeNull();
  });

  it.each([false, true])('keeps history, usage and shared blocks if retry is rejected before start (batch=%s)', async batch => {
    const { state, variant } = setup(['success', 'cancelled', 'error'], 'a');
    const before = state().getVariants(messageId);
    const reject = vi.fn(async () => { throw new Error('original question missing'); });
    state().setRetryVariantCallback(reject);
    state().setRetryAllVariantsCallback(reject);
    await expect(batch ? state().retryAllVariants(messageId) : state().retryVariant(messageId, 'b')).rejects.toThrow('missing');
    expect(state().getVariants(messageId)).toEqual(before);
    expect(variant('b')?.blockIds).toEqual(['b']);
    expect(state().blocks.get('b')?.content).toBe('answer b');
    expect(state().sessionStatus).toBe('idle');
    expect(state().messageOperationLock).toBeNull();
  });

  it('replaces only admitted retry blocks, preserves a shared block and clears old usage', async () => {
    const { store, state, variant, start, end, active } = setup();
    const message = state().getMessage(messageId)!;
    store.setState({ messageMap: new Map([[messageId, { ...message, variants: message.variants!.map(
      v => v.id === 'a' ? { ...v, blockIds: ['a', 'b'] } : v,
    ) }]]) });
    state().setRetryVariantCallback(async () => {
      start('b');
      state().createBlockWithId(messageId, 'content', 'b2');
      state().addBlockToVariant(messageId, 'b', 'b2');
      end('b', 'success');
    });
    await state().retryVariant(messageId, 'b');
    expect(state().blocks.get('b')?.content).toBe('answer b');
    expect(variant('b')?.blockIds).toEqual(['b2']);
    expect(variant('b')?.usage).toBeUndefined();
    expect(active()).toBe('b');
  });

  it('keeps completed siblings and their new content on a later batch failure', async () => {
    const { state, start, end, variant } = setup(['cancelled', 'error', 'success']);
    state().setRetryAllVariantsCallback(async (_, ids) => {
      expect(ids).toEqual(['a', 'b']);
      start('a');
      state().createBlockWithId(messageId, 'content', 'new');
      state().addBlockToVariant(messageId, 'a', 'new');
      end('a', 'success');
      throw new Error('second write failed');
    });
    await expect(state().retryAllVariants(messageId)).rejects.toThrow('second write failed');
    expect(variant('a')).toMatchObject({ status: 'success', blockIds: ['new'] });
    expect(variant('b')?.blockIds).toEqual(['b']);
    expect(variant('c')?.blockIds).toEqual(['c']);
    expect(state().streamingVariantIds.size).toBe(0);
  });

  it('prevents retry or delete from interrupting a sibling stream, but allows scoped stop', async () => {
    const { state, variant } = setup(['streaming', 'error', 'pending'], 'a');
    const retry = vi.fn(async () => {});
    const remove = vi.fn(async () => ({ variantDeleted: true }));
    state().setRetryVariantCallback(retry);
    state().setRetryAllVariantsCallback(retry);
    state().setDeleteVariantCallback(remove);
    await state().retryVariant(messageId, 'b');
    await state().retryAllVariants(messageId);
    await state().deleteVariant(messageId, 'c');
    expect(retry).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    await state().cancelVariant('a');
    expect(variant('a')?.status).toBe('cancelled');
    expect(state().blocks.get('a')).toMatchObject({ content: 'answer a', status: 'success', aborted: true });
    expect(state().sessionStatus).toBe('streaming');
    expect(state().activeBlockIds).toEqual(new Set(['c']));
  });

  it('leaves a live stream stoppable after cancellation IPC fails', async () => {
    const { state, variant } = setup(['streaming'], 'a');
    state().setCancelVariantCallback(async () => { throw new Error('disconnected'); });
    await expect(state().cancelVariant('a')).rejects.toThrow('disconnected');
    expect(variant('a')?.status).toBe('streaming');
    expect(state().sessionStatus).toBe('streaming');
    expect(state().activeBlockIds.has('a')).toBe(true);
  });

  it('selects the successful reply even when the first model fails before its sibling finishes', () => {
    const { end, active, state } = setup(['streaming', 'streaming'], 'a');
    end('a', 'error');
    end('b', 'success');
    expect(active()).toBe('b');
    expect(state().getDisplayBlockIds(messageId)).toEqual(['b']);
  });

  it('ignores late lifecycle events for a settled turn while another message streams', () => {
    const { store, state, variant, start, end } = setup();
    store.setState({ currentStreamingMessageId: 'next', sessionStatus: 'streaming', activeBlockIds: new Set(['next-block']) });
    end('unknown', 'success');
    end('b', 'success');
    start('b');
    expect(variant('b')?.status).toBe('cancelled');
    expect(state().currentStreamingMessageId).toBe('next');
    expect(state().activeBlockIds).toEqual(new Set(['next-block']));
    expect(state().streamingVariantIds.size).toBe(0);
  });

  it('rolls rapid failed switches back to the last saved version, not the last optimistic one', async () => {
    vi.useFakeTimers();
    const { state, active } = setup();
    const sync = vi.fn(async () => { throw new Error('offline'); });
    state().setSwitchVariantCallback(sync);
    await state().switchVariant(messageId, 'a');
    await state().switchVariant(messageId, 'b');
    expect(active()).toBe('b');
    await vi.advanceTimersByTimeAsync(200);
    expect(sync.mock.calls).toEqual([[messageId, 'b']]);
    expect(active()).toBe('c');
  });

  it('syncs the user selection after the host auto-activates a successful variant retry', async () => {
    vi.useFakeTimers();
    const { state, active, start, end } = setup();
    const sync = vi.fn(async () => {});
    state().setSwitchVariantCallback(sync);
    state().setRetryVariantCallback(async () => {
      start('b');
      await state().switchVariant(messageId, 'a');
      await vi.advanceTimersByTimeAsync(200);
      expect(sync).not.toHaveBeenCalled();
      end('b', 'success');
    });
    await state().retryVariant(messageId, 'b');
    await vi.advanceTimersByTimeAsync(200);
    expect(active()).toBe('a');
    expect(sync.mock.calls).toEqual([[messageId, 'a']]);
  });

  it('keeps the first delta in order when a batch and live events use different store snapshots', () => {
    const { store, state } = setup([], '');
    store.setState({ currentStreamingMessageId: messageId, sessionStatus: 'streaming' });
    const block = { type: 'content', messageId, blockId: 'batch' } as const;
    const content = () => state().blocks.get(block.blockId)?.content;
    resetBridgeState(state().sessionId);
    try {
      handleBackendEvents(state(), [
        { ...block, phase: 'start', sequenceId: 0 },
        { ...block, phase: 'chunk', sequenceId: 1, chunk: 'A' },
        { ...block, phase: 'chunk', sequenceId: 2, chunk: 'B' },
      ]);
      expect(content()).toBe('A');
      handleBackendEventWithSequence(state(), { ...block, phase: 'chunk', sequenceId: 3, chunk: 'C' });
      expect(content()).toBe('A');
      handleBackendEventWithSequence(state(), { ...block, phase: 'end', sequenceId: 4 });
      expect(content()).toBe('ABC');
    } finally {
      resetBridgeState(state().sessionId);
    }
  });

  it.each([
    ['complete', [1, 2, 0, 3], 0],
    ['cancel', [1, 2, 0, 3], 0],
    ['complete', [2, 0, 3, 1], 58],
    ['cancel', [3, 1, 2, 0], 58],
    ['complete', [2, 3, 0, 1, 1], 58],
    ['complete', [0, 1, 2, 3], 58],
  ] as const)('orders late chunks around a sibling start on %s (%j at offset %i)', (terminal, order, offset) => {
    const { state, store } = setup([], '');
    store.setState({ currentStreamingMessageId: messageId, sessionStatus: 'streaming' });
    const session = state().sessionId;
    resetBridgeState(session);
    const x = { type: 'content', blockId: 'x', messageId } as const;
    const events: BackendEvent[] = [
      { ...x, phase: 'start' },
      { ...x, phase: 'chunk', chunk: 'A' },
      { ...x, blockId: 'y', phase: 'start' },
      { ...x, phase: 'chunk', chunk: 'B' },
    ];
    try {
      for (const index of order) {
        handleBackendEventWithSequence(state(), { ...events[index]!, sequenceId: offset + index });
      }
      // The first text must be visible synchronously, before the frame buffer drains.
      expect(state().blocks.get('x')?.content).toBe('A');
      if (terminal === 'complete') {
        handleBackendEventWithSequence(state(), { ...x, phase: 'end', sequenceId: offset + 4, result: { content: 'AB' } });
      }
      flushPendingBackendEvents(state());
      chunkBuffer.flushSession(session);
      expect(state().blocks.get('x')?.content).toBe('AB');
      expect(isBlockSequenceComplete(session, offset + (terminal === 'complete' ? 4 : 3))).toBe(true);
      expect(hasPendingBackendWork(session)).toBe(false);
    } finally {
      chunkBuffer.flushAndCleanupSession(session);
      resetBridgeState(session);
    }
  });

  it('routes out-of-order content to its explicit variant and waits for the real stream terminal', () => {
    const { store, state, variant } = setup([], '');
    store.setState({ currentStreamingMessageId: messageId, sessionStatus: 'streaming' });
    const dequeue = vi.spyOn(store.getState(), 'maybeDequeue');
    resetBridgeState(state().sessionId);
    const events: BackendEvent[] = [
      { type: 'variant_start', phase: 'start', variantId: 'a', messageId, modelId: 'one' },
      { type: 'variant_start', phase: 'start', variantId: 'b', messageId, modelId: 'two' },
      { type: 'content', phase: 'start', variantId: 'b', messageId, blockId: 'blockB' },
      { type: 'content', phase: 'start', variantId: 'a', messageId, blockId: 'blockA' },
      { type: 'content', phase: 'chunk', variantId: 'a', blockId: 'blockA', chunk: '甲半句' },
      { type: 'content', phase: 'chunk', variantId: 'b', blockId: 'blockB', chunk: 'answer B' },
      { type: 'content', phase: 'end', variantId: 'b', blockId: 'blockB' },
      { type: 'variant_end', phase: 'end', variantId: 'b', status: 'success' },
      { type: 'content', phase: 'end', variantId: 'a', blockId: 'blockA' },
      { type: 'variant_end', phase: 'end', variantId: 'a', status: 'cancelled' },
    ];
    try {
      // Content arrives before both lifecycle starts. Gap, replay, and reordered terminals.
      for (const sequenceId of [2, 1, 0, 4, 6, 3, 8, 5, 5, 7, 9]) {
        handleBackendEventWithSequence(state(), { ...events[sequenceId]!, sequenceId });
      }
      expect(variant('a')).toMatchObject({ status: 'cancelled', blockIds: ['blockA'] });
      expect(variant('b')).toMatchObject({ status: 'success', blockIds: ['blockB'] });
      expect(state().blocks.get('blockB')?.content).toBe('answer B');
      expect(state().blocks.get('blockA')?.content).toBe('甲半句');
      expect(dequeue).not.toHaveBeenCalled();
      state().completeStream('success');
      expect(state().lastStreamOutcome).toBe('success');
      expect(dequeue).toHaveBeenCalledOnce();
    } finally {
      resetBridgeState(state().sessionId);
    }
  });

  it('routes a block arriving ahead of variant_start even with a live versioned sibling', async () => {
    const { store, state, variant, start, end } = setup(['cancelled', 'error', 'success']);
    const msg = state().getMessage(messageId)!;
    store.setState({ messageMap: new Map([[messageId, {
      ...msg, variants: msg.variants!.map(v => v.id === 'a' ? { ...v, meta: { versioned: true } } : v),
    }]]) });
    state().setRetryAllVariantsCallback(async () => {
      start('a');
      state().createBlockWithId(messageId, 'content', 'explicitB');
      state().addBlockToVariant(messageId, 'b', 'explicitB');
      state().updateBlockContent('explicitB', 'only B');
      start('b');
      end('a', 'cancelled');
      end('b', 'success');
    });
    await state().retryAllVariants(messageId);
    expect(variant('b')?.blockIds).toEqual(['explicitB']);
    expect(state().blocks.get('explicitB')?.content).toBe('only B');
    expect(variant('a')?.blockIds).toEqual([]);
    expect(state().sessionStatus).toBe('idle');
  });

  it('does not expose idle or drain the queue until the awaited retry has persisted', async () => {
    const { state, start, end } = setup();
    state().setRetryVariantCallback(async () => {
      start('b');
      end('b', 'success');
      expect(state().sessionStatus).toBe('streaming');
      expect(state().messageOperationLock?.operation).toBe('retry');
    });
    await state().retryVariant(messageId, 'b');
    expect(state().sessionStatus).toBe('idle');
    expect(state().currentStreamingMessageId).toBeNull();
  });

  it('ignores a stale scoped stop acknowledgement after the same variant has started a retry', async () => {
    const { state, start, end, variant } = setup(['streaming', 'success'], 'b');
    let resolveStop!: () => void;
    state().setCancelVariantCallback(() => new Promise(resolve => { resolveStop = resolve; }));
    const oldStop = state().cancelVariant('a');
    end('a', 'cancelled');
    state().completeStream('success');
    state().setRetryVariantCallback(async () => {
      start('a');
      resolveStop();
      await oldStop;
      expect(variant('a')?.status).toBe('streaming');
      end('a', 'success');
    });
    await state().retryVariant(messageId, 'a');
    expect(variant('a')?.status).toBe('success');
  });

  it('serializes writes if the user changes versions while a previous choice is still saving', async () => {
    vi.useFakeTimers();
    const { state, active } = setup();
    let release!: () => void;
    const sync = vi.fn(async (_: string, id: string) => {
      if (id === 'a') await new Promise<void>(resolve => { release = resolve; });
    });
    state().setSwitchVariantCallback(sync);
    await state().switchVariant(messageId, 'a');
    await vi.advanceTimersByTimeAsync(200);
    await state().switchVariant(messageId, 'b');
    await vi.advanceTimersByTimeAsync(200);
    expect(sync).toHaveBeenCalledOnce();
    release();
    await vi.advanceTimersByTimeAsync(250);
    expect(active()).toBe('b');
    expect(sync.mock.calls).toEqual([[messageId, 'a'], [messageId, 'b']]);
  });


  it('reconciles a variant_deleted broadcast before the delete response with a newer user choice', async () => {
    vi.useFakeTimers();
    const { store, state, active } = setup();
    const sync = vi.fn(async () => {});
    state().setSwitchVariantCallback(sync);
    state().setDeleteVariantCallback(async () => {
      await state().switchVariant(messageId, 'b');
      // The adapter applies the broadcast before the command resolves, including
      // the host's default replacement and without pruning the main block list.
      const message = state().getMessage(messageId)!;
      store.setState({ messageMap: new Map([[messageId, {
        ...message, variants: message.variants!.filter(v => v.id !== 'c'), activeVariantId: 'a',
      }]]) });
      await vi.advanceTimersByTimeAsync(200);
      return { variantDeleted: true, newActiveId: 'a' };
    });
    await state().deleteVariant(messageId, 'c');
    await vi.advanceTimersByTimeAsync(200);
    expect(active()).toBe('b');
    expect(state().getMessage(messageId)?.blockIds).toEqual(['a', 'b']);
    expect(sync.mock.calls).toEqual([[messageId, 'b']]);
  });

  it('settles the retry when the last event is delivered after the IPC acknowledgement', async () => {
    const { state, start, end, active } = setup();
    state().setRetryVariantCallback(async () => { start('b'); });
    await state().retryVariant(messageId, 'b');
    expect(state().sessionStatus).toBe('streaming');
    end('b', 'success');
    expect(state().sessionStatus).toBe('idle');
    expect(active()).toBe('b');
  });

  it('follows a successful sibling after a scoped stop, as on reload', async () => {
    const { state, end, active } = setup(['streaming', 'streaming'], 'a');
    await state().cancelVariant('a');
    end('b', 'success');
    state().completeStream('success');
    expect(active()).toBe('b');
    expect(state().getDisplayBlockIds(messageId)).toEqual(['b']);
  });

  it('syncs a historical version after retryMessage acknowledgement without waiting for variant_end', async () => {
    vi.useFakeTimers();
    const { state, store } = setup(['success', 'streaming'], 'b');
    const msg = state().getMessage(messageId)!;
    store.setState({ messageMap: new Map([[messageId, {
      ...msg, variants: msg.variants!.map(v => ({ ...v, meta: { versioned: true } })),
    }]]) });
    const sync = vi.fn(async () => {});
    state().setSwitchVariantCallback(sync);
    await state().switchVariant(messageId, 'a');
    await vi.advanceTimersByTimeAsync(200);
    expect(sync.mock.calls).toEqual([[messageId, 'a']]);
    expect(state().getDisplayBlockIds(messageId)).toEqual(['a']);
  });

  it('does not mark the retained successful answer stopped after removing a cancelled retry', async () => {
    const { state, start, end } = setup(['success', 'cancelled'], 'a');
    state().setRetryVariantCallback(async () => {
      start('b');
      end('b', 'cancelled');
    });
    await state().retryVariant(messageId, 'b');
    state().setDeleteVariantCallback(async () => ({ variantDeleted: true }));
    await state().deleteVariant(messageId, 'b');
    expect(state().getDisplayBlockIds(messageId)).toEqual(['a']);
    expect(state().getMessage(messageId)?._meta?.stoppedByUser).not.toBe(true);
  });
});
