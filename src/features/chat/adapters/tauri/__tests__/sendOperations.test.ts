import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

function client(pendingContextRefs: ContextRef[]) {
  const store = createChatStore('sess_send');
  store.setState({ pendingContextRefs, inputValue: 'read this' });
  const adapter = new ChatV2TauriAdapter('sess_send', store.getState(), store);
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

  it.each(['Session has an active stream', 'Host rejected the request'])(
    'settles only its own failed placeholder on admission error: %s', async message => {
      const { store, host } = client([small]);
      const abort = vi.fn();
      store.getState().setAbortCallback(abort);
      invokeMock.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error(message));
      await expect(store.getState().sendMessage('read this', [])).rejects.toThrow(message);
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
