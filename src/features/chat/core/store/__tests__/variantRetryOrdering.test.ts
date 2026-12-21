import { afterEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { ChatV2TauriAdapter } from '../../../adapters/TauriAdapter';
import type { TauriAdapterHost } from '../../../adapters/tauri/adapterHost';
import '../../../plugins/events/content';
import { autoSave, streamingBlockSaver } from '../../middleware/autoSave';
import { chunkBuffer } from '../../middleware/chunkBuffer';
import { EVENT_BRIDGE_GAP_TIMEOUT_MS } from '../../constants';
import { resetBridgeState } from '../../middleware/eventBridge';
import type { LoadSessionResponseType } from '../../types/store';
import { createChatStore } from '../createChatStore';
import { clearAllVariantDebounceTimers } from '../variantActions';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

const sessionId = 'sess_retries';
const messageId = 'msg_retries';
const ipc = vi.mocked(invoke);
const writeFailure = JSON.stringify({ code: 'DATABASE_ERROR', message: 'last write failed' });

function history(): LoadSessionResponseType {
  return {
    session: { id: sessionId, mode: 'chat', persistStatus: 'active', createdAt: '', updatedAt: '' },
    messages: [{
      id: messageId, sessionId, role: 'assistant', timestamp: 2,
      blockIds: ['a', 'b', 'c', 'd'], activeVariantId: 'a',
      variants: [
        { id: 'a', modelId: 'Alpha', createdAt: 1, status: 'success', blockIds: ['a'] },
        { id: 'b', modelId: 'Beta', createdAt: 2, status: 'cancelled', blockIds: ['b'] },
        { id: 'c', modelId: 'Gamma', createdAt: 3, status: 'success', blockIds: ['c'] },
        { id: 'd', modelId: 'Delta', createdAt: 4, status: 'error', blockIds: ['d'] },
      ],
    }],
    blocks: ['a', 'b', 'c', 'd'].map(id => ({ id, messageId, type: 'content', status: 'success', content: 'old ' + id })),
  };
}

function retriedHistory() {
  const page = history();
  const reply = page.messages[0]!;
  reply.activeVariantId = 'd';
  for (const row of reply.variants!) {
    if (row.id !== 'b' && row.id !== 'd') continue;
    const id = 'fresh-' + row.id;
    row.status = 'success';
    row.blockIds = [id];
    page.blocks.push({ id, messageId, type: 'content', status: 'success', content: 'body ' + id });
  }
  return page;
}

function setup() {
  const store = createChatStore(sessionId);
  const state = store.getState;
  state().restoreFromBackend(history());
  const adapter = new ChatV2TauriAdapter(sessionId, state(), store) as unknown as TauriAdapterHost;
  adapter.ensureModelMetadataReady = async () => {};
  adapter.buildSendOptions = async () => ({ modelId: 'Beta' });
  adapter.applyRuntimeModelSelection = vi.fn().mockResolvedValue({});
  adapter.historyWindowStartOffset = 80;
  state().setSwitchVariantCallback((...args) => adapter.executeSwitchVariant(...args));
  state().setRetryVariantCallback((...args) => adapter.executeRetryVariant(...args));
  state().setRetryAllVariantsCallback((...args) => adapter.executeRetryAllVariants(...args));
  ipc.mockClear();
  const active = () => state().getActiveVariant(messageId)?.id;
  const variant = (id: string) => state().getVariants(messageId).find(row => row.id === id)!;
  const emit = (id: string, blockId: string, sequenceId: number) => {
    const variantId = id;
    const start = { type: 'variant_start', phase: 'start', messageId, variantId, modelId: variant(id).modelId, sequenceId } as const;
    const body = [
      { type: 'content', phase: 'start', messageId, variantId, blockId, sequenceId: sequenceId + 1 },
      { type: 'content', phase: 'chunk', variantId, blockId, chunk: 'body ' + blockId, sequenceId: sequenceId + 2 },
      { type: 'content', phase: 'end', variantId, blockId, sequenceId: sequenceId + 3 },
      { type: 'variant_end', phase: 'end', variantId, status: 'success', sequenceId: sequenceId + 4 },
    ] as const;
    return {
      start: () => adapter.handleBlockEvent(start),
      finish: () => body.forEach(e => adapter.handleBlockEvent(e)),
    };
  };
  return { state, store, adapter, active, variant, emit };
}

afterEach(() => {
  chunkBuffer.flushAndCleanupSession(sessionId);
  autoSave.cleanup(sessionId);
  streamingBlockSaver.cleanup(sessionId);
  resetBridgeState(sessionId);
  clearAllVariantDebounceTimers();
  vi.useRealTimers();
  ipc.mockReset();
  vi.clearAllMocks();
});

describe('variant selections in a reopened store', () => {
  it('flushes only the newer choice when closing before the previous acknowledgement arrives', async () => {
    vi.useFakeTimers();
    const { state } = setup();
    let release!: () => void;
    const save = vi.fn(async (_: string, id: string) => {
      if (id === 'b') await new Promise<void>(resolve => { release = resolve; });
    });
    state().setSwitchVariantCallback(save);
    await state().switchVariant(messageId, 'b');
    await vi.advanceTimersByTimeAsync(200);
    await state().switchVariant(messageId, 'c');
    state().setSwitchVariantCallback(null);
    release();
    await vi.advanceTimersByTimeAsync(200);
    expect(save.mock.calls).toEqual([[messageId, 'b'], [messageId, 'c']]);
  });

  it.each(['reload', 'leave'])('sends the final choice exactly once on immediate %s', async action => {
    vi.useFakeTimers();
    const { state, active, adapter } = setup();
    const page = history();
    adapter.hydrateDefaultChatModelIfMissing = async () => {};
    ipc.mockImplementation(async (command, args) => {
      if (command === 'chat_v2_switch_variant') page.messages[0]!.activeVariantId = (args as { variantId: string }).variantId;
      if (command === 'chat_v2_load_session') return page;
      return null;
    });
    await state().switchVariant(messageId, 'b');
    await state().switchVariant(messageId, 'c');
    if (action === 'reload') await adapter.loadSession();
    else state().setSwitchVariantCallback(null);
    await vi.advanceTimersByTimeAsync(200);
    expect(ipc.mock.calls.filter(([name]) => name === 'chat_v2_switch_variant'))
      .toEqual([['chat_v2_switch_variant', { sessionId, messageId, variantId: 'c' }]]);
    expect(active()).toBe('c');
  });

  it.each(['snapshot', 'adapter'])('ignores the old rejection when the new %s selects the same answer', async change => {
    vi.useFakeTimers();
    const { state, active } = setup();
    let reject!: (error: Error) => void;
    const save = vi.fn().mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }))
      .mockResolvedValue(undefined);
    state().setSwitchVariantCallback(save);
    await state().switchVariant(messageId, 'c');
    await vi.advanceTimersByTimeAsync(200);
    if (change === 'snapshot') state().restoreFromBackend(history());
    else {
      state().setSwitchVariantCallback(null);
      state().setSwitchVariantCallback(save);
      await state().switchVariant(messageId, 'b');
    }
    await state().switchVariant(messageId, 'c');
    reject(new Error('old adapter disconnected'));
    await vi.advanceTimersByTimeAsync(200);
    expect(active()).toBe('c');
    expect(save.mock.calls).toEqual([[messageId, 'c'], [messageId, 'c']]);
    expect(showGlobalNotification).not.toHaveBeenCalled();
  });

  it('keeps an in-flight selection across a prepend and rolls back only to the committed answer', async () => {
    vi.useFakeTimers();
    const { state, active } = setup();
    let reject!: (error: Error) => void;
    const save = vi.fn(() => new Promise<void>((_, fail) => { reject = fail; }));
    state().setSwitchVariantCallback(save);
    await state().switchVariant(messageId, 'b');
    await vi.advanceTimersByTimeAsync(200);
    state().prependHistoryFromBackend({
      session: history().session, messages: [{ id: 'q', sessionId, role: 'user', timestamp: 1, blockIds: [] }], blocks: [],
    });
    reject(new Error('offline'));
    await vi.advanceTimersByTimeAsync(200);
    expect(active()).toBe('a');
    expect(state().getMessage(messageId)?._meta?.modelId).toBe('Alpha');
    expect(state().messageOrder).toEqual(['q', messageId]);
    expect(showGlobalNotification).toHaveBeenCalledOnce();
  });
});

describe('variant retry delivery and persistence order', () => {
  it('fills only the missed replies from the committed page and preserves the composer', async () => {
    const { state, active, variant, store } = setup();
    const first = state().blocks.get('a');
    store.setState({ inputValue: 'next question', inputValueDirty: true });
    ipc.mockImplementation(async command => command === 'chat_v2_load_messages_page' ? retriedHistory() : null);
    await state().retryAllVariants(messageId);
    expect(state().sessionStatus).toBe('idle');
    expect(state().streamingVariantIds.size).toBe(0);
    expect(state().blocks.get('a')).toBe(first);
    expect(state().blocks.has('b')).toBe(false);
    expect(variant('b')).toMatchObject({ status: 'success', blockIds: ['fresh-b'] });
    expect(state().blocks.get('fresh-d')?.content).toBe('body fresh-d');
    expect(active()).toBe('d');
    expect(state().inputValue).toBe('next question');
  });

  it('drops an unseen old terminal after receiving the new generation for the same variant id', async () => {
    const { state, adapter, variant } = setup();
    ipc.mockImplementation(async command => {
      if (command !== 'chat_v2_retry_variant') return null;
      adapter.handleBlockEvent({ type: 'variant_start', phase: 'start', messageId, modelId: 'Beta',
        variantId: 'b', streamGeneration: 6 });
      adapter.handleBlockEvent({ type: 'variant_end', phase: 'end', status: 'error', variantId: 'b', streamGeneration: 1 });
      expect(variant('b').status).toBe('streaming');
      adapter.handleBlockEvent({ type: 'variant_end', phase: 'end', status: 'success', variantId: 'b', streamGeneration: 6 });
      return null;
    });
    await state().retryVariant(messageId, 'b');
    expect(variant('b').status).toBe('success');
    expect(state().sessionStatus).toBe('idle');
  });

  it('uses the persisted model identity for a streamed replacement after a model override', async () => {
    const { state, emit, variant } = setup();
    const page = retriedHistory();
    page.messages[0]!.activeVariantId = 'b';
    page.messages[0]!.variants![1]!.modelId = 'cfg-gamma';
    ipc.mockImplementation(async command => {
      if (command === 'chat_v2_load_messages_page') return page;
      const run = emit('b', 'fresh-b', 0);
      run.start();
      run.finish();
      return null;
    });
    await state().retryVariant(messageId, 'b');
    expect(variant('b').modelId).toBe('cfg-gamma');
    expect(state().getMessage(messageId)?._meta?.modelId).toBe('cfg-gamma');
    expect(variant('d').status).toBe('error');
  });

  it.each([false, true])('does not submit after teardown during options preparation (batch=%s)', async batch => {
    const { state, adapter } = setup();
    const before = state().getMessage(messageId);
    adapter.buildSendOptions = async () => {
      adapter.setupGeneration++;
      return {};
    };
    await (batch ? state().retryAllVariants(messageId) : state().retryVariant(messageId, 'b'));
    expect(ipc).not.toHaveBeenCalled();
    expect(state().getMessage(messageId)).toEqual(before);
    expect(state().sessionStatus).toBe('idle');
    expect(state().messageOperationLock).toBeNull();
    expect(showGlobalNotification).not.toHaveBeenCalled();
  });

  it('does not replay previous B events into a new batch with the same B id', async () => {
    const { state, emit, variant } = setup();
    const first = emit('b', 'previous', 0);
    ipc.mockImplementation(async command => {
      if (command === 'chat_v2_retry_variant') {
        first.start();
        first.finish();
      }
      return null;
    });
    await state().retryVariant(messageId, 'b');
    const data = history();
    data.messages[0]!.variants![3]!.status = 'success';
    data.messages[0]!.variants![1]!.status = 'success';
    data.messages[0]!.variants![1]!.blockIds = ['previous'];
    data.blocks.push({ id: 'previous', messageId, type: 'content', status: 'success', content: 'body previous' });
    state().restoreFromBackend(data);
    ipc.mockImplementation(async command => {
      if (command !== 'chat_v2_retry_variants') return null;
      for (const [index, id] of ['a', 'b', 'c', 'd'].entries()) {
        const stream = emit(id, 'next-' + id, 5 + index * 5);
        stream.start();
        if (id === 'b') first.finish();
        stream.finish();
      }
      return null;
    });
    await state().retryAllVariants(messageId);
    expect(variant('b').blockIds).toEqual(['next-b']);
    expect(state().blocks.get('next-b')?.content).toBe('body next-b');
    expect(state().blocks.has('previous')).toBe(false);
    expect(state().sessionStatus).toBe('idle');
  });

  it('respects a committed peer selection even when B finishes after the IPC response and D finishes first', async () => {
    const { state, active, emit } = setup();
    const b = emit('b', 'fresh-b', 5);
    const d = emit('d', 'fresh-d', 0);
    const saved = history();
    const reply = saved.messages[0]!;
    reply.activeVariantId = 'c';
    for (const v of reply.variants!) {
      if (v.id === 'b' || v.id === 'd') {
        v.status = 'success';
        v.blockIds = ['fresh-' + v.id];
      }
    }
    ipc.mockImplementation(async command => {
      if (command === 'chat_v2_load_messages_page') return saved;
      d.start();
      d.finish();
      b.start();
      return null;
    });
    await state().retryAllVariants(messageId);
    b.finish();
    expect(active()).toBe('c');
    expect(state().getDisplayBlockIds(messageId)).toEqual(['c']);
    expect(state().sessionStatus).toBe('idle');
    expect(ipc).toHaveBeenCalledWith('chat_v2_load_messages_page', { sessionId, offset: 80, limit: 1 });
  });

  it('keeps saved B and the unsaved D text when the database rejection overtakes both terminal events', async () => {
    const { state, active, variant, emit } = setup();
    const b = emit('b', 'saved-b', 5);
    const d = emit('d', 'copy-d', 0);
    const saved = history();
    const reply = saved.messages[0]!;
    reply.activeVariantId = 'b';
    reply.variants![1]!.status = 'success';
    reply.variants![1]!.blockIds = ['saved-b'];
    reply.variants![3]!.blockIds = [];
    ipc.mockImplementation(async command => {
      if (command === 'chat_v2_load_messages_page') return saved;
      d.start();
      b.start();
      throw writeFailure;
    });
    await expect(state().retryAllVariants(messageId)).rejects.toBe(writeFailure);
    d.finish();
    b.finish();
    expect(active()).toBe('b');
    expect(variant('b')).toMatchObject({ status: 'success', blockIds: ['saved-b'] });
    expect(variant('d')).toMatchObject({ status: 'error', blockIds: ['copy-d'] });
    expect(state().blocks.get('copy-d')?.content).toBe('body copy-d');
    expect(state().lastStreamOutcome).toBe('error');
    expect(state().sessionStatus).toBe('idle');
  });

  it('releases a lost error terminal without dropping the unsaved text or a saved sibling', async () => {
    vi.useFakeTimers();
    const { state, active, variant } = setup();
    const page = retriedHistory();
    const reply = page.messages[0]!;
    reply.activeVariantId = 'b';
    Object.assign(reply.variants![3]!, { blockIds: [], status: 'error' });
    ipc.mockImplementation(async command => {
      if (command === 'chat_v2_load_messages_page') return page;
      state().handleVariantStart({ type: 'variant_start', messageId, variantId: 'd', modelId: 'Delta' });
      state().createBlockWithId(messageId, 'content', 'unsaved');
      state().addBlockToVariant(messageId, 'd', 'unsaved');
      state().updateBlockContent('unsaved', 'can still copy');
      throw writeFailure;
    });
    await expect(state().retryAllVariants(messageId)).rejects.toBe(writeFailure);
    await vi.advanceTimersByTimeAsync(EVENT_BRIDGE_GAP_TIMEOUT_MS);
    expect(state().sessionStatus).toBe('idle');
    expect(active()).toBe('b');
    expect(variant('d')).toMatchObject({ status: 'error', blockIds: ['unsaved'] });
    expect(state().blocks.get('unsaved')?.content).toBe('can still copy');
    expect(state().blocks.get('fresh-b')?.content).toBe('body fresh-b');
  });
});

describe('observing a retry in another window', () => {
  it('ignores an older terminal when setup observed a newer host generation', async () => {
    vi.useFakeTimers();
    const { adapter, store, state } = setup();
    adapter.awaitingDetachedTerminal = { streamGeneration: 13 };
    store.setState({ sessionStatus: 'streaming' });
    ipc.mockImplementation(async command => command === 'chat_v2_has_active_stream' ? false : retriedHistory());
    const end = { type: 'variant_end', phase: 'end', variantId: 'b', status: 'success' } as const;
    adapter.handleBlockEvent({ ...end, streamGeneration: 11 });
    await vi.advanceTimersByTimeAsync(100);
    expect(ipc).not.toHaveBeenCalled();
    expect(state().sessionStatus).toBe('streaming');
    adapter.handleBlockEvent({ ...end, streamGeneration: 13 });
    await vi.advanceTimersByTimeAsync(100);
    expect(state().sessionStatus).toBe('idle');
  });

  it('replaces an obsolete cancelled reply when the new result was rejected with an empty archive', async () => {
    vi.useFakeTimers();
    const { state, adapter, variant } = setup();
    const page = retriedHistory();
    Object.assign(page.messages[0]!.variants![1]!, { status: 'error', error: 'not saved', blockIds: [] });
    ipc.mockResolvedValue(page);
    adapter.handleBlockEvent({ type: 'variant_end', phase: 'end', variantId: 'b', status: 'error', streamGeneration: 2 });
    await vi.advanceTimersByTimeAsync(100);
    expect(variant('b')).toMatchObject({ status: 'error', error: 'not saved', blockIds: [] });
    expect(state().blocks.has('b')).toBe(false);
    expect(state().getDisplayBlockIds(messageId)).toEqual(['fresh-d']);
  });

  it.each(['tail', 'scroll', 'backfill'])('re-reads a stale reservation if variant_end beat the %s page', async mode => {
    const { state, store, adapter, variant } = setup();
    const tail = { id: 'later', role: 'user' as const, timestamp: 3, blockIds: [] };
    const initial = mode === 'tail' ? [] : [tail.id];
    store.setState({
      messageMap: new Map(initial.map(id => [id, tail])), messageOrder: initial, blocks: new Map(),
      isDataLoaded: mode !== 'tail', hasMoreHistory: mode !== 'tail',
    });
    adapter.historyWindowStartOffset = 1;
    adapter.lastLoadedSessionInfo = history().session;
    adapter.hydrateDefaultChatModelIfMissing = async () => {};
    const pending = history();
    pending.messages[0]!.variants![1]!.status = 'pending';
    ipc.mockImplementationOnce(async () => {
      adapter.handleBlockEvent({ type: 'content', phase: 'start', messageId, variantId: 'b', blockId: 'foreign' });
      expect(state().messageOrder).toEqual(initial);
      adapter.handleBlockEvent({ type: 'variant_end', phase: 'end', variantId: 'b', status: 'success', streamGeneration: 7 });
      return pending;
    }).mockResolvedValueOnce(retriedHistory());
    if (mode === 'tail') await adapter.loadSession();
    else if (mode === 'scroll') await adapter.loadEarlierMessages();
    else await adapter.backfillHistoryByPages(adapter.setupGeneration);
    expect(ipc.mock.calls[1]).toEqual(ipc.mock.calls[0]);
    expect(state().messageOrder).toEqual([messageId, ...initial]);
    expect(state().sessionStatus).toBe('idle');
    expect(variant('b')).toMatchObject({ status: 'success', blockIds: ['fresh-b'] });
    expect(state().blocks.has('foreign')).toBe(false);
  });

  it.each(['already open', 'mid-retry', 'not paged in'])('does not take ownership of the peer stream (%s)', async mode => {
    vi.useFakeTimers();
    const { state, store, adapter, variant, active } = setup();
    if (mode !== 'already open') {
      adapter.awaitingDetachedTerminal = true;
      store.setState({ sessionStatus: 'streaming' });
    }
    if (mode === 'not paged in') store.setState({ messageMap: new Map(), messageOrder: [], hasMoreHistory: true });
    ipc.mockImplementation(async command => command === 'chat_v2_has_active_stream' ? false : retriedHistory());
    adapter.handleBlockEvent({ type: 'content', phase: 'start', messageId, blockId: 'foreign', variantId: 'b' });
    expect(state().currentStreamingMessageId).toBeNull();
    expect(state().blocks.has('foreign')).toBe(false);
    for (const variantId of ['d', 'b']) {
      adapter.handleBlockEvent({ type: 'variant_end', phase: 'end', variantId, status: 'success', streamGeneration: 8 });
    }
    await vi.advanceTimersByTimeAsync(100);
    expect(state().sessionStatus).toBe('idle');
    if (mode === 'not paged in') {
      expect(state().messageOrder).toEqual([]);
      expect(state().getMessage(messageId)).toBeUndefined();
    } else {
      expect(ipc.mock.calls.filter(([name]) => name === 'chat_v2_load_messages_page')).toHaveLength(1);
      expect(active()).toBe('d');
      expect(variant('b').blockIds).toEqual(['fresh-b']);
      expect(variant('d').blockIds).toEqual(['fresh-d']);
    }
  });

  it('discards a peer readback after a restore reuses the exact same message and variant ids', async () => {
    vi.useFakeTimers();
    const { state, adapter, variant, active } = setup();
    let release!: (page: LoadSessionResponseType) => void;
    ipc.mockImplementation(() => new Promise<LoadSessionResponseType>(resolve => { release = resolve; }));
    adapter.handleBlockEvent({ type: 'variant_end', phase: 'end', variantId: 'b', status: 'success', streamGeneration: 4 });
    await vi.advanceTimersByTimeAsync(100);
    const page = history();
    page.messages[0]!.activeVariantId = 'c';
    state().restoreFromBackend(page);
    release(retriedHistory());
    await vi.advanceTimersByTimeAsync(100);
    expect(active()).toBe('c');
    expect(variant('b').status).toBe('cancelled');
    expect(state().blocks.has('fresh-b')).toBe(false);
  });
});
