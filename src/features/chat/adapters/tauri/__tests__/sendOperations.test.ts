import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { useSystemStatusStore } from '@/stores/systemStatusStore';
import { EVENT_BRIDGE_GAP_TIMEOUT_MS } from '../../../core/constants';
import { disposeSessionEventBridgeState, registerBridgeStoreResolver } from '../../../core/middleware/eventBridge';
import { createChatStore } from '../../../core/store/createChatStore';
import { RetiredDraftError } from '../../../core/types/queue';
import type { ContextRef } from '../../../context/types';
import { resourceStoreApi } from '../../../resources';
import * as context from '../../contextHelper';
import { ChatV2TauriAdapter } from '../../TauriAdapter';
import type { SendMessageRequest } from '../../types';
import type { TauriAdapterHost } from '../adapterHost';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

const large: ContextRef = { resourceId: 'large', typeId: 'note', hash: 'v1' };
const small: ContextRef = { resourceId: 'small', typeId: 'note', hash: 'v2' };
const invokeMock = vi.mocked(invoke);

function client(pendingContextRefs: ContextRef[], sessionId = 'sess_send') {
  const store = createChatStore(sessionId);
  store.setState({ pendingContextRefs, inputValue: 'read this' });
  const adapter = new ChatV2TauriAdapter(sessionId, store.getState(), store);
  const host = adapter as unknown as TauriAdapterHost;
  vi.spyOn(host, 'ensureModelMetadataReady').mockResolvedValue();
  vi.spyOn(host, 'buildSendOptions').mockResolvedValue({ modelId: 'one', contextLimit: 2048 });
  vi.spyOn(host, 'applyRuntimeModelSelection').mockResolvedValue({ modelId: 'one', effectiveModelId: 'one' });
  vi.spyOn(host, 'shouldResolveContextAsMultimodal').mockResolvedValue(false);
  store.getState().setSendCallback((...args) => host.executeSendMessage(...args));
  return { store, adapter, host };
}

describe('chat send preparation', () => {
  beforeEach(() => {
    vi.mocked(showGlobalNotification).mockClear();
    invokeMock.mockReset().mockImplementation(async (command, args) => {
      if (command === 'chat_v2_has_active_stream') return false;
      if (command === 'chat_v2_send_message') return (args as { request: SendMessageRequest }).request.assistantMessageId;
      throw new Error(`Unexpected IPC ${command}`);
    });
    vi.spyOn(resourceStoreApi, 'exists').mockResolvedValue(true);
    vi.spyOn(context, 'buildSendContextRefsWithPaths').mockImplementation(async refs => ({
      sendRefs: refs.map(ref => ({
        ...ref,
        formattedBlocks: [{ type: 'text', text: ref === large ? '字'.repeat(9000) : 'short' }],
      })),
      pathMap: { large: '/large', small: '/small' },
      binaryStageCandidates: [],
    }));
  });

  afterEach(() => vi.restoreAllMocks());

  it.each(['direct', 'composer'])('commits only the final references on the first %s render', async route => {
    const refs = route === 'direct' ? [large, small] : [large];
    const expected = route === 'direct' ? [small] : [];
    const { store, adapter } = client(refs);
    const files = refs.map(({ resourceId }) => ({
      id: resourceId, name: 'same.txt', resourceId, status: 'ready' as const,
      type: 'document' as const, size: 90, mimeType: 'text/plain',
    }));
    store.setState({ attachments: files });
    const snapshots: ContextRef[][] = [];
    const off = store.subscribe(s => {
      const user = s.messageMap.get(s.messageOrder[0]);
      if (user) snapshots.push(user._meta?.contextSnapshot?.userRefs ?? []);
    });
    if (route === 'direct') await adapter.sendMessage('read this');
    else await store.getState().sendMessage('read this', files);
    off();

    const call = invokeMock.mock.calls.find(([cmd]) => cmd === 'chat_v2_send_message');
    const { request } = call?.[1] as { request: SendMessageRequest };
    expect(request.userContextRefs?.map(ref => ref.resourceId)).toEqual(expected.map(ref => ref.resourceId));
    expect(request.pathMap).toEqual(expected.length ? { small: '/small' } : undefined);
    expect(snapshots.length).toBeGreaterThan(0);
    for (const snapshot of snapshots) expect(snapshot).toEqual(expected);
    const state = store.getState();
    expect(state.getOrderedMessages()[0].attachments?.map(file => file.resourceId))
      .toEqual(expected.map(ref => ref.resourceId));
    expect(state.preparingQueuedMessage).toBeNull();
    expect(state.pendingContextRefs).toEqual([]);
  });

  it('preserves an attachment-only draft if no material fits', async () => {
    const { store } = client([large]);
    const file = {
      id: 'a', name: 'note.txt', resourceId: 'large', status: 'ready' as const,
      type: 'document' as const, size: 9000, mimeType: 'text/plain',
    };
    store.setState({ inputValue: '', attachments: [file] });
    await expect(store.getState().sendMessage('', [file])).rejects.toThrow();
    expect(store.getState()).toMatchObject({
      messageOrder: [], sessionStatus: 'idle', pendingContextRefs: [large], attachments: [file],
    });
    expect(invokeMock.mock.calls.map(([cmd]) => cmd)).toEqual(['chat_v2_has_active_stream']);
  });

  it.each(['cleanup', 'replacement'])('rejects a delayed send after adapter %s', async event => {
    const { store, adapter, host } = client([small]);
    vi.mocked(context.buildSendContextRefsWithPaths).mockImplementationOnce(async () => {
      if (event === 'cleanup') host.setupGeneration++;
      else vi.spyOn(host, 'isSessionRuntimeOwner').mockReturnValue(false);
      return { sendRefs: [{ ...small, formattedBlocks: [] }], pathMap: {}, binaryStageCandidates: [] };
    });
    const send = event === 'cleanup' ? adapter.sendMessage('read this') : store.getState().sendMessage('read this', []);
    await expect(send).rejects.toThrow();
    expect(invokeMock.mock.calls.map(([cmd]) => cmd)).toEqual(['chat_v2_has_active_stream']);
    expect(store.getState()).toMatchObject({
      sessionStatus: 'idle', inputValue: 'read this', pendingContextRefs: [small], messageOrder: [],
    });
    expect(host.streamExpectation).toBeNull();
  });

  it.each(['composer', 'queue'])('never submits a %s preparation returned to drafts during close', async route => {
    const { store } = client([]);
    const state = store.getState();
    let resume!: (value: boolean) => void;
    invokeMock.mockReturnValueOnce(new Promise<boolean>(resolve => { resume = resolve; }));
    const files = [{
      id: 'kept', name: 'keep.txt', type: 'document' as const, mimeType: 'text/plain',
      status: 'ready' as const, size: 2, previewUrl: 'blob:held',
    }];
    if (route === 'queue') state.enqueueMessage('original', files, []);
    const submission = route === 'queue' ? state.maybeDequeue() : state.sendMessage('original', files);
    expect(invokeMock).toHaveBeenCalledWith('chat_v2_has_active_stream', expect.anything());
    state.enqueueMessage('following', [], []);
    state.setSessionClosing(true);
    state.setSessionClosing(false);
    const drafts = store.getState().unsentDrafts;
    expect(drafts.map(draft => draft.content)).toEqual(['original', 'following']);
    expect(drafts[0].attachments).toBe(files);
    // A quick reopen reuses this store. Recalling the draft before the old
    // preflight finishes must not resurrect it or discard the new input.
    state.setInputValue('');
    state.recallToDraft(drafts[0].id);
    state.setInputValue('edited');
    resume(false);
    if (route === 'queue') await submission;
    else await expect(submission).rejects.toBeInstanceOf(RetiredDraftError);
    expect(invokeMock.mock.calls.map(([command]) => command)).toEqual(['chat_v2_has_active_stream']);
    expect(store.getState()).toMatchObject({
      messageOrder: [], sessionStatus: 'idle', inputValue: 'edited', attachments: files,
      preparingQueuedMessage: null, queuedMessages: [], dequeuing: false,
      unsentDrafts: [{ content: 'following' }],
    });
    state.removeQueued(drafts[1].id);
    store.getState().disposeRuntimeTimers?.();
  });

  it.each(['store', 'adapter'])('cancels a %s send without an attachment list on close and reopen', async route => {
    const { store, adapter } = client([small]);
    const state = store.getState();
    invokeMock.mockImplementationOnce(async () => {
      state.setSessionClosing(true);
      state.setSessionClosing(false);
      return false;
    });
    const sender = route === 'store' ? state : adapter;
    await expect(sender.sendMessage('old')).rejects.toMatchObject({ name: 'AbortError' });
    expect(invokeMock.mock.calls.map(([command]) => command)).toEqual(['chat_v2_has_active_stream']);
    expect(store.getState()).toMatchObject({ messageOrder: [], inputValue: 'read this', pendingContextRefs: [small] });
    store.getState().disposeRuntimeTimers?.();
  });

  it.each(['preparing', 'sending'])('does not submit after synchronous close while %s', async phase => {
    const { store } = client([]);
    const off = store.subscribe(state => {
      if (phase === 'preparing' ? !state.preparingQueuedMessage : state.sessionStatus !== 'sending') return;
      off();
      state.setSessionClosing(true);
      state.setSessionClosing(false);
    });
    await expect(store.getState().sendMessage('closed', [])).rejects.toBeInstanceOf(RetiredDraftError);
    expect(invokeMock).not.toHaveBeenCalledWith('chat_v2_send_message', expect.anything());
    const state = store.getState();
    expect(state).toMatchObject({ sessionStatus: 'idle', messageOrder: [], unsentDrafts: [{ content: 'closed' }] });
    state.removeQueued(state.unsentDrafts[0].id);
    await state.sendMessage('explicit', []);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'chat_v2_send_message')).toHaveLength(1);
    store.getState().disposeRuntimeTimers?.();
  });

  it('leaves the next parallel selection intact when the first acknowledgement arrives', async () => {
    const { store } = client([]);
    const next = ['two', 'three'];
    invokeMock.mockResolvedValueOnce(false).mockImplementationOnce(async (_cmd, args) => {
      store.getState().setPendingParallelModelIds(next);
      return (args as { request: SendMessageRequest }).request.assistantMessageId;
    });
    await store.getState().sendMessage('read this', []);
    expect(store.getState().pendingParallelModelIds).toEqual(next);
  });

  it.each([false, true])('removes only the submitted stale sticky ref (replaced: %s)', async replaced => {
    const sticky = { ...small, isSticky: true };
    const next = { ...sticky, hash: 'new' };
    const { store } = client([sticky]);
    vi.mocked(resourceStoreApi.exists).mockImplementationOnce(async () => {
      if (replaced) store.setState({ pendingContextRefs: [next] });
      return false;
    });
    await store.getState().sendMessage('read this', []);
    expect(store.getState().pendingContextRefs).toEqual(replaced ? [next] : []);
  });

  it.each(['started', 'settled'])('accepts a lost acknowledgement only for its own %s stream', async phase => {
    const { store, host } = client([]);
    invokeMock.mockResolvedValueOnce(false).mockImplementationOnce(async (_cmd, args) => {
      const { assistantMessageId } = (args as { request: SendMessageRequest }).request;
      host.syncStreamExpectationFromEvent(assistantMessageId, Date.now(), 1);
      if (phase === 'settled') {
        host.clearStreamExpectation(assistantMessageId);
        store.getState().completeStream('success');
      }
      throw new Error('Lost acknowledgement');
    });
    await store.getState().sendMessage('read this', []);
    const state = store.getState();
    expect(state.sessionStatus).toBe(phase === 'settled' ? 'idle' : 'streaming');
    expect(state.getOrderedMessages()[1]._meta?.terminalError).toBeUndefined();
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it.each(['reject', 'resolve'])('isolates a same-ID continuation from a stopped send that later settles (%s)', async result => {
    const { store, host } = client([], `sess_late_${result}`);
    const state = store.getState();
    let settle!: () => void;
    const pending = new Promise<string>((resolve, reject) => {
      settle = () => result === 'reject' ? reject(new Error('Late failure')) : resolve('replacement');
    });
    invokeMock.mockResolvedValueOnce(false).mockReturnValueOnce(pending);
    const send = state.sendMessage('original', []);
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledWith('chat_v2_send_message', expect.anything()));
    const id = store.getState().currentStreamingMessageId!;
    state.createBlockWithId(id, 'content', 'partial');
    state.updateBlock('partial', { content: 'Partial answer', status: 'running' });
    state.enqueueMessage('next', [], []);
    state.enqueueMessage('later', [], []);
    state.setAbortCallback(async () => {});
    await state.stopAndPauseQueue();
    expect(store.getState().lastStreamOutcome).toBe('cancelled');
    let finish!: () => void;
    state.setContinueMessageCallback(() => {
      host.beginStreamExpectation(id);
      return new Promise<void>(resolve => { finish = resolve; });
    });
    const continuation = state.continueMessage(id);
    const expectation = host.streamExpectation;
    expect(store.getState().sessionStatus).toBe('streaming');
    settle();
    if (result === 'reject') await expect(send).rejects.toThrow('Late failure');
    else await send;
    expect(store.getState()).toMatchObject({
      sessionStatus: 'streaming', currentStreamingMessageId: id, unsentDrafts: [],
      queuedMessages: [{ content: 'next' }, { content: 'later' }],
    });
    expect(store.getState().messageMap.get(id)?._meta?.terminalError).toBeUndefined();
    expect(host.streamExpectation).toBe(expectation);
    expect(showGlobalNotification).not.toHaveBeenCalled();
    finish();
    await continuation;
    for (const queued of store.getState().queuedMessages) state.removeQueued(queued.id);
    store.getState().disposeRuntimeTimers?.();
  });

  function retryClient(sessionId: string) {
    const { store, host } = client([], sessionId);
    const s = store.getState();
    const detach = registerBridgeStoreResolver(sessionId, store.getState);
    s.restoreFromBackend({
      session: { id: sessionId, mode: 'chat', persistStatus: 'active', createdAt: '', updatedAt: '' },
      messages: [{
        id: 'answer', role: 'assistant', sessionId, timestamp: 2, activeVariantId: 'a', blockIds: ['prior'],
        variants: [
          { id: 'a', modelId: 'one', createdAt: 1, status: 'success', blockIds: [] },
          { id: 'b', modelId: 'two', createdAt: 2, status: 'cancelled', blockIds: ['prior'] },
          { id: 'c', modelId: 'three', createdAt: 3, status: 'cancelled', blockIds: [] },
        ],
      }],
      blocks: [{ id: 'prior', messageId: 'answer', type: 'content', status: 'success', content: 'previous reply' }],
    });
    s.setAbortCallback(async () => {});
    s.setRetryVariantCallback((...args) => host.executeRetryVariant(...args));
    s.setRetryAllVariantsCallback((...args) => host.executeRetryAllVariants(...args));
    const terminal = {
      type: 'variant_end', phase: 'end', variantId: 'b', status: 'cancelled',
      sessionId, sequenceId: 0, streamGeneration: 1,
    } as const;
    const dispose = () => {
      detach();
      disposeSessionEventBridgeState(sessionId);
      s.disposeRuntimeTimers?.();
      vi.useRealTimers();
    };
    return { store, s, host, terminal, dispose };
  }

  it('accepts both terminals in one batch even when their generation matches the first start', async () => {
    vi.useFakeTimers();
    const { store, s, host, terminal, dispose } = retryClient('retry-siblings');
    try {
      invokeMock.mockImplementation(async cmd => {
        if (cmd === 'chat_v2_retry_variants') {
          host.handleBlockEvent({
            type: 'variant_start', phase: 'start', messageId: 'answer', variantId: 'b', modelId: 'two',
            sessionId: terminal.sessionId, streamGeneration: 1, sequenceId: 0,
          });
          host.handleBlockEvent({ ...terminal, variantId: 'c', sequenceId: 1 });
          host.handleBlockEvent({ ...terminal, status: 'success', sequenceId: 2 });
        }
        return null;
      });
      await s.retryAllVariants('answer');
      expect(store.getState().getVariants('answer').map(v => v.status)).toEqual(['success', 'success', 'cancelled']);
      expect(store.getState().sessionStatus).toBe('idle');
    } finally {
      dispose();
    }
  });

  it.each(['single', 'batch', 'retired', 'replayed', 'replayed-after-dispatch'])(
    'isolates a buffered cancellation from the next variant retry (%s)', async mode => {
      vi.useFakeTimers();
      const { store, s, host, terminal, dispose } = retryClient('retry-buffer-' + mode);
      try {
        let acknowledge!: () => void;
        invokeMock.mockReturnValueOnce(new Promise<void>(resolve => { acknowledge = resolve; }));
        const first = s.retryVariant('answer', 'b');
        await vi.advanceTimersByTimeAsync(0);
        expect(invokeMock).toHaveBeenCalledWith('chat_v2_retry_variant', expect.anything());
        await s.stopAndPauseQueue();
        // Cancellation during model lookup can publish only an end, before the retry receipt.
        host.handleBlockEvent(terminal);
        acknowledge();
        await first;
        let ready!: () => void;
        vi.mocked(host.ensureModelMetadataReady).mockReturnValueOnce(new Promise<void>(resolve => { ready = resolve; }));
        let reject!: (error: unknown) => void;
        invokeMock.mockClear().mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
        const second = mode === 'batch' ? s.retryAllVariants('answer') : s.retryVariant('answer', 'b');
        if (mode === 'replayed') host.handleBlockEvent(terminal);
        await vi.advanceTimersByTimeAsync(EVENT_BRIDGE_GAP_TIMEOUT_MS + 1);
        if (mode === 'retired') host.setupGeneration++;
        ready();
        await vi.advanceTimersByTimeAsync(0);
        if (mode === 'replayed-after-dispatch') {
          host.handleBlockEvent(terminal);
          await vi.advanceTimersByTimeAsync(EVENT_BRIDGE_GAP_TIMEOUT_MS + 1);
          await s.stopAndPauseQueue();
          reject(new Error('stopped before reservation'));
        } else if (mode !== 'retired') reject?.({ code: 'CANCELLED' });
        await second;
        expect(invokeMock.mock.calls.map(([cmd]) => cmd)).toEqual(mode === 'retired' ? [] :
          [mode === 'batch' ? 'chat_v2_retry_variants' : 'chat_v2_retry_variant']);
        expect(store.getState().blocks.get('prior')?.content).toBe('previous reply');
        expect(store.getState().messageOperationLock).toBeNull();
        expect(showGlobalNotification).not.toHaveBeenCalled();
      } finally {
        dispose();
      }
    },
  );

  it.each(['write', 'conflict', 'late', 'early', 'cancelled', 'unreserved', 'sibling', 'foreign-start', 'previous', 'metadata'])(
    'reports a failed reservation write only for the stopped retry that reached the host (%s)', async mode => {
      vi.useFakeTimers();
      const { store, s, host, terminal, dispose } = retryClient('retry-terminal-' + mode);
      try {
        let reject!: (error: unknown) => void;
        const pending = new Promise<void>((_, fail) => { reject = fail; });
        if (mode === 'metadata') vi.mocked(host.ensureModelMetadataReady).mockReturnValueOnce(pending);
        else invokeMock.mockReturnValueOnce(pending);
        if (mode === 'previous') host.lastStreamGenerationByMessageId.set('answer', 2);
        const retry = s.retryVariant('answer', 'b');
        await vi.advanceTimersByTimeAsync(0);
        expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'chat_v2_retry_variant'))
          .toHaveLength(mode === 'metadata' ? 0 : 1);
        if (mode === 'early') host.handleBlockEvent(terminal);
        if (mode === 'foreign-start') {
          host.handleBlockEvent({
            type: 'variant_start', phase: 'start', messageId: 'answer', variantId: 'a', modelId: 'one',
            sessionId: terminal.sessionId, streamGeneration: 1, sequenceId: 0,
          });
        }
        await s.stopAndPauseQueue();
        if (mode !== 'unreserved' && mode !== 'early') {
          host.handleBlockEvent({ ...terminal, variantId: mode === 'sibling' ? 'a' : 'b', sequenceId: 1 });
        }
        if (mode === 'late') await vi.advanceTimersByTimeAsync(EVENT_BRIDGE_GAP_TIMEOUT_MS + 1);
        const failure = mode === 'cancelled' ? { code: 'CANCELLED' }
          : mode === 'conflict' ? JSON.stringify({ code: 'VALIDATION_ERROR', message: 'reply changed' })
          : JSON.stringify({ code: 'DATABASE_ERROR', message: 'write failed' });
        reject(failure);
        if (['write', 'conflict', 'late', 'early'].includes(mode)) await expect(retry).rejects.toBe(failure);
        else await expect(retry).resolves.toBeUndefined();
        expect(store.getState().messageOperationLock).toBeNull();
        expect(store.getState().blocks.get('prior')?.content).toBe('previous reply');
      } finally {
        dispose();
      }
    },
  );

  it.each(['Session has an active stream', 'Host rejected the request'])(
    'settles only its own failed placeholder on admission error: %s', async message => {
      const { store, host } = client([small]);
      const abort = vi.fn();
      store.getState().setAbortCallback(abort);
      invokeMock.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error(message));
      await expect(store.getState().sendMessage('read this', [])).rejects.toThrow(message);
      expect(showGlobalNotification).toHaveBeenCalledOnce();
      expect(abort).not.toHaveBeenCalled();
      expect(host.streamExpectation).toBeNull();
      expect(store.getState()).toMatchObject({
        sessionStatus: 'idle', lastStreamOutcome: 'error', currentStreamingMessageId: null,
      });
      const [question, answer] = store.getState().getOrderedMessages();
      expect(question._meta?.contextSnapshot?.userRefs).toEqual([small]);
      expect(answer._meta?.terminalError).toBeTruthy();
      expect(answer._meta?.stoppedByUser).not.toBe(true);
    },
  );

  it.each(['composer', 'queue'].flatMap(route =>
    ['maintenance', 'permission'].flatMap(guard => [true, false].map(restored => ({ route, guard, restored }))),
  ))('pauses a $route preparation on $guard before commit (already restored: $restored)', async ({ route, guard, restored }) => {
    const { store, host } = client([small], `sess_${route}_${guard}_${restored}`);
    const s = store.getState();
    const files = [{
      id: 'one', name: 'one.txt', resourceId: small.resourceId, status: 'ready' as const,
      type: 'document' as const, size: 12, mimeType: 'text/plain',
    }];
    store.setState({ attachments: files });
    if (route === 'queue') {
      s.setInputValue('');
      s.enqueueMessage('read this', files, [small]);
      s.enqueueMessage('later', [], []);
    }
    const queue = store.getState().queuedMessages;
    const restore = () => {
      if (guard === 'maintenance') useSystemStatusStore.getState().exitMaintenanceMode();
      else store.setState({ permissionPresetSyncing: false });
    };
    vi.mocked(host.ensureModelMetadataReady).mockImplementationOnce(async () => {
      if (guard === 'maintenance') useSystemStatusStore.getState().enterMaintenanceMode('test');
      else store.setState({ permissionPresetSyncing: true });
      if (restored) restore();
    });
    try {
      if (route === 'queue') await s.maybeDequeue();
      else await expect(s.sendMessage('read this', files)).rejects.toMatchObject({ name: 'AbortError' });
      expect(invokeMock).not.toHaveBeenCalledWith('chat_v2_send_message', expect.anything());
      expect(store.getState()).toMatchObject({
        messageOrder: [], sessionStatus: 'idle', preparingQueuedMessage: null, dequeuing: false,
        queuedMessages: queue, unsentDrafts: [],
      });
      expect(showGlobalNotification).not.toHaveBeenCalled();
      if (!restored) restore();
      if (route === 'queue') {
        await s.maybeDequeue();
        expect(s.getResumableQueueHead()).toBe(queue[0]);
        await s.maybeDequeue(queue[0]);
      } else {
        expect(store.getState()).toMatchObject({ inputValue: 'read this', attachments: files, pendingContextRefs: [small] });
        await s.sendMessage('read this', files);
      }
      expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'chat_v2_send_message')).toHaveLength(1);
      expect(store.getState().getOrderedMessages()[0]._meta?.contextSnapshot?.userRefs).toEqual([small]);
    } finally {
      restore();
      s.disposeRuntimeTimers?.();
    }
  });

  it.each(['sending', 'streaming', 'microtask'].flatMap(phase =>
    ['maintenance', 'permission'].map(guard => ({ phase, guard })),
  ))('does not send the next item after $guard interrupts dispatch during $phase', async ({ phase, guard }) => {
    vi.useFakeTimers();
    const { store } = client([], `sess_interrupt_${phase}_${guard}`);
    const s = store.getState();
    s.setInputValue('');
    s.enqueueMessage('first', [], []);
    s.enqueueMessage('second', [], [small]);
    s.enqueueMessage('third', [], []);
    const [, second, third] = store.getState().queuedMessages;
    const block = () => {
      if (guard === 'maintenance') useSystemStatusStore.getState().enterMaintenanceMode('test');
      else store.setState({ permissionPresetSyncing: true });
    };
    const restore = () => {
      if (guard === 'maintenance') useSystemStatusStore.getState().exitMaintenanceMode();
      else store.setState({ permissionPresetSyncing: false });
    };
    const off = store.subscribe(current => {
      if (current.sessionStatus !== (phase === 'sending' ? 'sending' : 'streaming')) return;
      off();
      if (phase === 'microtask') void Promise.resolve().then(block);
      else {
        block();
        restore();
      }
    });
    try {
      await s.maybeDequeue();
      if (phase === 'microtask') restore();
      await vi.advanceTimersByTimeAsync(350);
      expect(invokeMock).not.toHaveBeenCalledWith('chat_v2_send_message', expect.anything());
      expect(store.getState()).toMatchObject({
        sessionStatus: 'idle', lastStreamOutcome: 'cancelled', preparingQueuedMessage: null,
        queuedMessages: [second, third], unsentDrafts: [], dequeuing: false,
      });
      expect(store.getState().messageOrder).toHaveLength(2);
      await s.maybeDequeue();
      expect(s.getResumableQueueHead()).toBe(second);
      await s.maybeDequeue(second);
      expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'chat_v2_send_message')).toHaveLength(1);
      expect(store.getState().getOrderedMessages()[2]._meta?.contextSnapshot?.userRefs).toEqual([small]);
      expect(store.getState().queuedMessages).toEqual([third]);
    } finally {
      off();
      restore();
      s.disposeRuntimeTimers?.();
      vi.useRealTimers();
    }
  });

  it('does not submit when the session became read-only before local commit', async () => {
    const { store } = client([small]);
    invokeMock.mockImplementationOnce(async () => {
      store.setState({ sessionMetadata: { is_subagent: true } });
      return false;
    });
    await expect(store.getState().sendMessage('read this', [])).rejects.toThrow();
    expect(invokeMock).toHaveBeenCalledOnce();
    expect(store.getState().pendingContextRefs).toEqual([small]);
  });

  it.each(['preflight', 'selection', 'output settings'])('keeps the submitted model and budget when the next draft changes during %s', async phase => {
    const { store, host } = client([large, small]);
    const settings = { modelId: 'one', modelIdPinnedByUser: true, contextLimit: 2048, maxTokens: 1024, temperature: 0.2 };
    store.getState().setChatParams(settings);
    const next = phase === 'output settings'
      ? { maxTokens: 2048, temperature: 0.7 }
      : { modelId: 'two', modelDisplayName: 'Two', contextLimit: 24000 };
    vi.mocked(host.applyRuntimeModelSelection).mockRestore();
    vi.spyOn(host, 'normalizeChatModelSelection').mockImplementation(async () => {
      if (phase === 'selection') store.getState().setChatParams(next);
      return { modelId: 'one', effectiveModelId: 'one', modelDisplayName: 'One' };
    });
    vi.spyOn(host, 'resolveInputContextLimit').mockImplementation((_id, _override, _max, limit) => limit!);
    invokeMock.mockImplementationOnce(async () => {
      if (phase !== 'selection') store.getState().setChatParams(next);
      return false;
    });
    await store.getState().sendMessage('read this', []);
    const { request } = invokeMock.mock.calls.at(-1)![1] as { request: SendMessageRequest };
    expect(host.normalizeChatModelSelection).toHaveBeenCalledWith('one', undefined, true);
    expect(request.options).toMatchObject({ modelId: 'one', contextLimit: 2048 });
    expect(request.userContextRefs?.map(ref => ref.resourceId)).toEqual(['small']);
    expect(store.getState().chatParams).toMatchObject(next);
    expect(store.getState().getOrderedMessages()[1]._meta?.chatParams).toMatchObject({
      ...settings, modelDisplayName: 'One',
    });
  });

  it('rejects direct sends from an adapter already cleaned up', async () => {
    const { store, adapter } = client([small]);
    await adapter.cleanup();
    await expect(adapter.sendMessage('read this')).rejects.toThrow();
    expect(invokeMock).not.toHaveBeenCalledWith('chat_v2_send_message', expect.anything());
    expect(store.getState().pendingContextRefs).toEqual([small]);
  });

  it.each(['cancel', 'cleanup'])('does not dispatch after %s at the local commit boundary', async event => {
    const { store, host } = client([]);
    const off = store.subscribe(state => {
      if (state.sessionStatus !== 'streaming') return;
      off();
      if (event === 'cancel') state.completeStream('cancelled');
      else host.setupGeneration++;
    });
    await expect(store.getState().sendMessage('read this', [])).rejects.toThrow();
    expect(invokeMock.mock.calls.map(([cmd]) => cmd)).toEqual(['chat_v2_has_active_stream']);
    expect(store.getState()).toMatchObject({ sessionStatus: 'idle', currentStreamingMessageId: null });
    expect(host.streamExpectation).toBeNull();
  });
});
