import { afterEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { createChatStore } from '../../core/store/createChatStore';
import { ChatV2TauriAdapter } from '../TauriAdapter';
import type { TauriAdapterHost } from '../tauri/adapterHost';
import { resetBridgeState } from '../../core/middleware/eventBridge';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

const ipc = vi.mocked(invoke);
const sessionId = 'edit-ownership';
const requests = () => ipc.mock.calls.filter(([cmd]) => cmd === 'chat_v2_edit_and_resend');
const receipt = { new_message_id: 'new', deleted_message_ids: ['a'] };

function setup() {
  const store = createChatStore(sessionId);
  const state = store.getState;
  function restore(first: string, answer: string) {
    state().restoreFromBackend({
      session: { id: sessionId, mode: 'chat', persistStatus: 'active', createdAt: '2026-01-02', updatedAt: '2026-01-02' },
      messages: [
        { id: 'q', sessionId, role: 'user', timestamp: 1, blockIds: ['first', 'tail'] },
        { id: 'a', sessionId, role: 'assistant', timestamp: 2, blockIds: ['reply'] },
      ],
      blocks: [
        { id: 'first', messageId: 'q', type: 'content', status: 'success', content: first },
        { id: 'tail', messageId: 'q', type: 'content', status: 'success', content: 'tail' },
        { id: 'reply', messageId: 'a', type: 'content', status: 'success', content: answer },
      ],
    });
  }
  restore('original', 'old');
  const adapter = new ChatV2TauriAdapter(sessionId, state(), store) as unknown as TauriAdapterHost;
  adapter.ensureModelMetadataReady = vi.fn(async () => {});
  adapter.buildSendOptions = vi.fn(async () => ({ modelId: 'model' }));
  adapter.applyRuntimeModelSelection = vi.fn().mockResolvedValue({});
  state().setEditAndResendCallback((...args) => adapter.executeEditAndResend(...args));
  state().setAbortCallback(() => adapter.executeAbort());
  const body = () => state().getMessageBlocks('q').map(block => block.content);
  const edit = () => state().editAndResend('q', 'replacement');
  return { store, state, adapter, restore, body, edit };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

afterEach(() => {
  ipc.mockReset();
  vi.clearAllMocks();
  resetBridgeState(sessionId);
});

describe('sent message edits', () => {
  it('restores every segment and the answer when Stop interrupts model preparation', async () => {
    const { state, adapter, body, edit } = setup();
    const pending = deferred<void>();
    adapter.ensureModelMetadataReady = () => pending.promise;
    const request = edit();
    expect.soft(body()).toEqual(['replacement', '']);
    expect(state().messageOrder).toEqual(['q']);
    await state().abortStream();
    await request;
    pending.resolve();
    expect(body()).toEqual(['original', 'tail']);
    expect(state().messageOrder).toEqual(['q', 'a']);
    expect(state()).toMatchObject({ lastStreamOutcome: 'cancelled', messageOperationLock: null, sessionStatus: 'idle' });
    expect(requests()).toHaveLength(0);
  });

  it.each(['missing', 'foreign', 'removed', 'empty', 'sending'])('does not dispatch an invalid edit (%s)', async kind => {
    const { store, state, edit } = setup();
    ipc.mockResolvedValue(receipt);
    if (kind === 'missing') {
      store.setState({ blocks: new Map([...state().blocks].filter(([id]) => id !== 'tail')) });
    }
    if (kind === 'foreign') {
      store.setState({ blocks: new Map(state().blocks).set('first', { ...state().blocks.get('first')!, messageId: 'a' }) });
    }
    if (kind === 'removed') store.setState({ messageOrder: ['a'] });
    if (kind === 'sending') store.setState({ sessionStatus: 'sending' });
    const before = state();
    await expect(kind === 'empty' ? state().editAndResend('q', '  ') : edit()).rejects.toThrow();
    expect(requests()).toHaveLength(0);
    expect(state().blocks).toEqual(before.blocks);
    expect(state().messageOrder).toEqual(before.messageOrder);
  });

  it.each(['resolve', 'reject', 'preparing'])('respects a fresh restore in the same session (%s)', async phase => {
    const { state, restore, edit, adapter, body } = setup();
    const reply = deferred<typeof receipt>();
    const wait = deferred<void>();
    if (phase === 'preparing') adapter.ensureModelMetadataReady = () => wait.promise;
    ipc.mockImplementation(() => phase === 'preparing' ? Promise.resolve(receipt) : reply.promise);
    const request = edit();
    if (phase !== 'preparing') await vi.waitFor(() => expect(requests()).toHaveLength(1));
    restore('newer question', 'newer answer');
    state().setPendingParallelModelIds(['new-a', 'new-b']);
    if (phase === 'reject') reply.reject(new Error('old window'));
    else reply.resolve(receipt);
    wait.resolve();
    await request.catch(() => {});
    if (phase === 'preparing') expect.soft(requests()).toHaveLength(0);
    expect.soft(body()).toEqual(['newer question', 'tail']);
    expect.soft(state().blocks.get('reply')?.content).toBe('newer answer');
    expect.soft(state().messageOrder).toEqual(['q', 'a']);
    expect.soft(state().pendingParallelModelIds).toEqual(['new-a', 'new-b']);
    expect(state().messageOperationLock).toBeNull();
    expect(showGlobalNotification).not.toHaveBeenCalled();
  });

  it('keeps the newer stream and its blocks when this window loses admission', async () => {
    const { state, adapter, edit, body } = setup();
    ipc.mockImplementationOnce(async () => {
      adapter.handleSessionEvent({ sessionId, messageId: 'peer', eventType: 'stream_start', timestamp: Date.now(), streamGeneration: 2 });
      const id = state().createBlock('peer', 'content');
      state().updateBlockContent(id, 'other window');
      throw new Error('Session has an active stream');
    });
    await expect(edit()).rejects.toThrow('active stream');
    expect.soft(body()).toEqual(['original', 'tail']);
    expect.soft(state().messageOrder).toEqual(['q', 'a', 'peer']);
    expect.soft(state().getMessageBlocks('peer').map(block => block.content)).toEqual(['other window']);
    expect(state()).toMatchObject({ currentStreamingMessageId: 'peer', sessionStatus: 'streaming' });
    adapter.clearStreamExpectation('peer');
  });

  it('never starts a stale expectation or clears a new selection after reset', async () => {
    const { state, store, adapter, edit } = setup();
    const reply = deferred<typeof receipt>();
    ipc.mockImplementationOnce(() => reply.promise);
    const request = edit();
    await vi.waitFor(() => expect(requests()).toHaveLength(1));
    state().forceResetToIdle();
    store.setState({ sessionStatus: 'streaming', pendingParallelModelIds: ['fresh-a', 'fresh-b'] });
    reply.resolve(receipt);
    await request;
    expect.soft(state().pendingParallelModelIds).toEqual(['fresh-a', 'fresh-b']);
    expect(adapter.streamExpectation).toBeNull();
  });

  it.each(['close', 'deleted', 'tail', 'newer-stream'])('abandons a stale model lookup (%s)', async kind => {
    const { store, state, adapter, edit, body } = setup();
    const delayed = deferred<void>();
    adapter.ensureModelMetadataReady = () => delayed.promise;
    ipc.mockResolvedValue(receipt);
    const request = edit();
    if (kind === 'close') {
      state().setSessionClosing(true);
      state().setSessionClosing(false);
    } else if (kind === 'deleted') {
      store.setState({ messageMap: new Map(), blocks: new Map(), messageOrder: [] });
    } else if (kind === 'tail') {
      state().updateBlock('tail', { content: 'changed by peer' });
    } else {
      // Simulate a peer answer adopted by the store during model selection.
      // The adapter intentionally filters session events before dispatch.
      store.setState(s => ({
        messageMap: new Map(s.messageMap).set('peer', { id: 'peer', role: 'assistant', timestamp: 3, blockIds: [] }),
        messageOrder: [...s.messageOrder, 'peer'],
        currentStreamingMessageId: 'peer',
      }));
      state().completeStream('success');
    }
    delayed.resolve();
    await request;
    expect.soft(requests()).toHaveLength(0);
    expect.soft(state().sessionStatus).toBe('idle');
    expect(state().messageOperationLock).toBeNull();
    if (kind === 'deleted') {
      expect(state().messageOrder).toEqual([]);
    } else {
      expect.soft(body()).toEqual(['original', kind === 'tail' ? 'changed by peer' : 'tail']);
      expect(state().messageOrder).toEqual(kind === 'newer-stream' ? ['q', 'a', 'peer'] : ['q', 'a']);
    }
  });

  it('treats a structured host cancellation as Stop without an error notice', async () => {
    const { state, body, edit } = setup();
    ipc.mockRejectedValueOnce(JSON.stringify({ code: 'CANCELLED', message: 'Cancelled' }));
    await edit();
    expect(body()).toEqual(['original', 'tail']);
    expect(state().lastStreamOutcome).toBe('cancelled');
    expect(showGlobalNotification).not.toHaveBeenCalled();
  });

  it('rolls back only the edit when admission fails and a history page arrives', async () => {
    const { store, state, edit, body } = setup();
    ipc.mockImplementationOnce(async () => {
      store.setState(s => ({
        messageOrder: ['older', ...s.messageOrder],
        messageMap: new Map(s.messageMap).set('older', { id: 'older', role: 'user', timestamp: 0, blockIds: ['pre'] }),
        blocks: new Map(s.blocks).set('pre', { id: 'pre', messageId: 'older', type: 'content', content: 'earlier', status: 'success' }),
        inputValue: 'new draft',
        inputValueDirty: true,
      }));
      throw new Error('offline');
    });
    await expect(edit()).rejects.toThrow('offline');
    expect(state().messageOrder).toEqual(['older', 'q', 'a']);
    expect(state().blocks.get('pre')?.content).toBe('earlier');
    expect(body()).toEqual(['original', 'tail']);
    expect(state().inputValue).toBe('new draft');
    expect(showGlobalNotification).toHaveBeenCalledTimes(1);
  });
});
