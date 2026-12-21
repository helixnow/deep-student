import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleSessionEvent, handleVariantDeleted } from '../../../adapters/tauri/sessionEventHandler';
import type { TauriAdapterHost } from '../../../adapters/tauri/adapterHost';
import type { SessionEventPayload } from '../../../adapters/types';
import type { LoadSessionResponseType } from '../../types/store';
import { createChatStore } from '../createChatStore';
import { clearAllVariantDebounceTimers } from '../variantActions';

vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

const sessionId = 'sess_shared';
const messageId = 'msg_answer';
const retrievals = ['rag', 'memory', 'graph', 'web_search', 'multimodal_rag'];
const sharedContext = {
  ragBlockId: 'rag', memoryBlockId: 'memory', graphBlockId: 'graph',
  webSearchBlockId: 'web_search', multimodalBlockId: 'multimodal_rag',
  graphSources: [{ title: 'stored graph' }],
};

function history(): LoadSessionResponseType {
  const blockIds = [...retrievals, 'common', 'a', 'b', 'c'];
  return {
    session: { id: sessionId, mode: 'chat', persistStatus: 'active', createdAt: '', updatedAt: '' },
    messages: [
      { id: 'question', sessionId, role: 'user', timestamp: 1, blockIds: ['foreign'] },
      {
        id: messageId, sessionId, role: 'assistant', timestamp: 2, blockIds,
        activeVariantId: 'b', sharedContext, variants: [
          { id: 'a', modelId: 'A', createdAt: 3, status: 'success', blockIds: ['common', 'a'] },
          { id: 'b', modelId: 'B', createdAt: 4, status: 'cancelled', blockIds: [...retrievals, 'common', 'b'] },
          { id: 'c', modelId: 'C', createdAt: 5, status: 'error', blockIds: ['c'] },
        ],
      },
    ],
    blocks: [
      { id: 'foreign', messageId: 'question', type: 'content', status: 'success', content: 'question' },
      ...blockIds.map(id => retrievals.includes(id)
        ? { id, messageId, type: id, status: 'success', toolOutput: { sources: [{ title: id }] } }
        : { id, messageId, type: 'content', status: 'success', content: 'text ' + id }),
    ],
  };
}

function open(response = history()) {
  const store = createChatStore(sessionId);
  const state = store.getState;
  state().restoreFromBackend(response);
  const adapter = {
    sessionId, storeApi: store, getCurrentState: state, isSessionRuntimeOwner: () => true,
    handleVariantDeleted: (payload: SessionEventPayload) => handleVariantDeleted(adapter, payload),
  } as TauriAdapterHost;
  // chat_v2_delete_variant scopes by channel, with no timestamp or sessionId in the JSON.
  const broadcast = (session?: string) => handleSessionEvent(adapter, {
    eventType: 'variant_deleted', messageId, variantId: 'b', newActiveVariantId: 'a', remainingCount: 2,
    ...(session ? { sessionId: session } : {}),
  } as SessionEventPayload);
  return { store, state, broadcast, message: () => state().getMessage(messageId)! };
}

afterEach(() => {
  clearAllVariantDebounceTimers();
  vi.useRealTimers();
});

describe('shared retrievals in restored replies', () => {
  it('keeps wire arrays authoritative, recovers five kinds by ID and never borrows another message’s sources', () => {
    const client = open();
    expect(client.message().sharedContext).toMatchObject({
      ...sharedContext, ragSources: [{ title: 'rag' }], memorySources: [{ title: 'memory' }],
      webSearchSources: [{ title: 'web_search' }], multimodalSources: [{ title: 'multimodal_rag' }],
    });
    const response = history();
    response.messages[1]!.sharedContext = {
      graphBlockId: 'graph', graphSources: null, ragBlockId: 'other-rag',
      webSearchBlockId: 'missing', memoryBlockId: 'a', multimodalBlockId: null,
    };
    response.blocks.push({
      id: 'other-rag', messageId: 'question', type: 'rag', status: 'success',
      toolOutput: { sources: [{ title: 'from another message' }] },
    });
    expect(open(response).message().sharedContext).toEqual({
      graphBlockId: 'graph', graphSources: [{ title: 'graph' }], memoryBlockId: 'a',
    });
  });

  it('uses the same legacy message sources as retry only in the absence of a shared context', () => {
    const response = history();
    response.messages[1]!._meta = { sources: { graph: [{ title: 'legacy graph' }], webSearch: null } };
    response.messages[1]!.sharedContext = null;
    expect(open(response).message().sharedContext).toEqual({ graphSources: [{ title: 'legacy graph' }] });
    response.messages[1]!.sharedContext = {};
    expect(open(response).message().sharedContext).toEqual({});
  });

  it('keeps shared materials and removes only the private block in every subscriber, including before the IPC acknowledgement', async () => {
    const origin = open();
    const response = history();
    response.messages[1]!.variants![2]!.status = 'success';
    const subscriber = open(response);
    function verify(client: ReturnType<typeof open>) {
      expect(client.message().blockIds).toEqual([...retrievals, 'common', 'a', 'c']);
      expect(client.state().getDisplayBlockIds(messageId)).toEqual(['common', 'a']);
      expect(client.message()._meta?.modelId).toBe('A');
      expect(client.state().blocks.has('b')).toBe(false);
      expect(client.state().blocks.get('common')?.content).toBe('text common');
      for (const id of retrievals) expect(client.state().blocks.has(id)).toBe(true);
    }
    origin.state().setDeleteVariantCallback(async () => {
      origin.broadcast();
      subscriber.broadcast();
      verify(origin);
      verify(subscriber);
      return { variantDeleted: true, newActiveId: 'a' };
    });
    await origin.state().deleteVariant(messageId, 'b');
    verify(origin);
    await subscriber.state().switchVariant(messageId, 'c');
    subscriber.broadcast();
    expect(subscriber.message().activeVariantId).toBe('c');
  });

  it('applies a committed replacement over stale state, while keeping a newer switch waiting to be saved', async () => {
    vi.useFakeTimers();
    const response = history();
    response.messages[1]!.activeVariantId = 'c';
    response.messages[1]!.variants![2]!.status = 'success';
    const stale = open(response);
    stale.broadcast();
    expect(stale.message().activeVariantId).toBe('a');
    const current = history();
    current.messages[1]!.variants![2]!.status = 'success';
    const client = open(current);
    const sync = vi.fn(async () => { throw new Error('offline'); });
    client.state().setSwitchVariantCallback(sync);
    await client.state().switchVariant(messageId, 'c');
    client.broadcast();
    expect(client.message().activeVariantId).toBe('c');
    await vi.advanceTimersByTimeAsync(200);
    expect(sync).toHaveBeenCalledWith(messageId, 'c');
    expect(client.message().activeVariantId).toBe('a');
  });

  it('isolates stale references from another message and ignores another session’s broadcast', () => {
    const response = history();
    const answer = response.messages[1]!;
    answer.variants![1]!.blockIds.push('foreign');
    answer.blockIds.push('foreign');
    const client = open(response);
    client.broadcast('other');
    expect(client.message().variants).toHaveLength(3);
    expect(client.state().getDisplayBlockIds(messageId)).not.toContain('foreign');
    client.broadcast();
    expect(client.state().blocks.get('foreign')?.content).toBe('question');
    expect(client.state().getDisplayBlockIds('question')).toEqual(['foreign']);
  });

  it.each([false, true])('retains all five shared blocks across retry admission, including earlier content (batch=%s)', async batch => {
    const { state, message } = open();
    const send = async () => {
      state().createBlockWithId(messageId, 'content', 'new');
      state().addBlockToVariant(messageId, 'b', 'new');
      state().handleVariantStart({ type: 'variant_start', messageId, variantId: 'b', modelId: 'B' });
      state().handleVariantEnd({ type: 'variant_end', messageId, variantId: 'b', status: 'success' });
      if (batch) {
        state().handleVariantStart({ type: 'variant_start', messageId, variantId: 'c', modelId: 'C' });
        state().handleVariantEnd({ type: 'variant_end', messageId, variantId: 'c', status: 'error' });
      }
    };
    state().setRetryAllVariantsCallback(send);
    state().setRetryVariantCallback(send);
    await (batch ? state().retryAllVariants(messageId) : state().retryVariant(messageId, 'b'));
    expect(state().getDisplayBlockIds(messageId)).toEqual(['new']);
    expect(message().blockIds).toEqual(expect.arrayContaining([...retrievals, 'common', 'a']));
    expect(state().blocks.get('common')?.content).toBe('text common');
    expect(state().blocks.has('b')).toBe(false);
    for (const id of retrievals) expect(state().blocks.has(id)).toBe(true);
    expect(state().sessionStatus).toBe('idle');
  });

  it('does not let a foreign block admit a pending retry or erase its history on rejection', async () => {
    const { state, message } = open();
    const before = message();
    state().setRetryVariantCallback(async () => {
      state().addBlockToVariant(messageId, 'b', 'foreign');
      throw new Error('offline');
    });
    await expect(state().retryVariant(messageId, 'b')).rejects.toThrow('offline');
    expect(message()).toEqual(before);
    expect(state().blocks.get('b')?.content).toBe('text b');
    expect(state().blocks.get('foreign')?.content).toBe('question');
  });

  it.each([false, true])('restores the original failure if stopped before admission (batch=%s)', async batch => {
    const { state, message } = open();
    const before = message().variants![2]!;
    state().setCancelVariantCallback(async () => {});
    const send = async () => {
      await state().cancelVariant('c');
      if (!batch) throw JSON.stringify({ code: 'CANCELLED', message: 'Cancelled' });
      state().handleVariantStart({ type: 'variant_start', messageId, variantId: 'b', modelId: 'B' });
      state().handleVariantEnd({ type: 'variant_end', variantId: 'b', status: 'success' });
    };
    state().setRetryVariantCallback(send);
    state().setRetryAllVariantsCallback(send);
    await (batch ? state().retryAllVariants(messageId) : state().retryVariant(messageId, 'c'));
    expect(message().variants![2]).toEqual(before);
    expect(state().blocks.get('c')?.content).toBe('text c');
    expect(state().lastStreamOutcome).toBe(batch ? 'success' : 'cancelled');
    expect(state().streamingVariantIds.size).toBe(0);
    expect(state().messageOperationLock).toBeNull();
    expect(message()._meta?.stoppedByUser).not.toBe(true);
  });

  it('keeps the selected partial reply on retry failure and releases only its old private blocks', async () => {
    const { state, message } = open();
    state().setRetryVariantCallback(async () => {
      state().handleVariantStart({ type: 'variant_start', messageId, variantId: 'b', modelId: 'B' });
      state().createBlockWithId(messageId, 'content', 'partial');
      state().addBlockToVariant(messageId, 'b', 'partial');
      state().updateBlockContent('partial', 'partial answer');
      state().handleVariantEnd({ type: 'variant_end', variantId: 'b', status: 'error', error: 'offline' });
      throw new Error('offline');
    });
    await expect(state().retryVariant(messageId, 'b')).rejects.toThrow('offline');
    expect(message().activeVariantId).toBe('b');
    expect(state().getDisplayBlockIds(messageId)).toEqual(['partial']);
    expect(state().blocks.get('partial')?.content).toBe('partial answer');
    expect(state().blocks.get('common')?.content).toBe('text common');
    expect(state().blocks.has('b')).toBe(false);
    expect(state().lastStreamOutcome).toBe('error');
  });
});
