import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';

const { showGlobalNotification } = vi.hoisted(() => ({
  showGlobalNotification: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification }));

import { createChatStore } from '../../core/store/createChatStore';
import { ChatV2TauriAdapter } from '../TauriAdapter';

const invokeMock = vi.mocked(invoke);

function createStore() {
  const state = {
    sessionId: 'sess_hmr',
    sessionStatus: 'idle',
    currentStreamingMessageId: null,
    messageMap: new Map(),
    messageOrder: [],
    blocks: new Map(),
    chatParams: { modelId: 'model_test' },
  };
  const store = {
    ...state,
    sendMessageWithIds: vi.fn(),
    abortStream: vi.fn(),
  };
  return {
    store,
    storeApi: { getState: () => state },
  };
}

describe('ChatV2TauriAdapter active stream conflict', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invokeMock.mockResolvedValue(true);
  });

  it('keeps new composer text, attachments and references out of an earlier direct send', async () => {
    const store = createChatStore('direct-isolation');
    const adapter = new ChatV2TauriAdapter('direct-isolation', store.getState(), store);
    const internals = adapter as any;
    vi.spyOn(internals, 'ensureModelMetadataReady').mockResolvedValue(undefined);
    vi.spyOn(internals, 'buildSendOptions').mockResolvedValue({ modelId: 'model_test' });
    vi.spyOn(internals, 'applyRuntimeModelSelection').mockResolvedValue(undefined);
    store.getState().setSendCallback((...args) => internals.executeSendMessage(...args));
    let unlock!: (active: boolean) => void;
    invokeMock.mockImplementationOnce(() => new Promise(resolve => { unlock = resolve; }))
      .mockResolvedValueOnce('assistant');
    const first = store.getState().sendMessage('first', []);
    const next = {
      inputValue: 'next', inputValueDirty: true,
      attachments: [{ id: 'next', name: 'next.png', type: 'image' as const,
        size: 2, mimeType: 'image/png', status: 'ready' as const, previewUrl: 'blob:next' }],
      pendingContextRefs: [{ resourceId: 'next', hash: 'abc', typeId: 'file' }],
      pendingContextRefsDirty: true,
    };
    store.setState(next);
    unlock(false);
    await first;
    const request = (invokeMock.mock.calls.find(([cmd]) => cmd === 'chat_v2_send_message')?.[1] as any)?.request;
    expect(request?.content).toBe('first');
    expect(request?.userContextRefs).toBeUndefined();
    expect(store.getState()).toMatchObject(next);
    const user = store.getState().getOrderedMessages()[0];
    expect(user.attachments).toEqual([]);
    expect(user._meta?.contextSnapshot?.userRefs).toBeUndefined();
  });

  it.each(['pending', 'settled'])('keeps an answer whose completion is %s when the edit IPC returns', async (phase) => {
    const sessionId = 'edit-' + phase;
    const store = createChatStore(sessionId);
    await store.getState().sendMessageWithIds('original', [], 'u', 'a');
    store.getState().completeStream('success');
    const adapter = new ChatV2TauriAdapter(sessionId, store.getState(), store) as any;
    vi.spyOn(adapter, 'ensureModelMetadataReady').mockResolvedValue(undefined);
    vi.spyOn(adapter, 'buildSendOptions').mockResolvedValue({ modelId: 'model_test' });
    vi.spyOn(adapter, 'applyRuntimeModelSelection').mockResolvedValue(undefined);
    store.getState().setEditAndResendCallback((...args) => adapter.executeEditAndResend(...args));
    invokeMock.mockImplementationOnce(async () => {
      const event = { sessionId, messageId: 'new', timestamp: Date.now(), streamGeneration: 1 };
      adapter.handleSessionEvent({ ...event, eventType: 'stream_start' });
      const id = store.getState().createBlock('new', 'content');
      store.getState().updateBlockContent(id, 'early answer');
      adapter.handleSessionEvent({ ...event, eventType: 'stream_complete' });
      if (phase === 'settled') adapter.forceSettlePendingStreamCompletion();
      return { new_message_id: 'new', deleted_message_ids: ['a'] };
    });
    await store.getState().editAndResend('u', 'updated');
    if (phase === 'pending') {
      expect(adapter.pendingStreamCompletion?.payload.messageId).toBe('new');
      adapter.forceSettlePendingStreamCompletion();
    }
    expect(store.getState().messageOrder).toEqual(['u', 'new']);
    expect(store.getState().getMessageBlocks('new').map(b => b.content)).toEqual(['early answer']);
    expect(store.getState().sessionStatus).toBe('idle');
    expect(store.getState().currentStreamingMessageId).toBeNull();
    expect(adapter.streamExpectation).toBeNull();
  });

  it('does not create or abort a turn when HMR lost the backend stream state', async () => {
    const { store, storeApi } = createStore();
    const adapter = new ChatV2TauriAdapter('sess_hmr', store as any, storeApi as any);

    await expect(
      (adapter as any).executeSendMessage('new message', undefined, 'msg_user', 'msg_assistant'),
    ).rejects.toThrow(/active stream/i);

    expect(invokeMock).toHaveBeenCalledWith('chat_v2_has_active_stream', {
      sessionId: 'sess_hmr',
    });
    expect(store.sendMessageWithIds).not.toHaveBeenCalled();
    expect(store.abortStream).not.toHaveBeenCalled();
    expect(showGlobalNotification).toHaveBeenCalledTimes(1);
  });

  it('does not abort the existing stream when atomic registration wins the race', async () => {
    const { store, storeApi } = createStore();
    const adapter = new ChatV2TauriAdapter('sess_hmr', store as any, storeApi as any);
    vi.spyOn(adapter as any, 'ensureModelMetadataReady').mockResolvedValue(undefined);
    vi.spyOn(adapter as any, 'buildSendOptions').mockResolvedValue({ modelId: 'model_test' });
    vi.spyOn(adapter as any, 'applyRuntimeModelSelection').mockResolvedValue({
      modelId: 'model_test',
      effectiveModelId: 'model_test',
      modelDisplayName: 'model_test',
    });
    invokeMock
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(
        new Error('Session has an active stream. Please wait for completion or cancel first.'),
      );

    await expect(
      (adapter as any).executeSendMessage('new message', undefined, 'msg_user', 'msg_assistant'),
    ).rejects.toThrow(/active stream/i);

    expect(store.sendMessageWithIds).toHaveBeenCalledTimes(1);
    expect(store.abortStream).not.toHaveBeenCalled();
    expect(showGlobalNotification).toHaveBeenCalledTimes(1);
  });

  it('leaves a different stream intact when the new turn fails during preparation', async () => {
    const { store, storeApi } = createStore();
    const adapter = new ChatV2TauriAdapter('sess_hmr', store as any, storeApi as any);
    const begin = vi.spyOn(adapter as any, 'beginStreamExpectation');
    const clear = vi.spyOn(adapter as any, 'clearStreamExpectation');
    vi.spyOn(adapter as any, 'ensureModelMetadataReady').mockImplementation(async () => {
      Object.assign(storeApi.getState(), { currentStreamingMessageId: 'msg_other', sessionStatus: 'streaming' });
      throw new Error('Preparation failed');
    });
    invokeMock.mockResolvedValueOnce(false);
    await expect((adapter as any).executeSendMessage('new', undefined, 'msg_user', 'msg_new'))
      .rejects.toThrow('Preparation failed');
    expect(store.sendMessageWithIds).not.toHaveBeenCalled();
    expect(store.abortStream).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    expect(showGlobalNotification).toHaveBeenCalledTimes(1);
  });
});
